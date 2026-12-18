// 受管升级恢复:只读诊断 + 状态锁下核验后收敛失败状态并释放锁。
// 边界:只处理"确定未切换、未改清单、无写入者"的失败;绝不重写链接/入口,
// 已切换保持待重启/健康核验,证据不足或无法核验一律阻断并说明原因。
import { lstat, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { listProcesses, processAlive } from './managed-process-query.mjs'
import {
  readManagedState,
  readProcessEvidence,
  STATE_LOCK_FILE,
  UPGRADE_LOCK_FILE,
  updateManagedStateResult,
} from './managed-state.mjs'

function sameLock(a, b) {
  if (!a || !b) return false
  return (a.operationId ?? null) === (b.operationId ?? null)
    && (a.pid ?? null) === (b.pid ?? null)
    && (a.startedAt ?? null) === (b.startedAt ?? null)
    && (a.role ?? null) === (b.role ?? null)
    && (a.isolated === true) === (b.isolated === true)
}

async function writeRecoveryArchive(layout, archive) {
  const path = join(layout.root, 'recovery.json')
  const temp = path + '.' + process.pid + '.' + randomUUID() + '.next'
  try {
    await writeFile(temp, JSON.stringify(archive, null, 2), { flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

const SWITCHED_PHASES = new Set(['awaiting-restart', 'landed', 'healthy', 'degraded'])
const RECOVERABLE_PHASES = new Set(['accepted', 'preparing', 'installing', 'validating', 'pre-switch', 'ready-to-switch'])
const NON_WRITER_STAGES = new Set(['switch'])
const PROCESS_TOLERANCE_MS = 1000
const BOOT_CLOCK_SLACK_MS = 2 * 60 * 1000

const samePath = (a, b, platform = process.platform) => platform === 'win32'
  ? typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
  : a === b

async function readJsonFile(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return { exists: true, value: parsed && typeof parsed === 'object' ? parsed : null }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, value: null }
    return { exists: true, value: null, broken: true }
  }
}

async function readLinkTarget(path) {
  try {
    const info = await lstat(path)
    if (!info.isSymbolicLink()) return { kind: 'missing-or-unknown', target: null }
    // 用 realpath 归一符号链接目标; 链接指向的槽未安装时退回原始链接串
    try { return { kind: 'link', target: await realpath(path) } } catch {
      const link = await readlink(path).catch(() => null)
      return link ? { kind: 'link', target: resolve(dirname(path), link) } : { kind: 'link', target: null }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'none', target: null }
    return { kind: 'unknown', target: null }
  }
}

function rootsOf(evidence) {
  const roots = []
  const seen = new Set()
  const push = (pid, startedAt) => {
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) return
    seen.add(pid)
    roots.push({ pid, startedAt: Number.isFinite(startedAt) ? startedAt : null })
  }
  if (Array.isArray(evidence?.roots)) {
    for (const root of evidence.roots) push(root?.pid, root?.processStartedAt ?? root?.startedAt)
  }
  if (Array.isArray(evidence?.treePids)) {
    for (const item of evidence.treePids) {
      if (Number.isInteger(item)) push(item, evidence?.processStartedAt ?? null)
      else push(item?.pid, item?.processStartedAt ?? item?.startedAt)
    }
  }
  if (Array.isArray(evidence?.residualPids)) {
    for (const pid of evidence.residualPids) push(pid, null)
  }
  if (roots.length === 0 && Number.isInteger(evidence?.pid)) push(evidence.pid, evidence?.processStartedAt ?? null)
  return roots
}

// 进程证据是否确认无写入者。返回 { ok, reason, degraded }。
async function checkWriters({ evidence, state, lastWriteAt, listProcessesImpl, exclusionRoots, now, bootTimeMs }) {
  const readableEvidence = Boolean(evidence && typeof evidence === 'object')
  if (readableEvidence && NON_WRITER_STAGES.has(evidence.stage)) return { ok: true }
  const restarted = Number.isFinite(bootTimeMs) && bootTimeMs > lastWriteAt && bootTimeMs <= now + BOOT_CLOCK_SLACK_MS
  if (!readableEvidence && !restarted) {
    return { ok: false, reason: '缺少进程证据；无法证明升级后已重启本机，不能确认无写入者' }
  }
  let rows
  try { rows = await listProcessesImpl() } catch { rows = null }
  if (!Array.isArray(rows)) {
    if (!restarted) return { ok: false, reason: '无法查询系统进程，不能确认写入者已退出' }
    rows = []
  }
  // 权限不足:快照里看不到该 pid 不能当作"不存在"
  if (rows.unreadable === true) {
    return { ok: false, reason: '进程快照不完整(存在无法读取的进程)，不能确认写入者已退出' }
  }
  // 同一安装/操作目录内的写入者(进程命令行含受管根或 slot)必须全部退出
  const exclusionHits = exclusionRoots.length === 0 ? [] : rows.filter((row) => {
    if (typeof row.commandLine !== 'string' || !row.commandLine) return false
    const normalized = row.commandLine.toLowerCase()
    return exclusionRoots.some((rootPath) => normalized.includes(rootPath))
  })
  if (exclusionHits.length > 0) {
    return { ok: false, reason: '发现操作目录内的进程仍在运行(pid ' + exclusionHits.map((row) => row.pid).join(',') + ')，需人工核验' }
  }
  if (readableEvidence) {
    const roots = rootsOf(evidence)
    if (roots.length === 0) {
      if (!restarted) return { ok: false, reason: '进程证据缺少可核验的 pid/启动时间，无法确认写入者已退出' }
    } else {
      if (roots.some((root) => !Number.isFinite(root.startedAt))) {
        const stillThere = roots.filter((root) => !Number.isFinite(root.startedAt) && rows.some((row) => row?.pid === root.pid))
        return {
          ok: false,
          reason: stillThere.length > 0
            ? '进程身份无法核验(pid ' + stillThere.map((root) => root.pid).join(',') + ' 仍存在但缺启动时间)，需人工确认'
            : '进程证据缺少启动时间，无法核验进程身份',
        }
      }
      for (const root of roots) {
        if (processAlive(rows, root.pid, root.startedAt, PROCESS_TOLERANCE_MS)) {
          return { ok: false, reason: '写入进程仍存活(pid ' + root.pid + ')，请等待其退出后重试' }
        }
      }
    }
  }
  // 任何根进程仍存在但启动时间不可核验(无法排除 PID 复用)时阻断,不自行假定仍在写
  return { ok: true, restartedAfterWrite: restarted }
}

// 锁对象里的持有者 pid 与启动时间:
// 真实进程启动字段优先(lock.processStartedAt / lock.process.creationTime); lock.startedAt 是
// 升级开始时间,仅作为"进程启动时间"的旧字段兜底,但判断存活时只接受进程启动时间语义。
function lockHolderInfo(lockValue) {
  const pid = Number.isInteger(lockValue?.pid) ? lockValue.pid : (Number.isInteger(lockValue?.ownerPid) ? lockValue.ownerPid : null)
  const processStartedAt = Number.isFinite(lockValue?.processStartedAt) ? lockValue.processStartedAt
    : Number.isFinite(lockValue?.processCreationTime) ? lockValue.processCreationTime
    : null
  return { pid, processStartedAt, startedAt: Number.isFinite(lockValue?.startedAt) ? lockValue.startedAt : null }
}

// 锁持有者是否仍存活:
// - 有真实进程启动时间: 与快照绝对值比对(容差), 一致 → 存活; 不匹配 → PID 复用(已退出)。
// - 只有锁 created/startedAt 时间: 进程启动晚于锁创建时间 + 容差 → PID 复用(已退出);
//   进程启动早于或等于锁创建时间 → 仍可能是原持锁进程(长时间运行宿主), 必须按存活阻断,
//   不能因 |差值| 过大而判死。
async function readLockHolder(layout, lockValue, listProcessesImpl) {
  const { pid, processStartedAt, startedAt } = lockHolderInfo(lockValue)
  if (!pid) return { alive: false, confirmed: false }
  let rows
  try { rows = await listProcessesImpl() } catch { rows = null }
  if (!Array.isArray(rows)) return { alive: true, confirmed: false }
  const row = rows.find((item) => item?.pid === pid)
  if (!row) return { alive: false, confirmed: false }
  if (Number.isFinite(processStartedAt) && Number.isFinite(row.startedAt)) {
    return { alive: Math.abs(row.startedAt - processStartedAt) <= PROCESS_TOLERANCE_MS, confirmed: true }
  }
  if (Number.isFinite(startedAt) && Number.isFinite(row.startedAt)) {
    // 进程在锁创建之后才启动 → PID 已被复用,原持锁者已退出
    if (row.startedAt > startedAt + PROCESS_TOLERANCE_MS) return { alive: false, confirmed: true }
    return { alive: true, confirmed: false }
  }
  // 进程号存在但启动时间不可核验:不自行假定仍在写,但也不能释放
  return { alive: true, confirmed: false }
}

// 隔离/旧记录重入的安全判定: 仅当进程证据可读、含 pid+启动时间且确认进程不存在(或启动时间不匹配)时返回 true。
async function safeEvidenceProvesExited(evidence, listProcessesImpl) {
  if (!evidence || typeof evidence !== 'object' || evidence.stage === 'switch') return false
  const roots = rootsOf(evidence)
  if (roots.length === 0 || roots.some((root) => !Number.isFinite(root.startedAt))) return false
  let rows
  try { rows = await listProcessesImpl() } catch { return false }
  if (!Array.isArray(rows) || rows.unreadable === true) return false
  for (const root of roots) {
    if (processAlive(rows, root.pid, root.startedAt, PROCESS_TOLERANCE_MS)) return false
    // 快照缺少该 pid → 已不在进程表; 启动时间不匹配由 processAlive 判 false
  }
  return true
}

function blocked(operationId, summary, details = []) {
  return { kind: 'blocked', operationId: operationId ?? null, summary, details, canRecover: false }
}

function isSameOperation(lockValue, state) {
  return !lockValue || lockValue.operationId === state?.operationId
}

// 纯只读:绝不写盘。返回 null 或约定 recovery 对象。
export async function diagnoseRecovery({
  layout,
  platform = process.platform,
  now = Date.now(),
  listProcessesImpl = listProcesses,
  runningPackage = null,
  profileId,
  currentProcessPid = null,
  bootTimeMs: bootTimeMsInput = null,
  entryPaths = null,
} = {}) {
  if (!layout?.root) return null
  let state
  try {
    const raw = await readFile(join(layout.root, 'state.json'), 'utf8')
    try {
      const parsed = JSON.parse(raw)
      state = parsed && typeof parsed === 'object' ? parsed : null
      if (!state) return blocked(null, '升级状态文件损坏，无法确认操作归属', ['state.json 内容无法识别，请人工核验管理目录'])
    } catch {
      return blocked(null, '升级状态文件损坏，无法确认操作归属', ['state.json 解析失败，请人工核验管理目录'])
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') return blocked(null, '无法读取升级状态，无法确认操作归属', [String(error?.message ?? error)])
    state = null
  }
  const lockInfo = await readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
  const evidenceInfo = await readJsonFile(join(layout.root, 'process-evidence.json'))
  if (!state && !lockInfo.exists && !evidenceInfo.exists) return null
  if (!state) {
    return blocked(null, '存在残留升级文件但缺少可核验的升级状态', ['state.json 缺失，请人工核验 upgrade.lock 与安装槽'])
  }
  const operationId = typeof state.operationId === 'string' && state.operationId ? state.operationId : null
  if (!operationId) return blocked(null, '升级状态缺少 operationId，无法确认归属', ['state.json 缺少 operationId'])
  if (lockInfo.broken) return blocked(operationId, '升级锁内容损坏，无法确认归属', ['upgrade.lock 解析失败，请人工核验'])
  if (lockInfo.exists && !isSameOperation(lockInfo.value, state)) {
    return blocked(operationId, '残留升级锁不属于当前记录的操作', ['锁内 operationId 与 state.json 不一致，请人工核验'])
  }
  const lockValue = lockInfo.exists ? lockInfo.value : null
  if (lockValue?.isolated === true || state.lockIsolated === true) {
    // 隔离锁: 仅当进程证据能明确证明原写入者已退出(pid/启动时间不匹配或进程不存在)时才继续;
    // 否则保持阻断(无法确认)
    const evidenceProvesWriterGone = Boolean(evidenceInfo.value && !evidenceInfo.broken)
      && await safeEvidenceProvesExited(evidenceInfo.value, listProcessesImpl)
    if (!evidenceProvesWriterGone) {
      return blocked(operationId, '升级锁已标记隔离，需人工核验写入进程', ['无法确认旧进程已退出，不自动释放'])
    }
  }
  if (state.phase === 'failed') {
    if (!lockInfo.exists) return null
    // 失败状态残留锁: 若状态/锁标记了恢复中断(或隔离)且进程证据证明写入者已退出,允许重入完成清锁;
    // 否则按人工核验阻断。
    const interrupted = state.recoveryInterrupted === true || lockValue?.recoveryInterrupted === true
      || lockValue?.isolated === true || state.lockIsolated === true
    const evidenceGone = Boolean(evidenceInfo.value && !evidenceInfo.broken)
      && await safeEvidenceProvesExited(evidenceInfo.value, listProcessesImpl)
    if (interrupted && evidenceGone) {
      return { kind: 'recoverable', operationId, summary: '恢复中断且证据证明写入者已退出，可重入完成释放锁', details: ['状态已是失败，锁为恢复中断残留'], canRecover: true, interruptedRecovery: true }
    }
    return blocked(operationId, '失败状态残留升级锁，需人工核验后处理', ['锁与失败的 state 并存，不自动释放'])
  }
  if (evidenceInfo.broken) return blocked(operationId, '进程证据文件损坏，无法确认写入者', ['process-evidence.json 解析失败，请人工核验'])
  const evidence = evidenceInfo.value
  if (evidence && evidence.operationId !== operationId) {
    return blocked(operationId, '进程证据不属于当前记录的操作', ['process-evidence.json 的 operationId 不一致，请人工核验'])
  }
  // 锁持有者(pid)仍存活 → 升级仍在进行,禁止释放(blocked 且说明原因)
  if (lockInfo.exists) {
    const lockHolder = await readLockHolder(layout, lockValue, listProcessesImpl)
    if (lockHolder.alive && lockHolder.confirmed) {
      return blocked(operationId, '锁持有者进程仍存活(pid ' + lockHolderInfo(lockValue).pid + ')，升级仍在进行中，禁止释放', ['锁持有者进程存活'])
    }
    if (lockHolder.alive && !lockHolder.confirmed) {
      return blocked(operationId, '锁持有者进程身份无法核验(pid ' + lockHolderInfo(lockValue).pid + ')，需人工确认', ['锁持有者缺启动时间或进程快照不可读，不自动释放'])
    }
  }
  const phase = typeof state.phase === 'string' ? state.phase : 'unknown'
  if (SWITCHED_PHASES.has(phase)) {
    return { kind: 'running', operationId, summary: '升级已切换，等待重启/健康核验', details: ['当前阶段 ' + phase + '，不自动恢复'], canRecover: false }
  }
  if (phase !== 'indeterminate' && !RECOVERABLE_PHASES.has(phase)) {
    return blocked(operationId, '升级状态处于未知阶段', ['phase=' + String(state.phase)])
  }
  const details = []
  if (state.error) details.push('上次错误: ' + String(state.error))
  if (state.slot) details.push('目标槽: ' + state.slot)
  if (evidence?.error?.message) details.push('进程错误: ' + String(evidence.error.message))
  if (profileId != null && state.profileId != null && state.profileId !== profileId) {
    return blocked(operationId, '升级记录属于其它 profile，禁止恢复', details)
  }
  const originalPackage = layout.originalPackage
  const running = runningPackage ?? originalPackage
  // 运行槽可为原包或 A/B 任一受管槽; 只有确认位于受管布局内才接受
  const managedPackages = [layout.a, layout.b].filter(Boolean).map((slot) => join(slot, 'node_modules', '@deepseek-ai', 'dsh'))
  const allowedPackages = [originalPackage, ...managedPackages]
  if (!allowedPackages.some((pkg) => samePath(running, pkg, platform))) {
    return blocked(operationId, '运行进程不在受管安装槽内，需人工确认', [...details, '运行包: ' + String(running)])
  }
  // state.runningPackage 必须与传入运行包一致(操作归属)
  if (state.runningPackage && !samePath(state.runningPackage, running, platform)) {
    return blocked(operationId, '升级记录运行包与当前运行包不一致，需人工确认', [...details, '记录: ' + String(state.runningPackage), '当前: ' + String(running)])
  }
  // 实际选中入口(链接):无链接或指向原安装 → 未切换;指向 A/B 需与 state.targetPackage 完全一致才算已切换
  const link = await readLinkTarget(layout.link).catch(() => ({ kind: 'unknown', target: null }))
  if (link.target) { try { link.target = await realpath(link.target) } catch { /* 目标槽未安装时保留原链接串 */ } }
  const linkIsOriginal = link.kind === 'none' || (link.kind === 'link' && samePath(link.target, originalPackage, platform))
  const linkIsTarget = link.kind === 'link' && state.targetPackage && samePath(link.target, state.targetPackage, platform)
  if (!linkIsOriginal && !linkIsTarget) {
    return blocked(operationId, '安装链接状态与记录不符，需人工确认', [...details, 'dsh_link: ' + String(link.target ?? link.kind)])
  }
  if (linkIsTarget) {
    return blocked(operationId, '安装链接已指向新槽，升级已提交，需人工确认启动/健康状态', [...details, 'dsh_link: ' + String(link.target)])
  }
  // 原包运行但链接已指向新槽 → 提交迹象,人工确认
  const originalPackagePath = samePath(running, originalPackage, platform)
  if (!originalPackagePath) {
    return blocked(operationId, '运行进程不在原安装包上，与未提交记录不符，需人工确认', [...details, '运行包: ' + String(running)])
  }
  // 安全模式清单/启动选择被改动 → 提交迹象,人工确认
  const safeModeChange = await detectSafeModeChange(layout, state, profileId)
  if (safeModeChange) return blocked(operationId, safeModeChange, details)
  const commandEntryChange = await detectCommandEntryChange(layout, entryPaths, platform)
  if (commandEntryChange) return blocked(operationId, commandEntryChange, details)
  const lockMtime = lockInfo.exists ? await mtimeOf(join(layout.root, UPGRADE_LOCK_FILE)) : null
  const stateMtime = await mtimeOf(join(layout.root, 'state.json'))
  const evidenceMtime = evidenceInfo.exists ? await mtimeOf(join(layout.root, 'process-evidence.json')) : null
  const lockStartedAt = Number.isFinite(lockValue?.startedAt) ? lockValue.startedAt : null
  const lastWriteAt = Math.max(
    0,
    stateMtime ?? 0,
    lockMtime ?? 0,
    evidenceMtime ?? 0,
    Number.isFinite(state.startedAt) ? state.startedAt : 0,
    lockStartedAt ?? 0,
  )
  if (lastWriteAt > now + BOOT_CLOCK_SLACK_MS) {
    return blocked(operationId, '升级记录时间晚于当前时间，时钟异常，无法确认状态', details)
  }
  const bootTimeMs = bootTimeMsInput ?? await trustedBootTimeMs()
  const writers = await checkWriters({
    evidence,
    state,
    now,
    lastWriteAt,
    listProcessesImpl,
    exclusionRoots: [layout.root, layout.a, layout.b].filter(Boolean).map((path) => path.toLowerCase()),
    bootTimeMs,
  })
  if (!writers.ok) {
    return blocked(operationId, writers.reason, [...details, writers.reason])
  }
  return {
    kind: 'recoverable',
    operationId,
    summary: '升级在切换前中断，确认无写入进程且未切换，可恢复为失败并释放锁',
    details: [...details, '确认写入者已退出、链接仍指向原安装'],
    canRecover: true,
  }
}

// 安全模式清单被改动(提交迹象): 存在 safe-mode.json 或 profile bundle 选择与记录不符
async function detectSafeModeChange(layout, state, profileId) {
  const recordInfo = await readJsonFile(join(layout.root, 'safe-mode.json'))
  if (recordInfo.exists) {
    const record = recordInfo.value
    if (record && state?.operationId && record.operationId === state.operationId) {
      // 本次升级的冷安全模式记录存在即说明进入过提交窗口
      return '存在本次升级的安全模式记录，升级已进入提交窗口，需人工确认'
    }
    if (!record) return '安全模式记录损坏，无法确认清单未被改动'
    return '存在未处理的安全模式记录，无法确认清单未被改动'
  }
  if (profileId) {
    try {
      const manifest = JSON.parse(await readFile(join(profileId, 'package.json'), 'utf8'))
      if (Array.isArray(manifest?.dsh?.profile?.bundles)) {
        // 无法从无记录推断"是否被本次改过",仅当升级记录声明了改动才判断
        if (state?.bundleChange === true) return '升级记录声明改动过启动清单，需人工确认'
      }
    } catch { /* profile 清单缺失不构成提交迹象 */ }
  }
  return null
}

// 命令入口被改写(提交迹象): 入口指向本插件的 dsh_link 说明命令入口已被切换过
function defaultEntryPaths(layout, platform = process.platform) {
  if (Array.isArray(layout.entryPaths) && layout.entryPaths.length > 0) return layout.entryPaths
  const prefix = layout.prefix
  if (!prefix) return []
  return platform === 'win32'
    ? ['dsh', 'dsh.cmd', 'dsh.ps1'].map((name) => join(prefix, name))
    : [join(prefix, 'bin', 'dsh')]
}

async function detectCommandEntryChange(layout, entryPaths = null, platform = process.platform) {
  const entries = entryPaths ?? defaultEntryPaths(layout, platform)
  for (const path of entries) {
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink()) {
        const target = await realpath(path)
        if (samePath(target, layout.link) || String(target).includes('.dsh-maintain' + '/')) return '命令入口已指向受管链接，存在切换提交迹象，需人工确认'
      } else if (info.isFile()) {
        const text = await readFile(path, 'utf8').catch(() => '')
        if (text.includes('dsh_link')) return '命令入口已改写为受管链接，存在切换提交迹象，需人工确认'
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return null
    }
  }
  return null
}

async function mtimeOf(path) {
  try { return (await lstat(path)).mtimeMs } catch { return null }
}

async function trustedBootTimeMs() {
  // 本机开机时间:仅在同一台机器上可证明"升级写入发生在重启前"。查询失败返回 null,不推断。
  try {
    const seconds = Number(await readFile('/proc/stat', 'utf8').then((text) => text.match(/^btime\s+(\d+)/m)?.[1]))
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  } catch {}
  try {
    const { execFile } = await import('node:child_process')
    const { platform } = process
    if (platform === 'win32') {
      const out = await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '((Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUniversalTime().ToString("o")'],
      { windowsHide: true, timeout: 10 * 1000 }, (error, stdout) => resolve(error ? '' : String(stdout).trim().split(/\r?\n/).pop())))
      const value = Date.parse(out)
      return Number.isFinite(value) ? value : null
    }
    if (platform === 'darwin') {
      const out = await new Promise((resolve) => execFile('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { timeout: 10 * 1000 },
        (error, stdout) => resolve(error ? '' : String(stdout))))
      const seconds = out.match(/sec\s*=\s*(\d+)/)?.[1]
      return seconds ? Number(seconds) * 1000 : null
    }
  } catch {}
  return null
}

