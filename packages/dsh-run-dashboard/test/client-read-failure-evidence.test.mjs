// 设置损坏与目标不可访问同屏并列的 DOM 证据(r152)。
// 跑真实构建产物 lib/client.js:真实 DOM + 真实 React + 假宿主服务(panel-harness),
// 每次状态切换都经面板头部实际的「重新加载工作区」控件,等并发读(run/settings)结束后断言。
//
// BDD 场景(与既有覆盖的差异:client-readable-overlay 只覆盖 设置+文件级损坏 与 单独目标不可访问,
// 这里补「设置损坏+目标不可访问」并列与其独立恢复;再补一个合并判据的边界对照):
//
// 场景 1 设置损坏并列目标不可访问
//   Given 面板已完成一次成功读取,/scan 转为 workspace/unavailable 且 /settings 转为 store/corrupted
//   When  经实际 reload 控件发起一次读取(先 scan,再并发 runs 与 settings)
//   Then  并发读各发生一次;两类异常提示同屏并列;读取失败块按 target-unreachable 取 kind;
//         设置损坏只作为附加信息并入,不把 loadFailure 替换成文件级损坏
// 场景 2 设置修复不吞目标不可访问
//   Given 场景 1 结束态
//   When  只修好设置再经实际 reload 控件读取
//   Then  设置损坏提示消失,不可访问提示与状态原样保留
// 场景 3 两类异常一起修复
//   Given 场景 2 结束态
//   When  工作区恢复后再经实际 reload 控件读取
//   Then  读取失败提示收起,不可访问取消,配置行恢复
// 场景 4 设置读取网络失败不冒充设置损坏(合并判据边界)
//   Given /scan 正常而 /settings 返回非损坏错误(store/corrupted 之外)
//   When  经实际 reload 控件再读一次
//   Then  不并入设置损坏:异常区无设置损坏提示,列表照常
//
// 证据局限:本文件只对构建产物断言,不代替更多异常叠加工况或真实宿主验收。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  textOf,
  workspacesState,
} from './helpers/panel-harness.mjs'

const settingsCorrupted = () => ({
  ok: false,
  code: 'store/corrupted',
  store: 'settings',
  reason: 'settings-corrupted',
  path: '/isolated/settings.json',
})
const unreachableScan = () => ({ ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' })

// Given 面板经真实挂载路径打开并完成一次成功读取
async function openPanel(routes) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes,
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(plugin.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '面板按真实读取链路打开且配置行已加载')
  return plugin
}

// 实际 reload 控件:面板头部的「重新加载工作区」;点击后等并发读结算完再返回这轮的请求
async function reloadViaControl(plugin) {
  const before = plugin.calls.length
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  return plugin.calls.slice(before)
}

const anomalyTexts = (plugin) =>
  [...plugin.document.querySelectorAll('[data-notice-kind="anomaly"]')].map((node) => node.textContent ?? '')

test('设置损坏并列目标不可访问:一次 reload 两类提示同屏,设置修复不吞不可访问,再修工作区全部收起', async (t) => {
  let settings = { ok: true }
  let scan = () => scanOf('/work/a', [config('c1', 1000)], [], [])
  const plugin = await openPanel(({ path }) => {
    if (path === '/scan') return scan()
    if (path === '/settings') return settings
    if (path === '/runs') return { ok: true, runs: [] }
    return { ok: true }
  })
  t.after(() => plugin.dispose())

  // 场景 1
  settings = settingsCorrupted()
  scan = unreachableScan
  const calls = await reloadViaControl(plugin)
  assert.deepEqual(
    ['/scan', '/runs', '/settings'].map((path) => calls.filter((call) => call.path === path).length),
    [1, 1, 1],
    'reload 先读 scan 再并发读 runs 与 settings',
  )
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '工作区级不可访问进入会话状态')
  assert.equal(plugin.pageSession.state.settingsCorrupted, true, '设置损坏作为附加信息并入同一次读取')
  assert.equal(plugin.pageSession.state.loadFailure, 'workspace/unavailable', '不可访问档位不被设置损坏替换')
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '读取失败提示块在')
  assert.equal(block.getAttribute('data-kind'), 'target-unreachable', '提示块按不可访问档位取 kind')
  assert.match(textOf(plugin.document), /目录恢复可访问后，执行重新加载工作区即可恢复/)
  const texts = anomalyTexts(plugin)
  assert.ok(texts.some((text) => text.includes('工作区目录不可访问')), '不可访问提示在异常区')
  assert.ok(texts.some((text) => text.includes('全局设置文件损坏')), '设置损坏提示与不可访问同屏并列')

  // 场景 2
  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  settings = { ok: true }
  await reloadViaControl(plugin)
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, scansBefore + 1, '修复设置同样经面板重新读取工作区')
  assert.equal(plugin.pageSession.state.settingsCorrupted, false, '设置修复经真实读取生效')
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '设置修复不吞目标不可访问')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]')?.getAttribute('data-kind'), 'target-unreachable', '不可访问提示仍在')
  assert.ok(anomalyTexts(plugin).every((text) => text.includes('全局设置文件损坏') === false), '设置损坏提示不再同屏')

  // 场景 3
  scan = () => scanOf('/work/a', [config('c1', 1000)], [], [])
  await reloadViaControl(plugin)
  assert.equal(plugin.pageSession.state.targetUnreachable, false, '目录恢复后不可访问取消')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '恢复后读取失败提示收起')
  assert.ok(plugin.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '配置行随修复后的读取恢复')
  assert.ok(anomalyTexts(plugin).every((text) => text.includes('全局设置文件损坏') === false), '异常区不再有设置损坏')
})

