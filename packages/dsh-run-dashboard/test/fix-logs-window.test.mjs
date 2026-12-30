import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../src/lib/service.mjs'
import { createLogWindows } from '../src/lib/log-windows.mjs'
import { readAfterByte, readTailPage } from '../src/lib/log-reader.mjs'
import { readRuns, runsPathOf } from '../src/lib/runs-store.mjs'

async function fixture(t, windowBytes) {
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
  async function reload({ legacyRecord = false } = {}) {
    await close()
    if (legacyRecord) {
      const path = runsPathOf(dataDir)
      const raw = JSON.parse(await readFile(path, 'utf8'))
      delete raw.runTargets
      await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
    }
    service = createService({ dataDir, windowBytes,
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
  return { workspace, dataDir, get service() { return service }, reload,
    exit: () => exits.at(-1).resolve({ exitCode: 0 }),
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

for (const tail of ['', 'D\n']) {
  test(`15 扩容补读未完成时截短又写回${tail ? '更短长度并由外部补尾' : '相同长度'}，帧重放不得恢复旧行`, async t => {
    let capacity = 2
    const f = await fixture(t, () => capacity)
    const runId = await f.start()
    const { service } = f
    const file = service.logPathOf(service.recordOf(runId))
    await service.processes.appendOutput(runId, 'A\nB\n' + tail)
    capacity = 8
    await duringRestore(t, file, async () => {
      await truncate(file, 2)
      await service.processes.appendOutput(runId, 'C\n')
      if (tail) await appendFile(file, 'Y\n')
    })
    const page = await service.readLog({ runId })
    assert.deepEqual(page.lines.map(line => line.text), ['A', 'C'])
    assert.equal(service.frames.cursorOf(runId).slice(0, 4).toString(), 'A\nC\n')
  })
}

test('15 扩容补读期间正常追加并结束，旧页上界不能收窄新封存', async t => {
  let capacity = 2
  const f = await fixture(t, () => capacity)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\n')
  capacity = 8
  await duringRestore(t, file, async () => {
    await service.processes.appendOutput(runId, 'C\n')
    const ended = once(service.events, 'terminal')
    f.exit()
    await ended
  })
  assert.equal((await service.readLog({ runId })).totalBytes, 4)
  assert.equal((await readRuns(f.dataDir)).records[0].logEndByte, 6)
})

async function duringRestore(t, file, action) {
  const fd = await open(file)
  const proto = Object.getPrototypeOf(fd)
  await fd.close()
  const read = proto.read
  t.mock.method(proto, 'read', async function (...args) {
    const result = await read.apply(this, args)
    await action()
    return result
  }, { times: 1 })
}

// 在读句柄取到真实长度时发起并发操作。只等入队，不在采样回调里反等写队列。
async function duringReadStat(t, file, action) {
  const fd = await open(file)
  const proto = Object.getPrototypeOf(fd)
  const original = await fd.stat({ bigint: true })
  await fd.close()
  const stat = proto.stat
  let hit = false
  t.after(() => assert.ok(hit, '确实拦到了目标日志的长度采样'))
  const gate = t.mock.method(proto, 'stat', async function (...args) {
    const observed = await stat.apply(this, args)
    if (observed.ino === original.ino && observed.dev === original.dev && observed.size === original.size) {
      gate.mock.restore()
      hit = true
      await action()
    }
    return observed
  })
}

for (const prefix of ['', 'A\n']) {
  test(`15 普通追加发生在读长度返回之前，${prefix ? '已有行' : '空窗口'}的续读与重放不回退`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    const { service } = f
    const file = service.logPathOf(service.recordOf(runId))
    if (prefix) await service.processes.appendOutput(runId, prefix)
    let output
    await duringReadStat(t, file, () => { output = service.processes.appendOutput(runId, 'C\n') })
    const first = await service.readLog({ runId })
    await output
    assert.equal(first.totalBytes, prefix.length)
    const next = await service.readLog({ runId, runSeq: first.runSeq, afterByte: first.nextByte })
    assert.deepEqual(next.lines.map(line => line.text), ['C'])
    assert.equal(service.frames.cursorOf(runId).slice(0, next.totalBytes).toString(), prefix + 'C\n')
  })
}

for (const mode of ['读后退出', '读后续写', '同时退出', '同时续写']) {
  test(`15 读到截短后外部补回原长度，${mode}不接收外部尾部`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    const { service } = f
    const file = service.logPathOf(service.recordOf(runId))
    await service.processes.appendOutput(runId, 'A\nB\n')
    await truncate(file, 2)
    const ended = once(service.events, 'terminal')
    let output
    await duringReadStat(t, file, async () => {
      await appendFile(file, 'Y\n')
      if (mode === '同时续写') output = service.processes.appendOutput(runId, 'C\n')
      if (mode === '同时退出') f.exit()
    })
    const first = await service.readLog({ runId })
    if (mode !== '同时续写') assert.equal(await readFile(file, 'utf8'), 'A\nY\n')
    assert.equal(first.totalBytes, 2)
    if (mode === '读后续写') output = service.processes.appendOutput(runId, 'C\n')
    await output
    const expected = mode.endsWith('续写') ? 'A\nC\n' : 'A\n'
    if (mode !== '同时退出') f.exit()
    await ended
    const sealed = service.recordOf(runId).logEndByte
    await f.reload()
    const cold = await f.service.readLog({ runId })
    assert.deepEqual(cold.lines.map(line => line.text), expected.trim().split('\n'))
    assert.equal((await f.search(runId, 'Y')).totalMatches, 0)
    await f.start()
    const archive = await readFile(f.service.runsState().runs[0].previous.logPath, 'utf8')
    assert.deepEqual({ sealed, cold: cold.totalBytes, archive }, { sealed: expected.length, cold: expected.length, archive: expected })
  })
}

test('15 半字在读取长度期间补齐，分页不从码点中间切开', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const file = f.service.logPathOf(f.service.recordOf(runId))
  const bytes = Buffer.from('a中')
  await f.service.processes.appendOutput(runId, bytes.subarray(0, 3))
  let output
  await duringReadStat(t, file, () => {
    output = f.service.processes.appendOutput(runId, bytes.subarray(3))
  })
  const first = await f.service.readLog({ runId })
  await output
  const next = await f.service.readLog({ runId, runSeq: first.runSeq, afterByte: first.nextByte })
  assert.deepEqual([first.nextByte, first.lines[0].text, next.nextByte, next.lines[0]?.text], [1, 'a', 4, '中'])
})

test('15 空日志扩容与首批写入交错，续读不按旧容量丢掉首行', async t => {
  let capacity = 2
  const f = await fixture(t, () => capacity)
  const runId = await f.start()
  const file = f.service.logPathOf(f.service.recordOf(runId))
  capacity = 1024
  let output
  await duringReadStat(t, file, () => {
    output = f.service.processes.appendOutput(runId, 'A\nB\n')
  })
  const first = await f.service.readLog({ runId })
  await output
  assert.equal(first.totalBytes, 0)
  const next = await f.service.readLog({ runId, runSeq: first.runSeq, afterByte: 0 })
  assert.deepEqual(next.lines.map(line => line.text), ['A', 'B'])
  assert.equal((await f.search(runId, 'A')).totalMatches, 1)
})

async function interruptRead(t, file, mode) {
  const fd = await open(file)
  const proto = Object.getPrototypeOf(fd)
  await fd.close()
  const read = proto.read
  t.mock.method(proto, 'read', function (buffer, offset, length, position) {
    if (mode === '短读') return read.call(this, buffer, offset, Math.min(2, length), position)
    if (mode === '零进展') return { bytesRead: 0, buffer }
    throw Object.assign(new Error('读取中断'), { code: 'EIO' })
  }, { times: 1 })
}

for (const mode of ['短读', '零进展', '读取中断']) {
  test(`15 冷开回灌${mode}不是截短，不得改写封存末尾`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    const file = f.service.logPathOf(f.service.recordOf(runId))
    await f.service.processes.appendOutput(runId, 'A\nB\n')
    const ended = once(f.service.events, 'terminal')
    f.exit()
    await ended
    await f.reload()
    await interruptRead(t, file, mode)
    const first = await f.service.readLog({ runId })
    if (mode === '短读') assert.equal(first.totalBytes, 4)
    else assert.equal(first.code, 'log/unreadable')
    const page = await f.service.readLog({ runId })
    assert.deepEqual(page.lines.map(line => line.text), ['A', 'B'])
    assert.equal((await readRuns(f.dataDir)).records[0].logEndByte, 4)
    await f.start()
    assert.equal(await readFile(f.service.runsState().runs[0].previous.logPath, 'utf8'), 'A\nB\n')
  })
}

test('15 活跃窗口已确认截短后回灌失败，后续输出仍从确认位置续写', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\n')
  await truncate(file, 2)
  await duringReadStat(t, file, () => appendFile(file, 'Y\n'))
  await interruptRead(t, file, '读取中断')
  assert.equal((await service.readLog({ runId })).code, 'log/unreadable')
  await service.processes.appendOutput(runId, 'C\n')
  assert.equal(await readFile(file, 'utf8'), 'A\nC\n')
  assert.deepEqual((await service.readLog({ runId })).lines.map(line => line.text), ['A', 'C'])
  assert.equal(service.frames.cursorOf(runId).slice(0, 4).toString(), 'A\nC\n')
})

