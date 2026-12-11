// routes 端到端:真实 HTTP 起服务,假 PTY 通道驱动,验证启动/列表/停止/日志增量/运行库。
// SSE 已废弃(M3-TRANSPORT),断线补齐改由 GET /runs/:id/log?since=<byte> 承担。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRegistry } from '../src/lib/registry.mjs'
import { createRuntimePool } from '../src/lib/runtime.mjs'
import { createRouter, SCAN_LIMIT_MAX, SCAN_LIMIT_MIN } from '../src/routes.mjs'
import { SETTINGS_FILE_NAME } from '../src/lib/settings.mjs'
import { DEFAULT_LOG_BUFFER_BYTES, MAX_LOG_BUFFER_BYTES, MIN_LOG_BUFFER_BYTES } from '../src/lib/output.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'

// 假 PTY 通道:每次 spawn 返回一个新句柄,输出由测试注入
function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal(spec) {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const listeners = []
      const signals = []
      const handle = {
        pid: 0,
        done,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        signals,
        terminates: 0,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        emit: (text) => { for (const listener of listeners) listener(Buffer.from(text, 'utf8')) },
        async signalForeground(signal) { signals.push(signal); return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() { handle.terminates += 1 },
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

async function boot(t, { connection, configs, runtimeFile, runtimeEntries, registryOptions, platform = 'win32', settingsFile, defaults, maxConcurrent, instanceLimit, onSettingsChanged, environmentOf: injectedEnvironment } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-routes-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  if (configs !== undefined) {
    const dir = join(workspace, '.dsh', 'run')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'configs.json'), configs, 'utf8')
  }
  const subprocess = fakeSubprocess()
  const services = { subprocess }
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services, connection })
  // 平台必须由测试构造:注册表经 runner → buildLaunch 一路用这个值决定 shell 与 .bat 载体,
  // 漏传就会回落到宿主的 process.platform,同一份用例在 Linux CI 上换成 /bin/bash
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform, ...registryOptions })
  // 运行库池必须重定向到临时目录,不碰生产 ~/.dsh/run/runtimes.json
  const file = runtimeFile ?? join(workspace, 'runtimes.json')
  if (runtimeEntries !== undefined) await writeFile(file, JSON.stringify(runtimeEntries), 'utf8')
  const runtimes = createRuntimePool({ file, env: {}, platform, logger: quiet })
  const router = createRouter({
    ctx,
    registry,
    runtimes,
    dataDir: join(workspace, 'data'),
    platform,
    // 工作区在请求期由解析器给出:这里固定成临时工作区,等价于"当前会话就打开着它"。
    // 工作区会随会话切换的用例自己注入会变的 environmentOf
    environmentOf: injectedEnvironment ?? (async () => ({
      ok: true,
      cwd: workspace,
      workspaceSource: 'session',
      workspaceReason: '测试固定工作区',
      shell: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      sessionId: null,
      platform,
    })),
    // 设置文件缺省落在 <workspace>/data/settings.json,测试之间天然隔离;
    // 需要给损坏文件夹具时由用例显式指定路径
    ...(settingsFile === undefined ? {} : { settingsFile }),
    ...(defaults === undefined ? {} : { defaults }),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    ...(instanceLimit === undefined ? {} : { instanceLimit }),
    ...(onSettingsChanged === undefined ? {} : { onSettingsChanged }),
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
  return { workspace, port, webServer, registry, subprocess, ctx, runtimes, runtimeFile: file }
}

const postJson = (port, path, body) => json(port, path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/**
 * 轮询日志接口直到满足条件。
 *
 * 假 PTY 的 emit 是同步调用,但日志进缓冲要走异步链路(落盘、环形追加、页游标推进),
 * 发完立刻查会偶发读到还没闭合的那一行。断言条件不变,只把"立即可见"改成"等它可见",
 * 超时仍按失败处理。
 */
const waitForLog = async (port, path, accept, { timeoutMs = 2000, stepMs = 20 } = {}) => {
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    last = await json(port, path)
    if (last.status === 200 && accept(last.body)) return last
    if (Date.now() > deadline) return last
    await new Promise((done) => setTimeout(done, stepMs))
  }
}

const CONFIGS = JSON.stringify({
  version: '1',
  configurations: [
    { id: 'srv', name: '长驻服务', run: { command: 'node', args: ['-e', '1+1'] } },
    { id: 'bad', run: { command: 'echo', args: ['100%'] } },
  ],
})

test('GET /runs:空注册表返回空列表', async (t) => {
  const { port } = await boot(t)
  const response = await json(port, `${API}/runs`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.runs, [])
  assert.equal(response.body.ok, true)
  assert.deepEqual(response.body.concurrency, { running: 0, queued: 0, limit: 8 })
})

test('GET /runs?group=config:按 configId 分组,带每配置计数', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  await postJson(port, `${API}/runs`, { configId: 'srv' })
  const response = await json(port, `${API}/runs?group=config`)
  assert.equal(response.status, 200)
  const group = response.body.configurations.find((item) => item.configId === 'srv')
  assert.ok(group, JSON.stringify(response.body))
  assert.deepEqual(group.counts, { running: 1 })
  assert.equal(group.runs[0].id, 'srv#1')
})

test('POST /runs:按 configId 取配置并启动,返回 201 与实例快照', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS })
  const response = await postJson(port, `${API}/runs`, { configId: 'srv' })
  assert.equal(response.status, 201)
  assert.equal(response.body.run.id, 'srv#1')
  assert.equal(response.body.run.state, 'running')
  assert.equal(response.body.queued, false)
  assert.equal(subprocess.handles.length, 1)
  // 结构化命令逐 token 引用后交给 cmd
  assert.equal(subprocess.handles[0].argv[0], 'cmd.exe')
})

