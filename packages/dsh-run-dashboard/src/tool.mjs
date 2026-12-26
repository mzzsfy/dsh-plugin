// Agent 工具的宿主注册面:把 toolface.mjs 的动作定义变成 defineTool 并注册。
//
// defineTool 的契约(dsh-tools):
//   parameters  是「属性名 → 值 schema」的映射;定义期编译成 enforced 子集,
//               吃不下 minLength/minimum/additionalProperties 这类关键字
//   output      必须同时给 schema 与 render,render 把执行结果转成 ContentBlock[]
//   execute     之前宿主自己按 parameters 跑一遍校验,违规抛 ToolArgsError(INVALID_ARGS)
// execute 返回的是 output.schema 声明的规范值。

import { defineTool } from '@deepseek-ai/dsh-tools'

import { ACTIONS, SPEC, argErrorCodeOf, helpPayload, validateArgs } from './lib/toolface.mjs'
import { isKnownState } from './lib/state.mjs'

export const TOOL_NAME = 'runner_run'
export const CONFIG_TOOL_NAME = 'runner_config'
export const TOOL_NAMES = Object.freeze([TOOL_NAME, CONFIG_TOOL_NAME])
export const MAX_TOOLS = 2
export const MAX_PARAMS = 7
export const QUERY_PARAM = 'query'
export const DATA_PARAM = 'data'

// 两个注入工具按动作类别分工:运行程序与配置不混在同一张动作表里。
// params 是每个工具唯一的 URL 参数格式可变参数;配置内容对象走 data,顶层参数严格不超过 7 个。
export const RUN_TOOL_ACTIONS = Object.freeze([
  'help', 'list', 'start', 'exec', 'stop', 'restart', 'log', 'scan', 'sdks', 'environments', 'run.clear', 'run.abandon',
])
export const CONFIG_TOOL_ACTIONS = Object.freeze([
  'help', 'scan', 'sdks', 'environments', 'config.save', 'config.delete', 'config.duplicate',
])

const DESCRIPTION = [
  '运行看板:在 DSH 宿主里启停工作区中的长驻服务,读它们的原始日志;exec 可在当前工作区本机一次性执行命令并直接取回输出。',
  `动作:${ACTIONS.join(' / ')}。`,
  '要反复运行的服务:先 config.save（configuration 是配置内容，至少含 label 与 command，参数放 args；新建未提供 group 时默认归 byAi，复制默认归 byAi），再用 start（configId 填保存后返回的配置 id）启动，之后用 log（runId 填 start 返回的运行记录 id）读日志；只想执行一次且不保存配置用 exec（configuration 填一次性命令对象；当前进程内会在 byAiOnce 分组显示只读临时任务，重启不恢复）。',
  '长期或常驻任务优先使用 runner_run:保存配置后用 start 管理并读日志,不要用 shell 工具的 run_in_background 后台运行参数代替。',
  '工作区由工具从当前会话自动获取,不需要也不接受 workspace 参数。',
  '被拒绝的请求不产生 runId、不改变徽章、不触碰日志文件。',
].join('')

// 参数说明:字段名 → 含义。哪些动作用它、必填与否一律由 SPEC 决定,这里不重复书写。
// 放宽成任意 JSON 的字段不带类型约束,所以每一条都写明取值与下限。
const PARAM_DOCS = Object.freeze({
  action: `要执行的动作名(字符串),取值见 description 的动作清单;不认识的动作名与参数名一律按 internal 拒绝。用 help 看每个动作的参数与示例。`,
  runId: '运行记录 id(非空字符串)。stop/restart/log/run.clear/run.abandon 用它定位。',
  configId: '配置 id(非空字符串)。start/config.delete/config.duplicate 用它定位。',
  configuration: '配置或一次性命令的对象:config.save 时是配置内容(至少含 label 与 command，参数放 args；新建未提供 group 时默认归 byAi)；exec 时是一次性命令(command 必填，args/options/timeoutMs 可选；当前进程内看板会在 byAiOnce 归类显示，重启不恢复)。',
  confirm: 'run.clear 与 run.abandon 只认布尔 true;没传或传了别的值按 run/clear-rejected、run/abandon-rejected 拒绝。',
  force: 'stop 传布尔 true 直接强制停止。',
  expectedRevision: 'config.save/config.delete/config.duplicate 的乐观锁版本号(非负整数)。',
  label: 'config.duplicate 的新名字(字符串)。',
  afterByte: 'log 的字节游标(整数),从该位置往后读;至少 0。与 beforeLine 互斥。',
  beforeLine: 'log 的行游标(整数),向上翻页用,以该行结尾但不含该行;至少 1。与 afterByte 互斥。',
  limitLines: 'log 单页最多多少行(整数,至少 1)。省略时的默认值按组不同:打开日志为 100,向上翻页为 200,向后跟随为 3200。超过 3200 按 3200 处理,不报错。',
  runSeq: 'log 期望的代次(整数),用来识别清空点;至少 1。向上翻页与向后跟随必须带,打开日志时取值被忽略。',
})

// 参数表只声明「字段名 → 说明」,不声明值类型:
//   defineTool 在 execute 之前就按这张表跑校验,任何不合它认得的类型/取值的入参都会抛
//   ToolArgsError(INVALID_ARGS),插件再没机会把它换成 §12 的错误码。而 §12 要求
//   类型不对、空串、下限、不认识的名字全部由第 0 步按域报——
//     不认识的动作名与参数名          → internal(L776)
//     运行与工作区类动作的参数错误    → run/invalid(L777)
//     配置类动作的参数错误            → config/invalid(L777)
//     日志读取类的参数错误            → log/invalid-argument(L793)
//   所以 type 与 required 都不下发,真实类型与限制写在每条 description 里,判定以 SPEC 为准。
//
// 不限类型用宿主 DSL 的 json 节点:它对调用方传什么值都放行,
// 编译结果是 annotation-only 的「任意 JSON」节点,assertSupportedJsonSchema 认它。
const FREE_VALUE = Object.freeze({ type: 'json' })

// action 是分发键,不属于任何动作的参数表,所以名字与类型单独登记
const ACTION_PARAM = 'action'
const ACTION_PARAM_TYPE = 'json'

const PARAMETER_TYPES_BY_NAME = buildParameterTypes()