test('15 换文件后回灌中断，窗口与记录须在恢复后一起换代', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'old\n')
  await rename(file, file + '.old')
  await writeFile(file, 'new\n')
  await interruptRead(t, file, '零进展')
  assert.equal((await service.readLog({ runId })).code, 'log/unreadable')
  assert.equal(service.logWindows.peek(runId).runSeq(), service.recordOf(runId).runSeq)
  const next = await service.readLog({ runId })
  assert.equal(next.runSeq, 2)
  assert.equal(service.recordOf(runId).runSeq, next.runSeq)
  assert.deepEqual(next.lines.map(line => line.text), ['new'])
})

for (const mode of ['读完续写', '读取中断', '回灌中续写']) {
  test(`15 仅扩容回灌时观察到截短，${mode}仍按确认位置续写`, async t => {
    let capacity = 2
    const f = await fixture(t, () => capacity)
    const runId = await f.start()
    const { service } = f
    const file = service.logPathOf(service.recordOf(runId))
    await service.processes.appendOutput(runId, 'A\nB\n')
    capacity = 8
    const append = async () => {
      await appendFile(file, 'Y\n')
      await service.processes.appendOutput(runId, 'C\n')
    }
    await duringReadStat(t, file, () => truncate(file, 2))
    if (mode === '读取中断') await interruptRead(t, file, mode)
    if (mode === '回灌中续写') await duringRestore(t, file, append)
    const page = await service.readLog({ runId })
    if (mode === '读取中断') assert.equal(page.code, 'log/unreadable')
    else assert.equal(page.totalBytes, 2)
    if (mode !== '回灌中续写') await append()
    assert.equal(await readFile(file, 'utf8'), 'A\nC\n')
    assert.deepEqual((await service.readLog({ runId })).lines.map(line => line.text), ['A', 'C'])
    assert.equal(service.frames.cursorOf(runId).slice(0, 4).toString(), 'A\nC\n')
  })
}

