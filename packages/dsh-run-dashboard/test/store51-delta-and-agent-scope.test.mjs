// ACC-STORE-51: 面板立即写盘失败时一并丢弃本次对账增量;
// 面板写盘认领到的改名就地更新受影响的行;
// Agent 配置动作以锁内新读到的账本为基准且只替换它自己那一条。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createService } from '../src/lib/service.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
const ledgerOf = (configs) => ({
  version: 1,
  txn: { seq: 1, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  migration: MIGRATED, retiredIds: [], groups: [], configs,
})
const diskConfig = (configId, label, args = []) => ({
  configId, label, task: { taskLabel: label, command: 'echo', args }, order: 0,
})
const processTask = (label, args = []) => ({ label, type: 'process', command: 'echo', args, options: {} })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store51-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  return { dir, workspace, dataDir }
}

test('ACC-STORE-51 面板写盘失败时本次对账增量一并丢弃;成功保存才落盘', async (t) => {
  const { workspace } = await fixture(t)
  // 账本里 c-b 的任务缺失:重建增量随下一次成功保存落盘
  const base = ledgerOf([diskConfig('c-a', 'A', ['a']), diskConfig('c-b', 'B', ['b'])])
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(base, null, 2)}
`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [processTask('A', ['a'])] }, null, 2)}
`, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  const opened = await editor.openEditor()
  assert.equal(opened.ok, true, JSON.stringify(opened))
  // 外部改 DSH 任务(与 c-a 的副本不一致) → 用打开的旧基准保存 → 外部修改被拦(写盘失败)
  const dshExternal = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
  dshExternal.tasks = dshExternal.tasks.map((task) => task.label === 'A' ? { ...task, args: ['CHANGED'] } : task)
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify(dshExternal, null, 2)}
`, 'utf8')
  const conflicted = await editor.saveConfiguration({ configuration: { configId: 'c-a', label: 'A', command: 'echo', args: ['a'] }, mode: 'update', base: opened.base, expectedRevision: opened.revision })
  assert.equal(conflicted.ok, false, JSON.stringify(conflicted))
  assert.equal(conflicted.code, 'config/externally-modified', JSON.stringify(conflicted))
  // 写盘失败 → 本次对账增量(重建 c-b 的任务)未落盘
  const tasksAfter = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
  assert.equal(tasksAfter.tasks.some((task) => task.label === 'B'), false, '写盘失败不落对账增量')
  // 之后成功保存:增量随保存一起落盘
  const fresh = await editor.openEditor()
  const saved = await editor.saveConfiguration({ configuration: { configId: 'c-a', label: 'A', command: 'echo', args: ['a'] }, mode: 'update', base: fresh.base, expectedRevision: fresh.revision })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const tasksFinal = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
  assert.equal(tasksFinal.tasks.some((task) => task.label === 'B'), true, '成功保存时对账增量一起落盘')
})

test('ACC-STORE-51 Agent 配置动作以锁内新读到的账本为基准且只替换它自己那一条', async (t) => {
  const { workspace, dataDir } = await fixture(t)
  const base = ledgerOf([diskConfig('c-a', 'A', ['a']), diskConfig('c-b', 'B', ['b'])])
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(base, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [processTask('A', ['a']), processTask('B', ['b'])] }, null, 2)}\n`, 'utf8')
  const settingsStore = { read: async () => ({ ok: true, settings: { targets: [], sdks: [] } }) }
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    settingsStore,
    workspaceStore,
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => { throw new Error('not used') },
  })
  await service.init()
  t.after(async () => { await service.shutdown().catch(() => {}) })
  // Agent 保存 c-a 的 label(只改它自己那一条)
  const saved = await service.saveConfig({ workspace, configuration: { configId: 'c-a', label: 'A-新', command: 'echo', args: ['a'] } })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const ledgerAfter = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  const byId = new Map(ledgerAfter.configs.map((c) => [c.configId, c]))
  assert.equal(byId.get('c-a').label, 'A-新', '被保存的那条更新')
  assert.equal(byId.get('c-b').label, 'B', '其它条原样保留(只替换自己那一条)')
  assert.equal(byId.get('c-b').task.args[0], 'b', '其它条内容不变')
})
