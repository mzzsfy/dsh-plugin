import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-config-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  let service
  t.after(async () => {
    try { await service?.shutdown() } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await mkdir(workspace)
  await mkdir(dataDir)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  service = createService({
    dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: ws => store.read(ws), scanWorkspace: ws => store.scan(ws), inspectWorkspace: ws => store.inspect(ws),
  })
  await service.init()
  const [, tool] = createActionTools({ call: (action, args, exec) => service.runAction(action, args, exec) })
  const invoke = args => tool.execute(args, { workspace, workspaceScoped: true })
  const ledger = async () => JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  return { invoke, ledger, settingsStore }
}

test('ACC-AGENT-01/08/14 隐藏配置保存与复制：摘要逐字段保留命令、目标和生命周期，副本可见且 revision 对应落盘事务', async t => {
  const { invoke, ledger, settingsStore } = await fixture(t)
  const targets = await settingsStore.upsertTargets([{ type: 'local', name: '本机' }])
  assert.equal(targets.ok, true)
  const [targetId] = targets.targetIds
  assert.ok(targetId)
  const source = {
    configId: 'preview', label: '预览', command: 'node', args: ['serve.mjs', '--dev'],
    options: { cwd: 'app', env: { MODE: 'preview' } }, targetId, group: '开发', order: 1000, hidden: true,
    hooks: [
      { kind: 'script', command: 'prepare' },
      { kind: 'build', command: 'node', args: ['compile.mjs', '--fast'], cwd: 'tools', timeoutMs: 30 * 1000 },
      { kind: 'script', command: 'check' },
    ],
  }
  const saved = await invoke({ action: 'config.save', data: structuredClone(source) })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const summary = { ...source, options: { cwd: 'app', envKeys: ['MODE'] }, sdkId: null, sdkProfileId: null, sdkValues: {} }
  assert.deepEqual(saved.config, summary)
  assert.equal(saved.revision, (await ledger()).txn.seq)

  const copy = await invoke({ action: 'config.duplicate', id: source.configId, query: `expectedRevision=${saved.revision}` })
  assert.equal(copy.ok, true, JSON.stringify(copy))
  const disk = await ledger()
  assert.equal(copy.revision, disk.txn.seq)
  assert.ok(copy.revision > saved.revision)
  const duplicate = disk.configs.find(item => item.label === '预览 副本')
  assert.ok(duplicate?.configId && duplicate.configId !== source.configId)
  assert.ok(Number.isInteger(duplicate.order) && duplicate.order > source.order)
  assert.deepEqual(copy.config, {
    ...summary, configId: duplicate.configId, label: '预览 副本', group: 'by-ai', hidden: false, order: duplicate.order,
  })
  assert.deepEqual(duplicate.hooks, source.hooks)
})

test('ACC-AGENT-01/14 config.save 构建超时非法时，按步骤顺序先于后续脚本报范围错误', async t => {
  const { invoke } = await fixture(t)
  const rejected = await invoke({ action: 'config.save', data: {
    label: '预览', command: 'node', hooks: [{ kind: 'build', command: 'node', timeoutMs: 0 }, { kind: 'script', command: false }],
  } })
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.equal(rejected.code, 'config/invalid')
  assert.equal(rejected.reason, 'range')
  assert.equal(rejected.parameter, 'hooks')
})

test('ACC-AGENT-01 config.save 不接受脱离 options.env 的附加变量字段', async t => {
  const { invoke } = await fixture(t)
  const rejected = await invoke({ action: 'config.save', data: {
    label: '变量', command: 'node', envVars: { SECRET: 'x' },
  } })
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.equal(rejected.code, 'config/invalid')
  assert.equal(rejected.parameter, 'data.envVars')
})

test('ACC-AGENT-12 过期版本不掩盖冲突名称，合法请求才需要重新读取版本', async t => {
  const { invoke, ledger } = await fixture(t)
  const configuration = { configId: 'run', label: '运行', command: 'node' }
  const saved = await invoke({ action: 'config.save', data: configuration })
  assert.ok(saved.ok)
  assert.equal((await invoke({ action: 'scan' })).ok, true)
  const before = await ledger()
  const query = `expectedRevision=${saved.revision - 1}`
  const invalid = await invoke({ action: 'config.save', query, data: { ...configuration, configId: 'copy' } })
  assert.equal(invalid.reason, 'label-taken')
  assert.equal(invalid.parameter, 'label')
  for (const operation of [
    { action: 'config.save', query, data: configuration },
    { action: 'config.duplicate', id: 'run', query },
    { action: 'config.delete', id: 'run', query },
  ]) {
    const result = await invoke(operation)
    assert.equal(result.code, 'config/conflict')
    assert.equal(result.reason, 'revision-mismatch')
    assert.equal(result.revision, saved.revision)
  }
  assert.deepEqual(await ledger(), before)
})

for (const action of ['config.delete', 'config.duplicate']) {
  test(`ACC-AGENT-01/12 ${action} 使用删除前的版本访问已删除配置时，先报 config/not-found 并带业务原因`, async t => {
    const { invoke, ledger } = await fixture(t)
    const configId = 'preview'
    const saved = await invoke({ action: 'config.save', data: { configId, label: '预览', command: 'node' } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const query = `expectedRevision=${saved.revision}`
    const deleted = await invoke({ action: 'config.delete', id: configId, query })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(deleted.configId, configId)
    const disk = await ledger()
    assert.equal(deleted.revision, disk.txn.seq)
    assert.ok(deleted.revision > saved.revision)
    assert.deepEqual(disk.configs, [])

    const rejected = await invoke({ action, id: configId, query })
    assert.deepEqual(await ledger(), disk)
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'config/not-found', JSON.stringify(rejected))
    assert.match(rejected.reason, /\S/)
  })
}
