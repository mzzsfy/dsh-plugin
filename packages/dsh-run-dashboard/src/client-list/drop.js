// 拖动排序的纯函数层(需求 §2「拖动的落点取值」L40-L49、可拖动行清单 L412、拖动阈值 L397)。
// 只算「这次松手会写出什么」,不碰 DOM、不发请求、不改入参;
// 分组归属、配置排序和零成员分组键随 /configs/order 在同一次事务里提交。
//
// 既有的 src/lib/order.mjs 缺两件事,在本文件补齐:
//   1. spreadInsideGroup 在空间太挤时直接失败 —— 这里按需求 L46 把区间向右扩后重分配;
//   2. 组内位置为「自己原位」时 spreadInsideGroup 不判 no-change —— 由本层判定。

import {
  ORDER_STEP,
  SAFE_MAX,
  SAFE_MIN,
  buildUnits,
  keyAtSeriesEnd,
  midpointKey,
  renumberAll,
  shiftGroup,
  spreadInsideGroup,
  unitsAreSpaced,
} from '../lib/order.mjs'

// 拖动阈值(L397:离开按下点超过一个位移量即进入拖动,数值这里固定为 4px)。
// 只认位移,不认按住时长;跨过之后 dragging 置 true,不再因位移回落到阈值以内而退回点击。
export const DRAG_THRESHOLD_PX = 4

// 指针累计位移(只认位移,不认按住时长);跨过阈值后 dragging 置 true,不再退回。
export function dragTravelOf({ last, current, distance = 0 }) {
  return distance + Math.hypot((current?.x ?? 0) - (last?.x ?? 0), (current?.y ?? 0) - (last?.y ?? 0))
}

// 是否进入拖动:累计位移超过阈值才进入;已进入则保持。
export function dragEnteredOf({ distance = 0, dragging = false, threshold = DRAG_THRESHOLD_PX }) {
  if (dragging === true) return true
  return distance > threshold
}

// 可拖动行判定(需求 L412 封闭清单):
//   可拖:无记录的配置行、有记录的配置行(含运行中)、隐藏配置的行;
//   不可拖:临时显示的行、孤儿行、其他工作区的行。
export function draggableOf({ kind, record = null, temp = false, orphan = false, other = false } = {}) {
  if (temp === true) return { draggable: false, reason: 'temp' }
  if (orphan === true || kind === 'orphan') return { draggable: false, reason: 'orphan' }
  if (other === true || kind === 'other') return { draggable: false, reason: 'other' }
  if (kind === 'config') return { draggable: true, reason: null }
  if (kind === 'record') {
    if (record === null || record === undefined) return { draggable: false, reason: 'no-record' }
    return { draggable: true, reason: null }
  }
  return { draggable: false, reason: 'unknown-kind' }
}

// 禁止落点(需求 L45):其他工作区的区域、已加载工作区最后一个序列单元下方的空白处。
export function isForbiddenZone({ zone = null, inOtherWorkspace = false, belowLastUnit = false } = {}) {
  if (zone === 'other-workspace' || inOtherWorkspace === true) return true
  if (zone === 'blank-below-last' || belowLastUnit === true) return true
  return false
}

const isSafeInt = (value) => Number.isInteger(value) && value >= SAFE_MIN && value <= SAFE_MAX
const finite = (value, fallback) => (Number.isSafeInteger(value) ? value : fallback)

// 配置在序列里的排序拿 order 处理;这里把「同组」判定做一致。
const groupNameOfConfig = (config) => (typeof config.group === 'string' ? config.group : null)

export function dropPlanOf({ configs = [], groups = [], dragId, target } = {}) {
  if (target?.zone === 'forbidden' || isForbiddenZone(target ?? {}) === true) {
    return { ok: false, reason: 'forbidden' }
  }
  if (dragId === null || dragId === undefined || (dragId.kind !== 'config' && dragId.kind !== 'group')) {
    return { ok: false, reason: 'bad-drag' }
  }
  const beforeUnits = buildUnits({ configs, groups })
  const ctx = { configs, groups, beforeUnits }

  if (dragId.kind === 'group') return planWholeGroup({ ...ctx, dragId, target })
  return planSingleConfig({ ...ctx, dragId, target })
}

