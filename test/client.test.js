/**
 * lib/client.js 浏览器端配置界面的单元测试与最小渲染冒烟。
 *
 * 客户端 bundle 是惰性 CJS：先搭 globalThis.window.__ModuleLoader__.load 捕获注册，
 * 再动态 import 触发；factory 内只允许 require('react')，由测试注入的最小 hooks
 * 运行时驱动真实组件执行。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS as HOST_DEFAULTS, normalizeConfig } from '../lib/config.js'

let captured = null
const hadWindow = Object.hasOwn(globalThis, 'window')
const previousWindow = globalThis.window
globalThis.window = {
  __ModuleLoader__: {
    load: (entry) => { captured = entry },
  },
}

await import('../lib/client.js')

// 与其他测试文件同进程运行时，结束后恢复原来的 window，避免污染后续用例
after(() => {
  if (hadWindow) globalThis.window = previousWindow
  else delete globalThis.window
})

const ReactShim = {
  createElement: (type, props, ...children) => ({
    type,
    props: children.length > 0 ? { ...(props ?? {}), children } : { ...(props ?? {}) },
  }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useMemo: (factory) => factory(),
}

const bundle = captured.factory((name) => {
  if (name === 'react') return ReactShim
  throw new Error(`unexpected require: ${name}`)
})
const { normalizeDraft, cloneDraft, sameDraft, toConfig, validateDraft, splitLines, formUsable, DEFAULTS } = bundle.__internals

test('bundle 以包名注册，导出 inject 与 apply', () => {
  assert.equal(captured.id, 'dsh-loop-escape')
  assert.equal(typeof captured.factory, 'function')
  assert.deepEqual(bundle.inject, ['slots', 'locale', 'configForms'])
  assert.equal(typeof bundle.apply, 'function')
  assert.equal(bundle.Config, undefined)
})

/** 最小 ctx 替身：记录注册动作；configForms 可省略以覆盖降级路径。 */
function makeCtx(options = {}) {
  const calls = { locale: [], slots: [], effects: [], namespaces: [] }
  const controller = {
    getSnapshot: () => ({ status: 'loading', value: undefined, writable: false }),
    subscribe: () => () => {},
    mutate: (ops, revision) => Promise.resolve(true),
  }
  const registrations = () => calls.slots.filter((entry) => typeof entry === 'object')
  const ctx = {
    effect: (factory, label) => { calls.effects.push(label); return factory() },
    locale: {
      register: (ns, dict) => { calls.locale.push({ ns, dict }); return () => {} },
      bind: (ns) => (key) => (ns === 'dsh-loop-escape' && key === 'settingsNav' ? '跳出循环' : key),
    },
    slots: {
      inject: (name, factory) => { calls.slots.push(name); factory() },
      register: (options, component) => { calls.slots.push({ options, component }); return () => {} },
    },
  }
  if (options.configForms !== false) {
    ctx.configForms = {
      get: (namespace) => { calls.namespaces.push(namespace); return controller },
    }
  }
  return { ctx, calls, controller, registrations }
}

test('apply 注册 locale 与 plugins.row.config 槽位', () => {
  const { ctx, calls, registrations } = makeCtx()
  bundle.apply(ctx)
  assert.equal(calls.locale.length, 1)
  assert.equal(calls.locale[0].ns, 'dsh-loop-escape')
  assert.ok(calls.locale[0].dict.zh && calls.locale[0].dict.en)
  assert.ok(calls.slots.includes('plugins.row.config'))
  const reg = registrations().find((entry) => entry.options.name === 'plugins.row.config')
  assert.equal(reg.options.key, 'dsh-loop-escape#loop-escape')
  assert.equal(reg.options.locale, 'dsh-loop-escape')
  assert.equal(reg.options.order, 10)
  assert.equal(typeof reg.component, 'function')
  assert.ok(calls.effects.some((label) => String(label).includes('styles')))
})

test('apply 注册 settings.section 并透传控制器与 mutate', async () => {
  const { ctx, calls, controller, registrations } = makeCtx()
  bundle.apply(ctx)
  assert.deepEqual(calls.namespaces, ['loop-escape'])
  const section = registrations().find((entry) => entry.options.name === 'settings.section')
  assert.ok(section, '应注册 settings.section')
  assert.equal(section.options.id, 'loop-escape')
  assert.equal(section.options.locale, 'dsh-loop-escape')
  assert.equal(section.options.order, 20)
  assert.equal(typeof section.options.label, 'function')
  assert.equal(section.options.label(), '跳出循环')
  const injection = section.options.inject()
  assert.equal(injection.hooks.configForm, controller)
  const ops = [{ op: 'set', path: [], value: {} }]
  const result = injection.mutate(ops, 5)
  assert.equal(result.constructor, Promise)
  assert.equal(await result, true)
  assert.equal(typeof section.component, 'function')
})

test('缺少 configForms 时不注册 settings.section 且不抛错', () => {
  const { ctx, calls, registrations } = makeCtx({ configForms: false })
  assert.doesNotThrow(() => bundle.apply(ctx))
  assert.ok(!calls.slots.includes('settings.section'))
  assert.ok(calls.slots.includes('plugins.row.config'))
  assert.ok(!registrations().some((entry) => entry.options.name === 'settings.section'))
})

test('apply 在缺少 slots / locale 服务时安全退出', () => {
  assert.doesNotThrow(() => bundle.apply({ effect: (f) => f(), locale: undefined, slots: undefined }))
  assert.doesNotThrow(() => bundle.apply({}))
  assert.doesNotThrow(() => bundle.apply(undefined))
})

test('__internals.DEFAULTS 与宿主 lib/config.js 的 DEFAULTS 逐项一致', () => {
  for (const key of [
    'mode', 'firstCheckpointSteps', 'repeatIntervalSteps', 'maxStepsPerTurn', 'maxCheckpointsPerTurn',
    'maxBarrenCheckpoints', 'noProgressPauseAfter', 'pauseOnMissedCommitment', 'pauseOnMissingReport',
    'pauseOnNeedUser', 'pauseGoalRounds', 'exemptKinds', 'deliverableRoots', 'ignoredRoots',
    'maxHashFileBytes', 'prompt', 'ui',
  ]) {
    assert.deepEqual(DEFAULTS[key], HOST_DEFAULTS[key], `DEFAULTS.${key} 应与宿主一致`)
  }
  assert.equal(DEFAULTS.enabled, undefined)
  assert.equal(DEFAULTS.telemetry, undefined)
})

test('DEFAULTS 字段集合与宿主 DEFAULTS 精确对齐（parity，仅排除 enabled 与 telemetry）', () => {
  const hostKeys = Object.keys(HOST_DEFAULTS).sort()
  const clientKeys = Object.keys(DEFAULTS).sort()
  assert.deepEqual(
    clientKeys,
    hostKeys.filter((key) => key !== 'enabled' && key !== 'telemetry'),
    '客户端 DEFAULTS 必须覆盖宿主除 enabled / telemetry 外的全部字段',
  )
  for (const key of clientKeys) {
    assert.deepEqual(DEFAULTS[key], HOST_DEFAULTS[key], `DEFAULTS.${key} 应与宿主完全一致`)
  }
  // 宿主多出的字段只能是表单不编辑的 enabled 与 telemetry
  assert.deepEqual(hostKeys.filter((key) => !Object.hasOwn(DEFAULTS, key)), ['enabled', 'telemetry'])
})

test('normalizeDraft 默认值与空输入', () => {
  const draft = normalizeDraft(undefined)
  assert.equal(draft.mode, 'report')
  assert.equal(draft.firstCheckpointSteps, '20')
  assert.equal(draft.repeatIntervalSteps, '10')
  assert.equal(draft.maxStepsPerTurn, '120')
  assert.equal(draft.maxCheckpointsPerTurn, '8')
  assert.equal(draft.maxBarrenCheckpoints, '4')
  assert.equal(draft.noProgressPauseAfter, '2')
  assert.equal(draft.maxHashFileBytes, '1048576')
  assert.deepEqual(draft.exemptKinds, ['research', 'readonly', 'debug'])
  assert.equal(draft.deliverableRoots, '')
  assert.equal(draft.ignoredRoots, DEFAULTS.ignoredRoots.join('\n'))
  assert.deepEqual(draft.prompt, { rules: true, rulesText: '', postCompactionReminder: true })
  assert.deepEqual(draft.ui, { language: 'auto' })
  for (const flag of ['pauseOnMissedCommitment', 'pauseOnMissingReport', 'pauseOnNeedUser', 'pauseGoalRounds']) {
    assert.equal(draft[flag], true)
  }
})

test('normalizeDraft 兼容旧模式名并回退未知值', () => {
  assert.equal(normalizeDraft({ mode: 'shadow' }).mode, 'observe')
  assert.equal(normalizeDraft({ mode: 'audit' }).mode, 'report')
  assert.equal(normalizeDraft({ mode: 'active' }).mode, 'enforce')
  assert.equal(normalizeDraft({ mode: 'observe' }).mode, 'observe')
  assert.equal(normalizeDraft({ mode: 'report' }).mode, 'report')
  assert.equal(normalizeDraft({ mode: ' enforce ' }).mode, 'enforce')
  assert.equal(normalizeDraft({ mode: 'bogus' }).mode, 'report')
  assert.equal(normalizeDraft({ mode: 42 }).mode, 'report')
  assert.equal(normalizeDraft({ mode: 'constructor' }).mode, 'report')
  assert.equal(normalizeDraft({ mode: '__proto__' }).mode, 'report')
})

