import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { createExecutor, EXECUTOR_CONCURRENCY } from '../src/executor.mjs'
import { createBudget } from '../src/budget.mjs'
import { createRegistry } from '../src/provider-registry.mjs'
import { sina } from '../src/providers/sina.mjs'
import { provider } from './helpers.mjs'

const instance = (id, quotaGroup = id) => ({ ...provider(id, 'fake'), quotaGroup, credentialRef: null })
const pending = () => Promise.withResolvers()
const timedOut = e => e.code === 'TIMEOUT' && e.status === 504 && e.retryable && e.local === true
const cancelled = e => e.code === 'CANCELLED'

function fakeClock() {
  let now = 0
  const alarms = new Map()
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) { const id = Symbol(); alarms.set(id, { fn, at: now + ms }); return id },
      clearTimeout(id) { alarms.delete(id) },
    },
    set(at) { now = at },
    async advance(at) {
      now = at
      for (const [id, alarm] of alarms) {
        if (alarm.at <= now) { alarms.delete(id); alarm.fn() }
      }
      await flush()
    },
  }
}

function setup(t, quotes, options = {}) {
  const clock = fakeClock(), fetched = [], reserved = []
  const descriptor = { adapterId: 'fake', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }
  const registry = createRegistry([{ descriptor, probe() {}, quotes }])
  const executor = createExecutor({
    registry, now: clock.now, timers: clock.timers,
    budget: { reserve(p) { reserved.push(p.id) } },
    async fetch(url) { fetched.push(url); return new Response('[]') },
    ...options,
  })
  t.after(() => executor.dispose())
  return { clock, executor, fetched, reserved }
}

const fetchQuote = (req, ctx) => ctx.fetch(`https://fixture.invalid/${req.providerInstanceId}`)

for (const reason of ['取消', '过期']) {
  test(`同额度组排队的 B ${reason}时，C 仍等到 A 完成`, async t => {
    const active = pending(), aborter = new AbortController(), started = []
    const { clock, executor } = setup(t, async req => {
      started.push(req.providerInstanceId)
      if (req.providerInstanceId === 'a') await active.promise
    })
    const a = executor.run(instance('a', 'shared'), 'quotes', {})
    const b = executor.run(instance('b', 'shared'), 'quotes', {}, { signal: aborter.signal, ...(reason === '过期' ? { deadline: 1100 } : {}) })
    const c = executor.run(instance('c', 'shared'), 'quotes', {})
    let settled = false
    const observed = b.then(() => null, error => { settled = true; return error })
    await flush()
    assert.deepEqual(started, ['a'])
    if (reason === '取消') aborter.abort()
    await clock.advance(1100)
    try {
      assert.deepEqual(started, ['a'])
      assert.equal(settled, true, 'B 应在 A 完成前结束等待')
      assert.ok((reason === '取消' ? cancelled : timedOut)(await observed))
    } finally { active.resolve() }
    await a
    await flush()
    await clock.advance(2200)
    await c
    assert.deepEqual(started, ['a', 'c'])
  })
}

for (const beforeGrant of [true, false]) {
  test(`全局槽等待到期（${beforeGrant ? '全部仍被占用' : '到期定时器尚未执行就获得槽'}）不得回源或扣额`, async t => {
    const active = pending()
    const { clock, executor, fetched, reserved } = setup(t, async (req, ctx) => {
      if (req.providerInstanceId.startsWith('busy')) return active.promise
      return fetchQuote(req, ctx)
    })
    const occupying = Array.from({ length: EXECUTOR_CONCURRENCY }, (_, i) => executor.run(instance(`busy-${i}`), 'quotes', {}))
    const deadline = 500
    const queued = executor.run(instance('queued'), 'quotes', {}, { deadline })
    let settled = false
    const rejected = assert.rejects(queued, timedOut).then(() => { settled = true })
    await flush()
    try {
      if (beforeGrant) {
        await clock.advance(deadline)
        assert.equal(settled, true, '到期应主动离开槽队列')
      } else {
        clock.set(deadline)
      }
    } finally { active.resolve() }
    await Promise.all(occupying)
    await rejected
    assert.deepEqual(fetched, [])
    assert.deepEqual(reserved, ['busy-0', 'busy-1'])
  })
}

