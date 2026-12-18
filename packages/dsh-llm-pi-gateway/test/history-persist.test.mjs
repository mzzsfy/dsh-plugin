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
    await first.putSummaries([SUMMARY, { key: 'echo-openai/m2', failed: true, verdict: '失败：x', at: null }])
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
    assert.deepEqual(grouped['echo-openai']['echo-openai/m2'], { key: 'echo-openai/m2', failed: true, verdict: '失败：x', at: null })
    await second.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
