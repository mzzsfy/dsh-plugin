import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import ssh2 from 'ssh2'
import { createService } from '../src/lib/service.mjs'
import { SLEEP_GAP_MS } from '../src/lib/clock.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { serverIdOf } from '../src/lib/docker-servers.mjs'
import { sshHostControl, sshHostProbe } from '../src/lib/ssh-host.mjs'
import { localDockerPrefix } from './helpers/local-docker.mjs'

const type = process.platform === 'win32' ? 'wslc' : 'docker-local'
const prefix = type === 'wslc' ? ['wslc'] : localDockerPrefix
const id = 'a'.repeat(64)
const missing = name => { throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such container: ${name}` }) }

async function fixture(t, { hook, exitCode } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-stop-carrier-'))
  const settingsStore = createSettingsStore({ dataDir: workspace })
  const saved = await settingsStore.upsertTargets([{ type, image: 'alpine' }])
  assert.equal(saved.ok, true)
  const config = { configId: 'site', label: '站点', command: 'serve', targetId: saved.targetIds[0], options: { cwd: '/work' } }
  if (hook) config.hooks = [{ kind: 'script', command: 'prepare' }]
  const request = { configId: config.configId, workspace }
  const engine = { probes: [], launches: [], removals: [], inspect: missing }
  const service = createService({ dataDir: workspace, settingsStore, containerLogHostDir: join(workspace, 'containers'),
    loadWorkspace: async () => ({ ok: true, configs: [config], groups: [] }),
    spawnProcess({ argv }) {
      assert.deepEqual(argv.slice(0, prefix.length), prefix)
      const args = argv.slice(prefix.length)
      if (args[0] === 'image') return { done: Promise.resolve({ exitCode: 0 }) }
      if (args[0] === 'rm') {
        engine.removals.push(args)
        return { done: engine.remove?.() ?? Promise.resolve({ exitCode: 0 }) }
      }
      assert.equal(args[0], 'run')
      const name = args[args.indexOf('--name') + 1]
      const tag = args[args.indexOf('--label') + 1].split('=')[1]
      engine.launches.push({ name, tag })
      const done = Promise.withResolvers()
      engine.finish = code => done.resolve({ exitCode: code })
      if (hook) engine.finish(exitCode)
      return { done: done.promise, terminate: () => engine.finish(1), waitForExit: async () => { await done.promise; return true } }
    },
    async inspectCarrier(file, args) {
      const name = args.at(-1)
      engine.probes.push([file, ...args])
      return engine.inspect(name, engine.probes.length)
    },
  })
  t.after(async () => {
    engine.finish?.(1)
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  function inspect(running, containerId = id) {
    const { name, tag } = engine.launches[0]
    return { stdout: JSON.stringify([{ Name: `/${name}`, Id: containerId, Config: { Labels: { 'dsh.run-dashboard.launch': tag } },
      State: { Running: running, Status: running ? 'running' : 'exited' } }]) }
  }
  async function start() {
    const result = await service.start(request)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.runId
  }
  return { request, service, engine, config, start, inspect }
}

for (const [exitCode, status] of [[1, 'live'], [125, 'unknown'], [1, 'missing']]) {
  test(`前置 script 客户端退出 ${exitCode}、本机范围已空，原步骤容器 ${status} 时按承载核实`, async t => {
    const { request, service, engine, config, start, inspect } = await fixture(t, { hook: true, exitCode })
    if (status === 'live') engine.inspect = () => inspect(true)
    if (status === 'unknown') engine.inspect = () => { throw new Error('offline') }
    const runId = await start()
    const expected = status === 'missing' ? 'failed-beforeRun' : 'stop-unconfirmed-live'
    assert.equal(service.recordOf(runId).state, expected)
    assert.equal(engine.launches.length, 1)
    if (status !== 'missing') {
      config.targetId = null
      config.options.cwd = request.workspace
      assert.equal((await service.start(request)).code, 'run/conflict')
      assert.equal(service.recordOf(runId).state, expected)
    }
    assert.ok(engine.probes.length)
    for (const argv of engine.probes) assert.deepEqual(argv, [...prefix, 'inspect', engine.launches[0].name])
    if (status === 'live') assert.deepEqual(engine.removals, [['rm', '-f', id]])
    else assert.deepEqual(engine.removals, [])
    if (status !== 'missing') {
      engine.inspect = missing
      const recovered = await service.runAction('run.recover', { runId }, { workspace: request.workspace, workspaceScoped: true })
      assert.deepEqual([recovered.outcome, recovered.state], ['settled', 'failed-beforeRun'])
      assert.deepEqual(engine.probes.at(-1), [...prefix, 'inspect', engine.launches[0].name])
    }
  })
}

test('刚启动即停止：较新探测已发布 live，迟到的同名缺失不能结算或放行重跑', { timeout: 5000 }, async t => {
  const { request, service, engine, start, inspect } = await fixture(t)
  const runId = await start()
  const live = Promise.withResolvers()
  const release = Promise.withResolvers()
  service.events.on('record-changed', changed => {
    if (changed === runId && service.recordOf(runId).state === 'stop-unconfirmed-live') live.resolve()
  })
  engine.inspect = async (name, index) => {
    if (index === 1) return missing(name)
    if (index === 2) { await release.promise; return missing(name) }
    return inspect(true)
  }
  const stopping = service.stop({ runId })
  try {
    await live.promise
    assert.equal(engine.probes.length, 3)
  } finally { release.resolve() }
  const result = await stopping
  assert.deepEqual([result.outcome, result.state], ['stopUnconfirmedLive', 'stop-unconfirmed-live'])
  assert.equal((await service.start(request)).code, 'run/conflict')
  assert.equal(engine.launches.length, 1)
  assert.deepEqual(engine.removals, [])
})

test('唤醒补探测不能夺走重启旧实例的退出回调', { timeout: 8000 }, async t => {
  const { service, engine, start, inspect } = await fixture(t)
  const runId = await start()
  const handle = service.processes.handleOf(runId)
  const checking = Promise.withResolvers(), release = Promise.withResolvers()
  engine.inspect = async (name, index) => {
    if (index === 1) return inspect(true)
    if (index === 2) { checking.resolve(); await release.promise }
    return missing(name)
  }
  const restart = await service.restart(runId)
  assert.ok(restart.ok)
  engine.finish(143)
  await checking.promise
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + SLEEP_GAP_MS * 2, { times: 1 })
  service.sleepDetector.tick()
  service.sleepDetector.resync()
  await nextTurn()
  release.resolve()
  await handle.finishing
  assert.equal(service.recordOf(runId), null)
  assert.ok(service.recordOf(restart.runId))
  await t.waitFor(() => assert.equal(engine.launches.length, 2))
})

test('停止等待退出期间已发布 live，不能返回 alreadyStopped', async t => {
  const { service, engine, start, inspect } = await fixture(t)
  const runId = await start()
  engine.inspect = (name, index) => index === 1 ? missing(name) : inspect(true)
  const live = Promise.withResolvers()
  service.events.on('record-changed', changed => {
    if (changed === runId && service.recordOf(runId).state === 'stop-unconfirmed-live') live.resolve()
  })
  const probe = service.processes.probeExit
  t.mock.method(service.processes, 'probeExit', async (...args) => {
    const result = await probe(...args)
    if (result.state === 'exited') await live.promise
    return result
  })
  const result = await service.stop({ runId })
  assert.deepEqual([result.outcome, result.state], ['stopUnconfirmedLive', 'stop-unconfirmed-live'])
})

for (const after of ['missing', 'live', 'replacement', 'unknown']) {
  test(`重试清理只普通删除已核实的原容器，移除后 ${after} 必须再次确认`, async t => {
    const { service, engine, start, inspect } = await fixture(t)
    const runId = await start()
    engine.inspect = () => inspect(false)
    engine.finish(23)
    await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-cleanup'))
    engine.inspect = name => {
      if (!engine.removals.length) return inspect(false)
      if (after === 'missing') return missing(name)
      if (after === 'unknown') throw new Error('offline')
      return after === 'live' ? inspect(true) : inspect(false, 'b'.repeat(64))
    }
    const row = await service.retryCleanupNow(runId)
    assert.deepEqual(engine.removals, [['rm', id]])
    assert.equal(engine.probes.length, 3)
    assert.equal(row.state, after === 'missing' ? 'failed-exit' : 'stop-unconfirmed-cleanup')
    if (after === 'missing') assert.equal(row.exitCode, 23)
  })
}

async function sshFixture(t, hook = false) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-stop-ssh-'))
  const server = { name: 'test', transport: 'ssh', auth: 'password', asEnvironment: true, sshHost: 'example.invalid', username: 'test', port: 22 }
  const targetId = serverIdOf(server)
  const cwd = '/srv/site'
  const config = { configId: 'site', label: '站点', command: 'serve-ssh', targetId, options: { cwd } }
  if (hook) config.hooks = [{ kind: 'script', command: 'prepare-ssh' }]
  const sent = Promise.withResolvers()
  const control = Promise.withResolvers()
  const inspected = []
  let active, instance
  t.mock.method(ssh2.Client.prototype, 'connect', function () { queueMicrotask(() => this.emit('ready')) })
  t.mock.method(ssh2.Client.prototype, 'destroy', () => {})
  t.mock.method(ssh2.Client.prototype, 'exec', function (line, callback) {
    const channel = new Duplex({ autoDestroy: false, read() {}, write(_bytes, _enc, done) { done() } })
    channel.stderr = new PassThrough()
    callback(null, channel)
    const finish = code => { channel.push(null); channel.stderr.end(); channel.emit('close', code) }
    if (line === sshHostProbe(cwd)) { channel.push('ready\n'); finish(0) }
    else if (line.includes('prepare-ssh')) finish(125)
    else if (line.includes('serve-ssh')) {
      instance = line.match(/'([a-f0-9]{32})'/)[1]
      active = finish
    } else if (line === sshHostControl(instance, 'kill')) {
      active(137)
      sent.resolve()
      void control.promise.then(() => finish(0))
    } else {
      inspected.push(line)
      channel.stderr.write('dsh-rd: absent\n')
      finish(3)
    }
  })
  const service = createService({ dataDir: workspace, settingsStore: { read: async () => ({ ok: true, settings: { dockerServers: [server], targets: [], sdks: [] } }) },
    loadWorkspace: async () => ({ ok: true, configs: [config], groups: [] }), spawnProcess: () => assert.fail('不得回落本机') })
  t.after(async () => {
    control.resolve()
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const result = await service.start({ workspace, configId: config.configId })
  assert.equal(result.ok, true, JSON.stringify(result))
  const { runId } = result
  if (!hook) await t.waitFor(() => assert.ok(active))
  return { runId, service, sent, control, instance, inspected }
}

test('SSH 主机前置命令的非零退出码只表示命令失败，不套用容器探测和删除', async t => {
  const { runId, service, inspected } = await sshFixture(t, true)
  assert.equal(service.recordOf(runId).state, 'failed-beforeRun')
  assert.deepEqual(inspected, [])
})

test('SSH 强停：主命令先退出，控制受理后探测原实例消失，不应立即误报超时', async t => {
  const { runId, service, sent, control, instance, inspected } = await sshFixture(t)
  const stopping = service.stop({ runId, force: true })
  try {
    await sent.promise
    await t.waitFor(() => assert.equal(service.processes.handleOf(runId), null))
    await nextTurn()
    assert.deepEqual(inspected, [])
  } finally { control.resolve() }
  const reply = await stopping
  assert.deepEqual([reply.outcome, reply.state, service.recordOf(runId).exitCode], ['stopped', 'stopped', 137])
  assert.deepEqual(inspected, [sshHostControl(instance, 'inspect')])
  assert.doesNotMatch(service.recordOf(runId).history ?? '', /超时/)
})
