import { mkdir, open, readFile, rm, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseSemver } from './core.mjs'
import { selectInactiveSlot, clearInactiveSlot, activateInstallation } from './managed-layout.mjs'
import { runProcess } from './managed-process.mjs'
import { saveManagedState } from './managed-state.mjs'

export const MANAGED_TIMEOUT_MS = 10 * 60 * 1000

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

export async function installCandidate({ slot, version, registryBase, env, npmCli, nodePath = process.execPath, onOutput }) {
  const args = [npmCli || await findNpmCli(nodePath), 'install', '--prefix', slot, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund']
  if (registryBase) args.push('--registry', registryBase)
  return runProcess({ executable: nodePath, args, cwd: slot, env, timeoutMs: MANAGED_TIMEOUT_MS, onOutput })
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
export async function validateCandidate({ slot, candidatePackage, env, nodePath = process.execPath, npmCli }) {
  const npm = npmCli || await findNpmCli(nodePath)
  const tree = await runProcess({
    executable: nodePath,
    args: [npm, 'ls', '--omit=dev', '--prefix', slot],
    cwd: slot,
    env,
    timeoutMs: MANAGED_VALIDATE_TIMEOUT_MS,
  })
  if (!tree.ok) {
    return { ok: false, stderrTail: tree.stderrTail || '依赖树检查失败', timedOut: tree.timedOut, stillRunning: tree.stillRunning }
  }
  const manifest = JSON.parse(await readFile(join(candidatePackage, 'package.json'), 'utf8'))
  const boot = await runProcess({
    executable: nodePath,
    args: [join(candidatePackage, manifest.bin.dsh), '--version'],
    cwd: candidatePackage,
    env,
    timeoutMs: MANAGED_VALIDATE_TIMEOUT_MS,
  })
  if (!boot.ok) {
    return { ok: false, stderrTail: boot.stderrTail || boot.stdoutTail || '候选CLI版本探针失败', timedOut: boot.timedOut, stillRunning: boot.stillRunning }
  }
  return { ok: true }
}

export async function performManagedUpgrade({ layout, runningPackage, targetVersion, registryBase, env,
  install = installCandidate, validate, beforeSwitch, withSwitchLock = (commit) => commit(), assertCanSwitch, activate = activateInstallation, onPhase = () => {}, onOutput = () => {}, activePackages = [], operationId = randomUUID(), nodePath, npmCli, previousVersion = null, profileId,
  openUpgradeLock = open, saveState = saveManagedState }) {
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
  const state = {
    operationId, targetVersion, previousVersion, prefix: layout.prefix, originalPackage: layout.originalPackage,
    runningPackage, profileId, phase: 'accepted', startedAt: Date.now(), bin: layout.bin,
  }
  const phase = async value => {
    state.phase = value
    await saveState(layout, state)
    operationRecorded = true
    onPhase({ ...state })
  }
  try {
    await handle.writeFile(JSON.stringify({ operationId, pid: process.pid, startedAt: state.startedAt }))
    const slot = await selectInactiveSlot(layout, runningPackage)
    await phase('preparing')
    await clearInactiveSlot(layout, slot, runningPackage, { activePackages })
    await phase('installing')
    const candidateEnv = env ?? createCandidateEnvironment(layout)
    state.candidateHome = candidateEnv.HOME
    const result = await install({ slot, version: targetVersion, registryBase, env: candidateEnv, nodePath, npmCli, onOutput })
    if (!result.ok) {
      keepLock = result.timedOut === true || result.stillRunning === true
      throw new Error(result.stderrTail || result.stdoutTail || 'npm安装失败')
    }
    const pkg = join(slot, 'node_modules/@deepseek-ai/dsh')
    const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
    if (manifest.name !== '@deepseek-ai/dsh' || manifest.version !== targetVersion || manifest.bin?.dsh !== layout.bin) throw new Error('候选版本或bin不符合精确安装目标')
    await phase('validating')
    const validation = await validate({ slot, candidatePackage: pkg, targetVersion, env: candidateEnv, nodePath, npmCli })
    if (!validation || validation.ok !== true) {
      keepLock = validation?.timedOut === true || validation?.stillRunning === true
      throw new Error(validation?.stderrTail || validation?.stdoutTail || '候选验证失败')
    }
    // 最终核验不修改 profile；失败即中止，不切换安装链接。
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
      throw commitError ?? error
    }
    onPhase({ ...state })
    return { ...state, slot: activated.slot, targetPackage: activated.candidatePackage, switched: true }
  } catch (error) {
    let requiresHostExit = keepLock || switched || error.indeterminate === true
      || error.stillRunning === true || error.timedOut === true || error.rollbackFailed === true
    keepLock = requiresHostExit || error.stateLockReleaseFailed === true
    state.phase = keepLock ? 'indeterminate' : 'failed'
    state.error = error.message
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
