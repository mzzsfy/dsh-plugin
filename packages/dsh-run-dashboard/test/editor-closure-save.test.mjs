import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { applySaveFailure, editDraft, orderDrafts, reviewConflictForOverwrite, submitOverwrite, submitSave } from '../src/client-editor.js'
import { openedState, SAVE_ACTION } from '../src/editor-page.js'
import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { dropPlanOf } from '../src/client-list/drop.js'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { reduceSequence, visibleConfigRows } from '../src/model/list.js'
import { scanSelectableKeys, scanStatusText } from '../src/model/scan-view.js'

function success(value) {
  assert.equal(value.ok, true, JSON.stringify(value))
  return value
}

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-editor-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }))
  const store = createWorkspaceStore()
  const editor = createConfigEditor({ workspace, store })
  const create = (label, options) => editor.saveConfiguration({ mode: 'create', configuration: { label, command: 'python', ...options } }).then(success)
  const read = path => readFile(path, 'utf8').then(JSON.parse)
  const ledger = store.supplementPathOf(workspace)
  const tasks = store.tasksPathOf(workspace)
  const request = (path, init) => {
    const body = JSON.parse(init.body)
    if (path === '/editor/recheck') return editor.recheck(body)
    assert.equal(path, '/editor/save')
    return editor.saveConfiguration(body)
  }
  const open = async id => ({ ...openedState(success(await editor.openEditor())), mode: 'edit', selectedId: id })
  return { editor, create, request, open, read, ledger, tasks, workspace, scan: () => store.scan(workspace) }
}

const action = SAVE_ACTION.UPDATE
async function review(state, request) {
  const result = await submitSave({ state, request, action })
  assert.equal(result.failure?.kind, 'conflict', JSON.stringify(result))
  const reviewed = await reviewConflictForOverwrite({ state: applySaveFailure(state, result.failure), request, action })
  return success(reviewed).state
}

test('冲突后显式覆盖通用命令，清除外部新增的 SDK 类型、字段、启动前步骤', async t => {
  const { create, open, editor, request, read, ledger, tasks } = await fixture(t)
  const { configId } = await create('A')
  const state = editDraft(await open(configId), configId, { command: 'python', args: ['mine.py'] })
  const external = { sdkProfileId: 'node', sdkValues: { entry: 'external.js' }, hooks: [{ kind: 'script', command: 'external' }] }
  success(await editor.saveConfiguration({ configuration: { configId, ...external } }))
  const reviewed = await review(state, request)
  success(await submitOverwrite({ state: reviewed, request }))
  const [row] = (await read(ledger)).configs
  assert.deepEqual([row.task.command, row.task.args], ['python', ['mine.py']])
  assert.equal((await read(tasks)).tasks[0].command, 'python')
  for (const key of Object.keys(external)) assert.equal(Object.hasOwn(row, key), false, key)
})

test('拖动后其他配置被删除：A 仍在，复核后仅保存 A，不诱导另存且不重建 B', async t => {
  const { create, open, request, editor, read, ledger } = await fixture(t)
  const { configId: a } = await create('A')
  const { configId: b } = await create('B')
  const state = orderDrafts(editDraft(await open(a), a, { command: 'changed' }), [b, a])
  success(await editor.deleteConfiguration({ configId: b }))
  const reviewed = await review(state, request)
  success(await submitOverwrite({ state: reviewed, request }))
  assert.deepEqual((await read(ledger)).configs.map(row => [row.configId, row.task.command]), [[a, 'changed']])
})

test('拖动并保存后重新打开，配置按 order 而非账本书写顺序显示', async t => {
  const { create, open, request } = await fixture(t)
  const { configId: a } = await create('A')
  const { configId: b } = await create('B')
  const state = orderDrafts(await open(a), [b, a])
  success(await submitSave({ state, request, action }))
  assert.deepEqual([...(await open(a)).drafts.keys()], [b, a])
})

test('未建组仍可见，已有分组按去空格且不区分大小写归入，不改写原配置', () => {
  const configs = [{ configId: 'a', group: 'other', order: 0 }, { configId: 'b', group: ' dev ', order: 1 }]
  const groups = [{ name: 'Dev' }]
  const rows = visibleConfigRows(reduceSequence({ configs, groups }))
  assert.deepEqual(rows.map(row => row.configId), ['a', 'b'])
  assert.equal(rows[1].group, 'Dev')
  assert.equal(configs[1].group, ' dev ')
})

