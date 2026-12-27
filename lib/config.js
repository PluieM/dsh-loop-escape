/**
 * 插件配置：默认值、容错规整与配置审计（不依赖宿主包，便于单测）。
 */

/** 规范模式名：observe=只观测，report=收报告不暂停，enforce=不合规时暂停。 */
export const MODES = ['observe', 'report', 'enforce']
/** 旧模式名兼容映射：旧配置仍可用，但规整为规范名。 */
export const LEGACY_MODE_ALIASES = Object.freeze({ shadow: 'observe', audit: 'report', active: 'enforce' })
export const EXEMPT_KINDS = ['research', 'readonly', 'debug']
export const LANGUAGES = ['auto', 'zh', 'en']
export const CHECKPOINT_SOURCES = ['report', 'timeline']

export const DEFAULT_IGNORED_ROOTS = [
  '_sandbox', 'node_modules', 'target', '.git', 'dist', 'build', '__pycache__',
  '.venv', 'coverage', '.pytest_cache', '*.tsbuildinfo', '*.lock',
]

export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'report',
  firstCheckpointSteps: 20,
  repeatIntervalSteps: 10,
  maxStepsPerTurn: 120,
  maxCheckpointsPerTurn: 8,
  maxBarrenCheckpoints: 4,
  noProgressPauseAfter: 2,
  pauseOnMissedCommitment: true,
  pauseOnMissingReport: true,
  pauseOnNeedUser: true,
  pauseGoalRounds: true,
  exemptKinds: ['research', 'readonly', 'debug'],
  deliverableRoots: [],
  ignoredRoots: [...DEFAULT_IGNORED_ROOTS],
  maxHashFileBytes: 1048576,
  prompt: { rules: true, rulesText: null, postCompactionReminder: true },
  checkpointSource: 'report',
  boardVerification: true,
  boardMaxTargetsPerTask: 8,
  ui: { language: 'auto' },
  telemetry: false,
})

/** cosmokit 的 volatile 引用写入协议符号；按协议识别跨 ESM/CJS 副本的引用。 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 是否为由 schemastery .volatile() 生成的实时配置引用。 */
function isVolatileRef(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' && VOLATILE_WRITE in value
}

/**
 * 递归解包 volatile 配置引用并返回普通值：Loader 原地热更新时，插件收到的配置字段
 * 是稳定的引用对象，规整前须读取其当前快照；普通对象与数组逐层复制，避免共享可变引用。
 * @param {unknown} raw 原始配置字段或配置根对象。
 * @returns {unknown} 解包后的普通值。
 */
export function unwrapConfig(raw) {
  const seen = new Set()
  let value = raw
  while (isVolatileRef(value)) {
    if (seen.has(value)) return undefined
    seen.add(value)
    value = value.get()
  }
  if (Array.isArray(value)) return value.map(unwrapConfig)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      // 用 defineProperty 赋值，避免 "__proto__" 等键名触发原型 setter。
      Object.defineProperty(out, key, { value: unwrapConfig(child), enumerable: true, writable: true, configurable: true })
    }
    return out
  }
  return value
}

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return value.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
}

/** 将配置值解析为规范模式名；旧名做兼容映射，未知值返回 null。 */
export function resolveMode(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (MODES.includes(raw)) return raw
  return Object.hasOwn(LEGACY_MODE_ALIASES, raw) ? LEGACY_MODE_ALIASES[raw] : null
}

/**
 * 将原始配置规整为完整可用的配置对象；非法值回退默认值，未识别的多余字段不复制到结果。
 * 规整规则：
 * - 模式经 resolveMode 兼容旧名，未知模式回退 DEFAULTS.mode；
 * - 六个步数/检查点数值字段须为正安全整数，否则回退默认；
 * - 四个暂停开关与 prompt.rules/postCompactionReminder 须为布尔值，否则回退默认；
 * - exemptKinds 只保留已知类型并去重，非数组时回退默认类型；
 * - deliverableRoots/ignoredRoots 为字符串数组，逐项 trim 并丢弃空串/非字符串；
 *   ignoredRoots 缺失时用内置默认列表，显式传入空数组则保留为空；
 * - maxHashFileBytes 须为非负安全整数，否则回退默认；
 * - prompt.rulesText 非空白字符串才保留，否则置 null；ui.language 须在 LANGUAGES 内；
 * - checkpointSource 非法回退 report；boardVerification 非布尔回退 true；
 *   boardMaxTargetsPerTask 须为 1–32 的安全整数，否则回退 8；
 * - telemetry 恒为 false（无远程上报）。
 * @param {unknown} raw 原始配置（可为空、非对象或部分字段缺失）。
 * @returns {object} 新配置对象，不修改 raw。
 */
