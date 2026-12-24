# dsh-loop-escape（跳出循环插件）

面向 DSH 实现类长任务的插件：用常驻规则降低调查空转概率，并用步骤级检查点要求模型结构化自检；必要时暂停自动推进、把控制交还用户。默认 `mode: report`（只收报告不暂停）：注入检查点消息并要求模型调用 `loop_escape_report` 结构化自检，记录进展与 `wouldPause` 统计，但不暂停、不取消当前轮、不暂停 goal；`enforce` 才强制暂停。若需只观测可显式设 `mode: observe`（不进入检查点、不注入检查点消息、不暂停）；提示词层（常驻规则段与压缩后提醒）按独立开关生效。Host 侧为 ESM 实现，运行时核心只使用 Node.js 内置模块，另以 peer 依赖方式使用宿主提供的 `@deepseek-ai/schemastery` 声明配置 schema；浏览器侧提供可选的配置界面（`lib/client.js`，由 DSH Web 客户端加载，无需单独构建）。

## 它做什么

- 提示词层：常驻收敛规则段（`prompt.rules`）与替换型上下文压缩后的复用提醒（`prompt.postCompactionReminder`）。不改用户 `AGENTS.md`。
- 运行时层：每个模型步骤计 1 步（重试不重计）；到达检查点要求模型调用 `loop_escape_report`；校验报告结构与跨字段约束；按 outcome、连续无交付检查点、缺失报告等规则在 `enforce` 模式暂停并取消当前轮。
- 进展口径：只在显式配置的 `deliverableRoots` 内结算本会话顶层 `write`/`edit`/`apply_patch` 的成功写入；按去 BOM/换行归一化/去空白后的内容哈希判断是否确为新进展，回退到已计入哈希不计。`deliverableRoots` 留空时进展统计不启用。
- goal 轮：`enforce` 时先在非事件发布期微任务重取 goal 并以匹配 revision 调 `goals.pause`，确认 paused 后再 cancel；缺少 goals 服务或 `pauseGoalRounds: false` 时只提醒不暂停。

## 模式与开关

| 模式 | 注入规则/检查点 | 收报告/统计 | 暂停或 goal pause |
| --- | --- | --- | --- |
| `observe`（观察，显式可选；旧名 `shadow`） | 否：不进入检查点、不注入检查点消息，只记录 `wouldCheckpoint` / `wouldPause`；常驻规则段与压缩后提醒分别按 `prompt.rules` / `prompt.postCompactionReminder` 独立注入 | 否；只记 `wouldCheckpoint` / `wouldPause` | 否 |
| `report`（默认，只收报告不暂停；旧名 `audit`） | 是：注入检查点并收 `loop_escape_report` | 是；记录 `wouldPause` | 否 |
| `enforce`（强制；旧名 `active`） | 是 | 是 | 是：缺报、不合规或无交付达到阈值时暂停并取消当前轮 |

`enabled: false` 不注册任何工具、提示词段或监听器。`telemetry` 不生效：本插件不发起远程上报。界面文案提供中英文，其他宿主语言回退英文。

## 配置界面

在 DSH 0.3.0-rc.4 及以上版本的 Web 界面中提供两个入口，读写同一份配置：

- **设置 → 跳出循环**：在设置面板一层直达的配置分区（`settings.section` 槽位）。
- **插件管理器 → 跳出循环 → 配置**：插件行详情页的配置页（`plugins.row.config` 槽位）。

界面按五组展示：运行模式、检查点与步数阈值、暂停条件、豁免与交付/忽略路径、提示词与语言。界面文案提供中英文，跟随宿主界面语言，其他语言回退英文；数值字段在保存前校验为正整数或非负整数并就地提示错误；交付路径与忽略路径按每行一项编辑。保存写入当前 profile 的 `cordis.patch.yml` 顶层覆盖项（由 DSH `settings` 服务完成），可随时点击「还原」丢弃草稿。

- 可编辑字段（`mode`、六个步数/阈值数值、四个暂停开关、`exemptKinds`、`deliverableRoots`、`ignoredRoots`、`maxHashFileBytes`、`prompt`、`ui`）逐个声明为 schemastery `.volatile()`：保存后原地更新，不重启插件，下一次回调即读取新值。
- `enabled` 是普通字段，不在配置表单中：请在配置文件（插件行 `config.enabled`）中修改；插件管理器的行开关控制整个插件是否运行（停用后不加载，启用后仍受 `config.enabled` 约束）。两者作用不同：`config.enabled: false` 时仅打开行开关不会恢复注册，需要把配置中的 `enabled` 改回 `true`。
- `telemetry` 恒不生效，不在表单中提供开关。
- 表单走 DSH 自带配置表单通道（`configForms`），需要 DSH 0.3.0-rc.4+；旧版本宿主只会运行 Host 侧功能，不显示配置界面。

