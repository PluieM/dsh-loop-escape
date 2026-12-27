/**
 * 跳出循环插件核心状态机（纯函数、无宿主依赖）。
 *
 * 状态由会话事件派生；步骤级写入基线等无法从日志重建的信息仅保存在内存中，
 * 通过内部事件 ls/* 直接喂给 reducer，不写入会话日志。
 */
import path from 'node:path'
import {
  resolveRoots, isIgnoredPath, isWithin, matchesCommitment, pathKey, EMPTY_HASH,
} from './delivery.js'
import { REPORT_TOOL_NAME, validateReport } from './report.js'
import { emptyBoard, foldBoard, activeTreeOf, verifyBoard, diffBoardTasks } from './board.js'

/** 插件内部事件名：仅在内存中派发给 reducer，不写入会话日志。 */
export const INTERNAL = Object.freeze({
  WRITE_INTENT: 'ls/write-intent',
  USER_PRECLAIM: 'ls/user-preclaimed',
  PAUSE_DONE: 'ls/pause-done',
  PAUSE_SKIPPED: 'ls/pause-skipped',
  PAUSE_FAILED: 'ls/pause-failed',
})
/** 压缩后复用提醒的固定来源摘要，用于识别并只清除一次该提醒。 */
export const COMPACTION_NOTICE_SUMMARY = 'loop-escape post-compaction reminder'
/** 暂停时写入 hook 取消原因的前缀，turn/end 回放据此重建暂停态。 */
export const PAUSE_HOOK_PREFIX = 'loop-escape-paused: '

const MAX_SEEN_PER_PATH = 64
const MAX_PERIOD_REFS = 500
const MAX_LOG = 20

function emptyStepRecords() {
  return { toolCalls: [], reportCalls: [], reportCallArgs: {}, reports: [], callStatus: {}, writeIntents: [], askCalls: [] }
}

/** 创建初始状态；nextCheckpointAt 为下一次检查点的步编号（firstCheckpointSteps + 1）。 */
export function createInitialState(config = {}) {
  return {
    turnId: null,
    turnKind: 'user',
    inStep: false,
    currentTurn: null,
    currentStep: null,
    stepsSinceProgress: 0,
    totalSteps: 0,
    checkpointCount: 0,
    nextCheckpointAt: (config.firstCheckpointSteps ?? 20) + 1,
    pendingCheckpoint: false,
    inCheckpointStep: false,
    checkpointStep: null,
    stallStreak: 0,
    barrenStreak: 0,
    commitment: null,
    lastReport: null,
    exempt: [],
    goalPaused: false,
    paused: null,
    pendingPause: null,
    questionId: null,
    resumedFromPause: false,
    postCompactionReminder: false,
    seenHashes: {},
    periodRefs: [],
    wouldPauseLog: [],
    wouldCheckpointLog: [],
    progressLog: [],
    lastSettlement: null,
    lastPauseDecision: null,
    // 交付物看板（timeline 模式）：镜像与写入确认集合均为会话级，不随 resetCycle 清空
    board: emptyBoard(),
    delivered: {},
    deliveredRecovered: true,
    boardUpdateSeen: false,
    boardChangedTaskIds: [],
    lastBoardAudit: null,
    observations: {
      totalSteps: 0, userTurns: 0, checkpointsEntered: 0, observeCheckpoints: 0,
      compliantReports: 0, invalidReports: 0, missingReports: 0,
      effectiveDeliveries: 0, wouldPauseCount: 0, recoveries: 0, toolCalls: 0, boardCheckpoints: 0,
    },
    stepRecords: emptyStepRecords(),
  }
}

/** 当前用户轮（及其 goal 自动轮）是否被用户指令豁免。 */
export function isExempt(state, config) {
  const allowed = Array.isArray(config.exemptKinds) ? config.exemptKinds : []
  return state.exempt.some(kind => allowed.includes(kind))
}

