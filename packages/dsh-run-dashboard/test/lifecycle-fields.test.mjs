// 构建和脚本必须在同一有序步骤列表里，脚本文本读写保真。
//
// 另附 r24 L143:账本事务(只改 hidden 之类)候选 tasks.json 语义相等时跳过投影写,
// 所以任务文件的字节与 mtime 都不该变。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { normalizeConfig } from '../src/lib/ledger.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lifecycle-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  try {
    return await fn({ dir, workspace, dataDir })
  } finally {
    await safeRm(dir)
  }
}

// 磁盘上的一条配置:任务副本对得上,额外字段由用例给
const supplementOf = (extra) => ({
  version: 1,
  configs: [
    {
      configId: 'c1',
      label: 'C1',
      group: null,
      hidden: false,
      order: 1000,
      targetId: null,
      task: { taskLabel: 'C1', command: 'node', args: ['-e', '1'], options: { cwd: null, env: {} } },
      ...extra,
    },
  ],
  groups: [],
  retiredIds: [],
})

const seed = async (workspace, extra) => {
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(supplementOf(extra), null, 2)}\n`, 'utf8')
  // 产品写出的 DSH 任务恒带 options.cwd(编辑器口径),种子必须同形,否则 digest 对不上
  const tasks = [{ label: 'C1', type: 'process', command: 'node', args: ['-e', '1'], options: { cwd: '${workspaceFolder}' } }]
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`, 'utf8')
}

// ---- 读取侧结构校验(L224 指向第 5 节) ----

const scripts = commands => commands.map(command => ({kind:'script', command}))
test('生命周期:显式构建与脚本顺序读写一致', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {
      hooks: [{kind:'build', command: 'node', args: ['-e', '1'], cwd: '.', timeoutMs: 2000 }, ...scripts(['echo a', 'echo b'])],
    })
    const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
    const scan = await store.scan(workspace)
    assert.equal(scan.ok, true, JSON.stringify(scan).slice(0, 200))
    const config = scan.configs.find((item) => item.configId === 'c1')
    assert.deepEqual(config.hooks, [{kind:'build', command: 'node', args: ['-e', '1'], cwd: '.', timeoutMs: 2000 }, {kind:'script',command:'echo a'}, {kind:'script',command:'echo b'}])
  })
})

test('生命周期:省略步骤与显式空数组均无准备步骤', async () => {
  for (const extra of [{ hooks: [] }, {}]) {
    await withWorkspace(async ({ workspace, dataDir }) => {
      await seed(workspace, extra)
      const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
      const scan = await store.scan(workspace)
      assert.equal(scan.ok, true, `${JSON.stringify(extra)} 不该被当成损坏`)
      const config = scan.configs.find((item) => item.configId === 'c1')
      assert.equal(Object.hasOwn(config, 'build'), false)
      assert.deepEqual(config.hooks ?? [], [])
    })
  }
})

test('生命周期:build 的每个字段不合法都按 shape-invalid 报,不静默丢字段', async () => {
  const cases = [
    { build: { command: 42 }, field: 'build.command' },
    { build: { command: '   ' }, field: 'build.command' },
    { build: { command: 'node', args: 'x' }, field: 'build.args' },
    { build: { command: 'node', args: ['ok', 42] }, field: 'build.args' },
    { build: { command: 'node', cwd: 42 }, field: 'build.cwd' },
    { build: { command: 'node', timeoutMs: 0 }, field: 'build.timeoutMs' },
    { build: { command: 'node', timeoutMs: -1 }, field: 'build.timeoutMs' },
    { build: { command: 'node', timeoutMs: 1.5 }, field: 'build.timeoutMs' },
    { build: 'node', field: 'build' },
    { build: ['echo'], field: 'build' },
  ]
  for (const item of cases) {
    await withWorkspace(async ({ workspace, dataDir }) => {
      const shape = item.field === 'build' ? item.build : {kind:'build', ...item.build}
      await seed(workspace, { hooks: [shape] })
      const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
      const scan = await store.scan(workspace)
      assert.equal(scan.ok, false, `${JSON.stringify(item.build)} 该被判损坏`)
      assert.equal(scan.reason, 'shape-invalid')
      assert.ok(scan.detail.includes(item.field.replace('build','hooks[0]')), `${JSON.stringify(item.build)} 要指出字段`)
    })
  }
})

