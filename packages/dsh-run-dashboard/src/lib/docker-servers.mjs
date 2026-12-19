// Docker 服务器目录(UI-05/06)的纯逻辑:ID 公式、内建项、校验与形状。
// 目录只按完整语义去重,拒绝内含凭据的主机串,不承载落盘与锁。
//
// ID 公式:sha256("docker-server\nssh\n<规范化 sshHost>") 前 16 hex。
// 同主机必得同 ID,改名是同一服务器;大小写敏感,不做任何主机等价归并。

import { createHash } from 'node:crypto'

import { normalizeParam } from './settings.mjs'

export const DOCKER_SERVER_BUILTIN_ID = 'local'
export const DOCKER_SERVER_BUILTIN_NAME = '本机 Docker'
export const DOCKER_SERVER_TRANSPORTS = Object.freeze(['ssh'])

// sshHost 禁止出现的模式:凭据(账号/密码/端口)、正负选项开关。
// targets.mjs 用 ['ssh', '-o', ..., target.sshHost] 拼命令,凡是 ssh 看起来像选项的串都必须拒绝。
const SSH_HOST_FORBIDDEN = /[@#:\s]|^-/
const NAME_FORBIDDEN = /[\s]|^-/

// 名称与主机的共同形状:字符串、非空、无空白、不以 - 开头
const hasValidShape = (value) => {
  const text = typeof value === 'string' ? value.trim() : ''
  return text !== '' && NAME_FORBIDDEN.test(text) === false
}

export const builtinDockerServer = () => ({
  serverId: DOCKER_SERVER_BUILTIN_ID,
  name: DOCKER_SERVER_BUILTIN_NAME,
  transport: 'local',
})

// 服务器 ID:名称不参与,只有规范化后的 sshHost 参与
export function targetIdOfDockerServer(sshHost) {
  const host = normalizeParam(sshHost)
  const payload = `docker-server\nssh\n${host}`
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16)
}

// 服务器目录条目形状:形状非法返回 null,由调用方按自己的错误协议报告
export function normalizeDockerServer(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const transport = raw.transport === 'ssh' ? 'ssh' : null
  if (transport === null) return null
  if (hasValidShape(raw.name) === false) return null
  const sshHost = typeof raw.sshHost === 'string' ? normalizeParam(raw.sshHost) : ''
  if (hasValidShape(sshHost) === false) return null
  if (SSH_HOST_FORBIDDEN.test(sshHost) === true) return null
  return { name: String(raw.name).trim(), transport, sshHost }
}

// 磁盘行转目录条目:ID 派生,同名行再认出的字段集合收敛到 {name, transport, sshHost}
export const dockerServerFromRow = (row) => {
  const normalized = normalizeDockerServer(row)
  if (normalized === null) return null
  return { serverId: targetIdOfDockerServer(normalized.sshHost), ...normalized }
}

// 载荷非法时定位到具体字段:顺序固定为 transport → name → sshHost,形状之外的问题返回 null
export function dockerServerInvalidField(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'server'
  if (DOCKER_SERVER_TRANSPORTS.includes(raw.transport) === false) return 'transport'
  if (hasValidShape(raw.name) === false) return 'name'
  const sshHost = typeof raw.sshHost === 'string' ? normalizeParam(raw.sshHost) : ''
  if (hasValidShape(sshHost) === false || SSH_HOST_FORBIDDEN.test(sshHost) === true) return 'sshHost'
  return null
}
