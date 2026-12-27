import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { parseTasksText } from '../src/lib/jsonc.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createActionTools } from '../src/tool.mjs'

function success(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply
}

const config = { configId: 'svc', label: 'Web', command: 'node', args: ['old.js'] }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-write-closure-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const dir = join(workspace, '.vscode')
  await mkdir(dir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({ dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: ws => store.read(ws), scanWorkspace: ws => store.scan(ws), inspectWorkspace: ws => store.inspect(ws) })
  t.after(async () => {
    await service.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const [, tool] = createActionTools({ call: (action, args) => service.runAction(action, args, { workspace, workspaceReason: null }) })
  const tasksPath = join(dir, 'tasks.json')
  const ledgerPath = join(dir, 'dsh-tasks.json')
  return {
    service, workspace, store, ledgerPath,
    invoke: args => tool.execute(args, { workspace, workspaceReason: null }),
    seed: () => service.saveConfig({ workspace, configuration: config }).then(success),
    open: () => service.openConfigEditor({ workspace }).then(success),
    ledger: async () => JSON.parse(await readFile(ledgerPath, 'utf8')),
    tasks: () => readFile(tasksPath, 'utf8'),
    setTasks: text => writeFile(tasksPath, text),
  }
}

test('更新旧配置保留 byAi，复制和新建默认归 by-ai，不迁移原组', async t => {
  const fx = await fixture(t)
  const { group } = success(await fx.service.createGroup({ workspace: fx.workspace, name: 'byAi' }))
  success(await fx.service.saveConfig({ workspace: fx.workspace, configuration: { ...config, group: 'byAi' } }))

  const updated = success(await fx.invoke({ action: 'config.save', data: { ...config, label: 'Web v2' } }))
  assert.equal(updated.config.group, 'byAi')
  assert.deepEqual((await fx.ledger()).groups, [group])

  const copy = success(await fx.invoke({ action: 'config.duplicate', id: config.configId }))
  const created = success(await fx.invoke({ action: 'config.save', data: { label: 'API', command: 'node' } }))
  assert.equal(copy.config.group, 'by-ai')
  assert.equal(created.config.group, 'by-ai')
  const disk = await fx.ledger()
  assert.deepEqual(disk.groups.map(item => item.name).sort(), ['by-ai', 'byAi'])
  assert.deepEqual(disk.groups.find(item => item.name === 'byAi'), group)
  assert.deepEqual(Object.fromEntries(disk.configs.map(item => [item.configId, item.group])), {
    [config.configId]: 'byAi', [copy.config.configId]: 'by-ai', [created.config.configId]: 'by-ai',
  })
})

for (const action of ['config.save', 'config.duplicate']) {
  test(`P1-04 ${action} 默认分组复用已有 By-AI，重读仍是同一个组`, async t => {
    const fx = await fixture(t)
    const { group } = success(await fx.service.createGroup({ workspace: fx.workspace, name: 'By-AI' }))
    if (action === 'config.duplicate') await fx.seed()

    const saved = success(await fx.invoke(action === 'config.save' ? { action, data: config } : { action, id: 'svc' }))

    const opened = await fx.open()
    assert.deepEqual(opened.groups, [group])
    assert.equal(saved.config.group, 'By-AI')
    assert.equal(opened.configs.find(item => item.configId === saved.config.configId).group, 'By-AI')
    const disk = await fx.ledger()
    assert.deepEqual(disk.groups, [group])
    assert.equal(disk.configs.find(item => item.configId === saved.config.configId).group, 'By-AI')
  })
}

test('P1-04 已有重复分组只报损坏，不替用户改写文件', async t => {
  const fx = await fixture(t)
  const broken = JSON.stringify({ configs: [], groups: [{ name: 'By-AI' }, { name: 'by-ai' }] })
  await writeFile(fx.ledgerPath, broken)
  const result = await fx.invoke({ action: 'config.save', data: config })
  assert.equal(result.code, 'config/corrupted')
  assert.equal(result.reason, 'duplicate-entry')
  assert.equal(await readFile(fx.ledgerPath, 'utf8'), broken)
  await assert.rejects(fx.tasks(), { code: 'ENOENT' })
})

test('P1-04 事务在写盘前拒绝重复分组候选，原有任务和账本不变', async t => {
  const fx = await fixture(t)
  await fx.seed()
  await fx.open()
  const before = await fx.tasks()
  const ledger = await fx.ledger()
  const result = await fx.store.write(fx.workspace, snapshot => ({
    ledger: { ...snapshot.ledger, groups: [{ name: 'By-AI' }, { name: 'by-ai' }] },
    tasksText: JSON.stringify({ tasks: [...snapshot.tasks.tasks, { label: 'other' }] }),
  }))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'duplicate-entry')
  assert.deepEqual(await fx.ledger(), ledger)
  assert.equal(await fx.tasks(), before)
})

test('P1-05a 事务拒绝下一次打开时不可读的任务结构', async t => {
  const fx = await fixture(t)
  await fx.seed()
  await fx.open()
  const before = await fx.tasks()
  const ledger = await fx.ledger()
  const result = await fx.store.write(fx.workspace, snapshot => ({
    ledger: snapshot.ledger, tasksText: '{"tasks": {}}',
  }))
  assert.equal(result.ok, false)
  assert.equal(await fx.tasks(), before)
  assert.deepEqual(await fx.ledger(), ledger)
})

const other = { label: '手写任务', type: 'shell', command: 'echo hi', dependsOn: ['other'] }
const managed = {
  label: 'Web', type: 'process', command: 'node', args: ['old.js'],
  options: { shell: { executable: 'bash', args: ['-c'] } },
  presentation: { reveal: 'silent' }, problemMatcher: ['$tsc'],
}
const documentOf = (task, indent) => JSON.stringify({ version: '2.0.0', tasks: [task, other] }, null, indent)

for (const { title, changes, indent, overwrite } of [
  { title: '修改参数保留 options.shell', changes: { args: ['new.js'] }, indent: 2 },
  { title: '改名保留 presentation 和 problemMatcher', changes: { label: 'Server' }, indent: 2 },
  { title: '覆盖时改名并修改参数保留原任务扩展', changes: { label: 'Server', args: ['new.js'] }, indent: 2, overwrite: true },
  { title: '单行 JSON 更新后仍能解析', changes: { args: ['compact.js'] } },
]) {
  test(`P1-05a 编辑器${title}，不移动或改写相邻任务`, async t => {
    const fx = await fixture(t)
    await fx.seed()
    await fx.setTasks(documentOf(managed, indent))
    const { base, configs } = await fx.open()

    success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite,
      configuration: { ...configs[0], ...changes } }))

    const actual = JSON.parse(await fx.tasks())
    assert.deepEqual(actual.tasks, [{ ...managed, ...changes }, other])
    const reopened = await fx.open()
    assert.equal(reopened.configs[0].label, changes.label ?? 'Web')
    assert.deepEqual(reopened.configs[0].args, changes.args ?? ['old.js'])
  })
}

