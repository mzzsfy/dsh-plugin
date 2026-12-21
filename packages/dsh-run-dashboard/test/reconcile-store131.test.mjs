// ACC-STORE-08:对账表第 5 行(互换名称)的两个反例,经真实文件读取链(临时工作区的
// tasks.json + dsh-tasks.json → 配置编辑器 openEditor,即面板/Agent 读到的那份结果)。
//
// 条款(需求第 5 节):
//   - 第 5 行要求「两边交叉相等,并且这两个 digest 互不相等」
//   - 第 6 行:任务文件里同名任务的命令被改过 → 采纳任务文件内容(配置不可运行也照常采纳)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { digestOfConfig, digestOfTask, flatConfigOf } from '../src/lib/config-task.mjs'
import { NOTE } from '../src/lib/reconcile.mjs'

const migrated = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }

const ledgerOf = (configs) => ({ version: 1, txn: { seq: 1, state: 'committed', tasksDigest: 'd', configsDigest: 'd' }, migration: migrated, retiredIds: [], groups: [], configs })
const tasksTextOf = (tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`
const diskConfig = (configId, label, args) => ({
  configId,
  label,
  task: { taskLabel: label, command: 'echo', args },
  order: 0,
})
const processTask = (label, args) => ({ label, type: 'process', command: 'echo', args, options: {} })

// 磁盘账本记录 → 对账入参(平铺配置,和读取链同一个归一入口)
const flatOf = (disk) => flatConfigOf(disk)

// 真实临时工作区:写两份文件,用配置编辑器 openEditor(锁内读 + 对账)拿结果
async function openWorkspace({ configs, tasks }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store131-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(ledgerOf(configs), null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'tasks.json'), tasksTextOf(tasks), 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  try {
    return { editor, opened: await editor.openEditor() }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const byId = (opened, configId) => opened.configs.find((item) => item.configId === configId) ?? null
const typesOf = (notes) => notes.map((note) => note.type).sort()

test('ACC-STORE-08 第 5 行反例一:只有一边交叉相等且两条副本 digest 不相等时不配成对', async () => {
  const ledgerConfigs = [diskConfig('c-a', 'A', ['a']), diskConfig('c-b', 'B', ['b'])]
  const tasks = [processTask('A', ['b']), processTask('B', ['b'])]
  // 前置:交叉相等只在 A 这一边成立,两个副本 digest 不相等
  const a = flatOf(ledgerConfigs[0])
  const b = flatOf(ledgerConfigs[1])
  assert.notEqual(digestOfConfig(a), digestOfConfig(b))
  assert.equal(digestOfTask(tasks[0]), digestOfConfig(b), 'A 名下的任务等于 B 的副本')
  assert.notEqual(digestOfTask(tasks[0]), digestOfConfig(a), 'A 名下的任务不等于自己的副本')
  assert.notEqual(digestOfTask(tasks[1]), digestOfConfig(a), 'B 名下的任务不等于 A 的副本')

  const { opened } = await openWorkspace({ configs: ledgerConfigs, tasks })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(typesOf(opened.notes).includes(NOTE.SWAPPED), false, '只有一边相等不算对换,不出互换备注')
  assert.equal(byId(opened, 'c-a').label, 'A', 'A 的 label 不被换走')
  assert.equal(byId(opened, 'c-b').label, 'B', 'B 的 label 不动')
  // 落到下一行:A 名下任务内容被改过 → 第 6 行采纳任务文件内容;B 原样
  assert.deepEqual(typesOf(opened.notes), [NOTE.COMMAND_CHANGED], '只有一条命令被改的备注')
  assert.equal(opened.notes[0].configId, 'c-a')
  assert.deepEqual(byId(opened, 'c-a').args, ['b'], 'A 的副本采纳了任务文件里的内容')
  assert.deepEqual(byId(opened, 'c-b').args, ['b'], 'B 保留自己的副本')
})

test('ACC-STORE-08 第 5 行反例二:两条 configs 自身 digest 相等时不互配成对', async () => {
  // 复制后未修改命令的两条配置:任务文件里两条任务内容也与它们相同
  const ledgerConfigs = [diskConfig('c-a', 'A', ['same']), diskConfig('c-b', 'B', ['same'])]
  const tasks = [processTask('A', ['same']), processTask('B', ['same'])]
  const a = flatOf(ledgerConfigs[0])
  const b = flatOf(ledgerConfigs[1])
  // 前置:自身副本 digest 相等,交叉相等两边都成立,唯一挡住第 5 行的就是「互不相等」
  assert.equal(digestOfConfig(a), digestOfConfig(b), '两条副本 digest 相等')
  assert.equal(digestOfTask(tasks[0]), digestOfConfig(b))
  assert.equal(digestOfTask(tasks[1]), digestOfConfig(a))

  const { opened } = await openWorkspace({ configs: ledgerConfigs, tasks })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(typesOf(opened.notes).includes(NOTE.SWAPPED), false, '不出互换备注')
  assert.deepEqual(opened.notes, [], '两条都按第 2 行原样保留,没有任何对账备注')
  assert.equal(byId(opened, 'c-a').label, 'A', 'label 不被互换')
  assert.equal(byId(opened, 'c-b').label, 'B')
  assert.deepEqual(opened.unownedTasks, [])
})
