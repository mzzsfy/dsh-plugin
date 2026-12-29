import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { createFrameHub, createFrameSource } from '../src/lib/frames.mjs'
import { createFrameWindow, FRAME_MAX_BYTES, readWindowBytes } from '../src/lib/frame-buffer.mjs'

const record = { runId: 'run', runSeq: 1, state: 'running', cleared: true }

async function fileIdentity(file) {
  const { dev, ino } = await stat(file, { bigint: true })
  return `${dev}:${ino}`
}

function fixture(t, capacity) {
  let current = record
  const recordOf = () => current
  const source = createFrameSource({ records: () => ({ byRunId: recordOf }), capacityOf: () => capacity })
  const hub = createFrameHub({ recordOf }).attach(source)
  t.after(() => {
    clearInterval(hub.heartbeat)
    for (const connection of hub.connections) hub.closeConnection(connection)
  })
  const window = source.cursorOf(record.runId)
  const append = (buffer) => {
    const startByte = window.writtenPosition()
    source.output(record.runId, record.runSeq, { startByte, endByte: startByte + buffer.length, buffer })
  }
  const listen = ({ at = 0, clientId = 'panel', writable = () => true } = {}) => {
    const res = new EventEmitter()
    const req = new EventEmitter()
    const frames = []
    res.writeHead = () => {}
    res.end = () => { res.ended = true }
    res.write = (wire) => {
      if (!wire.startsWith('data: ')) return true
      const frame = JSON.parse(wire.split('\n')[0].slice('data: '.length))
      frames.push(frame)
      return writable(frame)
    }
    const url = { searchParams: new URLSearchParams({ runId: record.runId, seq: record.runSeq, at, clientId }) }
    return { res, req, frames, subscribed: hub.subscribe({ req, res, url }) }
  }
  return { append, listen, source, hub, window, remove: () => { current = null } }
}

test('窗口:从块内起读不多取字节，跨盘和内存时前缀在前', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frame-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'run.log')
  await writeFile(file, 'abcdefghij')
  const window = createFrameWindow({ capacity: 6, file, identity: await fileIdentity(file) })
  assert.equal((await readWindowBytes(window, 2, 5)).toString(), 'cde')
  window.push(0, Buffer.from('abcdefghij'))
  assert.equal(window.slice(5, 8).toString(), 'fgh')
  assert.equal((await readWindowBytes(window, 1, 8)).toString(), 'bcdefgh')
  await window.restore()
  assert.equal((await readWindowBytes(window, 4, 7)).toString(), 'efg')
})

test('窗口:淘汰大块和接收小视图都不再引用原始大缓冲区', () => {
  const window = createFrameWindow({ capacity: 8 })
  const original = Buffer.alloc(FRAME_MAX_BYTES * 4, 'a')
  window.push(0, original)
  original.fill(0)
  assert.equal(window.slice(0, original.length).toString(), 'aaaaaaaa')
  original.fill('b')
  window.push(original.length, original.subarray(0, 8))
  original.fill(0)
  assert.equal(window.slice(original.length, original.length + 8).toString(), 'bbbbbbbb')
})

test('重放:回灌后只发实际缓存的完整字符，不把行首当成缓存起点', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frame-restore-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'run.log')
  const line = Buffer.from('start汉end')
  await writeFile(file, line)
  const { listen, window } = fixture(t, 5)
  window.reset({ file, writtenPos: line.length })
  await window.restore()
  assert.equal(window.range().startByte, 0)
  const listener = listen()
  await listener.subscribed
  assert.equal(listener.frames[1].text, 'end')
  assert.equal(listener.frames[1].startByte, line.length - 3)
  assert.equal(listener.frames[1].endByte, line.length)
})

test('实时:大块按帧拆分，UTF-8 切点和非零绝对偏移连续', async (t) => {
  const { listen, append } = fixture(t)
  const listener = listen()
  await listener.subscribed
  append(Buffer.from('head'))
  const text = 'a'.repeat(FRAME_MAX_BYTES - 1) + '汉' + 'b'.repeat(FRAME_MAX_BYTES)
  append(Buffer.from(text))
  const outputs = listener.frames.slice(2)
  let cursor = 'head'.length
  for (const { startByte, endByte } of outputs) {
    assert.equal(startByte, cursor)
    assert.ok(endByte - startByte <= FRAME_MAX_BYTES)
    cursor = endByte
  }
  assert.equal(outputs.map((item) => item.text).join('') === text, true)
  assert.equal(cursor, 'head'.length + Buffer.byteLength(text))
})

