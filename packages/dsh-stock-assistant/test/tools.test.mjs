import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createMarketTools, TOOL_NAMES, MAX_PARAMS, MAX_TOOLS } from '../src/tools.mjs'

const signal = () => ({ signal: new AbortController().signal })
const noop = { quotes: async () => ({ quotes: [] }), kline: async () => ({ candles: [] }), search: () => [], news: async () => ({ items: [] }) }
const item = (id, extra = {}) => ({ id, exchange: id.split(':')[0], code: id.split(':')[2], officialName: id, alias: '', pinned: false, tags: [], marks: [], quantity: null, ...extra })
function watchlistStub(initial = []) {
  const calls = [], items = new Map(initial.map(entry => [entry.id, entry])), preferences = { refreshSeconds: 15, colorMode: 'red-up' }
  const order = { list: initial.map(entry => entry.id) }
  return {
    calls,
    read: async () => ({ order: order.list, items: Object.fromEntries(items) }),
    refresh: async ids => ({ quotes: ids.filter(id => id === 'XSHG:equity:600519').map(id => ({ securityId: id, last: '1369.51', changePct: '1.15' })) }),
    add: async id => { calls.push(['add', id]); if (!items.has(id)) { items.set(id, item(id)); order.list.push(id) } },
    remove: async id => { calls.push(['remove', id]); items.delete(id); order.list = order.list.filter(x => x !== id) },
    setQuantity: async (id, quantity) => { calls.push(['quantity', id, quantity]); items.get(id).quantity = quantity },
    setAlias: async (id, alias) => { calls.push(['alias', id, alias]); items.get(id).alias = alias },
    setPinned: async (id, pinned) => { calls.push(['pin', id, pinned]); items.get(id).pinned = pinned },
    setTags: async (id, tags) => { calls.push(['tags', id, tags]); items.get(id).tags = tags },
    setMarks: async (id, marks) => { calls.push(['marks', id, marks]); items.get(id).marks = marks },
    readPreferences: async () => ({ ...preferences }),
    setPreferences: async patch => { calls.push(['preferences', patch]); Object.assign(preferences, patch) },
    exportPortfolio: async () => ({ format: 'dsh-stock-assistant/portfolio', version: 1, items: [] }),
    importPortfolio: async file => ({ imported: file.items?.length ?? 0 }),
  }
}
const build = over => createMarketTools({ ...noop, ...over })
const toolOf = (tools, name) => tools.find(tool => tool.name === name)
const run = (tool, args) => tool.execute(args, signal())

// 硬约束: 注入的工具最多 2 个, 每个工具顶层参数最多 6 个
test('T01 两个工具的参数个数都在 6 以内', () => {
  const tools = build({ watchlist: watchlistStub() })
  assert.equal(tools.length, MAX_TOOLS)
  assert.deepEqual(tools.map(tool => tool.name), TOOL_NAMES)
  for (const tool of tools) {
    const keys = Object.keys(tool.parameters.properties)
    assert.ok(keys.length <= MAX_PARAMS, `${tool.name} 参数 ${keys.length} 个, 上限 ${MAX_PARAMS}`)
    assert.deepEqual(tool.parameters.required, ['action'])
  }
})

test('T02 每个工具定义都能被宿主 defineTool 接受', () => {
  for (const tool of build({ watchlist: watchlistStub() })) {
    const parameters = Object.fromEntries(Object.entries(tool.parameters.properties).map(([key, spec]) => [key, key === 'action' ? { ...spec, required: true } : { ...spec }]))
    assert.doesNotThrow(() => defineTool({ name: tool.name, description: tool.description, parameters, output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: () => [] }, async execute() { return {} } }), tool.name)
  }
})

test('T03 一件能力都没有时不产出任何工具', () => {
  assert.deepEqual(createMarketTools({ quotes: null, kline: null, search: null, news: null, watchlist: null }), [])
})

