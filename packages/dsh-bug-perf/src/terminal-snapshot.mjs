// 终端快照瘦身:完整快照超过预算时,把可视区外的滚动历史降为无样式文本,
// 可视区仍按原样恢复;只改 attach 的基线,不改实时输出与会话事件。
import { DEFAULT_CONFIG } from './config.mjs'

const DEFAULT_BUDGET_BYTES = DEFAULT_CONFIG.terminalSnapshot.budgetKiB * 1024
const AUTO_WRAP_OFF = '\x1b[?7l'
const AUTO_WRAP_ON = '\x1b[?7h'
const CLEAR_VIEWPORT = '\x1b[2J\x1b[H'
const ROW_SEPARATOR = '\r\n'
const ATTACH_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/terminal-snapshot/attach')
const SERIALIZER_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/terminal-snapshot/serializer')
export const INSTALL_RETRY_MS = 1000

/**
 * 计算一份能还原终端正文的快照:预算内保持原样,超过预算且存在滚动历史时,
 * 历史行用不带样式的文本重建,可视区继续走原序列化器以保留颜色与光标位置。
 * @param screen - 宿主 headless xterm 实例。
 * @param serialize - 原始 SerializeAddon.serialize。
 * @param options - budgetBytes 为完整快照的字节预算。
 * @returns 快照字符串;优化后不更小时回退完整快照。
 */
export function captureTerminalSnapshot(screen, serialize, { budgetBytes = DEFAULT_BUDGET_BYTES } = {}) {
  const full = serialize()
  if (typeof full !== 'string' || full.length === 0) return full
  if (bytesOf(full) <= budgetBytes) return full
  const normal = screen?.buffer?.normal
  const rows = screen?.rows
  if (!normal || typeof normal.getLine !== 'function' || !Number.isInteger(rows) || rows < 1) return full
  const lineCount = normal.length
  if (!Number.isInteger(lineCount) || lineCount <= rows) return full

  const parts = [AUTO_WRAP_OFF]
  for (let row = 0; row < lineCount; row += 1) {
    const text = normal.getLine(row)?.translateToString?.(true) ?? ''
    if (text.length > 0) parts.push(text)
    if (row + 1 < lineCount) parts.push(ROW_SEPARATOR)
  }
  // 先清掉排版用的可视区,再用原序列化器重建可视区;滚动历史留在回滚缓冲中。
  parts.push(AUTO_WRAP_ON, CLEAR_VIEWPORT)
  const visible = serialize({ scrollback: 0 })
  if (typeof visible !== 'string' || visible.length === 0) return full
  parts.push(visible)
  const slim = parts.join('')
  return bytesOf(slim) < bytesOf(full) ? slim : full
}

const bytesOf = (text) => Buffer.byteLength(text, 'utf8')

/**
 * 在宿主半区安装:终端首次 attach 前给该实例的序列化器加包装,由 attach 原型进入。
 * 安装本身不做序列化;关闭或卸载时恢复原型与已跟踪序列化器。
 * @param ctx - 插件上下文。
 * @param options - isEnabled 读取开关;readBudgetBytes 读取字节预算;timers 可注入定时器。
 * @returns 卸载函数。
 */