test('normalizeDraft 非法数值回退默认、合法数值转字符串', () => {
  const draft = normalizeDraft({
    firstCheckpointSteps: 0,
    repeatIntervalSteps: -1,
    maxStepsPerTurn: 1.5,
    maxCheckpointsPerTurn: NaN,
    maxBarrenCheckpoints: '8',
    noProgressPauseAfter: Number.MAX_SAFE_INTEGER + 1,
    maxHashFileBytes: 0,
  })
  assert.equal(draft.firstCheckpointSteps, '20')
  assert.equal(draft.repeatIntervalSteps, '10')
  assert.equal(draft.maxStepsPerTurn, '120')
  assert.equal(draft.maxCheckpointsPerTurn, '8')
  assert.equal(draft.maxBarrenCheckpoints, '4')
  assert.equal(draft.noProgressPauseAfter, '2')
  assert.equal(draft.maxHashFileBytes, '0')
  const valid = normalizeDraft({ firstCheckpointSteps: 3, maxHashFileBytes: 0, maxStepsPerTurn: 9007199254740991 })
  assert.equal(valid.firstCheckpointSteps, '3')
  assert.equal(valid.maxHashFileBytes, '0')
  assert.equal(valid.maxStepsPerTurn, '9007199254740991')
  assert.equal(normalizeDraft({ maxHashFileBytes: -5 }).maxHashFileBytes, '1048576')
})

test('normalizeDraft 数组与布尔字段的容错', () => {
  const draft = normalizeDraft({
    exemptKinds: ['debug', 'unknown', 'research', 'debug', 3],
    deliverableRoots: [' src ', '', 7, 'docs/guide'],
    ignoredRoots: null,
    pauseOnMissedCommitment: 'yes',
    pauseOnMissingReport: 1,
    pauseOnNeedUser: null,
    pauseGoalRounds: false,
  })
  assert.deepEqual(draft.exemptKinds, ['research', 'debug'])
  assert.equal(draft.deliverableRoots, 'src\ndocs/guide')
  assert.equal(draft.ignoredRoots, DEFAULTS.ignoredRoots.join('\n'))
  assert.equal(draft.pauseOnMissedCommitment, true)
  assert.equal(draft.pauseOnMissingReport, true)
  assert.equal(draft.pauseOnNeedUser, true)
  assert.equal(draft.pauseGoalRounds, false)
  assert.deepEqual(normalizeDraft({ exemptKinds: 'research' }).exemptKinds, ['research', 'readonly', 'debug'])
  assert.equal(normalizeDraft({ ignoredRoots: [] }).ignoredRoots, '')
  assert.equal(normalizeDraft({ deliverableRoots: 'src' }).deliverableRoots, '')
})

test('normalizeDraft 处理 prompt / ui 字段', () => {
  const draft = normalizeDraft({
    prompt: { rules: false, rulesText: '  保留原文缩进  ', postCompactionReminder: false },
    ui: { language: 'en' },
  })
  assert.equal(draft.prompt.rules, false)
  assert.equal(draft.prompt.rulesText, '  保留原文缩进  ')
  assert.equal(draft.prompt.postCompactionReminder, false)
  assert.equal(draft.ui.language, 'en')
  const fallback = normalizeDraft({ prompt: { rules: 'no', rulesText: '   ', postCompactionReminder: 1 }, ui: { language: 'fr' } })
  assert.equal(fallback.prompt.rules, true)
  assert.equal(fallback.prompt.rulesText, '')
  assert.equal(fallback.prompt.postCompactionReminder, true)
  assert.equal(fallback.ui.language, 'auto')
  assert.equal(normalizeDraft({ prompt: { rulesText: 5 } }).prompt.rulesText, '')
})

test('toConfig 与 normalizeDraft 往返并输出完整 volatile 字段', () => {
  const draft = normalizeDraft({
    mode: 'active',
    firstCheckpointSteps: 5, repeatIntervalSteps: 7, maxStepsPerTurn: 50, maxCheckpointsPerTurn: 3,
    maxBarrenCheckpoints: 6, noProgressPauseAfter: 9, maxHashFileBytes: 0,
    pauseOnMissedCommitment: false, pauseOnMissingReport: false, pauseOnNeedUser: false, pauseGoalRounds: false,
    exemptKinds: ['debug', 'research'],
    deliverableRoots: [' src ', 'docs'], ignoredRoots: ['dist', 'tmp'],
    prompt: { rules: false, rulesText: '自定义规则\n第二行', postCompactionReminder: false },
    ui: { language: 'zh' },
    enabled: false, telemetry: true, extra: 'ignored',
  })
  const config = toConfig(draft)
  assert.deepEqual(Object.keys(config).sort(), [
    'boardMaxTargetsPerTask', 'boardVerification', 'checkpointSource',
    'deliverableRoots', 'exemptKinds', 'firstCheckpointSteps', 'ignoredRoots', 'maxBarrenCheckpoints',
    'maxCheckpointsPerTurn', 'maxHashFileBytes', 'maxStepsPerTurn', 'mode', 'noProgressPauseAfter',
    'pauseGoalRounds', 'pauseOnMissedCommitment', 'pauseOnMissingReport', 'pauseOnNeedUser',
    'prompt', 'repeatIntervalSteps', 'ui',
  ].sort())
  assert.equal(config.enabled, undefined)
  assert.equal(config.telemetry, undefined)
  assert.equal(config.extra, undefined)
  assert.equal(config.mode, 'enforce')
  assert.equal(config.firstCheckpointSteps, 5)
  assert.equal(config.repeatIntervalSteps, 7)
  assert.equal(config.maxStepsPerTurn, 50)
  assert.equal(config.maxCheckpointsPerTurn, 3)
  assert.equal(config.maxBarrenCheckpoints, 6)
  assert.equal(config.noProgressPauseAfter, 9)
  assert.equal(config.maxHashFileBytes, 0)
  assert.equal(config.pauseOnMissedCommitment, false)
  assert.equal(config.pauseOnMissingReport, false)
  assert.equal(config.pauseOnNeedUser, false)
  assert.equal(config.pauseGoalRounds, false)
  assert.deepEqual(config.exemptKinds, ['research', 'debug'])
  assert.deepEqual(config.deliverableRoots, ['src', 'docs'])
  assert.deepEqual(config.ignoredRoots, ['dist', 'tmp'])
  assert.equal(config.prompt.rulesText, '自定义规则\n第二行')
  assert.equal(config.prompt.rules, false)
  assert.equal(config.prompt.postCompactionReminder, false)
  assert.deepEqual(config.ui, { language: 'zh' })
  // 再规整回应与宿主 normalizeConfig 同口径，确认往返稳定
  const roundTrip = toConfig(normalizeDraft(config))
  assert.deepEqual(roundTrip, config)
  assert.deepEqual(normalizeDraft(roundTrip), draft)
})

test('toConfig 清洗数组、空白 rulesText 与未知枚举', () => {
  const draft = normalizeDraft({
    mode: 'shadow', exemptKinds: ['nope', 'readonly', 'readonly'],
    deliverableRoots: [' src ', '', 'docs', 7, '   '],
    ignoredRoots: [],
    prompt: { rulesText: '   \n\t  ' }, ui: { language: 'xx' },
  })
  // 草稿层的多行文本由 toConfig 逐行拆分并 trim 去空
  draft.deliverableRoots = '  src\r\n\n  docs  \n   '
  const config = toConfig(draft)
  assert.equal(config.mode, 'observe')
  assert.deepEqual(config.exemptKinds, ['readonly'])
  assert.deepEqual(config.deliverableRoots, ['src', 'docs'])
  assert.deepEqual(config.ignoredRoots, [])
  assert.equal(config.prompt.rulesText, null)
  assert.equal(config.ui.language, 'auto')
  // 行内空白保留，仅 trim 首尾
  assert.deepEqual(splitLines('  a  b  \n\n\t c \r\n'), ['a  b', 'c'])
})

test('validateDraft 六个正整数与 maxHashFileBytes 的边界', () => {
  const ok = normalizeDraft({})
  assert.deepEqual(validateDraft(ok), {})
  for (const key of ['firstCheckpointSteps', 'repeatIntervalSteps', 'maxStepsPerTurn', 'maxCheckpointsPerTurn', 'maxBarrenCheckpoints', 'noProgressPauseAfter']) {
    for (const bad of ['0', '-1', '1.5', 'abc', '', '   ', '1e3', '0x10', ' 2.0 ', '9007199254740992', '9007199254740993', '+2']) {
      assert.equal(validateDraft({ ...ok, [key]: bad })[key], 'errPositiveInt', `${key}=${JSON.stringify(bad)} 应报正整数错误`)
    }
    for (const bad of [null, undefined, NaN, 0, -1, 1.5, true]) {
      assert.equal(validateDraft({ ...ok, [key]: bad })[key], 'errPositiveInt', `${key}=${String(bad)} 应报正整数错误`)
    }
    for (const good of ['1', '2', ' 10 ', 7, '9007199254740991']) {
      assert.equal(validateDraft({ ...ok, [key]: good })[key], undefined, `${key}=${String(good)} 应合法`)
    }
  }
  assert.equal(validateDraft({ ...ok, maxHashFileBytes: '0' }).maxHashFileBytes, undefined)
  assert.equal(validateDraft({ ...ok, maxHashFileBytes: 0 }).maxHashFileBytes, undefined)
  assert.equal(validateDraft({ ...ok, maxHashFileBytes: '1048576' }).maxHashFileBytes, undefined)
  for (const bad of ['-1', '1.5', 'abc', '', '  ', '1e3', '01', '9007199254740992']) {
    assert.equal(validateDraft({ ...ok, maxHashFileBytes: bad }).maxHashFileBytes, 'errNonNegativeInt', `maxHash=$${bad}`)
  }
  const many = validateDraft({ ...ok, firstCheckpointSteps: '0', repeatIntervalSteps: 'x', maxHashFileBytes: '-2' })
  assert.deepEqual(many, { firstCheckpointSteps: 'errPositiveInt', repeatIntervalSteps: 'errPositiveInt', maxHashFileBytes: 'errNonNegativeInt' })
})

