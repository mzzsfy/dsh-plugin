import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

// 区间最高/最低是纯计算: 主流工具报的是「当前可视窗口」的极值, 缩放平移后跟着变
async function loadClient() {
  let plugin
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, console, fetch: () => {}, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin.__testing
}
const { rangeExtremes } = await loadClient()
const plain = value => JSON.parse(JSON.stringify(value))
const candle = (high, low) => ({ time: '2026-01-01', open: low, high, low, close: low })
const candles = [candle(200, 150), candle(2980, 180), candle(1400, 116.1), candle(900, 268.4)]

test('只报可视窗口内的最高/最低, 索引指回原数组', () => {
  assert.deepEqual(plain(rangeExtremes(candles, 0, 3)), { high: { index: 1, price: 2980 }, low: { index: 2, price: 116.1 } })
  // 缩到最后一根: 全历史的高点不在窗口里, 不能报出来
  assert.deepEqual(plain(rangeExtremes(candles, 3, 3)), { high: { index: 3, price: 900 }, low: { index: 3, price: 268.4 } })
  assert.deepEqual(plain(rangeExtremes(candles, 0, 0)), { high: { index: 0, price: 200 }, low: { index: 0, price: 150 } })
})

test('视口边界越界/小数/缺省都夹回数据范围', () => {
  assert.deepEqual(plain(rangeExtremes(candles, -5, 99)), { high: { index: 1, price: 2980 }, low: { index: 2, price: 116.1 } }, '越界必须夹取, 不能返回 undefined')
  assert.deepEqual(plain(rangeExtremes(candles, 0.2, 0.8)), { high: { index: 1, price: 2980 }, low: { index: 0, price: 150 } }, '小数边界向外取整, 别漏掉半根')
  assert.deepEqual(plain(rangeExtremes(candles)), { high: { index: 1, price: 2980 }, low: { index: 2, price: 116.1 } }, '视口还没算出来时按全序列')
  assert.equal(rangeExtremes([], 0, 3), null)
  assert.equal(rangeExtremes(null, 0, 3), null, '没数据时返回 null, 由调用方清空线与点')
})

test('相等极值取先出现的那根, 坏值跳过', () => {
  const flat = [candle(500, 400), candle(500, 400), candle(500, 400)]
  assert.deepEqual(plain(rangeExtremes(flat, 0, 2)), { high: { index: 0, price: 500 }, low: { index: 0, price: 400 } })
  const broken = [{ time: 't', high: null, low: undefined }, candle(300, 250), { time: 'u', high: 'abc', low: 240 }]
  assert.deepEqual(plain(rangeExtremes(broken, 0, 2)), { high: { index: 1, price: 300 }, low: { index: 2, price: 240 } }, '缺值不参与比较, 非数值按缺失')
  assert.equal(rangeExtremes([{ time: 't', high: null, low: null }], 0, 0), null)
})
