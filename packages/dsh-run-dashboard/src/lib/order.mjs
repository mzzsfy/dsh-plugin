// 列表序列的排序键。第 2 节「排序规则」与「拖动的落点取值」的唯一出处。
// 序列里的单元有两种:未分组的配置(order)、分组(有成员时取成员最小 order,零成员时取 lastOrder)。
// 全部用整数间隙表示次序,不用小数。

import { normalizeName, textsEqual } from '../editor-util.js'

export const ORDER_STEP = 1000
export const SAFE_MIN = Number.MIN_SAFE_INTEGER
export const SAFE_MAX = Number.MAX_SAFE_INTEGER
const isSafeInt = (value) => Number.isInteger(value) && value >= SAFE_MIN && value <= SAFE_MAX

// 一个分组有没有成员只算现存配置;孤儿行不算成员。
export function buildUnits({ configs, groups }) {
  const byGroup = new Map(groups.map(group => [normalizeName(group.name), []]))
  const ungrouped = []
  for (const config of configs) {
    const members = byGroup.get(normalizeName(config.group))
    if (members) members.push(config)
    else ungrouped.push(config)
  }

  const units = []
  for (const config of ungrouped) {
    units.push({ kind: 'config', key: config.order, config, group: null })
  }
  for (const group of groups) {
    const name = group.name
    const members = byGroup.get(normalizeName(name))
    const key = members.length > 0 ? Math.min(...members.map((m) => m.order)) : group.lastOrder
    units.push({ kind: 'group', key, name, members, group })
  }
  return sortUnits(units)
}