test('cloneDraft 深拷贝，sameDraft 稳定比较', () => {
  const draft = normalizeDraft({})
  const copy = cloneDraft(draft)
  assert.deepEqual(copy, draft)
  assert.notEqual(copy, draft)
  assert.notEqual(copy.prompt, draft.prompt)
  assert.notEqual(copy.ui, draft.ui)
  assert.notEqual(copy.exemptKinds, draft.exemptKinds)
  copy.prompt.rules = false
  copy.exemptKinds.push('debug')
  copy.ui.language = 'en'
  assert.equal(draft.prompt.rules, true)
  assert.deepEqual(draft.exemptKinds, ['research', 'readonly', 'debug'])
  assert.equal(draft.ui.language, 'auto')
  assert.equal(sameDraft(draft, cloneDraft(draft)), true)
  assert.equal(sameDraft(draft, { ...draft, mode: 'observe' }), false)
  assert.equal(sameDraft({ b: 1, a: [{ y: 1, x: 2 }] }, { a: [{ x: 2, y: 1 }], b: 1 }), true)
  assert.equal(sameDraft({ a: [1, 2] }, { a: [2, 1] }), false)
})

/** 与宿主 normalizeConfig 一致的容错口径（exemptKinds 客户端按固定顺序输出）。 */
test('toConfig(normalizeDraft(raw)) 与宿主 normalizeConfig 对常见原始输入一致', () => {
  const raws = [
    undefined,
    {},
    { mode: 'shadow', firstCheckpointSteps: 0, maxHashFileBytes: -1, prompt: { rulesText: '   ' } },
    { mode: 'audit', repeatIntervalSteps: 3, exemptKinds: ['research', 'debug'], deliverableRoots: [' src ', '', 'docs'], ignoredRoots: ['dist'], maxHashFileBytes: 0 },
    { mode: 'active', pauseOnNeedUser: false, pauseGoalRounds: 'no', prompt: { rules: false, rulesText: '  自定义  ', postCompactionReminder: false }, ui: { language: 'en' } },
    { mode: 'bogus', maxStepsPerTurn: 1.5, exemptKinds: 'research', deliverableRoots: 'src', ignoredRoots: null, ui: { language: 'fr' } },
  ]
  for (const raw of raws) {
    const host = normalizeConfig(raw)
    const client = toConfig(normalizeDraft(raw))
    const hostVolatile = { ...host }
    delete hostVolatile.enabled
    delete hostVolatile.telemetry
    assert.deepEqual(client, hostVolatile, `raw=${JSON.stringify(raw)}`)
  }
})

test('formUsable 与 splitLines 工具函数', () => {
  assert.equal(formUsable(null), false)
  assert.equal(formUsable({ state: null, mutate: () => {} }), false)
  assert.equal(formUsable({ state: {}, mutate: null }), false)
  assert.equal(formUsable({ state: {}, mutate: () => {} }), true)
  assert.deepEqual(splitLines(undefined), [])
  assert.deepEqual(splitLines('\n  \n'), [])
})

/** 最小 hooks 运行时：支持 useState / useRef / useMemo / useEffect，并把函数组件递归展开。 */
function createRuntime() {
  // 每个渲染键（对应一个组件实例）持有独立的 hooks 槽位，用于模拟同一页面同时挂载多个实例。
  const stores = new Map()
  let hooks = []
  let cursor = 0
  const pending = []
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length > 0 ? { ...(props ?? {}), children } : { ...(props ?? {}) },
    }),
    useState(initial) {
      const store = hooks
      const index = cursor++
      if (!(index in store)) store[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { store[index] = typeof next === 'function' ? next(store[index]) : next }
      return [store[index], set]
    },
    useRef(initial) {
      const store = hooks
      const index = cursor++
      if (!(index in store)) store[index] = { current: initial }
      return store[index]
    },
    useMemo(factory) {
      const store = hooks
      const index = cursor++
      if (!(index in store)) store[index] = factory()
      return store[index]
    },
    useEffect(fn, deps) {
      const store = hooks
      const index = cursor++
      const previous = store[index]
      const changed = !previous || !deps || deps.some((dep, at) => dep !== previous.deps[at])
      if (changed) pending.push(fn)
      store[index] = { deps: deps ?? null }
    },
  }
  function flush() {
    const queued = pending.splice(0, pending.length)
    for (const fn of queued) fn()
    return queued.length
  }
  function render(node) {
    return renderWith('default', node)
  }
  function renderWith(key, node) {
    if (!stores.has(key)) stores.set(key, [])
    hooks = stores.get(key)
    cursor = 0
    return walk(node)
  }
  function walk(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(walk)
    if (typeof node.type === 'function') return walk(node.type(node.props))
    const children = node.props?.children ?? []
    return { type: node.type, props: node.props, children: children.map(walk) }
  }
  return { React, render, renderWith, flush }
}

function collectTypes(node, into = []) {
  if (!node || typeof node !== 'object') return into
  if (Array.isArray(node)) { node.forEach((child) => collectTypes(child, into)); return into }
  if (node.type) into.push(node.type)
  if (node.children) node.children.forEach((child) => collectTypes(child, into))
  return into
}

function collectText(node, into = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return into
  if (typeof node === 'string' || typeof node === 'number') { into.push(String(node)); return into }
  if (Array.isArray(node)) { node.forEach((child) => collectText(child, into)); return into }
  const props = node.props ?? {}
  for (const key of ['value', 'placeholder']) {
    if (typeof props[key] === 'string' && props[key] !== '') into.push(props[key])
  }
  if (node.children) node.children.forEach((child) => collectText(child, into))
  return into
}

function findNodes(node, predicate, into = []) {
  if (!node || typeof node !== 'object') return into
  if (Array.isArray(node)) { node.forEach((child) => findNodes(child, predicate, into)); return into }
  if (predicate(node)) into.push(node)
  if (node.children) node.children.forEach((child) => findNodes(child, predicate, into))
  return into
}

/** 用指定 React 运行时重新加载 bundle，并经真实 apply 取回注册组件。 */
function loadBundle(React) {
  const b = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  let row = null
  let section = null
  b.apply({
    effect: (factory) => { factory(); return () => {} },
    locale: { register: () => () => {}, bind: () => (k) => k },
    slots: {
      inject: (_name, factory) => { factory() },
      register: (options, component) => {
        if (options.name === 'plugins.row.config') row = component
        if (options.name === 'settings.section') section = component
        return () => {}
      },
    },
    configForms: { get: () => ({ mutate: async () => true }) },
  })
  return { bundle: b, registered: row, section }
}

function readyForm(overrides = {}) {
  return {
    state: {
      status: 'ready',
      value: {
        mode: 'report', firstCheckpointSteps: 20, repeatIntervalSteps: 10, maxStepsPerTurn: 120,
        maxCheckpointsPerTurn: 8, maxBarrenCheckpoints: 4, noProgressPauseAfter: 2,
        pauseOnMissedCommitment: true, pauseOnMissingReport: true, pauseOnNeedUser: true, pauseGoalRounds: true,
        exemptKinds: ['research', 'readonly', 'debug'],
        deliverableRoots: ['src'], ignoredRoots: ['dist', 'tmp'], maxHashFileBytes: 1048576,
        prompt: { rules: true, rulesText: null, postCompactionReminder: true },
        ui: { language: 'auto' },
      },
      revision: 3,
      writable: true,
      ...overrides,
    },
    mutate: async () => true,
  }
}

function realT(dict) { return (key) => dict[key] }

/** 连续渲染直至 effect 稳定（首趟挂载 + 执行 effect 后再渲染）。 */
function settle(rt, Component, props) {
  let output = rt.render(rt.React.createElement(Component, props))
  for (let round = 0; round < 6; round += 1) {
    const ran = rt.flush()
    output = rt.render(rt.React.createElement(Component, props))
    if (ran === 0) break
  }
  return output
}

/** 用同一份 React 运行时加载 bundle，并以中文真实字典挂载 RuleForm 页面。 */
function mountPage(form, options = {}) {
  const rt = createRuntime()
  const loaded = loadBundle(rt.React)
  const dict = options.dict || loaded.bundle.UI_zh
  const props = { t: realT(dict), view: 'page', form }
  const render = () => settle(rt, loaded.registered, props)
  return { rt, loaded, props, render, first: render() }
}

test('UI_zh 与 UI_en 键集合一致且所有文案非空', () => {
  const zh = bundle.UI_zh
  const en = bundle.UI_en
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], 'string', `zh.${key} 应为字符串`)
    assert.equal(typeof en[key], 'string', `en.${key} 应为字符串`)
    assert.ok(zh[key].trim().length > 0, `zh.${key} 不能为空`)
    assert.ok(en[key].trim().length > 0, `en.${key} 不能为空`)
  }
  for (const key of ['summary', 'settingsNav', 'settingsTitle', 'settingsHint', 'loading', 'unavailable', 'readOnly', 'save', 'revert', 'saving', 'saved', 'dirty', 'noChange', 'invalidDraft', 'saveFailed', 'saveRejected', 'errPositiveInt', 'errNonNegativeInt']) {
    assert.ok(Object.hasOwn(zh, key), `缺少关键文案 ${key}`)
  }
})

test('RuleForm summary 视图只渲染一句话', () => {
  const rt = createRuntime()
  const { registered, bundle: b } = loadBundle(rt.React)
  const output = rt.render(rt.React.createElement(registered, { t: realT(b.UI_zh), view: 'summary' }))
  const text = collectText(output).join(' ')
  assert.equal(text, b.UI_zh.summary)
  assert.ok(!collectTypes(output).includes('form'))
})

