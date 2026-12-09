// 并发闸门(DESIGN D15):全局 maxConcurrent + 单配置 instanceLimit,超限的实例排队,按提交顺序出队。
//
// 两类名额约束的是不同事实,不能合并成一个计数器:
//   全局名额 —— 宿主进程能同时背住多少条真 PTY,超了先排队;
//   单配置名额 —— 同一个配置重复启动通常是在抢同一个端口/同一份产物,默认只许一份。
//
// 已占名额 ≠ 正在跑的服务。排队中的实例也占着自己的单配置名额:否则同一配置在排队期间
// 能被连点十次,出队时全都放出去。反过来,排队中的实例不占全局名额——全局名额就是
// "空出来一个槽给队头"的那个槽,占它就永远排不到头。

export const DEFAULT_MAX_CONCURRENT = 8
export const DEFAULT_INSTANCE_LIMIT = 1

const positiveIntegerOr = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback)

// 单配置上限:配置里没写就用实例上限(默认 1)
export const instanceLimitOf = (config, fallback = DEFAULT_INSTANCE_LIMIT) =>
  positiveIntegerOr(config?.instanceLimit, positiveIntegerOr(fallback, DEFAULT_INSTANCE_LIMIT))

/**
 * 建并发闸门。
 * @param options - `{ maxConcurrent, instanceLimit }`;instanceLimit 是不按配置区分时的上限
 */
export function createConcurrencyGate({
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  instanceLimit = DEFAULT_INSTANCE_LIMIT,
} = {}) {
  const globalLimit = positiveIntegerOr(maxConcurrent, DEFAULT_MAX_CONCURRENT)
  const defaultInstanceLimit = positiveIntegerOr(instanceLimit, DEFAULT_INSTANCE_LIMIT)
  // 每个实例占的名额登记:排队与启动中的都算,终态的实例先释放再谈出队
  const holders = new Map()
  // FIFO 队列:Push 到队尾,出队只看队头,队头进不去后面全部等(不跳队)
  const queue = []
  let pumping = false
  let closed = false

  const globalUsed = () => [...holders.values()].filter((holder) => holder.phase === 'starting').length
  const configUsed = (configId) => [...holders.values()].filter((holder) => holder.configId === configId).length

  /**
   * 申请名额。
   * @returns `{ granted: true }` 或 `{ granted: false, position }`
   */
  function acquire({ id, configId, limit }) {
    if (closed) return { granted: false, closed: true }
    const configLimit = positiveIntegerOr(limit, defaultInstanceLimit)
    // 单配置名额已满时连排队都不必:排到头也永远放不出去,直接拒绝
    if (configUsed(configId) >= configLimit) return { granted: false, saturated: true }
    if (globalUsed() < globalLimit) {
      holders.set(id, { id, configId, limit: configLimit, phase: 'starting' })
      return { granted: true }
    }
    holders.set(id, { id, configId, limit: configLimit, phase: 'queued' })
    queue.push(id)
    return { granted: false, position: queue.length }
  }

  // 释放名额并尽量出队。释放方先删自己的登记,队头看到的才是释放后的真实占用。
  function release(id) {
    if (!holders.delete(id)) return []
    const index = queue.indexOf(id)
    if (index !== -1) queue.splice(index, 1)
    return pump()
  }

  // 出队:从队头逐个放行,放到全局名额用完或队空为止
  function pump() {
    if (pumping || closed) return []
    const granted = []
    pumping = true
    try {
      while (queue.length > 0 && globalUsed() < globalLimit) {
        const id = queue[0]
        const holder = holders.get(id)
        if (holder === undefined) {
          queue.shift()
          continue
        }
        queue.shift()
        holder.phase = 'starting'
        granted.push(id)
      }
    } finally {
      pumping = false
    }
    return granted
  }

  return {
    get closed() { return closed },
    maxConcurrent: globalLimit,
    instanceLimit: defaultInstanceLimit,
    acquire,
    release,
    /**
     * 接管一个已占名额的实例(注册表迁移用):登记持有者但不启动、不放行。
     * 名额已满时返回 false,调用方据此放弃接管——宁可拒绝迁移,也不能让两个实例同时占同一份名额。
     * phase 只有 'starting'(占着全局槽)与 'queued'(只占单配置名额)两种,与 acquire 同一口径。
     */
    inherit(id, { configId, limit, phase = 'starting' } = {}) {
      if (closed) return false
      if (holders.has(id)) return false
      const configLimit = positiveIntegerOr(limit, defaultInstanceLimit)
      if (configUsed(configId) >= configLimit) return false
      if (phase === 'starting' && globalUsed() >= globalLimit) return false
      holders.set(id, { id, configId, limit: configLimit, phase })
      if (phase !== 'starting') queue.push(id)
      return true
    },
    // 关闭:清空队列,不再放行;已在跑的由调用方自己收尾
    close() {
      closed = true
      const pending = queue.splice(0)
      for (const id of pending) holders.delete(id)
      return pending
    },
    queued() {
      return [...queue]
    },
    // 队列里排在第几位(1 起);不在队列里返回 0
    position(id) {
      const index = queue.indexOf(id)
      return index === -1 ? 0 : index + 1
    },
    holder(id) {
      return holders.get(id)
    },
    stats() {
      return { running: globalUsed(), queued: queue.length, limit: globalLimit }
    },
  }
}
