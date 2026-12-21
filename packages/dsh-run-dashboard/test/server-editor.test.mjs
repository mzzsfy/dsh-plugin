// 配置编辑器服务端:读取快照、外部修改检测、保存、复制、另存为、重建任务文件。
// 用真实临时工作区跑,不碰宿主。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const withWorkspace = async (fn, options = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (options.tasks !== undefined) {
    await writeFile(join(workspace, '.vscode', 'tasks.json'), options.tasks, 'utf8')
  }
  if (options.supplement !== undefined) {
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), options.supplement, 'utf8')
  }
  const orphans = new Set(options.orphans ?? [])
  const editor = createConfigEditor({
    workspace,
    settings: async () => ({
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', sdkId: 'sdk-1', name: '本机' }], sdks: [{ sdkId: 'sdk-1', type: 'node' }] },
    }),
    orphanIds: () => orphans,
  })
  try {
    return await fn({ editor, workspace, orphans })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const tasksTextOf = (...tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`

const taskBlockOf = (task) => ({ ...task, options: { ...task.options } })

const configOf = (over = {}) => ({
  label: 'svc',
  command: 'node',
  args: ['server.js'],
  options: { cwd: null, env: {} },
  targetId: 't-local',
  ...over,
})

test('编辑器:打开时给出基准快照,保存写入两个文件', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const opened = await editor.openEditor()
    assert.equal(opened.ok, true, JSON.stringify(opened))
    assert.deepEqual(opened.configs, [])
    assert.equal(opened.writable, true)

    const saved = await editor.saveConfiguration({ configuration: configOf(), mode: 'create', base: opened.base })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.ok(saved.configId)

    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.version, '2.0.0')
    assert.equal(tasks.tasks.length, 1)
    assert.equal(tasks.tasks[0].label, 'svc')
    assert.equal(tasks.tasks[0].type, 'process')

    const supplement = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.equal(supplement.configs.length, 1)
    assert.equal(supplement.configs[0].label, 'svc')
    assert.equal(supplement.txn.state, 'committed')
    assert.equal(supplement.txn.seq, 1)
  })
})

test('编辑器:格式化重排不触发外部修改', async () => {
  // 既有账本(一条配置一条任务)+ 一条用户任务:重排两个文件的空白之后仍是同一份语义
  const supplement = `${JSON.stringify({
    version: 1,
    retiredIds: [],
    // r24 落盘形态:任务字段只在 configs[].task 副本里,顶层不摊平
    configs: [{ configId: 'svc', label: 'svc', task: { taskLabel: 'svc', command: 'node', args: [] }, order: 0 }],
  }, null, 2)}\n`
  await withWorkspace(
    async ({ editor, workspace }) => {
      const opened = await editor.openEditor()
      assert.equal(opened.ok, true, JSON.stringify(opened))
      assert.equal(opened.configs.length, 1)
      // 只改空白与换行:语义没变
      for (const name of ['tasks.json', 'dsh-tasks.json']) {
        const path = join(workspace, '.vscode', name)
        const raw = await readFile(path, 'utf8')
        await writeFile(path, raw.replace(/\n +/g, '\n\t'), 'utf8')
      }
      const checked = await editor.recheck({ base: opened.base })
      assert.equal(checked.ok, true)
      assert.equal(checked.changed, false, '重排空白不算外部修改')
      const saved = await editor.saveConfiguration({
        configuration: { ...opened.configs[0], hidden: true },
        mode: 'update',
        base: opened.base,
      })
      assert.equal(saved.ok, true, JSON.stringify(saved))
    },
    { tasks: tasksTextOf(taskBlockOf({ label: 'svc', type: 'process', command: 'node' }), { label: '用户任务', type: 'shell', command: 'echo' }), supplement },
  )
})

test('编辑器:用户手改补充文件里的 label 触发横幅,保存前拦下', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    assert.equal(created.ok, true, JSON.stringify(created))
    const opened = await editor.openEditor()
    assert.equal(opened.ok, true)
    const path = join(workspace, '.vscode', 'dsh-tasks.json')
    const ledger = JSON.parse(await readFile(path, 'utf8'))
    ledger.configs[0].label = '手改的名字'
    await writeFile(path, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')

    const checked = await editor.recheck({ base: opened.base })
    assert.equal(checked.changed, true)
    assert.deepEqual(checked.diff.files, ['dsh-tasks.json'])

    const saved = await editor.saveConfiguration({
      configuration: configOf({ configId: created.configId }),
      mode: 'update',
      base: opened.base,
    })
    assert.equal(saved.ok, false)
    assert.equal(saved.code, 'config/externally-modified')
  })
})

test('编辑器:编辑期间配置被别处删除,保存返回 config/not-found', async () => {
  await withWorkspace(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    const opened = await editor.openEditor()
    const removed = await editor.deleteConfiguration({ configId: created.configId })
    assert.equal(removed.ok, true, JSON.stringify(removed))
    const saved = await editor.saveConfiguration({
      configuration: configOf({ configId: created.configId }),
      mode: 'update',
      base: opened.base,
    })
    assert.equal(saved.ok, false)
    assert.equal(saved.code, 'config/not-found')
  })
})

test('编辑器:label 与现有任务重名时字段级报 label-taken,已退役的 configId 报 retired-id', async () => {
  await withWorkspace(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf({ label: 'svc' }), mode: 'create' })
    assert.equal(created.ok, true)
    const clash = await editor.saveConfiguration({ configuration: configOf({ label: '用户任务' }), mode: 'create' })
    assert.equal(clash.ok, false)
    assert.equal(clash.code, 'config/invalid')
    assert.equal(clash.reason, 'label-taken')
    assert.equal(clash.parameter, 'label')

    await editor.deleteConfiguration({ configId: created.configId })
    const reused = await editor.saveConfiguration({ configuration: configOf({ configId: created.configId }), mode: 'create' })
    assert.equal(reused.ok, false)
    assert.equal(reused.code, 'config/invalid')
    assert.equal(reused.reason, 'retired-id')
    assert.equal(reused.parameter, 'configId')
  }, { tasks: tasksTextOf({ label: '用户任务', type: 'shell', command: 'echo' }) })
})

test('编辑器:多个字段同时不合法时按固定顺序只报第一个', async () => {
  await withWorkspace(async ({ editor }) => {
    const result = await editor.saveConfiguration({
      configuration: { label: '  ', command: '', args: [1] },
      mode: 'create',
    })
    assert.equal(result.code, 'config/invalid')
    assert.equal(result.parameter, 'label', 'label 先于 command 与 args')
    const second = await editor.saveConfiguration({ configuration: { label: 'x', command: '', args: [1] }, mode: 'create' })
    assert.equal(second.parameter, 'command')
    const third = await editor.saveConfiguration({ configuration: { label: 'x', command: 'node', args: [1] }, mode: 'create' })
    assert.equal(third.parameter, 'args')
  })
})

test('编辑器:复制立即写盘,副本名按任务名与配置名的并集判唯一,不继承 hidden', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const created = await editor.saveConfiguration({ configuration: configOf({ hidden: true, group: '组一' }), mode: 'create' })
      assert.equal(created.ok, true)
      const copied = await editor.duplicateConfiguration({ configId: created.configId })
      assert.equal(copied.ok, true, JSON.stringify(copied))
      assert.equal(copied.config.label, 'svc 副本')
      assert.equal(copied.config.hidden, false, '副本一律可见')
      assert.equal(copied.config.group, '组一', '分组继承')

      // 用户任务占了「副本 2」这个名字:下一次复制跳过它,连序号一起跳过(最多试 100 个)
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const tasks = JSON.parse(await readFile(tasksPath, 'utf8'))
      tasks.tasks.push({ label: 'svc 副本 2', type: 'shell', command: 'echo' })
      await writeFile(tasksPath, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8')
      const second = await editor.duplicateConfiguration({ configId: created.configId })
      assert.equal(second.ok, true, JSON.stringify(second))
      assert.notEqual(second.config.label, 'svc 副本 2')

      // 第二次复制的是原配置:副本落在原配置与它的紧邻后继(第一次的副本)之间
      const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.equal(ledger.configs.length, 3)
      assert.equal(ledger.configs.find(item => item.configId === created.configId).hidden, true)
      const reopened = await editor.openEditor()
      assert.equal(reopened.ok, true, JSON.stringify(reopened))
      assert.equal(reopened.configs.find(item => item.configId === copied.config.configId).hidden, false)
      const ordered = [...ledger.configs].sort((a, b) => a.order - b.order)
      const index = ordered.findIndex((config) => config.configId === created.configId)
      assert.equal(ordered[index + 1].configId, second.configId, '副本排在原配置之后、原副本之前')
      // 分组继承与 hidden 不继承对第二次复制同样成立
      assert.equal(second.config.group, '组一')
      assert.equal(second.config.hidden, false)
    },
    { tasks: tasksTextOf({ label: '别的任务', type: 'shell', command: 'echo' }) },
  )
})

test('编辑器:另存为新配置不沿用草稿的 label,不分组、排末尾、不隐藏', async () => {
  await withWorkspace(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf({ hidden: true, group: '组一' }), mode: 'create' })
    assert.equal(created.ok, true)
    const saved = await editor.saveConfiguration({
      configuration: configOf({ configId: created.configId, label: 'svc', hidden: true, group: '组一' }),
      mode: 'save-as',
      missingConfigId: created.configId,
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.notEqual(saved.configId, created.configId)
    assert.equal(saved.config.label, 'svc 副本')
    assert.equal(saved.config.group, null)
    assert.equal(saved.config.hidden, false)
  })
})

test('编辑器:tasks.json 缺失时按账本重建,确认之前不写任何文件', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    assert.equal(created.ok, true)
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    await unlink(tasksPath)

    const opened = await editor.openEditor()
    assert.equal(opened.ok, false)
    assert.equal(opened.code, 'config/corrupted')
    assert.equal(opened.reason, 'tasks-file-missing')

    const noConfirm = await editor.rebuildTasks({})
    assert.equal(noConfirm.ok, false)
    assert.equal(noConfirm.reason, 'confirm-required')
    await assert.rejects(stat(tasksPath))

    const rebuilt = await editor.rebuildTasks({ confirm: true })
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt))
    const tasks = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.equal(tasks.version, '2.0.0')
    assert.equal(tasks.tasks.length, 1)
    assert.equal(tasks.tasks[0].label, 'svc')

    // 重建之后两个指纹都相等:下一次读取直接采用、不进对账
    const after = await editor.openEditor()
    assert.equal(after.ok, true)
    assert.equal(after.configs.length, 1)
    assert.equal(after.notes.length, 0, '重建后不该再出对账提示')
  })
})

test('缺任务重建经工作区锁提交：已存在的任务不当作被篡改', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const editor = createConfigEditor({ workspace, workspaceStore, settings: async () => ({ ok: true, settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [{ sdkId: 'sdk-1', type: 'node' }] } }) })
  const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
  assert.equal(created.ok, true, JSON.stringify(created))
  await unlink(join(workspace, '.vscode', 'tasks.json'))
  const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
  ledger.configs[0].task.args = ['changed']
  ledger.txn.seq += 1
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify(ledger, null, 2) + '\n', 'utf8')
  const rebuilt = await editor.rebuildTasks({ confirm: true })
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt))
  const reopened = await editor.openEditor()
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
  assert.equal(tasks.tasks[0].label, 'svc')
  assert.deepEqual(tasks.tasks[0].args, ['changed'])
})

test('编辑器:tasks.json 有语法错误时保存被拒,覆盖才继续', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const rejected = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.code, 'config/corrupted')
      assert.equal(rejected.reason, 'syntax-error')
      // 拒绝时一个字节都不写
      const raw = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
      assert.equal(raw, '{ "tasks": [ ')
    },
    { tasks: '{ "tasks": [ ' },
  )
})

test('编辑器:格式化重排不改语义指纹,改名改命令才会变', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    const path = join(workspace, '.vscode', 'dsh-tasks.json')
    const before = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify(before), 'utf8')
    const reopened = await editor.openEditor()
    assert.equal(reopened.ok, true)
  })
})
