// done 只代表外壳退出。宿主观察被取消或失联时，没有整棵进程树已空的证据。
export async function rangeCleared(child, signal) {
  if (typeof child?.waitForExit !== 'function') return true
  try {
    return (await child.waitForExit(signal)) === true
  } catch {
    return false
  }
}

// 两条管道各自施加背压，落盘顺序由共用的 writer 决定。不能在 data 回调里
// 只排 Promise：子进程比磁盘快时，队列会把每一块原始字节都留在内存中。
export function forwardOutput(child, write) {
  const pipes = [child?.stdout, child?.stderr].filter(stream => typeof stream?.on === 'function')
  const listeners = pipes.map(stream => {
    const drained = Promise.withResolvers()
    let pending = 0
    let ended = false

    function end() {
      ended = true
      if (pending === 0) drained.resolve()
    }

    async function forward(chunk) {
      stream.pause?.()
      pending += 1
      try {
        await write(chunk)
      } catch (error) {
        // 磁盘故障由 writer 记录；额外的消费端错误也不能卡住子进程。
        process.emitWarning(error)
      } finally {
        pending -= 1
        if (ended) end()
        else if (pending === 0) stream.resume?.()
      }
    }

    stream.once('end', end)
    stream.once('close', end)
    stream.on('data', forward)
    if (stream.readableEnded || stream.closed) end()
    return {
      done: drained.promise,
      detach() {
        stream.off?.('data', forward)
        stream.off?.('end', end)
        stream.off?.('close', end)
        end()
        stream.destroy?.()
      },
    }
  })
  return {
    done: Promise.all(listeners.map(listener => listener.done)),
    detach() {
      for (const listener of listeners) listener.detach()
    },
  }
}
