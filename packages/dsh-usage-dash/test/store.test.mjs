// store 行为测试:桶键生成、三粒度落桶、写入重试、清理窗口、游标链、强制全量重建。
//
// 存储已改为本地按天分文件(src/usage-storage.js),故测试直接用真实目录,
// 不再用假域句柄。断言外部可观察的行为:落盘文件内容、rangeRows 结果、游标值。
// 故障注入经存储的 onWrite 钩子,与宿主的域无关。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_MINUTE_RETENTION_DAYS,
  GRANULARITY_DAILY,
  GRANULARITY_HOURLY,
  GRANULARITY_MINUTE,
  HOUR_RETENTION_DAYS,
  MINUTE_BUCKET_SPAN_MINUTES,
  MINUTE_RETENTION_MAX_DAYS,
  SESSION_ID_FORMAT_VERSION,
  SUBAGENT_INDEX_VERSION,
  UsageStore,
  WORKSPACE_UNKNOWN,
  __resetSharedStoreForTests,
  clampMinuteRetentionDays,
  decodePerRecordKey,
  encodePerRecordKey,
  rowKey,
  sharedStore,
} from '../src/store.js'
import { shardOf, openUsageStorage } from '../src/usage-storage.js'

// 每个用例独立临时根:存储是文件系统状态,用例之间不能共享
const roots = []
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'usage-store-'))
  roots.push(root)
  return root
}
process.on('exit', () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const local = (y, m, d, hh = 0, mm = 0, ss = 0) => new Date(y, m - 1, d, hh, mm, ss).getTime()
// 夹具时钟固定在样本日次日:样本全部落在留存期内,超期语义由专项用例验证
const FIXED_NOW = local(2026, 8, 3, 0, 0)

/**
 * 建一个用真实本地存储的 store。
 * @param overrides - 覆盖 now/root 等选项;facility 恒为不可用桩,新存储不依赖宿主域。
 */
function makeStore(overrides = {}) {
  const root = overrides.root ?? freshRoot()
  const store = new UsageStore(
    { open: async () => { throw new Error('host domain unused by local storage') } },
    { now: () => FIXED_NOW, ...overrides, root },
  )
  return store
}

/** 读某个表目录下所有分片的内容,合并成一个行映射。 */
function readTable(root, table) {
  const dir = join(root, table)
  if (!existsSync(dir)) return {}
  const merged = {}
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    Object.assign(merged, JSON.parse(readFileSync(join(dir, file), 'utf8')))
  }
  return merged
}

const tokenSample = (time, extra = {}) => ({
  time,
  model: 'deepseek/deepseek-chat',
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 3,
  cacheWriteTokens: 4,
  ...extra,
})

test('token 样本同刻落三粒度三行,行内无 g 字段', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  const buckets = readTable(root, 'buckets')
  const minutes = readTable(root, 'minute')
  const dKey = rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-02', 'deepseek', 'deepseek/deepseek-chat')
  const hKey = rowKey(GRANULARITY_HOURLY, WORKSPACE_UNKNOWN, '2026-08-02T14', 'deepseek', 'deepseek/deepseek-chat')
  const mKey = rowKey(GRANULARITY_MINUTE, WORKSPACE_UNKNOWN, '2026-08-02T14:30', 'deepseek', 'deepseek/deepseek-chat')
  assert.ok(buckets[dKey], '缺日行')
  assert.ok(buckets[hKey], '缺小时行')
  assert.ok(minutes[mKey], '缺分钟行')
  for (const row of [buckets[dKey], buckets[hKey], minutes[mKey]]) {
    assert.equal(row.inputTokens, 10)
    assert.equal(row.outputTokens, 20)
    assert.equal(row.cacheReadTokens, 3)
    assert.equal(row.cacheWriteTokens, 4)
    assert.equal(row.g, undefined, '行内不得带粒度字段')
  }
})

test('同桶多样本合并:pending 累加,一次落盘写全部计数', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.record(tokenSample(local(2026, 8, 2, 14, 38)))
  await store.record(tokenSample(local(2026, 8, 2, 14, 39)))
  await store.flushNow()
  const dKey = rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-02', 'deepseek', 'deepseek/deepseek-chat')
  // 三行(三档)各写一次:新行直接 put,不再走「缺键报错再补」的两次写
  assert.equal(readTable(root, 'buckets')[dKey].inputTokens, 30)
  assert.equal(readTable(root, 'buckets')[dKey].outputTokens, 60)
})

