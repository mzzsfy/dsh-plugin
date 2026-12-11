// workspace-follow.test.mjs:扫描/配置/启动跟随当前会话工作区,已运行实例原地不动。
// 五个场景各一条用例,全部走真实 REST 面与真实注册表,只把 PTY 换成假实现:
//   1. A 启动实例 → 切到 B → 实例仍 running、cwd 仍是 A、日志继续输出;
//   2. B 扫描 → 建议 cwd 全在 B 下;
//   3. B 新建配置 → 落 <B>/.dsh/run/configs.json;
//   4. 切回 A → A 的配置回来,B 的不出现;
//   5. A 的实例停止后,历史仍在存储里(不因切工作区被清)。
//
// 这一组是"缓存不得复活"的主守卫:实现里任何一处把工作区算一次就固定,
// 场景 1/2/3/4 会立刻在同一进程内暴露。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRegistry } from '../src/lib/registry.mjs'
import { createRuntimePool } from '../src/lib/runtime.mjs'
import { createRouter } from '../src/routes.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { configPath, loadConfigs } from '../src/lib/config.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'
const PLATFORM = 'win32'

// 假 PTY:输出一行含 cwd 的回显,进程不自行退出(常驻服务形态)。
// terminate 结算成 stopped,让停止路径可断言
function fakeSubprocess() {
  const spawned = []
  return {
    spawned,
    async spawnTerminal(spec) {
      const listeners = []
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const handle = {
        done,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() { resolveDone({ exitCode: 0, signal: null }) },
      }
      spawned.push({ cwd: spec.cwd, argv: spec.argv })
      setImmediate(() => {
        for (const listener of listeners) listener(Buffer.from(`cwd=${spec.cwd}\n`, 'utf8'))
      })
      return handle
    },
  }
}

/**
 * 装配一套会切换工作区的执行面。
 * current 是可变的"当前会话":切工作区就是换掉它,REST 面每次请求重新解析。
 */
async function boot(t) {
  const root = await mkdtemp(join(tmpdir(), 'rd-follow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceA = join(root, 'proj-a')
  const workspaceB = join(root, 'proj-b')
  for (const dir of [workspaceA, workspaceB]) await mkdir(dir, { recursive: true })
  // 两个工作区各放一个可被扫描到的工程,证明扫描建议确实来自当前工作区
  await writeFile(join(workspaceA, 'package.json'), JSON.stringify({ name: 'proj-a', scripts: { dev: 'node a.js' } }), 'utf8')
  await writeFile(join(workspaceB, 'package.json'), JSON.stringify({ name: 'proj-b', scripts: { dev: 'node b.js' } }), 'utf8')

  const subprocess = fakeSubprocess()
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess } })
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform: PLATFORM })
  const runtimes = createRuntimePool({ file: join(root, 'runtimes.json'), env: {}, platform: PLATFORM, logger: quiet })

  // 会话 → 工作区:切工作区就是换 state.sessionId。不带会话头的请求按"无法确定"处理
  // (与实现一致:不猜最近活跃会话),这里显式回落到进程目录,用例断言不依赖这条回落
  const state = { sessionId: 'session-a' }
  const workspaceOfSession = { 'session-a': workspaceA, 'session-b': workspaceB }
  const environmentOf = async ({ sessionId = null } = {}) => {
    const workspace = sessionId === null ? process.cwd() : workspaceOfSession[sessionId]
    if (workspace === undefined) throw new Error(`未知会话 ${sessionId}`)
    return { ok: true, cwd: workspace, workspaceSource: 'session', workspaceReason: '测试', shell: 'cmd.exe', sessionId, platform: PLATFORM }
  }
  const router = createRouter({
    ctx,
    registry,
    runtimes,
    dataDir: join(root, 'data'),
    platform: PLATFORM,
    environmentOf,
    configs: {
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => 'cmd.exe',
    },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })

  // 带会话头的请求:所有断言都走这条,模拟"用户在某个会话里操作"
  const call = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': state.sessionId, ...(init.headers ?? {}) },
    })
    return { status: response.status, body: await response.json() }
  }

  // 切工作区:等价于用户切换到另一个会话(工作区跟着变)
  const open = async (workspace, sessionId) => {
    state.sessionId = sessionId
  }

  // runId → 该实例启动时的 cwd。runId 的序号与 spawn 顺序一一对应(configId#seq),
  // 这里让每条用例在启动后显式登记,避免依赖全局推断
  const runSpwanCwd = new Map()
  const rememberCwd = (runId, cwd) => { runSpwanCwd.set(runId, cwd) }

  return { port, root, workspaceA, workspaceB, open, call, registry, subprocess, state, rememberCwd, runSpwanCwd }
}