test('订阅:响应头写失败不会留下连接或监听器', async (t) => {
  const { hub } = fixture(t)
  const req = new EventEmitter()
  const res = new EventEmitter()
  res.writeHead = () => { throw new Error('response-failed') }
  res.end = () => {}
  await assert.rejects(hub.subscribe({ req, res, url: { searchParams: new URLSearchParams() } }), /response-failed/)
  assert.equal(hub.connections.size, 0)
  assert.equal(res.listenerCount('close'), 0)
  assert.equal(req.listenerCount('aborted'), 0)
})

test('重放:旧游标夹到窗口，读取和对齐探针均按帧有界，跨帧 UTF-8 不切断', async (t) => {
  const frame = FRAME_MAX_BYTES
  const total = 8 * frame
  const { append, listen, window } = fixture(t, total)
  const body = Buffer.alloc(total, 'a')
  body.write('汉', frame - 1)
  body.write('字', total - 8)
  append(Buffer.from('older'))
  for (let i = 0; i < total; i += frame) append(body.subarray(i, i + frame))
  const reads = []
  const slice = window.slice
  window.slice = (from, to) => {
    const bytes = slice(from, to)
    reads.push(bytes.length)
    return bytes
  }
  const first = listen()
  await first.subscribed
  const output = first.frames.slice(1)
  const tail = listen({ at: window.writtenPosition() - 7 })
  await tail.subscribed
  const copied = reads.reduce((sum, size) => sum + size, 0)
  t.diagnostic(`窗口 ${total} B，两次订阅读取 ${copied} B，最大块 ${Math.max(...reads)} B`)
  assert.ok(Math.max(...reads) <= frame + 4)
  assert.ok(copied <= total + 4 * reads.length + 8)
  let cursor = window.bufferStart()
  for (const item of output) {
    assert.equal(item.startByte, cursor)
    assert.ok(item.endByte - item.startByte <= frame)
    cursor = item.endByte
  }
  assert.equal(cursor, window.writtenPosition())
  assert.equal(output.map((item) => item.text).join('') === body.toString(), true)
  assert.equal(tail.frames[1].text, '字aaaaa')
})

test('重放:写满时等 drain，实时帧不能越过历史帧或重发已写帧', async (t) => {
  const { append, listen } = fixture(t)
  append(Buffer.alloc(FRAME_MAX_BYTES, 'a'))
  append(Buffer.from('second'))
  let blocked = true
  const listener = listen({ writable: (frame) => frame.kind !== 'output' || !blocked })
  await nextTurn()
  append(Buffer.from('third'))
  assert.equal(listener.frames.length, 2)
  assert.equal(listener.res.listenerCount('drain'), 1)
  blocked = false
  listener.res.emit('drain')
  const connection = await listener.subscribed
  assert.equal(connection.closed, false)
  assert.deepEqual(listener.frames.slice(2).map((frame) => frame.text), ['second', 'third'])
  assert.equal(listener.frames[2].startByte, FRAME_MAX_BYTES)
  assert.equal(listener.frames[3].startByte, FRAME_MAX_BYTES + 'second'.length)
  assert.equal(listener.res.listenerCount('drain'), 0)
})

test('重放:等待 drain 时断开，订阅结束且无残余监听器', async (t) => {
  const { append, listen, hub } = fixture(t)
  append(Buffer.from('line'))
  const listener = listen({ writable: () => false })
  await nextTurn()
  assert.equal(listener.res.listenerCount('drain'), 1)
  listener.req.emit('aborted')
  assert.equal((await listener.subscribed).closed, true)
  assert.equal(hub.connections.size, 0)
  assert.equal(listener.res.listenerCount('drain'), 0)
  assert.equal(listener.res.listenerCount('close'), 0)
})

test('重放:写满期间发生淘汰，读回缺失前缀后无缝接续实时帧', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frame-drain-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'run.log')
  await writeFile(file, 'abcdefghij')
  const { listen, window, append } = fixture(t, 6)
  window.reset({ file })
  window.setIdentity(await fileIdentity(file))
  append(Buffer.from('abcdef'))
  const listener = listen({ writable: (frame) => frame.kind !== 'state' })
  append(Buffer.from('ghij'))
  listener.res.emit('drain')
  await listener.subscribed
  assert.deepEqual(listener.frames.slice(1).map(({ startByte, endByte, text }) => [startByte, endByte, text]), [
    [0, 6, 'abcdef'],
    [6, 10, 'ghij'],
  ])
})