test('读取暂时失败保留已显示的运行配置元数据；成功读取才释放该显示层', async (t) => {
  let readFails = false
  let listC2 = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') {
        if (readFails) return unreachableScan()
        return scanOf('/work/a', [config('c1', 1000), ...(listC2 ? [config('c2', 2000)] : [])], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      if (path.endsWith('/display')) return { ok: true, config: { configId: 'c2', label: '未载入任务', hidden: false, group: null, order: 2000 } }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const runId = '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f03'
  await plugin.emitFrame({ kind: 'state', runId, runSeq: 1, configId: 'c2', state: 'running', workspace: '/work/a' })
  await plugin.refresh()
  assert.equal(plugin.pageSession.displayRows?.get(runId)?.label, '未载入任务', '失败前独立显示层由实际补取结果填入')
  assert.match(plugin.document.querySelector('.rd-list').textContent, /未载入任务/, '失败前独立显示层正在用于该行')
  readFails = true
  const before = plugin.calls.length
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.calls.slice(before).filter(call => call.path === '/scan').length, 1, '重新加载实际失败')
  assert.equal(plugin.pageSession.displayRows.get(runId)?.label, '未载入任务', '读取失败不丢弃已显示的独立配置元数据')
  readFails = false
  listC2 = true
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.pageSession.displayRows.has(runId), false, '成功读取已含 c2，释放这条运行专用显示元数据')
})

test('设置读取网络失败不冒充设置损坏:无异常扫描时列表照常且无设置损坏提示', async (t) => {
  // 场景 4:/settings 返回 store/corrupted 之外的业务错误,合并判据不得并入 settingsCorrupted
  let settings = { ok: false, code: 'settings/network' }
  const plugin = await openPanel(({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/settings') return settings
    if (path === '/runs') return { ok: true, runs: [] }
    return { ok: true }
  })
  t.after(() => plugin.dispose())
  settings = { ok: false, code: 'settings/network', reason: 'upstream-unreachable' }
  await reloadViaControl(plugin)
  assert.notEqual(plugin.pageSession.state.settingsCorrupted, true, '非损坏的设置读取失败不冒充设置损坏')
  assert.equal(plugin.pageSession.state.targetUnreachable, false, '工作区读取正常时不可访问不成立')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '不显示读取失败提示')
  assert.ok(plugin.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '列表照常')
  assert.ok(anomalyTexts(plugin).every((text) => text.includes('全局设置文件损坏') === false), '异常区无设置损坏提示')
})
