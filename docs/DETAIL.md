# dsh-loop-escape 详细说明

## 概述

dsh-loop-escape 是面向实现类长任务的 DSH Host 插件。它做两件事：

1. 用常驻规则和压缩后提醒降低“把设计取舍当未知事实、反复调查不落盘”的概率。
2. 用步骤级检查点和结构化报告 `loop_escape_report` 强制自检；在显式开启的 `enforce` 模式下，必要时暂停自动推进并把控制交还用户。

默认 `mode: report`：注入检查点消息并要求模型调用 `loop_escape_report` 结构化自检，记录进展与 `wouldPause` 统计，但不暂停、不取消当前轮、不暂停 goal；`enforce` 才强制暂停。若需只观测可显式设 `mode: observe`（不进入检查点、不注入检查点消息、不暂停）。提示词层的常驻规则段（`prompt.rules`）与压缩后提醒（`prompt.postCompactionReminder`）按各自开关独立生效。插件不修改用户 `AGENTS.md`、不改 DSH 主机代码、不限制推理档位、不评估实现是否正确、不做子代理协作自检。

## 运行模式

| 模式 | 检查点注入与报告 | 进展/报告统计 | 暂停 |
| --- | --- | --- | --- |
| `observe`（观察，显式可选；旧名 `shadow`） | 否：不进入检查点、不注入检查点消息，只记录 `wouldCheckpoint` / `wouldPause`（常驻规则段与压缩后提醒按 `prompt.rules` / `prompt.postCompactionReminder` 独立注入） | 只记录步骤计数与 `wouldCheckpoint` / `wouldPause`，不结算报告 | 否 |
| `report`（默认，只收报告；旧名 `audit`） | 是：注入检查点并收报告 | 是；记录 `wouldPause` | 否，不调用 cancel 或 goals.pause |
| `enforce`（强制；旧名 `active`） | 是 | 是 | 是，普通轮 cancel；goal 轮先 pause goal 再 cancel |

`enabled: false` 时不注册任何工具、提示词段或监听器。插件入口 `inject` 为空，报告工具与常驻规则段分别通过 `ctx.inject(['tools'])`、`ctx.inject(['systemPrompt'])` 子 fiber 在对应服务就绪后注册：服务晚于插件提供时会自动补注册，替换时重新注册，并随插件卸载释放（避免冷启动时 `ctx.get('tools')` 返回空而静默跳过注册）。`telemetry` 无效：插件不发起远程请求，也不写额外观察文件，仅在宿主日志记录客观步骤结算。

## 配置说明

配置通过 `@deepseek-ai/schemastery` schema（`lib/schema.js`）声明，并在 DSH 的配置表单中开放以下可编辑字段（除 `enabled`/`telemetry` 外全部为 `.volatile()`）。`lib/config.js` 的 `normalizeConfig` 会先递归解包 volatile 引用，再按本节规则容错规整；因此手写配置中的旧名或非法类型不会阻止插件激活，只在启动与热更新时输出审计告警。

### 顶层开关

- `enabled`（默认 `true`）：总开关。
- `mode`（默认 `report`）：`observe | report | enforce`，见上表。旧名 `shadow | audit | active` 仍兼容并映射到新名（启动审计提示改用新名）；无效值回退 `report`。
- `firstCheckpointSteps`（默认 `20`）：连续无有效交付达到该步数后，**下一个模型步骤**为检查点步骤。
- `repeatIntervalSteps`（默认 `10`）：检查点步骤结束后若仍无有效交付，下一次检查点为 `当前步数 + repeatIntervalSteps`。
- `maxStepsPerTurn`（默认 `120`）：本轮无有效交付步数硬上限；达到即暂停，先于接受该步报告。
- `maxCheckpointsPerTurn`（默认 `8`）：本轮已进入的检查点步骤次数硬上限；达到即暂停。
- `maxBarrenCheckpoints`（默认 `4`）：连续无有效交付的合规检查点达到即暂停；只有有效交付、新真实用户消息或恢复清零。
- `noProgressPauseAfter`（默认 `2`）：连续 `no_progress` 报告达到即暂停。
- `pauseOnMissedCommitment`（默认 `true`）：已有 `commit_write` 承诺且到期仍未命中目标时是否暂停。设为 `false` 时该情形只展示不暂停，但也不接受新的 `commit_write` 续期。
- `pauseOnMissingReport`（默认 `true`）：检查点步骤缺少合规报告（含校验失败/执行错误）时是否暂停。
- `pauseOnNeedUser`（默认 `true`）：报告 `need_user` 时是否暂停并向用户展示问题。
- `pauseGoalRounds`（默认 `true`）：goal 自动轮是否允许暂停 goal；缺少 goals 服务或设为 `false` 时 goal 轮只提醒不暂停。

