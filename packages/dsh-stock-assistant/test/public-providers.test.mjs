import test from 'node:test'
import assert from 'node:assert/strict'
import { createRegistry } from '../src/provider-registry.mjs'
import { tencent } from '../src/providers/tencent.mjs'
import { sina } from '../src/providers/sina.mjs'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { makeSecurity } from '../src/market-model.mjs'

// ---- Step 1.4: 东财 kline ----

const klineCtx = (bodies, log = []) => {
  let i = 0
  return { now: () => 100, signal: new AbortController().signal, usSymbols: new Map(), fetch: async url => { log.push(String(url)); const body = bodies[Math.min(i++, bodies.length - 1)]; return { ok: true, json: async () => typeof body === 'function' ? body(url) : body } } }
}
const KLINE_REQ = (market, code, period = '1d', limit = 250) => ({ providerInstanceId: 'em', securityId: `${market}:equity:${code}`, market, code, period, adjust: 'qfq', limit })
const CSV_OK = '2026-10-29,11.30,11.54,11.55,11.29,1993504,2283899682.66'

test('东财 secid 前缀多市场映射与美股动态归属', async () => {
  const log = []
  const ctx = klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 100 } }], log)
  await eastmoney.kline(KLINE_REQ('XHKG', '00700'), ctx)
  assert.ok(log[0].includes('secid=116.00700'))
  const ctx2 = klineCtx([{ data: { klines: [CSV_OK], preKPrice: '227.5', dktotal: 5000 } }], log)
  ctx2.usSymbols.set('US:AAPL', { mktNum: '105', jys: 'NASDAQ', at: 1 })
  await eastmoney.kline(KLINE_REQ('XNAS', 'AAPL'), ctx2)
  assert.ok(log.at(-1).includes('secid=105.AAPL'))
})

test('东财 kline CSV 列序 f52=open/f53=close 与 preKPrice 与源截断标志', async () => {
  const ctx = klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 100 } }])
  const result = await eastmoney.kline(KLINE_REQ('XSHG', '600519'), ctx)
  const c = result.candles[0]
  // 沪深成交量来源单位是手, 对外统一换算成股
  assert.deepEqual({ time: c.time, open: c.open, close: c.close, high: c.high, low: c.low, volume: c.volume }, { time: '2026-10-29', open: 11.30, close: 11.54, high: 11.55, low: 11.29, volume: 199350400 })
  assert.equal(result.preClose, 11.31)
  // dktotal(100) < limit(250): 数据不足请求量, complete=false(源截断)
  assert.equal(result.complete, false)
  const full = klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 250 } }])
  assert.equal((await eastmoney.kline(KLINE_REQ('XSHG', '600519'), full)).complete, true)
})

test('东财 kline klt 周期映射 101/102/103 与 lmt/fqt', async () => {
  const log = []
  const body = { data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 100 } }
  const ctx = klineCtx([body, body, body], log)
  await eastmoney.kline(KLINE_REQ('XSHE', '000001', '1d'), ctx)
  await eastmoney.kline(KLINE_REQ('XSHE', '000001', '1w'), ctx)
  await eastmoney.kline(KLINE_REQ('XSHE', '000001', '1M'), ctx)
  assert.ok(log[0].includes('klt=101&fqt=1&end=20500101&lmt=250'))
  assert.ok(log[1].includes('klt=102'))
  assert.ok(log[2].includes('klt=103'))
})

test('东财 kline 拒绝分时周期(分时已独立成能力)', async () => {
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XSHG', '600519', 'trend'), klineCtx([{}])), e => e.code === 'INVALID_PARAM')
})

test('东财 probe 按能力探各自端点: trend 走 trends2 而不是行情接口', async () => {
  const log = []
  const ctx = klineCtx([{ data: { trends: ['2026-10-30 09:30,11.53,11.53,11.53,11.53,11523,13286019.00,11.530'], preClose: 11.54 } }], log)
  const result = await eastmoney.probe({ capability: 'trend', market: 'XSHG', instrument: 'equity' }, ctx)
  assert.equal(result.status, 'ready')
  assert.equal(result.capability, 'trend', '返回的能力必须与探的能力一致, 否则上层会把冒充当就绪')
  assert.ok(log.some(url => /trends2/.test(url)), '分时探针必须打分时端点')
  const klog = []
  await eastmoney.probe({ capability: 'kline', market: 'XSHG', instrument: 'equity' }, klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 250 } }], klog))
  assert.ok(klog.some(url => /kline\/get/.test(url)))
})

test('东财 trend trends2 8列含avg与preClose', async () => {
  const ctx = klineCtx([{ data: { trends: ['2026-10-30 09:30,11.53,11.53,11.53,11.53,11523,13286019.00,11.530', '2026-10-30 09:31,11.54,11.54,11.54,11.54,8000,9200000.00,11.531'], preClose: 11.54 } }])
  const result = await eastmoney.trend(KLINE_REQ('XSHE', '000001', 'trend'), ctx)
  assert.equal(result.candles.length, 2)
  assert.deepEqual({ time: result.candles[0].time, avg: result.candles[0].avg, open: result.candles[0].open }, { time: '09:30', avg: 11.53, open: 11.53 })
  // 横轴时刻按市场时区(沪深/Asia/Shanghai)换算成 Unix 秒:09:30 → 01:30Z;缺 at 时客户端才有自造轴的回退
  assert.equal(result.candles[0].at, Date.UTC(2026, 9, 30, 1, 30) / 1000)
  assert.equal(result.candles[1].at, Date.UTC(2026, 9, 30, 1, 31) / 1000)
  // f56 是手: 沪深须按 100 股换算, 否则分时成交量比日K/详情小两个数量级
  assert.equal(result.candles[0].volume, 1152300)
  assert.equal(result.candles[1].volume, 800000)
  assert.equal(result.preClose, 11.54)
})

