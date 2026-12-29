import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { UsageStore } from '../src/store.js'

// 真实 DomainFacility + 真实 JSON 后端:宿主与后端都按 unit name 独占句柄,
// 老单文件库(usage_stats v1)与主域(usage_stats v2 per-record)同名共存,
// 这正是夹具桩永远测不出来的升级路径。
const legacyRow = (bucket, provider = 'newapi', model = 'newapi/auto-free') => ({
  bucket,
  workspaceId: '(workspace-unknown)',
  provider,
  model,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 1,
  turns: 1,
  lastSeen: 1,
})

const legacySession = (bucket) => ({ bucket, workspaceId: '(workspace-unknown)', sessions: ['s1'], subagents: [] })

function seedLegacy(root, { backfilledSessions = ['s1', 's2'], liveFirstSeq = { s1: 3 } } = {}) {
  writeFileSync(
    join(root, 'usage_stats.json'),
    JSON.stringify({
      unit: { name: 'usage_stats', version: 1 },
      global: {
        backfilledSessions,
        liveFirstSeq,
        subagentIndexVersion: 1,
        sessionIdFormatVersion: 1,
      },
      tables: {
        buckets: {
          'M|(workspace-unknown)|2026-08-02T14:30|newapi|newapi/auto-free': legacyRow('2026-08-02T14:30'),
          'H|(workspace-unknown)|2026-08-02T14|newapi|newapi/auto-free': legacyRow('2026-08-02T14'),
          'D|(workspace-unknown)|2026-08-02|newapi|newapi/auto-free': legacyRow('2026-08-02'),
        },
        sessions: { 'D|(workspace-unknown)|2026-08-02': legacySession('2026-08-02') },
      },
    }),
  )
}

function makeStore(root) {
  const backend = new JsonStorageBackend(root)
  // 与真实 BackendRegistry 同语义:get 必须带已注册的名字,否则抛错。
  // 之前用零参桩把"插件猜不到 backend 名"这个真实缺陷整条掩盖了
  const storage = {
    backend: {
      get: (name) => {
        if (name !== 'json') throw new Error(`storage backend '${name}' is not registered`)
        return backend
      },
      names: () => ['json'],
    },
  }
  const facility = new DomainFacility(
    { storage, emit() {}, logger: { warn() {}, error() {} } },
    { backend: 'json' },
  )
  // 本地存储的根必须与宿主库同在一个临时目录:不传会落到真实的 ~/.dsh/usage-dash
  return { store: new UsageStore(facility, { now: () => Date.now(), storage, root: join(root, 'local') }), facility }
}

test('升级:真实宿主下老单文件库的全部行、会话索引与游标都迁移到新域,且老文件被清空', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-upgrade-'))
  try {
    seedLegacy(root)
    const { store, facility } = makeStore(root)
    await store.startMigration()

    assert.equal(store.degradation, undefined)
    assert.equal(store.legacyMigration.state, 'migrated', JSON.stringify(store.legacyMigration))
    assert.equal(store.legacyMigration.rows, 4)
    assert.equal((await store.rangeRows('M', '2026-01-01T00:00', '2026-12-31T23:59')).length, 1)
    assert.equal((await store.rangeRows('H', '2026-01-01T00:00', '2026-12-31T23:59')).length, 1)
    assert.equal((await store.rangeRows('D', '2026-01-01', '2026-12-31')).length, 1)
    assert.equal((await store.sessionRangeRows('D', '2026-01-01', '2026-12-31')).length, 1)
    assert.equal((await store.seenSessions()).size, 2)
    assert.equal(store.subagentIndexVersion(), 1)
    assert.equal(store.orphanResetPending, false, '迁移带回了游标,不得判成孤儿')

    await facility.closeAll()

    // 老库已清空:重启不会再搬一次,行数与游标保持不变
    const restarted = makeStore(root)
    await restarted.store.startMigration()
    assert.equal(restarted.store.legacyMigration.state, 'none', '旧库已清空,重启不再迁移')
    assert.equal((await restarted.store.rangeRows('D', '2026-01-01', '2026-12-31')).length, 1)
    assert.equal((await restarted.store.seenSessions()).size, 2)
    await restarted.facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('升级:迁移完成但游标为空且已有行时要求强制全量重扫', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-upgrade-'))
  try {
    seedLegacy(root, { backfilledSessions: [], liveFirstSeq: {} })
    const { store, facility } = makeStore(root)
    await store.startMigration()
    assert.equal(store.legacyMigration.state, 'migrated', JSON.stringify(store.legacyMigration))
    assert.equal(store.hasBucketRows(), true)
    assert.deepEqual([...(await store.seenSessions())], [])
    assert.equal(store.orphanResetPending, true, '迁移不再处于半途且游标为空时必须要求强制全量')
    await facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('升级:没有 storage 服务时降级为不迁移,主域照常可用且不谎报成功', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-upgrade-'))
  try {
    seedLegacy(root)
    const backend = new JsonStorageBackend(root)
    const facility = new DomainFacility(
      { storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } },
      { backend: 'json' },
    )
    // 不传 storage:迁移无从下手,但主域必须照常打开
    const store = new UsageStore(facility, { now: () => Date.now(), root: join(root, 'local') })
    await store.startMigration()
    assert.equal(store.degradation, undefined)
    assert.equal(store.legacyMigration.state, 'none')
    assert.equal(store.legacyMigration.detail, 'storage service has no kv facet')
    await facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('升级:分钟域从 single 换成 per-record 时存量 M 行必须搬到新布局,不能交给宿主 bootstrap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-minute-'))
  try {
    // 旧分钟域是 single v1,键含 | 与 /;宿主 bootstrap 会拿这些原始键建目录,直接崩
    writeFileSync(
      join(root, 'usage_stats_minute.json'),
      JSON.stringify({
        unit: { name: 'usage_stats_minute', version: 1 },
        global: null,
        tables: {
          buckets: {
            'M|(workspace-unknown)|2026-08-02T14:30|deepseek|deepseek/deepseek-chat': legacyRow('2026-08-02T14:30'),
            'M|w|2026-08-02T14:40|a|a/b': legacyRow('2026-08-02T14:40'),
          },
        },
      }),
    )
    const { store, facility } = makeStore(root)
    await store.startMigration()
    assert.equal(store.degradation, undefined)
    assert.equal(store.legacyMigration.state, 'migrated')
    assert.equal(store.legacyMigration.minute, 'read', '老分钟文件被读进同一份快照')
    assert.equal((await store.rangeRows('M', '2026-01-01T00:00', '2026-12-31T23:59')).length, 2)
    await facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('升级:老库 unit 头损坏时如实上报,不当作"没有老库",主域仍可用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-broken-'))
  try {
    // 合法 JSON 但 unit 头对不上:宿主读它会抛 malformed-medium
    writeFileSync(join(root, 'usage_stats.json'), JSON.stringify({ unit: { name: 'usage_stats', version: 9 }, global: null, tables: {} }))
    const { store, facility } = makeStore(root)
    await store.readyPromise()
    assert.equal(store.degradation, undefined)
    assert.notEqual(store.legacyMigration.state, 'migrated')
    assert.notEqual(store.legacyMigration.state, 'none', '损坏的老库不能被当成"本来就没有"')
    await facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