test('生命周期:非法步骤数组按 shape-invalid 报', async () => {
  for (const value of ['echo a', { steps: ['a'] }, ['echo a', 42], ['echo a', null]]) {
    await withWorkspace(async ({ workspace, dataDir }) => {
      await seed(workspace, { hooks: value })
      const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
      const scan = await store.scan(workspace)
      assert.equal(scan.ok, false, `${JSON.stringify(value)} 该被判损坏`)
      assert.equal(scan.reason, 'shape-invalid')
      assert.match(String(scan.detail ?? ''), /hooks/)
    })
  }
})

// ---- 空白项:合法项,读写都保留 ----

test('生命周期:脚本空白项读盘后原样保留', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, { hooks: scripts(['', '   ', 'echo a', '\t']) })
    const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
    const scan = await store.scan(workspace)
    assert.equal(scan.ok, true)
    assert.deepEqual(scan.configs.find((item) => item.configId === 'c1').hooks.map(h=>h.command), ['', '   ', 'echo a', '\t'], '空白项一个都不能少')
  })
})

test('生命周期:normalizeConfig 不再过滤空白项', () => {
  const normalized = normalizeConfig({
    configId: 'x',
    label: 'X',
    task: { taskLabel: 'X', command: 'node' },
    hooks: scripts(['', '  ', 'echo a']),
  })
  assert.deepEqual(normalized.hooks.map(h=>h.command), ['', '  ', 'echo a'], '写入路径也要保留空白项')
})

test('生命周期:含空白项的脚本步骤保存后读回不变', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, { hooks: scripts(['', '   ', 'echo a']) })
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      // 只改 hidden:账本事务。空白项必须原样写回,不许被过滤掉
      const saved = await service.saveConfigEditor({
        workspace,
        mode: 'update',
        configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hooks: scripts(['', '   ', 'echo a']), hidden: true },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
      const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.deepEqual(disk.configs[0].hooks.map(h=>h.command), ['', '   ', 'echo a'], '写回时空白项仍在')
      const scan = await store.scan(workspace)
      assert.deepEqual(scan.configs.find((item) => item.configId === 'c1').hooks.map(h=>h.command), ['', '   ', 'echo a'])
    } finally {
      await service.shutdown()
    }
  })
})

// ---- r24 L143:纯生命周期改动跳过投影写 ----

test('L143:只改 hidden 的保存不重写 tasks.json(字节与 mtime 都不变)', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {})
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      const created = await service.saveConfigEditor({
        workspace,
        mode: 'create',
        configuration: { configId: 'lc', label: '生命周期', command: process.execPath, args: ['-e', '1'] },
      })
      assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const bytesBefore = await readFile(tasksPath, 'utf8')
      const statBefore = await stat(tasksPath)
      // 时间戳精度足够区分一次写入
      await new Promise((resolve) => setTimeout(resolve, 60))

      const saved = await service.saveConfigEditor({
        workspace,
        mode: 'update',
        configuration: { configId: 'lc', label: '生命周期', command: process.execPath, args: ['-e', '1'], hidden: true },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
      assert.equal(await readFile(tasksPath, 'utf8'), bytesBefore, '账本事务不重写任务文件')
      assert.equal((await stat(tasksPath)).mtimeMs, statBefore.mtimeMs, '连 mtime 都不该变')
      const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.equal(disk.configs.find((item) => item.configId === 'lc').hidden, true, '账本那边确实改了')
    } finally {
      await service.shutdown()
    }
  })
})

