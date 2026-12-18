// dsh-cron-board Host 半区:轻量级定时任务看板。环境变量集中管理 + 定时任务(cron)调度,
// 执行体两类:本地脚本(宿主进程内 spawn)与 dsh 会话任务(定时向 dsh 会话投递任务文本)。
// 模块分层:store(持久化)/ logger(日志)/ executor(执行链)/ scheduler(调度)/ api(路由)。
import { setupCommonTools, createChangeNotifier } from '@mzzsfy/dsh-common-tools/host'
// timer 为软依赖(嵌套注入,缺失降级只影响自动调度);settings 缺省时读默认常量。

import { homedir } from 'node:os'
import { join } from 'node:path'

import schemastery from '@deepseek-ai/schemastery'

import { withRouteGate } from './route-gate.mjs'

import { createApi } from './api.mjs'
import { DEFAULT_MAX_CONCURRENT, DEFAULT_TICK_MS, MIN_TICK_MS, SESSION_UNAVAILABLE_REASON } from './config.mjs'
import { createExecutor } from './executor.mjs'
import { createLogger } from './logger.mjs'
import { createScheduler } from './scheduler.mjs'
import { createSessionDriver } from './session-driver.mjs'
import { createJobTools } from './tools.mjs'
import { createOverlayManager } from './tools-overlay.mjs'
import { createStore } from './store.mjs'

export const name = 'dsh-cron-board'

// 会话任务依赖的 sessionController 由 dsh-web-app 的 session-controller 条目挂载,
// 注册晚于本插件 apply;0.1.1-rc.2 及更早宿主无此服务,inject 声明会在旧版永久 pending
// 拖死 boot。因此不进 inject,改使用点实时探测:就绪与否按请求时刻判定,服务晚到即恢复。
// 推送总线:数据刷新统一走公共依赖 common-tools,客户端轮询已废除(不留双路径)
export const inject = ['webServer']

// 数据目录 env 覆盖:测试注入临时目录(对齐 dsh-usage-panel 先例)
const DATA_DIR_ENV = 'DSH_CRON_BOARD_DATA_DIR'
const API_PREFIX = '/api/cron-board'

const SETTINGS_NS = 'cron-board'
const TIMER_UNAVAILABLE_REASON = '宿主定时服务不可用,自动调度已停用'
// 每任务保留份数缺省值:设置 schema 默认取此常量(不在 schema 内重复写字面量)
export const DEFAULT_LOG_KEEP_PER_JOB = 200

// 设置 schema(schemastery 声明式):tick 周期 / 全局并发 / 日志与运行元数据保留份数 / 会话投递变量掩码 / 侧边栏移入偏好
const SETTINGS_SCHEMA = schemastery.object({
  tickSeconds: schemastery.number().min(MIN_TICK_MS / 1000).step(1).default(DEFAULT_TICK_MS / 1000).description('调度轮询周期(秒,变更后自动按新周期重建定时器)'),
  maxConcurrent: schemastery.number().min(1).step(1).default(DEFAULT_MAX_CONCURRENT).description('全局同时运行的执行单元上限'),
  logKeepPerJob: schemastery.number().min(1).step(1).default(DEFAULT_LOG_KEEP_PER_JOB).description('每任务保留的运行日志份数(超出按文件修改时间裁剪)'),
  maskEnvInPrompt: schemastery.boolean().default(false).description('会话任务投递文本中环境变量打码'),
  sidebarTab: schemastery.boolean().default(false).description('看板移入 better-sidebar 侧边栏(需已安装;关闭时始终使用主界面)'),
  showAutomationTasks: schemastery.boolean().default(false).description('看板显示宿主自动化任务(只读聚合)并隐藏侧栏重复入口;需宿主提供自动化任务服务'),
  toolsAppend: schemastery.boolean().default(false).description('追加看板工具：读取看板任务和管理会话任务，脚本任务只读'),
  appendMaxJobs: schemastery.number().min(0).step(1).default(0).description('追加模式下单个会话可通过工具创建的任务上限(0 = 不限制)'),
  toolsOverlay: schemastery.boolean().default(false).description('替换当前预设提供的官方自动化任务工具执行入口'),
})

