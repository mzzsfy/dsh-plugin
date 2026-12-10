// Agent 工具面:单入口 run_dashboard(按 action 分发)+ 系统提示注入。
//
// 顶层参数固定五个: action / id / limit / query / options。条件类参数走 URL 查询串
// (与 dsh-tunnel 的 tunnel、dsh-stock-assistant 的 stock_market 同构):query 一个参数承载多字段,
// 字段走白名单,非法键与重复字段一律报错而不是静默忽略——静默忽略会让调用方以为条件生效了。
// 动作开关收进 options,参数声明由动作表取并集(参照 stock-assistant 的 buildTool),不手写散装。
//
// 工具只做入口与形状收敛,启停与日志读页全部转调现成面:
//   start / stop 复用 routes.mjs 的同一个 createRouter(同一套校验、变量展开、运行库解析与编译计划);
//   list 走注册表的 list() 与同一份配置读取,与 REST 的 GET /runs 同一份快照;
//   log 走 registry.readPage,与 REST 的 GET /runs/:id/log 同一个游标来源(M9 的核心设计);
//   scan 走 routes.mjs 的 POST /scan(同一套只读扫描与 ID 去重),runtimes 走运行库池的 load()。
// 因此工具面与 REST 面不会漂移:改动只会落在 registry/config/vars/scan 一处。
//
// 失败一律返回结构化值 `{ action, error: { code, message } }`,不抛裸异常:
// 工具返回值是给模型看的最终结果,抛出去会变成宿主统一的崩溃式文本,错误码就丢了。
import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { defineTool } from '@deepseek-ai/dsh-tools'

import { SCAN_LIMIT_MAX, SCAN_LIMIT_MIN } from '../routes.mjs'
import { loadConfigs } from './config.mjs'
import { SCAN_MAX_DEPTH, toPosixRelative } from './scan.mjs'
import { expandVars } from './vars.mjs'

// 注入的提示段落在系统提示里的位置(DESIGN 3.8 定为 130)。实测该值让段落紧随身份/人格段
// (HARNESS_IDENTITY 是 -1000)、先于全部内置工具说明(TOOL_BASH 起是 1000),符合"早于工具细则"的意图
export const SECTION_ORDER = 130
export const SECTION_NAME = 'run-dashboard:running-services'
// 单次 log 的字节上限:与 REST 补齐同一页大小,模型侧一页读完再按 to 续读
export const LOG_PAGE_BYTES = 256 * 1024
export const TOOL_NAME = 'run_dashboard'
// 顶层参数上限:action/id/limit/query/options 恰好五个
export const MAX_PARAMS = 5
// 单次 scan 的建议条数:工具面比 REST 收得更紧(建议条目对模型是整段上下文),
// 超出按 truncated 如实标注,让调用方自己缩小 workspace 再扫
const SCAN_SUGGESTION_LIMIT = 60
// 单次 scan 的 manifest 证据条数:它只用来解释"为什么没扫出东西",不需要全量
const SCAN_MARKER_LIMIT = 20
// 存活对账的等待上限:对账要逐条问 PTY 句柄,宿主实现卡住时工具调用不能跟着永不返回
export const RECONCILE_TIMEOUT_MS = 5 * 1000
const RUNTIME_KINDS_LIST = ['node', 'java', 'python', 'dotnet']

// 终态判断与注册表一致;工具面只需要"是否还在跑"这一层语义
const TERMINAL_STATES = new Set(['stopped', 'failed', 'build_failed'])
const LIVE_STATES = new Set(['queued', 'building', 'starting', 'running', 'stopping'])

export const isTerminalState = (state) => TERMINAL_STATES.has(state)

const normalizeError = (error, code = 'toolface/internal', message = '运行看板工具内部错误') => {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && typeof error.message === 'string') {
    return { code: error.code, message: error.message }
  }
  const detail = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error ?? '')
  return { code, message: detail === '' ? message : `${message}: ${detail}` }
}

// 参数错误统一走 INVALID_ARGUMENT:模型据此改参数重试,而不是当成运行失败去排障
const bad = (message) => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' })
const assertLive = (signal) => {
  if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { code: 'CANCELLED' })
}
// 取消:等待期间被叫停就把结果丢掉,不把"取消"当成一次成功的响应
const withSignal = (promise, signal) => Promise.race([
  promise,
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(undefined)
      return
    }
    signal?.addEventListener?.('abort', () => resolve(undefined), { once: true })
  }),
])
// 超时:给一次内部等待加硬上限,超时以 toolface/timeout 抛出而不是永远挂住。
// 被超时丢下的 promise 必须自己吞掉结果:输掉 race 之后它再抛错就成了 unhandled rejection,
// 在默认策略下直接把整个进程带走——那比"等太久"严重得多
const withTimeout = (promise, ms, message = '等待超时') => {
  // 非 thenable(注册表没实现对账时 ?.() 给的是 undefined)包成已解决的等待
  const waiting = Promise.resolve(promise)
  void waiting.catch(() => {})
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'toolface/timeout' })), ms)
    // 定时器只需要把超时推给 race:它自己若不 ref,事件循环里就没有任何东西能让时钟走,
    // 超时永远不会触发,race 也就永远不结算——这正是"对账卡住后工具调用跟着挂死"的成因
  })
  return Promise.race([waiting, timeout]).finally(() => clearTimeout(timer))
}

const renderJson = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

// 输出声明的 schema 只用来校验"返回的是对象",字段细节由 render 交给模型
const OPEN_OBJECT = { type: 'object', additionalProperties: true, properties: {} }
const OPEN_OUTPUT = { schema: OPEN_OBJECT, render: renderJson }

