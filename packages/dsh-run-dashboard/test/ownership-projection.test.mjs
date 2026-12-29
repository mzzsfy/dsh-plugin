import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { diffSnapshot } from '../src/editor-util.js'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const personal = '{"label":"personal","type":"process","command":"npm","args":["run","dev"],"dependsOn":["prepare"]}'
const original = `\uFEFF{\r\n\t"version":"2.0.0",\r\n\t"tasks":[\r\n\t\t// 手写\r\n\t\t${personal},\r\n\t]\r\n}\r\n`

async function workspaceOf(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-ownership-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(join(workspace, '.vscode'))
  const store = createWorkspaceStore()
  const editor = createConfigEditor({ workspace, store })
  const tasks = store.tasksPathOf(workspace)
  const ledger = store.supplementPathOf(workspace)
  const read = path => readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  const disk = () => Promise.all([read(tasks), read(ledger)])
  const scan = () => store.scan(workspace)
  return { workspace, store, editor, tasks, ledger, disk, scan }
}

async function imported(t) {
  const fixture = await workspaceOf(t)
  const { workspace, tasks, editor } = fixture
  await writeFile(tasks, original)
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'node app.js' } }))
  const { suggestions } = await editor.scanProjects()
  const result = await editor.importScan({ keys: [suggestions.find(item => item.label === 'Node.js: dev').key] })
  assert.equal(result.added, 1, JSON.stringify(result))
  return { ...fixture, configId: result.configIds[0], expectedRevision: result.revision }
}

test('手写 CRLF 文件追加同命令配置：保留 BOM、注释、缩进、尾逗号和换行', async t => {
  const { disk } = await imported(t)
  const [text] = await disk()
  assert.ok(text.startsWith(original.slice(0, original.indexOf(',\r\n\t]'))))
  assert.doesNotMatch(text, /(?<!\r)\n/)
  assert.ok(text.includes('\r\n\t\t{\r\n\t\t\t"label": "Node.js: dev"'))
  assert.ok(text.endsWith(',\r\n\t]\r\n}\r\n'))
})

test('原名消失：旧版本删除冲突，重新读取仍按原名提示，确认删除不改手写文件', async t => {
  const { tasks, disk, scan, editor, configId, expectedRevision } = await imported(t)
  await writeFile(tasks, original)
  const before = await disk()
  const stale = await editor.deleteConfiguration({ configId, expectedRevision })
  assert.equal(stale.code, 'config/conflict', JSON.stringify(stale))
  assert.deepEqual(await disk(), before)
  const read = await scan()
  assert.deepEqual(read.configs.map(item => [item.label, item.taskLabel]), [['Node.js: dev', 'Node.js: dev']])
  assert.deepEqual(read.unownedTasks, ['personal'])
  assert.deepEqual(read.notes, [{ type: 'rebuilt', configId, label: 'Node.js: dev' }])
  assert.ok(Number.isSafeInteger(read.agentRevision))
  const deleted = await editor.deleteConfiguration({ configId, expectedRevision: read.agentRevision })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  assert.equal((await disk())[0], original)
})

