/** 解析 turn/end 的 error 载荷;无法解释时返回 undefined。 */
export function parseFailureFacts(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  // 宿主可能把错误包成 { error: {...} }:解析事实前先拆壳,别把整段当 message
  const inner = value.error !== null && typeof value.error === 'object' && !Array.isArray(value.error)
    ? value.error
    : undefined
  const source = inner ?? value
  const code = typeof source.code === 'string' && source.code.trim() !== '' ? source.code : undefined
  const message =
    typeof source.message === 'string' && source.message.trim() !== '' ? source.message : undefined
  const status =
    typeof source.status === 'number' && Number.isFinite(source.status) ? source.status : undefined
  if (code === undefined && message === undefined && status === undefined) return undefined
  return {
    code: code ?? 'UNKNOWN',
    message: message ?? code ?? `HTTP ${status}`,
    ...(status === undefined ? {} : { status }),
  }
}
