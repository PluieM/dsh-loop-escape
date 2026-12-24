/**
 * dsh-ops 适配测试：per-agent scope 注册 loop_escape_report。
 * 验证 agent/created、agents.list() 补注册、去重、agent/disposed 清理、
 * 注册异常隔离，以及通过 agent scope 工具执行报告校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlugin } from '../lib/glue.js'
import { normalizeConfig } from '../lib/config.js'

const DEFINER = {
  defineTool: def => ({
    ...def,
    schema: { name: def.name, description: def.description, parameters: def.parameters },
  }),
  ToolArgsError: class ToolArgsError extends Error {
    constructor(v) { super(v.join('; ')); this.name = 'ToolArgsError'; this.violations = v }
  },
  createUserMessage: m => ({ id: 'msg-' + Math.random(), role: 'user', ...m }),
}

function makeRoot() {
  const listeners = new Map()
  const logs = []
  const globalTools = new Map()
  let agentsList = []
  const ctx = {
    logger: {
      info: m => logs.push(['info', m]),
      warn: m => logs.push(['warn', m]),
      error: m => logs.push(['error', m]),
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    get(name) {
      if (name === 'tools') return ctx.tools
      if (name === 'agents') return { list: () => agentsList }
      return undefined
    },
    tools: {
      register(def) {
        if (globalTools.has(def.name)) throw new Error('duplicate global ' + def.name)
        globalTools.set(def.name, def)
        return () => globalTools.delete(def.name)
      },
    },
    fs: { processPath: t => t.abs },
  }
  const emit = (name, ...args) => {
    const out = []
    for (const fn of listeners.get(name) ?? []) out.push(fn(...args))
    return out
  }
  return {
    ctx, listeners, logs, globalTools, emit,
    setAgents: list => { agentsList = list },
  }
}

function makeScopedAgent(id = 'a1') {
  const tools = new Map()
  let registerCount = 0
  const agent = {
    id,
    ctx: {
      get: name => (name === 'tools' ? agent.ctx.tools : undefined),
      tools: {
        register(def) {
          registerCount += 1
          if (def.name && tools.has(def.name)) throw new Error('duplicate scoped ' + def.name)
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
    },
  }
  return { agent, tools, registerCount: () => registerCount }
}

function makeSession(id = 's1') {
  return {
    id,
    header: { cwd: process.cwd(), origin: undefined },
    seq: 0,
    snapshotEvents() { return [] },
  }
}

function applyPlugin(root, config = {}) {
  createPlugin(DEFINER).apply(root.ctx, normalizeConfig({ mode: 'report', ...config }))
}

test('agent/created 时通过 agent.ctx 注册 loop_escape_report，并随 agent/disposed 清理', () => {
  const root = makeRoot()
  applyPlugin(root)
  assert.ok(root.globalTools.get('loop_escape_report'), '全局注册保留')
  const scoped = makeScopedAgent('a1')
  root.emit('agent/created', { agent: scoped.agent })
  assert.ok(scoped.tools.get('loop_escape_report'), 'agent scope 应注册报告工具')
  assert.equal(scoped.registerCount(), 1)
  // 重复 agent/created 不重复注册
  root.emit('agent/created', { agent: scoped.agent })
  assert.equal(scoped.registerCount(), 1, '同一 agent 重复事件应去重')
  root.emit('agent/disposed', { agent: scoped.agent })
  assert.equal(scoped.tools.has('loop_escape_report'), false, 'disposed 后应释放 scope 注册')
  // 同一 agent 再次出现可重新注册
  root.emit('agent/created', { agent: scoped.agent })
  assert.equal(scoped.registerCount(), 2)
})

test('apply 时为 agents.list() 中已存在的活跃 agent 补注册 scope 工具', () => {
  const root = makeRoot()
  const existing = makeScopedAgent('pre-existing')
  root.setAgents([existing.agent])
  applyPlugin(root)
  assert.ok(existing.tools.get('loop_escape_report'), '已存在的 agent 也应获得 scope 注册')
})

test('agents 服务缺失或 agent.ctx 无 tools.register 时不抛错', () => {
  const root = makeRoot()
  root.ctx.get = name => (name === 'tools' ? root.ctx.tools : undefined)
  applyPlugin(root)
  assert.doesNotThrow(() => root.emit('agent/created', { agent: { id: 'x', ctx: {} } }))
  assert.doesNotThrow(() => root.emit('agent/created', { agent: { id: 'y' } }))
  assert.doesNotThrow(() => root.emit('agent/created', {}))
})

test('agent scope 注册抛错只记录 warn，不阻断 agent/created 与其他 agent 注册', () => {
  const root = makeRoot()
  applyPlugin(root)
  const broken = {
    id: 'broken',
    ctx: { tools: { register() { throw new Error('scope disposed') } } },
  }
  assert.doesNotThrow(() => root.emit('agent/created', { agent: broken }))
  assert.ok(root.logs.some(([lvl, m]) => lvl === 'warn' && /per-agent report tool registration failed: scope disposed/.test(m)))
  const ok = makeScopedAgent('ok')
  root.emit('agent/created', { agent: ok.agent })
  assert.ok(ok.tools.get('loop_escape_report'))
})

test('dsh-ops 式 inherited restrict 隐藏全局工具时，agent scope 注册仍可见且可执行校验', async () => {
  const root = makeRoot()
  applyPlugin(root, { deliverableRoots: [] })
  // 模拟 dsh-ops surface lock：restriction 只作用于 inherited（全局）工具，不隐藏 agent 自身 scope 的注册
  const restricted = new Set(['loop_escape_report'])
  const visibleGlobal = name => (restricted.has(name) ? undefined : root.globalTools.get(name))
  assert.equal(visibleGlobal('loop_escape_report'), undefined, '全局注册应被 inherited restrict 隐藏')
  const scoped = makeScopedAgent('a2')
  root.emit('agent/created', { agent: scoped.agent })
  // DSH ToolsService.visible(): own layer 候选最后写入且不受 restriction 约束
  const visibleForAgent = name => scoped.tools.get(name) ?? visibleGlobal(name)
  const reportTool = visibleForAgent('loop_escape_report')
  assert.ok(reportTool, 'agent scope 注册应绕过 inherited restrict 可见')
  const session = makeSession('sess-scope')
  const agent = scoped.agent
  agent.session = session
  const result = await reportTool.execute({
    evidence: [{ ref: 'package.json', claim: 'c', changesKnownConclusion: 'k' }],
    decisions: [],
    outcome: 'new_evidence',
    nextAction: { summary: 's', check: 'next' },
  }, { agent })
  assert.equal(result.accepted, true)
})

test('per-agent 工具执行仍走 validateReport：非法参数抛出带 violations 的 ToolArgsError', async () => {
  const root = makeRoot()
  applyPlugin(root)
  const scoped = makeScopedAgent('a3')
  scoped.agent.session = makeSession('sess-scope-2')
  root.emit('agent/created', { agent: scoped.agent })
  const reportTool = scoped.tools.get('loop_escape_report')
  await assert.rejects(
    () => reportTool.execute({ evidence: [], decisions: [], outcome: 'new_evidence', nextAction: { summary: 's', check: 'c' } }, { agent: scoped.agent }),
    err => err.name === 'ToolArgsError' && Array.isArray(err.violations) && err.violations.length > 0,
  )
})