test('L143:改 build 也是账本事务,同样不重写 tasks.json', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {})
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const bytesBefore = await readFile(tasksPath, 'utf8')
      const statBefore = await stat(tasksPath)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const saved = await service.saveConfigEditor({
        workspace,
        mode: 'update',
        configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hooks: [{ kind: 'build', command: 'node', args: ['-e', '2'] }] },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300))
      assert.equal(await readFile(tasksPath, 'utf8'), bytesBefore, '改 build 不该碰任务文件')
      assert.equal((await stat(tasksPath)).mtimeMs, statBefore.mtimeMs)
      const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.deepEqual(disk.configs[0].hooks, [{ kind: 'build', command: 'node', args: ['-e', '2'] }], '构建步骤落在账本里')
    } finally {
      await service.shutdown()
    }
  })
})

test('L143:真改了命令的保存照常重写 tasks.json', async () => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {})
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      const saved = await service.saveConfigEditor({
        workspace,
        mode: 'update',
        configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '999'] },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300))
      const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
      assert.deepEqual(tasks.tasks.find((task) => task.label === 'C1').args, ['-e', '999'], '投影事务必须真的写')
    } finally {
      await service.shutdown()
    }
  })
})

// ---- r24 L130 / L129:跳写不得吞掉必需的投影规范化 ----
//
// version 与 DSH 任务的 type 都**不在**任务指纹口径里(taskSemantics 只取
// label/command/args/cwd/env 与未声明字段),所以「任务指纹相等」推不出「没什么要写的」。
// 这两条守的是:磁盘还欠规范化时必须照常写盘,否则规范化永远落不了地。

