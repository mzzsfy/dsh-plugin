// 自选与持仓的导入导出: 只有业务数据的版本化 JSON。
// 数据源实例、端点、代理、凭据引用一律不进文件 —— 导出物是拿来分享和跨机迁移的,
// 带上来源配置就等于把别人的代理出口与端点一起发出去, 而且导入方也用不上。
import { z } from 'zod'
import { fail, MARKET_META, priceScaleOf } from './market-model.mjs'
import { marksSchema, tagName, MAX_TAGS, quantitySchema } from './schemas.mjs'
// 自选上限与 schemas 的控制记录上限同源: 导入不允许把上限拉高
const MAX_ITEMS = 100
export const PORTFOLIO_FORMAT = 'dsh-stock-assistant/portfolio'
export const PORTFOLIO_VERSION = 1
// 导入条目: 只认用户可编辑的字段。证券身份六件套留在顶层, 其余市场元数据不进文件 ——
// 币种/时区/精度/证券类型都由 MARKET_META 按市场推导, 从文件里读等于让别人的环境改写本地的身份
const importItemSchema = z.object({
  id: z.string(),
  exchange: z.string(),
  code: z.string(),
  officialName: z.string().min(1).max(100),
  alias: z.string().default(''),
  pinned: z.boolean().default(false),
  marks: marksSchema,
  quantity: quantitySchema,
  tags: z.array(tagName).max(MAX_TAGS).default([]),
})
const fileSchema = z.object({
  format: z.literal(PORTFOLIO_FORMAT),
  version: z.number().int(),
  // exportedAt 只用于显示来源时间, 手写文件可以不带
  exportedAt: z.number().default(0),
  // 文件里的条数上限就是自选上限本身: 允许超额的唯一理由是"本地可能已有条目被覆盖",
  // 但覆盖只会减少净增量, 所以文件超过上限时合并后必然超限, 提前拒掉比解析完再拒更清楚
  items: z.array(z.unknown()).max(MAX_ITEMS),
})

export function exportPortfolio(control, { exportedAt = Date.now() } = {}) {
  const w = control.watchlist
  const items = w.order.filter(id => w.items[id]).map(id => {
    const item = w.items[id]
    return { id: item.id, exchange: item.exchange, code: item.code, officialName: item.officialName, alias: item.alias, pinned: item.pinned, marks: item.marks, quantity: item.quantity ?? null, tags: item.tags }
  })
  return { format: PORTFOLIO_FORMAT, version: PORTFOLIO_VERSION, exportedAt, items }
}

// 合并语义: 同 id 更新可编辑字段, 新 id 追加到末尾(不继承文件里的置顶, 避免打乱本地置顶区), 本地其它自选不动。
// 返回新控制记录, 入参不改 —— 调用方把它交给写队列落库
export function mergePortfolio(control, file) {
  if (!file || typeof file !== 'object' || file.format !== PORTFOLIO_FORMAT) fail('INVALID_PORTFOLIO', '文件格式不是本插件的自选导出', 422)
  const parsed = fileSchema.safeParse(file)
  if (!parsed.success) {
    const [first] = parsed.error.issues, path = first.path.length ? first.path.join('.') : '根'
    fail('INVALID_PORTFOLIO', `导入文件字段无效：${path} ${first.message}`, 422)
  }
  if (parsed.data.version !== PORTFOLIO_VERSION) fail('INVALID_PORTFOLIO', `不认识的导出文件版本：${parsed.data.version}`, 422)
  const items = parsed.data.items.map((raw, index) => {
    const item = importItemSchema.safeParse(raw)
    if (!item.success) fail('INVALID_PORTFOLIO', `导入文件第 ${index + 1} 条证券无效：${item.error.issues[0].message}`, 422)
    // 身份与元数据必须自洽: 市场决定币种/时区/精度/代码形态, 文件只能提供前三个字段。
    // 品种标签沿用文件里的值(它不承载约束), 存量文件与本地记录的标签保持一致
    const [exchange, instrument, code] = item.data.id.split(':')
    if (exchange !== item.data.exchange || code !== item.data.code) fail('INVALID_PORTFOLIO', `导入文件第 ${index + 1} 条证券身份不一致`, 422)
    const meta = MARKET_META[exchange]
    if (!meta || !instrument || !meta.codePattern.test(code)) fail('INVALID_PORTFOLIO', `导入文件第 ${index + 1} 条证券的市场或代码无效`, 422)
    // 与 makeSecurity 同一展示档规则:虚拟币的 meta.priceScale 是交易精度上限,不是展示小数位
    return { ...item.data, instrument, currency: meta.currency, timezone: meta.timezone, priceScale: priceScaleOf(meta, meta.priceScale), listingStatus: 'listed' }
  })
  const w = control.watchlist
  const order = [...w.order], map = { ...w.items }
  const appended = []
  const existingOf = (watch, id) => Boolean(watch.items[id])
  for (const item of items) {
    const existing = map[item.id]
    if (existing) {
      map[item.id] = { ...existing, alias: item.alias.trim(), pinned: item.pinned, marks: item.marks, quantity: item.quantity, tags: item.tags }
      continue
    }
    // 追加项一律不置顶: 文件里的 pinned 属于导出者的列表, 直接照搬会插进本地的置顶区
    map[item.id] = { ...item, alias: item.alias.trim(), pinned: false }
    appended.push(item.id)
  }
  // 置顶区必须连续占最前段: 已有条目改 pinned 后要整体重排, 否则 controlSchema 的不变式会拒写
  const all = [...order, ...appended]
  if (all.length > MAX_ITEMS) fail('LIMIT_REACHED', `导入后自选将超过 ${MAX_ITEMS} 只`, 422)
  const nextOrder = [...all.filter(id => map[id].pinned), ...all.filter(id => !map[id].pinned)]
  // 回执按真实差异算: 追加、更新、以及文件里就有但完全没变的, 各自计数。
  // 原先按"文件里的条数"报, 重复导入同一份文件也会说导入了 N 条, 与用户看到的结果对不上
  const unchanged = items.filter(item => existingOf(w, item.id)).filter(item => {
    const before = w.items[item.id]
    return before && before.alias === item.alias.trim() && before.pinned === item.pinned && before.quantity === item.quantity && JSON.stringify(before.marks) === JSON.stringify(item.marks) && JSON.stringify(before.tags) === JSON.stringify(item.tags)
  }).map(item => item.id)
  const updated = items.filter(item => w.items[item.id] && !unchanged.includes(item.id)).map(item => item.id)
  return { control: { ...control, watchlist: { order: nextOrder, items: map } }, receipt: { added: appended.length, updated: updated.length, unchanged: unchanged.length, addedIds: appended, updatedIds: updated } }
}
// 写队列的 updater 只接受"新控制记录", 回执另开一个入口返回, 不让调用方去猜返回值形状
export function importPortfolio(control, file) {
  return mergePortfolio(control, file).control
}
