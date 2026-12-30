import { openAccounts } from './accounts.mjs'
import { selectAuthenticationService, watchFiberUnload } from './compat.mjs'
import { createGate } from './gate.mjs'
import { installRoutes } from './http.mjs'
import { isolationDirectory } from './isolation.mjs'
import { acquireLock } from './reset.mjs'
import { createTrust } from './trust.mjs'

export const name = 'dsh-web-auth'
export const inject = ['webServer', 'connection']

export function apply(ctx) {
  let directory
  try { directory = isolationDirectory(process.env, ctx.webServer) } catch {
    ctx.logger.warn('Web 认证未启用：只允许专用隔离工位')
    return
  }
  // 宿主的连接服务要等认证关联服务就绪后才提供，按实际服务形状选择主用键。
  const authentication = selectAuthenticationService(ctx)
  if (authentication === undefined) {
    ctx.logger.warn('Web 认证未启用：宿主接口不满足实验契约')
    return
  }
  ctx.inject([authentication], authCtx => start(authCtx, directory))
}

function start(ctx, directory) {
  if (typeof ctx.connection?.authentication?.register !== 'function' ||
      typeof ctx.connection.createPeer !== 'function' || typeof ctx.webServer.register !== 'function') {
    ctx.logger.warn('Web 认证未启用：宿主接口不满足实验契约')
    return
  }

  const trust = createTrust(ctx)
  // 路由按路径撤销，本代只消费一次句柄，不能让迟到的卸载删掉后继。
  const routes = new DisposableStack()
  let release
  let withdraw
  let gate
  let accounts
  let finished
  function stop() {
    if (finished) return finished
    // 撤下就绪可能同步触发 abort，先发布同一个清理任务。
    const { promise, resolve } = Promise.withResolvers()
    finished = promise
    // 在 abort 同一拍依次停接、撤下依赖、解锁；单个清理异常不能阻断其余步骤。
    const cleanup = [
      () => gate?.close(), () => routes.dispose(), withdraw,
      () => trust.close(), () => accounts?.close(), release,
    ]
    resolve(Promise.allSettled(cleanup.map(async fn => fn?.())).then(results => {
      if (results.some(result => result.status === 'rejected')) ctx.logger.warn('Web 认证清理未完全成功，请检查隔离工位')
    }))
    return finished
  }
  ctx.effect(() => stop, 'web-auth: session lifetime')
  try {
    watchFiberUnload(ctx, () => ctx.get('webAuthReady') !== undefined, stop)
    release = acquireLock(directory)
    accounts = openAccounts({ directory, onRevoke: id => gate?.revoke(id), onFault: stop })
    gate = createGate(ctx, accounts)
    installRoutes(ctx, { accounts, gate, trust, routes, setupCode: process.env.DSH_WEB_AUTH_SETUP_CODE })
    const policy = accounts.policy()
    gate.ready()
    trust.configure(policy)
    // 必须最后发布。原生验证器只能在账号准入之后加入并联注册表。
    const unpublish = ctx.provide('webAuthReady', {})
    if (typeof unpublish !== 'function') throw new Error('宿主缺少就绪撤回句柄')
    withdraw = unpublish
  } catch {
    void stop()
    ctx.logger.warn('Web 认证未就绪：检查隔离存储与宿主版本，禁止切换')
  }
}
