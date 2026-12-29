// ACC-STORE-24/25/26/28/29: 对账的撞名、改名、复制、对调、对调后再改的判定规则。
// 走纯函数 reconcile(与 test/reconcile.test.mjs 同一套夹具)。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NOTE, labelCollision, reconcile } from '../src/lib/reconcile.mjs'

const mkConfig = (over) => ({
  configId: 'c-a', label: 'A', taskLabel: 'A', command: 'echo', args: ['a'],
  options: { cwd: null, env: {} }, group: null, hidden: false, order: 0,
  targetId: null, envVars: {}, sdkId: null,
  ...over,
})
const taskOf = (config) => ({
  label: config.taskLabel ?? config.label, type: 'process', command: config.command,
  args: [...config.args], options: { ...config.options },
})
const types = (notes) => notes.map((n) => n.type).sort()
const idOf = (result, configId) => result.configs.find((c) => c.configId === configId)

test('ACC-STORE-24 撞名先于对账判定；未归属任务保留书写顺序', () => {
  // 两条配置同名 → 撞名(第 1 行先于对账),由 labelCollision 判定
  const sameLabel = labelCollision([mkConfig({ configId: 'c-1' }), mkConfig({ configId: 'c-2' })], [])
  assert.equal(sameLabel, 'A', '同名配置进撞名分支')
  // 两个未归属任务内容相同
  const a = mkConfig({ configId: 'c-a', label: 'A', args: ['x'] })
  const result = reconcile({
    configs: [a],
    tasks: [
      { label: 'dup', type: 'process', command: 'echo', args: ['y'] },
      { label: 'dup2', type: 'process', command: 'echo', args: ['y'] },
    ],
  })
  assert.deepEqual(result.unattributed.map(task => task.label), ['dup', 'dup2'])
})

test('ACC-STORE-25 即便只有一个同摘要的异名任务，也不接管', () => {
  const config = mkConfig({ configId: 'c-a', label: 'A', taskLabel: 'A', args: ['a'] })
  const single = reconcile({
    configs: [config],
    tasks: [{ label: 'NewName', type: 'process', command: 'echo', args: ['a'] }],
  })
  assert.equal(idOf(single, 'c-a').label, 'A')
  assert.deepEqual(single.unattributed.map(task => task.label), ['NewName'])
  // 多个候选 → 不认领并重建
  const multi = reconcile({
    configs: [config],
    tasks: [
      { label: 'N1', type: 'process', command: 'echo', args: ['a'] },
      { label: 'N2', type: 'process', command: 'echo', args: ['a'] },
    ],
  })
  assert.ok(multi.notes.some((n) => n.type === NOTE.REBUILT), '多个候选不认领并重建')
  // 旧名被用户任务重新占用 → 不认领改名的任务;按改命令采纳或按原 label 走
  const occupied = reconcile({
    configs: [config],
    tasks: [
      { label: 'A', type: 'process', command: 'other-cmd', args: [] },
      { label: 'NewName', type: 'process', command: 'echo', args: ['a'] },
    ],
  })
  assert.equal(occupied.notes.some((n) => n.type === NOTE.RENAMED), false, '旧名被占时不认领改名')
  assert.equal(idOf(occupied, 'c-a').label, 'A', '配置名字保持 A')
})

