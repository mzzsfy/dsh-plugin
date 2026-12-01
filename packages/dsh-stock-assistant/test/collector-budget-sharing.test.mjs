import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { createApplication } from '../src/application.mjs'
import { createCollector } from '../src/collector.mjs'
import { makeSecurity, StockError } from '../src/market-model.mjs'
import { createRouter } from '../src/provider-router.mjs'
import { memoryStorage, provider, route } from './helpers.mjs'

const stocks = ['600519', '600521', '600522'].map(code => makeSecurity('XSHG', code, code))
const [a, b, c] = stocks.map(s => s.id)
const limited = () => new StockError('RATE_LIMIT', '周期预留', 429, { retryAfterMs: 10_000, local: true, budgetLimit: 'minute', periodicReserve: true })
const timedOut = () => new StockError('TIMEOUT', '请求到期', 504, { local: true, retryable: true })

function fixture(t, maxQuoteBatch = 20) {
  let now = 0
  const alarms = new Map(), calls = []
  const timers = {
    setTimeout(fn, ms) { const id = Symbol(); alarms.set(id, { fn, at: now + ms }); return id },
    clearTimeout(id) { alarms.delete(id) },
  }
  const config = {
    routingRevision: 1, preferences: { refreshSeconds: 5, floatRefreshSeconds: 3 },
    providers: [provider('one', 'fake')], routes: [route('one')],
    watchlist: { order: [a, b], items: Object.fromEntries(stocks.map(s => [s.id, s])) },
  }
  const router = createRouter(() => config)
  const collector = createCollector({
    getControl: () => config, router, registry: { get: () => ({ descriptor: { maxQuoteBatch } }) },
    active: () => true, now: () => now, timers, calendarState: () => ({ state: 'trading' }),
    executor: { run(source, _capability, { securities }, { signal, periodic, deadline, beforeDispatch }) {
      const { promise, resolve, reject } = Promise.withResolvers()
      const timer = Number.isFinite(deadline) ? timers.setTimeout(() => reject(timedOut()), deadline - now) : null
      const abort = () => reject(new StockError('CANCELLED', '任务取消', 504))
      signal.addEventListener('abort', abort, { once: true })
      calls.push({ ids: securities.map(s => s.id), signal, periodic, reject, dispatch() {
        if (now >= deadline) throw timedOut()
        beforeDispatch?.()
      }, finish: () => resolve({
        items: securities.map(s => ({ securityId: s.id, providerInstanceId: source.id, receivedAt: now, last: '10.00', quoteAt: null, delayKind: 'unknown', delaySeconds: null })), errors: [],
      }) })
      return promise.finally(() => { timers.clearTimeout(timer); signal.removeEventListener('abort', abort) })
    } },
  })
  t.after(() => collector.dispose())
  const advance = async at => {
    now = at
    for (const [id, alarm] of alarms) if (alarm.at <= at) { alarms.delete(id); alarm.fn() }
    await turn()
  }
  return { collector, calls, advance, setNow: at => { now = at }, router }
}

// 先有健康报价，再让周期探到保留档；闸门没有访问来源，不得写失败或清掉既有失败计数。
test('周期预算拒绝保留旧报价健康和来源连续失败数，手动可立即使用余量', async t => {
  const { collector, calls, advance, router } = fixture(t)
  const first = collector.refresh([a]); calls[0].finish()
  const before = (await first)[a]
  router.recordRound('xshg-quotes', { code: 'NETWORK' })
  await advance(4_000)
  const periodic = collector.refresh([a], { periodic: true }); calls[1].reject(limited())
  await assert.rejects(periodic, { code: 'RATE_LIMIT' })
  assert.deepEqual(collector.entries()[a], before)
  assert.equal(router.selections()['xshg-quotes'].failures, 1)
  const manual = collector.refresh([a]); calls.at(-1).finish()
  assert.equal((await manual)[a].quote.receivedAt, 4_000)
  assert.deepEqual(calls.map(call => call.periodic), [false, true, false])
})

test('前台并发等待周期分批：只补取被预留拒绝的证券，前台等待者之间不重复补取', async t => {
  const { collector, calls } = fixture(t, 1)
  const periodic = collector.refresh(undefined, { periodic: true })
  const front = collector.refresh([a, b], { deadline: 10_000 })
  const same = collector.refresh([b], { deadline: 10_000, automatic: true })
  const all = Promise.allSettled([periodic, front, same])
  calls[0].finish(); await turn()
  const reserved = calls.find(call => call.periodic && call.ids.includes(b))
  assert.ok(reserved)
  reserved.reject(limited()); await turn()
  for (const call of calls.filter(call => !call.periodic)) call.finish()
  const results = await all
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'fulfilled'])
  assert.equal(results[1].value[b].health, 'ok')
  assert.equal(results[2].value[b].health, 'ok')
  assert.deepEqual(calls.map(call => [call.periodic, call.ids]), [[true, [a]], [true, [b]], [false, [b]]])
})