// 写请求带会话头:等价于"用户在这个会话里点了按钮"
const postJson = (call, path, body) => call(path, { method: 'POST', body: JSON.stringify(body) })

const waitFor = async (probe, { timeoutMs = 4000, intervalMs = 20 } = {}) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('等不到期望的值')
    await new Promise((done) => setTimeout(done, intervalMs))
  }
}

// BDD 场景一:在 A 启动实例,切到 B,实例仍在 A 的目录里跑且状态不变
test('场景1: A 启动实例 → 切到 B → 实例仍 running 且 cwd 仍是 A', async (t) => {
  const env = await boot(t)
  const { port } = env

  await postJson(env.call, `${API}/configs`, {
    configuration: { id: 'svc-a', run: { command: 'node', args: ['a.js'] }, isService: true },
  }).then((response) => assert.equal(response.status, 201, JSON.stringify(response.body)))

  const started = await postJson(env.call, `${API}/runs`, { configId: 'svc-a' })
  assert.equal(started.status, 201)
  const runId = started.body.run.id
  await waitFor(async () => (await env.call(`${API}/runs/${encodeURIComponent(runId)}`)).body.run.state === 'running')

  // 启动时 cwd 锚在 A
  assert.equal(env.subprocess.spawned.at(-1).cwd, env.workspaceA)
  env.rememberCwd(runId, env.subprocess.spawned.at(-1).cwd)

  // 切到 B:不重启插件、不重建执行面
  await env.open(env.workspaceB, 'session-b')

  const after = await env.call(`${API}/runs/${encodeURIComponent(runId)}`)
  assert.equal(after.body.run.state, 'running', '已运行实例不许因切换工作区被停掉')
  // 实例的 cwd 冻结在注册表记录里(spec/cwd/env 入队即自包含),不会被当前会话改写。
  // 公开快照不回显 cwd,这里直接看该实例那一次 spawn 的 cwd,并断言之后没有二次 spawn
  const spawnsAfterSwitch = env.subprocess.spawned.length
  assert.equal(env.runSpwanCwd.get(runId), env.workspaceA, '已运行实例的 cwd 必须还是它启动时的工作区')
  assert.equal(spawnsAfterSwitch, 1, '切换工作区不许重起已运行的实例')

  // 健康面必须报 B(当下值),而不是启动时的 A。此时 state.sessionId 已是 session-b,
  // env.call 默认带的就是它
  const health = await env.call(`${API}/health`)
  assert.equal(health.body.workspace, env.workspaceB, `健康面应是 B, 实际 ${health.body.workspace} (${health.body.workspaceSource})`)
  assert.equal(health.body.workspaceSource, 'session')

  // 日志继续可读:切换不影响已运行实例的日志游标
  const log = await env.call(`${API}/runs/${encodeURIComponent(runId)}/log`)
  assert.equal(log.status, 200)
  assert.match(log.body.text, /cwd=/u)
})

