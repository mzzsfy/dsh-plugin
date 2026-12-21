import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { archivePathOf, migrateWorkspace } from '../src/lib/migration.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const source = Buffer.from('{"version":1,"configs":[{"id":"api","label":"服务","command":"node","args":["api.js"]}]}\r\n')
const fingerprint = createHash('sha256').update(source).digest('hex')
const noSource = { completedAt: '2026-01-01T00:00:00.000Z', sourceFingerprint: null, globalIds: [] }
const userTask = { label: '个人任务', type: 'shell', command: 'echo personal' }
const current = { configId: 'current', label: '服务', task: { taskLabel: '服务', command: 'other' }, order: 0, hidden: true }
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const absent = path => assert.rejects(readFile(path), { code: 'ENOENT' })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rd-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const vscode = join(workspace, '.vscode')
  const old = join(workspace, '.dsh', 'run')
  await mkdir(old, { recursive: true })
  await mkdir(vscode)
  return {
    workspace, dataDir,
    legacy: join(old, 'configs.json'),
    tasks: join(vscode, 'tasks.json'),
    ledger: join(vscode, 'dsh-tasks.json'),
    settings: join(dataDir, 'settings.json'),
    migrate: () => migrateWorkspace({ workspace, dataDir, settingsStore: createSettingsStore({ dataDir }), runtimePoolPath: null }),
  }
}

async function seedCurrent(f, migration) {
  const txn = { seq: 7, state: 'committed', tasksDigest: null, configsDigest: null }
  const ledger = { version: 1, txn, retiredIds: ['removed'], configs: [current], migration }
  const text = JSON.stringify(ledger, null, '\t').replaceAll('\n', '\r\n') + '\r\n'
  await writeFile(f.ledger, text)
  await writeFile(f.tasks, JSON.stringify({ version: '2.0.0', tasks: [userTask, { label: '服务', type: 'process', command: 'other' }] }))
  return text
}

test('ACC-STORE-19 空指纹后恢复同名旧配置：非空账本只提示忽略并替换指纹值', async t => {
  const f = await fixture(t)
  const original = await seedCurrent(f, noSource)
  const tasks = await readFile(f.tasks)
  await writeFile(f.legacy, source)

  const result = await f.migrate()

  assert.equal(result.ok, true, result.reason)
  assert.equal(result.legacy.ignored, true)
  assert.equal(result.legacy.migrated, true)
  const expected = original.replace('"sourceFingerprint": null', `"sourceFingerprint": "${fingerprint}"`)
  assert.notEqual(expected, original)
  assert.deepEqual(await readFile(f.ledger), Buffer.from(expected))
  assert.deepEqual(await readFile(f.tasks), tasks)
  assert.deepEqual(await readFile(f.legacy), source)
  await absent(f.settings)
})

test('ACC-STORE-19 空指纹后恢复旧配置：空账本执行迁移并保留已有用户任务', async t => {
  const f = await fixture(t)
  await writeFile(f.ledger, JSON.stringify({ version: 1, configs: [], migration: noSource }))
  await writeFile(f.tasks, JSON.stringify({ version: '2.0.0', tasks: [userTask] }))
  await writeFile(f.legacy, source)

  const result = await f.migrate()

  assert.equal(result.ok, true, result.reason)
  const ledger = await json(f.ledger)
  assert.equal(ledger.migration.sourceFingerprint, fingerprint)
  assert.deepEqual(ledger.configs.map(c => c.configId), ['api'])
  const tasks = (await json(f.tasks)).tasks
  assert.deepEqual(tasks.map(task => task.label), ['个人任务', '服务'])
  assert.deepEqual(tasks[0], userTask)
  assert.equal(tasks[1].command, 'node')
  assert.deepEqual(tasks[1].args, ['api.js'])
})

// 在子进程的真实原子替换或全局提交之后退出，不让迁移函数返回或执行后续步骤。
const interrupted = 86
const interruptMigration = `
  import { rename } from 'node:fs/promises'
  import { basename } from 'node:path'
  import { migrateWorkspace } from './src/lib/migration.mjs'
  import { createSettingsStore } from './src/lib/settings.mjs'
  const [workspace, dataDir, stop] = process.argv.slice(1)
  const checkpoint = stage => { if (stage === stop) process.exit(${interrupted}) }
  const settings = createSettingsStore({ dataDir })
  const settingsStore = {
    async ensureEntries(entries) {
      const result = await settings.ensureEntries(entries)
      if (result.ok) checkpoint('globals')
      return result
    },
  }
  let ledgerWritten = false
  const io = {
    async rename(from, to) {
      await rename(from, to)
      if (basename(to) === 'tasks.json') checkpoint('tasks')
      if (basename(to) === 'dsh-tasks.json') {
        checkpoint(ledgerWritten ? 'cleared' : 'ledger')
        ledgerWritten = true
      }
    },
  }
  const result = await migrateWorkspace({ workspace, dataDir, settingsStore, io, runtimePoolPath: null })
  throw new Error('未到达中断点: ' + JSON.stringify(result))
`

