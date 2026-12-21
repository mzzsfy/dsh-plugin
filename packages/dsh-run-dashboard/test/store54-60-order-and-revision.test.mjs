import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validateLedgerShape } from '../src/lib/ledger.mjs'
import { ORDER_STEP, buildUnits, defaultOrderFor, renumberAll, unitsAreSpaced } from '../src/lib/order.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const task = (label) => ({ label, type: 'process', command: 'node', args: [], options: {} })
const tasksText = (labels) => `${JSON.stringify({ version: '2.0.0', tasks: labels.map(task) }, null, 2)}\n`
const ledgerText = (configs, extra = {}) => `${JSON.stringify({ version: 1, ...extra, configs }, null, 2)}\n`

async function withWorkspace(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-store54-60-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const vs = join(workspace, '.vscode')
  await mkdir(vs, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  try {
    return await fn({ root, workspace, dataDir, vs })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('ACC-STORE-54/60: 个别配置缺 order 判 order-invalid,全部缺按首次编号从 0 起大步长补齐', () => {
  const partial = validateLedgerShape({
    version: 1,
    configs: [
      { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' }, order: 10 },
      { configId: 'b', label: 'B', task: { taskLabel: 'B', command: 'node' } },
    ],
  })
  assert.equal(partial.ok, false)
  assert.equal(partial.reason, 'order-invalid')

  const allMissing = validateLedgerShape({
    version: 1,
    configs: [
      { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' } },
      { configId: 'b', label: 'B', task: { taskLabel: 'B', command: 'node' } },
      { configId: 'c', label: 'C', task: { taskLabel: 'C', command: 'node' } },
    ],
  })
  assert.equal(allMissing.ok, true, JSON.stringify(allMissing))
  assert.deepEqual(allMissing.ledger.configs.map((config) => config.order), [0, ORDER_STEP, ORDER_STEP * 2])
  assert.equal(unitsAreSpaced(buildUnits(allMissing.ledger)), true)
})

test('ACC-STORE-54: txn 缺失不算损坏、revision 为空,显式版本号一律冲突', async () => {
  await withWorkspace(async ({ workspace, dataDir, vs }) => {
    await writeFile(join(vs, 'tasks.json'), tasksText(['A', 'B']), 'utf8')
    await writeFile(join(vs, 'dsh-tasks.json'), ledgerText([
      { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' } },
      { configId: 'b', label: 'B', task: { taskLabel: 'B', command: 'node' } },
    ]), 'utf8')
    const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
    const read = await store.read(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.revision, null)
    assert.deepEqual(read.configs.map((config) => config.order), [0, ORDER_STEP])

    const conflict = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger, expectedRevision: 0 }))
    assert.equal(conflict.ok, false)
    assert.equal(conflict.code, 'config/conflict')
    const conflict2 = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger, expectedRevision: null }))
    assert.equal(conflict2.ok, true, JSON.stringify(conflict2))

    const written = JSON.parse(await readFile(join(vs, 'dsh-tasks.json'), 'utf8'))
    assert.equal(written.txn.seq, 1)
    assert.deepEqual(written.configs.map((config) => config.order), [0, ORDER_STEP], '首次编号落盘')
  })
})

test('ACC-STORE-60: 零成员分组 lastOrder 不与配置键相邻,整体重编号时跟随改写', () => {
  const groups = [
    { name: '空组', collapsed: false, lastOrder: 0, createdSeq: 0 },
  ]
  const configs = [
    { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' }, order: 0 },
  ]
  const order = defaultOrderFor({ configs, groups })
  assert.equal(Math.abs(order - groups[0].lastOrder) > 1, true, '新建配置的 order 不与零成员分组 lastOrder 相同或相邻')

  const units = [
    { kind: 'config', key: 5, config: configs[0], group: null },
    { kind: 'group', key: 6, name: '空组', members: [], group: groups[0] },
  ]
  const renamed = renumberAll(units)
  assert.equal(renamed.groupOrder.get('空组'), ORDER_STEP, '整体重编号时零成员分组 lastOrder 跟随改写')
  assert.equal(renamed.configOrder.get('a'), 0)
})