test('P2-64 东财 trend 美股同样按代码表兜底修正 secid', async () => {
  const log = []
  const suggestBody = { QuotationCodeTable: { Data: [{ Code: 'SPY', Name: '标普500 ETF', MktNum: '107', JYS: 'AMEX', QuoteID: '107.SPY', Classify: 'ETF' }] } }
  const trendOk = { data: { trends: ['2026-10-30 09:30,90.10,90.10,90.10,90.10,1000,9010.00,90.100'], preClose: 89.80 } }
  const bodies = [url => url.includes('trends2') ? { data: null } : suggestBody, url => url.includes('trends2') ? trendOk : suggestBody]
  const ctx = klineCtx(bodies, log)
  const result = await eastmoney.trend(KLINE_REQ('XNYS', 'SPY', 'trend'), ctx)
  assert.ok(log[0].includes('secid=106.SPY'), '先按纽约市场默认前缀试')
  assert.ok(log.some(url => url.includes('searchapi')), 'data:null 后查询代码表')
  assert.ok(log.at(-1).includes('secid=107.SPY'), '按同市场的 AMEX 前缀重试分时')
  assert.equal(result.candles.length, 1)
  assert.equal(ctx.usSymbols.get('US:SPY').mktNum, '107')
})

test('东财 kline 列数不足与乱序重复 BAD_PAYLOAD', async () => {
  const short = klineCtx([{ data: { klines: ['2026-10-29,11.30,11.54'], preKPrice: '11.31', dktotal: 10 } }])
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XSHG', '600519'), short), e => e.code === 'BAD_PAYLOAD')
  const dup = klineCtx([{ data: { klines: [CSV_OK, CSV_OK], preKPrice: '11.31', dktotal: 10 } }])
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XSHG', '600519'), dup), e => e.code === 'BAD_PAYLOAD')
  const unordered = klineCtx([{ data: { klines: ['2026-10-30,11.30,11.54,11.55,11.29,1,2', '2026-10-29,11.30,11.54,11.55,11.29,1,2'], preKPrice: '11.31', dktotal: 10 } }])
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XSHG', '600519'), unordered), e => e.code === 'BAD_PAYLOAD')
})

test('东财 kline 纽约市场默认 106 落空时按同市场前缀重试一次', async () => {
  const log = []
  const suggestBody = { QuotationCodeTable: { Data: [{ Code: 'SPY', Name: '标普500 ETF', MktNum: '107', JYS: 'AMEX', QuoteID: '107.SPY', Classify: 'ETF' }] } }
  const spyOk = { data: { market: 107, code: 'SPY', klines: ['2026-10-29,90.10,91.20,91.50,89.90,12345678,1123000000.00'], preKPrice: '89.80', dktotal: 3000 } }
  const bodies = [url => url.includes('push2his') ? { data: null } : suggestBody, url => url.includes('push2his') ? spyOk : suggestBody]
  const ctx = klineCtx(bodies, log)
  const result = await eastmoney.kline(KLINE_REQ('XNYS', 'SPY'), ctx)
  assert.ok(log[0].includes('secid=106.SPY'))
  assert.ok(log[1].includes('searchapi'))
  assert.ok(log[2].includes('secid=107.SPY'))
  assert.equal(result.candles[0].close, 91.20)
  assert.equal(ctx.usSymbols.get('US:SPY').mktNum, '107')
})

test('腾讯读 usSymbols 时拒绝其市场号与请求身份不符', async () => {
  const logs = []
  const ctx = tencentKlineCtx({}, logs)
  ctx.usSymbols.set('US:XYZ', { mktNum: '105', jys: 'NASDAQ', at: 100 })
  await assert.rejects(tencent.kline(KLINE_REQ('XNYS', 'XYZ'), ctx), { code: 'UNSUPPORTED_CAPABILITY' })
  assert.deepEqual(logs, [])
})

test('腾讯 K 线拒绝市场号 106 但 JYS 为 NASDAQ 的矛盾映射', async () => {
  const logs = []
  const ctx = tencentKlineCtx({}, logs)
  ctx.usSymbols.set('US:XYZ', { mktNum: '106', jys: 'NASDAQ', at: 100 })
  await assert.rejects(tencent.kline(KLINE_REQ('XNYS', 'XYZ'), ctx), { code: 'UNSUPPORTED_CAPABILITY' })
  assert.deepEqual(logs, [])
})

test('东财 kline 美股二次失败 NO_DATA 而非死循环', async () => {
  const suggestBody = { QuotationCodeTable: { Data: [{ Code: 'XX', Name: '证券 XX', MktNum: '105', QuoteID: '105.XX', Classify: 'UsStock' }] } }
  const ctx = klineCtx([url => url.includes('push2his') ? { data: null } : suggestBody])
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XNAS', 'XX'), ctx), e => e.code === 'NO_DATA')
})

test('东财 kline 非美股 data:null 直接 NO_DATA', async () => {
  const ctx = klineCtx([{ data: null }])
  await assert.rejects(() => eastmoney.kline(KLINE_REQ('XSHG', '600519'), ctx), e => e.code === 'NO_DATA')
})

