// 旧配置迁移:只读 `.dsh/run/configs.json`,生成 `.vscode/tasks.json` 与 `.vscode/dsh-tasks.json`。
// 第 3 节 L250-297 的唯一落地点;用户决策 D-83 / D-181 / D-182 / D-254 / D-255 在这里生效。
//
// 旧格式的事实全部来自 d25662d / ef74328 的实物(只读核对,不复制旧实现):
//   config.mjs      `{version:'1',configurations:[...]}`,JSONC;字段 id/name/cwd/group/type/env/runtime/build/beforeRun/environment/run
//   environment.mjs 五种 kind 与它们的承载参数
//   runtime.mjs    运行库池 `<DSH_HOME>/run/runtimes.json`,按 kind 分组,条目 `{id,label,path,version,env}`;
//                  配置里 `runtime` 是**条目 id**,不是路径
//   command.mjs    结构化命令逐 token 交给 shell -c;shellCommand 本身就是命令行
//   routes.mjs     cwd 缺省值是 `${workspace}`;缺省 environment 是 local;缺省 runtime 就是 PATH
//
// 三层分工:
//   1. 决策层 planMigration:纯函数,输入旧字节、现有两文件、全局设置、现存记录 ID,输出动作。
//   2. 记录层 patchMigrationRecord:纯函数,migration 记录的形状、缺失与「对不上」的判定(D-254)。
//   3. 执行层 migrateWorkspace:三步事务、两种单字段跨区间原子写回;时间与 IO 可注入,崩溃阶段逐个复现。
//
// 两条贯穿全文件的硬约束:
//   · 零写:任何一步判定为失败时,两个工作区文件一个字节都不动。
//   · 不信可洗:读到读不懂的东西按损坏如实报告,绝不把「缺 version」「configs 不是数组」这类
//     自相矛盾的文件洗成空账本——那会把用户全部配置静默丢掉(L285)。

import { createHash, randomUUID } from 'node:crypto'
import { copyFile, link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { configsFingerprintOf, generateConfigId, tasksFingerprintOf } from './config-editor.mjs'
import { semanticKeyOfConfig, semanticKeyOfTask, taskCopyOf, taskNameKey, taskOfConfig } from './config-task.mjs'
import { appendTask, generateTasksFile, taskTextOf } from './tasks-writer.mjs'
import { SUPPLEMENT_FILE, TASKS_FILE, VSCODE_DIR, parseTasksText } from './jsonc.mjs'
import {
  SUPPLEMENT_VERSION,
  TXN_STATE_COMMITTED,
  emptyLedger,
  ledgerToDisk,
  normalizeBuild,
  readSupplement,
  retiredIdsOf,
  validateConfigId,
  validateGroupName,
  validateLabel,
} from './ledger.mjs'
import { TARGET_TYPES, normalizeTarget, targetIdOf } from './settings.mjs'
import { defaultOrderFor } from './order.mjs'
import { labelCollision } from './reconcile.mjs'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')
const sha256Of = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// ---------- 路径与常量 ----------

// 旧文件位置由旧实现固定:工作区下的 `.dsh/run/configs.json`
export const LEGACY_RELATIVE_PATH = join('.dsh', 'run', 'configs.json')
export const legacyPathOf = (workspace) => join(workspace, LEGACY_RELATIVE_PATH)
export const vscodeDirOf = (workspace) => join(workspace, VSCODE_DIR)
export const tasksPathOf = (workspace) => join(vscodeDirOf(workspace), TASKS_FILE)
export const supplementPathOf = (workspace) => join(vscodeDirOf(workspace), SUPPLEMENT_FILE)

// 原补充文件的留档:只写一次、不参与任何读取与判定(L272)
export const ARCHIVE_FILE = 'dsh-tasks.pre-migration.json'
export const archivePathOf = (workspace) => join(vscodeDirOf(workspace), ARCHIVE_FILE)

// 旧运行库池:与旧实现同位置,`<DSH_HOME>/run/runtimes.json`。
// 它与插件自己的数据目录不是一回事,不能从 dataDir 推导:调用方按旧实现的规则算出路径传入,
// 或显式传 null 表示这个环境没有运行库池。
export const RUNTIME_POOL_SEGMENTS = Object.freeze(['run', 'runtimes.json'])
export const runtimePoolPathOf = (dshHome) => join(dshHome, ...RUNTIME_POOL_SEGMENTS)

export const CRASH_POINT = Object.freeze({
  TASKS_WRITTEN: 'tasks-written',
  SUPPLEMENT_WRITTEN: 'supplement-written',
  GLOBAL_UPSERTED: 'global-upserted',
  GLOBAL_IDS_CLEARED: 'global-ids-cleared',
})

export const PLACEHOLDER_TARGET_PREFIX = 'placeholder-'

// 旧文件签名:出现 configurations 键、且没有规范格的 configs 键
const LEGACY_SIGNATURE = /"configurations"\s*:/
const CANONICAL_KEY = /"configs"\s*:/

// ---------- 旧文件读取 ----------

/**
 * 识别旧文件属于哪一格。返回
 *   { kind:'json', value }      合法 JSON、顶层对象、带规范格 configs 键
 *   { kind:'legacy', value }    旧 configurations 签名,JSONC 解析成功
 *   { kind:'invalid', source, message }
 *
 * JSONC 只用于旧 configurations 这一格:历史实物允许注释与尾逗号。规范格(带 configs)
 * 一律按严格 JSON 读,不讲情面——它由本适配器写出,带注释说明是别人手改或拷来的。
 */
export function readLegacyDocument(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (CANONICAL_KEY.test(body) === false && LEGACY_SIGNATURE.test(body)) {
    let parsed
    try {
      parsed = parseJsonc(text)
    } catch (error) {
      return { kind: 'invalid', source: 'legacy', message: `旧文件不是合法 JSONC: ${String(error?.message ?? error)}` }
    }
    if (isPlainObject(parsed) === false) return { kind: 'invalid', source: 'legacy', message: '旧文件顶层必须是对象' }
    return { kind: 'legacy', value: parsed }
  }
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    return { kind: 'invalid', source: 'json', message: `旧文件不是合法 JSON: ${String(error?.message ?? error)}` }
  }
  if (isPlainObject(parsed) === false) return { kind: 'invalid', source: 'json', message: '旧文件顶层必须是对象' }
  return { kind: 'json', value: parsed }
}

// JSONC 转 JSON:字符串状态机扫一遍,只剥注释与尾逗号
export function parseJsonc(text) {
  const source = String(text)
  let out = ''
  let index = 0
  let inString = false
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/gu, '$1'))
}

// ---------- 旧文件 → 待迁移条目(L285 的每一格都在这里定性) ----------

/**
 * 旧文件里要迁移的配置数组。
 *   configurations 存在时必须是数组,否则按「整个旧文件无法解析」走迁移失败(L285)
 *   configs 是本轮的新结构,存在时必须是数组;缺失按空数组(L285)
 *   单条不是对象、id 重复:旧文件自相矛盾,迁移失败
 * 返回 { ok:true, list, source } 或 { ok:false, detail }
 */
export function legacyEntriesOf(document) {
  const value = document?.value ?? {}
  const legacyArray = value.configurations
  const canonicalArray = value.configs
  if (legacyArray !== undefined && Array.isArray(legacyArray) === false) {
    return { ok: false, detail: '旧文件的 configurations 不是数组' }
  }
  if (canonicalArray !== undefined && Array.isArray(canonicalArray) === false) {
    return { ok: false, detail: '旧文件的 configs 不是数组' }
  }
  // 规范格与旧格式同时出现时以 configs 为准:configs 是这一轮写出来的结构(r24 L285)
  const source = document.kind === 'json' && canonicalArray !== undefined ? 'configs' : 'configurations'
  const list = source === 'configs' ? canonicalArray ?? [] : legacyArray ?? []
  const seen = new Set()
  for (const [index, entry] of list.entries()) {
    if (isPlainObject(entry) === false) return { ok: false, detail: `${source}[${index}] 不是对象` }
    const id = typeof entry.id === 'string' ? entry.id : typeof entry.configId === 'string' ? entry.configId : null
    if (id === null) continue
    if (seen.has(id)) return { ok: false, detail: `旧文件里两条配置的 ID 相同: ${id}` }
    seen.add(id)
  }
  return { ok: true, list, source }
}

// ---------- 旧命令 → 新任务字段 ----------

/**
 * 旧 run/build/beforeRun 落成新结构能表达的形式。
 * - 结构化 command + args:命令与参数原样,发给新命令行的同一个外壳
 * - shellCommand:它本身就是一条完整命令行,原样作为新配置的 command,参数为空——
 *   再包一层 `sh -c` 会把作者写的外壳语义(管道、引号、重定向)解释第二遍
 * - 两者互斥(旧实现的校验),同时出现属于无效旧配置,按缺命令降级
 * 返回 { ok:true, command, args } 或 { ok:false, missing:true }
 */
export function describeLegacyCommand(spec) {
  if (isPlainObject(spec) === false) return { ok: false, missing: true }
  const hasCommand = trimmed(spec.command) !== ''
  const hasShell = trimmed(spec.shellCommand) !== ''
  if (hasCommand && hasShell) return { ok: false, missing: true, conflict: true }
  if (hasShell) return { ok: true, command: spec.shellCommand, args: [], authored: 'shell' }
  if (hasCommand === false) return { ok: false, missing: true }
  const args = Array.isArray(spec.args) ? spec.args.filter((item) => typeof item === 'string') : []
  return { ok: true, command: spec.command, args, authored: 'command' }
}

