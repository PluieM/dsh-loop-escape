/**
 * Host 胶水层测试：使用最小 fake ctx 验证工具注册、pre-step 注入、
 * fs intent 基线捕获、微任务暂停时机与 goal pause/cancel 顺序。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createPlugin } from '../lib/glue.js'
import { normalizeConfig } from '../lib/config.js'
import { INTERNAL, PAUSE_HOOK_PREFIX, COMPACTION_NOTICE_SUMMARY } from '../lib/core.js'
import { inspectFileForProgress, pathKey } from '../lib/delivery.js'
import { validateReport } from '../lib/report.js'

function makeFakeCtx() {
  const listeners = new Map()
  const logs = []
  const tools = new Map()
  const sections = new Map()
  const state = { goals: null, agents: new Map() }
  const ctx = {
    logger: { info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]) },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    get(name) { return name === 'goals' ? state.goals : undefined },
    agents: { get: id => state.agents.get(id) },
    tools: { register(def) { tools.set(def.name, { ...def, name: def.schema?.name ?? def.name }); return () => tools.delete(def.name) } },
    systemPrompt: { section(def) { sections.set(def.name, def); return () => sections.delete(def.name) } },
    fs: { processPath(target) { return target.abs } },
  }
  const emit = (name, ...args) => { for (const fn of listeners.get(name) ?? []) return fn(...args) }
  return { ctx, listeners, logs, tools, sections, state, emit }
}

function makeFakeDefiner() {
  const defineTool = def => ({
    ...def,
    schema: { name: def.name, description: def.description, parameters: def.parameters },
  })
  class ToolArgsError extends Error { constructor(v) { super(v.join('; ')); this.name = 'ToolArgsError'; this.violations = v } }
  return { defineTool, ToolArgsError, createUserMessage: m => ({ id: 'msg-' + Math.random(), role: 'user', ...m }) }
}

function makeSession(id, cwd, events = []) {
  const log = [...events]
  return {
    id, header: { cwd, origin: undefined }, seq: log.length, log,
    snapshotEvents(from = 0, to = log.length) { return log.slice(from, to) },
  }
}

function makeAgent(session, { status = 'running' } = {}) {
  const calls = { cancel: [], steer: [], inject: [] }
  return {
    id: session.id, session, status, calls,
    cancel(cause, opts) { calls.cancel.push({ cause, opts }) },
  }
}

async function setup({ config = {}, events = [], deps = {} } = {}) {
  const fake = makeFakeCtx()
  const plugin = createPlugin({ ...makeFakeDefiner(), ...deps })
  const baseConfig = normalizeConfig({ mode: 'enforce', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 50, ...config })
  plugin.apply(fake.ctx, baseConfig)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-glue-'))
  const session = makeSession('s1', dir, events)
  const agent = makeAgent(session)
  fake.state.agents.set('s1', agent)
  const deliver = (type, data, seq = null) => {
    const event = { type, data, seq: seq ?? session.log.length, time: Date.now() }
    session.log.push(event); session.seq = session.log.length
    fake.emit('session/event', session, event)
    return event
  }
  const cleanup = () => { fs.rmSync(dir, { recursive: true, force: true }); fake.emit('session/disposed', session) }
  return { fake, dir, session, agent, deliver, baseConfig, cleanup }
}

test('enabled=false 不注册任何工具、规则段或监听器', () => {
  const fake = makeFakeCtx()
  createPlugin(makeFakeDefiner()).apply(fake.ctx, normalizeConfig({ enabled: false }))
  assert.equal(fake.tools.size, 0)
  assert.equal(fake.sections.size, 0)
  assert.equal(fake.listeners.size, 0)
})

test('冷启动时序：tools/systemPrompt 服务晚于插件提供时经 ctx.inject 子 fiber 仍完成注册', () => {
  const fake = makeFakeCtx()
  const deps = makeFakeDefiner()
  const injected = new Map()
  const cleanups = []
  fake.ctx.inject = (names, callback) => {
    for (const name of names) {
      injected.set(name, { names, callback, services: new Map() })
    }
    return { uid: 1 }
  }
  // 首次 apply 时两个服务都还没提供：不得抛错，也不得注册任何东西
  assert.doesNotThrow(() => createPlugin(deps).apply(fake.ctx, normalizeConfig({ mode: 'report' })))
  assert.equal(fake.tools.size, 0)
  assert.equal(fake.sections.size, 0)
  assert.deepEqual([...injected.keys()].sort(), ['systemPrompt', 'tools'])
  // 服务稍后就绪：Cordis 会用带该服务的子 ctx 重新调用注入回调
  for (const [name, entry] of injected) {
    const childCtx = {
      ...fake.ctx,
      get(service) { return service === name ? fake.ctx[service] : undefined },
    }
    const result = entry.callback(childCtx)
    if (typeof result === 'function') cleanups.push(result)
  }
  assert.ok(fake.tools.get('loop_escape_report'), 'tools 就绪后应注册报告工具')
  assert.ok(fake.sections.get('loop-escape:rules'), 'systemPrompt 就绪后应注册规则段')
  assert.match(fake.sections.get('loop-escape:rules').text(), /收敛规则/)
  for (const dispose of cleanups) dispose()
})

test('注册报告工具、常驻规则段与核心监听器；observe（旧名 shadow）仍注入常驻规则段且 pre-step 不注入检查点消息', async () => {
  const h = await setup({ config: { mode: 'observe' } })
  try {
    assert.ok(h.fake.tools.get('loop_escape_report'))
    assert.ok(h.fake.sections.get('loop-escape:rules'))
    assert.match(h.fake.sections.get('loop-escape:rules').text(), /收敛规则/)
    assert.ok(h.fake.listeners.get('agent/pre-step')?.length >= 1)
    assert.ok(h.fake.listeners.get('session/event')?.length >= 1)
    for (let n = 1; n <= 3; n += 1) {
      const d1 = await h.fake.listeners.get('agent/pre-step')[0]({ agent: h.agent, messages: [], turn: 1, step: n, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(d1.messages.length, 0)
      h.deliver('step/start', { turn: 1, step: n })
      h.deliver('step/end', { turn: 1, step: n })
    }
    assert.equal(h.agent.calls.cancel.length, 0)
  } finally { h.cleanup() }
})

test('report/enforce 在检查点步骤 pre-step 注入检查点消息，observe（旧名 shadow）不注入', async () => {
  for (const mode of ['report', 'enforce']) {
    const h = await setup({ config: { mode } })
    try {
      for (let n = 1; n <= 2; n += 1) {
        h.deliver('step/start', { turn: 1, step: n })
        h.deliver('step/end', { turn: 1, step: n })
      }
      const d = await h.fake.listeners.get('agent/pre-step')[0]({ agent: h.agent, messages: [], turn: 1, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(d.messages.length, 1, mode)
      assert.equal(d.messages[0].source.kind, 'loop-escape')
      assert.equal(d.messages[0].source.form, 'notice')
      assert.match(d.messages[0].content[0].text, /检查点/)
    } finally { h.cleanup() }
  }
  const ob = await setup({ config: { mode: 'observe' } })
  try {
    for (let n = 1; n <= 2; n += 1) {
      ob.deliver('step/start', { turn: 1, step: n })
      ob.deliver('step/end', { turn: 1, step: n })
    }
    const d = await ob.fake.listeners.get('agent/pre-step')[0]({ agent: ob.agent, messages: [], turn: 1, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0)
  } finally { ob.cleanup() }
})

test('报告工具 description 明确列出 evidence/decisions/nextAction 必填字段与空值要求', () => {
  const fake = makeFakeCtx()
  createPlugin(makeFakeDefiner()).apply(fake.ctx, normalizeConfig({ mode: 'enforce' }))
  const desc = fake.tools.get('loop_escape_report')?.description ?? ''
  assert.match(desc, /evidence/)
  assert.match(desc, /三个非空字符串字段/)
  assert.match(desc, /ref、claim、changesKnownConclusion/)
  assert.match(desc, /只给 ref 会报 invalid arguments/)
  assert.match(desc, /topic 与 classification/)
  assert.match(desc, /design_decision.*choice.*reason/)
  assert.match(desc, /summary 必填/)
  assert.match(desc, /new_evidence.*nextAction\.check/)
  assert.match(desc, /commit_write.*targetPath/)
  assert.match(desc, /need_user.*question/)
  assert.match(desc, /stalled.*blocker/)
  assert.match(desc, /cwd 内.*普通文件相对路径/)
  assert.match(desc, /目录、cwd 外绝对路径、~ 家目录写法与工具名\/方法名都不算有效引用/)
})

test('报告 execute 校验通过时返回 accepted 结果，失败时抛带 violations 的 ToolArgsError', async () => {
  const h = await setup({ config: { deliverableRoots: [] } })
  try {
    h.deliver('step/start', { turn: 1, step: 1 })
    h.deliver('step/end', { turn: 1, step: 1 })
    const tool = h.fake.tools.get('loop_escape_report')
    const good = { evidence: [], decisions: [], outcome: 'no_progress', nextAction: { summary: '继续' } }
    const out = await tool.execute(good, { agent: h.agent, callId: 'c1' })
    assert.equal(out.accepted, true)
    assert.equal(out.outcome, 'no_progress')
    await assert.rejects(() => tool.execute({ evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: 'x' } }, { agent: h.agent, callId: 'c2' }), err => err.name === 'ToolArgsError' && err.violations.length > 0)
    await assert.rejects(() => tool.execute({ ...good, delegation: {} }, { agent: h.agent, callId: 'c3' }), /delegation/)
    await assert.rejects(() => tool.execute({ ...good, outcome: 'new_evidence', nextAction: { summary: 'x', check: 'y' } }, { agent: h.agent, callId: 'c4' }), /evidence/)
    fs.mkdirSync(path.join(h.dir, 'folder'))
    fs.writeFileSync(path.join(h.dir, 'ok.txt'), 'x')
    const refReport = ref => ({ evidence: [{ ref, claim: '结论', changesKnownConclusion: '更新' }], decisions: [], outcome: 'new_evidence', nextAction: { summary: '继续', check: '检查' } })
    const okOut = await tool.execute(refReport('ok.txt'), { agent: h.agent, callId: 'c5' })
    assert.equal(okOut.accepted, true)
    await assert.rejects(() => tool.execute(refReport('folder'), { agent: h.agent, callId: 'c6' }), /path is not a regular file/)
    await assert.rejects(() => tool.execute(refReport('missing.txt'), { agent: h.agent, callId: 'c7' }), /file does not exist/)
    await assert.rejects(() => tool.execute(refReport('~/.dsh/glue.js'), { agent: h.agent, callId: 'c8' }), /'~' is not expanded/)
  } finally { h.cleanup() }
})

test('fs/write-intent 在顶层本地 write 前抓基线并保留原 intent；非直接工具与远端不抓', async () => {
  const h = await setup({ config: { deliverableRoots: ['.'] } })
  try {
    const file = path.join(h.dir, 'a.txt')
    fs.writeFileSync(file, 'old\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    const hook = h.fake.listeners.get('fs/write-intent')[0]
    const sentinel = { sentinel: true }
    const returned = await hook({ abs: file }, { callId: 'w1', name: 'write', agent: h.agent, parent: undefined, host: undefined }, async () => sentinel)
    assert.equal(returned, sentinel)
    fs.writeFileSync(file, 'new\n')
    h.deliver('tool/call', { turn: 1, step: 1, callId: 'w1', name: 'write', arguments: '{}' })
    h.deliver('tool/result', { turn: 1, step: 1, message: { id: 'res-w1', role: 'tool', toolCallId: 'w1', content: [], isError: false } })
    h.deliver('step/end', { turn: 1, step: 1 })
    // 日志中的 step settled 行应记录本次写入已结算为有效交付（deliveries=1）
    const settledLog = h.fake.logs.map(([, m]) => m).find(m => m.includes('step settled'))
    assert.ok(settledLog, 'expected a step settled log line')
    assert.equal(JSON.parse(settledLog.slice(settledLog.indexOf('{'))).deliveries, 1)
    h.deliver('step/start', { turn: 1, step: 2 })
    h.deliver('step/end', { turn: 1, step: 2 })
    assert.equal(h.agent.calls.cancel.length, 0)
    assert.equal(h.fake.logs.filter(([, m]) => m.includes('step settled')).length, 2)
    // 远端工具与非落盘工具不抓基线
    const sentinel2 = { s: 2 }
    assert.equal(await hook({ abs: file }, { callId: 'w2', name: 'write', agent: h.agent, host: { id: 'remote' } }, async () => sentinel2), sentinel2)
    assert.equal(await hook({ abs: file }, { callId: 'w3', name: 'read', agent: h.agent }, async () => sentinel2), sentinel2)
  } finally { h.cleanup() }
})

test('普通轮缺报：step/end 发布期不同步 cancel，微任务里 enforce 才 cancel(keepInbox) 且带 hook 原因', async () => {
  const h = await setup({ config: { mode: 'enforce' } })
  try {
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    // 第 3 步是检查点步骤；无报告结束时进入暂停排队。
    h.deliver('step/start', { turn: 1, step: 3 }); h.deliver('step/end', { turn: 1, step: 3 })
    assert.equal(h.agent.calls.cancel.length, 0, 'must not cancel synchronously inside session/event')
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 1)
    assert.equal(h.agent.calls.cancel[0].cause.kind, 'hook')
    assert.ok(h.agent.calls.cancel[0].cause.reason.startsWith(PAUSE_HOOK_PREFIX))
    assert.equal(h.agent.calls.cancel[0].opts.keepInbox, true)
    // 暂停已落定后，后续步骤结束不会重复 cancel
    h.deliver('step/start', { turn: 1, step: 4 }); h.deliver('step/end', { turn: 1, step: 4 })
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 1)
  } finally { h.cleanup() }
})

test('report 模式缺报不 cancel；enforce 的 goal 轮先 pause(goal,当前 revision) 再 cancel', async () => {
  const h = await setup({ config: { mode: 'report' } })
  try {
    h.deliver('user/message', { id: 'u1', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 }); h.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 0)
  } finally { h.cleanup() }
  const g = await setup({ config: { mode: 'enforce', pauseGoalRounds: true } })
  try {
    const order = []
    let rev = 1, phase = 'active'
    g.fake.state.goals = {
      get() { return { id: 'g1', revision: rev, phase } },
      pause(agent, ref) { order.push(['pause', ref]); assert.equal(ref.revision, rev); rev += 1; phase = 'paused'; return { id: 'g1', revision: rev, phase } },
    }
    const origCancel = g.agent.cancel
    g.agent.cancel = (cause, opts) => { order.push(['cancel', cause]); origCancel(cause, opts) }
    g.deliver('user/message', { id: 'ug', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    g.deliver('step/start', { turn: 1, step: 1 }); g.deliver('step/end', { turn: 1, step: 1 })
    g.deliver('step/start', { turn: 1, step: 2 }); g.deliver('step/end', { turn: 1, step: 2 })
    g.deliver('step/start', { turn: 1, step: 3 }); g.deliver('step/end', { turn: 1, step: 3 })
    assert.equal(order.length, 0, 'no pause inside session/event publication')
    await Promise.resolve()
    assert.deepEqual(order.map(x => x[0]), ['pause', 'cancel'])
    assert.equal(rev, 2)
    assert.equal(g.agent.calls.cancel[0].cause.reason.startsWith(PAUSE_HOOK_PREFIX), true)
  } finally { g.cleanup() }
})

test('goal pause 遇 stale revision 重取一次；缺 goals 时 enforce goal 轮降级为仅提醒', async () => {
  const g = await setup({ config: { mode: 'enforce' } })
  try {
    let rev = 1, attempts = 0, phase = 'active'
    g.fake.state.goals = {
      get() { return { id: 'g1', revision: rev, phase } },
      pause(agent, ref) { attempts += 1; if (attempts === 1) { rev += 1; const e = new Error('stale'); e.code = 'GOAL_STALE_REVISION'; throw e } assert.equal(ref.revision, 2); rev += 1; phase = 'paused'; return { id: 'g1', revision: rev, phase } },
    }
    g.deliver('user/message', { id: 'ug', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    g.deliver('step/start', { turn: 1, step: 1 }); g.deliver('step/end', { turn: 1, step: 1 })
    g.deliver('step/start', { turn: 1, step: 2 }); g.deliver('step/end', { turn: 1, step: 2 })
    g.deliver('step/start', { turn: 1, step: 3 }); g.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(attempts, 2)
    assert.equal(rev, 3)
    assert.equal(g.agent.calls.cancel.length, 1)
  } finally { g.cleanup() }
  const noGoals = await setup({ config: { mode: 'enforce', pauseGoalRounds: true } })
  try {
    noGoals.deliver('user/message', { id: 'ug', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    noGoals.deliver('step/start', { turn: 1, step: 1 }); noGoals.deliver('step/end', { turn: 1, step: 1 })
    noGoals.deliver('step/start', { turn: 1, step: 2 }); noGoals.deliver('step/end', { turn: 1, step: 2 })
    noGoals.deliver('step/start', { turn: 1, step: 3 }); noGoals.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(noGoals.agent.calls.cancel.length, 0)
    assert.equal(noGoals.fake.logs.some(([, m]) => /step settled/.test(m)), true)
  } finally { noGoals.cleanup() }
})

test('替换型压缩：enforce 在 pre-step 注入一次压缩后提醒并清除；observe 在 postCompactionReminder=true 时同样注入一次且不暂停', async () => {
  const h = await setup({ config: { mode: 'enforce' } })
  try {
    h.deliver('user/message', { id: 'u0', source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
    h.deliver('compaction/start', { compactionId: 'cmp1', turn: null })
    h.deliver('compaction/summary', { compactionId: 'cmp1', summary: [] })
    h.deliver('user/message', { id: 'sum', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, content: [{ type: 'text', text: '摘要' }] })
    h.deliver('compaction/end', { compactionId: 'cmp1' })
    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const d1 = await pre({ agent: h.agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d1.messages.length, 1)
    assert.equal(d1.messages[0].source.summary, COMPACTION_NOTICE_SUMMARY)
    assert.match(d1.messages[0].content[0].text, /压缩/)
    const d2 = await pre({ agent: h.agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d2.messages.length, 0)
  } finally { h.cleanup() }
  const sh = await setup({ config: { mode: 'observe', prompt: { postCompactionReminder: true } } })
  try {
    sh.deliver('user/message', { id: 'u0', source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
    sh.deliver('compaction/start', { compactionId: 'cmp1', turn: null })
    sh.deliver('compaction/summary', { compactionId: 'cmp1', summary: [] })
    sh.deliver('user/message', { id: 'sum', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, content: [{ type: 'text', text: '摘要' }] })
    sh.deliver('compaction/end', { compactionId: 'cmp1' })
    const pre = sh.fake.listeners.get('agent/pre-step')[0]
    const d1 = await pre({ agent: sh.agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d1.messages.length, 1)
    assert.equal(d1.messages[0].source.kind, 'loop-escape')
    assert.equal(d1.messages[0].source.form, 'notice')
    assert.equal(d1.messages[0].source.summary, COMPACTION_NOTICE_SUMMARY)
    assert.match(d1.messages[0].content[0].text, /压缩/)
    await Promise.resolve()
    assert.equal(sh.agent.calls.cancel.length, 0)
    const d2 = await pre({ agent: sh.agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d2.messages.length, 0)
  } finally { sh.cleanup() }
  const off = await setup({ config: { mode: 'observe', prompt: { postCompactionReminder: false } } })
  try {
    off.deliver('user/message', { id: 'u0', source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
    off.deliver('compaction/start', { compactionId: 'cmp1', turn: null })
    off.deliver('compaction/summary', { compactionId: 'cmp1', summary: [] })
    off.deliver('user/message', { id: 'sum', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, content: [{ type: 'text', text: '摘要' }] })
    off.deliver('compaction/end', { compactionId: 'cmp1' })
    const d = await off.fake.listeners.get('agent/pre-step')[0]({ agent: off.agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0)
    await Promise.resolve()
    assert.equal(off.agent.calls.cancel.length, 0)
  } finally { off.cleanup() }
})

test('prompt.rules=false 时段落返回空串；rulesText 可完全覆盖；ui.language 控制中文/英文', async () => {
  const h = await setup({ config: { mode: 'enforce', prompt: { rules: false } } })
  try {
    assert.equal(h.fake.sections.get('loop-escape:rules').text(), '')
  } finally { h.cleanup() }
  const zh = await setup({ config: { mode: 'enforce', ui: { language: 'zh' } } })
  try {
    assert.match(zh.fake.sections.get('loop-escape:rules').text(), /收敛规则/)
  } finally { zh.cleanup() }
  const enRules = await setup({ config: { mode: 'enforce', ui: { language: 'en' } } })
  try {
    const text = enRules.fake.sections.get('loop-escape:rules').text()
    assert.match(text, /Convergence rules/)
    assert.doesNotMatch(text, /收敛规则/)
  } finally { enRules.cleanup() }
  const en = await setup({ config: { mode: 'enforce', prompt: { rulesText: 'CUSTOM RULES' }, ui: { language: 'en' } } })
  try {
    assert.equal(en.fake.sections.get('loop-escape:rules').text().trim(), 'CUSTOM RULES')
  } finally { en.cleanup() }
})

test('插件重载/回放：新实例从日志重建计数，但不继承旧用户豁免与旧压缩提醒', async () => {
  const events = [
    { seq: 0, type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'loop-escape exempt research' }] } },
    { seq: 1, type: 'user/message', data: { id: 'c', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace' }, content: [] } },
    { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'step/end', data: { turn: 1, step: 1 } },
  ]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-reload-'))
  try {
    const fake = makeFakeCtx()
    const plugin = createPlugin(makeFakeDefiner())
    plugin.apply(fake.ctx, normalizeConfig({ mode: 'enforce', firstCheckpointSteps: 5 }))
    const session = makeSession('s1', dir, events)
    const agent = makeAgent(session)
    fake.state.agents.set('s1', agent)
    // 触发首次状态创建（pre-step 与 session/event 都会创建并回放）
    const d = await fake.listeners.get('agent/pre-step')[0]({ agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0, '旧用户豁免与旧压缩提醒都不应让新实例在 pre-step 注入消息')
    // 模拟新轮：一个普通步骤无交付，因为豁免未被继承，后续应进入检查点而非跳过
    const deliver = (type, data) => { const e = { type, data, seq: session.log.length, time: Date.now() }; session.log.push(e); session.seq = session.log.length; fake.emit('session/event', session, e) }
    for (let n = 2; n <= 6; n += 1) { deliver('step/start', { turn: 1, step: n }); deliver('step/end', { turn: 1, step: n }) }
    await Promise.resolve()
    assert.equal(agent.calls.cancel.length, 1, '无豁免时第 6 步成为检查点缺报并暂停')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('pre-step：next() 拒绝/返回非 enter/信号已取消时不预清、不注入；enter 时才预清上一轮状态', async () => {
  const h = await setup({
    config: {
      mode: 'enforce', deliverableRoots: ['.'], ui: { language: 'zh' }, firstCheckpointSteps: 2, repeatIntervalSteps: 2,
      maxStepsPerTurn: 100, maxCheckpointsPerTurn: 20, maxBarrenCheckpoints: 10, noProgressPauseAfter: 5,
      pauseOnMissedCommitment: true, pauseOnMissingReport: true,
    },
  })
  try {
    // 第 1、2 步无交付 → 第 3 步为检查点；用合规 commit_write 报告建立 Commitment。
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 })
    const reportArgs = { evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: '写交付文件', targetPath: 'out.html' } }
    h.deliver('tool/call', { turn: 1, step: 3, callId: 'r3', name: 'loop_escape_report', arguments: JSON.stringify(reportArgs) })
    h.deliver('tool/result', { turn: 1, step: 3, message: { id: 'res-r3', role: 'tool', toolCallId: 'r3', content: [], isError: false } })
    h.deliver('step/end', { turn: 1, step: 3 })
    // 第 4 步无交付 → 下一步（第 5 步）预置 pendingCheckpoint。
    h.deliver('step/start', { turn: 1, step: 4 }); h.deliver('step/end', { turn: 1, step: 4 })

    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const userMsg = { id: 'u-reject', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please continue' }] }
    const decideEnter = async () => ({ kind: 'enter', messages: [] })
    const callPre = (messages, next, signal = new AbortController().signal) =>
      pre({ agent: h.agent, messages, turn: 1, step: 5, signal }, next)

    // next() 抛错：错误原样上抛，且不预清。
    const boom = new Error('rejected by downstream')
    await assert.rejects(() => callPre([userMsg], async () => { throw boom }), err => err === boom)
    // 非 enter 决策：原样返回，不预清、不注入。
    const denied = { kind: 'reject', messages: [] }
    const dDenied = await callPre([userMsg], async () => denied)
    assert.equal(dDenied, denied)
    assert.equal(dDenied.messages.length, 0)
    // 信号已取消：不预清、不注入。
    const aborted = new AbortController(); aborted.abort()
    const dAborted = await callPre([userMsg], decideEnter, aborted.signal)
    assert.equal(dAborted.messages.length, 0)
    // 状态保留：pendingCheckpoint 与 commitment 都仍在，下一步仍注入检查点并显示未兑现承诺。
    const kept = await callPre([], decideEnter)
    assert.equal(kept.messages.length, 1)
    assert.equal(kept.messages[0].source.kind, 'loop-escape')
    assert.match(kept.messages[0].content[0].text, /检查点/)
    assert.match(kept.messages[0].content[0].text, /out\.html/)
    // 正常 enter：预清完成，本次与紧随的下一步都不再注入上一轮检查点/承诺。
    const cleared = await callPre([userMsg], decideEnter)
    assert.equal(cleared.messages.length, 0)
    const nextPre = await callPre([], decideEnter)
    assert.equal(nextPre.messages.length, 0)
    // 预清后重新累计 2 步无交付再次得到检查点，且不再显示旧承诺。
    h.deliver('step/start', { turn: 1, step: 5 }); h.deliver('step/end', { turn: 1, step: 5 })
    h.deliver('step/start', { turn: 1, step: 6 }); h.deliver('step/end', { turn: 1, step: 6 })
    const again = await callPre([], decideEnter)
    assert.equal(again.messages.length, 1)
    assert.match(again.messages[0].content[0].text, /检查点/)
    assert.doesNotMatch(again.messages[0].content[0].text, /out\.html/)
  } finally { h.cleanup() }
})

test('pendingPause 无活跃 Agent 时派发 PAUSE_FAILED 清理；后续检查点仍可触发', async () => {
  const h = await setup({ config: { mode: 'enforce', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 100 } })
  try {
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 })
    h.fake.state.agents.delete('s1')
    h.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 0)
    assert.ok(h.fake.logs.some(([, m]) => /NO_LIVE_AGENT/.test(m)), '应记录无活跃 Agent 日志')
    // 恢复活跃 Agent 后下一步应可正常成为检查点（未被残留 pendingPause 抑制）。
    h.fake.state.agents.set('s1', h.agent)
    h.deliver('step/start', { turn: 1, step: 4 }); h.deliver('step/end', { turn: 1, step: 4 })
    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const d = await pre({ agent: h.agent, messages: [], turn: 1, step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 1)
    assert.match(d.messages[0].content[0].text, /检查点/)
  } finally { h.cleanup() }
})

test('pendingPause 在微任务执行前模式切离 enforce：派发 PAUSE_SKIPPED 清理，后续检查点仍可触发', async () => {
  const h = await setup({ config: { mode: 'enforce', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 100 } })
  try {
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 }); h.deliver('step/end', { turn: 1, step: 3 })
    h.baseConfig.mode = 'report'
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 0)
    assert.ok(h.fake.logs.some(([, m]) => /PAUSE_SKIPPED|MODE_NOT_ENFORCE|mode/.test(m)), '应记录模式切离 enforce 的跳过日志')
    h.baseConfig.mode = 'enforce'
    h.deliver('step/start', { turn: 1, step: 4 }); h.deliver('step/end', { turn: 1, step: 4 })
    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const d = await pre({ agent: h.agent, messages: [], turn: 1, step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 1)
    assert.match(d.messages[0].content[0].text, /检查点/)
  } finally { h.cleanup() }
})

test('observe 模式：真实写入仍结算交付（settlements deliveries=1、stepsSinceProgress=0、不暂停、wouldCheckpoint 不触发）', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 100 } })
  try {
    const file = path.join(h.dir, 'deliverable.js')
    fs.writeFileSync(file, 'old\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    const hook = h.fake.listeners.get('fs/write-intent')[0]
    const actor = { callId: 'w-obs', name: 'write', agent: h.agent, parent: undefined, host: undefined }
    await hook({ abs: file }, actor, async () => ({ ok: true }))
    fs.writeFileSync(file, 'new content\n')
    h.deliver('tool/call', { turn: 1, step: 1, callId: 'w-obs', name: 'write', arguments: '{}' })
    h.deliver('tool/result', { turn: 1, step: 1, message: { id: 'res-w-obs', role: 'tool', toolCallId: 'w-obs', content: [], isError: false } })
    h.deliver('step/end', { turn: 1, step: 1 })
    const settledLog = h.fake.logs.map(([, m]) => m).find(m => m.includes('step settled'))
    assert.ok(settledLog)
    const settle = JSON.parse(settledLog.slice(settledLog.indexOf('{')))
    assert.equal(settle.deliveries, 1, 'observe 模式应结算有效交付')
    assert.equal(settle.stepsSinceProgress, 0, '有效交付后无交付步数应清零')
    assert.equal(settle.effectiveMode, 'observe')
    // 不暂停、不排队暂停
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 0)
    // 后续继续无交付达到阈值时只记录 wouldCheckpoint，不进入检查点步骤
    for (let n = 2; n <= 4; n += 1) {
      h.deliver('step/start', { turn: 1, step: n }); h.deliver('step/end', { turn: 1, step: n })
    }
    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const d = await pre({ agent: h.agent, messages: [], turn: 1, step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0, 'observe 模式不注入检查点消息')
    assert.equal(h.agent.calls.cancel.length, 0)
  } finally { h.cleanup() }
})

test('onIntent 预过滤：根外与 ignored 路径不读取文件哈希，但写入意图仍记录并结算为 outside-roots/ignored', async () => {
  const calls = []
  const h = await setup({
    config: { mode: 'enforce', deliverableRoots: ['deliverables'], ignoredRoots: ['ignored-dir'], firstCheckpointSteps: 5, repeatIntervalSteps: 5, maxStepsPerTurn: 100 },
    deps: {
      inspectFile: (abs, max) => { calls.push(abs); return inspectFileForProgress(abs, max) },
    },
  })
  try {
    const inside = path.join(h.dir, 'deliverables', 'ok.txt')
    const outside = path.join(h.dir, 'outside.txt')
    const ignored = path.join(h.dir, 'deliverables', 'ignored-dir', 'skip.txt')
    fs.mkdirSync(path.dirname(inside), { recursive: true })
    fs.mkdirSync(path.dirname(ignored), { recursive: true })
    fs.writeFileSync(inside, 'old')
    fs.writeFileSync(outside, 'old')
    fs.writeFileSync(ignored, 'old')
    h.deliver('step/start', { turn: 1, step: 1 })
    const hook = h.fake.listeners.get('fs/write-intent')[0]
    const fire = async (callId, abs) => {
      const actor = { callId, name: 'write', agent: h.agent, parent: undefined, host: undefined }
      await hook({ abs }, actor, async () => ({ ok: true }))
      h.deliver('tool/call', { turn: 1, step: 1, callId, name: 'write', arguments: '{}' })
      h.deliver('tool/result', { turn: 1, step: 1, message: { id: 'res-' + callId, role: 'tool', toolCallId: callId, content: [], isError: false } })
    }
    await fire('w-inside', inside)
    const afterInside = [...calls]
    await fire('w-outside', outside)
    await fire('w-ignored', ignored)
    // onIntent 阶段只有根内未忽略路径读取了哈希
    assert.deepEqual(afterInside, [inside])
    assert.equal(calls.includes(outside), false, '根外路径不应哈希')
    assert.equal(calls.includes(ignored), false, 'ignored 路径不应哈希')
    h.deliver('step/end', { turn: 1, step: 1 })
    const settledLog = h.fake.logs.map(([, m]) => m).find(m => m.includes('step settled'))
    const settle = JSON.parse(settledLog.slice(settledLog.indexOf('{')))
    assert.equal(settle.deliveries, 0)
    assert.equal(settle.nonSettled, 3, '三条意图都应进入结算并因 outside-roots/ignored/no-baseline 等原因未结算')
  } finally { h.cleanup() }
})

test('onIntent 单步写入意图数量封顶 MAX_WRITE_INTENTS=64，超出后告警一次且不再派发', async () => {
  const h = await setup({
    config: { mode: 'enforce', deliverableRoots: ['.'], firstCheckpointSteps: 5, repeatIntervalSteps: 5, maxStepsPerTurn: 100 },
    deps: { inspectFile: () => ({ kind: 'file', hash: 'h' }) },
  })
  try {
    h.deliver('step/start', { turn: 1, step: 1 })
    const hook = h.fake.listeners.get('fs/write-intent')[0]
    for (let i = 0; i < 70; i += 1) {
      const abs = path.join(h.dir, '..', 'outside-' + i + '.txt')
      await hook({ abs }, { callId: 'w-' + i, name: 'write', agent: h.agent, parent: undefined, host: undefined }, async () => ({ ok: true }))
    }
    const capWarns = h.fake.logs.filter(([, m]) => m.includes('write intent cap 64'))
    assert.equal(capWarns.length, 1, '封顶告警只记录一次')
    h.deliver('step/end', { turn: 1, step: 1 })
    const settledLog = h.fake.logs.map(([, m]) => m).find(m => m.includes('step settled'))
    const settle = JSON.parse(settledLog.slice(settledLog.indexOf('{')))
    assert.equal(settle.nonSettled, 64, '只记录 64 条写意图')
  } finally { h.cleanup() }
})

test('ui.language=auto：规则段语言随最近真实用户消息切换，非真实用户消息不切换', async () => {
  const h = await setup({ config: { mode: 'observe', ui: { language: 'auto' } } })
  try {
    const section = () => h.fake.sections.get('loop-escape:rules').text()
    assert.match(section(), /收敛规则/, '无用户消息时回退中文')
    h.deliver('user/message', { id: 'u-en', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please fix this bug in English.' }] })
    assert.match(section(), /Convergence rules/)
    assert.doesNotMatch(section(), /收敛规则/)
    h.deliver('user/message', { id: 'g-en', source: { kind: 'goal' }, content: [{ type: 'text', text: 'goal English text should be ignored' }] })
    assert.match(section(), /Convergence rules/, '非真实用户消息不改变语言')
    h.deliver('user/message', { id: 'u-zh', source: { kind: 'user' }, content: [{ type: 'text', text: '请用中文继续修复。' }] })
    assert.match(section(), /收敛规则/)
    assert.doesNotMatch(section(), /Convergence rules/)
  } finally { h.cleanup() }
})

test('goal 轮暂停后 cancel 不可用：记录 warn 并在 PAUSE_DONE info 标记 cancelSkipped，不抛出', async () => {
  const h = await setup({ config: { mode: 'enforce', pauseGoalRounds: true } })
  try {
    let phase = 'active'
    h.fake.state.goals = {
      get() { return { id: 'g1', revision: 1, phase } },
      pause() { phase = 'paused'; return { id: 'g1', revision: 2, phase } },
    }
    h.agent.cancel = undefined
    h.deliver('user/message', { id: 'ug', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 }); h.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.ok(h.fake.logs.some(([lvl, m]) => lvl === 'warn' && /cancel skipped: agent\.cancel is not available/.test(m)), 'safeCancel 应记录缺 cancel 能力原因')
    assert.ok(h.fake.logs.some(([lvl, m]) => lvl === 'warn' && /goal pause cancel skipped/.test(m)), '应记录 goal pause cancel 跳过 warn')
    assert.ok(h.fake.logs.some(([lvl, m]) => lvl === 'info' && /goal paused .* cancelSkipped=true/.test(m)), 'PAUSE_DONE 日志应含 cancelSkipped')
    assert.equal(h.agent.calls.cancel.length, 0)
  } finally { h.cleanup() }
})

test('goal pause 遇 stale revision 第二次仍失败时返回 GOAL_STALE_REVISION 且清理 pendingPause', async () => {
  const h = await setup({ config: { mode: 'enforce', pauseGoalRounds: true } })
  try {
    let attempts = 0
    h.fake.state.goals = {
      get() { return { id: 'g1', revision: 1, phase: 'active' } },
      pause() { attempts += 1; const e = new Error('stale'); e.code = 'GOAL_STALE_REVISION'; throw e },
    }
    h.deliver('user/message', { id: 'ug', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [] })
    h.deliver('step/start', { turn: 1, step: 1 }); h.deliver('step/end', { turn: 1, step: 1 })
    h.deliver('step/start', { turn: 1, step: 2 }); h.deliver('step/end', { turn: 1, step: 2 })
    h.deliver('step/start', { turn: 1, step: 3 }); h.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(attempts, 2)
    assert.ok(h.fake.logs.some(([, m]) => /goal pause failed: GOAL_STALE_REVISION/.test(m)))
    assert.equal(h.agent.calls.cancel.length, 0)
    // pendingPause 已由 PAUSE_FAILED 清理：后续恢复 enforce 模式时新检查点可再次触发
    h.deliver('step/start', { turn: 1, step: 4 }); h.deliver('step/end', { turn: 1, step: 4 })
    const pre = h.fake.listeners.get('agent/pre-step')[0]
    const d = await pre({ agent: h.agent, messages: [], turn: 1, step: 5, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.match(d.messages[0].content[0].text, /检查点/)
  } finally { h.cleanup() }
})

test('fs/edit-intent 与 fs/write-intent 同样抓基线；fs/delete-intent 跳过；next() 抛错原样传播且不抓基线', async () => {
  const calls = []
  const h = await setup({
    config: { mode: 'enforce', deliverableRoots: ['.'], firstCheckpointSteps: 5, repeatIntervalSteps: 5, maxStepsPerTurn: 100 },
    deps: { inspectFile: (abs, max) => { calls.push(abs); return inspectFileForProgress(abs, max) } },
  })
  try {
    const file = path.join(h.dir, 'edit-me.js')
    fs.writeFileSync(file, 'v1')
    h.deliver('step/start', { turn: 1, step: 1 })
    const editHook = h.fake.listeners.get('fs/edit-intent')[0]
    const delHook = h.fake.listeners.get('fs/delete-intent')[0]
    const actor = { callId: 'e1', name: 'edit', agent: h.agent, parent: undefined, host: undefined }
    await editHook({ abs: file }, actor, async () => ({ ok: true }))
    assert.deepEqual(calls, [file])
    await delHook({ abs: file }, { ...actor, callId: 'd1', name: 'delete' }, async () => ({ ok: true }))
    assert.deepEqual(calls, [file], 'delete-intent 不抓基线')
    const boom = new Error('next failed')
    await assert.rejects(() => editHook({ abs: file }, { ...actor, callId: 'e2' }, async () => { throw boom }), err => err === boom)
    assert.equal(calls.includes(file), true)
    assert.equal(calls.length, 1, 'next() 抛错时不抓基线')
  } finally { h.cleanup() }
})

// ---------------------------------------------------------------- 交付物看板（timeline 模式）
function timelineTreeData(tasks, receipt) {
  const data = { version: 1, sessionId: 's1', callId: 'call-x', tree: { id: 'board-1', title: '看板', tasks } }
  if (receipt !== undefined) data.receipt = receipt
  return data
}
function timelineTask(id, over = {}) {
  return { id, parent: null, title: id, status: 'active', done: [0, 1], note: '', details: '', ...over }
}

test('glue timeline：pre-step 注入 boardCheckpointText 文案；enforce 下有实质更新且无未兑现不 cancel；report 只记日志', async () => {
  for (const mode of ['enforce', 'report']) {
    const h = await setup({ config: { mode, checkpointSource: 'timeline', deliverableRoots: [] } })
    try {
      for (let n = 1; n <= 2; n += 1) { h.deliver('step/start', { turn: 1, step: n }); h.deliver('step/end', { turn: 1, step: n }) }
      const d = await h.fake.listeners.get('agent/pre-step')[0]({ agent: h.agent, messages: [], turn: 1, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(d.messages.length, 1)
      assert.equal(d.messages[0].source.kind, 'loop-escape')
      assert.match(d.messages[0].source.summary, /board checkpoint/)
      assert.match(d.messages[0].content[0].text, /【loop-escape 看板检查点】/)
      assert.match(d.messages[0].content[0].text, /timeline_tasks/)
      assert.match(d.messages[0].content[0].text, /进展核验未启用/)
      h.deliver('step/start', { turn: 1, step: 3 })
      h.deliver('plugin:timeline/tree', timelineTreeData([timelineTask('a', { status: 'done', done: [1, 1], note: '完成' })], { tasks: ['a'] }))
      h.deliver('step/end', { turn: 1, step: 3 })
      await Promise.resolve()
      const settled = h.fake.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
      assert.equal(settled.length, 1, '应恰好结算一个检查点步')
      assert.match(settled[0], /"board":\{"updated":true,"enabled":false/)
      assert.equal(h.agent.calls.cancel.length, 0, mode + ' 不应暂停')
      if (mode === 'report') assert.match(settled[0], /"wouldPause":false/)
    } finally { h.cleanup() }
  }
})

test('glue timeline：无更新或仅 receipt:null → missing-board-update 暂停；仅建树（无 receipt）也不算更新', async () => {
  for (const variant of ['none', 'receipt-null', 'build-only']) {
    const h = await setup({ config: { mode: 'enforce', checkpointSource: 'timeline', deliverableRoots: [] } })
    try {
      for (let n = 1; n <= 2; n += 1) { h.deliver('step/start', { turn: 1, step: n }); h.deliver('step/end', { turn: 1, step: n }) }
      h.deliver('step/start', { turn: 1, step: 3 })
      if (variant === 'receipt-null') h.deliver('plugin:timeline/tree', timelineTreeData([timelineTask('a')], null))
      if (variant === 'build-only') h.deliver('plugin:timeline/tree', timelineTreeData([timelineTask('a')], undefined))
      h.deliver('step/end', { turn: 1, step: 3 })
      await Promise.resolve()
      assert.equal(h.agent.calls.cancel.length, 1, variant + ' 应暂停')
      assert.match(h.agent.calls.cancel[0].cause.reason, /检查点周期内未更新交付物看板/)
      const settled = h.fake.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
      assert.match(settled[0], /"pauseReason":"missing-board-update"/)
    } finally { h.cleanup() }
  }
})

test('glue timeline：缺失/未归属的 done 卡在 enforce 下按 missed-commitment 暂停并带卡片详情', async () => {
  const h = await setup({ config: { mode: 'enforce', checkpointSource: 'timeline', deliverableRoots: ['.'], ignoredRoots: [] } })
  try {
    for (let n = 1; n <= 2; n += 1) { h.deliver('step/start', { turn: 1, step: n }); h.deliver('step/end', { turn: 1, step: n }) }
    h.deliver('step/start', { turn: 1, step: 3 })
    h.deliver('plugin:timeline/tree', timelineTreeData([timelineTask('k', { status: 'done', done: [1, 1], note: '完成', details: 'target: ghost.txt' })], { tasks: ['k'] }))
    h.deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 1)
    // cancel 原因沿用 REASON_TEXT 的 missed-commitment 文案（与 report 模式一致）；具体卡片与原因码在结算日志与 lastPauseDecision.detail
    assert.match(h.agent.calls.cancel[0].cause.reason, /^loop-escape-paused: /)
    assert.match(h.agent.calls.cancel[0].cause.reason, /未出现有效交付/)
    const settled = h.fake.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.match(settled[0], /"pauseReason":"missed-commitment"/)
    assert.match(settled[0], /"unverifiedDone":\[\{"id":"k","title":"k","target":"ghost\.txt","reason":"missing"\}\]/)
    // pre-step 下一次注入读取 lastBoardAudit，包含未兑现卡片与原因
    const d = await h.fake.listeners.get('agent/pre-step')[0]({ agent: h.agent, messages: [], turn: 1, step: 4, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0, '已暂停/非待检查点时不注入')
  } finally { h.cleanup() }
})

test('glue timeline：回放历史不把旧 tree 计为本周期更新；实时到达的实质 tree 更新保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-board-replay-'))
  try {
    const history = [
      { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 1, type: 'step/end', data: { turn: 1, step: 1 } },
      { seq: 2, type: 'plugin:timeline/tree', data: timelineTreeData([timelineTask('a')], { tasks: ['a'] }) },
    ]
    // 场景A：首次事件是实时 step/start，回放跳过它；随后实时 tree 更新，检查点结算应为 updated:true
    const fake = makeFakeCtx()
    createPlugin(makeFakeDefiner()).apply(fake.ctx, normalizeConfig({ mode: 'report', checkpointSource: 'timeline', firstCheckpointSteps: 1, repeatIntervalSteps: 2, deliverableRoots: [] }))
    const session = makeSession('s2', dir, [...history])
    const agent = makeAgent(session)
    fake.state.agents.set('s2', agent)
    const push = (type, data) => { const e = { type, data, seq: session.log.length, time: Date.now() }; session.log.push(e); session.seq = session.log.length; fake.emit('session/event', session, e) }
    push('step/start', { turn: 1, step: 2 })
    push('plugin:timeline/tree', timelineTreeData([timelineTask('a', { status: 'done', done: [1, 1], note: 'ok' })], { tasks: ['a'] }))
    push('step/end', { turn: 1, step: 2 })
    const settled = fake.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.equal(settled.length, 1)
    assert.match(settled[0], /"board":\{"updated":true/)
    // 场景B：首次创建经 pre-step（无 liveEvent），回放后 boardUpdateSeen 必须为 false；随后第一个检查点无更新 → updated:false
    const fake2 = makeFakeCtx()
    createPlugin(makeFakeDefiner()).apply(fake2.ctx, normalizeConfig({ mode: 'report', checkpointSource: 'timeline', firstCheckpointSteps: 1, repeatIntervalSteps: 2, deliverableRoots: [] }))
    const history2 = [
      { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 1, type: 'step/end', data: { turn: 1, step: 1 } },
      { seq: 2, type: 'plugin:timeline/tree', data: timelineTreeData([timelineTask('a')], { tasks: ['a'] }) },
    ]
    const session2 = makeSession('s3', dir, [...history2])
    const agent2 = makeAgent(session2)
    fake2.state.agents.set('s3', agent2)
    await fake2.listeners.get('agent/pre-step')[0]({ agent: agent2, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    const push2 = (type, data) => { const e = { type, data, seq: session2.log.length, time: Date.now() }; session2.log.push(e); session2.seq = session2.log.length; fake2.emit('session/event', session2, e) }
    push2('step/start', { turn: 1, step: 2 })
    push2('step/end', { turn: 1, step: 2 })
    const settled2 = fake2.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.match(settled2[0], /"board":\{"updated":false/)
    assert.match(settled2[0], /"pauseReason":"missing-board-update"/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('glue timeline：全新会话首条实时事件为 step/end 时不误判重启；快照含历史 step/end 时降级为 unverifiableDone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-board-fresh-'))
  try {
    const doneCard = [timelineTask('k', { status: 'done', done: [1, 1], note: 'x', details: 'target: ghost.txt' })]
    // 重启降级场景：目标文件存在但内容不在 delivered（delivered 只含重启后的新写入），才落入 unverified-after-restart
    fs.writeFileSync(path.join(dir, 'present.txt'), 'old delivery')
    const restartCard = [timelineTask('k', { status: 'done', done: [1, 1], note: 'x', details: 'target: present.txt' })]
    // 全新会话：先 step/start 再 step/end（同一会话实时首事件为 step/start），继续到检查点
    const fake = makeFakeCtx()
    createPlugin(makeFakeDefiner()).apply(fake.ctx, normalizeConfig({ mode: 'report', checkpointSource: 'timeline', firstCheckpointSteps: 1, repeatIntervalSteps: 2, deliverableRoots: [dir] }))
    const session = makeSession('s4', dir, [])
    const agent = makeAgent(session)
    fake.state.agents.set('s4', agent)
    const push = (type, data) => { const e = { type, data, seq: session.log.length, time: Date.now() }; session.log.push(e); session.seq = session.log.length; fake.emit('session/event', session, e) }
    push('step/start', { turn: 1, step: 1 }); push('step/end', { turn: 1, step: 1 })
    push('step/start', { turn: 1, step: 2 })
    push('plugin:timeline/tree', timelineTreeData(doneCard, { tasks: ['k'] }))
    push('step/end', { turn: 1, step: 2 })
    const settled = fake.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.match(settled[0], /"unverifiedDone":\[\{"id":"k"/)
    assert.match(settled[0], /"unverifiableDone":\[\]/)
    // 首条实时事件就是 step/end（宿主已把它 commit 进快照）：回放跳过它，仍不降级
    const fake3 = makeFakeCtx()
    createPlugin(makeFakeDefiner()).apply(fake3.ctx, normalizeConfig({ mode: 'report', checkpointSource: 'timeline', firstCheckpointSteps: 1, repeatIntervalSteps: 2, deliverableRoots: [dir] }))
    const session3 = makeSession('s6', dir, [])
    const agent3 = makeAgent(session3)
    fake3.state.agents.set('s6', agent3)
    const e0 = { seq: 0, type: 'step/end', data: { turn: 1, step: 1 }, time: Date.now() }
    session3.log.push(e0); session3.seq = 1; fake3.emit('session/event', session3, e0)
    const push3 = (type, data) => { const e = { type, data, seq: session3.log.length, time: Date.now() }; session3.log.push(e); session3.seq = session3.log.length; fake3.emit('session/event', session3, e) }
    // 此步 end 无 step/start 会被 onStepEnd 忽略；再补一个完整普通步后进入检查点
    push3('step/start', { turn: 1, step: 2 }); push3('step/end', { turn: 1, step: 2 })
    push3('step/start', { turn: 1, step: 3 })
    push3('plugin:timeline/tree', timelineTreeData(doneCard, { tasks: ['k'] }))
    push3('step/end', { turn: 1, step: 3 })
    const settled3 = fake3.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.equal(settled3.length, 1)
    assert.match(settled3[0], /"unverifiedDone":\[\{"id":"k"/)
    assert.match(settled3[0], /"unverifiableDone":\[\]/)
    // 历史含 step/end（此处经 pre-step 首次创建，无 liveEvent）→ deliveredRecovered=false；虚拟 done 卡进 unverifiableDone，enforce 下不暂停
    const fake2 = makeFakeCtx()
    createPlugin(makeFakeDefiner()).apply(fake2.ctx, normalizeConfig({ mode: 'enforce', checkpointSource: 'timeline', firstCheckpointSteps: 1, repeatIntervalSteps: 2, deliverableRoots: [dir] }))
    const session2 = makeSession('s5', dir, [
      { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } }, { seq: 1, type: 'step/end', data: { turn: 1, step: 1 } },
    ])
    const agent2 = makeAgent(session2)
    fake2.state.agents.set('s5', agent2)
    await fake2.listeners.get('agent/pre-step')[0]({ agent: agent2, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    const push2 = (type, data) => { const e = { type, data, seq: session2.log.length, time: Date.now() }; session2.log.push(e); session2.seq = session2.log.length; fake2.emit('session/event', session2, e) }
    push2('step/start', { turn: 1, step: 2 })
    push2('plugin:timeline/tree', timelineTreeData(restartCard, { tasks: ['k'] }))
    push2('step/end', { turn: 1, step: 2 })
    await Promise.resolve()
    const settled2 = fake2.logs.filter(([, m]) => m.includes('step settled') && m.includes('"checkpoint":true')).map(([, m]) => m)
    assert.equal(settled2.length, 1)
    assert.match(settled2[0], /"unverifiableDone":\[\{"id":"k","title":"k","target":"present\.txt","reason":"unverified-after-restart"\}\]/)
    assert.match(settled2[0], /"unverifiedDone":\[\]/)
    assert.equal(agent2.calls.cancel.length, 0, '重启降级后不因历史 done 卡暂停')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('glue timeline：loop_escape_report 被提前拒绝，不创建会话条目、不写 lastReport；validateReport 直接调用同样被拒', async () => {
  const h = await setup({ config: { checkpointSource: 'timeline' } })
  try {
    const tool = h.fake.tools.get('loop_escape_report')
    const good = { evidence: [], decisions: [], outcome: 'no_progress', nextAction: { summary: '继续' } }
    await assert.rejects(() => tool.execute(good, { agent: h.agent, callId: 'c1' }), err => err.name === 'ToolArgsError' && err.violations.some(v => v.includes('checkpointSource is timeline')))
    for (const args of [good, null, 'str', []]) {
      const r = validateReport(args, { checkpointSource: 'timeline', cwd: h.dir, deliverableRoots: [] })
      assert.equal(r.ok, false)
      assert.deepEqual(r.violations, ['checkpointSource is timeline: loop_escape_report is not used; update the Timeline board with timeline_tasks'])
    }
    const h2 = await setup({ config: { checkpointSource: 'report' } })
    try {
      const out = await h2.fake.tools.get('loop_escape_report').execute(good, { agent: h2.agent, callId: 'c2' })
      assert.equal(out.accepted, true)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

// ---- OPS 工具写入归属（PTC 派发旁听）----
// 构造一次直接 PTC 调用的起始事件；nested 时 parentCallId 指向上一级 subCallId。
function opsStart(callId, name, args, { nested = false, rootId = 'root-1' } = {}) {
  return {
    type: 'tool/ptc-dispatch-start',
    data: {
      rootCallId: rootId,
      parentCallId: nested ? rootId + '|outer' : rootId,
      subCallId: callId,
      name,
      arguments: args,
    },
  }
}
function opsEnd(callId, name, args, { isError = false, rootId = 'root-1' } = {}) {
  return {
    type: 'tool/ptc-dispatch',
    data: { rootCallId: rootId, parentCallId: rootId, subCallId: callId, name, arguments: args, isError, content: [] },
  }
}
function settledLogs(fake) {
  return fake.logs.map(([, m]) => m).filter(m => m.includes('step settled')).map(m => JSON.parse(m.slice(m.indexOf('{'))))
}

test('OPS 归属：ops_write_file 直接 PTC 调用在写入前抓基线，新建与覆盖都结算为有效交付', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 } })
  try {
    const created = path.join(h.dir, 'deliverables', 'new.txt')
    const overwritten = path.join(h.dir, 'deliverables', 'old.txt')
    fs.mkdirSync(path.dirname(created), { recursive: true })
    fs.writeFileSync(overwritten, 'old\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    // 第一条：相对路径新建（expectedRevision: 'absent'）
    const a1 = { path: 'deliverables/new.txt', content: 'hello\n', expectedRevision: 'absent' }
    h.deliver(opsStart('root-1|root-1:ptc:1', 'ops_write_file', a1).type, opsStart('root-1|root-1:ptc:1', 'ops_write_file', a1).data)
    fs.writeFileSync(created, 'hello\n')
    h.deliver(opsEnd('root-1|root-1:ptc:1', 'ops_write_file', a1).type, opsEnd('root-1|root-1:ptc:1', 'ops_write_file', a1).data)
    // 第二条：绝对路径覆盖
    const a2 = { path: overwritten, content: 'new\n', expectedRevision: 'any' }
    h.deliver(opsStart('root-1|root-1:ptc:2', 'ops_write_file', a2).type, opsStart('root-1|root-1:ptc:2', 'ops_write_file', a2).data)
    fs.writeFileSync(overwritten, 'new\n')
    h.deliver(opsEnd('root-1|root-1:ptc:2', 'ops_write_file', a2).type, opsEnd('root-1|root-1:ptc:2', 'ops_write_file', a2).data)
    h.deliver('step/end', { turn: 1, step: 1 })
    const settled = settledLogs(h.fake)
    assert.equal(settled.length, 1)
    assert.equal(settled[0].deliveries, 2, '两条 ops_write_file 都应在 step/end 结算为有效交付')
    assert.equal(settled[0].nonSettled, 0)
    // 有效交付后无交付步数清零，且 observe 模式不暂停
    assert.equal(settled[0].stepsSinceProgress, 0)
    await Promise.resolve()
    assert.equal(h.agent.calls.cancel.length, 0)
  } finally { h.cleanup() }
})

test('OPS 归属：ops_edit_file 老文件改写结算为有效交付，未产生哈希变化的 dryRun 跳过且不读基线', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 } })
  try {
    const file = path.join(h.dir, 'note.md')
    fs.writeFileSync(file, 'line one\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    const args = { path: file, expectedRevision: 'any', edits: [{ oldText: 'line one', newText: 'line two' }] }
    const s = opsStart('root-1|root-1:ptc:1', 'ops_edit_file', args)
    h.deliver(s.type, s.data)
    fs.writeFileSync(file, 'line two\n')
    const e = opsEnd('root-1|root-1:ptc:1', 'ops_edit_file', args)
    h.deliver(e.type, e.data)
    h.deliver('step/end', { turn: 1, step: 1 })
    let settled = settledLogs(h.fake)
    assert.equal(settled[0].deliveries, 1)
    assert.equal(settled[0].nonSettled, 0)
    // dryRun 预览：不记录写入意图（即使文件碰巧被写成别的哈希也不归属）
    h.deliver('step/start', { turn: 1, step: 2 })
    const dryArgs = { path: file, expectedRevision: 'any', dryRun: true, edits: [{ oldText: 'line two', newText: 'line three' }] }
    const ds = opsStart('root-1|root-1:ptc:2', 'ops_edit_file', dryArgs)
    h.deliver(ds.type, ds.data)
    fs.writeFileSync(file, 'line three\n')
    const de = opsEnd('root-1|root-1:ptc:2', 'ops_edit_file', dryArgs)
    h.deliver(de.type, de.data)
    h.deliver('step/end', { turn: 1, step: 2 })
    settled = settledLogs(h.fake)
    assert.equal(settled[1].deliveries, 0, 'dryRun 不归属')
    assert.equal(settled[1].nonSettled, 0, 'dryRun 连写入意图都不记录')
  } finally { h.cleanup() }
})

test('OPS 归属边界：isError 失败、嵌套 PTC、白名单外工具均不记意图不算交付', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 } })
  try {
    const file = path.join(h.dir, 'x.txt')
    fs.writeFileSync(file, 'old\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    // 失败调用：工具管线判定错误前/后落盘均不算（callStatus=error → write-failed）
    const a1 = { path: file, content: 'v1', expectedRevision: 'any' }
    const s1 = opsStart('root-1|root-1:ptc:1', 'ops_write_file', a1)
    h.deliver(s1.type, s1.data)
    fs.writeFileSync(file, 'v1\n')
    const e1 = opsEnd('root-1|root-1:ptc:1', 'ops_write_file', a1, { isError: true })
    h.deliver(e1.type, e1.data)
    // 嵌套层级：parentCallId 不是 rootCallId → 直接跳过，无意图
    const a2 = { path: file, content: 'v2', expectedRevision: 'any' }
    const s2 = opsStart('root-1|root-1:ptc:2', 'ops_write_file', a2, { nested: true })
    h.deliver(s2.type, s2.data)
    fs.writeFileSync(file, 'v2\n')
    const e2 = opsEnd('root-1|root-1:ptc:2', 'ops_write_file', a2)
    h.deliver(e2.type, e2.data)
    // 白名单外：ops_bash、ops_replace、ops_copy
    for (const [i, name] of [['3', 'ops_bash'], ['4', 'ops_replace'], ['5', 'ops_copy']]) {
      const s = opsStart('root-1|root-1:ptc:' + i, name, { path: file, to: file + '.bak', command: 'echo hi' })
      h.deliver(s.type, s.data)
      const e = opsEnd('root-1|root-1:ptc:' + i, name, { path: file, to: file + '.bak', command: 'echo hi' })
      h.deliver(e.type, e.data)
    }
    h.deliver('step/end', { turn: 1, step: 1 })
    const settled = settledLogs(h.fake)
    assert.equal(settled[0].deliveries, 0)
    // 仅失败的 ops_write_file 产生了 1 条意图（结算为 write-failed）；嵌套与白名单外不记意图
    assert.equal(settled[0].nonSettled, 1)
    // 仅失败的 ops_write_file 有工具调用记录（onToolCall 记录全部 PTC 调用）
    const settledAll = h.fake.logs.map(([, m]) => m)
    assert.equal(settled.length, 1)
  } finally { h.cleanup() }
})

test('OPS 归属预过滤：根外与 ignored 路径不读基线但保留意图，结算为 outside-roots / ignored', async () => {
  const calls = []
  const h = await setup({
    config: { mode: 'observe', deliverableRoots: ['deliverables'], ignoredRoots: ['ignored-dir'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 },
    deps: { inspectFile: (abs, max) => { calls.push(abs); return inspectFileForProgress(abs, max) } },
  })
  try {
    const inside = path.join(h.dir, 'deliverables', 'ok.txt')
    const outside = path.join(h.dir, 'outside.txt')
    const ignored = path.join(h.dir, 'deliverables', 'ignored-dir', 'skip.txt')
    fs.mkdirSync(path.dirname(inside), { recursive: true })
    fs.mkdirSync(path.dirname(ignored), { recursive: true })
    fs.writeFileSync(inside, 'old'); fs.writeFileSync(outside, 'old'); fs.writeFileSync(ignored, 'old')
    h.deliver('step/start', { turn: 1, step: 1 })
    const fire = (n, abs) => {
      const args = { path: abs, content: 'new\n', expectedRevision: 'any' }
      const s = opsStart('root-1|root-1:ptc:' + n, 'ops_write_file', args)
      h.deliver(s.type, s.data)
      fs.writeFileSync(abs, 'new-' + n + '\n')
      const e = opsEnd('root-1|root-1:ptc:' + n, 'ops_write_file', args)
      h.deliver(e.type, e.data)
    }
    fire(1, inside)
    assert.deepEqual(calls, [inside], '只有根内未忽略路径在基线捕获时读取')
    fire(2, outside)
    fire(3, ignored)
    assert.deepEqual(calls, [inside], '根外与 ignored 路径不读基线')
    h.deliver('step/end', { turn: 1, step: 1 })
    const settled = settledLogs(h.fake)
    assert.equal(settled[0].deliveries, 1, '仅根内未忽略路径结算')
    assert.equal(settled[0].nonSettled, 2, '根外与 ignored 各记一条未结算')
  } finally { h.cleanup() }
})

test('OPS 归属去重与封顶：同一 subCallId 同一路径重复 start 只记一条意图；超过 MAX_WRITE_INTENTS 后告警一次', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 } })
  try {
    const file = path.join(h.dir, 'dup.txt')
    fs.writeFileSync(file, 'old\n')
    h.deliver('step/start', { turn: 1, step: 1 })
    const args = { path: file, content: 'new\n', expectedRevision: 'any' }
    for (let k = 0; k < 2; k += 1) {
      const s = opsStart('root-1|root-1:ptc:1', 'ops_write_file', args)
      h.deliver(s.type, s.data)
    }
    fs.writeFileSync(file, 'new\n')
    const e = opsEnd('root-1|root-1:ptc:1', 'ops_write_file', args)
    h.deliver(e.type, e.data)
    h.deliver('step/end', { turn: 1, step: 1 })
    let settled = settledLogs(h.fake)
    assert.equal(settled[0].deliveries, 1)
    assert.equal(settled[0].nonSettled, 0, '重复 start 不产生第二条意图')
    // 封顶：单步 70 次不同调用
    h.deliver('step/start', { turn: 1, step: 2 })
    for (let i = 0; i < 70; i += 1) {
      const a = { path: path.join(h.dir, 'many-' + i + '.txt'), content: 'x', expectedRevision: 'absent' }
      const s = opsStart('root-1|root-1:ptc:' + (100 + i), 'ops_write_file', a)
      h.deliver(s.type, s.data)
    }
    const capWarns = h.fake.logs.filter(([, m]) => m.includes('write intent cap 64'))
    assert.equal(capWarns.length, 1, '封顶告警只记录一次')
    h.deliver('step/end', { turn: 1, step: 2 })
    settled = settledLogs(h.fake)
    assert.equal(settled[1].nonSettled, 64, '最多记录 64 条 OPS 写入意图')
  } finally { h.cleanup() }
})

test('OPS 归属：tool/call 直接调用形态（非 PTC）同样补记，且 started 在 step 之外或参数非法时跳过', async () => {
  const h = await setup({ config: { mode: 'observe', deliverableRoots: ['.'], firstCheckpointSteps: 10, repeatIntervalSteps: 10, maxStepsPerTurn: 100 } })
  try {
    const file = path.join(h.dir, 'direct.txt')
    fs.writeFileSync(file, 'old\n')
    // step 之外：不记意图
    const a0 = { path: file, content: 'x', expectedRevision: 'any' }
    const out0 = opsStart('call_0', 'ops_write_file', a0, { rootId: 'call_0' })
    h.deliver('tool/call', { turn: 1, step: 1, callId: 'call_0', name: 'ops_write_file', arguments: a0 })
    h.deliver('step/end', { turn: 1, step: 1 }) // 尚未 step/start，onStepEnd 忽略
    assert.equal(settledLogs(h.fake).length, 0)
    h.deliver('step/start', { turn: 1, step: 1 })
    // arguments 为 JSON 字符串（tool/call 日志形态）
    h.deliver('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'ops_write_file', arguments: JSON.stringify(a0) })
    fs.writeFileSync(file, 'direct-new\n')
    h.deliver('tool/result', { turn: 1, step: 1, message: { id: 'res-call_1', role: 'tool', toolCallId: 'call_1', content: [], isError: false } })
    // 非法参数：数组、缺 path、dryRun —— 均跳过
    for (const [cid, args] of [['call_2', []], ['call_3', { content: 'x' }], ['call_4', { path: '', content: 'x' }], ['call_5', 'not-json'], ['call_6', { path: file, dryRun: true }]]) {
      h.deliver('tool/call', { turn: 1, step: 1, callId: cid, name: 'ops_write_file', arguments: args })
    }
    h.deliver('step/end', { turn: 1, step: 1 })
    const settled = settledLogs(h.fake)
    assert.equal(settled.length, 1)
    assert.equal(settled[0].deliveries, 1)
    assert.equal(settled[0].nonSettled, 0, '非法/缺 path/dryRun 参数均不记意图')
  } finally { h.cleanup() }
})
