// 共享投影层:账本 `configs[].task` 副本 ↔ 内部平铺配置 ↔ tasks.json 任务对象。
//
// 为什么单列一个模块:任务对象的生成、任务 digest、任务文件的语义指纹、账本 configs/groups 的语义指纹,
// 在账本读写、对账、保存、迁移、外部修改检测五处都要用,必须只有一处定义——否则同一份内容在
// 五个地方会算出五种形态,「一份算法」就成了空话。config-editor、reconcile、migration、
// workspace(存储适配器)全部从这里取;src/editor-util.js 用同一套语义形状(浏览器可读,不带 node:crypto)。
//
// 三侧的形状(第 3 节 L126、L133-L136):
//   磁盘账本 A 面: `{ configId, label, task: { taskLabel, command, args?, options? }, targetId?, group?, order, hidden?, build?, beforeRun?, sdkProfileId?, sdkValues? }`
//     · task 副本省略规则:args 为空、options.cwd 缺省、options.env 为空,这三个键一律不写
//     · 「未分组」是省略 group 键;`hidden:false` 省略;零成员分组的 lastOrder 写 null(键一定在)
//   内部平铺 B 面: `{ configId, label, taskLabel, command, args, options:{cwd,env}, ... }`(运行时的读法)
//   任务文件 C 面: `{ label, type:"process", command, args?, options }`
//     · 与 A 面不同:options 一律写出(即使是 {});args 文件里原来有就写、没有就省略

import { createHash } from 'node:crypto'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')

// ---------- SDK 元数据 ----------

// 字段值表的合法取值:string、string[](参数数组,保序)、boolean(开关)
const sdkValueOf = (value) => {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return [...value]
  return undefined
}

// 字段值表收敛:非法值丢弃(读取防御),键原样保留
const sdkValuesTableOf = (raw) => {
  const values = {}
  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const normalized = sdkValueOf(value)
      if (normalized !== undefined) values[key] = normalized
    }
  }
  return values
}

// sdkId 形态:非空字符串保留(去首尾空白),其余取值(含 null 与「没写」)归一为 null。
// 实例绑定是可选字段:省略与显式 null 同义
export const sdkIdOf = (config) => {
  const raw = config?.sdkId
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
}

// 配置上的 SDK 元数据:sdkProfileId 是非空字符串时元数据才存在,值表缺值按 {}。
// 返回 null 表示这条配置没有 SDK 引用(两个键都不该出现)
export const sdkMetaOf = (config) => {
  const id = typeof config?.sdkProfileId === 'string' && config.sdkProfileId.trim() !== '' ? config.sdkProfileId.trim() : null
  if (id === null) return null
  return { sdkProfileId: id, sdkValues: sdkValuesTableOf(config?.sdkValues) }
}

// tasks.json 里 DSH 任务必须用的类型(第 3 节 L129)
export const DSH_TASK_TYPE = 'process'

// ---------- taskLabel ----------

// taskLabel 是写 tasks.json 的唯一名字定位键。它缺失、不是字符串、是空串或纯空白时等于 label——
// 这是全文唯一一处「读旧形状」的规则(第 3 节 L126),不是兼容分支:缺失即等于 label 是它的初值定义。
export const taskLabelOf = (config) => {
  const raw = config?.task?.taskLabel ?? config?.taskLabel
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  return typeof config?.label === 'string' ? config.label.trim() : null
}

// ---------- 三侧的形状 ----------

