// 请求日志: 内存环形缓冲 + 查询面(过滤/摘要/单条详情/清空)。
// 用途是排障(路径/状态/耗时/客户端/头/错误), 不做审计: 不记录请求响应体与 cookie。

export const DEFAULT_REQUEST_LOG_LIMIT = 500
export const REQUEST_LOG_LIMIT_MIN = 0
export const REQUEST_LOG_LIMIT_MAX = 2000
// 单次查询返回上限与容量上限同源: 不留下查询不到的尾部
export const REQUEST_LOG_QUERY_MAX = REQUEST_LOG_LIMIT_MAX
export const REQUEST_LOG_PATH_MAX = 400
export const REQUEST_LOG_ERROR_MAX = 200
export const REQUEST_LOG_METHOD_MAX = 16
export const REQUEST_LOG_TUNNEL_MAX = 64
export const REQUEST_LOG_CLIENT_MAX = 64
// 目标主机最长 253(主机名上限), 主机名与 IPv6 字面量都要完整保留
export const REQUEST_LOG_TARGET_HOST_MAX = 253
export const REQUEST_LOG_HEADER_MAX = 160
export const REQUEST_LOG_HEADERS_MAX = 12
export const REQUEST_LOG_SUMMARY_TUNNELS_MAX = 20
export const REQUEST_LOG_SUMMARY_ERRORS_MAX = 10

export const REQUEST_LOG_KIND_HTTP = 'http'
export const REQUEST_LOG_KIND_WS = 'ws'
const ENTRY_KINDS = new Set([REQUEST_LOG_KIND_HTTP, REQUEST_LOG_KIND_WS])

// 状态过滤档位: `errors` 覆盖 4xx/5xx 与客户端中断, 摘要与 GUI 共用同一判定
export const REQUEST_LOG_STATUS_ALL = 'all'
export const REQUEST_LOG_STATUS_ERRORS = 'errors'
export const REQUEST_LOG_STATUS_SERVER = 'server'
export const REQUEST_LOG_STATUS_CLIENT = 'client'
export const REQUEST_LOG_STATUS_ABORTED = 'aborted'
export const REQUEST_LOG_STATUS_FILTERS = [
  REQUEST_LOG_STATUS_ALL,
  REQUEST_LOG_STATUS_ERRORS,
  REQUEST_LOG_STATUS_SERVER,
  REQUEST_LOG_STATUS_CLIENT,
  REQUEST_LOG_STATUS_ABORTED,
]
const STATUS_ABORTED = 0
const HTTP_CLIENT_ERROR_MIN = 400
const HTTP_SERVER_ERROR_MIN = 500
const STATUS_MATCHERS = {
  [REQUEST_LOG_STATUS_ALL]: () => true,
  [REQUEST_LOG_STATUS_ERRORS]: (status) => status === STATUS_ABORTED || status >= HTTP_CLIENT_ERROR_MIN,
  [REQUEST_LOG_STATUS_SERVER]: (status) => status >= HTTP_SERVER_ERROR_MIN,
  [REQUEST_LOG_STATUS_CLIENT]: (status) => status >= HTTP_CLIENT_ERROR_MIN && status < HTTP_SERVER_ERROR_MIN,
  [REQUEST_LOG_STATUS_ABORTED]: (status) => status === STATUS_ABORTED,
}

// 入站请求头只留排障相关项: 认证头与 cookie 永不进入日志
const REQUEST_HEADER_ALLOW = new Set([
  'host',
  'user-agent',
  'referer',
  'origin',
  'accept',
  'content-type',
  'content-length',
  'sec-websocket-protocol',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
])
const RESPONSE_HEADER_ALLOW = new Set([
  'content-type',
  'content-length',
  'location',
  'cache-control',
  'server',
  'x-powered-by',
])

export function isRequestLogStatusFilter(value) {
  return REQUEST_LOG_STATUS_FILTERS.includes(value)
}

function clampText(value, max) {
  return String(value ?? '').slice(0, max)
}

