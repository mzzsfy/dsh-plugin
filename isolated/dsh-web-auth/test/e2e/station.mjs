import { fork, spawnSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { acquireWorkstationUse } from '../../../../scripts/compat/prune.mjs'

const candidate = fileURLToPath(new URL('../../', import.meta.url))
const compat = resolve(candidate, '../../.compat')
const LOOPBACK = '127.0.0.1'
const FIRST_PORT = 9296
const LAST_PORT = 9310
const BOOT_MS = 150 * 1000
const STOP_MS = 8 * 1000
const RUN_MS = 3 * 60 * 1000
const win = process.platform === 'win32'
const baseBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

export function check(condition, label) {
  if (!condition) throw Object.assign(new Error(label), { fixture: label })
}

export function remaining(deadline, label) {
  const ms = deadline - Date.now()
  check(ms > 0, label)
  return ms
}

export async function waitForNativeToken({ nativeEntry, deadline, signal, owns }) {
  while (true) {
    signal.throwIfAborted()
    check(owns(), 'host-not-owned')
    const entry = nativeEntry()
    if (entry) {
      check(entry.published < deadline, 'entry-unavailable')
      return entry.token
    }
    await delay(Math.min(250, remaining(deadline, 'entry-unavailable')), undefined, { signal })
  }
}

const startupErrors = {
  'module-not-found': /MODULE_NOT_FOUND|Cannot find (module|package)/i,
  'unsupported-module': /ERR_(?:PACKAGE|UNSUPPORTED|UNKNOWN_FILE)/,
  'invalid-config': /invalid (?:option|config)|validation failed|SchemaError|configuration error/i,
  'invalid-profile': /invalid profile|profile .* (?:expected|missing)|[\w-]+ is not a profile/i,
  'access-denied': /EACCES|EPERM|access denied/i,
  'missing-path': /ENOENT|no such file/i,
  'invalid-argument': /ERR_INVALID_ARG|unknown option|unknown argument|unrecognized option/i,
  'activation-failure': /failed to import|did not activate|failed to start|failed to load/i,
  'type-error': /TypeError/,
  'syntax-error': /SyntaxError/,
  'address-busy': /EADDRINUSE/,
  'native-addon': /ERR_DLOPEN_FAILED|\.node['"]|native binding/i,
  'named-export': /does not provide an export named|Named export .* not found/i,
  'missing-peer': /peer dependency|peerDependencies|unsatisfied peer/i,
  'missing-group': /Cannot find (?:package|module) ['"]@deepseek-ai\/cordis-plugin-group['"]/,
  'missing-react': /Cannot find (?:package|module) ['"]react(?:-dom)?['"]/,
  'missing-pty': /Cannot find (?:package|module) ['"]node-pty['"]/,
  'missing-ws': /Cannot find (?:package|module) ['"]ws['"]/,
  'missing-sqlite': /Cannot find (?:package|module) ['"]better-sqlite3['"]/,
}

function inside(root, target) {
  const path = relative(root, target)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

async function runStation({ mode, hostDir }, run, fault) {
  check(['A', 'B', 'C'].includes(mode), 'mode')
  check(lstatSync(compat).isDirectory(), 'compat-root')
  const dir = resolve(hostDir ?? join(compat, mode === 'A' ? 'web-auth-030' : 'web-auth-040', 'dsh-host'))
  check(inside(compat, dirname(dir)) && basename(dir) === 'dsh-host' && realpathSync.native(dir) === dir, 'host-root')
  const uses = new DisposableStack()
  uses.defer(acquireWorkstationUse(dirname(dir)))
  try {
    const files = hostFiles(mode, dir, hostDir)
    const abort = new AbortController()
    const result = await runInstance(mode, files, run, fault, abort, uses)
    // 停机也是本次执行的一部分，不能在清理完成前认定通过。
    abort.signal.throwIfAborted()
    return result
  } finally { uses.dispose() }
}

function hostFiles(mode, dir, hostDir) {
  const modules = realpathSync(join(dir, 'node_modules'))
  check(inside(realpathSync(dir), modules), 'host-modules')
  const host = join(modules, '@deepseek-ai/dsh')
  const bin = realpathSync(join(host, 'lib/bin.js'))
  check(inside(modules, bin), 'host-bin')
  const { name, version } = manifest(host)
  const versions = mode === 'A' ? ['0.3.0-rc.5'] : hostDir ? ['0.4.0-rc.1', '0.4.0-rc.2'] : ['0.4.0-rc.1']
  check(name === '@deepseek-ai/dsh' && versions.includes(version), 'host-version')
  const group = join(modules, '@deepseek-ai/cordis-plugin-group')
  check(lstatSync(group, { throwIfNoEntry: false }) && inside(modules, realpathSync(group)), 'missing-group')
  // 缺失宿主 peer 时 Node 会向上回落到仓库的旧桥；在进程启动前明确失败。
  for (const bundle of [...baseBundles, '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-session-data']) {
    check(lstatSync(join(modules, bundle), { throwIfNoEntry: false }), 'missing-host-peer')
    const dir = realpathSync(join(modules, bundle))
    check(inside(modules, dir) && manifest(dir).version === version, 'host-base')
  }
  const plugin = mode === 'A' ? 'dsh-web-startup-auth' : mode === 'C' ? '@mzzsfy/dsh-web-auth' : null
  const source = mode === 'A' ? realpathSync(join(modules, plugin)) : candidate
  if (mode === 'A') check(inside(modules, source), 'original-root')
  const pkg = plugin && manifest(source)
  if (plugin) check(pkg.name === plugin && (mode !== 'A' || pkg.version === '0.2.2'), 'plugin-version')
  return { bin, version, modules, source, plugin, pluginVersion: pkg?.version ?? null, install: dirname(dir) }
}

function provision(root, files) {
  const create = path => {
    const dir = join(root, path)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const env = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'LANG', 'LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.HOME = env.USERPROFILE = create('user')
  env.APPDATA = create('user/roaming')
  env.LOCALAPPDATA = create('user/local')
  env.TEMP = env.TMP = env.TMPDIR = create('tmp')
  const hostEnv = {
    ...env,
    DSH_HOME: create('home'),
    DSH_CRON_BOARD_DATA_DIR: create('data/cron'),
    DSH_HISTORY_CACHE_DIR: create('data/history'),
    DSH_USAGE_PANEL_DATA_DIR: create('data/usage'),
    DSH_RUN_DASHBOARD_DATA_DIR: create('data/dashboard'),
    DSH_TELEMETRY_DISABLED: '1',
  }
  const profile = create('home/profiles/web')
  const { plugin, source, pluginVersion } = files
  const bundles = [...baseBundles]
  const dependencies = {}
  if (plugin) {
    bundles.push(plugin)
    dependencies[plugin] = pluginVersion
    cpSync(source, join(profile, 'node_modules', plugin), {
      recursive: true,
      filter: path => !['test', 'node_modules', '.git'].includes(basename(path)) && !lstatSync(path).isSymbolicLink(),
    })
  }
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    private: true, name: 'web-auth-fixture', dependencies, dsh: { profile: { bundles } },
  }))
  for (const file of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, file), '[]\n')
  // 仅在工位内部建立上层解析入口。先移除该链接，再回收工位；不更改仓库或宿主依赖。
  symlinkSync(files.modules, join(root, 'node_modules'), win ? 'junction' : 'dir')
  return { env, hostEnv }
}

async function free(port) {
  const listener = createServer()
  listener.listen({ host: LOOPBACK, port, exclusive: true })
  try { await once(listener, 'listening') } catch (error) {
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) return false
    throw error
  }
  await new Promise(resolve => listener.close(resolve))
  return true
}

function launch({ bin, modules }, env, port) {
  const base = `http://${LOOPBACK}:${port}`
  const packages = new Set(readdirSync(join(modules, '@deepseek-ai')).filter(name => /^(?:dsh|cordis|schemastery)[a-z0-9-]*$/.test(name)))
  const child = fork(bin, ['web', '--no-open', '--host', LOOPBACK, '--port', String(port)], {
    env, cwd: env.DSH_HOME, windowsHide: true, detached: !win,
    execArgv: ['--import', new URL('./listener.mjs', import.meta.url).href],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let listening = false
  let busy = false
  let failed = false
  let entry
  const diagnostics = new Set()
  const errors = createInterface({ input: child.stderr })
  errors.on('line', line => {
    for (const [category, pattern] of Object.entries(startupErrors)) {
      if (!pattern.test(line)) continue
      diagnostics.add(category)
      for (const match of line.matchAll(/@deepseek-ai[\\/]([a-z0-9-]+)/g)) {
        if (packages.has(match[1])) diagnostics.add(`source:${match[1]}`)
      }
    }
  })
  child.on('error', () => { failed = true })
  child.on('message', message => {
    if (message?.port !== port) return
    if (message.type === 'busy') busy = true
    if (message.type === 'bound') listening = true
    if (message.type === 'closed') listening = false
  })
  // 本轮官方发布入口仅供原生协议对照，绝不作为就绪判据或传给密码登录浏览器。
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const marker = `dsh web: ${base}/?token=`
    const value = line.trim().slice(marker.length)
    if (line.startsWith(marker) && /^[\w-]+$/.test(value)) entry ??= { token: value, published: Date.now() }
  })
  const alive = () => Boolean(child.pid) && child.exitCode === null && child.signalCode === null
  const owns = () => alive() && listening && !busy && !failed && child.connected
  async function stopHost() {
    lines.close()
    errors.close()
    if (child.pid && alive()) {
      if (win) {
        const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, timeout: STOP_MS, env, stdio: 'ignore',
        })
        if (result.status !== 0 && alive()) child.kill()
      } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
      if (alive()) {
        try { await once(child, 'exit', { signal: AbortSignal.timeout(STOP_MS) }) } catch {
          if (alive()) {
            if (win) child.kill('SIGKILL')
            else process.kill(-child.pid, 'SIGKILL')
            await once(child, 'exit', { signal: AbortSignal.timeout(STOP_MS) })
          }
        }
      }
    }
    check(!alive(), 'host-exit')
    if (listening) check(await free(port), 'port-not-released')
  }
  // 子进程独立占用，启动器先结束也不影响回收器识别存活宿主。
  const holds = new DisposableStack()
  function protect(root, install) {
    if (!child.pid) return
    for (const dir of [root, install]) holds.defer(acquireWorkstationUse(dir, compat, child.pid))
  }
  async function stop(uses) {
    try { await stopHost() } finally {
      if (!alive()) holds.dispose()
      else if (uses) {
        // 子进程登记本身也可能中途失败，未停机时连同启动器的两处占用一起保留。
        holds.use(uses.move())
        // 已向调用方报告停机失败；迟到退出时仍尝试撤销标记。
        child.once('exit', () => {
          try { holds.dispose() } catch { process.exitCode = 1 }
        })
      }
    }
  }
  return { base, port, protect, stop, owns, alive, busy: () => busy, nativeEntry: () => entry,
    diagnostic: () => ({ exitCode: child.exitCode, categories: [...diagnostics] }) }
}

export async function withStation({ mode, hostDir }, run) {
  return runStation({ mode, hostDir }, run)
}

// 仅故障用例在新建工位预置不可解析的库；常规调用方不能指定写入路径或覆盖文件。
export async function withFaultStation(hostDir, run) {
  const fault = { lockObserved: false }
  return runStation({ mode: 'C', hostDir }, station => run(station, fault), fault)
}

function seedCorruptStore(home, fault) {
  const directory = join(home, 'web-auth-lab')
  mkdirSync(directory, { mode: 0o700 })
  const marker = join(directory, 'accounts.initialized')
  const store = join(directory, 'accounts.sqlite')
  const contents = Buffer.from('not a SQLite database: disposable AUTH-13 test fixture')
  const options = { flag: 'wx', mode: 0o600 }
  writeFileSync(marker, '1', options)
  writeFileSync(store, contents, options)
  const original = [store, marker].map(path => [path, lstatSync(path, { bigint: true })])
  // 仅观察此次工位中原本不存在的锁，避免将未装载插件当作故障保护生效。
  const lock = 'accounts.lock'
  const watcher = watch(directory, (_event, file) => {
    if (file === lock) fault.lockObserved = true
  })
  watcher.on('error', () => { fault.watchFailed = true })
  fault.close = () => watcher.close()
  fault.released = () => fault.lockObserved && !fault.watchFailed && !lstatSync(join(directory, lock), { throwIfNoEntry: false })
  fault.unchanged = () => {
    return lstatSync(directory).isDirectory() && original.every(([path, before]) => {
      const current = lstatSync(path, { bigint: true })
      return current.isFile() && current.ino === before.ino && current.mtimeNs === before.mtimeNs && current.size === before.size
    }) && readFileSync(store).equals(contents) && readFileSync(marker, 'utf8') === '1'
  }
}

async function runInstance(mode, files, run, fault, abort, uses) {
  const root = mkdtempSync(join(compat, `web-auth-${mode}-`))
  uses.defer(acquireWorkstationUse(root))
  let station
  let linked = false
  const interrupt = () => { abort.abort() }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    const { env, hostEnv } = provision(root, files)
    linked = true
    if (mode === 'C') {
      hostEnv.DSH_WEB_AUTH_LAB = '1'
      hostEnv.DSH_WEB_AUTH_SETUP_CODE = randomBytes(32).toString('base64url')
      if (fault) seedCorruptStore(hostEnv.DSH_HOME, fault)
    }
    const ports = Array.from({ length: LAST_PORT - FIRST_PORT + 1 }, (_, i) => FIRST_PORT + i)
    while (ports.length) {
      const [port] = ports.splice(randomInt(ports.length), 1)
      if (!await free(port)) continue
      abort.signal.throwIfAborted()
      station = launch(files, hostEnv, port)
      station.protect(root, files.install)
      const deadline = Date.now() + BOOT_MS
      while (!station.owns() && !station.busy()) {
        abort.signal.throwIfAborted()
        check(station.alive(), 'host-early-exit')
        await delay(Math.min(100, remaining(deadline, 'bind-timeout')), undefined, { signal: abort.signal })
      }
      if (station.busy()) {
        await station.stop()
        station = undefined
        continue
      }
      remaining(deadline, 'bind-timeout')
      const watchdog = setTimeout(interrupt, RUN_MS)
      try {
        abort.signal.throwIfAborted()
        const result = await run({ base: station.base, port, owns: station.owns, nativeEntry: station.nativeEntry,
          mode, env, deadline, signal: abort.signal,
          version: files.version, plugin: files.plugin, pluginVersion: files.pluginVersion,
          setupCode: hostEnv.DSH_WEB_AUTH_SETUP_CODE })
        abort.signal.throwIfAborted()
        return result
      } finally { clearTimeout(watchdog) }
    }
    check(false, 'no-free-port')
  } catch (error) {
    if (station) error.startup = station.diagnostic()
    throw error
  } finally {
    try {
      try { fault?.close?.() } finally { await station?.stop(uses) }
      if (linked) unlinkSync(join(root, 'node_modules'))
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } finally {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
  }
}