test('实时:持续高产出只留有界尾部，慢连接排空后从最新窗口续发，不影响其他面板', async (t) => {
  const { append, listen, hub } = fixture(t, 2 * FRAME_MAX_BYTES)
  let blocked = true
  const slow = listen({ writable: (frame) => frame.kind !== 'output' || !blocked })
  const fast = listen({ clientId: 'fast' })
  const connection = await slow.subscribed
  await fast.subscribed
  const chunk = Buffer.alloc(FRAME_MAX_BYTES, 'x')
  append(chunk)
  append(chunk)
  assert.equal(connection.closed, false)
  assert.equal(slow.frames.length, 2)
  slow.res.emit('drain')
  await nextTurn()
  assert.equal(slow.frames.length, 3)
  assert.equal(connection.closed, false)
  for (let i = 0; i < 32; i += 1) append(chunk)
  assert.equal(connection.closed, false)
  assert.equal(slow.frames.length, 3)
  assert.equal(hub.connections.size, 2)
  assert.equal(fast.frames.length, 35)
  blocked = false
  slow.res.emit('drain')
  await nextTurn()
  assert.deepEqual(slow.frames.slice(3).map((frame) => frame.startByte), [32 * FRAME_MAX_BYTES, 33 * FRAME_MAX_BYTES])
  append(Buffer.from('tail'))
  assert.equal(slow.frames.at(-1).startByte, 34 * FRAME_MAX_BYTES)
  assert.equal(slow.frames.at(-1).text, 'tail')
  assert.equal(slow.res.listenerCount('drain'), 0)
})

test('实时:慢连接补发不能跨过状态帧合并，反复写满不丢帧', async (t) => {
  const { append, listen, source } = fixture(t)
  const slow = listen({ writable: (frame) => frame.kind !== 'output' })
  await slow.subscribed
  append(Buffer.from('x'))
  append(Buffer.from('a'))
  append(Buffer.from('b'))
  source.state(record)
  append(Buffer.from('c'))
  append(Buffer.from('d'))
  slow.res.emit('drain')
  await nextTurn()
  assert.deepEqual(slow.frames.map((frame) => frame.text ?? frame.kind), ['state', 'x', 'ab'])
  slow.res.emit('drain')
  await nextTurn()
  assert.deepEqual(slow.frames.map((frame) => frame.text ?? frame.kind), ['state', 'x', 'ab', 'state', 'cd'])
})

test('实时:drain 续发遇到非法续字节也不能回退覆盖先前帧', async (t) => {
  const { append, listen } = fixture(t)
  let blocked = true
  const slow = listen({ writable: (frame) => frame.kind !== 'output' || !blocked })
  await slow.subscribed
  append(Buffer.from('123'))
  append(Buffer.from([0x80, 0x61]))
  blocked = false
  slow.res.emit('drain')
  await nextTurn()
  assert.equal(slow.frames[2].startByte, 3)
  assert.equal(slow.frames[2].text, '\ufffda')
})

test('实时:写失败越过空洞前的尾帧先于恢复帧送到，孤立续字节不丢失', async (t) => {
  const { append, listen, source } = fixture(t)
  const listener = listen({ writable: (frame) => frame.text !== 'a' })
  await listener.subscribed
  append(Buffer.from('a'))
  append(Buffer.from('b'))
  source.advance(record.runId, 5)
  source.recovery(record, { holeStartByte: 2, holeEndByte: 5, droppedBytesNow: 3 })
  append(Buffer.from([0x80, 0x63]))
  listener.res.emit('drain')
  assert.deepEqual(listener.frames.slice(1).map(({ text, startByte, endByte, holeStartByte, holeEndByte }) =>
    [text ?? 'recovery', startByte ?? holeStartByte, endByte ?? holeEndByte]), [
    ['a', 0, 1], ['b', 1, 2], ['recovery', 2, 5], ['\ufffdc', 5, 7],
  ])
})

