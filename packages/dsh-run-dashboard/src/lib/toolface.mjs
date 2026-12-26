// Agent 工具面:单个 tool,按 action 分发。第 12 节动作表的唯一出处。
//
// 设计:工具定义与执行业务逻辑分开。这里只做
//   1. 参数校验(第 0 步:动作名与参数名识别、缺失、类型不对、空串、下限与组合错误)
//   2. 动作分发
//   3. 结果整形(成功结果与业务错误的字段都按第 12 节给)
// 业务逻辑全在 service 里。
//
// 参数表有三处读者,必须同源,不允许各写一份:
//   本文件的 SPEC(校验与 helpPayload)、tool.mjs 的 PARAMETERS(宿主下发的参数 schema)、
//   测试里对第 12 节表格的逐字对表。所以 SPEC、ACTIONS、参数类型都从这里导出。

import { AI_GROUP, AI_ONCE_GROUP } from './agent-tasks.mjs'
import { badgeOf, hasFailureMark, isTerminal } from './state.mjs'

export const DEFAULT_GROUP_RULE = `默认归 ${AI_GROUP}：忽略大小写查找同名分组，存在则复用其实际拼写，否则补建。`
export const UPDATE_GROUP_RULE = '更新时只有省略 group 才保留原分组。'
export const CONFIG_GROUP_RULE = `新建省略 group 时及 config.duplicate 的副本${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}`
export const EXEC_TASK_RULE = `exec 不保存配置、不产生持久运行记录。当前宿主仅生成 ${AI_ONCE_GROUP} 分组的只读临时任务和日志文件；宿主重启时自动移除临时任务和日志文件。`
export const EXEC_SINGLE_RULE = `${EXEC_TASK_RULE}exec 成功返回临时 runId，仅用于 log 读日志，或在命令结束后用 run.clear（布尔 confirm=true）删除临时任务和日志文件。`
export const REJECTION_RULE = '参数或工作区校验未通过时，不创建新 runId、不改变徽章、不创建日志文件。'

// 动作名封闭清单(第 12 节动作表,书写顺序即表格顺序)。
// 表外动作一律不提供:接口面比表格宽,调用方就会依赖规格里没有的东西
export const ACTIONS = Object.freeze([
  'help',
  'list',
  'start',
  'exec',
  'stop',
  'restart',
  'log',
  'scan',
  'sdks',
  'environments',
  'config.save',
  'config.delete',
  'config.duplicate',
  'run.clear',
  'run.abandon',
])

// 动作类别:表格「类别」一列。工作区动作只看当前会话工作区,全局动作只凭 runId 寻址
const ACTION_CATEGORY = Object.freeze({
  help: 'global',
  list: 'global',
  start: 'workspace',
  exec: 'workspace',
  stop: 'global',
  restart: 'workspace',
  log: 'global',
  scan: 'workspace',
  sdks: 'global',
  environments: 'global',
  'config.save': 'workspace',
  'config.delete': 'workspace',
  'config.duplicate': 'workspace',
  'run.clear': 'global',
  'run.abandon': 'global',
})

export const isGlobalAction = (action) => ACTION_CATEGORY[action] === 'global'
export const isKnownAction = (action) => ACTION_CATEGORY[action] !== undefined

// 第 0 步的 `parameter` 只写字段名本身:§12 L777 要求「带 `parameter` 指明是哪个字段」,
// 不写 `parameters[0]` 这类下标路径。

// 参数校验失败的错误码。域划分见 §12 L776、L777:
//   不认识的动作名或参数名 → internal
//   运行与工作区类动作 → run/invalid(含仅属 global 的 start/list/restart/stop/run.clear/run.abandon)
//   配置类动作 → config/invalid
//   日志读取类动作 → log/invalid-argument
export const ARG_ERROR = Object.freeze({
  INTERNAL: 'internal',
  RUN_INVALID: 'run/invalid',
  CONFIG_INVALID: 'config/invalid',
  LOG_INVALID_ARGUMENT: 'log/invalid-argument',
})