test('turn 样本落合成行:provider default 与 model (turns)', async () => {
  const store = makeStore()
  await store.readyPromise()
  await store.record({ time: local(2026, 8, 2, 14, 37), turn: true })
  await store.flushNow()
  const rows = await store.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].provider, 'default')
  assert.equal(rows[0].model, '(turns)')
  assert.equal(rows[0].turns, 1)
})

test('request 样本只计请求数,无归因落 (unknown)', async () => {
  const store = makeStore()
  await store.readyPromise()
  await store.record({ time: local(2026, 8, 2, 14, 37), request: true, model: 'deepseek/deepseek-chat' })
  await store.flushNow()
  const rows = await store.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(rows[0].requests, 1)
  assert.equal(rows[0].inputTokens, 0)
})

test('token 样本时长落三粒度累加,request 与 turn 行时长恒 0', async () => {
  const store = makeStore()
  await store.readyPromise()
  const at = local(2026, 8, 2, 14, 37)
  await store.record(tokenSample(at, { durationMs: 9000 }))
  await store.record({ time: at, request: true, model: 'deepseek/deepseek-chat' })
  await store.record({ time: at, turn: true })
  await store.flushNow()
  const [daily] = await store.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(daily.durationMs, 9000, 'request/turn 行不带时长')
  const [hourly] = await store.rangeRows('H', '2026-08-02T14', '2026-08-02T14')
  assert.equal(hourly.durationMs, 9000)
})

test('老行缺 durationMs 字段:增量求和不产 NaN', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  // 直接播一行缺字段的旧格式行
  const key = rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-02', 'deepseek', 'deepseek/deepseek-chat')
  store.storage.buckets.put(key, { bucket: '2026-08-02', workspaceId: WORKSPACE_UNKNOWN, provider: 'deepseek', model: 'deepseek/deepseek-chat', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 })
  await store.record(tokenSample(local(2026, 8, 2, 14, 37), { durationMs: 100 }))
  await store.flushNow()
  const [row] = await store.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(row.durationMs, 100)
  assert.ok(!Number.isNaN(row.durationMs))
})

test('decode 配对与首字样本落三粒度累加,timing 样本不重复计 token', async () => {
  const store = makeStore()
  await store.readyPromise()
  const at = local(2026, 8, 2, 14, 37)
  await store.record(tokenSample(at, { decodeTokens: 7, ttftMs: 500 }))
  await store.record({ time: at, model: 'deepseek/deepseek-chat', ttftMs: 300 })
  await store.flushNow()
  const [row] = await store.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(row.inputTokens, 10, 'timing 样本不重复计 token')
  assert.equal(row.decodeTokens, 7)
  assert.equal(row.ttftMs, 800)
  assert.equal(row.ttftSteps, 2)
})

test('写入失败的行留 pending 下轮重试,成功行照常落盘', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  const failed = new Set()
  const bucketKey = rowKey(GRANULARITY_HOURLY, WORKSPACE_UNKNOWN, '2026-08-02T14', 'deepseek', 'deepseek/deepseek-chat')
  store.storage.buckets.onWrite = (key) => {
    if (key !== bucketKey || failed.has(key)) return null
    failed.add(key)
    return new Error('simulated hour failure')
  }
  const errors = []
  store.onFlushError = (err) => errors.push(err)
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  assert.equal(readTable(root, 'buckets')[bucketKey], undefined, '失败行不落盘')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].name, 'AggregateError')
  assert.equal(errors[0].errors.length, 1)
  await store.flushNow()
  assert.ok(readTable(root, 'buckets')[bucketKey], '重试后落盘')
})

