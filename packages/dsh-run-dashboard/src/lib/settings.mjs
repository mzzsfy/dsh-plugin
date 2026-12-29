// 全局设置:执行目标与 SDK 条目。第 4 节的唯一出处。
//
// 存宿主数据目录下的 settings.json,不进任何工作区文件;工作区补充文件只保存 targetId 引用。
// 新建按「类型 + 规范化参数」去重；原地编辑只改参数，不改变已有引用的目标 ID。

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { validateSdkProfile, sdkProfileOf } from '../model/sdk-profile.js'
import { validImageInput } from '../model/container-image.js'
import {
  DOCKER_SERVER_BUILTIN_ID,
  builtinDockerServer,
  dockerServerFromRow,
  dockerServerInvalidField,
  normalizeDockerServer,
  credentialIdOf,
  serverIdOf,
  targetIdOfDockerServer,
} from './docker-servers.mjs'

// 目录 ID 公式从 settings 一并可得,消费方不需要知道纯逻辑文件的拆分
export { builtinDockerServer, targetIdOfDockerServer } from './docker-servers.mjs'

export const SETTINGS_FILE = 'settings.json'
export const SETTINGS_VERSION = 2

// SSH 运行环境由 dockerServers 中勾选 asEnvironment 的连接派生(环境 ID 即 serverId),不再是 target 类型
export const TARGET_TYPES = Object.freeze(['local', 'wsl-bare', 'wslc', 'docker-local', 'docker-wsl', 'docker-remote'])

// 每种类型参与 ID 哈希的键。名称不参与:同名不同参数是两条独立条目。
// 运行路径(cwd)不在目标里:目标只决定「在哪执行」,路径由启动时指定,见 targets.mjs。
export const TARGET_HASH_KEYS = Object.freeze({
  local: ['sdkId'],
  wslc: ['image'],
  'wsl-bare': ['distro', 'user'],
  'docker-local': ['image', 'volumes', 'ports'],
  'docker-wsl': ['distro', 'image'],
  'docker-remote': ['sshHost', 'image', 'volumes', 'ports'],
})

// 每种类型必需的承载参数
export const TARGET_REQUIRED = Object.freeze({
  local: [],
  wslc: ['image'],
  'wsl-bare': ['distro'],
  'docker-local': ['image'],
  'docker-wsl': ['distro', 'image'],
  'docker-remote': ['sshHost', 'image'],
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const EDIT_FIELDS = new Map([
  ['wsl-bare', ['distro']],
  ['wslc', ['image']],
  ['docker-wsl', ['distro', 'image']],
  ['docker', ['serverId', 'image']],
])
const invalid = field => ({ ok: false, reason: 'invalid', field })

// 快照附加可选的列表:文件里没有对应键时保持旧快照形状,不补空数组
const withSdkProfiles = (settings, source) =>
  source?.sdkProfiles === undefined ? settings : { ...settings, sdkProfiles: source.sdkProfiles }

const withDockerServers = (settings, rows) =>
  rows === undefined ? settings : { ...settings, dockerServers: rows }

// 参数值规范化:去首尾空白、路径分隔符统一成正斜杠,保留大小写
export const normalizeParam = (value) => String(value).trim().replace(/\\/g, '/')

// 在 trim 前校验，不能把控制符剥掉后命中另一个已安装的发行版。
export const validDockerDistro = distro =>
  typeof distro === 'string' && /^ *[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. &-]*$/u.test(distro)

function dockerWslInvalidField({ distro, image }) {
  if (!validDockerDistro(distro)) return 'distro'
  if (!validImageInput(image)) return 'image'
  return null
}

function validateTargetEdit(current, candidate) {
  if (!isPlainObject(candidate)) return invalid('target')
  const fields = EDIT_FIELDS.get(candidate.type)
  if (!fields || current.type === 'local' || (current.type === 'wsl-bare') !== (candidate.type === 'wsl-bare')) return invalid('type')
  if (candidate.sshHost !== undefined) return { ok: false, reason: 'docker-server-credential', field: 'sshHost' }
  for (const key of Object.keys(candidate)) {
    if (key !== 'type' && key !== 'name' && !fields.includes(key)) return invalid(key)
  }
  if (candidate.name !== undefined && (typeof candidate.name !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(candidate.name))) return invalid('name')
  if (fields.includes('distro') && !validDockerDistro(candidate.distro)) return invalid('distro')
  if (fields.includes('image') && !validImageInput(candidate.image)) return invalid('image')
  if (candidate.serverId === 'wslc') return invalid('serverId')
  return { ok: true }
}

// 哈希用的键值列表:volumes/ports 排序后拼接,保证顺序不影响结果
function hashValueOf(type, key, value) {
  if (key === 'volumes' || key === 'ports') {
    const list = Array.isArray(value) ? value.map((item) => normalizeParam(item)) : []
    return [...list].sort().join('|')
  }
  return value === undefined || value === null ? '' : normalizeParam(value)
}

const targetDigest = payload => createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16)
const validTargetId = id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)