// ---- Step 1.5: 腾讯 kline 备源 ----

const tencentKlineCtx = (body, log = []) => ({ now: () => 100, signal: new AbortController().signal, usSymbols: new Map(), fetch: async url => { log.push(String(url)); return { ok: true, json: async () => body } } })

test('腾讯 kline 三市场 symbol 映射与 param 形态与 preClose 索引', async () => {
  const log = []
  const body = { data: { sz000001: { qfqday: [['2026-10-29', '11.30', '11.54', '11.55', '11.29', '1993504']], qt: { sz000001: ['51', '平安银行', '000001', '11.64', '11.54', '11.30'] } } } }
  const ctx = tencentKlineCtx(body, log)
  const result = await tencent.kline(KLINE_REQ('XSHE', '000001'), ctx)
  assert.ok(log[0].includes('param=sz000001,day,,,250,qfq'))
  assert.deepEqual(result.candles[0], { time: '2026-10-29', open: 11.30, close: 11.54, high: 11.55, low: 11.29, volume: 199350400 })
  assert.equal(result.preClose, 11.54, 'qt[4]=昨收(实测定案)')
  const hk = tencentKlineCtx({ data: { hk00700: { qfqday: [['2026-10-29', '380', '385', '386', '379', '10000000']] } } }, log)
  await tencent.kline(KLINE_REQ('XHKG', '00700'), hk)
  assert.ok(log.at(-1).includes('param=hk00700,day'))
  const week = tencentKlineCtx({ data: { sz000001: { qfqweek: [['2026-10-25', '11', '11.5', '11.6', '10.9', '900000']] } } }, log)
  await tencent.kline(KLINE_REQ('XSHE', '000001', '1w'), week)
  assert.ok(log.at(-1).includes('param=sz000001,week'))
})

test('腾讯 kline 键名漂移兜底(只给 qfqweek 键)', async () => {
  const ctx = tencentKlineCtx({ data: { sh600519: { qfqweek: [['2026-10-25', '1370', '1392', '1396', '1362', '23651']] } } })
  const result = await tencent.kline(KLINE_REQ('XSHG', '600519', '1w'), ctx)
  assert.equal(result.candles[0].close, 1392)
})

test('腾讯能力矩阵含分时, 畸形周期与乱序行仍拒绝', async () => {
  assert.equal(tencent.descriptor.capabilities.includes('trend'), true, '东财不可用时分时要能落到腾讯')
  // 能力矩阵是闸门, 适配器自身也要挡住: 带 undefined 周期的畸形上游请求比本地报错难排查
  await assert.rejects(() => tencent.kline(KLINE_REQ('XSHG', '600519', 'trend'), tencentKlineCtx({})), e => e.code === 'INVALID_PARAM')
  const ctx = tencentKlineCtx({ data: { sz000001: { day: [['2026-10-29', '11.30', '11.54', '11.55', '11.29', '1993504'], ['2026-10-28', '11', '11', '11', '11', '1']] } } })
  await assert.rejects(() => tencent.kline(KLINE_REQ('XSHE', '000001'), ctx), e => e.code === 'BAD_PAYLOAD')
})

test('腾讯 kline 美股无映射拒绝 含提示文案', async () => {
  await assert.rejects(() => tencent.kline(KLINE_REQ('XNAS', 'AAPL'), tencentKlineCtx({})), e => { assert.equal(e.code, 'UNSUPPORTED_CAPABILITY'); assert.match(e.message, /代码映射/); return true })
})

test('腾讯 kline 美股 JYS 映射 suffix 正确拼入', async () => {
  const log = []
  const ctx = tencentKlineCtx({ data: { 'usAAPL.OQ': { qfqday: [['2026-10-29', '255', '258', '259', '254', '50000000']] } } }, log)
  ctx.usSymbols.set('US:AAPL', { mktNum: '105', jys: 'NASDAQ', at: 1 })
  const result = await tencent.kline(KLINE_REQ('XNAS', 'AAPL'), ctx)
  assert.ok(log[0].includes('param=usAAPL.OQ,day'))
  assert.equal(result.candles[0].close, 258)
  const nyse = tencentKlineCtx({ data: { 'usBABA.N': { qfqday: [['2026-10-29', '90', '91', '92', '89', '12000000']] } } }, log)
  nyse.usSymbols.set('US:BABA', { mktNum: '106', jys: 'NYSE', at: 1 })
  await tencent.kline(KLINE_REQ('XNYS', 'BABA'), nyse)
  assert.ok(log.at(-1).includes('param=usBABA.N,day'))
  // AMEX: 腾讯 .A 形态返回空数据(实测), 走裸代码兜底
  const amex = tencentKlineCtx({ data: { usSPY: { qfqday: [['2026-10-29', '765', '769', '770', '764', '70000000']] } } }, log)
  amex.usSymbols.set('US:SPY', { mktNum: '107', jys: 'AMEX', at: 1 })
  await tencent.kline(KLINE_REQ('XNYS', 'SPY'), amex)
  assert.ok(log.at(-1).includes('param=usSPY,day'))
})

// ---- 分时备源: 东财推不动时落到腾讯 ----

const tencentTrendCtx = body => ({ now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => body }) })
const TREND_REQ = { providerInstanceId: 'tc', securityId: 'XSHG:equity:600519', market: 'XSHG', code: '600519' }

