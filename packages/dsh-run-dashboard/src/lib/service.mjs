// 运行看板的服务层:把队列、运行记录、进程、日志串成一套完整的启停语义。
// 第 5 节(记录与操作)、第 6 节(徽章与按钮的状态侧)、第 13 节(宿主会话边界)的落地点在这里。
//
// 这一层不碰 HTTP、不碰 UI:路由与 Agent 工具都只是它的调用方。
//
// 四条不变量,改这个文件之前先读一遍:
//   1. 单配置不变量:同一个 configId 同时最多一条记录、一个在途启动事务。
//   2. 拉起之前的每一次落盘都是闸门:写不进运行记录就不拉起,记录删除并发 cancelled 终结帧。
//      拉起之后(`running` 及其后的状态)的落盘失败不回滚进程,只把盘留在上一版、每次状态变化重试。
//   3. 名额的取放时点固定:queued→building 取,beforeRun/build 结束、主命令拉起前放。
//   4. 记录消失只发一帧终结帧;状态变化才发状态帧。回灌流程内部不发帧。

import { createQueue } from './queue.mjs'
import { createProcessManager, timingsFor } from './process.mjs'
import { createOnceRunner, validateOnceConfiguration } from './once.mjs'
import { rangeCleared } from './process-output.mjs'
import { createRunStore } from './run-store.mjs'
import { runsPathOf } from './runs-store.mjs'
import { createSleepDetector, monotonicNow, raceMonotonic, wallNow } from './clock.mjs'
// 墙钟取时统一别名(测试注入 Date.now 时与这里一致)
const nowWall = wallNow
import { setTimeout as delay } from 'node:timers/promises'
import { isActiveOrUnconfirmed, isConfirmedTerminal, isPreparing, isUnconfirmed, promotedTerminalOf } from './state.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_FOLLOW_LINES, DEFAULT_LIMIT_LINES, DEFAULT_PAGE_LINES, MAX_LIMIT_LINES, readAfterByte, readBeforeLinePage, readTailPage } from './log-reader.mjs'
import { emptyLedger, retiredIdsOf, writeSupplement, SUPPLEMENT_VERSION, validateConfigId, validateGroupName } from './ledger.mjs'
import { resolveProfileRun, sdkCatalog, sdkProfileOf } from '../model/sdk-profile.js'
import { normalizeDockerServer, dockerServerInvalidField, serverIdOf } from './docker-servers.mjs'
import { probeDockerServer, spawnSshCommand, sshControl } from './ssh.mjs'
import { sshHostProbe } from './ssh-host.mjs'
import { localEnvironments } from './local-environments.mjs'
import { executionPaths, projectRootOf } from './remote-project.mjs'
import { createProjectMappings } from './project-mapping.mjs'
import { projectSnapshot } from './project-snapshot.mjs'
import { deliverProject } from './project-delivery.mjs'
import { planHooks } from '../model/run-hooks.js'
import { mergeEnv, posixQuote, validEnvironmentBin } from './targets.mjs'
import { probeSdk, sdkProgramOf } from './sdk-runtime.mjs'
import { detectLocalSdks as scanLocalSdks } from './sdk-detect.mjs'
import { sdkInvocation } from './sdk-launcher.mjs'
import { normalizeConfig } from './ledger.mjs'
import { renameTaskLabels } from './config-projection.mjs'
import { flatConfigOf, taskLabelOf } from './config-task.mjs'
import { legacyPathOf } from './migration.mjs'
import { snapshotOf } from './workspace.mjs'
import { applyOrderBatch, buildUnits, unitsAreSpaced } from './order.mjs'
import { LIST_OMIT_FIELDS, recordForSummary, recordSummary } from './record.mjs'
import { TASKS_FILE, VSCODE_DIR, detectFormat, parseTasksText } from './jsonc.mjs'
import { appendTask, generateTasksFile, removeTaskByLabel, taskTextOf } from './tasks-writer.mjs'
import { helpPayload, okResult, errorResult, validateArgs } from './toolface.mjs'
import { createConfigEditor } from './config-editor.mjs'
import { AI_GROUP, AI_ONCE_GROUP, createOnceTaskStore, onceTaskLabelOf } from './agent-tasks.mjs'
import { reconcile } from './reconcile.mjs'
import { expandVars, expandVarsDeep } from './vars.mjs'
import { createLogWriter } from './log-writer.mjs'
import { carrierInspectArgv, containerInspectState, containerNameOf, composeCommand, buildInvocation, CONTAINER_LOG_HOST_DIR, isContainerTargetType, newCarrierInstance, resolveConfigTarget, stopCarrierArgv, supportsWslHost } from './targets.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, KILL_TREE_TIMEOUT_MS, runPrepare, validateBuildShape } from './prepare.mjs'
import {
  LOG_MEMORY_DEFAULT_MIB,
  LOG_MEMORY_KEY,
  LOG_MEMORY_MAX_MIB,
  LOG_MEMORY_MIN_MIB,
  createSettingsStore,
  environmentTargetsOf,
  isValidLogMemory,
  normalizeSdk,
  settingsPathOf,
} from './settings.mjs'
import { createFrameHub, createFrameSource } from './frames.mjs'
import { createLogWindows } from './log-windows.mjs'
import { WINDOW_BYTES } from './frame-buffer.mjs'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const CONNECTION_UNCONFIRMED = '无法连接目标，未能确认'

// 未确认记录一批探测的整批上界:墙钟 5 秒(第 6 节、第 12 节 list)
export const PROBE_BATCH_BOUND_MS = 5 * 1000
// Agent stop 的阻塞上界:墙钟 60 秒,与强制停止自己的上界谁先到期谁生效
export const STOP_BLOCK_BOUND_MS = 60 * 1000
// 准备段取消时终止已创建进程的上界,与杀进程树共用同一个较短的值
export const CANCEL_KILL_BOUND_MS = KILL_TREE_TIMEOUT_MS
// 探测结果的四种去向在 state.mjs,这里只补一个「目标可达性检查」的墙钟上界
export const REACHABILITY_BOUND_MS = 5 * 1000
// 停止阻塞的轮询间隔:自己是一个独立上界,不能被 60 秒的总上界带成一次长等
const STOP_POLL_MS = 50

// 落盘闸门失败时的原因码:终结帧与返回都用它
export const WRITE_FAILED = 'write-failed'

export function subprocessUnavailable() {
  return { ok: false, code: ERR.INTERNAL, reason: 'subprocess-unavailable', message: '宿主没有可用的执行通道(subprocess.spawn)' }
}

// 准入失败的错误码(在第 6 节按钮表与第 12 节动作表里都是这些)
export const ERR = Object.freeze({
  CONFIG_NOT_FOUND: 'config/not-found',
  CONFIG_CORRUPTED: 'config/corrupted',
  CONFIG_INVALID: 'config/invalid',
  CONFIG_CONFLICT: 'config/conflict',
  SETTINGS_INVALID: 'settings/invalid-argument',
  TARGET_UNAVAILABLE: 'target/unavailable',
  RUN_CONFLICT: 'run/conflict',
  RUN_NOT_FOUND: 'run/not-found',
  RUN_NOT_RESTARTABLE: 'run/not-restartable',
  RUN_INVALID: 'run/invalid',
  RUN_CLEAR_REJECTED: 'run/clear-rejected',
  RUN_ABANDON_REJECTED: 'run/abandon-rejected',
  WORKSPACE_UNAVAILABLE: 'workspace/unavailable',
  STORE_CORRUPTED: 'store/corrupted',
  INTERNAL: 'internal',
})

// stop 的七种 outcome(第 12 节封闭清单)
export const STOP_OUTCOME = Object.freeze({
  DEQUEUED: 'dequeued',
  CANCELLED: 'cancelled',
  STOPPED: 'stopped',
  STOP_UNCONFIRMED_CLEANUP: 'stopUnconfirmedCleanup',
  STOP_UNCONFIRMED_LIVE: 'stopUnconfirmedLive',
  ALREADY_STOPPING: 'alreadyStopping',
  ALREADY_STOPPED: 'alreadyStopped',
})

// 取消重启时五种情况共用的 reason
export const RESTART_CANCELLED = 'restart-cancelled'

// 业务错误里只回带「确实有值」的附加字段:undefined 不落进响应
function deleteUndefined(object) {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) delete object[key]
  }
  return object
}

// 工作区事务在「读不出来」那一层只给 reason/detail,不给错误码(它自己也可能是 code 以外的形状)。
// Agent 的配置类动作要的是带 code 的业务错误:补上缺的那个码,其余字段原样保留
function withCode(result, fallbackCode) {
  if (typeof result?.code === 'string' && result.code !== '') return result
  return { ...result, code: fallbackCode }
}

function sdkItemsOf(settings) {
  return (settings.sdks ?? []).map(sdk => {
    const available = resolveConfigTarget(settings, { sdkId: sdk.sdkId }).ok
    return {
      id: sdk.sdkId,
      ...(sdk.targetId ? { targetId: sdk.targetId } : {}),
      type: sdk.type,
      label: sdk.name,
      bin: sdk.binDir,
      env: Object.fromEntries(Object.keys(sdk.env ?? {}).sort().map(key => [key, sdk.env[key]])),
      isDefault: sdk.isDefault === true,
      available,
      reason: available ? null : 'sdk-not-found',
      source: sdk.source ?? 'manual',
    }
  })
}

// 记录被新的一次运行复用时,alreadyStopped 的 detail
export const REUSED_DETAIL = '记录已被新的一次运行复用'
// 放弃确认写进历史提示的那一段
export const ABANDON_NOTE = '已放弃退出确认,进程可能仍存活,DSH 不再管理它'

// 工作区标识段取哈希前多少位十六进制:r24 L665 固定 32(128 位),与全局运行记录归属同源
const WORKSPACE_DIR_HEX = 32
// configId 的最大长度,与账本校验一致
const CONFIG_ID_MAX = 64
// 取消重启的提示
const RESTART_CANCELLED_STOPPED_NOTE = '重启已取消,服务已停止'
const RESTART_CANCELLED_WRITE_NOTE = '重启已取消,运行记录文件写入失败'
const START_WRITE_FAILED_NOTE = '启动已取消,运行记录文件写入失败'
const WRITE_FAILED_DETAIL = '运行记录文件写入失败'

// 工作区标识:r24 L665 固定为 canonical 工作区路径的 SHA-256 取前 32 个十六进制字符,
// 在宿主侧计算,记录归属与日志目录用同一个值
export function workspaceIdOf(workspace) {
  return createHash('sha256').update(workspace ?? '').digest('hex').slice(0, WORKSPACE_DIR_HEX)
}

/**
 * 持有机上的日志文件位置:每个 configId 一个文件,按工作区标识分子目录。
 * 默认是宿主数据目录下的 logs/<标识>/;容器类目标绑定挂载到持有机的固定目录
 * /var/log/dsh-run,容器内路径与持有机路径同形(容器里 /var/log/dsh-run/<标识>/<configId>.log
 * 落到持有机 /var/log/dsh-run/<标识>/<configId>.log)。工作区是绝对路径,不能直接当目录名。
 */
export function logPathIn(dataDir, workspace, configId, { container = false, hostDir = CONTAINER_LOG_HOST_DIR } = {}) {
  const root = container === true ? (hostDir ?? CONTAINER_LOG_HOST_DIR) : join(dataDir, 'logs')
  return join(root, workspaceIdOf(workspace), `${configId}.log`)
}

const AGENT_PAGE_DEFAULT = 20
const AGENT_PAGE_MAX = 100
const AGENT_READ_ARG_KEYS = Object.freeze(['state', 'configId', 'lang', 'type', 'source', 'available', 'part', 'group', 'section', 'limit', 'offset'])

// Agent 只读动作的统一分页投影：输出页、总数、实际分页参数与下一页游标。
function agentPage(items, limit, offset) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, AGENT_PAGE_MAX) : AGENT_PAGE_DEFAULT
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
  const page = items.slice(safeOffset, safeOffset + safeLimit)
  const nextOffset = safeOffset + page.length < items.length ? safeOffset + page.length : null
  return {
    items: page,
    total: items.length,
    offset: safeOffset,
    limit: safeLimit,
    truncated: nextOffset !== null,
    nextOffset,
  }
}

function hasAgentReadArg(args) {
  return args !== null && typeof args === 'object' && AGENT_READ_ARG_KEYS.some((key) => Object.hasOwn(args, key))
}

function languageOfConfig(config) {
  return typeof config?.sdkProfileId === 'string' && config.sdkProfileId.trim() !== ''
    ? config.sdkProfileId.trim().toLowerCase()
    : null
}

function scanPartResultOf({ full, snapshot, args }) {
  if (args.part === 'summary') {
    return okResult({
      part: 'summary',
      corrupted: full.corrupted,
      reason: full.reason,
      corruptedReasons: full.corruptedReasons,
      revision: full.revision,
      legacy: full.legacy,
      counts: {
        configs: full.configs.length,
        groups: full.groups.length,
        unownedTasks: full.unownedTasks.length,
        runs: full.runs.length,
      },
      ...(full.legacyPath !== undefined ? { legacyPath: full.legacyPath } : {}),
      ...(full.settingsCorrupted === true ? { settingsCorrupted: true } : {}),
    })
  }
  const corruptedPartInfo = full.corrupted
    ? { corrupted: true, reason: full.reason, corruptedReasons: full.corruptedReasons }
    : { corrupted: false }
  if (args.part === 'configs') {
    const legacyRows = new Map(full.configs.map((row) => [row.configId, row]))
    const rows = snapshot.ok === false
      ? []
      : (snapshot.configs ?? []).map((config) => {
          const base = legacyRows.get(config.configId) ?? {}
          return {
            configId: config.configId,
            label: config.label ?? null,
            group: config.group ?? null,
            lang: languageOfConfig(config),
            command: config.command ?? null,
            args: Array.isArray(config.args) ? [...config.args] : [],
            targetId: base.targetId ?? null,
            hidden: base.hidden === true,
            runnable: base.runnable === true,
            reason: base.reason ?? null,
            ...(base.runId !== undefined ? { runId: base.runId, state: base.state } : {}),
          }
        })
    const filtered = rows.filter((row) => {
      if (typeof args.group === 'string' && row.group !== args.group) return false
      if (typeof args.lang === 'string' && row.lang !== args.lang) return false
      return true
    })
    const page = agentPage(filtered, args.limit, args.offset)
    return okResult({ part: 'configs', items: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset, ...corruptedPartInfo })
  }
  if (args.part === 'groups') {
    const page = agentPage(full.groups, args.limit, args.offset)
    return okResult({ part: 'groups', items: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset, ...corruptedPartInfo })
  }
  if (args.part === 'unowned') {
    const page = agentPage(full.unownedTasks, args.limit, args.offset)
    return okResult({ part: 'unowned', items: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset, ...corruptedPartInfo })
  }
  return errorResult(ERR.RUN_INVALID, { parameter: 'part', reason: 'unsupported-part' })
}

/**
 * 服务依赖注入:
 *   dataDir          运行记录与日志的根目录
 *   spawnProcess     宿主提供的拉起函数
 *   resolveExecutable 命令存在性
 *   loadWorkspace    返回 { ok, configs, groups, corrupted } —— 读并对账一个工作区的配置
 *   inspectWorkspace 可选的工作区取证来源:返回 { tasksOk, tasksLabels, ledgerOk, migration, legacyExists }
 *   scanWorkspace    可选的 Agent 面读取来源:store.scan(不进锁、两组读取 + 双指纹)
 *   settingsOf       可选的全局设置来源;缺省读 dataDir 下的设置文件
 *   logger           日志
 *   timings          每种目标类型的停止时长
 *   stopBlockBoundMs Agent stop 阻塞上界,省略时使用 STOP_BLOCK_BOUND_MS
 */
