// 共享投影层:第 3 节「同一字段只有一个存储归属」的唯一落地点。
//
// 这些场景守的是「一份算法」:账本 `configs[].task` 副本 ↔ 内部平铺配置 ↔ tasks.json 任务对象,
// 三侧的省略规则、digest 输入域、两份语义指纹(任务文件含名字、账本只含 configs+groups)都在这里定死。
// 读数一律按 r24 字节与字段比较:期望值都是手推的字面量,不由被测代码算。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  configsFingerprintOf,
  digestOfTask,
  taskCopyOf,
  taskFileFingerprintOf,
  taskOfConfig,
  flatConfigOf,
  configOfFlat,
} from '../src/lib/config-task.mjs'

// A 面:磁盘上一条配置的账本形态(r24 L126)
const diskConfig = () => ({
  configId: 'svc',
  label: '服务',
  task: { taskLabel: '服务', command: 'node', args: ['server.js'] },
  targetId: 't-local',
  order: 1000,
})

// B 面:同一个任务在 tasks.json 里的形态(r24 L134:文件里原来有 args 就写)
const fileTask = () => ({ label: '服务', type: 'process', command: 'node', args: ['server.js'], options: {} })

test('副本:任务对象只带用户声明过的键,空数组/空 cwd/空 env 一律省略', () => {
  const copy = taskCopyOf({ label: 'svc', type: 'process', command: 'node', args: [], options: {} })
  // 手推:args 为空 → 不写;options 无内容 → 整个键不写
  assert.deepEqual(copy, { taskLabel: 'svc', command: 'node' })
  assert.equal('args' in copy, false)
  assert.equal('options' in copy, false)
})

test('副本:有 args/cwd/env 时逐字段写回,env 原样不展开', () => {
  const copy = taskCopyOf({
    label: 'svc',
    type: 'process',
    command: 'node',
    args: ['a', 'b'],
    options: { cwd: 'sub', env: { PATH: '/x/bin', K: 'v' } },
  })
  assert.deepEqual(copy, { taskLabel: 'svc', command: 'node', args: ['a', 'b'], options: { cwd: 'sub', env: { PATH: '/x/bin', K: 'v' } } })
})

test('副本:taskLabel 缺失、非字符串、空串或纯空白都等于 label(唯一允许读旧形状的地方)', () => {
  for (const missing of [undefined, null, 42, '', '   ']) {
    assert.equal(taskCopyOf({ label: '  A  ', command: 'echo', taskLabel: missing }).taskLabel, 'A')
  }
  assert.equal(taskCopyOf({ label: 'A', command: 'echo', taskLabel: ' B ' }).taskLabel, 'B')
})

test('投影:副本 → tasks.json 任务,键序 label/type/command/args/options 固定', () => {
  const task = taskOfConfig(diskConfig())
  assert.deepEqual(Object.keys(task), ['label', 'type', 'command', 'args', 'options'])
  assert.equal(task.type, 'process')
  assert.deepEqual(task.args, ['server.js'])
  // 副本里没有 options → 文件里仍写空对象(options 一律写出,r24 L135)
  assert.deepEqual(task.options, {})
})

test('投影:新任务带 args 数组(新建出来的同形),options 里只有用户声明过的键', () => {
  const task = taskOfConfig({ configId: 'a', label: 'A', task: { command: 'echo', args: [] } })
  assert.deepEqual(task.args, [])
  assert.deepEqual(task.options, {})
})

test('往返:磁盘配置 → 平铺 → 磁盘配置,字节级同形(唯一 reader/writer)', () => {
  const flat = flatConfigOf(diskConfig())
  const back = configOfFlat(flat)
  assert.deepEqual(back, diskConfig())
})

test('往返:从任务文件投影出来的新配置往返后固定写出 options,空 args 仍省略', () => {
  // 新建配置的副本来自任务对象(没有 taskLabel、options 一律在),往返后形态不变
  const source = { configId: 'a', label: 'A', task: { command: 'echo', options: {} }, order: 0 }
  assert.deepEqual(configOfFlat(flatConfigOf(source)), { ...source, task: { taskLabel: 'A', command: 'echo', options: {} } })
})

test('往返:旧形状缺 taskLabel 的配置往返后补上 taskLabel(它就是 label)', () => {
  const legacy = flatConfigOf({ configId: 'a', label: 'A', task: { command: 'echo' } })
  assert.deepEqual(configOfFlat(legacy), { configId: 'a', label: 'A', task: { taskLabel: 'A', command: 'echo' } })
})

