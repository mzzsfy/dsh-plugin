// SDK 实例绑定(sdkId)贯穿编辑器保存、复制、重开与账本的定向测试(tasks=sdk-instance-store)。
//
// 守六条口径:
//   1. 显式 sdkId 在 command 校验之前解析:命中 settings.sdks 时按 sdk.type 对应 profile.id
//      自动派生 sdkProfileId 与命令;通用实例(type 无模板)不派生,允许手填命令
//   2. 撤销绑定的三分口径:省略 = 沿用磁盘值;显式 null / 空串 = 解除并清掉派生模板
//   3. 实例缺失不回退:显式 sdkId 指不到条目按 sdk-unavailable 拒;省略更新保留坏引用可修
//   4. 显式矛盾拒绝:sdkId 指向的实例 type 与显式 sdkProfileId 不是同一模板即拒,不静默择一
//   5. 复制:干净复制整块保留;dirty 复制(显式草稿且与磁盘不同)走保存侧同一套解析
//   6. 事务指纹计入 sdkId;tasks.json 任务对象不泄漏 SDK 字段;旧配置无实例维持原样

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

import { configsFingerprintOf, digestOfConfig, taskOfConfig } from '../src/lib/config-task.mjs'
import { createConfigEditor } from '../src/lib/config-editor.mjs'

const NODE_PROFILE = {
  schemaVersion: 1,
  id: 'node',
  name: 'Node',
  run: { executable: 'node', args: [{ field: 'entry' }] },
  fields: [{ id: 'entry', name: '入口', type: 'path', requiredFor: ['run'] }],
}
const GO_PROFILE = {
  schemaVersion: 1,
  id: 'go',
  name: 'Go',
  run: { executable: 'go', args: ['run', { field: 'source' }] },
  fields: [{ id: 'source', name: '源文件', type: 'path', requiredFor: ['run'] }],
}

// 设置表是可变夹具:实例增删在用例内推进
const state = { sdks: [], sdkProfiles: [NODE_PROFILE, GO_PROFILE] }
const settings = async () => ({ ok: true, settings: { targets: [], sdks: state.sdks, sdkProfiles: state.sdkProfiles } })
const resetSdkDirectory = () => {
  state.sdks = [
    { sdkId: 'node-24', type: 'node', name: 'Node 24' },
    { sdkId: 'node-22', type: 'node', name: 'Node 22' },
    { sdkId: 'cli', type: 'generic', name: 'My CLI' },
  ]
}

