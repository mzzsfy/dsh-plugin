import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../src/lib/service.mjs'
import { createActionTools } from '../src/tool.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

async function fixture(t, overrides = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-history-'))
  const dataDir = join(workspace, 'host')
  const config = { configId: 'demo', label: '演示', command: 'node', args: ['run.cjs'] }
  await writeFile(join(workspace, 'run.cjs'), `console.log(process.argv[2]); if (process.argv[3] === 'stay') setInterval(() => {}, 10000); else process.exitCode = Number(process.argv[3])`)
  let service, rejectQueued = false
  const states = []
  const reload = async () => {
    await service?.shutdown()
    service = createService({ dataDir, spawnProcess: fakeSpawnProcess, ...overrides, loadWorkspace: async () =>
      rejectQueued && service.store.byConfigId(config.configId, workspace)?.state === 'queued'
        ? { ok: false, reason: 'syntax-error' } : { ok: true, configs: [config] } })
    assert.ok((await service.init()).ok)
    service.frames.subscribe({ deliver(frame) { if (frame.kind === 'state') states.push(frame) } })
  }
  await reload()
  t.after(async () => { await service.shutdown(); await rm(workspace, { recursive: true, force: true, maxRetries: 5 }) })
  const [tool] = createActionTools({ call: (action, args, ctx) => service.runAction(action, args, { workspace, workspaceScoped: true, sessionId: 'test', ...ctx }) })
  const invoke = (action, id, query, ctx) => tool.execute({ action, ...(id && { id }), ...(query && { query }) }, ctx)
  const start = async (text, code = 0) => {
    config.args = ['run.cjs', text, String(code)]
    const started = await invoke('start', 'demo')
    assert.ok(started.ok, JSON.stringify(started))
    const waited = await invoke('wait', started.runId, code === 'stay' ? 'until=running' : 'until=exit')
    assert.ok(waited.matched, JSON.stringify(waited))
    return started.runId
  }
  return { start, config, reload, invoke, current: () => service.runsState().runs[0], workspace, states, dataDir,
    rejectCheck(value) { rejectQueued = value }, get queue() { return service.queue }, get service() { return service } }
}

async function holdCopy(t, source) {
  const handle = await open(source)
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const write = prototype.writeFile
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.mock.method(prototype, 'writeFile', async function (chunk, ...args) {
    if (Buffer.isBuffer(chunk) && chunk.toString().includes('first-only')) {
      entered.resolve()
      await release.promise
    }
    return write.call(this, chunk, ...args)
  })
  return { entered: entered.promise, resume: release.resolve }
}

for (const mode of ['取消请求', '通道撤销', '取消并卸载']) test(`普通启动在复制期间${mode}不受理也不启动新的进程`, { timeout: 10000 }, async t => {
  let available = true
  const spawnProcess = t.mock.fn(fakeSpawnProcess)
  const { start, service, current, workspace, reload, invoke, dataDir } = await fixture(t, { canSpawn: () => available, spawnProcess })
  await start('older')
  const first = await start('first-only')
  await service.store.drainPersist()
  const before = current()
  const disk = () => readFile(join(dataDir, 'runs.json'), 'utf8')
  const priorDisk = await disk()
  const gate = await holdCopy(t, current().logPath)
  const abort = new AbortController()
  const onAccepted = t.mock.fn()
  const pending = service.start({ configId: 'demo', workspace, signal: abort.signal, onAccepted })
  let closing
  try {
    await gate.entered
    if (mode === '通道撤销') available = false
    else abort.abort()
    if (mode === '取消并卸载') closing = service.shutdown()
  } finally { gate.resume() }
  await closing
  const response = await pending
  assert.equal(response.ok, false, JSON.stringify(response))
  assert.equal(onAccepted.mock.callCount(), 0)
  assert.equal(spawnProcess.mock.callCount(), 2)
  assert.deepEqual(current(), before)
  assert.equal(await disk(), priorDisk)
  available = true
  await reload()
  assert.deepEqual(current(), before)
  for (const [id, text] of [[first, 'first-only'], [before.previous.runId, 'older']]) {
    assert.deepEqual((await invoke('log', id)).lines, [text])
    assert.equal((await invoke('log.search', id, `q=${text}`)).totalMatches, 1)
  }
})