export function normalizeConfig(raw) {
  const plain = unwrapConfig(raw)
  const cfg = isPlainObject(plain) ? plain : {}
  const promptRaw = isPlainObject(cfg.prompt) ? cfg.prompt : {}
  const uiRaw = isPlainObject(cfg.ui) ? cfg.ui : {}
  const exemptRaw = Array.isArray(cfg.exemptKinds) ? cfg.exemptKinds : DEFAULTS.exemptKinds
  const exemptKinds = [...new Set(exemptRaw.filter(k => EXEMPT_KINDS.includes(k)))]
  const rulesText = typeof promptRaw.rulesText === 'string' && promptRaw.rulesText.trim() !== ''
    ? promptRaw.rulesText
    : null
  const ignoredRoots = Array.isArray(cfg.ignoredRoots)
    ? stringList(cfg.ignoredRoots, DEFAULTS.ignoredRoots)
    : [...DEFAULT_IGNORED_ROOTS]
  const mode = resolveMode(cfg.mode) ?? DEFAULTS.mode
  const language = LANGUAGES.includes(uiRaw.language) ? uiRaw.language : DEFAULTS.ui.language
  const checkpointSource = CHECKPOINT_SOURCES.includes(cfg.checkpointSource) ? cfg.checkpointSource : DEFAULTS.checkpointSource
  const boardVerification = typeof cfg.boardVerification === 'boolean' ? cfg.boardVerification : DEFAULTS.boardVerification
  const boardMaxTargetsRaw = Number.isSafeInteger(cfg.boardMaxTargetsPerTask) && cfg.boardMaxTargetsPerTask >= 1 && cfg.boardMaxTargetsPerTask <= 32
    ? cfg.boardMaxTargetsPerTask : DEFAULTS.boardMaxTargetsPerTask
  return {
    enabled: typeof cfg.enabled === 'boolean' ? cfg.enabled : DEFAULTS.enabled,
    mode,
    firstCheckpointSteps: positiveInt(cfg.firstCheckpointSteps, DEFAULTS.firstCheckpointSteps),
    repeatIntervalSteps: positiveInt(cfg.repeatIntervalSteps, DEFAULTS.repeatIntervalSteps),
    maxStepsPerTurn: positiveInt(cfg.maxStepsPerTurn, DEFAULTS.maxStepsPerTurn),
    maxCheckpointsPerTurn: positiveInt(cfg.maxCheckpointsPerTurn, DEFAULTS.maxCheckpointsPerTurn),
    maxBarrenCheckpoints: positiveInt(cfg.maxBarrenCheckpoints, DEFAULTS.maxBarrenCheckpoints),
    noProgressPauseAfter: positiveInt(cfg.noProgressPauseAfter, DEFAULTS.noProgressPauseAfter),
    pauseOnMissedCommitment: typeof cfg.pauseOnMissedCommitment === 'boolean' ? cfg.pauseOnMissedCommitment : DEFAULTS.pauseOnMissedCommitment,
    pauseOnMissingReport: typeof cfg.pauseOnMissingReport === 'boolean' ? cfg.pauseOnMissingReport : DEFAULTS.pauseOnMissingReport,
    pauseOnNeedUser: typeof cfg.pauseOnNeedUser === 'boolean' ? cfg.pauseOnNeedUser : DEFAULTS.pauseOnNeedUser,
    pauseGoalRounds: typeof cfg.pauseGoalRounds === 'boolean' ? cfg.pauseGoalRounds : DEFAULTS.pauseGoalRounds,
    exemptKinds,
    deliverableRoots: stringList(cfg.deliverableRoots, []),
    ignoredRoots,
    maxHashFileBytes: Number.isSafeInteger(cfg.maxHashFileBytes) && cfg.maxHashFileBytes >= 0 ? cfg.maxHashFileBytes : DEFAULTS.maxHashFileBytes,
    prompt: {
      rules: typeof promptRaw.rules === 'boolean' ? promptRaw.rules : DEFAULTS.prompt.rules,
      rulesText,
      postCompactionReminder: typeof promptRaw.postCompactionReminder === 'boolean' ? promptRaw.postCompactionReminder : DEFAULTS.prompt.postCompactionReminder,
    },
    checkpointSource,
    boardVerification,
    boardMaxTargetsPerTask: boardMaxTargetsRaw,
    ui: { language },
    telemetry: false,
  }
}

/**
 * 审计配置中不会生效或互相冲突的项，供启动日志警告；只报告，不改用户配置。
 * 检查项：enabled 非布尔、mode 无效或使用旧名、六个数值字段非正整数、telemetry=true、
 * prompt/ui 容器非对象、prompt 开关与 rulesText 非法、ui.language 非法、maxHashFileBytes
 * 非非负安全整数、deliverableRoots/ignoredRoots 非数组或含非字符串、exemptKinds 非数组或含未知类型。
 * @param {unknown} raw 原始配置。
 * @returns {string[]} 中文问题描述列表（空数组表示未发现问题）。
 */
