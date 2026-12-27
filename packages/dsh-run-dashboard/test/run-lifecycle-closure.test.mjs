import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'

import { createProcessManager } from '../src/lib/process.mjs'
import { SLEEP_GAP_MS } from '../src/lib/clock.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createActionTools } from '../src/tool.mjs'

function controlledChild() {
  const exit = Promise.withResolvers()
  const stdout = new PassThrough()
  return {
    stdout, done: exit.promise, waitForExit: () => exit.promise.then(() => true),
    signals: 0,
    terminate() { this.signals++; this.onSignal?.() },
    exit: exitCode => exit.resolve({ exitCode }),
    finish(exitCode = 0) { if (!stdout.writableEnded) stdout.end(); exit.resolve({ exitCode }) },
  }
}

async function waitState(service, runId, state) {
  const deadline = Date.now() + 2_000
  while (service.recordOf(runId)?.state !== state && Date.now() < deadline) await delay(5)
  assert.equal(service.recordOf(runId)?.state, state)
}

async function fixture(t, { timing = { gracefulMs: 2_000, forceMs: 2_000 }, canSpawn, makeChild = controlledChild } = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-run-closure-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await fs.mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const children = []
  const service = createService({
    dataDir, settingsStore, workspaceStore, canSpawn,
    loadWorkspace: ws => workspaceStore.read(ws),
    spawnProcess() {
      const child = makeChild()
      children.push(child)
      return child
    },
    timings: () => timing,
  })
  t.after(async () => {
    for (const child of children) child.finish()
    await service.shutdown()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal((await service.init()).ok, true)
  async function start(configId) {
    const started = await service.start({ workspace, configId })
    assert.equal(started.ok, true, JSON.stringify(started))
    await waitState(service, started.runId, 'running')
    return { runId: started.runId, child: children.at(-1) }
  }
  async function create(configId) {
    const saved = await service.saveConfig({ workspace, configuration: { configId, label: configId, command: 'fixture' } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    return start(configId)
  }
  const { runId, child } = await create('main')
  const diskRuns = async () => JSON.parse(await fs.readFile(join(dataDir, 'runs.json'), 'utf8')).runs
  return { service, workspaceStore, workspace, diskRuns, children, runId, child, create, start, log: service.logPathOf(service.recordOf(runId)) }
}

for (const [force, code] of [[false, 143], [true, null]]) {
  test(`RUN-01 ${force ? '强停' : '优雅停止'}后保留退出码且下一轮崩溃仍标失败`, async t => {
    const { service, runId, child, diskRuns, start } = await fixture(t)
    const frames = []
    t.after(service.frames.subscribe({ deliver: frame => frames.push(frame) }))
    child.onSignal = () => child.finish(code)
    const result = await service.stop({ runId, force })
    await service.store.drainPersist()
    assert.deepEqual([result.outcome, result.state], ['stopped', 'stopped'])
    for (const row of [service.recordOf(runId), (await diskRuns())[0], frames.at(-1)]) {
      assert.deepEqual([row.state, row.exitCode, row.failureMark, row.failureStage, row.failureDetail], ['stopped', code ?? -1, null, null, null])
    }
    const next = await start('main')
    assert.notEqual(next.runId, runId)
    next.child.finish(7)
    await waitState(service, next.runId, 'failed-exit')
    const record = service.recordOf(next.runId)
    assert.deepEqual([record.runSeq, record.exitCode, record.failureMark], [2, 7, 'failed-exit'])
  })
}

for (const force of [false, true]) {
  test(`RUN-02 ${force ? '强停' : '优雅停止'}之前命令已退出但管道未干，不把崩溃认作停止`, async t => {
    const { service, child, runId } = await fixture(t)
    child.exit(23)
    await child.done
    const stopping = service.stop({ runId, force })
    child.stdout.end('tail')
    await stopping
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode, row.failureMark], ['failed-exit', 23, 'failed-exit'])
  })

  test(`RUN-02 ${force ? '强停' : '优雅停止'}抛错后自然退出，复探不追认停止`, async t => {
    const { service, child, runId } = await fixture(t)
    child.onSignal = () => { throw new Error('发送失败') }
    assert.equal((await service.stop({ runId, force })).outcome, 'stopUnconfirmedLive')
    child.finish(force ? 9 : 0)
    await service.listReport()
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode], force ? ['failed-exit', 9] : ['exited', 0])
  })
}

for (const accepted of [true, false]) {
  test(`RUN-02 terminate 同步触发退出且返回 ${accepted}，以本次发信结果归属`, async t => {
    const makeChild = () => Object.assign(controlledChild(), {
      terminate() { this.finish(19); return accepted },
    })
    const { service, runId } = await fixture(t, { makeChild })
    await service.stop({ runId, force: true })
    await service.listReport()
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode], [accepted ? 'stopped' : 'failed-exit', 19])
  })
}