for (const stage of ['tasks', 'ledger', 'globals', 'cleared']) {
  test(`ACC-STORE-41 进程在 ${stage} 落盘后中断：按磁盘进度恢复，不重复写任务或全局条目`, async t => {
    const f = await fixture(t)
    await writeFile(f.legacy, source)
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', interruptMigration, f.workspace, f.dataDir, stage], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10 * 1000, windowsHide: true,
    })
    assert.ifError(child.error)
    assert.equal(child.status, interrupted, child.stderr)
    const tasks = await readFile(f.tasks)
    assert.deepEqual(JSON.parse(tasks).tasks.map(task => [task.label, task.command, task.args]), [['服务', 'node', ['api.js']]])
    const hasLedger = stage !== 'tasks'
    const hasGlobals = stage === 'globals' || stage === 'cleared'
    const before = hasLedger ? await readFile(f.ledger, 'utf8') : null
    const globals = hasGlobals ? await readFile(f.settings) : null
    if (!hasLedger) await absent(f.ledger)
    if (!hasGlobals) await absent(f.settings)

    const result = await f.migrate()

    assert.equal(result.ok, true, result.reason)
    assert.deepEqual(await readFile(f.legacy), source)
    assert.deepEqual(await readFile(f.tasks), tasks)
    const ledger = await json(f.ledger)
    const { targets, sdks } = await json(f.settings)
    assert.deepEqual(ledger.configs.map(c => c.configId), ['api'])
    assert.equal(ledger.migration.sourceFingerprint, fingerprint)
    assert.deepEqual(ledger.migration.globalIds, [])
    assert.equal(ledger.txn.state, 'committed')
    assert.equal(targets.length, 1)
    assert.equal(sdks.length, 1)
    assert.ok(targets[0].targetId && sdks[0].sdkId)
    assert.equal(ledger.configs[0].targetId, targets[0].targetId)
    assert.equal(targets[0].sdkId, sdks[0].sdkId)
    if (hasGlobals) assert.deepEqual(await readFile(f.settings), globals)
    if (hasLedger) {
      const pending = stage === 'cleared' ? [] : [targets[0].targetId, sdks[0].sdkId]
      assert.deepEqual(JSON.parse(before).migration.globalIds.sort(), pending.sort())
      const expected = before.replace(/("globalIds"\s*:\s*)\[[^\]]*\]/u, '$1[]')
      assert.equal(await readFile(f.ledger, 'utf8'), expected)
    }
  })
}

test('ACC-STORE-44 重读幂等；补充文件丢失后只重建账本，不覆盖用户修改和备份', async t => {
  const f = await fixture(t)
  await writeFile(f.legacy, source)
  assert.equal((await f.migrate()).ok, true)
  const snapshot = () => Promise.all([f.tasks, f.ledger, f.settings, f.legacy].map(path => readFile(path)))
  const original = await snapshot()
  assert.deepEqual(original[3], source)
  assert.equal((await f.migrate()).ok, true)
  assert.deepEqual(await snapshot(), original)

  const document = JSON.parse(original[0])
  document.tasks.unshift(userTask)
  const edited = Buffer.from('// 用户保留的注释\r\n' + JSON.stringify(document, null, '\t') + '\r\n')
  await writeFile(f.tasks, edited)
  await rm(f.ledger)
  const restored = await f.migrate()

  assert.equal(restored.ok, true, restored.reason)
  const ledger = await json(f.ledger)
  assert.deepEqual(ledger.configs.map(c => c.configId), ['api'])
  assert.equal(ledger.migration.sourceFingerprint, fingerprint)
  assert.deepEqual(await readFile(f.tasks), edited)
  assert.deepEqual(await readFile(f.settings), original[2])
  assert.deepEqual(await readFile(f.legacy), source)
})

test('ACC-STORE-44 删除补充文件且只剩部分迁移任务：拒绝覆盖式重迁移，保留用户现场', async t => {
  const f = await fixture(t)
  const legacy = Buffer.from(JSON.stringify({ configs: [
    { id: 'one', label: '保留', command: 'a' },
    { id: 'two', label: '移除', command: 'b' },
  ] }))
  await writeFile(f.legacy, legacy)
  assert.equal((await f.migrate()).ok, true)
  const settings = await readFile(f.settings)
  const document = await json(f.tasks)
  assert.deepEqual(document.tasks.map(task => task.label), ['保留', '移除'])
  document.tasks[1] = userTask
  const edited = Buffer.from(JSON.stringify(document, null, '\t') + '\r\n')
  await writeFile(f.tasks, edited)
  await rm(f.ledger)

  const result = await f.migrate()

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'migration-failed')
  await absent(f.ledger)
  assert.deepEqual(await readFile(f.tasks), edited)
  assert.deepEqual(await readFile(f.settings), settings)
  assert.deepEqual(await readFile(f.legacy), legacy)
})

