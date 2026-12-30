// dsh-tunnel Host 半区: 双入口反向代理。
//   path      /p/<name> 前缀路由(strip 后转发, 注册走 webServer 公开 API)
//   subdomain <name>.* 首标签命中即全路径全协议透传(Host 分流)
// 宿主没有 Host 维度的公开路由能力, 唯一在各代宿主上都成立且可逆的接入点是监听层:
// 摘下 webServer.server 的 request/upgrade 监听各插一层, 命中隧道即转发, 否则原样
// 委托原监听。由此不再改写任何其它插件的路由/handler, 也不再依赖 fallback 的形态
// (0.2.1 为函数, 0.2.2 为 { resource })。升级握手同层分发, 故任意 WS 路径可用。
// 规格: docs/设计-隧道改造.md; 安全边界: DEVELOPMENT/dsh-api-alignment.md。

import { randomUUID } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { setupCommonTools, createChangeNotifier } from '@mzzsfy/dsh-common-tools/host'
import { createApi, MESSAGES, ROUTE_PREFIX as API_PREFIX } from './api.mjs'
import { probeTcpPort, scanListeningPorts } from './discovery.mjs'
import { createEventLog } from './event-log.mjs'
import { createIdleStop, DEFAULT_IDLE_STOP_MINUTES, IDLE_STOP_MAX, IDLE_STOP_MIN } from './idle-stop.mjs'
import { createRequestLog, DEFAULT_REQUEST_LOG_LIMIT, isRequestLogStatusFilter, pickRequestHeaders, pickResponseHeaders, REQUEST_LOG_KIND_HTTP, REQUEST_LOG_KIND_WS, REQUEST_LOG_LIMIT_MAX, REQUEST_LOG_LIMIT_MIN, REQUEST_LOG_QUERY_MAX, REQUEST_LOG_STATUS_FILTERS, summarize } from './request-log.mjs'
import { createRequestLogSinks } from './request-log-sink.mjs'
import { withRouteGate } from './route-gate.mjs'

export const name = 'dsh-tunnel'

export const inject = ['webServer']

const PATH_PREFIX = '/p/'
const TUNNEL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
// 纯数字名会与纯 IP 访问的首段撞上(Host: 127.0.0.1 命中隧道名 127, 整个入口被劫持)
const NAME_HAS_LETTER_RE = /[a-z]/
const FULL_DOMAIN_MAX = 253
const DOMAIN_LABEL_MAX = 63
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const PORT_MIN = 1
const PORT_MAX = 65535
const DEFAULT_CONNECT_TIMEOUT = 10 * 1000
const REDIRECT_MIN = 300
const REDIRECT_MAX = 399
const STORE_FILE = 'tunnels.json'
const STORE_TMP_SUFFIX = '.tmp'
// rename 的临时文件若被外部清理, 重建重试的写尝试总次数
const STORE_WRITE_ATTEMPTS = 3
const IDLE_HELP = '启用空闲停用时，HTTP 请求开始和 WebSocket 握手重新计时，后续帧不续期。在途 HTTP 暂缓停用；到期扫描停用时断开 WebSocket，保留配置。'
const STORE_WARNING = '隧道表写盘失败，当前变更仅在本次运行生效。重启可能按旧配置重新开放隧道，请检查数据目录并重新保存。'

const ENTRY_PATH = 'path'
const ENTRY_SUBDOMAIN = 'subdomain'
const VALID_ENTRIES = new Set([ENTRY_PATH, ENTRY_SUBDOMAIN])
const SETTINGS_NS = 'tunnel'
const SETTINGS_UNAVAILABLE = '设置服务不可用'
const HEALTH_CACHE_TTL_MS = 3_000
// 目标缺省为本机: 空串与 localhost 都走 Node 的地址族自动选择, 本机双栈应用不因只监听 ::1 而 502
const TARGET_HOST_LOCAL = ''
const TARGET_HOST_MAX = 253
const TARGET_HOST_MAX_LABEL = 63
const TARGET_HOST_INPUT_RE = /^[A-Za-z0-9._:%-]+$/
const PORT_DEFAULT = 80
// 回环地址的字面量形态: 缺省主机(空串)、localhost、IPv4 回环段、IPv6 ::1
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/i

// 工具入口: 单一工具名 + action 枚举
const TOOL_NAME = 'tunnel'
const TOOL_ACTIONS = ['open', 'list', 'ports', 'probe', 'update', 'close', 'logs']
const TOOL_PORTS_LIMIT_DEFAULT = 20
const TOOL_PORTS_LIMIT_MAX = 50

// 监听层安装标记: 只装一次, 代际切换靠载体重定向, 旧包装退化为纯穿透
const LISTENER_PROP = 'dshTunnelListener'
// 分发载体: 包装器调用期动态读取, 插件重载后旧包装器自动路由到新代
const DISPATCH_PROP = 'dshTunnelDispatch'
// 超时载体: 同代际切换, 配置变更后旧包装器读到新值
const TIMEOUT_PROP = 'dshTunnelTimeout'
// 日志载体: 监听层包装器调用期读取, 重载后请求按当前代 logger 落缓冲
const LOG_PROP = 'dshTunnelLog'
const TIMED_OUT_MARK = Symbol.for('dsh-tunnel.timedOut')

const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

// 工具查询串: 只认日志过滤字段; 非法键与档位直接报错, 避免静默拉全量日志
const TOOL_QUERY_KEYS = new Set(['status', 'minMs', 'sinceMinutes', 'detail'])
function parseToolQuery(raw) {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw !== 'string') throw new Error('query 须为 URL 查询串, 如 status=errors&minMs=200')
  const params = new URLSearchParams(raw)
  for (const key of params.keys()) {
    if (!TOOL_QUERY_KEYS.has(key)) throw new Error(`query 不支持字段: ${key}`)
  }
  const status = params.get('status')
  if (status !== null && !isRequestLogStatusFilter(status)) {
    throw new Error(`status 须为 ${REQUEST_LOG_STATUS_FILTERS.join('/')}`)
  }
  const numberParam = (key) => {
    const value = params.get(key)
    if (value === null) return undefined
    const number = Number(value)
    return Number.isFinite(number) ? number : undefined
  }
  return {
    status: status ?? undefined,
    minMs: numberParam('minMs'),
    sinceMinutes: numberParam('sinceMinutes'),
    detail: ['1', 'true'].includes(params.get('detail')),
  }
}

// 逐跳头不透传: 连接管理由两端的 node http 栈各自负责
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate'])
// 升级面仅这两个逐跳头属于握手本身, 必须保留
const UPGRADE_HANDSHAKE_HEADERS = new Set(['connection', 'upgrade'])
// Connection 头里点名的自定义逐跳头同样不得透传(RFC 9110 §7.6.1)
function connectionTokensOf(value) {
  return new Set(String(value ?? '').split(',').map((token) => token.trim().toLowerCase()).filter(Boolean))
}
// 信任链头剥离: 入站伪造的代理链声明一律替换为本插件视角的真实值
const FORWARDED_LIE_HEADERS = ['forwarded', 'via', 'x-real-ip']

const STATUSBAR_POSITIONS = ['bottom', 'float']
const DEFAULT_STATUSBAR_POSITION = 'bottom'
const STATUSBAR_POSITION_HINT = '状态条落点: bottom 占宿主底栏(宿主槽为独占槽, 与其它插件同落点时互相顶掉); float 收成左下角悬浮胶囊, 给其它插件让出底栏'
// 宿主底栏是 single 槽, 每个插件各占一个落点会互相顶掉; 悬浮位挂在可叠加的悬浮层上
const statusBarPositionField = () => z.union(STATUSBAR_POSITIONS.map((position) => z.const(position))).default(DEFAULT_STATUSBAR_POSITION)
  .description(STATUSBAR_POSITION_HINT)

const TIMEOUT_MIN_MS = 1
const TIMEOUT_MAX_MS = 60 * 1000
const timeoutField = () => z.number().step(1).min(TIMEOUT_MIN_MS).max(TIMEOUT_MAX_MS).default(DEFAULT_CONNECT_TIMEOUT)
  .description('等待目标响应头的超时, 头到即解除(SSE 等长流不受影响)')
const aiToolsField = () => z.boolean().default(true)
  .description('允许 ai 调用隧道工具(tunnel), 关闭即向 ai 注销; 设置页与 REST 管理不受影响')
const requestLogLimitField = () => z.number().step(1).min(REQUEST_LOG_LIMIT_MIN).max(REQUEST_LOG_LIMIT_MAX).default(DEFAULT_REQUEST_LOG_LIMIT)
  .description('内存中滚动保留的最近请求条数, 0 关闭; 需要长期留档时另开 requestLogFile 落盘')
const requestLogFileField = () => z.boolean().default(false)
  .description('请求日志按 JSONL 追加到 dataDir/requests.log(2MiB 轮转 1 份, 不含请求头); 默认关闭')
const idleStopMinutesField = () => z.number().step(1).min(IDLE_STOP_MIN).max(IDLE_STOP_MAX).default(DEFAULT_IDLE_STOP_MINUTES)
  .description('空闲停用分钟数，0 关闭。' + IDLE_HELP)

// 字段级 volatile 标记: 0.1.7+ 该字段进自动配置节并支持 loader 原地热更;
// 旧宿主 schemastery 无 volatile 方法, 特性检测原样返回(dsh-maintain 同构)
const volatileField = (schema) => (typeof schema.volatile === 'function' ? schema.volatile() : schema)

