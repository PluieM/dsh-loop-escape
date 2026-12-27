/** 内置中英文案与用户覆盖解析（纯函数）。 */

export const DEFAULT_RULES_ZH = [
  '## 收敛规则（实现类任务）',
  '',
  '- 开工即指明首个交付位置：要改哪个文件或目录、交付什么。范围开放时先向用户确认范围，不把“顺便补一下”扩成无边界调查。',
  '- 事实未知可查；设计取舍不是事实未知：多个可行方案且选错可回退时，按最小改动、最保守的默认值当场拍板，并写进决策记录。只有涉及不可逆后果、需求冲突、验收标准或用户明确偏好时才向用户提问；一次只问最关键的一个。',
  '- 一旦拍板，不再重开同一设计问题；后续证据若要推翻，必须指出哪条旧结论为假。',
  '- 压缩后先读决策记录与已查证事实并直接复用；只有路径、行号、版本、配置值等易漂移状态在引用前刷新一次。压缩摘要里写“待定”的条目，要么转成带默认值的决定，要么转为向用户的提问，不得原样带入下一段调查。',
  '- 未变更文件的重复读取不是新证据；继续取证前先说明上次结论哪里不足、这次要消除哪一项不确定。',
  '- 写自检报告、写决策记录、改任务板、探针写入都不算交付进展；只有可归属的交付路径真实改动才算。',
  '- 子代理回报只作输入，由主代理一次性取舍落盘；其保留意见不构成重开同一调查的理由。',
].join('\n')

export const DEFAULT_RULES_EN = [
  '## Convergence rules (implementation tasks)',
  '',
  '- Name the first delivery location up front: which file or directory you will change, and what you will deliver. If scope is open, ask the user to bound it first; do not turn a "while you are at it" into an open-ended investigation.',
  '- Facts unknown can be checked. Design trade-offs are not fact-unknown: when several options work and a wrong pick is reversible, choose the smallest, most conservative default immediately and record it in the decision log. Ask the user only about irreversible consequences, conflicting requirements, acceptance criteria, or explicit preferences; ask one key question at a time.',
  '- Once decided, do not reopen the same design question; later evidence that overturns it must name which earlier conclusion is false.',
  '- After compaction, read the decision log and verified facts first and reuse them directly; refresh only volatile state (paths, line numbers, versions, config values) before citing it. A "pending" item left in a summary must become a decision with a default, or a question to the user; do not carry it unchanged into the next investigation.',
  '- Re-reading an unchanged file is not new evidence; before more investigation, say what the last conclusion lacked and which uncertainty this step removes.',
  '- Self-check reports, decision records, task-board edits and probe writes are not delivery progress; only real changes under attributable delivery paths count.',
  '- Subagent reports are input only; the main agent adjudicates once and records the result. Reservations in a report are not a reason to reopen the same investigation.',
].join('\n')

export const COMPACTION_REMINDER_ZH = '上下文已完成替换型压缩。先复用决策记录与已查证事实，直接接着做；只有路径、行号、版本、配置值等易漂移状态在引用前刷新一次。压缩摘要中标为“待定”的设计取舍，要当场给出带默认值的决定或改为向用户提问，不得原样带入下一段调查。压缩不清零步数与自检计数。'
export const COMPACTION_REMINDER_EN = 'Context was compaction-replaced. Reuse the decision log and verified facts first and continue directly; refresh only volatile state (paths, line numbers, versions, config values) before citing it. A design trade-off marked pending in a summary must become a decision with a default, or a question to the user; do not carry it unchanged into further investigation. Compaction does not reset step or self-check counters.'

/**
 * 解析常驻收敛规则文本：prompt.rulesText 非空白时优先使用用户覆盖文本（去尾部空白并补单个换行）；
 * 否则按 lang 选择内置中/英文规则，返回文本以换行结尾。
 * @param {object} config 已规整的配置对象。
 * @param {'zh'|'en'} lang 有效界面语言。
 * @returns {string}
 */
export function resolveRules(config, lang) {
  const custom = config?.prompt?.rulesText
  if (typeof custom === 'string' && custom.trim() !== '') return custom.trimEnd() + '\n'
  return (lang === 'en' ? DEFAULT_RULES_EN : DEFAULT_RULES_ZH) + '\n'
}

