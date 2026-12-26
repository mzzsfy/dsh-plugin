// ACC-LIFE-16 重启停止段真实按钮(需求第 5 节 L338;验收矩阵 ACC-LIFE-16)。
//
// 走真实隔离面:
//   - 服务:真实 createService(进程是本文件造的挂住不退的假句柄,不碰真容器/真进程);
//   - 面板:真实构建产物 client.js 在 jsdom 里按 harness 生产路径挂载,fetch 经
//     fakeFetch(handler) 直调同一个真实 service(与 routes.mjs 同构的最小分发面);
//   - 帧:真实 frameHub(service.subscribeFrames 喂最小 req/res 桩收集 SSE 线文),
//     测试显式 flush 投给 harness 自建的全局 EventSource 桩,client 消费路径为真。
//
// 首次点击仅取消意图；放行优雅退出后可以再停止，首次不得发强制信号。
//
// 运行:cd packages/dsh-run-dashboard && node --test test/client-restart-cancel-life16.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createTool } from '../src/tool.mjs'
import { loadPlugin, sessionsState, workspacesState, WS_A, SESSION_A } from './helpers/panel-harness.mjs'

// 此处测用户主动取消，不与真实渲染、文件写入期间的自动升级赛跑。
const USER_CANCEL_TIMINGS = { gracefulMs: 30_000, forceMs: 2500 }
const CONFIG_ID = 'c-app'

// ---- 进程模拟:宿主 SubprocessHandle 形状,只保留 process.mjs 真正消费的字段 ----
// stdout/stderr 为空:forwardOutput 只对带 .on 的流挂监听,没有流时 done 立即结算。
// 退出放行用 child.done(resolve):process.mjs 的 finish 在 onExit 之后唤醒 exitWaiters,
// 挂在 forceStop/waitStopSettled 上的等待都会被放行,不需要额外的 waiter 数组。

const makeHangingChild = () => {
  const exit = Promise.withResolvers()
  const child = {
    pid: -1,
    stdout: null,
    stderr: null,
    done: exit.promise,
    terminate() { child.terminateCalls += 1 },
    waitForExit: async () => {
      await exit.promise
      return true
    },
  }
  child.terminateCalls = 0
  return {
    child,
    release: ({ code = 0 } = {}) => exit.resolve({ exitCode: code, signal: null }),
  }
}

// ---- 真实 service + 与 routes.mjs 同构的最小 handler ----

