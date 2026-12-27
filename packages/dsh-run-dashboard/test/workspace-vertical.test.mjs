import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore, digestsMatch } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

const success = result => {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-vslice-'))
  const workspace = join(root, 'ws')
  const dataDir = join(root, 'data')
  await mkdir(workspace)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore: store,
    spawnProcess: fakeSpawnProcess,
    resolveExecutable: async command => ({ ok: true, path: command }),
    loadWorkspace: ws => store.read(ws),
    scanWorkspace: ws => store.scan(ws),
  })
  t.after(async () => {
    await service.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  success(await service.init())
  const sdk = { sdkId: 'local-node', type: 'node', name: '本地 Node', binDir: dirname(process.execPath) }
  success(await service.runAction('sdk.save', { sdk }, {}))
  const config = {
    configId: 'api-server', label: 'API 服务', sdkId: sdk.sdkId,
    command: process.execPath, args: ['-e', 'console.log("workspace-ok")'],
  }
  success(await service.saveConfig({ configuration: config, workspace }))
  return { service, store, workspace, dataDir, config }
}

test('R-ENV 仅绑定实例的通用命令：真实保存后直接启动，日志可读且执行完成', async t => {
  const { service, workspace, dataDir, config } = await setup(t)
  const { runId } = success(await service.start({ configId: config.configId, workspace }))
  const deadline = Date.now() + 10_000
  while (service.recordOf(runId)?.state !== 'exited' && Date.now() < deadline) await delay(20)
  assert.equal(service.recordOf(runId)?.state, 'exited')
  assert.match(await readFile(logPathIn(dataDir, workspace, config.configId), 'utf8'), /workspace-ok/)
  success(await service.clear(runId))
})

test('R-CFG 保存后扫描与面板读取共享快照，两个文件的指纹与事务一致，读取不改盘', async t => {
  const { store, workspace, config } = await setup(t)
  const files = () => Promise.all(['tasks.json', 'dsh-tasks.json'].map(name => readFile(join(workspace, '.vscode', name), 'utf8')))
  const before = await files()
  for (const snapshot of [await store.scan(workspace), await store.read(workspace)]) {
    assert.equal(success(snapshot).configs.length, 1)
    const [row] = snapshot.configs
    assert.equal(row.runnable, true, JSON.stringify(row))
    assert.equal(row.sdkId, config.sdkId)
    assert.equal(row.sdkProfileId, undefined)
    assert.equal(row.command, process.execPath)
    assert.deepEqual(row.args, config.args)
  }
  assert.deepEqual(await files(), before)
  const [{ tasks }, ledger] = before.map(text => JSON.parse(text))
  assert.equal(tasks[0].label, config.label)
  assert.equal(ledger.configs[0].task.command, process.execPath)
  assert.equal(ledger.txn.state, 'committed')
  assert.equal(digestsMatch({ ledger, tasks }), true)
})
