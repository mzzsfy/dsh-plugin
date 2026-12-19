// 准备阶段的全局 FIFO。第 5 节「准备阶段全局串行」的唯一出处。
// 所有排队中的记录(不论哪个工作区、哪个目标)排在同一条队列里,同一时刻只有一条在准备。

export function createQueue() {
  // 存 runId,顺序即排队顺序
  let items = []
  // 当前正在准备的那一条(占着全局名额)
  let active = null

  const indexOf = (runId) => items.indexOf(runId)

  return {
    // 排进队列末尾,返回 1 基位置
    enqueue(runId) {
      const existing = indexOf(runId)
      if (existing >= 0) return existing + 1
      items.push(runId)
      return items.length
    },

    // 取消排队:不在队列里返回 false
    cancel(runId) {
      const index = indexOf(runId)
      if (index < 0) return false
      items.splice(index, 1)
      return true
    },

    // 位置(1 基),不在队列里返回 null
    positionOf(runId) {
      const index = indexOf(runId)
      return index < 0 ? null : index + 1
    },

    // 队列成员的快照(按顺序)
    snapshot() {
      return [...items]
    },

    // 队列是否空闲(没有人在准备)
    isIdle() {
      return active === null
    },

    // 队列里还有没有人在等(名额被占着时也可能有人在等)
    isEmpty() {
      return items.length === 0
    },

    // 试图取名额:队列空或已有 active 时返回 null
    acquire() {
      if (active !== null) return null
      const next = items.shift()
      if (next === undefined) return null
      active = next
      return next
    },

    // 释放名额:返回被释放的 runId
    release() {
      const finished = active
      active = null
      return finished
    },

    // 当前占名额的那一条
    activeRunId() {
      return active
    },

    // 全部清空(卸载时)
    clear() {
      items = []
      active = null
    },

    // 队列变化后重排位置:调用方据此更新每条记录的 queuePosition
    // 返回 [{ runId, queuePosition | null }],包含 active 那条(null 表示不再排队)
    positions({ activeRunId }) {
      const out = items.map((runId, index) => ({ runId, queuePosition: index + 1 }))
      if (activeRunId !== undefined && activeRunId !== null) out.push({ runId: activeRunId, queuePosition: null })
      return out
    },
  }
}