test('实时:取消并遗忘记录后排空，尾帧仍在终结帧前', async (t) => {
  const { append, listen, source, remove } = fixture(t)
  const listener = listen({ writable: (frame) => frame.text !== 'a' })
  await listener.subscribed
  append(Buffer.from('a'))
  append(Buffer.from('b'))
  remove()
  source.end(record.runId, record.runSeq, 'cancelled')
  source.forget(record.runId)
  listener.res.emit('drain')
  assert.deepEqual(listener.frames.map((frame) => frame.text ?? frame.reason ?? frame.kind), ['state', 'a', 'b', 'cancelled'])
})

test('实时:长时间没有 drain 也只留有界尾部，记录移除仍能先发最后一帧', async (t) => {
  const { append, listen, source, remove } = fixture(t, FRAME_MAX_BYTES * 2)
  const listener = listen({ writable: (frame) => frame.text !== 'a' })
  const connection = await listener.subscribed
  append(Buffer.from('a'))
  const chunk = Buffer.alloc(FRAME_MAX_BYTES, 'b')
  for (let index = 0; index < 80; index += 1) append(chunk)
  append(Buffer.from('tail'))
  assert.equal(listener.res.listenerCount('drain'), 1)
  assert.ok(connection.pendingBytes + connection.tailBytes <= 1024 * 1024)
  remove()
  source.end(record.runId, record.runSeq, 'cancelled')
  source.forget(record.runId)
  listener.res.emit('drain')
  assert.equal(connection.closed, false)
  assert.equal(listener.frames.at(-2).text.endsWith('tail'), true)
  assert.equal(listener.frames.at(-2).endByte, 1 + 80 * FRAME_MAX_BYTES + 4)
  assert.equal(listener.frames.at(-1).reason, 'cancelled')
  assert.equal(connection.pendingBytes, 0)
  assert.equal(connection.tailBytes, 0)
})

test('重放:窗口起点的孤立续字节仍算一个替换字符', async (t) => {
  const { append, listen } = fixture(t, 2)
  append(Buffer.from([0x78, 0x80, 0x61]))
  const listener = listen()
  await listener.subscribed
  assert.equal(listener.frames[1].startByte, 1)
  assert.equal(listener.frames[1].text, '\ufffda')
})

test('重放:合法多字节后接孤立续字节时不回退到合法字符内部', async (t) => {
  const { append, listen } = fixture(t)
  const body = Buffer.concat([Buffer.alloc(FRAME_MAX_BYTES - 5, 'a'), Buffer.from('汉'), Buffer.alloc(4, 0x80)])
  append(body)
  const listener = listen()
  await listener.subscribed
  assert.equal(listener.frames.slice(1).map((frame) => frame.text).join('').slice(-5), '汉\ufffd\ufffd\ufffd\ufffd')
})

test('实时:慢连接排空后跨 data 的同一汉字完整显示，坐标不变', async (t) => {
  const { append, listen } = fixture(t)
  const listener = listen({ writable: (frame) => frame.text !== 'a' })
  await listener.subscribed
  append(Buffer.from('a'))
  append(Buffer.from([0xe6]))
  append(Buffer.from([0xb1, 0x89]))
  listener.res.emit('drain')
  assert.deepEqual(listener.frames.slice(2).map(({ startByte, endByte, text }) => [startByte, endByte, text]), [[1, 4, '汉']])
})

test('订阅:提前断开或首次写入销毁的响应不能顶替同标识健康连接', async (t) => {
  const { listen, hub } = fixture(t)
  const healthy = await listen().subscribed
  for (const mode of ['aborted', 'destroyed', 'writableEnded', 'destroyOnWrite']) {
    const req = new EventEmitter()
    const res = new EventEmitter()
    req.aborted = mode === 'aborted'
    res.destroyed = mode === 'destroyed'
    res.writableEnded = mode === 'writableEnded'
    res.writeHead = () => {}
    res.end = () => {}
    res.write = () => {
      if (mode === 'destroyOnWrite') res.destroyed = true
      return mode !== 'destroyOnWrite'
    }
    const url = { searchParams: new URLSearchParams({ runId: record.runId, clientId: 'panel' }) }
    await hub.subscribe({ req, res, url })
    assert.deepEqual([...hub.connections], [healthy], mode)
    assert.equal(res.listenerCount('drain'), 0)
  }
})