test('腾讯分时: 时刻/量换算/昨收, 畸形行丢弃', async () => {
  const body = { code: 0, data: { sh600519: { data: { date: '20261116', data: ['0930 1426.30 189 26957070.00', '0931 1431.37 998 142677800.25', '0932 12.0.0 10 100'] }, qt: { sh600519: ['1', '贵州茅台', '600519', '1453.90', '1435.26'] } } } }
  const result = await tencent.trend(TREND_REQ, tencentTrendCtx(body))
  assert.equal(result.candles.length, 2, '解析不出价格的那行丢掉, 不画假点')
  assert.equal(result.candles[0].time, '09:30')
  assert.equal(result.candles[0].close, 1426.3)
  assert.deepEqual([result.candles[0].open, result.candles[0].high, result.candles[0].low], [1426.3, 1426.3, 1426.3], '分时没有开高低, 填成同一价')
  assert.equal(result.candles[0].volume, 18900, '首根就是首分钟量, 手 → 股, 与日K/详情同口径')
  assert.equal(result.candles[0].amount, 26957070)
  // 来源第 3、4 列是当日累计量/额: 第二根必须是区间增量, 不是累计值
  assert.equal(result.candles[1].volume, (998 - 189) * 100, '累计量差分成分钟量')
  assert.equal(result.candles[1].amount, 142677800.25 - 26957070, '累计额差分成分钟额')
  assert.equal(result.candles[0].at, Math.floor(Date.parse('2026-11-16T01:30:00Z') / 1000), '北京时间换算成 Unix 秒')
  assert.equal(result.preClose, 1435.26, 'qt[4]=昨收')
})

test('腾讯分时: 分钟量之和等于当日总量', async () => {
  // 真实形状: 末条累计量等于当日成交量, 逐分钟差分后求和必须还原它
  const rows = ['0930 1470.00 555 81585000.00', '0931 1468.20 1775 260000000.00', '0932 1465.00 2294 341000000.00']
  const body = { code: 0, data: { sh600519: { data: { date: '20261126', data: rows }, qt: { sh600519: ['1', '贵州茅台', '600519', '1470.00', '1460.00'] } } } }
  const result = await tencent.trend(TREND_REQ, tencentTrendCtx(body))
  assert.deepEqual(result.candles.map(c => c.volume), [55500, 122000, 51900])
  assert.equal(result.candles.reduce((sum, c) => sum + c.volume, 0), 229400, '差分后求和等于末条累计量')
  assert.ok(result.candles.every(c => c.volume >= 0), '累计值回退时不出负量')
})

test('腾讯分时不覆盖美股', async () => {
  await assert.rejects(() => tencent.trend({ ...TREND_REQ, market: 'XNAS', code: 'AAPL' }, tencentTrendCtx({})), error => error.code === 'UNSUPPORTED_CAPABILITY')
})

test('腾讯分时空数据 NO_DATA', async () => {
  await assert.rejects(() => tencent.trend(TREND_REQ, tencentTrendCtx({ code: 0, data: { sh600519: { data: { date: '20261116', data: [] } } } })), error => error.code === 'NO_DATA')
})

