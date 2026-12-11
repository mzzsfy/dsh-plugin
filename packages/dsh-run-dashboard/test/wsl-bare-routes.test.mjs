// 裸机 run 的启动面端到端:真实 router + FakeWebServer,工具链探测用真机 wsl.exe 的输出形态。
//
// 验证的是"配置 → 探测 → 构造 → 交给 PTY"这一整条链在宿主的真实路径上成立:
// 探测结果(UTF-16LE 解码后的发行版清单与版本)经 routes 的 availableOf 进入
// buildEnvironmentLaunch,最终 PTY 拿到的 argv 是 cmd /c <.bat> 载体。
//
// 不验证的:发行版里的进程是否真的起来(本机没有发行版,见报告"未实测")。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRegistry } from '../src/lib/registry.mjs'
import { createRuntimePool } from '../src/lib/runtime.mjs'
import { createRouter } from '../src/routes.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'
const BACKSLASH = String.fromCharCode(92)

// 真机 wsl.exe 的输出形态:`-l -q` 是 UTF-16LE 的发行版名,`--version` 是中文多行正文
const WSL_OUTPUT = {
  'wslc --version': Buffer.from('wslc 3.0.5.0\n'),
  'wsl --version': Buffer.from('WSL 版本: 3.0.5.0\r\n内核版本: 6.18.58.1-1\r\n', 'utf16le'),
  'wsl -l -q': Buffer.from('\uFEFFDebian\r\nUbuntu-24.04\r\n', 'utf16le'),
}

// 探测用的假 spawn:按 `bin args...` 取回显,没有登记的命令按"没装"处理
function probeSpawn(calls) {
  return (bin, args) => {
    const key = [bin, ...args].join(' ')
    calls.push(key)
    const bytes = WSL_OUTPUT[key]
    const exitHandlers = []
    const stream = (data) => ({
      on: (event, fn) => { if (event === 'data' && data !== undefined && data.length > 0) queueMicrotask(() => fn(data)) },
    })
    const child = {
      stdout: stream(bytes),
      stderr: stream(Buffer.from('')),
      on: (event, fn) => { if (event === 'exit') exitHandlers.push(fn) },
      kill: () => {},
    }
    const code = bytes === undefined ? 1 : 0
    setTimeout(() => { for (const fn of exitHandlers) fn(code) }, 2)
    return child
  }
}

function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal(spec) {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const handle = {
        pid: 0,
        done,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        output: { on: () => {} },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() {},
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

async function boot(t, { configs, platform = 'win32' }) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-bare-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const dir = join(workspace, '.dsh', 'run')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'configs.json'), JSON.stringify({ version: '1', configurations: configs }), 'utf8')
  const subprocess = fakeSubprocess()
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess } })
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform })
  const runtimes = createRuntimePool({ file: join(workspace, 'runtimes.json'), env: {}, platform, logger: quiet })
  const probeCalls = []
  const router = createRouter({
    ctx,
    registry,
    runtimes,
    dataDir: join(workspace, 'data'),
    platform,
    environmentOf: async () => ({
      ok: true,
      cwd: workspace,
      workspaceSource: 'session',
      workspaceReason: '测试固定工作区',
      shell: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      sessionId: null,
      platform,
    }),
    // 探测走假 spawn:回显形态取自真机 wsl.exe
    spawnImpl: probeSpawn(probeCalls),
    configs: {
      load: async () => (await import('../src/lib/config.mjs')).loadConfigs(workspace, { platform }),
      save: async (document) => (await import('../src/lib/config.mjs')).saveConfigs(workspace, document, { platform }),
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => (platform === 'win32' ? 'cmd.exe' : '/bin/sh'),
    },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })
  return { workspace, port, registry, subprocess, probeCalls }
}

// 正文里的命令行:以 wsl 起头的那一行(where 检查行以 where 开头,不会被选中)
const bodyOf = (script) => script.split(/\r?\n/u).map((line) => line.trim()).find((line) => line.startsWith('wsl ')) ?? ''

