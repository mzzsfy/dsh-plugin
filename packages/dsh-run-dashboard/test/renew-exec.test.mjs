import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { createOnceTaskStore } from '../src/lib/agent-tasks.mjs'
import { createFrameSource } from '../src/lib/frames.mjs'
import { createOnceFiles } from '../src/lib/once-files.mjs'
import { createOnceRunner } from '../src/lib/once.mjs'
import { createService } from '../src/lib/service.mjs'

const COMMAND = { command: 'fixture', timeoutMs: 1000 }

async function fixture(t, overrides = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-renew-exec-'))
  const controller = new AbortController()
  const frames = createFrameSource({ records: () => tasks })
  const files = createOnceFiles({ dataDir: workspace })
  const tasks = createOnceTaskStore({ files, frames, onRemove: id => frames.forget(id) })
  const started = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const states = []
  frames.subscribe({ deliver(frame) {
    if (frame.kind !== 'state') return
    states.push(frame.state)
    if (frame.state === 'running') started.resolve(frame.runId)
    if (['stopped', 'failed-exit', 'exited'].includes(frame.state)) finished.resolve(frame)
  } })
  const exit = Promise.withResolvers()
  const range = Promise.withResolvers()
  const observing = Promise.withResolvers()
  const child = {
    stdout: new PassThrough(), stderr: new PassThrough(), done: exit.promise,
    waitForExit() { observing.resolve('waiting'); return range.promise },
    terminate: t.mock.fn(),
  }
  const spawn = t.mock.fn(() => child)
  const drop = t.mock.fn(async () => {})
  const runner = createOnceRunner({
    tasks, spawnProcess: spawn, stopConfirmMs: 50,
    materializeInvocation: async (_, invocation) => invocation,
    dropScriptFile: drop, ...overrides,
  })
  const run = (configuration = COMMAND) => runner.run({ workspace, configuration, signal: controller.signal })
  function release() {
    child.stdout.end()
    child.stderr.end()
    exit.resolve({ exitCode: 0 })
    range.resolve(true)
  }
  t.after(async () => {
    release()
    await tasks.close()
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
  })
  return { workspace, tasks, runner, controller, child, spawn, drop, run, release, exit, range, states, started: started.promise, observing: observing.promise, finished: finished.promise }
}

test('R-EXEC 已取消请求不创建日志、物化脚本或启动进程', async t => {
  const f = await fixture(t)
  f.controller.abort()
  f.release()
  const result = await f.run()
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.runId, undefined)
  assert.equal(f.spawn.mock.callCount(), 0)
  assert.equal(f.drop.mock.callCount(), 0)
  assert.deepEqual(await readdir(f.workspace), [])
})

test('R-EXEC 脚本物化中取消，在启动前回收临时日志和脚本', async t => {
  const f = await fixture(t, { async materializeInvocation(_, invocation) {
    f.controller.abort()
    return invocation
  } })
  f.release()
  const result = await f.run()
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.runId, undefined)
  assert.equal(f.spawn.mock.callCount(), 0)
  assert.equal(f.drop.mock.callCount(), 1)
  assert.deepEqual(f.tasks.overlay(f.workspace).configs, [])
  assert.deepEqual((await readdir(f.workspace, { recursive: true })).filter(name => name.endsWith('.log')), [])
})

test('R-EXEC 运行中取消只请求一次终止，排空两条管道后保留可清理的日志', async t => {
  const f = await fixture(t, { stopConfirmMs: 500 })
  const pending = f.run()
  const runId = await f.started
  f.controller.abort()
  f.child.stdout.write('before\n')
  f.exit.resolve({ exitCode: null, signal: 'SIGTERM' })
  f.range.resolve(true)
  f.child.stdout.end()
  await nextTurn()
  const observed = f.tasks.byRunId(runId).state
  f.child.stderr.end('after\n')
  const result = await pending
  assert.equal(observed, 'stopping')
  assert.equal(f.child.terminate.mock.callCount(), 1)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'internal')
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.runId, runId)
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.stderr, 'after\n')
  assert.deepEqual(f.states, ['running', 'stopping', 'stopped'])
  assert.equal(await readFile(f.tasks.byRunId(runId).logPath, 'utf8'), 'before\nafter\n')
  assert.equal((await f.tasks.clear(runId)).ok, true)
  assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
})