function messageText(data) {
  const blocks = Array.isArray(data?.content) ? data.content : []
  return blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

/**
 * 解析真实用户消息中显式写出的 loop-escape exempt 指令，只保留配置允许的类型。
 * 出现 clear 时返回空数组（清除全部豁免）；结果按类型去重。
 */
export function parseExemptKinds(text, config) {
  if (typeof text !== 'string' || text === '') return []
  const re = /loop-escape\s+exempt\s+(clear|research|readonly|debug)(?![a-z0-9_-])/gi
  const kinds = []
  let sawClear = false
  let match
  while ((match = re.exec(text)) !== null) {
    const value = match[1].toLowerCase()
    if (value === 'clear') sawClear = true
    else kinds.push(value)
  }
  if (sawClear) return []
  const allowed = Array.isArray(config.exemptKinds) ? config.exemptKinds : []
  return [...new Set(kinds.filter(kind => allowed.includes(kind)))]
}

/** 重置一轮的计数、检查点进度、承诺与暂停相关字段；totalSteps 与多次轮次累计的观察统计保留。 */
function resetCycle(state, config, { turnKind, turnId, exempt } = {}) {
  return {
    ...state,
    turnId: turnId ?? state.turnId,
    turnKind: turnKind ?? state.turnKind,
    stepsSinceProgress: 0,
    nextCheckpointAt: config.firstCheckpointSteps + 1,
    checkpointCount: 0,
    pendingCheckpoint: false,
    inCheckpointStep: false,
    checkpointStep: null,
    stallStreak: 0,
    barrenStreak: 0,
    commitment: null,
    goalPaused: false,
    resumedFromPause: false,
    paused: null,
    pendingPause: null,
    questionId: null,
    lastReport: null,
    seenHashes: {},
    periodRefs: [],
    boardUpdateSeen: false,
    boardChangedTaskIds: [],
    lastBoardAudit: null,
    exempt: exempt === undefined ? state.exempt : exempt,
  }
}

/** 恢复入口：在 resetCycle 基础上标记 recovered 并计入 recoveries；若仍处于步内则本步计 1 步。 */
function recoverFromPause(state, config, { turnKind, turnId } = {}) {
  const next = resetCycle(state, config, { turnKind, turnId })
  next.resumedFromPause = true
  if (state.inStep) next.stepsSinceProgress = 1
  next.observations = { ...state.observations, recoveries: (state.observations.recoveries ?? 0) + 1 }
  return next
}

/**
 * 处理 user/message：真实用户轮重置周期并按消息内显式指令设置豁免；
 * loop-escape 来源仅用于清除压缩提醒，goal 来源仅切换轮类型。
 * 回放时忽略问答回复，且不继承历史豁免或压缩提醒。
 */
function onUserMessage(state, event, config, env) {
  const data = event.data ?? {}
  const source = data.source ?? {}
  if (env.replaying) {
    // 回放时一律不继承压缩提醒；问答回复直接忽略，其余来源在清除提醒后继续按正常分支处理
    // （真实用户轮仍重置周期，goal 仍切换轮类型），避免依赖胶水层回放后的兜底清除。
    const cleared = state.postCompactionReminder ? { ...state, postCompactionReminder: false } : state
    if (source.kind === 'user-question-reply' || source.kind === 'compact-checkpoint' || source.kind === 'loop-escape') return cleared
    state = cleared
  }
  if (source.kind === 'loop-escape') {
    if (source.summary === COMPACTION_NOTICE_SUMMARY && state.postCompactionReminder) {
      return { ...state, postCompactionReminder: false }
    }
    return state
  }
  if (source.kind === 'compact-checkpoint') {
    // 仅替换型压缩写入 compact-checkpoint；compaction/prune 不替换摘要。
    if (event.surfaceOp !== undefined && event.surfaceOp?.op !== 'replace') return state
    return state.postCompactionReminder ? state : { ...state, postCompactionReminder: true }
  }
  if (source.kind === 'user') {
    const wasPaused = Boolean(state.paused || state.pendingPause || state.goalPaused)
    // 重启/插件重载回放旧日志时不继承历史豁免；只有实时到达的真实用户消息能设置。
    const exempt = env.replaying ? [] : parseExemptKinds(messageText(data), config)
    const next = resetCycle(state, config, {
      turnKind: 'user',
      turnId: data.id ?? ('user@' + String(event.seq ?? '')),
      exempt,
    })
    if (wasPaused) next.resumedFromPause = true
    if (state.inStep) {
      // user/message 在该步 step/start 之后才作为 admission 落日志：本步仍计 1 步。
      next.stepsSinceProgress = 1
    }
    next.observations = { ...state.observations, userTurns: (state.observations.userTurns ?? 0) + 1 }
    return next
  }
  if (source.kind === 'goal') {
    return state.turnKind === 'goal' ? state : { ...state, turnKind: 'goal' }
  }
  if (source.kind === 'user-question-reply') {
    const qid = source.callId
    // 仅当回复关联当前暂停等待的 questionId 且确实处于暂停态时才恢复。
    if (qid && state.questionId === qid && (state.paused || state.pendingPause)) {
      return recoverFromPause(state, config, { turnKind: state.turnKind, turnId: state.turnId })
    }
    return state
  }
  return state
}

/**
 * 处理 goal/change：pause 置 goalPaused；resume 仅在 goal 为 active 且此前确已暂停时走恢复入口；
 * complete/block/clear 清除 goalPaused。
 */
function onGoalChange(state, event, config) {
  const data = event.data ?? {}
  if (data.operation === 'pause') {
    if ((data.goal === undefined || data.goal.phase === 'paused') && !state.goalPaused) {
      return { ...state, goalPaused: true }
    }
    return state
  }
  if (data.operation === 'resume') {
    if (!data.goal || data.goal.phase !== 'active') return state
    const wasPaused = Boolean(state.paused || state.pendingPause || state.goalPaused)
    if (!wasPaused) return state
    const next = recoverFromPause(state, config, { turnKind: state.turnKind, turnId: state.turnId })
    next.goalPaused = false
    return next
  }
  if (data.operation === 'complete' || data.operation === 'block' || data.operation === 'clear') {
    return state.goalPaused ? { ...state, goalPaused: false } : state
  }
  return state
}

/**
 * 处理 step/start：增加步数并重置本步记录。若上一步已置 pendingCheckpoint，
 * 豁免或已处于暂停态时跳过检查点；observe 只记 wouldCheckpointLog 并顺延；
 * 其余模式进入检查点步骤（inCheckpointStep、checkpointCount 递增）。
 */
function onStepStart(state, event, config) {
  const data = event.data ?? {}
  const turn = data.turn
  const step = data.step
  const next = {
    ...state,
    inStep: true,
    currentTurn: turn,
    currentStep: step,
    stepRecords: emptyStepRecords(),
    stepsSinceProgress: state.stepsSinceProgress + 1,
    totalSteps: state.totalSteps + 1,
    resumedFromPause: false,
    observations: { ...state.observations, totalSteps: (state.observations.totalSteps ?? 0) + 1 },
  }
  if (state.pendingCheckpoint) {
    next.pendingCheckpoint = false
    if (isExempt(state, config) || state.paused || state.pendingPause || state.goalPaused) {
      // 豁免或已暂停：本步不进入检查点。
    } else if (config.mode === 'observe') {
      next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
      const number = (state.observations.observeCheckpoints ?? 0) + 1
      next.observations = { ...next.observations, observeCheckpoints: number }
      next.wouldCheckpointLog = [
        ...state.wouldCheckpointLog.slice(-(MAX_LOG - 1)),
        { turn, step, checkpointNumber: number, stepsSinceProgress: next.stepsSinceProgress, observeOnly: true },
      ]
    } else {
      next.inCheckpointStep = true
      next.checkpointStep = { turn, step }
      next.checkpointCount = state.checkpointCount + 1
      next.observations = { ...next.observations, checkpointsEntered: (state.observations.checkpointsEntered ?? 0) + 1 }
      next.wouldCheckpointLog = [
        ...state.wouldCheckpointLog.slice(-(MAX_LOG - 1)),
        { turn, step, checkpointNumber: next.checkpointCount, stepsSinceProgress: next.stepsSinceProgress },
      ]
    }
  }
  return next
}

function addUnique(list, value, cap) {
  if (value === undefined || value === null || value === '') return list
  if (list.includes(value)) return list
  return [...list, value].slice(-cap)
}

/**
 * 处理 tool/call 与 tool/ptc-dispatch-start：只记录属于当前步、callId 非空且未重复的调用。
 * 报告调用与参数单独保存供检查点复核；PTC 嵌套调用由 reduce 将 subCallId 映射为 callId 后复用。
 */
function onToolCall(state, event) {
  if (!state.inStep) return state
  const data = event.data ?? {}
  const callId = data.callId
  if (typeof callId !== 'string' || callId === '') return state
  if (data.turn !== undefined && data.turn !== state.currentTurn) return state
  if (data.step !== undefined && data.step !== state.currentStep) return state
  const rec = state.stepRecords
  if (rec.toolCalls.includes(callId)) return state
  const isReport = data.name === REPORT_TOOL_NAME
  const stepRecords = {
    ...rec,
    toolCalls: [...rec.toolCalls, callId],
    reportCalls: isReport ? [...rec.reportCalls, callId] : rec.reportCalls,
    reportCallArgs: isReport ? { ...rec.reportCallArgs, [callId]: data.arguments } : rec.reportCallArgs,
    askCalls: data.name === 'ask_user_question' ? [...rec.askCalls, callId] : rec.askCalls,
  }
  return {
    ...state,
    stepRecords,
    periodRefs: isReport ? state.periodRefs : addUnique(state.periodRefs, callId, MAX_PERIOD_REFS),
    observations: { ...state.observations, toolCalls: (state.observations.toolCalls ?? 0) + 1 },
  }
}

/**
 * 处理 tool/result：先检查是否是当前暂停 questionId 的非错误结果并恢复；
 * 在步内时记录调用状态，并把非报告工具的结果 ID 加入本周期可引用池。
 */
function onToolResult(state, event, config) {
  const message0 = event.data?.message ?? {}
  const callId0 = message0.toolCallId
  // 暂停后的问答工具回复（tool/result 的 toolCallId 与 questionId 匹配）也应恢复并重新计步，
  // 不只依赖 user-question-reply 的 user/message 入口。
  if (typeof callId0 === 'string' && state.questionId === callId0
    && (state.paused || state.pendingPause) && message0.isError !== true) {
    return recoverFromPause(state, config, { turnKind: state.turnKind, turnId: state.turnId })
  }
  if (!state.inStep) return state
  const message = message0
  const callId = callId0
  if (typeof callId !== 'string' || callId === '') return state
  let periodRefs = state.periodRefs
  const rec = state.stepRecords
  // 报告工具自身的 tool/result ID 不算本周期独立证据，不加入可引用池。
  if (typeof message.id === 'string' && !rec.reportCalls.includes(callId)) periodRefs = addUnique(periodRefs, message.id, MAX_PERIOD_REFS)
  const stepRecords = {
    ...rec,
    callStatus: { ...rec.callStatus, [callId]: message.isError === true ? 'error' : 'ok' },
  }
  return { ...state, periodRefs, stepRecords }
}

/**
 * PTC 嵌套调用完成事件（tool/ptc-dispatch）：把 isError 映射为调用状态，
 * 使 run_code 内调用 loop_escape_report 的报告能被检查点结算识别。
 */
function onPtcDispatch(state, event, config) {
  const data = event.data ?? {}
  const callId = data.subCallId
  if (typeof callId !== 'string' || callId === '') return state
  const message = { toolCallId: callId, isError: data.isError === true }
  if (state.questionId === callId && (state.paused || state.pendingPause) && data.isError !== true) {
    return recoverFromPause(state, config, { turnKind: state.turnKind, turnId: state.turnId })
  }
  if (!state.inStep) return state
  const rec = state.stepRecords
  return {
    ...state,
    stepRecords: {
      ...rec,
      callStatus: { ...rec.callStatus, [callId]: message.isError ? 'error' : 'ok' },
    },
  }
}

const REASON_TEXT = {
  'max-steps': '达到本轮步数硬上限（maxStepsPerTurn）',
  'max-checkpoints': '达到本轮检查点次数硬上限（maxCheckpointsPerTurn）',
  'missing-report': '强制自检未完成：检查点步骤缺少合规的 loop_escape_report',
  'missed-commitment': '上次 commit_write 承诺的交付目标到期仍未出现有效交付',
  'barren': '连续无有效交付的合规检查点达到 maxBarrenCheckpoints',
  'no-progress': '连续 no_progress 自检达到 noProgressPauseAfter',
  'stalled': '模型报告已卡住（stalled）',
  'need-user': '模型报告需要用户决定（need_user）',
  'missing-board-update': '检查点周期内未更新交付物看板（无实质更新记录）',
}

function resolveAbs(cwd, value) {
  if (typeof value !== 'string' || value === '') return null
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value)
}