// 划分判据: 用户相关(换个人问答案不同) 与 用户无关(谁问都一样)
test('T04 用户相关动作只在 stock_profile, 行情动作只在 stock_market', async () => {
  const tools = build({ watchlist: watchlistStub() })
  const profile = (await run(toolOf(tools, 'stock_profile'), { action: 'help' })).actions.map(entry => entry.action)
  const market = (await run(toolOf(tools, 'stock_market'), { action: 'help' })).actions.map(entry => entry.action)
  for (const action of ['list', 'watch_quotes', 'add', 'remove', 'quantity', 'cost', 'alias', 'pin', 'tags', 'export', 'import', 'preferences']) assert.ok(profile.includes(action), `${action} 属于用户相关`)
  for (const action of ['search', 'quotes', 'kline', 'news']) assert.ok(market.includes(action), `${action} 属于用户无关`)
  // 两侧不重叠: 行情工具里不该出现任何绑定用户的状态动作
  for (const action of profile) assert.ok(!market.includes(action) || action === 'help', `${action} 不应同时出现在两侧`)
})

// 条件类参数走 URL 查询串(与 dsh-tunnel 同构)
test('T05 kline 的条件走查询串', async () => {
  const seen = []
  const tool = toolOf(build({ kline: async input => { seen.push(input); return { candles: [], source: 'em-default' } } }), 'stock_market')
  await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'period=1w&limit=120' })
  assert.equal(seen[0].period, '1w')
  assert.equal(seen[0].limit, 120)
  await run(tool, { action: 'kline', securities: 'XSHG:equity:600519' })
  assert.equal(seen[1].period, '1d', '默认日线')
  assert.equal(seen[1].limit, 250, '默认与应用层同源')
  // 百分号编码与字段顺序都不影响结果
  await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'limit=120&period=1M' })
  assert.equal(seen[2].period, '1M')
  assert.equal(seen[2].limit, 120)
})

test('T06 查询串走白名单, 拼错字段名直接报错', async () => {
  const tool = toolOf(build({}), 'stock_market')
  const result = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'peroid=1w' })
  assert.equal(result.error.code, 'INVALID_ARGUMENT')
  assert.match(result.error.message, /peroid/)
  assert.match(result.error.message, /period/, '报错要顺带列出可用字段')
  // 工具面的区间必须与应用层 klineQuerySchema 一致, 否则自称能查的条数会被下游拒
  const outOfRange = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'limit=9999' })
  assert.equal(outOfRange.error.code, 'INVALID_ARGUMENT')
  assert.match(outOfRange.error.message, /20\.\.1000/)
  const tooSmall = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'limit=5' })
  assert.equal(tooSmall.error.code, 'INVALID_ARGUMENT', '低于应用层下限也要在工具面就拒')
  const badEnum = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'period=2h' })
  assert.match(badEnum.error.message, /trend\/1d\/1w\/1M/)
  // 重复字段不能静默取首个: 后一个条件会被当成生效了
  const dup = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'period=1w&period=1d' })
  assert.equal(dup.error.code, 'INVALID_ARGUMENT')
  assert.match(dup.error.message, /重复/)
})

test('T07 news 的 since 与 limit 走查询串', async () => {
  const seen = []
  const tool = toolOf(build({ news: async input => { seen.push(input); return { items: Array.from({ length: 30 }, (_, i) => ({ id: `n${i}` })), source: 'em-default' } } }), 'stock_market')
  const result = await run(tool, { action: 'news', query: 'since=1700000000&limit=5' })
  assert.equal(seen[0].since, 1700000000)
  assert.equal(result.items.length, 5)
  await run(tool, { action: 'news' })
  assert.equal(seen[1].since, null)
})

// 用户相关侧
test('T08 stock_profile 查看自选与现价', async () => {
  const tools = build({ watchlist: watchlistStub([item('XSHG:equity:600519', { alias: '茅台', quantity: 100, marks: [{ id: 'c', price: 1500, kind: 'cost' }] })]) })
  const tool = toolOf(tools, 'stock_profile')
  const listed = await run(tool, { action: 'list' })
  assert.equal(listed.items[0].name, '茅台')
  assert.equal(listed.items[0].quantity, 100)
  assert.deepEqual(listed.items[0].cost, [1500])
  assert.equal((await run(tool, { action: 'watch_quotes' })).items[0].quote.last, '1369.51')
})

