// config-crud.test.mjs:单条配置的增删改复制 REST 面 + 启动前任务的执行接线。
// 覆盖四类事实:
//   1. /configs/<id> 的三种方法各自的落盘结果与错误码(404 不存在 / 409 撞 id / 400 校验);
//   2. 写失败时磁盘原样不动(整份文档校验先于写);
//   3. 扫描建议批量落盘与单条 CRUD 共用同一份配置文件,互不覆盖;
//   4. /runs 把配置里的 beforeRun 变成真实的前置命令,失败阻断在 build_failed。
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
import { loadConfigs } from '../src/lib/config.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'

// 假 PTY:done 立刻结算,输出一行回显。退出码策略看整条 argv 文本:
// Windows 下结构化命令与整行命令都经 .bat 载体,命令正文不进 argv,所以用例统一走
// 一个"按第几次 spawn 决定退出码"的策略,不依赖命令文本(与平台无关)
function fakeSubprocess(exitFor = () => 0) {
  const spawned = []
  let seq = 0
  return {
    spawned,
    async spawnTerminal(spec) {
      const text = [spec.cwd, ...spec.argv].join(' ')
      const index = seq++
      spawned.push({ text, cwd: spec.cwd, env: spec.env, index })
      const listeners = []
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const handle = {
        done,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        async signalForeground() { return 0 },
        async inspectForeground() { return undefined },
        async terminate() {},
      }
      setImmediate(() => {
        for (const listener of listeners) listener(Buffer.from(`spawn#${index} ${text}

`, 'utf8'))
        resolveDone({ exitCode: exitFor({ index, text }), signal: null })
      })
      return handle
    },
  }
}

async function boot(t, { configs, exitFor, connection, platform = 'win32' } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-crud-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  if (configs !== undefined) {
    const dir = join(workspace, '.dsh', 'run')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'configs.json'), configs, 'utf8')
  }
  const subprocess = fakeSubprocess(exitFor)
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess }, connection })
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform })
  const runtimes = createRuntimePool({ file: join(workspace, 'runtimes.json'), env: {}, platform, logger: quiet })
  const router = createRouter({
    ctx,
    registry,
    runtimes,
    dataDir: join(workspace, 'data'),
    platform,
    // 工作区在请求期由解析器给出;这里固定成临时工作区(等价于当前会话就打开着它)
    environmentOf: async () => ({
      ok: true,
      cwd: workspace,
      workspaceSource: 'session',
      workspaceReason: '测试固定工作区',
      shell: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      sessionId: null,
      platform,
    }),
    configs: {
      load: async () => loadConfigs(workspace, { platform }),
      save: async (document) => (await import('../src/lib/config.mjs')).saveConfigs(workspace, document, { platform }),
    },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })
  const configFile = join(workspace, '.dsh', 'run', 'configs.json')
  return { port, workspace, configFile, subprocess, registry }
}

const send = (port, method, path, body) => json(port, path, method === 'DELETE' && body === undefined
  ? { method, headers: { 'content-type': 'application/json' } }
  : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

const readDisk = async (configFile) => JSON.parse(await readFile(configFile, 'utf8'))

const twoConfigs = JSON.stringify({
  version: '1',
  configurations: [
    { id: 'web', name: 'Web', run: { shellCommand: 'npm run dev' } },
    { id: 'api', name: 'API', run: { command: 'node', args: ['api.js'] } },
  ],
})

test('POST /configs/<id> 复制:新 id 与名字后缀,内容逐字保留,重复复制继续顺延', async (t) => {
  const { port, configFile } = await boot(t, { configs: twoConfigs })
  const first = await send(port, 'POST', `${API}/configs/web`)
  assert.equal(first.status, 201, JSON.stringify(first.body))
  assert.equal(first.body.configuration.id, 'web-copy')
  assert.equal(first.body.configuration.run.shellCommand, 'npm run dev', '命令逐字复制')
  assert.equal(first.body.configuration.name, 'Web (副本)')
  const second = await send(port, 'POST', `${API}/configs/web`)
  assert.equal(second.body.configuration.id, 'web-copy2')
  const document = await readDisk(configFile)
  assert.deepEqual(document.configurations.map((entry) => entry.id), ['web', 'api', 'web-copy', 'web-copy2'])
  const missing = await send(port, 'POST', `${API}/configs/nope`)
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'config/not-found')
})