const security = makeSecurity('XSHG', '600519', '贵州茅台')
const req = { providerInstanceId: 'web-one', securities: [security], market: 'XSHG' }
const gbkCtx = body => ({ now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(body).buffer }) })
const jsonCtx = body => ({ now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => body }) })
test('腾讯适配器按~列位解析GBK响应并保留快照时间', async () => {
  const f = Array.from({ length: 88 }, (_, i) => '')
  f[1] = '贵州茅台'; f[3] = '1369.51'; f[4] = '1354.00'; f[5] = '1363.00'; f[30] = '20261030110000'; f[33] = '1376.00'; f[34] = '1352.98'; f[36] = '23651'; f[37] = '323408'
  // 真实多字节GB2312字节流:GBK编码的"贵州茅台"作为字段1,其余~分隔字段保持列位。
  const gbkName = Buffer.from([0xB9, 0xF3, 0xD6, 0xDD, 0xC3, 0xA9, 0xCC, 0xA8])
  const frame = Buffer.concat([Buffer.from('v_sh600519="~'), gbkName, Buffer.from('~' + f.slice(2).join('~') + '";')])
  const result = await tencent.quotes(req, { now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, arrayBuffer: async () => frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) }) })
  assert.equal(result.items[0].securityId, security.id)
  assert.equal(result.items[0].last, '1369.51')
  assert.equal(result.items[0].previousClose, '1354.00')
  assert.equal(result.items[0].quoteAt, '2026-10-30T03:00:00.000Z')
  assert.equal(result.items[0].volume, '2365100')
  assert.equal(result.items[0].delayKind, 'unknown')
})
test('新浪适配器按逗号列位解析且缺行记NO_DATA', async () => {
  const f = Array.from({ length: 34 }, (_, i) => '')
  f[0] = '贵州茅台'; f[1] = '1363.000'; f[2] = '1354.000'; f[3] = '1369.510'; f[4] = '1376.000'; f[5] = '1352.980'; f[8] = '2365407'; f[9] = '3234488592'; f[30] = '2026-10-30'; f[31] = '11:00:01'
  const other = makeSecurity('XSHG', '601318', '中国平安')
  const result = await sina.quotes({ ...req, securities: [security, other] }, gbkCtx(`var hq_str_sh600519="${f.join(',')}";`))
  assert.equal(result.items[0].last, '1369.51')
  assert.equal(result.items[0].changePct, '1.15')
  assert.equal(result.items[0].quoteAt, '2026-10-30T03:00:01.000Z')
  assert.deepEqual(result.errors.map(e => e.securityId), [other.id])
})
test('东财适配器解析JSON diff结构且停牌"-"不伪造价格', async () => {
  const result = await eastmoney.quotes(req, jsonCtx({ data: { diff: [{ f2: 1369.51, f5: 23654, f6: 3234488592, f12: '600519', f13: 1, f14: '贵州茅台', f15: 1376, f16: 1352.98, f17: 1363, f18: 1354, f124: 1793329204 }] } }))
  assert.equal(result.items[0].last, '1369.51')
  assert.equal(result.items[0].previousClose, '1354.00')
  assert.equal(result.items[0].quoteAt, new Date(1793329204 * 1000).toISOString())
  const halted = await eastmoney.quotes(req, jsonCtx({ data: { diff: [{ f2: '-', f5: '-', f6: '-', f12: '600519', f13: 1, f15: '-', f16: '-', f17: '-', f18: 1354, f124: 1793329204 }] } }))
  assert.equal(halted.items[0].last, null)
  assert.equal(halted.items[0].change, null)
})
test('东财目录分页合并、市场过滤与身份冲突拒绝', async () => {
  const requests = []
  const ctx = { now: () => 100, signal: new AbortController().signal, fetch: async url => {
    requests.push(url)
    const page = Number(/pn=(\d+)/.exec(url)[1])
    const rows = page === 1 ? [{ f12: '600519', f13: 1, f14: '贵州茅台' }, { f12: '688981', f13: 1, f14: '中芯国际' }] : [{ f12: '000001', f13: 0, f14: '深市混入' }]
    return { ok: true, json: async () => ({ data: { total: 2, diff: rows } }) }
  } }
  const result = await eastmoney.catalog({ providerInstanceId: 'em', market: 'XSHG' }, ctx)
  assert.equal(requests.length, 1)
  assert.deepEqual(result.items.map(i => i.code), ['600519', '688981'])
  assert.equal(result.complete, true)
  const conflict = { now: () => 0, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => ({ data: { total: 2, diff: [{ f12: '600519', f13: 1, f14: '重复' }, { f12: '600519', f13: 1, f14: '再次' }] } }) }) }
  await assert.rejects(eastmoney.catalog({ providerInstanceId: 'em', market: 'XSHG' }, conflict), e => e.code === 'BAD_PAYLOAD')
})
// 固件必须是真实响应的形状: 东财 suggest 的 Classify 按市场给 HK/JPX/KRX/LSE, 不是 *Stock
const REAL_SUGGEST_ROWS = [
  { Code: '600519', Name: '贵州茅台', PinYin: 'GZMT', MktNum: '1', Classify: 'AStock', SecurityTypeName: '沪A' },
  { Code: '00700', Name: '腾讯控股', MktNum: '116', Classify: 'HK', SecurityTypeName: '港股' },
  { Code: '000001', Name: '平安银行', PinYin: 'PAYH', MktNum: '0', Classify: 'AStock', SecurityTypeName: '深A' },
  { Code: '7203', Name: '丰田汽车', MktNum: '176', Classify: 'JPX', SecurityTypeName: '日股' },
  { Code: '005930', Name: '三星电子', MktNum: '177', Classify: 'KRX', SecurityTypeName: '韩股' },
  { Code: 'SHEL', Name: '壳牌', MktNum: '155', Classify: 'LSE', SecurityTypeName: '英股' },
  { Code: '19NY', Name: 'SHELL INTERNATIONAL FINANCE B.V', MktNum: '155', Classify: 'LSE', SecurityTypeName: '债券' },
  { Code: '510300', Name: '沪深300ETF', MktNum: '1', Classify: 'ETF', SecurityTypeName: '沪ETF' },
  { Code: '159915', Name: '创业板ETF联接', MktNum: '0', Classify: 'Fund', SecurityTypeName: '深基金' },
  { Code: '830799', Name: '艾融软件', MktNum: '0', Classify: 'NEEQ', SecurityTypeName: '三板' },
  { Code: 'SPX', Name: '标普500指数', MktNum: '105', Classify: 'UsStock', SecurityTypeName: '指数' },
  { Code: '03173', Name: '腾讯法兴权证', MktNum: '116', Classify: 'HK', SecurityTypeName: '权证' },
]
test('东财搜索联想过滤跨市场行', async () => {
  const ctx = { now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => ({ QuotationCodeTable: { Data: REAL_SUGGEST_ROWS } }) }) }
  const result = await eastmoney.search({ providerInstanceId: 'em', market: 'XSHG', q: 'gzmt', limit: 10 }, ctx)
  assert.ok(result.items.some(i => i.code === '600519'))
  assert.ok(!result.items.some(i => ['00700', '7203', '005930', 'SHEL', '19NY'].includes(i.code)), '只保留本市场股票')
  assert.equal(result.items.find(i => i.code === '600519').cnspell, 'gzmt')
})
test('东财搜索按真实 Classify 命中港股/日韩英, 不把债券当股票', async () => {
  const ctx = { now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => ({ QuotationCodeTable: { Data: REAL_SUGGEST_ROWS } }) }) }
  for (const [market, code] of [['XHKG', '00700'], ['XJPX', '7203'], ['XKRX', '005930'], ['XLON', 'SHEL']]) {
    const result = await eastmoney.search({ providerInstanceId: 'em', market, q: code, limit: 10 }, ctx)
    assert.deepEqual(result.items.map(i => i.code), [code], `${market} 搜索必须命中该市场股票`)
  }
  const lse = await eastmoney.search({ providerInstanceId: 'em', market: 'XLON', q: 'SHELL', limit: 10 }, ctx)
  assert.ok(!lse.items.some(i => i.code === '19NY'), '英股债券不能混进股票候选')
})
test('东财搜索排除基金/三板/指数/权证, 保留 ETF', async () => {
  const ctx = { now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok: true, json: async () => ({ QuotationCodeTable: { Data: REAL_SUGGEST_ROWS } }) }) }
  for (const [market, code] of [['XSHE', '159915'], ['XSHE', '830799'], ['XNAS', 'SPX'], ['XHKG', '03173']]) {
    const result = await eastmoney.search({ providerInstanceId: 'em', market, q: code, limit: 10 }, ctx)
    assert.ok(!result.items.some(item => item.code === code), `${code} 不是股票，不能进入候选`)
  }
  const etf = await eastmoney.search({ providerInstanceId: 'em', market: 'XSHG', q: '510300', limit: 10 }, ctx)
  assert.ok(etf.items.some(item => item.code === '510300'), 'ETF 仍可搜索')
})
test('新浪目录过滤跨市场行，并将含无法核验身份的批次标为不完整', async () => {
  const requests = []
  const row = (code, symbol, name) => ({ code, symbol, name })
  const ctx = { now: () => 100, signal: new AbortController().signal, pauseForNextPage: async () => {}, fetch: async url => {
    requests.push(url)
    if (!/node=sh_a/.test(url)) return { ok: true, json: async () => [] }
    if (url.includes('.getHQNodeStockCount?')) return { ok: true, json: async () => '2' }
    const page = Number(/page=(\d+)/.exec(url)[1])
    const rows = page === 1 ? [row('600001', 'sh600001', '沪市甲'), row('000001', 'sz000001', '深市混入')] : []
    return { ok: true, json: async () => rows }
  } }
  const result = await sina.catalog({ providerInstanceId: 'sn', market: 'XSHG' }, ctx)
  assert.deepEqual(requests.map(url => new URL(url).searchParams.get('page')), [null, '1'])
  assert.deepEqual(result.items.map(i => i.code), ['600001'])
  assert.equal(result.complete, false)
  const full = { ...ctx, fetch: async url => ({ ok: true, json: async () => url.includes('.getHQNodeStockCount?') ? '2' : [row('600001', 'sh600001', '甲'), row('600001', 'sh600001', '重复')] }) }
  await assert.rejects(sina.catalog({ providerInstanceId: 'sn', market: 'XSHG' }, full), { code: 'BAD_PAYLOAD', message: '目录身份冲突' })
})
test('免凭据实例跳过Host环境检查但必须声明保守预算', async () => {
  const { parseConfiguration } = await import('../src/schemas.mjs')
  const base = { id: 'em-one', adapterId: 'eastmoney', enabled: true, credentialRef: null, quotaGroup: 'free', budget: { requestsPerMinute: 60, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits: {} } }
  assert.doesNotThrow(() => parseConfiguration({ providers: [base], routes: [] }))
  assert.throws(() => parseConfiguration({ providers: [{ ...base, budget: { ...base.budget, requestsPerMinute: null } }], routes: [] }))
  const { createExecutor } = await import('../src/executor.mjs')
  const { createBudget } = await import('../src/budget.mjs')
  let reached = false
  const registry = createRegistry([{ descriptor: { ...eastmoney.descriptor, capabilities: ['quotes'] }, probe() {}, async quotes(request, ctx) { await ctx.fetch('http://fixture'); reached = true; return { items: [] } } }])
  const executor = createExecutor({ registry, budget: createBudget(), env: {}, fetch: async () => ({}) })
  await executor.run(base, 'quotes', {})
  assert.equal(reached, true)
  executor.dispose()
})
test('三个公开适配器合同完整且网络错误归NETWORK', async () => {
  const registry = createRegistry([tencent, sina])
  for (const adapter of [tencent, sina]) {
    assert.doesNotThrow(() => registry.validate({ adapterId: adapter.descriptor.adapterId }, { capability: 'quotes', market: 'XSHG', instrument: 'equity' }))
    assert.throws(() => registry.validate({ adapterId: adapter.descriptor.adapterId }, { capability: 'calendar', market: 'XSHG', instrument: 'equity' }), e => e.code === 'UNSUPPORTED_CAPABILITY')
  }
  assert.doesNotThrow(() => registry.validate({ adapterId: 'sina' }, { capability: 'catalog', market: 'XSHE', instrument: 'equity' }))
  // 能力级市场: 新浪目录只覆盖沪深, 港股目录不许被配到它头上(否则运行期才炸)
  assert.throws(() => registry.validate({ adapterId: 'sina' }, { capability: 'catalog', market: 'XHKG', instrument: 'equity' }), e => e.code === 'UNSUPPORTED_CAPABILITY')
  assert.doesNotThrow(() => registry.validate({ adapterId: 'sina' }, { capability: 'quotes', market: 'XHKG', instrument: 'equity' }), '行情仍覆盖港股')
  await assert.rejects(sina.catalog({ market: 'XHKG', providerInstanceId: 'sina' }, { now: () => 0, signal: new AbortController().signal, fetch: async () => ({}) }), e => e.code === 'UNSUPPORTED_CAPABILITY')
  const emRegistry = createRegistry([eastmoney])
  assert.doesNotThrow(() => emRegistry.validate({ adapterId: 'eastmoney' }, { capability: 'quotes', market: 'XSHG', instrument: 'equity' }))
  assert.doesNotThrow(() => emRegistry.validate({ adapterId: 'eastmoney' }, { capability: 'catalog', market: 'XSHE', instrument: 'equity' }))
  assert.doesNotThrow(() => emRegistry.validate({ adapterId: 'eastmoney' }, { capability: 'search', market: 'XSHE', instrument: 'equity' }))
  assert.throws(() => emRegistry.validate({ adapterId: 'eastmoney' }, { capability: 'calendar', market: 'XSHG', instrument: 'equity' }), e => e.code === 'UNSUPPORTED_CAPABILITY')
  const brokenCtx = { now: () => 0, signal: new AbortController().signal, fetch: async () => { throw Error('offline') } }
  await assert.rejects(tencent.quotes(req, brokenCtx), e => e.code === 'NETWORK')
  await assert.rejects(sina.quotes(req, brokenCtx), e => e.code === 'NETWORK')
  await assert.rejects(eastmoney.quotes(req, brokenCtx), e => e.code === 'NETWORK')
})