test('15 写入器退出关闭期间开始读取，不能以旧运行态跳过封存修正', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\n')
  const writer = service.processes.writerOf(runId)
  const close = writer.close
  const closing = Promise.withResolvers(), release = Promise.withResolvers()
  t.mock.method(writer, 'close', async () => { closing.resolve(); await release.promise; return close() })
  const ended = once(service.events, 'terminal')
  f.exit()
  try {
    await closing.promise
    await truncate(file, 2)
    await duringReadStat(t, file, async () => {
      await appendFile(file, 'Y\n')
      release.resolve()
      await ended
    })
    assert.equal((await service.readLog({ runId })).totalBytes, 2)
    assert.equal((await readRuns(f.dataDir)).records[0].logEndByte, 2)
  } finally { release.resolve() }
})

test('15 重新启动与旧日志截短采样相遇，归档按已观察到的前缀复制', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\n')
  const ended = once(service.events, 'terminal')
  f.exit()
  await ended
  await truncate(file, 2)
  let start
  const replaced = Promise.withResolvers()
  const replace = service.store.replaceInstance
  t.mock.method(service.store, 'replaceInstance', (...args) => { replaced.resolve(); return replace(...args) })
  await duringReadStat(t, file, async () => {
    await appendFile(file, 'Y\n')
    start = f.start()
    await replaced.promise
  })
  await service.readLog({ runId })
  await start
  assert.equal(await readFile(service.runsState().runs[0].previous.logPath, 'utf8'), 'A\n')
})

test('15 封存边界落盘失败不报成功，下一次读取重试仍不接收外尾', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const file = f.service.logPathOf(f.service.recordOf(runId))
  await f.service.processes.appendOutput(runId, 'A\nB\n')
  const ended = once(f.service.events, 'terminal')
  f.exit()
  await ended
  await truncate(file, 2)
  t.mock.method(f.service.store, 'persist', async () => ({ ok: false, reason: 'internal' }), { times: 1 })
  assert.equal((await f.service.readLog({ runId })).ok, false)
  await appendFile(file, 'Y\n')
  assert.equal((await f.service.readLog({ runId })).totalBytes, 2)
  assert.equal((await readRuns(f.dataDir)).records[0].logEndByte, 2)
})

