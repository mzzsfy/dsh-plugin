/**
 * 设置面:面板字段直接来自 cordis Config 的 volatile 字段,
 * 经宿主 settings 服务读写,插件不另立 schema。
 */

import { DEFAULTS, PANEL_FIELDS, panelPatch } from './config.mjs'

export const NAMESPACE = 'keep-working'
export { PANEL_FIELDS }

function descriptor(settings) {
  try {
    return settings?.describe?.().find((item) => item.ns === NAMESPACE)
  } catch {
    return undefined
  }
}

/** 读取失败时由调用方回落 cordis 配置。 */
export function readSettings(ctx) {
  return descriptor(ctx.get('settings'))?.value
}

/** 携当前修订号写入,服务缺失由路由层转成 503。 */
export async function writeSettings(ctx, input) {
  const patch = panelPatch(input)
  if (!Object.keys(patch).length) return true
  const settings = ctx.get('settings')
  if (typeof settings?.update !== 'function') return false
  await settings.update(NAMESPACE, patch, descriptor(settings)?.revision)
  return true
}

/** 面板默认值:统一从 DEFAULTS 取,避免前后端各写一份。 */
export function panelDefaults() {
  return Object.fromEntries(PANEL_FIELDS.map((key) => [key, DEFAULTS[key]]))
}
