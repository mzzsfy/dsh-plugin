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

export const TOOL_NAME = 'run_dashboard'
export const CONFIG_TOOL_NAME = 'run_dashboard_config'
export const TOOL_NAMES = Object.freeze([TOOL_NAME, CONFIG_TOOL_NAME])
export const MAX_TOOLS = 2
export const MAX_PARAMS = 7
export const PARAMS_PARAM = 'params'
export const DATA_PARAM = 'data'

// 两个注入工具按动作类别分工:运行程序与配置不混在同一张动作表里。
// params 是每个工具唯一的 URL 参数格式可变参数;配置内容对象走 data,顶层参数严格不超过 7 个。
export const RUN_TOOL_ACTIONS = Object.freeze([
  'help', 'list', 'start', 'stop', 'restart', 'log', 'scan', 'sdks', 'environments', 'run.clear', 'run.abandon',
])
export const CONFIG_TOOL_ACTIONS = Object.freeze([
  'help', 'scan', 'sdks', 'environments', 'config.save', 'config.delete', 'config.duplicate',
])

const DESCRIPTION = [
  '运行看板:在 DSH 宿主里启停工作区中的长驻服务,读它们的原始日志。',
  `动作:${ACTIONS.join(' / ')}。`,
  '工作区由工具从当前会话自动获取,不需要也不接受 workspace 参数。',
  '被拒绝的请求不产生 runId、不改变徽章、不触碰日志文件。',
].join('')