for (const size of [0, 2]) {
  test(`15 已结束的日志冷开后截到 ${size} 字节，再追加不抬高封存和归档边界`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    const file = f.service.logPathOf(f.service.recordOf(runId))
    await f.service.processes.appendOutput(runId, 'A\nB\nC\n')
    const ended = once(f.service.events, 'terminal')
    f.exit()
    await ended
    await f.reload()
    await truncate(file, 4)
    await duringReadStat(t, file, () => truncate(file, size))
    assert.equal((await f.service.readLog({ runId })).totalBytes, size)
    assert.equal((await readRuns(f.dataDir)).records[0].logEndByte, size)
    await appendFile(file, 'Y\n')
    assert.equal((await f.service.readLog({ runId })).totalBytes, size)
    await f.reload()
    assert.equal(f.service.recordOf(runId).logEndByte, size)
    await f.start()
    assert.equal(await readFile(f.service.runsState().runs[0].previous.logPath, 'utf8'), 'A\n'.slice(0, size))
  })
}

test('15 读到截短后外部补回原长度，不能把同长度重写尾部当作本轮日志', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\n')
  await truncate(file, 2)
  await duringReadStat(t, file, () => writeFile(file, 'X\nY\n'))
  const page = await service.readLog({ runId })
  assert.deepEqual(page.lines.map(line => line.text), ['X'])
  assert.equal(service.frames.cursorOf(runId).slice(0, 4).toString(), 'X\n')
})

test('15 截短后写队列核实前文件再次缩短，按实际前缀封存，不混入外部追加', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const file = service.logPathOf(service.recordOf(runId))
  await service.processes.appendOutput(runId, 'A\nB\nC\n')
  await truncate(file, 4)
  await duringReadStat(t, file, () => truncate(file, 2))
  const first = await service.readLog({ runId })
  assert.equal(first.totalBytes, 2)
  await appendFile(file, 'external\n')
  const ended = once(service.events, 'terminal')
  f.exit()
  await ended
  assert.equal(service.recordOf(runId).logEndByte, 2)
  assert.deepEqual((await service.readLog({ runId })).lines.map(line => line.text), ['A'])
})

test('15 截短采样期间追加，本页保留原上界，续读、终态、冷开和归档均保留新行', async t => {
  const f = await fixture(t)
  const runId = await f.start()
  const { service } = f
  const record = service.recordOf(runId)
  const file = service.logPathOf(record)
  await service.processes.appendOutput(runId, 'A\nB\n')
  await truncate(file, 2)

  let output
  await duringReadStat(t, file, () => {
    output = service.processes.appendOutput(runId, 'C\n').then(() => appendFile(file, 'external\n'))
  })
  const first = await service.readLog({ runId })
  await output
  assert.equal(await readFile(file, 'utf8'), 'A\nC\nexternal\n')
  assert.deepEqual(first.lines.map(line => line.text), ['A'])
  const next = await service.readLog({ runId, runSeq: record.runSeq, afterByte: first.nextByte })
  assert.deepEqual(next.lines.map(line => line.text), ['C'])
  assert.equal((await f.search(runId, 'C')).totalMatches, 1)
  const ended = once(service.events, 'terminal')
  f.exit()
  await ended
  assert.equal(service.recordOf(runId).logEndByte, 4)
  await f.reload()
  assert.equal((await f.service.readLog({ runId })).totalBytes, 4)
  await f.start()
  assert.equal(await readFile(f.service.runsState().runs[0].previous.logPath, 'utf8'), 'A\nC\n')
})

for (const [payload, cold, before] of [['first\n', false], ['first\n', true], ['', true], ['first\n', true, true], ['', true, true]]) {
  test(`26 放弃后的外部尾部不进本轮或归档（${before ? '旧记录先冷开' : cold ? '冷开' : '原服务'}，${payload.length} 字节）`, async t => {
    const f = await fixture(t)
    const runId = await f.start()
    if (payload) await f.service.processes.appendOutput(runId, payload)
    const file = f.service.logPathOf(f.service.recordOf(runId))
    f.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await f.service.stop({ runId })
    if (before) {
      await f.service.store.drainPersist()
      f.service.store.closeWrites()
      await f.reload({ legacyRecord: true })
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