/**
 * 返回压缩后复用提醒文案，按 lang 选择中/英文。
 * @param {'zh'|'en'} lang 有效界面语言。
 * @returns {string}
 */
export function resolveCompactionReminder(lang) {
  return lang === 'en' ? COMPACTION_REMINDER_EN : COMPACTION_REMINDER_ZH
}

/**
 * 构造检查点提示消息：按模式与统计给出结构与客观数字；observe 模式不会调用此处。
 * 统计含连续步数、检查点序号、各类上限、承诺目标、goal 提醒模式；report 模式附加只收报告不暂停说明。
 * 承诺行与缺报行按 pauseOnMissedCommitment / pauseOnMissingReport 条件化（关闭时明确称只提醒不暂停）；
 * goalReminderOnly 在 pauseGoalRounds=false 或 env.hasGoals=false 时成立。
 * 条件项为 null 时被过滤（所有 falsy 项均不进入最终文本）。
 * @param {object} config 已规整的配置对象。
 * @param {'zh'|'en'} lang 有效界面语言。
 * @param {object} state 核心状态机状态。
 * @param {boolean} [deliveryConfigured=true] 调用方对交付根配置的前置判断；
 *   仅当其与 deliverableRoots 非空同时成立时才按已启用提示。
 * @param {{hasGoals?: boolean}} [env={}] 环境信息；hasGoals=false 表示 goals 服务缺失。
 * @returns {string}
 */
function limitsLine(lang, stats) {
  return lang === 'en'
    ? `Hard limits: ${stats.maxSteps} steps, ${stats.maxCheckpoints} checkpoints, ${stats.maxBarren} barren checkpoints, ${stats.noProgressPauseAfter} consecutive no_progress.`
    : `硬上限：${stats.maxSteps} 步、${stats.maxCheckpoints} 个检查点、${stats.maxBarren} 个无交付检查点、连续 ${stats.noProgressPauseAfter} 次 no_progress。`
}