test('重放:补读前缀时文件身份变化，不能串接新文件和旧窗口', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frame-id-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'run.log')
  await writeFile(file, 'abcdefgh')
  const { dev, ino } = await stat(file, { bigint: true })
  const window = createFrameWindow({ file, capacity: 4, identity: `${dev}:${ino}` })
  window.push(0, Buffer.from('abcdefgh'))
  assert.equal((await readWindowBytes(window, 1, 7)).toString(), 'bcdefg')
  await rename(file, join(dir, 'rotated.log'))
  await writeFile(file, '12345678')
  assert.equal((await readWindowBytes(window, 1, 7)).length, 0)
  window.setIdentity(null)
  assert.equal((await readWindowBytes(window, 1, 7)).length, 0, '身份未知不能按路径补盘')
  assert.equal((await readWindowBytes(window, 4, 7)).toString(), 'efg', '仍可只读原始缓存')
})

test('慢连接:恢复前的尾部不再参与恢复后的滚动淘汰', async (t) => {
  const { append, source, listen } = fixture(t)
  const slow = listen({ writable: (frame) => frame.text !== 'a' })
  const connection = await slow.subscribed
  append(Buffer.from('a'))
  append(Buffer.from('b'))
  source.advance(record.runId, 5)
  source.recovery(record, { holeStartByte: 2, holeEndByte: 5, droppedBytesNow: 3 })
  append(Buffer.alloc(FRAME_MAX_BYTES, 'x'))
  append(Buffer.alloc(FRAME_MAX_BYTES, 'y'))
  slow.res.emit('drain')
  assert.deepEqual(slow.frames.map((frame) => frame.text?.[0] ?? frame.holeStartByte ?? frame.kind), ['state', 'a', 'b', 2, 'x', 'y'])
  assert.equal(connection.pendingBytes + connection.tailBytes, 0)
})

test('慢连接:多次恢复冻结的正文超总预算后显式回收，不静默删除旧尾帧', async (t) => {
  const { append, source, listen, window, hub } = fixture(t)
  const slow = listen({ writable: (frame) => frame.text !== 'a' })
  const connection = await slow.subscribed
  append(Buffer.from('a'))
  const page = Buffer.alloc(FRAME_MAX_BYTES, 'x')
  for (let i = 0; i < 8 && !connection.closed; i += 1) {
    append(page)
    append(page)
    const start = window.writtenPosition()
    source.advance(record.runId, start + 1)
    source.recovery(record, { holeStartByte: start, holeEndByte: start + 1, droppedBytesNow: 1 })
    assert.ok(connection.pendingBytes + connection.tailBytes <= 1024 * 1024)
  }
  assert.equal(connection.closed, true)
  assert.equal(slow.res.ended, true)
  assert.equal(hub.connections.size, 0)
  assert.equal(slow.res.listenerCount('drain'), 0)
  assert.equal(connection.pendingBytes + connection.tailBytes, 0)
})

test('慢连接:超出尾部预算后，窗口补发与实时帧同样拼合跨块码点', async (t) => {
  const { append, listen } = fixture(t)
  const slow = listen({ writable: (frame) => frame.text !== 'a' })
  const fast = listen({ clientId: 'fast' })
  await Promise.all([slow.subscribed, fast.subscribed])
  append(Buffer.from('a'))
  append(Buffer.from([0xe6]))
  append(Buffer.from([0xb1, 0x89]))
  append(Buffer.alloc(FRAME_MAX_BYTES, 'x'))
  append(Buffer.alloc(FRAME_MAX_BYTES, 'y'))
  slow.res.emit('drain')
  const textOf = (listener) => listener.frames.map((frame) => frame.text).join('')
  assert.equal(textOf(slow).slice(0, 4), 'a汉xx')
  assert.ok(textOf(slow) === textOf(fast))
})

test('实时:无订阅时先写半字，重连只重放完整部分，后到的字节按原偏移续发', async t => {
  const { append, listen, window } = fixture(t)
  const bytes = Buffer.from('a中𠀀尾')
  append(bytes.subarray(0, 3))
  const first = listen()
  await first.subscribed
  assert.equal(window.writtenPosition(), 3)
  assert.deepEqual(first.frames.slice(1).map(f => [f.startByte, f.endByte, f.text]), [[0, 1, 'a']])
  for (let offset = 3; offset < bytes.length; offset++) append(bytes.subarray(offset, offset + 1))
  assert.deepEqual(first.frames.slice(1).map(f => [f.startByte, f.endByte, f.text]), [
    [0, 1, 'a'], [1, 4, '中'], [4, 8, '𠀀'], [8, 11, '尾'],
  ])
  const replay = listen({ at: 2 })
  await replay.subscribed
  assert.deepEqual(replay.frames.slice(1).map(f => [f.startByte, f.endByte, f.text]), [[1, 11, '中𠀀尾']])
})