// 内部平铺配置 → 磁盘账本的 task 副本(A 面)
export function taskCopyOf(task) {
  const copy = { taskLabel: trimmed(taskLabelOf(task) ?? task?.label), command: typeof task?.command === 'string' ? task.command.trim() : '' }
  const options = isPlainObject(task?.options) ? task.options : {}
  const cwd = typeof options.cwd === 'string' ? options.cwd : ''
  const env = {}
  if (isPlainObject(options.env)) {
    for (const [key, value] of Object.entries(options.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  const args = Array.isArray(task?.args) ? task.args.map((item) => String(item)) : []
  // 三个键的省略规则:副本只由适配器写,没有「用户写过」的问题
  if (args.length > 0) copy.args = args
  if (cwd !== '' || Object.keys(env).length > 0) {
    copy.options = {}
    if (cwd !== '') copy.options.cwd = cwd
    if (Object.keys(env).length > 0) copy.options.env = env
  }
  return copy
}

// 内部平铺配置 → tasks.json 里的任务对象(C 面)。type 固定 process,options 一律写出
export const taskOfConfig = (config) => {
  const copy = isPlainObject(config?.task) ? config.task : taskCopyOf({ ...config, label: taskLabelOf(config) })
  const task = { label: taskLabelOf(config), type: DSH_TASK_TYPE, command: typeof copy.command === 'string' ? copy.command : '' }
  // tasks.json 一侧:文件里原来有 args 就写(哪怕是 []),新任务带 args:[]
  if (Array.isArray(copy.args)) task.args = [...copy.args]
  else if (config?.args !== undefined && Array.isArray(config.args)) task.args = [...config.args]
  const options = {}
  if (isPlainObject(copy.options)) {
    if (typeof copy.options.cwd === 'string' && copy.options.cwd !== '') options.cwd = copy.options.cwd
    if (isPlainObject(copy.options.env) && Object.keys(copy.options.env).length > 0) options.env = { ...copy.options.env }
  }
  task.options = options
  return task
}

// 磁盘账本配置(A 面)→ 内部平铺配置(B 面):唯一 reader
export function flatConfigOf(disk) {
  const copy = isPlainObject(disk?.task) ? disk.task : {}
  const options = isPlainObject(copy.options) ? copy.options : {}
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : null
  const env = {}
  if (isPlainObject(options.env)) {
    for (const [key, value] of Object.entries(options.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  const flat = {
    configId: disk?.configId,
    label: typeof disk?.label === 'string' ? disk.label.trim() : disk?.label,
    taskLabel: taskLabelOf(disk),
    // 磁盘副本的键集合原样带着(没写 args 的不要凭空长出 []):写回时据此决定增删
    task: isPlainObject(disk?.task) ? copyDiskTask(disk.task) : { command: '' },
    command: typeof copy.command === 'string' ? copy.command.trim() : '',
    args: Array.isArray(copy.args) ? copy.args.map((item) => String(item)) : [],
    options: { cwd, env },
  }
  if (typeof disk?.targetId === 'string' && disk.targetId !== '') flat.targetId = disk.targetId
  if (disk?.targetId === null) flat.targetId = null
  const sdkId = sdkIdOf(disk)
  if (sdkId !== null) flat.sdkId = sdkId
  if (typeof disk?.group === 'string' && disk.group.trim() !== '') flat.group = disk.group.trim()
  flat.order = Number.isInteger(disk?.order) ? disk.order : disk?.order
  if (disk?.hidden === true) flat.hidden = true
  if (isPlainObject(disk?.build)) flat.build = { ...disk.build }
  if (Array.isArray(disk?.beforeRun) && disk.beforeRun.length > 0) flat.beforeRun = [...disk.beforeRun]
  // 启动前任务:显式数组(含 [])原样带过,缺省不长键;引用项保持防御式拷贝
  if (Array.isArray(disk?.hooks)) flat.hooks = disk.hooks.map((item) => (isPlainObject(item) ? { ...item } : item))
  const sdkMeta = sdkMetaOf(disk)
  if (sdkMeta !== null) {
    flat.sdkProfileId = sdkMeta.sdkProfileId
    flat.sdkValues = sdkMeta.sdkValues
  }
  return flat
}

// 内部平铺配置(B 面)→ 磁盘账本配置(A 面):唯一 writer。
// 从磁盘读出来的配置(带 task 键集合)往返时只在确实改动的地方增减子键,省略形式原样保留
export function configOfFlat(flat) {
  const source = isPlainObject(flat?.task) ? copyDiskTask(flat.task) : null
  const copy = source === null
    ? taskCopyOf({ label: taskLabelOf(flat), command: flat?.command, args: flat?.args, options: flat?.options })
    : materializeDiskTask(source, flat)
  // 未声明字段(未知配置字段、任务副本里的未知子键)原样跟回
  const extra = isPlainObject(flat?.extra) ? flat.extra : {}
  const config = { configId: flat?.configId, label: flat?.label, task: copy }
  for (const [key, value] of Object.entries(extra)) {
    if (key === 'task' && isPlainObject(value)) Object.assign(config.task, value)
    else if (key !== 'task' && key !== 'configId' && key !== 'label') config[key] = value
  }
  if (typeof flat?.targetId === 'string' && flat.targetId !== '') config.targetId = flat.targetId
  // 实例绑定:sdkId 非空字符串才写键,null 与「没写」都不落盘
  if (sdkIdOf(flat) !== null) config.sdkId = sdkIdOf(flat)
  // 未分组 / 无顺序的配置不写这两个键:形态由内容决定,不靠占位值
  if (typeof flat?.group === 'string' && flat.group.trim() !== '') config.group = flat.group.trim()
  if (flat?.order !== undefined && flat?.order !== null) config.order = flat.order
  if (flat?.hidden === true) config.hidden = true
  if (isPlainObject(flat?.build)) config.build = { ...flat.build }
  if (Array.isArray(flat?.beforeRun) && flat.beforeRun.length > 0) config.beforeRun = [...flat.beforeRun]
  // 启动前任务与 build/beforeRun 同一套缺省规则:没有就不写键
  if (Array.isArray(flat?.hooks)) config.hooks = flat.hooks.map((item) => (isPlainObject(item) ? { ...item } : item))
  const sdkMeta = sdkMetaOf(flat)
  if (sdkMeta !== null) {
    config.sdkProfileId = sdkMeta.sdkProfileId
    // 值表空对象与「没写」同形:只有 profileId 时整键省略
    if (Object.keys(sdkMeta.sdkValues).length > 0) config.sdkValues = sdkMeta.sdkValues
  }
  // 字段顺序固定,便于人读与 diff
  const ordered = { configId: config.configId, label: config.label, task: config.task }
  for (const key of ['targetId', 'sdkId', 'group', 'order', 'hidden', 'build', 'beforeRun', 'hooks', 'sdkProfileId', 'sdkValues']) {
    if (key in config) ordered[key] = config[key]
  }
  // 未声明的配置字段排在声明字段之后(第 3 节 L189:不认识不等于可以删)
  for (const key of Object.keys(config)) {
    if (key in ordered) continue
    ordered[key] = config[key]
  }
  return ordered
}

// 磁盘已有 task 副本的键集合 + 平铺配置的真实取值 = 写回的副本
function materializeDiskTask(source, flat) {
  const copy = {}
  const label = trimmed(taskLabelOf(flat))
  // taskLabel 只在它此刻真的指向 label 时才保留:改了手法(follow)或换了名字都要重写
  if (typeof source.taskLabel === 'string' && source.taskLabel.trim() === label) copy.taskLabel = source.taskLabel.trim()
  else copy.taskLabel = label
  copy.command = typeof flat?.command === 'string' ? flat.command.trim() : (source.command ?? '')
  const args = Array.isArray(flat?.args) ? flat.args.map((item) => String(item)) : (source.args ?? [])
  // args 文件里原来有就写(哪怕是 []),原来没有且现在为空就继续省略
  if (Array.isArray(source.args) || args.length > 0) copy.args = args
  const options = {}
  const cwd = typeof flat?.options?.cwd === 'string' ? flat.options.cwd : (source.options?.cwd ?? '')
  const env = isPlainObject(flat?.options?.env) ? flat.options.env : (source.options?.env ?? {})
  const envKeys = Object.keys(env).filter((key) => typeof env[key] === 'string')
  // 磁盘上原来有 options 键、或这次确实有内容时才写(空 options 原样保留,不凭空造也不丢)
  if (cwd !== '' || envKeys.length > 0 || isPlainObject(source.options)) {
    if (cwd !== '') options.cwd = cwd
    if (envKeys.length > 0) {
      options.env = {}
      for (const key of envKeys) options.env[key] = env[key]
    }
    copy.options = options
  }
  // 键序固定:taskLabel、command、args、options
  const ordered = { taskLabel: copy.taskLabel, command: copy.command }
  if ('args' in copy) ordered.args = copy.args
  if ('options' in copy) ordered.options = copy.options
  return ordered
}

// 原样带走磁盘已有 task 副本的内容(键集合不增不减),taskLabel 由调用方按需补
function copyDiskTask(task) {
  const copy = {}
  if (typeof task.taskLabel === 'string' && task.taskLabel.trim() !== '') copy.taskLabel = task.taskLabel.trim()
  copy.command = typeof task.command === 'string' ? task.command.trim() : ''
  if (Array.isArray(task.args)) copy.args = task.args.map((item) => String(item))
  if (isPlainObject(task.options)) {
    const options = {}
    if (typeof task.options.cwd === 'string' && task.options.cwd !== '') options.cwd = task.options.cwd
    if (isPlainObject(task.options.env) && Object.keys(task.options.env).length > 0) options.env = { ...task.options.env }
    copy.options = options
  }
  return copy
}

// 分组段(A 面):lastOrder 键一定在,零成员分组写 null
export const groupOfDisk = (group) => ({
  name: group?.name,
  collapsed: group?.collapsed === true,
  lastOrder: Number.isInteger(group?.lastOrder) ? group.lastOrder : null,
  createdSeq: Number.isInteger(group?.createdSeq) ? group.createdSeq : 0,
})

// ---------- 语义形状(浏览器与 Node 共用同一套语义形状) ----------

// 排序对象键:语义指纹只忽略 env 这类对象里的键序
const sortedEntries = (value) => {
  if (!isPlainObject(value)) return []
  return Object.keys(value)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => [key, String(value[key])])
}

// 一条任务在语义上的样子:含 label(任务文件指纹要它),不含 type 与其它未声明字段之外的噪声
export const taskSemantics = (task) => {
  if (!isPlainObject(task)) return null
  const options = isPlainObject(task.options) ? task.options : {}
  return {
    label: typeof task.label === 'string' ? task.label : null,
    command: typeof task.command === 'string' ? task.command : null,
    args: Array.isArray(task.args) ? task.args.map((item) => String(item)) : null,
    cwd: typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : null,
    env: sortedEntries(options.env),
    // 本文未声明的字段(problemMatcher/presentation/任务级 group/options.shell/isBackground…)
    // 原样计入:它们是用户给 VS Code 的,改了就是外部改动
    extra: extraFieldsOf(task),
  }
}

// 未声明字段:任务对象里除五个声明字段之外的一切,按键序排好
function extraFieldsOf(task) {
  if (!isPlainObject(task)) return []
  const declared = new Set(['label', 'type', 'command', 'args', 'options'])
  const out = []
  for (const key of Object.keys(task).sort()) {
    if (declared.has(key)) continue
    out.push([key, JSON.stringify(task[key])])
  }
  const options = isPlainObject(task.options) ? task.options : {}
  for (const key of Object.keys(options).sort()) {
    if (key === 'cwd' || key === 'env') continue
    out.push([`options.${key}`, JSON.stringify(options[key])])
  }
  return out
}

// digest 的输入域(第 3 节 L126):command、args、options.cwd、options.env 四项
export const digestInputOf = (task) => {
  const options = isPlainObject(task?.options) ? task.options : {}
  const args = Array.isArray(task?.args)
    ? task.args.map((item) => String(item))
    : Array.isArray(task?.task?.args)
      ? task.task.args.map((item) => String(item))
      : []
  const source = isPlainObject(task?.task) ? task.task : task
  const cwdRaw = isPlainObject(source?.options) ? source.options.cwd : options.cwd
  const envRaw = isPlainObject(source?.options) ? source.options.env : options.env
  return JSON.stringify({
    command: typeof source?.command === 'string' ? source.command : '',
    args,
    cwd: typeof cwdRaw === 'string' && cwdRaw !== '' ? cwdRaw : null,
    env: sortedEntries(envRaw),
  })
}

// 任务内容指纹:digest 输入域的 SHA-256 十六进制小写。不含 label、不含 type。
export const digestOfTask = (task) => createHash('sha256').update(digestInputOf(task), 'utf8').digest('hex')

// 账本配置的 digest:走它自己的 task 副本(平铺配置与磁盘配置都能喂)
export const digestOfConfig = (config) => digestOfTask(taskOfConfig(config))

// ---------- 两份语义指纹(第 3 节 L140) ----------

const hashOf = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')

// tasks.json 的语义指纹:忽略的只有「任务数组书写顺序」与「env 键序」。
// 名字计入——改名是外部更改;args 顺序、未声明字段都计入。
export const taskFileFingerprintOf = (tasks) =>
  hashOf(
    (tasks ?? [])
      .map((task) => JSON.stringify(taskSemantics(task)))
      .filter((text) => text !== 'null')
      .sort(),
  )

// 补充文件 configs 与 groups 的语义指纹:排除 txn 与 migration(它们各自另验)。
// 每条 config 的全部子字段都计入,包括 task 副本里的 taskLabel 与 SDK 元数据。
export const configsFingerprintOf = (ledger) =>
  hashOf({
    configs: (ledger?.configs ?? []).map((config) => configSemantics(config)),
    groups: (ledger?.groups ?? []).map((group) => ({
      name: group?.name ?? null,
      collapsed: group?.collapsed === true,
      lastOrder: Number.isInteger(group?.lastOrder) ? group.lastOrder : null,
      createdSeq: Number.isInteger(group?.createdSeq) ? group.createdSeq : null,
    })),
  })

// 一条账本配置的语义:磁盘形态(A 面)与平铺形态(B 面)得到同一个结果
export const configSemantics = (config) => {
  const flat = isPlainObject(config?.task) ? config : flatConfigOf(config)
  const sdkMeta = sdkMetaOf(flat)
  return {
    configId: flat?.configId ?? null,
    label: typeof flat?.label === 'string' ? flat.label.trim() : null,
    taskLabel: taskLabelOf(flat),
    task: JSON.parse(digestInputOf(taskOfConfig(flat))),
    targetId: flat?.targetId ?? null,
    sdkId: sdkIdOf(flat),
    group: typeof flat?.group === 'string' && flat.group.trim() !== '' ? flat.group.trim() : null,
    order: flat?.order ?? null,
    hidden: flat?.hidden === true,
    build: isPlainObject(flat?.build) ? flat.build : null,
    beforeRun: Array.isArray(flat?.beforeRun) ? [...flat.beforeRun] : [],
    hooks: Array.isArray(flat?.hooks) ? flat.hooks.map((item) => (isPlainObject(item) ? { ...item } : item)) : null,
    sdkProfileId: sdkMeta === null ? null : sdkMeta.sdkProfileId,
    sdkValues: sdkValuesSemanticsOf(sdkMeta === null ? {} : sdkMeta.sdkValues),
  }
}

// sdkValues 的语义形态:键序不计数(env 同一规则),数组保序,值保留 string/boolean/string[] 类型
const sdkValuesSemanticsOf = (values) =>
  Object.keys(values)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => [key, values[key]])

// 任务文件里代表工作区根的 cwd 占位(编辑器口径)
const WORKSPACE_FOLDER = '${workspaceFolder}'

// 任务与配置的 cwd 语义:根占位与未指定目录同值
const normalizeCwd = (cwd) => (cwd === WORKSPACE_FOLDER ? null : cwd)

// 任务语义配对的键:名字按第 3 节口径(去首尾空白),用于「这条任务是不是这条配置的」
export const taskNameKey = (label) => trimmed(label)

// 账本配置的语义身份:command/args/cwd/env,不含 label 与任何派生量
export const semanticKeyOf = ({ command, args, cwd, env }) => {
  const pairs = Object.entries(isPlainObject(env) ? env : {})
    .map(([key, value]) => [key, String(value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const normalizedCwd = normalizeCwd(cwd)
  return JSON.stringify({
    command: typeof command === 'string' ? command : '',
    args: Array.isArray(args) ? args.map((item) => String(item)) : [],
    cwd: typeof normalizedCwd === 'string' && normalizedCwd !== '' ? normalizedCwd : null,
    env: pairs,
  })
}

// 账本配置的语义身份。磁盘形态把任务字段放在 configs[].task 副本里,平铺形态放在顶层;
// 迁移刚写出的记录两种都带(顶层是给对账用的冗余)。先拍平成一个普通配置再算,
// 免得同一份语义在两种书写形态下算出不同的键
export const semanticKeyOfConfig = (config) => {
  const copy = isPlainObject(config?.task) ? config.task : {}
  const pick = (key) => (copy[key] !== undefined ? copy[key] : config?.[key])
  const options = isPlainObject(copy.options) ? copy.options : isPlainObject(config?.options) ? config.options : {}
  return digestInputOf({
    command: pick('command'),
    args: pick('args'),
    options: { cwd: normalizeCwd(options.cwd), env: options.env },
  })
}

// tasks.json 里一条任务的语义身份(与配置侧同一把尺子)。
// 旧任务里的工作区根占位符与未指定目录按同一语义比对。
export const semanticKeyOfTask = (task) => {
  const options = isPlainObject(task?.options) ? task.options : {}
  return digestInputOf({
    command: task?.command,
    args: task?.args,
    options: { cwd: normalizeCwd(options.cwd), env: options.env },
  })
}

// ---------- 名字口径 ----------

// 名字比较口径与副本名同:去首尾空白、不区分大小写、全半角不折叠(第 3 节 L124)
export const normalizeName = (name) => (typeof name === 'string' ? name.trim().toLowerCase() : '')

// taskLabel 写盘前校验的判据顺序(第 3 节 L191):先按名字,名字找不到才按 digest。
// 只有第一种(按名字找到且 digest 相符)放行写盘;第二种只用于把候选文件里的 taskLabel
// 改成那个任务现在的名字,并在「恰好一条、且没被别的配置指名」时才成立。
export function resolveTaskLabel({ taskLabel, digest, tasks, ownedLabels, digestOf = digestOfTask }) {
  const list = Array.isArray(tasks) ? tasks : []
  // 同一名字多条时只看书写顺序最靠前的那一条
  const named = list.find((task) => typeof task?.label === 'string' && task.label.trim() === trimmed(taskLabel)) ?? null
  if (named !== null) {
    if (digestOf(named) === digest) return { ok: true, taskLabel: named.label, by: 'name' }
    return { ok: false, reason: 'taskLabel-mismatch', by: 'name' }
  }
  const owned = new Set([...(ownedLabels ?? [])].map((item) => trimmed(item)).filter((item) => item !== trimmed(taskLabel)))
  const candidates = list.filter((task) => {
    if (typeof task?.label !== 'string' || task.label.trim() === '') return false
    if (digestOf(task) !== digest) return false
    if (owned.has(task.label.trim())) return false
    return true
  })
  if (candidates.length !== 1) return { ok: false, reason: 'taskLabel-mismatch', by: 'digest' }
  return { ok: true, taskLabel: candidates[0].label, by: 'digest' }
}