export function checkpointText(config, lang, state, deliveryConfigured = true, env = {}) {
  const configured = deliveryConfigured && config.deliverableRoots?.length > 0
  const pauseOnMissedCommitment = config.pauseOnMissedCommitment !== false
  const pauseOnMissingReport = config.pauseOnMissingReport !== false
  const stats = {
    steps: state.stepsSinceProgress,
    checkpoint: state.checkpointCount + 1,
    nextAfter: config.repeatIntervalSteps,
    maxSteps: config.maxStepsPerTurn,
    maxCheckpoints: config.maxCheckpointsPerTurn,
    barren: state.barrenStreak,
    maxBarren: config.maxBarrenCheckpoints,
    stall: state.stallStreak,
    noProgressPauseAfter: config.noProgressPauseAfter,
    commitment: state.commitment?.displayPath ?? state.commitment?.targetPath ?? null,
    goalReminderOnly: state.turnKind === 'goal' && (config.pauseGoalRounds === false || env?.hasGoals === false),
  }
  const reportOnly = config.mode === 'report'
  const limitsZh = limitsLine('zh', stats)
  const limitsEn = limitsLine('en', stats)
  if (lang === 'en') {
    const lines = [
      '[loop-escape self-check checkpoint]',
      `This is checkpoint step #${stats.checkpoint}; ${stats.steps} consecutive model steps without an attributable effective delivery write.`,
      configured
        ? 'Deliverable tracking is enabled for the configured deliverableRoots.'
        : 'Progress tracking is NOT enabled: deliverableRoots is empty, so no write counts as progress and commit_write is unavailable.',
      stats.commitment
        ? (pauseOnMissedCommitment
            ? `Outstanding commitment target: ${stats.commitment}. An unrelated write does not clear it; a missing target at this checkpoint means pause instead of renewal.`
            : `Outstanding commitment target: ${stats.commitment}. An unrelated write does not clear it; pauseOnMissedCommitment=false, so a missing target only reminds and does not pause, and does not accept renewal.`)
        : null,
      'Before this step ends, call loop_escape_report exactly once with evidence, decisions, outcome and nextAction.',
      'evidence is an array of items; each item MUST include ref, claim and changesKnownConclusion as three non-empty strings (not just ref; only ref fails with invalid arguments).',
      'decisions is an array of items; each item MUST include non-empty topic and classification (fact_unknown or design_decision); design_decision also requires non-empty choice and reason.',
      'nextAction is an object whose summary is required and must be a non-empty string.',
      'outcome must be one of new_evidence | commit_write | need_user | no_progress | stalled.',
      'For new_evidence, cite a real call/result ID from this period or an existing regular file inside cwd (or deliverableRoots if configured; relative path preferred; directories, outside paths and ~ are rejected); put the next check in nextAction.check.',
      'For commit_write, nextAction.targetPath must be the first delivery file inside deliverableRoots (not ignored, not _sandbox, not a decision record) and nextAction.summary must state what you will write.',
      'For need_user, put the single most important question in nextAction.question and do NOT call the blocking ask_user_question in this same step.',
      'For stalled, put where you are stuck and the defaults already fixed in nextAction.blocker.',
      'For no_progress, do not set nextAction.targetPath; only state why continuing unchanged would resolve which uncertainty.',
      pauseOnMissingReport
        ? `A missing or invalid report pauses the turn in enforce mode. ${limitsEn}`
        : `A missing or invalid report does not pause the turn (pauseOnMissingReport=false); it only reminds. ${limitsEn}`,
      reportOnly ? 'Mode is report (collect-only, no pause): this checkpoint is recorded but will not pause or cancel.' : null,
      stats.goalReminderOnly ? 'Goal-round interception is disabled: this checkpoint only reminds, it will not pause the goal.' : null,
    ]
    return lines.filter(Boolean).join('\n')
  }
  const lines = [
    '【loop-escape 自检检查点】',
    `本步是第 ${stats.checkpoint} 个检查点；已连续 ${stats.steps} 个模型步骤没有可归属的有效交付写入。`,
    configured
      ? '进展统计已启用（限于配置的 deliverableRoots）。'
      : '进展统计未启用：deliverableRoots 留空，本插件不结算任何写入进展，commit_write 当前不可用。',
    stats.commitment
      ? (pauseOnMissedCommitment
          ? `当前未兑现承诺目标：${stats.commitment}。无关写入不清除承诺；若到本检查点仍未命中目标，将按到期判定暂停而不是续期。`
          : `当前未兑现承诺目标：${stats.commitment}。无关写入不清除承诺；pauseOnMissedCommitment=false，到期只提醒不暂停，也不接受新续期。`)
      : null,
    '请在本步结束前调用 loop_escape_report 恰好一次，给出 evidence、decisions、outcome、nextAction。',
    'evidence 每项须同时含 ref、claim、changesKnownConclusion 三个非空字符串字段（不是只给 ref；只给 ref 会报 invalid arguments）。',
    'decisions 每项须含非空 topic 与 classification（fact_unknown 或 design_decision）；design_decision 另需非空 choice 与 reason。',
    'nextAction.summary 必填且须为非空字符串。',
    'outcome 只能是 new_evidence | commit_write | need_user | no_progress | stalled。',
    'new_evidence：至少一条本周期内真实存在的调用 ID、结果 ID 或会话 cwd 内（配置了 deliverableRoots 时为其中）已存在的普通文件相对路径，目录、边界外路径与 ~ 写法会被拒绝；并在 nextAction.check 写明下一项决定性检查。',
    'commit_write：nextAction.targetPath 指向 deliverableRoots 内的首个交付文件，不得位于 ignoredRoots、_sandbox 或决策记录；nextAction.summary 写明要写的内容。',
    'need_user：把最关键的一个问题写进 nextAction.question；本步不要同时调用阻塞式 ask_user_question。',
    'stalled：在 nextAction.blocker 写明卡在哪里与已确定的默认值。',
    'no_progress：不得设置 nextAction.targetPath，只说明继续原样调查将消除哪一项不确定。',
    pauseOnMissingReport
      ? `enforce 模式下缺报或校验失败会暂停；${limitsZh}`
      : `pauseOnMissingReport=false：缺报或校验失败只提醒、不暂停；${limitsZh}`,
    reportOnly ? '当前为 report 模式（只收报告，不暂停）：报告会被记录，但不会暂停或取消。' : null,
    stats.goalReminderOnly ? 'goal 轮拦截未启用：当前只提醒，不暂停 goal。' : null,
  ]
  return lines.filter(Boolean).join('\n')
}