test('POST /runs:同一配置超 instanceLimit 时拒绝,跨配置超全局上限时进 queued 并自动出队', async (t) => {
  const two = JSON.stringify({
    version: '1',
    configurations: [
      { id: 'a', run: { command: 'node', args: ['-v'] } },
      { id: 'b', run: { command: 'node', args: ['-v'] } },
    ],
  })
  const { port, subprocess } = await boot(t, { configs: two, registryOptions: { maxConcurrent: 1 } })
  assert.equal((await postJson(port, `${API}/runs`, { configId: 'a' })).status, 201)
  // 同一配置已被单配置上限挡住
  const dup = await postJson(port, `${API}/runs`, { configId: 'a' })
  assert.equal(dup.status, 400)
  assert.equal(dup.body.error.code, 'registry/limit')
  // 全局名额满 → 排队(同一配置已被单配置上限挡住,这里换新配置)
  const queued = await postJson(port, `${API}/runs`, { configId: 'b' })
  assert.equal(queued.status, 201)
  assert.equal(queued.body.queued, true)
  assert.equal(queued.body.run.state, 'queued')
  assert.equal(queued.body.position, 1)
  // 停掉在跑的,排队的那条自动启动
  await postJson(port, `${API}/runs/${encodeURIComponent('a#1')}/stop`, {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  const list = await json(port, `${API}/runs`)
  assert.equal(list.body.runs.find((run) => run.id === 'b#1').state, 'running')
  assert.equal(subprocess.handles.length, 2)
})

test('POST /runs:configId 缺失 / 不存在 / 命令构造失败都回结构化错误', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  const missing = await postJson(port, `${API}/runs`, {})
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'request/config-id')

  const unknown = await postJson(port, `${API}/runs`, { configId: 'nope' })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'config/not-found')

  // 含 % 的参数在 cmd 结构化路径下被拒绝,错误透传但不抛异常。
  // 这条夹具是 cmd 语义专属:posix 侧同一个 % 不是非法输入,对应断言在同名的 posix 用例里
  const bad = await postJson(port, `${API}/runs`, { configId: 'bad' })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error.message, /shellCommand/)
})

// 平台由构造给出而非宿主碰巧:同一个含 % 的参数在 posix 下不是非法输入,
// 必须正常启动。win32 那侧的拒绝语义在同一份文件里由注入 platform 的用例固定。
test('POST /runs:posix 下含 % 的参数照常启动(该拒绝只属于 cmd 语义)', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS, platform: 'linux' })
  const started = await postJson(port, `${API}/runs`, { configId: 'bad' })
  assert.equal(started.status, 201)
  assert.equal(subprocess.handles.length, 1)
  const argv = subprocess.handles[0].argv
  assert.ok(!argv.some((item) => String(item).toLowerCase().endsWith('.bat')), `posix 不该有 .bat 载体: ${argv.join(' ')}`)
  assert.ok(argv.includes('-c'), `posix 整串命令走 -c: ${argv.join(' ')}`)
})

test('POST /runs:posix 下结构化命令走 /bin/sh -c,不进 .bat 载体', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS, platform: 'linux' })
  const started = await postJson(port, `${API}/runs`, { configId: 'srv' })
  assert.equal(started.status, 201)
  const argv = subprocess.handles[0].argv
  assert.notEqual(argv[0], 'cmd.exe', `posix 不该用 cmd.exe: ${argv[0]}`)
  assert.ok(argv.includes('-c'), `posix 走 -c: ${argv.join(' ')}`)
})

test('POST /runs:cwd 不存在时明确拒绝,不把坏路径交给 PTY', async (t) => {
  const { port, subprocess } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{ id: 'x', cwd: '${workspace}/no-such-dir', run: { command: 'node', args: ['-v'] } }],
    }),
  })
  const response = await postJson(port, `${API}/runs`, { configId: 'x' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'config/cwd')
  assert.equal(subprocess.handles.length, 0)
})

test('POST /runs:配置文件语法错误时回 400 而不是 500', async (t) => {
  const { port } = await boot(t, { configs: '{ broken' })
  const response = await postJson(port, `${API}/runs`, { configId: 'srv' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'config/syntax')
})

test('POST /runs:请求体不是 JSON 时由闸门拒绝', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  const response = await json(port, `${API}/runs`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
  assert.equal(response.status, 400)
})

test('POST /runs:宿主闸门拒绝时业务不执行', async (t) => {
  const { port, subprocess } = await boot(t, { connection: { requestRejection: () => 401 }, configs: CONFIGS })
  const response = await postJson(port, `${API}/runs`, { configId: 'srv' })
  assert.equal(response.status, 401)
  assert.equal(subprocess.handles.length, 0)
})

test('GET /runs/:id 与停止:未知 id 回 404,已知 id 回快照', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  assert.equal((await json(port, `${API}/runs/srv%231`)).status, 404)
  const started = await postJson(port, `${API}/runs`, { configId: 'srv' })
  const id = started.body.run.id
  const single = await json(port, `${API}/runs/${encodeURIComponent(id)}`)
  assert.equal(single.status, 200)
  assert.equal(single.body.run.id, id)
})

