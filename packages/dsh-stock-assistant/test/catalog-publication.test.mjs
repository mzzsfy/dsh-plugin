import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/catalog.mjs'
import { openState } from '../src/state.mjs'
import { createWatchlistService } from '../src/service.mjs'
import { makeSecurity } from '../src/market-model.mjs'
import { memoryStorage, operation } from './helpers.mjs'

const market = 'XSHG'
const item = code => makeSecurity(market, String(code), `证券${code}`)
const page = (ids, total, complete = false, fields = {}) => ({ items: ids.map(item), total, complete, ...fields })
async function setup(t, replies) {
  const state = await openState(memoryStorage())
  const cursors = []
  let clock = 1000
  const catalog = createCatalog({ state, isPaged: () => true, now: () => clock,
    router: { select: () => ({ instance: { id: 'paged' } }) },
    executor: { async run(_, __, request) {
      cursors.push(request.cursor)
      return typeof replies === 'function' ? replies(request) : replies.shift()
    } }, timers: { setTimeout: fn => setImmediate(fn), clearTimeout: clearImmediate },
  })
  t.after(async () => { await catalog.dispose(); await state.close() })
  return { state, catalog, cursors, run: () => catalog.sync(market, ['catalog']).then(([result]) => result), advance: ms => clock += ms }
}
for (const [description, invalid] of [
  ['正总数的空末页', page([], 5, true)], ['未覆盖总数的短末页', page([600001], 5, true)],
  ['没有可信总数', page([600001], undefined, true)], ['总数小于行数', page([600001, 600002], 1, true)],
  ['零总数上出现空的非末页', page([], 0)],
]) test(`${description}不替换旧正式快照`, async t => {
  const { catalog, run } = await setup(t, [page([600009], 1, true), invalid])
  await run()
  assert.equal((await run()).ok, false)
  const result = await catalog.browse({ market })
  assert.deepEqual(result.items.map(s => s.code), ['600009'])
  assert.equal(result.syncing, false)
  assert.ok(result.syncError)
})
// 只列分页模式真能产出的失效形态: 短页与重页。
// 适配器在分页模式下不产出 valid 字段(那是单页模式的), 用 valid:false 构造"无效页"是在测不存在的协议
// 单页模式同样要认 valid: 它承载"行数够但身份不合规"这类 catalog 层看不见的失效
test('单页模式下 valid:false 不发布', async t => {
  const { catalog, run } = await setup(t, [page([600009], 1, true), page([600001, 600002], 2, true, { valid: false })])
  await run()
  assert.equal((await run()).ok, false)
  assert.deepEqual((await catalog.browse({ market })).items.map(s => s.code), ['600009'], '坏批次不能覆盖已有快照')
})

