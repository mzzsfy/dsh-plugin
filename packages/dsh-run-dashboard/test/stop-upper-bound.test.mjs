// §12 L819:stop 的生产阻塞上界三格;测试注入短上界避免每次回归实等。
//
// 这个上界是墙钟 60 秒,不能真的等它用真实进程(Windows 上 taskkill 会作用到真实 pid,
// 且会莫名多等一分钟)。夹具因此用一条「不可终止的假进程」:
//   - spawn 返回的句柄只实现宿主合同里的 done/waitForExit/terminate,没有任何真实 pid;
//   - waitForExit 只在本用例的「放行」之后才 resolve,进程探测在阻塞期间永远「问不出结论」,
//     stop 只能一路阻塞到上界;
//   - terminate() 什么都不做,测试不调用任何真实进程的终止,不碰 taskkill/killTree;
//   - 收尾时先把放行开关放掉,再 shutdown,settleLive 之后的收尾不会去杀任何东西。
//
// 每条用例各自建一份隔离的临时目录与 service,互不共享状态;用例串行执行(node:test 默认)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { ERR, REUSED_DETAIL, STOP_BLOCK_BOUND_MS, STOP_OUTCOME, createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

// 一条可运行的配置:不真的拉起任何东西(所有 spawn 都走下面那个假进程)
const CONFIG_ID = 'c-bound'
const WORKSPACE_DIR = 'ws-bound'
const TEST_STOP_BLOCK_BOUND_MS = 100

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

// 一个「越等越慢」的假进程:waitForExit 与 done 都不 resolve,只有本用例显式放行才醒
function makeStuckProcess() {
  let observations = 0
  let release
  const released = new Promise((resolve) => {
    release = resolve
  })
  const child = {
    stdin: undefined,
    // 空的可读管道:没有任何输出,也不会有 end/close 事件
    stdout: undefined,
    stderr: undefined,
    done: released.then(() => ({ exitCode: 0, signal: null })),
    terminate() {
      // 什么都不做:这不是真实进程,终止对它没有意义
    },
    waitForExit: async () => {
      observations += 1
      await released
      return true
    },
  }
  return { child, release: () => release(), observations: () => observations }
}

const waitFor = async (fn, timeoutMs, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

// 用隔离临时目录建 service:一条带 tasks.json 的工作区 + 一条可运行配置。
// spawnProcess 永远返回那条「不可终止的假进程」,所以 start 之后记录停在 running 且进程永不退出。
async function makeService() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-stop-bound-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, WORKSPACE_DIR)
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 工作区里放一份 DSH 账本(tasks 任务 + 补充文件各一条):账本里的配置才是 runnable 的,
  // 只在 tasks.json 里写任务会被对账算成「未归属任务」,start 按 config/not-found 拒绝
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify(
      {
        version: '2.0.0',
        tasks: [{ label: 'bound', type: 'process', command: 'never-run', args: [] }],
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
            label: 'bound',
            task: { taskLabel: 'bound', command: 'never-run', args: [] },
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
    // 停止阶梯给最宽时长:强制停止若先到期,记录会先落 live,
    // waitStopSettled 就走不到「60 秒到期」那一支,用例就测错了路径
    timings: () => ({ gracefulMs: 60 * 1000, forceMs: 60 * 1000 }),
    stopBlockBoundMs: TEST_STOP_BLOCK_BOUND_MS,
  })
  await service.init()
  return { dir, dataDir, workspace, service, stuck }
}

// 起一条 running 记录:假进程永不退出,记录一直停在 running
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

// 三格共用的收尾判断口径:ok/outcome/reason/state 或业务错误码
const assertVerdict = (result, { outcome, reason, state, detail }) => {
  assert.equal(result.outcome, outcome, `outcome 必须为 ${outcome}:${JSON.stringify(result)}`)
  assert.equal(result.reason, reason, `reason 必须为 ${reason}:${JSON.stringify(result)}`)
  if (state !== undefined) assert.equal(result.state, state, `state 必须为 ${state}:${JSON.stringify(result)}`)
  if (detail !== undefined) assert.equal(result.detail, detail, `detail 必须为 ${detail}:${JSON.stringify(result)}`)
}

// 等记录进入 stopping:stop 发起后才会出现,是改记录断言的起点
const waitStopping = async (service, runId) => {
  const stopping = await waitFor(() => (service.recordOf(runId)?.state === 'stopping' ? true : null), 5 * 1000)
  assert.ok(stopping, 'stop 发起后记录必须先进入 stopping')
}

// ---- 第 1 格:到达阻塞上界,记录仍是活动态且进程探测不到退出 ----