test('修订后的提示文案 zh / en 同步且不夸大（阈值单位、保存失败、忽略目录、语言选择）', () => {
  const zh = bundle.UI_zh
  const en = bundle.UI_en
  // thresholdsHint：前四项按模型步骤计，后两项分别按连续检查点与 no_progress 报告计
  for (const key of ['firstCheckpointSteps', 'repeatIntervalSteps', 'maxStepsPerTurn', 'maxCheckpointsPerTurn', 'maxBarrenCheckpoints', 'noProgressPauseAfter']) {
    assert.ok(zh.thresholdsHint.includes(key), `thresholdsHint 应说明 ${key} 的计量口径`)
    assert.ok(en.thresholdsHint.includes(key), `thresholdsHint(en) 应说明 ${key} 的计量口径`)
  }
  assert.match(zh.thresholdsHint, /模型步骤/)
  assert.match(zh.thresholdsHint, /检查点/)
  assert.match(zh.thresholdsHint, /no_progress/)
  assert.doesNotMatch(zh.thresholdsHint, /单位均为模型步骤/)
  assert.match(en.thresholdsHint, /model steps/)
  assert.match(en.thresholdsHint, /checkpoints/)
  assert.match(en.thresholdsHint, /no_progress/)
  assert.doesNotMatch(en.thresholdsHint, /All six values are positive integers measured in model steps/)
  // saveFailed：通用描述保存被拒或配置已更新，不再断言必然是其他改动；与 saveRejected 区分
  assert.match(zh.saveFailed, /保存被拒或配置已更新/)
  assert.doesNotMatch(zh.saveFailed, /已被其他改动更新/)
  assert.match(zh.saveFailed, /还原后重试/)
  assert.match(en.saveFailed, /rejected or the configuration was updated/i)
  assert.doesNotMatch(en.saveFailed, /changed elsewhere/)
  assert.notEqual(zh.saveFailed, zh.saveRejected)
  assert.notEqual(en.saveFailed, en.saveRejected)
  // ignoredRootsHint：.loop_escape 也始终排除
  assert.match(zh.ignoredRootsHint, /\.loop-escape/)
  assert.match(zh.ignoredRootsHint, /\.loop_escape/)
  assert.match(en.ignoredRootsHint, /\.loop-escape/)
  assert.match(en.ignoredRootsHint, /\.loop_escape/)
  // languageHint：auto 依据最近真实用户消息
  assert.match(zh.languageHint, /最近真实用户消息/)
  assert.match(en.languageHint, /most recent real user message/)
  // 默认模式文案：默认 report 收报告不暂停，observe 仅在显式选择时生效
  assert.match(zh.summary, /默认 report/)
  assert.match(zh.summary, /不暂停/)
  assert.match(en.summary, /report by default/i)
  assert.match(en.summary, /without pausing/i)
  assert.match(zh.modeHint, /默认 report/)
  assert.match(en.modeHint, /report is the default/i)
  assert.match(zh.modeReport, /默认/)
  assert.match(en.modeReport, /default/i)
})

test('RuleForm 缺 form / state / mutate 时显示可用性提示', () => {
  const bad = [
    undefined,
    { state: { status: 'ready', value: {}, revision: 1, writable: true }, mutate: null },
    { state: null, mutate: async () => true },
    { mutate: async () => true },
  ]
  for (const form of bad) {
    const rt = createRuntime()
    const { registered, bundle: b } = loadBundle(rt.React)
    const output = rt.render(rt.React.createElement(registered, { t: realT(b.UI_zh), view: 'page', form }))
    assert.equal(collectText(output).join(' '), b.UI_zh.unavailable)
  }
})

test('RuleFormPage ready 时渲染全部分组与字段，不出现 enabled 开关与错误', () => {
  const { first: output, loaded } = mountPage(readyForm())
  const text = collectText(output).join(' ')
  for (const title of ['运行模式', '检查点来源', '检查点与步数阈值', '暂停条件', '豁免、交付与忽略路径', '提示词与语言']) {
    assert.ok(text.includes(title), `应渲染分组「${title}」`)
  }
  assert.equal(collectTypes(output).filter((type) => type === 'section').length, 6)
  const ids = findNodes(output, (node) => node.type === 'input' || node.type === 'select' || node.type === 'textarea').map((node) => node.props.id)
  for (const id of [
    'dle-mode', 'dle-checkpointSource', 'dle-boardVerification', 'dle-boardMaxTargetsPerTask',
    'dle-firstCheckpointSteps', 'dle-repeatIntervalSteps', 'dle-maxStepsPerTurn',
    'dle-maxCheckpointsPerTurn', 'dle-maxBarrenCheckpoints', 'dle-noProgressPauseAfter',
    'dle-pauseOnMissedCommitment', 'dle-pauseOnMissingReport', 'dle-pauseOnNeedUser', 'dle-pauseGoalRounds',
    'dle-exempt-research', 'dle-exempt-readonly', 'dle-exempt-debug', 'dle-deliverableRoots',
    'dle-ignoredRoots', 'dle-maxHashFileBytes', 'dle-prompt-rules', 'dle-prompt-rulesText',
    'dle-prompt-postCompactionReminder', 'dle-ui-language',
  ]) {
    assert.ok(ids.some((actual) => actual.endsWith('-' + id.slice('dle-'.length))), `应渲染字段 ${id}`)
  }
  assert.equal(new Set(ids).size, ids.length, '同一实例内各控件 id 应互不重复')
  assert.ok(ids.every((id) => /^dle-inst\d+-/.test(id)), '控件 id 应带本实例前缀')
  const checkboxes = findNodes(output, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checkboxes.length, 10, '应为 4 个暂停开关 + 1 个看板核验开关 + 3 个豁免 + 2 个提示词开关')
  assert.ok(!checkboxes.some((node) => /enabled|enable/i.test(String(node.props.id))), '不应出现 enabled 开关')
  assert.ok(!text.includes('启用插件'))
  const numbers = findNodes(output, (node) => node.type === 'input' && node.props.inputMode === 'numeric')
  assert.equal(numbers.length, 8, '六个步数阈值 + maxHashFileBytes + boardMaxTargetsPerTask 共八个数字输入')
  assert.ok(numbers.every((node) => node.props.type === 'text'), '数字输入统一用 type=text')
  // 初始无未保存修改：保存与还原禁用，状态文案为「没有修改」
  const buttons = findNodes(output, (node) => node.type === 'button')
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].props.type, 'submit')
  assert.equal(buttons[0].props.disabled, true)
  assert.equal(buttons[1].props.disabled, true)
  assert.ok(text.includes('没有修改'))
  // 没有字段错误
  assert.equal(findNodes(output, (node) => node.props && node.props['aria-invalid'] === 'true').length, 0)
  assert.equal(findNodes(output, (node) => String(node.props?.className || '').includes('dle-field-error')).length, 0)
  // 消息播报节点始终挂载；无消息时不带 alert/status 角色，仅保留常驻的空 live region
  const messageNode = findNodes(output, (node) => String(node.props?.className || '').includes('dle-message'))[0]
  assert.ok(messageNode, '消息节点应常驻挂载')
  assert.equal(messageNode.props.role, undefined)
  assert.equal(messageNode.props['aria-live'], 'polite')
  assert.equal(collectText(messageNode).join(''), '')
  assert.equal(findNodes(output, (node) => node.props && node.props.role === 'alert').length, 0)
  // 只读/加载/不可用提示均不应出现
  assert.ok(!text.includes(loaded.bundle.UI_zh.loading))
  assert.ok(!text.includes(loaded.bundle.UI_zh.unavailable))
  assert.ok(!text.includes(loaded.bundle.UI_zh.readOnly))
})

test('初始值与占位提示按字段渲染', () => {
  const { first: output } = mountPage(readyForm())
  const deliv = findNodes(output, (node) => node.type === 'textarea').find((node) => node.props.id === resolveId(output, 'dle-deliverableRoots'))
  assert.equal(deliv.props.value, 'src')
  const ignored = findNodes(output, (node) => node.type === 'textarea').find((node) => node.props.id === resolveId(output, 'dle-ignoredRoots'))
  assert.equal(ignored.props.value, 'dist\ntmp')
  const rulesText = findNodes(output, (node) => node.type === 'textarea').find((node) => node.props.id === resolveId(output, 'dle-prompt-rulesText'))
  assert.equal(rulesText.props.value, '')
  assert.equal(rulesText.props.placeholder, bundle.UI_zh.rulesTextPlaceholder)
  const mode = findNodes(output, (node) => node.type === 'select' && node.props.id === resolveId(output, 'dle-mode'))[0]
  assert.equal(mode.props.value, 'report')
  const options = findNodes(output, (node) => node.type === 'option').map((node) => node.props.value)
  assert.deepEqual(options, ['observe', 'report', 'enforce', 'report', 'timeline', 'auto', 'zh', 'en'])
  const source = findNodes(output, (node) => node.type === 'select' && node.props.id === resolveId(output, 'dle-checkpointSource'))[0]
  assert.equal(source.props.value, 'report')
  assert.equal(byId(output, 'dle-boardVerification').props.checked, true)
  assert.equal(byId(output, 'dle-boardMaxTargetsPerTask').props.value, '8')
  const text = collectText(output).join(' ')
  assert.ok(text.includes(bundle.UI_zh.modeDetailReport))
  assert.ok(text.includes(bundle.UI_zh.enabledNote))
  assert.ok(text.includes('1048576'))
})

/** 把测试里的业务 id（如 dle-mode）解析为该实例实际带前缀的 id，并校验唯一。 */
function resolveId(output, id) {
  const suffix = id.startsWith('dle-') ? id.slice(4) : id
  const matches = findNodes(output, (node) => typeof node.props?.id === 'string' && (node.props.id === id || node.props.id.endsWith('-' + suffix)))
  assert.equal(matches.length, 1, `应存在唯一 id 为 ${id} 的节点，实际 ${matches.length}`)
  return matches[0].props.id
}

/** 从渲染树里按业务 id 找控件。 */
function byId(output, id) {
  const actual = resolveId(output, id)
  const node = findNodes(output, (item) => item.props && item.props.id === actual)[0]
  assert.ok(node, `应存在 id=${id} 的节点`)
  return node
}

function findButtons(output, type) {
  return findNodes(output, (node) => node.type === 'button' && node.props.type === type)
}

/** 绕过 settle 重新渲染后，接收事件模拟的交互型挂载器。 */
function mountLive(form) {
  const rt = createRuntime()
  const { registered, bundle: b } = loadBundle(rt.React)
  const props = { t: realT(b.UI_zh), view: 'page', form }
  const render = () => settle(rt, registered, props)
  return { rt, registered, b, props, render, first: render() }
}

