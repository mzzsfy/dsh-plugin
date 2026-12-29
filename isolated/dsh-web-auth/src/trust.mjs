const DEFAULT_CAPACITY = 100
const MAX_CAPACITY = 4096
const STANDALONE = 'dsh-auto-trust-all'
const CONFLICT = `已检测到 ${STANDALONE}，内置登记停用`
const UNAVAILABLE = '宿主入口登记不可用'

function requestHostname(headers) {
  const raw = headers?.host
  if (typeof raw !== 'string' || headers.upgrade !== undefined) return
  const url = URL.parse(`http://${raw}`)
  if (!url) return
  // 仅接受完整的 authority，拒绝 URL 解析会丢弃或重写的输入。
  const authority = raw.toLowerCase()
  if (authority !== url.host && authority !== `${url.hostname}:80`) return
  const { hostname } = url
  if (hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(hostname)) return
  return hostname
}

function hasWritableLength(hosts) {
  return Object.getOwnPropertyDescriptor(hosts, 'length')?.writable === true
}

export function createTrust(ctx) {
  const owned = new Set()
  let hosts
  let capacity
  let closed = false
  let offPlugin
  let reason = '未启用'

  function reconcile() {
    if (!owned.size) return
    const present = new Set(hosts)
    for (const host of owned) if (!present.has(host)) owned.delete(host)
  }

  function trim(limit) {
    while (owned.size > limit) {
      const host = owned.values().next().value
      const index = hosts.indexOf(host)
      if (index !== -1) hosts.splice(index, 1)
      owned.delete(host)
    }
  }

  function releaseHosts() {
    try {
      // splice 可能先移动元素再因长度只读或末项不可删除而失败。
      if (owned.size && (!hasWritableLength(hosts) || Object.isSealed(hosts))) return
      trim(0)
      hosts = undefined
    } catch {
      // 保留原表以便重试，未撤回项以读取时的实际归属为准。
    }
  }

  function stop(message) {
    reason = message
    try {
      offPlugin?.()
      offPlugin = undefined
    } catch {
      reason += '，未能移除监听'
    }
    releaseHosts()
  }

  function refresh() {
    const current = ctx.get('connection')?.trustedHosts
    if (current !== hosts) {
      // 已经脱离宿主的原表即使不能清理，也不能把归属带到下一张表。
      releaseHosts()
      owned.clear()
      hosts = current
    }
    return Array.isArray(current) && Object.isExtensible(current) && hasWritableLength(current)
  }

  function configure(config) {
    if (closed) return
    try {
      if (config?.autoTrust !== true) return stop('未启用')
      const { maxHosts = DEFAULT_CAPACITY } = config
      if (!Number.isInteger(maxHosts) || maxHosts < 1 || maxHosts > MAX_CAPACITY) return stop('容量无效')
      for (const runtime of ctx.registry.values()) {
        if (runtime.name === STANDALONE) return stop(CONFLICT)
      }
      if (!refresh()) return stop(UNAVAILABLE)
      // 后装时在独立插件读取已有条目之前撤销，避免它把动态条目认作静态配置。
      if (!offPlugin) {
        const off = ctx.on('internal/plugin', fiber => {
          if (fiber.uid !== null && fiber.runtime?.name === STANDALONE) stop(CONFLICT)
        })
        if (typeof off !== 'function') return stop(UNAVAILABLE)
        offPlugin = off
      }
      if (maxHosts < capacity) {
        reconcile()
        trim(maxHosts)
      }
      capacity = maxHosts
      reason = ''
    } catch {
      stop(UNAVAILABLE)
    }
  }

  function observe(req) {
    if (reason) return
    try {
      const hostname = requestHostname(req?.headers)
      if (!hostname) return
      if (!refresh()) return stop(UNAVAILABLE)
      const exists = hosts.includes(hostname)
      if (exists && !owned.has(hostname)) return
      owned.delete(hostname)
      if (!exists) {
        if (owned.size >= capacity) {
          reconcile()
          trim(capacity - 1)
        }
        hosts.push(hostname)
      }
      owned.add(hostname)
    } catch {
      stop(UNAVAILABLE)
    }
  }

  function status() {
    try {
      // 先对原表核减归属，换表或撤回失败时也不把缺失项记成残留。
      reconcile()
      if (!reason) {
        if (!refresh()) stop(UNAVAILABLE)
      } else if (owned.size) refresh()
    } catch {
      stop(UNAVAILABLE)
    }
    const message = reason && owned.size ? `${reason}，部分入口未能撤回` : reason
    return { active: !reason, reason: message, hosts: [...owned] }
  }

  return {
    configure,
    observe,
    status,
    close() {
      closed = true
      stop('已关闭')
    },
  }
}