test('ACC-STORE-44 旧配置撞名导致迁移失败：不创建全局条目，旧文件原字节保留', async t => {
  const f = await fixture(t)
  const duplicate = Buffer.from(JSON.stringify({ configs: [{ id: 'one', label: '冲突', command: 'a' }, { id: 'two', label: '冲突', command: 'b' }] }))
  await writeFile(f.legacy, duplicate)

  const result = await f.migrate()

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'migration-collision')
  await absent(f.settings)
  await absent(f.tasks)
  await absent(f.ledger)
  assert.deepEqual(await readFile(f.legacy), duplicate)
})

for (const action of ['read', 'scan', 'write']) {
  test(`ACC-STORE-65 ${action} 首次补迁移记录前遇同名任务首条不匹配：拒绝迁移且不写盘`, async t => {
    const f = await fixture(t)
    const config = { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' }, order: 0 }
    const tasks = ['personal', 'node'].map(command => ({ label: 'A', type: 'process', command }))
    await writeFile(f.ledger, JSON.stringify({ version: 1, configs: [config] }) + '\r\n')
    await writeFile(f.tasks, JSON.stringify({ version: '2.0.0', tasks }) + '\r\n')
    await mkdir(f.dataDir)
    await writeFile(f.settings, '{"version":1,"targets":[],"sdks":[]}\r\n')
    const snapshot = () => Promise.all([f.ledger, f.tasks, f.settings].map(path => readFile(path)))
    const before = await snapshot()
    const store = createWorkspaceStore({ dataDir: f.dataDir, settingsStore: createSettingsStore({ dataDir: f.dataDir }) })

    const result = action === 'write'
      ? await store.write(f.workspace, () => assert.fail('不得进入写回调'))
      : await store[action](f.workspace)

    assert.deepEqual([result.ok, result.corrupted, result.reason], [false, true, 'migration-collision'])
    assert.deepEqual(await snapshot(), before)
    await absent(f.legacy)
  })
}

test('ACC-STORE-65 账本缺迁移记录且另有旧文件：现有任务撞名时不留档、不追加任务、不创建全局条目', async t => {
  const f = await fixture(t)
  await seedCurrent(f)
  const tasks = ['personal', 'other'].map(command => ({ label: '服务', type: 'process', command }))
  await writeFile(f.tasks, JSON.stringify({ version: '2.0.0', tasks }))
  await writeFile(f.legacy, '{"configs":[{"id":"b","label":"B","command":"node"}]}\r\n')
  const snapshot = () => Promise.all([f.ledger, f.tasks, f.legacy].map(path => readFile(path)))
  const before = await snapshot()

  const result = await f.migrate()

  assert.deepEqual([result.ok, result.reason], [false, 'migration-collision'])
  assert.deepEqual(await snapshot(), before)
  await absent(archivePathOf(f.workspace))
  await absent(f.settings)
})

for (const [field, invalid] of [
  ['migration', 'bad'],
  ['sourceFingerprint', { ...noSource, sourceFingerprint: false }],
  ['completedAt', { sourceFingerprint: fingerprint, completedAt: null, globalIds: ['pending'] }],
]) {
  test(`ACC-STORE-53 ${field} 形状错误且无旧文件：凭据视作缺失，不误报迁移失败`, async t => {
    const f = await fixture(t)
    await seedCurrent(f, invalid)
    const tasks = await readFile(f.tasks)

    const result = await f.migrate()

    assert.equal(result.ok, true, result.reason)
    const ledger = await json(f.ledger)
    assert.equal(ledger.migration.sourceFingerprint, null)
    assert.equal(typeof ledger.migration.completedAt, 'string')
    assert.deepEqual(ledger.migration.globalIds, [])
    assert.deepEqual(ledger.configs.map(c => [c.configId, c.hidden, c.task.command]), [['current', true, 'other']])
    assert.deepEqual(await readFile(f.tasks), tasks)
    await absent(f.settings)
  })
}

test('ACC-STORE-53 旧文件仍在且凭据无效：执行迁移，记录原文件指纹而非空指纹', async t => {
  const f = await fixture(t)
  await writeFile(f.legacy, source)
  await writeFile(f.ledger, JSON.stringify({ version: 1, configs: [], migration: { ...noSource, completedAt: false } }))

  const result = await f.migrate()

  assert.equal(result.ok, true, result.reason)
  const ledger = await json(f.ledger)
  assert.equal(ledger.migration.sourceFingerprint, fingerprint)
  assert.deepEqual(ledger.configs.map(c => c.configId), ['api'])
  assert.deepEqual(await readFile(f.legacy), source)
})