// 参数值类型。tool.mjs 下发给宿主的 schema 不带它(宿主会抢先拒绝并抛 INVALID_ARGS),
// 实际类型判定以这里为准:§12 给类型错误规定的错误码只能在 execute 里报出来。
//   string  → 非空字符串
//   integer → 无小数部分的 JSON 数值,可带下限
//   boolean → 布尔
//   object  → 非数组的对象
export const PARAM_TYPES = Object.freeze({ string: 'string', integer: 'integer', boolean: 'boolean', object: 'object' })

// 每个动作的参数规格。必填与可选取自第 12 节表格的「参数」一列,书写顺序即报错顺序。
// runtime 是「表格里列了这个参数,但值由业务层判」的那些:
// run.clear / run.abandon 的 confirm —— §12 L778 明写它「只认布尔 true」,没传、
// 传了别的类型或别的值一律是业务校验里的 clear-rejected / abandon-rejected(confirm-required),
// 不算参数类型错误;它先过第 0 步的只有「参数名识别」(不认识的参数名照样 internal)。
export const SPEC = Object.freeze({
  help: { required: [], optional: [], runtime: [] },
  list: { required: [], optional: [], runtime: [] },
  start: { required: [{ name: 'configId', type: 'string' }], optional: [], runtime: [] },
  exec: { required: [{ name: 'configuration', type: 'object' }], optional: [], runtime: [] },
  stop: {
    required: [{ name: 'runId', type: 'string' }],
    optional: [{ name: 'force', type: 'boolean' }],
    runtime: [],
  },
  restart: { required: [{ name: 'runId', type: 'string' }], optional: [], runtime: [] },
  log: {
    required: [{ name: 'runId', type: 'string' }],
    // 第 12 节:三组互斥游标(打开 / 向上翻页 / 向后跟随)。
    // limitLines 不设上限:任意合法整数都收,向后跟随时由 service 钳到 3200
    optional: [
      { name: 'afterByte', type: 'integer', min: 0 },
      { name: 'beforeLine', type: 'integer', min: 1 },
      { name: 'limitLines', type: 'integer', min: 1 },
      { name: 'runSeq', type: 'integer', min: 1 },
    ],
    runtime: [],
    // §12 L793:四个数值参数同时不合法时按这个先后只报第一个。
    // 顺序与书写顺序不同(书写顺序是表格里参数的顺序),所以单独声明
    reportOrder: ['limitLines', 'runSeq', 'beforeLine', 'afterByte'],
    // runId 的类型错误排在四个数值参数之后(L793「runId 类型不对最后报」);
    // 整个缺失仍排在最前,那是 required 的职责,不走这里
    requiredReportAfterOptional: ['runId'],
  },
  scan: { required: [], optional: [], runtime: [] },
  sdks: { required: [], optional: [], runtime: [] },
  environments: { required: [], optional: [], runtime: [] },
  'config.save': {
    required: [{ name: 'configuration', type: 'object' }],
    optional: [{ name: 'expectedRevision', type: 'integer', min: 0 }],
    runtime: [],
  },
  'config.delete': {
    required: [{ name: 'configId', type: 'string' }],
    optional: [{ name: 'expectedRevision', type: 'integer', min: 0 }],
    runtime: [],
  },
  'config.duplicate': {
    required: [{ name: 'configId', type: 'string' }],
    optional: [
      { name: 'label', type: 'string' },
      { name: 'expectedRevision', type: 'integer', min: 0 },
    ],
    runtime: [],
  },
  'run.clear': {
    // 第 0 步只认 runId;confirm 的取值归业务层(见上面的 runtime 说明)
    required: [{ name: 'runId', type: 'string' }],
    optional: [],
    runtime: [{ name: 'confirm', type: 'boolean' }],
  },
  'run.abandon': {
    required: [{ name: 'runId', type: 'string' }],
    optional: [],
    runtime: [{ name: 'confirm', type: 'boolean' }],
  },
})

// 参数校验失败的错误码:按动作所属的域给。见 ARG_ERROR 的注释
export function argErrorCodeOf(action) {
  if (action === 'log') return ARG_ERROR.LOG_INVALID_ARGUMENT
  if (action.startsWith('config.')) return ARG_ERROR.CONFIG_INVALID
  return ARG_ERROR.RUN_INVALID
}

