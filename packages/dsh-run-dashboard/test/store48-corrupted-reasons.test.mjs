// ACC-STORE-48: 语法错误分支下 version 按主版本补齐；文件级损坏原因清单共九个、另两个迁移态共十一个；
// .vscode 不是目录或建不出算 storage-path-invalid；任务文件不存在而账本非空算 tasks-file-missing。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ACTION_CORRUPTED_REASONS, CORRUPTED_REASONS, isKnownCorruptedReason } from '../src/lib/ledger.mjs'
import { readSupplement } from '../src/lib/ledger.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

test('ACC-STORE-48 文件级损坏原因清单:九个文件级 + 两个迁移态共十一个;另三个动作级', () => {
  assert.equal(CORRUPTED_REASONS.length, 11, '共十一个')
  const migration = CORRUPTED_REASONS.filter((r) => r.startsWith('migration-'))
  assert.deepEqual(migration.sort(), ['migration-collision', 'migration-failed'], '两个迁移态')
  const fileLevel = CORRUPTED_REASONS.filter((r) => !r.startsWith('migration-'))
  assert.equal(fileLevel.length, 9, '文件级九个')
  assert.deepEqual(fileLevel.sort(), [
    'duplicate-entry', 'label-collision', 'order-invalid', 'shape-invalid', 'storage-path-invalid',
    'syntax-error', 'tasks-file-missing', 'txn-regressed', 'version-too-new',
  ])
  assert.deepEqual([...ACTION_CORRUPTED_REASONS].sort(), ['command-missing', 'settings-corrupted', 'taskLabel-mismatch'])
  for (const r of CORRUPTED_REASONS) assert.equal(isKnownCorruptedReason(r), true, r)
})

test('ACC-STORE-48 .vscode 不是目录算 storage-path-invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store48a-'))
  const workspace = join(dir, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, '.vscode'), 'not a dir', 'utf8')
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const read = await readSupplement(workspace)
  assert.equal(read.ok, false, JSON.stringify(read))
  assert.equal(read.reason, 'storage-path-invalid', `实际 ${JSON.stringify(read)}`)
})

test('ACC-STORE-48 任务文件不存在而账本非空算 tasks-file-missing;账本为空且文件不存在不算损坏', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store48b-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const supp = {
    version: 1,
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] },
    groups: [], retiredIds: [],
    configs: [{ configId: 'c-a', label: 'A', task: { taskLabel: 'A', command: 'echo', args: [] }, order: 0 }],
  }
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(supp, null, 2)}\n`, 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const read = await store.read(workspace)
  assert.equal(read.ok, false, JSON.stringify(read))
  assert.equal(read.reason, 'tasks-file-missing', `实际 ${JSON.stringify(read)}`)
  // 账本为空且任务文件不存在:不算损坏
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify({ ...supp, configs: [], migration: null }, null, 2)}\n`, 'utf8')
  const empty = await store.read(workspace)
  assert.equal(empty.ok, true, JSON.stringify(empty))
})
