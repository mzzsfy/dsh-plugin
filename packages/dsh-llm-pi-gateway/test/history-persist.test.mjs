// 真实 storage-domain + storage-json 落盘验证:写入摘要后关域、重开域(模拟重启)读回,
// 数据落在临时 root,不触碰生产 DSH_HOME。peer 依赖缺失时整文件跳过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistoryStore, DOMAIN_NAME } from '../src/history.mjs'

// peer 依赖经仓库根解析;缺失时跳过而非失败
const storage = await Promise.all([
  import('@deepseek-ai/dsh-storage-json').catch(() => null),
  import('@deepseek-ai/dsh-storage-domain').catch(() => null),
])
const skipMissingDeps = { skip: storage.every((mod) => mod !== null) ? false : '宿主存储 peer 依赖未安装,落盘测试跳过' }

const SUMMARY = { key: 'echo-openai/m1', failed: false, verdict: 'glm-5.3-flash (62%)', at: 1700000000000 }

test('巡检启停、匹配基线与变更日志一并落盘，重启可查，不写挑战正文', skipMissingDeps, async t => {
  const root = await mkdtemp(join(tmpdir(), 'fp-monitor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = createHistoryStore(await openFacility(root))
  await first.putSummary({ ...SUMMARY, key: 'echo/m/x' })
  const verified = { provider: 'other', model: 'm/x', verified: true }
  await first.putMonitor(verified)
  const from = { id: 'a', name: 'A', probability: null }
  const to = { id: 'b', name: 'B', probability: 0.6 }
  const row = { provider: 'echo', model: 'm/x', verified: false, enabled: false, intervalSeconds: 60, reasoningEffort: 'off',
    match: to, matchedAt: 123, ttftMs: 0, speed: 36, changes: [{ at: 123, from, to }] }
  await first.putMonitor({ ...row, outputs: [{ text: 'secret' }] })
  await first.close()
  assert.doesNotMatch(await readFile(join(root, `${DOMAIN_NAME}.json`), 'utf8'), /secret/)
  const second = createHistoryStore(await openFacility(root))
  await second.ready
  assert.deepEqual(second.monitors().sort((a, b) => a.provider.localeCompare(b.provider)), [row, verified])
  assert.deepEqual(second.snapshot().echo['echo/m/x'], { ...SUMMARY, key: 'echo/m/x' })
  await second.close()
})

async function openFacility(root) {
  const [{ JsonStorageBackend }, { DomainFacility }] = storage
  const backend = new JsonStorageBackend(root)
  const ctx = {
    storage: { backend: new Map([['json', backend]]) },
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
  }
  return new DomainFacility(ctx, { backend: 'json' })
}

test('真实 storage-json 落盘:写入后关域、重开域(模拟重启)仍读回摘要', skipMissingDeps, async () => {
  const root = await mkdtemp(join(tmpdir(), 'fp-real-storage-'))
  try {
    const facility1 = await openFacility(root)
    const first = createHistoryStore(facility1)
    const comparison = { ...SUMMARY, key: 'other/m1', ttftMs: 120, speed: 48.2, match: { id: 'a', name: 'A', probability: 0.7 } }
    await first.putSummaries([SUMMARY, { key: 'echo-openai/m2', failed: true, verdict: '失败：x', at: null }, { ...comparison, text: '不应保存' }])
    const failure = { key: comparison.key, failed: true, verdict: '失败：冲突', at: comparison.at + 1000 }
    await first.putSummaries([failure])
    await first.close()
    const files = await readdir(root)
    assert.ok(files.includes(`${DOMAIN_NAME}.json`), `落盘文件 ${files.join(',')}`)
    const raw = JSON.parse(await readFile(join(root, `${DOMAIN_NAME}.json`), 'utf8'))
    assert.equal(raw.unit.name, DOMAIN_NAME)
    assert.equal(raw.unit.version, 1)
    assert.equal(raw.tables.summaries['echo-openai/m1'].verdict, SUMMARY.verdict)

    const facility2 = await openFacility(root)
    const second = createHistoryStore(facility2)
    await second.ready
    const grouped = second.snapshot()
    assert.deepEqual(grouped['echo-openai']['echo-openai/m1'], SUMMARY)
    assert.deepEqual(grouped.other['other/m1'], { ...comparison, ...failure, matchedAt: comparison.at })
    assert.deepEqual(grouped['echo-openai']['echo-openai/m2'], { key: 'echo-openai/m2', failed: true, verdict: '失败：x', at: null })
    await second.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('外部推送配置落盘后可重启读回，补丁合并保留未改字段，非法补丁拒绝', skipMissingDeps, async t => {
  const root = await mkdtemp(join(tmpdir(), 'fp-notify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = { botId: 'wx_aaa', targetId: 'tgt_1' }
  const first = createHistoryStore(await openFacility(root))
  await first.ready
  assert.deepEqual(first.notify(), { webhookUrl: '', imTargets: [] })
  await first.patchNotify({ webhookUrl: 'https://hook.example/notify' })
  await first.patchNotify({ imTargets: [target] })
  await assert.rejects(first.patchNotify({ webhookUrl: 'ftp://hook.example/x' }))
  await assert.rejects(first.patchNotify({ unknown: 1 }))
  assert.deepEqual(first.notify(), { webhookUrl: 'https://hook.example/notify', imTargets: [target] })
  await first.close()
  const raw = JSON.parse(await readFile(join(root, `${DOMAIN_NAME}.json`), 'utf8'))
  assert.deepEqual(raw.tables.notify.config, { webhookUrl: 'https://hook.example/notify', imTargets: [target] })
  const second = createHistoryStore(await openFacility(root))
  await second.ready
  assert.deepEqual(second.notify(), { webhookUrl: 'https://hook.example/notify', imTargets: [target] })
  await second.patchNotify({ webhookUrl: '' })
  assert.deepEqual(second.notify(), { webhookUrl: '', imTargets: [target] })
  await second.close()
})
