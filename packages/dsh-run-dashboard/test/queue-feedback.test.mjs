import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runsPathOf } from '../src/lib/runs-store.mjs'
import { createService } from '../src/lib/service.mjs'
import { localDockerArgs } from './helpers/local-docker.mjs'

async function fixture(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-queue-feedback-'))
  const configs = ['甲', '乙', '丙', '丁'].map((label, index) => ({
    configId: `job-${index}`, label, command: 'serve', hooks: [{ kind: 'build', command: 'build' }],
  }))
  const children = []
  const service = createService({
    dataDir: workspace,
    containerLogHostDir: join(workspace, 'container-logs'),
    loadWorkspace: async () => ({ ok: true, configs }),
    spawnProcess() {
      const exit = Promise.withResolvers()
      const finish = exitCode => exit.resolve({ exitCode })
      children.push(finish)
      return { done: exit.promise, terminate: () => finish(1), waitForExit: async () => { await exit.promise; return true } }
    },
    ...options,
  })
  const frames = []
  service.frames.subscribe({ deliver: frame => frames.push(frame) })
  t.after(async () => {
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const start = async index => {
    const result = await service.start({ workspace, configId: configs[index].configId, waitForLaunch: false })
    assert.ok(result.ok, JSON.stringify(result))
    return result.runId
  }
  const latest = runId => frames.findLast(frame => frame.runId === runId && frame.kind === 'state')
  const disk = async () => JSON.parse(await readFile(runsPathOf(workspace), 'utf8')).runs
  return { service, workspace, configs, frames, children, start, latest, disk }
}

test('队首构建失败后，下一项出队即重排剩余记录，推送和落盘不依赖再次入队', async t => {
  const { service, children, start, latest, disk } = await fixture(t)
  const first = await start(0)
  await t.waitFor(() => assert.equal(children.length, 1))
  const second = await start(1)
  const last = await start(2)
  assert.equal(latest(last).queuePosition, 2)
  children[0](1)
  await t.waitFor(() => assert.equal(children.length, 2))
  assert.equal(latest(first).state, 'failed-build')
  assert.deepEqual([latest(second).queued, latest(second).queuePosition], [false, null])
  for (const rows of [service.runsState().runs, service.list(), await disk(), [latest(last)]]) {
    const row = rows.find(item => item.runId === last)
    assert.deepEqual([row.queued, row.queuePosition], [true, 1])
  }
})

test('取消中间排队项，只推送受影响的后续排位，不打断占位者', async t => {
  const { service, children, start, frames } = await fixture(t)
  const first = await start(0)
  await t.waitFor(() => assert.equal(children.length, 1))
  await start(1)
  const middle = await start(2)
  const last = await start(3)
  frames.length = 0
  assert.equal((await service.stop({ runId: middle })).outcome, 'dequeued')
  assert.equal((await service.preparingSnapshot()).preparing.runId, first)
  assert.deepEqual(frames.filter(frame => frame.kind === 'state').map(frame => [frame.runId, frame.queuePosition]), [[last, 2]])
  assert.equal(frames.find(frame => frame.kind === 'end' && frame.runId === middle)?.reason, 'cancelled')
})

test('占位状态帧与快照同步交接，释放时显式清空且不扩展 Agent 或磁盘字段', async t => {
  const { service, children, start, latest, workspace, disk } = await fixture(t)
  const first = await start(0)
  await t.waitFor(() => assert.equal(children.length, 1))
  const second = await start(1)
  assert.equal(latest(first).preparing?.label, '甲')
  children[0](1)
  await t.waitFor(() => assert.equal(children.length, 2))
  assert.equal(latest(first).preparing, null)
  const replay = service.frames.stateFrameForRun(second, service.recordOf(second))
  for (const holder of [latest(second).preparing, replay.preparing, (await service.preparingSnapshot()).preparing]) {
    const { elapsedMs, ...identity } = holder
    assert.deepEqual(identity, { runId: second, configId: 'job-1', workspace, label: '乙', phase: 'build' })
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0)
  }
  for (const row of [...service.list(), ...await disk()]) assert.equal(Object.hasOwn(row, 'preparing'), false)
  children[1](1)
  await t.waitFor(() => assert.equal(latest(second).state, 'failed-build'))
  assert.equal(latest(second).preparing, null)
  assert.equal((await service.preparingSnapshot()).preparing, null)
})

test('重启保持 restarting 也要推送步骤切换，主命令拉起前即取消占位', async t => {
  const { service, configs, children, start, latest, frames } = await fixture(t)
  configs[0].hooks = []
  const first = await start(0)
  await t.waitFor(() => assert.equal(latest(first).state, 'running'))
  configs[0].hooks = [{ kind: 'build', command: 'build' }, { kind: 'script', command: 'check' }]
  const next = await service.restart(first)
  assert.ok(next.ok, JSON.stringify(next))
  await t.waitFor(() => assert.equal(children.length, 2))
  assert.equal(latest(next.runId).preparing?.phase, 'build')
  children[1](0)
  await t.waitFor(() => assert.equal(children.length, 3))
  assert.equal(latest(next.runId).preparing?.phase, 'beforeRun')
  frames.length = 0
  children[2](0)
  await t.waitFor(() => assert.equal(children.length, 4))
  const released = frames.find(frame => frame.kind === 'state' && frame.runId === next.runId)
  assert.equal(released.state, 'restarting')
  assert.equal(released.preparing, null)
})

async function liveRun(t) {
  const fx = await fixture(t)
  fx.configs[0].hooks = []
  const { runId } = await fx.service.start({ workspace: fx.workspace, configId: 'job-0' })
  assert.equal(fx.service.recordOf(runId)?.state, 'running')
  fx.service.store.update(runId, { state: 'stop-unconfirmed-live' })
  fx.frames.length = 0
  return { ...fx, runId }
}

test('强停等信号时列表确认仍在运行，信号失败仍向原记录推送并落盘', async t => {
  const { service, runId, latest, disk } = await liveRun(t)
  const signal = Promise.withResolvers()
  t.mock.method(service.processes, 'forceStop', () => signal.promise)
  t.mock.method(service.processes, 'probeExit', async () => ({ state: 'running' }))
  assert.equal((await service.stop({ runId, force: true })).outcome, 'stopUnconfirmedLive')
  await service.listReport()
  assert.equal(latest(runId), undefined)
  signal.resolve({ ok: false, reason: 'signal-failed' })
  await nextTurn()
  await service.store.drainPersist()
  for (const row of [latest(runId), service.recordOf(runId), (await disk())[0]]) {
    assert.equal(row?.history, '目标不可达,未能确认')
    assert.equal(row.state, 'stop-unconfirmed-live')
  }
})

test('手动强停使在途退出证据失效，新一轮手动操作也不接收上一轮的迟到失败', async t => {
  const { service, runId, frames } = await liveRun(t)
  const stale = Promise.withResolvers()
  const signal = Promise.withResolvers()
  t.mock.method(service.processes, 'probeExit', async () => ({ state: 'running' })).mock.mockImplementationOnce(() => stale.promise)
  t.mock.method(service.processes, 'forceStop', async () => ({ ok: true })).mock.mockImplementationOnce(() => signal.promise)
  const listing = service.listReport()
  await service.stop({ runId, force: true })
  stale.resolve({ state: 'exited', code: 0 })
  await listing
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  await service.stop({ runId, force: true })
  await nextTurn()
  signal.resolve({ ok: false, reason: 'signal-failed' })
  await nextTurn()
  assert.deepEqual(frames.map(frame => frame.history), ['已重试强停，仍在运行'])
  assert.equal(service.recordOf(runId).history, '已重试强停，仍在运行')
})

async function disconnectedCarrier(t, running) {
  const id = 'a'.repeat(64)
  const removals = []
  const exit = Promise.withResolvers()
  let name, tag
  const fx = await fixture(t, {
    spawnProcess({ argv }) {
      const args = localDockerArgs(argv)
      if (args[0] === 'rm') removals.push(args)
      if (args[0] !== 'run') return { done: Promise.resolve({ exitCode: 0 }) }
      name = args[args.indexOf('--name') + 1]
      tag = args[args.indexOf('--label') + 1].split('=')[1]
      return { done: exit.promise, terminate: () => exit.resolve({ exitCode: 1 }), waitForExit: async () => { await exit.promise; return true } }
    },
    async inspectCarrier() {
      return { stdout: JSON.stringify([{ Name: `/${name}`, Id: id, Config: { Labels: { 'dsh.run-dashboard.launch': tag } },
        State: { Running: running, Status: running ? 'running' : 'exited' } }]) }
    },
  })
  const { service, workspace, configs, frames } = fx
  const saved = await service.runAction('target.save', { target: { type: 'docker-local', image: 'alpine' } }, {})
  assert.ok(saved.ok, JSON.stringify(saved))
  Object.assign(configs[0], { targetId: saved.targetIds[0], hooks: [], options: { cwd: '/work' } })
  const { runId } = await service.start({ workspace, configId: 'job-0' })
  assert.equal(service.recordOf(runId)?.state, 'running')
  exit.resolve({ exitCode: 1 })
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, running ? 'stop-unconfirmed-live' : 'stop-unconfirmed-cleanup'))
  frames.length = 0
  return { ...fx, runId, removals, id }
}

