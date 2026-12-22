# DSH 跳出循环插件（dsh-loop-escape）设计说明

> 本文说明 dsh-loop-escape 的设计动机、分层架构、状态语义与风险边界，面向希望理解或参与该插件的读者。配置键、默认值与逐项行为以 [详细说明](DETAIL.md) 和源码为准。

## 1. 背景与问题

实现类长任务中，模型可能陷入**认知层面的调查循环**，而不是机械重复同一次调用：

- 把本应现场拍板的设计取舍（字段范围、兼容策略、边界处理等）当成尚待查清的事实，反复取证；
- 同一文件被多次读取，结论没有推进，也没有交付物变化；
- 上下文压缩后，摘要里残留的“待定”条目缺少约束力，模型回头重读原始材料，重新展开已定问题；
- 缺少强制收敛点：长时间没有进展时，没有时点要求模型说明结论、给出默认决策或承认卡住；自动摘要又可能缺失，外部难以察觉失速。

根因不在于机械重复，而在于“事实未知”与“决策未知”被混为一谈，同时规则文本只是软约束，缺少触发条件与执行机制。

## 2. 定位与目标

**定位**：面向 DSH 实现类长任务的通用 Host 插件，只依赖 DSH 公开扩展点，不绑定特定模型、供应商、任务板、UI 插件或本地路径。默认 `report`（注入检查点并收集结构化自检报告，只记录 `wouldPause` 统计，不暂停也不取消当前轮）；强制暂停由使用者显式开启 `enforce`，`observe` 保留为可显式选择的只观测模式。

**总目标**：提示词层降低调查空转的发生概率；运行时层对仍无实质进展的轮次强制自检，并在必要时暂停自动推进、把控制交还用户。

**非目标**：

- 不限制推理档位，不修改推理预算或超时；
- 不改工具权限，不做工具级拦截或命令分类；
- 不修改 DSH 主干，不修改用户的 `AGENTS.md`；
- 不评估实现是否正确，不判断报告语义真伪；
- v1 不做子代理协作自检；
- 不替用户做需求决策。

## 3. 设计原则

1. **提示词层与运行时强制层分离**：前者是软约束，遵循程度取决于模型；后者只做可验证的部分（计数、报告结构、缺报判定、暂停），不声称能判断报告真伪。两层同仓、各自可开关、各自验收。
2. **用步骤数触发，不用工具种类猜测**：步骤数只是触发检查点的可观测计数，不判断某个工具是否“允许”，不做只读分类或嵌套调用拦截；但步骤内产出的进展必须能归属到本会话的交付路径写入。
3. **强制的是“给出自检结论”，不是“必须立刻交付”**：一次真诚的“需要用户决定”或“已卡住”也要能暴露给用户，而不是被迫编造假决策。
4. **区分事实未知与决策未知**：可查清的事实允许继续查；多个方案都可行、选错可回退的取舍，按最小改动、最保守的默认值当场拍板并写决策记录；只有涉及不可逆后果、需求冲突、验收标准或用户明确偏好时才提问。
5. **进展只认可归属的交付变化**：只结算本会话可归属、在交付路径内且归一化内容确有新变化的成功写入；报告、决策记录、探针、缓存、忽略目录、回退到已计入状态以及无归属的并发/脚本变更都不清零计数。
6. **不误伤合法调研**：用户可通过真实用户消息中的显式指令，为当前任务设置只调研、只读审查或排障豁免，跳过检查点与暂停；模型只能申请或提问，不能自报生效。
7. **配置外置、不改用户规则文件**：阈值、路径、文案、开关全部走插件配置；提示词经 `ctx.systemPrompt.section()` 注入，不写入用户文件。
8. **可关闭、可回退、无遥测**：任一能力可单独关闭；不发起远程请求，不写额外观察文件，观测摘要只进宿主日志。

## 4. 提示词层

提示词层对应根因中的“把决策当未知”“压缩后重开已定问题”“子代理回报成为重开理由”，通过三处内容生效：