test('rangeRows 按粒度前缀与桶串闭区间扫描', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  const put = (g, bucket) => store.storage.buckets.put(
    rowKey(g, WORKSPACE_UNKNOWN, bucket, 'a', 'm'),
    { bucket, workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 },
  )
  put(GRANULARITY_DAILY, '2026-07-31')
  put(GRANULARITY_DAILY, '2026-08-01')
  put(GRANULARITY_DAILY, '2026-08-02')
  put(GRANULARITY_HOURLY, '2026-08-01T10')
  store.storage.minute.put(
    rowKey(GRANULARITY_MINUTE, WORKSPACE_UNKNOWN, '2026-08-01T10:30', 'a', 'm'),
    { bucket: '2026-08-01T10:30', workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 },
  )
  assert.deepEqual((await store.rangeRows('D', '2026-08-01', '2026-08-02')).map((r) => r.bucket).sort(), ['2026-08-01', '2026-08-02'])
  assert.deepEqual((await store.rangeRows('H', '2026-08-01T00', '2026-08-01T23')).map((r) => r.bucket), ['2026-08-01T10'])
  assert.deepEqual((await store.rangeRows('M', '2026-08-01T10:30', '2026-08-01T10:30')).map((r) => r.bucket), ['2026-08-01T10:30'])
})

test('pruneMinutes 按保留窗口清理分钟桶且不碰其他粒度', async () => {
  const root = freshRoot()
  const store = makeStore({ root, now: () => local(2026, 8, 10, 12, 0) })
  await store.readyPromise()
  const putM = (bucket) => store.storage.minute.put(
    rowKey(GRANULARITY_MINUTE, WORKSPACE_UNKNOWN, bucket, 'a', 'm'),
    { bucket, workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 },
  )
  putM('2026-08-01T11:00')
  putM('2026-08-08T12:00')
  putM('2026-08-09T00:00')
  store.storage.buckets.put(rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-01', 'a', 'm'),
    { bucket: '2026-08-01', workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 })
  await store.pruneMinutes(DEFAULT_MINUTE_RETENTION_DAYS)
  const minutes = await store.rangeRows('M', '2026-08-01T00:00', '2026-08-10T23:59')
  assert.deepEqual(minutes.map((r) => r.bucket).sort(), ['2026-08-08T12:00', '2026-08-09T00:00'])
  assert.equal((await store.rangeRows('D', '2026-08-01', '2026-08-01')).length, 1, '日档不受分钟清理影响')
})

test('保留窗口为 0 时分钟桶全部清理', async () => {
  const root = freshRoot()
  const store = makeStore({ root, now: () => local(2026, 8, 10, 12, 0) })
  await store.readyPromise()
  store.storage.minute.put(rowKey(GRANULARITY_MINUTE, WORKSPACE_UNKNOWN, '2026-08-09T23:00', 'a', 'm'),
    { bucket: '2026-08-09T23:00', workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 })
  await store.pruneMinutes(0)
  assert.equal((await store.rangeRows('M', '2026-08-01T00:00', '2026-08-10T23:59')).length, 0)
})

test('pruneHours 按保留期窗口清理小时桶且不碰其他粒度', async () => {
  const root = freshRoot()
  const now = local(2026, 8, 20, 12, 0)
  const store = makeStore({ root, now: () => now })
  await store.readyPromise()
  const putH = (bucket) => store.storage.buckets.put(
    rowKey(GRANULARITY_HOURLY, WORKSPACE_UNKNOWN, bucket, 'a', 'm'),
    { bucket, workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 },
  )
  // 保留期外一天、期内一天,边界由常量推导
  putH('2026-07-01T10')
  putH('2026-08-19T10')
  store.storage.buckets.put(rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-01', 'a', 'm'),
    { bucket: '2026-08-01', workspaceId: WORKSPACE_UNKNOWN, provider: 'a', model: 'm', inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0, turns: 0, lastSeen: 1 })
  await store.pruneHours()
  assert.deepEqual((await store.rangeRows('H', '2026-07-01T00', '2026-08-20T23')).map((r) => r.bucket), ['2026-08-19T10'])
  assert.equal((await store.rangeRows('D', '2026-08-01', '2026-08-01')).length, 1, '日档永久保留')
})

test('分钟保留天数归一:非法回落默认,超上限截断,0 保留', () => {
  assert.equal(clampMinuteRetentionDays(undefined), DEFAULT_MINUTE_RETENTION_DAYS)
  assert.equal(clampMinuteRetentionDays(NaN), DEFAULT_MINUTE_RETENTION_DAYS)
  assert.equal(clampMinuteRetentionDays(99), MINUTE_RETENTION_MAX_DAYS)
  assert.equal(clampMinuteRetentionDays(0), 0)
  assert.equal(clampMinuteRetentionDays(3), 3)
})

