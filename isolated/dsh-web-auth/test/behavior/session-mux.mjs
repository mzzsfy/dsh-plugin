import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import WebSocket from 'ws'

const connect = (url, options) => new WebSocket(url, options)
const closeCases = {
  revoke: { label: 'first-revoked', expected: 1 },
  rotate: { label: 'rotated', expected: 2 },
}

export function sessionMux(station, { MUX, IO_MS, requireHost, stage, record }, dial = connect) {
  const sockets = []
  const failed = new Set()
  const live = socket => socket.readyState === WebSocket.OPEN && !failed.has(socket)
  const deadline = () => AbortSignal.any([station.signal, AbortSignal.timeout(IO_MS)])
  const stop = () => {
    for (const socket of sockets) socket.terminate()
  }
  station.signal.addEventListener('abort', stop, { once: true })

  async function open(label, cookie) {
    stage(`AUTH-06:${label}:open`)
    requireHost(station)
    const socket = dial(`${station.base.replace('http:', 'ws:')}${MUX}`, {
      origin: station.base, headers: { cookie }, handshakeTimeout: IO_MS, followRedirects: false,
    })
    sockets.push(socket)
    // HTTP 操作期间没有挂起的读取，也不能漏掉传输错误。
    const fail = () => failed.add(socket)
    socket.on('error', fail)
    socket.once('close', () => socket.off('error', fail))
    await once(socket, 'open', { signal: deadline() })
    await ready(label, socket)
    return socket
  }

  async function ready(label, socket) {
    stage(`AUTH-06:${label}:ready`)
    requireHost(station)
    if (!live(socket)) return record({ ready: false }, false)
    const streamId = randomUUID()
    const messages = on(socket, 'message', { close: ['close'], signal: deadline() })
    let matched = false
    try {
      socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }))
      for await (const [data] of messages) {
        const frame = JSON.parse(data.toString())
        if (frame.streamId !== streamId) continue
        matched = frame.type === 'item' && frame.value?.type === 'ready' &&
          typeof frame.value.clientId === 'string' && frame.value.clientId.length > 0
        break
      }
    } finally { await messages.return() }
    requireHost(station)
    const ready = matched && live(socket)
    record({ ready }, ready)
  }

  function before(label, ...pair) {
    stage(`AUTH-06:${label}:before`)
    requireHost(station)
    const both = pair.length === 2 && pair[0] !== pair[1] && pair.every(live)
    record({ both }, both)
  }

  async function closed(action, ...targets) {
    const { label, expected } = closeCases[action]
    stage(`AUTH-06:${label}:closed`)
    requireHost(station)
    const distinct = [...new Set(targets)]
    const exact = targets.length === expected && distinct.length === expected
    const isClosed = socket => socket.readyState === WebSocket.CLOSED
    if (exact) {
      const signal = deadline()
      await Promise.allSettled(distinct.filter(socket => !isClosed(socket)).map(socket => once(socket, 'close', { signal })))
      requireHost(station)
    }
    const count = distinct.filter(isClosed).length
    record({ closed: count }, exact && count === expected)
  }

  async function dispose() {
    station.signal.removeEventListener('abort', stop)
    stop()
    const signal = AbortSignal.timeout(IO_MS)
    await Promise.allSettled(sockets.filter(socket => socket.readyState !== WebSocket.CLOSED)
      .map(socket => once(socket, 'close', { signal })))
  }

  return { open, ready, before, closed, dispose }
}
