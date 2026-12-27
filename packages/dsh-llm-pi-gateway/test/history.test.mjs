// 指纹历史持久化测试:storageDomain 域声明、摘要读写、按 provider 分组、
// 域不可用降级、dispose 关闭。零宿主依赖:facility 桩为内存表。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHistoryStore, historyDomain, DOMAIN_NAME, TABLE_NAME } from '../src/history.mjs'

// 内存表桩:entries/get/put/delete,与宿主 KvTable 最小面一致
function makeTable(rows = new Map()) {
  return {
    rows,
    get: (key) => rows.get(key),
    entries: () => rows.entries(),
    keys: () => rows.keys(),
    get size() { return rows.size },
    put: async (key, value) => { rows.set(key, value) },
    delete: async (key) => rows.delete(key),
  }
}

// 单个 facility 的内存域表:同 facility 多次 open 共享同一张表(模拟后端落盘),
// 关闭后再次 open 读到已写数据(模拟重启后的宿主重开)
function makeFacility({ failOpen = false } = {}) {
  const tables = new Map()
  const opened = []
  const closed = []
  const tableOf = (name) => {
    if (!tables.has(name)) tables.set(name, makeTable())
    return tables.get(name)
  }
  return {
    opened,
    closed,
    async open(spec) {
      opened.push(spec.name)
      if (failOpen) throw new Error('backend-not-found')
      return {
        name: spec.name,
        table: (tableName) => tableOf(tableName),
        close: async () => { closed.push(spec.name) },
      }
    },
  }
}

const SUMMARY = { key: 'echo-openai/m1', failed: false, verdict: 'glm-5.3-flash (62%)', at: 1700000000000 }

test('历史域声明:手动摘要和巡检记录分表', () => {
  assert.equal(DOMAIN_NAME, 'llm_pi_gateway_fingerprint')
  assert.equal(TABLE_NAME, 'summaries')
  assert.equal(historyDomain.name, DOMAIN_NAME)
  assert.deepEqual(Object.keys(historyDomain.tables), [TABLE_NAME, 'monitors', 'notify'])
})

test('写入摘要后按 provider 分组读回,字段原样保留', async () => {
  const facility = makeFacility()
  const store = createHistoryStore(facility)
  await store.putSummaries([SUMMARY, { key: 'echo-anthropic/m2', failed: true, verdict: '失败：timeout', at: null }])
  const grouped = store.snapshot()
  assert.deepEqual(grouped['echo-openai']['echo-openai/m1'], SUMMARY)
  assert.deepEqual(grouped['echo-anthropic']['echo-anthropic/m2'], { key: 'echo-anthropic/m2', failed: true, verdict: '失败：timeout', at: null })
})

test('新 store 同 facility 重开(模拟重启)后历史仍在', async () => {
  const facility = makeFacility()
  const first = createHistoryStore(facility)
  await first.putSummary(SUMMARY)
  await first.close()
  const second = createHistoryStore(facility)
  await second.ready
  assert.deepEqual(second.snapshot()['echo-openai']['echo-openai/m1'], SUMMARY)
})

test('同一 provider 连续写入增量更新,旧模型结果不被清掉', async () => {
  const facility = makeFacility()
  const store = createHistoryStore(facility)
  await store.putSummary(SUMMARY)
  await store.putSummaries([{ key: 'echo-openai/m2', failed: false, verdict: 'claude-x (30%)', at: 1 }])
  await store.putSummary({ ...SUMMARY, verdict: 'glm-5.3-flash (70%)', at: 2 })
  const grouped = store.snapshot()['echo-openai']
  assert.equal(grouped['echo-openai/m2'].verdict, 'claude-x (30%)')
  assert.equal(grouped['echo-openai/m1'].verdict, 'glm-5.3-flash (70%)')
})

test('两窗口同路由写入，失败不得带着旧快照覆盖尚未完成落盘的成功结果', async () => {
  const table = makeTable(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  const store = createHistoryStore({ open: async () => ({ table: () => table }) })
  const first = { ...SUMMARY, at: 1, match: { id: 'a', name: 'A', probability: null } }
  const second = { ...first, at: 2, match: { id: 'b', name: 'B', probability: 0.6 }, ttftMs: 26, speed: 42 }
  await store.putSummary(first)
  const put = table.put
  let chain = Promise.resolve()
  table.put = (key, row) => chain = chain.then(async () => {
    entered.resolve()
    await release.promise
    await put(key, row)
  })
  const success = store.putSummary(second)
  await entered.promise
  const failure = store.putSummaries([{ ...first, at: 3, failed: true, matchedAt: 1, verdict: '失败' }])
  await Promise.resolve()
  release.resolve()
  await Promise.all([success, failure])
  assert.deepEqual(table.get(first.key), { ...second, failed: true, matchedAt: 2, at: 3, verdict: '失败' })
  await store.putSummary(first)
  assert.equal(table.get(first.key).match.id, 'b')
})

test('缺 key 拒绝,不污染已存数据', async () => {
  const facility = makeFacility()
  const store = createHistoryStore(facility)
  await store.putSummary(SUMMARY)
  await assert.rejects(() => store.putSummary({ failed: false, verdict: 'x', at: null }), /缺少 key/)
  await assert.rejects(() => store.putSummaries([{ failed: true }]), /缺少 key/)
  assert.equal(store.snapshot()['echo-openai']['echo-openai/m1'].verdict, SUMMARY.verdict)
})

test('facility 缺失或域打开失败:快照为空,写操作报错且不崩', async () => {
  const missing = createHistoryStore(undefined)
  await Promise.resolve()
  assert.deepEqual(missing.snapshot(), {})
  await assert.rejects(() => missing.putSummary(SUMMARY), /不可用/)
  assert.equal(missing.snapshot()['echo-openai'], undefined)

  const failed = createHistoryStore(makeFacility({ failOpen: true }))
  await Promise.resolve()
  assert.deepEqual(failed.snapshot(), {})
  await assert.rejects(() => failed.putSummary(SUMMARY), /不可用/)
})

test('close 关闭已打开的域', async () => {
  const facility = makeFacility()
  const store = createHistoryStore(facility)
  await store.putSummary(SUMMARY)
  await store.close()
  assert.deepEqual(facility.closed, [DOMAIN_NAME])
})
