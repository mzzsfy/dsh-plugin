import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ORDER_STEP, buildUnits, unitsAreSpaced } from '../src/lib/order.mjs'
import { DRAG_THRESHOLD_PX, dragEnteredOf, dragTravelOf } from '../src/model/drag-motion.js'
import {
  draggableOf,
  dropPlanOf,
  isForbiddenZone,
} from '../src/client-list/drop.js'

const config = (configId, order, group = null, patch = {}) => ({ configId, name: configId, order, group, label: configId, ...patch })
const group = (name, lastOrder = null, createdSeq = 0) => ({ name, lastOrder, createdSeq, collapsed: false })
const cid = (configId) => ({ kind: 'config', configId })
const gid = (name) => ({ kind: 'group', name })

// 把计划落到一份新数据上,再用 order.mjs 的 buildUnits 重建并校验不变量。
const applyPlan = ({ configs, groups, plan }) => {
  const movedGroup = new Map(plan.configs.map((item) => [item.configId, item.group]))
  const orderMap = new Map(plan.orders.map((item) => [item.configId, item.order]))
  const lastMap = new Map(plan.groups.map((item) => [item.name, item.lastOrder]))
  const nextConfigs = configs.map((item) => {
    const next = { ...item }
    if (orderMap.has(item.configId)) next.order = orderMap.get(item.configId)
    if (movedGroup.has(item.configId)) {
      if (movedGroup.get(item.configId) === null) delete next.group
      else next.group = movedGroup.get(item.configId)
    }
    return next
  })
  const nextGroups = groups.map((item) => (lastMap.has(item.name) ? { ...item, lastOrder: lastMap.get(item.name) } : item))
  return { nextConfigs, nextGroups, units: buildUnits({ configs: nextConfigs, groups: nextGroups }) }
}

const unitNames = (units) => units.map((u) => (u.kind === 'config' ? `config:${u.config.configId}` : `group:${u.name}`))

test('拖到相邻单元之间:整数中点,落点键在两键之间且满足间隔不变量', () => {
  // a(0)、b(2000)、c(4000):把 a 拖到 b 之后;去掉 a 后序列是 [b(2000), c(4000)],b 之后落在两者之间的中点 3000
  const configs = [config('a', 0), config('b', 2000), config('c', 4000)]
  const plan = dropPlanOf({
    configs,
    groups: [],
    dragId: cid('a'),
    target: { zone: 'series', after: cid('b') },
  })
  assert.equal(plan.ok, true)
  // 去掉 a 后原序列是 [b(2000), c(4000)];before:b 取的是 a 原位(no-change),after:b 取 2000 与 4000 的中点 3000
  assert.deepEqual(plan.orders, [{ configId: 'a', order: 3000 }])
  const { units } = applyPlan({ configs, groups: [], plan })
  assert.deepEqual(unitNames(units), ['config:b', 'config:a', 'config:c'])
  assert.equal(unitsAreSpaced(units), true)
})

test('拖到相邻单元之间取不到整数时:不写出破坏间隔的键,整份重编号', () => {
  // a(0) 与 b(1) 相邻,取不出整数;把 c(50000) 拖到 a 与 b 之间
  const configs = [config('a', 0), config('b', 1), config('c', 50000)]
  const plan = dropPlanOf({
    configs,
    groups: [],
    dragId: cid('c'),
    target: { zone: 'series', before: cid('b') },
  })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'range-too-tight')
})

