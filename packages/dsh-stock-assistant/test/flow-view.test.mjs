// 板块云图: 面积代表成分股数, 颜色代表涨跌幅。没有来源的市场明说没有, 不画空图
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const h = React.createElement
function React() {}
React.createElement = (type, props, ...children) => ({ type, props: props ? { ...props, children: children.length > 1 ? children : children[0] } : { children: children.length > 1 ? children : children[0] } })
React.Fragment = 'Fragment'
React.useEffect = () => {}
Object.assign(React, {
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: value => ({ current: value }), useMemo: fn => fn(), useCallback: fn => fn(),
  useSyncExternalStore: (subscribe, get) => get(),
})

function load() {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  let plugin
  const win = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => (name === 'react' ? React : {})) } } }
  vm.runInNewContext(source, { window: win, React, Date, Math, JSON, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder, console })
  return plugin
}

// 把树摊成文本: 只取字符串叶子, 忽略结构与样式
const textOf = node => {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  // 函数组件要真的调用才看得到它产出什么, 否则只能看到 {type: fn}
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  if (node.props) return textOf(node.props.children)
  return ''
}

test('CF02 没有板块来源的市场明说没有, 不画空图', async () => {
  const { FlowView } = load().__testing
  const state = { busy: {}, view: {}, flow: { market: 'XNAS', items: [], unavailable: true } }
  const text = textOf(FlowView({ runtime: { updateView() {}, loadFlow() {} }, state }))
  assert.match(text, /暂无板块数据/, '明确说明没有来源')
})

// 面积口径必须可选: 成分股数不是"规模", 成交额才是。用户要能自己选看哪个维度
test('CF05 面积口径可切换: 成交额/成交量/成分股数', async () => {
  const { flowTiles } = load().__testing
  const items = [
    { code: 'a', name: 'A', changePct: 1, count: 10, amount: 1000, volume: 500 },
    { code: 'b', name: 'B', changePct: 1, count: 100, amount: 100, volume: 5000 },
  ]
  const byAmount = flowTiles(items, 'amount')
  assert.ok(byAmount[0].weight > byAmount[1].weight, '按成交额: A 更大')
  const byCount = flowTiles(items, 'count')
  assert.ok(byCount[1].weight > byCount[0].weight, '按成分股数: B 更大')
  const byVolume = flowTiles(items, 'volume')
  assert.ok(byVolume[1].weight > byVolume[0].weight, '按成交量: B 更大')
})

// 面积要真实反映比例, 不能被下限压成一片等大 —— 之前的 0.18 下限把维度抹平了
test('CF06 面积按比例铺开, 不设下限', async () => {
  const { flowTiles } = load().__testing
  const tiles = flowTiles([
    { code: 'a', name: 'A', changePct: 1, count: 1, amount: 900, volume: 1 },
    { code: 'b', name: 'B', changePct: 1, count: 1, amount: 100, volume: 1 },
  ], 'amount')
  assert.equal(tiles[0].weight, 0.9, '大头占九成')
  assert.equal(tiles[1].weight, 0.1, '小头占一成')
})

// 口径缺数据时不能画成 0 面积(会消失), 要退回能用的口径并让调用方知道
test('CF07 口径缺数据时退回可用口径', async () => {
  const { flowTiles } = load().__testing
  const tiles = flowTiles([
    { code: 'a', name: 'A', changePct: 1, count: 10, amount: null, volume: null },
    { code: 'b', name: 'B', changePct: 1, count: 20, amount: null, volume: null },
  ], 'amount')
  assert.ok(tiles.every(t => t.weight > 0), '不会消失')
  assert.ok(tiles[1].weight > tiles[0].weight, '退回成分股数口径后仍能比大小')
})

test('CF08 云图有面积口径切换与图例说明', async () => {
  const { FlowView } = load().__testing
  const state = { busy: {}, view: { flowMarket: 'XSHG', flowSize: 'amount' }, flow: { market: 'XSHG', items: [{ code: 'a', name: '玻璃行业', changePct: -1.7, count: 19, amount: 4731318041, volume: 311961172 }] } }
  const text = textOf(FlowView({ runtime: { updateView() {}, loadFlow() {} }, state }))
  for (const label of ['成交额', '成交量', '成分股']) assert.match(text, new RegExp(label), `有${label}口径按钮`)
  // 面积口径不说明白, 用户没法知道这块大是因为成交多还是成分股多
  assert.match(text, /面积代表成交额，颜色代表涨跌幅/)
})

// 真云图必须有第二层: 个股进得来, 面积按市值分。
// 单层平铺看不出"这个行业涨, 但涨的只有一只票"
// 云图靠面积和颜色两个维度读盘。退化成纯 DOM 嵌套 div 就必然出白缝、文字靠猜宽,
// 单测数字全绿也发现不了 —— 这条锁住画布方案本身不被改回去
test('CF10 云图用 canvas 绘制, 不再回到嵌套 div', () => {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  assert.match(source, /\.ssb-flow-canvas\s*\{/, '有画布样式')
  assert.match(source, /getContext(\?\.)?\(\s*'2d'\s*\)/, '真的取 2d 上下文')
  // 嵌套绝对定位 div 是上一版的做法, 它带来的白缝与猜宽问题正是换掉它的原因
  assert.doesNotMatch(source, /\.ssb-flow-tile\s*\{/, '不再有绝对定位的块 div')
  assert.doesNotMatch(source, /word-break:\s*break-all/, '不再有拆字规则')
})