function buildParameterTypes() {
  const types = new Map([[ACTION_PARAM, ACTION_PARAM_TYPE]])
  for (const spec of Object.values(SPEC)) {
    for (const item of [...spec.required, ...spec.optional, ...spec.runtime]) {
      // action 既在已知清单里,又在某个动作的 SPEC 里:两处必须是同一个类型
      if (item.name === ACTION_PARAM && item.type !== ACTION_PARAM_TYPE) {
        throw new Error(`参数 ${ACTION_PARAM} 的类型与动作表不一致: ${ACTION_PARAM_TYPE} 与 ${item.type}`)
      }
      const previous = types.get(item.name)
      if (previous !== undefined && previous !== item.type) {
        throw new Error(`参数 ${item.name} 在动作表里出现了两种类型: ${previous} 与 ${item.type}`)
      }
      types.set(item.name, item.type)
    }
  }
  return types
}

function parametersOf() {
  const properties = {}
  for (const name of PARAMETER_TYPES_BY_NAME.keys()) {
    properties[name] = { type: FREE_VALUE.type, description: PARAM_DOCS[name] }
  }
  return properties
}

const PARAMETERS = parametersOf()

// 输出 schema:所有动作共用一个宽松对象,具体字段见第 12 节动作表
const OUTPUT_SCHEMA = { type: 'json' }

/**
 * Agent 侧的 log 投影(第 12 节 L836-848):成功键一个不省,只把 lines 换形状。
 * 模型要读的是行文本,所以 lines 从「行对象数组」改成 string[];
 * 其余键——含 firstLineByte、nextByte、truncated、windowStart、totalLines、totalBytes
 * 这些字节坐标——原样保留:续读长行、判断缺口、向上一页翻都要靠它们。
 * 键集合是封闭的:不新增 truncatedLines 之类派生键。
 * 浏览器形状由 routes/service 原样返回,此函数不参与那条路径。
 */
const AGENT_LOG_KEYS = Object.freeze([
  'ok',
  'runId',
  'runSeq',
  'cleared',
  'totalLines',
  'totalBytes',
  'lines',
  'firstLine',
  'firstLineByte',
  'nextByte',
  'atEnd',
  'lossy',
  'truncated',
  'windowStart',
])

export function projectAgentLog(result) {
  if (result === null || typeof result !== 'object' || result.ok !== true) return result
  if (!Array.isArray(result.lines)) return result
  const projected = {}
  for (const key of AGENT_LOG_KEYS) {
    if (!(key in result)) continue
    projected[key] = key === 'lines' ? result.lines.map((row) => (row !== null && typeof row === 'object' && typeof row.text === 'string' ? row.text : String(row))) : result[key]
  }
  return projected
}

/**
 * 把执行结果转成给模型看的文本。
 * 结果本身就是结构化对象,直接序列化;失败时把错误码放前面。
 */