test('POST /runs/:id/stop:停止后状态落 stopped,再停幂等', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS })
  const started = await postJson(port, `${API}/runs`, { configId: 'srv' })
  const id = started.body.run.id
  const stopped = await postJson(port, `${API}/runs/${encodeURIComponent(id)}/stop`, {})
  assert.equal(stopped.status, 200)
  assert.equal(stopped.body.run.state, 'stopped')
  // 真实 Windows 行为:SIGINT 只是首选,真正终结靠 terminate;全程不出手 SIGTERM
  assert.deepEqual(subprocess.handles[0].signals, ['SIGINT'])
  assert.ok(subprocess.handles[0].terminates >= 1)
  const again = await postJson(port, `${API}/runs/${encodeURIComponent(id)}/stop`, {})
  assert.equal(again.body.alreadyStopped, true)
})

test('POST /runs/:id/stop:未知 id 回 404', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  const response = await postJson(port, `${API}/runs/nope%231/stop`, {})
  assert.equal(response.status, 404)
})

// 非法百分号编码曾让 decodeURIComponent 抛 URIError,被外层收敛成 500:
// 形状认得但没有合法 id,必须是 400 结构化错误(威胁面:乱码 URL 直接打进路由层)
test('GET /runs/:id:非法百分号编码回 400 而不是 500', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  for (const pathname of [`${API}/runs/%E0%A4%A/log`, `${API}/runs/%ZZ`, `${API}/runs/%E0%A4%A/stop`]) {
    const response = await json(port, pathname)
    assert.equal(response.status, 400, pathname)
    assert.equal(response.body.error.code, 'request/path', pathname)
  }
})

test('GET /runs/:id/log:按 since 字节游标取增量,帧形状与 bus 一致(含 from/to)', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS })
  const started = await postJson(port, `${API}/runs`, { configId: 'srv' })
  const id = started.body.run.id
  subprocess.handles[0].emit('hello\r\n')
  subprocess.handles[0].emit('world\r\n')
  // a) 正常关闭的换行:文本与游标同步推进
  const all = await waitForLog(
    port,
    `${API}/runs/${encodeURIComponent(id)}/log?since=0`,
    (body) => body.text === 'hello\r\nworld\r\n',
  )
  assert.equal(all.status, 200)
  // 协议文本保留缓冲原样(CRLF),因此 to-from 与文本字节数严格相等
  assert.equal(all.body.text, 'hello\r\nworld\r\n')
  assert.equal(all.body.state, 'running')
  assert.equal(all.body.from, 0)
  assert.equal(all.body.to, Buffer.byteLength('hello\r\nworld\r\n', 'utf8'))
  assert.equal(all.body.to - all.body.from, Buffer.byteLength(all.body.text, 'utf8'))
  assert.equal(all.body.hasMore, false)
  const delta = await json(port, `${API}/runs/${encodeURIComponent(id)}/log?since=${all.body.to}`)
  assert.equal(delta.body.text, '')
  assert.equal(delta.body.to, all.body.to)
  assert.equal((await json(port, `${API}/runs/nope/log`)).status, 404)
})

test('GET /runs/:id/log:未闭合的行只记游标不出文本,下一页跟进后不重不漏', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS })
  const started = await postJson(port, `${API}/runs`, { configId: 'srv' })
  const id = started.body.run.id
  // b) 只有换行没有内容:缓冲记了一行空行(字节已计入),REST 给出的是一行空文本,
  //    游标同步前进到它的末尾——不重不漏的前提下,空行本身就是合法的输出
  subprocess.handles[0].emit('\n')
  const bare = await json(port, `${API}/runs/${encodeURIComponent(id)}/log?since=0`)
  assert.equal(bare.body.text, '\r\n')
  assert.equal(bare.body.to, Buffer.byteLength('\r\n', 'utf8'))
  // c) 半行不发:游标不动,等换行到了再一并给出
  subprocess.handles[0].emit('partial')
  const half = await json(port, `${API}/runs/${encodeURIComponent(id)}/log?since=${bare.body.to}`)
  assert.equal(half.body.text, '')
  assert.equal(half.body.to, bare.body.to)
  subprocess.handles[0].emit(' done\r\n')
  const closed = await json(port, `${API}/runs/${encodeURIComponent(id)}/log?since=${bare.body.to}`)
  assert.equal(closed.body.text, 'partial done\r\n')
  assert.equal(closed.body.from, bare.body.to)
})

test('GET /runtimes:池文件缺失时回空池;POST 登记后按 id 可解析', async (t) => {
  const { port, workspace } = await boot(t)
  const empty = await json(port, `${API}/runtimes`)
  assert.equal(empty.status, 200)
  assert.equal(empty.body.exists, false)
  assert.deepEqual(empty.body.pool, { node: [], java: [], python: [], dotnet: [] })

  // 路由按 boot 注入的 win32 解析绝对路径, 所以这里给 win32 形状的路径;
  // 用 process.execPath 会在 Linux CI 上判成非绝对路径
  const nodePath = 'C:/Program Files/nodejs/node.exe'
  const created = await postJson(port, `${API}/runtimes`, { kind: 'node', id: 'node-dev', label: 'dev node', path: nodePath })
  assert.equal(created.status, 201)
  assert.equal(created.body.runtime.id, 'node-dev')

  const dup = await postJson(port, `${API}/runtimes`, { kind: 'node', id: 'node-dev', path: nodePath })
  assert.equal(dup.status, 409)

  const relative = await postJson(port, `${API}/runtimes`, { kind: 'node', id: 'rel', path: 'node' })
  assert.equal(relative.status, 400)

  const listed = await json(port, `${API}/runtimes`)
  assert.equal(listed.body.exists, true)
  assert.equal(listed.body.pool.node.length, 1)
  assert.equal(listed.body.pool.node[0].path, nodePath)
  assert.match(workspace, /.+/u)
})