test('T08b stock_profile 汇总持仓盈亏, 口径与面板同一条规则', async () => {
  const wl = watchlistStub([item('XSHG:equity:600519', { quantity: 100, marks: [{ id: 'c', kind: 'cost', price: 1500 }] }), item('XSHE:equity:000001')])
  // 报价是定点小数字符串, 聚合前要数值化: 否则 Number.isFinite('1600') 恒假, 全部被算成缺价
  wl.refresh = async ids => ({ quotes: ids.map(id => ({ securityId: id, last: id === 'XSHG:equity:600519' ? '1600' : '12' })) })
  const result = await run(toolOf(build({ watchlist: wl }), 'stock_profile'), { action: 'positions' })
  assert.equal(result.byCurrency.CNY.cost, 150000)
  assert.equal(result.byCurrency.CNY.marketValue, 160000)
  assert.equal(result.byCurrency.CNY.profit, 10000)
  assert.equal(result.byCurrency.CNY.counted, 1, '只算录了数量的那只')
  // 没录数量的条目要被单独计数: 否则用户看不出"还有几只没算进来"
  assert.equal(result.byCurrency.CNY.noQuantity, 1)
})

test('T09 stock_profile 增删与数值属性', async () => {
  const tool = toolOf(build({ watchlist: watchlistStub([item('XSHG:equity:600519')]) }), 'stock_profile')
  assert.deepEqual((await run(tool, { action: 'add', securities: ['XSHG:equity:600519', 'XSHE:equity:000001'] })).added, ['XSHG:equity:600519', 'XSHE:equity:000001'])
  assert.equal((await run(tool, { action: 'remove', securities: 'XSHE:equity:000001' })).removed, 'XSHE:equity:000001')
  assert.equal((await run(tool, { action: 'quantity', securities: 'XSHG:equity:600519', quantity: 300 })).quantity, 300)
  assert.equal((await run(tool, { action: 'quantity', securities: 'XSHG:equity:600519', quantity: 0 })).quantity, null)
  // 成本价走文本位: 港股三位小数必须能录进来
  assert.deepEqual((await run(tool, { action: 'cost', securities: 'XSHG:equity:600519', alias: '1500.125' })).cost, [1500.125])
  assert.deepEqual((await run(tool, { action: 'cost', securities: 'XSHG:equity:600519', alias: '0' })).cost, [])
  assert.equal((await run(tool, { action: 'alias', securities: 'XSHG:equity:600519', alias: '茅台' })).alias, '茅台')
  assert.deepEqual((await run(tool, { action: 'tags', securities: 'XSHG:equity:600519', alias: '白酒,白马' })).tags, ['白酒', '白马'])
  const missing = await run(tool, { action: 'add' })
  assert.equal(missing.error.code, 'INVALID_ARGUMENT')
  // 误输入不能被静默当成"清除": 用户会看着持仓凭空消失
  const negative = await run(tool, { action: 'quantity', securities: 'XSHG:equity:600519', quantity: -5 })
  assert.equal(negative.error.code, 'INVALID_ARGUMENT')
  assert.match(negative.error.message, /0..1000000000 的整数/)
  const junkCost = await run(tool, { action: 'cost', securities: 'XSHG:equity:600519', alias: 'abc' })
  assert.equal(junkCost.error.code, 'INVALID_ARGUMENT')
  assert.match(junkCost.error.message, /成本价/)
})

test('T10 pin 的开关走查询串', async () => {
  const wl = watchlistStub([item('XSHG:equity:600519')])
  const tool = toolOf(build({ watchlist: wl }), 'stock_profile')
  assert.equal((await run(tool, { action: 'pin', securities: 'XSHG:equity:600519' })).pinned, true, '省略即置顶')
  assert.equal((await run(tool, { action: 'pin', securities: 'XSHG:equity:600519', query: 'pinned=0' })).pinned, false)
  assert.equal((await run(tool, { action: 'pin', securities: 'XSHG:equity:600519', query: 'pinned=2' })).error.code, 'INVALID_ARGUMENT')
})

