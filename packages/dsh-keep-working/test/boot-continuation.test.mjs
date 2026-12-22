import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

const ids = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`)

async function boot(t, sessions, { config, discover, observe, archives = () => [] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'keep-working-boot-continuation-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const timers = new Map()
  const agents = new Map()
  const effects = []
  const listeners = new Map()
  const start = 1_000_000
  let now = start
  let next = 0
  const h = {
    lists: 0, reads: [], sent: [], timers, listeners,
    advance(ms) { now += ms },
    async tick() {
      assert.ok(timers.size, '应有后续批次')
      const [id, { fn, ms }] = timers.entries().next().value
      timers.delete(id)
      now += ms
      await fn()
      return ms
    },
    async drain() {
      const delays = []
      while (timers.size && delays.length < 12) delays.push(await h.tick())
      assert.equal(timers.size, 0, '不能在失败或空列表时自旋')
      return delays
    },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose?.() },
    log: () => readFileSync(join(home, 'keep-working-scan.log'), 'utf8'),
  }
  t.after(() => {
    h.dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    timers.set(++next, { fn, ms })
    return next
  })
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id))
  const query = {
    async listSessions() {
      h.lists += 1
      discover?.(h)
      return sessions.map((id) => ({ header: { id } }))
    },
    async observeSession(id) {
      h.reads.push(id)
      observe?.(h, id)
      return { header: { id }, events: [{ seq: 1, time: start, type: 'turn/start', data: { turn: 1 } }] }
    },
  }
  const registry = { get archivedSessionIds() { return archives() } }
  await apply({
    logger: { info() {}, warn() {} },
    agents: {
      get: (id) => agents.get(id),
      async resume({ resumeSessionId: id }) {
        agents.set(id, { session: { id, seq: 2 }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: () => h.sent.push(id) })
      },
      list: () => [...agents.keys()],
    },
    get(name) {
      if (name === 'sessionQuery') return query
      if (name === 'workspaceRegistry') return registry
    },
    effect(factory) { effects.push(factory()) },
    fiber: { state: 2, uid: 1 },
    inject() {},
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
  }, { scanOnBoot: true, freshMs: 120_000, pauseWhenOffline: false, ...config })
  return h
}

test('七项现场：发现和前三项耗尽本批时间，续批处理剩余四项且不因排队过期', async (t) => {
  const sessions = ids(7)
  const costs = [18_764, 20_573, 5_110 + 16_833, 80, 80, 80, 80]
  const h = await boot(t, sessions, {
    config: { freshMs: 60_000 },
    discover: (h) => h.advance(2_570),
    observe: (h) => h.advance(costs.shift()),
  })
  await h.tick()
  assert.deepEqual(h.sent, ['s1', 's2', 's3'])
  assert.match(h.log(), /listed=7.*scanned=3.*resumed=3.*remaining=4.*预算/)
  assert.equal((await h.drain()).length, 1)
  assert.equal(h.lists, 1)
  assert.deepEqual(h.reads, sessions)
  assert.deepEqual(h.sent, sessions)
  assert.match(h.log(), /listed=7.*scanned=7.*resumed=7.*remaining=0/)
})

test('发现本身超预算：让出首批后从快照继续，不再枚举', async (t) => {
  const h = await boot(t, ['late'], { discover: (h) => h.advance(60_001) })
  await h.tick()
  assert.deepEqual(h.reads, [])
  await h.drain()
  assert.equal(h.lists, 1)
  assert.deepEqual(h.sent, ['late'])
})

test('默认恢复上限只限制本批成功提交数，设置无变化不重建在途扫描', async (t) => {
  const h = await boot(t, ids(10), { archives: () => ['s1'] })
  await h.tick()
  assert.deepEqual(h.sent, ids(9).slice(1))
  h.listeners.get('loader/volatile-update')()
  await Promise.resolve()
  await h.drain()
  assert.equal(h.lists, 1)
  assert.deepEqual(h.sent, ids(10).slice(1))
})

test('续批定时器在卸载时取消，不能再恢复后续项', async (t) => {
  const h = await boot(t, ids(2), { config: { scanLimit: 1 } })
  await h.tick()
  assert.equal(h.timers.size, 1)
  h.dispose()
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.sent, ['s1'])
})

test('失败会话排到正常项之后，仅重试自身并在三次后停止', async (t) => {
  const h = await boot(t, ['bad', 'transient', 'ok'], {
    observe(h, id) {
      if (id === 'bad' || (id === 'transient' && h.reads.length === 2)) throw new Error('读取暂不可用')
    },
  })
  await h.tick()
  assert.deepEqual(h.reads, ['bad', 'transient', 'ok'])
  const delays = await h.drain()
  assert.ok(delays.every((ms) => ms > 0))
  assert.equal(h.lists, 1)
  assert.deepEqual(h.reads, ['bad', 'transient', 'ok', 'bad', 'transient', 'bad'])
  assert.deepEqual(h.sent, ['ok', 'transient'])
  assert.match(h.log(), /remaining=1.*耗尽/)
})

test('候选枚举抛错只重试未成功的发现，成功后正常收工', async (t) => {
  const h = await boot(t, ['a'], { discover(h) { if (h.lists === 1) throw new Error('暂不可用') } })
  await h.drain()
  assert.equal(h.lists, 2)
  assert.deepEqual(h.sent, ['a'])
})

test('归档未就绪时不发现不写入，就绪后仅恢复未归档会话', async (t) => {
  let ready = false
  const h = await boot(t, ['archived', 'ok'], { archives: () => ready ? ['archived'] : undefined })
  await h.tick()
  await h.tick()
  assert.equal(h.lists, 0)
  assert.deepEqual(h.sent, [])
  ready = true
  await h.drain()
  assert.equal(h.lists, 1)
  assert.deepEqual(h.sent, ['ok'])
})

test('归档始终未知时有界退避，不持续扫目录', async (t) => {
  const h = await boot(t, ['never'], { archives: () => { throw new Error('not ready') } })
  const delays = await h.drain()
  assert.ok(delays.length > 1 && delays.every((ms) => ms > 0))
  assert.equal(h.lists, 0)
  assert.deepEqual(h.sent, [])
})

test('扫描中途归档集合变为未就绪：按归档退避重判同一候选，不计入三次失败上限', async (t) => {
  let reads = 0
  const h = await boot(t, ['s1'], {
    archives: () => {
      reads += 1
      // 轮次开头就绪,物化前复核(偶数次)连续三批未就绪
      if (reads % 2 === 0 && reads <= 6) throw new Error('not ready')
      return []
    },
  })
  await h.tick()
  const delays = []
  while (h.timers.size && delays.length < 4) delays.push(await h.tick())
  assert.deepEqual(delays, [5_000, 10_000, 20_000], '中途未就绪走归档退避表,不走 5 秒普通重试')
  assert.deepEqual(h.reads, ['s1', 's1', 's1', 's1'], '同一候选每批重判一次,不重新发现')
  assert.equal(h.lists, 1)
  assert.deepEqual(h.sent, ['s1'], '第四批集合就绪后恢复,前三次未就绪不消耗失败次数')
  assert.doesNotMatch(h.log(), /耗尽/)
})