// 旧结构化命令 → 新账本 beforeRun 的一条命令行(L349):交给目标内外壳解释的整串
export function commandLineOf(descriptor) {
  const tokens = [descriptor.command, ...(Array.isArray(descriptor.args) ? descriptor.args : [])]
  return tokens.map((token) => shellTokenOf(String(token))).join(' ')
}

// 参数整体包起来,元素里的外壳特殊字符不会被展开。POSIX 与 Windows 的引号规则不同,
// 这里只在出现必须转义的字符时才加引号:普通参数原样,读起来与作者写的一致
const SHELL_SAFE = /^[A-Za-z0-9_./:=@%+-]+$/u
const shellTokenOf = (token) => {
  if (SHELL_SAFE.test(token)) return token
  return `"${token.replace(/(["\\$`])/gu, '\\$1')}"`
}

// ---------- 旧环境 → 目标参数 ----------

// 旧 normalizeEnvironment 的缺省值(environment.mjs):只在这里出现一次
const LEGACY_CONTAINER_WORKDIR = '/src'
const LEGACY_CONTAINER_MEMORY = '400m'

const volumeSpecOf = (volume) =>
  `${trimmed(volume.host)}:${trimmed(volume.container)}:${volume.readonly === true ? 'ro' : 'rw'}`

const portSpecOf = (port) => `${port.host}:${port.container}`

/**
 * 旧 `environment` 归一成新目标的参数。返回
 *   { ok:true, type, params, name, dropped:[{field,value,reason}] }
 *   { ok:false, reason, originalKind } —— 不认识或缺少承载参数:迁移为不可用占位目标
 */
export function describeLegacyEnvironment(raw) {
  if (raw === undefined || raw === null) return { ok: true, type: 'local', params: {}, name: null, dropped: [] }
  if (isPlainObject(raw) === false) return { ok: false, reason: 'environment-shape' }
  const kind = trimmed(raw.kind) !== '' ? trimmed(raw.kind) : trimmed(raw.type) !== '' ? trimmed(raw.type) : 'local'
  if (kind === 'local') return { ok: true, type: 'local', params: {}, name: null, dropped: [] }
  if (kind === 'wsl-bare') {
    const distro = trimmed(raw.distro)
    if (distro === '') return { ok: false, reason: 'environment-params' }
    const params = { distro }
    const user = trimmed(raw.user)
    if (user !== '') params.user = user
    const cwd = trimmed(raw.cwd)
    if (cwd !== '') params.cwd = cwd
    return { ok: true, type: 'wsl-bare', params, name: null, dropped: [] }
  }
  const containerKinds = ['wslc', 'docker-local', 'docker-remote']
  if (containerKinds.includes(kind) === false) {
    // 规范格写的 environment.type 不认识:这是目标类型不认识,不是旧 kind 不认识
    const reason = trimmed(raw.kind) === '' && trimmed(raw.type) !== '' ? 'target-type-unknown' : 'environment-kind'
    return { ok: false, reason, originalKind: String(kind) }
  }
  const image = trimmed(raw.image)
  if (image === '') return { ok: false, reason: 'environment-params', originalKind: String(kind) }
  const params = { image, cwd: trimmed(raw.workdir) === '' ? LEGACY_CONTAINER_WORKDIR : trimmed(raw.workdir) }
  if (kind === 'docker-remote') {
    const host = trimmed(raw.host)
    if (host === '') return { ok: false, reason: 'environment-params', originalKind: String(kind) }
    params.sshHost = host
  }
  if (Array.isArray(raw.volumes) && raw.volumes.length > 0) params.volumes = raw.volumes.map(volumeSpecOf)
  if (Array.isArray(raw.ports) && raw.ports.length > 0) params.ports = raw.ports.map(portSpecOf)
  const dropped = []
  // memory 只在容器启停里有意义,新目标的 ID 键里没有它
  const memory = trimmed(raw.memory)
  if (memory !== '' && memory !== LEGACY_CONTAINER_MEMORY) {
    dropped.push({ field: 'environment.memory', value: raw.memory, reason: '新目标的容器内存由目标类型固定,全局设置里没有这个字段' })
  }
  return { ok: true, type: kind, params, name: trimmed(raw.name) === '' ? null : trimmed(raw.name), dropped }
}

// ---------- 旧运行库 → SDK 条目 ----------

// 规范化与目标参数相同:去首尾空白、统一正斜杠、保留大小写
export const normalizeSdkPath = (path) => String(path ?? '').trim().replace(/\\/g, '/')

// SDK 条目 ID 只由 bin 目录决定,同一个目录在任何机器上重算都得到同一个 ID
export function sdkIdOf(binDir) {
  return `sdk-${sha256Of(`sdk\nbinDir=${normalizeSdkPath(binDir)}`).slice(0, 16)}`
}

// 旧运行库条目名:`<旧 id> (<末段>)`,末段取路径最后一段;路径为空里退回旧 id
export function sdkNameOf(runtimeId, binDir) {
  const normalized = normalizeSdkPath(binDir)
  const last = normalized.split('/').filter((part) => part !== '').pop()
  const base = trimmed(runtimeId)
  if (last === undefined) return base === '' ? '未知运行库' : base
  return base === '' ? last : `${base} (${last})`
}

/**
 * 从旧运行库池里按 id 找条目。旧 `runtime` 字段是**条目 id**,不是路径(L267):
 * 直接当路径用会把 `node-20` 变成一个不存在于任何磁盘上的目录。
 * 池的形状按旧实现的 normalizePool:按 kind 分组,条目 `{id,label,path,version,env}`。
 * 返回 { id,label,path,kind } 或 null
 */
export function runtimeEntryOf(pool, runtimeId) {
  const wanted = trimmed(runtimeId)
  if (wanted === '' || isPlainObject(pool) === false) return null
  for (const [kind, entries] of Object.entries(pool)) {
    if (Array.isArray(entries) === false) continue
    for (const entry of entries) {
      if (isPlainObject(entry) === false) continue
      if (trimmed(entry.id) !== wanted) continue
      const binPath = trimmed(entry.path)
      if (binPath === '') continue
      return { id: wanted, label: trimmed(entry.label), path: binPath, kind }
    }
  }
  return null
}

// 运行库池读不出来不算迁移失败:旧配置引用的运行库找不到,按「不可用 SDK 条目」降级如实报告
export function readRuntimePool(text) {
  if (typeof text !== 'string' || text === '') return { ok: true, pool: null }
  try {
    const parsed = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text)
    return { ok: true, pool: isPlainObject(parsed) ? parsed : null }
  } catch {
    return { ok: true, pool: null, corrupted: true }
  }
}

// ---------- 撞名口径 ----------

// 名字比较口径与副本名同:去首尾空白、不区分大小写、全半角不折叠
const nameKey = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')

const postValuesOf = (AST) => {
  const arrayNode = AST?.members?.find((member) => member.key === 'tasks')?.value
  if (arrayNode === undefined || arrayNode.type !== 'array') return []
  return arrayNode.items.map((node) => toPlain(node))
}

const toPlain = (node) => {
  if (node.type === 'object') {
    const out = {}
    for (const member of node.members) out[member.key] = toPlain(member.value)
    return out
  }
  if (node.type === 'array') return node.items.map((item) => toPlain(item))
  return node.value
}

// ---------- 任务身份与残留 ----------

// 一条任务的身份:名字口径 + 语义配对键。label 不在语义键里,改名与改内容才分得开(L126)
const identityOfTask = (task) => ({ name: nameKey(task?.label), semantic: semanticKeyOfTask(task) })
const identityOfConfig = (config) => ({ name: nameKey(config.label), semantic: semanticKeyOfConfig(config) })

/**
 * 残留识别(L272):每一条将要生成的任务都已存在、语义配得上、且这个名字在任务文件里只出现一次。
 * 返回 { allPresent, allMissing, mismatched, accepted }
 */
export const detectResidual = (tasks, planned) => {
  const mismatched = []
  const accepted = new Set()
  let allPresent = planned.length > 0
  let allMissing = true
  for (const item of planned) {
    const wanted = identityOfConfig(item.config)
    const same = tasks.filter((task) => nameKey(task.label) === wanted.name)
    if (same.length === 0) {
      allPresent = false
      continue
    }
    allMissing = false
    if (same.length > 1 || semanticKeyOfTask(same[0]) !== wanted.semantic) {
      allPresent = false
      mismatched.push(item.label)
      continue
    }
    accepted.add(item.label)
  }
  return { allPresent, allMissing, mismatched, accepted }
}

// 迁移产物撞名(L291):与任务文件里已有的任何任务重名就算,不论 digest;残留认下来的不算
const tasksCollisionOf = (tasks, planned, accepted = new Set()) => {
  const names = new Set()
  for (const task of tasks) {
    if (typeof task?.label !== 'string') continue
    if (accepted.has(task.label)) continue
    names.add(nameKey(task.label))
  }
  const collisions = []
  for (const item of planned) {
    if (names.has(nameKey(item.label)) === false) continue
    collisions.push({ label: item.label, where: 'tasks', configId: item.configId })
  }
  return collisions.length > 0 ? collisions : null
}