## 安装

**环境要求**：Node.js `>=22.19.0`，DSH `>=0.3.0-rc.4 <0.4.0`（`engines.dsh`），并已安装宿主提供的 `@deepseek-ai/schemastery`（peer 依赖）。

**方式一：插件管理器（推荐）**

- 在 DSH Web 左侧打开 **Plugins（插件）** 页面，点击 **Add plugin**，在包名栏输入 `dsh-loop-escape`（可带版本，如 `dsh-loop-escape@0.1.2`）后按向导安装；或
- 在 Agent 会话中调用 `plugin_manager`：`install_bundle`，`target` 填安装 spec（如 `dsh-loop-escape`，或本地 tarball 绝对路径）。安装后默认启用；开启 HMR 时立即生效，否则下次重启/重载生效。

插件详情页读取 `locale/*.json` 中 `meta.detail` 指向的 `docs/DETAIL.md`；标题、描述、图标均随 npm 包分发。

**方式二：DSH CLI**

```bash
dsh plugin --profile web add dsh-loop-escape
```

（`web` 换成你的 profile 名。该命令把参数转发给该 profile 目录下的 pnpm；`dsh plugin --help` 可查看用法。）

**方式三：手动配置**

若插件管理器不可用，可在 profile 的 `cordis.patch.yml` 中按仓库根目录 `cordis.patch.yml` 示例新增 `loop-escape` 行，并在 profile 的 `package.json` 依赖中安装本包。

## 使用与配置

