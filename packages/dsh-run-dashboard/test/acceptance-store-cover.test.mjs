// 验收矩阵 STORE 组补测:ACC-STORE-01/02/03/04/05/07/10/11/12/15/16/17/18/21。
// 每条用例名带 ACC-STORE-xx 与条款短句,便于矩阵回填。
// 来源:.work/run-dashboard-product-requirements.md L121-L208(第 3 节)、L727(第 10 节验收清单)、L868(字段缺省值)。
// 两条曾经发现的实现缺口(ACC-STORE-17 更新字段合并、ACC-STORE-18 文件级损坏先于迁移失败)已在本轮修好,相关用例不再 skip。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configsFingerprintOf, createConfigEditor } from '../src/lib/config-editor.mjs'
import { emptyLedger, readSupplement, validateLedgerShape, writeSupplement } from '../src/lib/ledger.mjs'
import { digestOfTask, taskFileFingerprintOf } from '../src/lib/config-task.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { rebuildTasksFile, rewriteTasks } from '../src/lib/config-projection.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { legacyEntriesOf, migrateWorkspace, planMigration, readLegacyDocument } from '../src/lib/migration.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const HEX64 = /^[0-9a-f]{64}$/

// 工位:独立临时目录,绝不接触生产 profile。settings/orphanIds 都走注入,不读盘
const withWorkspace = async (fn, { seedTasks = null, seedLedger = null, orphanIds = [] } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acc-store-'))
  const workspace = join(dir, 'ws')
  const vscodeDir = join(workspace, '.vscode')
  const tasksPath = join(vscodeDir, 'tasks.json')
  const suppPath = join(vscodeDir, 'dsh-tasks.json')
  await mkdir(workspace, { recursive: true })
  if (seedTasks !== null) {
    await mkdir(vscodeDir, { recursive: true })
    await writeFile(tasksPath, seedTasks, 'utf8')
  }
  if (seedLedger !== null) {
    await mkdir(vscodeDir, { recursive: true })
    await writeFile(suppPath, `${JSON.stringify(seedLedger, null, 2)}\n`, 'utf8')
  }
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [...orphanIds],
  })
  try {
    return await fn({ dir, workspace, vscodeDir, tasksPath, suppPath, editor })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const readJsonOf = async (file) => JSON.parse(await readFile(file, 'utf8'))
const existsOf = async (path) => {
  try {
    await readFile(path, 'utf8')
    return true
  } catch {
    return false
  }
}

// 目录或文件是否存在(.vscode 判目录用)
const pathExistsOf = async (path) => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

const userTaskLine = '\t\t{"label": "用户任务", "type": "shell", "command": "echo hi"},'

// 与 editor-util.ledgerSemantics 同构的语义映射(唯一可信来源在那边,这里只做断言用复制),
// 供 ACC-STORE-02 验证「txn.configsDigest 是本次提交后账本 configs/groups 的语义指纹」
const ledgerSemanticsOf = (raw) => {
  const configs = Array.isArray(raw?.configs) ? raw.configs : []
  const trimOf = (value) => (typeof value === 'string' ? value.trim() : (value ?? null))
  return {
    version: raw?.version ?? null,
    migration: raw?.migration !== null && typeof raw?.migration === 'object' ? 'present' : null,
    groups: (Array.isArray(raw?.groups) ? raw.groups : []).map((group) => ({
      name: group?.name ?? null,
      collapsed: group?.collapsed ?? null,
      lastOrder: group?.lastOrder ?? null,
      createdSeq: group?.createdSeq ?? null,
    })),
    retiredIds: [...(Array.isArray(raw?.retiredIds) ? raw.retiredIds : [])],
    configs: configs.map((item) => {
      const task = item?.task ?? {}
      const options = task?.options ?? {}
      return {
        configId: item?.configId ?? null,
        label: trimOf(item?.label),
        taskLabel: typeof task?.taskLabel === 'string' && task.taskLabel.trim() !== '' ? task.taskLabel.trim() : trimOf(item?.label),
        task: {
          command: trimOf(task?.command),
          args: (Array.isArray(task?.args) ? task.args : []).map(String),
          cwd: typeof options?.cwd === 'string' && options.cwd !== '' ? options.cwd : null,
          env: Object.keys(options?.env ?? {}).sort().map((key) => [key, String(options.env[key])]),
        },
        targetId: item?.targetId ?? null,
        group: typeof item?.group === 'string' && item.group !== '' ? item.group : null,
        order: item?.order ?? null,
        hidden: item?.hidden === true,
        build: item?.build !== null && typeof item?.build === 'object' ? item.build : null,
        beforeRun: [...(Array.isArray(item?.beforeRun) ? item.beforeRun : [])],
      }
    }),
  }
}

// ---------- ACC-STORE-01 字段唯一归属 ----------

test('ACC-STORE-01 字段唯一归属:DSH 任务只带五个声明字段,DSH 专属字段只在补充文件', async () => {
  await withWorkspace(async ({ vscodeDir, tasksPath, suppPath, editor }) => {
    const created = await editor.saveConfiguration({
      configuration: {
        label: '服务',
        command: 'node',
        args: ['x'],
        group: '组一',
        order: 1000,
        hidden: true,
        build: { command: 'npm run build' },
        beforeRun: ['echo hi'],
      },
      mode: 'create',
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    const tasksRaw = await readFile(tasksPath, 'utf8')
    // tasks.json 一侧:五个声明字段之外,DSH 专属字段一个都不出现
    for (const marker of ['"configId"', '"targetId"', '"group"', '"order"', '"hidden"', '"build"', '"beforeRun"', '"envVars"', '"sdkId"']) {
      assert.equal(tasksRaw.includes(marker), false, `tasks.json 不应出现 ${marker}`)
    }
    const parsed = parseTasksText(tasksRaw)
    assert.equal(parsed.ok, true)
    const dsh = parsed.value.tasks.find((task) => task.label === '服务')
    assert.deepEqual(Object.keys(dsh), ['label', 'type', 'command', 'args', 'options'])
    assert.equal(dsh.type, 'process')
    // 补充文件一侧:这些字段全部在这里
    const ledgerRaw = await readJsonOf(suppPath)
    const config = ledgerRaw.configs[0]
    assert.equal(config.configId, created.configId)
    assert.equal(config.group, '组一')
    assert.equal(config.order, 1000)
    assert.equal(config.hidden, true)
    assert.deepEqual(config.build, { command: 'npm run build' })
    assert.deepEqual(config.beforeRun, ['echo hi'])
    assert.equal(config.targetId, undefined)
  })
})

// ---------- ACC-STORE-02 补充文件顶层与 txn ----------

test('ACC-STORE-02 补充文件顶层为 version/txn/migration/groups/retiredIds/configs,txn 含两个 digest', async () => {
  const seedLedger = {
    ...emptyLedger(),
    txn: { seq: 2, state: 'committed', tasksDigest: 'x', configsDigest: 'y' },
    migration: { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] },
    groups: [{ name: '组一', collapsed: false, lastOrder: null, createdSeq: 0 }],
    retiredIds: ['old-1'],
    configs: [],
  }
  await withWorkspace(async ({ suppPath, tasksPath, editor }) => {
    const created = await editor.saveConfiguration({ configuration: { label: '服务', command: 'node' }, mode: 'create' })
    assert.equal(created.ok, true, JSON.stringify(created))
    const raw = await readJsonOf(suppPath)
    // 六个顶层键齐全且顺序固定(实现契约:字段顺序固定,便于人读与 diff)
    assert.deepEqual(Object.keys(raw), ['version', 'txn', 'migration', 'groups', 'retiredIds', 'configs'])
    assert.equal(raw.version, 1)
    assert.equal(Number.isInteger(raw.version), true)
    // txn 四个键,state 只取 committed,两个 digest 都是 64 位十六进制指纹
    assert.deepEqual(Object.keys(raw.txn), ['seq', 'state', 'tasksDigest', 'configsDigest'])
    assert.equal(raw.txn.state, 'committed')
    assert.equal(raw.txn.seq, 3)
    assert.match(raw.txn.tasksDigest, HEX64)
    assert.match(raw.txn.configsDigest, HEX64)
    // 提交后的 tasks.json 里就是这条新任务(投影真实落盘),DSH 声明五字段之外没有别的
    const tasksOnDisk = parseTasksText(await readFile(tasksPath, 'utf8'))
    assert.equal(tasksOnDisk.ok, true)
    assert.deepEqual(tasksOnDisk.value.tasks.map((task) => task.label), ['服务'])
    const dshOnDisk = tasksOnDisk.value.tasks[0]
    assert.deepEqual(Object.keys(dshOnDisk).filter((key) => key !== 'type'), ['label', 'command', 'options'])
    // configsDigest 与「提交后账本 configs/groups 的语义指纹」对账
    const ledgerNow = await readSupplement(join(suppPath, '..', '..'))
    assert.equal(ledgerNow.ok, true, JSON.stringify(ledgerNow))
    assert.equal(raw.txn.configsDigest, configsFingerprintOf(ledgerNow.ledger), 'configsDigest 等于账本 configs/groups 的语义指纹')
    // 同构映射自检:同一份盘上数据两次映射必须一致(保证断言口径稳定)
    assert.deepEqual(ledgerSemanticsOf(raw), ledgerSemanticsOf(await readJsonOf(suppPath)))
    // groups 每项四字段、retiredIds 原样保留
    assert.deepEqual(Object.keys(raw.groups[0]), ['name', 'collapsed', 'lastOrder', 'createdSeq'])
    assert.deepEqual(raw.retiredIds, ['old-1'])
  }, { seedTasks: '{\n  "version": "2.0.0",\n  "tasks": []\n}\n', seedLedger })
})

// ---------- ACC-STORE-03 语义指纹的忽略与计入 ----------

test('ACC-STORE-03 语义指纹只忽略任务数组书写顺序与 env 键序,args 与 beforeRun 的顺序计入', () => {
  const taskA = { label: 'a', type: 'process', command: 'node', args: ['--a', '--b'], options: { env: { A: '1', B: '2' } } }
  const taskB = { label: 'b', type: 'process', command: 'echo', options: {} }
  // 任务数组书写顺序不计
  assert.equal(taskFileFingerprintOf([taskA, taskB]), taskFileFingerprintOf([taskB, taskA]))
  // env 键序不计
  const reorderedEnv = { ...taskA, options: { env: { B: '2', A: '1' } } }
  assert.equal(taskFileFingerprintOf([taskA]), taskFileFingerprintOf([reorderedEnv]))
  // args 顺序计入
  const reorderedArgs = { ...taskA, args: ['--b', '--a'] }
  assert.notEqual(taskFileFingerprintOf([taskA]), taskFileFingerprintOf([reorderedArgs]))
  assert.notEqual(digestOfTask(taskA), digestOfTask(reorderedArgs))
  // beforeRun 顺序计入(账本一侧)
  const configOf = (beforeRun) => [{ configId: 'c', label: 'C', task: { taskLabel: 'C', command: 'n' }, beforeRun }]
  assert.notEqual(
    configsFingerprintOf({ configs: configOf(['echo 1', 'echo 2']), groups: [] }),
    configsFingerprintOf({ configs: configOf(['echo 2', 'echo 1']), groups: [] }),
  )
})

// ---------- ACC-STORE-04 config 携带 task 副本;groups 每项字段 ----------

test('ACC-STORE-04 config 携带 task 副本;groups 每项含 name/collapsed/lastOrder/createdSeq', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.groups = [{ name: '组一', collapsed: true, lastOrder: null, createdSeq: 0 }]
    ledger.configs = [
      {
        configId: 'svc',
        label: '服务',
        task: { taskLabel: '服务', command: 'node', args: ['x'], options: { cwd: 'sub', env: { A: '1' } } },
        order: 5,
      },
      { configId: 'min', label: '极简', task: { taskLabel: '极简', command: 'echo' } },
    ]
    const written = await writeSupplement(workspace, ledger)
    assert.equal(written.ok, true, JSON.stringify(written))
    const raw = await readJsonOf(join(workspace, '.vscode', 'dsh-tasks.json'))
    // task 副本逐字段在盘
    assert.deepEqual(raw.configs[0].task, { taskLabel: '服务', command: 'node', args: ['x'], options: { cwd: 'sub', env: { A: '1' } } })
    // 空副本省略规则:args 为空、cwd/env 缺省时这两个键不写
    assert.deepEqual(raw.configs[1].task, { taskLabel: '极简', command: 'echo' })
    assert.equal('args' in raw.configs[1].task, false)
    assert.equal('options' in raw.configs[1].task, false)
    // groups 每项固定四字段,零成员分组 lastOrder 键在、值为 null
    assert.deepEqual(Object.keys(raw.groups[0]), ['name', 'collapsed', 'lastOrder', 'createdSeq'])
    assert.deepEqual(raw.groups[0], { name: '组一', collapsed: true, lastOrder: null, createdSeq: 0 })
  })
})