/**
 * 诊断证据引用 ref 是否可用：
 * - 本周期已出现的调用 ID/结果 ID（periodRefs）直接命中；
 * - 否则视为相对 cwd 或各 deliverableRoots 的文件路径：必须落在 cwd 内（配置了交付根时
 *   还须落在某个交付根内），且 inspectFile 判定为普通文件（kind 为 file 或 large；后者
 *   仅因超过 maxHashFileBytes 未计算哈希，文件仍然存在）；
 * - 不展开 '~' 家目录前缀；工具名/方法名不是本周期调用 ID，按普通路径检查会失败。
 * 失败时返回 { ok:false, reason }，reason 取值：empty | tilde | not-found |
 * outside-workspace | outside-deliverable-root | not-a-file | missing | inspect-error。
 * 证据存在性只约束路径边界与文件类型，不应用 ignoredRoots、内置排除目录或决策记录文件名；
 * 这些排除只约束交付进展结算与 commit_write 目标。
 */
export function evidenceRefCheck(ref, state, cwd, config, env) {
  if (typeof ref !== 'string' || ref.trim() === '') return { ok: false, reason: 'empty' }
  const value = ref.trim()
  if (Array.isArray(state?.periodRefs) && state.periodRefs.includes(value)) return { ok: true }
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return { ok: false, reason: 'tilde' }
  if (!env || typeof env.inspectFile !== 'function') return { ok: false, reason: 'not-found' }
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  const roots = resolveRoots(config?.deliverableRoots, base)
  const candidates = []
  if (path.isAbsolute(value)) candidates.push(path.normalize(value))
  else {
    candidates.push(path.resolve(base, value))
    for (const root of roots) candidates.push(path.resolve(root, value))
  }
  let failure = null
  const fail = reason => { failure ??= { ok: false, reason } }
  for (const abs of candidates) {
    // 拒绝 cwd 之外的路径；配置了交付根时必须位于某个交付根内。
    // 用路径段边界判断越界，避免把 cwd 内以 '..' 开头的合法文件名（如 '..foo.txt'）误判为父目录。
    const rel = path.relative(base, abs)
    if (rel === '') { fail('not-a-file'); continue }
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) { fail('outside-workspace'); continue }
    if (roots.length > 0 && !roots.some(root => {
      const r = path.relative(root, abs)
      return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)
    })) {
      fail(roots.some(root => path.resolve(root) === abs) ? 'not-a-file' : 'outside-deliverable-root')
      continue
    }
    const info = env.inspectFile(abs, config)
    if (info?.kind === 'file' || info?.kind === 'large') return { ok: true }
    if (info?.kind === 'not-file') fail('not-a-file')
    else if (info?.kind === 'error') failure ??= { ok: false, reason: 'inspect-error', message: typeof info.message === 'string' ? info.message : '' }
    else fail('missing')
  }
  return failure ?? { ok: false, reason: 'not-found' }
}