// 查询串解析: URLSearchParams 统一吃 & 分隔与百分号编码,字段名走白名单。
// 白名单是必须的 —— 拼错字段名(sinse / limt)如果静默忽略,调用方会以为条件生效;
// 重复字段同样报错: URLSearchParams.get 只取首个,静默丢掉后一个等于让调用方以为写进去了
function parseQuery(raw, allowed) {
  const text = String(raw ?? '').trim()
  if (!text) return {}
  const params = new URLSearchParams(text)
  const result = {}
  for (const key of params.keys()) {
    if (!allowed.includes(key)) throw bad(`查询串不支持字段 ${key}, 可用: ${allowed.join('/')}`)
    if (Object.hasOwn(result, key)) throw bad(`查询串字段 ${key} 重复`)
    const value = params.get(key)
    if (value !== null && value !== '') result[key] = value
  }
  return result
}
const intField = (value, { name, min, max, fallback }) => {
  if (value === undefined) return fallback
  if (!/^-?\d+$/.test(value)) throw bad(`${name} 须为整数, 收到 ${value}`)
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) throw bad(`${name} 须在 ${min}..${max} 之间, 收到 ${value}`)
  return number
}
const boolField = (value, { name, fallback }) => {
  if (value === undefined) return fallback
  if (value !== '0' && value !== '1') throw bad(`${name} 须为 0 或 1, 收到 ${value}`)
  return value === '1'
}

// 工具返回值统一是对象:成功带 ok:true,失败带 ok:false 与 error
const ok = (value) => ({ ok: true, ...value })
const fail = (error) => ({ ok: false, error: normalizeError(error) })

// 发起工具调用的会话 id:宿主在 ToolExecutionInput 上注入 agent,agent.id 即该会话的 SessionId。
// 拿不到(单测直调、非会话来源)时返回 null,由解析器回落到"最近活跃会话"
const sessionIdOf = (exec) => {
  const id = exec?.agent?.id
  return typeof id === 'string' && id !== '' ? id : null
}