| 注入点 | 内容 | 时机 | 开关 |
| --- | --- | --- | --- |
| `ctx.systemPrompt.section()` 常驻段（`loop-escape:rules`） | 收敛规则全文，按 `ui.language` 选择内置中文或英文默认文本（`auto` 跟随最近真实用户消息是否含中文字符） | 每次组装系统提示词时 | `prompt.rules` |
| 压缩后提醒 | 一条来源为 `loop-escape` 的 notice 消息：先复用决策记录与已查证事实，只有易漂移状态才刷新，不得把压缩摘要里的“待定”原样带入下一段调查 | 检测到替换型压缩完成后，在下一个 `agent/pre-step` 注入一次 | `prompt.postCompactionReminder` |
| 检查点消息 | 结构化自检要求与客观统计 | 到达步数阈值的检查点步骤 | 属运行时层，见 §5 |

内置常驻规则概括为以下要点（`prompt.rulesText` 可整体覆盖，`prompt.rules: false` 关闭）：

- 开工即指明首个交付位置；范围开放时先向用户确认范围，不把“顺便补一下”扩成无边界调查。
- 事实未知可查；可回退的设计取舍当场按最小改动、最保守默认值拍板并写入决策记录；只在不可逆后果、需求冲突、验收标准或明确偏好时向用户提问，一次只问最关键的一个。
- 一旦拍板不再重开；后续证据若推翻，必须指出哪条旧结论为假。
- 压缩后先读决策记录与已查证事实并直接复用；路径、行号、版本、配置值等易漂移状态在引用前刷新一次。
- 未变更文件的重复读取不是新证据；继续取证前先说明上次结论哪里不足、本次要消除哪一项不确定。
- 自检报告、决策记录、任务板与探针写入不算交付进展；只有可归属的交付路径真实改动才算。
- 子代理回报只作输入，由主代理一次性取舍落盘；其保留意见不构成重开同一调查的理由。

插件不修改用户的 `AGENTS.md`；若用户规则文件与插件文本冲突，以用户规则为准。

## 5. 运行时强制层

### 5.1 宿主接缝

| 能力 | 宿主接缝 | 用途 |
| --- | --- | --- |
| 步骤事件 | `session/event` 中的 `step/start`、`step/end`；重试只产生 `assistant/attempt`，不新增 `step/start` | 一个模型步骤计 1 步，不数工具调用、不数重试 |
| 检查点注入 | `agent/pre-step` 返回带追加消息的 decision；消息为 `form:'notice'` 的 user 消息，带自定义 `source` | 检查点步骤的模型请求立即看到要求，不额外耗一轮 |
| 报告与校验 | `ctx.tools.register` 注册 `loop_escape_report`；宿主 schema 做基础类型/枚举校验，跨字段与非空约束由 `execute` 手写校验并抛出 `ToolArgsError` | 失败按工具错误记录，并计为“报告不合规” |
| 暂停 | `agent.cancel({kind:'hook', reason}, {keepInbox:true})`；goal 轮另需 `ctx.goals.pause(agent, {id, revision})`，且不得在 `session/event` 回调内同步调用 | 普通轮取消结束当前轮；goal 轮先暂停 goal 再取消 |
| 规则文本 | `ctx.systemPrompt.section()` 的常驻段 | 不写入用户文件 |
| 配置 | `cordis.patch.yml` 默认值 + `lib/schema.js` 的 schemastery `Config`（可编辑字段标记 `.volatile()`）+ `lib/config.js` 解包、归一化与审计 | 全部开关与默认值外置；符合类型的修改经设置界面原地生效 |
| 会话状态 | 插件自带按会话折叠的薄状态层，可从会话日志回放 | 步骤级写入基线等只存在于内存 |

### 5.2 包结构与运行形态

