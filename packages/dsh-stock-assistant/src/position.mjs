// 持仓聚合: 把每只票的(数量, 成本, 现价)收成一个账户视图。
// 纯函数, 不读状态也不发请求 —— 工具面与页面用同一份输入形状, 聚合规则只在这里定义一次。
// 币种是账户边界: 不同币种之间不做换算(汇率是另一个数据面), 分组内混市场时各自成账。
const CENTS = 100
// 金额按分位收口: 港股成本常有三位小数, 乘数量后累积成 1e-13 量级, 直接相加会让总计与明细对不上
const toCents = value => Math.round(value * CENTS) / CENTS
// 报价是定点小数字符串(避免二进制浮点把 0.1 存成 0.10000000000000001), 聚合前必须过一次数值化
const numeric = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
// 成本基准: 多笔成本取最低价, 与页面 costBaseOf 同一条规则 —— 两处口径不同时
// AI 报的持仓盈亏会和面板上的数字对不上, 而用户只会相信其中一个
const costBaseOf = marks => {
  const prices = (marks || []).filter(mark => mark.kind === 'cost').map(mark => mark.price).filter(price => Number.isFinite(price))
  return prices.length ? Math.min(...prices) : null
}

export function summarizePositions(rows) {
  const groups = new Map()
  for (const row of rows ?? []) {
    const currency = row?.currency
    if (typeof currency !== 'string' || !currency) continue
    // 没录数量的自选不构成持仓, 但它不等于"不存在": 单独计数, 让界面能说清"有几只没算进来"
    const hasQuantity = Number.isFinite(row.quantity) && row.quantity > 0
    const group = groups.get(currency) ?? { cost: 0, marketValue: 0, counted: 0, missingPrice: 0, noQuantity: 0, missingIds: [] }
    groups.set(currency, group)
    if (!hasQuantity) { group.noQuantity += 1; continue }
    const base = numeric(row.cost) ?? costBaseOf(row.marks)
    const last = numeric(row.last)
    if (base === null || last === null) { group.missingPrice += 1; group.missingIds.push(row.id ?? null); continue }
    group.cost += base * row.quantity
    group.marketValue += last * row.quantity
    group.counted += 1
  }
  const byCurrency = {}
  for (const [currency, group] of groups) {
    const cost = toCents(group.cost), marketValue = toCents(group.marketValue)
    const profit = toCents(marketValue - cost)
    byCurrency[currency] = {
      cost, marketValue, profit,
      // 零成本时涨跌百分比无定义(不是无穷大), 用 null 让格式化层显示占位
      profitPct: cost === 0 ? null : profit / cost,
      counted: group.counted,
      // 缺价与缺数量是两件事: 前者是数据面还没到位(要告警), 后者是用户没录(不算缺陷)
      missingPrice: group.missingPrice,
      noQuantity: group.noQuantity,
      missingIds: group.missingIds,
    }
  }
  return { byCurrency }
}
