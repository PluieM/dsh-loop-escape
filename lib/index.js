/**
 * Host 插件入口：导出 name/inject/apply 与配置 schema（schemastery Config），
 * 供 DSH 配置面板投影与热更新可编辑字段。插件实例由 createPlugin() 以空依赖创建，
 * 默认使用 host-runtime.js 的本地工具定义与消息构造；配置由 config.js 的 normalizeConfig 规整。
 * 注意：apply 委托给模块加载时创建的单一 plugin 实例，其会话状态缓存随插件实例存活。
 */
import { createPlugin } from './glue.js'
import { Config } from './schema.js'

export const name = 'dsh-loop-escape'
export const inject = []
export { Config }

const plugin = createPlugin()

/**
 * 宿主插件入口：将上下文与配置转发给模块级单例插件实例。
 * 另告知 settings 服务本插件自带配置页面，不再自动生成表单项，避免重复入口。
 */
export function apply(ctx, config) {
  plugin.apply(ctx, config)
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['settings'], settingsCtx => {
      settingsCtx.effect(() => settingsCtx.get('settings').configure({ auto: false }, ctx.fiber), 'dsh-loop-escape: settings presentation')
    })
  }
}
export default { name, inject, apply, Config }
