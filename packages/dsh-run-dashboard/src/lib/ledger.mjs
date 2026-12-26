// 补充文件 `.vscode/dsh-tasks.json` 的结构定义、形状校验、读写与事务序号。
// 第 3 节的唯一出处。它是账本(只有适配器写),tasks.json 是它在 VS Code 侧的投影(用户可改)。
//
// 磁盘形态(A 面)与内部平铺形态(B 面)的转换只有一处:config-task.mjs。
// 本文件只负责「形状校验 + 未声明字段保留 + 原子写」,不另算任何任务语义。

import { access, constants, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { configOfFlat, flatConfigOf, normalizeName, sdkIdOf, sdkMetaOf, taskCopyOf } from './config-task.mjs'
import { SUPPLEMENT_FILE, VSCODE_DIR, parseTasksText } from './jsonc.mjs'
import { ORDER_STEP } from './order.mjs'
// 生命周期字段的形状校验与写入路径共用同一套(第 5 节的唯一出处)
import { validateBuildShape } from './prepare.mjs'
// 启动前任务的形状契约(UI-03 的唯一出处)
import { validateHooks } from '../model/run-hooks.js'

// digest 与 taskLabel 的唯一实现在 config-task(账本副本与任务对象用同一把尺子)
export { digestOfTask, digestOfConfig, taskLabelOf } from './config-task.mjs'

export const SUPPLEMENT_VERSION = 1
// txn.state 当前唯一合法值(r24 L140:字段保留给将来的多步事务)
export const TXN_STATE_COMMITTED = 'committed'

// 顶层字段清单与顺序
export const SUPPLEMENT_TOP_FIELDS = Object.freeze([
  'version',
  'txn',
  'migration',
  'groups',
  'retiredIds',
  'configs',
])

// 文件级损坏的原因清单(随异常态出现的十一个)
export const CORRUPTED_REASONS = Object.freeze([
  'syntax-error',
  'shape-invalid',
  'label-collision',
  'version-too-new',
  'order-invalid',
  'txn-regressed',
  'duplicate-entry',
  'tasks-file-missing',
  'storage-path-invalid',
  'migration-failed',
  'migration-collision',
])

// 不随异常态、只随动作出现的三个
export const ACTION_CORRUPTED_REASONS = Object.freeze([
  'command-missing',
  'taskLabel-mismatch',
  'settings-corrupted',
])

const CORRUPTED_SET = new Set([...CORRUPTED_REASONS, ...ACTION_CORRUPTED_REASONS])
export const isKnownCorruptedReason = (reason) => CORRUPTED_SET.has(reason)

// 悬停文案:按细分原因取那一句
export const CORRUPTED_HOVER_TEXT = Object.freeze({
  'syntax-error': '配置文件损坏',
  'shape-invalid': '配置文件损坏',
  'order-invalid': '配置顺序字段不合法',
  'label-collision': '任务文件里有同名任务',
  'version-too-new': '配置文件版本过新',
  'txn-regressed': '配置事务序号倒退',
  'duplicate-entry': '配置文件里有重复条目',
  'tasks-file-missing': '任务文件缺失',
  'storage-path-invalid': '存储目录不可用',
  'migration-failed': '迁移失败',
  'migration-collision': '迁移产物撞名',
  'command-missing': '启动命令为空',
  'taskLabel-mismatch': '任务与补充文件对不上',
  'settings-corrupted': '全局设置损坏',
})

export const corruptedHoverText = (reason) => CORRUPTED_HOVER_TEXT[reason] ?? '配置文件损坏'

// tasks.json 里 DSH 任务必须用的类型
export { DSH_TASK_TYPE } from './config-task.mjs'

// ---------- 路径 ----------

export const vscodeDirOf = (workspace) => join(workspace, VSCODE_DIR)
export const supplementPathOf = (workspace) => join(vscodeDirOf(workspace), SUPPLEMENT_FILE)

// 第 3 节第 0 步:`.vscode` 这个位置能不能当一个目录用(不是目录、是符号链接、读不了、建不出来)。
// 读取不创建目录:目录不存在时只检查工作区根能不能写(写盘要建得出来),不写任何东西
export async function vscodeDirProbe(workspace) {
  const dir = vscodeDirOf(workspace)
  try {
    const info = await lstat(dir)
    if (info.isSymbolicLink()) return { ok: false, detail: '`.vscode` 是符号链接,不跟随' }
    if (info.isDirectory() === false) return { ok: false, detail: '`.vscode` 存在但不是目录' }
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, detail: String(error?.code ?? error) }
    try {
      await access(workspace, constants.W_OK)
    } catch (accessError) {
      return { ok: false, detail: `建不出 .vscode 目录(${String(accessError?.code ?? accessError)})` }
    }
    return { ok: true, exists: false }
  }
  try {
    await access(dir, constants.R_OK | constants.X_OK)
  } catch (error) {
    return { ok: false, detail: String(error?.code ?? error) }
  }
  return { ok: true, exists: true }
}

