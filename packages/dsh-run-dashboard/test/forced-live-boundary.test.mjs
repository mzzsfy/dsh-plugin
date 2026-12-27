// 强制停止上界：本地目标注入短 timings，forceStop 到期后记录落 live 且不带失败标记，
// 服务 stop 的返回与 V 档等待都不越过实际上界。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { STOP_OUTCOME, STOP_BLOCK_BOUND_MS, createService } from '../src/lib/service.mjs'
import { createProcessManager } from '../src/lib/process.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'

const CONFIG_ID = 'c-forced-live'
const GRACEFUL_MS = 25
const FORCE_MS = 40
// 服务 stop 的墙钟阻塞上界（60 秒）与强停自己的上界差一个量级，断言用于守住“不越过实际强停上界”
const ACTUAL_BOUND_MARGIN_MS = 300
const FORCE_DEADLINE_MS = FORCE_MS
const V_DEADLINE_MS = GRACEFUL_MS + FORCE_MS

// 永不退出的假进程：waitForExit 只有被显式放行才结束，没有真实 pid。
function makeStuckProcess() {
  let release
  const released = new Promise((resolve) => {
    release = resolve
  })
  let terminateCalls = 0
  const child = {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    done: released.then(() => ({ exitCode: 0, signal: null })),
    terminate() {
      terminateCalls += 1
    },
    waitForExit: async () => {
      await released
      return true
    },
  }
  return { child, terminateCalls: () => terminateCalls, release: () => release() }
}

const waitFor = async (fn, timeoutMs, stepMs = 5) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

async function makeService(timing = { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-forced-live-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'ws-forced-live')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify(
      {
        version: '2.0.0',
        tasks: [{ label: 'forced', type: 'process', command: 'never-run', args: [] }],
      },
      null,
      2,
    ),
  )
  await writeFile(
    join(workspace, '.vscode', 'dsh-tasks.json'),
    JSON.stringify(
      {
        version: 1,
        txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
        migration: null,
        groups: [],
        retiredIds: [],
        configs: [
          {
            configId: CONFIG_ID,
            label: 'forced',
            task: { taskLabel: 'forced', command: 'never-run', args: [] },
            order: 0,
          },
        ],
      },
      null,
      2,
    ),
  )
  const stuck = makeStuckProcess()
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: () => stuck.child,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    settingsStore,
    workspaceStore,
    // 本地消费方按目标类型取一组时长
    timings: () => ({ local: timing }),
  })
  await service.init()
  return { dir, dataDir, workspace, service, stuck }
}

async function startStuck(service, workspace) {
  const started = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(started.ok, true, `start 必须成功:${JSON.stringify(started)}`)
  const running = await waitFor(() => {
    const record = service.recordOf(started.runId)
    return record?.state === 'running' ? record : null
  }, 15 * 1000)
  assert.ok(running, `start 之后记录必须推进到 running,实际 ${service.recordOf(started.runId)?.state}`)
  return started.runId
}

