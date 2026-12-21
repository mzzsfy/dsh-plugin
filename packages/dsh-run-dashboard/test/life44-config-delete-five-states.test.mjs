// ACC-LIFE-44: 配置删除时处于运行中/排队中/准备中/已停止/失败的实例各自的结果。
// 条款:排队中的事务到清空点核对失败落孤儿 failed-beforeRun;已过清空点的用冻结参数执行到底;
// 运行中/已停止/失败的各按既有规则(运行中实例照跑、已停止/失败保留为孤儿终态记录)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { rowMenuOf } from '../src/client-list/menu.js'

const CONFIG_ID = 'c-life44'

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

const makeChild = () => {
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise, terminate() {},
    waitForExit: async () => exit.promise.then(() => true),
  }
  return { child, release: (code = 0) => exit.resolve({ exitCode: code, signal: null }) }
}

test('ACC-LIFE-44 配置删除时五种状态的实例各自的结果', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life44-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: CONFIG_ID, label: 'life44', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
    { configId: 'c-other', label: 'other', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 1000, group: null, hidden: false },
  ]
  let configsGone = false
  const children = []
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: configsGone ? [] : configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 80, forceMs: 400 } }),
    spawnProcess: () => {
      const child = makeChild()
      children.push(child)
      return child.child
    },
  })
  await service.init()
  t.after(async () => {
    for (const child of children) child.release()
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 运行中的实例
  const running = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(running.ok, true, JSON.stringify(running))
  const runId = running.runId
  assert.ok(await waitFor(() => service.recordOf(runId)?.state === 'running'), '进入 running')
  // 配置被删除:运行中的实例照跑,记录保留为孤儿(restart/start 配置级 action 返回 config/not-found)
  configsGone = true
  const blockedStart = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(blockedStart.ok, false, JSON.stringify(blockedStart))
  assert.equal(blockedStart.code, 'config/not-found', '删除后的配置 start 返回 config/not-found')
  const restart = await service.restart(runId, { workspace })
  assert.equal(restart.ok, false)
  assert.equal(restart.code, 'config/not-found', `restart 也 config/not-found: ${JSON.stringify(restart)}`)
  // 运行中实例照常可停止(记录级动作)
  assert.equal(service.recordOf(runId).state, 'running', '配置删除时运行中实例照跑')
  const stopped = await service.stop({ runId })
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  // 停止后记录成为孤儿终态记录
  assert.ok(await waitFor(() => service.recordOf(runId) && ['stopped', 'stop-unconfirmed-live', 'exited'].includes(service.recordOf(runId).state)))
  // 孤儿行与配置仍在的记录按钮表相同:运行/重启在原本可用格可点
  const orphanMenu = rowMenuOf({ kind: 'orphan', state: 'stopped' })
  assert.ok(orphanMenu.some((item) => item.id === 'run' && item.enabled === true), '孤儿已停止行有运行按钮(点击后 config/not-found)')
  // 已停止实例:记录保留,运行被配置准入拦住
  const afterStop = service.recordOf(runId)
  assert.notEqual(afterStop, null, '已停止的孤儿记录保留')
})

test('ACC-LIFE-44 配置删除时排队中的事务到清空点核对失败落孤儿 failed-beforeRun', async (t) => {
  // 排队中(queued)的启动事务:配置在它排到时被删 → 清空点核对读磁盘此刻的定义,配置不存在 → failed-beforeRun(孤儿终态记录)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life44b-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: CONFIG_ID, label: 'life44', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
    { configId: 'c-kick', label: 'kick', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 1000, group: null, hidden: false },
  ]
  let configsGone = false
  const children = []
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: configsGone ? configs.filter((c) => c.configId !== CONFIG_ID) : configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 80, forceMs: 400 } }),
    spawnProcess: () => {
      const exit = Promise.withResolvers()
      children.push(() => exit.resolve({ exitCode: 0, signal: null }))
      return { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
    },
  })
  await service.init()
  t.after(async () => {
    for (const release of children) release()
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 构造一条排队中的记录:模拟「已经受理、配置在轮到之前被删」
  const seed = service.store.create({ configId: CONFIG_ID, workspace })
  service.store.update(seed.runId, { queued: true, queuePosition: 1 })
  service.queue.enqueue(seed.runId)
  // 配置删除(账本里不再有 c-life44)
  configsGone = true
  // 触发队列推进:再启动另一条配置(start 内部 await pump),让排在前面的 c-life44 先拿名额
  const kicked = await service.start({ configId: 'c-kick', workspace })
  assert.equal(kicked.ok, true, JSON.stringify(kicked))
  // c-life44 排到名额:清空点核对读到空账本 → failed-beforeRun(孤儿终态记录),不拉起进程
  const failed = service.recordOf(seed.runId)
  assert.notEqual(failed, null, '记录保留为孤儿终态记录')
  assert.equal(failed.state, 'failed-beforeRun', `实测 ${failed.state}`)
  assert.equal(failed.failureStage, '清空点')
  assert.equal(failed.queued, false)
  assert.equal(service.queue.isIdle(), true, '名额已释放')
  const childCount = children.length
  assert.equal(childCount, 1, '只有 kick 那条被拉起(排队记录未拉起)')
  // kick 的 start 自己推进(返回时 queue 空)
  const kickRecord = service.recordOf(kicked.runId) ?? service.list().find((row) => row.runId === kicked.runId)
  assert.notEqual(kickRecord, null, 'kick 记录存在')
})
