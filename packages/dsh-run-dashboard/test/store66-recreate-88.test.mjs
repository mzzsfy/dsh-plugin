// ACC-STORE-66:用户手删 DSH 任务后自己重建同名同内容的投影任务,删除配置时一并删掉。
// 用 mkdtemp 真临时盘,不碰宿主/全局 profile。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor, tasksFingerprintOf } from '../src/lib/config-editor.mjs'
import { reconcile } from '../src/lib/reconcile.mjs'
import { emptyLedger } from '../src/lib/ledger.mjs'
import { flatConfigOf } from '../src/lib/config-task.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'

const TASKS_HEADER = `{\n  "version": "2.0.0",\n  "tasks": [\n`
const TASKS_TAIL = `\n  ]\n}\n`

// 夹具:账本只含一条配置 svc;任务文件由调用方给(重建出来的那条写在这里)
const withWorkspace = async (fn, { ledger, tasksText }) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store66-'))
  const workspace = join(dir, 'ws')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  if (ledger !== undefined) {
    await writeFile(join(vscode, 'dsh-tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  }
  if (tasksText !== undefined) await writeFile(join(vscode, 'tasks.json'), tasksText, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  try {
    return await fn({ workspace, editor })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const readTasksTextOf = (workspace) => readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
const readLedgerOf = async (workspace) =>
  JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))

// 与 DSH 投影任务同名同内容的任务块(单行排版:与适配器写出的块在字节上不同)
const dshTaskBlock = (label, marker) =>
  `    { "label": ${JSON.stringify(label)}, "type": "shell", "command": "echo", "args": ["${marker}"] }`

// 账本种子:磁盘形态,无 txn、无 migration,与真实手写补充文件一致
const seedLedger = () => {
  const ledger = emptyLedger()
  ledger.configs = [
    {
      configId: 'c-svc',
      label: 'svc',
      task: { taskLabel: 'svc', command: 'echo', args: ['dsH-svc'] },
      order: 0,
    },
  ]
  return ledger
}

test('ACC-STORE-66 手删后重建同名同内容的投影任务,删除配置时一并删掉,无关任务原样保留', async () => {
  const seedTasks = `${TASKS_HEADER}${dshTaskBlock('svc', 'dsH-svc')},\n${dshTaskBlock('verifier', 'keep')}${TASKS_TAIL}`
  await withWorkspace(async ({ workspace, editor }) => {
    // 删除前:任务文件里恰好是重建的那一条同名同内容任务 + 无关任务
    const parsedBefore = parseTasksText(await readTasksTextOf(workspace))
    assert.equal(parsedBefore.ok, true)
    assert.equal(parsedBefore.value.tasks.length, 2)

    const deleted = await editor.deleteConfiguration({ configId: 'c-svc' })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(deleted.configId, 'c-svc')
    assert.equal(deleted.revision, 1)

    const text = await readTasksTextOf(workspace)
    const parsed = parseTasksText(text)
    assert.equal(parsed.ok, true, text)
    // 重建的任务块被一并删掉,而不是按名字重写或跳过
    assert.deepEqual(parsed.value.tasks.map((item) => item.label), ['verifier'])
    // 删完仍是合法 JSONC,且无残留
    assert.doesNotMatch(text, /\bsvc\b/)
    assert.doesNotMatch(text, /dsH-svc/)
    // 保留任务块逐字节不变
    assert.ok(text.includes(dshTaskBlock('verifier', 'keep')))

    // 账本:配置消失、configId 进退役集、txn 前进
    const disk = await readLedgerOf(workspace)
    assert.deepEqual(disk.configs, [])
    assert.ok(disk.retiredIds.includes('c-svc'))
    assert.equal(disk.txn.seq, 1)
    assert.equal(disk.txn.state, 'committed')
    assert.equal(disk.txn.tasksDigest, tasksFingerprintOf(parsed.value.tasks))
  }, { ledger: seedLedger(), tasksText: seedTasks })
})

test('ACC-STORE-66 对账不重建同名同内容的投影任务:无备注、未被重建写入', async () => {
  const tasks = [
    { label: 'svc', type: 'process', command: 'echo', args: ['dsH-svc'], options: { cwd: '${workspaceFolder}' } },
  ]
  // 账本读到的是平铺形态(reconcile 的入参口径),不是磁盘 A 面
  const configs = seedLedger().configs.map((item) => flatConfigOf(item))
  const result = reconcile({ configs, tasks })
  assert.equal(result.changed, false)
  assert.deepEqual(result.notes, [])
  assert.equal(result.configs[0].taskLabel, 'svc')
})

test('ACC-STORE-66 只有一条同名同内容的投影重建任务(无关任务在)时删除只带走它,无关任务原样保留', async () => {
  const seedTasks = `${TASKS_HEADER}${dshTaskBlock('other', 'other')},\n${dshTaskBlock('svc', 'dsH-svc')}${TASKS_TAIL}`
  await withWorkspace(async ({ workspace, editor }) => {
    const deleted = await editor.deleteConfiguration({ configId: 'c-svc' })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    const task = parseTasksText(await readTasksTextOf(workspace)).value.tasks
    assert.deepEqual(task.map((item) => item.label), ['other'])
    assert.deepEqual(task[0], { label: 'other', type: 'shell', command: 'echo', args: ['other'] })
  }, { ledger: seedLedger(), tasksText: seedTasks })
})

test('ACC-STORE-66 删除配置后无关任务原样保留,重建任务被带走', async () => {
  const seedTasks = `${TASKS_HEADER}${dshTaskBlock('svc', 'dsH-svc')},\n${dshTaskBlock('other', 'keep')},\n${dshTaskBlock('third', 'keep2')}${TASKS_TAIL}`
  await withWorkspace(async ({ workspace, editor }) => {
    const deleted = await editor.deleteConfiguration({ configId: 'c-svc' })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    const text = await readTasksTextOf(workspace)
    const parsed = parseTasksText(text)
    assert.equal(parsed.ok, true, text)
    assert.deepEqual(parsed.value.tasks.map((item) => item.label), ['other', 'third'])
    assert.ok(text.includes(dshTaskBlock('other', 'keep')))
    assert.ok(text.includes(dshTaskBlock('third', 'keep2')))
  }, { ledger: seedLedger(), tasksText: seedTasks })
})
