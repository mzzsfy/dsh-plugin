import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { createExecutor, UPSTREAM_TIMEOUT_MS } from '../src/executor.mjs'
import { createBudget } from '../src/budget.mjs'
import { CAPABILITIES } from '../src/schemas.mjs'
import { provider } from './helpers.mjs'

const base = Date.UTC(2026, 5, 1), minute = 60 * 1000
const source = (id, group = id) => ({ ...provider(id, 'fixture'), quotaGroup: group, credentialRef: null })
const call = async (request, ctx) => (await ctx.fetch(request.providerInstanceId)).text()
function fixture(t, fetch, extra = {}, methods = {}) {
  let clock = base
  const alarms = new Map(), timers = {
    setTimeout(fn, ms) { const id = Symbol(); alarms.set(id, { fn, at: clock + ms }); return id },
    clearTimeout(id) { alarms.delete(id) },
  }
  const now = () => clock
  const adapter = { descriptor: { pagedCatalog: true }, probe: call, ...Object.fromEntries(CAPABILITIES.map(c => [c, call])), ...methods }
  const executor = createExecutor({ registry: { get: () => adapter }, now, timers, budget: createBudget(now), fetch, ...extra })
  t.after(() => executor.dispose())
  return { executor, async advance(ms) { clock = base + ms; for (const [id, timer] of [...alarms]) if (alarms.has(id) && timer.at <= clock) { alarms.delete(id); timer.fn() }; await flush() }, set(ms) { clock = base + ms } }
}

for (const capability of ['quotes', 'catalog', 'search', 'calendar', 'kline', 'trend', 'probe']) {
  for (const status of [429, 503]) {
    test(`${capability}: HTTP ${status} 由物理出口分类、解析 Retry-After 并释放未读体`, async t => {
      let cancelled = 0
      const retry = status === 429 ? '120' : new Date(base + 2 * minute).toUTCString()
      const { executor } = fixture(t, async () => new Response(new ReadableStream({ cancel() { cancelled++ }, start(c) { c.enqueue(new Uint8Array([65])) } }), { status, headers: { 'Retry-After': retry } }), {}, Object.fromEntries([...CAPABILITIES, 'probe'].map(method => [method, async (r, ctx) => (await ctx.fetch(r.providerInstanceId)).status])))
      await assert.rejects(executor.run(source('a'), capability === 'probe' ? 'quotes' : capability, {}, { probe: capability === 'probe' }), { code: 'RATE_LIMIT', retryAfterMs: 2 * minute, status: 429 })
      assert.equal(cancelled, 1)
    })
  }
}

for (const probe of [false, true]) test(`${probe ? '探针' : '目录'}收到长 Retry-After 后，同组跨能力零派发直到指定时刻，异组不受影响`, async t => {
  const urls = []
  const delay = 2 * 60 * minute
  const { executor, set } = fixture(t, async url => {
    urls.push(url)
    return urls.length === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': String(delay / 1000) } }) : new Response('ok')
  })
  await assert.rejects(executor.run(source('limited', 'same'), 'catalog', {}, { probe }), { code: 'RATE_LIMIT', retryAfterMs: delay })
  set(delay - 1)
  await assert.rejects(executor.run(source('same-account', 'same'), 'quotes', {}), { code: 'RATE_LIMIT' })
  assert.equal(await executor.run(source('other'), 'quotes', {}), 'ok')
  assert.deepEqual(urls, ['limited', 'other'])
  set(delay)
  assert.equal(await executor.run(source('same-account', 'same'), 'quotes', {}), 'ok')
})

test('503 没有 Retry-After 交给提供商处理，不冻结同组', async t => {
  const { executor, set } = fixture(t, async () => new Response('maintenance', { status: 503 }))
  assert.equal(await executor.run(source('a'), 'catalog', {}), 'maintenance')
  set(1000)
  assert.equal(await executor.run(source('a'), 'quotes', {}), 'maintenance')
})

