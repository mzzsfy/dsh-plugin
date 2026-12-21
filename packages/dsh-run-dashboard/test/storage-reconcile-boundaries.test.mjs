import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { noticeAreasOf } from '../src/client-list/notices.js'
import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const service = { configId: 'svc', label: '服务', command: 'node', args: ['server.js'] }
const personal = '{ "label":"服务", "type":"process", "command":"personal", "dependsOn":["prepare"], "presentation":{"echo":false} }'
const taskText = blocks => `{\r\n\t"version":"2.0.0",\r\n\t"tasks":[\r\n\t\t${blocks.join(',\r\n\t\t')}\r\n\t]\r\n}\r\n`

async function workspaceOf(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-reconcile-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = join(root, 'ws')
  const dataDir = join(root, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  const tasks = join(vscode, 'tasks.json')
  const ledger = join(vscode, 'dsh-tasks.json')
  // 先标记旧文件已检查，避免首次迁移的写回掩盖纯读对账的副作用。
  const migration = { completedAt: '2026-01-01T00:00:00.000Z', sourceFingerprint: null, globalIds: [] }
  await writeFile(ledger, JSON.stringify({ version: 1, migration, configs: [] }))
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const editor = createConfigEditor({ workspace, store, settings: () => settingsStore.read() })
  const create = configuration => editor.saveConfiguration({ mode: 'create', configuration })
  const disk = () => Promise.all([readFile(tasks), readFile(ledger)])
  return { tasks, ledger, editor, create, disk, read: () => store.read(workspace), scan: () => store.scan(workspace) }
}

async function withService(t) {
  const f = await workspaceOf(t)
  const saved = await f.create(service)
  assert.equal(saved.ok, true, saved.reason)
  const [projection, ledger] = await f.disk()
  return { ...f, task: JSON.parse(projection).tasks[0], book: JSON.parse(ledger) }
}

async function withRenamedCollisionTaskOrder(t, personalFirst) {
  const f = await withService(t)
  const original = JSON.stringify({ ...f.task, label: 'B' })
  const personalRenamed = personal.replace('"服务"', '"B"')
  const blocks = personalFirst ? [personalRenamed, original] : [original, personalRenamed]
  await writeFile(f.tasks, taskText(blocks))
  const before = await f.disk()
  const state = await f.read()
  assert.equal(state.ok, true, state.reason)
  assert.deepEqual(state.configs.map(c => [c.label, c.taskLabel]), personalFirst ? [['服务', '服务']] : [['B', 'B']])
  assert.deepEqual(state.unownedTasks, personalFirst ? ['B', 'B'] : ['B'])
  assert.deepEqual(await f.disk(), before)
  return { ...f, original, personalRenamed, before }
}

for (const personalFirst of [true, false]) {
  const title = personalFirst ? '[B:个人,B:原]' : '[B:原,B:个人]'
  test(`ACC-STORE-65 ${title} 旧名消失后保存：只更新已认领的首条，否则重建旧名`, async t => {
    const f = await withRenamedCollisionTaskOrder(t, personalFirst)
    const label = personalFirst ? '服务' : 'B'
    const saved = await f.editor.saveConfiguration({ mode: 'update', configuration: { ...service, label, command: 'node-next' } })
    const after = await f.disk()
    assert.equal(saved.ok, true, saved.reason)
    assert.ok(after[0].includes(Buffer.from(f.personalRenamed)), '个人任务原字节被修改或删除')
    if (personalFirst) assert.ok(after[0].includes(Buffer.from(f.original)))
    const tasks = parseTasksText(after[0].toString()).value.tasks
    assert.deepEqual(tasks.map(task => [task.label, task.command]), personalFirst
      ? [['B', 'personal'], ['B', 'node'], ['服务', 'node-next']]
      : [['B', 'node-next'], ['B', 'personal']])
    const [config] = JSON.parse(after[1]).configs
    assert.deepEqual([config.label, config.task.taskLabel], [label, label])
  })

  test(`ACC-STORE-65 ${title} 旧名消失后删除：个人任务原字节保留`, async t => {
    const f = await withRenamedCollisionTaskOrder(t, personalFirst)
    const deleted = await f.editor.deleteConfiguration({ configId: 'svc' })
    const after = await f.disk()
    assert.equal(deleted.ok, true, deleted.reason)
    assert.ok(after[0].includes(Buffer.from(f.personalRenamed)), '个人任务原字节被修改或删除')
    if (personalFirst) assert.deepEqual(after[0], f.before[0])
    else assert.deepEqual(parseTasksText(after[0].toString()).value.tasks, [JSON.parse(f.personalRenamed)])
    assert.deepEqual(JSON.parse(after[1]).configs, [])
  })
}

test('ACC-STORE-30 ACC-STORE-31 ACC-STORE-65 空账本不认领同名残留，按任务计数，拒绝同名新建且两文件不变', async t => {
  const f = await workspaceOf(t)
  await writeFile(f.tasks, taskText([personal, '{"label":"服务","type":"shell","command":"echo local"}']))
  const before = await f.disk()

  const state = await f.read()
  assert.equal(state.ok, true, state.reason)
  assert.deepEqual(state.configs, [])
  assert.deepEqual(state.unownedTasks, ['服务', '服务'])
  const counts = noticeAreasOf({ state }).find(area => area.key === 'count')
  assert.deepEqual(counts?.items.map(item => item.text), ['tasks.json 中有 2 个不属于任何运行配置的任务'])
  assert.deepEqual(await f.disk(), before)

  const result = await f.create(service)
  assert.deepEqual([result.ok, result.code, result.reason, result.parameter, result.label],
    [false, 'config/invalid', 'label-taken', 'label', '服务'])
  assert.deepEqual(await f.disk(), before)
})

test('ACC-STORE-65 ACC-STORE-31 同名时首条匹配：删除配置只移除首条，后面的用户任务逐字节保留', async t => {
  const f = await withService(t)
  await writeFile(f.tasks, taskText([JSON.stringify(f.task), personal]))
  const before = await f.disk()

  const state = await f.read()
  assert.equal(state.ok, true, state.reason)
  assert.deepEqual(state.configs.map(c => [c.configId, c.command]), [['svc', 'node']])
  assert.deepEqual(state.unownedTasks, ['服务'])
  assert.deepEqual(await f.disk(), before)

  const deleted = await f.editor.deleteConfiguration({ configId: 'svc' })
  const [projection, ledger] = await f.disk()
  assert.ok(projection.includes(Buffer.from(personal)), '用户任务块被修改或删除')
  if (!deleted.ok) assert.deepEqual([projection, ledger], before, '删除失败不得改动任一文件')
  assert.equal(deleted.ok, true, deleted.reason)
  assert.deepEqual(JSON.parse(ledger).configs, [])
  assert.deepEqual(parseTasksText(projection.toString()).value.tasks, [JSON.parse(personal)])
})

test('ACC-STORE-65 同名时首条不匹配：即使后面有匹配任务，也先报 label-collision 而不采纳用户命令', async t => {
  const f = await withService(t)
  await writeFile(f.tasks, taskText([personal, JSON.stringify(f.task)]))
  const before = await f.disk()

  const state = await f.read()
  assert.deepEqual(await f.disk(), before)
  assert.deepEqual([state.ok, state.corrupted, state.reason], [false, true, 'label-collision'],
    `读取结果：${JSON.stringify(state.configs?.map(c => [c.configId, c.command]))}`)
  const scan = await f.scan()
  assert.deepEqual([scan.ok, scan.corrupted, scan.reason], [false, true, 'label-collision'])
  const deleted = await f.editor.deleteConfiguration({ configId: 'svc' })
  assert.equal(deleted.reason, 'label-collision')
  assert.deepEqual(await f.disk(), before)
})

test('ACC-STORE-31 保存仅修改首条，保留同名和异名用户任务的命令、依赖和格式', async t => {
  const f = await withService(t)
  const other = personal.replace('服务', '自用')
  await writeFile(f.tasks, taskText([JSON.stringify(f.task), personal, other]))
  const updated = await f.editor.saveConfiguration({ mode: 'update', configuration: { ...service, command: 'node-next' } })
  assert.ok(updated.ok, updated.reason)
  const [projection] = await f.disk()
  assert.deepEqual(parseTasksText(projection.toString()).value.tasks.map(c => c.command), ['node-next', 'personal', 'personal'])
  assert.ok(projection.includes(Buffer.from(personal)))
  assert.ok(projection.includes(Buffer.from(other)))
})

test('ACC-STORE-64 旧名仍由原任务占用时，不认领用户复制的同内容异名任务，删除只带走原任务', async t => {
  const f = await withService(t)
  const copy = JSON.stringify({ ...f.task, label: '自用', presentation: { echo: true } })
  await writeFile(f.tasks, taskText([copy, JSON.stringify(f.task)]))
  const state = await f.read()
  assert.deepEqual(state.configs.map(c => c.label), ['服务'])
  assert.deepEqual(state.unownedTasks, ['自用'])
  assert.equal((await f.editor.deleteConfiguration({ configId: 'svc' })).ok, true)
  const [projection] = await f.disk()
  assert.ok(projection.includes(Buffer.from(copy)))
  assert.deepEqual(parseTasksText(projection.toString()).value.tasks, [JSON.parse(copy)])
})

for (const source of ['任务', '账本']) {
  test(`ACC-STORE-64 单改${source}名：读取不写盘，新建另一条配置时同步新名而不重建`, async t => {
    const f = await withService(t)
    if (source === '任务') {
      await writeFile(f.tasks, taskText([JSON.stringify({ ...f.task, label: '新服务' })]))
    } else {
      f.book.configs[0].label = '新服务'
      await writeFile(f.ledger, JSON.stringify(f.book))
    }
    const before = await f.disk()

    const state = await f.read()
    assert.equal(state.ok, true, state.reason)
    assert.equal(state.revision, f.book.txn.seq)
    assert.deepEqual(state.configs.map(c => [c.configId, c.label, c.command]), [['svc', '新服务', 'node']])
    assert.deepEqual(await f.disk(), before)

    const saved = await f.create({ configId: 'other', label: '其他', command: 'other' })
    const [projection, ledger] = await f.disk()
    const book = JSON.parse(ledger)
    const tasks = parseTasksText(projection.toString()).value.tasks
    assert.equal(saved.ok, true, saved.reason)
    assert.deepEqual({
      seq: book.txn.seq, revision: saved.revision,
      names: book.configs.map(c => [c.configId, c.label, c.task.taskLabel]),
      copy: [book.configs[0].task.command, book.configs[0].task.args],
      tasks: tasks.map(task => [task.label, task.command]),
      args: tasks[0].args,
      notes: state.notes.map(note => note.type), unowned: state.unownedTasks,
    }, {
      seq: f.book.txn.seq + 1, revision: f.book.txn.seq + 1,
      names: [['svc', '新服务', '新服务'], ['other', '其他', '其他']],
      copy: ['node', ['server.js']],
      tasks: [['新服务', 'node'], ['其他', 'other']],
      args: ['server.js'],
      notes: ['renamed'], unowned: [],
    })
  })
}
