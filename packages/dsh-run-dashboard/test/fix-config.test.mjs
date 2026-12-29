import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { beginListDrag } from '../src/client-list/drag.js'
import { RECONCILE_NOTE_TEXT } from '../src/client-list/detail.js'
import { applySaveFailure, bannerOf, editDraft, openConfigEditor, submitSave } from '../src/client-editor.js'
import { SAVE_ACTION, saveFailureOf } from '../src/editor-page.js'
import { rewriteTasks } from '../src/lib/config-projection.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { withGroupMetadata } from '../src/lib/ledger.mjs'
import { scanProject } from '../src/lib/project-scan.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { reduceSequence, visibleConfigRows } from '../src/model/list.js'
import { createOnceReads } from '../src/model/once.js'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-config-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'ws')
  const tasks = join(workspace, '.vscode', 'tasks.json')
  const ledger = join(workspace, '.vscode', 'dsh-tasks.json')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const faults = {}
  const store = createWorkspaceStore({ dataDir, settingsStore, afterTasksReplace: () => faults.afterWrite?.() })
  const service = createService({ dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: ws => store.read(ws), scanWorkspace: ws => store.scan(ws), spawnProcess: fakeSpawnProcess })
  t.after(async () => {
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const save = async configuration => success(await service.saveConfig({ workspace, configuration })).config
  const act = (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true })
  const files = () => Promise.all([tasks, ledger].map(file => readFile(file, 'utf8')))
  return { workspace, dataDir, tasks, ledger, store, service, faults, save, act, files }
}

for (const kind of ['保存', '删除', '导入', '重建']) {
  test(`01 两个任务数组：${kind}拒绝写入并指出重复键，两份文件保持原样`, async t => {
    const { workspace, tasks, service, files, save } = await fixture(t)
    const { configId } = await save({ label: 'web', command: 'node' })
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'node app' } }))
    const { key } = success(await service.scanConfigProjects({ workspace })).suggestions[0]
    const original = JSON.parse(await readFile(tasks, 'utf8')).tasks
    await writeFile(tasks, `{"tasks":[{"label":"personal","type":"shell","command":"echo"}],"tasks":${JSON.stringify(original)}}`)
    const before = await files()
    const result = await ({
      保存: () => service.saveConfig({ workspace, configuration: { configId, command: 'echo' } }),
      删除: () => service.deleteConfig({ workspace, configId }),
      导入: () => service.importConfigSuggestions({ workspace, keys: [key] }),
      重建: () => service.rebuildTasksFile({ workspace, confirm: true }),
    })[kind]()
    assert.deepEqual(await files(), before)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'config/corrupted')
    assert.match(result.detail, /重复.*tasks/)
  })
}

test('01 同一对象内转义后的重复键也拒绝；不同任务的同名键不冲突，删除保留手写任务', async t => {
  const { tasks, service, workspace, save } = await fixture(t)
  const personal = '{"label":"personal","type":"shell","command":"echo"}'
  await writeFile(tasks, `{ "tasks": [${personal}] }`)
  const { configId } = await save({ label: 'web', command: 'node' })
  success(await service.deleteConfig({ workspace, configId }))
  const text = await readFile(tasks, 'utf8')
  assert.ok(text.includes(personal))
  assert.deepEqual(JSON.parse(text).tasks, [JSON.parse(personal)])
  const bad = parseTasksText(String.raw`{"tasks":[{"label":"a","\u006cabel":"b"}]}`)
  assert.equal(bad.ok, false)
  assert.match(bad.message, /重复.*label/)
})

test('19 尾注释不完整：锁内和双读返回损坏诊断，保存不改动原文', async t => {
  const { tasks, store, service, workspace, save, files } = await fixture(t)
  await save({ label: 'a', command: 'node' })
  await writeFile(tasks, '{"tasks":[]} /*')
  const before = await files()
  for (const read of [store.read, store.scan]) {
    const result = await read(workspace)
    assert.equal(result.corrupted, true)
    assert.equal(result.reason, 'syntax-error')
    assert.match(result.detail, /注释/)
  }
  const failure = await service.saveConfig({ workspace, configuration: { label: 'b', command: 'echo' } })
  assert.equal(failure.ok, false)
  assert.match(saveFailureOf(failure).text, /语法.*注释/)
  assert.match((await service.runAction('scan', { part: 'suggestions' }, { workspace })).detail, /tasks\.json.*位置.*注释/)
  for (const action of ['scan', 'config.get', 'config.delete']) {
    const response = await service.runAction(action, action === 'scan' ? { part: 'configs' } : { configId: 'a', confirm: true }, { workspace })
    assert.match(response.detail ?? '', /tasks\.json.*位置.*注释/, JSON.stringify(response))
  }
  assert.deepEqual(await files(), before)
})

