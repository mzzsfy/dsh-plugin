// SDK 类型定义的纯模型:声明式校验与命令解析。
// 契约:.work/run-dashboard-reference/idea-targets/sdk-profiles.md(UI-04 表单、校验与执行共用同一份定义)。
// 不执行命令、不对字段值做二次命令解析:字符串保留为单参数,参数数组按原序展开,空数组不产生参数。
// 枚举与开关的声明片段只能是常量参数,与其它字段的组合一律写在命令模板的引用里,避免片段互相引用成环。

import { BUILTIN_SDK_PROFILES, excludedSyncSource } from './builtin-sdk-profiles.js'

// 同名的既有用户定义优先。内置目录只参与读取和解析，不能随设置写回。
const builtins = new Map(BUILTIN_SDK_PROFILES.map(profile => [profile.id, profile]))
export const sdkProfileOf = (settings, id, values) => profileForValues(settings.sdkProfiles?.find(item => item.id === id) ?? builtins.get(id), values)
export function sdkCatalog(custom = []) {
  const ids = new Set(custom.map(item => item.id))
  return [...custom, ...BUILTIN_SDK_PROFILES.filter(item => !ids.has(item.id))]
}

// 工程工具与单文件模板共用语言和环境，但不继承产物路径或编译步骤。
const projectTools = new Map(Object.entries({
  node: ['npm', 'pnpm', 'yarn', 'bun'], deno: ['deno'], python: ['python'], go: ['go'],
  rust: ['cargo'], java: ['mvn', 'gradle'], dotnet: ['dotnet'], php: ['composer', 'php'], ruby: ['bundle'],
  elixir: ['mix'], scala: ['sbt'], dart: ['dart', 'flutter'], swift: ['swift'],
}))

export function profileForValues(profile, values) {
  if (!profile?.builtin || !values || !Object.hasOwn(values, 'projectTool')) return profile
  const tools = projectTools.get(profile.id)
  if (!tools) return profile
  const options = tools.map(value => ({ value }))
  // 枚举字段负责校验，不能把工作区传来的任意字符串用作可执行文件。
  const executable = tools.find(tool => tool === values.projectTool) ?? tools[0]
  return {
    ...profile, build: undefined,
    project: profile.project && { ...profile.project, artifact: undefined },
    run: { executable, args: [{ field: 'projectTool' }, { spread: 'projectArgs' }] },
    fields: [
      { id: 'projectTool', name: '项目工具', type: 'enum', options, requiredFor: ['run'] },
      { id: 'projectArgs', name: '运行参数', type: 'args', requiredFor: ['run'] },
    ],
  }
}

export function scanSdkFields(settings, { kind, command, args }) {
  const profile = builtins.get(kind)
  if (!profile || sdkProfileOf(settings, kind) !== profile) return {}
  const sdkValues = { projectTool: command, projectArgs: args }
  const run = resolveSdkCommand(profile, 'run', sdkValues)
  if (!run.ok || run.command !== command || run.args.length !== args.length || run.args.some((arg, i) => arg !== args[i])) return {}
  return { sdkProfileId: kind, sdkValues }
}

const SCHEMA_VERSION = 1
// 命令模板可解析的三个阶段
const STAGES = Object.freeze(['run', 'build', 'version'])
const FIELD_TYPES = Object.freeze(['text', 'path', 'args', 'enum', 'switch'])
// 可执行文件只能来自单值字段
const SINGLE_VALUE_TYPES = Object.freeze(['text', 'path'])

