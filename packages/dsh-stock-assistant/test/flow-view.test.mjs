// 板块云图: 直接嵌入成熟站点。自研那套画不出来——板块归档、色阶分档、字号分档、
// 悬浮检视器、缩放平移, 每一样都不是几天能做对的, 嵌进去比画一张看不懂的图有价值
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { MODULES } from './client-modules.mjs'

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
  const win = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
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

const render = () => load().__testing.FlowView({})

test('CF01 云图渲染成嵌入框, 不再自己画', () => {
  const frames = nodesOfType(render(), 'iframe')
  assert.equal(frames.length, 1, '恰好一个嵌入框')
  assert.match(frames[0].props.src, /^https:\/\//, '指向外部站点')
})

test('CF02 面板不再摆自己的市场与口径按钮: 站内已有同一套', () => {
  const tree = render()
  // 市场切换、面积口径都由站内页面负责, 面板再摆一遍就是两套说法互相打脸
  const buttons = nodesOfType(tree, 'button')
  assert.equal(buttons.length, 0, '面板没有按钮')
  const text = textOf(tree)
  assert.ok(!/A 股|港股|沪市|深市|成交额|成交量|成分股/.test(text), '不重复站内的切换项')
})

test('CF03 图要吃满可用高度, 高度不写死', () => {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  const { FLOW_MIN_H } = load().__testing
  assert.ok(FLOW_MIN_H > 0, '有高度下限')
  // 写死高度会让图只露出顶上一条, 用户还得滚页面去凑
  assert.match(source, /\.ssb-flow-embed\s*\{[^}]*flex:1/, '嵌入区撑满剩余高度')
  assert.match(source, /\.ssb-flow-frame\s*\{[^}]*height:100%/, '嵌入框填满嵌入区')
  // 标题行与工具栏都会从图那里抢高度, 图本身才是这个面板的内容
  assert.doesNotMatch(source, /\.ssb-flow-bar\s*\{/, '没有工具栏')
  assert.ok(!/板块云图<\/h2>/.test(source), '没有标题行')
})

test('CF04 说清数据来自哪里, 并给出整屏入口', () => {
  const tree = render()
  const { FLOW_CLOUD_URL } = load().__testing
  assert.match(textOf(tree), /dapanyuntu/, '标注来源站点')
  const links = nodesOfType(tree, 'a')
  assert.ok(links.some(a => a.props.target === '_blank' && a.props.href === FLOW_CLOUD_URL), '能新窗口打开同一页')
})
