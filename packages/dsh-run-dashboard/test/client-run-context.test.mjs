import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { rejectOf } from '../src/client-list/state.js'
import {
  loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A, WS_B,
} from './helpers/panel-harness.mjs'

async function outsidePanel(t, loaded) {
  const record = { runId: 'outside', runSeq: 1, workspace: WS_B.path, configId: 'app', state: 'running' }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: loaded ? workspacesState(WS_A, WS_B) : workspacesState(),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf(WS_A.path, [], [], [])
      if (path === '/runs') return { ok: true, runs: [{ ...record }] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const q = selector => plugin.document.querySelector(selector)
  await plugin.click(q('.rd-ball'))
  assert.equal(!!q('[data-role="no-workspace"]'), !loaded)
  await plugin.click(q('[data-role="other-header"]'))
  const row = () => q('[data-run-id="outside"].rd-row')
  await plugin.click(row())
  const stopping = async restart => {
    record.state = 'stopping'
    record.restartTransaction = restart ? 'stopping' : null
    await plugin.emitFrame({ kind: 'state', ...record })
  }
  const posts = () => plugin.calls.filter(c => c.method === 'POST').map(c => [c.path, JSON.parse(c.body)])
  return { plugin, row, q, posts, stopping }
}

test('原配置被删除时，说明当前实例和下一步，不把裸错误码当作说明', () => {
  const result = rejectOf({ configId: 'app', result: { code: 'config/not-found' } })
  assert.equal(result.code, 'config/not-found')
  assert.match(result.text, /配置已不存在.*新建/)
})

for (const loaded of [false, true]) for (const menu of [false, true]) {
  test(`外区记录停旧中，${loaded ? '已加载其他工作区' : '没有工作区'}从${menu ? '菜单' : '行按钮'}撤销重启仅发一次取消`, async t => {
    const { plugin, q, row, stopping, posts } = await outsidePanel(t, loaded)
    await stopping(true)
    if (menu) await plugin.contextMenu(row())
    const target = q(menu ? '[data-menu-item="stop"]' : '[data-action="stop"]')
    assert.equal(target.disabled, false)
    assert.equal(target.getAttribute('aria-label') || target.textContent, '取消重启')
    await plugin.click(target)
    assert.deepEqual(posts(), [['/runs/outside/restart', { cancelRestart: true }]])
  })
}

test('外区可用的停止动作按当前阶段提示，不能用运行的禁用理由遮盖强停', async t => {
  const { plugin, q, stopping, posts } = await outsidePanel(t, false)
  const stop = () => q('[data-action="stop"]')
  assert.equal(stop().title, '停止')
  await stopping(true)
  assert.equal(stop().title, '取消重启')
  await stopping(false)
  assert.equal(stop().title, '强制停止')
  await plugin.click(stop())
  assert.deepEqual(posts(), [['/runs/outside/stop', { force: true }]])
})

test('无工作区首份快照在途时重连，补回断线期间启动的外区任务', async t => {
  const held = Promise.withResolvers()
  const record = { runId: 'external', runSeq: 1, workspace: WS_B.path, configId: 'app', state: 'running' }
  let initial = false
  let reconnected = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(),
    routes: ({ path }) => {
      if (path !== '/runs') return { ok: true }
      if (initial && !reconnected) return held.promise
      return { ok: true, runs: reconnected ? [record] : [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  initial = true
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const stream = plugin.sources.find(source => !source.url.includes('runId='))
  await plugin.deliverRaw(stream, 'error', {})
  reconnected = true
  await plugin.deliverRaw(stream, 'open', {})
  held.resolve({ ok: true, runs: [] })
  await plugin.refresh()
  assert.deepEqual(plugin.pageSession.state.runs.map(row => row.runId), ['external'])
  assert.ok(plugin.document.querySelector('[data-role="other-header"]'))
  assert.equal(plugin.calls.some(call => call.path === '/scan'), false)
})

test('悬浮球初次挂载不抢焦点，展开和收起将焦点带入面板并归还', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(),
    routes: () => ({ ok: true, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  const ball = () => doc.querySelector('.rd-ball')
  assert.notEqual(doc.activeElement, ball())
  ball().focus()
  await plugin.click(ball())
  assert.ok(doc.querySelector('.rd-float-panel').contains(doc.activeElement))
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(doc.activeElement, ball())
})
