// 验收矩阵 LIFE 组补测:未执行条目的行为证据。
// 条款来源 .work/run-dashboard-product-requirements.md 第 5/6/7 节;
// 条目全文 .work/run-dashboard-acceptance/验收矩阵.md ACC-LIFE-xx 行。
// 夹具与 test/service.test.mjs 同一套:createService + createFakeSubprocess + 临时 dataDir。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import {
  RESTART_TRANSACTION,
  createRecord,
  applyAbandon,
  applyCarrierDirty,
  applyPromotion,
  recordFromDisk,
  restartTransactionOf,
} from '../src/lib/record.mjs'
import { createQueue } from '../src/lib/queue.mjs'
import { promotedTerminalOf } from '../src/lib/state.mjs'
import { buttonTableOf, rowMenuOf } from '../src/client-list/menu.js'
import { isStopPath, terminalStateOf } from '../src/lib/state.mjs'
import { containerNameOf } from '../src/lib/targets.mjs'
const FAST = { local: { gracefulMs: 120, forceMs: 600 } }

// 暂不响应停止，直到测试放行。命令退出与管理范围清空共用同一道闸门。
const makeStuckChild = () => {
  const exit = Promise.withResolvers()
  return {
    child: {
      done: exit.promise,
      terminate() {},
      waitForExit: async () => { await exit.promise; return true },
    },
    release: () => exit.resolve({ exitCode: 0, signal: null }),
  }
}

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

// 等到记录进入某个状态(任一终态都算到达,避免用例在退出竞争中卡满轮询)
// 轮询上限按挂钟时间算:CI 上 3 并发跑 2181 条,spawn 一条本机进程到 running
// 可能超过 4 秒,4 秒窗口会把「启动慢」误判成「启动失败」
const TERMINAL_STATES = ['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']

const waitFor = async (service, runId, states, { timeoutMs = 30 * 1000 } = {}) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const record = service.recordOf(runId)
    if (record === null) return null
    if (states.includes(record.state)) return record
    if (Date.now() >= deadline) return record
    await delay(20)
  }
}

const waitForRunning = (service, runId) => waitFor(service, runId, ['running'])