test('无句柄强停与列表探测并发，仍向原实例重发并推送复核结果', async t => {
  const { service, runId, latest, removals, id } = await disconnectedCarrier(t, true)
  const signal = Promise.withResolvers()
  t.mock.method(service.processes, 'forceStop', () => signal.promise)
  await service.stop({ runId, force: true })
  await service.listReport()
  assert.deepEqual(removals, [])
  signal.resolve({ ok: false, reason: 'not-running' })
  await nextTurn()
  assert.deepEqual(removals, [['rm', '-f', id]])
  assert.match(latest(runId)?.history ?? '', /已重试强停，仍在运行$/)
  assert.equal(latest(runId).state, 'stop-unconfirmed-live')
})

test('手动清理等待期间列表也查到残留，仍普通删除原实例，复核失败有状态帧', async t => {
  const { service, runId, latest, removals, id } = await disconnectedCarrier(t, false)
  const check = Promise.withResolvers()
  t.mock.method(service.processes, 'carrierState', () => check.promise, { times: 1 })
  const cleanup = service.retryCleanupNow(runId)
  await service.listReport()
  assert.deepEqual(removals, [])
  check.resolve('dirty')
  const row = await cleanup
  assert.deepEqual(removals, [['rm', id]])
  assert.equal(row.history, '承载仍未清理,未能确认')
  assert.equal(latest(runId)?.history, row.history)
  assert.equal(latest(runId).state, 'stop-unconfirmed-cleanup')
})