// 旧文件内部两条配置同名(L291)
const legacyCollisionOf = (planned) => {
  const seen = new Map()
  const collisions = []
  for (const item of planned) {
    const key = nameKey(item.label)
    if (seen.has(key)) {
      collisions.push({ label: item.label, where: 'legacy', configId: item.configId })
      continue
    }
    seen.set(key, item.configId)
  }
  return collisions.length > 0 ? collisions : null
}

// ---------- 迁移记录 ----------

export const MIGRATION_MISMATCH_DETAIL = '迁移记录与磁盘上的文件对不上'
const MIGRATION_KEYS = Object.freeze(['sourceFingerprint', 'completedAt', 'globalIds'])

/**
 * 判定 migration 记录该怎么做。返回
 *   { ok:true, record, patch:{clearGlobalIds?, fingerprint?}, ignore:boolean, working:boolean }
 *   { ok:false, reason:'migration-failed', detail }
 * 判定只看记录自相矛盾,不看旧文件此刻在不在(D-254、L292)。
 */
export function patchMigrationRecord({ raw, ledgerEmpty, legacyFingerprint }) {
  const isRecord = isPlainObject(raw) && MIGRATION_KEYS.every((key) => key in raw)
  if (isRecord === false) return { ok: true, record: null, patch: {}, ignore: false, working: true }
  const { sourceFingerprint, completedAt, globalIds } = raw
  const fingerprintOk = sourceFingerprint === null || typeof sourceFingerprint === 'string'
  if (fingerprintOk === false || typeof completedAt !== 'string' || Array.isArray(globalIds) === false) {
    return { ok: true, record: null, patch: {}, ignore: false, working: true }
  }
  if (globalIds.every((id) => typeof id === 'string') === false) {
    return { ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL }
  }
  const record = { sourceFingerprint, completedAt, globalIds: [...globalIds] }
  // globalIds 非空:迁过但第三步没走完,补建后清空(L274、L297)
  if (globalIds.length > 0) return { ok: true, record, patch: {}, ignore: false, working: false }
  // 空指纹:上次看的时候没有旧文件。之后旧文件出现了怎么处置只看账本(L293-L295)
  if (sourceFingerprint === null && legacyFingerprint !== null) {
    if (ledgerEmpty === false) {
      return { ok: true, record, patch: { fingerprint: legacyFingerprint }, ignore: true, working: false }
    }
    return { ok: true, record, patch: {}, ignore: false, working: true }
  }
  // 旧文件此刻还在且内容与记录里的指纹不同:只提示忽略,不重迁移(L292)
  const ignore = legacyFingerprint !== null && sourceFingerprint !== null && legacyFingerprint !== sourceFingerprint
  return { ok: true, record, patch: {}, ignore, working: false }
}

// ---------- 旧配置 → 新配置 ----------

/**
 * 一条旧配置转换成一条新账本配置(L253-L267、L285)。
 * 返回
 *   { config, degraded:[{code,message}], dropped:[...], placeholder, placeholderReason, originalType, sdkId, targetSpec }
 * 降级不跳过:跳过会让这条旧记录变孤儿,而迁移指纹已经补上,以后不会再重试(L285)。
 */
export function convertLegacyConfiguration({ entry, takenIds, order, index, runtimePool }) {
  const degraded = []
  const dropped = []
  // 旧 configurations 与规范格 configs 的字段名不同,语义相同:归一后再走同一条流程
  const source = { ...entry, run: entry.run !== undefined ? entry.run : commandSpecOf(entry) }

  // ID:沿用旧 id;缺失或形状不合法才生成新的,并避开已占用的 ID(L253)
  const rawId = typeof entry.id === 'string' ? entry.id : typeof entry.configId === 'string' ? entry.configId : ''
  const idOk = rawId !== '' && validateConfigId(rawId).ok === true
  const configId = idOk ? rawId : generateStableConfigId({ legacyId: rawId, label: entry.name, takenIds })

  // label:缺失或空串用 id 当显示名,详情说明「旧配置缺少名称」(L285)
  const rawLabel = trimmed(entry.label) !== '' ? trimmed(entry.label) : trimmed(entry.name)
  const label = rawLabel !== '' ? rawLabel : configId
  if (rawLabel === '') degraded.push({ code: 'label-missing', message: '旧配置缺少名称' })

  // 命令:结构化命令原样,shellCommand 就是命令行本身
  const command = describeLegacyCommand(source.run)
  if (command.ok === false) degraded.push({ code: 'command-missing', message: '旧配置缺少启动命令' })

  // 工作目录:旧缺省值就是工作区根;写成省略,而不是把值改写成某个占位表达式(L129)
  const cwd = legacyCwdOf(entry.cwd !== undefined ? entry.cwd : entry.options?.cwd)
  const env = legacyEnvOf(entry.env !== undefined ? entry.env : entry.options?.env)
  const options = {}
  if (cwd !== null) options.cwd = cwd
  if (Object.keys(env).length > 0) options.env = env

  const build = legacyBuildOf(source.build, degraded, dropped)
  const beforeRun = legacyBeforeRunOf(source.beforeRun, dropped)

  // 目标:旧 environment.kind 与新目标类型同名,一对一(L252)
  const environment = describeLegacyEnvironment(source.environment)
  // 旧配置上的 type 是进程类型(process/shell 之类,与目标无关);
  // 只有写在本轮目标结构里的 type(environment.type)才参与目标类型判定
  const declaredType = isPlainObject(source.environment) ? trimmed(source.environment.type) : ''
  const typeKnown = declaredType === '' || TARGET_TYPES.includes(declaredType)
  const placeholder = environment.ok === false || typeKnown === false
  const placeholderReason = placeholder
    ? environment.ok === false
      ? environment.reason
      : 'target-type-unknown'
    : null
  const originalType = placeholder
    ? declaredType !== ''
      ? declaredType
      : trimmed(source.environment?.kind) !== ''
        ? trimmed(source.environment?.kind)
        : null
    : null
  if (placeholder === false) dropped.push(...environment.dropped)

  // 运行库:旧 runtime 是运行库池里的条目 id,按 id 查出真实路径(L267)
  const runtime = legacyRuntimeOf(source.runtime, runtimePool, typeKnown === false ? null : environment, dropped)
  const targetSpec = placeholder ? null : targetSpecOf({ environment, runtime, entry: source })

  const config = {
    configId,
    label,
    taskLabel: typeof entry.taskLabel === 'string' && entry.taskLabel !== '' ? entry.taskLabel : null,
    command: command.ok === true ? command.command : '',
    args: command.ok === true ? command.args : [],
    options,
    group: legacyGroupOf(entry.group),
    hidden: entry.hidden === true,
    order: Number.isInteger(entry.order) ? entry.order : order,
    targetId: null,
    envVars: {},
    sdkId: null,
    build,
    beforeRun,
  }
  void index
  return {
    config,
    degraded,
    dropped,
    placeholder,
    placeholderReason,
    originalType,
    runtime,
    environment,
    targetSpec,
    // 旧文件里被忽略的字段(L267、L299):如实报告,不静默
    ignored: ignoredLegacyFieldsOf(source),
  }
}

// 规范格的执行字段 → 旧格式的命令形状,供同一条转换流程消费
const commandSpecOf = (entry) =>
  typeof entry.command === 'string'
    ? { command: entry.command, args: Array.isArray(entry.args) ? entry.args : [] }
    : entry.command

const legacyCwdOf = (raw) => {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '') return null
  // 旧缺省值是 `${workspace}`,等价的还有 `${workspaceFolder}`
  if (text === '${workspace}' || text === '${workspaceFolder}') return null
  return text
}

const legacyEnvOf = (raw) => {
  if (isPlainObject(raw) === false) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = String(value)
  }
  return out
}

const legacyGroupOf = (raw) => (typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null)

const legacyBuildOf = (raw, degraded, dropped) => {
  if (isPlainObject(raw) === false) return null
  const command = trimmed(raw.command)
  if (command === '') {
    degraded.push({ code: 'build-command-missing', message: '旧配置的构建步骤缺少命令,已略过该步骤' })
    return null
  }
  const build = { command, args: Array.isArray(raw.args) ? raw.args.filter((item) => typeof item === 'string') : [] }
  const cwd = legacyCwdOf(raw.cwd)
  if (cwd !== null) build.cwd = cwd
  if (Number.isInteger(raw.timeoutMs) && raw.timeoutMs > 0) build.timeoutMs = raw.timeoutMs
  if (Array.isArray(raw.outputs) && raw.outputs.length > 0) {
    dropped.push({ field: 'build.outputs', value: raw.outputs, reason: '新架构里构建产物只作为日志,没有产物声明字段' })
  }
  if (raw.continueOnError === true) {
    dropped.push({ field: 'build.continueOnError', value: true, reason: '新架构里构建失败必须阻断启动,不允许继续' })
  }
  return normalizeBuild(build)
}

const legacyBeforeRunOf = (raw, dropped) => {
  if (Array.isArray(raw) === false) return []
  const list = []
  for (const item of raw) {
    if (isPlainObject(item) === false) continue
    const command = trimmed(item.command)
    if (command === '') {
      dropped.push({ field: 'beforeRun.command', value: item, reason: '前置命令没有命令文本,无法迁移' })
      continue
    }
    list.push(commandLineOf({ command, args: Array.isArray(item.args) ? item.args : [] }))
    if (trimmed(item.cwd) !== '') {
      dropped.push({ field: 'beforeRun.cwd', value: item.cwd, reason: '前置命令统一在配置的工作目录里执行,新字段不带各自的 cwd' })
    }
    if (Number.isInteger(item.timeoutMs) && item.timeoutMs > 0) {
      dropped.push({ field: 'beforeRun.timeoutMs', value: item.timeoutMs, reason: '前置命令的超时由实现契约固定,不可按条配置' })
    }
  }
  return list
}