test('ACC-STORE-26 账本显式定位键优先于显示名，副本相同的配置不认领异名任务', () => {
  // 原任务被改名(config.taskLabel 指到新名),旧名 A 被用户任务占用
  const config = mkConfig({ configId: 'c-a', label: 'A', taskLabel: 'Renamed', args: ['a'] })
  const result = reconcile({
    configs: [config],
    tasks: [
      { label: 'A', type: 'process', command: 'user-cmd', args: [] },
      { label: 'Renamed', type: 'process', command: 'echo', args: ['a'] },
    ],
  })
  const adopted = idOf(result, 'c-a')
  assert.equal(adopted.taskLabel, 'Renamed')
  assert.equal(adopted.command, 'echo')
  assert.deepEqual(result.unattributed.map(task => task.label), ['A'])
  // 两条副本相同的配置:不会认领同一个任务
  const dupConfigs = [
    mkConfig({ configId: 'c-1', label: 'A', args: ['same'] }),
    mkConfig({ configId: 'c-2', label: 'B', taskLabel: 'B', args: ['same'] }),
  ]
  const dup = reconcile({
    configs: dupConfigs,
    tasks: [{ label: 'U', type: 'process', command: 'echo', args: ['same'] }],
  })
  const labels = dup.configs.map((c) => c.label).sort()
  assert.deepEqual(labels, ['A', 'B'])
  assert.deepEqual(dup.unattributed.map(task => task.label), ['U'])
})

test('ACC-STORE-28 交叉指向且内容交叉相等，也不自动对调名称', () => {
  const a = mkConfig({ configId: 'c-a', label: 'A', taskLabel: 'B', command: 'echo', args: ['a'] })
  const b = mkConfig({ configId: 'c-b', label: 'B', taskLabel: 'A', command: 'echo', args: ['b'] })
  const tasks = [
    { label: 'A', type: 'process', command: 'echo', args: ['b'], options: { cwd: null, env: {} } },
    { label: 'B', type: 'process', command: 'echo', args: ['a'], options: { cwd: null, env: {} } },
  ]
  const result = reconcile({ configs: [a, b], tasks })
  assert.deepEqual(result.notes, [])
  assert.equal(idOf(result, 'c-a').label, 'A')
  assert.equal(idOf(result, 'c-b').label, 'B')
  // 两边 digest 相等时不配对(反例,与 reconcile-store131 一致)
  const same = [
    mkConfig({ configId: 'c-1', label: 'X', taskLabel: 'X', command: 'echo', args: ['same'] }),
    mkConfig({ configId: 'c-2', label: 'Y', taskLabel: 'Y', command: 'echo', args: ['same'] }),
  ]
  const notSwap = reconcile({ configs: same, tasks: [] })
  assert.deepEqual(types(notSwap.notes), [NOTE.REBUILT, NOTE.REBUILT])
})

test('ACC-STORE-29 对调后修改及三个以上轮转均按同名改命令处理', () => {
  const a = mkConfig({ configId: 'c-a', label: 'A', taskLabel: 'A', command: 'echo', args: ['a'] })
  const b = mkConfig({ configId: 'c-b', label: 'B', taskLabel: 'B', command: 'echo', args: ['b'] })
  const tasks = [
    { label: 'A', type: 'process', command: 'echo', args: ['b'], options: { cwd: null, env: {} } },
    { label: 'B', type: 'process', command: 'echo', args: ['CHANGED'], options: { cwd: null, env: {} } },
  ]
  const result = reconcile({ configs: [a, b], tasks })
  assert.ok(result.notes.some((n) => n.type === NOTE.COMMAND_CHANGED), '按改命令采纳')
  assert.ok(idOf(result, 'c-b').args.includes('CHANGED') || idOf(result, 'c-a').args.includes('CHANGED'), '命令采纳来自任务文件')
  // 三个及以上轮转按改命令处理:不判对调
  const three = [
    mkConfig({ configId: 'c-1', label: 'A', args: ['a'] }),
    mkConfig({ configId: 'c-2', label: 'B', taskLabel: 'B', args: ['b'] }),
    mkConfig({ configId: 'c-3', label: 'C', taskLabel: 'C', args: ['c'] }),
  ]
  const rotated = reconcile({
    configs: three,
    tasks: [
      { label: 'A', type: 'process', command: 'echo', args: ['b'] },
      { label: 'B', type: 'process', command: 'echo', args: ['c'] },
      { label: 'C', type: 'process', command: 'echo', args: ['a'] },
    ],
  })
  assert.deepEqual(types(rotated.notes), Array(3).fill(NOTE.COMMAND_CHANGED))
})