- Host 侧 ESM 实现：运行时核心只使用 Node.js 内置模块（`node:path`、`node:fs`、`node:crypto` 等），工具定义、`ToolArgsError` 与消息构造在 `lib/host-runtime.js`、`lib/report.js` 本地实现；配置 schema 通过 peer 依赖使用宿主已提供的 `@deepseek-ai/schemastery`，不捆绑第三方运行时。
- Host 能力不依赖客户端界面即可工作；可选的 `lib/client.js` 提供插件行与设置页两个配置入口（见 §5.13），状态展示仍主要借助检查点消息与报告工具卡片。
- 入口 `apply(ctx, rawConfig)`：`enabled: false` 时不注册任何工具、提示词段或监听器。入口 `inject` 为空，报告工具与常驻规则段分别经 `ctx.inject(['tools'])`、`ctx.inject(['systemPrompt'])` 子 fiber 按服务就绪事件注册与释放，避免冷启动时服务尚未提供而静默漏注册。

### 5.3 运行模式

| 模式 | 检查点注入与报告 | 统计 | 暂停 |
| --- | --- | --- | --- |
| `observe`（显式可选；旧名 `shadow`） | 否：只记录 `wouldCheckpoint` / `wouldPause`；常驻规则段与压缩后提醒按各自开关独立注入 | 只记录步骤计数与 `wouldCheckpoint` / `wouldPause`，不结算报告 | 否 |
| `report`（默认；旧名 `audit`） | 是：注入检查点并收报告 | 记录合规率与 `wouldPause` | 否，不调用 cancel 或 goals.pause |
| `enforce`（旧名 `active`） | 是 | 是 | 是：普通轮 cancel；goal 轮先 pause 再 cancel |

旧模式名在启动时自动映射到新名并输出审计提示；无效值回退 `report`。`telemetry` 不生效：插件不发起远程请求，也不写额外观察文件，仅在宿主日志记录客观步骤结算。

### 5.4 状态语义（每会话）

| 字段 | 含义 |
| --- | --- |
| `stepsSinceProgress` | 自本轮开始或上次有效交付写入结算以来已完成的模型步骤数 |
| `nextCheckpointAt` | 下一次检查点的步编号；首次为 `firstCheckpointSteps + 1`，每次检查点后若仍无交付则置为当前步数 + `repeatIntervalSteps` |
| `pendingCheckpoint` | 已到达阈值、等待下一个模型步骤进入检查点的标记 |
| `checkpointCount` | 本轮已进入的检查点步骤数（不是已合规报告数），受 `maxCheckpointsPerTurn` 限制 |
| `stallStreak` | 连续 `no_progress` 自检次数；有效的非 `no_progress` 合规报告将其清零，但不清零 `barrenStreak` |
| `barrenStreak` | 自上次有效交付、新真实用户消息或恢复以来，连续完成的合规检查点数（`new_evidence`、`no_progress`、`commit_write` 均计入；`need_user` 在 `pauseOnNeedUser: false` 时也计入）；只有有效交付写入、新真实用户消息或恢复能清零 |
| `commitment` | 最近一次 `commit_write` 承诺的规范化目标路径、摘要与到期检查点；只有命中目标的交付写入、新用户消息或恢复能清除 |
| `paused` / `pendingPause` | 已完成的暂停 / 已决定但尚未在非发布期执行的暂停；`pendingPause` 由微任务调度，重复触发幂等 |
| `questionId` | `need_user` 暂停时记录的关联标识，用于把问答答案或工具回复事件识别为恢复事件 |
| `exempt` | 用户通过真实用户消息指令为本轮设置的豁免类型；模型自报无效 |
| `postCompactionReminder` | 检测到替换型压缩完成后置位，注入一次提醒后清除 |

状态由纯函数 reducer 从会话事件派生，不写自定义会话事件类型；状态结构只在内存中存在，随插件回放从会话日志重建。

### 5.5 步骤计数与检查点触发