/** 判断证据引用 ref 是否可用（evidenceRefCheck 的布尔封装，保持既有调用方兼容）。 */
export function evidenceRefExists(ref, state, cwd, config, env) {
  return evidenceRefCheck(ref, state, cwd, config, env).ok
}

/** 内部事件 ls/* 的归约：pre-claim 清周期；write-intent 仅记录；暂停结果更新 paused/pendingPause 与 lastPauseDecision。 */
function onInternal(state, event, config) {
  const data = event.data ?? {}
  switch (event.type) {
    case INTERNAL.USER_PRECLAIM: {
      if (!data || data.kind !== 'user') return state
      return resetCycle(state, config, {
        turnKind: 'user',
        turnId: data.id ?? state.turnId,
        exempt: parseExemptKinds(data.text, config),
      })
    }
    case INTERNAL.WRITE_INTENT: {
      if (!state.inStep) return state
      if (data.turn !== undefined && data.turn !== state.currentTurn) return state
      if (data.step !== undefined && data.step !== state.currentStep) return state
      if (typeof data.callId !== 'string' || typeof data.path !== 'string') return state
      const rec = state.stepRecords
      if (rec.writeIntents.some(item => item.callId === data.callId && pathKey(item.path) === pathKey(data.path))) return state
      const intent = { callId: data.callId, path: data.path, tool: data.tool, baseline: data.baseline }
      return { ...state, stepRecords: { ...rec, writeIntents: [...rec.writeIntents, intent] } }
    }
    case INTERNAL.PAUSE_DONE: {
      const info = data.info ?? state.pendingPause ?? null
      return { ...state, pendingPause: null, paused: info, lastPauseDecision: info }
    }
    case INTERNAL.PAUSE_SKIPPED:
    case INTERNAL.PAUSE_FAILED: {
      const outcome = event.type === INTERNAL.PAUSE_SKIPPED ? 'skipped' : 'failed'
      const base = state.pendingPause ?? state.lastPauseDecision
      return {
        ...state,
        pendingPause: null,
        lastPauseDecision: base ? { ...base, outcome, detail: data.reason ?? data.code ?? base.detail } : { outcome, detail: data.reason ?? data.code },
      }
    }
    default:
      return state
  }
}

/**
 * 结算一个步骤：先结算可归属有效交付，再按硬上限与检查点规则判定暂停。
 *
 * 判定优先级（一旦已由 requestPause 定下首个原因，后续不再覆盖）：
 * 1) 硬上限（达到 maxStepsPerTurn，或检查点步达到 maxCheckpointsPerTurn）先于报告接受；
 * 2) 本步有可归属有效交付、已豁免或已处于暂停态时跳过检查点规则，并清除该步检查点；
 * 3) 检查点步按报告结果（barren/no-progress/missed-commitment/stalled/need-user 或 missing-report）判定；
 * 4) enforce 模式写 pendingPause（由宿主胶水在微任务中执行暂停），report/observe 只记录 wouldPauseLog。
 *
 * 有效交付以每路径已计入哈希集合判定回退（baseline 也计入），且只读内存中的步骤写入意图；
 * 有任一有效交付即清零 stepsSinceProgress/stallStreak/barrenStreak 并重置检查点安排。
 * env: { cwd, hasGoals, inspectFile(abs, config) }
 */