// 参数说明:字段名 → 含义。哪些动作用它、必填与否一律由 SPEC 决定,这里不重复书写。
// 放宽成任意 JSON 的字段不带类型约束,所以每一条都写明取值与下限。
const PARAM_DOCS = Object.freeze({
  action: `要执行的动作名(字符串),取值见 description 的动作清单;不认识的动作名与参数名一律按 internal 拒绝。用 help 看每个动作的参数与示例。`,
  runId: '运行记录 id(非空字符串)。stop/restart/log/run.clear/run.abandon 用它定位。',
  configId: '配置 id(非空字符串)。start/config.delete/config.duplicate 用它定位。',
  configuration: 'config.save 的配置内容(对象)。',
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

const PARAMS_DESCRIPTION_RUN = '可变参数，URL 参数格式：key=value&key2=value2（URLSearchParams 解析，键值按 URL 编码）。字段随动作变化：start 可传 configId；stop 可传 runId、force（true/false）；restart 可传 runId；log 可传 runId、afterByte、beforeLine、limitLines、runSeq（整数）；run.clear/run.abandon 可传 runId、confirm（true）。configId/runId 也可用顶层同名字段传入，顶层与 params 二选一；其余可变字段必须写进 params。'
const PARAMS_DESCRIPTION_CONFIG = '可变参数，URL 参数格式：key=value&key2=value2（URLSearchParams 解析，键值按 URL 编码）。字段随动作变化：config.save 可传 expectedRevision（非负整数）；config.delete 可传 configId、expectedRevision（非负整数）；config.duplicate 可传 configId、label、expectedRevision（非负整数）。configId 也可用顶层同名字段传入，顶层与 params 二选一；config.save 的配置内容对象放 data，不写进 params。'

const RUN_TOP_LEVEL_KEYS = Object.freeze({
  start: ['configId'],
  stop: ['runId'],
  restart: ['runId'],
  log: ['runId'],
  'run.clear': ['runId'],
  'run.abandon': ['runId'],
})
const CONFIG_TOP_LEVEL_KEYS = Object.freeze({
  'config.delete': ['configId'],
  'config.duplicate': ['configId'],
})
const RUN_ACTIONS = new Set(RUN_TOOL_ACTIONS)
const CONFIG_ACTIONS = new Set(CONFIG_TOOL_ACTIONS)

function invalidParameter(action, parameter, message) {
  const code = parameter === 'action' ? 'internal' : argErrorCodeOf(action)
  return { ok: false, code, parameter, message }
}

function unknownParameter(key) {
  return { ok: false, code: 'internal', parameter: key, message: `不认识的参数名: ${key}` }
}

function firstUnknownKey(args, allowed) {
  for (const key of Object.keys(args ?? {})) {
    if (!allowed.has(key)) return unknownParameter(key)
  }
  return null
}

function duplicateParameter(key) {
  return { ok: false, code: 'internal', parameter: key, message: `参数重复: ${key}（顶层与 params 只能选一处）` }
}

function actionFieldsOf(action) {
  const spec = SPEC[action]
  return [...spec.required, ...spec.optional, ...spec.runtime]
}

function paramsItemOf(action, key) {
  // 配置内容对象体积大，不塞进 URL 参数格式的 params，统一走 data。
  if (key === 'configuration') return undefined
  return actionFieldsOf(action).find((item) => item.name === key)
}

function parseParamsFields(action, raw, domainCode = null) {
  const code = domainCode ?? argErrorCodeOf(action)
  const formatError = (message) => ({ ok: false, code, parameter: PARAMS_PARAM, message })
  if (raw === undefined) return { fields: new Map() }
  if (typeof raw !== 'string') return { invalid: formatError('params 必须是字符串') }
  const text = raw.trim()
  if (text === '') return { fields: new Map() }
  // URLSearchParams 对坏 % 编码会原样吃下；这里先按 URL 参数格式拦下不完整的百分号编码。
  if (/%(?![0-9a-fA-F]{2})/.test(text)) {
    return { invalid: formatError('params 不是合法的 URL 参数格式（百分号编码不完整）') }
  }
  const fields = new Map()
  for (const [key, value] of new URLSearchParams(text).entries()) {
    if (fields.has(key)) return { invalid: { ok: false, code: 'internal', parameter: key, message: `params 字段重复: ${key}` } }
    const item = paramsItemOf(action, key)
    if (item === undefined) return { invalid: unknownParameter(key) }
    fields.set(key, { item, value })
  }
  return { fields }
}

function coerceParamValue(item, value) {
  if (item.type === 'integer') {
    if (/^-?\d+$/.test(value)) {
      const number = Number(value)
      if (Number.isSafeInteger(number)) return number
    }
    // 不能解析的值保留原串，由 validateArgs 按原有顺序与域类型报错。
    return value
  }
  if (item.type === 'boolean') {
    if (value === 'true') return true
    if (value === 'false') return false
    return value
  }
  return value
}

function normalizeArgs(action, args, identityKeys, includeData, domainCode = null) {
  const allowed = new Set(['action', PARAMS_PARAM, ...identityKeys, ...(includeData ? [DATA_PARAM] : [])])
  const unknown = firstUnknownKey(args, allowed)
  if (unknown !== null) return { invalid: unknown }
  const parsed = parseParamsFields(action, args[PARAMS_PARAM], domainCode)
  if (parsed.invalid !== undefined) return parsed
  const legacy = {}
  for (const key of identityKeys) {
    const top = args[key]
    const query = parsed.fields.get(key)
    if (top !== undefined && query !== undefined) return { invalid: duplicateParameter(key) }
    if (top !== undefined) legacy[key] = top
    else if (query !== undefined) legacy[key] = coerceParamValue(query.item, query.value)
  }
  for (const [key, entry] of parsed.fields) {
    if (identityKeys.includes(key)) continue
    legacy[key] = coerceParamValue(entry.item, entry.value)
  }
  if (includeData) {
    if (args[DATA_PARAM] === undefined) {
      return { invalid: { ok: false, code: 'config/invalid', parameter: DATA_PARAM, message: '缺少必填参数 data（config.save 的配置内容对象）' } }
    }
    legacy.configuration = args[DATA_PARAM]
  }
  return { legacy }
}

function runParameterSpec() {
  return {
    action: {
      type: 'string',
      required: true,
      enum: [...RUN_TOOL_ACTIONS],
      description: `操作: ${RUN_TOOL_ACTIONS.join(' / ')}`,
    },
    configId: { type: 'string', description: 'start 的配置 id（非空字符串）；也可写进 params 的 configId=...，与顶层二选一。' },
    runId: { type: 'string', description: 'stop/restart/log/run.clear/run.abandon 的运行记录 id（非空字符串）；也可写进 params，与顶层二选一。' },
    [PARAMS_PARAM]: { type: 'string', description: PARAMS_DESCRIPTION_RUN },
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
    configId: { type: 'string', description: 'config.delete/config.duplicate 的配置 id（非空字符串）；也可写进 params，与顶层二选一。' },
    [DATA_PARAM]: { type: 'object', additionalProperties: true, description: '结构化数据载荷：config.save 的配置内容对象（必填对象）；其他动作不接受 data。' },
    [PARAMS_PARAM]: { type: 'string', description: PARAMS_DESCRIPTION_CONFIG },
  }
}

const RUN_TOOL_DESCRIPTION = [
  '运行看板：运行程序相关能力，在 DSH 宿主里启动、停止、重启工作区长驻服务并读取原始日志。',
  `动作（必须通过 action 分发）: ${RUN_TOOL_ACTIONS.join(' / ')}。`,
  '顶层只保留 action、configId、runId、params；configId/runId 也可放进 params，其余可变字段（force、confirm、afterByte/beforeLine/limitLines/runSeq）按 URL 参数格式写进 params。',
  '工作区由当前会话自动获取，不接受显式 workspace 参数。被拒绝的请求不产生 runId、不改变徽章、不触碰日志文件。',
].join('')

const CONFIG_TOOL_DESCRIPTION = [
  '运行看板：配置相关能力，读取工作区运行配置并保存、删除、复制配置，查看 SDK 条目与环境探测结果。',
  `动作（必须通过 action 分发）: ${CONFIG_TOOL_ACTIONS.join(' / ')}。`,
  '顶层只保留 action、configId、data、params；config.save 的配置内容对象放 data，其余可变字段（expectedRevision、label）按 URL 参数格式写进 params。',
  '工作区由当前会话自动获取，不接受显式 workspace 参数。',
].join('')

function helpOf(toolName, actions, parameters, notes) {
  const base = helpPayload()
  const rows = new Map(base.actions.map((row) => [row.name, row]))
  const examples =
    toolName === TOOL_NAME
      ? [
          { action: 'help', args: {} },
          { action: 'list', args: {} },
          { action: 'start', args: { configId: 'my-service' } },
          { action: 'stop', args: { runId: '<runId>', params: 'force=true' } },
          { action: 'log', args: { runId: '<runId>', params: 'limitLines=100&runSeq=2' } },
          { action: 'scan', args: {} },
        ]
      : [
          { action: 'help', args: {} },
          { action: 'scan', args: {} },
          { action: 'config.save', args: { data: { label: 'my-service' }, params: 'expectedRevision=0' } },
          { action: 'config.delete', args: { configId: '<configId>', params: 'expectedRevision=1' } },
          { action: 'config.duplicate', args: { configId: '<configId>', params: 'label=copy' } },
        ]
  return {
    ok: true,
    tool: toolName,
    parameters,
    actions: actions.map((name) => {
      const row = rows.get(name)
      return {
        name,
        category: row?.category ?? 'global',
        required: row?.required ?? [],
        optional: row?.optional ?? [],
        success: row?.success ?? '',
        errors: row?.errors ?? [],
      }
    }),
    examples,
    notes,
  }
}

function runHelp() {
  return helpOf(TOOL_NAME, RUN_TOOL_ACTIONS, Object.keys(runParameterSpec()), [
    'action 是分发键，动作表 required/optional 列是业务字段名。',
    'params 是 URL 参数格式的可变参数（URLSearchParams）：如 runId=r1&force=true 或 afterByte=0&limitLines=100&runSeq=2；未知字段、重复字段与非法整数/布尔值会被拒绝。',
    'configId/runId 也可用顶层同名字段传，顶层与 params 二选一；其余可变字段必须放 params。',
    '工作区由工具从当前会话自动获取，不接受显式 workspace 参数。',
  ])
}

function configHelp() {
  return helpOf(CONFIG_TOOL_NAME, CONFIG_TOOL_ACTIONS, Object.keys(configParameterSpec()), [
    'action 是分发键，动作表 required/optional 列是业务字段名。',
    'params 是 URL 参数格式的可变参数（URLSearchParams）：如 expectedRevision=3 或 configId=c1&label=copy；未知字段、重复字段与非法值会被拒绝。',
    'config.save 的配置内容对象放 data（必填对象），不要写进 params；configId 也可用顶层同名字段传，顶层与 params 二选一。',
    '工作区由工具从当前会话自动获取，不接受显式 workspace 参数。',
  ])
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
      if (!RUN_ACTIONS.has(action)) return invalidParameter('help', 'action', `不认识的动作名: ${action}`)
      const normalized = normalizeArgs(action, args, RUN_TOP_LEVEL_KEYS[action] ?? [], false)
      if (normalized.invalid) return normalized.invalid
      if (action === 'help') return runHelp()
      const invalid = validateArgs(action, normalized.legacy)
      if (invalid !== null) return { ok: false, code: invalid.code, parameter: invalid.parameter, message: invalid.message }
      const result = await call(action, normalized.legacy, exec)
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
      if (!CONFIG_ACTIONS.has(action)) return invalidParameter('help', 'action', `不认识的动作名: ${action}`)
      const normalized = normalizeArgs(action, args, CONFIG_TOP_LEVEL_KEYS[action] ?? [], action === 'config.save', 'config/invalid')
      if (normalized.invalid) return normalized.invalid
      if (action === 'help') return configHelp()
      const invalid = validateArgs(action, normalized.legacy)
      if (invalid !== null) return { ok: false, code: invalid.code, parameter: invalid.parameter, message: invalid.message }
      return call(action, normalized.legacy, exec)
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