test('到达注入的阻塞上界,进程探测不到退出:记录落 stop-unconfirmed-live', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    // 生产默认上界仍由公开常量锁定
    assert.equal(STOP_BLOCK_BOUND_MS, 60 * 1000, 'STOP_BLOCK_BOUND_MS 必须是 60 * 1000')

    const t0 = Date.now()
    const verdict = await fx.service.stop({ runId })
    const elapsed = Date.now() - t0
    // 返回时刻 ≥ 启动时刻 + 注入上界:阻塞确实等满了测试上界
    assert.ok(elapsed >= TEST_STOP_BLOCK_BOUND_MS, `stop 阻塞时长必须 ≥ 上界,实际 ${elapsed}ms`)
    assertVerdict(verdict, { outcome: STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, reason: null, state: 'stop-unconfirmed-live' })
    // 记录此刻真的落成 live(落 live 与返回是同一时刻)
    assert.equal(fx.service.recordOf(runId)?.state, 'stop-unconfirmed-live')
    assert.equal(fx.stuck.observations(), 1, '整个阻塞期只观察一次宿主管理范围')
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await safeRm(fx.dir)
  }
})

test('反复探测超时和零预算快照不向未退出的宿主叠加观察', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    const manager = fx.service.processes
    for (const budget of [0, 1, 1, 1, 0]) {
      assert.equal((await manager.probeExit(runId, budget)).reason, 'probe-timeout')
    }
    assert.equal(fx.stuck.observations(), 1)
    const pending = manager.probeExit(runId, 1000)
    fx.stuck.release()
    assert.equal((await pending).state, 'exited')
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await safeRm(fx.dir)
  }
})

// ---- 第 2 格:到期那一刻记录已经不是活动态 ----

test('阻塞期间记录被别的路径推进成已确认终态:返回 stopped 不再等剩余上界', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    const t0 = Date.now()
    const pending = fx.service.stop({ runId })
    await waitStopping(fx.service, runId)
    // 模拟「被探测推进 / 被放弃确认」:阻塞期间记录离开 running/stopping 落成已确认终态。
    // 这一支不需要改代数,走的是 waitStopSettled 的「到期时按记录此刻的情况」三分的状态分支
    fx.service.store.update(runId, { state: 'stopped', queued: false, queuePosition: null })
    const verdict = await pending
    // 阻塞期间记录已被推进成已确认终态:按记录此刻情况返回「已停止」,不再等剩余上界
    assertVerdict(verdict, { outcome: STOP_OUTCOME.STOPPED, reason: null, state: 'stopped' })
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await safeRm(fx.dir)
  }
})

test('到期那一刻记录正被新的运行复用(准备态):返回 alreadyStopped,reason 取复用态并带 detail', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    const pending = fx.service.stop({ runId })
    await waitStopping(fx.service, runId)
    // 被新的一次运行复用的样子:记录停在准备态四值之一。这里取重启准备段 restarting,
    // 顺带守住「restartTransaction 只认 restarting+preparing 这一种组合」的契约
    fx.service.store.update(runId, { state: 'restarting', queued: true, restartTransaction: 'preparing' })
    const verdict = await pending
    assertVerdict(verdict, {
      outcome: STOP_OUTCOME.ALREADY_STOPPED,
      reason: 'restarting',
      state: 'restarting',
      detail: REUSED_DETAIL,
    })
    assert.equal(verdict.detail, '记录已被新的一次运行复用')
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await safeRm(fx.dir)
  }
})

// ---- 第 3 格:到期那一刻记录已被清理 ----

test('到期那一刻记录已被清理:返回 alreadyStopped(记录已不在,run/not-found 由调用准入给出)', async () => {
  const fx = await makeService()
  try {
    const runId = await startStuck(fx.service, fx.workspace)
    const pending = fx.service.stop({ runId })
    await waitStopping(fx.service, runId)
    // 「记录已被清理」:store.remove 直接删记录(与 run.clear 同一结果面),并把 runId 记入 tombstones
    fx.service.store.remove(runId, 'cleared')
    assert.equal(fx.service.recordOf(runId), null, '记录删掉之后 recordOf 必须为空')
    const verdict = await pending
    // 记录在阻塞期间被清掉:waitStopSettled 看到 record===null 返回 alreadyStopped(记录已在准入那一刻存在)
    assert.ok(verdict.ok !== false, `记录被清理后本次调用按 alreadyStopped 结束:${JSON.stringify(verdict)}`)
    assert.equal(verdict.outcome, STOP_OUTCOME.ALREADY_STOPPED, JSON.stringify(verdict))
    // 之后再按 runId 调任何 run 动作都必须 run/not-found(准入先看记录在不在)
    const again = await fx.service.stop({ runId })
    assert.equal(again.ok, false, JSON.stringify(again))
    assert.equal(again.code, ERR.RUN_NOT_FOUND, JSON.stringify(again))
  } finally {
    fx.stuck.release()
    await fx.service.shutdown()
    await delay(60)
    await safeRm(fx.dir)
  }
})
