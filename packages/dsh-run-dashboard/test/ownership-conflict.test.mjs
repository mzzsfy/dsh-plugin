import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const personal = { label: 'a', type: 'shell', command: 'personal', detail: 'mine' }

async function fixture(t, replaceA, options) {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-owner-conflict-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }))
  const store = createWorkspaceStore(options)
  const editor = createConfigEditor({ workspace, store })
  for (const [label, command] of [['a', 'old'], ['b', 'independent']]) {
    const created = await editor.saveConfiguration({ mode: 'create', configuration: { configId: label, label, command } })
    assert.equal(created.ok, true, JSON.stringify(created))
  }
  const tasks = store.tasksPathOf(workspace)
  const disk = () => Promise.all([readFile(tasks), readFile(store.supplementPathOf(workspace))])
  const data = JSON.parse(await readFile(tasks, 'utf8'))
  data.tasks = data.tasks.flatMap(task => task.label === 'a' ? replaceA(task) : task)
  await writeFile(tasks, JSON.stringify(data))
  const scan = () => store.scan(workspace)
  const before = await disk()
  const latest = await scan()
  assert.equal(latest.ok, true, latest.reason)
  assert.ok(Number.isSafeInteger(latest.agentRevision))
  const save = (configId, command) => editor.saveConfiguration({ configuration: { configId, command }, expectedRevision: latest.agentRevision })
  const remove = () => editor.deleteConfiguration({ configId: 'a', expectedRevision: latest.agentRevision })
  const write = fn => store.write(workspace, fn)
  return { workspace, editor, disk, scan, before, latest, save, remove, write, ledger: store.supplementPathOf(workspace) }
}

test('候选与同名后续手写任务的摘要相同：拒绝更新且两文件不变，仍可保存另一配置并删除原配置', async t => {
  const other = { label: 'a', type: 'process', command: 'other', detail: 'mine' }
  const { editor, disk, before, latest, save } = await fixture(t, task => [task, other])
  assert.deepEqual(latest.unownedTasks, ['a'])
  const result = await save('a', 'other')
  assert.deepEqual([result.ok, result.code, result.reason], [false, 'config/conflict', 'taskLabel-mismatch'])
  assert.deepEqual(await disk(), before)

  const saved = await save('b', 'next')
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const deleted = await editor.deleteConfiguration({ configId: 'a', expectedRevision: saved.revision })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  const [text] = await disk()
  assert.deepEqual(JSON.parse(text).tasks.filter(task => task.label === 'a'), [other])
})

test('已有同名同摘要歧义只拦相关配置，不阻止另一配置独立保存', async t => {
  const { disk, before, save } = await fixture(t, task => [task, { ...task, detail: 'mine' }])
  const saved = await save('b', 'next')
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const [text] = await disk()
  const tasksA = raw => JSON.parse(raw).tasks.filter(task => task.label === 'a')
  assert.deepEqual(tasksA(text), tasksA(before[0]))
  assert.equal(JSON.parse(text).tasks.find(task => task.label === 'b').command, 'next')
})

test('歧义项有账本改名待同步：保存邻项不自动改写首条，也不提前推进定位键', async t => {
  const { editor, disk, scan, before, ledger } = await fixture(t, task => [task, { ...task, detail: 'mine' }])
  const original = JSON.parse(before[1])
  original.configs[0].label = 'renamed'
  await writeFile(ledger, JSON.stringify(original))
  const { agentRevision } = await scan()
  const result = await editor.saveConfiguration({ configuration: { configId: 'b', command: 'next' }, expectedRevision: agentRevision })
  assert.equal(result.ok, true, JSON.stringify(result))
  const [text, book] = await disk()
  assert.deepEqual(JSON.parse(text).tasks.slice(0, 2), JSON.parse(before[0]).tasks.slice(0, 2))
  assert.deepEqual(JSON.parse(book).configs[0], original.configs[0])
})

test('唯一 process 外改命令并重复声明依赖：保存邻项时采纳新命令并清理依赖', async t => {
  const { disk, save } = await fixture(t, task => [{ ...task, command: 'external', dependsOn: ['helper'] }])
  const result = await save('b', 'next')
  assert.equal(result.ok, true, JSON.stringify(result))
  const [text, book] = await disk()
  const [task] = JSON.parse(text).tasks
  assert.equal(task.command, 'external')
  assert.equal(Object.hasOwn(task, 'dependsOn'), false)
  assert.equal(JSON.parse(book).configs[0].task.command, 'external')
})

for (const action of ['保存', '覆盖', '复制', '删除', '导入']) {
  test(`同名同摘要的首条带依赖：${action}其他配置保留歧义组的原文`, async t => {
    const { workspace, editor, disk, before, latest } = await fixture(t, task => [
      { ...task, dependsOn: ['helper'], detail: 'personal' }, task,
    ])
    const selection = { configId: 'b', expectedRevision: latest.agentRevision }
    const configuration = { configId: 'b', command: 'next' }
    const actions = {
      保存: () => editor.saveConfiguration({ configuration, expectedRevision: latest.agentRevision }),
      覆盖: async () => editor.saveConfiguration({ configuration, base: (await editor.openEditor()).base, overwrite: true }),
      复制: () => editor.duplicateConfiguration(selection),
      删除: () => editor.deleteConfiguration(selection),
      导入: async () => {
        await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'node app.js' } }))
        const { suggestions } = await editor.scanProjects()
        return editor.importScan({ keys: [suggestions.find(item => item.label === 'Node.js: dev').key] })
      },
    }
    const result = await actions[action]()
    assert.equal(result.ok, true, JSON.stringify(result))
    const [text] = await disk()
    const original = JSON.parse(before[0]).tasks.slice(0, 2).map(task => JSON.stringify(task)).join(',')
    assert.ok(text.includes(original))
    if (action === '导入') assert.equal(result.added, 1)
  })
}

