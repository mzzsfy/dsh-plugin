export const DEFAULT_READINESS_TIMEOUT_MS = 30 * 1000
export const MAX_READINESS_TIMEOUT_MS = 5 * 60 * 1000
export const MAX_READINESS_TEXT_UNITS = 1024
export const MAX_READINESS_URL_UNITS = 2048

const fields = { log: 'text', tcp: 'port', http: 'url' }
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535
const invalid = (field, reason) => ({ ok: false, field, reason })

// 在 URL 规范化之前检查原文，拒绝简写地址、转义主机名和空凭据等歧义形式。
function loopbackUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_READINESS_URL_UNITS || /[\s\x00-\x1f\x7f\\?#]/u.test(url)) return false
  const address = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]+))?(?:\/|$)/i.exec(url)
  return address !== null && (!address[1] || validPort(Number(address[1]))) && URL.canParse(url)
}

export function validateReadiness(input) {
  if (input == null) return { ok: true, value: null }
  if (typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    return invalid('readiness', '就绪条件必须是对象或 null')
  }
  const { kind } = input
  if (typeof kind !== 'string' || !Object.hasOwn(fields, kind)) return invalid('readiness.kind', '就绪条件只支持 log、tcp 或 http')
  const field = fields[kind]
  const extra = Object.keys(input).find(key => !['kind', field, 'timeoutMs'].includes(key))
  if (extra !== undefined) return invalid(`readiness.${extra}`, `就绪条件 ${kind} 不支持字段 ${extra}`)
  const value = { kind, [field]: input[field] }
  if (kind === 'log' && (typeof value.text !== 'string' || !value.text.trim() || value.text.length > MAX_READINESS_TEXT_UNITS)) {
    return invalid('readiness.text', `日志关键字须为非空文本，最多 ${MAX_READINESS_TEXT_UNITS} 个 UTF-16 单元`)
  }
  if (kind === 'tcp' && !validPort(value.port)) return invalid('readiness.port', 'TCP 端口必须为 1 到 65535 的整数')
  if (kind === 'http' && !loopbackUrl(value.url)) {
    return invalid('readiness.url', `仅支持 localhost、127.0.0.1 或 [::1] 的 http:// 地址，不带凭据、查询或片段，最多 ${MAX_READINESS_URL_UNITS} 个 UTF-16 单元`)
  }
  if (Object.hasOwn(input, 'timeoutMs')) {
    const { timeoutMs } = input
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_READINESS_TIMEOUT_MS) {
      return invalid('readiness.timeoutMs', `就绪超时必须为不超过 ${MAX_READINESS_TIMEOUT_MS} 的正整数（毫秒）`)
    }
    value.timeoutMs = timeoutMs
  }
  return { ok: true, value }
}