// BDD 场景二:B 扫描,建议 cwd 全在 B 下
test('场景2: 切到 B 后扫描,建议 cwd 全在 B 下', async (t) => {
  const env = await boot(t)
  const { port } = env

  const scanA = await postJson(env.call, `${API}/scan`, {})
  assert.equal(scanA.status, 200)
  assert.equal(scanA.body.workspace, env.workspaceA)
  assert.ok(scanA.body.suggestions.length > 0, 'A 下应扫到工程')
  for (const suggestion of scanA.body.suggestions) {
    // 建议的 cwd 是 ${workspace} 投影(可移植),工程归属看 scanDir:必须落在 A 之内
    assert.equal(suggestion.scanDir, env.workspaceA, `A 扫描的工程越界: ${suggestion.scanDir}`)
    assert.ok(suggestion.cwd === '${workspace}' || suggestion.cwd.startsWith('${workspace}/'), `A 建议的 cwd 不是工作区投影: ${suggestion.cwd}`)
  }

  await env.open(env.workspaceB, 'session-b')
  const scanB = await postJson(env.call, `${API}/scan`, {})
  assert.equal(scanB.status, 200)
  assert.equal(scanB.body.workspace, env.workspaceB, '扫描根必须跟随当前会话')
  assert.ok(scanB.body.suggestions.length > 0, 'B 下应扫到工程')
  for (const suggestion of scanB.body.suggestions) {
    assert.equal(suggestion.scanDir, env.workspaceB, `B 扫描的工程越界: ${suggestion.scanDir}`)
    // 投影锚到 B 之后,落盘时 cwd 展开出来必须真的在 B 下
    assert.equal(suggestion.cwd.replace('${workspace}', env.workspaceB), env.workspaceB)
  }
  // 落盘位置也随会话:B 的配置写在 B 下
  assert.equal(scanB.body.configFile, configPath(env.workspaceB))
})

// BDD 场景三/四:B 新建配置落 B,A 的配置在 A 且互相不可见
test('场景3/4: B 新建配置落 B;切回 A 只见 A 的配置', async (t) => {
  const env = await boot(t)
  const { port } = env

  // A 建一条
  const createdA = await postJson(env.call, `${API}/configs`, {
    configuration: { id: 'only-a', run: { command: 'node', args: ['a.js'] } },
  })
  assert.equal(createdA.status, 201)
  const fileA = configPath(env.workspaceA)
  assert.ok(existsSync(fileA), 'A 的配置必须落在 A 的 .dsh/run/configs.json')

  // 切到 B 建一条
  await env.open(env.workspaceB, 'session-b')
  const createdB = await postJson(env.call, `${API}/configs`, {
    configuration: { id: 'only-b', run: { command: 'node', args: ['b.js'] } },
  })
  assert.equal(createdB.status, 201)
  const fileB = configPath(env.workspaceB)
  assert.ok(existsSync(fileB), 'B 的配置必须落在 B 的 .dsh/run/configs.json')

  // 两份文件互不干扰:各只有自己那条
  const readA = JSON.parse(await readFile(fileA, 'utf8'))
  const readB = JSON.parse(await readFile(fileB, 'utf8'))
  assert.deepEqual(readA.configurations.map((entry) => entry.id), ['only-a'])
  assert.deepEqual(readB.configurations.map((entry) => entry.id), ['only-b'])

  // 在 B 看列表:只有 B 的
  const listB = await env.call(`${API}/configs`)
  assert.equal(listB.body.workspace, env.workspaceB)
  assert.deepEqual(listB.body.configurations.map((entry) => entry.id), ['only-b'])

  // 切回 A:A 的配置回来,B 的不出现
  await env.open(env.workspaceA, 'session-a')
  const listA = await env.call(`${API}/configs`)
  assert.equal(listA.body.workspace, env.workspaceA)
  assert.deepEqual(listA.body.configurations.map((entry) => entry.id), ['only-a'])
  assert.ok(!listA.body.configurations.some((entry) => entry.id === 'only-b'), 'B 的配置不许出现在 A 的列表里')
})

