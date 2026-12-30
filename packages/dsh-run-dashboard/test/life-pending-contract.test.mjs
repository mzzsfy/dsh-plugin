import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'

const CONFIG_ID = 'pending-contract'
const BUILD = 'contract-build'
const BEFORE = 'contract-before'
const MAIN = 'contract-main'
const FORCE_MS = 250
const KILL_BOUND_MS = 5 * 1000
const OBSERVE_MS = 60 * 1000

// 只替换宿主进程边界。外壳退出和托管范围清空可以分别放行。
function controlledChild(t, terminate) {
  const exit = Promise.withResolvers()
  const empty = Promise.withResolvers()
  const finish = exitCode => exit.resolve({ exitCode, signal: null })
  const clear = () => empty.resolve(true)
  t.after(() => { finish(0); clear() })
  return { handle: { done: exit.promise, waitForExit: () => empty.promise, terminate }, finish, clear }
}

async function fixture(t, spawnProcess, hooks = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-life-contract-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore, spawnProcess,
    loadWorkspace: ws => workspaceStore.read(ws),
    scanWorkspace: ws => workspaceStore.scan(ws),
    timings: () => ({ gracefulMs: FORCE_MS, forceMs: FORCE_MS }),
  })
  const frames = []
  const unsubscribe = service.frames.subscribe({ deliver: frame => frames.push(frame) })
  t.after(async () => {
    unsubscribe()
    try { await service.shutdown() } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await service.init()
  const saved = await service.saveConfig({
    workspace,
    configuration: { configId: CONFIG_ID, label: '生命周期', command: MAIN, options: { cwd: workspace }, ...hooks },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const start = () => service.start({ configId: CONFIG_ID, workspace })
  const disk = async () => JSON.parse(await readFile(runsPathOf(dataDir), 'utf8')).runs
  return { service, frames, start, disk }
}

// 服务的停止计时器不持有事件循环；受控句柄也没有真实管道。
async function bounded(promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('未收到预期的进程或停止结果')), OBSERVE_MS)
    })])
  } finally { clearTimeout(timer) }
}

// 状态帧先于原子替换。监听原有写入完成，不用持续读文件与 Windows 重命名抢占句柄。
function nextWrite(t, service) {
  const outcome = Promise.withResolvers()
  const save = service.store.persist.bind(service.store)
  t.mock.method(service.store, 'persist', (...args) => {
    const pending = save(...args)
    outcome.resolve(pending)
    return pending
  }, { times: 1 })
  return outcome.promise
}

for (const exited of [true, false]) {
  test(`ACC-LIFE-28 主命令拉起时取消，${exited ? '终止成功不带提示和标识' : '终止超时保留跟踪和提示'}`, async t => {
    const spawned = Promise.withResolvers()
    const terminating = Promise.withResolvers()
    const child = controlledChild(t, () => terminating.resolve(performance.now()))
    const { service, start, frames, disk } = await fixture(t, () => {
      spawned.resolve()
      return child.handle
    })
    // 在宿主交回句柄后、服务确认 running 前请求取消，不能用轮询跨过这个窗口。
    const timer = setTimeout(() => spawned.reject(new Error('未收到拉起请求')), OBSERVE_MS)
    const starting = start()
    // 不给 spawned 套 Promise.race：增加一层微任务就会越过 starting。
    try { await spawned.promise } finally { clearTimeout(timer) }
    const [{ runId, state, runSeq }] = service.list()
    assert.equal(state, 'starting')
    const before = frames.length
    const stopping = service.stop({ runId })
    const signalAt = await bounded(terminating.promise)
    assert.equal(service.recordOf(runId)?.state, 'starting')
    assert.deepEqual(frames.slice(before), [])
    if (exited) { child.finish(0); child.clear() }
    const [reply] = await bounded(Promise.all([stopping, starting]))
    if (!exited) {
      assert.ok(performance.now() - signalAt >= FORCE_MS, '未确认退出时必须等待终止结果到上界')
      assert.equal(reply.outcome, 'stopUnconfirmedLive')
      assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
      assert.match(service.recordOf(runId).history, /进程退出未确认/)
      assert.equal((await disk())[0].state, 'stop-unconfirmed-live')
      assert.equal(frames.at(-1).state,'stop-unconfirmed-live')
      return
    }
    assert.deepEqual(reply, { ok: true, outcome: 'cancelled', reason: null, state: 'starting' })
    assert.equal(service.recordOf(runId), null)
    assert.deepEqual(await disk(), [])
    const end = { kind: 'end', runId, runSeq, reason: 'cancelled' }
    assert.deepEqual(frames.slice(before), [end])
  })
}

test('ACC-LIFE-29 构建超时终止未确认，记录和磁盘保留未确认状态与原因', async t => {
  const timeoutMs = 25
  const signals = []
  const child = controlledChild(t, () => signals.push(performance.now()))
  const launches = []
  let buildAt
  const { service, frames, start, disk } = await fixture(t, spec => {
    launches.push(commandOf(spec))
    buildAt = performance.now()
    return child.handle
  }, { hooks: [{ kind:'build', command: BUILD, timeoutMs }, { kind:'script', command: BEFORE }] })
  const startedAt = performance.now()
  const accepted = await bounded(start())
  const elapsed = performance.now() - startedAt
  assert.equal(accepted.ok, true)
  assert.deepEqual(launches, [BUILD], '构建超时不得启动后续步骤')
  assert.ok(signals.length > 0, '必须尝试终止构建进程树')
  const killing = performance.now() - signals[0]
  t.diagnostic(`start=${elapsed.toFixed(1)}ms，首次终止至返回=${killing.toFixed(1)}ms，终止次数=${signals.length}`)
  assert.ok(signals[0] - startedAt >= timeoutMs)
  assert.ok(signals[0] - buildAt >= timeoutMs)
  assert.ok(killing >= KILL_BOUND_MS)
  const [record] = service.runsState().runs
  const [stored] = await disk()
  for (const row of [record, stored, frames.at(-1)]) {
    assert.equal(row.runId, accepted.runId)
    assert.equal(row.state, 'stop-unconfirmed-live')
    assert.equal(row.failureMark, null)
    assert.equal(row.cleared, true)
  }
  assert.equal(stored.history, record.history)
  assert.match(record.history, /进程树可能仍在目标内运行，请手动检查/)
})

