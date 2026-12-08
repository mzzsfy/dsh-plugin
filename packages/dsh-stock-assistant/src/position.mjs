// 持仓聚合: 把每只票的(数量, 成本, 现价)收成一个账户视图。
// 纯函数, 不读状态也不发请求 —— 宿主快照与页面都用同一份输入形状, 聚合规则只在这里定义一次。
// 币种是账户边界: 不同币种之间不做换算(汇率是另一个数据面), 分组内混市场时各自成账。
const CENTS = 100
// 金额按分位收口: 港股成本常有三位小数, 乘数量后累积成 1e-13 量级, 直接相加会让总计与明细对不上
const toCents = value => Math.round(value * CENTS) / CENTS
// 一只票参与聚合的前提: 有数量、有成本、有现价且都有限。缺任何一项都不是"0 元持仓",
// 而是"算不出来", 必须单独计数让界面说明清楚
const complete = row => Number.isFinite(row?.quantity) && row.quantity > 0 && Number.isFinite(row?.cost) && Number.isFinite(row?.last)

export function summarizePositions(rows) {
  const groups = new Map()
  for (const row of rows ?? []) {
    const currency = row?.currency
    if (typeof currency !== 'string' || !currency) continue
    // 没录入数量的自选不构成持仓: 既不计入也不占币种条目, 整行跳过
    if (!Number.isFinite(row.quantity) || row.quantity <= 0) continue
    const group = groups.get(currency) ?? { cost: 0, marketValue: 0, counted: 0, missing: 0 }
    groups.set(currency, group)
    if (!complete(row)) { group.missing += 1; continue }
    group.cost += row.cost * row.quantity
    group.marketValue += row.last * row.quantity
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
      counted: group.counted, missing: group.missing,
    }
  }
  return { byCurrency }
}