test('RUN-02 terminate 被拒立即落未确认，重试成功时才认用户停止', async t => {
  const { service, child, runId } = await fixture(t)
  child.terminate = () => false
  const first = await service.stop({ runId })
  assert.equal(first.outcome, 'stopUnconfirmedLive')
  assert.match(service.recordOf(runId).history, /信号发送失败/)
  child.terminate = () => { child.finish(9); return true }
  await service.stop({ runId })
  await waitState(service, runId, 'stopped')
  assert.equal(service.recordOf(runId).exitCode, 9)
})

test('RUN-02 非用户发起的内部回收即使终止成功也不认用户停止', async t => {
  const { service, child, runId } = await fixture(t)
  child.onSignal = () => child.finish(8)
  await service.processes.forceStop(runId)
  assert.equal(service.recordOf(runId).state, 'failed-exit')
})

test('RUN-02 唤醒先于强停日志关闭也要认本轮回执，不写宿主中断来源', async t => {
  const { service, child, runId } = await fixture(t)
  const closing = Promise.withResolvers()
  const release = Promise.withResolvers()
  const writer = service.processes.writerOf(runId)
  const close = writer.close.bind(writer)
  t.mock.method(writer, 'close', async () => { closing.resolve(); await release.promise; await close() })
  child.onSignal = () => child.finish(15)
  const stopping = service.stop({ runId, force: true })
  try {
    await closing.promise
    const now = Date.now()
    t.mock.method(Date, 'now', () => now + SLEEP_GAP_MS * 2, { times: 1 })
    service.sleepDetector.tick()
    service.sleepDetector.resync()
    await t.waitFor(() => assert.notEqual(service.recordOf(runId).state, 'running'))
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode, row.interruptedFrom], ['stopped', 15, null])
  } finally {
    release.resolve()
    await stopping
  }
})

async function interceptLogRemoval(t, log, intercept, run) {
  const original = fs.rm
  const patched = t.mock.method(fs, 'rm', (file, options) => file === log
    ? intercept(() => original(file, options))
    : original(file, options))
  syncBuiltinESMExports()
  try { return await run() } finally {
    patched.mock.restore()
    syncBuiltinESMExports()
  }
}

test('P1-01 清理回执未到时只拒绝同一配置；清理后新进程可写日志、可停止', async t => {
  const { service, workspace, runId, child, log, create, start } = await fixture(t)
  child.finish()
  await waitState(service, runId, 'exited')
  const removed = Promise.withResolvers()
  const release = Promise.withResolvers()
  await interceptLogRemoval(t, log, async remove => {
    await remove()
    removed.resolve()
    await release.promise
  }, async () => {
    const clearing = service.clear(runId)
    try {
      await removed.promise
      const result = await service.start({ workspace, configId: 'main' })
      assert.deepEqual([result.ok, result.code, result.reason], [false, 'run/conflict', 'active-run'])
      await create('other')
    } finally {
      release.resolve()
      assert.equal((await clearing).ok, true)
    }
  })
  assert.equal(service.recordOf(runId), null)
  const next = await start('main')
  next.child.stdout.write('new-round\n')
  next.child.onSignal = () => next.child.finish()
  assert.equal((await service.stop({ runId: next.runId })).outcome, 'stopped')
  assert.equal(service.recordOf(next.runId).state, 'stopped')
  assert.match(await fs.readFile(log, 'utf8'), /new-round/)
})

test('P1-01 日志已删但记录落盘失败时仍可重试，只在清理成功后发布移除', async t => {
  const { service, workspace, diskRuns, runId, child, log } = await fixture(t)
  child.finish()
  await waitState(service, runId, 'exited')
  await service.store.drainPersist()
  const removed = t.mock.fn()
  service.events.on('record-removed', removed)
  const gate = pauseFirstPersist(t, service, false)
  const clear = () => service.runAction('run.clear', { runId, confirm: true }, { workspace })
  const clearing = clear()
  try {
    await gate.entered
    await assert.rejects(fs.stat(log), { code: 'ENOENT' })
    const start = await service.start({ workspace, configId: 'main' })
    assert.deepEqual([start.ok, start.code, start.reason], [false, 'run/conflict', 'active-run'])
  } finally {
    gate.resume()
  }
  const failed = await clearing
  assert.deepEqual([failed.ok, failed.code, failed.reason], [false, 'internal', 'write-failed'])
  assert.equal(removed.mock.callCount(), 0)
  assert.equal(service.recordOf(runId)?.state, 'exited')
  assert.deepEqual((await diskRuns()).map(row => row.runId), [runId])
  assert.equal((await clear()).ok, true)
  assert.equal(removed.mock.callCount(), 1)
  assert.equal(service.recordOf(runId), null)
  assert.deepEqual(await diskRuns(), [])
})

