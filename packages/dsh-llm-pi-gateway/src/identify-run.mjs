// 一次识别的实际调用共用限频队列，不同模型和不同识别不共享。
export function createIdentifyScheduler({ intervalMs = 1000 } = {}) {
  function go() {
    const lane = {
      tail: Promise.resolve(), next: 0, rounds: new Set(),
    }
    function run(task, signal) {
      const round = Promise.withResolvers()
      lane.rounds.add(round)
      // 队列只等启动，不把响应 Promise 串到下一次启动前。
      const started = lane.tail.then(async () => {
        signal?.throwIfAborted()
        while (lane.next > Date.now()) await delay(lane.next - Date.now(), signal)
        signal?.throwIfAborted()
        try {
          return { response: task() }
        } finally {
          lane.next = Date.now() + intervalMs
        }
      })
      lane.tail = started.then(() => {}, () => {})
      return started.then(({ response }) => {
        return Promise.resolve(response).finally(() => {
          lane.rounds.delete(round)
          round.resolve()
        })
      }, error => {
        lane.rounds.delete(round)
        round.resolve()
        throw error
      })
    }
    return {
      run,
      complete: () => Promise.all([...lane.rounds].map(round => round.promise)),
    }
  }
  return { go }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

// 同时覆盖建流与读取挂起；每次完成即移除监听，不随输出片段累积。
export async function interruptible(promise, signal) {
  if (!signal) return promise
  let abort
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([promise, interrupted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function nextReasoningRetry(message) {
  if (typeof message !== 'string' || !/(?:not support|unsupported|invalid|不支持)/i.test(message)) return null
  if (!/reasoning[ ._-]?effort['"`]?\s*(?:(?:does not support|:)\s*)?['"`](?:none|off)['"`]/i.test(message)) return null
  const choices = /\b(?:use\s+|supported values\s*:\s*)([^.;]+)/i.exec(message)?.[1]
  return choices && !/\blow\b/i.test(choices) ? null : 'low'
}