test('digest:不含 label、不含 type、不含 presentation,args 顺序与 env 键序之外的内容计入', () => {
  const base = { command: 'node', args: ['a'], options: { env: { A: '1', B: '2' } } }
  const renamed = { ...base, label: '别的名字', type: 'shell', problemMatcher: ['$x'], presentation: { echo: false } }
  assert.equal(digestOfTask(renamed), digestOfTask(base), '改名字与未声明字段不改 digest')
  assert.notEqual(digestOfTask({ ...base, args: ['b'] }), digestOfTask(base), 'args 顺序与取值计入')
})

test('digest:账本副本与任务文件里同一条任务算同一个值', () => {
  // 账本副本与 tasks.json 任务只有承载形状不同,输入域相同
  assert.equal(digestOfTask(diskConfig().task), digestOfTask(fileTask()))
})

test('任务文件语义指纹:改名要变(r24 L140 只忽略数组书写顺序与 env 键序)', () => {
  const a = [{ label: 'A', type: 'process', command: 'node' }]
  const renamed = [{ label: 'B', type: 'process', command: 'node' }]
  assert.notEqual(taskFileFingerprintOf(renamed), taskFileFingerprintOf(a), '改名是外部更改,指纹必须变')
})

test('任务文件语义指纹:数组书写顺序不计,env 键序不计', () => {
  const a = [
    { label: 'A', command: 'x', options: { env: { P: '1', Q: '2' } } },
    { label: 'B', command: 'y' },
  ]
  const b = [
    { label: 'B', command: 'y' },
    { label: 'A', command: 'x', options: { env: { Q: '2', P: '1' } } },
  ]
  assert.equal(taskFileFingerprintOf(a), taskFileFingerprintOf(b))
})

test('任务文件语义指纹:未声明字段计入(问题匹配器等是用户的,改了就是外部改动)', () => {
  const a = [{ label: 'A', command: 'x' }]
  const b = [{ label: 'A', command: 'x', problemMatcher: ['$tsc'] }]
  assert.notEqual(taskFileFingerprintOf(a), taskFileFingerprintOf(b))
})

test('账本语义指纹:只含 configs 与 groups,不含 txn/migration/retiredIds', () => {
  const ledger = { version: 1, txn: { seq: 7 }, migration: { sourceFingerprint: null }, retiredIds: ['z'], configs: [diskConfig()], groups: [] }
  const withoutTxn = { version: 1, configs: [diskConfig()], groups: [] }
  assert.equal(configsFingerprintOf(ledger), configsFingerprintOf(withoutTxn))
})

test('账本语义指纹:只有 txn.seq 变化时不等于没变——两组指纹外另有 seq 校验', () => {
  // 这条断言的是「指纹不负责 seq」:seq 变了指纹不变,调用方必须另外比 revision
  const a = { version: 1, txn: { seq: 1 }, configs: [diskConfig()], groups: [] }
  const b = { version: 1, txn: { seq: 2 }, configs: [diskConfig()], groups: [] }
  assert.equal(configsFingerprintOf(a), configsFingerprintOf(b))
})

test('账本语义指纹:group.lastOrder 为 null 与为整数不同,configs 里嵌套 task 的每个子字段都计入', () => {
  const base = { configs: [diskConfig()], groups: [{ name: 'g', collapsed: false, lastOrder: null, createdSeq: 0 }] }
  const withOrder = { configs: [diskConfig()], groups: [{ name: 'g', collapsed: false, lastOrder: 1000, createdSeq: 0 }] }
  assert.notEqual(configsFingerprintOf(withOrder), configsFingerprintOf(base))
  const changedTask = { ...base, configs: [{ ...diskConfig(), task: { ...diskConfig().task, args: ['x.js'] } }] }
  assert.notEqual(configsFingerprintOf(changedTask), configsFingerprintOf(base))
})

test('账本语义指纹:taskLabel 都没写(旧文件)与显式写成 label 同值', () => {
  const legacy = { configs: [{ configId: 'a', label: 'A', task: { command: 'echo' } }], groups: [] }
  const written = { configs: [{ configId: 'a', label: 'A', task: { command: 'echo', taskLabel: 'A' } }], groups: [] }
  assert.equal(configsFingerprintOf(legacy), configsFingerprintOf(written))
})