test('最后一毫秒收到 headers 不能给未完 body 续时，超时信号传给物理 fetch', async t => {
  const headers = Promise.withResolvers(), body = Promise.withResolvers()
  let signal, outcome
  const { executor, advance } = fixture(t, (_url, init) => { signal = init.signal; return headers.promise })
  const result = executor.run(source('a'), 'quotes', {}).catch(e => { outcome = e })
  await flush()
  await advance(UPSTREAM_TIMEOUT_MS - 1)
  headers.resolve({ text: () => body.promise }); await flush()
  await advance(UPSTREAM_TIMEOUT_MS)
  try { assert.equal(outcome?.code, 'TIMEOUT'); assert.notEqual(outcome.local, true); assert.equal(signal?.aborted, true) }
  finally { body.resolve('late'); await result }
})

for (const kind of ['catalog', 'probe']) test(`两个后台${kind}在不同组同时请求，物理出口留一槽给前台报价`, async t => {
  const calls = [], body = Promise.withResolvers()
  const { executor } = fixture(t, async url => { calls.push(url); return { text: () => url === 'foreground' ? 'ok' : body.promise } })
  const background = ['one', 'two'].map(id => executor.run(source(id), kind === 'probe' ? 'quotes' : 'catalog', {}, { probe: kind === 'probe' }))
  await flush()
  const foreground = executor.run(source('foreground'), 'quotes', {})
  await flush()
  try { assert.deepEqual(calls, ['one', 'foreground']) }
  finally { body.resolve('background'); await Promise.all([...background, foreground]) }
})

for (const kind of ['calendar', 'catalog']) test(`非分页后台 ${kind} 等槽时，同组报价先发且继续共享间隔和额度`, async t => {
  const calls = [], body = Promise.withResolvers()
  const { executor, advance } = fixture(t, async url => {
    calls.push(url); return { text: () => url === 'a' ? body.promise : 'ok' }
  }, {}, { descriptor: { pagedCatalog: false } })
  const b = source('background', 'b'), quote = { ...b, id: 'quote' }
  b.budget.requestsPerMinute = 2
  const first = executor.run(source('a'), kind, {})
  await flush()
  const queued = executor.run(b, kind, {})
  await flush()
  const foreground = executor.run(quote, 'quotes', {})
  const settled = Promise.allSettled([first, queued, foreground])
  try {
    await flush(); assert.deepEqual(calls, ['a', 'quote'])
    body.resolve('ok'); await flush()
    assert.deepEqual(calls, ['a', 'quote'], '报价已用本组间隔，后台不能立即起跑')
    await advance(2 * 1000); assert.deepEqual(calls, ['a', 'quote', 'background'])
    assert.deepEqual(await Promise.all([first, queued, foreground]), ['ok', 'ok', 'ok'])
    await advance(4 * 1000)
    await assert.rejects(executor.run(quote, 'quotes', {}), { code: 'RATE_LIMIT', budgetLimit: 'minute' })
    assert.deepEqual(calls, ['a', 'quote', 'background'])
  } finally { body.resolve('ok'); executor.dispose(); await settled }
})

for (const kind of ['credential', 'proxyCredential', 'queue']) test(`无外层截止：${kind}挂住时限时退出，不扣额、不迟到回源`, async t => {
  const credential = Promise.withResolvers(), calls = [], reservations = []
  const { executor, advance } = fixture(t, async url => { calls.push(url); return new Response('ok') }, {
    budget: { reserve(p) { reservations.push(p.id) } }, resolveCredential: () => credential.promise,
  })
  const held = { ...source('first','same'), ...(kind === 'proxyCredential' ? { proxy: 'http://fixture.invalid', proxyCredentialRef: 'SECRET' } : { credentialRef: 'SECRET' }) }
  let outcome
  const first = executor.run(held, 'quotes', {}, kind === 'queue' ? { deadline: base + 10 * minute } : {}).catch(e => e)
  const run = kind === 'queue' ? executor.run(source('queued', 'same'), 'quotes', {}) : first
  const observed = run.then(value => { outcome = value }, error => { outcome = error })
  await flush(); await advance(2 * minute)
  try { assert.equal(outcome?.code, 'TIMEOUT'); assert.equal(outcome.local, true); assert.deepEqual(reservations, []); assert.deepEqual(calls, []) }
  finally { executor.dispose(); credential.resolve('late'); await first; await observed; await flush() }
  assert.deepEqual(calls, [])
})