test('R-EXEC 命令和管道先结束仍等托管范围，正常退出或事后取消不发终止', async t => {
  const f = await fixture(t)
  const pending = f.run()
  const runId = await f.started
  f.child.stdout.end('ok')
  f.child.stderr.end()
  f.exit.resolve({ exitCode: 0 })
  const first = await Promise.race([pending.then(() => 'returned'), f.observing])
  f.range.resolve(true)
  const result = await pending
  f.controller.abort()
  f.runner.interruptAll()
  assert.equal(first, 'waiting')
  assert.equal(result.ok, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.stdout, 'ok')
  assert.equal(f.drop.mock.callCount(), 1)
  assert.equal(f.child.terminate.mock.callCount(), 0)
  assert.equal(f.tasks.byRunId(runId).state, 'exited')
  assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
})

test('R-EXEC 超时未确认保留临时行与日志，迟到的输出和范围证据到齐后才释放', { timeout: 5_000 }, async t => {
  const f = await fixture(t)
  const pending = f.run({ ...COMMAND, timeoutMs: 20 })
  const runId = await f.started
  const { logPath } = f.tasks.byRunId(runId)
  f.child.stdout.write('first\n')
  const result = await pending
  assert.equal(result.runId, runId)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(result.timedOut, true)
  assert.equal(result.stdout, 'first\n')
  assert.equal(f.child.terminate.mock.callCount(), 1)
  assert.equal(f.drop.mock.callCount(), 0)
  assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
  assert.equal(f.tasks.overlay(f.workspace).configs[0].onceRun.state, 'stop-unconfirmed-live')
  assert.equal((await f.tasks.clear(runId)).reason, 'not-clearable')
  f.child.stdout.end('last\n')
  f.child.stderr.end()
  f.exit.resolve({ exitCode: 7 })
  await nextTurn()
  assert.equal(f.tasks.byRunId(runId).state, 'stop-unconfirmed-live')
  f.range.resolve(true)
  const terminal = await f.finished
  assert.equal(terminal.state, 'failed-exit')
  assert.equal(terminal.exitCode, 7)
  assert.equal(f.drop.mock.callCount(), 1)
  assert.equal(await readFile(logPath, 'utf8'), 'first\nlast\n')
  f.runner.interruptAll()
  assert.equal(f.child.terminate.mock.callCount(), 1)
  assert.equal((await f.tasks.clear(runId)).ok, true)
  await assert.rejects(access(logPath), { code: 'ENOENT' })
})

test('R-EXEC 取消确认预算短于命令时钟步长时，回执仍保有运行编号，迟到命令退出后释放', { timeout: 5_000 }, async t => {
  const f = await fixture(t, { stopConfirmMs: 10 })
  const pending = f.run()
  const runId = await f.started
  f.controller.abort()
  f.child.stdout.end('cancelled')
  f.child.stderr.end()
  f.range.resolve(true)
  const result = await pending
  assert.equal(result?.runId, runId)
  assert.equal(result.reason, 'exit-unconfirmed')
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  assert.equal((await f.tasks.clear(runId)).reason, 'not-clearable')
  f.exit.resolve({ exitCode: 0 })
  assert.equal((await f.finished).state, 'stopped')
  assert.equal(f.drop.mock.callCount(), 1)
})

test('R-EXEC 失联和终止失败后，显式重试重新观察原范围；并发请求共享同一次终止', { timeout: 5_000 }, async t => {
  const f = await fixture(t, { stopConfirmMs: 150 })
  let connected = false
  f.child.waitForExit = async () => {
    if (!connected) throw new Error('disconnected')
    return f.range.promise
  }
  const signals = []
  f.child.terminate = () => {
    signals.push(connected)
    if (!connected) throw new Error('disconnected')
  }
  const pending = f.run({ ...COMMAND, timeoutMs: 20 })
  const runId = await f.started
  f.exit.resolve({ exitCode: null, signal: 'SIGTERM' })
  f.child.stdout.end()
  f.child.stderr.end()
  assert.equal((await pending).reason, 'stop-unconfirmed')
  connected = true
  const retry = () => f.runner.stop({ runId, force: true })
  const stops = [retry(), retry()]
  assert.equal(f.tasks.byRunId(runId).state, 'stopping')
  f.range.resolve(true)
  for (const reply of await Promise.all(stops)) {
    assert.deepEqual(reply, { ok: true, outcome: 'stopped', reason: null, state: 'failed-exit' })
  }
  assert.equal((await retry()).outcome, 'alreadyStopped')
  assert.deepEqual(signals, [false, true])
  assert.deepEqual(f.states, ['running', 'stopping', 'stop-unconfirmed-live', 'stopping', 'failed-exit'])
  assert.equal(f.drop.mock.callCount(), 1)
  assert.equal((await f.tasks.clear(runId)).ok, true)
  assert.equal((await retry()).code, 'run/not-found')
})

