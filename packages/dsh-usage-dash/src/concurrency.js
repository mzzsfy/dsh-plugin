import { createChangeNotifier, setupCommonTools } from '@mzzsfy/dsh-common-tools/host'

const RPM_WINDOW_MS = 60 * 1000

// 按实际消费的流计数，不按会话去重；主、子代理和辅助调用各占一路。
export function installConcurrency(ctx) {
  const bus = setupCommonTools(ctx)
  const changes = createChangeNotifier(() => bus.publish())
  let current = 0
  let disposed = false
  let timer = null
  const expirations = []
  let first = 0

  // 每个请求只记一次到期时刻。只有最早一项需要定时器，空窗时不轮询。
  function expire() {
    const now = performance.now()
    const previous = first
    while (first < expirations.length && expirations[first] <= now) first++
    if (first === previous) return
    if (first * 2 >= expirations.length) {
      expirations.splice(0, first)
      first = 0
    }
    changes.refresh()
  }

  function scheduleExpiry() {
    if (timer !== null || first === expirations.length) return
    timer = setTimeout(() => {
      timer = null
      expire()
      scheduleExpiry()
    }, Math.ceil(expirations[first] - performance.now()))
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
    expirations.push(performance.now() + RPM_WINDOW_MS)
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
    expirations.length = first = 0
    changes.dispose()
  }, 'usage-dash: concurrency')
  return () => {
    expire()
    return { current, rpm: expirations.length - first }
  }
}