export function auditConfig(raw) {
  const problems = []
  const plain = unwrapConfig(raw)
  const cfg = isPlainObject(plain) ? plain : {}
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean') problems.push('enabled 必须是布尔值')
  if (cfg.mode !== undefined) {
    const resolved = resolveMode(cfg.mode)
    if (!resolved) {
      problems.push(`mode=${String(cfg.mode)} 无效，已回退 ${DEFAULTS.mode}`)
    } else if (typeof cfg.mode === 'string' && Object.hasOwn(LEGACY_MODE_ALIASES, cfg.mode.trim())) {
      problems.push(`mode=${cfg.mode.trim()} 是旧名，已按 ${resolved} 处理，请改用新名`)
    }
  }
  for (const key of ['firstCheckpointSteps', 'repeatIntervalSteps', 'maxStepsPerTurn', 'maxCheckpointsPerTurn', 'maxBarrenCheckpoints', 'noProgressPauseAfter']) {
    if (cfg[key] !== undefined && (!Number.isSafeInteger(cfg[key]) || cfg[key] < 1)) problems.push(`${key} 必须是正整数，已回退默认值`)
  }
  if (cfg.telemetry === true) problems.push('telemetry 开关不生效：本插件无远程上报')
  // 最大文件哈希阈值：必须是非负安全整数（0 合法，表示不计算哈希）。
  if (cfg.maxHashFileBytes !== undefined && (!Number.isSafeInteger(cfg.maxHashFileBytes) || cfg.maxHashFileBytes < 0)) {
    problems.push(`maxHashFileBytes=${String(cfg.maxHashFileBytes)} 必须是非负安全整数，已回退默认值`)
  }
  // 四个暂停开关必须为布尔值，否则 normalizeConfig 回退默认值。
  for (const key of ['pauseOnMissedCommitment', 'pauseOnMissingReport', 'pauseOnNeedUser', 'pauseGoalRounds']) {
    if (cfg[key] !== undefined && typeof cfg[key] !== 'boolean') problems.push(`${key} 必须是布尔值，已回退默认值`)
  }
  if (cfg.prompt !== undefined && !isPlainObject(cfg.prompt)) {
    problems.push('prompt 必须是对象，已回退默认值')
  }
  if (isPlainObject(cfg.prompt)) {
    if (cfg.prompt.rulesText !== undefined && cfg.prompt.rulesText !== null && typeof cfg.prompt.rulesText !== 'string') problems.push('prompt.rulesText 必须是字符串或 null')
    if (cfg.prompt.rules !== undefined && typeof cfg.prompt.rules !== 'boolean') problems.push('prompt.rules 必须是布尔值，已回退默认值')
    if (cfg.prompt.postCompactionReminder !== undefined && typeof cfg.prompt.postCompactionReminder !== 'boolean') problems.push('prompt.postCompactionReminder 必须是布尔值，已回退默认值')
  }
  if (cfg.ui !== undefined && !isPlainObject(cfg.ui)) {
    problems.push('ui 必须是对象，已回退默认值')
  }
  if (isPlainObject(cfg.ui) && cfg.ui.language !== undefined && !LANGUAGES.includes(cfg.ui.language)) {
    problems.push(`ui.language=${String(cfg.ui.language)} 无效，已回退 ${DEFAULTS.ui.language}`)
  }
  for (const key of ['deliverableRoots', 'ignoredRoots']) {
    if (cfg[key] === undefined) continue
    if (!Array.isArray(cfg[key])) { problems.push(`${key} 必须是字符串数组，已回退默认值`); continue }
    if (cfg[key].some(item => typeof item !== 'string')) problems.push(`${key} 含非字符串项，已忽略`)
  }
  if (cfg.exemptKinds !== undefined && !Array.isArray(cfg.exemptKinds)) {
    // 保留现有回退（回退 DEFAULTS.exemptKinds）并告警；不放宽为额外类型。
    problems.push('exemptKinds 必须是数组，已回退默认类型')
  } else if (Array.isArray(cfg.exemptKinds)) {
    for (const kind of cfg.exemptKinds) if (!EXEMPT_KINDS.includes(kind)) problems.push(`exemptKinds 含未知类型 ${String(kind)}，已忽略`)
  }
  if (cfg.checkpointSource !== undefined && !CHECKPOINT_SOURCES.includes(cfg.checkpointSource)) {
    problems.push(`checkpointSource=${String(cfg.checkpointSource)} 无效，已回退 ${DEFAULTS.checkpointSource}`)
  }
  if (cfg.boardVerification !== undefined && typeof cfg.boardVerification !== 'boolean') {
    problems.push('boardVerification 必须是布尔值，已回退默认值')
  }
  if (cfg.boardMaxTargetsPerTask !== undefined && !(Number.isSafeInteger(cfg.boardMaxTargetsPerTask) && cfg.boardMaxTargetsPerTask >= 1 && cfg.boardMaxTargetsPerTask <= 32)) {
    problems.push(`boardMaxTargetsPerTask=${String(cfg.boardMaxTargetsPerTask)} 必须是 1–32 的整数，已回退默认值`)
  }
  return problems
}