- 每个 `step/start` 计 1 步；重试不新增 `step/start`，不重计；`run_code` 内嵌套调用仍只占一个模型步骤；子代理会话（`header.origin === 'subagent'`）完全忽略。
- `firstCheckpointSteps: 20` 表示：连续 20 个模型步骤没有有效交付写入后置位 `pendingCheckpoint`，**第 21 个模型步骤**的 `agent/pre-step` 注入检查点消息，该步结束由 `step/end` 结算。此后的检查点按 `当前步数 + repeatIntervalSteps` 安排。
- 硬上限先于接受报告：`stepsSinceProgress >= maxStepsPerTurn`（默认 120）或本步是第 `maxCheckpointsPerTurn`（默认 8）个检查点时，在确认本步无可归属有效交付后立即进入暂停判定，报告合规也不能续期。
- 检查点步骤内若存在可归属的有效交付写入：按新进展结算并清除该检查点要求，不因缺报暂停。
- 否则需有一次成功的 `loop_escape_report` 调用，且参数通过 `validateReport` 二次校验；缺报、执行抛 `ToolArgsError`、出现任意失败或不合规报告，均记不合规。
- `run_code`（PTC）内调用报告工具时，宿主产生 `tool/ptc-dispatch-start` 与 `tool/ptc-dispatch`（`subCallId`），状态机将其分别视为调用与结果，非错误结果视为通过。

### 5.6 有效交付写入判定

只抓取 `fs/write-intent`、`fs/edit-intent` 中顶层、本地（`exec.host === undefined`、`exec.parent === undefined`）且工具名为 `write` / `edit` / `apply_patch` 的调用前基线，在 `step/end` 读取最终文件比较。三种模式均采集意图以支持 `observe` 统计；仅对交付根内且未被忽略的路径读取并哈希文件基线，根外/忽略/未配置路径只记录意图（`baseline=null`）；单步最多记录 64 条意图，超出后告警一次。结算需同时满足：

1. 对应 `tool/result` 非错误，路径在 `deliverableRoots` 内且未被 `ignoredRoots`、内置排除目录（`_sandbox`、`.loop-escape`、`.loop_escape`）或决策记录文件名规则排除；
2. 文本先去 UTF-8 BOM、统一换行、移除全部空白后计算 SHA-256；二进制或非法 UTF-8 按原始字节计算 SHA-256；文件大小不超过 `maxHashFileBytes`；
3. 哈希与写入前基线不同，且不在该路径本轮已计入的哈希集合（含基线）中，防止 `A→B→A` 回退反复清零。

满足时把 `stepsSinceProgress` 置 0、`nextCheckpointAt` 置为 `firstCheckpointSteps + 1`、清零 `stallStreak` 与 `barrenStreak`；仅当命中承诺目标时才清除 `commitment`。`deliverableRoots` 留空视为未配置进展统计：结算记录为 `not-configured`，`commit_write` 也不可用。

`run_code`/bash/脚本/后台/子代理/外部并发写入、删除、失败写入、仅空白或换行/BOM 变化、超过大小限制的文件、回退到已计入哈希的写入，都不结算为进展。

### 5.7 自检报告工具 `loop_escape_report`

| 参数 | 要求 |
| --- | --- |
| `evidence` | 数组，元素为 `{ ref, claim, changesKnownConclusion }`，三者均为非空字符串；`outcome=new_evidence` 时至少一条，且每条 `ref` 必须命中本周期工具调用 ID、非报告工具结果 ID，或会话 cwd 内已存在的普通文件相对路径（配置了 `deliverableRoots` 时还须位于某个交付根内；含超过 `maxHashFileBytes` 的大文件）。目录、cwd 外绝对路径、`~` 家目录写法与工具名/方法名均无效；文件存在性不受 `ignoredRoots`、内置排除目录或决策记录文件名限制，这些排除只约束交付进展结算与 `commit_write` 目标。`evidenceRefCheck` 按 `outside-workspace` / `outside-deliverable-root` / `not-a-file` / `missing` / `tilde` / `inspect-error` / `empty` 细分提示，未知原因回退为 `reference not found in current period` |
| `decisions` | 数组，元素为 `{ topic, classification, choice?, reason? }`；`classification` 为 `fact_unknown` 或 `design_decision`，后者必须给出非空 `choice` 与 `reason` |
| `outcome` | `new_evidence`、`commit_write`、`need_user`、`no_progress` 或 `stalled` |
| `nextAction` | 必有非空 `summary`；按 outcome 另需：`new_evidence` 给 `check`；`commit_write` 给 `targetPath`（须在 `deliverableRoots` 内且未被忽略，不能是决策记录或 `_sandbox`）；`need_user` 给 `question`；`stalled` 给 `blocker`；`no_progress` 不得设置 `targetPath` |