### 豁免与交付路径

- `exemptKinds`（默认 `[research, readonly, debug]`）：允许用户通过真实用户消息设置的豁免类型。
- `deliverableRoots`（默认 `[]`）：明确配置的交付根目录；**留空表示进展统计未启用**，不结算任何写入，`commit_write` 也不可用。相对路径相对于会话 cwd。
- `ignoredRoots`（默认 `[_sandbox, node_modules, target, .git, dist, build, __pycache__, .venv, coverage, .pytest_cache, '*.tsbuildinfo', '*.lock']`）：目录段、相对前缀或简单 `*`/`?` 通配；`_sandbox`、`.loop-escape`、`.loop_escape` 与决策记录文件名（如 `decisions.md`）始终排除，不可作为交付路径。
- `maxHashFileBytes`（默认 `1048576`）：超过该大小的文件只按 stat 观测，不结算内容进展。

### 提示词层

- `prompt.rules`（默认 `true`）：注册 `loop-escape:rules` 常驻段落。
- `prompt.rulesText`（默认 `null`）：完全覆盖常驻段落文本；`null` 使用内置中文/英文规则，按 `ui.language` 选择。
- `prompt.postCompactionReminder`（默认 `true`）：检测到替换型压缩完成后，在最早可安全追加的请求边界注入一次复用提醒。
- `ui.language`（默认 `auto`）：`auto | zh | en`；`auto` 优先按当前真实用户消息、否则按最近一次真实用户消息是否含中文字符选择（仍为空时回退中文）。

### 配置界面与热更新

- **入口**：DSH Web 客户端中的「设置 → 跳出循环」分区（`settings.section` 槽位）与插件管理器插件行详情页的配置页（`plugins.row.config` 槽位）。两者都通过客户端的 `configForms` 服务读写 `loop-escape` 这个 namespace（Loader 行 id），即同一份配置。
- **字段分组**：运行模式、检查点与步数阈值、暂停条件、豁免/交付/忽略路径、提示词与语言。界面文案提供中英文，其他宿主界面语言回退英文；数值字段在客户端先校验再保存，非法草稿禁用保存按钮并就地给出错误。
- **enabled 不在表单中**：`enabled` 是普通（非 volatile）字段，需在配置文件中修改插件行的 `config.enabled`；插件管理器的行开关控制整个插件是否运行，二者作用不同。`config.enabled: false` 时即使行开关打开，`apply` 也会提前返回，不注册任何监听、工具或规则段；保存其他字段不会改变这一状态，通过界面无法改回 `enabled`。
- **保存与还原**：保存通过 `configForms` 的 `mutate` 整表提交所有 volatile 字段，宿主 Settings 写入 profile 的 `cordis.patch.yml` 顶层覆盖项（不改 bundle 自带的 `- insert` 块），随后 Loader 原地更新 volatile 引用，不重启插件。遇到 revision 冲突或写入被拒时界面显示错误并保留草稿，可点击「还原」回到宿主当前值。
- **`telemetry` 不在表单中**：该字段恒不生效，界面不提供开关。
- **手写配置兼容**：schema 字段采用宽松类型（顶层字段 `Schema.any()`，`prompt`、`ui` 子对象声明 `.loose()`），仅声明默认值与 volatile 标记；旧模式名 `shadow`/`audit`/`active` 与类型不合法的值（包括 `prompt`/`ui` 容器本身）由 `normalizeConfig` 映射或回退默认值，并由 `auditConfig` 在启动及 `loader/volatile-update` 后记录告警。

## dsh-ops 适配

