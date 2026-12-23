// ACC-LOGV-56: 原始日志入口的复位事件含收起再展开(面板收起为悬浮球本身不产生「移出面板」事件);
// 深搜模态框关闭再打开不算重新打开。走真实面板挂载(helpers/panel-harness.mjs)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { loadReact } from './helpers/real-dom.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  logPath: `/data/logs/${configId}.log`,
  ...patch,
})

const menuOf = (plugin) => plugin.document.querySelector('[data-role="row-menu"]')
const logButtonOf = (plugin) => menuOf(plugin)?.querySelector('[data-role="open-log-file"]') ?? null
const rowOf = (plugin, runId) => plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`)
const clickLogInMenu = async (plugin) => {
  loadReact().act(() => { logButtonOf(plugin).click() })
}

async function mount() {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new' }
      if (path === '/runs') return { ok: true, runs: [record('run-1', 'c1', 'stopped')] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

test('首次点击原始日志后重绘不抢回菜单焦点，保留二次确认', async t => {
  const plugin = await mount()
  t.after(() => plugin.dispose())
  await plugin.click(rowOf(plugin, 'run-1').querySelector('[data-role="row-more"]'))
  const button = logButtonOf(plugin)
  // DOM 的 click() 不像真实鼠标按下那样先转移焦点。
  button.focus()
  await clickLogInMenu(plugin)
  assert.equal(plugin.document.activeElement === button, true)
  assert.equal(button.getAttribute('data-open-state'), 'armed')
})

test('ACC-LOGV-56 收起再展开是原始日志入口的复位事件', async (t) => {
  const plugin = await mount()
  t.after(() => plugin.dispose())
  plugin.dom.window.open = () => { throw new Error('host cannot open') }
  await plugin.click(rowOf(plugin, 'run-1').querySelector('[data-role="row-more"]'))
  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/, '打开失败留下原因')
  // 收起(悬浮球)再展开:复位事件生效,失败原因清掉、倒计时复位
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.document.querySelector('[data-role="open-log-failure"]'), null, '收起再展开后失败原因清掉')
  await plugin.click(rowOf(plugin, 'run-1').querySelector('[data-role="row-more"]'))
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '收起再展开后回到初始状态')
  assert.equal(menuOf(plugin).querySelector('[data-role="open-log-failure"]'), null, '菜单不显示失败原因')
})
