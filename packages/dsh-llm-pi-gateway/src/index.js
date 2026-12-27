// llm-pi-gateway Host 半区(装饰器形态):官方 llm-pi-ai 行保持启用并自服务,
// 本包在官方 adapter 类的 streamWithSnapshot 原型上补协议对应会话键,并对
// 流式响应做被动指纹观测;设置页的模型指纹检测按钮经 web 路由触发模型识别。
// 不注册任何 adapter/directory/discovery,不接管官方 settings 节
// (0.1.7+ 宿主设置页模型新增因此原生完好)。

import z from '@deepseek-ai/schemastery'
import { createChangeNotifier, setupCommonTools } from '@mzzsfy/dsh-common-tools/host'
import { createMarkerInject, sweepRegisteredAdapters } from './decorator.mjs'
import { createModelFingerprint } from './fingerprint.mjs'
import { resolveProbeCall as resolveProbeCallFor } from './probe-call.mjs'
import { identifyModel, refreshDetector, detectorBuiltAt } from './dubias.mjs'
import { registerFingerprintRoutes } from './routes.mjs'
import { createHistoryStore } from './history.mjs'
import { createMonitor } from './monitor.mjs'
import { notifyChange } from './monitor-notify.mjs'

export const name = 'llm-pi-gateway'

const sessionMarkerSchema = z.object({
  enabled: z.boolean().default(true),
  prefix: z.string(),
})

export const Config = volatileWrap(z.object({
  sessionMarker: sessionMarkerSchema.default({ enabled: true, prefix: 'dsh' }),
}))

// 宿主 settings 写路径的 volatile 表单门槛(0.1.7 无 volatile 字段即拒整节写);
// 旧宿主 schemastery 无 volatile 方法,特性检测原样返回
function volatileWrap(schema) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

// 0.1.7 volatile 形态:apply 入参 config 中 volatile 字段是响应式 ref(get 协议),
// 节写经 updateVolatile 就地换值广播 volatile-update,读值必须动态解包
const unwrapVolatile = (value) => (typeof value?.get === 'function' ? value.get() : value)

// 官方行注册 adapter 晚于本包 apply(装载序无保证),sweep + 事件是承载机制;
// inject 声明 llm 依赖,保证可用性与禁用顺序;webServer 用于注册指纹路由;
// storageDomain 承载识别历史(落盘在宿主 storages 域,跨重启保留)
export const inject = ['llm', 'webServer', 'storageDomain']

// llm 服务内部形态门槛(adapters 为 Map):版本漂移防御
const hostShadowable = (llm) => llm !== null && typeof llm === 'object' && llm.adapters instanceof Map

/** 官方 llm-pi-ai namespace 下的 provider 集合(目录形态的门槛同装饰器)。 */
function officialProviders(llm) {
  const providers = new Set()
  if (!(llm?.directory instanceof Map)) return providers
  for (const entry of llm.directory.values()) {
    if (entry?.settingsNs === 'llm-pi-ai' && typeof entry.provider === 'string' && !entry.provider.includes('/')) providers.add(entry.provider)
  }
  return providers
}

/** 官方行模型目录:宿主公开面 llm.listModels 按 provider 取目录(adapter 目录);
 * directory entry 不含 models 字段,不能从 directory 推断;api 由探针解析时按模型取。 */
async function directoryModels(llm) {
  const providers = officialProviders(llm)
  const entries = []
  for (const provider of providers) {
    let models = []
    if (typeof llm.listModels === 'function') {
      try {
        const listed = await llm.listModels(provider)
        models = (Array.isArray(listed) ? listed : [])
          .filter((item) => typeof item?.id === 'string' && item.id.length > 0)
          .map((item) => ({ provider, id: item.id }))
      } catch {
        models = []
      }
    }
    entries.push({ provider, models })
  }
  return entries
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config 本节初始配置(volatile 字段为 ref,动态解包)
 */
export async function apply(ctx, config) {
  const llm = ctx.llm
  if (!hostShadowable(llm)) {
    ctx.logger?.warn?.('llm-pi-gateway: 宿主 llm 服务形态不符,插件禁用')
    return undefined
  }
  const readMarker = () => unwrapVolatile(unwrapVolatile(config)?.sessionMarker) ?? { enabled: true, prefix: 'dsh' }
  let markerConfig = readMarker()
  const warnOnce = (provider, message) => ctx.logger?.warn?.(message)
  const injectOptions = createMarkerInject(() => markerConfig, warnOnce)
  const fingerprint = createModelFingerprint()
  const resolveCall = (provider, model) => officialProviders(llm).has(provider) ? resolveProbeCallFor(llm, provider, model) : null
  const monitorRoute = async (provider, model) => {
    if (!officialProviders(llm).has(provider)) return null
    const models = await llm.listModels(provider)
    return models.some(item => item.id === model) ? resolveCall(provider, model) : null
  }
  const running = new Set()
  const bus = typeof ctx.get('webServer')?.register === 'function' ? setupCommonTools(ctx) : null
  const history = createHistoryStore(ctx.storageDomain)
  const updates = createChangeNotifier(() => bus.publish({ type: 'refresh' }))
  const monitor = bus && createMonitor({
    history, active: running, resolveCall: monitorRoute, refresh: updates.refresh,
    notify: change => notifyChange(change, {
      publish: bus.publish, warn: message => ctx.logger?.warn?.(message),
      notifyConfig: history.notify(), dshIm: ctx.get('dshIm'),
    }),
  })
  let active = true
  const isActive = () => active
  const sweep = () => sweepRegisteredAdapters(llm, injectOptions, isActive, fingerprint.observeStream)
  let offSweep, offUpdate, disposeRoutes
  async function dispose() {
    if (!active) return
    active = false
    const pending = monitor?.dispose()
    updates.dispose()
    offSweep?.()
    offUpdate?.()
    disposeRoutes?.()
    await pending
    await history.close()
  }
  try {
    ctx.fiber.effect(() => dispose)
    await history.ready
    if (!active) return
    disposeRoutes = registerFingerprintRoutes(ctx, {
      fingerprint, history, providersFor: () => directoryModels(llm),
      resolveCall, active: running, monitor, monitorRoute,
      identify: identifyModel, refresh: refreshDetector, builtAt: detectorBuiltAt,
    })
    if (!sweep()) ctx.logger?.warn?.('llm-pi-gateway: apply 时无官方 adapter(等 llm/adapters-updated 兜底)')
    offSweep = ctx.on('llm/adapters-updated', sweep, { global: true })
    offUpdate = ctx.on('loader/volatile-update', () => { markerConfig = readMarker() })
    // 只有停用入口已可用、清理已挂载，才恢复持久化的计费任务。
    monitor?.restore()
  } catch (error) {
    await dispose()
    throw error
  }
  ctx.logger?.info?.('llm-pi-gateway: 装饰器就绪(官方行自服务,Anthropic 标记与 Chat 会话头注入,模型指纹观测开启)')
  return undefined
}
