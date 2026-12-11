// 运行看板 Host 半区。M2:配置读取 + PTY 启动 + 双份输出 + 停止阶梯 + 状态机对账。
// M3:全局并发上限与单配置上限(FIFO 排队)、运行库池、bus 广播(节流合并 + 拆帧)+ REST 断线补齐。
// M9:单个 Agent 工具 run_dashboard(按 action 分发)与 agent/created 提示段。
// 启动进程的真身是宿主 ctx.subprocess.spawnTerminal(真 PTY),不用 ctx.shell。
import { homedir } from 'node:os'
import { join } from 'node:path'

import { setupCommonTools } from '@mzzsfy/dsh-common-tools/host'

import { resolveShell } from './lib/command.mjs'
import { loadConfigs, saveConfigs, configPath } from './lib/config.mjs'
import { createRegistry } from './lib/registry.mjs'
import { createSettingsStore, DEFAULT_SETTINGS } from './lib/settings.mjs'
import { createRuntimePool, RUNTIME_FILE_ENV } from './lib/runtime.mjs'
import { attachSection, createToolFace, registerToolFace } from './lib/toolface.mjs'
import { createWorkspaceResolver } from './lib/workspace.mjs'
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

// 工具面转调 REST 时带上发起会话的 id(与 routes.mjs 同一头名)。同一字符串字面量只写一处
const SESSION_HEADER = 'x-dsh-session-id'
const requestSessionId = (req) => {
  const raw = req?.headers?.[SESSION_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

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

// 工作目录跟随"当前会话打开的工作区",每次解析都实时走 lib/workspace.mjs 的解析器;
// shell 优先采信宿主 subprocess 报的终端默认 shell,拿不到时按平台回落。
async function resolveExecutionEnvironment(ctx, platform, { workspaceResolver, logger = console, sessionId = null } = {}) {
  const resolved = await workspaceResolver.resolve({ sessionId })
  let shell
  try {
    const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
    const environment = await subprocess?.terminalEnvironment?.()
    const hostShell = environment?.defaultShell
    if (typeof hostShell === 'string' && hostShell !== '') shell = hostShell
  } catch {
    // 终端环境探测失败不阻断:shell 回落值本身就是合法配置
  }
  return {
    ok: resolved.ok === true,
    cwd: resolved.workspace,
    workspaceSource: resolved.source,
    workspaceReason: resolved.reason,
    sessionId: resolved.sessionId ?? null,
    shell: resolveShell(shell, platform),
    platform,
  }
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
  // 设置文件是并发上限与日志缓冲容量的唯一真源;options 里的同名字段是"首次落盘前的默认值",
  // 优先级:已存设置 > options > 常量。
  const defaults = {
    maxConcurrent: options.maxConcurrent ?? DEFAULT_SETTINGS.maxConcurrent,
    instanceLimit: options.instanceLimit ?? DEFAULT_SETTINGS.instanceLimit,
    logBufferBytes: options.logBufferBytes ?? DEFAULT_SETTINGS.logBufferBytes,
  }
  const settingsStore = createSettingsStore({ dataDir, defaults, logger: console })
  let settings = { ...defaults }

  async function loadSettings() {
    const loaded = await settingsStore.load()
    settings = loaded.ok ? { ...defaults, ...loaded.value } : { ...defaults }
  }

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

  // 工作区解析器是唯一来源:缓存带 TTL 与显式失效,绝不永固定。
  // 旧实现的 environment 一次解析终身复用,切工作区后仍扫旧目录、配置仍读写旧位置。
  const workspaceResolver = createWorkspaceResolver(ctx, {
    option: options.workspace,
    env: process.env,
    logger: console,
  })

  const environmentOf = async ({ sessionId = null } = {}) => await resolveExecutionEnvironment(ctx, platform, {
    workspaceResolver,
    logger: console,
    sessionId,
  })

  // 执行面只装配一次:REST 面与 Agent 工具面拿到同一个 registry 与同一套配置校验,
  // 两边因此不会各说各话(配置改了 id、并发名额、编译计划都只有一份实现)。
  // 工作目录不进装配期快照:configs 每次调用现解析,当前会话变了读写位置就跟着变。
  const bootExecution = async (resolved) => {
    const registry = createRegistry({
      ctx,
      dataDir,
      platform,
      shell: resolved.shell,
      // 并发上限来自设置文件,注册表只吃参数,内部闸门不需要知道设置从哪来
      maxConcurrent: settings.maxConcurrent,
      instanceLimit: settings.instanceLimit,
      // 日志缓冲容量同样只传参数:注册表在每次建实例时用它建缓冲,
      // 换表后新建的实例才拿新容量,已有实例的缓冲原样跟着记录迁移
      logBufferBytes: settings.logBufferBytes,
      publish,
    })
    registry.startReconciler()
    // 读盘位置每次现算:切工作区后配置落到新工作区,旧工作区的文件不受影响
    const workspaceFor = async () => {
      const current = await environmentOf()
      return current.cwd
    }
    const configs = {
      load: async () => await loadConfigs(await workspaceFor(), { platform }),
      // 落盘与读同一份校验:扫描结果与手工编辑走同一条写路径
      save: async (document) => await saveConfigs(await workspaceFor(), document, { platform }),
      capabilities: () => probeCapabilities(ctx),
      defaultShell: () => resolved.shell,
    }
    const router = createRouter({
      ctx,
      registry,
      runtimes,
      dataDir,
      platform,
      configs,
      defaults,
      // 工作区与 shell 只在请求期读取一次:同一次请求里扫描、校验、启动看到同一个目录
      environmentOf: async ({ sessionId } = {}) => await environmentOf({ sessionId }),
      maxConcurrent: settings.maxConcurrent,
      instanceLimit: settings.instanceLimit,
      // 设置改完立刻换表:新注册表接住全部在跑实例(不停进程、不丢日志游标),再回收旧表
      onSettingsChanged: (next) => rebaseExecution(next),
    })
    runtime = {
      registry,
      router,
      runtimes,
      configs,
      environmentOf,
      // 装配期快照只用于排障对照:健康面报的是请求期的实时值,不是这里的
      workspace: resolved.cwd,
      workspaceSource: resolved.workspaceSource,
      workspaceReason: resolved.workspaceReason,
    }
    return runtime
  }

  /**
   * 换表:并发上限在注册表建期固定,换值只能重建。
   * 顺序是"先交给新表、再回收旧表":旧表在交出记录后不再持有它们,
   * dispose 也因此只回收自己剩下的终态记录,在跑的实例一个都不会被关掉。
   * @returns `{ ok: true, handoff }` 或 `{ ok: false, error }`
   */
  async function rebaseExecution(next) {
    const target = {
      maxConcurrent: next.maxConcurrent ?? settings.maxConcurrent,
      instanceLimit: next.instanceLimit ?? settings.instanceLimit,
      // 缓冲容量不触发换表(它只影响新建实例),但必须一起保留:
      // 只按并发字段重建 settings 会把它抹成 undefined,下一次装配就退回缺省
      logBufferBytes: next.logBufferBytes ?? settings.logBufferBytes,
    }
    if (target.maxConcurrent === settings.maxConcurrent && target.instanceLimit === settings.instanceLimit) {
      // 并发没变:容量变化只对之后新建的实例生效,当场记下即可,不换表
      settings = { ...settings, logBufferBytes: target.logBufferBytes }
      return { ok: true, unchanged: true }
    }
    const previous = runtime
    // 执行面还没装配:没有实例要迁。这里不能回 unchanged——按定义新值尚未在运行期生效,
    // 只有真的重建过闸门才叫 applied
    if (previous === null) {
      settings = { ...target }
      return { ok: true, applied: false }
    }
    try {
      const previousSettings = { ...settings }
      settings = { ...target }
      const fresh = await bootExecution(await environmentOf())
      // 终态记录也一起交:UI 的历史列表不应该因为换了个上限就空掉
      const transferred = previous.registry.handoff({ all: true, to: fresh.registry })
      const adopted = fresh.registry.adopt(transferred)
      if (adopted.rejected.length > 0) {
        // 有实例超出新上限:整体回滚到旧表,绝不留一半在新表一半在旧表——
        // 两套闸门各记一半名额,再点启动就会多放出去一条真 PTY
        const back = fresh.registry.handoff({ all: true, to: previous.registry })
        previous.registry.adopt(back)
        await fresh.registry.dispose()
        runtime = previous
        settings = { ...previousSettings }
        console.warn(`${LOG_TAG}设置未生效: ${adopted.rejected.length} 个实例超出新的单配置上限 ${target.instanceLimit}`)
        return {
          ok: false,
          error: {
            code: 'settings/adopt',
            message: `${adopted.rejected.length} 个实例超出新的单配置上限 ${target.instanceLimit}, 请先停止它们再改`,
          },
        }
      }
      await previous.registry.dispose()
      return { ok: true, adopted: adopted.adopted.length }
    } catch (error) {
      // 换表失败:重启宿主或下次装配时会读到已落盘的新值
      settings = { ...target }
      console.warn(`${LOG_TAG}换表失败, 新设置已落盘, 重启宿主后生效: ${String(error && error.message || error)}`)
      return { ok: false, error: { code: 'settings/rebuild', message: String(error && error.message || error) } }
    }
  }

  // 执行面懒装配:只有真的用到 PTY 才建注册表与定时对账,纯健康探测不落任何东西
  const runtimeOf = async () => {
    if (runtime !== null) return runtime
    // 设置先于注册表读:上限在建注册表那一刻就必须是文件里的值
    await loadSettings()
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
            // 每次健康探测都实时解析:切工作区后这里必须立刻反映当下值,不能报装配期快照。
            // 发起方会话经请求头传入(工具面转调时带);浏览器不带时按"无法确定"回落并告警
            const resolved = await environmentOf({ sessionId: requestSessionId(req) })
            const capabilities = probeCapabilities(ctx)
            // 健康检查发生在 router 就绪前后两个阶段,并发统计要在实例存在时才有值
            const live = runtime === null ? null : runtime.registry
            // 执行面还没装配时,上限按磁盘设置回报(与装配后闸门实际拿到的是同一来源);
            // 这一步不建注册表、不落任何东西,纯健康探测仍保持只读
            if (live === null) await loadSettings()
            sendJson(res, 200, {
              ok: true,
              plugin: name,
              phase: 'execution',
              platform: PLATFORM,
              dataDir,
              workspace: resolved.cwd,
              // 工作目录只有两种来源: option 显式指定, 或当前会话 SessionHeader.cwd。
              // 取不到时 workspace 为 null 且 ok=false, 下面的字段如实留空
              workspaceSource: resolved.workspaceSource,
              workspaceReason: resolved.workspaceReason,
              sessionId: resolved.sessionId,
              // 配置读写位置与扫描锚点都跟随上面的 workspace,读方不必自己拼路径
              configFile: resolved.ok === true ? configPath(resolved.cwd) : null,
              defaultShell: resolved.shell,
              runtimeFile: runtimes.file,
              runtimeFileEnv: RUNTIME_FILE_ENV,
              bus: bus !== null,
              // 实例还没建起来时给出与装配后一样的上限,健康检查口径始终一致
              concurrency: live !== null
                ? live.concurrency()
                : { running: 0, queued: 0, limit: settings.maxConcurrent },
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