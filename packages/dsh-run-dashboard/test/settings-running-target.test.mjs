// ACC-SETTINGS-04:修改目标不影响已运行实例(第 10 节《全局设置》L729 第 4 项)。
//
// Given 一个配置绑定目标并在真实子进程里运行中,When 通过设置面修改目标(改名、删除重建、删除、改绑定与参数),
// Then 已运行实例不受影响(状态、代次、日志产出、读取、停止照常),修改本身按各自口径生效:
//   - 改名/同参重建:同一个目标 ID,运行实例无感;
//   - 删除:新一轮启动按 target/unavailable(target-deleted) 拒绝,停止走启动时冻结的目标照常落终态;
//   - 改绑定与参数:新一轮启动执行新目标的参数,运行中的旧实例不被牵连。
//
// 三条场景都走 createService 全链路:真实拉起进程、真实写日志文件、真实停止,只把 wslc 承载
// 换成本机 node(container-log-dir.test.mjs 同款做法),不真起容器。
// 这是既有行为锁定(特征测试):断言已按可证伪性检查过——每条 Then 都对应一种能想到的实现回归。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { ERR, STOP_OUTCOME, createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

// 等待节奏:探测循环的步长与上限,给足余量,别把并发下的慢当成失败
const TICK_MS = 20
const TICK_LIMIT = 250
// 停止阶梯的测试时长:远短于生产值,断言窗口内完成
const STOP_TIMINGS = { gracefulMs: 100, forceMs: 500 }
// 常驻实例写日志的间隔与寿命:寿命远超断言窗口,终局由停止或收尾负责
const LOG_INTERVAL_MS = 100
const RESIDENT_LIFETIME_MS = 60 * 1000
// 参数镜像脚本的退出节奏与新目标那份脚本的可区分退出码
const QUICK_EXIT_MS = 300
const PARAM_EXIT_B = 7

// 目标参数:类型与镜像名固定;工作目录是容器内路径,「参数被修改」就改它。
// 容器语义:工作区挂载进容器、目标 cwd 是镜像内路径,所以两套目标看到的是
// 同一个挂载目录下的同名脚本、不同内容——目标参数不同,实例行为就不同。
const TARGET_TYPE = 'wslc'
const TARGET_IMAGE = 'node:24-alpine'
// wsl 系目标只在 Windows 宿主可用(产品按平台判 platform-unsupported);非 win32 上整组流程无法成立
const WSL_ONLY_SKIP = process.platform === 'win32' ? false : 'wsl 目标只在 Windows 宿主可用'
const TARGET_IMAGE_B = 'node:22-alpine'
const CONTAINER_WORK_A = '/acc04/a'
const CONTAINER_WORK_B = '/acc04/b'

// 常驻写出器:每间隔写一行,不主动退出
const RESIDENT_WRITER = [
  'const line = () => process.stdout.write("acc04-alive" + String.fromCharCode(10))',
  'line()',
  `setInterval(line, ${LOG_INTERVAL_MS})`,
  `setTimeout(() => {}, ${RESIDENT_LIFETIME_MS})`,
  '',
].join(String.fromCharCode(10))
// 参数镜像写出器:写一行后按参数退出,退出码就是「执行的是哪套目标参数」的观测点
const mirrorWriterOf = (exitCode) => [
  'process.stdout.write("acc04-mirror" + String.fromCharCode(10))',
  `setTimeout(() => process.exit(${exitCode}), ${QUICK_EXIT_MS})`,
  '',
].join(String.fromCharCode(10))

// 容器内路径 → 宿主镜像目录:承载替换按目标参数里 -w 携带的容器路径找宿主脚本
const hostMountOf = (containerWork, mountRoot) => join(mountRoot, containerWork.split('/').filter((part) => part !== '').join('/'))

const posixOf = (value) => value.split('\\').join('/')

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