test('每分钟桶跨度与上限常量符合约定', () => {
  assert.equal(MINUTE_BUCKET_SPAN_MINUTES, 10)
  assert.equal(HOUR_RETENTION_DAYS, 30)
  assert.equal(MINUTE_RETENTION_MAX_DAYS, 7)
})

// ---------- 分片 ----------

test('分片按日期一天一个文件:三粒度同日同片,跨日换文件', () => {
  // 平时天级也是日文件,十天块只在合并时产生(见 closeFinishedDays)
  assert.equal(shardOf('D|w|2026-12-11|p|m'), 'day-2026-12-11')
  assert.equal(shardOf('H|w|2026-12-11T10|p|m'), 'day-2026-12-11')
  assert.equal(shardOf('M|w|2026-12-11T01:00|p|m'), 'day-2026-12-11')
  assert.equal(shardOf('D|2026-08-02|a|m'), 'day-2026-08-02', '无工作区段的键同样按日期落片')
  assert.notEqual(shardOf('H|w|2026-12-11T10|p|m'), shardOf('H|w|2026-12-12T10|p|m'), '相邻日不同片')
})

test('分片可识别 per-record 时代的编码键:搬迁旧数据时能正确落片', () => {
  const logical = 'D|(workspace-unknown)|2026-08-02|deepseek|deepseek-chat'
  assert.equal(shardOf(encodePerRecordKey(logical)), shardOf(logical))
})

// ---------- 游标 ----------

test('markSeenSessions 只在新 id 出现时写游标', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.markSeenSessions(['a'])
  const first = readFileSync(join(root, 'cursor.json'), 'utf8')
  await store.markSeenSessions(['a'])
  assert.equal(readFileSync(join(root, 'cursor.json'), 'utf8'), first, '已收录不重写')
  await store.markSeenSessions(['b'])
  assert.deepEqual([...(await store.seenSessions())].sort(), ['a', 'b'])
})

test('markSeenSessions 归一后判定新旧:裸 uuid 与带前缀不算新 id', async () => {
  const store = makeStore()
  await store.readyPromise()
  const bare = 'a3082520-d52e-43ab-a7be-bc5b1d5d236d'
  await store.markSeenSessions([`session-${bare}`])
  await store.markSeenSessions([bare])
  assert.deepEqual([...(await store.seenSessions())], [`session-${bare}`])
})

test('并发 markSeenSessions 不丢 id', async () => {
  const store = makeStore()
  await store.readyPromise()
  await Promise.all(['a', 'b', 'c', 'd'].map((id) => store.markSeenSessions([id])))
  assert.deepEqual([...(await store.seenSessions())].sort(), ['a', 'b', 'c', 'd'])
})

test('游标写单次失败不断链:内存与日志保持一致,后续写入正常', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  let failed = false
  const original = store.storage.cursor.put.bind(store.storage.cursor)
  store.storage.cursor.put = (value) => {
    if (!failed) {
      failed = true
      throw new Error('simulated cursor write failure')
    }
    return original(value)
  }
  await assert.rejects(store.markSeenSessions(['a']))
  await store.markSeenSessions(['b'])
  // 第一次的 seen 已写进日志,游标照常落盘,不因写入钩子失败丢标记或卡死后续链
  assert.deepEqual([...(await store.seenSessions())].sort(), ['a', 'b'])
  const reopened = makeStore({ root })
  await reopened.readyPromise()
  assert.deepEqual([...(await reopened.seenSessions())].sort(), ['a', 'b'], '重启重放不丢游标')
})

test('markLiveSequences 保留最小 seq 且无变化不写盘', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.markLiveSequences([['s', 5]])
  assert.deepEqual(await store.liveSequences(), new Map([['s', 5]]))
  await store.markLiveSequences([['s', 3], ['t', 9]])
  assert.deepEqual(await store.liveSequences(), new Map([['s', 3], ['t', 9]]))
  const before = readFileSync(join(root, 'cursor.json'), 'utf8')
  await store.markLiveSequences([['s', 4]])
  assert.equal(readFileSync(join(root, 'cursor.json'), 'utf8'), before, '不更小则不写')
  assert.deepEqual(await store.liveSequences(), new Map([['s', 3], ['t', 9]]))
})