test('组内最小间隔等到 deadline 时，不得回源或扣额', async t => {
  const { clock, executor, fetched, reserved } = setup(t, fetchQuote)
  await executor.run(instance('first', 'shared'), 'quotes', {})
  const deadline = 500
  const rejected = assert.rejects(executor.run(instance('expired', 'shared'), 'quotes', {}, { deadline }), timedOut)
  await flush()
  await clock.advance(deadline)
  await rejected
  assert.deepEqual(fetched, ['https://fixture.invalid/first'])
  assert.deepEqual(reserved, ['first'])
})

test('节拍结束与 deadline 同时到达，过期请求不能占用下一拍', async t => {
  const { clock, executor, fetched, reserved } = setup(t, fetchQuote, { tickPeriodMs: () => 2000 })
  const source = instance('src')
  await executor.run(source, 'quotes', {})
  await clock.advance(1500)
  const rejected = assert.rejects(executor.run(source, 'quotes', {}, { deadline: 2000 }), timedOut)
  await flush()
  await clock.advance(2000)
  await rejected
  assert.deepEqual(fetched, ['https://fixture.invalid/src'])
  assert.deepEqual(reserved, ['src'])
  await clock.advance(3500)
  const subsequent = executor.run(source, 'quotes', {})
  await flush()
  assert.equal(fetched.length, 2, '过期请求没有开启新拍，后续请求无需等下一拍')
  await subsequent
})

test('多次回源时，页间等待到 deadline 只扣已发页的额度', async t => {
  const { clock, executor, fetched, reserved } = setup(t, async (_req, ctx) => {
    await ctx.fetch('https://fixture.invalid/first')
    await ctx.fetch('https://fixture.invalid/expired')
  })
  const deadline = 500
  const rejected = assert.rejects(executor.run(instance('paged'), 'quotes', {}, { deadline }), timedOut)
  await flush()
  await clock.advance(deadline)
  await rejected
  assert.deepEqual(fetched, ['https://fixture.invalid/first'])
  assert.deepEqual(reserved, ['paged'])
})

test('本地凭据解析期间过期，恢复后不得运行适配器或扣额', async t => {
  const credential = pending()
  let calls = 0
  const { clock, executor, reserved } = setup(t, async () => { calls++ }, { resolveCredential: () => credential.promise })
  const deadline = 500
  const rejected = assert.rejects(executor.run(provider('credential', 'fake'), 'quotes', {}, { deadline }), timedOut)
  await flush()
  clock.set(deadline)
  credential.resolve('fixture')
  await rejected
  assert.equal(calls, 0)
  assert.deepEqual(reserved, [])
})

test('已发出的网络请求在绝对时限到期，保留来源超时归因', async t => {
  const { clock, executor, reserved } = setup(t, fetchQuote, { fetch: () => pending().promise })
  const deadline = 500
  const failed = executor.run(instance('network'), 'quotes', {}, { deadline }).catch(error => error)
  await flush()
  assert.deepEqual(reserved, ['network'])
  await clock.advance(deadline)
  const error = await failed
  assert.equal(error.code, 'TIMEOUT')
  assert.notEqual(error.local, true)
})