// 旧配置里本版不再消费的字段(L267、L299):instanceLimit 忽略,备份里保持原样
const IGNORED_LEGACY_FIELDS = Object.freeze(['instanceLimit', 'type', 'readyPattern', 'isService', 'mainClass', 'stopSignal', 'version'])
const ignoredLegacyFieldsOf = (entry) => IGNORED_LEGACY_FIELDS.filter((field) => entry[field] !== undefined)

// 旧 runtime 解析:只在 local 目标上生效;其它目标的工具链来自目标自身环境(L308)
const legacyRuntimeOf = (raw, runtimePool, environment, dropped) => {
  const runtimeId = trimmed(raw)
  if (runtimeId === '') return { runtimeId: '', binDir: '', entry: null, missing: false }
  if (environment === null || environment.ok === false || environment.type !== 'local') {
    dropped.push({ field: 'runtime', value: raw, reason: 'WSL 与 Docker 目标使用承载环境里的工具链,本机运行库不参与' })
    return { runtimeId, binDir: '', entry: null, missing: false }
  }
  const entry = runtimeEntryOf(runtimePool, runtimeId)
  if (entry === null) {
    dropped.push({ field: 'runtime', value: raw, reason: `旧运行库池里没有 id 为 ${runtimeId} 的条目` })
    return { runtimeId, binDir: '', entry: null, missing: true }
  }
  return { runtimeId, binDir: entry.path, entry, missing: false }
}

// 目标参数:本地目标绑定 SDK,其余目标自带承载参数
const targetSpecOf = ({ environment, runtime, entry }) => {
  const params = { ...(environment?.params ?? {}) }
  const type = environment?.type ?? 'local'
  if (type === 'local') params.sdkId = sdkIdOf(runtime.binDir)
  const name = environment?.name ?? localTargetNameOf(entry, runtime)
  return { type, params, name }
}

const localTargetNameOf = (entry, runtime) => {
  const base = trimmed(entry.name) !== '' ? trimmed(entry.name) : trimmed(entry.id) !== '' ? trimmed(entry.id) : '本机'
  if (runtime.binDir === '') return `${base} (本机)`
  return `${base} (${runtime.runtimeId !== '' ? runtime.runtimeId : '本机'})`
}

/**
 * ID 生成:只由「旧 id + label + 已占用集合里的下一个可用序号」决定,同一份输入在任何机器上重算一致。
 * 形状沿用适配器自己的 configId 规则。
 */
export function generateStableConfigId({ legacyId, label, takenIds }) {
  const seed = trimmed(legacyId) !== '' ? trimmed(legacyId) : trimmed(label) !== '' ? trimmed(label) : 'config'
  const generated = generateConfigId(seed, { taken: new Set(takenIds) })
  const base = typeof generated === 'string' ? generated : generated.configId
  if (validateConfigId(base).ok === true) return base
  const fallback = generateConfigId('config', { taken: new Set(takenIds) })
  return typeof fallback === 'string' ? fallback : fallback.configId
}

// ---------- 规范格(L285):configs 是与账本同形的数组 ----------

/**
 * 规范格的 configs 数组按与旧格式完全相同的流程收敛:字段级校验 → 降级 → 目标/SDK 构建 → 残留/撞名。
 * 返回 { ok:true, list } 或 { ok:false, detail }
 */
export function canonicalConfigsOf(entries, { takenIds = [], runtimePool = null } = {}) {
  const planned = []
  const taken = new Set(takenIds)
  for (const [index, entry] of entries.entries()) {
    if (isPlainObject(entry) === false) return { ok: false, detail: `configs[${index}] 不是对象` }
    const converted = convertLegacyConfiguration({ entry, takenIds: taken, order: index, index, runtimePool })
    taken.add(converted.config.configId)
    // 字段级问题一律降级并报告,不整份失败:整份拒绝会让用户连一条配置都拿不到(L285)
    planned.push({ ...converted, entry, configId: converted.config.configId, label: converted.config.label })
  }
  return { ok: true, list: planned }
}

// ---------- 目标与 SDK 候选 ----------

// local 目标绑定 SDK:目标 ID 与 SDK 引用一起定,二者必须同时存在
const withWorkspaceOf = (planItem, workspace) => {
  const spec = planItem.targetSpec
  if (spec === null) return { target: null, sdk: null }
  const target = normalizeTarget({ targetId: targetIdOf(spec.type, withWorkspaceParams(spec, workspace)), type: spec.type, name: spec.name, ...spec.params })
  const sdk = spec.type !== 'local'
    ? null
    : {
        sdkId: spec.params.sdkId,
        type: 'generic',
        name: sdkNameOf(planItem.runtime.runtimeId, planItem.runtime.binDir),
        binDir: normalizeSdkPath(planItem.runtime.binDir),
        env: {},
        isDefault: false,
        source: 'manual',
      }
  return { target, sdk }
}

// WSL/容器目标的 cwd 落在目标内;本地目标没有 cwd 参数
const withWorkspaceParams = (spec) => {
  if (spec.type === 'local') return spec.params
  return spec.params
}

/**
 * 按现有全局设置解析每条配置的目标与 SDK。
 * 返回 { candidates:[{targetId,sdkId,target,sdk,configId}], failed:[...] }
 * failed 是「算得出来但全局里已有同 ID 异参数的条目」或「类型不认识」:迁移为占位,不写全局
 */
const resolveTargetsOf = (planned, settings, workspace, holderIds) => {
  const candidates = []
  const failed = []
  const targets = Array.isArray(settings?.targets) ? settings.targets : []
  const sdks = Array.isArray(settings?.sdks) ? settings.sdks : []
  // 用户手动指定了 targetId/sdkId 的占位引用(holderIds)不产生候选
  for (const item of planned) {
    if (holderIds.has(item.configId)) {
      failed.push({ configId: item.configId, reason: 'target-type-unknown', originalType: item.originalType })
      continue
    }
    if (item.targetSpec === null) {
      const reason = item.placeholderReason ?? 'target-type-unknown'
      failed.push({ configId: item.configId, reason, originalType: item.originalType })
      continue
    }
    const { target, sdk } = withWorkspaceOf(item, workspace)
    if (target === null || normalizeTarget(target) === null) {
      failed.push({ configId: item.configId, reason: 'target-type-unknown', originalType: item.originalType })
      continue
    }
    const existingTarget = targets.find((entry) => entry.targetId === target.targetId)
    if (existingTarget !== undefined && sameTargetParams(existingTarget, target) === false) {
      // 参数与现有条目不一致:不复用也不覆盖,迁移为占位(L264)
      failed.push({ configId: item.configId, reason: 'target-id-conflict', originalType: item.originalType })
      continue
    }
    let sdkEntry = null
    if (sdk !== null) {
      const existingSdk = sdks.find((entry) => entry.sdkId === sdk.sdkId)
      if (existingSdk !== undefined && sameSdkBin(existingSdk, sdk) === false) {
        failed.push({ configId: item.configId, reason: 'sdk-id-conflict', originalType: item.originalType })
        continue
      }
      sdkEntry = existingSdk ?? sdk
    }
    candidates.push({
      targetId: target.targetId,
      sdkId: sdkEntry === null ? null : sdkEntry.sdkId,
      target,
      sdk: sdkEntry,
      configId: item.configId,
      existing: { target: existingTarget !== undefined, sdk: sdk !== null && sdks.some((entry) => entry.sdkId === sdk.sdkId) },
    })
  }
  return { candidates, failed }
}

const targetParamKeys = (target) => Object.keys(target ?? {}).filter((key) => key !== 'targetId' && key !== 'type' && key !== 'name')
const sameTargetParams = (a, b) => {
  const keys = new Set([...targetParamKeys(a), ...targetParamKeys(b)])
  for (const key of keys) {
    if (JSON.stringify(a?.[key] ?? null) !== JSON.stringify(b?.[key] ?? null)) return false
  }
  return true
}
const sameSdkBin = (a, b) => normalizeSdkPath(a?.binDir) === normalizeSdkPath(b?.binDir)

// ---------- 决策层 ----------

/**
 * 迁移决策。输入全部是已读出的字节与设置,不做 IO、不写盘。
 * action 取值:none / migrated / supplement-only / migration-record / fingerprint-only /
 *   backfill-globals / failed / store-corrupted
 */
