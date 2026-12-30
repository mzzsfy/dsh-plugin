// 宿主定时服务注入:0.4.0 起服务名由 timer 改为 std:timer,同时等待两代名称。
// 任一服务就绪即武装;同一时刻只保留一个 arm,服务卸载/替换时释放,另一服务可用时恢复。
export const TIMER_SERVICES = ['std:timer', 'timer']

export function injectTimer(ctx, arm, { onError } = {}) {
  if (typeof ctx?.inject !== 'function') throw new TypeError('injectTimer: ctx.inject 不可用')
  if (typeof arm !== 'function') throw new TypeError('injectTimer: arm 必须为函数')
  const contexts = new Map()
  let armed = null
  let disposed = false

  const report = (name, error) => {
    console.warn('[dsh-common-tools] 定时服务处理失败(' + name + '):', error)
    if (typeof onError !== 'function') return
    try {
      onError(error, name)
    } catch (callbackError) {
      console.warn('[dsh-common-tools] 定时服务错误回调失败:', callbackError)
    }
  }

  const release = () => {
    if (armed === null) return
    const current = armed
    armed = null
    try {
      current.release()
    } catch (error) {
      report(current.name, error)
    }
  }

  const reconcile = () => {
    if (disposed) return
    if (armed !== null && contexts.get(armed.name) === armed.context) return
    release()
    for (const name of TIMER_SERVICES) {
      const timerCtx = contexts.get(name)
      if (timerCtx === undefined || timerCtx === null || typeof timerCtx.interval !== 'function') continue
      try {
        const dispose = arm(timerCtx)
        armed = { name, context: timerCtx, release: typeof dispose === 'function' ? dispose : () => {} }
        return
      } catch (error) {
        report(name, error)
      }
    }
  }

  for (const name of TIMER_SERVICES) {
    ctx.inject([name], (timerCtx) => {
      contexts.set(name, timerCtx)
      reconcile()
      return () => {
        if (contexts.get(name) === timerCtx) contexts.delete(name)
        reconcile()
      }
    })
  }
  if (typeof ctx.effect === 'function') {
    // 后登记以便卸载时先于注入子 fiber 执行,避免卸载途中又向另一服务重新武装
    ctx.effect(() => () => {
      disposed = true
      release()
    }, 'dsh-common-tools timer lifecycle')
  }

  return {
    get running() { return armed !== null },
    get service() { return armed === null ? null : armed.name },
  }
}