export const Config = z.object({
  connectTimeoutMs: volatileField(timeoutField()),
  dataDir: z.string().default(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-tunnel'))
    .description('隧道表持久化目录'),
  aiTools: volatileField(aiToolsField()),
  requestLogLimit: volatileField(requestLogLimitField()),
  requestLogFile: volatileField(requestLogFileField()),
  idleStopMinutes: volatileField(idleStopMinutesField()),
  statusBarPosition: volatileField(statusBarPositionField()),
})

export const SETTINGS_SCHEMA = z.object({
  connectTimeoutMs: timeoutField(),
  aiTools: aiToolsField(),
  requestLogLimit: requestLogLimitField(),
  requestLogFile: requestLogFileField(),
  idleStopMinutes: idleStopMinutesField(),
  statusBarPosition: statusBarPositionField(),
})

function validateName(value) {
  return typeof value === 'string' && TUNNEL_NAME_RE.test(value) && NAME_HAS_LETTER_RE.test(value)
}

function validateFullDomain(value) {
  if (typeof value !== 'string' || value.length > FULL_DOMAIN_MAX) return false
  const labels = value.split('.')
  return labels.length >= 2
    && labels.every((label) => label.length > 0 && label.length <= DOMAIN_LABEL_MAX && DOMAIN_LABEL_RE.test(label))
    && NAME_HAS_LETTER_RE.test(labels[labels.length - 1])
}

function fullDomainUrlOf(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return /^https?:\/\//i.test(text) ? text : `http://${text}`
}

// 完整域名输入允许写成 http(s)://域名[:端口][/路径]; 路由只取 Host, 打开地址保留用户原文
function parseFullDomainAddress(value) {
  const address = typeof value === 'string' ? value.trim() : ''
  if (address === '' || /\s/.test(address) || address.startsWith('//')) return undefined
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address)?.[1]
  if (scheme !== undefined && !/^https?$/i.test(scheme)) return undefined
  const candidate = /^https?:\/\//i.test(address) ? address : `http://${address}`
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return undefined
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined
  const hostname = parsed.hostname.toLowerCase()
  if (!validateFullDomain(hostname)) return undefined
  return { address, hostname }
}

function validatePort(port) {
  return Number.isInteger(port) && port >= PORT_MIN && port <= PORT_MAX
}

// 目标主机入参与落盘都归一成同一形态: 缺省/空白即本机, 其余去空白
function normalizeTargetHost(raw) {
  if (raw === undefined || raw === null) return TARGET_HOST_LOCAL
  const text = typeof raw === 'string' ? raw.trim() : raw
  if (text === TARGET_HOST_LOCAL) return TARGET_HOST_LOCAL
  return typeof text === 'string' && validTargetHost(text) ? text : undefined
}

function isIpv4(text) {
  const parts = text.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

// 目标主机: 空串即本机; 允许 IPv4/IPv6 字面量与主机名(DNS 名或内网短名)。
// 只按语法收口, 字符串最终进 net.connect 由 Node 解析, 不做协议解析也不引入 SSRF 白名单
// (本插件本就等价于「把任意可达地址挂到 dsh 入口」, 收窄主机名只会挡住内网短名这类合法用法)。
function validTargetHost(host) {
  if (host === TARGET_HOST_LOCAL) return true
  if (typeof host !== 'string' || host.length > TARGET_HOST_MAX) return false
  if (!TARGET_HOST_INPUT_RE.test(host)) return false
  if (host.includes(':') && !isIpv6(host)) return false
  return host.split('.').every((label) => label.length > 0 && label.length <= TARGET_HOST_MAX_LABEL)
}

function isIpv6(text) {
  if (text.includes(':::')) return false
  const gap = text.indexOf('::')
  if (gap !== -1 && text.indexOf('::', gap + 1) !== -1) return false
  const groups = text.split(':').filter((group) => group !== '')
  const fills = gap === -1 ? 8 : 7
  if (groups.length > fills) return false
  return groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))
}

// 面板与提示统一显示: 本机不带主机前缀, 其它主机带
function targetTextOf(targetHost, targetPort) {
  return (targetHost === TARGET_HOST_LOCAL ? '' : targetHost + ':') + targetPort
}

// 自代理环判定: 只有回环/本机字面量上的宿主端口才成环, 其它主机的同号端口与本进程无关
function selfProxyReason(webServer, targetHost, targetPort) {
  if (targetPort !== Number(webServer.port)) return undefined
  if (targetHost === TARGET_HOST_LOCAL || LOOPBACK_HOST_RE.test(targetHost)) {
    return `目标不得为宿主监听端口 ${webServer.port}(自代理环)`
  }
  return undefined
}

// 端口与主机两者任一变化都要重挂路由, 也都要让缓存在途的探活结果失效
function targetKeyOf(record) {
  return (record.targetHost ?? TARGET_HOST_LOCAL) + ':' + record.targetPort
}

const AUTO_NAME_PREFIX = 'app'
const TUNNEL_NAME_RE_MAX_BASE = 32
// 自动名只用进程名做提示, 最终仍落回 TUNNEL_NAME_RE; 端口后缀保证短且唯一。
function autoNameFor(port, processName) {
  const base = String(processName ?? '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const safeBase = NAME_HAS_LETTER_RE.test(base) ? base : AUTO_NAME_PREFIX
  const suffix = '-' + port
  const clipped = safeBase.slice(0, TUNNEL_NAME_RE_MAX_BASE - suffix.length).replace(/-+$/g, '') || AUTO_NAME_PREFIX
  return clipped + suffix
}

function uniqueTunnelName(rows, base, port) {
  const first = autoNameFor(port, base)
  if (!rows.has(first)) return first
  for (let index = 2; ; index += 1) {
    const candidate = `${first}-${index}`
    if (!rows.has(candidate)) return candidate
  }
}

function statusOf(row, health) {
  if (row.enabled === false) return 'disabled'
  if (row.error !== undefined) return 'route_error'
  if (health?.state === 'online') return 'online'
  if (health?.state === 'offline') return 'offline'
  return 'unknown'
}

function localOriginOf(webServer) {
  let host = String(webServer.host ?? '127.0.0.1')
  if (host === '' || host === '0.0.0.0' || host === '::') host = '127.0.0.1'
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
  return `${protocolOf(webServer)}://${host}:${webServer.port}`
}

function isPrivateIPv4(address) {
  const parts = String(address).split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
}

function isVirtualInterface(name) {
  return /(vEthernet|docker|br-|vmnet|virtualbox|wsl|hyper-v|tailscale|zerotier|loopback)/i.test(String(name))
}

function lanOriginOf(webServer) {
  const host = String(webServer.host ?? '')
  const wildcard = host === '' || host === '0.0.0.0' || host === '::'
  if (!wildcard) {
    if (host === 'localhost' || host === '::1' || host.startsWith('127.')) return undefined
    const literal = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    return `${protocolOf(webServer)}://${literal}:${webServer.port}`
  }
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (isVirtualInterface(name)) continue
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && entry.internal !== true && isPrivateIPv4(entry.address)) {
        return `${protocolOf(webServer)}://${entry.address}:${webServer.port}`
      }
    }
  }
  return undefined
}

function accessUrlFor(record, origin, port) {
  if (record.entry === ENTRY_PATH) return origin + PATH_PREFIX + record.name + '/'
  const protocol = origin.startsWith('https:') ? 'https' : 'http'
  if (record.fullDomain === true) return fullDomainUrlOf(record.address ?? record.name)
  return `${protocol}://${record.name}.localhost:${port}/`
}

// 502/504 给浏览器的可读页: 隧道名与目标端口都来自本进程数据, 仍做 HTML 转义后输出。
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
}

