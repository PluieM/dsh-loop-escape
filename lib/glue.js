/**
 * 宿主胶水（可注入依赖以便单测）：把纯核心状态机、报告工具、提示词段与宿主事件接起来。
 * 不直接导入 @deepseek-ai/*；生产入口 index.js 以空依赖调用 createPlugin()，
 * 此时回退到 host-runtime.js 的本地实现；测试可注入 defineTool/ToolArgsError/createUserMessage/inspectFile 替身。
 */
import { normalizeConfig, auditConfig } from './config.js'
import {
  createInitialState, reduce, isExempt, INTERNAL, PAUSE_HOOK_PREFIX,
  COMPACTION_NOTICE_SUMMARY, evidenceRefExists, evidenceRefCheck,
} from './core.js'
import { inspectFileForProgress, resolveRoots, isWithin, isIgnoredPath, pathKey } from './delivery.js'
import { REPORT_TOOL_NAME, REPORT_PARAMETERS_RAW, REPORT_OUTPUT_SCHEMA, validateReport, renderReportResult } from './report.js'
import { resolveRules, resolveCompactionReminder, checkpointText, boardCheckpointText } from './i18n.js'
import { ToolArgsError, createUserMessage, passThroughToolDefinition } from './host-runtime.js'
import path from 'node:path'

export const name = 'dsh-loop-escape'
export const inject = []
export const SOURCE_KIND = 'loop-escape'
const ORDER_RULES = 4100
const MAX_CACHED = 200
/** 单个步骤最多记录的写入意图条数；超过上限的 intent 不再派发，避免 stepRecords.writeIntents 无界增长。 */
const MAX_WRITE_INTENTS = 64
/**
 * 通过 dsh-ops 工具写入交付根的解包白名单。dsh-ops 的写文件由自带原生 worker 直接落盘，
 * 不经过宿主 fs 服务，因此不会触发 fs/*-intent 钩子；插件改为旁听其 PTC 派发事件补记写入意图。
 * 只纳入单目标、参数含目标文件路径与 dryRun 的工具：ops_write_file / ops_edit_file。
 * ops_replace（多文件）、ops_copy/ops_move（目标为 to 且无 dryRun）、ops_remove（删除不算交付）、
 * ops_batch 与 ops_bash（任意副作用）均不归属，见 docs/DETAIL.md「有效交付写入判定」。
 */
const OPS_WRITE_TOOLS = new Set(['ops_write_file', 'ops_edit_file'])

/** 提取消息中所有 text 块并以换行拼接；非文本块忽略。 */
function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

/**
 * 解析界面语言：显式配置 zh/en 直接返回；auto 时含中日韩统一表意文字判 zh，
 * 否则含拉丁字母判 en，其余（空文本或纯符号）回退 zh。
 */
function detectLang(sampleText) {
  return /[\u3400-\u9fff]/u.test(sampleText ?? '') ? 'zh' : (/[a-z]/i.test(sampleText ?? '') ? 'en' : 'zh')
}

function noticeSource(text) {
  return { kind: SOURCE_KIND, form: 'notice', summary: text }
}

/**
 * 读取宿主服务而不依赖 Cordis 的 inject 属性访问。
 * 优先走 ctx.get(name)（无 inject 要求），再回退直接属性（兼容测试替身/旧宿主）。
 */