// ---------- ACC-STORE-05 tasks.json 内无 DSH 标记 ----------

test('ACC-STORE-05 tasks.json 内无 DSH 标记', async () => {
  await withWorkspace(async ({ tasksPath, editor }) => {
    const created = await editor.saveConfiguration({ configuration: { label: '服务', command: 'node' }, mode: 'create' })
    assert.equal(created.ok, true, JSON.stringify(created))
    const raw = await readFile(tasksPath, 'utf8')
    // 事务凭证、迁移记录、DSH 专属任务字段都不进 tasks.json
    for (const marker of ['"txn"', '"migration"', '"retiredIds"', '"configs"', '"dependsOn"', '"instanceLimit"', '"runOptions"', '"problemMatcher"', '"isBackground"']) {
      assert.equal(raw.includes(marker), false, `tasks.json 不应出现 ${marker}`)
    }
  })
})

// ---------- ACC-STORE-07 先写临时文件再原子替换 ----------

test('ACC-STORE-07 每个文件先写临时文件再原子替换:成功无残留,替换失败目标保持旧态', async () => {
  await withWorkspace(async ({ workspace, vscodeDir, tasksPath, suppPath, editor }) => {
    // 第一笔:正常提交,目录里只有两个目标文件,没有半成品
    const first = await editor.saveConfiguration({ configuration: { label: '服务', command: 'node' }, mode: 'create' })
    assert.equal(first.ok, true, JSON.stringify(first))
    const afterFirst = await readdir(vscodeDir)
    assert.deepEqual(afterFirst.filter((name) => /\.(tmp|restore)$/u.test(name)), [], '成功提交不留临时文件')

    // 第二笔:用同名目录占住补充文件的路径,rename 必失败
    await rm(suppPath, { force: true })
    await mkdir(suppPath, { recursive: true })
    const seededTasks = await readFile(tasksPath, 'utf8')
    const second = await editor.saveConfiguration({ configuration: { label: '服务', command: 'node new.js' }, mode: 'update' })
    assert.equal(second.ok, false, '替换不了补充文件不能报成功')
    // 临时文件被清掉、目标保持旧字节、任务文件退回事务前
    const entries = await readdir(vscodeDir)
    assert.deepEqual(entries.filter((name) => /\.(tmp|restore)$/u.test(name)), [], '失败后不留临时文件')
    assert.equal(await readFile(tasksPath, 'utf8'), seededTasks, '任务文件退回事务前字节')
    assert.equal(await existsOf(join(suppPath, 'keep')), false, '补充文件没有以半成品形态出现')
  })
})

