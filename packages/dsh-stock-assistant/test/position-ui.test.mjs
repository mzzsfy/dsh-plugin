// 详情页与列表头的持仓接线: 只锁"渲染出来的文本对不对", 不测交互时序。
// React 用最小替身, 与页面走同一条 h() 路径, 断言的是真实组件输出而不是纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { MODULES } from './client-modules.mjs'

const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length ? children : props?.children } }),
  Fragment: 'Fragment',
  useState: value => [typeof value === 'function' ? value() : value, () => {}],
  useEffect() {}, useLayoutEffect() {}, useRef: value => ({ current: value }), useMemo: fn => fn(), useCallback: fn => fn(),
  useSyncExternalStore: (subscribe, get) => get(),
  createContext: () => ({ Provider: 'Provider', Consumer: 'Consumer' }),
}

async function load() {
  let plugin
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const modules = { ...MODULES, react: React }
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => modules[name] ?? {}) } } }
  vm.runInNewContext(source, { window, console, fetch: () => {}, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin.__testing
}

// 元素树摊成字符串, 够断言文案
function textOf(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'function') return textOf(node({}))
  const children = node.props?.children
  return children == null ? '' : Array.isArray(children) ? children.map(textOf).join('') : textOf(children)
}

const item = { id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519', officialName: '贵州茅台', currency: 'CNY', priceScale: 2, alias: '', pinned: false, tags: [], marks: [{ id: 'c', kind: 'cost', price: 1500 }], quantity: 100 }
const runtime = { updateView() {}, mutate() { return Promise.resolve() }, openDetail() {}, dismissSourceFailure() {}, resetKlineView() {} }
const stateOf = (over = {}) => ({
  data: {
    control: { revision: 1, watchlist: { order: ['XSHG:equity:600519'], items: { 'XSHG:equity:600519': item } }, providers: [] },
    quotes: { 'XSHG:equity:600519': { quote: { last: '1600', previousClose: '1590', changePct: '0.63', quoteAt: '2026-12-08T06:00:00.000Z' } } },
    markets: {}, providerStatus: [],
    ...over.data,
  },
  view: { detailId: 'XSHG:equity:600519', selectedId: 'XSHG:equity:600519', sort: 'manual', activeTab: 'all', ...over.view },
  busy: { write: false },
})

test('DP01 详情页显示持仓数量与仓位盈亏', async () => {
  const { Detail } = await load()
  const text = textOf(Detail({ runtime, state: stateOf() }))
  assert.match(text, /持仓数量/, '有数量输入')
  assert.match(text, /100 股/, '显示已录数量')
  // (1600-1500)*100 = 10000, 按万元收口
  assert.match(text, /仓位盈亏 \+1万/, '按数量算仓位盈亏')
  assert.doesNotMatch(text, /持仓盈亏 \+100 ·/, '顶部不再报每股口径, 免得被读成总盈亏')
})

test('DP02 没录数量时不编造总盈亏', async () => {
  const { Detail } = await load()
  const state = stateOf({ data: { control: { revision: 1, watchlist: { order: ['XSHG:equity:600519'], items: { 'XSHG:equity:600519': { ...item, quantity: null } } }, providers: [] } } })
  const text = textOf(Detail({ runtime, state }))
  assert.match(text, /录入数量后/, '提示去录入, 而不是显示 0 元')
  assert.doesNotMatch(text, /仓位盈亏 \+/)
})

test('DP03 非自选详情不显示持仓输入', async () => {
  const { Detail } = await load()
  const state = stateOf({ data: { control: { revision: 1, watchlist: { order: [], items: {} }, providers: [] } }, view: { detailId: 'XSHG:equity:600519', browsePeek: { 'XSHG:equity:600519': item } } })
  assert.doesNotMatch(textOf(Detail({ runtime, state })), /持仓数量/)
})

test('DP04 列表头条按数量报持仓, 不再用等权均值', async () => {
  const { Watchlist } = await load()
  const text = textOf(Watchlist({ runtime, state: stateOf() }))
  assert.doesNotMatch(text, /等权/, '等权均值已废弃')
  assert.match(text, /持仓/, '有持仓汇总')
})

test('DP05 悬浮窗录了数量就报仓位金额', async () => {
  const { FloatChart } = await load()
  const withQty = textOf(FloatChart({ securityId: item.id, current: item, candles: [], preClose: 1590, last: 1600, pct: 0.63 }))
  assert.match(withQty, /仓位 \+1万/, '(1600-1500)*100')
  // 没录数量时退回每股百分比, 不编造金额
  const noQty = textOf(FloatChart({ securityId: item.id, current: { ...item, quantity: null }, candles: [], preClose: 1590, last: 1600, pct: 0.63 }))
  assert.match(noQty, /盈亏 \+6\.67%/, '没数量只报每股百分比')
  assert.doesNotMatch(noQty, /仓位/)
})

test('DP06 顶部菜单有导出与导入入口', async () => {
  const { StockPage } = await load()
  const state = stateOf({ view: { menuOpen: true } })
  const runtime = { getSnapshot: () => state, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, updateView() {}, exportPortfolio() {}, importPortfolio() {} }
  const text = textOf(StockPage({ runtime, layout: { selectPanel() {}, panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }) } } }))
  assert.match(text, /导出自选/, '有导出入口')
  assert.match(text, /导入自选/, '有导入入口')
})