test('非分页目录的本地子额度用尽时，不冻结同组报价', async t => {
  const clock = fakeClock()
  const descriptor = { adapterId: 'fake', capabilities: ['quotes', 'catalog'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }
  const registry = createRegistry([{ descriptor, probe() {}, quotes: fetchQuote, catalog: fetchQuote }])
  const executor = createExecutor({ registry, now: clock.now, timers: clock.timers, budget: createBudget(clock.now), fetch: async () => new Response('[]') })
  t.after(() => executor.dispose())
  const shared = { ...instance('source'), budget: { ...instance('source').budget, capabilityLimits: { catalog: 1 } } }
  await executor.run(shared, 'catalog', {})
  await clock.advance(1000)
  await assert.rejects(executor.run(shared, 'catalog', {}), e => e.code === 'RATE_LIMIT')
  const result = await executor.run(shared, 'quotes', {})
  assert.equal(result.ok, true)
})

test('分页在完整读取响应后让出全局槽，同组报价与目录仍共享请求间隔和额度', async t => {
  const clock = fakeClock(), opened = pending(), body = pending(), holdOneSlot = pending(), fetched = []
  const descriptor = { adapterId: 'fake', capabilities: ['quotes', 'catalog'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20, pagedCatalog: true }
  const registry = createRegistry([{
    descriptor, probe() {},
    async quotes(req, ctx) {
      if (req.providerInstanceId === 'busy') return holdOneSlot.promise
      await fetchQuote(req, ctx)
    },
    async catalog(req, ctx) {
      const page = await ctx.fetch(req.first)
      await page.json()
      if (req.second) {
        await ctx.pauseForNextPage(req.pause)
        await ctx.fetch(req.second)
        await ctx.fetch(req.third)
      }
    },
  }])
  const executor = createExecutor({
    registry, now: clock.now, timers: clock.timers, budget: createBudget(clock.now),
    async fetch(url) {
      fetched.push([url, clock.now()])
      if (url === 'first') { opened.resolve(); return { json: () => body.promise } }
      return new Response('[]')
    },
  })
  t.after(() => executor.dispose())
  const shared = { ...instance('quote'), budget: { ...instance('quote').budget, requestsPerMinute: 3 } }
  const busy = executor.run(instance('busy'), 'quotes', {})
  const catalog = executor.run(shared, 'catalog', { first: 'first', second: 'second', third: 'third', pause: 2500 })
  await opened.promise
  const quote = executor.run(shared, 'quotes', {})
  const duplicate = executor.run(shared, 'catalog', { first: 'duplicate' })
  const completed = Promise.all([catalog, duplicate]).catch(error => error)
  await flush()
  try {
    await clock.advance(1500)
    assert.deepEqual(fetched, [['first', 0]], '响应体尚未完成时仍占用网络槽')
    body.resolve([])
    await flush()
    assert.deepEqual(fetched, [['first', 0], ['https://fixture.invalid/quote', 1500]], '同组报价可以在目录翻页间隙回源')
    await quote
    await clock.advance(4000)
    await clock.advance(5100)
    assert.deepEqual(fetched, [['first', 0], ['https://fixture.invalid/quote', 1500], ['second', 4000]], '每分钟三次额度由目录页与报价共用')
    holdOneSlot.resolve()
    await busy
    await clock.advance(60000)
    assert.deepEqual(fetched.at(-1), ['third', 60000], '额度恢复后从受阻的页继续')
    await clock.advance(61050)
    assert.equal(fetched.length, 4, '第二个目录任务仍在等待额度')
    await clock.advance(62050)
    assert.deepEqual(fetched.at(-1), ['duplicate', 62050], '第二个目录任务在第一个成功退出后才能回源')
    assert.deepEqual(await completed, [undefined, undefined])
  } finally { body.resolve([]); holdOneSlot.resolve() }
  await busy
})

test('新浪存量同实例配置中，行情在目录翻页期间照常回源', async t => {
  const clock = fakeClock(), seen = [], controller = new AbortController()
  const executor = createExecutor({
    registry: createRegistry([sina]), now: clock.now, timers: clock.timers, budget: createBudget(clock.now),
    fetch: async url => {
      const parsed = new URL(url), page = parsed.searchParams.get('page')
      const isCount = parsed.pathname.endsWith('.getHQNodeStockCount')
      seen.push([isCount ? 'count' : page || 'quote', clock.now()])
      if (isCount) return new Response('81')
      if (!page) return new Response('')
      const rows = page === '1' ? Array.from({ length: 80 }, (_, index) => {
        const code = String(600000 + index)
        return { code, symbol: `sh${code}`, name: code }
      }) : []
      return new Response(JSON.stringify(rows))
    },
  })
  t.after(() => executor.dispose())
  const source = { ...instance('sina'), adapterId: 'sina' }
  const sync = executor.run(source, 'catalog', { market: 'XSHG' }, { signal: controller.signal })
  const cancelledSync = assert.rejects(sync, cancelled)
  await flush()
  await clock.advance(1100)
  const quote = executor.run(source, 'quotes', { securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] })
  await flush()
  try {
    await clock.advance(2200)
    await quote
    await clock.advance(3300)
    assert.deepEqual(seen, [['count', 0], ['1', 1100], ['quote', 2200], ['2', 3300]])
  } finally { controller.abort() }
  await cancelledSync
})

test('入槽后已进入本拍后半段，需等到下一拍再回源', async t => {
  const hold = pending()
  const { clock, executor, fetched } = setup(t, (req, ctx) => req.providerInstanceId.startsWith('busy') ? hold.promise : fetchQuote(req, ctx), { tickPeriodMs: () => 9000 })
  const source = instance('tick')
  await executor.run(source, 'quotes', {})
  const busy = Array.from({ length: EXECUTOR_CONCURRENCY }, (_, index) => executor.run(instance(`busy-${index}`), 'quotes', {}))
  await clock.advance(3500)
  const quote = executor.run(source, 'quotes', {})
  await clock.advance(6000)
  hold.resolve()
  await Promise.all(busy)
  await flush()
  assert.equal(fetched.length, 1)
  await clock.advance(9100)
  await quote
  assert.equal(fetched.length, 2)
})

test('首次派发前到期，不为同实例提前开启节拍', async t => {
  let checks = 0
  const { clock, executor, fetched, reserved } = setup(t, fetchQuote, { tickPeriodMs: () => 2000 })
  const source = instance('tick')
  await assert.rejects(executor.run(source, 'quotes', {}, {
    deadline: 500,
    beforeDispatch() { if (++checks === 2) clock.set(500) },
  }), timedOut)
  assert.deepEqual(reserved, [])
  await clock.advance(1500)
  const next = executor.run(source, 'quotes', {})
  await flush()
  assert.deepEqual(fetched, ['https://fixture.invalid/tick'])
  await next
})

test('派发断言与请求参数读取结束后再验截止，不得回源或扣额', async t => {
  const { clock, executor, fetched, reserved } = setup(t, (_req, ctx) => ctx.fetch('https://fixture.invalid/late', {
    get method() { clock.set(500); return 'GET' },
  }))
  await assert.rejects(executor.run(instance('late'), 'quotes', {}, { deadline: 500 }), timedOut)
  assert.deepEqual(fetched, [])
  assert.deepEqual(reserved, [])
})

test('凭据失败恰逢 deadline 时按本地超时归因', async t => {
  const credential = pending()
  const { clock, executor } = setup(t, fetchQuote, { resolveCredential: () => credential.promise })
  const result = executor.run(provider('credential', 'fake'), 'quotes', {}, { deadline: 500 })
  const rejected = assert.rejects(result, timedOut)
  await flush()
  clock.set(500)
  credential.reject(new Error('fixture'))
  await rejected
})

test('取消后迟到的适配器不得创建代理 dispatcher', async t => {
  let created = 0
  const late = pending(), attempted = pending()
  const { executor } = setup(t, async (_req, ctx) => {
    await late.promise
    try { return ctx.egressKey } finally { attempted.resolve() }
  }, { proxyFetch: async () => {}, proxyFactory: () => { created++; return {} } })
  const running = executor.run({ ...instance('proxy'), proxy: 'http://fixture.invalid:3128' }, 'quotes', {})
  await flush()
  executor.dispose()
  await assert.rejects(running, cancelled)
  late.resolve()
  await attempted.promise
  assert.equal(created, 0)
})

test('适配器按真实 HTTP 出口取得稳定的对象标识', async t => {
  const direct = async () => new Response('[]')
  const dispatcher = new Map()
  const { executor } = setup(t, async (_req, ctx) => ctx.egressKey, {
    fetch: direct, proxyFetch: direct,
    proxyFactory(url) { const value = {}; dispatcher.set(url, value); return value },
  })
  assert.equal(await executor.run(instance('direct'), 'quotes', {}), direct)
  const firstProxy = 'http://fixture.invalid:3128', secondProxy = 'http://fixture.invalid:3129'
  const first = await executor.run({ ...instance('first'), proxy: firstProxy }, 'quotes', {})
  const same = await executor.run({ ...instance('same'), proxy: firstProxy }, 'quotes', {})
  const other = await executor.run({ ...instance('other'), proxy: secondProxy }, 'quotes', {})
  assert.equal(first, dispatcher.get(firstProxy))
  assert.equal(first, same)
  assert.equal(other, dispatcher.get(secondProxy))
  assert.notEqual(first, other)
})
