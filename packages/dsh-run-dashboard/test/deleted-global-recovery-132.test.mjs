import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createSettingsStore, emptySettings, settingsPathOf } from '../src/lib/settings.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

test('目标身份记录损坏时拒绝写入；工作区读取与扫描都保留不可运行的配置', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-target-identity-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const settingsStore = createSettingsStore({ dataDir: dir })
  const raw = JSON.stringify({ ...emptySettings(), retiredTargetKeys: { invalid: 'invalid' } })
  await writeFile(settingsPathOf(dir), raw)
  assert.deepEqual(await settingsStore.setLogMemory(8), { ok: false, reason: 'settings-corrupted' })
  const workspace = join(dir, 'workspace')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'kept', type: 'process', command: 'echo' }],
  }))
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1, configs: [{ configId: 'c1', label: 'kept', task: { taskLabel: 'kept', command: 'echo' }, order: 0, targetId: 'missing-target' }],
  }))
  const store = createWorkspaceStore({ settingsStore })
  for (const snapshot of [await store.read(workspace), await store.scan(workspace)]) {
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot))
    assert.equal(snapshot.settingsCorrupted, true)
    assert.equal(snapshot.configs[0].runnable, false)
    assert.equal(snapshot.configs[0].reason, 'settings-corrupted')
  }
  assert.equal(await readFile(settingsPathOf(dir), 'utf8'), raw)
})

test('R-ENV 仅配置直绑实例时也需确认，删除后读、扫不改绑，显式恢复才可运行', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deleted-service-'))
  const workspace = join(dir, 'workspace')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ settingsStore })
  const service = createService({ dataDir, settingsStore, workspaceStore: store, loadWorkspace: ws => store.read(ws) })
  t.after(async () => {
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal((await service.init()).ok, true)
  const sdkId = 'node-a'
  const sdk = { sdkId, type: 'node', name: '甲', binDir: dirname(process.execPath) }
  assert.equal((await service.runAction('sdk.save', { sdk }, {})).ok, true)
  const configuration = { label: '全局工具', sdkId, command: 'node', args: ['--version'] }
  const saved = await service.runAction('config.save', { configuration }, { workspace })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const before = await readFile(settingsPathOf(dataDir), 'utf8')
  const first = await service.runAction('sdk.delete', { sdkId }, {})
  assert.equal(first.ok, false)
  assert.equal(first.reason, 'sdk-in-use')
  assert.deepEqual(first.references, [])
  assert.equal(await readFile(settingsPathOf(dataDir), 'utf8'), before)
  assert.equal((await service.runAction('sdk.delete', { sdkId, force: true }, {})).ok, true)
  for (const snapshot of [await store.read(workspace), await store.scan(workspace)]) {
    assert.equal(snapshot.configs[0].sdkId, sdkId)
    assert.equal(snapshot.configs[0].reason, 'sdk-unavailable')
    assert.equal(snapshot.configs[0].runnable, false)
  }
  assert.deepEqual((await settingsStore.read()).settings.sdks, [])
  assert.equal((await service.runAction('sdk.save', { sdk }, {})).ok, true)
  assert.equal((await store.read(workspace)).configs[0].runnable, true)
})
