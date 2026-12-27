import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { rewriteTasks } from '../src/lib/config-projection.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { removeTaskByLabel } from '../src/lib/tasks-writer.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

async function fixture(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-renew-config-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }))
  const dir = join(workspace, '.vscode')
  await mkdir(dir)
  const tasks = join(dir, 'tasks.json')
  const ledger = join(dir, 'dsh-tasks.json')
  const store = createWorkspaceStore({ dataDir: join(workspace, 'data'), settings: options.settings })
  const editor = createConfigEditor({ workspace, store, ...options })
  const create = (label, fields) => editor.saveConfiguration({ mode: 'create', configuration: { label, command: 'node', ...fields } }).then(success)
  return { workspace, editor, store, tasks, ledger, create }
}

const json = async path => JSON.parse(await readFile(path, 'utf8'))

test('R-CFG 全新工作区有原生 process：提交后读、扫描与编辑器都保留未归属任务', async t => {
  const { workspace, editor, store, tasks, create } = await fixture(t)
  const native = { label: 'native', type: 'process', command: 'node' }
  await writeFile(tasks, JSON.stringify({ tasks: [native, { ...native, type: 'shell' }] }))
  await create('A')
  success(await store.write(workspace, snapshot => ({ ledger: snapshot.ledger })))
  for (const snapshot of [await store.read(workspace), await store.scan(workspace), await editor.openEditor()]) {
    assert.deepEqual(success(snapshot).unownedTasks, ['native', 'native'])
    assert.deepEqual(snapshot.configs.map(item => item.label), ['A'])
  }
})

test('R-CFG 外部改 A 参数后保存 B：原块保留，重开两份数据一致', async t => {
  const { workspace, editor, store, tasks, ledger, create } = await fixture(t)
  await create('A', { args: ['old.js'] })
  const { configId } = await create('B')
  const text = (await readFile(tasks, 'utf8')).replace('"old.js"', '/* 用户 */ "next.js"')
  await writeFile(tasks, text)
  const { base } = success(await editor.openEditor())
  success(await editor.saveConfiguration({ base, configuration: { configId, hidden: true } }))
  assert.equal(await readFile(tasks, 'utf8'), text)
  assert.deepEqual((await json(ledger)).configs[0].task.args, ['next.js'])
  const read = success(await store.scan(workspace))
  assert.deepEqual(read.configs[0].args, ['next.js'])
  assert.equal(read.configs[1].hidden, true)
})

test('R-CFG 删除唯一任务：移除尾逗号，不删注释中的逗号', async t => {
  const { editor, tasks, create } = await fixture(t)
  const { configId } = await create('A')
  const task = JSON.stringify((await json(tasks)).tasks[0])
  await writeFile(tasks, `{"version":"2.0.0","tasks":[${task} /* , */, // ,\n]}`)
  success(await editor.deleteConfiguration({ configId }))
  const text = await readFile(tasks, 'utf8')
  assert.equal(text, '{"version":"2.0.0","tasks":[ /* , */ // ,\n]}')
  assert.deepEqual(success(parseTasksText(text)).value.tasks, [])
})

test('R-CFG 更新同一配置仍保留原账本及任务副本扩展键', async t => {
  const { editor, create, ledger } = await fixture(t)
  const { configId } = await create('服务')
  const raw = await json(ledger)
  raw.configs[0].custom = { x: '扩展' }
  raw.configs[0].task.custom = ['副本扩展']
  await writeFile(ledger, JSON.stringify(raw))
  success(await editor.saveConfiguration({ configuration: { configId, hidden: true } }))
  const [updated] = (await json(ledger)).configs
  assert.deepEqual(updated, { ...raw.configs[0], hidden: true })
})

test('R-CFG JSONC 删除：单条与批量操作按数组节点删除分隔符，保留注释', () => {
  const one = '{"version":"2.0.0","tasks":[{"label":"b"} /* , */,]}'
  assert.equal(removeTaskByLabel(one, 'b'), '{"version":"2.0.0","tasks":[ /* , */]}')
  const many = '{"version":"2.0.0","tasks":[{"label":"a"},{"label":"b"},/* , */{"label":"c"}]}'
  const rewritten = success(rewriteTasks(many, { remove: new Set(['b', 'c']) }))
  assert.equal(rewritten.text, '{"version":"2.0.0","tasks":[{"label":"a"}/* , */]}')
})