// 第 12 节表格里每个动作的那几列,help 的内容必须与它们逐项一致(§12 L759)。
// errorCodes 按表格「业务错误」一列书写顺序;通用约定那几条(store/corrupted、
// workspace/unavailable、internal)不逐行列出,由 notes 讲一次
export const TABLE = Object.freeze({
  help: { category: 'global', required: [], optional: [], success: '动作名、参数和示例说明', errors: [] },
  list: { category: 'global', required: [], optional: [], success: '全部运行记录的摘要', errors: ['store/corrupted'] },
  start: {
    category: 'workspace',
    required: ['configId'],
    optional: [],
    success: 'runId、configId、state、queued、queuePosition、runSeq、cleared',
    errors: ['config/not-found', 'config/corrupted', 'target/unavailable', 'run/conflict'],
  },
  exec: {
    category: 'workspace',
    required: ['configuration'],
    optional: [],
    success: 'runId、command、args、exitCode、signal、timedOut、elapsedMs、stdout、stderr、stdoutBytes、stderrBytes、stdoutTruncated、stderrTruncated',
    errors: ['run/invalid'],
  },
  stop: {
    category: 'global',
    required: ['runId'],
    optional: ['force'],
    success: 'runId、state、outcome、reason',
    errors: ['run/not-found'],
  },
  restart: {
    category: 'workspace',
    required: ['runId'],
    optional: [],
    success: 'runId、configId、state、queued、queuePosition、runSeq、cleared、restartTransaction',
    errors: ['config/not-found', 'config/corrupted', 'run/not-found', 'run/not-restartable', 'target/unavailable', 'run/conflict'],
  },
  log: {
    category: 'global',
    required: ['runId'],
    // 表格这一列写「runId,其余参数见下」:其余四参在图例顺序之外,按 SPEC 的书写顺序给
    optional: ['afterByte', 'beforeLine', 'limitLines', 'runSeq'],
    success: 'lines、firstLine、firstLineByte、nextByte、atEnd、lossy、truncated、windowStart 等',
    errors: ['run/not-found', 'log/invalid-cursor', 'log/invalid-argument', 'log/unreadable', 'log/deleted', 'store/corrupted'],
  },
  scan: {
    category: 'workspace',
    required: [],
    optional: [],
    success: '当前工作区的整体状态和每条配置的可用性，附 revision；configs 中的 exec 临时任务含临时 runId 和 state',
    errors: ['workspace/unavailable'],
  },
  sdks: { category: 'global', required: [], optional: [], success: 'SDK 条目列表 items', errors: [] },
  environments: { category: 'global', required: [], optional: [], success: 'wsl、docker、remote 三段环境探测结果', errors: [] },
  'config.save': {
    category: 'workspace',
    required: ['configuration'],
    optional: ['expectedRevision'],
    success: '保存后的配置摘要和 revision',
    errors: ['config/invalid', 'config/conflict', 'config/corrupted'],
  },
  'config.delete': {
    category: 'workspace',
    required: ['configId'],
    optional: ['expectedRevision'],
    success: '被删除配置的 configId 和新的 revision',
    errors: ['config/not-found', 'config/conflict', 'config/corrupted'],
  },
  'config.duplicate': {
    category: 'workspace',
    required: ['configId'],
    optional: ['label', 'expectedRevision'],
    success: '新配置的摘要,含新 configId 和 revision',
    errors: ['config/not-found', 'config/invalid', 'config/conflict', 'config/corrupted'],
  },
  'run.clear': {
    category: 'global',
    required: ['runId'],
    optional: ['confirm'],
    success: '被清理的 runId，同时删除运行记录或 exec 临时任务及对应的日志文件',
    errors: ['run/not-found', 'run/clear-rejected'],
  },
  'run.abandon': {
    category: 'global',
    required: ['runId'],
    optional: ['confirm'],
    success: 'runId、state、failureMark',
    errors: ['run/not-found', 'run/abandon-rejected'],
  },
})

