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
import { createProcessManager, settleStopDecisions, timingsFor } from './process.mjs'
import { createOnceRunner } from './once.mjs'
import { createOnceFiles } from './once-files.mjs'
import { rangeCleared } from './process-output.mjs'
import { createRunStore, newRunId } from './run-store.mjs'
import { createPreviousRuns } from './previous-run.mjs'
import { runsPathOf } from './runs-store.mjs'
import { createSleepDetector, monotonicNow, raceMonotonic, wallNow } from './clock.mjs'
// 墙钟取时统一别名(测试注入 Date.now 时与这里一致)
const nowWall = wallNow
import { setTimeout as delay } from 'node:timers/promises'
import { isActiveOrUnconfirmed, isConfirmedTerminal, isPreparing, isUnconfirmed, promotedTerminalOf, terminalStateOf } from './state.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_FOLLOW_LINES, DEFAULT_LIMIT_LINES, DEFAULT_PAGE_LINES, MAX_LIMIT_LINES, readAfterByte, readBeforeLinePage, readTailPage } from './log-reader.mjs'
import { validateConfigId, validateGroupName } from './ledger.mjs'
import { resolveProfileRun, sdkCatalog, sdkProfileOf, validateSdkValues } from '../model/sdk-profile.js'
import { configSearchTextOf, createListSearch } from '../model/list-search.js'
import { normalizeName, textsEqual } from '../editor-util.js'
import { normalizeDockerServer, dockerServerInvalidField, serverIdOf } from './docker-servers.mjs'
import { probeDockerServer, spawnSshCommand, sshControl } from './ssh.mjs'
import { sshHostProbe } from './ssh-host.mjs'
import { localEnvironments, probeLocalEngine, probeRemotePage } from './local-environments.mjs'
import { localEngineEnv } from './local-engine.mjs'
import { executionPaths, projectRootOf } from './remote-project.mjs'
import { createProjectMappings } from './project-mapping.mjs'
import { createProjectPlans, goBuildSpec, projectLaunch, unavailablePlan, wslWorkspace } from './project-plan.mjs'
import { projectSnapshot } from './project-snapshot.mjs'
import { buildGoArtifact, deliverProject, linuxArchitecture } from './project-delivery.mjs'
import { planHooks } from '../model/run-hooks.js'
import { mergeEnv, posixQuote, requiresWindows, validEnvironmentBin, wslEnvironmentValid } from './targets.mjs'
import { probeSdk, sdkProgramOf } from './sdk-runtime.mjs'
import { detectLocalSdks as scanLocalSdks } from './sdk-detect.mjs'
import { sdkInvocation, windowsProjectTool } from './sdk-launcher.mjs'
import { normalizeConfig } from './ledger.mjs'
import { renameTaskLabels } from './config-projection.mjs'
import { flatConfigOf, taskLabelOf } from './config-task.mjs'
import { snapshotOf } from './workspace.mjs'
import { applyOrderBatch, buildUnits, unitsAreSpaced } from './order.mjs'
import { applyTerminal, LIST_OMIT_FIELDS, recordForSummary, recordSummary } from './record.mjs'
import { okResult, errorResult, validateLogArgs } from './toolface.mjs'
import { createConfigEditor } from './config-editor.mjs'
import { AI_GROUP, createOnceTaskStore } from './agent-tasks.mjs'
import { createReadiness } from './readiness.mjs'
import { expandVars, expandVarsDeep } from './vars.mjs'
import { checkLogTarget, createLogWriter } from './log-writer.mjs'
import { carrierInspectArgv, containerInspectState, containerNameOf, composeCommand, buildInvocation, CONTAINER_LOG_HOST_DIR, isContainerTargetType, newCarrierBinding, resolveConfigTarget, stopCarrierArgv, supportsWslHost } from './targets.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, ImagePreparationError, KILL_TREE_TIMEOUT_MS, prepareImage, runPrepare } from './prepare.mjs'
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
import { createAgentLogSearch } from './agent-log-search.mjs'
import { WINDOW_BYTES } from './frame-buffer.mjs'
import { EventEmitter } from 'node:events'
import { mkdir, rm, stat } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const CONNECTION_UNCONFIRMED = '无法连接目标，未能确认'

// 说明只取步骤类型、配置名与镜像，不把展开后的命令、参数、环境或连接凭据拼入日志。
const stepKinds = { build: '编译', script: '脚本', reference: '运行配置' }
const logLabel = value => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
function environmentHeading(target) {
  if (target.type === 'docker-wsl') return `准备 WSL Docker（${logLabel(target.distro)}）中：${logLabel(target.image)}`
  if (isContainerTargetType(target.type)) {
    const name = target.type === 'wslc' ? 'WSLC' : target.type === 'docker-remote' ? '远程 Docker' : 'Docker'
    return `准备 ${name} 中：${logLabel(target.image)}`
  }
  if (target.type === 'ssh') return '准备 SSH 环境中…'
  if (target.type === 'wsl-bare') return `准备 WSL 中：${logLabel(target.distro)}`
  return null
}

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

function taskDiagnostic(result) {
  return result.reason === 'syntax-error' && result.detail?.startsWith?.('tasks.json：') ? { detail: result.detail } : {}
}