未知顶层或嵌套字段一律拒绝；v1 不接受也不处理 `delegation`。结构校验只证明字段完整与引用存在，**不能证明报告语义真实**，也不评估实现是否正确；`new_evidence` 是否真有新结论由用户或评审监督。

### 5.8 outcome 结算规则

以下规则在检查点步骤的 `step/end` 结算；硬上限（步数、检查点数）优先于接受报告。

| 报告结果 | 运行时动作 |
| --- | --- |
| `new_evidence`（合规） | 接受；`stallStreak=0`，`barrenStreak+=1`，下次检查点为当前步数 + `repeatIntervalSteps`；`barrenStreak` 达到 `maxBarrenCheckpoints`（默认 4）即暂停 |
| `commit_write`（合规） | 若已有未兑现承诺且本次写入未命中其目标，立即按 `missed-commitment` 暂停，不续期（`pauseOnMissedCommitment: false` 时只记录不暂停，但也不接受续期承诺）；否则记录新承诺；`stallStreak=0`，`barrenStreak+=1` 并安排下次检查点 |
| `no_progress`（合规） | `stallStreak+=1`，`barrenStreak+=1`；`stallStreak` 达到 `noProgressPauseAfter`（默认 2）即暂停，否则安排下次检查点 |
| `stalled`（合规） | 立即暂停并展示 `blocker` |
| `need_user`（合规） | `pauseOnNeedUser: true`（默认）时立即暂停并展示 `question`，记录报告调用 ID 作为 `questionId`（同一步若调用 `ask_user_question` 则记录其调用 ID）；检查点消息要求本步不要同时调用阻塞式 `ask_user_question` |
| 缺报 / 不合规 / 执行报错 | 记不合规；`pauseOnMissingReport: true`（默认）时立即暂停；关闭时仅安排下次检查点 |

`need_user` 之外的结果即使合规，只要本步没有有效交付写入，都计入 `barrenStreak`，避免在报告类型之间切换绕过检查。检查点状态为真但被豁免或已暂停时，不进入检查点、不结算。

### 5.9 压缩检测与提醒

- 只把 `user/message` 且 `source.kind === 'compact-checkpoint'`（若事件带 `surfaceOp` 则要求 `op: 'replace'`）视为替换型压缩完成，置位 `postCompactionReminder`；`compaction/prune` 等仅裁剪工具结果的压缩不置位。
- 下一次 `agent/pre-step` 且 `prompt.postCompactionReminder=true` 时追加一条来源为 `loop-escape`、`form:'notice'` 的提醒消息，只注入一次；若该步同时是检查点步骤，两条消息合并追加。
- 压缩不修改步数、检查点安排、`stallStreak`/`barrenStreak`、承诺或豁免。

### 5.10 暂停、恢复与 goal 自动轮

