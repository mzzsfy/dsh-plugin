import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, open as openFile, readFile, readdir, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createPreviousRuns } from '../src/lib/previous-run.mjs'
import { readRuns, writeRuns } from '../src/lib/runs-store.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-previous-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const data = join(dir, 'data')
  const source = join(dir, 'source.log')
  const row = { runId: 'old-id', configId: 'api', workspace: join(dir, 'a'), state: 'failed-exit',
    cleared: true, runSeq: 3, exitCode: 23, failureDetail: '任务失败', startedAt: new Date(0).toISOString() }
  async function open() {
    const store = createPreviousRuns(data)
    await store.init()
    return store
  }
  await writeFile(source, 'previous output')
  return { dir, data, source, row, open, store: await open() }
}

test('不同工作区或配置保留独立上一轮；源文件截断、冷启动后仍能按新编号读取，清理不影响其他槽位', async t => {
  const { dir, source, row, store, open } = await fixture(t)
  const first = await store.archive(row, source)
  assert.match(first.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual([first.originalRunId, first.archived, first.exitCode, first.runSeq], ['old-id', true, 23, 3])
  assert.equal(store.byRunId(row.runId), null)
  await writeFile(source, 'other')
  const second = await store.archive({ ...row, workspace: join(dir, 'b'), runId: 'b' }, source)
  const third = await store.archive({ ...row, configId: 'web', runId: 'c' }, source)
  await writeFile(source, '')
  const next = await open()
  assert.deepEqual(next.of(row), first)
  assert.deepEqual(next.byRunId(first.runId), first)
  assert.equal(await readFile(first.logPath, 'utf8'), 'previous output')
  assert.equal(await next.clear(first.runId), true)
  assert.equal(await next.clear(first.runId), false)
  await assert.rejects(readFile(first.logPath), { code: 'ENOENT' })
  const last = await open()
  assert.equal(last.of(row), null)
  for (const item of [second, third]) {
    assert.deepEqual(last.of(item), item)
    assert.equal(await readFile(item.logPath, 'utf8'), 'other')
  }
})

test('同一配置并发替换按提交顺序只留最新归档，旧编号不指向下一份日志', async t => {
  const { source, row, store, open } = await fixture(t)
  const [first, last] = await Promise.all([store.archive(row, source), store.archive({ ...row, runId: 'new-id' }, source)])
  assert.notEqual(first.runId, last.runId)
  assert.equal(store.byRunId(first.runId), null)
  assert.equal(await store.clear(first.runId), false)
  await assert.rejects(readFile(first.logPath), { code: 'ENOENT' })
  assert.deepEqual((await open()).of(row), last)
  assert.equal(last.originalRunId, 'new-id')
})

test('未经过清空点或源日志缺失只保存摘要，不从更早的文件借内容', async t => {
  const { source, row, store, open } = await fixture(t)
  const empty = await store.archive({ ...row, cleared: false }, source)
  assert.equal(empty.cleared, false)
  await assert.rejects(readFile(empty.logPath), { code: 'ENOENT' })
  await unlink(source)
  const missing = await store.archive(row, source)
  const recovered = (await open()).of(row)
  assert.deepEqual([recovered.runId, recovered.cleared, recovered.failureDetail], [missing.runId, false, '任务失败'])
  await assert.rejects(readFile(recovered.logPath), { code: 'ENOENT' })
})

test('非终态、目录、源硬链接及父目录链接均不能替换原归档', async t => {
  const { dir, source, row, store, open } = await fixture(t)
  const item = await store.archive(row, source)
  await assert.rejects(store.archive({ ...row, state: 'running' }, source))
  await assert.rejects(store.archive(row, dir))
  const alias = join(dir, 'alias.log')
  await link(source, alias)
  await assert.rejects(store.archive(row, alias))
  await unlink(alias)
  const shortcut = join(dir, 'shortcut')
  await symlink(dir, shortcut, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(store.archive(row, join(shortcut, 'source.log')))
  assert.deepEqual((await open()).of(row), item)
  assert.equal(await readFile(item.logPath, 'utf8'), 'previous output')
})

test('归档日志被目录替换时拒读拒删，恢复原文件后可重试清理', async t => {
  const { source, row, store } = await fixture(t)
  const item = await store.archive(row, source)
  const saved = `${item.logPath}.saved`
  await rename(item.logPath, saved)
  await mkdir(item.logPath)
  assert.equal((await item.openReader()).ok, false)
  await assert.rejects(store.clear(item.runId))
  assert.equal(store.of(row).runId, item.runId)
  await rmdir(item.logPath)
  await rename(saved, item.logPath)
  assert.equal(await store.clear(item.runId), true)
  assert.equal(store.of(row), null)
})

test('冷启动忽略盘上伪造路径，读写均不得越过归档目录', async t => {
  const { source, row, store, open } = await fixture(t)
  const item = await store.archive(row, source)
  const root = dirname(item.logPath)
  const index = join(root, (await readdir(root)).find(name => name.endsWith('.json')))
  const raw = JSON.parse(await readFile(index, 'utf8'))
  await writeFile(index, JSON.stringify({ ...raw, logPath: source }))
  await writeFile(source, 'not archived')
  const loaded = await open()
  assert.equal(loaded.of(row).logPath, item.logPath)
  const { ok, handle } = await loaded.of(row).openReader()
  assert.equal(ok, true)
  try { assert.equal(await handle.readFile('utf8'), 'previous output') } finally { await handle.close() }
  await loaded.clear(item.runId)
  assert.equal(await readFile(source, 'utf8'), 'not archived')
})

test('多块二进制输出逐字节保留，日志内容不混进摘要', async t => {
  const { source, row, store } = await fixture(t)
  const block = Buffer.alloc(256 * 1024 + 1, 0xf0)
  block[0] = 0x01
  block[block.length - 1] = 0xff
  await writeFile(source, block)
  const item = await store.archive(row, source)
  assert.deepEqual(await readFile(item.logPath), block)
  assert.ok(JSON.stringify(item).length < block.length)
})

test('旧日志暂时不可删不回滚已提交的新归档，冷启动可重试淘汰且不误删替换物', async t => {
  const { row, store, source, open } = await fixture(t)
  const old = await store.archive(row, source)
  const saved = `${old.logPath}.saved`
  await rename(old.logPath, saved)
  await writeFile(old.logPath, 'unowned')
  await writeFile(source, 'new')
  const current = await store.archive({ ...row, runId: 'next' }, source)
  assert.equal(store.byRunId(old.runId), null)
  assert.equal(await readFile(old.logPath, 'utf8'), 'unowned')
  await unlink(old.logPath)
  await rename(saved, old.logPath)
  const loaded = await open()
  assert.deepEqual(loaded.of(row), current)
  assert.equal(await readFile(current.logPath, 'utf8'), 'new')
  await assert.rejects(readFile(old.logPath), { code: 'ENOENT' })
})

test('归档目录不可用不破坏主运行库，修复后可重试', async t => {
  const { data, row, source, store } = await fixture(t)
  const archived = await store.archive(row, source)
  await writeRuns(data, [row])
  const root = dirname(archived.logPath)
  await rename(root, `${root}.saved`)
  await writeFile(root, 'blocked')
  const next = createPreviousRuns(data)
  assert.equal((await next.init()).ok, false)
  await assert.rejects(next.archive(row, source))
  assert.equal((await readRuns(data)).records[0].runId, row.runId)
  assert.equal(await readFile(root, 'utf8'), 'blocked')
  await unlink(root)
  await rename(`${root}.saved`, root)
  assert.equal((await next.init()).ok, true)
  assert.deepEqual(next.of(row), archived)
})

test('另一个宿主已换代时，旧编号的删除不得删除新归档索引', async t => {
  const { row, source, store, open } = await fixture(t)
  const old = await store.archive(row, source)
  const other = await open()
  const current = await other.archive({ ...row, runId: 'another' }, source)
  await assert.rejects(store.clear(old.runId))
  assert.deepEqual((await open()).of(row), current)
})

test('大日志只按块交给文件系统，不整份读取或写入', async t => {
  const { source, row, store } = await fixture(t)
  const handle = await openFile(source, 'r+')
  const prototype = Object.getPrototypeOf(handle)
  const size = 8 * 1024 * 1024
  try { await handle.truncate(size) } finally { await handle.close() }
  const write = prototype.writeFile
  let largest = 0
  t.mock.method(prototype, 'writeFile', function (bytes, ...args) {
    largest = Math.max(largest, bytes.length)
    return write.call(this, bytes, ...args)
  })
  t.mock.method(prototype, 'readFile', () => assert.fail('不得把日志整体读入内存'))
  const archived = await store.archive(row, source)
  assert.ok(largest <= 256 * 1024)
  const copy = await openFile(archived.logPath)
  try { assert.equal((await copy.stat()).size, size) } finally { await copy.close() }
})