test('会话 id 形态迁移:迁移后游标里的裸 uuid 被补上前缀', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  const bare = 'a3082520-d52e-43ab-a7be-bc5b1d5d236d'
  await store.writeGlobal([bare], {}, 0, 0)
  assert.equal(await store.migrateSessionIdFormat(), true)
  assert.deepEqual([...(await store.seenSessions())], [`session-${bare}`])
  assert.equal(await store.migrateSessionIdFormat(), false, '已迁移则不再重复迁')
})

// ---------- 会话索引 ----------

test('recordSession:同一会话落天/小时两行,重复记录幂等', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.recordSession('sid-a', local(2026, 8, 2, 14, 0))
  await store.recordSession('sid-a', local(2026, 8, 2, 14, 30))
  await store.flushNow()
  const daily = await store.sessionRangeRows('D', '2026-08-02', '2026-08-02')
  const hourly = await store.sessionRangeRows('H', '2026-08-02T14', '2026-08-02T14')
  assert.deepEqual(daily[0].sessions, ['sid-a'])
  assert.deepEqual(hourly[0].sessions, ['sid-a'])
})

test('recordSession:多小时活动累加到对应小时行,天行合并同会话', async () => {
  const store = makeStore()
  await store.readyPromise()
  await store.recordSession('sid-a', local(2026, 8, 2, 14, 0))
  await store.recordSession('sid-a', local(2026, 8, 2, 16, 0))
  await store.flushNow()
  const hours = await store.sessionRangeRows('H', '2026-08-02T00', '2026-08-02T23')
  assert.deepEqual(hours.map((r) => r.bucket).sort(), ['2026-08-02T14', '2026-08-02T16'])
  const days = await store.sessionRangeRows('D', '2026-08-02', '2026-08-02')
  assert.deepEqual(days[0].sessions, ['sid-a'])
})

test('recordSession:空 id 或非法时间不入队', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.recordSession('', local(2026, 8, 2, 14, 0))
  await store.recordSession('sid-a', NaN)
  await store.flushNow()
  assert.equal(store.hasSessionRows(), false)
})

test('recordSession:子代理会话写入 subagents 列,与主会话同桶不混', async () => {
  const store = makeStore()
  await store.readyPromise()
  await store.recordSession('main-1', local(2026, 8, 2, 14, 0))
  await store.recordSession('sub-1', local(2026, 8, 2, 14, 10), { subagent: true })
  await store.flushNow()
  const [day] = await store.sessionRangeRows('D', '2026-08-02', '2026-08-02')
  assert.deepEqual(day.sessions, ['main-1'])
  assert.deepEqual(day.subagents, ['sub-1'])
})

test('record 带 workspaceId 时按工作区分行,rangeRows 可按工作区筛选', async () => {
  const store = makeStore()
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)), { workspaceId: 'w1' })
  await store.record(tokenSample(local(2026, 8, 2, 14, 38)), { workspaceId: 'w2' })
  await store.flushNow()
  assert.equal((await store.rangeRows('D', '2026-08-02', '2026-08-02')).length, 2)
  const onlyW1 = await store.rangeRows('D', '2026-08-02', '2026-08-02', 'w1')
  assert.equal(onlyW1.length, 1)
  assert.equal(onlyW1[0].workspaceId, 'w1')
})

test('reset 清空行与会话索引,游标回到空', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.recordSession('sid-a', local(2026, 8, 2, 14, 0))
  await store.markSeenSessions(['sid-a'])
  await store.flushNow()
  await store.reset()
  assert.equal(store.hasBucketRows(), false)
  assert.equal(store.hasSessionRows(), false)
  assert.deepEqual([...(await store.seenSessions())], [])
})

test('reset 前自动快照,restore 整体回退到快照态', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.recordSession('sid-a', local(2026, 8, 2, 14, 0))
  await store.flushNow()
  await store.reset()
  assert.equal(store.hasBucketRows(), false)
  const restored = await store.restoreFromBackup()
  assert.equal(restored.rows > 0, true)
  assert.equal(store.hasBucketRows(), true)
  assert.equal(store.hasSessionRows(), true)
})

test('restore 回到游标空但已有行的快照后,重新要求强制全量重扫', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  // 快照与游标都保持 seen/liveFirstSeq 为空,只有行
  await store.reset()
  await store.restoreFromBackup()
  assert.equal(store.orphanResetPending, true)
  assert.deepEqual([...(await store.seenSessions())], [])
  assert.equal(store.hasBucketRows(), true)
})