const postJson = (port, path, body) => json(port, path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const bareConfig = (environment, overrides = {}) => ({
  id: 'bare',
  run: { command: 'go', args: ['run', '.'] },
  environment: { kind: 'wsl-bare', ...environment },
  ...overrides,
})

test('启动面:wsl-bare 经探测 → 构造 → PTY,argv 是 cmd 载体,正文里是 wsl --exec 的整条命令行', async (t) => {
  const { port, subprocess, probeCalls } = await boot(t, {
    configs: [bareConfig({ distro: 'Debian', user: 'root', cwd: ['C:', 'work', 'app'].join(BACKSLASH + BACKSLASH) })],
  })
  const started = await postJson(port, `${API}/runs`, { configId: 'bare' })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  assert.equal(started.body.ok, true)

  // 探测确实发生了:wsl / wslc / docker 三个版本与一次发行版清单
  assert.equal(probeCalls.includes('wsl -l -q'), true)
  assert.equal(probeCalls.includes('wsl --version'), true)

  const handle = subprocess.handles[0]
  // Windows 上裸机 run 与容器一样走 .bat 载体,但正文由 buildBareCommandLine 生成
  assert.equal(handle.argv[0], 'cmd.exe')
  assert.equal(handle.argv[1], '/d')
  assert.equal(handle.argv[handle.argv.length - 2], '/c')
  const script = await readFile(handle.argv[handle.argv.length - 1], 'utf8')
  assert.equal(bodyOf(script), 'wsl --distribution Debian --user root --cd /mnt/c/work/app --exec go run "."')
})

test('启动面:发行版不在探测清单里时启动被拒,不落到 PTY', async (t) => {
  const { port, subprocess } = await boot(t, { configs: [bareConfig({ distro: 'Archlinux' })] })
  const started = await postJson(port, `${API}/runs`, { configId: 'bare' })
  assert.equal(started.status, 400, JSON.stringify(started.body))
  assert.equal(started.body.error.code, 'environment/distro')
  assert.match(started.body.error.message, /Debian \/ Ubuntu-24\.04/u)
  assert.equal(subprocess.handles.length, 0)
})

test('启动面:省略 distro 时不带 --distribution,由 wsl 用默认发行版', async (t) => {
  const { port, subprocess } = await boot(t, { configs: [bareConfig({})] })
  const started = await postJson(port, `${API}/runs`, { configId: 'bare' })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const handle = subprocess.handles[0]
  const script = await readFile(handle.argv[handle.argv.length - 1], 'utf8')
  const body = bodyOf(script)
  assert.equal(body, 'wsl --exec go run "."')
  assert.equal(body.includes('--distribution'), false)
})

test('启动面:配置里写容器字段时启动前就被拒,错误码指向具体字段', async (t) => {
  const { port, subprocess } = await boot(t, { configs: [bareConfig({ distro: 'Debian', memory: '400m' })] })
  const started = await postJson(port, `${API}/runs`, { configId: 'bare' })
  assert.equal(started.status, 400, JSON.stringify(started.body))
  assert.equal(started.body.error.path.endsWith('environment.memory'), true)
  assert.equal(started.body.error.code, 'config/environment-field')
  assert.equal(subprocess.handles.length, 0)
})

test('启动面:/environments 回报 wsl 可用性、发行版清单与五种 kind', async (t) => {
  const { port } = await boot(t, { configs: [] })
  const response = await json(port, `${API}/environments`)
  assert.equal(response.status, 200)
  assert.equal(response.body.tools.wsl.available, true)
  assert.equal(response.body.tools.wsl.version, '3.0.5.0')
  assert.deepEqual(response.body.distros.distros, ['Debian', 'Ubuntu-24.04'])
  assert.deepEqual(response.body.kinds, ['local', 'wslc', 'wsl-bare', 'docker-local', 'docker-remote'])
})