function respondProxyError(req, res, record, status, message) {
  if (!String(req.headers.accept ?? '').includes('text/html')) {
    respondJson(res, status, { ok: false, error: message })
    return
  }
  const title = status === 504 ? '目标响应超时' : '目标服务不可达'
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title>`
    + '<style>body{font:14px/1.6 system-ui,sans-serif;max-width:560px;margin:12vh auto;padding:0 24px;color:#222}'
    + 'h1{font-size:20px}p{color:#555}code{background:#f3f3f3;padding:1px 5px;border-radius:4px}</style>'
    + `<h1>${title}</h1><p>隧道 <code>${escapeHtml(record.name)}</code> 连不上目标 <code>${escapeHtml(targetTextOf(record.targetHost ?? TARGET_HOST_LOCAL, record.targetPort))}</code>。</p>`
    + `<p>${escapeHtml(message)}</p><p>确认服务已启动后刷新此页。</p></html>`
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
}

function hostnameOf(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return undefined
  try {
    return new URL('http://' + hostHeader).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

// 首标签取值: 无点主机名不参与子域名匹配(裸 localhost 不劫持)
function firstLabelOf(hostHeader) {
  const hostname = hostnameOf(hostHeader)
  if (hostname === undefined) return undefined
  const at = hostname.indexOf('.')
  return at === -1 ? undefined : hostname.slice(0, at)
}

// 子域名隧道名等于「本次管理请求所在的 Host」首标签: 保存后这个地址会被隧道接管
// (含 /api/*), 设置页在该地址消失, 因此只在这一刻拒绝。
// 不扫描宿主 trustedHosts: 该集合由 auto-trust-all 按到达的 Host 动态累积,
// 泛解析部署下每个试用过的 <name>.<域> 都会永久留在集合里, 用它判入口必然误报
// (名字等于任一历史访问地址就被拒), 而真正会自劫持的只有当前这一个地址。
function entryHostConflict(entryHost, name, fullDomain) {
  if (fullDomain === true) return hostnameOf(entryHost) === name
  return firstLabelOf(entryHost) === name
}

const entryConflictReason = (name, entryHost, fullDomain) => fullDomain === true
  ? `完整域名与当前访问地址冲突: ${name} 是当前设置页地址, 保存后该地址(含 /api/*)会进入隧道而不是设置页; 换一个完整域名, 或改用其它地址打开设置页后再建`
  : `隧道名与当前访问地址首标签冲突: ${name} 是 ${entryHost} 的首标签, 保存后该地址(含 /api/*)会进入隧道而不是设置页; 换名, 或改用其它地址打开设置页后再建`

// strip 隧道前缀: 前缀本身映射 '/', 其余保留前导 '/' 携带查询串
function targetPathOf(reqUrl, prefix) {
  const url = new URL(reqUrl, 'http://x')
  const rest = url.pathname === prefix ? '/' : url.pathname.slice(prefix.length)
  return rest + url.search
}

// 升级面只保留握手头(connection/upgrade/sec-websocket-*)与端到端头:
// Content-Length/Transfer-Encoding 会让上游把 101 后的字节误当消息体,
// 其余逐跳头与 Connection 点名头同样不得透传。
function forwardedHeaders(req, proto, { upgrade = false } = {}) {
  const headers = {}
  const connectionTokens = connectionTokensOf(req.headers.connection)
  for (const [key, value] of Object.entries(req.headers)) {
    if (key.startsWith('x-forwarded-') || FORWARDED_LIE_HEADERS.includes(key)) continue
    const handshake = upgrade && (UPGRADE_HANDSHAKE_HEADERS.has(key) || key.startsWith('sec-websocket-'))
    if (!handshake && (HOP_BY_HOP.has(key) || connectionTokens.has(key))) continue
    if (upgrade && key === 'content-length') continue
    headers[key] = value
  }
  // 无 Host 头的请求(HTTP/1.0 等)缺源值时跳过, undefined 头会使 http.request 抛错
  if (req.headers.host !== undefined) headers['x-forwarded-host'] = req.headers.host
  if (req.socket?.remoteAddress !== undefined) headers['x-forwarded-for'] = req.socket.remoteAddress
  headers['x-forwarded-proto'] = proto
  return headers
}

// 唯一响应体改写: 同源根绝对路径补前缀(排除协议相对 //), 已在本隧道前缀下的不动。
// 前缀边界按 URL pathname 的路径段判定: /p/app2 不属于隧道 /p/app;
// 查询串与锚点不参与判定, 也不得被二次拼接(/p/app?x、/p/app#f 已是本隧道路径)。
function rewriteLocation(proxyRes, prefix) {
  const location = proxyRes.headers.location
  if (
    proxyRes.statusCode < REDIRECT_MIN || proxyRes.statusCode > REDIRECT_MAX
    || typeof location !== 'string' || !location.startsWith('/') || location.startsWith('//')
  ) return
  let pathname
  try {
    pathname = new URL(location, 'http://x').pathname
  } catch {
    return
  }
  if (pathname === prefix || pathname.startsWith(prefix + '/')) return
  proxyRes.headers.location = prefix + location
}

function respondJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function touchStats(record) {
  if (record?.stats === undefined) return
  // 计时与统计同源: 最近一次请求开始时刻供空闲停用判定, 不依赖请求结束
  record.lastAccessAt = new Date().toISOString()
  record.stats.requests += 1
  record.stats.lastAccessAt = record.lastAccessAt
}

// 进行中的 HTTP 转发: 计入空闲判定的「使用中」, 长响应(下载/SSE)不会在传输途中被停用。
// WS 长连接不计: 忘关的浏览器标签页会维持一条空闲 WS, 算进去就永远停不下来。
function beginRequest(record) {
  if (record !== undefined) record.inflight = (record.inflight ?? 0) + 1
}

function endRequest(record) {
  if (record !== undefined) record.inflight = Math.max(0, (record.inflight ?? 0) - 1)
}

function noteProxyStatus(record, status, error) {
  if (record?.stats === undefined) return
  record.stats.lastStatus = status
  if (error !== undefined) {
    record.stats.errors += 1
    record.stats.lastError = error
  }
}

const LOG_STATUS_ABORTED = 0
const STATUS_BAD_GATEWAY = 502
const STATUS_GATEWAY_TIMEOUT = 504
const UPGRADE_STATUS_DEFAULT = 101
const UPGRADE_STATUS_LINE_MAX = 16
const STATUS_LINE_RE = /^HTTP\/\d+(?:\.\d+)? (\d{3})/

// 首字节通常是完整状态行; 取不到时沿用握手成功的既有假设
function upgradeStatusOf(chunk) {
  const match = STATUS_LINE_RE.exec(chunk.subarray(0, UPGRADE_STATUS_LINE_MAX).toString('latin1'))
  return match === null ? UPGRADE_STATUS_DEFAULT : Number(match[1])
}

// autoSelectFamily 的 AggregateError 自身 message 为空, 逐个取内层错误码
function errorTextOf(error) {
  const message = String(error?.message ?? '')
  if (message !== '') return message
  if (Array.isArray(error?.errors) && error.errors.length > 0) {
    const reasons = error.errors.map((item) => item?.code ?? item?.message ?? String(item))
    return [...new Set(reasons)].join(', ')
  }
  return String(error?.code ?? error)
}

// 对外错误文案: Node 的原始错误串(如 socket hang up)对界面读者没有意义,
// 收敛成可操作的中文说明; 具体 errno 仍留在请求日志里供排障
const REACH_REASON = {
  ECONNREFUSED: '目标端口没有服务在监听',
  ENOTFOUND: '目标主机名解析不到',
  EHOSTUNREACH: '目标主机不可达',
  ENETUNREACH: '目标所在网络不可达',
  ETIMEDOUT: '连接目标超时',
  ECONNRESET: '目标连接被重置',
}
const REACH_REASON_DEFAULT = '连接目标失败'

function reachReasonOf(error, timedOut) {
  if (timedOut) return '连接或响应目标超时'
  const code = String(error?.code ?? '')
  if (REACH_REASON[code] !== undefined) return REACH_REASON[code]
  // 目标半途断开时 Node 只给 'socket hang up', 没有 errno, 归到连接被重置
  if (String(error?.message ?? '').includes('socket hang up')) return REACH_REASON.ECONNRESET
  return REACH_REASON_DEFAULT
}

// 一次转发只落一条日志: 响应头到达即入缓冲(GUI/ai 立即可见), 转发结束补总耗时与字节;
// 失败或客户端提前断开先落状态再收尾。文件输出端在收尾时消费最终条目。
function createLogEmitter(log, record, req, kind) {
  const startedAt = Date.now()
  const base = {
    at: new Date(startedAt).toISOString(),
    tunnel: record?.name,
    targetHost: record?.targetHost ?? TARGET_HOST_LOCAL,
    targetPort: record?.targetPort,
    client: req.socket?.remoteAddress ?? '',
    kind,
    method: req.method,
    path: req.url,
    reqHeaders: pickRequestHeaders(req.headers),
  }
  let handle
  let started = false
  let finished = false
  const start = (status, error, resHeaders) => {
    if (started) return
    started = true
    handle = log?.record({
      ...base,
      status,
      ms: Date.now() - startedAt,
      ...(resHeaders === undefined ? {} : { resHeaders }),
      ...(error === undefined ? {} : { error }),
    })
  }
  const finish = ({ bytes, error } = {}) => {
    if (finished) return
    finished = true
    const entry = handle?.finish({
      durationMs: Date.now() - startedAt,
      ...(bytes === undefined ? {} : { bytes }),
      ...(error === undefined ? {} : { error }),
    })
    if (entry !== undefined) log?.sink?.(entry)
  }
  return { start, finish }
}

function forwardHttp(req, res, { record, url, timeoutMs, proto, log }) {
  touchStats(record)
  beginRequest(record)
  // 响应完成或客户端断开统一收尾
  res.once('close', () => endRequest(record))
  const emitter = createLogEmitter(log, record, req, REQUEST_LOG_KIND_HTTP)
  let responseBytes = 0
  const proxyReq = http.request({
    host: record.targetHost ?? TARGET_HOST_LOCAL,
    port: record.targetPort,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 250,
    method: req.method,
    path: url,
    headers: forwardedHeaders(req, proto),
  })
  proxyReq.on('socket', (socket) => {
    socket.setTimeout(timeoutMs)
    proxyReq.once('response', () => socket.setTimeout(0))
  })
  proxyReq.once('timeout', () => {
    markTimedOut(proxyReq)
    proxyReq.destroy()
  })
  proxyReq.on('response', (proxyRes) => {
    emitter.start(proxyRes.statusCode, undefined, pickResponseHeaders(proxyRes.headers))
    noteProxyStatus(record, proxyRes.statusCode)
    // 仅路径模式改写 Location: 子域名根部署下同源根绝对路径本就正确
    if (record.entry === ENTRY_PATH) rewriteLocation(proxyRes, PATH_PREFIX + record.name)
    const headers = {}
    const connectionTokens = connectionTokensOf(proxyRes.headers.connection)
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      if (!HOP_BY_HOP.has(key) && !connectionTokens.has(key)) headers[key] = value
    }
    res.writeHead(proxyRes.statusCode, headers)
    proxyRes.on('data', (chunk) => { responseBytes += chunk.length })
    proxyRes.pipe(res)
    // 上游响应中断即终止下游: aborted 覆盖请求体阶段中断, error 覆盖响应期套接字错误
    proxyRes.on('aborted', () => res.destroy())
    proxyRes.on('error', () => res.destroy())
  })
  proxyReq.on('error', (error) => {
    // 客户端已断开时 stats 与日志统一停在 0, 不再补记 502
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    const timedOut = socketTimedOut(proxyReq)
    const status = timedOut ? STATUS_GATEWAY_TIMEOUT : STATUS_BAD_GATEWAY
    // 日志留原始错误(排障), 回给浏览器的收敛成中文说明
    const detail = errorTextOf(error)
    const reason = reachReasonOf(error, timedOut)
    emitter.start(status, detail)
    emitter.finish()
    noteProxyStatus(record, status, detail)
    respondProxyError(req, res, record, status, `目标不可达: ${reason}`)
  })
  res.on('finish', () => emitter.finish({ bytes: responseBytes }))
  // 客户端在响应任意阶段断开都回收上游连接(aborted 只覆盖请求体阶段, SSE/GET 不触发)
  res.on('close', () => {
    if (res.writableEnded) return
    emitter.start(LOG_STATUS_ABORTED, '客户端断开')
    emitter.finish({ bytes: responseBytes })
    proxyReq.destroy()
  })
  req.pipe(proxyReq)
}

// node 不带 code 的 timeout 销毁只能靠标记: socket timeout 事件打点
function socketTimedOut(proxyReq) {
  return proxyReq[TIMED_OUT_MARK] === true
}

function markTimedOut(proxyReq) {
  proxyReq[TIMED_OUT_MARK] = true
}

// 升级透传: 重建请求头直写目标 socket(握手头 connection/upgrade/sec-websocket-* 与
// 端到端头保留, Content-Length/Transfer-Encoding/逐跳头丢弃), 之后双向管道;
// 任一侧关闭即双向回收(否则正常关闭会留下目标侧悬挂连接)
function forwardUpgrade(req, socket, head, { record, url, timeoutMs, proto, log }) {
  touchStats(record)
  const emitter = createLogEmitter(log, record, req, REQUEST_LOG_KIND_WS)
  const headerLines = Object.entries(forwardedHeaders(req, proto, { upgrade: true }))
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n')
  const headText = `${req.method} ${url} HTTP/1.1\r\n${headerLines}\r\n\r\n`
  const upstream = net.connect({ host: record.targetHost ?? TARGET_HOST_LOCAL, port: record.targetPort, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 })
  const destroyAll = () => {
    upstream.destroy()
    socket.destroy()
  }
  let established = false
  upstream.setTimeout(timeoutMs, () => {
    emitter.start(STATUS_GATEWAY_TIMEOUT, '目标响应超时')
    emitter.finish()
    destroyAll()
  })
  // 目标首字节(握手响应)到达即解除空闲计时, 建立后的长连接不受连接超时误杀
  upstream.once('data', (chunk) => {
    established = true
    upstream.setTimeout(0)
    const status = upgradeStatusOf(chunk)
    emitter.start(status, undefined)
    noteProxyStatus(record, status)
  })
  upstream.on('error', (error) => {
    const detail = errorTextOf(error)
    emitter.start(STATUS_BAD_GATEWAY, detail)
    emitter.finish()
    noteProxyStatus(record, STATUS_BAD_GATEWAY, detail)
    const reason = reachReasonOf(error, false)
    // 握手前失败回一个明确的 502, 比让客户端只看到连接被重置可诊断
    if (!established && socket.writable) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      upstream.destroy()
      return
    }
    destroyAll()
  })
  upstream.on('close', () => {
    if (!established) emitter.start(STATUS_BAD_GATEWAY, '目标连接关闭')
    emitter.finish()
    destroyAll()
  })
  socket.on('error', destroyAll)
  socket.on('close', () => {
    if (!established) emitter.start(LOG_STATUS_ABORTED, '客户端断开')
    emitter.finish()
    destroyAll()
  })
  upstream.on('connect', () => {
    upstream.write(headText)
    if (head.length > 0) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
}

function storePath(dataDir) {
  return join(dataDir, STORE_FILE)
}

// 损坏文件按空表处理并记事件日志, 不阻塞激活(禁止加载崩溃)
function loadStore(dataDir, warn) {
  let raw
  try {
    raw = readFileSync(storePath(dataDir), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') warn(`隧道表读取失败, 按空表处理: ${error.message}`)
    return []
  }
  try {
    const rows = JSON.parse(raw)
    return Array.isArray(rows) ? rows : []
  } catch {
    warn(`隧道表损坏, 按空表处理: ${storePath(dataDir)}`)
    return []
  }
}

// 临时文件按写入者唯一(pid+随机): 固定 .tmp 名会被同 home 的并发实例抢占,
// 前者 rename 时临时文件已消失(ENOENT), 或把半截内容改名成目标
function storeTempPath(path) {
  return `${path}.${process.pid}.${randomUUID()}${STORE_TMP_SUFFIX}`
}

// 落盘失败不撤销运行期操作，调用方须区分已执行和已持久化。
function saveStore(dataDir, rows, warn) {
  const path = storePath(dataDir)
  try {
    for (let attempt = 1; ; attempt += 1) {
      const tmp = storeTempPath(path)
      try {
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(tmp, JSON.stringify(rows, null, 2))
        renameSync(tmp, path)
        return true
      } catch (error) {
        // 临时文件被外部清理时重建再试; 其它错误直接上抛告警
        if (error?.code !== 'ENOENT' || attempt >= STORE_WRITE_ATTEMPTS) throw error
      } finally {
        rmSync(tmp, { force: true })
      }
    }
  } catch (error) {
    warn(`隧道表写盘失败: ${error.message}`)
    return false
  }
}

// 监听层可用性: 只需要一个原生 http(s).Server 与公开注册面
function listenerUsable(webServer) {
  const server = webServer?.server
  return typeof webServer?.register === 'function'
    && typeof server?.on === 'function'
    && typeof server?.listeners === 'function'
    && typeof server?.removeAllListeners === 'function'
}

// 监听层只装一次: 捕获原监听, 命中隧道先转发, 否则原样委托。
// 卸载不摘监听, 载体置空即纯穿透(与 dsh-auto-trust-all 同款生命周期)。
function installListener(webServer, server) {
  if (server[LISTENER_PROP] !== undefined) return
  const originals = {
    request: server.listeners('request'),
    upgrade: server.listeners('upgrade'),
  }
  server.removeAllListeners('request')
  server.removeAllListeners('upgrade')
  // 分发/转发异常不得冒泡成进程级未捕获异常: 记日志后按未命中处理或回 500
  const dispatch = (kind, req) => {
    try {
      return webServer[DISPATCH_PROP]?.(kind, req)
    } catch (error) {
      readLogger(webServer)?.warn?.(`隧道分发异常, 交回宿主: ${error.message}`)
      return undefined
    }
  }
  server.on('request', (req, res) => {
    const match = dispatch('request', req)
    if (match !== undefined) {
      try {
        forwardHttp(req, res, { ...match, timeoutMs: readTimeout(webServer), proto: protocolOf(webServer), log: readLogger(webServer) })
      } catch (error) {
        readLogger(webServer)?.warn?.(`HTTP 转发失败: ${error.message}`)
        if (!res.headersSent) respondJson(res, 500, { ok: false, error: '隧道转发失败' })
        else res.destroy()
      }
      return
    }
    for (const listener of originals.request) listener.call(server, req, res)
  })
  server.on('upgrade', (req, socket, head) => {
    const match = dispatch('upgrade', req)
    if (match !== undefined) {
      // 按当前代际的 socket 集合登记: 旧代 dispose 只回收自己接入的连接
      const generation = webServer[DISPATCH_PROP]
      trackUpgradedSocket(webServer, socket, generation, match.record)
      forwardUpgrade(req, socket, head, { ...match, timeoutMs: readTimeout(webServer), proto: protocolOf(webServer), log: readLogger(webServer) })
      return
    }
    for (const listener of originals.upgrade) listener.call(server, req, socket, head)
  })
  server[LISTENER_PROP] = originals
}

// 宿主按 upgradedSockets 收尾关闭流程; 拦截来的连接不登记会让 server.close() 挂死
function trackUpgradedSocket(webServer, socket, generation, record) {
  const own = generation?.sockets
  if (own instanceof Set) {
    own.add(socket)
    socket.once('close', () => own.delete(socket))
  }
  // 子域名 upgrade 另记隧道名: close/停用/改名时按名字回收
  if (record?.entry === ENTRY_SUBDOMAIN && generation?.hostSockets instanceof Map) {
    generation.hostSockets.set(socket, record.name)
    socket.once('close', () => generation.hostSockets.delete(socket))
  }
  // path upgrade 同样按隧道名登记, close 时一起回收
  if (record?.entry === ENTRY_PATH && generation?.pathSockets instanceof Map) {
    generation.pathSockets.set(socket, record.name)
    socket.once('close', () => generation.pathSockets.delete(socket))
  }
  // 宿主按自己的 upgradedSockets 收尾, 两条回收链各管各的代际
  if (webServer.upgradedSockets instanceof Set) {
    webServer.upgradedSockets.add(socket)
    socket.once('close', () => webServer.upgradedSockets.delete(socket))
  }
}

function readTimeout(webServer) {
  const value = webServer[TIMEOUT_PROP]?.()
  return Number.isInteger(value) ? value : DEFAULT_CONNECT_TIMEOUT
}

function readLogger(webServer) {
  return webServer[LOG_PROP]
}

function protocolOf(webServer) {
  return webServer.protocol === 'https:' ? 'https' : 'http'
}

export function apply(ctx, config) {
  const webServer = ctx.webServer
  const dataDir = config.dataDir
  const eventLog = createEventLog({ dataDir })
  if (!listenerUsable(webServer)) {
    eventLog.warn('宿主监听面形状不匹配(webServer.server/register), 插件停用')
    return () => {}
  }
  const server = webServer.server

  const bus = setupCommonTools(ctx)
  const changes = createChangeNotifier(() => bus.publish())
  ctx.effect(() => () => changes.dispose(), '通知变更合并')

  // 可变绑定: 偏好改动经 legacy watch / 0.1.7+ volatile-update 回写
  let connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT
  let requestLogLimit = DEFAULT_REQUEST_LOG_LIMIT
  let requestLogFile = false
  let idleStopMinutes = DEFAULT_IDLE_STOP_MINUTES
  let statusBarPosition = DEFAULT_STATUSBAR_POSITION
  const requestLog = createRequestLog(() => requestLogLimit)
  const logSinks = createRequestLogSinks({
    dataDir,
    readFile: () => requestLogFile,
    warn: (line) => eventLog.warn(line),
  })
  // 监听层经该载体记录并输出: 旧代 wrapper 调用期读取, 重载后跟当前代
  const logger = {
    record: (entry) => requestLog.record(entry),
    sink: (entry) => logSinks.emit(entry),
    warn: (line) => eventLog.warn(line),
  }

  const settingsRef = { current: null }
  const unwrapRef = (value) => (typeof value?.get === 'function' ? value.get() : value)
  const readPref = (key) => {
    const fromSettings = settingsRef.current?.get(SETTINGS_NS)?.[key]
    return fromSettings !== undefined ? fromSettings : unwrapRef(config?.[key])
  }
  const aiToolsNow = () => readPref('aiTools') !== false

  let disposeTools = null
  const syncToolsRegistration = () => {
    if (aiToolsNow() && disposeTools === null) {
      ctx.inject(['tools'], (tctx) => {
        if (!aiToolsNow()) return
        // 依赖服务换代或上一子 fiber 仍在时,先撤销当前注册再挂到本次 tctx 的工具服务
        disposeTools?.()
        const disposers = tools.map((tool) => tctx.tools.register(tool))
        let disposed = false
        const dispose = () => {
          if (disposed) return
          disposed = true
          if (disposeTools === dispose) disposeTools = null
          for (const release of disposers) release()
        }
        disposeTools = dispose
        return dispose
      })
    } else if (!aiToolsNow() && disposeTools !== null) {
      disposeTools()
    }
  }

  const applyPreferences = () => {
    const timeout = Number(readPref('connectTimeoutMs'))
    if (Number.isInteger(timeout) && timeout >= TIMEOUT_MIN_MS && timeout <= TIMEOUT_MAX_MS) connectTimeoutMs = timeout
    const logLimit = Number(readPref('requestLogLimit'))
    if (Number.isInteger(logLimit) && logLimit >= REQUEST_LOG_LIMIT_MIN && logLimit <= REQUEST_LOG_LIMIT_MAX && logLimit !== requestLogLimit) {
      requestLogLimit = logLimit
      requestLog.trim()
    }
    requestLogFile = readPref('requestLogFile') === true
    // 阈值非法(配置被改坏/旧形态)回退默认而不是 0: 关闭必须是显式选择
    const idleMinutes = readPref('idleStopMinutes')
    idleStopMinutes = typeof idleMinutes === 'number' && Number.isInteger(idleMinutes)
      && idleMinutes >= IDLE_STOP_MIN && idleMinutes <= IDLE_STOP_MAX
      ? idleMinutes
      : DEFAULT_IDLE_STOP_MINUTES
    // 停靠位非法(旧形态/配置被改坏)回退底栏: 与 client 半区的默认一致
    statusBarPosition = STATUSBAR_POSITIONS.includes(readPref('statusBarPosition')) ? readPref('statusBarPosition') : DEFAULT_STATUSBAR_POSITION
    syncToolsRegistration()
  }

  // rows = 磁盘真值(含激活失败的行); tunnels = 本次活动表(分发只读它)
  const rows = new Map()
  const tunnels = new Map()
  const healthCache = new Map()
  const healthInFlight = new Map()
  const healthEpoch = new Map()
  const emptyStats = () => ({ requests: 0, errors: 0, lastAccessAt: null, lastStatus: null, lastError: null })
  const statsOf = (row) => (row.stats ??= emptyStats())
  // 已建立 upgrade 的隧道名台账: close/停用/改名都按名字回收
  const hostSockets = new Map()
  // path 与 subdomain 分表: 两张表的 socket 都只在对应隧道结束生命周期时回收
  const pathSockets = new Map()

  function registerRoutes(record) {
    return webServer.register({
      kind: 'prefix',
      path: PATH_PREFIX + record.name,
      handler: (req, res) => forwardHttp(req, res, {
        record,
        url: targetPathOf(req.url, PATH_PREFIX + record.name),
        timeoutMs: connectTimeoutMs,
        proto: protocolOf(webServer),
        log: logger,
      }),
    })
  }

  // 激活单行: 失败不影响既有隧道, 由调用方决定保留还是回滚行
  function activate(row) {
    if (row.enabled === false) return
    statsOf(row)
    // 激活即计时起点; 每次启动/重新启用都给满一个空闲窗口, 不因重启永久暴露。
    // 不动 inflight: 重新激活时仍在途的旧请求由它自己的 close 收尾, 清零会把账算到新请求上
    row.lastAccessAt = new Date().toISOString()
    if (row.entry === ENTRY_PATH) row.disposeRoutes = registerRoutes(row)
    tunnels.set(row.name, row)
  }

  // 隧道被摘除/关闭时,既有 path/subdomain upgrade 也必须一起回收
  function closeTunnelSockets(name) {
    for (const sockets of [hostSockets, pathSockets]) {
      for (const [socket, tunnelName] of [...sockets]) {
        if (tunnelName !== name) continue
        sockets.delete(socket)
        socket.destroy()
      }
    }
  }

  function deactivate(name) {
    const row = tunnels.get(name)
    if (row !== undefined) {
      row.disposeRoutes?.()
      delete row.disposeRoutes
      tunnels.delete(name)
    }
    closeTunnelSockets(name)
  }

  let persistenceWarning
  const persist = () => {
    const saved = saveStore(dataDir, [...rows.values()].map(({ address, createdAt, enabled, entry, fullDomain, name, targetHost, targetPort, autoStoppedAt }) => ({
      createdAt,
      enabled: enabled !== false,
      entry,
      ...(fullDomain === true ? { fullDomain: true } : {}),
      ...(fullDomain === true ? { address: address ?? name } : {}),
      name,
      targetHost: targetHost ?? TARGET_HOST_LOCAL,
      targetPort,
      ...(autoStoppedAt === undefined ? {} : { autoStoppedAt }),
    })), eventLog.warn)
    persistenceWarning = saved ? undefined : STORE_WARNING
  }
  const storeStatus = () => persistenceWarning ? { persistenceWarning } : {}

  // 空闲自动停用: 软停用(行与端口保留), 落盘并广播原因供 GUI 区分手动停用
  function autoStop(row) {
    const limit = idleStopMinutes
    row.enabled = false
    row.autoStoppedAt = new Date().toISOString()
    deactivate(row.name)
    persist()
    changes.refresh()
    eventLog.warn(`隧道 ${row.name} 空闲超过 ${limit} 分钟, 已自动停用`)
  }

  function invalidateHealth(name) {
    healthEpoch.set(name, (healthEpoch.get(name) ?? 0) + 1)
    healthCache.delete(name)
    healthInFlight.delete(name)
  }

  async function probeRowHealth(row) {
    if (row.enabled === false || row.error !== undefined || !tunnels.has(row.name)) return undefined
    const cached = healthCache.get(row.name)
    if (cached !== undefined && Date.now() - cached.at < HEALTH_CACHE_TTL_MS) return cached.value
    const pending = healthInFlight.get(row.name)
    if (pending !== undefined) return pending
    const port = row.targetPort
    const host = row.targetHost ?? TARGET_HOST_LOCAL
    const epoch = healthEpoch.get(row.name) ?? 0
    const task = probeTcpPort(port, { host })
      .then((value) => {
        const current = rows.get(row.name)
        if (current?.targetPort === port && (current?.targetHost ?? TARGET_HOST_LOCAL) === host && (healthEpoch.get(row.name) ?? 0) === epoch) {
          healthCache.set(row.name, { at: Date.now(), value })
        }
        return value
      })
      .finally(() => healthInFlight.delete(row.name))
    healthInFlight.set(row.name, task)
    return task
  }

  function rowView(row, health) {
    return {
      name: row.name,
      entry: row.entry,
      fullDomain: row.fullDomain === true,
      ...(row.fullDomain === true ? { address: row.address ?? row.name } : {}),
      access: row.entry === ENTRY_SUBDOMAIN
        ? (row.fullDomain === true ? (row.address ?? row.name) : `${row.name}.*`)
        : PATH_PREFIX + row.name,
      targetHost: row.targetHost ?? TARGET_HOST_LOCAL,
      targetPort: row.targetPort,
      target: targetTextOf(row.targetHost ?? TARGET_HOST_LOCAL, row.targetPort),
      enabled: row.enabled !== false,
      active: tunnels.has(row.name),
      status: statusOf(row, health),
      createdAt: row.createdAt ?? null,
      lastAccessAt: row.lastAccessAt ?? null,
      stats: statsOf(row),
      ...(row.error === undefined ? {} : { error: row.error }),
      ...(row.autoStoppedAt === undefined ? {} : { autoStoppedAt: row.autoStoppedAt }),
      ...(health === undefined ? {} : { health }),
    }
  }

  const api = {
    open(args) {
      if (!validatePort(args.targetPort)) {
        return { ok: false, error: '参数不合法: targetPort 须为 1..65535 整数' }
      }
      const entry = args.entry ?? ENTRY_PATH
      if (!VALID_ENTRIES.has(entry)) {
        return { ok: false, error: `entry 不合法: 须为 ${ENTRY_PATH} 或 ${ENTRY_SUBDOMAIN}` }
      }
      if (args.fullDomain !== undefined && typeof args.fullDomain !== 'boolean') {
        return { ok: false, error: 'fullDomain 须为布尔' }
      }
      const fullDomain = entry === ENTRY_SUBDOMAIN && args.fullDomain === true
      const requestedName = typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : undefined
      if (fullDomain && requestedName === undefined) {
        return { ok: false, error: '参数不合法: 启用完整域名时 name 须填完整域名' }
      }
      const fullAddress = fullDomain && requestedName !== undefined ? parseFullDomainAddress(requestedName) : undefined
      if (fullDomain && fullAddress === undefined) {
        return { ok: false, error: '参数不合法: name 须为完整域名或 http(s):// 完整地址(仅匹配其中的 Host)' }
      }
      if (!fullDomain && requestedName !== undefined && !validateName(requestedName)) {
        return { ok: false, error: '参数不合法: name 须为小写字母/数字/连字符(≤32 位, 且至少含一个字母)' }
      }
      const targetHost = normalizeTargetHost(args.targetHost)
      if (targetHost === undefined) {
        return { ok: false, error: '参数不合法: targetHost 须为 IP 字面量或主机名(省略即本机)' }
      }
      const loop = selfProxyReason(webServer, targetHost, args.targetPort)
      if (loop !== undefined) return { ok: false, error: loop }
      const name = fullDomain ? fullAddress.hostname : (requestedName ?? uniqueTunnelName(rows, AUTO_NAME_PREFIX, args.targetPort))
      // 仅子域名入口按 Host 分流, 名等于当前管理地址首标签即接管该地址; 路径入口只在 /p/<名> 下, 无此冲突
      if (entry === ENTRY_SUBDOMAIN && entryHostConflict(args.entryHost, name, fullDomain)) {
        return { ok: false, error: entryConflictReason(name, args.entryHost, fullDomain) }
      }
      const existing = rows.get(name)
      // 活动行才占用名字; 未激活行允许原地重激活(占位释放后同名 open 不得被死条目永久拒绝)
      if (existing !== undefined && tunnels.has(name)) {
        return { ok: false, error: `隧道名已占用: ${name}` }
      }
      const row = existing ?? {
        name,
        targetHost,
        targetPort: args.targetPort,
        entry,
        fullDomain,
        address: fullDomain ? fullAddress.address : undefined,
        enabled: true,
        createdAt: new Date().toISOString(),
      }
      const previous = existing === undefined ? undefined : { targetHost: existing.targetHost, targetPort: existing.targetPort, entry: existing.entry, fullDomain: existing.fullDomain === true, address: existing.address, enabled: existing.enabled }
      if (existing !== undefined) {
        existing.targetHost = targetHost
        existing.targetPort = args.targetPort
        existing.entry = entry
        existing.fullDomain = fullDomain
        existing.address = fullDomain ? fullAddress.address : undefined
        existing.enabled = true
      }
      try {
        activate(row)
      } catch (error) {
        if (existing !== undefined && previous !== undefined) {
          existing.targetHost = previous.targetHost
          existing.targetPort = previous.targetPort
          existing.entry = previous.entry
          existing.fullDomain = previous.fullDomain
          existing.address = previous.address
          existing.enabled = previous.enabled
          existing.error = String(error.message)
        }
        return { ok: false, error: `路由注册失败: ${error.message}` }
      }
      delete row.error
      delete row.autoStoppedAt
      invalidateHealth(row.name)
      rows.set(row.name, row)
      persist()
      changes.refresh()
      const origin = localOriginOf(webServer)
      const lanOrigin = lanOriginOf(webServer)
      const outcome = {
        ok: true,
        name: row.name,
        entry,
        fullDomain: row.fullDomain === true,
        ...(row.fullDomain === true ? { address: row.address ?? row.name } : {}),
        port: webServer.port,
        enabled: true,
        url: accessUrlFor(row, origin, webServer.port),
        idleStopMinutes,
        ...storeStatus(),
      }
      if (entry === ENTRY_SUBDOMAIN) {
        outcome.host = row.fullDomain === true ? row.name : `${row.name}.localhost`
      } else {
        outcome.path = PATH_PREFIX + row.name
        if (lanOrigin !== undefined) outcome.lanUrl = lanOrigin + PATH_PREFIX + row.name + '/'
      }
      return outcome
    },
    async list(args = {}) {
      // 状态查询先补激活失败的行, 避免占位释放后仍把可用的隧道报成不可用
      retryInactiveRows()
      const list = [...rows.values()]
      const healths = args.probe === true ? await Promise.all(list.map((row) => probeRowHealth(row))) : []
      return { ok: true, tunnels: list.map((row, index) => rowView(row, healths[index])), ...storeStatus() }
    },
    logs(args = {}) {
      const requested = args?.status
      if (requested !== undefined && requested !== null && !isRequestLogStatusFilter(requested)) {
        throw new Error(`status 须为 ${REQUEST_LOG_STATUS_FILTERS.join('/')}`)
      }
      const name = typeof args?.name === 'string' && args.name.trim() !== '' ? args.name.trim() : undefined
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(REQUEST_LOG_QUERY_MAX, args.limit) : undefined
      const status = requested ?? undefined
      const minMs = Number.isInteger(args?.minMs) && args.minMs > 0 ? args.minMs : undefined
      const sinceMinutes = Number.isFinite(args?.sinceMinutes) && args.sinceMinutes > 0 ? args.sinceMinutes : undefined
      const sinceMs = sinceMinutes === undefined ? undefined : sinceMinutes * 60 * 1000
      const detail = args?.detail === true
      // 摘要基于过滤后的全部命中(不受单次返回上限截断), 明细再按 limit 分页
      const filtered = requestLog.list({ name, status, minMs, sinceMs })
      const items = requestLog.list({ name, status, minMs, sinceMs, limit, detail })
      return { ok: true, limit: requestLogLimit, total: filtered.length, returned: items.length, items, summary: summarize(filtered) }
    },
    logDetail(args = {}) {
      const id = Number(args?.id)
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'id 须为正整数' }
      const item = requestLog.get(id, { detail: true })
      return item === undefined ? { ok: false, error: '日志不存在' } : { ok: true, item }
    },
    clearLogs() {
      return { ok: true, cleared: requestLog.clear() }
    },
    async update(args) {
      const currentName = args?.name
      const patch = args?.patch
      if (typeof currentName !== 'string' || patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        return { ok: false, error: '参数不合法: name 与 patch 必填' }
      }
      const allowed = new Set(['name', 'targetHost', 'targetPort', 'entry', 'fullDomain', 'enabled'])
      for (const key of Object.keys(patch)) {
        if (!allowed.has(key)) return { ok: false, error: `不支持修改字段: ${key}` }
      }
      if (Object.keys(patch).length === 0) return { ok: false, error: 'patch 不能为空' }
      const row = rows.get(currentName)
      if (row === undefined) return { ok: false, error: `隧道不存在: ${currentName}` }
      const next = {
        name: currentName,
        targetHost: row.targetHost ?? TARGET_HOST_LOCAL,
        targetPort: row.targetPort,
        entry: row.entry,
        fullDomain: row.fullDomain === true,
        address: row.fullDomain === true ? (row.address ?? row.name) : '',
        enabled: row.enabled !== false,
      }
      if (patch.targetHost !== undefined) {
        const targetHost = normalizeTargetHost(patch.targetHost)
        if (targetHost === undefined) return { ok: false, error: 'targetHost 须为 IP 字面量或主机名(留空即本机)' }
        next.targetHost = targetHost
      }
      if (patch.targetPort !== undefined) {
        if (!validatePort(patch.targetPort)) return { ok: false, error: 'targetPort 须为 1..65535 整数' }
        next.targetPort = patch.targetPort
      }
      const loop = selfProxyReason(webServer, next.targetHost, next.targetPort)
      if (loop !== undefined) return { ok: false, error: loop }
      if (patch.entry !== undefined) {
        if (!VALID_ENTRIES.has(patch.entry)) return { ok: false, error: `entry 不合法: 须为 ${ENTRY_PATH} 或 ${ENTRY_SUBDOMAIN}` }
        next.entry = patch.entry
      }
      if (patch.fullDomain !== undefined) {
        if (typeof patch.fullDomain !== 'boolean') return { ok: false, error: 'fullDomain 须为布尔' }
        next.fullDomain = patch.fullDomain
      }
      if (next.entry !== ENTRY_SUBDOMAIN) next.fullDomain = false
      if (!next.fullDomain) next.address = ''
      else if (next.address === '') next.address = next.name
      const requestedName = patch.name === undefined
        ? undefined
        : (typeof patch.name === 'string' ? patch.name.trim() : '')
      if (requestedName !== undefined) {
        if (next.fullDomain) {
          const parsed = parseFullDomainAddress(requestedName)
          if (parsed === undefined) {
            return { ok: false, error: 'name 须为完整域名或 http(s):// 完整地址(仅匹配其中的 Host)' }
          }
          next.name = parsed.hostname
          next.address = parsed.address
        } else {
          next.name = requestedName
        }
      } else if (next.fullDomain) {
        const parsed = parseFullDomainAddress(next.address)
        if (parsed === undefined) {
          return { ok: false, error: 'name 须为完整域名或 http(s):// 完整地址(仅匹配其中的 Host)' }
        }
        next.name = parsed.hostname
        next.address = parsed.address
      }
      if (!next.fullDomain && !validateName(next.name)) {
        return { ok: false, error: 'name 须为小写字母/数字/连字符(≤32 位, 且至少含一个字母)' }
      }
      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') return { ok: false, error: 'enabled 须为布尔' }
        next.enabled = patch.enabled
      }
      if (next.name !== currentName && rows.has(next.name)) return { ok: false, error: `隧道名已占用: ${next.name}` }
      if (next.entry === ENTRY_SUBDOMAIN && entryHostConflict(args.entryHost, next.name, next.fullDomain)) {
        return { ok: false, error: entryConflictReason(next.name, args.entryHost, next.fullDomain) }
      }
      const previous = {
        name: currentName,
        targetHost: row.targetHost ?? TARGET_HOST_LOCAL,
        targetPort: row.targetPort,
        entry: row.entry,
        fullDomain: row.fullDomain === true,
        address: row.fullDomain === true ? (row.address ?? row.name) : '',
        enabled: row.enabled !== false,
      }
      const routeChanged = previous.name !== next.name || previous.targetHost !== next.targetHost || previous.targetPort !== next.targetPort || previous.entry !== next.entry || previous.fullDomain !== next.fullDomain
      const wasActive = tunnels.has(currentName)
      if ((routeChanged || !next.enabled) && wasActive) deactivate(currentName)
      const rollback = () => {
        row.targetHost = previous.targetHost
        row.targetPort = previous.targetPort
        row.entry = previous.entry
        row.fullDomain = previous.fullDomain
        row.address = previous.address
        row.enabled = previous.enabled
        if (next.name !== previous.name) {
          rows.delete(next.name)
          row.name = previous.name
          rows.set(previous.name, row)
        }
      }
      row.name = next.name
      row.targetHost = next.targetHost
      row.targetPort = next.targetPort
      row.entry = next.entry
      row.fullDomain = next.fullDomain
      row.address = next.fullDomain ? next.address : undefined
      row.enabled = next.enabled
      if (next.name !== currentName) {
        rows.delete(currentName)
        rows.set(next.name, row)
      }
      if (next.enabled && (!wasActive || routeChanged)) {
        try {
          activate(row)
        } catch (error) {
          rollback()
          if (previous.enabled) {
            try { activate(row) } catch { row.error = String(error.message) }
          }
          persist()
          changes.refresh()
          return { ok: false, error: `路由注册失败: ${error.message}` }
        }
      }
      if (next.enabled) delete row.error
      // 人工改动即视为在用: 重置空闲计时并清除自动停用原因
      row.lastAccessAt = new Date().toISOString()
      delete row.autoStoppedAt
      invalidateHealth(currentName)
      if (next.name !== currentName) invalidateHealth(next.name)
      persist()
      changes.refresh()
      return { ok: true, ...rowView(row), ...storeStatus() }
    },
    async listPorts(args = {}) {
      const result = await scanListeningPorts({
        refresh: args.refresh === true,
        excludePorts: [Number(webServer.port)],
      })
      if (result.supported !== true) return result
      const items = result.items
        .filter((item) => (args.all === true ? item.system !== true : item.dev === true))
        .map((item) => ({
          ...item,
          tunnelNames: [...rows.values()]
            .filter((row) => row.enabled !== false && row.targetPort === item.port && (row.targetHost ?? TARGET_HOST_LOCAL) === TARGET_HOST_LOCAL)
            .map((row) => row.name),
        }))
      return { ...result, items }
    },
    // 面板的端口探活按主机走: 远端目标不能用本机端口表判定
    async probePort(port, host) {
      if (!validatePort(port)) return { ok: false, error: 'port 须为 1..65535 整数' }
      const targetHost = normalizeTargetHost(host)
      if (targetHost === undefined) return { ok: false, error: 'host 须为 IP 字面量或主机名(省略即本机)' }
      const health = await probeTcpPort(port, { host: targetHost })
      return { ok: true, listening: health.state === 'online', health }
    },
    close(args) {
      const row = rows.get(args.name)
      if (row === undefined) return { ok: true, removed: false, ...storeStatus() }
      deactivate(args.name)
      rows.delete(args.name)
      invalidateHealth(args.name)
      persist()
      changes.refresh()
      return { ok: true, removed: true, ...storeStatus() }
    },
    // 停止全部 = 批量停用: 摘运行期路由与 upgrade 连接, 行连同目标端口保留在盘上(enabled:false)
    stopAll() {
      let stopped = 0
      for (const row of rows.values()) {
        if (tunnels.has(row.name)) deactivate(row.name)
        if (row.enabled === false) continue
        row.enabled = false
        stopped += 1
        invalidateHealth(row.name)
      }
      if (stopped > 0) {
        persist()
        changes.refresh()
      }
      return { ok: true, stopped, total: rows.size, ...storeStatus() }
    },
    disposeAll() {
      for (const name of [...tunnels.keys()]) deactivate(name)
    },
  }

  // 分发载体先行: 之后安装的包装器全部经它分发, 插件重载时整体切到新代
  const matchHost = (req) => {
    const hostname = hostnameOf(req.headers.host)
    if (hostname === undefined) return undefined
    const exact = tunnels.get(hostname)
    if (exact !== undefined && exact.entry === ENTRY_SUBDOMAIN && exact.fullDomain === true) return { record: exact, url: req.url }
    const label = firstLabelOf(req.headers.host)
    if (label === undefined) return undefined
    const record = tunnels.get(label)
    if (record === undefined || record.entry !== ENTRY_SUBDOMAIN) return undefined
    return { record, url: req.url }
  }
  const matchPathUpgrade = (req) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (!url.pathname.startsWith(PATH_PREFIX)) return undefined
    const name = url.pathname.slice(PATH_PREFIX.length).split('/')[0]
    const record = tunnels.get(name)
    if (record === undefined || record.entry !== ENTRY_PATH) return undefined
    return { record, url: targetPathOf(req.url, PATH_PREFIX + name) }
  }
  // 代际令牌: 重载时新代先装载、旧代后回收, dispose 只清自己的载体
  const dispatch = (kind, req) => (kind === 'upgrade' ? (matchHost(req) ?? matchPathUpgrade(req)) : matchHost(req))
  dispatch.sockets = new Set()
  dispatch.hostSockets = hostSockets
  dispatch.pathSockets = pathSockets

  // 激活失败的行(路由注册冲突等)在占位释放后重试: 每次列表都按当前隧道表补一遍
  const retryInactiveRows = () => {
    for (const row of rows.values()) {
      if (row.enabled === false || tunnels.has(row.name)) continue
      delete row.error
      try {
        activate(row)
        changes.refresh()
      } catch (error) {
        row.error = String(error.message)
      }
    }
  }
  const timeoutOf = () => connectTimeoutMs
  webServer[DISPATCH_PROP] = dispatch
  webServer[TIMEOUT_PROP] = timeoutOf
  webServer[LOG_PROP] = logger
  installListener(webServer, server)

  // 激活恢复: 先入行表再激活, 激活失败的行留在磁盘待下次重试(不得被后续 persist 抹掉)
  for (const raw of loadStore(dataDir, eventLog.warn)) {
    if (raw?.entry !== undefined && !VALID_ENTRIES.has(raw.entry)) {
      eventLog.warn(`隧道 ${raw.name} 的 entry 非法, 已跳过: ${String(raw.entry)}`)
      continue
    }
    const entry = raw?.entry ?? ENTRY_PATH
    const fullDomain = entry === ENTRY_SUBDOMAIN && raw?.fullDomain === true
    let name = raw?.name
    let address
    if (fullDomain) {
      const source = typeof raw?.address === 'string' && raw.address.trim() !== '' ? raw.address : raw?.name
      const parsed = parseFullDomainAddress(source)
      if (parsed === undefined || !validatePort(raw?.targetPort)) {
        eventLog.warn(`隧道表存在非法行, 已跳过: ${JSON.stringify(raw)}`)
        continue
      }
      name = parsed.hostname
      address = parsed.address
    } else if (!validatePort(raw?.targetPort) || !validateName(raw?.name)) {
      eventLog.warn(`隧道表存在非法行, 已跳过: ${JSON.stringify(raw)}`)
      continue
    }
    if (rows.has(name)) {
      eventLog.warn(`隧道表存在重复名 ${name}, 仅保留首行`)
      continue
    }
    // 旧盘没有 targetHost, 缺省即本机
    const targetHost = normalizeTargetHost(raw.targetHost)
    if (targetHost === undefined) {
      eventLog.warn(`隧道 ${raw.name} 的 targetHost 非法, 已跳过: ${String(raw.targetHost)}`)
      continue
    }
    if (selfProxyReason(webServer, targetHost, raw.targetPort) !== undefined) {
      eventLog.warn(`隧道 ${raw.name} 的目标为宿主监听端口 ${webServer.port}(自代理环), 已跳过`)
      continue
    }
    const row = {
      name,
      targetHost,
      targetPort: raw.targetPort,
      entry,
      fullDomain,
      ...(fullDomain ? { address } : {}),
      enabled: raw.enabled !== false,
      createdAt: raw.createdAt ?? null,
      ...(typeof raw.autoStoppedAt === 'string' ? { autoStoppedAt: raw.autoStoppedAt } : {}),
    }
    rows.set(row.name, row)
    if (row.enabled === false) continue
    try {
      activate(row)
    } catch (error) {
      row.error = String(error.message)
      eventLog.warn(`隧道 ${row.name} 激活失败, 保留待下次激活重试: ${row.error}`)
    }
  }

  // 加载完成后启动: 恢复行已在 activate 拿到新的计时起点, 不会因旧盘直接误停
  const idleStop = createIdleStop({
    readMinutes: () => idleStopMinutes,
    readRows: () => [...tunnels.values()],
    onIdle: autoStop,
  })
  ctx.effect(() => () => idleStop.dispose(), '空闲自动停用')

  // 端口工具的单次返回上限: 与 GUI 的 50 条口径一致
  const runPorts = async (args) => {
    const limit = Number.isInteger(args?.limit) ? Math.min(TOOL_PORTS_LIMIT_MAX, Math.max(1, args.limit)) : TOOL_PORTS_LIMIT_DEFAULT
    const result = await api.listPorts(args ?? {})
    if (result.supported !== true) return { ...result, items: [], truncated: false }
    return { ...result, items: result.items.slice(0, limit), truncated: result.items.length > limit }
  }
  // 统一入口: 顶层固定 action/name/port/limit/query/options 六个参数;
  // 查询条件按 URL 查询串表达(logs), 动作开关收进 options
  const toolRunners = {
    open: ({ name, port, options }) => api.open({
      name,
      targetHost: options.host,
      targetPort: port,
      entry: options.entry,
      fullDomain: options.fullDomain,
    }),
    list: ({ options }) => api.list({ probe: options.refresh === true }),
    ports: ({ limit, options }) => runPorts({ all: options.refresh === true, refresh: options.refresh === true, limit }),
    probe: ({ port, options }) => api.probePort(port, options.host),
    close: ({ name }) => api.close({ name }),
    logs: ({ name, limit, query }) => api.logs({ name, limit, ...parseToolQuery(query) }),
  }
  const tools = [
    defineTool({
      name: TOOL_NAME,
      description: [
        '穿透隧道管理入口, 按 action 分发: open/list/ports/probe/update/close/logs。',
        '参数固定为 action/name/port/limit/query/options; 查询条件用 URL 查询串放 query, 动作开关放 options, 用不到就省略。',
        'open: 反向代理 port，默认本机，options.host 指定目标主机。省略 name 自动命名。options.entry=path（默认）转发 /p/<name>/ 并去前缀，应用需支持子路径；subdomain 在 <name>.<域名> 转发全路径，options.fullDomain=true 时 name 填完整域名或 http(s):// 完整地址并按其中的 Host 完整匹配（name 必填），快捷打开按填写值原样使用。均支持 WebSocket。返回 url 与可用时的 lanUrl（仅 path）。同名未激活项会按本次参数重设目标和入口。',
        'update: name 必填，options.patch 可改 targetHost/targetPort/entry/fullDomain/enabled/name；只传 enabled:true 可保留原目标和入口并重新启用。改目标或入口会重挂路由并断开现有 WebSocket。',
        IDLE_HELP + '如返回 persistenceWarning，需告知用户重启风险。',
        'probe: 对目标做一次 TCP 探活, port 必填, options.host 指定主机(省略即本机), 返回 listening 与 health。',
        'list: 列出隧道(名称/入口/地址/目标主机与端口/启用状态/最近访问/运行期统计)。options.refresh=true 对活动隧道做一次 TCP 探活。enabled=false 且带 autoStoppedAt 表示因空闲被自动停用。',
        'ports: 列出本机监听端口, 用于挑选 port。limit 限制返回条数; options.refresh=true 绕过发现缓存并含非候选监听。',
        'close: 关闭隧道并删除持久化条目; 幂等, 不存在的名同样返回成功。',
        'logs: 查请求日志(内存环形, 默认保留最近 500 条, 0 关闭)。返回 summary(按隧道聚合、状态分布、高频错误、总耗时)与 items(新到旧); query 支持 status=all/errors/server/client/aborted、minMs=总耗时下限、sinceMinutes=时间窗、detail=1 带请求/响应头, 例如 status=errors&minMs=200&detail=1; limit 限制返回条数。只在排障需要时读, 不要把全量日志倒进上下文。',
      ].join('\n'),
      parameters: {
        action: { type: 'string', required: true, enum: TOOL_ACTIONS, description: '操作: open/list/ports/probe/update/close/logs' },
        name: { type: 'string', description: '隧道名: 小写字母/数字/连字符, ≤32 位, 至少含一个字母; 子域名完整域名模式 open 可填完整域名或 http(s):// 完整地址, update/close 用已存储的 Host 名; open 可省略(自动命名, 完整域名模式必填), close 必填' },
        port: { type: 'number', description: 'open/probe 必填: 目标端口 1..65535(默认连本机, 配 options.host 则连该主机)' },
        limit: { type: 'number', description: `ports/logs: 返回条数上限(ports 默认 ${TOOL_PORTS_LIMIT_DEFAULT}, logs 默认取全部容量)` },
        query: { type: 'string', description: 'logs: URL 查询串过滤, 支持 status/minMs/sinceMinutes/detail, 如 status=errors&minMs=200&detail=1' },
        options: {
          type: 'object',
          additionalProperties: true,
          description: '动作开关, 全部可选',
          properties: {
            host: { type: 'string', description: 'open/probe: 目标主机, IPv4/IPv6 或主机名; 省略即本机' },
            patch: {
              type: 'object',
              additionalProperties: true,
              description: 'update: 只填要更改的 targetHost、targetPort、entry、fullDomain、enabled 或 name',
            },
            entry: { type: 'string', description: 'open: path(默认)或 subdomain' },
            fullDomain: { type: 'boolean', description: 'open: 子域名模式启用完整域名, name 可填完整域名或 http(s):// 完整地址, 只完整匹配其中的 Host' },
            refresh: { type: 'boolean', description: 'list/ports: 实时刷新(list 探活, ports 全量重扫)' },
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: renderJson,
      },
      async execute({ action, name, port, limit, query, options } = {}) {
        const picked = options ?? {}
        // update 与 open 共用同一张字段白名单, patch 原样交给宿主半区校验
        if (action === 'update') return api.update({ name, patch: picked.patch ?? {}, entryHost: undefined })
        return toolRunners[action]({ name, port, limit, query, options: picked })
      },
    }),
  ]

  applyPreferences()

  ctx.inject(['settings'], (sctx) => {
    const svc = sctx.settings
    if (typeof svc?.register !== 'function') return
    settingsRef.current = svc
    const scope = svc.register(SETTINGS_NS, SETTINGS_SCHEMA, { base: config })
    // 激活期即同步一次: 宿主 register 已合并持久化值, watch 仅在后续改动时触发
    applyPreferences()
    if (typeof scope?.watch === 'function') scope.watch(applyPreferences)
  })
  ctx.on('loader/volatile-update', applyPreferences)

  const UI_PREF_KEYS = ['aiTools', 'requestLogLimit', 'requestLogFile', 'idleStopMinutes', 'statusBarPosition']
  const uiValidators = {
    aiTools: (value) => {
      if (typeof value !== 'boolean') throw new Error('aiTools 须为布尔')
      return value
    },
    requestLogLimit: (value) => {
      if (!Number.isInteger(value) || value < REQUEST_LOG_LIMIT_MIN || value > REQUEST_LOG_LIMIT_MAX) {
        throw new Error(`requestLogLimit 须为 ${REQUEST_LOG_LIMIT_MIN}..${REQUEST_LOG_LIMIT_MAX} 整数`)
      }
      return value
    },
    requestLogFile: (value) => {
      if (typeof value !== 'boolean') throw new Error('requestLogFile 须为布尔')
      return value
    },
    idleStopMinutes: (value) => {
      if (!Number.isInteger(value) || value < IDLE_STOP_MIN || value > IDLE_STOP_MAX) {
        throw new Error(`idleStopMinutes 须为 ${IDLE_STOP_MIN}..${IDLE_STOP_MAX} 整数`)
      }
      return value
    },
    statusBarPosition: (value) => {
      if (!STATUSBAR_POSITIONS.includes(value)) {
        throw new Error(`statusBarPosition 须为 ${STATUSBAR_POSITIONS.join('/')}`)
      }
      return value
    },
  }
  const readUi = () => ({ aiTools: aiToolsNow(), requestLogLimit, requestLogFile, idleStopMinutes, statusBarPosition })
  const persistPatch = async (patch) => {
    const svc = settingsRef.current
    if (svc) {
      // 落盘失败必须回给调用方(400), 不得成为未捕获 rejection 终止进程
      await svc.update(SETTINGS_NS, patch)
      return true
    }
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) return false
    await editor.edit(entry, (current) => ({ ...current, ...patch }))
    return true
  }
  const updateUi = async (body) => {
    const patch = {}
    for (const key of UI_PREF_KEYS) {
      if (body?.[key] === undefined) continue
      patch[key] = uiValidators[key](body[key])
    }
    if (Object.keys(patch).length === 0) throw new Error('aiTools/requestLogFile 须为布尔; requestLogLimit 与 idleStopMinutes 须为整数; statusBarPosition 须为枚举值')
    if (!(await persistPatch(patch))) return { ok: false, error: SETTINGS_UNAVAILABLE }
    applyPreferences()
    changes.refresh()
    return { ok: true, ui: readUi() }
  }

  const restApi = createApi({
    tunnelsApi: api,
    readUi,
    updateUi,
    lanOrigin: () => lanOriginOf(webServer),
    logSystem: (line) => eventLog.warn(line),
  })
  ctx.effect(() => {
    const disposeApiRoute = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      // 管理面回问宿主闸门并叠写路由门;转发面(/p/*)服务别的应用,不能拦
      handler: withRouteGate(ctx, async (req, res) => {
        try {
          await restApi.handle(req, res)
        } catch (error) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: MESSAGES.systemError }))
          eventLog.warn(String(error && error.stack || error))
        }
      }),
    })
    return disposeApiRoute
  }, 'dsh-tunnel api')

  return () => {
    if (disposeTools) {
      disposeTools()
      disposeTools = null
    }
    api.disposeAll()
    // 载体置空即纯穿透: 监听层常驻, 禁用后全体原路放行; 只清本代令牌, 不误伤新代
    if (webServer[DISPATCH_PROP] === dispatch) webServer[DISPATCH_PROP] = undefined
    if (webServer[TIMEOUT_PROP] === timeoutOf) webServer[TIMEOUT_PROP] = undefined
    if (webServer[LOG_PROP] === logger) webServer[LOG_PROP] = undefined
    // 只回收本代接入的 upgrade socket: 新代连接在它自己的集合里, 不得误杀
    for (const socket of dispatch.sockets) socket.destroy()
    dispatch.sockets.clear()
    hostSockets.clear()
    pathSockets.clear()
  }
}