const withService = async (fn, seedTasks, extra) => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, extra ?? {})
    // 覆盖 seed 写出的 tasks.json:本组用例要的正是「不规范的磁盘形态」
    await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify(seedTasks, null, 2)}\n`, 'utf8')
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      return await fn({ service, workspace })
    } finally {
      await service.shutdown()
    }
  })
}

// 种子任务对得上账本副本,只是顶层 version 缺失 / 不是字符串
const dshTask = () => ({ label: 'C1', type: 'process', command: 'node', args: ['-e', '1'], options: { cwd: '${workspaceFolder}' } })

for (const [name, version] of [['缺失', undefined], ['是整数 2', 2], ['是 null', null]]) {
  test(`L130:顶层 version ${name} 时,纯账本保存也要把它补成 "2.0.0"`, async () => {
    await withService(async ({ service, workspace }) => {
      const saved = await service.saveConfigEditor({
        workspace,
        mode: 'update',
        configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hidden: true },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
      const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
      assert.equal(tasks.version, '2.0.0', `version 必须被补齐(原值 ${JSON.stringify(version)})`)
    }, version === undefined ? { tasks: [dshTask()] } : { version, tasks: [dshTask()] })
  })
}

test('L129:DSH 任务的 type 被改成 shell 时,保存要把它修回 process', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.saveConfigEditor({
      workspace,
      mode: 'update',
      configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hidden: true },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.tasks.find((task) => task.label === 'C1').type, 'process', 'type 必须修回 process')
  }, { version: '2.0.0', tasks: [{ ...dshTask(), type: 'shell' }] })
})

test('L129:重写任务块时未声明字段原样保留(presentation/isBackground/自定义键)', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.saveConfigEditor({
      workspace,
      mode: 'update',
      configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '2'] },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    const task = tasks.tasks.find((item) => item.label === 'C1')
    assert.deepEqual(task.args, ['-e', '2'], '投影事务改了任务内容')
    assert.deepEqual(task.presentation, { reveal: 'always' }, 'presentation 必须保留')
    assert.equal(task.isBackground, true, 'isBackground 必须保留')
    assert.equal(task['x-custom'], 1, '未声明的自定义键必须保留')
  }, { version: '2.0.0', tasks: [{ ...dshTask(), presentation: { reveal: 'always' }, isBackground: true, 'x-custom': 1 }] })
})

test('L129:任务块重写不叠缩进(连写两次字节相同)', async () => {
  await withService(async ({ service, workspace }) => {
    const config = { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '3'] }
    const first = await service.saveConfigEditor({ workspace, mode: 'update', configuration: config })
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 200))
    const once = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    // 第二次保存任务内容不变:跳写生效,字节必须与第一次完全相同
    const second = await service.saveConfigEditor({ workspace, mode: 'update', configuration: { ...config, hidden: true } })
    assert.equal(second.ok, true, JSON.stringify(second).slice(0, 200))
    assert.equal(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), once, '重复保存不许改字节')
  }, { version: '2.0.0', tasks: [dshTask()] })
})

// ---- r24 L143 + L129:混合任务文件里只有 DSH 管理任务才参与类型对账 ----
//
// 用户手写的普通任务(例如 type 是 shell 的构建任务)不在 DSH 管理范围内,
// 账本事务的跳写判据不许因为「文件里存在非 process 的任务」就认定欠规范化而重写文件。

const mixedTasks = () => ({
  version: '2.0.0',
  tasks: [
    { label: '用户构建', type: 'shell', command: 'npm run build', options: { cwd: '${workspaceFolder}' } },
    { ...dshTask() },
  ],
})

test('L143:混合任务文件(DSH process + 普通 shell)的纯 hidden 保存,字节与 mtime 都不变', async () => {
  await withService(async ({ service, workspace }) => {
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const before = await readFile(tasksPath, 'utf8')
    const statBefore = await stat(tasksPath)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const saved = await service.saveConfigEditor({
      workspace,
      mode: 'update',
      configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hidden: true },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
    const after = await readFile(tasksPath, 'utf8')
    assert.equal(after, before, '用户的普通 shell 任务不该触发重写')
    assert.equal((await stat(tasksPath)).mtimeMs, statBefore.mtimeMs, '连 mtime 都不该变')
    const tasks = JSON.parse(after)
    assert.equal(tasks.tasks.find((task) => task.label === '用户构建').type, 'shell', '用户任务的 type 原样保留')
    assert.equal(tasks.tasks.find((task) => task.label === 'C1').type, 'process', 'DSH 任务仍是 process')
  }, mixedTasks())
})

test('L143:混合任务文件的纯 build 保存同样不重写 tasks.json', async () => {
  await withService(async ({ service, workspace }) => {
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const before = await readFile(tasksPath, 'utf8')
    const statBefore = await stat(tasksPath)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const saved = await service.saveConfigEditor({
      workspace,
      mode: 'update',
      configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hooks: [{ kind: 'build', command: 'node', args: ['-e', '2'] }] },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
    assert.equal(await readFile(tasksPath, 'utf8'), before, '改 build 是账本事务,不重写任务文件')
    assert.equal((await stat(tasksPath)).mtimeMs, statBefore.mtimeMs, '连 mtime 都不该变')
    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(disk.configs.find((item) => item.configId === 'c1').hooks, [{ kind: 'build', command: 'node', args: ['-e', '2'] }], '账本那边确实改了')
  }, mixedTasks())
})

test('L129:混合任务文件里 DSH 任务 type 被改成 shell 时仍要修回 process,用户任务不动', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.saveConfigEditor({
      workspace,
      mode: 'update',
      configuration: { configId: 'c1', label: 'C1', command: 'node', args: ['-e', '1'], hidden: true },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 200))
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.tasks.find((task) => task.label === 'C1').type, 'process', 'DSH 任务必须修回 process')
    assert.equal(tasks.tasks.find((task) => task.label === '用户构建').type, 'shell', '用户任务的 type 不许被改写')
  }, { version: '2.0.0', tasks: [
    { label: '用户构建', type: 'shell', command: 'npm run build', options: { cwd: '${workspaceFolder}' } },
    { ...dshTask(), type: 'shell' },
  ] })
})

// ---- r24 L165 / L181-182:对账判出的「任务缺失、按副本重建」随下一次保存落盘 ----
//
// 对账结果先记在内存里(每次读取重算,结论相同),但重建增量必须在下一次成功保存时
// 随保存一起写盘;否则磁盘上的缺口一直补不上,而且别的配置的任务缺失会把保存直接判成损坏。

const seedConfig = (label) => ({ configId: label.toLowerCase(), label, task: { taskLabel: label, command: 'node' }, targetId: null, order: 0 })
const seedTask = (label) => ({ label, type: 'process', command: 'node', options: { cwd: '${workspaceFolder}' } })

const withAgentService = async (fn, tasks, configs) => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {})
    // 覆盖成「账本有这条配置、任务文件里没有这条任务」的形态
    await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`, 'utf8')
    const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify({ ...ledger, configs }, null, 2)}\n`, 'utf8')
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      return await fn({ service, workspace, store })
    } finally {
      await service.shutdown()
    }
  })
}

test('L165:账本多出一条任务缺失的配置时,Agent 保存不判损坏,并把缺失任务补回磁盘', async () => {
  await withAgentService(async ({ service, workspace }) => {
    // Agent/config.save 入口(不是编辑器入口):这里原本会返回 config/corrupted
    const saved = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hooks: [{ kind: 'build', command: 'node', args: ['-e', '1'] }] },
    }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300))
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.ok(tasks.tasks.some((task) => task.label === 'C2'), `缺失的 C2 必须随这次保存落盘,实际 ${JSON.stringify(tasks.tasks.map((t) => t.label))}`)
  }, [seedTask('C1')], [seedConfig('C1'), seedConfig('C2')])
})

test('L165:缺失任务重建时不动用户手写的普通任务', async () => {
  const userTask = { label: '用户构建', type: 'shell', command: 'npm run build', options: { cwd: '${workspaceFolder}' } }
  await withAgentService(async ({ service, workspace }) => {
    const saved = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hidden: true },
    }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300))
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    const user = tasks.tasks.find((task) => task.label === '用户构建')
    assert.equal(user?.type, 'shell', '用户的普通任务必须原样保留')
    assert.equal(user?.command, 'npm run build', '用户的命令不许被改')
    assert.ok(tasks.tasks.some((task) => task.label === 'C1') && tasks.tasks.some((task) => task.label === 'C2'), '两条 DSH 任务都要在')
  }, [userTask], [seedConfig('C1'), seedConfig('C2')])
})

test('L143 反向:type 修回之后,下一次纯 build 保存仍然跳写(字节与 mtime 不变)', async () => {
  await withAgentService(async ({ service, workspace }) => {
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    // 第一次保存:磁盘上 C1 的 type 是 shell,必须写盘修回 process
    const first = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hidden: true },
    }, { workspace })
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300))
    const afterFix = await readFile(tasksPath, 'utf8')
    assert.equal(JSON.parse(afterFix).tasks.find((task) => task.label === 'C1').type, 'process', '第一次保存必须修回 process')
    // 第二次保存:只改 build(账本事务),此时磁盘已规范化,必须跳过写任务文件
    const statBefore = await stat(tasksPath)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const second = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hooks: [{ kind: 'build', command: 'node', args: ['-e', '2'] }] },
    }, { workspace })
    assert.equal(second.ok, true, JSON.stringify(second).slice(0, 300))
    assert.equal(await readFile(tasksPath, 'utf8'), afterFix, '规范化完成之后,纯账本保存不许再重写任务文件')
    assert.equal((await stat(tasksPath)).mtimeMs, statBefore.mtimeMs, '连 mtime 都不该变')
  }, [{ ...seedTask('C1'), type: 'shell' }, seedTask('C2')], [seedConfig('C1'), seedConfig('C2')])
})

// ---- r24 L162 / L177:tasks.json 整个缺失是文件级损坏,只有确认重建才写 ----
//
// 这一格与「某条任务缺失」不同:文件不在,用户任务找不回来,所以**不许自动重建**,
// 正常保存一律按 tasks-file-missing 拒绝;确认之后的重建要按账本逐条重建全部任务,
// 且账本 configs/groups/retiredIds 原样不动。

const withMissingTasksFile = async (fn) => {
  await withWorkspace(async ({ workspace, dataDir }) => {
    await seed(workspace, {})
    const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify({ ...ledger, configs: [seedConfig('C1'), seedConfig('C2')] }, null, 2)}\n`, 'utf8')
    // 整个删掉任务文件(账本非空)
    await rm(join(workspace, '.vscode', 'tasks.json'), { force: true })
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const service = createService({
      dataDir,
      spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      inspectWorkspace: (ws) => store.inspect(ws),
      settingsStore,
      workspaceStore: store,
    })
    await service.init()
    try {
      return await fn({ service, workspace })
    } finally {
      await service.shutdown()
    }
  })
}