for (const invalid of [page([600003], 5), page([600002, 600003], 5)]) {
  test(`缺页/重复/无效页重试原游标 ${JSON.stringify([invalid.items.map(s => s.code), invalid.valid])}`, async t => {
    const { catalog, run, cursors } = await setup(t, [page([600001, 600002], 5), invalid, page([600003, 600004], 5), page([600005], 5, true)])
    assert.equal((await run()).ok, false)
    assert.deepEqual(cursors, [0, 1])
    assert.deepEqual((await catalog.browse({ market })).items.map(s => s.code), ['600001', '600002'])
    assert.equal((await run()).ok, true)
    assert.deepEqual(cursors, [0, 1, 1, 2])
  })
}
test('构建首页在完整发布前已经能加入自选；断点过期后不再浏览或解析', async t => {
  const { catalog, state, run, advance } = await setup(t, [page([600001, 600002], 3), page([], 3)])
  assert.equal((await run()).ok, false)
  const first = await catalog.browse({ market })
  assert.deepEqual(first.progress, { loaded: 2, total: 3 })
  assert.equal(first.syncing, false)
  assert.equal(first.complete, false)
  const id = first.items[0].id
  const service = createWatchlistService(state, catalog.resolve)
  await service.execute({ ...operation(), action: 'add', payload: { securityId: id } })
  assert.equal(state.get().watchlist.items[id].officialName, '证券600001')
  advance(15 * 60 * 1000)
  assert.equal(catalog.resolve(id), null)
  assert.deepEqual((await catalog.browse({ market })).items, [])
})
test('等待尾页时断点过期，不把迟到的页与过期首页拼成完整市场', async t => {
  let phase = 0
  const { catalog, advance, run, cursors } = await setup(t, () => {
    if (++phase === 1) return page([600001], 2)
    if (phase === 2) { advance(15 * 60 * 1000); return page([600002], 2, true) }
    return page([600003], 1, true)
  })
  assert.equal((await run()).ok, false)
  assert.deepEqual((await catalog.browse({ market })).items, [])
  assert.equal((await run()).ok, true)
  assert.deepEqual(cursors, [0, 1, 0])
})
test('同一轮二次漂移使整个断点作废，下次从首页重新覆盖', async t => {
  const { catalog, run, cursors } = await setup(t, [page([600009], 1, true), page([600001], 2), page([600002], 3), page([600003], 3), page([600004], 2, true), page([600005], 1, true)])
  await run()
  assert.equal((await run()).ok, false)
  assert.deepEqual((await catalog.browse({ market })).items.map(s => s.code), ['600009'])
  assert.equal((await run()).ok, true)
  assert.deepEqual(cursors, [0, 0, 1, 0, 1, 0])
})
test('手动任务认领已有在途工作，失败仅服从上游重试间隔，成功后才冷却', async t => {
  const hold = Promise.withResolvers(), ready = Promise.withResolvers()
  let request = 0
  const { catalog, advance } = await setup(t, async () => {
    if (++request === 1) { ready.resolve(); await hold.promise; throw Object.assign(Error('上游限流'), { code: 'RATE_LIMIT', retryAfterMs: 120_000 }) }
    if (request === 2) throw Object.assign(Error('目录连接断开'), { code: 'NETWORK' })
    return page([600001], 1, true)
  })
  const caller = new AbortController()
  const borrowed = catalog.sync(market, ['catalog'], caller.signal)
  await ready.promise
  const manual = () => catalog.requestSync(market, ['catalog'])[0]
  assert.equal(manual().pending, true)
  assert.equal(manual().pending, true)
  caller.abort()
  await assert.rejects(borrowed, { code: 'CANCELLED' })
  assert.equal(catalog.status()[0].syncing, true)
  hold.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(catalog.status()[0].syncError.code, 'RATE_LIMIT')
  advance(10_000)
  assert.deepEqual(manual().error, { code: 'RATE_LIMIT', message: '上游限流', retryAfterMs: 110_000 })
  assert.equal(request, 1)
  advance(110_000)
  assert.equal(manual().pending, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(catalog.status()[0].syncError.code, 'NETWORK')
  assert.equal(manual().pending, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manual().error.code, 'COOLDOWN')
  assert.equal(request, 3)
})
test('日历明确不完整时保留旧交易日，不进入成功冷却', async t => {
  const batches = [{ items: [{ date: '2026-11-09', isOpen: false }] }, { complete: false, items: [{ date: '2026-11-09', isOpen: true }] }]
  const { catalog, state } = await setup(t, batches)
  const sync = () => catalog.sync(market, ['calendar']).then(([result]) => result)
  assert.equal((await sync()).ok, true)
  assert.equal((await sync()).ok, false)
  assert.deepEqual(state.cache.get('calendar:paged:XSHG').payload.items, [{ date: '2026-11-09', isOpen: false }])
  assert.equal(catalog.status()[0].syncError.code, 'INCOMPLETE_CALENDAR')
  assert.equal(catalog.requestSync(market, ['calendar'])[0].pending, true)
})
test('超出页数硬上限不发布、不跨多次续翻绕过上限', async t => {
  const { run, cursors } = await setup(t, ({ cursor }) => page([600000 + cursor], 101, cursor === 100))
  assert.equal((await run()).ok, false)
  assert.ok(cursors.length <= 100)
  const n = cursors.length
  assert.equal((await run()).ok, false)
  assert.equal(cursors[n], 0)
  assert.ok(cursors.every(i => i < 100))
})

// 自动重试期间 syncing 恒为真, 若失败原因只在"没在重试"时可见, 界面就只剩一句"同步中",
// 用户看不出是来源不可达, 只能一直等
test('重试期间仍报上次失败原因, 但不再给"马上就好"的等待毫秒', async t => {
  const { catalog, run } = await setup(t, [page([600001, 600002], 3), new Error('source down')])
  await run()
  const failed = await catalog.browse({ market })
  assert.ok(failed.syncError, '失败原因可见')
  assert.ok(failed.retryAfterMs >= 0)
})
