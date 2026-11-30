import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

// 手画价格线是纯函数集合: 存的是本地偏好, 读侧必须先清洗再画
async function loadClient() {
  let plugin
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, console, fetch: () => {}, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin.__testing
}
const { normalizeLines, linesOf, addLine, moveLine, removeLine, lineAt, onPriceAxis, priceScaleMode, overlayOptions, PRICE_LINES_MAX } = await loadClient()
// vm 里造出来的对象与主 realm 不同源, 比较前先摊平成纯数据
const plain = value => JSON.parse(JSON.stringify(value))

test('读侧清洗: 非正价与重复 id 丢掉, 上限外截断', () => {
  assert.deepEqual(plain(normalizeLines([{ id: 'l1', price: 10 }, { id: 'l2', price: 0 }, { id: 'l3', price: -1 }, { id: 'l4', price: '9.5' }])), [{ id: 'l1', price: 10 }, { id: 'l4', price: 9.5 }])
  assert.deepEqual(plain(normalizeLines([{ id: 'l1', price: 1 }, { id: 'l1', price: 2 }])), [{ id: 'l1', price: 1 }], '重复 id 只留第一条')
  assert.deepEqual(plain(normalizeLines([{}, null, 'x'])), [], '没有可读价位的条目整体丢弃')
  const many = Array.from({ length: PRICE_LINES_MAX + 3 }, (_, index) => ({ id: `l${index + 1}`, price: index + 1 }))
  assert.equal(normalizeLines(many).length, PRICE_LINES_MAX)
  assert.equal(normalizeLines(null).length, 0, '缺键按空列表')
})

test('按证券读取, 别的票的线不串台', () => {
  const map = { 'XHKG:equity:02513': [{ id: 'l1', price: 300 }], 'XNAS:equity:NVDA': [{ id: 'l1', price: 180 }] }
  assert.deepEqual(plain(linesOf(map, 'XHKG:equity:02513')), [{ id: 'l1', price: 300 }])
  assert.deepEqual(plain(linesOf(map, 'XSHG:equity:600519')), [])
  assert.deepEqual(plain(linesOf(undefined, 'XSHG:equity:600519')), [])
})

test('加线按该市场价位精度取整, 到上限挤掉最早的一条', () => {
  assert.deepEqual(plain(addLine([], 342.5678, 2)), [{ id: 'l1', price: 342.57 }])
  assert.deepEqual(plain(addLine([], 342.5678, 4)), [{ id: 'l1', price: 342.5678 }], '港股四位小数不能被截成两位')
  assert.deepEqual(plain(addLine([], NaN, 2)), [], '非法价不得落线')
  assert.deepEqual(plain(addLine([], 0, 2)), [], '零价没有意义')
  const full = Array.from({ length: PRICE_LINES_MAX }, (_, index) => ({ id: `l${index + 1}`, price: index + 1 }))
  const next = addLine(full, 999, 2)
  assert.equal(next.length, PRICE_LINES_MAX)
  assert.deepEqual(plain(next.at(-1)), { id: `l${PRICE_LINES_MAX + 1}`, price: 999 }, '新线留最新的, id 不与存量重复')
  assert.equal(next[0].id, 'l2', '最早的一条被挤掉')
})

test('移动只改目标线, 删除按 id', () => {
  const list = [{ id: 'l1', price: 10 }, { id: 'l2', price: 20 }]
  assert.deepEqual(plain(moveLine(list, 'l2', 25.556, 2)), [{ id: 'l1', price: 10 }, { id: 'l2', price: 25.56 }])
  assert.deepEqual(plain(moveLine(list, 'l9', 30, 2)), list, '不存在的 id 不改动任何线')
  assert.deepEqual(plain(moveLine(list, 'l1', null, 2)), list, '非法落点保持原值')
  assert.deepEqual(plain(removeLine(list, 'l1')), [{ id: 'l2', price: 20 }])
  assert.deepEqual(plain(removeLine(list, 'nope')), list)
})

test('命中取最近的一条, 超出容差算没抓到', () => {
  const list = [{ id: 'l1', price: 100 }, { id: 'l2', price: 110 }]
  const priceToCoordinate = price => 200 - price
  // 坐标: l1 → 100, l2 → 90; 容差 4px 内才命中
  assert.equal(lineAt(list, { y: 96, priceToCoordinate }).id, 'l1', '边界上仍算命中')
  assert.equal(lineAt(list, { y: 94, priceToCoordinate }).id, 'l2', '更近的那条胜出')
  assert.equal(lineAt(list, { y: 95, priceToCoordinate }), null, '两条都在容差外时不算命中')
  assert.equal(lineAt(list, { y: 150, priceToCoordinate }), null, '离所有线都远时不算命中')
  // 序列还没建好时 priceToCoordinate 可能给 null, 不能当成命中
  assert.equal(lineAt(list, { y: 0, priceToCoordinate: () => null }), null)
})

test('价格轴命中区只看图面右侧那一窄条', () => {
  const layout = { paneWidth: 600, axisWidth: 64 }
  assert.equal(onPriceAxis(601, layout), true)
  assert.equal(onPriceAxis(664, layout), true)
  assert.equal(onPriceAxis(599, layout), false, '图面内的按下是平移, 不是落线')
  assert.equal(onPriceAxis(700, layout), false, '轴右侧之外没有价格轴')
  assert.equal(onPriceAxis(10, { paneWidth: 600, axisWidth: 0 }), false, '轴被隐藏时不存在落线入口')
})

test('对数开关映射到价格轴模式', () => {
  const LWC = { PriceScaleMode: { Normal: 0, Logarithmic: 1 } }
  assert.equal(priceScaleMode(LWC, true), 1)
  assert.equal(priceScaleMode(LWC, false), 0)
  assert.equal(priceScaleMode(LWC, undefined), 0, '默认线性')
})

test('指标序列不参与价格轴自适应', () => {
  const options = overlayOptions('#123456')
  assert.equal(options.color, '#123456')
  assert.equal(options.priceLineVisible, false, '指标线不画自己的 last price line')
  assert.equal(options.lastValueVisible, false)
  assert.equal(options.autoscaleInfoProvider(), null, '返回 null 才会被价格轴忽略')
})