- **非发布期执行**：`step/end` 的 `session/event` 回调只折叠状态并置 `pendingPause`，绝不同步调用 `goals.pause` 或 `agent.cancel`（会话存储发布期禁止重入追加，否则异常可能被观察者容错吞掉）；实际动作由 `queueMicrotask` 在发布结束后执行。
- **普通轮**：`agent.cancel({ kind: 'hook', reason: 'loop-escape-paused: <说明>' }, { keepInbox: true })`；取消后当前轮以 `aborted/hook` 结束，保留 inbox 中用户排队消息。
- **goal 轮**：`goals` 服务存在且 `pauseGoalRounds=true` 时，先 `goals.get(agent)` 重取最新 `{id, revision}`，仅在 `phase === 'active'` 时调用 `goals.pause(agent, {id, revision})`，确认返回或重读为 `paused`，再调用 cancel（实现不额外校验 revision 是否前进）；遇 `GOAL_STALE_REVISION` 重取并重试一次。失败时记录错误且不宣称已暂停。若 driver 在 paused 时自行取消当前轮，cancel 仍幂等调用。
- **降级**：缺少 `goals` 服务或 `pauseGoalRounds=false` 时，`enforce` 下的 goal 轮降级为按 `report` 语义记录（`effectiveMode='report'`，设置 wouldPause 但不设置暂停、不 cancel）；`report`/`observe` 保持各自原语义。检查点消息同样按此降级显示“只提醒不暂停”，不再宣称会暂停 goal。
- **恢复入口**：新的真实 `user/message`（`source.kind === 'user'`，并按新消息重新解析豁免）；与暂停时 `questionId` 匹配的 `user-question-reply` 答案或同 ID 且非错误的 `tool/result` 工具回复事件；`goal/change` 的 `operation:'resume'` 且 `phase:'active'`。恢复时清零 `paused`、`pendingPause`、`questionId`、`goalPaused`、计数、承诺，迟到或重复事件幂等。
- **历史回放**：重载或重启回放旧日志时，不继承旧用户指令豁免、旧压缩提醒和旧问答恢复；含 `loop-escape-paused:` hook 原因的 `turn/end` 可重建暂停显示；步骤级写入基线只存在于内存，重启前未结算的当步写入不会补计。
- **不误伤边界**：持续产生可归属有效交付写入的长重构或测试会不断清零计数；纯调查受 `maxBarrenCheckpoints` 与 `maxStepsPerTurn` 约束，用户可显式豁免或恢复。暂停不丢工作区与报告。

### 5.11 用户指令与豁免

仅在真实用户消息中显式写出以下指令才生效，作用于当前用户轮及其 goal 自动轮，在下一次真实用户消息、任务结束或进程重启后失效：

- `loop-escape exempt research`、`loop-escape exempt readonly`、`loop-escape exempt debug`：跳过检查点与暂停（受 `exemptKinds` 限制）；
- `loop-escape exempt clear`：清除豁免。

模型自报、工具参数、报告内容都不能设置豁免。

### 5.12 配置示例

```yaml
# 在宿主的 cordis.patch.yml 中为本插件行提供的 config 示例
- id: loop-escape
  name: dsh-loop-escape
  config:
    enabled: true
    mode: report                 # report（默认） | observe | enforce
    firstCheckpointSteps: 20
    repeatIntervalSteps: 10
    maxStepsPerTurn: 120
    maxCheckpointsPerTurn: 8
    maxBarrenCheckpoints: 4
    noProgressPauseAfter: 2
    pauseOnMissedCommitment: true
    pauseOnMissingReport: true
    pauseOnNeedUser: true
    pauseGoalRounds: true
    exemptKinds: [research, readonly, debug]
    deliverableRoots: []         # 留空=不结算进展；建议显式列出实际交付目录
    ignoredRoots: [_sandbox, node_modules, target, .git, dist, build, __pycache__, .venv, coverage, .pytest_cache, '*.tsbuildinfo', '*.lock']
    maxHashFileBytes: 1048576
    prompt:
      rules: true
      rulesText: null            # null 使用内置中英文；可完全覆盖
      postCompactionReminder: true
    ui:
      language: auto             # auto | zh | en
    telemetry: false             # 不生效：无远程上报
```

