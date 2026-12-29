import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../src/lib/service.mjs'
import { createLogWindows } from '../src/lib/log-windows.mjs'
import { readAfterByte, readTailPage } from '../src/lib/log-reader.mjs'

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-log-bounds-'))
  const dataDir = join(workspace, 'store')
  const exits = []
  let service
  async function close() {
    for (const exit of exits.splice(0)) exit.resolve({ exitCode: 0 })
    await service?.shutdown()
  }
  t.after(async () => {
    try { await close() } finally { await rm(workspace, { recursive: true, force: true, maxRetries: 4 }) }
  })
  async function reload() {
    await close()
    service = createService({ dataDir,
      loadWorkspace: async () => ({ ok: true, configs: [{ configId: 'demo', label: '日志', command: 'fixture' }] }),
      spawnProcess() {
        const exit = Promise.withResolvers()
        exits.push(exit)
        return { done: exit.promise, terminate() { exit.resolve({ exitCode: 0 }) }, waitForExit: () => exit.promise.then(() => true) }
      },
    })
    assert.ok((await service.init()).ok)
  }
  await reload()
  return { workspace, get service() { return service }, reload,
    start: async () => (await service.start({ configId: 'demo', workspace })).runId,
    search: (runId, q) => service.runAction('log.search', { runId, q }, { workspace, workspaceScoped: true, sessionId: 'test' }) }
}

test('26 放弃前已排队的写入必须先落盘再终结、封存和归档', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  f.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
  await f.service.stop({ runId })
  const frames = []
  f.service.frames.subscribe({ deliver(frame) { if (frame.runId === runId) frames.push(frame) } })
  const payload = 'queued-line\n'
  const write = f.service.processes.appendOutput(runId, payload)
  const pending = f.service.abandon(runId)
  const duplicate = await f.service.abandon(runId)
  const abandoned = await pending
  assert.equal(duplicate.reason, 'abandon-in-progress')
  const end = f.service.recordOf(runId).logEndByte
  await write
  assert.ok(abandoned.ok)
  assert.equal(end, Buffer.byteLength(payload))
  assert.deepEqual(frames.filter(frame => frame.kind === 'output' || frame.kind === 'end').map(frame => frame.kind), ['output', 'end'])
  const file = f.service.logPathOf(f.service.recordOf(runId))
  await appendFile(file, 'late\n')
  assert.equal((await f.service.readLog({ runId })).totalBytes, Buffer.byteLength(payload))
  await f.start()
  assert.equal(await readFile(f.service.runsState().runs[0].previous.logPath, 'utf8'), payload)
})

test('15 截短后先写：保留前缀可续读、可搜索，不凭空产生丢失区间', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  await f.service.processes.appendOutput(runId, 'A\nB\n')
  const file = f.service.logPathOf(f.service.recordOf(runId))
  await truncate(file, 2)
  await f.service.processes.appendOutput(runId, 'C\n')
  const page = await f.service.readLog({ runId, runSeq: f.service.recordOf(runId).runSeq, afterByte: 0 })
  assert.deepEqual(page.lines.map(line => line.text), ['A', 'C'])
  assert.notEqual(page.lossy, true)
  assert.equal((await f.search(runId, 'A')).totalMatches, 1)
})

for (const [payload, cold, before] of [['first\n', false], ['first\n', true], ['', true], ['first\n', true, true], ['', true, true]]) {
  test(`26 放弃后的外部尾部不进本轮或归档（${before ? '先冷开' : cold ? '冷开' : '原服务'}，${payload.length} 字节）`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    if (payload) await f.service.processes.appendOutput(runId, payload)
    const file = f.service.logPathOf(f.service.recordOf(runId))
    f.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await f.service.stop({ runId })
    if (before) {
      await f.service.store.drainPersist()
      f.service.store.closeWrites()
      await f.reload()
      assert.equal(f.service.recordOf(runId).state, 'stop-unconfirmed-live')
      if (payload) {
        await rename(file, `${file}.moved`)
        const rejected = await f.service.abandon(runId)
        assert.equal(rejected.reason, 'log-unreadable')
        assert.equal(f.service.recordOf(runId).state, 'stop-unconfirmed-live')
        await rename(`${file}.moved`, file)
      }
    }
    assert.ok((await f.service.abandon(runId)).ok)
    await appendFile(file, 'after-position\n')
    if (cold) await f.reload()
    assert.equal((await f.service.readLog({ runId })).totalBytes, payload.length)
    assert.equal((await f.search(runId, 'after-position')).totalMatches, 0)
    await f.start()
    const previous = f.service.runsState().runs[0].previous
    assert.equal((await f.service.readLog({ runId: previous.runId })).totalBytes, payload.length)
    assert.equal(await readFile(previous.logPath, 'utf8'), payload)
    assert.equal((await f.search(previous.runId, 'after-position')).totalMatches, 0)
    if (payload) assert.equal((await f.search(previous.runId, 'first')).totalMatches, 1)
    await f.reload()
    assert.equal((await f.service.readLog({ runId: previous.runId })).totalBytes, payload.length)
  })
}

