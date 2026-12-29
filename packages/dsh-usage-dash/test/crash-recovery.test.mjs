// 崩溃恢复:写前日志重放、日志轮转前崩溃的幂等、回填会话原子提交、
// 启动只做增量回扫(不因遗留标记整库重建,也不清掉宿主已读不到日志的旧会话数据)。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { UsageCollector } from '../src/collector.js'
import { MutationJournal } from '../src/journal.js'
import { UsageStore, dayKey } from '../src/store.js'

const roots = []
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'usage-crash-'))
  roots.push(root)
  return root
}
process.on('exit', () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})
// 回扫的直读档案会按 DSH_HOME 枚举宿主会话,测试必须指向空目录而不是真实 ~/.dsh
const ISOLATED_HOME = freshRoot()
process.env.DSH_HOME = ISOLATED_HOME

const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()
const NOW = local(2026, 8, 3, 12, 0)
const T = local(2026, 8, 2, 10, 0)
const DAY = dayKey(T)
const FACILITY = { open: async () => { throw new Error('host domain unused by local storage') } }
const makeStore = (root, now = NOW) => new UsageStore(FACILITY, { now: () => now, root })
const tokenSample = (time, input, extra = {}) => ({
  time,
  model: 'deepseek/deepseek-chat',
  inputTokens: input,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...extra,
})
const sumInput = (rows) => rows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0)
const dayInput = async (store) => sumInput(await store.rangeRows('D', DAY, DAY))

test('日志已落盘但未轮转就崩溃:重放旧日志不重复计数', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  await store.record(tokenSample(T, 10))
  await store.record(tokenSample(T, 10))
  // 记下已包含全部数据的日志:随后 flush 成功但模拟轮转前崩溃,把旧日志放回
  const staleJournal = readFileSync(join(root, 'journal.jsonl'), 'utf8')
  await store.flushNow()
  assert.equal(await dayInput(store), 20)
  assert.equal(existsSync(join(root, 'journal.jsonl')), false, '落盘成功后日志轮转清空')
  clearTimeout(store.flushTimer)
  writeFileSync(join(root, 'journal.jsonl'), staleJournal)

  const restarted = makeStore(root)
  await restarted.readyPromise()
  assert.equal(await dayInput(restarted), 20, '绝对行重放覆盖而非累加')
  clearTimeout(restarted.flushTimer)

  const again = makeStore(root)
  await again.readyPromise()
  assert.equal(await dayInput(again), 20, '再次重启仍不双计')
})

test('回填会话数据与会话 seen 同一条日志提交:未提交前崩溃不留下半份数据', async () => {
  const root = freshRoot()
  const buffered = makeStore(root)
  await buffered.readyPromise()
  await buffered.record(tokenSample(T, 10), { backfillSession: 'session-a' })
  await buffered.recordSession('session-a', T, { backfillSession: 'session-a' })
  clearTimeout(buffered.flushTimer)
  // 未 markSeen 就崩溃:暂存不在日志里,重启后既无行也无 seen,可安全重扫
  const beforeCommit = makeStore(root)
  await beforeCommit.readyPromise()
  assert.equal(await dayInput(beforeCommit), 0)
  assert.equal((await beforeCommit.seenSessions()).size, 0)
  clearTimeout(beforeCommit.flushTimer)

  await buffered.markSeenSessions(['session-a'])
  // 已提交但未落盘就崩溃:日志里数据与 seen 一起恢复
  const afterCommit = makeStore(root)
  await afterCommit.readyPromise()
  assert.equal(await dayInput(afterCommit), 10)
  assert.deepEqual([...(await afterCommit.seenSessions())], ['session-a'])
  const sessions = await afterCommit.sessionRangeRows('D', DAY, DAY)
  assert.deepEqual(sessions[0].sessions, ['session-a'])
  clearTimeout(afterCommit.flushTimer)
  clearTimeout(buffered.flushTimer)
})

// 宿主 persistence 句柄形状(与 reset-live-overlap 测试同契约)
function fakeHostPersistence(definitions) {
  const byId = new Map(definitions.map((def) => [def.id, def]))
  return {
    async list() {
      return definitions.map((def) => ({ header: { id: def.id }, revision: {} }))
    },
    async open(id) {
      const def = byId.get(id)
      if (!def) throw new Error(`session "${id}" not found`)
      return {
        header: { id: def.id },
        inheritedEventCount: 0,
        async read(offset, length) {
          if (def.fail) throw new Error(def.fail)
          const all = def.events ?? []
          const start = typeof offset === 'number' && offset > 0 ? offset : 0
          return { eventState: 'detached', events: all.slice(start, typeof length === 'number' ? start + length : undefined) }
        },
        async close() {},
      }
    },
  }
}
function fakeCtx(persistence) {
  const listeners = new Map()
  return {
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: persistence,
    on(event, listener) {
      listeners.set(event, listener)
    },
  }
}
const messageEvent = (seq, turn, input, time) => ({
  type: 'assistant/message',
  seq,
  time,
  data: {
    turn,
    step: 0,
    usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    message: {},
  },
})