const WORKSPACE_OF = (dir) => ({
  ok: true,
  configs: [
    {
      configId: CONFIG_ID,
      label: '常驻服务',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{}, 1000)'],
      options: { cwd: dir, env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
  ],
  groups: [],
})

const makeFixture = async (t, child, { hidden = false } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life16-'))
  const shape = WORKSPACE_OF(dir)
  shape.configs[0].hidden = hidden
  const service = createService({
    dataDir: dir,
    spawnProcess: () => child.child,
    loadWorkspace: async () => shape,
    timings: () => USER_CANCEL_TIMINGS,
  })
  const initResult = await service.init()
  assert.equal(initResult.ok, true, `service.init 失败: ${JSON.stringify(initResult)}`)

  // stop 的 body.force 原样记录:它是「点击升级了什么」的直接证据
  const stopCalls = []
  let cancelCalls = 0
  let started = null

  const handler = async ({ path, method, body }) => {
    const payload = typeof body === 'string' && body !== '' ? JSON.parse(body) : (body ?? {})
    if (path === '/scan') {
      return {
        ok: true,
        workspace: dir,
        revision: 1,
        configs: shape.configs,
        groups: [],
        runs: service.runsState().runs.map((row) => ({ ...row, configLabel: shape.configs.find(c => c.configId === row.configId)?.label ?? row.configId })),
        writable: true,
        notes: [],
        unownedTasks: [],
      }
    }
    if (path === '/runs' && method === 'GET') {
      const snapshot = service.runsState()
      return { ok: true, runs: snapshot.ok === true ? snapshot.runs : [], droppedCount: 0, preparing: null, remoteLogRunIds: [] }
    }
    if (method === 'POST' && path === '/runs') {
      const result = await service.start({ configId: payload.configId, workspace: dir })
      started = result
      return result
    }
    const stopMatch = /^\/runs\/([^/]+)\/stop$/.exec(path)
    if (method === 'POST' && stopMatch !== null) {
      const runId = decodeURIComponent(stopMatch[1])
      const force = payload.force === true
      stopCalls.push({ runId, force })
      return service.stop({ runId, force })
    }
    const restartMatch = /^\/runs\/([^/]+)\/restart$/.exec(path)
    if (method === 'POST' && restartMatch !== null) {
      const cancelRestart = payload.cancelRestart === true
      if (cancelRestart === true) cancelCalls += 1
      return service.restart(decodeURIComponent(restartMatch[1]), { panelCancel: cancelRestart })
    }
    if (path.endsWith('/log')) {
      return { ok: true, runSeq: 1, lines: [], lineCount: 0, nextLine: null, atStart: true, atEnd: true }
    }
    if (path.endsWith('/display')) return { ok: true, label: null, group: null, order: 0, hidden: false }
    return { ok: true }
  }

  t.after(async () => {
    // 用例失败时也要放行退出,service.shutdown 才不会等到宽限上界
    child.release({ code: 0 })
    service.closeFrames?.()
    await service.shutdown()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })
  return {
    service,
    workspace: dir,
    handler,
    stopCalls,
    cancelCallsOf: () => cancelCalls,
    runIdOf: () => started?.runId ?? null,
  }
}

// ---- 帧泵(拉式):真实 frameHub 的 SSE 线文由测试显式 flush 进全局 EventSource 桩。
// 不做后台投递:plugin.deliverRaw 进 React act,后台并发投递会与测试流的手势竞态。

const makeFramePump = (t, service, plugin) => {
  const wire = []
  const frames = []
  const req = { aborted: false, once() {}, off() {} }
  const res = {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    flushHeaders() {},
    write(chunk) { wire.push(String(chunk)); return true },
    end() { this.writableEnded = true },
    once() {},
    off() {},
  }
  const url = new URL('http://panel/api/dsh-run-dashboard/events?clientId=life16-pump')
  let connected = false
  const pump = {
    frames,
    statesOf: (runId) => frames.filter((frame) => frame.runId === runId && frame.kind === 'state').map((frame) => frame.state),
    async flush() {
      if (connected === false) {
        const connection = await service.subscribeFrames({ req, res, url, fallbackClientId: 'life16-pump' })
        assert.ok(connection !== null && connection !== undefined, '真实帧通道订阅成立')
        connected = true
      }
      const chunk = wire.splice(0).join('')
      for (const part of chunk.split('\n\n')) {
        const data = /^data: (.+)$/m.exec(part)?.[1]
        if (data === undefined) continue
        frames.push(JSON.parse(data))
        const source = plugin.sources.find((candidate) => candidate.url.includes('runId=') === false)
        assert.ok(source !== undefined, '全局订阅已建立')
        await plugin.deliverRaw(source, 'message', { data })
      }
    },
  }
  t.after(async () => {
    try {
      // 让真实 frameHub 按响应关闭路径回收这条连接,不留悬挂的 once 监听
      res.once = (name, handler2) => { if (name === 'close') handler2() }
      res.destroyed = true
      res.end()
    } catch {}
  })
  return pump
}

// ---- DOM 与等待工具 ----

const rowOf = (plugin, runId) =>
  [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-run-id') === runId) ?? null

// 详情工具栏按钮是图标按钮:动作名在 aria-label 与 title,不在 textContent
const rowButtonOf = (plugin, runId, action) => {
  const row = rowOf(plugin, runId)
  if (row === null) return null
  return [...row.querySelectorAll('button')].find((node) => node.getAttribute('data-action') === action) ?? null
}

const buttonTextOf = (node) => node?.getAttribute('aria-label') ?? node?.textContent ?? ''

const waitUntil = async (probe, { steps = 100, gap = 40, label, pump = null } = {}) => {
  for (let i = 0; i < steps; i += 1) {
    const value = probe()
    if (value !== null && value !== undefined && value !== false) return value
    if (pump !== null) await pump.flush()
    await delay(gap)
  }
  assert.fail(`等待超时: ${label}`)
}

const clickNode = async (pump, plugin, node) => {
  assert.ok(node !== null && node !== undefined, '被点击的节点必须存在')
  await plugin.click(node)
  await pump.flush()
}

const waitTerminal = (service, runId) =>
  waitUntil(() => (['stopped', 'exited', 'failed-exit'].includes(service.recordOf(runId)?.state) ? true : null), { label: '放行后落终态' })

// 公共前段:挂载 → 展开 → 启动 → 运行中 → 重启 → 停止段
const driveToRestartStopping = async (t, child) => {
  const fixture = await makeFixture(t, child)
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: fixture.handler,
  })
  t.after(() => plugin.dispose())
  const pump = makeFramePump(t, fixture.service, plugin)

  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  await waitUntil(() => rowOf(plugin, CONFIG_ID), { label: '未运行配置行出现', pump })
  await clickNode(pump, plugin, rowOf(plugin, CONFIG_ID))
  const idleRunButton = await waitUntil(() => rowButtonOf(plugin, CONFIG_ID, 'run'), { label: '运行按钮出现', pump })
  assert.equal(idleRunButton.disabled, false)
  await clickNode(pump, plugin, idleRunButton)

  const runId = await waitUntil(() => fixture.runIdOf(), { label: '受理返回的 runId', pump })
  await waitUntil(() => (rowButtonOf(plugin, runId, 'restart')?.disabled === false ? rowButtonOf(plugin, runId, 'restart') : null), { label: '运行中记录行的重启按钮可用', pump })
  assert.equal(fixture.service.recordOf(runId)?.state, 'running')

  await clickNode(pump, plugin, rowButtonOf(plugin, runId, 'restart'))
  await waitUntil(() => (fixture.service.recordOf(runId)?.restartTransaction === 'stopping' ? true : null), { label: '重启进入停止段', pump })
  assert.deepEqual(
    [fixture.service.recordOf(runId)?.state, fixture.service.recordOf(runId)?.restartTransaction],
    ['stopping', 'stopping'],
    '重启发起后内部是停止段:stopping + restartTransaction=stopping',
  )
  // 服务端进了停止段不等于这一帧已画出来:等徽章/按钮跟上再交还调用方,
  // 否则调用方那句「徽章带停止处理中」会读到上一帧的「运行中」
  await waitUntil(
    () => ((rowOf(plugin, runId)?.querySelector('.rd-badge__text')?.textContent ?? '').includes('停止处理中') ? true : null),
    { label: '停止段徽章渲染出来', pump },
  )
  return { fixture, plugin, pump, runId, child }
}