// BDD 场景五:实例停止后历史仍在,不因切工作区被清
test('场景5: A 的实例停止后历史仍在,切到 B 不丢失', async (t) => {
  const env = await boot(t)
  const { port } = env

  await postJson(env.call, `${API}/configs`, {
    configuration: { id: 'svc-a', run: { command: 'node', args: ['a.js'] }, isService: true },
  })
  const started = await postJson(env.call, `${API}/runs`, { configId: 'svc-a' })
  const runId = started.body.run.id
  await waitFor(async () => (await env.call(`${API}/runs/${encodeURIComponent(runId)}`)).body.run.state === 'running')
  env.rememberCwd(runId, env.subprocess.spawned.at(-1).cwd)

  await postJson(env.call, `${API}/runs/${encodeURIComponent(runId)}/stop`, {})
  await waitFor(async () => (await env.call(`${API}/runs/${encodeURIComponent(runId)}`)).body.run.state === 'stopped')

  // 历史记录在存储里(注册表是全局的,不随工作区切换而清空)
  await env.open(env.workspaceB, 'session-b')
  const history = await env.call(`${API}/runs`)
  assert.equal(history.status, 200)
  const kept = history.body.runs.find((run) => run.id === runId)
  assert.ok(kept !== undefined, '已停止实例的历史不许因切工作区消失')
  assert.equal(kept.state, 'stopped')
  // 历史记录仍是它当时在 A 启动的那条:身份与配置归属不变
  assert.equal(kept.configId, 'svc-a')
  assert.equal(env.runSpwanCwd.get(runId), env.workspaceA)
  // 但配置列表已经换成 B 的(空)
  const configsB = await env.call(`${API}/configs`)
  assert.deepEqual(configsB.body.configurations, [])
})

// 启动语义:配置里的 ${workspace} 与相对 cwd 都按当前会话展开
test('启动配置时 cwd 与命令解析都基于当前工作区', async (t) => {
  const env = await boot(t)
  const { port } = env

  // 两个工作区各有一条同名同形的配置:同一个 id,靠 ${workspace} 落到各自的目录
  const entry = { id: 'shared', run: { command: 'node', args: ['${workspace}/start.js'] }, cwd: '${workspace}' }
  await env.open(env.workspaceA, 'session-a')
  await postJson(env.call, `${API}/configs`, { configuration: entry })
  await env.open(env.workspaceB, 'session-b')
  await postJson(env.call, `${API}/configs`, { configuration: entry })

  // 在 B 启动:B 的 cwd 与 B 的绝对命令
  const startedB = await postJson(env.call, `${API}/runs`, { configId: 'shared' })
  assert.equal(startedB.status, 201, JSON.stringify(startedB.body.error))
  const spawnB = env.subprocess.spawned.at(-1)
  assert.equal(spawnB.cwd, env.workspaceB)
  assert.ok(spawnB.argv.join(' ').includes(env.workspaceB), `命令未按 B 展开: ${spawnB.argv.join(' ')}`)

  // 切回 A:A 的配置列表回来,且 ${workspace} 在 A 下展开成 A 的路径(解析链跟着会话走)
  await env.open(env.workspaceA, 'session-a')
  const listA = await env.call(`${API}/configs`)
  assert.equal(listA.body.workspace, env.workspaceA)
  const sharedA = listA.body.configurations.find((entry) => entry.id === 'shared')
  assert.ok(sharedA !== undefined, 'A 的配置必须在切回后可见')
  assert.equal(sharedA.cwd.replace('${workspace}', env.workspaceA), env.workspaceA)
  // A 的配置没有出现在 B 的文件里(两份配置文件各自独立)
  const readB = await loadConfigs(env.workspaceB, { platform: PLATFORM })
  assert.equal(readB.ok, true)
  assert.equal(readB.value.configurations.length, 1)
})