const withEditor = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-instance-store-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [] }, null, 2)}\n`, 'utf8')
  resetSdkDirectory()
  const editor = createConfigEditor({ workspace, settings, orphanIds: () => new Set() })
  try {
    return await fn({ editor, workspace, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const supplementPathOf = (workspace) => join(workspace, '.vscode', 'dsh-tasks.json')
const readDiskConfigs = async (workspace) => JSON.parse(await readFile(supplementPathOf(workspace), 'utf8')).configs
const onDisk = async (workspace, configId) => (await readDiskConfigs(workspace)).find((item) => item.configId === configId) ?? null
const reopenedOf = async (editor, configId) => {
  const opened = await editor.openEditor()
  assert.equal(opened.ok, true, JSON.stringify(opened))
  return opened.configs.find((item) => item.configId === configId) ?? null
}

// ---------- 1. 派生先于 command 校验 ----------

test('保存:显式 sdkId 在 command 校验前派生模板与命令,账本带实例引用', async () => {
  await withEditor(async ({ editor, workspace }) => {
    // 草稿没有 command:若派生不先于字段校验,这里会红在 command/not-string
    const saved = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.config.sdkId, 'node-24')
    assert.equal(saved.config.sdkProfileId, 'node')
    assert.equal(saved.config.command, 'node')
    assert.deepEqual(saved.config.args, ['main.js'])
    const disk = await onDisk(workspace, saved.configId)
    assert.equal(disk.sdkId, 'node-24')
    assert.equal(disk.sdkProfileId, 'node')
    assert.deepEqual(disk.sdkValues, { entry: 'main.js' })
    assert.equal(disk.task.command, 'node', '派生命令落在任务副本')
    const reopened = await reopenedOf(editor, saved.configId)
    assert.equal(reopened.sdkId, 'node-24')
    assert.equal(reopened.sdkProfileId, 'node')
    assert.deepEqual(reopened.sdkValues, { entry: 'main.js' })
  })
})

test('保存:通用实例无模板不派生,手填命令原样落盘且无模板键', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const saved = await editor.saveConfiguration({
      configuration: { label: '工具', command: 'my-cli --run', sdkId: 'cli' },
      mode: 'create',
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.config.command, 'my-cli --run')
    const disk = await onDisk(workspace, saved.configId)
    assert.equal(disk.sdkId, 'cli')
    assert.equal('sdkProfileId' in disk, false)
    assert.equal('sdkValues' in disk, false)
    assert.equal('sdkProfileId' in saved.config, false)
  })
})

test('保存:新建传 sdkId null 等于不绑定,按普通命令配置落盘', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const saved = await editor.saveConfiguration({
      configuration: { label: '朴素', command: 'echo hi', sdkId: null },
      mode: 'create',
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const disk = await onDisk(workspace, saved.configId)
    assert.equal('sdkId' in disk, false, 'null 不落盘')
    assert.equal('sdkProfileId' in disk, false)
  })
})

// ---------- 2. 撤销绑定:省略沿用 / 显式解除 ----------

test('保存:更新省略 sdkId 沿用磁盘值,显式 null 与空串解除并清模板', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    const configId = created.configId

    // 省略:只改 label,实例与模板原样
    const renamed = await editor.saveConfiguration({ configuration: { configId, label: '改名' }, mode: 'update' })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    let disk = await onDisk(workspace, configId)
    assert.equal(disk.sdkId, 'node-24')
    assert.equal(disk.sdkProfileId, 'node')

    // 显式 null:解除绑定并清掉派生模板
    const cleared = await editor.saveConfiguration({ configuration: { configId, label: '改名', command: 'echo hi', sdkId: null, sdkProfileId: null }, mode: 'update' })
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    disk = await onDisk(workspace, configId)
    assert.equal('sdkId' in disk, false)
    assert.equal('sdkProfileId' in disk, false)
    assert.equal('sdkValues' in disk, false)
    const reopenedCleared = await reopenedOf(editor, configId)
    assert.equal('sdkId' in reopenedCleared, false, '解除后重开不再带 sdkId')
    assert.equal('sdkProfileId' in reopenedCleared, false)

    // 空串与 null 同义:重绑后再用 '' 解除
    const rebound = await editor.saveConfiguration({ configuration: { configId, label: '改名', sdkId: 'node-22', sdkValues: { entry: 'main.js' } }, mode: 'update' })
    assert.equal(rebound.ok, true, JSON.stringify(rebound))
    assert.equal(rebound.config.sdkProfileId, 'node')
    const clearedAgain = await editor.saveConfiguration({ configuration: { configId, label: '改名', command: 'echo hi', sdkId: '', sdkProfileId: null }, mode: 'update' })
    assert.equal(clearedAgain.ok, true, JSON.stringify(clearedAgain))
    disk = await onDisk(workspace, configId)
    assert.equal('sdkId' in disk, false, '空串解除后不落 sdkId')
    assert.equal('sdkProfileId' in disk, false)
  })
})

test('保存:换绑清掉上一轮派生残留并按新实例重新派生', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    const configId = created.configId
    const switched = await editor.saveConfiguration({ configuration: { configId, label: '服务', sdkId: 'node-22' }, mode: 'update' })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.equal(switched.config.sdkId, 'node-22')
    assert.equal(switched.config.sdkProfileId, 'node')
    assert.equal(switched.config.command, 'node')
    assert.deepEqual(switched.config.args, ['main.js'], '同类型切换沿用值表')
    const disk = await onDisk(workspace, configId)
    assert.equal(disk.sdkId, 'node-22')
    assert.deepEqual(disk.sdkValues, { entry: 'main.js' })
  })
})

// ---------- 3. 实例缺失不回退 ----------

test('保存:显式 sdkId 指不到条目按 sdk-unavailable 拒,不静默回落', async () => {
  await withEditor(async ({ editor, workspace }) => {
    for (const command of [undefined, 'echo hi']) {
      const rejected = await editor.saveConfiguration({
        configuration: { label: '幽灵', command, sdkId: 'ghost', sdkValues: { entry: 'x.js' } },
        mode: 'create',
      })
      assert.equal(rejected.ok, false, JSON.stringify(rejected))
      assert.equal(rejected.reason, 'sdk-unavailable')
      assert.equal(rejected.parameter, 'sdkId')
    }
    // 从未成功落盘的全新工作区:拒绝路径不产生账本文件
    await assert.rejects(() => readFile(supplementPathOf(workspace), 'utf8'), { code: 'ENOENT' })
  })
})

test('保存:省略更新保留坏引用可修,重开判 sdk-unavailable 不可运行', async () => {
  await withEditor(async ({ editor }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    const configId = created.configId
    state.sdks = []
    const renamed = await editor.saveConfiguration({ configuration: { configId, label: '改名' }, mode: 'update' })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    const reopened = await reopenedOf(editor, configId)
    assert.equal(reopened.sdkId, 'node-24', '坏引用保留,不静默解除')
    assert.equal(reopened.sdkProfileId, 'node')
    assert.equal(reopened.runnable, false)
    assert.equal(reopened.reason, 'sdk-unavailable')
    // 修好目录后同一引用恢复可运行
    state.sdks = [{ sdkId: 'node-24', type: 'node', name: 'Node 24', binDir: process.execPath ? dirname(process.execPath) : null }]
    const healed = await reopenedOf(editor, configId)
    assert.equal(healed.runnable, true, JSON.stringify(healed))
  })
})

// ---------- 4. 显式矛盾拒绝 ----------

test('保存:sdkId 指向的实例类型与显式 sdkProfileId 矛盾即拒,磁盘不动', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', command: 'echo hi' },
      mode: 'create',
    })
    const configId = created.configId
    const before = await readFile(supplementPathOf(workspace), 'utf8')
    const rejected = await editor.saveConfiguration({
      configuration: { configId, label: '服务', sdkId: 'node-24', sdkProfileId: 'go', sdkValues: { source: 'a.go' } },
      mode: 'update',
    })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.reason, 'sdk-instance-profile-conflict')
    assert.equal(rejected.parameter, 'sdkId')
    assert.equal(await readFile(supplementPathOf(workspace), 'utf8'), before, '拒绝不写盘')
  })
})

// ---------- 5. 复制 ----------

test('复制:干净复制整块保留实例与模板,写盘形态与原配置同构', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    const copied = await editor.duplicateConfiguration({ configId: created.configId })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    assert.equal(copied.config.sdkId, 'node-24')
    assert.equal(copied.config.sdkProfileId, 'node')
    assert.equal(copied.config.command, 'node')
    const source = await onDisk(workspace, created.configId)
    const copy = await onDisk(workspace, copied.configId)
    assert.equal(copy.sdkId, 'node-24')
    assert.deepEqual(copy.sdkValues, source.sdkValues)
    assert.equal(digestOfConfig(source), digestOfConfig(copy), '任务内容不变,digest 不变')
  })
})

test('复制:dirty 换绑按保存侧同一套派生,dirty 解绑清模板', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', sdkId: 'node-24', sdkValues: { entry: 'main.js' } },
      mode: 'create',
    })
    const switched = await editor.duplicateConfiguration({ configId: created.configId, label: { sdkId: 'node-22' } })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.equal(switched.config.sdkId, 'node-22')
    assert.equal(switched.config.sdkProfileId, 'node')
    assert.equal(switched.config.command, 'node')
    assert.deepEqual(switched.config.args, ['main.js'])

    const unbound = await editor.duplicateConfiguration({ configId: created.configId, label: { sdkId: null } })
    assert.equal(unbound.ok, true, JSON.stringify(unbound))
    assert.equal('sdkId' in unbound.config, false, 'dirty 解绑不落实例键')
    assert.equal('sdkProfileId' in unbound.config, false)
    assert.equal(unbound.config.command, 'node', '命令沿用原配置')
    const copyDisk = await onDisk(workspace, unbound.configId)
    assert.equal('sdkId' in copyDisk, false)
    assert.equal(copyDisk.task.command, 'node')
  })
})

// ---------- 6. 指纹与泄漏 ----------

test('指纹:configsFingerprintOf 计入 sdkId,digest 与任务对象不泄漏 SDK 字段', () => {
  const ledgerOf = (sdkId) => ({ configs: [{ configId: 'c', label: 'c', task: { command: 'node' }, order: 0, ...(sdkId === null ? {} : { sdkId }) }], groups: [] })
  assert.notEqual(configsFingerprintOf(ledgerOf('node-24')), configsFingerprintOf(ledgerOf('node-22')), '换实例要变')
  assert.notEqual(configsFingerprintOf(ledgerOf('node-24')), configsFingerprintOf(ledgerOf(null)), '有无实例要变')
  const withMeta = { configId: 'c', label: 'c', task: { command: 'node' }, sdkId: 'node-24' }
  const withoutMeta = { configId: 'c', label: 'c', task: { command: 'node' } }
  assert.equal(digestOfConfig(withMeta), digestOfConfig(withoutMeta), 'digest 只由任务内容决定')
  const task = taskOfConfig(withMeta)
  assert.equal('sdkId' in task, false)
  assert.equal('sdkProfileId' in task, false)
  assert.equal('sdkValues' in task, false)
  assert.equal(Object.hasOwn(task, 'type') ? task.type : undefined, 'process')
})

test('旧配置:无实例的配置保存往返维持原样,不发明实例键', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({ configuration: { label: '朴素', command: 'echo hi' }, mode: 'create' })
    const configId = created.configId
    let disk = await onDisk(workspace, configId)
    assert.equal('sdkId' in disk, false)
    const renamed = await editor.saveConfiguration({ configuration: { configId, label: '改名' }, mode: 'update' })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    disk = await onDisk(workspace, configId)
    assert.equal('sdkId' in disk, false, '更新不凭空长出 sdkId')
    assert.equal('sdkProfileId' in disk, false)
    const reopened = await reopenedOf(editor, configId)
    assert.equal('sdkId' in reopened, false)
  })
})