export function manualRecoverySteps(layout) {
  const root = layout?.root ? '管理目录(' + layout.root + ')' : '受管管理目录'
  return [
    '停止所有正在运行或安装的 dsh 进程，确认相关 npm/验证子进程也已退出',
    '核对 ' + root + ' 下 state.json、upgrade.lock、process-evidence.json 的 operationId 是否一致',
    '核对 dsh_link 仍指向原安装、命令入口未被改写；若已切换请勿回退代码，先确认新版运行与健康',
    '确认无写入者且未切换后，再次从面板发起恢复；无法确认时请保留现场并人工处理',
  ]
}

async function readRecoveryArchive(layout) {
  const info = await readJsonFile(join(layout.root, 'recovery.json'))
  return info.value
}

// 状态/预检使用的恢复视图:有残留锁、不确定状态或已恢复留档时才返回非 null。
export async function readRecoveryView(options = {}) {
  const layout = options?.layout
  if (!layout?.root) return null
  let state = null
  try { state = await readManagedState(layout) } catch { state = undefined }
  const archive = await readRecoveryArchive(layout)
  const lockInfo = await readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
  if (state && state.phase === 'failed' && !lockInfo.exists) {
    if (archive && archive.operationId === state.operationId && archive.phase === 'failed') {
      return { kind: 'recovered', operationId: archive.operationId, summary: '上次失败升级已恢复为失败状态并释放锁', details: arrayOr(archive.details), canRecover: false }
    }
    return null
  }
  if (lockInfo.exists) return diagnoseRecovery(options)
  if (state && state.phase === 'indeterminate') return diagnoseRecovery(options)
  return null
}