test('R-CFG 读、扫描和新建不探测或迁移旧文件', async t => {
  const { workspace, editor, store, ledger, create } = await fixture(t)
  const dir = join(workspace, '.dsh', 'run')
  await mkdir(dir, { recursive: true })
  const old = join(dir, 'configs.json')
  await writeFile(old, 'unreadable')
  for (const snapshot of [await store.read(workspace), await store.scan(workspace), await editor.openEditor()]) {
    assert.deepEqual(success(snapshot).configs, [])
    assert.equal('migration' in snapshot, false)
  }
  await assert.rejects(readFile(ledger), { code: 'ENOENT' })
  await create('A')
  assert.equal('migration' in await json(ledger), false)
  assert.equal(await readFile(old, 'utf8'), 'unreadable')
})

test('R-EDIT 复核返回当前账本，覆盖只接受复核后的基准', async t => {
  const { editor, create, ledger, tasks } = await fixture(t)
  const { configId } = await create('A')
  const { base } = success(await editor.openEditor())
  success(await editor.saveConfiguration({ configuration: { configId, hidden: true } }))
  const checked = success(await editor.recheck({ base }))
  assert.equal(checked.ledger?.configs[0].hidden, true)
  const request = { configuration: { configId, args: ['draft'] }, base: { ledger: checked.ledger, tasks: checked.tasks }, overwrite: true }
  const text = (await readFile(tasks, 'utf8')).replace('"node"', '"deno"')
  await writeFile(tasks, text)
  const before = await readFile(ledger, 'utf8')
  assert.equal((await editor.saveConfiguration(request)).code, 'config/externally-modified')
  assert.equal(await readFile(ledger, 'utf8'), before)
  assert.equal(await readFile(tasks, 'utf8'), text)
  const latest = success(await editor.recheck({ base: request.base }))
  success(await editor.saveConfiguration({ ...request, base: { ledger: latest.ledger, tasks: latest.tasks } }))
  assert.deepEqual((await json(tasks)).tasks[0].args, ['draft'])
})

test('R-CFG 新建和部分更新都拒绝顶层旧字段，不在合并默认值时静默忽略', async t => {
  const { editor, create, tasks, ledger } = await fixture(t)
  const { configId } = await create('A')
  const contents = () => Promise.all([tasks, ledger].map(file => readFile(file, 'utf8')))
  const before = await contents()
  for (const draft of [{ label: 'B', command: 'node' }, { configId, hidden: true }]) {
    for (const parameter of ['envVars', 'build', 'beforeRun']) {
      const rejected = await editor.saveConfiguration({ mode: draft.configId ? 'update' : 'create', configuration: { ...draft, [parameter]: {} } })
      assert.equal(rejected.code, 'config/invalid')
      assert.equal(rejected.parameter, parameter)
    }
  }
  assert.deepEqual(await contents(), before)
})

test('R-EDIT 覆盖只写本条，不把缺失的相邻任务误报为已经恢复', async t => {
  const { editor, create, tasks } = await fixture(t)
  const { configId } = await create('A')
  await create('B')
  const disk = await json(tasks)
  disk.tasks = disk.tasks.filter(task => task.label === 'A')
  await writeFile(tasks, JSON.stringify(disk))
  const { base } = success(await editor.openEditor())
  const saved = success(await editor.saveConfiguration({ base, overwrite: true, configuration: { configId, command: 'other' } }))
  assert.deepEqual((await json(tasks)).tasks.map(task => [task.label, task.command]), [['A', 'other']])
  assert.deepEqual(saved.appended, [])
  assert.equal('restored' in saved, false)
})

