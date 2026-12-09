// Agent 工具面:run_list / run_start / run_stop / run_log 四个工具 + 系统提示注入。
//
// 工具只做入口与形状收敛,启停与日志读页全部转调现成面:
//   run_start / run_stop / run_log 复用 routes.mjs 的同一个 createRouter(同一套校验、变量展开、
//   运行库解析与编译计划),不在这里重写一份启动逻辑;
//   run_list 走注册表的 list() 与同一份配置读取,与 REST 的 GET /runs 同一份快照。
// 因此工具面与 REST 面不会漂移:改动只会落在 registry/config/vars 一处。
//
// 失败一律返回结构化值 `{ ok: false, error: { code, message } }`,不抛裸异常:
// 工具返回值是给模型看的最终结果,抛出去会变成宿主统一的崩溃式文本,错误码就丢了。
import { defineTool } from '@deepseek-ai/dsh-tools'

// 注入的提示段落在系统提示里的位置(DESIGN 3.8 定为 130)。实测该值让段落紧随身份/人格段
// (HARNESS_IDENTITY 是 -1000)、先于全部内置工具说明(TOOL_BASH 起是 1000),符合"早于工具细则"的意图
export const SECTION_ORDER = 130
export const SECTION_NAME = 'run-dashboard:running-services'
// 单次 run_log 的字节上限:与 REST 补齐同一页大小,模型侧一页读完再按 to 续读
export const LOG_PAGE_BYTES = 256 * 1024
export const TOOL_NAMES = Object.freeze(['run_list', 'run_start', 'run_stop', 'run_log'])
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

// 工具返回值统一是对象:成功带 ok:true,失败带 ok:false 与 error
const ok = (value) => ({ ok: true, ...value })
const fail = (error) => ({ ok: false, error: normalizeError(error) })

const renderJson = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

// 输出声明的 schema 只用来校验"返回的是对象",字段细节由 render 交给模型
const OPEN_OBJECT = { type: 'object', additionalProperties: true, properties: {} }
const OPEN_OUTPUT = { schema: OPEN_OBJECT, render: renderJson }

const requireString = (value, field) => (typeof value === 'string' && value !== '' ? null : {
  code: 'tool/argument',
  message: `${field} 必须是非空字符串`,
})

/**
 * 提示段文本:当前实例摘要 + 工具映射。
 * 没有实例时只给面板与工具的一句话说明——空列表的"Running services:"对模型毫无信息量。
 */
