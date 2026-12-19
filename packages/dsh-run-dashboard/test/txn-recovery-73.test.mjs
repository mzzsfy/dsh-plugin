import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

// ACC-STORE-73：真实临时工作区，仅读写本用例生成的两个工作区文件。
// 判据：缺失可直接补 seq 1；倒退只按本 store 上次提交的 seq 比较。
const migration = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
const row = {
  configId: 'svc',
  label: '服务',
  task: { taskLabel: '服务', command: 'node', args: ['server.js'] },
  order: 1000,
}
const task = { label: '服务', type: 'process', command: 'node', args: ['server.js'], options: {} }
const tasks = (list) => `${JSON.stringify({ version: '2.0.0', tasks: list }, null, 2)}\n`
const supplement = (txn) => {
  const value = { version: 1, migration, retiredIds: [], configs: [row] }
  if (txn !== undefined) value.txn = txn
  return `${JSON.stringify(value, null, 2)}\n`
}

const arm = async (fn, { txn, initialTasks = [task] } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-txn-recovery-73-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const vs = join(workspace, '.vscode')
  const tpath = join(vs, 'tasks.json')
  const lpath = join(vs, 'dsh-tasks.json')
  await mkdir(vs, { recursive: true })
  await writeFile(tpath, tasks(initialTasks), 'utf8')
  await writeFile(lpath, supplement(txn), 'utf8')
  const store = createWorkspaceStore({
    dataDir,
    settingsStore: createSettingsStore({ dataDir }),
  })
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
    store,
  })
  try {
    return await fn({ workspace, tpath, lpath, store, editor })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

test('ACC-STORE-73: txn 缺失时读取不报损坏，下一次写盘补 seq 1', async () => {
  await arm(async ({ workspace, tpath, lpath, store, editor }) => {
    const missing = await store.read(workspace)
    assert.equal(missing.ok, true, JSON.stringify(missing))
    assert.equal(missing.revision, null)
    assert.equal(missing.ledger.txn, null)
    assert.equal((await store.scan(workspace)).revision, null)
    assert.equal((await editor.openEditor()).revision, null)
    const conflict = await store.write(workspace, loaded => ({ ok: true, ledger: loaded.ledger, expectedRevision: 0 }))
    assert.equal(conflict.code, 'config/conflict')
    assert.equal(JSON.parse(await readFile(lpath, 'utf8')).txn, undefined)

    const written = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger }))
    assert.equal(written.ok, true, JSON.stringify(written))
    assert.equal(written.revision, 1)
    const saved = JSON.parse(await readFile(lpath, 'utf8'))
    assert.equal(saved.txn.seq, 1)
    assert.equal(saved.txn.state, 'committed')
    assert.equal(await readFile(tpath, 'utf8'), tasks([task]), '账本事务不改任务文件')
  })
})

test('ACC-STORE-73: 同进程提交后只有更小的 seq 才报 txn-regressed', async () => {
  await arm(async ({ workspace, tpath, lpath, store }) => {
    const first = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger }))
    assert.equal(first.ok, true, JSON.stringify(first))
    const firstFile = supplement({ seq: 1, state: 'committed', tasksDigest: null, configsDigest: null })
    const second = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger }))
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.revision, 2)
    const secondFile = await readFile(lpath, 'utf8')
    assert.equal(JSON.parse(secondFile).txn.seq, 2)
    const tasksBefore = await readFile(tpath, 'utf8')

    await writeFile(lpath, firstFile, 'utf8')
    const regressed = await store.read(workspace)
    assert.equal(regressed.ok, false, JSON.stringify(regressed))
    assert.equal(regressed.reason, 'txn-regressed')
    assert.equal((await store.scan(workspace)).reason, 'txn-regressed')
    assert.equal(await readFile(lpath, 'utf8'), firstFile)
    assert.equal(await readFile(tpath, 'utf8'), tasksBefore)

    await writeFile(lpath, secondFile, 'utf8')
    const equal = await store.read(workspace)
    assert.equal(equal.ok, true, JSON.stringify(equal))
    assert.equal(equal.revision, 2)

    const fresh = createWorkspaceStore({})
    await writeFile(lpath, firstFile, 'utf8')
    const freshRead = await fresh.read(workspace)
    assert.equal(freshRead.ok, true, JSON.stringify(freshRead))
    assert.equal(freshRead.revision, 1)
    await writeFile(lpath, secondFile, 'utf8')
    assert.equal((await fresh.scan(workspace)).revision, 2)
    await writeFile(lpath, firstFile, 'utf8')
    assert.equal((await fresh.read(workspace)).revision, 1, '只读扫描不能冒充本进程提交')
  })
})