安装 dsh-ops 时，其 `ops-ptc` 预设的 surface lock（`lib/ptc/surface-lock.js`）在启用 `toolIndexFile` 后调用 `tools.restrict({ deny })` 隐藏所有不在 keep 列表中的非 `ops_` 前缀继承工具，全局注册的 `loop_escape_report` 因此不可见。DSH 的 restriction 只作用于 inherited 工具（`ToolsService.visible()` 中 own layer 候选不受 restriction 约束），本插件在每次 `agent/created` 时经 `agent.ctx` 的 `tools` 服务为该 agent 注册一份 `loop_escape_report`，随 `agent/disposed` 释放，并在 `apply` 时补注册 `agents.list()` 中已存在的活跃 agent。全局注册保留，未安装 dsh-ops 的宿主行为不变；`npm test` 中 `test/agent-scope.test.js` 以模拟 inherited restrict 覆盖该回归。

## 步骤与检查点语义

- 只有真实 `session/event` 的 `step/start` 计 1 步；同一步内重试不新增 `step/start`，不重计；`run_code` 内嵌套工具仍只占模型一步。子代理会话（`header.origin === 'subagent'`）完全忽略。
- `run_code`（PTC）内调用 `loop_escape_report` 时宿主写 `tool/ptc-dispatch-start` 与 `tool/ptc-dispatch`（`subCallId`）；状态机将它们分别视为调用与结果，非错误结果视为通过。
- `firstCheckpointSteps: 20` 表示连续 20 个模型步骤没有有效交付后，第 21 个模型步骤进入检查点。检查点步骤的 `agent/pre-step` 在模型调用前注入检查点消息；该步结束时读取 `tool/call` 与 `tool/result`。
- 检查点步骤内若存在可归属的有效交付写入：按新进展结算并清除该检查点要求，不因缺报暂停。
- 否则需有一次成功的 `loop_escape_report` 调用且参数通过 validateReport 二次校验；缺报、execute 抛 `ToolArgsError`、重复报告任一失败、或参数不合法，均记不合规。`pauseOnMissingReport: true` 时立即进入暂停判定。
- 硬上限（`maxStepsPerTurn` 或 `maxCheckpointsPerTurn`）在该步无有效交付时先于接受报告，报告合规也不能续期。

## 报告工具 `loop_escape_report`

参数形态：

- `evidence`: 数组，元素 `{ ref, claim, changesKnownConclusion }`，三者均须非空字符串。`outcome=new_evidence` 时至少一条；`ref` 必须命中本周期工具调用 ID、非报告工具结果 ID、或会话 cwd 内已存在的普通文件（配置了 `deliverableRoots` 时还须位于某个交付根内；相对路径优先，超过 `maxHashFileBytes` 的大文件同样按存在处理）。目录、cwd 外绝对路径、`~` 家目录写法以及工具名/方法名（如 `cua_run_code`）都不是有效引用；文件存在性不受 `ignoredRoots`、内置排除目录或决策记录文件名限制，这些排除只约束交付进展结算与 `commit_write` 目标。校验失败时按原因给出提示：`outside-workspace`（cwd 外）、`outside-deliverable-root`（交付根外）、`not-a-file`（目录或非普通文件）、`missing`（文件不存在）、`tilde`（`~` 不展开）、`inspect-error`（读取失败，附错误信息）、`empty`，其余回退为 `reference not found in current period`。
- `decisions`: 数组，元素 `{ topic, classification, choice?, reason? }`；`classification` 为 `fact_unknown` 或 `design_decision`；设计决策须同时给出非空 `choice` 与 `reason`。
- `outcome`: `new_evidence | commit_write | need_user | no_progress | stalled`。
- `nextAction`: 对象，`summary` 须非空；`new_evidence` 须 `check` 非空；`commit_write` 须 `targetPath` 指向 `deliverableRoots` 内、且不在 `ignoredRoots`/`_sandbox`/决策记录中的文件；`need_user` 须 `question` 非空；`stalled` 须 `blocker` 非空；`no_progress` 不得给 `targetPath`。
- 未知顶层/嵌套字段一律拒绝；v1 不包含也不接受 `delegation`。

校验在 `execute` 中手写实现并抛出宿主 `ToolArgsError`；判定由 `lib/core.js` 的 `evidenceRefCheck`（布尔封装 `evidenceRefExists` 保留兼容）完成，`validateReport` 将其失败原因映射为上述可操作提示。结构校验只证明字段与引用存在，不能证明语义真实，也不评估实现正确性。

## outcome 结算表（enforce 模式）