/**
 * 目标参数指纹，兼作首次分配的首选 ID。
 * 参数键按类型固定,列表之外的字段不参与。
 */
export function targetIdOf(type, params) {
  const keys = TARGET_HASH_KEYS[type]
  if (keys === undefined) return null
  const lines = [...keys].sort().map((key) => `${key}=${hashValueOf(type, key, params?.[key])}`)
  if (type === 'docker-remote' && params?.serverId) lines.push(`serverId=${params.serverId}`)
  return targetDigest(`${type}\n${lines.join('\n')}`)
}

// 运行环境全集:显式目标 + 勾选「作为运行目标」的 SSH 连接(环境 ID 即 serverId)
export function environmentTargetsOf(settings) {
  const targets = Array.isArray(settings?.targets) ? settings.targets : []
  const sshEnvironments = (settings?.dockerServers ?? [])
    .filter((server) => server?.asEnvironment === true)
    .map((server) => ({
      targetId: serverIdOf(server),
      type: 'ssh',
      name: typeof server.name === 'string' && server.name !== '' ? server.name : server.sshHost,
      serverId: serverIdOf(server),
      sshHost: server.sshHost,
    }))
  return [...targets, ...sshEnvironments]
}

// 原 ID 只能由读盘或锁内编辑传入，不从新建请求中取。
export function normalizeTarget(raw, storedId) {
  const type = TARGET_TYPES.includes(raw?.type) ? raw.type : null
  if (type === null) return null
  if (type === 'docker-wsl' && dockerWslInvalidField(raw)) return null
  const params = {}
  if (type === 'docker-remote' && raw.serverId !== undefined) {
    if (!validTargetId(raw.serverId)) return null
    params.serverId = raw.serverId
  }
  for (const key of TARGET_HASH_KEYS[type]) {
    if (key === 'volumes' || key === 'ports') {
      const list = Array.isArray(raw?.[key]) ? raw[key].filter((item) => typeof item === 'string' && item.trim() !== '') : []
      if (list.length > 0) params[key] = list.map(normalizeParam)
      continue
    }
    if (typeof raw?.[key] === 'string' && raw[key].trim() !== '') params[key] = normalizeParam(raw[key])
  }
  const id = validTargetId(storedId) ? storedId : targetIdOf(type, params)
  return {
    targetId: id,
    type,
    name: typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : `${type}-${id.slice(0, 6)}`,
    ...params,
  }
}

