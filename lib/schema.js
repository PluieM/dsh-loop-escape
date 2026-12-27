/**
 * Host 配置 schema：供 DSH 设置表单投影、校验与热更新使用。
 *
 * 字段类型采用宽松的 Schema.any()，嵌套对象再声明 .loose()：历史配置中的旧模式名
 * 或类型不合法的字段（包括 prompt / ui 容器本身）不会被 schema 拒绝而导致插件无法激活，
 * 统一由 config.js 的 normalizeConfig / auditConfig 容错与告警。enabled 与 telemetry 保持普通字段：
 * enabled=false 时 apply 提前返回，不注册任何工具、提示词段或监听器，因此必须走
 * 普通字段的卸载/重载流程，不能进入原地热更新表单；telemetry 恒不生效，不提供编辑。
 */
import Schema from '@deepseek-ai/schemastery'
import { DEFAULTS } from './config.js'

/** 生成带默认值的宽松字段 schema。 */
function field(defaultValue) {
  return Schema.any().default(defaultValue)
}

/** 插件配置 schema：可编辑字段逐个声明 volatile，保存后由 Loader 原地更新引用。 */
export const Config = Schema.object({
  // 普通字段：改动会触发插件重载，不进入配置表单。
  enabled: field(DEFAULTS.enabled).description('功能总开关：在配置文件中修改；行开关只控制整个插件是否加载运行'),
  telemetry: field(DEFAULTS.telemetry).description('废弃字段，不生效；插件不发起远程上报'),

  // 以下字段均为 volatile：经设置 UI 保存后不重启插件，下一次回调即读取新值。
  mode: field(DEFAULTS.mode).description('运行模式：observe / report / enforce（兼容旧名 shadow / audit / active）').volatile(),
  firstCheckpointSteps: field(DEFAULTS.firstCheckpointSteps).description('首个检查点所在步骤').volatile(),
  repeatIntervalSteps: field(DEFAULTS.repeatIntervalSteps).description('检查点间隔步数').volatile(),
  maxStepsPerTurn: field(DEFAULTS.maxStepsPerTurn).description('每轮最大步数上限').volatile(),
  maxCheckpointsPerTurn: field(DEFAULTS.maxCheckpointsPerTurn).description('每轮最大检查点数').volatile(),
  maxBarrenCheckpoints: field(DEFAULTS.maxBarrenCheckpoints).description('连续无进展检查点上限').volatile(),
  noProgressPauseAfter: field(DEFAULTS.noProgressPauseAfter).description('连续无交付达到该次数后暂停').volatile(),
  pauseOnMissedCommitment: field(DEFAULTS.pauseOnMissedCommitment).description('承诺写入但未交付时暂停').volatile(),
  pauseOnMissingReport: field(DEFAULTS.pauseOnMissingReport).description('检查点缺报时暂停').volatile(),
  pauseOnNeedUser: field(DEFAULTS.pauseOnNeedUser).description('报告 outcome=need_user 时暂停').volatile(),
  pauseGoalRounds: field(DEFAULTS.pauseGoalRounds).description('goal 自动轮暂停时同时调用 goals.pause').volatile(),
  exemptKinds: field([...DEFAULTS.exemptKinds]).description('用户指令可豁免的任务类型').volatile(),
  deliverableRoots: field([...DEFAULTS.deliverableRoots]).description('交付目录白名单').volatile(),
  ignoredRoots: field([...DEFAULTS.ignoredRoots]).description('进展与交付统计忽略的路径模式').volatile(),
  maxHashFileBytes: field(DEFAULTS.maxHashFileBytes).description('纳入内容哈希的最大文件字节数').volatile(),
  checkpointSource: field(DEFAULTS.checkpointSource).description('检查点结算来源：report（报告，默认）/ timeline（交付物看板）').volatile(),
  boardVerification: field(DEFAULTS.boardVerification).description('timeline 模式下核验卡片声明的交付物（需配置 deliverableRoots）').volatile(),
  boardMaxTargetsPerTask: field(DEFAULTS.boardMaxTargetsPerTask).description('单张卡片最多解析的 target 绑定数（1–32）').volatile(),
  prompt: Schema.object({
    rules: field(DEFAULTS.prompt.rules).description('注入常驻收敛规则段'),
    rulesText: field(DEFAULTS.prompt.rulesText).description('自定义规则文本；null 表示使用内置规则'),
    postCompactionReminder: field(DEFAULTS.prompt.postCompactionReminder).description('压缩后注入一次复用提醒'),
  }).default({ ...DEFAULTS.prompt }).loose().description('提示词层开关与自定义规则').volatile(),
  ui: Schema.object({
    language: field(DEFAULTS.ui.language).description('插件注入文本的语言：auto / zh / en'),
  }).default({ ...DEFAULTS.ui }).loose().description('界面与提示词语言').volatile(),
})

export default Config
