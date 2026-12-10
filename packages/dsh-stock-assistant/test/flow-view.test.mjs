// 板块云图: 直接嵌入成熟站点。自研那套画不出来, 面积口径、板块归档、缩放平移、悬浮检视器
// 都不是几天能做对的东西, 嵌进去比画一张看不懂的图更有价值
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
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

// 把树摊平: 找指定 type 的节点, 用来断言"渲染出了 iframe"这类结构事实
const nodesOfType = (node, type, out = []) => {
  if (node == null || node === false) return out
  if (Array.isArray(node)) { node.forEach(child => nodesOfType(child, type, out)); return out }
  if (typeof node !== 'object') return out
  if (node.type === type) out.push(node)
  if (typeof node.type === 'function') nodesOfType(node.type(node.props), type, out)
  if (node.props) nodesOfType(node.props.children, type, out)
  return out
}
const textOf = node => {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  if (node.props) return textOf(node.props.children)
  return ''
}

const view = (extra = {}) => ({ view: 'flow', flowMarket: 'XSHG', ...extra })
const runtime = () => ({ updateView() {}, loadFlow() {} })

test('CF01 云图渲染成嵌入框, 不再自己画', () => {
  const { FlowView } = load().__testing
  const tree = FlowView({ runtime: runtime(), state: { view: view(), busy: {} } })
  const frames = nodesOfType(tree, 'iframe')
  assert.equal(frames.length, 1, '恰好一个嵌入框')
  assert.match(frames[0].props.src, /^https:\/\//, '指向外部站点')
})

test('CF02 市场切换换的是站内地址, 不是假按钮', () => {
  const { FlowView, flowCloudUrlOf } = load().__testing
  const cn = nodesOfType(FlowView({ runtime: runtime(), state: { view: view(), busy: {} } }), 'iframe')[0].props.src
  const hk = nodesOfType(FlowView({ runtime: runtime(), state: { view: view({ flowMarket: 'XHKG' }), busy: {} } }), 'iframe')[0].props.src
  assert.notEqual(cn, hk, '两个市场指向不同页面')
  assert.equal(cn, flowCloudUrlOf('XSHG'))
  assert.equal(hk, flowCloudUrlOf('XHKG'))
})

test('CF03 沪深共用一套页面: 同一个站点不会因为交易所不同而不同', () => {
  const { flowCloudUrlOf } = load().__testing
  assert.equal(flowCloudUrlOf('XSHG'), flowCloudUrlOf('XSHE'), '沪深是同一张 A 股全图')
})

test('CF04 未知市场退回 A 股全图, 不给死链', () => {
  const { flowCloudUrlOf } = load().__testing
  const fallback = flowCloudUrlOf('XSHG')
  assert.equal(flowCloudUrlOf('XNAS'), fallback)
  assert.equal(flowCloudUrlOf(undefined), fallback)
})

test('CF05 说清数据来自哪里, 并给出整屏入口', () => {
  const { FlowView } = load().__testing
  const tree = FlowView({ runtime: runtime(), state: { view: view(), busy: {} } })
  const text = textOf(tree)
  assert.match(text, /dapanyuntu/, '标注来源站点')
  const links = nodesOfType(tree, 'a')
  assert.ok(links.some(a => a.props.target === '_blank'), '能新窗口打开')
})

test('CF06 嵌入框高度跟随可用空间, 不写死', () => {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  const { FLOW_MIN_H } = load().__testing
  assert.ok(FLOW_MIN_H > 0, '有高度下限')
  // 写死高度会让图只露出顶上一条, 用户还得滚页面去凑
  assert.match(source, /\.ssb-flow-embed\s*\{[^}]*height:calc\(100vh/, '高度按视口算')
  assert.match(source, /\.ssb-flow-frame\s*\{[^}]*flex:1/, '嵌入框撑满剩余空间')
})
