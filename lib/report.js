/**
 * 自检报告结构校验（与宿主 defineTool 的 execute 手写规则共用同一实现）。
 *
 * 宿主 schema 只负责基础类型/枚举/对象/数组，跨字段与非空/长度约束在此校核；
 * 所有违规逐条返回，调用方以 ToolArgsError 抛出。
 */
import path from 'node:path'
import { resolveDeliverableTarget } from './delivery.js'

export const REPORT_TOOL_NAME = 'loop_escape_report'
export const OUTCOMES = ['new_evidence', 'commit_write', 'need_user', 'no_progress', 'stalled']

const ALLOWED_TOP = new Set(['evidence', 'decisions', 'outcome', 'nextAction'])
const ALLOWED_EVIDENCE = new Set(['ref', 'claim', 'changesKnownConclusion'])
const ALLOWED_DECISION = new Set(['topic', 'classification', 'choice', 'reason'])
const ALLOWED_NEXT = new Set(['summary', 'targetPath', 'question', 'blocker', 'check'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkKeys(obj, allowed, where, violations, special = undefined) {
  for (const key of Object.keys(obj)) {
    // special 指定的字段由调用方单独给出更精确的违规说明，避免重复告警。
    if (key === special) continue
    if (!allowed.has(key)) violations.push(`${where}.${key}: unknown field`)
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 将 evidenceRefCheck 的失败原因映射为可操作的违规说明；未识别原因回退到原有通用提示。 */
function evidenceRefViolation(ref, check) {
  const reason = check?.reason
  switch (reason) {
    case 'empty':
      return 'evidence.ref: must be a non-empty string'
    case 'tilde':
      return `evidence.ref: '~' is not expanded; use a path inside the session cwd or deliverableRoots: ${ref}`
    case 'outside-workspace':
      return `evidence.ref: path is outside the session cwd: ${ref}`
    case 'outside-deliverable-root':
      return `evidence.ref: path is outside the configured deliverableRoots: ${ref}`
    case 'not-a-file':
      return `evidence.ref: path is not a regular file (directories and non-file paths are not valid references): ${ref}`
    case 'missing':
      return `evidence.ref: file does not exist: ${ref}`
    case 'inspect-error': {
      const detail = typeof check?.message === 'string' && check.message !== '' ? ` (${check.message})` : ''
      return `evidence.ref: cannot inspect file${detail}: ${ref}`
    }
    default:
      return `evidence.ref: reference not found in current period: ${ref}`
  }
}

/**
 * 校验报告参数。
 *
 * 校验分阶段进行，任一阶段都继续收集后续违规以便一次返回：
 * 1) 根对象与各层对象只接受白名单字段（未知字段直接判违规）；v1 不支持 delegation。
 * 2) evidence/decisions 为数组，逐项要求对象并校验必填字段非空；
 *    design_decision 必须同时给出 choice 与 reason，fact_unknown 的 choice/reason 若出现必须是字符串。
 * 3) 按 outcome 校验 nextAction 的跨字段必填项：new_evidence 要有 check，commit_write 的 targetPath
 *    必须通过 resolveDeliverableTarget（位于 deliverableRoots 内且未被忽略），need_user 要有 question，
 *    stalled 要有 blocker，no_progress 不得带 targetPath。
 * 4) new_evidence 时逐条验证 evidence.ref 在本周期存在（优先调用 evidenceRefCheck 取具体原因；
 *    仅提供 evidenceRefExists 时回退为通用未找到提示；两者均缺失时视为不存在）。
 *
 * 通过校验时返回去除前后空白并省略未提供可选字段的规范化 report，不修改入参。
 * @param {unknown} args 模型提交的报告
 * @param {object} ctx 校验上下文：{ cwd, deliverableRoots, ignoredRoots, evidenceRefExists(ref), evidenceRefCheck(ref) }
 * @returns {{ok:true, report:object}|{ok:false, violations:string[]}}
 */
export function validateReport(args, validationCtx = {}) {
  const violations = []
  // timeline 模式下报告链路退出检查点结算：任何参数（含非对象）都返回同一拒绝措辞
  if (validationCtx?.checkpointSource === 'timeline') {
    return { ok: false, violations: ['checkpointSource is timeline: loop_escape_report is not used; update the Timeline board with timeline_tasks'] }
  }
  if (!isPlainObject(args)) return { ok: false, violations: ['report must be an object'] }
  checkKeys(args, ALLOWED_TOP, 'report', violations, 'delegation')
  if ('delegation' in args) violations.push('report.delegation: not supported in v1')

  const evidence = args.evidence
  if (!Array.isArray(evidence)) {
    violations.push('evidence: must be an array')
  }
  const evidenceClean = []
  if (Array.isArray(evidence)) {
    evidence.forEach((item, index) => {
      const where = `evidence[${index}]`
      if (!isPlainObject(item)) { violations.push(`${where}: must be an object`); return }
      checkKeys(item, ALLOWED_EVIDENCE, where, violations)
      if (!nonEmpty(item.ref)) violations.push(`${where}.ref: must be a non-empty string`)
      if (!nonEmpty(item.claim)) violations.push(`${where}.claim: must be a non-empty string`)
      if (!nonEmpty(item.changesKnownConclusion)) violations.push(`${where}.changesKnownConclusion: must be a non-empty string`)
      evidenceClean.push({
        ref: typeof item.ref === 'string' ? item.ref.trim() : '',
        claim: typeof item.claim === 'string' ? item.claim.trim() : '',
        changesKnownConclusion: typeof item.changesKnownConclusion === 'string' ? item.changesKnownConclusion.trim() : '',
      })
    })
  }

  const decisions = args.decisions
  if (!Array.isArray(decisions)) {
    violations.push('decisions: must be an array')
  }
  const decisionsClean = []
  if (Array.isArray(decisions)) {
    decisions.forEach((item, index) => {
      const where = `decisions[${index}]`
      if (!isPlainObject(item)) { violations.push(`${where}: must be an object`); return }
      checkKeys(item, ALLOWED_DECISION, where, violations)
      if (!nonEmpty(item.topic)) violations.push(`${where}.topic: must be a non-empty string`)
      if (item.classification !== 'fact_unknown' && item.classification !== 'design_decision') {
        violations.push(`${where}.classification: must be fact_unknown or design_decision`)
      }
      if (item.classification === 'design_decision') {
        if (!nonEmpty(item.choice)) violations.push(`${where}.choice: design_decision requires a default choice`)
        if (!nonEmpty(item.reason)) violations.push(`${where}.reason: design_decision requires a reason`)
      } else {
        // fact_unknown 的 choice/reason 可省略，但出现时必须是字符串；两项独立校验，避免只报前者。
        if (item.choice !== undefined && typeof item.choice !== 'string') {
          violations.push(`${where}.choice: must be a string when present`)
        }
        if (item.reason !== undefined && typeof item.reason !== 'string') {
          violations.push(`${where}.reason: must be a string when present`)
        }
      }
      decisionsClean.push({
        topic: typeof item.topic === 'string' ? item.topic.trim() : '',
        classification: item.classification,
        choice: typeof item.choice === 'string' && item.choice.trim() !== '' ? item.choice.trim() : undefined,
        reason: typeof item.reason === 'string' && item.reason.trim() !== '' ? item.reason.trim() : undefined,
      })
    })
  }

  const outcome = args.outcome
  if (!OUTCOMES.includes(outcome)) {
    violations.push(`outcome: must be one of ${OUTCOMES.join(', ')}`)
  }

  const nextAction = args.nextAction
  if (!isPlainObject(nextAction)) {
    violations.push('nextAction: must be an object')
  } else {
    checkKeys(nextAction, ALLOWED_NEXT, 'nextAction', violations)
    if (nextAction.summary !== undefined && typeof nextAction.summary !== 'string') violations.push('nextAction.summary: must be a string')
    for (const key of ['targetPath', 'question', 'blocker', 'check']) {
      if (nextAction[key] !== undefined && typeof nextAction[key] !== 'string') violations.push(`nextAction.${key}: must be a string`)
    }
    if (nonEmpty(nextAction.summary) === false) violations.push('nextAction.summary: must be a non-empty string')
    if (outcome === 'new_evidence') {
      if (evidenceClean.length === 0) violations.push('new_evidence requires at least one evidence item with a real reference')
      if (!nonEmpty(nextAction.check)) violations.push('new_evidence requires nextAction.check naming the next decisive check')
    } else if (outcome === 'commit_write') {
      if (!nonEmpty(nextAction.targetPath)) {
        violations.push('commit_write requires nextAction.targetPath')
      } else {
        const resolved = resolveDeliverableTarget(nextAction.targetPath, validationCtx)
        if (!resolved.ok) violations.push(`nextAction.targetPath: ${resolved.reason}`)
      }
    } else if (outcome === 'need_user') {
      if (!nonEmpty(nextAction.question)) violations.push('need_user requires nextAction.question')
    } else if (outcome === 'stalled') {
      if (!nonEmpty(nextAction.blocker)) violations.push('stalled requires nextAction.blocker')
    } else if (outcome === 'no_progress') {
      if (nonEmpty(nextAction.targetPath)) violations.push('no_progress must not set nextAction.targetPath')
    }
  }

  // 引用存在性只在 outcome 为 new_evidence 且已收集到证据项时检查；优先用 evidenceRefCheck 给出具体原因。
  if (outcome === 'new_evidence' && evidenceClean.length > 0) {
    const check = typeof validationCtx.evidenceRefCheck === 'function'
      ? validationCtx.evidenceRefCheck
      : typeof validationCtx.evidenceRefExists === 'function'
        ? ref => (validationCtx.evidenceRefExists(ref) ? { ok: true } : { ok: false, reason: 'not-found' })
        : () => ({ ok: false, reason: 'not-found' })
    for (const item of evidenceClean) {
      if (item.ref === '') continue
      const result = check(item.ref)
      if (result?.ok === true) continue
      violations.push(evidenceRefViolation(item.ref, result))
    }
  }

  if (violations.length > 0) return { ok: false, violations }
  return {
    ok: true,
    report: {
      evidence: evidenceClean,
      decisions: decisionsClean,
      outcome,
      nextAction: {
        summary: nextAction.summary.trim(),
        ...(nonEmpty(nextAction.targetPath) ? { targetPath: nextAction.targetPath.trim() } : {}),
        ...(nonEmpty(nextAction.question) ? { question: nextAction.question.trim() } : {}),
        ...(nonEmpty(nextAction.blocker) ? { blocker: nextAction.blocker.trim() } : {}),
        ...(nonEmpty(nextAction.check) ? { check: nextAction.check.trim() } : {}),
      },
    },
  }
}

/**
 * 把作者友好的字段表规格编译为宿主 dsh-tools 支持的原始 JSON Schema 子集
 * （type/properties/required/additionalProperties/items/enum/const + 注释）。
 * 作者规格：每字段可带 required:true；嵌套 object 用 properties + additionalProperties。
 * required 列表仅在出现 required:true 字段时输出；空 properties 不会产生 required。
 */
function compileSchema(spec) {
  if (!spec || typeof spec !== 'object') return spec
  const out = {}
  for (const key of ['type', 'description', 'title', 'items', 'enum', 'const', 'oneOf']) {
    if (spec[key] !== undefined) out[key] = key === 'items' ? compileSchema(spec.items) : (key === 'oneOf' ? spec.oneOf.map(compileSchema) : spec[key])
  }
  if (spec.properties) {
    const properties = {}
    const required = []
    for (const [name, field] of Object.entries(spec.properties)) {
      properties[name] = compileSchema(field)
      if (field && field.required === true) required.push(name)
    }
    out.properties = properties
    if (required.length > 0) out.required = required
    if (typeof spec.additionalProperties === 'boolean') out.additionalProperties = spec.additionalProperties
  }
  return out
}

/** 参数作者规格：字段表，每项 required:true 表示必填（与 dsh-tools 作者语法一致）。 */
const REPORT_PARAMETER_FIELDS = {
  evidence: {
    type: 'array',
    required: true,
    description: '自上步/上次检查点以来的具体新增证据；无新增结论可为空数组。',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: { type: 'string', required: true, description: '本周期内真实存在的调用 ID/结果 ID，或会话 cwd 内（配置了 deliverableRoots 时为其中）已存在的普通文件相对路径；目录、cwd 外绝对路径与 ~ 写法无效。' },
        claim: { type: 'string', required: true, description: '这条证据声称的事实。' },
        changesKnownConclusion: { type: 'string', required: true, description: '它新增或推翻了哪条已知结论；无变化就写明无新增结论。' },
      },
    },
  },
  decisions: {
    type: 'array',
    required: true,
    description: '未决项分类；每项标 fact_unknown 或 design_decision，设计决策须当场给出默认 choice 与 reason。',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        topic: { type: 'string', required: true },
        classification: { type: 'string', required: true, enum: ['fact_unknown', 'design_decision'] },
        choice: { type: 'string', description: 'design_decision 的默认选择。' },
        reason: { type: 'string', description: '选择理由。' },
      },
    },
  },
  outcome: {
    type: 'string',
    required: true,
    enum: OUTCOMES,
    description: 'new_evidence | commit_write | need_user | no_progress | stalled',
  },
  nextAction: {
    type: 'object',
    required: true,
    additionalProperties: false,
    description: '下一步：summary 必有；按 outcome 给 targetPath / question / blocker / check。',
    properties: {
      summary: { type: 'string', required: true },
      targetPath: { type: 'string', description: 'commit_write 必填，指向 deliverableRoots 内的首个交付文件。' },
      question: { type: 'string', description: 'need_user 必填，只列最关键的一个问题。' },
      blocker: { type: 'string', description: 'stalled 必填，卡在哪里与已确定的默认值。' },
      check: { type: 'string', description: 'new_evidence 必填，下一项决定性检查。' },
    },
  },
}

/** 报告工具的参数 schema：根对象开放（additionalProperties 不设为 false），未知字段在 execute/validateReport 内拒绝。 */
export const REPORT_PARAMETERS_RAW = compileSchema({ type: 'object', properties: REPORT_PARAMETER_FIELDS })

/** 报告工具的规范输出 schema：宿主原始 JSON Schema。 */
export const REPORT_OUTPUT_SCHEMA = compileSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'boolean', required: true },
    outcome: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    violations: { type: 'array', required: true, items: { type: 'string' } },
  },
})

export function renderReportResult(_args, value) {
  const text = value.accepted
    ? `loop_escape_report accepted: outcome=${value.outcome}; ${value.summary}`
    : `loop_escape_report rejected: ${(value.violations ?? []).join('; ')}`
  return [{ type: 'text', text }]
}