test('周期请求实际命中上游 429 时仍向前台报限流，并保留来源冷却', async t => {
  const { collector, calls } = fixture(t)
  const periodic = collector.refresh([a], { periodic: true })
  const front = collector.refresh([a], { automatic: true, deadline: 1_000 })
  const results = Promise.allSettled([periodic, front])
  calls[0].reject(new StockError('RATE_LIMIT', '上游限流', 429, { retryAfterMs: 10_000 }))
  await turn()
  for (const call of calls.slice(1)) call.finish()
  assert.deepEqual((await results).map(r => r.reason?.code), ['RATE_LIMIT', 'RATE_LIMIT'])
  assert.equal(collector.entries()[a].health, 'limited')
  await assert.rejects(collector.refresh([a]), { code: 'RATE_LIMIT' })
  assert.deepEqual(calls.map(call => call.periodic), [true], '真实限流不能被前台重试绕过')
})

test('共享分批达到同一截止时刻时，已取得的报价仍随整轮刷新返回', async t => {
  const { collector, calls, advance } = fixture(t, 1)
  const options = { deadline: 100 }
  const full = collector.refresh([a, b], options)
  const failedSubset = collector.refresh([b], options)
  const results = Promise.allSettled([full, failedSubset])
  calls[0].finish(); await turn(); await advance(100)
  const [partial, failed] = await results
  assert.equal(partial.value?.[a]?.health, 'ok', '末批超时不得抹掉早先批次')
  assert.equal(failed.reason?.code, 'TIMEOUT', '只订阅失败证券的等待者仍得到超时')
  assert.equal(calls.at(-1).signal.aborted, true, '最后一位等待者到期后，挂起的物理任务立即回收')
  assert.deepEqual(calls.map(call => call.ids), [[a], [b]])
})

for (const ownerFirst of ['短', '长', '无期限周期']) {
  test(`${ownerFirst}请求先到：短等待者按自己的时限退出，长等待者仍能成功`, async t => {
    const { collector, calls, advance } = fixture(t)
    const short = { deadline: 100 }, long = ownerFirst === '无期限周期' ? { periodic: true } : { deadline: 1000 }
    const issue = options => collector.refresh([a], options).then(value => ({ value }), error => ({ error }))
    const requests = (ownerFirst === '短' ? [short, long] : [long, short]).map(issue)
    const [shortResult, longResult] = ownerFirst === '短' ? requests : requests.reverse()
    let early, late
    shortResult.then(r => { early = r }); longResult.then(r => { late = r })
    await advance(100)
    assert.equal(early?.error?.code, 'TIMEOUT', '短等待者不越过自己的 deadline')
    assert.equal(late, undefined, '长等待者不继承别人的超时')
    calls.forEach(call => call.finish())
    assert.equal((await longResult).value[a].health, 'ok')
    assert.deepEqual(calls.map(call => call.ids), [[a]], '时限不属于证券在途任务的身份')
  })
}

test('相同有限 deadline 的重叠证券只派一次；首位退出后其余等待者继续', async t => {
  const { collector, calls } = fixture(t)
  const first = new AbortController()
  const full = collector.refresh([a, b], { deadline: 500, signal: first.signal })
  const subset = collector.refresh([b], { deadline: 500 })
  first.abort()
  await assert.rejects(full, { code: 'CANCELLED' })
  assert.deepEqual(calls.map(call => call.ids), [[a, b]])
  assert.equal(calls[0].signal.aborted, false)
  calls[0].finish()
  assert.equal((await subset)[b].health, 'ok')
})

test('队列先于到期定时器唤醒，仍按真实截止时刻阻止物理派发', async t => {
  const { collector, calls, advance, setNow } = fixture(t)
  const expired = assert.rejects(collector.refresh([a], { deadline: 100 }), { code: 'TIMEOUT' })
  setNow(100)
  assert.throws(() => calls[0].dispatch(), { code: 'TIMEOUT', local: true })
  await advance(100); await expired
  assert.equal(calls[0].signal.aborted, true)
})

test('无人等待的后续批次不花预算；重新订阅该证券时，不加入已经跳过它的旧轮次', async t => {
  const { collector, calls, advance } = fixture(t, 1)
  const expired = assert.rejects(collector.refresh([a, b, c], { deadline: 100 }), { code: 'TIMEOUT' })
  const live = collector.refresh([a, c], { deadline: 200 })
  await advance(100); await expired
  calls[0].finish(); await turn()
  assert.deepEqual(calls.map(call => call.ids), [[a], [c]])
  const renewed = collector.refresh([b], { deadline: 300 })
  calls.forEach(call => call.finish()); await live
  assert.equal((await renewed)[b]?.health, 'ok')
  assert.deepEqual(calls.map(call => call.ids), [[a], [c], [b]])
})

test('两次 app.refresh 错峰 8ms 等待同一证券，两份结果仅用一次物理 fetch', { timeout: 2000 }, async t => {
  let now = 0, fetches = 0
  const held = Promise.withResolvers(), storageDomain = memoryStorage()
  Object.assign(storageDomain.maps.control.get('root'), {
    providers: [{ ...provider('one', 'eastmoney'), credentialRef: null }], routes: [route('one')],
  })
  const app = await createApplication({ storageDomain, now: () => now, env: {}, fetch: async () => {
    fetches++; await held.promise
    return Response.json({ rc: 0, data: { diff: [{ f12: '600519', f13: 1, f14: '测试', f2: 12, f18: 11 }] } })
  } })
  t.after(() => app.close())
  const input = { securities: [stocks[0]] }, first = app.refresh(input)
  await turn(); assert.equal(fetches, 1)
  now += 8
  const second = app.refresh(input)
  now += 1000; held.resolve()
  for (const result of await Promise.all([first, second])) assert.equal(result.quotes[a].health, 'ok')
  assert.equal(fetches, 1)
})
