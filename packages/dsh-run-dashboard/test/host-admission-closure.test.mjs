import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { apply } from '../src/index.js'
import { createOnceRunner } from '../src/lib/once.mjs'
import { createService, subprocessUnavailable } from '../src/lib/service.mjs'
import { createWorkspaceResolver } from '../src/lib/workspace-resolver.mjs'
import { API_PREFIX, createRouter } from '../src/routes.mjs'
import { createActionTools } from '../src/tool.mjs'

const temporaryDir = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-admission-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function resolverOf(platform, records) {
  const registry = { list: async () => records }
  return createWorkspaceResolver({ platform, ctx: { get: () => registry }, allowFallback: false })
}

test('P1-07 未登记会话在 POSIX 只命中同一目录，区分大小写、反斜杠与尾部空格', async () => {
  const resolver = resolverOf('linux', [
    { id: 'upper', path: '/repo/App' },
    { id: 'lower', path: '/repo/app' },
    { id: 'space', path: '/repo/app ' },
    { id: 'root', path: '/' },
  ])
  const resolve = cwd => resolver.resolve({ sessionId: 'child', cwd })
  assert.equal((await resolve('/repo/app/')).workspaceId, 'lower')
  assert.equal((await resolve('/repo/app ')).workspace, '/repo/app ')
  for (const cwd of ['/repo/APP', '/repo/app\\', '/repo/app/child', '']) {
    assert.equal((await resolve(cwd)).detail, 'no-workspace', cwd)
  }
})

test('P1-07 Windows 目录兜底忽略大小写和分隔符差异，登记身份优先于 cwd', async () => {
  const resolver = resolverOf('win32', [
    { id: 'drive', path: 'C:\\Repo\\App' },
    { id: 'share', path: '\\\\server\\share\\Repo', sessionIds: ['known'] },
  ])
  const cwd = 'c:/repo/app/'
  assert.equal((await resolver.resolve({ cwd })).workspace, 'C:\\Repo\\App')
  assert.equal((await resolver.resolve({ cwd: '//SERVER/share/repo/' })).workspaceId, 'share')
  assert.equal((await resolver.resolve({ cwd, sessionId: 'known' })).workspaceId, 'share')
  assert.equal((await resolver.resolve({ cwd: `${cwd}sub` })).detail, 'no-workspace')
})

test('P1-07 Windows 大小写折叠命中多个目录时优先原拼写，无法消歧则拒绝', async () => {
  const records = [{ id: 'upper', path: 'C:\\Repo\\App' }, { id: 'lower', path: 'C:\\Repo\\app' }]
  for (const order of [records, [...records].reverse()]) {
    const resolver = resolverOf('win32', order)
    assert.equal((await resolver.resolve({ cwd: 'C:\\Repo\\app' })).workspaceId, 'lower')
    assert.equal((await resolver.resolve({ cwd: 'C:/Repo/App/' })).workspaceId, 'upper')
    assert.equal((await resolver.resolve({ cwd: 'C:\\Repo\\APP' })).detail, 'no-workspace')
  }
})

test('P1-07 Windows 多条同拼写登记无法区分身份时不退回装配目录', async () => {
  const records = [{ id: 'one', path: 'C:\\Repo' }, { id: 'two', path: 'C:/Repo/' }]
  const resolver = createWorkspaceResolver({
    platform: 'win32', ctx: { get: () => ({ list: () => records }) }, fallbackDir: 'C:\\fallback',
  })
  for (const cwd of ['C:/Repo', 'C:/REPO']) {
    assert.equal((await resolver.resolve({ cwd })).detail, 'no-workspace')
  }
})

async function request(handle, path, method = 'GET', body, onBodyEnd) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url: `${API_PREFIX}${path}`, headers: { 'content-type': 'application/json', 'x-dsh-session-id': 'session' },
  })
  let status, payload
  const res = Object.assign(new EventEmitter(), { writeHead(code) { status = code }, end(text) { payload = JSON.parse(text) } })
  if (onBodyEnd) req.once('end', () => onBodyEnd(res))
  await handle(req, res)
  assert.equal(status, 200, JSON.stringify(payload))
  return payload
}

