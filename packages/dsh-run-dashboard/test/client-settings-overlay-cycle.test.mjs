import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

// 直接驱动真实可见的重载图标；保持打开及首次读取的既有夹具，不把打开阶段的重复读取算进断言。
test('设置损坏并列文件级损坏，依次修好时不吞另一异常', async (t) => {
  let scan = scanOf('/work/a', [config('c1', 1000)], [], [])
  const settings = { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' }
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => path === '/scan' ? scan() : path === '/settings' ? settings : path === '/runs' ? { ok: true, runs: [] } : { ok: true },
  })
  t.after(() => panel.dispose())
  await panel.click(panel.document.querySelector('.rd-ball'))
  const button = panel.document.querySelector('.rd-float-reload')
  assert.ok(button !== null, '重新加载图标可见')
  const earlierReads = panel.calls.filter(call => call.path === '/scan').length
  const earlierSettings = panel.calls.filter(call => call.path === '/settings' && call.method === 'GET').length
  scan = () => ({ ok: false, code: 'config/corrupted', reason: 'syntax-error', detail: 'JSON 语法错误', workspace: '/work/a', tasksPath: '/work/a/.vscode/tasks.json', supplementPath: '/work/a/.dsh/run/configs.json', legacyPath: null })
  const gate = panel.hold('/scan')
  await panel.React.act(async () => {
    button.click()
    await gate()
  })
  await panel.refresh()
  assert.equal(panel.calls.filter(call => call.path === '/settings' && call.method === 'GET').length, earlierSettings + 1, '主面板实际读取全局设置')
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, earlierReads + 1, '点击触发了一次新的实际读取')
  assert.equal(panel.pageSession.state.loadFailure, 'syntax-error', '新一次工作区错误仍更新')
  assert.equal(panel.pageSession.state.settingsCorrupted, true, '服务端损坏字段进入会话')
  const anomalies = [...panel.document.querySelectorAll('[data-notice-kind="anomaly"]')].map(node => node.textContent)
  assert.equal(anomalies.filter(text => text.includes('全局设置文件损坏')).length, 1, '设置损坏在提示区独立出现一条')
  assert.equal(anomalies.some(text => text.includes('读取工作区失败')), true, '文件损坏提示仍在')
  assert.equal(anomalies.indexOf('全局设置文件损坏') > anomalies.findIndex(text => text.includes('读取工作区失败')), true, '优先级更高的文件损坏排前面')
  const pane = panel.document.querySelector('.rd-list-pane')
  const failure = pane.querySelector(':scope > [data-role="read-failure"]')
  const settingsLine = [...pane.querySelectorAll(':scope > [data-notice-kind="anomaly"]')]
    .find(node => node.textContent === '全局设置文件损坏')
  assert.ok(failure !== null && settingsLine !== null, '工作区失败卡片和设置异常行都已呈现')
  assert.equal(settingsLine.compareDocumentPosition(failure) & Node.DOCUMENT_POSITION_PRECEDING, Node.DOCUMENT_POSITION_PRECEDING, '先显示文件故障与恢复入口，再显示设置异常')
})