test('POST /configs:单条新建,撞 id 回 409,非法配置回 400 且磁盘不动', async (t) => {
  const { port, configFile } = await boot(t, { configs: twoConfigs })
  const before = await readFile(configFile, 'utf8')
  const created = await send(port, 'POST', `${API}/configs`, {
    configuration: {
      id: 'worker',
      name: 'Worker',
      type: 'node',
      group: 'batch',
      run: { command: 'node', args: ['w.js'] },
      env: { A: '1' },
      beforeRun: [{ command: 'node', args: ['gen.js'], continueOnError: true }],
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal(created.body.configuration.id, 'worker')
  assert.equal(created.body.configuration.beforeRun[0].continueOnError, true)
  assert.equal(created.body.configuration.beforeRun[0].timeoutMs, 120000, '服务端回填默认超时')
  assert.equal(created.body.path, configFile)
  const document = await readDisk(configFile)
  assert.deepEqual(document.configurations.map((entry) => entry.id), ['web', 'api', 'worker'])

  const duplicated = await send(port, 'POST', `${API}/configs`, { configuration: { id: 'web', run: { command: 'node' } } })
  assert.equal(duplicated.status, 409)
  assert.equal(duplicated.body.error.code, 'config/duplicate')

  const snapshot = await readFile(configFile, 'utf8')
  const invalid = await send(port, 'POST', `${API}/configs`, { configuration: { id: 'bad id', run: { command: 'node' } } })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'config/id')
  assert.equal(await readFile(configFile, 'utf8'), snapshot, '校验失败时磁盘必须原样')
  assert.notEqual(await readFile(configFile, 'utf8'), before, '上一次成功写入已经生效')
})

test('PATCH /configs/<id>:改名、换 id、换分组都落盘;换到已存在的 id 回 409', async (t) => {
  const { port, configFile } = await boot(t, { configs: twoConfigs })
  const renamed = await send(port, 'PATCH', `${API}/configs/web`, {
    configuration: { id: 'web', name: '我改过的名字', group: 'front', run: { shellCommand: 'npm run dev' } },
  })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
  assert.equal(renamed.body.configuration.name, '我改过的名字')
  assert.equal(renamed.body.configuration.group, 'front')
  assert.equal(renamed.body.previousId, 'web')

  const moved = await send(port, 'PATCH', `${API}/configs/web`, {
    configuration: { id: 'frontend', name: '我改过的名字', group: 'front', run: { shellCommand: 'npm run dev' } },
  })
  assert.equal(moved.status, 200)
  assert.equal(moved.body.configuration.id, 'frontend')
  const document = await readDisk(configFile)
  assert.deepEqual(document.configurations.map((entry) => entry.id), ['frontend', 'api'])

  const collision = await send(port, 'PATCH', `${API}/configs/api`, { configuration: { id: 'frontend', run: { command: 'node' } } })
  assert.equal(collision.status, 409)
  const missing = await send(port, 'PATCH', `${API}/configs/ghost`, { configuration: { id: 'ghost', run: { command: 'node' } } })
  assert.equal(missing.status, 404)
})

test('DELETE /configs/<id>:删掉一条,其余原样;再删回 404;GET 与 PUT 回 405', async (t) => {
  const { port, configFile } = await boot(t, { configs: twoConfigs })
  const removed = await send(port, 'DELETE', `${API}/configs/api`)
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.equal(removed.body.id, 'api')
  const document = await readDisk(configFile)
  assert.deepEqual(document.configurations.map((entry) => entry.id), ['web'])
  assert.equal(document.configurations[0].run.shellCommand, 'npm run dev')
  const again = await send(port, 'DELETE', `${API}/configs/api`)
  assert.equal(again.status, 404)
  const wrong = await json(port, `${API}/configs/web`)
  assert.equal(wrong.status, 405)
})

test('写方法都过闸门:跨源与宿主拒绝各自被拒,配置磁盘不动', async (t) => {
  const { port, configFile } = await boot(t, { configs: twoConfigs })
  const before = await readFile(configFile, 'utf8')
  const crossOrigin = await json(port, `${API}/configs/web`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
  })
  assert.equal(crossOrigin.status, 403)
  assert.equal(await readFile(configFile, 'utf8'), before)

  // 宿主闸门拒绝:请求根本不进业务面
  const denied = await boot(t, { configs: twoConfigs, connection: { requestRejection: () => 401 } })
  const rejected = await json(denied.port, `${API}/configs`, { method: 'GET' })
  assert.equal(rejected.status, 401)
  const rejectedWrite = await send(denied.port, 'POST', `${API}/configs/${'web'}`, {})
  assert.equal(rejectedWrite.status, 401)
})

test('扫描批量落盘与单条 CRUD 共用一份文件:扫描新增不覆盖手工配置', async (t) => {
  const { port, workspace, configFile } = await boot(t)
  await mkdir(join(workspace, 'app'), { recursive: true })
  await writeFile(join(workspace, 'app', 'package.json'), JSON.stringify({ name: 'app', scripts: { dev: 'vite' } }), 'utf8')
  const created = await send(port, 'POST', `${API}/configs`, { configuration: { id: 'manual', name: '手工', run: { command: 'node' } } })
  assert.equal(created.status, 201)
  const scanned = await send(port, 'POST', `${API}/scan`, {})
  assert.equal(scanned.status, 200, JSON.stringify(scanned.body))
  assert.equal(scanned.body.suggestions.length, 1)
  const saved = await send(port, 'POST', `${API}/configs`, { suggestions: scanned.body.suggestions })
  assert.equal(saved.status, 201)
  assert.deepEqual(saved.body.added, ['npm:app:dev'])
  const document = await readDisk(configFile)
  assert.deepEqual(document.configurations.map((entry) => entry.id), ['manual', 'npm:app:dev'])
})

test('POST /runs:配置里的 beforeRun 先于服务执行,失败则落 build_failed 且服务没起', async (t) => {
  const configs = JSON.stringify({
    version: '1',
    configurations: [{
      id: 'svc',
      name: 'Svc',
      run: { shellCommand: 'node server.js' },
      beforeRun: [{ shellCommand: 'node gen.js', name: '生成' }],
    }],
  })
  // 第 0 次 spawn 是前置任务(失败),第 1 次若发生就是服务
  const { port, subprocess, registry } = await boot(t, { configs, exitFor: ({ index }) => (index === 0 ? 3 : 0) })
  const started = await send(port, 'POST', `${API}/runs`, { configId: 'svc' })
  assert.equal(started.status, 400, JSON.stringify(started.body))
  // 响应里的错误就指向那一段;实例状态从注册表读(响应只有 error,run 快照走 GET /runs)
  assert.equal(started.body.error.segment, 'beforeRun')
  assert.equal(started.body.error.name, '生成')
  const run = registry.list()[0]
  assert.equal(run.state, 'build_failed')
  assert.equal(run.reason, 'beforeRun', '失败原因指明是启动前任务那一段')
  assert.equal(run.build.error.segment, 'beforeRun')
  assert.equal(subprocess.spawned.length, 1, '只跑了一次前置任务')
  assert.equal(subprocess.spawned.some((item) => item.text.includes('server.js')), false, '服务进程没起')
})

test('POST /runs:continueOnError 的任务失败不阻断,服务照常启动', async (t) => {
  const configs = JSON.stringify({
    version: '1',
    configurations: [{
      id: 'svc',
      run: { shellCommand: 'node server.js' },
      beforeRun: [{ shellCommand: 'node gen.js', name: '可失败', continueOnError: true }],
    }],
  })
  const { port, subprocess } = await boot(t, { configs, exitFor: ({ index }) => (index === 0 ? 1 : 0) })
  const started = await send(port, 'POST', `${API}/runs`, { configId: 'svc' })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  await new Promise((done) => setTimeout(done, 60))
  assert.equal(subprocess.spawned.length, 2, '前置任务 + 服务各一次')
  const listed = await json(port, `${API}/runs`)
  const run = listed.body.runs.find((item) => item.id === started.body.run.id)
  assert.equal(run.build.before[0].state, 'failed')
  assert.equal(run.build.before[0].continueOnError, true)
})

test('POST /runs:前置任务 cwd 不存在时在入口拒绝,不进注册表', async (t) => {
  const configs = JSON.stringify({
    version: '1',
    configurations: [{
      id: 'svc',
      run: { shellCommand: 'node server.js' },
      beforeRun: [{ shellCommand: 'node gen.js', cwd: 'no-such-dir' }],
    }],
  })
  const { port, subprocess, registry } = await boot(t, { configs })
  const started = await send(port, 'POST', `${API}/runs`, { configId: 'svc' })
  assert.equal(started.status, 400)
  assert.equal(started.body.error.code, 'config/before-run-cwd')
  assert.match(started.body.error.message, /第 1 条启动前任务/)
  assert.equal(subprocess.spawned.length, 0)
  assert.equal(registry.list().length, 0)
})

test('配置里带 group / type / instanceLimit:落盘后可读回,树分组的数据源是这两个字段', async (t) => {
  const { port, configFile } = await boot(t)
  const created = await send(port, 'POST', `${API}/configs`, {
    configuration: { id: 'a', group: 'front', type: 'node', instanceLimit: 3, run: { command: 'node' } },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal(created.body.configuration.group, 'front')
  assert.equal(created.body.configuration.instanceLimit, 3)
  const bad = await send(port, 'POST', `${API}/configs`, { configuration: { id: 'b', group: 'has space', run: { command: 'node' } } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'config/type')
  const badLimit = await send(port, 'POST', `${API}/configs`, { configuration: { id: 'c', instanceLimit: 0, run: { command: 'node' } } })
  assert.equal(badLimit.status, 400)
  assert.equal(existsSync(configFile), true)
  assert.deepEqual((await readDisk(configFile)).configurations.map((entry) => entry.id), ['a'])
})