function planSingleConfig({ configs, groups, beforeUnits, dragId, target }) {
  const dragged = configs.find((item) => item.configId === dragId.configId)
  if (dragged === undefined) return { ok: false, reason: 'not-found' }
  const fromGroup = groups.some(group => group.name === dragged.group) ? groupNameOfConfig(dragged) : null
  // 先拿出被拖的成员而非整个源组；最后一个成员离开时，源组留在旧键上。
  const remaining = configs.filter(item => item !== dragged)
  const emptied = lastOrderPatches({ beforeUnits, nextConfigs: remaining, groups })
  const remainingUnits = buildUnits({ configs: remaining, groups: patchGroupRecords(groups, emptied) })

  if (target?.zone === 'group') {
    const group = groups.find((item) => item.name === target.group)
    if (group === undefined) return { ok: false, reason: 'group-not-found' }
    const units = fromGroup === group.name ? beforeUnits : remainingUnits
    const unit = units.find(item => item.kind === 'group' && item.name === group.name)
    const members = orderedMembers(unit)
    const position = finite(target.position, members.length)

    // 自己原位:同一组且位置就是去掉自己之后的下标。
    if (fromGroup === group.name) {
      const original = members.findIndex((item) => item.configId === dragged.configId)
      if (original >= 0 && position === original) return { ok: false, reason: 'no-change' }
    }

    const single = fromGroup === group.name ? null : insertionOrder(units, unit, members, position)
    const placed = single === null ? placeInsideGroup({ units, groupName: group.name, dragged, position })
      : { orderIds: [dragged.configId], orders: [single] }
    if (placed === null) return { ok: false, reason: 'range-too-tight' }
    const orders = placed.orderIds.map((configId, index) => ({ configId, order: placed.orders[index] }))
    const moved = fromGroup === group.name ? [] : [{ configId: dragged.configId, group: group.name }]

    let nextConfigs = applyOrders(configs, orders)
    nextConfigs = applyGroups(nextConfigs, moved)
    const groupPatches = lastOrderPatches({ beforeUnits, nextConfigs, groups, except: group.name })
    return finishPlan({
      orders,
      configs: moved,
      groups: groupPatches,
      beforeUnits,
      nextConfigs,
      groupRecords: groups,
    })
  }

  if (target?.zone === 'series') {
    const position = fromGroup === null ? seriesPositionOf({ units: beforeUnits, dragId, target })
      : anchorIndexOf({ remaining: remainingUnits, anchor: target })
    if (position === null) return { ok: false, reason: 'bad-target' }
    if (position === 'no-change') return { ok: false, reason: 'no-change' }
    const key = keyAtPosition({ position, units: remainingUnits })
    if (key === null) return { ok: false, reason: 'range-too-tight' }
    const orders = [{ configId: dragged.configId, order: key }]
    const moved = fromGroup === null ? [] : [{ configId: dragged.configId, group: null }]
    let nextConfigs = applyOrders(configs, orders)
    nextConfigs = applyGroups(nextConfigs, moved)
    const groupPatches = lastOrderPatches({ beforeUnits, nextConfigs, groups })
    return finishPlan({
      orders,
      configs: moved,
      groups: groupPatches,
      beforeUnits,
      nextConfigs,
      groupRecords: groups,
    })
  }

  return { ok: false, reason: 'bad-target' }
}

function planWholeGroup({ configs, groups, beforeUnits, dragId, target }) {
  const group = groups.find((item) => item.name === dragId.name)
  if (group === undefined) return { ok: false, reason: 'not-found' }
  const unit = beforeUnits.find((item) => item.kind === 'group' && item.name === group.name)
  if (unit === undefined) return { ok: false, reason: 'not-found' }
  // 整组拖进另一个分组内部没有意义(需求 L45);整组只能在分组之间移动。
  if (target?.zone === 'group') return { ok: false, reason: 'forbidden' }
  if (target?.zone !== 'series') return { ok: false, reason: 'bad-target' }
  const position = seriesPositionOf({ units: beforeUnits, dragId, target })
  if (position === null) return { ok: false, reason: 'bad-target' }
  if (position === 'no-change') return { ok: false, reason: 'no-change' }
  // 落点位置是「去掉整组之后」的下标:算键的序列同样要去掉整组(需求 L42)
  const unitsForKey = beforeUnits.filter((item) => unitKey(item) !== dropKeyOfId(dragId))
  const newKey = keyAtPosition({ units: unitsForKey, position })
  if (newKey === null) return { ok: false, reason: 'range-too-tight' }

  // 整组平移:全部成员同加减一个位移,组内间隔保持;零成员分组只改 lastOrder。
  const shifted = shiftGroup({ unit, newKey })
  const orders = unit.members.length > 0 ? shifted : []
  const groupsPatch = unit.members.length === 0 ? [{ name: group.name, lastOrder: newKey }] : []
  const nextConfigs = applyOrders(configs, orders)
  return finishPlan({
    orders,
    configs: [],
    groups: groupsPatch,
    beforeUnits,
    nextConfigs,
    groupRecords: groups,
  })
}

const orderedMembers = unit => [...unit.members].sort((a, b) => a.order - b.order || a.configId.localeCompare(b.configId, 'zh-Hans-CN'))

