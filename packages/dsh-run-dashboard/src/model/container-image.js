// 摘要引用必须完整，与允许缩写的本地镜像 ID 不同。
const digestLength = new Map([['sha256', 64], ['sha384', 96], ['sha512', 128]])

// 本地只判引用格式，镜像是否存在由引擎检查。端口只在仓库地址中，标签只在末段。
export function validImage(image) {
  if (typeof image !== 'string' || !image || /^-|[\s\p{Cc}]/u.test(image)) return false
  const [reference, digest, extra] = image.split('@')
  if (extra !== undefined) return false
  if (digest !== undefined) {
    const [algorithm, value, rest] = digest.split(':')
    if (rest !== undefined || !value || value.length !== digestLength.get(algorithm) || !/^[a-f0-9]+$/.test(value)) return false
  }
  const parts = reference.split('/')
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) {
    const host = parts.shift()
    if (!/^(?:\[[a-fA-F0-9:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*)(?::\d+)?$/.test(host)) return false
  }
  const [name, tag, repeated] = parts.pop().split(':')
  if (repeated !== undefined || (tag !== undefined && !/^[\w][\w.-]{0,127}$/.test(tag))) return false
  parts.push(name)
  if (reference.length - (tag === undefined ? 0 : tag.length + 1) > 255) return false
  return parts.every(part => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))
}
export const validImageInput = image => typeof image === 'string' && !/\p{Cc}/u.test(image) && validImage(image.trim())