function rollbackDetails(result) {
  if (!result.inconsistent) return {}
  return {
    inconsistent: true,
    ...(result.restoreFailed && { restoreFailed: true }),
    ...(result.keptExternal && { keptExternal: true }),
    hint: '任务与配置可能不一致，请核对工作区两份文件并重新读取后再操作。',
  }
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

// 放弃确认写进历史提示的那一段
export const ABANDON_NOTE = '已放弃退出确认,进程可能仍存活,DSH 不再管理它'
const ABANDON_DETAIL = '用户放弃确认，退出未被确认'
const wasAbandoned = record => record?.state === 'failed-exit' && record.failureDetail === ABANDON_DETAIL

// 工作区标识段取哈希前多少位十六进制:r24 L665 固定 32(128 位),与全局运行记录归属同源
const WORKSPACE_DIR_HEX = 32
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
 * Windows 宿主使用插件数据目录里的容器日志子目录，容器内路径仍固定为 /var/log/dsh-run。
 * 工作区是绝对路径,不能直接当目录名。
 */
const containerLogsOf = dataDir => process.platform === 'win32' ? resolve(dataDir, 'container-logs') : CONTAINER_LOG_HOST_DIR
export function logPathIn(dataDir, workspace, configId, { container = false, hostDir } = {}) {
  const root = container === true ? (hostDir ?? containerLogsOf(dataDir)) : join(dataDir, 'logs')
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

// 先按每个配置自己的授权生成启动命令，再在原引用位置展开，不二次入队。
function assembleLaunch(nodes, launches) {
  const steps = []
  function append(index) {
    const node = nodes[index]
    const launch = launches[index]
    const { config, target, sdk, root, projectId, hostWorkspace, mountRoot, checkMount, initRequest } = launch
    const binding = { ownerId: config.configId, root, projectId, hostWorkspace, mountRoot, checkMount }
    const initial = launch.steps[0]
    if (initial?.initializing) steps.push({ ...initial, ...binding, initRequest })
    const retained = new Set(launch.steps)
    for (const { child, step } of node.order) {
      if (child !== undefined) append(child)
      else if (retained.has(step)) steps.push({ ...step, ...binding })
    }
    if (index !== 0) steps.push({
      ...binding, kind: 'reference', label: config.label ?? config.configId, target, sdk,
      command: config.command, args: config.args ?? [], sdkCommand: !!(launch.structured || config.sdkProfileId),
      cwd: config.options?.cwd, rootCwd: config.options?.cwd, env: config.options?.env ?? {},
    })
  }
  append(0)
  return { ...launches[0], steps }
}

function agentConfig(config) {
  const { cwd, env } = config.options ?? {}
  return { ...config, options: { cwd: cwd ?? null, envKeys: Object.keys(env ?? {}).sort() } }
}

function admissionError({ reason, runId, state, store, parameter, field, detail, chain }) {
  // 只透出本地校验定位，不回显命令、SSH 诊断或编译器输出。
  const safe = reason === 'project-unavailable' && !detail?.startsWith('Go 本机构建失败：')
    || reason?.startsWith('reference-') || reason === 'invalid-local-directory'
  return deleteUndefined({ reason, runId, state, store, field, parameter: parameter ?? field, chain, detail: safe ? detail : undefined })
}

function configPageHint(full, args, page) {
  if (full.corrupted || full.settingsCorrupted) return '先修复读取错误，不要把损坏当成缺少配置。'
  if (page.nextOffset !== null) return `保留筛选条件，用 offset=${page.nextOffset} 续查；不要因本页未命中而新建。`
  if (args.q || args.group || args.lang) return '无合适匹配时去掉筛选，从 part=configs 首页复查，再决定是否新建。'
  return '核对命令、参数、cwd、目标和准备步骤。匹配则按 nextAction 复用；不可用先查 reason，确无匹配才新建。'
}

function recoveryReport(record, observationLost) {
  const { runId, configId, state, startedAt, runSeq, cleared, interruptedFrom, exitCode } = recordSummary(record, { logPath: null })
  const abandoned = wasAbandoned(record)
  const outcome = abandoned || isUnconfirmed(state) ? 'unconfirmed'
    : isConfirmedTerminal(state) ? 'settled' : observationLost ? 'unconfirmed' : 'tracked'
  const hint = abandoned ? '已放弃管理，旧进程仍可能存活。请在原目标核实，不要重复启动。'
    : '仍未确认，请在原目标核实进程和承载状态，不要重复启动或自动放弃确认。'
  return okResult({ runId, configId, state, outcome, startedAt, runSeq, cleared, interruptedFrom, exitCode,
    ephemeral: record.ephemeral === true,
    ...(outcome === 'unconfirmed' ? { hint } : {}),
  })
}

function scanPartResultOf({ full, snapshot, args, current }) {
  if (args.part === 'summary') {
    return okResult({
      part: 'summary',
      corrupted: full.corrupted,
      ...taskDiagnostic(full),
      reason: full.reason,
      corruptedReasons: full.corruptedReasons,
      revision: full.revision,
      counts: {
        configs: full.configs.length,
        groups: full.groups.length,
        unownedTasks: full.unownedTasks.length,
        runs: full.runs.length,
      },
      ...(full.settingsCorrupted === true ? { settingsCorrupted: true } : {}),
    })
  }
  const corruptedPartInfo = full.corrupted
    ? { corrupted: true, reason: full.reason, corruptedReasons: full.corruptedReasons, ...taskDiagnostic(full) }
    : { corrupted: false }
  if (args.part === 'configs') {
    const availability = new Map(full.configs.map((row) => [row.configId, row]))
    const search = createListSearch(args.q)
    const rows = snapshot.ok === false
      ? []
      : (snapshot.configs ?? []).map((config) => {
          const base = availability.get(config.configId) ?? {}
          const run = config.onceRun ?? current.get(config.configId)
          const abandoned = run?.abandoned === true
          const unconfirmed = isUnconfirmed(run?.state)
          const runnable = base.runnable === true && !abandoned && !unconfirmed
          // 配置页只带挡住启动或在跟进的记录编号;已确认结束的记录由 list 查询
          const followRun = run !== undefined && (config.ephemeral === true || isActiveOrUnconfirmed(run.state))
          const nextAction = unconfirmed ? 'run.recover'
            : followRun ? 'log' : runnable ? 'start' : null
          return {
            configId: config.configId,
            label: config.label ?? null,
            group: config.group ?? null,
            lang: languageOfConfig(config),
            command: config.command ?? null,
            ...(config.templateOverride && { templateOverride: true }),
            args: Array.isArray(config.args) ? [...config.args] : [],
            cwd: config.options?.cwd ?? null,
            hooks: config.hooks ?? [],
            sdkId: config.sdkId ?? null,
            sdkProfileId: config.sdkProfileId ?? null,
            targetId: base.targetId ?? null,
            hidden: base.hidden === true,
            runnable,
            reason: abandoned ? 'exit-unconfirmed' : base.reason ?? (unconfirmed ? run.state : null),
            ...(followRun ? { runId: run.runId, state: run.state } : {}),
            nextAction,
          }
        })
    const filtered = rows.filter((row) => {
      if (typeof args.group === 'string' && !textsEqual(row.group, args.group)) return false
      if (typeof args.lang === 'string' && row.lang !== args.lang) return false
      return !search.active || search.matches(configSearchTextOf(row))
    })
    const page = agentPage(filtered, args.limit, args.offset)
    return okResult({ part: 'configs', revision: full.revision, ...page, ...corruptedPartInfo, hint: configPageHint(full, args, page) })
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
 *   scanWorkspace    可选的 Agent 面读取来源:store.scan(不进锁、两组读取 + 双指纹)
 *   settingsOf       可选的全局设置来源;缺省读 dataDir 下的设置文件
 *   logger           日志
 *   timings          每种目标类型的停止时长
 *   stopBlockBoundMs Agent stop 阻塞上界,省略时使用 STOP_BLOCK_BOUND_MS
 */
export function createService({ dataDir, spawnProcess, canSpawn = () => typeof spawnProcess === 'function', resolveExecutable, loadWorkspace, settingsStore: providedSettings, logger = console, timings, stopBlockBoundMs = STOP_BLOCK_BOUND_MS, deepSearch, windowBytes = WINDOW_BYTES, scanWorkspace: providedScan, onSettingsSaved = null, workspaceStore = null, containerLogHostDir = containerLogsOf(dataDir), inspectCarrier = run, inspectEnvironment = run, probeServer = probeDockerServer, onceFiles = createOnceFiles({ dataDir, logger }) }) {
  const events = new EventEmitter()
  const queue = createQueue()
  const admittedDestinations = new Map()
  const pendingReuse = new Map()
  const projectMappings = createProjectMappings(dataDir)
  const projectPlans = createProjectPlans(dataDir)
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
            return { ok: false, corrupted: true, reason: loaded.reason ?? null, tasksOk: true, tasksLabels: [], ledgerOk: true }
          }
          return {
            ok: true,
            revision: loaded.agentRevision ?? loaded.revision ?? null,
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
          }
        }

  // 每一代容器日志按 runId 冻结根目录，磁盘只记目录类别，不记实际路径。
  const containerLogRoots = new Map()
  const isContainerRun = runId => containerLogRoots.has(runId)
  function restoreContainerLog(record) {
    const oldRoot = process.platform === 'win32' && !record.containerLogInData
    containerLogRoots.set(record.runId, oldRoot ? CONTAINER_LOG_HOST_DIR : containerLogHostDir)
    // 原控制凭据已丢失，不能依据重绑后的配置放行或移除另一个实例。
    if (record.state === 'stop-unconfirmed-cleanup' && !instances.has(record.runId)) {
      store.update(record.runId, { state: 'stop-unconfirmed-live' })
    }
  }
  // 按写入该代日志时的目录读取和清理，不接受盘上提供的任意路径。
  const logPathForRecord = (record) => {
    if (record.ephemeral || record.archived) return record.logPath
    const hostDir = containerLogRoots.get(record.runId)
    return logPathIn(dataDir, record.workspace, record.configId, { container: hostDir !== undefined, hostDir })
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
    currentRecord: runId => logRecords.byRunId(runId),
    pathOf: logPathForRecord,
    onSettledRead: runId => frameHub.releaseIdle(runId),
    syncWriter: (runId, inspect) => (processes.writerOf(runId) ?? onceTasks.writerOf(runId))?.syncPosition(inspect),
    async onShorterSeal(record, logEndByte) {
      if (record.archived || record.ephemeral) return
      const updated = store.update(record.runId, { logEndByte })
      if (!updated) return
      const saved = await store.persist()
      // 窗口仍记住更短的位置；仅撤销未落盘的记录值，下一次读取才能重试。
      if (!saved.ok && store.byRunId(record.runId) === updated) store.update(record.runId, { logEndByte: record.logEndByte })
      return saved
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
      agentSearch.noteRunSeq(runId, nextSeq)
      frames?.noteReplace?.(runId, { ...info, newSeq: nextSeq, oldSeq: current.runSeq, fileSize: info.fileSize })
      changed(runId)
      return store.persist().catch(() => {})
    },
  })

  // 归档只在读取面合并，绝不登记为当前运行或承载控制对象。
  const previousRuns = createPreviousRuns(dataDir)
  const logRecords = { byRunId: runId => store.byRunId(runId) ?? onceTasks.byRunId(runId) ?? previousRuns.byRunId(runId) }
  function withPrevious(summary) {
    if (summary.ephemeral || summary.archived) return summary
    const prior = previousRuns.of(summary)
    return prior ? { ...summary, previous: recordSummary(prior, { logPath: prior.logPath }) } : summary
  }
  const frames = createFrameSource({
    records: () => logRecords,
    archiveOf: previousRuns.of,
    preparingOf,
    capacityOf,
    windows: logWindows,
    logger,
  })
  const frameHub = createFrameHub({
    logger,
    recordOf: logRecords.byRunId,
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
      // 深搜自行扫描并冻结行号，不为每次翻页再统计一次全文件行数。
      return await logWindows.resolve(record, consume, { countLines: false })
    }
    const resolved = await logWindows.resolve(record)
    // resolve 期间可能换代(清空点、外部替换):必须按**当下**的记录取窗口,
    // 拿调用方手里那份旧记录去查会落到死窗口上,给出上一代的位置。
    // 调用方可能刚用旧句柄量过内容,所以这里如实把「换代了」也交出去,让它把旧快照作废
    const latest = logRecords.byRunId(record.runId)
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
    const generation = generationOf(runId)
    const job = delivery.drop().then(async removed => {
      if (removed) return
      const text = '未能清理远程项目副本，请检查主机连接和临时目录。'
      logger?.warn?.(`[run-dashboard] ${text}`)
      if (generationOf(runId) === generation && store.byRunId(runId)) {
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
    prepareChildren.delete(runId)
    releaseProject(instances.get(runId)?.delivery, runId)
    instances.delete(runId)
  }
  const bumpGeneration = runId => {
    discardAdmission(runId)
    generations.set(runId, generationOf(runId) + 1)
  }

  let shuttingDown = false
  let recovered = false
  const probeLifetime = new AbortController()
  const injectedTimings = timings
  const stopTimingsOf = (type) => injectedTimings === undefined ? timingsFor(type) : (injectedTimings(type)?.[type] ?? injectedTimings(type))
  // 优雅停止要覆盖「优雅上界 + 强停上界」；直接强停的调用方已消耗掉强停上界，不能再从零开始计时。
  const stopBudget = runId => {
    const timing = stopTimingsOf(instances.get(runId)?.target.type ?? 'local')
    return timing.gracefulMs + timing.forceMs
  }
  const hostAbsent = error => error.code === 3 && String(error.stderr).trim() === 'dsh-rd: absent'
  async function inspectBinding(binding) {
    const { target, instance } = binding
    const argv = carrierInspectArgv(binding)
    if (argv === null) return 'clean'
    try {
      const result = target.server?.auth === 'password'
        ? await sshControl(target.server, argv[0], settingsStore.passwordOf)
        : await inspectCarrier(argv[0], argv.slice(1), { timeout: PROBE_BATCH_BOUND_MS, windowsHide: true, env: localEngineEnv(target) })
      return target.type === 'ssh' ? 'live' : containerInspectState(result, binding)
    } catch (error) {
      if (target.type === 'ssh') return hostAbsent(error) ? 'clean' : 'unknown'
      // 只有引擎明确指出本实例不存在才是清理成功，连接失败不是退出回执。
      const missing = /^(?:Error(?: response from daemon)?: )?No such (?:object|container): (\S+)$/i.exec(String(error?.stderr ?? '').trim())
      return error?.code === 1 && !error.killed && missing?.[1] === containerNameOf(instance) ? 'clean' : 'unknown'
    }
  }

  async function stopCarrier(binding, force = true, handle) {
    const { target, runId } = binding
    const container = isContainerTargetType(target.type)
    const state = container ? await inspectBinding(binding) : 'live'
    if (state !== 'live' && state !== 'dirty') return false
    if (runId && instances.get(runId) !== binding) return false
    if (binding.ownsStep && !binding.ownsStep()) return false
    // 已退出的残留只尝试普通删除，不能强杀复活的进程，也不能补记停止证据。
    // 查询期间主命令可能已退。此时仍可清理原承载，但不能追认已经发生的退出。
    const stopping = state === 'live' && !handle?.commandExit
    const accepted = await signalCarrier(binding, container ? state === 'live' : force)
    return stopping && accepted
  }

  async function signalCarrier(binding, force) {
    const { target } = binding
    const argv = stopCarrierArgv({ ...binding, force })
    if (!argv) return false
    if (target.server) {
      try { await sshControl(target.server, argv.at(-1), settingsStore.passwordOf) }
      catch (error) {
        if (target.type === 'ssh' && hostAbsent(error)) return false
        throw error
      }
      return true
    }
    const output = { maxBytes: 4 * 1024 }
    const child = launch({ argv, stdio: { stdin: 'ignore', stdout: output, stderr: output }, graceMs: PROBE_BATCH_BOUND_MS, env: localEngineEnv(target, process.env, { managed: true }) })
    const result = await raceStop(wallNow() + PROBE_BATCH_BOUND_MS, child.done)
    if (result === WALL) {
      child.terminate?.({ force: true })
      throw new Error('移除容器超时')
    }
    return result?.exitCode === 0
  }

  // 主命令与控制通道可乱序结束。只等同一实例的有界发信回执，不等待强停本身的退出确认。
  function stopForBinding(binding) {
    const container = isContainerTargetType(binding.target.type)
    if (!container && binding.target.type !== 'ssh') return undefined
    return (force, userStop, handle) => {
      // 容器的优雅、强停均为同一个移除动作。SSH 则需要允许升级信号。
      if (container && binding.removing) return binding.removing
      // 发信前查到的消失不能越过本轮回执。并发控制任一受理就能结算，否则等全部返回。
      if (userStop) delete binding.probe
      let receipt
      if (userStop && !binding.stopAccepted) {
        binding.stopReceipt ??= { ...Promise.withResolvers(), pending: 0 }
        receipt = binding.stopReceipt
        receipt.pending++
      }
      const pending = stopCarrier(binding, force, handle).then(accepted => {
        if (userStop && accepted) binding.stopAccepted = true
        return accepted
      }).finally(() => {
        if (container) delete binding.removing
        if (receipt && (--receipt.pending === 0 || binding.stopAccepted)) {
          receipt.resolve()
          delete binding.stopReceipt
        }
      })
      if (container) binding.removing = pending
      return pending
    }
  }

  function exitFacts(runId, code) {
    const binding = instances.get(runId)
    return { stopAccepted: binding?.stopAccepted === true, exitCode: code ?? binding?.exitCode }
  }

  // 同因丢弃同步更新清单；磁盘只排一轮追写，不为每个输出块积压整库写入。
  let persistingDrops = false, dropsChanged = false
  async function persistDrops() {
    if (persistingDrops) { dropsChanged = true; return }
    persistingDrops = true
    try {
      do {
        dropsChanged = false
        await store.persist()
      } while (dropsChanged)
    } finally { persistingDrops = false }
  }

  const processes = createProcessManager({
    hasInstance: runId => instances.get(runId)?.exitCode !== undefined,
    spawnProcess: spec => {
      // 打开 writer 与解析命令都可能跨过卸载，最后一次检查要紧贴 spawn。
      if (shuttingDown) throw new Error('服务正在卸载')
      return launch(spec)
    },
    resolveExecutable,
    timings: stopTimingsOf,
    carrierProbe: inspectBinding,
    // 输出帧:成功写进文件的那一段字节。写失败丢掉的字节没有帧,由恢复帧交代。
    // 帧携带的就是落盘的那几个原始字节:从 text 重新编码会改写非法 UTF-8 与 BOM,字节区间就对不上了
    onOutput: (runId, chunk) => {
      const record = store.byRunId(runId)
      if (record !== null) {
        const buffer = Buffer.isBuffer(chunk.buffer) ? chunk.buffer : Buffer.from(String(chunk.text ?? ''), 'utf8')
        frames.output(runId, record.runSeq, { startByte: chunk.byteStart, endByte: chunk.byteEnd, buffer, identity: chunk.identity })
      }
      const main = record?.state === 'running' && !record.environmentPending && !processes.handleOf(runId)?.spawnError
      events.emit('output', runId, { ...chunk, runSeq: record?.runSeq, main })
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
    onFileTruncated: (runId, fileSize, handle) => logWindows.rebuildPrefix(runId, fileSize, handle),
    onFileReplaced: (runId, { oldIdentity }) => {
      const record = store.byRunId(runId)
      if (record === null) return
      const cursor = logWindows.peek(runId)
      if (cursor?.identity() === null) cursor.setIdentity(oldIdentity)
      void logWindows.resolve(record, undefined, { countLines: false }).catch(() => {})
    },
    onWriterState: (runId, state) => {
      if (state.cumulative) {
        if (store.update(runId, { droppedBytes: state.droppedBytes })) void persistDrops()
        return
      }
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

  const onceTasks = createOnceTaskStore({
    files: onceFiles, frames, events, logger,
    onTruncate: logWindows.rebuildPrefix,
    onRemove(runId, reason) {
      deepSearch?.invalidateRun?.(runId)
      gone(runId, reason)
    },
  })
  const onceRunner = createOnceRunner({
    stopConfirmMs: timings?.onceStopConfirmMs,
    tasks: onceTasks,
    checkSpawn: () => canSpawn() ? null : subprocessUnavailable(),
    spawnProcess: spec => {
      if (shuttingDown) throw new Error('服务正在卸载')
      return launch(spec)
    },
    materializeInvocation: processes.materializeInvocation,
    dropScriptFile: processes.dropScriptFile,
  })

  // 占位显示名取出队复核过的配置。快照和推送都同步读，避免读账本期间名额换人。
  const preparing = new Map()
  const prepareChildren = new Map()

  function preparingOf(record) {
    if (!record || queue.activeRunId() !== record.runId || !isPreparing(record.state)) return null
    const info = preparing.get(record.runId)
    if (!info) return null
    return {
      runId: record.runId, configId: record.configId, workspace: record.workspace,
      label: info.label ?? record.configLabel ?? record.configId,
      phase: info.phase, elapsedMs: Math.max(0, monotonicNow() - info.startedAt),
    }
  }

  // 状态帧的唯一出口:凡是记录状态变化的地方都调它,别处不要再自己发。
  function changed(runId) {
    const record = store.byRunId(runId)
    if (record?.cleared && isConfirmedTerminal(record.state) && record.logEndByte == null) {
      const end = logWindows.endOf(record)
      if (end != null) store.update(runId, { logEndByte: end })
    }
    publishState(runId)
    events.emit('record-changed', runId)
  }

  // 记录消失时只发终结帧,不发状态帧:记录已经不在了,构不成状态帧的载荷。
  // 消失原因记一笔:之后对同一个 runId 的读取要分得清「被清理」与「被删除」。
  // 消失即回收日志归属冻结,复用到别的目标时重新按新目标判
  function gone(runId, reason, extra) {
    agentSearch.invalidateRun(runId)
    removedReasons.set(runId, reason)
    while (removedReasons.size > REMOVED_REASONS_MAX) removedReasons.delete(removedReasons.keys().next().value)
    publishEnd(runId, reason, extra)
    containerLogRoots.delete(runId)
    frames.forget(runId)
    logWindows.forget(runId)
    lastSeq.delete(runId)
    events.emit('record-removed', runId)
  }

  // 被 run.clear 清理的记录读取返回 log/deleted;因取消、中断、宿主重启被删除的返回 run/not-found
  const removedAsCleared = (runId) => removedReasons.get(runId) === 'cleared'
  const agentSearch = createAgentLogSearch({ lookup: logRecords.byRunId, limitBytes: capacityOf, windowOfResolved, deletedOf: removedAsCleared })
  const readiness = createReadiness({
    events, lookup: logRecords.byRunId, update: (id, patch) => store.update(id, patch), changed,
    windowOfResolved, signal: probeLifetime.signal,
    pendingRestart(successor) {
      for (const [id, entry] of admittedDestinations) if (entry.successor === successor) return store.byRunId(id)
      return null
    },
    observationLost: id => wasAbandoned(store.byRunId(id)) || processes.handleOf(id)?.probeResult?.reason === 'probe-error',
  })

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

  function retireInstance(runId, successor) {
    if (containerLogRoots.has(runId)) containerLogRoots.set(successor, containerLogRoots.get(runId))
    releaseInstance(runId)
    deepSearch?.invalidateRun?.(runId)
    gone(runId, 'cancelled')
    generations.delete(runId)
  }

  function forgetPrevious(prior) {
    deepSearch?.invalidateRun?.(prior.runId)
    lastSeq.set(prior.runId, prior.runSeq)
    gone(prior.runId, 'cleared')
  }

  // 换号后旧记录不再可寻，必须在新事务进入可取消的队列之前保存来源。
  async function archiveBeforeQueue(record, previous, { source = record, canCommit, window } = {}) {
    if (!previous || !isConfirmedTerminal(previous.state)) return true
    const key = logKey(record.workspace, record.configId)
    // 取消会立即删除新号；源日志仍由本次复制占用，不能让下一次启动提前截断。
    busyLogs.set(key, record)
    const old = previousRuns.of(previous)
    try {
      const file = logPathForRecord(source)
      const logEndByte = await logWindows.archiveEnd(previous, window)
      const saved = await previousRuns.archive({ ...previous, logEndByte }, file, canCommit)
      if (!saved) return false
      if (old && !previousRuns.byRunId(old.runId)) forgetPrevious(old)
    } catch {
      const current = store.byRunId(record.runId)
      if (!current || shuttingDown || (canCommit && !canCommit())) return false
      let failureStage = '保存上次运行'
      let failureDetail = '无法保存上次运行，原日志未清空。请检查宿主数据目录与日志文件。'
      try { await checkLogTarget(logPathForRecord(source)) } catch (invalid) {
        failureStage = '清空点'
        failureDetail = `log-truncate-failed: ${invalid.message}`
      }
      if (!store.byRunId(record.runId) || shuttingDown) return false
      store.update(record.runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false,
        queuePosition: null, restartTransaction: null, failureStage, failureDetail })
      await commit(record.runId)
      return false
    } finally {
      busyLogs.delete(key)
    }
    return !shuttingDown && store.byRunId(record.runId) !== null
  }

  async function clearPrevious(prior) {
    try {
      if (!await previousRuns.clear(prior.runId)) return { ok: false, code: ERR.RUN_NOT_FOUND }
      forgetPrevious(prior)
      return { ok: true, runId: prior.runId }
    } catch {
      return { ok: false, code: ERR.INTERNAL, reason: 'log-remove-failed', detail: '未能清理上次运行，请检查宿主数据目录权限。' }
    }
  }

  function advanceLog(runId, file, first = false) {
    const next = store.applyClearPoint(runId, first)
    if (!next) return null
    frames.clearPoint(runId, next.runSeq, file)
    deepSearch?.noteRunSeq?.(runId, next.runSeq)
    agentSearch.noteRunSeq(runId, next.runSeq)
    return next
  }

  // 事务失败:记录删除、cancelled 终结帧。extra 只在拉起阶段终止不了时带实例标识
  function failTransaction(runId, extra) {
    queue.cancel(runId)
    store.remove(runId, 'cancelled')
    refreshPositions()
    gone(runId, 'cancelled', extra)
  }

  // 进程退出后仍需核实原实例；不能用客户端断开替代远端退出。
  async function finishRun(runId, { code, handle }) {
    // 日志关闭可能晚于探测结算，旧句柄不能认领复用后的运行。
    const binding = instances.get(runId)
    if (!binding || binding.instance !== handle.instance) return
    // 卸载仍落中断态。只有本地托管范围已确认清空时，给下一宿主留下该代回执。
    if (shuttingDown) {
      const current = store.byRunId(runId)
      if (current?.state === 'stop-unconfirmed-live' && handle.targetType === 'local' && typeof handle.child.waitForExit === 'function') {
        store.update(runId, { localExitConfirmed: true })
        await store.persist()
      }
      return
    }
    const generation = generationOf(runId)
    let record = store.byRunId(runId)
    if (record === null) return
    if (!['running', 'stopping'].includes(record.state)) return
    if (binding.stopReceipt) await binding.stopReceipt.promise
    if (generationOf(runId) !== generation || instances.get(runId) !== binding) return
    if (handle.spawnError && record.state === 'running' && handle.targetType === 'local') {
      const failed = store.update(runId, {
        state: 'failed-spawn', failureMark: 'failed-spawn', failureStage: '拉起', failureDetail: handle.spawnError,
      })
      bumpGeneration(runId)
      releaseInstance(runId)
      await commit(runId)
      events.emit('terminal', failed)
      return
    }
    if (isContainerTargetType(handle.targetType) || record.state === 'stopping' || binding.stopAccepted ||
      (handle.targetType === 'ssh' && (code === null || code === 255 || handle.forceSent))) {
      const { probe, carrier } = await latestExitProbe(record, binding)
      record = store.byRunId(runId)
      if (!probe.current() || !['running', 'stopping'].includes(record?.state)) return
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
    const admission = admittedDestinations.get(runId)
    if (record.state === 'stopping' && record.restartTransaction === 'stopping' && admission?.successor) {
      const successor = admission.successor
      const facts = exitFacts(runId, code)
      const previous = applyTerminal(record, { state: terminalStateOf(facts), exitCode: facts.exitCode })
      previous.logEndByte = logWindows.endOf(record)
      admittedDestinations.delete(runId)
      admittedDestinations.set(successor, admission)
      store.replaceInstance(runId, successor)
      const next = store.update(successor, { state: 'restarting', restartTransaction: 'preparing', queued: true })
      const window = logWindows.peek(runId)
      retireInstance(runId, successor)
      if (!await archiveBeforeQueue(next, previous, { window })) {
        discardAdmission(successor)
        return
      }
      const position = queue.enqueue(successor)
      store.update(successor, { queuePosition: position })
      changed(successor)
      await store.persist()
      void pump()
      return
    }
    const next = store.toTerminal(runId, exitFacts(runId, code))
    // 详情区第 3 项:失败阶段写「退出」;退出码在落终态时已归一化
    noteTerminalFailure(runId, next)
    // 落终态时把中断前状态写进历史提示(复用的记录不写,见 interruptedFrom 那一条)
    if (next !== null) noteInterrupted(next.runId, record.interruptedFrom)
    bumpGeneration(runId)
    releaseInstance(runId)
    await commit(runId)
    events.emit('terminal', next)
    // 名额释放后立刻尝试推进队列
    void pump()
  }

  // 重试同一失败不累加提示；保留其他历史的顺序。
  function noteHistory(runId, text) {
    const record = store.byRunId(runId)
    if (!record || !text || record.history === text || record.history?.endsWith(`;${text}`)) return
    store.update(runId, { history: record.history ? `${record.history};${text}` : text })
  }
  function noteInterrupted(runId, interruptedFrom) {
    if (interruptedFrom === null || interruptedFrom === undefined) return
    noteHistory(runId, `中断前状态:${interruptedFrom}`)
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
      try {
        await runTransaction(runId, admission)
      } catch (error) {
        const current = store.byRunId(runId)
        if (current && isPreparing(current.state)) {
          const detail = String(error?.message ?? error)
          const stopped = await stopPreparation(runId).catch(() => false)
          if (!stopped || processes.handleOf(runId)) await retainPreparation(runId, admission, detail)
          else {
            store.update(runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false, queuePosition: null, failureStage: '准备', failureDetail: detail })
            await commit(runId)
          }
        } else logger?.warn?.(`[run-dashboard] 运行事务异常: ${String(error?.message ?? error)}`)
      } finally {
        if (queue.activeRunId() === runId) queue.release()
        preparing.delete(runId)
        if (!processes.handleOf(runId)) {
          await processes.closePrepareWriter(runId).catch(error => logger?.warn?.(String(error)))
          if (isConfirmedTerminal(store.byRunId(runId)?.state)) releaseInstance(runId)
        }
        releaseProject(admission?.delivery, runId)
      }
    }
  }

  /**
   * 一次启动事务:清空点核对 → 截断 → 落盘 → 有序步骤 → 拉起。
   * 早退由调度器统一归还准备名额。
   * 拉起之前的每一步落盘都是闸门:写不进就删记录、发 cancelled 终结帧、不拉起。
   */
  async function runTransaction(runId, admission) {
    const generation = generationOf(runId)
    const canStart = () => !shuttingDown && generationOf(runId) === generation && store.byRunId(runId) !== null
    const record = store.byRunId(runId)
    if (!canStart()) return
    const isRestart = record.restartTransaction === 'preparing'
    // 复核配置可能耗时，取到名额时就同步出队标记和剩余排位。
    refreshPositions(runId)
    // 清空点之前先核对配置与目标:不通过就停,文件一个字节不动。
    // 核对读的是磁盘上此刻的账本与全局设置,不读会话开始时的快照
    const loaded = await loadWorkspaceConfig(record.workspace)
    if (!canStart()) return
    if (loaded.ok === false) {
      store.update(runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false, queuePosition: null, failureStage: '清空点', failureDetail: loaded.reason })
      await commit(runId)
      return
    }
    const check = await checkRunnable(loaded, record.configId, admission, record.workspace)
    const config = check.config
    if (!canStart()) return
    if (check.ok === false) {
      store.update(runId, { state: 'failed-beforeRun', failureMark: 'failed-beforeRun', queued: false, queuePosition: null, failureStage: '清空点', failureDetail: check.detail ? `${check.reason}: ${check.detail}` : check.reason })
      await commit(runId)
      return
    }
    // 到清空点。顺序固定:先截断,再把 cleared 置真、runSeq 加一并一次落盘。
    // 反过来的话,标记落盘到截断完成之间有一次并发读取能以新一代的行号读到上一代的字节。
    // 截断成功后才切换本代日志归属，失败时仍能查看上一代日志。
    const container = isContainerTargetType(check.target.type)
    const logFile = logPathIn(dataDir, record.workspace, record.configId, { container, hostDir: containerLogHostDir })
    const truncated = await logWindows.serialize(() => canStart() ? truncateLog(logFile) : null, logFile)
    if (!canStart() || !truncated) return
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
      await commit(runId)
      return
    }
    if (container) containerLogRoots.set(runId, containerLogHostDir)
    else containerLogRoots.delete(runId)
    store.update(runId, {
      targetType: check.target.type,
      containerLogType: container ? check.target.type : null,
      containerLogInData: container && process.platform === 'win32',
    })
    const cleared = advanceLog(runId, logFile, true)
    if (cleared === null) return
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
      await commit(runId)
      return
    }
    if (!canStart()) return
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
    const binding = { ...newCarrierBinding(check.target), runId, stepServers: check.steps.map(step => step.target.serverId).filter(Boolean) }
    const { instance } = binding
    const environment = environmentHeading(check.target)
    const hasPrepare = check.steps.length > 0
    const hasPreparationLog = hasPrepare || environment !== null
    let readyMarker = null
    // 承载与启动时的目标一同释放，不能用修改后的配置定位旧进程。
    instances.set(runId, binding)
    // 把一条命令行送进目标。Windows 本地目标要先落成临时脚本,所以是异步的。
    const makeInvocation = async (composed, cwdOverride, slot, step, deadline) => {
      const target = step ? step.target : check.target
      const cwd = cwdOverride || record.workspace
      const structured = step ? step.fileScript || step.sdkCommand : check.structured || config.sdkProfileId
      if (structured) {
        const { command, args, env } = step ?? expanded
        // SDK 模板和文件脚本都是结构化参数，不能把可执行文件字段当成一段 shell 脚本。
        if (target.type === 'local') {
          const invocation = sdkInvocation(command, args, {
            cwd: resolve(record.workspace, cwd),
            env: mergeEnv({ base: hostEnv, sdk: step ? step.sdk : check.sdk, overrides: env, platform }),
          })
          // 本地主命令由进程管理器物化：PID 前导脚本只在那里注入，服务层提前落盘会绕过它
          return slot === 'main' && target.type === 'local' ? invocation : processes.materializeInvocation(runId, invocation, slot)
        }
        composed = [command, ...args].map(posixQuote).join(' ')
      }
      if (!step && hasPreparationLog) {
        // 由目标 shell 自己报告执行边界。回执在两路管道各发一次，不依赖镜像拉取文案。
        const token = `DSH_READY_${randomUUID().replaceAll('-', '')}`
        const marker = `\x1e${token}\x1f`
        if (target.type === 'local' && platform === 'windows') {
          readyMarker = Buffer.from(`${marker}\r\n`)
          composed = `echo ${marker}\r\n>&2 echo ${marker}\r\n${composed}`
        } else {
          readyMarker = Buffer.from(marker)
          const signal = `printf '\\036${token}\\037'`
          composed = `${signal}; ${signal} >&2; ${composed}`
        }
      }
      if (step && target.type === 'docker-wsl' && !isContainerRun(runId)) await mkdir(containerLogHostDir, { recursive: true })
      const invocation = buildInvocation({
        target,
        sdk: step ? step.sdk : check.sdk,
        composed,
        // 本地目标的 cwd 是宿主工作目录(相对记录的工作区解析);
        // 承载类目标的运行路径在目标内,宿主侧不依赖工作区目录本身
        cwd: target.type === 'local' ? resolve(record.workspace, cwd) : undefined,
        hostWorkspace: target.type === 'local' ? undefined : (step ?? check).hostWorkspace ?? record.workspace,
        containerLogHostDir,
        targetCwd: target.type === 'local' ? undefined : cwd,
        // 工作区/交付副本挂进容器时挂到项目根,子步骤只在根下切目录
        mountRoot: target.type === 'local' ? undefined : (step ?? check).mountRoot ?? projectRootOf(target, step ? step.rootCwd : config.options?.cwd),
        projectId: (step ?? check).projectId,
        envOverrides: step ? step.env : expanded.env,
        platform,
        hostEnv,
        instance,
        containerTag: (step?.carrier ?? binding).containerTag,
        runId,
        slot,
      })
      if (isContainerTargetType(target.type)) {
        // 环境标题写入期间可能已被取消，此后连引擎查询也不能再登记。
        if (!canStart()) throw new Error('准备已中断')
        try {
          await prepareImage({
            target, container: invocation, resolveExecutable, deadline,
            spawnProcess: spec => {
              if (!canStart()) throw new Error('准备已中断')
              return launch(spec)
            },
            onStarted: child => prepareChildren.set(runId, child),
            onOutput: appendPreparation, heading,
          })
        } catch (error) {
          // 取消方仍在核实原步骤时，detach 只能结束本次等待，不能撤销重试所需的句柄。
          if (!error.treeAlive && canStart()) prepareChildren.delete(runId)
          throw error
        }
        if (!canStart()) throw new Error('准备已中断')
        prepareChildren.delete(runId)
        await (step ?? check).checkMount?.()
      }
      // 本地主命令由进程管理器物化：PID 前导脚本只在那里注入，服务层提前落盘会绕过它
      return slot === 'main' && target.type === 'local' ? invocation : processes.materializeInvocation(runId, invocation, slot)
    }
    const compose = (command, args, step) => composeCommand({ command, args, platform: (step?.target ?? check.target).type === 'local' ? platform : 'posix' })

    // 所有引用都在本事务的同一个队列名额内执行，不再等待二次入队。
    // 名额的取放与普通启动同一套时点:进 FIFO 时不占,轮到它时占用,build 与 beforeRun
    // 都跑完、拉起之前释放。所以这里不再另取名额
    if (!canStart()) return
    let lastByte = null
    const appendPreparation = chunk => {
      if (!canStart()) return
      if (chunk.length) lastByte = chunk.at(-1)
      return processes.appendOutput(runId, chunk)
    }
    const heading = text => appendPreparation(Buffer.from(`${lastByte === null || lastByte === 10 ? '' : '\n'}${text}\n`))
    const setPreparing = phase => preparing.set(runId, { phase, startedAt: monotonicNow(), occupier: runId, label: config.label })
    if (hasPrepare) {
      setPreparing(check.steps[0].kind === 'build' ? 'build' : 'beforeRun')
      if (isRestart === false) {
        // 普通启动:queued→building 是拉起之前的一次落盘,失败就是事务失败
        store.update(runId, { state: 'building', queued: false, queuePosition: null })
        if ((await gateWrite()) === false) {
          preparing.delete(runId)
          failTransaction(runId, { reason: WRITE_FAILED })
          noteHistory(runId, START_WRITE_FAILED_NOTE)
          await store.persist()
          return 'done'
        }
      }
      changed(runId)
      // 准备阶段的输出先开一个 writer,主进程拉起时接管同一个
      await processes.openPrepareWriter({ runId, logFile })
      const prepared = await runPrepare({
        steps: check.steps.map(({ target, sdk, label, ...step }) => {
          const stepPaths = executionPaths(target, record.workspace, step.cwd, step.root ?? projectRootOf(target, step.rootCwd))
          const expandedStep = expandVarsDeep({ command: step.command, args: step.args, cwd: stepPaths.cwd, env: step.env }, stepPaths)
          if (step.initializing) expandedStep.command = step.command
          return { ...step, ...expandedStep, label, target, sdk, carrier: newCarrierBinding(target, instance) }
        }),
        makeInvocation,
        spawnProcess: (spec, { target, carrier }) => {
          if (!canStart()) throw new Error('准备已中断')
          const child = launch(spec)
          if (!target.server && !isContainerTargetType(target.type)) return child
          // 构建和引用项可能不在主命令的服务器。关客户端不能证明容器已停止。
          let cleanup, interrupted = false
          const managed = {
            stdout: child.stdout, stderr: child.stderr, done: child.done,
            terminate() {
              interrupted = true
              cleanup ??= stopCarrier(carrier).catch(() => false).finally(() => { cleanup = null })
              child.terminate()
            },
            async waitForExit(signal) {
              const [exit, cleared] = await Promise.all([child.done.catch(() => null), rangeCleared(child, signal)])
              if (!cleared) return false
              // 容器客户端的非零码不能证明步骤已退出；SSH 主机则保留远端命令本身的失败码。
              const uncertain = isContainerTargetType(target.type) ? exit?.exitCode !== 0 : exit?.exitCode == null || exit.exitCode === 255
              if (!interrupted && !uncertain) return true
              // 只共享在途的停止命令。每次恢复都要重新核实原步骤，不能缓存失联或缺失。
              if (cleanup) await cleanup
              return await processes.carrierState(carrier) === 'clean'
            },
          }
          // 身份探测完成时，原步骤可能已被放弃或替换。
          carrier.ownsStep = () => instances.get(runId) === binding && prepareChildren.get(runId)?.child === managed
          return managed
        },
        onStarted: step => prepareChildren.set(runId, { ...step, phase: preparing.get(runId)?.phase }),
        killTree: (child) => {
          try {
            child?.terminate?.()
          } catch {
            // 终止发不出去也要落失败
          }
        },
        onOutput: appendPreparation,
        compose,
        onStepComplete: async step => {
          if (step.initializing && step.initRequest) {
            try { await projectPlans.consume(record.workspace, step.ownerId, step.initRequest) }
            catch { throw new Error('初始化完成，但无法保存结果，请检查运行文件计划和宿主存储。') }
          }
        },
        onStep: async (phase, step, index) => {
          if (!canStart()) throw new Error('准备已中断')
          if (index > 0) {
            setPreparing(phase)
            changed(runId)
          }
          await heading(step.initializing ? '环境初始化' : `执行前置步骤 ${index + 1}/${check.steps.length}：${stepKinds[step.kind]} ${logLabel(step.label)}`)
          const target = environmentHeading(step.target)
          if (target && canStart()) await heading(target)
        },
      })
      if (!prepared.treeAlive && canStart()) prepareChildren.delete(runId)
      if (prepared.ok) binding.stepServers = []
      if (admission?.delivery && instances.get(runId) === binding && (prepared.treeAlive || !canStart())) {
        binding.delivery = admission.delivery
        delete admission.delivery
      }
      if (!canStart()) {
        await processes.closePrepareWriter(runId)
        return 'done'
      }
      preparing.delete(runId)
      if (prepared.ok === false) {
        if (prepared.treeAlive) {
          await retainPreparation(runId, admission, prepared.detail ?? prepared.reason)
          return 'done'
        }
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
          if (isRestart) noteHistory(runId, '重启准备阶段配置或目标已不可用')
        }
        // 准备段失败:放进日志的输出到此为止,准备段那个 writer 也一起收掉
        await processes.closePrepareWriter(runId)
        if (stillThere) await commit(runId)
        return 'done'
      }
    }

    // 容器仍需准备镜像，期间重启和普通启动都必须能取消当前步骤。
    const preparingImage = isContainerTargetType(check.target.type)
    if (!preparingImage) queue.release()
    if (!isRestart || preparingImage) setPreparing('starting')
    // 重启准备段沿用 restarting；命令查找完成后才进入可能已执行的区间。
    if (isRestart === false) {
      store.update(runId, { state: 'starting', queued: false, queuePosition: null })
      if ((await gateWrite()) === false) {
        preparing.delete(runId)
        await processes.closePrepareWriter(runId)
        failTransaction(runId, { reason: WRITE_FAILED })
        noteHistory(runId, START_WRITE_FAILED_NOTE)
        await store.persist()
        return 'done'
      }
    }
    if (!isRestart || hasPrepare || preparingImage) changed(runId)
    if (!canStart()) {
      preparing.delete(runId)
      await processes.closePrepareWriter(runId)
      return 'done'
    }
    let started
    const registered = hasPreparationLog ? Promise.withResolvers() : null
    const switchToMain = async (writer, recoverable = false) => {
      // 即便子进程在 start 返回前就有输出，也要等当前句柄办完登记。
      if (!await registered.promise) return
      const current = () => canStart() && instances.get(runId) === binding && processes.writerOf(runId) === writer
      await logWindows.serialize(async () => {
        if (!current() || writer.stale() || processes.isStoppingByForce(runId) || store.byRunId(runId).state !== 'running') return
        try {
          await writer.truncate({ recoverable })
        } catch {
          if (current()) await processes.appendOutput(runId, Buffer.from('\n未能清空准备日志，主命令输出将继续追加。\n'))
          return
        }
        if (!current()) return
        advanceLog(runId, logFile)
      }, logFile)
      if (!current()) return
      const main = store.update(runId, { environmentPending: false, mainStartByte: writer.state().writtenPos })
      readiness.start(main, config.readiness)
      await commit(runId)
    }
    try {
      if (environment) {
        await processes.openPrepareWriter({ runId, logFile })
        await heading(environment)
      }
      const invocation = await makeInvocation(compose(expanded.command, expanded.args), expanded.cwd, 'main')
      if (preparingImage) {
        queue.release()
        changed(runId)
      }
      started = await processes.start({
        runId, logFile, canStart, invocation, targetType: check.target.type, target: check.target,
        onLookup: lookup => prepareChildren.set(runId, lookup),
        beforeSpawn: async () => {
          if (!canStart()) return false
          prepareChildren.delete(runId)
          store.update(runId, { mainLaunchPending: true, environmentPending: hasPreparationLog })
          return gateWrite()
        },
        carrierInstance: instance,
        binding,
        readyMarker,
        onMain: hasPreparationLog ? switchToMain : null,
        stopCarrier: stopForBinding(binding),
      })
    } catch (error) {
      started = { ok: false, treeAlive: error.treeAlive, reason: error instanceof ImagePreparationError ? 'image-failed' : 'spawn-failed', detail: String(error?.message ?? error) }
    }
    if (started.ok && admission?.delivery) {
      binding.delivery = admission.delivery
      delete admission.delivery
    }
    preparing.delete(runId)
    // 准备期间记录可能已被删掉(取消与推进撞在一起):进程已经起来了就成了孤儿,
    // 立刻收掉,不给调用方留一个看不见的进程
    if (!canStart()) {
      registered?.resolve(false)
      if (!shuttingDown && started.ok === true) {
        await processes.forceStop(runId)
      } else if (!started.ok) {
        await processes.closePrepareWriter(runId)
      }
      return 'done'
    }
    if (started.ok === false) {
      registered?.resolve(false)
      if (started.reason === WRITE_FAILED) {
        failTransaction(runId, { reason: WRITE_FAILED })
        releaseInstance(runId)
        await store.persist()
        return 'done'
      }
      if (started.treeAlive) {
        await retainPreparation(runId, admission, started.detail)
        return 'done'
      }
      const imageFailed = started.reason === 'image-failed'
      const state = imageFailed ? 'failed-beforeRun' : 'failed-spawn'
      store.update(runId, { state, failureMark: state, queued: false, queuePosition: null, restartTransaction: null, failureStage: imageFailed ? '准备镜像' : '拉起', failureDetail: started.detail ?? started.reason })
      await processes.dropScriptFile(runId)
      await processes.releaseWriter(runId)
      await commit(runId)
      return 'done'
    }
    const running = store.update(runId, { state: 'running', mainLaunchPending: false, environmentPending: hasPreparationLog, restartTransaction: null, stopDeadline: null })
    if (running && !hasPreparationLog) readiness.start(running, config.readiness)
    registered?.resolve(running !== null)
    if (running === null) {
      // 拉起期间记录被删:收掉进程,不落一条指向已消失记录的运行态
      await processes.forceStop(runId)
      return 'done'
    }
    // 主命令被确认进入 running 之后的落盘失败不回滚进程:
    // 进程照常跑、照常退出,内存里的记录继续往前推,盘上停在最后一次写成功的那一版
    if (started.opened) await started.opened
    else await commit(runId)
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
  function preparePlan(config, hooks, profile, main, root) {
    if (main.target.type !== 'local' && !wslEnvironmentValid({ ...main.sdk?.env, ...config.options?.env })) return { ok: false, reason: 'invalid-environment', field: 'options.env' }
    if (!executionPaths(main.target, '', config.options?.cwd, root ?? projectRootOf(main.target, config.options?.cwd))) return { ok: false, reason: 'invalid-remote-directory', field: 'options.cwd' }
    const command = sdkProgramOf(main, profile?.run, config.command)
    if (command === null) return { ok: false, reason: 'sdk-unavailable', detail: config.command }
    const steps = []
    for (const { config: owner, ...step } of hooks) {
      if (step.kind === 'reference') continue
      if (!executionPaths(main.target, '', step.cwd, root ?? projectRootOf(main.target, config.options?.cwd))) return { ok: false, reason: 'invalid-remote-directory', field: 'hooks', detail: owner.configId }
      const sdkCommand = !!config.sdkProfileId && step.kind === 'build' && !step.explicitBuild
      if (sdkCommand) {
        const program = sdkProgramOf(main, profile?.build, step.command)
        if (program === null) return { ok: false, reason: 'sdk-unavailable', detail: step.command }
        step.command = program
      }
      steps.push({ ...step, label: owner.label ?? owner.configId, sdkCommand, target: main.target, sdk: main.sdk, env: config.options?.env ?? {}, rootCwd: config.options?.cwd })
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
      const key = JSON.stringify([item.type, item.server ? serverIdOf(item.server) : item.sshHost, item.type === 'ssh' ? actual : null])
      servers.set(key, { ...item, cwd: actual })
    }
    return { destination: entries.length ? JSON.stringify(entries) : null, servers }
  }

  async function checkRunnable(loaded, configId, admission, workspace) {
    const context = await resolveRun(workspace, loaded, configId, admission)
    if (!context.ok) return { ...context, reason: context.reason ?? 'config-missing' }
    const launches = []
    const assigned = new Set()
    for (const [index, node] of context.nodes.entries()) {
      const saved = admission?.parts[index]
      const launch = await checkProject(workspace, node, saved, admission?.recheck, assigned)
      if (!launch.ok) return launch
      launches.push({ ...launch, projectId: saved?.delivery?.id })
    }
    return assembleLaunch(context.nodes, launches)
  }

  async function checkProject(workspace, context, admission, recheck, assigned) {
    const { target, plan, destination, root } = context
    const prepared = admission?.project
    if (!await projectPlans.current(workspace, context, prepared).catch(() => false)) return { ok: false, reason: '排队期间运行文件计划已变化，请重新运行' }
    if (prepared && prepared.plan.strategy !== 'shared' && !admission.delivery) return { ok: false, reason: '项目未交付' }
    if (destination && !prepared) {
      const project = await projectMappings.plan(workspace, target, plan, root)
      if (!project.ok || project.mapping?.revision !== admission?.revision) return { ok: false, reason: '排队期间文件清单已变化，请核对后重新运行' }
      if (project.mapping) {
        if (!admission.delivery) return { ok: false, reason: '远端项目副本尚未就绪' }
      }
    }
    if (recheck) {
      const result = await checkConnections(remoteDestinations(target, plan, root).servers)
      if (!result.ok) return result
    }
    try {
      const project = assigned ? await projectPlans.forLaunch(workspace, context.config.configId, prepared, assigned) : prepared?.plan
      const launch = projectLaunch(workspace, context, project, root)
      if (project?.force) launch.initRequest = prepared.request
      return launch
    }
    catch (error) { return { ok: false, reason: '初始化计划无效', detail: error.message } }
  }

  // 读一个工作区的配置账本:成功给出 { ok:true, configs } 或 { ok:false, reason }
  // loadWorkspace 由宿主注入(生产是 workspace store 的 read:锁内读取,与写入共用同一把锁)
  async function loadWorkspaceConfig(workspace) {
    const loaded = await loadWorkspace(workspace)
    if (loaded.ok === false) return { ok: false, reason: loaded.reason ?? 'config/corrupted', corrupted: loaded.corrupted }
    return { ...loaded, configs: loaded.configs ?? [] }
  }

  // 准入:配置存在、可信、可运行。命中即返回对应的业务错误码
  async function admitConfig({ workspace, configId }) {
    if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
    const loaded = await loadWorkspace(workspace)
    if (loaded.ok === false) {
      if (loaded.corrupted === true) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason }
      return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: loaded.reason }
    }
    return resolveRun(workspace, loaded, configId, null)
  }

  // 受理与出队共用同一次快照内的配置、目标和步骤判定。
  async function resolveRun(workspace, loaded, configId, admission) {
    const config = loaded.configs.find((item) => item.configId === configId)
    if (config === undefined) return { ok: false, code: ERR.CONFIG_NOT_FOUND }
    if (typeof config.command !== 'string' || config.command.trim() === '') {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'command-missing' }
    }
    const settingsLoaded = await settingsStore.read()
    if (settingsLoaded.ok === false) {
      return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason, path: settingsPathOf(dataDir) }
    }
    const resolvedTarget = resolveConfigTarget(settingsLoaded.settings, config)
    if (resolvedTarget.ok === false) return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: resolvedTarget.reason,
      ...(resolvedTarget.field && { field: resolvedTarget.field, parameter: resolvedTarget.field }) }
    // r24 L130:用户给 DSH 任务手工加了 dependsOn 这类 DSH 字段时配置不可运行
    if (config.reason === 'task-field-conflict' || loaded.fieldConflicts?.has?.(configId) === true) {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'task-field-conflict' }
    }
    if (config.runnable === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: config.reason ?? 'not-runnable' }
    const run = resolveProfileRun(config, settingsLoaded.settings)
    if (!run.ok) return { ...run, code: ERR.CONFIG_INVALID, parameter: run.field }
    const hooks = planHooks(run.config, loaded.configs, settingsLoaded.settings, { tree: true })
    if (!hooks.ok) return { ...hooks, code: ERR.CONFIG_INVALID, parameter: hooks.field ?? 'hooks' }
    const nodes = []
    const checked = new Set()
    // 每个引用独立解析文件授权和执行目录；不得把父配置的副本根或挂载传进子配置。
    async function visit(owner, steps, chain, bound) {
      const fail = result => chain.length === 1 ? result : { ...result, chain }
      if (!bound.ok) return fail({ ok: false, code: ERR.TARGET_UNAVAILABLE, reason: bound.reason, parameter: bound.field ?? 'targetId',
        ...(bound.field && { field: bound.field }) })
      if (owner.runnable === false || owner.reason === 'task-field-conflict' || loaded.fieldConflicts?.has?.(owner.configId)) {
        return fail({ ok: false, code: ERR.CONFIG_CORRUPTED, reason: owner.reason ?? 'not-runnable' })
      }
      const { target, sdk } = bound
      const index = nodes.length
      const part = admission?.parts[index]
      const root = target.type === 'ssh' && part?.delivery ? part.delivery.root : part?.wslRoot
      const profile = sdkProfileOf(settingsLoaded.settings, owner.sdkProfileId, owner.sdkValues)
      const plan = preparePlan(owner, steps, profile, bound, root)
      if (!plan.ok) return fail({ ...plan, code: plan.reason === 'sdk-unavailable' ? ERR.TARGET_UNAVAILABLE : ERR.CONFIG_INVALID, parameter: plan.field ?? 'hooks' })
      const node = { config: owner, target, sdk, profile, plan, root, chain, order: [], ...remoteDestinations(target, plan) }
      if (admission && node.destination !== (part?.destination ?? null)) {
        return fail({ ok: false, reason: '排队期间运行环境已变化，请核对后重新运行' })
      }
      nodes.push(node)
      if (target.type === 'local') {
        if (process.platform === 'win32' && !sdk && profile?.builtin && owner.sdkValues?.projectTool) {
          plan.config.command = await windowsProjectTool(plan.config.command, expandVarsDeep(owner.options?.env, { workspace }))
        }
        // 物化脚本之前就能判定批处理是否可传参，不能停掉旧实例后才发现。
        for (const [i, step] of [plan.config, ...plan.steps].entries()) {
          if (i ? !step.fileScript && !step.sdkCommand : !owner.sdkProfileId) continue
          const expanded = expandVarsDeep({ command: step.command, args: step.args }, { workspace })
          try { sdkInvocation(expanded.command, expanded.args) }
          catch (error) {
            return fail({ ok: false, code: ERR.CONFIG_INVALID, parameter: i ? 'hooks' : 'sdkValues', reason: error.code, detail: error.message })
          }
        }
        for (const [i, cwd] of [owner.options?.cwd, ...plan.steps.map(step => step.cwd)].entries()) {
          if (!cwd) continue
          const dir = resolve(workspace, expandVars(cwd, { workspace }))
          if (checked.has(dir)) continue
          if (!await stat(dir).then(info => info.isDirectory(), () => false)) {
            return fail({ ok: false, code: ERR.CONFIG_INVALID, parameter: i ? 'hooks' : 'options.cwd', reason: 'invalid-local-directory', detail: dir })
          }
          checked.add(dir)
        }
      }
      let own = 0
      for (const step of steps) {
        if (step.kind !== 'reference') node.order.push({ step: plan.steps[own++] })
        else {
          node.order.push({ child: nodes.length })
          const result = await visit(step.config, step.children, [...chain, step.config.configId], resolveConfigTarget(settingsLoaded.settings, step.config))
          if (!result.ok) return result
        }
      }
      return { ok: true }
    }
    const result = await visit(run.config, hooks.steps, [configId], resolvedTarget)
    if (!result.ok) return result
    const boundary = JSON.stringify(nodes.map(node => [node.chain, node.destination]))
    if (admission && boundary !== admission.boundary) return { ok: false, reason: '排队期间运行环境已变化，请核对后重新运行' }
    return { ok: true, ...nodes[0], nodes, boundary }
  }

  // 构建和交付在生成运行记录之前进行，避免重启失败时先停掉旧实例。
  const pendingProjects = new Set()
  async function checkFiles(workspace, admitted) {
    const checks = []
    for (const node of admitted.nodes) {
      const { target, config, chain, plan } = node
      try {
        const prepared = await projectPlans.prepare(workspace, node)
        const manual = !prepared && node.servers.size ? await projectMappings.plan(workspace, target, plan) : null
        if (manual?.ok === false) return { ...manual, chain }
        if (manual?.mapping) await projectSnapshot(workspace, manual.mapping.paths)
        checks.push({ configId: config.configId, chain, targetId: target.targetId, type: target.type,
          sdkId: config.sdkId ?? null, strategy: prepared?.plan.strategy ?? (manual?.mapping ? 'manual' : null),
          init: prepared?.plan.init.policy ?? null })
      } catch (error) {
        return { ...unavailablePlan(error.code ? '无法读取运行文件，请核对目录和权限。' : error.message), chain }
      }
    }
    return okResult({ configId: admitted.config.configId, checks })
  }

  async function prepareFiles(workspace, admitted, cancellation) {
    const signal = cancellation ? AbortSignal.any([probeLifetime.signal, cancellation]) : probeLifetime.signal
    const parts = []
    const deliveries = []
    let accepted = false
    try {
      for (const node of admitted.nodes) {
        const part = await prepareProject(workspace, node, signal)
        if (!part.ok) return { ...part, chain: node.chain }
        parts.push({ ...part, destination: node.destination })
        if (part.delivery) deliveries.push(part.delivery)
      }
      if (signal.aborted) return unavailablePlan('运行文件准备已取消。')
      if (parts.length > 1 && (deliveries.length || admitted.nodes.some(node => node.destination))) {
        const fresh = await admitConfig({ workspace, configId: admitted.config.configId })
        if (!fresh.ok || fresh.boundary !== admitted.boundary) return unavailablePlan('交付期间引用或运行环境已变化。')
        for (const [i, node] of fresh.nodes.entries()) {
          const checked = await checkProject(workspace, node, parts[i], false)
          if (!checked.ok) return unavailablePlan(checked.reason)
        }
      }
      if (signal.aborted) return unavailablePlan('运行文件准备已取消。')
      accepted = true
      const delivery = deliveries.length ? { drop: async () => (await Promise.all(deliveries.map(item => item.drop()))).every(Boolean) } : null
      return { ok: true, parts, delivery, boundary: admitted.boundary }
    } finally {
      if (!accepted) for (const delivery of deliveries) releaseProject(delivery)
    }
  }

  async function prepareProject(workspace, admitted, signal) {
    const cancelled = () => unavailablePlan('运行文件准备已取消。')
    let reservation
    try {
      if (signal.aborted) return cancelled()
      const prepared = await projectPlans.prepare(workspace, admitted)
      if (signal.aborted) return cancelled()
      if (!prepared) return admitted.servers.size ? await prepareRemote(workspace, admitted, signal) : { ok: true }
      const { snapshot, ...project } = prepared
      const { target, config, profile } = admitted
      if (project.plan.strategy === 'shared') {
        const wslRoot = target.type === 'wsl-bare' ? await wslWorkspace(workspace, target, inspectEnvironment) : undefined
        if (wslRoot && [config.options?.cwd, ...admitted.plan.steps.map(step => step.cwd)].some(cwd => !executionPaths(target, workspace, cwd, wslRoot))) {
          return unavailablePlan('主命令和准备步骤的工作目录必须位于 WSL 共享项目内。')
        }
        return signal.aborted ? cancelled() : { ok: true, project, wslRoot }
      }
      const key = JSON.stringify([workspace, config.configId])
      if (pendingProjects.has(key)) return unavailablePlan('该配置正在准备运行文件，请勿重复启动。')
      pendingProjects.add(key)
      reservation = key
      const verify = async () => {
        if (shuttingDown || signal.aborted) return false
        const fresh = await admitConfig({ workspace, configId: config.configId })
        return fresh.ok && fresh.destination === admitted.destination && await projectPlans.current(workspace, fresh, project) && !signal.aborted
      }
      const ready = await checkConnections(new Map([[target.targetId, { ...target, cwd: '/tmp' }]]))
      if (signal.aborted) return cancelled()
      if (!ready.ok) return ready
      if (project.plan.strategy === 'local') {
        const arch = await linuxArchitecture(target.server, settingsStore.passwordOf)
        const base = projectRootOf(target, config.options?.cwd)
        const dir = posix.relative(base, executionPaths(target, '', config.options?.cwd, base).cwd)
        if (!await verify()) return signal.aborted ? cancelled() : unavailablePlan('构建前配置已变化。')
        snapshot.files.push(await buildGoArtifact({ workspace, dir, path: project.plan.artifact, build: goBuildSpec(config, profile), arch, spawnProcess: launch, signal }))
      }
      if (!await verify()) return signal.aborted ? cancelled() : unavailablePlan('交付前配置已变化。')
      const delivery = await deliverProject(target.server, settingsStore.passwordOf, snapshot, project.directories)
      if (!delivery.ok) return delivery
      if (!await verify().catch(() => false)) {
        releaseProject(delivery)
        return signal.aborted ? cancelled() : unavailablePlan('交付期间配置已变化。')
      }
      return { ok: true, delivery, project }
    } catch (error) { return signal.aborted ? cancelled() : unavailablePlan(error.code ? '无法读取运行文件，请核对目录、权限和本机工具。' : error.message) }
    finally { if (reservation) pendingProjects.delete(reservation) }
  }

  async function prepareRemote(workspace, admitted, signal) {
    const { target, plan, servers } = admitted
    const project = await projectMappings.plan(workspace, target, plan)
    if (!project.ok) return project
    signal.throwIfAborted()
    if (!project.mapping) return checkConnections(servers, signal)
    const { mapping, directories } = project
    const ready = await checkConnections(new Map([[target.targetId, { ...target, cwd: '/tmp' }]]))
    signal.throwIfAborted()
    if (!ready.ok) return ready
    let snapshot
    try { snapshot = await projectSnapshot(workspace, mapping.paths) }
    catch (error) { return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'project-unavailable', detail: error.message } }
    // 连接探测、读盘和传输期间，配置可能已被改绑。旧目标的清单仍有效并不代表新配置仍使用它。
    const current = async () => {
      if (shuttingDown || signal.aborted) return false
      const fresh = await admitConfig({ workspace, configId: admitted.config.configId })
      if (signal.aborted || !fresh.ok || fresh.destination !== admitted.destination) return false
      const checked = await projectMappings.plan(workspace, fresh.target, fresh.plan)
      return !shuttingDown && !signal.aborted && checked.ok && checked.mapping?.revision === mapping.revision
    }
    const changed = { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'project-unavailable', detail: '项目交付已取消或清单已更改，请重新运行。' }
    if (!await current()) return changed
    const delivery = await deliverProject(target.server, settingsStore.passwordOf, snapshot, directories)
    if (!delivery.ok) return delivery
    if (!await current().catch(() => false)) {
      releaseProject(delivery)
      return changed
    }
    return { ok: true, delivery, revision: mapping.revision }
  }

  async function checkConnections(servers, signal) {
    for (const target of servers.values()) {
      signal?.throwIfAborted()
      const probe = target.type === 'ssh' ? { direct: true, command: sshHostProbe(target.cwd) } : undefined
      const result = await probeServer(target.server ?? target, settingsStore.passwordOf, probe)
      if (!result.ok) return { ok: false, code: ERR.TARGET_UNAVAILABLE, reason: 'placeholder', detail: result.reason }
    }
    return { ok: true }
  }

  // 记录状态那一关(准入第 2 条)
  function admitRecordForStart(workspace, configId, evidence) {
    const pending = busyLogs.get(logKey(workspace, configId))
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
  function beginProbe({ runId }) {
    const generation = generationOf(runId)
    const binding = instances.get(runId)
    const probe = {
      current: () => generationOf(runId) === generation && store.byRunId(runId) !== null &&
        instances.get(runId) === binding && (!binding || binding.probe === probe),
    }
    if (binding) binding.probe = probe
    return probe
  }

  // 日志关闭与停止等待均可先发现退出；两个入口只认最后发起的承载核实。
  async function latestExitProbe(record, binding) {
    let probe = beginProbe(record)
    probe.exit = binding ? processes.carrierState(binding).catch(() => 'unknown') : 'clean'
    let carrier = await probe.exit
    // 退出回调不能早于新判定唤醒等待强停的调用方，否则会把仍在核实误判成超时。
    while (binding?.probe?.exit && binding.probe !== probe) {
      probe = binding.probe
      carrier = await probe.exit
    }
    return { probe, carrier }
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
      const pending = raceStop(deadline, probeOne(record, deadline - wallNow())).then(async result => {
        if (!probe.current()) return
        const observed = result === WALL ? { result: 'probe-failed', reason: 'probe-timeout' } : result
        await applyProbe(runId, observed)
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
    const step = prepareChildren.get(record.runId)
    if (step?.child) {
      const receipt = await raceMonotonic(timeoutMs, preparationExited(step))
      return receipt.settled && receipt.value ? { result: 'exited-carrier-clean', code: null } : { result: 'probe-failed', reason: '准备进程退出未确认' }
    }
    if (record.state === 'stop-unconfirmed-live' && record.localExitConfirmed === true && !isContainerRun(record.runId)) {
      return { result: 'exited-carrier-clean', code: null }
    }
    try {
      const exit = await processes.probeExit(record.runId, timeoutMs)
      if (exit.state === 'running') return { result: 'running' }
      if (exit.state === 'unknown') return { result: 'probe-failed', reason: exit.reason ?? 'probe-timeout' }
      const binding = instances.get(record.runId)
      if (binding?.stopReceipt) await binding.stopReceipt.promise
      const carrier = binding ? await processes.carrierState(binding) : 'clean'
      if (carrier === 'live') return { result: 'running' }
      const code = exit.code ?? binding?.exitCode
      if (carrier === 'dirty') return { result: 'exited-carrier-dirty', code }
      if (carrier !== 'clean') return { result: 'probe-failed', reason: CONNECTION_UNCONFIRMED }
      return { result: 'exited-carrier-clean', code }
    } catch {
      return { result: 'probe-failed', reason: CONNECTION_UNCONFIRMED }
    }
  }

  // 探测结果落到记录上。只允许单向推进:live→cleanup、任一未确认→已确认终态
  async function applyProbe(runId, { result, reason, code }) {
    await settleStopDecisions(instances.get(runId))
    const record = store.byRunId(runId)
    if (record === null) return
    if (abandoning.has(runId)) return
    if (isUnconfirmed(record.state) === false) return
    if (result === 'running') return
    if (result === 'probe-failed') {
      const detail = reason ?? CONNECTION_UNCONFIRMED
      const message = `探测失败:${detail}`
      const entries = record.history?.split(';') ?? []
      if (!entries.includes(detail) && !entries.includes(message)) {
        noteHistory(runId, message)
        if (recovered) changed(runId)
      }
      return
    }
    if (result === 'exited-carrier-dirty') {
      const next = store.toCarrierDirty(runId)
      if (next !== null && next.state !== record.state) changed(runId)
      return
    }
    const step = prepareChildren.get(runId)
    const next = step?.child
      ? store.replace({ ...applyTerminal(record, { state: step.phase === 'build' ? 'failed-build' : 'failed-beforeRun' }),
          failureStage: step.phase ?? '准备镜像', failureDetail: '准备步骤退出已确认，主命令未执行' })
      : store.promote(runId, exitFacts(runId, code))
    if (next === null) return
    if (next.state !== record.state) {
      noteInterrupted(runId, record.interruptedFrom)
      noteTerminalFailure(runId, next)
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
      // 退出回调已在核实承载时，不另起一个没有接续重启职责的探测覆盖它。
      const targets = store.probeable().filter(record => isUnconfirmed(record.state) || !instances.get(record.runId)?.probe?.exit)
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
        if (isUnconfirmed(record.state)) await applyProbe(item.runId, item)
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
    // 重启停止段由原实例的退出通知接续，唤醒不抢先终结重启事务。
    if (record.restartTransaction === 'stopping') return
    if (item.result === 'exited-carrier-dirty') {
      store.toCarrierDirty(runId)
      changed(runId)
      return
    }
    if (isUnconfirmed(record.state)) {
      await applyProbe(runId, item)
      return
    }
    await settleStopDecisions(instances.get(runId))
    const current = store.byRunId(runId)
    if (current === null || isConfirmedTerminal(current.state)) return
    if (isUnconfirmed(current.state)) {
      await applyProbe(runId, item)
      return
    }
    if (current.state !== 'running' && current.state !== 'stopping') return
    if (current.restartTransaction === 'stopping') return
    const next = store.toTerminal(runId, exitFacts(runId, item.code))
    bumpGeneration(runId)
    releaseInstance(runId)
    noteTerminalFailure(runId, next)
    if (next !== null) changed(runId)
    events.emit('terminal', next)
  }

  // 配置动作返回的「配置摘要」:第 12 节的 configuration 结构同一份形态
  const summaryDetailOf = (config) => ({
    configId: config.configId,
    label: config.label,
    command: config.command,
    ...(config.templateOverride && { templateOverride: true }),
    args: config.args ?? [],
    options: config.options ?? { cwd: null, env: {} },
    targetId: config.targetId ?? null,
    group: config.group ?? null,
    order: config.order ?? 0,
    hidden: config.hidden === true,
    hooks: config.hooks ?? [],
    sdkId: config.sdkId ?? null,
    sdkProfileId: config.sdkProfileId ?? null,
    sdkValues: config.sdkValues ?? {},
    ...(config.readiness && { readiness: config.readiness }),
  })

  // 只更新出队者和被前移的等待者。全部就位再通知，订阅者读到的是同一份队列。
  function refreshPositions(activeRunId) {
    const moved = []
    for (const { runId, queuePosition } of queue.positions({ activeRunId })) {
      const record = store.byRunId(runId)
      const queued = queuePosition !== null
      if (!record || (record.queuePosition === queuePosition && record.queued === queued)) continue
      store.update(runId, { queued, queuePosition })
      moved.push(runId)
    }
    for (const runId of moved) changed(runId)
    if (moved.length) events.emit('positions-changed')
  }

  // 配置适配器:工作区由调用方显式给(面板请求头解出或 Agent 会话解出)
  // 编辑器与面板、Agent 共用同一把工作区锁与同一份 txn epoch(r24 L698),
  const editor = createConfigEditor({
    settings: () => settingsStore.read(),
    projectMappings,
    orphanIds: workspace => new Set(store.byWorkspace(workspace).map(record => record.configId)),
    // 使用删除事务实际移除的配置，避免锁外预读与最终提交不一致。
    onDeleted: async (workspace, config) => {
      await projectPlans.remove(workspace, config.configId).catch(() => logger?.warn?.('[run-dashboard] 配置已删除，运行文件计划未清理，请检查宿主数据目录权限。'))
      const record = store.byWorkspace(workspace).find(item => item.configId === config.configId)
      if (!record) return
      store.update(record.runId, {
        configLabel: config.label ?? config.configId,
        group: config.group ?? null,
        order: config.order ?? null,
      })
      await store.persist()
    },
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
      const target = groups.find((item) => textsEqual(item.name, named.name)) ?? null
      if (target === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'name' }
      const nextGroups = groups.map((item) => (item === target ? { ...item, collapsed } : item))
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
      if (!groups.some((item) => textsEqual(item.name, named.name))) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'name' }
      if ((snapshot.configs ?? []).some((config) => textsEqual(config.group, named.name))) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'group-not-empty', parameter: 'name' }
      }
      const committed = await commit({ ledger: { ...snapshot.ledger, groups: groups.filter((item) => !textsEqual(item.name, named.name)) } })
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
      || new Set(groupOrders.map(item => normalizeName(item.name))).size !== groupOrders.length || orders.length + groupOrders.length === 0) {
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
      const names = new Set(snapshot.ledger.groups.map(item => normalizeName(item.name)))
      if (orders.some(item => !ids.has(item.configId))) return { ok: false, code: ERR.CONFIG_NOT_FOUND, parameter: 'orders' }
      if (orders.some(item => item.group != null && !names.has(normalizeName(item.group)))) {
        return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'group-not-found', parameter: 'group' }
      }
      const next = applyOrderBatch(snapshot.ledger, { orders, groupOrders })
      const units = buildUnits(next)
      const empty = new Set(units.filter(unit => unit.kind === 'group' && unit.members.length === 0).map(unit => normalizeName(unit.name)))
      if (groupOrders.some(item => !empty.has(normalizeName(item.name)))) {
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

  // 挡住 start 的那条记录(已有活动态,或未确认 live):命中即该配置此刻会被 run/conflict 拒绝。
  // stop-unconfirmed-cleanup 不阻止 start,所以它不算(r24 L899)
  function blockingRecordOf(record) {
    return record && record.state !== 'stop-unconfirmed-cleanup' && isActiveOrUnconfirmed(record.state) ? record : null
  }

  // ---- stop 的三分与阻塞 ----

  // 停止路径的三种结果:进程已确认退出且承载已清理 / 已退出但承载没清理完 / 没确认退出。
  // record 必须是「此刻」的记录:调用方在发信号之前拿到的旧快照里还是 running,
  // processStop 回来时记录已经被 stopGracefully 推进到终态,拿旧快照判会把这次调用错判成 alreadyStopped
  async function stopVerdict(runId, record, { code = null } = {}) {
    const generation = generationOf(runId)
    if (record === null) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: 'not-found' }
    if (isConfirmedTerminal(record.state)) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: record.state }
    if (isUnconfirmed(record.state)) return unconfirmedVerdict(record)
    if (record.state !== 'running' && record.state !== 'stopping') return reusedVerdict(record)
    const binding = instances.get(runId)
    if (binding?.stopReceipt) await binding.stopReceipt.promise
    await settleStopDecisions(binding)
    if (generationOf(runId) !== generation || instances.get(runId) !== binding) return reusedVerdict(store.byRunId(runId))
    const { probe, carrier } = await latestExitProbe(record, binding)
    const current = store.byRunId(runId)
    if (!probe.current()) return wallClockLive(runId, generation)
    if (isUnconfirmed(current.state)) return unconfirmedVerdict(current)
    if (carrier !== 'clean' && carrier !== 'dirty') {
      return unconfirmedLiveNow(runId, false, CONNECTION_UNCONFIRMED)
    }
    if (carrier === 'dirty') {
      const next = store.update(runId, { state: 'stop-unconfirmed-cleanup', queued: false, queuePosition: null, restartTransaction: null })
      if (next !== null) await commit(runId)
      return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP, reason: null }
    }
    // 承载已清理:按归属表落终态
    const next = store.toTerminal(runId, exitFacts(runId, code))
    noteTerminalFailure(runId, next)
    if (next !== null) {
      noteInterrupted(runId, record.interruptedFrom)
      bumpGeneration(runId)
      releaseInstance(runId)
      await commit(runId)
      events.emit('terminal', next)
    }
    return { outcome: STOP_OUTCOME.STOPPED, reason: null }
  }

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
    if (isUnconfirmed(current.state)) return unconfirmedVerdict(current)
    if (current.state !== 'running' && current.state !== 'stopping') return reusedVerdict(current)
    await settleLive(runId)
    return { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
  }

  // 墙钟先到的内部信号:不进入对外结果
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
      if (isUnconfirmed(record.state)) return unconfirmedVerdict(record)
      if (record.state !== 'running' && record.state !== 'stopping') return reusedVerdict(record)
      const monoLeft = deadlineMs - (monotonicNow() - startedAt)
      const wallLeft = deadline - nowWall()
      const left = Math.min(monoLeft, wallLeft)
      if (left <= 0) {
        // 到期这一刻按记录此刻的情况三分。到期时记录已经不在停止路径上的不再推进
        if (record.state !== 'running' && record.state !== 'stopping') return reusedVerdict(record)
        // 到期这一刻再看一眼进程:可能刚刚退出
        const exit = await processes.probeExit(runId, 0)
        const current = store.byRunId(runId)
        if (generationOf(runId) !== generation || !current) return reusedVerdict(current)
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
        return stopVerdict(runId, current, { code: exit.code })
      }
      const remaining = nextPoll - monotonicNow()
      if (remaining > 0) await delay(remaining, undefined, { ref: false })
    }
  }

  function unconfirmedVerdict(record) {
    const cleanup = record.state === 'stop-unconfirmed-cleanup'
    return { outcome: cleanup ? STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP : STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null }
  }

  // 只报告原实例的状态，绝不把后继者的信息混入旧回执。
  function reusedVerdict(record) {
    if (!record) return { outcome: STOP_OUTCOME.ALREADY_STOPPED, reason: 'not-found' }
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

  async function clearHistoryOf(record, expectedArchiveRunId) {
    const status = await previousRuns.init()
    if (!status.ok) return { ok: false, code: ERR.INTERNAL, reason: status.reason }
    const prior = previousRuns.of(record)
    if (expectedArchiveRunId !== undefined && (prior?.runId ?? null) !== expectedArchiveRunId) {
      return { ok: false, code: ERR.RUN_CLEAR_REJECTED, reason: 'archive-changed' }
    }
    if (!prior) return { ok: true }
    const result = await clearPrevious(prior)
    return result.code === ERR.RUN_NOT_FOUND ? { ok: true } : { ...result, runId: prior.runId }
  }

  // 清理或归档期间，即使记录已移除，也要保留这一配置的日志占用。
  const busyLogs = new Map()
  const abandoning = new Set()
  const logKey = (workspace, configId) => JSON.stringify([workspace, configId])

  async function clearRecord(runId, expectedArchiveRunId) {
    if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
    const record = store.byRunId(runId)
    if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
    const key = logKey(record.workspace, record.configId)
    if (!isConfirmedTerminal(record.state) || busyLogs.has(key)) {
      return { ok: false, code: ERR.RUN_CLEAR_REJECTED, reason: 'not-clearable', state: record.state }
    }
    busyLogs.set(key, record)
    try {
      const removed = await clearHistoryOf(record, expectedArchiveRunId)
      if (!removed.ok) return removed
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
      busyLogs.delete(key)
    }
  }

  // 没有归档编号时只能在原工作区补清已退役配置的历史，不能扩展到留下的活动实例。
  async function retryDeletedHistory(workspace, configId) {
    if (!workspaceStore?.transact) return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'directory-unreadable' })
    const result = await workspaceStore.transact(workspace, async ({ snapshot }) => {
      if (!snapshot.ok || !snapshot.retiredIds.includes(configId) || snapshot.configs.some(item => item.configId === configId)) {
        return { ok: false, code: ERR.RUN_CLEAR_REJECTED, reason: 'config-not-retired' }
      }
      const key = logKey(workspace, configId)
      if (busyLogs.has(key)) return { ok: false, code: ERR.RUN_CLEAR_REJECTED, reason: 'not-clearable' }
      const slot = { workspace, configId }
      busyLogs.set(key, slot)
      try { return await clearHistoryOf(slot) }
      finally { busyLogs.delete(key) }
    })
    return result.ok ? okResult({ configId }) : errorResult(result.code ?? ERR.CONFIG_CORRUPTED, deleteUndefined({ reason: result.reason }))
  }

  // 配置删除后的任务收尾:已确认终态的任务随配置一起移除,活动态与未确认态保留为孤儿
  async function clearFinishedTasksOfConfig(workspace, configId, deleted) {
    const current = store.byConfigId(configId, workspace)
    const finished = current && isConfirmedTerminal(current.state)
    const result = finished ? await clearRecord(current.runId) : await clearHistoryOf({ workspace, configId })
    if (result.ok) return deleted
    const runId = finished ? current.runId : result.runId
    const failure = deleteUndefined({ ...(runId ? { runId } : { configId }), code: result.code, reason: result.reason })
    return { ...deleted, cleanupFailures: [failure] }
  }

  async function recoverRun({ runId, configId }, workspace) {
    const target = runId ?? configId
    if ((runId === undefined) === (configId === undefined) || typeof target !== 'string' || !target.trim()) {
      return errorResult(ERR.RUN_INVALID, { parameter: 'id', reason: 'invalid-target' })
    }
    const missing = () => errorResult(ERR.RUN_NOT_FOUND, { hint: '用 scan（part=configs）和 list 核对当前记录。记录缺失不代表进程已退出，不要直接重跑。' })
    let original = runId !== undefined ? logRecords.byRunId(runId) : store.byConfigId(configId, workspace)
    if (original && original.workspace !== workspace) return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'workspace-mismatch' })
    if (original?.archived) return missing()
    const needsReceipt = original?.state === 'stop-unconfirmed-live' && !instances.has(original.runId) && !original.localExitConfirmed
    if (!original?.ephemeral && (!original || store.isCorrupted() || needsReceipt)) {
      const loaded = await store.restoreOne({ workspace, runId: original?.runId ?? runId, configId })
      if (!loaded.ok) return loaded
      original = loaded.record
      if (!original) return missing()
      if (loaded.needsReload) {
        await service.recoverIfReadable({ deferProbes: true })
        if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs' })
      }
      const current = store.byRunId(original.runId)
      if (!current || current.workspace !== workspace || current.configId !== original.configId) return missing()
      if (loaded.localExitConfirmed && current === original && !instances.has(current.runId) && current.state === 'stop-unconfirmed-live') {
        store.update(current.runId, { localExitConfirmed: true })
      }
      original = store.byRunId(current.runId)
      if (loaded.restored) {
        if (original.containerLogType) restoreContainerLog(original)
        if (original.targetType === 'local') await store.persist()
        changed(original.runId)
      }
    }
    // 固定第一次查到的身份，等待期间不得跟随同配置的新进程。
    const id = original.runId
    let observationLost = false
    if (original.ephemeral) {
      observationLost = await onceRunner.recover(id)
    } else {
      const handle = processes.handleOf(id)
      processes.retryObservation(id)
      if (isUnconfirmed(original.state)) {
        await probeRecords([original])
      } else if (handle?.commandExit) {
        const deadline = wallNow() + PROBE_BATCH_BOUND_MS
        const exit = await processes.probeExit(id, PROBE_BATCH_BOUND_MS)
        observationLost = exit.state === 'unknown'
        // 普通退出由原回调收尾，不能抢先结算或打断重启事务。
        if (handle.finishing) observationLost = await raceStop(deadline, handle.finishing) === WALL
      }
      observationLost ||= handle?.probeResult?.reason === 'probe-error' || (!handle && !instances.has(id) && !isPreparing(original.state))
      if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs' })
      if (store.isStale()) return errorResult(ERR.INTERNAL, { reason: WRITE_FAILED })
    }
    const current = logRecords.byRunId(id)
    if (!current || current.workspace !== workspace || current.configId !== original.configId) return missing()
    return recoveryReport(current, observationLost)
  }

  const service = {
    events,
    store,
    removedAsCleared,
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
      return probeServer(server, item => draft.password ?? settingsStore.passwordOf(item), { direct })
    },
    saveDockerServer: (server, options) => settingsStore.saveDockerServer(server, options),
    // 编辑环境不会转移旧进程，停止和复核旧实例仍需要原服务器的凭据。
    removeDockerServer: serverId => settingsStore.removeDockerServer(serverId, () => {
      for (const [runId, binding] of instances) {
        if (isConfirmedTerminal(store.byRunId(runId)?.state)) continue
        if (binding.target.serverId === serverId || binding.stepServers?.includes(serverId)) return true
      }
      return false
    }),
    async testSdk({ sdkId } = {}) {
      const result = await settingsStore.read()
      if (!result.ok) return { ok: false, reason: 'settings-corrupted' }
      return probeSdk({ settings: result.settings, sdkId, launch, processes, stopCarrier, signal: probeLifetime.signal })
    },
    // 只查找目录，执行版本命令必须经用户主动测试。
    async detectLocalSdks({ type } = {}) {
      if (typeof type !== 'string' || type.trim() === '' || type === 'generic') return { ok: true, items: [] }
      const result = await settingsStore.read()
      if (!result.ok) return { ok: false, reason: 'settings-corrupted' }
      const profile = sdkProfileOf(result.settings, type.trim())
      if (!profile) return { ok: true, items: [] }
      const items = await scanLocalSdks({ type: type.trim(), profile })
      return { ok: true, items }
    },
    async listSdkProfiles() {
      const result = await settingsStore.read()
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.settings.sdkProfiles) } : { ...result, field: 'settings' }
    },
    async saveSdkProfile(profile, base) {
      const result = await settingsStore.upsertSdkProfile(profile, base)
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.sdkProfiles) } : result
    },
    async removeSdkProfile(profileId) {
      const result = await settingsStore.removeSdkProfile(profileId)
      return result.ok ? { ok: true, sdkProfiles: sdkCatalog(result.sdkProfiles) } : result
    },
    openConfigEditor: (args = {}) => editor.openEditor({ workspace: args.workspace ?? null }),
    async projectMapping(args) {
      if (args.configId !== undefined) {
        if (!args.workspace || !validateConfigId(args.configId).ok) return unavailablePlan('请先保存运行配置。')
        const context = await admitConfig(args)
        if (!context.ok) return unavailablePlan(`运行配置不可用：${context.reason ?? context.code}`)
        if (args.targetId !== context.target.targetId) return unavailablePlan('目标已变化，请保存并重新打开运行配置。')
        return projectPlans.edit(args.workspace, context, args)
      }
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
    saveConfigEditor: args => editor.saveConfiguration(args),
    scanConfigProjects: ({ workspace, options } = {}) => editor.scanProjects({ workspace, options }),
    importConfigSuggestions: ({ workspace, keys } = {}) => editor.importScan({ workspace, keys }),
    duplicateConfigEditor: ({ workspace, configId, label, expectedRevision, base }) =>
      editor.duplicateConfiguration({ workspace, configId, label, expectedRevision, base }),
    async deleteConfigEditor({ workspace, configId, expectedRevision, base }) {
      const result = await editor.deleteConfiguration({ workspace, configId, expectedRevision, base })
      if (result.ok === false) return result
      return clearFinishedTasksOfConfig(workspace, configId, result)
    },
    rebuildTasksFile: ({ workspace, confirm }) => editor.rebuildTasks({ workspace, confirm }),

    // 初始化:读盘 → 两步回灌(落盘态改成 live / 准备中的删除 → 一次 5 秒探测)→ 落盘。
    // 两步在同一流程里完成,中间态不发状态帧
    async init() {
      await onceFiles.init()
      if (!(await previousRuns.init()).ok) logger?.warn?.('[run-dashboard] 无法读取上次运行，当前运行仍可使用。')
      const loaded = await store.load()
      if (loaded.ok === false) return { ok: false, reason: ERR.STORE_CORRUPTED }
      await this.recover()
      return { ok: true }
    },

    // 运行记录恢复可读之后的第一次读取做内存对磁盘的校正(需求 r24 L82:面板重新加载的同一规则,
    // Agent 的 list 和 run.recover 都可触发)。链式串行,避免两次并发校正互相覆盖;
    // 校正内部任何异常都吞成「这次没校正」,不往调用方抛——list 的返回形状不因它变化。
    // 校正是「修好之后按内存追认」:被内存覆盖或新追加的记录逐条补发状态帧,被抹掉的删除不发帧;
    // 只有从磁盘新发现的实例需要恢复归属。绝不重置本进程持有的队列和活动记录。
    recoverChain: null,
    recoverIfReadable({ deferProbes = false } = {}) {
      const step = async () => {
        try {
          if (store.isCorrupted() === false) return { ok: false, skipped: true }
          const reloaded = await store.reload()
          if (reloaded.ok === false) return { ok: false, skipped: false }
          const result = await this.recover(reloaded.owned, { deferProbes })
          if (!result.ok) return { ok: false, skipped: false, reason: result.reason }
          for (const runId of reloaded.changed) {
            if (store.byRunId(runId) !== null) publishState(runId)
          }
          return { ok: true, changed: reloaded.changed.length, erased: reloaded.erased.length }
        } catch {
          return { ok: false, skipped: false }
        }
      }
      this.recoverChain = (this.recoverChain ?? Promise.resolve()).then(step, step)
      return this.recoverChain
    },

    async recover(owned = new Set(), { deferProbes = false } = {}) {
      store.restoreAfterHostRestart(owned)
      // 只有启动时冻结的归属能决定旧日志位置；当前配置可能已改绑。
      for (const record of store.all()) {
        if (!owned.has(record.runId) && record.containerLogType) restoreContainerLog(record)
      }
      // 崩溃时刚转成 live 与卸载时已落盘的未确认记录只探测一次。
      const unconfirmed = store.unconfirmed().filter(row => !owned.has(row.runId))
      if (!deferProbes && unconfirmed.length > 0) await probeRecords(unconfirmed)
      const result = await store.persist()
      if (!recovered) sleepDetector.start()
      recovered = true
      return result
    },

    // Agent `list` 每项恰好十八个字段 + 派生 logPath(r24 L760);只落盘、只在面板详情区展示的
    // 字段(SUMMARY_OMIT_FIELDS)不进 Agent 面的摘要
    listEntries(workspace = null) {
      return store.summaries()
        .filter((summary) => workspace === null || summary.workspace === workspace)
        .concat(workspace === null ? [] : onceTasks.unconfirmed(workspace))
        .map((summary) => {
          const out = { ...summary }
          for (const field of LIST_OMIT_FIELDS) delete out[field]
          return withPrevious(out)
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

    // 手动执行命令时用的 PID:只给本机仍在管理的进程;远程与容器客户端进程的 PID 不代表目标进程
    async pidOf(runId) {
      const binding = instances.get(runId)
      if (!binding || binding.target.type !== 'local') return { ok: false }
      const pid = await processes.pidOf(runId)
      return Number.isInteger(pid) && pid > 0 ? { ok: true, pid } : { ok: false }
    },

    // 浏览器侧运行记录快照:只读落盘状态,不触发未确认记录探测(那是 Agent `list` 的行为)。
    // 运行记录损坏时给结构化错误,reason 区分 config-duplicate 与 store/corrupted(r24 L88)。
    // 损坏那一刻先在后台触发一次恢复校正(r24 L82 的同一规则,面板的「重新加载工作区」重新
    // fetch /runs 时就吃到它),本次仍按损坏返回;修好之后的下一次 /runs 即为正常快照
    runsState() {
      if (store.isCorrupted() === true) void this.recoverIfReadable()
      const state = store.runsState()
      if (state.ok === false) return { ok: false, reason: state.reason, detail: state.detail ?? null, path: runsPathOf(dataDir) }
      return {
        ok: true,
        runs: state.runs.map((record) => withPrevious(recordSummary(record, { logPath: logPathForRecord(record) }))),
        droppedCount: state.droppedCount ?? 0,
        // 包括远端容器，客户端输出均由宿主日志写入器保存。
        remoteLogRunIds: [],
      }
    },

    // 面板展开:只探测已加载工作区的未确认记录
    async probeWorkspace(workspace) {
      await probeRecords(store.unconfirmed().filter((record) => record.workspace === workspace))
      return this.listEntries()
    },

    recordOf: logRecords.byRunId,

    // start:准入 → 前探测 → 新建/复用记录 → 排队
    async start({ configId, workspace, onAccepted, waitForLaunch = true, signal }) {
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
      const ready = await prepareFiles(workspace, admitted, signal)
      if (!ready.ok) return ready
      const conflict = admitRecordForStart(workspace, configId, evidence)
      if (!conflict.ok) {
        releaseProject(ready.delivery)
        return conflict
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
        ? store.replaceInstance(existing.runId)
        : store.create({ configId, workspace })
      bumpGeneration(record.runId)
      if (admittedFromCleanup === true) {
        // 整体覆盖:reuse 已把 history 清空,这里按这一轮的残留写入
        store.update(record.runId, { history: `清理未确认,实例标识 ${admittedInstance ?? '未知'}` })
      }
      // 卸载可能和首次落盘或日志复制交错，提交前仍由旧记录拥有这一槽位。
      if (existing) pendingReuse.set(record.runId, existing)
      // 创建记录是一次落盘:写不进就不启动,记录删除、cancelled 终结帧、start 返回 internal
      const created = await gateWrite()
      if (created === false) {
        pendingReuse.delete(record.runId)
        releaseProject(ready?.delivery)
        failTransaction(record.runId, { reason: WRITE_FAILED })
        if (existing) store.replace(existing)
        noteHistory(existing?.runId ?? record.runId, START_WRITE_FAILED_NOTE)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      if (shuttingDown || store.byRunId(record.runId) === null) {
        pendingReuse.delete(record.runId)
        releaseProject(ready?.delivery)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      // 对已结束实例，归档索引替换是不可逆的受理边界。在此之前撤销请求，保留两轮原记录。
      let rejected
      const canCommit = () => {
        if (shuttingDown || signal?.aborted) rejected = unavailablePlan('启动已取消。')
        else if (!canSpawn()) rejected = subprocessUnavailable()
        return !rejected
      }
      const publish = () => {
        if (!canCommit()) return false
        pendingReuse.delete(record.runId)
        return true
      }
      const archived = canCommit() && (!existing || await archiveBeforeQueue(record, existing, { source: existing, canCommit: publish }))
      pendingReuse.delete(record.runId)
      if (rejected) {
        releaseProject(ready?.delivery)
        if (store.byRunId(record.runId)) {
          store.remove(record.runId, 'cancelled')
          if (existing) store.replace(existing)
          await store.persist()
        }
        return rejected
      }
      if (existing) retireInstance(existing.runId, record.runId)
      if (shuttingDown || !store.byRunId(record.runId)) {
        releaseProject(ready.delivery)
        return unavailablePlan('启动已取消。')
      }
      if (!archived) {
        releaseProject(ready.delivery)
        const failed = store.byRunId(record.runId)
        onAccepted?.()
        return { ok: true, runId: failed.runId, configId, state: failed.state, queued: false,
          queuePosition: null, runSeq: failed.runSeq, cleared: failed.cleared }
      }
      admittedDestinations.set(record.runId, { ...ready, recheck: !queue.isIdle() || !queue.isEmpty() })
      const position = queue.enqueue(record.runId)
      const queued = store.update(record.runId, { queued: true, queuePosition: position })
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
      // 面板收到受理结果即可操作停止；不能等一段可能耗时很久的构建跑完才回包。
      const launching = pump()
      if (waitForLaunch) await launching
      return { ok: true, ...accepted }
    },

    /**
     * stop:第 12 节那张表逐格照做。返回 { ok, outcome, reason, detail?, state }。
     * 阻塞上界 60 秒,与强制停止自己的上界谁先到期谁生效。
     */
    async stop({ runId, force = false }) {
      if (onceTasks.byRunId(runId)) return onceRunner.stop({ runId, force })
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      // 调用级墙钟从入口起算:任何目标的单次停止都不越过 60 秒或更短的单调阶梯
      const deadline = nowWall() + stopBlockBoundMs
      const generation = generationOf(runId)
      const original = store.byRunId(runId)
      const superseded = () => generationOf(runId) !== generation || !store.byRunId(runId)
      const restartStopping = original?.state === 'stopping' && original.restartTransaction === 'stopping'
      const finish = (verdict) => {
        const current = store.byRunId(runId)
        if (superseded()) {
          const sameExit = generationOf(runId) === generation + 1 && current && isConfirmedTerminal(current.state)
          if (!sameExit) return { ok: true, ...reusedVerdict(current), state: current?.state ?? null }
          verdict = { outcome: STOP_OUTCOME.STOPPED, reason: null }
        }
        return { ok: true, ...finalizeStopVerdict(runId, verdict, restartStopping) }
      }
      {
        const record = original
        if (record === null) return { ok: false, code: ERR.RUN_NOT_FOUND }
        if (isConfirmedTerminal(record.state)) {
          return { ok: true, ...reusedVerdict(record) }
        }
        // 排队中:取消排队,记录删除。普通启动与重启准备段一样发 cancelled 终结帧
        if (record.state === 'queued' || record.state === 'restarting') {
          const wasRestart = record.restartTransaction === 'preparing'
          const before = record.state
          if (before === 'restarting' && (queue.activeRunId() === runId || instances.has(runId))) {
            // 正在执行准备步骤:按取消准备处理(先终止当前步骤再删记录),名额随事务释放
            const cancelled = await interruptPreparing(runId)
            if (!cancelled.terminated) return cancelled.result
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
        // 终止未确认时保留记录和重试入口。
        if (record.state === 'building' || record.state === 'starting') {
          const cancelled = await interruptPreparing(runId)
          if (!cancelled.terminated) return cancelled.result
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
          void retryLive(runId)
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
          const forced = await raceStop(deadline, processes.forceStop(runId, { userStop: true }))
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
      // 冷开未读过的日志没有内存水位。无法确定长度时保留原记录，不能把未知长度封成空文件。
      if (record.cleared && logWindows.endOf(record) == null) {
        const file = await checkLogTarget(logPathForRecord(record)).catch(() => null)
        const current = store.byRunId(runId)
        if (current?.state !== 'stop-unconfirmed-live' || current.runSeq !== record.runSeq) {
          return { ok: false, code: ERR.RUN_ABANDON_REJECTED, reason: 'not-unconfirmed-live', state: current?.state }
        }
        if (!file) return { ok: false, code: ERR.RUN_ABANDON_REJECTED, reason: 'log-unreadable', state: current.state }
        store.update(runId, { logEndByte: logWindows.endOf(current) ?? Number(file.size) })
      }
      // 撤销旧探测、停止接收新输出；排队写入与对应的输出帧必须先于终结帧和封存水位。
      if (abandoning.has(runId)) return { ok: false, code: ERR.RUN_ABANDON_REJECTED, reason: 'abandon-in-progress', state: record.state }
      abandoning.add(runId)
      bumpGeneration(runId)
      prepareChildren.delete(runId)
      const instance = instanceOf(runId)
      instances.delete(runId)
      try { await processes.abandon(runId) } finally { abandoning.delete(runId) }
      // 先发 abandoned 终结帧(这一代的输出到此为止),落 failed-exit 后再发状态帧
      publishEnd(runId, 'abandoned')
      noteHistory(runId, `${ABANDON_NOTE};实例标识 ${instance ?? '未知'}`)
      const next = store.abandon(runId)
      if (next !== null) {
        store.update(runId, { failureStage: '退出', failureDetail: ABANDON_DETAIL })
      }
      if (next !== null) changed(runId)
      await store.persist()
      return { ok: true, runId, state: next?.state ?? null, failureMark: next?.failureMark ?? null }
    },

    // 清理记录(已确认终态):只发终结帧,不发状态帧
    async clear(runId, { expectedArchiveRunId } = {}) {
      if (onceTasks.byRunId(runId)) return onceTasks.clear(runId)
      const prior = previousRuns.byRunId(runId)
      if (prior) return clearPrevious(prior)
      return clearRecord(runId, expectedArchiveRunId)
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
    async restart(runId, { workspace = null, panelCancel = false, onAccepted, signal } = {}) {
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
      const sameInstance = () => !shuttingDown && handle && !handle.commandExit && processes.handleOf(runId) === handle &&
        generationOf(runId) === generation && store.byRunId(runId)?.state === 'running' && !processes.isStoppingByForce(runId)
      const changedRun = () => ({ ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: store.byRunId(runId)?.state ?? null, reason: 'run-changed' })
      if (handle?.commandExit) return changedRun()
      const admitted = await admitConfig({ workspace: record.workspace, configId: record.configId })
      if (admitted.ok === false) return admitted
      if (!sameInstance()) return changedRun()
      const ready = await prepareFiles(record.workspace, admitted, signal)
      if (!ready.ok) return ready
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
      const saved = await store.persist(undefined, { runId, patch })
      if (!saved.ok) {
        releaseProject(ready?.delivery)
        return { ok: false, code: ERR.INTERNAL, reason: WRITE_FAILED_DETAIL }
      }
      if (signal?.aborted || !sameInstance() || !canSpawn()) {
        const rejected = signal?.aborted ? unavailablePlan('重启已取消。') : sameInstance() ? subprocessUnavailable() : changedRun()
        releaseProject(ready?.delivery)
        await store.persist()
        return rejected
      }
      store.update(runId, patch)
      bumpGeneration(runId)
      const successor = newRunId()
      admittedDestinations.set(runId, { ...ready, successor, recheck: true })
      changed(runId)
      onAccepted?.()
      // 停止段:与普通停止走同一套状态机,只是面板按钮的含义不同
      const accepted = store.byRunId(runId) ?? record
      const graceful = await processes.stopGracefully(runId)
      if (!graceful.ok && processes.handleOf(runId) === handle && store.byRunId(runId)?.state === 'stopping') {
        // 优雅停止发不出去:当场落 live,重启意图随事务作废
        await unconfirmedLiveNow(runId, true)
        return { ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: 'stop-unconfirmed-live', reason: 'stop-unconfirmed' }
      }
      if (admittedDestinations.get(runId)?.successor !== successor && !store.byRunId(successor)) {
        return { ok: false, code: ERR.RUN_NOT_RESTARTABLE, state: store.byRunId(runId)?.state ?? null, reason: RESTART_CANCELLED }
      }
      // 停止段不阻塞调用方:旧实例退出后由 finishRun 把记录推进到准备段并排进 FIFO
      return {
        ok: true,
        runId: successor,
        previousRunId: runId,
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

    preparingSnapshot() {
      return { ok: true, preparing: preparingOf(store.byRunId(queue.activeRunId())) }
    },

    // 保存一条配置:写账本 + 更新 tasks.json 的任务块。校验顺序按第 12 节那条链路
    async saveConfig({ workspace, configuration, expectedRevision, defaultGroupForCreate = null, validateSdkValues }) {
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
        validateSdkValues,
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
    // 参数的类型、下限与组合错误在两个入口共享校验。
    // Agent 面在 tool.mjs 已经过一遍,HTTP 面(面板读日志)直接调进来,必须自己再判一次。
    async readRunDisplay(runId) {
      if (store.isCorrupted()) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      const record = store.byRunId(runId)
      if (!record) return { ok: false, code: 'run/not-found' }
      const loaded = await loadWorkspaceConfig(record.workspace)
      if (!loaded.ok) return { ok: false, code: loaded.corrupted ? ERR.CONFIG_CORRUPTED : ERR.WORKSPACE_UNAVAILABLE, reason: loaded.reason }
      const config = loaded.configs.find(item => item.configId === record.configId)
      if (!config) return { ok: true, config: null }
      const { configId, label, group = null, order, hidden = false } = config
      return { ok: true, config: { configId, label, group, order, hidden } }
    },

    async readLog(args = {}) {
      const { runId, afterByte, beforeLine, runSeq } = args
      const invalid = validateLogArgs(args)
      if (invalid !== null) return { ok: false, code: invalid.code, parameter: invalid.parameter }
      const hasBefore = 'beforeLine' in args && args.beforeLine !== undefined
      const hasAfter = 'afterByte' in args && args.afterByte !== undefined
      // 一次性命令不依赖持久运行库，损坏期间仍能读日志和清理。
      if (store.isCorrupted() && !onceTasks.byRunId(runId)) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'runs', path: runsPathOf(dataDir) }
      // 2. 记录不存在:被清理返回 log/deleted,因取消或中断被删除返回 run/not-found
      const record = logRecords.byRunId(runId)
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
              knownLines: info.totalLines,
              windowStart: info.windowStartByte,
              windowLine: info.windowStartLine,
              handle,
            })
          : hasAfter
            ? await readAfterByte(info.file, { afterByte, limitLines, at: info.total, knownLines: info.totalLines, windowStart: info.windowStartByte, handle })
            : await readTailPage(info.file, { limitLines, at: info.total, knownLines: info.totalLines, handle })
        return info
      })
      if (!logRecords.byRunId(runId)) return {ok:false, code:removedAsCleared(runId) ? 'log/deleted' : ERR.RUN_NOT_FOUND}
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
          const { runId } = record
          if (prepareChildren.has(runId) || processes.handleOf(runId)) {
            store.update(runId, { state: 'stop-unconfirmed-live', restartTransaction: null, queued: false, queuePosition: null })
            pending.push(stopPreparation(runId).then(async stopped => {
              if (!stopped || processes.handleOf(runId)) return
              store.remove(runId, 'host-interrupted')
              gone(runId, 'interrupted')
              await store.persist()
            }))
          } else {
            store.remove(runId, 'host-interrupted')
            const previous = pendingReuse.get(runId)
            if (previous) store.replace(previous)
            gone(runId, 'interrupted')
          }
        }
      }
      queue.clear()
      for (const runId of admittedDestinations.keys()) discardAdmission(runId)
      // 冻结中断态即开始落盘，不让慢进程拖住它。停机结果不能改判这批记录。
      await Promise.all([processes.stopAll(), ...pending, this.closeFrames(), onceTasks.close(), store.persist()])
      await Promise.allSettled([...pendingDrops, previousRuns.flush()])
    },

    // 配置编辑器(第 3 节):面板内部的调用。工作区由请求头解出,与 Agent 面同一套适配器
    async openEditor({ workspace }) {
      return editor.openEditor({ workspace })
    },
    async recheckEditor({ workspace, base }) {
      return editor.recheck({ workspace, base })
    },

    // 面板专用快照；Agent 的 log.search 独立持有快照。
    searchRunId: snapshotId => deepSearch?.runIdOf?.(snapshotId),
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
        const record = logRecords.byRunId(runId)
        if (record !== null && record.workspace !== workspace) {
          return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'workspace-mismatch' })
        }
        return null
      }
      switch (action) {
        case 'run.recover': {
          const workspace = workspaceOf()
          if (workspace === null) return workspaceError()
          if (shuttingDown) return errorResult(ERR.INTERNAL, { reason: 'shutting-down' })
          return recoverRun(args, workspace)
        }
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
                ...taskDiagnostic(scanned),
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
          // 第 8 节 L698),一次拿齐配置、分组、未归属任务与损坏原因。
          // 装配方没接这个来源时,退回锁内读取,形状与 Agent 面一致
          const scanned = await scanWorkspace(workspace)
          const snapshot = scanned?.ok === true
            ? { ...scanned, ...onceTasks.overlay(workspace, scanned.configs ?? [], scanned.groups ?? []) }
            : scanned
          const records = store.byWorkspace(workspace)
          const current = new Map()
          const runs = records.map((record) => {
            // scan.runs 与 list 的单条记录同构,但不含 interruptedFrom(它只在 list 里给),
            // 也不带只属于 list 的派生字段 logPath(r24 L760、L900)
            const full = recordForSummary(record, { logPath: logPathForRecord(record) })
            current.set(record.configId, { runId: record.runId, state: full.state, abandoned: wasAbandoned(record) })
            const { logPath, interruptedFrom, ...rest } = full
            void logPath
            void interruptedFrom
            return rest
          })
          // 内部写入进行中被判定为「正在写入」:整条 scan 按 internal 报,不给出半截结果
          if (snapshot.ok === false && snapshot.code === 'internal') {
            return errorResult(ERR.INTERNAL, { reason: snapshot.reason ?? 'workspace-busy' })
          }
          if (snapshot.ok === false) {
            const corruptedReasons = snapshot.reason ? [snapshot.reason] : []
            const full = {
              corrupted: true,
              reason: corruptedReasons[0] ?? snapshot.reason ?? null,
              ...taskDiagnostic(snapshot),
              corruptedReasons,
              revision: null,
              // 任务文件解析得出时照常给未归属任务,解析不了时给空数组
              unownedTasks: snapshot.tasksOk === true ? [...(snapshot.tasksLabels ?? [])] : [],
              groups: [],
              configs: [],
              runs,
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
            revision: snapshot.agentRevision ?? snapshot.revision,
            unownedTasks: unowned,
            groups: snapshot.groups ?? [],
            configs: (snapshot.configs ?? []).map((config) => {
              // configs 每条只有这五个键(r24 L860):其余字段由调用方按 configId 去别处取
              const blocked = blockingRecordOf(current.get(config.configId))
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
                ...(config.ephemeral ? { runId: config.onceRun.runId, state: config.onceRun.state } : {}),
                // run-active 时附上挡住 start 的那条记录:面板据此指到具体一次运行
                ...(reason === 'run-active' ? { runId: blocked.runId, state: blocked.state } : {}),
              }
            }),
            runs,
            ...(snapshot.settingsCorrupted === true ? { settingsCorrupted: true } : {}),
          }
          return args.part === undefined
            ? okResult(full)
            : scanPartResultOf({ full, snapshot, args, current })
        }
        case 'run.inspect':
        case 'wait': {
          const workspace = workspaceOf()
          if (!workspace) return workspaceError()
          const row = logRecords.byRunId(args.runId)
          if (store.isCorrupted() && !row?.ephemeral) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs' })
          if (row && row.workspace !== workspace) return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'workspace-mismatch' })
          if (action === 'wait') {
            if (row?.archived) return errorResult(ERR.RUN_INVALID, { reason: 'read-only-history', parameter: 'id' })
            return readiness.wait({ until: 'running', ...args, workspace, signal: context.signal })
          }
          if (!row) return errorResult(ERR.RUN_NOT_FOUND)
          const summary = recordSummary(row, { logPath: logPathForRecord(row) })
          const nextAction = isUnconfirmed(row.state) ? 'run.recover' : row.archived || row.ephemeral ? 'log'
            : wasAbandoned(row) ? null : isConfirmedTerminal(row.state) ? 'config.check' : 'log'
          return okResult({ ...withPrevious(summary), nextAction })
        }
        case 'start': {
          const workspace = workspaceOf()
          if (store.isCorrupted()) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (workspace === null) return workspaceError()
          const result = await this.start({ configId: args.configId, workspace, onAccepted: context.onAccepted, waitForLaunch: context.waitForLaunch, signal: context.signal })
          if (result.ok === false) {
            if (result.reason === 'subprocess-unavailable') return result
            return errorResult(result.code, {
              ...admissionError(result),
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
          return onceRunner.run({ workspace, configuration: args.configuration, onStarted: context.onAccepted, signal: context.signal })
        }
        case 'stop': {
          if (store.isCorrupted() && !onceTasks.byRunId(args.runId)) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          const scopedError = scopedRunIdError(args.runId)
          if (scopedError !== null) return scopedError
          const result = await this.stop({ runId: args.runId, force: args.force === true })
          if (result.ok === false) return errorResult(result.code)
          const record = logRecords.byRunId(args.runId)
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
          const result = await this.restart(args.runId, { workspace, onAccepted: context.onAccepted, signal: context.signal })
          if (result.ok === false) {
            if (result.reason === 'subprocess-unavailable') return result
            return errorResult(result.code, admissionError(result))
          }
          return result
        }
        case 'log.search': {
          const workspace = workspaceOf()
          if (!workspace || !context.sessionId) return workspaceError()
          const check = () => {
            const record = logRecords.byRunId(args.runId)
            if (store.isCorrupted() && !record?.ephemeral) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs' })
            if (!record) return errorResult(removedAsCleared(args.runId) ? 'log/deleted' : ERR.RUN_NOT_FOUND)
            if (record.workspace !== workspace) return errorResult(ERR.WORKSPACE_UNAVAILABLE, { reason: 'workspace-mismatch' })
            return null
          }
          const denied = check()
          if (denied) return denied
          const result = await agentSearch.search(args, context)
          return check() ?? result
        }
        case 'log': {
          if (workspaceScoped) {
            if (store.isCorrupted() && !onceTasks.byRunId(args.runId)) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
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
          if (store.isCorrupted() && !onceTasks.byRunId(args.runId)) return errorResult(ERR.STORE_CORRUPTED, { store: 'runs', path: runsPathOf(dataDir) })
          if (args.configId !== undefined) {
            if (args.runId !== undefined || typeof args.configId !== 'string' || !args.configId.trim()) return errorResult(ERR.RUN_INVALID, { parameter: 'id' })
            if (!workspaceOf()) return workspaceError()
            if (args.confirm !== true) return errorResult(ERR.RUN_CLEAR_REJECTED, { reason: 'confirm-required' })
            return retryDeletedHistory(workspaceOf(), args.configId)
          }
          const scopedError = scopedRunIdError(args.runId)
          if (scopedError !== null) return scopedError
          if (args.confirm !== true) {
            return errorResult(ERR.RUN_CLEAR_REJECTED, { reason: 'confirm-required' })
          }
          const result = await this.clear(args.runId)
          if (result.ok === false) {
            return errorResult(result.code, deleteUndefined({ reason: result.reason, state: result.state }))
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
        case 'config.get': {
          const workspace = workspaceOf()
          if (!workspace) return workspaceError()
          const snapshot = await scanWorkspace(workspace)
          if (!snapshot.ok) return errorResult(snapshot.corrupted ? ERR.CONFIG_CORRUPTED : ERR.WORKSPACE_UNAVAILABLE, { reason: snapshot.reason, ...taskDiagnostic(snapshot) })
          const config = snapshot.configs.find(item => item.configId === args.configId && !item.ephemeral)
          if (!config) return errorResult(ERR.CONFIG_NOT_FOUND)
          return okResult({ config: agentConfig(summaryDetailOf(config)), revision: snapshot.agentRevision ?? snapshot.revision })
        }
        case 'config.check': {
          const workspace = workspaceOf()
          if (!workspace) return workspaceError()
          const admitted = await admitConfig({ workspace, configId: args.configId })
          if (!admitted.ok) return errorResult(admitted.code, admissionError(admitted))
          return checkFiles(workspace, admitted)
        }
        case 'config.plan':
        case 'config.reinit': {
          const workspace = workspaceOf()
          if (!workspace) return workspaceError()
          const context = await admitConfig({ workspace, configId: args.configId })
          if (!context.ok) return errorResult(context.code, { reason: context.reason })
          const result = await projectPlans.edit(workspace, context, { action: action === 'config.plan' ? 'read' : 'reinit' })
          if (!result.ok || !result.plan) return result
          const { strategy, root, paths, artifact, init, bytes, stale, force } = result.plan
          return okResult({ plan: deleteUndefined({ strategy, root, paths, artifact, bytes, stale, force, init: deleteUndefined({ policy: init.policy, watch: init.watch }) }) })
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
            validateSdkValues(draft, settings) {
              if (!Object.hasOwn(args.configuration, 'sdkValues')) return
              const profile = sdkProfileOf(settings, draft.sdkProfileId)
              if (!profile && draft.sdkProfileId) return // 沿用模板缺失错误。
              const result = validateSdkValues(profile, args.configuration.sdkValues)
              if (!result.ok) return { ok: false, code: ERR.CONFIG_INVALID, parameter: `data.${result.field}`, reason: result.reason }
            },
          })
          if (result.ok === false) {
            const extra = {
              ...rollbackDetails(result),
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
          return okResult({ config: agentConfig(result.config), revision: result.revision })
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
            return errorResult(result.code, deleteUndefined({ ...rollbackDetails(result), ...taskDiagnostic(result), revision: result.revision, reason: result.reason, store: result.store }))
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
              ...rollbackDetails(result),
              ...taskDiagnostic(result),
              reason: result.reason,
              revision: result.revision,
              parameter: result.parameter,
              store: result.store,
              label: result.label,
            }
            deleteUndefined(extra)
            return errorResult(result.code, extra)
          }
          return okResult({ config: agentConfig(result.config), revision: result.revision })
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
          if (args.localOnly && args.engine !== undefined) {
            const engine = await probeLocalEngine({ run: inspectEnvironment, engine: args.engine, distro: args.distro })
            return okResult({ engine })
          }
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })

          const remoteTargets = args.localOnly ? [] : environmentTargetsOf(loaded.settings).filter(item => ['docker-remote', 'ssh'].includes(item.type))
          const probeRemote = page => probeRemotePage(page, target => {
            const bound = resolveConfigTarget(loaded.settings, target)
            return bound.ok ? probeServer(bound.target.server ?? target, settingsStore.passwordOf, { direct: target.type === 'ssh' }) : { ok: false }
          })
          if (args.section === undefined) {
            const local = await localEnvironments({ run: inspectEnvironment })
            const { items: remote } = await probeRemote({ items: remoteTargets })
            return okResult({ ...local, remote })
          }

          const section = args.section
          if (section === 'targets') {
            const items = environmentTargetsOf(loaded.settings).map(({ targetId, type, name, image, distro }) => {
              const resolved = resolveConfigTarget(loaded.settings, { targetId })
              return deleteUndefined({ targetId, type, name, image, distro, available: resolved.ok, reason: resolved.reason })
            })
            return okResult({ section, ...agentPage(items, args.limit, args.offset) })
          }
          if (section === 'summary') {
            const local = await localEnvironments({ run: inspectEnvironment })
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
            const local = await localEnvironments({ run: inspectEnvironment, section })
            return okResult({ section, [section]: local[section] })
          }
          if (section === 'remote') {
            const page = await probeRemote(agentPage(remoteTargets, args.limit, args.offset))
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
          if (!supportsWslHost() && (requiresWindows(args.target?.type) || requiresWindows(args.base?.type) || args.target?.serverId === 'wslc')) {
            return errorResult(ERR.CONFIG_INVALID, { parameter: 'type', reason: 'platform-unsupported' })
          }
          const loaded = await settingsStore.read()
          if (loaded.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: loaded.reason, path: settingsPathOf(dataDir) })
          const written = Object.hasOwn(args, 'base')
            ? await settingsStore.editTarget(args.base, args.target)
            : await settingsStore.upsertTargets([args.target])
          if (!written.ok && written.field && written.field !== 'settings') {
            return errorResult(ERR.CONFIG_INVALID, { parameter: written.field, field: written.field, reason: written.reason })
          }
          if (written.ok === false) return errorResult(ERR.STORE_CORRUPTED, { store: 'settings', reason: written.reason, path: settingsPathOf(dataDir) })
          return okResult({ targetIds: written.targetIds, targets: written.targets })
        }
        case 'target.delete': {
          const written = await settingsStore.removeTarget(args.targetId, args.base)
          if (written.reason === 'target-conflict') return errorResult(ERR.CONFIG_INVALID, { parameter: 'base', reason: written.reason })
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
          if (!supportsWslHost() && requiresWindows(target.type)) {
            return errorResult(ERR.CONFIG_INVALID, { reason: 'platform-unsupported', parameter: 'targetId' })
          }
          if (target.type === 'local') candidate.binDir = resolve(candidate.binDir)
          else if (!validEnvironmentBin(candidate.binDir)) return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-bin-invalid', parameter: 'binDir' })
          const written = await settingsStore.upsertSdks([candidate], args.base)
          if (written.reason === 'sdk-conflict') return errorResult(ERR.CONFIG_CONFLICT, { reason: written.reason, parameter: 'base' })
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
          if (args.force !== true) {
            return errorResult(ERR.CONFIG_INVALID, { reason: 'sdk-in-use', references, detail: '删除后，所有工作区中使用此 SDK 的配置将无法运行，未打开的工作区也会受影响。请确认删除。' })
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
    noteHistory(runId, message)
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

  // 手动操作废弃旧探测；刷新只更新退出证据，不撤销操作或吞掉失败提示。
  function beginRetry({ runId, state }, binding) {
    const generation = generationOf(runId)
    const retry = Symbol()
    if (binding) {
      delete binding.probe
      binding.retry = retry
    }
    return () => generationOf(runId) === generation && instances.get(runId) === binding &&
      (!binding || binding.retry === retry) && store.byRunId(runId)?.state === state
  }

  // 「强制停止(重试)」:live 记录的同一个动作。目标可达就再发一次强制停止并重新探测。
  async function retryLive(runId) {
    const record = store.byRunId(runId)
    if (record === null || record.state !== 'stop-unconfirmed-live') return
    const binding = instances.get(runId)
    const current = beginRetry(record, binding)
    const step = prepareChildren.get(runId)
    if (step?.child) {
      try { step.child.terminate() } catch { /* 仍按退出证据判断 */ }
    } else {
      let forced = await processes.forceStop(runId, { userStop: true })
      if (!current()) return
      // 客户端退出后没有本地句柄，仍需凭启动时的身份向原实例重发停止。
      if (forced.reason === 'not-running' && binding) {
        try { await stopForBinding(binding)?.(true, true) }
        catch { forced = { ok: false, reason: 'signal-failed' } }
        if (!current()) return
      }
      if (forced.ok === false && forced.reason === 'signal-failed') {
        noteHistory(runId, '目标不可达,未能确认')
        await commit(runId)
        return
      }
    }
    const probe = beginProbe(record)
    const result = await probeOne(record, PROBE_BATCH_BOUND_MS)
    if (!current()) return
    if (result.result === 'running' || result.result === 'probe-failed') {
      const reason = result.reason ?? CONNECTION_UNCONFIRMED
      // 摘要合并同因的原文和探测提示。已有原文时沿用它，确保最新原因留在摘要末尾。
      const raw = store.byRunId(runId).history?.split(';').includes(reason)
      noteHistory(runId, result.result === 'running' ? '已重试强停，仍在运行' : raw ? reason : `探测失败:${reason}`)
      await commit(runId)
      return
    }
    if (!probe.current()) return
    await applyProbe(runId, result)
    await store.persist()
  }

  // 「重试清理」:cleanup 记录的推进路径。成功按归属表落终态,失败保持 cleanup 并更新原因
  async function retryCleanup(runId) {
    const record = store.byRunId(runId)
    if (record === null || record.state !== 'stop-unconfirmed-cleanup') return
    const binding = instances.get(runId)
    if (!binding) {
      noteHistory(runId, '目标已不可用,未能清理')
      await commit(runId)
      return
    }
    const current = beginRetry(record, binding)
    let probe = beginProbe(record)
    let carrier = await processes.carrierState(binding)
    if (!current()) return
    if (carrier === 'dirty' && isContainerTargetType(binding.target.type) && binding.containerId) {
      // 普通删除只发给本次已核实的完整 ID。命令回执不能替代原实例消失的证据。
      await signalCarrier(binding, false).catch(() => false)
      if (!current()) return
      probe = beginProbe(record)
      carrier = await processes.carrierState(binding)
      if (!current()) return
    }
    if (carrier !== 'clean') {
      noteHistory(runId, carrier === 'dirty' ? '承载仍未清理,未能确认' : CONNECTION_UNCONFIRMED)
      await commit(runId)
      return
    }
    if (!probe.current()) return
    await applyProbe(runId, { result: 'exited-carrier-clean', code: binding.exitCode })
    await store.persist()
  }

  // 准备命令可能和主命令不在同一台机器，复核必须指向原步骤的子进程。
  async function preparationExited(step) {
    const signal = AbortSignal.any([probeLifetime.signal, AbortSignal.timeout(PROBE_BATCH_BOUND_MS)])
    const [, empty] = await Promise.all([step.child.done.catch(() => null), rangeCleared(step.child, signal)])
    return empty
  }

  async function retainPreparation(runId, admission, message) {
    const binding = instances.get(runId)
    if (prepareChildren.get(runId)?.child) store.update(runId, { environmentPending: true })
    if (binding && admission?.delivery) {
      binding.delivery = admission.delivery
      delete admission.delivery
    }
    const result = await unconfirmedLiveNow(runId, false, message)
    return { ok: true, ...result, state: 'stop-unconfirmed-live' }
  }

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
    if (!terminated) {
      const result = await retainPreparation(runId, null, '准备阶段已取消，但进程退出未确认')
      return { wasRestart, terminated, result }
    }
    await processes.releaseWriter(runId)
    releaseInstance(runId)
    store.remove(runId, 'cancelled')
    refreshPositions()
    await store.persist()
    gone(runId, 'cancelled')
    return { wasRestart, terminated }
  }

  async function stopPreparation(runId) {
    const step = prepareChildren.get(runId)
    if (!step) return true
    try {
      if (step.cancelLookup) {
        step.cancelLookup()
        if (prepareChildren.get(runId) === step) prepareChildren.delete(runId)
        return true
      }
      step.child.terminate()
      const stopped = await raceMonotonic(CANCEL_KILL_BOUND_MS, step.completed)
      if (!stopped.settled || stopped.value !== true) return false
      if (prepareChildren.get(runId) === step) prepareChildren.delete(runId)
      return true
    } catch {
      return false
    } finally {
      step.detach?.()
      await processes.closePrepareWriter(runId)
    }
  }

  return service
}
