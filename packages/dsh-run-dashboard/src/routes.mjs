// 运行看板 REST 面。所有处理器由 index.js 用 withRouteGate 包一层,闸门在首行;
// 这里只做路由分发与形状收敛,不重复实现闸门。
//
// 传输面只有两半(M3-TRANSPORT):
//   日志与状态的增量走 bus(页级单连接多路复用),见 lib/broadcast.mjs;
//   断线补齐走 REST 的 `GET /runs/:id/log?since=<byte>`,游标与 bus 帧同一坐标。
// SSE 已废弃:HTTP/1.1 下每条 SSE 独占一个连接槽,浏览器同源并发有限,服务一多就排不上队。
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { spawn } from 'node:child_process'

import { checkWorkingDirectory } from './lib/registry.mjs'
import { expandCommandSpec, expandEnv, expandVars } from './lib/vars.mjs'
import { configPath, CONFIG_VERSION, loadConfigs, saveConfigs } from './lib/config.mjs'
import {
  buildEnvironmentLaunch,
  isRemoteKind,
  listImages,
  listWslDistros,
  normalizeEnvironment,
  probeAvailability,
  probeContainerTools,
  PROBE_TIMEOUT_MS,
  testRemoteHosts,
  WSLC_BIN,
  DOCKER_BIN,
} from './lib/environment.mjs'
import { anchorSuggestion, scanProject, toConfiguration } from './lib/scan.mjs'
import { directoryProbe, probeFile, RUN_FILE_ROUTE, runSpecOf } from './lib/fileaction.mjs'
import { createSettingsStore, DEFAULT_SETTINGS, SETTINGS_LIMITS } from './lib/settings.mjs'

export const API_PREFIX = '/api/run-dashboard'
export const ROUTES = Object.freeze({
  health: `${API_PREFIX}/health`,
  runs: `${API_PREFIX}/runs`,
  configs: `${API_PREFIX}/configs`,
  runtimes: `${API_PREFIX}/runtimes`,
  scan: `${API_PREFIX}/scan`,
  settings: `${API_PREFIX}/settings`,
  history: `${API_PREFIX}/runs/history`,
  environments: `${API_PREFIX}/environments`,
})
// 运行当前文件:代码详情页按钮一次点击即一条实例(M8)
export const RUN_FILE_PATH = RUN_FILE_ROUTE
// 文件级启动的配置 id:瞬时配置不进配置文件,id 只用于实例归属(停止/日志/并排窗都按它找)
export const FILE_CONFIG_PREFIX = 'file'
// 单次扫描的候选工程数可被请求压低(大仓库只想看浅层),但不可抬高边界。
// 配额数的是工程目录,不是文件:噪声文件再多也不会挤掉后面的工程
export const SCAN_LIMIT_MIN = 50
export const SCAN_LIMIT_MAX = 2000
// 单次 REST 日志补齐的字节上限:一次拉全量会把浏览器与环形缓冲一起拖住,
// 客户端按 cursor 继续拉下一页,直到 text 为空
export const LOG_PAGE_BYTES = 256 * 1024
export const BODY_LIMIT_BYTES = 64 * 1024
// 容器工具链探测结果的缓存窗口:每次启动都重探会让 --version 变成启动路径上的固定开销
export const AVAILABILITY_TTL_MS = 30 * 1000
export const TOOLS_TIMEOUT_MS = PROBE_TIMEOUT_MS