export function buildSectionText(runs, { configFile = null, concurrency = null } = {}) {
  const list = Array.isArray(runs) ? runs : []
  const lines = ['运行看板(全局,跨会话共享)管理本机长驻服务的启动、停止与日志。']
  if (configFile !== null) lines.push(`配置来源: ${configFile}`)
  if (concurrency !== null && concurrency !== undefined) {
    lines.push(`并发名额: 运行 ${concurrency.running}/${concurrency.limit}, 排队 ${concurrency.queued}`)
  }
  if (list.length === 0) {
    lines.push('当前没有实例。需要服务时的做法: run_list 看可用配置, 再用 run_start 按 configId 启动。')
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
    lines.push('快照只代表本次会话创建的时刻: 需要最新状态时调 run_list。')
  }
  lines.push([
    '工具映射:',
    'run_list 列出全部配置与实例(状态/id/时长);',
    'run_start 按 configId 启动并返回 runId(只接受 workspace 配置里声明的 id,不接受自由命令);',
    'run_stop 按 runId 停止;',
    'run_log 按 runId 从 since 字节游标往后读日志, 返回 {runId, from, to, text, hasMore}, 继续读时把 to 传给 since。',
    '日志一页读不完就按 to 续读; 只读排障需要的那一段, 不要反复把全量日志倒进上下文。',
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
 * 把注册表快照补成 run_list 的形状:配置的完整清单 + 每个配置的实例与计数。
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

// 最近一条实例:按创建时刻取,runId 的序号不保证可比较(配置 id 里允许冒号与井号)
const latestOf = (runs) => runs.reduce((best, run) => (best === null || run.createdAt > best.createdAt ? run : best), null)

/**
 * 建工具面。返回 `{ tools, summary, dispose }`:
 *   tools   —— 四个 defineTool 定义,由调用方注册(注册权与开关注销留在入口);
 *   summary —— 当前实例摘要,提示段渲染时用它(每次装配重新读,不是启动时快照);
 *   dispose —— 丢掉路由器缓存。
 *
 * @param options - `{ registryOf, ensureRuntime, createRouter, logger }`
 *   registryOf 读当前注册表(还没建时返回 null);
 *   ensureRuntime 在建工具面时要求入口装配执行面,入口据此给出 registry/configs/router;
 *   createRouter 由入口注入,REST 面与工具面因此只有一份实现。
 */
export function createToolFace({ registryOf, ensureRuntime, createRouter, logger = console, logPageBytes = LOG_PAGE_BYTES }) {
  const warn = (message, error) => {
    logger?.warn?.(`[run-dashboard] ${message}: ${String(error && error.message || error)}`)
  }

  // 工具转调的 REST handler:入口装配出来的那个路由器,与 HTTP 面是同一个实例
  let routerCache = null
  const routerOf = async () => {
    const registry = registryOf()
    if (registry !== null && registry !== undefined && routerCache !== null && routerCache.registry === registry) {
      return routerCache.router
    }
    const execution = await ensureRuntime()
    if (execution === null || execution === undefined) return null
    routerCache = { registry: execution.registry, router: createRouter(execution) }
    return routerCache.router
  }

  // 把工具调用的结果从 HTTP 响应形状里取回来:一行 JSON,不走网络
  const callREST = async (method, path, body) => {
    const router = await routerOf()
    if (router === null) return { status: 503, body: { ok: false, error: { code: 'runner/channel', message: '运行看板执行面尚未装配' } } }
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: path,
      headers: body === undefined
        ? { host: 'tool.local' }
        // 写路由要求 JSON 且同源:工具调用不是浏览器发起的跨源请求,同源头由这里补齐
        : { host: 'tool.local', origin: 'http://tool.local', 'content-type': 'application/json' },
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
        if (chunk !== undefined && chunk !== null) this.body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        this.writableEnded = true
        return this
      },
    }
    await router.handle(req, res)
    let parsed = null
    try {
      parsed = res.body === '' ? null : JSON.parse(res.body)
    } catch {
      return { status: 500, body: { ok: false, error: { code: 'tool/response', message: '运行看板返回了非 JSON 响应' } } }
    }
    return { status: res.statusCode, body: parsed }
  }

  // 读面:注册表还没建时用空表,不为了列一张空清单去拉起执行面
  const liveRegistry = () => {
    const registry = registryOf()
    return registry ?? null
  }

  async function runList({ liveOnly = false } = {}) {
    let execution
    try {
      execution = await ensureRuntime()
    } catch (error) {
      return fail(normalizeError(error, 'runner/channel', '执行面装配失败'))
    }
    if (execution === null || execution === undefined) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
    // 装配之后再读注册表:一次列表调用之后表必然在,不会因为"先读后建"给出 null 计数
    const registry = execution.registry
    const runs = registry.list()
    const filtered = liveOnly === true ? runs.filter((run) => !isTerminalState(run.state)) : runs
    let loaded
    try {
      loaded = await execution.configs.load()
    } catch (error) {
      return fail(normalizeError(error, 'toolface/internal', '读取运行配置失败'))
    }
    if (!loaded.ok) return fail(loaded.error)
    const grouped = groupList({ configurations: loaded.value.configurations, runs: filtered })
    return ok({
      workspace: execution.workspace,
      configFile: loaded.path,
      concurrency: registry.concurrency(),
      configurations: grouped.configurations,
      runs: grouped.runs,
    })
  }

  async function runStart({ configId }) {
    const invalid = requireString(configId, 'configId')
    if (invalid !== null) return fail(invalid)
    const response = await callREST('POST', '/api/run-dashboard/runs', { configId })
    if (response.status !== 201 && response.status !== 200) {
      return { ok: false, status: response.status, error: normalizeError(response.body?.error, 'run/start-warning', '启动失败') }
    }
    const body = response.body ?? {}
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

  async function runStop({ runId }) {
    const invalid = requireString(runId, 'runId')
    if (invalid !== null) return fail(invalid)
    const response = await callREST('POST', `/api/run-dashboard/runs/${encodeURIComponent(runId)}/stop`, {})
    if (response.status !== 200) {
      return { ok: false, status: response.status, error: normalizeError(response.body?.error, 'run/stop-warning', '停止失败') }
    }
    const body = response.body ?? {}
    return ok({
      runId,
      state: body.run?.state ?? null,
      alreadyStopped: body.alreadyStopped === true,
      dequeued: body.dequeued === true,
      run: body.run ?? null,
    })
  }

  async function runLog({ runId, since = 0, limit = logPageBytes }) {
    const invalid = requireString(runId, 'runId')
    if (invalid !== null) return fail(invalid)
    const cursor = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), logPageBytes) : logPageBytes
    // 描到不存在的 runId 时,执行面可能还没装配(从没起过实例):先装配再看,别把"没建表"报成"不存在"
    let registry = liveRegistry()
    if (registry === null) {
      try {
        const execution = await ensureRuntime()
        registry = execution?.registry ?? null
      } catch (error) {
        return fail(normalizeError(error, 'runner/channel', '执行面装配失败'))
      }
    }
    if (registry === null) return fail({ code: 'runner/channel', message: '运行看板执行面尚未装配' })
    // 与 REST 的 GET /runs/:id/log 同一份形状:同一个 readPage,游标只有一个来源
    const page = registry.readPage(runId, cursor, size)
    if (page === undefined) return fail({ code: 'registry/not-found', message: `实例不存在: ${runId}` })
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
  }

  const tools = [
    defineTool({
      name: 'run_list',
      description: [
        '列出运行看板的全部配置与运行实例。',
        '返回 configurations(每个配置的 id/名称/是否在 workspace 配置里声明/该配置名下实例的计数与实例快照)与 runs(实例快照: id/configId/name/state/时长/退出码/排队位置/日志文件)。',
        'state 取值: queued/building/starting/running/stopping/stopped/failed/build_failed。',
        '想知道"现在在跑什么"或"能起哪个服务"时先调它;liveOnly=true 只看未终结的实例。',
      ].join(' '),
      parameters: {
        liveOnly: { type: 'boolean', description: '只看未终结的实例(queued/building/starting/running/stopping)' },
      },
      output: OPEN_OUTPUT,
      async execute(args) {
        return runList(args ?? {})
      },
    }),
    defineTool({
      name: 'run_start',
      description: [
        '按配置 id 启动一个服务实例,返回 runId。',
        '只接受 workspace 配置文件里已声明的 configId,不接受自由命令:要起新东西先写进配置。',
        '实例超过并发名额时进排队(queued),返回 queuePosition,名额空出后自动启动,不需要再调一次。',
        '启动是异步的:返回时进程可能还在 starting 或已 running;需要确认就用 run_list 或 run_log 复查。',
      ].join(' '),
      parameters: {
        configId: { type: 'string', required: true, description: '配置 id, 取自 run_list 的 configurations[].configId' },
      },
      output: OPEN_OUTPUT,
      async execute(args) {
        return runStart(args ?? {})
      },
    }),
    defineTool({
      name: 'run_stop',
      description: [
        '停止一个运行实例,参数是 run_start 或 run_list 给出的 runId。',
        '幂等: 已经终结的实例返回 alreadyStopped=true;还在排队的实例返回 dequeued=true。',
        '停止走阶梯信号,返回时实例已是终态。停止流程介入后的非 0 退出码不算失败。',
      ].join(' '),
      parameters: {
        runId: { type: 'string', required: true, description: '实例 id, 形如 <configId>#<seq>' },
      },
      output: OPEN_OUTPUT,
      async execute(args) {
        return runStop(args ?? {})
      },
    }),
    defineTool({
      name: 'run_log',
      description: [
        '读取一个实例的输出日志,返回 { runId, from, to, text, hasMore }。',
        'since 是字节游标: 首次读传 0 或不传,继续读时把上一次返回的 to 原样传回,不重不漏。',
        'text 是原始字节(含 ANSI 控制序列),from 是这一页真实起点(可能因整行对齐而略大于 since)。',
        'hasMore=true 表示后面还有内容,用新的 to 继续读;limit 限制单页字节数(默认 256KB,上限同默认)。',
      ].join(' '),
      parameters: {
        runId: { type: 'string', required: true, description: '实例 id, 形如 <configId>#<seq>' },
        since: { type: 'number', description: '字节游标: 从该字节位置往后读, 缺省 0(从头读)' },
        limit: { type: 'integer', description: `单页字节上限, 缺省 ${LOG_PAGE_BYTES}` },
      },
      output: OPEN_OUTPUT,
      async execute(args) {
        return runLog(args ?? {})
      },
    }),
  ]

  /**
   * 当前实例摘要,给 systemPrompt 的段落提供器用。
   * 读失败(配置损坏等)不抛:段落里说明原因即可,装配系统提示不能因为配置语法错误而失败。
   * 已经跑过实例的宿主(注册表已建)直接读,不额外拉起执行面。
   */
  const summary = async () => {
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
        const loaded = await current.configs.load()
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
    tools,
    runList,
    runStart,
    runStop,
    runLog,
    summary,
    dispose() {
      routerCache = null
    },
  }
}

/**
 * 注册四个工具。服务缺失或形状不匹配时打日志返回,不抛错。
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