- `new_evidence`：接受；`stallStreak=0`，`barrenStreak+=1`，`nextCheckpointAt=当前步数+repeatIntervalSteps`；达到 `maxBarrenCheckpoints` 暂停。
- `commit_write`：若已有未兑现承诺且未命中其目标，立即按 `missed-commitment` 暂停（不续期）；否则记录该路径承诺；`stallStreak=0`，`barrenStreak+=1`，安排下次检查点。
- `no_progress`：`stallStreak+=1`，`barrenStreak+=1`；达到 `noProgressPauseAfter` 暂停，否则安排下次检查点。
- `stalled`：立即暂停并展示 `blocker`。
- `need_user`：立即暂停并展示 `question`；记录报告调用 ID 作为 `questionId`（若同一步有 `ask_user_question` 调用则记录该调用 ID 以便关联 timed 问答答案）。检查点消息明确要求本步不要同时调用阻塞式 `ask_user_question`。
- 缺报/不合规：`pauseOnMissingReport` 为 true 时立即暂停。
- 任一检查点结果后，若本步无可归属有效交付且触发硬上限，硬上限优先。

## 有效交付写入判定

只抓取 `fs/write-intent`、`fs/edit-intent` 中顶层、本地（`exec.host === undefined`、`exec.parent === undefined`）、工具名为 `write` / `edit` / `apply_patch` 的调用前基线，并在 `step/end` 读取最终文件比较。`observe`/`report`/`enforce` 均采集写入意图（`observe` 只参与交付结算展示，不进入检查点、不暂停）；仅对落在 `deliverableRoots` 内且未被忽略的路径读取并哈希文件基线，根外/未配置/忽略路径只记录意图（`baseline=null`）；单步最多记录 64 条写入意图，超出后告警一次并忽略。

结算要求：对应 `tool/result` 非错误；路径在 `deliverableRoots` 内且非忽略、非自检/决策记录；文本先去 UTF-8 BOM、统一换行、去除所有空白后 SHA-256，二进制/非法 UTF-8 用原始字节 SHA-256；与写前基线不同；新哈希不在该路径本轮已计入集合（初始包含基线）；文件未超 `maxHashFileBytes`。只有以上条件全部满足，才把 `stepsSinceProgress=0`、`nextCheckpointAt=firstCheckpointSteps+1`（实现中按检查点步编号）、清零 `stallStreak`/`barrenStreak`；只有写入了当前承诺目标（或承诺目录）才清 `commitment`。

`run_code`/bash/脚本/后台/子代理写入、跨会话并发、删除、失败写入、只改空白/换行/BOM、大文件、移动到已计入哈希的回退都不结算；`deliverableRoots` 为空时仅记录 `not-configured`。

## 压缩检测与提醒

- 仅 `user/message` 且 `source.kind === 'compact-checkpoint'`（非 prune；若事件带 `surfaceOp` 则要求 `op: 'replace'`）置换 `postCompactionReminder`。
- 下一次 `agent/pre-step` 且 `prompt.postCompactionReminder=true` 时追加一条来源为 `loop-escape`、`form:'notice'`、`summary:'loop-escape post-compaction reminder'` 的消息，只注入一次。若该步是检查点步，与检查点消息合并追加。
- 压缩不修改步数、检查点、stall/barren、承诺或豁免。

## 暂停、goal 与恢复

- `step/end` 的 `session/event` 回调只更新纯状态并置 `pendingPause`，**绝不**在此同步调用 `goals.pause`（会与会话 append 发布期重入）。`session/event` 回调只做状态折叠；实际暂停由 `queueMicrotask` 在发布结束后执行。
- 宿主胶水用 `queueMicrotask` 在发布结束后执行：
  - 普通轮：`agent.cancel({ kind:'hook', reason:'loop-escape-paused: <说明>' }, { keepInbox: true })`。
  - goal 轮：若 `goals` 服务存在且 `pauseGoalRounds=true`，先重取 `goals.get(agent)` → 仅当 `phase==='active'` 用最新 `{id,revision}` 调 `goals.pause` → 确认返回或重读为 `paused` → 再 cancel（实现不额外校验 revision 是否前进）；遇 `GOAL_STALE_REVISION` 重取一次。失败则记录错误且不宣称已暂停。若 driver 在 paused 时已自行取消当前轮，cancel 仍幂等调用。
  - 缺 goals 服务、`pauseGoalRounds=false`：在 `enforce` 模式下 goal 轮降级为只记录、不设置暂停、不 cancel（`effectiveMode='report'`）；`observe`/`report` 保持原模式。
