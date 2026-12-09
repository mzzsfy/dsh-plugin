// 运行看板 Host 半区。M2:配置读取 + PTY 启动 + 双份输出 + 停止阶梯 + 状态机对账。
// M3:全局并发上限与单配置上限(FIFO 排队)、运行库池、bus 广播(节流合并 + 拆帧)+ REST 断线补齐。
// M9:单个 Agent 工具 run_dashboard(按 action 分发)与 agent/created 提示段。
// 启动进程的真身是宿主 ctx.subprocess.spawnTerminal(真 PTY),不用 ctx.shell。
import { homedir } from 'node:os'
import { join } from 'node:path'

import { setupCommonTools } from '@mzzsfy/dsh-common-tools/host'

import { resolveShell } from './lib/command.mjs'
import { loadConfigs, saveConfigs } from './lib/config.mjs'
import { createRegistry, DEFAULT_MAX_CONCURRENT } from './lib/registry.mjs'
import { createRuntimePool, RUNTIME_FILE_ENV } from './lib/runtime.mjs'
import { attachSection, createToolFace, registerToolFace } from './lib/toolface.mjs'
import { API_PREFIX, createRouter, ROUTES } from './routes.mjs'
import { withRouteGate } from './route-gate.mjs'

export const name = '@mzzsfy/dsh-run-dashboard'

// 宿主监听面是硬前提:缺 webServer 即 fiber 不激活(等价干净禁用)。
// subprocess 不进 inject:执行面在使用点实时解析,缺失时健康面如实回报而不是拖死启动。
export const inject = ['webServer']

const LOG_TAG = '[run-dashboard] '
const HEALTH_PATH = ROUTES.health
const PLATFORM = `${process.platform}-${process.arch}`
// 数据目录 env 覆盖:隔离宿主注入临时目录,防止测试写进生产 home(对齐 dsh-cron-board 先例)
const DATA_DIR_ENV = 'DSH_RUN_DASHBOARD_DATA_DIR'
const DEFAULT_DATA_DIR_NAME = 'dsh-run-dashboard'

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

export function resolveDataDir(env = process.env) {
  const override = env[DATA_DIR_ENV]
  if (override && override.trim() !== '') return override.trim()
  // 缺省从宿主 home 派生(DSH_HOME 即 .dsh 根)
  return join(env.DSH_HOME || join(homedir(), '.dsh'), DEFAULT_DATA_DIR_NAME)
}

// 执行通道能力:真 PTY 分配由 subprocess 的 spawnTerminal 承担。
// 使用点实时解析,不缓存服务引用(宿主提供方重载后缓存即失效)。
export function probeCapabilities(ctx) {
  const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  return {
    subprocessService: subprocess !== undefined && subprocess !== null,
    spawnTerminal: typeof subprocess?.spawnTerminal === 'function',
  }
}

// 工作目录与 shell:优先采信宿主 subprocess 报的终端环境(它描述子进程的生存世界),
// 拿不到时回落到宿主进程 cwd 与平台默认 shell。
async function resolveExecutionEnvironment(ctx, platform) {
  let cwd = process.cwd()
  let shell
  try {
    const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
    const environment = await subprocess?.terminalEnvironment?.()
    const hostShell = environment?.defaultShell
    if (typeof hostShell === 'string' && hostShell !== '') shell = hostShell
    const hostCwd = environment?.cwd
    if (typeof hostCwd === 'string' && hostCwd !== '') cwd = hostCwd
  } catch {
    // 终端环境探测失败不阻断:回落值本身就是合法配置
  }
  return { cwd, shell: resolveShell(shell, platform), platform }
}