const waitRunning = async (service, runId) => {
  for (let i = 0; i < TICK_LIMIT; i += 1) {
    const state = service.recordOf(runId)?.state
    if (state === 'running' || (state ?? '').startsWith('failed')) return state
    await delay(TICK_MS)
  }
  return null
}

const waitTerminal = async (service, runId) => {
  for (let i = 0; i < TICK_LIMIT; i += 1) {
    const state = service.recordOf(runId)?.state
    if (['exited', 'stopped', 'failed-beforeRun', 'failed-spawn', 'failed-exit'].includes(state) === true) return state
    await delay(TICK_MS)
  }
  return null
}

// 写入位置越过 previous:实例还在产出日志的观测点(窗口记录的是这一代写入的绝对位置)
const waitWrittenBeyond = async (service, runId, previous) => {
  for (let i = 0; i < TICK_LIMIT; i += 1) {
    const record = service.recordOf(runId)
    const written = record === null ? 0 : service.windowOf(record).writtenPos
    if (written > previous) return written
    await delay(TICK_MS)
  }
  return previous
}

/**
 * 一个带真实子进程的 service:配置 c-acc04 绑定 wslc 目标 A(工作目录 /acc04/a,常驻写出器)。
 * 承载替换把 wslc run 换成本机 node 跑「目标参数里容器路径对应的宿主脚本」——
 * 目标参数不同,实例执行的行为就不同。binding.targetId 是配置当前引用的目标,场景里可以改。
 */