function arrayOr(value, fallback = []) {
  return Array.isArray(value) ? value.filter((row) => typeof row === 'string') : fallback
}

export class RecoveryRefusedError extends Error {
  constructor(recovery) {
    super(recovery?.summary ?? '恢复被阻断')
    this.name = 'RecoveryRefusedError'
    this.status = 409
    this.recovery = recovery
  }
}

// 恢复执行:整体在 managed-state 状态锁内复查,写留档与状态,最后释放升级锁。
export async function recoverOperation({
  layout,
  operationId,
  runningPackage,
  profileId,
  platform = process.platform,
  now = Date.now,
  listProcessesImpl = listProcesses,
  readEvidence = readProcessEvidence,
} = {}) {
  if (!layout?.root) throw new RecoveryRefusedError(blocked(operationId ?? null, '受管安装不可用，无法恢复'))
  if (typeof operationId !== 'string' || operationId.trim().length === 0) {
    throw new RecoveryRefusedError(blocked(null, 'operationId 不能为空'))
  }
  let lockRemoved = false
  const result = await updateManagedStateResult(layout, async (state) => {
    const current = state && typeof state === 'object' ? state : null
    const lockInfo = await readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
    const evidence = await readEvidence(layout)
    const view = await diagnoseRecovery({ layout, runningPackage, profileId, platform, now: now(), listProcessesImpl })
    if (!view || view.kind !== 'recoverable') {
      throw new RecoveryRefusedError(view ?? blocked(operationId, '当前没有可恢复的升级记录', []))
    }
    if (view.operationId !== operationId) {
      throw new RecoveryRefusedError(blocked(operationId, '请求的 operationId 与当前可恢复操作不一致', ['当前可恢复: ' + view.operationId]))
    }
    if (!current || current.operationId !== operationId) {
      throw new RecoveryRefusedError(blocked(operationId, '升级记录已变更，恢复中止', []))
    }
    const lockAtStart = lockInfo.exists ? lockInfo.value : null
    if (view.interruptedRecovery === true) {
      // 恢复中断重入: 状态已是失败,仅补留档与释放原锁,不重写状态主体
      const check = await readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
      if (!lockAtStart || !check.exists || !sameLock(check.value, lockAtStart)) return null
      await rm(join(layout.root, UPGRADE_LOCK_FILE), { force: true })
      lockRemoved = true
      return { ...current, recoveryInterrupted: false }
    }
    const archive = {
      operationId,
      recoveredAt: now(),
      previousPhase: current.phase ?? null,
      phase: 'failed',
      slot: current.slot ?? null,
      targetVersion: current.targetVersion ?? null,
      previousVersion: current.previousVersion ?? null,
      error: current.error ?? null,
      evidence: {
        stage: evidence?.stage ?? null,
        pid: evidence?.pid ?? null,
        processStartedAt: evidence?.processStartedAt ?? null,
        timedOut: evidence?.timedOut === true,
        stillRunning: evidence?.stillRunning === true,
        error: evidence?.error?.message ?? null,
      },
      details: view.details ?? [],
      lock: lockAtStart ? {
        operationId: lockAtStart.operationId ?? null,
        pid: lockAtStart.pid ?? null,
        startedAt: lockAtStart.startedAt ?? null,
      } : null,
    }
    const merged = [...(Array.isArray(current.recoveryHistory) ? current.recoveryHistory : []), archive]
    const next = {
      ...current,
      phase: 'failed',
      error: current.error ?? '升级中断，已通过恢复收敛为失败状态',
      failedAt: now(),
      recoveryHistory: merged.slice(-10),
      recovery: archive,
    }
    await writeRecoveryArchive(layout, archive)
    if (lockAtStart) {
      // 仍在状态锁内:复核升级锁身份未变才删除,防止误删并发产生的新锁。
      const check = await readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
      if (!check.exists || !sameLock(check.value, lockAtStart)) return null
      await rm(join(layout.root, UPGRADE_LOCK_FILE), { force: true })
      lockRemoved = true
    }
    return next
  })
  const committed = result?.updated === true
  if (!committed && !lockRemoved) {
    // 锁身份在恢复期间变化:状态未写,保持阻断。
    throw new RecoveryRefusedError(blocked(operationId, '恢复期间升级锁发生变化，请重试', ['upgrade.lock 已被其它操作更新']))
  }
  return { recovery: { kind: 'recovered', operationId, summary: '升级已恢复为失败状态并释放锁', details: arrayOr(result?.value?.recovery?.details), canRecover: false } }
}

export function refusalOf(error) {
  if (error instanceof RecoveryRefusedError || error?.recovery) return error.recovery
  return blocked(null, error?.message ?? String(error))
}

export async function readLock(layout) {
  if (!layout?.root) return { exists: false, value: null }
  return readJsonFile(join(layout.root, UPGRADE_LOCK_FILE))
}

export { STATE_LOCK_FILE, UPGRADE_LOCK_FILE, randomUUID }
