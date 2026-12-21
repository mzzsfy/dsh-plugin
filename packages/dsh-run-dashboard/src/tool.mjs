// Agent 工具的宿主注册面:把 toolface.mjs 的动作定义变成 defineTool 并注册。
//
// defineTool 的契约(dsh-tools):
//   parameters  是「属性名 → 值 schema」的映射;定义期编译成 enforced 子集,
//               吃不下 minLength/minimum/additionalProperties 这类关键字
//   output      必须同时给 schema 与 render,render 把执行结果转成 ContentBlock[]
//   execute     之前宿主自己按 parameters 跑一遍校验,违规抛 ToolArgsError(INVALID_ARGS)
// execute 返回的是 output.schema 声明的规范值。

import { defineTool } from '@deepseek-ai/dsh-tools'

import { ACTIONS, SPEC, helpPayload, validateArgs } from './lib/toolface.mjs'

export const TOOL_NAME = 'run_dashboard'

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
  targetId: '执行目标 id(非空字符串)。target.delete 用它定位。',
  target: 'target.save 的目标定义(对象,含 type/name 与承载参数)。',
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
 * 注册工具。返回注销函数;未注册时返回空函数。
 */
export function registerTool(ctx, { call }) {
  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (typeof tools?.register !== 'function') {
    console.warn('[run-dashboard] 宿主缺 tools 服务(tools.register), Agent 工具面不注册')
    return () => {}
  }
  try {
    const dispose = tools.register(createTool({ call }))
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    console.warn(`[run-dashboard] Agent 工具注册失败, 工具面停用: ${String(error?.message ?? error)}`)
    return () => {}
  }
}
