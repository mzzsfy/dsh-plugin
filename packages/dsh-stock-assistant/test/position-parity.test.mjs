// 双实现同源: client.js 不能引用宿主代码, 所以持仓聚合写了两份。
// 两份口径一旦漂移, 列表头报的数字会和模型工具得到的数字对不上, 而这种错没有人会察觉。
// 这里用同一批行同时喂两边, 逐字段对拍 —— 手写期望值只能证明"两次都符合我当时的理解"
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { summarizePositions } from '../src/position.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const plain = value => JSON.parse(JSON.stringify(value))
function React() {}
React.createElement = () => null
React.Fragment = 'Fragment'
Object.assign(React, {
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useRef: value => ({ current: value }), useMemo: fn => fn(), useCallback: fn => fn(),
  useSyncExternalStore: (subscribe, get) => get(),
})
function loadClient() {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  let plugin
  const win = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => (name === 'react' ? React : {})) } } }
  vm.runInNewContext(source, { window: win, React, Date, Math, JSON, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder, console })
  return plugin.__testing
}

// 同一批行喂两侧, 结果必须逐字段相等
const assertParity = (rows, note) => {
  const { summarizePositionsClient } = loadClient()
  const before = plain(summarizePositions(rows))
  const after = plain(summarizePositionsClient(rows))
  assert.deepEqual(after, before, note)
}

test('PP01 常规持仓: 数量、成本、现价齐备', () => {
  assertParity([
    { id: 'a', currency: 'CNY', quantity: 100, cost: 10, last: 12 },
    { id: 'b', currency: 'CNY', quantity: 200, cost: 20, last: 18 },
  ], '同币种累加')
})

test('PP02 跨币种不合并', () => {
  assertParity([
    { id: 'a', currency: 'CNY', quantity: 100, cost: 10, last: 12 },
    { id: 'b', currency: 'HKD', quantity: 100, cost: 100, last: 90 },
  ], '分币种各报')
})

test('PP03 缺数量、缺价、缺成本三种残缺分开计数', () => {
  assertParity([
    { id: 'a', currency: 'CNY', quantity: null, cost: 10, last: 12 },
    { id: 'b', currency: 'CNY', quantity: 100, cost: null, marks: [], last: 12 },
    { id: 'c', currency: 'CNY', quantity: 100, cost: 10, last: null },
  ], '残缺要分类而不是都算 0')
})

test('PP04 成本为 0 时百分比无意义, 两侧都不能给出数', () => {
  assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: 0, last: 12 }], '零成本')
})

test('PP05 成本以字符串报价给出时仍按数值处理', () => {
  assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: '10.5', last: '12.25' }], '定点字符串')
})

test('PP06 同一只多笔成本取最低价', () => {
  assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: null, marks: [{ kind: 'cost', price: 12 }, { kind: 'cost', price: 9 }], last: 10 }], '成本基准')
})

test('PP07 空集与缺币种的行不产生账户', () => {
  assertParity([], '空集')
  assertParity([{ id: 'a', currency: '', quantity: 100, cost: 10, last: 12 }], '空币种丢弃')
})