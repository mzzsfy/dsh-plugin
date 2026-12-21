// 补充文件 `.vscode/dsh-tasks.json` 的形状与落盘形态(第 3 节 L126、L133-L136、L183-L193)。
//
// 守的是 r24 的四条硬口径:
//   1. `configs[].task` 是任务副本,任务字段只在副本里,顶层不再有 command/args/options
//   2. `taskLabel` 只在副本里,缺失时按等于 label 读(唯一的旧形状读取)
//   3. 空字段省略:空 args、缺省 cwd、空 env、未分组 group、hidden:false、非空 beforeRun 之外全不写
//   4. `groups[].lastOrder` 键一定在,零成员分组写 null

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SUPPLEMENT_VERSION, emptyLedger, ledgerToDisk, readSupplement, storageWritableOf, validateLedgerShape, vscodeDirProbe, writeFailReasonOf, writeSupplement } from '../src/lib/ledger.mjs'

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ledger-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  try {
    return await fn({ workspace })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// r24 的磁盘形态:字段顺序与省略规则都是契约的一部分
const diskConfig = () => ({
  configId: 'svc',
  label: '服务',
  task: { taskLabel: '服务', command: 'node', args: ['server.js'], options: { cwd: 'sub', env: { A: '1' } } },
  targetId: 't-local',
  group: '组一',
  order: 1000,
  hidden: true,
  build: { command: 'npm', args: ['run', 'build'] },
  beforeRun: ['echo hi'],
})

test('落盘:configs[].task 是任务副本,顶层不再写 command/args/options/taskLabel', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.configs = [diskConfig()]
    ledger.txn = { seq: 1, tasksDigest: 'x', configsDigest: 'y' }
    await writeSupplement(workspace, ledger)
    const raw = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(raw.configs[0], diskConfig())
    for (const key of ['command', 'args', 'options', 'taskLabel', 'sdkId', 'envVars']) {
      assert.equal(key in raw.configs[0], false, `顶层不允许出现 ${key}`)
    }
    assert.equal(raw.version, SUPPLEMENT_VERSION)
  })
})

test('ACC-LIST-04 配置和空分组排序值按安全整数落盘，拒绝小数、字符串和越界值', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.configs = [{ configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'echo' }, order: -10 }]
    ledger.groups = [{ name: '空组', collapsed: false, lastOrder: 17, createdSeq: 1 }]
    await writeSupplement(workspace, ledger)
    const raw = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.equal(raw.configs[0].order, -10)
    assert.equal(raw.groups[0].lastOrder, 17)
    assert.equal(validateLedgerShape(raw).ok, true)
    for (const [section, key] of [['configs', 'order'], ['groups', 'lastOrder']]) {
      for (const invalid of [1.5, '12', Number.MAX_SAFE_INTEGER + 1]) {
        const sample = structuredClone(raw)
        sample[section][0][key] = invalid
        assert.equal(validateLedgerShape(sample).reason, 'order-invalid')
      }
    }
  })
})

test('落盘:groups[].lastOrder 键一定在,零成员分组写 null,有位置写整数', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.groups = [
      { name: '空的', collapsed: false, lastOrder: null, createdSeq: 0 },
      { name: '有位置', collapsed: true, lastOrder: 2000, createdSeq: 1 },
    ]
    await writeSupplement(workspace, ledger)
    const raw = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(raw.groups, [
      { name: '空的', collapsed: false, lastOrder: null, createdSeq: 0 },
      { name: '有位置', collapsed: true, lastOrder: 2000, createdSeq: 1 },
    ])
    assert.ok('lastOrder' in raw.groups[0], '零成员分组的 lastOrder 键不能省略')
  })
})

test('落盘:空 args、缺省 cwd、空 env、未分组、hidden:false 全部省略键', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.configs = [
      {
        configId: 'a',
        label: 'A',
        task: { taskLabel: 'A', command: 'echo' },
        targetId: null,
        group: null,
        hidden: false,
        order: 0,
        beforeRun: [],
        build: null,
      },
    ]
    await writeSupplement(workspace, ledger)
    const text = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8')
    const raw = JSON.parse(text)
    assert.deepEqual(raw.configs[0], { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'echo' }, order: 0 })
    assert.equal(text.includes('"hidden"'), false)
    assert.equal(text.includes('"group"'), false)
    assert.equal(text.includes('"beforeRun"'), false)
    assert.equal(text.includes('"build"'), false)
    assert.equal(text.includes('"envVars"'), false)
    assert.equal(text.includes('"sdkId"'), false)
  })
})