test('POST /runs:声明了 runtime 但未登记时明确拒绝,不回落 PATH', async (t) => {
  const { port, subprocess } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{ id: 'jv', runtime: 'jdk17', run: { command: 'node', args: ['-v'] } }],
    }),
  })
  const response = await postJson(port, `${API}/runs`, { configId: 'jv' })
  assert.equal(response.status, 404)
  assert.equal(response.body.error.code, 'runtime/not-found')
  assert.equal(subprocess.handles.length, 0, '解析不到运行库时不得启动进程')
})

test('POST /runs:登记过的 runtime 只把 env 注入子进程', async (t) => {
  const { port, subprocess, workspace } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{ id: 'nd', runtime: 'node-dev', run: { command: 'node', args: ['-v'] } }],
    }),
    runtimeEntries: { node: [{ id: 'node-dev', path: process.execPath }] },
  })
  const response = await postJson(port, `${API}/runs`, { configId: 'nd' })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.run.runtime, 'node-dev')
  // node 的池映射不加 PATH 前缀:宿主自己的 node_modules 挂在这个 node 上,换 PATH 会把宿主副作用带进子进程
  assert.equal(subprocess.handles[0].env?.PATH, undefined)
  assert.equal(process.env.PATH !== undefined, true)
  assert.match(workspace, /.+/u)
})

test('runtimes/detect:默认并入池并落盘,dryRun 只看结果', async (t) => {
  const { port } = await boot(t, {
    runtimeEntries: { node: [{ id: 'node-dev', path: process.execPath, version: process.version.slice(1) }] },
  })
  const dry = await json(port, `${API}/runtimes/detect?dryRun=1`)
  assert.equal(dry.status, 200)
  assert.ok(Array.isArray(dry.body.added))
  // 已登记的路径不重复加入
  assert.equal(dry.body.added.some((entry) => entry.path === process.execPath), false)
  const listed = await json(port, `${API}/runtimes`)
  assert.equal(listed.body.pool.node.length, 1, 'dryRun 不落盘')
})

test('健康路由:执行面就绪时回报 workspace 与默认 shell', async (t) => {
  const { port } = await boot(t, { configs: CONFIGS })
  const response = await json(port, `${API}/health`)
  assert.equal(response.status, 200)
  assert.equal(response.body.capabilities.spawnTerminal, true)
  assert.equal(response.body.enabled, true)
})

// 能跑要求两件事同时成立: 宿主有终端能力, 且当前会话有工作区。
// 缺工作区却报 enabled, UI 会当成可用, 用户点下去才撞 409
test('工作区取不到时健康路由如实回报不可用', async (t) => {
  const { port } = await boot(t, {
    environmentOf: async () => ({ ok: false, cwd: null, workspaceSource: null, workspaceReason: '测试: 没有会话', shell: null, sessionId: null }),
  })
  const health = await json(port, `${API}/health`)
  assert.equal(health.status, 200)
  assert.equal(health.body.workspace, null)
  assert.equal(health.body.configFile, null)
  assert.equal(health.body.enabled, false)
  assert.match(health.body.workspaceReason, /没有会话/u)

  // 需要工作区的路由一律 409, 不拿别的目录顶替
  for (const path of [`${API}/configs`, `${API}/runs`]) {
    const response = await json(port, path)
    assert.equal(response.status, 409, path)
    assert.equal(response.body.error.code, 'workspace/unavailable', path)
  }
})

test('未知路径回 404 JSON;SSE 路由已删除', async (t) => {
  const { port } = await boot(t)
  for (const [method, path] of [['GET', `${API}/nope`], ['POST', `${API}/runs/x/y/z`]]) {
    const response = await json(port, path, method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: '{}' } : undefined)
    assert.equal(response.status, 404, `${method} ${path}`)
    assert.equal(typeof response.body, 'object')
  }
  // SSE 废弃:同一条路径必须落成 404,而不是一个永远不结束的事件流
  const stream = await json(port, `${API}/stream`)
  assert.equal(stream.status, 404)
  assert.equal(stream.headers.get('content-type'), 'application/json; charset=utf-8')
})
// ---- M6:项目扫描与配置落盘 ----

const SCAN_PACKAGE = JSON.stringify({
  name: 'scan-demo',
  scripts: { dev: 'vite', start: 'node server.js' },
})

async function bootWithProject(t, script) {
  const booted = await boot(t)
  const { mkdir, writeFile } = await import('node:fs/promises')
  const configPath = join(booted.workspace, '.dsh', 'run', 'configs.json')
  await mkdir(join(booted.workspace, 'app'), { recursive: true })
  await writeFile(join(booted.workspace, 'app', 'package.json'), script ?? SCAN_PACKAGE, 'utf8')
  // 首次请求只读时候选表可能还没生成:先落一份空配置,后续“落盘”断言才有确定起点
  if (!existsSync(configPath)) {
    await mkdir(join(booted.workspace, '.dsh', 'run'), { recursive: true })
    await writeFile(configPath, JSON.stringify({ version: '1', configurations: [] }), 'utf8')
  }
  return booted
}

