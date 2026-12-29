import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { localDockerArgs } from './helpers/local-docker.mjs'

const limits = { timeout: 10_000 }

function managedChild() {
  const exit = Promise.withResolvers()
  return {
    done: exit.promise,
    terminate: () => exit.resolve({ exitCode: 0 }),
    waitForExit: () => exit.promise.then(() => true),
  }
}

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rd-fix-life-'))
  const workspace = join(root, 'ws')
  const dataDir = join(root, 'data')
  await mkdir(workspace)
  const configs = ['a', 'b'].map(configId => ({ configId, label: configId, command: `run-${configId}` }))
  const settingsStore = createSettingsStore({ dataDir })
  const children = []
  const services = []
  const open = async () => {
    const service = createService({
      settingsStore, dataDir, containerLogHostDir: join(root, 'logs'),
      loadWorkspace: async () => ({ ok: true, configs }),
      ...overrides,
      spawnProcess(spec) {
        const child = overrides.spawnProcess?.(spec) ?? managedChild()
        children.push(child)
        return child
      },
    })
    services.push(service)
    await service.init()
    return service
  }
  // 未确认探测的计时器不持有事件循环，夹具代替常驻宿主等待回执。
  const keepAlive = setTimeout(() => {}, limits.timeout)
  t.after(async () => {
    clearTimeout(keepAlive)
    for (const child of children) child.terminate?.()
    for (const service of services) {
      await service.shutdown()
      await service.store.drainPersist()
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const service = await open()
  const start = (configId = 'a', waitForLaunch = true) => service.start({ workspace, configId, waitForLaunch })
  const act = (action, runId, args) => service.runAction(action, { runId, ...args }, { workspace, workspaceScoped: true })
  return { service, workspace, start, children, open, configs, settingsStore, act }
}

for (const restarting of [false, true]) {
  test(`闭环04 ${restarting ? '重启后继' : '普通启动'}已拉起但运行态未写入，冷恢复仍阻止重入`, limits, async t => {
    const launched = Promise.withResolvers()
    let freeze = !restarting
    const { service, start, open, children, workspace } = await fixture(t, {
      spawnProcess() {
        if (freeze) {
          service.store.closeWrites()
          launched.resolve()
        }
      },
    })
    const first = await start()
    freeze = true
    const { runId } = restarting ? await service.restart(first.runId) : first
    await launched.promise
    await service.store.drainPersist()
    const cold = await open()
    const recovered = await cold.runAction('run.recover', { runId }, { workspace })
    assert.equal(recovered.state, 'stop-unconfirmed-live')
    assert.equal((await cold.start({ workspace, configId: 'a' })).code, 'run/conflict')
    assert.equal(children.length, restarting ? 2 : 1)
    assert.equal((await cold.abandon(runId)).ok, true)
    assert.equal((await cold.start({ workspace, configId: 'a' })).ok, true)
  })
}

test('闭环04 按编号从磁盘接回未知实例时也不能丢弃可能已执行的记录', limits, async t => {
  const { service, open, start, workspace } = await fixture(t, { spawnProcess() { service.store.closeWrites() } })
  const observer = await open()
  const { runId } = await start()
  const recovered = await observer.runAction('run.recover', { runId }, { workspace })
  assert.equal(recovered.state, 'stop-unconfirmed-live')
  assert.equal((await observer.start({ workspace, configId: 'a' })).code, 'run/conflict')
})

test('闭环04 查找期间尚未进入拉起闸门，中断后不留下虚假的未确认记录', limits, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { service, open, start, children } = await fixture(t, {
    resolveExecutable() {
      service.store.closeWrites()
      entered.resolve()
      return release.promise
    },
  })
  const { runId } = await start('a', false)
  await entered.promise
  try {
    const cold = await open()
    assert.equal(cold.recordOf(runId), null)
    await service.stop({ runId })
  } finally { release.resolve() }
  assert.equal(children.length, 0)
})

test('闭环04 查找后最后一次持久化失败，不得调用进程通道', limits, async t => {
  const { service, start, children } = await fixture(t, { resolveExecutable() { service.store.closeWrites() } })
  const { runId } = await start()
  assert.equal(service.recordOf(runId), null)
  assert.equal(children.length, 0)
})

for (const abandon of [true, false]) {
  test(`闭环05 前置容器复查返回时${abandon ? '已放弃不再移除' : '仍持有可移除原容器'}`, limits, async t => {
    const release = Promise.withResolvers()
    const checking = Promise.withResolvers()
    const removals = []
    const id = 'a'.repeat(64)
    let name, tag, probes = 0
    const { service, configs, settingsStore, start } = await fixture(t, {
      spawnProcess({ argv }) {
        const [command] = localDockerArgs(argv)
        if (command === 'run') {
          name = argv[argv.indexOf('--name') + 1]
          tag = argv[argv.indexOf('--label') + 1].split('=')[1]
        }
        if (command === 'rm') removals.push(argv.at(-1))
        return { done: Promise.resolve({ exitCode: command === 'run' ? 1 : 0 }), terminate() {}, waitForExit: async () => true }
      },
      async inspectCarrier() {
        if (++probes === 2) { checking.resolve(); await release.promise }
        return { stdout: JSON.stringify([{ Name: `/${name}`, Id: id, Config: { Labels: { 'dsh.run-dashboard.launch': tag } }, State: { Running: true, Status: 'running' } }]) }
      },
    })
    const saved = await settingsStore.upsertTargets([{ type: 'docker-local', image: 'alpine' }])
    configs[0].targetId = saved.targetIds[0]
    configs[0].hooks = [{ kind: 'script', command: 'setup' }]
    const { runId } = await start()
    await checking.promise
    try {
      assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
      if (abandon) assert.equal((await service.abandon(runId)).ok, true)
    } finally { release.resolve() }
    await nextTurn()
    assert.deepEqual(removals, abandon ? [] : [id])
  })
}

for (const order of ['取消先到', '发信失败先到', '取消后发信成功']) {
  test(`闭环06 ${order}，旧实例可继续处理，不返回作废的后继号`, limits, async t => {
    const { service, start, children } = await fixture(t)
    const { runId } = await start()
    const sent = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const handle = service.processes.handleOf(runId)
    handle.stopCarrier = () => { sent.resolve(); return gate.promise }
    const restart = service.restart(runId)
    await sent.promise
    const cancel = () => service.restart(runId, { panelCancel: true })
    if (order !== '发信失败先到') assert.equal((await cancel()).reason, 'restart-cancelled')
    if (order === '取消后发信成功') gate.resolve(true)
    else gate.reject(new Error('发信失败'))
    const result = await restart
    if (order === '发信失败先到') assert.equal((await cancel()).ok, false)
    assert.equal(result.ok, false)
    assert.equal(result.runId, undefined)
    assert.equal(service.recordOf(runId).state, order === '取消后发信成功' ? 'stopping' : 'stop-unconfirmed-live')
    const terminal = once(service.events, 'terminal')
    handle.stopCarrier = null
    await service.stop({ runId, force: true })
    await terminal
    assert.equal(service.recordOf(runId).state, 'stopped')
    assert.equal(children.length, 1)
  })
}

for (const restarting of [false, true]) {
  test(`闭环07 ${restarting ? '重启后继' : '普通启动'}查找不返回时取消，下一条照常启动，迟到结果不拉起`, limits, async t => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    let hold = !restarting
    const { service, start, children } = await fixture(t, {
      resolveExecutable(file, env, signal) {
        if (!hold) return
        hold = false
        entered.resolve(signal)
        return release.promise
      },
    })
    const first = await start('a', restarting)
    if (restarting) hold = true
    const { runId } = restarting ? await service.restart(first.runId) : first
    const signal = await entered.promise
    try {
      assert.equal((await service.stop({ runId })).outcome, 'cancelled')
      assert.equal(signal?.aborted, true)
      const second = await start('b')
      assert.equal(service.recordOf(second.runId).state, 'running')
    } finally { release.resolve() }
    await nextTurn()
    assert.equal(service.recordOf(runId), null)
    assert.equal(children.length, restarting ? 2 : 1)
  })
}

