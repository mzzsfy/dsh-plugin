// ACC-STORE-71: run.clear 清理孤儿记录不进别的工作区的锁、下次读那个工作区时 retiredIds 里有它。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }

test('P1-07 读取另一个已登记目录不会冲刷本工作区的待退役编号', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-retire-scope-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const owner = join(root, 'App')
  const other = process.platform === 'win32' ? join(root, 'app') : `${owner}\\`
  await mkdir(owner)
  await mkdir(other, { recursive: true })
  const store = createWorkspaceStore({ dataDir: join(root, 'data') })
  store.deferRetirement(owner, 'owner-only')
  // 即使测试卷本身不区分大小写，也能检查是否在另一登记项上误写了文件。
  const scanned = await store.scan(other)
  assert.equal(scanned.ok, true, JSON.stringify(scanned))
  assert.deepEqual(scanned.retiredIds ?? [], [])
  assert.equal(store.lastSeqOf(other), null)
  await assert.rejects(readFile(join(other, '.vscode', 'dsh-tasks.json')), { code: 'ENOENT' })
  const loaded = await store.read(owner)
  assert.deepEqual(loaded.retiredIds, ['owner-only'])
  assert.equal(store.lastSeqOf(other), null)
})

test('ACC-STORE-71 run.clear 登记的待退役在下一次读该工作区时进 retiredIds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store71-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  t.after(async () => {
    await delay(20)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 先建一条配置(带真实 configId),删掉它后 workspace 里留下 retiredIds
  const created = await store.write(workspace, async () => ({
    ok: true,
    ledger: {
      version: 1,
      txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
      migration: MIGRATED,
      groups: [], retiredIds: [],
      configs: [{ configId: 'c-orphan', label: '孤儿配置', task: { taskLabel: '孤儿配置', command: 'echo', args: [] }, order: 0 }],
    },
    tasksText: JSON.stringify({ version: '2.0.0', tasks: [{ label: '孤儿配置', type: 'process', command: 'echo', args: [] }] }, null, 2),
  }))
  assert.equal(created.ok, true, JSON.stringify(created))
  // 配置已删除(账本里没有它),记录是孤儿记录
  const written = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  const gone = await store.write(workspace, async (loaded) => ({
    ok: true,
    ledger: { ...loaded.ledger, retiredIds: [], configs: [] },
    tasksText: JSON.stringify({ version: '2.0.0', tasks: [] }, null, 2),
  }))
  assert.equal(gone.ok, true, JSON.stringify(gone))
  // run.clear 的孤儿记录清理:只登记待退役,不立即访问工作区锁
  store.deferRetirement(workspace, 'c-orphan')
  // 锁仍是空的(不抢先加锁/不改盘)
  const suppPath = join(workspace, '.vscode', 'dsh-tasks.json')
  const before = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.deepEqual(before.retiredIds, [], '登记待退役不立即写盘')
  // 下次读这个工作区:retiredIds 里出现它
  const read = await store.read(workspace)
  assert.equal(read.ok, true, JSON.stringify(read))
  const after = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.equal(after.retiredIds.includes('c-orphan'), true, '下一次读该工作区时 retiredIds 含它')
})