test('POST /scan:返回建议列表但不落盘', async (t) => {
  const { port, workspace } = await bootWithProject(t)
  const response = await postJson(port, `${API}/scan`, {})
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.ok, true)
  assert.equal(response.body.summary.node, 2)
  assert.deepEqual(response.body.suggestions.map((entry) => entry.id), ['npm:app:dev', 'npm:app:start'])
  assert.equal(response.body.truncated, false)
  // 配额口径随响应回传:数的是候选工程,不是文件数
  assert.equal(response.body.limits.maxProjects, SCAN_LIMIT_MAX)
  assert.ok(response.body.limits.maxDirs > response.body.limits.maxProjects)
  // 扫描只读:配置文件仍不存在
  const configs = await json(port, `${API}/configs`)
  assert.equal(configs.body.exists, true)
  assert.deepEqual(configs.body.configurations, [])
  assert.equal(response.body.configFile, join(workspace, '.dsh', 'run', 'configs.json'))
})

test('POST /scan:maxProjects 可压低但不可越界', async (t) => {
  const { port, workspace } = await bootWithProject(t)
  const huge = await postJson(port, `${API}/scan`, { maxProjects: 999999 })
  assert.equal(huge.body.limits.maxProjects, SCAN_LIMIT_MAX)
  // 低于下限按下限算:请求只能收紧,不能放宽
  const tiny = await postJson(port, `${API}/scan`, { maxProjects: SCAN_LIMIT_MIN - 1 })
  assert.equal(tiny.body.limits.maxProjects, SCAN_LIMIT_MIN)
  // 压低到刚好装得下现有工程:一个都不漏,不置截断
  const exact = await postJson(port, `${API}/scan`, { maxProjects: SCAN_LIMIT_MIN })
  assert.equal(exact.body.truncated, false)
  assert.deepEqual(exact.body.projects, ['app'])
  assert.ok(workspace.length > 0)
})

test('POST /scan:已存在的同名配置在建议里标记 exists,落盘时跳过不覆盖', async (t) => {
  const existing = JSON.stringify({
    version: '1',
    configurations: [{ id: 'npm:app:dev', name: '我改过的名字', run: { command: 'npm', args: ['run', 'dev'] } }],
  })
  const { port, workspace } = await bootWithProject(t)
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await writeFile(join(workspace, '.dsh', 'run', 'configs.json'), existing, 'utf8')

  const scanned = await postJson(port, `${API}/scan`, {})
  const dev = scanned.body.suggestions.find((entry) => entry.id === 'npm:app:dev')
  assert.equal(dev.exists, true)
  assert.deepEqual(scanned.body.existing, ['npm:app:dev'])

  const written = await postJson(port, `${API}/configs`, {
    suggestions: scanned.body.suggestions,
  })
  assert.equal(written.status, 201)
  assert.deepEqual(written.body.added, ['npm:app:start'])
  assert.deepEqual(written.body.skipped, [{ id: 'npm:app:dev', reason: 'exists' }])
  const result = await json(port, `${API}/configs`)
  const kept = result.body.configurations.find((entry) => entry.id === 'npm:app:dev')
  assert.equal(kept.name, '我改过的名字', '同名配置不得被扫描结果覆盖')
  assert.equal(result.body.configurations.length, 2)
})

test('POST /configs:同一批重复提交不再新增(幂等),空勾选回 200', async (t) => {
  const { port } = await bootWithProject(t)
  const scanned = await postJson(port, `${API}/scan`, {})
  const first = await postJson(port, `${API}/configs`, { suggestions: scanned.body.suggestions })
  assert.equal(first.status, 201)
  const again = await postJson(port, `${API}/configs`, { suggestions: scanned.body.suggestions })
  assert.equal(again.status, 200)
  assert.deepEqual(again.body.added, [])
  assert.equal(again.body.skipped.length, 2)
  const empty = await postJson(port, `${API}/configs`, { suggestions: [] })
  assert.equal(empty.status, 200)
  const invalid = await postJson(port, `${API}/configs`, { suggestions: 'nope' })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'request/suggestions')
})

test('POST /configs:document 整份替换仍然校验', async (t) => {
  const { port } = await boot(t)
  const bad = await postJson(port, `${API}/configs`, { document: { configurations: [{ id: 'x', run: {} }] } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'config/command-missing')
  const good = await postJson(port, `${API}/configs`, {
    document: { version: '1', configurations: [{ id: 'x', run: { command: 'node', args: ['-v'] } }] },
  })
  assert.equal(good.status, 200)
  assert.equal(good.body.configurations[0].id, 'x')
})

test('POST /scan:工作目录不存在时回 400;GET 不被接受', async (t) => {
  const { port } = await bootWithProject(t)
  const missing = await postJson(port, `${API}/scan`, { workspace: 'no-such-dir' })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'scan/workspace')
  const get = await json(port, `${API}/scan`)
  assert.equal(get.status, 405)
})

test('POST /scan:首行过闸门,宿主拒绝时既不扫描也不读配置', async (t) => {
  const { port } = await boot(t, { connection: { requestRejection: () => 403 } })
  const response = await postJson(port, `${API}/scan`, {})
  assert.equal(response.status, 403)
  const write = await postJson(port, `${API}/configs`, { suggestions: [] })
  assert.equal(write.status, 403)
})

