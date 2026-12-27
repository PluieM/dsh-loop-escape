/**
 * dsh-loop-escape 浏览器端配置界面（手写 CJS bundle，不经构建）。
 *
 * 由宿主模块加载器经 window.__ModuleLoader__.load 注册惰性工厂；工厂体为纯
 * CJS，仅尝试 require("react")，不导入任何宿主客户端包或第三方依赖。真正的
 * 副作用（注册语言、挂载样式、注册槽位）全部推迟到宿主调用 apply(ctx) 时。
 */
(function (root) {
  if (!root || !root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== "function") return;

  root.__ModuleLoader__.load({
    id: "dsh-loop-escape",
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;

      var React = null;
      try { React = require("react") || null; } catch (error) { React = null; }

      var NS = "dsh-loop-escape";
      var ROW_ID = "loop-escape";
      var SLOT_KEY = "dsh-loop-escape#loop-escape";

      // ---------------------------------------------------------------- 文案
      var UI_zh = {
        summary: "通过步数阈值要求结构化报告，把失控循环交还用户；默认 report 收集检查点报告，不暂停。",
        settingsNav: "跳出循环",
        settingsTitle: "跳出循环",
        settingsHint: "配置收敛检查点的运行模式、步数阈值、暂停条件、交付路径与提示词注入。",
        loading: "加载中…",
        unavailable: "当前没有可编辑的配置。",
        readOnly: "当前配置不可写（只读）。",
        save: "保存",
        saving: "保存中…",
        saved: "已保存",
        revert: "还原",
        dirty: "有未保存的修改",
        noChange: "没有修改",
        invalidDraft: "草稿中存在非法字段，请先修正后再保存。",
        saveFailed: "保存失败：保存被拒或配置已更新，请还原后重试。",
        saveRejected: "保存被拒绝：",
        errPositiveInt: "请输入正整数（不小于 1）。",
        errNonNegativeInt: "请输入非负整数（不小于 0）。",
        // 运行模式
        secMode: "运行模式",
        mode: "模式",
        modeHint: "选择检查点与暂停的行为；默认 report 收集报告且不暂停，observe 需显式选择，enforce 才强制暂停；旧配置中的 shadow、audit、active 会分别映射为 observe、report、enforce。",
        modeObserve: "observe — 只观测，不暂停",
        modeReport: "report — 默认，只收报告，不暂停",
        modeEnforce: "enforce — 强制暂停",
        modeDetailObserve: "只观测：不进入检查点、不注入检查点消息、不暂停；只记录步骤计数与将触发的检查点或暂停。常驻规则段与压缩后提醒仍按各自开关独立注入。",
        modeDetailReport: "默认模式，只收报告：进入检查点并要求提交结构化报告，记录进展与合规情况；不暂停、不取消当前轮，也不暂停 goal。",
        modeDetailEnforce: "强制：进入检查点并校验报告；缺报、不合规、无交付达到阈值或报告要求暂停时，暂停当前轮；goal 自动轮先暂停 goal 再取消。",
        enabledNote: "enabled 总开关由配置文件中的 enabled 字段控制；插件管理器的行开关控制整个插件是否运行（停用后不注册任何监听、工具或提示词），两者都不在本表单中修改。",
        // 检查点与步数阈值
        secThresholds: "检查点与步数阈值",
        thresholdsHint: "以下六项均为正整数：前四项（firstCheckpointSteps、repeatIntervalSteps、maxStepsPerTurn、maxCheckpointsPerTurn）按模型步骤计，每个模型步骤计 1 步，重试不重计；maxBarrenCheckpoints 按连续无交付检查点计，noProgressPauseAfter 按连续 no_progress 报告计。",
        firstCheckpointSteps: "首次检查点步数",
        firstCheckpointStepsHint: "连续无有效交付达到该步数后，下一个模型步骤进入检查点。默认 20。",
        repeatIntervalSteps: "检查点重复间隔步数",
        repeatIntervalStepsHint: "检查点结束后仍无有效交付时，下一次检查点为当前步数加上该间隔。默认 10。",
        maxStepsPerTurn: "每轮无交付步数上限",
        maxStepsPerTurnHint: "本轮无有效交付步数的硬上限，达到即暂停，且先于接受该步报告。默认 120。",
        maxCheckpointsPerTurn: "每轮检查点次数上限",
        maxCheckpointsPerTurnHint: "本轮已进入检查点步骤次数的硬上限，达到即暂停。默认 8。",
        maxBarrenCheckpoints: "连续无交付检查点上限",
        maxBarrenCheckpointsHint: "连续无有效交付的合规检查点达到该值即暂停。默认 4。",
        noProgressPauseAfter: "连续无进展报告暂停阈值",
        noProgressPauseAfterHint: "连续提交 no_progress 报告达到该值即暂停。默认 2。",
        // 暂停条件
        secPause: "暂停条件",
        pauseHint: "以下四项仅在 enforce 模式下真正生效；observe 与 report 模式只记录本应发生的暂停（wouldPause），不会暂停或取消当前轮。",
        pauseOnMissedCommitment: "未兑现交付承诺时暂停",
        pauseOnMissedCommitmentHint: "已有 commit_write 承诺且到期仍未命中目标时暂停；关闭后只展示不暂停，但也不再接受新的 commit_write 续期。",
        pauseOnMissingReport: "缺少合规报告时暂停",
        pauseOnMissingReportHint: "检查点步骤缺少合规报告（含校验失败或执行错误）时暂停。",
        pauseOnNeedUser: "报告需要用户时暂停",
        pauseOnNeedUserHint: "报告 outcome 为 need_user 时暂停并向用户展示问题。",
        pauseGoalRounds: "允许暂停 goal 自动轮",
        pauseGoalRoundsHint: "goal 自动轮是否允许暂停 goal；缺少 goals 服务或关闭时，goal 轮只提醒不暂停。",
        // 豁免、交付与忽略路径
        secPaths: "豁免、交付与忽略路径",
        pathsHint: "控制可被用户豁免的任务类型、计入有效进展的交付目录，以及不计入交付的忽略项。",
        exemptKinds: "允许的豁免类型",
        exemptKindsHint: "只有真实用户消息中的豁免指令生效；模型自报、工具参数与报告内容都不能设置豁免。",
        exemptResearch: "research — 调研类任务",
        exemptResearchHint: "用户可在当前轮用 loop-escape exempt research 跳过检查点与暂停。",
        exemptReadonly: "readonly — 只读类任务",
        exemptReadonlyHint: "用户可在当前轮用 loop-escape exempt readonly 跳过检查点与暂停。",
        exemptDebug: "debug — 调试类任务",
        exemptDebugHint: "用户可在当前轮用 loop-escape exempt debug 跳过检查点与暂停。",
        deliverableRoots: "交付根目录",
        deliverableRootsHint: "每行一个路径，相对路径相对于会话 cwd。留空表示不启用进展统计：不结算任何写入，commit_write 也不可用。",
        deliverableRootsPlaceholder: "每行一个交付根目录，例如：src",
        ignoredRoots: "忽略路径",
        ignoredRootsHint: "每行一个目录段、相对前缀或简单的 * / ? 通配。留空表示不额外忽略；但 _sandbox、.loop-escape、.loop_escape 与决策记录文件名（如 decisions.md）仍始终排除，不可作为交付路径。",
        ignoredRootsPlaceholder: "每行一个忽略项，例如：dist",
        maxHashFileBytes: "文件哈希大小上限（字节）",
        maxHashFileBytesHint: "超过该大小的文件只按 stat 观测，不读取内容、不计入有效进展。默认 1048576（1 MiB）。",
        maxHashFileBytesPlaceholder: "1048576",
        // 提示词与语言
        secPrompt: "提示词与语言",
        promptHint: "控制插件注入的常驻规则段、压缩后提醒，以及插件消息使用的语言。",
        rules: "注入常驻收敛规则段",
        rulesHint: "开启后注册 loop-escape:rules 常驻段落，不改写用户的 AGENTS.md。",
        rulesText: "自定义规则文本",
        rulesTextHint: "留空使用内置规则；填写后完全覆盖内置文本并原样保存，保存值为 null 时表示使用内置规则。",
        rulesTextPlaceholder: "留空使用内置规则",
        postCompactionReminder: "压缩后注入复用提醒",
        postCompactionReminderHint: "检测到替换型上下文压缩后，在最早可安全追加的请求边界注入一次提醒。",
        language: "插件消息语言",
        languageHint: "控制插件注入规则与检查点消息的语言；auto 按最近真实用户消息是否含中文字符选择。",
        languageAuto: "auto — 自动",
        languageZh: "zh — 中文",
        languageEn: "en — 英文",
        // 检查点来源
        secBoard: "检查点来源",
        checkpointSource: "检查点来源",
        checkpointSourceHint: "选择检查点结算依据：report 使用 loop_escape_report 报告（默认）；timeline 读取 Timeline 交付物看板并核验卡片声明的交付物，仅当 DSH 内置 Timeline 已启用时可选。",
        checkpointSourceReport: "report — 结构化报告（默认）",
        checkpointSourceTimeline: "timeline — Timeline 交付物看板",
        boardVerification: "核验看板卡片声明的交付物",
        boardVerificationHint: "timeline 模式下按卡片 details 首行的 target: 绑定核验文件；需要配置 deliverableRoots 才生效。",
        boardMaxTargetsPerTask: "单卡最多 target 绑定数",
        boardMaxTargetsPerTaskHint: "每张卡片 details 首部最多解析多少个 target: 绑定（1–32 的整数）。默认 8。",
        errBoardMaxTargets: "请输入 1–32 的整数。",
      };

      var UI_en = {
        summary: "Require structured reports at step thresholds and hand runaway loops back to the user; report by default to collect checkpoint reports without pausing.",
        settingsNav: "Loop Escape",
        settingsTitle: "Loop Escape",
        settingsHint: "Configure the checkpoint mode, step thresholds, pause conditions, deliverable paths and prompt injection of loop-escape.",
        loading: "Loading…",
        unavailable: "No editable configuration is available right now.",
        readOnly: "This configuration is read-only.",
        save: "Save",
        saving: "Saving…",
        saved: "Saved",
        revert: "Revert",
        dirty: "Unsaved changes",
        noChange: "No changes",
        invalidDraft: "Fix the invalid fields before saving.",
        saveFailed: "Save failed: the save was rejected or the configuration was updated. Revert and try again.",
        saveRejected: "Save rejected: ",
        errPositiveInt: "Enter a positive integer (at least 1).",
        errNonNegativeInt: "Enter a non-negative integer (at least 0).",
        secMode: "Run mode",
        mode: "Mode",
        modeHint: "Choose how checkpoints and pauses behave; report is the default and collects reports without pausing, observe must be chosen explicitly, and only enforce pauses; legacy names shadow, audit and active map to observe, report and enforce.",
        modeObserve: "observe — record only",
        modeReport: "report — default, collect reports, never pause",
        modeEnforce: "enforce — pause when required",
        modeDetailObserve: "Observe: no checkpoints, no checkpoint messages and no pauses; only step counts and wouldCheckpoint / wouldPause are recorded. The standing rules section and post-compaction reminder still follow their own switches.",
        modeDetailReport: "Default mode, report: enters checkpoints and collects structured reports, recording progress and compliance; it never pauses, cancels the turn or pauses a goal.",
        modeDetailEnforce: "Enforce: enters checkpoints and validates reports; a missing report, non-compliance, a hard limit or a report asking to pause pauses the turn; goal rounds pause the goal before cancelling.",
        enabledNote: "The enabled master switch is controlled by the enabled field in the configuration file; the plugin manager row switch controls whether the whole plugin runs. Neither is edited in this form.",
        secThresholds: "Checkpoints and step thresholds",
        thresholdsHint: "All six values are positive integers: the first four (firstCheckpointSteps, repeatIntervalSteps, maxStepsPerTurn, maxCheckpointsPerTurn) are counted in model steps, and each model step counts once with retries not recounted; maxBarrenCheckpoints counts consecutive checkpoints without delivery, and noProgressPauseAfter counts consecutive no_progress reports.",
        firstCheckpointSteps: "Steps before first checkpoint",
        firstCheckpointStepsHint: "After this many consecutive steps without a valid delivery, the next model step is a checkpoint step. Default 20.",
        repeatIntervalSteps: "Checkpoint repeat interval",
        repeatIntervalStepsHint: "If a checkpoint ends with still no valid delivery, the next checkpoint is the current step plus this interval. Default 10.",
        maxStepsPerTurn: "Max steps without delivery per turn",
        maxStepsPerTurnHint: "Hard cap on steps without a valid delivery in one turn; reaching it pauses before the step report is accepted. Default 120.",
        maxCheckpointsPerTurn: "Max checkpoints per turn",
        maxCheckpointsPerTurnHint: "Hard cap on checkpoint steps entered in one turn; reaching it pauses. Default 8.",
        maxBarrenCheckpoints: "Max consecutive checkpoints without delivery",
        maxBarrenCheckpointsHint: "Reaching this many consecutive compliant checkpoints without a valid delivery pauses. Default 4.",
        noProgressPauseAfter: "Consecutive no-progress reports before pausing",
        noProgressPauseAfterHint: "Reaching this many consecutive no_progress reports pauses. Default 2.",
        secPause: "Pause conditions",
        pauseHint: "These four switches take effect only in enforce mode; observe and report only record wouldPause and never pause or cancel the turn.",
        pauseOnMissedCommitment: "Pause on a missed delivery commitment",
        pauseOnMissedCommitmentHint: "Pause when an existing commit_write commitment is due without hitting its target; turning it off shows the miss without pausing but also refuses new commit_write renewals.",
        pauseOnMissingReport: "Pause on a missing compliant report",
        pauseOnMissingReportHint: "Pause when a checkpoint step lacks a compliant report, including validation failures and execution errors.",
        pauseOnNeedUser: "Pause when a report needs the user",
        pauseOnNeedUserHint: "Pause and show the question to the user when a report has outcome need_user.",
        pauseGoalRounds: "Allow pausing goal rounds",
        pauseGoalRoundsHint: "Whether a goal round may pause the goal; without the goals service or with this off, goal rounds only warn.",
        secPaths: "Exemptions, deliverables and ignored paths",
        pathsHint: "Control which task kinds the user may exempt, which deliverable roots count as real progress, and what to ignore.",
        exemptKinds: "Allowed exemption kinds",
        exemptKindsHint: "Only instructions in real user messages take effect; model claims, tool arguments and report contents cannot set exemptions.",
        exemptResearch: "research — research tasks",
        exemptResearchHint: "The user can skip checkpoints and pauses for the current turn with loop-escape exempt research.",
        exemptReadonly: "readonly — read-only tasks",
        exemptReadonlyHint: "The user can skip checkpoints and pauses for the current turn with loop-escape exempt readonly.",
        exemptDebug: "debug — debugging tasks",
        exemptDebugHint: "The user can skip checkpoints and pauses for the current turn with loop-escape exempt debug.",
        deliverableRoots: "Deliverable roots",
        deliverableRootsHint: "One path per line; relative paths resolve against the session cwd. Leave empty to disable progress accounting: no write is settled and commit_write is unavailable.",
        deliverableRootsPlaceholder: "One deliverable root per line, for example: src",
        ignoredRoots: "Ignored paths",
        ignoredRootsHint: "One directory segment, relative prefix or simple * / ? pattern per line. Leave empty for no extra ignores; _sandbox, .loop-escape, .loop_escape and decision record names such as decisions.md are always excluded and never count as deliverables.",
        ignoredRootsPlaceholder: "One ignored entry per line, for example: dist",
        maxHashFileBytes: "Max hashed file size (bytes)",
        maxHashFileBytesHint: "Files larger than this are only observed via stat, not read or counted as progress. Default 1048576 (1 MiB).",
        maxHashFileBytesPlaceholder: "1048576",
        secPrompt: "Prompt and language",
        promptHint: "Control the standing rules section, the post-compaction reminder and the language of plugin messages.",
        rules: "Inject the standing convergence rules",
        rulesHint: "Registers the loop-escape:rules section; the user AGENTS.md is never modified.",
        rulesText: "Custom rules text",
        rulesTextHint: "Leave empty to use the built-in rules; a filled value completely overrides them and is saved verbatim (null means built-in).",
        rulesTextPlaceholder: "Leave empty to use the built-in rules",
        postCompactionReminder: "Inject a reminder after compaction",
        postCompactionReminderHint: "After a replacement compaction, inject the reuse reminder once at the earliest safe request boundary.",
        language: "Plugin message language",
        languageHint: "Controls the language of injected rules and checkpoint messages; auto follows whether the most recent real user message contains Chinese characters.",
        languageAuto: "auto — follow user",
        languageZh: "zh — Chinese",
        languageEn: "en — English",
        secBoard: "Checkpoint source",
        checkpointSource: "Checkpoint source",
        checkpointSourceHint: "Choose what checkpoints settle against: report uses loop_escape_report (default); timeline reads the Timeline deliverable board and verifies card-declared deliverables. Only selectable when the built-in DSH Timeline is enabled.",
        checkpointSourceReport: "report — structured reports (default)",
        checkpointSourceTimeline: "timeline — Timeline deliverable board",
        boardVerification: "Verify deliverables declared by board cards",
        boardVerificationHint: "In timeline mode, files bound by target: lines at the top of a card's details are verified; requires deliverableRoots to take effect.",
        boardMaxTargetsPerTask: "Max target bindings per card",
        boardMaxTargetsPerTaskHint: "How many target: bindings to parse from the top of one card's details (an integer from 1 to 32). Default 8.",
        errBoardMaxTargets: "Enter an integer from 1 to 32.",
      };
      // ---------------------------------------------------------------- 纯逻辑
      var MODES = ["observe", "report", "enforce"];
      var CHECKPOINT_SOURCES = ["report", "timeline"];
      var LEGACY_MODE_ALIASES = { shadow: "observe", audit: "report", active: "enforce" };
      var EXEMPT_KINDS = ["research", "readonly", "debug"];
      var LANGUAGES = ["auto", "zh", "en"];
      var POSITIVE_INT_KEYS = [
        "firstCheckpointSteps", "repeatIntervalSteps", "maxStepsPerTurn",
        "maxCheckpointsPerTurn", "maxBarrenCheckpoints", "noProgressPauseAfter",
      ];
      var DEFAULT_IGNORED_ROOTS = [
        "_sandbox", "node_modules", "target", ".git", "dist", "build", "__pycache__",
        ".venv", "coverage", ".pytest_cache", "*.tsbuildinfo", "*.lock",
      ];
      // 同步点：与宿主 lib/config.js 的 DEFAULTS 对应字段保持一致；仅表单可编辑字段，不含 enabled/telemetry。
      // test/client.test.js 中有 parity 测试遍历比对两侧字段集合与取值，增删字段须两边同步。
      var DEFAULTS = {
        mode: "report",
        checkpointSource: "report",
        boardVerification: true,
        boardMaxTargetsPerTask: 8,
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
        exemptKinds: ["research", "readonly", "debug"],
        deliverableRoots: [],
        ignoredRoots: DEFAULT_IGNORED_ROOTS.slice(),
        maxHashFileBytes: 1048576,
        prompt: { rules: true, rulesText: null, postCompactionReminder: true },
        ui: { language: "auto" },
      };
      var BOOLEAN_KEYS = [
        "pauseOnMissedCommitment", "pauseOnMissingReport", "pauseOnNeedUser", "pauseGoalRounds",
      ];

      function isPlainObject(value) {
        return value !== null && typeof value === "object" && !Array.isArray(value);
      }

      /** 规范模式名：规范名直接接受，旧名做兼容映射，其余返回 null。 */
      function normalizeMode(value) {
        if (typeof value !== "string") return null;
        var raw = value.trim();
        if (MODES.indexOf(raw) !== -1) return raw;
        if (Object.prototype.hasOwnProperty.call(LEGACY_MODE_ALIASES, raw)) return LEGACY_MODE_ALIASES[raw];
        return null;
      }

      /** 规范检查点来源；非法值回退默认 report。 */
      function normalizeCheckpointSource(value) {
        return typeof value === "string" && CHECKPOINT_SOURCES.indexOf(value) !== -1 ? value : DEFAULTS.checkpointSource;
      }

      function normalizeExemptKinds(value) {
        if (!Array.isArray(value)) return DEFAULTS.exemptKinds.slice();
        // 固定按 research、readonly、debug 的顺序输出去重结果，便于稳定比较。
        return EXEMPT_KINDS.filter(function (kind) { return value.indexOf(kind) !== -1; });
      }

      function normalizeLanguage(value) {
        return typeof value === "string" && LANGUAGES.indexOf(value) !== -1 ? value : DEFAULTS.ui.language;
      }

      /** 把多行文本拆成去除首尾空白、丢弃空行的行数组；非字符串按空文本处理。 */
      function splitLines(text) {
        if (typeof text !== "string") return [];
        var result = [];
        var lines = text.split(/\r?\n/);
        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i].trim();
          if (line !== "") result.push(line);
        }
        return result;
      }

      /** 数组 -> 多行草稿文本：逐项 trim，丢弃非字符串与空项。 */
      function listToText(value, fallback) {
        if (!Array.isArray(value)) return fallback.join("\n");
        var lines = [];
        for (var i = 0; i < value.length; i += 1) {
          if (typeof value[i] !== "string") continue;
          var item = value[i].trim();
          if (item !== "") lines.push(item);
        }
        return lines.join("\n");
      }

      /** 宿主快照值 -> 表单草稿：数值转字符串、列表转多行文本，非法值回退默认。 */
      function normalizeDraft(raw) {
        var cfg = isPlainObject(raw) ? raw : {};
        var promptRaw = isPlainObject(cfg.prompt) ? cfg.prompt : {};
        var uiRaw = isPlainObject(cfg.ui) ? cfg.ui : {};
        var draft = {
          mode: normalizeMode(cfg.mode) || DEFAULTS.mode,
          checkpointSource: normalizeCheckpointSource(cfg.checkpointSource),
          boardVerification: typeof cfg.boardVerification === "boolean" ? cfg.boardVerification : DEFAULTS.boardVerification,
          prompt: {
            rules: typeof promptRaw.rules === "boolean" ? promptRaw.rules : DEFAULTS.prompt.rules,
            rulesText: typeof promptRaw.rulesText === "string" && promptRaw.rulesText.trim() !== "" ? promptRaw.rulesText : "",
            postCompactionReminder: typeof promptRaw.postCompactionReminder === "boolean"
              ? promptRaw.postCompactionReminder
              : DEFAULTS.prompt.postCompactionReminder,
          },
          ui: { language: normalizeLanguage(uiRaw.language) },
        };
        for (var i = 0; i < POSITIVE_INT_KEYS.length; i += 1) {
          var key = POSITIVE_INT_KEYS[i];
          var number = cfg[key];
          var ok = typeof number === "number" && Number.isSafeInteger(number) && number >= 1;
          draft[key] = String(ok ? number : DEFAULTS[key]);
        }
        var maxBytes = cfg.maxHashFileBytes;
        var bytesOk = typeof maxBytes === "number" && Number.isSafeInteger(maxBytes) && maxBytes >= 0;
        draft.maxHashFileBytes = String(bytesOk ? maxBytes : DEFAULTS.maxHashFileBytes);
        var maxTargets = cfg.boardMaxTargetsPerTask;
        var targetsOk = typeof maxTargets === "number" && Number.isSafeInteger(maxTargets) && maxTargets >= 1 && maxTargets <= 32;
        draft.boardMaxTargetsPerTask = String(targetsOk ? maxTargets : DEFAULTS.boardMaxTargetsPerTask);
        for (var j = 0; j < BOOLEAN_KEYS.length; j += 1) {
          var flagKey = BOOLEAN_KEYS[j];
          draft[flagKey] = typeof cfg[flagKey] === "boolean" ? cfg[flagKey] : DEFAULTS[flagKey];
        }
        draft.exemptKinds = normalizeExemptKinds(cfg.exemptKinds);
        draft.deliverableRoots = listToText(cfg.deliverableRoots, DEFAULTS.deliverableRoots);
        draft.ignoredRoots = listToText(cfg.ignoredRoots, DEFAULTS.ignoredRoots);
        return draft;
      }

      /** 草稿深拷贝：所有字段均为基础类型或新建对象/数组。 */
      function cloneDraft(draft) {
        return {
          mode: draft.mode,
          checkpointSource: draft.checkpointSource,
          boardVerification: draft.boardVerification,
          boardMaxTargetsPerTask: draft.boardMaxTargetsPerTask,
          firstCheckpointSteps: draft.firstCheckpointSteps,
          repeatIntervalSteps: draft.repeatIntervalSteps,
          maxStepsPerTurn: draft.maxStepsPerTurn,
          maxCheckpointsPerTurn: draft.maxCheckpointsPerTurn,
          maxBarrenCheckpoints: draft.maxBarrenCheckpoints,
          noProgressPauseAfter: draft.noProgressPauseAfter,
          pauseOnMissedCommitment: draft.pauseOnMissedCommitment,
          pauseOnMissingReport: draft.pauseOnMissingReport,
          pauseOnNeedUser: draft.pauseOnNeedUser,
          pauseGoalRounds: draft.pauseGoalRounds,
          exemptKinds: Array.isArray(draft.exemptKinds) ? draft.exemptKinds.slice() : [],
          deliverableRoots: draft.deliverableRoots,
          ignoredRoots: draft.ignoredRoots,
          maxHashFileBytes: draft.maxHashFileBytes,
          prompt: {
            rules: draft.prompt.rules,
            rulesText: draft.prompt.rulesText,
            postCompactionReminder: draft.prompt.postCompactionReminder,
          },
          ui: { language: draft.ui.language },
        };
      }

      /** 稳定序列化：对象键按字典序排序，数组保持原序，用于深比较。 */
      function stableStringify(value) {
        if (value === null || typeof value !== "object") return JSON.stringify(value);
        if (Array.isArray(value)) {
          return "[" + value.map(stableStringify).join(",") + "]";
        }
        var keys = Object.keys(value).sort();
        return "{" + keys.map(function (key) {
          return JSON.stringify(key) + ":" + stableStringify(value[key]);
        }).join(",") + "}";
      }

      function sameDraft(a, b) {
        return stableStringify(a) === stableStringify(b);
      }

      /** 草稿 -> 仅含 volatile 字段的完整配置段；绝不包含 enabled / telemetry。 */
      function toConfig(draft) {
        var source = isPlainObject(draft) ? draft : {};
        var promptRaw = isPlainObject(source.prompt) ? source.prompt : {};
        var uiRaw = isPlainObject(source.ui) ? source.ui : {};
        var config = {
          mode: normalizeMode(source.mode) || DEFAULTS.mode,
          checkpointSource: normalizeCheckpointSource(source.checkpointSource),
          boardVerification: source.boardVerification === true,
          exemptKinds: normalizeExemptKinds(source.exemptKinds),
          deliverableRoots: splitLines(source.deliverableRoots),
          ignoredRoots: splitLines(source.ignoredRoots),
          prompt: {
            rules: promptRaw.rules === true,
            rulesText: typeof promptRaw.rulesText === "string" && promptRaw.rulesText.trim() !== "" ? promptRaw.rulesText : null,
            postCompactionReminder: promptRaw.postCompactionReminder === true,
          },
          ui: { language: normalizeLanguage(uiRaw.language) },
        };
        for (var i = 0; i < POSITIVE_INT_KEYS.length; i += 1) {
          var key = POSITIVE_INT_KEYS[i];
          config[key] = Number(String(source[key]).trim());
        }
        config.maxHashFileBytes = Number(String(source.maxHashFileBytes).trim());
        config.boardMaxTargetsPerTask = Number(String(source.boardMaxTargetsPerTask).trim());
        for (var j = 0; j < BOOLEAN_KEYS.length; j += 1) {
          var flagKey = BOOLEAN_KEYS[j];
          config[flagKey] = source[flagKey] === true;
        }
        return config;
      }

      /** 仅校验七个数值字段；错误值为文案字典键，由界面经 t(errKey) 本地化。 */
      function validateDraft(draft) {
        var source = isPlainObject(draft) ? draft : {};
        var errors = {};
        function check(key, min, errorKey) {
          var raw = source[key] === undefined || source[key] === null ? "" : String(source[key]).trim();
          var valid = /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) >= min;
          if (!valid) errors[key] = errorKey;
        }
        for (var i = 0; i < POSITIVE_INT_KEYS.length; i += 1) {
          check(POSITIVE_INT_KEYS[i], 1, "errPositiveInt");
        }
        check("maxHashFileBytes", 0, "errNonNegativeInt");
        // 单卡 target 绑定上限：1–32 的整数，越界单独用 errBoardMaxTargets 提示
        var targetsRaw = source.boardMaxTargetsPerTask === undefined || source.boardMaxTargetsPerTask === null ? "" : String(source.boardMaxTargetsPerTask).trim();
        var targetsOk = /^(0|[1-9][0-9]*)$/.test(targetsRaw) && Number.isSafeInteger(Number(targetsRaw)) && Number(targetsRaw) >= 1 && Number(targetsRaw) <= 32;
        if (!targetsOk) errors.boardMaxTargetsPerTask = "errBoardMaxTargets";
        return errors;
      }

      /** 宿主表单对象是否具备可用状态与写入方法。 */
      function formUsable(form) {
        return !!form && !!form.state && typeof form.mutate === "function";
      }

      // ---------------------------------------------------------------- 样式
      var STYLE_ID = "dsh-loop-escape-style";
      // 只使用宿主主题令牌（可带浅色 fallback），并在深色主题下追加覆盖，避免深色主题白底白字。
      var CSS = [
        ".dle-form{display:flex;flex-direction:column;gap:16px;max-width:880px}",
        ".dle-card{border:1px solid var(--dsw-alias-border-l2,#d8dce2);border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-card-fill,transparent);padding:14px 16px;display:flex;flex-direction:column;gap:12px}",
        ".dle-card-head{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}",
        ".dle-card-title{font-size:13px;font-weight:600;margin:0;color:var(--dsw-alias-label-primary,#1a1a1a)}",
        ".dle-section{display:flex;flex-direction:column;gap:8px}",
        ".dle-section-title{font-size:16px;font-weight:600;margin:0;color:var(--dsw-alias-label-primary,#1a1a1a)}",
        ".dle-field{display:flex;flex-direction:column;gap:6px;min-width:0}",
        ".dle-field-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a1a)}",
        ".dle-field-hint{font-size:11px;margin:0;line-height:1.5;color:var(--dsw-alias-label-tertiary,#6b7280)}",
        ".dle-field-error{font-size:11px;margin:0;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c0392b)}",
        ".dle-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 16px}",
        ".dle-check-list{display:flex;flex-direction:column;gap:8px}",
        ".dle-check{display:flex;align-items:flex-start;gap:8px;font-size:12px;color:var(--dsw-alias-label-primary,#1a1a1a)}",
        ".dle-check input{width:14px;height:14px;margin:2px 0 0}",
        ".dle-check-text{display:flex;flex-direction:column;gap:2px}",
        ".dle-input,.dle-select,.dle-textarea{font:inherit;font-size:12px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2,#c9ced6);background:var(--dsw-specific-input-major,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);box-sizing:border-box;width:100%}",
        ".dle-textarea{min-height:96px;resize:vertical;line-height:1.5}",
        ".dle-input::placeholder,.dle-textarea::placeholder{color:var(--dsw-alias-label-tertiary,#8a8f98);opacity:1}",
        ".dle-input[aria-invalid=true],.dle-textarea[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary,#c0392b)}",
        ".dle-input:focus-visible,.dle-select:focus-visible,.dle-textarea:focus-visible,.dle-button:focus-visible,.dle-check input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#2563eb);outline-offset:1px}",
        ".dle-input:disabled,.dle-select:disabled,.dle-textarea:disabled,.dle-check input:disabled{opacity:.55;cursor:not-allowed}",
        ".dle-switch{display:flex;align-items:flex-start;gap:8px;font-size:12px;color:var(--dsw-alias-label-primary,#1a1a1a)}",
        ".dle-switch input{width:14px;height:14px;margin:2px 0 0}",
        ".dle-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
        ".dle-button{font:inherit;font-size:12px;padding:6px 12px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2,#c9ced6);background:var(--dsw-alias-button-elevated-fill,#f6f7f9);color:var(--dsw-alias-label-primary,#1a1a1a);cursor:pointer}",
        ".dle-button:hover:not(:disabled){background:var(--dsw-alias-button-floating-hover,#eef0f3)}",
        ".dle-button:disabled{opacity:.5;cursor:default}",
        ".dle-button-primary{background:var(--dsw-alias-button-primary-fill,#1f6feb);border-color:var(--dsw-alias-button-primary-fill,#1f6feb);color:var(--dsw-alias-label-primary-foreground,#fff)}",
        ".dle-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#1a5fd0)}",
        ".dle-status{font-size:12px;margin:0;color:var(--dsw-alias-label-secondary,#4b5563)}",
        ".dle-message{font-size:12px;margin:0;line-height:1.5}",
        ".dle-message-ok{color:var(--dsw-alias-state-success-primary,#15803d)}",
        ".dle-message-error{color:var(--dsw-alias-state-error-primary,#c0392b)}",
        ".dle-note{font-size:11px;margin:0;line-height:1.5;color:var(--dsw-alias-label-secondary,#4b5563);padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))}",
        ".dle-mode-detail{font-size:12px;margin:0;line-height:1.6;color:var(--dsw-alias-label-secondary,#4b5563)}",
        // 深色主题覆盖：令牌缺失或回退到浅色时，按宿主 data-ds-dark-theme 标记兜底。
        "body[data-ds-dark-theme] .dle-input,body[data-ds-dark-theme] .dle-select,body[data-ds-dark-theme] .dle-textarea{background:var(--dsw-specific-input-major,#232429);color:var(--dsw-alias-label-primary,#e8e8ea);border-color:var(--dsw-alias-border-l2,#3a3b40)}",
        "body[data-ds-dark-theme] .dle-input::placeholder,body[data-ds-dark-theme] .dle-textarea::placeholder{color:var(--dsw-alias-label-tertiary,#8d929c)}",
        "body[data-ds-dark-theme] .dle-button:not(.dle-button-primary){background:var(--dsw-alias-button-elevated-fill,#2f3035);color:var(--dsw-alias-label-primary,#e8e8ea);border-color:var(--dsw-alias-border-l2,#3a3b40)}",
        "body[data-ds-dark-theme] .dle-button-primary{color:var(--dsw-alias-label-primary-foreground,#fff)}",
        "body[data-ds-dark-theme] .dle-card{border-color:var(--dsw-alias-border-l2,#3a3b40)}",
        "body[data-ds-dark-theme] .dle-field-hint,body[data-ds-dark-theme] .dle-status,body[data-ds-dark-theme] .dle-mode-detail{color:var(--dsw-alias-label-tertiary,#9aa0aa)}",
        "body[data-ds-dark-theme] .dle-note{background:var(--dsw-alias-bg-layer-2,#24262b);color:var(--dsw-alias-label-secondary,#c3c7ce)}",
      ].join("\n");

      /** 在 head 注入样式；返回清理函数。非浏览器环境安全返回空清理。 */
      function installStyles() {
        if (typeof document === "undefined" || !document.head) return function () {};
        var head = document.head;
        var existing = document.getElementById(STYLE_ID);
        if (existing) {
          // 已有同名节点且由本模块持有：只增加引用计数；他人插入的同名节点不接管也不删除。
          if (!styleLease || styleLease.node !== existing || existing.parentNode !== head) return function () {};
          styleLease.count += 1;
        } else {
          var style = document.createElement("style");
          style.id = STYLE_ID;
          style.setAttribute("data-plugin", NS);
          style.textContent = CSS;
          head.append(style);
          styleLease = { node: style, count: 1 };
        }
        var lease = styleLease;
        var released = false;
        return function () {
          // 清理函数幂等：同一清理函数只减一次计数，归零时只移除本模块创建的节点。
          if (released) return;
          released = true;
          if (styleLease !== lease) return;
          lease.count -= 1;
          if (lease.count > 0) return;
          styleLease = null;
          if (lease.node.parentNode === head && typeof head.removeChild === "function") head.removeChild(lease.node);
        };
      }
      // 模块级样式持有计数：记录当前安装产生的节点与引用数，跨 apply 调用复用同一节点。
      var styleLease = null;

      // ---------------------------------------------------------------- 辅助
      var h = React && typeof React.createElement === "function" ? React.createElement.bind(React) : null;

      /** 从 t(key) 取本地化文案；缺失或空串时回退给定默认文本。 */
      function text(t, key, fallback) {
        var value = typeof t === "function" ? t(key) : undefined;
        return value === undefined || value === null || value === "" ? fallback : value;
      }

      // ---------------------------------------------------------------- 组件
      /** 实例序号：同一页面可同时挂载设置分区与行详情页，据此为每个实例派生互不冲突的 DOM id。 */
      var instanceCounter = 0;

      function joinIds(ids) {
        var list = [];
        for (var i = 0; i < ids.length; i += 1) {
          if (ids[i]) list.push(ids[i]);
        }
        return list.length > 0 ? list.join(" ") : undefined;
      }

      /** 通用字段外壳：标签、控件、说明与行内错误。 */
      function Field(props) {
        var labelNode = null;
        if (props.label !== undefined && props.label !== null) {
          labelNode = props.htmlFor
            ? h("label", { className: "dle-field-label", key: "label", htmlFor: props.htmlFor }, props.label)
            : h("span", { className: "dle-field-label", key: "label" }, props.label);
        }
        return h("div", { className: "dle-field" }, [
          labelNode,
          h("div", { key: "control" }, props.children),
          props.hint ? h("p", { className: "dle-field-hint", key: "hint", id: props.hintId }, props.hint) : null,
          props.error ? h("p", { className: "dle-field-error", key: "error", id: props.errorId }, props.error) : null,
        ]);
      }

      /** 文本输入型的数值字段：统一用 type=text + inputMode=numeric，校验口径与 validateDraft 一致。 */
      function NumberField(props) {
        var hintId = props.hint ? props.id + "-hint" : null;
        var errorId = props.error ? props.id + "-error" : null;
        return h(Field, {
          label: props.label,
          htmlFor: props.id,
          hint: props.hint,
          hintId: hintId,
          error: props.error,
          errorId: errorId,
          children: h("input", {
            id: props.id,
            name: props.id,
            className: "dle-input",
            type: "text",
            inputMode: "numeric",
            autoComplete: "off",
            spellCheck: false,
            value: props.value,
            placeholder: props.placeholder,
            disabled: props.disabled === true,
            "aria-invalid": props.error ? "true" : undefined,
            "aria-describedby": joinIds([hintId, errorId]),
            onChange: function (event) { props.onChange(event.target.value); },
          }, null),
        });
      }

      function SelectField(props) {
        var hintId = props.hint ? props.id + "-hint" : null;
        return h(Field, {
          label: props.label,
          htmlFor: props.id,
          hint: props.hint,
          hintId: hintId,
          children: h("select", {
            id: props.id,
            name: props.id,
            className: "dle-select",
            value: props.value,
            disabled: props.disabled === true,
            "aria-describedby": joinIds([hintId]),
            onChange: function (event) { props.onChange(event.target.value); },
          }, props.options.map(function (option) {
            return h("option", { key: option.value, value: option.value }, option.label);
          })),
        });
      }

      /** 布尔开关：复选框加说明文案。 */
      function CheckField(props) {
        var hintId = props.hint ? props.id + "-hint" : null;
        return h("div", { className: "dle-field" }, [
          h("label", { className: "dle-switch", key: "switch", htmlFor: props.id }, [
            h("input", {
              id: props.id,
              name: props.id,
              type: "checkbox",
              checked: props.checked === true,
              disabled: props.disabled === true,
              "aria-describedby": joinIds([hintId]),
              onChange: function (event) { props.onChange(event.target.checked); },
            }, null),
            h("span", { key: "text" }, props.label),
          ]),
          props.hint ? h("p", { className: "dle-field-hint", key: "hint", id: hintId }, props.hint) : null,
        ]);
      }

      function TextAreaField(props) {
        var hintId = props.hint ? props.id + "-hint" : null;
        var errorId = props.error ? props.id + "-error" : null;
        return h(Field, {
          label: props.label,
          htmlFor: props.id,
          hint: props.hint,
          hintId: hintId,
          error: props.error,
          errorId: errorId,
          children: h("textarea", {
            id: props.id,
            name: props.id,
            className: "dle-textarea",
            rows: props.rows || 3,
            value: props.value,
            placeholder: props.placeholder,
            spellCheck: false,
            disabled: props.disabled === true,
            "aria-describedby": joinIds([hintId, errorId]),
            onChange: function (event) { props.onChange(event.target.value); },
          }, null),
        });
      }

      /**
       * 插件行配置页与设置分区的共用表单。
       *
       * 状态约定：baseline 是最近一次与宿主快照对齐的草稿；draft 是用户当前编辑值。
       * 宿主快照在未改动时被采纳；一旦 dirty 就保留本地草稿，保存时用基线对应的
       * revision 做 CAS，避免把别人已推进的配置覆盖掉。
       */
      function RuleFormPage(props) {
        var t = props.t;
        var form = props.form;
        var snapshot = form.state;

        var baselineState = React.useState(null);
        var baseline = baselineState[0];
        var setBaseline = baselineState[1];
        var draftState = React.useState(null);
        var draft = draftState[0];
        var setDraft = draftState[1];
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var messageState = React.useState(null);
        var message = messageState[0];
        var setMessage = messageState[1];
        var revisionRef = React.useRef(undefined);
        // 保存已被接受、等待宿主推送新快照时置位；期间避免旧快照把草稿/基线回退。
        var pendingSaveRef = React.useRef(null);
        // 同步提交锁：state 更新要等下一次渲染才生效，无法拦住同一 tick 内连续触发的 onSubmit。
        var savingRef = React.useRef(false);
        // 每个实例一个稳定前缀，保证同一实例多次重渲染后 id 不变、不同实例互不重复。
        var instanceRef = React.useRef(null);
        if (instanceRef.current === null) {
          instanceCounter += 1;
          instanceRef.current = "dle-inst" + instanceCounter;
        }
        var idPrefix = instanceRef.current + "-";

        var dirty = draft !== null && baseline !== null && !sameDraft(draft, baseline);

        React.useEffect(function () {
          if (!snapshot || snapshot.status !== "ready") return;
          var pending = pendingSaveRef.current;
          if (pending) {
            // 宿主尚未推进到已接受保存的新 revision：保留当前草稿与基线，等待新快照。
            if (typeof snapshot.revision !== "number" || snapshot.revision <= pending.revision) return;
            var savedIncoming = normalizeDraft(snapshot.value);
            pendingSaveRef.current = null;
            revisionRef.current = snapshot.revision;
            setBaseline(savedIncoming);
            // 保存后用户又做了新编辑则保留本地草稿，仅把基线推进到宿主已接受的值。
            if (!dirty) setDraft(cloneDraft(savedIncoming));
            return;
          }
          if (baseline !== null && dirty) return;
          if (baseline !== null && revisionRef.current === snapshot.revision) return;
          var incoming = normalizeDraft(snapshot.value);
          revisionRef.current = snapshot.revision;
          setBaseline(incoming);
          setDraft(cloneDraft(incoming));
        }, [snapshot, snapshot && snapshot.status, snapshot && snapshot.revision, baseline, dirty]);

        if (!snapshot || snapshot.status === "loading") {
          return h("p", { className: "dle-field-hint" }, text(t, "loading", UI_zh.loading));
        }
        if (snapshot.status === "unavailable") {
          return h("p", { className: "dle-field-hint" }, text(t, "unavailable", UI_zh.unavailable));
        }
        if (draft === null || baseline === null) {
          return h("p", { className: "dle-field-hint" }, text(t, "loading", UI_zh.loading));
        }

        var writable = snapshot.writable !== false;
        var disabled = busy || !writable;
        var errors = validateDraft(draft);
        var invalid = Object.keys(errors).length > 0;

        function update(changes) {
          setDraft(Object.assign({}, draft, changes));
          setMessage(null);
        }

        function setNumeric(key, value) {
          var changes = {};
          changes[key] = value;
          update(changes);
        }

        function toggleExempt(kind, checked) {
          var next = draft.exemptKinds.filter(function (item) { return item !== kind; });
          if (checked) next.push(kind);
          next = EXEMPT_KINDS.filter(function (item) { return next.indexOf(item) !== -1; });
          update({ exemptKinds: next });
        }

        function revert() {
          if (savingRef.current) return;
          setDraft(cloneDraft(baseline));
          setMessage(null);
        }

        function save() {
          if (savingRef.current || busy || !writable || !dirty || invalid) return;
          savingRef.current = true;
          setBusy(true);
          setMessage(null);
          // dirty 期间上面的 effect 不跟随宿主快照，revisionRef 记录的是本地基线对应的 revision。
          var revision = revisionRef.current === undefined ? snapshot.revision : revisionRef.current;
          Promise.resolve()
            .then(function () {
              return form.mutate([{ op: "set", path: [], value: toConfig(draft) }], revision);
            })
            .then(function (accepted) {
              savingRef.current = false;
              setBusy(false);
              if (accepted === false) {
                setMessage({ kind: "error", text: text(t, "saveFailed", UI_zh.saveFailed) });
                return;
              }
              // 宿主可能异步推进快照：记录本次保存对应的 revision，待快照前进后再对齐。
              pendingSaveRef.current = { revision: revision };
              setBaseline(cloneDraft(draft));
              revisionRef.current = revision;
              setMessage({ kind: "ok", text: text(t, "saved", UI_zh.saved) });
            })
            .catch(function (error) {
              savingRef.current = false;
              setBusy(false);
              var detail = error && error.message ? error.message : String(error);
              setMessage({ kind: "error", text: text(t, "saveRejected", UI_zh.saveRejected) + detail });
            });
        }

        function numericField(key) {
          var errorKey = errors[key];
          return h(NumberField, {
            key: key,
            id: idPrefix + key,
            label: text(t, key, UI_zh[key]),
            hint: text(t, key + "Hint", UI_zh[key + "Hint"]),
            value: draft[key],
            placeholder: key === "maxHashFileBytes" ? text(t, "maxHashFileBytesPlaceholder", UI_zh.maxHashFileBytesPlaceholder) : undefined,
            disabled: disabled,
            error: errorKey ? text(t, errorKey, UI_zh[errorKey]) : undefined,
            onChange: function (value) { setNumeric(key, value); },
          });
        }

        function switchField(rawId, labelKey, checked, onChange) {
          var id = idPrefix + rawId;
          return h(CheckField, {
            key: id,
            id: id,
            label: text(t, labelKey, UI_zh[labelKey]),
            hint: text(t, labelKey + "Hint", UI_zh[labelKey + "Hint"]),
            checked: checked === true,
            disabled: disabled,
            onChange: onChange,
          });
        }

        var modeDetailKey = "modeDetail" + draft.mode.charAt(0).toUpperCase() + draft.mode.slice(1);
        var statusText = busy
          ? text(t, "saving", UI_zh.saving)
          : !writable
            ? text(t, "readOnly", UI_zh.readOnly)
            : message
              ? message.text
              : dirty
                ? (invalid ? text(t, "invalidDraft", UI_zh.invalidDraft) : text(t, "dirty", UI_zh.dirty))
                : text(t, "noChange", UI_zh.noChange);

        return h("form", {
          className: "dle-form",
          onSubmit: function (event) { if (event && typeof event.preventDefault === "function") event.preventDefault(); save(); },
        }, [
          !writable ? h("p", { className: "dle-note", key: "readonly" }, text(t, "readOnly", UI_zh.readOnly)) : null,
          // 1) 运行模式
          h("section", { className: "dle-card", key: "mode" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secMode", UI_zh.secMode)),
            ]),
            h(SelectField, {
              key: "mode",
              id: idPrefix + "mode",
              label: text(t, "mode", UI_zh.mode),
              hint: text(t, "modeHint", UI_zh.modeHint),
              value: draft.mode,
              disabled: disabled,
              options: [
                { value: "observe", label: text(t, "modeObserve", UI_zh.modeObserve) },
                { value: "report", label: text(t, "modeReport", UI_zh.modeReport) },
                { value: "enforce", label: text(t, "modeEnforce", UI_zh.modeEnforce) },
              ],
              onChange: function (value) { update({ mode: value }); },
            }),
            h("p", { className: "dle-mode-detail", key: "detail" }, text(t, modeDetailKey, UI_zh[modeDetailKey])),
            h("p", { className: "dle-note", key: "enabled-note" }, text(t, "enabledNote", UI_zh.enabledNote)),
          ]),
          // 2) 检查点来源
          h("section", { className: "dle-card", key: "board" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secBoard", UI_zh.secBoard)),
            ]),
            h(SelectField, {
              key: "checkpointSource",
              id: idPrefix + "checkpointSource",
              label: text(t, "checkpointSource", UI_zh.checkpointSource),
              hint: text(t, "checkpointSourceHint", UI_zh.checkpointSourceHint),
              value: draft.checkpointSource,
              disabled: disabled,
              options: [
                { value: "report", label: text(t, "checkpointSourceReport", UI_zh.checkpointSourceReport) },
                { value: "timeline", label: text(t, "checkpointSourceTimeline", UI_zh.checkpointSourceTimeline) },
              ],
              onChange: function (value) { update({ checkpointSource: value }); },
            }),
            switchField("boardVerification", "boardVerification", draft.boardVerification, function (value) {
              update({ boardVerification: value });
            }),
            numericField("boardMaxTargetsPerTask"),
          ]),
          // 3) 检查点与步数阈值
          h("section", { className: "dle-card", key: "thresholds" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secThresholds", UI_zh.secThresholds)),
            ]),
            h("p", { className: "dle-field-hint", key: "hint" }, text(t, "thresholdsHint", UI_zh.thresholdsHint)),
            h("div", { className: "dle-grid", key: "grid" }, POSITIVE_INT_KEYS.map(numericField)),
          ]),
          // 3) 暂停条件
          h("section", { className: "dle-card", key: "pause" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secPause", UI_zh.secPause)),
            ]),
            h("p", { className: "dle-field-hint", key: "hint" }, text(t, "pauseHint", UI_zh.pauseHint)),
            BOOLEAN_KEYS.map(function (key) { return switchField(key, key, draft[key], function (value) {
              var changes = {};
              changes[key] = value;
              update(changes);
            }); }),
          ]),
          // 4) 豁免、交付与忽略路径
          h("section", { className: "dle-card", key: "paths" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secPaths", UI_zh.secPaths)),
            ]),
            h("p", { className: "dle-field-hint", key: "hint" }, text(t, "pathsHint", UI_zh.pathsHint)),
            h(Field, {
              key: "exemptKinds",
              label: text(t, "exemptKinds", UI_zh.exemptKinds),
              hint: text(t, "exemptKindsHint", UI_zh.exemptKindsHint),
              children: h("div", { className: "dle-check-list" }, EXEMPT_KINDS.map(function (kind) {
                var kindKey = "exempt" + kind.charAt(0).toUpperCase() + kind.slice(1);
                var id = idPrefix + "exempt-" + kind;
                return h("label", { className: "dle-check", key: kind, htmlFor: id }, [
                  h("input", {
                    id: id,
                    name: id,
                    type: "checkbox",
                    checked: draft.exemptKinds.indexOf(kind) !== -1,
                    disabled: disabled,
                    onChange: function (event) { toggleExempt(kind, event.target.checked); },
                  }, null),
                  h("span", { className: "dle-check-text", key: "text" }, [
                    h("span", { key: "label" }, text(t, kindKey, UI_zh[kindKey])),
                    h("span", { className: "dle-field-hint", key: "hint" }, text(t, kindKey + "Hint", UI_zh[kindKey + "Hint"])),
                  ]),
                ]);
              })),
            }),
            h(TextAreaField, {
              key: "deliverableRoots",
              id: idPrefix + "deliverableRoots",
              label: text(t, "deliverableRoots", UI_zh.deliverableRoots),
              hint: text(t, "deliverableRootsHint", UI_zh.deliverableRootsHint),
              value: draft.deliverableRoots,
              placeholder: text(t, "deliverableRootsPlaceholder", UI_zh.deliverableRootsPlaceholder),
              disabled: disabled,
              onChange: function (value) { update({ deliverableRoots: value }); },
            }),
            h(TextAreaField, {
              key: "ignoredRoots",
              id: idPrefix + "ignoredRoots",
              label: text(t, "ignoredRoots", UI_zh.ignoredRoots),
              hint: text(t, "ignoredRootsHint", UI_zh.ignoredRootsHint),
              value: draft.ignoredRoots,
              placeholder: text(t, "ignoredRootsPlaceholder", UI_zh.ignoredRootsPlaceholder),
              disabled: disabled,
              onChange: function (value) { update({ ignoredRoots: value }); },
            }),
            numericField("maxHashFileBytes"),
          ]),
          // 5) 提示词与语言
          h("section", { className: "dle-card", key: "prompt" }, [
            h("div", { className: "dle-card-head", key: "head" }, [
              h("h3", { className: "dle-card-title", key: "title" }, text(t, "secPrompt", UI_zh.secPrompt)),
            ]),
            h("p", { className: "dle-field-hint", key: "hint" }, text(t, "promptHint", UI_zh.promptHint)),
            switchField("prompt-rules", "rules", draft.prompt.rules, function (value) {
              update({ prompt: Object.assign({}, draft.prompt, { rules: value }) });
            }),
            h(TextAreaField, {
              key: "rulesText",
              id: idPrefix + "prompt-rulesText",
              label: text(t, "rulesText", UI_zh.rulesText),
              hint: text(t, "rulesTextHint", UI_zh.rulesTextHint),
              value: draft.prompt.rulesText,
              placeholder: text(t, "rulesTextPlaceholder", UI_zh.rulesTextPlaceholder),
              disabled: disabled,
              rows: 5,
              onChange: function (value) { update({ prompt: Object.assign({}, draft.prompt, { rulesText: value }) }); },
            }),
            switchField("prompt-postCompactionReminder", "postCompactionReminder", draft.prompt.postCompactionReminder, function (value) {
              update({ prompt: Object.assign({}, draft.prompt, { postCompactionReminder: value }) });
            }),
            h(SelectField, {
              key: "language",
              id: idPrefix + "ui-language",
              label: text(t, "language", UI_zh.language),
              hint: text(t, "languageHint", UI_zh.languageHint),
              value: draft.ui.language,
              disabled: disabled,
              options: [
                { value: "auto", label: text(t, "languageAuto", UI_zh.languageAuto) },
                { value: "zh", label: text(t, "languageZh", UI_zh.languageZh) },
                { value: "en", label: text(t, "languageEn", UI_zh.languageEn) },
              ],
              onChange: function (value) { update({ ui: { language: value } }); },
            }),
          ]),
          // 页脚：保存 / 还原 / 消息 / 状态
          h("div", { className: "dle-actions", key: "footer" }, [
            h("button", {
              key: "save",
              type: "submit",
              className: "dle-button dle-button-primary",
              disabled: busy || !writable || !dirty || invalid,
            }, text(t, "save", UI_zh.save)),
            h("button", {
              key: "revert",
              type: "button",
              className: "dle-button",
              disabled: busy || !writable || !dirty,
              onClick: revert,
            }, text(t, "revert", UI_zh.revert)),
            // 消息节点常驻，避免动态插入的 live region 被读屏漏报；无消息时不带 alert/status 角色。
            h("p", {
              key: "message",
              className: "dle-message" + (!message
                ? ""
                : message.kind === "error" ? " dle-message-error" : " dle-message-ok"),
              role: !message ? undefined : message.kind === "error" ? "alert" : "status",
              "aria-live": !message ? "polite" : message.kind === "error" ? "assertive" : "polite",
            }, message ? message.text : ""),
            h("span", { key: "state", className: "dle-status", role: "status", "aria-live": "polite" }, message ? "" : statusText),
          ]),
        ]);
      }

      /** 设置分区里实际订阅配置快照的子组件：useConfigForm 由宿主注入，此处无条件调用。 */
      function RuleFormSectionHooks(props) {
        var t = props.t;
        var snapshot = props.useConfigForm(function (value) { return value; });
        var form = snapshot === undefined ? null : { state: snapshot, mutate: props.mutate };
        return formUsable(form)
          ? h(RuleFormPage, { key: "form", t: t, form: form })
          : h("p", { className: "dle-field-hint", key: "empty" }, text(t, "unavailable", UI_zh.unavailable));
      }

      /** slot 入口：summary 视图只给一句话，page 视图在表单可用时渲染完整表单。 */
      function RuleForm(props) {
        if (!h) return null;
        if (props.view === "summary") {
          return h("span", { className: "dle-summary" }, text(props.t, "summary", UI_zh.summary));
        }
        if (!formUsable(props.form)) {
          return h("p", { className: "dle-field-hint" }, text(props.t, "unavailable", UI_zh.unavailable));
        }
        return h(RuleFormPage, props);
      }

      /**
       * 设置面板里的整页入口。
       *
       * 宿主把注册项 inject 返回对象的 hooks.<name> 映射为组件的 use<Name> prop，
       * 因此这里用 useConfigForm 订阅 ConfigFormController 快照，再与同一注册项
       * 的 mutate 透传字段拼成 RuleFormPage 认识的 form。
       */
      function RuleFormSection(props) {
        if (!h) return null;
        var t = props.t;
        var hasHook = typeof props.useConfigForm === "function";
        return h("div", { className: "dle-section" }, [
          h("h2", { className: "dle-section-title", key: "title" }, text(t, "settingsTitle", UI_zh.settingsTitle)),
          h("p", { className: "dle-field-hint", key: "hint" }, text(t, "settingsHint", UI_zh.settingsHint)),
          hasHook
            ? h(RuleFormSectionHooks, { key: "form", t: t, mutate: props.mutate, useConfigForm: props.useConfigForm })
            : h("p", { className: "dle-field-hint", key: "empty" }, text(t, "unavailable", UI_zh.unavailable)),
        ]);
      }

      // ---------------------------------------------------------------- 插件注册
      var inject = ["slots", "locale", "configForms"];

      /** 在 effect 可用时经其托管副作用；否则直接执行工厂（仅用于最小宿主替身）。 */
      function runEffect(ctx, factory, label) {
        if (typeof ctx.effect === "function") return ctx.effect(factory, label);
        return factory();
      }

      function apply(ctx) {
        if (!React || typeof React.createElement !== "function") return;
        if (!ctx || !ctx.slots || !ctx.locale) return;

        if (typeof ctx.locale.register === "function") {
          runEffect(ctx, function () {
            return ctx.locale.register(NS, { zh: UI_zh, en: UI_en });
          }, "dsh-loop-escape: locale");
        }

        // 样式安装同样放进 effect：卸载时由宿主回收，避免热重载残留失效的 style 节点。
        runEffect(ctx, function () { return installStyles(); }, "dsh-loop-escape: styles");

        if (typeof ctx.slots.inject !== "function") return;
        ctx.slots.inject("plugins.row.config", function () {
          return ctx.slots.register(
            { name: "plugins.row.config", key: SLOT_KEY, locale: NS, order: 10 },
            RuleForm,
          );
        });

        // 设置面板直达入口：与插件行详情页共用 ROW_ID 作为配置 namespace，读写同一份配置。
        var navT = typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : null;
        var configForms = ctx.configForms;
        if (configForms && typeof configForms.get === "function") {
          ctx.slots.inject("settings.section", function () {
            var controller = configForms.get(ROW_ID);
            return ctx.slots.register(
              {
                name: "settings.section",
                id: ROW_ID,
                order: 20,
                label: function () { return text(navT, "settingsNav", UI_zh.settingsNav); },
                locale: NS,
                inject: function () {
                  return {
                    hooks: { configForm: controller },
                    mutate: function (ops, revision) { return controller.mutate(ops, revision); },
                  };
                },
              },
              RuleFormSection,
            );
          });
        }
      }

      exports.inject = inject;
      exports.apply = apply;
      exports.UI_zh = UI_zh;
      exports.UI_en = UI_en;
      exports.__internals = {
        NS: NS,
        ROW_ID: ROW_ID,
        SLOT_KEY: SLOT_KEY,
        DEFAULTS: DEFAULTS,
        MODES: MODES,
        CHECKPOINT_SOURCES: CHECKPOINT_SOURCES,
        normalizeCheckpointSource: normalizeCheckpointSource,
        LEGACY_MODE_ALIASES: LEGACY_MODE_ALIASES,
        EXEMPT_KINDS: EXEMPT_KINDS,
        LANGUAGES: LANGUAGES,
        DEFAULT_IGNORED_ROOTS: DEFAULT_IGNORED_ROOTS,
        CSS: CSS,
        normalizeDraft: normalizeDraft,
        cloneDraft: cloneDraft,
        sameDraft: sameDraft,
        toConfig: toConfig,
        validateDraft: validateDraft,
        splitLines: splitLines,
        formUsable: formUsable,
      };

      module.exports = exports;
      return module.exports;
    },
  });
})(typeof window !== "undefined" ? window : typeof self !== "undefined" ? self : null);
