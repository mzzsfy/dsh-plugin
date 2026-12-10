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

function seedLegacy(root) {
  writeFileSync(
    join(root, 'usage_stats.json'),
    JSON.stringify({
      unit: { name: 'usage_stats', version: 1 },
      global: {
        backfilledSessions: ['s1', 's2'],
        liveFirstSeq: { s1: 3 },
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
  const storage = { backend: { get: () => backend } }
  const facility = new DomainFacility(
    { storage, emit() {}, logger: { warn() {}, error() {} } },
    { backend: 'json' },
  )
  return { store: new UsageStore(facility, { now: () => Date.now(), storage }), facility }
}

test('升级:真实宿主下老单文件库的全部行、会话索引与游标都迁移到新域,且老文件被清空', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-upgrade-'))
  try {
    seedLegacy(root)
    const { store, facility } = makeStore(root)
    await store.readyPromise()

    assert.equal(store.degradation, undefined)
    assert.equal(store.legacyMigration.state, 'migrated')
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
    await restarted.store.readyPromise()
    assert.equal(restarted.store.legacyMigration.rows, 0)
    assert.equal((await restarted.store.rangeRows('D', '2026-01-01', '2026-12-31')).length, 1)
    assert.equal((await restarted.store.seenSessions()).size, 2)
    await restarted.facility.closeAll()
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
    const store = new UsageStore(facility, { now: () => Date.now() })
    await store.readyPromise()
    assert.equal(store.degradation, undefined)
    assert.equal(store.legacyMigration.state, 'unavailable')
    await facility.closeAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
