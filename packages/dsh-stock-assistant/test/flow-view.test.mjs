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
  if (node.props) return textOf(node.props.children)
  return ''
}

test('CF01 板块按涨跌幅着色, 面积随成分股数', async () => {
  const { FlowView } = load().__testing
  const state = { busy: {}, view: {}, flow: { market: 'XSHG', items: [{ code: 'a', name: '玻璃行业', changePct: 2.5, count: 40 }, { code: 'b', name: '造纸行业', changePct: -1.2, count: 10 }] } }
  const node = FlowView({ runtime: { updateView() {}, loadFlow() {} }, state })
  const text = textOf(node)
  assert.match(text, /玻璃行业/, '板块名')
  assert.match(text, /\+2\.50%/, '正涨跌幅带符号')
  assert.match(text, /-1\.20%/, '负涨跌幅保留负号')
})

test('CF02 没有板块来源的市场明说没有, 不画空图', async () => {
  const { FlowView } = load().__testing
  const state = { busy: {}, view: {}, flow: { market: 'XNAS', items: [], unavailable: true } }
  const text = textOf(FlowView({ runtime: { updateView() {}, loadFlow() {} }, state }))
  assert.match(text, /暂无板块数据/, '明确说明没有来源')
})

test('CF03 面积按成分股数归一, 最大板块占满而最小板块仍可见', async () => {
  const { flowTiles } = load().__testing
  const tiles = flowTiles([{ code: 'a', name: 'A', changePct: 1, count: 100 }, { code: 'b', name: 'B', changePct: 1, count: 1 }])
  assert.equal(tiles[0].weight, 1, '最大板块权重为 1')
  // 权重不能为 0: 那会让小板块彻底消失, 用户以为它不存在
  assert.ok(tiles[1].weight > 0, '最小板块仍有可见权重')
})

test('CF04 成分股数缺失与为 0 落到同一权重', async () => {
  const { flowTiles } = load().__testing
  // 缺数据与真为 0 在云图里都表示没有可比的数量, 刻意占最小档而不是消失
  const [, missing, zero] = flowTiles([{ code: 'a', name: 'A', changePct: 1, count: 100 }, { code: 'b', name: 'B', changePct: 1, count: null }, { code: 'c', name: 'C', changePct: 1, count: 0 }])
  assert.equal(missing.weight, zero.weight, 'null 与 0 同权')
  assert.ok(missing.weight > 0, '仍可见')
})
