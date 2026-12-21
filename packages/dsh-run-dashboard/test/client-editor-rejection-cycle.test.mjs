// r24 L31 / L32 / L523：运行拒绝与配置编辑器关闭的反馈边界。
// 完整构建产物 + 真实 React + jsdom，仅用假路由；三个场景互不共享状态。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  SESSION_A,
  WS_A,
  WS_B,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  textOf,
  workspacesState,
} from './helpers/panel-harness.mjs'

const SCAN = '/scan'
const RUNS = '/runs'
const EDITOR = '/editor'
const REASON = '已有活动态记录'
const REJECTION = 'run/conflict'
const HEALTHY = config('c1', 1000, { label: '健康服务', command: 'node', args: ['healthy.js'] })
const OTHER = config('c2', 2000, { label: '另一服务', command: 'node', args: ['other.js'] })

const row = (plugin, configId) => {
  const node = [...plugin.document.querySelectorAll('.rd-list .rd-row')]
    .find((item) => item.getAttribute('data-config-id') === configId)
  assert.ok(node !== undefined, `应有配置行 ${configId}`)
  return node
}

const editor = (configs) => ({
  ok: true,
  workspace: { id: WS_A.workspaceId, path: WS_A.path, title: WS_A.title },
  base: { ledger: { configs }, tasks: [] },
  revision: 3,
  configs,
  groups: [],
  targets: [],
  sdks: [],
  writable: true,
})

const routes = ({ configs = [HEALTHY], rejectAlways = true } = {}) => ({ path, method }) => {
  if (path === SCAN) return scanOf(WS_A.path, configs, [], [])
  if (path === RUNS && method === 'POST') {
    return rejectAlways
      ? { ok: false, code: REJECTION, reason: REASON }
      : { ok: true, runId: 'accepted-run', configId: 'c1', state: 'running', runSeq: 1 }
  }
  if (path === RUNS) return { ok: true, runs: [] }
  if (path === EDITOR) return editor(configs)
  return { ok: true }
}

async function mount(t, options) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routes(options),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

async function rejectRow(plugin, configId = 'c1', { select = true, viaMenu = false } = {}) {
  const target = row(plugin, configId)
  if (select) await plugin.click(target)
  await plugin.refresh()
  const runsBefore = plugin.calls.filter((call) => call.path === RUNS && call.method === 'POST').length
  if (viaMenu) {
    await plugin.contextMenu(row(plugin, configId))
    const item = plugin.document.querySelector('[data-menu-item="run"]')
    assert.ok(item !== null, `配置 ${configId} 菜单应有运行控件`)
    await plugin.click(item)
  } else {
    const control = row(plugin, configId).querySelector('[data-action="run"]')
    assert.ok(control !== null, `配置 ${configId} 应有行内运行控件`)
    await plugin.click(control)
  }
  await plugin.refresh()
  assert.equal(plugin.calls.filter((call) => call.path === RUNS && call.method === 'POST').length, runsBefore + 1,
    '运行请求实际发出一次')
  assert.match(textOf(plugin.document), new RegExp(REJECTION), '被拒码显示在页内')
  assert.match(textOf(plugin.document), new RegExp(REASON), '被拒原因显示在页内')
  return target
}

async function openEditor(plugin) {
  const entry = plugin.document.querySelector('[data-role="open-configs"]')
  assert.ok(entry !== null && entry.disabled === false, '配置编辑器入口可用')
  await plugin.click(entry)
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '配置编辑器已打开')
}

async function clickCloseAndVerifyScan(plugin) {
  const reads = plugin.calls.filter((call) => call.path === SCAN && call.method === 'GET').length
  await plugin.click(plugin.document.querySelector('.rd-editor-close'))
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '关闭按钮移除编辑器遮罩')
  const closedScans = plugin.calls.filter((call) => call.path === SCAN && call.method === 'GET').slice(reads)
  assert.equal(closedScans.length, 1, '关闭按钮触发一次 /scan GET')
  assert.equal(closedScans[0].headers['x-dsh-workspace-id'], WS_A.workspaceId, '关闭重读绑定工作区')
}

test('r24 L31/L32:健康配置拒绝 -> 打开编辑器 -> 关闭发 /scan GET 并清掉旧拒绝', async (t) => {
  // Given 健康配置 c1 已被行内运行拒绝，页面显示拒绝且没有草稿改动。
  const plugin = await mount(t)
  await rejectRow(plugin)
  await openEditor(plugin)

  // When 不改草稿直接点编辑器关闭按钮。
  await clickCloseAndVerifyScan(plugin)

  // Then 旧拒绝不在屏上残留，页内不发保存。
  assert.equal(/run\/conflict|已有活动态记录/.test(textOf(plugin.document)), false, '关闭后页内不再有旧拒绝')
  assert.equal(plugin.calls.some((call) => call.path === '/editor/save'), false, '无草稿关闭不发保存')
})

test('r24 L31/L32/L523:关闭编辑器重读清掉旧拒绝，另配置的拒绝不挂到当前对象', async (t) => {
  // Given 同配置与另配置都在编辑器打开后被拒绝；编辑器覆盖期间直接发同一公开运行按钮的动作。
  const plugin = await mount(t, { configs: [HEALTHY, OTHER] })
  await rejectRow(plugin, 'c1')
  await openEditor(plugin)
  await rejectRow(plugin, 'c1')
  const log = '.rd-log .rd-log-tail [data-item="rejected"]'
  assert.match(plugin.document.querySelector(log)?.textContent ?? '', /run\/conflict/)
  await rejectRow(plugin, 'c2', { select: false, viaMenu: true })
  assert.equal(plugin.pageSession.rejected?.configId, 'c2', '被拒对象仍为另一个配置')
  assert.equal(plugin.document.querySelector(log), null, '重试被拒不改变已选的 c1，反馈不进入 c1 日志尾')

  // When 关闭编辑器，读回列表与选择的当前状态。
  await clickCloseAndVerifyScan(plugin)

  // Then c1/c2 都还是可操作的已加载配置行；关闭后的重读不保留旧拒绝，不把拒绝挂到当前选择。
  assert.match(textOf(plugin.document), /健康服务/)
  assert.match(textOf(plugin.document), /另一服务/)
  assert.equal(/run\/conflict|已有活动态记录/.test(textOf(plugin.document)), false, '关闭后旧拒绝不驻留')
  assert.equal(plugin.pageSession.rejected, null, '读回后的活动拒绝为空')
  assert.equal(plugin.calls.some((call) => call.path === '/editor/save'), false, '此场景未写盘')
})
