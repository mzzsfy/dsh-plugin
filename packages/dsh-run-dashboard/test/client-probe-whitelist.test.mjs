// r24 L432 展开链白名单:面板首次展开与手动重载按钮的 /scan 带 probe=1,
// 配置操作后的 /scan 不带。跑构建产物 + jsdom,harness 同 client-panel。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  SESSION_A,
  buttonByAria,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const scanCalls = (calls) => calls.filter((item) => item.path === '/scan')

test('展开面板:首次读取的 /scan 带 probe=1', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => (path === '/scan' ? scanOf('/work/a', [], [], []) : { ok: true, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const scans = scanCalls(plugin.calls)
  assert.ok(scans.length > 0, '展开后应发出 /scan')
  assert.equal(scans[0].search, '?probe=1', '展开链 /scan 显式带 probe=1')
})

test('手动重载:重载按钮的 /scan 带 probe=1', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => (path === '/scan' ? scanOf('/work/a', [], [], []) : { ok: true, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const before = scanCalls(plugin.calls).length
  await plugin.click(buttonByAria(plugin.document, '重新加载工作区'))
  const scans = scanCalls(plugin.calls).slice(before)
  assert.ok(scans.length > 0, '重载应发出 /scan')
  assert.equal(scans[0].search, '?probe=1', '重载按钮 /scan 显式带 probe=1')
})

test('运行配置后的刷新会重新扫描，但不重复探测', async (t) => {
  const cfg = config('svc-a', 1000, { label: 'svc-a', command: 'node' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [cfg], [], [])
      if (path === '/runs' && method === 'POST') return { ok: true }
      return { ok: true, runs: [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const baseline = plugin.calls.length
  await plugin.click(buttonByAria(plugin.document, '运行'))
  await plugin.refresh()
  const after = plugin.calls.slice(baseline)
  assert.ok(after.some(item => item.path === '/runs' && item.method === 'POST'), '触发运行操作')
  assert.deepEqual(scanCalls(after).map(item => item.search), [''], '写入后必须重新扫描且不探测')
})
