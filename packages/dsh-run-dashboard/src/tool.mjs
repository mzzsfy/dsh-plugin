// 宿主校验工具的顶层类型；这里按动作限定参数、解析查询并投影业务结果。
import { defineTool } from '@deepseek-ai/dsh-tools'

import { AI_ONCE_GROUP } from './lib/agent-tasks.mjs'
import { DEFAULT_CONTEXT, MAX_SEARCH_UNITS } from './lib/agent-log-search.mjs'
import { CONTEXT_RADIUS, TRUNCATED_AT } from './lib/deep-search.mjs'
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS } from './lib/readiness.mjs'
import {
  ARG_ERROR, CONFIG_GROUP_RULE, DEFAULT_GROUP_RULE, LOG_MINIMUM, UPDATE_GROUP_RULE, validateLogArgs,
} from './lib/toolface.mjs'
import { isKnownState, isUnconfirmed } from './lib/state.mjs'

export const TOOL_NAME = 'runner_run'
export const CONFIG_TOOL_NAME = 'runner_config'
export const TOOL_NAMES = Object.freeze([TOOL_NAME, CONFIG_TOOL_NAME])
export const MAX_TOOLS = 2
export const MAX_PARAMS = 7
export const QUERY_PARAM = 'query'
export const DATA_PARAM = 'data'

// 两个注入工具按动作类别分工:运行程序与配置不混在同一张动作表里。
// query 只放 URL 查询串，命令和配置对象走 data。
export const RUN_TOOL_ACTIONS = Object.freeze([
  'help', 'scan', 'list', 'run.recover', 'run.inspect', 'wait', 'start', 'log', 'log.search', 'stop', 'restart', 'exec', 'sdks', 'environments', 'run.clear', 'run.abandon',
])
export const CONFIG_TOOL_ACTIONS = Object.freeze([
  'help', 'scan', 'sdks', 'environments', 'config.get', 'config.check', 'config.save', 'config.delete', 'config.duplicate', 'config.plan', 'config.reinit',
])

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

function followUp(args, result) {
  if (args?.action === 'log.search') {
    if (result.code === 'log/invalid-cursor') return '快照失效或不属于本次调用。核对原 runId，在同一会话用 q 重新搜索。'
    if (result.reason === 'not-cleared') return '当前记录尚无可搜索的日志，稍后用原 runId 重试。'
    if (result.reason === 'bad-match-index') return 'matchIndex 请用搜索结果 items[].index，不是行号。'
    if (result.reason === 'snapshot-limit') return '快照超出容量，改用 log 分段读取。'
  }
  if (args?.action === 'start' && result.code === 'run/conflict' && result.runId) {
    const action = isUnconfirmed(result.state) ? 'run.recover' : 'log'
    return `已有实例，勿重复启动：${TOOL_NAME} action=${action}，id=${JSON.stringify(result.runId)}。`
  }
  if (result.code === 'run/not-found' && args?.action !== 'run.recover') {
    return `旧编号不跳转。按配置找回当前记录：${TOOL_NAME} action=run.recover，query="${RECOVER_BY_CONFIG.query}"。`
  }
  if (result.code === 'config/conflict' || result.code === 'config/not-found' || ['label-taken', 'label-collision'].includes(result.reason)) {
    return `先复查已有配置和 revision，勿换名新建或覆盖：${CONFIG_TOOL_NAME} action=scan，query="${FIND_CONFIG.query}"。`
  }
  return null
}