// 按键升序;键相同:配置之间按 configId 字典序,分组之间按组名字典序,配置在分组前。
// lastOrder 为空的零成员分组排在序列最前,它们之间按创建先后、再按组名字典序。
export function sortUnits(units) {
  return [...units].sort((a, b) => {
    const aEmpty = a.kind === 'group' && a.members.length === 0 && a.group.lastOrder === null
    const bEmpty = b.kind === 'group' && b.members.length === 0 && b.group.lastOrder === null
    if (aEmpty !== bEmpty) return aEmpty ? -1 : 1
    if (aEmpty && bEmpty) {
      const ca = a.group.createdSeq ?? 0
      const cb = b.group.createdSeq ?? 0
      if (ca !== cb) return ca - cb
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    }
    if (a.key !== b.key) return a.key < b.key ? -1 : 1
    if (a.kind !== b.kind) return a.kind === 'config' ? -1 : 1
    if (a.kind === 'config') return a.config.configId < b.config.configId ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
}

// 不变量:同一序列里不存在两个同键单元,且每两个相邻单元的键之间至少有一个未使用的整数。
// 不满足时调用 renumberAll。
export function unitsAreSpaced(units) {
  let prev = null
  for (const unit of units) {
    if (prev !== null) {
      if (!isSafeInt(unit.key)) return false
      if (unit.key - prev <= 1) return false
    } else if (!isSafeInt(unit.key)) return false
    prev = unit.key
  }
  return true
}

// 整体重编号:以 0 为起点、大步长等距。配置改 order,零成员分组改 lastOrder(有成员的分组不用 lastOrder)。
export function renumberAll(units) {
  const configOrder = new Map()
  const groupOrder = new Map()
  let index = 0
  for (const unit of units) {
    if (unit.kind === 'config') configOrder.set(unit.config.configId, index++ * ORDER_STEP)
    else if (unit.members.length === 0) groupOrder.set(unit.name, index++ * ORDER_STEP)
    else {
      // 非空组的位置由成员决定；按落点后的顺序给每个成员分配键。
      const members = [...unit.members].sort((a, b) => a.order - b.order || a.configId.localeCompare(b.configId, 'zh-Hans-CN'))
      for (const member of members) configOrder.set(member.configId, index++ * ORDER_STEP)
    }
  }
  return { configOrder, groupOrder }
}

// 在 [lo, hi] 开区间里给 count 个成员等距分配整数。区间放不下时返回 null,
// 调用方按「向两侧各扩大一个相邻单元再试,最多到整个序列」处理。
export function spreadInRange(lo, hi, count) {
  const span = hi - lo
  if (count <= 0) return []
  if (!isSafeInt(lo) || !isSafeInt(hi) || span <= count) return null
  if (span < count * 2) return null
  const step = Math.floor(span / (count + 1))
  if (step < 1) return null
  const out = []
  for (let i = 1; i <= count; i += 1) out.push(lo + step * i)
  return out
}

// 规则 2 的整数中点:与前一个单元同键(两个键相邻)时返回 null,调用方按重编号处理。
export function midpointKey(a, b) {
  if (!isSafeInt(a) || !isSafeInt(b)) return null
  if (b - a <= 1) return null
  return Math.floor((a + b) / 2)
}

// 新建或复制配置的默认 order:取当前最后一个单元的键加大步长。
// 同时避开所有零成员分组的 lastOrder,不与之相同或相邻。
export function defaultOrderFor({ configs, groups }) {
  const units = buildUnits({ configs, groups })
  let key = units.length === 0 ? 0 : units[units.length - 1].key + ORDER_STEP
  const zeroMemberKeys = units
    .filter((u) => u.kind === 'group' && u.members.length === 0 && u.group.lastOrder !== null)
    .map((u) => u.group.lastOrder)
  let guard = 0
  while (zeroMemberKeys.some((k) => Math.abs(k - key) <= 1) && guard < 1000) {
    key += ORDER_STEP
    guard += 1
  }
  if (!isSafeInt(key)) return null
  return key
}

// 拖进分组内部(规则 1):在分组当前占据的键区间内等距重编号。
// 返回 { ok, orders } —— orders 是新成员次序对应的整数数组。
export function spreadInsideGroup({ units, groupName, memberCount }) {
  const index = units.findIndex((u) => u.kind === 'group' && textsEqual(u.name, groupName))
  if (index < 0) return { ok: false, reason: 'group-not-found' }
  const unit = units[index]
  const prev = index > 0 ? units[index - 1].key : null
  const next = index + 1 < units.length ? units[index + 1].key : null
  // 零成员分组以它自己的 lastOrder 为中心
  const center = unit.members.length === 0 ? (unit.group.lastOrder ?? 0) : unit.key
  const lo = prev !== null ? prev : center - ORDER_STEP * (memberCount + 1)
  const hi = next !== null ? next : center + ORDER_STEP * (memberCount + 1)
  const orders = spreadInRange(lo, hi, memberCount)
  if (orders === null) return { ok: false, reason: 'range-too-tight' }
  return { ok: true, orders, index }
}

// 整组平移(规则 2 的分组形态):保持组内间隔,把组的键挪到 newKey。
// 返回每个成员的新 order。
export function shiftGroup({ unit, newKey }) {
  const oldKey = unit.key
  const delta = newKey - oldKey
  return unit.members.map((member) => ({ configId: member.configId, order: member.order + delta }))
}

// 规则 3:序列最前 / 最后。空序列取 0。
export function keyAtSeriesEnd({ units, atStart }) {
  if (units.length === 0) return 0
  const edge = atStart ? units[0].key : units[units.length - 1].key
  const next = atStart ? edge - ORDER_STEP : edge + ORDER_STEP
  return isSafeInt(next) ? next : null
}

// 面板回显和锁内写盘共用同一批变更。移光时用旧键，仍有成员时用新的最小键。
export function applyOrderBatch({ configs, groups }, { orders, groupOrders = [] }) {
  const wanted = new Map(orders.map(item => [item.configId, item]))
  const moved = new Set()
  const nextConfigs = configs.map(item => {
    const patch = wanted.get(item.configId)
    if (!patch) return item
    const next = { ...item, order: patch.order }
    if (patch.group !== undefined && !textsEqual(patch.group, item.group)) {
      moved.add(normalizeName(item.group))
      moved.add(normalizeName(patch.group))
      if (patch.group === null) delete next.group
      else next.group = patch.group
    }
    return next
  })
  const positions = new Map(groupOrders.map(item => [normalizeName(item.name), item.lastOrder]))
  const nextGroups = groups.map(group => {
    const name = normalizeName(group.name)
    if (positions.has(name)) return { ...group, lastOrder: positions.get(name) }
    if (!moved.has(name)) return group
    const belongs = item => normalizeName(item.group) === name
    const current = nextConfigs.filter(belongs)
    const members = current.length ? current : configs.filter(belongs)
    return { ...group, lastOrder: Math.min(...members.map(item => item.order)) }
  })
  return { configs: nextConfigs, groups: nextGroups }
}