const withFixture = async (fn, inspectCarrier) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acc04-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const hostDir = join(dir, 'host-logs')
  const mountRoot = join(dir, 'mount')
  const mirrorA = hostMountOf(CONTAINER_WORK_A, mountRoot)
  const mirrorB = hostMountOf(CONTAINER_WORK_B, mountRoot)
  await mkdir(mirrorA, { recursive: true })
  await mkdir(mirrorB, { recursive: true })
  // 工作区目录必须真实存在:它是实例的 cwd,spawn 对不存在的 cwd 直接 ENOENT
  await mkdir(workspace, { recursive: true })
  await writeFile(join(mirrorA, 'writer.mjs'), RESIDENT_WRITER)
  await writeFile(join(mirrorB, 'writer.mjs'), mirrorWriterOf(PARAM_EXIT_B))
  const settingsStore = createSettingsStore({ dataDir })
  const first = await settingsStore.upsertTargets([{ type: TARGET_TYPE, image: TARGET_IMAGE }])
  assert.equal(first.ok, true, JSON.stringify(first))
  const binding = { targetId: first.targetIds[0] }
  // 配置每次读取都按当前绑定重建:场景改写 binding.targetId 就等于在账本上改了绑定
  const configs = () => [
    {
      configId: 'c-acc04',
      label: '常驻任务',
      targetId: binding.targetId,
      command: 'node',
      args: ['writer.mjs'],
      options: { cwd: CONTAINER_WORK_A, env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
    {
      // 只用来验证「目标被删后新一轮启动被拒」:启动被拒在拉起之前,不会真的跑它
      configId: 'c-acc04-reject',
      label: '拒绝用任务',
      targetId: binding.targetId,
      command: 'node',
      args: ['-e', 'setInterval(() => {}, 1000)'],
      options: { cwd: CONTAINER_WORK_A, env: {} },
      order: 1,
      group: null,
      hidden: false,
    },
  ]
  let container
  const fake = createFakeSubprocess({
    transform: (spec) => {
      if (spec.argv[1] === 'rm') {
        assert.equal(spec.argv.at(-1), container.Id)
        container.State = { Running: false, Status: 'exited' }
        return { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
      }
      // run:按目标参数的容器工作目录找到宿主挂载目录里的同名脚本
      const cwdIndex = spec.argv.indexOf('-w')
      const containerWork = cwdIndex >= 0 ? spec.argv[cwdIndex + 1] : CONTAINER_WORK_A
      const image = cwdIndex >= 0 ? spec.argv[cwdIndex + 2] : TARGET_IMAGE
      const [label, tag] = spec.argv[spec.argv.indexOf('--label') + 1].split('=')
      container = { Id: 'a'.repeat(64), Name: `/${spec.argv[spec.argv.indexOf('--name') + 1]}`,
        Config: { Labels: { [label]: tag } }, State: { Running: true, Status: 'running' } }
      const script = join(hostMountOf(image === TARGET_IMAGE_B ? CONTAINER_WORK_B : containerWork, mountRoot), 'writer.mjs')
      return { ...spec, argv: [process.execPath, script] }
    },
  })
  const service = createService({
    dataDir,
    async inspectCarrier(file, args) {
      assert.deepEqual([file, ...args], ['wslc', 'inspect', args.at(-1)])
      if (container?.State.Running) return { stdout: JSON.stringify([container]) }
      if (inspectCarrier) return inspectCarrier(file, args, container)
      throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such object: ${args.at(-1)}` })
    },
    spawnProcess(spec) {
      assert.equal(spec.argv[0], 'wslc')
      if (spec.argv[1] === 'image' && spec.argv[2] === 'inspect') return { done: Promise.resolve({ exitCode: 0 }) }
      assert.ok(['run', 'rm'].includes(spec.argv[1]))
      const child = fake.spawn(spec)
      if (spec.argv[1] === 'run') {
        const active = container
        active.terminate = child.terminate
        child.done.then(() => { active.State = { Running: false, Status: 'exited' } })
      } else if (spec.argv[1] === 'rm') container.terminate()
      return child
    },
    loadWorkspace: async () => {
      await binding.beforeRead?.()
      return { ok: true, configs: configs(), groups: [] }
    },
    settingsStore,
    timings: () => STOP_TIMINGS,
    containerLogHostDir: hostDir,
  })
  try {
    await service.init()
    return await fn({ service, settingsStore, workspace, dir, mirrorA, mirrorB, binding })
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
}

const startResident = async (service, workspace) => {
  const started = await service.start({ configId: 'c-acc04', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const state = await waitRunning(service, started.runId)
  assert.equal(state, 'running', `实例要跑到 running,实际 ${state}`)
  // 先确认日志产出已经起步,后面的「继续产出」才有可比的基线
  const startedWriting = await waitWrittenBeyond(service, started.runId, 0)
  assert.ok(startedWriting > 0, '运行中的实例要产出日志')
  return started
}

test('ACC-SETTINGS-04 改名与删除重建:同一个目标 ID,已运行实例不受影响', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, settingsStore, workspace, mirrorA, binding }) => {
    const started = await startResident(service, workspace)
    const runId = started.runId

    const base = (await settingsStore.read()).settings.targets[0]
    const renamed = await service.runAction('target.save', { base, target: { type: TARGET_TYPE, image: TARGET_IMAGE, name: '改名后的目标' } }, {})
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    assert.equal((await settingsStore.read()).settings.targets[0].name, '改名后的目标')
    assert.equal(renamed.targetIds[0], binding.targetId, '改名不改变目标 ID')
    // 删除后按原参数重建:参数决定 ID,重建得到同一个 ID,配置的引用依旧有效
    const removed = await settingsStore.removeTarget(binding.targetId)
    assert.equal(removed.ok, true, JSON.stringify(removed))
    const rebuilt = await settingsStore.upsertTargets([{ type: TARGET_TYPE, image: TARGET_IMAGE }])
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt))
    assert.equal(rebuilt.targetIds[0], binding.targetId, '同参数重建得到同一个目标 ID')

    // 已运行实例不受影响:状态不变、代次不变、日志继续产出、读取照常
    const record = service.recordOf(runId)
    assert.equal(record?.state, 'running', '修改目标不改变运行中实例的状态')
    assert.equal(record?.runSeq, started.runSeq, '修改目标不触发换代或重启')
    const before = service.windowOf(record).writtenPos
    const grown = await waitWrittenBeyond(service, runId, before)
    assert.ok(grown > before, `删除并重建目标后实例继续产出日志:${before} → ${grown}`)
    const tail = await service.runAction('log', { runId, runSeq: record.runSeq }, {})
    assert.equal(tail.ok, true, JSON.stringify(tail))
    assert.ok(tail.lines.length > 0, '读取照常返回日志行')

    // 修改本身生效:设置面此刻仍按同一个 ID 提供这条目标
    const listed = await service.runAction('target.list', {}, {})
    assert.equal(listed.ok, true, JSON.stringify(listed))
    assert.equal((listed.targets ?? []).some((item) => item.targetId === binding.targetId), true, '设置面按同一个 ID 提供这条目标')

    // 停止照常:走的是启动时冻结的目标,落 stopped
    const stopped = await service.stop({ runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(await waitTerminal(service, runId), 'stopped', '已确认原实例移除，停止不受设置修改影响')
    void mirrorA
  })
})

test('ACC-SETTINGS-04 删除目标:已运行实例不受影响,新一轮启动按 target/unavailable 拒绝', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, settingsStore, workspace, binding }) => {
    const started = await startResident(service, workspace)
    const runId = started.runId

    const removed = await settingsStore.removeTarget(binding.targetId)
    assert.equal(removed.ok, true, JSON.stringify(removed))

    // 已运行实例不受影响
    const record = service.recordOf(runId)
    assert.equal(record?.state, 'running', '删除目标不改变运行中实例的状态')
    assert.equal(record?.runSeq, started.runSeq, '删除目标不触发换代或重启')
    const before = service.windowOf(record).writtenPos
    const grown = await waitWrittenBeyond(service, runId, before)
    assert.ok(grown > before, `目标被删后实例继续产出日志:${before} → ${grown}`)
    const tail = await service.runAction('log', { runId, runSeq: record.runSeq }, {})
    assert.equal(tail.ok, true, JSON.stringify(tail))
    assert.ok(tail.lines.length > 0, '读取照常返回日志行')

    // 新一轮启动被拒:reason 是「目标已删」那一档
    const rejected = await service.start({ configId: 'c-acc04-reject', workspace })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, ERR.TARGET_UNAVAILABLE, '新一轮启动必须报 target/unavailable')
    assert.equal(rejected.reason, 'target-deleted', '原因是目标已删')

    // 停止已运行实例:走冻结的目标,照常落 stopped,不因目标缺失落未确认态
    const stopped = await service.stop({ runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(stopped.outcome, STOP_OUTCOME.STOPPED, '停止按确认退出结算')
    assert.equal(await waitTerminal(service, runId), 'stopped', '已运行实例的终止状态与目标是否存在无关')
  })
})

test('ACC-TARGET-09 受理后清空前删除目标，原代次与日志字节保持不变', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, workspace, settingsStore, binding }) => {
    const { runId } = await startResident(service, workspace)
    await service.stop({ runId })
    assert.equal(await waitTerminal(service, runId), 'stopped')
    const prior = service.recordOf(runId)
    const priorSeq = prior.runSeq
    const file = service.logPathOf(prior)
    const before = await readFile(file)
    assert.ok(before.length > 0)
    binding.beforeRead = async () => {
      if (!service.store.all().some(row => row.runId !== runId && row.configId === 'c-acc04' && row.state === 'queued')) return
      delete binding.beforeRead
      await settingsStore.removeTarget(binding.targetId)
    }
    const accepted = await service.start({ workspace, configId: 'c-acc04' })
    assert.equal(accepted.ok, true)
    assert.notEqual(accepted.runId, runId)
    assert.equal(service.recordOf(runId), null)
    assert.equal(await waitTerminal(service, accepted.runId), 'failed-beforeRun')
    const failed = service.recordOf(accepted.runId)
    assert.equal(failed.failureStage, '清空点')
    assert.match(failed.failureDetail, /target-deleted/)
    assert.equal(failed.runSeq, priorSeq)
    assert.deepEqual(await readFile(file), before)
  })
})

test('ACC-TARGET-09 清空后、拉起前删除目标，主命令使用冻结镜像和目录并继续输出', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, workspace, settingsStore, binding }) => {
    const materialize = service.processes.materializeInvocation
    let observed
    service.processes.materializeInvocation = async (id, invocation, slot) => {
      const { argv } = invocation
      observed = { cleared: service.recordOf(id).cleared, cwd: argv[argv.indexOf('-w') + 1], image: argv[argv.indexOf('-w') + 2] }
      await settingsStore.removeTarget(binding.targetId)
      return materialize(id, invocation, slot)
    }
    const { runId } = await startResident(service, workspace)
    assert.deepEqual(observed, { cleared: true, cwd: CONTAINER_WORK_A, image: TARGET_IMAGE })
    assert.equal((await settingsStore.read()).settings.targets.length, 0)
    assert.equal((await service.stop({ runId })).outcome, STOP_OUTCOME.STOPPED)
    assert.ok((await readFile(service.logPathOf(service.recordOf(runId)))).length > 0)
  })
})

test('承载探针报告其他实例不存在时不得放行重跑', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, workspace }) => {
    const { runId } = await startResident(service, workspace)
    const result = await service.stop({ runId })
    assert.equal(result.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE)
    const rejected = await service.start({ configId: 'c-acc04', workspace })
    assert.equal(rejected.code, ERR.RUN_CONFLICT)
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  }, async () => {
    throw Object.assign(new Error('absent'), { code: 1, stderr: 'Error: No such object: another-instance' })
  })
})

test('ACC-TARGET-10 承载失联保持 live，恢复发现残留转 cleanup，断线重试不推进，确认不存在才停止', { skip: WSL_ONLY_SKIP }, async () => {
  let mode = 'offline'
  await withFixture(async ({ service, workspace, settingsStore, binding }) => {
    const { runId } = await startResident(service, workspace)
    await settingsStore.removeTarget(binding.targetId)
    const result = await service.stop({ runId })
    assert.equal(result.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE)
    assert.match(service.recordOf(runId).history, /无法连接目标/)
    await service.listReport()
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
    mode = 'present'
    await service.listReport()
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-cleanup')
    mode = 'offline'
    assert.equal((await service.retryCleanupNow(runId)).state, 'stop-unconfirmed-cleanup')
    mode = 'missing'
    assert.equal((await service.retryCleanupNow(runId)).state, 'stopped')
  }, async (_, args, container) => {
    if (mode === 'present') return { stdout: JSON.stringify([container]) }
    if (mode === 'offline') throw Object.assign(new Error('timeout'), { killed: true })
    throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such container: ${args.at(-1)}` })
  })
})