test('P2-04 普通及编辑器删除均保留已删除结果和清理失败明细', async () => {
  const base = { ledger: { configs: [] }, tasks: [] }
  const result = { ok: true, configId: 'demo', revision: 2, cleanupFailures: [{ runId: 'r1', code: 'internal', reason: 'log-delete-failed' }] }
  const router = createRouter({
    resolver: { resolve: async () => ({ ok: true, workspace: 'ws' }) },
    getService: async () => ({ deleteConfig: async () => result, deleteConfigEditor: async () => ({ ...result, base }) }),
  })
  const path = '/configs?configId=demo'
  assert.deepEqual(await request(router.handle, path, 'DELETE'), result)
  assert.deepEqual(await request(router.handle, `${path}&editor=true`, 'DELETE', { base }), { ...result, base })
})

async function withHost(t, check) {
  const dir = await temporaryDir(t)
  const workspace = join(dir, 'ws')
  await mkdir(workspace)
  const tools = new Map()
  let handler, reads = 0
  const services = {
    webServer: { register(spec) { handler = spec.handler; return () => { handler = null } } },
    workspaceRegistry: { list() { reads++; return [{ id: 'ws', path: workspace, sessionIds: ['session'] }] } },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  }
  const ctx = { get: key => services[key], inject: (_, callback) => callback(services) }
  const exec = { agent: { session: { header: { id: 'session' } } } }
  const home = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  let dispose
  try {
    dispose = await apply(ctx, { dataDir: join(dir, 'data') })
    await check({
      dir, services, reads: () => reads, http: (...args) => request(handler, ...args),
      run: args => tools.get('runner_run').execute(args, exec),
      config: args => tools.get('runner_config').execute(args, exec),
    })
  } finally {
    if (home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = home
    await dispose?.()
  }
  assert.equal(tools.size, 0)
  assert.equal(handler, null)
}

function assertUnavailable(result) {
  assert.deepEqual([result.ok, result.code, result.reason, result.runId], [false, 'internal', 'subprocess-unavailable', undefined])
  assert.match(result.message, /subprocess\.spawn/)
}

test('P2-06 缺通道仍可查健康与帮助，其他工具和 HTTP 在工作区读取与隐式写入前拒绝', async t => {
  await withHost(t, async ({ dir, services, http, reads, run, config }) => {
    const health = await http('/health')
    assert.deepEqual([health.ok, health.phase, health.capabilities], [true, 'health', { spawnProcess: false, subprocess: false }])
    assert.equal((await run({ action: 'help' })).ok, true)
    assert.equal((await config({ action: 'help' })).ok, true)
    assertUnavailable(await run({ action: 'exec', data: { command: process.execPath } }))
    assertUnavailable(await config({ action: 'config.save', data: { label: 'demo', command: process.execPath } }))
    assertUnavailable(await http('/scan?probe=1'))
    services.subprocess = { spawn: true }
    assert.deepEqual((await http('/health')).capabilities, { spawnProcess: false, subprocess: true })
    assertUnavailable(await http('/runs/id/restart', 'POST', {}))
    assertUnavailable(await run({ action: 'restart', id: 'id' }))
    assert.equal(reads(), 0)
    assert.deepEqual(await readdir(dir, { recursive: true }), ['ws'])
  })
})

test('P2-06 服务已初始化后撤销通道，HTTP 与工具都不受理；恢复后无遗留记录', async t => {
  await withHost(t, async ({ services, http, run, config }) => {
    services.subprocess = { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }) }) }
    const saved = await config({ action: 'config.save', data: { label: 'demo', command: process.execPath } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const id = saved.config.configId
    delete services.subprocess
    const started = await run({ action: 'start', id })
    const posted = await http('/runs', 'POST', { configId: id })
    assertUnavailable(started)
    assertUnavailable(posted)
    services.subprocess = { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }) }) }
    assert.equal((await http('/health')).phase, 'execution')
    assert.deepEqual((await http('/runs')).runs, [])
    assert.equal((await run({ action: 'exec', data: { command: process.execPath } })).exitCode, 0)
  })
})

for (const [method, path] of [['GET', '/scan'], ['POST', '/runs']]) {
  test(`P2-06 ${path} 解析工作区途中通道被撤销，不初始化服务或读取迁移文件`, async () => {
    let available = true
    const calls = []
    const router = createRouter({
      capabilities: () => ({ spawnProcess: available }),
      resolver: { async resolve() { available = false; return { ok: true, workspace: 'ws' } } },
      store: { async read() { calls.push('read'); return { ok: true, configs: [], groups: [] } } },
      getService: async () => { calls.push('init'); return { list: () => [], start: async () => ({ ok: true }) } },
    })
    const result = await request(router.handle, path, method, { configId: 'demo' })
    assert.deepEqual(calls, [])
    assertUnavailable(result)
  })
}