const renderResult = (args, value) => {
  if (value !== null && typeof value === 'object' && value.ok === false) {
    const head = `失败: ${value.code ?? 'unknown'}`
    const detail = value.reason !== undefined ? ` (${value.reason})` : ''
    const rest = JSON.stringify(value, null, 2)
    return [{ type: 'text', text: `${head}${detail}\n${rest}` }]
  }
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const AGENT_PAGE_DEFAULT = 20
const AGENT_PAGE_MAX = 100
const AGENT_PAGE_MIN = 1
const FIELD = (name, type, description, extra = {}) => Object.freeze({ name, type, description, ...extra })
const LIMIT_FIELD = FIELD('limit', 'integer', `分页条数（整数，范围 ${AGENT_PAGE_MIN} 到 ${AGENT_PAGE_MAX}），默认 ${AGENT_PAGE_DEFAULT}。`, { min: AGENT_PAGE_MIN, max: AGENT_PAGE_MAX, default: AGENT_PAGE_DEFAULT })
const OFFSET_FIELD = FIELD('offset', 'integer', '分页起点（非负整数），默认 0。', { min: 0, default: 0 })
const LANG_FIELD = FIELD('lang', 'lang', '语言筛选（如 go、node、python）。part=configs 按配置的 sdkProfileId 匹配，part=suggestions 按扫描建议的 kind 匹配。')

const EMPTY_QUERY_FIELDS = Object.freeze({})
const TARGET_DESCRIPTION = '要查看的动作名；all 表示本工具全部动作。省略时等价于 all。'
const targetField = (actions) => FIELD('target', 'enum', TARGET_DESCRIPTION, { values: Object.freeze([...actions, 'all']), default: 'all' })

const SCAN_QUERY_FIELDS = Object.freeze({
  part: FIELD('part', 'enum', '分段：summary（默认）只给计数；configs/groups/unowned/suggestions 给分页列表。', { values: Object.freeze(['summary', 'configs', 'groups', 'unowned', 'suggestions']), default: 'summary' }),
  group: FIELD('group', 'string', '仅 part=configs 使用：按配置的 group 精确筛选（空组名用空串不支持，按 group 字段匹配）。'),
  lang: LANG_FIELD,
  limit: LIMIT_FIELD,
  offset: OFFSET_FIELD,
})
const SDKS_QUERY_FIELDS = Object.freeze({
  type: FIELD('type', 'string', '按 SDK 类型精确筛选。'),
  source: FIELD('source', 'string', '按 SDK 来源精确筛选。'),
  available: FIELD('available', 'boolean', '按是否可用筛选，只接受 true 或 false。'),
  limit: LIMIT_FIELD,
  offset: OFFSET_FIELD,
})
const ENVIRONMENTS_QUERY_FIELDS = Object.freeze({
  section: FIELD('section', 'enum', 'section=summary（默认）给三段概览；wsl/docker/remote 只查该段；remote 支持分页。', { values: Object.freeze(['summary', 'wsl', 'docker', 'remote']), default: 'summary' }),
  limit: LIMIT_FIELD,
  offset: OFFSET_FIELD,
})
const FORCE_FIELD = FIELD('force', 'boolean', '传 true 强制停止。', { legacy: true })
const CONFIRM_FIELD = FIELD('confirm', 'boolean', '只认 true；省略或不是 true 时由业务拒绝确认。', { legacy: true })
const EXPECTED_REVISION_FIELD = FIELD('expectedRevision', 'integer', '乐观锁版本号（非负整数）。', { min: 0, legacy: true })
const LOG_QUERY_FIELDS = Object.freeze({
  afterByte: FIELD('afterByte', 'integer', '字节游标，至少 0；与 beforeLine 互斥。', { min: 0, legacy: true }),
  beforeLine: FIELD('beforeLine', 'integer', '向上翻页的行游标，至少 1；与 afterByte 互斥。', { min: 1, legacy: true }),
  limitLines: FIELD('limitLines', 'integer', '单页最多行数，至少 1；超过上限按上限处理。', { min: 1, legacy: true }),
  runSeq: FIELD('runSeq', 'integer', '当前运行代次，至少 1；传 afterByte 或 beforeLine 时必填，首次读取时可省略。', { min: 1, legacy: true }),
})

const RUN_QUERY_FIELDS = Object.freeze({
  help: Object.freeze({ target: targetField(RUN_TOOL_ACTIONS) }),
  list: Object.freeze({
    state: FIELD('state', 'state', '按运行状态精确筛选（如 running、stopped、queued）。'),
    configId: FIELD('configId', 'string', '按配置 id 精确筛选。'),
    lang: LANG_FIELD,
    limit: LIMIT_FIELD,
    offset: OFFSET_FIELD,
  }),
  start: EMPTY_QUERY_FIELDS,
  exec: EMPTY_QUERY_FIELDS,
  stop: Object.freeze({ force: FORCE_FIELD }),
  restart: EMPTY_QUERY_FIELDS,
  log: LOG_QUERY_FIELDS,
  'run.clear': Object.freeze({ confirm: CONFIRM_FIELD }),
  'run.abandon': Object.freeze({ confirm: CONFIRM_FIELD }),
  scan: SCAN_QUERY_FIELDS,
  sdks: SDKS_QUERY_FIELDS,
  environments: ENVIRONMENTS_QUERY_FIELDS,
})

const CONFIG_QUERY_FIELDS = Object.freeze({
  help: Object.freeze({ target: targetField(CONFIG_TOOL_ACTIONS) }),
  scan: SCAN_QUERY_FIELDS,
  sdks: SDKS_QUERY_FIELDS,
  environments: ENVIRONMENTS_QUERY_FIELDS,
  'config.save': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
  'config.delete': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
  'config.duplicate': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
})

const RUN_ID_ACTIONS = new Set(['start', 'stop', 'restart', 'log', 'run.clear', 'run.abandon'])
const CONFIG_ID_ACTIONS = new Set(['config.delete', 'config.duplicate'])
const CONFIG_DATA_ACTIONS = new Set(['config.save', 'config.duplicate'])
const RUN_DATA_ACTIONS = new Set(['exec'])
const RUN_ACTIONS = new Set(RUN_TOOL_ACTIONS)
const CONFIG_ACTIONS = new Set(CONFIG_TOOL_ACTIONS)

function unknownParameter(key) {
  return { ok: false, code: 'internal', parameter: key, message: `不认识的参数名: ${key}` }
}

function internalError(parameter, message) {
  return { ok: false, code: 'internal', parameter, message }
}

function domainError(code, parameter, message) {
  return { ok: false, code, parameter, message }
}

function queryCode(tool, action) {
  return tool === 'config' ? 'config/invalid' : argErrorCodeOf(action)
}

function queryFieldTable(tool, action) {
  return (tool === 'config' ? CONFIG_QUERY_FIELDS : RUN_QUERY_FIELDS)[action] ?? EMPTY_QUERY_FIELDS
}

function parseQueryField(field, value, code) {
  const fail = (message) => ({ error: domainError(code, field.name, message) })
  if (field.type === 'integer') {
    let number = null
    if (/^-?\d+$/.test(value)) {
      const parsed = Number(value)
      if (Number.isSafeInteger(parsed)) number = parsed
    }
    if (number === null) {
      if (field.legacy === true) return { value }
      return fail(`${field.name} 必须是整数`)
    }
    if (field.legacy !== true) {
      if (field.min !== undefined && number < field.min) return fail(`${field.name} 不能小于 ${field.min}`)
      if (field.max !== undefined && number > field.max) return fail(`${field.name} 不能大于 ${field.max}`)
    }
    return { value: number }
  }
  if (field.type === 'boolean') {
    if (value === 'true') return { value: true }
    if (value === 'false') return { value: false }
    if (field.legacy === true) return { value }
    return fail(`${field.name} 必须是 true 或 false`)
  }
  if (field.type === 'enum') {
    if (!field.values.includes(value)) return fail(`${field.name} 只能是: ${field.values.join(' / ')}`)
    return { value }
  }
  if (field.type === 'state') {
    if (!isKnownState(value)) return fail(`${field.name} 不是已知的运行状态`)
    return { value }
  }
  if (field.type === 'lang') {
    if (!/^[a-z][a-z0-9-]*$/i.test(value)) return fail(`${field.name} 必须是语言标识符（如 go、node、python）`)
    return { value: value.toLowerCase() }
  }
  if (value.length === 0) return fail(`${field.name} 不能为空`)
  return { value }
}

function parseQuery(tool, action, raw) {
  const code = queryCode(tool, action)
  if (raw === undefined) return { values: new Map() }
  if (typeof raw !== 'string') return { error: internalError(QUERY_PARAM, `${QUERY_PARAM} 必须是字符串`) }
  const text = raw.trim()
  if (text === '') return { values: new Map() }
  if (/%(?![0-9a-fA-F]{2})/.test(text)) {
    return { error: domainError(code, QUERY_PARAM, 'query 不是合法的 URL 参数格式（百分号编码不完整）') }
  }
  const fields = queryFieldTable(tool, action)
  const values = new Map()
  for (const [key, value] of new URLSearchParams(text).entries()) {
    if (values.has(key)) return { error: internalError(key, `query 字段重复: ${key}`) }
    const field = fields[key]
    if (field === undefined) return { error: unknownParameter(key) }
    const parsed = parseQueryField(field, value, code)
    if (parsed.error !== undefined) return parsed
    values.set(key, parsed.value)
  }
  return { values }
}

function firstUnknownKey(args, allowed) {
  for (const key of Object.keys(args ?? {})) {
    if (!allowed.has(key)) return unknownParameter(key)
  }
  return null
}

function scanArgsOf(values, tool) {
  const part = values.get('part') ?? 'summary'
  const allowedByPart = {
    summary: [],
    configs: ['group', 'lang', 'limit', 'offset'],
    groups: ['limit', 'offset'],
    unowned: ['limit', 'offset'],
    suggestions: ['lang', 'limit', 'offset'],
  }
  for (const key of values.keys()) {
    if (key === 'part') continue
    if (!allowedByPart[part].includes(key)) {
      return { error: domainError(queryCode(tool, 'scan'), key, `part=${part} 不接受 query 字段: ${key}`) }
    }
  }
  const args = { part }
  if (part !== 'summary') {
    args.limit = values.get('limit') ?? AGENT_PAGE_DEFAULT
    args.offset = values.get('offset') ?? OFFSET_FIELD.default
  }
  if (values.has('group')) args.group = values.get('group')
  if (values.has('lang')) args.lang = values.get('lang')
  return { args }
}

function environmentsArgsOf(values, tool) {
  const section = values.get('section') ?? 'summary'
  for (const key of values.keys()) {
    if (key === 'section') continue
    if (section !== 'remote' || !['limit', 'offset'].includes(key)) {
      return { error: domainError(queryCode(tool, 'environments'), key, `section=${section} 不接受 query 字段: ${key}`) }
    }
  }
  const args = { section }
  if (section === 'remote') {
    args.limit = values.get('limit') ?? AGENT_PAGE_DEFAULT
    args.offset = values.get('offset') ?? OFFSET_FIELD.default
  }
  return { args }
}

function presenceArgs(values, keys) {
  const args = {}
  for (const key of keys) {
    if (values.has(key)) args[key] = values.get(key)
  }
  return args
}

function remapLegacyInvalid(invalid) {
  const parameter = invalid.parameter === 'configId' || invalid.parameter === 'runId'
    ? 'id'
    : invalid.parameter === 'label'
      ? 'data.label'
      : invalid.parameter === 'configuration'
        ? DATA_PARAM
        : invalid.parameter
  const message = invalid.message
    .replaceAll('configId', 'id')
    .replaceAll('runId', 'id')
    .replaceAll('label', 'data.label')
    .replaceAll('configuration', DATA_PARAM)
  return { ok: false, code: invalid.code, parameter, message }
}

function normalizeActionCall(tool, action, args) {
  const actions = tool === 'config' ? CONFIG_ACTIONS : RUN_ACTIONS
  if (!actions.has(action)) return { invalid: internalError('action', `不认识的动作名: ${action}`) }
  const configTool = tool === 'config'
  const allowed = new Set(['action', 'id', QUERY_PARAM, DATA_PARAM])
  const unknown = firstUnknownKey(args, allowed)
  if (unknown !== null) return { invalid: unknown }

  const idActions = configTool ? CONFIG_ID_ACTIONS : RUN_ID_ACTIONS
  if (args.id !== undefined && !idActions.has(action)) {
    return { invalid: internalError('id', `动作 ${action} 不接受 id`) }
  }
  const dataActions = configTool ? CONFIG_DATA_ACTIONS : RUN_DATA_ACTIONS
  if (args.data !== undefined && !dataActions.has(action)) {
    return { invalid: internalError(DATA_PARAM, `动作 ${action} 不接受 data`) }
  }

  const parsed = parseQuery(tool, action, args[QUERY_PARAM])
  if (parsed.error !== undefined) return { invalid: parsed.error }
  const values = parsed.values
  if (action === 'help') return { helpTarget: values.get('target') ?? 'all' }

  if (action === 'list') {
    return { call: { ...presenceArgs(values, ['state', 'configId', 'lang']), limit: values.get('limit') ?? AGENT_PAGE_DEFAULT, offset: values.get('offset') ?? OFFSET_FIELD.default } }
  }
  if (action === 'start') return { call: { configId: args.id }, validateLegacy: true }
  if (action === 'exec') {
    const data = args[DATA_PARAM]
    if (data === undefined) {
      return { invalid: domainError(argErrorCodeOf(action), DATA_PARAM, '缺少必填参数 data（exec 的一次性命令对象，至少含 command）') }
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { invalid: domainError(argErrorCodeOf(action), DATA_PARAM, 'data 必须是对象') }
    }
    return { call: { configuration: data }, validateLegacy: true }
  }
  if (action === 'stop') return { call: { runId: args.id, ...presenceArgs(values, ['force']) }, validateLegacy: true }
  if (action === 'restart') return { call: { runId: args.id }, validateLegacy: true }
  if (action === 'log') return { call: { runId: args.id, ...presenceArgs(values, ['afterByte', 'beforeLine', 'limitLines', 'runSeq']) }, validateLegacy: true }
  if (action === 'run.clear' || action === 'run.abandon') {
    return { call: { runId: args.id, ...presenceArgs(values, ['confirm']) }, validateLegacy: true }
  }
  if (action === 'scan') {
    const scan = scanArgsOf(values, tool)
    if (scan.error !== undefined) return { invalid: scan.error }
    return { call: scan.args, validateLegacy: false }
  }
  if (action === 'sdks') {
    return { call: { ...presenceArgs(values, ['type', 'source', 'available']), limit: values.get('limit') ?? AGENT_PAGE_DEFAULT, offset: values.get('offset') ?? OFFSET_FIELD.default } }
  }
  if (action === 'environments') {
    const env = environmentsArgsOf(values, tool)
    if (env.error !== undefined) return { invalid: env.error }
    return { call: env.args, validateLegacy: false }
  }
  if (action === 'config.save') {
    if (args[DATA_PARAM] === undefined) return { invalid: domainError('config/invalid', DATA_PARAM, '缺少必填参数 data（config.save 的配置内容对象）') }
    if (args[DATA_PARAM] === null || typeof args[DATA_PARAM] !== 'object' || Array.isArray(args[DATA_PARAM])) {
      return { invalid: domainError('config/invalid', DATA_PARAM, 'data 必须是对象') }
    }
    return { call: { configuration: args[DATA_PARAM], ...presenceArgs(values, ['expectedRevision']) }, validateLegacy: true }
  }
  if (action === 'config.delete') {
    return { call: { configId: args.id, ...presenceArgs(values, ['expectedRevision']) }, validateLegacy: true }
  }
  if (action === 'config.duplicate') {
    let label
    if (args[DATA_PARAM] !== undefined) {
      const data = args[DATA_PARAM]
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return { invalid: domainError('config/invalid', DATA_PARAM, 'data 必须是对象') }
      for (const key of Object.keys(data)) {
        if (key !== 'label') return { invalid: domainError('config/invalid', `data.${key}`, `data 不支持字段: ${key}`) }
      }
      if (Object.hasOwn(data, 'label')) {
        if (typeof data.label !== 'string' || data.label.length === 0) return { invalid: domainError('config/invalid', 'data.label', 'data.label 必须是非空字符串') }
        label = data.label
      }
    }
    return { call: { configId: args.id, ...(label !== undefined ? { label } : {}), ...presenceArgs(values, ['expectedRevision']) }, validateLegacy: true }
  }
  return { invalid: internalError('action', `不认识的动作名: ${action}`) }
}

const LOG_CURSOR_RULE = 'afterByte 与 beforeLine 互斥，使用任一游标必须带当前运行的 runSeq'
const QUERY_DESCRIPTION_RUN = `URL 查询串：key=value&key2=value2（URLSearchParams 解析）。每个动作只接受白名单字段；start/restart/exec 不接受任何字段（exec 的命令对象放 data）；help 只接受 target；list 支持 state/configId/lang/limit/offset；log 支持 limitLines，${LOG_CURSOR_RULE}；stop 支持 force；run.clear/run.abandon 支持 confirm；scan 支持 part/group/lang/limit/offset；sdks 支持 type/source/available/limit/offset；environments 支持 section/limit/offset。未声明的字段、重复字段与非法值会被拒绝；详情以 action=help 为准。`
const QUERY_DESCRIPTION_CONFIG = 'URL 查询串：key=value&key2=value2（URLSearchParams 解析）。每个动作只接受白名单字段；help 只接受 target；scan 支持 part/group/lang/limit/offset；sdks 支持 type/source/available/limit/offset；environments 支持 section/limit/offset；config.save/config.delete/config.duplicate 支持 expectedRevision。配置文件内容与命令字段必须放 data，不放 query；未声明的字段、重复字段与非法值会被拒绝；详情以 action=help 为准。'

const RUN_TOOL_DESCRIPTION = [
  '运行看板：在 DSH 宿主里启动、停止、重启当前会话工作区的长驻服务，读取原始日志，查看工作区运行状态；exec 在本机以当前会话工作区为默认目录一次性执行命令并直接返回输出。',
  `动作: ${RUN_TOOL_ACTIONS.join(' / ')}。`,
  '长期或常驻任务优先使用 runner_run 管理，不要用 shell 工具的 run_in_background 后台运行参数代替。',
  '添加并运行常驻配置：先用 runner_config 的 config.save（data 至少 { label, command }，参数放 args），再用本工具 start（id=返回的 config.configId），最后用 start 返回的 runId 作为 log 的 id 读日志。',
  'exec 一次性命令：data={ command(必填，非空字符串), args?(字符串数组), options?({ cwd?, env? }), timeoutMs?(正整数) }；默认工作目录为工作区根，options.cwd 可覆盖（不构成文件系统沙箱），省略 timeoutMs 使用默认超时。只在本机发起，不保存配置、不产生运行记录，不改变持久配置与任务文件；当前进程内看板会在 byAiOnce 分组显示只读临时任务，重启不恢复。超时后请求宿主终止托管范围并等待确认，确认失败返回 internal。仅用于一次性命令；长期或常驻任务改用 runner_config 的 config.save 保存后由本工具 start 管理，不要用 shell 工具的 run_in_background 后台运行参数代替。',
  '顶层只保留 action、id、query、data：data 只用于 exec；id 是主目标（start 填配置 id；stop/restart/log/run.clear/run.abandon 填运行记录 id），query 是动作筛选/游标/控制参数，不接受 params、configId、runId 等旧字段。',
  '工作区由当前会话自动获取，不接受 workspace 参数；只能操作当前工作区。被拒绝的请求不产生 runId、不改变徽章、不触碰日志文件。',
].join('')

const DEFAULT_GROUP_RULE = '默认归 byAi：忽略大小写查找同名分组，存在则复用其实际拼写，否则补建。scan 精确筛选时用返回的 config.group。'
const UPDATE_GROUP_RULE = '更新时只有省略 group 才保留原分组。'
const CONFIG_GROUP_RULE = `新建省略 group 时及 config.duplicate 的副本${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}`
const DELETE_CLEANUP_RULE = 'ok:true 仅表示配置已删除；如有 cleanupFailures，须复核各项的 runId 和失败原因，确认后仅用 runner_run 的 run.clear（id=runId，query=confirm=true）重试清理，不重复删除配置。'

const CONFIG_TOOL_DESCRIPTION = [
  '运行看板：查看当前会话工作区的扫描分段、SDK 条目与环境探测，并保存、删除、复制配置。',
  `动作: ${CONFIG_TOOL_ACTIONS.join(' / ')}。`,
  '用 config.save 保存配置：data 至少含 { label, command }（均为非空字符串），参数放 args（字符串数组）；options 可带 cwd、env；省略 configId 自动生成。',
  CONFIG_GROUP_RULE,
  '保存成功后把返回的 config.configId 作为 id，调用 runner_run 的 start 启动，再用 start 返回的 runId 作为 id 调 runner_run 的 log 读日志。',
  `config.delete 返回 ${DELETE_CLEANUP_RULE}`,
  '只要一次性执行、不保存配置时，改用 runner_run 的 exec；它只在当前进程的 byAiOnce 分组留下只读临时任务，重启不恢复。',
  '顶层只保留 action、id、query、data：id 是配置目标（config.delete/config.duplicate），query 是动作控制/筛选参数，data 只承载写负载（config.save 的配置内容对象、config.duplicate 的 {label}）。不接受 params、configId、runId 等旧字段。',
  '工作区由当前会话自动获取，不接受 workspace 参数；只能操作当前工作区。',
].join('')

function runParameterSpec() {
  return {
    action: {
      type: 'string',
      required: true,
      enum: [...RUN_TOOL_ACTIONS],
      description: `操作: ${RUN_TOOL_ACTIONS.join(' / ')}`,
    },
    id: { type: 'string', description: '主目标 id（非空字符串）：start 填配置 id（来自 runner_config 的 config.save 返回的 config.configId）；stop/restart/log/run.clear/run.abandon 填运行记录 id；其他动作不接受 id。' },
    [QUERY_PARAM]: { type: 'string', description: QUERY_DESCRIPTION_RUN },
    [DATA_PARAM]: {
      type: 'object',
      additionalProperties: true,
      description: '一次性命令负载（exec 必填，其他动作不接受 data）：{ command(非空字符串，必填), args?(字符串数组), options?({ cwd?, env? }), timeoutMs?(正整数) }。只在本机发起，以当前工作区为默认目录（options.cwd 可覆盖，不构成文件系统沙箱），不保存配置、不产生运行记录；当前进程内看板会在 byAiOnce 分组显示只读临时任务，重启不恢复；超时终止确认失败返回 internal。',
    },
  }
}

function configParameterSpec() {
  return {
    action: {
      type: 'string',
      required: true,
      enum: [...CONFIG_TOOL_ACTIONS],
      description: `操作: ${CONFIG_TOOL_ACTIONS.join(' / ')}。`,
    },
    id: { type: 'string', description: '主目标 id（非空字符串）：config.delete/config.duplicate 填配置 id；其他动作不接受 id。' },
    [QUERY_PARAM]: { type: 'string', description: QUERY_DESCRIPTION_CONFIG },
    [DATA_PARAM]: {
      type: 'object',
      additionalProperties: true,
      description: `config.save 必填配置对象（至少含 label 与 command，命令参数放 args，省略 configId 自动生成）。${UPDATE_GROUP_RULE}config.duplicate 可选 { label }；其他动作不接受 data。`,
    },
  }
}

const QUERY_TYPE_LABEL = Object.freeze({ string: '字符串', integer: '整数', boolean: '布尔值', enum: '枚举字符串', lang: '语言标识符', state: '运行状态字符串' })

function queryFieldDocs(fields) {
  return Object.values(fields).map((field) => {
    const doc = { name: field.name, type: QUERY_TYPE_LABEL[field.type] ?? field.type, description: field.description }
    if (field.values !== undefined) doc.allowed = [...field.values]
    if (field.default !== undefined) doc.default = field.default
    if (field.min !== undefined) doc.min = field.min
    if (field.max !== undefined) doc.max = field.max
    return doc
  })
}

const ACTION_DOCS = Object.freeze({
  tool: {
    help: {
      description: '查看本工具动作的完整用法：指定 target 查看一个动作，target=all 或省略时查看全部动作。',
      examples: [{ action: 'help' }, { action: 'help', query: 'target=start' }],
    },
  },
  run: {
    help: {
      description: '查看 runner_run 动作的完整用法：指定 target 查看一个动作，target=all 或省略时查看全部动作。',
      examples: [{ action: 'help' }, { action: 'help', query: 'target=start' }],
    },
    list: {
      description: '按当前工作区列出运行记录，支持按状态、配置、语言筛选和分页；默认只返回一页。',
      examples: [{ action: 'list', query: 'state=running&limit=20' }, { action: 'list', query: 'lang=go&limit=20' }],
    },
    start: {
      id: { required: true, description: '要启动的配置 id（非空字符串）。' },
      description: '在当前工作区启动一个已保存的配置；长期或常驻任务优先用本工具的 start 管理，不要用 shell 工具的 run_in_background 后台运行参数代替。id 填 runner_config 的 config.save 返回的 config.configId，之后把 start 返回的 runId 作为 id 调 log 读日志。',
      examples: [{ action: 'start', id: '<configId>' }, { action: 'start', id: 'demo-service' }],
    },
    exec: {
      data: {
        required: true,
        description: '一次性命令对象（必填）：command 必填非空字符串；args 可选字符串数组；options 可选 { cwd, env }；timeoutMs 可选正整数。在本机以当前工作区为默认目录执行（options.cwd 可覆盖，不构成文件系统沙箱），不保存配置、不产生运行记录；当前进程内看板会在 byAiOnce 分组显示只读临时任务，重启不恢复。',
        fields: [
          { name: 'command', type: 'string', required: true, description: '必填，非空命令行或可执行文件；可直接写 shell 语法。' },
          { name: 'args', type: 'string-array', required: false, description: '可选，命令参数字符串数组。' },
          { name: 'options', type: 'object', required: false, description: '可选：{ cwd?: 工作目录（默认工作区根，支持工作区变量；相对路径以工作区为基准，不构成文件系统沙箱）, env?: { 名称: 字符串值 } }。' },
          { name: 'timeoutMs', type: 'positive-integer', required: false, description: '可选，超时毫秒数；省略使用默认超时；超时后请求宿主终止托管进程范围并等待确认，确认成功返回 timedOut=true，确认失败返回 internal。' },
        ],
      },
      description: '在当前会话工作区（默认工作目录为工作区根；options.cwd 可覆盖，不构成文件系统沙箱）本机一次性执行命令，阻塞到结束并返回退出码、stdout、stderr、耗时与截断标记；不保存配置、不产生运行记录，不改变持久配置与任务文件；当前进程内看板在 byAiOnce 分组显示只读临时任务，重启不恢复。非零退出仍成功返回并给 exitCode；超时后请求宿主终止托管进程范围并等待确认，确认成功返回 timedOut=true，确认失败返回 ok:false + code=internal（reason=stop-unconfirmed 或 exit-unconfirmed）并保留已收集输出。仅用于一次性命令；长期或常驻任务改用 runner_config 的 config.save 保存后由本工具的 start 管理，不要用 shell 工具的 run_in_background 后台运行参数代替。',
      examples: [
        { action: 'exec', data: { command: 'npm', args: ['test'] } },
        { action: 'exec', data: { command: 'node', args: ['-e', 'console.log(process.cwd())'], options: { cwd: 'packages/app', env: { NODE_ENV: 'test' } }, timeoutMs: 120000 } },
      ],
      errors: ['run/invalid'],
    },
    stop: {
      id: { required: true, description: '要停止的运行记录 id（非空字符串）。' },
      description: '停止当前工作区的一条运行记录；force=true 时强制停止。',
      examples: [{ action: 'stop', id: '<runId>' }, { action: 'stop', id: '<runId>', query: 'force=true' }],
    },
    restart: {
      id: { required: true, description: '要重启的运行记录 id（非空字符串）。' },
      description: '重启当前工作区的一条运行记录。',
      examples: [{ action: 'restart', id: '<runId>' }],
    },
    log: {
      id: { required: true, description: '要读取日志的运行记录 id（非空字符串）。' },
      description: `首次读取不带游标。续读时在 query 中用 nextByte 作为 afterByte，向上翻页用 firstLine 作为 beforeLine；${LOG_CURSOR_RULE}。遇到 log/invalid-cursor 时重新无游标读取。`,
      examples: [
        { action: 'log', id: '<runId>', query: 'limitLines=100' },
        { action: 'log', id: '<runId>', query: 'afterByte=1024&runSeq=2' },
        { action: 'log', id: '<runId>', query: 'beforeLine=101&runSeq=2' },
      ],
    },
    'run.clear': {
      id: { required: true, description: '要清理的运行记录 id（非空字符串）。' },
      description: '清理已结束的运行记录；只有 query=confirm=true 时才执行。',
      examples: [{ action: 'run.clear', id: '<runId>', query: 'confirm=true' }],
    },
    'run.abandon': {
      id: { required: true, description: '要放弃的运行记录 id（非空字符串）。' },
      description: '放弃未确认的运行记录；只有 query=confirm=true 时才执行。',
      examples: [{ action: 'run.abandon', id: '<runId>', query: 'confirm=true' }],
    },
    scan: {
      description: '读取当前工作区的分段快照。part=summary（默认）只给计数与整体状态；configs/groups/unowned/suggestions 分段返回分页列表，可按 group/lang 筛选；不一次返回全部。',
      examples: [{ action: 'scan', query: 'part=summary' }, { action: 'scan', query: 'part=configs&lang=go&limit=20' }, { action: 'scan', query: 'part=suggestions&lang=go&limit=20' }],
    },
    sdks: {
      description: '列出可用 SDK 条目，支持按类型、来源、可用性筛选和分页；默认只返回一页。',
      examples: [{ action: 'sdks', query: 'type=node&available=true&limit=20' }],
    },
    environments: {
      description: '查看运行环境。默认 section=summary 只返回三段概览；section=wsl/docker/remote 只查对应段，remote 支持分页。',
      examples: [{ action: 'environments', query: 'section=summary' }, { action: 'environments', query: 'section=remote&limit=20' }],
    },
  },
  config: {
    help: {
      description: '查看 runner_config 动作的完整用法：指定 target 查看一个动作，target=all 或省略时查看全部动作。',
      examples: [{ action: 'help' }, { action: 'help', query: 'target=config.save' }],
    },
    scan: {
      description: '读取当前工作区的分段快照。part=summary（默认）只给计数与整体状态；configs/groups/unowned/suggestions 分段返回分页列表，可按 group/lang 筛选；不一次返回全部。',
      examples: [{ action: 'scan', query: 'part=summary' }, { action: 'scan', query: 'part=configs&lang=go&limit=20' }, { action: 'scan', query: 'part=suggestions&lang=go&limit=20' }],
    },
    sdks: {
      description: '列出可用 SDK 条目，支持按类型、来源、可用性筛选和分页；默认只返回一页。',
      examples: [{ action: 'sdks', query: 'type=node&available=true&limit=20' }],
    },
    environments: {
      description: '查看运行环境。默认 section=summary 只返回三段概览；section=wsl/docker/remote 只查对应段，remote 支持分页。',
      examples: [{ action: 'environments', query: 'section=summary' }, { action: 'environments', query: 'section=remote&limit=20' }],
    },
    'config.save': {
      data: {
        required: true,
        description: '配置内容对象（必填）：至少 label（非空显示名）与 command（非空命令/可执行文件）；参数放 args（字符串数组）；options 可放 cwd、env；configId 可省略，自动生成。',
        fields: [
          { name: 'configId', type: 'string', required: false, description: '可选；省略时自动生成，创建后不可改。' },
          { name: 'label', type: 'string', required: true, description: '必填，非空，看板显示名称；重名会被拒绝。' },
          { name: 'command', type: 'string', required: true, description: '必填，非空命令或可执行文件。' },
          { name: 'args', type: 'string-array', required: false, description: '可选，命令参数字符串数组；不要把参数并进 command，也不要另造字段。' },
          { name: 'options', type: 'object', required: false, description: '可选：{ cwd?: 工作目录, env?: { 名称: 字符串值 } }。' },
          { name: 'targetId', type: 'string', required: false, description: '可选，运行目标 id；省略为本机。' },
          { name: 'group', type: 'string', required: false, description: `可选，看板分组。新建省略时${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}` },
          { name: 'hidden', type: 'boolean', required: false, description: '可选，是否在看板隐藏。' },
          { name: 'order', type: 'integer', required: false, description: '可选，排序值。' },
          { name: 'build', type: 'object', required: false, description: '可选，构建步骤。' },
          { name: 'beforeRun', type: 'string-array', required: false, description: '可选，启动前依次执行的脚本文本数组（每项为字符串）。' },
          { name: 'sdkId', type: 'string', required: false, description: '可选，绑定的 SDK id。' },
          { name: 'sdkProfileId', type: 'string', required: false, description: '可选，SDK profile id。' },
          { name: 'sdkValues', type: 'object', required: false, description: '可选，SDK 变量值。' },
          { name: 'envVars', type: 'object', required: false, description: '可选，随配置保存的附加变量对象；启动环境请用 options.env，该字段不直接注入运行环境。' },
          { name: 'hooks', type: 'array', required: false, description: '可选，启动前钩子数组；元素为对象，kind 取 build、reference 或 script，字段随 kind 不同。' },
        ],
      },
      description: `新增或更新一个可反复运行的配置。配置内容对象放 data，不用 params 或 configuration；expectedRevision 放 query。新建省略 group 时${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}成功后从返回的 config.configId 取 id，调用 runner_run 的 start 启动，之后把 start 返回的 runId 作为 id 调 runner_run 的 log 读日志。`,
      examples: [
        { action: 'config.save', data: { label: 'web-dev', command: 'npm', args: ['run', 'dev'] } },
        { action: 'config.save', data: { configId: 'demo', label: 'demo-service', command: 'node', args: ['server.js'], options: { cwd: 'packages/app' } }, query: 'expectedRevision=0' },
      ],
    },
    'config.delete': {
      id: { required: true, description: '要删除的配置 id（非空字符串）。' },
      description: `删除配置；expectedRevision 放 query，不接受 data。${DELETE_CLEANUP_RULE}`,
      examples: [{ action: 'config.delete', id: '<configId>', query: 'expectedRevision=1' }],
    },
    'config.duplicate': {
      id: { required: true, description: '要复制的配置 id（非空字符串）。' },
      data: {
        required: false,
        description: '可选负载对象，只允许 label 字段（新名称）；其他字段会被拒绝。',
        fields: [{ name: 'label', type: 'string', required: false, description: '可选，复制后的新名称。' }],
      },
      description: `复制配置；新名称放 data.label，expectedRevision 放 query。副本${DEFAULT_GROUP_RULE}`,
      examples: [{ action: 'config.duplicate', id: '<configId>', data: { label: 'copy' }, query: 'expectedRevision=2' }],
    },
  },
})

function helpResult(tool, target) {
  const toolName = tool === 'config' ? CONFIG_TOOL_NAME : TOOL_NAME
  const actions = tool === 'config' ? CONFIG_TOOL_ACTIONS : RUN_TOOL_ACTIONS
  const fieldsTable = tool === 'config' ? CONFIG_QUERY_FIELDS : RUN_QUERY_FIELDS
  const docs = ACTION_DOCS[tool]
  const base = helpPayload()
  const rows = new Map(base.actions.map((row) => [row.name, row]))
  const chosen = target === 'all' ? actions : [target]
  return {
    ok: true,
    tool: toolName,
    target,
    actions: chosen.map((action) => {
      const doc = docs[action]
      const row = rows.get(action)
      const queryFields = queryFieldDocs(fieldsTable[action] ?? EMPTY_QUERY_FIELDS)
      const parameters = {
        action: { type: 'string', required: true, description: `取值: ${actions.join(' / ')}` },
        id: doc?.id === undefined ? null : { type: 'string', required: doc.id.required === true, description: doc.id.description },
        query: { type: 'string', required: false, description: 'URL 查询串（key=value&key2=value2）；只允许 fields 列出的字段，未知字段与重复字段会被拒绝。', fields: queryFields },
      }
      if (tool === 'config' || doc?.data !== undefined) {
        const dataDoc = doc?.data
        parameters.data = dataDoc === undefined
          ? null
          : {
              type: 'object',
              required: dataDoc.required === true,
              description: dataDoc.description,
              ...(Array.isArray(dataDoc.fields)
                ? { fields: dataDoc.fields.map((field) => ({ ...field })) }
                : {}),
            }
      }
      return {
        action,
        description: doc?.description ?? '',
        parameters,
        examples: doc?.examples ?? [],
        errors: row?.errors ?? [],
      }
    }),
    notes: [
      ...(tool === 'config'
        ? []
        : ['长期或常驻任务优先使用 runner_run（保存配置后 start 管理并读日志），不要用 shell 工具的 run_in_background 后台运行参数代替；一次性命令用 exec。']),
      '顶层字段只有 action、id、query、data；data 用于 runner_run 的 exec（一次性命令对象）与 runner_config 的 config.save/config.duplicate。旧字段 params、configId、runId、force、confirm、expectedRevision、label、options、configuration 一律拒绝。',
      tool === 'config'
        ? '新增并运行常驻配置：config.save 的 data 至少 { label: 非空字符串, command: 非空字符串 }，参数放 args 字符串数组；成功后取返回的 config.configId 作为 id，调用 runner_run 的 start，之后把 start 返回的 runId 作为 log 的 id 读日志。只想一次性执行用 runner_run 的 exec。'
        : `添加并运行常驻配置：先用 runner_config 的 config.save（data 至少 { label, command }，参数放 args），再把返回的 config.configId 作为 id 调用 start，之后把 start 返回的 runId 作为 log 的 id 读日志。${CONFIG_GROUP_RULE}一次性执行用 exec，不保存配置、不产生运行记录；当前进程内看板在 byAiOnce 分组显示只读临时任务，重启不恢复。`,
      tool === 'config'
        ? CONFIG_GROUP_RULE
        : 'exec 成功只在当前进程的 byAiOnce 分组留下只读临时任务，不写配置文件、任务文件或运行记录，重启不恢复。',
      'query 用 URL 参数格式；每个动作的白名单以本帮助的 query.fields 为准，未声明的字段、重复字段、格式错误与非法值会被拒绝。',
      '工作区由工具从当前会话自动获取，不接受 workspace 参数；只能操作当前工作区。',
      '被拒绝的请求不产生 runId、不改变徽章、不触碰日志文件；通用业务错误: store/corrupted、workspace/unavailable、internal。',
    ],
  }
}

function createRunActionTool(call) {
  const parameters = runParameterSpec()
  return defineTool({
    name: TOOL_NAME,
    deferLoading: true,
    description: RUN_TOOL_DESCRIPTION,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: async (args, exec) => {
      const action = args?.action
      const normalized = normalizeActionCall('run', action, args)
      if (normalized.helpTarget !== undefined) return helpResult('run', normalized.helpTarget)
      if (normalized.invalid !== undefined) return normalized.invalid
      if (normalized.validateLegacy === true) {
        const invalid = validateArgs(action, normalized.call)
        if (invalid !== null) return remapLegacyInvalid(invalid)
      }
      const result = await call(action, normalized.call, exec)
      return action === 'log' ? projectAgentLog(result) : result
    },
  })
}

function createConfigActionTool(call) {
  const parameters = configParameterSpec()
  return defineTool({
    name: CONFIG_TOOL_NAME,
    deferLoading: true,
    description: CONFIG_TOOL_DESCRIPTION,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: async (args, exec) => {
      const action = args?.action
      const normalized = normalizeActionCall('config', action, args)
      if (normalized.helpTarget !== undefined) return helpResult('config', normalized.helpTarget)
      if (normalized.invalid !== undefined) return normalized.invalid
      if (normalized.validateLegacy === true) {
        const invalid = validateArgs(action, normalized.call)
        if (invalid !== null) return remapLegacyInvalid(invalid)
      }
      return call(action, normalized.call, exec)
    },
  })
}

/**
 * 注入面使用的两个 action 模式工具定义(运行程序 / 配置),严格返回 2 个。
 */
export function createActionTools({ call }) {
  return [createRunActionTool(call), createConfigActionTool(call)]
}

/**
 * 建工具定义。
 * @param call (action, args, exec) => Promise<结果对象>
 */
export function createTool({ call }) {
  return defineTool({
    name: TOOL_NAME,
    // 默认折叠:说明与参数不常驻上下文,需要时调 action=help
    deferLoading: true,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult,
    },
    execute: async (args, exec) => {
      const action = args?.action
      // 第 0 步先校验再分发:help 也一样走这里,带别的参数名照样按 internal 拒绝(§12 L777)
      const invalid = validateArgs(action, args)
      if (invalid !== null) {
        // 参数层的问题与业务错误分开:调用方写错了参数,不是一个业务结果
        return { ok: false, code: invalid.code, parameter: invalid.parameter, message: invalid.message }
      }
      if (action === 'help') return helpPayload()
      const result = await call(action, args, exec)
      // log 走 Agent 投影:行只给文本,字节坐标不下发给模型;其余动原样返回
      return action === 'log' ? projectAgentLog(result) : result
    },
  })
}

