const SECOND = 1000
const deny = status => ({ kind: 'deny', status })
const header = (req, key) => req.headers instanceof Headers ? req.headers.get(key) : req.headers?.[key]

export function audience(req, protocol) {
  const host = header(req, 'host')
  if (typeof host !== 'string' || !host || /[\s\\/@?#]/.test(host)) return undefined
  try { return new URL(`${protocol}//${host}`).origin } catch { return undefined }
}

function readCookie(req, name) {
  const line = header(req, 'cookie')
  if (typeof line !== 'string') return undefined
  const values = line.split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='))
  return values.length === 1 ? values[0].slice(name.length + 1) : undefined
}

// 验证器并联。先否决缺少账号会话的请求，成功时绝不替宿主给出 allow。
export function createGate(ctx, accounts) {
  const { protocol, port } = ctx.webServer
  const secure = protocol === 'https:'
  const name = `${secure ? '__Host-' : ''}dsh-web-auth-${port}`
  const peers = new Map()
  const pending = new Set()
  let active = false

  function cookie(session) {
    const seconds = session ? Math.max(0, Math.ceil((session.expiresAt - Date.now()) / SECOND)) : 0
    return `${name}=${session?.token ?? ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`
  }

  function lookup(req) {
    if (!active || req.signal?.aborted || req.socket?.destroyed) return undefined
    const origin = audience(req, protocol)
    const token = readCookie(req, name)
    return origin && token ? accounts.lookup({ token, audience: origin }) : undefined
  }

  function revoke(id) {
    const entry = peers.get(id)
    if (!entry) return
    peers.delete(id)
    for (const socket of entry.sockets) socket.destroy()
    const closing = entry.peer.dispose().catch(() => ctx.logger?.warn('Web 认证：连接回收失败'))
    pending.add(closing)
    void closing.finally(() => pending.delete(closing))
  }

  ctx.on('webserver/authorize', (req, policy) => {
    if (policy === 'anonymous') return
    if (policy !== 'required') return deny(403)
    if (!active) return deny(503)
    try { if (!lookup(req)) return deny(401) } catch { return deny(503) }
  }, { prepend: true })

  ctx.connection.authentication.register({
    authenticate(req) {
      let session
      try { session = lookup(req) } catch { return }
      if (!session) return
      const { id } = session
      const previous = peers.get(id)
      if (previous) return previous.peer.signal.aborted ? undefined : previous.peer
      const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
      const entry = { peer, sockets: new Set() }
      peers.set(id, entry)
      peer.signal.addEventListener('abort', () => {
        if (peers.get(id) === entry) {
          peers.delete(id)
          for (const socket of entry.sockets) socket.destroy()
        }
      }, { once: true })
      return peer
    },
  })

  ctx.on('webserver/upgrade', async (req, socket, _head, peer, next) => {
    if (peer === undefined) return next()
    let session
    try { session = lookup(req) } catch { socket.destroy(); return }
    const entry = session && peers.get(session.id)
    if (!entry || peer.signal.aborted || peer.id !== entry.peer.id) { socket.destroy(); return }
    entry.sockets.add(socket)
    socket.once('close', () => entry.sockets.delete(socket))
    return next()
  }, { prepend: true })

  return {
    cookie, lookup, revoke,
    ready() { active = true },
    async close() {
      active = false
      for (const id of peers.keys()) revoke(id)
      await Promise.all(pending)
    },
  }
}