for (const [method, path, body] of [
  ['POST', '/runs', { configId: 'demo' }],
  ['POST', '/runs/id/restart', {}],
  ['DELETE', '/runs/id', { confirm: true }],
  ['DELETE', '/configs?configId=demo&editor=true', { base: { ledger: { configs: [] }, tasks: [] } }],
]) {
  test(`P2-06 ${path} 读取请求体期间通道被撤销，不初始化服务或执行操作`, async () => {
    let available = true
    const calls = []
    const act = async () => { calls.push('act'); return { ok: true } }
    const router = createRouter({
      capabilities: () => ({ spawnProcess: available }),
      resolver: { resolve: async () => ({ ok: true, workspace: 'ws' }) },
      async getService() {
        calls.push('init')
        return { start: act, restart: act, clear: act, deleteConfigEditor: act }
      },
    })
    const result = await request(router.handle, path, method, body, () => { available = false })
    assert.deepEqual(calls, [])
    assertUnavailable(result)
  })
}

for (const path of ['/runs', '/runs/id/restart']) test(`${path} 请求体读取期间断线，传给运行服务的信号已取消`, async () => {
  const router = createRouter({
    capabilities: () => ({ spawnProcess: true }),
    resolver: { resolve: async () => ({ ok: true, workspace: 'ws' }) },
    getService: async () => ({
      start: async ({ signal }) => ({ aborted: signal.aborted }),
      restart: async (_, { signal }) => ({ aborted: signal.aborted }),
    }),
  })
  const result = await request(router.handle, path, 'POST', { configId: 'demo' }, res => res.emit('close'))
  assert.equal(result.aborted, true)
})

test('P2-06 初始化服务期间通道被撤销，不调用服务动作', async () => {
  let available = true
  const actions = []
  const router = createRouter({
    capabilities: () => ({ spawnProcess: available }),
    async getService() {
      available = false
      return { runAction: async action => { actions.push(action); return { ok: true } } }
    },
  })
  const result = await request(router.handle, '/settings', 'POST', {})
  assert.deepEqual(actions, [])
  assertUnavailable(result)
})

test('P2-06 启动读取有效配置期间失去通道，不创建记录、不排队、不广播', async t => {
  const workspace = await temporaryDir(t)
  const config = { configId: 'demo', label: 'demo', command: process.execPath, args: [] }
  let available = true
  let accepted = 0
  let spawned = 0
  const service = createService({
    dataDir: join(workspace, 'data'),
    canSpawn: () => available,
    spawnProcess() { spawned++; throw new Error('通道已撤销') },
    async loadWorkspace() {
      available = false
      return { ok: true, configs: [config], groups: [] }
    },
  })
  try {
    await service.init()
    const result = await service.runAction('start', { configId: config.configId }, { workspace, onAccepted() { accepted++ } })
    assert.equal(available, false)
    assertUnavailable(result)
    assert.deepEqual(service.list(), [])
    assert.deepEqual([accepted, spawned], [0, 0])
  } finally {
    await service.shutdown()
  }
})

test('P2-06 exec 在准备命令期间撤销通道，不拉起、不受理、不遗留临时任务', async t => {
  const workspace = await temporaryDir(t)
  let available = true
  const accepted = t.mock.fn()
  const spawn = t.mock.fn(() => { throw new Error(subprocessUnavailable().message) })
  const service = createService({ dataDir: join(workspace, 'data'), canSpawn: () => available, spawnProcess: spawn })
  try {
    await service.init()
    const pending = service.runAction('exec', { configuration: { command: 'fixture' } }, { workspace, onAccepted: accepted })
    available = false
    const result = await pending
    await nextTurn()
    assertUnavailable(result)
    assert.equal(spawn.mock.callCount(), 0)
    assert.equal(accepted.mock.callCount(), 0)
    assert.deepEqual(service.withAgentTasks(workspace, [], []), { configs: [], groups: [] })
  } finally {
    await service.shutdown()
  }
})