/**
 * 交付物看板检查点提示（timeline 模式）。结构与 checkpointText 一致：按语言拼行、过滤空项。
 * 只读 state.lastBoardAudit（上一次结算的核验结果，首次为 null）；observe 模式不调用。
 * @param {object} config 已规整的配置对象。
 * @param {'zh'|'en'} lang 有效界面语言。
 * @param {object} state 核心状态机状态。
 * @param {boolean} [deliveryConfigured=true] deliverableRoots 是否非空。
 * @returns {string}
 */
export function boardCheckpointText(config, lang, state, deliveryConfigured = true) {
  const configured = deliveryConfigured && (config.deliverableRoots?.length ?? 0) > 0
  const verificationEnabled = configured && config.boardVerification !== false
  const stats = {
    steps: state.stepsSinceProgress,
    checkpoint: (state.checkpointCount ?? 0) + 1,
    nextAfter: config.repeatIntervalSteps,
    maxSteps: config.maxStepsPerTurn,
    maxCheckpoints: config.maxCheckpointsPerTurn,
    maxBarren: config.maxBarrenCheckpoints,
    noProgressPauseAfter: config.noProgressPauseAfter,
  }
  const reportOnly = config.mode === 'report'
  const maxTargets = config.boardMaxTargetsPerTask ?? 8
  const audit = state.lastBoardAudit && typeof state.lastBoardAudit === 'object' ? state.lastBoardAudit : null
  const label = (item) => `${item.id}${item.title && item.title !== item.id ? `「${item.title}」` : ''}`
  const reasonZh = { 'outside-roots': '在交付根外', ignored: '被忽略', missing: '文件缺失', empty: '文件为空', 'too-large': '超过哈希上限', unreadable: '无法读取', 'not-a-file': '不是普通文件', 'not-attributable': '非本会话有效交付写入' }
  const reasonEn = { 'outside-roots': 'outside deliverableRoots', ignored: 'ignored', missing: 'missing', empty: 'empty', 'too-large': 'exceeds maxHashFileBytes', unreadable: 'unreadable', 'not-a-file': 'not a regular file', 'not-attributable': 'not an attributable delivery write of this session' }
  if (lang === 'en') {
    const lines = [
      '[loop-escape board checkpoint]',
      `This is checkpoint step #${stats.checkpoint}; ${stats.steps} consecutive model steps without an attributable effective delivery write.`,
      !configured
        ? 'Progress verification is NOT enabled: deliverableRoots is empty; card status is shown only and not verified.'
        : (config.boardVerification === false
            ? 'Board verification is disabled (boardVerification=false): card status is shown only and not verified.'
            : 'Board verification is enabled for the configured deliverableRoots.'),
      `Before this step ends, update the board with timeline_tasks${stats.checkpoint > 1 ? '' : ' (call timeline_pull to read the current tree first)'}.`,
      `To have a card verified, put target: <relative path> on the first line of the card's details and mark the card done only after the file is delivered; at most ${maxTargets} target: bindings per card.`,
      'Cards without target: are display-only and never verified.',
      'A card marked done whose target is missing, empty, ignored, outside deliverableRoots or not written by an attributable write of this session counts as an unverified claim in enforce mode.',
      audit
        ? `Previous checkpoint (${audit.enabled ? 'verification on' : 'verification off'}): ${audit.verifiedDone?.length ?? 0} verified done, ${audit.unverifiedDone?.length ?? 0} unverified done, ${audit.unverifiableDone?.length ?? 0} unverifiable after restart, ${audit.blocked?.length ?? 0} blocked, ${audit.paused?.length ?? 0} paused.`
        : 'No previous audit of this board yet (first checkpoint or no settled audit).',
      audit && audit.unverifiedDone?.length > 0 ? 'Unverified done cards: ' + audit.unverifiedDone.map(i => `${label(i)} target=${i.target} (${i.reason})`).join('; ') : null,
      audit && audit.unverifiableDone?.length > 0 ? 'Unverifiable after restart (informational only, no pause): ' + audit.unverifiableDone.map(i => `${label(i)} target=${i.target} (${i.reason})`).join('; ') : null,
      audit && audit.paused?.length > 0 ? 'Paused cards: ' + audit.paused.map(i => `${label(i)}${i.note ? ': ' + i.note : ''}`).join('; ') : null,
      audit && audit.blocked?.length > 0 ? 'Blocked cards: ' + audit.blocked.map(i => `${label(i)}${i.note ? ': ' + i.note : ''}`).join('; ') : null,
      `Hard limits: ${stats.maxSteps} steps, ${stats.maxCheckpoints} checkpoints, ${stats.maxBarren} barren checkpoints.`,
      reportOnly ? 'Mode is report (collect-only, no pause): this checkpoint is recorded but will not pause or cancel.' : null,
    ]
    return lines.filter(Boolean).join('\n')
  }
  const lines = [
    '【loop-escape 看板检查点】',
    `本步是第 ${stats.checkpoint} 个检查点；已连续 ${stats.steps} 个模型步骤没有可归属的有效交付写入。`,
    !configured
      ? '进展核验未启用：deliverableRoots 留空，卡片状态只展示不核验。'
      : (config.boardVerification === false
          ? '看板核验已关闭（boardVerification=false）：卡片状态只展示不核验。'
          : '进展核验已启用（限于配置的 deliverableRoots）。'),
    `请在本步结束前用 timeline_tasks 更新看板${stats.checkpoint > 1 ? '' : '（可先调用 timeline_pull 读取当前树）'}。`,
    `要核验的卡片把目标文件写在 details 首行 target: 相对路径，文件交付完成后再标 done；每卡最多 ${maxTargets} 个 target: 绑定。`,
    '没有 target: 的卡只做展示，不核验。',
    '卡片声明 done 但目标文件缺失、为空、被忽略、在交付根外，或当前内容不是本会话可归属的有效交付写入时，enforce 模式下按未兑现判定。',
    audit
      ? `上一次检查点核验（${audit.enabled ? '核验开' : '核验关'}）：已确认 done ${audit.verifiedDone?.length ?? 0} 张，未兑现 ${audit.unverifiedDone?.length ?? 0} 张，重启后无法核验 ${audit.unverifiableDone?.length ?? 0} 张，blocked ${audit.blocked?.length ?? 0} 张，paused ${audit.paused?.length ?? 0} 张。`
      : '尚无上一次看板核验结果（首次检查点或尚未结算）。',
    audit && audit.verifiedDone?.length > 0 ? `已确认交付的卡片：${audit.verifiedDone.join('、')}` : null,
    audit && audit.backedActive?.length > 0 ? `有据可查的进行中卡片：${audit.backedActive.join('、')}` : null,
    audit && audit.unverifiedDone?.length > 0 ? '未兑现的卡片：' + audit.unverifiedDone.map(i => `${label(i)} 目标 ${i.target}（${reasonZh[i.reason] ?? i.reason}）`).join('；') : null,
    audit && audit.unverifiableDone?.length > 0 ? '重启后无法核验（仅提示，不参与暂停）：' + audit.unverifiableDone.map(i => `${label(i)} 目标 ${i.target}（${reasonZh[i.reason] ?? i.reason}）`).join('；') : null,
    audit && audit.paused?.length > 0 ? 'paused 卡片：' + audit.paused.map(i => `${label(i)}${i.note ? '：' + i.note : ''}`).join('；') : null,
    audit && audit.blocked?.length > 0 ? 'blocked 卡片：' + audit.blocked.map(i => `${label(i)}${i.note ? '：' + i.note : ''}`).join('；') : null,
    `硬上限：${config.maxStepsPerTurn} 步、${config.maxCheckpointsPerTurn} 个检查点、${config.maxBarrenCheckpoints} 个无交付检查点。`,
    reportOnly ? '当前为 report 模式（只收报告，不暂停）：报告会被记录，但不会暂停或取消。' : null,
  ]
  return lines.filter(Boolean).join('\n')
}