// `.vscode` 目录此刻能不能写(「可读但不可写」的置灰态,不是损坏)。
// 目录不存在时读取不创建它:能不能建出来归第 0 步判,这里只对已存在的目录问写权限
export async function storageWritableOf(workspace) {
  const probe = await vscodeDirProbe(workspace)
  if (probe.ok === false || probe.exists === false) return true
  try {
    await access(vscodeDirOf(workspace), constants.W_OK)
    return true
  } catch {
    return false
  }
}

// ---------- 校验 ----------

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// 组名规则:1 到 64 个码点,去首尾空白后非空,不含控制字符与路径分隔符
const CONTROL_AND_SEPARATOR = /[\u0000-\u001f\u007f/\\]/
export const GROUP_NAME_MAX = 64

export function validateGroupName(rawName) {
  if (typeof rawName !== 'string') return { ok: false, reason: 'not-string' }
  const name = rawName.trim()
  if (name === '') return { ok: false, reason: 'empty' }
  if ([...name].length > GROUP_NAME_MAX) return { ok: false, reason: 'too-long' }
  if (CONTROL_AND_SEPARATOR.test(name)) return { ok: false, reason: 'control-or-separator' }
  return { ok: true, name }
}

export function groupByName(groups, name) {
  const key = normalizeName(name)
  return groups.find(item => normalizeName(item.name) === key)
}

// 持久分组与读取采用同一判重口径；临时分组只在内存中按展示名叠加。
export function withGroupMetadata(groups, name, { ephemeral = false } = {}) {
  const items = Array.isArray(groups) ? groups : []
  if (ephemeral ? items.some(item => item.name === name) : groupByName(items, name)) return items
  const maxSeq = items.reduce((max, item) => (
    Number.isInteger(item?.createdSeq) ? Math.max(max, item.createdSeq) : max
  ), 0)
  return [...items, {
    name,
    collapsed: false,
    lastOrder: null,
    createdSeq: maxSeq + 1,
    ...(ephemeral === true ? { ephemeral: true } : {}),
  }]
}

// configId 的形状:小写字母、数字、连字符;1 到 64;不以连字符开头或结尾
const CONFIG_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
])

export function validateConfigId(id) {
  if (typeof id !== 'string') return { ok: false, reason: 'not-string' }
  if (!CONFIG_ID_RE.test(id)) return { ok: false, reason: 'shape' }
  // Windows 保留设备名:不论是否带扩展名
  const stem = id.split('.', 1)[0]
  if (WINDOWS_RESERVED.has(stem)) return { ok: false, reason: 'reserved-name' }
  return { ok: true }
}

// 每字段的合法取值(第 12 节字段表的对应项)
export function validateLabel(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-string' }
  const label = raw.trim()
  if (label === '') return { ok: false, reason: 'empty' }
  return { ok: true, label }
}

// 保存侧的口径:启动命令不许为空。迁移降级写出的空命令配置能读,但不能这样保存
export function validateCommand(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-string' }
  const command = raw.trim()
  if (command === '') return { ok: false, reason: 'empty' }
  return { ok: true, command }
}

// ---------- digest ----------

// 任务文件语义指纹(整份任务数组,含名字):唯一实现在 config-task
export { taskFileFingerprintOf as digestOfTasks } from './config-task.mjs'

