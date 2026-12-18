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

async function setup({ config = {}, events = [] } = {}) {
  const fake = makeFakeCtx()
  const deps = makeFakeDefiner()
  const plugin = createPlugin(deps)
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
