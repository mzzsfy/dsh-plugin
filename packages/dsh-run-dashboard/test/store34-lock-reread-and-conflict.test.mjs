// ACC-STORE-34: 锁内重读时新出现的未归属任务照常参与本次认领;候选文件的用户任务取自锁内新读的磁盘;
// DSH 任务被改或补充文件被改才算冲突。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diffSnapshot } from '../src/editor-util.js'
import { createConfigEditor } from '../src/lib/config-editor.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
const ledgerOf = (configs) => ({
  version: 1,
  txn: { seq: 1, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  migration: MIGRATED, retiredIds: [], groups: [], configs,
})
const task = (label, command = 'echo', args = []) => ({ label, type: 'process', command, args, options: {} })
const diskConfig = (configId, label, args = []) => ({
  configId, label, task: { taskLabel: label, command: 'echo', args }, order: 0,
})

test('ACC-STORE-34 冲突口径:用户新增/改自己的任务不算冲突;DSH 任务被改或补充文件被改才算', () => {
  const base = {
    ledger: ledgerOf([diskConfig('c-a', 'A', ['a'])]),
    tasks: [task('A', 'echo', ['a']), task('用户任务', 'ls')],
  }
  // 用户新增自己的任务:不算 changed
  const added = { ledger: base.ledger, tasks: [...base.tasks, { label: '新的用户任务', type: 'shell', command: 'pwd' }] }
  const d1 = diffSnapshot(base, added)
  assert.equal(d1.changed, false, '用户新增自己的任务不算冲突')
  assert.equal(d1.userTasksChanged, true)
  // 用户改自己的任务:不算 changed
  const edited = { ledger: base.ledger, tasks: [base.tasks[0], { label: '用户任务', type: 'shell', command: 'ls -la' }] }
  assert.equal(diffSnapshot(base, edited).changed, false, '用户改自己的任务不算冲突')
  // DSH 任务被改:算冲突
  const dshChanged = { ledger: base.ledger, tasks: [task('A', 'echo', ['CHANGED']), base.tasks[1]] }
  const d2 = diffSnapshot(base, dshChanged)
  assert.equal(d2.changed, true, 'DSH 任务被改才算冲突')
  assert.equal(d2.tasksChanged, true)
  // 补充文件被改:算冲突
  const ledgerChanged = { ledger: ledgerOf([diskConfig('c-a', 'A', ['CHANGED'])]), tasks: base.tasks }
  const d3 = diffSnapshot(base, ledgerChanged)
  assert.equal(d3.changed, true, '补充文件被改才算冲突')
  assert.equal(d3.ledgerChanged, true)
})

test('ACC-STORE-34 锁内重读时新出现的未归属任务照常参与本次认领', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store34-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledgerOf([diskConfig('c-a', 'A', ['a'])]), null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [task('A', 'echo', ['a'])] }, null, 2)}\n`, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  // 打开编辑器:任务列表是锁内新读的磁盘
  const opened = await editor.openEditor()
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.ok(Array.isArray(opened.base?.tasks), 'base.tasks 是锁内新读的磁盘任务')
  assert.equal(opened.base.tasks.some((item) => item.label === 'A'), true, '包含 DSH 任务')
  // 之后磁盘上出现一个新未归属任务(用户改名/复制产生的候选):锁内重读参与认领
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [
    { label: 'Renamed', type: 'process', command: 'echo', args: ['a'] },
    task('用户任务', 'ls'),
  ] }, null, 2)}\n`, 'utf8')
  const recheck = await editor.recheck({ base: opened.base ?? null })
  assert.equal(recheck.ok, true, JSON.stringify(recheck))
  assert.ok(Array.isArray(recheck.unownedTasks))
  // 对账结果应认领改名的新任务(label 同步为新名)
  const reconciled = recheck.reconciled.find((config) => config.configId === 'c-a')
  assert.equal(reconciled.label, 'Renamed', `锁内重读认领新名:${reconciled.label}`)
})