// 本文件共用的可运行工作区:常驻进程与跑完即退各一条,外加一条空命令配置
const workspaceOf = (dir) => ({
  ok: true,
  configs: [
    {
      configId: 'c-a',
      label: 'A',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("out\\n"); setInterval(()=>{}, 1000)'],
      options: { cwd: dir, env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-b',
      label: 'B',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      options: { cwd: dir, env: {} },
      order: 1000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-empty',
      label: '空命令',
      command: '',
      args: [],
      options: { cwd: dir, env: {} },
      order: 2000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-out',
      label: '输出即退',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("round-one\\n")'],
      options: { cwd: dir, env: {} },
      order: 3000,
      group: null,
      hidden: false,
    },
  ],
  groups: [],
})

const LIFE_OBSERVE_MS = 30 * 1000
const CONTROLLED_LIFE_MARKERS = Object.freeze({
  'c-a-build': 'ACC-LIFE-20-A-BUILD',
  'c-a-main': 'ACC-LIFE-20-A-MAIN',
  'c-b-build': 'ACC-LIFE-20-B-BUILD',
  'c-b-main': 'ACC-LIFE-20-B-MAIN',
})

const controlledKeepAliveScript = (marker) =>
  `process.stdout.write(${JSON.stringify(`${marker}\\n`)});setInterval(()=>{},1000)`

// 带 build 步骤的工作区:准备命令由测试边界显式放行,避免依赖真实进程调度。
const shapeWithPrepare = (dir) => {
  const shape = workspaceOf(dir)
  for (const [configId, buildMarker, mainMarker] of [
    ['c-a', CONTROLLED_LIFE_MARKERS['c-a-build'], CONTROLLED_LIFE_MARKERS['c-a-main']],
    ['c-b', CONTROLLED_LIFE_MARKERS['c-b-build'], CONTROLLED_LIFE_MARKERS['c-b-main']],
  ]) {
    const config = shape.configs.find((item) => item.configId === configId)
    config.args = ['-e', controlledKeepAliveScript(mainMarker)]
    config.build = {
      command: process.execPath,
      args: ['-e', controlledKeepAliveScript(buildMarker)],
      timeoutMs: LIFE_OBSERVE_MS,
    }
  }
  return shape
}

// 只替换宿主 SubprocessHandle 边界,退出与管理范围清空都由用例显式放行。
const makeControlledLifeChild = (key) => {
  const exit = Promise.withResolvers()
  const cleared = Promise.withResolvers()
  let released = false
  const release = () => {
    if (released) return
    released = true
    exit.resolve({ exitCode: 0, signal: null })
    cleared.resolve(true)
  }
  return {
    key,
    child: {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      done: exit.promise,
      terminate() {},
      waitForExit: () => cleared.promise,
    },
    release,
  }
}

// 受控句柄没有真实管道，等待事件时用有界定时器保持事件循环。
const boundedLife = async (promise, label) => {
  const timeout = Promise.withResolvers()
  const timer = setTimeout(() => timeout.reject(new Error(`等待${label}超时`)), LIFE_OBSERVE_MS)
  try {
    return await Promise.race([promise, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

const startControlledLifeService = ({ dir, workspaceShape }) => {
  const spawned = []
  const waiters = new Set()
  const spawnProcess = ({ argv }) => {
    const line = argv[0] === 'cmd' ? readFileSync(argv.at(-1), 'utf8') : argv.join(' ')
    const entry = Object.entries(CONTROLLED_LIFE_MARKERS).find(([, marker]) => line.includes(marker))
    assert.ok(entry, `未识别的受控命令:${line}`)
    const child = makeControlledLifeChild(entry[0])
    spawned.push(child)
    for (const check of waiters) check()
    return child.child
  }
  const service = startService({ dir, workspaceShape, spawnProcess })
  const waitForSpawn = async (key, occurrence = 1) => {
    const outcome = Promise.withResolvers()
    const check = () => {
      const child = spawned.filter((item) => item.key === key)[occurrence - 1]
      if (child) outcome.resolve(child)
    }
    waiters.add(check)
    try {
      check()
      return await boundedLife(outcome.promise, `${key} 第 ${occurrence} 次拉起`)
    } finally {
      waiters.delete(check)
    }
  }
  return { service, spawned, waitForSpawn }
}

const waitForRecord = async (service, runId, predicate) => {
  const outcome = Promise.withResolvers()
  const check = (changedRunId) => {
    if (changedRunId !== runId) return
    const record = service.recordOf(runId)
    if (predicate(record)) outcome.resolve(record)
    else if (!record || TERMINAL_STATES.includes(record.state)) outcome.reject(new Error(`记录提前结束: ${JSON.stringify(record)}`))
  }
  service.events.on('record-changed', check)
  service.events.on('record-removed', check)
  try {
    check(runId)
    return await boundedLife(outcome.promise, `${runId} 状态变化`)
  } finally {
    service.events.off('record-changed', check)
    service.events.off('record-removed', check)
  }
}

// 停止阶梯里销毁承载的命令(docker/wslc/ssh 的 rm)换成一个 3 秒自退的 node 进程:
// 销毁命令是唯一还会真交给本机执行的命令,替换后不让真实 docker/wslc 参与,也不留孤儿进程
const shortLivedTransform = (spec) => ({ ...spec, argv: [process.execPath, '-e', 'setTimeout(()=>{}, 3000)'] })

// 承载探针注入模拟引擎:对任何 inspect 都按真实引擎的「查无此容器」回答(退出码 1 + stderr),
// stderr 里的名字取自请求本身;个别用例可让引擎指名道姓报另一个名字,
// 名字对不上时服务侧的比对判 unknown,回执冒充不了清理成功。
// 全文件不真调 docker/wslc/ssh,杜绝真实引擎访问
let reportedAbsentName = null
const simulateAbsenceOfNamedCarrier = async (_, args) => {
  const last = String(args.at(-1) ?? '')
  const requested = /^.*inspect\s+'([^']*)'/.exec(last)?.[1] ?? last
  throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such object: ${reportedAbsentName ?? requested}` })
}

// 容器目标的宿主日志目录默认是 /var/log/dsh-run:CI 的 runner 是普通用户写不了,
// 启动会在清空点失败。注入临时目录,与 container-log-dir.test 同一条路子
const CONTAINER_LOG_HOST_DIR_TEST = join(tmpdir(), `dsh-life-ct-log-${process.pid}`)

const startService = ({ dir, workspaceShape, transform, spawnProcess } = {}) =>
  createService({
    dataDir: dir,
    spawnProcess: spawnProcess ?? ((spec) => createFakeSubprocess({ transform }).spawn(spec)),
    loadWorkspace: async () => workspaceShape,
    timings: () => FAST.local,
    inspectCarrier: simulateAbsenceOfNamedCarrier,
    containerLogHostDir: CONTAINER_LOG_HOST_DIR_TEST,
  })

const withService = async (fn, { workspaceShape, dir: givenDir, transform } = {}) => {
  const dir = givenDir ?? (await mkdtemp(join(tmpdir(), 'dsh-life-acc-')))
  const shape = workspaceShape ?? workspaceOf(dir)
  const service = startService({ dir, workspaceShape: shape, transform })
  try {
    await service.init()
    return await fn({ service, dir, shape })
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
}

// ---- ACC-LIFE-02 分类表逐格(L368-L374 分类表 + L393 按钮表) ----

// 无记录行按「未运行」取值:只有「运行」可用(L393)
test('ACC-LIFE-02 分类表逐格:无记录行仅运行可用,重启停止置灰', () => {
  const table = buttonTableOf({ state: 'idle' })
  assert.deepEqual(
    table.map((cell) => ({ id: cell.id, enabled: cell.enabled })),
    [
      { id: 'run', enabled: true },
      { id: 'restart', enabled: false },
      { id: 'stop', enabled: false },
    ],
  )
  assert.equal(table.find((cell) => cell.id === 'restart').title, '没有记录可重启')
})

// 活动态六格(L371):不可清理、不可再次运行,仅 running 可 restart
test('ACC-LIFE-02 分类表逐格:活动态六格逐格核对(可清理否/运行否/restart 仅 running)', () => {
  for (const state of ['queued', 'building', 'starting', 'running', 'stopping', 'restarting']) {
    const table = buttonTableOf({ state })
    assert.equal(table.find((cell) => cell.id === 'run').enabled, false, `${state} 不可再次运行`)
    assert.equal(table.find((cell) => cell.id === 'restart').enabled, state === 'running', `${state} restart 取值`)
    assert.equal(table.find((cell) => cell.id === 'stop').enabled, true, `${state} 停止格可点`)
    assert.equal(rowMenuOf({ kind: 'record', state }).some((item) => item.id === 'clear'), false, `${state} 无清理入口`)
  }
})

// 未确认态两行(L372/L373):live 三格皆不可运行重启清理,cleanup 仅「运行」可用
test('ACC-LIFE-02 分类表逐格:两种未确认态逐格核对', () => {
  const live = buttonTableOf({ state: 'stop-unconfirmed-live' })
  assert.equal(live.find((cell) => cell.id === 'run').enabled, false)
  assert.equal(live.find((cell) => cell.id === 'restart').enabled, false)
  assert.equal(live.find((cell) => cell.id === 'stop').enabled, true, 'live 的停止格可点(强制停止重试)')
  const cleanup = buttonTableOf({ state: 'stop-unconfirmed-cleanup' })
  assert.equal(cleanup.find((cell) => cell.id === 'run').enabled, true, 'cleanup 的「运行」可用')
  assert.equal(cleanup.find((cell) => cell.id === 'restart').enabled, false)
  assert.equal(cleanup.find((cell) => cell.id === 'stop').enabled, false, 'cleanup 停止置灰')
  assert.equal(rowMenuOf({ kind: 'record', state: 'stop-unconfirmed-cleanup' }).some((item) => item.id === 'clear'), false, 'cleanup 无清理入口')
})

// 已确认终态六格(L374):运行与清理可用,停止重启置灰
test('ACC-LIFE-02 分类表逐格:已确认终态六格运行与清理可用', () => {
  for (const state of TERMINAL_STATES) {
    const table = buttonTableOf({ state })
    assert.equal(table.find((cell) => cell.id === 'run').enabled, true, `${state} 可再次运行`)
    assert.equal(table.find((cell) => cell.id === 'restart').enabled, false, `${state} 不可重启`)
    assert.equal(table.find((cell) => cell.id === 'stop').enabled, false, `${state} 停止置灰`)
    assert.equal(rowMenuOf({ kind: 'record', state }).find((item) => item.id === 'clear').enabled, true, `${state} 可清理`)
  }
  assert.equal(rowMenuOf({ kind: 'record', state: 'exited' }).find((item) => item.id === 'clear').confirm, 'clear')
})

// 停止按钮文案按状态取(L393:取消排队/中断准备/取消重启/强制停止/强制停止（重试）)
test('ACC-LIFE-02 分类表逐格:停止格文案按状态取值', () => {
  const textOf = ({ state, stopForce = false, cancelRestart = false }) =>
    buttonTableOf({ state, stopForce, cancelRestart }).find((cell) => cell.id === 'stop').text
  assert.equal(textOf({ state: 'queued' }), '取消排队')
  assert.equal(textOf({ state: 'building' }), '中断准备')
  assert.equal(textOf({ state: 'starting' }), '中断准备')
  assert.equal(textOf({ state: 'restarting' }), '取消重启')
  assert.equal(textOf({ state: 'stopping' }), '强制停止')
  assert.equal(textOf({ state: 'stopping', stopForce: true }), '强制停止（重试）')
  assert.equal(textOf({ state: 'stop-unconfirmed-live' }), '强制停止')
  assert.equal(textOf({ state: 'stop-unconfirmed-live', stopForce: true }), '强制停止（重试）')
  assert.equal(textOf({ state: 'stopping', cancelRestart: true }), '取消重启', '重启停止段取消重启优先')
  assert.equal(textOf({ state: 'running' }), '停止')
})

// ---- ACC-LIFE-05 准入顺序(L389-L391):配置不存在先于记录状态 ----

test('ACC-LIFE-05 准入顺序:配置不存在先于记录状态(孤儿 running 上 start/restart 返回 config/not-found)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-05a-'))
  const shape = workspaceOf(dir)
  const service = startService({ dir, workspaceShape: shape })
  try {
    await service.init()
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitForRunning(service, started.runId)
    shape.configs = [] // 配置被删,记录仍在 running:孤儿记录
    const runAttempt = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(runAttempt.ok, false)
    assert.equal(runAttempt.code, 'config/not-found', `实测 ${runAttempt.code},期望 config/not-found(先于记录状态判断)`)
    const restartAttempt = await service.restart(started.runId, { workspace: 'w' })
    assert.equal(restartAttempt.ok, false)
    assert.equal(restartAttempt.code, 'config/not-found', `实测 ${restartAttempt.code},期望 config/not-found`)
    assert.equal(service.recordOf(started.runId).state, 'running', '拒绝不改变记录状态')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// 准入第 1 条自身:配置不存在且无记录时,同样先拒,不产生记录
test('ACC-LIFE-05 准入顺序:配置不存在先于一切,不产生记录', async () => {
  await withService(async ({ service }) => {
    const result = await service.start({ configId: '不存在', workspace: 'w' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'config/not-found')
    assert.equal(result.runId, undefined, '被拒请求不给 runId')
    assert.equal(service.list().length, 0, '不留记录')
  })
})

// 准入第 2 条:记录状态拒绝。running 上 start 是 run/conflict
test('ACC-LIFE-05 准入顺序:记录状态拒绝晚于配置检查(running 上 start 为 run/conflict)', async () => {
  await withService(async ({ service }) => {
    const first = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, first.runId)
    const countBefore = service.list().length
    const second = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(second.ok, false)
    assert.equal(second.code, 'run/conflict', `实测 ${second.code}`)
    assert.equal(second.state, 'running', `实测 ${second.state}`)
    assert.equal(second.reason, 'active-run', `实测 ${second.reason}`)
    assert.equal(service.list().length, countBefore, '被拒请求不新建记录')
  })
})

// ---- ACC-LIFE-06 孤儿记录与配置仍在的记录用同一张按钮表(L393/L395) ----

// 按钮表只按记录状态取值(menu.js 顶部注释「对所有工作区的行一视同仁」),
// 孤儿改变的是点击结果(config/not-found),不是按钮表;放弃确认/重试清理出口不因配置被删而消失
test('ACC-LIFE-06 孤儿记录与配置仍在的记录用同一张按钮表(逐格相同)', () => {
  // 逐格断言:孤儿行(kind=orphan)的三个按钮格与配置仍在的记录行完全相同。
  // 孤儿改变的是点击结果(config/not-found),不是按钮表(L395)
  for (const state of [
    'queued',
    'building',
    'starting',
    'running',
    'stopping',
    'restarting',
    'stop-unconfirmed-live',
    'stop-unconfirmed-cleanup',
    ...TERMINAL_STATES,
  ]) {
    const withConfig = buttonTableOf({ state })
    const orphan = rowMenuOf({ kind: 'orphan', state })
      .filter((item) => withConfig.some((cell) => cell.id === item.id))
      .map((item) => ({ id: item.id, text: item.text, enabled: item.enabled }))
    assert.deepEqual(
      orphan,
      withConfig.map((cell) => ({ id: cell.id, text: cell.text, enabled: cell.enabled })),
      `${state} 孤儿行三格与配置仍在时逐格相同`,
    )
  }
})

test('ACC-LIFE-06 孤儿不失去放弃确认与重试清理出口(孤儿行的右键菜单逐项核对)', () => {
  const live = rowMenuOf({ kind: 'orphan', state: 'stop-unconfirmed-live' })
  assert.equal(live.find((item) => item.id === 'abandon').enabled, true, '孤儿 live 仍有放弃确认')
  const cleanup = rowMenuOf({ kind: 'orphan', state: 'stop-unconfirmed-cleanup' })
  assert.equal(cleanup.find((item) => item.id === 'retryCleanup').enabled, true, '孤儿 cleanup 仍有重试清理')
  assert.equal(cleanup.some(item => item.id === 'viewLog' || item.id === 'manageGroup'), false, '孤儿不显示冗余查看项或分组管理')
  assert.equal(cleanup.find((item) => item.id === 'editConfig'), undefined, '孤儿行无配置级项')
  assert.equal(cleanup.find((item) => item.id === 'deleteConfig'), undefined, '孤儿行无删除配置')
  assert.equal(cleanup.find((item) => item.id === 'copyConfigId'), undefined, '孤儿行只复制 runId')
  assert.equal(cleanup.find((item) => item.id === 'copyRunId').enabled, true)
})

// ---- ACC-LIFE-13 被拒请求零痕迹(L321) ----

test('ACC-LIFE-13 被拒请求不留记录与 runId、不碰日志文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-13a-'))
  const logFile = logPathIn(dir, 'w', 'c-a')
  await mkdir(join(logFile, '..'), { recursive: true })
  await writeFile(logFile, 'previous-log-content\n', 'utf8')
  const service = startService({ dir, workspaceShape: workspaceOf(dir) })
  try {
    await service.init()
    const bytesBefore = await readFile(logFile, 'utf8')
    const statBefore = await stat(logFile)
    await delay(60)
    const rejected = await service.start({ configId: 'c-empty', workspace: 'w' })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'config/corrupted', `实测 ${rejected.code}`)
    assert.equal(rejected.runId, undefined, '被拒请求不带 runId')
    assert.equal(service.list().length, 0, '不留记录')
    assert.equal(await readFile(logFile, 'utf8'), bytesBefore, '日志文件字节不变')
    assert.equal((await stat(logFile)).mtimeMs, statBefore.mtimeMs, '日志文件 mtime 不变')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('ACC-LIFE-13 被拒请求不改动已有记录的失败标记与徽章', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    const before = { ...service.recordOf(started.runId) }
    const rejected = await service.start({ configId: 'c-empty', workspace: 'w' })
    assert.equal(rejected.ok, false)
    const after = service.recordOf(started.runId)
    assert.equal(after.failureMark, before.failureMark, '失败标记不动')
    assert.equal(after.badge, before.badge, '徽章不动')
    assert.equal(after.state, before.state, '状态不动')
  })
})

// ---- ACC-LIFE-22 三种合法组合(L801;record.mjs L56-L62) ----

test('ACC-LIFE-22 restartTransaction 与 state 只有三种合法组合(逐格)', () => {
  // 非法组合被归一为 null(restarting 配 preparing 是合法的第三种组合,不在本组)
  for (const state of ['running', 'queued', 'building', 'starting', 'stop-unconfirmed-live', 'exited', 'failed-exit']) {
    assert.equal(restartTransactionOf(state, RESTART_TRANSACTION.STOPPING), null, `${state} 配 stopping 必须归一为 null`)
    assert.equal(restartTransactionOf(state, RESTART_TRANSACTION.PREPARING), null, `${state} 配 preparing 必须归一为 null`)
  }
  // 两种合法组合
  assert.equal(restartTransactionOf('stopping', RESTART_TRANSACTION.STOPPING), 'stopping')
  assert.equal(restartTransactionOf('restarting', RESTART_TRANSACTION.PREPARING), 'preparing')
  // 其余任何状态配 null
  for (const state of [
    'queued', 'building', 'starting', 'running', 'stopping', 'restarting',
    'stop-unconfirmed-live', 'stop-unconfirmed-cleanup', ...TERMINAL_STATES,
  ]) {
    assert.equal(restartTransactionOf(state, null), null)
  }
  // 新建记录与推进终态都不越出三种组合
  const fresh = createRecord({ runId: 'r', configId: 'c', workspace: 'w', now: null })
  assert.deepEqual([fresh.state, fresh.restartTransaction], ['queued', null])
  const terminal = applyPromotion({ ...fresh, state: 'stop-unconfirmed-live', interruptedFrom: null }, { exitCode: 0 })
  assert.deepEqual([terminal.state, terminal.restartTransaction], ['exited', null])
})

// 磁盘读回同样归一:非法组合与认不出的 state 都按兜底收口(record.mjs L132-L162)
test('ACC-LIFE-22 磁盘读回时非法组合归一为 null,非法 state 兜底为 live 且不带失败标记', () => {
  const raw = { runId: 'r1', configId: 'c1', workspace: 'w', state: 'running', restartTransaction: 'stopping', runSeq: 2, cleared: true }
  const read = recordFromDisk(raw, { workspace: 'w' })
  assert.equal(read.ok, true)
  assert.equal(read.record.restartTransaction, null, 'running 配 stopping 是非法组合,读回归一为 null')
  const unknown = recordFromDisk({ runId: 'r2', configId: 'c1', workspace: 'w', state: '啥也不是' }, { workspace: 'w' })
  assert.equal(unknown.ok, true)
  assert.deepEqual(
    [unknown.record.state, unknown.record.restartTransaction, unknown.record.failureMark],
    ['stop-unconfirmed-live', null, null],
    'state 认不出按 stop-unconfirmed-live 兜底且不带失败标记、不带事务',
  )
})

// ---- ACC-LIFE-23 实例标识每次启动唯一(L335;targets.mjs L207-L209) ----

const instanceFromHistory = (text) => {
  const match = /实例标识 ([0-9a-fA-F]{8,})/.exec(String(text ?? ''))
  return match === null ? null : match[1]
}

test('ACC-LIFE-23 承载实例标识按每次启动唯一生成', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-23-'))
  const shape = workspaceOf(dir)
  const service = startService({ dir, workspaceShape: shape })
  try {
    await service.init()
    // 第一次启动:跑起来后优雅信号发不出去落 live,放弃确认 → failed-exit,历史提示带这一次的标识
    const first = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(first.ok, true, JSON.stringify(first))
    await waitForRunning(service, first.runId)
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const stopped = await service.stop({ runId: first.runId })
    assert.equal(stopped.outcome, 'stopUnconfirmedLive', `实测 ${stopped.outcome}`)
    const firstHandle = service.processes.handleOf(first.runId)
    const abandoned = await service.abandon(first.runId)
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned))
    // 放弃确认后 DSH 不再管理这个进程:测试收尾要自己杀掉,否则残留子进程挂住测试
    firstHandle?.child?.terminate?.()
    const instance1 = instanceFromHistory(service.recordOf(first.runId).history)
    assert.ok(instance1 !== null && instance1.length >= 32, `实例标识应进历史提示,实测 ${JSON.stringify(service.recordOf(first.runId).history)}`)
    // 第二次启动:复用同一条记录,必须换新标识
    const second = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.runId, first.runId, 'failed-* 后复用原 runId')
    await waitForRunning(service, second.runId)
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await service.stop({ runId: second.runId })
    const secondHandle = service.processes.handleOf(second.runId)
    const abandoned2 = await service.abandon(second.runId)
    assert.equal(abandoned2.ok, true, JSON.stringify(abandoned2))
    secondHandle?.child?.terminate?.()
    const instance2 = instanceFromHistory(service.recordOf(second.runId).history)
    assert.ok(instance2 !== null && instance2.length >= 32, `第二次的实例标识应进历史提示,实测 ${JSON.stringify(service.recordOf(second.runId).history)}`)
    assert.notEqual(instance1, instance2, `两次启动的实例标识必须不同,实测 ${instance1} 与 ${instance2}`)
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-26 四种探测结果(L432;state.mjs L146-L151) ----

test('ACC-LIFE-26 探测结果固定四种且逐格去向正确,连不上承载层属于探测失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-26-'))
  // 容器目标(docker-local)让探测走进承载层那一路,不被「目标为 null → clean」短路;
  // inspectCarrier 注入模拟引擎:报同名容器缺失即判 clean,不真调 docker
  const shape = { ...workspaceOf(dir), configs: [{ ...workspaceOf(dir).configs[0], targetId: 't-container' }] }
  // 容器命令在测试里换成一条本机 node 进程(不真起容器),只验证承载实例标识与探测链路;
  // 销毁承载的 docker rm 换成立刻退出的 node,避免残留真实子进程把测试进程挂住
  const transform = (spec) =>
    spec.argv?.[0] === 'docker' && spec.argv?.[1] === 'rm'
      ? { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
      : { ...spec, argv: [process.execPath, '-e', 'setInterval(()=>{}, 1000)'] }
  const service = startService({ dir, workspaceShape: shape, transform })
  try {
    await service.init()
    // 通过 settings.save 注册容器目标(与生产同一条路径)
    const savedTarget = await service.runAction('target.save', { target: { type: 'docker-local', image: 'alpine', name: '容器' } }, {})
    assert.equal(savedTarget.ok, true, JSON.stringify(savedTarget))
    const targetId = savedTarget.targetIds[0]
    shape.configs[0].targetId = targetId
    // 容器目标的运行路径是容器内绝对路径
    shape.configs[0].options = { cwd: '/work', env: {} }
    // 结果一:进程仍在——保持 live 原状
    service.store.replace({
      ...createRecord({ runId: 'r-live', configId: 'c-a', workspace: 'w', now: new Date().toISOString() }),
      state: 'stop-unconfirmed-live',
      cleared: true,
      runSeq: 2,
    })
    service.processes.probeExit = async () => ({ state: 'running', code: null })
    await service.listReport()
    assert.equal(service.recordOf('r-live').state, 'stop-unconfirmed-live', '结果一:进程仍在,保持 live')
    // 结果二:无停止回执，正常退出且承载已清理
    service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
    await service.listReport()
    assert.equal(service.recordOf('r-live').state, 'exited', '结果二:退出且清理 → 推进终态')
    assert.equal(service.recordOf('r-live').failureMark, null)
    // 结果三:退出但承载未清理——live 推进到 cleanup;已是 cleanup 的保持原状。
    // 走真实承载探针链路:instance 必须存在才能查名字,而记录经过真实启动才有 instance;
    // 直接构造的记录没有 instance,走「clean」短路,所以要借真实启动拿到 instance
    const realRun = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(realRun.ok, true)
    await waitForRunning(service, realRun.runId)
    const realInstance = service.processes.handleOf(realRun.runId)?.instance
    assert.equal(typeof realInstance, 'string', '容器目标启动应持有实例标识')
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const stoppedOutcome = await service.stop({ runId: realRun.runId })
    assert.equal(stoppedOutcome.outcome, 'stopUnconfirmedLive')
    service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
    // 消融演练:同名缺失经真实 carrierProbe 判 clean,名字对不上判 unknown;
    // 远端目标一并验证——ssh 分支的 inspect 命令同样进模拟引擎
    const probeCarrier = service.processes.carrierState
    const remoteTarget = { type: 'docker-remote', sshHost: 'h' }
    assert.equal(await probeCarrier({ target: remoteTarget, instance: realInstance }), 'clean', '远端目标同样进入模拟引擎,同名缺失判 clean')
    reportedAbsentName = containerNameOf(`${realInstance}X`)
    try {
      assert.equal(await probeCarrier({ target: remoteTarget, instance: realInstance }), 'unknown', '名字对不上判 unknown,回执冒充不了清理成功')
    } finally {
      reportedAbsentName = null
    }
    // 存活容器名:不真起容器,靠挂住 carrierProbe 模拟「查到了脏承载」,
    // 证明 instance 与 target 都已进入承载层判定(service.mjs 只有两者都非空才问承载)
    service.processes.carrierState = async () => 'dirty'
    await service.listReport()
    assert.equal(service.recordOf(realRun.runId).state, 'stop-unconfirmed-cleanup', '结果三:dirty → cleanup')
    // 结果四:探测失败(连不上承载层)——保持原类别,原因写进历史提示
    service.processes.carrierState = async () => {
      throw new Error('无法连接目标')
    }
    await service.listReport()
    assert.equal(service.recordOf(realRun.runId).state, 'stop-unconfirmed-cleanup', '结果四:探测失败保持原类别,不推断为已退出')
    assert.match(String(service.recordOf(realRun.runId).history ?? ''), /探测失败/, '失败原因写进历史提示')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-27 cleanup 产生即判定,终态只能探测推进(record.mjs L326-L330) ----

test('ACC-LIFE-27 cleanup 在产生那一刻直接判定,已确认终态只能由探测或重试推进', () => {
  // applyCarrierDirty 是「产生那一刻直接判定」的函数级出处:live → cleanup 一步落定
  const record = { ...createRecord({ runId: 'r1', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: 'stopping' }
  const dirty = applyCarrierDirty(record)
  assert.equal(dirty.state, 'stop-unconfirmed-cleanup')
  assert.equal(dirty.restartTransaction, null)
  // 已是 cleanup 的保持原状(单向推进,同一引用)
  assert.equal(applyCarrierDirty(dirty), dirty, '已是 cleanup 的保持原状')
  // 推进到已确认终态的唯一入口是探测/重试共用的 applyPromotion(归属表)
  const promoted = applyPromotion(dirty, { exitCode: 0 })
  assert.equal(promoted.state, 'failed-exit', '宿主中断时处于停止中，不等于有本轮停止回执')
  assert.equal(promoted.failureMark, 'failed-exit')
  assert.equal(promoted.interruptedFrom, null, '推进后 interruptedFrom 清空')
  assert.equal(applyPromotion(dirty).state, 'failed-exit', '退出码未知归一为 -1 时按异常退出推进')
})

// ---- ACC-LIFE-32 interruptedFrom 穿越 cleanup;重试成功按归属表(L446/L457) ----

test('ACC-LIFE-32 cleanup 记录的 interruptedFrom 保持落 cleanup 之前的值,推进按归属表落终态', async () => {
  // 行为级:running 被中断落 live(带 interruptedFrom=running)→ 探测推进直接落 failed-exit 带标记
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const stopped = await service.stop({ runId: started.runId })
    assert.equal(stopped.outcome, 'stopUnconfirmedLive')
    // 把中断前状态改为 running:模拟运行中被宿主中断的那一路
    service.store.update(started.runId, { interruptedFrom: 'running' })
    service.processes.probeExit = async () => ({ state: 'exited', code: null })
    await service.listReport()
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'failed-exit', 'interruptedFrom=running 推进落 failed-exit')
    assert.equal(record.failureMark, 'failed-exit', '带失败标记')
    assert.equal(record.interruptedFrom, null, '推进后字段清空')
  })
  // 函数级:cleanup 语义下 interruptedFrom 原样穿越(applyCarrierDirty 不碰 interruptedFrom)
  const base = { ...createRecord({ runId: 'r2', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: 'running' }
  const dirty = applyCarrierDirty(base)
  assert.equal(dirty.interruptedFrom, 'running', '落 cleanup 不改 interruptedFrom')
  assert.equal(applyPromotion(dirty).state, 'failed-exit', '重试/探测成功按归属表落 failed-exit')
})

// ---- ACC-LIFE-33 DSH 停止动作不带失败标记(L381/L383) ----

test('ACC-LIFE-33 DSH 强制停止确认退出，非零或未知码保留但不标失败', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    const stopped = await service.stop({ runId: started.runId, force: true })
    assert.equal(stopped.ok, true)
    const record = await waitFor(service, started.runId, [...TERMINAL_STATES, 'stop-unconfirmed-live'])
    assert.equal(record.state, 'stopped', `实测 ${record.state}，退出码 ${record.exitCode}`)
    assert.equal(record.failureMark, null)
    assert.ok(Number.isInteger(record.exitCode) && record.exitCode !== 0, '不得把终止返回的退出码改为零')
    assert.equal(record.failureStage, null)
  })
})

test('ACC-LIFE-33 停止路径上承载层报 dirty 直接落 cleanup,同样不带失败标记(L380 第 1 条)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-33b-'))
  const shape = { ...workspaceOf(dir), configs: [{ ...workspaceOf(dir).configs[0], targetId: 't-container' }] }
  const transform = (spec) =>
    spec.argv?.[0] === 'docker' && spec.argv?.[1] === 'rm'
      ? { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
      : { ...spec, argv: [process.execPath, '-e', 'setInterval(()=>{}, 1000)'] }
  const service = startService({ dir, workspaceShape: shape, transform })
  try {
    await service.init()
    // 承载层只在容器类目标上存在:注册 docker-local 目标并让配置指向它,inspect 走模拟引擎
    const savedTarget = await service.runAction('target.save', { target: { type: 'docker-local', image: 'alpine', name: '容器' } }, {})
    assert.equal(savedTarget.ok, true, JSON.stringify(savedTarget))
    shape.configs[0].targetId = savedTarget.targetIds[0]
    shape.configs[0].options = { cwd: '/work', env: {} }
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitForRunning(service, started.runId)
    service.processes.carrierState = async () => 'dirty'
    const stopped = await service.stop({ runId: started.runId, force: true })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.outcome, 'stopUnconfirmedCleanup', `实测 ${stopped.outcome}`)
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'stop-unconfirmed-cleanup')
    assert.equal(record.failureMark, null, 'cleanup 不带失败标记')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-34 failed-spawn / failed-exit 分界(L350:主命令有没有被确认进入 running) ----

test('ACC-LIFE-34 分界 failed-spawn 侧:主命令未被确认进入 running 时拉起失败落 failed-spawn 且 cleared 为真', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-34a-'))
  // spawn 被测试拒绝:主命令拉不起来,从未进入 running
  const service = startService({ dir, workspaceShape: workspaceOf(dir), transform: () => null })
  try {
    await service.init()
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    const record = await waitFor(service, started.runId, ['failed-spawn'])
    assert.equal(record?.state, 'failed-spawn', `实测 ${record?.state}`)
    assert.equal(record.cleared, true, '拉起失败发生在清空点之后,cleared 为真')
    assert.equal(record.failureMark, 'failed-spawn')
    assert.equal(record.failureStage, '拉起', `实测 ${record.failureStage}`)
    assert.equal(record.exitCode, -1, '未跑起主命令的失败终态退出码统一为 -1')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('ACC-LIFE-34 分界 failed-exit 侧:确认进入 running 后立刻退出不落 failed-spawn', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-b', workspace: 'w' })
    const record = await waitFor(service, started.runId, TERMINAL_STATES)
    assert.equal(record.state, 'exited', `实测 ${record.state};确认 running 后的退出按归属表落终态,不落 failed-spawn`)
    assert.equal(record.failureMark, null)
    assert.equal(record.failureStage, null, '正常退出不写失败阶段')
  })
})

// ---- ACC-LIFE-35 孤儿按钮逐格相同 + 配置级动作 config/not-found(L395) ----

test('ACC-LIFE-35 孤儿记录的配置级动作一律 config/not-found,记录级出口照常可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-35-'))
  const shape = workspaceOf(dir)
  const service = startService({ dir, workspaceShape: shape })
  try {
    await service.init()
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    shape.configs = [] // 配置删除
    for (const attempt of [
      await service.runAction('start', { configId: 'c-a' }, { workspace: 'w' }),
      await service.runAction('restart', { runId: started.runId }, { workspace: 'w' }),
    ]) {
      assert.equal(attempt.ok, false)
      assert.equal(attempt.code, 'config/not-found', `实测 ${attempt.code}(先于 run/conflict)`)
    }
    // 记录级动作照常可用:孤儿不失去出口(L395 最后一句)
    const stopped = await service.runAction('stop', { runId: started.runId, force: true }, { workspace: 'w' })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    const listed = await service.runAction('list', {}, {})
    assert.equal(listed.ok, true)
    assert.equal(listed.runs.length, 1, '孤儿记录仍在 list 里')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-17 重启停止段 stop 取消重启(L337) ----

const withStuckService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-stop-'))
  const stuck = makeStuckChild()
  const service = createService({
    dataDir: dir,
    spawnProcess: () => stuck.child,
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  try {
    await service.init()
    await fn({ service, release: stuck.release })
  } finally {
    stuck.release()
    await service.shutdown()
    await safeRm(dir)
  }
}

const waitForForce = async (service, runId) => {
  for (let i = 0; i < 200; i += 1) {
    if (service.processes.isStoppingByForce(runId)) return
    await delay(20)
  }
  assert.fail('未进入强制停止阶段')
}

test('ACC-LIFE-17 重启停止段调 stop 一律取消重启,带不带 force 结果相同', async () => {
  for (const force of [false, true]) {
    await withStuckService(async ({ service, release }) => {
      const started = await service.start({ configId: 'c-a', workspace: 'w' })
      await waitForRunning(service, started.runId)
      const restarted = await service.restart(started.runId, { workspace: 'w' })
      assert.equal(restarted.ok, true, JSON.stringify(restarted))
      assert.deepEqual([restarted.state, restarted.restartTransaction], ['stopping', 'stopping'], `实测 ${JSON.stringify(restarted)}(同证 ACC-LIFE-52)`)
      const stopping = service.stop({ runId: started.runId, force })
      await waitForForce(service, started.runId)
      release()
      const result = await stopping
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.notEqual(result.outcome, 'alreadyStopping', `force=${force} 实测 ${result.outcome}`)
      assert.equal(result.reason, 'restart-cancelled', `force=${force} 实测 ${JSON.stringify(result.reason)}`)
      const record = await waitFor(service, started.runId, ['stopped', ...TERMINAL_STATES])
      assert.equal(record.state, 'stopped', `force=${force} 实测 ${record.state}`)
      assert.equal(record.restartTransaction, null, '重启取消后事务为 null')
      assert.equal(record.failureMark, null, '停止段退出不带失败标记')
    })
  }
})

test('ACC-LIFE-17 强制停止已在执行中返回 alreadyStopping 且同样取消重启', async () => {
  await withStuckService(async ({ service, release }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    const restarted = await service.restart(started.runId, { workspace: 'w' })
    assert.equal(restarted.ok, true)
    assert.deepEqual([restarted.state, restarted.restartTransaction], ['stopping', 'stopping'])
    await waitForForce(service, started.runId)
    const handleOf = service.processes.handleOf(started.runId)
    assert.equal(handleOf?.forceSent, true, '自动升级后强制信号已发出')
    const result = await service.stop({ runId: started.runId, force: true })
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'alreadyStopping', `实测 ${result.outcome}`)
    assert.equal(result.reason, 'restart-cancelled', 'alreadyStopping 同样取消重启,reason 为 restart-cancelled')
    assert.equal(service.recordOf(started.runId)?.restartTransaction, null, 'alreadyStopping 已把重启意图作废')
    release()
    const stopped = await waitFor(service, started.runId, TERMINAL_STATES)
    assert.equal(stopped.state, 'stopped')
    assert.equal(stopped.failureMark, null)
  })
})

// ---- ACC-LIFE-18 停止段超时自动升级不取消重启(L337) ----

test('ACC-LIFE-18 停止段超时自动升级后 restartTransaction 仍为 stopping;升级后取消只作废重启意图', async () => {
  await withStuckService(async ({ service, release }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    const restarted = await service.restart(started.runId, { workspace: 'w' })
    assert.equal(restarted.ok, true)
    await waitForForce(service, started.runId)
    const midRecord = service.recordOf(started.runId)
    assert.deepEqual([midRecord?.state, midRecord?.restartTransaction], ['stopping', 'stopping'], `实测 ${JSON.stringify(midRecord)};超时升级后仍是 stopping+stopping`)
    // 升级后点「取消重启」:只作废重启意图,进行中的强制停止继续到退出
    const result = await service.stop({ runId: started.runId, force: false })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.reason, 'restart-cancelled', '取消重启的 stop 带 restart-cancelled')
    release()
    const finalRecord = await waitFor(service, started.runId, ['stopped', ...TERMINAL_STATES])
    assert.equal(finalRecord?.state, 'stopped', `实测 ${finalRecord?.state}`)
    assert.equal(finalRecord?.restartTransaction, null)
    assert.equal(finalRecord?.failureMark, null, '强制停止造成的退出不带失败标记')
  })
})

// ---- ACC-LIFE-19 停止段落 live 的同一时刻 restartTransaction 置 null(L337) ----

test('ACC-LIFE-19 停止段落 live 的同一时刻 restartTransaction 变为 null,重启意图不再保留', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    // 优雅信号发不出去:当场落 live(unconfirmedLiveNow,service.mjs L2729-L2734)
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const restarted = await service.restart(started.runId, { workspace: 'w' })
    assert.equal(restarted.ok, true)
    assert.deepEqual([restarted.state, restarted.restartTransaction], ['stopping', 'stopping'])
    // unconfirmedLiveNow 是同步更新:落 live 的同一时刻 restartTransaction 已是 null
    const record = await waitFor(service, started.runId, ['stop-unconfirmed-live'])
    assert.deepEqual([record.state, record.restartTransaction], ['stop-unconfirmed-live', null], `实测 ${JSON.stringify(record)}`)
    // 重启意图不再保留:不再排队、旧实例退出后不进入准备段
    assert.equal(record.queued, false, '落 live 后不再排队')
    await delay(120)
    assert.notEqual(service.recordOf(started.runId)?.state, 'restarting', '重启意图已作废,不得进入准备段')
    assert.equal(service.recordOf(started.runId).restartTransaction, null)
  })
})

// ---- ACC-LIFE-20 准备段全程 restarting/preparing(L338) ----

const assertPreparing = (record, queued) => {
  assert.deepEqual([record.state, record.restartTransaction], ['restarting', 'preparing'])
  assert.equal(record.queued, queued)
  assert.equal(record.queuePosition, queued ? 1 : null)
  const stop = buttonTableOf(record).find((cell) => cell.id === 'stop')
  assert.equal(stop.enabled, true)
  assert.equal(stop.text, '取消重启')
}

const withQueuedRestart = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-restart-'))
  const { service, spawned, waitForSpawn } = startControlledLifeService({ dir, workspaceShape: shapeWithPrepare(dir) })
  const starts = []
  const start = (configId) => {
    const pending = service.start({ configId, workspace: 'w' })
    starts.push(pending)
    return pending
  }
  try {
    await boundedLife(service.init(), '服务初始化')
    // start 会等队列推进结束，先放行构建，再等请求返回。
    const first = start('c-a')
    const firstBuild = await waitForSpawn('c-a-build')
    firstBuild.release()
    const oldMain = await waitForSpawn('c-a-main')
    const started = await boundedLife(first, 'A 首次启动')
    assert.equal(started.ok, true, JSON.stringify(started))
    const { runId } = started
    const running = await waitForRecord(service, runId, (record) => record?.state === 'running')

    const holder = start('c-b')
    const bBuild = await waitForSpawn('c-b-build')
    const restarted = await boundedLife(service.restart(runId, { workspace: 'w' }), '受理 A 重启')
    assert.equal(restarted.ok, true, JSON.stringify(restarted))
    assert.deepEqual([restarted.state, restarted.restartTransaction], ['stopping', 'stopping'])
    oldMain.release()
    const queued = await waitForRecord(service, runId, (record) => record?.restartTransaction === 'preparing' && record.queued)
    assertPreparing(queued, true)
    assert.equal(queued.cleared, true, '准备段排队保留上一轮日志')
    assert.equal(queued.runSeq, running.runSeq)
    await fn({ service, runId, bBuild, waitForSpawn, start })
    const held = await boundedLife(holder, 'B 启动完成')
    assert.equal(held.ok, true, JSON.stringify(held))
  } finally {
    for (const child of spawned) child.release()
    try {
      await boundedLife(Promise.all([service.shutdown(), Promise.allSettled(starts)]), '服务关闭和启动请求收尾')
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  }
}

test('ACC-LIFE-20 准备段全程 state=restarting 且 restartTransaction=preparing,按钮文案为「取消重启」', async () => {
  await withQueuedRestart(async ({ service, runId, bBuild, waitForSpawn }) => {
    bBuild.release()
    const nextBuild = await waitForSpawn('c-a-build', 2)
    assertPreparing(service.recordOf(runId), false)
    nextBuild.release()
    await waitForSpawn('c-a-main', 2)
    const running = await waitForRecord(service, runId, (record) => record?.state === 'running')
    assert.equal(running.restartTransaction, null)
  })
})

// ---- ACC-LIFE-21 准备段取消后记录删除,再点运行是新 runId(L338) ----

test('ACC-LIFE-21 准备段取消后记录删除且重启意图随记录作废,再点运行是新 runId', async () => {
  await withQueuedRestart(async ({ service, runId, bBuild, waitForSpawn, start }) => {
    const stopped = await boundedLife(service.stop({ runId }), '取消 A 重启')
    assert.equal(stopped.ok, true)
    assert.equal(stopped.outcome, 'cancelled', `实测 ${stopped.outcome}`)
    assert.equal(stopped.reason, 'restart-cancelled', `实测 ${JSON.stringify(stopped.reason)}`)
    assert.equal(service.recordOf(runId), null, '记录被删除,重启意图随记录作废')
    assert.equal((await boundedLife(service.stop({ runId }), '查询旧记录')).code, 'run/not-found')

    const starting = start('c-a')
    bBuild.release()
    const nextBuild = await waitForSpawn('c-a-build', 2)
    nextBuild.release()
    await waitForSpawn('c-a-main', 2)
    const next = await boundedLife(starting, 'A 重新运行')
    assert.equal(next.ok, true, JSON.stringify(next))
    assert.notEqual(next.runId, runId, '再点运行是新 runId')
    await waitForRecord(service, next.runId, (record) => record?.state === 'running')
    assert.equal(service.recordOf(runId), null, '放行 B 后旧重启未复活')
  })
})

// ---- ACC-LIFE-07 排队 FIFO(queue.mjs,第 5 节 L345) ----

test('ACC-LIFE-07 排队 FIFO:先进先出与名额取放', () => {
  const queue = createQueue()
  assert.equal(queue.acquire(), null, '空队列取名额得 null')
  assert.equal(queue.enqueue('r1'), 1)
  assert.equal(queue.enqueue('r2'), 2)
  assert.equal(queue.enqueue('r1'), 1, '重复入队返回现有位置,不重复排队')
  assert.deepEqual(queue.snapshot(), ['r1', 'r2'])
  assert.equal(queue.positionOf('r2'), 2)
  assert.equal(queue.acquire(), 'r1', 'FIFO 取最前')
  assert.equal(queue.isIdle(), false)
  assert.equal(queue.acquire(), null, '名额被占时取不到')
  assert.equal(queue.cancel('r3'), false, '取消不存在的条目返回 false')
  assert.equal(queue.cancel('r2'), true)
  assert.equal(queue.isEmpty(), true)
  assert.deepEqual(queue.positions({ activeRunId: 'r1' }), [{ runId: 'r1', queuePosition: null }])
  assert.equal(queue.release(), 'r1', '释放名额返回刚完成的那条')
  assert.equal(queue.isIdle(), true)
  assert.equal(queue.acquire(), null)
})

// ---- ACC-LIFE-12 复用落终态不写中断前状态;放弃确认写历史且受理清空(L446/L455) ----

test('ACC-LIFE-12 复用记录落终态时历史提示不写中断前状态,放弃确认写实例标识且受理时清空', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-12-'))
  // c-a 改成「写失败即退」:第一轮常驻,只有放弃确认销毁输出管道后的下一次写出才以
  // EPIPE 退出——进程退出严格后置于放弃确认,高负载下 finishRun 不可能抢先落终态;
  // 第二轮经 R2 环境标记切换为定时自退,复用记录能跑完落 exited
  const shape = workspaceOf(dir)
  shape.configs[0] = { ...shape.configs[0], args: ['-e', 'if(process.env.R2==="1"){setTimeout(()=>process.exit(0),400)}setInterval(()=>process.stdout.write("t",e=>{if(e)process.exit(7)}),50)'] }
  const service = startService({ dir, workspaceShape: shape })
  try {
    await service.init()
    // 第一轮:running 被「信号发不出去」落 live(带 interruptedFrom=running)→ 放弃确认 → failed-exit
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await service.stop({ runId: started.runId })
    service.store.update(started.runId, { interruptedFrom: 'running' })
    const abandoned = await service.abandon(started.runId)
    assert.equal(abandoned.ok, true)
    const withNote = service.recordOf(started.runId)
    assert.match(String(withNote.history ?? ''), /已放弃退出确认,进程可能仍存活,DSH 不再管理它/, '放弃确认的原因写进历史提示')
    assert.match(String(withNote.history ?? ''), /实例标识 [0-9a-f]{8,}/, '放弃确认的实例标识写进历史提示')
    // 第二轮:复用记录正常跑完一轮;落终态时历史提示里不得再出现中断前状态,也不带第一轮的放弃文案
    shape.configs[0].options.env = { R2: '1' }
    const second = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(second.ok, true)
    assert.equal(second.runId, started.runId, 'failed-* 后复用 runId(同证 ACC-LIFE-41)')
    assert.equal(service.recordOf(started.runId).history, null, '受理运行时历史提示清空')
    const finished = await waitFor(service, started.runId, TERMINAL_STATES, { timeoutMs: 10 * 1000 })
    assert.equal(finished.state, 'exited')
    assert.equal(finished.history, null, '复用记录落终态时历史提示不写中断前状态、不残留旧文案')
    assert.equal(finished.interruptedFrom, null)
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-48 归属表三行 × 推进路径共用一张表(L436-L442) ----

test('ACC-LIFE-48 归属表三行逐格:各推进路径共用 promotedTerminalOf', () => {
  const cases = [
    [null, false, ['exited', 'failed-exit', 'failed-exit']],
    [null, true, ['stopped', 'stopped', 'stopped']],
    ['running', false, ['failed-exit', 'failed-exit', 'failed-exit']],
    ['stopping', false, ['failed-exit', 'failed-exit', 'failed-exit']],
    ['stopping', true, ['failed-exit', 'failed-exit', 'failed-exit']],
  ]
  for (const [from, stopAccepted, states] of cases) {
    for (const [index, exitCode] of [0, 1, -1].entries()) {
      const state = states[index]
      const wanted = { state, failureMark: state === 'failed-exit' ? state : null }
      assert.deepEqual(promotedTerminalOf(from, exitCode, stopAccepted), wanted, `interruptedFrom=${from}, exitCode=${exitCode}`)
      const base = {
        ...createRecord({ runId: 'r', configId: 'c', workspace: 'w', now: null }),
        interruptedFrom: from,
        exitCode,
      }
      const fromLive = applyPromotion({ ...base, state: 'stop-unconfirmed-live' }, { exitCode, stopAccepted })
      assert.deepEqual([fromLive.state, fromLive.failureMark], [wanted.state, wanted.failureMark], `live 推进 from=${from}, exitCode=${exitCode}`)
      const fromCleanup = applyPromotion({ ...base, state: 'stop-unconfirmed-cleanup' }, { exitCode, stopAccepted })
      assert.deepEqual([fromCleanup.state, fromCleanup.failureMark], [wanted.state, wanted.failureMark], `cleanup 推进 from=${from}, exitCode=${exitCode}`)
    }
  }
  // 放弃确认不看归属表:一律 failed-exit 带标记
  for (const from of ['stopping', null, 'running']) {
    const base = { ...createRecord({ runId: 'r', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: from }
    const abandoned = applyAbandon(base)
    assert.deepEqual([abandoned.state, abandoned.failureMark, abandoned.interruptedFrom], ['failed-exit', 'failed-exit', null], `from=${from} 放弃确认一律 failed-exit`)
  }
  // 承载未清理不看归属表,一律 cleanup(applyCarrierDirty)
  for (const from of ['stopping', null, 'running']) {
    const base = { ...createRecord({ runId: 'r', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: from }
    assert.equal(applyCarrierDirty(base).state, 'stop-unconfirmed-cleanup', `from=${from} 承载未清理一律 cleanup`)
  }
})

// ---- ACC-LIFE-31 停止回执与停止意图分离 ----

test('ACC-LIFE-31 进入停止路径不能替代有效回执，宿主中断仍优先', () => {
  assert.equal(isStopPath('stopping'), true)
  for (const state of ['running', 'queued', 'building', 'starting', 'restarting', 'stop-unconfirmed-live', 'exited', 'stopped']) {
    assert.equal(isStopPath(state), false, `${state} 不在停止路径`)
  }
  assert.equal(terminalStateOf({ state: 'stopping', exitCode: 1 }), 'failed-exit')
  assert.equal(terminalStateOf({ state: 'stopping' }), 'failed-exit')
  assert.equal(terminalStateOf({ stopAccepted: true, exitCode: 0 }), 'stopped')
  assert.equal(terminalStateOf({ interrupted: true, stopAccepted: true, exitCode: 0 }), 'failed-exit')
  assert.equal(terminalStateOf({ exitCode: 2 }), 'failed-exit')
  assert.equal(terminalStateOf({ exitCode: 0 }), 'exited')
})

// ---- ACC-LIFE-37 原始日志未被删除(L331-L332) ----

test('ACC-LIFE-37 准备中断与排队取消后原始日志文件原样留在磁盘上', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-37-'))
  const shape = workspaceOf(dir)
  const service = startService({ dir, workspaceShape: shape })
  try {
    await service.init()
    // 第一轮跑完并正常退出:日志文件在磁盘上有这一代的内容
    const first = await service.start({ configId: 'c-out', workspace: 'w' })
    await waitFor(service, first.runId, TERMINAL_STATES)
    const logFile = logPathIn(dir, 'w', 'c-out')
    const contentAfterFirstRun = await readFile(logFile, 'utf8')
    assert.ok(contentAfterFirstRun.length > 0, '第一轮的日志已在磁盘上')
    // 第二轮:占住名额让记录排队,再取消排队
    service.queue.enqueue('holder')
    service.queue.acquire()
    const waiting = await service.start({ configId: 'c-out', workspace: 'w' })
    assert.equal(waiting.ok, true)
    assert.equal(waiting.queued, true)
    assert.equal(await readFile(logFile, 'utf8'), contentAfterFirstRun, '排队期间日志未被清空')
    await service.stop({ runId: waiting.runId })
    assert.equal(service.recordOf(waiting.runId), null, '取消后记录删除')
    assert.equal(await readFile(logFile, 'utf8'), contentAfterFirstRun, '原始日志未被删除或清空,上一轮内容原样保留')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-41 cleanup 不阻止再次运行且复用记录,历史提示写旧承载(L453-L455) ----

test('ACC-LIFE-41 cleanup 记录被受理运行时复用原 runId,旧承载实例标识写入历史提示', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life-41-'))
  const shape = { ...workspaceOf(dir), configs: [{ ...workspaceOf(dir).configs[0], targetId: 't-container' }] }
  const transform = (spec) =>
    spec.argv?.[0] === 'docker' && spec.argv?.[1] === 'rm'
      ? { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
      : { ...spec, argv: [process.execPath, '-e', 'setInterval(()=>{}, 1000)'] }
  const service = startService({ dir, workspaceShape: shape, transform })
  try {
    await service.init()
    const savedTarget = await service.runAction('target.save', { target: { type: 'docker-local', image: 'alpine', name: '容器' } }, {})
    assert.equal(savedTarget.ok, true, JSON.stringify(savedTarget))
    shape.configs[0].targetId = savedTarget.targetIds[0]
    shape.configs[0].options = { cwd: '/work', env: {} }
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    // 信号发不出去落 live,再制造「退出但承载未清理」直接落 cleanup
    service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await service.stop({ runId: started.runId })
    assert.equal(service.recordOf(started.runId).state, 'stop-unconfirmed-live')
    // 真让进程退出(退出事件只从 live 记录上扫过,不改记录),再探测:模拟引擎报脏承载 → cleanup
    service.processes.handleOf(started.runId)?.child?.terminate?.()
    await delay(80)
    service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
    service.processes.carrierState = async () => 'dirty'
    await service.listReport()
    const cleanupRecord = service.recordOf(started.runId)
    assert.equal(cleanupRecord.state, 'stop-unconfirmed-cleanup', '前置:记录落 cleanup')
    // cleanup 不阻止再次运行:start 受理并复用
    const again = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.equal(again.runId, started.runId, '复用原记录与 runId')
    const reused = service.recordOf(started.runId)
    assert.equal(reused.state, 'running', '受理后照常推进')
    assert.match(String(reused.history ?? ''), /清理未确认,实例标识 [0-9a-f]{8,}/, `旧承载残留写入历史提示,实测 ${JSON.stringify(reused.history)}`)
    assert.equal(reused.failureMark, null, 'cleanup 本来就没有失败标记')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- ACC-LIFE-52 state 取内部状态名;restart 受理返回 state=stopping 与事务 stopping(L801) ----

test('卸载遇到重启停止段：排空旧进程后不可补拉新命令，保留中断前状态', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-stop-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  let spawns = 0
  const stuck = makeStuckChild()
  const service = createService({
    dataDir: dir,
    loadWorkspace: async () => workspaceOf(dir),
    spawnProcess: () => {
      spawns += 1
      return stuck.child
    },
  })
  await service.init()
  const { runId } = await service.start({ configId: 'c-a', workspace: 'w' })
  await waitForRunning(service, runId)
  const restarted = await service.runAction('restart', { runId }, { workspace: 'w' })
  assert.equal(restarted.restartTransaction, 'stopping')
  const shutdown = service.shutdown()
  stuck.release()
  await shutdown
  assert.equal(service.store.byRunId(runId)?.state, 'stop-unconfirmed-live')
  assert.equal(service.store.byRunId(runId)?.interruptedFrom, 'stopping')
  assert.equal(spawns, 1)
})

test('ACC-LIFE-52 list 的 state 取内部状态名;restart 受理返回 state=stopping 与 restartTransaction=stopping', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    await waitForRunning(service, started.runId)
    const listed = await service.runAction('list', {}, {})
    assert.equal(listed.ok, true)
    const row = listed.runs.find((item) => item.runId === started.runId)
    assert.equal(row.state, 'running', `list 的 state 取内部状态名,实测 ${row.state}`)
    assert.equal(row.restartTransaction, null, '非重启事务为 null')
    const restarted = await service.runAction('restart', { runId: started.runId }, { workspace: 'w' })
    assert.equal(restarted.ok, true, JSON.stringify(restarted))
    assert.deepEqual(
      [restarted.state, restarted.restartTransaction, restarted.queued],
      ['stopping', 'stopping', false],
      `restart 受理返回 stopping+stopping,实测 ${JSON.stringify(restarted)}`,
    )
  })
})