test('ACC-LIFE-39 强停超时落 live，重试重发信号，托管范围清空后落停止并保留非零退出码', async t => {
  let signals = 0
  const child = controlledChild(t, () => { signals++ })
  const { service, start, frames, disk } = await fixture(t, () => child.handle)
  const { runId } = await start()
  assert.equal(service.recordOf(runId)?.state, 'running')
  const force = () => service.stop({ runId, force: true })
  const first = await bounded(force())
  assert.equal(first.outcome, 'stopUnconfirmedLive')
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  assert.equal(signals, 1)
  const before = frames.length
  const persisted = nextWrite(t, service)
  const retry = await bounded(force())
  assert.deepEqual(retry, { ok: true, outcome: 'stopUnconfirmedLive', reason: null, state: 'stop-unconfirmed-live' })
  assert.equal(signals, 2)
  child.finish(9)
  await child.handle.done
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  // 不调用会额外触发探测的 list，终态必须由本次重试自己送达。
  child.clear()
  const result = await bounded(persisted)
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(frames.slice(before).map(row => [row.runId, row.state, row.failureMark, row.exitCode]), [[runId, 'stopped', null, 9]])
  const [stored] = await disk()
  assert.deepEqual([stored.state, stored.failureMark, stored.exitCode], ['stopped', null, 9])
  assert.equal(signals, 2)
})

test('ACC-LIFE-39 停止判定等待在途停止尝试结算', async t => {
  const child = controlledChild(t, () => {})
  const { service, start } = await fixture(t, () => child.handle)
  const { runId } = await start()
  const binding = service.processes.handleOf(runId).binding
  const pending = Promise.withResolvers()
  binding.stopDecisions ??= new Set()
  binding.stopDecisions.add(pending.promise)
  binding.stopAccepted = true
  t.mock.method(service.processes, 'stopGracefully', async () => ({ ok: true }))
  t.mock.method(service.processes, 'probeExit', async () => ({ state: 'exited', code: 0 }))
  let settled = false
  const stopping = service.stop({ runId }).then(result => {
    settled = true
    return result
  })
  await delay(100)
  try {
    assert.equal(settled, false, '在途停止尝试结算前不能落终态')
    assert.equal(service.recordOf(runId)?.state, 'stopping')
  } finally {
    binding.stopDecisions.delete(pending.promise)
    pending.resolve()
  }
  assert.equal((await stopping).outcome, 'stopped')
})

// 从实际交给外壳的命令辨认步骤，不能仅按调用序号注入失败。
function commandOf({ argv }) {
  const line = argv[0] === 'cmd' ? readFileSync(argv.at(-1), 'utf8') : argv.join(' ')
  return [BUILD, BEFORE, MAIN].find(command => line.includes(command))
}

for (const [expected, stage, commands] of [
  ['failed-build', 'build', [BUILD]],
  ['failed-beforeRun', 'beforeRun', [BUILD, BEFORE]],
  ['failed-spawn', '拉起', [BUILD, BEFORE, MAIN]],
  ['failed-exit', '退出', [BUILD, BEFORE, MAIN]],
]) {
  test(`ACC-LIFE-46 ${stage}失败只产生 ${expected}，前序成功，失败后不再启动命令`, async t => {
    const calls = []
    const main = controlledChild(t, () => main.finish(0))
    const { service, start, frames, disk } = await fixture(t, spec => {
      const command = commandOf(spec)
      calls.push(command)
      if (command === MAIN) {
        if (expected === 'failed-spawn') throw new Error('主命令无法创建')
        return main.handle
      }
      const exitCode = command === commands.at(-1) ? 7 : 0
      return { done: Promise.resolve({ exitCode, signal: null }), waitForExit: async () => true, terminate() {} }
    }, { hooks: [{kind:'build',command:BUILD}, {kind:'script',command:BEFORE}] })
    const accepted = await start()
    assert.equal(accepted.ok, true)
    assert.deepEqual(calls, commands)
    if (expected === 'failed-exit') {
      assert.equal(service.recordOf(accepted.runId).state, 'running')
      const persisted = nextWrite(t, service)
      main.finish(7)
      main.clear()
      const result = await bounded(persisted)
      assert.ok(result.ok, JSON.stringify(result))
    }
    const [record] = service.runsState().runs
    const [stored] = await disk()
    assert.equal(record.failureStage, stage)
    if (expected === 'failed-exit') assert.equal(record.exitCode, 7)
    else if (expected === 'failed-spawn') assert.equal(record.failureDetail, '主命令无法创建')
    else assert.match(record.failureDetail, /退出码 7/)
    assert.equal(frames.some(row => row.state === 'running'), expected === 'failed-exit')
    assert.deepEqual(frames.filter(row => row.failureMark).map(row => row.state), [expected])
    for (const row of [record, stored, frames.at(-1)]) {
      assert.equal(row.runId, accepted.runId)
      assert.equal(row.state, expected)
      assert.equal(row.failureMark, expected)
      assert.equal(row.badge, '已停止')
      assert.equal(row.cleared, true)
    }
  })
}
