import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 只拦截指定文件的最终提交，其余读写和重开使用真实文件系统。
const io = { rename: fs.rename, rm: fs.rm }
mock.module('node:fs/promises', { namedExports: {
  ...fs, rename: (...args) => io.rename(...args), rm: (...args) => io.rm(...args),
} })
const { createStore, RUNS_KEEP_PER_JOB } = await import('../src/store.mjs')

const jobId = 'one'
const row = runId => ({ jobId, runId, status: 'success', createdAt: 1, updatedAt: 1 })
const incoming = row('incoming')
const full = Array.from({ length: RUNS_KEEP_PER_JOB }, (_, i) => row('r' + i))

async function fixture(t, ...shards) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'cron-shards-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(dir, 'runs', jobId)
  const file = n => join(root, `shard-${String(n).padStart(6, '0')}.json`)
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(join(dir, 'jobs.json'), JSON.stringify([{ id: jobId }]))
  for (const [i, rows] of shards.entries()) await fs.writeFile(file(i + 1), JSON.stringify(rows))
  const open = () => createStore({ dir })
  const store = await open()
  async function check(expected) {
    for (const source of [store, await open()]) {
      assert.deepEqual(source.runs.list(jobId).map(r => r.runId), expected.map(r => r.runId))
      for (const r of expected) assert.deepEqual(source.runs.get(r.runId), r)
      if (!expected.includes(incoming)) assert.equal(source.runs.get(incoming.runId), undefined)
    }
  }
  return { store, root, file, check }
}

for (const [op, mutate] of [
  ['新增', runs => runs.create(incoming)],
  ['修改', runs => runs.update('a', { status: 'fail' })],
  ['删除', runs => runs.remove('a')],
]) {
  test(`JOB-02A: ${op}写失败不改变列表和索引,下一次写不夹带草稿`, async t => {
    const original = [row('a'), row('b')]
    const { store, file, check } = await fixture(t, original)
    const blocker = file(1) + '.tmp'
    await fs.mkdir(blocker)
    await assert.rejects(mutate(store.runs), { path: blocker })
    await check(original)
    await fs.rmdir(blocker)
    await store.runs.create(row('c'))
    await check([...original, row('c')])
  })
}

test('JOB-02A: 最后一个记录删除失败,提交前和失败后读取仍可定位', async t => {
  const { store, file, check } = await fixture(t, [row('a')])
  let during
  t.mock.method(io, 'rm', async (path, options) => {
    if (path !== file(1)) return fs.rm(path, options)
    during = store.runs.get('a')
    throw new Error('删除失败')
  })
  await assert.rejects(store.runs.remove('a'), /删除失败/)
  assert.deepEqual(during, row('a'))
  await check([row('a')])
})

for (const failure of ['同片替换', '冷片改写', '冷片裁空', '轮转新片']) {
  test(`JOB-02B: ${failure}失败保留原提交,可用同标识重试`, async t => {
    const original = full.slice()
    const split = failure === '冷片裁空' ? 1 : failure === '冷片改写' ? 2 : 0
    if (failure === '轮转新片') original[0] = { ...original[0], message: 'x'.repeat(40 * 1024) }
    const chunks = split ? [original.slice(0, split), original.slice(split)] : [original]
    const { store, file, check } = await fixture(t, ...chunks)
    const target = file(failure === '轮转新片' ? 2 : 1)
    const reject = () => { throw new Error('提交失败') }
    const fault = failure === '冷片裁空'
      ? t.mock.method(io, 'rm', (path, options) => path === target ? reject() : fs.rm(path, options))
      : t.mock.method(io, 'rename', (temp, path) => path === target ? reject() : fs.rename(temp, path))
    await assert.rejects(store.runs.create(incoming), /提交失败/)
    fault.mock.restore()
    await check(original)
    await store.runs.create(incoming)
    await check([...original.slice(1), incoming])
    assert.equal(store.runs.get('r0'), undefined)
  })
}

test('JOB-02C: 整目录删除部分失败只移除实际删除的片,不丢失其他任务', async t => {
  const { store, root, file, check } = await fixture(t, [row('a')], [row('b')])
  await store.jobs.create({ id: 'other' })
  await store.runs.create({ ...row('kept'), jobId: 'other' })
  t.mock.method(io, 'rm', async (path, options) => {
    if (path !== root) return fs.rm(path, options)
    await fs.rm(file(1))
    throw new Error('目录删除中断')
  })
  await assert.rejects(store.importRunsJson('[]', { replace: true }), /目录删除中断/)
  await check([row('b')])
  assert.equal(store.runs.get('a'), undefined)
  assert.equal(store.runs.get('kept').jobId, 'other')
})

test('JOB-02D: 裁剪和撤回同时失败,对齐实际留盘内容并在后续追加恢复上限', async t => {
  const { store, file, check } = await fixture(t, full.slice(0, 2), full.slice(2))
  let coldFailed = false
  const fault = t.mock.method(io, 'rename', (temp, path) => {
    if (path === file(1)) coldFailed = true
    if (coldFailed) throw new Error('目录失去写权限')
    return fs.rename(temp, path)
  })
  await assert.rejects(store.runs.create(incoming), { name: 'AggregateError', message: /部分提交/ })
  fault.mock.restore()
  await check([...full, incoming])
  await store.runs.create(row('next'))
  await check([...full.slice(2), incoming, row('next')])
  assert.equal(store.runs.get('r0'), undefined)
  assert.equal(store.runs.get('r1'), undefined)
})