// 第 0 步:返回 null 表示通过,否则返回 { code, parameter, message }。
// 顺序见 §12 L777 的总序与 L793 对 log 的优先级:
//   1. 不认识的动作名 → internal(与「不认识的参数名」同一个码)
//   2. 不认识的参数名 → internal(runtime 参数也在这里参加识别)
//   3. 必填缺失 → 该动作所属域的 invalid,按 required 的书写顺序报第一个
//   4. 必填类型错误按所属域报告,log 的 runId 类型错误延后至最后
//   5. 可选参数的类型、空串、下限按 reportOrder(缺省取书写顺序)报告
//   6. 组合规则
//   7. 被推迟的必填类型错误
// runtime 参数的取值归业务层校验。
export function validateArgs(action, args) {
  const spec = typeof action === 'string' && Object.hasOwn(SPEC, action) ? SPEC[action] : undefined
  if (spec === undefined) {
    return { code: ARG_ERROR.INTERNAL, parameter: 'action', message: `不认识的动作名: ${action}` }
  }
  // action 自己是分发键,不属于任何动作的参数表
  const declared = [...spec.required, ...spec.optional, ...spec.runtime]
  const known = new Set(['action', ...declared.map((s) => s.name)])
  for (const key of Object.keys(args ?? {})) {
    if (!known.has(key)) {
      return { code: ARG_ERROR.INTERNAL, parameter: key, message: `不认识的参数名: ${key}` }
    }
  }
  const code = argErrorCodeOf(action)
  const deferred = new Set(spec.requiredReportAfterOptional ?? [])
  // 3. 必填缺失:缺了就没有「值」可谈,先报
  for (const item of spec.required) {
    const value = args?.[item.name]
    if (value === undefined) {
      return { code, parameter: item.name, message: `缺少必填参数 ${item.name}` }
    }
  }
  // 4. 必填的类型错误,推迟的除外
  for (const item of spec.required) {
    if (deferred.has(item.name)) continue
    const message = checkType(item, args[item.name])
    if (message !== null) return { code, parameter: item.name, message }
  }
  // 5. 可选参数,按该动作声明的报告顺序
  for (const item of orderedOptionalOf(spec)) {
    const value = args?.[item.name]
    // 只有「键不存在」才是省略;显式给的 null 是类型错误(§12:null 不是整数/字符串)
    if (value === undefined) continue
    const message = checkType(item, value)
    if (message !== null) return { code, parameter: item.name, message }
  }
  // 组合错误先于延后的必填类型错误
  const combo = COMBO_RULES[action]
  if (combo !== undefined) {
    const violation = combo(args)
    if (violation !== null) return { code, parameter: violation, message: `参数组合不合法: ${violation}` }
  }
  for (const item of spec.required) {
    if (!deferred.has(item.name)) continue
    const message = checkType(item, args[item.name])
    if (message !== null) return { code, parameter: item.name, message }
  }
  return null
}

// 可选的检查顺序:声明了 reportOrder 就按它排,没声明的保持书写顺序
function orderedOptionalOf(spec) {
  if (spec.reportOrder === undefined) return spec.optional
  const byName = new Map(spec.optional.map((item) => [item.name, item]))
  return spec.reportOrder.filter((name) => byName.has(name)).map((name) => byName.get(name))
}

// 组合规则:返回出问题的参数名,通过返回 null。
// 目前只有 log 的三组参数两两互斥(§12 L793):向上翻页与向后跟随不能同时出现,
// 同时出现时报 beforeLine。其余两个分支在参数层走不到,由 service 的判定顺序兜底:
//   打开日志与向上翻页/向后跟随同时出现 = 带了游标,那本来就是第 2、3 组的合法形态
//   「三者都没有」不可能:带了 runId 就是打开日志,只是防御性规定
const COMBO_RULES = Object.freeze({
  log: (args) => {
    const hasBefore = args?.beforeLine !== undefined
    const hasAfter = args?.afterByte !== undefined
    return hasBefore && hasAfter ? 'beforeLine' : null
  },
})