export function planMigration(input) {
  const { legacy, supplement, tasks, settings, workspace, runtimePool = null, currentConfigs = [], orphanIds = [] } = input
  const now = input.now ?? defaultNow
  const legacyFingerprint = legacy.exists ? legacy.fingerprint : null

  // 步骤 1-4:两个现有文件的损坏先于迁移判定(L212-L223)。判不出可信账本就不谈迁移
  const ledgerState = supplementStateOf(supplement)
  if (ledgerState.action !== null) {
    return {
      ...ledgerState,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: legacy.exists, migrated: false },
    }
  }

  const ledger = ledgerState.ledger
  const ledgerEmpty = (ledger.configs ?? []).length === 0
  const patched = patchMigrationRecord({ raw: ledger.migration ?? null, ledgerEmpty, legacyFingerprint })
  if (patched.ok === false) {
    return { action: 'failed', reason: patched.reason, detail: patched.detail, legacy: { exists: legacy.exists, migrated: false } }
  }

  // 步骤 5:两个文件都可信,才做迁移判定。记录在:补建 → 补指纹 → 无动作
  if (patched.record !== null && patched.working === false) {
    const record = patched.record
    const base = { legacy: { exists: legacy.exists, migrated: true, ignored: patched.ignore === true }, record }
    if (record.globalIds.length > 0) {
      return { ...base, action: 'backfill-globals', globalIds: record.globalIds, patch: patched.patch }
    }
    if (patched.patch.fingerprint !== undefined) return { ...base, action: 'fingerprint-only', patch: patched.patch }
    return { ...base, action: 'none', patch: patched.patch }
  }

  const pending = { exists: legacy.exists, migrated: false }
  if (legacy.exists === false && ledgerEmpty) return { action: 'none', legacy: pending }

  // 账本可信之后先看 tasks.json(L219 第 4 步)再做迁移判定(第 5 步):
  // 文件级损坏与迁移失败同时成立时报文件级损坏(L223)
  if (tasks.missing === false && tasks.syntaxError !== null) {
    return { action: 'failed', reason: tasks.syntaxError, detail: tasks.syntaxError, legacy: pending }
  }
  const posts = tasks.missing ? null : parseTasksText(tasks.text ?? '')
  if (posts !== null && posts.ok === false) {
    return { action: 'failed', reason: 'syntax-error', detail: posts.message, legacy: pending }
  }
  const postTasks = posts === null ? [] : Array.isArray(posts.value?.tasks) ? posts.value.tasks : null
  if (posts !== null && postTasks === null) {
    return { action: 'failed', reason: 'shape-invalid', detail: 'tasks.json 的 tasks 必须是数组', legacy: pending }
  }

  // 补迁移记录也是写盘，不能等写完后再由工作区对账发现首条同名任务不属于原配置。
  const label = ledgerEmpty ? null : labelCollision(ledger.configs, postTasks)
  if (label !== null) {
    return { action: 'failed', reason: 'migration-collision', detail: label, legacy: pending }
  }
  if (legacy.exists === false) {
    const seed = { sourceFingerprint: null, completedAt: now(), globalIds: [] }
    return { action: 'migration-record', seed, legacy: pending }
  }

  const document = readLegacyDocument(legacy.text)
  if (document.kind === 'invalid') {
    return {
      action: 'failed',
      reason: 'migration-failed',
      detail: document.message,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }
  const entries = legacyEntriesOf(document)
  if (entries.ok === false) {
    return {
      action: 'failed',
      reason: 'migration-failed',
      detail: entries.detail,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }

  // 全局设置损坏:先判是否需要迁移(L83)。不需要就照常返回 none,已迁移的用户不受影响
  const needsGlobalWrite = entries.list.length > 0
  if (settings.ok === false && needsGlobalWrite) {
    return {
      action: 'store-corrupted',
      reason: 'settings-corrupted',
      settingsReason: settings.reason ?? 'settings-corrupted',
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }

  // 规范格与旧格式走同一套收敛:字段校验 → 降级 → 目标/SDK → 残留/撞名
  const plannedResult = entries.source === 'configs'
    ? canonicalConfigsOf(entries.list, { takenIds: [...currentConfigs, ...orphanIds], runtimePool })
    : planLegacyConfigs({
        entries: entries.list,
        workspace,
        runtimePool,
        takenIds: [...currentConfigs, ...orphanIds],
        currentConfigs,
        groups: ledger.groups ?? [],
      })
  if (plannedResult.ok === false) {
    return {
      action: 'failed',
      reason: 'migration-failed',
      detail: plannedResult.detail,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }
  const planned = plannedResult.list

  // 残留识别(L272、L281):任务文件里已有本模块上次写出、与旧配置逐条对得上的任务,就只补补充文件。
  // 只在「账本里还没有配置」时成立——账本已有配置说明这个工作区在正常使用,
  // 旧文件里的配置是新配的,不是上次迁移的残留;那时光凭任务同名不能认定残留。
  const seq = (supplement.missing ? 0 : (ledger.txn?.seq ?? 0)) + 1
  const residual = ledgerEmpty && postTasks !== null ? detectResidual(postTasks, planned) : null
  const accepted = residual === null ? new Set() : residual.accepted
  if (residual !== null && residual.allPresent === true) {
    const resolved = resolveTargetsOf(planned, settings.ok === true ? settings.settings : null, workspace, new Set())
    return {
      action: 'supplement-only',
      planned,
      accepted,
      seq,
      tasksDigest: tasksFingerprintOf(postTasks),
      configsDigest: configsDigestOf(planned, ledger.groups ?? []),
      fingerprint: legacy.fingerprint,
      resolved,
      legacy: { exists: true, migrated: true },
    }
  }
  // 账本为空而任务文件里已经有一部分本模块写出的任务:先做撞名判定(L291),再判「任务与旧配置对不上」。
  // 顺序不能反:同名但内容不同的用户任务既不是残留,也不是「上次迁移中断」——它是撞名,
  // 先报中断会把用户的真实处境说错,恢复指引也跟着错(该去 VS Code 改名,而不是重试迁移)
  const collisionEarly = legacyCollisionOf(planned) ?? tasksCollisionOf(postTasks ?? [], planned, accepted)
  if (collisionEarly !== null) {
    return {
      action: 'failed',
      reason: 'migration-collision',
      collisions: collisionEarly,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }
  if (residual !== null && residual.allPresent === false && residual.allMissing === false) {
    return {
      action: 'failed',
      reason: 'migration-failed',
      detail: '上次迁移中断,tasks.json 里的任务与旧配置对不上',
      residualTasks: residual.mismatched,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }

  // 残留识别之后才做撞名判定(L291):旧文件内部同名,或与任务文件里已有的任务同名
  const collision = legacyCollisionOf(planned) ?? tasksCollisionOf(postTasks ?? [], planned, accepted)
  if (collision !== null) {
    return {
      action: 'failed',
      reason: 'migration-collision',
      collisions: collision,
      legacyPath: legacyPathOf(workspace),
      legacy: { exists: true, migrated: false },
    }
  }

  const text = mergedTasksText({ tasks, planned, postTasks })
  if (text.ok === false) {
    return { action: 'failed', reason: text.reason, detail: text.detail, legacy: { exists: true, migrated: false } }
  }
  const resolved = resolveTargetsOf(planned, settings.ok === true ? settings.settings : null, workspace, new Set())
  return {
    action: 'migrated',
    working: patched.record !== null,
    planned,
    accepted,
    seq,
    fingerprint: legacy.fingerprint,
    tasksText: text.text,
    tasksDigest: tasksFingerprintOf(parseTaskList(text.text)),
    configsDigest: configsDigestOf(planned, []),
    resolved,
    legacy: { exists: true, migrated: true },
    alreadyMigrated: patched.record !== null,
  }
}

// 补充文件的状态:readSupplement 已判完形状与专用原因,这里只补本轮要求的几条
const supplementStateOf = (supplement) => {
  if (supplement.missing === true) return { action: null, ledger: emptyLedger() }
  if (supplement.ok === false) {
    return { action: 'failed', reason: supplement.reason, detail: supplement.detail ?? null }
  }
  return { action: null, ledger: supplement.ledger }
}

// 旧格式与规范格共用的「一条条收敛成 planned」
const planLegacyConfigs = ({ entries, workspace, runtimePool, takenIds, currentConfigs, groups }) => {
  const planned = []
  const taken = new Set(takenIds)
  let order = defaultOrderFor({ configs: currentConfigs, groups }) ?? 0
  for (const [index, entry] of entries.entries()) {
    const converted = convertLegacyConfiguration({ entry, takenIds: taken, order, index, runtimePool })
    taken.add(converted.config.configId)
    order += 1
    planned.push({ ...converted, configId: converted.config.configId, label: converted.config.label })
  }
  void workspace
  return { ok: true, list: planned }
}

const configsDigestOf = (planned, groups) =>
  configsFingerprintOf({ configs: planned.map((item) => item.config), groups })

const parseTaskList = (text) => {
  const parsed = parseTasksText(text)
  return parsed.ok === true && Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : []
}

/**
 * 写任务文件的文本:既有任务与块外字节原样保留,只把缺的任务追加到末尾(L253)。
 * 任务文件不存在时按账本书写顺序从头生成;存在但读不懂时绝不覆盖(L219、L272)。
 * 返回 { ok:true, text, created } 或 { ok:false, reason, detail }
 */
const mergedTasksText = ({ tasks, planned }) => {
  const configs = planned.map((item) => item.config)
  if (tasks.missing === true) {
    const bodies = configs.map((config) => indentBlock(taskTextFor(taskOfConfig(config)), '    '))
    const lines = ['{', '  "version": "2.0.0",', '  "tasks": [', bodies.join(',\n'), '  ]', '}', '']
    return { ok: true, text: lines.join('\n'), created: true }
  }
  if (tasks.syntaxError !== null) {
    return { ok: false, reason: 'syntax-error', detail: 'tasks.json 解析不了,迁移不覆盖用户文件' }
  }
  const present = new Set(parseTaskList(tasks.text).map((task) => nameKey(task.label)))
  let text = tasks.text
  for (const config of configs) {
    if (present.has(nameKey(taskOfConfig(config).label))) continue
    const appended = appendTask(text, taskTextFor(taskOfConfig(config)))
    if (appended === null) {
      return { ok: false, reason: 'shape-invalid', detail: 'tasks.json 没有可追加的 tasks 数组,迁移不覆盖用户文件' }
    }
    text = appended
  }
  return { ok: true, text, created: false }
}

/**
 * 一条任务对象的文本形态:缩进跟随文件格式。
 * 与 tasks-writer 的差别只在 cwd/env——这里按共享投影的省略规则写,
 * 用户没声明的键不出现,而不是替换成 `${workspaceFolder}`。
 */
const indentBlock = (text, indent) => text.split('\n').map((line) => (line === '' ? line : indent + line)).join('\n')

const taskTextFor = (task, indent = '  ') => {
  const two = indent + indent
  const args = (task.args ?? []).map((item) => JSON.stringify(String(item))).join(', ')
  const options = task.options ?? {}
  const lines = ['{', `${indent}"label": ${JSON.stringify(task.label)},`, `${indent}"type": "process",`]
  lines.push(`${indent}"command": ${JSON.stringify(task.command ?? '')},`)
  lines.push(`${indent}"args": [${args}],`)
  if (Object.keys(options).length === 0) {
    lines.push(`${indent}"options": {}`)
  } else {
    lines.push(`${indent}"options": {`)
    const entries = Object.entries(options)
    for (const [index, [key, value]] of entries.entries()) {
      const comma = index === entries.length - 1 ? '' : ','
      const rendered = key === 'env'
        ? `{${Object.entries(value).map(([name, item]) => `${JSON.stringify(name)}: ${JSON.stringify(String(item))}`).join(', ')}}`
        : JSON.stringify(value)
      lines.push(`${two}${JSON.stringify(key)}: ${rendered}${comma}`)
    }
    lines.push(`${indent}}`)
  }
  lines.push('}')
  return lines.join('\n')
}

/**
 * 只改一个字段的写回:在原文的字节跨度上替换,其它字节(缩进、键序、注释、换行)一个不动(L274)。
 * 找不到可定位的字段时返回 { ok:false }:宁可不写,也不整份重排用户的文件。
 */
export const rewriteFieldSpan = ({ text, path, value }) => {
  const parsed = parseTasksText(text)
  if (parsed.ok === false) return { ok: false, reason: parsed.reason, detail: parsed.message }
  let node = parsed.ast
  for (const [index, key] of path.entries()) {
    if (node?.type !== 'object') return { ok: false, reason: 'shape-invalid', detail: `定位不到字段 ${path.join('.')}` }
    const member = node.members.find((item) => item.key === key)
    if (member === undefined) return { ok: false, reason: 'shape-invalid', detail: `定位不到字段 ${path.join('.')}` }
    if (index === path.length - 1) {
      return { ok: true, text: `${text.slice(0, member.value.start)}${JSON.stringify(value)}${text.slice(member.value.end)}` }
    }
    node = member.value
  }
  return { ok: false, reason: 'shape-invalid', detail: `定位不到字段 ${path.join('.')}` }
}

const defaultNow = () => new Date().toISOString()

// ---------- 执行层 ----------

const defaultIo = () => ({ readFile, mkdir, writeFile, rename, rm, copyFile, link, open })

/**
 * 迁移一个工作区。调用方负责持有工作区写入锁(与普通保存同一把)。
 *
 * 依赖注入:
 *   workspace / dataDir            必填
 *   settingsStore                  全局设置的写入器(先查后建,自带全局设置写入锁)。迁移不绕过它
 *   runtimePoolPath                旧运行库池路径(旧实现为 `<DSH_HOME>/run/runtimes.json`);null 表示没有池
 *   io                             测试注入故障用
 *   now / platform                 可选
 *   currentConfigs / orphanIds     现存配置与未清理记录的 configId 来源
 *   crashAt                        测试注入崩溃点
 *
 * 返回结构化结果,不抛错。ok:false 时两个工作区文件一个字节都没动。
 */
export async function migrateWorkspace(options) {
  const {
    workspace,
    dataDir,
    crashAt = null,
    now = defaultNow,
    settingsStore = null,
    runtimePoolPath = null,
    currentConfigs = [],
    orphanIds = [],
  } = options
  const io = { ...defaultIo(), ...(options.io ?? {}) }

  // .vscode 位置不能当目录用:先判,不成立就不读任何文件(L214)
  const dirIssue = await vscodeDirIssue(workspace, io)
  if (dirIssue !== null) {
    return { ok: false, reason: 'storage-path-invalid', detail: dirIssue, workspace, legacyPath: legacyPathOf(workspace) }
  }

  const legacyText = await readTextOrNull(io, legacyPathOf(workspace))
  if (typeof legacyText === 'string' && legacyText !== '' ? false : legacyText === undefined) {
    return { ok: false, reason: 'storage-path-invalid', detail: '读不了旧配置文件' }
  }
  const legacy = {
    exists: typeof legacyText === 'string',
    text: typeof legacyText === 'string' ? legacyText : null,
    fingerprint: typeof legacyText === 'string' ? sha256Of(legacyText) : null,
  }
  const supplement = await readSupplementState(workspace, io)
  const tasks = await readTasksState(workspace, io)
  const settings = await readSettings(dataDir)
  const runtimePool = runtimePoolPath === null ? null : readRuntimePool(await readTextOrNull(io, runtimePoolPath) ?? '').pool

  const plan = planMigration({
    legacy,
    supplement,
    tasks,
    settings: { ok: settings.ok, reason: settings.reason, settings: settings.settings },
    workspace,
    runtimePool,
    currentConfigs,
    orphanIds,
    now,
  })

  const base = {
    workspace,
    legacyPath: legacyPathOf(workspace),
    legacy: plan.legacy ?? { exists: legacy.exists, migrated: false },
    postWrites: [],
    degraded: flattenPlanned(plan.planned, 'degraded'),
    dropped: flattenPlanned(plan.planned, 'dropped'),
    placeholders: placeholdersOf(plan),
    ...(Array.isArray(plan.collisions) ? { collisions: plan.collisions } : {}),
    ...(Array.isArray(plan.residualTasks) ? { residualTasks: plan.residualTasks } : {}),
    ...(Array.isArray(plan.globalIds) ? { globalIds: plan.globalIds } : {}),
  }

  if (plan.action === 'none') {
    return { ...base, ok: true, action: 'none', migration: supplement.ledger?.migration ?? null }
  }
  if (plan.action === 'migration-record') {
    // 只补 migration 记录:已有账本的配置、分组、退役集、txn 一律原样保留,不重建
    const ledger = supplement.ledger ?? emptyLedger()
    const next = { ...ledger, migration: plan.seed }
    const written = await writeLedger(workspace, next, io, tasks.text)
    if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail }
    return { ...base, ok: true, action: 'migration-record', migration: plan.seed }
  }
  if (plan.action === 'fingerprint-only') {
    const next = { ...plan.record, sourceFingerprint: plan.patch.fingerprint }
    const written = await patchLedgerField({ workspace, supplement, io, path: ['migration', 'sourceFingerprint'], value: plan.patch.fingerprint })
    if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail }
    return { ...base, ok: true, action: 'fingerprint-only', migration: next, postWrites: ['migration-fingerprint'] }
  }
  if (plan.action === 'backfill-globals') {
    return await backfillGlobals({ workspace, dataDir, plan, supplement, io, settingsStore, base, runtimePoolPath })
  }
  if (plan.action === 'supplement-only') {
    return await supplementOnly({ workspace, plan, supplement, tasks, io, now, base, settingsStore })
  }
  if (plan.action === 'migrated') {
    return await fullMigration({ workspace, dataDir, plan, supplement, tasks, io, settingsStore, base, crashAt, now })
  }
  return { ...base, ok: false, reason: plan.reason, detail: plan.detail ?? null }
}

const flattenPlanned = (planned, field) => (Array.isArray(planned) === false)
  ? []
  : planned.flatMap((item) => (item[field] ?? []).map((entry) => ({ configId: item.configId, ...entry })))

const placeholdersOf = (plan) => {
  if (Array.isArray(plan?.resolved?.failed) === false) return []
  return plan.resolved.failed.map((item) => ({ configId: item.configId, reason: item.reason, originalType: item.originalType }))
}

// .vscode 这个位置能不能当目录读:不是目录、是符号链接都算
const vscodeDirIssue = async (workspace, io) => {
  const dir = vscodeDirOf(workspace)
  try {
    const { lstat, stat } = await import('node:fs/promises')
    const info = await lstat(dir)
    if (info.isSymbolicLink()) return '`.vscode` 是符号链接,不跟随'
    if (info.isDirectory() === false) return '`.vscode` 存在但不是目录'
    const real = await stat(dir)
    void real
    return null
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return String(error?.code ?? error)
  }
}

// 读文本;不存在返回 null;其它错误返回 undefined(与「不存在」区分开)
const readTextOrNull = async (io, file) => {
  try {
    return await io.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return undefined
  }
}

// 补充文件读取:一律走 ledger.readSupplement——它是账本形状的唯一校验器,
// 与保存路径、对账路径同一个口径。只有它说「没有新增要求」的账本才算可信
const readSupplementState = async (workspace, io) => {
  const file = supplementPathOf(workspace)
  const text = await readTextOrNull(io, file)
  if (text === null) return { ok: true, ledger: emptyLedger(), missing: true, text: null, value: null }
  if (text === undefined) return { ok: false, reason: 'storage-path-invalid', detail: '读不了补充文件' }
  const loaded = await readSupplement(workspace)
  if (loaded.ok === false) return { ok: false, reason: loaded.reason, detail: loaded.detail, missing: false, text }
  const parsed = parseTasksText(text)
  return {
    ok: true,
    ledger: { ...loaded.ledger, version: Number.isInteger(parsed.value?.version) ? parsed.value.version : SUPPLEMENT_VERSION },
    missing: false,
    text,
    value: parsed.ok === true ? parsed.value : null,
  }
}


const readTasksState = async (workspace, io) => {
  const file = tasksPathOf(workspace)
  const text = await readTextOrNull(io, file)
  if (text === null) return { missing: true, text: null, syntaxError: null }
  if (text === undefined) return { missing: false, text: null, syntaxError: 'storage-path-invalid' }
  const parsed = parseTasksText(text)
  return { missing: false, text, syntaxError: parsed.ok === true ? null : parsed.reason ?? 'syntax-error' }
}

const readSettings = async (dataDir) => {
  const { readSettings: readSettingsImpl } = await import('./settings.mjs')
  return readSettingsImpl(dataDir)
}

// 账本写盘:补充文件整份原子替换。txn 的 tasksDigest 按任务文件的语义指纹算,与保存路径同一事实源
const writeLedger = async (workspace, ledger, io, tasksText, seq) => {
  const file = supplementPathOf(workspace)
  const base = ledger.txn ?? (Number.isInteger(seq) ? { seq, tasksDigest: null, configsDigest: null } : null)
  const txn = base === null
    ? null
    : { ...base, tasksDigest: tasksText === null || tasksText === undefined ? null : tasksFingerprintOf(parseTaskList(tasksText)) }
  const next = { ...ledger, txn }
  return await atomicWrite(io, file, `${JSON.stringify(ledgerToDiskOf(next), null, 2)}\n`)
}

// 落盘形状:唯一 writer 在 ledger.ledgerToDisk(任务字段只写 configs[].task 副本,
// groups[].lastOrder 键一定在)。迁移不另算一套形状,否则同一份账本在迁移与保存两条路径下会长得不一样
const ledgerToDiskOf = (ledger) => ledgerToDisk(ledger)

// 一条配置的落盘形态:省略规则与第 3 节一致(cwd/env 有才写、false/空数组/null 省略)
const configToDiskOf = (config) => {
  const out = { configId: config.configId, label: config.label }
  if (typeof config.taskLabel === 'string' && config.taskLabel !== '') out.taskLabel = config.taskLabel
  out.command = config.command ?? ''
  const args = Array.isArray(config.args) ? config.args.map((item) => String(item)) : []
  if (args.length > 0) out.args = args
  const options = {}
  const cwd = config.options?.cwd
  if (typeof cwd === 'string' && cwd !== '') options.cwd = cwd
  const env = legacyEnvOf(config.options?.env)
  if (Object.keys(env).length > 0) options.env = env
  if (Object.keys(options).length > 0) out.options = options
  if (config.group !== null && config.group !== undefined) out.group = config.group
  if (config.hidden === true) out.hidden = true
  out.order = config.order ?? 0
  if (typeof config.targetId === 'string' && config.targetId !== '') out.targetId = config.targetId
  if (isPlainObject(config.envVars) && Object.keys(config.envVars).length > 0) out.envVars = config.envVars
  if (typeof config.sdkId === 'string' && config.sdkId !== '') out.sdkId = config.sdkId
  if (config.build !== null && config.build !== undefined) out.build = config.build
  if (Array.isArray(config.beforeRun) && config.beforeRun.length > 0) out.beforeRun = config.beforeRun
  return out
}

const atomicWrite = async (io, file, text) => {
  try {
    await io.mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await io.writeFile(tmp, text, 'utf8')
    await io.rename(tmp, file)
    return { ok: true, text }
  } catch (error) {
    return { ok: false, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
  }
}

// 只改一个字段:在原文跨度上替换后原子替换整份文件,其它字节原样(L274)
const patchLedgerField = async ({ workspace, supplement, io, path, value }) => {
  const file = supplementPathOf(workspace)
  const rewritten = rewriteFieldSpan({ text: supplement.text ?? '', path, value })
  if (rewritten.ok === false) return rewritten
  return await atomicWrite(io, file, rewritten.text)
}

/**
 * 只补补充文件(L281-L283):磁盘现有账本是权威,原样保留,只补 migration 记录与 txn。
 * 这是一次账本事务:seq 递增,两个指纹按磁盘内容算。
 */
const supplementOnly = async ({ workspace, plan, supplement, tasks, io, now, base, settingsStore }) => {
  const ledger = supplement.ledger ?? emptyLedger()
  const record = { sourceFingerprint: plan.fingerprint, completedAt: now(), globalIds: [] }
  const resolved = plan.resolved ?? { candidates: [], failed: [] }
  const configs = bindTargetsOf(plan.planned ?? [], resolved, ledger.configs ?? [])
  const groups = ledger.groups ?? []
  const next = {
    ...ledger,
    configs,
    groups,
    txn: {
      seq: plan.seq,
      state: TXN_STATE_COMMITTED,
      tasksDigest: tasksFingerprintOf(parseTaskList(tasks.text ?? '')),
      configsDigest: configsFingerprintOf({ configs, groups }),
    },
    migration: record,
  }
  const written = await writeLedger(workspace, next, io, tasks.text, plan.seq)
  if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail }
  const upserted = await upsertGlobals({ resolved, settingsStore })
  if (upserted.ok === false) return { ...base, ok: false, reason: upserted.reason, detail: upserted.detail }
  return { ...base, ok: true, action: 'supplement-only', migration: record, placeholders: resolved.failed.map(placeholderOf) }
}

const placeholderOf = (item) => ({ configId: item.configId, reason: item.reason, originalType: item.originalType })

/**
 * 补建 globalIds(L274、L297):按 ID 先查后建,已存在的复用。
 * 旧文件原件就是数据来源——校验源指纹后用旧文件复算候选,只补 pending ID 里的那些。
 * 旧源不存在或已改而仍有缺项:留 pending 按 L275 报告,不造条目、不清队列。
 */
const backfillGlobals = async ({ workspace, dataDir, plan, supplement, io, settingsStore, base, runtimePoolPath }) => {
  const ledger = supplement.ledger ?? emptyLedger()
  const settings = await readSettings(dataDir)
  if (settings.ok === false) {
    return { ...base, ok: false, reason: 'settings-corrupted', detail: settings.reason ?? 'settings-corrupted' }
  }
  const current = settings.settings
  const pending = [...new Set(plan.globalIds)]
  const present = new Set([...(current.targets ?? []).map((item) => item.targetId), ...(current.sdks ?? []).map((item) => item.sdkId)])
  const missing = pending.filter((id) => present.has(id) === false)
  if (missing.length === 0) {
    const cleared = { ...ledger.migration, globalIds: [] }
    const written = await patchLedgerField({ workspace, supplement, io, path: ['migration', 'globalIds'], value: [] })
    if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail }
    return { ...base, ok: true, action: 'backfill-globals', migration: cleared, postWrites: ['clear-global-ids'] }
  }

  // 复算候选:旧文件原件必须还在、且与记录里的指纹一致
  const legacyText = await readTextOrNull(io, legacyPathOf(workspace))
  if (typeof legacyText !== 'string') {
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, globalIds: missing }
  }
  if (sha256Of(legacyText) !== ledger.migration?.sourceFingerprint) {
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, globalIds: missing }
  }
  const document = readLegacyDocument(legacyText)
  const entries = document.kind === 'invalid' ? { ok: false } : legacyEntriesOf(document)
  if (entries.ok === false) {
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, globalIds: missing }
  }
  // 与首次迁移同一个运行库来源:调用方传入的池路径优先,缺省才用默认位置
  const runtimePool = readRuntimePool(await readTextOrNull(io, runtimePoolPath) ?? '').pool
  const plannedResult = entries.source === 'configs'
    ? canonicalConfigsOf(entries.list, { runtimePool })
    : planLegacyConfigs({ entries: entries.list, workspace, runtimePool, takenIds: [], currentConfigs: [], groups: [] })
  if (plannedResult.ok === false) {
    return { ...base, ok: false, reason: 'migration-failed', detail: plannedResult.detail, globalIds: missing }
  }
  const resolved = resolveTargetsOf(plannedResult.list, current, workspace, new Set())
  const wanted = new Set(missing)
  const candidates = resolved.candidates.filter((item) => wanted.has(item.targetId) || (item.sdkId !== null && wanted.has(item.sdkId)))
  const covered = new Set(candidates.flatMap((item) => [item.targetId, ...(item.sdkId === null ? [] : [item.sdkId])]))
  const unresolved = missing.filter((id) => covered.has(id) === false)
  if (unresolved.length > 0) {
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, globalIds: unresolved }
  }
  const upserted = await upsertGlobals({ resolved: { candidates, failed: [] }, settingsStore })
  if (upserted.ok === false) return { ...base, ok: false, reason: upserted.reason, detail: upserted.detail, globalIds: missing }
  // 只清掉确认落盘的 ID:写入结果没覆盖到的 ID 继续 pending,下一轮再补
  const confirmed = new Set([...present, ...upserted.confirmed])
  const stillMissing = missing.filter((id) => confirmed.has(id) === false)
  if (stillMissing.length > 0) {
    const written = await patchLedgerField({ workspace, supplement, io, path: ['migration', 'globalIds'], value: stillMissing })
    if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail, globalIds: missing }
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, globalIds: stillMissing, postWrites: ['keep-pending'] }
  }
  const cleared = { ...ledger.migration, globalIds: [] }
  const written = await patchLedgerField({ workspace, supplement, io, path: ['migration', 'globalIds'], value: [] })
  if (written.ok === false) return { ...base, ok: false, reason: written.reason, detail: written.detail, globalIds: missing }
  return { ...base, ok: true, action: 'backfill-globals', migration: cleared, postWrites: ['clear-global-ids'] }
}

