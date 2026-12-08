// 工具开关的注册侧: 把"开关 → 注册/注销"这段从 index.js 里摘出来,
// 才能在没有整个插件装配的情况下验证异常路径。
// 关键不变式: 注册失败时不能在模型清单里留下半套工具, 也不能掐掉开关订阅 ——
// 前者是孤儿工具(无人持有、关不掉), 后者是拨动永久失联(用户勾了却看不到工具)。
export function createToolRegistrar(definitions, tools, warn = () => {}) {
  let live = []
  const unregister = () => {
    for (const dispose of live.reverse()) { try { dispose() } catch {} }
    live = []
  }
  return {
    // 返回是否处于已注册状态, 便于调用方与测试观察
    get active() { return live.length > 0 },
    get count() { return live.length },
    unregister,
    sync(enabled) {
      if (enabled === live.length > 0) return this.active
      if (!enabled) { unregister(); return false }
      // 逐个注册并即时累积: 中途抛错时已成功的那些当场注销, 不留无人持有的孤儿
      const pending = []
      try {
        for (const definition of definitions) pending.push(tools.register(definition))
        live = pending
      } catch (error) {
        for (const dispose of pending) { try { dispose() } catch {} }
        live = []
        warn(`行情工具注册失败: ${error?.message || error}`)
      }
      return this.active
    },
  }
}