全部配置键与默认值详见 [DETAIL.md](DETAIL.md#配置说明)。`deliverableRoots` 留空时进展统计未启用，不应静默把整个工作区当作交付根；忽略规则支持目录段、相对前缀与简单 `*`/`?` 通配。

### 5.13 配置界面与热更新

Host 入口在 `default` 对象与命名导出上同时提供 schemastery `Config`，供 DSH 的 settings 服务投影为可编辑表单（`volatileForm`）。字段策略：

- `enabled` 与 `telemetry` 保持普通字段、不进入表单。`config.enabled=false` 时 `apply` 提前返回，不注册任何监听、工具或规则段；因此修改 `enabled` 需在配置文件中进行并由普通字段变更触发重载（插件管理器的行开关只控制整个插件是否加载运行，不能替代 `config.enabled`）。若把 `enabled` 设为 volatile，原地更新不会重新执行 `apply`，既无法从停用状态恢复注册，也无法撤掉已注册的回调。
- 其余字段逐项或子对象声明 `.volatile()`：保存后 Loader 用新候选解析结果写入稳定引用（`updateVolatile`），不重启插件实例；`glue.js` 在每个回调入口调用 `refreshCfg()`，`config.js` 的 `unwrapConfig` 递归读取引用快照后再规整。这样 `mode`、阈值、路径开关与提示词文本在下一次事件、工具执行或提示词组装时生效。
- schema 顶层字段用 `Schema.any().default(...)`、`prompt`/`ui` 子对象加 `.loose()`，不做拒绝式校验：这样历史配置中的旧模式名（`shadow`/`audit`/`active`）或非法数值（包括 `prompt`/`ui` 容器本身类型错误）不会使插件激活失败，而由 `normalizeConfig` 映射/回退并由 `auditConfig` 在启动及 `loader/volatile-update` 后告警。客户端表单负责保存前的严格校验。
- 客户端 `lib/client.js` 由 DSH 模块加载器按包名 `dsh-loop-escape` 注册，注册 `plugins.row.config`（key=`dsh-loop-escape#loop-escape`）与 `settings.section`（id=`loop-escape`）两个槽位，读写同一 `configForms.get('loop-escape')` namespace；保存整表提交 volatile 字段，宿主保留普通字段并写入 profile 的 `cordis.patch.yml` 顶层覆盖项。客户端提供中英文文案、五组字段、草稿有改动检测、还原、保存被拒与冲突提示。

## 6. 兼容性、验证与发布

### 6.1 宿主兼容与版本边界

- `package.json` 声明 `engines.dsh: ">=0.3.0-rc.4 <0.4.0"`，以 DSH 0.3.0-rc.4 的公开扩展点为基准；宿主升级后关键接缝（`agent/pre-step`、`session/event`、`tools.register`、`ctx.systemPrompt.section`、`ctx.goals.pause` 等）可能变动，使用前应在目标版本上复核。
- 旧模式名 `shadow`/`audit`/`active` 继续兼容并自动映射到 `observe`/`report`/`enforce`，启动审计给出改用新名的提示。
- 全部默认文案（中英文）内置于 `lib/i18n.js`，不包含特定路径、用户名或会话标识。

### 6.2 验证状态与未实测项

- **已验证**：自动化测试覆盖核心状态机、报告校验、交付哈希/回滚、用户豁免、压缩提醒、暂停与恢复时序；在 DSH 0.3.0-rc.4 上确认了 tarball 安装与插件激活、常驻规则段注入、`loop_escape_report` 的正常与非法参数行为、`report` 模式检查点注入与报告结算，以及 `enforce` 模式缺报暂停与取消（`turn/end` 为 `aborted/hook`，原因前缀 `loop-escape-paused:`）。
- **仅有单元测试或静态核对**：goal 自动轮的 `goals.pause` 交互与 `goal/change` 恢复、上下文压缩后提醒的真实注入时机、用户问答恢复事件、重启后的日志重建与写入归属。
- **能力边界（有意不宣称）**：结构校验不等价于语义校验；只结算可直接归属到本会话顶层文件工具的写入；不覆盖模型在到达检查点前直接文本结束的情况；不提供独立状态条或运行状态面板，仅提供配置界面。

### 6.3 上线建议（示例路径）

1. 默认 `mode: report` 起步即可获得检查点注入与结构化报告收集，并记录 `wouldPause` 统计（不暂停、不取消当前轮）；如只需提示词层，可通过 `prompt.rules` / `prompt.postCompactionReminder` 控制两段文本，或显式设 `observe` 只观测。
2. 显式配置 `deliverableRoots`，确认交付目录与忽略规则；若先校准触发位置与噪声，可显式设 `observe`（只观测不能测报告质量或误暂停）。
3. 在 `report` 阶段观察报告合规率、outcome 分布、空转与承诺兑现率以及 `wouldPause` 统计，再评估阈值。
4. 确认后切换 `enforce`。任一环节可随时通过降低模式或设 `enabled: false` 回退，回退不影响已写入代码与决策记录。

### 6.4 阈值初值与校准

首次检查点 20 步、复查间隔 10 步、本轮硬上限 120 步、检查点数上限 8、无交付检查点上限 4、连续 `no_progress` 上限 2，均为默认初值而非证据充分性的判断；应在 `report` 阶段对代表性实现任务与合法调研观察后再调整。`observe`（显式选择）只用于校准触发位置与噪声。

## 7. 风险与边界

1. **自检可能空转或被敷衍**：结构校验不能保证报告真实，模型仍可能编造“新证据”。缓解方式是要求 `ref` 指向本周期内真实存在的调用或文件、公开显示报告与客观统计、用 `maxBarrenCheckpoints`/`maxStepsPerTurn` 防止无限续期；是否真正有新证据仍需用户判断。
2. **提示词层可能过拟合具体个案**：措辞来自少数案例，可能误伤其它任务。缓解是文本短、可覆盖、与运行时层分离，并用少量典型任务与合法长调研对照后再定默认文本。
3. **合法长调研或长调试可能被暂停**：有可归属交付变化才重置步数；纯调研即使持续有新结论也受 `maxBarrenCheckpoints`/`maxStepsPerTurn` 限制，用户可在任务开始时显式写 `loop-escape exempt research`（或 `readonly`/`debug`），或由用户恢复；暂停不丢工作区与报告。默认不用墙钟，不因模型慢或等待工具而误暂停。
4. **“有效交付写入”的归属边界**：宿主工作区变化只按顶层会话整轮汇总，无步骤级归属；脚本、`run_code`、后台任务及子代理/外部并发写入默认只视为无归属变化，不清零计数。自建基线只是近似，不宣称所有生成器写入都可归属；无归属写入可能造成漏报而非误报，这是为避免误暂停的保守取舍。
5. **暂停与 goal 续轮时序依赖宿主行为**：`ctx.goals.pause` 必须避开事件发布期，否则可能重入追加；goal 自动轮是否被 driver 继续续轮取决于 paused 持久化与 cancel 的先后，相关顺序需在目标宿主版本上实测确认，失败时不得宣称已暂停。
6. **goal 轮恢复语义不是插件发明**：`resume` 由用户或用户驱动轮中的目标更新调用，`roundsStarted` 不重置；插件只在恢复事件上重置自己的计数，恢复事件与 `goal/change` 可能重复到达，恢复动作保持幂等。
7. **模型在检查点前直接给最终回复**：那是可见交付或提问，不属于静默空转；若回复内容无实质进展且未调用工具，检查点不会凭空触发。此边界不承诺覆盖“停下来什么都不做”的模型。
8. **与宿主版本漂移**：扩展点基于 0.3.0-rc.4 核对；升级后可能变动。缓解是 `engines` 声明、使用前在目标版本上跑探针，以及保持 `loop_escape_report` 交叉校验的手写实现。
9. **v1 不做协作自检**：子代理派发复盘不是本插件要解决的问题，缺字段会误触发不合规暂停；v1 将 `delegation` 完全移出报告 schema 与配置。未来若提供，也必须独立开关、不影响暂停合规判定。
10. **不含独立状态面板**：客户端仅提供配置界面，运行状态展示仍借助检查点消息与报告工具卡片；独立状态面板属于后续可选增强。

## 8. 后续方向

- 在更多真实宿主版本与典型任务上收集 `report` 模式的观测数据，校准默认阈值与文案；
- 评估是否需要轻量的持久化状态来补足重启后的暂停决定与问答关联；
- 评估可选的客户端运行状态展示（已有配置界面），以及在不影响暂停判定的前提下提供子代理协作自检。
