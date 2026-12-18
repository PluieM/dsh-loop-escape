/**
 * Host 插件入口：零外部包静态导入，直接导出 apply/name/inject。
 * 插件实例由 createPlugin() 以空依赖创建，默认使用 host-runtime.js 的本地工具定义与消息构造；
 * 配置由 config.js 的 normalizeConfig 规整（无配置 schema 依赖宿主运行时）。
 * 注意：apply 委托给模块加载时创建的单一 plugin 实例，其会话状态缓存随插件实例存活。
 */
import { createPlugin } from './glue.js'

export const name = 'dsh-loop-escape'
export const inject = []

const plugin = createPlugin()

/** 宿主插件入口：将上下文与配置转发给模块级单例插件实例。 */
export function apply(ctx, config) { return plugin.apply(ctx, config) }
export default { name, inject, apply }