// ---- 用例 ----

test('ACC-LIST-41 已展开的面板收到 Agent 启动帧便显示隐藏配置，结束后收起并提示', async t => {
  const child = makeHangingChild()
  const { service, workspace, handler } = await makeFixture(t, child, { hidden: true })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState({ ...WS_A, path: workspace }), routes: handler })
  t.after(() => plugin.dispose())
  const pump = makeFramePump(t, service, plugin)
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await pump.flush()
  assert.equal(plugin.pageSession.list.showHidden, false)
  assert.ok(!rowOf(plugin, CONFIG_ID))
  const baseline = plugin.calls.length
  const agent = createTool({ call: (action, args) => service.runAction(action, args, { workspace }) })
  const started = await agent.execute({ action: 'start', configId: CONFIG_ID }, {})
  assert.ok(started.runId, JSON.stringify(started))
  const { runId } = started
  await waitUntil(() => service.recordOf(runId)?.state === 'running', { label: '工具启动的实例正在运行' })
  assert.ok(!rowOf(plugin, runId), '尚未投递状态帧')
  await pump.flush()
  assert.ok(pump.statesOf(runId).includes('running'))
  assert.match(rowOf(plugin, runId)?.textContent ?? '', /常驻服务/)
  assert.equal(plugin.pageSession.list.showHidden, false)
  assert.ok(!plugin.calls.slice(baseline).some(call => ['/runs', '/scan'].includes(call.path)), '不是面板启动或刷新列表得到的行')
  assert.equal(plugin.pageSession.selectedRunId, null, 'Agent 启动不能抢走用户的选择')
  child.release()
  await waitTerminal(service, runId)
  await waitUntil(() => pump.statesOf(runId).includes('exited'), { label: '收到退出状态帧', pump })
  assert.ok(!rowOf(plugin, runId))
  assert.match(plugin.document.querySelector('[data-role="end-notice"]')?.textContent ?? '', /常驻服务/)
})

