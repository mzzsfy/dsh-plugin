// 测试驱动夹具: webServer 替身按宿主语义分发(exact 先、最长 prefix 后),ctx 只暴露被测面。
// 对齐 @deepseek-ai/dsh-host-webserver 0.2.x 的 match() 顺序与本包实际消费的 ctx 接口。
import http from 'node:http'
import { once } from 'node:events'
import process from 'node:process'

export class FakeWebServer {
  exact = new Map()
  prefixes = new Map()
  upgradedSockets = new Set()

  constructor(options = {}) {
    this.connection = options.connection
    this.services = options.services ?? {}
    this.server = http.createServer((req, res) => this.handle(req, res))
  }

  register(route) {
    const table = route.kind === 'exact' ? this.exact : this.prefixes
    if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
    table.set(route.path, route)
    return () => { table.delete(route.path) }
  }

  match(pathname) {
    const exact = this.exact.get(pathname)
    if (exact !== undefined) return exact
    let best
    for (const [prefix, route] of this.prefixes) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      if (best === undefined || prefix.length > best.path.length) best = route
    }
    return best
  }

  handle(req, res) {
    const responder = this.match(new URL(req.url ?? '/', 'http://x').pathname)
    if (responder === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    return responder.handler(req, res)
  }

  async listen() {
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    return this.server.address().port
  }

  async close() {
    this.server.closeAllConnections()
    await once(this.server.close(), 'close')
  }
}

// 宿主替身的默认会话: 插件只在"当前会话有工作区"时才提供功能, 没有会话即停用。
// 没显式给 sessionQuery 的用例需要一个活跃会话, 否则健康面与配置面一律 409
const SESSION_STUB = {
  listSessions: async () => [{
    header: { id: 'stub-session', cwd: process.cwd(), createdAt: 1 },
    live: true,
    persisted: true,
  }],
}
// ctx 替身: effect 立即执行并记录 disposer, get 只解析注入的服务表
export function makeCtx(webServer, { services = {}, connection } = {}) {
  const effects = []
  const registry = { sessionQuery: SESSION_STUB, ...services, connection, webServer }
  return {
    effects,
    webServer,
    get: (service) => registry[service],
    effect(factory, label) {
      const dispose = factory()
      effects.push({ label, dispose })
      return dispose
    },
    disposeAll() {
      for (const item of effects.splice(0).reverse()) item.dispose?.()
    },
  }
}

// 请求辅助: 默认带上宿主注入的会话头。会话由前台指明时插件才认工作区,
// 不带该头的请求按"未指明发起会话"处理, 与真实宿主行为一致
export const STUB_SESSION_ID = 'stub-session'

export const json = async (port, path, init) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'x-dsh-session-id': STUB_SESSION_ID, ...(init?.headers ?? {}) },
  })
  const text = await response.text()
  let body = null
  try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
  return { status: response.status, body, headers: response.headers }
}