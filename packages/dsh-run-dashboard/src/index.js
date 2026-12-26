// 宿主接入面:webServer 路由、工具注册、生命周期。
// 第 13 节「宿主边界」的落地点。
//
// 硬前提:webServer。缺它时整个 fiber 不激活(等价干净停用)。
// 执行通道 subprocess 不进 inject:在使用点实时解析,缺失时执行面停用、
// 只保留健康面(如实回报,不拖死启动)。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { setupCommonTools } from '@mzzsfy/dsh-common-tools/host'

import { AI_RUN_NOTIFY_TYPE } from './shared/run-events.js'
import { createService, logPathIn, subprocessUnavailable } from './lib/service.mjs'
import { createOnceFiles } from './lib/once-files.mjs'
import { createDeepSearch } from './lib/deep-search.mjs'
import { createWorkspaceResolver } from './lib/workspace-resolver.mjs'
import { createWorkspaceStore } from './lib/workspace.mjs'
import { runtimePoolPathOf } from './lib/migration.mjs'
import { LOG_MEMORY_DEFAULT_MIB, LOG_MEMORY_KEY, createSettingsStore, isValidLogMemory } from './lib/settings.mjs'
import { registerTool } from './tool.mjs'
import { API_PREFIX, createRouter } from './routes.mjs'
import { withRouteGate } from './route-gate.mjs'

export const name = '@mzzsfy/dsh-run-dashboard'

export const inject = ['webServer']

const LOG_TAG = '[run-dashboard] '
const DATA_DIR_ENV = 'DSH_RUN_DASHBOARD_DATA_DIR'
const DEFAULT_DATA_DIR_NAME = 'dsh-run-dashboard'
// 单实例日志内存上限:第 8 节的默认值、下限与上限在 settings.mjs 里定义,
// 这里只把 MiB 换算成字节,并在设置不可读时退回默认
const MIB = 1024 * 1024

// 数据目录:隔离宿主用 env 注入,缺省从宿主 home 派生
export function resolveDataDir(env = process.env) {
  const override = env[DATA_DIR_ENV]
  if (override && override.trim() !== '') return override.trim()
  return join(resolveDshHome(env), DEFAULT_DATA_DIR_NAME)
}

// 宿主 home:旧运行库池按这个位置找(`<DSH_HOME>/run/runtimes.json`),与插件数据目录不同源
export function resolveDshHome(env = process.env) {
  return env.DSH_HOME || join(homedir(), '.dsh')
}

// 执行通道能否用:实时解析,不缓存
export function probeCapabilities(ctx) {
  const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  return {
    spawnProcess: typeof subprocess?.spawn === 'function',
    subprocess: subprocess !== undefined && subprocess !== null,
  }
}

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