for (const stop of [true, false]) test(`重启复制中${stop ? '取消后立即再启' : '卸载'}，不能在复制完成前复用源日志`, { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const first = await f.start('first-only', 'stay')
  assert.ok((await f.invoke('wait', first, 'until=log&q=first-only')).matched)
  const gate = await holdCopy(t, f.current().logPath)
  let reloading
  try {
    const successor = await f.invoke('restart', first)
    await gate.entered
    if (stop) {
      assert.ok((await f.invoke('stop', successor.runId)).ok)
      const attempt = await f.invoke('start', 'demo')
      assert.equal(attempt.code, 'run/conflict')
    } else {
      reloading = f.reload()
      const outcome = await Promise.race([reloading.then(() => 'reloaded'), new Promise(resolve => setTimeout(() => resolve('copying'), 100))])
      assert.equal(outcome, 'copying')
    }
  } finally { gate.resume() }
  await (reloading ?? f.reload())
  await f.start('third-only')
  const prior = f.current().previous
  assert.equal(prior?.originalRunId, first)
  assert.deepEqual((await f.invoke('log', prior.runId)).lines, ['first-only'])
  assert.equal((await f.invoke('log.search', prior.runId, 'q=first-only')).totalMatches, 1)
})

test('出队复核失败仍可回看旧字节，冷开再运行只为失败轮保存摘要', async t => {
  const { start, current, rejectCheck, reload, invoke } = await fixture(t)
  await start('first-only')
  rejectCheck(true)
  const failed = await invoke('start', 'demo')
  assert.equal(current().state, 'failed-beforeRun')
  assert.deepEqual((await invoke('log', failed.runId)).lines, ['first-only'])
  rejectCheck(false)
  await reload()
  await start('third-only')
  const previous = current().previous
  assert.equal(previous.originalRunId, failed.runId)
  assert.equal(previous.cleared, false)
  assert.equal(previous.startedAt, null)
  assert.deepEqual(await invoke('log', previous.runId), { ok: false, code: 'log/unreadable', reason: 'file-missing' })
  assert.equal((await invoke('log.search', previous.runId, 'q=first-only')).reason, 'not-cleared')
})

for (const interrupt of [false, true]) test(`排队期间${interrupt ? '卸载' : '取消'}后再次启动，历史仍属于最近完成的实例`, async t => {
  const { start, current, queue, reload, invoke } = await fixture(t)
  await start('older')
  const first = await start('first-only')
  queue.enqueue('holder')
  queue.acquire()
  const second = await invoke('start', 'demo')
  assert.equal(current().state, 'queued')
  if (!interrupt) assert.equal((await invoke('stop', second.runId)).outcome, 'dequeued')
  await reload()
  assert.equal((await invoke('run.inspect', second.runId)).ok, false)
  assert.equal((await invoke('run.inspect', first)).ok, false)
  await start('third-only')
  const previous = current().previous
  assert.equal(previous?.originalRunId, first)
  assert.deepEqual((await invoke('log', previous.runId)).lines, ['first-only'])
  assert.equal((await invoke('log.search', previous.runId, 'q=first-only')).totalMatches, 1)
})

test('冷开归档目录暂不可读，清当前明确失败；恢复后清理不能复活旧档', async t => {
  const { start, current, dataDir, reload, invoke } = await fixture(t)
  await start('old')
  const id = await start('new')
  const prior = current().previous.runId
  const root = join(dataDir, 'previous-runs')
  await rename(root, `${root}.saved`)
  await writeFile(root, 'unavailable')
  await reload()
  assert.equal((await invoke('run.clear', id, 'confirm=true')).ok, false)
  assert.deepEqual((await invoke('log', id)).lines, ['new'])
  await unlink(root)
  await rename(`${root}.saved`, root)
  assert.ok((await invoke('run.clear', id, 'confirm=true')).ok)
  await reload()
  assert.equal((await invoke('log', prior)).ok, false)
  assert.equal(current(), undefined)
})

