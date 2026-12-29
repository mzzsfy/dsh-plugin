import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createProjectPlans } from '../src/lib/project-plan.mjs'
import { createService } from '../src/lib/service.mjs'
import { sdkProfileOf } from '../src/model/sdk-profile.js'

async function fixture(t) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'rd-go-order-')))
  const workspace = join(dataDir, 'ws')
  await mkdir(workspace)
  // 即使顺序校验失效，连接探测也会因缺少夹具密钥而在本地结束。
  const server = { asEnvironment: true, sshHost: 'example.invalid', auth: 'key', username: 'test', port: 22, identityFile: join(dataDir, 'absent') }
  const target = { targetId: 'linux', type: 'ssh', name: 'test', sshHost: server.sshHost, server }
  const app = { configId: 'app', command: 'serve', hooks: [{ kind: 'reference', configId: 'api' }] }
  const api = { configId: 'api', command: 'server', targetId: target.targetId, sdkProfileId: 'go',
    sdkValues: { source: '.', output: 'server' }, hooks: [{ kind: 'build' }, { kind: 'reference', configId: 'dep' }] }
  const configs = [app, api, { configId: 'dep', command: 'prepare' }]
  const exit = Promise.withResolvers()
  const terminate = t.mock.fn(() => exit.resolve({ exitCode: 0 }))
  const launch = t.mock.fn(() => ({ done: exit.promise, terminate, waitForExit: () => exit.promise.then(() => true) }))
  const service = createService({ dataDir, spawnProcess: launch, loadWorkspace: async () => ({ ok: true, configs }),
    settingsStore: { read: async () => ({ ok: true, settings: { targets: [target] } }) } })
  t.after(async () => { await service.shutdown(); await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }) })
  await service.init()
  const edit = (action, revision) => service.projectMapping({ workspace, targetId: api.targetId, configId: 'api', action, revision })
  const confirm = async () => {
    const result = await edit('preview')
    assert.equal(result.plan?.strategy, 'local', result.detail)
    assert.equal((await edit('confirm', result.plan.revision)).ok, true)
  }
  return { dataDir, workspace, target, app, api, launch, terminate, service, edit, confirm }
}

test('Go 本机构建预览：允许省略构建，但模板构建不能排在引用之后', async t => {
  const { api, edit } = await fixture(t)
  const [build, reference] = api.hooks
  api.hooks = [reference]
  assert.equal((await edit('preview')).plan?.strategy, 'local')
  api.hooks = [reference, build]
  const result = await edit('preview')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'project-unavailable')
  assert.match(result.detail, /首个/)
})

test('Go 本机构建仍拒绝自定义构建和脚本在前的模板构建', async t => {
  const { api, edit } = await fixture(t)
  const [build] = api.hooks
  for (const hooks of [[{ kind: 'build', command: 'custom' }], [{ kind: 'script', command: 'prepare' }, build]]) {
    api.hooks = hooks
    assert.equal((await edit('preview')).reason, 'project-unavailable')
  }
})

test('本机共享工作区不受跨机交付的 Go 构建顺序限制', async t => {
  const { api, edit } = await fixture(t)
  api.targetId = null
  api.hooks.reverse()
  assert.equal((await edit('preview')).plan?.strategy, 'shared')
})

test('Go 本机构建预检：先构建再引用可用，确认后交换顺序时定位到引用链中的配置', async t => {
  const { api, confirm, service, workspace, launch } = await fixture(t)
  const check = () => service.runAction('config.check', { configId: 'app' }, { workspace })
  await confirm()
  const valid = await check()
  assert.deepEqual(valid.checks.map(row => [row.configId, row.strategy]), [['app', null], ['api', 'local'], ['dep', null]])
  api.hooks.reverse()
  const result = await check()
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'project-unavailable')
  assert.deepEqual(result.chain, ['app', 'api'])
  assert.equal(launch.mock.callCount(), 0)
})

test('重启前拒绝引用先于 Go 本机构建，不停止旧实例或尝试新启动', async t => {
  const { api, app, service, workspace, confirm, launch, terminate } = await fixture(t)
  const hooks = app.hooks
  app.hooks = []
  const { runId } = await service.start({ workspace, configId: 'app' })
  assert.equal(service.recordOf(runId).state, 'running')
  app.hooks = hooks
  await confirm()
  api.hooks.reverse()
  const result = await service.restart(runId)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'project-unavailable', result.detail)
  assert.deepEqual(result.chain, ['app', 'api'])
  assert.equal(service.recordOf(runId).state, 'running')
  assert.equal(terminate.mock.callCount(), 0)
  assert.equal(launch.mock.callCount(), 1)
})

test('Go 本机构建准备后只调换引用与模板步骤，交付复核也应拒绝', async t => {
  const { dataDir, workspace, api, target } = await fixture(t)
  const plans = createProjectPlans(dataDir)
  const context = { config: api, target, profile: sdkProfileOf({}, 'go'), plan: { steps: [{ kind: 'build', sdkCommand: true, target }] } }
  const { plan } = await plans.edit(workspace, context, { action: 'preview' })
  assert.equal((await plans.edit(workspace, context, { action: 'confirm', revision: plan.revision })).ok, true)
  const prepared = await plans.prepare(workspace, context)
  assert.equal(await plans.current(workspace, context, prepared), true)
  api.hooks.reverse()
  assert.equal(await plans.current(workspace, context, prepared), false)
})
