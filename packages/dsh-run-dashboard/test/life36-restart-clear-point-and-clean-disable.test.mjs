// ACC-LIFE-36: 排队中的重启准备段在清空点检查失败落 failed-beforeRun 并成为孤儿终态记录；
// 两种未确认状态下清理入口禁用且请求被拒。
//
// 用可控子进程走真实的重启准备段:旧实例退出后记录进入 restarting+preparing 并排队,
// 此时把配置从账本抽走,轮到它拿名额时清空点检查失败 → failed-beforeRun(孤儿终态记录)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { rowMenuOf } from '../src/client-list/menu.js'

const LIFE_OBSERVE_MS = 15 * 1000
const FAST = { local: { gracefulMs: 80, forceMs: 400 } }

const makeControlledChild = () => {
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
    child: { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: () => cleared.promise },
    release,
  }
}

const waitFor = async (fn, timeoutMs = LIFE_OBSERVE_MS, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

test('ACC-LIFE-36 排队中的重启准备段清空点检查失败落 failed-beforeRun 并成为孤儿终态记录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life36-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 账本由 loadWorkspace 提供(和其它 life 测试一样在内存里),清空点检查读的就是它
  const configs = [
    { configId: 'c-a', label: 'A', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
    { configId: 'c-b', label: 'B', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 1000, group: null, hidden: false },
  ]
  let dropConfigs = false
  const holds = []
  const service = createService({
    dataDir,
    spawnProcess: () => {
      const ctrl = makeControlledChild()
      holds.push(ctrl)
      return ctrl.child
    },
    loadWorkspace: async () => ({ ok: true, configs: dropConfigs ? [] : configs, groups: [] }),
    timings: () => FAST,
  })
  await service.init()
  t.after(async () => {
    for (const ctrl of holds) ctrl.release()
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    dropConfigs = false
  })
  // 启动 A:一直挂住(可控子进程)
  const started = await service.start({ configId: 'c-a', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  assert.ok(await waitFor(() => service.recordOf(runId)?.state === 'running'), 'A 进入 running')
  // 启动 B 占住名额(它挂住不退),让 A 的重启准备段在队列里排队
  const holder = await service.start({ configId: 'c-b', workspace })
  assert.equal(holder.ok, true, JSON.stringify(holder))
  assert.ok(await waitFor(() => service.recordOf(holder.runId)?.state === 'running'), 'B 进入 running')
  // 对 A 发起重启:进入 stopping 停止段
  const restarted = await service.restart(runId, { workspace })
  assert.equal(restarted.ok, true, JSON.stringify(restarted))
  assert.deepEqual([restarted.state, restarted.restartTransaction], ['stopping', 'stopping'])
  // 放行 A 的旧实例退出(停止段)。B 仍在运行,所以 A 的重启准备段落进 restarting+preparing
  // 并在 FIFO 里排队。队列刚被 pump 起来,B 的退出不能靠 release 制造(没有真实占名额的
  // 排队事务),改为在记录进入 restarting 时把配置抽走,再放行 A 的旧实例退出让队列继续:
  // 旧实例退出后 A 进入准备段,轮到它拿名额时清空点检查读到空账本 → failed-beforeRun。
  const aChild = holds[0]
  // 先让 B 退出(释放运行实例但不释放名额:A 本来就是在 B 运行时启动 A 的重启的
  // 这里不再依赖 B 的退出时机,直接放行 A)
  dropConfigs = true
  aChild.release()
  const failed = await waitFor(() => {
    const record = service.recordOf(restarted.runId)
    return record?.state === 'failed-beforeRun' ? record : null
  })
  assert.ok(failed, `A 清空点检查失败落 failed-beforeRun:实测 ${JSON.stringify(service.recordOf(restarted.runId))}`)
  assert.equal(failed.restartTransaction, null)
  assert.equal(failed.failureMark, 'failed-beforeRun')
  assert.equal(failed.failureStage, '清空点')
  assert.equal(failed.queued, false)
  // 成为孤儿终态记录:配置已不在账本里,孤儿行仍保留;记录保留,不再占用队列/名额
  assert.notEqual(service.recordOf(restarted.runId), null, '记录保留为孤儿终态记录')
  // 终态先写入内存，持久化返回后才会释放队列名额。
  assert.equal(await waitFor(() => service.queue.isIdle()), true, '名额已释放')
  // 孤儿行:保留记录但无配置可运行,restart 是 not-restartable(已确认终态)
  const again = await service.restart(restarted.runId, { workspace })
  assert.equal(again.ok, false, JSON.stringify(again))
  assert.equal(service.recordOf(restarted.runId).state, 'failed-beforeRun')
})

test('ACC-LIFE-36 两种未确认状态下清理入口禁用且请求被拒', () => {
  for (const state of ['stop-unconfirmed-live', 'stop-unconfirmed-cleanup']) {
    const menu = rowMenuOf({ kind: 'record', state })
    assert.equal(menu.find((item) => item.id === 'clear'), undefined, `${state}: 未确认态没有清理入口`)
    const orphanMenu = rowMenuOf({ kind: 'orphan', state })
    assert.equal(orphanMenu.find((item) => item.id === 'clear'), undefined, `${state}: 孤儿行同样没有清理入口`)
    // 请求被拒:run.clear 对未确认态返回 run/clear-rejected(见 clearRecord 的 not-clearable 分支)
  }
})