test('P1-05a JSONC 更新嵌套选项时保留注释、BOM、换行和外部选项', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const text = '\uFEFF' + documentOf(managed, 2).replace('"shell":', '// 外部选项\n        "shell":').replaceAll('\n', '\r\n')
  await fx.setTasks(text)
  const { base, configs } = await fx.open()
  const options = { cwd: 'src', env: { X: '1' } }

  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base,
    configuration: { ...configs[0], options } }))

  const saved = await fx.tasks()
  const parsed = success(parseTasksText(saved))
  assert.equal(parsed.bom, true)
  assert.ok(saved.includes('// 外部选项\r\n        "shell":'))
  assert.doesNotMatch(saved, /(?<!\r)\n/)
  assert.deepEqual(parsed.value.tasks, [{ ...managed, options: { ...options, ...managed.options } }, other])
})

test('P1-05a 覆盖保存不接管没有标签的用户任务', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const userTask = { type: 'npm', script: 'build', problemMatcher: [] }
  await fx.setTasks(JSON.stringify({ version: '2.0.0', tasks: [managed, userTask] }, null, 2))
  const { base, configs } = await fx.open()
  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite: true,
    configuration: { ...configs[0], label: 'Server' } }))
  assert.deepEqual(JSON.parse(await fx.tasks()).tasks, [{ ...managed, label: 'Server' }, userTask])
})