test('读取:磁盘形态读成内部平铺形态,任务字段从副本取', async () => {
  await withWorkspace(async ({ workspace }) => {
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify({ version: 1, txn: { seq: 3 }, retiredIds: [], groups: [], configs: [diskConfig()] }, null, 2)}\n`, 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.revision, 3)
    const flat = read.ledger.configs[0]
    assert.equal(flat.command, 'node')
    assert.deepEqual(flat.args, ['server.js'])
    assert.equal(flat.taskLabel, '服务')
    assert.equal(flat.options.cwd, 'sub')
    assert.deepEqual(flat.options.env, { A: '1' })
  })
})

test('读取:旧形状把 command/args/options 写在配置顶层的,不再接受(只有 taskLabel 允许缺失)', async () => {
  await withWorkspace(async ({ workspace }) => {
    await writeFile(
      join(workspace, '.vscode', 'dsh-tasks.json'),
      `${JSON.stringify({ version: 1, configs: [{ configId: 'a', label: 'A', command: 'echo', args: [], order: 0 }] }, null, 2)}\n`,
      'utf8',
    )
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'shape-invalid')
  })
})

test('读取:configs[].task 必须是对象,command 必须是字符串', async () => {
  const noTask = validateLedgerShape({ version: 1, configs: [{ configId: 'a', label: 'A', order: 0 }] })
  assert.equal(noTask.ok, false)
  assert.equal(noTask.reason, 'shape-invalid')
  const badCommand = validateLedgerShape({ version: 1, configs: [{ configId: 'a', label: 'A', task: { command: 5 }, order: 0 }] })
  assert.equal(badCommand.ok, false)
  assert.equal(badCommand.reason, 'shape-invalid')
})

test('读取:迁移降级写出的空命令配置可以读(空串合法,拒绝空命令是保存侧的规则)', () => {
  const read = validateLedgerShape({ version: 1, configs: [{ configId: 'a', label: 'A', task: { command: '' }, order: 0 }] })
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.ledger.configs[0].command, '')
})

test('读取:taskLabel 缺失按 label 补齐,读到的是平铺形态的值', () => {
  const read = validateLedgerShape({ version: 1, configs: [{ configId: 'a', label: ' 名字 ', task: { command: 'echo' }, order: 0 }] })
  assert.equal(read.ok, true)
  assert.equal(read.ledger.configs[0].label, '名字')
  assert.equal(read.ledger.configs[0].taskLabel, '名字')
})

test('读取:group 段落缺失时不造组,lastOrder 缺省按 null', () => {
  const read = validateLedgerShape({ version: 1, groups: [{ name: 'g', collapsed: false }], configs: [] })
  assert.equal(read.ok, true)
  assert.deepEqual(read.ledger.groups, [{ name: 'g', collapsed: false, lastOrder: null, createdSeq: 0 }])
})

test('往返:读出来再写回去,字节完全一致(唯一 reader/writer)', async () => {
  await withWorkspace(async ({ workspace }) => {
    const original = `${JSON.stringify(
      {
        version: 1,
        txn: { seq: 2, state: 'committed', tasksDigest: 'd1', configsDigest: 'd2' },
        groups: [{ name: '组一', collapsed: false, lastOrder: null, createdSeq: 0 }],
        retiredIds: ['gone'],
        configs: [diskConfig()],
      },
      null,
      2,
    )}\n`
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), original, 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    await writeSupplement(workspace, read.ledger)
    assert.equal(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'), original)
  })
})

test('读取:txn 四键,state 只允许 committed(r24 L140)', () => {
  const ok = validateLedgerShape({ version: 1, txn: { seq: 2, state: 'committed', tasksDigest: 'a', configsDigest: 'b' }, configs: [] })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(ok.ledger.txn, { seq: 2, state: 'committed', tasksDigest: 'a', configsDigest: 'b' })
  const bad = validateLedgerShape({ version: 1, txn: { seq: 2, state: 'pending' }, configs: [] })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'shape-invalid')
})

test('落盘:未声明字段保留并原样写回(不认识不等于可以删)', () => {
  const shape = validateLedgerShape({
    version: 1,
    customTop: { x: 1 },
    configs: [{ configId: 'a', label: 'A', task: { command: 'echo', customTask: true }, order: 0, customField: 'v' }],
  })
  assert.equal(shape.ok, true)
  const disk = ledgerToDisk(shape.ledger)
  assert.deepEqual(disk.customTop, { x: 1 })
  assert.equal(disk.configs[0].customField, 'v')
  assert.equal(disk.configs[0].task.customTask, true)
})

test('读取:只差大小写的两个组名按 duplicate-entry 报,不按 shape-invalid', () => {
  const shape = validateLedgerShape({
    version: 1,
    groups: [{ name: 'Web', collapsed: false }, { name: 'web', collapsed: false }],
    configs: [],
  })
  assert.equal(shape.ok, false)
  assert.equal(shape.reason, 'duplicate-entry', '重复条目走 duplicate-entry')
  assert.notEqual(shape.reason, 'shape-invalid')
})

test('第 0 步:.vscode 位置不能当目录时 storage-path-invalid;读取不创建 .vscode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ledger-probe-'))
  const workspace = join(dir, 'ws')
  await mkdir(workspace, { recursive: true })
  try {
    // 目录不存在:探针通过但 exists:false,且不创建目录
    const missing = await vscodeDirProbe(workspace)
    assert.deepEqual(missing, { ok: true, exists: false })
    await assert.rejects(readFile(join(workspace, '.vscode'), 'utf8'))
    // .vscode 是文件:storage-path-invalid
    await writeFile(join(workspace, '.vscode'), 'not a dir', 'utf8')
    const file = await vscodeDirProbe(workspace)
    assert.equal(file.ok, false)
    assert.match(file.detail, /不是目录/)
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'storage-path-invalid')
    // 不可写是置灰态不是损坏:目录不存在时不创建,按可写
    await rm(join(workspace, '.vscode'), { force: true })
    assert.equal(await storageWritableOf(workspace), true)
    await mkdir(join(workspace, '.vscode'))
    assert.equal(await storageWritableOf(workspace), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('写盘错误:.vscode 不可写的 errno 归 storage-path-readonly,其余归 storage-path-invalid', () => {
  for (const code of ['EACCES', 'EPERM', 'EROFS']) {
    assert.equal(writeFailReasonOf({ code }), 'storage-path-readonly', code)
  }
  for (const code of ['ENOSPC', 'ENOTDIR', 'EIO', undefined]) {
    assert.equal(writeFailReasonOf({ code }), 'storage-path-invalid', String(code))
  }
})