function createTargetResolver(settings) {
  const byParams = new Map()
  const taken = new Set((settings?.dockerServers ?? []).map(serverIdOf))
  // 编辑会让 ID 和参数指纹分离。删除后只能按最后保存的参数恢复原来的绑定。
  const retired = new Map(Object.entries(settings?.retiredTargetKeys ?? {}))
  const previousId = new Map([...retired].map(([id, key]) => [key, id]))
  for (const target of settings?.targets ?? []) {
    byParams.set(targetIdOf(target.type, target), target)
    taken.add(target.targetId)
  }
  return raw => {
    const candidate = normalizeTarget(raw)
    if (!candidate) return null
    const key = candidate.targetId
    const existing = byParams.get(key)
    if (existing) return { target: existing, existing: true }
    let id = previousId.get(key) ?? key
    for (let seq = 1; taken.has(id) || (retired.has(id) && retired.get(id) !== key); seq++) id = targetDigest(`${key}\n${seq}`)
    const target = id === key ? candidate : normalizeTarget(raw, id)
    byParams.set(key, target)
    taken.add(id)
    return { target, existing: false }
  }
}

// 单实例日志内存上限(MiB):默认值与允许区间见第 7 节
export const LOG_MEMORY_DEFAULT_MIB = 16
export const LOG_MEMORY_MIN_MIB = 1
export const LOG_MEMORY_MAX_MIB = 256
export const LOG_MEMORY_KEY = 'logMemoryLimitMiB'

/** 日志内存上限是不是合法值:整数且落在区间内。不合法一律不落盘。 */
export const isValidLogMemory = (value) =>
  Number.isInteger(value) && value >= LOG_MEMORY_MIN_MIB && value <= LOG_MEMORY_MAX_MIB

// 规范化一条 SDK 条目
export function normalizeSdk(raw) {
  if (typeof raw?.sdkId !== 'string' || raw.sdkId === '') return null
  const env = {}
  if (isPlainObject(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  return {
    sdkId: raw.sdkId,
    type: typeof raw.type === 'string' && raw.type !== '' ? raw.type : 'generic',
    name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : raw.sdkId,
    binDir: typeof raw.binDir === 'string' ? raw.binDir : '',
    // 新模型中 SDK 实例唯一绑定一个运行环境；缺省 null 表示本机。
    targetId: typeof raw.targetId === 'string' && raw.targetId.trim() !== '' ? raw.targetId : null,
    env,
    isDefault: raw.isDefault === true,
    // 来源只有两种:自动探测到的、用户手动追加的
    source: raw.source === 'detected' ? 'detected' : 'manual',
  }
}

// 空设置
export const emptySettings = () => ({ version: SETTINGS_VERSION, targets: [], sdks: [], [LOG_MEMORY_KEY]: LOG_MEMORY_DEFAULT_MIB })

export const settingsPathOf = (dataDir) => join(dataDir, SETTINGS_FILE)

/**
 * 读全局设置。文件不存在返回空设置;损坏如实报告,不猜。
 * @returns {ok:true, settings, revision} | {ok:false, reason}
 */
export async function readSettings(dataDir) {
  const file = settingsPathOf(dataDir)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, settings: emptySettings(), revision: 0, missing: true }
    return { ok: false, reason: 'settings-unreadable' }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'settings-corrupted' }
  }
  if (!isPlainObject(parsed) || parsed.version !== SETTINGS_VERSION) return { ok: false, reason: 'settings-corrupted' }
  if (Array.isArray(parsed.targets) === false && parsed.targets !== undefined) return { ok: false, reason: 'settings-corrupted' }
  if (Array.isArray(parsed.sdks) === false && parsed.sdks !== undefined) return { ok: false, reason: 'settings-corrupted' }
  const { retiredTargetKeys } = parsed
  if (retiredTargetKeys !== undefined && (!isPlainObject(retiredTargetKeys) ||
      Object.entries(retiredTargetKeys).some(([id, key]) => !validTargetId(id) || !validTargetId(key)))) {
    return { ok: false, reason: 'settings-corrupted' }
  }
  if (Array.isArray(parsed.sdkProfiles) === false && parsed.sdkProfiles !== undefined) return { ok: false, reason: 'settings-corrupted' }
  if (Array.isArray(parsed.dockerServers) === false && parsed.dockerServers !== undefined) return { ok: false, reason: 'settings-corrupted' }
  const profileIds = new Set()
  for (const profile of parsed.sdkProfiles ?? []) {
    if (!validateSdkProfile(profile).ok || profileIds.has(profile.id)) return { ok: false, reason: 'settings-corrupted' }
    profileIds.add(profile.id)
  }
  const targetsById = new Map()
  for (const raw of parsed.targets ?? []) {
    const target = normalizeTarget(raw, raw?.targetId)
    if (!target) continue
    const prior = targetsById.get(target.targetId)
    if (!prior) targetsById.set(target.targetId, target)
    else if (targetIdOf(prior.type, prior) !== targetIdOf(target.type, target)) {
      return { ok: false, reason: 'settings-corrupted' }
    }
  }
  const targets = [...targetsById.values()]
  const sdks = (parsed.sdks ?? []).map(normalizeSdk).filter((item) => item !== null)
  const dockerServers = (parsed.dockerServers ?? []).map(row => normalizeDockerServer(row)).filter(Boolean)
  // 非法或缺失的容量不影响其他设置。
  const logMemory = isValidLogMemory(parsed[LOG_MEMORY_KEY]) ? parsed[LOG_MEMORY_KEY] : LOG_MEMORY_DEFAULT_MIB
  return {
    ok: true,
    settings: withDockerServers(
      withSdkProfiles({
        version: SETTINGS_VERSION, targets, sdks, [LOG_MEMORY_KEY]: logMemory,
        ...(retiredTargetKeys === undefined ? {} : { retiredTargetKeys }),
      }, parsed),
      parsed.dockerServers === undefined ? undefined : dockerServers,
    ),
    revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
  }
}

