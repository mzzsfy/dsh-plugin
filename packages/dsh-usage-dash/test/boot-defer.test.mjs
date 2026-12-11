// 启动回扫调度测试:宿主未就绪不跑、卸载后即使就绪也不跑、无 appReady 时退化
// 为下一个宏任务;回扫逐会话让出事件循环,避免长同步任务独占启动窗口。

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'

import { UsageCollector, scheduleAfterReady as scheduleAfterReadyReal } from '../src/collector.js'
import { waitForIdle } from '../src/collector.js'

// 排期用例只验证「就绪前不起、就绪后起一次」;空闲探测单独有waitForIdle 的用例,
// 这里给个立即完成的替身,让这些用例在毫秒级跑完
const scheduleAfterReady = (ctx, run) => scheduleAfterReadyReal(ctx, run, () => Promise.resolve())

// 被测横幅走 console.log:用例内静音,免测试输出被启动日志淹没
const originalLog = console.log
before(() => {
  console.log = () => {}
})
after(() => {
  console.log = originalLog
})

const tick = () => new Promise((resolve) => setImmediate(resolve))

// 宿主就绪信号的最小心跳面:onReady 注册即返回取消
function fakeReady() {
  const listeners = new Set()
  return {
    onReady(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fire() {
      for (const listener of [...listeners]) listener()
    },
    get size() {
      return listeners.size
    },
  }
}

const ctxWith = (ready) => ({ get: (name) => (name === 'appReady' ? ready : undefined) })

test('scheduleAfterReady:就绪回调触发前不起扫描', async () => {
  const ready = fakeReady()
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  await tick()
  assert.equal(runs, 0)
  ready.fire()
  await boot.promise
  assert.equal(runs, 1)
})

test('scheduleAfterReady:卸载取消后即使就绪也不起扫描', async () => {
  const ready = fakeReady()
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  boot.cancel()
  ready.fire()
  await boot.promise
  assert.equal(runs, 0)
  assert.equal(ready.size, 0)
})

test('scheduleAfterReady:宿主已就绪时同步起扫描', async () => {
  // 热重载路径:onReady 立即回调,且此时 cancel 尚未赋值
  const ready = {
    onReady(listener) {
      listener()
      return () => {}
    },
  }
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  await boot.promise
  assert.equal(runs, 1)
  assert.doesNotThrow(() => boot.cancel())
})

test('scheduleAfterReady:同步就绪后同 tick 取消则不扫描', async () => {
  // 微任务复查 cancelled 的由来:commit 与 teardown 可能落在同一段同步代码内
  const ready = {
    onReady(listener) {
      listener()
      return () => {}
    },
  }
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  boot.cancel()
  await boot.promise
  assert.equal(runs, 0)
})

test('scheduleAfterReady:onReady 返回空 disposer 时取消不报错', async () => {
  let runs = 0
  const boot = scheduleAfterReady(ctxWith({ onReady: () => undefined }), () => {
    runs += 1
  })
  assert.doesNotThrow(() => boot.cancel())
  await boot.promise
  assert.equal(runs, 0)
})

test('scheduleAfterReady:appReady 为 null 时退化为下一个宏任务', async () => {
  let runs = 0
  const boot = scheduleAfterReady({ get: () => null }, () => {
    runs += 1
  })
  await boot.promise
  assert.equal(runs, 1)
})

test('scheduleAfterReady:宿主无 appReady 时退化为下一个宏任务', async () => {
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(undefined), () => {
    runs += 1
  })
  assert.equal(runs, 0)
  await boot.promise
  assert.equal(runs, 1)
})

test('scheduleAfterReady:扫描异常透出为 rejection', async () => {
  const ready = fakeReady()
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    throw new Error('boom')
  })
  ready.fire()
  await assert.rejects(boot.promise, /boom/)
})

// 回扫最小依赖面:游标、样本落盘与索引标记由内存态承接
function fakeStore() {
  const state = { seen: new Set(), live: new Map(), samples: [], index: [] }
  return {
    state,
    orphanResetPending: false,
    async readyPromise() {},
    async seenSessions() {
      return new Set(state.seen)
    },
    async liveSequences() {
      return new Map(state.live)
    },
    async markSeenSessions(ids) {
      for (const id of ids) state.seen.add(id)
    },
    async record(sample) {
      state.samples.push(sample)
    },
    async recordSession(id, time, options = {}) {
      state.index.push([id, time, options.subagent === true ? 'subagent' : 'session'])
    },
    async flushNow() {},
    async markSubagentIndexed() {},
  }
}

// 逐会话让出的观测手段:统计本进程内 setImmediate 的挂载次数
function countSetImmediate() {
  const original = globalThis.setImmediate
  let count = 0
  globalThis.setImmediate = (fn, ...args) => {
    count += 1
    return original(fn, ...args)
  }
  return {
    get count() {
      return count
    },
    restore() {
      globalThis.setImmediate = original
    },
  }
}

test('backfill:每个会话结束后让出一次事件循环', async () => {
  const store = fakeStore()
  const collector = new UsageCollector({ sessions: { list: () => [] } }, store)
  const reader = (count) => ({
    async list() {
      return Array.from({ length: count }, (_, index) => ({ id: `s${index}` }))
    },
    async readLog() {
      return { inheritedEventCount: 0, events: [], derived: false }
    },
  })
  // 两轮不同会话数的增量差 = 逐会话让出次数,抵消测试框架自身的 setImmediate 噪声
  // (噪声落在测量窗口内会抬高读数、压低差值,故断言只取下界)
  const probe = countSetImmediate()
  try {
    await collector.backfill(reader(2), { list: () => [] })
    const afterTwo = probe.count
    await collector.backfill(reader(5), { list: () => [] })
    const afterFive = probe.count
    assert.ok(afterFive - afterTwo >= 5 - 2, `5 会话应比 2 会话多让出至少 3 次,实际 ${afterFive - afterTwo}`)
  } finally {
    probe.restore()
  }
  assert.equal(store.state.seen.size, 5)
})

