// ACC-STORE-32: 同名命令变化只在原配置内采纳，读取不改变磁盘与事务序号。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'

const ledgerOf = (configs) => ({
  version: 1,
  txn: { seq: 2, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  retiredIds: [], groups: [], configs,
})
const diskConfig = (configId, label, args) => ({ configId, label, task: { taskLabel: label, command: 'echo', args }, order: 0 })
const task = (label, args) => ({ label, type: 'process', command: 'echo', args, options: {} })

test('ACC-STORE-32 对调内容后各配置保留名称并执行该名下的新命令，保存才提交', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store32-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const suppPath = join(workspace, '.vscode', 'dsh-tasks.json')
  await writeFile(suppPath, `${JSON.stringify(ledgerOf([diskConfig('c-a', 'A', ['a']), diskConfig('c-b', 'B', ['b'])]), null, 2)}\n`, 'utf8')
  // 用户把 A/B 两个任务的内容对调(名字未动)
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [task('A', ['b']), task('B', ['a'])] }, null, 2)}\n`, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  const before = JSON.parse(await readFile(suppPath, 'utf8'))
  const opened = await editor.openEditor()
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.deepEqual(opened.configs.map(c => [c.configId, c.label, c.command, c.args]), [
    ['c-a', 'A', 'echo', ['b']], ['c-b', 'B', 'echo', ['a']],
  ])
  // 对账改动不改变 revision(读取不写盘)
  const afterRead = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.equal(afterRead.txn.seq, before.txn.seq, '读取不改 revision')
  assert.deepEqual(afterRead, before)
  // 下一次写盘(只改显示元数据,不碰名字):对账改动随这次成功保存一起提交与落盘
  const saved = await editor.saveConfiguration({ configuration: { configId: 'c-a', hidden: true }, mode: 'update', base: opened.base, expectedRevision: opened.revision })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const afterSave = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.equal(afterSave.txn.seq, before.txn.seq + 1, '保存把 revision 加 1')
  assert.deepEqual(afterSave.configs.map(item => [item.configId, item.task.taskLabel, item.task.args]), [['c-a', 'A', ['b']], ['c-b', 'B', ['a']]])
  assert.equal(afterSave.configs.find((c) => c.configId === 'c-a').hidden, true, '这次保存的改动落盘')
})

test('ACC-STORE-32 改命令后详情有提示(COMMAND_CHANGED note)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store32b-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledgerOf([diskConfig('c-a', 'A', ['a'])]), null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [task('A', ['CHANGED'])] }, null, 2)}\n`, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  const opened = await editor.openEditor()
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.ok(opened.notes.some((n) => n.type === 'command-changed'), `notes=${JSON.stringify(opened.notes)}`)
  assert.deepEqual(opened.configs.find((c) => c.configId === 'c-a').args, ['CHANGED'], '改成任务文件里的命令')
})