- 适配范围：`engines.dsh: ">=0.3.0-rc.4 <0.4.0"`。已在 DSH 0.3.0-rc.4 上通过 tarball 安装验证：常驻规则段进入系统提示，`loop_escape_report` 可在真实会话中调用（含 `run_code` PTC 嵌套调用），无效报告返回结构化错误；其余运行时分支见下文“测试状态”。
- 默认 `mode: report` 即注入检查点并收集结构化报告、记录 `wouldPause` 统计，但不暂停；确认报告合规率与 `wouldPause` 统计后再切 `enforce`。若只需校准触发位置与噪声或只使用提示词层，可显式设 `mode: observe` 只观测。旧名 `shadow`/`audit`/`active` 仍兼容（自动映射并告警），建议改用新名。通过插件管理器安装后，可在插件管理器中停用或卸载。
- 安装后打开 **设置 → 跳出循环**，或 **插件管理器 → 跳出循环 → 配置**，可按「运行模式、检查点与步数阈值、暂停条件、豁免与交付/忽略路径、提示词与语言」五组调整并即时保存（DSH 0.3.0-rc.4+）。`deliverableRoots` 留空表示不结算交付进展，`commit_write` 也不可用；建议显式列出实际交付目录。
- 未安装界面或偏好手写配置时，可直接编辑 `cordis.patch.yml` 或 profile 的 `cordis.patch.yml` 覆盖项；旧配置中不合法的字段会由 `normalizeConfig` 容错回退默认值并在日志告警，不会被 schema 拒绝导致插件无法激活。
- 全部配置键与默认值见 [配置说明](docs/DETAIL.md#配置说明)；常用：`deliverableRoots`（建议显式列出实际交付目录）、`ignoredRoots`、`firstCheckpointSteps`、`repeatIntervalSteps`、`maxStepsPerTurn`、`maxCheckpointsPerTurn`、`maxBarrenCheckpoints`、`noProgressPauseAfter`、`prompt.rules`、`prompt.rulesText`、`prompt.postCompactionReminder`、`ui.language`。
- 源码开发：在仓库根目录 `npm pack --dry-run` 检查发布文件，`npm pack` 生成 tarball；把 tarball 绝对路径传给插件管理器的 `install_bundle` 即可本地安装。

## 用户指令

只在真实用户消息中显式写出以下指令才会生效，仅当前用户轮及其 goal 自动轮有效，下一次真实用户消息/任务结束/重启失效：

- `loop-escape exempt research`、`loop-escape exempt readonly`、`loop-escape exempt debug`：跳过本任务检查点与暂停。
- `loop-escape exempt clear`：清除豁免。

模型自报、工具参数、报告内容都不能设置豁免。

## 测试状态

- 自动化测试：`npm test` 共 138 项通过（核心状态机与交付/配置 29 项、宿主胶水 23 项、dsh-ops per-agent scope 适配 6 项、i18n 文案与语言选择 7 项、报告校验与交付/配置边界 10 项、配置 schema 与 volatile 热更新 11 项、客户端配置界面 52 项；含证据引用 `evidenceRefCheck` 具体失败原因与提示映射回归；含旧模式名兼容映射、非法容器类型容错、冷启动依赖注入注册回归、PTC 报告回归、交付哈希/回滚、goal 暂停时序、pre-step 预清与 pendingPause 清理、observe 交付采集、write intent 预过滤与封顶、配置审计补全、压缩提醒、配置草稿校验/保存竞态防护、RuleFormSection Hook 顺序与 installStyles 引用计数等）；`npm run check` 全模块 `node --check` 通过。
- 已在 DSH 0.3.0-rc.4 上验证：tarball 安装（`install_bundle`）成功且插件 `fiberPhase='active'`；`loop_escape_report` 的正常/非法参数行为与常驻规则段注入已确认。
- 已在 DSH 0.3.0-rc.4 上验证 `report` 与 `enforce`：`report` 在真实会话的检查点步骤注入来源为 `loop-escape` 的规则消息，提交报告后只记录不暂停；`enforce` 在缺报检查点中止当前轮（`turn/end` 为 `aborted/hook: loop-escape-paused: ...`）。
- 仍未端到端验证：goal 自动轮的 `goals.pause` 交互、上下文压缩后的提醒、用户问答恢复事件、重启后的日志重建与写入归属；这些分支由单元测试或静态代码覆盖。配置界面目前仅完成源码静态核对、模块语法检查、纯逻辑单测与最小 React hooks 渲染冒烟，尚未在实际 DSH Web 页面中目视验证加载、双主题样式与真实写盘/冲突提示。

## 已知边界


- 已按 DSH 0.3.0-rc.4 核对 `agent/pre-step`、`step/start`/`step/end`、`session/event`、`tool/call`/`tool/result`、`tools.register`、`goal/change` 等扩展点；真实会话已确认检查点注入与缺报暂停。goal 暂停时序、压缩路径的真实事件顺序、重启后恢复、步骤级写入归属仍需在目标版本上实测。
- 只结算可直接归属到本会话顶层文件工具的写入；`run_code`/脚本/后台/子代理/外部并发写入仅展示为无归属变化，不清零计数。
- dsh-ops 适配：安装 dsh-ops 时，`ops-ptc` 预设的 surface lock 会隐藏非 `ops_` 前缀的继承宿主工具（含全局注册的 `loop_escape_report`）。本插件在每个 agent 创建时通过其 `agent.ctx` 的 tools 服务再注册一份报告工具（restriction 只约束 inherited 工具，agent 自身 scope 注册不受影响），并随 agent 销毁释放；同时保留全局注册，非 dsh-ops 宿主行为不变。旧版 dsh-ops 若不支持 per-agent scope 注册，仍可在 profile 的 `dsh-ops.ops-ptc` 配置里加 `pinnedHostTools: [loop_escape_report]` 兜底。
- 结构校验无法判断报告语义真假，也不评估实现正确性；`delegation` 字段在 v1 不接受。
- `need_user` 暂停时不要在同步调用阻塞式 `ask_user_question`，问题写在 `nextAction.question`；恢复入口为新的真实用户消息、与 `questionId` 关联的问答答案/工具回复，或 `goal/change` 的 resume。

更多行为与配置说明见 [详细文档](docs/DETAIL.md)，设计说明见 [设计文档](docs/dsh-loop-escape-通用版.md)。

## 发布（Gitea Actions）

仓库内置 `.gitea/workflows/publish.yml`：推送 `v*` 版本标签（或手动触发 `workflow_dispatch`）时自动执行语法检查、测试、`npm pack`、发布到 npm registry，并在 Gitea 创建同名 Release 与上传 tarball。预发布版本使用 npm `next` 标签。启用前提、所需 `NPM_TOKEN`/`GITEA_TOKEN` 密钥与发布步骤见 `.gitea/workflows/README.md`。