function onStepEnd(state, event, config, env) {
  if (!state.inStep) return state
  const data = event.data ?? {}
  if (data.turn !== undefined && data.turn !== state.currentTurn) return state
  if (data.step !== undefined && data.step !== state.currentStep) return state
  const cwd = env.cwd || process.cwd()
  const step = data.step
  const turn = data.turn
  const exempt = isExempt(state, config)
  // goal 轮仅提醒时只把 enforce 降为 report（observe 保持 observe）。
  const goalReminderOnly = state.turnKind === 'goal' && (config.pauseGoalRounds === false || env.hasGoals === false)
  const effectiveMode = goalReminderOnly && config.mode === 'enforce' ? 'report' : config.mode
  const roots = resolveRoots(config.deliverableRoots, cwd)
  const seenHashes = { ...state.seenHashes }
  const progressLog = [...state.progressLog]
  const stepDeliveries = []
  const nonSettled = []
  // delivered 在写入循环之前声明，循环内仅对通过全部检查的有效交付追加
  const delivered = { ...(state.delivered ?? {}) }
  let boardSettlement = null
  let sawEffectiveDelivery = false
  let hitCommitment = false
  let observations = { ...state.observations }
  let lastReport = state.lastReport
  const records = state.stepRecords

  for (const item of records.writeIntents) {
    const abs = resolveAbs(cwd, item.path)
    const callOk = records.callStatus[item.callId] === 'ok'
    const baseline = item.baseline
    let reason = null
    if (!abs) reason = 'invalid-path'
    else if (!callOk) reason = 'write-failed'
    else if (roots.length === 0) reason = 'not-configured'
    else if (!roots.some(root => isWithin(root, abs) && pathKey(root) !== pathKey(abs))) reason = 'outside-roots'
    else if (isIgnoredPath(abs, { cwd, ignoredRoots: config.ignoredRoots, builtin: true })) reason = 'ignored'
    else if (!baseline || (baseline.kind !== 'file' && baseline.kind !== 'missing')) reason = baseline?.kind === 'large' ? 'too-large' : 'no-baseline'
    if (reason !== null) {
      nonSettled.push({ path: item.path, reason, callId: item.callId })
      continue
    }
    const after = env.inspectFile ? env.inspectFile(abs, config) : null
    if (!after || after.kind === 'large') {
      nonSettled.push({ path: item.path, reason: after?.kind === 'large' ? 'too-large' : 'unreadable-after' })
      continue
    }
    if (after.kind !== 'file') {
      nonSettled.push({ path: item.path, reason: after.kind === 'missing' ? 'no-change' : 'not-file' })
      continue
    }
    // 与写入前基线比较：同哈希、新建空文件或回退到本路径已计入哈希均不算有效交付。
    if (baseline.kind === 'file' && baseline.hash === after.hash) {
      nonSettled.push({ path: item.path, reason: 'whitespace-or-unchanged' })
      continue
    }
    if (baseline.kind === 'missing' && after.hash === EMPTY_HASH) {
      nonSettled.push({ path: item.path, reason: 'empty-or-whitespace-only' })
      continue
    }
    const fileKey = pathKey(abs)
    const pathSeen = new Set(seenHashes[fileKey] ?? [])
    if (baseline.kind === 'file') pathSeen.add(baseline.hash)
    if (pathSeen.has(after.hash)) {
      nonSettled.push({ path: item.path, reason: 'seen-hash-rollback' })
      continue
    }
    pathSeen.add(after.hash)
    seenHashes[fileKey] = [...pathSeen].slice(-MAX_SEEN_PER_PATH)
    // 仅在确认是有效交付后记入 delivered（回退到 baseline/已见哈希的 continue 分支不会到达这里）
    const prevDelivered = delivered[fileKey] ?? []
    if (!prevDelivered.includes(after.hash)) delivered[fileKey] = [...prevDelivered, after.hash].slice(-MAX_SEEN_PER_PATH)
    stepDeliveries.push({ path: item.path, abs, hash: after.hash })
    progressLog.push({ turn, step, path: item.path, hash: after.hash.slice(0, 12) })
    sawEffectiveDelivery = true
  }

  let next = {
    ...state,
    inStep: false,
    seenHashes,
    progressLog: progressLog.slice(-MAX_LOG),
    delivered,
  }

  if (sawEffectiveDelivery) {
    observations = { ...observations, effectiveDeliveries: (observations.effectiveDeliveries ?? 0) + 1 }
    next.stepsSinceProgress = 0
    next.nextCheckpointAt = config.firstCheckpointSteps + 1
    next.stallStreak = 0
    next.barrenStreak = 0
    next.pendingCheckpoint = false
    // 有效交付开启新的检查点周期：上一周期遗留的更新标记与已变更卡片 id 一并清空
    next.boardUpdateSeen = false
    next.boardChangedTaskIds = []
    // 仅当本步有效交付命中承诺目标（文件本身或其目录后代）才兑现承诺。
    if (state.commitment && stepDeliveries.some(d => matchesCommitment(state.commitment.targetPath, d.abs))) {
      hitCommitment = true
      next.commitment = null
    }
    if (lastReport && lastReport.outcome === 'commit_write' && lastReport.commitmentTargetPath
      && stepDeliveries.some(d => matchesCommitment(lastReport.commitmentTargetPath, d.abs))) {
      lastReport = { ...lastReport, fulfilledByDelivery: true }
      next.lastReport = lastReport
    }
  }

  const wasCheckpoint = Boolean(state.inCheckpointStep)
  const alreadyStopped = Boolean(state.paused || state.pendingPause || state.goalPaused)
  let pauseReason = null
  let pauseDetail = null
  let checkpointReport = null
  let checkpointInvalid = false

  const requestPause = (reason, detail) => {
    if (!pauseReason) { pauseReason = reason; pauseDetail = detail }
  }

  const stillRunning = !exempt && !alreadyStopped && !sawEffectiveDelivery

  // 1) 硬上限先于接受该步报告：已达上限时后续报告不能阻止暂停。
  if (stillRunning) {
    if (next.stepsSinceProgress >= config.maxStepsPerTurn) {
      requestPause('max-steps', `stepsSinceProgress=${next.stepsSinceProgress} >= ${config.maxStepsPerTurn}`)
    } else if (wasCheckpoint && state.checkpointCount >= config.maxCheckpointsPerTurn) {
      requestPause('max-checkpoints', `checkpointCount=${state.checkpointCount} >= ${config.maxCheckpointsPerTurn}`)
    }
  }

  // 2) 检查点结算（豁免/已暂停/本步有有效交付时跳过）。
  if (wasCheckpoint && stillRunning) {
    if (config.checkpointSource === 'timeline') {
      // 适配器：verifyBoard 固定调用 (abs, maxBytes)；glue 的 env.inspectFile 是 (abs, config)
      const inspectFile = env.inspectFile ? (abs, maxBytes) => env.inspectFile(abs, { maxHashFileBytes: maxBytes }) : undefined
      const audit = verifyBoard(activeTreeOf(next.board), {
        enabled: config.boardVerification !== false,
        cwd, deliverableRoots: config.deliverableRoots, ignoredRoots: config.ignoredRoots,
        maxHashFileBytes: config.maxHashFileBytes, delivered,
        // 回放期 delivered 为空但 board 是历史重建，不能让历史 done 卡产生 pendingPause
        recovered: env.replaying !== true && state.deliveredRecovered !== false,
        inspectFile,
      })
      const updated = next.boardUpdateSeen === true
      const changedTaskIds = [...(next.boardChangedTaskIds ?? [])]
      const decision = decideBoardCheckpoint(next, config, audit, updated)
      if (decision.barrenStreak !== undefined) next.barrenStreak = decision.barrenStreak
      if (decision.stallStreak !== undefined) next.stallStreak = decision.stallStreak
      next.boardUpdateSeen = false
      next.boardChangedTaskIds = []
      next.lastBoardAudit = audit
      boardSettlement = {
        updated, enabled: audit.enabled, declaredDone: audit.declaredDone, verifiedDone: audit.verifiedDone,
        unverifiedDone: audit.unverifiedDone, unverifiableDone: audit.unverifiableDone,
        backedActive: audit.backedActive, blocked: audit.blocked, paused: audit.paused, changedTaskIds,
      }
      if (decision.pauseReason) {
        requestPause(decision.pauseReason, decision.detail ?? '')
      } else {
        next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
      }
      observations = { ...observations, boardCheckpoints: (observations.boardCheckpoints ?? 0) + 1 }
    } else {
      // 现有报告结算代码原样保留
      const reportCalls = records.reportCalls ?? []
    // 任一报告调用失败（isError、参数缺失或无法解析）即使另有成功报告也整步判为不合规。
    for (const callId of reportCalls) {
      if (records.callStatus[callId] !== 'ok') checkpointInvalid = true
    }
    // 在 step/end 对本步报告重新做结构校验；成功 execute 的结果与参数缺一不可。
    const validatedReports = []
    for (const callId of reportCalls) {
      if (records.callStatus[callId] !== 'ok') continue
      const raw = records.reportCallArgs?.[callId]
      let args = null
      if (typeof raw === 'string') { try { args = JSON.parse(raw) } catch { args = null } }
      else if (raw && typeof raw === 'object') args = raw
      if (args === null) { checkpointInvalid = true; continue }
      const vctx = {
        cwd, deliverableRoots: config.deliverableRoots, ignoredRoots: config.ignoredRoots,
        evidenceRefExists: (ref) => evidenceRefExists(ref, state, cwd, config, env),
        evidenceRefCheck: (ref) => evidenceRefCheck(ref, state, cwd, config, env),
      }
      const checked = validateReport(args, vctx)
      if (checked.ok) validatedReports.push({ callId, report: checked.report })
      else checkpointInvalid = true
    }
    const okReports = validatedReports.filter(r => records.callStatus[r.callId] === 'ok')
    // 同一检查点任一次报告调用失败或校验不合规即视为不合规，不接受其它成功调用兜底。
    checkpointReport = !checkpointInvalid && okReports.length > 0 ? okReports[okReports.length - 1] : null
    if (checkpointInvalid) {
      observations = { ...observations, invalidReports: (observations.invalidReports ?? 0) + 1 }
    }
    if (checkpointReport) {
      const { report, callId } = checkpointReport
      observations = { ...observations, compliantReports: (observations.compliantReports ?? 0) + 1 }
      lastReport = {
        ...report, callId, turn, step, seq: event.seq,
        checkpoint: state.checkpointCount,
        ...(report.outcome === 'commit_write'
          ? { commitmentTargetPath: path.normalize(path.isAbsolute(report.nextAction.targetPath) ? report.nextAction.targetPath : path.resolve(cwd, report.nextAction.targetPath)) }
          : {}),
      }
      if (!pauseReason) {
        switch (report.outcome) {
          case 'new_evidence': {
            next.barrenStreak = state.barrenStreak + 1
            next.stallStreak = 0
            next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
            if (next.barrenStreak >= config.maxBarrenCheckpoints) requestPause('barren', `barrenStreak=${next.barrenStreak} >= ${config.maxBarrenCheckpoints}`)
            break
          }
          case 'no_progress': {
            // 连续 no_progress 优先于 barren 判定：先达到 noProgressPauseAfter 报 no-progress。
            next.barrenStreak = state.barrenStreak + 1
            next.stallStreak = state.stallStreak + 1
            next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
            if (next.stallStreak >= config.noProgressPauseAfter) requestPause('no-progress', `stallStreak=${next.stallStreak} >= ${config.noProgressPauseAfter}`)
            else if (next.barrenStreak >= config.maxBarrenCheckpoints) requestPause('barren', `barrenStreak=${next.barrenStreak} >= ${config.maxBarrenCheckpoints}`)
            break
          }
          case 'commit_write': {
            // 仍需兑现已有承诺时不能再续期：pauseOnMissedCommitment 打开则暂停，否则不改写承诺。
            if (state.commitment && !hitCommitment) {
              if (config.pauseOnMissedCommitment) requestPause('missed-commitment', `未兑现承诺目标：${state.commitment.targetPath}`)
            } else {
              next.commitment = {
                targetPath: lastReport.commitmentTargetPath,
                displayPath: report.nextAction.targetPath,
                summary: report.nextAction.summary,
                atTurn: turn, atStep: next.stepsSinceProgress, seq: event.seq,
              }
            }
            next.stallStreak = 0
            next.barrenStreak = state.barrenStreak + 1
            next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
            if (!pauseReason && next.barrenStreak >= config.maxBarrenCheckpoints) requestPause('barren', `barrenStreak=${next.barrenStreak} >= ${config.maxBarrenCheckpoints}`)
            break
          }
          case 'stalled': {
            requestPause('stalled', report.nextAction.blocker ?? report.nextAction.summary)
            break
          }
          case 'need_user': {
            if (config.pauseOnNeedUser) {
              // 若本步还调用了 ask_user_question，用其 callId 关联后续问答答案；否则退回报告 callId。
              const askCalls = records.askCalls ?? []
              next.questionId = askCalls.length > 0 ? askCalls[askCalls.length - 1] : callId
              requestPause('need-user', report.nextAction.question ?? report.nextAction.summary)
            } else {
              next.stallStreak = 0
              next.barrenStreak = state.barrenStreak + 1
              next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
              if (next.barrenStreak >= config.maxBarrenCheckpoints) requestPause('barren', `barrenStreak=${next.barrenStreak} >= ${config.maxBarrenCheckpoints}`)
            }
            break
          }
          default: break
        }
      }
    } else {
      observations = { ...observations, missingReports: (observations.missingReports ?? 0) + 1 }
      if (!pauseReason) {
        if (config.pauseOnMissingReport) {
          requestPause('missing-report', checkpointInvalid
            ? '强制自检未完成：loop_escape_report 参数校验失败或执行出错'
            : '强制自检未完成：本检查点步骤未提交合规的 loop_escape_report')
        } else {
          next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
        }
      }
    }
    next.lastReport = lastReport
    }
  }

  // 3) 非检查点步骤结束时，若当前步数达到下一阈值，置 pendingCheckpoint；下一步 pre-step 注入。
  //    nextCheckpointAt 是下一次检查点的步编号：firstCheckpointSteps=20 表示第 20 步结束后置位，
  //    第 21 个模型步骤成为检查点；每个检查点步骤结束时按 当前步数 + repeatIntervalSteps 安排下次。
  if (wasCheckpoint) {
  } else if (stillRunning && !pauseReason && !next.pendingCheckpoint && next.stepsSinceProgress + 1 >= next.nextCheckpointAt) {
    next.pendingCheckpoint = true
  }

  // 4) 暂停决定：enforce 记 pendingPause（宿主微任务执行），其余模式只记录本应暂停（wouldPauseLog）并顺延检查点。
  if (pauseReason) {
    const info = {
      reason: pauseReason,
      detail: pauseDetail ?? '',
      text: REASON_TEXT[pauseReason] ?? pauseReason,
      turn, step, seq: event.seq,
      stepsSinceProgress: next.stepsSinceProgress,
      checkpointCount: state.checkpointCount,
      stallStreak: next.stallStreak,
      barrenStreak: next.barrenStreak,
      mode: effectiveMode,
      goalReminderOnly,
      commitment: next.commitment ?? null,
      lastReport: lastReport ?? null,
      question: lastReport?.nextAction?.question ?? null,
      questionId: next.questionId ?? null,
      goalTurn: state.turnKind === 'goal',
    }
    // enforce 写 pendingPause 交给宿主微任务执行；其它模式仅记 wouldPauseLog 并顺延下次检查点。
    if (effectiveMode === 'enforce') {
      next.pendingPause = info
    } else {
      const dup = next.wouldPauseLog.some(item => item.reason === pauseReason && item.turn === turn && item.step === step)
      if (!dup) {
        next.wouldPauseLog = [...next.wouldPauseLog.slice(-(MAX_LOG - 1)), { ...info, wouldPause: true }]
        observations = { ...observations, wouldPauseCount: (observations.wouldPauseCount ?? 0) + 1 }
      }
      // report/仅提醒不暂停：下一次复查再报告，避免每个步骤重复刷屏。
      next.nextCheckpointAt = next.stepsSinceProgress + config.repeatIntervalSteps
      next.pendingCheckpoint = false
    }
    next.lastPauseDecision = info
  }

  next.inCheckpointStep = false
  next.checkpointStep = null
  next.stepRecords = emptyStepRecords()
  if (wasCheckpoint) next.periodRefs = []
  next.observations = observations
  // lastSettlement 只供日志/diagnostics 使用，不参与后续判定。
  next.lastSettlement = {
    turn, step, checkpoint: wasCheckpoint,
    deliveries: stepDeliveries, nonSettled,
    reportOutcome: checkpointReport?.report?.outcome ?? null,
    reportPresent: checkpointReport !== null,
    pauseReason, wouldPause: effectiveMode !== 'enforce' && Boolean(pauseReason),
    effectiveMode, stepsSinceProgress: next.stepsSinceProgress,
    nextCheckpointAt: next.nextCheckpointAt, stallStreak: next.stallStreak, barrenStreak: next.barrenStreak,
    observations: next.observations, seq: event.seq,
  }
  if (boardSettlement) next.lastSettlement = { ...next.lastSettlement, board: boardSettlement }
  return next
}