for (const failure of ['force-timeout', 'signal-failed']) {
  test(`P1-02a 重启自动强停 ${failure} 后取消意图并允许再次停止`, async t => {
    const { service, runId, child, children } = await fixture(t, { timing: { gracefulMs: 20, forceMs: 40 } })
    child.onSignal = () => {
      if (child.signals === 2 && failure === 'signal-failed') throw new Error('拒绝终止')
    }
    assert.equal((await service.restart(runId)).ok, true)
    await waitState(service, runId, 'stop-unconfirmed-live')
    assert.equal(service.recordOf(runId).restartTransaction, null)
    assert.equal(child.signals, 2)
    assert.equal(service.processes.isStoppingByForce(runId), false)
    child.onSignal = () => child.finish()
    assert.equal((await service.stop({ runId })).outcome, 'stopUnconfirmedLive')
    await waitState(service, runId, 'stopped')
    assert.equal(child.signals, 3)
    assert.equal(children.length, 1)
  })
}

test('P1-02a 第一代普通停止迟到回执不能取消第二代已受理的重启', async t => {
  const { service, runId, child, start, children } = await fixture(t)
  const sent = Promise.withResolvers()
  const release = Promise.withResolvers()
  service.processes.handleOf(runId).stopCarrier = async () => {
    sent.resolve()
    await release.promise
  }
  const stopping = service.stop({ runId })
  await sent.promise
  let second
  let restart
  try {
    child.finish()
    await waitState(service, runId, 'exited')
    second = await start('main')
    assert.notEqual(second.runId, runId)
    restart = await service.restart(second.runId)
    assert.equal(restart.ok, true)
    assert.equal(service.recordOf(second.runId).restartTransaction, 'stopping')
  } finally {
    release.resolve()
  }
  const old = await stopping
  const current = service.recordOf(second.runId)
  assert.deepEqual([current.runSeq, current.state, current.restartTransaction], [2, 'stopping', 'stopping'])
  assert.notEqual(old.reason, 'restart-cancelled')
  assert.equal(second.child.signals, 1)
  second.child.finish()
  await waitState(service, restart.runId, 'running')
  assert.equal(service.recordOf(restart.runId).runSeq, 3)
  assert.equal(children.length, 3)
})

test('P1-02a 重启强停超时后进程才正常退出，列表补探测保留零退出码', async t => {
  const { service, runId, child, children, diskRuns } = await fixture(t, { timing: { gracefulMs: 20, forceMs: 40 } })
  assert.equal((await service.restart(runId)).ok, true)
  await waitState(service, runId, 'stop-unconfirmed-live')
  assert.equal(child.signals, 2)
  // 托管范围已清空，但日志关闭尚未完成；此时列表同样不能丢掉已收到的退出码。
  const writer = service.processes.writerOf(runId)
  const close = writer.close.bind(writer)
  const closing = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.mock.method(writer, 'close', async () => {
    closing.resolve()
    await release.promise
    return close()
  }, { times: 1 })
  child.finish()
  await closing.promise
  let report
  try {
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
    report = service.listReport()
    await nextTurn()
  } finally {
    release.resolve()
  }
  const [listed] = await report
  for (const row of [service.recordOf(runId), (await diskRuns())[0]]) {
    assert.deepEqual([row.runId, row.state, row.exitCode, row.failureMark], [runId, 'stopped', 0, null])
  }
  assert.equal(listed.state, 'stopped')
  assert.equal(children.length, 1)
})

test('P1-02a 显式强停在发信号期间同步重入，仍只向同一进程发一次信号', async t => {
  const { service, runId, child } = await fixture(t)
  let nested
  child.onSignal = () => {
    if (child.signals === 1) nested = service.stop({ runId, force: true })
    child.finish(137)
  }
  const first = service.stop({ runId, force: true })
  const results = await Promise.all([first, nested])
  assert.equal(child.signals, 1)
  assert.deepEqual(results.map(result => result.outcome), ['stopped', 'stopped'])
  assert.deepEqual(results.map(result => result.state), ['stopped', 'stopped'])
  assert.equal(service.recordOf(runId).exitCode, 137)
  assert.equal(service.processes.isStoppingByForce(runId), false)
})