test('L162:tasks.json 缺失时正常保存被拒为 tasks-file-missing,且不创建文件', async () => {
  await withMissingTasksFile(async ({ service, workspace }) => {
    const saved = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hidden: true },
    }, { workspace })
    assert.equal(saved.ok, false, '文件缺失时不许自动重建')
    assert.equal(saved.reason, 'tasks-file-missing')
    // 确认之前不写任何文件
    await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), '确认之前不许生成任务文件')
  })
})

test('L177:重建任务文件必须显式确认,不确认时报 confirm-required 且不写盘', async () => {
  await withMissingTasksFile(async ({ service, workspace }) => {
    const rebuilt = await service.rebuildTasksFile({ workspace })
    assert.equal(rebuilt.ok, false)
    assert.equal(rebuilt.reason, 'confirm-required')
    await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), '不确认不许写')
  })
})

test('L177:确认重建后按账本逐条重建全部 DSH 任务,重建后正常保存恢复', async () => {
  await withMissingTasksFile(async ({ service, workspace }) => {
    const rebuilt = await service.rebuildTasksFile({ workspace, confirm: true })
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt).slice(0, 300))
    assert.equal(rebuilt.rebuilt, 2, '两条配置都要重建')
    const text = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    const tasks = JSON.parse(text)
    assert.equal(tasks.version, '2.0.0', '重建要补顶层 version')
    assert.deepEqual(tasks.tasks.map((task) => task.label), ['C1', 'C2'], '按账本书写顺序逐条重建,一条都不许漏')
    // 账本本体的三段原样不动
    const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['c1', 'c2'], '重建不改账本 configs')
    // 重建之后正常保存恢复
    const saved = await service.runAction('config.save', {
      configuration: { configId: 'c1', label: 'C1', command: 'node', hidden: true },
    }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300))
  })
})