/**
 * 处理 turn/end：带暂停 hook 前缀的取消原因说明本轮确实被暂停取消。
 * 若已有 pendingPause，则以真实 turn/end 完成持久暂停（viaTurnEnd）；
 * 回放时若尚无暂停标记，则仅从日志中的 hook 原因重建 paused（recovered），不重放旧步骤写基线。
 */
function onTurnEnd(state, event) {
  const data = event.data ?? {}
  if (state.currentTurn !== null && data.turn !== state.currentTurn) return state
  const reason = data.reason
  const hook = reason?.kind === 'aborted' && reason.reason?.kind === 'hook' ? reason.reason.reason : null
  if (typeof hook === 'string' && hook.startsWith(PAUSE_HOOK_PREFIX)) {
    if (state.pendingPause) {
      // 取消已落日志：决定前已进入 pendingPause，以真实 turn/end 完成持久暂停。
      return { ...state, inStep: false, currentStep: null, pendingPause: null, paused: { ...state.pendingPause, appliedAtSeq: event.seq, viaTurnEnd: true } }
    }
    if (!state.paused && !state.goalPaused) {
      // 重启/回放：仅从日志中的 hook 取消原因重建可见暂停状态。
      return { ...state, inStep: false, currentStep: null, paused: { reason: 'recovered', text: hook.slice(PAUSE_HOOK_PREFIX.length), detail: '', seq: event.seq, persisted: true } }
    }
  }
  return { ...state, inStep: false, currentStep: null }
}

