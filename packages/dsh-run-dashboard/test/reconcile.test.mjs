import { test } from 'node:test'
import assert from 'node:assert/strict'

import { digestOfTask } from '../src/lib/ledger.mjs'
import { hasTaskFieldConflict, NOTE, reconcile, retireDisappeared, taskFieldConflictConfigIdsOf } from '../src/lib/reconcile.mjs'

const mkConfig = (over) => ({
  configId: 'c-a',
  label: 'A',
  taskLabel: 'A',
  command: 'echo',
  args: ['a'],
  options: { cwd: null, env: {} },
  group: null,
  hidden: false,
  order: 0,
  targetId: null,
  envVars: {},
  sdkId: null,
  ...over,
})

const taskOf = (config) => ({
  label: config.taskLabel ?? config.label,
  type: 'process',
  command: config.command,
  args: [...config.args],
  options: { ...config.options },
})

test('对账:第 2 行——文件与账本一致,原样保留并认领', () => {
  const config = mkConfig()
  const result = reconcile({ configs: [config], tasks: [taskOf(config)] })
  assert.equal(result.changed, false)
  assert.deepEqual(result.notes, [])
  assert.equal(result.configs[0].taskLabel, 'A')
  assert.equal(result.unattributed.length, 0)
})

test('对账:原名缺失，不认领唯一相同内容的任务', () => {
  const config = mkConfig({ label: 'B', taskLabel: 'A' })
  const renamed = { label: 'NewName', type: 'process', command: 'echo', args: ['a'], options: { cwd: null, env: {} } }
  const result = reconcile({ configs: [config], tasks: [renamed] })
  assert.equal(result.configs[0].taskLabel, 'A')
  assert.deepEqual(result.unattributed, [renamed])
  assert.deepEqual(result.notes.map(note => note.type), [NOTE.REBUILT])
})

test('对账:第 4 行——有多个候选时不认领,按重建处理', () => {
  const config = mkConfig({ label: 'B', taskLabel: 'A' })
  const same = { type: 'process', command: 'echo', args: ['a'], options: { cwd: null, env: {} } }
  const result = reconcile({
    configs: [config],
    tasks: [{ ...same, label: 'X' }, { ...same, label: 'Y' }],
  })
  assert.deepEqual(result.unattributed.map(task => task.label), ['X', 'Y'])
  assert.deepEqual(result.notes.map(note => note.type), [NOTE.REBUILT])
  assert.equal(result.configs[0].taskLabel, config.taskLabel)
})

test('对账:任务内容交叉相等也不交换配置名', () => {
  const a = mkConfig({ configId: 'c-a', label: 'A', taskLabel: 'A', command: 'echo', args: ['a'] })
  const b = mkConfig({ configId: 'c-b', label: 'B', taskLabel: 'B', command: 'echo', args: ['b'] })
  // tasks.json 里:label A 的任务执行 b 的命令,label B 的任务执行 a 的命令
  const tasks = [
    { label: 'A', type: 'process', command: 'echo', args: ['b'], options: { cwd: null, env: {} } },
    { label: 'B', type: 'process', command: 'echo', args: ['a'], options: { cwd: null, env: {} } },
  ]
  const result = reconcile({ configs: [a, b], tasks })
  assert.deepEqual(result.notes.map(note => note.type), [NOTE.COMMAND_CHANGED, NOTE.COMMAND_CHANGED])
  assert.deepEqual(result.configs.map(c => [c.configId, c.label, c.args]), [['c-a', 'A', ['b']], ['c-b', 'B', ['a']]])
})

test('对账:第 5 行不成立时不误判互换', () => {
  const a = mkConfig({ configId: 'c-a', label: 'A', command: 'echo', args: ['a'] })
  const b = mkConfig({ configId: 'c-b', label: 'B', taskLabel: 'B', command: 'echo', args: ['b'] })
  // 两条任务内容与各自账本一致,没有互换
  const result = reconcile({ configs: [a, b], tasks: [taskOf(a), taskOf(b)] })
  assert.deepEqual(result.notes, [])
})

test('对账:第 7 行——任务被删,按账本重建', () => {
  const config = mkConfig()
  const result = reconcile({ configs: [config], tasks: [] })
  assert.ok(result.notes.some((n) => n.type === NOTE.REBUILT))
  assert.equal(result.configs[0].label, 'A')
})

test('对账:用户自己的任务原样保留,不进未归属列表', () => {
  const config = mkConfig()
  const userTask = { label: '用户任务', type: 'shell', command: 'ls' }
  const result = reconcile({ configs: [config], tasks: [taskOf(config), userTask] })
  assert.equal(result.unattributed.length, 0)
})

test('对账:DSH 任务在多条配置之外残留时进未归属列表', () => {
  const config = mkConfig()
  const orphan = { label: 'Z', type: 'process', command: 'echo', args: ['z'] }
  const result = reconcile({ configs: [config], tasks: [taskOf(config), orphan] })
  assert.equal(result.unattributed.length, 1)
  assert.equal(result.unattributed[0].label, 'Z')
})

test('对账:taskLabel 缺失按等于 label 处理', () => {
  const config = mkConfig({ taskLabel: null })
  const result = reconcile({ configs: [config], tasks: [taskOf({ ...config, taskLabel: 'A' })] })
  assert.equal(result.changed, false)
})

test('digest:忽略 label,只看四项内容', () => {
  const base = { command: 'echo', args: ['a'], options: { cwd: null, env: {} } }
  assert.equal(digestOfTask({ ...base, label: 'X' }), digestOfTask({ ...base, label: 'Y' }))
})

test('digest:args 顺序计入', () => {
  const a = { command: 'echo', args: ['a', 'b'] }
  const b = { command: 'echo', args: ['b', 'a'] }
  assert.notEqual(digestOfTask(a), digestOfTask(b))
})

test('digest:env 键序不影响结果', () => {
  const a = { command: 'e', options: { env: { A: '1', B: '2' } } }
  const b = { command: 'e', options: { env: { B: '2', A: '1' } } }
  assert.equal(digestOfTask(a), digestOfTask(b))
})

test('digest:cwd 省略与空串视为相同', () => {
  const a = { command: 'e' }
  const b = { command: 'e', options: { cwd: '' } }
  assert.equal(digestOfTask(a), digestOfTask(b))
})

test('退役:消失的 configId 进 retiredIds,已退役的不重复追加', () => {
  const appended = retireDisappeared({
    previousIds: ['a', 'b', 'c'],
    currentIds: ['a'],
    retiredIds: ['c'],
  })
  assert.deepEqual(appended, ['b'])
})

test('退役:新增的 ID 不影响', () => {
  const appended = retireDisappeared({ previousIds: ['a'], currentIds: ['a', 'z'], retiredIds: [] })
  assert.deepEqual(appended, [])
})

test('DSH 字段冲突:DSH 任务带 dependsOn 时该配置进冲突集,用户任务不算', () => {
  const config = mkConfig()
  const dsh = { ...taskOf(config), dependsOn: ['其它'] }
  assert.equal(hasTaskFieldConflict(dsh), true, 'DSH 任务的 dependsOn 是冲突字段')
  assert.equal(hasTaskFieldConflict(taskOf(config)), false)
  assert.equal(hasTaskFieldConflict({ label: 'U', type: 'shell', command: 'echo', dependsOn: ['x'] }), false, '用户任务不管')
  const conflicted = taskFieldConflictConfigIdsOf({ configs: [config] }, [dsh])
  assert.deepEqual([...conflicted], ['c-a'])
})