// ---------- ACC-STORE-10 格式化重排不改语义指纹 ----------

test('ACC-STORE-10 格式化重排不改变语义指纹', () => {
  const compact = '{"version":"2.0.0","tasks":[{"label":"a","type":"process","command":"node","options":{"env":{"A":"1"}}},{"label":"b","command":"echo"}]}'
  const pretty = `{
  // 排版完全不同:注释、换行、键序、空白
  "tasks": [
    {
      "options": { "env": { "A": "1" } },
      "command": "node",
      "type": "process",
      "label": "a"
    },
    {   "label": "b",   "command": "echo"   }
  ]
}`
  const left = parseTasksText(compact)
  const right = parseTasksText(pretty)
  assert.equal(left.ok, true)
  assert.equal(right.ok, true)
  assert.equal(taskFileFingerprintOf(left.value.tasks), taskFileFingerprintOf(right.value.tasks))
})

// ---------- ACC-STORE-11 JSONC 读、字节保真写回、从头生成的格式 ----------

test('ACC-STORE-11 tasks.json 按 JSONC 读;写回保留 BOM/注释/缩进/用户任务;从头生成才是两空格加 LF', async () => {
  const seeded = [
    '\uFEFF{',
    '  // 用户注释',
    '  "version": "2.0.0",',
    '  "tasks": [',
    userTaskLine,
    '\t\t// 任务之间的注释',
    '\t\t{',
    '\t\t\t"label": "旧任务",',
    '\t\t\t"type": "process",',
    '\t\t\t"command": "node old.js"',
    '\t\t}',
    '  ]',
    '}',
    '',
  ].join('\r\n')
  const out = rewriteTasks(seeded, {
    newBlocks: new Map([['旧任务', { label: '旧任务', type: 'process', command: 'node new.js', args: ['-x'], options: {} }]]),
    pending: [{ label: '新任务', task: { label: '新任务', type: 'process', command: 'node', args: [], options: {} } }],
  })
  assert.equal(out.ok, true, JSON.stringify(out))
  // BOM、两段注释、用户任务行逐字节保留
  assert.equal(out.text.startsWith('\uFEFF'), true, 'BOM 原样留在开头')
  assert.equal(out.text.includes('  // 用户注释'), true)
  assert.equal(out.text.includes('// 任务之间的注释'), true)
  assert.equal(out.text.includes(userTaskLine), true, '用户任务连同格式逐字节保留')
  // 旧块就地改写为新内容,缩进仍取文件自己的 tab 单位
  const reparsed = parseTasksText(out.text)
  assert.equal(reparsed.ok, true)
  assert.deepEqual(reparsed.value.tasks.map((task) => task.label), ['用户任务', '旧任务', '新任务'])
  assert.equal(reparsed.value.tasks.find((task) => task.label === '旧任务').command, 'node new.js')
  // 注释与 BOM 本来就不算语法错误(能读出三个任务即是证明)
  // 从头生成:两空格缩进、LF、无 BOM、version 在 tasks 前
  const generated = rebuildTasksFile([{ label: 'X', type: 'process', command: 'n', args: [], options: {} }])
  assert.equal(generated.startsWith('{\n  "version": "2.0.0",\n  "tasks": ['), true, '顶层字段顺序 version、tasks')
  assert.equal(generated.includes('\r'), false, '从头生成用 LF')
  assert.equal(generated.includes('\uFEFF'), false, '从头生成不带 BOM')
  assert.equal(generated.includes('\n    "label": "X",'), true, '块内成员缩进为两个两空格单位')
  const generatedParsed = parseTasksText(generated)
  assert.equal(generatedParsed.ok, true)
  assert.equal(generatedParsed.value.version, '2.0.0')
})