test('无备份快照时 restore 拒绝:不清空现态', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  await assert.rejects(store.restoreFromBackup())
  assert.equal(store.hasBucketRows(), true)
})

test('备份不可用时 backupInfo 标记不可用', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  assert.equal(store.backupInfo().available, false)
})

// ---------- 降级 ----------

test('存储不可用进入降级:ready 可等待,操作按调用失败', async () => {
  const root = freshRoot()
  // 游标文件是一段非法 JSON:读不动时降级,而不是静默当成空库
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(root, 'cursor.json'), '{ not json')
  const store = makeStore({ root })
  await store.readyPromise()
  assert.ok(store.degradation)
  await assert.rejects(store.record(tokenSample(local(2026, 8, 2, 14, 37))), /usage store degraded/)
  await assert.rejects(store.markSeenSessions(['a']), /usage store degraded/)
  await assert.rejects(store.rangeRows('D', '2026-08-01', '2026-08-02'), /usage store degraded/)
  assert.deepEqual(await store.seenSessions(), new Set())
  assert.deepEqual(await store.liveSequences(), new Map())
})

test('sharedStore 同 facility 同实例,异 facility 新实例', async () => {
  __resetSharedStoreForTests()
  const facility = { open: async () => { throw new Error('unused') } }
  const root = freshRoot()
  const a = await sharedStore(facility, { root })
  assert.equal(await sharedStore(facility, { root }), a)
  const other = { open: async () => { throw new Error('unused') } }
  assert.notEqual(await sharedStore(other, { root: freshRoot() }), a)
})

// ---------- 落盘 ----------

test('记录先进内存 pending,flushNow 后落盘', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  assert.equal(existsSync(join(root, 'buckets')), false, '未 flush 不落盘')
  await store.flushNow()
  assert.equal(existsSync(join(root, 'buckets')), true)
})

test('rangeRows 前自动 flush,读己之写', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  // 不显式 flush
  assert.equal((await store.rangeRows('D', '2026-08-02', '2026-08-02')).length, 1)
})

test('重启后读回同样的行:分片文件是唯一真相', async () => {
  const root = freshRoot()
  const first = makeStore({ root })
  await first.readyPromise()
  await first.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await first.flushNow()
  const second = makeStore({ root })
  await second.readyPromise()
  const rows = await second.rangeRows('D', '2026-08-02', '2026-08-02')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].inputTokens, 10)
})

test('清空分片后落盘删除空文件,不留空壳', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  await store.reset()
  const files = existsSync(join(root, 'buckets')) ? readdirSync(join(root, 'buckets')) : []
  assert.deepEqual(files, [], '空分片文件被删除')
})

test('decodePerRecordKey 与 encodePerRecordKey 互逆', () => {
  for (const key of ['D|w|2026-08-02|p|m', 'H|(workspace-unknown)|2026-08-02T14|deepseek|deepseek/reasoner']) {
    assert.equal(decodePerRecordKey(encodePerRecordKey(key)), key)
  }
})

test('打开空目录得到空存储,不报错', async () => {
  const root = freshRoot()
  const storage = await openUsageStorage(root)
  assert.equal(storage.buckets.size, 0)
  assert.equal(storage.cursor.get(), undefined)
})

test('分片落盘失败:内存行保留、不重放增量,下轮重试落盘', async () => {
  const root = freshRoot()
  const store = makeStore({ root })
  await store.readyPromise()
  const errors = []
  store.onFlushError = (error) => errors.push(error)
  const buckets = store.storage.buckets
  const realFlush = buckets.flush.bind(buckets)
  let failing = true
  buckets.flush = async () => {
    if (failing) throw new Error('simulated flush failure')
    return realFlush()
  }
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  const key = rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-02', 'deepseek', 'deepseek/deepseek-chat')
  await store.flushNow()
  assert.equal(errors.length, 1, '失败经 onFlushError 上报')
  assert.equal(store.pending.size, 0, '已应用到内存的增量不能重复入队')
  assert.equal(buckets.get(key).inputTokens, 10, '失败后内存行仍在')
  assert.equal(readTable(root, 'buckets')[key], undefined, '本轮未落盘')
  failing = false
  await store.flushNow()
  assert.equal(readTable(root, 'buckets')[key].inputTokens, 10, '下轮补写成功,未丢也未加倍')
  assert.equal(buckets.dirty.size, 0, '补写成功后清脏')
})