test('启动只做增量回扫:未落盘实时数据由日志恢复,宿主日志读不到的旧会话数据不被清空', async () => {
  const root = freshRoot()
  const oldLog = [messageEvent(0, 1, 100, T), { type: 'turn/end', seq: 1, time: T + 1000, data: {} }]
  const first = makeStore(root)
  await first.readyPromise()
  const collector = new UsageCollector(
    fakeCtx(fakeHostPersistence([{ id: 'session-old', events: oldLog }])),
    first,
  )
  collector.start()
  await collector.rescanForBoot()
  await first.flushNow()
  assert.equal(await dayInput(first), 100, '前提:旧会话已回填并落盘')
  assert.deepEqual([...(await first.seenSessions())], ['session-old'])

  // 崩溃前未落盘的实时样本:只在写前日志里
  await first.record(tokenSample(T + 2000, 7), { live: true, liveSession: 'session-new', liveSeq: 4 })
  clearTimeout(first.flushTimer)
  // 旧版本遗留的整库重建标记:新版本启动时清掉,不作为重建依据
  writeFileSync(join(root, '.live-dirty'), '')

  const restarted = makeStore(root)
  await restarted.readyPromise()
  assert.equal(existsSync(join(root, '.live-dirty')), false, '遗留标记被清理')
  assert.equal(await dayInput(restarted), 107, '日志重放恢复未落盘实时样本')

  // 重启后的宿主:旧会话日志已读不出(损坏/删除),另有一个从未见过且读不出的会话
  const second = new UsageCollector(
    fakeCtx(fakeHostPersistence([
      { id: 'session-old', fail: 'session log corrupt' },
      { id: 'session-unknown', fail: 'session log missing' },
    ])),
    restarted,
  )
  second.start()
  await second.rescanForBoot()
  assert.equal(await dayInput(restarted), 107, '回扫不得整库清空已有数据')
  assert.deepEqual([...(await restarted.seenSessions())].sort(), ['session-old'], '旧会话仍标记为已回扫')
  clearTimeout(restarted.flushTimer)
})

test('自动与手动增量回扫都不清除宿主已删除会话的历史数据', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  const first = new UsageCollector(
    fakeCtx(fakeHostPersistence([{ id: 'session-old', events: [messageEvent(0, 1, 100, T)] }])),
    store,
  )
  await first.rescanForBoot()
  assert.equal(await dayInput(store), 100)

  // 宿主已删除旧会话:仅剩新会话;自动增量回扫只补新会话
  const second = new UsageCollector(
    fakeCtx(fakeHostPersistence([{ id: 'session-new', events: [messageEvent(0, 1, 7, T + 1000)] }])),
    store,
  )
  await second.rescanForBoot()
  assert.equal(await dayInput(store), 107, '旧会话数据保留,新会话只补一次')
  assert.deepEqual([...(await store.seenSessions())].sort(), ['session-new', 'session-old'])

  // 手动增量回扫同样只补未记录会话,不重放已见会话
  const third = new UsageCollector(
    fakeCtx(fakeHostPersistence([
      { id: 'session-old', events: [messageEvent(0, 1, 100, T)] },
      { id: 'session-new', events: [messageEvent(0, 1, 7, T + 1000)] },
      { id: 'session-latest', events: [messageEvent(0, 1, 3, T + 2000)] },
    ])),
    store,
  )
  await third.rescan()
  assert.equal(await dayInput(store), 110, '已记录会话不重复计入,只补新会话')
  clearTimeout(store.flushTimer)
})

test('日志恢复的实时边界使空 seen 状态不再判孤儿,重启后实时行保留', async () => {
  const root = freshRoot()
  const crashed = makeStore(root)
  await crashed.readyPromise()
  await crashed.record(tokenSample(T, 10), { live: true, liveSession: 'session-live', liveSeq: 5 })
  await crashed.recordSession('session-live', T, { live: true, liveSession: 'session-live', liveSeq: 5 })
  clearTimeout(crashed.flushTimer)

  const restarted = makeStore(root)
  await restarted.readyPromise()
  assert.equal(restarted.orphanResetPending, false, '有 liveFirstSeq 时不是旧孤儿态')
  assert.equal(await dayInput(restarted), 10, '日志恢复的实时行仍在')
  const sessions = await restarted.sessionRangeRows('D', DAY, DAY)
  assert.deepEqual(sessions[0].sessions, ['session-live'], '实时会话索引一并保留')
  assert.deepEqual(restarted.readCursor().liveFirstSeq, { 'session-live': 5 }, '实时边界保留')
  assert.equal(await dayInput(restarted), 10)

  await restarted.flushNow()
  clearTimeout(restarted.flushTimer)
  const again = makeStore(root)
  await again.readyPromise()
  assert.equal(again.orphanResetPending, false, '落盘后再次重启仍不判孤儿')
  assert.equal(await dayInput(again), 10, '落盘后重启数据仍在')
  clearTimeout(again.flushTimer)
})