export async function apply(ctx, options = {}) {
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    console.warn(`${LOG_TAG}宿主监听面形状不匹配(缺 webServer.register),插件停用`)
    return () => {}
  }

  const dataDir = options.dataDir ?? resolveDataDir()
  // 文件回收不依赖首次展开看板或执行工具；服务初始化时等待同一次清扫。
  const onceFiles = createOnceFiles({ dataDir })
  void onceFiles.init()
  const capabilities = () => probeCapabilities(ctx)
  const canSpawn = () => capabilities().spawnProcess
  if (!canSpawn()) {
    console.warn(`${LOG_TAG}宿主缺执行通道(subprocess),运行看板只保留健康面`)
  }

  // 只广播提示，不带会话、工作区或命令信息。总线随插件卸载，不能影响在途任务。
  const bus = typeof webServer.registerUpgrade === 'function' ? setupCommonTools(ctx) : null
  const notifyRun = () => {
    try {
      if (!disposed) bus?.publish({ type: AI_RUN_NOTIFY_TYPE })
    } catch (error) {
      console.warn(`${LOG_TAG}运行提示发送失败: ${error.message}`)
    }
  }

  // 工作区身份:只管「请求里的会话是哪个工作区」,用宿主注册表的真实实体(登记时已 realpath)
  const workspaceResolver = createWorkspaceResolver({ ctx, fallbackDir: options.workspace ?? process.cwd(), allowFallback: false })
  let service = null
  let disposed = false
  let initializing = null
  let closing = null

  // 全局设置只有这一份写入器:目标、SDK、日志内存上限与迁移补建共用同一把锁
  const settingsStore = createSettingsStore({ dataDir, credentials: () => ctx.get('credentials') })

  // 两个文件的唯一读写入口:面板/编辑器走 read(锁内),Agent 走 scan(不进锁、双指纹),
  // 一切写入走 write(锁外 plan、锁内复读、先任务文件后补充文件)
  const workspaceStore = createWorkspaceStore({
    dataDir,
    settingsStore,
    orphanIds: () => (service?.orphanConfigIds?.() ?? []),
    // 旧运行库池与插件数据目录不同源:按旧实现的位置 `<DSH_HOME>/run/runtimes.json` 找
    runtimePoolPath: runtimePoolPathOf(resolveDshHome()),
  })
  // 日志内存上限(MiB):每个使用点现读,设置页保存之后下一次请求就按新值算。
  // 读不出来或值不合法时退回默认,不因为设置文件坏掉就停掉日志
  let memoryMiB = LOG_MEMORY_DEFAULT_MIB
  const readMemoryLimit = () =>
    settingsStore.read().then(
      (loaded) => {
        if (loaded.ok === true && isValidLogMemory(loaded.settings[LOG_MEMORY_KEY])) memoryMiB = loaded.settings[LOG_MEMORY_KEY]
        return memoryMiB
      },
      () => memoryMiB,
    )
  const memoryLimitBytes = () => memoryMiB * MIB
  // 只在执行面可用时预读，后续每次请求仍会重读。
  if (canSpawn()) void readMemoryLimit()

  // 深搜:快照只存行偏移表,内存上限与保留窗口取同一条设置,发起时按「文件长度不超过上限」保守拒绝。
  // 常驻和临时命令共用日志查询；服务未就绪时视为记录不存在。
  const deepSearch = createDeepSearch({
    lookup: (runId) => service?.recordOf(runId) ?? null,
    corrupted: () => service?.store?.isCorrupted() === true,
    // 深搜读路径与面板同源:容器类目标按服务里的冻结标志给持有机固定目录;
    // 服务还没建好时记录也取不到,这里只是形状兜底
    logPathOf: (record) => service?.logPathOf?.(record) ?? logPathIn(dataDir, record.workspace, record.configId),
    limitBytes: () => memoryLimitBytes(),
    // 深搜与 log 读的是同一份保留窗口,窗口起点与写入位置只有一个来源。
    // 同步口给不需要 IO 的路径;异步口先 resolve 再取值,升容量与回灌后的首读才准确
    windowOf: (record) => service?.windowOf?.(record) ?? { startByte: 0, writtenPos: 0 },
    // 同句柄形态:consume 必须原样往下传,否则深搜拿不到回调、只能退回自己 open
    windowOfResolved: async (record, consume = null) =>
      service?.windowOfResolved?.(record, consume) ?? { startByte: 0, writtenPos: 0 },
    deletedOf: (runId) => service?.removedAsCleared(runId) === true,
  })

  // 执行通道:直接转给宿主的 subprocess 服务。
  // spec 由 process.mjs 组装(argv/cwd/stdio/graceMs/env),这里只管通道是否存在。
  const spawnProcess = (spec) => {
    const subprocess = ctx.get('subprocess')
    if (typeof subprocess?.spawn === 'function') return subprocess.spawn(spec)
    throw new Error(subprocessUnavailable().message)
  }
  // 命令存在性:宿主 spawn 不报「找不到命令」,必须自己先问一次
  const resolveExecutable = async (command) => {
    const subprocess = ctx.get('subprocess')
    if (typeof subprocess?.resolveExecutable !== 'function') return
    await subprocess.resolveExecutable(command)
  }

  async function ensureService() {
    if (disposed) throw new Error('运行面板已卸载')
    initializing ??= initializeService()
    await initializing
    await readMemoryLimit()
    if (disposed) throw new Error('运行面板已卸载')
    return service
  }

  async function initializeService() {
    service = createService({
      dataDir,
      onceFiles,
      spawnProcess,
      canSpawn,
      resolveExecutable,
      // 面板与编辑器:锁内读取,与写入共用同一把工作区锁
      loadWorkspace: (workspace) => workspaceStore.read(workspace),
      // Agent 面:不进锁,两组读取 + 双指纹(第 8 节 L698)
      scanWorkspace: (workspace) => workspaceStore.scan(workspace),
      inspectWorkspace: (workspace) => workspaceStore.inspect(workspace),
      // 编辑器与面板、Agent 共用同一把锁、同一份 txn epoch(r24 L698),打开即迁移(r24 L251)
      workspaceStore,
      logger: console,
      deepSearch,
      // 容量现读:log 与帧通道在每次判定时取到当前上限,调小立刻按新窗口裁
      windowBytes: () => memoryLimitBytes(),
      settingsStore,
      // 保存响应回到浏览器之前就把上限换掉:同一请求里随后的读取已经是新容量
      onSettingsSaved: () => readMemoryLimit(),
    })
    const result = await service.init()
    if (result.ok === false) {
      console.warn(`${LOG_TAG}运行记录存储损坏, 执行面停用: ${result.reason}`)
    }
    // 记录一消失(清理、取消、准备中断),它的全部深搜快照同时失效
    service.store.on('removed', runId => deepSearch.invalidateRun(runId))
    return service
  }

  const router = createRouter({
    ctx,
    name,
    getService: ensureService,
    resolver: workspaceResolver,
    store: workspaceStore,
    capabilities,
    dataDir,
  })

  const disposeApi = webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: withRouteGate(ctx, async (req, res) => {
      if (disposed) return sendJson(res, 503, { ok: false, code: 'unavailable' })
      try {
        await router.handle(req, res)
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'internal', message: String(error?.message ?? error) })
        }
      }
    }),
  })

  // Agent 工具面:工作区由工具的调用上下文推出来,不接受显式 workspace 参数;
  // workspaceScoped 让 list 与 runId 动作也只能触达这个工作区。
  const disposeTool = registerTool(ctx, {
    call: async (action, args, toolContext) => {
      if (!canSpawn()) return subprocessUnavailable()
      const service = await ensureService()
      // ToolRunContext 的会话属于执行 Agent；只解析该会话在宿主登记的工作区。
      const header = toolContext?.agent?.session?.header
      const resolved = await workspaceResolver.resolve({
        sessionId: typeof header?.id === 'string' ? header.id : null,
        cwd: typeof header?.cwd === 'string' ? header.cwd : null,
      })
      if (!canSpawn()) return subprocessUnavailable()
      return service.runAction(action, args, {
        workspace: resolved.ok === true ? resolved.workspace : null,
        workspaceReason: resolved.ok === true ? null : resolved.detail ?? null,
        workspaceScoped: true,
        onAccepted: notifyRun,
      })
    },
  })

  async function close() {
    disposed = true
    try {
      try { disposeTool?.() } finally { disposeApi?.() }
    } finally {
      // 只允许已开始的初始化完成，不可在清理后重建服务或启动定时器。
      try { await initializing } finally { await (service ? service.shutdown() : onceFiles.close()) }
    }
  }

  // 宿主有全局退出时限。清理可等待，但不能让卡住的提供方耗尽宿主预算。
  return () => {
    if (closing) return closing
    const budgetMs = 2_000
    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        console.warn(`${LOG_TAG}卸载等待到期，未确认的进程请检查目标`)
        resolve()
      }, budgetMs)
    })
    closing = Promise.race([close(), deadline]).finally(() => {
      clearTimeout(timer)
      // 返回宿主后，新实例可以立即接管。旧进程即使稍后才退出也不能再发回执。
      service?.store.closeWrites()
    })
    return closing
  }
}