test('跨组拖动单个配置:只改被拖配置的 group 和 order,其余成员 order 不动', () => {
  const groups = [group('G'), group('H')]
  const configs = [
    config('x', 0),
    config('a', 1000, 'G'),
    config('b', 2000, 'G'),
    config('c', 3000, 'H'),
    config('y', 10000),
  ]
  const beforeConfigs = JSON.stringify(configs)
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: cid('a'),
    target: { zone: 'group', group: 'H', position: 0 },
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.configs, [{ configId: 'a', group: 'H' }])
  const orders = new Map(plan.orders.map((item) => [item.configId, item.order]))
  assert.equal(orders.has('b'), false, '原组其余成员一个都不写')
  assert.equal(orders.has('x'), false, '分组外的单元一个都不写')
  assert.deepEqual([...orders.keys()], ['a'], '目标组原成员也不重写')
  assert.ok(orders.get('a') > 2000 && orders.get('a') < 3000, 'a 在原组剩余的 b 与目标组 c 之间')
  assert.equal(JSON.stringify(configs), beforeConfigs, '不改入参')
  const { nextConfigs, nextGroups, units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.equal(nextConfigs.find((c) => c.configId === 'b').order, 2000)
  assert.equal(nextConfigs.find((c) => c.configId === 'a').group, 'H')
  assert.deepEqual(nextGroups.find((g) => g.name === 'G'), groups[0])
  assert.deepEqual(plan.groups, [], '原组还有成员,不改 lastOrder')
  assert.deepEqual(unitNames(plan.after), ['config:x', 'group:G', 'group:H', 'config:y'])
})

test('原组最后一个成员被移走:lastOrder 取移走前的分组键,分组留在原位', () => {
  const groups = [group('G'), group('H')]
  const configs = [config('x', 1000), config('a', 2000, 'G'), config('c', 3000, 'H'), config('y', 9000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: cid('a'),
    target: { zone: 'series', boundary: 'end' },
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.configs, [{ configId: 'a', group: null }])
  assert.deepEqual(plan.orders, [{ configId: 'a', order: 9000 + ORDER_STEP }])
  assert.deepEqual(plan.groups, [{ name: 'G', lastOrder: 2000 }])
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(unitNames(units), ['config:x', 'group:G', 'group:H', 'config:y', 'config:a'])
})

test('组内重排:该组全体成员按显示顺序在分组键区间内等距重编号,区间外单元不动', () => {
  const groups = [group('G')]
  const configs = [config('x', 0), config('b', 8000, 'G'), config('a', 1000, 'G'), config('y', 9000, 'G'), config('z', 12000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: cid('y'),
    target: { zone: 'group', group: 'G', position: 1 },
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.configs, [])
  const orders = new Map(plan.orders.map((item) => [item.configId, item.order]))
  assert.equal(orders.has('x'), false, '分组外的 x 不写')
  for (const configId of ['a', 'y', 'b']) {
    assert.ok(orders.get(configId) > 0 && orders.get(configId) < 12000, `${configId} 新 order 在分组区间 (0,12000) 内`)
  }
  assert.ok(orders.get('a') < orders.get('y') && orders.get('y') < orders.get('b'))
  assert.deepEqual([orders.get('a'), orders.get('y'), orders.get('b')], [3000, 6000, 9000])
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.equal(units[0].key, 0)
  const g = units.find((u) => u.kind === 'group')
  // buildUnits 的 members 按配置数组顺序,这里按 order 升序验证落点次序
  assert.deepEqual([...g.members].sort((x, y) => x.order - y.order).map((m) => m.configId), ['a', 'y', 'b'])
  assert.equal(g.key, 3000, '组键取成员最小 order')
})

test('拖进组内位置空间太挤:向右扩大区间分配,不破坏间隔不变量', () => {
  // x(0) 与 G(键 4)之间只有 1..3;组内 3 个成员放不下等距,必须扩区间
  const groups = [group('G')]
  const configs = [config('x', 0), config('a', 4, 'G'), config('b', 5, 'G'), config('y', 1000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: cid('y'),
    target: { zone: 'group', group: 'G', position: 0 },
  })
  assert.equal(plan.ok, true)
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  const g = units.find((u) => u.kind === 'group')
  assert.deepEqual([...g.members].sort((x, y) => x.order - y.order).map((m) => m.configId), ['y', 'a', 'b'])
})

test('整组拖动:组内成员同加减一个位移,相对间隔保持,整组平移到落点区间', () => {
  const groups = [group('G')]
  const configs = [config('a', 1000, 'G'), config('b', 2500, 'G'), config('c', 4000, 'G'), config('z', 10000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: gid('G'),
    target: { zone: 'series', boundary: 'end' },
  })
  assert.equal(plan.ok, true)
  const orders = new Map(plan.orders.map((item) => [item.configId, item.order]))
  assert.equal(orders.size, 3)
  assert.equal(orders.get('b') - orders.get('a'), 1500, '组内间隔保持')
  assert.equal(orders.get('c') - orders.get('b'), 1500, '组内间隔保持')
  assert.equal(orders.get('a'), 10000 + ORDER_STEP, '整组平移到 z 之后')
  assert.deepEqual(plan.configs, [], '整组拖动不改 group')
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(unitNames(units), ['config:z', 'group:G'])
})

test('整组拖动到另一组前面:整组只挪一个单元位,组内顺序与间隔全保留', () => {
  const groups = [group('G', 5000)]
  const configs = [config('a', 0), config('b', 1000, 'G'), config('c', 1200, 'G'), config('z', 9000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: gid('G'),
    target: { zone: 'series', before: cid('a') },
  })
  assert.equal(plan.ok, true)
  const orders = new Map(plan.orders.map((item) => [item.configId, item.order]))
  assert.equal(orders.get('c') - orders.get('b'), 200, '间隔比例保持')
  assert.ok(orders.get('b') < 0, '整组挪到 a(0) 之前')
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(unitNames(units), ['group:G', 'config:a', 'config:z'])
})

test('整组拖到另一个分组内部没有意义:返回 forbidden', () => {
  const groups = [group('G'), group('H', 9000)]
  const configs = [config('a', 1000, 'G'), config('b', 5000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: gid('G'),
    target: { zone: 'group', group: 'H', position: 0 },
  })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'forbidden')
})

test('首尾落点:最前取首键减一个大步长,最后取末键加一个大步长', () => {
  const configs = [config('a', 5000), config('b', 6000)]
  const toStart = dropPlanOf({ configs, groups: [], dragId: cid('b'), target: { zone: 'series', boundary: 'start' } })
  assert.equal(toStart.ok, true)
  assert.deepEqual(toStart.orders, [{ configId: 'b', order: 5000 - ORDER_STEP }])
  assert.equal(unitsAreSpaced(toStart.after), true)
  const toEnd = dropPlanOf({ configs, groups: [], dragId: cid('a'), target: { zone: 'series', boundary: 'end' } })
  assert.equal(toEnd.ok, true)
  assert.deepEqual(toEnd.orders, [{ configId: 'a', order: 6000 + ORDER_STEP }])
  assert.equal(unitsAreSpaced(toEnd.after), true)
})

test('首端落点在整数零点附近可落到负键，仍保持间隔与次序', () => {
  const configs = [config('a', 0), config('b', 2000), config('c', 3000)]
  const plan = dropPlanOf({ configs, groups: [], dragId: cid('c'), target: { zone: 'series', boundary: 'start' } })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.orders, [{ configId: 'c', order: -ORDER_STEP }])
  assert.equal(unitsAreSpaced(plan.after), true)
  assert.deepEqual(plan.after.map(unit => unit.config.configId), ['c', 'a', 'b'])
})

