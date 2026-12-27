// done 只代表外壳退出。宿主观察被取消或失联时，没有整棵进程树已空的证据。
export async function rangeCleared(child, signal) {
  if (typeof child?.waitForExit !== 'function') return true
  try {
    return (await child.waitForExit(signal)) === true
  } catch {
    return false
  }
}

// 目标外壳在主命令前连续发出两个回执。容器入口可能用 2>&1 将它们送入同一管道。
// 跨块仅保留疑似回执的短前缀，不按行解码，也不缓存整段应用输出。
function splitStartup(marker, write, onReady, pipes) {
  const boundary = Promise.withResolvers()
  const sides = pipes.map(stream => ({ stream, pending: Buffer.alloc(0), found: false, busy: false }))
  let missing = sides.length < 2
  let ready = false
  const prefix = marker.indexOf('DSH_READY_') + 'DSH_READY_'.length
  const empty = Buffer.alloc(0)

  // 合流后，另一条管道只有引擎诊断。只等已在途和已缓冲的字节，不能等容器退出。
  async function drainEngine(side) {
    side.left = side.stream.readableLength ?? 0
    side.drain = Promise.withResolvers()
    if (side.busy || side.left) await side.drain.promise
    if (side.pending.length) await write(side.pending)
    side.pending = empty
  }

  async function consume(side, other, chunk) {
    if (ready && !side.drain) {
      await boundary.promise
      return write(chunk)
    }
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (side.drain) {
      if (!side.left) return
      bytes = bytes.subarray(0, side.left)
      side.left -= bytes.length
    }
    if (side.pending.length) bytes = Buffer.concat([side.pending, bytes])
    side.pending = empty
    if (side.drain) return write(bytes)
    if (!side.found) {
      const index = bytes.indexOf(marker)
      if (index < 0) {
        const start = bytes.lastIndexOf(marker[0])
        if (start >= 0 && marker.subarray(0, bytes.length - start).equals(bytes.subarray(start))) {
          side.pending = Buffer.from(bytes.subarray(start))
          bytes = bytes.subarray(0, start)
        }
        if (bytes.length) await write(bytes)
        return
      }
      if (index > 0) await write(bytes.subarray(0, index))
      side.found = true
      bytes = bytes.subarray(index + marker.length)
    }
    if (!other?.found) {
      const len = Math.min(bytes.length, marker.length)
      if (!marker.subarray(0, len).equals(bytes.subarray(0, len))) {
        if (!missing) await boundary.promise
        return write(bytes)
      }
      if (len < marker.length) {
        side.pending = Buffer.from(bytes)
        return
      }
      bytes = bytes.subarray(marker.length)
    }
    ready = true
    try {
      if (other && !other.found) await drainEngine(other)
      await onReady()
      // 未合流时另一条管道暂存的疑似第二回执，其实是主命令的首批字节。
      if (other?.pending.length) {
        await write(other.pending)
        other.pending = empty
      }
    } finally { boundary.resolve() }
    if (bytes.length) await write(bytes)
  }

  return sides.map((side, index) => ({
    async write(chunk) {
      side.busy = true
      try { await consume(side, sides[1 - index], chunk) }
      finally {
        side.busy = false
        if (!side.left) side.drain?.resolve()
      }
    },
    async end() {
      side.drain?.resolve()
      if (ready) return
      if (!side.found) {
        missing = true
        boundary.resolve()
      } else if (!missing) await boundary.promise
      if (!ready && side.pending.length && side.pending.length < prefix) await write(side.pending)
      side.pending = empty
    },
  }))
}

// 两条管道各自施加背压，落盘顺序由共用的 writer 决定。不能在 data 回调里
// 只排 Promise：子进程比磁盘快时，队列会把每一块原始字节都留在内存中。
export function forwardOutput(child, write, startup) {
  const pipes = [child?.stdout, child?.stderr].filter(stream => typeof stream?.on === 'function')
  const split = startup ? splitStartup(startup.marker, write, startup.onReady, pipes) : null
  const listeners = pipes.map((stream, index) => {
    const output = split?.[index]
    const consume = output?.write ?? (chunk => write(chunk, stream === child.stderr ? 'stderr' : 'stdout'))
    const drained = Promise.withResolvers()
    let pending = 0
    let ended = false

    function end() {
      if (ended) return
      ended = true
      stream.off?.('data', forward)
      if (pending === 0) drained.resolve(output?.end())
    }

    async function forward(chunk) {
      stream.pause?.()
      pending += 1
      try {
        await consume(chunk)
      } catch (error) {
        // 磁盘故障由 writer 记录；额外的消费端错误也不能卡住子进程。
        process.emitWarning(error)
      } finally {
        pending -= 1
        if (ended && pending === 0) drained.resolve(output?.end())
        else if (pending === 0) stream.resume?.()
      }
    }

    stream.once('end', end)
    stream.once('close', end)
    stream.on('error', end)
    stream.on('data', forward)
    if (stream.readableEnded || stream.closed) end()
    return {
      done: drained.promise,
      detach() {
        stream.off?.('end', end)
        stream.off?.('close', end)
        stream.off?.('error', end)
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