// 缓存不得复活:同一进程内连续切换,配置读写位置每次都跟手
test('守卫: 配置读写位置不得被启动时的快照固定', async (t) => {
  const env = await boot(t)
  const { port } = env

  for (const [workspace, sessionId, id] of [
    [env.workspaceA, 'session-a', 'in-a'],
    [env.workspaceB, 'session-b', 'in-b'],
    [env.workspaceA, 'session-a', 'back-a'],
  ]) {
    await env.open(workspace, sessionId)
    const created = await postJson(env.call, `${API}/configs`, { configuration: { id, run: { command: 'node', args: ['x.js'] } } })
    assert.equal(created.status, 201, `在 ${workspace} 建配置失败`)
    // 落盘位置必须正是当前工作区的配置文件
    assert.equal(created.body.path, configPath(workspace))
  }

  const onA = await loadConfigs(env.workspaceA, { platform: PLATFORM })
  const onB = await loadConfigs(env.workspaceB, { platform: PLATFORM })
  assert.deepEqual(onA.value.configurations.map((entry) => entry.id), ['in-a', 'back-a'])
  assert.deepEqual(onB.value.configurations.map((entry) => entry.id), ['in-b'])
})
// 排队中的实例算"已提交":spec/cwd 在入队那一刻冻结,切换工作区不改它已提交的内容。
// 这条钉住"已提交的实例原地不动"与"新请求跟随会话"的分界,不让两者互相污染
test('守卫: 排队中的实例保持入队时的 cwd,不随切换而变', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rd-queue-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceA = join(root, 'proj-a')
  const workspaceB = join(root, 'proj-b')
  for (const dir of [workspaceA, workspaceB]) await mkdir(dir, { recursive: true })

  const subprocess = fakeSubprocess()
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess } })
  // 全局只放一个名额:第二条必然排队,便于观察"已提交"与"之后切换"的差异
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform: PLATFORM, maxConcurrent: 1 })
  const runtimes = createRuntimePool({ file: join(root, 'runtimes.json'), env: {}, platform: PLATFORM, logger: quiet })
  const state = { sessionId: 'session-a' }
  const workspaceOfSession = { 'session-a': workspaceA, 'session-b': workspaceB }
  const router = createRouter({
    ctx,
    registry,
    runtimes,
    dataDir: join(root, 'data'),
    platform: PLATFORM,
    environmentOf: async ({ sessionId = null } = {}) => ({
      ok: true,
      cwd: workspaceOfSession[sessionId] ?? process.cwd(),
      workspaceSource: 'session',
      workspaceReason: '测试',
      shell: 'cmd.exe',
      sessionId,
      platform: PLATFORM,
    }),
    configs: { capabilities: () => ({ spawnTerminal: true }), defaultShell: () => 'cmd.exe' },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  const envCall = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': state.sessionId, ...(init.headers ?? {}) },
    })
    return { status: response.status, body: await response.json() }
  }
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })

  await postJson(envCall, `${API}/configs`, { configuration: { id: 'one', run: { command: 'node', args: ['1.js'] }, cwd: '${workspace}' } })
  await postJson(envCall, `${API}/configs`, { configuration: { id: 'two', run: { command: 'node', args: ['2.js'] }, cwd: '${workspace}' } })

  const first = await postJson(envCall, `${API}/runs`, { configId: 'one' })
  assert.equal(first.status, 201)
  await waitFor(async () => (await envCall(`${API}/runs/${encodeURIComponent(first.body.run.id)}`)).body.run.state === 'running')

  // 第二条在 A 入队
  const second = await postJson(envCall, `${API}/runs`, { configId: 'two' })
  assert.equal(second.status, 201)
  assert.equal(second.body.run.state, 'queued')
  // 切到 B:排队中的实例仍是"在 A 提交的那一条",不因切换被改写或取消
  state.sessionId = 'session-b'
  const stillQueued = await envCall(`${API}/runs/${encodeURIComponent(second.body.run.id)}`)
  assert.equal(stillQueued.body.run.state, 'queued', '切换工作区不许取消已提交的排队实例')
  assert.equal(stillQueued.body.run.configId, 'two')

  // 放掉名额让它出队:它按入队时冻结的 cwd(A)启动,不是 B
  await postJson(envCall, `${API}/runs/${encodeURIComponent(first.body.run.id)}/stop`, {})
  await waitFor(async () => (await envCall(`${API}/runs/${encodeURIComponent(second.body.run.id)}`)).body.run.state === 'running')
  const spawnOfTwo = subprocess.spawned.at(-1)
  assert.equal(spawnOfTwo.cwd, workspaceA, '排队实例必须按入队时的 cwd 启动,不跟随之后的工作区切换')
})
