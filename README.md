# dsh-loop-escape（跳出循环插件）

面向 DSH 实现类长任务的 Host 插件：用常驻规则降低调查空转概率，并用步骤级检查点要求模型结构化自检；必要时暂停自动推进、把控制交还用户。默认 `mode: observe`（观察）：只记录步骤与将触发的检查点/暂停，不进入检查点、不注入检查点消息、不暂停；提示词层（常驻规则段与压缩后提醒）按独立开关生效。包为自包含 ESM 实现，运行时仅使用 Node.js 内置模块，不依赖任何第三方或宿主包静态导入。

## 它做什么

- 提示词层：常驻收敛规则段（`prompt.rules`）与替换型上下文压缩后的复用提醒（`prompt.postCompactionReminder`）。不改用户 `AGENTS.md`。
- 运行时层：每个模型步骤计 1 步（重试不重计）；到达检查点要求模型调用 `loop_escape_report`；校验报告结构与跨字段约束；按 outcome、连续无交付检查点、缺失报告等规则在 `enforce` 模式暂停并取消当前轮。
- 进展口径：只在显式配置的 `deliverableRoots` 内结算本会话顶层 `write`/`edit`/`apply_patch` 的成功写入；按去 BOM/换行归一化/去空白后的内容哈希判断是否确为新进展，回退到已计入哈希不计。`deliverableRoots` 留空时进展统计不启用。
- goal 轮：`enforce` 时先在非事件发布期微任务重取 goal 并以匹配 revision 调 `goals.pause`，确认 paused 后再 cancel；缺少 goals 服务或 `pauseGoalRounds: false` 时只提醒不暂停。

## 模式与开关

| 模式 | 注入规则/检查点 | 收报告/统计 | 暂停或 goal pause |
| --- | --- | --- | --- |
| `observe`（观察，默认；旧名 `shadow`） | 否：不进入检查点、不注入检查点消息，只记录 `wouldCheckpoint` / `wouldPause`；常驻规则段与压缩后提醒分别按 `prompt.rules` / `prompt.postCompactionReminder` 独立注入 | 否；只记 `wouldCheckpoint` / `wouldPause` | 否 |
| `report`（只收报告不暂停；旧名 `audit`） | 是：注入检查点并收 `loop_escape_report` | 是；记录 `wouldPause` | 否 |
| `enforce`（强制；旧名 `active`） | 是 | 是 | 是：缺报、不合规或无交付达到阈值时暂停并取消当前轮 |

`enabled: false` 不注册任何工具、提示词段或监听器。`telemetry` 不生效：本插件不发起远程上报。

## 安装与配置

- 宿主兼容范围：`engines.dsh: ">=0.3.0-rc.4 <0.4.0"`。已在 DSH 0.3.0-rc.4 上通过 tarball 安装验证：常驻规则段进入系统提示，`loop_escape_report` 可在真实会话中调用（含 `run_code` PTC 嵌套调用），无效报告返回结构化错误；其余运行时分支见下文“测试状态”。
- 打包：在仓库根目录执行 `npm pack --dry-run` 检查发布文件。
- 安装：在 DSH 插件管理器中对本包执行 `install_bundle`（需要审批），或在 profile 的 `cordis.patch.yml` 中按 `cordis.patch.yml` 示例增加 `loop-escape` 行。
- 首先保持 `mode: observe` 观察；确认无误后切 `report` 查看报告合规率与本应暂停统计，再切 `enforce`。旧名 `shadow`/`audit`/`active` 仍兼容（自动映射并告警），建议改用新名。通过插件管理器安装后，可在插件管理器中停用或卸载。
- 全部配置键与默认值见 [配置说明](docs/DETAIL.md#配置说明)；常用：`deliverableRoots`（建议显式列出实际交付目录）、`ignoredRoots`、`firstCheckpointSteps`、`repeatIntervalSteps`、`maxStepsPerTurn`、`maxCheckpointsPerTurn`、`maxBarrenCheckpoints`、`noProgressPauseAfter`、`prompt.rules`、`prompt.rulesText`、`prompt.postCompactionReminder`、`ui.language`。

## 用户指令

只在真实用户消息中显式写出以下指令才会生效，仅当前用户轮及其 goal 自动轮有效，下一次真实用户消息/任务结束/重启失效：

- `loop-escape exempt research`、`loop-escape exempt readonly`、`loop-escape exempt debug`：跳过本任务检查点与暂停。
- `loop-escape exempt clear`：清除豁免。

模型自报、工具参数、报告内容都不能设置豁免。

## 测试状态

- 自动化测试：`npm test` 共 35 项通过（核心状态机 24 项、宿主胶水 11 项，含旧模式名兼容映射、PTC 报告回归、交付哈希/回滚、goal 暂停时序、压缩提醒等）；`npm run check` 全模块 `node --check` 通过。
- 已在 DSH 0.3.0-rc.4 上验证：tarball 安装（`install_bundle`）成功且插件 `fiberPhase='active'`；`loop_escape_report` 的正常/非法参数行为与常驻规则段注入已确认。
- 已在 DSH 0.3.0-rc.4 上验证 `report` 与 `enforce`：`report` 在真实会话的检查点步骤注入来源为 `loop-escape` 的规则消息，提交报告后只记录不暂停；`enforce` 在缺报检查点中止当前轮（`turn/end` 为 `aborted/hook: loop-escape-paused: ...`）。
- 仍未端到端验证：goal 自动轮的 `goals.pause` 交互、上下文压缩后的提醒、用户问答恢复事件、重启后的日志重建与写入归属；这些分支由单元测试或静态代码覆盖。

## 已知边界


- 已按 DSH 0.3.0-rc.4 核对 `agent/pre-step`、`step/start`/`step/end`、`session/event`、`tool/call`/`tool/result`、`tools.register`、`goal/change` 等扩展点；真实会话已确认检查点注入与缺报暂停。goal 暂停时序、压缩路径的真实事件顺序、重启后恢复、步骤级写入归属仍需在目标版本上实测。
- 只结算可直接归属到本会话顶层文件工具的写入；`run_code`/脚本/后台/子代理/外部并发写入仅展示为无归属变化，不清零计数。
- 结构校验无法判断报告语义真假，也不评估实现正确性；`delegation` 字段在 v1 不接受。
- `need_user` 暂停时不要在同步调用阻塞式 `ask_user_question`，问题写在 `nextAction.question`；恢复入口为新的真实用户消息、与 `questionId` 关联的问答答案/工具回复，或 `goal/change` 的 resume。

更多行为与配置说明见 [详细文档](docs/DETAIL.md)，设计说明见 [设计文档](docs/dsh-loop-escape-通用版.md)。
