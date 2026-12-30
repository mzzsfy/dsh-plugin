// 顶栏工作区名称:点击选择其他工作区时经宿主切换并重载;缺服务、模态态与拖动边界保持原行为。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { loadReact } from './helpers/real-dom.mjs'
import {
  SESSION_A,
  SESSION_B,
  WS_A,
  WS_B,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const React = loadReact()

const routes = ({ path, headers }) => {
  if (path === '/scan') {
    const workspaceId = headers['x-dsh-workspace-id']
    return workspaceId === WS_B.workspaceId
      ? scanOf(WS_B.path, [config('b1', 1000, { label: '乙任务' })], [], [])
      : scanOf(WS_A.path, [config('a1', 1000, { label: '甲任务' })], [], [])
  }
  if (path === '/runs') return { ok: true, runs: [] }
  if (path === '/editor') {
    const configs = [config('a1', 1000, { label: '甲任务' })]
    return {
      ok: true, workspace: WS_A.path, configs, groups: [], writable: true, targets: [], sdks: [], revision: 1,
      base: { ledger: { configs }, tasks: [] },
    }
  }
  return { ok: true }
}

function pointerEvent(plugin, type, { clientX = 0, clientY = 0 } = {}) {
  const view = plugin.dom.window
  const Ctor = typeof view.PointerEvent === 'function' ? view.PointerEvent : view.MouseEvent
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX,
    clientY,
    pointerId: 1,
    isPrimary: true,
    pointerType: 'mouse',
  })
  for (const [key, value] of Object.entries({ pointerId: 1, isPrimary: true, pointerType: 'mouse', clientX, clientY })) {
    if (event[key] !== value) Object.defineProperty(event, key, { value, configurable: true })
  }
  return event
}

async function openBoard(t, options) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
    ...options,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.waitFor(() => plugin.pageSession.state.loaded?.path === WS_A.path, '初始看板应加载工作区 A')
  return plugin
}

test('顶栏工作区名称:选择其他工作区会切换宿主并重载看板', async t => {
  const switches = []
  let plugin = null
  const uiWorkspace = {
    async openWorkspace(workspaceId) {
      switches.push(workspaceId)
      plugin.snapshots.sessions.set(sessionsState(SESSION_B))
    },
  }
  plugin = await openBoard(t, { uiWorkspace })
  const select = plugin.document.querySelector('[data-role="workspace-picker"]')
  assert.ok(select !== null, '宿主提供工作区服务时应显示选择控件')
  assert.equal(select.value, WS_A.workspaceId, '控件当前值跟随已加载工作区')
  assert.deepEqual([...select.options].map(option => option.textContent), [WS_A.title, WS_B.title])
  assert.equal(plugin.document.querySelector('.rd-workspace__title').textContent, WS_A.title)

  await React.act(async () => {
    select.value = WS_B.workspaceId
    select.dispatchEvent(new plugin.dom.window.Event('change', { bubbles: true }))
  })
  await plugin.waitFor(() => plugin.pageSession.state.loaded?.path === WS_B.path, '选择后看板应重载到工作区 B')

  assert.deepEqual(switches, [WS_B.workspaceId], '应调用宿主工作区切换接口')
  assert.equal(select.value, WS_B.workspaceId)
  assert.equal(plugin.document.querySelector('.rd-workspace__title').textContent, WS_B.title)
  assert.ok(plugin.calls.some(call => call.path === '/scan' && call.headers['x-dsh-workspace-id'] === WS_B.workspaceId), '重载应按目标工作区身份读取')
})

test('顶栏工作区名称:宿主没有工作区导航服务时保留静态标题', async t => {
  const plugin = await openBoard(t)
  assert.equal(plugin.document.querySelector('[data-role="workspace-picker"]'), null)
  assert.equal(plugin.document.querySelector('.rd-float-title .rd-workspace__title').textContent, WS_A.title)
})

test('顶栏工作区名称:编辑配置时禁用选择且不切换', async t => {
  const switches = []
  const uiWorkspace = {
    async openWorkspace(workspaceId) {
      switches.push(workspaceId)
    },
  }
  const plugin = await openBoard(t, { uiWorkspace })
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.waitFor(() => plugin.document.querySelector('.rd-editor') !== null, '配置编辑器应打开')
  const select = plugin.document.querySelector('[data-role="workspace-picker"]')
  assert.equal(select.disabled, true, '编辑器打开时不能切换工作区')

  await React.act(async () => {
    select.value = WS_B.workspaceId
    select.dispatchEvent(new plugin.dom.window.Event('change', { bubbles: true }))
  })
  await plugin.refresh()

  assert.deepEqual(switches, [], '禁用态下不得调用宿主切换')
  assert.equal(plugin.pageSession.state.loaded?.path, WS_A.path)
})

test('顶栏工作区名称:在名称上按下拖动不会移动面板', async t => {
  const uiWorkspace = { async openWorkspace() {} }
  const plugin = await openBoard(t, { uiWorkspace })
  const select = plugin.document.querySelector('[data-role="workspace-picker"]')
  const panel = plugin.document.querySelector('.rd-float-panel')
  const initial = { left: panel.style.left, top: panel.style.top }

  await React.act(async () => {
    select.dispatchEvent(pointerEvent(plugin, 'pointerdown', { clientX: 100, clientY: 100 }))
    select.dispatchEvent(pointerEvent(plugin, 'pointermove', { clientX: 60, clientY: 120 }))
    select.dispatchEvent(pointerEvent(plugin, 'pointerup', { clientX: 60, clientY: 120 }))
  })
  await plugin.refresh()

  assert.deepEqual({ left: panel.style.left, top: panel.style.top }, initial, '选择控件上的手势不应拖动面板')
})
