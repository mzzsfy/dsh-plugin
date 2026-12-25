// dsh-maintain Host 半区:版本监测 + 一键升级 + 安全重启。
// 双端模式照 dsh-usage-panel:webServer 具名路由供浏览器半区调用;
// 配置持久化双形态:legacy 走 settings 命名空间 maintain,0.1.7+ 走 profile
// 条目 config 节(Config 导出 + volatile 热更),检查结果仅存内存。

import { readFileSync, realpathSync } from 'node:fs'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import z from '@deepseek-ai/schemastery'

import {
  TARGET_PACKAGE,
  fetchDistTags,
  fetchReleaseNotes,
  fetchVersionManifest,
  isValidChannelName,
  isValidRegistryBase,
  isVersionPendingRestart,
  judgeVersion,
  parseSemver,
  resolveHostVersion,
} from './core.mjs'
import { createLayout, readSelectedVersion } from './managed-layout.mjs'
import { performManagedUpgrade, validateCandidate } from './managed-upgrade.mjs'
import { commitColdSelection, planColdSelection } from './cold-selection.mjs'
import {
  clearSafeModeRecord,
  drainManagedStateWrites,
  finalizeManagedState,
  markUpgradeReceiptSeen,
  managedProfileId,
  readManagedState,
  readSafeModeRecord,
  reconcileManagedState,
  SAFE_MODE_FILE,
  SAFE_MODE_MAX_ENTRIES,
  summarizePluginHealth,
  writeSafeModeRecord,
} from './managed-state.mjs'
import { isSafeModeProtectedPlugin, normalizeSafeModeWhitelist, SAFE_MODE_WHITELIST_MAX, scanCandidatePlugins } from './plugin-compat.mjs'
import {
  appendProgressOutput,
  createProgress,
  progressSnapshot,
  updateProgressPhase,
} from './progress.mjs'
import { ONLINE_UPGRADE_DISABLED, runPreflight } from './preflight.mjs'
import { readRecoveryView, recoverOperation, refusalOf, RecoveryRefusedError } from './recovery.mjs'
import { withRouteGate } from './route-gate.mjs'

export const name = 'dsh-maintain'

// timer 为软依赖:不进 inject 声明,服务缺失时仅停用自动轮询(状态接口提示),
// 插件其余能力(状态面板 / 手动检查 / 升级)不受影响,也不因等待服务而阻塞装载
export const inject = ['webServer']

const NAMESPACE = 'maintain'

const CHECK_TIMEOUT_MS = 20 * 1000
// 目标版本清单缓存:键含 registry 与版本,切换镜像后不复用旧源结果;上限防长驻进程无界增长
const VERSION_MANIFEST_CACHE_TTL_MS = 10 * 60 * 1000
const VERSION_MANIFEST_CACHE_MAX = 20
// 版本更新内容缓存上限:长期运行中通道切换持续产生新键,无上限则缓存无界;
// 超限删最旧(Map 迭代序即插入序,命中不重插);导出仅供测试
export const RELEASE_NOTES_CACHE_MAX = 20
// 响应发出到执行退出的延迟:保证浏览器收到回执并进入重启等待态,进程才离场;
// 导出仅供测试计算延迟窗口等待时长
export const RESTART_DELAY_MS = 2 * 1000
// 退出前持久化屏障的单次等待上限,失败时让调用方保留重试机会。
export const RESTART_FLUSH_TIMEOUT_MS = 5 * 1000
// 持久化屏障的最多次数:路由受理阶段与退出窗口共用同一常量——pre-step 等待者已保证
// 窗口内新领取的输入静止,一次变化后重刷即可稳定,受理与退出不该给出两套耐久口径
export const RESTART_FLUSH_RETRIES = 3
// 主动重启的退出码:取 sysexits EX_TEMPFAIL(临时失败,稍后重试),即"按计划离场、应当被拉起"。
// 不能用 0——进程管理器按退出码决定是否拉起:systemd 默认 Restart=on-failure、
// supervisord 默认 autorestart=unexpected + exitcodes=0 都把 0 视为正常退出而不重启,
// 用户按"托管自动拉起"配置后重启会变成永久停机;非零码同时可与崩溃退出区分(75 即计划重启)。
// 导出仅供测试与文档对拍
export const RESTART_EXIT_CODE = 75
// 轮询底层计时粒度;导出仅供 parity 测试与 client 提示文案对拍
export const TICK_MS = 60 * 1000
// 轮询间隔上界:超大值会让到期时间戳溢出为 Infinity,轮询静默失效
export const POLL_INTERVAL_MAX_SEC = 30 * 24 * 60 * 60

// 日志单行化:拼入 console.warn 的动态串不得携带换行,防日志结构被打散
const singleLine = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ')

function rescueCommand(profileName) {
  const target = profileName?.toLowerCase() === 'rescue' ? 'dsh-rescue' : 'rescue'
  return `dsh ${target} --from-default-profile web --no-open --port 3081`
}

// DSH 用户目录的展示写法:默认目录折叠为 ~/.dsh,显式配置的目录保留符号名,
// 两者都不暴露机器绝对路径;绝对路径只经 rescueHome 供复制执行
function rescueHomeDisplay(home) {
  if (typeof home !== 'string' || home.length === 0) return null
  const defaultHome = join(homedir(), '.dsh')
  if (resolve(home) === resolve(defaultHome)) return '~/.dsh'
  return '$DSH_HOME'
}

function rescueGuideText(home, command) {
  return [
    'DSH 故障救援说明',
    '',
    '本宿主的 DSH 用户目录: ' + home,
    '先在宿主机器的终端设置 DSH_HOME 为上述目录，再运行以下命令。',
    'PowerShell: $env:DSH_HOME = ' + "'" + home.replaceAll("'", "''") + "'",
    'Git Bash / Linux / macOS: export DSH_HOME=' + "'" + home.replaceAll("'", "'\\''") + "'",
    '',
    '启动临时救援界面（在运行 DSH 的机器上执行）:',
    command,
    '命令会重建指定的救援 profile，删除其中原有插件与配置。若该名称已被使用，请先备份，或改用一个尚不存在的自定义名称。不要使用原故障 profile 的名称。端口被占用时可换一个端口。',
    '打开终端显示的网址进入救援界面（--no-open 不会自动打开浏览器）。救援界面使用独立 profile；在其中操作插件不会修复原 profile。家目录级 cordis.patch.yml 仍会作用于救援 profile。',
    '',
    '排查原 profile（下面以 web 为例，其他 profile 请替换 web）:',
    'dsh --profile web --dump-default-config',
    'dsh --profile web --dump-config',
    '这两条命令只检查配置组合，不验证插件能否运行。查看 DSH 用户目录 logs 下的 startup-*.log 或启动终端的错误信息；分享日志前检查是否包含凭据。',
    '',
    '修复插件前先备份 DSH 用户目录 profiles/web 下的 package.json、pnpm-lock.yaml 和 cordis.patch.yml。停止原宿主及其自动重启进程，避免并发修改。',
    '缺少已声明的依赖时，可运行 dsh plugin --profile web install；确认需要安装新插件时运行 dsh plugin --profile web add <包名>。',
    '要卸载 profile 的直接依赖包，可运行 dsh plugin --profile web remove <包名>。只需停用某 bundle 的配置层时，可从 profiles/web/package.json 的 dsh.profile.bundles 数组中移除该包名，保留 dependencies；同一组件若被其他层引入仍可能加载。',
    '如需禁用具体组件，编辑 profiles/web/cordis.patch.yml 中对应当前组合配置的 entry id。文件若为默认空数组 []，将 [] 替换为以下内容；只有已有的块式列表（以 - 开头）可以按相同缩进追加，非空方括号列表须先转换成块式列表，保留原条目:',
    '- id: <启动日志中的 entry id>',
    '  disabled: true',
    '配置文件语法损坏时，先备份再修复。DSH 用户目录下的 cordis.patch.yml 是所有 profile 共用的高优先级层，也应检查。',
    '修复后使用原来的启动方式重启原 profile。',
    '',
    '如果升级后 DSH 本体本身无法启动，先检查安装前后版本与受管目录 .dsh-maintain/state.json，再确认另一个安装槽可用后进行人工回退；不要删除安装槽。',
    ''
  ].join('\n')
}

async function writeRescueGuide(home, command) {
  if (typeof home !== 'string' || home.length === 0) return false
  const destination = join(home, 'rescue.txt')
  const temp = destination + '.' + randomUUID() + '.next'
  try {
    await mkdir(home, { recursive: true })
    await writeFile(temp, rescueGuideText(home, command), { encoding: 'utf8', flag: 'wx' })
    await rename(temp, destination)
    return true
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    console.warn('[dsh-maintain] 救援说明写入失败: ' + singleLine(error?.message ?? error))
    return false
  }
}

// 受管升级只接受精确版本:范围/标签/空串一律拒绝,通道目标经 dist-tags 解析为精确值
const parseSemverStrict = (version) => (typeof version === 'string' ? parseSemver(version.trim()) : null) !== null

// 审计日志:升级/重启的触发、落定、拒绝各一行结构化输出,不引日志框架
const audit = (endpoint, outcome, extra) => {
  console.warn('[dsh-maintain] audit endpoint=' + endpoint + ' outcome=' + outcome + (extra ? ' ' + extra : ''))
}

// 活跃工作检测:agents/jobs/terminals 全软依赖方法面守卫,缺失或异常即降级——重启门控
// fail-open(不因安全网缺失死锁重启);升级不再用活跃工作阻断,只统计后由提交窗口停止。
// 0.2.0 实测:terminals 服务对插件 ctx 根与 agent realm 均不可探,面不可见属宿主常态
// 不计降级,终端归属 agent、agents 计数覆盖 running 期间终端活动;agent 转 idle 后
// 存活终端不可计数,属已知盲区(宿主能力边界,非本插件可修);sessions 不作活跃指标;
// 禁止顶层 inject(阻塞装载)。导出仅供测试
// 降级留痕按服务键进程首见一次:status 每拍重检,不限频会刷屏
const degradedWarned = new Set()

export function collectActiveWork(ctx) {
  const counts = { agents: 0, jobs: 0, terminals: 0 }
  let detectionAvailable = true
  const degraded = {}
  const degrade = (key, detail) => {
    detectionAvailable = false
    // 明细恒收集(409/status 透出供定位),控制台留痕按服务键进程首见一次防刷屏
    degraded[key] = singleLine(detail)
    if (degradedWarned.has(key)) return
    degradedWarned.add(key)
    console.warn('[dsh-maintain] 活跃工作检测降级,重启门放行(' + key + '): ' + degraded[key])
  }

  let agentList = []
  // 统计全量存活:子 agent 会话的 agent/job 同样计入重启门控与状态概览,
  // 按主会话过滤会漏判,故 agents.list 与 jobs.list 不做归属筛选
  try {
    const agents = ctx.get('agents')
    if (!agents || typeof agents.list !== 'function') throw new Error('agents 服务方法面不可用')
    const rows = agents.list()
    agentList = Array.isArray(rows) ? rows : []
    counts.agents = agentList.filter((agent) => agent && agent.status === 'running').length
  } catch (error) {
    degrade('agents', error && error.message ? error.message : String(error))
  }

  try {
    const jobs = ctx.get('jobs')
    if (!jobs || typeof jobs.list !== 'function') throw new Error('jobs 服务方法面不可用')
    const seen = new Set()
    for (const caller of [undefined, ...agentList.map(agent => agent && agent.id).filter(id => typeof id === 'string')]) {
      const rows = jobs.list(caller)
      for (const job of Array.isArray(rows) ? rows : []) {
        const key = String(job && job.id)
        if (seen.has(key)) continue
        seen.add(key)
        // stopping 必须计活:kill 置 stopping 后未落定,进程仍在
        if (job && (job.status === 'running' || job.status === 'stopping')) counts.jobs += 1
      }
    }
  } catch (error) {
    degrade('jobs', error && error.message ? error.message : String(error))
  }

  try {
    const seen = new Set()
    const scan = (terminals, owner) => {
      if (!terminals) return
      if (owner && typeof terminals.hasOwnerActivity === 'function' && terminals.hasOwnerActivity(owner)) {
        const key = 'pending:' + String(owner.id)
        if (!seen.has(key)) { seen.add(key); counts.terminals += 1 }
      }
      if (typeof terminals.list !== 'function') {
        if (!owner || typeof terminals.hasOwnerActivity !== 'function') throw new Error('terminals 服务方法面不可用')
        return
      }
      const rows = terminals.list(owner)
      for (const terminal of Array.isArray(rows) ? rows : []) {
        const key = String(terminal && terminal.sessionId)
        if (seen.has(key)) continue
        seen.add(key)
        if (terminal && terminal.status && terminal.status.kind === 'running') counts.terminals += 1
      }
    }
    for (const agent of agentList) {
      try {
        const agentCtx = agent && agent.ctx
        if (agentCtx && typeof agentCtx.get === 'function') scan(agentCtx.get('terminals'), agent)
      } catch (error) {
        degrade('terminals', 'realm 探测异常: ' + (error && error.message ? error.message : String(error)))
      }
    }
    try {
      scan(ctx.get('terminals'), undefined)
    } catch (error) {
      degrade('terminals', '根探测异常: ' + (error && error.message ? error.message : String(error)))
    }
    // 0.2.0 实测:terminals 服务对插件 ctx 根与 agent realm 均不可探,面不可见属宿主常态
    // 不计降级;agents 计数覆盖 running 期间的终端活动,agent 转 idle 后存活终端属已知盲区;
    // 服务面可见时(测试桩/未来宿主)照常计数
  } catch (error) {
    degrade('terminals', error && error.message ? error.message : String(error))
  }

  return {
    agents: counts.agents,
    jobs: counts.jobs,
    terminals: counts.terminals,
    total: counts.agents + counts.jobs + counts.terminals,
    detectionAvailable,
    // 仅降级时非空:键为服务名,值为失败明细,随 status 与 409 透出供定位
    degraded,
  }
}

