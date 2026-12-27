import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { localDockerArgs, localDockerInspectName, localDockerPrefix } from './helpers/local-docker.mjs'
import { createService, ERR, STOP_OUTCOME } from '../src/lib/service.mjs'
import { SLEEP_GAP_MS } from '../src/lib/clock.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { carrierInspectArgv, containerInspectState } from '../src/lib/targets.mjs'

const running = { Running: true, Status: 'running' }
const exited = { Running: false, Status: 'exited' }
const id = 'a'.repeat(64)
const label = 'dsh.run-dashboard.launch'
const inspect = (name, state, extra = {}) => ({ stdout: JSON.stringify([{ Name: `/${name}`, Id: id, Config: { Labels: { [label]: 'test-launch' } }, State: state, ...extra }]), stderr: '' })
const absent = name => { throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such container: ${name}` }) }

test('P1-03 inspect 仅同一容器的明确退出事实可判残留', () => {
  const classify = result => containerInspectState(result, { instance: 'abc', containerTag: 'test-launch' })
  const reply = state => inspect('dsh-rd-abc', state)
  assert.equal(classify(reply(running)), 'live')
  assert.equal(classify(reply({ Running: true })), 'live')
  assert.equal(classify(reply({ Running: true, Status: 'paused' })), 'live')
  assert.equal(classify(reply({ ...exited, ExitCode: 137 })), 'dirty')
  for (const state of [undefined, {}, { Running: false }, { Status: 'exited' }, { ...exited, Running: 'false' },
    { Running: false, Status: 'created' }, { Running: false, Status: 'restarting' }, { ...exited, Restarting: true },
    { ...exited, Paused: true }, { ...exited, Pid: 123 }, { ...exited, Pid: null }, { ...exited, Restarting: 0 }]) {
    assert.equal(classify(reply(state)), 'unknown', JSON.stringify(state))
  }
  const [row] = JSON.parse(reply(exited).stdout)
  assert.equal(containerInspectState(inspect('dsh-rd-undefined', exited), undefined), 'unknown')
  for (const stdout of [undefined, '', '[]', 'null', '[null]', '[{', JSON.stringify(row), JSON.stringify([row, row]),
    JSON.stringify([{ State: exited }]), inspect('dsh-rd-other', exited).stdout, [reply(exited).stdout]]) {
    assert.equal(classify({ stdout }), 'unknown', stdout)
  }
})

test('P1-03 密码 SSH 只传必要字段，避免完整 inspect 被控制通道截断', () => {
  const target = { type: 'docker-remote', server: { auth: 'password' } }
  const [command] = carrierInspectArgv({ target, instance: 'abc' })
  const format = /^docker inspect --format '(.+)' 'dsh-rd-abc'$/.exec(command)?.[1]
  assert.ok(format, command)
  for (const [state, expected] of [[running, 'live'], [exited, 'dirty']]) {
    const fields = { Id: id, Config: { Labels: { [label]: 'test-launch' } }, Name: '/dsh-rd-abc', State: { ...state, Paused: false, Restarting: false, Pid: state.Running ? 123 : 0 } }
    const stdout = format.replace(/\{\{json \(index \.Config.Labels "([^"]+)"\)\}\}/g, (_, key) => JSON.stringify(fields.Config.Labels[key])).replace(/\{\{(json )?\.([.\w]+)\}\}/g, (_, json, key) => {
      const value = key.split('.').reduce((data, field) => data[field], fields)
      return json ? JSON.stringify(value) : String(value)
    })
    assert.equal(containerInspectState({ stdout, stderr: '' }, { instance: 'abc', containerTag: 'test-launch' }), expected)
  }
})

async function startCarrier(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-carrier-'))
  const dataDir = join(workspace, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const saved = await settingsStore.upsertTargets([{ type: 'docker-local', image: 'alpine' }])
  assert.equal(saved.ok, true)
  const request = { configId: 'carrier', workspace }
  const configs = [{ configId: request.configId, label: '容器', command: 'serve', args: [], targetId: saved.targetIds[0], options: { cwd: '/work', env: {} } }]
  const launches = []
  const engine = { reply: null, removals: [], tags: [] }
  const open = () => createService({
    dataDir, settingsStore, containerLogHostDir: join(workspace, 'logs'),
    timings: () => ({ gracefulMs: 100, forceMs: 300 }),
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    spawnProcess(spec) {
      const { argv } = spec
      if (configs[0].targetId === null) {
        assert.equal(argv[0], process.platform === 'win32' ? 'cmd' : 'sh')
      } else {
        const [command, subcommand] = localDockerArgs(argv)
        if (command === 'image' && subcommand === 'inspect') return { done: Promise.resolve({ exitCode: 0 }) }
        if (command === 'rm') {
          engine.removals.push(argv)
          if (engine.spawnRemoval) return engine.spawnRemoval(spec)
          return { done: engine.remove ? engine.remove() : Promise.resolve({ exitCode: 0 }) }
        }
        assert.equal(command, 'run')
      }
      launches.push(argv[argv.indexOf('--name') + 1])
      engine.tags.push(argv[argv.indexOf('--label') + 1]?.split('=')[1])
      const exit = Promise.withResolvers()
      const stdout = new PassThrough()
      const finish = (exitCode, signal = null) => { stdout.end(); exit.resolve({ exitCode, signal }) }
      engine.stdout = stdout
      engine.disconnect = (exitCode = 1) => finish(exitCode)
      return {
        stdout, done: exit.promise, waitForExit: async () => { await exit.promise; return true },
        terminate: () => finish(null, 'SIGTERM'),
      }
    },
    async inspectCarrier(file, args) {
      const name = file === 'ssh' ? args.at(-1) : localDockerInspectName(file, args)
      if (!engine.reply) throw Object.assign(new Error('offline'), { killed: true })
      const result = await engine.reply(name)
      if (!result?.stdout) return result
      const rows = JSON.parse(result.stdout)
      for (const row of rows) if (row.Config?.Labels?.[label] === 'test-launch') row.Config.Labels[label] = engine.tags.at(-1)
      return { stdout: JSON.stringify(rows) }
    },
  })
  let service = open()
  t.after(async () => {
    try { await service.shutdown() }
    finally { await rm(workspace, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await service.init()
  const started = await service.start(request)
  assert.equal(started.ok, true)
  const { runId } = started
  assert.equal(service.recordOf(runId).state, 'running')
  async function reopen({ local }) {
    await service.shutdown()
    if (local) Object.assign(configs[0], { targetId: null, options: { cwd: workspace, env: {} } })
    service = open()
    await service.init()
    return service
  }
  return { service, engine, request, launches, runId, reopen }
}

async function lostCarrier(t) {
  const fixture = await startCarrier(t)
  const { service, runId, engine } = fixture
  engine.reply = name => inspect(name, running)
  engine.remove = async () => { engine.reply = null; engine.disconnect(null); return { exitCode: 0 } }
  const settled = Promise.withResolvers()
  service.processes.handleOf(runId).exitWaiters.add(settled.resolve)
  const stopped = await service.stop({ runId })
  assert.equal(stopped.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE)
  await settled.promise
  delete engine.remove
  return fixture
}

for (const [condition, reply] of [
  ['同名重建', name => inspect(name, running, { Config: { Labels: { [label]: 'other' } } })],
  ['无标签', name => inspect(name, exited, { Config: {} })],
  ['名称不符', () => inspect('other', running)],
  ['引擎 ID 不完整', name => inspect(name, running, { Id: id.slice(0, 12) })],
  ['失联', null],
]) {
  test(`RUN-02 常规停止遇到${condition}，不得发送移除或确认清空`, async t => {
    const { service, engine, runId } = await startCarrier(t)
    engine.reply = reply
    const result = await service.stop({ runId })
    assert.deepEqual(engine.removals, [])
    assert.equal(result.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE)
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  })
}

test('RUN-02 常规停止时原容器已经消失，不能据此认领客户端退出', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.reply = absent
  await service.stop({ runId })
  assert.deepEqual(engine.removals, [])
  assert.equal(service.recordOf(runId).state, 'failed-exit')
})

test('RUN-03 查询容器期间命令已退，旧的运行中快照不能把先前崩溃改为停止', async t => {
  const { service, engine, runId } = await startCarrier(t)
  const checking = Promise.withResolvers()
  const resume = Promise.withResolvers()
  engine.reply = async name => {
    engine.reply = absent
    checking.resolve()
    await resume.promise
    return inspect(name, running)
  }
  const stopping = service.stop({ runId })
  await checking.promise
  engine.disconnect(23)
  await nextTurn()
  resume.resolve()
  await stopping
  const row = service.recordOf(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], ['failed-exit', 23, 'failed-exit'])
})

for (const manual of [true, false]) {
  test(`RUN-03 移除成功后${manual ? '手动强停' : '自动升级'}不得断开仍在回传退出码的客户端`, async t => {
    const { service, engine, runId } = await startCarrier(t)
    const handle = service.processes.handleOf(runId)
    const killed = t.mock.method(handle.child, 'terminate')
    engine.reply = name => engine.removals.length ? absent(name) : inspect(name, running)
    const stopping = service.stop({ runId })
    await t.waitFor(() => assert.equal(handle.binding.stopAccepted, true))
    const upgrade = manual ? service.stop({ runId, force: true }) : null
    try {
      await t.waitFor(() => assert.ok(handle.exitWaiters.size || handle.exited))
    } finally {
      engine.disconnect(137)
      await Promise.all([stopping, upgrade])
    }
    const row = service.recordOf(runId)
    assert.deepEqual([killed.mock.callCount(), engine.removals.length, row.state, row.exitCode, row.failureMark], [0, 1, 'stopped', 137, null])
  })
}

test('RUN-02 本轮已核实的引擎 ID 发生变化，不移除同名同标签的替代对象', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.reply = name => inspect(name, running)
  engine.disconnect(255)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  let probes = 0
  engine.reply = name => { probes++; return inspect(name, running, { Id: 'b'.repeat(64) }) }
  await service.stop({ runId, force: true })
  await t.waitFor(() => assert.ok(probes > 0))
  assert.deepEqual(engine.removals, [])
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
})

test('RUN-02 无句柄重试核验期间放弃确认，迟到的身份不能触发移除', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.disconnect(255)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const checking = Promise.withResolvers()
  const resume = Promise.withResolvers()
  engine.reply = async name => { checking.resolve(); await resume.promise; return inspect(name, running) }
  await service.stop({ runId })
  await checking.promise
  try { assert.equal((await service.abandon(runId)).ok, true) } finally { resume.resolve() }
  await nextTurn()
  assert.deepEqual(engine.removals, [])
  assert.equal(service.recordOf(runId).state, 'failed-exit')
})

for (const force of [false, true]) {
  test(`RUN-02 ${force ? '强停' : '优雅停止'}移除成功先于客户端退出，保留稍后返回的真实非零码`, async t => {
    const { service, engine, runId } = await startCarrier(t)
    engine.reply = name => engine.removals.length ? absent(name) : inspect(name, running)
    engine.remove = async () => {
      setImmediate(() => engine.disconnect(137))
      return { exitCode: 0 }
    }
    await service.stop({ runId, force })
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode, row.failureMark], ['stopped', 137, null])
  })
}

for (const code of [0, 1]) {
  test(`RUN-02 主命令先退出，移除回执为 ${code} 时不以客户端或清理状态替代回执`, async t => {
    const { service, engine, runId } = await startCarrier(t)
    const issued = Promise.withResolvers()
    const receipt = Promise.withResolvers()
    engine.remove = () => { issued.resolve(); return receipt.promise }
    engine.reply = name => engine.removals.length ? absent(name) : inspect(name, running)
    const writer = delayWriterClose(t, service.processes.handleOf(runId))
    const stopping = service.stop({ runId })
    try {
      await issued.promise
      engine.disconnect(137)
      await writer.closed
      writer.release()
      await nextTurn()
      assert.equal(service.recordOf(runId).state, 'stopping')
    } finally {
      receipt.resolve({ exitCode: code, signal: null })
      writer.release()
      await writer.settled
      await stopping
    }
    const row = service.recordOf(runId)
    assert.deepEqual([row.state, row.exitCode, row.failureMark], code === 0 ? ['stopped', 137, null] : ['failed-exit', 137, 'failed-exit'])
  })
}

test('RUN-02 移除失败后终止客户端不算停止，同一容器清理完仍保留失败', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.remove = async () => ({ exitCode: 1 })
  engine.reply = name => inspect(name, engine.removals.length ? exited : running)
  const result = await service.stop({ runId })
  assert.equal(result.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP)
  engine.reply = absent
  const row = await service.retryCleanupNow(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], ['failed-exit', -1, 'failed-exit'])
})

test('RUN-02 客户端自然断线后仅在重试控制原实例成功时才认停止', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.reply = name => inspect(name, running)
  engine.disconnect(255)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const receipt = Promise.withResolvers()
  engine.remove = () => receipt.promise
  await service.stop({ runId, force: true })
  await t.waitFor(() => assert.equal(engine.removals.length, 1))
  engine.reply = absent
  receipt.resolve({ exitCode: 0 })
  await t.waitFor(() => assert.notEqual(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const row = service.recordOf(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], ['stopped', 255, null])
})

test('RUN-03 无句柄强停时，旧列表探测不能抢在本次移除回执前结算', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.reply = name => inspect(name, running)
  engine.disconnect(255)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const checking = Promise.withResolvers()
  const resume = Promise.withResolvers()
  engine.reply = async name => {
    checking.resolve()
    await resume.promise
    return absent(name)
  }
  const list = service.listReport()
  await checking.promise
  engine.reply = name => inspect(name, running)
  const removal = delayRemoval(engine)
  try {
    await service.stop({ runId, force: true })
    await removal.issued
    engine.reply = absent
    resume.resolve()
    await list
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  } finally { resume.resolve(); removal.finish() }
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stopped'))
  assert.equal(service.recordOf(runId).exitCode, 255)
})

test('RUN-02 无停止证据的失联记录，重试时容器已退出，移除残留不能掩盖崩溃', async t => {
  const { service, engine, runId } = await startCarrier(t)
  engine.disconnect(19)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  engine.reply = name => inspect(name, exited)
  engine.remove = async () => { engine.reply = absent; return { exitCode: 0 } }
  await service.stop({ runId, force: true })
  await t.waitFor(() => assert.notEqual(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const row = service.recordOf(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], ['failed-exit', 19, 'failed-exit'])
  assert.deepEqual(engine.removals, [[...localDockerPrefix, 'rm', id]])
})

test('RUN-02 无句柄强停重试只发一次，放弃后成功回执不得归入下一轮', async t => {
  const { service, engine, runId, request } = await startCarrier(t)
  engine.reply = name => inspect(name, running)
  engine.disconnect(255)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live'))
  const removal = delayRemoval(engine)
  try {
    await Promise.all([service.stop({ runId }), service.stop({ runId })])
    await removal.issued
    await nextTurn()
    assert.equal(engine.removals.length, 1)
    assert.equal((await service.abandon(runId)).ok, true)
    assert.equal(service.recordOf(runId).state, 'failed-exit')
    assert.notEqual((await service.start(request)).runId, runId)
  } finally { removal.finish() }
  engine.reply = absent
  engine.disconnect(23)
  const [replacement] = service.list()
  await t.waitFor(() => assert.equal(service.recordOf(replacement.runId).state, 'failed-exit'))
  const row = service.recordOf(replacement.runId)
  assert.deepEqual([row.runSeq, row.exitCode], [2, 23])
})

test('P1-03 直连 SSH 端点成功表示进程存活，不能套用容器回执', async t => {
  const { service, engine } = await startCarrier(t)
  const target = { type: 'ssh', server: { sshHost: 'mock' } }
  const instance = 'a'.repeat(32)
  engine.reply = () => ({ stdout: '', stderr: '' })
  assert.equal(await service.processes.carrierState({ target, instance }), 'live')
  engine.reply = () => { throw Object.assign(new Error('absent'), { code: 3, stderr: 'dsh-rd: absent' }) }
  assert.equal(await service.processes.carrierState({ target, instance }), 'clean')
})

for (const restart of [false, true]) {
  test(`P1-03 ${restart ? '重启停止段' : '未请求停止时'}客户端退出，容器仍运行则不得确认退出或启动下一代`, async t => {
    const { service, engine, request, launches, runId } = await startCarrier(t)
    engine.reply = name => inspect(name, running)
    engine.remove = async () => { engine.disconnect(); return { exitCode: 0 } }
    if (restart) assert.equal((await service.restart(runId)).ok, true)
    else engine.disconnect()
    await t.waitFor(() => assert.ok(!['running', 'stopping'].includes(service.recordOf(runId).state) || launches.length > 1))
    const record = service.recordOf(runId)
    assert.equal(record.state, 'stop-unconfirmed-live')
    assert.equal(record.restartTransaction, null)
    assert.equal((await service.start(request)).code, ERR.RUN_CONFLICT)
    assert.equal(launches.length, 1)
  })
}

test('P1-03 客户端句柄已失，重试强停仍须按原 ID 移除旧实例并复核消失', async t => {
  const { service, engine, launches, runId } = await lostCarrier(t)
  const removal = [...localDockerPrefix, 'rm', '-f', id]
  assert.deepEqual(engine.removals, [removal])
  let checked
  engine.reply = name => {
    checked = name
    return engine.removals.length > 1 ? absent(name) : inspect(name, running)
  }
  await service.stop({ runId, force: true })
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stopped'))
  assert.deepEqual(engine.removals, [removal, removal])
  assert.equal(checked, launches[0])
})

test('P1-03 客户端退出后失联，恢复时同一容器仍在运行，禁止再次启动', async t => {
  const { service, engine, request, launches, runId } = await lostCarrier(t)
  engine.reply = name => inspect(name, running)
  await service.listReport()
  const result = await service.start(request)
  assert.equal(result.code, ERR.RUN_CONFLICT, JSON.stringify(result))
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  assert.equal(launches.length, 1)
})

test('P1-03 空回执不能确认退出，只有同一实例已退出才可进入清理态', async t => {
  const { service, engine, request, runId } = await lostCarrier(t)
  engine.reply = () => ({ stdout: '[]' })
  await service.listReport()
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  assert.equal((await service.start(request)).code, ERR.RUN_CONFLICT)
  engine.reply = name => inspect(name, exited)
  await service.listReport()
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-cleanup')
  engine.reply = absent
  const row = await service.retryCleanupNow(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], ['stopped', -1, null])
})

test('P1-03 已在清理态也要复核：运行、未知或失联时均不复用，确认仍为退出残留才可重开', async t => {
  const { service, engine, request, launches, runId } = await lostCarrier(t)
  engine.reply = name => inspect(name, exited)
  await service.listReport()
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-cleanup')
  for (const reply of [name => inspect(name, running), () => ({ stdout: '[]' }), null]) {
    engine.reply = reply
    const result = await service.start(request)
    assert.equal(result.code, ERR.RUN_CONFLICT, JSON.stringify(result))
    assert.equal(launches.length, 1)
  }
  engine.reply = name => inspect(name, exited)
  const restarted = await service.start(request)
  assert.equal(restarted.ok, true)
  assert.notEqual(restarted.runId, runId)
  assert.equal(launches.length, 2)
  assert.notEqual(launches[1], launches[0])
})

async function exitedCarrier(t) {
  const fixture = await lostCarrier(t)
  fixture.engine.reply = name => inspect(name, exited)
  await fixture.service.listReport()
  assert.equal(fixture.service.recordOf(fixture.runId).state, 'stop-unconfirmed-cleanup')
  return fixture
}

for (const source of ['运行中', '失联', '唤醒后运行中']) {
  test(`P1-03 复核落盘时同一实例更新为${source}，旧退出证据不得放行`, async t => {
    const { service, request, engine, launches } = await exitedCarrier(t)
    const inspected = []
    engine.reply = name => { inspected.push(name); return inspect(name, exited) }
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    const persist = service.store.persist.bind(service.store)
    t.mock.method(service.store, 'persist', async (...args) => {
      const saved = await persist(...args)
      paused.resolve()
      await release.promise
      return saved
    }, { times: 1 })
    const starting = service.start(request)
    try {
      await paused.promise
      engine.reply = name => {
        inspected.push(name)
        if (source === '失联') throw Object.assign(new Error('offline'), { killed: true })
        return inspect(name, running)
      }
      if (source === '唤醒后运行中') {
        const wakeSaved = Promise.withResolvers()
        t.mock.method(service.store, 'persist', async (...args) => {
          const saved = await persist(...args)
          wakeSaved.resolve()
          return saved
        }, { times: 1 })
        const now = Date.now()
        t.mock.method(Date, 'now', () => now + SLEEP_GAP_MS * 2, { times: 1 })
        service.sleepDetector.tick()
        service.sleepDetector.resync()
        await wakeSaved.promise
      } else await service.listReport()
      assert.deepEqual(inspected, [launches[0], launches[0]])
    } finally { release.resolve() }
    const result = await starting
    assert.equal(result.code, ERR.RUN_CONFLICT, JSON.stringify(result))
    assert.equal(launches.length, 1)
  })
}

test('P1-03 清理重试已确认容器仍运行，启动探针迟到的退出回执不得放行', async t => {
  const { service, request, engine, launches, runId } = await exitedCarrier(t)
  const sampled = Promise.withResolvers()
  const release = Promise.withResolvers()
  const inspected = []
  engine.reply = async name => {
    inspected.push(name)
    const reply = inspect(name, exited)
    sampled.resolve()
    await release.promise
    return reply
  }
  const starting = service.start(request)
  try {
    await sampled.promise
    engine.reply = name => { inspected.push(name); return inspect(name, running) }
    await service.retryCleanupNow(runId)
    assert.deepEqual(inspected, [launches[0], launches[0]])
  } finally { release.resolve() }
  const result = await starting
  assert.equal(result.code, ERR.RUN_CONFLICT, JSON.stringify(result))
  assert.equal(launches.length, 1)
})

test('P1-03 停止退出码为零，清理重试确认原容器消失后保留正常停止和退出码', async t => {
  const { service, engine, runId, launches } = await startCarrier(t)
  const handle = service.processes.handleOf(runId)
  const settled = Promise.withResolvers()
  handle.exitWaiters.add(settled.resolve)
  engine.remove = async () => { engine.disconnect(0); return { exitCode: 0 } }
  engine.reply = name => inspect(name, engine.removals.length ? exited : running)
  const stopped = await service.stop({ runId })
  await settled.promise
  assert.equal(stopped.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP)
  let checked
  engine.reply = name => { checked = name; return absent(name) }
  const record = await service.retryCleanupNow(runId)
  assert.equal(checked, launches[0])
  assert.deepEqual([record.state, record.exitCode], ['stopped', 0])
})

for (const local of [false, true]) {
  test(`P1-03 回灌新容器清理记录后${local ? '已改绑本机' : '仍指向原目标'}，无原绑定须显式放弃才能启动`, async t => {
    const { reopen, request, engine, launches, runId } = await exitedCarrier(t)
    const inspected = []
    engine.reply = name => { inspected.push(name); return inspect(name, exited) }
    const service = await reopen({ local })
    const rejected = await service.start(request)
    assert.equal(rejected.code, ERR.RUN_CONFLICT, JSON.stringify(rejected))
    assert.equal(launches.length, 1)
    assert.deepEqual(inspected, [])
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
    assert.equal((await service.abandon(runId)).ok, true)
    const next = await service.start(request)
    assert.equal(next.ok, true)
    assert.equal(launches.length, 2)
    assert.equal(service.recordOf(next.runId).state, 'running')
  })
}

function delayWriterClose(t, handle) {
  const closed = Promise.withResolvers()
  const release = Promise.withResolvers()
  const settled = Promise.withResolvers()
  handle.exitWaiters.add(settled.resolve)
  const close = handle.writer.close.bind(handle.writer)
  t.mock.method(handle.writer, 'close', async () => {
    await close()
    closed.resolve()
    await release.promise
  })
  return { closed: closed.promise, release: release.resolve, settled: settled.promise }
}

test('P1-03 旧日志关闭回执晚于停止结算和下一代启动，不得终结新进程', async t => {
  const { service, request, engine, launches, runId } = await startCarrier(t)
  const previous = service.processes.handleOf(runId)
  engine.remove = async () => { engine.disconnect(0); return { exitCode: 0 } }
  const writer = delayWriterClose(t, previous)
  engine.reply = name => engine.removals.length === launches.length ? absent(name) : inspect(name, running)
  const stopping = service.stop({ runId })
  let successor
  try {
    await writer.closed
    assert.equal((await stopping).outcome, STOP_OUTCOME.STOPPED)
    const started = await service.start(request)
    assert.equal(started.ok, true)
    assert.notEqual(started.runId, runId)
    successor = started.runId
    assert.equal(launches.length, 2)
    assert.equal(service.recordOf(successor).state, 'running')
  } finally { writer.release() }
  await writer.settled
  assert.equal(service.recordOf(successor).state, 'running')
  assert.equal((await service.stop({ runId: successor })).outcome, STOP_OUTCOME.STOPPED)
  assert.deepEqual(engine.removals.at(-1), [...localDockerPrefix, 'rm', '-f', id])
  assert.notEqual(engine.tags[0], engine.tags[1])
  assert.ok(!JSON.stringify(service.recordOf(successor)).includes(engine.tags[1]))
})

function delayRemoval(engine) {
  const issued = Promise.withResolvers()
  const done = Promise.withResolvers()
  engine.remove = () => { issued.resolve(); return done.promise }
  return { issued: issued.promise, finish: () => done.resolve({ exitCode: 0, signal: null }) }
}

test('P1-03 无句柄重试强停必须先等移除回执，再探测同名容器消失', async t => {
  const { service, engine, launches, runId } = await lostCarrier(t)
  engine.reply = name => inspect(name, running)
  await service.listReport()
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  const removal = delayRemoval(engine)
  let removed = false
  const probes = []
  engine.reply = name => {
    probes.push({ name, removed })
    return removed ? absent(name) : inspect(name, running)
  }
  try {
    const retry = await service.stop({ runId, force: true })
    assert.equal(retry.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE)
    await removal.issued
    await nextTurn()
    assert.deepEqual(probes, [{ name: launches[0], removed: false }], '移除前只核实身份，未收到回执不探测消失')
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  } finally {
    removed = true
    removal.finish()
  }
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stopped'))
  assert.deepEqual(probes, [{ name: launches[0], removed: false }, { name: launches[0], removed: true }])
})

test('P1-03 正常退出的容器冷启动后清理，必须删掉原容器日志文件', async t => {
  const { service, engine, request, runId, reopen } = await startCarrier(t)
  const file = service.logPathOf(service.recordOf(runId))
  assert.ok(file.startsWith(join(request.workspace, 'logs') + sep))
  engine.reply = absent
  engine.stdout.write('保留的容器日志')
  engine.disconnect(0)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'exited'))
  const fresh = await reopen({ local: true })
  assert.match(await readFile(file, 'utf8'), /保留的容器日志/)
  assert.equal((await fresh.clear(runId)).ok, true)
  assert.equal(fresh.recordOf(runId), null)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('P1-03 无句柄重试移除符合宿主契约，提供工作目录且有界收集或消费两路输出', async t => {
  const { service, engine, runId, launches } = await lostCarrier(t)
  const issued = Promise.withResolvers()
  const pipes = []
  engine.spawnRemoval = spec => {
    issued.resolve(spec)
    const done = Promise.resolve({ exitCode: 0, signal: null })
    const child = { done, collected: {}, terminate() {}, waitForExit: async () => true }
    for (const stream of ['stdout', 'stderr']) {
      const mode = spec.stdio[stream]
      if (mode === 'pipe') {
        const pipe = new PassThrough()
        child[stream] = pipe
        pipes.push(pipe)
        pipe.end('output')
      } else if (Number.isSafeInteger(mode?.maxBytes) && mode.maxBytes > 0) {
        child.collected[stream] = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
      } else throw new TypeError(`无效的输出模式: ${stream}`)
    }
    if (typeof spec.cwd !== 'string' || !spec.cwd) throw new TypeError('缺少工作目录')
    return child
  }
  engine.reply = name => engine.removals.length > 1 ? absent(name) : inspect(name, running)
  await service.stop({ runId, force: true })
  const { argv, cwd, stdio } = await issued.promise
  assert.deepEqual(argv, [...localDockerPrefix, 'rm', '-f', id])
  const bounded = mode => mode === 'pipe' || (Number.isSafeInteger(mode?.maxBytes) && mode.maxBytes > 0)
  assert.deepEqual({ cwd: typeof cwd, stdin: stdio.stdin, stdout: bounded(stdio.stdout), stderr: bounded(stdio.stderr) },
    { cwd: 'string', stdin: 'ignore', stdout: true, stderr: true })
  assert.ok(cwd.length > 0)
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stopped'))
  for (const pipe of pipes) assert.equal(pipe.readableEnded, true, '选择管道就必须读完')
})

test('P1-03 普通停止时主进程先于移除命令退出，旧日志关闭尚未完成也要使用真实退出码', async t => {
  const { service, engine, runId } = await startCarrier(t)
  const writer = delayWriterClose(t, service.processes.handleOf(runId))
  const removal = delayRemoval(engine)
  engine.reply = name => engine.removals.length ? absent(name) : inspect(name, running)
  const stopping = service.stop({ runId })
  try {
    await removal.issued
    engine.disconnect(0)
    await writer.closed
    removal.finish()
    const result = await stopping
    const record = service.recordOf(runId)
    assert.deepEqual([result.outcome, record.state, record.exitCode], [STOP_OUTCOME.STOPPED, 'stopped', 0])
  } finally {
    writer.release()
    await writer.settled
  }
  const record = service.recordOf(runId)
  assert.deepEqual([record.state, record.exitCode], ['stopped', 0])
})

test('P1-02 取消重启后旧强停迟到，新一轮清空前失败沿用旧日志代次也不能写入旧历史', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-carrier-'))
  const dataDir = join(workspace, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const saved = await settingsStore.upsertTargets([{ type: 'docker-local', image: 'alpine' }])
  assert.equal(saved.ok, true)
  const config = { configId: 'carrier', label: '容器', command: 'serve', targetId: saved.targetIds[0], options: { cwd: '/work' } }
  const request = { configId: config.configId, workspace }
  const exit = Promise.withResolvers()
  const engine = { remove: () => Promise.resolve({ exitCode: 0, signal: null }) }
  let launches = 0
  const service = createService({
    dataDir, settingsStore, containerLogHostDir: join(workspace, 'logs'),
    loadWorkspace: async () => ({ ok: true, configs: [{ ...config }], groups: [] }),
    spawnProcess({ argv }) {
      const [command, subcommand] = localDockerArgs(argv)
      if (command === 'image' && subcommand === 'inspect') return { done: Promise.resolve({ exitCode: 0 }) }
      if (command === 'rm') return { done: engine.remove() }
      assert.equal(command, 'run')
      engine.tag = argv[argv.indexOf('--label') + 1]?.split('=')[1]
      launches++
      return { done: exit.promise, terminate() {}, waitForExit: async () => { await exit.promise; return true } }
    },
    async inspectCarrier(file, args) {
      const name = localDockerInspectName(file, args)
      return engine.exited ? absent(name) : inspect(name, running, { Config: { Labels: { [label]: engine.tag } } })
    },
  })
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    try { await service.shutdown() }
    finally { await rm(workspace, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await service.init()
  const started = await service.start(request)
  assert.equal(started.ok, true)
  const { runId } = started
  assert.equal((await service.restart(runId)).restartTransaction, 'stopping')
  const removal = delayRemoval(engine)
  const stopping = service.stop({ runId, force: true })
  try {
    await removal.issued
    engine.exited = true
    exit.resolve({ exitCode: 0, signal: null })
    await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stopped'))
    const next = await service.start({ ...request, onAccepted: () => { config.command = '' } })
    assert.equal(next.ok, true)
    assert.notEqual(next.runId, runId)
    const failed = service.recordOf(next.runId)
    assert.deepEqual([failed.state, failed.runSeq, failed.failureDetail, failed.history], ['failed-beforeRun', 1, 'command-missing', null])
  } finally { removal.finish() }
  const result = await stopping
  const current = service.store.byConfigId(request.configId, request.workspace)
  assert.deepEqual([result.outcome, current.state, current.runSeq, current.history], [STOP_OUTCOME.ALREADY_STOPPED, 'failed-beforeRun', 1, null])
  assert.equal(launches, 1)
})

test('P1-02 取消重启后强停确认已退出但容器残留，清理未确认回执必须说明重启已取消', async t => {
  const { service, engine, launches, runId } = await startCarrier(t)
  const handle = service.processes.handleOf(runId)
  handle.child.terminate = () => {}
  assert.equal((await service.restart(runId)).restartTransaction, 'stopping')
  engine.reply = name => inspect(name, exited)
  handle.child.terminate = () => engine.disconnect(0)
  const result = await service.stop({ runId, force: true })
  const record = service.recordOf(runId)
  assert.equal(result.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP)
  assert.equal(record.state, 'stop-unconfirmed-cleanup')
  assert.equal(record.restartTransaction, null)
  assert.equal(launches.length, 1)
  assert.equal(result.reason, 'restart-cancelled')
})