test('原任务有歧义：不能靠改名或改命令消除候选中的歧义', async t => {
  const { editor, disk, before, latest } = await fixture(t, task => [task, { ...task, detail: 'mine' }])
  for (const patch of [{ label: 'new' }, { command: 'new' }]) {
    const result = await editor.saveConfiguration({ configuration: { configId: 'a', ...patch }, expectedRevision: latest.agentRevision })
    assert.deepEqual([result.ok, result.code, result.reason], [false, 'config/conflict', 'taskLabel-mismatch'])
    assert.deepEqual(await disk(), before)
  }
})

test('配置未改但候选任务替换了歧义首条：不能当作无关配置跳过', async t => {
  const { write, disk, before } = await fixture(t, task => [task, { ...task, detail: 'mine' }])
  const result = await write(snapshot => {
    const tasks = snapshot.tasks.tasks.with(0, { ...snapshot.tasks.tasks[0], detail: 'changed' })
    return { ledger: snapshot.ledger, tasksText: JSON.stringify({ version: '2.0.0', tasks }) }
  })
  assert.deepEqual([result.ok, result.code, result.reason], [false, 'config/conflict', 'taskLabel-mismatch'])
  assert.deepEqual(await disk(), before)
})

test('账本副本无变化：保存其他配置不要求冲突项复用原对象', async t => {
  const { write, disk, before } = await fixture(t, () => [personal])
  const result = await write(snapshot => {
    const ledger = structuredClone(snapshot.ledger)
    ledger.configs.find(config => config.configId === 'b').hidden = true
    return { ledger }
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  const [text, book] = await disk()
  assert.deepEqual(text, before[0])
  assert.deepEqual(JSON.parse(book).configs[0], JSON.parse(before[1]).configs[0])
  assert.equal(JSON.parse(book).configs[1].hidden, true)
})

test('非 process 同名任务的参数已变：扫描保留账本副本，不采纳手写任务', async t => {
  const { latest, disk, before } = await fixture(t, task => [{ ...task, type: 'shell', args: ['personal'] }])
  assert.deepEqual(latest.unownedTasks, ['a'])
  assert.deepEqual(latest.configs.find(config => config.configId === 'a').args, [])
  assert.equal(latest.notes.some(note => note.type === 'command-changed'), false)
  assert.deepEqual(await disk(), before)
})

for (const action of ['删除', '改成手写命令']) {
  test(`非 process 同名任务的命令已变：持最新版本${action}仍拒绝，两文件不变`, async t => {
    const { disk, before, save, remove } = await fixture(t, () => [personal])
    const result = await (action === '删除' ? remove() : save('a', 'personal'))
    assert.deepEqual([result.ok, result.code, result.reason], [false, 'config/conflict', 'taskLabel-mismatch'])
    assert.deepEqual(await disk(), before)
  })
}

test('非 process 同名任务的命令已变：另一配置可独立保存，重读仍不认领手写任务', async t => {
  const { editor, disk, scan, latest, save } = await fixture(t, () => [personal])
  const saved = await save('b', 'next')
  assert.equal(saved.ok, true, JSON.stringify(saved))
  for (const state of [latest, await scan()]) {
    assert.deepEqual(state.unownedTasks, ['a'])
    assert.equal(state.configs.find(config => config.configId === 'a').command, 'old')
    assert.equal(state.notes.some(note => note.type === 'command-changed'), false)
  }
  const [text, book] = await disk()
  assert.ok(text.includes(JSON.stringify(personal)))
  assert.deepEqual(JSON.parse(book).configs.map(config => config.task.command), ['old', 'next'])
  const rejected = await editor.deleteConfiguration({ configId: 'a', expectedRevision: saved.revision })
  assert.deepEqual([rejected.ok, rejected.code, rejected.reason], [false, 'config/conflict', 'taskLabel-mismatch'])
  assert.deepEqual(await disk(), [text, book])
})

test('同名手写任务不要求规范化类型，邻项只改账本时不替换任务文件', async t => {
  let replacements = 0
  const { editor, latest, disk, before } = await fixture(t, () => [personal], { afterTasksReplace: () => replacements++ })
  const initial = replacements
  const saved = await editor.saveConfiguration({ configuration: { configId: 'b', hidden: true }, expectedRevision: latest.agentRevision })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(replacements, initial)
  assert.deepEqual((await disk())[0], before[0])
})

for (const extra of [{ windows: { command: 'personal' } }, { dependsOn: ['personal'] }, { options: { shell: { executable: 'other' } } }]) {
  test(`非 process 同名任务含 ${Object.keys(extra)[0]} 执行扩展：拒绝接管，不影响其他配置`, async t => {
    const { disk, latest, before, remove, save } = await fixture(t, task => [{ ...task, type: 'shell', ...extra }])
    assert.deepEqual(latest.unownedTasks, ['a'])
    for (const result of [await remove(), await save('a', 'next')]) {
      assert.deepEqual([result.code, result.reason], ['config/conflict', 'taskLabel-mismatch'])
      assert.deepEqual(await disk(), before)
    }
    assert.equal((await save('b', 'next')).ok, true)
    assert.deepEqual(JSON.parse((await disk())[0]).tasks[0], JSON.parse(before[0]).tasks[0])
  })
}

test('仅改投影类型时仍归配置，保存可修回 process', async t => {
  const { disk, latest, save } = await fixture(t, task => [{ ...task, type: 'shell' }])
  assert.deepEqual(latest.unownedTasks, [])
  const saved = await save('a', 'old')
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(JSON.parse((await disk())[0]).tasks.find(task => task.label === 'a').type, 'process')
})