const MISSING_COMMAND_REASON = Object.freeze({
  run: '该模板没有运行命令',
  build: '该模板没有编译命令',
  version: '该模板没有版本探测命令',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isAbsent = (value) => value === undefined || value === null || value === ''
const fail = (field, reason) => ({ ok: false, field, reason })

// 保存后的任务投影不是启动许可：定义被删除或修改后需重新解析。
export function resolveProfileRun(config, settings) {
  if (!config.sdkProfileId) return { ok: true, config }
  const profile = sdkProfileOf(settings, config.sdkProfileId)
  if (!profile) return fail('sdkProfileId', 'sdk-profile-not-found')
  const result = resolveSdkCommand(profile, 'run', config.sdkValues ?? {})
  if (!result.ok) return result
  return { ok: true, config: { ...config, command: result.command, args: result.args } }
}

const fieldsById = (profile) => new Map((Array.isArray(profile.fields) ? profile.fields : []).map((field) => [field.id, field]))
// 单值字段留空(缺省、null、空串)视为未填写
const valueAt = (values, id) => (isObject(values) && Object.hasOwn(values, id) ? values[id] : undefined)

// 声明片段(枚举选项、开关)只允许常量字符串
function checkConstantArgs(items, field) {
  if (Array.isArray(items) === false) return fail(field.id, '声明片段必须是参数数组')
  for (const item of items) {
    if (typeof item !== 'string') return fail(field.id, '声明片段只能是常量参数')
  }
  return null
}

// 命令模板的参数项:字符串、单值引用 {field} 或展开引用 {spread},对象恰好一个键
function checkArgItems(items, byId, path) {
  if (Array.isArray(items) === false) return fail(path, '参数必须是数组')
  for (const item of items) {
    if (typeof item === 'string') continue
    if (isObject(item) && Object.keys(item).length === 1) {
      if (Object.hasOwn(item, 'field')) {
        const target = byId.get(item.field)
        if (target === undefined) return fail(path, `引用了未定义的字段 ${item.field}`)
        if (target.type === 'args') return fail(path, `单值引用不能指向参数数组字段 ${item.field}`)
        continue
      }
      if (Object.hasOwn(item, 'spread')) {
        const target = byId.get(item.spread)
        if (target === undefined) return fail(path, `引用了未定义的字段 ${item.spread}`)
        if (target.type !== 'args') return fail(path, `展开引用必须指向参数数组字段 ${item.spread}`)
        continue
      }
    }
    return fail(path, '参数项必须是字符串、单值引用或展开引用')
  }
  return null
}

// executable:目标内命令名,或文本/路径字段引用
function checkExecutable(executable, byId, path) {
  if (typeof executable === 'string') {
    return executable === '' ? fail(path, '可执行文件不能为空字符串') : null
  }
  if (isObject(executable) && Object.keys(executable).length === 1 && Object.hasOwn(executable, 'field')) {
    const target = byId.get(executable.field)
    if (target === undefined) return fail(path, `引用了未定义的字段 ${executable.field}`)
    if (SINGLE_VALUE_TYPES.includes(target.type) === false) return fail(path, `可执行文件只能引用文本或路径字段 ${executable.field}`)
    return null
  }
  return fail(path, '可执行文件必须是命令名或字段引用')
}

function checkCommand(profile, stage, byId) {
  const command = profile[stage]
  if (command === undefined || command === null) {
    return stage === 'run' ? fail(stage, MISSING_COMMAND_REASON.run) : null
  }
  if (isObject(command) === false) return fail(stage, '命令必须是对象')
  const executableError = checkExecutable(command.executable, byId, `${stage}.executable`)
  if (executableError) return executableError
  return checkArgItems(command.args ?? [], byId, `${stage}.args`)
}

const MAX_PROJECT_RULES = 32
const MAX_PROJECT_TEXT = 4096
const validPath = value => typeof value === 'string' && value.length <= MAX_PROJECT_TEXT &&
  !/[\x00-\x1f\x7f<>:"|\\]/.test(value) && value.split('/').every(part => part && part.trim() === part && part !== '.' && part !== '..')
const validList = (items, accept) => Array.isArray(items) && items.length <= MAX_PROJECT_RULES && items.every(accept)
const validFile = value => validPath(value) && !/[*?]/.test(value) && !value.split('/').some(part => part.startsWith('.'))
export const validProjectPatterns = items => validList(items, validPath)

function checkProject(project, byId) {
  if (project === undefined) return null
  if (!isObject(project)) return fail('project', '项目声明必须是对象')
  if (!validList(project.markers, item => validFile(item) && !item.includes('/'))) return fail('project.markers', '项目标记必须是文件名数组')
  for (const name of ['exclude', 'include']) {
    if (name === 'include' && project.include === undefined) continue
    if (!validProjectPatterns(project[name])) return fail(`project.${name}`, '请使用相对项目根的路径或通配符数组')
  }
  const { artifact, init } = project
  if (artifact !== undefined && byId.get(artifact)?.type !== 'path') return fail('project.artifact', '产物必须引用路径字段')
  if (init === undefined) return null
  if (!isObject(init)) return fail('project.init', '初始化建议必须是对象')
  if (typeof init.command !== 'string' || !init.command.trim() || init.command.includes('\0') || init.command.length > MAX_PROJECT_TEXT) {
    return fail('project.init.command', '请填写有效的初始化命令')
  }
  if (!validList(init.watch, validFile)) return fail('project.init.watch', '监听文件必须是相对项目根的路径数组')
  return null
}

function checkFields(profile) {
  if (profile.fields === undefined || profile.fields === null) return null
  if (Array.isArray(profile.fields) === false) return fail('fields', '字段列表必须是数组')
  const byId = new Map()
  for (let index = 0; index < profile.fields.length; index += 1) {
    const field = profile.fields[index]
    if (isObject(field) === false) return fail(`fields[${index}]`, '字段必须是对象')
    if (typeof field.id !== 'string' || field.id === '') return fail(`fields[${index}]`, '字段缺少标识')
    if (byId.has(field.id)) return fail(field.id, '字段标识重复')
    if (FIELD_TYPES.includes(field.type) === false) {
      return fail(field.id, field.type === undefined ? '字段缺少类型' : `未知字段类型 ${field.type}`)
    }
    if (field.requiredFor !== undefined && field.requiredFor !== null) {
      if (Array.isArray(field.requiredFor) === false) return fail(field.id, '适用阶段必须是数组')
      for (const stage of field.requiredFor) {
        if (STAGES.includes(stage) === false) return fail(field.id, `未知适用阶段 ${stage}`)
      }
    }
    if (field.type === 'enum') {
      if (Array.isArray(field.options) === false || field.options.length === 0) return fail(field.id, '枚举字段必须提供选项')
      const seen = new Set()
      for (const option of field.options) {
        if (isObject(option) === false || typeof option.value !== 'string' || option.value === '') return fail(field.id, '枚举选项缺少值')
        if (seen.has(option.value)) return fail(field.id, `枚举选项值重复 ${option.value}`)
        seen.add(option.value)
        const fragmentError = checkConstantArgs(option.args ?? [], field)
        if (fragmentError) return fragmentError
      }
    }
    if (field.type === 'switch') {
      const fragmentError = checkConstantArgs(field.args ?? [], field)
      if (fragmentError) return fragmentError
    }
    byId.set(field.id, field)
  }
  return null
}

/**
 * 校验 SDK 类型定义。通过返回 {ok:true};失败返回 {ok:false,field,reason},field 定位到字段标识或点路径。
 */
export function validateSdkProfile(profile) {
  if (isObject(profile) === false) return fail('profile', 'SDK 定义必须是对象')
  if (profile.schemaVersion !== SCHEMA_VERSION) return fail('schemaVersion', `不支持的 schemaVersion ${String(profile.schemaVersion)}`)
  if (typeof profile.id !== 'string' || profile.id === '') return fail('id', '标识必须是非空字符串')
  if (typeof profile.name !== 'string' || profile.name === '') return fail('name', '名称必须是非空字符串')
  const fieldsError = checkFields(profile)
  if (fieldsError) return fieldsError
  const byId = fieldsById(profile)
  const projectError = checkProject(profile.project, byId)
  if (projectError) return projectError
  for (const stage of STAGES) {
    const commandError = checkCommand(profile, stage, byId)
    if (commandError) return commandError
  }
  return { ok: true }
}

// 单个引用项按字段类型产出参数;失败返回定位到字段标识的错误
function resolveArgItem({ field, spread, value, args }) {
  if (spread) {
    if (Array.isArray(value) === false) return fail(field.id, '字段值必须是参数数组')
    for (const element of value) {
      if (typeof element !== 'string') return fail(field.id, '参数数组元素必须是字符串')
      args.push(element)
    }
    return null
  }
  if (field.type === 'text' || field.type === 'path') {
    if (typeof value !== 'string') return fail(field.id, '字段值必须是字符串')
    args.push(value)
    return null
  }
  if (field.type === 'enum') {
    if (typeof value !== 'string') return fail(field.id, '枚举值必须是字符串')
    const option = field.options.find((candidate) => candidate.value === value)
    if (option === undefined) return fail(field.id, `枚举值无效 ${value}`)
    args.push(...(option.args ?? []))
    return null
  }
  if (field.type === 'switch') {
    if (typeof value !== 'boolean') return fail(field.id, '开关值必须是布尔值')
    if (value) args.push(...(field.args ?? []))
    return null
  }
  return fail(field.id, '参数数组字段只能展开引用')
}

// 显式写入的字段即使只在构建时使用，也应按本次保存的模板校验。
export function validateSdkValues(profile, values) {
  if (!isObject(values)) return fail('sdkValues', 'SDK 变量必须是对象')
  const declared = fieldsById(profileForValues(profile, values) ?? {})
  for (const [key, value] of Object.entries(values)) {
    const field = declared.get(key)
    if (!field) return fail(`sdkValues.${key}`, '当前模板没有此字段')
    const invalid = resolveArgItem({ field, spread: field.type === 'args', value, args: [] })
    if (invalid) return fail(`sdkValues.${key}`, '字段值不符合模板定义')
  }
  return { ok: true }
}

// 复制内置模板会去掉内置标记并更换 ID，同步参数语义仍随运行命令保留。
export const isSyncProfile = profile => profile?.run?.sync === 'rsync'
export const syncTargetError = (profile, target) => isSyncProfile(profile) && target && target.type !== 'local'
  ? '同步配置的「运行于」请选择本机，服务器填在远端目录中。' : null

// 排除项只作为模式，不能清空规则、反选文件或成为删除等操作选项。
function syncArgument(id, value, args) {
  if (id === 'exclude') {
    if (!Array.isArray(value) || value.some(pattern => typeof pattern !== 'string' || !pattern.trim() || /[\x00-\x1f\x7f]|^[+-] |^!$|\$\{/.test(pattern))) {
      return fail(id, '请填写排除模式，如 *.log，不支持变量、清空或反选规则')
    }
    for (const pattern of value) args.push(`--exclude=${pattern}`)
    return null
  }
  if (typeof value !== 'string') return fail(id, '路径必须是字符串')
  if (id === 'source') {
    if (!value.trim() || /[\x00-\x1f\x7f:\\]|^\/|\$\{/.test(value) || value.split('/').includes('..')) {
      return fail(id, '请使用相对运行目录的本机路径，如 ./api/，用 / 分隔')
    }
    if (value.split('/').some(excludedSyncSource)) return fail(id, '源路径包含默认排除的隐藏项、依赖目录或密钥名')
  } else {
    const match = /^(?:[\w.][\w.-]*@)?(?:\w[\w.-]*|\[[\da-f:]+\]):(\/[^\x00-\x1f\x7f\\]+)$/i.exec(value)
    const parts = match?.[1].split('/') ?? []
    if (/^[a-z]:/i.test(value) || value.includes('${') || !parts.some(part => part.trim() && part !== '.') || parts.includes('..')) {
      return fail(id, '请填写 SSH 主机和远端非根目录，如 user@build-box:/srv/api/')
    }
    if (!value.endsWith('/')) value += '/'
  }
  args.push(value)
  return null
}

/**
 * 解析某阶段的命令。stage 取 run/build/version;values 为运行配置的字段值表。
 * 成功返回 {ok:true,command,args};失败返回 {ok:false,field,reason},与校验错误同形。
 */
export function resolveSdkCommand(profile, stage, values) {
  if (STAGES.includes(stage) === false) return fail('stage', `未知阶段 ${String(stage)}`)
  profile = profileForValues(profile, values)
  const validation = validateSdkProfile(profile)
  if (validation.ok === false) return validation
  const command = profile[stage]
  if (isObject(command) === false) return fail(stage, MISSING_COMMAND_REASON[stage])
  let commandName
  if (typeof command.executable === 'string') {
    commandName = command.executable
  } else {
    const id = command.executable.field
    const value = valueAt(values, id)
    if (isAbsent(value)) return fail(id, '缺少可执行文件值')
    if (typeof value !== 'string') return fail(id, '字段值必须是字符串')
    commandName = value
  }
  const byId = fieldsById(profile)
  const args = []
  for (const item of command.args ?? []) {
    if (typeof item === 'string') {
      args.push(item)
      continue
    }
    const spread = Object.hasOwn(item, 'spread')
    const id = spread ? item.spread : item.field
    const field = byId.get(id)
    const value = valueAt(values, id)
    if (isAbsent(value)) {
      if ((field.requiredFor ?? []).includes(stage)) return fail(id, '缺少必填字段值')
      continue
    }
    const itemError = isSyncProfile(profile) && stage === 'run' && ['source', 'destination', 'exclude'].includes(id)
      ? syncArgument(id, value, args) : resolveArgItem({ field, spread, value, args })
    if (itemError) return itemError
  }
  return { ok: true, command: commandName, args }
}