// 原子写:先写临时文件再改名
export async function writeSettings(dataDir, settings) {
  const file = settingsPathOf(dataDir)
  await mkdir(dirname(file), { recursive: true })
  const text = `${JSON.stringify({ version: SETTINGS_VERSION, ...settings }, null, 2)}\n`
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

/**
 * 全局设置写入器:一把进程内的锁串行所有写入,采用先查后建。
 */
export function createSettingsStore({ dataDir, credentials = () => null }) {
  let chain = Promise.resolve()

  const withLock = (fn) => {
    const task = chain.then(fn, fn)
    chain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  // 列表和写入共享同一份目录；存量别名只由盘上的无认证目标派生。
  const dockerServersById = settings => {
    const rows = (settings.dockerServers ?? []).map(dockerServerFromRow).filter(Boolean)
    const byId = new Map(rows.map(item => [item.serverId, item]))
    for (const target of settings.targets ?? []) {
      if (target.type !== 'docker-remote' || target.serverId || !target.sshHost) continue
      const serverId = targetIdOfDockerServer(target.sshHost)
      if (!byId.has(serverId)) byId.set(serverId, { serverId, name: target.sshHost, transport: 'ssh', sshHost: target.sshHost })
    }
    return byId
  }

  // 容器目标共用连接目录，不能通过提交目标改写主机。
  const resolveDockerCandidate = (settings, raw) => {
    const { serverId, sshHost, ...rest } = raw ?? {}
    if (typeof serverId !== 'string' || serverId.trim() === '') {
      return { ok: false, reason: 'docker-server-required', field: 'serverId' }
    }
    if (serverId === 'wslc') {
      if (typeof sshHost === 'string' && normalizeParam(sshHost) !== '') {
        return { ok: false, reason: 'docker-server-credential', field: 'sshHost' }
      }
      return { ...rest, type: 'wslc' }
    }
    if (serverId === DOCKER_SERVER_BUILTIN_ID) {
      if (typeof sshHost === 'string' && normalizeParam(sshHost) !== '') {
        return { ok: false, reason: 'docker-server-credential', field: 'sshHost' }
      }
      return { ...rest, type: 'docker-local' }
    }
    const server = dockerServersById(settings).get(serverId)
    if (server === undefined) return { ok: false, reason: 'docker-server-not-found', field: 'serverId' }
    if (typeof sshHost === 'string' && normalizeParam(sshHost) !== server.sshHost) {
      return { ok: false, reason: 'docker-server-credential', field: 'sshHost' }
    }
    return { ...rest, type: 'docker-remote', sshHost: server.sshHost, ...(server.auth ? { serverId } : {}) }
  }

  const vault = () => {
    const store = credentials()
    if (!store?.readRecord || !store.modifyRecord || !store.deleteRecord || !store.describeRecord) throw new Error('credentials-unavailable')
    return store
  }
  const passwordOf = async server => {
    try {
      const record = await vault().readRecord(credentialIdOf(server))
      return record?.kind === 'grant' && typeof record.payload?.password === 'string' ? record.payload.password : null
    } catch { return null }
  }
  const listOf = async settings => {
    const byId = dockerServersById(settings)
    for (const server of byId.values()) {
      if (server.auth !== 'password') continue
      try {
        server.passwordConfigured = (await vault().describeRecord(credentialIdOf(server)))?.configured === true
      } catch { server.passwordConfigured = false }
    }
    return [builtinDockerServer(), ...byId.values()]
  }

  return {
    read: () => readSettings(dataDir),
    passwordOf,
    dockerServersOf: listOf,

    // 先查后建:同参数已有就复用,没有才建
    upsertTargets: (candidates) =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const targets = [...loaded.settings.targets]
        const resolve = createTargetResolver(loaded.settings)
        const ids = []
        for (const raw of candidates) {
          let effective = raw
          if (raw?.type === 'docker') {
            const resolved = resolveDockerCandidate(loaded.settings, raw)
            if (resolved.ok === false) return resolved
            effective = resolved
          }
          if (effective?.type === 'docker-wsl' && !validDockerDistro(effective.distro)) return invalid('distro')
          if (TARGET_REQUIRED[effective?.type]?.includes?.('image') && !validImageInput(effective.image)) return invalid('image')
          const entry = resolve(effective)
          if (entry === null) continue
          if (!entry.existing) targets.push(entry.target)
          ids.push(entry.target.targetId)
        }
        await writeSettings(dataDir, { ...loaded.settings, targets })
        return { ok: true, targetIds: ids, targets }
      }),

    editTarget: (base, candidate) =>
      withLock(async () => {
        if (!isPlainObject(base) || !validTargetId(base.targetId)) return invalid('base')
        if (base.type === 'ssh') return invalid('type')
        const loaded = await readSettings(dataDir)
        if (!loaded.ok) return { ok: false, reason: loaded.reason, field: 'settings' }
        const { settings } = loaded
        const { targets } = settings
        const index = targets.findIndex(item => item.targetId === base.targetId)
        const current = targets[index]
        if (!isDeepStrictEqual(current, base)) return { ok: false, reason: 'target-conflict', field: 'base' }
        const validation = validateTargetEdit(current, candidate)
        if (!validation.ok) return validation
        const effective = candidate.type === 'docker' ? resolveDockerCandidate(settings, candidate) : candidate
        if (effective.ok === false) return effective

        // 不能把表单未展示的卷或端口悄悄移到另一台主机。
        const sameEngine = current.type === effective.type && current.sshHost === effective.sshHost && current.serverId === effective.serverId
        if ((current.volumes || current.ports) && !sameEngine) {
          return { ok: false, reason: 'target-options-incompatible', field: 'type' }
        }
        const { user, volumes, ports } = current
        const target = normalizeTarget({ ...effective, user, volumes, ports }, current.targetId)
        const key = targetIdOf(target.type, target)
        if (targets.some(item => item !== current && targetIdOf(item.type, item) === key)) {
          return { ok: false, reason: 'target-duplicate', field: 'target' }
        }
        targets[index] = target
        try { await writeSettings(dataDir, settings) } catch {
          return { ok: false, reason: 'settings-unwritable', field: 'settings' }
        }
        return { ok: true, targetIds: [current.targetId], targets }
      }),

    // Docker 服务器目录:内建本机项恒在,目录行与存量 docker-remote 主机按 ID 合并去重
    listDockerServers: () =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        return { ok: true, servers: await listOf(loaded.settings) }
      }),

    // asEnvironment:勾选后该连接本身就是运行环境(环境 ID 即 serverId),不再另存 ssh 目标
    saveDockerServer: (server, { asEnvironment } = {}) =>
      withLock(async () => {
        const normalized = normalizeDockerServer(server)
        if (normalized === null) return { ok: false, reason: 'invalid', field: dockerServerInvalidField(server) }
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const rows = [...(loaded.settings.dockerServers ?? [])]
        const serverId = serverIdOf(normalized)
        const index = rows.findIndex(row => serverIdOf(row) === serverId)
        const existing = rows[index]
        // 容器管理器不编辑直连授权，不能用表单中缺失的布尔值撤销原选择。
        const enabled = asEnvironment ?? (existing ?? normalized).asEnvironment
        if (enabled === true) normalized.asEnvironment = true
        else delete normalized.asEnvironment
        if (index < 0) rows.push(normalized)
        else rows[index] = normalized
        const next = { ...loaded.settings, dockerServers: rows }
        let rollback
        if (normalized.auth === 'password') {
          if (existing && existing.hostFingerprint !== normalized.hostFingerprint) return { ok: false, reason: 'host-key-changed' }
          if (!existing && !server.password) return { ok: false, reason: 'invalid-password' }
          try {
            const store = vault()
            const ref = credentialIdOf(normalized)
            if (!server.password && !(await store.describeRecord(ref))?.configured) return { ok: false, reason: 'invalid-password' }
            if (server.password) {
              await store.modifyRecord(ref, async previous => {
                rollback = () => previous ? store.modifyRecord(ref, async () => previous) : store.deleteRecord(ref)
                return { kind: 'grant', payload: { password: server.password } }
              })
            }
          } catch { return { ok: false, reason: 'credentials-unavailable' } }
        }
        try { await writeSettings(dataDir, next) } catch {
          try { await rollback?.() } catch { return { ok: false, reason: 'credentials-unavailable' } }
          return { ok: false, reason: 'settings-unwritable' }
        }
        return { ok: true, serverId, servers: await listOf(next) }
      }),

    removeDockerServer: (serverId, inUse) =>
      withLock(async () => {
        if (serverId === DOCKER_SERVER_BUILTIN_ID) return { ok: false, reason: 'builtin', field: 'serverId' }
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const rows = loaded.settings.dockerServers ?? []
        const candidate = rows.find(row => serverIdOf(row) === serverId)
        const referenced =
          candidate !== undefined &&
          (loaded.settings.targets ?? []).some(item => item.type === 'docker-remote' && (item.serverId ?? targetIdOfDockerServer(item.sshHost)) === serverId)
        if (referenced || inUse?.()) return { ok: false, reason: 'in-use', field: 'serverId' }
        if (candidate === undefined) return { ok: true, servers: await listOf(loaded.settings) }
        const nextRows = rows.filter((row) => row !== candidate)
        const next = { ...loaded.settings, dockerServers: nextRows }
        await writeSettings(dataDir, next)
        if (candidate.auth === 'password') {
          try { await vault().deleteRecord(credentialIdOf(candidate)) } catch {
            await writeSettings(dataDir, loaded.settings)
            return { ok: false, reason: 'credentials-unavailable' }
          }
        }
        return { ok: true, servers: await listOf(next) }
      }),

    upsertSdks: (candidates, base) =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const sdks = [...loaded.settings.sdks]
        for (const raw of candidates) {
          const sdk = normalizeSdk(raw)
          if (sdk === null) continue
          const index = sdks.findIndex((item) => item.sdkId === sdk.sdkId)
          // 表单传 null 表示新建，编辑和设默认必须仍是原行；内部批量更新不传基准。
          if (base !== undefined && !isDeepStrictEqual(sdks[index] ?? null, base)) {
            return { ok: false, reason: 'sdk-conflict', field: 'base' }
          }
          if (sdk.isDefault) {
            for (const item of sdks) {
              if (item.type === sdk.type && item.targetId === sdk.targetId) item.isDefault = false
            }
          }
          if (index < 0) sdks.push(sdk)
          else sdks[index] = sdk
        }
        await writeSettings(dataDir, { ...loaded.settings, sdks })
        return { ok: true, sdks }
      }),

    removeTarget: (targetId, base) =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const removed = loaded.settings.targets.find(item => item.targetId === targetId)
        if (base !== undefined && !isDeepStrictEqual(removed, base)) return { ok: false, reason: 'target-conflict', field: 'base' }
        if (!removed) return { ok: true }
        const targets = loaded.settings.targets.filter(item => item !== removed)
        const retiredTargetKeys = { ...loaded.settings.retiredTargetKeys }
        delete retiredTargetKeys[targetId]
        retiredTargetKeys[targetId] = targetIdOf(removed.type, removed)
        await writeSettings(dataDir, { ...loaded.settings, targets, retiredTargetKeys })
        return { ok: true }
      }),

    removeSdk: (sdkId) =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        const sdks = loaded.settings.sdks.filter((item) => item.sdkId !== sdkId)
        await writeSettings(dataDir, { ...loaded.settings, sdks })
        return { ok: true }
      }),

    // 新建与复制不得接管已有 ID；编辑必须与打开时的原定义一致。
    upsertSdkProfile: (profile, base = null) =>
      withLock(async () => {
        const validation = validateSdkProfile(profile)
        if (validation.ok === false) return validation
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, field: 'settings', reason: loaded.reason }
        const sdkProfiles = [...(loaded.settings.sdkProfiles ?? [])]
        const index = sdkProfiles.findIndex((item) => item.id === profile.id)
        if (profile.builtin || (index < 0 && sdkProfileOf({}, profile.id))) {
          return { ok: false, field: 'id', reason: '内置类型为只读，请复制后使用其他 ID' }
        }
        if (!isDeepStrictEqual(sdkProfiles[index] ?? null, base)) {
          return { ok: false, field: 'id', reason: base === null ? '类型标识已存在，请更换 ID 或编辑已有类型' : '类型已变更或已删除，请重新加载后核对' }
        }
        if (index < 0) sdkProfiles.push(profile)
        else sdkProfiles[index] = profile
        await writeSettings(dataDir, { ...loaded.settings, sdkProfiles })
        return { ok: true, sdkProfiles }
      }),

    // SDK 类型定义删除:同 ID 才落盘,空删除幂等不写文件
    removeSdkProfile: (profileId) =>
      withLock(async () => {
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, field: 'settings', reason: loaded.reason }
        const sdkProfiles = loaded.settings.sdkProfiles ?? []
        const next = sdkProfiles.filter((item) => item.id !== profileId)
        if (next.length === sdkProfiles.length && sdkProfileOf({}, profileId)) {
          return { ok: false, field: 'id', reason: '内置类型不能删除' }
        }
        if (next.length === sdkProfiles.length) return { ok: true, sdkProfiles }
        await writeSettings(dataDir, { ...loaded.settings, sdkProfiles: next })
        return { ok: true, sdkProfiles: next }
      }),

    // 日志内存上限:同一把锁内先查后写,非法值不落盘
    setLogMemory: (value) =>
      withLock(async () => {
        if (isValidLogMemory(value) === false) return { ok: false, reason: 'settings-invalid-value' }
        const loaded = await readSettings(dataDir)
        if (loaded.ok === false) return { ok: false, reason: loaded.reason }
        await writeSettings(dataDir, { ...loaded.settings, [LOG_MEMORY_KEY]: value })
        return { ok: true, [LOG_MEMORY_KEY]: value }
      }),
  }
}
