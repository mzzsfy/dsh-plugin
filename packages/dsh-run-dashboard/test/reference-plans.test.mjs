import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { createService } from '../src/lib/service.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-refs-'))
  const workspace = join(dataDir, 'ws')
  const configs = []
  for (const id of ['app', 'middle', 'dep']) {
    const dir = join(workspace, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), '{}')
    await writeFile(join(dir, 'index.js'), `require('node:fs').appendFileSync('../order.txt', process.env.OWNER + ':' + process.argv[2] + '\\n');process.exitCode=Number(process.argv[3]||0)`)
    configs.push({ configId: id, label: id, command: 'node', args: ['index.js', 'run'], options: { cwd: id, env: { OWNER: id } } })
  }
  const [main, middle, dep] = configs
  middle.hooks = [{ kind: 'reference', configId: 'dep' }]
  main.hooks = [{ kind: 'reference', configId: 'middle' }]
  const targets = [{ targetId: 'local-engine', type: 'docker-local', name: 'example', image: 'node:24-alpine' }]
  const launch = t.mock.fn(spec => {
    if (spec.argv[0] === 'docker') throw Error('不要启动真实引擎')
    return fakeSpawnProcess(spec)
  })
  const service = createService({ dataDir, spawnProcess: launch, containerLogHostDir: join(dataDir, 'container-logs'),
    loadWorkspace: async () => ({ ok: true, configs }), settingsStore: { read: async () => ({ ok: true, settings: { targets } }) } })
  t.after(async () => { await service.shutdown(); await rm(dataDir, { force: true, recursive: true, maxRetries: 5 }) })
  await service.init()
  const edit = (configId, action, extra) => service.projectMapping({ workspace, configId, targetId: null, action, ...extra })
  const init = async (id, policy, code = 0) => {
    const input = { init: { policy, command: `node index.js init ${code}`, watch: [] } }
    const preview = await edit(id, 'preview', input)
    assert.ok(preview.ok, JSON.stringify(preview))
    const result = await edit(id, 'confirm', { ...input, revision: preview.plan.revision })
    assert.ok(result.ok, JSON.stringify(result))
  }
  const run = async () => {
    const terminal = Promise.withResolvers()
    service.events.once('terminal', terminal.resolve)
    const accepted = await service.start({ workspace, configId: 'app' })
    assert.ok(accepted.ok, JSON.stringify(accepted))
    const row = service.recordOf(accepted.runId)
    if (row.state === 'running') await terminal.promise
    return service.recordOf(accepted.runId)
  }
  const order = async () => (await readFile(join(workspace, 'order.txt'), 'utf8')).trimEnd().split('\n')
  return { service, workspace, run, order, init, edit, dep, main, launch }
}

test('完整引用：按配置自己的 cwd 和环境先初始化，依赖退出后才运行上层，消费正确手动请求', { timeout: 20000 }, async t => {
  const { run, order, init, edit } = await setup(t)
  await init('app', 'always')
  await init('middle', 'manual')
  assert.ok((await edit('middle', 'reinit')).ok)
  await init('dep', 'always')
  const row = await run()
  assert.equal(row.state, 'exited', row.failureDetail)
  assert.deepEqual(await order(), ['app:init', 'middle:init', 'dep:init', 'dep:run', 'middle:run', 'app:run'])
  assert.equal((await edit('middle', 'read')).plan.force, false)
})

test('重复引用只消费一次手动请求，普通命令及每次初始化仍按引用数执行', { timeout: 20000 }, async t => {
  const { run, order, init, edit, main } = await setup(t)
  main.hooks.push({ kind: 'reference', configId: 'middle' })
  await init('middle', 'manual')
  assert.equal((await edit('middle', 'reinit')).ok, true)
  await init('dep', 'always')
  const row = await run()
  assert.equal(row.state, 'exited', row.failureDetail)
  assert.deepEqual(await order(), ['middle:init', 'dep:init', 'dep:run', 'middle:run', 'dep:init', 'dep:run', 'middle:run', 'app:run'])
  assert.equal((await edit('middle', 'read')).plan.force, false)
})

test('完整引用：间接依赖的初始化失败，整个引用链停止', { timeout: 20000 }, async t => {
  const { run, order, init, edit } = await setup(t)
  await init('dep', 'manual', 7)
  assert.equal((await edit('dep', 'reinit')).ok, true)
  assert.equal((await run()).state, 'failed-beforeRun')
  assert.deepEqual(await order(), ['dep:init'])
  assert.equal((await edit('dep', 'read')).plan.force, true)
})

test('两个排队的根引用相同手动请求，只在第一个根完成初始化', { timeout: 30000 }, async t => {
  const { service, workspace, main, order, init, edit } = await setup(t)
  main.hooks = [{ kind: 'reference', configId: 'dep' }]
  await init('dep', 'manual')
  assert.equal((await edit('dep', 'reinit')).ok, true)
  service.queue.enqueue('hold')
  service.queue.acquire()
  const first = await service.start({ workspace, configId: 'app' })
  assert.ok(first.ok)
  service.queue.release()
  const second = await service.start({ workspace, configId: 'middle' })
  assert.ok(second.ok)
  for (const { runId } of [first, second]) {
    const result = await service.runAction('wait', { runId, until: 'exit', timeoutMs: 10000 }, { workspace })
    assert.equal(result.state, 'exited', JSON.stringify(result))
  }
  const lines = await order()
  assert.deepEqual(lines.filter(line => line.startsWith('dep:')), ['dep:init', 'dep:run', 'dep:run'])
  assert.ok(lines.includes('app:run') && lines.includes('middle:run'))
})

test('引用的文件脚本不能传给 Windows 批处理时，离线预检与重启均拒绝且旧号不停止', { skip: process.platform !== 'win32' }, async t => {
  const { service, workspace, main, dep, launch } = await setup(t)
  const hooks = main.hooks
  main.hooks = []
  await writeFile(join(workspace, 'app/index.js'), 'setTimeout(() => {}, 30000)')
  const { runId } = await service.start({ configId: 'app', workspace })
  main.hooks = hooks
  dep.hooks = [{ kind: 'script', interpreter: 'npm.cmd', file: 'test.js', args: ['{"a":1}'] }]
  const check = await service.runAction('config.check', { configId: 'app' }, { workspace })
  assert.equal(check.reason, 'sdk-launcher/unsafe')
  assert.deepEqual(check.chain, ['app', 'middle', 'dep'])
  assert.equal((await service.restart(runId)).reason, check.reason)
  assert.equal(service.recordOf(runId).state, 'running')
  assert.equal(launch.mock.callCount(), 1)
  await service.stop({ runId })
})

test('重启前核对容器和引用的环境，拒绝时旧号和运行中服务保持不变', { timeout: 20000 }, async t => {
  const { service, workspace, main, dep, launch } = await setup(t)
  const hooks = main.hooks
  main.hooks = []
  await writeFile(join(workspace, 'app/index.js'), 'setTimeout(() => {}, 30000)')
  const { runId } = await service.start({ configId: 'app', workspace })
  for (const owner of [dep, main]) {
    main.hooks = owner === dep ? hooks : []
    owner.targetId = 'local-engine'
    owner.options.env['APP-MODE'] = 'dev'
    const result = await service.restart(runId)
    assert.equal(result.reason, 'invalid-environment', JSON.stringify(result))
    assert.equal(service.recordOf(runId).state, 'running')
    assert.equal(launch.mock.callCount(), 1)
  }
  await service.stop({ runId })
})
