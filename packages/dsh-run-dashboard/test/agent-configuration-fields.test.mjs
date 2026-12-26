import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTool } from '../src/tool.mjs'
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
  const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })
  const invoke = args => tool.execute(args, { workspace, workspaceReason: null })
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
    build: { command: 'node', args: ['compile.mjs', '--fast'], cwd: 'tools', timeoutMs: 30 * 1000 },
    beforeRun: ['prepare', 'check'],
  }
  const saved = await invoke({ action: 'config.save', configuration: structuredClone(source) })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.deepEqual(saved.config, source)
  assert.equal(saved.revision, (await ledger()).txn.seq)

  const copy = await invoke({ action: 'config.duplicate', configId: source.configId, expectedRevision: saved.revision })
  assert.equal(copy.ok, true, JSON.stringify(copy))
  const disk = await ledger()
  assert.equal(copy.revision, disk.txn.seq)
  assert.ok(copy.revision > saved.revision)
  const duplicate = disk.configs.find(item => item.label === '预览 副本')
  assert.ok(duplicate?.configId && duplicate.configId !== source.configId)
  assert.ok(Number.isInteger(duplicate.order) && duplicate.order > source.order)
  assert.deepEqual(copy.config, {
    ...source, configId: duplicate.configId, label: '预览 副本', group: 'by-ai', hidden: false, order: duplicate.order,
  })
})

test('ACC-AGENT-01/14 config.save 的构建超时非法时，按字段顺序先于 beforeRun 报 build.timeoutMs', async t => {
  const { invoke } = await fixture(t)
  const rejected = await invoke({ action: 'config.save', configuration: {
    label: '预览', command: 'node', beforeRun: ['prepare', false], build: { command: 'node', timeoutMs: 0 },
  } })
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.equal(rejected.code, 'config/invalid')
  assert.match(rejected.reason, /\S/)
  assert.equal(rejected.parameter, 'build.timeoutMs')
})

test('ACC-AGENT-12 过期版本不掩盖冲突名称，合法请求才需要重新读取版本', async t => {
  const { invoke, ledger } = await fixture(t)
  const configuration = { configId: 'run', label: '运行', command: 'node' }
  const saved = await invoke({ action: 'config.save', configuration })
  assert.ok(saved.ok)
  // 空工作区首次保存后，下一次读取会补写旧文件检查凭据。先完成这次独立迁移。
  assert.equal((await invoke({ action: 'scan' })).ok, true)
  const before = await ledger()
  const request = { action: 'config.save', expectedRevision: saved.revision - 1 }
  const invalid = await invoke({ ...request, configuration: { ...configuration, configId: 'copy' } })
  assert.equal(invalid.reason, 'label-taken')
  assert.equal(invalid.parameter, 'label')
  for (const operation of [
    { ...request, configuration },
    { action: 'config.duplicate', configId: 'run', expectedRevision: request.expectedRevision },
    { action: 'config.delete', configId: 'run', expectedRevision: request.expectedRevision },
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
    const saved = await invoke({ action: 'config.save', configuration: { configId, label: '预览', command: 'node' } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const expectedRevision = saved.revision
    const deleted = await invoke({ action: 'config.delete', configId, expectedRevision })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(deleted.configId, configId)
    const disk = await ledger()
    assert.equal(deleted.revision, disk.txn.seq)
    assert.ok(deleted.revision > expectedRevision)
    assert.deepEqual(disk.configs, [])

    const rejected = await invoke({ action, configId, expectedRevision })
    assert.deepEqual(await ledger(), disk)
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'config/not-found', JSON.stringify(rejected))
    assert.match(rejected.reason, /\S/)
  })
}
