/**
 * i18n 纯函数测试：检查点文案按模式/开关/语言条件化，规则段与压缩提醒解析。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../lib/config.js'
import {
  checkpointText, boardCheckpointText, resolveRules, resolveCompactionReminder, DEFAULT_RULES_ZH, DEFAULT_RULES_EN,
  COMPACTION_REMINDER_ZH, COMPACTION_REMINDER_EN,
} from '../lib/i18n.js'

function baseConfig(overrides = {}) {
  return normalizeConfig({
    mode: 'enforce', deliverableRoots: ['src'], ignoredRoots: [], ...overrides,
  })
}

function baseState(overrides = {}) {
  return {
    stepsSinceProgress: 3, checkpointCount: 0, barrenStreak: 1, stallStreak: 0,
    turnKind: 'user', commitment: null, ...overrides,
  }
}

test('checkpointText 默认文案：中文与英文均给出检查点结构且逐行对齐', () => {
  const config = baseConfig()
  const state = baseState()
  const zh = checkpointText(config, 'zh', state, true, { hasGoals: true })
  const en = checkpointText(config, 'en', state, true, { hasGoals: true })
  assert.match(zh, /【loop-escape 自检检查点】/)
  assert.match(zh, /第 1 个检查点；已连续 3 个模型步骤/)
  assert.match(zh, /进展统计已启用/)
  assert.match(zh, /loop_escape_report 恰好一次/)
  assert.match(zh, /enforce 模式下缺报或校验失败会暂停/)
  assert.doesNotMatch(zh, /report 模式/)
  assert.doesNotMatch(zh, /goal 轮拦截未启用/)
  assert.match(en, /\[loop-escape self-check checkpoint\]/)
  assert.match(en, /checkpoint step #1; 3 consecutive model steps/)
  assert.match(en, /Deliverable tracking is enabled/)
  assert.match(en, /A missing or invalid report pauses the turn in enforce mode/)
  assert.doesNotMatch(en, /Mode is report/)
  assert.doesNotMatch(en, /Goal-round interception is disabled/)
  const zhLines = zh.split('\n')
  const enLines = en.split('\n')
  assert.equal(zhLines.length, 14)
  assert.equal(enLines.length, zhLines.length, '英文应逐条成行并与中文行数对齐')
  assert.ok(enLines.every(line => line.length > 0 && line.length < 260), '英文不应存在超长整段行')
})

test('checkpointText 中英文明确列出报告必填字段、非空字符串与 invalid arguments 语义', () => {
  const config = baseConfig()
  const state = baseState()
  const zh = checkpointText(config, 'zh', state, true, { hasGoals: true })
  const en = checkpointText(config, 'en', state, true, { hasGoals: true })
  assert.match(zh, /evidence.*每项.*ref.*claim.*changesKnownConclusion.*非空字符串/)
  assert.match(zh, /只给 ref 会报 invalid arguments/)
  assert.match(zh, /decisions.*每项.*topic.*classification/)
  assert.match(zh, /design_decision.*choice.*reason/)
  assert.match(zh, /nextAction.*summary.*必填/)
  assert.match(zh, /new_evidence.*nextAction\.check/)
  assert.match(zh, /会话 cwd 内.*deliverableRoots.*普通文件相对路径.*目录、边界外路径与 ~ 写法会被拒绝/)
  assert.match(en, /evidence is an array.*ref, claim and changesKnownConclusion.*non-empty string/)
  assert.match(en, /only ref fails with invalid arguments/)
  assert.match(en, /decisions is an array.*topic and classification.*fact_unknown or design_decision/)
  assert.match(en, /design_decision also requires non-empty choice and reason/)
  assert.match(en, /nextAction is an object whose summary is required/)
  assert.match(en, /For new_evidence.*regular file inside cwd.*deliverableRoots.*directories.*~ are rejected.*nextAction\.check/)
})

test('checkpointText deliveryConfigured=false：两种语言均说明进展统计未启用', () => {
  const config = baseConfig({ deliverableRoots: [] })
  const zh = checkpointText(config, 'zh', baseState(), true, { hasGoals: true })
  const en = checkpointText(config, 'en', baseState(), true, { hasGoals: true })
  assert.match(zh, /进展统计未启用/)
  assert.doesNotMatch(zh, /进展统计已启用/)
  assert.match(en, /Progress tracking is NOT enabled/)
  assert.doesNotMatch(en, /Deliverable tracking is enabled/)
  // 参数 deliveryConfigured=false 即使配置了 roots 也按未启用处理
  const forced = checkpointText(baseConfig(), 'zh', baseState(), false)
  assert.match(forced, /进展统计未启用/)
})

test('checkpointText 承诺行：pauseOnMissedCommitment=true 称暂停，false 称只提醒不暂停且不接受续期', () => {
  const commitment = { displayPath: 'src/out.ts', targetPath: 'src/out.ts' }
  const state = baseState({ commitment })
  const onZh = checkpointText(baseConfig({ pauseOnMissedCommitment: true }), 'zh', state)
  const onEn = checkpointText(baseConfig({ pauseOnMissedCommitment: true }), 'en', state)
  assert.match(onZh, /src\/out\.ts.*将按到期判定暂停而不是续期/)
  assert.match(onEn, /src\/out\.ts.*pause instead of renewal/)
  const offCfg = baseConfig({ pauseOnMissedCommitment: false })
  const offZh = checkpointText(offCfg, 'zh', state)
  const offEn = checkpointText(offCfg, 'en', state)
  assert.match(offZh, /src\/out\.ts/)
  assert.match(offZh, /只提醒不暂停/)
  assert.match(offZh, /不接受新续期/)
  assert.doesNotMatch(offZh, /将按到期判定暂停/)
  assert.match(offEn, /does not pause/)
  assert.match(offEn, /does not accept renewal/)
  assert.doesNotMatch(offEn, /pause instead of renewal/)
})

test('checkpointText 缺报行：pauseOnMissingReport=false 称只提醒不暂停；report 模式说明仍保留', () => {
  const offCfg = baseConfig({ pauseOnMissingReport: false })
  const offZh = checkpointText(offCfg, 'zh', baseState())
  const offEn = checkpointText(offCfg, 'en', baseState())
  assert.match(offZh, /只提醒、不暂停/)
  assert.doesNotMatch(offZh, /enforce 模式下缺报或校验失败会暂停/)
  assert.match(offEn, /does not pause the turn \(pauseOnMissingReport=false\)/)
  assert.doesNotMatch(offEn, /pauses the turn in enforce mode/)
  const reportZh = checkpointText(baseConfig({ mode: 'report', pauseOnMissingReport: false }), 'zh', baseState())
  const reportEn = checkpointText(baseConfig({ mode: 'report', pauseOnMissingReport: false }), 'en', baseState())
  assert.match(reportZh, /report 模式（只收报告，不暂停）/)
  assert.match(reportZh, /只提醒、不暂停/)
  assert.match(reportEn, /Mode is report \(collect-only, no pause\)/)
  assert.match(reportEn, /does not pause the turn \(pauseOnMissingReport=false\)/)
})

test('checkpointText goalReminderOnly：pauseGoalRounds=false 或 hasGoals=false 均提示只提醒不暂停', () => {
  const state = baseState({ turnKind: 'goal' })
  for (const [label, cfg, env] of [
    ['pauseGoalRounds=false', baseConfig({ pauseGoalRounds: false }), { hasGoals: true }],
    ['hasGoals=false', baseConfig({ pauseGoalRounds: true }), { hasGoals: false }],
  ]) {
    const zh = checkpointText(cfg, 'zh', state, true, env)
    const en = checkpointText(cfg, 'en', state, true, env)
    assert.match(zh, /goal 轮拦截未启用：当前只提醒，不暂停 goal/, label)
    assert.match(en, /Goal-round interception is disabled/, label)
    assert.equal(zh.split('\n').at(-1), 'goal 轮拦截未启用：当前只提醒，不暂停 goal。', label)
  }
  // goal 轮但开关开启且 goals 可用时不输出该行
  const active = checkpointText(baseConfig({ pauseGoalRounds: true }), 'zh', state, true, { hasGoals: true })
  assert.doesNotMatch(active, /goal 轮拦截未启用/)
  // 非 goal 轮即使 hasGoals=false 也不输出
  const userTurn = checkpointText(baseConfig(), 'zh', baseState(), true, { hasGoals: false })
  assert.doesNotMatch(userTurn, /goal 轮拦截未启用/)
})

test('resolveRules 默认中英文与 rulesText 覆盖；压缩提醒按语言解析', () => {
  assert.equal(resolveRules({ prompt: {} }, 'zh'), DEFAULT_RULES_ZH + '\n')
  assert.equal(resolveRules({ prompt: {} }, 'en'), DEFAULT_RULES_EN + '\n')
  assert.match(DEFAULT_RULES_ZH, /^## 收敛规则（实现类任务）/)
  assert.match(DEFAULT_RULES_EN, /^## Convergence rules \(implementation tasks\)/)
  assert.equal(resolveRules({ prompt: { rulesText: '  CUSTOM  \n' } }, 'en'), '  CUSTOM\n')
  assert.equal(resolveRules({ prompt: { rulesText: '   ' } }, 'en'), DEFAULT_RULES_EN + '\n')
  assert.equal(resolveCompactionReminder('zh'), COMPACTION_REMINDER_ZH)
  assert.equal(resolveCompactionReminder('en'), COMPACTION_REMINDER_EN)
})

test('boardCheckpointText：中英文结构、首行 target 指令、每卡上限与 report 附句', () => {
  const config = baseConfig({ checkpointSource: 'timeline', boardMaxTargetsPerTask: 5, mode: 'report' })
  const state = baseState({ checkpointCount: 2, stepsSinceProgress: 12, lastBoardAudit: null })
  const zh = boardCheckpointText(config, 'zh', state, true)
  const en = boardCheckpointText(config, 'en', state, true)
  assert.match(zh, /^【loop-escape 看板检查点】/)
  assert.match(en, /^\[loop-escape board checkpoint\]/)
  assert.match(zh, /第 3 个检查点/)
  assert.match(en, /checkpoint step #3/)
  assert.match(zh, /连续 12 个模型步骤/)
  assert.match(en, /12 consecutive model steps/)
  assert.match(zh, /timeline_tasks/)
  assert.match(zh, /details 首行 target: 相对路径/)
  assert.match(en, /target: <relative path> on the first line/)
  assert.match(zh, /每卡最多 5 个/)
  assert.match(en, /at most 5 target/)
  assert.match(zh, /没有 target: 的卡只做展示/)
  assert.match(zh, /首次检查点|尚未结算/)
  assert.match(zh, /硬上限：120 步、8 个检查点、4 个无交付检查点/)
  assert.match(en, /Hard limits: 120 steps, 8 checkpoints, 4 barren checkpoints/)
  assert.match(zh, /当前为 report 模式（只收报告，不暂停）/)
  assert.match(en, /Mode is report \(collect-only, no pause\)/)
  // enforce 无 report 附句
  const enf = boardCheckpointText(baseConfig({ checkpointSource: 'timeline', mode: 'enforce' }), 'zh', state, true)
  assert.ok(!enf.includes('当前为 report 模式'))
})

test('boardCheckpointText：deliverableRoots 为空与 boardVerification=false 均说明未核验，report 附句保留', () => {
  const state = baseState({ lastBoardAudit: null })
  const noRootsZh = boardCheckpointText(baseConfig({ checkpointSource: 'timeline', deliverableRoots: [] }), 'zh', state, false)
  assert.match(noRootsZh, /进展核验未启用：deliverableRoots 留空，卡片状态只展示不核验/)
  assert.ok(!noRootsZh.includes('进展核验已启用'))
  const noRootsEn = boardCheckpointText(baseConfig({ checkpointSource: 'timeline', deliverableRoots: [] }), 'en', state, false)
  assert.match(noRootsEn, /Progress verification is NOT enabled: deliverableRoots is empty/)
  const offZh = boardCheckpointText(baseConfig({ checkpointSource: 'timeline', boardVerification: false }), 'zh', state, true)
  assert.match(offZh, /看板核验已关闭（boardVerification=false）/)
})

test('boardCheckpointText：lastBoardAudit 非空时列出未兑现/重启不可核验/阻塞/暂停与已确认数量', () => {
  const audit = {
    enabled: true, declaredDone: ['k1', 'k2', 'k3', 'k4'], verifiedDone: ['k1', 'k2'],
    unverifiedDone: [{ id: 'k3', title: '实现模块', target: 'src/a.js', reason: 'missing' }],
    unverifiableDone: [{ id: 'k4', title: '旧卡', target: 'src/b.js', reason: 'unverified-after-restart' }],
    backedActive: ['a1'],
    blocked: [{ id: 'b1', title: '待选方案', note: '缺少用户选择' }],
    paused: [{ id: 'p1', title: '等数据', note: '接口未就绪' }],
  }
  const state = baseState({ lastBoardAudit: audit })
  const zh = boardCheckpointText(baseConfig({ checkpointSource: 'timeline', mode: 'report' }), 'zh', state, true)
  assert.match(zh, /核验开/)
  assert.match(zh, /已确认 done 2 张，未兑现 1 张，重启后无法核验 1 张，blocked 1 张，paused 1 张/)
  assert.match(zh, /已确认交付的卡片：k1、k2/)
  assert.match(zh, /有据可查的进行中卡片：a1/)
  assert.match(zh, /未兑现的卡片：k3「实现模块」 目标 src\/a\.js（文件缺失）/)
  assert.match(zh, /重启后无法核验（仅提示，不参与暂停）：k4「旧卡」 目标 src\/b\.js/)
  assert.match(zh, /blocked 卡片：b1「待选方案」：缺少用户选择/)
  assert.match(zh, /paused 卡片：p1「等数据」：接口未就绪/)
  assert.match(zh, /当前为 report 模式（只收报告，不暂停）/)
  const en = boardCheckpointText(baseConfig({ checkpointSource: 'timeline' }), 'en', state, true)
  assert.match(en, /Unverified done cards: k3「实现模块」 target=src\/a\.js \(missing\)/)
  assert.match(en, /Unverifiable after restart \(informational only, no pause\): k4「旧卡」 target=src\/b\.js/)
  assert.match(en, /Paused cards: p1「等数据」: 接口未就绪/)
  // enabled=false 时写 verification off，且不出现停用措辞
  const off = boardCheckpointText(baseConfig({ checkpointSource: 'timeline' }), 'zh', baseState({ lastBoardAudit: { ...audit, enabled: false } }), true)
  assert.match(off, /核验关/)
})
