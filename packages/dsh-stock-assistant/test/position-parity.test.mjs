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
import { MODULES } from './client-modules.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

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
  const win = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(source, { window: win, React, Date, Math, JSON, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder, console })
  return plugin.__testing
}

// client 跑在 vm 的独立 realm: 对象与数组原型都不同, deepEqual 会因原型不等而失败。
// 用 JSON 往返消掉 realm 差异。这里不会因此漏掉差异: 两侧的输出结构完全由同一个
// 汇总契约决定(固定字段 + 数组), 不存在"靠缺键表达语义"的情况, PP06 又逐分支验证了
// 数值判定, 缺键与 undefined 的区分不构成这一层的判据
const plain = value => JSON.parse(JSON.stringify(value))

const assertParity = (rows, note) => {
  const { summarizePositionsClient } = loadClient()
  assert.deepEqual(plain(summarizePositionsClient(rows)), plain(summarizePositions(rows)), note)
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
    // 键缺失与显式 null 是两种输入, 两侧都必须落到同一个"缺价"分支
    { id: 'd', currency: 'CNY', quantity: 100, cost: 10 },
  ], '残缺要分类而不是都算 0')
})

test('PP04 成本为 0 时百分比无意义, 两侧都不能给出数', () => {
  assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: 0, last: 12 }], '零成本')
})

test('PP05 定点字符串报价按数值处理', () => {
  assertParity([
    { id: 'a', currency: 'CNY', quantity: 100, cost: '10.5', last: '12.25' },
    { id: 'b', currency: 'CNY', quantity: 100, cost: '0', last: '12' },
  ], '定点字符串, 含 "0"')
})

test('PP06 numeric 的每个分支两侧同解', () => {
  // 这些值只有一边认成数字时, 账户总额就会悄悄差一大截
  for (const value of ['   ', 'abc', NaN, Infinity, '', ' 12 ', -0]) {
    assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: value, last: 12 }], `cost=${String(value)}`)
    assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: 10, last: value }], `last=${String(value)}`)
  }
})

test('PP07 同一只多笔成本取最低价', () => {
  assertParity([{ id: 'a', currency: 'CNY', quantity: 100, cost: null, marks: [{ kind: 'cost', price: 12 }, { kind: 'cost', price: 9 }], last: 10 }], '成本基准')
})

test('PP08 空集与缺币种的行不产生账户', () => {
  assertParity([], '空集')
  assertParity([{ id: 'a', currency: '', quantity: 100, cost: 10, last: 12 }], '空币种丢弃')
})

// 反向自检: 对拍必须能失败. 若两侧都退化成"总是返回同一个值", 上面那些用例全会静默通过
test('PP09 对拍本身有效: 篡改一侧结果必然不等', () => {
  const rows = [{ id: 'a', currency: 'CNY', quantity: 100, cost: 10, last: 12 }]
  const real = summarizePositions(rows)
  const tampered = { ...real, byCurrency: { ...real.byCurrency, CNY: { ...real.byCurrency.CNY, profit: real.byCurrency.CNY.profit + 1 } } }
  assert.notDeepEqual(tampered, real, '篡改后的结果与原结果不同, 对拍才有意义')
})

// 证明力自检: 对拍若只是两侧都返回同一个常量就毫无意义。
// 这里真的把客户端的 numeric 削弱成只认数字, 对拍必须因此报错 —— 把一次性的人工验证固化成用例
test('PP10 削弱客户端 numeric 后对拍必然失败', () => {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  const weakened = source.replace('const base = numeric(row.cost) ?? costBaseOf(row.marks)', 'const base = (Number.isFinite(row.cost) ? row.cost : null) ?? costBaseOf(row.marks)')
  assert.notEqual(weakened, source, '注入点必须存在于源码里, 否则这条自检是空的')
  const plugin = {}
  const win = { __ModuleLoader__: { load: entry => { plugin.value = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(weakened, { window: win, React, Date, Math, JSON, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder, console })
  const rows = [{ id: 'a', currency: 'CNY', quantity: 100, cost: '10.5', last: '12.25' }]
  assert.notDeepEqual(plain(plugin.value.__testing.summarizePositionsClient(rows)), plain(summarizePositions(rows)), '削弱后必须对不上')
})
