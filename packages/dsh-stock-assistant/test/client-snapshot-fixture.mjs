// 运行时单测直接注入首屏快照，后续每轮仍执行真实读取；限频另用公共调度器验证。
export function snapshotFixture() {
  let enabled = false
  return {
    ready() { enabled = true },
    createSnapshotRefresh(read) {
      let pending = false, queued = false, disposed = false
      function refresh() {
        if (!enabled || disposed) return
        if (pending) { queued = true; return }
        queued = false; pending = true
        Promise.resolve(read()).finally(() => { pending = false; if (queued) refresh() })
      }
      return { refresh, dispose() { disposed = true } }
    },
  }
}