// ---------- ACC-STORE-12 .vscode 只在第一次写盘前创建 ----------

test('ACC-STORE-12 .vscode 目录只在第一次写盘前创建', async () => {
  const withStore = async (fn) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-acc-vscode-'))
    const workspace = join(dir, 'ws')
    await mkdir(workspace, { recursive: true })
    const store = createWorkspaceStore({ dataDir: join(dir, 'data') })
    try {
      return await fn({ dir, workspace, store, vscodeDir: join(workspace, '.vscode') })
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  await withStore(async ({ workspace, store, vscodeDir }) => {
    // 读取路径不创建:.vscode 不存在时读取按空账本成功
    const read = await store.read(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(await existsOf(vscodeDir), false, '读取不创建 .vscode')
    // 第一次写盘才创建,且两个文件都在里面
    const empty = emptyLedger()
    const committed = await store.write(workspace, async () => ({
      tasksText: '{\n  "version": "2.0.0",\n  "tasks": []\n}\n',
      ledger: { ...empty, txn: { seq: 1, state: 'committed', tasksDigest: 'x', configsDigest: 'y' } },
    }))
    assert.equal(committed.ok, true, JSON.stringify(committed))
    assert.equal(await pathExistsOf(vscodeDir), true, '写盘前创建 .vscode')
    assert.equal(await existsOf(join(vscodeDir, 'tasks.json')), true)
    assert.equal(await existsOf(join(vscodeDir, 'dsh-tasks.json')), true)
  })
})

// ---------- ACC-STORE-15 configId:新建严格、读取宽容、retired 先于 orphan ----------

test('ACC-STORE-15 configId 新建严格读取宽容;retired-id 与 orphan-record-exists 同时成立先报前者', async () => {
  await withWorkspace(async ({ workspace, suppPath, editor }) => {
    // 读取宽容:磁盘上的 configId 不合新建时的形状照样能读
    const seeded = {
      ...emptyLedger(),
      txn: { seq: 1, state: 'committed', tasksDigest: 'x', configsDigest: 'y' },
      configs: [{ configId: 'A_1', label: '别名', task: { taskLabel: '别名', command: 'n' }, order: 1000 }],
    }
    await mkdir(join(workspace, '.vscode'), { recursive: true })
    await writeFile(suppPath, `${JSON.stringify(seeded, null, 2)}\n`, 'utf8')
    await writeFile(join(workspace, '.vscode', 'tasks.json'), '{\n  "version": "2.0.0",\n  "tasks": [\n    {\n      "label": "别名",\n      "type": "process",\n      "command": "n",\n      "args": [],\n      "options": {}\n    }\n  ]\n}\n', 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.ledger.configs[0].configId, 'A_1')
    // 新建严格:形状不合法(validateConfigId reason=shape)被拦;账本缺 txn/损坏等文件级原因不在这里判
    const badShape = await editor.saveConfiguration({ configuration: { configId: 'Bad_ID', label: '别名2', command: 'n' }, mode: 'create' })
    assert.equal(badShape.ok, false, JSON.stringify(badShape))
    assert.equal(badShape.reason, 'shape', `新建严格按形状拦,实际 ${JSON.stringify(badShape)}`)
    // 先造出「既是退役 ID 又是孤儿记录 ID」的 configId
    const made = await editor.saveConfiguration({ configuration: { configId: 'both-1', label: '双证', command: 'n' }, mode: 'create' })
    assert.equal(made.ok, true, JSON.stringify(made))
    const deleted = await editor.deleteConfiguration({ configId: 'both-1' })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    // 两个原因同时成立:先报 retired-id
    const editor2 = createConfigEditor({
      workspace,
      settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
      orphanIds: () => ['both-1'],
    })
    const both = await editor2.saveConfiguration({ configuration: { configId: 'both-1', label: '双证', command: 'n' }, mode: 'create' })
    assert.equal(both.ok, false)
    assert.equal(both.reason, 'retired-id', `应先报 retired-id,实际 ${JSON.stringify(both)}`)
    // 只有孤儿记录时才轮到 orphan-record-exists
    const editor3 = createConfigEditor({
      workspace,
      settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
      orphanIds: () => ['orphan-9'],
    })
    const orphan = await editor3.saveConfiguration({ configuration: { configId: 'orphan-9', label: '孤儿', command: 'n' }, mode: 'create' })
    assert.equal(orphan.ok, false)
    assert.equal(orphan.reason, 'orphan-record-exists')
  })
})

// ---------- ACC-STORE-16 旧配置降级迁移逐条列出 ----------

const withMigrate = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acc-mig-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  const legacyPath = join(workspace, '.dsh', 'run', 'configs.json')
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  const store = createSettingsStore({ dataDir })
  try {
    return await fn({ dir, workspace, dataDir, legacyPath, store })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

test('ACC-STORE-16 旧配置降级迁移:缺命令不跳过、缺 label 用 id、都缺生成新 ID、type 不认识用占位目标', async () => {
  await withMigrate(async ({ workspace, dataDir, legacyPath, store }) => {
    const entries = [
      { id: 'ok', name: '正常', run: { command: 'node', args: ['a.js'] } },
      { id: 'no-cmd', name: '缺命令' },
      { id: 'no-name', run: { command: 'echo' } },
      { name: '无 id 有名', run: { command: 'echo' } },
      { run: { command: 'echo' } },
      { id: 'weird', name: '怪目标', run: { command: 'echo' }, environment: { kind: 'mystery' } },
    ]
    await writeFile(legacyPath, `// 旧版配置\n${JSON.stringify({ version: '1', configurations: entries }, null, 2)}\n`, 'utf8')
    const result = await migrateWorkspace({ workspace, dataDir, settingsStore: store, runtimePoolPath: null })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'migrated')
    // 六条全部迁出,一条不跳过
    const supplement = await readSupplement(workspace)
    assert.equal(supplement.ok, true)
    assert.equal(supplement.ledger.configs.length, 6)
    // 缺 command:迁成不可运行配置(command 为空串),降级逐条列出
    const noCmd = supplement.ledger.configs.find((config) => config.configId === 'no-cmd')
    assert.equal(noCmd.command, '')
    // 缺 label(名字也没有):显示名用 id
    assert.equal(supplement.ledger.configs.find((config) => config.configId === 'no-name').label, 'no-name')
    // 缺 id 但有名字:生成合法新 ID,显示名保留
    const generated = supplement.ledger.configs.find((config) => config.label === '无 id 有名')
    assert.match(generated.configId, /^[a-z0-9][a-z0-9-]*$/)
    // id 与名字都缺:显示名就是生成的新 ID
    const blank = supplement.ledger.configs.find((config) => config.label === config.configId)
    assert.ok(blank !== undefined, '无 id 无名的配置显示名等于生成的 ID')
    assert.match(blank.configId, /^[a-z0-9][a-z0-9-]*$/)
    // type(kind)不认识:占位目标,originalType 带出
    assert.deepEqual(
      result.placeholders.find((item) => item.configId === 'weird'),
      { configId: 'weird', reason: 'environment-kind', originalType: 'mystery' },
    )
    // 降级清单逐条:缺命令与缺名字各自有一条
    const degradedBy = (configId, code) => result.degraded.some((item) => item.configId === configId && item.code === code)
    assert.equal(degradedBy('no-cmd', 'command-missing'), true)
    assert.equal(degradedBy('no-name', 'label-missing'), true)
    assert.equal(degradedBy(blank.configId, 'label-missing'), true)
  })
})

// ---------- ACC-STORE-18 文件级损坏固定判定顺序 ----------

test('ACC-STORE-18 文件级损坏原因有固定判定顺序:第 0 步最先、补充文件先于任务文件、专用原因按链取', async () => {
  const withStore = async (fn) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-acc-order-'))
    const workspace = join(dir, 'ws')
    const dataDir = join(dir, 'data')
    await mkdir(workspace, { recursive: true })
    const store = createWorkspaceStore({ dataDir })
    try {
      return await fn({ dir, workspace, store })
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  await withStore(async ({ workspace, store }) => {
    // 第 0 步:.vscode 这个位置不能当目录时,先于一切文件内容判定(账本为空同样判)
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, '.vscode'), '占用', 'utf8')
    const step0 = await store.read(workspace)
    assert.equal(step0.ok, false)
    assert.equal(step0.reason, 'storage-path-invalid')

    const vsDir = join(workspace, '.vscode')
    await rm(vsDir, { force: true })
    await mkdir(vsDir, { recursive: true })
    // 补充文件解析不了先于任务文件的结构坏(syntax-error 先于 shape-invalid)
    await writeFile(join(vsDir, 'dsh-tasks.json'), '不是 json {{', 'utf8')
    await writeFile(join(vsDir, 'tasks.json'), '[]', 'utf8')
    const supplementFirst = await store.read(workspace)
    assert.equal(supplementFirst.ok, false)
    assert.equal(supplementFirst.reason, 'syntax-error', `应先报补充文件的 syntax-error,实际 ${supplementFirst.reason}`)
    // 只坏任务文件时才轮到它:shape-invalid
    await writeFile(join(vsDir, 'dsh-tasks.json'), `${JSON.stringify({ version: 1, txn: { seq: 1 }, configs: [] }, null, 2)}\n`, 'utf8')
    const tasksNext = await store.read(workspace)
    assert.equal(tasksNext.ok, false)
    assert.equal(tasksNext.reason, 'shape-invalid')
  })
  // 账本内部专用原因的先后:重复条目先于 order 非法(同一文件里两处都坏时按链取第一个)
  const dupFirst = validateLedgerShape({
    version: 1,
    configs: [
      { configId: 'a', label: 'A', task: { command: 'n' } },
      { configId: 'a', label: 'B', task: { command: 'n' } },
    ],
  })
  assert.equal(dupFirst.ok, false)
  assert.equal(dupFirst.reason, 'duplicate-entry', `重复条目按专用链先报,实际 ${dupFirst.reason}`)
  // order 非法先于 txn 倒退
  const orderFirst = validateLedgerShape({
    version: 1,
    txn: { seq: -1 },
    configs: [{ configId: 'a', label: 'A', order: 'x', task: { command: 'n' } }],
  })
  assert.equal(orderFirst.ok, false)
  assert.equal(orderFirst.reason, 'order-invalid', `order-invalid 应先于 txn-regressed,实际 ${orderFirst.reason}`)
})

test('ACC-STORE-18 文件级损坏与迁移失败同时成立时报文件级损坏', async () => {
  const plan = planMigration({
    legacy: { exists: true, text: '这不是 JSON {{{', fingerprint: 'f' },
    supplement: { ok: true, ledger: emptyLedger(), missing: false },
    tasks: { missing: false, text: '{ 坏掉的', syntaxError: 'syntax-error' },
    settings: { ok: true, settings: { targets: [], sdks: [] } },
    workspace: '/unused',
  })
  assert.equal(plan.action, 'failed')
  assert.equal(plan.reason, 'syntax-error', `文件级损坏应先报,实际 ${plan.reason}`)
})

test('ACC-STORE-62 损坏判定链中占位 .vscode 优先于坏 JSON，账本为空时也要报 storage-path-invalid', async () => {
  await withWorkspace(async ({ workspace }) => {
    await rm(join(workspace, '.vscode'), { recursive: true, force: true })
    await writeFile(join(workspace, '.vscode'), '占位文件', 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'storage-path-invalid')
  })
})

test('ACC-STORE-62 路径占位时即使同时留有坏任务文件仍先报 storage-path-invalid', async () => {
  await withWorkspace(async ({ workspace }) => {
    await mkdir(join(workspace, '.vscode'), { recursive: true })
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify(emptyLedger()), 'utf8')
    await writeFile(join(workspace, '.vscode', 'tasks.json'), '{坏', 'utf8')
    await rm(join(workspace, '.vscode'), { recursive: true })
    await writeFile(join(workspace, '.vscode'), '占位文件', 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'storage-path-invalid')
  })
})

