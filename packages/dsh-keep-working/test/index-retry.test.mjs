// 启动扫描只跑一轮:不再按 1s→60s 退避重扫目录
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 扫描日志按 DSH_HOME 落盘:不隔离就会写进真实 home,污染生产诊断日志
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'keep-working-retry-'))

import { apply } from '../src/index.js'

function createClock(start = 1_000_000) {
  let now = start
  let nextId = 0
  const timers = new Map()
  return {
    timers,
    now: () => now,
    setTimeout(fn, ms) {
      const id = (nextId += 1)
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    async runNext() {
      const [id, timer] = timers.entries().next().value
      timers.delete(id)
      now += timer.ms
      await timer.fn()
      return timer.ms
    },
  }
}

function createContext(query) {
  const effects = []
  return {
    effects,
    ctx: {
      logger: { info() {}, warn() {}, error() {} },
      agents: { get: () => undefined, list: () => [] },
      on: () => () => {},
      effect: (factory) => {
        const dispose = factory()
        effects.push(dispose)
        return dispose
      },
      fiber: { state: 2 },
      get(name) {
        if (name === 'sessionQuery') return query
        if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
        return undefined
      },
      inject: () => {},
    },
  }
}

test('启动扫描只跑一轮:服务未就绪也不重扫目录', async () => {
  const clock = createClock()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realNow = Date.now
  let lists = 0
  const { ctx, effects } = createContext({
    listSessions: async () => {
      lists += 1
      return []
    },
    observeSession: async () => undefined,
  })
  globalThis.setTimeout = clock.setTimeout
  globalThis.clearTimeout = clock.clearTimeout
  Date.now = clock.now
  try {
    await apply(ctx, { scanOnBoot: true, freshMs: 120_000 })
    const delays = []
    while (clock.timers.size > 0) delays.push(await clock.runNext())
    assert.deepEqual(delays, [5_000], '冷启动只排一次扫描,失败不再退避重试')
    assert.equal(lists, 1)
  } finally {
    for (const dispose of effects) dispose?.()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    Date.now = realNow
  }
})

test('设置更新不重开已收工的一轮,只有重新开启扫描才重开', async () => {
  const clock = createClock()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realNow = Date.now
  let lists = 0
  const listeners = new Map()
  const { ctx, effects } = createContext({
    listSessions: async () => {
      lists += 1
      return []
    },
    observeSession: async () => undefined,
  })
  ctx.on = (name, handler) => {
    listeners.set(name, handler)
    return () => listeners.delete(name)
  }
  globalThis.setTimeout = clock.setTimeout
  globalThis.clearTimeout = clock.clearTimeout
  Date.now = clock.now
  try {
    await apply(ctx, { scanOnBoot: true, freshMs: 120_000 })
    await clock.runNext()
    assert.equal(lists, 1)
    assert.equal(clock.timers.size, 0, '一轮之后不再留定时器')

    listeners.get('loader/volatile-update')?.()
    await Promise.resolve()
    assert.equal(clock.timers.size, 0, '普通设置更新不得重开已经收工的一轮')
  } finally {
    for (const dispose of effects) dispose?.()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    Date.now = realNow
  }
})