test('POST /runs:有 build 的配置先跑编译,编译成功后才起服务', async (t) => {
  const { port, subprocess } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{
        id: 'boot',
        build: { command: 'node', args: ['-e', 'build'] },
        run: { command: 'node', args: ['server.js'] },
      }],
    }),
  })
  const pending = postJson(port, `${API}/runs`, { configId: 'boot' })
  // 等编译句柄出现后结算成 exit 0
  const buildHandle = await waitFor(() => subprocess.handles[0])
  buildHandle.emit('compiled ok\r\n')
  buildHandle.settle({ exitCode: 0, signal: null })
  const started = await pending
  assert.equal(started.status, 201, JSON.stringify(started.body))
  assert.equal(started.body.run.state, 'running')
  assert.equal(subprocess.handles.length, 2, '编译完才 spawn 运行进程')
  assert.equal(started.body.run.build.state, 'ok')
  const log = await json(port, `${API}/runs/${encodeURIComponent(started.body.run.id)}/log?since=0`)
  assert.match(log.body.text, /\[build\] compiled ok/)
})

test('POST /runs:编译失败落 build_failed,服务没起来', async (t) => {
  const { port, subprocess } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{
        id: 'boot',
        build: { command: 'node', args: ['-e', 'build'] },
        run: { command: 'node', args: ['server.js'] },
      }],
    }),
  })
  const pending = postJson(port, `${API}/runs`, { configId: 'boot' })
  const buildHandle = await waitFor(() => subprocess.handles[0])
  buildHandle.emit('error TS2304\r\n')
  buildHandle.settle({ exitCode: 2, signal: null })
  const failed = await pending
  assert.equal(failed.status, 400)
  assert.equal(failed.body.error.code, 'build/failed')
  assert.equal(subprocess.handles.length, 1, '编译失败时绝不 spawn 运行进程')
  assert.equal(failed.body.run?.state ?? (await json(port, `${API}/runs/${encodeURIComponent('boot#1')}`)).body.run.state, 'build_failed')
  const log = await json(port, `${API}/runs/${encodeURIComponent('boot#1')}/log?since=0`)
  assert.match(log.body.text, /\[build\] error TS2304/)
})

test('POST /runs:编译期间点停止 → 中止编译,状态落 stopped', async (t) => {
  const { port, subprocess } = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{
        id: 'boot',
        build: { command: 'node', args: ['-e', 'slow-build'] },
        run: { command: 'node', args: ['server.js'] },
      }],
    }),
  })
  const pending = postJson(port, `${API}/runs`, { configId: 'boot' })
  const buildHandle = await waitFor(() => subprocess.handles[0])
  // 停止请求先让注册表把状态改写成 stopping,再让编译结算;否则编译自己先落 build_failed 是正确行为
  const stopping = postJson(port, `${API}/runs/${encodeURIComponent('boot#1')}/stop`, {})
  await waitForState(port, `${API}/runs/${encodeURIComponent('boot#1')}`, 'stopping')
  buildHandle.settle({ exitCode: 1, signal: null })
  const stopped = await stopping
  const settled = await waitForState(port, `${API}/runs/${encodeURIComponent('boot#1')}`, 'stopped')
  await pending.catch(() => null)
  assert.equal(stopped.body.run.state, 'stopped', JSON.stringify(stopped.body))
  assert.equal(settled.state, 'stopped')
  assert.equal(subprocess.handles.length, 1, '被中止的编译不得放行到运行')
})

// 轮询等一个条件成立(句柄由 spawn 异步给出,不能固定拍数)
async function waitFor(get, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = get()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('等不到期望的值')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// 等实例落进某个状态
async function waitForState(port, path, state, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const response = await json(port, path)
    if (response.body?.run?.state === state) return response.body.run
    if (Date.now() > deadline) throw new Error(`等不到状态 ${state}, 当前 ${response.body?.run?.state}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// ---- 设置:读写、范围校验、持久化、损坏容错、闸门 ----

const DEFAULT_SETTINGS = { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES }

test('GET /settings:没有设置文件时给默认值与区间', async (t) => {
  const { port } = await boot(t)
  const response = await json(port, `${API}/settings`)
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.deepEqual(response.body.settings, DEFAULT_SETTINGS)
  assert.deepEqual(response.body.defaults, DEFAULT_SETTINGS)
  assert.equal(response.body.exists, false)
  assert.equal(response.body.corrupt, false)
  assert.deepEqual(response.body.limits.maxConcurrent, { min: 1, max: 32, default: 8 })
  assert.deepEqual(response.body.limits.instanceLimit, { min: 1, max: 16, default: 1 })
  assert.deepEqual(response.body.limits.logBufferBytes, { min: MIN_LOG_BUFFER_BYTES, max: MAX_LOG_BUFFER_BYTES, default: DEFAULT_LOG_BUFFER_BYTES })
  assert.match(response.body.file, /settings\.json$/u)
})

test('POST /settings:写入后读回一致,文件真落盘', async (t) => {
  const { port } = await boot(t)
  const written = await postJson(port, `${API}/settings`, { maxConcurrent: 12 })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.deepEqual(written.body.settings, { maxConcurrent: 12, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.deepEqual(written.body.saved, ['maxConcurrent'])

  const read = await json(port, `${API}/settings`)
  assert.deepEqual(read.body.settings, { maxConcurrent: 12, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.equal(read.body.exists, true)

  // 实例上限是独立字段,部分更新不动 maxConcurrent
  const second = await postJson(port, `${API}/settings`, { instanceLimit: 4 })
  assert.equal(second.status, 200)
  assert.deepEqual(second.body.settings, { maxConcurrent: 12, instanceLimit: 4, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('POST /settings:越界与类型错误回 400,错误指到字段,磁盘不动', async (t) => {
  const { port } = await boot(t)
  const cases = [
    { maxConcurrent: 33 },
    { maxConcurrent: 0 },
    { maxConcurrent: 1.5 },
    { maxConcurrent: '8' },
    { instanceLimit: 17 },
    { instanceLimit: -1 },
  ]
  for (const bad of cases) {
    const response = await postJson(port, `${API}/settings`, bad)
    assert.equal(response.status, 400, JSON.stringify(bad))
    assert.equal(response.body.ok, false)
    assert.equal(response.body.error.code, 'settings/range')
    assert.equal(response.body.error.field, Object.keys(bad)[0])
  }
  const unknown = await postJson(port, `${API}/settings`, { maxConcurrents: 4 })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'settings/unknown')

  const read = await json(port, `${API}/settings`)
  assert.equal(read.body.exists, false, '被拒的写入不得留下文件')
})

test('POST /settings:两端闭区间都能写进去', async (t) => {
  const { port } = await boot(t)
  assert.equal((await postJson(port, `${API}/settings`, { maxConcurrent: 1, instanceLimit: 1 })).status, 200)
  const high = await postJson(port, `${API}/settings`, { maxConcurrent: 32, instanceLimit: 16 })
  assert.equal(high.status, 200)
  assert.deepEqual(high.body.settings, { maxConcurrent: 32, instanceLimit: 16, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('POST /settings:请求体不是 JSON 或不是对象时回 400', async (t) => {
  const { port } = await boot(t)
  const broken = await json(port, `${API}/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })
  assert.equal(broken.status, 400)
  assert.equal(broken.body.error.code, 'request/json')

  const array = await postJson(port, `${API}/settings`, [1, 2])
  assert.equal(array.status, 400)
  assert.equal(array.body.error.code, 'settings/body')
})