// ---- Step 4.1/4.3: 东财港美 quotes 解析与 search 放宽 ----

const CHALLENGE_HTML = '<html><head><title>安全验证</title></head><body><div class="slide">请拖动滑块完成验证</div></body></html>'
const htmlCtx = (ok = true) => ({ now: () => 100, signal: new AbortController().signal, fetch: async () => ({ ok, clone: () => ({ text: async () => CHALLENGE_HTML }), json: async () => { throw SyntaxError('Unexpected token <') } }) })

test('东财被风控时给出人机验证提示, 而不是含混的响应格式错误', async () => {
  await assert.rejects(eastmoney.quotes(req, htmlCtx()), e => e.code === 'CHALLENGE' && e.message.includes('www.eastmoney.com'), '200 的滑块验证页')
  await assert.rejects(eastmoney.quotes(req, htmlCtx(false)), e => e.code === 'CHALLENGE', '403 的滑块验证页')
  // 正常 JSON 响应不能被 HTML 嗅探误判
  const ok = await eastmoney.quotes(req, jsonCtx({ data: { diff: [{ f2: 1369.51, f5: 1, f6: 1, f12: '600519', f13: 1, f15: 1376, f16: 1352.98, f17: 1363, f18: 1354, f124: 1793329204 }] } }))
  assert.equal(ok.items[0].last, '1369.51')
})