test('02 原生任务被外改：模板命令用于检索、详情、预检和实际执行，原文仍参与冲突复核', async t => {
  const { tasks, workspace, dataDir, service, save, act, files } = await fixture(t)
  for (const name of ['old', 'new']) await writeFile(join(workspace, `${name}.js`), `console.log('${name}-marker')`)
  const { configId } = await save({ label: 'web', sdkProfileId: 'node', sdkValues: { entry: 'old.js' } })
  const original = success(await service.openConfigEditor({ workspace }))
  const text = (await readFile(tasks, 'utf8')).replace('old.js', 'new.js')
  await writeFile(tasks, text)
  const before = await files()
  const current = success(await service.openConfigEditor({ workspace }))
  assert.deepEqual(current.base.tasks[0].args, ['new.js'])
  assert.deepEqual(current.base.ledger.configs[0].args, ['old.js'])
  assert.equal((await service.saveConfigEditor({ workspace, base: original.base, configuration: { configId, hidden: true } })).code, 'config/externally-modified')
  success(await act('config.check', { configId }))
  const { runId } = success(await act('start', { configId }))
  const ended = success(await act('wait', { runId, until: 'exit', timeoutMs: 5000 }))
  assert.equal(ended.exitCode, 0)
  assert.equal((await readFile(logPathIn(dataDir, workspace, configId), 'utf8')).trim(), 'old-marker')
  assert.deepEqual(await files(), before)
  const detail = success(await act('config.get', { configId })).config
  const lookup = q => act('scan', { part: 'configs', q })
  const found = success(await lookup('old.js')).items
  assert.deepEqual(found.map(item => item.configId), [configId])
  assert.equal(found[0].nextAction, 'start')
  assert.equal(found[0].templateOverride, true)
  assert.equal(detail.templateOverride, true)
  assert.deepEqual(success(await lookup('new.js')).items, [])
  for (const row of [current.configs[0], found[0], detail]) assert.deepEqual(row.args, ['old.js'])
  const notice = current.configs[0].reviewNotice
  assert.match(RECONCILE_NOTE_TEXT[notice.type](notice), /模板/)
  const copy = success(await service.duplicateConfig({ workspace, configId }))
  assert.deepEqual(copy.config.args, ['old.js'])
  assert.deepEqual(JSON.parse(await readFile(tasks, 'utf8')).tasks.map(task => task.args), [['new.js'], ['old.js']])
})

test('02 更新自定义模板后，扫描和导入按新命令去重，旧的任务投影不冒充已添加', async t => {
  const { tasks, workspace, service, save, act } = await fixture(t)
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { preview: 'echo p', dev: 'echo d' } }))
  const profile = name => ({ schemaVersion: 1, id: 'custom', name: '自定义', run: { executable: 'npm', args: ['run', name] } })
  success(await service.saveSdkProfile(profile('preview')))
  const { configId } = await save({ label: 'web', sdkProfileId: 'custom', sdkValues: {} })
  success(await service.saveSdkProfile(profile('dev'), profile('preview')))
  const { suggestions } = success(await service.scanConfigProjects({ workspace }))
  const dev = suggestions.find(item => item.args.at(-1) === 'dev')
  const preview = suggestions.find(item => item.args.at(-1) === 'preview')
  assert.deepEqual([dev.existingConfigId, preview.existing], [configId, false])
  const result = success(await service.importConfigSuggestions({ workspace, keys: [dev.key, preview.key] }))
  assert.deepEqual([result.added, result.skipped], [1, 1])
  assert.deepEqual(success(await act('config.get', { configId })).config.args, ['run', 'dev'])
  assert.deepEqual(success(await act('config.get', { configId: result.configIds[0] })).config.args, ['run', 'preview'])
  assert.deepEqual(JSON.parse(await readFile(tasks, 'utf8')).tasks[0].args, ['run', 'preview'])
  success(await service.removeSdkProfile('custom'))
  assert.equal((await act('start', { configId })).reason, 'sdk-profile-not-found')
})