test('跨天并块目标写失败:内存不变、源日文件不删,重启可恢复;成功后删除源并去重', async () => {
  const root = freshRoot()
  let clock = local(2026, 8, 2, 12)
  const store = makeStore({ root, now: () => clock })
  await store.readyPromise()
  await store.record(tokenSample(local(2026, 8, 2, 14, 37)))
  await store.flushNow()
  const dayFile = join(root, 'buckets', 'day-2026-08-02.json')
  const key = rowKey(GRANULARITY_DAILY, WORKSPACE_UNKNOWN, '2026-08-02', 'deepseek', 'deepseek/deepseek-chat')
  assert.ok(existsSync(dayFile), '当天数据先落日文件')
  const dayText = readFileSync(dayFile, 'utf8')
  clock = local(2026, 8, 3)
  const blockPath = join(root, 'buckets', 'd240.json')
  // 用同名目录占住目标块路径,让写块在 rename 阶段确定失败
  mkdirSync(blockPath, { recursive: true })
  await assert.rejects(() => store.storage.buckets.flush())
  assert.ok(existsSync(dayFile), '目标块未落盘前不得删除源日文件')
  assert.equal(store.storage.buckets.get(key).inputTokens, 10, '内存行仍可读')
  assert.equal(store.storage.buckets.dirty.has('d240'), true, '块仍为脏,可重试')
  // 重启(块从未写成)仍能从日文件读回历史;先撤掉占位目录才能正常载入
  rmSync(blockPath, { recursive: true, force: true })
  const survived = await openUsageStorage(root, () => clock)
  assert.equal(survived.buckets.get(key).inputTokens, 10, '重启后历史不丢')
  // 重试成功,块落盘并清掉源日文件
  await store.storage.buckets.flush()
  assert.ok(existsSync(blockPath), '目标块已落盘')
  assert.equal(existsSync(dayFile), false, '目标块落盘后才删源日文件')
  assert.equal(store.storage.buckets.get(key).inputTokens, 10)
  // 模拟块已写成但源日文件未删的崩溃窗口:重新载入时按块去重,不双计
  writeFileSync(dayFile, dayText, 'utf8')
  const reopened = await openUsageStorage(root, () => clock)
  assert.equal(reopened.buckets.shards.size, 1, '同一逻辑键只保留在目标块一处')
  assert.equal(reopened.buckets.get(key).inputTokens, 10)
  assert.equal(existsSync(dayFile), false, '已由目标块承载的残留日文件被回收')
})

test('实时写入未落盘即崩溃:重启按写前日志恢复,重复重放不双计', async () => {
  const root = freshRoot()
  const crashed = makeStore({ root })
  await crashed.readyPromise()
  await crashed.record(tokenSample(FIXED_NOW), { live: true })
  await crashed.recordSession('session-live', FIXED_NOW, { live: true })
  clearTimeout(crashed.flushTimer)
  // 模拟进程崩溃:未 flush 直接在同一目录重启,日志仍在
  const restarted = makeStore({ root })
  await restarted.readyPromise()
  const rows = await restarted.rangeRows(GRANULARITY_DAILY, '2026-08-03', '2026-08-03')
  assert.equal(rows.length, 1, '未落盘行由日志恢复')
  assert.equal(rows[0].inputTokens, 10)
  assert.equal(rows[0].outputTokens, 20)
  const sessions = await restarted.sessionRangeRows(GRANULARITY_DAILY, '2026-08-03', '2026-08-03')
  assert.deepEqual(sessions[0].sessions, ['session-live'], '未落盘会话索引一并恢复')
  assert.equal(existsSync(join(root, 'journal.jsonl')), false, '完整落盘后日志轮转清空')

  // 再次重启:数据来自日文件,不重复计数
  const clean = makeStore({ root })
  await clean.readyPromise()
  const again = await clean.rangeRows(GRANULARITY_DAILY, '2026-08-03', '2026-08-03')
  assert.equal(again.length, 1)
  assert.equal(again[0].inputTokens, 10)
  assert.equal(again[0].outputTokens, 20)
})