const requireId = (value, action) => {
  if (typeof value !== 'string' || value.trim() === '') throw bad(`${action} 需要 id`)
  return value.trim()
}
// 只声明过的开关: typo(refrsh)静默忽略等于让调用方以为生效了,选项表只认已知键
const optionsOf = (raw, allowed) => {
  const value = raw === undefined || raw === null ? {} : raw
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('options 必须是对象, 如 {"refresh": true}')
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw bad(`options 不支持字段 ${key}, 可用: ${allowed.join('/')}`)
  }
  return value
}
const flagOf = (options, key) => {
  const value = options[key]
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw bad(`options.${key} 须为布尔值`)
  return value
}
const textOf = (options, key) => {
  const value = options[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') throw bad(`options.${key} 须为非空字符串`)
  return value.trim()
}

/**
 * 提示段文本:当前实例摘要 + 唯一的工具入口。
 *
 * 合并成单入口并开了 deferLoading 之后,工具说明与参数列不常驻上下文,
 * 这一段就是模型唯一能"意识到有这个面板"的入口,因此动作清单必须在这里给全,
 * 参数细节交给 action=help 按需展开。
 *
 * 没有实例时只给面板与动作的一句话说明——空列表的"当次快照"对模型毫无信息量。
 */
export function buildSectionText(runs, { configFile = null, concurrency = null } = {}) {
  const list = Array.isArray(runs) ? runs : []
  const lines = ['运行看板(全局,跨会话共享)管理本机长驻服务的启动、停止与日志。']
  if (configFile !== null) lines.push(`配置来源: ${configFile}`)
  if (concurrency !== null && concurrency !== undefined) {
    lines.push(`并发名额: 运行 ${concurrency.running}/${concurrency.limit}, 排队 ${concurrency.queued}`)
  }
  if (list.length === 0) {
    lines.push(`当前没有实例。需要服务时的做法: ${TOOL_NAME} action=list 看可用配置, 再用 action=start 按 configId 启动。`)
  } else {
    lines.push('当次快照:')
    for (const run of list) {
      const parts = [`${run.name} (${run.configId})`, run.id, run.state]
      if (run.state === 'queued' && run.queuePosition > 0) parts.push(`队列位置 ${run.queuePosition}`)
      if (run.endedAt === null || run.endedAt === undefined) parts.push(`已运行 ${formatDuration(run.durationMs)}`)
      else parts.push(`持续 ${formatDuration(run.durationMs)}`)
      if (run.exitCode !== null && run.exitCode !== undefined) parts.push(`exit ${run.exitCode}`)
      if (run.signal !== null && run.signal !== undefined) parts.push(`signal ${run.signal}`)
      lines.push(`- ${parts.join(', ')}`)
    }
    lines.push(`快照只代表本次会话创建的时刻: 需要最新状态时调 ${TOOL_NAME} action=list。`)
  }
  // 只给动作清单与调用路径:参数细节由 action=help 按需展开,写在这里等于把 deferLoading 绕过去,
  // 每轮系统提示都白背一份完整说明
  lines.push([
    `工具: ${TOOL_NAME} 一个入口, 按 action 分发(list/start/stop/log/scan/runtimes/help),`,
    '参数固定 action/id/limit/query/options: id 是目标(start 用 configId, stop/log 用 runId),',
    'query 放条件(目前 log 用 since 字节游标), options 放动作开关。不确定怎么填先调 action=help。',
  ].join(' '))
  return lines.join('\n')
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${minutes % 60}m`
  return `${Math.floor(hours / 24)}d${hours % 24}h`
}

/**
 * 把注册表快照补成 list 的形状:配置的完整清单 + 每个配置的实例与计数。
 * 实例是按 configId 挂上去的,配置改了 id 之后遗留的运行实例仍按原 configId 单独成组,
 * 不会被静默丢掉。
 */
export function groupList({ configurations, runs }) {
  const groups = new Map()
  for (const config of configurations) {
    groups.set(config.id, { configId: config.id, name: config.name ?? config.id, declared: true, runs: [] })
  }
  for (const run of runs) {
    const group = groups.get(run.configId)
    if (group === undefined) {
      groups.set(run.configId, { configId: run.configId, name: run.name, declared: false, runs: [run] })
      continue
    }
    group.runs.push(run)
  }
  // 在跑的排前面:模型先看到"现在跑着什么",再看"能起什么"
  const list = [...groups.values()].sort((left, right) => {
    const liveLeft = left.runs.some((run) => !isTerminalState(run.state)) ? 0 : 1
    const liveRight = right.runs.some((run) => !isTerminalState(run.state)) ? 0 : 1
    return liveLeft - liveRight
  })
  return { configurations: list, runs }
}

// 扫描建议对模型的形态:显式列出可落盘字段(配置校验要的就是这些),
// 再带上扫描注记(来源清单与是否已存在同名配置),不把内部字段整包倒出去
const suggestionViewOf = (suggestion) => ({
  id: suggestion.id,
  name: suggestion.name,
  type: suggestion.type,
  cwd: suggestion.cwd,
  run: suggestion.run,
  ...(suggestion.build === undefined ? {} : { build: suggestion.build }),
  ...(suggestion.mainClass === undefined ? {} : { mainClass: suggestion.mainClass }),
  source: typeof suggestion.source === 'string' ? suggestion.source : null,
  exists: suggestion.exists === true,
})

// 最近一条实例:按创建时刻取,runId 的序号不保证可比较(配置 id 里允许冒号与井号)
const latestOf = (runs) => runs.reduce((best, run) => (best === null || run.createdAt > best.createdAt ? run : best), null)

/**
 * 建工具面。返回 `{ tools, runList, runStart, runStop, runLog, summary, dispose }`:
 *   tools   —— 单个 defineTool 定义,由调用方注册(注册权与开关注销留在入口);
 *   summary —— 当前实例摘要,提示段渲染时用它(每次装配重新读,不是启动时快照);
 *   dispose —— 丢掉路由器缓存。
 *
 * @param options - `{ registryOf, ensureRuntime, createRouter, logger, logPageBytes, userHome }`
 *   registryOf 读当前注册表(还没建时返回 null);
 *   ensureRuntime 在建工具面时要求入口装配执行面,入口据此给出 registry/configs/router;
 *   createRouter 由入口注入,REST 面与工具面因此只有一份实现;
 *   userHome 只用于扫描根里的 ${userHome} 展开,缺省取当前用户目录;
 *
 * 工作区口径:工具调用带 agent(宿主按"代谁跑"注入,ToolExecutionInput.agent),
 * agent.id 就是发起这次调用的会话 id。它经 run_dashboard 的内部通道传给 REST 面,
 * 让扫描、配置读写与启动都锚到"这个会话打开的工作区",而不是猜最近哪条活跃会话。
 */
export const SESSION_HEADER = 'x-dsh-session-id'

export function createToolFace({
  registryOf,
  ensureRuntime,
  createRouter,
  logger = console,
  logPageBytes = LOG_PAGE_BYTES,
  userHome = homedir(),
}) {
  const warn = (message, error) => {
    logger?.warn?.(`[run-dashboard] ${message}: ${String(error && error.message || error)}`)
  }

  // 工具转调的 REST handler:入口装配出来的那个路由器,与 HTTP 面是同一个实例。
  // 返回值是路由器本身,或装配失败的 `{ ok:false, error }`
  let routerCache = null
  const routerOf = async (signal) => {
    assertLive(signal)
    const registry = registryOf()
    if (registry !== null && registry !== undefined && routerCache !== null && routerCache.registry === registry) {
      return routerCache.router
    }
    const execution = await ensureRuntime()
    assertLive(signal)
    if (execution === null || execution === undefined) return null
    let router
    try {
      router = createRouter(execution)
    } catch (error) {
      // 装配失败不是"没有执行面":错误要如实回报,不能吞成一次空的成功
      return fail(normalizeError(error, 'runner/channel', '运行看板路由器装配失败'))
    }
    if (router === null || router === undefined) return fail({ code: 'runner/channel', message: '运行看板路由器装配失败' })
    routerCache = { registry: execution.registry, router }
    return router
  }

  // 执行面:注册表与配置读取都在这里,读面与写面共用同一份装配结果。
  // sessionId 只影响调用方随后用哪个环境读配置,装配本身与工作区无关
  const executionOf = async (signal) => {
    assertLive(signal)
    const execution = await ensureRuntime()
    assertLive(signal)
    return execution ?? null
  }

  // 把工具调用的结果从 HTTP 响应形状里取回来:一行 JSON,不走网络。
  // 不设超时:路由处理器本身不阻塞(它只是包一个异步处理器),拖住只会把真实错误藏起来。
  // sessionId 是发起这次调用的会话:REST 面据此解析该会话的工作区
  const callREST = async (method, path, body, signal, sessionId = null) => {
    let router
    try {
      router = await routerOf(signal)
    } catch (error) {
      return fail(normalizeError(error, 'runner/channel', '执行面装配失败'))
    }
    // 装配失败已经从 routerOf 以结构化错误返回,这里原样上抛
    if (router?.ok === false) return router
    if (router === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: path,
      headers: body === undefined
        ? { host: 'tool.local', ...(sessionId === null ? {} : { [SESSION_HEADER]: sessionId }) }
        // 写路由要求 JSON 且同源:工具调用不是浏览器发起的跨源请求,同源头由这里补齐
        : { host: 'tool.local', origin: 'http://tool.local', 'content-type': 'application/json', ...(sessionId === null ? {} : { [SESSION_HEADER]: sessionId }) },
      async *[Symbol.asyncIterator]() {
        if (payload !== '') yield Buffer.from(payload, 'utf8')
      },
    }
    const res = {
      statusCode: 200,
      headers: {},
      body: '',
      writableEnded: false,
      writeHead(status, headers) {
        this.statusCode = status
        this.headers = headers ?? {}
        return this
      },
      end(chunk) {
        if (chunk === undefined || chunk === null) {
          this.writableEnded = true
          return this
        }
        this.body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        this.writableEnded = true
        return this
      },
    }
    assertLive(signal)
    await router.handle(req, res)
    assertLive(signal)
    let parsed = null
    try {
      parsed = res.body === '' ? null : JSON.parse(res.body)
    } catch {
      return fail({ code: 'tool/response', message: '运行看板返回了非 JSON 响应' })
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return { ok: false, status: res.statusCode, error: normalizeError(parsed?.error, 'tool/response', '运行看板拒绝了这次调用') }
    }
    return parsed ?? {}
  }

  // 读面:注册表还没建时用空表,不为了列一张空清单去拉起执行面
  const liveRegistry = () => registryOf() ?? null

  // 读日志的串行闸:readPage 会让出事件循环,期间不能让别的对账插进启动流程的空档
  let logQueue = Promise.resolve()

  // 路径越界:相对路径一律按运行看板工作目录展开(与 REST 的 scan 处理同一口径),
  // 解析到工作目录之外的路径拒绝——工具没有理由替模型去扫宿主机上的任意目录。
  // 解析结果再按相对工作目录的表达交给 REST,越界判定与路径展开只写这一处
  const scanRootOf = (workspace, raw) => {
    if (raw === null) return null
    const target = resolve(workspace, expandVars(raw, { workspace, userHome }))
    const relative = toPosixRelative(workspace, target)
    if (relative === '..' || relative.startsWith('../') || relative.startsWith('..\\')) {
      throw bad(`扫描根必须位于运行看板工作目录 ${workspace} 之内, 收到 ${raw}`)
    }
    return relative === '.' || relative === '' ? null : relative
  }

  async function runList({ signal, sessionId = null, liveOnly = false, refresh = false } = {}) {
    const execution = await executionOf(signal, sessionId)
    if (execution === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
    // 装配之后再读注册表:一次列表调用之后表必然在,不会因为"先读后建"给出 null 计数
    const registry = execution.registry
    if (refresh) {
      // 对账会重结算已退出但还没翻终态的实例:要求真实状态时先做一轮。
      // 对账必须加超时兜底:它要逐条问 PTY 句柄"前台还有没有进程",宿主实现卡住时
      // 不能把整个工具调用一起拖死——宁可这次不带对账结果,也不能让调用永不返回
      try {
        await withTimeout(registry.reconcileOnce?.(), RECONCILE_TIMEOUT_MS)
      } catch (error) {
        warn('存活对账未完成', error)
      }
      assertLive(signal)
    }
    const runs = registry.list()
    const filtered = liveOnly === true ? runs.filter((run) => !isTerminalState(run.state)) : runs
    let loaded
    let resolved
    try {
      // 配置从发起调用的那个会话的工作区读:list 看到的就是当前打开的工作区的配置
      resolved = await execution.environmentOf({ sessionId })
      loaded = await loadConfigs(resolved.cwd, { platform: resolved.platform })
    } catch (error) {
      return fail(normalizeError(error, 'toolface/internal', '读取运行配置失败'))
    }
    if (!loaded.ok) return fail(normalizeError(loaded.error, 'config/read', '读取运行配置失败'))
    const grouped = groupList({ configurations: loaded.value.configurations, runs: filtered })
    return ok({
      workspace: resolved.cwd,
      workspaceSource: resolved.workspaceSource,
      configFile: loaded.path,
      concurrency: registry.concurrency(),
      configurations: grouped.configurations,
      runs: grouped.runs,
    })
  }

  async function runStart({ id, signal, sessionId = null }) {
    const configId = requireId(id, 'start')
    const body = await withSignal(callREST('POST', '/api/run-dashboard/runs', { configId }, signal, sessionId), signal)
    if (body === undefined) return fail({ code: 'CANCELLED', message: '请求已取消' })
    // callREST 的非 2xx 已经是结构化失败:错误码原样传播(config/not-found 等)
    if (body.ok !== true) return body
    const run = body.run ?? {}
    // 排队不是失败,但对调用方是"还没跑":状态与位置必须原样带回去
    return ok({
      runId: run.id,
      configId: run.configId ?? configId,
      state: run.state,
      queued: body.queued === true,
      queuePosition: body.position ?? 0,
      run,
    })
  }

  async function runStop({ id, signal, sessionId = null }) {
    const runId = requireId(id, 'stop')
    const body = await withSignal(callREST('POST', `/api/run-dashboard/runs/${encodeURIComponent(runId)}/stop`, {}, signal, sessionId), signal)
    if (body === undefined) return fail({ code: 'CANCELLED', message: '请求已取消' })
    if (body.ok !== true) return body
    return ok({
      runId,
      state: body.run?.state ?? null,
      alreadyStopped: body.alreadyStopped === true,
      dequeued: body.dequeued === true,
      run: body.run ?? null,
    })
  }

  // 读日志:与 REST 的 GET /runs/:id/log 同一份形状,同一个 readPage,游标只有一个来源
  async function runLog({ id, since = 0, limit = logPageBytes, signal } = {}) {
    const runId = requireId(id, 'log')
    const cursor = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), logPageBytes) : logPageBytes
    // 读日志整段串行:readPage 里要等缓冲落盘,中间有 await 会让出事件循环。
    // 启动流程(state=running 之后才挂句柄)正卡在这个间隙时,并发的对账会看到 handle=null,
    // 直接跳过这条记录——这一跳之后退出结算永远等不到下一次对账,实例永远显示 running。
    // 串行只是让"读"排在"对账"后面,不改变任何语义
    const previous = logQueue
    let release
    logQueue = new Promise((resolve) => { release = resolve })
    try {
      await previous
      assertLive(signal)
      // 描到不存在的 runId 时,执行面可能还没装配(从没起过实例):先装配再看,别把"没建表"报成"不存在"
      let registry = liveRegistry()
      if (registry === null) {
        const execution = await executionOf(signal)
        registry = execution?.registry ?? null
      }
      if (registry === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
      // 续读(cursor > 0)说明调用方在看一个已有实例:先对账再读,
      // state 字段才是"产出这段文本的时刻"的状态,而不是上一轮回合留下的旧值
      if (cursor > 0 && typeof registry.reconcileOnce === 'function') {
        // 对账只是为了让 state 更准,卡住时退回"读到的就是缓冲里最新的事实",绝不因此读不到日志
        try {
          await withTimeout(registry.reconcileOnce(), RECONCILE_TIMEOUT_MS)
        } catch {
          // 对账失败/超时都不影响日志页:游标与文本来自缓冲,不依赖进程状态
        }
        assertLive(signal)
      }
      const page = await registry.readPage(runId, cursor, size)
      if (page === undefined || page === null) return fail({ code: 'registry/not-found', message: `实例不存在: ${runId}` })
      return ok({
        runId,
        from: page.from,
        to: page.nextOffset,
        text: page.text,
        hasMore: page.hasMore === true,
        state: page.state,
        logFile: page.logFile,
        lossy: page.lossy === true,
      })
    } finally {
      release()
    }
  }

  // 扫描:转调 REST 的 POST /scan(只读、有界、建议 ID 去重都在那一处),
  // 再把建议压到工具面自己的条数上限——建议条目对模型是整段上下文,不该一次全给
  async function runScan({ signal, sessionId = null, workspace = null, maxProjects = null } = {}) {
    const body = await callREST('POST', '/api/run-dashboard/scan', {
      ...(workspace === null ? {} : { workspace }),
      ...(maxProjects === null ? {} : { maxProjects }),
    }, signal, sessionId)
    if (body.ok === false) return body
    const suggestions = Array.isArray(body.suggestions) ? body.suggestions : []
    const kept = suggestions.slice(0, SCAN_SUGGESTION_LIMIT)
    const markers = Array.isArray(body.markers) ? body.markers : []
    return ok({
      workspace: body.workspace,
      configFile: body.configFile ?? null,
      existing: Array.isArray(body.existing) ? body.existing : [],
      summary: body.summary ?? {},
      suggestions: kept.map(suggestionViewOf),
      counts: { suggestions: suggestions.length, returned: kept.length },
      // 两种截断分开报:扫描自身的上限(目录/工程数)与本工具面的建议条数上限
      truncated: body.truncated === true || suggestions.length > kept.length,
      limits: body.limits ?? {},
      projects: Array.isArray(body.projects) ? body.projects : [],
      markers: markers.slice(0, SCAN_MARKER_LIMIT),
      markersTruncated: markers.length > SCAN_MARKER_LIMIT,
      unresolved: Array.isArray(body.unresolved) ? body.unresolved : [],
      unresolvedEntries: Array.isArray(body.unresolvedEntries) ? body.unresolvedEntries : [],
      skipped: body.skipped ?? {},
    })
  }

  // 运行库池:只读快照。池按 id 解析运行库,登记与探测留在面板/浏览器入口
  async function runRuntimes({ signal, refresh = false } = {}) {
    const execution = await executionOf(signal)
    if (execution === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
    const pool = execution.runtimes
    if (pool === null || pool === undefined || typeof pool.load !== 'function') {
      return fail({ code: 'runtime/unavailable', message: '宿主未装配运行库池' })
    }
    const loaded = await pool.load({ refresh })
    if (!loaded.ok) return fail(loaded.error)
    const summary = Object.fromEntries(RUNTIME_KINDS_LIST.map((kind) => [kind, Array.isArray(loaded.value?.[kind]) ? loaded.value[kind].length : 0]))
    return ok({
      file: loaded.file ?? pool.file ?? null,
      exists: loaded.exists !== false,
      counts: summary,
      pool: loaded.value,
    })
  }

  const actions = defineActions({
    logPageBytes,
    executionOf,
    runList,
    runStart,
    runStop,
    runLog,
    runScan,
    runRuntimes,
    scanRootOf,
  })

  // 工具定义:动作表 → 一个 defineTool;parameters 由动作表取并集,同名字段合并成同一格
  const definition = buildTool(actions, {
    text: [
      '运行看板(全局,跨会话共享)管理本机长驻服务的启动、停止、日志与配置扫描, 按 action 分发。',
      '参数固定 action/id/limit/query/options; 条件类参数走 query 的 URL 查询串, 动作开关走 options。',
      '不确定参数怎么填时先调 action=help。',
    ].join('\n'),
    execute: async (args, exec) => {
      const action = args?.action
      const entry = actions[action]
      if (!entry) {
        return { action: action ?? null, ...fail(Object.assign(new Error(`action 只能是 ${Object.keys(actions).join('/')}`), { code: 'INVALID_ACTION' })) }
      }
      try {
        assertLive(exec?.signal)
        // 发起这次调用的会话:agent.id 就是 SessionId(宿主按"代谁跑"注入 agent)。
        // 它决定扫描、配置读写与启动锚到哪个工作区
        const sessionId = sessionIdOf(exec)
        const result = await entry.run(args ?? {}, { signal: exec?.signal, sessionId })
        assertLive(exec?.signal)
        return { action, ...result }
      } catch (error) {
        return { action, ...fail(error) }
      }
    },
  })

  /**
   * 当前实例摘要,给 systemPrompt 的段落提供器用。
   * 读失败(配置损坏等)不抛:段落里说明原因即可,装配系统提示不能因为配置语法错误而失败。
   * 已经跑过实例的宿主(注册表已建)直接读,不额外拉起执行面。
   */
  const summary = async (sessionId = null) => {
    const registry = liveRegistry()
    const runs = registry === null ? [] : registry.list()
    const live = runs.filter((run) => LIVE_STATES.has(run.state))
    // 已经终结的历史只给最近一条,提示段不该被一串旧实例撑满
    const finished = runs.filter((run) => !LIVE_STATES.has(run.state))
    const latest = latestOf(finished)
    let configFile = null
    let resolved = registry
    try {
      // 还没跑过实例的宿主:装配一次把配置文件位置补齐(版本信息靠它才知道有面板)
      const current = registry === null ? await ensureRuntime() : null
      if (current !== null && current !== undefined) {
        resolved = current.registry
        // 配置文件位置也跟随当前会话:提示段说的路径必须与面板读写的是同一个
        const environment = await current.environmentOf({ sessionId })
        const loaded = await loadConfigs(environment.cwd, { platform: environment.platform })
        configFile = loaded.ok ? loaded.path : `${loaded.error.path ?? ''} (读取失败: ${loaded.error.message})`
      }
    } catch (error) {
      warn('读取配置摘要失败', error)
    }
    return {
      runs: latest === null ? live : [...live, latest],
      configFile,
      concurrency: resolved === null ? null : resolved.concurrency(),
    }
  }

  return {
    tools: [definition],
    runList,
    runStart,
    runStop,
    runLog,
    runScan,
    runRuntimes,
    actions,
    summary,
    dispose() {
      routerCache = null
    },
  }
}

// 动作表 → parameters:各动作的 params 取并集,同名字段保留首个声明,枚举若有多处则合并;
// options 是唯一被多个动作声明的参数,它的说明按动作合并,不按声明顺序覆盖。
// 顶层按固定顺序输出:action/id/limit/query/options —— 模型读参数表的顺序不该随动作表顺序漂移
const PARAM_ORDER = Object.freeze(['action', 'id', 'limit', 'query', 'options'])
function parametersOf(actions) {
  const names = Object.keys(actions)
  const acc = { action: { type: 'string', required: true, enum: names, description: '操作' } }
  const viaText = new Map()
  for (const action of names) {
    for (const [key, spec] of Object.entries(actions[action].params)) {
      const { via, ...rest } = spec
      if (!acc[key]) {
        acc[key] = { ...rest }
      } else if (spec.enum) {
        acc[key].enum = [...new Set([...(acc[key].enum ?? []), ...spec.enum])]
      }
      if (via !== undefined) {
        if (!viaText.has(key)) viaText.set(key, [])
        viaText.get(key).push({ action, text: rest.description })
      }
    }
  }
  for (const [key, entries] of viaText) {
    acc[key] = { ...acc[key], description: entries.map((entry) => `${entry.action}: ${entry.text}`).join(' | ') }
  }
  const declared = Object.keys(acc)
  for (const key of declared) {
    if (!PARAM_ORDER.includes(key)) throw new Error(`工具面参数 ${key} 不在固定参数位里`)
  }
  return Object.fromEntries(PARAM_ORDER.filter((key) => acc[key] !== undefined).map((key) => [key, acc[key]]))
}

// 动作表:params 声明「这个动作用得到哪些顶层参数」,parameters 由它取并集,
// help 也由它生成——三处不会各说各话
function defineActions(ports) {
  const { logPageBytes } = ports
  const actions = {
    help: {
      description: '列出全部动作的说明与可用参数。',
      params: {},
      run: async () => ok(helpOf(actions)),
    },
    list: {
      description: '列出全部配置与运行实例: configurations(配置 id/名称/是否声明/名下实例)与 runs(实例快照: id/configId/name/state/时长/退出码/排队位置/日志文件)。options.refresh=true 先做一次存活对账, options.liveOnly=true 只看未终结的实例。',
      params: { options: optionsParam('list 开关: refresh(布尔, 先对账) / liveOnly(布尔, 只看未终结实例)', 'list') },
      run: async (args, { signal, sessionId }) => {
        const options = optionsOf(args.options, ['refresh', 'liveOnly'])
        return await ports.runList({ signal, sessionId, refresh: flagOf(options, 'refresh'), liveOnly: flagOf(options, 'liveOnly') })
      },
    },
    start: {
      description: '按配置 id 启动一个服务实例并返回 runId。只接受 workspace 配置里已声明的 configId, 不接受自由命令; 超过并发名额时进排队(state=queued, 带 queuePosition), 名额空出后自动启动, 不需要再调一次。',
      params: { id: { type: 'string', description: '要启动的配置 id, 取自 list 的 configurations[].configId' } },
      run: async (args, { signal, sessionId }) => await ports.runStart({ id: args.id, signal, sessionId }),
    },
    stop: {
      description: '按 runId 停止一个实例, 幂等: 已终结返回 alreadyStopped=true, 还在排队返回 dequeued=true。返回时实例已是终态; 停止流程介入后的非 0 退出码不算失败。',
      params: { id: { type: 'string', description: '要停止的实例 id, 形如 <configId>#<seq>, 取自 list 或 start 的 runId' } },
      run: async (args, { signal, sessionId }) => await ports.runStop({ id: args.id, signal, sessionId }),
    },
    log: {
      description: '按 runId 读实例输出日志, 返回 { runId, from, to, text, hasMore }。query 的 since 是字节游标: 首次不传(从 0 读), 续读把上次的 to 原样传回, 不重不漏; text 是原始字节(含 ANSI), from 是这一页真实起点(可能因整行对齐而略大于 since)。limit 是单页字节上限。非 0 的 since 会先做一次存活对账, 所以续读返回的 state 是当下状态。',
      params: {
        id: { type: 'string', description: '实例 id, 形如 <configId>#<seq>' },
        limit: { type: 'integer', description: `单页字节上限, 默认 ${LOG_PAGE_BYTES}, 上限同默认` },
        query: { type: 'string', description: '如 since=1024; 字段只有 since(字节游标, 0..MAX_SAFE_INTEGER)' },
      },
      run: async (args, { signal }) => {
        const fields = parseQuery(args.query, ['since'])
        const since = intField(fields.since, { name: 'since', min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 })
        const limit = args.limit === undefined || args.limit === null ? logPageBytes : Number(args.limit)
        return await ports.runLog({ id: args.id, since, limit, signal })
      },
    },
    scan: {
      description: `只读扫描工作区, 给出可直接落盘的配置建议(node/java/python/go/cargo/dotnet)。不落盘、不改工作区; 落地配置请由用户在运行看板面板里勾选, 或写进 workspace 的配置。最多返回 ${SCAN_SUGGESTION_LIMIT} 条建议, 超出时 truncated=true, 缩小 options.workspace 或压低 options.maxProjects 再看。`,
      params: {
        options: optionsParam(`scan 开关: workspace(扫描根, 相对路径按运行看板工作目录解析, 不得越出该目录) / maxProjects(${SCAN_LIMIT_MIN}..${SCAN_LIMIT_MAX})`, 'scan'),
      },
      run: async (args, { signal, sessionId }) => {
        const options = optionsOf(args.options, ['workspace', 'maxProjects'])
        const execution = await ports.executionOf(signal, sessionId)
        if (execution === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
        // 扫描根锚到当前会话的工作区:切工作区后扫描自然跟着换
        const resolved = await execution.environmentOf({ sessionId })
        const workspace = ports.scanRootOf(resolved.cwd, textOf(options, 'workspace'))
        const maxProjects = options.maxProjects === undefined || options.maxProjects === null ? null : options.maxProjects
        if (maxProjects !== null && (!Number.isInteger(maxProjects) || maxProjects < SCAN_LIMIT_MIN || maxProjects > SCAN_LIMIT_MAX)) {
          throw bad(`options.maxProjects 须为 ${SCAN_LIMIT_MIN}..${SCAN_LIMIT_MAX} 的整数, 收到 ${maxProjects}`)
        }
        return await ports.runScan({ signal, sessionId, workspace, maxProjects })
      },
    },
    runtimes: {
      description: '查看运行库池快照(按类型列出已登记的 node/java/python/dotnet)。配置里的 runtime 按 id 从这里解析, 解析不到即拒绝启动、绝不回落 PATH。options.refresh=true 绕过缓存重读池文件。',
      params: { options: optionsParam('runtimes 开关: refresh(布尔, 绕过缓存重读)', 'runtimes') },
      run: async (args, { signal, sessionId }) => {
        const options = optionsOf(args.options, ['refresh'])
        return await ports.runRuntimes({ signal, sessionId, refresh: flagOf(options, 'refresh') })
      },
    },
  }
  return actions
}

// options 的每一处声明都带触发它的动作名(list/scan/runtimes),并集时按动作合并,
// 不让后声明的动作把前一个的开关说明覆盖掉(参数表顶层只有一格 options)
const optionsParam = (description, via) => ({
  type: 'object',
  additionalProperties: true,
  description,
  via,
})

function buildTool(actions, { text, execute }) {
  return defineTool({
    name: TOOL_NAME,
    // 默认折叠: 工具说明与参数列不常驻上下文, 需要时调 action=help
    deferLoading: true,
    description: text,
    parameters: parametersOf(actions),
    output: OPEN_OUTPUT,
    execute,
  })
}

// help 的答案由动作表与取并集后的参数表派生,不手写第二份
function helpOf(actions) {
  const all = parametersOf(actions)
  // 每格 options 的说明压成动作级的一句话,不再带上触发它的动作名前缀
  const optionsFields = Object.entries(actions)
    .filter(([, entry]) => entry.params.options !== undefined)
    .map(([action, entry]) => ({ action, text: entry.params.options.description.replace(/^\S+ 开关: /u, '') }))
  return {
    tool: TOOL_NAME,
    parameters: Object.fromEntries(Object.entries(all).map(([key, spec]) => [key, {
      type: spec.type,
      ...(spec.required === true ? { required: true } : {}),
      ...(spec.enum === undefined ? {} : { enum: spec.enum }),
      description: key === 'options' ? optionsFields.map((entry) => `${entry.action}: ${entry.text}`).join(' | ') : spec.description ?? '',
    }])),
    actions: Object.entries(actions)
      .filter(([action]) => action !== 'help')
      .map(([action, entry]) => ({
        action,
        description: entry.description,
        params: Object.entries(entry.params).map(([key, spec]) => ({
          name: key,
          type: spec.type,
          description: key === 'options' ? spec.description.replace(/^\S+ 开关: /u, '') : spec.description ?? '',
        })),
      })),
    note: '参数固定 action/id/limit/query/options: id 是目标(start 用 configId, stop/log 用 runId), query 走 URL 查询串放条件, options 放动作开关; 用不到的省略即可, 写错字段会报 INVALID_ARGUMENT。',
  }
}

/**
 * 注册工具。服务缺失或形状不匹配时打日志返回,不抛错。
 * @returns 注销函数;未注册时返回空函数
 */
export function registerToolFace(ctx, face) {
  const service = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (typeof service?.register !== 'function') {
    console.warn('[run-dashboard] 宿主缺 tools 服务(tools.register), Agent 工具面不注册')
    return () => {}
  }
  const disposers = []
  try {
    for (const definition of face.tools) disposers.push(service.register(definition))
  } catch (error) {
    // 注册中途失败:把已经注册的撤掉,不留半套工具面
    for (const dispose of disposers) {
      try { dispose() } catch { /* 回滚失败只影响残留,不影响插件装载 */ }
    }
    console.warn(`[run-dashboard] Agent 工具注册失败, 工具面停用: ${String(error && error.message || error)}`)
    return () => {}
  }
  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 注销失败不影响其余工具 */ }
    }
    disposers.length = 0
  }
}

/**
 * 给会话装提示段:文本在"用户消息进入收件箱"时求值,以静态串登记。
 *
 * 为什么不是提供器:宿主的装配引擎只吃静态段落文本——`PromptSection.text` 声明接受提供器,
 * 但装配直接拿它当字符串插值,函数会在 `text.indexOf` 处抛错,整个回合以 error 结束、
 * 请求根本发不出去(0.2.2-rc.5 实测)。
 * 为什么在收件箱事件里求值:`agent/inbox/inserted` 先于本回合的装配与请求发出,
 * 装配看到的就是那一刻的实例事实,不是创建会话时的快照。
 *
 * 段落注册走 agent 作用域(agent.ctx.inject),作用域注销时由宿主回收。
 *
 * @returns 注销函数(撤监听,并注销已装上的段落)
 */
export function attachSection(ctx, face, { order = SECTION_ORDER } = {}) {
  const installs = new Map()

  const warn = (message, error) => {
    try {
      ctx?.logger?.warn?.(`[run-dashboard] ${message}: ${String(error && error.message || error)}`)
    } catch { /* 日志面自身异常不得扩散 */ }
  }

  // 求值失败只告警并给空串:提示段是增强,不能让装配失败
  const evaluate = async () => {
    try {
      const state = await face.summary()
      return buildSectionText(state.runs, state)
    } catch (error) {
      warn('提示段求值失败, 本回合不注入实例摘要', error)
      return ''
    }
  }

  // 记一份当前文本,收件箱事件据此重装;并发装配只认最后一次求值
  const texts = new Map()
  const mount = (agent, text) => {
    agent.ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.section({ name: SECTION_NAME, order, text })
    })
    texts.set(agent, text)
  }

  const install = (agent) => {
    if (agent === undefined || agent === null) return
    if (installs.has(agent)) return
    if (typeof agent.ctx?.inject !== 'function') return
    installs.set(agent, true)
    void evaluate().then((text) => {
      if (!installs.has(agent)) return
      try {
        mount(agent, text)
      } catch (error) {
        warn('提示段注册失败', error)
      }
    }).catch((error) => warn('提示段注册失败', error))
  }

  const offCreated = typeof ctx?.on === 'function'
    ? ctx.on('agent/created', ({ agent }) => { install(agent) }, { global: true })
    : () => {}

  // 新一轮消息:先按那一刻的事实重装,再让本回合装配
  const offInserted = typeof ctx?.on === 'function'
    ? ctx.on('agent/inbox/inserted', ({ agent }) => {
        if (!installs.has(agent)) return
        void evaluate().then((text) => {
          if (!installs.has(agent) || texts.get(agent) === text) return
          try {
            mount(agent, text)
          } catch (error) {
            warn('提示段刷新失败', error)
          }
        }).catch((error) => warn('提示段刷新失败', error))
      }, { global: true })
    : () => {}

  // 监听器只覆盖之后创建的会话:已经活着的会话补装一次
  const existing = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
  if (typeof existing?.list === 'function') {
    try {
      for (const agent of existing.list()) install(agent)
    } catch (error) {
      warn('存量会话补装提示段失败', error)
    }
  }

  return () => {
    try { offCreated?.() } catch { /* 已失效的监听器不影响清理 */ }
    try { offInserted?.() } catch { /* 同上 */ }
    // 段落随 agent 作用域活到作用域注销:这里只撤监听,不逐个 dispose
    installs.clear()
    texts.clear()
  }
}
