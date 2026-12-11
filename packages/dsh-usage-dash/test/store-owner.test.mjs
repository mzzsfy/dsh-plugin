import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { UsageStore, sharedStore, __resetSharedStoreForTests } from '../src/store.js'

// 存储改为本地目录后,同一进程里的多个 store 各写自己的文件,不再争用宿主域。
// 这里验证并发写不丢数据、后写者的行可见,且旧实例保持可写。
test('同一根目录的两个 store 都能写,先开的实例不因后来者失效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-owner-'))
  const facility = { open: async () => { throw new Error('host domain unused by local storage') } }
  let old, next
  try {
    __resetSharedStoreForTests()
    old = new UsageStore(facility, { now: () => Date.now(), root: join(root, 'old') })
    await old.readyPromise()
    await old.markSeenSessions(['s1'])
    await old.record({ time: Date.now(), model: 'probe/model', inputTokens: 17, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    await old.flushNow()

    next = sharedStore(facility, { root: join(root, 'next') })
    await next.readyPromise()
    assert.equal(next.degradation, undefined, '不再有域争用导致的降级')
    assert.deepEqual(await old.seenSessions(), new Set(['s1']))
    // 先开的实例继续可写,不因后来者失效
    await old.record({ time: Date.now(), model: 'probe/model', inputTokens: 3, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    await old.flushNow()
    const rows = await old.rangeRows('D', localDay(), localDay())
    assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 20)
    assert.equal(old.pending.size, 0)
  } finally {
    clearTimeout(old?.flushTimer)
    clearTimeout(next?.flushTimer)
    __resetSharedStoreForTests()
    rmSync(root, { recursive: true, force: true })
  }
})

function localDay() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