const renderResult = (args, value) => {
  if (args?.action === 'help' && value?.ok && value.tool) {
    return [{ type: 'text', text: renderHelp(value, new URLSearchParams(args.query?.trim()).has('target')) }]
  }
  if (value !== null && typeof value === 'object' && value.ok === false) {
    const head = `失败: ${value.code ?? 'unknown'}`
    const detail = value.reason !== undefined ? ` (${value.reason})` : ''
    const rest = JSON.stringify(value, null, 2)
    return [{ type: 'text', text: [head + detail, followUp(args, value), rest].filter(Boolean).join('\n') }]
  }
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const AGENT_PAGE_DEFAULT = 20
const AGENT_PAGE_MAX = 100
const AGENT_PAGE_MIN = 1
const FIELD = (name, type, description, extra = {}) => Object.freeze({ name, type, description, ...extra })
const LIMIT_FIELD = FIELD('limit', 'integer', `分页条数（整数，范围 ${AGENT_PAGE_MIN} 到 ${AGENT_PAGE_MAX}），默认 ${AGENT_PAGE_DEFAULT}。`, { min: AGENT_PAGE_MIN, max: AGENT_PAGE_MAX, default: AGENT_PAGE_DEFAULT })
const OFFSET_FIELD = FIELD('offset', 'integer', '分页起点（非负整数），默认 0。', { min: 0, default: 0 })
const LANG_FIELD = FIELD('lang', 'lang', '按配置的 sdkProfileId 筛选（如 go、node、python）；扫描建议按 kind 筛选。')

const EMPTY_QUERY_FIELDS = Object.freeze({})
const TARGET_DESCRIPTION = '省略看使用模式和动作索引，传动作名看单项，all 看完整手册。'
const targetField = (actions) => FIELD('target', 'enum', TARGET_DESCRIPTION, { values: Object.freeze([...actions, 'all']), default: 'all' })

const SCAN_QUERY_FIELDS = Object.freeze({
  part: FIELD('part', 'enum', '默认 summary 看计数和 revision；传 q 默认 configs。configs/groups/unowned/suggestions 分页。', { values: Object.freeze(['summary', 'configs', 'groups', 'unowned', 'suggestions']), default: 'summary' }),
  q: FIELD('q', 'string', '仅 configs：按名称、配置 ID、命令、参数、目录、分组、模板、目标和准备步骤搜索。空格分词，全部命中，忽略大小写。'),
  group: FIELD('group', 'string', '仅 configs：按返回的 group 精确匹配。'),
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
  section: FIELD('section', 'enum', 'summary 概览；wsl/docker 本机探测；targets 离线目标目录；remote 联机探测远端。后两段支持分页。', { values: Object.freeze(['summary', 'wsl', 'docker', 'remote', 'targets']), default: 'summary' }),
  limit: LIMIT_FIELD,
  offset: OFFSET_FIELD,
})
const FORCE_FIELD = FIELD('force', 'boolean', '传 true 强制停止。')
const CONFIRM_FIELD = FIELD('confirm', 'boolean', '只认 true；省略或传 false 时由业务拒绝确认。')
const EXPECTED_REVISION_FIELD = FIELD('expectedRevision', 'integer', '乐观锁版本号（非负整数）。', { min: 0 })
const LOG_QUERY_FIELDS = Object.freeze({
  afterByte: FIELD('afterByte', 'integer', '字节游标，至少 0；与 beforeLine 互斥。', { min: LOG_MINIMUM.afterByte }),
  beforeLine: FIELD('beforeLine', 'integer', '向上翻页的行游标，至少 1；与 afterByte 互斥。', { min: LOG_MINIMUM.beforeLine }),
  limitLines: FIELD('limitLines', 'integer', '单页最多行数，至少 1；超过上限按上限处理。', { min: LOG_MINIMUM.limitLines }),
  runSeq: FIELD('runSeq', 'integer', '当前日志代次，至少 1；传 afterByte 或 beforeLine 时必填，首次读取时可省略。', { min: LOG_MINIMUM.runSeq }),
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
  'run.inspect': EMPTY_QUERY_FIELDS,
  wait: Object.freeze({
    until: FIELD('until', 'enum', '等待主命令运行、就绪条件、确认退出或日志字面量。', { values: ['running', 'ready', 'exit', 'log'], default: 'running' }),
    timeoutMs: FIELD('timeoutMs', 'integer', `等待上限（毫秒），范围 1 到 ${MAX_WAIT_TIMEOUT_MS}，默认 ${DEFAULT_WAIT_TIMEOUT_MS}，超时不终止任务。`, { min: 1, max: MAX_WAIT_TIMEOUT_MS, default: DEFAULT_WAIT_TIMEOUT_MS }),
    q: FIELD('q', 'string', '仅 until=log 必填，区分大小写的字面量。'),
  }),
  exec: EMPTY_QUERY_FIELDS,
  stop: Object.freeze({ force: FORCE_FIELD }),
  restart: EMPTY_QUERY_FIELDS,
  log: LOG_QUERY_FIELDS,
  'log.search': Object.freeze({
    q: FIELD('q', 'string', `首次必填，单行字面量（最多 ${MAX_SEARCH_UNITS} 个 UTF-16 单元），不分词、不用正则。空格可用 +，字面 +、&、% 分别用 %2B、%26、%25。`),
    caseSensitive: FIELD('caseSensitive', 'boolean', '仅首次：区分大小写，默认 false。', { default: false }),
    wholeWord: FIELD('wholeWord', 'boolean', '仅首次：整词匹配，词字符为 ASCII 字母、数字、下划线，默认 false。', { default: false }),
    limit: LIMIT_FIELD,
    snapshotId: FIELD('snapshotId', 'string', '续页、看上下文或释放时必填，三者选一。不能再传 q 或匹配选项。'),
    offset: FIELD('offset', 'integer', '快照内跳过的命中数，默认 0；可带 limit。', { min: 0, max: TRUNCATED_AT - 1 }),
    matchIndex: FIELD('matchIndex', 'integer', '取 items[].index 看该处上下文，从 1 开始。', { min: 1, max: TRUNCATED_AT }),
    context: FIELD('context', 'integer', `仅随 matchIndex：前后各取几行，0 到 ${CONTEXT_RADIUS}，默认 ${DEFAULT_CONTEXT}。`, { min: 0, max: CONTEXT_RADIUS, default: DEFAULT_CONTEXT }),
    release: FIELD('release', 'boolean', '仅传 snapshotId 和 release=true 释放快照，不清日志。'),
  }),
  'run.recover': Object.freeze({
    configId: FIELD('configId', 'string', '忘记 runId 时，按当前工作区的持久配置 ID 精确找回当前记录；与 id 二选一。'),
  }),
  'run.clear': Object.freeze({
    confirm: CONFIRM_FIELD,
    configId: FIELD('configId', 'string', '仅在配置已删除、清理失败且缺少 runId 时，重试清理当前工作区该配置的上次运行；不能同时传 id。'),
  }),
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
  'config.get': EMPTY_QUERY_FIELDS,
  'config.check': EMPTY_QUERY_FIELDS,
  'config.save': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
  'config.delete': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
  'config.duplicate': Object.freeze({ expectedRevision: EXPECTED_REVISION_FIELD }),
})

const RUN_ID_ACTIONS = new Set(['start', 'stop', 'restart', 'log', 'log.search', 'run.recover', 'run.inspect', 'wait', 'run.clear', 'run.abandon'])
const CONFIG_ID_ACTIONS = new Set(['config.get', 'config.check', 'config.delete', 'config.duplicate', 'config.plan', 'config.reinit'])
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
  if (tool === 'config') return ARG_ERROR.CONFIG_INVALID
  return action === 'log' || action === 'log.search' ? ARG_ERROR.LOG_INVALID_ARGUMENT : ARG_ERROR.RUN_INVALID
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
    if (number === null) return fail(`${field.name} 必须是整数`)
    if (field.min !== undefined && number < field.min) return fail(`${field.name} 不能小于 ${field.min}`)
    if (field.max !== undefined && number > field.max) return fail(`${field.name} 不能大于 ${field.max}`)
    return { value: number }
  }
  if (field.type === 'boolean') {
    if (value === 'true') return { value: true }
    if (value === 'false') return { value: false }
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
  if (!value.trim()) return fail(`${field.name} 不能为空`)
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
    if (!Object.hasOwn(fields, key)) return { error: unknownParameter(key) }
    values.set(key, value)
  }
  const order = action === 'log' ? Object.keys(LOG_MINIMUM) : values.keys()
  for (const key of order) {
    if (!values.has(key)) continue
    const parsed = parseQueryField(fields[key], values.get(key), code)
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
  const part = values.get('part') ?? (values.has('q') ? 'configs' : 'summary')
  const allowedByPart = {
    summary: [],
    configs: ['q', 'group', 'lang', 'limit', 'offset'],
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
  return { args: { ...args, ...presenceArgs(values, ['q', 'group', 'lang']) } }
}

function environmentsArgsOf(values, tool) {
  const section = values.get('section') ?? 'summary'
  const paged = section === 'remote' || section === 'targets'
  for (const key of values.keys()) {
    if (key === 'section') continue
    if (!paged || !['limit', 'offset'].includes(key)) {
      return { error: domainError(queryCode(tool, 'environments'), key, `section=${section} 不接受 query 字段: ${key}`) }
    }
  }
  const args = { section }
  if (paged) {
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

function argumentHint(tool, action, args, invalid) {
  const { parameter } = invalid
  if (action === 'log.search') return 'id 填原 runId，首次传 query="q=error"，续页直接用返回的 nextQuery。用 help 的 target=log.search 查示例。'
  if (action === 'log' && ['q', 'pattern'].includes(parameter)) return '按内容查找请改用 log.search，id 填 runId，query="q=error"。'
  if (action === 'run.recover') return '传 id=runId；忘记编号时改传 query="configId=<configId>"，两者不能并用。'
  if (action === 'run.clear') return '传 id=runId 和 query="confirm=true"。仅重试已删配置的历史清理时改传 query="configId=<configId>&confirm=true"，不能同时传 id。'
  if (action === 'help' && parameter === 'target') {
    const targets = new URLSearchParams(args.query?.trim()).getAll('target')
    if (targets.length > 1) return '每次只传一个 target。'
    const [target] = targets
    const other = tool === 'run' ? CONFIG_ACTIONS : RUN_ACTIONS
    if (other.has(target) && !queryFieldTable(tool, action).target.values.includes(target)) {
      return `该动作属于 ${tool === 'run' ? CONFIG_TOOL_NAME : TOOL_NAME}，请在那里调用 action=help，query="target=${target}"。`
    }
  }
  if (['id', 'configId', 'runId'].includes(parameter)) {
    if (action === 'config.save') return '先 scan 查已有配置；只运行无需保存，明确更新时传 data.configId，不传顶层 id。'
    if (action === 'start' || CONFIG_ID_ACTIONS.has(action)) return 'id 取自 scan（query="part=configs"）的 items[].configId。'
    if (RUN_ID_ACTIONS.has(action)) return 'id 取自 start 的 runId 或 list 的 runs[].runId。'
  }
  if (action === 'log' && ['beforeLine', 'afterByte', 'runSeq'].includes(parameter)) return LOG_CURSOR_RULE + '。'
  return `查看参数和示例：${JSON.stringify({ action: 'help', query: `target=${action}` })}`
}

function searchCall(runId, values) {
  const fail = (key, message) => ({ invalid: domainError(ARG_ERROR.LOG_INVALID_ARGUMENT, key, message) })
  if (values.has('q') === values.has('snapshotId')) return fail('q', 'q 和 snapshotId 必须且只能选一个')
  if (values.get('release') === false) return fail('release', '释放快照只接受 true')
  const allowed = values.has('q') ? ['q', 'caseSensitive', 'wholeWord', 'limit']
    : values.has('release') ? ['snapshotId', 'release']
      : values.has('matchIndex') ? ['snapshotId', 'matchIndex', 'context'] : ['snapshotId', 'offset', 'limit']
  for (const key of values.keys()) {
    if (!allowed.includes(key)) return fail(key, `${key} 不能用于当前搜索方式`)
  }
  if (values.get('q')?.includes('\n')) return fail('q', '搜索词不能跨行')
  if (values.get('q')?.length > MAX_SEARCH_UNITS) return fail('q', `搜索词最多 ${MAX_SEARCH_UNITS} 个 UTF-16 单元`)
  const call = { runId, ...Object.fromEntries(values) }
  if (allowed.includes('limit')) call.limit ??= AGENT_PAGE_DEFAULT
  return { call }
}

function nulField(input, path = 'data') {
  if (typeof input === 'string') return input.includes('\0') ? path : null
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      if (key.includes('\0')) return path
      const bad = nulField(value, Array.isArray(input) ? `${path}[${key}]` : `${path}.${key}`)
      if (bad) return bad
    }
  }
  return null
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
  const byConfig = action === 'run.recover' || action === 'run.clear'
  if (idActions.has(action) && !args.id?.trim() && (!byConfig || args.id !== undefined)) {
    return { invalid: domainError(queryCode(tool, action), 'id', '请提供非空 id') }
  }
  if ((action === 'exec' || action === 'config.save') && args.data === undefined) {
    return { invalid: domainError(queryCode(tool, action), DATA_PARAM, `缺少必填参数 data（${action} 的对象）`) }
  }

  const parsed = parseQuery(tool, action, args[QUERY_PARAM])
  if (parsed.error !== undefined) return { invalid: parsed.error }
  const values = parsed.values
  if (action === 'help') return { helpTarget: values.get('target') ?? 'all' }
  if (byConfig) {
    if ((args.id !== undefined) === values.has('configId')) {
      return { invalid: domainError('run/invalid', 'id', '需要且只接受一个目标：id 或 query 中的 configId') }
    }
    return { call: { ...(args.id !== undefined && { runId: args.id }), ...Object.fromEntries(values) } }
  }

  if (action === 'list') {
    return { call: { ...presenceArgs(values, ['state', 'configId', 'lang']), limit: values.get('limit') ?? AGENT_PAGE_DEFAULT, offset: values.get('offset') ?? OFFSET_FIELD.default } }
  }
  if (action === 'start' || (CONFIG_ID_ACTIONS.has(action) && action !== 'config.duplicate')) {
    return { call: { configId: args.id, ...Object.fromEntries(values) } }
  }
  if (args.data) {
    const field = nulField(args.data)
    if (field) return { invalid: domainError(queryCode(tool, action), field, '字段不能包含空字符') }
  }
  if (action === 'exec') return { call: { configuration: args.data } }
  if (action === 'wait' && (values.get('until') === 'log') !== values.has('q')) {
    return { invalid: domainError('run/invalid', 'q', '仅 until=log 时需要 q') }
  }
  if (action === 'log.search') return searchCall(args.id, values)
  if (RUN_ID_ACTIONS.has(action)) {
    const call = { runId: args.id, ...Object.fromEntries(values) }
    if (action === 'log') {
      const invalid = validateLogArgs(call)
      if (invalid) return { invalid: { ok: false, ...invalid } }
    }
    return { call }
  }
  if (action === 'scan') {
    const scan = scanArgsOf(values, tool)
    if (scan.error !== undefined) return { invalid: scan.error }
    return { call: scan.args }
  }
  if (action === 'sdks') {
    return { call: { ...presenceArgs(values, ['type', 'source', 'available']), limit: values.get('limit') ?? AGENT_PAGE_DEFAULT, offset: values.get('offset') ?? OFFSET_FIELD.default } }
  }
  if (action === 'environments') {
    const env = environmentsArgsOf(values, tool)
    if (env.error !== undefined) return { invalid: env.error }
    return { call: env.args }
  }
  if (action === 'config.save') {
    for (const key of ['build', 'beforeRun']) {
      if (Object.hasOwn(args.data, key)) return { invalid: domainError('config/invalid', `data.${key}`, `不支持 data.${key}，请用 data.hooks 设置启动前步骤`) }
    }
    if (Object.hasOwn(args.data, 'envVars')) {
      return { invalid: domainError('config/invalid', 'data.envVars', '不支持 data.envVars，请用 data.options.env 设置本配置的环境变量') }
    }
    const unknown = Object.keys(args.data).find(key => !SAVE_FIELDS.has(key))
    if (unknown !== undefined) return { invalid: domainError('config/invalid', `data.${unknown}`, '未知配置字段；目录与环境变量请用 data.options.cwd 和 data.options.env') }
    if (Object.hasOwn(args.data, 'options')) {
      const { options } = args.data
      if (!options || typeof options !== 'object' || Array.isArray(options)) return { invalid: domainError('config/invalid', 'data.options', 'options 必须是对象') }
      const key = Object.keys(options).find(key => key !== 'cwd' && key !== 'env')
      if (key !== undefined) return { invalid: domainError('config/invalid', `data.options.${key}`, 'options 只接受 cwd 和 env') }
    }
    return { call: { configuration: args.data, ...Object.fromEntries(values) } }
  }
  if (action === 'config.duplicate') {
    let label
    if (args[DATA_PARAM] !== undefined) {
      const data = args[DATA_PARAM]
      for (const key of Object.keys(data)) {
        if (key !== 'label') return { invalid: domainError('config/invalid', `data.${key}`, `data 不支持字段: ${key}`) }
      }
      if (Object.hasOwn(data, 'label')) {
        if (typeof data.label !== 'string' || !data.label.trim()) return { invalid: domainError('config/invalid', 'data.label', 'data.label 必须是非空字符串') }
        label = data.label
      }
    }
    return { call: { configId: args.id, ...(label !== undefined ? { label } : {}), ...Object.fromEntries(values) } }
  }
  return { invalid: internalError('action', `不认识的动作名: ${action}`) }
}

const LOG_CURSOR_RULE = 'afterByte 与 beforeLine 互斥，使用任一游标必须带当前运行的 runSeq'
const QUERY_FORMAT = 'URLSearchParams 查询串 key=value&key2=value2，不重复字段。'
const SEARCH_QUERY = 'scan 用 q=web+dev，多词同时匹配；未命中去掉筛选查 part=configs，nextOffset 作 offset 续页。'
const QUERY_DESCRIPTION_RUN = `${QUERY_FORMAT}${SEARCH_QUERY}list 用 configId=…；log 用 limitLines=50，${LOG_CURSOR_RULE}。log.search 用 q=error 搜内容，nextQuery 续页。stop 可用 force=true；清理或放弃须确认后传 confirm=true。`
const QUERY_DESCRIPTION_CONFIG = `${QUERY_FORMAT}${SEARCH_QUERY}保存、复制、删除可用 expectedRevision=版本号，取自 scan 的 revision。`

const EXEC_RULE = `exec 不保存配置、不产生持久运行记录；宿主重启清除 ${AI_ONCE_GROUP} 临时任务及日志文件。exec 成功返回临时 runId：log（id=runId）读日志，确需终止才用 stop，确认结束后 run.clear（id=runId，query=confirm=true）清理。`
const RESTART_RULE = 'restart 返回 previousRunId 和新 runId。用 list 等待切换，再用新编号无游标读 log。'
const SERVICE_RULE = '长期或常驻任务优先用 runner_run，不用 shell 工具的 run_in_background 后台运行参数代替。'
const REUSE_RULE = '优先复用已有配置：先 scan（part=configs）核对命令、参数、cwd、目标和 hooks。按 nextAction：log 跟进原 runId，失联用 run.recover，start 用 configId；不可用查 reason，勿另存。'
const CREATE_RULE = '确无匹配才用 runner_config 的 config.save（data: label、command、可选 args）→ start（id=config.configId）→ log（id=runId）。'
const RUN_TOOL_DESCRIPTION = [
  '运行看板｜启停服务、恢复状态、查日志、执行命令。仅限当前会话工作区。',
  REUSE_RULE,
  SERVICE_RULE + CREATE_RULE,
  RESTART_RULE,
  '本机一次性 exec 等待结束，检查 exitCode、timedOut。' + EXEC_RULE,
  'action=help 看示例；query="target=scan" 查单项。',
].join('\n')

const GROUP_FILTER_RULE = 'scan 精确筛选时用返回的 config.group。'
const DELETE_CLEANUP_RULE = '删除配置会清理已确认结束的记录和日志，不停止活动进程。ok:true 表示配置已删除；若有 cleanupFailures，复核原因和 runId，确认后用 runner_run 的 run.clear（id=runId，query=confirm=true）重试清理，勿重删配置。只返回 configId 时，修复存储后省略 id，传 query="configId=…&confirm=true" 仅清理上次运行。'

const CONFIG_TOOL_DESCRIPTION = [
  '运行看板｜查配置、SDK 和环境，管理当前会话工作区的配置。保存不启动。',
  REUSE_RULE + '运行操作交给 runner_run。',
  '明确修改才用 config.save 传 data.configId 和改动字段；确无匹配才新建（label、command，可选 args）。',
  '一次性用 runner_run。' + EXEC_RULE,
  CONFIG_GROUP_RULE + GROUP_FILTER_RULE,
  'config.delete：' + DELETE_CLEANUP_RULE,
  'action=help 看示例；query="target=config.save" 查字段。',
].join('\n')

function runParameterSpec() {
  return {
    action: {
      type: 'string',
      required: true,
      enum: [...RUN_TOOL_ACTIONS],
      description: '先 scan 查已有配置；list 查记录，run.recover 找回状态，run.inspect 查失败原因，wait 等待。',
    },
    id: { type: 'string', description: 'start 填 configId；其他运行操作填 runId。run.recover 可改传 query="configId=…"。run.clear 仅在已删配置没有运行号时可改传 query="configId=…&confirm=true"。' },
    [QUERY_PARAM]: { type: 'string', description: QUERY_DESCRIPTION_RUN },
    [DATA_PARAM]: {
      type: 'object',
      additionalProperties: true,
      description: '仅 exec 必填：{command,args?,options?:{cwd,env},timeoutMs?}。默认工作区根目录，cwd 不是沙箱；不保存配置、不产生持久运行记录。',
    },
  }
}

function configParameterSpec() {
  return {
    action: {
      type: 'string',
      required: true,
      enum: [...CONFIG_TOOL_ACTIONS],
      description: 'scan 查配置；suggestions 是项目建议，不是已有配置。config.get 查详情，config.check 离线预检。',
    },
    id: { type: 'string', description: '仅 config.get/config.check/config.delete/config.duplicate/config.plan/config.reinit 填 configId。' },
    [QUERY_PARAM]: { type: 'string', description: QUERY_DESCRIPTION_CONFIG },
    [DATA_PARAM]: {
      type: 'object',
      additionalProperties: true,
      description: `config.save 必填：更新传 {configId,改动字段}。${UPDATE_GROUP_RULE}新建用 {label,command,args?,options?} 或 {label,sdkProfileId,sdkValues}。config.duplicate 可选 {label}。`,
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

const FIND_CONFIG = { action: 'scan', query: 'part=configs' }
const SEARCH_CONFIG = { action: 'scan', query: 'q=web+dev' }
const FIND_RUN = { action: 'list', query: 'configId=<configId>' }
const EXEC_ONCE = { action: 'exec', data: { command: 'node', args: ['--version'] } }
const SAVE_SERVICE = { action: 'config.save', data: { label: 'web-dev', command: 'node', args: ['server.js'] } }
const START = { action: 'start', id: '<configId>' }
const RECOVER = { action: 'run.recover', id: '<runId>' }
const RECOVER_BY_CONFIG = { action: 'run.recover', query: 'configId=<configId>' }
const STOP = { action: 'stop', id: '<runId>' }
const DUPLICATE = { action: 'config.duplicate', id: '<configId>', data: { label: 'copy' }, query: 'expectedRevision=2' }
const LOG = { action: 'log', id: '<runId>', query: 'limitLines=100' }
const SEARCH_LOG = { action: 'log.search', id: '<runId>', query: 'q=error' }
const REMOTE = { action: 'environments', query: 'section=remote&limit=20' }
const SAVE_SYNC = { action: 'config.save', data: {
  label: '同步 API', sdkProfileId: 'rsync',
  sdkValues: { source: './api/', destination: 'user@build-box:/srv/api/', exclude: ['*.log'] },
} }
const SAVE_SSH = { action: 'config.save', data: {
  label: '运行 API', command: './server', targetId: '<sshTargetId>', options: { cwd: '/srv/api' },
  hooks: [{ kind: 'reference', configId: '<syncConfigId>' }, { kind: 'script', command: 'go build -o server .' }],
} }

const SCAN_DOC = {
  errors: ['workspace/unavailable', 'store/corrupted', 'internal'],
  description: `${REUSE_RULE} 查 items[].configId、runnable、reason 和当前记录。exec 行的临时 runId 不能 start 或 restart。${SEARCH_QUERY}概览和配置页均返回 revision。part=suggestions 按 lang 查项目建议，不是已保存配置。`,
  examples: [
    SEARCH_CONFIG,
    FIND_CONFIG,
    { action: 'scan', query: 'part=summary' },
    { action: 'scan', query: `part=configs&group=${AI_ONCE_GROUP}` },
    { action: 'scan', query: 'part=configs&lang=go&limit=20' },
    { action: 'scan', query: 'part=suggestions&lang=go&limit=20' },
  ],
}

const SDK_DOC = {
  errors: ['store/corrupted'],
  description: '按类型、来源或可用性筛选 SDK。把选中项的 items[].id 填入 config.save 的 data.sdkId。',
  examples: [{ action: 'sdks', query: 'type=node&available=true&limit=20' }],
}
const ENV_DOC = {
  errors: ['store/corrupted'],
  description: '默认只查概览，不连接远端。section=targets 离线列已保存目标，核对 items[].name、targetId 和类型，available 仅表示配置有效。section=wsl/docker 分别查看本机环境；section=remote 会探测 SSH 和远程 Docker，核对 items[].targetLabel、targetId 和 available。',
  examples: [{ action: 'environments', query: 'section=summary' }, REMOTE, { action: 'environments', query: 'section=targets' }],
}
const helpDoc = target => ({
  description: TARGET_DESCRIPTION,
  examples: [{ action: 'help' }, { action: 'help', query: `target=${target}` }, { action: 'help', query: 'target=all' }],
})
const ACTION_DOCS = Object.freeze({
  run: {
    help: helpDoc('scan'),
    'run.inspect': {
      id: { required: true, description: '运行编号。' },
      description: '按原编号只读查询状态、失败阶段、原因、退出码、就绪和建议动作，不重新探测或执行。上次运行用 previous.runId 查详情或传给 log、log.search；原运行编号不重定向。',
      errors: ['run/not-found', 'workspace/unavailable'],
      examples: [{ action: 'run.inspect', id: '<runId>' }],
    },
    wait: {
      id: { required: true, description: '原 runId；重启时传返回的新 runId。' },
      description: '默认等主命令运行，检查 matched、timedOut、reason。until=ready 要求已配置就绪条件；until=log 检查本轮主命令末尾窗口和后续输出，不代表健康。重启可直接等待新号；等待超时不停止任务，不支持归档编号。',
      errors: ['run/invalid', 'run/not-found', 'workspace/unavailable'],
      examples: [{ action: 'wait', id: '<runId>', query: 'until=ready&timeoutMs=30000' }, { action: 'wait', id: '<runId>', query: 'until=log&q=listening' }],
    },
    list: {
      errors: ['workspace/unavailable', 'store/corrupted'],
      description: '列出当前工作区的运行记录和终止未确认的 exec 临时任务。按 runs[].configId 和 state 找 runId；上次运行在 previous 中，用 previous.runId 查看日志或单独清理。用 nextOffset 续页。查全部临时任务用 scan（part=configs）。',
      examples: [FIND_RUN, { action: 'list', query: 'state=stop-unconfirmed-live' }, { action: 'list', query: 'state=running&limit=20' }],
    },
    start: {
      errors: ['config/not-found', 'config/corrupted', 'target/unavailable', 'run/conflict'],
      id: { required: true, description: '要启动的配置 id（非空字符串）。' },
      description: `先 scan 核对，匹配且 nextAction=start 才启动。run-active 跟进原 runId，状态未确认先 run.recover；确无匹配才用 runner_config 的 config.save。受理不代表就绪：取 runId 查 log，用 list 核实状态。${SERVICE_RULE}`,
      examples: [START],
    },
    exec: {
      data: {
        required: true,
        description: '一次性命令对象（必填）：command 必填非空字符串；args 可选字符串数组；options 可选 { cwd, env }；timeoutMs 可选正整数。',
        fields: [
          { name: 'command', type: 'string', required: true, description: '必填，非空命令行或可执行文件；可直接写 shell 语法。' },
          { name: 'args', type: 'string-array', required: false, description: '可选，命令参数字符串数组。' },
          { name: 'options', type: 'object', required: false, description: '可选：{ cwd?: 工作目录（默认工作区根，支持工作区变量；相对路径以工作区为基准，不构成文件系统沙箱）, env?: { 名称: 字符串值 } }。' },
          { name: 'timeoutMs', type: 'positive-integer', required: false, description: '可选，超时毫秒数；省略使用默认超时；超时后请求宿主终止托管进程范围并等待确认，确认成功返回 timedOut=true，确认失败返回 internal。' },
        ],
      },
      description: `本机执行并等待结束，仅用于一次性命令。ok:true 不保证命令成功，检查 exitCode、timedOut、stdout、stderr；输出截断后用 log。超时终止未确认返回 internal（stop-unconfirmed 或 exit-unconfirmed）。${EXEC_RULE}${SERVICE_RULE}`,
      examples: [
        EXEC_ONCE,
        { action: 'exec', data: { command: 'npm', args: ['test'] } },
        { action: 'exec', data: { command: 'node', args: ['-e', 'console.log(process.cwd())'], options: { cwd: 'packages/app', env: { NODE_ENV: 'test' } }, timeoutMs: 120000 } },
      ],
      errors: ['run/invalid', 'workspace/unavailable', 'internal'],
    },
    stop: {
      errors: ['run/not-found', 'workspace/unavailable', 'store/corrupted'],
      id: { required: true, description: '运行记录 id 或 exec 返回的临时 runId（非空字符串）。' },
      description: '停止当前工作区的运行或重试终止未确认的 exec 临时任务；force=true 时强制停止。',
      examples: [STOP, { ...STOP, query: 'force=true' }],
    },
    restart: {
      errors: ['config/not-found', 'config/corrupted', 'run/not-found', 'run/not-restartable', 'target/unavailable', 'run/conflict'],
      id: { required: true, description: '要重启的运行记录 id（非空字符串）。' },
      description: RESTART_RULE,
      examples: [{ action: 'restart', id: '<runId>' }],
    },
    log: {
      errors: ['run/not-found', 'log/invalid-cursor', 'log/invalid-argument', 'log/unreadable', 'log/deleted', 'store/corrupted'],
      id: { required: true, description: '运行记录 id 或 exec 返回的临时 runId（非空字符串）。' },
      description: `首次读取不带游标。续读时在 query 中用 nextByte 作为 afterByte，向上翻页用 firstLine 作为 beforeLine；${LOG_CURSOR_RULE}。遇到 log/invalid-cursor 时重新无游标读取。按内容查用 log.search。`,
      examples: [
        LOG,
        { action: 'log', id: '<runId>', query: 'afterByte=1024&runSeq=2' },
        { action: 'log', id: '<runId>', query: 'beforeLine=101&runSeq=2' },
      ],
    },
    'log.search': {
      errors: ['run/not-found', 'workspace/unavailable', 'log/invalid-argument', 'log/invalid-cursor', 'log/search-rejected', 'log/unreadable', 'log/deleted', 'store/corrupted'],
      id: { required: true, description: '原 runId（含 exec 临时编号）；续查必须在同一会话沿用此编号。' },
      description: `搜索日志保留窗口（从 windowStart 行起），不只查尾页。排队时可能命中上一轮输出，不代表本轮已就绪。忽略颜色，按出现次数计。items 给绝对行 line、列 column（去色后按码点）、命中序号 index，均从 1 起；byte 是行首字节。totalMatches=null 表示超过 ${TRUNCATED_AT} 处。把非空 nextQuery 原样传给 query 续页，或用 snapshotId 和 matchIndex 看上下文。长行截短时看 match.summary。追加不进入旧快照；要看新输出或快照失效时用 q 重搜，同会话同一运行的新搜索替换旧快照。`,
      examples: [SEARCH_LOG, { ...SEARCH_LOG, query: 'q=build+failed&caseSensitive=true&limit=5' },
        { ...SEARCH_LOG, query: 'snapshotId=<snapshotId>&offset=5&limit=5' },
        { ...SEARCH_LOG, query: 'snapshotId=<snapshotId>&matchIndex=1&context=3' },
        { ...SEARCH_LOG, query: 'snapshotId=<snapshotId>&release=true' }],
    },
    'run.recover': {
      errors: ['run/invalid', 'run/not-found', 'workspace/unavailable', 'store/corrupted', 'internal'],
      id: { required: false, description: '原 runId（含临时任务）；与 query 中的 configId 二选一。' },
      description: '找回原记录并重试失败的观察。不启动、不发停止信号、不放弃确认。看 outcome：tracked 仍受跟踪但不保证就绪，settled 已有终态，unconfirmed 仍缺证据（含已放弃管理），先在目标上核实，勿重跑。按返回的 runId 无游标读 log；排队时日志可能属于上一轮。旧编号不跳转，找不到记录不代表进程已退出。临时任务重启后无法找回。',
      examples: [RECOVER, RECOVER_BY_CONFIG],
    },
    'run.clear': {
      errors: ['run/not-found', 'run/clear-rejected'],
      id: { required: false, description: '运行记录或临时任务的 runId。仅重试已删配置的历史清理时可改传 query 中的 configId。' },
      description: '仅在运行结束后且 query=confirm=true 时清理。删除当前持久记录会同时删除上次运行及两份日志；只清上次使用 previous.runId。exec 只删除对应的临时任务和日志文件。配置已删且回执没有运行号时按 configId 重试，只清该配置的归档。',
      examples: [{ action: 'run.clear', id: '<runId>', query: 'confirm=true' }, { action: 'run.clear', query: 'configId=<configId>&confirm=true' }],
    },
    'run.abandon': {
      errors: ['run/not-found', 'run/abandon-rejected'],
      id: { required: true, description: '要放弃的运行记录 id（非空字符串）。' },
      description: '先 run.recover 核实。仅在 stop-unconfirmed-live 且确认放弃管理后传 confirm=true。此操作不是停止，进程可能仍在运行。',
      examples: [{ action: 'run.abandon', id: '<runId>', query: 'confirm=true' }],
    },
    scan: SCAN_DOC,
    sdks: SDK_DOC,
    environments: ENV_DOC,
  },
  config: {
    help: helpDoc('config.save'),
    'config.get': {
      id: { required: true, description: '当前工作区的持久配置 ID。' },
      description: '读取配置及 revision，options.envKeys 只给变量名而非值；不要以返回对象整项回写。',
      errors: ['config/not-found', 'config/corrupted', 'workspace/unavailable'],
      examples: [{ action: 'config.get', id: '<configId>' }],
    },
    'config.check': {
      id: { required: true, description: '准备启动的配置 ID。' },
      description: '离线核对目录、SDK、目标、引用及已确认的运行方案。不执行任务、不上传、不连接远端。成功不保证目标在线或服务就绪。',
      errors: ['config/not-found', 'config/invalid', 'config/corrupted', 'target/unavailable'],
      examples: [{ action: 'config.check', id: '<configId>' }],
    },
    scan: SCAN_DOC,
    sdks: SDK_DOC,
    environments: ENV_DOC,
    'config.plan': {
      id: { required: true, description: '当前工作区的运行配置 id。' },
      description: '只读查看已确认的计划、文件范围和初始化策略。未配置返回 plan:null；plan.stale=true 时需用户重新预览确认。',
      errors: ['config/not-found', 'config/invalid', 'target/unavailable'],
      examples: [{ action: 'config.plan', id: '<configId>' }],
    },
    'config.reinit': {
      id: { required: true, description: '当前工作区的运行配置 id。' },
      description: '先用 config.plan 确认已启用初始化且方案未过期。仅标记下次启动或重启时重新初始化，不立即执行，不接受命令或文件授权。',
      errors: ['config/not-found', 'config/invalid', 'target/unavailable'],
      examples: [{ action: 'config.reinit', id: '<configId>' }],
    },
    'config.save': {
      errors: ['config/invalid', 'config/conflict', 'config/corrupted'],
      data: {
        required: true,
        description: '配置对象必填。以下必填标记针对新建通用配置；模板可由 sdkProfileId 和 sdkValues 生成命令。更新传原 configId 和改动字段。',
        fields: [
          { name: 'configId', type: 'string', required: false, description: '新建时省略由看板生成；更新填原配置 ID。指定不存在的 ID 会新建。' },
          { name: 'label', type: 'string', required: true, description: '必填，非空，看板显示名称；重名会被拒绝。' },
          { name: 'command', type: 'string', required: true, description: '通用命令必填。已有项目工具配置可单改 command，工具须属于当前语言。其他模板由 sdkProfileId 与 sdkValues 生成命令和参数。' },
          { name: 'args', type: 'string-array', required: false, description: '通用命令或已有项目工具配置可单改 args。显式传入 sdkValues 时以其为准；其他模板请改 sdkValues。' },
          { name: 'options', type: 'object', required: false, description: '可选：{ cwd?: 工作目录, env?: { 名称: 字符串值 } }。省略 env 保留原值；提供 env 将替换整个集合，工具只返回变量名。' },
          { name: 'targetId', type: 'string', required: false, description: '新建时默认本机。绑定 sdkId 后由实例决定环境，单改 targetId 不生效。离线目录用 environments 的 section=targets，远端探测用 section=remote。' },
          { name: 'readiness', type: 'object', required: false, description: '就绪条件：{kind:"log",text}、{kind:"tcp",port} 或 {kind:"http",url}；可带 timeoutMs。网络探测仅限宿主回环，无凭据、查询或跳转。null 关闭。' },
          { name: 'group', type: 'string', required: false, description: `可选，看板分组。新建省略时${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}${GROUP_FILTER_RULE}` },
          { name: 'hidden', type: 'boolean', required: false, description: '可选，是否在看板隐藏。' },
          { name: 'order', type: 'integer', required: false, description: '可选，排序值。' },
          { name: 'sdkId', type: 'string', required: false, description: '可选，绑定的 SDK id。' },
          { name: 'sdkProfileId', type: 'string', required: false, description: '可选，SDK profile id。' },
          { name: 'sdkValues', type: 'object', required: false, description: '可选，仅使用当前 SDK 模板声明的字段及类型。先用 config.get 核对；项目工具方式需一起传 projectTool（工具名）和 projectArgs（字符串数组）。' },
          { name: 'hooks', type: 'array', required: false, description: '按顺序执行，失败中止；传 [] 清空。引用 {kind:"reference",configId} 使用被引用配置的环境。脚本 {kind:"script",command} 或 {kind:"script",file,interpreter,interpreterArgs?,args?}。构建最多一次：自定义 {kind:"build",command,args?,cwd?,timeoutMs?}（超时为正整数毫秒），或使用支持编译的 SDK 模板 {kind:"build"}。' },
        ],
      },
      description: `只运行已有配置不调用 config.save。先 scan 查重，明确修改才传 data.configId 与改动字段。用同页 revision 填 query 的 expectedRevision，冲突后重新核对；确无匹配才新建。新建省略 group 时${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}${GROUP_FILTER_RULE}保存不启动。需运行时交给 runner_run 的 start（id=config.configId），再用 log（id=runId）。`,
      examples: [
        SAVE_SERVICE,
        { action: 'config.save', data: { label: '前端开发', command: 'npm', args: ['run', 'dev'], options: { cwd: 'packages/app' } } },
        { action: 'config.save', data: { label: '构建后运行', command: 'node', args: ['dist/main.js'], hooks: [{ kind: 'build', command: 'npm', args: ['run', 'build'], timeoutMs: 120000 }] } },
        { action: 'config.save', data: { label: 'Go 服务', sdkProfileId: 'go', sdkValues: { source: '.', output: 'server' }, hooks: [{ kind: 'build' }] } },
        { action: 'config.save', data: { configId: '<configId>', args: ['app.js'] }, query: 'expectedRevision=3' },
        SAVE_SYNC, SAVE_SSH,
      ],
    },
    'config.delete': {
      errors: ['config/not-found', 'config/conflict', 'config/corrupted'],
      id: { required: true, description: '要删除的配置 id（非空字符串）。' },
      description: `${DELETE_CLEANUP_RULE}expectedRevision 放 query，不接受 data。`,
      examples: [{ action: 'config.delete', id: '<configId>', query: 'expectedRevision=1' }],
    },
    'config.duplicate': {
      errors: ['config/not-found', 'config/invalid', 'config/conflict', 'config/corrupted'],
      id: { required: true, description: '要复制的配置 id（非空字符串）。' },
      data: {
        required: false,
        description: '可选负载对象，只允许 label 字段（新名称）；其他字段会被拒绝。',
        fields: [{ name: 'label', type: 'string', required: false, description: '可选，复制后的新名称。' }],
      },
      description: `复制配置；新名称放 data.label，expectedRevision 放 query。副本${DEFAULT_GROUP_RULE}${GROUP_FILTER_RULE}`,
      examples: [DUPLICATE],
    },
  },
})

// 每步的工具名和调用参数分开，示例与单动作参考共用同一份参数。
const SAVE_FIELDS = new Set(ACTION_DOCS.config['config.save'].data.fields.map(field => field.name))
const runStep = args => ({ tool: TOOL_NAME, args })
const configStep = args => ({ tool: CONFIG_TOOL_NAME, args })
const NEW_SERVICE = {
  title: '仅在去掉筛选并查完所有页仍无匹配时新建（例：已有 server.js）。用保存返回的 config.configId 启动。',
  steps: [configStep(SAVE_SERVICE), runStep(START), runStep(LOG)],
}
const reuseModes = step => [
  { title: '先查已有配置（例：web 和 dev）。核对命令、参数、cwd、目标和 hooks。若 nextOffset 非空，保留筛选用 offset 续查。无匹配去掉筛选改用 part=configs。', steps: [step(SEARCH_CONFIG)] },
  { title: '匹配后按 nextAction 选一个分支。log：run-active 跟进原 runId，不重复启动；临时命令也可读日志。', steps: [runStep(LOG)] },
  { title: 'run.recover：状态失联时按原 runId 恢复；若编号也丢失，改用 query="configId=<configId>"。unconfirmed 时核实目标，不重跑。', steps: [runStep(RECOVER)] },
  { title: 'start：用匹配项的 configId 直接启动，无需保存。用返回的 runId 查日志；nextAction=null 时先处理 reason。', steps: [runStep(START), runStep(LOG)] },
]
const MODES = {
  run: [
    ...reuseModes(runStep),
    { title: '按内容查原任务日志，非空 nextQuery 直接作 query 续页。看命中附近用 help 的 target=log.search。', steps: [runStep(SEARCH_LOG)] },
    { title: '按配置查当前记录，不限定 running，避免漏掉排队、停止中和失联的任务。', steps: [runStep(FIND_RUN)] },
    { title: '本机一次性执行：等待结束，检查 exitCode、timedOut 和输出。', steps: [runStep(EXEC_ONCE)] },
    NEW_SERVICE,
  ],
  config: [
    ...reuseModes(configStep),
    NEW_SERVICE,
    { title: '仅明确要独立副本时复制：用已有 configId 和当前 revision（例为 2），冲突后重新核对。',
      steps: [configStep(FIND_CONFIG), configStep(DUPLICATE)] },
    { detailed: true, title: '仅在两项均不存在时新建同步与 SSH 配置。核对目标和目录，把首次保存的 config.configId 填入引用，用第二次返回的 ID 启动。',
      steps: [configStep(REMOTE), configStep(SAVE_SYNC), configStep(SAVE_SSH), runStep(START), runStep(LOG)] },
  ],
}
const SYNC_NOTE = '同步示例：两端须有 rsync，本机系统 SSH 需非交互登录（不用看板密码）。<sshTargetId> 取自已核对的 SSH 目标 items[].targetId；<syncConfigId> 取自同步配置返回的 config.configId。替换示例地址，先建好 /srv/api。核对上传范围，不套用 Git 忽略规则；覆盖同名文件，不清理旧文件。'

function renderHelp(help, detailed) {
  const lines = [help.tool + ' · 当前会话工作区。每行工具名后是完整参数；将 <…> 和示例值换成实际值。']
  if (help.modes) {
    lines.push('使用模式（按需选择，不要全部执行）')
    for (const mode of help.modes) {
      if (mode.detailed && !detailed) continue
      lines.push('', mode.title, ...mode.steps.map(step => `${step.tool} ${JSON.stringify(step.args)}`))
    }
    lines.push('', `动作：${help.actions.map(row => row.action).join(' / ')}`)
    lines.push(`单项帮助：${help.tool} {"action":"help","query":"target=scan"}；完整手册用 query="target=all"。`)
  }
  if (detailed) {
    for (const { action, description, parameters, examples, errors } of help.actions) {
      lines.push('', `${action} — ${description}`)
      if (parameters.id) lines.push(`id（${parameters.id.required ? '必填' : '可选'}）：${parameters.id.description}`)
      if (parameters.query.fields.length) lines.push(parameters.query.required ? `query（必填）：${parameters.query.description}` : `query：${QUERY_FORMAT}`)
      if (parameters.data) lines.push(`data：${parameters.data.description}`)
      for (const name of ['query', 'data']) {
        for (const field of parameters[name]?.fields ?? []) {
          const options = field.allowed ? `，可选 ${field.allowed.join('/')}` : ''
          lines.push(`  ${name}.${field.name}（${field.type}${field.required ? '，必填' : ''}${options}）：${field.description}`)
        }
      }
      for (const example of examples) lines.push(`${help.tool} ${JSON.stringify(example)}`)
      if (errors.length) lines.push(`常见错误：${errors.join('、')}`)
    }
  }
  return detailed ? [...lines, '', ...help.notes].join('\n') : lines.join('\n')
}

function helpResult(tool, target) {
  const toolName = tool === 'config' ? CONFIG_TOOL_NAME : TOOL_NAME
  const actions = tool === 'config' ? CONFIG_TOOL_ACTIONS : RUN_TOOL_ACTIONS
  const fieldsTable = tool === 'config' ? CONFIG_QUERY_FIELDS : RUN_QUERY_FIELDS
  const docs = ACTION_DOCS[tool]
  const chosen = target === 'all' ? actions : [target]
  const notes = []
  if (target === 'all') {
    if (tool === 'run') notes.push(SERVICE_RULE + '一次性命令用 exec。')
    notes.push(CREATE_RULE, CONFIG_GROUP_RULE + GROUP_FILTER_RULE, EXEC_RULE)
  } else if (['exec', 'start', 'config.save'].includes(target)) {
    notes.push(REUSE_RULE, CREATE_RULE)
  }
  if (tool === 'config' && chosen.includes('config.save')) notes.push(SYNC_NOTE)
  return {
    ok: true,
    tool: toolName,
    target,
    ...(target === 'all' ? { modes: structuredClone(MODES[tool]) } : {}),
    actions: chosen.map((action) => {
      const doc = docs[action]
      const queryFields = queryFieldDocs(fieldsTable[action] ?? EMPTY_QUERY_FIELDS)
      const parameters = {
        action: { type: 'string', required: true, description: `取值: ${action}` },
        id: doc?.id === undefined ? null : { type: 'string', required: doc.id.required === true, description: doc.id.description },
        query: { type: 'string', required: action === 'log.search', fields: queryFields,
          description: action === 'log.search' ? `${QUERY_FORMAT}首次用 q，续查用 snapshotId，二选一。`
            : 'URL 查询串（key=value&key2=value2）；只允许 fields 列出的字段，未知字段与重复字段会被拒绝。' },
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
        examples: structuredClone(doc.examples),
        errors: [...(doc.errors ?? [])],
      }
    }),
    notes,
  }
}

function createActionTool(tool, call) {
  const run = tool === 'run'
  return defineTool({
    name: run ? TOOL_NAME : CONFIG_TOOL_NAME,
    deferLoading: true,
    description: run ? RUN_TOOL_DESCRIPTION : CONFIG_TOOL_DESCRIPTION,
    parameters: run ? runParameterSpec() : configParameterSpec(),
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: async (args, exec) => {
      const action = args?.action
      const normalized = normalizeActionCall(tool, action, args)
      if (normalized.helpTarget !== undefined) return helpResult(tool, normalized.helpTarget)
      const { invalid } = normalized
      if (invalid) return { ...invalid, message: `${invalid.message}。${argumentHint(tool, action, args, invalid)}` }
      const result = await call(action, normalized.call, exec)
      return action === 'log' ? projectAgentLog(result) : result
    },
  })
}

/**
 * 注入面使用的两个 action 模式工具定义(运行程序 / 配置),严格返回 2 个。
 */
export function createActionTools({ call }) {
  return [createActionTool('run', call), createActionTool('config', call)]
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