test('ACC-LIFE-16 重启停止段:按钮文案「取消重启」,点击后意图立即作废、按钮回落「强制停止」,强停超时后退出码未知落 failed-exit 且不进准备段', async (t) => {
  const child = makeHangingChild()
  const { fixture, plugin, pump, runId, child: runningChild } = await driveToRestartStopping(t, child)

  // 停止段的行:徽章带「停止处理中」,重启槽位不可用(切回置灰的「运行」),停止按钮文案是「取消重启」
  const badge = rowOf(plugin, runId)?.querySelector('.rd-badge__text')?.textContent ?? ''
  assert.ok(badge.includes('停止处理中'), `停止段徽章带「停止处理中」,实测 ${badge}`)
  assert.equal(rowButtonOf(plugin, runId, 'restart'), null, '停止段没有可点的重启按钮(槽位切回运行)')
  const runSlot = rowButtonOf(plugin, runId, 'run')
  assert.ok(runSlot !== null && runSlot.disabled, '重启意图所在的启动槽位在停止段置灰')
  const cancelButton = await waitUntil(
    () => (buttonTextOf(rowButtonOf(plugin, runId, 'stop')) === '取消重启' ? rowButtonOf(plugin, runId, 'stop') : null),
    { label: '停止段按钮文案「取消重启」', pump },
  )

  // 首次点击「取消重启」:重启意图立即作废,优雅停止照常进行
  assert.equal(fixture.stopCalls.length, 0)
  await clickNode(pump, plugin, cancelButton)
  await waitUntil(() => (fixture.service.recordOf(runId)?.restartTransaction === null && fixture.cancelCallsOf() === 1 ? true : null), { label: '重启意图作废', pump })
  assert.equal(fixture.service.recordOf(runId)?.state, 'stopping', '取消只作废意图,优雅停止照常进行')

  // 按钮随即变为普通停止段的「强制停止」(stop 调用在等退出,期间置灰属 busy 门)
  const forcedButton = await waitUntil(
    () => (buttonTextOf(rowButtonOf(plugin, runId, 'stop')) === '强制停止' ? rowButtonOf(plugin, runId, 'stop') : null),
    { label: '按钮回落为「强制停止」', pump },
  )
  await waitUntil(() => fixture.cancelCallsOf() === 1 && fixture.stopCalls.length === 0, { label: '首次取消返回', pump })
  assert.equal(fixture.cancelCallsOf(), 1, '首次点击仅取消重启，不升级强制停止')
  assert.equal(child.child.terminateCalls, 1, '优雅停止只发一次')
  const stateAfterCancel = fixture.service.recordOf(runId)?.state
  if (stateAfterCancel === 'stopping') {
    assert.equal(fixture.service.processes.handleOf(runId)?.forceSent, false, '自动升级时刻之前不发出强制停止信号')
  }

  // 取消后仍在普通停止段的右键菜单直接升级，不错误地改为取消重启。
  await plugin.contextMenu(rowOf(plugin, runId))
  const menuStop = plugin.document.querySelector('.rd-menu [data-menu-item="stop"]')
  const forcedLabels = ['强制停止', '强制停止（重试）']
  assert.ok(forcedLabels.includes(menuStop?.textContent), `普通停止段菜单仍以强停为目标，实际 ${menuStop?.textContent}`)
  await clickNode(pump, plugin, menuStop)
  assert.equal(fixture.stopCalls[0].force, true, '普通停止段菜单带的总是强制标志')
  assert.equal(fixture.cancelCallsOf(), 1, '普通停止段菜单不请求取消重启')

  const again = await waitUntil(() => {
    const node = rowButtonOf(plugin, runId, 'stop')
    return node?.disabled === false ? node : null
  }, { label: '第一次取消返回后可再次点击停止', pump })
  await clickNode(pump, plugin, again)
  await waitUntil(() => fixture.stopCalls.length === 2, { label: '菜单升级后按钮再次强停请求返回', pump })
  assert.ok(forcedLabels.includes(buttonTextOf(rowButtonOf(plugin, runId, 'stop'))), '完成一次强制停止返回后使用强停按钮文案')
  assert.equal(fixture.stopCalls.length, 2)
  assert.equal(fixture.stopCalls[1].force, true, '再次点击升级强制停止')
  assert.ok(fixture.service.processes.handleOf(runId)?.forceSent === true || ['stopped', 'stop-unconfirmed-live', 'stop-unconfirmed-cleanup'].includes(fixture.service.recordOf(runId)?.state), '再次点击后强停已经发出')

  // 放行退出:强停已超时，未取得退出码统一归一为 -1，按异常退出落 failed-exit 且不进准备段
  runningChild.release({ code: null })
  await waitTerminal(fixture.service, runId)
  await pump.flush()
  const record = fixture.service.recordOf(runId)
  assert.equal(record.restartTransaction, null)
  assert.equal(record.failureMark, 'failed-exit', '未取得退出码按异常退出')
  assert.equal(record.exitCode, -1, '未知退出码统一为 -1')
  const stateHistory = pump.statesOf(runId)
  assert.ok(stateHistory.includes('restarting') === false, `取消后不得进入准备段,实测 ${JSON.stringify(stateHistory)}`)
  const badgeAfter = rowOf(plugin, runId)?.querySelector('.rd-badge__text')?.textContent ?? ''
  assert.ok(badgeAfter.includes('已停止'), `终态徽章为已停止,实测 ${badgeAfter}`)
})