test('东财 quotes 港美市场解析与币种派生', async () => {
  const hkCtx = { now: () => 100, signal: new AbortController().signal, usSymbols: new Map(), fetch: async () => ({ ok: true, json: async () => ({ data: { diff: [{ f2: 385.2, f12: '00700', f13: 116, f14: '腾讯控股', f15: 386, f16: 380, f17: 382.4, f18: 380, f5: 12345678, f6: 4712345678.9, f124: 1761816000 }] } }) }) }
  const hk = await eastmoney.quotes({ providerInstanceId: 'em', securities: [{ id: 'XHKG:equity:00700', exchange: 'XHKG', code: '00700' }] }, hkCtx)
  assert.equal(hk.items[0].last, '385.20')
  assert.match(hk.items[0].amountUnit ?? hk.items[0].amount?.unit, /HKD/)
  const usCtx = { now: () => 100, signal: new AbortController().signal, usSymbols: new Map(), fetch: async () => ({ ok: true, json: async () => ({ data: { diff: [{ f2: 348.91, f12: 'AAPL', f13: 105, f14: '苹果', f17: 347, f18: 345.2, f5: 50000000, f6: 17000000000, f124: 1761816000 }] } }) }) }
  const us = await eastmoney.quotes({ providerInstanceId: 'em', securities: [{ id: 'XNAS:equity:AAPL', exchange: 'XNAS', code: 'AAPL' }] }, usCtx)
  assert.equal(us.items[0].last, '348.91')
  assert.match(us.items[0].amountUnit ?? us.items[0].amount?.unit, /USD/)
})

test('东财 search 放宽至港美并写 usSymbols', async () => {
  const usSymbols = new Map()
  const ctx = { now: () => 100, signal: new AbortController().signal, usSymbols, fetch: async () => ({ ok: true, json: async () => ({ QuotationCodeTable: { Data: [
    { Code: '600519', Name: '贵州茅台', MktNum: '1', JYS: 'SSE', QuoteID: '1.600519', Classify: 'AStock', PinYin: 'gzmt' },
    { Code: '00700', Name: '腾讯控股', MktNum: '116', JYS: 'HKEX', QuoteID: '116.00700', Classify: 'HK', PinYin: 'txkg' },
    { Code: 'AAPL', Name: '苹果', MktNum: '105', JYS: 'NASDAQ', QuoteID: '105.AAPL', Classify: 'UsStock', PinYin: 'apple' },
  ] } }) }) }
  const cn = await eastmoney.search({ providerInstanceId: 'em', q: '贵州茅台', market: 'XSHG', limit: 10 }, ctx)
  assert.equal(cn.items.length, 1); assert.equal(cn.items[0].code, '600519')
  const hk = await eastmoney.search({ providerInstanceId: 'em', q: '腾讯', market: 'XHKG', limit: 10 }, ctx)
  assert.equal(hk.items.length, 1); assert.equal(hk.items[0].code, '00700'); assert.equal(hk.items[0].currency, 'HKD')
  const us = await eastmoney.search({ providerInstanceId: 'em', q: '苹果', market: 'XNAS', limit: 10 }, ctx)
  assert.equal(us.items.length, 1); assert.equal(us.items[0].code, 'AAPL'); assert.equal(us.items[0].currency, 'USD')
  assert.equal(usSymbols.get('US:AAPL')?.mktNum, '105', '美股候选写 usSymbols')
})

