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
  PAUSE_HOOK_PREFIX, replay, evidenceRefExists, evidenceRefCheck, decideBoardCheckpoint,
} from '../lib/core.js'
import * as coreModule from '../lib/core.js'
import { inspectFileForProgress, EMPTY_HASH, isIgnoredPath, resolveDeliverableTarget, pathKey } from '../lib/delivery.js'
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

// ---------------------------------------------------------------- 交付物看板（timeline 模式）
function treeRecord(tasks, opts = {}) {
  const seq = opts.seq ?? 0
  const data = { version: 1, sessionId: 's', callId: 'c-' + seq, tree: { id: 'board-1', title: '看板', tasks } }
  // 未传 receipt 时默认给非空对象（实质更新）；显式传 undefined 模拟建树记录（无 receipt 字段）；显式传 null 模拟空更新
  if ('receipt' in opts) { if (opts.receipt !== undefined) data.receipt = opts.receipt } else data.receipt = { tasks: [] }
  return { type: 'plugin:timeline/tree', seq, time: seq, data }
}
function boardTask(id, over = {}) {
  return { id, parent: null, title: id, status: 'active', done: [0, 1], note: '', details: '', ...over }
}
const viaTimeline = { checkpointSource: 'timeline' }

test('board 镜像：timeline 模式下仅 receipt 非 null 的 /tree 置 boardUpdateSeen；建树无 receipt、receipt:null、import 均不计', () => {
  const config = cfg({ ...viaTimeline, deliverableRoots: [] })
  let s = createInitialState(config)
  const emit = (ev) => { s = reduce(s, ev, config, { cwd: CWD, hasGoals: true }) }
  // 建树记录没有 receipt 字段（undefined）
  emit(treeRecord([boardTask('a')], { receipt: undefined, seq: 1 }))
  assert.equal(s.board.trees['board-1'].tasks.a.status, 'active')
  assert.equal(s.boardUpdateSeen, false, '建树无 receipt 不计更新')
  // receipt:null 的空更新不计
  emit(treeRecord([boardTask('a')], { receipt: null, seq: 2 }))
  assert.equal(s.boardUpdateSeen, false, 'receipt:null 不计更新')
  // 实质更新：receipt 为非空对象
  emit(treeRecord([boardTask('a', { status: 'done', done: [1, 1], note: 'ok' })], { receipt: { tasks: ['a'] }, seq: 3 }))
  assert.equal(s.boardUpdateSeen, true)
  assert.deepEqual(s.boardChangedTaskIds, ['a'])
  assert.equal(s.board.trees['board-1'].updatedSeq, 3)
  // select 不置更新标记
  const buildOnly = { receipt: undefined, seq: 1 }
  const s1 = replay([treeRecord([boardTask('a')], buildOnly), { type: 'plugin:timeline/select', seq: 2, data: { treeId: 'board-1' } }], config)
  assert.equal(s1.boardUpdateSeen, false)
  // import 折叠进镜像但不算实质更新
  const s2 = replay([treeRecord([boardTask('a')], buildOnly), { type: 'plugin:timeline/import', seq: 2, data: { tree: { id: 'imp', title: '导入', tasks: [boardTask('i')] }, callId: 'c2' } }], config)
  assert.equal(s2.boardUpdateSeen, false)
  assert.equal(s2.board.activeTreeId, 'imp')
  const s3 = replay([treeRecord([boardTask('a')], buildOnly), { type: 'plugin:timeline/remove', seq: 2, data: { treeId: 'board-1' } }], config)
  assert.equal(s3.boardUpdateSeen, false)
  assert.equal(s3.board.activeTreeId, null)
})

test('board 镜像：report 模式仍折叠镜像但不累计更新标记与变更卡 id', () => {
  const config = cfg({ checkpointSource: 'report', deliverableRoots: [] })
  const s = replay([treeRecord([boardTask('a', { status: 'done', done: [1, 1], note: 'ok' })], { receipt: { tasks: ['a'] }, seq: 1 })], config)
  assert.equal(s.board.trees['board-1'].tasks.a.status, 'done')
  assert.equal(s.boardUpdateSeen, false)
  assert.deepEqual(s.boardChangedTaskIds, [])
})