test('status 为 loading / unavailable 时给出提示且不抛错', () => {
  const loading = mountPage(readyForm({ status: 'loading', value: undefined, revision: undefined }))
  assert.equal(collectText(loading.first).join(' '), bundle.UI_zh.loading)
  const unavailable = mountPage(readyForm({ status: 'unavailable', value: undefined }))
  assert.equal(collectText(unavailable.first).join(' '), bundle.UI_zh.unavailable)
})

test('status 为 ready 但首帧尚未初始化草稿时显示 loading', () => {
  const rt = createRuntime()
  const { registered } = loadBundle(rt.React)
  // 只渲染第一趟、不 flush effect：此时 baseline 与 draft 仍为 null
  const first = rt.render(rt.React.createElement(registered, { t: realT(bundle.UI_zh), view: 'page', form: readyForm() }))
  assert.equal(collectText(first).join(' '), bundle.UI_zh.loading)
  assert.equal(findNodes(first, (node) => node.type === 'form').length, 0)
})

test('writable=false 时显示只读提示并禁用全部控件', () => {
  const { first: output } = mountPage(readyForm({ writable: false }))
  const text = collectText(output).join(' ')
  assert.ok(text.includes(bundle.UI_zh.readOnly))
  const controls = findNodes(output, (node) => ['input', 'select', 'textarea', 'button'].includes(node.type))
  assert.ok(controls.length >= 20, '应渲染全部控件')
  assert.ok(controls.every((node) => node.props.disabled === true), '只读时全部控件都须 disabled')
})

test('切换 mode 后详情与选中值随选择更新', () => {
  const { first, render } = mountLive(readyForm())
  assert.ok(collectText(first).join(' ').includes(bundle.UI_zh.modeDetailReport))
  byId(first, 'dle-mode').props.onChange({ target: { value: 'observe' } })
  let output = render()
  assert.equal(byId(output, 'dle-mode').props.value, 'observe')
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.modeDetailObserve))
  assert.ok(!collectText(output).join(' ').includes(bundle.UI_zh.modeDetailReport))
  byId(output, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  output = render()
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.modeDetailEnforce))
})

test('非法数值显示行内错误、aria 属性并禁用保存', () => {
  const { first, render } = mountLive(readyForm())
  byId(first, 'dle-firstCheckpointSteps').props.onChange({ target: { value: '0' } })
  let output = render()
  const input = byId(output, 'dle-firstCheckpointSteps')
  assert.equal(input.props['aria-invalid'], 'true')
  const inputId = input.props.id
  assert.ok(inputId.includes('firstCheckpointSteps'), '控件 id 应带实例前缀与字段名')
  assert.match(input.props['aria-describedby'], /firstCheckpointSteps-error/)
  assert.match(input.props['aria-describedby'], /firstCheckpointSteps-hint/)
  assert.equal(input.props['aria-describedby'], `${inputId}-hint ${inputId}-error`, 'aria-describedby 应指向本实例的说明与错误节点')
  assert.equal(collectText(byId(output, 'dle-firstCheckpointSteps-error')).join(''), bundle.UI_zh.errPositiveInt)
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true, '非法草稿必须禁用保存')
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.invalidDraft), '状态文案提示草稿非法')
  assert.equal(findNodes(output, (node) => node.props && node.props.role === 'alert').length, 0, '字段错误不应使用 alert 角色')
  // 改回合法值：错误消失且保存恢复可用
  byId(output, 'dle-firstCheckpointSteps').props.onChange({ target: { value: ' 12 ' } })
  output = render()
  assert.equal(byId(output, 'dle-firstCheckpointSteps').props['aria-invalid'], undefined)
  assert.equal(findNodes(output, (node) => String(node.props?.className || '').includes('dle-field-error')).length, 0)
  assert.equal(findButtons(output, 'submit')[0].props.disabled, false)
})

test('maxHashFileBytes 允许 0 但拒绝负数与小数', () => {
  const { first, render } = mountLive(readyForm())
  byId(first, 'dle-maxHashFileBytes').props.onChange({ target: { value: '0' } })
  let output = render()
  assert.equal(findButtons(output, 'submit')[0].props.disabled, false, '0 是合法非负整数')
  byId(output, 'dle-maxHashFileBytes').props.onChange({ target: { value: '1.5' } })
  output = render()
  assert.equal(collectText(byId(output, 'dle-maxHashFileBytes-error')).join(''), bundle.UI_zh.errNonNegativeInt)
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true)
})

test('布尔开关进入草稿，dirty 时可还原并清除消息', () => {
  const { first, render } = mountLive(readyForm())
  byId(first, 'dle-pauseOnNeedUser').props.onChange({ target: { checked: false } })
  let output = render()
  assert.equal(byId(output, 'dle-pauseOnNeedUser').props.checked, false)
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.dirty))
  assert.equal(findButtons(output, 'submit')[0].props.disabled, false)
  assert.equal(findButtons(output, 'button')[0].props.disabled, false)
  findButtons(output, 'button')[0].props.onClick()
  output = render()
  assert.equal(byId(output, 'dle-pauseOnNeedUser').props.checked, true)
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.noChange))
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true)
})

test('豁免、路径、规则文本与语言字段的编辑值累积到草稿', () => {
  const { first, render } = mountLive(readyForm())
  byId(first, 'dle-exempt-research').props.onChange({ target: { checked: false } })
  let output = render()
  assert.equal(byId(output, 'dle-exempt-research').props.checked, false)
  byId(output, 'dle-exempt-debug').props.onChange({ target: { checked: false } })
  output = render()
  assert.equal(byId(output, 'dle-exempt-debug').props.checked, false)
  byId(output, 'dle-deliverableRoots').props.onChange({ target: { value: 'src\ndocs' } })
  output = render()
  assert.equal(byId(output, 'dle-deliverableRoots').props.value, 'src\ndocs')
  byId(output, 'dle-prompt-rulesText').props.onChange({ target: { value: '自定义规则' } })
  output = render()
  assert.equal(byId(output, 'dle-prompt-rulesText').props.value, '自定义规则')
  byId(output, 'dle-ui-language').props.onChange({ target: { value: 'en' } })
  output = render()
  assert.equal(byId(output, 'dle-ui-language').props.value, 'en')
})

/** 触发提交并等待内部 Promise 链结算（mutate -> then 两层微任务）。 */
async function submit(output) {
  const form = findNodes(output, (node) => node.type === 'form')[0]
  assert.ok(form, '应渲染 form')
  form.props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('保存提交 ops 与基线 revision，成功后更新基线并显示已保存', async () => {
  const sent = []
  const form = readyForm()
  // 模拟宿主：接受写入后把新快照推回，revision 递增、value 为规整后的配置
  form.mutate = async (ops, revision) => {
    sent.push({ ops, revision })
    form.state = { ...form.state, revision: revision + 1, value: ops[0].value }
    return true
  }
  const { first, render, b } = mountLive(form)
  let output = first
  byId(output, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  output = render()
  byId(output, 'dle-firstCheckpointSteps').props.onChange({ target: { value: ' 30 ' } })
  output = render()
  byId(output, 'dle-prompt-rulesText').props.onChange({ target: { value: '  自定义规则  ' } })
  output = render()
  await submit(output)
  output = render()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].revision, 3, '首次保存使用快照 revision')
  assert.deepEqual(sent[0].ops, [{
    op: 'set',
    path: [],
    value: {
      mode: 'enforce', checkpointSource: 'report', boardVerification: true, boardMaxTargetsPerTask: 8,
      firstCheckpointSteps: 30, repeatIntervalSteps: 10, maxStepsPerTurn: 120,
      maxCheckpointsPerTurn: 8, maxBarrenCheckpoints: 4, noProgressPauseAfter: 2,
      pauseOnMissedCommitment: true, pauseOnMissingReport: true, pauseOnNeedUser: true, pauseGoalRounds: true,
      exemptKinds: ['research', 'readonly', 'debug'],
      deliverableRoots: ['src'], ignoredRoots: ['dist', 'tmp'], maxHashFileBytes: 1048576,
      prompt: { rules: true, rulesText: '  自定义规则  ', postCompactionReminder: true },
      ui: { language: 'auto' },
    },
  }])
  assert.equal(sent[0].ops[0].value.enabled, undefined)
  assert.equal(sent[0].ops[0].value.telemetry, undefined)
  assert.equal(byId(output, 'dle-firstCheckpointSteps').props.value, '30')
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce')
  assert.ok(collectText(output).join(' ').includes(b.UI_zh.saved))
  const message = findNodes(output, (node) => String(node.props?.className || '').includes('dle-message-ok'))[0]
  assert.ok(message, '成功消息应带成功样式')
  assert.equal(message.props.role, 'status')
  assert.equal(message.props['aria-live'], 'polite')
  assert.equal(findNodes(output, (node) => node.props && node.props.role === 'status' && collectText(node).join('') !== '').length, 1, '只应有一个非空 live region')
  assert.equal(message.props['aria-live'], 'polite')
  assert.equal(collectText(message).join(''), b.UI_zh.saved)
  assert.equal(findNodes(output, (node) => node.props && node.props.role === 'status' && collectText(node).join('') !== '').length, 1, '只应有一个非空 live region')
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true, '保存后不再 dirty')
})

test('dirty 期间宿主 revision 前进时仍用本地基线 revision 保存', async () => {
  const sent = []
  const form = readyForm()
  form.mutate = async (_ops, revision) => { sent.push(revision); return true }
  const { first, render, props } = mountLive(form)
  byId(first, 'dle-pauseGoalRounds').props.onChange({ target: { checked: false } })
  let output = render()
  // 宿主快照被其他修改推到 revision=7；dirty 期间采纳 effect 应提前返回并保留草稿
  props.form = { ...form, state: { ...form.state, revision: 7 } }
  output = render()
  assert.equal(byId(output, 'dle-pauseGoalRounds').props.checked, false, 'dirty 时保留本地草稿')
  await submit(output)
  assert.deepEqual(sent, [3], '保存应使用本地基线对应的 revision=3')
})

