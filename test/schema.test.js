/**
 * Host 配置 schema 与入口测试：默认值对拍、可编辑字段边界、旧配置兼容、
 * volatile 引用原地更新、glue 动态读取与入口 settings 策略。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config } from '../lib/schema.js'
import { DEFAULTS, normalizeConfig, auditConfig, unwrapConfig } from '../lib/config.js'
import { createPlugin } from '../lib/glue.js'
import * as entry from '../lib/index.js'

const WRITE = Symbol.for('cosmokit.volatile.write')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeFakeCtx() {
  const listeners = new Map()
  const tools = new Map()
  const sections = new Map()
  const injections = []
  const presentations = []
  const logs = []
  const ctx = {
    logger: { info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]) },
    on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); return () => {} },
    get() { return undefined },
    agents: { get() { return undefined } },
    tools: { register(def) { tools.set(def.name, def); return () => {} } },
    systemPrompt: { section(def) { sections.set(def.name, def); return () => {} } },
    fs: { processPath(target) { return target.abs } },
    inject(names, cb) {
      injections.push(names)
      cb({
        effect(fn) { fn(); return () => {} },
        get(name) {
          if (name === 'settings') return { configure(policy, fiber) { presentations.push([policy, fiber]); return () => {} } }
          return ctx.get(name) ?? ctx[name]
        },
      })
    },
  }
  const emit = (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args) }
  return { ctx, tools, sections, listeners, emit, injections, presentations, logs }
}

function makeFakeDefiner() {
  const defineTool = def => ({ ...def, schema: { name: def.name, description: def.description, parameters: def.parameters } })
  class ToolArgsError extends Error { constructor(v) { super(v.join('; ')); this.name = 'ToolArgsError'; this.violations = v } }
  return { defineTool, ToolArgsError, createUserMessage: m => ({ id: 'm-' + Math.random(), role: 'user', ...m }) }
}

test('空配置经 schema 解析后规整结果与 DEFAULTS 完全一致', () => {
  const parsed = Config({})
  assert.deepEqual(normalizeConfig(parsed), { ...DEFAULTS })
})

test('根 schema 与 enabled/telemetry 保持普通字段，其余 20 个字段为 volatile', () => {
  assert.equal(Config.meta.volatile, undefined)
  assert.equal(Config.dict.enabled.meta.volatile, undefined)
  assert.equal(Config.dict.telemetry.meta.volatile, undefined)
  const volatileKeys = Object.entries(Config.dict).filter(([, node]) => node.meta.volatile === true).map(([key]) => key)
  const expected = [
    'mode', 'checkpointSource', 'boardVerification', 'boardMaxTargetsPerTask',
    'firstCheckpointSteps', 'repeatIntervalSteps', 'maxStepsPerTurn', 'maxCheckpointsPerTurn',
    'maxBarrenCheckpoints', 'noProgressPauseAfter', 'pauseOnMissedCommitment', 'pauseOnMissingReport',
    'pauseOnNeedUser', 'pauseGoalRounds', 'exemptKinds', 'deliverableRoots', 'ignoredRoots',
    'maxHashFileBytes', 'prompt', 'ui',
  ]
  assert.deepEqual(volatileKeys.sort(), expected.sort())
  const parsed = Config({})
  assert.equal(parsed.enabled, true)
  assert.equal(typeof parsed.get, 'undefined')
  assert.equal(typeof parsed.mode.get, 'function')
  assert.equal(WRITE in parsed.mode, true)
  assert.equal(parsed.mode.get(), 'report')
  assert.deepEqual(parsed.prompt.get(), DEFAULTS.prompt)
  assert.notEqual(parsed.prompt.get(), Config({}).prompt.get())
})

test('schema 不拒绝旧模式名与非法类型，由 normalizeConfig/auditConfig 容错与告警', () => {
  let parsed
  assert.doesNotThrow(() => {
    parsed = Config({ mode: 'shadow', firstCheckpointSteps: 'bad', pauseOnNeedUser: 0, exemptKinds: ['research', 'bogus'], prompt: { rules: 'yes', rulesText: 42 }, ui: { language: 'xx' }, telemetry: true })
  })
  const normalized = normalizeConfig(parsed)
  assert.equal(normalized.mode, 'observe')
  assert.equal(normalized.firstCheckpointSteps, DEFAULTS.firstCheckpointSteps)
  assert.equal(normalized.pauseOnNeedUser, true)
  assert.deepEqual(normalized.exemptKinds, ['research'])
  assert.equal(normalized.prompt.rules, true)
  assert.equal(normalized.prompt.rulesText, null)
  assert.equal(normalized.ui.language, 'auto')
  assert.equal(normalized.telemetry, false)
  const problems = auditConfig(parsed)
  assert.ok(problems.some(p => /mode=shadow 是旧名/.test(p)))
  assert.ok(problems.some(p => /firstCheckpointSteps 必须是正整数/.test(p)))
  assert.ok(problems.some(p => /telemetry 开关不生效/.test(p)))
  assert.ok(problems.some(p => /exemptKinds 含未知类型 bogus/.test(p)))
})

test('prompt 与 ui 容器本身类型非法时 schema 不抛错，由 normalizeConfig 回退默认', () => {
  for (const bad of [{ prompt: 'oops' }, { prompt: 42 }, { prompt: [] }, { ui: 'xx' }, { ui: 42 }, { ui: [] }]) {
    let parsed
    assert.doesNotThrow(() => { parsed = Config(bad) }, `不应拒绝 ${JSON.stringify(bad)}`)
    const normalized = normalizeConfig(parsed)
    assert.equal(normalized.prompt.rules, true)
    assert.equal(normalized.prompt.rulesText, null)
    assert.equal(normalized.prompt.postCompactionReminder, true)
    assert.equal(normalized.ui.language, 'auto')
  }
  const normalized = normalizeConfig(Config({ prompt: { rules: false, extra: 1 } }))
  assert.equal(normalized.prompt.rules, false)
})

test('规范模式名与合法值原样保留，prompt.rulesText 保留原始多行文本', () => {
  const parsed = Config({ mode: 'enforce', prompt: { rulesText: '第一行\n第二行', rules: false }, ui: { language: 'en' }, deliverableRoots: ['src', ' docs '], ignoredRoots: [] })
  const normalized = normalizeConfig(parsed)
  assert.equal(normalized.mode, 'enforce')
  assert.equal(normalized.prompt.rulesText, '第一行\n第二行')
  assert.equal(normalized.prompt.rules, false)
  assert.equal(normalized.ui.language, 'en')
  assert.deepEqual(normalized.deliverableRoots, ['src', 'docs'])
  assert.deepEqual(normalized.ignoredRoots, [])
  assert.deepEqual(auditConfig(parsed), [])
})

test('Loader 原地写入 volatile 引用后，normalizeConfig 读出新值且引用身份不变', () => {
  const live = Config({ mode: 'observe', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 50, prompt: { rules: true } })
  const modeRef = live.mode
  const promptRef = live.prompt
  const candidate = Config({ mode: 'enforce', firstCheckpointSteps: 4, repeatIntervalSteps: 3, maxStepsPerTurn: 60, prompt: { rules: false } })
  modeRef[WRITE](candidate.mode.get())
  live.firstCheckpointSteps[WRITE](candidate.firstCheckpointSteps.get())
  live.repeatIntervalSteps[WRITE](candidate.repeatIntervalSteps.get())
  live.maxStepsPerTurn[WRITE](candidate.maxStepsPerTurn.get())
  promptRef[WRITE](candidate.prompt.get())
  assert.equal(live.mode, modeRef)
  assert.equal(live.prompt, promptRef)
  const normalized = normalizeConfig(live)
  assert.equal(normalized.mode, 'enforce')
  assert.equal(normalized.firstCheckpointSteps, 4)
  assert.equal(normalized.repeatIntervalSteps, 3)
  assert.equal(normalized.maxStepsPerTurn, 60)
  assert.equal(normalized.prompt.rules, false)
  assert.deepEqual(auditConfig(live), [])
})

test('unwrapConfig 递归解包嵌套引用与数组，保留普通对象副本且不修改入参', () => {
  const ref = value => ({ get: () => value, [WRITE]() {} })
  const raw = { a: ref('x'), list: [ref(1), { b: ref({ c: ref(true) }) }], plain: { d: [1, 2] } }
  const out = unwrapConfig(raw)
  assert.deepEqual(out, { a: 'x', list: [1, { b: { c: true } }], plain: { d: [1, 2] } })
  assert.notEqual(out.plain, raw.plain)
  assert.notEqual(out.plain.d, raw.plain.d)
  assert.equal(out.list[1].b.get, undefined)
  const cyclic = { get: () => cyclic, [WRITE]() {} }
  assert.equal(unwrapConfig(cyclic), undefined)
  assert.equal(unwrapConfig(null), null)
  const protoKey = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}')
  const safe = unwrapConfig(protoKey)
  assert.equal(Object.getPrototypeOf(safe), Object.prototype)
  assert.equal({}.polluted, undefined)
  assert.deepEqual(Object.keys(safe).sort(), ['__proto__', 'ok'])
})

test('glue 传入 live Config 时无需重新 apply：volatile 写入 rule 开关与模式立即生效', async () => {
  const live = Config({ mode: 'observe', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 50 })
  const fake = makeFakeCtx()
  createPlugin(makeFakeDefiner()).apply(fake.ctx, live)
  const section = fake.sections.get('loop-escape:rules')
  assert.match(section.text(), /收敛规则/)
  const candidate = Config({ mode: 'enforce', prompt: { rules: false } })
  live.prompt[WRITE](candidate.prompt.get())
  assert.equal(section.text(), '')
  live.mode[WRITE](candidate.mode.get())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-schema-'))
  try {
    const log = []
    const session = { id: 's1', header: { cwd: dir, origin: undefined }, seq: 0, snapshotEvents() { return log } }
    const agent = { id: 's1', session, status: 'running', calls: [], cancel(cause, opts) { this.calls.push([cause, opts]) } }
    fake.ctx.agents.get = id => (id === 's1' ? agent : undefined)
    const deliver = (type, data) => { const event = { type, data, seq: log.length, time: Date.now() }; log.push(event); session.seq = log.length; fake.emit('session/event', session, event) }
    deliver('user/message', { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '实现任务' }] })
    deliver('step/start', { turn: 1, step: 1 }); deliver('step/end', { turn: 1, step: 1 })
    deliver('step/start', { turn: 1, step: 2 }); deliver('step/end', { turn: 1, step: 2 })
    const pre = fake.listeners.get('agent/pre-step')[0]
    const decision = await pre({ agent, messages: [], turn: 1, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /检查点/)
    deliver('step/start', { turn: 1, step: 3 }); deliver('step/end', { turn: 1, step: 3 })
    await Promise.resolve()
    assert.equal(agent.calls.length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('loader/volatile-update 后重新审计配置并记录告警', () => {
  const live = Config({ mode: 'observe' })
  const fake = makeFakeCtx()
  createPlugin(makeFakeDefiner()).apply(fake.ctx, live)
  assert.equal(fake.logs.length, 0)
  const candidate = Config({ mode: 'shadow', telemetry: true })
  live.mode[WRITE](candidate.mode.get())
  live.telemetry = true
  fake.emit('loader/volatile-update', [['mode']])
  const warns = fake.logs.filter(([level]) => level === 'warn').map(([, m]) => m)
  assert.ok(warns.some(m => /mode=shadow 是旧名/.test(m)))
  assert.ok(warns.some(m => /telemetry 开关不生效/.test(m)))
})

test('入口导出带 Config 的 default 对象并关闭 settings 自动生成表单', () => {
  assert.equal(entry.default.Config, Config)
  assert.equal(entry.Config, Config)
  assert.equal(entry.name, 'dsh-loop-escape')
  assert.deepEqual(entry.inject, [])
  const fake = makeFakeCtx()
  const fiber = { uid: 1 }
  fake.ctx.fiber = fiber
  entry.apply(fake.ctx, normalizeConfig({ enabled: false }))
  assert.equal(fake.tools.size, 0)
  assert.equal(fake.sections.size, 0)
  assert.deepEqual(fake.injections, [['settings']])
  assert.deepEqual(fake.presentations, [[{ auto: false }, fiber]])
})

test('清单声明 ./client 导出、web 客户端平台与 schemastery peer 依赖', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(Array.isArray(pkg.dsh.client.inject))
  assert.match(pkg.peerDependencies['@deepseek-ai/schemastery'], /^>=3\.18\.5 <4\.0\.0$/)
  assert.ok(pkg.files.includes('lib/'))
  assert.ok(fs.existsSync(path.join(ROOT, pkg.exports['./client'])))
})

test('checkpointSource / boardVerification / boardMaxTargetsPerTask 的规整、审计与 volatile 标记', () => {
  // 默认值与合法边界
  const base = normalizeConfig({})
  assert.equal(base.checkpointSource, 'report')
  assert.equal(base.boardVerification, true)
  assert.equal(base.boardMaxTargetsPerTask, 8)
  assert.equal(normalizeConfig({ checkpointSource: 'timeline' }).checkpointSource, 'timeline')
  assert.equal(normalizeConfig({ boardVerification: false }).boardVerification, false)
  assert.equal(normalizeConfig({ boardMaxTargetsPerTask: 1 }).boardMaxTargetsPerTask, 1)
  assert.equal(normalizeConfig({ boardMaxTargetsPerTask: 32 }).boardMaxTargetsPerTask, 32)
  assert.deepEqual(auditConfig({ checkpointSource: 'timeline', boardVerification: false, boardMaxTargetsPerTask: 32 }), [])
  assert.deepEqual(auditConfig({ checkpointSource: 'report', boardVerification: true, boardMaxTargetsPerTask: 1 }), [])
  // 非法值回退并各告警一条
  const badSource = normalizeConfig({ checkpointSource: 'xxx' })
  assert.equal(badSource.checkpointSource, 'report')
  assert.ok(auditConfig({ checkpointSource: 'xxx' }).some(p => p.includes('checkpointSource=xxx') && p.includes('report')))
  for (const bad of ['yes', 1, null, []]) {
    assert.equal(normalizeConfig({ boardVerification: bad }).boardVerification, true, `boardVerification=${String(bad)} 应回退 true`)
    assert.ok(auditConfig({ boardVerification: bad }).some(p => p.includes('boardVerification')), `boardVerification=${String(bad)} 应告警`)
  }
  for (const bad of [0, 33, -1, 1.5, '8', NaN]) {
    assert.equal(normalizeConfig({ boardMaxTargetsPerTask: bad }).boardMaxTargetsPerTask, 8, `boardMaxTargetsPerTask=${String(bad)} 应回退 8`)
    assert.ok(auditConfig({ boardMaxTargetsPerTask: bad }).some(p => p.includes('boardMaxTargetsPerTask') && p.includes('1–32')), `boardMaxTargetsPerTask=${String(bad)} 应告警`)
  }
  // schema 解析后三键为 volatile 引用
  const parsed = Config({ checkpointSource: 'timeline', boardVerification: false, boardMaxTargetsPerTask: 16 })
  for (const key of ['checkpointSource', 'boardVerification', 'boardMaxTargetsPerTask']) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} 应为 volatile`)
  }
  const normalized = normalizeConfig(parsed)
  assert.equal(normalized.checkpointSource, 'timeline')
  assert.equal(normalized.boardVerification, false)
  assert.equal(normalized.boardMaxTargetsPerTask, 16)
})
