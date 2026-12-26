import { mkdir, open, readFile, rename, rm, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseSemver } from './core.mjs'
import { selectInactiveSlot, clearInactiveSlot, activateInstallation } from './managed-layout.mjs'
import { runProcess } from './managed-process.mjs'
import { saveManagedState } from './managed-state.mjs'

export const MANAGED_TIMEOUT_MS = 10 * 60 * 1000
const PROCESS_EVIDENCE_FILE = 'process-evidence.json'
const EVIDENCE_TAIL_LIMIT = 16 * 1024

// 候选验证超时:依赖树检查与CLI冒烟均为本地短操作,远短于安装时长
const MANAGED_VALIDATE_TIMEOUT_MS = 60 * 1000

export async function findNpmCli(execPath = process.execPath) {
  const node = await realpath(execPath)
  const dir = dirname(node)
  const candidates = [
    join(dir, 'node_modules/npm/bin/npm-cli.js'),
    join(dir, '../lib/node_modules/npm/bin/npm-cli.js'),
    join(dir, '../share/nodejs/npm/bin/npm-cli.js'),
    join(dir, '../share/npm/bin/npm-cli.js'),
  ]
  for (const path of candidates) {
    try { if ((await stat(path)).isFile()) return await realpath(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  throw new Error('当前Node旁未发现npm-cli.js，不使用任意PATH shell替代')
}

export async function installCandidate({ slot, version, registryBase, env, npmCli, nodePath = process.execPath, onOutput, onProgress, stage = 'install', operationId = null, outputPath = null }) {
  const args = [npmCli || await findNpmCli(nodePath), 'install', '--prefix', slot, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund']
  if (registryBase) args.push('--registry', registryBase)
  return runProcess({ executable: nodePath, args, cwd: slot, env, timeoutMs: MANAGED_TIMEOUT_MS, onOutput, onProgress, stage, operationId, outputPath })
}

export function createCandidateEnvironment(layout) {
  const home = join(layout.root, 'candidate-home')
  const npmCache = join(layout.root, 'npm-cache')
  const npmUserConfig = join(layout.root, 'npmrc')
  const profile = join(home, '.dsh', 'profiles', 'web')
  const managedRoot = resolve(layout.root).toLowerCase()
  for (const path of [home, npmCache, npmUserConfig, profile]) {
    const normalized = resolve(path).toLowerCase()
    if (normalized !== managedRoot && !normalized.startsWith(managedRoot + '\\') && !normalized.startsWith(managedRoot + '/')) {
      throw new Error('候选隔离路径必须位于受管目录: ' + path)
    }
  }
  const env = {}
  const windows = process.platform === 'win32'
  const allowed = windows
    ? ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERDOMAIN', 'USERNAME', 'OS', 'PROCESSOR_ARCHITECTURE']
    : ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL', 'TERM']
  for (const key of allowed) if (process.env[key] !== undefined) env[key] = process.env[key]
  if (windows) {
    env.APPDATA = join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = join(home, 'AppData', 'Local')
    const root = resolve(home)
    const drive = root.match(/^[A-Za-z]:/)?.[0]
    if (!drive) throw new Error('候选HOME必须位于Windows本地驱动器')
    env.HOMEDRIVE = drive
    env.HOMEPATH = root.slice(drive.length)
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: join(home, '.dsh'),
    npm_config_cache: npmCache,
    npm_config_userconfig: npmUserConfig,
    npm_config_global: 'false',
  }
}

// 候选验证:依赖树完整性(npm ls)+ 候选CLI真实执行(--version,自然退出,不起服务)。
// 切换前全局命令入口仍指向旧版,候选只能以 node 直接执行其 bin 验证;
// 失败分支透传 timedOut/stillRunning,编排器据此决定锁保留语义
export async function validateCandidate({ slot, candidatePackage, env, nodePath = process.execPath, npmCli, onProgress, operationId = null, outputPath = null }) {
  const npm = npmCli || await findNpmCli(nodePath)
  const tree = await runProcess({
    executable: nodePath,
    args: [npm, 'ls', '--omit=dev', '--prefix', slot],
    cwd: slot,
    env,
    timeoutMs: MANAGED_VALIDATE_TIMEOUT_MS,
    stage: 'validate',
    operationId,
    outputPath,
    onProgress,
  })
  if (!tree.ok) {
    return { ...tree, ok: false, error: tree.error, stderrTail: tree.stderrTail || '依赖树检查失败' }
  }
  const manifest = JSON.parse(await readFile(join(candidatePackage, 'package.json'), 'utf8'))
  const boot = await runProcess({
    executable: nodePath,
    args: [join(candidatePackage, manifest.bin.dsh), '--version'],
    cwd: candidatePackage,
    env,
    timeoutMs: MANAGED_VALIDATE_TIMEOUT_MS,
    stage: 'validate',
    operationId,
    outputPath,
    onProgress,
  })
  if (!boot.ok) {
    return { ...boot, ok: false, error: boot.error, stderrTail: boot.stderrTail || boot.stdoutTail || '候选CLI版本探针失败' }
  }
  return { ok: true }
}

export async function performManagedUpgrade({ layout, runningPackage, targetVersion, registryBase, env,
  install = installCandidate, validate, beforeSwitch, withSwitchLock = (commit) => commit(), assertCanSwitch, activate = activateInstallation, onPhase = () => {}, onOutput = () => {}, activePackages = [], operationId = randomUUID(), nodePath, npmCli, previousVersion = null, profileId,
  openUpgradeLock = open, saveState = saveManagedState, stoppedWork = null }) {
  if (!parseSemver(targetVersion)) throw new Error('必须指定合法精确版本')
  if (typeof validate !== 'function' || typeof beforeSwitch !== 'function') throw new Error('缺少隔离验证或提交前门控')
  await mkdir(layout.root, { recursive: true })
  const lockPath = join(layout.root, 'upgrade.lock')
  let handle
  try { handle = await openUpgradeLock(lockPath, 'wx') } catch (error) {
    if (error.code === 'EEXIST') throw new Error('升级锁存在(残留待人工核验,内容含 operationId/pid/startedAt): ' + lockPath)
    throw error
  }
  let keepLock = false
  let switched = false
  let activationStarted = false
  let operationRecorded = false
  let latestEvidence = null
  const logDir = join(layout.root, 'log')
  const outputPath = join(logDir, 'process-' + operationId + '.log')
  const evidencePath = join(layout.root, PROCESS_EVIDENCE_FILE)
  const state = {
    operationId, targetVersion, previousVersion, prefix: layout.prefix, originalPackage: layout.originalPackage,
    runningPackage, profileId, phase: 'accepted', startedAt: Date.now(), bin: layout.bin, outputPath,
    ...(Array.isArray(stoppedWork) ? { stoppedWork } : {}),
  }
  const persistEvidence = async (evidence) => {
    latestEvidence = evidence
    state.processEvidence = evidence
    const temp = evidencePath + '.' + randomUUID() + '.next'
    try {
      await mkdir(layout.root, { recursive: true })
      await writeFile(temp, JSON.stringify(evidence, null, 2), 'utf8')
      await rename(temp, evidencePath)
    } catch {
      try { await writeFile(evidencePath, JSON.stringify(evidence, null, 2), 'utf8') } catch {}
      try { await rm(temp, { force: true }) } catch {}
    }
  }
  const normalizeProcessEvidence = (result, stage) => {
    if (!result || typeof result !== 'object') return null
    const progress = Array.isArray(result.progress) ? result.progress.slice(-50) : []
    const last = progress.at(-1) ?? null
    const startedAt = Number.isFinite(result.startedAt) ? result.startedAt : null
    const endedAt = Number.isFinite(result.endedAt) ? result.endedAt : Date.now()
    const stdoutTail = String(result.stdoutTail ?? '').slice(-EVIDENCE_TAIL_LIMIT)
    const stderrTail = String(result.stderrTail ?? '').slice(-EVIDENCE_TAIL_LIMIT)
    const stillRunning = result.stillRunning === true
    const timedOut = result.timedOut === true
    const ok = result.ok === true
    const error = result.error ?? (ok ? null : {
      code: timedOut ? 'PROCESS_TIMEOUT' : stillRunning ? 'PROCESS_STILL_RUNNING' : (stderrTail || stdoutTail) ? 'PROCESS_EXIT' : 'PROCESS_OUTPUT',
      phase: stage,
      message: stderrTail || stdoutTail || (timedOut ? '阶段 ' + stage + ' 超时' : '阶段 ' + stage + ' 失败'),
      outputPath: result.outputPath ?? outputPath,
    })
    if (error && !error.outputPath) error.outputPath = result.outputPath ?? outputPath
    return {
      operationId,
      stage,
      executable: result.executable ?? null,
      argsTail: Array.isArray(result.argsTail) ? result.argsTail.slice(-4) : [],
      pid: result.pid ?? null,
      processStartedAt: result.processStartedAt ?? null,
      startedAt,
      endedAt,
      durationMs: Number.isFinite(result.durationMs) ? result.durationMs : (startedAt === null ? null : Math.max(0, endedAt - startedAt)),
      timeoutMs: result.timeoutMs ?? (stage === 'install' ? MANAGED_TIMEOUT_MS : stage === 'validate' ? MANAGED_VALIDATE_TIMEOUT_MS : null),
      code: result.code ?? null,
      signal: result.signal ?? null,
      timedOut,
      stillRunning,
      stillRunningKnown: result.stillRunning !== undefined,
      stillRunningConfirmed: result.stillRunningConfirmed === true,
      residualPids: Array.isArray(result.residualPids) ? result.residualPids : [],
      roots: Array.isArray(result.roots) ? result.roots : [],
      outputPath: result.outputPath ?? outputPath,
      stdoutTail,
      stderrTail,
      lastProgressAt: result.lastProgressAt ?? last?.at ?? null,
      lastProgressText: result.lastProgressText ?? last?.text ?? '',
      progress,
      error,
    }
  }
  const phase = async value => {
    state.phase = value
    state.processEvidence = latestEvidence
      ? { ...latestEvidence, phase: value }
      : { ...(state.processEvidence ?? {}), operationId, phase: value, startedAt: state.startedAt, lastProgressAt: Date.now(), lastProgressText: '阶段 ' + value }
    await saveState(layout, state)
    operationRecorded = true
    onPhase({ ...state })
  }
  try {
    await handle.writeFile(JSON.stringify({ operationId, pid: process.pid, startedAt: state.startedAt, role: 'upgrade' }))
    const slot = await selectInactiveSlot(layout, runningPackage)
    await phase('preparing')
    await clearInactiveSlot(layout, slot, runningPackage, { activePackages })
    await phase('installing')
    const candidateEnv = env ?? createCandidateEnvironment(layout)
    state.candidateHome = candidateEnv.HOME
    const installStartedAt = Date.now()
    const result = await install({
      slot, version: targetVersion, registryBase, env: candidateEnv, nodePath, npmCli, onOutput,
      onProgress: (event) => { if (event?.text) state.processEvidence = { ...(state.processEvidence ?? {}), lastProgressAt: event.at, lastProgressText: event.text, stage: 'install' } },
      stage: 'install', operationId, outputPath,
    })
    if (!result.ok) {
      const evidence = normalizeProcessEvidence({ ...result, startedAt: result.startedAt ?? installStartedAt, endedAt: result.endedAt ?? Date.now(), stage: 'install', operationId, outputPath }, 'install')
      await persistEvidence(evidence)
      const stillWriting = evidence.stillRunning === true || evidence.stillRunningConfirmed === true || evidence.residualPids.length > 0
      keepLock = stillWriting || (!evidence.stillRunningKnown && (result.timedOut === true || result.stillRunning === true))
      const message = evidence.error?.message || evidence.stderrTail || evidence.stdoutTail || 'npm安装失败'
      throw Object.assign(new Error(message), { phase: 'installing', evidence, stillRunning: stillWriting, timedOut: evidence.timedOut, lockIsolated: stillWriting })
    }
    const pkg = join(slot, 'node_modules/@deepseek-ai/dsh')
    const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
    if (manifest.name !== '@deepseek-ai/dsh' || manifest.version !== targetVersion || manifest.bin?.dsh !== layout.bin) throw new Error('候选版本或bin不符合精确安装目标')
    await phase('validating')
    const validateStartedAt = Date.now()
    const validation = await validate({
      slot, candidatePackage: pkg, targetVersion, env: candidateEnv, nodePath, npmCli,
      onProgress: (event) => { if (event?.text) state.processEvidence = { ...(state.processEvidence ?? {}), lastProgressAt: event.at, lastProgressText: event.text, stage: 'validate' } },
      operationId, outputPath,
    })
    if (!validation || validation.ok !== true) {
      const evidence = normalizeProcessEvidence({ ...validation, startedAt: validation?.startedAt ?? validateStartedAt, endedAt: validation?.endedAt ?? Date.now(), stage: 'validate', operationId, outputPath }, 'validate')
      await persistEvidence(evidence)
      const stillWriting = evidence.stillRunning === true || evidence.stillRunningConfirmed === true || evidence.residualPids.length > 0
      keepLock = stillWriting || (!evidence.stillRunningKnown && (validation?.timedOut === true || validation?.stillRunning === true))
      const message = evidence.error?.message || evidence.stderrTail || evidence.stdoutTail || '候选验证失败'
      throw Object.assign(new Error(message), { phase: 'validating', evidence, stillRunning: stillWriting, timedOut: evidence.timedOut, lockIsolated: stillWriting })
    }
    // 最终核验不修改 profile；失败即中止，不切换安装链接。
    const switchStartedAt = Date.now()
    await phase('pre-switch')
    await phase('ready-to-switch')
    let commitError
    let activated
    try {
      activated = await withSwitchLock(async (writeAtomic) => {
        let undo
        let rejectedByGuard = false
        try {
          undo = await beforeSwitch({ candidatePackage: pkg, operationId, writeAtomic })
          state.slot = slot === layout.a ? 'a' : 'b'
          state.targetPackage = pkg
          state.phase = 'awaiting-restart'
          state.switchedAt = Date.now()
          await saveState(layout, state)
          // 进入切换后由布局层完成提交或报告不确定。
          activationStarted = true
          const result = await activate(layout, pkg, { runningPackage, assertCanSwitch: () => {
            try { assertCanSwitch?.() } catch (error) { rejectedByGuard = true; throw error }
          } })
          switched = true
          return result
        } catch (error) {
          commitError = error
          if (typeof undo === 'function' && !switched) {
            if (!activationStarted || rejectedByGuard || (error.rollbackFailed === false && !error.indeterminate)) {
              try { await undo() } catch (restore) {
                commitError = Object.assign(new AggregateError([error, restore], error.message + '；恢复冷启动清单失败: ' + restore.message), { indeterminate: true })
              }
            } else {
              error.indeterminate = true
            }
          }
          throw commitError
        }
      })
    } catch (error) {
      // 宿主锁清理异常可能覆盖提交异常，保留原有回滚判定。
      if (commitError && commitError !== error) {
        console.warn('[dsh-maintain] profile 写锁清理失败: ' + (error?.message ?? error))
      }
      const switchError = commitError ?? error
      const switchEvidence = {
        operationId, stage: 'switch', executable: null, argsTail: [], pid: process.pid, processStartedAt: null,
        startedAt: switchStartedAt, endedAt: Date.now(), durationMs: Math.max(0, Date.now() - switchStartedAt), timeoutMs: null,
        code: null, signal: null, timedOut: false, stillRunning: false, stillRunningConfirmed: false, residualPids: [], roots: [],
        outputPath, stdoutTail: '', stderrTail: '', lastProgressAt: Date.now(), lastProgressText: 'switch: ' + switchError.message,
        progress: [{ at: Date.now(), text: 'switch: ' + switchError.message }], phase: state.phase, error: { code: 'PROCESS_SWITCH', phase: 'switch', message: switchError.message, outputPath },
      }
      await persistEvidence(switchEvidence)
      switchError.evidence = switchEvidence
      switchError.phase = state.phase
      throw commitError ?? error
    }
    onPhase({ ...state })
    return { ...state, slot: activated.slot, targetPackage: activated.candidatePackage, switched: true }
  } catch (error) {
    let requiresHostExit = keepLock || switched || error.indeterminate === true
      || error.rollbackFailed === true
      || (error.stillRunning === true && error.evidence?.stage !== 'install' && error.evidence?.stage !== 'validate')
    keepLock = requiresHostExit || error.stateLockReleaseFailed === true
    state.phase = keepLock ? 'indeterminate' : 'failed'
    state.error = error.message
    state.processEvidence = {
      ...(latestEvidence ?? {}),
      operationId,
      stage: latestEvidence?.stage ?? 'switch',
      endedAt: latestEvidence?.endedAt ?? Date.now(),
      error: latestEvidence?.error ?? { code: 'PROCESS_SWITCH', phase: state.phase, message: error.message, outputPath },
      lastProgressText: latestEvidence?.lastProgressText ?? error.message,
      lastProgressAt: latestEvidence?.lastProgressAt ?? Date.now(),
    }
    if (keepLock) {
      state.lockIsolated = true
      state.diagnosticLock = {
        isolated: true,
        operationId, pid: process.pid, startedAt: state.startedAt,
        evidence: latestEvidence ? { stage: latestEvidence.stage, pid: latestEvidence.pid, stillRunning: latestEvidence.stillRunning, residualPids: latestEvidence.residualPids, lastProgressAt: latestEvidence.lastProgressAt, lastProgressText: latestEvidence.lastProgressText } : null,
      }
      try {
        const isolatedLock = JSON.stringify({ operationId, pid: process.pid, startedAt: state.startedAt, role: 'upgrade', isolated: true, diagnostic: state.diagnosticLock })
        try { await handle.truncate?.(0) } catch {}
        try { await handle.writeFile(isolatedLock) } catch {}
        try {
          const content = JSON.parse(await readFile(lockPath, 'utf8'))
          if (content?.isolated !== true) throw new Error('isolated lock not written')
        } catch {
          try { await rm(lockPath, { force: true }) } catch {}
          const rewrite = await open(lockPath, 'wx')
          await rewrite.writeFile(isolatedLock)
          await rewrite.close()
        }
      } catch {}
    }
    if (operationRecorded) {
      try {
        await saveState(layout, state)
        onPhase({ ...state })
      } catch (writeError) {
        keepLock = true
        // 未进入激活时，落盘故障只需封锁后续维护操作。
        requiresHostExit ||= activationStarted
        error.message += '；失败结果无法落盘：' + writeError.message
      }
    }
    error.operationId = operationId
    error.switched = switched
    error.indeterminate = keepLock
    error.requiresHostExit = requiresHostExit
    error.lockIsolated = keepLock
    throw error
  } finally {
    try { await handle.close() } catch (error) {
      keepLock = true
      console.warn('[dsh-maintain] 升级锁关闭失败(已保留供人工核验): ' + (error?.message ?? error))
    }
    // 锁删除失败不掩盖原错误:残留锁由下一次请求拒绝并提示人工核验
    try { if (!keepLock) await rm(lockPath, { force: true }) } catch (lockError) {
      console.warn('[dsh-maintain] 升级锁删除失败(已保留供人工核验): ' + (lockError?.message ?? lockError))
    }
  }
}
