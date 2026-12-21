import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createSettingsStore, readSettings, settingsPathOf, targetIdOf, retiredGlobalIdsOf } from '../src/lib/settings.mjs'
import { migrateWorkspace } from '../src/lib/migration.mjs'
import { randomUUID } from 'node:crypto'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

test('删除全局条目后再遇到迁移的缺项，不自动恢复同 ID', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deleted-global-132-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'workspace')
  await mkdir(dataDir, { recursive: true })
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const sdkId = `sdk-${randomUUID().replaceAll('-', '')}`
  const targetId = targetIdOf('local', { sdkId })
  const binDir = join(dir, 'tools')
  await settingsStore.upsertSdks([{ sdkId, type: 'generic', name: 'removed-sdk', binDir }])
  await settingsStore.upsertTargets([{ targetId, type: 'local', sdkId, name: 'removed-target' }])
  await settingsStore.removeTarget(targetId)
  await settingsStore.removeSdk(sdkId)
  assert.equal((await readSettings(dataDir)).settings.targets.some((entry) => entry.targetId === targetId), false)
  assert.equal((await readSettings(dataDir)).settings.sdks.some((entry) => entry.sdkId === sdkId), false)
  const legacy = join(workspace, '.dsh', 'run', 'configs.json')
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await writeFile(legacy, JSON.stringify({ version: '1', configurations: [{ id: 'c', name: 'service', run: { command: 'echo', args: ['ok'] }, sdkId }] }))
  const pool = join(dataDir, 'run', 'runtimes.json')
  await mkdir(join(dataDir, 'run'), { recursive: true })
  await writeFile(pool, JSON.stringify({ node: [{ id: 'deleted-runtime', path: binDir }] }))
  await writeFile(legacy, JSON.stringify({ version: '1', configurations: [{ id: 'c', name: 'service', runtime: 'deleted-runtime', run: { command: 'echo', args: ['ok'] } }] }))
  const result = await migrateWorkspace({ workspace, dataDir, settingsStore, runtimePoolPath: pool })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal((await readSettings(dataDir)).settings.sdks.some((entry) => entry.sdkId === sdkId), false, '删除的 SDK 不能由迁移再次创建')
  assert.equal((await readSettings(dataDir)).settings.targets.some((entry) => entry.targetId === targetId), false, '删除的目标不能由迁移再次创建')
  assert.deepEqual(retiredGlobalIdsOf((await readSettings(dataDir)).settings).filter((id) => id === sdkId || id === targetId).sort(), [targetId, sdkId].sort())
  const readmitted = await settingsStore.ensureEntries({
    sdks: [{ sdkId, type: 'generic', name: 'removed-sdk', binDir }],
    targets: [{ type: 'local', sdkId, name: 'removed-target' }],
  })
  assert.equal(readmitted.ok, true, JSON.stringify(readmitted))
  const retry = await settingsStore.ensureEntries({
    sdks: [{ sdkId, type: 'generic', name: 'removed-sdk', binDir }],
  })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  const current = (await readSettings(dataDir)).settings
  assert.equal(current.sdks.some((entry) => entry.sdkId === sdkId), false, '迁移候选不能复活删除的 SDK ID')
  assert.equal(current.targets.some((entry) => entry.targetId === targetId), false, '迁移候选不能复活删除的目标 ID')
  assert.equal((await readSettings(dataDir)).settings.sdks.some((entry) => entry.sdkId === sdkId), false, '再次迁移也不能使同 ID 复活')
})