function readService(context, name) {
  if (!context) return undefined
  try {
    if (typeof context.get === 'function') {
      const value = context.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch { /* 回退属性读取 */ }
  try { return context[name] } catch { return undefined }
}

/**
 * 创建插件 apply 实现（依赖由 index.js 注入）。
 * @param {object} deps { defineTool, ToolArgsError, createUserMessage, inspectFile }
 */
export function createPlugin(deps = {}) {
  const {
    defineTool = passThroughToolDefinition,
    ToolArgsError: ArgsError = ToolArgsError,
    createUserMessage: makeUserMessage = createUserMessage,
    inspectFile: inspectFileImpl = inspectFileForProgress,
  } = deps

  /**
   * 插件入口：规整配置并注册会话事件监听、报告工具与常驻规则段。
   * rawConfig 可为普通对象或带 get() 的响应式配置；关键时机重新规整以读取最新值。
   * enabled=false 时不注册任何监听、工具或规则段。
   */
  function apply(ctx, rawConfig) {
    const readRaw = () => (rawConfig && typeof rawConfig.get === 'function' ? rawConfig.get() : rawConfig)
    let cfg = normalizeConfig(readRaw())
    if (!cfg.enabled) return
    // 配置审计只记录不修改：启动时与 volatile 字段原地更新后各审计一次。
    const auditLive = () => {
      for (const problem of auditConfig(readRaw())) ctx.logger?.warn?.(`[loop-escape] ${problem}`)
    }
    auditLive()
    ctx.on?.('loader/volatile-update', auditLive)

    const sessions = new Map()
    // 最近一次真实用户消息的语言：用于常驻规则段与无用户消息时的检查点语言选择。
    let lastUserLang = null
    /** 根据消息对象（session/event 的 data 或 pre-step 的 message）更新最近真实用户语言。 */
    function rememberUserMessage(message) {
      if (message?.source?.kind !== 'user') return
      const text = textOf(message)
      if (typeof text !== 'string' || text.trim() === '') return
      lastUserLang = detectLang(text)
    }
    /** 解析当前语言：显式配置优先；auto 时优先当前消息文本，否则用最近真实用户语言，空时回退中文。 */
    function currentLang(config, sampleText) {
      if (config.ui.language !== 'auto') return config.ui.language
      if (typeof sampleText === 'string' && sampleText.trim() !== '') return detectLang(sampleText)
      return lastUserLang ?? 'zh'
    }
    const getGoals = () => readService(ctx, 'goals')
    const getAgent = (session) => {
      const agents = readService(ctx, 'agents')
      if (!agents || typeof agents.get !== 'function') return undefined
      return agents.get(session?.id) ?? agents.get(session)
    }
    const refreshCfg = () => { cfg = normalizeConfig(readRaw()); return cfg }
    const env = (session, agent) => ({
      cwd: agent?.session?.header?.cwd ?? session?.header?.cwd ?? process.cwd(),
      hasGoals: Boolean(getGoals()),
      replaying: false,
      inspectFile: (abs, c) => inspectFileImpl(abs, c.maxHashFileBytes),
    })

    function evict() {
      while (sessions.size > MAX_CACHED) sessions.delete(sessions.keys().next().value)
    }

    function makeNotice(text, summary) {
      return makeUserMessage({ content: [{ type: 'text', text }], source: noticeSource(summary) })
    }

    /**
     * 获取或创建会话状态缓存条目；首次见到会话时从会话日志回放重建状态，并同步最近真实用户消息语言。
     * 回放环境 replaying=true：不解析旧用户豁免；回放成功后清除 postCompactionReminder。
     * 回放异常仅告警，并按已回放到的状态建条目。超出 MAX_CACHED 时淘汰最早插入的会话。
     * @param {object} session 宿主会话对象。
     * @param {object} [agent] 当前 Agent，用于提供 cwd 等环境信息。
     * @returns {object|null} 条目 { session, state, seenSeq, internalSeq, pauseQueued }；session 为空时返回 null。
     */
    function ensureEntry(session, agent, liveEvent) {
      if (!session) return null
      let entry = sessions.get(session)
      if (entry) return entry
      let state = createInitialState(cfg)
      let seenSeq = 0
      // 在 try 外声明：回放抛错时后续仍能按已装入的快照判断是否存在历史
      let history = []
      try {
        history = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(0, session.seq) : []
        const replayEnv = { ...env(session, agent), replaying: true }
        for (const event of history) {
          if (!event || typeof event.seq !== 'number') continue
          // 触发本次 ensureEntry 的实时事件已被宿主 commit 进快照：跳过它，留给 onSessionEvent 以 replaying:false 正常 live reduce 一次
          if (liveEvent && event.seq === liveEvent.seq && event.type === liveEvent.type) continue
          if (event.type === 'user/message') rememberUserMessage(event.data)
          state = reduce(state, event, cfg, replayEnv)
          if (event.seq + 1 > seenSeq) seenSeq = event.seq + 1
        }
        state = { ...state, postCompactionReminder: false }
      } catch (error) {
        ctx.logger?.warn?.(`[loop-escape] replay failed: ${error?.message ?? error}`)
      }
      // 仅当快照里存在触发本次 ensureEntry 的实时事件之外的历史 step/end，才认为 delivered 可能不完整。
      // 不能用 seenSeq > 0：首条实时事件已被 commit 推进日志并包含在 snapshotEvents 里。
      const hadHistory = Array.isArray(history) && history.some(e => e && e.type === 'step/end' && (!liveEvent || e.seq !== liveEvent.seq))
      state = { ...state, boardUpdateSeen: false, boardChangedTaskIds: [], pendingPause: null, ...(hadHistory ? { deliveredRecovered: false } : {}) }
      entry = { session, state, seenSeq, internalSeq: 0, pauseQueued: false, writeIntentCapWarnedKey: null }
      sessions.set(session, entry)
      evict()
      return entry
    }

    /** 内部事件（ls/*）：只推内存状态，绝不写入会话日志。seq 独立于日志序号。 */
    function dispatchInternal(entry, type, data) {
      const event = { type, data, seq: entry.internalSeq++, time: Date.now() }
      entry.state = reduce(entry.state, event, cfg, env(entry.session, getAgent(entry.session)))
      return event
    }

    /**
     * 幂等兜底取消当前轮：hook 原因以 PAUSE_HOOK_PREFIX 开头，供日志回放重建暂停状态；
     * 取消时带 keepInbox: true。异常仅记录错误日志并返回 false。
     * @returns {boolean} 是否成功调用 agent.cancel。
     */
    function safeCancel(agent, pending) {
      if (!agent) {
        ctx.logger?.warn?.('[loop-escape] cancel skipped: no agent available')
        return false
      }
      if (typeof agent.cancel !== 'function') {
        ctx.logger?.warn?.('[loop-escape] cancel skipped: agent.cancel is not available')
        return false
      }
      try {
        agent.cancel({ kind: 'hook', reason: PAUSE_HOOK_PREFIX + (pending.text || pending.detail || pending.reason) }, { keepInbox: true })
        return true
      } catch (error) {
        ctx.logger?.error?.(`[loop-escape] cancel failed: ${error?.message ?? error}`)
        return false
      }
    }

    /**
     * 暂停 goal：每次尝试都重新读取当前视图，仅对 phase=active 的 goal 以匹配的 id/revision 调用 goals.pause；
     * 返回 Promise 视为不支持；已处于 paused 直接视为成功；stale revision 时重取一次再试。
     * @returns {{ok: boolean, goal?: object, code?: string, reason?: string}}
     */
    function pauseGoal(agent) {
      const goals = getGoals()
      if (!goals || typeof goals.get !== 'function' || typeof goals.pause !== 'function') {
        return { ok: false, code: 'GOALS_UNAVAILABLE', reason: 'goals 服务不可用' }
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let view
        try { view = goals.get(agent) } catch (error) {
          return { ok: false, code: 'GOAL_GET_FAILED', reason: error?.message ?? String(error) }
        }
        if (!view) return { ok: false, code: 'GOAL_NOT_FOUND', reason: '当前没有 goal' }
        if (view.phase === 'paused') return { ok: true, goal: { id: view.id, revision: view.revision, phase: view.phase, alreadyPaused: true } }
        if (view.phase !== 'active') return { ok: false, code: 'GOAL_NOT_ACTIVE', reason: `goal phase 为 ${view.phase}` }
        try {
          let after = goals.pause(agent, { id: view.id, revision: view.revision })
          if (after && typeof after.then === 'function') return { ok: false, code: 'GOAL_PAUSE_ASYNC_UNSUPPORTED', reason: 'goals.pause 返回 Promise，当前版本要求同步确认' }
          if (!after || typeof after !== 'object' || after.phase !== 'paused') {
            try { after = goals.get(agent) } catch { /* fall through */ }
          }
          if (after && after.phase === 'paused') return { ok: true, goal: { id: after.id, revision: after.revision, phase: after.phase } }
          return { ok: false, code: 'GOAL_PAUSE_UNCONFIRMED', reason: 'goals.pause 返回未确认 paused' }
        } catch (error) {
          if (error?.code === 'GOAL_STALE_REVISION' && attempt === 0) continue
          return { ok: false, code: error?.code ?? 'GOAL_PAUSE_FAILED', reason: error?.message ?? String(error) }
        }
      }
      // 循环内每次尝试都有返回值；stale revision 第二次失败时已在 catch 返回 GOAL_STALE_REVISION。
    }

    /**
     * 最终暂停执行：只从微任务调用（不在 session/event 同步发布期）。
     * goal 轮在未禁用且 goals 服务可用时先 pauseGoal，成功后再调用 safeCancel 兜底取消，
     * 并派发 ls/pause-done；普通轮直接 safeCancel。禁用/缺服务或失败时分别派发 ls/pause-skipped / ls/pause-failed。
     */
    function executePause(entry, agent, pending) {
      if (pending.goalTurn) {
        if (cfg.pauseGoalRounds === false || !getGoals()) {
          dispatchInternal(entry, INTERNAL.PAUSE_SKIPPED, { reason: 'goal 轮仅提醒：pauseGoalRounds=false 或 goals 服务缺失' })
          return
        }
        const paused = pauseGoal(agent)
        if (!paused.ok) {
          ctx.logger?.error?.(`[loop-escape] goal pause failed: ${paused.code} ${paused.reason}`)
          dispatchInternal(entry, INTERNAL.PAUSE_FAILED, { code: paused.code, reason: paused.reason })
          return
        }
        dispatchInternal(entry, INTERNAL.PAUSE_DONE, { info: { ...pending, goal: paused.goal } })
        // goals.pause 已写 goal/change；driver 可能已取消当前轮，这里再调用 cancel 幂等兜底。
        // 取消失败不撤销 goal 暂停：记录 warn，并用同一暂停信息补记 cancelSkipped=true。
        const cancelOk = safeCancel(agent, pending)
        if (!cancelOk) {
          ctx.logger?.warn?.(`[loop-escape] goal pause cancel skipped (goal=${paused.goal.id} rev=${paused.goal.revision}) reason=${pending.reason}`)
          dispatchInternal(entry, INTERNAL.PAUSE_DONE, { info: { ...(entry.state.paused ?? pending), goal: paused.goal, cancelSkipped: true } })
        }
        ctx.logger?.info?.(`[loop-escape] goal paused (${paused.goal.id} rev=${paused.goal.revision}) reason=${pending.reason}${cancelOk ? '' : ' cancelSkipped=true'}`)
        return
      }
      if (!safeCancel(agent, pending)) {
        dispatchInternal(entry, INTERNAL.PAUSE_FAILED, { code: 'CANCEL_FAILED', reason: 'agent.cancel 不可用或抛出异常' })
        return
      }
      dispatchInternal(entry, INTERNAL.PAUSE_DONE, { info: { ...pending, goal: null } })
      ctx.logger?.info?.(`[loop-escape] paused turn=${pending.turn} reason=${pending.reason} (${pending.detail})`)
    }

    /**
     * 排入微任务执行暂停：不在事件同步发布期调用 cancel。
     * pauseQueued 去重，同一会话至多一个待执行微任务；执行时重新读取配置，
     * 仅在仍有 pendingPause 时处理：模式已切离 enforce 时派发 ls/pause-skipped 清理；
     * 否则取该会话当前 Agent（找不到时回退到调用方传入的 agent）执行暂停。
     */
    function schedulePause(agent, session) {
      const entry = sessions.get(session)
      if (!entry || entry.pauseQueued) return
      entry.pauseQueued = true
      queueMicrotask(() => {
        entry.pauseQueued = false
        try {
          refreshCfg()
          const pending = entry.state.pendingPause
          if (!pending) return
          if (cfg.mode !== 'enforce') {
            ctx.logger?.warn?.(`[loop-escape] pause skipped: mode changed to ${cfg.mode} (MODE_NOT_ENFORCE)`)
            dispatchInternal(entry, INTERNAL.PAUSE_SKIPPED, { code: 'MODE_NOT_ENFORCE', reason: `当前模式 ${cfg.mode} 不执行暂停` })
            return
          }
          const live = getAgent(session) ?? agent
          if (!live || live.session !== session) {
            ctx.logger?.error?.('[loop-escape] pause skipped: no live agent (NO_LIVE_AGENT)')
            dispatchInternal(entry, INTERNAL.PAUSE_FAILED, { code: 'NO_LIVE_AGENT', reason: '未找到该会话的活跃 Agent' })
            return
          }
          executePause(entry, live, pending)
        } catch (error) {
          ctx.logger?.error?.(`[loop-escape] pause scheduler failed: ${error?.message ?? error}`)
        }
      })
    }

    /**
     * 事件规约后的收尾：step/end 时输出 step settled 日志摘要；
     * 若已有 pendingPause：模式已切离 enforce 时派发 ls/pause-skipped 清理，否则定位该会话活跃 Agent
     * 排入微任务暂停；找不到活跃 Agent 时派发 ls/pause-failed 清理，避免残留 pendingPause 抑制后续检查点。
     */
    function handleAfterEvent(entry, event) {
      if (event.type === 'step/end') {
        const settle = entry.state.lastSettlement
        if (settle) {
          ctx.logger?.info?.(`[loop-escape] step settled ${JSON.stringify({
            session: entry.session.id, turn: settle.turn, step: settle.step, checkpoint: settle.checkpoint,
            reportPresent: settle.reportPresent, reportOutcome: settle.reportOutcome,
            deliveries: settle.deliveries.length, nonSettled: settle.nonSettled.length,
            pauseReason: settle.pauseReason, wouldPause: settle.wouldPause, effectiveMode: settle.effectiveMode,
            stepsSinceProgress: settle.stepsSinceProgress, checkpointCount: entry.state.checkpointCount,
            stallStreak: settle.stallStreak, barrenStreak: settle.barrenStreak,
            ...(settle.board ? { board: settle.board } : {}),
          })}`)
        }
        if (entry.state.pendingPause) {
          if (cfg.mode !== 'enforce') {
            ctx.logger?.warn?.(`[loop-escape] pause skipped: mode is ${cfg.mode} (MODE_NOT_ENFORCE)`)
            dispatchInternal(entry, INTERNAL.PAUSE_SKIPPED, { code: 'MODE_NOT_ENFORCE', reason: `当前模式 ${cfg.mode} 不执行暂停` })
          } else {
            const agent = getAgent(entry.session)
            if (agent && agent.session === entry.session) schedulePause(agent, entry.session)
            else {
              ctx.logger?.error?.('[loop-escape] pause skipped: no live agent (NO_LIVE_AGENT)')
              dispatchInternal(entry, INTERNAL.PAUSE_FAILED, { code: 'NO_LIVE_AGENT', reason: '未找到该会话的活跃 Agent' })
            }
          }
        }
      }
    }

    /**
     * 会话事件监听：忽略非法事件、子代理会话与禁用状态；每次刷新配置。
     * 首次见到会话时先回放历史；seq 小于已见游标视为重复投递，仅对新建条目补发 step/end 收尾；
     * 其余事件交给纯函数 reducer 规约，推进游标后执行收尾。
     */
    function onSessionEvent(session, event) {
      if (!event || typeof event.type !== 'string') return
      if (!session || session.header?.origin === 'subagent') return
      refreshCfg()
      if (!cfg.enabled) return
      if (event.type === 'user/message') rememberUserMessage(event.data)
      const agent = getAgent(session)
      const fresh = !sessions.has(session)
      const entry = ensureEntry(session, agent, event)
      if (!entry) return
      if (typeof event.seq === 'number' && event.seq < entry.seenSeq) {
        if (fresh && event.type === 'step/end') handleAfterEvent(entry, event)
        return
      }
      entry.state = reduce(entry.state, event, cfg, env(session, agent))
      if (typeof event.seq === 'number') entry.seenSeq = Math.max(entry.seenSeq, event.seq + 1)
      // OPS 工具写入不走宿主 fs intent 钩子：在派发前（tool/ptc-dispatch-start 同步回调内）抓基线。
      if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/call') {
        try { onOpsWriteStart(session, agent, entry, event) } catch (error) { ctx.logger?.warn?.(`[loop-escape] ops baseline capture failed: ${error?.message ?? error}`) }
      }
      handleAfterEvent(entry, event)
    }

    ctx.on?.('session/event', onSessionEvent)
    ctx.on?.('session/disposed', session => { try { sessions.delete(session) } catch { /* ignore */ } })

    /**
     * 构造报告校验上下文：基于当前会话缓存状态判断 evidence 引用是否存在。
     * @param {object} exec 工具执行上下文（含 agent.session）。
     * @returns {{cwd: string, deliverableRoots: string[], ignoredRoots: string[], evidenceRefExists: Function}}
     */
    function validationContext(exec) {
      const session = exec?.agent?.session
      const entry = session ? ensureEntry(session, exec.agent) : null
      const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd()
      const runEnv = env(session, exec?.agent)
      return {
        cwd,
        deliverableRoots: cfg.deliverableRoots,
        ignoredRoots: cfg.ignoredRoots,
        checkpointSource: cfg.checkpointSource,
        evidenceRefExists: ref => (entry ? evidenceRefExists(ref, entry.state, cwd, cfg, runEnv) : false),
        evidenceRefCheck: ref => (entry ? evidenceRefCheck(ref, entry.state, cwd, cfg, runEnv) : { ok: false, reason: 'not-found' }),
      }
    }

    // 自定义报告工具：必须在 tools 服务就绪后注册。插件 inject 为空时冷启动可能早于
    // tools 服务提供，因此经 ctx.inject 子 fiber 按依赖注册；服务晚到或替换时自动重试，
    // 子 fiber 随本插件卸载一并释放工具注册。无 ctx.inject 的测试替身走直接路径。
    // 构造工具定义单独抽出：全局注册与 per-agent scope 注册共用同一份定义与校验逻辑。
    const makeReportTool = () => defineTool({
      name: REPORT_TOOL_NAME,
      host: 'independent',
        description: '提交跳出循环插件的结构化自检报告；只在检查点步骤调用。正文须包含 evidence、decisions、outcome、nextAction：evidence 每项须同时含 ref、claim、changesKnownConclusion 三个非空字符串字段（只给 ref 会报 invalid arguments）；ref 只能是本周期真实调用 ID/结果 ID，或会话 cwd 内（配置了 deliverableRoots 时为其中）已存在的普通文件相对路径，目录、cwd 外绝对路径、~ 家目录写法与工具名/方法名都不算有效引用；decisions 每项必含非空 topic 与 classification（fact_unknown 或 design_decision；design_decision 另需非空 choice 与 reason）；nextAction 必含非空 summary（summary 必填）；outcome 只能是 new_evidence | commit_write | need_user | no_progress | stalled。outcome=new_evidence 需要至少一条真实引用与 nextAction.check（下一项决定性检查）；commit_write 需要 deliverableRoots 内的 nextAction.targetPath 且不得位于 ignoredRoots/_sandbox；need_user 需要 nextAction.question 且本步不要同时调用阻塞式 ask_user_question；stalled 需要 nextAction.blocker；no_progress 不得设 nextAction.targetPath。结构校验失败计为报告不合规。',
      parameters: REPORT_PARAMETERS_RAW,
      output: { schema: REPORT_OUTPUT_SCHEMA, render: (_args, value) => renderReportResult(_args, value) },
      /**
       * 报告工具执行：刷新配置并确保会话状态存在，按当前配置校验报告参数；
       * 缺会话或校验失败抛出 ArgsError（含 violations），通过则返回接受结果。
       * 检查点计数与后续判定由 reducer 依据会话事件派生，此处不改写状态机。
       */
      async execute(args, exec) {
        refreshCfg()
        const session = exec?.agent?.session
        if (!session) throw new ArgsError(['exec.agent.session is required'])
        // timeline 模式下报告链路退出结算：提前拒绝，不创建/回放会话条目；validateReport 入口保留同样的拒绝语义
        if (cfg.checkpointSource === 'timeline') {
          throw new ArgsError(['checkpointSource is timeline: loop_escape_report is not used; update the Timeline board with timeline_tasks'])
        }
        ensureEntry(session, exec.agent)
        const result = validateReport(args, validationContext(exec))
        if (!result.ok) throw new ArgsError(result.violations)
        return { accepted: true, outcome: result.report.outcome, summary: result.report.nextAction.summary, violations: [] }
      },
    })

    const registerReportTool = (hostCtx) => {
      const tools = readService(hostCtx, 'tools')
      if (!tools || typeof tools.register !== 'function') return
      tools.register(makeReportTool())
    }
    if (typeof ctx.inject === 'function') ctx.inject(['tools'], registerReportTool)
    else registerReportTool(ctx)

    // dsh-ops 适配：dsh-ops 的 ops-ptc 预设会用 tools.restrict 隐藏不在 keep 列表中的
    // 非 ops_ 前缀继承工具（surface lock），全局注册的 loop_escape_report 会被隐藏。
    // DSH 的 restriction 只作用于 inherited 工具，agent 自己 scope 的注册不受影响；
    // 因此在每个 agent 创建时通过 agent.ctx 的 tools 服务再注册一份（随 agent 回收）。
    const scopedReportTools = new WeakMap()
    const liveScopedAgents = new Set()
    const releaseScopedReportTool = (agent) => {
      liveScopedAgents.delete(agent)
      const dispose = scopedReportTools.get(agent)
      scopedReportTools.delete(agent)
      try { dispose?.() } catch { /* agent scope 可能已先释放 */ }
    }
    const registerScopedReportTool = (agent) => {
      if (!agent || scopedReportTools.has(agent)) return
      const tools = readService(agent.ctx, 'tools')
      if (!tools || typeof tools.register !== 'function') return
      try {
        scopedReportTools.set(agent, tools.register(makeReportTool()))
        liveScopedAgents.add(agent)
      } catch (error) {
        ctx.logger?.warn?.(`[loop-escape] per-agent report tool registration failed: ${error?.message ?? error}`)
      }
    }
    ctx.on?.('agent/created', (payload) => { registerScopedReportTool(payload?.agent) })
    ctx.on?.('agent/disposed', (payload) => {
      const agent = payload?.agent
      if (agent) releaseScopedReportTool(agent)
    })
    // 用 ctx.effect 在插件卸载/重载时释放所有 per-agent 注册（agent 仍存活的情况），避免旧注册滞留。
    ctx.effect?.(() => () => {
      for (const agent of [...liveScopedAgents]) releaseScopedReportTool(agent)
    }, 'dsh-loop-escape: per-agent report tools')
    try {
      const agents = readService(ctx, 'agents')
      if (agents && typeof agents.list === 'function') {
        for (const agent of agents.list()) registerScopedReportTool(agent)
      }
    } catch { /* agents 服务不可用时依靠后续 agent/created 事件 */ }

    // 常驻规则段（提示词层；每次组装读取最新配置，禁用或 prompt.rules=false 时返回空串）。
    // 与报告工具相同，经 ctx.inject 等待 systemPrompt 就绪后再注册，避免冷启动时序丢失。
    const registerRulesSection = (hostCtx) => {
      const prompt = readService(hostCtx, 'systemPrompt')
      if (!prompt || typeof prompt.section !== 'function') return
      prompt.section({
        name: 'loop-escape:rules',
        order: ORDER_RULES,
        text: () => {
          refreshCfg()
          if (!cfg.enabled || !cfg.prompt.rules) return ''
          return resolveRules(cfg, currentLang(cfg, ''))
        },
        replacement: '收敛规则已更新。',
        retirement: '跳出循环插件的常驻收敛规则已停用。',
      })
    }
    if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], registerRulesSection)
    else registerRulesSection(ctx)

    /**
     * pre-step 钩子：放行前对新的真实用户消息预清上一轮遗留状态（届时 user/message 尚未 admission）；
     * await next() 放行后，在进入执行时按需向返回的决策追加检查点提示与压缩后复用提醒（均为 notice 消息）。
     * 子代理会话、插件禁用、决策非 enter 或信号已取消时直接放行。
     */
    ctx.on?.('agent/pre-step', async ({ agent, messages, signal }, next) => {
      refreshCfg()
      const session = agent?.session
      if (!session || session.header?.origin === 'subagent' || !cfg.enabled) return next()
      const entry = ensureEntry(session, agent)
      if (!entry) return next()
      const userMsg = Array.isArray(messages) ? messages.find(m => m?.source?.kind === 'user') : undefined
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      if (signal?.aborted) return decision
      const c = refreshCfg()
      if (!c.enabled) return decision
      if (userMsg) {
        // 仅在宿主确认进入执行后记录该条真实用户消息的语言，未进入/被拒绝时不改变语言状态。
        rememberUserMessage(userMsg)
        // 新真实用户消息的 user/message 要到 step/start 之后才 admission：在确认 enter 且未取消后、返回放行前预清上一轮遗留状态。
        if (entry.state.pendingCheckpoint || entry.state.inCheckpointStep || entry.state.stepsSinceProgress > 0
          || entry.state.paused || entry.state.pendingPause || entry.state.goalPaused || entry.state.commitment || entry.state.exempt.length > 0) {
          dispatchInternal(entry, INTERNAL.USER_PRECLAIM, { kind: 'user', id: userMsg.id, text: textOf(userMsg) })
        }
      }
      const additions = []
      const userText = textOf(userMsg)
      const lang = currentLang(c, userText)
      const exempt = isExempt(entry.state, c)
      const willCheckpoint = entry.state.pendingCheckpoint && !exempt && !entry.state.paused && !entry.state.goalPaused
      if (willCheckpoint && c.mode !== 'observe') {
        const deliveryConfigured = Array.isArray(c.deliverableRoots) && c.deliverableRoots.length > 0
        if (c.checkpointSource === 'timeline') {
          // 文案内部读取 entry.state.lastBoardAudit（上一次结算的审计结果）
          additions.push(makeNotice(boardCheckpointText(c, lang, entry.state, deliveryConfigured), `loop-escape board checkpoint #${entry.state.checkpointCount + 1}`))
        } else {
          additions.push(makeNotice(checkpointText(c, lang, entry.state, deliveryConfigured, { hasGoals: Boolean(getGoals()) }), `loop-escape checkpoint #${entry.state.checkpointCount + 1}`))
        }
      }
      if (c.prompt.postCompactionReminder && entry.state.postCompactionReminder) {
        additions.push(makeNotice(resolveCompactionReminder(lang), COMPACTION_NOTICE_SUMMARY))
        // 只注入一次：清除标记（随后这条 notice 本身进入日志时不会再次触发）。
        entry.state = { ...entry.state, postCompactionReminder: false }
      }
      if (additions.length === 0) return decision
      return { ...decision, messages: [...decision.messages, ...additions] }
    })

    /**
     * fs/*-intent 内层处理：对本地顶层直接文件工具（write/edit/apply_patch）记录写入意图并在 intent 阶段抓取基线，
     * 供 step/end 结算交付进展（observe/report/enforce 均记录，结算本身与模式无关）。只记录内部事件
     * ls/write-intent，不改写 intent，不改变宿主权限或写入行为。仅对可能落在 deliverableRoots 内且未被忽略的
     * 路径读取文件基线；根外/未配置根/忽略路径仍记录意图（baseline=null），由核心按原优先级报告原因。
     * delete、子代理、嵌套调用或带宿主标记的调用（actor.parent 或 actor.host 存在）、非 write/edit/apply_patch、
     * 会话状态未缓存或不在步骤内时跳过；单步意图数超过 MAX_WRITE_INTENTS 后停止记录并告警一次。
     */
    function onIntent(hookName, target, actor) {
      if (hookName === 'fs/delete-intent') return
      if (!actor || actor.parent !== undefined || actor.host !== undefined) return
      if (actor.name !== 'write' && actor.name !== 'edit' && actor.name !== 'apply_patch') return
      const session = actor.agent?.session
      if (!session || session.header?.origin === 'subagent') return
      refreshCfg()
      const entry = sessions.get(session)
      if (!entry || !entry.state.inStep) return
      let abs
      try {
        const fsApi = readService(ctx, 'fs') ?? readService(actor.agent?.ctx, 'fs')
        if (!fsApi || typeof fsApi.processPath !== 'function') return
        abs = fsApi.processPath(target)
      } catch { return }
      if (typeof abs !== 'string' || abs === '') return
      // 同一 callId 对同一路径的重复 intent 直接跳过，避免重复读取与重复记录。
      const fileKey = pathKey(abs)
      if (entry.state.stepRecords.writeIntents.some(item => item.callId === actor.callId && pathKey(item.path) === fileKey)) return
      const budgetKey = `${entry.state.currentTurn}:${entry.state.currentStep}`
      if (entry.state.stepRecords.writeIntents.length >= MAX_WRITE_INTENTS) {
        if (entry.writeIntentCapWarnedKey !== budgetKey) {
          entry.writeIntentCapWarnedKey = budgetKey
          ctx.logger?.warn?.(`[loop-escape] write intent cap ${MAX_WRITE_INTENTS} reached (turn=${entry.state.currentTurn} step=${entry.state.currentStep})`)
        }
        return
      }
      const runEnv = env(session, actor.agent)
      const roots = resolveRoots(cfg.deliverableRoots, runEnv.cwd)
      const inRoot = roots.length > 0 && roots.some(root => isWithin(root, abs) && pathKey(root) !== pathKey(abs))
      const ignored = isIgnoredPath(abs, { cwd: runEnv.cwd, ignoredRoots: cfg.ignoredRoots, builtin: true })
      // 仅对可能计入交付的路径读取文件基线；根外/ignored/未配置根路径仍记录意图（baseline=null），由 core 按既有优先级报告原因。
      const baseline = inRoot && !ignored ? runEnv.inspectFile(abs, cfg) : null
      dispatchInternal(entry, INTERNAL.WRITE_INTENT, {
        callId: actor.callId, path: abs, tool: actor.name, baseline,
        turn: entry.state.currentTurn, step: entry.state.currentStep,
      })
    }

    /**
     * OPS 写入意图补记：识别 dsh-ops 的 ops_write_file / ops_edit_file，并在工具真正落盘前读取旧文件基线。
     * 只处理白名单内的工具；PTC 下只接受顶级直接子调用（parentCallId === rootCallId），嵌套 PTC 不归属；
     * dryRun 为true 或参数缺失时跳过；路径解析、交付根/忽略预过滤、去重与单步上限与 onIntent 完全一致，
     * 最终成功与否仍由 onPtcDispatch/onToolResult 写入的 callStatus 与 step/end 的哈希比对决定。
     */
    function onOpsWriteStart(session, agent, entry, event) {
      const data = event.data ?? {}
      const name = data.name
      if (!OPS_WRITE_TOOLS.has(name)) return
      const callId = event.type === 'tool/ptc-dispatch-start' ? data.subCallId : data.callId
      if (typeof callId !== 'string' || callId === '') return
      if (event.type === 'tool/ptc-dispatch-start' && data.parentCallId !== data.rootCallId) return
      if (!entry.state.inStep) return
      let args = data.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { return }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) return
      if (args.dryRun === true) return
      const raw = args.path
      if (typeof raw !== 'string' || raw === '') return
      const runEnv = env(session, agent)
      const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(runEnv.cwd, raw)
      const fileKey = pathKey(abs)
      if (entry.state.stepRecords.writeIntents.some(item => item.callId === callId && pathKey(item.path) === fileKey)) return
      const budgetKey = `${entry.state.currentTurn}:${entry.state.currentStep}`
      if (entry.state.stepRecords.writeIntents.length >= MAX_WRITE_INTENTS) {
        if (entry.writeIntentCapWarnedKey !== budgetKey) {
          entry.writeIntentCapWarnedKey = budgetKey
          ctx.logger?.warn?.(`[loop-escape] write intent cap ${MAX_WRITE_INTENTS} reached (turn=${entry.state.currentTurn} step=${entry.state.currentStep})`)
        }
        return
      }
      const roots = resolveRoots(cfg.deliverableRoots, runEnv.cwd)
      const inRoot = roots.length > 0 && roots.some(root => isWithin(root, abs) && pathKey(root) !== pathKey(abs))
      const ignored = isIgnoredPath(abs, { cwd: runEnv.cwd, ignoredRoots: cfg.ignoredRoots, builtin: true })
      // 仅对可能计入交付的路径读取文件基线；根外/ignored/未配置根路径仍记录意图（baseline=null），由 core 按既有优先级报告原因。
      const baseline = inRoot && !ignored ? runEnv.inspectFile(abs, cfg) : null
      dispatchInternal(entry, INTERNAL.WRITE_INTENT, {
        callId, path: abs, tool: name, baseline,
        turn: entry.state.currentTurn, step: entry.state.currentStep,
      })
    }

    // 钩子包装：先 await next() 让 intent 流程继续；仅在 next() 成功后抓基线（此时实际写入尚未发生），
    // 抓基线异常只告警不阻断；next() 的异常原样上抛且不抓基线。
    for (const hookName of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
      ctx.on?.(hookName, async (target, actor, next) => {
        let result
        let failure = null
        try { result = await next() } catch (error) { failure = error }
        if (!failure) {
          try { onIntent(hookName, target, actor) } catch (error) { ctx.logger?.warn?.(`[loop-escape] baseline capture failed: ${error?.message ?? error}`) }
        }
        if (failure) throw failure
        return result
      })
    }
  }

  return { name, inject, apply }
}

export default createPlugin