test('ACC-STORE-73: 同进程手动移除整个 txn，首次补写后只按新序列判断回退', async () => {
  await arm(async ({ workspace, lpath, store, editor }) => {
    const duplicate = () => editor.duplicateConfiguration({ workspace, configId: row.configId })
    assert.equal((await duplicate()).revision, 1)
    assert.equal((await duplicate()).revision, 2)
    const ledger = JSON.parse(await readFile(lpath, 'utf8'))
    delete ledger.txn
    await writeFile(lpath, JSON.stringify(ledger), 'utf8')
    assert.equal((await store.read(workspace)).revision, null)
    const result = await duplicate()
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.revision, 1)
    assert.equal((await store.read(workspace)).revision, 1)
    assert.equal((await duplicate()).revision, 2)
  })
})

test('ACC-STORE-61 同存: txn 缺失时显式 expectedRevision 冲突，省略才能复制并补 seq 1', async () => {
  await arm(async ({ workspace, tpath, lpath, editor }) => {
    const ledgerBytes = await readFile(lpath, 'utf8')
    const taskBytes = await readFile(tpath, 'utf8')
    for (const expectedRevision of [0, 1, 2, -1]) {
      const copy = await editor.duplicateConfiguration({
        workspace, configId: row.configId, expectedRevision,
      })
      assert.equal(copy.ok, false, JSON.stringify(copy))
      assert.equal(copy.code, 'config/conflict')
      assert.equal(await readFile(lpath, 'utf8'), ledgerBytes)
      assert.equal(await readFile(tpath, 'utf8'), taskBytes)
    }
    const omitted = await editor.duplicateConfiguration({ workspace, configId: row.configId })
    assert.equal(omitted.ok, true, JSON.stringify(omitted))
    assert.equal(omitted.revision, 1)
    assert.equal(JSON.parse(await readFile(lpath, 'utf8')).txn.seq, 1)
  })
})

test('ACC-STORE-73 追加无关任务不阻止配置更新，同进程再提交后检测倒退', async () => {
  await arm(async ({ workspace, tpath, lpath, store, editor }) => {
    await writeFile(tpath, tasks([task, { label: '用户任务', type: 'shell', command: 'echo' }]), 'utf8')
    const attempted = await editor.saveConfiguration({
      workspace,
      configuration: { configId: row.configId, label: row.label, command: 'node', args: ['other.js'] },
    })
    assert.equal(attempted.ok, true, JSON.stringify(attempted))
    assert.equal(attempted.revision, 1)
    const updated = JSON.parse(await readFile(tpath, 'utf8')).tasks
    assert.deepEqual(updated[0].args, ['other.js'])
    assert.deepEqual(updated[1], { label: '用户任务', type: 'shell', command: 'echo' })
    const one = await readFile(lpath, 'utf8')
    const second = await store.write(workspace, (loaded) => ({ ok: true, ledger: loaded.ledger }))
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.revision, 2)

    const taskBytes = await readFile(tpath, 'utf8')
    await writeFile(lpath, one, 'utf8')
    const regressed = await editor.openEditor({ workspace })
    assert.equal(regressed.ok, false, JSON.stringify(regressed))
    assert.equal(regressed.reason, 'txn-regressed')
    const rejected = await editor.saveConfiguration({
      workspace,
      configuration: { configId: row.configId, label: row.label, command: 'node', args: ['again.js'] },
    })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.reason, 'txn-regressed')
    assert.equal(await readFile(lpath, 'utf8'), one)
    assert.equal(await readFile(tpath, 'utf8'), taskBytes)
  })
})

test('ACC-STORE-73 适用分支: txn 缺失后 copy 提交 seq 1，再从已存副本回退后拒绝写', async () => {
  await arm(async ({ workspace, tpath, lpath, editor }) => {
    const copied = await editor.duplicateConfiguration({ workspace, configId: row.configId })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    assert.equal(copied.revision, 1)
    const source = await readFile(tpath, 'utf8')
    const next = await editor.duplicateConfiguration({ workspace, configId: row.configId })
    assert.equal(next.ok, true, JSON.stringify(next))
    assert.equal(next.revision, 2)
    const two = await readFile(lpath, 'utf8')
    const tasksAfter = await readFile(tpath, 'utf8')
    assert.notEqual(tasksAfter, source)
    const one = supplement({ seq: 1, state: 'committed', tasksDigest: null, configsDigest: null })
    await writeFile(lpath, one, 'utf8')
    const duplicate = await editor.duplicateConfiguration({ workspace, configId: row.configId })
    assert.equal(duplicate.ok, false, JSON.stringify(duplicate))
    assert.equal(duplicate.reason, 'txn-regressed')
    assert.equal(await readFile(lpath, 'utf8'), one)
    assert.equal(await readFile(tpath, 'utf8'), tasksAfter)
    assert.notEqual(two, one)
    assert.equal(JSON.parse(two).txn.seq, 2)
  })
})