test('同一次设置落盘登记退役，退役字段损坏时不自动补建', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-retired-settings-132-'))
  const dataDir = join(dir, 'data')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const binDir = join(dir, 'native-tool')
  await settingsStore.upsertSdks([{ sdkId: 'sdk-old', type: 'generic', binDir, name: 'old' }])
  assert.equal((await settingsStore.removeSdk('sdk-old')).ok, true)
  const saved = JSON.parse(await readFile(settingsPathOf(dataDir), 'utf8'))
  assert.equal(saved.sdks.length, 0)
  assert.equal(saved.retiredGlobalIds.includes('sdk-old'), true, '删除回执完成时退役同盘生效')
  await writeFile(settingsPathOf(dataDir), JSON.stringify({ ...saved, retiredGlobalIds: { old: 'sdk-old' } }))
  const broken = await settingsStore.ensureEntries({ sdks: [{ sdkId: 'sdk-old', type: 'generic', binDir }] })
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'settings-corrupted')
  const workspace = join(dir, 'workspace')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0',
    tasks: [{ label: 'kept', type: 'process', command: 'echo' }],
  }))
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1,
    configs: [{ configId: 'c1', label: 'kept', task: { taskLabel: 'kept', command: 'echo' }, order: 0, targetId: 'missing-target' }],
  }))
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const read = await workspaceStore.read(workspace)
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.settingsCorrupted, true)
  assert.equal(read.configs[0].runnable, false)
  assert.equal(read.configs[0].reason, 'settings-corrupted')
  const scan = await workspaceStore.scan(workspace)
  assert.equal(scan.ok, true, JSON.stringify(scan))
  assert.equal(scan.settingsCorrupted, true)
  assert.equal(scan.configs[0].runnable, false)
  assert.equal(scan.configs[0].reason, 'settings-corrupted')
  assert.equal((await readSettings(dataDir)).reason, 'settings-corrupted')
})

test('删除全局设置后的普通 SDK 与执行目标不复活，显式保存可重新建立', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deleted-service-132-'))
  const binDir = dirname(process.execPath)
  const dataDir = join(dir, 'data')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const service = createService({ dataDir, settingsStore, loadWorkspace: async () => ({ ok: false, reason: 'workspace-unavailable' }), scanWorkspace: async () => ({ ok: false, reason: 'workspace-unavailable' }) })
  t.after(() => service.shutdown())
  assert.equal((await service.init()).ok, true)
  const sdkId = 'node-a'
  const explicit = await service.runAction('sdk.save', { sdk: { sdkId, type: 'generic', name: '甲', binDir, isDefault: true } }, {})
  assert.equal(explicit.ok, true, JSON.stringify(explicit))
  assert.equal(explicit.sdkId, sdkId)
  assert.equal((await service.runAction('sdk.save', { sdk: { sdkId, type: 'node', name: '甲', binDir, isDefault: true } }, {})).ok, true)
  const target = await service.runAction('target.save', { target: { type: 'local', name: '甲目标', sdkId } }, {})
  assert.equal(target.ok, true, JSON.stringify(target))
  const targetId = target.targetIds[0]
  assert.equal((await service.runAction('sdk.delete', { sdkId, force: true }, {})).ok, true)
  const candidate = await settingsStore.ensureEntries({ sdks: [{ sdkId, type: 'node', binDir, isDefault: true }], targets: [{ type: 'local', sdkId }] })
  assert.equal(candidate.ok, true, JSON.stringify(candidate))
  assert.equal((await readSettings(dataDir)).settings.sdks.some((entry) => entry.sdkId === sdkId), false, '普通路径不重生被删 SDK')
  const marked = await settingsStore.read()
  assert.equal(marked.settings.targets.find((entry) => entry.targetId === targetId).sdkId, sdkId, '删 SDK 后原目标绑定保持不回落')
  assert.equal((await service.runAction('target.delete', { targetId }, {})).ok, true)
  assert.equal((await settingsStore.ensureEntries({ targets: [{ type: 'local', sdkId }] })).ok, true)
  assert.equal((await readSettings(dataDir)).settings.targets.some((entry) => entry.targetId === targetId), false, '普通路径不重生被删目标')
  const back = await service.runAction('sdk.save', { sdk: { sdkId, type: 'generic', name: '甲', binDir } }, {})
  assert.equal(back.ok, true, JSON.stringify(back))
  assert.equal(back.sdkId, sdkId)
  const retry = await service.runAction('target.save', { target: { type: 'local', name: '甲目标', sdkId } }, {})
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.deepEqual(retry.targetIds, [targetId], '原生解析同一路径及 SDK 则目标哈希沿用')
  assert.equal((await readSettings(dataDir)).settings.targets.some((entry) => entry.targetId === targetId), true, '显式保存能再次建立同目标 ID')
})