test('跨槽读取互不等待，相同物理路径上的读与换代仍串行', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-log-slots-'))
  const pathOf = r => join(root, r.configId)
  const windows = createLogWindows({ pathOf })
  const a = { runId: 'a', runSeq: 1, configId: 'A', cleared: true, state: 'running' }
  const b = { ...a, runId: 'b', configId: 'B' }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const order = []
  await Promise.all([writeFile(pathOf(a), 'a'), writeFile(pathOf(b), 'b')])
  const held = windows.resolve(a, () => { entered.resolve(); return release.promise })
  await entered.promise
  const next = windows.resolve({ ...a, runId: 'next' }, () => order.push('同槽'))
  const switching = windows.serialize(() => order.push('换代'), pathOf(a))
  const other = windows.resolve(b, () => order.push('异槽'))
  try {
    await t.waitFor(() => assert.deepEqual(order, ['异槽']), { timeout: 1500 })
  } finally {
    release.resolve()
    await Promise.all([held, next, switching, other])
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
  assert.deepEqual(order, ['异槽', '同槽', '换代'])
})

test('排队期间换路径不嵌套等待别槽，拒绝后原槽能继续读取', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-log-path-'))
  const record = { runId: 'r', runSeq: 1, file: join(root, 'A'), cleared: true, state: 'running' }
  const other = join(root, 'B')
  let current = record
  const windows = createLogWindows({ pathOf: row => row.file, currentRecord: () => current })
  const gate = Promise.withResolvers()
  const held = windows.serialize(() => gate.promise, other)
  await writeFile(record.file, 'a')
  const stale = windows.resolve(record)
  current = { ...record, file: other }
  let resolved
  try {
    stale.then(page => { resolved = page })
    await t.waitFor(() => assert.equal(resolved?.clean, false), { timeout: 1500 })
    current = record
    await assert.rejects(windows.resolve(record, () => { throw Error('拒绝') }), /拒绝/)
    assert.equal((await windows.resolve(record)).total, 1)
  } finally {
    gate.resolve()
    await Promise.all([held, stale])
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
})

test('29 深搜与面板读取逐字节处理错误前缀，不吞其后的合法字母', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const bytes = Buffer.from([0xe0, 88, 10, 0xed, 88, 10, 0xf0, 0x80, 88, 10, 0xf4, 88, 10])
  await f.service.processes.appendOutput(runId, bytes)
  const page = await f.service.readLog({ runId })
  const expected = ['�X', '�X', '��X', '�X']
  assert.deepEqual(page.lines.map(row => row.text), expected)
  const search = await f.search(runId, 'X')
  assert.equal(search.totalMatches, expected.length)
  assert.deepEqual(search.items.map(item => item.line), [1, 2, 3, 4])
})

test('30 坏字节后的真实行尾及预算切口明确区分，正常行不扩展字段', async t => {
  const f = await fixture(t)
  const file = join(f.workspace, 'raw')
  await writeFile(file, Buffer.from([0xff, 10, 88, 10, 0xff, 89]))
  for (const read of [readAfterByte, readTailPage]) {
    const { lines } = await read(file, { at: 6, afterByte: 0 })
    assert.deepEqual(lines.map(row => row.ended), [true, undefined, false])
    const cut = await read(file, { at: 6, afterByte: 4, limitBytes: 3 })
    assert.equal(cut.lines.at(-1).ended, false)
  }
})
