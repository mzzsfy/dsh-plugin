import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, open, readFile, rm, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogWriter, reasonOfError } from '../src/lib/log-writer.mjs'
import { createOnceTaskStore } from '../src/lib/agent-tasks.mjs'
import { createFrameSource } from '../src/lib/frames.mjs'
import { createService } from '../src/lib/service.mjs'
import { createRecord, recordFromDisk, recordToDisk } from '../src/lib/record.mjs'
import { readRuns } from '../src/lib/runs-store.mjs'

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-log-write-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

const full = () => { throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' }) }

test('14 连续短写会补齐剩余字节，下一块接在完整内容后面', async t => {
  const file = join(await directory(t), 'out.log')
  const writer = createLogWriter({ file, writeImpl: (handle, data, position) =>
    handle.write(data, 0, Math.min(2, data.length), position) })
  try {
    await Promise.all([writer.write('ABCDEF'), writer.write('GH')])
    assert.equal(await readFile(file, 'utf8'), 'ABCDEFGH')
    assert.equal(writer.writtenPosition(), 8)
    assert.equal(writer.state().droppedBytes, 0)
  } finally { await writer.close() }
})

test('14 零进展按写失败结算，不空转、不虚增写入位置', async t => {
  const file = join(await directory(t), 'out.log')
  let calls = 0
  const writer = createLogWriter({ file, writeImpl() {
    if (++calls > 1) throw Error('不应重试')
    return { bytesWritten: 0 }
  } })
  try {
    const result = await writer.write('data')
    assert.equal(result.ok, false)
    assert.equal(calls, 1)
    assert.equal(result.dropped, 4)
    assert.equal(writer.writtenPosition(), 0)
    assert.equal(writer.state().logWriteFailedReason, 'write-error')
    assert.equal((await readFile(file)).length, 0)
  } finally { await writer.close() }
})

test('14 临时任务部分写入后失败只广播前缀，恢复帧在下一块之前', async t => {
  const file = join(await directory(t), 'out.log')
  const writer = createLogWriter({ file, writeImpl(handle, data, position) {
    if (position === 2) full()
    return handle.write(data, 0, Math.min(2, data.length), position)
  } })
  await writer.openAtEnd()
  const frames = createFrameSource({ records: () => tasks })
  const seen = []
  frames.subscribe({ deliver: frame => seen.push(frame) })
  const tasks = createOnceTaskStore({ frames, files: { open: () => ({ file, writer, identity: writer.identity() }) } })
  const task = await tasks.prepare('w', { command: 'test', options: {} })
  try {
    task.start()
    await task.write(Buffer.from('ABCDEF'))
    assert.equal(tasks.byRunId(task.runId).droppedBytes, 4)
    assert.equal(frames.cursorOf(task.runId).writtenPosition(), 2)
    assert.equal(await readFile(file, 'utf8'), 'AB')
    await task.write(Buffer.from('GH'))
    assert.equal(await readFile(file, 'utf8'), 'AB\0\0\0\0GH')
    assert.deepEqual(seen.filter(f => f.kind === 'output' || f.holeStartByte != null).map(f =>
      [f.text ?? '恢复', f.startByte ?? f.holeStartByte, f.endByte ?? f.holeEndByte]), [['AB', 0, 2], ['恢复', 2, 6], ['GH', 6, 8]])
  } finally { await task.finish({ ok: true, exitCode: 0 }) }
})

async function running(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-log-write-'))
  const exit = Promise.withResolvers()
  const service = createService({ dataDir,
    loadWorkspace: async () => ({ ok: true, configs: [{ configId: 'c', label: '日志', command: 'fixture' }] }),
    spawnProcess: () => ({ done: exit.promise, terminate() { exit.resolve({ exitCode: 0 }) }, waitForExit: async () => true }),
  })
  const seen = []
  t.after(async () => {
    exit.resolve({ exitCode: 0 })
    try { await service.shutdown() } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await service.init()
  const { runId } = await service.start({ workspace: dataDir, configId: 'c' })
  const file = service.logPathOf(service.recordOf(runId))
  const fd = await open(file)
  const proto = Object.getPrototypeOf(fd)
  await fd.close()
  const write = proto.write
  // 只注入此测试的指定输出；记录库仍正常写盘。
  t.mock.method(proto, 'write', function (data, offset, length, position) {
    if (Buffer.isBuffer(data) && data.toString() === 'ABCDEF') return write.call(this, data, offset, 2, position)
    if (Buffer.isBuffer(data) && ['CDEF', 'abc', '1234567'].includes(data.toString())) full()
    return write.apply(this, arguments)
  })
  service.frames.subscribe({ deliver: frame => seen.push(frame) })
  return { dataDir, file, seen, runId, service, append: data => service.processes.appendOutput(runId, data) }
}

test('14 常驻任务短写后失败只发成功前缀，读回不多报字节', async t => {
  const { append, file, seen, runId, service } = await running(t)
  await append('ABCDEF')
  assert.equal(await readFile(file, 'utf8'), 'AB')
  assert.equal((await service.readLog({ runId })).totalBytes, 2)
  assert.equal(service.recordOf(runId).droppedBytes, 4)
  await append('GH')
  assert.deepEqual(seen.filter(f => f.kind === 'output').map(f => [f.text, f.startByte, f.endByte]), [['AB', 0, 2], ['GH', 6, 8]])
  assert.equal(await readFile(file, 'utf8'), 'AB\0\0\0\0GH')
})

test('15 原位截短后，读端和写端按相同末尾续写，未先读取也不留洞', async t => {
  const { append, file, runId, service } = await running(t)
  await append('start')
  await truncate(file, 1)
  assert.equal((await service.readLog({ runId })).totalBytes, 1)
  await append('ome')
  assert.equal(await readFile(file, 'utf8'), 'some')
  await truncate(file, 2)
  await append('!')
  assert.equal(await readFile(file, 'utf8'), 'so!')
  assert.equal((await service.readLog({ runId })).totalBytes, 3)
})

test('15 失败期截短撤销旧空洞，从新文件尾起只计新洞，整轮丢弃量不变', async t => {
  const { append, file, seen, runId, service } = await running(t)
  await append('start')
  await append('abc')
  await truncate(file, 1)
  assert.equal((await service.readLog({ runId })).totalBytes, 1)
  await appendFile(file, 'YYYY')
  await append('1234567')
  await append('!')
  assert.equal(await readFile(file, 'utf8'), 's' + '\0'.repeat(7) + '!')
  const recovery = seen.find(f => f.holeStartByte != null)
  assert.deepEqual([recovery.holeStartByte, recovery.holeEndByte, recovery.droppedBytesNow], [1, 8, 7])
  assert.equal(service.recordOf(runId).droppedBytes, 10)
})

test('27 连续同因写失败，恢复前清单和磁盘都同步累计，只发一次失败状态帧', async t => {
  const { append, dataDir, runId, seen, service } = await running(t)
  await append('abc')
  await service.store.drainPersist()
  await append('1234567')
  await service.store.drainPersist()
  assert.equal((await service.listReport()).find(row => row.runId === runId).droppedBytes, 10)
  assert.equal((await readRuns(dataDir)).records.find(row => row.runId === runId).droppedBytes, 10)
  assert.equal(seen.filter(f => f.logWriteFailed).length, 1)
})

test('28 写入器的每一种失败原因都能经过运行记录磁盘格式无损往返', () => {
  for (const code of ['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EIO']) {
    const reason = reasonOfError({ code })
    const row = { ...createRecord({ runId: 'r', configId: 'c', workspace: 'w' }), logWriteFailed: true, logWriteFailedReason: reason }
    assert.equal(recordFromDisk(recordToDisk(row)).record.logWriteFailedReason, reason, code)
  }
})