// ---- r24 L165:删除与复制的写盘同样要带上缺失任务的重建增量 ----
//
// 「下一次保存」不只指编辑器里改字段:删除一条配置、复制一条配置也是写盘,
// 它们同样要把对账判出的缺失任务补回磁盘,否则缺口只在改字段的保存里才有机会补上。

const withPartialTasks = async (fn) => withAgentService(
  fn,
  [seedTask('C1')],
  [seedConfig('C1'), seedConfig('C2'), seedConfig('C3')],
)

test('L165:删除一条配置时,顺带把别的缺失任务补回磁盘', async () => {
  await withPartialTasks(async ({ service, workspace }) => {
    const deleted = await service.runAction('config.delete', { configId: 'c3' }, { workspace })
    assert.equal(deleted.ok, true, JSON.stringify(deleted).slice(0, 300))
    const labels = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')).tasks.map((task) => task.label)
    assert.deepEqual(labels.slice().sort(), ['C1', 'C2'], `C3 该删、C2 该补回,实际 ${JSON.stringify(labels)}`)
  })
})

test('L165:复制一条配置时,副本与缺失任务一并落盘', async () => {
  await withPartialTasks(async ({ service, workspace }) => {
    const copied = await service.runAction('config.duplicate', { configId: 'c1', label: 'COPY' }, { workspace })
    assert.equal(copied.ok, true, JSON.stringify(copied).slice(0, 300))
    const labels = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')).tasks.map((task) => task.label)
    assert.ok(labels.includes('COPY 副本'), `副本要写入,实际 ${JSON.stringify(labels)}`)
    assert.ok(labels.includes('C2') && labels.includes('C3'), `缺失的 C2/C3 要一并补回,实际 ${JSON.stringify(labels)}`)
  })
})