// 头部白名单抽取: 大小写不敏感, 超量/超长按上限裁剪
export function pickHeaders(headers, allow) {
  if (headers === null || typeof headers !== 'object') return undefined
  const picked = {}
  let count = 0
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (!allow.has(name) || value === undefined) continue
    if (count >= REQUEST_LOG_HEADERS_MAX) break
    picked[name] = Array.isArray(value) ? clampText(value.join(', '), REQUEST_LOG_HEADER_MAX) : clampText(value, REQUEST_LOG_HEADER_MAX)
    count += 1
  }
  return count === 0 ? undefined : picked
}

export const pickRequestHeaders = (headers) => pickHeaders(headers, REQUEST_HEADER_ALLOW)
export const pickResponseHeaders = (headers) => pickHeaders(headers, RESPONSE_HEADER_ALLOW)

function normalizeEntry(raw) {
  const entry = {
    id: Number.isInteger(raw?.id) ? raw.id : 0,
    at: clampText(raw?.at, 32),
    tunnel: clampText(raw?.tunnel, REQUEST_LOG_TUNNEL_MAX),
    targetHost: clampText(raw?.targetHost, REQUEST_LOG_TARGET_HOST_MAX),
    targetPort: Number.isInteger(raw?.targetPort) ? raw.targetPort : 0,
    kind: ENTRY_KINDS.has(raw?.kind) ? raw.kind : REQUEST_LOG_KIND_HTTP,
    method: clampText(raw?.method ?? 'GET', REQUEST_LOG_METHOD_MAX),
    path: clampText(raw?.path ?? '/', REQUEST_LOG_PATH_MAX),
    status: Number.isInteger(raw?.status) ? raw.status : STATUS_ABORTED,
    ms: Number.isFinite(raw?.ms) ? Math.max(0, Math.round(raw.ms)) : 0,
    durationMs: Number.isFinite(raw?.durationMs) ? Math.max(0, Math.round(raw.durationMs)) : 0,
    bytes: Number.isFinite(raw?.bytes) ? Math.max(0, Math.round(raw.bytes)) : 0,
    client: clampText(raw?.client, REQUEST_LOG_CLIENT_MAX),
  }
  if (raw?.error !== undefined) entry.error = clampText(raw.error, REQUEST_LOG_ERROR_MAX)
  if (raw?.reqHeaders !== undefined) entry.reqHeaders = { ...raw.reqHeaders }
  if (raw?.resHeaders !== undefined) entry.resHeaders = { ...raw.resHeaders }
  return entry
}

const withoutHeaders = ({ reqHeaders: _req, resHeaders: _res, ...rest }) => rest

function statusMatches(entry, status) {
  const matcher = STATUS_MATCHERS[status] ?? STATUS_MATCHERS[REQUEST_LOG_STATUS_ALL]
  return matcher(entry.status)
}

// 聚合摘要: 基于过滤后的命中集合, 供 ai 先看全貌再决定是否展开明细
export function summarize(entries) {
  if (entries.length === 0) {
    return {
      total: 0,
      errors: 0,
      aborted: 0,
      avgMs: 0,
      maxMs: 0,
      totalBytes: 0,
      byTunnel: [],
      statuses: {},
      topErrors: [],
      firstAt: null,
      lastAt: null,
    }
  }
  let errors = 0
  let aborted = 0
  let sumMs = 0
  let maxMs = 0
  let totalBytes = 0
  const statuses = {}
  const byTunnel = new Map()
  const errorCounts = new Map()
  for (const entry of entries) {
    const isError = statusMatches(entry, REQUEST_LOG_STATUS_ERRORS)
    if (isError) errors += 1
    if (entry.status === STATUS_ABORTED) aborted += 1
    sumMs += entry.durationMs
    maxMs = Math.max(maxMs, entry.durationMs)
    totalBytes += entry.bytes
    statuses[entry.status] = (statuses[entry.status] ?? 0) + 1
    const tunnel = byTunnel.get(entry.tunnel) ?? { name: entry.tunnel, count: 0, errors: 0, sumMs: 0, maxMs: 0 }
    tunnel.count += 1
    if (isError) tunnel.errors += 1
    tunnel.sumMs += entry.durationMs
    tunnel.maxMs = Math.max(tunnel.maxMs, entry.durationMs)
    byTunnel.set(entry.tunnel, tunnel)
    const key = entry.status + '\u0000' + String(entry.error ?? '')
    const bucket = errorCounts.get(key) ?? { status: entry.status, error: entry.error, count: 0 }
    bucket.count += 1
    errorCounts.set(key, bucket)
  }
  const tunnels = [...byTunnel.values()]
    .sort((left, right) => right.count - left.count)
    .slice(0, REQUEST_LOG_SUMMARY_TUNNELS_MAX)
    .map(({ name, count, errors: tunnelErrors, sumMs: tunnelSum, maxMs: tunnelMax }) => ({
      name,
      count,
      errors: tunnelErrors,
      avgMs: Math.round(tunnelSum / count),
      maxMs: tunnelMax,
    }))
  const topErrors = [...errorCounts.values()]
    .filter((bucket) => bucket.status === STATUS_ABORTED || bucket.status >= HTTP_CLIENT_ERROR_MIN)
    .sort((left, right) => right.count - left.count)
    .slice(0, REQUEST_LOG_SUMMARY_ERRORS_MAX)
    .map((bucket) => ({ status: bucket.status, error: bucket.error ?? null, count: bucket.count }))
  // 条目按新到旧入缓冲, 首尾即区间端点
  const newest = entries[0]
  const oldest = entries[entries.length - 1]
  return {
    total: entries.length,
    errors,
    aborted,
    avgMs: Math.round(sumMs / entries.length),
    maxMs,
    totalBytes,
    byTunnel: tunnels,
    statuses,
    topErrors,
    firstAt: oldest.at,
    lastAt: newest.at,
  }
}