// 0.1.7 宿主以静态 Config 导出生成设置节表单(maintain 同构);legacy 宿主经
// settings.register 注册同名命名空间。根级 volatile 包装:0.1.7 下整节为 live
// 表单,节写经 loader 原地热更;旧宿主 schemastery 无 volatile 方法,特性检测原样返回
export const Config = volatileWrap(SETTINGS_SCHEMA)

function volatileWrap(schema) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

// volatile ref 动态解包(get 协议):0.1.7 下 apply 入参 config 为整节单 ref;
// legacy 宿主 config 为普通对象原样透传
function unwrapVolatile(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

export function resolveDataDir(env = process.env) {
  const override = env[DATA_DIR_ENV]
  if (override && override.trim() !== '') return override.trim()
  // 缺省从宿主 home 派生(DSH_HOME 即 .dsh 根,rs-workflow 同构)
  return join(env.DSH_HOME || join(homedir(), '.dsh'), 'cron-board')
}

// 装配惰性单例:成功后复用同一实例;失败(磁盘不可写等瞬时故障)即复位,
// 下一个请求重新装配——否则一次失败的 rejected promise 会让后续每个请求直接 500。
export function createRuntimeCache(build) {
  let promise = null
  return {
    get() {
      if (promise !== null) return promise
      promise = (async () => build())().catch((error) => {
        promise = null
        throw error
      })
      // 失败由调用方处理;此处仅防未处理拒绝告警(装配链有两处 fire-and-forget 调用点)
      promise.catch(() => {})
      return promise
    },
  }
}

export function apply(ctx, config) {
  const dataDir = resolveDataDir()
  const tools = setupCommonTools(ctx)
  const changes = createChangeNotifier(() => tools.publish())
  ctx.effect(() => () => changes.dispose(), '通知变更合并')
  const notifyChange = changes.refresh
  // 会话服务实时解析:ctx.get 不受 inject 门控(cordis 明文契约:缺失返回 undefined),
  // 也不在 apply 期定格就绪态——宿主激活链可能晚于任何固定窗口,服务晚到/替换后即恢复。
  // 服务引用不做缓存:ctx.get 每次返回新的 traceable 代理,缓存反而会在提供方重载后失效;
  // 需要跨实例共享的状态一律按标识字符串记(见 session-driver 准入闸门),不按对象身份。
  let sessionMissingLogged = false
  const getSessionController = () => {
    const controller = ctx.get('sessionController')
    if (controller) sessionMissingLogged = false
    return controller ?? undefined
  }
  // 会话通道缺失是一次性系统级事实:只在真正要用会话任务时告警,同一轮缺失不刷屏
  const reportSessionMissing = () => {
    if (sessionMissingLogged) return
    sessionMissingLogged = true
    // 旧宿主 cordis logger 默认 exporter 仅入内存缓冲无输出通道,告警必须直写 stderr 才可见
    process.stderr.write('[cron-board] ' + SESSION_UNAVAILABLE_REASON + '\n')
    if (ctx.logger && ctx.logger.warn) ctx.logger.warn('[cron-board] ' + SESSION_UNAVAILABLE_REASON)
  }
  // 装配惰性单例:首个请求 / timer 激活触发初始化,各组件只建一次
  // 生命周期解绑引用:惰性装配完成前给安全空实现,装配后指向真实 scheduler
  const schedulerRef = { current: { dispose() {} } }
  // 卸载闸门:装配是异步的,卸载可能落在装配中间;此时必须回收刚建好的执行链,不留无主 tick
  let disposed = false
  let runtimeRef = null
  const buildRuntime = async () => {
    // 卸载后不应再有新的装配启动:否则会建出无人持有的 tick 与写链
    if (disposed) throw new Error('cron-board 已卸载,放弃本次装配')
    const store = await createStore({ dir: dataDir })
    const logger = createLogger({ rootDir: join(dataDir, 'logs') })
    const sessionDriver = createSessionDriver({
      getSessionController,
      // 分组解析为可选增强:registry 缺失(旧宿主)时 driver 干净降级为 cwd-only
      getWorkspaceRegistry: () => ctx.get('workspaceRegistry'),
      // 执行预设目录为可选增强:服务缺失时任务不带 preset,由宿主解析默认
      getAgentPresets: () => ctx.get('agentPresets'),
      // 会话注册表与持久层查询同样使用点实时解析:服务晚到/重载后即恢复,
      // 不在装配期一次性捕获(否则 pinned 判定与忙判定永久降级到捕获时的形态)
      getAgents: () => ctx.get('agents'),
      getSessionQuery: () => ctx.get('sessionQuery'),
      logSystem: (line) => (ctx.logger && ctx.logger.warn ? ctx.logger.warn(line) : undefined),
    })
    const executor = createExecutor({
      store,
      logger,
      sessionRunner: sessionDriver,
      readMaxConcurrent,
      readLogKeep: () => readNumber('logKeepPerJob', DEFAULT_LOG_KEEP_PER_JOB),
      readMaskEnvInPrompt: () => readBoolean('maskEnvInPrompt', false),
      logSystem: (line) => (ctx.logger && ctx.logger.warn ? ctx.logger.warn(line) : undefined),
      onChange: notifyChange,
    })
    const scheduler = createScheduler({
      store,
      executor,
      readTickMs,
      onChange: notifyChange,
      logSystem: (line) => (ctx.logger && ctx.logger.warn ? ctx.logger.warn(line) : undefined),
    })
    try {
      schedulerRef.current = scheduler
      // 卸载闸门:装配等待期间插件可能已卸载,此时已建的 tick 与执行链必须就地回收,
      // 否则卸载后仍有无人持有的定时器继续调度。回收统一交给装配失败的 catch
      if (disposed) throw new Error('cron-board 已卸载,放弃本次装配')
      await scheduler.recover()
      const api = createApi({
        store,
        logger,
        executor,
        scheduler,
        periodic,
        reportSessionMissing,
        readSidebarTab: () => readBoolean('sidebarTab', false),
        readShowAutomationTasks: () => readBoolean('showAutomationTasks', false),
        readToolsAppend: () => readBoolean('toolsAppend', false),
        readToolsOverlay: () => readBoolean('toolsOverlay', false),
        readToolStatus,
        readToolDiagnostics,
        updateUiSettings,
        getAgentPresets: () => ctx.get('agentPresets'),
        getSessionController,
        logSystem: (line) => (ctx.logger && ctx.logger.warn ? ctx.logger.warn(line) : undefined),
        notifyChange,
      })
      return { api, scheduler, store, executor, logger }
    } catch (error) {
      // 半失败装配:解绑引用并回收已建执行链,重试不累积未收尾实例
      schedulerRef.current = { dispose() {} }
      await scheduler.dispose().catch(() => {})
      throw error
    }
  }
  const runtimeCache = createRuntimeCache(async () => {
    const runtime = await buildRuntime()
    runtimeRef = runtime
    return runtime
  })
  const getRuntime = () => runtimeCache.get()

  const periodic = { running: false, reason: null }
  const toolReconcilers = new Set()
  const reconcileTools = () => {
    for (const reconcile of toolReconcilers) reconcile()
  }
  let appendActive = false
  let overlay = null
  const readToolStatus = () => ({ appendActive, overlayActive: overlay?.active === true })
  // 覆盖开关打开却未生效的现场:按预设可见性对账后仍然没有可包装的定义时,给出可判读的原因
  const readToolDiagnostics = () => ({ overlay: overlay?.debug ?? null })
  let armTick = null
  let disposeTick = null

  function readNumber(name, fallback) {
    const value = readSettingValue(name)
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }
  function readBoolean(name, fallback) {
    const value = readSettingValue(name)
    return typeof value === 'boolean' ? value : fallback
  }
  // 配置面双形态(maintain 同构,判定一律延迟到使用点,settings 挂载时序无保证):
  // legacy(≤0.1.6)settings 服务 register/get/update 命名空间语义;
  // 0.1.7+ 静态 Config 导出生成节表单,读经 volatile ref 解包,写经 configEditor
  const legacySettingsFace = () => {
    const settings = ctx.get('settings')
    return typeof settings?.register === 'function' && typeof settings?.update === 'function'
  }
  // 0.1.7 写路径:configEditor.edit 定位本条目(fiber.entry,与命名空间解耦),
  // change 回调合并落 profile patch;仅 volatile 字段变化时 loader 原地热更不重启
  async function persistPatch(patch) {
    if (legacySettingsFace()) {
      await ctx.get('settings').update(SETTINGS_NS, patch)
      return true
    }
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) return false
    await editor.edit(entry, (current) => ({ ...current, ...patch }))
    return true
  }
  // 客户端设置面板写入通道。必须 await:宿主写失败在异步段抛出(0.1.5 前
  // settings 对未注册命名空间 "No configurable plugin entry" 实测打崩宿主),
  // await 后异常传播到 api.handle 的路由级 catch,降级为 400 响应,宿主存活
  async function updateUiSettings(patch) {
    return persistPatch(patch)
  }
  function readSettingValue(name) {
    try {
      const settings = ctx.get('settings')
      // 双形读:legacy settings 命名空间;0.1.7+ apply 入参 config 整节解包
      const scope = settings && settings.get ? settings.get(SETTINGS_NS) : unwrapVolatile(config)
      return scope ? scope[name] : undefined
    } catch {
      // 与写入同防:宿主 settings 对未注册命名空间抛错时读面降级为缺省
      return undefined
    }
  }
  function readTickMs() {
    return Math.max(MIN_TICK_MS, readNumber('tickSeconds', DEFAULT_TICK_MS / 1000) * 1000)
  }
  function readMaxConcurrent() {
    return readNumber('maxConcurrent', DEFAULT_MAX_CONCURRENT)
  }

  ctx.inject(['timer'], (tctx) => {
    if (typeof tctx.interval !== 'function') {
      periodic.reason = TIMER_UNAVAILABLE_REASON
      return () => {}
    }
    armTick = () => {
      if (disposeTick) disposeTick()
      disposeTick = tctx.interval(() => {
        getRuntime()
          .then((runtime) => runtime.scheduler.tick())
          .catch((error) => {
            if (ctx.logger && ctx.logger.warn) ctx.logger.warn('[cron-board] 调度 tick 失败: ' + String(error && error.stack || error))
          })
      }, readTickMs())
    }
    armTick()
    periodic.running = true
    return () => {
      if (disposeTick) disposeTick()
      disposeTick = null
      periodic.running = false
    }
  })

  // 0.1.7 节写经 loader/volatile-update 原地热更(apply 不重入):tickSeconds 变更必须重建 interval,
  // 否则新周期只落在配置里、调度仍按旧周期走;legacy 形态由 settings scope.watch 承担同职责
  ctx.effect(() => {
    const off = ctx.on?.('loader/volatile-update', () => {
      if (armTick && periodic.running) armTick()
      reconcileTools()
    })
    return () => off?.()
  }, 'cron-board volatile tick rebuild')

  ctx.inject(['settings'], (sctx) => {
    // 方法面守卫:settings 服务缺 register 面(0.1.7 已移除)即走新形态分支
    if (typeof sctx.settings.register !== 'function') {
      // 0.1.7:原生自动设置页与本包插件卡重复,特性检测关闭(maintain 同构)
      if (typeof sctx.settings?.configure === 'function') {
        sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
      }
      return
    }
    const scope = sctx.settings.register(SETTINGS_NS, SETTINGS_SCHEMA, { base: config })
    // tick 周期等设置变更即时对账(重建 interval)
    if (scope && typeof scope.watch === 'function') {
      scope.watch(() => { if (armTick && periodic.running) armTick(); reconcileTools() })
    }
  })

  ctx.effect(
    () => {
      const disposeRoute = ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: withRouteGate(ctx, async (req, res) => {
          try {
            const runtime = await getRuntime()
            await runtime.api.handle(req, res)
          } catch (error) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: '操作失败(系统级错误,详见服务端日志)' }))
            if (ctx.logger && ctx.logger.warn) ctx.logger.warn('[cron-board] ' + String(error && error.stack || error))
          }
        }),
      })
      return () => {
        disposeRoute()
      }
    },
    'cron-board api',
  )

  // 看板工具(追加模式):设置开关 toolsAppend 打开才注册,关闭即撤销;
  // 注册半失败整体回滚,不留半套工具;tools 服务缺失时静默不挂(旧宿主无工具面)
  ctx.inject(['tools'], (tctx) => {
    const disposers = []
    const unmount = () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch (error) {
          ctx.logger?.warn?.('[cron-board] 工具撤销失败: ' + String(error && error.message ? error.message : error))
        }
      }
    }
    const mount = () => {
      let definitions
      try {
        definitions = createJobTools({
          getRuntime,
          getSessionController,
          notifyChange,
          readMaxJobs: () => readNumber('appendMaxJobs', 0),
        })
      } catch (error) {
        ctx.logger?.warn?.('[cron-board] 工具定义构建失败: ' + String(error && error.message ? error.message : error))
        return
      }
      try {
        for (const definition of definitions) disposers.push(tctx.tools.register(definition))
      } catch (error) {
        unmount()
        ctx.logger?.warn?.('[cron-board] 工具注册失败: ' + String(error && error.message ? error.message : error))
      }
    }
    const reconcileAppend = () => {
      const wanted = readBoolean('toolsAppend', false)
      if (wanted && disposers.length === 0) mount()
      if (!wanted) unmount()
      appendActive = disposers.length > 0
    }
    toolReconcilers.add(reconcileAppend)
    reconcileAppend()
    return () => {
      toolReconcilers.delete(reconcileAppend)
      unmount()
      appendActive = false
    }
  })

  ctx.inject(['tools'], (overlayCtx) => {
    if (typeof overlayCtx.get?.('tools')?.get !== 'function' || typeof overlayCtx.on !== 'function') return
    const manager = createOverlayManager(overlayCtx, {
      readEnabled: () => readBoolean('toolsOverlay', false),
      listAgents: () => ctx.get('agents')?.list?.() ?? [],
      notifyChange,
      logger: ctx.logger,
    })
    overlay = manager
    toolReconcilers.add(manager.reconcile)
    manager.reconcile()
    return () => {
      toolReconcilers.delete(manager.reconcile)
      manager.dispose()
      if (overlay === manager) overlay = null
    }
  })

  // defer 挂起定时器随插件生命周期回收,不遗留生命周期外触发
  // 生命周期钩子:scheduler dispose 停 tick 并收敛执行链(清队/杀在途/等归零);
  // 收尾再排空写链,避免卸载瞬间仍在飞的持久化写入落到新建实例上
  ctx.effect(() => () => {
    disposed = true
    // scheduler.dispose 是异步的:必须等它把队列与在途运行的终态写排进写链,
    // 再排空写链,否则旧实例可能在卸载返回后继续落盘,覆盖新实例的 recover 结果
    return Promise.resolve(schedulerRef.current.dispose?.())
      .then(() => runtimeRef?.store?.flush?.())
  }, 'cron-board scheduler lifecycle')
}