export { REPORT_TOOL_NAME }

/**
 * 纯函数 reducer：根据事件返回新状态；不关心的事件返回同一引用。
 * ls/* 内部事件直接路由到 onInternal；tool/ptc-dispatch-start 把 subCallId 映射为 callId 后
 * 复用普通 tool/call 记录逻辑；报告参数与结果在 step/end 统一复核。
 * env: { cwd, hasGoals, replaying, inspectFile(abs, config) }
 */
export function reduce(state, event, config, env = {}) {
  if (!event || typeof event !== 'object') return state
  const type = event.type
  if (typeof type === 'string' && type.startsWith('ls/')) return onInternal(state, event, config)
  if (typeof type === 'string' && type.startsWith('plugin:timeline/')) {
    // 看板镜像：旁听 Timeline 落盘记录，不依赖 timeline 服务
    const data = event.data
    const prevBoard = state.board ?? emptyBoard()
    const nextBoard = foldBoard(type, data, prevBoard, event.seq, config.boardMaxTargetsPerTask ?? 8)
    if (Object.is(nextBoard, prevBoard)) return state
    // 只有 timeline 模式累计更新标记与已变更卡片：report 模式折叠镜像但不计，避免热切来源后把旧写入误判为本周期已更新
    const substantive = config.checkpointSource === 'timeline'
      && type === 'plugin:timeline/tree' && data != null && data.receipt != null
    if (!substantive) return { ...state, board: nextBoard }
    let changedIds = state.boardChangedTaskIds ?? []
    if (data.tree && typeof data.tree.id === 'string') {
      const diff = diffBoardTasks(prevBoard.trees[data.tree.id], nextBoard.trees[data.tree.id])
      changedIds = [...new Set([...changedIds, ...diff])]
    }
    return { ...state, board: nextBoard, boardUpdateSeen: true, boardChangedTaskIds: changedIds }
  }
  switch (type) {
    case 'user/message': return onUserMessage(state, event, config, env)
    case 'goal/change': return onGoalChange(state, event, config)
    case 'step/start': return onStepStart(state, event, config)
    case 'tool/call': return onToolCall(state, event)
    case 'tool/ptc-dispatch-start': return onToolCall(state, { ...event, data: { ...(event.data ?? {}), callId: event.data?.subCallId } })
    case 'tool/ptc-dispatch': return onPtcDispatch(state, event, config)
    case 'tool/result': return onToolResult(state, event, config)
    case 'step/end': return onStepEnd(state, event, config, env)
    case 'turn/end': return onTurnEnd(state, event)
    default: return state
  }
}

