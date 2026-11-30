import test from 'node:test'
import assert from 'node:assert/strict'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { sina } from '../src/providers/sina.mjs'
import { makeSecurity } from '../src/market-model.mjs'

function context(handler) {
  const calls = [], pauses = []
  const ctx = {
    now: () => 100,
    signal: new AbortController().signal,
    usSymbols: new Map(),
    pauseForNextPage: async ms => { pauses.push([calls.length, ms]) },
    fetch: async url => {
      const parsed = new URL(url)
      calls.push(parsed)
      const body = handler(parsed, calls.length)
      return body instanceof Response ? body : Response.json(body)
    },
  }
  return { ctx, calls, pauses }
}

const sh = makeSecurity('XSHG', '600519', '贵州茅台')
const quotesRequest = (...securities) => ({ providerInstanceId: 'em', securities })
const emQuote = (code = '600519', market = 1) => ({ f12: code, f13: market, f2: '4.755', f18: '4.7', f124: 1761816000 })
const sinaRow = code => ({ code, symbol: `sh${code}`, name: `证券${code}` })
const isSinaCount = url => url.pathname.endsWith('.getHQNodeStockCount')
const catalogRequest = { providerInstanceId: 'catalog', market: 'XSHG' }

for (const [name, diff] of [['数组', [emQuote()]], ['数值键对象', { 0: emQuote() }]]) {
  test(`东财报价支持 ${name} diff`, async () => {
    const { ctx } = context(() => ({ rc: 0, data: { diff } }))
    const result = await eastmoney.quotes(quotesRequest(sh), ctx)
    assert.equal(result.items[0]?.last, '4.76')
    assert.deepEqual(result.errors, [])
  })
}

for (const data of [null, { diff: [] }, { diff: {} }]) {
  test(`东财合法空报价保留逐证券 NO_DATA (${JSON.stringify(data)})`, async () => {
    const { ctx } = context(() => ({ rc: 0, data }))
    const result = await eastmoney.quotes(quotesRequest(sh), ctx)
    assert.deepEqual(result.items, [])
    assert.equal(result.errors[0].code, 'NO_DATA')
  })
}

for (const [label, body] of [
  ['缺 data', { rc: 0 }], ['data 为数组', { rc: 0, data: [] }],
  ['diff 缺失', { rc: 0, data: {} }], ['diff 为字符串', { rc: 0, data: { diff: 'invalid' } }],
  ['diff 含非数值键', { rc: 0, data: { diff: { 0: emQuote(), bad: emQuote() } } }],
  ['diff 全部缺身份', { rc: 0, data: { diff: [null, { f2: 10 }] } }],
  ['rc 类型错误', { rc: null, data: { diff: [emQuote()] } }],
]) {
  test(`东财非法报价结构报 BAD_PAYLOAD (${label})`, async () => {
    const { ctx } = context(() => body)
    await assert.rejects(eastmoney.quotes(quotesRequest(sh), ctx), { code: 'BAD_PAYLOAD' })
  })
}

test('东财报价 rc 非零时，拒绝仍带有行情的异常响应', async () => {
  const { ctx } = context(() => ({ rc: 102, data: { diff: [emQuote()] } }))
  await assert.rejects(eastmoney.quotes(quotesRequest(sh), ctx), { code: 'NETWORK', retryable: true })
})

test('东财目录对 total 尚未满足的提前空页返回部分批次', async () => {
  const { ctx, calls } = context((url) => ({ rc: 0, data: { total: 101, diff: url.searchParams.get('pn') === '1' ? [{ f12: '600519', f13: 1, f14: '贵州茅台' }] : [] } }))
  const result = await eastmoney.catalog(catalogRequest, ctx)
  assert.deepEqual(calls.map(url => url.searchParams.get('pn')), ['1', '2'])
  assert.deepEqual(result.items.map(item => item.code), ['600519'])
  assert.equal(result.complete, false)
})