test('31 运行摘要区分账本不可读与已删，修复后能重取标题', async t => {
  const { service, tasks, save, act } = await fixture(t)
  const { configId } = await save({ label: '标题', command: 'node', args: ['-e', 'process.exit(0)'] })
  const { runId } = success(await act('start', { configId }))
  success(await act('wait', { runId, until: 'exit', timeoutMs: 5000 }))
  const text = await readFile(tasks, 'utf8')
  await writeFile(tasks, `${text} /*`)
  assert.equal((await service.readRunDisplay(runId)).code, 'config/corrupted')
  await writeFile(tasks, text)
  assert.equal(success(await service.readRunDisplay(runId)).config.label, '标题')
})

test('02 模板已删时保留名称占用，但不把原生投影当作已添加命令', async t => {
  const { workspace, service, save } = await fixture(t)
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'echo d' } }))
  success(await service.saveSdkProfile({ schemaVersion: 1, id: 'custom', name: '预览', run: { executable: 'npm', args: ['run', 'dev'] } }))
  await save({ label: 'web', sdkProfileId: 'custom', sdkValues: {} })
  success(await service.removeSdkProfile('custom'))
  const dev = success(await service.scanConfigProjects({ workspace })).suggestions.find(item => item.args.at(-1) === 'dev')
  assert.equal(dev.existing, false)
  assert.equal(success(await service.importConfigSuggestions({ workspace, keys: [dev.key] })).added, 1)
})

test('20 Cargo 自定义入口不依赖约定目录；同名来源只生成一次建议', async t => {
  const { workspace } = await fixture(t)
  await mkdir(join(workspace, 'tools'))
  await writeFile(join(workspace, 'tools', 'server.rs'), 'fn main() {}')
  await writeFile(join(workspace, 'Cargo.toml'), '[package]\nname="a"\n[[bin]]\nname="server"\npath="tools/server.rs"')
  const read = async () => success(await scanProject(workspace)).suggestions.map(item => [item.command, ...item.args])
  assert.deepEqual(await read(), [['cargo', 'run', '--bin', 'server']])
  await mkdir(join(workspace, 'src', 'bin'), { recursive: true })
  await writeFile(join(workspace, 'src', 'bin', 'server.rs'), 'fn main() {}')
  assert.deepEqual(await read(), [['cargo', 'run', '--bin', 'server']])
})

function dragIntoGroup(snapshot, configId, member) {
  const { window } = new JSDOM(`<div class="rd-list"><div class="rd-row" data-config-id="${configId}"></div><div class="rd-row" data-config-id="${member}"></div></div>`)
  try {
    const [source, target] = window.document.querySelectorAll('.rd-row')
    target.getBoundingClientRect = () => ({ top: 40, bottom: 60, left: 0, right: 100 })
    let batch
    beginListDrag({ currentTarget: source, clientX: 0, clientY: 0, pointerId: 1 }, { kind: 'config', configId }, snapshot,
      (_, patch) => { batch = patch })
    for (const type of ['pointermove', 'pointerup']) {
      window.dispatchEvent(Object.assign(new window.MouseEvent(type, { clientX: 10, clientY: 55 }), { pointerId: 1 }))
    }
    assert.ok(batch, '松手应产生提交载荷')
    return batch
  } finally { window.close() }
}

test('21 两侧紧邻时向分组末尾插入，不能把整组移动到右邻之后', async t => {
  const { service, workspace, save, store } = await fixture(t)
  success(await service.createGroup({ workspace, name: 'G' }))
  for (const [label, order, group] of [['b', 1], ['c', 3, 'G'], ['x', 5], ['d', 9]]) {
    await save({ configId: label, label, order, command: 'node', group })
  }
  const before = success(await store.read(workspace))
  const batch = dragIntoGroup(before, 'd', 'c')
  success(await service.reorderConfigs({ workspace, ...batch, expectedRevision: before.revision }))
  const units = reduceSequence(success(await store.read(workspace)))
  assert.deepEqual(units.map(unit => unit.configId ?? unit.group), ['b', 'G', 'x'])
  assert.deepEqual(units[1].members.map(member => member.configId), ['c', 'd'])
})