// ---------- 归一化 ----------

// 把一条平铺配置归一成内部形态;非法字段由校验层先拦,这里只做形状收敛
export function normalizeConfig(raw) {
  const source = isPlainObject(raw?.task) ? raw.task : raw
  const options = isPlainObject(source?.options) ? source.options : {}
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : null
  const env = {}
  if (isPlainObject(options.env)) {
    for (const [key, value] of Object.entries(options.env)) {
      if (typeof value !== 'string') continue
      env[key] = value
    }
  }
  // 任务副本:r24 只把任务字段放在这里,省略规则与适配器同一份(见 config-task 的 taskCopyOf)
  const task = taskCopyOf({
    taskLabel: isPlainObject(raw?.task) ? raw.task.taskLabel : raw?.taskLabel,
    label: raw.label,
    command: isPlainObject(raw?.task) ? raw.task.command : raw.command,
    args: isPlainObject(raw?.task) ? raw.task.args : raw.args,
    options: isPlainObject(raw?.task) ? raw.task.options : raw.options,
  })
  return {
    configId: raw.configId,
    label: typeof raw.label === 'string' ? raw.label.trim() : raw.label,
    // 顶层只保留 label 的冗余,任务字段一律在 task 里
    taskLabel: task.taskLabel,
    task,
    group: typeof raw.group === 'string' && raw.group.trim() !== '' ? raw.group.trim() : null,
    hidden: raw.hidden === true,
    order: raw.order,
    // 编辑器里配置的执行目标与环境变量覆盖(第 4 节),这里只保留引用
    targetId: typeof raw.targetId === 'string' && raw.targetId !== '' ? raw.targetId : null,
    // SDK 实例绑定:非空字符串才保留,null 与「没写」不长键
    ...(sdkIdOf(raw) !== null ? { sdkId: sdkIdOf(raw) } : {}),
    envVars: isPlainObject(raw.envVars) ? { ...raw.envVars } : {},
    // 构建步骤:没有构建步骤时整个字段省略
    build: normalizeBuild(raw.build),
  // 前置命令:字符串数组,每一项都是一条命令行。空白项是合法项(r24 L349 只要求是字符串),
  // 读写都保留、执行时逐条交给执行器,不在这里过滤
  beforeRun: Array.isArray(raw.beforeRun) ? raw.beforeRun.filter((line) => typeof line === 'string') : [],
  // 启动前任务:显式数组(含 [])与「没写」是两种口径,缺省不长键(sdkMeta 同款)
  ...(Array.isArray(raw.hooks) ? { hooks: raw.hooks.map((item) => (isPlainObject(item) ? { ...item } : item)) } : {}),
    // SDK 元数据:profileId 缺失时两个键按不存在,值表缺值按 {}
    ...(sdkMetaOf(raw) ?? {}),
    // 未声明字段由调用方挂在 extra 下(见 validateLedgerShape)
  }
}

// beforeRun 的结构(r24 L349):字符串数组,每一项是一条命令行。
// 空白项是合法项 —— 它只是一个字符串,执行时逐条交给执行器,不在这里过滤也不拒绝;
// 没写、null、空数组三种都等于「没有前置命令」,不算损坏
export function validateBeforeRunShape(beforeRun) {
  if (beforeRun === undefined || beforeRun === null) return { ok: true }
  if (!Array.isArray(beforeRun)) return { ok: false, reason: 'shape' }
  if (beforeRun.some((line) => typeof line !== 'string')) return { ok: false, reason: 'item-not-string' }
  return { ok: true }
}