test('R-EDIT 缺少复核基准不允许覆盖', async t => {
  const { editor, create } = await fixture(t)
  const { configId } = await create('A')
  const result = await editor.saveConfiguration({ overwrite: true, configuration: { configId, args: ['draft'] } })
  assert.equal(result.code, 'config/invalid')
  assert.equal(result.parameter, 'base')
})

test('R-EDIT 任务归属清单格式无效时复核和覆盖均返回字段错误，不改盘', async t => {
  const { editor, create, tasks } = await fixture(t)
  const { configId } = await create('A')
  const { base } = success(await editor.openEditor())
  const before = await readFile(tasks, 'utf8')
  for (const managedTaskLabels of [{}, 'A', [null]]) {
    const invalid = { ...base, managedTaskLabels }
    for (const result of [await editor.recheck({ base: invalid }),
      await editor.saveConfiguration({ base: invalid, overwrite: true, configuration: { configId, command: 'other' } })]) {
      assert.equal(result.code, 'config/invalid')
      assert.equal(result.parameter, 'base')
    }
  }
  assert.equal(await readFile(tasks, 'utf8'), before)
})

test('R-EDIT 锁内读取后外部手改账本但不改序号，拒绝覆盖并保留双方原文', async t => {
  let change
  const { editor, create, tasks, ledger } = await fixture(t, { settings: async () => {
    await change?.()
    return { ok: true, settings: { targets: [], sdks: [] } }
  } })
  const { configId } = await create('A')
  const { base } = success(await editor.openEditor())
  const before = await readFile(tasks, 'utf8')
  const edited = await json(ledger)
  edited.configs[0].hidden = true
  change = () => writeFile(ledger, JSON.stringify(edited))
  const saved = await editor.saveConfiguration({ base, overwrite: true, configuration: { configId, args: ['draft'] } })
  assert.equal(saved.code, 'config/conflict')
  assert.equal(await readFile(tasks, 'utf8'), before)
  assert.deepEqual(await json(ledger), edited)
})

test('R-EDIT 外部连续改名：复核认出已认领任务，不用旧账本名把任务改回草稿', async t => {
  const { editor, store, create, tasks } = await fixture(t)
  const { configId } = await create('A')
  await writeFile(tasks, (await readFile(tasks, 'utf8')).replace('"label": "A"', '"label": "B"'))
  const opened = success(await editor.openEditor())
  assert.equal(opened.configs.find(config => config.configId === configId).label, 'B')
  await writeFile(tasks, (await readFile(tasks, 'utf8')).replace('"label": "B"', '"label": "C"'))
  const reviewed = success(await editor.recheck({ base: opened.base }))
  assert.equal(reviewed.changed, true)
  assert.ok(reviewed.diff.files.includes('tasks.json'))
  const before = await readFile(tasks, 'utf8')
  for (const overwrite of [false, true]) {
    const rejected = await editor.saveConfiguration({ base: opened.base, overwrite, configuration: { configId, hidden: true } })
    assert.equal(rejected.code, 'config/externally-modified')
  }
  assert.equal(await readFile(tasks, 'utf8'), before)
  assert.equal(success(await store.read(opened.workspace)).configs[0].label, 'C')
})

test('R-EDIT 被删草稿另存为：使用草稿名称、分组与单项顺序，不复用旧 ID 和批量排序', async t => {
  const { editor, create, ledger } = await fixture(t)
  const { configId } = await create('A', { configId: 'not-the-label' })
  const { base } = success(await editor.openEditor())
  success(await editor.deleteConfiguration({ configId }))
  const configuration = { label: 'My draft', command: 'node', args: ['new'], group: 'Service', order: 42 }
  const saved = success(await editor.saveConfiguration({ mode: 'save-as', missingConfigId: configId, configuration, base, orders: [{ configId, order: 10 }] }))
  assert.notEqual(saved.configId, configId)
  assert.equal(saved.config.label, 'My draft')
  assert.deepEqual(saved.config.args, ['new'])
  assert.equal(saved.config.group, 'Service')
  assert.equal(saved.config.order, configuration.order)
  assert.equal((await json(ledger)).configs[0].order, configuration.order)
  assert.equal(success(await editor.openEditor()).configs[0].order, configuration.order)
})