test('resetCycle 清本轮字段但保留 board/delivered；sawEffectiveDelivery 同时清 boardUpdateSeen 与 boardChangedTaskIds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-board-cycle-'))
  try {
    let hash = 'h0'
    const h = makeHarness({ ...viaTimeline, firstCheckpointSteps: 4, repeatIntervalSteps: 5, maxStepsPerTurn: 100, maxBarrenCheckpoints: 9, deliverableRoots: [dir], ignoredRoots: [] }, { cwd: dir, inspectFile: () => ({ kind: 'file', hash }) })
    const writeStep = (step, callId, baseline, after) => {
      hash = after
      h.stepStart(1, step)
      h.emit(INTERNAL.WRITE_INTENT, { callId, path: path.join(dir, 'd.js'), tool: 'write', baseline, turn: 1, step })
      h.toolCall(1, step, callId, 'write', { file_path: 'd.js' })
      h.toolResult(1, step, callId, { id: `res-${callId}` })
      h.stepEnd(1, step)
    }
    const key = pathKey(path.join(dir, 'd.js'))
    // 第一周期：有效交付写入 m1
    writeStep(1, 'w1', { kind: 'missing' }, 'm1')
    assert.deepEqual(h.state.delivered[key], ['m1'])
    // 实质更新：done 卡变动 → boardUpdateSeen 与 changedTaskIds 记入
    h.emit('plugin:timeline/tree', treeRecord([boardTask('a', { status: 'done', done: [1, 1], note: 'ok' })], { receipt: { tasks: ['a'] }, seq: 10 }).data)
    assert.equal(h.state.boardUpdateSeen, true)
    assert.deepEqual(h.state.boardChangedTaskIds, ['a'])
    // 下一有效交付开启新周期：两个字段一并清空，board 与 delivered 保留，delivered 只追加
    writeStep(2, 'w2', { kind: 'file', hash: 'm1' }, 'm2')
    assert.equal(h.state.boardUpdateSeen, false)
    assert.deepEqual(h.state.boardChangedTaskIds, [])
    assert.ok(h.state.board.trees['board-1'])
    assert.deepEqual(h.state.delivered[key], ['m1', 'm2'])
    // 回退到已见哈希不算有效交付，不写入 delivered
    writeStep(3, 'w3', { kind: 'file', hash: 'm2' }, 'm1')
    assert.deepEqual(h.state.delivered[key], ['m1', 'm2'])
    assert.ok(h.state.lastSettlement.nonSettled.some(x => x.reason === 'seen-hash-rollback'))
    // 同哈希重复不追加
    writeStep(4, 'w4', { kind: 'file', hash: 'm1' }, 'm1')
    assert.deepEqual(h.state.delivered[key], ['m1', 'm2'])
    // resetCycle（真实用户消息）：board/delivered 保留，本轮字段清零
    h.emit('user/message', { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })
    assert.equal(h.state.boardUpdateSeen, false)
    assert.deepEqual(h.state.boardChangedTaskIds, [])
    assert.equal(h.state.lastBoardAudit, null)
    assert.ok(h.state.board.trees['board-1'])
    assert.deepEqual(h.state.delivered[key], ['m1', 'm2'])
    assert.equal(h.state.deliveredRecovered, true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('decideBoardCheckpoint：优先级、开关降级与 barrenOutcome 阈值', () => {
  const config = normalizeConfig({ mode: 'enforce', checkpointSource: 'timeline', maxStepsPerTurn: 30, maxCheckpointsPerTurn: 8, maxBarrenCheckpoints: 2, pauseOnMissedCommitment: true, pauseOnNeedUser: true, pauseOnMissingReport: true })
  const audit = (over = {}) => ({ enabled: true, declaredDone: [], verifiedDone: [], unverifiedDone: [], unverifiableDone: [], backedActive: [], blocked: [], paused: [], ...over })
  const base = { barrenStreak: 0, stallStreak: 0, stepsSinceProgress: 1, checkpointCount: 1, boardChangedTaskIds: [] }
  const missItem = { id: 'k', title: '卡片K', target: 'a.md', reason: 'missing' }
  // 硬上限最先
  assert.equal(decideBoardCheckpoint({ ...base, stepsSinceProgress: 30 }, config, audit({ unverifiedDone: [missItem] }), false).pauseReason, 'max-steps')
  assert.equal(decideBoardCheckpoint({ ...base, checkpointCount: 8 }, config, audit({ paused: [{ id: 'p', title: 'P', note: 'n' }] }), true).pauseReason, 'max-checkpoints')
  // missed-commitment 先于 paused/blocked/缺更新
  const miss = decideBoardCheckpoint({ ...base, boardChangedTaskIds: ['k'] }, config, audit({ unverifiedDone: [missItem], paused: [{ id: 'p', title: 'P', note: '停' }] }), false)
  assert.equal(miss.pauseReason, 'missed-commitment')
  assert.match(miss.detail, /卡片K.*a\.md.*missing/)
  // 开关关闭：降级为 barren 计数并保留 detail；到达上限判 barren 并带回 barrenStreak
  const offCommit = normalizeConfig({ ...config, pauseOnMissedCommitment: false })
  const d1 = decideBoardCheckpoint(base, offCommit, audit({ unverifiedDone: [missItem] }), false)
  assert.equal(d1.pauseReason, null)
  assert.equal(d1.barrenStreak, 1)
  assert.equal(d1.stallStreak, 0)
  assert.match(d1.detail, /未兑现/)
  const d2 = decideBoardCheckpoint({ ...base, barrenStreak: 1 }, offCommit, audit({ unverifiedDone: [missItem] }), false)
  assert.equal(d2.pauseReason, 'barren')
  assert.equal(d2.barrenStreak, 2)
  assert.match(d2.detail, /barrenStreak=2 >= 2.*未兑现/)
  // paused 命中 changedTaskIds → stalled；未命中则忽略
  assert.equal(decideBoardCheckpoint({ ...base, boardChangedTaskIds: ['p'] }, config, audit({ paused: [{ id: 'p', title: 'P', note: '等数据' }] }), true).pauseReason, 'stalled')
  const ignoredOld = decideBoardCheckpoint(base, config, audit({ paused: [{ id: 'old', title: '旧', note: '旧停' }] }), true)
  assert.equal(ignoredOld.pauseReason, null)
  assert.equal(ignoredOld.barrenStreak, 1)
  // blocked 命中：pauseOnNeedUser=true → need-user；false → 降级 barren 保留 detail
  const blk = decideBoardCheckpoint({ ...base, boardChangedTaskIds: ['b'] }, config, audit({ blocked: [{ id: 'b', title: 'B', note: '请选方案' }] }), true)
  assert.equal(blk.pauseReason, 'need-user')
  assert.equal(blk.detail, '请选方案')
  const offNeed = decideBoardCheckpoint({ ...base, boardChangedTaskIds: ['b'] }, normalizeConfig({ ...config, pauseOnNeedUser: false }), audit({ blocked: [{ id: 'b', title: 'B', note: '请选方案' }] }), true)
  assert.equal(offNeed.pauseReason, null)
  assert.equal(offNeed.barrenStreak, 1)
  assert.equal(offNeed.detail, '请选方案')
  // 缺更新：默认 missing-board-update；开关关闭 → barren 并保留 detail；有更新无问题 → barren 计数
  assert.equal(decideBoardCheckpoint(base, config, audit(), false).pauseReason, 'missing-board-update')
  const offMissing = decideBoardCheckpoint(base, normalizeConfig({ ...config, pauseOnMissingReport: false }), audit(), false)
  assert.equal(offMissing.pauseReason, null)
  assert.equal(offMissing.barrenStreak, 1)
  assert.match(offMissing.detail, /receipt/)
  const barren = decideBoardCheckpoint({ ...base, barrenStreak: 1 }, config, audit(), true)
  assert.equal(barren.pauseReason, 'barren')
  assert.equal(barren.barrenStreak, 2)
  // 未达到阈值：顺延，stallStreak 清 0
  const ok = decideBoardCheckpoint({ ...base, barrenStreak: 0, stallStreak: 1 }, config, audit(), true)
  assert.deepEqual(ok, { pauseReason: null, barrenStreak: 1, stallStreak: 0 })
  // 未达标且开关保持默认：missed-commitment 直接返回不再计 barren
  assert.deepEqual(decideBoardCheckpoint(base, config, audit({ unverifiedDone: [{ id: 'k', title: 'K', target: 't', reason: 'empty' }] }), true), { pauseReason: 'missed-commitment', detail: '未兑现：K（t，empty）' })
})

test('timeline 检查点：无实质更新 → missing-board-update；有更新按 barren 计数；lastSettlement.board 字段齐全', () => {
  const env = { cwd: CWD, hasGoals: true, inspectFile: () => ({ kind: 'file', hash: 'h1' }) }
  const config = cfg({ ...viaTimeline, firstCheckpointSteps: 1, repeatIntervalSteps: 2, maxStepsPerTurn: 50, maxCheckpointsPerTurn: 10, maxBarrenCheckpoints: 4, deliverableRoots: [] })
  // 周期1：没有更新记录 → missing-board-update（enforce）
  let s = createInitialState(config)
  let seq = 0
  const ev = (type, data) => { seq += 1; s = reduce(s, { type, seq, time: seq, data }, config, env) }
  ev('step/start', { turn: 1, step: 1 }); ev('step/end', { turn: 1, step: 1 })
  assert.equal(s.pendingCheckpoint, true)
  ev('step/start', { turn: 1, step: 2 })
  assert.equal(s.inCheckpointStep, true)
  ev('step/end', { turn: 1, step: 2 })
  assert.equal(s.pendingPause.reason, 'missing-board-update')
  assert.equal(s.lastSettlement.board.updated, false)
  assert.equal(s.lastSettlement.board.enabled, false)
  assert.deepEqual(s.lastSettlement.board.verifiedDone, [])
  assert.equal(s.observations.boardCheckpoints, 1)
  // 周期2（report 复核）：有实质更新、无 done 卡 → 正常 barren 计数并顺延
  const reportCfg = normalizeConfig({ ...config, mode: 'report' })
  let s2 = createInitialState(reportCfg)
  seq = 0
  const ev2 = (type, data) => { seq += 1; s2 = reduce(s2, { type, seq, time: seq, data }, reportCfg, env) }
  ev2('step/start', { turn: 1, step: 1 }); ev2('step/end', { turn: 1, step: 1 })
  ev2('step/start', { turn: 1, step: 2 })
  ev2('plugin:timeline/tree', treeRecord([boardTask('a', { status: 'active', details: 'target: a.txt' })], { receipt: { tasks: ['a'] }, seq }).data)
  ev2('step/end', { turn: 1, step: 2 })
  assert.equal(s2.pendingPause, null)
  assert.equal(s2.wouldPauseLog.length, 0)
  assert.equal(s2.barrenStreak, 1)
  assert.equal(s2.boardUpdateSeen, false, '结算后清更新标记')
  assert.deepEqual(s2.boardChangedTaskIds, [])
  assert.equal(s2.lastSettlement.board.updated, true)
  assert.equal(s2.lastBoardAudit.enabled, false)
  assert.deepEqual(Object.keys(s2.lastSettlement.board).sort(), ['backedActive', 'blocked', 'changedTaskIds', 'declaredDone', 'enabled', 'paused', 'unverifiableDone', 'unverifiedDone', 'updated', 'verifiedDone'])
  assert.deepEqual(s2.lastSettlement.board.changedTaskIds, ['a'])
})

test('timeline 检查点：done 卡虚报 → missed-commitment；有效交付后 → verifiedDone；重启降级 → unverifiableDone 不暂停', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-escape-board-verify-'))
  try {
    const file = path.join(dir, 'out.txt')
    fs.writeFileSync(file, 'done-content')
    const realHash = () => inspectFileForProgress(file, 1048576).hash
    const env = { cwd: dir, hasGoals: true, inspectFile: (abs, c) => inspectFileForProgress(abs, c.maxHashFileBytes) }
    const baseCfg = { ...viaTimeline, mode: 'enforce', firstCheckpointSteps: 2, repeatIntervalSteps: 2, maxStepsPerTurn: 50, maxBarrenCheckpoints: 4, deliverableRoots: [dir], ignoredRoots: [] }
    const doneTasks = [boardTask('k', { status: 'done', done: [1, 1], note: '完成', details: 'target: out.txt' })]
    // firstCheckpointSteps=2：无交付时第 1、2 步为普通步（第 2 步结束置 pendingCheckpoint），第 3 步是检查点步；
    // writeFirst=true 时第 1 步先做一次有效交付，计数清零后检查点顺延到第 4 步。
    const run = (config, runEnv, { writeFirst = false } = {}) => {
      let s = createInitialState(config)
      let seq = 0
      const ev = (type, data) => { seq += 1; s = reduce(s, { type, seq, time: seq, data }, config, runEnv) }
      ev('step/start', { turn: 1, step: 1 })
      if (writeFirst) {
        ev(INTERNAL.WRITE_INTENT, { callId: 'w1', path: file, tool: 'write', baseline: { kind: 'missing' }, turn: 1, step: 1 })
        ev('tool/call', { turn: 1, step: 1, callId: 'w1', name: 'write', arguments: '{}' })
        ev('tool/result', { turn: 1, step: 1, message: { id: 'r1', role: 'tool', toolCallId: 'w1', content: [], isError: false } })
      }
      ev('step/end', { turn: 1, step: 1 })
      const checkpointStep = writeFirst ? 4 : 3
      for (let n = 2; n < checkpointStep; n += 1) { ev('step/start', { turn: 1, step: n }); ev('step/end', { turn: 1, step: n }) }
      ev('step/start', { turn: 1, step: checkpointStep })
      assert.equal(s.inCheckpointStep, true, '应进入检查点步')
      ev('plugin:timeline/tree', treeRecord(doneTasks, { receipt: { tasks: ['k'] }, seq }).data)
      ev('step/end', { turn: 1, step: checkpointStep })
      return s
    }
    // 未写任何文件就声明 done → not-attributable → missed-commitment
    const bad = run(normalizeConfig(baseCfg), env)
    assert.equal(bad.pendingPause.reason, 'missed-commitment')
    assert.match(bad.pendingPause.detail, /out\.txt.*not-attributable/)
    assert.deepEqual(bad.lastSettlement.board.unverifiedDone.map(x => x.id), ['k'])
    assert.deepEqual(bad.lastSettlement.board.declaredDone, ['k'])
    assert.deepEqual(bad.lastSettlement.board.verifiedDone, [])
    // 第 1 步经 write intent 有效交付该文件：delivered 记入真实哈希；检查点步 done 卡命中 → verifiedDone，不暂停
    const good = run(normalizeConfig(baseCfg), env, { writeFirst: true })
    assert.notEqual(good.delivered[pathKey(file)], undefined)
    assert.ok(good.delivered[pathKey(file)].includes(realHash()))
    assert.equal(good.pendingPause, null)
    assert.deepEqual(good.lastSettlement.board.verifiedDone, ['k'])
    assert.deepEqual(good.lastSettlement.board.unverifiedDone, [])
    assert.equal(good.barrenStreak, 1)
    // 重启/重载：回放期（env.replaying=true 或 deliveredRecovered=false 且 delivered 为空）→ unverifiableDone，不暂停
    const degradedState = { ...createInitialState(normalizeConfig(baseCfg)), deliveredRecovered: false }
    let s = degradedState
    let seq = 100
    const ev = (type, data) => { seq += 1; s = reduce(s, { type, seq, time: seq, data }, normalizeConfig(baseCfg), env) }
    ev('step/start', { turn: 1, step: 1 }); ev('step/end', { turn: 1, step: 1 })
    ev('step/start', { turn: 1, step: 2 }); ev('step/end', { turn: 1, step: 2 })
    ev('step/start', { turn: 1, step: 3 })
    ev('plugin:timeline/tree', treeRecord(doneTasks, { receipt: { tasks: ['k'] }, seq }).data)
    ev('step/end', { turn: 1, step: 3 })
    assert.equal(s.pendingPause, null, '重启后失败核验只提示不暂停')
    assert.deepEqual(s.lastSettlement.board.unverifiableDone.map(x => x.id), ['k'])
    assert.deepEqual(s.lastSettlement.board.unverifiedDone, [])
    assert.equal(s.lastSettlement.board.unverifiableDone[0].reason, 'unverified-after-restart')
    // 判定用 recovered = env.replaying !== true && state.deliveredRecovered !== false
    assert.equal(s.lastBoardAudit.unverifiableDone.length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