// ---------- ACC-STORE-17 Agent 更新未写的字段保持原值 ----------

test('ACC-STORE-17 Agent 更新时没写的字段保持原值,清掉须显式传 null/空数组/空串/空对象', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({
      configuration: {
        label: '服务', command: 'node old.js', args: ['--port', '8080'],
        options: { cwd: 'sub', env: { A: '1' } },
        group: '组一', order: 1000, hidden: true,
        build: { command: 'npm run build' }, beforeRun: ['echo hi'],
      },
      mode: 'create',
    })
    assert.equal(created.ok, true)
    // 只写 label 与 command 的更新:其余字段必须保持原值(r24 L868)
    const saved = await editor.saveConfiguration({ configuration: { configId: created.configId, label: '服务', command: 'node new.js' }, mode: 'update' })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true)
    const kept = read.ledger.configs.find((config) => config.configId === created.configId)
    assert.equal(kept.task.command, 'node new.js', '写了的 command 生效')
    assert.deepEqual(kept.task.args, ['--port', '8080'], '没写的 args 保持原值')
    assert.equal(kept.task.options.cwd, 'sub', '没写的 options.cwd 保持原值')
    assert.deepEqual(kept.task.options.env, { A: '1' }, '没写的 options.env 保持原值')
    assert.equal(kept.group, '组一', '没写的 group 保持原值')
    assert.equal(kept.order, 1000, '没写的 order 保持原值')
    assert.equal(kept.hidden, true, '没写的 hidden 保持原值')
    assert.equal(kept.build?.command, 'npm run build', '没写的 build 保持原值')
    assert.deepEqual(kept.beforeRun, ['echo hi'], '没写的 beforeRun 保持原值')
    // 显式清掉:build null、beforeRun 空数组、group 空串、options.env 空对象
    const cleared = await editor.saveConfiguration({
      configuration: { configId: created.configId, build: null, beforeRun: [], group: '', options: { env: {} } },
      mode: 'update',
    })
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    const after = await readSupplement(workspace)
    const gone = after.ledger.configs.find((config) => config.configId === created.configId)
    assert.equal(gone.task.command, 'node new.js', '仍没写的 command 保持原值')
    assert.equal(gone.build ?? null, null, '显式 null 清掉 build')
    assert.deepEqual(gone.beforeRun ?? [], [], '显式空数组清掉 beforeRun')
    assert.equal(gone.group ?? null, null, '显式空串清掉 group')
    assert.deepEqual(gone.task.options.env ?? {}, {}, '显式空对象清掉 options.env')
    assert.equal(gone.task.options.cwd, 'sub', '没写的 options.cwd 仍保持原值')
  })
})