test('保存被拒绝（accepted=false）显示 saveFailed 且保持草稿与 dirty', async () => {
  const form = readyForm()
  let calls = 0
  form.mutate = async () => { calls += 1; return false }
  const { first, render, b } = mountLive(form)
  byId(first, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  let output = render()
  await submit(output)
  output = render()
  const msg = findNodes(output, (node) => node.props && node.props.role === 'alert')[0]
  assert.ok(msg, '拒绝应以 alert 提示')
  assert.equal(collectText(msg).join(' '), b.UI_zh.saveFailed)
  assert.match(collectText(msg).join(' '), /保存被拒或配置已更新/)
  assert.doesNotMatch(collectText(msg).join(' '), /已被其他改动更新/)
  assert.match(collectText(msg).join(' '), /还原/)
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce', '草稿保留')
  assert.equal(msg.props['aria-live'], 'assertive')
  const save = findButtons(output, 'submit')[0]
  assert.equal(save.props.disabled, false, 'busy 已解除且仍 dirty 可再次保存')
  // 还原后清除错误消息并回到基线
  findButtons(output, 'button')[0].props.onClick()
  output = render()
  assert.equal(byId(output, 'dle-mode').props.value, 'report')
  assert.equal(findNodes(output, (node) => node.props && node.props.role === 'alert').length, 0)
  assert.equal(findNodes(output, (node) => String(node.props?.className || '').includes('dle-message')).length, 1, '消息节点应常驻')
  assert.equal(findNodes(output, (node) => node.props && node.props['aria-live'] && collectText(node).join('') !== '').length, 1)
  assert.equal(calls, 1)
})

test('mutate 抛错时显示 saveRejected 与错误详情并解除 busy', async () => {
  const form = readyForm()
  form.mutate = async () => { throw new Error('磁盘只读') }
  const { first, render, b } = mountLive(form)
  byId(first, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  let output = render()
  await submit(output)
  output = render()
  const msg = findNodes(output, (node) => node.props && node.props.role === 'alert')[0]
  assert.ok(msg, '异常应以 alert 提示')
  assert.equal(collectText(msg).join(' '), b.UI_zh.saveRejected + '磁盘只读')
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce', '失败后草稿保留')
  assert.equal(findButtons(output, 'submit')[0].props.disabled, false)
})

test('保存进行中 busy 禁用保存与还原，重复提交不再触发 mutate', async () => {
  let resolveMutate
  const form = readyForm()
  let calls = 0
  form.mutate = () => { calls += 1; return new Promise((resolve) => { resolveMutate = resolve }) }
  const { first, render, b } = mountLive(form)
  byId(first, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  let output = render()
  await submit(output)
  output = render()
  assert.equal(calls, 1)
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true)
  assert.equal(findButtons(output, 'button')[0].props.disabled, true)
  assert.ok(collectText(output).join(' ').includes(b.UI_zh.saving))
  // 保存中再次提交不应重复调用
  await submit(output)
  assert.equal(calls, 1)
  resolveMutate(true)
  await new Promise((resolve) => setImmediate(resolve))
  output = render()
  assert.ok(collectText(output).join(' ').includes(b.UI_zh.saved))
})

test('保存 resolve 后宿主下一 tick 才推新快照：立即渲染不回退旧值，收到新快照后再对齐', async () => {
  const sent = []
  const form = readyForm()
  let pendingSave = null
  form.mutate = (ops, revision) => {
    sent.push({ ops, revision })
    return new Promise((resolve) => { pendingSave = { resolve, ops, revision } })
  }
  const { first, render, b } = mountLive(form)
  byId(first, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  let output = render()
  findNodes(output, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].revision, 3)
  // mutate 已成功 resolve，但宿主 form.state 尚未推进，仍是旧 revision=3 与旧值
  pendingSave.resolve(true)
  await Promise.resolve()
  await Promise.resolve()
  output = render()
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce', 'resolve 后不得用旧快照回退草稿')
  assert.ok(collectText(output).join(' ').includes(b.UI_zh.saved), '已提示保存成功')
  assert.equal(byId(output, 'dle-pauseGoalRounds').props.disabled, false, '保存成功后不再 dirty，可继续编辑')
  // 下一 tick 宿主推来新快照：revision 前进到 4，值对齐为已提交值
  form.state = { ...form.state, revision: 4, value: pendingSave.ops[0].value }
  output = render()
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce')
  assert.ok(collectText(output).join(' ').includes(b.UI_zh.saved))
  // 再编辑并保存应使用新快照 revision=4
  byId(output, 'dle-pauseGoalRounds').props.onChange({ target: { checked: false } })
  output = render()
  findNodes(output, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 2)
  assert.equal(sent[1].revision, 4, '收到新快照后应以新 revision 提交')
  pendingSave.resolve(true)
  await Promise.resolve()
  await Promise.resolve()
  output = render()
  assert.equal(byId(output, 'dle-pauseGoalRounds').props.checked, false)
})

test('RuleFormSection 通过 useConfigForm 取快照并透传 mutate 渲染完整表单', async () => {
  const rt = createRuntime()
  const { section } = loadBundle(rt.React)
  assert.equal(typeof section, 'function')
  const snapshot = readyForm().state
  const sent = []
  const mutate = async (ops, revision) => { sent.push({ ops, revision }); return true }
  let useConfigFormArgs = null
  const props = {
    t: realT(bundle.UI_zh),
    mutate,
    useConfigForm: (selector) => { useConfigFormArgs = selector; return selector(snapshot) },
  }
  let output = rt.render(rt.React.createElement(section, props))
  assert.equal(typeof useConfigFormArgs, 'function')
  assert.equal(useConfigFormArgs(snapshot), snapshot)
  assert.ok(collectText(output).join(' ').endsWith(bundle.UI_zh.loading), '首帧显示加载')
  assert.equal(findNodes(output, (node) => node.type === 'form').length, 0, '首帧不渲染表单')
  for (let i = 0; i < 4; i += 1) { rt.flush(); output = rt.render(rt.React.createElement(section, props)) }
  const text = collectText(output).join(' ')
  assert.ok(text.includes(bundle.UI_zh.settingsTitle))
  assert.ok(text.includes(bundle.UI_zh.settingsHint))
  assert.equal(findNodes(output, (node) => node.type === 'section').length, 6)
  assert.equal(findNodes(output, (node) => node.type === 'form').length, 1)
  byId(output, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  // 组件由加载时闭包引用同一 React 运行时，需要再次 settle 才会重渲染
  for (let i = 0; i < 4; i += 1) { rt.flush(); output = rt.render(rt.React.createElement(section, props)) }
  const formNode = findNodes(output, (node) => node.type === 'form')[0]
  formNode.props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 1, 'mutate 应由同一注册项的透传函数调用')
  assert.equal(sent[0].revision, 3)
  assert.equal(sent[0].ops[0].op, 'set')
  assert.equal(sent[0].ops[0].value.mode, 'enforce')
})

test('RuleFormSection 缺 hooks 或 mutate 时给出提示而不抛错', () => {
  for (const props of [
    { t: realT(bundle.UI_zh) },
    { t: realT(bundle.UI_zh), useConfigForm: (selector) => selector(readyForm().state) },
  ]) {
    const rt = createRuntime()
    const { section } = loadBundle(rt.React)
    assert.doesNotThrow(() => { rt.render(rt.React.createElement(section, props)); rt.flush() })
    const output = rt.render(rt.React.createElement(section, props))
    assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.settingsTitle))
    if (!props.mutate) assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.unavailable))
  }
})

test('RuleFormSection 缺 useConfigForm 时直接渲染提示且不调用任何 hook', () => {
  /** 严格运行时会记录 hook 调用；缺 useConfigForm 时应直接渲染提示，不触碰任何 hook。 */
  const rt = createRuntime()
  const hookCalls = []
  const strictReact = {
    ...rt.React,
    useState(initial) { hookCalls.push('useState'); return rt.React.useState(initial) },
    useEffect(fn, deps) { hookCalls.push('useEffect'); return rt.React.useEffect(fn, deps) },
    useRef(initial) { hookCalls.push('useRef'); return rt.React.useRef(initial) },
  }
  const { section } = loadBundle(strictReact)
  const props = { t: realT(bundle.UI_zh), mutate: async () => true }
  let output = rt.render(rt.React.createElement(section, props))
  for (let i = 0; i < 3; i += 1) { rt.flush(); output = rt.render(rt.React.createElement(section, props)) }
  assert.equal(hookCalls.length, 0, '缺 useConfigForm 时不调用任何 hook')
  const text = collectText(output).join(' ')
  assert.ok(text.includes(bundle.UI_zh.settingsTitle))
  assert.ok(text.includes(bundle.UI_zh.settingsHint))
  assert.ok(text.includes(bundle.UI_zh.unavailable), '缺 useConfigForm 时给出不可用提示')
  assert.equal(findNodes(output, (node) => node.type === 'form').length, 0, '不应渲染表单')
})