for (const first of [1000, 2000]) {
  test(`21 相邻键触发整体重排，拖入成员键为 ${first} 的分组后提交并重读原始落点`, async t => {
    const { service, workspace, save, store } = await fixture(t)
    success(await service.createGroup({ workspace, name: 'G' }))
    for (const [label, order, group] of [['a', 0], ['b', 1], ['z', 5000, 'G'], ['c', first, 'G'], ['d', 6000]]) {
      await save({ configId: label, label, order, command: 'node', group })
    }
    const before = success(await store.read(workspace))
    const batch = dragIntoGroup(before, 'd', 'c')
    success(await service.reorderConfigs({ workspace, ...batch, expectedRevision: before.revision }))
    const units = reduceSequence(success(await store.read(workspace)))
    assert.deepEqual(units.map(unit => unit.configId ?? unit.group), ['a', 'b', 'G'])
    assert.deepEqual(units[2].members.map(member => member.configId), ['c', 'd', 'z'])
  })
}

test('22 保存写入时外部再次修改：留住原文与草稿，要求核对，不能作为普通冲突覆盖', async t => {
  const { workspace, tasks, ledger, service, faults, save } = await fixture(t)
  const { configId } = await save({ label: 'web', command: 'node' })
  const opened = await openConfigEditor({ entry: 'manage', configId, request: () => service.openConfigEditor({ workspace }) })
  const state = editDraft(opened.state, configId, { command: 'other' })
  const external = '{"tasks":[{"label":"personal"}]}'
  faults.afterWrite = async () => {
    await writeFile(tasks, external)
    await writeFile(ledger, '{}')
  }
  const request = (_, { body }) => service.saveConfigEditor({ workspace, ...JSON.parse(body) })
  const saved = await submitSave({ state, request, action: SAVE_ACTION.UPDATE })
  assert.equal(saved.result.keptExternal, true)
  assert.equal(await readFile(tasks, 'utf8'), external)
  const locked = applySaveFailure(state, saved.failure)
  assert.equal(locked.readOnly, true)
  assert.equal(locked.drafts.get(configId).command, 'other')
  const banner = bannerOf(locked)
  assert.match(banner.text, /保留.*外部/)
  assert.equal(banner.actions.includes('overwrite'), false)
})

test('22 回滚失败必须先核对，普通字段校验失败仍可编辑', () => {
  const locked = applySaveFailure({}, saveFailureOf({ ok: false, code: 'workspace/unavailable', restoreFailed: true, inconsistent: true }))
  assert.equal(locked.readOnly, true)
  assert.match(bannerOf(locked).text, /不一致.*核对/)
  assert.equal(saveFailureOf({ code: 'config/invalid', parameter: 'label' }).locked, false)
})

test('36 临时组大小写异名：首次覆盖与增量校准都只显示每个成员一次，不改变持久组', () => {
  const name = 'By-AI-Once'
  const once = 'by-ai-once'
  const persistent = { loaded: { id: 'w', path: '/w' }, groups: [{ name }], configs: [{ configId: 'a', order: 0, group: name }] }
  const configId = 'ai-once:1'
  const config = { configId, group: once, order: 1, ephemeral: true, onceRun: { runId: configId, configId, workspace: '/w' } }
  const snapshot = { workspace: '/w', configs: [config], groups: [{ name: once, ephemeral: true }] }
  const reads = createOnceReads()
  const initial = { groups: withGroupMetadata(persistent.groups, once, { ephemeral: true }), configs: [...persistent.configs, config] }
  const updated = reads.merge(reads.begin('w'), persistent, persistent, snapshot)
  for (const state of [initial, updated]) {
    const units = reduceSequence(state)
    assert.deepEqual(visibleConfigRows(units).map(row => row.configId), ['a', configId])
    assert.deepEqual(state.groups, [{ name }])
  }
  assert.equal(persistent.configs.length, 1)
})

test('批量追加保持 BOM、换行、缩进、逗号和用户注释，结果与逐条追加相同', () => {
  const pending = ['a', 'b', 'c'].map(label => ({ label, task: { label, command: 'node', args: [label] } }))
  for (const source of ['{"tasks":[]}', '\uFEFF{\r\n\t"tasks": [\r\n\t\t{"label":"p"}, // 注释\r\n\t]\r\n}',
    '{\n    "tasks": [\n    ]\n}', '{"tasks":[{"label":"p"} /* 保留 */]}']) {
    let expected = source
    for (const item of pending) expected = success(rewriteTasks(expected, { pending: [item] })).text
    const result = success(rewriteTasks(source, { pending }))
    assert.deepEqual(result.appended, ['a', 'b', 'c'])
    assert.equal(result.text, expected)
    assert.deepEqual(success(parseTasksText(result.text)).value.tasks.slice(-3).map(task => task.label), ['a', 'b', 'c'])
  }
})