/** 从会话日志（加插件内部事件）顺序归约重建状态。 */
export function replay(events, config, env = {}) {
  let state = createInitialState(config)
  for (const event of events ?? []) {
    if (event) state = reduce(state, event, config, env)
  }
  return state
}

/** 派生给日志/用户查看的摘要。 */
export function describeState(state) {
  return {
    stepsSinceProgress: state.stepsSinceProgress,
    nextCheckpointAt: state.nextCheckpointAt,
    pendingCheckpoint: state.pendingCheckpoint,
    inCheckpointStep: state.inCheckpointStep,
    checkpointCount: state.checkpointCount,
    stallStreak: state.stallStreak,
    barrenStreak: state.barrenStreak,
    commitment: state.commitment,
    board: (() => { const t = activeTreeOf(state.board); return t ? { tree: t.id, tasks: Object.keys(t.tasks).length, updatedSeq: t.updatedSeq } : null })(),
    summaryForUser: summaryForUser(state),
  }
}

/** 供上下文/日志显示的简短状态；不输出内部推理。 */
export function summaryForUser(state) {
  const parts = [`已连续 ${state.stepsSinceProgress} 步无有效交付`]
  if (state.pendingCheckpoint) parts.push('下一步为检查点')
  if (state.inCheckpointStep) parts.push(`当前为第 ${state.checkpointCount} 个检查点`)
  if (state.commitment) parts.push(`待兑现承诺：${state.commitment.displayPath ?? state.commitment.targetPath}`)
  if (state.paused || state.pendingPause) {
    const k = state.paused ?? state.pendingPause
    parts.push(`暂停原因：${k.text}${k.question ? `；问题：${k.question}` : ''}`)
  }
  if (state.goalPaused) parts.push('goal 自动续轮已暂停')
  if (state.exempt.length) parts.push(`用户豁免：${state.exempt.join(',')}`)
  return parts.join('；')
}

/**
 * 由看板核验结果决定检查点结果（不修改入参）。优先级见 §3.4 表。
 * state: { barrenStreak, stallStreak, stepsSinceProgress, checkpointCount, boardChangedTaskIds }
 * audit: verifyBoard 的返回值；updated: 本周期是否有实质更新记录
 * 返回 { pauseReason: string|null, detail?: string, barrenStreak?: number, stallStreak?: number }
 */
export function decideBoardCheckpoint(state, config, audit, updated) {
  if (state.stepsSinceProgress >= config.maxStepsPerTurn) return { pauseReason: 'max-steps', detail: `stepsSinceProgress=${state.stepsSinceProgress} >= ${config.maxStepsPerTurn}` }
  if (state.checkpointCount >= config.maxCheckpointsPerTurn) return { pauseReason: 'max-checkpoints', detail: `checkpointCount=${state.checkpointCount} >= ${config.maxCheckpointsPerTurn}` }
  // 与报告的 barren 分支同口径：累计一次无交付检查点；达到上限即判 barren（detail 保留触发原因），否则顺延。
  // 三个开关关闭时的降级路径与自然 barren 共用此函数，避免开关关闭后永不因连续 barren 暂停。
  const barrenOutcome = (detail) => {
    const barrenStreak = state.barrenStreak + 1
    if (barrenStreak >= config.maxBarrenCheckpoints) {
      return {
        pauseReason: 'barren',
        detail: `barrenStreak=${barrenStreak} >= ${config.maxBarrenCheckpoints}${detail ? `；${detail}` : ''}`,
        barrenStreak, stallStreak: 0,
      }
    }
    return { pauseReason: null, barrenStreak, stallStreak: 0, ...(detail ? { detail } : {}) }
  }
  if (audit.enabled && audit.unverifiedDone.length > 0) {
    const first = audit.unverifiedDone[0]
    const detail = `未兑现：${first.title}（${first.target}，${first.reason}）`
    if (config.pauseOnMissedCommitment !== false) return { pauseReason: 'missed-commitment', detail }
    return barrenOutcome(detail)
  }
  // paused/blocked 只采信本周期实质更新实际改动过的卡片，避免旧阻塞卡在别处更新后被重新触发
  const changed = new Set(state.boardChangedTaskIds ?? [])
  const paused = audit.paused.find(p => changed.has(p.id))
  if (paused) return { pauseReason: 'stalled', detail: paused.note || paused.title }
  const blocked = audit.blocked.find(b => changed.has(b.id))
  if (blocked) {
    const detail = blocked.note || blocked.title
    if (config.pauseOnNeedUser !== false) return { pauseReason: 'need-user', detail }
    return barrenOutcome(detail)
  }
  if (!updated) {
    if (config.pauseOnMissingReport !== false) return { pauseReason: 'missing-board-update', detail: '本检查点周期内没有 receipt 非空的 timeline_tasks 更新' }
    return barrenOutcome('本检查点周期内没有 receipt 非空的 timeline_tasks 更新')
  }
  return barrenOutcome()
}