test('RuleFormSection 正常渲染子组件时 Hook 顺序稳定', () => {
  const rt = createRuntime()
  const hookCalls = []
  const strictReact = {
    ...rt.React,
    useState(initial) { hookCalls.push('useState'); return rt.React.useState(initial) },
    useEffect(fn, deps) { hookCalls.push('useEffect'); return rt.React.useEffect(fn, deps) },
    useRef(initial) { hookCalls.push('useRef'); return rt.React.useRef(initial) },
  }
  const { section } = loadBundle(strictReact)
  const snapshot = readyForm().state
  let hookCallsInUseConfigForm = 0
  const props = {
    t: realT(bundle.UI_zh),
    mutate: async () => true,
    useConfigForm: (selector) => { hookCallsInUseConfigForm += 1; return selector(snapshot) },
  }
  let output = rt.render(rt.React.createElement(section, props))
  for (let i = 0; i < 4; i += 1) { rt.flush(); output = rt.render(rt.React.createElement(section, props)) }
  // 子组件 hooks 顺序：useConfigForm 一次后进入 RuleFormPage（4 个 state + 2 个 ref + 1 个 effect）
  assert.equal(hookCallsInUseConfigForm, 5, '每次渲染恰好调用一次 useConfigForm')
  assert.ok(hookCalls.length >= 7, '子组件内应完成 RuleFormPage 的 hook 调用')
  assert.deepEqual(hookCalls.slice(0, 4), ['useState', 'useState', 'useState', 'useState'], '先执行四个 state hook')
  assert.ok(hookCalls.includes('useEffect'), '应执行 effect hook')
  const text = collectText(output).join(' ')
  assert.ok(text.includes(bundle.UI_zh.settingsTitle))
  assert.equal(findNodes(output, (node) => node.type === 'form').length, 1)
})

/** 记录创建与移除的样式节点；append 后把 parentNode 指向 head。 */
function makeFakeDocument() {
  const head = {
    children: [],
    append(node) { node.parentNode = head; head.children.push(node) },
    removeChild(node) { head.children = head.children.filter((item) => item !== node); node.parentNode = null },
  }
  const doc = {
    head,
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(), attributes: {}, textContent: '', parentNode: null,
        setAttribute(name, value) { this.attributes[name] = value },
      }
      return node
    },
    getElementById(id) { return head.children.find((node) => node.id === id) || null },
  }
  return { doc }
}