test('手动清理较早的消失回执不能覆盖列表新查到的残留', async t => {
  const { service, runId, latest } = await disconnectedCarrier(t, false)
  const check = Promise.withResolvers()
  t.mock.method(service.processes, 'carrierState', () => check.promise, { times: 1 })
  const cleanup = service.retryCleanupNow(runId)
  await service.listReport()
  check.resolve('clean')
  assert.equal((await cleanup).state, 'stop-unconfirmed-cleanup')
  assert.equal(latest(runId), undefined)
})

for (const [state, verdict] of [['exited', '较早的退出不能结算'], ['unknown', '较早的失败仍反馈']]) {
  test(`强停复核与列表探测并发，${verdict}`, async t => {
    const { service, runId, latest, frames } = await liveRun(t)
    const probe = Promise.withResolvers()
    t.mock.method(service.processes, 'forceStop', async () => ({ ok: true }))
    t.mock.method(service.processes, 'probeExit', async () => ({ state: 'running' })).mock.mockImplementationOnce(() => probe.promise)
    await service.stop({ runId, force: true })
    await service.listReport()
    probe.resolve({ state, reason: 'probe-timeout' })
    await nextTurn()
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
    if (state === 'exited') assert.deepEqual(frames, [])
    else assert.equal(latest(runId)?.history, '探测失败:probe-timeout')
  })
}

