// DSH 0.4 起关联服务键使用冒号，0.3 使用点号。
const AUTHENTICATION_SERVICE_KEYS = ['connection:authentication', 'connection.authentication']

export function selectAuthenticationService(ctx) {
  return AUTHENTICATION_SERVICE_KEYS.find(key => ctx.get(key) !== undefined)
}

export function watchFiberUnload(ctx, isActive, onUnload) {
  if (ctx.fiber.signal !== undefined) {
    ctx.fiber.signal.addEventListener('abort', onUnload, { once: true })
    return
  }
  // DSH 0.3 的 Fiber 没有中止信号，状态离开 ACTIVE 时同步收尾。
  ctx.on('internal/status', fiber => {
    if (fiber === ctx.fiber && !isActive()) onUnload()
  })
}
