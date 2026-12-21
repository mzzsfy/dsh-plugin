// ACC-STORE-37: 旧 configs.json 迁移；大小写不同的路径或镜像名不折叠。
// ACC-STORE-40: 迁移撞名时 reason 为 migration-collision；不写任何文件；与用户任务同 digest 也算撞名。
// ACC-STORE-42: 迁移写完 tasks.json 后崩溃的残留识别与留档；对不上按迁移失败。
// ACC-STORE-43: migration.globalIds 非空时读取时幂等补建全局条目；迁移记录与磁盘互斥按迁移失败。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CRASH_POINT, migrateWorkspace, patchMigrationRecord } from '../src/lib/migration.mjs'
import { readSupplement } from '../src/lib/ledger.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const withMigrate = async (t, fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-mig-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  const legacyPath = join(workspace, '.dsh', 'run', 'configs.json')
  const store = createSettingsStore({ dataDir })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  return fn({ dir, workspace, dataDir, legacyPath, store })
}

test('ACC-STORE-37 旧 configs.json 迁移成功并写迁移记录', async (t) => {
  await withMigrate(t, async ({ workspace, dataDir, legacyPath, store }) => {
    await writeFile(legacyPath, JSON.stringify({ version: '1', configurations: [{ id: 'ok', name: '正常', run: { command: 'node', args: ['a.js'] } }] }, null, 2), 'utf8')
    const result = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'migrated')
    const supp = await readSupplement(workspace)
    assert.equal(supp.ok, true)
    assert.equal(supp.ledger.configs.length, 1)
    assert.notEqual(supp.ledger.migration, null, '迁移记录写入')
    assert.equal(supp.ledger.migration.globalIds.length, 0)
  })
})

test('ACC-STORE-40 迁移撞名 reason 为 migration-collision 且不写任何文件', async (t) => {
  await withMigrate(t, async ({ workspace, dataDir, legacyPath, store }) => {
    // 旧文件里两条同名配置
    await writeFile(legacyPath, JSON.stringify({ version: '1', configurations: [
      { id: 'a', name: '同名', run: { command: 'echo', args: ['a'] } },
      { id: 'b', name: '同名', run: { command: 'echo', args: ['b'] } },
    ] }, null, 2), 'utf8')
    const result = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.reason, 'migration-collision')
    assert.ok(Array.isArray(result.collisions) && result.collisions.length >= 1)
    // 不写任何文件:补充文件与任务文件都不存在
    await assert.rejects(readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
  })
})

test('ACC-STORE-42 迁移写完 tasks.json 后崩溃的残留识别与留档;对不上按迁移失败', async (t) => {
  await withMigrate(t, async ({ workspace, dataDir, legacyPath, store }) => {
    await writeFile(legacyPath, JSON.stringify({ version: '1', configurations: [
      { id: 'a', name: '甲', run: { command: 'echo', args: ['a'] } },
      { id: 'b', name: '乙', run: { command: 'echo', args: ['b'] } },
    ] }, null, 2), 'utf8')
    // 在写完 tasks.json 后崩溃(账本未写)
    const first = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null, crashAt: CRASH_POINT.TASKS_WRITTEN })
    assert.equal(first.ok, false, JSON.stringify(first))
    assert.equal(first.reason, 'crashed')
    assert.equal(first.crashAt, CRASH_POINT.TASKS_WRITTEN)
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const afterCrash = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.equal(afterCrash.tasks.length, 2, '崩溃前 tasks.json 已写出两条残留任务')
    // 残留部分对不上(删掉其中一条)→ 迁移失败,不删用户任务
    const partial = JSON.parse(await readFile(tasksPath, 'utf8'))
    partial.tasks = partial.tasks.filter((task) => task.label !== '乙')
    await writeFile(tasksPath, JSON.stringify(partial, null, 2), 'utf8')
    const second = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null })
    assert.equal(second.ok, false, JSON.stringify(second))
    assert.equal(second.reason, 'migration-failed', `实际 ${JSON.stringify(second)}`)
    assert.match(second.detail ?? '', /上次迁移中断/)
    // 残留任务(用户任务)不被删除
    const left = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.equal(left.tasks.some((task) => task.label === '甲'), true, '残留任务保留')
    // 放回被删的残留任务 → 残留识别后收敛补写账本
    await writeFile(tasksPath, JSON.stringify(afterCrash, null, 2), 'utf8')
    const third = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null })
    assert.equal(third.ok, true, JSON.stringify(third))
    const supp = await readSupplement(workspace)
    assert.equal(supp.ok, true)
    assert.equal(supp.ledger.configs.length, 2, '残留识别后账本补写两条')
  })
})

test('ACC-STORE-43 migration.globalIds 非空按补建路径处理;迁移记录自相矛盾按迁移失败', () => {
  // globalIds 非空:working=false, 不重迁移,走补建
  const pending = patchMigrationRecord({ raw: { sourceFingerprint: 'f', completedAt: '2026-01-01T00:00:00.000Z', globalIds: ['g1'] }, ledgerEmpty: false, legacyFingerprint: null })
  assert.equal(pending.ok, true)
  assert.equal(pending.working, false, 'globalIds 非空不重迁移')
  // globalIds 含非字符串:迁移失败
  const bad = patchMigrationRecord({ raw: { sourceFingerprint: 'f', completedAt: '2026-01-01T00:00:00.000Z', globalIds: [123] }, ledgerEmpty: false, legacyFingerprint: null })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'migration-failed')
})