test('东财目录按实际收集数核对 total，短页能够拼成完整目录', async () => {
  const { ctx, calls, pauses } = context((url) => ({ rc: 0, data: { total: 2, diff: url.searchParams.get('pn') === '1' ? [{ f12: '600519', f13: 1, f14: '贵州茅台' }] : [{ f12: '688981', f13: 1, f14: '中芯国际' }] } }))
  const result = await eastmoney.catalog(catalogRequest, ctx)
  assert.equal(eastmoney.descriptor.pagedCatalog, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(pauses, [[1, 0]])
  assert.deepEqual(result.items.map(item => item.code), ['600519', '688981'])
  assert.equal(result.complete, true)
})

const usK = { market: 'XNYS', code: 'XYZ', period: '1d', limit: 20 }
const emSuggest = { QuotationCodeTable: { Data: [{ Code: 'XYZ', MktNum: '107', Classify: 'UsStock', Name: 'XYZ' }] } }
for (const [capability, request, body] of [
  ['kline', usK, { data: { klines: ['2026-10-29,1,2,3,1,200,400'] } }],
  ['trend', { ...usK, period: 'trend' }, { data: { trends: ['2026-10-29 09:30,1,2,3,1,200,400,2'] } }],
  ['search', { q: 'XYZ' }, emSuggest],
]) {
  for (const [rc, code] of [[102, 'NETWORK'], [-1, 'NETWORK'], [null, 'BAD_PAYLOAD']]) {
    test(`东财 ${capability} 有可用数据但 rc=${rc} 时拒绝响应`, async () => {
      const { ctx, calls } = context(() => ({ ...body, rc }))
      await assert.rejects(eastmoney[capability](request, ctx), { code, retryable: code === 'NETWORK' })
      assert.equal(calls.length, 1)
    })
  }
}

test('东财 K 线兜底的 suggest 失败时不缓存或重发行情', async () => {
  const { ctx, calls } = context(url => url.searchParams.has('input') ? { ...emSuggest, rc: 102 } : { data: null })
  await assert.rejects(eastmoney.kline(usK, ctx), { code: 'NETWORK', retryable: true })
  assert.equal(ctx.usSymbols.size, 0)
  assert.deepEqual(calls.map(url => url.searchParams.get('secid')), ['106.XYZ', null])
})

test('东财 K 线用同市场 suggest 重试后仍验证显式 rc', async () => {
  const { ctx, calls } = context(url => {
    if (url.searchParams.has('input')) return emSuggest
    if (url.searchParams.get('secid') === '106.XYZ') return { data: null }
    return { rc: 102, data: { klines: ['2026-10-29,1,2,3,1,200,400'] } }
  })
  await assert.rejects(eastmoney.kline(usK, ctx), { code: 'NETWORK', retryable: true })
  assert.deepEqual(calls.map(url => url.searchParams.get('secid')), ['106.XYZ', null, '107.XYZ'])
})

test('东财 K 线与分时不将响应声明的异市场身份交给请求证券', async () => {
  for (const [capability, data] of [
    ['kline', { klines: ['2026-10-29,1,2,3,1,200,400'] }],
    ['trend', { trends: ['2026-10-29 09:30,1,2,3,1,200,400,2'] }],
  ]) {
    const { ctx, calls } = context(() => ({ rc: 0, data: { ...data, code: 'XYZ', market: 105 } }))
    await assert.rejects(eastmoney[capability](usK, ctx), { code: 'BAD_PAYLOAD' })
    assert.equal(calls.length, 1)
  }
})

test('东财仅用明确的 K 线空数据触发美股兜底，畸形响应不得当成无数据', async () => {
  for (const body of [{}, { data: { klines: 'bad' } }, { data: { klines: [null] } }]) {
    const { ctx, calls } = context(() => body)
    await assert.rejects(eastmoney.kline(usK, ctx), { code: 'BAD_PAYLOAD' })
    assert.equal(calls.length, 1)
  }
})

test('东财搜索将合法空表与坏载荷分开', async () => {
  const { ctx: empty } = context(() => ({ QuotationCodeTable: { Data: null } }))
  assert.deepEqual((await eastmoney.search({ q: 'XYZ' }, empty)).items, [])
  const { ctx: malformed } = context(() => ({ QuotationCodeTable: { Data: 'bad' } }))
  await assert.rejects(eastmoney.search({ q: 'XYZ' }, malformed), { code: 'BAD_PAYLOAD' })
})

for (const [market, wrongF13, expected] of [['XNYS', 105, ['106.XYZ', '107.XYZ']], ['XNAS', 106, ['105.XYZ']], ['XNAS', 107, ['105.XYZ']]]) {
  test(`东财 quotes 拒绝将 ${wrongF13}.XYZ 绑定到 ${market}，缓存也不能跨交易所`, async () => {
    const { ctx, calls } = context(() => ({ rc: 0, data: { diff: [emQuote('XYZ', wrongF13)] } }))
    ctx.usSymbols.set('US:XYZ', { mktNum: String(wrongF13), at: 100 })
    const result = await eastmoney.quotes(quotesRequest(makeSecurity(market, 'XYZ', 'XYZ')), ctx)
    assert.deepEqual(calls.flatMap(url => url.searchParams.get('secids').split(',')), expected)
    assert.deepEqual(result.items, [])
    assert.equal(result.errors[0].code, 'NO_DATA')
  })
}

for (const [capability, market, wrong] of [['trend', 'XNYS', '105'], ['kline', 'XNAS', '106'], ['trend', 'XNAS', '107']]) {
  test(`东财 ${capability} 跳过与 ${market} 不符的缓存及 suggest 市场号 ${wrong}`, async () => {
    const { ctx, calls } = context(url => url.searchParams.has('secid') ? { data: null } : { QuotationCodeTable: { Data: [{ Code: 'XYZ', MktNum: wrong, Classify: 'UsStock', Name: 'XYZ' }] } })
    ctx.usSymbols.set('US:XYZ', { mktNum: wrong, at: 1 })
    await assert.rejects(eastmoney[capability]({ market, code: 'XYZ', period: capability === 'kline' ? '1d' : 'trend', limit: 20 }, ctx), { code: 'NO_DATA' })
    assert.deepEqual(calls.map(url => url.searchParams.get('secid')), [market === 'XNAS' ? '105.XYZ' : '106.XYZ', null])
    assert.equal(ctx.usSymbols.get('US:XYZ').at, 1)
  })
}

test('东财 suggest 过滤显式指数与债券类别并保留 ETF 的候选契约', async () => {
  const { ctx } = context(() => ({ QuotationCodeTable: { Data: [
    { Code: '000001', MktNum: '1', Classify: 'Index', Name: '上证指数' },
    { Code: '012345', MktNum: '1', Classify: 'Bond', Name: '公司债' },
    { Code: '600519', MktNum: '1', Classify: 'ABStock', Name: '贵州茅台' },
    { Code: 'SPY', MktNum: '107', Classify: 'ETF', Name: '标普500 ETF' },
    { Code: 'XXX', MktNum: '105', Classify: 'UsIndex', Name: '指数' },
    { Code: 'YYY', MktNum: '105', Classify: 'UsStock', Name: '股票' },
    { Code: 'ZZZ', MktNum: '106', Name: '无分类字段' },
  ] } }))
  const result = await eastmoney.search({ q: 'fixture', providerInstanceId: 'em' }, ctx)
  assert.deepEqual(result.items.map(item => item.id), ['XSHG:equity:600519', 'XNYS:equity:SPY', 'XNAS:equity:YYY', 'XNYS:equity:ZZZ'])
  assert.equal(ctx.usSymbols.has('US:XXX'), false)
  assert.equal(ctx.usSymbols.get('US:SPY').mktNum, '107')
})

for (const size of [0, 1]) {
  test(`新浪重试后仍短的页面 (${size} 行) 后有数据，收集后续页并标不完整`, async () => {
    const { ctx, calls } = context(url => {
      if (isSinaCount(url)) return '81'
      const page = url.searchParams.get('page')
      if (page === '1') return size ? [sinaRow('600001')] : []
      if (page === '2') return [sinaRow('600081')]
      throw new Error('不应超出总数请求额外分页')
    })
    const result = await sina.catalog(catalogRequest, ctx)
    assert.deepEqual(calls.map(url => url.searchParams.get('page')), [null, '1', '1', '2'])
    assert.equal(result.complete, false)
    assert.deepEqual(result.items.map(item => item.code), size ? ['600001', '600081'] : ['600081'])
  })
}

test('新浪短尾符合可信总数时发布，不添加探空页', async () => {
  const { ctx, calls, pauses } = context(url => isSinaCount(url) ? '1' : [sinaRow('600001')])
  const result = await sina.catalog(catalogRequest, ctx)
  assert.deepEqual(calls.map(url => [url.searchParams.get('node'), url.searchParams.get('page')]), [['sh_a', null], ['sh_a', '1']])
  assert.deepEqual(pauses, [[1, 0]])
  assert.deepEqual(result.items.map(item => item.code), ['600001'])
  assert.equal(result.complete, true)
})

test('新浪重复降级为 80、1、1、0、0 时不能把短页误认作尾页', async () => {
  const { ctx, calls, pauses } = context(url => {
    if (isSinaCount(url)) return 161
    const page = url.searchParams.get('page')
    if (page === '1') return Array.from({ length: 80 }, (_, i) => sinaRow(String(600001 + i)))
    if (page === '2') return [sinaRow('600081')]
    return []
  })
  const result = await sina.catalog(catalogRequest, ctx)
  assert.equal(result.items.length, 81)
  assert.equal(result.complete, false)
  assert.deepEqual(calls.map(url => url.searchParams.get('page')), [null, '1', '2', '2', '3', '3'])
  assert.deepEqual(pauses, [[1, 0], [2, 600], [3, 3000], [4, 600], [5, 3000]])
})

test('新浪无法证明市场总数时拒绝响应，不尝试用短页证明完整', async () => {
  for (const count of [null, '-1', '', '12oops', {}]) {
    const { ctx, calls } = context(url => isSinaCount(url) ? count : [sinaRow('600001')])
    await assert.rejects(sina.catalog(catalogRequest, ctx), { code: 'BAD_PAYLOAD' })
    assert.equal(calls.length, 1)
  }
})

test('新浪短页重试即使补满，只要丢失首次见到的身份也不可发布', async () => {
  const { ctx } = context((url, call) => {
    if (isSinaCount(url)) return 80
    if (url.searchParams.get('page') !== '1') return []
    if (call === 2) return [sinaRow('600001')]
    return Array.from({ length: 80 }, (_, i) => sinaRow(String(600002 + i)))
  })
  const result = await sina.catalog(catalogRequest, ctx)
  assert.equal(result.complete, false)
})

for (const [firstTotal, secondTotal] of [[3, 2], [1 + 1, 3]]) {
  test(`东财目录总数 ${firstTotal}→${secondTotal} 漂移，凑足条数也不可发布`, async () => {
    const { ctx } = context((url, call) => ({ data: { total: call === 1 ? firstTotal : secondTotal, diff: [{ f12: String(600000 + call), f13: 1, f14: '证券' }] } }))
    const result = await eastmoney.catalog(catalogRequest, ctx)
    assert.equal(result.items.length, 3)
    assert.equal(result.complete, false)
  })
}

test('东财匹配证券仅有身份或价格畸形时拒绝成功报价', async () => {
  for (const extra of [{}, { f2: 'garbage' }]) {
    const { ctx } = context(() => ({ data: { diff: [{ f12: '600519', f13: 1, ...extra }] } }))
    await assert.rejects(eastmoney.quotes(quotesRequest(sh), ctx), { code: 'BAD_PAYLOAD' })
  }
})

test('东财单只坏报价不丢掉同批正常行情，与行顺序无关', async () => {
  const other = { id: 'XSHG:equity:600000', code: '600000', exchange: 'XSHG' }
  const healthy = emQuote('600519', 1), broken = { f12: other.code, f13: 1, f2: 'bad' }
  for (const diff of [[healthy, broken], [broken, healthy]]) {
    const { ctx } = context(() => ({ data: { diff } }))
    const result = await eastmoney.quotes(quotesRequest(sh, other), ctx)
    assert.deepEqual(result.items.map(q => q.securityId), [sh.id])
    assert.deepEqual(result.errors.map(e => [e.securityId, e.code]), [[other.id, 'NO_DATA']])
  }
})

test('东财恒生指数用指数市场号，不受港股股票代码格式限制', async () => {
  const { ctx, calls } = context(() => ({ data: { diff: [emQuote('HSI', 100)] } }))
  const index = { id: 'XHKG:index:HSI', code: 'HSI', exchange: 'XHKG' }
  const result = await eastmoney.quotes(quotesRequest(index), ctx)
  assert.equal(calls[0].searchParams.get('secids'), '100.HSI')
  assert.equal(result.items[0]?.securityId, index.id)
  assert.equal(result.items[0]?.last, '4.76')
})

test('东财搜索非空表全为畸形行时不伪装无匹配，合法非股票仍过滤', async () => {
  const { ctx } = context(() => ({ QuotationCodeTable: { Data: [null, { Code: '600519', MktNum: 1 }] } }))
  await assert.rejects(eastmoney.search({ q: '600519' }, ctx), { code: 'BAD_PAYLOAD' })
  const { ctx: bond } = context(() => ({ QuotationCodeTable: { Data: [{ Code: 'AB12', MktNum: 1, Classify: 'Bond', Name: '债券' }] } }))
  assert.deepEqual((await eastmoney.search({ q: 'AB12' }, bond)).items, [])
})

test('新浪市场持续零条时返回部分批次', async () => {
  const { ctx } = context(url => isSinaCount(url) ? '0' : [])
  const result = await sina.catalog(catalogRequest, ctx)
  assert.deepEqual(result.items, [])
  assert.equal(result.complete, false)
})

test('新浪目录 200 HTML 被判为异常载荷', async () => {
  const { ctx } = context(() => new Response('<html>站点错误</html>'))
  await assert.rejects(sina.catalog(catalogRequest, ctx), { code: 'BAD_PAYLOAD' })
})

test('新浪目录字段全异常时拒绝批次，探针也不报就绪', async () => {
  const { ctx } = context(url => isSinaCount(url) ? '2' : [{ symbol: 'sh600001', code: '600002', name: '不匹配' }, null])
  await assert.rejects(sina.catalog(catalogRequest, ctx), { code: 'BAD_PAYLOAD' })
  await assert.rejects(sina.probe({ ...catalogRequest, capability: 'catalog' }, ctx), { code: 'BAD_PAYLOAD' })
})
