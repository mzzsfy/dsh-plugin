import { createChangeNotifier, setupCommonTools } from '@mzzsfy/dsh-common-tools/host'

const RPM_WINDOW_MS = 3 * 1000
const RPM_WINDOW_COUNT = 21

// 按实际消费的流计数，不按会话去重；主、子代理和辅助调用各占一路。
export function installConcurrency(ctx) {
  const bus = setupCommonTools(ctx)
  const changes = createChangeNotifier(() => bus.publish())
  let current = 0
  let disposed = false
  let timer = null
  const windows = new Array(RPM_WINDOW_COUNT).fill(0)
  let head = 0
  let total = 0
  let origin = null

  // 当前窗口不计入；其余窗口按固定长度滚动，只有最老的窗口需要定时器。
  function advance() {
    if (origin === null) return false
    const now = performance.now()
    const steps = Math.floor((now - origin) / RPM_WINDOW_MS)
    if (steps <= 0) return false
    const before = rpm()
    origin += steps * RPM_WINDOW_MS
    if (steps >= RPM_WINDOW_COUNT) {
      windows.fill(0)
      total = 0
      head = (head + steps) % RPM_WINDOW_COUNT
    } else {
      for (let step = 0; step < steps; step += 1) {
        head = (head + 1) % RPM_WINDOW_COUNT
        total -= windows[head]
        windows[head] = 0
      }
    }
    return rpm() !== before
  }

  function rpm() {
    return total - windows[head]
  }

  function expire() {
    const changed = advance()
    if (changed) changes.refresh()
    scheduleExpiry()
  }

  function scheduleExpiry() {
    if (timer !== null || total === 0 || origin === null) return
    const delay = origin + RPM_WINDOW_MS - performance.now()
    timer = setTimeout(() => {
      timer = null
      expire()
    }, Math.max(0, Math.ceil(delay)))
    timer.unref?.()
  }

  async function* track(stream, signal) {
    if (disposed || signal?.aborted) return yield* stream
    let active = true
    const release = () => {
      if (!active) return
      active = false
      signal?.removeEventListener('abort', release)
      current -= 1
      changes.refresh()
    }
    signal?.addEventListener('abort', release, { once: true })
    current += 1
    const now = performance.now()
    if (origin === null) origin = now
    else advance()
    windows[head] += 1
    total += 1
    scheduleExpiry()
    changes.refresh()
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'finish') release()
        yield chunk
      }
    } finally {
      release()
    }
  }

  // next 必须同步调用，保留护栏等中间件的同步拒绝语义。
  ctx.on('llm/stream', (options, next) => track(next(), options.signal), { global: true })
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(timer)
    timer = null
    windows.fill(0)
    total = 0
    origin = null
    changes.dispose()
  }, 'usage-dash: concurrency')
  return () => {
    if (advance()) changes.refresh()
    return { current, rpm: rpm() }
  }
}