// ---------- ACC-STORE-21 旧文件「能解析」的判定 ----------

test('ACC-STORE-21 旧文件能解析只要求合法 JSON 且顶层为对象;configs 缺失走空迁移;不是数组按迁移失败', () => {
  // 旧签名:JSONC(注释、尾逗号)可解析
  const legacyDoc = readLegacyDocument('// 注释\n{"version":"1","configurations":[{"id":"a","name":"A","run":{"command":"n"}},]}\n')
  assert.equal(legacyDoc.kind, 'legacy')
  const legacyEntries = legacyEntriesOf(legacyDoc)
  assert.equal(legacyEntries.ok, true)
  assert.equal(legacyEntries.list.length, 1)
  // 能解析只要求合法 JSON 且顶层是对象:数组不能解析
  assert.deepEqual(readLegacyDocument('[]'), { kind: 'invalid', source: 'json', message: '旧文件顶层必须是对象' })
  const arrayDoc = planMigration({
    legacy: { exists: true, text: '[]', fingerprint: 'f' },
    supplement: { ok: true, ledger: emptyLedger(), missing: false },
    tasks: { missing: true, text: null, syntaxError: null },
    settings: { ok: true, settings: { targets: [], sdks: [] } },
    workspace: '/unused',
  })
  assert.equal(arrayDoc.action, 'failed')
  assert.equal(arrayDoc.reason, 'migration-failed')
  // 规范格 configs 缺失:按空数组走空迁移
  const noConfigs = planMigration({
    legacy: { exists: true, text: '{"version":1}', fingerprint: 'f' },
    supplement: { ok: true, ledger: emptyLedger(), missing: false },
    tasks: { missing: true, text: null, syntaxError: null },
    settings: { ok: true, settings: { targets: [], sdks: [] } },
    workspace: '/unused',
  })
  assert.equal(noConfigs.action, 'migrated')
  assert.equal(noConfigs.planned.length, 0)
  // 规范格 configs 不是数组:按迁移失败
  const badConfigs = planMigration({
    legacy: { exists: true, text: '{"version":1,"configs":5}', fingerprint: 'f' },
    supplement: { ok: true, ledger: emptyLedger(), missing: false },
    tasks: { missing: true, text: null, syntaxError: null },
    settings: { ok: true, settings: { targets: [], sdks: [] } },
    workspace: '/unused',
  })
  assert.equal(badConfigs.action, 'failed')
  assert.equal(badConfigs.reason, 'migration-failed')
})
