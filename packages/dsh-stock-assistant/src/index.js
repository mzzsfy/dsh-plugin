export const name = 'dsh-stock-assistant'
// credentials 不在必需注入里: 缺该服务的宿主退回进程环境变量, 不该整插件禁用
export const inject = ['webServer', 'storageDomain']
import { setupCommonTools, createChangeNotifier } from '@mzzsfy/dsh-common-tools/host'
import { randomUUID } from 'node:crypto'
import { createApplication } from './application.mjs'
import { registerRoutes } from './routes.mjs'
import { createMarketTools } from './tools.mjs'
import { exportPortfolio } from './portfolio.mjs'
import { serveVendor, VENDOR_PREFIX, vendorReadable } from './serve-vendor.mjs'
import { withHostGate } from './route-gate.mjs'
export async function apply(ctx) {
  // upgrade 是公共总线的可选通道: 缺失时总线自行降级为 noop, 不必把整插件判为不可用
  if (typeof ctx.webServer?.register !== 'function' || typeof ctx.storageDomain?.open !== 'function') {
    ctx.logger?.warn?.('股票工具已禁用：缺少webServer或storageDomain能力')
    return
  }
  let disposed = false, application, stopRoutes, unsubscribe, notifier, bus, latestChange
  ctx.effect(() => () => {
    disposed = true; stopRoutes?.(); unsubscribe?.(); notifier?.dispose()
    return application?.close()
  }, 'stock-assistant lifecycle')
  try {
    // vendor 可读性预判定先于应用构建: vendorAvailable=false 随快照下发→client 直接降级数字详情
    let vendorAvailable = true
    try { vendorAvailable = vendorReadable() } catch { vendorAvailable = false }
    // 凭据服务由宿主提供; 接口不全时应用层会整体退回进程环境变量, 不因此拒绝启动
    const onChange = new Set()
    application = await createApplication({ storageDomain: ctx.storageDomain, credentials: () => ctx.get?.('credentials') ?? null, publish: change => { latestChange = change; notifier?.refresh(); for (const listener of onChange) { try { listener(change) } catch {} } }, vendorAvailable })
    if (disposed) { await application.close(); return }
    bus = setupCommonTools(ctx)
    notifier = createChangeNotifier(() => bus.publish(latestChange))
    unsubscribe = bus.subscribe(message => { if (message?.type === 'watch-demand') application.demand(message) })
    stopRoutes = registerRoutes(ctx.webServer, application, ctx)
    // vendor 路由与业务路由同规: 必须登记 effect disposer(禁用/热重载时注销), 且首行回问宿主闸门。
    // 注册异常仅告警: client ensureLwc 失败同样走降级路径。
    ctx.effect(() => {
      try { return ctx.webServer.register({ kind: 'prefix', path: VENDOR_PREFIX, handler: withHostGate(ctx, serveVendor) }) } catch (e) { ctx.logger?.warn?.('图表组件路由注册失败,详情将降级为数字详情'); return () => {} }
    }, 'stock-assistant vendor route')
    // 行情工具面: 宿主没有 tools 服务时静默不挂(旧宿主), 注册失败整体回滚不留半套。
    // 两个工具按动作表分发, 只转调应用层既有方法 —— 模型看到的价格与面板同一次路由、同一套延迟口径
    ctx.inject(['tools'], tctx => {
      const disposers = []
      try {
        // 写动作要带操作 ID 与当前版本号: 版本号在提交前一刻取, 冲突由宿主按既有 409 语义回报
        const write = operation => application.watchlist({ operationId: randomUUID(), expectedRevision: application.snapshot().control.revision, ...operation })
        const definitions = createMarketTools({
          quotes: (securities, signal) => application.refresh({ securities }, signal),
          kline: (input, signal) => application.kline(input, signal),
          search: (query, signal) => application.search(query, 'local', signal).then(result => result.items),
          news: (input, signal) => application.info(input ?? {}, signal),
          // 自选读写复用面板的同一套服务方法: 读走文档快照, 写进同一条带操作 ID 与版本号的写队列
          watchlist: {
            read: () => application.snapshot().control,
            refresh: (ids, signal) => application.refresh({ securities: ids.map(id => ({ id })) }, signal),
            add: id => write({ action: 'add', payload: { securityId: id } }),
            remove: id => write({ action: 'remove', payload: { securityId: id } }),
            setQuantity: (id, quantity) => write({ action: 'quantity', payload: { securityId: id, quantity } }),
            setAlias: (id, alias) => write({ action: 'alias', payload: { securityId: id, alias } }),
            setPinned: (id, pinned) => write({ action: 'pin', payload: { securityId: id, pinned } }),
            setTags: (id, tags) => write({ action: 'tags', payload: { securityId: id, tags } }),
            setMarks: (id, marks) => write({ action: 'marks', payload: { securityId: id, marks } }),
            readPreferences: async () => application.snapshot().control.preferences,
            setPreferences: patch => application.preferences({ operationId: randomUUID(), expectedRevision: application.snapshot().control.revision, payload: patch }),
            // 导入导出就是设置页那两个按钮的同一份纯函数: 导出只白名单字段, 导入合并后交给同一条写队列
            exportPortfolio: async () => exportPortfolio(application.snapshot().control),
            importPortfolio: file => application.mergePortfolio(file).then(result => ({ imported: file.items?.length ?? 0, revision: result?.revision ?? null })),
          },
        })
        // 一件能力都没接入时不注册: 工具名一旦出现在模型清单里就必须有能用得上的动作
        // 默认不注入, 由设置页开关决定: 开关拨动要立即生效, 所以订阅控制变更而不是只在启动时判一次
        let registered = null
        const sync = () => {
          const enabled = application.snapshot().control.preferences.toolEnabled === true
          if (enabled === (registered !== null)) return
          if (enabled) {
            // 上限两个工具: 注册多少个由 createMarketTools 按接入的能力决定, 这里只整体开关
            registered = definitions.map(definition => tctx.tools.register(definition))
            disposers.push(() => { for (const dispose of registered ?? []) { try { dispose() } catch {} } })
          } else if (registered) {
            for (const dispose of registered) { try { dispose() } catch {} }
            registered = null
          }
        }
        // 开关落在 preferences 上: 控制文档一变就重新判一次, 拨动立即生效
        disposers.push(() => onChange.delete(sync)); onChange.add(sync)
        sync()
      } catch (e) {
        for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch {} }
        ctx.logger?.warn?.(`行情工具注册失败: ${e?.message || e}`)
      }
      return () => { for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch {} } }
    })
  } catch (e) {
    // 失败原因先落日志再清理: 清理自身抛错不能盖掉原始原因。
    // 数据域的 invalid-record 只有表/键有用, 记录值不能进日志。
    const location = e?.detail?.table === undefined ? '' : `，记录 ${e.detail.table}/${e.detail.key}`
    const reason = e && typeof e === 'object' ? `${e.code ? `${e.code}: ` : ''}${e.message || String(e)}${location}` : String(e)
    ctx.logger?.warn?.(`股票工具未激活：独立数据域或依赖初始化失败 (${reason})`)
    // 逐步清理: 任一步抛错都不能跳过关闭应用, 否则数据域占位留在宿主里, 重载只会一直 already-open
    for (const step of [() => stopRoutes?.(), () => unsubscribe?.(), () => notifier?.dispose(), () => application?.close()]) {
      try { await step() } catch (cleanupError) { ctx.logger?.warn?.(`股票工具清理失败: ${cleanupError?.message || cleanupError}`) }
    }
  }
}