for (const reason of ['probe-timeout', '探测失败:probe-timeout']) {
  test(`手动复核再次失败，早期的 ${reason} 不遮挡最新原因，相邻重试只补发`, async t => {
    const { service, runId, latest, frames } = await liveRun(t)
    const history = `${reason};${'旧诊断;'.repeat(1024)}其他原因`
    service.store.update(runId, { history })
    t.mock.method(service.processes, 'forceStop', async () => ({ ok: true }))
    t.mock.method(service.processes, 'probeExit', async () => ({ state: 'unknown', reason: 'probe-timeout' }))
    await service.listReport()
    assert.equal(service.recordOf(runId).history, history)
    for (let attempt = 0; attempt < 2; attempt++) {
      frames.length = 0
      await service.stop({ runId, force: true })
      await nextTurn()
      assert.match(latest(runId)?.history ?? '', /probe-timeout$/)
      assert.equal(service.runsState().runs[0].history, latest(runId).history)
      assert.equal(service.recordOf(runId).history, `${history};${reason}`)
    }
  })
}

for (const [failure, expected] of [
  ['signal', '目标不可达,未能确认'],
  ['probe', '探测失败:probe-timeout'],
  ['error', '探测失败:无法连接目标，未能确认'],
]) test(`重试强停先返回未确认，${failure} 失败的历史提示随后随原记录推送`, async t => {
  const { service, workspace, latest, frames } = await fixture(t)
  const { runId } = service.store.create({ configId: 'job-0', workspace })
  service.store.update(runId, { state: 'stop-unconfirmed-live', queued: false })
  const signal = Promise.withResolvers()
  t.mock.method(service.processes, 'forceStop', () => signal.promise)
  t.mock.method(service.processes, 'probeExit', async () => {
    if (failure === 'error') throw new Error('不应展示的底层异常')
    return { state: 'unknown', reason: 'probe-timeout' }
  })
  const reply = await service.stop({ runId, force: true })
  assert.equal(reply.outcome, 'stopUnconfirmedLive')
  assert.deepEqual(frames, [])
  signal.resolve(failure === 'signal' ? { ok: false, reason: 'signal-failed', detail: '内部诊断' } : { ok: true })
  await t.waitFor(() => assert.ok(service.recordOf(runId).history))
  assert.equal(latest(runId)?.history, expected)
  assert.equal(latest(runId).state, 'stop-unconfirmed-live')
  assert.equal(service.runsState().runs[0].history, expected)
  assert.equal(Object.hasOwn(service.list()[0], 'history'), false)
})

test('重试清理目标已丢失，原记录立即收到原因，重复操作不累加同一条提示', async t => {
  const { service, workspace, latest, disk } = await fixture(t)
  const { runId } = service.store.create({ configId: 'job-0', workspace })
  service.store.update(runId, { state: 'stop-unconfirmed-cleanup', queued: false, history: '旧提示' })
  const expected = '旧提示;目标已不可用,未能清理'
  await service.retryCleanupNow(runId)
  assert.equal(latest(runId)?.history, expected)
  await service.retryCleanupNow(runId)
  assert.equal(latest(runId).history, expected)
  assert.equal((await disk())[0].history, expected)
})

test('历史过长时面板摘要和推送仍保留最新重试原因，不改写原始历史', async t => {
  const { service, workspace, latest, disk } = await fixture(t)
  const { runId } = service.store.create({ configId: 'job-0', workspace })
  const history = '旧诊断;'.repeat(1024)
  service.store.update(runId, { state: 'stop-unconfirmed-cleanup', queued: false, history })
  await service.retryCleanupNow(runId)
  const summary = service.runsState().runs[0].history
  assert.ok(summary.length <= 2 * 1024)
  assert.equal(latest(runId).history, summary)
  assert.match(summary, /目标已不可用,未能清理$/)
  assert.equal((await disk())[0].history, `${history};目标已不可用,未能清理`)
})

test('强停重试期间已推进到清理，迟到的失败不能污染新状态', async t => {
  const { service, runId, frames } = await liveRun(t)
  const signal = Promise.withResolvers()
  t.mock.method(service.processes, 'forceStop', () => signal.promise)
  await service.stop({ runId, force: true })
  service.store.toCarrierDirty(runId)
  signal.resolve({ ok: false, reason: 'signal-failed' })
  await signal.promise
  await service.store.drainPersist()
  assert.equal(service.recordOf(runId).history, null)
  assert.deepEqual(frames, [])
})