test('实时:不合法的前缀逐字节立即替换，未完成的合法前缀到终态才逐字节结算', async t => {
  const { append, listen, source } = fixture(t)
  const { subscribed, frames } = listen()
  await subscribed
  append(Buffer.from([0xe0, 0x80, 0xf4, 0x90, 0xed, 0xa0, 0xe4, 0xb8]))
  source.state(record)
  assert.deepEqual(frames.slice(1).map(f => f.text ?? f.kind), ['\ufffd'.repeat(6), 'state'])
  source.state({ ...record, state: 'exited' })
  assert.deepEqual(frames.slice(-2).map(f => f.text ?? f.kind), ['\ufffd\ufffd', 'state'])
  assert.deepEqual([frames.at(-2).startByte, frames.at(-2).endByte], [6, 8])
  const replay = listen()
  await replay.subscribed
  assert.equal(replay.frames[1].text, '\ufffd'.repeat(8))
})

test('实时:空洞前冲刷未完前缀，恢复后的孤立续字节不能与之拼接', async t => {
  const { append, listen, source } = fixture(t)
  const listener = listen()
  await listener.subscribed
  append(Buffer.from([0xe6]))
  assert.equal(listener.frames.length, 1)
  source.advance(record.runId, 4)
  source.recovery(record, { holeStartByte: 1, holeEndByte: 4, droppedBytesNow: 3 })
  append(Buffer.from([0xb1, 0x89]))
  assert.deepEqual(listener.frames.slice(1).map(f => [f.startByte ?? f.holeStartByte, f.endByte ?? f.holeEndByte, f.text ?? f.kind]), [
    [0, 1, '\ufffd'], [1, 4, 'state'], [4, 6, '\ufffd\ufffd'],
  ])
})

test('实时:换代丢弃旧前缀，迟到旧代不得覆盖新窗口，取消先结算新代尾字节', async t => {
  const { source, append } = fixture(t)
  const frames = []
  source.subscribe({ deliver: frame => frames.push(frame) })
  append(Buffer.from([0xe6]))
  source.clearPoint(record.runId, 2, '')
  source.output(record.runId, 2, { startByte: 0, endByte: 3, buffer: Buffer.from([0xb1, 0x89, 0xe4]) })
  source.output(record.runId, 1, { startByte: 1, endByte: 3, buffer: Buffer.from([0xb1, 0x89]) })
  source.end(record.runId, 2, 'cancelled')
  assert.deepEqual(frames.map(f => [f.runSeq, f.text ?? f.kind]), [[2, '\ufffd\ufffd'], [2, '\ufffd'], [2, 'end']])
  assert.equal(source.cursorOf(record.runId).runSeq(), 2)
})

test('状态与重放投影仅公开当前代就绪状态三字段', async t => {
  const { source } = fixture(t)
  const readiness = { kind: 'log', status: 'ready', runSeq: record.runSeq }
  const current = { ...record, readiness: { ...readiness, pattern: 'private', url: 'private' } }
  const sent = []
  source.subscribe({ deliver: frame => sent.push(frame) })
  source.state(current)
  source.recovery(current, { holeStartByte: 0, holeEndByte: 1, droppedBytesNow: 1 })
  for (const frame of [...sent, source.stateFrameForRun(record.runId, current)]) assert.deepEqual(frame.readiness, readiness)
  for (const row of [record, { ...current, runSeq: 2 }]) assert.equal('readiness' in source.stateFrameOf(record.runId, row), false)
})

for (const duringRead of [false, true]) {
  test(`重放:记录仍为旧代，${duringRead ? '读后' : '读前'}窗口已换代，不能继续投递`, async (t) => {
    const { source, append, listen, window } = fixture(t)
    append(Buffer.from('old'))
    const swap = () => {
      source.clearPoint(record.runId, 2, '')
      source.cursorOf(record.runId).push(0, Buffer.from('new'))
    }
    if (duringRead) {
      const slice = window.slice
      window.slice = (from, to) => {
        const bytes = slice(from, to)
        swap()
        return bytes
      }
    } else swap()
    const listener = listen()
    await listener.subscribed
    assert.ok(!listener.frames.some((frame) => frame.kind === 'output'))
  })
}
