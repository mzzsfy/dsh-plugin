import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// 价格轴与手画价格线只有放进真图表里才看得见对错: 坐标换算、命中判定、指针接管都不是纯函数,
// 用桩替代等于自证。这里加载真实 vendor 包 + 真实客户端函数实现。
// 浏览器渠道与 select-browser 同规: 注册表根在 playwright 加载前定死, 本地缺省走系统 Chrome
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.DSH_REAL_HOME) {
  const { join } = await import('node:path')
  process.env.PLAYWRIGHT_BROWSERS_PATH = process.platform === 'win32'
    ? join(process.env.DSH_REAL_HOME, 'AppData', 'Local', 'ms-playwright')
    : join(process.env.DSH_REAL_HOME, '.cache', 'ms-playwright')
}
const { chromium } = await import('playwright')
const { browserEnv } = await import('../browser-env.mjs')

const VENDOR = fileURLToPath(new URL('../../vendor/lightweight-charts.standalone.production.js', import.meta.url))
const source = await readFile(new URL('../../src/client.js', import.meta.url), 'utf8')
let plugin
const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
vm.runInNewContext(source, { window, console, fetch: () => {}, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
const T = plugin.__testing

// 页面里要有与 client.js 同名的自由变量: 直接把真实实现序列化过去, 不抄第二份
const HELPERS = ['normalizeLines', 'roundPrice', 'nextLineId', 'addLine', 'moveLine', 'removeLine', 'lineAt', 'onPriceAxis', 'priceScaleMode', 'rangeExtremes', 'overlayOptions', 'guideLineOptions', 'chartOptions', 'createGuideInteractions']
const pageShim = [
  `window.PRICE_LINE_HIT_PX = ${T.PRICE_LINE_HIT_PX}; window.AXIS_CLICK_SLOP_PX = ${T.AXIS_CLICK_SLOP_PX}; window.PRICE_LINES_MAX = ${T.PRICE_LINES_MAX};`,
  `const finiteOr = ${T.finiteOr.toString()};`,
  ...HELPERS.map(name => `const ${name} = ${T[name].toString()};`),
].join('\n')

// 02513 的真实形状: 25 倍上冲后腰斩; BOLL 下轨在急涨段低到 18.66
const candles = (() => {
  const out = []
  const day = (offset, base) => new Date(Date.UTC(base[0], base[1], base[2] + offset)).toISOString().slice(0, 10)
  for (let i = 0; i < 90; i++) out.push({ time: day(i, [2026, 0, 1]), open: 120 + i * 30, high: (120 + i * 30) * 1.02, low: (120 + i * 30) * 0.98, close: 120 + i * 30 })
  for (let i = 0; i < 90; i++) out.push({ time: day(i, [2026, 3, 1]), open: 2980 - i * 22, high: (2980 - i * 22) * 1.02, low: (2980 - i * 22) * 0.98, close: 2980 - i * 22 })
  return out
})()
const candleLow = Math.min(...candles.map(candle => candle.low)), candleHigh = Math.max(...candles.map(candle => candle.high))
const BOLL_LOW = 18.662, BOLL_HIGH = 2585.68

let browser, page, errors
before(async () => {
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL === 'chromium' ? 'chromium' : 'chrome',
    env: browserEnv(),
  })
  page = await browser.newPage({ viewport: { width: 1000, height: 1000 } })
  errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setContent('<!doctype html><html><body style="margin:0"><div id="b" style="width:600px;height:300px"></div><div id="a" style="width:900px;height:340px"></div><div id="a2" style="width:900px;height:340px"></div></body></html>')
  await page.addScriptTag({ path: VENDOR })
  await page.addScriptTag({ content: pageShim })
  await page.evaluate(data => { window.__data = data }, { candles, candleLow, bollLow: BOLL_LOW, bollHigh: BOLL_HIGH })
  // 价格轴宽度在下一帧才结算, 同步读会拿到 0
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
})
after(async () => { await browser?.close() })