export function apply(ctx, options = {}) {
  const webServer = ctx.webServer
  // 能力探测 + 干净禁用:缺服务或缺导出时打日志返回,不注册任何东西,不抛错
  if (typeof webServer?.register !== 'function') {
    console.warn(`${LOG_TAG}宿主监听面形状不匹配(webServer.register), 插件停用`)
    return () => {}
  }
  const dataDir = options.dataDir ?? resolveDataDir()
  const platform = options.platform ?? process.platform
  if (!probeCapabilities(ctx).spawnTerminal) {
    console.warn(`${LOG_TAG}宿主缺 subprocess.spawnTerminal 能力, 运行看板停用(仅保留只读健康探测)`)
  }

  let environment = null
  let runtime = null

  // 运行库池:文件位置可被 env 或 options 重定向(测试必须落在临时目录)
  const runtimes = createRuntimePool({
    file: options.runtimeFile,
    env: process.env,
    platform,
    spawnImpl: options.spawnImpl,
    logger: console,
  })

  // bus 门面:缺 common-tools 或宿主无 registerUpgrade 时它自己降级为 noop,
  // 这里再包一层 try,保证"总线不可用"不会让整个插件装载失败。
  let bus = null
  try {
    bus = typeof setupCommonTools === 'function' ? setupCommonTools(ctx) : null
  } catch (error) {
    console.warn(`${LOG_TAG}总线装配失败, 日志只走 REST 补齐: ${String(error && error.message || error)}`)
  }
  const publish = (frame) => {
    if (bus === null) return
    bus.publish(frame)
  }

  const environmentOf = async () => {
    if (environment === null) environment = await resolveExecutionEnvironment(ctx, platform)
    return environment
  }

  // 执行面只装配一次:REST 面与 Agent 工具面拿到同一个 registry 与同一套配置校验,
  // 两边因此不会各说各话(配置改了 id、并发名额、编译计划都只有一份实现)。
  const bootExecution = async (resolved) => {
    const registry = createRegistry({
      ctx,
      dataDir,
      platform,
      shell: resolved.shell,
      maxConcurrent: options.maxConcurrent,
      instanceLimit: options.instanceLimit,
      publish,
    })
    registry.startReconciler()
    const configs = {
      load: () => loadConfigs(resolved.cwd, { platform }),
      // 落盘与读同一份校验:扫描结果与手工编辑走同一条写路径
      save: (document) => saveConfigs(resolved.cwd, document, { platform }),
      capabilities: () => probeCapabilities(ctx),
      defaultShell: () => resolved.shell,
    }
    const router = createRouter({
      ctx,
      registry,
      runtimes,
      dataDir,
      platform,
      workspace: resolved.cwd,
      configs,
    })
    runtime = { registry, router, runtimes, configs, workspace: resolved.cwd }
    return runtime
  }

  // 执行面懒装配:只有真的用到 PTY 才建注册表与定时对账,纯健康探测不落任何东西
  const runtimeOf = async () => {
    if (runtime !== null) return runtime
    return bootExecution(await environmentOf())
  }

  // 工具面要的是"任何时刻都能回答"的配置与实例视图。健康探测型宿主从没建过执行面时,
  // 这里代为装配一次:工具一旦被模型调用,注册表就该在,否则列表永远是空。
  const executionOf = async () => (runtime !== null ? runtime : runtimeOf())

  // Agent 工具面与 REST 面共用同一个执行面:工具只转调,不重写启停。
  // registryOf 让工具面在注册表已建时直接读;ensureRuntime 只在真需要执行面时才装配。
  const toolFace = createToolFace({
    registryOf: () => runtime?.registry ?? null,
    ensureRuntime: executionOf,
    // 执行面装配时已经建好路由器,工具面直接复用,不重复构造
    createRouter: (execution) => execution.router,
  })

  ctx.effect(() => {
    const disposed = registerToolFace(ctx, toolFace)
    return () => {
      disposed()
      toolFace.dispose()
    }
  }, 'dsh-run-dashboard agent tools')

  // systemPrompt 缺失时只注册工具不注提示:提示是增强,工具面才是功能
  ctx.effect(() => {
    if (typeof ctx.get('systemPrompt') === 'undefined') return () => {}
    return attachSection(ctx, toolFace)
  }, 'dsh-run-dashboard agent prompt')

  // 卸载时统一回收执行面:先停实例再释放注册表,不留孤儿 PTY 与残留定时器
  ctx.effect(() => () => {
    const current = runtime
    runtime = null
    if (current === null) return
    void current.registry.stopAll({ graceMs: 0 })
      .then(() => current.registry.dispose())
      .catch(() => {})
  }, 'dsh-run-dashboard execution teardown')

  ctx.effect(() => {
    const disposeApiRoute = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: withRouteGate(ctx, async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          if (url.pathname === HEALTH_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
            const resolved = await environmentOf()
            const capabilities = probeCapabilities(ctx)
            // 健康检查发生在 router 就绪前后两个阶段,并发统计要在实例存在时才有值
            const live = runtime === null ? null : runtime.registry
            sendJson(res, 200, {
              ok: true,
              plugin: name,
              phase: 'execution',
              platform: PLATFORM,
              dataDir,
              workspace: resolved.cwd,
              defaultShell: resolved.shell,
              runtimeFile: runtimes.file,
              runtimeFileEnv: RUNTIME_FILE_ENV,
              bus: bus !== null,
              // 实例还没建起来时给出与注册表一样的默认上限,健康检查口径始终一致
              concurrency: live !== null ? live.concurrency() : { running: 0, queued: 0, limit: DEFAULT_MAX_CONCURRENT },
              runs: live?.list() ?? [],
              capabilities,
              enabled: capabilities.spawnTerminal,
            })
            return
          }
          if (!probeCapabilities(ctx).spawnTerminal) {
            sendJson(res, 503, { ok: false, error: { code: 'runner/channel', message: '宿主缺 subprocess.spawnTerminal 能力' } })
            return
          }
          const { router } = await runtimeOf()
          await router.handle(req, res)
        } catch (error) {
          // 处理失败收敛成 500,不把异常抛给宿主路由层
          sendJson(res, 500, { ok: false, error: { code: 'server/internal', message: '运行看板内部错误' } })
          console.warn(`${LOG_TAG}${String(error && error.stack || error)}`)
        }
      }),
    })
    return () => {
      disposeApiRoute()
    }
  }, 'dsh-run-dashboard api')
}