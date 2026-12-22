/**
 * 配置审计补全、报告结构校验、输出 schema 与交付路径工具的回归测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Config } from '../lib/schema.js'
import { DEFAULTS, normalizeConfig, auditConfig } from '../lib/config.js'
import * as report from '../lib/report.js'
import { validateReport, REPORT_OUTPUT_SCHEMA } from '../lib/report.js'
import { resolveRoots, resolveDeliverableTarget, isIgnoredPath } from '../lib/delivery.js'

function tempDir(prefix = 'loop-escape-report-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function validEvidenceReport() {
  return {
    evidence: [{ ref: 'call-1', claim: '新结论', changesKnownConclusion: '旧结论已更新' }],
    decisions: [],
    outcome: 'new_evidence',
    nextAction: { summary: '继续', check: '核对落盘后的行为' },
  }
}

test('auditConfig：Config({}) 合法默认值不产生告警', () => {
  assert.deepEqual(auditConfig(Config({})), [])
  assert.deepEqual(auditConfig(normalizeConfig({})), [])
  assert.deepEqual(auditConfig(DEFAULTS), [])
})

test('auditConfig 补全 maxHashFileBytes、暂停开关与 prompt 开关的非法值告警', () => {
  for (const value of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(auditConfig({ maxHashFileBytes: value }).some(p => p.includes('maxHashFileBytes')), `应告警 ${String(value)}`)
  }
  assert.deepEqual(auditConfig({ maxHashFileBytes: 0 }), [])
  for (const key of ['pauseOnMissedCommitment', 'pauseOnMissingReport', 'pauseOnNeedUser', 'pauseGoalRounds']) {
    assert.ok(auditConfig({ [key]: 'yes' }).some(p => p.includes(key)), key)
    assert.ok(auditConfig({ [key]: 1 }).some(p => p.includes(key)), key)
  }
  assert.ok(auditConfig({ prompt: { rules: 'yes' } }).some(p => p.includes('prompt.rules')))
  assert.ok(auditConfig({ prompt: { postCompactionReminder: 0 } }).some(p => p.includes('prompt.postCompactionReminder')))
  assert.deepEqual(auditConfig({ prompt: { rules: false, postCompactionReminder: false } }), [])
})

test('auditConfig 告警 prompt/ui 容器、ui.language、路径列表与 exemptKinds 非数组', () => {
  assert.ok(auditConfig({ prompt: 'oops' }).some(p => /prompt/.test(p)))
  assert.ok(auditConfig({ ui: [] }).some(p => /ui/.test(p)))
  assert.ok(auditConfig({ ui: { language: 'fr' } }).some(p => p.includes('ui.language')))
  assert.deepEqual(auditConfig({ ui: { language: 'en' } }), [])
  assert.ok(auditConfig({ deliverableRoots: 'src' }).some(p => p.includes('deliverableRoots')))
  assert.ok(auditConfig({ deliverableRoots: ['src', 42] }).some(p => p.includes('deliverableRoots')))
  assert.ok(auditConfig({ ignoredRoots: 'dist' }).some(p => p.includes('ignoredRoots')))
  assert.ok(auditConfig({ ignoredRoots: ['dist', null] }).some(p => p.includes('ignoredRoots')))
  assert.ok(auditConfig({ exemptKinds: 'research' }).some(p => p.includes('exemptKinds')))
  // 非数组仍回退默认豁免类型（保持最小改动，不放宽为额外类型）
  assert.deepEqual(normalizeConfig({ exemptKinds: 'research' }).exemptKinds, DEFAULTS.exemptKinds)
  assert.deepEqual(auditConfig({ deliverableRoots: ['src'], ignoredRoots: ['dist'], exemptKinds: ['research'] }), [])
})

test('validateReport 对 delegation 只产生一条精确违规', () => {
  const dir = tempDir()
  try {
    const ctx = { cwd: dir, deliverableRoots: [dir], ignoredRoots: [], evidenceRefExists: ref => ref === 'call-1' }
    assert.equal(validateReport(validEvidenceReport(), ctx).ok, true)
    const result = validateReport({ ...validEvidenceReport(), delegation: {} }, ctx)
    assert.equal(result.ok, false)
    assert.deepEqual(result.violations, ['report.delegation: not supported in v1'])
    assert.equal(result.violations.length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('validateReport：fact_unknown 的 choice/reason 空串通过，非字符串各自报错', () => {
  const make = decision => ({ evidence: [], decisions: [decision], outcome: 'no_progress', nextAction: { summary: '继续' } })
  const baseDecision = { topic: '字段留空', classification: 'fact_unknown' }
  const blank = validateReport(make({ ...baseDecision, choice: '', reason: '   ' }), {})
  assert.equal(blank.ok, true)
  assert.equal(blank.report.decisions[0].choice, undefined)
  assert.equal(blank.report.decisions[0].reason, undefined)
  const bad = validateReport(make({ ...baseDecision, choice: 42, reason: false }), {})
  assert.equal(bad.ok, false)
  assert.ok(bad.violations.includes('decisions[0].choice: must be a string when present'))
  assert.ok(bad.violations.includes('decisions[0].reason: must be a string when present'))
  const badReason = validateReport(make({ ...baseDecision, choice: '默认方案', reason: 7 }), {})
  assert.equal(badReason.ok, false)
  assert.ok(badReason.violations.includes('decisions[0].reason: must be a string when present'))
})

test('REPORT_OUTPUT_SCHEMA 将 violations 标为 required', () => {
  assert.deepEqual([...REPORT_OUTPUT_SCHEMA.required].sort(), ['accepted', 'outcome', 'summary', 'violations'])
  assert.equal(REPORT_OUTPUT_SCHEMA.properties.violations.type, 'array')
})

test('report 模块不再导出无调用方的 makeReportExecutor，仍保留校验与渲染入口', () => {
  assert.equal('makeReportExecutor' in report, false)
  assert.equal(typeof report.validateReport, 'function')
  assert.equal(typeof report.renderReportResult, 'function')
  assert.equal(typeof report.REPORT_PARAMETERS_RAW, 'object')
})

test('resolveRoots 在缺省或非法 cwd 时用 process.cwd() 兜底；resolveDeliverableTarget/validateReport 不抛异常', () => {
  const dir = tempDir()
  try {
    assert.deepEqual(resolveRoots([dir], undefined), [path.resolve(dir)])
    assert.deepEqual(resolveRoots(['relative-dir'], undefined), [path.resolve(process.cwd(), 'relative-dir')])
    assert.deepEqual(resolveRoots(['relative-dir'], 123), [path.resolve(process.cwd(), 'relative-dir')])
    assert.equal(resolveDeliverableTarget(path.join(dir, 'a.js'), { deliverableRoots: [dir] }).ok, true)
    assert.equal(resolveDeliverableTarget(path.join(dir, 'a.js'), { cwd: 42, deliverableRoots: [dir] }).ok, true)
    const missingCwd = resolveDeliverableTarget('a.js', { deliverableRoots: ['src'] })
    assert.equal(missingCwd.ok, false)
    assert.match(missingCwd.reason, /configured deliverableRoot/)
    const reportArgs = { evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: '继续', targetPath: 'a.js' } }
    let result
    assert.doesNotThrow(() => { result = validateReport(reportArgs, { deliverableRoots: ['src'], ignoredRoots: [] }) })
    assert.equal(result.ok, false)
    assert.ok(Array.isArray(result.violations) && result.violations.length > 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('compileIgnoreEntry 对带空白的绝对忽略目录按绝对路径规则匹配', () => {
  const dir = tempDir()
  try {
    const secret = path.join(dir, 'secret')
    const file = path.join(secret, 'a.txt')
    fs.mkdirSync(secret, { recursive: true })
    fs.writeFileSync(file, 'x')
    assert.equal(isIgnoredPath(file, { cwd: dir, ignoredRoots: [secret] }), true)
    assert.equal(isIgnoredPath(file, { cwd: dir, ignoredRoots: [`  ${secret}  `] }), true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('validateReport 把 evidenceRefCheck 的失败原因映射为可操作的违规提示', () => {
  const reportOf = ref => ({ evidence: [{ ref, claim: '结论', changesKnownConclusion: '更新' }], decisions: [], outcome: 'new_evidence', nextAction: { summary: '继续', check: '下一步' } })
  const cases = [
    ['outside-workspace', /path is outside the session cwd/],
    ['outside-deliverable-root', /path is outside the configured deliverableRoots/],
    ['not-a-file', /not a regular file/],
    ['missing', /file does not exist/],
    ['tilde', /'~' is not expanded/],
    ['inspect-error', /cannot inspect file/],
    ['not-found', /reference not found in current period/],
  ]
  for (const [reason, pattern] of cases) {
    const ctx = { cwd: '/w', deliverableRoots: [], ignoredRoots: [], evidenceRefCheck: () => ({ ok: false, reason, message: reason === 'inspect-error' ? 'EACCES: denied' : undefined }) }
    const out = validateReport(reportOf('some-ref'), ctx)
    assert.equal(out.ok, false, reason)
    assert.equal(out.violations.length, 1, reason)
    assert.match(out.violations[0], pattern, reason)
  }
  const ctx = (extra) => ({ cwd: '/w', deliverableRoots: [], ignoredRoots: [], ...extra })
  const legacy = validateReport(reportOf('call-x'), ctx({ evidenceRefExists: () => false }))
  assert.equal(legacy.ok, false)
  assert.match(legacy.violations[0], /reference not found in current period: call-x/)
  assert.equal(validateReport(reportOf('call-x'), ctx({ evidenceRefExists: ref => ref === 'call-x' })).ok, true)
  assert.equal(validateReport(reportOf('call-x'), ctx({ evidenceRefCheck: () => ({ ok: true }) })).ok, true)
})