test('R-EXEC 主动停止未确认不冒充停止，命令和范围先退出仍保留暂停中的管道', { timeout: 5_000 }, async t => {
  const f = await fixture(t)
  const pending = f.run()
  const runId = await f.started
  const stopping = f.runner.stop({ runId })
  f.exit.resolve({ exitCode: 0 })
  f.range.resolve(true)
  f.child.stderr.end()
  assert.deepEqual(await stopping, { ok: true, outcome: 'stopUnconfirmedLive', reason: null, state: 'stop-unconfirmed-live' })
  const result = await pending
  assert.equal(result.reason, 'exit-unconfirmed')
  assert.equal(result.cancelled, true)
  assert.equal((await f.tasks.clear(runId)).reason, 'not-clearable')
  f.child.stdout.end('late')
  assert.equal((await f.finished).state, 'stopped')
  assert.equal(await readFile(f.tasks.byRunId(runId).logPath, 'utf8'), 'late')
})

test('R-EXEC 服务取消后可读日志，同一工作区可重试停止再清理，无持久任务和旧配置字段', { timeout: 5_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-exec-service-'))
  const controller = new AbortController()
  const exit = Promise.withResolvers()
  const range = Promise.withResolvers()
  const started = Promise.withResolvers()
  const stdout = new PassThrough()
  let signals = 0
  const child = {
    stdout, done: exit.promise, waitForExit: () => range.promise,
    terminate() {
      signals++
      if (signals === 1) return
      stdout.end('after\n')
      exit.resolve({ exitCode: null, signal: 'SIGTERM' })
      range.resolve(true)
    },
  }
  const service = createService({ dataDir: workspace, spawnProcess: () => child, timings: { onceStopConfirmMs: 100 } })
  t.after(async () => {
    stdout.end()
    exit.resolve({ exitCode: 0 })
    range.resolve(true)
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
  })
  await service.init()
  service.frames.subscribe({ deliver(frame) { if (frame.state === 'running') started.resolve(frame.runId) } })
  const invoke = (action, args, ws = workspace) => service.runAction(action, args, { workspace: ws, workspaceScoped: true })
  const pending = service.runAction('exec', { configuration: COMMAND }, { workspace, signal: controller.signal })
  const runId = await started.promise
  stdout.write('before\n')
  controller.abort()
  const result = await pending
  assert.equal(result.runId, runId)
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(result.cancelled, true)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  const listed = await invoke('list', {state:'stop-unconfirmed-live'})
  assert.deepEqual(listed.runs.map(row => row.runId), [runId])
  assert.equal((await invoke('run.inspect', { runId })).nextAction, 'run.recover')
  assert.deepEqual((await invoke('list', {}, join(workspace, 'other'))).runs, [])
  assert.equal((await invoke('log', { runId })).lines[0].text, 'before')
  assert.equal((await invoke('run.clear', { runId, confirm: true })).reason, 'not-clearable')
  assert.equal((await invoke('stop', { runId }, join(workspace, 'other'))).reason, 'workspace-mismatch')
  assert.equal(signals, 1)
  assert.equal((await invoke('stop', { runId })).outcome, 'stopped')
  assert.equal(signals, 2)
  const [task] = service.withAgentTasks(workspace, [], []).configs
  assert.equal(task.onceRun.state, 'stopped')
  assert.equal((await invoke('run.inspect', { runId })).nextAction, 'log')
  assert.deepEqual((await invoke('list', {})).runs, [], '已结束的短命令只保留在临时分组')
  assert.equal(await readFile(task.onceRun.logPath, 'utf8'), 'before\nafter\n')
  assert.deepEqual(service.store.all(), [])
  assert.equal((await invoke('run.clear', { runId, confirm: true })).ok, true)
  assert.equal(service.recordOf(runId), null)
  assert.deepEqual(task.hooks, [])
  assert.equal('build' in task || 'beforeRun' in task, false)
})
