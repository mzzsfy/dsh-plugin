import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createActionTools } from '../src/tool.mjs'

async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-safe-'))
  const workspace = join(dataDir, 'workspace')
  await mkdir(workspace)
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const probe = t.mock.fn(() => { throw new Error('unexpected execution') })
  const service = createService({ dataDir, settingsStore, workspaceStore, spawnProcess: probe, inspectEnvironment: probe,
    loadWorkspace: ws => workspaceStore.read(ws), scanWorkspace: ws => workspaceStore.scan(ws) })
  t.after(async () => {
    try { await service.shutdown() } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await service.init()
  const [run, config] = createActionTools({ call: (name, args) => service.runAction(name, args, { workspace, workspaceScoped: true }) })
  const save = data => config.execute({ action: 'config.save', data }, {})
  return { save, run, config, probe, service, workspace, settingsStore, read: () => workspaceStore.read(workspace) }
}

test('只改显示属性或复制配置不会把已存环境值带入工具回复和渲染结果', async t => {
  const { save, config, read } = await setup(t)
  const options = { env: { API_KEY: 'dummy-stored-secret' }, cwd: '.' }
  const made = await save({ label: 'app', command: 'node', options })
  assert.ok(made.ok, JSON.stringify(made))
  const id = made.config.configId
  const updated = await save({ configId: id, hidden: true })
  const copy = await config.execute({ action: 'config.duplicate', id }, {})
  for (const result of [made, updated, copy]) {
    assert.equal(result.ok, true)
    assert.equal(JSON.stringify(result).includes('dummy-stored-secret'), false)
    assert.equal(JSON.stringify(config.output.render({ action: 'config.save' }, result)).includes('dummy-stored-secret'), false)
    assert.deepEqual(result.config.options.envKeys, ['API_KEY'])
  }
  assert.deepEqual((await read()).configs.map(item => item.options.env), [options.env, options.env])
})

test('工具拒绝误拼字段及错误层级，错误指出具体位置且不落盘', async t => {
  const { save, read } = await setup(t)
  const made = await save({ label: 'app', command: 'node' })
  for (const [extra, key] of [[{ env: { PORT: '5' } }, 'env'], [{ workDir: '.' }, 'workDir'],
    [{ options: { dir: '.' } }, 'options.dir'], [{ options: [] }, 'options']]) {
    const result = await save({ configId: made.config.configId, ...extra })
    assert.deepEqual([result.code, result.parameter], ['config/invalid', `data.${key}`])
  }
  assert.equal((await read()).revision, made.revision)
})

test('保存工具拒绝未知 SDK 变量、错误类型和不可执行的空字符，不能留下部分写入', async t => {
  const { save, read } = await setup(t)
  const made = await save({ label: 'node-app', sdkProfileId: 'node', sdkValues: { entry: 'index.js' } })
  assert.ok(made.ok, JSON.stringify(made))
  for (const [extra, key] of [
    [{ sdkValues: { entry: 'index.js', programArgz: [] } }, 'sdkValues.programArgz'],
    [{ sdkValues: 'bad' }, 'sdkValues'], [{ sdkValues: { entry: 'index.js', programArgs: false } }, 'sdkValues.programArgs'],
    [{ command: 'node\0' }, 'command'], [{ args: ['app', '\0'] }, 'args[1]'],
  ]) {
    const result = await save({ configId: made.config.configId, ...extra })
    assert.deepEqual([result.code, result.parameter], ['config/invalid', `data.${key}`])
    assert.equal((await read()).revision, made.revision)
  }
})

test('已保存目标可离线列举，不依赖已有配置或 SDK，不暴露连接细节', async t => {
  const { run, config, settingsStore, probe } = await setup(t)
  const { targetIds } = await settingsStore.upsertTargets([
    { type: 'docker-local', image: 'project:test' }, { type: 'wslc', image: 'project2:test' },
  ])
  for (const tool of [run, config]) {
    const page = await tool.execute({ action: 'environments', query: 'section=targets&limit=1' })
    assert.equal(page.nextOffset, 1)
    const next = await tool.execute({ action: 'environments', query: 'section=targets&offset=1' })
    const items = [...page.items, ...next.items]
    assert.deepEqual(items.map(item => item.targetId), targetIds)
    assert.deepEqual(items.map(item => item.type), ['docker-local', 'wslc'])
    assert.ok(items.every(item => item.image && !('server' in item) && !('env' in item)))
  }
  assert.equal(probe.mock.callCount(), 0)
})

test('只读详情可脱敏复查，预检和启动共同报告缺失引用的字段和路径', async t => {
  const { save, run, config, probe, service } = await setup(t)
  const made = await save({ label: 'preview', command: 'node', options: { env: { KEY: 'never-print' } }, hooks: [{ kind: 'reference', configId: 'absent' }] })
  assert.ok(made.ok, JSON.stringify(made))
  const id = made.config.configId
  const detail = await config.execute({ action: 'config.get', id })
  assert.equal(detail.revision, made.revision)
  assert.deepEqual(detail.config.options.envKeys, ['KEY'])
  assert.ok(!JSON.stringify(detail).includes('never-print'))
  for (const result of [await config.execute({ action: 'config.check', id }), await run.execute({ action: 'start', id })]) {
    assert.deepEqual([result.ok, result.reason, result.parameter, result.detail], [false, 'reference-missing', 'hooks[0].configId', 'preview → absent'])
  }
  assert.ok((await save({ configId: id, hooks: [] })).ok)
  assert.equal((await config.execute({ action: 'config.check', id })).ok, true)
  assert.equal(service.list().length, 0)
  assert.equal(probe.mock.callCount(), 0)
})

test('等待单项帮助给出可直接使用的时限、默认值和超时影响', async () => {
  const [run] = createActionTools({ call: (_action, args) => args })
  const args = { action: 'help', query: 'target=wait' }
  const text = run.output.render(args, await run.execute(args))[0].text
  assert.match(text, /query\.timeoutMs.*1 到 60000.*默认 10000.*超时不终止任务/)
  const wait = timeoutMs => run.execute({ action: 'wait', id: 'example', query: `timeoutMs=${timeoutMs}` })
  for (const ms of [1, 60000]) assert.equal((await wait(ms)).timeoutMs, ms)
  for (const ms of [0, 60001]) assert.equal((await wait(ms)).code, 'run/invalid')
})

test('诊断给出原始记录失败阶段和退出码，等待有界并按工作区隔离', async t => {
  const { service, run, workspace } = await setup(t)
  const row = { runId: 'run-1', configId: 'app', workspace, state: 'failed-exit', runSeq: 1, failureStage: '退出', failureDetail: '退出码 7', exitCode: 7 }
  service.store.replace(row)
  const info = await run.execute({ action: 'run.inspect', id: row.runId })
  assert.deepEqual([info.failureStage, info.failureDetail, info.exitCode], ['退出', '退出码 7', 7])
  const waited = await run.execute({ action: 'wait', id: row.runId, query: 'until=exit&timeoutMs=100' })
  assert.equal(waited.matched, true)
  for (const query of ['until=log', 'until=exit&q=old', 'until=ready&timeoutMs=0', 'timeoutMs=999999', 'until=bogus']) {
    assert.equal((await run.execute({ action: 'wait', id: row.runId, query })).code, 'run/invalid')
  }
  service.store.replace({ ...row, workspace: join(workspace, 'other') })
  for (const action of ['run.inspect', 'wait']) {
    assert.equal((await run.execute({ action, id: row.runId })).reason, 'workspace-mismatch')
  }
})