test('历史：冷开保留一轮退出信息与日志，支持检索，不允许跨区或控制，第三轮淘汰最早', { timeout: 30000 }, async t => {
  const { start, current, reload, invoke, workspace, states } = await fixture(t)
  const first = await start('one-x', 7)
  assert.equal(current().previous, undefined)
  const second = await start('two-x')
  assert.equal(current().runId, second)
  const prev = current().previous
  assert.ok(prev?.archived)
  assert.equal(states.some(frame => frame.runId === first && frame.archiveRunId), false)
  const published = states.find(frame => frame.runId === second && frame.archiveRunId === prev.runId)
  assert.ok(published, '归档完成后由状态帧给出只读编号')
  assert.equal(published.previous, undefined)
  assert.equal(prev.originalRunId, first)
  assert.notEqual(prev.runId, first)
  assert.ok(prev.startedAt)
  assert.deepEqual([prev.state, prev.exitCode], ['failed-exit', 7])
  assert.equal((await invoke('log', first)).code, 'run/not-found')
  await reload()
  assert.deepEqual(current().previous, prev)
  assert.equal((await invoke('list')).runs[0].previous.runId, prev.runId)
  assert.equal((await invoke('run.inspect', second)).previous.runId, prev.runId)
  assert.deepEqual((await invoke('log', prev.runId)).lines, ['one-x'])
  assert.equal((await invoke('log.search', prev.runId, 'q=one')).totalMatches, 1)
  for (const op of ['restart', 'stop', 'run.recover', 'wait']) assert.equal((await invoke(op, prev.runId)).ok, false, op)
  for (const [action, query] of [['run.inspect'], ['log'], ['log.search', 'q=one'], ['run.clear', 'confirm=true']]) {
    assert.equal((await invoke(action, prev.runId, query, { workspace: join(workspace, 'other') })).reason, 'workspace-mismatch')
  }
  await start('third')
  assert.equal((await invoke('log', prev.runId)).code, 'log/deleted')
  const previous = current().previous.runId
  assert.deepEqual((await invoke('log', previous)).lines, ['two-x'])
  assert.equal((await invoke('run.clear', previous)).ok, false)
  assert.ok((await invoke('run.clear', previous, 'confirm=true')).ok)
  assert.equal(current().previous, undefined)
  assert.deepEqual((await invoke('log', current().runId)).lines, ['third'])
})

test('重启：用新号等待本轮就绪，前置输出不命中，切换不继承旧就绪，清当前一并清历史', { timeout: 30000 }, async t => {
  const { start, current, invoke, config } = await fixture(t)
  config.hooks = [{ kind: 'script', command: 'echo preparation-only' }]
  config.readiness = { kind: 'log', text: 'first-ready' }
  const first = await start('first-ready', 'stay')
  assert.ok((await invoke('wait', first, 'until=ready')).matched)
  assert.equal((await invoke('wait', first, 'until=log&q=preparation-only&timeoutMs=100')).timedOut, true)
  config.args[1] = 'second-ready'
  const restart = await invoke('restart', first)
  assert.ok(restart.ok, JSON.stringify(restart))
  const id = restart.runId
  const log = await invoke('wait', id, 'until=log&q=second-ready')
  assert.ok(log.matched, JSON.stringify(log))
  assert.equal((await invoke('wait', id, 'until=ready&timeoutMs=100')).timedOut, true)
  assert.equal(current().readiness.status, 'waiting')
  assert.equal(current().previous.originalRunId, first)
  const historyId = current().previous.runId
  assert.deepEqual((await invoke('log', historyId)).lines, ['first-ready'])
  assert.equal((await invoke('stop', id)).ok, true)
  assert.equal((await invoke('run.clear', id, 'confirm=true')).ok, true)
  assert.equal((await invoke('log', historyId)).code, 'log/deleted')
})