export function createService({ dataDir, spawnProcess, canSpawn = () => typeof spawnProcess === 'function', resolveExecutable, loadWorkspace, settingsStore: providedSettings, logger = console, timings, stopBlockBoundMs = STOP_BLOCK_BOUND_MS, deepSearch, windowBytes = WINDOW_BYTES, inspectWorkspace: providedInspect, scanWorkspace: providedScan, onSettingsSaved = null, workspaceStore = null, containerLogHostDir = CONTAINER_LOG_HOST_DIR, inspectCarrier = run }) {
  const events = new EventEmitter()
  const queue = createQueue()
  const admittedDestinations = new Map()
  const projectMappings = createProjectMappings(dataDir)
  const pendingDrops = new Set()
  // 单实例日志内存上限:装配方给函数时每次求值(设置页保存后下一次请求就生效),给数字时固定
  const capacityOf = typeof windowBytes === 'function' ? () => windowBytes() : () => windowBytes

  // Agent 面的工作区读取:装配方接 store.scan(不进锁、两组读取 + 双指纹)时用它。
  // 没接时退回锁内读取,并把结构转成 Agent 面要的形状
  const scanWorkspace =
    typeof providedScan === 'function'
      ? (workspace) => providedScan(workspace)
      : async (workspace) => {
          const loaded = await loadWorkspace(workspace)
          if (loaded.ok === false) {
            return { ok: false, corrupted: true, reason: loaded.reason ?? null, tasksOk: true, tasksLabels: [], ledgerOk: true, migration: null, legacyExists: false }
          }
          return {
            ok: true,
            revision: loaded.revision ?? null,
            // 本地测试夹具的 loadWorkspace 常是手写对象(没有真实 runnable 判定):已给的照用,
            // 缺的按 start 同一口径补判(空命令即 command-missing),避免 scan 与 start 说法打架
            configs: (loaded.configs ?? []).map((config) => {
              if (config.runnable !== undefined) return { ...config, reason: config.reason !== undefined ? config.reason : null }
              const commandMissing = typeof config.command !== 'string' || config.command.trim() === ''
              return {
                ...config,
                runnable: commandMissing === false,
                reason: commandMissing ? 'command-missing' : null,
              }
            }),
            groups: loaded.groups ?? [],
            unownedTasks: loaded.unownedTasks ?? [],
            migration: loaded.migration ?? null,
            legacyExists: loaded.legacyExists === true,
            migrated: loaded.migrated === true,
          }
        }

  // 工作区原始取证(任务与账本的解析结果、迁移记录)。装配方没接这个来源时,取证退回
  // 「两样都当作解析得出、没有迁移记录」,legacy 就按未迁移如实给出
  const inspectWorkspaceConfig =
    typeof providedInspect === 'function'
      ? (workspace) => providedInspect(workspace)
      : async () => ({ tasksOk: true, tasksLabels: [], tasksReason: null, ledgerOk: true, ledgerReason: null, migration: null, legacyExists: false })

  // 容器类目标这一代日志落在持有机固定目录:进程内按 runId 冻结(真值 = 容器类),
  // 与承载实例标识同一套生命周期;宿主重启后由 recover() 按当前设置回灌。
  // 日志路径不落盘:记录字段封闭清单(RECORD_FIELDS)不变,新旧盘面互认
  const containerRunOfRunId = new Map()
  // 远端日志归属:运行在 docker-remote 持有机上的记录,日志不在本机可直达位置。
  // 与容器冻结同一生命周期，重启时优先使用写入时的归属。
  const REMOTE_LOG_TARGET_TYPE = 'docker-remote'
  const remoteLogRunIds = new Set()
  const isContainerRun = (runId) => containerRunOfRunId.get(runId) === true
  // 按记录求这一代的日志路径:冻结标志为真才走持有机固定目录,其余目标留在数据目录
  const logPathForRecord = (record) => {
    const container = isContainerRun(record.runId)
    return logPathIn(dataDir, record.workspace, record.configId, container ? { container: true, hostDir: containerLogHostDir } : {})
  }
  const store = createRunStore({
    dataDir,
    logPathOf: logPathForRecord,
  })

  // 每次启动事务的承载实例标识:每次启动唯一生成,不复用。
  // 按启动时的目标控制本次任务，不随配置编辑切换服务器。
  const instances = new Map()
  const instanceOf = (runId) => instances.get(runId)?.instance ?? null

  // 保留窗口登记:每条记录当前代的窗口、上一代的死窗口,以及一次读取的前置解析。
  // READ 侧(log 与深搜)与帧通道共用同一份:窗口起点、DSH 写入位置只有一个来源
  const logWindows = createLogWindows({
    capacityOf,
    pathOf: logPathForRecord,
    // 写失败进行中被外部截短:写入位置已重置到新文件末尾,把这件事落进记录并发一帧
    onShrink: (runId, { fileSize }) => {
      const current = store.byRunId(runId)
      if (current === null) return
      store.update(runId, { droppedBytes: Math.max(0, current.droppedBytes ?? 0) })
      void store.persist()
      events.emit('record-changed', runId)
      void fileSize
    },
    // 文件被外部替换:这是记录的一代更替(L859),新代要落进记录再广播——
    // 不落盘的话重启后又回到旧代,快照与游标判断都会对着旧代算。
    // 落盘用可等待的那条链:调用方(log/深搜)要靠它保证「读到的新代已经持久化」
    onReplace: (runId, info) => {
      const current = store.byRunId(runId)
      if (current === null) return null
      const window = logWindows.peek(runId)
      const observed = window !== null && window.runSeq() === info.newSeq ? info.newSeq : window?.runSeq() ?? info.newSeq
      const nextSeq = Math.max(current.runSeq + 1, observed)
      store.update(runId, { runSeq: nextSeq })
      // 深搜快照按代次失效:换代之后旧快照的坐标不再属于这一代
      deepSearch?.noteRunSeq?.(runId, nextSeq)
      frames?.noteReplace?.(runId, { ...info, newSeq: nextSeq, oldSeq: current.runSeq, fileSize: info.fileSize })
      events.emit('record-changed', runId)
      return store.persist().catch(() => {})
    },
  })

  // 帧通道:三种帧的广播、保留窗口与订阅连接。记录摘要只从 store 读,窗口只服务续发
  const frames = createFrameSource({
    records: () => store,
    capacityOf,
    windows: logWindows,
    logger,
  })
  const frameHub = createFrameHub({
    logger,
    recordOf: (runId) => store.byRunId(runId),
    // 面板连接断开时回收它名下的深搜快照:页面刷新、插件重载之后是另一条连接
    onConnectionClosed: (clientId) => deepSearch?.releasePanel(clientId),
  }).attach(frames)

  // 深搜的保留窗口读取口:w11 核准的同步契约 { startByte, writtenPos }。
  // startByte 是窗口里最老那个字节,**窗口为空时等于 writtenPos**(读取侧靠这一条判「窗口为空」);
  // 多看一眼死窗口,让放弃确认之后旧进程写下的字节仍按那一代的窗口解释。
  // 同步路径只在容量变小时立刻裁员(不需要 IO);变大哭由读取路径的 resolve 回读补齐——
  // 这里若是先把 capacity 属性改掉,resolve 就看不出「需要 restore」了
  const shrinkToCapacity = (window) => {
    const wanted = capacityOf()
    if (window.capacity() > wanted) window.setCapacity(wanted)
  }
  const windowOfRecord = (record) => {
    if (record === null || record === undefined) return { startByte: 0, writtenPos: 0 }
    const live = logWindows.peek(record.runId)
    const current = live !== null && live.runSeq() === record.runSeq ? live : null
    if (current !== null) {
      shrinkToCapacity(current)
      return { startByte: current.range().startByte, writtenPos: current.writtenPosition() }
    }
    const previous = logWindows.deadOf(record.runId)
    if (previous !== null && previous.runSeq() === record.runSeq) {
      shrinkToCapacity(previous)
      return { startByte: previous.range().startByte, writtenPos: previous.writtenPosition() }
    }
    return { startByte: 0, writtenPos: 0 }
  }

  /**
   * 可 await 的窗口提供口(深搜快照用):先按当前状态 resolve 一次,再取那一份稳定值。
   * 与同步 windowOf 逐字段相同,区别是返回前已经过 resolve,所以:
   *   - 调大容量后窗口已从文件回读补齐,给的是补齐后的起点;
   *   - 重启回灌(写入位置未知、非刚清空)已按文件现状重建,首读不会是 0。
   * 同步口只裁员不扩容(不能 IO),所以升容量后的第一次深搜必须走这个口。
   * 空窗口的约定不变:startByte === writtenPos。
   */
  // 深搜要的同句柄形态:整段读取都在 consume 里用这一次 resolve 给的 handle 完成,
  // 回调返回后适配器立刻关句柄,调用方拿不到也用不了(w17 契约第一节)。
  // 不传 consume 时退回只给窗口位置的形态。
  const windowOfResolved = async (record, consume = null) => {
    if (record === null || record === undefined) return { startByte: 0, writtenPos: 0 }
    if (typeof consume === 'function') {
      // 交给 logWindows 在它自己打开的句柄上跑完,close 由它的 finally 负责。
      // 这里不给任何路径信息 —— 回调只能通过 handle 读这一次 resolve 认定的那个文件
      return await logWindows.resolve(record, consume)
    }
    const resolved = await logWindows.resolve(record)
    // resolve 期间可能换代(清空点、外部替换):必须按**当下**的记录取窗口,
    // 拿调用方手里那份旧记录去查会落到死窗口上,给出上一代的位置。
    // 调用方可能刚用旧句柄量过内容,所以这里如实把「换代了」也交出去,让它把旧快照作废
    const latest = store.byRunId(record.runId)
    if (latest === null) return { startByte: 0, writtenPos: 0 }
    const window = windowOfRecord(latest)
    return resolved.replaced === true ? { ...window, replaced: true, runSeq: latest.runSeq } : window
  }

  // 记录删掉之后终结帧仍要带代次:记下每条记录最后见过的代次
  const lastSeq = new Map()
  // 记录消失的原因:runId → 'cleared' | 'cancelled' | 'host-interrupted'。
  // 只留最近一批,免得一条长会话里无限增长
  const removedReasons = new Map()
  const REMOVED_REASONS_MAX = 200
  const rememberSeq = () => {
    for (const record of store.all()) lastSeq.set(record.runId, record.runSeq)
  }
  const seqOf = (record) => {
    if (record !== null && record !== undefined) lastSeq.set(record.runId, record.runSeq)
    return lastSeq.get(record?.runId) ?? 1
  }

  // 状态帧:记录状态变化时发一帧。hole 非空时发恢复帧(额外带空洞三键)
  const publishState = (runId, hole) => {
    const record = store.byRunId(runId)
    if (record === null) return
    seqOf(record)
    if (hole !== undefined && hole !== null) frames.recovery(record, hole)
    else frames.state(record)
  }

  // 终结帧:cleared/cancelled/interrupted 之后记录消失,abandoned 之后记录还在。
  // 只有 cancelled 在「主命令可能已经创建且终止不了」时才带实例标识键,其余一律不带
  const publishEnd = (runId, reason, extra) => {
    const record = store.byRunId(runId)
    const runSeq = record === null ? (lastSeq.get(runId) ?? 1) : seqOf(record)
    frames.end(runId, runSeq, reason, extra)
  }

  // 全局设置:目标与 SDK 条目。写入由它自己的锁串行。
  const settingsStore = providedSettings ?? createSettingsStore({ dataDir })
  // 承载程序的运行目录在目标内；本机启动器仍要显式提供宿主目录。
  const launch = spec => spec.kind === 'ssh'
    ? spawnSshCommand(spec.server, spec.command, settingsStore.passwordOf)
    : spawnProcess(spec.cwd === undefined ? { ...spec, cwd: process.cwd() } : spec)

  // 每个 runId 的动作代数:晚到的异步结果先比代数,记录已经不在发起时的状态就静默丢弃
  const generations = new Map()
  const generationOf = (runId) => generations.get(runId) ?? 0
  // 排队中的新副本与仍在服务的旧副本有不同的所有者，只有相应一方确认结束才释放。
  function releaseProject(delivery, runId) {
    if (!delivery) return
    const seq = store.byRunId(runId)?.runSeq
    const generation = generationOf(runId)
    const job = delivery.drop().then(async removed => {
      if (removed) return
      const text = '未能清理远程项目副本，请检查主机连接和临时目录。'
      logger?.warn?.(`[run-dashboard] ${text}`)
      if (seq !== undefined && generationOf(runId) === generation && store.byRunId(runId)?.runSeq === seq) {
        noteHistory(runId, text)
        await commit(runId)
      }
    }).catch(() => logger?.warn?.('[run-dashboard] 无法记录项目清理结果')).finally(() => pendingDrops.delete(job))
    pendingDrops.add(job)
  }
  function discardAdmission(runId) {
    releaseProject(admittedDestinations.get(runId)?.delivery, runId)
    admittedDestinations.delete(runId)
  }
  function releaseInstance(runId) {
    releaseProject(instances.get(runId)?.delivery, runId)
    instances.delete(runId)
  }
  const bumpGeneration = runId => {
    discardAdmission(runId)
    generations.set(runId, generationOf(runId) + 1)
  }

  // 用户点名停过的记录:forceStop 不经 stopGracefully,handle.stopRequested 不会被它置真,
  // 记录还停在 running 时进程被强停就等于用户点了停止。exit 事件到来的归属表要看这个标记
  const userStopRequested = new Set()
  const markUserStopRequested = (runId) => userStopRequested.add(runId)
  const clearUserStopRequested = (runId) => userStopRequested.delete(runId)

  let shuttingDown = false
  const probeLifetime = new AbortController()
  const injectedTimings = timings
  const stopTimingsOf = (type) => injectedTimings === undefined ? timingsFor(type) : (injectedTimings(type)?.[type] ?? injectedTimings(type))
  // 优雅停止要覆盖「优雅上界 + 强停上界」；直接强停的调用方已消耗掉强停上界，不能再从零开始计时。
  const stopBudget = runId => {
    const timing = stopTimingsOf(instances.get(runId)?.target.type ?? 'local')
    return timing.gracefulMs + timing.forceMs
  }
  const hostAbsent = error => error.code === 3 && String(error.stderr).trim() === 'dsh-rd: absent'
  async function sendRemoteStop(target, instance, force = true) {
    const command = stopCarrierArgv({ target, instance, force }).at(-1)
    try { await sshControl(target.server, command, settingsStore.passwordOf) }
    catch (error) { if (target.type !== 'ssh' || !hostAbsent(error)) throw error }
  }
  function makeStopCarrier(target, instance) {
    const argv = stopCarrierArgv({ target, instance })
    if (argv === null) return undefined
    if (target.server) return force => sendRemoteStop(target, instance, force)
    return async () => {
      const output = { maxBytes: 4 * 1024 }
      const child = launch({ argv, stdio: { stdin: 'ignore', stdout: output, stderr: output }, graceMs: PROBE_BATCH_BOUND_MS, env: process.env })
      // rm 非零也可能已经不存在，最终以同名实例的复核为准。
      const result = await raceStop(wallNow() + PROBE_BATCH_BOUND_MS, child.done)
      if (result === WALL) {
        child.terminate?.({ force: true })
        throw new Error('移除容器超时')
      }
    }
  }
  const processes = createProcessManager({
    hasInstance: runId => instances.has(runId),
    spawnProcess: spec => {
      // 打开 writer 与解析命令都可能跨过卸载，最后一次检查要紧贴 spawn。
      if (shuttingDown) throw new Error('服务正在卸载')
      return launch(spec)
    },
    resolveExecutable,
    timings: stopTimingsOf,
    // 终止发不出去时按「无法确认退出」处理:这一格不进 stopping、不等上界
    signalFailedOf: () => signalFailures,
    // 承载探针:容器类目标按名字查有没有残留
    carrierProbe: async ({ target, instance }) => {
      const argv = carrierInspectArgv({ target, instance })
      if (argv === null) return 'clean'
      try {
        const result = target.server?.auth === 'password'
          ? await sshControl(target.server, argv[0], settingsStore.passwordOf)
          : await inspectCarrier(argv[0], argv.slice(1), { timeout: PROBE_BATCH_BOUND_MS, windowsHide: true })
        return target.type === 'ssh' ? 'live' : containerInspectState(result, instance)
      } catch (error) {
        if (target.type === 'ssh') return hostAbsent(error) ? 'clean' : 'unknown'
        // 只有引擎明确指出本实例不存在才是清理成功，连接失败不是退出回执。
        const missing = /^(?:Error(?: response from daemon)?: )?No such (?:object|container): (\S+)$/i.exec(String(error?.stderr ?? '').trim())
        return error?.code === 1 && !error.killed && missing?.[1] === containerNameOf(instance) ? 'clean' : 'unknown'
      }
    },
    // 输出帧:成功写进文件的那一段字节。写失败丢掉的字节没有帧,由恢复帧交代。
    // 帧携带的就是落盘的那几个原始字节:从 text 重新编码会改写非法 UTF-8 与 BOM,字节区间就对不上了
    onOutput: (runId, chunk) => {
      const record = store.byRunId(runId)
      if (record !== null) {
        const buffer = Buffer.isBuffer(chunk.buffer) ? chunk.buffer : Buffer.from(String(chunk.text ?? ''), 'utf8')
        frames.output(runId, record.runSeq, { startByte: chunk.byteStart, endByte: chunk.byteEnd, buffer })
      }
      events.emit('output', runId, chunk)
    },
    onExit: (runId, info) => finishRun(runId, info),
    onAutoForceFailed: (runId, { handle, result }) => {
      const record = store.byRunId(runId)
      if (shuttingDown || record?.state !== 'stopping' || processes.handleOf(runId) !== handle) return
      const message = result.reason === 'signal-failed' ? '强制停止信号发送失败,无法确认退出' : '强制停止已超时,进程可能仍在运行'
      return unconfirmedLiveNow(runId, record.restartTransaction === 'stopping', message)
    },
    // 写端先发现文件被换掉:立刻让读取侧解析一次,由它按新文件换代并广播出去。
    // 写端不自己换代——读与写必须从同一份登记里取代次,否则两边会各记一套
    onFileReplaced: (runId) => {
      const record = store.byRunId(runId)
      if (record === null) return
      void logWindows.resolve(record).catch(() => {})
    },
    onWriterState: (runId, state) => {
      // 写失败的五个字段随记录落盘(第 13 节)
      const patch = {
        logWriteFailed: state.logWriteFailed ?? false,
        logWriteFailedReason: state.logWriteFailedReason ?? null,
        logWriteFailedReasonDetail: state.logWriteFailedReasonDetail ?? null,
        droppedBytes: state.droppedBytes ?? 0,
        logWriteFailedCount: state.logWriteFailedCount ?? 0,
      }
      const next = store.update(runId, patch)
      if (next === null) return
      if (state.recovered === true) {
        // 恢复帧:这一代的 droppedBytes 不归零,额外三键只在这一帧上。
        // 恢复之后重新写出时窗口会从空洞之后接上,这里先把写入位置推过去
        frames.advance(runId, state.holeEndByte ?? state.writtenPos ?? 0)
        publishState(runId, {
          droppedBytesNow: state.droppedBytesNow ?? 0,
          holeStartByte: state.holeStartByte ?? 0,
          holeEndByte: state.holeEndByte ?? 0,
        })
      } else {
        // 写失败第一次发生与失败期间原因变化:普通状态帧。持续失败期间不再发帧
        publishState(runId)
      }
      events.emit('record-changed', runId)
      void store.persist()
    },
  })

  // 优雅信号发不出去的目标:记录 runId → 原因。停止路径看到它就当场落 live
  const signalFailures = new Map()
  const onceRunner = createOnceRunner({
    checkSpawn: () => canSpawn() ? null : subprocessUnavailable(),
    spawnProcess: spec => {
      if (shuttingDown) throw new Error('服务正在卸载')
      return launch(spec)
    },
    materializeInvocation: processes.materializeInvocation,
    dropScriptFile: processes.dropScriptFile,
  })
  const onceTasks = createOnceTaskStore()

  function rememberOnceTask({ workspace, configuration }) {
    const validated = validateOnceConfiguration(configuration)
    if (validated.error !== undefined) return null
    const value = validated.value
    const label = onceTaskLabelOf(value)
    return onceTasks.add(workspace, {
      label,
      taskLabel: label,
      command: value.command,
      args: [...value.args],
      options: { cwd: value.options.cwd ?? null, env: { ...value.options.env } },
      targetId: null,
      group: AI_ONCE_GROUP,
      hidden: false,
      build: null,
      beforeRun: [],
      runnable: false,
      reason: 'once-only',
      ephemeral: true,
    })
  }

  // 准备阶段占位原因:runId → { phase, startedAt(单调), occupier }
  const preparing = new Map()
  const prepareChildren = new Map()

  // 状态帧的唯一出口:凡是记录状态变化的地方都调它,别处不要再自己发。
  // refreshPositions 与回灌不调:前者只改排队位置、后者按「回灌流程内部不发帧」处理
  function changed(runId) {
    publishState(runId)
    events.emit('record-changed', runId)
  }

  // 记录消失时只发终结帧,不发状态帧:记录已经不在了,构不成状态帧的载荷。
  // 消失原因记一笔:之后对同一个 runId 的读取要分得清「被清理」与「被删除」。
  // 消失即回收日志归属冻结,复用到别的目标时重新按新目标判
  function gone(runId, reason, extra) {
    removedReasons.set(runId, reason)
    while (removedReasons.size > REMOVED_REASONS_MAX) removedReasons.delete(removedReasons.keys().next().value)
    publishEnd(runId, reason, extra)
    containerRunOfRunId.delete(runId)
    remoteLogRunIds.delete(runId)
    frames.forget(runId)
    logWindows.forget(runId)
    lastSeq.delete(runId)
    events.emit('record-removed', runId)
  }

  // 被 run.clear 清理的记录读取返回 log/deleted;因取消、中断、宿主重启被删除的返回 run/not-found
  const removedAsCleared = (runId) => removedReasons.get(runId) === 'cleared'

  // 记录状态变化之后的统一收尾:发状态帧 + 重试上一次失败的落盘。
  // 拉起之后的落盘失败不回滚进程,所以这里不看结果,只留一次机会让它追上
  async function commit(runId) {
    changed(runId)
    const result = await store.persist()
    return result
  }

  // 闸门:拉起之前的落盘。写不进就按事务失败处理
  async function gateWrite(firstClearId) {
    const result = await store.persist(firstClearId)
    return result.ok === true
  }

  // 事务失败:记录删除、cancelled 终结帧。extra 只在拉起阶段终止不了时带实例标识
  function failTransaction(runId, extra) {
    queue.cancel(runId)
    store.remove(runId, 'cancelled')
    refreshPositions()
    gone(runId, 'cancelled', extra)
  }

  // 进程退出:按宿主中断与退出码是否为 0 落终态
  async function finishRun(runId, { code, handle }) {
    // 日志关闭可能晚于探测结算，旧句柄不能认领复用后的运行。
    const binding = instances.get(runId)
    if (!binding || binding.instance !== handle.instance) return
    // 卸载仍落中断态。只有本地托管范围已确认清空时，给下一宿主留下该代回执。
    if (shuttingDown) {
      const current = store.byRunId(runId)
      if (current?.state === 'stop-unconfirmed-live' && handle.targetType === 'local' && typeof handle.child.waitForExit === 'function') {
        store.update(runId, { localExitSeq: current.runSeq })
        await store.persist()
      }
      return
    }
    const generation = generationOf(runId)
    let record = store.byRunId(runId)
    if (record === null) return
    // 重启和客户端自行退出同样要确认容器状态。普通停止在下方结合其停止方式处理。
    const restarting = record.restartTransaction === 'stopping'
    const naturalExit = record.state === 'running' && !handle.stopRequested && !userStopRequested.has(runId)
    const checkContainer = isContainerTargetType(handle.targetType) && (restarting || naturalExit)
    if (checkContainer || (handle.targetType === 'ssh' && (code === null || code === 255 || restarting))) {
      const carrier = await processes.carrierState(handle)
      record = store.byRunId(runId)
      if (generationOf(runId) !== generation || !['running', 'stopping'].includes(record?.state)) return
      if (carrier === 'dirty') {
        discardAdmission(runId)
        store.toCarrierDirty(runId)
        await commit(runId)
        return
      }
      if (carrier !== 'clean') {
        await unconfirmedLiveNow(runId, record.restartTransaction === 'stopping', CONNECTION_UNCONFIRMED)
        return
      }
    }
    // 重启的停止段:旧实例退出是为了拉起新实例,不落终态。
    // 旧实例确认退出后进入重启的准备段:全程 restarting,restartTransaction=preparing,
    // 排进 FIFO 等名额(L338:排进 FIFO 时还不占名额,轮到它时才占)
    if (record.state === 'stopping' && record.restartTransaction === 'stopping') {
      releaseInstance(runId)
      const position = queue.enqueue(runId)
      store.update(runId, { state: 'restarting', restartTransaction: 'preparing', queued: true, queuePosition: position })
      refreshPositions()
      changed(runId)
      await store.persist()
      void pump()
      return
    }
    const from = record.state
    if (from !== 'running' && from !== 'stopping') return
    // 第 6 节归属的第 1 条:「当时」指停止结果被处理那一刻记录处于 stopping,
    // 或者这次退出是用户点了停止(优雅/强制信号已经发出)造成的。
    // forceStop 的返回可能比 exit 事件早,此刻记录还停在 running,但 handle.stopRequested
    // 已经被 forceStop 置为真——这一条把「用户点名停的」与「进程自己退的」分开
    const userStop =
      from === 'stopping' || handle?.stopRequested === true || signalFailures.has(runId) || userStopRequested.has(runId)
    if (userStop) {
      // 客户端退出不能证明远端程序退出。
      const instance = handle?.instance ?? instanceOf(runId)
      const target = handle?.target ?? null
      let carrier = 'clean'
      if (instance !== null && target !== null) {
        try {
          carrier = await processes.carrierState({ target, instance })
        } catch {
          carrier = 'unknown'
        }
      }
      if (generationOf(runId) !== generation || !['running', 'stopping'].includes(store.byRunId(runId)?.state)) return
      if (carrier !== 'clean' && carrier !== 'dirty') {
        await unconfirmedLiveNow(runId, false, CONNECTION_UNCONFIRMED)
        return
      }
      if (carrier === 'dirty') {
        const dirty = store.toCarrierDirty(runId)
        clearUserStopRequested(runId)
        if (dirty !== null) {
          changed(runId)
          await commit(runId)
        }
        return
      }
    }
    const next = store.toTerminal(runId, {
      interrupted: false,
      userStopRequested: userStop,
      exitCode: code,
    })
    // 详情区第 3 项:失败阶段写「退出」;退出码在落终态时已归一化
    noteTerminalFailure(runId, next)
    // 落终态时把中断前状态写进历史提示(复用的记录不写,见 interruptedFrom 那一条)
    if (next !== null) noteInterrupted(next.runId, record.interruptedFrom)
    signalFailures.delete(runId)
    clearUserStopRequested(runId)
    bumpGeneration(runId)
    releaseInstance(runId)
    await commit(runId)
    events.emit('terminal', next)
    // 名额释放后立刻尝试推进队列
    void pump()
  }

  // 历史提示:单值字段,随记录落盘(详情区第 4 项从记录里读,刷新页面也看得到)。
  // 「合并显示」的规则在这里实现;「整体覆盖」由调用方先 setHistory 清空再写入
  const historyOf = (runId) => store.byRunId(runId)?.history ?? null
  function setHistory(runId, text) {
    if (text === null || text === undefined || text === '') return
    const parts = [historyOf(runId), text].filter((part) => typeof part === 'string' && part !== '')
    store.update(runId, { history: parts.join(';') })
  }
  function noteInterrupted(runId, interruptedFrom) {
    if (interruptedFrom === null || interruptedFrom === undefined) return
    setHistory(runId, `中断前状态:${interruptedFrom}`)
  }
  function noteHistory(runId, text) {
    setHistory(runId, text)
  }

  // 详情区第 3 项:失败类终态才写失败阶段;阶段已经由失败来源写过时不覆盖。
  // 退出码在落终态时统一归一化,未知值记为 UNKNOWN_EXIT_CODE
  function noteTerminalFailure(runId, next) {
    if (next === null || next.state !== 'failed-exit') return
    const record = store.byRunId(runId)
    if (record === null || record.failureStage !== null) return
    store.update(runId, {
      failureStage: '退出',
    })
  }

  // 推进队列:没人占名额就从 FIFO 取下一个,进入清空点、拉起进程。
  // 重入保护:pump 在多个动作之后都会被调用,并发进来会让准备阶段失去串行性。
  // 后来的调用不重复推进——在跑的那一次推进结束后会自己再看一眼队列,
  // 所以「刚入队就要看到新代次」的重启也能拿到结果。
  let pumping = null
  async function pump() {
    // 同一个 tick 里只留一次推进:并发的 pump 全部等同一个正在跑的推进,
    // 由它结束时的那一轮收尾处理新入队的记录
    while (pumping !== null) await pumping
    if (shuttingDown) return
    const current = drainOnce()
      .catch((error) => {
        logger?.warn?.(`[run-dashboard] 推进队列失败: ${String(error?.message ?? error)}`)
      })
      .finally(() => {
        pumping = null
      })
    pumping = current
    await current
  }

  async function drainOnce() {
    if (!queue.isIdle()) return
    for (;;) {
      if (shuttingDown) return
      const runId = queue.acquire()
      if (runId === null) return
      const admission = admittedDestinations.get(runId)
      admittedDestinations.delete(runId)
      let outcome
      try { outcome = await runTransaction(runId, admission) }
      finally { releaseProject(admission?.delivery, runId) }
      // 名额在事务里已经释放;队列还有人就接着推进下一个
      if (outcome === 'done' && queue.isIdle() && queue.isEmpty() === false) continue
      if (queue.isIdle() === false) return
      if (queue.isEmpty()) return
    }
  }

  /**
   * 一次启动事务:清空点核对 → 截断 → 落盘 → build → beforeRun → 拉起。
   * 返回 'done' 表示名额已释放、可以继续推进下一个。
   * 拉起之前的每一步落盘都是闸门:写不进就删记录、发 cancelled 终结帧、不拉起。
   */
  async function runTransaction(runId, admission) {
    const generation = generationOf(runId)
    const canStart = () => !shuttingDown && generationOf(runId) === generation && store.byRunId(runId) !== null
    const record = store.byRunId(runId)
    if (!canStart()) {
      // 记录已被删掉(取消排队与推进撞在一起),名额还拿着,放掉继续推进
      queue.release()
      return 'done'
    }
    const isRestart = record.restartTransaction === 'preparing'
    // 轮到它时占用名额:排队标记清掉,状态仍是 restarting(全程不转 building/starting)
    if (isRestart) {
      store.update(runId, { queued: false, queuePosition: null })
      changed(runId)
    }
    // 清空点之前先核对配置与目标:不通过就停,文件一个字节不动。
    // 核对读的是磁盘上此刻的账本与全局设置,不读会话开始时的快照
    const loaded = await loadWorkspaceConfig(record.workspace)
    if (loaded.ok === false) {
      store.update(runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false, queuePosition: null, failureStage: '清空点', failureDetail: loaded.reason })
      queue.release()
      await commit(runId)
      return 'done'
    }
    const check = await checkRunnable(loaded.configs.find((item) => item.configId === record.configId) ?? null, loaded.configs, admission, record.workspace)
    const config = check.config
    if (!canStart()) {
      queue.release()
      return 'done'
    }
    if (check.ok === false) {
      store.update(runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false, queuePosition: null, failureStage: '清空点', failureDetail: check.detail ? `${check.reason}: ${check.detail}` : check.reason })
      queue.release()
      await commit(runId)
      return 'done'
    }
    // 到清空点。顺序固定:先截断,再把 cleared 置真、runSeq 加一并一次落盘。
    // 反过来的话,标记落盘到截断完成之间有一次并发读取能以新一代的行号读到上一代的字节。
    // 容器类目标在冻结点置位:这一代整轮的日志写进持有机固定目录;远端目标另记日志归属。
    // 同一记录被复用到别的目标时,先清掉上一轮的旧归属再按本轮目标重判
    containerRunOfRunId.delete(runId)
    remoteLogRunIds.delete(runId)
    if (isContainerTargetType(check.target.type) === true) containerRunOfRunId.set(runId, true)
    if (check.target.type === REMOTE_LOG_TARGET_TYPE) remoteLogRunIds.add(runId)
    const logFile = logPathForRecord(record)
    const truncated = await truncateLog(logFile)
    if (truncated.ok === false) {
      // 「清空日志文件」这个动作失败也算检查不通过:文件保持上一代内容,cleared 不置真
      store.update(runId, {
        state: 'failed-beforeRun',
        failureMark: 'failed-beforeRun',
        queued: false,
        queuePosition: null,
        failureStage: '清空点',
        failureDetail: `log-truncate-failed: ${truncated.reason}`,
      })
      queue.release()
      await commit(runId)
      return 'done'
    }
    if (!canStart()) {
      queue.release()
      return 'done'
    }
    store.update(runId, { containerLogType: isContainerRun(runId) ? check.target.type : null })
    store.applyClearPoint(runId, true)
    const cleared = store.byRunId(runId)
    if (cleared === null) {
      queue.release()
      return 'done'
    }
    frames.clearPoint(runId, cleared.runSeq, logFile)
    // 窗口随代次一起重建:新一代从 0 起算,上一代的窗口转死,只服务那一代遗留的游标
    logWindows.renew(cleared, { runSeq: cleared.runSeq, writtenPos: 0, file: logFile, origin: 'fresh' })
    // 换代就是快照失效点:在读清空点这一刻主动作废这条记录的全部深搜快照(含在途登记),
    // 不等下一次 page 惰性发现
    deepSearch?.noteRunSeq?.(runId, cleared.runSeq)
    // 截断已经做完、落盘却失败:文件已空,这是唯一一种「失败了文件却被清空」的情形。
    // 此时没过清空点的检查已经通过,记录落 failed-beforeRun,记录保留
    if ((await gateWrite(cleared.cleared ? undefined : runId)) === false) {
      store.update(runId, {
        state: 'failed-beforeRun',
        failureMark: 'failed-beforeRun',
        queued: false,
        queuePosition: null,
        failureStage: '清空点',
        failureDetail: `log-cleared-but-persist-failed: ${WRITE_FAILED_DETAIL}`,
      })
      queue.release()
      await commit(runId)
      return 'done'
    }
    changed(runId)

    // 配置里的占位符在拉起前展开。ssh 交付后项目根是交付副本目录
    const runRoot = check.root ?? projectRootOf(check.target, config.options?.cwd)
    const paths = executionPaths(check.target, record.workspace, config.options?.cwd, runRoot)
    const expanded = expandVarsDeep(
      {
        args: config?.args ?? [],
        command: config?.command ?? '',
        cwd: paths.cwd,
        env: config?.options?.env ?? {},
      },
      paths,
    )
    const hostEnv = process.env
    const platform = process.platform === 'win32' ? 'windows' : 'posix'
    // 承载实例标识:一次事务唯一生成一个,build / beforeRun / 主命令共用
    const instance = newCarrierInstance()
    // 承载与启动时的目标一同释放，不能用修改后的配置定位旧进程。
    const binding = { instance, target: check.target }
    instances.set(runId, binding)
    // 把一条命令行送进目标。Windows 本地目标要先落成临时脚本,所以是异步的。
    const makeInvocation = async (composed, cwdOverride, slot, step) => {
      const target = step ? step.target : check.target
      const cwd = cwdOverride || record.workspace
      const structured = step ? step.fileScript || step.sdkCommand : config.sdkProfileId
      if (structured) {
        const { command, args, env } = step ?? expanded
        // SDK 模板和文件脚本都是结构化参数，不能把可执行文件字段当成一段 shell 脚本。
        if (target.type === 'local') {
          const invocation = sdkInvocation(command, args, {
            cwd: resolve(record.workspace, cwd),
            env: mergeEnv({ base: hostEnv, sdk: step ? step.sdk : check.sdk, overrides: env, platform }),
          })
          return processes.materializeInvocation(runId, invocation, slot)
        }
        composed = [command, ...args].map(posixQuote).join(' ')
      }
      const invocation = buildInvocation({
        target,
        sdk: step ? step.sdk : check.sdk,
        composed,
        // 本地目标的 cwd 是宿主工作目录(相对记录的工作区解析);
        // 承载类目标的运行路径在目标内,宿主侧不依赖工作区目录本身
        cwd: target.type === 'local' ? resolve(record.workspace, cwd) : undefined,
        hostWorkspace: target.type === 'local' ? undefined : record.workspace,
        targetCwd: target.type === 'local' ? undefined : cwd,
        // 工作区/交付副本挂进容器时挂到项目根,子步骤只在根下切目录
        mountRoot: target.type === 'local' ? undefined : projectRootOf(target, step?.rootCwd ?? config.options?.cwd),
        projectId: admission?.delivery?.id,
        envOverrides: step ? step.env : expanded.env,
        platform,
        hostEnv,
        instance,
        runId,
        slot,
      })
      return processes.materializeInvocation(runId, invocation, slot)
    }
    const compose = (command, args, step) => composeCommand({ command, args, platform: (step?.target ?? check.target).type === 'local' ? platform : 'posix' })

    // 所有引用都在本事务的同一个队列名额内执行，不再等待二次入队。
    // 名额的取放与普通启动同一套时点:进 FIFO 时不占,轮到它时占用,build 与 beforeRun
    // 都跑完、拉起之前释放。所以这里不再另取名额
    if (!canStart()) {
      queue.release()
      return 'done'
    }
    const hasPrepare = check.steps.length > 0
    if (hasPrepare) {
      if (isRestart === false) {
        // 普通启动:queued→building 是拉起之前的一次落盘,失败就是事务失败
        store.update(runId, { state: 'building', queued: false, queuePosition: null })
        preparing.set(runId, { phase: 'build', startedAt: monotonicNow(), occupier: runId })
        if ((await gateWrite()) === false) {
          queue.release()
          preparing.delete(runId)
          failTransaction(runId, { reason: WRITE_FAILED })
          noteHistory(runId, START_WRITE_FAILED_NOTE)
          await store.persist()
          return 'done'
        }
        changed(runId)
      } else {
        // 重启的准备段:全程 restarting,不转 building/starting
        preparing.set(runId, { phase: 'build', startedAt: monotonicNow(), occupier: runId })
        changed(runId)
      }
      // 准备阶段的输出先开一个 writer,主进程拉起时接管同一个
      await processes.openPrepareWriter({ runId, logFile })
      const prepared = await runPrepare({
        steps: check.steps.map(({ target, sdk, ...step }) => {
          const stepPaths = executionPaths(target, record.workspace, step.cwd, projectRootOf(target, step.rootCwd ?? config.options?.cwd))
          return { ...expandVarsDeep({ ...step, cwd: stepPaths.cwd }, stepPaths), target, sdk }
        }),
        makeInvocation,
        spawnProcess: (spec, { target }) => {
          if (!canStart()) throw new Error('准备已中断')
          const child = launch(spec)
          if (!target.server) return child
          // 构建和引用项可能不在主命令的服务器。关 SSH 通道不能证明远端容器已停止。
          const stop = makeStopCarrier(target, instance)
          let cleanup
          return {
            stdout: child.stdout, stderr: child.stderr, done: child.done,
            terminate() {
              cleanup ??= stop().then(() => processes.carrierState({ target, instance })).then(state => state === 'clean', () => false)
              child.terminate()
            },
            async waitForExit(signal) {
              const [exit, cleared] = await Promise.all([child.done, rangeCleared(child, signal)])
              if (cleanup) return cleared && cleanup
              if (exit?.exitCode == null || exit.exitCode === 255) return cleared && await processes.carrierState({ target, instance }) === 'clean'
              return cleared
            },
          }
        },
        onStarted: (step) => prepareChildren.set(runId, step),
        killTree: (child) => {
          try {
            child?.terminate?.()
          } catch {
            // 终止发不出去也要落失败
          }
        },
        onOutput: (chunk) => processes.appendOutput(runId, chunk),
        compose,
        onStep: (phase) => {
          preparing.set(runId, { phase, startedAt: monotonicNow(), occupier: runId })
          if (isRestart === false) changed(runId)
        },
      })
      prepareChildren.delete(runId)
      if (admission?.delivery && (prepared.treeAlive || !canStart()) && await processes.carrierState(binding) !== 'clean') {
        // 无法证明远端准备进程已经结束时，不删除它正在读取的副本。
        binding.delivery = admission.delivery
        delete admission.delivery
      }
      if (!canStart()) {
        await processes.closePrepareWriter(runId)
        queue.release()
        return 'done'
      }
      preparing.delete(runId)
      if (prepared.ok === false) {
        const failedState = prepared.phase === 'build' ? 'failed-build' : 'failed-beforeRun'
        const stillThere = store.byRunId(runId) !== null
        if (stillThere) {
          store.update(runId, {
            state: failedState,
            failureMark: failedState,
            queued: false,
            queuePosition: null,
            failureStage: prepared.phase === 'build' ? 'build' : 'beforeRun',
            failureDetail: prepared.detail ?? prepared.reason,
          })
          if (prepared.treeAlive === true) noteHistory(runId, '进程树可能仍在目标内运行，请手动检查')
          if (isRestart) noteHistory(runId, '重启准备阶段配置或目标已不可用')
        }
        // 准备段失败:放进日志的输出到此为止,准备段那个 writer 也一起收掉
        await processes.closePrepareWriter(runId)
        queue.release()
        if (stillThere) await commit(runId)
        return 'done'
      }
    }

    // 准备已结束，写入 starting 时不再占用准备名额。
    queue.release()
    // 拉起主命令之前最后一次状态落盘:普通启动是 building→starting(或 queued→starting),
    // 重启的准备段只发状态帧、不落盘闸门——它的落盘闸门在清空点那一次已经过了
    if (isRestart === false) {
      store.update(runId, { state: 'starting', queued: false, queuePosition: null })
      preparing.set(runId, { phase: 'starting', startedAt: monotonicNow(), occupier: runId })
      if ((await gateWrite()) === false) {
        preparing.delete(runId)
        failTransaction(runId, { reason: WRITE_FAILED })
        noteHistory(runId, START_WRITE_FAILED_NOTE)
        await store.persist()
        return 'done'
      }
      changed(runId)
    }
    if (!canStart()) {
      preparing.delete(runId)
      await processes.closePrepareWriter(runId)
      return 'done'
    }
    let started
    try {
      const invocation = await makeInvocation(compose(expanded.command, expanded.args), expanded.cwd, 'main')
      started = await processes.start({
        runId, logFile, canStart, invocation, targetType: check.target.type, target: check.target,
        carrierInstance: instance,
        onExitCode: code => { binding.exitCode = code },
        stopCarrier: makeStopCarrier(check.target, instance),
      })
    } catch (error) {
      started = { ok: false, reason: 'spawn-failed', detail: String(error?.message ?? error) }
    }
    if (started.ok && admission?.delivery) {
      binding.delivery = admission.delivery
      delete admission.delivery
    }
    preparing.delete(runId)
    // 准备期间记录可能已被删掉(取消与推进撞在一起):进程已经起来了就成了孤儿,
    // 立刻收掉,不给调用方留一个看不见的进程
    if (!canStart()) {
      if (!shuttingDown && started.ok === true) {
        await processes.forceStop(runId)
      }
      return 'done'
    }
    if (started.ok === false) {
      store.update(runId, { state: 'failed-spawn', failureMark: 'failed-spawn', queued: false, queuePosition: null, failureStage: '拉起', failureDetail: started.detail ?? started.reason })
      await processes.dropScriptFile(runId)
      await processes.releaseWriter(runId)
      await commit(runId)
      return 'done'
    }
    const running = store.update(runId, { state: 'running', restartTransaction: null, stopDeadline: null })
    if (running === null) {
      // 拉起期间记录被删:收掉进程,不落一条指向已消失记录的运行态
      await processes.forceStop(runId)
      return 'done'
    }
    // 主命令被确认进入 running 之后的落盘失败不回滚进程:
    // 进程照常跑、照常退出,内存里的记录继续往前推,盘上停在最后一次写成功的那一版
    await commit(runId)
    return 'done'
  }

  async function truncateLog(file) {
    try {
      await mkdir(dirname(file), { recursive: true })
      const writer = createLogWriter({ file })
      await writer.truncate()
      await writer.close()
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  // 清空点之前的核对:配置可运行(目标与 SDK 可用)与 build 形状可信。
  // 三件事(配置还在、配置可信、配置可运行)的另外两件由调用方先判
  function preparePlan(config, configs, settings, main, root) {
    if (!executionPaths(main.target, '', config.options?.cwd, root ?? projectRootOf(main.target, config.options?.cwd))) return { ok: false, reason: 'invalid-remote-directory', field: 'options.cwd' }
    const command = sdkProgramOf(main, sdkProfileOf(settings, config.sdkProfileId)?.run, config.command)
    if (command === null) return { ok: false, reason: 'sdk-unavailable', detail: config.command }
    const plan = planHooks(config, configs, settings)
    if (!plan.ok) return plan
    const steps = []
    const bindings = new Map()
    for (const { config: owner, ...step } of plan.steps) {
      if (owner.reason === 'task-field-conflict') return { ok: false, reason: owner.reason, detail: owner.configId }
      if (!bindings.has(owner.configId)) bindings.set(owner.configId, resolveConfigTarget(settings, owner))
      const bound = bindings.get(owner.configId)
      if (!bound.ok) return { ok: false, reason: bound.reason, detail: owner.configId }
      if (!executionPaths(bound.target, '', step.cwd, root ?? projectRootOf(bound.target, owner.options?.cwd))) return { ok: false, reason: 'invalid-remote-directory', field: 'hooks', detail: owner.configId }
      const sdkCommand = !!owner.sdkProfileId && (step.kind === 'reference' || (step.kind === 'build' && !owner.build))
      if (sdkCommand) {
        const stage = step.kind === 'reference' ? 'run' : 'build'
        const program = sdkProgramOf(bound, sdkProfileOf(settings, owner.sdkProfileId)?.[stage], step.command)
        if (program === null) return { ok: false, reason: 'sdk-unavailable', detail: step.command }
        step.command = program
      }
      steps.push({ ...step, sdkCommand, target: bound.target, sdk: bound.sdk, env: owner.options?.env ?? {}, rootCwd: owner.options?.cwd })
    }
    return { ok: true, steps, config: { ...config, command } }
  }

  // 只冻结跨机边界，其他配置仍按出队时的磁盘内容执行。不能用同名连接替换身份或调换准备步骤的去向。
  function remoteDestinations(target, { config, steps }, root) {
    const servers = new Map()
    const entries = []
    const stages = [{ target, cwd: config.options?.cwd }, ...steps]
    for (const [index, { target: item, cwd, rootCwd }] of stages.entries()) {
      if (!['ssh', 'docker-remote'].includes(item.type)) continue
      const actual = executionPaths(item, '', cwd, root ?? projectRootOf(item, rootCwd ?? config.options?.cwd)).cwd
      const { name, ...identity } = item.server ?? {}
      entries.push([index, item.type, item.targetId, item.sshHost, actual, item.image, identity])
      if (!item.server) continue
      const key = JSON.stringify([item.type, serverIdOf(item.server), item.type === 'ssh' ? actual : null])
      servers.set(key, { ...item, cwd: actual })
    }
    return { destination: entries.length ? JSON.stringify(entries) : null, servers }
  }

  async function checkRunnable(config, configs, admission, workspace) {
    if (config === null) return { ok: false, reason: 'config-missing' }
    if (typeof config.command !== 'string' || config.command.trim() === '') {
      return { ok: false, reason: 'command-missing' }
    }
    const buildShape = validateBuildShape(config.build)
    if (buildShape.ok === false) return { ok: false, reason: 'shape-invalid', field: buildShape.field }
    const loaded = await settingsStore.read()
    if (loaded.ok === false) return { ok: false, reason: 'settings-corrupted' }
    const resolved = resolveConfigTarget(loaded.settings, config)
    if (resolved.ok === false) return { ok: false, reason: resolved.reason }
    const run = resolveProfileRun(config, loaded.settings)
    if (!run.ok) return run
    // ssh 的项目映射交付后,项目根是交付副本目录;启动 cwd 相对它展开
    const root = resolved.target.type === 'ssh' && admission?.delivery ? admission.delivery.root : undefined
    const plan = preparePlan(run.config, configs, loaded.settings, resolved, root)
    if (!plan.ok) return plan
    // 稳定标识不随交付副本变化:和受理时(还没有交付)保持同一口径
    const { destination } = remoteDestinations(resolved.target, plan)
    if (destination !== (admission?.destination ?? null)) return { ok: false, reason: '排队期间运行环境已变化，请核对后重新运行' }
    let target = resolved.target
    if (destination) {
      const project = await projectMappings.plan(workspace, target, plan, root)
      if (!project.ok || project.mapping?.revision !== admission.revision) return { ok: false, reason: '排队期间文件清单已变化，请核对后重新运行' }
      if (project.mapping) {
        if (!admission.delivery) return { ok: false, reason: '远端项目副本尚未就绪' }
      }
    }
    if (admission?.recheck) {
      const result = await checkConnections(remoteDestinations(target, plan, root).servers)
      if (!result.ok) return result
    }
    return { ...plan, target, sdk: resolved.sdk, root }
  }

  // 读一个工作区的配置账本:成功给出 { ok:true, configs } 或 { ok:false, reason }
  // loadWorkspace 由宿主注入(生产是 workspace store 的 read:锁内读取,与写入共用同一把锁)
  async function loadWorkspaceConfig(workspace) {
    const loaded = await loadWorkspace(workspace)
    if (loaded.ok === false) return { ok: false, reason: loaded.reason ?? 'config/corrupted', corrupted: loaded.corrupted }
    return { ok: true, configs: loaded.configs ?? [] }
  }

  async function configOf(workspace, configId) {
    const loaded = await loadWorkspaceConfig(workspace)
    if (loaded.ok === false) return null
    return loaded.configs.find((config) => config.configId === configId) ?? null
  }

  // 准入:配置存在、可信、可运行。命中即返回对应的业务错误码
  async function admitConfig({ workspace, configId }) {
    if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
    const loaded = await loadWorkspace(workspace)
    if (loaded.ok === false) {
      if (loaded.corrupted === true) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason }
      return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: loaded.reason }
    }
    const config = loaded.configs.find((item) => item.configId === configId)
    if (config === undefined) return { ok: false, code: ERR.CONFIG_NOT_FOUND }
    if (typeof config.command !== 'string' || config.command.trim() === '') {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'command-missing' }
    }
    const buildShape = validateBuildShape(config.build)
    if (buildShape.ok === false) {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'shape-invalid', field: buildShape.field }
    }
    const settingsLoaded = await settingsStore.read()
    if (settingsLoaded.ok === false) {
      return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason, path: settingsPathOf(dataDir) }
    }
    const resolvedTarget = resolveConfigTarget(settingsLoaded.settings, config)
    if (resolvedTarget.ok === false) return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: resolvedTarget.reason }
    // r24 L130:用户给 DSH 任务手工加了 dependsOn 这类 DSH 字段时配置不可运行
    if (loaded.configs?.some((item) => item.configId === configId && item.reason === 'task-field-conflict') === true || loaded.fieldConflicts?.has?.(configId) === true) {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'task-field-conflict' }
    }
    const run = resolveProfileRun(config, settingsLoaded.settings)
    if (!run.ok) return { ...run, code: ERR.CONFIG_INVALID, parameter: run.field }
    const plan = preparePlan(run.config, loaded.configs, settingsLoaded.settings, resolvedTarget)
    if (!plan.ok && plan.reason === 'sdk-unavailable') return { ...plan, code: ERR.TARGET_UNAVAILABLE }
    if (!plan.ok) return { ...plan, code: ERR.CONFIG_INVALID, parameter: plan.field ?? 'hooks' }
    return { ok: true, config: run.config, target: resolvedTarget.target, sdk: resolvedTarget.sdk, plan, ...remoteDestinations(resolvedTarget.target, plan) }
  }

  async function prepareRemote(workspace, admitted) {
    const { target, plan, servers } = admitted
    const project = await projectMappings.plan(workspace, target, plan)
    if (!project.ok) return project
    if (!project.mapping) return checkConnections(servers)
    const { mapping, directories } = project
    const ready = await checkConnections(new Map([[target.targetId, { ...target, cwd: '/tmp' }]]))
    if (!ready.ok) return ready
    let snapshot
    try { snapshot = await projectSnapshot(workspace, mapping.paths) }
    catch (error) { return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'project-unavailable', detail: error.message } }
    // 连接探测、读盘和传输期间，配置可能已被改绑。旧目标的清单仍有效并不代表新配置仍使用它。
    const current = async () => {
      if (shuttingDown) return false
      const fresh = await admitConfig({ workspace, configId: admitted.config.configId })
      if (!fresh.ok || fresh.destination !== admitted.destination) return false
      const checked = await projectMappings.plan(workspace, fresh.target, fresh.plan)
      return !shuttingDown && checked.ok && checked.mapping?.revision === mapping.revision
    }
    const changed = { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'project-unavailable', detail: '项目交付已取消或清单已更改，请重新运行。' }
    if (!await current()) return changed
    const delivery = await deliverProject(target.server, settingsStore.passwordOf, snapshot, directories)
    if (!delivery.ok) return delivery
    if (!await current()) {
      releaseProject(delivery)
      return changed
    }
    return { ok: true, delivery, revision: mapping.revision }
  }

  async function checkConnections(servers) {
    for (const target of servers.values()) {
      const probe = target.type === 'ssh' ? { direct: true, command: sshHostProbe(target.cwd) } : undefined
      const result = await probeDockerServer(target.server, settingsStore.passwordOf, probe)
      if (!result.ok) return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'placeholder', detail: result.reason }
    }
    return { ok: true }
  }

  // 记录状态那一关(准入第 2 条)
  function admitRecordForStart(workspace, configId, evidence) {
    const pending = clearing.get(clearingKey(workspace, configId))
    const existing = pending ?? store.byConfigId(configId, workspace)
    if (existing === null || !pending && isConfirmedTerminal(existing.state)) return { ok: true }
    const cleanup = existing.state === 'stop-unconfirmed-cleanup'
    if (!pending && cleanup && (!isContainerRun(existing.runId) || evidence?.current())) {
      return { ok: true }
    }
    return {
      ok: false,
      code: ERR.RUN_CONFLICT,
      runId: existing.runId,
      state: existing.state,
      reason: isUnconfirmed(existing.state) ? 'stop-unconfirmed-live' : 'active-run',
    }
  }

  // 未确认记录探测:一次触发只探一批,同一批并行,整批上界 5 秒(墙钟)。
  // 四种结果与去向见 state.mjs;探测失败保持原类别,只把原因记进历史提示
  // 调用方先限定工作区。只共享同一记录同一代的探测。
  // 手动重试和唤醒也会刷新容器状态。只有同一实例最后发起的探测能提交回执或放行复用。
  function beginProbe({ runId, runSeq }) {
    const generation = generationOf(runId)
    const binding = instances.get(runId)
    const probe = {
      current: () => generationOf(runId) === generation && store.byRunId(runId)?.runSeq === runSeq &&
        instances.get(runId) === binding && (!binding || binding.probe === probe),
    }
    if (binding) binding.probe = probe
    return probe
  }

  const probing = new Map()
  async function probeRecords(records) {
    const targets = records.filter((record) => isUnconfirmed(record.state))
    if (targets.length === 0) return []
    const deadline = wallNow() + PROBE_BATCH_BOUND_MS
    const results = await Promise.all(targets.map(record => {
      const { runId, runSeq } = record
      const generation = generationOf(runId)
      const key = `${runId}:${runSeq}:${generation}`
      if (probing.has(key)) return probing.get(key)
      const probe = beginProbe(record)
      const pending = raceStop(deadline, probeOne(record, deadline - wallNow())).then(result => {
        if (!probe.current()) return
        const observed = result === WALL ? { result: 'probe-failed', reason: 'probe-timeout' } : result
        applyProbe(runId, observed)
        if (observed.result === 'exited-carrier-dirty') return probe
      }).finally(() => probing.delete(key))
      probing.set(key, pending)
      return pending
    }))
    await store.persist()
    return results
  }

  // 探一条未确认记录。processes.probeExit 给出「进程退没退」,carrierState 给出承载
  async function probeOne(record, timeoutMs) {
    if (timeoutMs <= 0) return { result: 'probe-failed', reason: 'probe-timeout' }
    if (record.state === 'stop-unconfirmed-live' && record.localExitSeq === record.runSeq) {
      return { result: 'exited-carrier-clean', code: null }
    }
    try {
      const exit = await processes.probeExit(record.runId, timeoutMs)
      if (exit.state === 'running') return { result: 'running' }
      if (exit.state === 'unknown') return { result: 'probe-failed', reason: exit.reason ?? 'probe-timeout' }
      const binding = instances.get(record.runId)
      const carrier = binding ? await processes.carrierState(binding) : 'clean'
      if (carrier === 'live') return { result: 'running' }
      const code = exit.code ?? binding?.exitCode
      if (carrier === 'dirty') return { result: 'exited-carrier-dirty', code }
      if (carrier !== 'clean') return { result: 'probe-failed', reason: CONNECTION_UNCONFIRMED }
      return { result: 'exited-carrier-clean', code }
    } catch (error) {
      return { result: 'probe-failed', reason: String(error?.message ?? error) }
    }
  }

  // 探测结果落到记录上。只允许单向推进:live→cleanup、任一未确认→已确认终态
  function applyProbe(runId, { result, reason, code }) {
    const record = store.byRunId(runId)
    if (record === null) return
    if (isUnconfirmed(record.state) === false) return
    if (result === 'running') return
    if (result === 'probe-failed') {
      const message = `探测失败:${reason ?? '无法连接目标,未能确认'}`
      if (!record.history?.endsWith(message)) noteHistory(runId, message)
      return
    }
    if (result === 'exited-carrier-dirty') {
      const next = store.toCarrierDirty(runId)
      if (next !== null && next.state !== record.state) changed(runId)
      return
    }
    // 已退出且承载已清理(含崩溃/重启后承载句柄不存在、承载层状态未知的情形):
    // 未确认记录按归属表推进到已确认终态(r24 §13 回灌)
    const next = store.promote(runId, { exitCode: code })
    if (next === null) return
    if (next.state !== record.state) {
      noteInterrupted(runId, record.interruptedFrom)
      noteTerminalFailure(runId, next)
      signalFailures.delete(runId)
      clearUserStopRequested(runId)
      releaseInstance(runId)
      changed(runId)
      events.emit('terminal', next)
    }
  }

  // 唤醒补探测:休眠期间进程可能已经退出而退出监听没收到。
  // 覆盖全部 running、stopping 与未确认态,与未确认记录的探测同一批机制
  const sleepDetector = createSleepDetector({
    onSuspended: () => {
      void wakeProbe()
    },
  })
  let wakeChain = Promise.resolve()
  function wakeProbe() {
    wakeChain = wakeChain.then(async () => {
      const targets = store.probeable()
      if (targets.length === 0) return
      const startedAt = wallNow()
      const results = await Promise.all(
        targets.map(async (record) => {
          const remaining = Math.max(0, PROBE_BATCH_BOUND_MS - (wallNow() - startedAt))
          return { runId: record.runId, probe: beginProbe(record), ...(await probeOne(record, remaining)) }
        }),
      )
      for (const item of results) {
        if (!item.probe.current()) continue
        const record = store.byRunId(item.runId)
        if (isUnconfirmed(record.state)) applyProbe(item.runId, item)
        else await applyWakeProbe(item.runId, item)
      }
      await store.persist()
    })
    return wakeChain
  }

  // 运行中与停止中的记录在唤醒后探测到已退出:按归属表落终态(不是 live)。
  // 探测失败的保持原状态
  async function applyWakeProbe(runId, item) {
    const record = store.byRunId(runId)
    if (record === null) return
    if (item.result === 'probe-failed' || item.result === 'running') return
    if (item.result === 'exited-carrier-dirty') {
      // 进程已退出、承载没清理完:未确认态的直接落 cleanup;运行中的记录先落 live 再落 cleanup,
      // 中间态不发帧——记录此刻已经不是进程还在跑的那个状态
      if (isUnconfirmed(record.state) === false) store.update(runId, { state: 'stop-unconfirmed-live', interruptedFrom: record.state === 'stopping' ? 'stopping' : null })
      store.toCarrierDirty(runId)
      changed(runId)
      return
    }
    if (isUnconfirmed(record.state)) {
      applyProbe(runId, item)
      return
    }
    const from = record.state
    const next = store.toTerminal(runId, {
      interrupted: false,
      userStopRequested: from === 'stopping',
      // 探测看到进程没了但没拿到退出码:归一为 UNKNOWN_EXIT_CODE,不能当 0 正常退出
      exitCode: item.code,
    })
    signalFailures.delete(runId)
    clearUserStopRequested(runId)
    bumpGeneration(runId)
    releaseInstance(runId)
    noteTerminalFailure(runId, next)
    if (next !== null) changed(runId)
    events.emit('terminal', next)
  }

  // 写一个工作区的配置改动:账本与 tasks.json 一起写。
  // 顺序固定:先写 tasks.json(用户的文件,失败即整体放弃),再写账本。
  async function writeWorkspace({ workspace, ledger, configs, changed: changedConfigs, removed }) {
    const vscodeDir = join(workspace, VSCODE_DIR)
    const tasksPath = join(vscodeDir, TASKS_FILE)
    let tasksText = null
    try {
      tasksText = await readFile(tasksPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'tasks-unreadable' }
      }
    }

    let nextTasksText = tasksText
    if (removed.length > 0) {
      for (const config of removed) {
        if (nextTasksText === null) continue
        const after = removeTaskByLabel(nextTasksText, config.label)
        if (after === null) {
          return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'syntax-error' }
        }
        nextTasksText = after
      }
    }
    for (const config of changedConfigs) {
      // 改名前先把旧 label 的任务删掉,避免留下孤儿任务块
      const previous = ledger.configs.find((item) => item.configId === config.configId)
      if (previous !== undefined && previous.label !== config.label && nextTasksText !== null) {
        const trimmed = removeTaskByLabel(nextTasksText, previous.label)
        if (trimmed === null) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'syntax-error' }
        nextTasksText = trimmed
      }
      // 同名任务已经存在就先删掉再写:保存是「让磁盘上这条任务变成现在这样」,
      // 不是「再追加一条」。不删的话重复保存会堆出重复任务,改命令也同步不了。
      if (nextTasksText !== null) {
        const existing = parseTasksText(nextTasksText)
        const hasSameLabel = existing.ok === true && Array.isArray(existing.value?.tasks) && existing.value.tasks.some((task) => task?.label === config.label)
        if (hasSameLabel) {
          const trimmed = removeTaskByLabel(nextTasksText, config.label)
          if (trimmed === null) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'syntax-error' }
          nextTasksText = trimmed
        }
      }
      if (nextTasksText === null) {
        // 没有 tasks.json:整份新建
        nextTasksText = generateTasksFile(configs)
        break
      }
      const indent = detectFormat(nextTasksText, parseTasksText(nextTasksText).ast ?? { members: [] }).indent
      const appended = appendTask(nextTasksText, taskTextOf(config, indent))
      if (appended === null) {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'syntax-error' }
      }
      nextTasksText = appended
    }

    const revision = (ledger.revision ?? 0) + 1
    if (nextTasksText !== null) {
      await mkdir(vscodeDir, { recursive: true })
      await writeFile(tasksPath, nextTasksText, 'utf8')
    }
    // 删掉的 configId 进退役集:新配置不得复用这个名字
    const retired = new Set(retiredIdsOf(ledger))
    for (const config of removed) retired.add(config.configId)
    const ledgerNext = {
      ...emptyLedger(),
      version: SUPPLEMENT_VERSION,
      // txn 是一次事务的记录,seq 就是这次保存后的 revision
      txn: { seq: revision, tasksDigest: null, configsDigest: null },
      groups: ledger.groups ?? [],
      retiredIds: [...retired],
      configs,
    }
    await writeSupplement(workspace, ledgerNext)
    return { ok: true, revision }
  }

  // 从名字派生一个合法的 configId:小写、非字母数字折成连字符,
  // 撞上已有 id 就在后面加序号。
  function nextConfigIdOf(label, configs) {
    const base =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, CONFIG_ID_MAX) || 'config'
    const taken = new Set(configs.map((item) => item.configId))
    if (!taken.has(base) && validateConfigId(base).ok) return base
    let serial = 2
    for (;;) {
      const candidate = `${base.slice(0, CONFIG_ID_MAX - String(serial).length - 1)}-${serial}`
      if (!taken.has(candidate) && validateConfigId(candidate).ok) return candidate
      serial += 1
    }
  }

  const summaryConfigOf = (config) => ({
    configId: config.configId,
    label: config.label,
    command: config.command,
    args: config.args ?? [],
    order: config.order ?? 0,
    group: config.group ?? null,
    hidden: config.hidden === true,
  })

  // 配置动作返回的「配置摘要」:第 12 节的 configuration 结构同一份形态
  const summaryDetailOf = (config) => ({
    configId: config.configId,
    label: config.label,
    command: config.command,
    args: config.args ?? [],
    options: config.options ?? { cwd: null, env: {} },
    targetId: config.targetId ?? null,
    group: config.group ?? null,
    order: config.order ?? 0,
    hidden: config.hidden === true,
    build: config.build ?? null,
    beforeRun: config.beforeRun ?? [],
  })

  // 重排 queuePosition:队列变化后每条排队记录的位置。queued 为假的位置固定为 null
  function refreshPositions() {
    let dirty = false
    for (const record of store.all()) {
      const pos = record.queued === true ? queue.positionOf(record.runId) : null
      if (record.queuePosition !== pos) {
        store.update(record.runId, { queuePosition: pos })
        dirty = true
      }
    }
    if (dirty) events.emit('positions-changed')
  }

  // 配置适配器:工作区由调用方显式给(面板请求头解出或 Agent 会话解出)
  // 编辑器与面板、Agent 共用同一把工作区锁与同一份 txn epoch(r24 L698),
  // 并且「打开配置编辑器」是首次访问之一,迁移就在这一把锁内完成(r24 L251)
  const editor = createConfigEditor({
    settings: () => settingsStore.read(),
    projectMappings,
    orphanIds: () => new Set(store.all().map((record) => record.configId)),
    // 使用删除事务实际移除的配置，避免锁外预读与最终提交不一致。
    onDeleted: async (workspace, config) => {
      const record = store.byWorkspace(workspace).find(item => item.configId === config.configId)
      if (!record) return
      store.update(record.runId, {
        configLabel: config.label ?? config.configId,
        group: config.group ?? null,
        order: config.order ?? null,
      })
      await store.persist()
    },
    reconcileFor: (args) => reconcile(args),
    store: workspaceStore,
  })

  // ---- scan 的异常态拼装(第 3 节判定链、第 12 节 scan) ----

  // 修订号必须是安全非负整数(0 表示账本还没有 txn);缺省表示调用方不校验
  const isSafeRevision = (value) =>
    value === undefined || value === null || (Number.isSafeInteger(value) && value >= 0)

  // 浏览器内部契约(r24 L39 的持久化要求):折叠态落在补充文件的 groups 段。
  // 只改目标组的 collapsed —— 组名按同一账本校验函数判定(与文件读取同一条规则),
  // lastOrder / createdSeq / 任务文件原字节一律不动,所以这里 tasksText 传 null:
  // 账本事务不重写任务文件,「任务字节未变」由事务方式本身保证,不是靠事后比对
  async function setGroupCollapsed({ name, collapsed, expectedRevision, workspace }) {
    if (workspace === undefined || workspace === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    if (typeof collapsed !== 'boolean') return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-collapsed', parameter: 'collapsed' }
    // 修订号必须是安全正整数(undefined 表示调用方不校验)
    if (isSafeRevision(expectedRevision) === false) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-revision', parameter: 'expectedRevision' }
    }
    const named = validateGroupName(name)
    if (named.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: named.reason, parameter: 'name' }
    if (workspaceStore === null) return { ok: false, code: ERR.INTERNAL, reason: 'workspace-store-missing' }
    return await workspaceStore.transact(workspace, async ({ snapshot, commit }) => {
      if (snapshot.ok === false) {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: snapshot.reason ?? 'shape-invalid', detail: snapshot.detail ?? null }
      }
      // 冲突先判,判完立刻返回:不写任何东西,两个文件的字节都保持原样
      if (expectedRevision !== undefined && expectedRevision !== null && snapshot.revision !== expectedRevision) {
        return { ok: false, code: ERR.CONFIG_CONFLICT, revision: snapshot.revision }
      }
      const groups = snapshot.ledger?.groups ?? []
      const target = groups.find((item) => item.name === named.name) ?? null
      if (target === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'name' }
      const nextGroups = groups.map((item) => (item.name === named.name ? { ...item, collapsed } : item))
      // 账本整份交回去,只换 groups 段;configs 与 retiredIds 原样,任务文件不参与这次事务
      const committed = await commit({ ledger: { ...snapshot.ledger, groups: nextGroups } })
      if (committed.ok === false) {
        // 写提交那一层只说「没成」,对外要给出与编辑器同一套码
        return { ...committed, code: committed.code ?? ERR.CONFIG_CONFLICT, revision: committed.revision ?? snapshot.revision }
      }
      return { ok: true, revision: committed.revision, group: { ...target, collapsed } }
    })
  }

  // 浏览器内部契约(第 2 节列表整理):单配置的显示元数据,回答「这个 configId 现在是不是一条配置」。
  // 只读已加载工作区的账本,不读运行记录——运行记录损坏时列表整理照常
  async function configMeta({ workspace, configId }) {
    if (typeof configId !== 'string' || configId === '') return { ok: false, code: ERR.CONFIG_INVALID, reason: 'configId-required', parameter: 'configId' }
    const loaded = await loadWorkspace(workspace)
    if (loaded.ok === false && loaded.corrupted !== true) {
      return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: loaded.reason ?? 'directory-unreadable' }
    }
    if (loaded.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason ?? 'shape-invalid', detail: loaded.detail ?? null }
    const found = loaded.configs.find((item) => item.configId === configId) ?? null
    if (found === null) return { ok: true, exists: false, revision: loaded.revision }
    return {
      ok: true,
      exists: true,
      revision: loaded.revision,
      config: {
        configId: found.configId,
        label: found.label,
        group: found.group ?? null,
        order: found.order,
        hidden: found.hidden === true,
        taskLabel: found.taskLabel,
      },
    }
  }

  // 立即写盘的配置级整理:隐藏、排序、移入/移出分组、改名都是「改这一条配置的显示元数据」。
  // 走与普通保存同一条事务(任务文件随改名重投影),不改的任务文件字节由事务方式保证。
  // 保存前把面板的基准(最近一次读取的结果)交进来,由调用方按 §3 的外部修改检测判定;这里只做事务写
  async function patchConfigMeta({ workspace, configId, patch, expectedRevision }) {
    if (typeof configId !== 'string' || configId === '') return { ok: false, code: ERR.CONFIG_INVALID, reason: 'configId-required', parameter: 'configId' }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'patch-required', parameter: 'patch' }
    const allowed = new Set(['hidden', 'order', 'group', 'label'])
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'unknown-argument', parameter: key }
    }
    if (patch.hidden !== undefined && typeof patch.hidden !== 'boolean') return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-hidden', parameter: 'hidden' }
    if (patch.order !== undefined && !(Number.isSafeInteger(patch.order))) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-order', parameter: 'order' }
    if (patch.group !== undefined && patch.group !== null && (typeof patch.group !== 'string' || patch.group.trim() === '')) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-group', parameter: 'group' }
    if (patch.label !== undefined && (typeof patch.label !== 'string' || patch.label.trim() === '')) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-label', parameter: 'label' }
    if (workspaceStore === null) return { ok: false, code: ERR.INTERNAL, reason: 'workspace-store-missing' }
    return await workspaceStore.transact(workspace, async ({ snapshot, commit }) => {
      if (snapshot.ok === false) {
        if (snapshot.corrupted !== true) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: snapshot.reason ?? 'directory-unreadable' }
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: snapshot.reason ?? 'shape-invalid', detail: snapshot.detail ?? null }
      }
      if (expectedRevision !== undefined && expectedRevision !== null && snapshot.revision !== expectedRevision) {
        return { ok: false, code: ERR.CONFIG_CONFLICT, revision: snapshot.revision }
      }
      const configs = snapshot.ledger?.configs ?? []
      const index = configs.findIndex((item) => item.configId === configId)
      if (index < 0) return { ok: false, code: ERR.CONFIG_NOT_FOUND }
      const before = configs[index]
      const next = { ...before }
      if (patch.hidden !== undefined) next.hidden = patch.hidden
      if (patch.order !== undefined) next.order = patch.order
      if (patch.group !== undefined) next.group = patch.group === null ? undefined : patch.group
      if (patch.label !== undefined) {
        const label = patch.label.trim()
        const labelClash = configs.some((item) => item.configId !== configId && item.label === label)
        const taskClash = (snapshot.tasks?.tasks ?? []).some((task) => task?.label === label && task.label !== taskLabelOf(before))
        if (labelClash || taskClash) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'label-collision', parameter: 'label' }
        next.label = label
      }
      // 改名才投影任务文件;隐藏/排序/移动分组只动账本,任务文件一个字节都不碰
      const renamed = patch.label !== undefined && patch.label.trim() !== before.label
      let tasks = snapshot.tasks
      let tasksText = null
      if (renamed) {
        const label = taskLabelOf(before)
        const matches = task => task?.label === label
        const index = tasks.tasks.findIndex(matches)
        if (index < 0 || index !== tasks.tasks.findLastIndex(matches)) {
          return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'taskLabel-mismatch', revision: snapshot.revision }
        }
        // 任务文件可独立于账本变化。只替换该名字，副本和响应都从本次写入的任务生成。
        const current = tasks.tasks[index]
        next.task = { ...current, taskLabel: next.label }
        tasksText = renameTaskLabels(snapshot.tasksText, [{ index, renameTo: next.label }])
        tasks = { ...tasks, tasks: tasks.tasks.with(index, { ...current, label: next.label }) }
      }
      const nextConfigs = configs.with(index, { ...next, ...flatConfigOf(normalizeConfig(next)) })
      const commitPatch = { ledger: { ...snapshot.ledger, configs: nextConfigs } }
      if (renamed) commitPatch.exempt = { [configId]: { kind: 'renamed', label: next.task.taskLabel } }
      const committed = await commit({ ...commitPatch, ...(renamed ? { tasksText } : {}) })
      if (committed.ok === false) return committed
      const view = snapshotOf({
        workspace,
        supplement: { ledger: { ...snapshot.ledger, configs: nextConfigs }, revision: committed.revision ?? snapshot.revision },
        tasks,
        settings: snapshot.settings,
        notes: [],
      })
      return {
        ok: true,
        revision: committed.revision ?? snapshot.revision,
        config: view.configs.find((item) => item.configId === configId) ?? null,
        groups: view.groups,
      }
    })
  }

  // 新建空分组:只改补充文件 groups 段;名字与现有分组冲突时返回 config/invalid
  async function createGroup({ workspace, name, expectedRevision }) {
    const named = validateGroupName(name)
    if (named.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: named.reason, parameter: 'name' }
    if (workspaceStore === null) return { ok: false, code: ERR.INTERNAL, reason: 'workspace-store-missing' }
    return await workspaceStore.transact(workspace, async ({ snapshot, commit }) => {
      if (snapshot.ok === false) {
        if (snapshot.corrupted !== true) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: snapshot.reason ?? 'directory-unreadable' }
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: snapshot.reason ?? 'shape-invalid', detail: snapshot.detail ?? null }
      }
      if (expectedRevision !== undefined && expectedRevision !== null && snapshot.revision !== expectedRevision) {
        return { ok: false, code: ERR.CONFIG_CONFLICT, revision: snapshot.revision }
      }
      const groups = snapshot.ledger?.groups ?? []
      // 组名唯一按不区分大小写比(r24 L39):只差大小写的重名同样拒绝
      if (groups.some((item) => item.name.toLowerCase() === named.name.toLowerCase())) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'group-exists', parameter: 'name' }
      const maxSeq = groups.reduce((max, item) => Math.max(max, item.createdSeq ?? 0), 0)
      const group = { name: named.name, collapsed: false, lastOrder: null, createdSeq: maxSeq + 1 }
      const committed = await commit({ ledger: { ...snapshot.ledger, groups: [...groups, group] } })
      if (committed.ok === false) return committed
      return { ok: true, revision: committed.revision ?? snapshot.revision, group }
    })
  }

  // 移除空分组:仍有配置成员时拒绝(孤儿行不算成员)
  async function removeGroup({ workspace, name, expectedRevision }) {
    const named = validateGroupName(name)
    if (named.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: named.reason, parameter: 'name' }
    if (workspaceStore === null) return { ok: false, code: ERR.INTERNAL, reason: 'workspace-store-missing' }
    return await workspaceStore.transact(workspace, async ({ snapshot, commit }) => {
      if (snapshot.ok === false) {
        if (snapshot.corrupted !== true) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: snapshot.reason ?? 'directory-unreadable' }
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: snapshot.reason ?? 'shape-invalid', detail: snapshot.detail ?? null }
      }
      if (expectedRevision !== undefined && expectedRevision !== null && snapshot.revision !== expectedRevision) {
        return { ok: false, code: ERR.CONFIG_CONFLICT, revision: snapshot.revision }
      }
      const groups = snapshot.ledger?.groups ?? []
      if (!groups.some((item) => item.name === named.name)) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'name' }
      if ((snapshot.configs ?? []).some((config) => config.group === named.name)) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'group-not-empty', parameter: 'name' }
      }
      const committed = await commit({ ledger: { ...snapshot.ledger, groups: groups.filter((item) => item.name !== named.name) } })
      if (committed.ok === false) return committed
      return { ok: true, revision: committed.revision ?? snapshot.revision, name: named.name }
    })
  }

  // 单次拖动只提交一次账本；分组、成员键和空组键不能分开落盘。
  async function reorderConfigs({ workspace, orders, groupOrders = [], expectedRevision }) {
    if (!Array.isArray(orders) || orders.some(item => typeof item?.configId !== 'string' || !Number.isSafeInteger(item.order)
      || (item.group !== undefined && item.group !== null && typeof item.group !== 'string'))
      || new Set(orders.map(item => item.configId)).size !== orders.length) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-orders', parameter: 'orders' }
    }
    if (!Array.isArray(groupOrders) || groupOrders.some(item => typeof item?.name !== 'string' || !Number.isSafeInteger(item.lastOrder))
      || new Set(groupOrders.map(item => item.name)).size !== groupOrders.length || orders.length + groupOrders.length === 0) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-group-orders', parameter: 'groupOrders' }
    }
    if (workspaceStore === null) return { ok: false, code: ERR.INTERNAL, reason: 'workspace-store-missing' }
    return await workspaceStore.transact(workspace, async ({ snapshot, commit }) => {
      if (snapshot.ok === false) {
        if (snapshot.corrupted !== true) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: snapshot.reason ?? 'directory-unreadable' }
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: snapshot.reason ?? 'shape-invalid', detail: snapshot.detail ?? null }
      }
      if (expectedRevision !== undefined && snapshot.revision !== expectedRevision) {
        return { ok: false, code: ERR.CONFIG_CONFLICT, revision: snapshot.revision }
      }
      const ids = new Set(snapshot.ledger.configs.map(item => item.configId))
      const names = new Set(snapshot.ledger.groups.map(item => item.name))
      if (orders.some(item => !ids.has(item.configId))) return { ok: false, code: ERR.CONFIG_NOT_FOUND, parameter: 'orders' }
      if (orders.some(item => item.group != null && !names.has(item.group))) {
        return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'group' }
      }
      const next = applyOrderBatch(snapshot.ledger, { orders, groupOrders })
      const units = buildUnits(next)
      const empty = new Set(units.filter(unit => unit.kind === 'group' && unit.members.length === 0).map(unit => unit.name))
      if (groupOrders.some(item => !empty.has(item.name))) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-group-orders', parameter: 'groupOrders' }
      }
      if (!unitsAreSpaced(units.filter(unit => unit.key !== null))) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'order-invalid', parameter: 'orders' }
      }
      const committed = await commit({ ledger: { ...snapshot.ledger, ...next } })
      if (committed.ok === false) return committed
      return { ok: true, revision: committed.revision ?? snapshot.revision }
    })
  }

  // 迁移档的固定顺序:迁移失败 > 迁移撞名。文件级损坏档排在它们之前,由读取命中的那一个给出
  const MIGRATION_REASONS = Object.freeze(['migration-failed', 'migration-collision'])

  // 此刻成立的全部异常态原因,按固定顺序排列:文件级损坏档在最前,其后是两个迁移档
  // 挡住 start 的那条记录(已有活动态,或未确认 live):命中即该配置此刻会被 run/conflict 拒绝。
  // stop-unconfirmed-cleanup 不阻止 start,所以它不算(r24 L899)
  function blockingRecordOf(workspace, configId) {
    const record = store.byWorkspace(workspace).find((item) =>
      item.configId === configId && item.state !== 'stop-unconfirmed-cleanup' && isActiveOrUnconfirmed(item.state))
    return record ?? null
  }

  // 此刻成立的全部损坏原因,按第 3 节的固定顺序:文件级损坏 > 迁移失败 > 迁移撞名。
  // 文件级那一路读不出来时,末尾两路是否成立无从判断,只列能确认的那些,不猜
  function allCorruptedReasons(detail) {
    const reason = typeof detail.reason === 'string' && detail.reason !== '' ? detail.reason : null
    if (reason === null) return []
    if (MIGRATION_REASONS.includes(reason) === false) return [reason]
    // 迁移类原因:排在文件级之后,且同一份磁盘可能两路都成立
    return MIGRATION_REASONS.filter((item) => item === reason || detail.migrationAlsoFailed === true)
  }

  // 旧配置文件是否还在、是否已迁移。判据是账本里那条迁移记录本身,不看旧文件此刻在不在。
  // 已迁移时源指纹可以是 null(那时旧文件早已不存在),所以不能拿「指纹非空」当已迁移(r24 L896)
  function legacyStateOf(inspected) {
    return {
      exists: inspected?.legacyExists === true,
      migrated: inspected?.migrated === true,
    }
  }

  // ---- stop 的三分与阻塞 ----

  // 停止路径的三种结果:进程已确认退出且承载已清理 / 已退出但承载没清理完 / 没确认退出。
  // record 必须是「此刻」的记录:调用方在发信号之前拿到的旧快照里还是 running,
  // processStop 回来时记录已经被 stopGracefully 推进到终态,拿旧快照判会把这次调用错判成 alreadyStopped
  async function stopVerdict(runId, record, { code = null } = {}) {
    const generation = generationOf(runId)
    const seq = record?.runSeq
    if (record === null) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: 'not-found' }
    if (isConfirmedTerminal(record.state)) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: record.state }
    if (record.state === 'stop-unconfirmed-cleanup') {
      return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
    }
    const binding = instances.get(runId)
    const carrier = binding ? await processes.carrierState(binding) : 'clean'
    if (generationOf(runId) !== generation) {
      const current = store.byRunId(runId)
      if (current?.state === 'stopped' && current.runSeq === record.runSeq) return { outcome: STOP_OUTCOME.STOPPED, reason: null }
      return reusedVerdict(current)
    }
    // 承载清了但记录已被新一代复用:不把别人的运行判成超时
    if (store.byRunId(runId)?.runSeq !== seq) return reusedVerdict(store.byRunId(runId))
    if (carrier !== 'clean' && carrier !== 'dirty') {
      if (store.byRunId(runId)?.state === 'stop-unconfirmed-cleanup') return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
      return unconfirmedLiveNow(runId, false, CONNECTION_UNCONFIRMED)
    }
    if (carrier === 'dirty') {
      const next = store.update(runId, { state: 'stop-unconfirmed-cleanup', queued: false, queuePosition: null, restartTransaction: null })
      if (next !== null) await commit(runId)
      return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
    }
    // 承载已清理:按归属表落终态
    const next = store.toTerminal(runId, { interrupted: false, userStopRequested: true, exitCode: code ?? binding?.exitCode })
    noteTerminalFailure(runId, next)
    if (next !== null) {
      noteInterrupted(runId, record.interruptedFrom)
      signalFailures.delete(runId)
      clearUserStopRequested(runId)
      bumpGeneration(runId)
      releaseInstance(runId)
      await commit(runId)
      events.emit('terminal', next)
    }
    return { outcome: STOP_OUTCOME.STOPPED, reason: null }
  }

  // 强制停止返回「已退出」之后只做有限复核:退出事件把记录推进到终态是另一条链路,
  // 可能比 forceStop 的返回晚一格;复核用剩余墙钟预算,不再另加独立收尾窗口
  const FORCE_SETTLE_MS = 50

  // 等已入队的落盘写完成,不产生新写
  const drainWrites = async () => {
    if (typeof store.drainPersist === 'function') await store.drainPersist()
  }

  // 墙钟先到:立刻把活动记录落 live 并返回,不等待仍在发送的信号或回执
  async function wallClockLive(runId, generation) {
    const current = store.byRunId(runId)
    if (current === null) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: 'not-found' }
    if (generationOf(runId) !== generation) return reusedVerdict(current)
    if (isConfirmedTerminal(current.state)) return { outcome: STOP_OUTCOME.STOPPED, reason: null }
    if (current.state === 'stop-unconfirmed-cleanup') return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
    if (current.state === 'stop-unconfirmed-live') return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
    if (current.state !== 'running' && current.state !== 'stopping') return reusedVerdict(current)
    await settleLive(runId)
    return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
  }

  // 墙钟先到的内部信号:不进入对外结果
  class WallExpiredError extends Error {}
  const WALL = Symbol('wall-expired')

  // 让操作与墙钟截止时刻赛跑:每次定时到期都复核墙钟,未到则按剩余时间重排;
  // 到点返回 WALL,操作本身继续在后台收尾。墙钟可被注入时钟跳跃提前触发。
  const raceStop = (deadline, work) => new Promise((resolve, reject) => {
    let timer = null
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      fn(value)
    }
    const arm = () => {
      if (done) return
      const left = deadline - nowWall()
      if (left <= 0) { finish(resolve, WALL); return }
      timer = setTimeout(() => {
        timer = null
        arm()
      }, Math.min(left, STOP_POLL_MS))
      timer.unref?.()
    }
    arm()
    work.then((value) => finish(resolve, value), (error) => finish(reject, error))
  })

  // 等到记录不再处于活动态,返回此刻的记录;记录消失或被移出 running/stopping 都算落定
  async function waitForTerminal(runId, boundMs) {
    const until = wallNow() + boundMs
    for (;;) {
      const record = store.byRunId(runId)
      if (record === null) return null
      if (record.state !== 'running' && record.state !== 'stopping') return record
      if (wallNow() >= until) return record
      await delay(STOP_POLL_MS)
    }
  }

  // 到期落 live:落 live 与返回是同一时刻,这次调用不再追加触发清理重试
  async function settleLive(runId) {
    store.update(runId, { state: 'stop-unconfirmed-live', queued: false, queuePosition: null, restartTransaction: null, failureMark: null, failureStage: null, failureDetail: null, exitCode: null })
    noteHistory(runId, '强制停止已超时,进程可能仍在运行')
    // 先同步发布内存真相，再发起落盘；返回前等待已入队的落盘写完成，
    // 盘上记忆与内存、返回是同一时刻，不另加等待窗口。
    changed(runId)
    const write = store.persist()
    await write.catch(() => {})
    return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
  }

  /**
   * Agent stop 的阻塞:等进程确认退出或到达上界。
   * - 强制停止自己的上界先到:记录在那一刻落 live,本次阻塞随之结束;
   * - 60 秒先到:到期这一刻同样把记录落成 live 并返回(不看强制信号有没有发出去);
   * - 到期/退出那一刻记录已不在 running/stopping/未确认态:返回 alreadyStopped,
   *   reason 取该状态同义值,被新运行复用时 detail 写「记录已被新的一次运行复用」。
   */
  async function waitStopSettled(runId, deadlineMs, { generation = generationOf(runId), deadline = Infinity } = {}) {
    const startedAt = monotonicNow()
    for (;;) {
      const record = store.byRunId(runId)
      if (record === null) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: null }
      if (generationOf(runId) !== generation) return reusedVerdict(record)
      if (isConfirmedTerminal(record.state)) return { outcome: STOP_OUTCOME.STOPPED, reason: null }
      if (record.state === 'stop-unconfirmed-cleanup') return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
      if (record.state === 'stop-unconfirmed-live') return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
      if (record.state !== 'running' && record.state !== 'stopping') return reusedVerdict(record)
      const monoLeft = deadlineMs - (monotonicNow() - startedAt)
      const wallLeft = deadline - nowWall()
      const left = Math.min(monoLeft, wallLeft)
      if (left <= 0) {
        // 到期这一刻按记录此刻的情况三分。到期时记录已经不在停止路径上的不再推进
        if (record.state !== 'running' && record.state !== 'stopping') return reusedVerdict(record)
        // 到期这一刻再看一眼进程:可能刚刚退出
        const exit = await processes.probeExit(runId, 0)
        if (generationOf(runId) !== generation || store.byRunId(runId)?.runSeq !== record.runSeq) return reusedVerdict(store.byRunId(runId))
        if (exit.state === 'exited') return stopVerdict(runId, store.byRunId(runId), { code: exit.code })
        return wallClockLive(runId, generation)
      }
      // 探测自带超时；宿主立即报错或仍在运行时也要让出本轮剩余时间，避免微任务自旋。
      const interval = Math.min(left, STOP_POLL_MS)
      const nextPoll = monotonicNow() + interval
      const exit = await processes.probeExit(runId, interval)
      if (exit.state === 'exited') {
        const current = store.byRunId(runId)
        if (current === null) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: null }
        if (generationOf(runId) !== generation) return reusedVerdict(current)
        if (isConfirmedTerminal(current.state)) return { outcome: STOP_OUTCOME.STOPPED, reason: null }
        if (current.state !== 'running' && current.state !== 'stopping') return reusedVerdict(current)
        return stopVerdict(runId, current, { code: exit.code })
      }
      const remaining = nextPoll - monotonicNow()
      if (remaining > 0) await delay(remaining, undefined, { ref: false })
    }
  }

  // alreadyStopped 的 reason 取记录此刻实际状态;被新的运行复用时带 detail
  function reusedVerdict(record) {
    if (!record) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: 'not-found' }
    if (isPreparing(record.state)) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: record.state, detail: REUSED_DETAIL }
    return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: record.state }
  }

  // 取消重启:restartTransaction 立即回 null。之后旧实例退出不进准备段
  async function cancelRestartIntent(runId) {
    const record = store.byRunId(runId)
    if (record === null) return false
    if (record.state === 'stopping' && record.restartTransaction === 'stopping') {
      discardAdmission(runId)
      store.update(runId, { restartTransaction: null })
      await store.persist()
      changed(runId)
      return true
    }
    return false
  }

  // 日志按工作区和配置复用。记录移出内存后仍须阻止同一配置抢先启动，直到落盘完成。
  const clearing = new Map()
  const clearingKey = (workspace, configId) => JSON.stringify([workspace, configId])

  async function clearRecord(runId) {
    if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
    const record = store.byRunId(runId)
    if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
    const key = clearingKey(record.workspace, record.configId)
    if (!isConfirmedTerminal(record.state) || clearing.has(key)) {
      return { ok: false, code: ERR.RUN_CLEAR_REJECTED, reason: 'not-clearable', state: record.state }
    }
    clearing.set(key, record)
    try {
      try {
        await rm(logPathForRecord(record), { force: true })
      } catch (error) {
        return { ok: false, code: ERR.INTERNAL, reason: 'log-remove-failed', detail: String(error?.message ?? error) }
      }
      store.remove(runId, 'cleared')
      if (!await gateWrite()) {
        // 日志已删，不虚报清理成功；保留记录供重试。重复删除缺失文件是安全的。
        store.replace(record)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED }
      }
      workspaceStore?.deferRetirement?.(record.workspace, record.configId)
      bumpGeneration(runId)
      gone(runId, 'cleared')
      return { ok: true, runId }
    } finally {
      clearing.delete(key)
    }
  }

  // 配置删除后的任务收尾:已确认终态的任务随配置一起移除,活动态与未确认态保留为孤儿
  async function clearFinishedTasksOfConfig(workspace, configId, deleted) {
    const cleanupFailures = []
    for (const record of store.byWorkspace(workspace)) {
      if (record.configId !== configId || isConfirmedTerminal(record.state) === false) continue
      const result = await clearRecord(record.runId)
      if (!result.ok) cleanupFailures.push({ runId: record.runId, code: result.code, reason: result.reason })
    }
    return cleanupFailures.length ? { ...deleted, cleanupFailures } : deleted
  }

  const service = {
    events,
    store,
    queue,
    processes,
    frames,
    sleepDetector,
    // 深搜的保留窗口读取口:{ startByte, writtenPos },同步返回(与 w11 核准的契约)
    windowOf: windowOfRecord,
    windowOfResolved,
    logWindows,
    // 这一轮记录的日志路径:容器类目标按冻结标志给持有机固定目录(深搜等外部读取口共用)
    logPathOf: logPathForRecord,
    withAgentTasks(workspace, configs, groups) {
      return onceTasks.overlay(workspace, configs, groups)
    },

    // ---- 配置编辑器(第 3 节,面板内部的调用) ----
    listDockerServers: () => settingsStore.listDockerServers(),
    async testDockerServer(draft, direct = false) {
      const server = normalizeDockerServer(draft, { testing: true })
      if (!server) return { ok: false, reason: 'invalid', field: dockerServerInvalidField(draft, { testing: true }) }
      if (server.auth === 'password' && server.hostFingerprint && !draft.password) {
        const loaded = await settingsStore.read()
        const match = loaded.settings?.dockerServers?.find(row => serverIdOf(row) === serverIdOf(server))
        if (!match || match.hostFingerprint !== server.hostFingerprint) return { ok: false, reason: 'invalid-password' }
      }
      return probeDockerServer(server, item => draft.password ?? settingsStore.passwordOf(item), { direct })
    },
    saveDockerServer: (server, options) => settingsStore.saveDockerServer(server, options),
    removeDockerServer: serverId => settingsStore.removeDockerServer(serverId),
    async testSdk({ sdkId } = {}) {
      const result = await settingsStore.read()
      if (!result.ok) return { ok: false, reason: 'settings-corrupted' }
      return probeSdk({ settings: result.settings, sdkId, launch, processes, passwordOf: settingsStore.passwordOf, signal: probeLifetime.signal })
    },
    // 本机探测某类型 SDK 的候选安装目录:只读文件系统并试跑版本命令,不改设置
    async detectLocalSdks({ type } = {}) {
      if (typeof type !== 'string' || type.trim() === '' || type === 'generic') return { ok: true, items: [] }
      const result = await settingsStore.read()
      if (!result.ok) return { ok: false, reason: 'settings-corrupted' }
      const profile = sdkProfileOf(result.settings, type.trim())
      if (!profile) return { ok: true, items: [] }
      const items = await scanLocalSdks({ type: type.trim(), profile, run })
      return { ok: true, items }
    },
    async listSdkProfiles() {
      const result = await settingsStore.read()
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.settings.sdkProfiles) } : { ...result, field: 'settings' }
    },
    async saveSdkProfile(profile) {
      const result = await settingsStore.upsertSdkProfile(profile)
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.sdkProfiles) } : result
    },
    async removeSdkProfile(profileId) {
      const result = await settingsStore.removeSdkProfile(profileId)
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.sdkProfiles) } : result
    },
    openConfigEditor: (args = {}) => editor.openEditor({ workspace: args.workspace ?? null }),
    async projectMapping(args) {
      const loaded = await settingsStore.read()
      if (!loaded.ok) return { ok: false, code: ERR.STORE_CORRUPTED, detail: '请先修复运行环境设置。' }
      return projectMappings.edit(loaded.settings, args)
    },
    recheckConfigEditor: (args = {}) => editor.recheck({ workspace: args.workspace ?? null, base: args.base }),

    // 浏览器侧改分组的折叠态:只动账本里目标组的 collapsed,任务文件原字节不动。
    // 走统一账本事务(tasksText 传 null 即「这次不改任务文件」),与配置写入共用同一把锁与同一个 seq
    setGroupCollapsed: ({ name, collapsed, expectedRevision, workspace }) =>
      setGroupCollapsed({ name, collapsed, expectedRevision, workspace }),
    configMeta: (args) => configMeta(args),
    patchConfigMeta: (args) => patchConfigMeta(args),
    createGroup: (args) => createGroup(args),
    removeGroup: (args) => removeGroup(args),
    reorderConfigs: (args) => reorderConfigs(args),
    saveConfigEditor: ({ workspace, configuration, mode, base, overwrite, expectedRevision, orders }) =>
      editor.saveConfiguration({ workspace, configuration, mode, base, overwrite, expectedRevision, orders }),
    scanConfigProjects: ({ workspace, options } = {}) => editor.scanProjects({ workspace, options }),
    importConfigSuggestions: ({ workspace, keys } = {}) => editor.importScan({ workspace, keys }),
    duplicateConfigEditor: ({ workspace, configId, label, expectedRevision }) =>
      editor.duplicateConfiguration({ workspace, configId, label, expectedRevision }),
    async deleteConfigEditor({ workspace, configId, expectedRevision, base }) {
      const result = await editor.deleteConfiguration({ workspace, configId, expectedRevision, base })
      if (result.ok === false) return result
      return clearFinishedTasksOfConfig(workspace, configId, result)
    },
    rebuildTasksFile: ({ workspace, confirm }) => editor.rebuildTasks({ workspace, confirm }),

    // 初始化:读盘 → 两步回灌(落盘态改成 live / 准备中的删除 → 一次 5 秒探测)→ 落盘。
    // 两步在同一流程里完成,中间态不发状态帧
    async init() {
      const loaded = await store.load()
      if (loaded.ok === false) return { ok: false, reason: ERR.STORE_CORRUPTED }
      await this.recover()
      sleepDetector.start()
      return { ok: true }
    },

    // 运行记录恢复可读之后的第一次读取做内存对磁盘的校正(需求 r24 L82:面板重新加载的同一规则,
    // Agent 没有「重新加载」动作,由 list 第一次调用承担)。链式串行,避免两次并发校正互相覆盖;
    // 校正内部任何异常都吞成「这次没校正」,不往调用方抛——list 的返回形状不因它变化。
    // 校正是「修好之后按内存追认」:被内存覆盖或新追加的记录逐条补发状态帧,被抹掉的删除不发帧;
    // 随后立即落盘。不跑 recover 的宿主重启回灌——本进程没重启,排队与持有中的记录不许被删或转 live;
    // 磁盘回灌带来的未确认记录由 listReport 的常规探测推进
    recoverChain: null,
    recoverIfReadable() {
      const step = async () => {
        try {
          if (store.isCorrupted() === false) return { ok: false, skipped: true }
          const snapshot = store.snapshotForReconcile()
          const reloaded = await store.reload({ memoryRecords: snapshot.records, tombstonedIds: snapshot.tombstonedIds })
          if (reloaded.ok === false) return { ok: false, skipped: false }
          for (const runId of reloaded.changed) {
            if (store.byRunId(runId) !== null) publishState(runId)
          }
          await store.persist()
          return { ok: true, changed: reloaded.changed.length, erased: reloaded.erased.length }
        } catch {
          return { ok: false, skipped: false }
        }
      }
      this.recoverChain = (this.recoverChain ?? Promise.resolve()).then(step, step)
      return this.recoverChain
    },

    // 回灌。回灌以磁盘上的运行记录为准,内存里的旧值丢弃
    async recover() {
      const changes = store.restoreAfterHostRestart()
      for (const record of store.all()) {
        if (record.containerLogType) {
          containerRunOfRunId.set(record.runId, true)
          if (record.containerLogType === REMOTE_LOG_TARGET_TYPE) remoteLogRunIds.add(record.runId)
          // 新宿主没有原实例的控制句柄，不能依据重绑后的配置放行或移除另一个实例。
          if (record.state === 'stop-unconfirmed-cleanup' && !instances.has(record.runId)) {
            store.update(record.runId, { state: 'stop-unconfirmed-live' })
          }
          continue
        }
        if (isConfirmedTerminal(record.state) === true) continue
        try {
          const config = await configOf(record.workspace, record.configId)
          const loaded = await settingsStore.read()
          const target = loaded.ok && config
            ? resolveConfigTarget(loaded.settings, config).target ?? null
            : null
          if (target !== null && isContainerTargetType(target.type) === true) containerRunOfRunId.set(record.runId, true)
          if (target !== null && target.type === REMOTE_LOG_TARGET_TYPE) remoteLogRunIds.add(record.runId)
        } catch {
          // 设置读不出来时保持非容器形态,与回灌前一致
        }
      }
      // 崩溃时刚转成 live 与卸载时已落盘的未确认记录只探测一次。
      const unconfirmed = store.unconfirmed()
      if (unconfirmed.length > 0) await probeRecords(unconfirmed)
      await store.persist()
      return changes
    },

    // Agent `list` 每项恰好十八个字段 + 派生 logPath(r24 L760);只落盘、只在面板详情区展示的
    // 字段(SUMMARY_OMIT_FIELDS)不进 Agent 面的摘要
    listEntries(workspace = null) {
      return store.summaries()
        .filter((summary) => workspace === null || summary.workspace === workspace)
        .map((summary) => {
          const out = { ...summary }
          for (const field of LIST_OMIT_FIELDS) delete out[field]
          return out
        })
    },

    // list:先探一批未确认记录,再返回探测后的摘要;workspace 为空时是全局列表,给出时只处理该工作区
    async listReport(workspace = null) {
      const pending = workspace === null ? store.unconfirmed() : store.unconfirmed().filter((record) => record.workspace === workspace)
      await probeRecords(pending)
      return this.listEntries(workspace)
    },

    list() {
      return this.listEntries()
    },

    // 浏览器侧运行记录快照:只读落盘状态,不触发未确认记录探测(那是 Agent `list` 的行为)。
    // 运行记录损坏时给结构化错误,reason 区分 config-duplicate 与 store/corrupted(r24 L88)。
    // 损坏那一刻先在后台触发一次恢复校正(r24 L82 的同一规则,面板的「重新加载工作区」重新
    // fetch /runs 时就吃到它),本次仍按损坏返回;修好之后的下一次 /runs 即为正常快照
    runsState() {
      if (store.isCorrupted() === true) void this.recoverIfReadable()
      const state = store.runsState()
      if (state.ok === false) return { ok: false, reason: state.reason, detail: state.detail ?? null }
      return {
        ok: true,
        runs: state.runs.map((record) => recordSummary(record, { logPath: logPathForRecord(record) })),
        droppedCount: state.droppedCount ?? 0,
        // 远端日志归属只随当前仍在记录里的 runId 快照,已清理或消失的不再带出
        remoteLogRunIds: state.runs.filter((record) => remoteLogRunIds.has(record.runId)).map((record) => record.runId),
      }
    },

    // 面板展开:只探测已加载工作区的未确认记录
    async probeWorkspace(workspace) {
      await probeRecords(store.unconfirmed().filter((record) => record.workspace === workspace))
      return this.listEntries()
    },

    recordOf(runId) {
      return store.byRunId(runId)
    },

    // start:准入 → 前探测 → 新建/复用记录 → 排队
    async start({ configId, workspace, onAccepted }) {
      if (shuttingDown) return { ok: false, code: ERR.INTERNAL, reason: '服务正在卸载' }
      if (!canSpawn()) return subprocessUnavailable()
      const admitted = await admitConfig({ workspace, configId })
      if (admitted.ok === false) return admitted
      // 记录状态那一关:已确认终态与 cleanup 复用,否则新建。
      // 一条 configId 在同一工作区只能有一条记录;别的工作区同名配置的记录是另一条配置的事,
      // 不参与这里的准入(跨工作区只看当前工作区的记录,§12 L755)
      const own = store.byConfigId(configId, workspace)
      // 复核和远端交付都可能跨代。退出证据只属于探测时这一个承载实例。
      const [evidence] = own && isUnconfirmed(own.state) ? await probeRecords([own]) : []
      const admission = admitRecordForStart(workspace, configId, evidence)
      if (!admission.ok) return admission
      let ready
      if (admitted.servers.size) {
        ready = await prepareRemote(workspace, admitted)
        if (!ready.ok) return ready
        const conflict = admitRecordForStart(workspace, configId, evidence)
        if (!conflict.ok) {
          releaseProject(ready.delivery)
          return conflict
        }
      }
      if (shuttingDown || !canSpawn()) {
        releaseProject(ready?.delivery)
        return shuttingDown ? { ok: false, code: ERR.INTERNAL, reason: '服务正在卸载' } : subprocessUnavailable()
      }
      const existing = store.byConfigId(configId, workspace)
      // 受理之前先记下原状态:cleanup 记录被受理运行时,历史提示要整体覆盖为
      // 「残留实例标识与原因」(r24 §6;先清空,再判断是不是 cleanup,是才写入)
      const admittedFromCleanup = existing !== null && existing.state === 'stop-unconfirmed-cleanup'
      const admittedInstance = existing !== null ? instanceOf(existing.runId) : null
      const record = existing !== null
        ? store.reuse(existing.runId, { queuePosition: null })
        : store.create({ configId, workspace })
      bumpGeneration(record.runId)
      if (admittedFromCleanup === true) {
        // 整体覆盖:reuse 已把 history 清空,这里按这一轮的残留写入
        store.update(record.runId, { history: `清理未确认,实例标识 ${admittedInstance ?? '未知'}` })
      }
      // 创建记录是一次落盘:写不进就不启动,记录删除、cancelled 终结帧、start 返回 internal
      const created = await gateWrite()
      if (created === false) {
        releaseProject(ready?.delivery)
        failTransaction(record.runId, { reason: WRITE_FAILED })
        noteHistory(record.runId, START_WRITE_FAILED_NOTE)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      if (shuttingDown || store.byRunId(record.runId) === null) {
        releaseProject(ready?.delivery)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      if (!canSpawn()) {
        releaseProject(ready?.delivery)
        if (existing) store.replace(existing)
        else store.remove(record.runId, 'cancelled')
        await store.persist()
        return subprocessUnavailable()
      }
      signalFailures.delete(record.runId)
      clearUserStopRequested(record.runId)
      if (admitted.destination) admittedDestinations.set(record.runId, { ...ready, destination: admitted.destination, recheck: !queue.isIdle() || !queue.isEmpty() })
      const position = queue.enqueue(record.runId)
      const queued = store.update(record.runId, { queued: true, queuePosition: position })
      refreshPositions()
      // §12 L801:返回的 state/queued/queuePosition/runSeq/cleared 是「受理那一刻」的现值。
      // 推进队列会把记录推进到 building/starting/终态,那些变化不影响这次受理的返回值
      const accepted = {
        runId: queued.runId,
        configId: queued.configId,
        state: queued.state,
        queued: queued.queued,
        queuePosition: queued.queuePosition,
        runSeq: queued.runSeq,
        cleared: queued.cleared,
      }
      await store.persist()
      // 再次受理运行:上一轮留下的终结标记作废,帧流从这一帧起恢复
      frames.resume(record.runId)
      changed(record.runId)
      onAccepted?.()
      // 队列空闲时受理即开始执行,调用方要立刻看到真实状态,所以这里等这一轮推进
      await pump()
      return { ok: true, ...accepted }
    },

    /**
     * stop:第 12 节那张表逐格照做。返回 { ok, outcome, reason, detail?, state }。
     * 阻塞上界 60 秒,与强制停止自己的上界谁先到期谁生效。
     */
    async stop({ runId, force = false }) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      // 调用级墙钟从入口起算:任何目标的单次停止都不越过 60 秒或更短的单调阶梯
      const deadline = nowWall() + stopBlockBoundMs
      const remainingWall = () => {
        const ms = deadline - nowWall()
        if (ms <= 0 || nowWall() >= deadline) throw new WallExpiredError()
        return ms
      }
      const generation = generationOf(runId)
      const original = store.byRunId(runId)
      const superseded = () => generationOf(runId) !== generation || store.byRunId(runId)?.runSeq !== original.runSeq
      const restartStopping = original?.state === 'stopping' && original.restartTransaction === 'stopping'
      const finish = (verdict) => {
        const current = store.byRunId(runId)
        // 日志轮次只在清空点递增。终态之后再受理一次，即使准备失败，也已不是本次停止的对象。
        if (superseded()) {
          const sameExit = generationOf(runId) === generation + 1 && current?.runSeq === original.runSeq &&
            current.readyAt === original.readyAt && isConfirmedTerminal(current.state)
          if (!sameExit) return { ok: true, ...reusedVerdict(current), state: current?.state ?? null }
          verdict = { outcome: STOP_OUTCOME.STOPPED, reason: null }
        }
        return { ok: true, ...finalizeStopVerdict(runId, verdict, restartStopping) }
      }
      try {
        const record = original
        if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
        if (isConfirmedTerminal(record.state)) {
          return { ok: true, ...reusedVerdict(record) }
        }
        // 排队中:取消排队,记录删除。普通启动与重启准备段一样发 cancelled 终结帧
        if (record.state === 'queued' || record.state === 'restarting') {
          const wasRestart = record.restartTransaction === 'preparing'
          const before = record.state
          if (before === 'restarting' && queue.activeRunId() === runId) {
            // 正在执行准备步骤:按取消准备处理(先终止当前步骤再删记录),名额随事务释放
            const cancelled = await interruptPreparing(runId)
            return { ok: true, outcome: STOP_OUTCOME.CANCELLED, reason: cancelled.wasRestart ? RESTART_CANCELLED : null, state: before }
          }
          queue.cancel(runId)
          store.remove(runId, 'cancelled')
          bumpGeneration(runId)
          refreshPositions()
          await store.persist()
          gone(runId, 'cancelled')
          return {
            ok: true,
            outcome: before === 'queued' ? STOP_OUTCOME.DEQUEUED : STOP_OUTCOME.CANCELLED,
            reason: wasRestart ? RESTART_CANCELLED : null,
            state: before,
          }
        }
        // 准备中(正在执行 build / beforeRun / 正在拉起):中断当前步骤、取消事务。
        // 先终止、等结果、再删记录;终止不了才在终结帧里注明并附实例标识
        if (record.state === 'building' || record.state === 'starting') {
          const cancelled = await interruptPreparing(runId)
          return { ok: true, outcome: STOP_OUTCOME.CANCELLED, reason: cancelled.wasRestart ? RESTART_CANCELLED : null, state: record.state }
        }
        if (record.state === 'running' && force === false && processes.isStoppingByForce?.(runId) === true) {
          // 调用从 running 开始，但首条停止已经发出强制信号并处理并发结果，不能再开一条停止。
          return { ok: true, outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null, state: record.state }
        }
        if (record.state === 'running' && force === false) {
          // 先发优雅信号:发不出去的目标当场落 live,不进 stopping、不等上界
          store.update(runId, { state: 'stopping', stopDeadline: monotonicNow() })
          changed(runId)
          const graceful = await raceStop(deadline, processes.stopGracefully(runId))
          if (superseded()) return finish()
          // 墙钟先到或已落未确认态:按此刻记录三分并返回
          if (graceful === WALL || store.byRunId(runId)?.state === 'stop-unconfirmed-live') {
            return { ok: true, ...(await wallClockLive(runId, generation)), state: store.byRunId(runId)?.state ?? null }
          }
          if (graceful.ok === false && graceful.reason === 'signal-failed') {
            return { ok: true, ...(await unconfirmedLiveNow(runId, false)) }
          }
          const verdict = await waitStopSettled(runId, stopBudget(runId), { generation, deadline })
          return finish(verdict)
        }
        if (record.state === 'stop-unconfirmed-live') {
          // 立即返回 live,同时触发一次「强制停止(重试)」,不阻塞。
          // 结果回来时记录已经不在未确认态了就静默丢弃
          const liveGeneration = generationOf(runId)
          void retryLive(runId, liveGeneration)
          return { ok: true, outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null, state: record.state }
        }
        if (record.state === 'stop-unconfirmed-cleanup') {
          // 立即返回 cleanup,同时触发一次清理重试,不阻塞
          void retryCleanup(runId)
          return { ok: true, outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null, state: record.state }
        }
        if (record.state === 'stopping') {
          // 强制停止已经在执行:立即返回 alreadyStopping,不阻塞
          if (processes.isStoppingByForce?.(runId) === true) {
            if (restartStopping) await cancelRestartIntent(runId)
            return { ok: true, outcome: STOP_OUTCOME.ALREADY_STOPPING, reason: restartStopping ? RESTART_CANCELLED : null, state: store.byRunId(runId)?.state ?? record.state }
          }
          // 还在优雅停止中:先取消重启意图,再升级为强制停止并阻塞到停止有结果
          if (restartStopping) {
            await cancelRestartIntent(runId)
            if (superseded()) return finish()
          }
          const upgraded = await raceStop(deadline, processes.stopGracefully(runId))
          if (superseded()) return finish()
          if (upgraded === WALL || store.byRunId(runId)?.state === 'stop-unconfirmed-live') {
            return finish(await wallClockLive(runId, generation))
          }
          if (upgraded.ok === false && upgraded.reason === 'signal-failed') {
            return finish(await unconfirmedLiveNow(runId, restartStopping))
          }
          // 优雅停止仍在进行(already-stopping 或升级失败):转入直接强停路径,不再把预算耗在优雅等待上
        }
        if (record.state === 'running' || record.state === 'stopping') {
          // force:直接强制停止,不经过优雅停止;stopping 且强制尚未发出:升级为强制停止
          // 信号发出前就打上标记:forceStop 的返回可能比 exit 事件早,
          // exit 事件到达时 finishRun 要靠这个标记把这次退出判成用户停的
          markUserStopRequested(runId)
          const forced = await raceStop(deadline, processes.forceStop(runId))
          if (superseded()) return finish()
          if (forced === WALL) return finish(await wallClockLive(runId, generation))
          if (forced.ok === true) {
            // 直接强停的命令回执不等于退出确认:以此刻记录的实际状态给出结论
            return finish(await wallClockLive(runId, generation))
          }
          if (forced.reason === 'signal-failed') {
            return finish(await unconfirmedLiveNow(runId, restartStopping))
          }
          // 强制停止没确认退出:本次 forceStop 已经消耗完强停上界，复核必须从到期点开始，不能再等一轮。
          const verdict = await waitStopSettled(runId, 0, { generation, deadline })
          return finish(verdict)
        }
        const verdict = await waitStopSettled(runId, stopBudget(runId), { generation, deadline })
        return finish(verdict)
      } catch (error) {
        if (!(error instanceof WallExpiredError)) throw error
        // 墙钟先到:按此刻记录三分并落 live,迟到的信号回执不再推进任何东西
        const current = store.byRunId(runId)
        if (current === null) return { ok: true, outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: null }
        const verdict = await wallClockLive(runId, generation)
        return { ok: true, ...verdict }
      }
    },

    // 放弃确认:只接受 live,转 failed-exit 并带失败标记
    async abandon(runId) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const record = store.byRunId(runId)
      if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
      if (record.state !== 'stop-unconfirmed-live') {
        return { ok: false, code: ERR.RUN_ABANDON_REJECTED, reason: 'not-unconfirmed-live', state: record.state }
      }
      // 立即停止收集输出并解除退出监听:此后进程的任何输出与退出事件都不改这条记录
      processes.abandon(runId)
      // 先发 abandoned 终结帧(这一代的输出到此为止),落 failed-exit 后再发状态帧
      publishEnd(runId, 'abandoned')
      noteHistory(runId, `${ABANDON_NOTE};实例标识 ${instanceOf(runId) ?? '未知'}`)
      const next = store.abandon(runId)
      if (next !== null) {
        store.update(runId, { failureStage: '退出', failureDetail: '用户放弃确认，退出未被确认' })
      }
      bumpGeneration(runId)
      signalFailures.delete(runId)
      clearUserStopRequested(runId)
      instances.delete(runId)
      if (next !== null) changed(runId)
      await store.persist()
      return { ok: true, runId, state: next?.state ?? null, failureMark: next?.failureMark ?? null }
    },

    // 清理记录(已确认终态):只发终结帧,不发状态帧
    async clear(runId) {
      return clearRecord(runId)
    },

    // 重试清理:cleanup 记录的推进路径之一,与探测同一张归属表
    async retryCleanupNow(runId) {
      const record = store.byRunId(runId)
      if (record === null || record.state !== 'stop-unconfirmed-cleanup') return null
      await retryCleanup(runId)
      return store.byRunId(runId)
    },

    // restart:只接受 running。停止段 → 旧实例退出 → 准备段(全程 restarting)
    // workspace 由 Agent 面传入:这个 runId 的记录不属于当前会话工作区时按 workspace-mismatch 拒绝
    async restart(runId, { workspace = null, panelCancel = false, onAccepted } = {}) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const record = store.byRunId(runId)
      if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
      if (workspace !== null && record.workspace !== workspace) {
        return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'workspace-mismatch' }
      }
      if (panelCancel === true) {
        if (record.restartTransaction !== 'stopping') return { ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: record.state, reason: 'run-changed' }
        await cancelRestartIntent(runId)
        return { ok: true, runId, state: store.byRunId(runId)?.state ?? record.state, reason: RESTART_CANCELLED }
      }
      if (record.state !== 'running') {
        // 活动态先按准入顺序返回 run/conflict:那不是「不可重启」而是「现在有在途事务」
        if (isPreparing(record.state) || record.state === 'stopping') {
          return { ok: false, code: ERR.RUN_CONFLICT, state: record.state, reason: 'active-run' }
        }
        return { ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: record.state, reason: 'not-running' }
      }
      if (!canSpawn()) return subprocessUnavailable()
      const handle = processes.handleOf(runId)
      const generation = generationOf(runId)
      const admitted = await admitConfig({ workspace: record.workspace, configId: record.configId })
      if (admitted.ok === false) return admitted
      let ready
      if (admitted.servers.size) {
        ready = await prepareRemote(record.workspace, admitted)
        if (!ready.ok) return ready
      }
      const sameInstance = () => !shuttingDown && handle && processes.handleOf(runId) === handle &&
        generationOf(runId) === generation && store.byRunId(runId)?.runSeq === record.runSeq &&
        store.byRunId(runId).state === 'running' && !processes.isStoppingByForce(runId)
      const changedRun = () => ({ ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: store.byRunId(runId)?.state ?? null, reason: 'run-changed' })
      if (!sameInstance()) {
        releaseProject(ready?.delivery)
        return changedRun()
      }
      if (!canSpawn()) {
        releaseProject(ready?.delivery)
        return subprocessUnavailable()
      }
      // 受理那一刻的落盘:写不进就返回 internal,旧实例不动
      const patch = { state: 'stopping', restartTransaction: 'stopping', stopDeadline: monotonicNow() }
      const saved = await store.persist(undefined, { runId, runSeq: record.runSeq, patch })
      if (!saved.ok) {
        releaseProject(ready?.delivery)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      if (!sameInstance() || !canSpawn()) {
        const rejected = sameInstance() ? subprocessUnavailable() : changedRun()
        releaseProject(ready?.delivery)
        await store.persist()
        return rejected
      }
      store.update(runId, patch)
      bumpGeneration(runId)
      if (admitted.destination) admittedDestinations.set(runId, { ...ready, destination: admitted.destination, recheck: true })
      changed(runId)
      onAccepted?.()
      // 停止段:与普通停止走同一套状态机,只是面板按钮的含义不同
      const accepted = store.byRunId(runId) ?? record
      const graceful = await processes.stopGracefully(runId)
      if (!graceful.ok && processes.handleOf(runId) === handle && store.byRunId(runId)?.restartTransaction === 'stopping') {
        // 优雅停止发不出去:当场落 live,重启意图随事务作废
        await unconfirmedLiveNow(runId, true)
      }
      // 停止段不阻塞调用方:旧实例退出后由 finishRun 把记录推进到准备段并排进 FIFO
      return {
        ok: true,
        runId,
        configId: accepted.configId,
        state: accepted.state,
        queued: accepted.queued,
        queuePosition: accepted.queuePosition,
        runSeq: accepted.runSeq,
        cleared: accepted.cleared,
        restartTransaction: accepted.restartTransaction,
      }
    },

    // 复制一条配置:新 configId 由适配器生成,新 label 按「原名 副本」系列取同文件内唯一
    async duplicateConfig({ workspace, configId, label, expectedRevision, group, ensureGroup = null }) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const result = await editor.duplicateConfiguration({ workspace, configId, label, expectedRevision, group, ensureGroup })
      if (result.ok === false) return withCode(result, ERR.CONFIG_CORRUPTED)
      return { ok: true, config: summaryDetailOf(result.config), revision: result.revision }
    },

    // 队列位置快照(供 UI)
    queueSnapshot() {
      return queue.snapshot()
    },

    // 准备阶段占位原因(供详情区第 7 项)
    preparingInfo(runId) {
      const info = preparing.get(runId) ?? null
      if (info === null) return null
      return { phase: info.phase, elapsedMs: monotonicNow() - info.startedAt, occupier: info.occupier }
    },

    // 名额此刻被哪个配置的哪一步占着(详情区第 7 项):可能属于另一个工作区,
    // 显示名按那条工作区的配置单独读一次,读不到退回 configId(r24 L467)
    async preparingSnapshot() {
      const runId = queue.activeRunId()
      if (runId === null) return { ok: true, preparing: null }
      const info = preparing.get(runId) ?? null
      if (info === null) return { ok: true, preparing: null }
      const record = store.byRunId(runId)
      if (record === null) return { ok: true, preparing: null }
      let label = null
      try {
        const config = await configOf(record.workspace, record.configId)
        label = config?.label ?? null
      } catch {
        label = null
      }
      return {
        ok: true,
        preparing: {
          runId,
          configId: record.configId,
          workspace: record.workspace,
          label: label ?? record.configLabel ?? record.configId,
          phase: info.phase,
          elapsedMs: Math.max(0, monotonicNow() - info.startedAt),
        },
      }
    },

    // 保存一条配置:写账本 + 更新 tasks.json 的任务块。校验顺序按第 12 节那条链路
    async saveConfig({ workspace, configuration, expectedRevision, defaultGroupForCreate = null }) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const idOf = configuration?.configId
      const current = await loadWorkspace(workspace)
      // 工作区目录不可访问时走工作区异常态,不把「读不到工作区」说成「配置损坏」
      if (current.ok === false && current.corrupted !== true) {
        return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: current.reason ?? 'directory-unreadable' }
      }
      const exists = current.ok === true && typeof idOf === 'string' && current.configs.some((item) => item.configId === idOf)
      const plainConfiguration = configuration !== null && typeof configuration === 'object' && Array.isArray(configuration) === false
      const defaulted = exists === false && plainConfiguration && configuration.group === undefined
        && typeof defaultGroupForCreate === 'string'
      const nextConfiguration = defaulted ? { ...configuration, group: defaultGroupForCreate } : configuration
      const result = await editor.saveConfiguration({
        workspace,
        configuration: nextConfiguration,
        mode: exists ? 'update' : 'create',
        expectedRevision,
        ensureGroup: defaulted ? defaultGroupForCreate : null,
      })
      if (result.ok === false) return withCode(result, ERR.CONFIG_CORRUPTED)
      return { ok: true, config: summaryDetailOf(result.config), revision: result.revision }
    },

    // 删除一条配置:写账本 + 从 tasks.json 删掉任务块;已确认终态的运行记录随配置清理,活动与未确认记录保留为孤儿。
    // 删除事务先把配置显示名冻结进现存记录,保留下的孤儿行与日志标题都靠它
    async deleteConfig({ workspace, configId, expectedRevision }) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const result = await editor.deleteConfiguration({ workspace, configId, expectedRevision })
      if (result.ok === false) return withCode(result, ERR.CONFIG_CORRUPTED)
      return clearFinishedTasksOfConfig(workspace, configId, result)
    },

    // 重建任务文件:任务文件缺失且用户确认之后,按账本重建全部 DSH 任务
    async rebuildTasksFile({ workspace, confirm }) {
      return editor.rebuildTasks({ workspace, confirm })
    },

    // 读日志:第 12 节三组参数(打开 / 向上翻页 / 向后跟随)的落地点。
    // 判定顺序固定:参数校验 → 运行记录损坏 → 记录不存在 → runSeq → cleared → 游标范围 → 可读性 → 读。
    // 数据来源一律是落盘文件;保留窗口只决定 lossy 与窗口起点。
    //
    // 参数的类型、下限与组合错误归第 0 步(toolface.validateArgs),这里复用它而不是另写一份:
    // Agent 面在 tool.mjs 已经过一遍,HTTP 面(面板读日志)直接调进来,必须自己再判一次。
    async readRunDisplay(runId) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const record = store.byRunId(runId)
      if (!record) return { ok: false, code: 'run/not-found' }
      const config = await configOf(record.workspace, record.configId)
      if (!config) return { ok: true, config: null }
      const { configId, label, group = null, order, hidden = false } = config
      return { ok: true, config: { configId, label, group, order, hidden } }
    },

    async readLog(args = {}) {
      const { runId, afterByte, beforeLine, runSeq } = args
      const invalid = validateArgs('log', args)
      if (invalid !== null) return { ok: false, code: invalid.code, parameter: invalid.parameter }
      const hasBefore = 'beforeLine' in args && args.beforeLine !== undefined
      const hasAfter = 'afterByte' in args && args.afterByte !== undefined
      // 1. 全局运行记录损坏排在记录不存在之前:记录本身查不了
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      // 2. 记录不存在:被清理返回 log/deleted,因取消或中断被删除返回 run/not-found
      const record = store.byRunId(runId)
      if (record === null) {
        return { ok: false, code: removedAsCleared(runId) ? 'log/deleted' : ERR.RUN_NOT_FOUND }
      }
      // 3. runSeq 校验:只对第 2、3 组。打开日志不带游标,单独的 runSeq 取值被忽略
      if ((hasBefore || hasAfter) && runSeq !== record.runSeq) {
        return { ok: false, code: 'log/invalid-cursor', runSeq: record.runSeq }
      }
      const limitLines = Math.min(
        args.limitLines ?? (hasBefore ? DEFAULT_PAGE_LINES : hasAfter ? DEFAULT_FOLLOW_LINES : DEFAULT_LIMIT_LINES),
        MAX_LIMIT_LINES,
      )
      // 4. cleared 为假:按空文件返回(这一组是写死的整体),可读性照判
      // 读取放在解析的回调里:整段读取与解析算出的边界共用同一个句柄,
      // 中间不会被换代或轮转插进来。回调返回后句柄由解析关闭
      let page = null
      const resolved = await logWindows.resolve(record, async ({ handle, resolved: info }) => {
        if (info.clean === false || info.cleared === false) return info
        // 解析期间换代:调用方的游标属于上一代,不能拿来读这一代
        if ((hasBefore || hasAfter) && runSeq !== info.runSeq) return info
        if (hasBefore && beforeLine > info.totalLines) return info
        if (hasAfter && afterByte > info.total) return info
        page = hasBefore
          ? await readBeforeLinePage(info.file, {
              beforeLine,
              limitLines,
              at: info.total,
              windowStart: info.windowStartByte,
              windowLine: info.windowStartLine,
              handle,
            })
          : hasAfter
            ? await readAfterByte(info.file, { afterByte, limitLines, at: info.total, windowStart: info.windowStartByte, handle })
            : await readTailPage(info.file, { limitLines, at: info.total, handle })
        return info
      })
      if (resolved.clean === false) {
        return { ok: false, code: 'log/unreadable', reason: resolved.detail ?? 'file-missing' }
      }
      // 解析期间换代(文件被外部替换、清空点):调用方的游标属于上一代,不能拿来读这一代。
      // 前置校验只能看到解析前的代次,换代恰好发生在解析里,所以这里必须再比一次
      if ((hasBefore || hasAfter) && runSeq !== resolved.runSeq) {
        return { ok: false, code: 'log/invalid-cursor', runSeq: resolved.runSeq }
      }
      const base = {
        ok: true,
        runId,
        runSeq: resolved.runSeq,
        cleared: resolved.cleared,
        totalLines: resolved.totalLines,
        totalBytes: resolved.total,
      }
      if (resolved.cleared === false) {
        // cleared 为假时内容按空文件返回,但这一代日志的可读性照判:
        // 文件缺失或读不动就如实报 log/unreadable,不冒充「成功但 0 行」
        if (resolved.readable !== undefined) return { ok: false, code: 'log/unreadable', reason: resolved.readable }
        return { ...base, lines: [], firstLine: 1, firstLineByte: 0, nextByte: 0, atEnd: true, lossy: false, truncated: [], windowStart: null }
      }
      // 5. 游标范围:按发起这一刻的文件算
      if (hasBefore && beforeLine > resolved.totalLines) return { ok: false, code: 'log/invalid-cursor', runSeq: resolved.runSeq }
      if (hasAfter && afterByte > resolved.total) return { ok: false, code: 'log/invalid-cursor', runSeq: resolved.runSeq }
      if (page === null) return { ok: false, code: 'log/unreadable', reason: 'file-missing' }
      if (page.ok === false) return { ok: false, code: 'log/unreadable', reason: page.detail ?? 'file-missing' }
      return {
        ...base,
        lines: page.lines,
        firstLine: page.firstLine,
        firstLineByte: page.firstLineByte,
        nextByte: page.nextByte,
        atEnd: page.atEnd,
        lossy: page.lossy,
        truncated: page.truncated ?? [],
        windowStart: page.windowStart ?? null,
      }
    },

    // ---- 帧通道(第 7 节):面板订阅一条记录的帧流 ----
    subscribeFrames({ req, res, url, fallbackClientId }) {
      return frameHub.subscribe({ req, res, url, fallbackClientId })
    },

    frameSubscribers() {
      return [...frameHub.connections].map((connection) => ({
        clientId: connection.clientId,
        runId: connection.runId,
        closed: connection.closed,
      }))
    },

    async closeFrames() {
      for (const connection of [...frameHub.connections]) frameHub.closeConnection(connection)
      clearInterval(frameHub.heartbeat)
    },

    // 卸载先落中断态并尽力强停。等待期间允许保存本地退出回执，终态只在回灌时判定。
    async shutdown() {
      shuttingDown = true
      onceTasks.clear()
      onceRunner.interruptAll()
      probeLifetime.abort()
      sleepDetector.stop()
      const running = store.all().filter((record) => record.state === 'running' || record.state === 'stopping' || isPreparing(record.state))
      const pending = []
      for (const record of running) {
        bumpGeneration(record.runId)
        if (record.state === 'running' || record.state === 'stopping') {
          const current = store.byRunId(record.runId)
          if (current !== null && (current.state === 'running' || current.state === 'stopping')) {
            store.update(record.runId, { state: 'stop-unconfirmed-live', interruptedFrom: current.state, restartTransaction: null, queued: false, queuePosition: null })
          }
        } else {
          pending.push(stopPreparation(record.runId))
          if (!store.byRunId(record.runId)) continue
          store.remove(record.runId, 'host-interrupted')
          gone(record.runId, 'interrupted')
        }
      }
      queue.clear()
      for (const runId of admittedDestinations.keys()) discardAdmission(runId)
      // 冻结中断态即开始落盘，不让慢进程拖住它。停机结果不能改判这批记录。
      await Promise.all([processes.stopAll(), ...pending, this.closeFrames(), store.persist()])
      await Promise.allSettled(pendingDrops)
    },

    // 配置编辑器(第 3 节):面板内部的调用。工作区由请求头解出,与 Agent 面同一套适配器
    async openEditor({ workspace }) {
      return editor.openEditor({ workspace })
    },
    async recheckEditor({ workspace, base }) {
      return editor.recheck({ workspace, base })
    },

    // ---- 深度搜索(第 7 节):面板前端与服务端之间的四个调用,不是 Agent 动作 ----
    startDeepSearch(args) {
      if (deepSearch === undefined) return errorResult(ERR.INTERNAL, { reason: 'deep-search-unavailable' })
      return deepSearch.start(args)
    },

    pageDeepSearch(args) {
      if (deepSearch === undefined) return errorResult(ERR.INTERNAL, { reason: 'deep-search-unavailable' })
      return deepSearch.page(args)
    },

    contextDeepSearch(args) {
      if (deepSearch === undefined) return errorResult(ERR.INTERNAL, { reason: 'deep-search-unavailable' })
      return deepSearch.context(args)
    },

    releaseDeepSearch(args) {
      if (deepSearch === undefined) return errorResult(ERR.INTERNAL, { reason: 'deep-search-unavailable' })
      return deepSearch.release(args)
    },

    // ---- Agent 工具面(第 12 节) ----
    // 工作区异常态的 reason 封闭四种(§12 L776),装配方没解出工作区时报没有工作区
    async runAction(action, args, context) {
      const workspaceReason = context?.workspaceReason
      const workspaceError = () => errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: workspaceReason ?? 'no-workspace' })
      const workspaceOf = () => {
        const workspace = context?.workspace
        return workspace === undefined || workspace === null || workspace === '' ? null : workspace
      }
      // Agent 注入工具只允许操作执行会话当前工作区;其他调用方(HTTP/旧工具测试)不传这个标记,保持原行为
      const workspaceScoped = context?.workspaceScoped === true
      const scopedRunIdError = (runId) => {
        if (!workspaceScoped) return null
        const workspace = workspaceOf()
        if (workspace === null) return workspaceError()
        const record = store.byRunId(runId)
        if (record !== null && record.workspace !== workspace) {
          return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'workspace-mismatch' })
        }
        return null
      }
      switch (action) {
        case 'help':
          return okResult(helpPayload())
        case 'list': {
          // 损坏期间磁盘可能已被用户修好:list 先做一次恢复校正,仍损坏才返回结构化错误
          // (需求 r24 L82:恢复可读之后的第一次调用做校正,返回形状不告诉调用方有没有校正)
          await this.recoverIfReadable()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const workspace = workspaceOf()
          if (workspaceScoped && workspace === null) return workspaceError()
          const listed = await this.listReport(workspaceScoped ? workspace : null)
          if (!hasAgentReadArg(args)) return okResult({ runs: listed })
          let runs = listed
          if (typeof args.state === 'string') runs = runs.filter((record) => record.state === args.state)
          if (typeof args.configId === 'string') runs = runs.filter((record) => record.configId === args.configId)
          if (typeof args.lang === 'string') {
            if (workspace === null) return workspaceError()
            const loaded = await loadWorkspace(workspace)
            if (loaded.ok === false) {
              return errorResult(loaded.code ?? ERR.WORKSPACE_UNAVAILABLE, {
                ...(loaded.reason !== undefined && loaded.reason !== null ? { reason: loaded.reason } : {}),
                ...(loaded.corrupted === true ? { corrupted: true } : {}),
              })
            }
            const matching = new Set((loaded.configs ?? []).filter((config) => languageOfConfig(config) === args.lang).map((config) => config.configId))
            runs = runs.filter((record) => matching.has(record.configId))
          }
          const page = agentPage(runs, args.limit, args.offset)
          return okResult({ runs: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset })
        }
        case 'scan': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          if (args.part === 'suggestions') {
            const scanned = await editor.scanProjects({ workspace, options: {} })
            if (scanned.ok === false) {
              return errorResult(scanned.code ?? ERR.INTERNAL, {
                ...(scanned.reason !== undefined && scanned.reason !== null ? { reason: scanned.reason } : {}),
              })
            }
            const suggestions = Array.isArray(scanned.suggestions) ? scanned.suggestions : []
            const filtered = typeof args.lang === 'string'
              ? suggestions.filter((suggestion) => typeof suggestion?.kind === 'string' && suggestion.kind.toLowerCase() === args.lang)
              : suggestions
            const page = agentPage(filtered, args.limit, args.offset)
            return okResult({
              part: 'suggestions',
              items: page.items,
              total: page.total,
              offset: page.offset,
              limit: page.limit,
              truncated: page.truncated,
              nextOffset: page.nextOffset,
              scanTruncated: scanned.truncated === true,
              diagnostics: scanned.diagnostics ?? null,
              limits: scanned.limits ?? null,
            })
          }
          // Agent 面的读取不进锁:由宿主注入的 scanWorkspace 做「两组读取 + 双指纹」(
          // 第 8 节 L698),一次拿齐配置、分组、未归属任务、迁移状态与损坏原因。
          // 装配方没接这个来源时,退回锁内读取,形状与 Agent 面一致
          const scanned = await scanWorkspace(workspace)
          const snapshot = scanned?.ok === true
            ? { ...scanned, ...onceTasks.overlay(workspace, scanned.configs ?? [], scanned.groups ?? []) }
            : scanned
          const runs = store.byWorkspace(workspace).map((record) => {
            // scan.runs 与 list 的单条记录同构,但不含 interruptedFrom(它只在 list 里给),
            // 也不带只属于 list 的派生字段 logPath(r24 L760、L900)
            const full = recordForSummary(record, { logPath: logPathForRecord(record) })
            const { logPath, interruptedFrom, ...rest } = full
            void logPath
            void interruptedFrom
            return rest
          })
          // 内部写入进行中被判定为「正在写入」:整条 scan 按 internal 报,不给出半截结果
          if (snapshot.ok === false && snapshot.code === 'internal') {
            return errorResult(ERR.INTERNAL, { reason: snapshot.reason ?? 'workspace-busy' })
          }
          // corruptedReasons 按第 3 节的固定顺序列出此刻成立的全部原因。
          // 只有一路读不出来(另一路解析得出)时,快照里缺的是那一路的东西:如实补上
          const corruptedReasons = snapshot.ok === false ? allCorruptedReasons(snapshot) : []
          const hasMigrationReason =
            corruptedReasons.includes('migration-failed') || corruptedReasons.includes('migration-collision')
          if (snapshot.ok === false) {
            const full = {
              corrupted: true,
              reason: corruptedReasons[0] ?? snapshot.reason ?? null,
              corruptedReasons,
              revision: null,
              legacy: legacyStateOf({ migrated: snapshot.migrated === true, legacyExists: snapshot.legacyExists === true }),
              // 任务文件解析得出时照常给未归属任务,解析不了时给空数组
              unownedTasks: snapshot.tasksOk === true ? [...(snapshot.tasksLabels ?? [])] : [],
              groups: [],
              configs: [],
              runs,
              // 旧文件路径只在迁移失败/撞名时出现,不要求 reason 本身是它们
              ...(hasMigrationReason ? { legacyPath: legacyPathOf(workspace) } : {}),
              // 设置损坏与文件级损坏可以同时成立:它是附加信息,不替换 reason
              ...(snapshot.settingsCorrupted === true ? { settingsCorrupted: true } : {}),
            }
            return args.part === undefined
              ? okResult(full)
              : scanPartResultOf({ full, snapshot, args })
          }
          // 未归属任务:任务文件里认领不到的一律算(含用户任务),按任务计数不去重、保持书写顺序
          const unowned = snapshot.unownedTasks ?? []
          const full = {
            corrupted: false,
            reason: null,
            corruptedReasons: [],
            revision: snapshot.revision,
            legacy: legacyStateOf({ migrated: snapshot.migrated === true, legacyExists: snapshot.legacyExists }),
            unownedTasks: unowned,
            groups: snapshot.groups ?? [],
            configs: (snapshot.configs ?? []).map((config) => {
              // configs 每条只有这五个键(r24 L860):其余字段由调用方按 configId 去别处取
              const blocked = blockingRecordOf(workspace, config.configId)
              const available = config.runnable === true && snapshot.settingsCorrupted !== true && blocked === null
              const reason = available
                ? null
                : (blocked === null
                  ? (config.reason ?? (snapshot.settingsCorrupted === true ? 'settings-corrupted' : null))
                  : 'run-active')
              return {
                configId: config.configId,
                targetId: config.targetId ?? null,
                hidden: config.hidden === true,
                runnable: available,
                reason: reason ?? null,
                // run-active 时附上挡住 start 的那条记录:面板据此指到具体一次运行
                ...(reason === 'run-active' ? { runId: blocked.runId, state: blocked.state } : {}),
              }
            }),
            runs,
            ...(snapshot.settingsCorrupted === true ? { settingsCorrupted: true } : {}),
          }
          return args.part === undefined
            ? okResult(full)
            : scanPartResultOf({ full, snapshot, args })
        }
        case 'start': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          const result = await this.start({ configId: args.configId, workspace, onAccepted: context.onAccepted })
          if (result.ok === false) {
            if (result.reason === 'subprocess-unavailable') return result
            return errorResult(result.code, {
              ...deleteUndefined({ reason: result.reason, runId: result.runId, state: result.state, store: result.store }),
            })
          }
          return okResult({
            runId: result.runId,
            configId: result.configId,
            state: result.state,
            queued: result.queued,
            queuePosition: result.queuePosition,
            runSeq: result.runSeq,
            cleared: result.cleared,
          })
        }
        case 'exec': {
          const workspace = workspaceOf()
          if (workspace === null) return workspaceError()
          if (shuttingDown) return errorResult(ERR.INTERNAL, { reason: 'shutting-down' })
          if (!canSpawn()) return subprocessUnavailable()
          const task = rememberOnceTask({ workspace, configuration: args.configuration })
          let result
          try {
            result = await onceRunner.run({ workspace, configuration: args.configuration, onStarted: context.onAccepted })
          } catch (error) {
            if (task !== null) onceTasks.remove(workspace, task.configId)
            throw error
          }
          if (result.ok !== true && task !== null) onceTasks.remove(workspace, task.configId)
          return result
        }
        case 'stop': {
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const scopedError = scopedRunIdError(args.runId)
          if (scopedError !== null) return scopedError
          const result = await this.stop({ runId: args.runId, force: args.force === true })
          if (result.ok === false) return errorResult(result.code)
          const record = store.byRunId(args.runId)
          return okResult({
            runId: args.runId,
            state: result.state ?? record?.state ?? null,
            outcome: result.outcome,
            reason: result.reason ?? null,
            ...(result.detail === undefined ? {} : { detail: result.detail }),
          })
        }
        case 'restart': {
          // 第 0 步之后先看运行记录损坏,再看工作区有没有效,最后才轮到这个 runId 在不在
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const workspace = workspaceOf()
          if (workspace === null) return workspaceError()
          const result = await this.restart(args.runId, { workspace, onAccepted: context.onAccepted })
          if (result.ok === false) {
            if (result.reason === 'subprocess-unavailable') return result
            return errorResult(result.code, { state: result.state, reason: result.reason })
          }
          const record = store.byRunId(args.runId)
          return okResult({
            runId: args.runId,
            configId: record?.configId ?? null,
            state: record?.state ?? null,
            queued: record?.queued ?? false,
            queuePosition: record?.queuePosition ?? null,
            runSeq: record?.runSeq ?? 1,
            cleared: record?.cleared ?? false,
            restartTransaction: record?.restartTransaction ?? null,
          })
        }
        case 'log': {
          if (workspaceScoped) {
            if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
            const scopedError = scopedRunIdError(args.runId)
            if (scopedError !== null) return scopedError
          }
          return this.readLog({
            runId: args.runId,
            afterByte: args.afterByte,
            beforeLine: args.beforeLine,
            runSeq: args.runSeq,
            limitLines: args.limitLines,
          })
        }
        case 'run.clear': {
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const scopedError = scopedRunIdError(args.runId)
          if (scopedError !== null) return scopedError
          if (args.confirm !== true) {
            return errorResult(ERR.RUN_CLEAR_REJECTED, { reason: 'confirm-required' })
          }
          const result = await this.clear(args.runId)
          if (result.ok === false) {
            return errorResult(result.code, { reason: result.reason, state: result.state })
          }
          return okResult({ runId: args.runId })
        }
        case 'run.abandon': {
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const scopedError = scopedRunIdError(args.runId)
          if (scopedError !== null) return scopedError
          if (args.confirm !== true) {
            return errorResult(ERR.RUN_ABANDON_REJECTED, { reason: 'confirm-required' })
          }
          const result = await this.abandon(args.runId)
          if (result.ok === false) return errorResult(result.code, { reason: result.reason, state: result.state })
          return okResult({ runId: result.runId, state: result.state, failureMark: result.failureMark })
        }
        case 'config.save': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          const result = await this.saveConfig({
            workspace,
            configuration: args.configuration,
            expectedRevision: args.expectedRevision,
            defaultGroupForCreate: AI_GROUP,
          })
          if (result.ok === false) {
            const extra = {
              reason: result.reason,
              revision: result.revision,
              parameter: result.parameter,
              detail: result.detail,
              field: result.field,
              store: result.store,
              label: result.label,
            }
            deleteUndefined(extra)
            return errorResult(result.code, extra)
          }
          return okResult({ config: result.config, revision: result.revision })
        }
        case 'config.delete': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          const result = await this.deleteConfig({
            workspace,
            configId: args.configId,
            expectedRevision: args.expectedRevision,
          })
          if (result.ok === false) {
            return errorResult(result.code, deleteUndefined({ revision: result.revision, reason: result.reason, store: result.store }))
          }
          return okResult(deleteUndefined({ configId: result.configId, revision: result.revision, cleanupFailures: result.cleanupFailures }))
        }
        case 'config.duplicate': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          const result = await this.duplicateConfig({
            workspace,
            configId: args.configId,
            label: args.label,
            expectedRevision: args.expectedRevision,
            group: AI_GROUP,
            ensureGroup: AI_GROUP,
          })
          if (result.ok === false) {
            const extra = {
              reason: result.reason,
              revision: result.revision,
              parameter: result.parameter,
              store: result.store,
              label: result.label,
            }
            deleteUndefined(extra)
            return errorResult(result.code, extra)
          }
          return okResult({ config: result.config, revision: result.revision })
        }
        case 'settings.get': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const settings = {
            [LOG_MEMORY_KEY]: loaded.settings[LOG_MEMORY_KEY],
            min: LOG_MEMORY_MIN_MIB,
            max: LOG_MEMORY_MAX_MIB,
            default: LOG_MEMORY_DEFAULT_MIB,
          }
          if (args?.recover !== true) return okResult({ settings })
          // 修复后从同一份快照重建设置页，沿用各目录的对外字段，不透传磁盘对象。
          return okResult({
            settings,
            hostPlatform: process.platform,
            targets: environmentTargetsOf(loaded.settings),
            items: sdkItemsOf(loaded.settings),
            sdkProfiles: sdkCatalog(loaded.settings.sdkProfiles),
            servers: await settingsStore.dockerServersOf(loaded.settings),
          })
        }
        case 'settings.save': {
          const value = args?.[LOG_MEMORY_KEY]
          if (value !== undefined && isValidLogMemory(value) === false) {
            return errorResult(ERR.SETTINGS_INVALID, {
              field: LOG_MEMORY_KEY,
              reason: 'out-of-range',
              min: LOG_MEMORY_MIN_MIB,
              max: LOG_MEMORY_MAX_MIB,
            })
          }
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const next = value !== undefined ? value : loaded.settings[LOG_MEMORY_KEY]
          const saved = await settingsStore.setLogMemory(next)
          if (saved.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: saved.reason, path: settingsPathOf(dataDir) })
          // 保存响应回到调用方之前就刷新装配方缓存的上限:紧接着的读取用新容量
          if (typeof onSettingsSaved === 'function') await onSettingsSaved(next)
          return okResult({ settings: { [LOG_MEMORY_KEY]: next, min: LOG_MEMORY_MIN_MIB, max: LOG_MEMORY_MAX_MIB, default: LOG_MEMORY_DEFAULT_MIB } })
        }
        case 'sdks': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const allItems = sdkItemsOf(loaded.settings)
          if (!hasAgentReadArg(args)) return okResult({ items: allItems })
          let items = allItems
          if (typeof args.type === 'string') items = items.filter((item) => item.type === args.type)
          if (typeof args.source === 'string') items = items.filter((item) => item.source === args.source)
          if (typeof args.available === 'boolean') items = items.filter((item) => item.available === args.available)
          const page = agentPage(items, args.limit, args.offset)
          return okResult({ items: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset })
        }
        case 'environments': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })

          const remoteTargets = args.localOnly ? [] : environmentTargetsOf(loaded.settings).filter(item => ['docker-remote', 'ssh'].includes(item.type))
          const probeRemote = async () => Promise.all(
            remoteTargets.map(async (target) => {
              const bound = resolveConfigTarget(loaded.settings, target)
              const probe = bound.ok ? await probeDockerServer(bound.target.server ?? target, settingsStore.passwordOf, { direct: target.type === 'ssh' }) : { ok: false }
              const reason = probe.ok ? null : probe.reason === 'docker-missing' ? 'docker-missing'
                : ['ssh-auth-failed', 'credentials-unavailable', 'identity-file-unreadable', 'certificate-file-unreadable', 'ssh-agent-unavailable'].includes(probe.reason)
                  ? 'ssh-auth-failed' : 'ssh-unreachable'
              return { targetId: target.targetId, targetLabel: target.name, available: probe.ok, reason }
            }),
          )
          if (args.section === undefined) {
            const local = await localEnvironments({ run })
            const remote = await probeRemote()
            return okResult({ ...local, remote })
          }

          const section = args.section
          if (section === 'summary') {
            const local = await localEnvironments({ run })
            return okResult({
              section: 'summary',
              summary: {
                wsl: { available: local.wsl?.available === true, distroCount: Array.isArray(local.wsl?.distros) ? local.wsl.distros.length : 0 },
                docker: { available: local.docker?.available === true },
                remote: { configured: remoteTargets.length },
              },
            })
          }
          if (section === 'wsl' || section === 'docker') {
            const local = await localEnvironments({ run })
            return okResult({ section, [section]: local[section] })
          }
          if (section === 'remote') {
            const remote = await probeRemote()
            const page = agentPage(remote, args.limit, args.offset)
            return okResult({ section: 'remote', items: page.items, total: page.total, offset: page.offset, limit: page.limit, truncated: page.truncated, nextOffset: page.nextOffset })
          }
          return errorResult(ERR.CONFIG_INVALID, { parameter: 'section', reason: 'unsupported-section' })
        }
        case 'target.list': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          return okResult({ targets: environmentTargetsOf(loaded.settings) })
        }
        case 'target.save': {
          if (!supportsWslHost() && (['wsl-bare', 'wslc'].includes(args.target?.type) || args.target?.serverId === 'wslc')) {
            return errorResult(ERR.CONFIG_INVALID, { parameter: 'type', reason: 'platform-unsupported' })
          }
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const written = await settingsStore.upsertTargets([args.target])
          if (!written.ok && written.field && written.field !== 'settings') {
            return errorResult(ERR.CONFIG_INVALID, { parameter: written.field, field: written.field, reason: written.reason })
          }
          if (written.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: written.reason, path: settingsPathOf(dataDir) })
          return okResult({ targetIds: written.targetIds, targets: written.targets })
        }
        case 'target.delete': {
          const written = await settingsStore.removeTarget(args.targetId)
          if (written.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: written.reason, path: settingsPathOf(dataDir) })
          return okResult({ targetId: args.targetId })
        }
        case 'sdk.save': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const candidate = normalizeSdk(args.sdk)
          if (candidate === null) return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-id-invalid' })
          if (candidate.binDir.trim() === '') return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-bin-missing' })
          const target = candidate.targetId ? environmentTargetsOf(loaded.settings).find(item => item.targetId === candidate.targetId) : { type: 'local' }
          if (!target) return errorResult(ERR.CONFIG_INVALID, { reason: 'target-not-found', parameter: 'targetId' })
          if (!supportsWslHost() && ['wsl-bare', 'wslc'].includes(target.type)) {
            return errorResult(ERR.CONFIG_INVALID, { reason: 'platform-unsupported', parameter: 'targetId' })
          }
          if (target.type === 'local') candidate.binDir = resolve(candidate.binDir)
          else if (!validEnvironmentBin(candidate.binDir)) return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-bin-invalid', parameter: 'binDir' })
          const siblings = (loaded.settings.sdks ?? [])
            .filter((item) => candidate.isDefault && item.type === candidate.type && (item.targetId ?? null) === candidate.targetId && item.sdkId !== candidate.sdkId)
            .map((item) => ({ ...item, isDefault: false }))
          const written = await settingsStore.upsertSdks([...siblings, candidate])
          if (written.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: written.reason, path: settingsPathOf(dataDir) })
          return okResult({ sdkId: candidate.sdkId })
        }
        case 'sdk.delete': {
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const exists = (loaded.settings.sdks ?? []).some((item) => item.sdkId === args.sdkId)
          if (exists === false) return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-not-found' })
          // 删除前二次确认:列出此刻绑定它的全部目标名,用户确认后照常删除、不自动改绑
          const references = (loaded.settings.targets ?? [])
            .filter((item) => item.type === 'local' && item.sdkId === args.sdkId)
            .map((item) => ({ targetId: item.targetId, name: item.name }))
          if (args.force !== true && references.length > 0) {
            return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-in-use', references, detail: `该 SDK 条目被 ${references.length} 个目标引用，确认删除后这些目标立即变为不可运行；请传 force:true 以确认` })
          }
          const written = await settingsStore.removeSdk(args.sdkId)
          if (written.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: written.reason, path: settingsPathOf(dataDir) })
          return okResult({ sdkId: args.sdkId, references })
        }
        default:
          return errorResult(ERR.INTERNAL, { reason: `不认识的动作名: ${action}` })
      }
    },
  }

  // ---- 内部流程:停止路径的收尾 ----

  // 优雅信号发不出去:当场落 live,不进 stopping、不等任何上界。这是「发不到持有机」那一格
  async function unconfirmedLiveNow(runId, wasRestart, message = '停止信号发送失败,无法确认退出') {
    discardAdmission(runId)
    store.update(runId, { state: 'stop-unconfirmed-live', queued: false, queuePosition: null, restartTransaction: null, stopDeadline: null, failureMark: null, failureStage: null, failureDetail: null, exitCode: null })
    if (!store.byRunId(runId)?.history?.endsWith(message)) noteHistory(runId, message)
    await commit(runId)
    return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: wasRestart ? RESTART_CANCELLED : null }
  }

  // 阻塞结果加上「这次调用取消了重启」的理由
  function finalizeStopVerdict(runId, verdict, restartStopped) {
    const record = store.byRunId(runId)
    const state = record?.state ?? null
    if (verdict.outcome === STOP_OUTCOME.STOPPED && restartStopped) {
      if (state === 'stopped') noteHistory(runId, RESTART_CANCELLED_STOPPED_NOTE)
      return { ...verdict, reason: RESTART_CANCELLED, state }
    }
    if ((verdict.outcome === STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP || verdict.outcome === STOP_OUTCOME.STOP_UNCONFIRMED_LIVE) && restartStopped) {
      return { ...verdict, reason: RESTART_CANCELLED, state }
    }
    return { ...verdict, state }
  }

  // 「强制停止(重试)」:live 记录的同一个动作。目标可达就再发一次强制停止并重新探测。
  // 结果回来时记录已经不在发起时的状态了:静默丢弃
  async function retryLive(runId, generation) {
    const record = store.byRunId(runId)
    if (record === null || record.state !== 'stop-unconfirmed-live') return
    const binding = instances.get(runId)
    let forced = await processes.forceStop(runId)
    if (generationOf(runId) !== generation) return
    // 客户端退出后没有本地句柄，仍需凭启动时的身份向原实例重发停止。
    if (forced.reason === 'not-running' && binding && instances.get(runId) === binding) {
      try { await makeStopCarrier(binding.target, binding.instance)?.(true) }
      catch { forced = { ok: false, reason: 'signal-failed' } }
      if (generationOf(runId) !== generation || instances.get(runId) !== binding) return
    }
    if (forced.ok === false && forced.reason === 'signal-failed') {
      noteHistory(runId, '目标不可达,未能确认')
      await store.persist()
      return
    }
    const probe = beginProbe(record)
    const result = await probeOne(record, PROBE_BATCH_BOUND_MS)
    if (!probe.current()) return
    applyProbe(runId, result)
    await store.persist()
  }

  // 「重试清理」:cleanup 记录的推进路径。成功按归属表落终态,失败保持 cleanup 并更新原因
  async function retryCleanup(runId) {
    const record = store.byRunId(runId)
    if (record === null || record.state !== 'stop-unconfirmed-cleanup') return
    const binding = instances.get(runId)
    if (!binding) {
      noteHistory(runId, '目标已不可用,未能清理')
      await store.persist()
      return
    }
    const probe = beginProbe(record)
    const carrier = await processes.carrierState(binding)
    if (!probe.current() || store.byRunId(runId)?.state !== 'stop-unconfirmed-cleanup') return
    if (carrier !== 'clean') {
      noteHistory(runId, carrier === 'dirty' ? '承载仍未清理,未能确认' : CONNECTION_UNCONFIRMED)
      await store.persist()
      return
    }
    applyProbe(runId, { result: 'exited-carrier-clean', code: binding.exitCode })
    await store.persist()
  }

  // 准备中取消:先终止当前步骤、等它的结果,再删记录、发终结帧。
  // 终止不了才在终结帧里注明「拉起阶段被取消，进程可能仍在运行」并附实例标识
  async function interruptPreparing(runId) {
    const record = store.byRunId(runId)
    const wasRestart = record?.restartTransaction === 'preparing'
    bumpGeneration(runId)
    preparing.delete(runId)
    queue.cancel(runId)
    // 正在拉起的主命令与正在跑的构建都尽力终止,上界很短
    const handle = processes.handleOf(runId)
    let terminated = await stopPreparation(runId)
    if (handle !== null) {
      const forced = await raceMonotonic(CANCEL_KILL_BOUND_MS, processes.forceStop(runId))
      terminated = forced.settled && forced.value?.ok === true
    }
    await processes.releaseWriter(runId)
    const instance = instanceOf(runId)
    instances.delete(runId)
    store.remove(runId, 'cancelled')
    refreshPositions()
    await store.persist()
    // 终止成功:不写提示、不带实例标识;终止不了:注明并附实例标识
    if (terminated === false) {
      gone(runId, 'cancelled', { notice: '拉起阶段被取消，进程可能仍在运行', instanceKey: instance })
    } else {
      gone(runId, 'cancelled')
    }
    return { wasRestart }
  }

  async function stopPreparation(runId) {
    const step = prepareChildren.get(runId)
    if (!step) return true
    try {
      step.child.terminate()
      const stopped = await raceMonotonic(CANCEL_KILL_BOUND_MS, step.completed)
      return stopped.settled && stopped.value === true
    } catch {
      return false
    } finally {
      step.detach()
      prepareChildren.delete(runId)
      await processes.closePrepareWriter(runId)
    }
  }

  return service
}