// 浏览器半区调用的 API 路径清单:client.js 同名常量与之对拍(parity),防单侧改路径生产 404
export const API_PATHS = Object.freeze({
  STATUS: '/api/maintain/status',
  REFRESH: '/api/maintain/refresh',
  CHANNEL: '/api/maintain/channel',
  POLL_INTERVAL: '/api/maintain/poll-interval',
  REGISTRY_BASE: '/api/maintain/registry-base',
  SAFE_MODE_WHITELIST: '/api/maintain/safe-mode-whitelist',
  PLUGINS: '/api/maintain/plugins',
  UPGRADE: '/api/maintain/upgrade',
  RECOVER: '/api/maintain/upgrade/recover',
  RECEIPT_ACK: '/api/maintain/upgrade/receipt-ack',
  PREFLIGHT: '/api/maintain/preflight',
  SAFE_MODE_RESTORE: '/api/maintain/safe-mode/restore',
  RESTART: '/api/maintain/restart',
  RELEASE_NOTES: '/api/maintain/release-notes',
})

// 宿主进程启动时刻:重启探测的第三代际信号(容器内 pid 恒 1 且零失联时 pid 信号失效)
const BOOT_AT = Date.now() - Math.round(process.uptime() * 1000)
const BOOT_ID = globalThis[Symbol.for('@mzzsfy/dsh-maintain.boot-id')] ??= randomUUID()
const maintenanceByPrefix = globalThis[Symbol.for('@mzzsfy/dsh-maintain.maintenance-by-prefix')] ??= new Map()
const runningInstalls = globalThis[Symbol.for('@mzzsfy/dsh-maintain.running-installs')] ??= new Map()

function maintenanceGate(prefix) {
  let key = null
  try { key = realpathSync.native(prefix) } catch {}
  const existing = maintenanceByPrefix.get(key)
  if (existing) return existing
  const gate = {
    upgrade: { running: false, last: null, profileId: null },
    upgradeStarting: false, restoringPlugins: false, restartChecking: false, restartScheduled: false, active: false,
    pauseWaiters: new Set(),
  }
  if (key !== null) maintenanceByPrefix.set(key, gate)
  return gate
}

async function withProfileSwitchLock({ installAnchor, profileId }, commit) {
  // 与运行中的插件管理器从同一依赖位置解析写锁。
  let withFileLock
  let writeFileAtomic
  try {
    const host = createRequire(installAnchor)
    const manager = createRequire(host.resolve('@deepseek-ai/dsh-plugin-manager'))
    const entry = manager.resolve('@deepseek-ai/dsh-atomic-write')
    const lockModule = await import(pathToFileURL(entry).href)
    withFileLock = lockModule.withFileLock
    writeFileAtomic = lockModule.writeFileAtomic
    if (typeof withFileLock !== 'function') throw new Error('缺少 withFileLock')
  } catch (error) {
    throw new Error('无法加载运行宿主的 profile 写锁，已停止切槽', { cause: error })
  }
  return withFileLock(join(profileId, 'package.json'), async () => {
    // 写锁可接管已退出的 owner，但它启动的 pnpm 仍可能在写。
    const record = join(profileId, '.plugin-manager', 'run.json')
    try {
      await lstat(record)
    } catch (error) {
      if (error?.code === 'ENOENT') return commit(writeFileAtomic)
      throw new Error('无法核验包管理运行记录 .plugin-manager/run.json，已停止切槽', { cause: error })
    }
    throw new Error('存在遗留包管理运行记录 .plugin-manager/run.json，请先核验并处理遗留包管理任务，再重试升级')
  })
}

async function assertNoUpgradeLock(layout) {
  try {
    await lstat(join(layout.root, 'upgrade.lock'))
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw Object.assign(new Error('无法核验升级锁: ' + (error?.message ?? error)), { status: 409 })
  }
  throw Object.assign(new Error('存在 upgrade.lock，请先确认受管升级已结束'), { status: 409 })
}

// 默认值导出仅供 parity 测试作 host 侧锚点;行为入口全部经 readSettings 回落
export const DEFAULT_CHANNEL = 'latest'
export const DEFAULT_POLL_INTERVAL_SEC = 6 * 60 * 60
export const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org'

// 注册即声明 GUI 设置表单,schema 默认值即生效默认值(rs-workflow-config 先例)。
// 0.1.7 宿主以静态 Config 导出生成节表单;legacy 宿主经 settings.register 注册同名命名空间。
// volatile 根包装(照 dsh-llm-pi-gateway volatileWrap 同构):0.1.7 下整节为 live 表单,
// 节写经 loader volatile 快速道原地热更;旧宿主 schemastery 无 volatile 方法,特性检测原样返回
export const Config = volatileWrap(z.object({
  channel: z.string().default(DEFAULT_CHANNEL).description('追踪通道:npm dist-tag 名(latest/next/alpha 等,以检查返回的通道列表为准)'),
  pollIntervalSec: z.number().default(DEFAULT_POLL_INTERVAL_SEC).description('轮询间隔秒数,仅正数启用周期检查'),
  registryBase: z.string().default(DEFAULT_REGISTRY_BASE).description('npm registry 基地址,官方源不可达时改为镜像地址'),
  safeModeWhitelist: z.array(z.string()).default([]).description('安全模式升级时保留的第三方插件；不豁免兼容检查'),
}))

function volatileWrap(schema) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(payload))
}