test('ACC-TARGET-10 删除目标后未确认清理不能算停止，重试核实同一承载后才能结束', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, settingsStore, workspace, binding }) => {
    const { runId } = await startResident(service, workspace)
    assert.equal((await settingsStore.removeTarget(binding.targetId)).ok, true)
    const probes = []
    let status = 'dirty'
    service.processes.carrierState = async ({ target, instance }) => {
      probes.push([target.targetId, instance])
      return status
    }
    const stopped = await service.stop({ runId })
    assert.equal(stopped.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_CLEANUP)
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-cleanup')
    assert.ok(probes[0]?.[1])
    const instance = probes[0][1]
    status = 'clean'
    probes.length = 0
    assert.equal((await service.retryCleanupNow(runId)).state, 'stopped')
    assert.deepEqual(probes, [[binding.targetId, instance]])
  })
})

test('ACC-SETTINGS-04 旧实例延迟返回的清理结果不能覆盖新一轮', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, workspace }) => {
    const { runId } = await startResident(service, workspace)
    const gate = Promise.withResolvers()
    const original = service.processes.carrierState
    let next
    let calls = 0
    service.processes.carrierState = async () => {
      if (++calls === 1) await gate.promise
      return 'clean'
    }
    try {
      const stopping = service.stop({ runId })
      assert.equal(await waitTerminal(service, runId), 'stopped')
      assert.ok(calls >= 2)
      next = await startResident(service, workspace)
      assert.notEqual(next.runId, runId)
      gate.resolve()
      await stopping
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(service.recordOf(runId), null)
      assert.equal(service.recordOf(next.runId).state, 'running')
    } finally {
      gate.resolve()
      service.processes.carrierState = original
      await service.stop({ runId: next?.runId ?? runId })
    }
  })
})