test('ACC-LIFE-16 重启停止段右键菜单文案和点击均以取消重启为准', async (t) => {
  const child = makeHangingChild()
  const { fixture, plugin, pump, runId, child: runningChild } = await driveToRestartStopping(t, child)
  await waitUntil(() => (rowButtonOf(plugin, runId, 'stop')?.disabled === false ? true : null), { label: '重启的停止段按钮就绪', pump })

  await plugin.contextMenu(rowOf(plugin, runId))
  const menuStop = plugin.document.querySelector('.rd-menu [data-menu-item="stop"]')
  assert.equal(menuStop?.textContent, '取消重启')
  await clickNode(pump, plugin, menuStop)
  await waitUntil(() => (fixture.service.recordOf(runId)?.restartTransaction === null && fixture.cancelCallsOf() === 1 ? true : null), { label: '右键菜单取消重启返回', pump })
  assert.equal(fixture.stopCalls.length, 0, '右键菜单取消不升级强制停止')
  assert.equal(fixture.service.recordOf(runId)?.state, 'stopping')
  assert.equal(child.child.terminateCalls, 1, '右键菜单只取消意图，原优雅停止保持')

  runningChild.release({ code: 0 })
  await waitTerminal(fixture.service, runId)
  const record = fixture.service.recordOf(runId)
  assert.equal(record.restartTransaction, null)
  assert.equal(record.failureMark, null)
  assert.equal(pump.statesOf(runId).includes('restarting'), false, '取消后不得进准备段')
})