test('backfill:无用量样本的会话也写会话索引行,不能被整轮漏掉', async () => {
  // Given 只有工具事件、没产出任何 token 样本的会话 When 回扫 Then 索引里仍有这些会话。
  // 只按 sample 写索引会让「会话数量」系统性偏少——本机实测 6481 个已扫会话只落了 2027 行
  const store = fakeStore()
  const collector = new UsageCollector({ sessions: { list: () => [] } }, store)
  const reader = {
    async list() {
      return [{ id: 'no-token', derived: true }]
    },
    async readLog() {
      return { inheritedEventCount: 0, events: [{ time: Date.UTC(2026, 11, 10, 9), type: 'tool/call' }], derived: true }
    },
  }
  await collector.backfill(reader, { list: () => [] })
  const subagentRows = store.state.index.filter(([id, , column]) => id === 'no-token' && column === 'subagent')
  assert.equal(subagentRows.length, 1, '无样本的子会话仍要落一条 subagent 索引行')
})

test('indexSessions:每个会话结束后让出一次事件循环', async () => {
  const store = fakeStore()
  const collector = new UsageCollector({ sessions: { list: () => [] } }, store)
  const reader = (count) => ({
    async list() {
      return Array.from({ length: count }, (_, index) => ({ id: `i${index}`, header: { id: `i${index}` } }))
    },
    async readLog() {
      return { inheritedEventCount: 0, events: [], derived: false }
    },
  })
  const probe = countSetImmediate()
  try {
    await collector.indexSessions(reader(2))
    const afterTwo = probe.count
    await collector.indexSessions(reader(4))
    const afterFour = probe.count
    // indexSessions 无游标,第二轮全量重扫 4 个会话,故增量恰为 4
    assert.ok(afterFour - afterTwo >= 4, `4 会话应让出至少 4 次,实际 ${afterFour - afterTwo}`)
  } finally {
    probe.restore()
  }
})

test('backfill:让出判据按时间片而非事件数', async () => {
  const store = fakeStore()
  const collector = new UsageCollector({ sessions: { list: () => [] } }, store)
  // 时钟每次前移 10ms(超过 8ms 片长):每个事件处理完都应让出一次,
  // 按事件数记账的实现(2000 一条)在这里只会让出 0 次
  const realNow = performance.now
  let clock = 0
  performance.now = () => (clock += 10)
  const probe = countSetImmediate()
  try {
    const events = Array.from({ length: 5 }, (_, seq) => ({ type: 'noop', seq, time: 1700000000000 + seq }))
    const reader = {
      async list() {
        return [{ id: 'big' }]
      },
      async readLog() {
        return { inheritedEventCount: 0, events, derived: false }
      },
    }
    await collector.backfill(reader, { list: () => [] })
    assert.ok(probe.count >= events.length, `${events.length} 个超时事件应各让出一次,实际 ${probe.count}`)
  } finally {
    probe.restore()
    performance.now = realNow
  }
})

test('backfill:时钟不前进时不在事件流内让出', async () => {
  const store = fakeStore()
  const collector = new UsageCollector({ sessions: { list: () => [] } }, store)
  // 冻结时钟:事件流内一次都不该让出,只剩每个会话结束那一次
  const realNow = performance.now
  performance.now = () => 0
  const probe = countSetImmediate()
  try {
    const events = Array.from({ length: 20 }, (_, seq) => ({ type: 'noop', seq, time: 1700000000000 + seq }))
    const reader = {
      async list() {
        return [{ id: 'small' }]
      },
      async readLog() {
        return { inheritedEventCount: 0, events, derived: false }
      },
    }
    await collector.backfill(reader, { list: () => [] })
    assert.equal(probe.count, 1, `冻结时钟下只应有会话结束的 1 次让出,实际 ${probe.count}`)
  } finally {
    probe.restore()
    performance.now = realNow
  }
})

test('scheduleAfterReady:同步回调后再抛错不重复起扫描', async () => {
  // 重入守卫:宿主先回调再抛错时,退化分支不得再起一轮
  const ready = {
    onReady(listener) {
      listener()
      throw new Error('disposer 标记失败')
    },
  }
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  await boot.promise
  await tick()
  assert.equal(runs, 1)
})

test('scheduleAfterReady:注册抛错时退化为宏任务且只跑一次', async () => {
  const ready = {
    onReady() {
      throw new Error('注册失败')
    },
  }
  let runs = 0
  const boot = scheduleAfterReady(ctxWith(ready), () => {
    runs += 1
  })
  await boot.promise
  await tick()
  assert.equal(runs, 1)
})

test('waitForIdle:循环被同步大块占住时一直不放行,空下来才放行', async () => {
  // Given 一段持续占用主线程的同步活(等价宿主解压) When 等空闲 Then 期间不放行
  let released = false
  const waiter = waitForIdle().then(() => { released = true })
  const busyUntil = Date.now() + 900
  const block = () => {
    const spin = Date.now() + 300
    while (Date.now() < spin) { /* 同步占满,定时器会被推迟 */ }
    if (Date.now() < busyUntil) setImmediate(block)
  }
  block()
  await tick()
  assert.equal(released, false, '忙碌期不得放行')
  await waiter
  assert.equal(released, true, '循环空下来后放行')
})