// 跨组优先只给新成员取键。首位不能越过前一单元；末位之后没有成员时保留一步间隔。
function insertionOrder(units, unit, members, position) {
  const index = units.indexOf(unit)
  const previous = units[index - 1]?.key
  const next = units[index + 1]?.key
  if (!members.length) return unit.key ?? (next == null ? 0 : next - ORDER_STEP)
  const at = Math.max(0, Math.min(position, members.length))
  const lo = members[at - 1]?.order ?? previous
  const hi = members[at]?.order ?? (next > lo ? next : null)
  const key = lo == null ? hi - ORDER_STEP : hi == null ? lo + ORDER_STEP : midpointKey(lo, hi)
  if (!isSafeInt(key) || (lo != null && key - lo < 2) || (hi != null && hi - key < 2)) return null
  return key
}

// 规则 1 / 规则 4:组内重排或插入区间太挤时，按显示次序等距分配。
function placeInsideGroup({ units, groupName, dragged, position }) {
  const unit = units.find((item) => item.kind === 'group' && item.name === groupName)
  if (unit === undefined) return null
  const memberIds = orderedMembers(unit).map((item) => item.configId)
  const withoutDragged = memberIds.filter((id) => id !== dragged.configId)
  const at = Math.max(0, Math.min(withoutDragged.length, finite(position, withoutDragged.length)))
  const orderIds = [...withoutDragged.slice(0, at), dragged.configId, ...withoutDragged.slice(at)]
  const count = orderIds.length
  const index = units.indexOf(unit)
  const prev = index > 0 ? units[index - 1].key : null
  const next = index + 1 < units.length ? units[index + 1].key : null
  // 零成员分组以 lastOrder 为中心;从未有过成员的分组没有中心,以落点位置的相邻单元为边界。
  const center = unit.members.length === 0
    ? (isSafeInt(unit.group.lastOrder) ? unit.group.lastOrder : (prev !== null && next !== null ? midpointKey(prev, next) ?? (prev + ORDER_STEP) : prev ?? next ?? 0))
    : unit.key
  const lo = prev !== null ? prev : center - ORDER_STEP * (count + 1)
  const hi = next !== null ? next : center + ORDER_STEP * (count + 1)

  const spread = spreadInsideGroup({ units, groupName, memberCount: count })
  if (spread.ok === true && spacedAfter({ lo, orders: spread.orders, hi }) === true) {
    return { orderIds, orders: spread.orders }
  }
  // 区间太紧:向右扩到能放下为止(需求 L46 向两侧各扩大一个相邻单元再试),再按原次序分配。
  const orders = widenRange({ lo, hi, count })
  if (orders === null) return null
  return { orderIds, orders }
}

// 区间内等距分配,至少留 1 个未用整数在每两个成员之间;放不下就向右扩。
function widenRange({ lo, hi, count }) {
  let nextHi = hi
  for (let round = 0; round < 8; round += 1) {
    const step = Math.floor((nextHi - lo) / (count + 1))
    if (step >= 2) {
      const orders = []
      for (let i = 1; i <= count; i += 1) orders.push(lo + step * i)
      return spacedAfter({ lo, orders, hi: nextHi }) === true ? orders : null
    }
    if (nextHi >= SAFE_MAX) break
    nextHi = Math.min(SAFE_MAX, nextHi + ORDER_STEP * (count + 1))
    if (nextHi === hi) break
  }
  return null
}

const spacedAfter = ({ lo, orders, hi }) => {
  let prev = lo
  for (const key of orders) {
    if (key - prev <= 1) return false
    prev = key
  }
  return hi - prev > 1 || hi === null
}

// 落点在序列里的位置:返回「落点之前有几个单元」(0 表示序列最前),或 'no-change'。
// 被拖的单元自身先从序列里拿走再定位。
export function seriesPositionOf({ units, dragId, target }) {
  const groupUnit = dragId.kind === 'config'
    ? units.find((unit) => unit.kind === 'group' && unit.members.some((m) => m.configId === dragId.configId))
    : undefined
  const selfRaw = units.findIndex((unit) => unitKey(unit) === dropKeyOfId(dragId))
  if (selfRaw >= 0) {
    const remaining = units.filter((_, index) => index !== selfRaw)
    const at = anchorIndexOf({ remaining, anchor: target })
    if (at === null) return null
    // 边界落点:剩余序列的末尾/开头就是边界,直接用剩余长度/0。
    if (target.boundary === 'end') return 'end'
    if (target.boundary === 'start') return 'start'
    return at === selfRaw ? 'no-change' : at
  }
  if (groupUnit !== undefined) {
    const groupRaw = units.indexOf(groupUnit)
    const at = anchorIndexOf({ remaining: units, anchor: target })
    if (at === null) return null
    const afterRemove = at > groupRaw ? at - 1 : at
    return afterRemove === groupRaw ? 'no-change' : afterRemove
  }
  return null
}