test('P1-05a 覆盖改名不改写另一条配置对应的任务块', async t => {
  const fx = await fixture(t)
  await fx.seed()
  success(await fx.service.saveConfig({ workspace: fx.workspace, configuration: { label: 'API', command: 'go' } }))
  const sibling = '{ "label": "API", "command": "go", "type": "process", "presentation": {"echo":false} }'
  await fx.setTasks(`{"version":"2.0.0","tasks":[${JSON.stringify(managed)},${sibling}]}`)
  const { base, configs } = await fx.open()
  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite: true,
    configuration: { ...configs.find(item => item.configId === 'svc'), label: 'Server' } }))
  assert.ok((await fx.tasks()).includes(sibling))
})

test('P1-05a 覆盖改名仅修改已认领的首条，后续同名用户任务不阻止原位改名', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const personal = '{ "label": "Web", "type": "process", "command": "personal", "dependsOn": ["other"] }'
  const text = `{"version":"2.0.0","tasks":[${JSON.stringify(managed)},${personal}]}`
  await fx.setTasks(text)
  const { base, configs } = await fx.open()

  const saved = success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite: true,
    configuration: { ...configs[0], label: 'Server' } }))

  assert.equal(await fx.tasks(), text.replace('"label":"Web"', '"label":"Server"'))
  assert.deepEqual(saved.notReplaced, [])
  assert.deepEqual(saved.appended, [])
  assert.equal((await fx.open()).configs[0].label, 'Server')
  assert.equal((await fx.ledger()).configs[0].task.taskLabel, 'Server')
})

test('P1-05a 覆盖改名认可打开时已读到的外部参数，保留随后新增的用户任务', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const current = { ...managed, args: ['external.js'] }
  await fx.setTasks(JSON.stringify({ version: '2.0.0', tasks: [current] }))
  const { base, configs } = await fx.open()
  assert.deepEqual(configs[0].args, ['external.js'])
  const text = documentOf(current, 2)
  await fx.setTasks(text)

  const saved = success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite: true,
    configuration: { ...configs[0], label: 'Server' } }))

  assert.equal(await fx.tasks(), text.replace('"label": "Web"', '"label": "Server"'))
  assert.deepEqual(saved.notReplaced, [])
  assert.deepEqual(saved.appended, [])
  assert.deepEqual((await fx.ledger()).configs[0].task, { taskLabel: 'Server', command: 'node', args: ['external.js'] })
})

test('P1-05a 覆盖改名时旧名首条不再符合已读版本，拒绝追加而非丢失扩展', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const { base, configs } = await fx.open()
  const text = documentOf({ ...managed, command: 'personal' }, 2)
  await fx.setTasks(text)
  const ledger = await fx.ledger()

  const result = await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base, overwrite: true,
    configuration: { ...configs[0], label: 'Server' } })

  assert.equal(result.code, 'config/externally-modified')
  assert.equal(await fx.tasks(), text)
  assert.deepEqual(await fx.ledger(), ledger)
})

for (const field of ['args', 'env']) {
  test(`P1-05a 修改 ${field} 中的一项时，其他成员的注释与字节保持不变`, async t => {
    const fx = await fixture(t)
    const args = ['start.js', 'old']
    const env = { PROFILE: 'default', USER: 'alice' }
    success(await fx.service.saveConfig({ workspace: fx.workspace, configuration: { ...config, args, options: { env } } }))
    const text = documentOf({ ...managed, args, options: { ...managed.options, env } })
      .replace('"start.js"', '/* entrypoint */"start.js"')
      .replace('"PROFILE"', '// profile\n "PROFILE"')
    await fx.setTasks(text)
    const { base, configs } = await fx.open()
    const changes = field === 'args' ? { args: ['start.js', 'new'] } : { options: { env: { ...env, USER: 'bob' } } }

    success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base,
      configuration: { ...configs[0], ...changes } }))

    assert.equal(await fx.tasks(), field === 'args' ? text.replace('"old"', '"new"') : text.replace('"alice"', '"bob"'))
  })
}