// 容量从偏好实时读取: 设置改动立即生效, 0 表示停止记录
export function createRequestLog(limitOf) {
  const entries = []
  let sequence = 0
  const capacity = () => {
    const value = Number(limitOf?.())
    if (!Number.isInteger(value) || value < REQUEST_LOG_LIMIT_MIN || value > REQUEST_LOG_LIMIT_MAX) return DEFAULT_REQUEST_LOG_LIMIT
    return value
  }
  const indexOf = (id) => entries.findIndex((entry) => entry.id === id)
  return {
    // 返回句柄供转发完成时补总耗时/字节/头部; 条目被挤出缓冲后仍返回最终条目供输出端落一条
    record(raw) {
      const limit = capacity()
      if (limit === REQUEST_LOG_LIMIT_MIN) return undefined
      sequence += 1
      const entry = normalizeEntry({ ...raw, id: sequence, durationMs: raw?.durationMs ?? raw?.ms })
      entries.unshift(entry)
      if (entries.length > limit) entries.length = limit
      return {
        id: entry.id,
        // 合并语义: 未给出的字段保持原值, 空对象 patch 不会抹掉错误与头部
        finish(patch) {
          const at = indexOf(entry.id)
          const merged = normalizeEntry({ ...(at === -1 ? entry : entries[at]), ...patch })
          if (at !== -1) entries[at] = merged
          return { ...merged }
        },
      }
    },
    // 设置变更时立即按新容量物理裁剪: 调高容量不得让已隐藏的旧条目复现
    trim() {
      const limit = capacity()
      if (entries.length > limit) entries.length = limit
    },
    clear() {
      const count = entries.length
      entries.length = 0
      return count
    },
    size() {
      return entries.length
    },
    get(id, { detail = false } = {}) {
      const entry = entries.find((item) => item.id === id)
      if (entry === undefined) return undefined
      return detail ? { ...entry } : withoutHeaders(entry)
    },
    list({ name, limit, status, minMs, sinceMs, detail = false } = {}) {
      const max = capacity()
      if (max === REQUEST_LOG_LIMIT_MIN) return []
      const now = Date.now()
      const sinceAt = Number.isFinite(sinceMs) && sinceMs > 0 ? now - sinceMs : undefined
      const minDuration = Number.isFinite(minMs) && minMs > 0 ? minMs : undefined
      const matched = entries.filter((entry) => {
        if (typeof name === 'string' && name !== '' && entry.tunnel !== name) return false
        if (!statusMatches(entry, status)) return false
        if (minDuration !== undefined && entry.durationMs < minDuration) return false
        if (sinceAt !== undefined && Date.parse(entry.at) < sinceAt) return false
        return true
      })
      const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, max) : max
      return matched.slice(0, count).map((entry) => (detail ? { ...entry } : withoutHeaders(entry)))
    },
  }
}