// 路由样板收敛:方法守卫在此,业务异常统一归一 400,handler 只留业务体;
// 宿主闸门/同源/JSON 内容类型由 route-gate.mjs 的 withRouteGate 在注册处统一承担
const route = (method, handler) => async (req, res) => {
  if (req.method !== method) {
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  try {
    await handler(req, res)
  } catch (error) {
    const status = Number.isInteger(error && error.status) ? error.status : 400
    // 超限请求体已在 readBody 内排空;响应交付后仍显式关闭,不把超限连接留给 keep-alive 复用
    sendJson(res, status, { error: error && error.message ? error.message : String(error) }, status === 413 ? { connection: 'close' } : {})
  }
}

export const BODY_MAX_BYTES = 64 * 1024

function payloadTooLarge() {
  const error = new Error('请求体超过上限')
  error.status = 413
  return error
}

function requestAborted() {
  const error = new Error('请求已中止')
  error.status = 400
  return error
}

// 请求体读取:超限既不 destroy 也不 pause——前者在写出响应前撕 socket(客户端只见
// ECONNRESET,收不到结构化 413),后者停读让连接既不能复用也不会关闭,慢速超限体的
// 下一请求永久悬挂。改为摘掉 data 监听并 resume 排空(读到即弃),请求消息走完再
// 以 413 收尾:客户端把体写完才能读到响应,连接也不会积压未消费数据。
// 客户端中途断开须显式收敛:只监听 data/end/error 时 aborted 与未 complete 的 close
// 无人消费,Promise 与 req/res 永久悬挂占住 handler;统一以 400「请求已中止」收尾。
function readBody(req) {
  return new Promise((resolve, reject) => {
    let settled = false
    let overflow = false
    let size = 0
    const chunks = []
    const finish = (settler, value) => {
      if (settled) return
      settled = true
      req.removeListener?.('data', onData)
      req.removeListener?.('end', onEnd)
      req.removeListener?.('error', onError)
      req.removeListener?.('aborted', onAborted)
      req.removeListener?.('close', onClose)
      settler(value)
    }
    const onData = (chunk) => {
      if (settled || overflow) return
      size += chunk.length
      if (size > BODY_MAX_BYTES) {
        overflow = true
        chunks.length = 0
        req.removeListener?.('data', onData)
        req.resume?.()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (overflow) {
        finish(reject, payloadTooLarge())
        return
      }
      finish(resolve, Buffer.concat(chunks).toString('utf8'))
    }
    const onError = (error) => finish(reject, error)
    const onAborted = () => finish(reject, requestAborted())
    // close 在正常 end 后也会触发;只有请求体未读完才是客户端中途断开
    const onClose = () => {
      if (!req.complete) finish(reject, requestAborted())
    }
    // Content-Length 已声明超限:不先收满再计数,但仍须排空请求体后才收尾
    const declared = Number(req.headers && req.headers['content-length'])
    if (Number.isFinite(declared) && declared > BODY_MAX_BYTES) {
      overflow = true
      req.resume?.()
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

// 请求体解析统一入口:语法错误归一中文 400(原生 JSON.parse 文案带 position 细节,不对外);
// 合法但非对象(标量/数组)按空对象处理,由各路由字段校验给出业务文案
function parseJsonBody(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    const error = new Error('请求体不是合法 JSON')
    error.status = 400
    throw error
  }
  return parsed && typeof parsed === 'object' ? parsed : {}
}

async function readJsonBody(req) {
  return parseJsonBody(await readBody(req))
}

function requestedSafeModeWhitelist(body, safeMode) {
  if (!Object.hasOwn(body, 'safeModeWhitelist')) return undefined
  const value = body.safeModeWhitelist
  let error
  if (!safeMode) {
    error = 'safeModeWhitelist 仅用于冷安全模式升级'
  } else if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name || name !== name.trim())) {
    error = 'safeModeWhitelist 必须是非空插件名组成的数组'
  } else if (value.length > SAFE_MODE_WHITELIST_MAX) {
    error = 'safeModeWhitelist 不能超过 ' + SAFE_MODE_WHITELIST_MAX + ' 个插件'
  }
  if (error) throw Object.assign(new Error(error), { status: 400 })
  return value
}

// volatile ref 动态解包(get 协议,官方 plainOptions 同构);legacy 宿主 config 为普通对象原样透传。
// Config 为根级 volatile 包装,解析产物是整节单 ref,解包一次即得字段明值
function unwrapVolatile(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

function readSettings(ctx, config) {
  const settings = ctx.get('settings')
  // 双形态读(照 dsh-llm-pi-gateway,特性检测不硬编码版本):
  // legacy:settings 命名空间 get;0.1.7+:apply 入参 config 整节解包
  const value = typeof settings?.get === 'function' ? settings.get(NAMESPACE) : unwrapVolatile(config)
  return {
    channel: value && typeof value.channel === 'string' && value.channel.trim().length > 0 ? value.channel.trim() : DEFAULT_CHANNEL,
    pollIntervalSec:
      value && typeof value.pollIntervalSec === 'number' && Number.isFinite(value.pollIntervalSec)
        ? value.pollIntervalSec
        : DEFAULT_POLL_INTERVAL_SEC,
    registryBase:
      value && typeof value.registryBase === 'string' && value.registryBase.trim().length > 0
        ? value.registryBase.trim()
        : DEFAULT_REGISTRY_BASE,
    safeModeWhitelist: normalizeSafeModeWhitelist(value && value.safeModeWhitelist),
  }
}

const samePath = (a, b, platform = process.platform) => platform === 'win32'
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
  : resolve(a) === resolve(b)

export function discoverRunningInstall({ argv1 = process.argv[1], installAnchor, platform = process.platform } = {}) {
  try {
    const entry = realpathSync(argv1)
    const argvPackage = dirname(dirname(entry))
    const runtimePackage = installAnchor ? dirname(realpathSync(installAnchor)) : argvPackage
    if (installAnchor && !samePath(runtimePackage, argvPackage)) throw new Error('运行入口与宿主安装锚点不一致')
    const manifest = JSON.parse(readFileSync(join(runtimePackage, 'package.json'), 'utf8'))
    if (manifest.name !== TARGET_PACKAGE) throw new Error('运行入口不是 ' + TARGET_PACKAGE + ': ' + manifest.name)
    const segments = manifest.name.split('/')
    let dir = runtimePackage
    let managedBase = null
    for (let depth = 0; depth < segments.length + 4; depth += 1) {
      if (dir === dirname(dir)) break
      dir = dirname(dir)
      if (basename(dir) === '.dsh-maintain') { managedBase = dir; break }
    }
    if (managedBase !== null) {
      const prefix = dirname(managedBase)
      const originalPackage = platform === 'win32'
        ? join(prefix, 'node_modules', ...segments)
        : join(prefix, 'lib', 'node_modules', ...segments)
      const originalManifest = JSON.parse(readFileSync(join(originalPackage, 'package.json'), 'utf8'))
      if (originalManifest.name !== TARGET_PACKAGE) throw new Error('原包清单异常: ' + originalPackage)
      return { prefix, originalPackage, runningPackage: runtimePackage, runningVersion: manifest.version, error: null }
    }
    let prefix = runtimePackage
    const climbs = segments.length + (platform === 'win32' ? 1 : 2)
    for (let depth = 0; depth < climbs; depth += 1) prefix = dirname(prefix)
    return { prefix, originalPackage: runtimePackage, runningPackage: runtimePackage, runningVersion: manifest.version, error: null }
  } catch (error) {
    return { prefix: null, originalPackage: null, runningPackage: null, runningVersion: null, error: error && error.message ? error.message : String(error) }
  }
}

function runningInstallForProcess(installAnchor) {
  // argv 指向的 dsh_link 可在提交时改变，成功发现后保留本进程的实际运行槽。
  const argv1 = process.argv[1]
  const key = JSON.stringify([argv1, installAnchor])
  const cached = runningInstalls.get(key)
  if (cached) return cached
  const discovered = discoverRunningInstall({ argv1, installAnchor })
  if (discovered.error === null) runningInstalls.set(key, discovered)
  return discovered
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config, dependencies = {}) {
  // 运行入口在 apply 时固定。HMR 新 fiber 复用同一个安装前缀的门闩。
  const installAnchor = ctx.profileContext?.installAnchor
  const managedInstall = dependencies.runningInstall !== undefined
    ? dependencies.runningInstall
    : runningInstallForProcess(installAnchor)
  const maintenance = maintenanceGate(managedInstall.prefix)
  // 共享门闩按安装前缀生存,HMR 换代时旧代等待者也必须收敛。
  const pauseWaiters = maintenance.pauseWaiters ??= new Set()
  const waiterOwner = {}
  maintenance.flushEpoch ??= 0
  ctx.effect(
    () => ctx.on('agent/inbox/claimed', () => { maintenance.flushEpoch += 1 }),
    'maintain claimed-input durability epoch',
  )
  ctx.effect(
    () => ctx.on('session/event', (_session, event) => {
      if (event?.type === 'agent/inbox/spliced') maintenance.flushEpoch += 1
    }),
    'maintain inbox-splice durability epoch',
  )
  function resumeNewTurns() {
    maintenance.active = false
    for (const waiter of [...pauseWaiters]) waiter.resume()
  }
  function cancelPausedTurns(error) {
    for (const waiter of [...pauseWaiters]) {
      if (waiter.owner === waiterOwner) waiter.cancel(error)
    }
  }
  function waitForMaintenance(signal, next) {
    return new Promise((resolve, reject) => {
      const waiter = { owner: waiterOwner, resume: null, cancel: null }
      const finish = (error) => {
        if (!pauseWaiters.has(waiter)) return
        pauseWaiters.delete(waiter)
        signal.removeEventListener?.('abort', abort)
        if (error !== undefined || signal.aborted) reject(error ?? signal.reason)
        else resolve(Promise.resolve().then(next))
      }
      waiter.resume = () => finish()
      waiter.cancel = (error) => finish(error)
      const abort = () => finish(signal.reason ?? new Error('pre-step signal aborted'))
      pauseWaiters.add(waiter)
      signal.addEventListener?.('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
  function readSessionPersistence() {
    try {
      return { service: ctx.get('sessionPersistence'), error: null }
    } catch (error) {
      return { service: undefined, error }
    }
  }
  // 显式暂停契约(F08):维护态即"已切换/切换中、当前暂停、重启后可用";
  // pre-step 拒绝携带结构化说明,与 status 快照/审计同口径。
  // 宿主把 pre-step 作为事件派发(官方消费方一律 ctx.on),没有 hooks 服务面
  const PAUSED_MESSAGE = '宿主已切换或升级进行中,当前暂停新回合;重启后可用'
  // 闸门只拦还没开始干活的新回合。两个例外都是为了不制造假 blocked:
  // - 在跑回合的后续步拒绝会落成 turn/end blocked:该步没有模型输出,但回合可能已有
  //   输出与写入,恢复方只能靠标记与 blockedReason 判断,容易整段放弃。
  //   放行后进程退出时回合停在 turn/start,下次启动由会话日志收尾成 interrupted 续跑。
  // - 目标轮次是 goal driver 的自动续跑,下游拒绝会被 driver 记成
  //   blocked(prompt-rejected),整条目标从此停摆。
  // 与 goal driver 的 isGoalRoundSource 同形:只认 round 大于零的正式轮次
  const isGoalRound = (messages) =>
    Array.isArray(messages) &&
    messages.some((message) => message?.source?.kind === 'goal' && Number(message.source.round) > 0)
  // 载荷缺 step 的宿主无法区分新回合与在跑回合,按新回合处理,维持暂停契约
  const startsTurn = (step) => step === undefined || step <= 1
  ctx.effect(
    () => ctx.on('agent/pre-step', ({ step, messages, signal }, next) => {
      if (!maintenance.active || signal.aborted) return next()
      if (!startsTurn(step) || isGoalRound(messages)) return next()
      // 此时宿主已 claim。拒绝会直接丢弃输入;保持未开步,由宿主在中断恢复时退还原件。
      const { service: persistence } = readSessionPersistence()
      if (typeof persistence?.flush === 'function'
          && Array.isArray(messages)
          && messages.some(message => typeof message?.id === 'string' && message.id !== '')) {
        return waitForMaintenance(signal, next)
      }
      return Promise.resolve({ kind: 'reject', message: PAUSED_MESSAGE })
    }),
    'maintain pause gate',
  )
  const legacySettingsFace = () => {
    const settings = ctx.get('settings')
    return typeof settings?.register === 'function' && typeof settings?.update === 'function'
  }
  // 写路径分发。0.1.7:configEditor.edit 的 change 回调返回完整 raw config,
  // 仅 volatile 字段变化时 loader 原地热更不重启插件,apply 无需重入。
  // 服务面缺失发 500 后返回 false,业务异常抛出由路由统一归一 400
  async function persistPatch(res, patch) {
    if (legacySettingsFace()) {
      await ctx.get('settings').update(NAMESPACE, patch)
      return true
    }
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) {
      sendJson(res, 500, { error: 'configEditor 服务不可用' })
      return false
    }
    await editor.edit(entry, (current) => ({ ...current, ...patch }))
    return true
  }
  // 运行版本探测:服务面可注入受控实现(测试面),缺省走真实盘读;
  // 约定恒 resolve 不 reject,真实实现全失败回 null,注入侧经 then 同步抛错同折进 rejection
  function resolveCurrentHostVersion() {
    try {
      const probe = ctx.get('hostVersionProbe')
      if (typeof probe === 'function') return Promise.resolve().then(probe)
      const runtimeManifest = ctx.profileContext?.installAnchor
        ? realpathSync(ctx.profileContext.installAnchor)
        : join(dirname(dirname(realpathSync(process.argv[1]))), 'package.json')
      const manifest = JSON.parse(readFileSync(runtimeManifest, 'utf8'))
      if (manifest.name !== TARGET_PACKAGE || typeof manifest.version !== 'string') throw new Error('运行宿主清单无效')
      return Promise.resolve(manifest.version)
    } catch {
      return Promise.resolve(null)
    }
  }

  // 内存快照:仅存当前态,进程重启后从启动检查重新开始(设计约束:不持久化)。
  // installedVersion 为磁盘实时版本(每次检查读取),与运行版本区分
  const snapshot = { installedVersion: null, tags: null, checkedAt: null, error: null }
  // 运行版本:apply 时读一次缓存,即宿主启动时的版本;verdict 以它判定。
  // resolveCurrentHostVersion 约定恒 resolve 不 reject,此处 catch 锁定该约束,
  // 防读盘异常以未处理拒绝形式逃逸
  let runningVersion = null
  const runningVersionReady = resolveCurrentHostVersion()
    .then((version) => { runningVersion = version })
    .catch(() => {})
  let landingHealthSettled = false
  let checkInFlight = null
  let nextDueAt = null
  const profileDir = ctx.profileContext?.dir
  const resolveProfileId = dependencies.resolveProfileId ?? managedProfileId
  const profileIdReady = Promise.resolve().then(() => resolveProfileId(profileDir)).catch(() => null)
  const suggestedRescueCommand = rescueCommand(ctx.profileContext?.name)
  const runPreflightImpl = typeof dependencies.runPreflight === 'function'
    ? dependencies.runPreflight
    : runPreflight
  const recoveryDependencies = {
    listProcessesImpl: typeof dependencies.listProcesses === 'function' ? dependencies.listProcesses : undefined,
    readEvidence: typeof dependencies.readProcessEvidence === 'function' ? dependencies.readProcessEvidence : undefined,
    bootTimeMs: dependencies.bootTimeMs,
    now: dependencies.now,
  }
  async function currentRecovery(layout, profileId) {
    if (!layout) return null
    try {
      return await readRecoveryView({
        layout,
        runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
        profileId,
        currentProcessPid: process.pid,
        ...Object.fromEntries(Object.entries(recoveryDependencies).filter(([, value]) => value !== undefined)),
      })
    } catch (error) {
      return { kind: 'blocked', operationId: null, summary: '无法读取恢复状态: ' + (error?.message ?? error), details: [], canRecover: false }
    }
  }
  async function autoRecoverIfPossible(layout, profileId, { ownedUpgradeGate = false } = {}) {
    const view = await currentRecovery(layout, profileId)
    if (view?.kind !== 'recoverable' || view.canRecover !== true) return view
    if (disposed || maintenance.recoverRunning || maintenance.restoringPlugins
      || maintenance.restartChecking || maintenance.restartScheduled
      || (!ownedUpgradeGate && (maintenance.upgrade.running || maintenance.upgradeStarting))) return null
    maintenance.recoverRunning = true
    try {
      const confirmed = await currentRecovery(layout, profileId)
      if (confirmed?.kind !== 'recoverable' || confirmed.canRecover !== true || confirmed.operationId !== view.operationId) return confirmed
      const auto = await recoverOperation({
        layout,
        operationId: confirmed.operationId,
        runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
        profileId,
        ...Object.fromEntries(Object.entries(recoveryDependencies).filter(([, value]) => value !== undefined)),
      })
      audit('recovery', 'auto-' + auto.recovery.kind, 'operationId=' + confirmed.operationId)
      return auto.recovery
    } catch (error) {
      audit('recovery', 'auto-blocked', 'operationId=' + view.operationId + ' reason=' + singleLine(refusalOf(error).summary))
      return refusalOf(error)
    } finally {
      maintenance.recoverRunning = false
    }
  }
  async function runAutoRecovery(layout, profileId) {
    if (disposed || maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.recoverRunning
      || maintenance.restoringPlugins || maintenance.restartChecking || maintenance.restartScheduled) {
      return null
    }
    const view = await currentRecovery(layout, profileId)
    if (view?.kind !== 'recoverable' || view.canRecover !== true) return view
    if (disposed || maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.recoverRunning
      || maintenance.restoringPlugins || maintenance.restartChecking || maintenance.restartScheduled) {
      return null
    }
    maintenance.recoverRunning = true
    try {
      const confirmed = await currentRecovery(layout, profileId)
      if (confirmed?.kind !== 'recoverable' || confirmed.canRecover !== true || confirmed.operationId !== view.operationId) return confirmed
      return await recoverOperation({
        layout,
        operationId: confirmed.operationId,
        runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
        profileId,
        ...Object.fromEntries(Object.entries(recoveryDependencies).filter(([, value]) => value !== undefined)),
      }).then((auto) => {
        audit('recovery', 'auto-' + auto.recovery.kind, 'operationId=' + confirmed.operationId)
        return auto.recovery
      })
    } catch (error) {
      audit('recovery', 'auto-blocked', 'operationId=' + view.operationId + ' reason=' + singleLine(refusalOf(error).summary))
      return refusalOf(error)
    } finally {
      maintenance.recoverRunning = false
    }
  }
  let layoutPromise = null
  async function getLayout() {
    if (managedInstall.error !== null) throw new Error(managedInstall.error)
    if (layoutPromise === null) {
      layoutPromise = buildLayout({ prefix: managedInstall.prefix, originalPackage: managedInstall.originalPackage })
        .catch((error) => { layoutPromise = null; throw error })
    }
    return layoutPromise
  }
  // 版本更新内容缓存:键为通道最新版原始值(未归一),值为 {url,publishedAt,body};仅成功结果入缓存
  const releaseNotesCache = new Map()
  const versionManifestCache = new Map()
  async function fetchTargetManifest(args) {
    const cacheKey = (args.registryBase ?? '') + '|' + args.version
    const cached = versionManifestCache.get(cacheKey)
    if (cached && Date.now() - cached.at < VERSION_MANIFEST_CACHE_TTL_MS) return cached.value
    const value = await fetchVersionManifest(args)
    versionManifestCache.set(cacheKey, { at: Date.now(), value })
    while (versionManifestCache.size > VERSION_MANIFEST_CACHE_MAX) {
      versionManifestCache.delete(versionManifestCache.keys().next().value)
    }
    return value
  }

  function runCheck() {
    if (checkInFlight) return checkInFlight
    checkInFlight = (async () => {
      const cfg = readSettings(ctx, config)
      try {
        snapshot.tags = await fetchDistTags({ registryBase: cfg.registryBase, timeoutMs: CHECK_TIMEOUT_MS })
        snapshot.error = null
      } catch (error) {
        // registry 不可达:保留上次 tags,仅记录错误
        snapshot.error = error && error.message ? error.message : String(error)
      }
      snapshot.installedVersion = await resolveInstalledVersion()
      snapshot.checkedAt = Date.now()
      return snapshot
    })()
    return checkInFlight.finally(() => {
      checkInFlight = null
    })
  }

  // 排空旧配置的在途检查再重查:runCheck 以 checkInFlight 去重,不排空会把
  // 旧 registryBase 结果当作新配置的检查返回
  async function drainInFlightThenCheck() {
    if (checkInFlight) await checkInFlight
    await runCheck()
  }

  function scheduleNext() {
    const intervalSec = readSettings(ctx, config).pollIntervalSec
    nextDueAt = intervalSec > 0 && intervalSec <= POLL_INTERVAL_MAX_SEC ? Date.now() + intervalSec * 1000 : null
  }

  // 固定短 tick + 到期判断:间隔设置变更即时生效。timer 软依赖经嵌套 inject 等待:
  // 服务激活才武装轮询,缺失则回调不执行,面板以 pollRunning 提示降级。
  // dispose 显式挂回插件 fiber:timer 服务重启导致嵌套 fiber 重跑时不产生双 interval
  let pollRunning = false
  ctx.inject(['timer'], (timerCtx) => {
    if (typeof timerCtx.interval !== 'function') {
      console.warn('[dsh-maintain] timer 服务方法面不可用,自动轮询停用(面板可手动检查更新)')
      return
    }
    const dispose = timerCtx.interval(() => {
      // restartScheduled 窗口内不再发起检查:关机延迟期间的网络请求与磁盘读取都是半写状态风险
      if (maintenance.restartScheduled || checkInFlight !== null || nextDueAt === null || Date.now() < nextDueAt) return
      runCheck().then(scheduleNext, scheduleNext)
    }, TICK_MS)
    ctx.effect(() => dispose, 'dsh-maintain poll interval')
    pollRunning = true
  })

  function judgeNow() {
    // verdict 以运行版本判定:用户关心"跑的是不是最新";已装版本供升级复读校验
    return judgeVersion({ currentVersion: runningVersion, tags: snapshot.tags, channel: readSettings(ctx, config).channel })
  }

  // 已落地/已降级的状态也允许在新进程启动时复核一次,避免旧版本把平台不支持插件误判后永久卡 degraded
  const LANDING_RECHECK_PHASES = new Set(['awaiting-restart', 'healthy', 'degraded', 'landed'])

  function formatLastUpgrade(reconciled) {
    if (!reconciled) return null
    return {
      operationId: reconciled.operationId,
      ok: reconciled.ok,
      phase: reconciled.phase,
      targetVersion: reconciled.targetVersion,
      previousVersion: reconciled.previousVersion,
      slot: reconciled.slot,
      startedAt: reconciled.startedAt,
      switchedAt: reconciled.switchedAt,
      finishedAt: reconciled.finishedAt,
      elapsedMs: reconciled.elapsedMs,
      switched: reconciled.landed,
      stoppedWork: Array.isArray(reconciled.stoppedWork) ? reconciled.stoppedWork : [],
      exitScheduled: null,
      landed: reconciled.landed,
      pending: reconciled.pending,
      error: reconciled.error,
      receiptSeen: reconciled.receiptSeen === true,
      receiptLocalOnly: reconciled.receiptLocalOnly === true,
      health: reconciled.health,
      receiptResult: reconciled.receiptResult,
      plugins: reconciled.plugins,
    }
  }

  async function currentStatus() {
    // 等运行版本首读落定:apply 即发起,此处仅吸收启动窗口的微小延迟
    await runningVersionReady
    const layout = managedInstall.error === null ? await getLayout().catch(() => null) : null
    // 先取完成标记，避免把旧磁盘快照和稍后设置的完成标记组合在同一响应。
    const healthSettledAtRead = landingHealthSettled
    const profileId = await profileIdReady
    const persistedState = layout ? await readManagedState(layout) : null
    const persistedLast = formatLastUpgrade(reconcileManagedState({
      state: persistedState,
      runningVersion,
      runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
      bootId: BOOT_ID,
      profileId,
    }))
    const safeModeRecord = layout && profileId ? await readSafeModeRecord(layout, { profileId }) : null
    const upgrade = maintenance.upgrade.profileId === profileId ? maintenance.upgrade : { running: false, last: null }
    const progress = upgrade.running ? progressSnapshot(upgrade.progress, Date.now()) : null
    // 仅将同一操作、同一终态的回执合入本进程结果。
    const persistedReceiptSeen = !upgrade.running && upgrade.last?.ok !== null
      && upgrade.last?.operationId === persistedLast?.operationId
      && upgrade.last?.ok === persistedLast?.ok
      && persistedLast?.receiptSeen === true
    const visibleLast = upgrade.last
      ? {
          ...upgrade.last,
          receiptSeen: persistedReceiptSeen,
          receiptResult: persistedReceiptSeen ? persistedLast.receiptResult : null,
          receiptLocalOnly: upgrade.last.ok === false && (
            upgrade.last.operationId !== persistedLast?.operationId || persistedLast?.ok !== false
          ),
        }
      : (persistedLast ? { ...persistedLast, historical: true } : null)
    const upgradeView = upgrade.running
      ? { running: true, last: visibleLast, progress, historical: false }
      : { running: false, last: visibleLast, historical: visibleLast?.historical === true }
    const recovery = await currentRecovery(layout, profileId)
    const cfg = readSettings(ctx, config)
    const judged = judgeNow()
    return {
      packageName: TARGET_PACKAGE,
      rescueHome: ctx.profileContext?.home ?? null,
      rescueHomeDisplay: rescueHomeDisplay(ctx.profileContext?.home),
      rescueCommand: suggestedRescueCommand,
      pid: process.pid,
      bootAt: BOOT_AT,
      bootId: BOOT_ID,
      healthChecking: typeof appReadyService?.onReady === 'function' && !healthSettledAtRead
        && profileId != null && persistedState?.profileId === profileId
        && persistedLast?.landed === true && persistedLast.ok === null && !upgrade.last,
      pollRunning,
      runningVersion,
      runningSource: managedInstall.error === null ? 'managed-layout' : 'unknown',
      managedReady: managedInstall.error === null,
      managedError: managedInstall.error,
      installedVersion: snapshot.installedVersion,
      restartPending: isVersionPendingRestart({ runningVersion, installedVersion: snapshot.installedVersion }),
      // 显式暂停契约(F08):维护态独立于版本推导——切换进行中/退出已调度都算
      awaitingRestart: maintenance.active,
      channel: cfg.channel,
      pollIntervalSec: cfg.pollIntervalSec,
      registryBase: cfg.registryBase,
      safeModeWhitelist: cfg.safeModeWhitelist,
      upgradePluginsAvailable: false,
      safeModeUpgradeAvailable: coldAvailable(),
      pluginUpgradeMode: 'disabled',
      recovery,
      tags: snapshot.tags,
      channelLatest: judged.channelLatest,
      // 非法 semver 的 tag(远端可控)不得让安装按钮可用:宿主入口按精确版本拒绝
      channelLatestValid: parseSemver(judged.channelLatest) !== null,
      verdict: judged.verdict,
      reason: judged.reason,
      checkedAt: snapshot.checkedAt,
      checkError: snapshot.error,
      upgrade: upgradeView,
      lastUpgrade: visibleLast,
      health: visibleLast?.health ?? null,
      safeMode: safeModeRecord ? {
        active: true, kind: safeModeRecord.kind, targetVersion: safeModeRecord.targetVersion, disabled: safeModeRecord.disabled,
        ...(safeModeRecord.kind === 'cold' ? { recoverable: isColdRecoverable(safeModeRecord, persistedState, profileId) } : {}),
      } : { active: false },
      activeWork: collectActiveWork(ctx),
    }
  }

  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    cancelPausedTurns(new Error('维护插件已卸载，已取消等待中的新回合'))
  }, 'dsh-maintain upgrade guard')
  ctx.effect(() => {
    let cancelled = false
    void Promise.all([profileIdReady, runningVersionReady]).then(async ([profileId]) => {
      if (!profileId || disposed || maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.recoverRunning
        || maintenance.restoringPlugins || maintenance.restartChecking || maintenance.restartScheduled) return
      const layout = await getLayout().catch(() => null)
      if (!layout || disposed) return
      await runAutoRecovery(layout, profileId)
    }).catch((error) => {
      console.warn('[dsh-maintain] 启动恢复失败: ' + singleLine(error?.message ?? error))
    })
    return () => { cancelled = true }
  }, 'dsh-maintain startup recovery')

  function assertUpgradeAttached() {
    if (disposed) throw new Error('维护插件已卸载，已停止尚未提交的升级')
  }

  // 升级不等工作结束:提交切换前直接停掉阻碍项并登记,由新宿主启动后告警
  function stopBlockingWork(stoppedWork) {
    maintenance.active = true
    const record = (kind, id, label) => {
      if (stoppedWork.some((item) => item.kind === kind && item.id === id)) return
      stoppedWork.push(label ? { kind, id, label } : { kind, id })
    }
    const warn = (detail) => audit('upgrade', 'stop-work-failed', 'detail=' + singleLine(detail))
    const messageOf = (error) => singleLine(error?.message ?? error)
    let agents = []
    try {
      const service = ctx.get('agents')
      if (typeof service?.list !== 'function') throw new Error('agents 服务方法面不可用')
      const rows = service.list()
      agents = Array.isArray(rows) ? rows : []
    } catch (error) {
      warn('agents: ' + messageOf(error))
    }

    const jobs = ctx.get('jobs')
    if (typeof jobs?.list === 'function' && typeof jobs?.kill === 'function') {
      const seen = new Set()
      for (const caller of [undefined, ...agents.map((agent) => agent?.id).filter((id) => typeof id === 'string')]) {
        let rows
        try { rows = jobs.list(caller) } catch (error) { warn('jobs.list: ' + messageOf(error)); continue }
        for (const job of Array.isArray(rows) ? rows : []) {
          if (!job || seen.has(job.id)) continue
          seen.add(job.id)
          if (job.status !== 'running' && job.status !== 'stopping') continue
          record('job', String(job.id), typeof job.label === 'string' && job.label !== '' ? job.label : null)
          try {
            jobs.kill(job.id, caller, '升级切换中断后台任务')
          } catch (error) {
            warn('jobs.kill: ' + messageOf(error))
          }
        }
      }
    } else if (jobs !== undefined) {
      warn('jobs: 服务方法面不可用')
    }

    // 终端:优先根级 terminalController(官方对插件可达的公共面,含未挂载终端分配);
    // 旧宿主缺该服务时回退 legacy terminals(旧宿主隔离域常不可探)
    let terminalController = null
    try { terminalController = ctx.get('terminalController') } catch (error) { warn('terminalController: ' + messageOf(error)) }
    const stopLegacyTerminals = (terminals, owner) => {
      if (!terminals || typeof terminals.list !== 'function') return
      let rows
      try { rows = terminals.list(owner) } catch (error) { warn('terminals.list: ' + messageOf(error)); return }
      for (const terminal of Array.isArray(rows) ? rows : []) {
        if (!terminal || terminal.status?.kind !== 'running') continue
        record('terminal', String(terminal.sessionId), typeof terminal.name === 'string' && terminal.name !== '' ? terminal.name : null)
        try {
          if (typeof terminals.kill !== 'function') throw new Error('terminals.kill 不可用')
          Promise.resolve(terminals.kill(owner, terminal.sessionId, '升级切换关闭终端')).catch((error) => {
            warn('terminals.kill: ' + messageOf(error))
          })
        } catch (error) {
          warn('terminals.kill: ' + messageOf(error))
        }
      }
    }
    if (typeof terminalController?.list === 'function' && typeof terminalController?.close === 'function') {
      for (const agent of agents) {
        if (!agent || typeof agent.id !== 'string') continue
        let rows
        try { rows = terminalController.list(agent.id) } catch (error) { warn('terminalController.list: ' + messageOf(error)); continue }
        for (const terminal of Array.isArray(rows) ? rows : []) {
          if (!terminal || terminal.state !== 'running') continue
          record('terminal', String(terminal.id), typeof terminal.title === 'string' && terminal.title !== '' ? terminal.title : null)
          try {
            Promise.resolve(terminalController.close(agent, terminal.id)).catch((error) => {
              warn('terminalController.close: ' + messageOf(error))
            })
          } catch (error) {
            warn('terminalController.close: ' + messageOf(error))
          }
        }
      }
    } else {
      for (const agent of agents) {
        try {
          if (agent?.ctx && typeof agent.ctx.get === 'function') stopLegacyTerminals(agent.ctx.get('terminals'), agent)
        } catch (error) {
          warn('terminals: ' + messageOf(error))
        }
      }
      try { stopLegacyTerminals(ctx.get('terminals'), undefined) } catch (error) { warn('terminals: ' + messageOf(error)) }
    }

    for (const agent of agents) {
      if (!agent || agent.status !== 'running') continue
      record('agent', String(agent.id), basename(agent.session?.header?.cwd ?? '') || null)
      if (typeof agent.cancel !== 'function') {
        warn('agent.cancel: 方法不可用')
        continue
      }
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error) {
        warn('agent.cancel: ' + messageOf(error))
      }
    }
    if (stoppedWork.length > 0) {
      const count = (kind) => stoppedWork.filter((item) => item.kind === kind).length
      audit('upgrade', 'work-stopped', 'total=' + stoppedWork.length + ' agents=' + count('agent') + ' jobs=' + count('job') + ' terminals=' + count('terminal'))
    }
  }


  // 受管升级执行器:注入优先,缺省真实编排器。测试注入 deferred runner,
  // 禁止回落真实 npm;切换成功即正常退出,由第三方启动方式再次拉起
  const runManagedUpgrade = typeof dependencies.runManagedUpgrade === 'function'
    ? dependencies.runManagedUpgrade
    : performManagedUpgrade
  const buildLayout = typeof dependencies.createLayout === 'function'
    ? dependencies.createLayout
    : createLayout
  // 已装版本取「受管链接当前指向的安装槽」的清单版本,而不是运行进程所在包版本:
  // 后者恒等于 runningVersion,重启提示永不出现(N8)
  const readInstalledVersionImpl = typeof dependencies.readSelectedVersion === 'function'
    ? dependencies.readSelectedVersion
    : readSelectedVersion
  async function resolveInstalledVersion() {
    if (managedInstall.error !== null) return null
    try {
      const layout = await getLayout()
      return await readInstalledVersionImpl(layout)
    } catch {
      // 布局不可用/链接缺失属"已装版本未知",不阻塞状态接口
      return null
    }
  }
  // 退出执行点:注入优先(测试),缺省终止本进程
  const exitHost = typeof dependencies.exitHost === 'function'
    ? dependencies.exitHost
    : (code) => process.exit(code)

  async function flushSessionsBeforeExit({ retries = RESTART_FLUSH_RETRIES } = {}) {
    const { service: persistence, error: serviceError } = readSessionPersistence()
    if (serviceError) return { ok: false, available: true, error: serviceError }
    if (typeof persistence?.flush !== 'function') return { ok: true, available: false }
    let lastError
    for (let attempt = 0; attempt < retries; attempt += 1) {
      const epoch = maintenance.flushEpoch
      let timeout
      try {
        await Promise.race([
          persistence.flush(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('sessionPersistence.flush 超时')), RESTART_FLUSH_TIMEOUT_MS)
          }),
        ])
        if (epoch === maintenance.flushEpoch) return { ok: true, available: true }
        lastError = new Error('flush 期间会话输入发生变化')
      } catch (error) {
        lastError = error
      } finally {
        if (timeout !== undefined) clearTimeout(timeout)
      }
    }
    return { ok: false, available: true, error: lastError }
  }

  // 宿主退出调度唯一入口:手动重启(HTTP 入口)与升级落定(内部入口)共用,
  // 置双向互斥标记、留审计、延迟终止进程。调度窗口内升级被 409,手动重启幂等。
  // 手动重启的窗口屏障按 RESTART_FLUSH_RETRIES 有限重试:窗口内 splice/claim 只是让本轮
  // 屏障作废,重刷即可稳定;只有真正耗尽才取消重启,耗尽即释放门闩允许再次发起
  function scheduleHostExit({ detail, delayMs, afterExit = () => {}, protective = false }) {
    maintenance.restartScheduled = true
    maintenance.active = true
    audit('restart', 'triggered', detail + ' delayMs=' + delayMs)
    // 退出延迟与响应冲刷解耦:客户端在冲刷完成前断连会让 end 回调失效,绑定其上会使重启悬空;
    // 同步发出响应后延迟退出,延迟本身保证回执先于进程离场送达
    // 不交 appExit:其关停链 dispose 会把在跑回合收成 turn/end aborted(disposed),
    // 自动继续只认非人为中断(error/interrupted/max-tokens),重启后不会续跑;
    // 直接终止进程让日志停在 turn/start,下次启动由 interruptedTurnClosers 补 interrupted 后续跑
    setTimeout(async () => {
      let flushed
      try {
        await drainManagedStateWrites()
        flushed = await flushSessionsBeforeExit({ retries: RESTART_FLUSH_RETRIES })
      } catch (error) {
        flushed = { ok: false, available: true, error }
      }
      // 手动重启耗尽重试:取消本次重启并释放门闩,维护态复位,等待者放行,允许重试
      if (!flushed.ok && !protective) {
        console.warn('[dsh-maintain] 重启前会话持久化失败,取消本次重启: ' + singleLine(flushed.error?.message ?? flushed.error))
        audit('restart', 'flush-failed', detail)
        maintenance.restartScheduled = false
        resumeNewTurns()
        return
      }
      if (!flushed.ok) {
        console.warn('[dsh-maintain] 切槽后重启前会话持久化仍失败,执行保护性退出: ' + singleLine(flushed.error?.message ?? flushed.error))
        audit('restart', 'flush-failed-protective-exit', detail)
      }
      try { exitHost(RESTART_EXIT_CODE) } finally { afterExit() }
    }, delayMs)
  }

  function assertBundleChange(result, action) {
    if (result && (result.application === 'failed' || result.application === 'cancelled' || result.application === 'overridden')) {
      const detail = result.error?.message ?? result.error?.code ?? (result.application === 'overridden' ? '被更高优先级配置覆盖' : '未知错误')
      throw new Error(action + '失败: ' + detail)
    }
  }

  const coldAvailable = () => managedInstall.error === null && typeof ctx.get('pluginManager')?.listBundles === 'function'
    && typeof ctx.get('hmr')?.runExclusive === 'function'
    && typeof ctx.get('appReady')?.onReady === 'function'

  async function coldPlan(layout, profileId, whitelistOverride, { preview = false } = {}) {
    if (!layout || !profileId || !coldAvailable()) throw new Error('安全模式升级已关闭：当前宿主缺少冷切换能力')
    try {
      await lstat(join(layout.root, SAFE_MODE_FILE))
      throw new Error('已有安全模式记录，请先处理后再升级')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if ((ctx.profileContext?.overlays?.length ?? 0) > 0 || process.argv.slice(2).some(arg => /^--(?:patch|from-default-profile)(?:=|$)/.test(arg))) {
      throw new Error('冷安全模式不支持启动时额外叠加或重建 profile')
    }
    const nodeFlags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').trim().split(/\s+/).filter(Boolean)]
    if (nodeFlags.some(flag => !/^--max[-_]old[-_]space[-_]size=\d+$/.test(flag)) || process.env.NODE_PATH) {
      throw new Error('存在额外 Node 启动选项，无法核验冷启动模块解析')
    }
    const inventory = await ctx.get('pluginManager').listBundles()
    const explicit = whitelistOverride !== undefined
    const whitelist = whitelistOverride ?? readSettings(ctx, config).safeModeWhitelist
    const plan = await planColdSelection(profileId, inventory, whitelist, { explicit })
    const capacityError = plan.disabled.length > SAFE_MODE_MAX_ENTRIES ? '待禁用插件过多，超过安全模式记录容量' : null
    if (capacityError && !preview) throw new Error(capacityError)
    return { ...plan, whitelist: [...new Set(whitelist)].sort(), explicit, capacityError }
  }

  function assertNoUnfinishedColdSelection(layout) {
    if (!layout) return
    try {
      const record = JSON.parse(readFileSync(join(layout.root, SAFE_MODE_FILE), 'utf8'))
      if (record?.kind === 'cold') throw Object.assign(new Error('存在未处理的冷安全模式记录，请先处理后再升级'), { code: 'COLD_RECORD_PENDING' })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  const isColdRecoverable = (record, state, profileId) => record.kind === 'cold'
    && state?.operationId === record.operationId && state.phase === 'healthy'
    && state.targetVersion === record.targetVersion && state.targetPackage === record.targetPackage
    && reconcileManagedState({ state, profileId, runningVersion, runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage, bootId: BOOT_ID })?.ok === true

  const coldFingerprint = (profileId, targetVersion, plan) => createHash('sha256')
    .update(JSON.stringify([profileId, targetVersion, plan.raw, plan.after, plan.disabled, plan.options, plan.explicit, plan.whitelist])).digest('hex')

  const retainedIncompatibilities = (report, plan) => {
    const disabled = new Set((plan?.disabled ?? []).map(row => row.name))
    return (report.plugins ?? []).filter(row => row.status === 'block' && !disabled.has(row.name))
  }

  async function performManagedUpgradeFlow({ targetVersion, registryBase, autoRestart, profileId, safeMode, whitelistOverride, previewPlan }) {
    const exitFence = Promise.withResolvers()
    const withCommitLock = (commit) => {
      if (!safeMode) return withProfileSwitchLock({ installAnchor, profileId }, commit)
      const settled = Promise.withResolvers()
      void withProfileSwitchLock({ installAnchor, profileId }, async (writeAtomic) => {
        const run = async () => {
          try { settled.resolve(await commit(writeAtomic)) } catch (error) { settled.reject(error) }
          // 写锁和 HMR 队列都要覆盖退出前的等待窗口。
          await exitFence.promise
        }
        const hmr = ctx.get('hmr')
        if (typeof hmr?.runExclusive !== 'function') throw new Error('宿主 HMR 独占能力不可用，已停止切槽')
        return hmr.runExclusive(run)
      }).catch(settled.reject)
      return settled.promise
    }
    const startedAt = Date.now()
    const operationId = randomUUID()
    const last = {
      operationId,
      targetVersion,
      previousVersion: runningVersion,
      startedAt,
      finishedAt: null,
      ok: null,
      pending: false,
      switched: false,
      phase: null,
      slot: null,
      error: null,
      exitScheduled: false,
      stoppedWork: [],
    }
    let progress = createProgress(startedAt)
    maintenance.upgrade = { running: true, last, progress, profileId }
    audit('upgrade', 'triggered', 'targetVersion=' + targetVersion)
    try {
      const layout = await getLayout()
      assertUpgradeAttached()
      const result = await runManagedUpgrade({
        layout,
        runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
        targetVersion,
        registryBase,
        operationId: last.operationId,
        previousVersion: runningVersion,
        stoppedWork: last.stoppedWork,
        profileId,
        validate: validateCandidate,
        withSwitchLock: withCommitLock,
        assertCanSwitch: assertUpgradeAttached,
        beforeSwitch: async ({ candidatePackage, writeAtomic } = {}) => {
          assertUpgradeAttached()
          let scan
          if (candidatePackage) {
            try {
              scan = await scanCandidatePlugins({
                profileDir,
                installAnchor: join(candidatePackage, 'package.json'),
                candidateSlot: resolve(candidatePackage, '..', '..', '..'),
                targetVersion,
                pluginManager: ctx.get('pluginManager'),
              })
            } catch (error) {
              audit('upgrade', 'plugin-rescan-unavailable', 'detail=' + singleLine(error?.message ?? error))
            }
          }
          assertUpgradeAttached()
          if (scan?.available === false) {
            audit('upgrade', 'plugin-rescan-unavailable', 'detail=' + singleLine(scan.reason))
          }
          if (safeMode && (!scan?.available || typeof writeAtomic !== 'function')) {
            throw new Error('无法核验候选版本的插件兼容性或原子写入能力')
          }
          if (!safeMode) await assertNoUnfinishedColdSelection(layout)
          const plan = safeMode ? await coldPlan(layout, profileId, whitelistOverride) : null
          const incompatible = retainedIncompatibilities(scan ?? {}, plan)
          if (incompatible.length > 0) {
            throw new Error('提交窗口发现插件与目标版本不兼容: ' + incompatible.map((plugin) => plugin.name).join(', '))
          }
          if (plan) {
            if (coldFingerprint(profileId, targetVersion, plan) !== coldFingerprint(profileId, targetVersion, previewPlan)) {
              throw new Error('插件清单或安全模式保留项已变更，请重新预检')
            }
            const verifyComposition = dependencies.assertColdComposition ?? (await import('./cold-composition.mjs')).assertColdComposition
            await verifyComposition({
              candidatePackage, profileDir: profileId, home: ctx.profileContext?.home, overlays: [],
              before: plan.before, after: plan.after, disabled: plan.disabled,
            })
          }
          assertUpgradeAttached()
          stopBlockingWork(last.stoppedWork)
          assertUpgradeAttached()
          if (!plan) return
          if (plan.disabled.length === 0) return commitColdSelection(plan, writeAtomic)
          const record = { kind: 'cold', operationId, profileId, targetVersion, targetPackage: candidatePackage,
            disabled: plan.disabled, before: plan.before, after: plan.after }
          await writeSafeModeRecord(layout, record)
          let undo
          try {
            undo = await commitColdSelection(plan, writeAtomic)
          } catch (error) {
            if (!error.indeterminate) await clearSafeModeRecord(layout)
            throw error
          }
          return async () => {
            await undo()
            await clearSafeModeRecord(layout)
          }
        },
        onPhase: (state) => {
          last.phase = state.phase
          last.slot = state.slot ?? null
          last.operationId = state.operationId ?? last.operationId
          progress = updateProgressPhase(progress, state.phase, Date.now())
          maintenance.upgrade.progress = progress
        },
        onOutput: (chunk) => {
          progress = appendProgressOutput(progress, chunk, Date.now())
          maintenance.upgrade.progress = progress
        },
      })
      Object.assign(last, {
        pending: result.phase === 'awaiting-restart',
        switched: result.switched === true,
        phase: result.phase,
        slot: result.slot ?? null,
        operationId: result.operationId ?? last.operationId,
        finishedAt: Date.now(),
      })
      last.elapsedMs = last.finishedAt - last.startedAt
      audit('upgrade', 'awaiting-restart', 'operationId=' + last.operationId + ' slot=' + last.slot + ' phase=' + last.phase)
      // 切换已发生:异步重读链接槽版本,状态面板的「已装/待重启」不依赖下一次定时检查;
      // 不阻塞落定/退出调度(读盘失败保持旧快照)
      resolveInstalledVersion().then((version) => { snapshot.installedVersion = version }).catch(() => {})
      // 切换成功按单次 autoRestart 意图收尾:开=调度退出交托管方式拉起;
      // 关=保留旧宿主继续跑,等待手动重启(重启按钮同链路),期间下一轮升级被运行路径不一致拒绝
      if (autoRestart === false) {
        last.exitScheduled = false
        // 维护态随本次意图收尾解除:active 只表达"本进程暂停新回合",
        // 关闭自动重启时宿主继续服务,不清则 agent/pre-step 对每个新回合永久拒绝
        resumeNewTurns()
        audit('upgrade', 'switched-manual-restart', 'operationId=' + last.operationId + ' 自动重启已关闭,等待手动重启')
      } else {
        last.exitScheduled = true
        scheduleHostExit({ detail: 'reason=managed-upgrade-switched operationId=' + last.operationId, delayMs: RESTART_DELAY_MS, afterExit: exitFence.resolve, protective: true })
      }
    } catch (error) {
      last.ok = false
      last.finishedAt = Date.now()
      last.elapsedMs = last.finishedAt - last.startedAt
      last.error = error && error.message ? error.message : String(error)
      last.switched = error.switched === true
      last.phase = last.switched || error.indeterminate === true ? 'indeterminate' : 'failed'
      last.pending = false
      if (last.switched || error.requiresHostExit === true) {
        last.exitScheduled = true
        scheduleHostExit({ detail: 'reason=post-switch-state-indeterminate operationId=' + (last.operationId ?? 'unknown'), delayMs: RESTART_DELAY_MS, afterExit: exitFence.resolve, protective: true })
      } else {
        resumeNewTurns()
      }
      console.warn('[dsh-maintain] 受管升级失败: ' + singleLine(last.error))
      audit('upgrade', 'failed', 'phase=' + last.phase + ' error=' + singleLine(last.error))
    } finally {
      if (!last.exitScheduled) exitFence.resolve()
      maintenance.upgrade = { running: false, last, profileId }
    }
  }

  // 新宿主落地健康检查:只在 state 声称切到当前运行版本时执行,读公开插件服务,
  // 不把启动成功误判为插件装载成功。
  async function runLandingHealth() {
    await runningVersionReady
    if (managedInstall.error !== null) return
    let layout
    try { layout = await getLayout() } catch { return }
    const profileId = await profileIdReady
    if (!profileId) return
    const state = await readManagedState(layout)
    if (state?.profileId !== profileId) return
    const runningPackage = managedInstall.runningPackage ?? managedInstall.originalPackage
    const reconciled = reconcileManagedState({ state, profileId, runningVersion, runningPackage })
    if (disposed || !reconciled?.landed || reconciled.failed || !LANDING_RECHECK_PHASES.has(state.phase)) return
    const pluginManager = ctx.get('pluginManager')
    const inventoryService = ctx.get('pluginInventory') ?? ctx.pluginInventory
    let inventory = []
    let inventoryAvailable = false
    let inventoryError = null
    try {
      if (typeof inventoryService?.list === 'function') {
        inventory = await inventoryService.list()
        inventoryAvailable = Array.isArray(inventory) || Array.isArray(inventory?.entries)
        if (!inventoryAvailable) inventoryError = 'pluginInventory.list 返回形状无法识别'
      } else {
        inventoryError = 'pluginInventory.list 不可用'
      }
    } catch (error) {
      inventoryError = error?.message ?? String(error)
    }
    let bundles = []
    let bundleAvailable = false
    let bundleError = null
    try {
      if (typeof pluginManager?.listBundles === 'function') {
        bundles = await pluginManager.listBundles()
        bundleAvailable = Array.isArray(bundles)
      } else {
        bundleError = 'pluginManager.listBundles 不可用'
      }
    } catch (error) {
      bundleError = error?.message ?? String(error)
    }
    const health = summarizePluginHealth({
      inventory,
      inventoryAvailable,
      bundleRows: bundles,
      bundleAvailable,
      checkedAt: Date.now(),
      bootId: BOOT_ID,
      unavailableReason: [inventoryError, bundleError].filter(Boolean).join('; ') || null,
    })
    const healthPhase = health.ok === true ? 'healthy' : health.ok === false ? 'degraded' : 'landed'
    if (disposed || maintenance.restartScheduled) return
    try {
      const finalized = await finalizeManagedState(layout, { phase: healthPhase, health, operationId: reconciled.operationId, profileId, runningVersion, runningPackage })
      if (!finalized) return
    } catch (error) {
      console.warn('[dsh-maintain] 落地健康状态写入失败: ' + singleLine(error?.message ?? error))
      return
    }
    audit('upgrade', healthPhase, 'operationId=' + (reconciled.operationId ?? 'unknown') + ' failedPlugins=' + health.failed.length)
  }

  // 缺少就绪信号时保持未确认，不能用定时器代替真实启动。
  const appReadyService = ctx.get('appReady') ?? ctx.appReady
  const runLandingHealthSafely = () => {
    return runLandingHealth().catch((error) => {
      console.warn('[dsh-maintain] 落地健康检查异常: ' + singleLine(error?.message ?? error))
    }).finally(() => { landingHealthSettled = true })
  }
  if (typeof appReadyService?.onReady === 'function') {
    ctx.effect(() => appReadyService.onReady(runLandingHealthSafely), 'dsh-maintain app ready health')
  }

  function requestedTargetVersion(requestBody) {
    let targetVersion = requestBody.targetVersion
    if (targetVersion === undefined) {
      const cfgChannel = readSettings(ctx, config).channel
      const tags = snapshot.tags
      if (!tags || typeof tags[cfgChannel] !== 'string' || !parseSemverStrict(tags[cfgChannel])) {
        const error = new Error('通道 ' + cfgChannel + ' 最新版本未知或不精确,请先检查更新')
        error.status = 400
        throw error
      }
      targetVersion = tags[cfgChannel]
    }
    if (!parseSemverStrict(targetVersion)) {
      const error = new Error('targetVersion 必须是精确 semver 版本: ' + targetVersion)
      error.status = 400
      throw error
    }
    return targetVersion
  }


  const routes = [
    {
      path: API_PATHS.STATUS,
      handler: route('GET', async (req, res) => {
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.REFRESH,
      handler: route('POST', async (req, res) => {
        if (maintenance.restartScheduled) {
          sendJson(res, 409, { error: '重启已调度,禁止检查更新' })
          return
        }
        await drainInFlightThenCheck()
        scheduleNext()
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.CHANNEL,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        const channel = typeof body.channel === 'string' ? body.channel.trim() : ''
        if (channel.length === 0) {
          sendJson(res, 400, { error: 'channel 不能为空' })
          return
        }
        if (!isValidChannelName(channel)) {
          sendJson(res, 400, { error: '通道名含非法字符,仅允许字母/数字/-/./_ : ' + channel })
          return
        }
        // tags 未就绪时白名单兜底校验,远端可控的 tag 名不落盘
        if (snapshot.tags !== null && !Object.prototype.hasOwnProperty.call(snapshot.tags, channel)) {
          sendJson(res, 400, { error: '通道 ' + channel + ' 不在当前 dist-tags 中' })
          return
        }
        if (!(await persistPatch(res, { channel }))) return
        // 切通道无需重查:dist-tags 与 channel 无关,白名单已用现有 snapshot 校验
        scheduleNext()
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.POLL_INTERVAL,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        // 严格类型:字符串/ null 等经 Number() 宽转后可能变 0,静默翻转轮询开关
        const seconds = typeof body.seconds === 'number' ? body.seconds : NaN
        if (!Number.isFinite(seconds) || seconds < 0) {
          sendJson(res, 400, { error: '轮询间隔必须是不小于 0 的秒数' })
          return
        }
        // 上界防溢出:超过 30 天的间隔无运维意义,且秒转毫秒会溢出令轮询静默失效
        if (seconds > POLL_INTERVAL_MAX_SEC) {
          sendJson(res, 400, { error: '轮询间隔不能超过 ' + POLL_INTERVAL_MAX_SEC + ' 秒' })
          return
        }
        if (!(await persistPatch(res, { pollIntervalSec: seconds }))) return
        scheduleNext()
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.REGISTRY_BASE,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        const base = typeof body.base === 'string' ? body.base.trim() : ''
        if (!isValidRegistryBase(base)) {
          sendJson(res, 400, { error: 'registry 基地址须为 http(s) 地址且不带查询串或锚点' })
          return
        }
        if (!(await persistPatch(res, { registryBase: base }))) return
        if (maintenance.restartScheduled) {
          // 保存生效但不发起检查:关机窗口内网络请求与磁盘读取都是半写状态风险
          sendJson(res, 200, await currentStatus())
          return
        }
        await drainInFlightThenCheck()
        scheduleNext()
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.SAFE_MODE_WHITELIST,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        const raw = body.plugins
        if (!Array.isArray(raw) && typeof raw !== 'string') {
          sendJson(res, 400, { error: 'plugins 必须是插件名数组或逗号分隔字符串' })
          return
        }
        const items = Array.isArray(raw) ? raw : raw.split(/[,\n]/)
        if (items.some((item) => typeof item !== 'string')) {
          sendJson(res, 400, { error: 'plugins 只能包含插件名字符串' })
          return
        }
        if (items.length > SAFE_MODE_WHITELIST_MAX) {
          sendJson(res, 400, { error: '安全模式白名单不能超过 ' + SAFE_MODE_WHITELIST_MAX + ' 个插件' })
          return
        }
        const plugins = normalizeSafeModeWhitelist(items)
        if (!(await persistPatch(res, { safeModeWhitelist: plugins }))) return
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.PLUGINS,
      handler: route('GET', async (req, res) => {
        const manager = ctx.get('pluginManager')
        if (!manager || typeof manager.listBundles !== 'function') {
          sendJson(res, 200, { available: false, reason: 'pluginManager 不可用', plugins: [] })
          return
        }
        let rows
        try {
          rows = await manager.listBundles()
        } catch (error) {
          sendJson(res, 200, { available: false, reason: '读取插件清单失败: ' + (error?.message ?? error), plugins: [] })
          return
        }
        if (!Array.isArray(rows)) {
          sendJson(res, 200, { available: false, reason: '插件清单不是数组', plugins: [] })
          return
        }
        const plugins = rows
          .filter((row) => row
            && typeof row.name === 'string'
            && row.installed === true
            && row.availability !== 'installation'
            && row.availability !== 'missing')
          .map((row) => {
            const protectedPlugin = isSafeModeProtectedPlugin(row.name)
            return {
              name: row.name,
              version: row.version ?? null,
              enabled: row.enabled === true,
              installed: row.installed === true,
              official: row.official === true,
              availability: row.availability ?? null,
              readOnly: row.readOnlyReason !== undefined,
              protected: protectedPlugin,
              selectable: row.installed === true
                && row.official !== true
                && row.availability !== 'installation'
                && row.readOnlyReason === undefined
                && !protectedPlugin,
            }
          })
          .sort((a, b) => a.selectable === b.selectable
            ? a.name.localeCompare(b.name)
            : (a.selectable ? -1 : 1))
        sendJson(res, 200, { available: true, plugins })
      }),
    },
    {
      path: API_PATHS.UPGRADE,
      handler: route('POST', async (req, res) => {
        // body 校验必须在全部门控之前:门控到编排器置位之间不得插入 await,
        // 否则并发请求双双通过 409 门控(锁文件是第二道防线,但内存门闩先拒绝)
        // 目标版本可选:缺省按追踪通道 dist-tag 解析为精确版本;显式传入也必须精确
        const rawBody = await readBody(req)
        // 空体是该端点的合法形态(目标版本缺省),语法错误仍归一到统一中文 400
        const requestBody = rawBody ? parseJsonBody(rawBody) : {}
        const targetVersion = requestedTargetVersion(requestBody)
        // 单次意图:本次升级是否自动调度退出,缺省开;非布尔非缺省即 400(宽转会静默翻转收尾语义)
        const autoRestart = requestBody.autoRestart === undefined ? true : requestBody.autoRestart
        if (typeof autoRestart !== 'boolean') {
          sendJson(res, 400, { error: 'autoRestart 必须是布尔值或缺省' })
          return
        }
        const safeMode = requestBody.safeMode === undefined ? false : requestBody.safeMode
        if (typeof safeMode !== 'boolean') {
          sendJson(res, 400, { error: 'safeMode 必须是布尔值或缺省' })
          return
        }
        const whitelistOverride = requestedSafeModeWhitelist(requestBody, safeMode)
        const upgradePlugins = requestBody.upgradePlugins === undefined ? false : requestBody.upgradePlugins
        if (typeof upgradePlugins !== 'boolean') {
          sendJson(res, 400, { error: 'upgradePlugins 必须是布尔值或缺省' })
          return
        }
        if (upgradePlugins || (safeMode && (!coldAvailable() || !autoRestart))) {
          audit('upgrade', 'rejected', 'reason=unsupported-upgrade-mode')
          const error = upgradePlugins ? ONLINE_UPGRADE_DISABLED : autoRestart ? '当前宿主缺少冷安全模式能力' : '安全模式升级必须立即自动重启'
          sendJson(res, 409, { error })
          return
        }
        if (maintenance.restoringPlugins || maintenance.recoverRunning) {
          audit('upgrade', 'rejected', 'reason=' + (maintenance.restoringPlugins ? 'plugin-restore-running' : 'recovery-running'))
          sendJson(res, 409, { error: maintenance.restoringPlugins ? '正在恢复插件，禁止升级' : '正在恢复升级状态，禁止升级' })
          return
        }
        // 与重启调度双向互斥:restartScheduled 置位到进程终止的窗口内触发升级,
        // 切换后的退出会与新宿主交错
        if (maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.restartChecking || maintenance.restartScheduled) {
          const restarting = maintenance.restartChecking || maintenance.restartScheduled
          audit('upgrade', 'rejected', restarting ? 'reason=restart-scheduled' : 'reason=running')
          sendJson(res, 409, { error: restarting ? '重启已调度或正在核验,禁止触发升级' : '升级进行中' })
          return
        }
        if (managedInstall.error !== null) {
          audit('upgrade', 'rejected', 'reason=managed-unavailable')
          sendJson(res, 409, { error: '受管安装不可用: ' + managedInstall.error })
          return
        }
        // 服务端环境门:不信任客户端弹窗(直接 POST/预检后环境变化仍须阻断),与 preflight 路由同源
        // 门闩从首个 await 前同步置位,预检窗口内的并发请求一律 409;flow 首行同步接管 running
        maintenance.upgradeStarting = true
        try {
        const profileId = await profileIdReady
        if (!profileId) {
          sendJson(res, 409, { error: '无法确认当前 profile 身份，已拒绝升级' })
          return
        }
        let preflightLayout = null
        let preflightLayoutError = managedInstall.error
        if (preflightLayoutError === null) {
          try { preflightLayout = await getLayout() } catch (error) { preflightLayoutError = error?.message ?? String(error) }
        }
        let environment
        try {
          if (!safeMode) await assertNoUnfinishedColdSelection(preflightLayout)
        } catch (error) {
          sendJson(res, 409, { error: error.message })
          return
        }
        const pendingRecovery = await autoRecoverIfPossible(preflightLayout, profileId, { ownedUpgradeGate: true })
        if (pendingRecovery?.kind === 'blocked' || pendingRecovery?.kind === 'recoverable') {
          audit('upgrade', 'rejected', 'reason=recovery-pending')
          sendJson(res, 409, { error: '存在待恢复的升级操作: ' + pendingRecovery.summary + '；请先恢复或核验', recovery: pendingRecovery, checks: [{ id: 'recovery', label: '升级恢复', status: 'block', detail: pendingRecovery.summary }, { id: 'lock', label: '升级锁', status: 'block', detail: 'upgrade.lock 残留，需恢复或人工核验' }] })
          return
        }
        try {
          environment = await runPreflightImpl({
            targetVersion,
            layout: preflightLayout,
            layoutError: preflightLayoutError,
            runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
            profileDir,
            installAnchor,
            pluginManager: ctx.get('pluginManager'),
            registryBase: readSettings(ctx, config).registryBase,
            requiredBytes: null,
            fetchVersionManifestImpl: fetchTargetManifest,
          })
        } catch (error) {
          audit('upgrade', 'rejected', 'reason=preflight-error')
          sendJson(res, 409, { error: '升级前检查失败: ' + (error?.message ?? String(error)) })
          return
        }
        if (environment.environmentOk === false) {
          audit('upgrade', 'rejected', 'reason=environment-preflight')
          sendJson(res, 409, {
            error: '升级前环境检查未通过: ' + (environment.checks ?? []).filter((check) => check.status === 'block').map((check) => check.label).join(', '),
            checks: environment.checks ?? [],
          })
          return
        }
        await runningVersionReady
        assertUpgradeAttached()
        let previewPlan
        if (safeMode) {
          try {
            previewPlan = await coldPlan(preflightLayout, profileId, whitelistOverride)
          } catch (error) {
            audit('upgrade', 'rejected', 'reason=preflight-error')
            sendJson(res, 409, { error: '升级前检查失败: ' + (error?.message ?? String(error)) })
            return
          }
        }
        // 与环境检查消费同一份报告，不能丢弃已知不兼容结果。
        const incompatible = retainedIncompatibilities(environment, previewPlan)
        if (incompatible.length > 0) {
          audit('upgrade', 'rejected', 'reason=plugin-incompatible count=' + incompatible.length)
          sendJson(res, 409, {
            error: '插件与目标版本不兼容,已拒绝升级: ' + incompatible.map((plugin) => plugin.name).join(','),
            incompatible,
          })
          return
        }
        if (safeMode && requestBody.safeModeFingerprint !== coldFingerprint(profileId, targetVersion, previewPlan)) {
          sendJson(res, 409, { error: '安全模式停用清单未确认或已变更，请重新预检' })
          return
        }
        // 编排先入内存门闩再取快照:响应快照必须呈现 running=true,并发请求才能被 409 挡住
        assertUpgradeAttached()
        const rescueGuideWritten = await writeRescueGuide(ctx.profileContext?.home, suggestedRescueCommand)
        assertUpgradeAttached()
        const flow = performManagedUpgradeFlow({ targetVersion, registryBase: readSettings(ctx, config).registryBase, autoRestart, profileId, safeMode, whitelistOverride, previewPlan })
        sendJson(res, 200, { ok: true, targetVersion, rescueGuideWritten, status: await currentStatus() })
        void flow
        } finally {
          maintenance.upgradeStarting = false
        }
      }),
    },
    {
      path: API_PATHS.RECEIPT_ACK,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : ''
        const result = body.result
        if (result !== 'succeeded' && result !== 'failed') {
          sendJson(res, 400, { error: 'result 必须是 succeeded 或 failed' })
          return
        }
        if (operationId.length === 0) {
          sendJson(res, 400, { error: 'operationId 不能为空' })
          return
        }
        let layout
        try { layout = await getLayout() } catch (error) {
          sendJson(res, 409, { error: '受管安装不可用: ' + (error?.message ?? error) })
          return
        }
        await runningVersionReady
        const profileId = await profileIdReady
        if (disposed || maintenance.restartScheduled) {
          sendJson(res, 409, { error: '维护插件已卸载或重启已调度，禁止确认回执' })
          return
        }
        let state
        try {
          state = await markUpgradeReceiptSeen(layout, operationId, {
            runningVersion,
            runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
            profileId,
            bootId: BOOT_ID,
            expectedOk: result === 'succeeded',
          })
        } catch (error) {
          if (error?.code !== 'STATE_LOCK_BUSY') throw error
          sendJson(res, 409, { error: error.message })
          return
        }
        if (state === null) {
          sendJson(res, 409, { error: '没有匹配且已确认结果的升级记录' })
          return
        }
        sendJson(res, 200, await currentStatus())
      }),
    },
    {
      path: API_PATHS.RECOVER,
      handler: route('POST', async (req, res) => {
        const body = await readJsonBody(req)
        const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : ''
        if (operationId.length === 0) {
          sendJson(res, 400, { error: 'operationId 不能为空' })
          return
        }
        if (maintenance.recoverRunning) {
          sendJson(res, 409, { error: '恢复正在进行中' })
          return
        }
        if (maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.restartChecking || maintenance.restartScheduled) {
          sendJson(res, 409, { error: '升级或重启进行中,禁止恢复' })
          return
        }
        if (disposed) {
          sendJson(res, 409, { error: '维护插件已卸载,已停止恢复' })
          return
        }
        let layout
        try { layout = await getLayout() } catch (error) {
          sendJson(res, 409, { error: '受管安装不可用: ' + (error?.message ?? error) })
          return
        }
        const profileId = await profileIdReady
        maintenance.recoverRunning = true
        try {
          const result = await recoverOperation({
            layout,
            operationId,
            runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
            profileId,
            ...Object.fromEntries(Object.entries(recoveryDependencies).filter(([, value]) => value !== undefined)),
          })
          audit('recovery', result.recovery.kind === 'recovered' ? 'recovered' : 'blocked', 'operationId=' + operationId)
          const status = result.recovery.kind === 'recovered' ? 200 : 409
          sendJson(res, status, { recovery: result.recovery, ...(status === 409 ? { error: result.recovery.summary } : {}) })
        } catch (error) {
          const recovery = refusalOf(error)
          audit('recovery', 'blocked', 'operationId=' + operationId + ' reason=' + singleLine(recovery.summary))
          if (error instanceof RecoveryRefusedError || error?.status === 409) {
            sendJson(res, 409, { error: recovery.summary, recovery })
            return
          }
          const busy = error?.code === 'STATE_LOCK_BUSY'
          sendJson(res, busy ? 409 : 500, { error: error?.message ?? String(error), recovery })
        } finally {
          maintenance.recoverRunning = false
        }
      }),
    },
    {
      path: API_PATHS.PREFLIGHT,
      handler: route('POST', async (req, res) => {
        if (maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.restartScheduled || maintenance.restartChecking) {
          sendJson(res, 409, { error: maintenance.upgrade.running ? '升级进行中' : maintenance.upgradeStarting ? '升级启动中' : '重启进行中,禁止预检' })
          return
        }
        const rawBody = await readBody(req)
        const requestBody = rawBody ? parseJsonBody(rawBody) : {}
        const targetVersion = requestedTargetVersion(requestBody)
        const { safeMode = false } = requestBody
        if (typeof safeMode !== 'boolean') {
          sendJson(res, 400, { error: 'safeMode 必须是布尔值或缺省' })
          return
        }
        const whitelistOverride = requestedSafeModeWhitelist(requestBody, safeMode)
        let layout = null
        let layoutError = managedInstall.error
        if (layoutError === null) {
          try { layout = await getLayout() } catch (error) { layoutError = error?.message ?? String(error) }
        }
        let report
        const profileId = await profileIdReady
        const recoveryView = await currentRecovery(layout, profileId)
        try {
          report = await runPreflightImpl({
            targetVersion,
            layout,
            layoutError,
            runningPackage: managedInstall.runningPackage ?? managedInstall.originalPackage,
            profileDir,
            installAnchor,
            pluginManager: ctx.get('pluginManager'),
            registryBase: readSettings(ctx, config).registryBase,
            requiredBytes: null,
            fetchVersionManifestImpl: fetchTargetManifest,
            recovery: recoveryView,
          })
        } catch (error) {
          sendJson(res, 409, { error: '预检失败: ' + (error?.message ?? String(error)), checks: [] })
          return
        }
        let plan
        let reason = null
        try {
          plan = await coldPlan(layout, profileId, whitelistOverride, { preview: true })
          reason = plan.capacityError
        } catch (error) {
          if (error?.code === 'COLD_WHITELIST_UNSELECTABLE') {
            sendJson(res, 409, { error: error.message, checks: [] })
            return
          }
          reason = error.message
        }
        let normalBlock = null
        try { await assertNoUnfinishedColdSelection(layout) } catch (error) { normalBlock = error.message }
        const normalOk = report.ok === true && normalBlock === null
        const checks = [...(report.checks ?? [])]
        if (normalBlock !== null) checks.push({ id: 'cold-record', label: '安全模式记录', status: 'block', detail: normalBlock })
        const retained = retainedIncompatibilities(report, plan)
        if (plan && reason === null) {
          if (report.pluginScanAvailable !== true) reason = '当前无法扫描插件兼容性'
          else if (safeMode && retained.length > 0) reason = '保留项与目标版本不兼容: ' + retained.map(row => row.name).join(', ')
        }
        const okWithSafeMode = Boolean(plan && !plan.capacityError && report.pluginScanAvailable === true && report.environmentOk === true && retained.length === 0)
        const recoveryBlocked = Boolean(recoveryView && (recoveryView.kind === 'blocked' || recoveryView.kind === 'recoverable'))
        const okWithSafeModeEffective = okWithSafeMode && !recoveryBlocked
        if (safeMode && plan) {
          const i = checks.findIndex(check => check.id === 'plugins')
          if (i !== -1) checks[i] = { ...checks[i], status: reason === null ? 'warn' : 'block', detail: reason ?? '安全模式将停用 ' + plan.disabled.length + ' 个第三方插件' }
        }
        if (safeMode && !plan && normalBlock === null) checks.push({ id: 'cold-plan', label: '冷启动选择', status: 'block', detail: reason })
        if (recoveryBlocked) {
          checks.push({ id: 'recovery', label: '升级恢复', status: 'block', detail: recoveryView.summary })
        }
        const summary = Object.fromEntries(['pass', 'warn', 'block'].map(status => [status, checks.filter(check => check.status === status).length]))
        sendJson(res, 200, {
          ...report, checks, summary,
          ok: safeMode ? okWithSafeModeEffective : normalOk && !recoveryBlocked,
          ...(safeMode ? { normalOk: normalOk && !recoveryBlocked } : {}),
          okWithSafeMode: okWithSafeModeEffective,
          safeMode: {
            available: Boolean(plan), reason, candidates: plan?.disabled ?? [], options: plan?.options ?? [], protected: [],
            ...(okWithSafeModeEffective && safeMode ? { fingerprint: coldFingerprint(profileId, targetVersion, plan) } : {}),
          },
        })
      }),
    },
    {
      path: API_PATHS.SAFE_MODE_RESTORE,
      handler: route('POST', async (req, res) => {
        if (maintenance.restoringPlugins || maintenance.upgrade.running || maintenance.upgradeStarting || maintenance.restartScheduled || maintenance.restartChecking || maintenance.recoverRunning) {
          sendJson(res, 409, { error: maintenance.restoringPlugins ? '正在恢复插件' : maintenance.recoverRunning ? '正在恢复升级状态' : maintenance.restartChecking || maintenance.restartScheduled ? '重启已调度或正在核验,禁止恢复插件' : '升级进行中,禁止恢复插件' })
          return
        }
        maintenance.restoringPlugins = true
        try {
        let layout
        try { layout = await getLayout() } catch (error) {
          sendJson(res, 409, { error: '受管安装不可用: ' + (error?.message ?? error) })
          return
        }
        await assertNoUpgradeLock(layout)
        const profileId = await profileIdReady
        const record = profileId && await readSafeModeRecord(layout, { profileId })
        if (disposed || !record) {
          sendJson(res, 409, { error: '没有可恢复的安全模式记录' })
          return
        }
        const pluginManager = ctx.get('pluginManager')
        if (typeof pluginManager?.setBundleEnabled !== 'function') {
          sendJson(res, 409, { error: 'pluginManager.setBundleEnabled 不可用,无法恢复插件' })
          return
        }
        const cold = record.kind === 'cold'
        let targets = record.disabled
        if (cold) {
          if (typeof pluginManager.listBundles !== 'function') {
            sendJson(res, 409, { error: '无法核验插件清单，已停止恢复' })
            return
          }
          if (!isColdRecoverable(record, await readManagedState(layout), profileId)) {
            sendJson(res, 409, { error: '冷安全模式尚未健康落地，不能恢复插件；请核对受管状态与启动清单' })
            return
          }
          const body = await readJsonBody(req)
          targets = record.disabled.filter((plugin) => plugin.name === body.name)
          if (targets.length !== 1) {
            sendJson(res, 400, { error: '请选择本次停用的一个插件' })
            return
          }
        }
        const failures = []
        const restoredNames = new Set()
        let restored = 0
        let requiresRestart = !cold
        for (const plugin of targets) {
          try {
            const result = await pluginManager.setBundleEnabled(plugin.name, true)
            if (cold || result?.application !== 'overridden') assertBundleChange(result, '恢复插件 ' + plugin.name)
            if (cold && !(await pluginManager.listBundles()).some(row => row.name === plugin.name && row.enabled === true)) {
              throw new Error('恢复后的插件选择无法核验: ' + plugin.name)
            }
            if (result?.application === 'restart-required') requiresRestart = true
            restoredNames.add(plugin.name)
            restored += 1
          } catch (error) {
            failures.push({ name: plugin.name, error: error?.message ?? String(error) })
          }
        }
        const remaining = record.disabled.filter((plugin) => !restoredNames.has(plugin.name))
        if (restored > 0) {
          try {
            if (remaining.length === 0) await clearSafeModeRecord(layout)
            else await writeSafeModeRecord(layout, { ...record, disabled: remaining })
          } catch (error) {
            audit('safe-mode', 'restore-record-failed', 'count=' + restored + ' detail=' + singleLine(error?.message ?? error))
            sendJson(res, 500, { error: '插件启用选择已保存，但未能更新恢复记录；请核对插件状态和安全模式记录', count: restored, requiresRestart })
            return
          }
        }
        audit('safe-mode', failures.length > 0 ? 'restore-failed' : remaining.length > 0 ? 'restore-partial' : 'restored', 'count=' + restored + ' failed=' + failures.length)
        sendJson(res, 200, { restored: failures.length === 0, count: restored, failures, requiresRestart })
        } finally {
          maintenance.restoringPlugins = false
        }
      }),
    },
    {
      path: API_PATHS.RESTART,
      handler: route('POST', async (req, res) => {
        // 同步取得核验门闩后才检查磁盘锁，防止同进程在异步读盘时开始升级或重复调度。
        const rawBody = await readBody(req)
        // 'null' 字面量解析为 null:按空体处理,防 null.force 形态的内部错误外泄
        const requestBody = rawBody ? parseJsonBody(rawBody) : {}
        // 与升级门闩互斥:升级子进程经 detached+unref 存活于宿主死后,
        // 重启后新宿主门闩归零会放行第二次升级,双 npm install 并发写全局目录
        if (maintenance.restoringPlugins || maintenance.recoverRunning) {
          audit('restart', 'rejected', 'reason=' + (maintenance.restoringPlugins ? 'plugin-restore-running' : 'recovery-running'))
          sendJson(res, 409, { error: maintenance.restoringPlugins ? '正在恢复插件，禁止重启' : '正在恢复升级状态，禁止重启' })
          return
        }
        if (maintenance.upgrade.running || maintenance.upgradeStarting) {
          audit('restart', 'rejected', 'reason=upgrade-running')
          sendJson(res, 409, { error: '升级进行中,禁止重启;等待升级完成后重试' })
          return
        }
        if (maintenance.restartScheduled) {
          sendJson(res, 200, { ok: true, restarting: true })
          return
        }
        if (maintenance.restartChecking) {
          sendJson(res, 409, { error: '正在核验重启，请稍后重试' })
          return
        }
        maintenance.restartChecking = true
        try {
          // 安装布局损坏也不能绕过已知 prefix 的升级锁。
          if (managedInstall.error === null) {
            const managedRoot = join(managedInstall.prefix, '.dsh-maintain')
            await assertNoUpgradeLock({ root: managedRoot })
          }
          if (disposed) {
            sendJson(res, 409, { error: '维护插件已卸载，已取消重启' })
            return
          }
          // 对齐 dsh-service：重启的活跃工作检查可用 force 确认。
          const activeWork = collectActiveWork(ctx)
          if (activeWork.total > 0 && requestBody.force !== true) {
            audit('restart', 'rejected', 'reason=active-work total=' + activeWork.total)
            sendJson(res, 409, {
              error: '存在活跃工作(共 ' + activeWork.total + ' 项:agents ' + activeWork.agents + '/jobs ' + activeWork.jobs + '/terminals ' + activeWork.terminals + '),重启会中断它们;确认无误请带 force 重试',
              items: activeWork,
              detectionAvailable: activeWork.detectionAvailable,
            })
            return
          }
          const { service: persistence, error: serviceError } = readSessionPersistence()
          if (serviceError) {
            maintenance.restartScheduled = false
            resumeNewTurns()
            audit('restart', 'rejected', 'reason=session-persistence-unavailable')
            throw Object.assign(new Error('重启前无法访问会话持久化服务，请稍后重试'), { status: 503 })
          }
          if (typeof persistence?.flush === 'function') {
            // 在首个屏障前就进入暂停态,屏障期间新领取的输入必须进入等待集合。
            maintenance.active = true
            const flushed = await flushSessionsBeforeExit()
            if (!flushed.ok) {
              maintenance.restartScheduled = false
              resumeNewTurns()
              audit('restart', 'rejected', 'reason=session-flush-failed')
              const error = Object.assign(new Error('重启前会话持久化失败，请稍后重试'), { status: 503 })
              throw error
            }
          }
          sendJson(res, 200, { ok: true, restarting: true })
          scheduleHostExit({ detail: 'forced=' + (requestBody.force === true), delayMs: RESTART_DELAY_MS })
        } finally {
          maintenance.restartChecking = false
        }
      }),
    },
    {
      path: API_PATHS.RELEASE_NOTES,
      handler: route('GET', async (req, res) => {
        // 关机窗口内不发上游请求:退出延迟 2 秒小于上游超时,与 refresh 同纪律
        if (maintenance.restartScheduled) {
          sendJson(res, 409, { error: '重启已调度,禁止查询更新内容' })
          return
        }
        // 缺省恒取追踪通道最新版;上游标签值非 semver 时 buildReleaseTag 抛错归一 400
        const version = judgeNow().channelLatest
        if (!version) {
          sendJson(res, 400, { error: '通道最新版未知,请先检查更新' })
          return
        }
        const cached = releaseNotesCache.get(version)
        if (cached) {
          sendJson(res, 200, { version, url: cached.url, publishedAt: cached.publishedAt, body: cached.body })
          return
        }
        const notes = await fetchReleaseNotes({ version, timeoutMs: CHECK_TIMEOUT_MS })
        releaseNotesCache.set(version, notes)
        while (releaseNotesCache.size > RELEASE_NOTES_CACHE_MAX) {
          releaseNotesCache.delete(releaseNotesCache.keys().next().value)
        }
        sendJson(res, 200, { version, url: notes.url, publishedAt: notes.publishedAt, body: notes.body })
      }),
    },
  ]

  for (const route of routes) {
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path: route.path, handler: withRouteGate(ctx, route.handler) }),
      'dsh-maintain ' + route.path,
    )
  }

  ctx.inject(['settings'], (settingsCtx) => {
    // 方法面防御对齐 timer 软依赖:settings 服务缺 register 面(0.1.7 已移除)即走
    // 新形态分支,不在此路径抛错拖垮启动检查
    if (legacySettingsFace()) {
      settingsCtx.settings.register(NAMESPACE, Config)
    } else if (typeof settingsCtx.settings?.configure === 'function') {
      // 0.1.7 形态:原生自动设置页与本包自定义面板重复,特性检测关闭
      // (官方 dsh-agent-default-model 同构)
      settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
    }
    // 启动检查在 settings 注册之后:legacy 命名空间未注册时 readSettings 只能拿默认值,
    // 配置了镜像地址的部署会确定性检查失败
    runCheck().then(scheduleNext, scheduleNext)
  })
}