test('installStyles 幂等注入 style#dsh-loop-escape-style 且可经 effect 清理', () => {
  const previous = globalThis.document
  const { doc } = makeFakeDocument()
  globalThis.document = doc
  try {
    const disposers = []
    const ctx = {
      effect: (factory) => { const result = factory(); if (typeof result === 'function') disposers.push(result); return result },
      locale: { register: () => () => {} },
      slots: { inject: (_name, factory) => factory(), register: () => () => {} },
    }
    bundle.apply(ctx)
    assert.equal(doc.head.children.length, 1)
    const style = doc.head.children[0]
    assert.equal(style.id, 'dsh-loop-escape-style')
    assert.equal(style.attributes['data-plugin'], 'dsh-loop-escape')
    assert.equal(style.textContent, bundle.__internals.CSS)
    assert.equal(disposers.length, 2, 'locale 与 styles 各应产生一个清理函数')
    // 重复 apply 复用已有节点，不重复插入；引用计数 +1
    bundle.apply(ctx)
    assert.equal(doc.head.children.length, 1)
    assert.equal(disposers.length, 4)
    // 第一次清理只减少自己的计数，节点仍被第二次 apply 持有
    disposers[1]()
    assert.equal(doc.head.children.length, 1, '只清理一次时节点应保留')
    // 重复调用同一清理函数不应把计数减到负数
    disposers[1]()
    assert.equal(doc.head.children.length, 1, '重复调用同一清理函数只减一次')
    // 第二次清理使计数归零，节点被移除
    disposers[3]()
    assert.equal(doc.head.children.length, 0)
    // 归零后再调用也不抛错、不再改动
    assert.doesNotThrow(() => disposers[3]())
    assert.equal(doc.head.children.length, 0)
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('installStyles 计数归零后可重新安装，且只移除自己创建的节点', () => {
  const previous = globalThis.document
  const { doc } = makeFakeDocument()
  globalThis.document = doc
  try {
    const disposers = []
    const ctx = {
      effect: (factory) => { const result = factory(); disposers.push(result); return result },
      locale: { register: () => () => {} },
      slots: { inject: (_name, factory) => factory(), register: () => () => {} },
    }
    bundle.apply(ctx)
    assert.equal(doc.head.children.length, 1)
    const firstStyle = doc.head.children[0]
    disposers[1]()
    assert.equal(doc.head.children.length, 0)
    // 归零后重新安装，得到新的样式节点与新的清理函数
    bundle.apply(ctx)
    assert.equal(doc.head.children.length, 1)
    const secondStyle = doc.head.children[0]
    assert.notEqual(secondStyle, firstStyle)
    assert.equal(secondStyle.id, 'dsh-loop-escape-style')
    // 已执行过的旧清理函数重复调用不影响重新安装的节点
    disposers[1]()
    assert.equal(doc.head.children.length, 1)
    assert.equal(doc.head.children[0], secondStyle)
    // 外部替换了同名节点：清理函数只移除自己创建的节点，不误删外部节点
    doc.head.removeChild(secondStyle)
    const foreign = doc.createElement('style')
    foreign.id = 'dsh-loop-escape-style'
    doc.head.append(foreign)
    disposers[3]()
    assert.equal(doc.head.children.length, 1, '外部同名节点不应被清理')
    assert.equal(doc.head.children[0], foreign)
    assert.equal(foreign.textContent, '')
    // 外部同名节点存在时再次安装不接管、不复用也不删除它
    bundle.apply(ctx)
    assert.equal(doc.head.children.length, 1)
    assert.equal(doc.head.children[0], foreign)
    assert.equal(foreign.textContent, '')
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('CSS 主题化：选择器使用 dle- 前缀，无外部资源，含深色覆盖与输入配色', () => {
  const css = bundle.__internals.CSS
  assert.ok(typeof css === 'string' && css.length > 500)
  assert.ok(!/@import/i.test(css), '不得使用 @import')
  assert.ok(!/url\(/i.test(css), '不得引用外部资源 url()')
  assert.ok(!/https?:\/\//.test(css), '不得包含远程地址')
  for (const raw of css.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('/*')) continue
    const selectorPart = line.slice(0, line.indexOf('{'))
    for (const match of selectorPart.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      assert.ok(match[1].startsWith('dle-'), `类名 ${match[1]} 应使用 dle- 前缀`)
    }
  }
  assert.match(css, /\.dle-input,\.dle-select,\.dle-textarea\{[^}]*background:var\(--dsw-specific-input-major/)
  assert.match(css, /\.dle-input,\.dle-select,\.dle-textarea\{[^}]*color:var\(--dsw-alias-label-primary/)
  assert.match(css, /body\[data-ds-dark-theme\] \.dle-input/)
  assert.match(css, /body\[data-ds-dark-theme\] \.dle-select/)
  assert.match(css, /body\[data-ds-dark-theme\] \.dle-textarea/)
  assert.ok(css.includes('--dsw-focus-ring-color') && css.includes('--dsw-focus-ring-width'))
  assert.ok(css.includes('::placeholder'))
  assert.ok(css.includes('--dsw-alias-state-error-primary'))
  for (const match of css.matchAll(/var\((--[a-z0-9-]+)/g)) {
    assert.ok(match[1].startsWith('--dsw-'), `自定义属性 ${match[1]} 应使用 --dsw- 令牌`)
  }
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, '花括号应成对')
})

test('React 缺失时 apply 安全返回且不注册任何东西', () => {
  const broken = captured.factory(() => { throw new Error('react missing') })
  let localeCalls = 0
  let slotCalls = 0
  assert.doesNotThrow(() => broken.apply({
    effect: (factory) => factory(),
    locale: { register: () => { localeCalls += 1; return () => {} } },
    slots: { inject: () => { slotCalls += 1 }, register: () => () => {} },
  }))
  assert.equal(localeCalls, 0)
  assert.equal(slotCalls, 0)
})

test('英文真实字典可渲染全部分组与说明', () => {
  const { first: output } = mountPage(readyForm(), { dict: bundle.UI_en })
  const text = collectText(output).join(' ')
  for (const title of ['Run mode', 'Checkpoint source', 'Checkpoints and step thresholds', 'Pause conditions', 'Exemptions, deliverables and ignored paths', 'Prompt and language']) {
    assert.ok(text.includes(title), `应渲染英文分组「${title}」`)
  }
  assert.equal(collectTypes(output).filter((type) => type === 'section').length, 6)
  assert.ok(text.includes(bundle.UI_en.noChange))
  assert.ok(text.includes(bundle.UI_en.enabledNote))
})

test('非 dirty 时采纳宿主新快照，保存后第二次编辑以新 revision 再提交', async () => {
  const sent = []
  const form = readyForm()
  form.mutate = async (ops, revision) => {
    sent.push(revision)
    form.state = { ...form.state, revision: revision + 1, value: ops[0].value }
    return true
  }
  const { first, render } = mountLive(form)
  let output = first
  // 未做任何编辑时宿主推来新快照：应采纳其值作为新基线（直接改共享对象，模拟宿主镜像）
  form.state = { ...form.state, revision: 7, value: { ...form.state.value, mode: 'enforce' } }
  output = render()
  assert.equal(byId(output, 'dle-mode').props.value, 'enforce')
  byId(output, 'dle-mode').props.onChange({ target: { value: 'observe' } })
  output = render()
  await submit(output)
  output = render()
  assert.equal(sent.length, 1)
  assert.equal(sent[0], 7)
  // 接受后 rev 变为 8；再次编辑应拿新 revision=8
  byId(output, 'dle-pauseGoalRounds').props.onChange({ target: { checked: false } })
  output = render()
  await submit(output)
  output = render()
  assert.deepEqual(sent, [7, 8], '第二次保存跟随复位后的新快照 revision')
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.saved))
})

test('提交时非法草稿被 guard 拦截，不调用 mutate', async () => {
  let calls = 0
  const form = readyForm()
  form.mutate = async () => { calls += 1; return true }
  const { first, render } = mountLive(form)
  byId(first, 'dle-repeatIntervalSteps').props.onChange({ target: { value: '-2' } })
  let output = render()
  // 即使绕过 disabled 直接触发表单 submit，也应由内部 guard 拦截
  await submit(output)
  assert.equal(calls, 0)
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true)
})

test('双实例同时挂载时控件 id 全局唯一，label 与 aria-describedby 只指向本实例', () => {
  const rt = createRuntime()
  const loaded = loadBundle(rt.React)
  const propsRow = { t: realT(loaded.bundle.UI_zh), view: 'page', form: readyForm() }
  const propsSection = { t: realT(loaded.bundle.UI_zh), view: 'page', form: readyForm() }
  const renderPair = () => [
    rt.renderWith('row', rt.React.createElement(loaded.registered, propsRow)),
    rt.renderWith('section', rt.React.createElement(loaded.registered, propsSection)),
  ]
  let pair = renderPair()
  for (let round = 0; round < 6; round += 1) {
    const ran = rt.flush()
    pair = renderPair()
    if (ran === 0) break
  }
  const collectIds = (out) => findNodes(out, (node) => typeof node.props?.id === 'string').map((node) => node.props.id)
  for (const [label, out] of [['row', pair[0]], ['section', pair[1]]]) {
    const ids = collectIds(out)
    assert.ok(ids.length >= 24, `${label} 实例应渲染完整控件`)
    assert.equal(new Set(ids).size, ids.length, `${label} 实例内 id 应唯一`)
    const labels = findNodes(out, (node) => node.type === 'label' && node.props.htmlFor)
    assert.ok(labels.length >= 20, `${label} 实例应有足够多的显式 label`)
    for (const labelNode of labels) {
      const target = findNodes(out, (node) => node.props && node.props.id === labelNode.props.htmlFor)
      assert.equal(target.length, 1, `${label} 实例 label.htmlFor=${labelNode.props.htmlFor} 应指向本实例唯一控件`)
    }
    const ownIds = new Set(ids)
    const described = findNodes(out, (node) => node.props && typeof node.props['aria-describedby'] === 'string')
    assert.ok(described.length >= 15, `${label} 实例应有 aria-describedby 绑定`)
    for (const node of described) {
      for (const ref of node.props['aria-describedby'].split(' ')) {
        assert.ok(ownIds.has(ref), `${label} 实例 aria-describedby 引用 ${ref} 应落在本实例内`)
        assert.equal(findNodes(out, (node2) => node2.props && node2.props.id === ref).length, 1)
      }
    }
  }
  const idsA = collectIds(pair[0])
  const idsB = collectIds(pair[1])
  const all = [...idsA, ...idsB]
  assert.equal(new Set(all).size, all.length, '两个实例的控件 id 不得重复')
  // 行页产生错误态后，报错 id 与 aria-describedby 只出现在行页，设置页不受影响
  const rowModeIdBefore = byId(pair[0], 'dle-mode').props.id
  assert.notEqual(rowModeIdBefore, byId(pair[1], 'dle-mode').props.id, '两个实例的同一字段 id 应互不相同')
  byId(pair[0], 'dle-firstCheckpointSteps').props.onChange({ target: { value: '0' } })
  const rowOut = rt.renderWith('row', rt.React.createElement(loaded.registered, propsRow))
  const sectionOut = rt.renderWith('section', rt.React.createElement(loaded.registered, propsSection))
  assert.equal(byId(rowOut, 'dle-mode').props.id, rowModeIdBefore, '同一实例重渲染后 id 前缀应保持稳定')
  const rowInputId = byId(rowOut, 'dle-firstCheckpointSteps').props.id
  assert.equal(byId(rowOut, 'dle-firstCheckpointSteps').props['aria-invalid'], 'true')
  assert.equal(byId(sectionOut, 'dle-firstCheckpointSteps').props['aria-invalid'], undefined)
  const errorId = `${rowInputId}-error`
  assert.equal(findNodes(rowOut, (node) => node.props && node.props.id === errorId).length, 1)
  assert.ok(!collectIds(sectionOut).includes(errorId), '行页的错误节点 id 不应出现在设置页')
})

test('同一 tick 连续两次 onSubmit 只触发一次 mutate，最终显示已保存', async () => {
  let calls = 0
  let release = null
  const form = readyForm()
  form.mutate = () => {
    calls += 1
    return new Promise((resolve) => { release = resolve })
  }
  const { first, render, b } = mountLive(form)
  byId(first, 'dle-mode').props.onChange({ target: { value: 'enforce' } })
  const output = render()
  const formNode = findNodes(output, (node) => node.type === 'form')[0]
  // 不重新 render，直接在同一份输出上连续提交两次
  formNode.props.onSubmit({ preventDefault() {} })
  formNode.props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1, '同步锁应只放行一次提交')
  assert.ok(typeof release === 'function')
  let mid = render()
  assert.equal(findButtons(mid, 'submit')[0].props.disabled, true)
  // 保存进行中调用还原应被忽略，草稿保持不变
  findButtons(mid, 'button')[0].props.onClick()
  mid = render()
  assert.equal(byId(mid, 'dle-mode').props.value, 'enforce', '保存中还原应被忽略')
  release(true)
  await new Promise((resolve) => setImmediate(resolve))
  const final = render()
  assert.equal(calls, 1)
  assert.ok(collectText(final).join(' ').includes(b.UI_zh.saved), '最终应为已保存状态')
  assert.ok(findNodes(final, (node) => node.props?.role === 'alert').length === 0)
  const message = findNodes(final, (node) => String(node.props?.className || '').includes('dle-message-ok'))[0]
  assert.ok(message, '成功消息节点应恢复为成功样式')
})

test('enabledNote 准确区分 enabled 字段与插件管理器行开关', () => {
  const zh = bundle.UI_zh.enabledNote
  const en = bundle.UI_en.enabledNote
  assert.match(zh, /enabled 字段/)
  assert.match(zh, /配置文件/)
  assert.match(zh, /插件管理器/)
  assert.match(zh, /都不在本表单中修改/)
  assert.match(en, /enabled field in the configuration file/)
  assert.match(en, /plugin manager row switch/)
  assert.match(en, /Neither is edited in this form/)
})

test('checkpointSource / boardVerification / boardMaxTargetsPerTask：草稿规整、往返、校验与编辑', () => {
  // normalizeDraft：非法 checkpointSource 回退 report；boardMaxTargetsPerTask 越界回退字符串 8；布尔容错
  const fallback = normalizeDraft({ checkpointSource: 'xxx', boardVerification: 'yes', boardMaxTargetsPerTask: 99 })
  assert.equal(fallback.checkpointSource, 'report')
  assert.equal(fallback.boardVerification, true)
  assert.equal(fallback.boardMaxTargetsPerTask, '8')
  assert.equal(normalizeDraft({ boardMaxTargetsPerTask: 0 }).boardMaxTargetsPerTask, '8')
  assert.equal(normalizeDraft({ boardMaxTargetsPerTask: 1 }).boardMaxTargetsPerTask, '1')
  assert.equal(normalizeDraft({ boardMaxTargetsPerTask: 32 }).boardMaxTargetsPerTask, '32')
  const timeline = normalizeDraft({ checkpointSource: 'timeline', boardVerification: false, boardMaxTargetsPerTask: 16 })
  assert.equal(timeline.checkpointSource, 'timeline')
  assert.equal(timeline.boardVerification, false)
  assert.equal(timeline.boardMaxTargetsPerTask, '16')
  // toConfig 输出规范值，且与宿主 normalizeConfig 一致
  const config = toConfig(timeline)
  assert.equal(config.checkpointSource, 'timeline')
  assert.equal(config.boardVerification, false)
  assert.equal(config.boardMaxTargetsPerTask, 16)
  assert.equal(toConfig(normalizeDraft({ checkpointSource: 'bogus' })).checkpointSource, 'report')
  assert.equal(normalizeConfig(config).boardMaxTargetsPerTask, 16)
  // cloneDraft 保留三键
  const copy = cloneDraft(timeline)
  assert.deepEqual(copy, timeline)
  // validateDraft：1–32 边界与 errBoardMaxTargets
  const ok = normalizeDraft({})
  assert.deepEqual(validateDraft(ok), {})
  for (const good of ['1', '32', ' 8 ', 1, 32]) {
    assert.equal(validateDraft({ ...ok, boardMaxTargetsPerTask: good }).boardMaxTargetsPerTask, undefined, `${String(good)} 应合法`)
  }
  for (const bad of ['0', '33', '99', '-1', '1.5', 'abc', '', '  ', '1e1', '0x10', '01', null, undefined, NaN, 0, 33, 2.5, true]) {
    assert.equal(validateDraft({ ...ok, boardMaxTargetsPerTask: bad }).boardMaxTargetsPerTask, 'errBoardMaxTargets', `${String(bad)} 应报 errBoardMaxTargets`)
  }
  // 界面：新分组可选 timeline 并编辑三个字段，保存输出到 toConfig
  const form = readyForm()
  const { first, render } = mountLive(form)
  let output = first
  const sectionTitles = collectText(output).join(' ')
  assert.ok(sectionTitles.includes(bundle.UI_zh.secBoard))
  byId(output, 'dle-checkpointSource').props.onChange({ target: { value: 'timeline' } })
  output = render()
  byId(output, 'dle-boardVerification').props.onChange({ target: { checked: false } })
  output = render()
  byId(output, 'dle-boardMaxTargetsPerTask').props.onChange({ target: { value: '99' } })
  output = render()
  assert.equal(byId(output, 'dle-boardMaxTargetsPerTask').props['aria-invalid'], 'true')
  assert.ok(collectText(output).join(' ').includes(bundle.UI_zh.errBoardMaxTargets))
  assert.equal(findButtons(output, 'submit')[0].props.disabled, true, '非法草稿禁用保存')
  byId(output, 'dle-boardMaxTargetsPerTask').props.onChange({ target: { value: '16' } })
  output = render()
  assert.equal(byId(output, 'dle-checkpointSource').props.value, 'timeline')
  assert.equal(byId(output, 'dle-boardVerification').props.checked, false)
  assert.equal(byId(output, 'dle-boardMaxTargetsPerTask').props.value, '16')
  assert.equal(findButtons(output, 'submit')[0].props.disabled, false)
})
