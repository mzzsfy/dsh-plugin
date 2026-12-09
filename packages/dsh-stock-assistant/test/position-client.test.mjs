// 页面侧持仓汇总: 与宿主 position.mjs 同一条口径(按数量加权、跨币种不合并、缺价不参与),
// 但 client 不能引用 host 代码, 所以在这里独立实现一份并单独测数学。
// client 以 __ModuleLoader__ 形态装载, 不能直接 import, 这里用 vm 取它的 __testing 出口。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
let plugin
const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
vm.runInNewContext(source, { window, Date, AbortController, crypto, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval })
const T = plugin.__testing
// vm 里的对象来自另一个 realm, deepEqual 会连原型一起比; 只关心值与结构时先过一遍 JSON
const plain = value => JSON.parse(JSON.stringify(value))

const item = (over = {}) => ({ exchange: 'XSHG', currency: 'CNY', quantity: 100, marks: [{ id: 'c', kind: 'cost', price: 10 }], ...over })

test('WP01 按数量加权而不是等权均值', () => {
  // 两只数量差 10 倍: 等权均值算不出真实盈亏, 加权才对
  const rows = [{ currency: 'CNY', quantity: 100, cost: 10, last: 11 }, { currency: 'CNY', quantity: 1000, cost: 10, last: 12 }]
  const summary = T.summarizePositionsClient(rows).byCurrency.CNY
  assert.equal(summary.cost, 11000, '成本 = 10*100 + 10*1000')
  assert.equal(summary.marketValue, 13100, '市值 = 11*100 + 12*1000')
  assert.equal(summary.profit, 2100)
  assert.equal(summary.counted, 2)
})

test('WP02 跨币种不合并', () => {
  const rows = [{ currency: 'CNY', quantity: 100, cost: 10, last: 11 }, { currency: 'HKD', quantity: 50, cost: 20, last: 18 }]
  const by = T.summarizePositionsClient(rows).byCurrency
  assert.deepEqual(Object.keys(by).sort(), ['CNY', 'HKD'])
  assert.equal(by.CNY.profit, 100)
  assert.equal(by.HKD.profit, -100)
})

test('WP03 缺价不参与但单独计数', () => {
  const rows = [{ id: 'a', currency: 'CNY', quantity: 100, cost: 10, last: 11 }, { id: 'b', currency: 'CNY', quantity: 100, cost: 10, last: null }]
  const summary = T.summarizePositionsClient(rows).byCurrency.CNY
  assert.equal(summary.counted, 1)
  assert.equal(summary.missingPrice, 1)
  assert.deepEqual(plain(summary.missingIds), ['b'])
})

test('WP04 没录数量不算持仓但留下计数', () => {
  const summary = T.summarizePositionsClient([{ id: 'a', currency: 'CNY', quantity: null, cost: 10, last: 11 }]).byCurrency.CNY
  assert.equal(summary.counted, 0)
  assert.equal(summary.noQuantity, 1)
})

test('WP05 自选行到聚合行的映射: 币种与成本基准取与详情页同一来源', () => {
  const w = { order: ['a'], items: { a: item() } }
  const rows = T.positionRowsOf(w, { a: { quote: { last: '11' } } })
  assert.deepEqual(plain(rows), [{ id: 'a', currency: 'CNY', quantity: 100, marks: [{ id: 'c', kind: 'cost', price: 10 }], last: '11' }])
})

test('WP06 多笔成本标记取最低价作基准', () => {
  const rows = [{ currency: 'CNY', quantity: 100, marks: [{ kind: 'cost', price: 10.5 }, { kind: 'cost', price: 9.5 }], last: 11 }]
  const summary = T.summarizePositionsClient(rows).byCurrency.CNY
  assert.equal(summary.cost, 950, '按 9.5 计成本')
})

test('WP07 零成本时百分比是 null 而不是无穷大', () => {
  const summary = T.summarizePositionsClient([{ currency: 'CNY', quantity: 10, cost: 0, last: 5 }]).byCurrency.CNY
  assert.equal(summary.profit, 50)
  assert.equal(summary.profitPct, null)
})

test('WP08 没有持仓时聚合为空对象, 不是一批 0', () => {
  assert.deepEqual(plain(T.summarizePositionsClient([]).byCurrency), {})
})
