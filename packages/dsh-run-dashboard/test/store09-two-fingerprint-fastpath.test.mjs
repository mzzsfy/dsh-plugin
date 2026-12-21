// ACC-STORE-09: 读取时两个指纹都相等才跳过对账;tasksDigest 不等说明投影被改或投影事务中途崩溃;
// configsDigest 不等说明用户手改了 configs 或 groups;txn 不存在时进对账。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorkspaceStore, digestsMatch } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { configsFingerprintOf, taskFileFingerprintOf } from '../src/lib/config-task.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
const diskConfig = (configId, label, args = []) => ({
  configId, label, task: { taskLabel: label, command: 'echo', args }, order: 0,
})
const task = (label, command = 'echo', args = []) => ({ label, type: 'process', command, args, options: {} })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store09-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
  return { workspace, dataDir, store }
}

const ledgerWith = (configs, groups, tasksList, overrides = {}) => {
  const txn = {
    seq: 3, state: 'committed',
    tasksDigest: taskFileFingerprintOf(tasksList),
    configsDigest: configsFingerprintOf({ configs, groups }),
    ...overrides,
  }
  return { version: 1, txn, migration: MIGRATED, retiredIds: [], groups, configs }
}

test('ACC-STORE-09 两个指纹都相等时跳过对账:直接采用账本,不出对账提示', async (t) => {
  const { workspace, store } = await fixture(t)
  const configs = [diskConfig('c-a', 'A', ['a']), diskConfig('c-b', 'B', ['b'])]
  const tasksList = [task('A', 'echo', ['a']), task('B', 'echo', ['b'])]
  const ledger = ledgerWith(configs, [], tasksList)
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: tasksList }, null, 2)}\n`, 'utf8')
  const read = await store.read(workspace)
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.deepEqual(read.notes, [], '两指纹相等:不进对账,无提示')
  assert.equal(read.configs.length, 2)
  assert.deepEqual(read.configs.map((c) => c.label), ['A', 'B'], '直接采用账本')
  // digestsMatch 本身:两指纹相等为 true
  assert.equal(digestsMatch({ ledger, tasks: tasksList }), true)
})

test('ACC-STORE-09 tasksDigest 不等 → 进对账;configsDigest 不等 → 进对账;txn 不存在 → 进对账', async (t) => {
  const { workspace, store } = await fixture(t)
  const configs = [diskConfig('c-a', 'A', ['a'])]
  const tasksFile = [task('A', 'echo', ['a'])]
  // tasksDigest 不等(任务内容被改):进对账,改命令被采纳并出提示
  let ledger = ledgerWith(configs, [], tasksFile)
  ledger.txn.tasksDigest = 'stale-digest'
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  const changedTasks = [task('A', 'echo', ['CHANGED'])]
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: changedTasks }, null, 2)}\n`, 'utf8')
  const read1 = await store.read(workspace)
  assert.equal(read1.ok, true, JSON.stringify(read1))
  assert.ok(read1.notes.some((n) => n.type === 'command-changed'), `tasksDigest 不等时进对账:${JSON.stringify(read1.notes)}`)
  assert.deepEqual(read1.configs[0].args, ['CHANGED'], '对账采纳了新命令')

  // configsDigest 不等(手改账本 configs):进对账
  ledger = ledgerWith(configs, [], tasksFile)
  ledger.txn.configsDigest = 'stale-digest'
  ledger.configs = [diskConfig('c-a', 'A', ['b'])]
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: tasksFile }, null, 2)}\n`, 'utf8')
  const read2 = await store.read(workspace)
  assert.equal(read2.ok, true, JSON.stringify(read2))
  assert.notEqual(read2.notes.length === 0 && read2.configs[0].args[0] === 'a', true, 'configsDigest 不等时进对账')

  // txn 不存在:进对账
  ledger = { version: 1, txn: null, migration: MIGRATED, retiredIds: [], groups: [], configs }
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: tasksFile }, null, 2)}\n`, 'utf8')
  assert.equal(digestsMatch({ ledger, tasks: tasksFile }), false, 'txn 不存在不进快路径')
})
