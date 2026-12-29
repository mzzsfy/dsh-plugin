// 列表序列:未分组配置与分组按键混排(需求第 2 节排序规则)。
//
// 序列里的单元有两种:未分组的配置、分组。每个单元一个整数键:
//   未分组配置的键  = 它自己的 order
//   有成员的分组的键 = 全部现存成员的最小 order(含隐藏成员)
//   零成员分组的键  = 它自己的 lastOrder
// 序列按键升序;键相同时配置之间、分组之间各按字典序,配置排在分组之前。
// 从未有过成员的分组(lastOrder 为空)排在最前,它们之间按创建先后、再按组名。
//
// 分组按键在这里算,孤儿行不参与——它既不是成员,也不进序列。

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const integer = (value) => (Number.isInteger(value) ? value : null)

export const UNGROUPED = null

// 键的比较:整数优先,空值总是排在最后(兜底,正常情况下文件里不会出现)
function compareKey(a, b) {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a - b
}

function compareText(a, b) {
  return String(a).localeCompare(String(b), 'zh-Hans-CN')
}

/**
 * 归约成渲染用的序列。
 *   configs : 现存配置(每条带 configId、order、group 与 name)
 *   groups  : 分组元数据(name、lastOrder、createdSeq、hidden、collapsed…)
 * 返回 [{ kind:'config'|'group', key, ... }],顺序即渲染顺序。
 */
export function reduceSequence({ configs, groups }) {
  const members = new Map(groups.map(group => [text(group.name)?.toLowerCase(), []]))
  const units = []
  for (const config of configs) {
    // 允许只保存组名、不建立元数据；没有对应组的配置以平铺行保留。
    const name = text(config.group)
    const bucket = name && members.get(name.toLowerCase())
    if (bucket) {
      bucket.push(config)
      continue
    }
    units.push({
      kind: 'config',
      key: integer(config.order),
      configId: config.configId,
      config,
      group: null,
    })
  }
  for (const group of groups) {
    const name = text(group.name)
    if (name === null) continue
    const own = members.get(name.toLowerCase())
    const orders = own.map((config) => integer(config.order)).filter((order) => order !== null)
    const memberKey = orders.length === 0 ? null : Math.min(...orders)
    units.push({
      kind: 'group',
      // 有成员时取成员最小 order;没有成员才用 lastOrder;从未有过成员是 null
      key: memberKey ?? integer(group.lastOrder),
      group: name,
      title: text(group.title) ?? name,
      meta: group,
      // 组内顺序:按 order,键相同按 configId 字典序
      members: [...own].sort((a, b) => compareKey(integer(a.order), integer(b.order)) || compareText(a.configId, b.configId)),
    })
  }
  return units.sort((a, b) => {
    const aNever = a.kind === 'group' && a.key === null
    const bNever = b.kind === 'group' && b.key === null
    if (aNever !== bNever) return aNever ? -1 : 1
    if (aNever && bNever) {
      // 从未有过成员:按创建先后,再按组名
      const bySeq = compareKey(integer(a.meta.createdSeq), integer(b.meta.createdSeq))
      if (bySeq !== 0) return bySeq
      return compareText(a.group, b.group)
    }
    const byKey = compareKey(a.key, b.key)
    if (byKey !== 0) return byKey
    // 同键:配置在前,分组在后;同类之间按字典序
    if (a.kind !== b.kind) return a.kind === 'config' ? -1 : 1
    return a.kind === 'config' ? compareText(a.configId, b.configId) : compareText(a.group, b.group)
  })
}

/** 序列里显示的配置行(分组折叠时组内行不出现) */
export function visibleConfigRows(units) {
  const rows = []
  for (const unit of units) {
    if (unit.kind === 'config') rows.push(unit)
    else if (unit.meta?.collapsed !== true) rows.push(...unit.members.map((config) => ({ kind: 'config', configId: config.configId, config, group: unit.group })))
  }
  return rows
}