test('P1-05a 参数和环境变量增删时保留未改项注释、尾逗号与外部选项', async t => {
  const fx = await fixture(t)
  const args = ['start.js', 'old']
  const env = { PROFILE: 'default', USER: 'alice' }
  success(await fx.service.saveConfig({ workspace: fx.workspace, configuration: { ...config, args, options: { env } } }))
  const text = documentOf({ ...managed, args, options: { ...managed.options, env } })
    .replace('["start.js","old"]', '[/* entrypoint */"start.js" /* , */,"old",]')
    .replace('"PROFILE"', '// profile\n "PROFILE"')
  await fx.setTasks(text)

  for (const nextArgs of [['start.js'], ['start.js', 'new', '--port']]) {
    const { base, configs } = await fx.open()
    const nextEnv = { PROFILE: 'default', PORT: '123' }
    success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base,
      configuration: { ...configs[0], args: nextArgs, options: { env: nextEnv } } }))
    const saved = await fx.tasks()
    assert.ok(saved.includes('/* entrypoint */"start.js"'))
    assert.ok(saved.includes('/* , */'))
    assert.ok(saved.includes('// profile\n "PROFILE"'))
    const { tasks } = success(parseTasksText(saved)).value
    assert.deepEqual(tasks, [{ ...managed, args: nextArgs, options: { ...managed.options, env: nextEnv } }, other])
  }
})

test('P1-05a 清空参数不误删行注释中的逗号', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const text = documentOf(managed).replace('"old.js"', '"old.js"// ,\n// ,\n')
  await fx.setTasks(text)
  const { base, configs } = await fx.open()
  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base,
    configuration: { ...configs[0], args: [] } }))
  assert.equal(await fx.tasks(), text.replace('"old.js"', ''))
})

test('P1-05a 清空受管参数和选项时保留前后扩展和注释，后置 version 规范化后仍可解析', async t => {
  const fx = await fixture(t)
  await fx.seed()
  const options = { cwd: 'src', env: { X: '1' } }
  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', configuration: { ...config, options } }))
  const task = { ...managed, options: { ...managed.options, ...options }, dependsOn: ['other'] }
  await fx.setTasks(JSON.stringify({ tasks: [task, other], version: 2 }).replace('"cwd":', '/* 保留 */ "cwd":'))
  const { base, configs } = await fx.open()
  success(await fx.service.saveConfigEditor({ workspace: fx.workspace, mode: 'update', base,
    configuration: { ...configs[0], args: [], options: { cwd: null, env: {} } } }))
  const text = await fx.tasks()
  const parsed = success(parseTasksText(text))
  assert.equal(parsed.value.version, '2.0.0')
  assert.ok(text.includes('/* 保留 */'))
  assert.deepEqual(parsed.value.tasks, [{ ...managed, args: [] }, other])
})

test('P1-05b PATCH 元数据改名以外部修改后的当前任务为准，回执、重读与两份文件一致', async t => {
  const fx = await fixture(t)
  const { revision } = await fx.seed()
  const current = { ...managed, args: ['external.js'] }
  await fx.setTasks(documentOf(current, 2))

  const result = success(await fx.service.patchConfigMeta({ workspace: fx.workspace, configId: 'svc',
    expectedRevision: revision, patch: { label: 'Server' } }))

  const disk = JSON.parse(await fx.tasks())
  const opened = await fx.open()
  const ledger = await fx.ledger()
  assert.deepEqual(result.config.args, ['external.js'])
  assert.deepEqual(disk.tasks, [{ ...current, label: 'Server' }, other])
  assert.equal(result.config.label, 'Server')
  assert.deepEqual(ledger.configs[0].task, { taskLabel: 'Server', command: 'node', args: ['external.js'] })
  assert.deepEqual(opened.configs[0].args, result.config.args)
  assert.equal(opened.configs[0].label, result.config.label)
  assert.equal(opened.revision, result.revision)
})
