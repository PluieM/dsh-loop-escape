/**
 * 核心状态机单测：计数、检查点、报告、暂停与恢复语义。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { normalizeConfig, auditConfig, DEFAULTS, MODES } from '../lib/config.js'
import {
  createInitialState, reduce, isExempt, parseExemptKinds, INTERNAL, COMPACTION_NOTICE_SUMMARY,
  PAUSE_HOOK_PREFIX, replay, evidenceRefExists, evidenceRefCheck,
} from '../lib/core.js'
import * as coreModule from '../lib/core.js'
import { inspectFileForProgress, EMPTY_HASH, isIgnoredPath, resolveDeliverableTarget } from '../lib/delivery.js'
import { validateReport } from '../lib/report.js'

const CWD = path.join(os.tmpdir(), 'loop-escape-core-test')

function cfg(overrides = {}) {
  return normalizeConfig({ mode: 'enforce', firstCheckpointSteps: 5, repeatIntervalSteps: 3, maxStepsPerTurn: 30, maxCheckpointsPerTurn: 10, maxBarrenCheckpoints: 4, noProgressPauseAfter: 2, ...overrides })
}

function makeHarness(overrides = {}, envOverrides = {}) {
  const config = cfg(overrides)
  let seq = 0
  let state = createInitialState(config)
  const env = { cwd: CWD, hasGoals: true, inspectFile: () => ({ kind: 'file', hash: 'h0' }), ...envOverrides }
  const emit = (type, data) => { seq += 1; state = reduce(state, { type, seq, time: seq, data }, config, env); return state }
  const stepStart = (turn, step) => emit('step/start', { turn, step })
  const stepEnd = (turn, step) => emit('step/end', { turn, step })
  const toolCall = (turn, step, callId, name, args = {}) => emit('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
  const toolResult = (turn, step, callId, { id = `result-${callId}`, isError = false } = {}) => emit('tool/result', { turn, step, message: { id, role: 'tool', toolCallId: callId, content: [], isError } })
  const report = (turn, step, callId, args, { isError = false } = {}) => { toolCall(turn, step, callId, 'loop_escape_report', args); toolResult(turn, step, callId, { isError }) }
  const runStep = (turn, step, { reportArgs, reportError = false, refCall } = {}) => {
    stepStart(turn, step)
    if (reportArgs) report(turn, step, `rpt-${step}`, reportArgs, { isError: reportError })
    else if (refCall) { toolCall(turn, step, refCall, 'read', {}); toolResult(turn, step, refCall, { id: `res-${refCall}` }) }
    stepEnd(turn, step)
  }
  const setState = (next) => { state = next }
  return { config, emit, stepStart, stepEnd, toolCall, toolResult, report, runStep, get state() { return state }, setState, env }
}

const evidenceReport = (ref = 'c1') => ({
  evidence: [{ ref, claim: '新结论', changesKnownConclusion: '推翻了旧的未知项' }],
  decisions: [],
  outcome: 'new_evidence',
  nextAction: { summary: '继续检查', check: '核对落盘后行为' },
})
const noProgressReport = () => ({ evidence: [], decisions: [], outcome: 'no_progress', nextAction: { summary: '原样继续调查' } })

test('首次检查点为第 21 步：20 步无交付后 pending，接着检查点步骤', () => {
  const h = makeHarness({ firstCheckpointSteps: 20, maxStepsPerTurn: 50 })
  for (let n = 1; n <= 20; n += 1) h.runStep(1, n, { refCall: n === 1 ? 'read-1' : undefined })
  assert.equal(h.state.pendingCheckpoint, true)
  assert.equal(h.state.inCheckpointStep, false)
  h.stepStart(1, 21)
  assert.equal(h.state.inCheckpointStep, true)
  assert.equal(h.state.checkpointCount, 1)
})

test('模式名默认 report，旧名映射到规范名；仅 enforce 设置 pendingPause', () => {
  assert.deepEqual(MODES, ['observe', 'report', 'enforce'])
  assert.equal(DEFAULTS.mode, 'report')
  const cases = { shadow: 'observe', audit: 'report', active: 'enforce' }
  for (const [legacy, canonical] of Object.entries(cases)) {
    assert.equal(normalizeConfig({ mode: canonical }).mode, canonical)
    assert.equal(normalizeConfig({ mode: legacy }).mode, canonical)
    assert.equal(normalizeConfig({ mode: ` ${legacy} ` }).mode, canonical)
  }
  assert.equal(normalizeConfig({ mode: 'AUDIT' }).mode, 'report')
  assert.equal(normalizeConfig({ mode: '__proto__' }).mode, 'report')
  assert.equal(normalizeConfig({ mode: 'toString' }).mode, 'report')
  assert.equal(normalizeConfig({}).mode, 'report')
  assert.equal(normalizeConfig({ mode: 'bogus' }).mode, DEFAULTS.mode)
  assert.deepEqual(auditConfig({ mode: 'enforce' }), [])
  assert.deepEqual(auditConfig({ mode: 'report' }), [])
  assert.match(auditConfig({ mode: 'shadow' })[0], /旧名.*observe/)
  assert.match(auditConfig({ mode: 'active' })[0], /旧名.*enforce/)
  assert.match(auditConfig({ mode: 'bogus' })[0], /无效.*report/)
  // 旧 observe：只记录 wouldCheckpoint，不进入检查点，不设置 pendingPause
  const legacyObserve = makeHarness({ mode: 'shadow', firstCheckpointSteps: 2, maxStepsPerTurn: 3 })
  for (let n = 1; n <= 5; n += 1) legacyObserve.runStep(1, n)
  assert.equal(legacyObserve.state.pendingPause, null)
  assert.ok(legacyObserve.state.wouldCheckpointLog.length >= 1)
  assert.equal(legacyObserve.state.observations.observeCheckpoints >= 1, true)
  assert.equal(legacyObserve.state.observations.checkpointsEntered, 0)
  // 旧 report：进入检查点并记录 wouldPauseLog，不设置 pendingPause
  const legacyReport = makeHarness({ mode: 'audit', firstCheckpointSteps: 2, maxStepsPerTurn: 3 })
  for (let n = 1; n <= 3; n += 1) legacyReport.runStep(1, n)
  assert.equal(legacyReport.state.pendingPause, null)
  assert.ok(legacyReport.state.wouldPauseLog.length >= 1)
  // 旧 enforce：缺报设置 pendingPause，且暂停记录中使用规范名
  const legacyEnforce = makeHarness({ mode: 'active', firstCheckpointSteps: 2, maxStepsPerTurn: 30 })
  legacyEnforce.runStep(1, 1); legacyEnforce.runStep(1, 2)
  legacyEnforce.stepStart(1, 3); legacyEnforce.stepEnd(1, 3)
  assert.equal(legacyEnforce.state.pendingPause.reason, 'missing-report')
  assert.equal(legacyEnforce.state.pendingPause.mode, 'enforce')
  assert.equal(legacyEnforce.state.lastSettlement.effectiveMode, 'enforce')
})

test('observe（旧名 shadow）只记录 wouldCheckpoint 与 wouldPause，不进入检查点、不设置 pendingPause', () => {
  const h = makeHarness({ mode: 'observe', firstCheckpointSteps: 2, maxStepsPerTurn: 3 })
  for (let n = 1; n <= 5; n += 1) h.runStep(1, n)
  assert.equal(h.state.pendingPause, null)
  assert.ok(h.state.wouldCheckpointLog.length >= 1)
  assert.ok(h.state.wouldPauseLog.length >= 1)
  assert.equal(h.state.observations.checkpointsEntered, 0)
})

test('report（旧名 audit）进入检查点并记录 wouldPause，不设置 pendingPause', () => {
  const h = makeHarness({ mode: 'report', firstCheckpointSteps: 2, maxStepsPerTurn: 3 })
  for (let n = 1; n <= 3; n += 1) h.runStep(1, n)
  assert.equal(h.state.pendingPause, null)
  assert.ok(h.state.wouldPauseLog.length >= 1)
  assert.ok(h.state.observations.checkpointsEntered >= 1)
})

test('enforce（旧名 active）检查点缺报设置 pendingPause(missing-report)', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, maxStepsPerTurn: 30 })
  h.runStep(1, 1); h.runStep(1, 2)
  h.stepStart(1, 3); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'missing-report')
})

test('execute 校验失败（tool result isError）记为报告不合规并设置 missing-report 暂停', () => {
  const h = makeHarness({ firstCheckpointSteps: 2 })
  h.runStep(1, 1); h.runStep(1, 2)
  h.stepStart(1, 3)
  h.report(1, 3, 'rpt-3', { evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: '写文件' } })
  h.toolResult(1, 3, 'rpt-3', { isError: true })
  h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'missing-report')
})

test('无效报告参数在 step/end 重新校验并被识别为不合规', () => {
  const h = makeHarness({ firstCheckpointSteps: 2 })
  h.runStep(1, 1); h.runStep(1, 2)
  h.stepStart(1, 3)
  // 模型直接提供不合规报告，但 tool result 未标记错误：step/end 必须再次校验结构。
  h.report(1, 3, 'rpt-3', { evidence: [], decisions: [], outcome: 'new_evidence', nextAction: { summary: '没有引用' } })
  h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'missing-report')
})

test('连续 4 个无有效交付的合规 new_evidence 检查点触发 barren 暂停', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 1, maxStepsPerTurn: 100, maxBarrenCheckpoints: 4 })
  h.stepStart(1, 1); h.toolCall(1, 1, 'c1', 'read'); h.toolResult(1, 1, 'c1'); h.stepEnd(1, 1)
  h.stepStart(1, 2); h.stepEnd(1, 2)
  let step = 3
  for (let i = 1; i <= 4; i += 1) {
    h.stepStart(1, step)
    h.report(1, step, `rpt-${step}`, evidenceReport('c1'))
    h.stepEnd(1, step)
    if (i < 4) {
      assert.equal(h.state.pendingPause, null, `checkpoint ${i} should not pause yet`)
      step += 1
      // 跳过一个普通步，使下一次检查点在下一步触发
      h.stepStart(1, step); h.stepEnd(1, step); step += 1
    }
  }
  assert.equal(h.state.pendingPause.reason, 'barren')
  assert.equal(h.state.barrenStreak, 4)
})

test('连续 2 次 no_progress 检查点立即暂停', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 1, maxStepsPerTurn: 100, noProgressPauseAfter: 2 })
  h.stepStart(1, 1); h.stepEnd(1, 1)
  h.stepStart(1, 2); h.stepEnd(1, 2)
  h.stepStart(1, 3); h.report(1, 3, 'r3', noProgressReport()); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause, null)
  assert.equal(h.state.stallStreak, 1)
  h.stepStart(1, 4); h.stepEnd(1, 4)
  h.stepStart(1, 5); h.report(1, 5, 'r5', noProgressReport()); h.stepEnd(1, 5)
  assert.equal(h.state.pendingPause.reason, 'no-progress')
})

test('run_code 内的 PTC 报告：ptc-dispatch-start/dispatch 被识别为检查点合规报告', () => {
  const h = makeHarness({ firstCheckpointSteps: 1, repeatIntervalSteps: 5, maxStepsPerTurn: 100 })
  h.runStep(1, 1, { reportArgs: { evidence: [], decisions: [], outcome: 'no_progress', nextAction: { summary: 'x' } }, reportError: true })
  // 第 2 步是检查点（firstCheckpointSteps=1）；报告调用由 tool/ptc-dispatch-start 与 tool/ptc-dispatch 记录，而非顶层 tool/call。
  h.stepStart(1, 2)
  const rootId = 'root-1', subId = 'root-1:ptc:1'
  h.emit('tool/call', { turn: 1, step: 2, callId: rootId, name: 'run_code', arguments: '{}' })
  const args = noProgressReport()
  h.emit('tool/ptc-dispatch-start', { rootCallId: rootId, parentCallId: rootId, subCallId: subId, name: 'loop_escape_report', arguments: args })
  h.emit('tool/ptc-dispatch', { rootCallId: rootId, parentCallId: rootId, subCallId: subId, name: 'loop_escape_report', arguments: args, isError: false, content: [] })
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'r1', role: 'tool', toolCallId: rootId, content: [], isError: false } })
  h.stepEnd(1, 2)
  assert.equal(h.state.pendingPause, null)
  assert.equal(h.state.lastReport?.outcome, 'no_progress')
  assert.equal(h.state.stallStreak, 1)
})

test('stalled 与 need_user 设置 pendingPause，need_user 记录 questionId', () => {
  for (const [outcome, extra] of [['stalled', { blocker: '缺少不可得信息' }], ['need_user', { question: '选哪个默认方案？' }]]) {
    const h = makeHarness({ firstCheckpointSteps: 2 })
    h.runStep(1, 1); h.runStep(1, 2)
    const args = { evidence: [], decisions: [], outcome, nextAction: { summary: '停止', ...extra } }
    h.stepStart(1, 3); h.report(1, 3, 'r3', args); h.stepEnd(1, 3)
    assert.equal(h.state.pendingPause.reason, outcome === 'stalled' ? 'stalled' : 'need-user')
    if (outcome === 'need_user') assert.equal(h.state.questionId, 'r3')
  }
})

test('硬上限 maxStepsPerTurn 先于接受报告', () => {
  const h = makeHarness({ firstCheckpointSteps: 50, maxStepsPerTurn: 3, maxCheckpointsPerTurn: 10 })
  h.stepStart(1, 1); h.toolCall(1, 1, 'c1', 'read'); h.toolResult(1, 1, 'c1'); h.stepEnd(1, 1)
  h.stepStart(1, 2); h.stepEnd(1, 2)
  h.stepStart(1, 3); h.report(1, 3, 'r3', evidenceReport('c1')); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'max-steps')
})

test('硬上限 maxCheckpointsPerTurn 先于接受报告', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 1, maxStepsPerTurn: 100, maxCheckpointsPerTurn: 1 })
  h.stepStart(1, 1); h.toolCall(1, 1, 'c1', 'read'); h.toolResult(1, 1, 'c1'); h.stepEnd(1, 1)
  h.stepStart(1, 2); h.stepEnd(1, 2)
  h.stepStart(1, 3); h.report(1, 3, 'r3', evidenceReport('c1')); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'max-checkpoints')
})

test('commit_write 承诺到期时再次 commit_write 不续期而是暂停', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-commit-'))
  try {
    const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 10, maxStepsPerTurn: 500, maxCheckpointsPerTurn: 20, deliverableRoots: [dir], ignoredRoots: [] }, { cwd: dir, inspectFile: () => ({ kind: 'file', hash: 'h1' }) })
    h.stepStart(1, 1); h.toolCall(1, 1, 'c1', 'read'); h.toolResult(1, 1, 'c1'); h.stepEnd(1, 1)
    h.stepStart(1, 2); h.stepEnd(1, 2)
    const commit = { evidence: [], decisions: [{ topic: '字段填充', classification: 'design_decision', choice: '最小改动', reason: '可回退' }], outcome: 'commit_write', nextAction: { summary: '补全字段', targetPath: path.join(dir, 'deliver.js') } }
    h.stepStart(1, 3); h.report(1, 3, 'r3', commit); h.stepEnd(1, 3)
    assert.equal(h.state.pendingPause, null)
    assert.equal(h.state.commitment.targetPath, path.join(dir, 'deliver.js'))
    for (let n = 4; n <= 12; n += 1) h.runStep(1, n)
    assert.equal(h.state.pendingCheckpoint, true)
    h.stepStart(1, 13)
    h.report(1, 13, 'r13', commit)
    h.stepEnd(1, 13)
    assert.equal(h.state.pendingPause.reason, 'missed-commitment')
    assert.equal(h.state.commitment.targetPath, path.join(dir, 'deliver.js'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('有效交付写入清零无交付步数与 barrenStreak、重置下次检查点；回退或重复哈希不再计入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-delivery-'))
  try {
    let hash = 'h1'
    const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 5, maxStepsPerTurn: 100, deliverableRoots: [dir], ignoredRoots: [] }, { cwd: dir, inspectFile: () => ({ kind: 'file', hash }) })
    const writeStep = (step, callId, baseline, after) => {
      hash = after
      h.stepStart(1, step)
      h.emit(INTERNAL.WRITE_INTENT, { callId, path: path.join(dir, 'deliverable.js'), tool: 'write', baseline, turn: 1, step })
      h.toolCall(1, step, callId, 'write', { file_path: 'deliverable.js' })
      h.toolResult(1, step, callId, { id: `res-${callId}` })
      h.stepEnd(1, step)
    }
    // 先走一个无交付检查点并让它不暂停（new_evidence），产生 barren=1
    h.stepStart(1, 1); h.toolCall(1, 1, 'c1', 'read'); h.toolResult(1, 1, 'c1'); h.stepEnd(1, 1)
    h.stepStart(1, 2); h.stepEnd(1, 2)
    h.stepStart(1, 3); h.report(1, 3, 'r3', evidenceReport('c1')); h.stepEnd(1, 3)
    assert.equal(h.state.barrenStreak, 1)
    // 第 4 步有效交付
    writeStep(4, 'w4', { kind: 'file', hash: 'h0' }, 'h1')
    assert.equal(h.state.stepsSinceProgress, 0)
    assert.equal(h.state.barrenStreak, 0)
    assert.equal(h.state.nextCheckpointAt, 3)
    // 第 5 步回退到旧哈希 h0：应判定 seen-hash-rollback，不清零
    writeStep(5, 'w5', { kind: 'file', hash: 'h1' }, 'h0')
    assert.equal(h.state.stepsSinceProgress, 1)
    assert.ok(h.state.lastSettlement.nonSettled.some(x => x.reason === 'seen-hash-rollback'))
    // 第 6 步恢复到已计入的 h1：仍不结算
    writeStep(6, 'w6', { kind: 'file', hash: 'h0' }, 'h1')
    assert.equal(h.state.stepsSinceProgress, 2)
    // 第 7 步写出新内容 h2：结算
    writeStep(7, 'w7', { kind: 'file', hash: 'h1' }, 'h2')
    assert.equal(h.state.stepsSinceProgress, 0)
    assert.equal(h.state.lastSettlement.deliveries.length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('deliverableRoots 为空、忽略目录、空白新建、未变更写入、大文件与失败写入都不结算', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-nodelivery-'))
  try {
    const target = path.join(dir, 'a.txt')
    const cases = [
      { overrides: { deliverableRoots: [] }, reason: 'not-configured' },
      { overrides: { deliverableRoots: [dir] }, intentPath: path.join(dir, '_sandbox', 'probe.txt'), reason: 'ignored' },
      { overrides: { deliverableRoots: [dir] }, baseline: { kind: 'missing' }, after: { kind: 'file', hash: EMPTY_HASH }, reason: 'empty-or-whitespace-only' },
      { overrides: { deliverableRoots: [dir] }, baseline: { kind: 'file', hash: 'same' }, after: { kind: 'file', hash: 'same' }, reason: 'whitespace-or-unchanged' },
      { overrides: { deliverableRoots: [dir] }, baseline: { kind: 'large', size: 9999999 }, reason: 'too-large' },
    ]
    for (const c of cases) {
      const h = makeHarness({ firstCheckpointSteps: 5, ...c.overrides }, { cwd: dir, inspectFile: () => c.after ?? { kind: 'file', hash: 'h2' } })
      h.stepStart(1, 1)
      h.emit(INTERNAL.WRITE_INTENT, { callId: 'w1', path: c.intentPath ?? target, tool: 'write', baseline: c.baseline ?? { kind: 'file', hash: 'h1' }, turn: 1, step: 1 })
      h.toolCall(1, 1, 'w1', 'write', {})
      h.toolResult(1, 1, 'w1')
      h.stepEnd(1, 1)
      assert.equal(h.state.stepsSinceProgress, 1, c.reason)
      assert.ok(h.state.lastSettlement.nonSettled.some(x => x.reason === c.reason), `${c.reason}: ${JSON.stringify(h.state.lastSettlement.nonSettled)}`)
    }
    // 失败写入
    const h = makeHarness({ deliverableRoots: [dir] }, { cwd: dir, inspectFile: () => ({ kind: 'file', hash: 'h2' }) })
    h.stepStart(1, 1)
    h.emit(INTERNAL.WRITE_INTENT, { callId: 'wf', path: target, tool: 'write', baseline: { kind: 'file', hash: 'h1' }, turn: 1, step: 1 })
    h.toolCall(1, 1, 'wf', 'write', {})
    h.toolResult(1, 1, 'wf', { isError: true })
    h.stepEnd(1, 1)
    assert.ok(h.state.lastSettlement.nonSettled.some(x => x.reason === 'write-failed'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('用户指令豁免生效、下一真实用户消息清除、模型自报无效', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 1, maxStepsPerTurn: 10 })
  assert.deepEqual(parseExemptKinds('请按 loop-escape exempt research 只调研', h.config), ['research'])
  h.emit('user/message', { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'loop-escape exempt readonly' }] })
  assert.deepEqual(h.state.exempt, ['readonly'])
  assert.equal(isExempt(h.state, h.config), true)
  for (let n = 1; n <= 8; n += 1) h.runStep(1, n)
  assert.equal(h.state.pendingPause, null)
  assert.equal(h.state.checkpointCount, 0)
  // 下一条真实用户消息没有豁免后缀：清除本轮豁免
  h.emit('user/message', { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '普通指令，没有豁免后缀' }] })
  assert.deepEqual(h.state.exempt, [])
  // 模型工具参数与非真实用户消息都不能设置豁免
  h.stepStart(1, 9)
  h.toolCall(1, 9, 'm1', 'loop_escape_report', { outcome: 'new_evidence', nextAction: { summary: 'loop-escape exempt research' } })
  h.toolResult(1, 9, 'm1', { id: 'res-m1' })
  assert.deepEqual(h.state.exempt, [])
  h.stepEnd(1, 9)
  h.emit('user/message', { id: 'g1', source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 }, content: [{ type: 'text', text: 'loop-escape exempt research' }] })
  assert.deepEqual(h.state.exempt, [])
  // 真实用户消息可重新设置豁免，clear 清除
  h.emit('user/message', { id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: 'loop-escape exempt debug' }] })
  assert.deepEqual(h.state.exempt, ['debug'])
  h.emit('user/message', { id: 'u4', source: { kind: 'user' }, content: [{ type: 'text', text: 'loop-escape exempt clear' }] })
  assert.deepEqual(h.state.exempt, [])
})

test('替换型压缩置位提醒但不清零步数/barren/stall，提醒消息到达后清除；prune 不置位', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 100 })
  for (let n = 1; n <= 3; n += 1) h.runStep(1, n)
  h.stepStart(1, 4)
  const before = { steps: h.state.stepsSinceProgress, barren: h.state.barrenStreak, stall: h.state.stallStreak }
  h.emit('compaction/prune', {})
  assert.equal(h.state.postCompactionReminder, false)
  h.emit('user/message', { id: 'cmp-summary', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 }, content: [{ type: 'text', text: '摘要' }] })
  assert.equal(h.state.postCompactionReminder, true)
  assert.equal(h.state.stepsSinceProgress, before.steps)
  assert.equal(h.state.barrenStreak, before.barren)
  assert.equal(h.state.stallStreak, before.stall)
  h.emit('user/message', { id: 'cmp-reminder', source: { kind: 'loop-escape', form: 'notice', summary: COMPACTION_NOTICE_SUMMARY }, content: [{ type: 'text', text: '提醒' }] })
  assert.equal(h.state.postCompactionReminder, false)
  assert.equal(h.state.stepsSinceProgress, before.steps)
})

test('goal 自动轮不重置计数；真实用户消息开启新轮并重置；goal resume 恢复幂等', () => {
  const h = makeHarness({ firstCheckpointSteps: 2, repeatIntervalSteps: 1, maxStepsPerTurn: 10 })
  h.emit('user/message', { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '普通任务' }] })
  h.runStep(1, 1); h.runStep(1, 2)
  assert.equal(h.state.stepsSinceProgress, 2)
  h.emit('user/message', { id: 'g1', source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 }, content: [{ type: 'text', text: '目标继续' }] })
  assert.equal(h.state.stepsSinceProgress, 2)
  assert.equal(h.state.turnKind, 'goal')
  // 进入检查点并缺报 → pendingPause；模拟 goal pause/recovery
  h.stepStart(1, 3); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'missing-report')
  h.emit(INTERNAL.PAUSE_DONE, { info: { ...h.state.pendingPause, goal: { id: 'goal-1', revision: 2, phase: 'paused' } } })
  assert.equal(h.state.paused.reason, 'missing-report')
  h.emit('goal/change', { kind: 'goal/change', operation: 'pause', goal: { id: 'goal-1', revision: 2, phase: 'paused' } })
  assert.equal(h.state.goalPaused, true)
  h.emit('goal/change', { kind: 'goal/change', operation: 'resume', goal: { id: 'goal-1', revision: 3, phase: 'active' } })
  assert.equal(h.state.paused, null)
  assert.equal(h.state.goalPaused, false)
  assert.equal(h.state.resumedFromPause, true)
  assert.equal(h.state.stepsSinceProgress, 0)
  // 重复到达的 resume 必须幂等，不再次消耗或重置
  const after = h.state
  h.emit('goal/change', { kind: 'goal/change', operation: 'resume', goal: { id: 'goal-1', revision: 3, phase: 'active' } })
  assert.equal(h.state, after)
  // 真实用户消息开启新轮并重置
  h.runStep(1, 4)
  assert.equal(h.state.stepsSinceProgress, 1)
  h.emit('user/message', { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '新任务' }] })
  assert.equal(h.state.stepsSinceProgress, 0)
  assert.equal(h.state.turnKind, 'user')
})

test('暂停后与 questionId 关联的 tool/result 恢复并清零步数；无关或失败的结果不恢复', () => {
  const h = makeHarness({ firstCheckpointSteps: 2 })
  h.runStep(1, 1); h.runStep(1, 2)
  h.stepStart(1, 3); h.report(1, 3, 'ask-1', { evidence: [], decisions: [], outcome: 'need_user', nextAction: { summary: '请选默认方案', question: '选 A 还是 B？' } }); h.stepEnd(1, 3)
  h.emit(INTERNAL.PAUSE_DONE, { info: h.state.pendingPause })
  assert.equal(h.state.paused.reason, 'need-user')
  // 无关工具结果与失败结果均不恢复
  h.toolResult(1, 3, 'other', { isError: false })
  h.toolResult(1, 3, 'ask-1', { isError: true })
  assert.equal(h.state.paused.reason, 'need-user')
  h.toolResult(1, 3, 'ask-1', { isError: false })
  assert.equal(h.state.paused, null)
  assert.equal(h.state.questionId, null)
  assert.equal(h.state.resumedFromPause, true)
  assert.equal(h.state.stepsSinceProgress, 0)
})

test('questionId 关联的问答答案恢复暂停并清零步数；无关答案不恢复', () => {
  const h = makeHarness({ firstCheckpointSteps: 2 })
  h.runStep(1, 1); h.runStep(1, 2)
  h.stepStart(1, 3); h.report(1, 3, 'ask-1', { evidence: [], decisions: [], outcome: 'need_user', nextAction: { summary: '请选默认方案', question: '选 A 还是 B？' } }); h.stepEnd(1, 3)
  assert.equal(h.state.pendingPause.reason, 'need-user')
  h.emit(INTERNAL.PAUSE_DONE, { info: h.state.pendingPause })
  assert.equal(h.state.paused.reason, 'need-user')
  h.emit('user/message', { id: 'other', source: { kind: 'user-question-reply', callId: 'other' }, content: [{ type: 'text', text: '{}' }] })
  assert.equal(h.state.paused.reason, 'need-user')
  h.emit('user/message', { id: 'ans', source: { kind: 'user-question-reply', callId: 'ask-1' }, content: [{ type: 'text', text: '{}' }] })
  assert.equal(h.state.paused, null)
  assert.equal(h.state.resumedFromPause, true)
  assert.equal(h.state.stepsSinceProgress, 0)
})

test('失败暂停清 pending 且不误设 paused；hook turn/end 可从日志重建暂停', () => {
  const h = makeHarness({ firstCheckpointSteps: 1 })
  h.runStep(1, 1)
  h.stepStart(1, 2); h.stepEnd(1, 2)
  assert.ok(h.state.pendingPause)
  const pending = h.state.pendingPause
  h.emit(INTERNAL.PAUSE_FAILED, { code: 'GOAL_PAUSE_FAILED', reason: 'boom' })
  assert.equal(h.state.pendingPause, null)
  assert.equal(h.state.paused, null)
  assert.equal(h.state.lastPauseDecision.outcome, 'failed')
  // 回放日志：只含 hook cancel 的 turn/end → 重建 paused
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: PAUSE_HOOK_PREFIX + '测试暂停' } } } },
  ]
  const replayed = replay(events, cfg({ firstCheckpointSteps: 5 }), { cwd: CWD, hasGoals: true })
  assert.equal(replayed.paused?.persisted, true)
  assert.match(replayed.paused.text, /测试暂停/)
})

test('报告校验拒绝 delegation、未知字段与跨字段缺项，接受合规报告', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-validate-'))
  try {
    const ctx = { cwd: dir, deliverableRoots: [dir], ignoredRoots: ['dist'], evidenceRefExists: ref => ref === 'call-1' }
    const base = () => evidenceReport('call-1')
    assert.equal(validateReport(base(), ctx).ok, true)
    assert.equal(validateReport({ ...base(), delegation: {} }, ctx).ok, false)
    assert.equal(validateReport({ ...base(), extra: 1 }, ctx).ok, false)
    assert.equal(validateReport({ ...base(), evidence: [{ ref: 'missing', claim: 'x', changesKnownConclusion: 'y' }] }, ctx).ok, false)
    assert.equal(validateReport({ ...base(), evidence: [] }, ctx).ok, false)
    assert.equal(validateReport({ ...base(), nextAction: { summary: 'x' } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'need_user', nextAction: { summary: 'x' } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'stalled', nextAction: { summary: 'x' } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'no_progress', nextAction: { summary: 'x', targetPath: 'a.js' } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: 'x', targetPath: path.join(dir, 'dist', 'a.js') } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: 'x', targetPath: path.join(dir, 'a.js') } }, ctx).ok, true)
    assert.equal(validateReport({ evidence: [], decisions: [], outcome: 'commit_write', nextAction: { summary: 'x', targetPath: path.join(dir, '_sandbox', 'a.js') } }, ctx).ok, false)
    assert.equal(validateReport({ evidence: [], decisions: [{ topic: 't', classification: 'design_decision' }], outcome: 'no_progress', nextAction: { summary: 'x' } }, ctx).ok, false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('delivery：BOM/CRLF/空白归一化、大文件、忽略规则与交付根校验', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-files-'))
  try {
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(file, 'const a = 1\n')
    const before = inspectFileForProgress(file, 1024)
    fs.writeFileSync(file, '\uFEFFconst   a = 1\r\n')
    const after = inspectFileForProgress(file, 1024)
    assert.equal(before.kind, 'file'); assert.equal(after.kind, 'file'); assert.equal(before.hash, after.hash)
    fs.writeFileSync(path.join(dir, 'b.ts'), '\uFEFF \r\n')
    assert.equal(inspectFileForProgress(path.join(dir, 'b.ts'), 1024).hash, EMPTY_HASH)
    assert.equal(inspectFileForProgress(file, 2).kind, 'large')
    assert.equal(resolveDeliverableTarget(path.join(dir, 'a.ts'), { cwd: dir, deliverableRoots: [dir], ignoredRoots: [] }).ok, true)
    assert.equal(resolveDeliverableTarget(path.join(dir, 'a.ts'), { cwd: dir, deliverableRoots: [], ignoredRoots: [] }).ok, false)
    assert.equal(resolveDeliverableTarget(path.join(dir, 'dist', 'a.js'), { cwd: dir, deliverableRoots: [dir], ignoredRoots: ['dist'] }).ok, false)
    assert.equal(resolveDeliverableTarget(path.join(dir, '_sandbox', 'x.py'), { cwd: dir, deliverableRoots: [dir], ignoredRoots: [] }).ok, false)
    assert.equal(resolveDeliverableTarget(path.join(dir, 'decisions.md'), { cwd: dir, deliverableRoots: [dir], ignoredRoots: [] }).ok, false)
    assert.equal(isIgnoredPath(path.join(dir, 'x', '_sandbox', 'y.py'), { cwd: dir, ignoredRoots: [] }), true)
    assert.equal(isIgnoredPath(path.join(dir, 'tsconfig.tsbuildinfo'), { cwd: dir, ignoredRoots: ['*.tsbuildinfo'] }), true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('evidenceRefExists：cwd 内 .. 前缀文件名、交付根内同名文件与 large 文件均视为存在，越界拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-evidence-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-outside-'))
  try {
    const dotdot = path.join(dir, '..foo.txt')
    fs.writeFileSync(dotdot, 'hello')
    const large = path.join(dir, 'large.bin')
    fs.writeFileSync(large, 'x'.repeat(64))
    const outside = path.join(outsideDir, 'outside.txt')
    fs.writeFileSync(outside, 'outside')
    const base = createInitialState(normalizeConfig({ firstCheckpointSteps: 5 }))
    const env = { inspectFile: (abs, c) => inspectFileForProgress(abs, c.maxHashFileBytes) }
    const plain = normalizeConfig({ firstCheckpointSteps: 5, ignoredRoots: [] })
    // 未配置交付根：cwd 内 .. 前缀文件名是合法文件
    assert.equal(evidenceRefExists('..foo.txt', base, dir, plain, env), true)
    assert.equal(evidenceRefExists(dotdot, base, dir, plain, env), true)
    // 越界路径、'..' 本身与不存在的文件均拒绝
    assert.equal(evidenceRefExists(path.relative(dir, outside), base, dir, plain, env), false)
    assert.equal(evidenceRefExists(outside, base, dir, plain, env), false)
    assert.equal(evidenceRefExists('..', base, dir, plain, env), false)
    assert.equal(evidenceRefExists('nested/missing.txt', base, dir, plain, env), false)
    // 配置交付根后，根内 .. 前缀文件也按路径边界判断
    const rooted = normalizeConfig({ firstCheckpointSteps: 5, deliverableRoots: [dir], ignoredRoots: [] })
    assert.equal(evidenceRefExists('..foo.txt', base, dir, rooted, env), true)
    // 超过 maxHashFileBytes 的普通文件返回 large，仍应视为存在
    const tinyLimit = normalizeConfig({ firstCheckpointSteps: 5, ignoredRoots: [], maxHashFileBytes: 8 })
    assert.equal(inspectFileForProgress(large, tinyLimit.maxHashFileBytes).kind, 'large')
    assert.equal(evidenceRefExists('large.bin', base, dir, tinyLimit, env), true)
    // 本周期已记录的引用直接命中，不依赖文件
    assert.equal(evidenceRefExists('call-999', { ...base, periodRefs: ['call-999'] }, dir, plain, env), true)
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('evidenceRefExists：证据存在性不受 ignoredRoots 与内置排除限制，目录/缺失/越界仍拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-evidence-ignored-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-evidence-outside-'))
  try {
    // 默认 ignoredRoots 含 _sandbox；内置排除含 .loop-escape/.loop_escape 与决策记录文件名。
    const sandboxFile = path.join(dir, '_sandbox', 'price-sync-report', 'catalogs.json')
    const stateFile = path.join(dir, '.loop-escape', 'state.json')
    const decisionFile = path.join(dir, 'decisions.md')
    const distFile = path.join(dir, 'dist', 'bundle.js')
    for (const file of [sandboxFile, stateFile, decisionFile, distFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'x')
    }
    const subRoot = path.join(dir, 'pkg')
    const subRootFile = path.join(subRoot, '_sandbox', 'notes.md')
    fs.mkdirSync(path.dirname(subRootFile), { recursive: true })
    fs.writeFileSync(subRootFile, 'x')
    const emptyDir = path.join(dir, 'empty')
    fs.mkdirSync(emptyDir)
    const outside = path.join(outsideDir, 'outside.txt')
    fs.writeFileSync(outside, 'x')
    const env = { inspectFile: (abs, c) => inspectFileForProgress(abs, c.maxHashFileBytes) }
    const base = createInitialState(normalizeConfig({ firstCheckpointSteps: 5 }))
    const defaults = normalizeConfig({ firstCheckpointSteps: 5 })
    assert.equal(defaults.ignoredRoots.includes('_sandbox'), true)
    // 默认配置下 _sandbox 内真实文件、内置排除目录文件与决策记录文件均可作证据引用。
    assert.equal(evidenceRefExists('_sandbox/price-sync-report/catalogs.json', base, dir, defaults, env), true)
    assert.equal(evidenceRefExists(sandboxFile, base, dir, defaults, env), true)
    assert.equal(evidenceRefExists('.loop-escape/state.json', base, dir, defaults, env), true)
    assert.equal(evidenceRefExists('decisions.md', base, dir, defaults, env), true)
    // 显式 ignoredRoots 命中的目录内文件同样允许；ignoredRoots 只约束交付结算与 commit_write 目标。
    const explicit = normalizeConfig({ firstCheckpointSteps: 5, ignoredRoots: ['dist'] })
    assert.equal(evidenceRefExists('dist/bundle.js', base, dir, explicit, env), true)
    // 目录、缺失文件、越界路径仍拒绝。
    assert.equal(evidenceRefExists('empty', base, dir, defaults, env), false)
    assert.equal(evidenceRefExists('missing.txt', base, dir, defaults, env), false)
    assert.equal(evidenceRefExists(path.relative(dir, outside), base, dir, defaults, env), false)
    // 配置交付根后，证据文件必须位于某个交付根内，根内 _sandbox 文件仍允许。
    const rooted = normalizeConfig({ firstCheckpointSteps: 5, deliverableRoots: [subRoot] })
    assert.equal(evidenceRefExists('pkg/_sandbox/notes.md', base, dir, rooted, env), true)
    assert.equal(evidenceRefExists('_sandbox/price-sync-report/catalogs.json', base, dir, rooted, env), false)
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('回放 user/message 不继承压缩提醒：各来源均直接返回清除后的状态', () => {
  const config = cfg({ firstCheckpointSteps: 5 })
  const stale = { ...createInitialState(config), postCompactionReminder: true }
  const replayMsg = (data) => reduce(stale, { type: 'user/message', seq: 1, data }, config, { cwd: CWD, replaying: true })
  assert.equal(replayMsg({ id: 'c1', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace' }, content: [] }).postCompactionReminder, false)
  assert.equal(replayMsg({ id: 'l1', source: { kind: 'loop-escape', form: 'notice', summary: COMPACTION_NOTICE_SUMMARY }, content: [] }).postCompactionReminder, false)
  assert.equal(replayMsg({ id: 'q1', source: { kind: 'user-question-reply', callId: 'ask' }, content: [] }).postCompactionReminder, false)
  const user = replayMsg({ id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'loop-escape exempt research' }] })
  assert.equal(user.postCompactionReminder, false)
  assert.deepEqual(user.exempt, [])
  assert.equal(replayMsg({ id: 'g1', source: { kind: 'goal', goalId: 'g', revision: 1, round: 1 }, content: [] }).postCompactionReminder, false)
  // 对照：实时 compact-checkpoint 仍置位提醒
  const live = reduce(createInitialState(config), { type: 'user/message', seq: 2, data: { id: 'c2', source: { kind: 'compact-checkpoint' }, surfaceOp: { op: 'replace' }, content: [] } }, config, { cwd: CWD, replaying: false })
  assert.equal(live.postCompactionReminder, true)
})

test('evidenceRefCheck：区分目录、cwd 外路径、缺失、~ 前缀与交付根外原因', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-evidence-check-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-evidence-check-out-'))
  try {
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'x')
    fs.mkdirSync(path.join(dir, 'folder'))
    const outside = path.join(outsideDir, 'outside.txt')
    fs.writeFileSync(outside, 'x')
    const env = { inspectFile: (abs, c) => inspectFileForProgress(abs, c.maxHashFileBytes) }
    const base = createInitialState(normalizeConfig({ firstCheckpointSteps: 5 }))
    const plain = normalizeConfig({ firstCheckpointSteps: 5, ignoredRoots: [] })
    assert.deepEqual(evidenceRefCheck('ok.txt', base, dir, plain, env), { ok: true })
    assert.deepEqual(evidenceRefCheck('folder', base, dir, plain, env), { ok: false, reason: 'not-a-file' })
    assert.deepEqual(evidenceRefCheck(outside, base, dir, plain, env), { ok: false, reason: 'outside-workspace' })
    assert.deepEqual(evidenceRefCheck('missing.txt', base, dir, plain, env), { ok: false, reason: 'missing' })
    assert.deepEqual(evidenceRefCheck('~/.dsh/glue.js', base, dir, plain, env), { ok: false, reason: 'tilde' })
    assert.deepEqual(evidenceRefCheck('', base, dir, plain, env), { ok: false, reason: 'empty' })
    // 已记录的调用 ID/结果 ID 直接命中，不进行文件路径检查。
    assert.deepEqual(evidenceRefCheck('call-1', { ...base, periodRefs: ['call-1'] }, dir, plain, env), { ok: true })
    const rooted = normalizeConfig({ firstCheckpointSteps: 5, deliverableRoots: [path.join(dir, 'sub')] })
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'sub', 'in.txt'), 'x')
    assert.deepEqual(evidenceRefCheck('sub/in.txt', base, dir, rooted, env), { ok: true })
    assert.deepEqual(evidenceRefCheck('ok.txt', base, dir, rooted, env), { ok: false, reason: 'outside-deliverable-root' })
    assert.deepEqual(evidenceRefCheck('sub', base, dir, rooted, env), { ok: false, reason: 'not-a-file' })
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('无消费者的 STATE_VERSION/stateVersion 已移除', () => {
  assert.equal('STATE_VERSION' in coreModule, false)
  const state = createInitialState(cfg())
  assert.equal('stateVersion' in state, false)
})