test('P1-02a 显式强停已执行，迟到的优雅停止回执不再补发信号或重开升级计时', async t => {
  const { service, runId, child } = await fixture(t)
  const sent = Promise.withResolvers()
  const release = Promise.withResolvers()
  service.processes.handleOf(runId).stopCarrier = async forced => {
    if (forced) return
    sent.resolve()
    await release.promise
  }
  const restarting = service.restart(runId)
  await sent.promise
  child.onSignal = () => { if (child.signals === 1) throw new Error('强停发信失败') }
  const cancelled = await service.stop({ runId, force: true })
  release.resolve()
  await restarting
  assert.equal(cancelled.outcome, 'stopUnconfirmedLive')
  assert.equal(child.signals, 1)
  assert.equal(service.processes.stopDeadlineOf(runId), null)
})

test('P1-02a 旧实例退出并复用运行标识后，迟到的自动强停失败不通知新实例', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-force-late-'))
  const failed = t.mock.fn()
  const exited = Promise.withResolvers()
  const force = Promise.withResolvers()
  const release = Promise.withResolvers()
  const child = controlledChild()
  const next = controlledChild()
  const children = [child, next]
  const manager = createProcessManager({
    spawnProcess: () => children.shift(),
    timings: () => ({ gracefulMs: 10, forceMs: 40 }),
    onAutoForceFailed: failed,
    onExit: () => exited.resolve(),
  })
  t.after(async () => {
    release.resolve()
    child.finish()
    next.finish()
    await manager.stopAll()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const spec = { runId: 'reused', logFile: join(dir, 'out.log'), invocation: { kind: 'direct', argv: ['fixture'] }, targetType: 'local' }
  assert.equal((await manager.start({ ...spec, stopCarrier: async forced => {
    if (!forced) return
    force.resolve()
    await release.promise
    throw new Error('迟到的失败')
  } })).ok, true)
  await manager.stopGracefully(spec.runId)
  const timeout = setTimeout(() => force.reject(new Error('自动强停未触发')), 2_000)
  try { await force.promise } finally { clearTimeout(timeout) }
  child.finish()
  await exited.promise
  assert.equal((await manager.start(spec)).ok, true)
  release.resolve()
  await nextTurn()
  assert.equal(failed.mock.callCount(), 0)
  assert.equal(next.signals, 0)
  assert.equal(manager.isRunning(spec.runId), true)
})

for (const reuse of [false, true]) {
  test(`P1-02b 等待配置期间已${reuse ? '换代' : '停止'}，迟到重启不得受理、发信号或改状态`, async t => {
    const { service, workspaceStore, runId, child, start } = await fixture(t)
    const reading = Promise.withResolvers()
    const release = Promise.withResolvers()
    const read = workspaceStore.read
    t.mock.method(workspaceStore, 'read', async ws => {
      const config = await read(ws)
      reading.resolve()
      await release.promise
      return config
    }, { times: 1 })
    const accepted = t.mock.fn()
    const restarting = service.restart(runId, { onAccepted: accepted })
    await reading.promise
    child.onSignal = () => child.finish()
    assert.equal((await service.stop({ runId })).outcome, 'stopped')
    const next = reuse ? await start('main') : null
    const changed = t.mock.fn()
    service.events.on('record-changed', changed)
    release.resolve()
    const result = await restarting
    assert.deepEqual([result.ok, result.code, result.reason], [false, 'run/not-restartable', 'run-changed'])
    assert.equal(accepted.mock.callCount(), 0)
    assert.equal(changed.mock.callCount(), 0)
    assert.equal(child.signals, 1)
    assert.equal(service.recordOf(next?.runId ?? runId).state, reuse ? 'running' : 'stopped')
    if (reuse) {
      assert.notEqual(next.runId, runId)
      assert.equal(next.child.signals, 0)
    }
  })
}

for (const entry of ['deleteConfig', 'deleteConfigEditor', 'runner_config']) {
  test(`P2-04 ${entry} 报告已删配置及日志清理失败，保留记录供重试`, async t => {
    const { service, workspace, workspaceStore, runId, child, log } = await fixture(t)
    child.stdout.write('retained\n')
    child.finish()
    await waitState(service, runId, 'exited')
    const result = await interceptLogRemoval(t, log, async () => { throw new Error('日志占用') }, () => {
      if (entry !== 'runner_config') return service[entry]({ workspace, configId: 'main' })
      const tools = createActionTools({ call: (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true }) })
      return tools.find(tool => tool.name === entry).execute({ action: 'config.delete', id: 'main' }, {})
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual((await workspaceStore.read(workspace)).configs, [])
    assert.deepEqual(result.cleanupFailures, [{ runId, code: 'internal', reason: 'log-remove-failed' }])
    assert.equal(service.recordOf(runId).state, 'exited')
    assert.match(await fs.readFile(log, 'utf8'), /retained/)
    assert.equal((await service.clear(runId)).ok, true)
    assert.equal(service.recordOf(runId), null)
    await assert.rejects(fs.stat(log), { code: 'ENOENT' })
  })
}

for (const state of ['running', 'stop-unconfirmed-live']) {
  test(`P2-04 删除配置保留 ${state} 记录和日志，不误报清理失败`, async t => {
    const { service, workspace, runId, child, log } = await fixture(t)
    if (state === 'stop-unconfirmed-live') {
      child.onSignal = () => { throw new Error('终止失败') }
      assert.equal((await service.stop({ runId, force: true })).outcome, 'stopUnconfirmedLive')
    }
    assert.equal(service.recordOf(runId).state, state)
    const result = await service.deleteConfig({ workspace, configId: 'main' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.cleanupFailures ?? [], [])
    assert.equal(service.recordOf(runId).state, state)
    assert.equal((await fs.stat(log)).isFile(), true)
  })
}

function pauseFirstPersist(t, service, ok = true) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const persist = service.store.persist.bind(service.store)
  t.mock.method(service.store, 'persist', async (...args) => {
    entered.resolve()
    await release.promise
    return ok ? persist(...args) : { ok: false }
  }, { times: 1 })
  return { entered: entered.promise, resume: release.resolve }
}

for (const ok of [true, false]) {
  test(`P1-02b 重启首次落盘期间原进程自行退出，回执${ok ? '成功' : '失败'}后不得拉起第二代`, async t => {
    const { service, workspace, diskRuns, runId, child, children } = await fixture(t)
    const gate = pauseFirstPersist(t, service, ok)
    const onAccepted = t.mock.fn()
    const restarting = service.runAction('restart', { runId }, { workspace, onAccepted })
    await gate.entered
    child.finish()
    // 旧实现会把未受理的重启当作已生效，先等到自然终态或错误拉起下一轮。
    const deadline = Date.now() + 5_000
    while (service.recordOf(runId)?.state !== 'exited' && children.length === 1 && Date.now() < deadline) await delay(5)
    const beforeRelease = service.recordOf(runId)?.state
    gate.resume()
    const result = await restarting
    await service.store.drainPersist()
    assert.deepEqual([children.length, beforeRelease, child.signals, onAccepted.mock.callCount()], [1, 'exited', 0, 0])
    assert.equal(result.ok, false)
    assert.deepEqual(service.queueSnapshot(), [])
    const disk = await diskRuns()
    assert.equal(disk.length, 1)
    for (const row of [service.recordOf(runId), disk[0]]) {
      assert.deepEqual([row.runId, row.runSeq, row.state, row.restartTransaction, row.exitCode], [runId, 1, 'exited', null, 0])
    }
  })
}

for (const scenario of ['新增', '复用', '重启']) {
  test(`P2-06 ${scenario}首次落盘期间撤销执行通道，不受理、不发信号，保留原记录`, async t => {
    let available = true
    const { service, workspace, diskRuns, runId, child, children } = await fixture(t, { canSpawn: () => available })
    if (scenario === '新增') {
      const saved = await service.saveConfig({ workspace, configuration: { configId: 'other', label: 'other', command: 'fixture' } })
      assert.equal(saved.ok, true, JSON.stringify(saved))
    } else if (scenario === '复用') {
      child.finish()
      await waitState(service, runId, 'exited')
    }
    await service.store.drainPersist()
    const previous = service.list()
    const diskBefore = await diskRuns()
    const gate = pauseFirstPersist(t, service)
    const onAccepted = t.mock.fn()
    const changed = t.mock.fn()
    service.events.on('record-changed', changed)
    const request = scenario === '重启'
      ? service.runAction('restart', { runId }, { workspace, onAccepted })
      : service.runAction('start', { configId: scenario === '新增' ? 'other' : 'main' }, { workspace, onAccepted })
    await gate.entered
    available = false
    gate.resume()
    const result = await request
    await service.store.drainPersist()
    assert.deepEqual([result.ok, result.code, result.reason, result.runId], [false, 'internal', 'subprocess-unavailable', undefined])
    assert.match(result.message, /subprocess\.spawn/)
    assert.deepEqual([onAccepted.mock.callCount(), changed.mock.callCount(), child.signals, children.length], [0, 0, 0, 1])
    assert.deepEqual(service.list(), previous)
    assert.deepEqual(await diskRuns(), diskBefore)
    assert.deepEqual(service.queueSnapshot(), [])
  })
}