test('闭环07 定位期限到达时宿主即使忽略信号，也会落失败并释放调度循环', limits, async t => {
  const deadline = new AbortController()
  const { service, start, children } = await fixture(t, {
    resolveExecutable() {
      if (deadline.signal.aborted) return
      deadline.abort()
      return new Promise(() => {})
    },
  })
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const { runId } = await start()
  timeout.mock.restore()
  const first = service.recordOf(runId)
  assert.equal(first.state, 'failed-spawn')
  assert.match(first.failureDetail, /超时/)
  const second = await start('b')
  assert.equal(service.recordOf(second.runId).state, 'running')
  assert.equal(children.length, 1)
})

for (const [kind, phase] of [['script', 'beforeRun'], ['build', 'build']]) {
  test(`闭环08 ${phase} 步骤迟到退出，只结算准备失败，主命令等待不匹配`, limits, async t => {
    let cleared = false
    const { service, configs, children, start, act } = await fixture(t, {
      spawnProcess() {
        const stdout = new PassThrough()
        stdout.end('PRE_ONLY_READY\n')
        return { stdout, done: Promise.resolve({ exitCode: 0 }), terminate() {}, waitForExit: async () => cleared }
      },
    })
    configs[0].hooks = [{ kind, command: 'setup' }]
    const { runId } = await start()
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
    cleared = true
    const recovered = await act('run.recover', runId)
    assert.equal(recovered.state, `failed-${phase}`)
    assert.equal(service.recordOf(runId).failureStage, phase)
    assert.equal(children.length, 1)
    assert.ok((await service.readLog({ runId })).lines.some(line => line.text.includes('PRE_ONLY_READY')))
    for (const args of [{ until: 'exit' }, { until: 'log', q: 'PRE_ONLY_READY' }]) {
      const wait = await act('wait', runId, args)
      assert.deepEqual([wait.matched, wait.reason], [false, 'ended'])
    }
  })
}
