import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

for (const action of ['read', 'scan', 'write']) {
  test(`ACC-STORE-65 ${action} 同名任务首条不匹配：拒绝认领且不写盘`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-rd-boundary-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    const workspace = join(root, 'workspace')
    const dataDir = join(root, 'data')
    const vscode = join(workspace, '.vscode')
    await mkdir(vscode, { recursive: true })
    await mkdir(dataDir)
    const ledger = join(vscode, 'dsh-tasks.json')
    const projection = join(vscode, 'tasks.json')
    const settings = join(dataDir, 'settings.json')
    const config = { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'node' }, order: 0 }
    const tasks = ['personal', 'node'].map(command => ({ label: 'A', type: 'process', command }))
    await writeFile(ledger, JSON.stringify({ version: 1, configs: [config] }) + '\r\n')
    await writeFile(projection, JSON.stringify({ version: '2.0.0', tasks }) + '\r\n')
    await writeFile(settings, '{"version":1,"targets":[],"sdks":[]}\r\n')
    const snapshot = () => Promise.all([ledger, projection, settings].map(path => readFile(path)))
    const before = await snapshot()
    const store = createWorkspaceStore({ settingsStore: createSettingsStore({ dataDir }) })

    const result = action === 'write'
      ? await store.write(workspace, () => assert.fail('不得进入写回调'))
      : await store[action](workspace)

    assert.deepEqual([result.ok, result.corrupted, result.reason], [false, true, 'label-collision'])
    assert.deepEqual(await snapshot(), before)
  })
}