test('DP07 快讯视图渲染条目与原文外链, 外链带 noopener', async () => {
  const { InfoView } = await load()
  const runtime = { updateView() {}, loadInfo() {} }
  const state = { busy: {}, view: { infoFetching: false }, info: { items: [{ id: 'n1', at: 1796000000, title: '央行开展逆回购', digest: '规模 5000 亿', url: 'https://example.invalid/n1', important: true }] } }
  const node = InfoView({ runtime, state })
  const text = textOf(node)
  assert.match(text, /央行开展逆回购/, '标题')
  assert.match(text, /规模 5000 亿/, '摘要')
  // 外链必须让外部页面拿不到 opener, 否则它能反向操作面板
  const links = []
  const walk = n => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(walk); if (n.props) { if (n.type === 'a') links.push(n.props); walk(n.props.children) } }
  walk(node)
  assert.equal(links.length, 1, '有原文外链')
  assert.equal(links[0].rel, 'noopener noreferrer')
  assert.equal(links[0].target, '_blank')
})

test('DP08 快讯失败时就地报错而不是空白', async () => {
  const { InfoView } = await load()
  const text = textOf(InfoView({ runtime: { updateView() {}, loadInfo() {} }, state: { busy: {}, view: {}, info: { items: [], error: '快讯获取失败' } } }))
  assert.match(text, /快讯获取失败/)
})

test('DP09 已录数量但缺成本时提示录成本, 不说"录入数量后"', async () => {
  const { Detail } = await load()
  // 数量已填、marks 里没有 cost: 若还提示"录入数量后", 用户会以为数量没保存上
  const bare = { ...item, marks: [], quantity: 100 }
  const text = textOf(Detail({ runtime: { updateView() {}, mutate() {} }, state: { data: { control: { watchlist: { order: [item.id], items: { [item.id]: bare } } }, quotes: { [item.id]: { last: 1600 } } }, busy: {}, view: { detailId: item.id } } }))
  assert.match(text, /录入成本价后才能算仓位盈亏/)
  assert.doesNotMatch(text, /录入数量后/)
})

test('DP10 数量填 0 表示已清仓, 不提示"暂无现价"', async () => {
  const { Detail } = await load()
  // 0 股是清仓而不是缺数据: 说成"暂无现价"会让用户以为还有仓位只是取不到价
  const cleared = { ...item, marks: [], quantity: 0 }
  const text = textOf(Detail({ runtime: { updateView() {}, mutate() {} }, state: { data: { control: { watchlist: { order: [item.id], items: { [item.id]: cleared } } }, quotes: {} }, busy: {}, view: { detailId: item.id } } }))
  assert.match(text, /已清仓，没有仓位盈亏/)
})

test('DP11 同步中同时报上次失败原因, 且不再同时弹失败横幅', async () => {
  const { BrowseView } = await load()
  const state = { busy: { browse: false, sync: false }, data: { serverEpoch: 'e', routingRevision: 1, control: { watchlist: { items: {} } } }, view: { view: 'browse', browseMarket: 'XSHG', browseRows: [], browseSyncing: true, browseSyncError: { code: 'NETWORK', message: '来源不可达' } } }
  const node = BrowseView({ runtime: { updateView() {}, sync() {} }, state })
  const text = textOf(node)
  assert.match(text, /目录同步中，但上次失败：来源不可达/)
  // 横幅上的"重试同步"在同步中本就点不动, 与进度文案同时出现会给用户两个说法
  assert.doesNotMatch(text, /目录同步失败/)
})