function anchorIndexOf({ remaining, anchor }) {
  if (anchor === undefined || anchor === null) return null
  if (anchor.boundary === 'start') return 0
  if (anchor.boundary === 'end') return remaining.length
  const hasAfter = anchor.after !== undefined && anchor.after !== null
  const hasBefore = anchor.before !== undefined && anchor.before !== null
  if (hasAfter === false && hasBefore === false) return null
  const key = dropKeyOfId(hasAfter ? anchor.after : anchor.before)
  if (key === null) return null
  const found = remaining.findIndex((unit) => unitKey(unit) === key)
  if (found < 0) return null
  return hasAfter ? found + 1 : found
}

// 单元 id:接受 {kind:'config',configId} / {kind:'group',name};序列单元自己也有 config/named 两种形态。
const dropKeyOfId = (id) => {
  if (id === null || id === undefined) return null
  const kind = id.kind ?? (typeof id.configId === 'string' ? 'config' : typeof id.name === 'string' ? 'group' : null)
  if (kind === 'config' && typeof id.configId === 'string') return `config:${id.configId}`
  if (kind === 'group' && typeof id.name === 'string') return `group:${id.name}`
  return null
}
const unitKey = (unit) => {
  if (unit === null || unit === undefined) return null
  if (unit.kind === 'config') return `config:${unit.config?.configId}`
  if (unit.kind === 'group') return `group:${unit.name}`
  return null
}

// 落点处的新键:序列端部加减一个大步长(空序列 0);两相邻单元之间取整数中点(规则 2)。
function keyAtPosition(args) {
  const units = args.units
  const position = args.position
  if (position === 'start' || position <= 0) return keyAtSeriesEnd({ units, atStart: true })
  if (position === 'end' || position >= units.length) return keyAtSeriesEnd({ units, atStart: false })
  const mid = midpointKey(units[position - 1].key, units[position].key)
  if (mid !== null) return mid
  // 相邻键差 ≤ 1:取不出整数,返回 null 交给调用方按重编号处理。
  return null
}

// 成员集合发生变化的组:只有成员被移出且集合变成零成员时,lastOrder 取移走前的分组键(需求 L38)。
function lastOrderPatches({ beforeUnits, nextConfigs, groups, except = null }) {
  const patches = []
  for (const group of groups) {
    if (group.name === except) continue
    const before = beforeUnits.find((item) => item.kind === 'group' && item.name === group.name)
    if (before === undefined || before.members.length === 0) continue
    const remaining = nextConfigs.filter((item) => item.group === group.name)
    if (remaining.length === 0) patches.push({ name: group.name, lastOrder: before.key })
  }
  return patches
}

function applyOrders(configs, orders) {
  const byId = new Map(orders.map((item) => [item.configId, item.order]))
  return configs.map((item) => (byId.has(item.configId) ? { ...item, order: byId.get(item.configId) } : item))
}

function applyGroups(configs, moved) {
  const byId = new Map(moved.map((item) => [item.configId, item.group]))
  return configs.map((item) => {
    if (byId.has(item.configId) === false) return item
    const group = byId.get(item.configId)
    if (group === null) {
      const next = { ...item }
      delete next.group
      return next
    }
    return { ...item, group }
  })
}

const patchGroupRecords = (groups, patches) => {
  const byName = new Map(patches.map((item) => [item.name, item.lastOrder]))
  return groups.map((item) => (byName.has(item.name) ? { ...item, lastOrder: byName.get(item.name) } : item))
}

// 收尾:用落盘后的配置与分组重建序列校验不变量;不满足时整份重编号(需求 L37/L46)。
function finishPlan({ orders, configs, groups, beforeUnits, nextConfigs, groupRecords }) {
  // 先把落点的配置与分组补丁合并成写盘后的状态,再按不变量校验。
  let finalOrders = orders
  let finalGroups = groups
  let afterConfigs = nextConfigs
  let afterGroups = patchGroupRecords(groupRecords, groups)
  let after = buildUnits({ configs: afterConfigs, groups: afterGroups })
  let renumbered = false
  if (unitsAreSpaced(after.filter(unit => unit.key !== null)) === false) {
    const all = renumberAll(after)
    const allOrders = [...all.configOrder.entries()].map(([configId, order]) => ({ configId, order }))
    const allGroups = afterGroups
      .filter((item) => all.groupOrder.has(item.name))
      .map((item) => ({ name: item.name, lastOrder: all.groupOrder.get(item.name) }))
    finalOrders = allOrders
    finalGroups = allGroups
    afterConfigs = applyOrders(afterConfigs, allOrders)
    afterGroups = patchGroupRecords(afterGroups, allGroups)
    after = buildUnits({ configs: afterConfigs, groups: afterGroups })
    renumbered = true
  }

  return {
    ok: true,
    orders: finalOrders,
    configs,
    groups: finalGroups,
    before: beforeUnits,
    after,
    renumbered,
  }
}