test('展示和整组拖动认同一组；非空组不能删除，移出最后一项后才可删除', async t => {
  const { create, workspace, scan, tasks, ledger } = await fixture(t)
  const { configId } = await create('A', { group: 'dev' })
  await create('B')
  const dataDir = join(workspace, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const service = createService({ dataDir, settingsStore, workspaceStore: createWorkspaceStore({ settingsStore }) })
  t.after(() => service.shutdown())
  await service.init()
  success(await service.createGroup({ workspace, name: 'Dev' }))
  const original = await readFile(tasks)
  const initial = success(await scan())
  const rows = visibleConfigRows(reduceSequence(initial))
  assert.equal(rows.find(row => row.configId === configId).group, 'Dev')
  const dragId = { kind: 'group', name: 'Dev' }
  const target = { zone: 'series', boundary: 'end' }
  const drag = success(dropPlanOf({ ...initial, dragId, target }))
  const before = await readFile(ledger)
  const removed = await service.removeGroup({ workspace, name: 'Dev' })
  assert.deepEqual([drag.orders.map(item => item.configId), drag.groups, removed.reason], [[configId], [], 'group-not-empty'])
  assert.deepEqual(await readFile(ledger), before)
  success(await service.reorderConfigs({ workspace, orders: drag.orders }))
  const moved = success(await scan())
  assert.equal(visibleConfigRows(reduceSequence(moved)).at(-1).configId, configId)
  assert.equal((await service.removeGroup({ workspace, name: ' DEV ' })).reason, 'group-not-empty')
  const out = success(dropPlanOf({ ...moved, dragId: { kind: 'config', configId }, target }))
  assert.deepEqual(out.configs, [{ configId, group: null }])
  const [order] = out.orders
  success(await service.reorderConfigs({ workspace, orders: [{ ...order, group: null }] }))
  assert.equal((await scan()).groups[0].lastOrder, drag.orders[0].order)
  success(await service.removeGroup({ workspace, name: 'dev' }))
  assert.deepEqual((await scan()).groups, [])
  assert.deepEqual(await readFile(tasks), original)
})

test('扫描与复制共用候选上限，耗尽时禁选且不可批量添加', async t => {
  const { create, workspace, read, tasks, editor } = await fixture(t)
  const label = 'Node.js: dev'
  const { configId } = await create(label)
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'node index' } }))
  const projection = await read(tasks)
  for (let i = 1; i <= 100; i++) projection.tasks.push({ label: i === 1 ? `${label} 副本` : `${label} 副本 ${i}`, type: 'shell', command: 'mine' })
  await writeFile(tasks, JSON.stringify(projection))
  const result = success(await editor.scanProjects())
  assert.deepEqual(scanSelectableKeys(result), [])
  assert.match(scanStatusText(result, 0), /重名|名称.*占用/)
  assert.equal((await editor.importScan({ keys: [result.suggestions[0].key] })).reason, 'label-taken')
  assert.equal((await editor.duplicateConfiguration({ configId })).reason, 'label-taken')
  assert.deepEqual(await read(tasks), projection)
})

test('就绪条件只写账本：部分更新保留模板、步骤与就绪条件，复制后可单独清除', async t => {
  const { create, open, editor, read, tasks, ledger, scan } = await fixture(t)
  const readiness = { kind: 'tcp', port: 23000, timeoutMs: 5000 }
  const steps = { sdkProfileId: 'node', sdkValues: { entry: 'svc.js' }, hooks: [{ kind: 'script', command: 'setup' }] }
  const { configId } = await create('svc', { ...steps, readiness })
  const updated = success(await editor.saveConfiguration({ configuration: { configId, hidden: true } }))
  const copy = success(await editor.duplicateConfiguration({ configId, expectedRevision: updated.revision }))
  assert.deepEqual((await open(configId)).drafts.get(configId).readiness, readiness)
  assert.deepEqual((await scan()).configs.map(row => row.readiness), [readiness, readiness])
  assert.deepEqual(copy.config.readiness, readiness)
  assert.ok((await read(tasks)).tasks.every(task => !Object.hasOwn(task, 'readiness')))
  success(await editor.saveConfiguration({ configuration: { configId, readiness: null } }))
  const [original, duplicate] = (await read(ledger)).configs
  assert.equal(Object.hasOwn(original, 'readiness'), false)
  assert.deepEqual(duplicate.readiness, readiness)
  for (const [key, value] of Object.entries(steps)) assert.deepEqual(original[key], value)
})

test('外部仅改就绪条件：陈旧版本拒绝，复核后可显式清除', async t => {
  const { create, open, editor, request, ledger, read } = await fixture(t)
  const { configId, revision } = await create('A')
  const state = editDraft(await open(configId), configId, { args: ['mine'] })
  const disk = await read(ledger)
  disk.configs[0].readiness = { kind: 'log', text: 'ok' }
  await writeFile(ledger, JSON.stringify(disk))
  assert.equal((await editor.deleteConfiguration({ configId, expectedRevision: revision })).code, 'config/conflict')
  const reviewed = await review(state, request)
  success(await submitOverwrite({ state: reviewed, request }))
  assert.equal(Object.hasOwn((await read(ledger)).configs[0], 'readiness'), false)
})

test('非法就绪配置：输入失败返回字段，手改坏账本时拒绝载入', async t => {
  const { create, editor, ledger, read, scan } = await fixture(t)
  const { configId } = await create('A')
  const before = await read(ledger)
  const readiness = { kind: 'http', url: 'https://example.test' }
  const result = await editor.saveConfiguration({ configuration: { configId, readiness } })
  assert.equal(result.code, 'config/invalid')
  assert.equal(result.parameter, 'readiness.url')
  assert.deepEqual(await read(ledger), before)
  before.configs[0].readiness = readiness
  await writeFile(ledger, JSON.stringify(before))
  assert.equal((await scan()).reason, 'shape-invalid')
})
