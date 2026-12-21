// ACC-LIFE-60: 强停未确认；公开 stop 返回 live 后放弃，再停返回 failed-exit。
//
// 为什么用短时真实计时而不 mock.timers：
//   - 生产 waitStopSettled 轮询等待走 node:timers/promises 的 delay()，node:test 的 mock.timers
//     不接管它；mock 时钟推进后记录仍停在 running，只会造成假失败。
//   - 注入较短的 stop timings（不改生产 STOP_BLOCK_BOUND_MS 常量）后整条真实链路仅数百毫秒，
//     足以覆盖真实时序；假进程无 pid，不拉真实进程、不碰网络。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { ABANDON_NOTE, STOP_OUTCOME, createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { badgeTextOfRun, failureTitleOf } from '../src/client-list/format.js'

const CONFIG_ID = 'c-life60'
const WORKSPACE_DIR = 'ws-life60'
const GRACEFUL_MS = 300
// 首轮强停超过注入上界后由公开停止返回；随后才放弃确认。
const FORCE_MS = 600
const EXPECTED_ABANDON = {
  state: 'failed-exit',
  failureMark: 'failed-exit',
  failureStage: '退出',
  failureDetail: '用户放弃确认，退出未被确认',
  exitCode: null,
}

function makeStuckProcess() {
  let terminateCalls = 0
  const waiters = new Set()
  const child = {
    done: new Promise(() => {}),
    terminate() {
      terminateCalls += 1
    },
    waitForExit(signal) {
      return new Promise((resolve) => {
        const wake = (value) => {
          signal?.removeEventListener?.('abort', onAbort)
          waiters.delete(wake)
          resolve(value)
        }
        const onAbort = () => wake(false)
        signal?.addEventListener?.('abort', onAbort, { once: true })
        waiters.add(wake)
      })
    },
  }
  return {
    child,
    release() {
      const pending = [...waiters]
      waiters.clear()
      for (const wake of pending) wake(true)
    },
    terminateCalls: () => terminateCalls,
  }
}

async function makeService(t, stamp = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life60-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, WORKSPACE_DIR)
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'life60', type: 'process', command: 'never-run', args: [] }] }),
  )
  await writeFile(
    join(workspace, '.vscode', 'dsh-tasks.json'),
    JSON.stringify({
      version: 1,
      txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
      migration: null,
      groups: [],
      retiredIds: [],
      configs: [{ configId: CONFIG_ID, label: 'life60', task: { taskLabel: 'life60', command: 'never-run', args: [] }, order: 0 }],
    }),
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
    timings: () => ({ gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS }),
  })
  await service.init()
  t.after(async () => {
    stuck.release()
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { dir, workspace, service, stuck, stamp }
}

async function waitFor(fn, timeoutMs, stepMs = 10) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

async function startStuck(fx) {
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, `start 必须成功:${JSON.stringify(started)}`)
  const running = await waitFor(() => (fx.service.recordOf(started.runId)?.state === 'running' ? true : null), 5000)
  assert.ok(running, `start 之后应进入 running,实际 ${fx.service.recordOf(started.runId)?.state}`)
  return started.runId
}

test('ACC-LIFE-60 公开停止返回 live 后放弃确认，再次 stop 返回 alreadyStopped(reason=failed-exit)', async (t) => {
  const fx = await makeService(t)
  const runId = await startStuck(fx)

  // 停一次：force 强停；forceMs 到期后 waitStopSettled 进入轮询，尚未落 live。
  const pendingStop = fx.service.stop({ runId, force: true })
  assert.equal(fx.service.recordOf(runId)?.state, 'running', 'force stop 不从 stopping 开始')
  await waitFor(() => (fx.stuck.terminateCalls() === 1 ? true : null), 1000)
  assert.equal(fx.stuck.terminateCalls(), 1, '强制停止发一次 terminate 信号')
  const stopVerdict = await pendingStop
  assert.equal(stopVerdict.ok, true, JSON.stringify(stopVerdict))
  assert.equal(stopVerdict.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(stopVerdict))
  assert.equal(fx.service.recordOf(runId)?.state, 'stop-unconfirmed-live')
  // 放弃确认：允许的唯一状态是 stop-unconfirmed-live。
  const abandoned = await fx.service.abandon(runId)
  assert.equal(abandoned.ok, true, `放弃确认应成功:${JSON.stringify(abandoned)}`)
  assert.equal(abandoned.state, EXPECTED_ABANDON.state, JSON.stringify(abandoned))
  assert.equal(abandoned.failureMark, EXPECTED_ABANDON.failureMark, JSON.stringify(abandoned))

  const after = fx.service.recordOf(runId)
  assert.equal(after?.state, EXPECTED_ABANDON.state, JSON.stringify(after))
  assert.equal(after?.failureMark, EXPECTED_ABANDON.failureMark, JSON.stringify(after))
  assert.equal(after?.failureStage, EXPECTED_ABANDON.failureStage, JSON.stringify(after))
  assert.equal(after?.failureDetail, EXPECTED_ABANDON.failureDetail, JSON.stringify(after))
  assert.equal(after?.exitCode, EXPECTED_ABANDON.exitCode, JSON.stringify(after))
  assert.match(String(after?.history ?? ''), new RegExp(ABANDON_NOTE), `历史应写放弃说明:${after?.history}`)

  // 只强停一次，放弃确认后不追加信号；再次停止从记录的真实状态读原因。
  assert.equal(fx.stuck.terminateCalls(), 1, '只强停一次')
  const secondStop = await fx.service.stop({ runId })
  assert.equal(secondStop.outcome, STOP_OUTCOME.ALREADY_STOPPED, JSON.stringify(secondStop))
  assert.equal(secondStop.reason, 'failed-exit', JSON.stringify(secondStop))
  assert.equal(fx.stuck.terminateCalls(), 1, '已放弃的记录不再发终止信号')
})

test('ACC-LIFE-60b 纯结果文案：failed-exit 的徽章与失败原因不出现「停止已确认」', () => {
  // 仅覆盖纯结果函数（badgeTextOfRun / failureTitleOf）的文案，不覆盖真实 UI 操作反馈路径。
  assert.equal(badgeTextOfRun('failed-exit'), '已停止')
  assert.equal(badgeTextOfRun('failed-exit').includes('停止已确认'), false)
  assert.equal(failureTitleOf('failed-exit'), '异常退出')
  assert.equal(String(failureTitleOf('failed-exit')).includes('停止已确认'), false)
})