test('R-PLAN 预览后包管理器变化：旧选择整批拒绝，新选择按实际命令导入', async t => {
  const { workspace, editor, ledger } = await fixture(t)
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'node main.js' } }))
  const preview = success(await editor.scanProjects())
  assert.equal(preview.suggestions[0].command, 'npm')
  await writeFile(join(workspace, 'pnpm-lock.yaml'), '')
  const stale = await editor.importScan({ keys: preview.suggestions.map(item => item.key) })
  assert.equal(stale.reason, 'scan-selection-changed')
  await assert.rejects(readFile(ledger), { code: 'ENOENT' })
  const fresh = success(await editor.scanProjects())
  success(await editor.importScan({ keys: fresh.suggestions.map(item => item.key) }))
  assert.equal((await json(ledger)).configs[0].task.command, 'pnpm')
})

test('R-ID 工作区内保留孤儿编号，不阻塞其他工作区同名配置', async t => {
  const { workspace, editor } = await fixture(t, { orphanIds: ws => ws === workspace ? ['svc'] : ['other'] })
  const save = configId => editor.saveConfiguration({ mode: 'create', configuration: { configId, label: configId, command: 'node' } })
  assert.equal((await save('svc')).reason, 'orphan-record-exists')
  success(await save('other'))
})

test('R-ID 读取拒绝非法编号，按保留名生成的配置可重新打开', async t => {
  const { workspace, store, ledger, create } = await fixture(t)
  const created = await create('CON')
  assert.notEqual(created.configId, 'con')
  const document = await json(ledger)
  for (const id of ['a/b', 'N', 'nul']) {
    document.configs[0].configId = id
    await writeFile(ledger, JSON.stringify(document))
    assert.equal((await store.read(workspace)).reason, 'shape-invalid')
  }
})

for (const [key, value] of [['build', null], ['beforeRun', []]]) {
  test(`R-CFG 不接受顶层 ${key}，读盘与保存同一口径`, async t => {
    const { workspace, editor, store, ledger, create } = await fixture(t)
    const { configId } = await create('A')
    const saved = await editor.saveConfiguration({ configuration: { configId, [key]: value } })
    assert.equal(saved.code, 'config/invalid')
    assert.equal(saved.parameter, key)
    const document = await json(ledger)
    document.configs[0][key] = value
    await writeFile(ledger, JSON.stringify(document))
    assert.equal((await store.read(workspace)).reason, 'shape-invalid')
  })
}

test('R-CFG 显式构建只存在于 hooks，保存、重开与复制保持顺序和参数', async t => {
  const { editor, create, ledger } = await fixture(t)
  const hooks = [{ kind: 'script', command: 'prepare' }, { kind: 'build', command: 'npm', args: ['run', 'build'], cwd: 'src', timeoutMs: 5000 }]
  const { configId } = await create('A', { hooks })
  success(await editor.duplicateConfiguration({ configId }))
  for (const source of [await json(ledger), success(await editor.openEditor())]) {
    assert.equal(source.configs.length, 2)
    for (const row of source.configs) {
      assert.deepEqual(row.hooks, hooks)
      assert.equal('build' in row || 'beforeRun' in row, false)
    }
  }
})

test('R-ENV 仅绑定 SDK 不派生模板，手写命令与参数不被替换', async t => {
  const settings = () => ({ ok: true, settings: { targets: [], sdks: [{ sdkId: 'js', type: 'node' }] } })
  const { editor, create } = await fixture(t, { settings })
  const created = await create('A', { sdkId: 'js', command: 'custom', args: ['a'] })
  const updated = success(await editor.saveConfiguration({ configuration: { configId: created.configId, hidden: true } }))
  for (const config of [created.config, updated.config, success(await editor.openEditor()).configs[0]]) {
    assert.equal(config.command, 'custom')
    assert.deepEqual(config.args, ['a'])
    assert.equal(config.sdkProfileId, undefined)
    assert.equal(config.sdkId, 'js')
  }
})