test('POST /settings:非 JSON content-type 与跨源由闸门拒绝', async (t) => {
  const { port } = await boot(t)
  const text = await json(port, `${API}/settings`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"maxConcurrent":4}' })
  assert.equal(text.status, 400)

  const crossOrigin = await json(port, `${API}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example', host: `127.0.0.1:${port}` },
    body: '{"maxConcurrent":4}',
  })
  assert.equal(crossOrigin.status, 403)
})

test('GET/POST /settings:无 cookie 时由宿主闸门 401,业务不执行', async (t) => {
  const { port } = await boot(t, { connection: { requestRejection: () => 401 } })
  const read = await json(port, `${API}/settings`)
  assert.equal(read.status, 401)
  assert.equal(read.body, 'unauthorized')
  const write = await postJson(port, `${API}/settings`, { maxConcurrent: 4 })
  assert.equal(write.status, 401)
})

test('GET /settings:闸门 403 同样拦下读', async (t) => {
  const { port } = await boot(t, { connection: { requestRejection: () => 403 } })
  assert.equal((await json(port, `${API}/settings`)).status, 403)
})

test('GET /settings:设置文件损坏时给默认值并标记 corrupt,原文另存', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-settings-boot-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const settingsFile = join(workspace, SETTINGS_FILE_NAME)
  await writeFile(settingsFile, '{ "maxConcurrent": ', 'utf8')
  const { port } = await boot(t, { settingsFile })
  const read = await json(port, `${API}/settings`)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body.settings, DEFAULT_SETTINGS)
  assert.equal(read.body.corrupt, true)
  assert.equal(read.body.exists, true)
  assert.equal(await readFile(`${settingsFile}.corrupt`, 'utf8'), '{ "maxConcurrent": ')
})

test('POST /settings:损坏文件不挡写入,写后 corrupt 消失', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-settings-boot-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const settingsFile = join(workspace, SETTINGS_FILE_NAME)
  await writeFile(settingsFile, 'not json at all', 'utf8')
  const { port } = await boot(t, { settingsFile })
  const written = await postJson(port, `${API}/settings`, { instanceLimit: 2 })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  const read = await json(port, `${API}/settings`)
  assert.equal(read.body.corrupt, false)
  assert.deepEqual(read.body.settings, { maxConcurrent: 8, instanceLimit: 2, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('GET /settings:active 以注册表当下闸门为准,未接换表回调时 applied 如实为假', async (t) => {
  // 生效值由注册表真实闸门决定;未注入 onSettingsChanged 时写入只落盘,applied 必须为假
  const { port } = await boot(t, { registryOptions: { maxConcurrent: 3, instanceLimit: 2 }, maxConcurrent: 3, instanceLimit: 2 })
  const before = await json(port, `${API}/settings`)
  assert.deepEqual(before.body.active, { maxConcurrent: 3, instanceLimit: 2 })
  assert.equal(before.body.applied, false, '注册表上限与默认值不同:尚未生效')

  const aligned = await postJson(port, `${API}/settings`, { maxConcurrent: 3, instanceLimit: 2 })
  assert.equal(aligned.status, 200)
  assert.equal((await json(port, `${API}/settings`)).body.applied, true)

  // 再改成别的值:没有换表回调,落盘成功但运行期仍按旧闸门,applied 如实为假
  const changed = await postJson(port, `${API}/settings`, { maxConcurrent: 9 })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.applied, false)
  assert.deepEqual(changed.body.active, { maxConcurrent: 3, instanceLimit: 2 })
  assert.equal(changed.body.appliedError.code, 'settings/rebuild')
})

test('POST /settings:注入换表回调时当场生效并回报 applied', async (t) => {
  // 用真实的单例路由器探针替换:回调被调用一次,回报 ok 后 applied 转真
  const calls = []
  const { port } = await boot(t, {
    onSettingsChanged: async (settings) => {
      calls.push(settings)
      return { ok: true }
    },
  })
  const changed = await postJson(port, `${API}/settings`, { maxConcurrent: 3 })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.applied, true)
  // 回调收到的是整份设置(含日志缓冲),换表方据此重建注册表
  assert.deepEqual(calls, [{ maxConcurrent: 3, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES }])
})

test('POST /settings:换表回调报错时 applied 为假并带回原因', async (t) => {
  const { port } = await boot(t, {
    onSettingsChanged: async () => ({ ok: false, error: { code: 'settings/rebuild', message: '换表失败' } }),
  })
  const changed = await postJson(port, `${API}/settings`, { maxConcurrent: 3 })
  assert.equal(changed.status, 200, '落盘成功就不该报写失败')
  assert.equal(changed.body.applied, false)
  assert.equal(changed.body.appliedError.code, 'settings/rebuild')
})

test('GET /settings:defaults 反映调用方给的默认值', async (t) => {
  const { port } = await boot(t, { defaults: { maxConcurrent: 16, instanceLimit: 3 } })
  const response = await json(port, `${API}/settings`)
  assert.deepEqual(response.body.defaults, { maxConcurrent: 16, instanceLimit: 3, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.deepEqual(response.body.settings, { maxConcurrent: 16, instanceLimit: 3, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('POST /settings:不支持的方法回 405(写方法先过 JSON 闸门)', async (t) => {
  const { port } = await boot(t)
  // DELETE 属于写方法,薄闸门先查 content-type;带 JSON 头才走到路由分发
  const response = await json(port, `${API}/settings`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })
  assert.equal(response.status, 405)
  assert.equal(response.body.error.code, 'request/method')
  // 不带 JSON 头的 DELETE 被闸门挡在业务面之前
  assert.equal((await json(port, `${API}/settings`, { method: 'DELETE' })).status, 400)
})

// ---- 清空运行历史 ----

test('POST /runs/history:只清终态记录,在跑的不动,落盘日志保留', async (t) => {
  const { port, subprocess } = await boot(t, { configs: CONFIGS })
  const first = await postJson(port, `${API}/runs`, { configId: 'srv' })
  const firstId = first.body.run.id
  // 让第一条跑完成为终态,再起第二条仍在跑
  await waitFor(() => subprocess.handles[0])
  subprocess.handles[0].settle({ exitCode: 0, signal: null })
  await waitForState(port, `${API}/runs/${encodeURIComponent(firstId)}`, 'stopped')
  const second = await postJson(port, `${API}/runs`, { configId: 'srv' })
  assert.equal(second.body.run.state, 'running')

  const cleared = await postJson(port, `${API}/runs/history`, {})
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.deepEqual(cleared.body.cleared, [firstId])
  assert.equal(cleared.body.before, 2)

  const list = await json(port, `${API}/runs`)
  assert.deepEqual(list.body.runs.map((run) => run.id), [second.body.run.id])
  assert.equal((await json(port, `${API}/runs/${encodeURIComponent(firstId)}`)).status, 404)
})

test('POST /runs/history:GET 不接受;无 cookie 时闸门 401', async (t) => {
  const { port } = await boot(t)
  assert.equal((await json(port, `${API}/runs/history`)).status, 405)
  const rejected = await boot(t, { connection: { requestRejection: () => 401 } })
  assert.equal((await postJson(rejected.port, `${API}/runs/history`, {})).status, 401)
})

// ---- 运行库删除(设置页"可增删"里的删) ----

test('DELETE /runtimes/:kind/:id:删掉已登记条目,再删回 404', async (t) => {
  const runtimeEntries = {
    node: [
      { id: 'node22', label: 'node 22', path: 'C:/nodejs/node.exe', version: '22.0.0' },
      { id: 'node18', label: 'node 18', path: 'C:/node18/node.exe', version: '18.0.0' },
    ],
    java: [],
  }
  const { port } = await boot(t, { runtimeEntries })
  // DELETE 是写方法:闸门要求 JSON content-type,与 POST 同一条跨源防线
  const removed = await json(port, `${API}/runtimes/node/node22`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.equal(removed.body.kind, 'node')
  assert.deepEqual(removed.body.pool.node.map((entry) => entry.id), ['node18'])

  const again = await json(port, `${API}/runtimes/node/node22`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })
  assert.equal(again.status, 404)
  assert.equal(again.body.error.code, 'runtime/not-found')

  const listed = await json(port, `${API}/runtimes`)
  assert.deepEqual(listed.body.pool.node.map((entry) => entry.id), ['node18'])
})

test('DELETE /runtimes/:kind/:id:GET 不被接受,路径形状不对回 400', async (t) => {
  const { port } = await boot(t, { runtimeEntries: { node: [] } })
  const jsonDelete = { method: 'DELETE', headers: { 'content-type': 'application/json' } }
  assert.equal((await json(port, `${API}/runtimes/node/node22`)).status, 405)
  assert.equal((await json(port, `${API}/runtimes/node/node22`, { method: 'DELETE' })).status, 400, '写方法必须先过 JSON 闸门')
  assert.equal((await json(port, `${API}/runtimes/node`, jsonDelete)).status, 400)
  assert.equal((await json(port, `${API}/runtimes/node/x/y`, jsonDelete)).status, 400)
})

test('DELETE /runtimes/:kind/:id:无 cookie 时闸门 401', async (t) => {
  const { port } = await boot(t, { connection: { requestRejection: () => 401 }, runtimeEntries: { node: [] } })
  const response = await json(port, `${API}/runtimes/node/node22`, { method: 'DELETE' })
  assert.equal(response.status, 401)
})