// SDK 元数据的结构:sdkProfileId 是非空字符串,两个键一起缺省才算没有(没有只有 sdkValues 的形态);
// sdkValues 的取值限 string、string[]、boolean。null 与「没写」同义
export function validateSdkMetaShape(sdkProfileId, sdkValues) {
  const idAbsent = sdkProfileId === undefined || sdkProfileId === null
  const valuesAbsent = sdkValues === undefined || sdkValues === null
  if (idAbsent && valuesAbsent) return { ok: true }
  if (idAbsent) return { ok: false, field: 'sdkValues', reason: '缺少 sdkProfileId' }
  if (typeof sdkProfileId !== 'string' || sdkProfileId.trim() === '') {
    return { ok: false, field: 'sdkProfileId', reason: '必须是非空字符串' }
  }
  if (valuesAbsent) return { ok: true }
  if (!isPlainObject(sdkValues)) return { ok: false, field: 'sdkValues', reason: '必须是对象' }
  for (const [key, value] of Object.entries(sdkValues)) {
    if (typeof value === 'string' || typeof value === 'boolean') continue
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) continue
    return { ok: false, field: `sdkValues.${key}`, reason: '取值必须是字符串、字符串数组或布尔值' }
  }
  return { ok: true }
}

// build 的结构:command 必填,args 默认空,cwd 省略时用配置的 options.cwd,timeoutMs 正整数
export function normalizeBuild(raw) {  if (!isPlainObject(raw)) return null
  if (typeof raw.command !== 'string' || raw.command.trim() === '') return null
  const build = { command: raw.command.trim() }
  if (Array.isArray(raw.args) && raw.args.length > 0) build.args = raw.args.map((item) => String(item))
  if (typeof raw.cwd === 'string' && raw.cwd !== '') build.cwd = raw.cwd
  if (Number.isInteger(raw.timeoutMs) && raw.timeoutMs > 0) build.timeoutMs = raw.timeoutMs
  return build
}

// 配置里本文未声明的字段:原样带走(挂在 extra 下),写回时排在本文件声明的字段之后。
// 任务副本里的未知子键挂在 extra.task 下,由 config-task 合回副本。
const CONFIG_KNOWN_FIELDS = new Set([
  'configId', 'label', 'task', 'targetId', 'group', 'order', 'hidden', 'build', 'beforeRun', 'envVars', 'sdkId',
  'hooks', 'sdkProfileId', 'sdkValues',
])
const TASK_KNOWN_FIELDS = new Set(['taskLabel', 'command', 'args', 'options'])
const extraFieldsOf = (raw) => {
  const extra = {}
  if (!isPlainObject(raw)) return extra
  for (const [key, value] of Object.entries(raw)) {
    if (CONFIG_KNOWN_FIELDS.has(key)) continue
    extra[key] = value
  }
  if (isPlainObject(raw.task)) {
    const taskExtra = {}
    for (const [key, value] of Object.entries(raw.task)) {
      if (TASK_KNOWN_FIELDS.has(key)) continue
      taskExtra[key] = value
    }
    if (Object.keys(taskExtra).length > 0) extra.task = taskExtra
  }
  return extra
}

// 空账本
export function emptyLedger() {
  return {
    version: SUPPLEMENT_VERSION,
    txn: null,
    migration: null,
    groups: [],
    retiredIds: [],
    configs: [],
  }
}

// ---------- 读取 ----------

// 读补充文件并做形状校验。返回 { ok:true, ledger, revision, text } 或 { ok:false, reason, detail }
export async function readSupplement(workspace) {
  // 第 3 节第 0 步先判,不成立就不读任何文件(路径被占时读出来的错误走不通恢复入口)
  const dirProbe = await vscodeDirProbe(workspace)
  if (dirProbe.ok === false) return { ok: false, reason: 'storage-path-invalid', detail: dirProbe.detail }
  const file = supplementPathOf(workspace)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // 文件不存在不算损坏:这是一个从未由 DSH 写过的工作区
      return { ok: true, ledger: emptyLedger(), revision: null, missing: true, text: null }
    }
    return { ok: false, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
  }
  const parsed = parseTasksText(text)
  if (parsed.ok === false) {
    return { ok: false, reason: parsed.reason, detail: parsed.message, rawText: text }
  }
  const validated = validateLedgerShape(parsed.value, { text })
  if (validated.ok === false) return { ...validated, rawText: text }
  return { ...validated, text }
}