test('零成员分组:以 lastOrder 为中点拖入,分组位置与组内空隙保持', () => {
  const groups = [group('Empty', 5000)]
  const configs = [config('x', 0), config('y', 10000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: cid('y'),
    target: { zone: 'group', group: 'Empty', position: 0 },
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.configs, [{ configId: 'y', group: 'Empty' }])
  const order = plan.orders.find((item) => item.configId === 'y').order
  assert.ok(order > 0 && order < 10000, '落在零成员分组键区间内')
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(unitNames(units), ['config:x', 'group:Empty'])
})

test('零成员分组整组拖动:只改写 lastOrder', () => {
  const groups = [group('Empty', 5000)]
  const configs = [config('a', 20000)]
  const plan = dropPlanOf({
    configs,
    groups,
    dragId: gid('Empty'),
    target: { zone: 'series', boundary: 'end' },
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.orders, [])
  assert.deepEqual(plan.groups, [{ name: 'Empty', lastOrder: 20000 + ORDER_STEP }])
  const { units } = applyPlan({ configs, groups, plan })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(unitNames(units), ['config:a', 'group:Empty'])
})

test('禁止落点:其他工作区区域与末单元下方空白处返回 forbidden', () => {
  const configs = [config('a', 0), config('b', 1000)]
  assert.equal(isForbiddenZone({ zone: 'other-workspace' }), true)
  assert.equal(isForbiddenZone({ belowLastUnit: true, zone: 'series' }), true)
  assert.equal(isForbiddenZone({ zone: 'series' }), false)
  const forbidden = dropPlanOf({ configs, groups: [], dragId: cid('a'), target: { zone: 'forbidden' } })
  assert.deepEqual(forbidden, { ok: false, reason: 'forbidden' })
  const blankBelow = dropPlanOf({ configs, groups: [], dragId: cid('a'), target: { zone: 'blank-below-last' } })
  assert.deepEqual(blankBelow, { ok: false, reason: 'forbidden' })
  const otherWs = dropPlanOf({ configs, groups: [], dragId: cid('a'), target: { zone: 'other-workspace' } })
  assert.deepEqual(otherWs, { ok: false, reason: 'forbidden' })
})

test('可拖动行:无记录配置/有记录配置(含运行中)/隐藏配置可拖;临时、孤儿、其他工作区不可拖', () => {
  assert.equal(draggableOf({ kind: 'config' }).draggable, true)
  assert.equal(draggableOf({ kind: 'config', hidden: true }).draggable, true)
  assert.equal(draggableOf({ kind: 'record', record: { runId: 'r1', state: 'running' } }).draggable, true)
  assert.equal(draggableOf({ kind: 'record', record: { runId: 'r1', state: 'running' }, hidden: true }).draggable, true)
  assert.deepEqual(draggableOf({ kind: 'record', record: { runId: 'r1' }, temp: true }), { draggable: false, reason: 'temp' })
  assert.deepEqual(draggableOf({ kind: 'config', temp: true }), { draggable: false, reason: 'temp' })
  assert.deepEqual(draggableOf({ kind: 'orphan', orphan: true }), { draggable: false, reason: 'orphan' })
  assert.deepEqual(draggableOf({ kind: 'other', other: true }), { draggable: false, reason: 'other' })
  assert.deepEqual(draggableOf({ kind: 'record', record: null }), { draggable: false, reason: 'no-record' })
})

test('落在自己原位:返回 no-change', () => {
  const configs = [config('a', 1000, 'G'), config('b', 2000, 'G'), config('c', 3000)]
  const groups = [group('G')]
  const movedOut = dropPlanOf({ configs, groups, dragId: cid('b'), target: { zone: 'series', before: cid('c') } })
  assert.equal(movedOut.ok, true, '拖至原组和下一单元之间是移出分组')
  assert.deepEqual(movedOut.configs, [{ configId: 'b', group: null }])
  assert.deepEqual(movedOut.orders, [{ configId: 'b', order: 2000 }])
  const sameGroup = dropPlanOf({ configs, groups, dragId: cid('b'), target: { zone: 'group', group: 'G', position: 1 } })
  assert.equal(sameGroup.ok, false)
  assert.equal(sameGroup.reason, 'no-change')
  const groupSame = dropPlanOf({ configs, groups, dragId: gid('G'), target: { zone: 'series', before: cid('c') } })
  assert.equal(groupSame.ok, false)
  assert.equal(groupSame.reason, 'no-change')
})

test('拖动阈值:累计位移超过阈值才进入拖动,进入后不退回', () => {
  assert.ok(DRAG_THRESHOLD_PX > 0)
  const d1 = dragTravelOf({ last: { x: 0, y: 0 }, current: { x: 1, y: 0 } })
  assert.equal(dragEnteredOf({ distance: d1 }), false)
  const d2 = dragTravelOf({ last: { x: 1, y: 0 }, current: { x: 50, y: 0 }, distance: d1 })
  assert.equal(dragEnteredOf({ distance: d2 }), true)
  assert.equal(dragEnteredOf({ distance: d2, dragging: true }), true)
  const d3 = dragTravelOf({ last: { x: 50, y: 0 }, current: { x: 50, y: 0 }, distance: d2 })
  assert.equal(d3, d2, '停顿不改变累计位移')
})