const withUpperBoundDeadline = async (promise, upperBoundMs) => {
  const startedAt = performance.now()
  let timer
  const deadline = new Promise((resolve) => {
    timer = setTimeout(
      () => resolve({ timedOut: true, elapsed: performance.now() - startedAt }),
      upperBoundMs + ACTUAL_BOUND_MARGIN_MS,
    )
  })
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value, elapsed: performance.now() - startedAt })),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('注入形状回归:生产 timingsFor 的目标分组形状与旧 flat 形状都必须按时到期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-forced-shape-'))
  try {
    const fake = () => ({
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      done: new Promise(() => {}),
      terminate() {},
      waitForExit: async () => new Promise(() => {}),
    })
    const cases = [
      ['nested target group', () => ({ local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } })],
      ['legacy flat', () => ({ gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS })],
    ]
    for (const [label, timings] of cases) {
      const pm = createProcessManager({ spawnProcess: fake, timings })
      await pm.start({
        runId: `r-${label}`,
        logFile: join(dir, `r-${label}.log`),
        invocation: { kind: 'direct', argv: ['x'], env: {}, cwd: dir },
        targetType: 'local',
      })
      const startedAt = Date.now()
      const outcome = await withUpperBoundDeadline(pm.forceStop(`r-${label}`), FORCE_DEADLINE_MS)
      assert.equal(outcome.timedOut, false, `${label} 越过 forceMs 上界仍不返回:${JSON.stringify(outcome)}`)
      assert.equal(outcome.value.ok, false, `${label}:${JSON.stringify(outcome.value)}`)
      assert.equal(outcome.value.reason, 'force-timeout', `${label}:${JSON.stringify(outcome.value)}`)
      assert.ok(outcome.elapsed >= FORCE_DEADLINE_MS - 10, `${label} 不得提前结算,实际 ${outcome.elapsed}ms`)
      assert.ok(Date.now() - startedAt <= FORCE_DEADLINE_MS + ACTUAL_BOUND_MARGIN_MS, `${label} 不得越过 forceMs`)
      pm.abandon(`r-${label}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('强制停止上界到期:记录落 live 不带失败标记,服务 stop 不越过实际上界', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    assert.ok(STOP_BLOCK_BOUND_MS > FORCE_MS, '60 秒阻塞上界必须大于强停上界')
    const outcome = await withUpperBoundDeadline(fx.service.stop({ runId, force: true }), FORCE_DEADLINE_MS)
    assert.equal(outcome.timedOut, false, `stop 越过实际上界仍不返回:${JSON.stringify(outcome)}`)
    const verdict = outcome.value
    assert.equal(verdict.ok, true, JSON.stringify(verdict))
    assert.equal(verdict.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(verdict))
    assert.equal(verdict.state, 'stop-unconfirmed-live', JSON.stringify(verdict))
    assert.equal(verdict.reason, null, JSON.stringify(verdict))
    // 实际等待必须贴近强停上界,不能跑到 60 秒阻塞上界
    assert.ok(outcome.elapsed >= FORCE_DEADLINE_MS - 10, `stop 必须至少等到强停上界,实际 ${outcome.elapsed}ms`)
    assert.ok(outcome.elapsed <= FORCE_DEADLINE_MS + ACTUAL_BOUND_MARGIN_MS, `stop 不得越过强停上界,实际 ${outcome.elapsed}ms`)

    const record = fx.service.recordOf(runId)
    assert.equal(record.state, 'stop-unconfirmed-live')
    assert.equal(record.failureMark, null, '未确认态不带失败标记')
    assert.equal(record.failureStage, null)
    assert.equal(record.failureDetail, null)
    assert.equal(record.exitCode, null)
    assert.equal(fx.stuck.terminateCalls(), 1, '强停只发一次终止信号')

    // 落盘后磁盘记录同样保持 live 且不带失败标记
    const disk = JSON.parse(await readFile(runsPathOf(fx.dataDir), 'utf8'))
    const persisted = disk.runs.find((item) => item.runId === runId)
    assert.equal(persisted?.state, 'stop-unconfirmed-live', JSON.stringify(persisted))
    assert.equal(persisted?.failureMark, null)
    assert.equal(persisted?.failureStage, null)
    assert.equal(persisted?.failureDetail, null)
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await rm(fx.dir, { recursive: true, force: true })
  }
})

test('V 档等待:优雅停止到期自动升级强停,stop 在强停上界返回而不等 60 秒', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    const t0 = Date.now()
    const verdictPromise = fx.service.stop({ runId })
    const stopping = await waitFor(() => (fx.service.recordOf(runId)?.state === 'stopping' ? true : null), 1000)
    assert.ok(stopping, '优雅停止先进入 stopping')
    const outcome = await withUpperBoundDeadline(verdictPromise, V_DEADLINE_MS)
    const totalElapsed = Date.now() - t0
    assert.equal(outcome.timedOut, false, `stop 越过实际上界仍不返回:${JSON.stringify(outcome)}`)
    const verdict = outcome.value
    assert.equal(verdict.ok, true, JSON.stringify(verdict))
    assert.equal(verdict.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(verdict))
    assert.equal(verdict.state, 'stop-unconfirmed-live', JSON.stringify(verdict))
    // 事件计价：从 stop 发起到返回的总时长必须覆盖优雅到期后再强停的实际上界，且不得越界。
    assert.ok(totalElapsed >= V_DEADLINE_MS - 10, `stop 必须覆盖优雅和强停两段上界,实际 ${totalElapsed}ms`)
    assert.ok(totalElapsed <= V_DEADLINE_MS + ACTUAL_BOUND_MARGIN_MS, `stop 不得越过实际上界,实际 ${totalElapsed}ms`)
    assert.equal(fx.stuck.terminateCalls(), 2, '优雅一次,到期升级强停一次')

    const record = fx.service.recordOf(runId)
    assert.equal(record.state, 'stop-unconfirmed-live')
    assert.equal(record.failureMark, null)
    assert.equal(record.failureStage, null)
    assert.equal(record.failureDetail, null)
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await rm(fx.dir, { recursive: true, force: true })
  }
})

for (const force of [false, true]) {
  test(`墙钟先到：${force ? '强制' : '优雅'}信号仍在发送也要落 live，迟到的回执不再推进`, async t => {
    const long = 2 * STOP_BLOCK_BOUND_MS
    const { service, workspace, stuck, dir, dataDir } = await makeService({ gracefulMs: long, forceMs: long })
    const ack = Promise.withResolvers()
    const sent = Promise.withResolvers()
    const now = Date.now
    let jump = 0
    try {
      const runId = await startStuck(service, workspace)
      const handle = service.processes.handleOf(runId)
      handle.stopCarrier = () => { sent.resolve(); return ack.promise }
      const live = Promise.withResolvers()
      const onChange = id => {
        if (id === runId && service.recordOf(id)?.state === 'stop-unconfirmed-live') live.resolve()
      }
      service.events.on('record-changed', onChange)
      t.after(() => service.events.off('record-changed', onChange))
      t.mock.method(Date, 'now', () => now() + jump)
      const pending = service.stop({ runId, force })
      await sent.promise
      jump = STOP_BLOCK_BOUND_MS
      // 同步发布先于原子写盘。回执始终扣住，分开验证状态推进和写完即返回。
      const published = await withUpperBoundDeadline(live.promise, 0)
      assert.equal(published.timedOut, false, `墙钟到期未发布 live: ${published.elapsed}ms`)
      await service.store.drainPersist()
      const result = await withUpperBoundDeadline(pending, 0)
      assert.equal(result.timedOut, false, `墙钟到期后仍在等待信号回执: ${result.elapsed}ms`)
      assert.deepEqual(result.value, { ok: true, state: 'stop-unconfirmed-live', outcome: 'stopUnconfirmedLive', reason: null })
      assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
      const disk = JSON.parse(await readFile(runsPathOf(dataDir), 'utf8'))
      assert.equal(disk.runs.find(row => row.runId === runId)?.state, 'stop-unconfirmed-live')
      assert.equal(stuck.terminateCalls(), 0)
      ack.reject(new Error('迟到的失败回执'))
      await new Promise(resolve => setImmediate(resolve))
      assert.doesNotMatch(service.recordOf(runId).history, /停止信号发送失败/)
    } finally {
      jump = 0
      ack.resolve()
      stuck.release()
      await service.shutdown()
      await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

test('强停成功回执先到、退出仍未确认时不再追加独立收尾窗口', async t => {
  const { service, workspace, stuck, dir } = await makeService()
  try {
    const runId = await startStuck(service, workspace)
    t.mock.method(service.processes, 'forceStop', async () => ({ ok: true }))
    const result = await withUpperBoundDeadline(service.stop({ runId, force: true }), FORCE_MS)
    assert.equal(result.timedOut, false, `强停后另加等待: ${result.elapsed}ms`)
    assert.equal(result.value.outcome, 'stopUnconfirmedLive')
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  } finally {
    stuck.release()
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('到期零预算复核期间记录已复用，不把下一轮准备改为 live', async t => {
  const { service, workspace, stuck, dir } = await makeService()
  try {
    const runId = await startStuck(service, workspace)
    const probe = service.processes.probeExit
    t.mock.method(service.processes, 'probeExit', async (id, ms) => {
      if (ms > 0) return probe(id, ms)
      service.store.replaceInstance(id, 'replacement')
      return { state: 'unknown', code: null, reason: 'probe-timeout' }
    })
    const reply = await service.stop({ runId, force: true })
    assert.equal(reply.outcome, 'alreadyStopped')
    assert.equal(reply.reason, 'not-found')
    assert.equal(service.recordOf('replacement').state, 'queued')
  } finally {
    stuck.release()
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('旧强停回执返回时配置已再次运行，不把新一代判为超时', async t => {
  const { service, workspace, stuck, dir } = await makeService()
  try {
    const runId = await startStuck(service, workspace)
    const ack = Promise.withResolvers()
    t.mock.method(service.processes, 'forceStop', () => ack.promise)
    const pending = service.stop({ runId, force: true })
    const prior = service.recordOf(runId)
    service.store.replaceInstance(runId, 'replacement')
    service.store.update('replacement', { state: 'running' })
    ack.resolve({ ok: false, reason: 'force-timeout' })
    const reply = await pending
    assert.equal(reply.outcome, 'alreadyStopped')
    assert.equal(reply.reason, 'not-found')
    assert.equal(service.recordOf('replacement').state, 'running')
    assert.equal(service.recordOf('replacement').history, prior.history)
  } finally {
    stuck.release()
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})