/**
 * 注册两个注入式工具（运行程序 / 配置）。返回幂等注销函数;未注册时返回空函数。
 * 使用 ctx.inject(['tools']) 延迟到宿主 tools 服务可用时注册；两个工具要么都在，要么整体回滚。
 */
export function registerTool(ctx, { call }) {
  const definitions = createActionTools({ call })
  let disposeRegistered = null
  const disposeAll = () => {
    const dispose = disposeRegistered
    disposeRegistered = null
    if (typeof dispose === 'function') dispose()
  }
  const registerWith = (tools) => {
    if (typeof tools?.register !== 'function') return null
    const disposers = []
    try {
      for (const definition of definitions) {
        const dispose = tools.register(definition)
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      return () => {
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            dispose()
          } catch {}
        }
      }
    } catch (error) {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {}
      }
      console.warn(`[run-dashboard] Agent 工具注册失败, 工具面停用: ${String(error?.message ?? error)}`)
      return null
    }
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], (tctx) => {
      if (disposeRegistered !== null) return () => disposeAll()
      const dispose = registerWith(tctx?.tools)
      if (dispose === null) {
        if (typeof tctx?.tools?.register !== 'function') {
          console.warn('[run-dashboard] 宿主缺 tools 服务(tools.register), Agent 工具面不注册')
        }
        return () => {}
      }
      disposeRegistered = dispose
      return () => disposeAll()
    })
    return disposeAll
  }
  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (typeof tools?.register !== 'function') {
    console.warn('[run-dashboard] 宿主缺 tools 服务(tools.register), Agent 工具面不注册')
    return disposeAll
  }
  disposeRegistered = registerWith(tools)
  return disposeAll
}
