// ACC-STORE-32: 对账后两个 configId 仍执行各自原来的命令;改命令后详情有提示;
// 面板与详情显示名取对账后的名字;对账改动随下一次写盘提交且不改变 revision。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
const ledgerOf = (configs) => ({
  version: 1,
  txn: { seq: 2, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  migration: MIGRATED, retiredIds: [], groups: [], configs,
})
const diskConfig = (configId, label, args) => ({ configId, label, task: { taskLabel: label, command: 'echo', args }, order: 0 })
const task = (label, args) => ({ label, type: 'process', command: 'echo', args, options: {} })

test('ACC-STORE-32 对调后两个 configId 各执行原命令;显示名取对账后;对账不写盘不改 revision;保存才提交', async (t) => {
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
  // 对账后两个 configId 仍执行各自原来的命令
  assert.equal(opened.configs.find((c) => c.configId === 'c-a').command, 'echo')
  assert.deepEqual(opened.configs.find((c) => c.configId === 'c-a').args, ['a'], 'c-a 仍执行原来的命令')
  assert.deepEqual(opened.configs.find((c) => c.configId === 'c-b').args, ['b'], 'c-b 仍执行原来的命令')
  // 面板与详情显示名取对账后的名字(对调: c-a→B, c-b→A)
  assert.equal(opened.configs.find((c) => c.configId === 'c-a').label, 'B', 'c-a 显示名 B')
  assert.equal(opened.configs.find((c) => c.configId === 'c-b').label, 'A', 'c-b 显示名 A')
  // 对账改动不改变 revision(读取不写盘)
  const afterRead = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.equal(afterRead.txn.seq, before.txn.seq, '读取不改 revision')
  assert.equal(afterRead.configs.find((c) => c.configId === 'c-a').label, 'A', '读取不写盘(磁盘还是旧名)')
  // 下一次写盘(只改显示元数据,不碰名字):对账改动随这次成功保存一起提交与落盘
  const saved = await editor.saveConfiguration({ configuration: { configId: 'c-a', label: 'A', command: 'echo', args: ['a'], hidden: true }, mode: 'update', base: opened.base, expectedRevision: opened.revision })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const afterSave = JSON.parse(await readFile(suppPath, 'utf8'))
  assert.equal(afterSave.txn.seq, before.txn.seq + 1, '保存把 revision 加 1')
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