test('删除缺失投影的配置：邻项保留旧定位键，随后保存才原位改名并保留扩展', async t => {
  const { editor, tasks, ledger, disk, scan } = await workspaceOf(t)
  for (const [configId, label] of [['a', 'A'], ['b', 'B']]) {
    const created = await editor.saveConfiguration({ mode: 'create', configuration: { configId, label, command: 'node' } })
    assert.equal(created.ok, true, created.reason)
  }
  const [projection, book] = await disk()
  const data = parseTasksText(projection).value
  data.tasks.shift()
  data.tasks[0].presentation = { reveal: 'silent' }
  const before = JSON.stringify(data)
  await writeFile(tasks, before)
  const changed = JSON.parse(book)
  changed.configs[1].label = 'C'
  await writeFile(ledger, JSON.stringify(changed))
  const rename = { type: 'renamed', configId: 'b', from: 'B', to: 'C' }
  const read = await scan()
  assert.deepEqual(read.notes, [{ type: 'rebuilt', configId: 'a', label: 'A' }, rename])

  const deleted = await editor.deleteConfiguration({ configId: 'a', expectedRevision: read.agentRevision })
  assert.equal(deleted.ok, true, deleted.reason)
  const [untouched, remaining] = await disk()
  assert.equal(untouched, before)
  assert.deepEqual(JSON.parse(remaining).configs, [changed.configs[1]])
  const pending = await scan()
  assert.deepEqual(pending.notes, [rename])
  assert.deepEqual(pending.unownedTasks, [])

  const saved = await editor.saveConfiguration({ configuration: { configId: 'b', hidden: true }, expectedRevision: pending.agentRevision })
  assert.equal(saved.ok, true, saved.reason)
  assert.deepEqual(saved.appended, [])
  const [synced, committed] = await disk()
  assert.deepEqual(parseTasksText(synced).value.tasks, [{ ...data.tasks[0], label: 'C' }])
  assert.equal(JSON.parse(committed).configs[0].task.taskLabel, 'C')
})

test('原名缺失时账本提交、复制、新建均不重建，保存原配置才按原名追加', async t => {
  const { tasks, disk, scan, workspace, store, editor, configId } = await imported(t)
  await writeFile(tasks, original)
  assert.equal((await store.write(workspace, snapshot => ({ ledger: snapshot.ledger }))).ok, true)
  assert.equal(JSON.parse((await disk())[1]).configs[0].task.taskLabel, 'Node.js: dev')
  assert.equal((await editor.duplicateConfiguration({ configId })).ok, true)
  assert.equal((await editor.saveConfiguration({ mode: 'create', configuration: { label: 'A', command: 'test' } })).ok, true)
  assert.deepEqual((await scan()).notes, [{ type: 'rebuilt', configId, label: 'Node.js: dev' }])
  assert.equal((await editor.saveConfiguration({ configuration: { configId, args: ['run', 'mine'] } })).ok, true)
  const [text] = await disk()
  assert.ok(text.includes(personal))
  const list = parseTasksText(text).value.tasks
  assert.deepEqual(list.map(task => task.label), ['personal', 'Node.js: dev 副本', 'A', 'Node.js: dev'])
  assert.deepEqual(list.at(-1).args, ['run', 'mine'])
  assert.deepEqual(JSON.parse((await disk())[1]).configs.find(item => item.configId === configId).sdkValues,
    { projectTool: 'npm', projectArgs: ['run', 'mine'] })
})

for (const change of ['外改命令', '同名替换', '外改账本', '删除任务文件', '删除账本']) {
  test(`自读取后${change}：更新、复制、删除均拒绝陈旧版本，两文件不动`, async t => {
    const { tasks, ledger, disk, configId, editor, expectedRevision } = await imported(t)
    const [projection, book] = await disk()
    const data = parseTasksText(projection).value
    if (change === '删除任务文件') await rm(tasks)
    else if (change === '删除账本') await rm(ledger)
    else if (change === '外改账本') {
      const parsed = JSON.parse(book)
      parsed.configs[0].group = 'external'
      await writeFile(ledger, JSON.stringify(parsed))
    } else {
      if (change === '外改命令') data.tasks[1].command = 'mine'
      else data.tasks[1].type = 'shell'
      await writeFile(tasks, JSON.stringify(data))
    }
    const before = await disk()
    const requests = [
      () => editor.saveConfiguration({ configuration: { configId, command: 'other', group: 'new' }, expectedRevision }),
      () => editor.duplicateConfiguration({ configId, expectedRevision }),
      () => editor.deleteConfiguration({ configId, expectedRevision }),
    ]
    for (const call of requests) {
      const result = await call()
      assert.equal(result.code, 'config/conflict', JSON.stringify(result))
      assert.deepEqual(await disk(), before)
    }
  })
}

