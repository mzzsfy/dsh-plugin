// 目录标识绑定连接身份，改名、换密码、更新密钥文件不改变绑定。
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

export const DOCKER_SERVER_BUILTIN_ID = 'local'
export const DOCKER_SERVER_BUILTIN_NAME = '本机 Docker'
export const DOCKER_SERVER_TRANSPORTS = Object.freeze(['ssh'])
export const builtinDockerServer = () => ({ serverId: DOCKER_SERVER_BUILTIN_ID, name: DOCKER_SERVER_BUILTIN_NAME, transport: 'local' })

const trim = value => typeof value === 'string' ? value.trim() : ''
const pathOf = value => trim(value).replaceAll('\\', '/')
// 空路径交给 OpenSSH 选择默认密钥。
export const hasIdentityFile = value => trim(value) !== ''
const validPath = value => /^(?:~\/|[A-Za-z]:\/)/.test(value) || isAbsolute(value)
const validFile = value => validPath(value) && !/[\x00-\x1f\x7f"%$]/.test(value)
export const validHost = host => typeof host === 'string' && (/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(host) || isIP(host) === 6)

// 不带认证字段的 OpenSSH 别名保持原 ID；显式身份不可与同名别名混用。
export function targetIdOfDockerServer(host, server = {}) {
  const endpoint = server.auth ? `\n${server.auth}\n${server.username}\n${server.port}` : ''
  return createHash('sha256').update(`docker-server\nssh\n${pathOf(host)}${endpoint}`).digest('hex').slice(0, 16)
}
export const serverIdOf = server => targetIdOfDockerServer(server.sshHost, server)
export const credentialIdOf = server => `dsh-run-dashboard/ssh-${createHash('sha256').update(`${serverIdOf(server)}\n${server.hostFingerprint}`).digest('hex')}`

export function dockerServerInvalidField(raw, { testing = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'server'
  if (!DOCKER_SERVER_TRANSPORTS.includes(raw.transport)) return 'transport'
  if (!trim(raw.name) || /\s|^-|[\x00-\x1f]/.test(trim(raw.name))) return 'name'
  if (!validHost(trim(raw.sshHost))) return 'sshHost'
  if (!['password', 'agent', 'key', undefined].includes(raw.auth)) return 'auth'
  if (raw.auth === undefined && (raw.username != null || raw.port != null)) return 'auth'
  if (raw.auth && !/^[\p{L}\p{N}_][\p{L}\p{N}_.@-]*$/u.test(trim(raw.username))) return 'username'
  if (raw.auth && !(Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535)) return 'port'
  if (raw.auth === 'password') {
    if (!(testing && !raw.hostFingerprint) && !/^SHA256:[a-zA-Z0-9+/]{43}$/.test(raw.hostFingerprint)) return 'hostFingerprint'
    if (raw.password !== undefined && (typeof raw.password !== 'string' || !raw.password.length || raw.password.length > 4096 || raw.password.includes('\0'))) return 'password'
  } else if (raw.password != null || raw.hostFingerprint != null) return 'auth'
  if (raw.auth === 'key') {
    if (raw.identityFile !== undefined && typeof raw.identityFile !== 'string') return 'identityFile'
    if (raw.certificateFile !== undefined && typeof raw.certificateFile !== 'string') return 'certificateFile'
    if (hasIdentityFile(raw.identityFile) && !validFile(pathOf(raw.identityFile))) return 'identityFile'
    if (hasIdentityFile(raw.certificateFile)) {
      if (!validFile(pathOf(raw.certificateFile))) return 'certificateFile'
      if (!hasIdentityFile(raw.identityFile)) return 'identityFile'
    }
  } else if (raw.identityFile || raw.certificateFile) return 'auth'
  return null
}

// 白名单投影，不复制密码、凭据引用或调用方提供的认证状态。
export function normalizeDockerServer(raw, options) {
  if (dockerServerInvalidField(raw, options)) return null
  const item = { name: trim(raw.name), transport: 'ssh', sshHost: trim(raw.sshHost) }
  // 作为运行目标:勾选的 SSH 连接本身就是可选运行环境(环境 ID 即 serverId)
  if (raw.asEnvironment === true) item.asEnvironment = true
  if (!raw.auth) return item
  Object.assign(item, { auth: raw.auth, username: trim(raw.username), port: raw.port })
  if (raw.auth === 'password' && raw.hostFingerprint) item.hostFingerprint = raw.hostFingerprint
  if (raw.auth === 'key' && hasIdentityFile(raw.identityFile)) {
    item.identityFile = pathOf(raw.identityFile)
    if (hasIdentityFile(raw.certificateFile)) item.certificateFile = pathOf(raw.certificateFile)
  }
  return item
}

export function dockerServerFromRow(row) {
  const normalized = normalizeDockerServer(row)
  return normalized && { serverId: serverIdOf(normalized), ...normalized }
}