export function installTerminalSnapshot(ctx, { isEnabled = () => true, readBudgetBytes = () => DEFAULT_BUDGET_BYTES, timers } = {}) {
  const clock = timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  }
  const token = { disposed: false }
  const tracked = new Set()
  const registry = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((ref) => tracked.delete(ref))
    : undefined
  let timer
  let prototype
  let patchedAttach
  let originalAttach
  let disposed = false

  const budget = () => {
    try {
      const value = readBudgetBytes()
      return Number.isFinite(value) && value >= 0 ? value : DEFAULT_BUDGET_BYTES
    } catch {
      return DEFAULT_BUDGET_BYTES
    }
  }
  const enabled = () => {
    try {
      return isEnabled() === true
    } catch {
      return false
    }
  }

  const restoreSerializer = (serializer) => {
    const entry = serializer[SERIALIZER_MARKER]
    if (entry?.owner !== token || serializer.serialize !== entry.wrapper) return
    if (entry.hadOwn) serializer.serialize = entry.original
    else delete serializer.serialize
    delete serializer[SERIALIZER_MARKER]
  }

  const patchSerializer = (terminal) => {
    if (disposed) return
    const serializer = terminal?.serializer
    const screen = terminal?.screen
    if (typeof serializer?.serialize !== 'function' || screen?.buffer === undefined) return
    const current = serializer[SERIALIZER_MARKER]
    if (current?.owner === token) return
    let hadOwn
    let underlying
    if (current !== undefined && current.owner?.disposed === true && serializer.serialize === current.wrapper) {
      hadOwn = current.hadOwn
      underlying = current.original
    } else if (current !== undefined) {
      return
    } else {
      hadOwn = Object.prototype.hasOwnProperty.call(serializer, 'serialize')
      underlying = serializer.serialize
    }
    if (typeof underlying !== 'function') return
    const wrapper = function serialize(...args) {
      if (token.disposed || args.length > 0 || !enabled()) return underlying.apply(serializer, args)
      try {
        return captureTerminalSnapshot(screen, (options) => underlying.call(serializer, options), { budgetBytes: budget() })
      } catch {
        return underlying.apply(serializer, args)
      }
    }
    serializer.serialize = wrapper
    serializer[SERIALIZER_MARKER] = { owner: token, wrapper, original: underlying, hadOwn }
    if (registry !== undefined) {
      const ref = new WeakRef(serializer)
      tracked.add(ref)
      registry.register(serializer, ref, ref)
    }
  }

  const isInstalled = () => !disposed
    && prototype !== undefined
    && prototype[ATTACH_MARKER]?.owner === token
    && prototype.attach === patchedAttach

  const install = (terminal) => {
    if (isInstalled()) return true
    if (disposed) return false
    const proto = Object.getPrototypeOf(terminal)
    if (typeof proto?.attach !== 'function') return false
    const owner = proto[ATTACH_MARKER]
    let nextOriginal = proto.attach
    if (owner !== undefined && owner.owner !== token) {
      if (owner.disposed !== true || proto.attach !== owner.patched || typeof owner.original !== 'function') return false
      nextOriginal = owner.original
    } else if (owner?.owner === token) {
      return false
    }
    const wrapper = function attach(...args) {
      if (!disposed) {
        try {
          patchSerializer(this)
        } catch {
          // 优化失败不阻断原 attach
        }
      }
      return nextOriginal.apply(this, args)
    }
    proto[ATTACH_MARKER] = { owner: token, original: nextOriginal, patched: wrapper, disposed: false }
    proto.attach = wrapper
    prototype = proto
    originalAttach = nextOriginal
    patchedAttach = wrapper
    return true
  }

  const stop = () => {
    if (timer !== undefined) {
      clock.clearTimeout(timer)
      timer = undefined
    }
  }
  const schedule = (delay) => {
    if (timer !== undefined || isInstalled()) return
    timer = clock.setTimeout(tick, delay)
    timer?.unref?.()
  }
  const tick = () => {
    timer = undefined
    if (isInstalled()) return
    const controller = ctx.get('terminalController')
    for (const owner of controller?.owners?.values?.() ?? []) {
      for (const terminal of owner?.terminals?.values?.() ?? []) {
        if (install(terminal)) return
      }
    }
    schedule(INSTALL_RETRY_MS)
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    token.disposed = true
    stop()
    if (prototype !== undefined) {
      const marker = prototype[ATTACH_MARKER]
      if (marker?.owner === token) marker.disposed = true
      if (prototype.attach === patchedAttach) {
        prototype.attach = originalAttach
        delete prototype[ATTACH_MARKER]
      }
    }
    for (const ref of tracked) {
      const serializer = ref.deref()
      registry?.unregister(ref)
      if (serializer !== undefined) restoreSerializer(serializer)
    }
    tracked.clear()
  }

  ctx.effect(() => {
    tick()
    return dispose
  }, 'bug-perf terminal snapshot')
  return dispose
}