test('T11 preferences 走查询串', async () => {
  const tool = toolOf(build({ watchlist: watchlistStub() }), 'stock_profile')
  assert.equal((await run(tool, { action: 'preferences' })).preferences.refreshSeconds, 15)
  const written = await run(tool, { action: 'preferences', query: 'refreshSeconds=30&colorMode=green-up' })
  assert.equal(written.preferences.refreshSeconds, 30)
  assert.equal(written.preferences.colorMode, 'green-up')
  const invalid = await run(tool, { action: 'preferences', query: 'refreshSeconds=16' })
  assert.equal(invalid.error.code, 'INVALID_ARGUMENT')
  assert.match(invalid.error.message, /15\/30\/60/)
})

test('T12 stock_profile 导入导出', async () => {
  const tool = toolOf(build({ watchlist: watchlistStub() }), 'stock_profile')
  assert.equal((await run(tool, { action: 'export' })).file.format, 'dsh-stock-assistant/portfolio')
  const file = { format: 'dsh-stock-assistant/portfolio', version: 1, items: [{ id: 'XSHG:equity:600519' }] }
  assert.equal((await run(tool, { action: 'import', content: JSON.stringify(file) })).imported, 1)
  assert.equal((await run(tool, { action: 'import', content: '{oops' })).error.code, 'INVALID_ARGUMENT')
})

// 行情侧
test('T13 stock_market 搜索与报价', async () => {
  const tools = build({ search: q => [{ id: 'XSHG:equity:600519', officialName: q }] })
  const tool = toolOf(tools, 'stock_market')
  assert.equal((await run(tool, { action: 'search', query: '茅台' })).items[0].officialName, '茅台')
  assert.equal((await run(tool, { action: 'quotes', securities: ['XSHG:equity:600519'] })).requested.length, 1)
})

test('T14 纯代码只在唯一命中时补全, 多市场都成立时交回调用方', async () => {
  const calls = []
  const tool = toolOf(build({ quotes: async securities => { calls.push(securities); return { quotes: [] } } }), 'stock_market')
  // 完整 id 永远直接用
  await run(tool, { action: 'quotes', securities: 'XSHG:equity:600519' })
  assert.equal(calls[0][0].id, 'XSHG:equity:600519')
  // 各市场代码形态大面积重叠: 600519 同时符合沪深韩伦四家, 猜任何一个都可能查错票
  for (const code of ['600519', '000001', 'AAPL', '0700']) {
    const ambiguous = await run(tool, { action: 'quotes', securities: code })
    assert.equal(ambiguous.error.code, 'INVALID_ARGUMENT', `${code} 应报歧义`)
    assert.match(ambiguous.error.message, /多个市场都成立/)
    assert.match(ambiguous.error.message, /完整 id/)
  }
  const invalid = await run(tool, { action: 'quotes', securities: 'NOTACODE!!' })
  assert.equal(invalid.error.code, 'INVALID_ARGUMENT')
  assert.match(invalid.error.message, /完整 id/)
})

test('T15 能力缺失时报 UNSUPPORTED', async () => {
  const [profile] = createMarketTools({ quotes: null, kline: null, search: null, news: null, watchlist: watchlistStub() })
  assert.equal(profile.name, 'stock_profile')
  assert.equal((await run(profile, { action: 'watch_quotes' })).error.code, 'UNSUPPORTED')
})

test('T16 取消时放弃在途结果', async () => {
  const controller = new AbortController()
  const tool = toolOf(build({ quotes: async (securities, sig) => { await new Promise(resolve => sig.addEventListener('abort', resolve, { once: true })); throw Object.assign(new Error('请求已取消'), { code: 'CANCELLED' }) } }), 'stock_market')
  const pending = tool.execute({ action: 'quotes', securities: ['XSHG:equity:600519'] }, { signal: controller.signal })
  controller.abort()
  assert.equal((await pending).error.code, 'CANCELLED')
})

test('T17 未知 action 在宿主参数校验层被拒', async () => {
  await assert.rejects(() => run(toolOf(build({}), 'stock_market'), { action: 'nope' }), /must be one of/)
})