test('指标极值不得把价格轴压到 0: 关掉自适应后轴只跟蜡烛走', async () => {
  await page.evaluate(() => {
    const LWC = window.LightweightCharts
    const { candles, bollLow, bollHigh } = window.__data
    const theme = { background: '#fff', textColor: '#333', gridLine: '#eee', up: '#22c55e', down: '#ef4444' }
    const build = (mount, overlay) => {
      const chart = LWC.createChart(document.getElementById(mount), { ...chartOptions(theme, LWC), autoSize: false, width: 900, height: 340 })
      const main = chart.addSeries(LWC.CandlestickSeries, {}, 0)
      main.setData(candles)
      const band = chart.addSeries(LWC.LineSeries, overlay ? overlayOptions('#66f') : { color: '#66f', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 0)
      band.setData([{ time: candles[10].time, value: bollLow }, { time: candles[20].time, value: bollHigh }])
      chart.timeScale().fitContent()
      return { chart, main }
    }
    window.__views = { before: build('a', false), after: build('a2', true) }
  })
  // fitContent 与价格轴自适应都在下一帧才结算
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const result = await page.evaluate(() => {
    const { candleLow } = window.__data
    const read = ({ chart, main }) => ({ range: chart.priceScale('right').getVisibleRange(), zero: main.priceToCoordinate(0), low: main.priceToCoordinate(candleLow) })
    return { before: read(window.__views.before), after: read(window.__views.after) }
  })
  assert.deepEqual(errors, [], '页面不应报错')
  // 对照组: 价格轴被 BOLL 下轨 18.66 拖到底
  assert.ok(result.before.range.from < BOLL_LOW + 1, `对照组应当被指标极值压下去, 实际 ${result.before.range.from}`)
  // 修复后: 轴底就是蜡烛最低价, 0 价被挤出图面
  assert.ok(Math.abs(result.after.range.from - candleLow) < 1, `轴底必须是蜡烛最低价, 实际 ${result.after.range.from}`)
  assert.ok(result.after.zero > result.after.low, `0 价必须落在图面之外, 实际 y0=${result.after.zero} yLow=${result.after.low}`)
})

test('点价格轴落线 / 拖线改价 / 双击删线走真实指针事件', async () => {
  await page.evaluate(() => {
    const LWC = window.LightweightCharts
    const element = document.getElementById('b')
    const chart = LWC.createChart(element, { layout: { background: { color: '#fff' } }, autoSize: false, width: 600, height: 300 })
    const main = chart.addSeries(LWC.LineSeries, { color: '#333', lineWidth: 1 }, 0)
    main.setData([{ time: '2026-01-01', value: 100 }, { time: '2026-01-02', value: 400 }])
    chart.timeScale().fitContent()
    const state = { lines: [], writes: 0 }
    window.__chart = chart
    window.__state = state
    window.__priceAt = y => main.coordinateToPrice(y)
    createGuideInteractions({
      element, chart,
      series: () => main,
      lines: () => state.lines,
      save: next => { state.lines = next; state.writes++ },
      scale: () => 2,
      drag: { current: null },
      applyPrice: () => {},
    })
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const geometry = await page.evaluate(() => {
    const element = document.getElementById('b')
    const paneWidth = window.__chart.paneSize().width
    return { paneWidth, width: element.clientWidth, height: element.clientHeight, axisWidth: element.clientWidth - paneWidth }
  })
  const box = await page.locator('#b').boundingBox()
  assert.ok(geometry.axisWidth >= 20, `价格轴必须可见, 实际宽 ${geometry.axisWidth}`)
  const priceAtClientY = clientY => page.evaluate(y => window.__priceAt(y - document.getElementById('b').getBoundingClientRect().top), clientY)
  const state = () => page.evaluate(() => window.__state)

  // 1) 点价格轴: 在点击处落一条线
  const axisX = box.x + geometry.width - geometry.axisWidth / 2
  const axisY = box.y + geometry.height * 0.4
  await page.mouse.move(axisX, axisY)
  await page.mouse.down()
  await page.mouse.up()
  const clicked = await state()
  assert.equal(clicked.lines.length, 1, '点轴必须落一条线')
  assert.ok(Math.abs(clicked.lines[0].price - await priceAtClientY(axisY)) < 1, `落线价位应对齐点击处: ${clicked.lines[0].price}`)

  // 2) 拖动这条线: 拖动中不写盘, 松手才落盘, 价位跟手
  const targetY = box.y + geometry.height * 0.7
  const writesBeforeDrag = clicked.writes
  await page.mouse.move(box.x + 100, axisY)
  await page.mouse.down()
  await page.mouse.move(box.x + 100, targetY, { steps: 4 })
  assert.equal((await state()).writes, writesBeforeDrag, '拖动过程中不写盘')
  await page.mouse.up()
  const dragged = await state()
  assert.equal(dragged.writes, writesBeforeDrag + 1, '松手写一次盘')
  assert.ok(Math.abs(dragged.lines[0].price - await priceAtClientY(targetY)) < 2, `拖动后价位跟着落点: ${dragged.lines[0].price}`)

  // 3) 双击线删除
  await page.mouse.dblclick(box.x + 100, targetY)
  assert.equal((await state()).lines.length, 0, '双击必须删掉这条线')
})

test('区间高低点随可视窗口重算, 缩到最近一段就把全历史的高点换掉', async () => {
  await page.evaluate(() => {
    const LWC = window.LightweightCharts
    const { candles } = window.__data
    const chart = LWC.createChart(document.getElementById('a'), { ...chartOptions({ background: '#fff', textColor: '#666', gridLine: '#eee' }, LWC), autoSize: false, width: 900, height: 340 })
    const main = chart.addSeries(LWC.CandlestickSeries, {}, 0)
    main.setData(candles)
    const dot = () => chart.addSeries(LWC.LineSeries, { ...overlayOptions('#666'), lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 3 }, 0)
    const highDot = dot(), lowDot = dot()
    const draw = () => {
      const range = chart.timeScale().getVisibleLogicalRange()
      const found = rangeExtremes(candles, range?.from, range?.to)
      highDot.setData(found ? [{ time: candles[found.high.index].time, value: found.high.price }] : [])
      lowDot.setData(found ? [{ time: candles[found.low.index].time, value: found.low.price }] : [])
      window.__extreme = found
    }
    window.__zoom = n => chart.timeScale().setVisibleLogicalRange({ from: candles.length - n, to: candles.length - 1 })
    chart.timeScale().subscribeVisibleLogicalRangeChange(draw)
    chart.timeScale().fitContent()
    window.__dots = { highDot, lowDot }
    draw()
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const all = await page.evaluate(() => ({ extreme: window.__extreme, high: window.__dots.highDot.data(), low: window.__dots.lowDot.data() }))
  assert.equal(all.high.length, 1, '高点必须真的落一个点到图上')
  assert.equal(all.high[0].value, candleHigh, `全历史高点应为 ${candleHigh}, 实际 ${all.high[0].value}`)
  assert.equal(all.low[0].value, candleLow, `全历史低点应为 ${candleLow}, 实际 ${all.low[0].value}`)

  await page.evaluate(() => window.__zoom(30))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const tail = await page.evaluate(() => ({ extreme: window.__extreme, high: window.__dots.highDot.data(), low: window.__dots.lowDot.data() }))
  const tailCandles = candles.slice(-30)
  const tailHigh = Math.max(...tailCandles.map(candle => candle.high))
  const tailLow = Math.min(...tailCandles.map(candle => candle.low))
  assert.equal(tail.high[0].value, tailHigh, `缩到最近 30 根, 高点必须换成窗口内的 ${tailHigh}, 实际 ${tail.high[0].value}`)
  assert.equal(tail.low[0].value, tailLow, `缩到最近 30 根, 低点必须换成窗口内的 ${tailLow}, 实际 ${tail.low[0].value}`)
  assert.notEqual(tail.high[0].time, all.high[0].time, '高点圆点必须挪到新的那一根上')
})