test('ACC-SETTINGS-04 原地换镜像:运行中的旧实例可停止,同一配置下次使用新镜像', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, settingsStore, workspace, binding }) => {
    const { runId } = await startResident(service, workspace)
    const base = (await settingsStore.read()).settings.targets[0]
    const target = { type: TARGET_TYPE, image: TARGET_IMAGE_B, name: '构建' }
    const changed = await service.runAction('target.save', { base, target }, {})
    assert.deepEqual(changed.targetIds, [binding.targetId])
    const record = service.recordOf(runId)
    const before = service.windowOf(record).writtenPos
    assert.ok(await waitWrittenBeyond(service, runId, before) > before)
    assert.equal((await service.stop({ runId })).ok, true)
    assert.equal(await waitTerminal(service, runId), 'stopped')
    const next = await service.start({ configId: 'c-acc04', workspace })
    assert.equal(next.ok, true)
    assert.equal(await waitTerminal(service, next.runId), 'failed-exit')
    assert.equal(service.recordOf(next.runId).exitCode, PARAM_EXIT_B)
  })
})

test('ACC-SETTINGS-04 改绑定与参数:新一轮启动执行新目标,运行中的旧实例不被牵连', { skip: WSL_ONLY_SKIP }, async () => {
  await withFixture(async ({ service, settingsStore, workspace, mirrorB, binding }) => {
    const started = await startResident(service, workspace)
    const runId = started.runId

    // 修改:另一套参数(容器工作目录指向 B)入册,并把配置的绑定改过去
    const added = await settingsStore.upsertTargets([{ type: TARGET_TYPE, image: TARGET_IMAGE_B }])
    assert.equal(added.ok, true, JSON.stringify(added))
    const nextTargetId = added.targetIds[0]
    assert.notEqual(nextTargetId, binding.targetId, '参数不同就是另一条目标')
    binding.targetId = nextTargetId

    // 运行中的旧实例不被牵连
    const record = service.recordOf(runId)
    assert.equal(record?.state, 'running', '改绑不改变运行中实例的状态')
    assert.equal(record?.runSeq, started.runSeq, '改绑不触发换代或重启')
    const before = service.windowOf(record).writtenPos
    const grown = await waitWrittenBeyond(service, runId, before)
    assert.ok(grown > before, `改绑后旧实例继续产出日志:${before} → ${grown}`)

    // 停掉旧实例,新一轮启动执行的是新目标的参数:脚本内容与退出码都是镜像 B 那一份
    const stopped = await service.stop({ runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(await waitTerminal(service, runId), 'stopped')
    assert.equal(service.recordOf(runId).failureMark, null)
    const next = await service.start({ configId: 'c-acc04', workspace })
    assert.equal(next.ok, true, JSON.stringify(next))
    // 镜像 B 的脚本按参数退出:非零退出码落 failed-exit,退出码就是「执行的是哪套目标参数」
    assert.equal(await waitTerminal(service, next.runId), 'failed-exit', '新一轮按新目标跑到脚本自己的退出')
    const nextRecord = service.recordOf(next.runId)
    assert.equal(nextRecord?.exitCode, PARAM_EXIT_B, '退出码是修改后目标那份脚本的')
    const nextLog = await service.runAction('log', { runId: next.runId, runSeq: nextRecord.runSeq }, {})
    assert.equal(nextLog.ok, true, JSON.stringify(nextLog))
    assert.equal(nextLog.lines.some((line) => line.text.includes('acc04-mirror')), true, '日志内容来自修改后目标的工作目录')
    void mirrorB
  })
})