test('ctx.endpoints 覆盖端点(反代场景): 东财kline与腾讯kline', async () => {
  const log = []
  const ctx = { ...klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 100 } }], log), endpoints: { kline: 'https://proxy.corp/em/kline' } }
  await eastmoney.kline(KLINE_REQ('XSHG', '000001'), ctx)
  assert.match(log[0], /^https:\/\/proxy\.corp\/em\/kline\?/, '东财 kline 走覆盖端点')
  const tlog = []
  const tctx = { now: () => 100, signal: new AbortController().signal, fetch: async url => { tlog.push(String(url)); return { ok: true, json: async () => ({ data: { sz000001: { qfqday: [['2026-10-29', '11.30', '11.54', '11.55', '11.29', '1993504']] } } }) } }, endpoints: { kline: 'https://proxy.corp/tx/kline' } }
  await tencent.kline({ providerInstanceId: 'tx', securityId: 'XSHE:equity:000001', market: 'XSHE', code: '000001', period: '1d', adjust: 'qfq', limit: 20 }, tctx)
  assert.match(tlog[0], /^https:\/\/proxy\.corp\/tx\/kline\?param=/, '腾讯 kline 走覆盖端点')
})

test('未配置 endpoints 时用官方默认端点(回归)', async () => {
  const log = []
  const ctx = klineCtx([{ data: { klines: [CSV_OK], preKPrice: '11.31', dktotal: 100 } }], log)
  await eastmoney.kline(KLINE_REQ('XSHG', '000001'), ctx)
  assert.match(log[0], /^https:\/\/push2his\.eastmoney\.com\//, '默认端点不变')
})

// ---- 美股 secid 前缀: 交易所静态前缀优先, 不依赖搜索缓存 ----

const US_QUOTE_ROW = (code, mktNum) => ({ f2: 1094.5, f12: code, f13: Number(mktNum), f14: '阿里巴巴', f15: 1096.9, f16: 1064.4, f17: 1080.7, f18: 1080.7, f5: 1000, f6: 2000, f124: 1761816000 })
const quotCtx = (resolve, log = []) => ({ now: () => 100, signal: new AbortController().signal, usSymbols: new Map(), fetch: async url => { log.push(String(url)); return { ok: true, json: async () => resolve(String(url)) } } })

test('东财 quotes 美股按交易所静态前缀取 secid, 缓存为空也能取到报价', async () => {
  const log = []
  // 缓存为空(进程重启后状态): 纽约所必须直接走 106, 而不是退化成纳斯达克 105
  const ctx = quotCtx(url => url.includes('106.BABA') ? { data: { diff: [US_QUOTE_ROW('BABA', 106)] } } : { data: null }, log)
  const result = await eastmoney.quotes({ providerInstanceId: 'em', securities: [{ id: 'XNYS:equity:BABA', exchange: 'XNYS', code: 'BABA' }] }, ctx)
  assert.match(log[0], /secids=106\.BABA/, '纽约所静态前缀命中')
  assert.equal(log.length, 1, '首轮命中不产生兜底请求')
  assert.equal(result.items[0].last, '1094.50')
  assert.equal(result.errors.length, 0)
})

test('东财 quotes 美股首轮落空时补发剩余市场号(纽约所 106/107 二义)', async () => {
  const log = []
  // 交易所标为纽约所但实际挂牌 107: 静态前缀 106 落空, 兜底必须能捞回来
  const ctx = quotCtx(url => url.includes('107.SPY') ? { data: { diff: [US_QUOTE_ROW('SPY', 107)] } } : { data: null }, log)
  const result = await eastmoney.quotes({ providerInstanceId: 'em', securities: [makeSecurity('XNYS', 'SPY', '标普500 ETF')] }, ctx)
  assert.deepEqual(log.map(url => new URL(url).searchParams.get('secids')), ['106.SPY', '107.SPY'])
  assert.equal(result.items[0].last, '1094.50')
  assert.equal(result.errors.length, 0)
})

test('东财 quotes 非美股落空不追加兜底请求', async () => {
  const log = []
  const ctx = quotCtx(() => ({ data: null }), log)
  const result = await eastmoney.quotes({ providerInstanceId: 'em', securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] }, ctx)
  assert.equal(log.length, 1, '非美股无前缀候选, 只发一次')
  assert.equal(result.errors[0].code, 'NO_DATA')
})

test('东财 quotes 多只美股混装时兜底只补落空的那几只', async () => {
  const log = []
  const ctx = quotCtx(url => url.includes('105.AAPL') ? { data: { diff: [US_QUOTE_ROW('AAPL', 105)] } } : { data: null }, log)
  const result = await eastmoney.quotes({ providerInstanceId: 'em', securities: [
    { id: 'XNAS:equity:AAPL', exchange: 'XNAS', code: 'AAPL' },
    { id: 'XNYS:equity:BABA', exchange: 'XNYS', code: 'BABA' },
  ] }, ctx)
  assert.match(log[0], /105\.AAPL/, '首轮含全部证券')
  assert.match(log[0], /106\.BABA/, '首轮含全部证券')
  assert.equal(new URL(log[1]).searchParams.get('secids'), '107.BABA', '只补未命中的同市场候选')
  assert.equal(result.items.length, 1)
  assert.equal(result.errors[0].securityId, 'XNYS:equity:BABA')
})