test('P2-06 exec 准备完毕再拒绝仍清理同一脚本，不发出启动通知', async t => {
  const workspace = await temporaryDir(t)
  let prepared
  const dropped = []
  const accepted = t.mock.fn()
  const runner = createOnceRunner({
    async materializeInvocation(id, invocation) { prepared = id; return invocation },
    checkSpawn: () => prepared ? subprocessUnavailable() : null,
    spawnProcess: () => ({ done: Promise.resolve({ exitCode: 0 }) }),
    async dropScriptFile(id) { dropped.push(id) },
  })
  const result = await runner.run({ workspace, configuration: { command: 'fixture' }, onStarted: accepted })
  await nextTurn()
  assertUnavailable(result)
  assert.ok(prepared)
  assert.deepEqual(dropped, [prepared])
  assert.equal(accepted.mock.callCount(), 0)
})

test('P2-06 exec 通道存在时宿主抛同文错误仍为普通启动失败', async t => {
  await withHost(t, async ({ services, run }) => {
    const detail = subprocessUnavailable().message
    services.subprocess = { spawn() { throw new Error(detail) } }
    const result = await run({ action: 'exec', data: { command: 'fixture' } })
    assert.deepEqual(result, { ok: false, code: 'internal', reason: 'spawn-failed', detail })
  })
})

test('log 帮助示例涵盖首次无游标、按字节跟随、向上翻页，续读携带当前代次且游标互斥', async () => {
  const [run] = createActionTools({ call: async (_, args) => args })
  const { actions: [log] } = await run.execute({ action: 'help', query: 'target=log' }, {})
  const examples = await Promise.all(log.examples.map(example => run.execute(example, {})))
  assert.ok(examples.some(item => !('afterByte' in item || 'beforeLine' in item || 'runSeq' in item)))
  for (const cursor of ['afterByte', 'beforeLine']) {
    assert.ok(examples.some(item => Number.isInteger(item[cursor]) && item.runSeq > 0), cursor)
  }
  const descriptions = [run.parameters.properties.query.description, log.description]
  for (const description of descriptions) {
    assert.match(description, /afterByte.*beforeLine.*互斥/)
    assert.match(description, /必须.*当前.*runSeq/)
  }
  const invalid = await run.execute({ action: 'log', id: 'r1', query: 'afterByte=0&beforeLine=2&runSeq=1' }, {})
  assert.equal(invalid.code, 'log/invalid-argument')
})

test('P1-04 新建与复制的帮助以返回的分组拼写指导精确筛选，更新省略 group 才保持原值', async () => {
  const [run, config] = createActionTools({ call: async (_, args) => args })
  const help = await config.execute({ action: 'help' }, {})
  const runNotes = (await run.execute({ action: 'help' }, {})).notes.join('')
  const row = action => help.actions.find(item => item.action === action)
  for (const text of [runNotes, config.description, row('config.save').description, row('config.duplicate').description]) {
    assert.match(text, /by-ai.*大小写.*复用/)
    assert.match(text, /精确筛选.*config\.group/)
  }
  for (const text of [runNotes, config.description, row('config.save').description, config.parameters.properties.data.description, help.notes.join('')]) {
    assert.match(text, /更新.*省略.*group.*保留/)
  }
  assert.match(row('config.save').parameters.data.fields.find(field => field.name === 'group').description, /更新.*省略.*保留/)
  const filtered = await config.execute({ action: 'scan', query: 'part=configs&group=By-AI' }, {})
  assert.equal(filtered.group, 'By-AI')
})

test('P2-04 删除帮助将配置删除与日志清理区分开，失败条目可按 runId 确认清理', async () => {
  const [run, config] = createActionTools({ call: async (_, args) => args })
  const { actions: [remove] } = await config.execute({ action: 'help', query: 'target=config.delete' }, {})
  for (const text of [config.description, remove.description]) {
    assert.match(text, /ok:true.*配置已删.*cleanupFailures.*复核/)
    assert.match(text, /runId.*runner_run.*run\.clear.*id=runId.*query=confirm=true/)
  }
  const { actions: [clear] } = await run.execute({ action: 'help', query: 'target=run.clear' }, {})
  const retry = await run.execute({ ...clear.examples[0], id: 'r1' }, {})
  assert.deepEqual(retry, { runId: 'r1', confirm: true })
})