test('二次外改后旧扫描失效，最新扫描可提交，回执版本仍可用于下一笔', async t => {
  const { tasks, disk, scan, configId, editor } = await imported(t)
  const data = parseTasksText((await disk())[0]).value
  const change = async command => {
    data.tasks[1].command = command
    await writeFile(tasks, JSON.stringify(data))
    return (await scan()).agentRevision
  }
  const first = await change('pnpm')
  const second = await change('yarn')
  assert.notEqual(second, first)
  const save = expectedRevision => editor.saveConfiguration({ configuration: { configId, hidden: true }, expectedRevision })
  assert.equal((await save(first)).code, 'config/conflict')
  const committed = await save(second)
  assert.equal(committed.config.command, 'yarn')
  assert.equal(committed.config.sdkValues.projectTool, 'yarn')
  assert.equal((await scan()).agentRevision, committed.revision)
  assert.equal((await editor.deleteConfiguration({ configId, expectedRevision: committed.revision })).ok, true)
})

for (const [field, patch] of Object.entries({ type: { type: 'shell' }, dependsOn: { dependsOn: ['prep'] }, options: { options: { shell: { executable: 'other' } } } })) {
  for (const action of ['保存', '删除']) {
    test(`打开后外改 ${field}：陈旧基准${action}被拒绝，两文件不动`, async t => {
      const { editor, tasks, disk, configId } = await imported(t)
      const { base } = await editor.openEditor()
      const data = parseTasksText((await disk())[0]).value
      Object.assign(data.tasks[1], patch)
      await writeFile(tasks, JSON.stringify(data))
      const before = await disk()
      const result = action === '保存'
        ? await editor.saveConfiguration({ base, configuration: { configId, hidden: true } })
        : await editor.deleteConfiguration({ base, configId })
      assert.equal(result.code, 'config/externally-modified')
      assert.deepEqual(await disk(), before)
    })
  }
}

test('覆盖复核后再改受管扩展字段：仍拒绝覆盖，邻项与事务不变', async t => {
  const { editor, tasks, disk, configId } = await imported(t)
  const { base } = await editor.openEditor()
  const data = parseTasksText((await disk())[0]).value
  data.tasks[1].command = 'current'
  await writeFile(tasks, JSON.stringify(data))
  const review = await editor.recheck({ base })
  assert.equal(review.changed, true)
  data.tasks[1].dependsOn = ['prep']
  await writeFile(tasks, JSON.stringify(data))
  const before = await disk()
  const result = await editor.saveConfiguration({ base: review, overwrite: true, configuration: { configId, hidden: true } })
  assert.equal(result.code, 'config/externally-modified')
  assert.deepEqual(await disk(), before)
})

test('同名同命令手写项交换次序：双版本均失效，重读仍不授权歧义写入', async t => {
  const { editor, disk, scan, tasks, configId } = await imported(t)
  const data = parseTasksText((await disk())[0]).value
  const [user, managed] = data.tasks
  const handwritten = { ...managed, detail: 'handwritten' }
  const writeTasks = list => writeFile(tasks, JSON.stringify({ ...data, tasks: list }))
  await writeTasks([managed, user, handwritten])
  const { base } = await editor.openEditor()
  const { agentRevision } = await scan()
  await writeTasks([user, managed, handwritten])
  assert.equal(diffSnapshot(base, (await editor.openEditor()).base).changed, false)
  assert.equal((await scan()).agentRevision, agentRevision)
  await writeTasks([user, handwritten, managed])
  const before = await disk()
  const current = await editor.openEditor()
  const latest = await scan()
  assert.equal(diffSnapshot(base, current.base).changed, true)
  assert.notEqual(latest.agentRevision, agentRevision)
  for (const [input, code] of [
    [{ base }, 'config/externally-modified'], [{ expectedRevision: agentRevision }, 'config/conflict'],
    [{ base: current.base }, 'config/conflict'], [{ expectedRevision: latest.agentRevision }, 'config/conflict'],
  ]) {
    const saved = await editor.saveConfiguration({ ...input, configuration: { configId, hidden: true } })
    assert.equal(saved.code, code)
    assert.deepEqual(await disk(), before)
    const deleted = await editor.deleteConfiguration({ ...input, configId })
    assert.equal(deleted.code, code)
    assert.deepEqual(await disk(), before)
  }
})
