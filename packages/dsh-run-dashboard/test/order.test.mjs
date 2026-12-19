import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ORDER_STEP,
  buildUnits,
  defaultOrderFor,
  keyAtSeriesEnd,
  midpointKey,
  renumberAll,
  shiftGroup,
  sortUnits,
  spreadInRange,
  spreadInsideGroup,
  unitsAreSpaced,
} from '../src/lib/order.mjs'

const config = (configId, order, group = null) => ({ configId, order, group, label: configId })
const group = (name, lastOrder = null, createdSeq = 0) => ({ name, lastOrder, createdSeq, collapsed: false })

test('排序:未分组配置与分组按键升序,配置与分组同键时配置在前', () => {
  const units = buildUnits({
    configs: [config('a', 1000), config('b', 2000, 'G')],
    groups: [group('G')],
  })
  assert.deepEqual(units.map((u) => u.key), [1000, 2000])
  assert.deepEqual(units.map((u) => u.kind), ['config', 'group'])
})

test('排序:分组键取成员最小 order', () => {
  const units = buildUnits({
    configs: [config('a', 5000, 'G'), config('b', 1500, 'G')],
    groups: [group('G')],
  })
  const g = units.find((u) => u.kind === 'group')
  assert.equal(g.key, 1500)
})

test('排序:从未有过成员的零成员分组排在最前,按创建先后', () => {
  const units = buildUnits({
    configs: [config('a', 0)],
    groups: [group('后建', null, 2), group('先建', null, 1)],
  })
  assert.deepEqual(
    units.map((u) => (u.kind === 'group' ? u.name : u.config.configId)),
    ['先建', '后建', 'a'],
  )
})

test('排序:同键兜底按字典序', () => {
  const units = sortUnits([
    { kind: 'config', key: 100, config: config('z', 100), group: null },
    { kind: 'config', key: 100, config: config('a', 100), group: null },
  ])
  assert.deepEqual(units.map((u) => u.config.configId), ['a', 'z'])
})

test('排序:指向不存在分组的配置按未分组解释', () => {
  const units = buildUnits({ configs: [config('a', 1000, '不存在')], groups: [] })
  assert.equal(units.length, 1)
  assert.equal(units[0].kind, 'config')
})

test('不变量:相邻单元之间至少留一个未使用整数', () => {
  assert.equal(unitsAreSpaced([{ key: 0 }, { key: 1000 }, { key: 2000 }]), true)
  assert.equal(unitsAreSpaced([{ key: 0 }, { key: 1 }]), false)
  assert.equal(unitsAreSpaced([{ key: 0 }, { key: 0 }]), false)
})

test('重编号:以 0 为起点大步长等距,零成员分组的 lastOrder 跟着改写', () => {
  const units = [
    { kind: 'config', key: 5, config: config('a', 5), group: null },
    { kind: 'group', key: 6, name: 'G', members: [], group: group('G', 6) },
    { kind: 'config', key: 7, config: config('b', 7), group: null },
  ]
  const { configOrder, groupOrder } = renumberAll(units)
  assert.equal(configOrder.get('a'), 0)
  assert.equal(configOrder.get('b'), 2 * ORDER_STEP)
  assert.equal(groupOrder.get('G'), ORDER_STEP)
})

test('重编号:有成员的分组不写 lastOrder', () => {
  const units = [
    { kind: 'group', key: 0, name: 'G', members: [config('a', 0, 'G')], group: group('G', 99) },
  ]
  const { groupOrder } = renumberAll(units)
  assert.equal(groupOrder.has('G'), false)
})

test('等距分配:区间放不下时返回 null', () => {
  assert.equal(spreadInRange(0, 10, 10), null)
  assert.equal(spreadInRange(0, 3, 2), null)
  assert.deepEqual(spreadInRange(0, 5000, 4), [1000, 2000, 3000, 4000])
})

test('中点:相邻键取不出值', () => {
  assert.equal(midpointKey(0, 1), null)
  assert.equal(midpointKey(1, 0), null)
  assert.equal(midpointKey(0, 1000), 500)
  const big = Number.MAX_SAFE_INTEGER
  assert.equal(midpointKey(big - 2, big), big - 1)
})

test('默认 order:取最后一个单元加大步长,且避开零成员分组 lastOrder', () => {
  const order = defaultOrderFor({
    configs: [config('a', 0)],
    groups: [group('G', 1000)],
  })
  // 最后一个单元是 a(0),加 1000 得 1000,与零成员分组 lastOrder 相同 → 继续加
  assert.equal(order, 2000)
})

test('默认 order:空序列取 0', () => {
  assert.equal(defaultOrderFor({ configs: [], groups: [] }), 0)
})

test('规则 1:拖进分组内部在键区间内等距重编号', () => {
  const units = buildUnits({
    configs: [config('x', 0), config('a', 1000, 'G'), config('b', 2000, 'G'), config('y', 3000)],
    groups: [group('G')],
  })
  const result = spreadInsideGroup({ units, groupName: 'G', memberCount: 3 })
  assert.equal(result.ok, true)
  assert.equal(result.orders.length, 3)
  // 全部落在 0 与 3000 之间
  for (const order of result.orders) assert.ok(order > 0 && order < 3000, String(order))
  // 严格递增
  for (let i = 1; i < result.orders.length; i += 1) assert.ok(result.orders[i] > result.orders[i - 1])
})

test('规则 1:零成员分组以 lastOrder 为中心展开区间', () => {
  const units = buildUnits({ configs: [config('x', 0), config('y', 1000)], groups: [group('G', 5000)] })
  const result = spreadInsideGroup({ units, groupName: 'G', memberCount: 2 })
  assert.equal(result.ok, true)
  for (const order of result.orders) assert.ok(order > 0 && order < 10000, String(order))
})

test('规则 1:分组不存在时报错而不是瞎写', () => {
  const units = buildUnits({ configs: [], groups: [] })
  assert.equal(spreadInsideGroup({ units, groupName: 'G', memberCount: 1 }).ok, false)
})

test('整组平移:保持组内间隔', () => {
  const unit = {
    kind: 'group',
    key: 1000,
    name: 'G',
    members: [config('a', 1000, 'G'), config('b', 2000, 'G')],
  }
  const shifted = shiftGroup({ unit, newKey: 7000 })
  assert.deepEqual(shifted, [
    { configId: 'a', order: 7000 },
    { configId: 'b', order: 8000 },
  ])
})

test('规则 3:序列两端加大步长,空序列取 0', () => {
  const units = [{ key: 1000 }, { key: 2000 }]
  assert.equal(keyAtSeriesEnd({ units, atStart: true }), 0)
  assert.equal(keyAtSeriesEnd({ units, atStart: false }), 3000)
  assert.equal(keyAtSeriesEnd({ units: [], atStart: true }), 0)
})

test('规则 3:越界时返回 null 交给重编号', () => {
  const units = [{ key: Number.MAX_SAFE_INTEGER }]
  assert.equal(keyAtSeriesEnd({ units, atStart: false }), null)
})
