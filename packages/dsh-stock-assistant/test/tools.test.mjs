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
  assert.equal(seen[1].limit, 60, '默认 60 条')
  // 百分号编码与字段顺序都不影响结果
  await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'limit=5&period=1M' })
  assert.equal(seen[2].period, '1M')
  assert.equal(seen[2].limit, 5)
})

test('T06 查询串走白名单, 拼错字段名直接报错', async () => {
  const tool = toolOf(build({}), 'stock_market')
  const result = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'peroid=1w' })
  assert.equal(result.error.code, 'INVALID_ARGUMENT')
  assert.match(result.error.message, /peroid/)
  assert.match(result.error.message, /period/, '报错要顺带列出可用字段')
  const outOfRange = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'limit=9999' })
  assert.equal(outOfRange.error.code, 'INVALID_ARGUMENT')
  assert.match(outOfRange.error.message, /1\.\.300/)
  const badEnum = await run(tool, { action: 'kline', securities: 'XSHG:equity:600519', query: 'period=2h' })
  assert.match(badEnum.error.message, /trend\/1d\/1w\/1M/)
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

test('T09 stock_profile 增删与数值属性', async () => {
  const tool = toolOf(build({ watchlist: watchlistStub([item('XSHG:equity:600519')]) }), 'stock_profile')
  assert.deepEqual((await run(tool, { action: 'add', securities: ['XSHG:equity:600519', 'XSHE:equity:000001'] })).added, ['XSHG:equity:600519', 'XSHE:equity:000001'])
  assert.equal((await run(tool, { action: 'remove', securities: 'XSHE:equity:000001' })).removed, 'XSHE:equity:000001')
  assert.equal((await run(tool, { action: 'quantity', securities: 'XSHG:equity:600519', quantity: 300 })).quantity, 300)
  assert.equal((await run(tool, { action: 'quantity', securities: 'XSHG:equity:600519', quantity: 0 })).quantity, null)
  assert.deepEqual((await run(tool, { action: 'cost', securities: 'XSHG:equity:600519', quantity: 1500 })).cost, [1500])
  assert.equal((await run(tool, { action: 'alias', securities: 'XSHG:equity:600519', alias: '茅台' })).alias, '茅台')
  assert.deepEqual((await run(tool, { action: 'tags', securities: 'XSHG:equity:600519', alias: '白酒,白马' })).tags, ['白酒', '白马'])
  const missing = await run(tool, { action: 'add' })
  assert.equal(missing.error.code, 'INVALID_ARGUMENT')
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
  const invalid = await run(tool, { action: 'preferences', query: 'refreshSeconds=42' })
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

test('T14 纯代码按代码格式定市场, 认不出时给完整 id 写法', async () => {
  const calls = []
  const tool = toolOf(build({ quotes: async securities => { calls.push(securities); return { quotes: [] } } }), 'stock_market')
  await run(tool, { action: 'quotes', securities: '000001' })
  assert.equal(calls[0][0].id, 'XSHG:equity:000001', '沪深代码格式重合, 取市场表首个匹配')
  await run(tool, { action: 'quotes', securities: 'AAPL' })
  assert.equal(calls[1][0].id, 'XNAS:equity:AAPL')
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