- 恢复入口（清 `paused`、`pendingPause`、`questionId`、`goalPaused`、计数与承诺，保留当前豁免；只有新的真实用户轮按新消息重解析豁免）：新的真实 `user/message`（`source.kind==='user'`）；与暂停 `questionId` 匹配的 `user-question-reply` 答案消息，或同 `questionId` 且非错误的 `tool/result` 工具回复事件；`goal/change` 的 `operation:'resume'` 且 `phase:'active'`。超时/迟到重复事件幂等。
- `agent/pre-step` 的上一轮预清（`USER_PRECLAIM`）仅在 `await next()` 明确返回 `enter`、信号未取消且配置仍启用后执行；被拒、抛错或取消时不改动状态、不注入消息。`pendingPause` 在无活跃 Agent 或微任务执行前模式已切离 `enforce` 时分别以 `NO_LIVE_AGENT` / `MODE_NOT_ENFORCE` 事件清理，避免残留抑制后续检查点。goal 轮 `goals.pause` 成功后取消当前轮失败（`agent.cancel` 不可用/抛错）会记录告警，并在 `PAUSE_DONE` 信息的 `cancelSkipped: true` 中体现。
- 历史回放：重载/重启并回放旧日志时，不继承旧用户指令豁免、旧压缩提醒、旧问答恢复；含 `loop-escape-paused:` hook 原因的 `turn/end` 可重建暂停显示，但步骤级写基线只存在于内存，重启前未结算的当步写入不会被补计。

## 运行验证摘要

- 在 DSH 0.3.0-rc.4 的真实会话中验证过 `report` 模式：检查点步骤收到来源为 `loop-escape` 的检查点消息，`loop_escape_report`（含经 `run_code` 的 PTC 嵌套调用）提交合规报告后返回 accepted，只记录报告、不设置 `pendingPause`；缺报检查点只记录 `wouldPause`。
- 在 DSH 0.3.0-rc.4 的真实会话中验证过 `enforce` 模式：检查点未提交报告时，`step/end` 先置 `pendingPause`，随后在微任务中调用取消，`turn/end` 记录 `reason.kind='aborted'`、`hook` 原因且文本以 `loop-escape-paused:` 开头。
- 插件重载或进程重启后，`paused` 可由 `turn/end` 的 hook 原因重建；实测中切回显式配置的 `observe` 后不再出现检查点注入。

## 已知局限与未实测项

- 本包按 DSH 0.3.0-rc.4 的安装包源码静态核对编写。已在 DSH 0.3.0-rc.4 上实测：tarball 安装与激活、`loop_escape_report` 调用（含 PTC）、report 模式真实检查点注入与报告结算、enforce 模式真实缺报暂停与自动取消（`turn/end` 为 `aborted/hook`，原因前缀 `loop-escape-paused:`），以及实测中切回显式配置的 `observe` 后检查点注入停止。
- 仍未端到端实测：goal 自动轮的 `goals.pause` 与 `goal/change` 恢复、上下文压缩后的提醒、用户问答恢复事件、重启后的日志重建与写入归属；这些路径只有单元测试或静态代码覆盖。
- Host 包为 ESM：核心只使用 Node.js 内置模块（`node:path`/`node:fs`/`node:crypto`），工具定义、`ToolArgsError` 与消息构造由 `lib/host-runtime.js` 与 `lib/report.js` 在本地实现；配置 schema 以 peer 依赖方式引用宿主提供的 `@deepseek-ai/schemastery`。客户端 `lib/client.js` 为手写浏览器 bundle，只通过宿主模块表 `require('react')`，不导入其他 DSH 客户端包或第三方依赖。
- 不覆盖模型在检查点前直接文本结束、完全不调工具的情形；配置界面之外没有独立状态条或运行状态面板。配置界面的浏览器端到端体验（实际 DSH Web 中加载、双主题视觉、真正写盘与冲突提示）未在当前验证环境实测，仅完成源码静态核对、模块语法检查与单元/渲染冒烟测试。
- 不读取/写入 `telemetry` 数据，不访问网络；日志只使用 DSH `ctx.logger`。
- 结构校验不能替代用户监督；`new_evidence` 的真实性由用户评审。
- 报告仅在检查点步骤作为失败判定依据；非检查点步骤出现报告工具调用不改变计数。
