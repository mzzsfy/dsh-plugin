import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { createDeepSearch } from '../src/lib/deep-search.mjs'
import { createLogWindows } from '../src/lib/log-windows.mjs'
import { createLogWriter } from '../src/lib/log-writer.mjs'
import { createRecord } from '../src/lib/record.mjs'
import { createService } from '../src/lib/service.mjs'

const KiB = 1024
const MiB = KiB * KiB
const runId = 'closure'
const cursor = { runId, runSeq: 1 }

async function fixture(t, capacity = MiB) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-log-closure-'))
  const service = createService({ dataDir, windowBytes: () => capacity, spawnProcess: () => assert.fail('不启动进程') })
  t.after(async () => {
    await service.processes.closePrepareWriter(runId)
    await service.shutdown()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const record = { ...createRecord({ runId, configId: 'c', workspace: dataDir }), state: 'running', cleared: true, queued: false }
  service.store.replace(record)
  const file = service.logPathOf(record)
  await mkdir(dirname(file), { recursive: true })
  service.frames.clearPoint(runId, record.runSeq, file)
  const writer = await service.processes.openPrepareWriter({ runId, logFile: file })
  const read = args => service.readLog({ ...cursor, ...args })
  const append = bytes => service.processes.appendOutput(runId, bytes)
  const subscribe = async (at = 0) => {
    const frames = []
    const res = new EventEmitter()
    res.writeHead = res.end = () => {}
    res.write = wire => {
      if (wire.startsWith('data: ')) frames.push(JSON.parse(wire.split('\n')[0].slice('data: '.length)))
      return true
    }
    const url = { searchParams: new URLSearchParams({ runId, seq: cursor.runSeq, at }) }
    await service.subscribeFrames({ req: new EventEmitter(), res, url })
    return frames
  }
  const deep = createDeepSearch({ lookup: id => service.recordOf(id), corrupted: () => false,
    limitBytes: () => capacity, windowOfResolved: service.windowOfResolved })
  const search = pattern => deep.start({ runId, pattern, caseSensitive: true, wholeWord: false, regex: false })
  return { service, writer, file, append, read, search, subscribe, resize: bytes => { capacity = bytes } }
}

test('前翻遇超长行，先返回靠近游标的报错行，下页再独占截短行，行号无洞', async t => {
  const { append, read } = await fixture(t)
  await append(`pre\n${'x'.repeat(300 * KiB)}\nERR short\nWARN short\nanchor\n`)
  const near = await read({ beforeLine: 5 })
  assert.equal(near.firstLine, 3)
  assert.deepEqual(near.lines.map(row => row.text), ['ERR short', 'WARN short'])
  assert.equal(near.lossy, false)
  assert.equal(near.atEnd, false)
  const long = await read({ beforeLine: near.firstLine })
  assert.deepEqual(long.lines.map(row => row.line), [2])
  assert.deepEqual(long.truncated, [{ byteOffset: 4, shownBytes: 256 * KiB, totalBytes: 300 * KiB }])
  const first = await read({ beforeLine: long.firstLine })
  assert.deepEqual(first.lines.map(row => row.text), ['pre'])
  assert.equal(first.atEnd, true)
})

test('热写淘汰后前翻、跟随和搜索在同一行首报告缺口', async t => {
  const { append, read, search } = await fixture(t)
  const rows = Array.from({ length: 1280 }, (_, i) => `line-${i + 1}:`.padEnd(KiB - 1, '.') + '\n')
  for (let i = 0; i < rows.length; i += 32) await append(rows.slice(i, i + 32).join(''))
  const before = await read({ beforeLine: 300, limitLines: 100 })
  const after = await read({ afterByte: 0, limitLines: 1 })
  const hits = await search('line-257:')
  assert.deepEqual([before.firstLine, after.firstLine, hits.windowStart], [257, 257, 257])
  assert.deepEqual(before.windowStart, { byte: 256 * KiB, line: 257 })
  assert.deepEqual(after.windowStart, before.windowStart)
  assert.equal(before.lossy && before.atEnd, true)
  assert.equal(before.lines.length, 43)
  assert.equal(before.lines[0].text.startsWith('line-257:'), true)
  assert.equal(before.lines.at(-1).line, 299)
  assert.deepEqual((await read({ beforeLine: 257 })).lines, [])
})

test('切口在行中时页和搜索从同一行首开始，帧只发缓存的字节，扩容回灌后继续热写不漂移', async t => {
  const { append, read, search, subscribe, resize } = await fixture(t, 1024)
  const line = `${'a'.repeat(299)}\n`
  await append(line.repeat(5))
  const check = async (lineNo, cut) => {
    const before = await read({ beforeLine: lineNo + 2 })
    const after = await read({ afterByte: 0 })
    assert.deepEqual(before.windowStart, { byte: (lineNo - 1) * 300, line: lineNo })
    assert.deepEqual(after.windowStart, before.windowStart)
    assert.equal(after.firstLine, lineNo)
    assert.equal((await search('absent')).windowStart, lineNo)
    assert.equal((await subscribe())[1].startByte, cut)
  }
  await check(2, 476)
  resize(1200)
  await read({ limitLines: 1 })
  await append(line)
  await check(3, 600)
})

test('订阅先于任何读页时也按当前容量重放，调大后可重取', async t => {
  const { append, subscribe, resize } = await fixture(t, 2 * MiB)
  await append(Buffer.alloc(MiB / 4, 'x'))
  await append(Buffer.alloc(MiB, 'y'))
  resize(MiB)
  const frames = await subscribe()
  assert.equal(frames[1].startByte, MiB / 4)
  assert.equal(frames.at(-1).endByte, MiB + MiB / 4)
  assert.ok(frames.slice(1).every(frame => !frame.text.includes('x')))
  resize(2 * MiB)
  assert.equal((await subscribe())[1].startByte, 0)
})

test('半字到达时 HTTP、搜索、重放停在同一可解码边界；补齐后不重复不漏字', async t => {
  const { append, read, search, subscribe, resize } = await fixture(t)
  const bytes = Buffer.from('a中')
  await append(bytes.subarray(0, 3))
  resize(2 * MiB)
  const opened = await read({ limitLines: 1 })
  assert.deepEqual([opened.totalBytes, opened.nextByte, opened.lines[0].text], [1, 1, 'a'])
  const found = await search('\ufffd')
  assert.deepEqual([found.fileBytes, found.totalMatches], [1, 0])
  const replay = await subscribe(opened.nextByte)
  assert.deepEqual(replay.map(frame => frame.kind), ['state'])
  await append(bytes.subarray(3))
  const after = await read({ afterByte: opened.nextByte })
  assert.deepEqual([after.firstLineByte, after.nextByte, after.lines[0].text], [1, 4, '中'])
  assert.deepEqual(replay.slice(1).map(f => [f.startByte, f.endByte, f.text]), [[1, 4, '中']])
})

test('已确认终态的首次回灌保留未闭合尾字节，重放与读页均逐字节替换', async t => {
  const { service, file, read, subscribe } = await fixture(t)
  await service.processes.closePrepareWriter(runId)
  service.store.update(runId, { state: 'exited' })
  service.frames.forget(runId)
  await writeFile(file, Buffer.from([0xe4, 0xb8]))
  const replay = await subscribe()
  assert.deepEqual(replay.slice(1).map(f => [f.startByte, f.endByte, f.text]), [[0, 2, '\ufffd\ufffd']])
  const page = await read({ afterByte: 0 })
  assert.deepEqual([page.nextByte, page.totalBytes, page.lines[0].text], [2, 2, '\ufffd\ufffd'])
})

for (const first of ['订阅', '读页', '写端']) {
  test(`第一次读前同大小替换，${first}先发现只换一代，旧游标与旧写入均不能串入`, async t => {
    const { writer, file, append, subscribe, read, service } = await fixture(t)
    await append('old\n')
    await rename(file, `${file}.rotated`)
    await writeFile(file, 'new\n')
    if (first === '写端') await append('stale\n')
    const frames = first === '订阅' ? await subscribe(4) : null
    const stale = await read({ afterByte: 0 })
    assert.deepEqual(stale, { ok: false, code: 'log/invalid-cursor', runSeq: 2 })
    const replay = frames ?? await subscribe(4)
    assert.deepEqual(replay.map(f => [f.runSeq, f.text ?? f.kind]), [[2, 'state'], [2, 'new\n']])
    await append('ignored\n')
    assert.equal(writer.stale(), true)
    const fresh = await read({ runSeq: 2, afterByte: 0 })
    assert.deepEqual(fresh.lines.map(row => row.text), ['new'])
    assert.equal(service.recordOf(runId).runSeq, 2)
    assert.equal(await readFile(file, 'utf8'), 'new\n')
    assert.equal(replay.length, 2)
  })
}

test('打开后首次写入前已轮转：第一次写入即通知旧句柄失效', async t => {
  const { file } = await fixture(t)
  const replaced = []
  const writer = createLogWriter({ file, onReplace: info => replaced.push(info) })
  t.after(() => writer.close())
  await writer.openAtEnd()
  await rename(file, `${file}.old`)
  await writeFile(file, '')
  await writer.write('stale')
  assert.equal(writer.stale(), true)
  assert.equal(replaced.length, 1)
  assert.equal(writer.identity(), replaced[0].oldIdentity)
  assert.notEqual(replaced[0].newIdentity, replaced[0].oldIdentity)
})

test('上一轮从归档句柄首次建窗，归属复核失败不得按路径回退或换代', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-log-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'previous.log')
  const windows = createLogWindows({ pathOf: record => record.logPath, onReplace: () => assert.fail('归档不能换代') })
  const record = { ...cursor, archived: true, state: 'exited', cleared: true, logPath: file,
    openReader: async () => ({ ok: true, handle: await open(file, 'r') }) }
  await writeFile(file, 'old\n')
  const first = await windows.resolve(record)
  assert.deepEqual([first.total, first.totalLines, first.runSeq], [4, 1, 1])
  await rename(file, `${file}.old`)
  await writeFile(file, 'new\n')
  record.openReader = async () => ({ ok: false, detail: 'file-missing' })
  const denied = await windows.resolve(record)
  assert.deepEqual([denied.clean, denied.reason, denied.detail], [false, 'log/unreadable', 'file-missing'])
})
