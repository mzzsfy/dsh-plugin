// ACC-LIST-03/07/13/14 的补测:order 纯函数层。
// 条款出处:.work/run-dashboard-product-requirements.r24-freeze.md §10 列表条目
// (「跨组拖动只改被拖的配置」「拖到两个相邻单元之间取整数中点」「不变量不满足时
//  只重编号所在范围并逐步向外扩大」「大步长为 1000」)。
// 拖动落点的实现只有 src/lib/order.mjs 这一份纯函数,没有 DOM 拖放层,本文件只断言
// 纯函数可证伪的部分;页面级断言不在本文件范围。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ORDER_STEP,
  buildUnits,
  defaultOrderFor,
  keyAtSeriesEnd,
  midpointKey,
  renumberAll,
  spreadInsideGroup,
  unitsAreSpaced,
} from '../src/lib/order.mjs'

const config = (configId, order, group = null) => ({ configId, order, group, label: configId })
const group = (name, lastOrder = null, createdSeq = 0) => ({ name, lastOrder, createdSeq, collapsed: false })

// ACC-LIST-07:拖到两个相邻单元之间取整数中点 floor((a+b)/2);
// 相邻键(差 ≤ 1)取不出整数时才轮到重编号,而不是返回小数。
test('ACC-LIST-07 中点:相邻键之间取 floor((a+b)/2),差不足 2 才为 null', () => {
  // 常规中点:恰好整除与不整除各一
  assert.equal(midpointKey(1000, 3000), 2000, 'floor((1000+3000)/2)=2000')
  assert.equal(midpointKey(0, 1001), 500, 'floor((0+1001)/2)=500')
  assert.equal(midpointKey(0, 1000), 500, 'floor((0+1000)/2)=500')
  // 差 2:唯一可放的整数
  assert.equal(midpointKey(3, 5), 4)
  // 差 ≤ 1:没有未使用整数,必须返回 null 交给重编号
  assert.equal(midpointKey(3, 4), null, '差 1 没有整数可放')
  assert.equal(midpointKey(3, 3), null, '同键没有整数可放')
  assert.equal(midpointKey(4, 3), null, '两键相邻与书写顺序无关')
})

// ACC-LIST-03 的可证伪部分:把一条平铺配置移进分组(跨组)之后,
// 改动的 order 只允许落在该分组的成员上,分组外的单元一字不动,分组位置也不越出原区间。
// (组内成员按规则等距重编号,那是另一条已单测的规则;这里守的是「别处不动」。)
test('ACC-LIST-03 跨组移动:改动的 order 只落在目标组成员,分组外单元原值不动', () => {
  const configs = [
    config('w-flat', 0),
    config('x-g', 1000, 'G'),
    config('y-g', 2000, 'G'),
    config('z-g', 3000, 'G'),
    config('v-flat', 4000),
  ]
  const units = buildUnits({ configs, groups: [group('G')] })
  const result = spreadInsideGroup({ units, groupName: 'G', memberCount: 3 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.orders.length, 3, '只给目标组的成员发新 order')
  // 目标组的单元在序列里是 index 1..3(前面是 w=0,后面是 v=4000)
  const groupUnitIndexes = units.map((unit, index) => (unit.kind === 'group' && unit.name === 'G' ? index : -1)).filter((index) => index >= 0)
  assert.deepEqual(groupUnitIndexes, [1], '分组 G 占一个单元位')
  // 组外单元的键不变:0 与 4000 原样保留
  assert.equal(units[0].key, 0)
  assert.equal(units[2].key, 4000)
  // 新 order 全部落在分组原键区间 (0, 4000) 内且严格递增:分组位置不动、组内保持次序
  for (const order of result.orders) {
    assert.ok(order > 0 && order < 4000, `新 order ${order} 必须在分组区间内`)
  }
  for (let i = 1; i < result.orders.length; i += 1) {
    assert.ok(result.orders[i] > result.orders[i - 1], '组内等距重编号保持成员次序')
  }
})

// ACC-LIST-13:不变量不满足时先只重编号命中的邻近范围,不够再逐步向外扩大到整个序列;
// 扩大后的序列必须满足「相邻单元的键之间至少留一个未使用整数」。
test('ACC-LIST-13 不变量:先重编号冲突邻近段,再逐步扩到全序列,结果满足不变量', () => {
  // b 与 c 的键只差 1:不变量在 (b,c) 这一段被破坏,a 键独立
  const units = buildUnits({
    configs: [config('a', 0), config('b', 1000), config('c', 1001)],
    groups: [],
  })
  assert.equal(unitsAreSpaced(units), false, '前置:序列确实不满足不变量')
  // 第一步:只重编号相邻的两个冲突单元(b、c),不动 a
  const nearby = renumberAll([units[1], units[2]])
  assert.deepEqual(
    [...nearby.configOrder.entries()],
    [['b', 0], ['c', ORDER_STEP]],
    '邻近段重编号以 0 起点大步长等距',
  )
  // 第二步:范围扩大到整个序列,a 也被卷入,结果仍以 0 起点等距
  const whole = renumberAll(units)
  assert.deepEqual(
    [...whole.configOrder.entries()],
    [['a', 0], ['b', ORDER_STEP], ['c', 2 * ORDER_STEP]],
    '逐步扩大到全序列后等距重编号',
  )
  // 扩大后的序列满足不变量
  const repaired = buildUnits({
    configs: [config('a', 0), config('b', ORDER_STEP), config('c', 2 * ORDER_STEP)],
    groups: [],
  })
  assert.equal(unitsAreSpaced(repaired), true, '重编号后的序列满足不变量')
})

// ACC-LIST-14:大步长是 1000。新建的默认 order 与末单元差一个大步长;
// 序列端部拖动同样加减一个大步长;与零成员分组的 lastOrder 相同或相邻时继续让开一个步长。
test('ACC-LIST-14 大步长:默认 order 与末单元差 1000,端部拖动加减 1000', () => {
  assert.equal(ORDER_STEP, 1000, '大步长常量就是 1000')
  // 空序列取 0
  assert.equal(defaultOrderFor({ configs: [], groups: [] }), 0)
  // 非空序列:末单元键 + 1000
  assert.equal(defaultOrderFor({ configs: [config('a', 0)], groups: [] }), 1000)
  assert.equal(defaultOrderFor({ configs: [config('a', 250)], groups: [] }), 1250)
  // 默认键与零成员分组 lastOrder 相同时继续加一个步长让开
  assert.equal(defaultOrderFor({ configs: [config('a', 0)], groups: [group('G', 1000)] }), 2000)
  // 拖到序列末尾:末键 + 1000;拖到序列开头:0(首键 1000 减 1000)
  const units = [{ key: 1000 }, { key: 2000 }]
  assert.equal(keyAtSeriesEnd({ units, atStart: false }), 3000)
  assert.equal(keyAtSeriesEnd({ units, atStart: true }), 0)
  assert.equal(keyAtSeriesEnd({ units: [], atStart: false }), 0, '空序列两端都取 0')
})
