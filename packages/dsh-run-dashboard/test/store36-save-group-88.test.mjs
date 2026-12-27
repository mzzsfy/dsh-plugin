import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

test('ACC-STORE-36 config.save 保留配置中的组名，新建分组时另按组名大小写规则约束', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-save36-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const workspace = join(dir, 'work')
  const dataDir = join(dir, 'data')
  await mkdir(workspace)
  await mkdir(dataDir)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({ dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: ws => store.read(ws), scanWorkspace: ws => store.scan(ws), inspectWorkspace: ws => store.inspect(ws) })
  t.after(() => service.shutdown())
  await service.init()
  await store.transact(workspace, ({ commit }) => commit({ ledger: { groups: [{ name: 'Existing', collapsed: false,
    lastOrder: null, createdSeq: 1 }], configs: [] } }))
  const before = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  const [, tool] = createActionTools({ call: (action, args) => service.runAction(action, args, { workspace, workspaceReason: null }) })
  const result = await tool.execute({ action: 'config.save', data: { configId: 'build', label: 'Development',
    command: 'node', group: '开发' } }, {})
  assert.equal(result.ok, true, JSON.stringify(result))
  const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  assert.deepEqual(ledger.groups, before.groups)
  assert.equal(ledger.configs.find(item => item.configId === 'build').group, '开发')
  assert.equal(ledger.txn.state, 'committed')
  const existingName = before.groups[0].name
  for (const name of ['existing', ' EXISTING ']) {
    const rejected = await service.createGroup({ workspace, name })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'config/invalid')
    assert.equal(rejected.reason, 'group-exists')
  }
  const current = await store.read(workspace)
  assert.ok(Number.isSafeInteger(current.revision))
  const created = await service.createGroup({ workspace, name: '开发', expectedRevision: current.revision })
  assert.equal(created.ok, true, JSON.stringify(created))
  const after = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  assert.deepEqual(after.groups.map(group => group.name), [existingName, '开发'])
  assert.equal(after.configs.find(item => item.configId === 'build').group, '开发')
})
