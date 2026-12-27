import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { createProcessManager } from '../src/lib/process.mjs'
import { forwardOutput } from '../src/lib/process-output.mjs'
import { runPrepare } from '../src/lib/prepare.mjs'

const invocation = { kind: 'direct', argv: ['not-executed'], env: {} }
const chunks = Array.from({ length: 32 }, (_, i) => Buffer.alloc(16 * 1024, i))

for (const [name, waitForExit] of [
  ['取消等待', async () => false],
  ['无法观察', async () => { throw new Error('失联') }],
]) {
  test(`进程范围${name}不能凭外壳退出释放所有权`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'rd-range-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
    let signals = 0
    const manager = createProcessManager({
      spawnProcess: () => ({ done: Promise.resolve({ exitCode: 0 }), waitForExit, terminate() { signals++ } }),
    })
    await manager.start({ runId: 'a', logFile: join(dir, 'out.log'), invocation, targetType: 'local' })
    await setImmediate()
    const probe = await manager.probeExit('a', 0)
    await manager.stopAll()
    assert.equal(probe.state, 'unknown')
    assert.equal(signals, 1)
  })
}

test('单条管道出错仍等待在途写入和另一条管道排空，收尾后解绑', { timeout: 5_000 }, async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const gate = Promise.withResolvers()
  const received = []
  const output = forwardOutput({ stdout, stderr }, async (chunk, source) => {
    if (source === 'stdout') await gate.promise
    received.push(chunk.toString())
  })
  try {
    stdout.write('pending')
    stdout.emit('error', new Error('broken pipe'))
    stderr.end('tail')
    assert.equal(await Promise.race([output.done.then(() => 'done'), setImmediate('pending')]), 'pending')
    gate.resolve()
    await output.done
    assert.deepEqual(received, ['tail', 'pending'])
  } finally {
    gate.resolve()
    output.detach()
  }
  assert.equal(stdout.listenerCount('error'), 0)
  assert.equal(stderr.listenerCount('error'), 0)
})

test('准备外壳已退、后代未退时不推进下一步', async () => {
  const gate = Promise.withResolvers()
  let starts = 0
  const result = runPrepare({
    steps: [{ kind: 'script', command: 'a' }, { kind: 'script', command: 'b' }], makeInvocation: () => invocation,
    spawnProcess: () => {
      starts++
      return { done: Promise.resolve({ exitCode: 0 }), waitForExit: () => gate.promise }
    },
  })
  await delay(120)
  const pending = starts
  gate.resolve(true)
  assert.equal((await result).ok, true)
  assert.equal(starts, 2)
  assert.equal(pending, 1)
})

test('主命令的写盘阻塞时暂停读取，进程先退出也不丢尾', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-output-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const logFile = join(dir, 'main.log')
  const stdout = new PassThrough()
  const exited = Promise.withResolvers()
  const manager = createProcessManager({
    spawnProcess: () => ({ stdout, done: Promise.resolve({ exitCode: 0 }) }),
    onExit: exited.resolve,
  })
  const runId = 'main'
  await manager.start({ runId, logFile, invocation, targetType: 'local' })
  const writer = manager.writerOf(runId)
  const write = writer.write
  let pending = 0
  let peak = 0
  writer.write = async (bytes) => {
    peak = Math.max(peak, ++pending)
    try { return await write(bytes) } finally { pending -= 1 }
  }
  for (const chunk of chunks) stdout.write(chunk)
  stdout.end()
  await exited.promise
  assert.ok((await readFile(logFile)).equals(Buffer.concat(chunks)))
  assert.equal(peak, 1, '每条管道只交给写端一块')
})

test('准备命令写端阻塞时不读光管道，写完尾块才进入下一步', async () => {
  const stdout = new PassThrough()
  const gate = Promise.withResolvers()
  const received = []
  const run = runPrepare({
    steps: [{ kind: 'script', command: 'test' }], makeInvocation: () => invocation,
    spawnProcess: () => ({ stdout, done: Promise.resolve({ exitCode: 0 }) }),
    onOutput: async (chunk) => { received.push(chunk); await gate.promise },
  })
  for (const chunk of chunks) stdout.write(chunk)
  stdout.end()
  await setImmediate()
  const pending = received.length
  gate.resolve()
  assert.equal((await run).ok, true)
  assert.ok(Buffer.concat(received).equals(Buffer.concat(chunks)))
  assert.equal(pending, 1)
})

test('停止探测和卸载都等写盘完成，不能只凭命令退出丢掉暂停中的输出', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-stop-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const logFile = join(dir, 'output.log')
  const stdout = new PassThrough()
  const gate = Promise.withResolvers()
  const manager = createProcessManager({
    spawnProcess: () => ({ stdout, done: Promise.resolve({ exitCode: 0 }), waitForExit: async () => true, terminate() {} }),
  })
  const runId = 'slow'
  await manager.start({ runId, logFile, invocation, targetType: 'local' })
  const writer = manager.writerOf(runId)
  const write = writer.write
  writer.write = async bytes => { await gate.promise; return write(bytes) }
  for (const chunk of chunks) stdout.write(chunk)
  stdout.end()
  await setImmediate()
  const probe = await manager.probeExit(runId, 0)
  const stopped = manager.stopAll()
  await setImmediate()
  gate.resolve()
  await stopped
  assert.equal(probe.state, 'unknown')
  assert.ok((await readFile(logFile)).equals(Buffer.concat(chunks)))
})

test('准备超时终止命令后，在杀树剩余时间内继续接收已产生的输出', async () => {
  const stdout = new PassThrough()
  const exit = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const received = []
  const run = runPrepare({
    steps: [{ kind: 'build', command: 'test', timeoutMs: 10 }], compose: () => 'test', makeInvocation: () => invocation,
    spawnProcess: () => ({ stdout, done: exit.promise }),
    killTree: () => { exit.resolve({ exitCode: 1 }); void delay(150).then(gate.resolve) },
    onOutput: async chunk => { received.push(chunk); await gate.promise },
  })
  for (const chunk of chunks) stdout.write(chunk)
  stdout.end()
  assert.equal((await run).reason, 'timeout')
  assert.ok(Buffer.concat(received).equals(Buffer.concat(chunks)))
})