function checkType(item, value) {
  if (item.type === 'string') {
    if (typeof value !== 'string') return `${item.name} 必须是字符串`
    // §12 L777:空串与缺失、类型不对同在第 0 步;动作表里没有「允许空串」的字符串参数
    if (value.length === 0) return `${item.name} 不能为空`
    return null
  }
  if (item.type === 'integer') {
    if (!Number.isInteger(value)) return `${item.name} 必须是整数`
    if (item.min !== undefined && value < item.min) return `${item.name} 不能小于 ${item.min}`
    if (item.max !== undefined && value > item.max) return `${item.name} 不能大于 ${item.max}`
    return null
  }
  if (item.type === 'boolean') {
    if (typeof value !== 'boolean') return `${item.name} 必须是布尔值`
    return null
  }
  if (item.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${item.name} 必须是对象`
    return null
  }
  return null
}

// 记录摘要(list 与 start 等返回共用的形状)
export function summaryOf(record, { logPath }) {
  return {
    runId: record.runId,
    configId: record.configId,
    workspace: record.workspace,
    state: record.state,
    badge: badgeOf(record.state),
    failureMark: hasFailureMark(record.state) ? (record.failureMark ?? record.state) : null,
    runSeq: record.runSeq,
    cleared: record.cleared,
    startedAt: record.startedAt,
    queued: record.queued,
    queuePosition: record.queuePosition,
    restartTransaction: record.restartTransaction,
    logWriteFailed: record.logWriteFailed,
    logWriteFailedReason: record.logWriteFailedReason,
    logWriteFailedReasonDetail: record.logWriteFailedReasonDetail,
    droppedBytes: record.droppedBytes,
    logWriteFailedCount: record.logWriteFailedCount,
    logPath,
  }
}

// help 文案:与动作表逐项一致。方向按 SPEC 派生,TABLE 描述表格各列;
// 两者在 helpPayload 里互相校对,任何一处漏同步都会当场暴露
export function helpPayload() {
  return {
    actions: ACTIONS.map((action) => {
      const spec = SPEC[action]
      const row = TABLE[action]
      const required = spec.required.map((item) => item.name)
      const optional = [...spec.optional, ...spec.runtime].map((item) => item.name)
      if (
        ACTION_CATEGORY[action] !== row.category ||
        required.join() !== row.required.join() ||
        optional.join() !== row.optional.join()
      ) {
        throw new Error(`help 与参数表不一致: ${action}`)
      }
      return { name: action, category: row.category, required, optional, success: row.success, errors: row.errors }
    }),
    examples: [
      { action: 'list', args: {} },
      { action: 'start', args: { configId: 'my-service' } },
      { action: 'exec', args: { configuration: { command: 'npm', args: ['test'] } } },
      { action: 'stop', args: { runId: '<runId>' } },
      { action: 'log', args: { runId: '<runId>', limitLines: 100 } },
      { action: 'run.clear', args: { runId: '<runId>', confirm: true } },
    ],
    notes: [
      '工作区由工具从当前会话自动获取,不接受显式 workspace 参数',
      '全局动作只凭 runId 寻址;工作区动作只看当前会话工作区',
      '长期或常驻任务优先使用 runner_run(保存配置后 start 管理并读日志),不要用 shell 工具的 run_in_background 后台运行参数代替;一次性命令用 exec',
      'exec 的 configuration 是一次性命令对象:command 必填,args/options/timeoutMs 可选;仅在本机发起并以当前会话工作区为默认目录(options.cwd 可覆盖,不构成文件系统沙箱);超时后等待宿主确认托管范围清空,确认失败返回 internal',
      EXEC_SINGLE_RULE,
      `config.save ${CONFIG_GROUP_RULE}config.save 成功后把返回的 config.configId 作为 start 的 configId;start 成功后把返回的 runId 作为 log 的 runId`,
      'list 会探测所有工作区的未确认记录，探测预算为 5 秒；建议至少间隔 10 秒轮询，不要并发重复调用',
      '通用业务错误:store/corrupted、workspace/unavailable(工作区动作)、internal',
      REJECTION_RULE,
    ],
  }
}

// 结果整形:成功
export const okResult = (data) => ({ ok: true, ...data })

// 结果整形:业务错误
export const errorResult = (code, extra = {}) => ({ ok: false, code, ...extra })

// 终止态判断(供调用方在 start/restart 之后判断是否需要重新打开日志)
export const isTerminalState = (state) => isTerminal(state)
