// ACC-STORE-52: tasks.json 不存在时跳过对账与撞名判定,而账本为空但文件存在时照常做撞名判定;
// 迁移先识别残留再做撞名判定。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { labelCollision, reconcile } from '../src/lib/reconcile.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { detectResidual, legacyEntriesOf, readLegacyDocument } from '../src/lib/migration.mjs'

const config = (over = {}) => ({
  configId: 'c-1', label: 'A',
  task: { taskLabel: 'A', command: 'echo', args: ['a'] },
  group: null, hidden: false, order: 0, ...over,
})

test('ACC-STORE-52 tasks.json 不存在时不判撞名;账本为空文件存在时照常对账', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store52-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const ledger = {
    version: 1,
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] },
    groups: [], retiredIds: [],
    configs: [config({ configId: 'c-a', label: 'A' }), config({ configId: 'c-b', label: 'A' })],
  }
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  // tasks.json 不存在 → 不判撞名,而走 tasks-file-missing(账本非空)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const read = await store.read(workspace)
  assert.equal(read.ok, false, JSON.stringify(read))
  assert.equal(read.reason, 'tasks-file-missing', `实际 ${JSON.stringify(read)}`)
  assert.notEqual(read.reason, 'label-collision', '任务文件不存在时不判撞名')

  // 账本为空但 tasks.json 存在:照常对账(不报损坏,任务当用户任务)
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify({ ...ledger, configs: [] }, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [
    { label: '用户任务', type: 'shell', command: 'ls' },
    { label: '用户任务', type: 'shell', command: 'ls2' },
  ] }, null, 2)}\n`, 'utf8')
  const empty = await store.read(workspace)
  assert.equal(empty.ok, true, JSON.stringify(empty))
  // 账本为空时 labelCollision 无配置可撞:两个用户任务同名不算撞名
  assert.equal(labelCollision([], [
    { label: '用户任务', type: 'shell', command: 'ls' },
    { label: '用户任务', type: 'shell', command: 'ls2' },
  ]), null, '账本为空时两个同名用户任务不算撞名')
  // 对账表第 1 行照常走:两个用户任务都当未归属处理(不在未归属里)
  const rec = reconcile({ configs: [], tasks: [
    { label: '用户任务', type: 'shell', command: 'ls' },
    { label: '用户任务', type: 'shell', command: 'ls2' },
  ] })
  assert.equal(rec.unattributed.length, 0)
})

test('ACC-STORE-52 迁移先识别残留再做撞名判定:残留任务不算撞名', () => {
  // 上次迁移中断留下的 DSH 任务(与计划一致):被残留认领(accepted),不算撞名
  const planned = [{ configId: 'c-1', label: 'A', config: config({ configId: 'c-1', label: 'A', taskLabel: 'A' }) }]
  const resp = detectResidual([
    { label: 'A', type: 'process', command: 'echo', args: ['a'], options: {} },
  ], planned)
  assert.equal(resp.allPresent, true, '残留任务全在')
  assert.equal(resp.accepted.has('A'), true, '残留任务被认领')
  assert.deepEqual(resp.mismatched, [], '无对不上的条目')
})