test('日志加载丢弃半写尾部并修复,后续追加不接在坏行后', () => {
  const root = freshRoot()
  const path = join(root, 'journal.jsonl')
  const journal = new MutationJournal(path)
  journal.append({ ops: [] })
  journal.close()
  writeFileSync(path, `${readFileSync(path, 'utf8')}{"seq":2,"ops":[`)

  const repaired = new MutationJournal(path)
  assert.deepEqual(repaired.load().map((entry) => entry.seq), [1])
  repaired.append({ ops: [] })
  repaired.close()

  const reloaded = new MutationJournal(path)
  assert.deepEqual(reloaded.load().map((entry) => entry.seq), [1, 2])
  reloaded.close()
})

test('日志最后一行缺换行符时加载修复,下一次追加不会拼成坏行', () => {
  const root = freshRoot()
  const path = join(root, 'journal.jsonl')
  writeFileSync(path, JSON.stringify({ seq: 1, ops: [] }))
  const repaired = new MutationJournal(path)
  assert.deepEqual(repaired.load().map((entry) => entry.seq), [1])
  repaired.append({ ops: [] })
  repaired.close()
  assert.deepEqual(new MutationJournal(path).load().map((entry) => entry.seq), [1, 2])
})

test('日志轮转只丢连续前缀,保留未落盘游标的旧条目时不跳过后续数据条目', () => {
  const root = freshRoot()
  const path = join(root, 'journal.jsonl')
  const journal = new MutationJournal(path)
  journal.append({ ops: [], live: { sid: 'session-a', seq: 1 } })
  journal.append({ ops: [] })
  journal.append({ ops: [] })
  journal.rotate(3, 0)
  assert.deepEqual(journal.entries.map((entry) => entry.seq), [1, 2, 3])
  journal.rotate(3, 3)
  assert.deepEqual(journal.entries, [])
  assert.equal(existsSync(path), false)
})

test('同一会话持续实时写入且每次落盘后日志轮转清空,不会无界增长', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  for (let i = 0; i < 3; i += 1) {
    await store.record(tokenSample(T, 1), { live: true, liveSession: 'session-live', liveSeq: 5 })
    await store.flushNow()
  }
  assert.equal(await dayInput(store), 3)
  assert.equal(existsSync(join(root, 'journal.jsonl')), false)
  clearTimeout(store.flushTimer)
})

test('writeGlobal 合并旧快照:新实时边界与会话进度不被旧游标整值覆盖', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  await store.record(tokenSample(T, 10), { live: true, liveSession: 'session-live', liveSeq: 3 })
  await store.markSeenSessions(['session-old'])
  await store.flushNow()
  // 等同旧库迁移用旧 snapshot.global 覆盖当前游标
  await store.writeGlobal(['session-old'], {}, 0, 0)
  assert.deepEqual(store.cursorState().liveFirstSeq, { 'session-live': 3 })
  assert.deepEqual(store.cursorState().backfilledSessions, ['session-old'])
  clearTimeout(store.flushTimer)
})

test('重置前的备份快照先落盘,重启后仍可回退', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  await store.record(tokenSample(T, 100))
  await store.flushNow()
  await store.reset(new Map())
  assert.equal(await dayInput(store), 0)
  clearTimeout(store.flushTimer)

  const restarted = makeStore(root)
  await restarted.readyPromise()
  const info = restarted.backupInfo()
  assert.equal(info.available, true, '重启后备份快照仍可用')
  assert.equal(info.rows > 0, true)
  await restarted.restoreFromBackup()
  assert.equal(await dayInput(restarted), 100, '回退到重置前的数据')
  clearTimeout(restarted.flushTimer)
})

test('备份回退期间到达的实时样本等回退结束后写入,不被清表窗口丢掉', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  await store.record(tokenSample(T, 100))
  await store.flushNow()
  await store.reset(new Map())
  await store.record(tokenSample(T, 6))
  await store.flushNow()
  // 备份是重置前快照(100);当前态 6 会在 restore 开始时覆盖备份作为新的回退点

  const original = store.storage.buckets.flush.bind(store.storage.buckets)
  let delayed = false
  store.storage.buckets.flush = async () => {
    if (!delayed) {
      delayed = true
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return original()
  }
  const restoring = store.restoreFromBackup()
  await new Promise((resolve) => setTimeout(resolve, 5))
  const recording = store.record(tokenSample(T, 7), { live: true, liveSession: 'session-window', liveSeq: 2 })
  await Promise.all([restoring, recording])
  assert.equal(await dayInput(store), 107, '快照 100 保留,回退窗口内样本 7 在回退后写入')
  clearTimeout(store.flushTimer)
})

test('分片与游标写盘串行:并发 flushBatch/flushAll 不会重叠写同一分片', async () => {
  const root = freshRoot()
  const store = makeStore(root)
  await store.readyPromise()
  await store.record(tokenSample(T, 1))
  let active = 0
  let maxActive = 0
  const original = store.storage.buckets.flush.bind(store.storage.buckets)
  store.storage.buckets.flush = async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 15))
    try {
      return await original()
    } finally {
      active -= 1
    }
  }
  await Promise.all([store.flushBatch(), store.flushAll(), store.flushBatch()])
  assert.equal(maxActive, 1)
  clearTimeout(store.flushTimer)
})
