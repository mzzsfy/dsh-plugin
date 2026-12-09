// 运行看板 REST 面。所有处理器由 index.js 用 withRouteGate 包一层,闸门在首行;
// 这里只做路由分发与形状收敛,不重复实现闸门。
//
// 传输面只有两半(M3-TRANSPORT):
//   日志与状态的增量走 bus(页级单连接多路复用),见 lib/broadcast.mjs;
//   断线补齐走 REST 的 `GET /runs/:id/log?since=<byte>`,游标与 bus 帧同一坐标。
// SSE 已废弃:HTTP/1.1 下每条 SSE 独占一个连接槽,浏览器同源并发有限,服务一多就排不上队。
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import { checkWorkingDirectory } from './lib/registry.mjs'
import { expandCommandSpec, expandEnv, expandVars } from './lib/vars.mjs'
import { configPath, CONFIG_VERSION, loadConfigs, saveConfigs } from './lib/config.mjs'
import { anchorSuggestion, scanProject, toConfiguration } from './lib/scan.mjs'
import { directoryProbe, probeFile, RUN_FILE_ROUTE, runSpecOf } from './lib/fileaction.mjs'

export const API_PREFIX = '/api/run-dashboard'
export const ROUTES = Object.freeze({
  health: `${API_PREFIX}/health`,
  runs: `${API_PREFIX}/runs`,
  configs: `${API_PREFIX}/configs`,
  runtimes: `${API_PREFIX}/runtimes`,
  scan: `${API_PREFIX}/scan`,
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
 * @param options - `{ ctx, registry, configs, runtimes, dataDir, platform, workspace, logger }`
 *   runtimes 是可选的运行库池(createRuntimePool 的返回);缺失时 /runtimes 回 503。
 */
export function createRouter({
  ctx,
  registry,
  configs,
  runtimes = null,
  dataDir,
  platform = process.platform,
  workspace,
  logger = console,
}) {
  const userHome = homedir()

  const resolveCwd = (raw, context) => {
    const expanded = expandVars(raw ?? '${workspace}', context)
    return isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded)
  }

  async function handleHealth(res) {
    const capabilities = configs.capabilities()
    sendJson(res, 200, {
      ok: true,
      plugin: '@mzzsfy/dsh-run-dashboard',
      phase: 'execution',
      platform,
      dataDir,
      workspace,
      defaultShell: configs.defaultShell(),
      capabilities,
      enabled: capabilities.spawnTerminal,
      concurrency: registry.concurrency(),
      runs: registry.list(),
      // 工作区配置位置随宿主 cwd 走;响应里带上,UI 与排障不用再猜是哪个文件
      configFile: configPath(workspace),
    })
  }

  async function handleStart(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const configId = body.value?.configId
    if (typeof configId !== 'string' || configId === '') {
      return fail(res, { code: 'request/config-id', message: 'configId 必须是非空字符串' })
    }
    const loaded = await configs.load()
    if (!loaded.ok) return fail(res, loaded.error)
    const config = loaded.value.configurations.find((entry) => entry.id === configId)
    if (config === undefined) {
      return fail(res, { code: 'config/not-found', message: `配置不存在: ${configId}` }, 404)
    }
    return startFromConfiguration(req, res, config, { instanceLimit: config.instanceLimit })
  }

  /**
   * 从一条配置(已声明或瞬时生成)走完启动:运行库解析 → 变量展开 → cwd 校验 → 编译计划 → 注册表。
   * 两条入口共用这一段,启动语义只写一份。
   * @param overrides - `{ instanceLimit }`:瞬时配置不进配置文件,实例上限只能由调用方给
   */
  async function startFromConfiguration(req, res, config, { instanceLimit } = {}) {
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
    const cwd = resolveCwd(config.cwd, context)
    const cwdCheck = await checkWorkingDirectory(cwd)
    if (!cwdCheck.ok) return fail(res, cwdCheck.error)
    // 编译段与运行段同一套变量展开、同一套 cwd 解析;build.cwd 缺省时跟随配置 cwd
    const build = await buildPlanOf(config, context, userHome, cwd)
    if (build.error !== undefined) return fail(res, build.error)
    // 运行库池只注入子进程 env:配置里声明的 env 优先,池给的是底座
    const env = { ...(runtime?.env ?? {}), ...expandEnv(config.env, context) }
    const result = await registry.startRun({ config, spec, cwd, env, runtime, build: build.plan, instanceLimit })
    if (result.error !== undefined) return fail(res, result.error, 400)
    // 排队中的实例不是错误:201 + run.state='queued' + position,客户端据此显示"排队中"
    return sendJson(res, 201, { ok: true, run: result.run, queued: result.queued === true, position: result.position ?? 0 })
  }

  /**
   * 项目给该文件所在工程声明过的编译产物。判定只有一条硬规则:该条配置的 cwd 是文件的
   * 所在目录或它的上级(工程根包住这个文件),且有 build.outputs。命不中就返回 undefined,
   * 交给目录探测;实测优先于猜测,声明优先于探测。
   */
  const declaredCompiledDir = (configurations, directory) => {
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
    // 工程内配置过的编译产物优先于目录探测:编译根写在配置里,探测只看得到默认位置
    const loaded = await configs.load()
    const declared = loaded.ok ? declaredCompiledDir(loaded.value.configurations, probe.directory) : undefined
    const spec = await runSpecOf(absolutePath, { workspace, classpath: declared, isDirectory: directoryProbe(probe.directory) })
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
    return startFromConfiguration(req, res, config, { instanceLimit: 1 })
  }

  /**
   * 编译计划:命令描述 + cwd + 超时。没声明 build 的配置返回 null 计划(直接进 starting)。
   * 命令形态与 run 一致({ command, args[] } 或 { shellCommand }),由 runner 统一走 buildLaunch。
   */
  async function buildPlanOf(config, context, home, fallbackCwd) {
    const raw = config.build
    if (raw === null || raw === undefined) return { plan: null }
    const spec = expandCommandSpec(
      raw.shellCommand === undefined ? { command: raw.command, args: raw.args ?? [] } : { shellCommand: raw.shellCommand },
      context,
    )
    const buildCwd = raw.cwd === undefined ? fallbackCwd : resolveCwd(raw.cwd, { ...context, userHome: home })
    const cwdCheck = await checkWorkingDirectory(buildCwd)
    if (!cwdCheck.ok) return { error: { ...cwdCheck.error, code: 'config/build-cwd', message: `编译目录不可用: ${cwdCheck.error.message}` } }
    return {
      plan: {
        spec,
        cwd: buildCwd,
        timeoutMs: raw.timeoutMs ?? undefined,
        outputs: [...(raw.outputs ?? [])],
        commandLine: raw.shellCommand ?? null,
        command: raw.command ?? null,
        shellCommand: raw.shellCommand ?? null,
      },
    }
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

  function handleCollection(res, url) {
    const grouped = url.searchParams.get('group') === 'config'
    const base = { ok: true, runs: registry.list(), dataDir, workspace, configFile: configPath(workspace), concurrency: registry.concurrency() }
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

  async function handleConfigs(res) {
    const loaded = await configs.load()
    if (!loaded.ok) return fail(res, loaded.error)
    sendJson(res, 200, { ok: true, ...loaded.value, path: loaded.path, exists: loaded.exists })
  }

  // 扫描只读:不改工作区、不落配置。勾选与落盘走 POST /configs
  async function handleScan(req, res) {
    const body = await readJsonBody(req)
    if (body.error !== undefined) return fail(res, body.error)
    const value = body.value ?? {}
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
    const loaded = await configs.load()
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
    if (value.document !== undefined) {
      const saved = await configs.save(value.document)
      if (!saved.ok) return fail(res, saved.error)
      return sendJson(res, 200, { ok: true, ...saved.value, path: saved.path, added: [], skipped: [] })
    }
    if (!Array.isArray(value.suggestions)) {
      return fail(res, { code: 'request/suggestions', message: 'suggestions 必须是数组(或给 document 整份替换)' })
    }
    const loaded = await configs.load()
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
    const saved = await configs.save({ version: CONFIG_VERSION, configurations: [...existing, ...added] })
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

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/u, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()

    if (pathname === ROUTES.health && (method === 'GET' || method === 'HEAD')) return handleHealth(res)
    if (pathname === ROUTES.configs) {
      if (method === 'GET') return handleConfigs(res)
      if (method === 'POST') return handleConfigsWrite(req, res)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    if (pathname === ROUTES.scan) {
      if (method === 'POST') return handleScan(req, res)
      return fail(res, { code: 'request/method', message: '扫描只接受 POST' }, 405)
    }
    if (pathname === ROUTES.runtimes) {
      if (method === 'GET') return handleRuntimes(res)
      if (method === 'POST') return handleRuntimeRegister(req, res)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }
    if (pathname === `${ROUTES.runtimes}/detect`) {
      if (method === 'GET' || method === 'POST') return handleRuntimeDetect(req, res, url)
      return fail(res, { code: 'request/method', message: '不支持的方法' }, 405)
    }

    const matched = matchRunPath(pathname)
    if (matched !== null) {
      // 编码不合法或为空段:形状认得但没有合法 id,按实例不存在收敛,不进任何处理器
      if (matched.runId === null) return fail(res, { code: 'request/path', message: '实例 id 不是合法的 URL 编码' })
      if (matched.kind === 'collection' && method === 'GET') return handleCollection(res, url)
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