// 工具面转调 REST 时带上发起会话的 id(见 lib/toolface.mjs 的 SESSION_HEADER):
// 工具调用发生在某个会话里,扫描/配置/启动都必须锚到那个会话的工作区。
// 浏览器请求不带这个头,按"最近活跃会话"解析。
const SESSION_HEADER = 'x-dsh-session-id'
const sessionIdOf = (req) => {
  const raw = req?.headers?.[SESSION_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

const sendJson = (res, status, payload) => {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

const fail = (res, error, status = 400) => sendJson(res, status, { ok: false, error })

export async function readJsonBody(req, limit = BODY_LIMIT_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return { error: { code: 'request/too-large', message: `请求体超过 ${limit} 字节` } }
    chunks.push(chunk)
  }
  if (size === 0) return { value: {} }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch (error) {
    return { error: { code: 'request/json', message: `请求体不是合法 JSON: ${String(error && error.message || error)}` } }
  }
}

// /runs/:id 与 /runs/:id/<action>;id 可能含 # 与 :(配置 id 允许),按段切。
// /runs/file 是保留形状:它比任何实例 id 都短且固定,先认它,否则会被当成 id 为 file 的实例
// 非法百分号编码(乱码 URL、%ZZ)解析不成 id,一律按"没有这个实例"处理,不能抛到路由层
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

function matchRunPath(pathname) {
  if (pathname === ROUTES.runs) return { kind: 'collection' }
  if (pathname === RUN_FILE_ROUTE) return { kind: 'file' }
  if (!pathname.startsWith(`${ROUTES.runs}/`)) return null
  const segments = pathname.slice(ROUTES.runs.length + 1).split('/')
  if (segments.length === 1 && segments[0] !== '') {
    const runId = decodeSegment(segments[0])
    return runId === null ? { kind: 'item', runId: null } : { kind: 'item', runId }
  }
  if (segments.length === 2 && segments[0] !== '') {
    const runId = decodeSegment(segments[0])
    return runId === null ? { kind: segments[1], runId: null } : { kind: segments[1], runId }
  }
  return null
}

const expandContext = (config, fallback) => ({
  workspace: fallback.workspace,
  userHome: fallback.userHome,
  mainClass: config.mainClass,
  env: process.env,
})

/**
 * @param options - `{ ctx, registry, configs, runtimes, dataDir, platform, environmentOf, settingsFile,
 *   defaults, maxConcurrent, instanceLimit, logger }`
 *   runtimes 是可选的运行库池(createRuntimePool 的返回);缺失时 /runtimes 回 503。
 *   environmentOf 由宿主注入,每次请求现解析当前会话工作区;工作区不再是建期快照,
 *   因此扫描、配置读写、启动全都跟随当下打开的会话。缺省时回落到进程启动目录(纯测试)。
 *   defaults 是设置文件缺失/字段非法时的回退值;maxConcurrent / instanceLimit 是注册表建期拿到的生效值,
 *   只用于回报 active 与 applied(两者不等说明落盘值尚未在运行期生效)。
 *   onSettingsChanged(settings) 由宿主注入:落盘成功后换表,返回 `{ ok }` 或 `{ ok:false, error }`。
 */
export function createRouter({
  ctx,
  registry,
  configs,
  runtimes = null,
  dataDir,
  platform = process.platform,
  environmentOf = null,
  settingsFile,
  // 调用方可以只给一部分默认值:缺的字段按 SETTINGS_LIMITS 补齐,不能让整份回报漏字段
  defaults: injectedDefaults = {},
  maxConcurrent = injectedDefaults.maxConcurrent ?? DEFAULT_SETTINGS.maxConcurrent,
  instanceLimit = injectedDefaults.instanceLimit ?? DEFAULT_SETTINGS.instanceLimit,
  onSettingsChanged = null,
  // 容器工具链探测与镜像清单都经这个 spawn(测试注入桩,生产为 child_process.spawn)
  spawnImpl = null,
  logger = console,
}) {
  const defaults = { ...DEFAULT_SETTINGS, ...injectedDefaults }
  const userHome = homedir()
  // 设置存储与注册表共用同一个数据目录;显式 settingsFile 由测试注入。
  // defaults 在这里传下去:文件缺失或字段非法时回落到调用方给的默认值,而不是常量
  const settingsStore = createSettingsStore({ dataDir, file: settingsFile, defaults, logger })

  // 工作区每次现解析:同一次请求内只解析一次,扫描、校验与启动看到同一个目录。
  // 解析不到时不拿别的目录顶替: 配置与扫描都按工作区落盘, 顶替等于把用户没打开的目录当成工程目录
  const environmentNow = async (sessionId = null) => {
    if (typeof environmentOf !== 'function') {
      return { ok: false, cwd: null, workspaceSource: null, workspaceReason: '未注入工作区解析器', shell: null, sessionId }
    }
    return await environmentOf({ sessionId })
  }

  // 需要工作区的请求统一先过这道: 拿不到就 409 并说清原因, 不继续往下走
  const requireEnvironment = async (res, sessionId = null) => {
    const resolved = await environmentNow(sessionId)
    if (resolved.ok !== true) {
      fail(res, { code: 'workspace/unavailable', message: `取不到当前会话的工作区, 运行看板停用: ${resolved.workspaceReason ?? '未知原因'}` }, 409)
      return null
    }
    return resolved
  }

  const resolveCwd = (raw, context) => {
    const expanded = expandVars(raw ?? '${workspace}', context)
    return isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded)
  }

  async function handleHealth(res, sessionId = null) {
    const capabilities = configs.capabilities()
    const resolved = await environmentNow(sessionId)
    // 健康查询本身要能回答"为什么不能跑":工作区缺失时如实回 200 + workspace=null,
    // 而不是给一个假目录让 UI 以为可用
    const usable = resolved.ok === true
    sendJson(res, 200, {
      ok: true,
      plugin: '@mzzsfy/dsh-run-dashboard',
      phase: 'execution',
      platform,
      dataDir,
      workspace: resolved.cwd,
      workspaceSource: resolved.workspaceSource,
      workspaceReason: resolved.workspaceReason,
      defaultShell: configs.defaultShell(),
      capabilities,
      // 能不能跑要看两件事: 宿主有终端能力, 且当前会话有工作区。缺一不可, 否则 UI 会以为可用
      enabled: capabilities.spawnTerminal && usable,
      concurrency: registry.concurrency(),
      runs: registry.list(),
      // 工作区配置位置随当前会话走;响应里带上,UI 与排障不用再猜是哪个文件
      configFile: usable ? configPath(resolved.cwd) : null,
    })
  }

  async function handleStart(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const configId = body.value?.configId
    if (typeof configId !== 'string' || configId === '') {
      return fail(res, { code: 'request/config-id', message: 'configId 必须是非空字符串' })
    }
    // 先定工作区,再按它读配置:配置 id 只在当前会话的工作区里有意义
    const resolved = await requireEnvironment(res, sessionIdOf(req))
    if (resolved === null) return
    const loaded = await loadConfigs(resolved.cwd, { platform })
    if (!loaded.ok) return fail(res, loaded.error)
    const config = loaded.value.configurations.find((entry) => entry.id === configId)
    if (config === undefined) {
      return fail(res, { code: 'config/not-found', message: `配置不存在: ${configId}` }, 404)
    }
    // 启动语义按"当下打开的工作区":${workspace} 展开、相对 cwd 解析、编译计划都锚在这里。
    // 实例一旦入队,registry 就冻结它的 spec/cwd/env,之后切换工作区不影响已提交的实例
    return startFromConfiguration(req, res, config, { instanceLimit: config.instanceLimit, workspace: resolved.cwd })
  }

  /**
   * 从一条配置(已声明或瞬时生成)走完启动:运行库解析 → 变量展开 → cwd 校验 → 编译计划 → 注册表。
   * 两条入口共用这一段,启动语义只写一份。
   * @param overrides - `{ instanceLimit }`:瞬时配置不进配置文件,实例上限只能由调用方给
   */
  async function startFromConfiguration(req, res, config, { instanceLimit, workspace } = {}) {
    const context = expandContext(config, { workspace, userHome })
    // 运行库按 id 解析,解析不到就是拒绝理由——绝不回落 PATH
    let runtime
    if (config.runtime !== undefined && config.runtime !== null) {
      if (runtimes === null) {
        return fail(res, { code: 'runtime/unavailable', message: '宿主未装配运行库池, 无法解析 runtime' }, 503)
      }
      const resolved = await runtimes.resolve(config.runtime)
      if (!resolved.ok) return fail(res, resolved.error, resolved.error.code === 'runtime/not-found' ? 404 : 400)
      runtime = resolved.value
    }
    const spec = expandCommandSpec(config.run, context)
    // 运行环境:缺省 local 时下面是完全原有的路径;容器环境与 wsl-bare 另走一段(路径语义与可用性都不同)
    const environment = normalizeEnvironment(config.environment, context)
    const cwd = resolveCwd(config.cwd, context)
    const cwdCheck = await checkWorkingDirectory(cwd)
    if (!cwdCheck.ok) return fail(res, cwdCheck.error)
    // 编译段与运行段同一套变量展开、同一套 cwd 解析;build.cwd 缺省时跟随配置 cwd。
    // 编译段与启动前任务恒在宿主本地执行:它们处理的是宿主上的源码与产物
    const build = await buildPlanOf(config, context, userHome, cwd)
    if (build.error !== undefined) return fail(res, build.error)
    const before = await beforeRunPlansOf(config, context, userHome, cwd)
    if (before.error !== undefined) return fail(res, before.error)
    // 运行库池只注入子进程 env:配置里声明的 env 优先,池给的是底座
    const env = { ...(runtime?.env ?? {}), ...expandEnv(config.env, context) }
    if (isRemoteKind(environment.kind)) {
      // 容器路径映射要的是"宿主上真实存在的目录":配置 cwd 不在当前工作区下也照样映射。
      // 裸机 run 还要一份发行版清单:声明了不存在的发行版必须在启动前拒绝,而不是让 wsl 自己报错
      const probe = buildEnvironmentLaunch(environment, spec, {
        platform,
        workspace,
        env,
        available: await availableOf(),
      })
      if (probe.error !== undefined) return fail(res, probe.error, probe.error.code === 'runtime/unavailable' ? 503 : 400)
    }
    const result = await registry.startRun({
      config,
      spec,
      cwd,
      env,
      environment,
      available: isRemoteKind(environment.kind) ? await availableOf() : null,
      runtime,
      build: build.plan,
      before: before.plans,
      instanceLimit,
    })
    if (result.error !== undefined) return fail(res, result.error, 400)
    // 排队中的实例不是错误:201 + run.state='queued' + position,客户端据此显示"排队中"
    return sendJson(res, 201, { ok: true, run: result.run, queued: result.queued === true, position: result.position ?? 0 })
  }

  // 运行环境可用性:每次启动现探测一次(缓存 30s),缺失时由 environment.mjs 给出"装什么"的提示。
  // 发行版清单随探测一起取:裸机 run 声明了发行版就必须在册
  let availabilityCache = { at: 0, value: null }
  const availableOf = async () => {
    const now = Date.now()
    if (availabilityCache.value !== null && now - availabilityCache.at < AVAILABILITY_TTL_MS) return availabilityCache.value
    const value = await probeAvailability({ spawnImpl: spawnImpl ?? spawn, platform, timeoutMs: TOOLS_TIMEOUT_MS })
    availabilityCache = { at: now, value }
    return value
  }

  /**
   * 项目给该文件所在工程声明过的编译产物。判定只有一条硬规则:该条配置的 cwd 是文件的
   * 所在目录或它的上级(工程根包住这个文件),且有 build.outputs。命不中就返回 undefined,
   * 交给目录探测;实测优先于猜测,声明优先于探测。
   */
  const declaredCompiledDir = (configurations, directory, workspace) => {
    const roots = configurations
      .filter((entry) => Array.isArray(entry.build?.outputs) && typeof entry.build.outputs[0] === 'string' && entry.build.outputs[0] !== '')
      .map((entry) => ({ outputs: entry.build.outputs, cwd: resolveCwd(entry.cwd, { workspace, userHome }) }))
      // 目录越深越贴合:多层嵌套的工程取最靠近文件的那个根
      .sort((left, right) => right.cwd.split(/[\\/]/u).length - left.cwd.split(/[\\/]/u).length)
    return roots.find((entry) => isSameOrAbove(entry.cwd, directory))?.outputs[0]
  }

  // a 是不是 b 本身或 b 的上级目录(按目录段比较,不做字符串前缀)
  const isSameOrAbove = (ancestor, descendant) => {
    const from = ancestor.replace(/\\/gu, '/').replace(/\/+$/u, '')
    const to = descendant.replace(/\\/gu, '/').replace(/\/+$/u, '')
    if (from === to) return true
    // windows 盘符大小写不敏感,其余段逐字比较
    return to.toLowerCase().startsWith(`${from.toLowerCase()}/`)
  }

  /**
   * POST /runs/file:运行详情页正在看的那个文件(DESIGN 3.7 / D2)。
   * 语言从扩展名判定,命令从工作目录投影推导,配置只活在这条请求里,不落盘。
   * 文件本机不可见(别处的绝对路径或宿主映射)时仍放行:能不能跑由 PTY 的结果说,
   * 只有"确实存在且不是普通文件"才在入口拒绝。
   * @param probeFn - 文件探测(默认真实 stat),测试注入
   */
  async function handleRunFile(req, res, probeFn = probeFile) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const absolutePath = body.value?.absolutePath
    const probe = await probeFn(absolutePath)
    if (!probe.ok) return fail(res, probe.error)
    if (probe.kind === 'directory') return fail(res, { code: 'file/not-file', message: `不是文件, 是目录: ${absolutePath}` })
    if (probe.kind === 'other') return fail(res, { code: 'file/not-file', message: `不是普通文件: ${absolutePath}` })
    // 当前工作区只解析一次:工程内声明的编译产物与命令投影看到同一个目录
    const resolved = await requireEnvironment(res, sessionIdOf(req))
    if (resolved === null) return
    // 工程内配置过的编译产物优先于目录探测:编译根写在配置里,探测只看得到默认位置
    const loaded = await loadConfigs(resolved.cwd, { platform })
    const declared = loaded.ok ? declaredCompiledDir(loaded.value.configurations, probe.directory, resolved.cwd) : undefined
    const spec = await runSpecOf(absolutePath, { workspace: resolved.cwd, classpath: declared, isDirectory: directoryProbe(probe.directory) })
    if (!spec.ok) return fail(res, spec.error)
    const config = {
      // 瞬时配置不进配置文件,id 只用于实例归属(停止、日志、并排窗都按 configId 找)
      id: `${FILE_CONFIG_PREFIX}:${spec.value.name}`,
      name: spec.value.name,
      type: spec.value.type,
      ...(spec.value.mainClass === undefined ? {} : { mainClass: spec.value.mainClass }),
      cwd: probe.directory,
      run: spec.value.run,
    }
    // 瞬时配置的实例上限恒为 1:同一个文件再点一次是"先停再启",不叠加常驻进程
    return startFromConfiguration(req, res, config, { instanceLimit: 1, workspace: resolved.cwd })
  }

  /**
   * 编译计划:命令描述 + cwd + 超时。没声明 build 的配置返回 null 计划(直接进 starting)。
   * 命令形态与 run 一致({ command, args[] } 或 { shellCommand }),由 runner 统一走 buildLaunch。
   */
  async function buildPlanOf(config, context, home, fallbackCwd) {
    const raw = config.build
    if (raw === null || raw === undefined) return { plan: null }
    const plan = await phasePlanOf(raw, context, home, fallbackCwd, 'build')
    if (plan.error !== undefined) return plan
    return { plan: { ...plan.plan, outputs: [...(raw.outputs ?? [])] } }
  }

  // 一段准备命令(编译段 / 启动前任务)的计划:命令展开 + cwd 解析 + 目录校验都与 build 同一套,
  // 差别只在错误码前缀与产物字段——不写第二份规则
  async function phasePlanOf(raw, context, home, fallbackCwd, label) {
    const spec = expandCommandSpec(
      raw.shellCommand === undefined ? { command: raw.command, args: raw.args ?? [] } : { shellCommand: raw.shellCommand },
      context,
    )
    const cwd = raw.cwd === undefined ? fallbackCwd : resolveCwd(raw.cwd, { ...context, userHome: home })
    const cwdCheck = await checkWorkingDirectory(cwd)
    if (!cwdCheck.ok) {
      const name = label === 'build' ? '编译' : '启动前任务'
      return { error: { ...cwdCheck.error, code: `config/${label}-cwd`, message: `${name}目录不可用: ${cwdCheck.error.message}` } }
    }
    return {
      plan: {
        spec,
        cwd,
        timeoutMs: raw.timeoutMs ?? undefined,
        commandLine: raw.shellCommand ?? null,
        command: raw.command ?? null,
        shellCommand: raw.shellCommand ?? null,
      },
    }
  }

  /**
   * 启动前任务计划(IDEA Before launch tasks):按声明顺序串行执行,全部排在编译之前。
   * 单条失败是否放行由该条的 continueOnError 决定;目录不可用在启动入口就拒绝,
   * 不能让一条注定跑不起来的任务把实例拖进 building 再失败。
   */
  async function beforeRunPlansOf(config, context, home, fallbackCwd) {
    const tasks = Array.isArray(config.beforeRun) ? config.beforeRun : []
    const plans = []
    for (const [index, raw] of tasks.entries()) {
      const resolved = await phasePlanOf(raw, context, home, fallbackCwd, 'before-run')
      if (resolved.error !== undefined) {
        return { error: { ...resolved.error, message: `第 ${index + 1} 条启动前任务: ${resolved.error.message}` } }
      }
      plans.push({ ...resolved.plan, continueOnError: raw.continueOnError === true, name: raw.name ?? null })
    }
    return { plans }
  }

  async function handleStop(res, runId) {
    const result = await registry.stopRun(runId)
    if (result.error !== undefined) return fail(res, result.error, result.error.code === 'registry/not-found' ? 404 : 409)
    return sendJson(res, 200, {
      ok: true,
      run: result.run,
      alreadyStopped: result.alreadyStopped === true,
      dequeued: result.dequeued === true,
    })
  }

  async function handleCollection(res, url, sessionId = null) {
    const grouped = url.searchParams.get('group') === 'config'
    const resolved = await requireEnvironment(res, sessionId)
    if (resolved === null) return
    const base = {
      ok: true,
      runs: registry.list(),
      dataDir,
      workspace: resolved.cwd,
      workspaceSource: resolved.workspaceSource,
      configFile: configPath(resolved.cwd),
      concurrency: registry.concurrency(),
    }
    if (!grouped) return sendJson(res, 200, base)
    return sendJson(res, 200, { ...base, ...registry.grouped() })
  }

  // 断线补齐:返回从 since 起的字节区间与区间终点 to。
  // to 就是下一页的 since——客户端把这个数原样当本地游标继续拉,不重不漏;
  // hasMore 表示后面还有内容没拉完(单页上限 LOG_PAGE_BYTES)。
  // 与 bus 帧共用 registry.readPage:同一个游标坐标,两条路径能无缝拼接。
  function handleLog(res, runId, since) {
    const page = registry.readPage(runId, since, LOG_PAGE_BYTES)
    if (page === undefined) return fail(res, { code: 'registry/not-found', message: `实例不存在: ${runId}` }, 404)
    sendJson(res, 200, {
      ok: true,
      id: runId,
      state: page.state,
      logFile: page.logFile,
      // 帧形状与 bus 日志帧一致:客户端两条路径只写一份处理。
      // from 用页的真实起点(可能比请求的 since 更靠后,因为只发完整行),
      // 文本字节数因此恒等于 to-from。
      from: page.from,
      to: page.nextOffset,
      text: page.text,
      lossy: page.lossy === true,
      hasMore: page.hasMore === true,
    })
  }

  async function handleConfigs(res, sessionId = null) {
    const resolved = await requireEnvironment(res, sessionId)
    if (resolved === null) return
    const loaded = await loadConfigs(resolved.cwd, { platform })
    if (!loaded.ok) return fail(res, loaded.error)
    sendJson(res, 200, {
      ok: true,
      ...loaded.value,
      path: loaded.path,
      exists: loaded.exists,
      workspace: resolved.cwd,
      workspaceSource: resolved.workspaceSource,
    })
  }

  // ---- 单条配置的增删改(IDEA Run Configuration 的同构面) ----
  // 三条写路径共用同一条:读整份 → 改一条 → 同一份校验 → 原子落盘。
  // 校验永远在 saveConfigs 里做一次(它是唯一入口),这里只负责"哪一条该变成什么"。
  const configurationIdOf = (pathname) => {
    if (!pathname.startsWith(`${ROUTES.configs}/`)) return null
    const tail = pathname.slice(ROUTES.configs.length + 1)
    if (tail === '' || tail.includes('/')) return null
    return decodeSegment(tail)
  }

  // 读整份配置。读的工作区必须原样带到写:读 A 写的却是 B,就会把 B 的配置冲掉
  const readDocument = async (sessionId = null) => {
    const resolved = await environmentNow(sessionId)
    if (resolved.ok !== true) return { error: { code: 'workspace/unavailable', message: `取不到当前会话的工作区: ${resolved.workspaceReason ?? '未知原因'}` }, status: 409 }
    const loaded = await loadConfigs(resolved.cwd, { platform })
    if (!loaded.ok) return { error: loaded.error, status: 400 }
    return { document: loaded.value, path: loaded.path, workspace: resolved.cwd, platform }
  }

  async function handleConfigCreate(req, res, payload) {
    const entry = payload?.configuration ? payload.configuration : null
    if (entry === null || typeof entry !== 'object') {
      return fail(res, { code: 'request/configuration', message: '请求体须为 { configuration: {...} }' })
    }
    const current = await readDocument(sessionIdOf(req))
    if (current.error !== undefined) return fail(res, current.error, current.status)
    const configurations = current.document.configurations
    if (configurations.some((existing) => existing.id === entry.id)) {
      return fail(res, { code: 'config/duplicate', message: `配置已存在: ${entry.id}` }, 409)
    }
    const saved = await saveConfigs(current.workspace, { version: CONFIG_VERSION, configurations: [...configurations, entry] }, { platform })
    if (!saved.ok) return fail(res, saved.error)
    const created = saved.value.configurations.find((item) => item.id === entry.id)
    return sendJson(res, 201, { ok: true, configuration: created, ...saved.value, path: saved.path })
  }

  // 改:按 id 定位,请求体是新的完整配置。允许换 id(等于重命名主键),
  // 但换到的 id 与其他配置撞车时整批拒绝——配置 id 是运行时归属键,不能有两份
  async function handleConfigUpdate(req, res, configId) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const entry = body.value?.configuration
    if (entry === null || typeof entry !== 'object') {
      return fail(res, { code: 'request/configuration', message: '请求体须为 { configuration: {...} }' })
    }
    const current = await readDocument(sessionIdOf(req))
    if (current.error !== undefined) return fail(res, current.error, current.status)
    const configurations = current.document.configurations
    const index = configurations.findIndex((existing) => existing.id === configId)
    if (index < 0) return fail(res, { code: 'config/not-found', message: `配置不存在: ${configId}` }, 404)
    const taken = entry.id !== configId && configurations.some((existing) => existing.id === entry.id)
    if (taken) return fail(res, { code: 'config/duplicate', message: `配置已存在: ${entry.id}` }, 409)
    const next = configurations.slice()
    next[index] = entry
    const saved = await saveConfigs(current.workspace, { version: CONFIG_VERSION, configurations: next }, { platform })
    if (!saved.ok) return fail(res, saved.error)
    const updated = saved.value.configurations[index]
    return sendJson(res, 200, { ok: true, configuration: updated, ...saved.value, path: saved.path, previousId: configId })
  }

  async function handleConfigDelete(req, res, configId) {
    const current = await readDocument(sessionIdOf(req))
    if (current.error !== undefined) return fail(res, current.error, current.status)
    const configurations = current.document.configurations
    const remaining = configurations.filter((existing) => existing.id !== configId)
    if (remaining.length === configurations.length) {
      return fail(res, { code: 'config/not-found', message: `配置不存在: ${configId}` }, 404)
    }
    const saved = await saveConfigs(current.workspace, { version: CONFIG_VERSION, configurations: remaining }, { platform })
    if (!saved.ok) return fail(res, saved.error)
    return sendJson(res, 200, { ok: true, id: configId, ...saved.value, path: saved.path })
  }

  // 复制:同一份配置换一个不冲突的 id 与名字后缀,内容原样(含 build / beforeRun / env)
  async function handleConfigDuplicate(req, res, configId) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const current = await readDocument(sessionIdOf(req))
    if (current.error !== undefined) return fail(res, current.error, current.status)
    const configurations = current.document.configurations
    const source = configurations.find((existing) => existing.id === configId)
    if (source === undefined) return fail(res, { code: 'config/not-found', message: `配置不存在: ${configId}` }, 404)
    const known = new Set(configurations.map((existing) => existing.id))
    const stem = source.id.replace(/-copy\d*$/u, '')
    let id = `${stem}-copy`
    for (let n = 2; known.has(id); n += 1) id = `${stem}-copy${n}`
    const name = `${source.name ?? source.id} (副本${id === `${stem}-copy` ? '' : ` ${id.slice(stem.length + 5)}`})`
    const copy = { ...source, id, name }
    const saved = await saveConfigs(current.workspace, { version: CONFIG_VERSION, configurations: [...configurations, copy] }, { platform })
    if (!saved.ok) return fail(res, saved.error)
    const created = saved.value.configurations.find((item) => item.id === id)
    return sendJson(res, 201, { ok: true, configuration: created, from: configId, ...saved.value, path: saved.path })
  }

  // 扫描只读:不改工作区、不落配置。勾选与落盘走 POST /configs
  async function handleScan(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const value = body.value ?? {}
    // 扫描根锚到当前会话的工作区:切工作区后扫描自然跟到新目录,不用重启插件
    const resolved = await requireEnvironment(res, sessionIdOf(req))
    if (resolved === null) return
    const workspace = resolved.cwd
    const target = typeof value.workspace === 'string' && value.workspace.trim() !== ''
      ? resolve(workspace, expandVars(value.workspace, { workspace, userHome }))
      : workspace
    const cwdCheck = await checkWorkingDirectory(target)
    if (!cwdCheck.ok) return fail(res, { ...cwdCheck.error, code: 'scan/workspace' })
    const maxProjects = Number.isInteger(value.maxProjects)
      ? Math.min(SCAN_LIMIT_MAX, Math.max(SCAN_LIMIT_MIN, value.maxProjects))
      : SCAN_LIMIT_MAX
    const maxDepth = Number.isInteger(value.maxDepth) ? Math.min(8, Math.max(1, value.maxDepth)) : undefined
    const scanned = await scanProject(target, { maxProjects, ...(maxDepth === undefined ? {} : { maxDepth }) })
    const loaded = await loadConfigs(workspace, { platform })
    if (!loaded.ok) return fail(res, loaded.error)
    // 同名不覆盖:已存在的 id 在建议列表里标出来,UI 默认不勾,落盘时也再拦一次。
    // 目录一律锚到运行看板的工作目录:扫描根可能是任意子目录,而配置里的 ${workspace} 是工作目录
    const existing = new Set(loaded.value.configurations.map((entry) => entry.id))
    const suggestions = scanned.suggestions
      .map((entry) => anchorSuggestion(entry, workspace))
      .map((entry) => ({ ...entry, exists: existing.has(entry.id) }))
    return sendJson(res, 200, {
      ok: true,
      ...scanned,
      suggestions,
      workspace,
      workspaceSource: resolved.workspaceSource,
      configFile: configPath(workspace),
      existing: [...existing],
    })
  }

  /**
   * 落盘配置。两种形状:
   *   { suggestions: [...] } —— 扫描结果勾选后写入,同名不跳过(整批拒绝,不半写);
   *   { document }           —— 整份替换(REST 层的配置编辑)。
   * 同名不覆盖是硬约束:扫描重复执行不能把用户改过的配置冲掉。
   */
  async function handleConfigsWrite(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const value = body.value ?? {}
    // 单条新建先认:表单提交与扫描批量是同一个入口的两条分支,suggestions 分支保持原行为
    if (value.configuration !== undefined) return handleConfigCreate(req, res, body.value)
    if (value.document !== undefined) {
      const resolved = await requireEnvironment(res, sessionIdOf(req))
      if (resolved === null) return
      const saved = await saveConfigs(resolved.cwd, value.document, { platform })
      if (!saved.ok) return fail(res, saved.error)
      return sendJson(res, 200, { ok: true, ...saved.value, path: saved.path, added: [], skipped: [] })
    }
    if (!Array.isArray(value.suggestions)) {
      return fail(res, { code: 'request/suggestions', message: 'suggestions 必须是数组(或给 document 整份替换)' })
    }
    const resolved = await requireEnvironment(res, sessionIdOf(req))
    if (resolved === null) return
    const workspace = resolved.cwd
    const loaded = await loadConfigs(workspace, { platform })
    if (!loaded.ok) return fail(res, loaded.error)
    const existing = loaded.value.configurations
    const known = new Set(existing.map((entry) => entry.id))
    const added = []
    const skipped = []
    for (const item of value.suggestions) {
      const candidate = toConfiguration(anchorSuggestion(item, workspace))
      if (typeof candidate.id !== 'string') {
        return fail(res, { code: 'request/suggestions', message: '建议配置缺少 id' })
      }
      if (known.has(candidate.id)) {
        skipped.push({ id: candidate.id, reason: 'exists' })
        continue
      }
      known.add(candidate.id)
      added.push(candidate)
    }
    const saved = await saveConfigs(workspace, { version: CONFIG_VERSION, configurations: [...existing, ...added] }, { platform })
    if (!saved.ok) return fail(res, saved.error)
    return sendJson(res, added.length === 0 ? 200 : 201, {
      ok: true,
      ...saved.value,
      path: saved.path,
      added: added.map((entry) => entry.id),
      skipped,
    })
  }

  function requireRuntimes(res) {
    if (runtimes === null) {
      fail(res, { code: 'runtime/unavailable', message: '宿主未装配运行库池' }, 503)
      return null
    }
    return runtimes
  }

  async function handleRuntimes(res) {
    const pool = requireRuntimes(res)
    if (pool === null) return
    const loaded = await pool.load()
    if (!loaded.ok) return fail(res, loaded.error)
    return sendJson(res, 200, { ok: true, file: pool.file, pool: loaded.value, exists: loaded.exists !== false })
  }

  async function handleRuntimeRegister(req, res) {
    const pool = requireRuntimes(res)
    if (pool === null) return
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const result = await pool.register(body.value ?? {})
    if (!result.ok) {
      const status = result.error.code === 'runtime/duplicate' ? 409 : 400
      return fail(res, result.error, status)
    }
    return sendJson(res, 201, { ok: true, runtime: result.value, pool: result.pool, file: result.file })
  }

  // 探测:默认并入池并落盘;`?dryRun=1` 只看探测结果,不改池
  async function handleRuntimeDetect(req, res, url) {
    const pool = requireRuntimes(res)
    if (pool === null) return
    const dryRun = url.searchParams.get('dryRun') === '1'
    const method = String(req.method ?? 'GET').toUpperCase()
    if (method === 'POST') {
      const body = await readJsonBody(req)
      if (body.error !== undefined) return fail(res, body.error)
    }
    const result = await pool.detect({ save: !dryRun })
    if (!result.ok) return fail(res, result.error)
    return sendJson(res, 200, { ok: true, file: result.file, pool: result.value, detected: result.detected, added: result.added })
  }

  // 注销:按类型 + id 删掉池里的一条。已经登记成配置 runtime 的条目删掉后启动会明确报
  // runtime/not-found(不回落 PATH),所以这里只做删除,不做引用检查
  async function handleRuntimeRemove(res, kind, runtimeId) {
    const pool = requireRuntimes(res)
    if (pool === null) return
    const loaded = await pool.load()
    if (!loaded.ok) return fail(res, loaded.error)
    const entries = loaded.value[kind]
    const remaining = entries.filter((entry) => entry.id !== runtimeId)
    if (remaining.length === entries.length) {
      return fail(res, { code: 'runtime/not-found', message: `${kind} 里没有 id ${runtimeId}` }, 404)
    }
    const saved = await pool.save({ ...loaded.value, [kind]: remaining })
    if (!saved.ok) return fail(res, saved.error)
    return sendJson(res, 200, { ok: true, kind, id: runtimeId, pool: saved.value, file: pool.file })
  }

  /**
   * 设置读:注销的并发上限来自当前注册表(运行期生效值),再叠上文件里的值。
   * 注册表已按文件值建起来时两者一致;文件被手改过而宿主没重启时,报的是真正的生效值。
   */
  async function handleSettings() {
    const loaded = await settingsStore.load()
    if (!loaded.ok) return { error: loaded.error, status: 400 }
    // 生效值以注册表当下为准:换表之后这里必须立刻反映新上限,不能还报建期快照
    const active = registry.concurrency()
    const applied = active.limit === loaded.value.maxConcurrent
    return {
      value: {
        ok: true,
        settings: { ...loaded.value },
        defaults: { ...defaults },
        // 注册表闸门只有一个全局上限字段;单配置上限按本次建表值回报
        active: { maxConcurrent: active.limit, instanceLimit },
        applied,
        limits: SETTINGS_LIMITS,
        file: settingsStore.file,
        exists: loaded.exists === true,
        corrupt: loaded.corrupt === true,
      },
    }
  }

  // 写设置:部分更新,校验是"越界即拒"而不是夹取。
  // 落盘后通知调用方按新值换表;换表失败不影响这次写入(值已落盘,重启后生效)
  async function handleSettingsWrite(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const updated = await settingsStore.update(body.value ?? {})
    if (!updated.ok) return fail(res, updated.error, 400)
    let applied = maxConcurrent === updated.value.maxConcurrent && instanceLimit === updated.value.instanceLimit
    let appliedError = null
    if (!applied) {
      if (typeof onSettingsChanged === 'function') {
        const rebased = await onSettingsChanged(updated.value)
        // 换表只认显式 applied:未装配执行面时它回 applied=false,新值要等下次装配才生效
        if (rebased?.ok === true && rebased.applied !== false) applied = true
        else appliedError = rebased?.error ?? { code: 'settings/rebuild', message: '并发上限换表失败, 新值已落盘, 重启宿主后生效' }
      } else {
        // 没有换表回调(纯路由装配):如实说明落盘已成功但运行期未换
        appliedError = { code: 'settings/rebuild', message: '未装配换表回调, 新值已落盘, 重启宿主后生效' }
      }
    }
    return sendJson(res, 200, {
      ok: true,
      settings: updated.value,
      saved: updated.saved,
      defaults: { ...defaults },
      active: applied ? { maxConcurrent: updated.value.maxConcurrent, instanceLimit: updated.value.instanceLimit } : { maxConcurrent, instanceLimit },
      applied,
      ...(appliedError === null ? {} : { appliedError }),
      limits: SETTINGS_LIMITS,
      file: updated.file,
    })
  }

  // 清空运行历史:只摘终态记录(在跑与排队的不动),落盘日志保留
  async function handleHistoryClear(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const before = registry.list().length
    const result = registry.clearHistory()
    return sendJson(res, 200, { ok: true, cleared: result.cleared, kept: result.kept, before })
  }

  // ---- 运行环境(设置页「运行环境」页签) ----
  // 三个只读/探测面:工具链是否可用、某个工具的镜像清单、远程 docker 主机连通性。
  // 这里不让插件保管远程主机列表:凭据与地址属于用户资产,配置里按 kind=docker-remote 显式声明,
  // 页面只负责"测一下连通性够不够"。
  const envProbe = () => (spawnImpl ?? spawn)

  async function handleEnvironments(res) {
    const probed = await probeContainerTools({ spawnImpl: envProbe(), platform, timeoutMs: TOOLS_TIMEOUT_MS })
    // 发行版清单只读一次:设置页的"发行版"下拉与启动期的校验用的是同一份探测
    const distros = await listWslDistros(envProbe(), { platform, timeoutMs: TOOLS_TIMEOUT_MS })
    // 可用性缓存同步刷新:设置页刚看到的结论应与紧接着的启动一致
    availabilityCache = { at: Date.now(), value: await probeAvailability({ spawnImpl: envProbe(), platform, timeoutMs: TOOLS_TIMEOUT_MS }) }
    return sendJson(res, 200, {
      ok: true,
      platform,
      tools: probed,
      distros,
      kinds: ['local', 'wslc', 'wsl-bare', 'docker-local', 'docker-remote'],
    })
  }

  async function handleEnvironmentImages(res, url) {
    const bin = url.searchParams.get('bin') === DOCKER_BIN ? DOCKER_BIN : WSLC_BIN
    const host = url.searchParams.get('host') ?? ''
    // wslc 不读 DOCKER_HOST:带上 host 只会让人以为拉的是远程镜像
    if (bin === WSLC_BIN && host !== '') {
      return fail(res, { code: 'environment/host', message: 'wslc 不读 DOCKER_HOST, 远程镜像请用 docker 客户端查看' })
    }
    const listed = await listImages(bin, { host, spawnImpl: envProbe(), platform, timeoutMs: TOOLS_TIMEOUT_MS })
    return sendJson(res, 200, { ok: true, bin, host, ...listed })
  }

  async function handleEnvironmentTest(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const hosts = body.value?.hosts
    if (!Array.isArray(hosts) || hosts.some((host) => typeof host !== 'string' || host.trim() === '')) {
      return fail(res, { code: 'request/hosts', message: 'hosts 必须是非空字符串数组' })
    }
    const results = await testRemoteHosts(hosts, { spawnImpl: envProbe(), platform, timeoutMs: TOOLS_TIMEOUT_MS })
    return sendJson(res, 200, { ok: true, results })
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/u, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()

    if (pathname === ROUTES.health && (method === 'GET' || method === 'HEAD')) return handleHealth(res, sessionIdOf(req))
    if (pathname === ROUTES.configs) {
      if (method === 'GET') return handleConfigs(res, sessionIdOf(req))
      if (method === 'POST') return handleConfigsWrite(req, res)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    // /configs/<id>:PATCH 改、DELETE 删、POST 复制(动作在路径里,不额外造动词段)
    const configurationId = configurationIdOf(pathname)
    if (configurationId !== null) {
      if (configurationId === '') return fail(res, { code: 'request/path', message: '配置 id 不是合法的 URL 编码' })
      if (method === 'PATCH' || method === 'PUT') return handleConfigUpdate(req, res, configurationId)
      if (method === 'DELETE') return handleConfigDelete(req, res, configurationId)
      if (method === 'POST') return handleConfigDuplicate(req, res, configurationId)
      return fail(res, { code: 'request/method', message: '只能 PATCH / DELETE / POST(复制)' }, 405)
    }
    if (pathname.startsWith(`${ROUTES.configs}/`)) return fail(res, { code: 'request/path', message: '配置路径须为 /configs/<id>' })
    if (pathname === ROUTES.scan) {
      if (method === 'POST') return handleScan(req, res)
      return fail(res, { code: 'request/method', message: '扫描只接受 POST' }, 405)
    }
    if (pathname === ROUTES.runtimes) {
      if (method === 'GET') return handleRuntimes(res)
      if (method === 'POST') return handleRuntimeRegister(req, res)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    if (pathname === ROUTES.settings) {
      if (method === 'GET' || method === 'HEAD') {
        const read = await handleSettings()
        if (read.error !== undefined) return fail(res, read.error, read.status)
        return sendJson(res, 200, read.value)
      }
      if (method === 'POST') return handleSettingsWrite(req, res)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    if (pathname === ROUTES.history) {
      if (method === 'POST') return handleHistoryClear(req, res)
      return fail(res, { code: 'request/method', message: '清空历史只接受 POST' }, 405)
    }
    if (pathname === ROUTES.environments) {
      if (method === 'GET' || method === 'HEAD') return handleEnvironments(res)
      return fail(res, { code: 'request/method', message: '运行环境探测只接受 GET' }, 405)
    }
    if (pathname === `${ROUTES.environments}/images`) {
      if (method === 'GET') return handleEnvironmentImages(res, url)
      return fail(res, { code: 'request/method', message: '镜像清单只接受 GET' }, 405)
    }
    if (pathname === `${ROUTES.environments}/test`) {
      if (method === 'POST') return handleEnvironmentTest(req, res)
      return fail(res, { code: 'request/method', message: '远程主机连通性测试只接受 POST' }, 405)
    }
    if (pathname === `${ROUTES.runtimes}/detect`) {
      if (method === 'GET' || method === 'POST') return handleRuntimeDetect(req, res, url)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    if (pathname.startsWith(`${ROUTES.runtimes}/`)) {
      if (method !== 'DELETE') return fail(res, { code: 'request/method', message: '注销只接受 DELETE' }, 405)
      const segments = pathname.slice(ROUTES.runtimes.length + 1).split('/')
      // 形状固定为 <kind>/<id>:id 可能带点号与短横,允许出现在最后一段的任意位置
      if (segments.length !== 2 || segments[0] === '' || segments[1] === '') {
        return fail(res, { code: 'request/path', message: '注销路径须为 /runtimes/<kind>/<id>' })
      }
      const kind = decodeSegment(segments[0])
      const runtimeId = decodeSegment(segments[1])
      if (kind === null || runtimeId === null) return fail(res, { code: 'request/path', message: '路径不是合法的 URL 编码' })
      return handleRuntimeRemove(res, kind, runtimeId)
    }

    const matched = matchRunPath(pathname)
    if (matched !== null) {
      // 编码不合法或为空段:形状认得但没有合法 id,按实例不存在收敛,不进任何处理器
      if (matched.runId === null) return fail(res, { code: 'request/path', message: '实例 id 不是合法的 URL 编码' })
      if (matched.kind === 'collection' && method === 'GET') return handleCollection(res, url, sessionIdOf(req))
      if (matched.kind === 'collection' && method === 'POST') return handleStart(req, res)
      // /runs/file 必须先于 collection 之外的段匹配:file 形状固定,不与实例 id 抢
      if (matched.kind === 'file' && method === 'POST') return handleRunFile(req, res)
      if (matched.kind === 'item' && method === 'GET') {
        const run = registry.get(matched.runId)
        if (run === undefined) return fail(res, { code: 'registry/not-found', message: `实例不存在: ${matched.runId}` }, 404)
        return sendJson(res, 200, { ok: true, run })
      }
      if (matched.kind === 'stop' && method === 'POST') return handleStop(res, matched.runId)
      if (matched.kind === 'log') {
        if (method !== 'GET') return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
        const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
        return handleLog(res, matched.runId, Number.isFinite(since) && since >= 0 ? since : 0)
      }
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }

    logger.warn?.(`[run-dashboard] 未命中路由: ${method} ${pathname}`)
    return sendJson(res, 404, { error: '路由不存在' })
  }

  return {
    handle,
  }
}