/**
 * 全局条目补建:只经注入的设置存储,与用户编辑共用同一把全局设置写入锁。
 * 用 `ensureEntries`(只补不覆盖):同 ID 已存在就整条原样保留,迁移永不冲掉用户改过的条目。
 * 迁移自己不读写 settings.json——锁在 store 里,自由函数没有锁。
 */
const upsertGlobals = async ({ resolved, settingsStore }) => {
  const candidates = resolved?.candidates ?? []
  if (candidates.length === 0) return { ok: true, confirmed: [] }
  // 没有注入的设置存储就是没有可用的写入通道:不能当作「已经建好」
  if (settingsStore === null) return { ok: false, reason: 'settings-store-missing', detail: '没有可用的全局设置存储' }
  const sdks = candidates.map((item) => item.sdk).filter((item) => item !== null && item !== undefined)
  const targets = candidates.map((item) => item.target).filter((item) => item !== null && item !== undefined)
  let result
  try {
    result = await settingsStore.ensureEntries({ targets, sdks })
  } catch (error) {
    return { ok: false, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
  }
  if (result.ok === false) return { ok: false, reason: result.reason ?? 'storage-path-invalid', detail: result.reason }
  // 写入确认按实际 ID 逐个比对:normalize 跳过的候选不会出现在结果里,那些 ID 就仍是待补
  const confirmed = new Set([
    ...(result.targets ?? []).map((item) => item.targetId),
    ...(result.sdks ?? []).map((item) => item.sdkId),
    ...(result.sdks ?? []).map((item) => item.originalSdkId).filter(Boolean),
  ])
  return { ok: true, confirmed: [...confirmed] }
}

/**
 * 全新迁移(L270):三步写盘。进入写盘前先做语义复核,
 * 补充文件失败的回滚只在「当前任务文件仍是本事务写入的内容」时执行,不覆盖期间的用户修改。
 */
const fullMigration = async ({ workspace, dataDir, plan, supplement, tasks, io, settingsStore, base, crashAt, now }) => {
  const planned = plan.planned
  const resolved = plan.resolved ?? { candidates: [], failed: [] }
  // 账本已有的配置一条都不能丢:追加在该账本之后,已有配置原样保留
  const existing = supplement.missing ? [] : supplement.ledger.configs ?? []
  const configs = [...existing, ...bindTargetsOf(planned, resolved, existing)]

  // 语义复核:任务文件与补充文件都必须是本次决策看到的那一版
  const tasksNow = await readTextOrNull(io, tasksPathOf(workspace))
  if ((tasksNow ?? null) !== (tasks.text ?? null)) {
    return { ...base, ok: false, reason: 'storage-path-invalid', detail: '任务文件在迁移期间被改动,本次不写盘' }
  }

  // 原补充文件先留档:只在它自己有字节且目标不存在时(L272)
  const archive = await archiveSupplement(workspace, supplement.missing ? null : supplement.text, io)
  if (archive.ok === false) return { ...base, ok: false, reason: archive.reason, detail: archive.detail }

  // 第一步:写 tasks.json
  const wrote = await atomicWrite(io, tasksPathOf(workspace), plan.tasksText)
  if (wrote.ok === false) return { ...base, ok: false, reason: wrote.reason, detail: wrote.detail, archive: archive.path }
  if (crashAt === CRASH_POINT.TASKS_WRITTEN) {
    return { ...base, ok: false, reason: 'crashed', crashAt, archive: archive.path }
  }

  // 第二步:写补充文件(configs + groups + migration,记录里带 globalIds)
  const globalIds = globalEntryIdsOf(resolved.candidates)
  const record = { sourceFingerprint: plan.fingerprint, completedAt: now(), globalIds }
  const groups = supplement.missing ? [] : supplement.ledger.groups ?? []
  const nextLedger = {
    version: SUPPLEMENT_VERSION,
    txn: { seq: plan.seq, state: TXN_STATE_COMMITTED, tasksDigest: null, configsDigest: configsFingerprintOf({ configs, groups }) },
    migration: record,
    groups,
    retiredIds: retiredIdsOf(supplement.missing ? emptyLedger() : supplement.ledger),
    configs,
  }
  const supplementWritten = await writeLedger(workspace, nextLedger, io, plan.tasksText, plan.seq)
  if (supplementWritten.ok === false) {
    // 只有当前任务文件仍是本事务写入的那一版才回滚,期间的用户修改一律保留
    const current = await readTextOrNull(io, tasksPathOf(workspace))
    if (current === plan.tasksText) {
      if (tasks.text === null) await io.rm(tasksPathOf(workspace), { force: true })
      else await atomicWrite(io, tasksPathOf(workspace), tasks.text)
    }
    return { ...base, ok: false, reason: supplementWritten.reason, detail: supplementWritten.detail, archive: archive.path }
  }
  if (crashAt === CRASH_POINT.SUPPLEMENT_WRITTEN) {
    return { ...base, ok: false, reason: 'crashed', crashAt, migration: record, archive: archive.path }
  }

  // 第三步:先查后建全局条目,确认全部落盘后才清空 globalIds
  const upserted = await upsertGlobals({ resolved, settingsStore })
  if (upserted.ok === false) {
    return { ...base, ok: false, reason: upserted.reason, detail: upserted.detail, migration: record, archive: archive.path }
  }
  if (crashAt === CRASH_POINT.GLOBAL_UPSERTED) {
    return { ...base, ok: false, reason: 'crashed', crashAt, migration: record, archive: archive.path }
  }
  // 写入结果没覆盖到的 ID 继续 pending:队列不清,下一轮按 globalIds 补建
  const confirmed = new Set(upserted.confirmed)
  const stillMissing = globalIds.filter((id) => confirmed.has(id) === false)
  if (stillMissing.length > 0) {
    const pendingRecord = { ...record, globalIds: stillMissing }
    const pendingWritten = await writeLedger(workspace, { ...nextLedger, migration: pendingRecord }, io, plan.tasksText, plan.seq)
    if (pendingWritten.ok === false) {
      return { ...base, ok: false, reason: pendingWritten.reason, detail: pendingWritten.detail, migration: record, archive: archive.path }
    }
    return { ...base, ok: false, reason: 'migration-failed', detail: MIGRATION_MISMATCH_DETAIL, migration: pendingRecord, globalIds: stillMissing, archive: archive.path, postWrites: ['keep-pending'] }
  }

  const cleared = { ...record, globalIds: [] }
  const clearedWritten = await writeLedger(workspace, { ...nextLedger, migration: cleared }, io, plan.tasksText, plan.seq)
  if (clearedWritten.ok === false) {
    return { ...base, ok: false, reason: clearedWritten.reason, detail: clearedWritten.detail, migration: record, archive: archive.path }
  }
  if (crashAt === CRASH_POINT.GLOBAL_IDS_CLEARED) {
    return { ...base, ok: false, reason: 'crashed', crashAt, migration: cleared, archive: archive.path }
  }

  return {
    ...base,
    ok: true,
    action: 'migrated',
    working: plan.working === true,
    migration: cleared,
    legacy: { exists: true, migrated: true },
    archive: archive.path,
    degraded: flattenPlanned(planned, 'degraded'),
    dropped: flattenPlanned(planned, 'dropped'),
    placeholders: resolved.failed.map(placeholderOf),
    tasksText: plan.tasksText,
  }
}

// 把本次算出的目标与 SDK 引用绑到配置上;账本里已有的同名配置一律以账本为准,不覆盖
const bindTargetsOf = (planned, resolved, existing = []) => {
  const byConfigId = new Map(resolved.candidates.map((item) => [item.configId, item]))
  const existingById = new Map(existing.map((config) => [config.configId, config]))
  return planned.map((item) => {
    const kept = existingById.get(item.configId)
    if (kept !== undefined) return kept
    const candidate = byConfigId.get(item.configId)
    if (candidate === undefined) return item.config
    return { ...item.config, targetId: candidate.targetId, sdkId: candidate.sdkId }
  })
}

// 第三步要建出来的全局条目:目标在前、SDK 在后,同一份参数只出现一次
const globalEntryIdsOf = (candidates) => {
  const ids = []
  for (const item of candidates) {
    if (item.targetId !== null && ids.includes(item.targetId) === false) ids.push(item.targetId)
    if (item.sdkId !== null && item.sdkId !== undefined && ids.includes(item.sdkId) === false) ids.push(item.sdkId)
  }
  return ids
}

// 原补充文件留档:仅当它自己有字节且目标不存在;排它创建,只写一次(L272)
const archiveSupplement = async (workspace, text, io) => {
  const target = archivePathOf(workspace)
  if (typeof text !== 'string' || text.length === 0) return { ok: true, path: null }
  try {
    const handle = await io.open(target, 'wx')
    try {
      await handle.writeFile(text, 'utf8')
    } finally {
      await handle.close()
    }
    return { ok: true, path: target }
  } catch (error) {
    // 留档已存在:只写一次,不再覆盖
    if (error?.code === 'EEXIST') return { ok: true, path: target }
    return { ok: false, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
  }
}