// 形状校验:返回归一后的账本(内部平铺形态)与磁盘形态保留的未声明顶层字段。
// 任务字段只在 `configs[].task` 副本里(第 3 节 L126):顶层出现旧的平铺字段按 shape-invalid,不静默迁移。
export function validateLedgerShape(raw, options = {}) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'shape-invalid', detail: '顶层必须是一个对象' }

  // version
  if (raw.version !== undefined && (!Number.isInteger(raw.version) || raw.version < 1)) {
    return { ok: false, reason: 'shape-invalid', detail: 'version 必须是正整数' }
  }
  if (Number.isInteger(raw.version) && raw.version > SUPPLEMENT_VERSION) {
    return { ok: false, reason: 'version-too-new', detail: `version ${raw.version} 超过本适配器认识的 ${SUPPLEMENT_VERSION}` }
  }

  // configs
  if (!Array.isArray(raw.configs)) {
    return { ok: false, reason: 'shape-invalid', detail: 'configs 必须是数组' }
  }
  const configs = []
  const seenIds = new Set()
  for (const [index, item] of raw.configs.entries()) {
    if (!isPlainObject(item)) return { ok: false, reason: 'shape-invalid', detail: `configs[${index}] 必须是对象` }
    if (typeof item.configId !== 'string' || item.configId === '') {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].configId 必须是字符串` }
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].label 必须是非空字符串` }
    }
    if (seenIds.has(item.configId)) {
      return { ok: false, reason: 'duplicate-entry', detail: `configId 重复: ${item.configId}` }
    }
    seenIds.add(item.configId)
    if (!isPlainObject(item.task)) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].task 必须是对象` }
    }
    if (typeof item.task.command !== 'string') {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].task.command 必须是字符串` }
    }
    if (item.task.args !== undefined && !Array.isArray(item.task.args)) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].task.args 必须是数组` }
    }
    if (item.task.options !== undefined && !isPlainObject(item.task.options)) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].task.options 必须是对象` }
    }
    // 生命周期字段的结构按第 5 节判(r24 L224 指向第 5 节):与写入路径共用同一套校验,
    // 不合法就报 shape-invalid,绝不静默丢字段。null 与「没写」同义,由校验器自己放行
    const buildShape = validateBuildShape(item.build)
    if (buildShape.ok === false) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].${buildShape.field} 不合法: ${buildShape.reason}` }
    }
    const beforeRunShape = validateBeforeRunShape(item.beforeRun)
    if (beforeRunShape.ok === false) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].beforeRun 不合法: ${beforeRunShape.reason}` }
    }
    // 启动前任务按模型层契约判(UI-03):显式数组(含 [])走 hooks 口径,null 与「没写」同义;
    // 非法就报 shape-invalid,绝不静默丢字段
    if (item.hooks !== undefined && item.hooks !== null) {
      const hooksShape = validateHooks(item.hooks)
      if (hooksShape.ok === false) {
        return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].${hooksShape.field} 不合法: ${hooksShape.reason}` }
      }
    }
    const sdkShape = validateSdkMetaShape(item.sdkProfileId, item.sdkValues)
    if (sdkShape.ok === false) {
      return { ok: false, reason: 'shape-invalid', detail: `configs[${index}].${sdkShape.field} 不合法: ${sdkShape.reason}` }
    }
    // order:只有个别缺 order 而其余都有 → order-invalid;全部缺 → 允许(迁移或首次编号)
    if (item.order !== undefined && !Number.isSafeInteger(item.order)) {
      return { ok: false, reason: 'order-invalid', detail: `configs[${index}].order 不是安全整数` }
    }
    // 「未分组 / 无顺序」在 A 面上是省略这两个键,不在 B 面上写 null / undefined 占位
    configs.push({
      ...withoutEmpty(flatConfigOf(item)),
      extra: extraFieldsOf(item),
    })
  }
  // order 的「个别缺失」判定
  const withOrder = configs.filter((c) => c.order !== undefined)
  if (withOrder.length > 0 && withOrder.length !== configs.length) {
    return { ok: false, reason: 'order-invalid', detail: '只有部分配置带 order' }
  }
  // 全部缺 order(迁移或首次编号):按配置书写顺序从 0 起大步长等距编号
  if (configs.length > 0 && withOrder.length === 0) {
    for (const [index, config] of configs.entries()) config.order = index * ORDER_STEP
  }

  // groups:lastOrder 键一定在(零成员分组写 null)
  const groups = []
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups)) return { ok: false, reason: 'shape-invalid', detail: 'groups 必须是数组' }
    const seenNames = new Set()
    for (const [index, item] of raw.groups.entries()) {
      if (!isPlainObject(item)) return { ok: false, reason: 'shape-invalid', detail: `groups[${index}] 必须是对象` }
      const named = validateGroupName(item.name)
      if (named.ok === false) {
        return { ok: false, reason: 'shape-invalid', detail: `groups[${index}].name 不合法: ${named.reason}` }
      }
      const lower = normalizeName(named.name)
      if (seenNames.has(lower)) {
        return { ok: false, reason: 'duplicate-entry', detail: `组名重复(不区分大小写): ${named.name}` }
      }
      seenNames.add(lower)
      if (item.lastOrder !== undefined && item.lastOrder !== null && !Number.isSafeInteger(item.lastOrder)) {
        return { ok: false, reason: 'order-invalid', detail: `groups[${index}].lastOrder 不是安全整数` }
      }
      groups.push({
        name: named.name,
        collapsed: item.collapsed === true,
        lastOrder: Number.isSafeInteger(item.lastOrder) ? item.lastOrder : null,
        createdSeq: Number.isInteger(item.createdSeq) ? item.createdSeq : index,
      })
    }
  }

  // retiredIds
  const retiredIds = []
  if (raw.retiredIds !== undefined) {
    if (!Array.isArray(raw.retiredIds)) {
      return { ok: false, reason: 'shape-invalid', detail: 'retiredIds 必须是数组' }
    }
    const seen = new Set()
    for (const id of raw.retiredIds) {
      if (typeof id !== 'string' || id === '') {
        return { ok: false, reason: 'shape-invalid', detail: 'retiredIds 元素必须是字符串' }
      }
      if (seen.has(id)) return { ok: false, reason: 'duplicate-entry', detail: `retiredIds 重复: ${id}` }
      seen.add(id)
      retiredIds.push(id)
    }
  }

  // txn
  let txn = null
  if (raw.txn !== undefined && raw.txn !== null) {
    if (!isPlainObject(raw.txn)) return { ok: false, reason: 'shape-invalid', detail: 'txn 必须是对象' }
    if (!Number.isSafeInteger(raw.txn.seq) || raw.txn.seq < 1) {
      return { ok: false, reason: 'txn-regressed', detail: 'txn.seq 必须是正整数' }
    }
    // state 只取 committed(r24 L140:字段保留给将来的多步事务,当前只会取这一个值)
    if (raw.txn.state !== undefined && raw.txn.state !== TXN_STATE_COMMITTED) {
      return { ok: false, reason: 'shape-invalid', detail: 'txn.state 只允许 committed' }
    }
    txn = {
      seq: raw.txn.seq,
      state: TXN_STATE_COMMITTED,
      tasksDigest: typeof raw.txn.tasksDigest === 'string' ? raw.txn.tasksDigest : null,
      configsDigest: typeof raw.txn.configsDigest === 'string' ? raw.txn.configsDigest : null,
    }
  }

  // migration:不是对象、或字段类型不对,一律按缺失处理(第 3 节 L185);形状对但自相矛盾由 migration 判定
  let migration = null
  if (isPlainObject(raw.migration)) {
    const { sourceFingerprint, completedAt, globalIds } = raw.migration
    const fingerprintOk = sourceFingerprint === null || typeof sourceFingerprint === 'string'
    if (fingerprintOk && typeof completedAt === 'string' && Array.isArray(globalIds)) {
      migration = { ...raw.migration }
    }
  }

  // 本文未声明的顶层字段:保留并原样写回(第 3 节 L189)
  const extra = {}
  for (const [key, value] of Object.entries(raw)) {
    if (SUPPLEMENT_TOP_FIELDS.includes(key)) continue
    extra[key] = value
  }

  return {
    ok: true,
    ledger: {
      version: Number.isInteger(raw.version) ? raw.version : SUPPLEMENT_VERSION,
      txn,
      migration,
      groups,
      retiredIds,
      configs,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    },
    revision: txn?.seq ?? null,
    text: options.text ?? null,
  }
}

// ---------- 写入 ----------

// 退役集:缺失按空数组处理
export const retiredIdsOf = (ledger) => (Array.isArray(ledger?.retiredIds) ? [...ledger.retiredIds] : [])

// A 面省略的键不在 B 面上写 null / undefined 占位:形态由内容决定
const withoutEmpty = (flat) => {
  const out = { ...flat }
  if (out.group === null) delete out.group
  if (out.order === undefined) delete out.order
  if (out.targetId === null) delete out.targetId
  compactOptions(out)
  return out
}

// options 里 cwd/env 都没内容时把 options 整个去掉(新建的副本由 config-task 决定是否写它)
const compactOptions = (flat) => {
  if (!isPlainObject(flat.options)) return
  const options = {}
  if (typeof flat.options.cwd === 'string' && flat.options.cwd !== '') options.cwd = flat.options.cwd
  if (isPlainObject(flat.options.env) && Object.keys(flat.options.env).length > 0) options.env = flat.options.env
  if (Object.keys(options).length > 0) flat.options = options
  else if (!isPlainObject(flat.task?.options)) delete flat.options
}

// 账本转落盘形态:字段顺序固定,便于人读与 diff。任务字段只经 config-task 的副本写出
export function ledgerToDisk(ledger) {
  const out = { version: ledger.version ?? SUPPLEMENT_VERSION }
  if (ledger.txn !== undefined && ledger.txn !== null) out.txn = ledger.txn
  if (ledger.migration !== undefined && ledger.migration !== null) out.migration = ledger.migration
  if (Array.isArray(ledger.groups) && ledger.groups.length > 0) {
    // lastOrder 键一定在:零成员分组写 null,不省略(第 2 节 L124)
    out.groups = ledger.groups.map((g) => ({
      name: g.name,
      collapsed: g.collapsed === true,
      lastOrder: Number.isSafeInteger(g.lastOrder) ? g.lastOrder : null,
      createdSeq: Number.isInteger(g.createdSeq) ? g.createdSeq : 0,
    }))
  }
  // retiredIds 的内容由 retiredIdsOf 给初值,这里不再改成空数组:键的存留是形状,值不是
  if (ledger.retiredIds !== undefined && ledger.retiredIds !== null) {
    out.retiredIds = Array.isArray(ledger.retiredIds) ? [...ledger.retiredIds] : []
  }
  out.configs = (ledger.configs ?? []).map((config) => configOfFlat(flatForDisk(config)))
  for (const [key, value] of Object.entries(isPlainObject(ledger.extra) ? ledger.extra : {})) {
    if (!(key in out)) out[key] = value
  }
  return out
}

// 落盘前的平铺形态:磁盘读出来的配置带着它原来的 task 键集合,写回时只在改动处增减
const flatForDisk = (config) => (isPlainObject(config?.task) ? config : flatConfigOf(configOfFlat(config)))

// 原子写:先写同目录临时文件,再重命名替换。任何时刻磁盘上要么完整旧内容、要么完整新内容。
// 写补充文件(原子替换)。**任何**写失败都以结构化结果返回,不往外抛:
// 调用方靠这个结果决定要不要把任务文件退回原样,抛出去就等于留半件。
// 自己造的临时文件无论成败都清掉 —— 目录里留一个 .tmp 会让下一次读取看到不该有的东西
export async function writeSupplement(workspace, ledger) {
  const file = supplementPathOf(workspace)
  const text = `${JSON.stringify(ledgerToDisk(ledger), null, 2)}\n`
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  let renamed = false
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
    renamed = true
    return { ok: true }
  } catch (error) {
    // 能读不能写是置灰态,不是损坏:写失败按权限错误报 storage-path-readonly
    return { ok: false, reason: writeFailReasonOf(error), detail: String(error?.code ?? error) }
  } finally {
    if (renamed === false) await rm(tmp, { force: true }).catch(() => {})
  }
}

// 写盘时属于「不可写」的 errno(只读过、权限不足、只读文件系统)
export const WRITE_PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS'])
export const writeFailReasonOf = (error) => (WRITE_PERMISSION_CODES.has(error?.code) ? 'storage-path-readonly' : 'storage-path-invalid')
