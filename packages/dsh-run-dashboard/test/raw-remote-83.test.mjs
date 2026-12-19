// ACC-RAW-06:docker-remote 的原始日志入口只复制不打开。
//
// 规格(需求 r24 第 10 节《原始日志入口》L735 第 6 项、L673 宿主打开表、L919):
// docker-remote 的日志文件在远程持有机上,宿主侧不可直达,原始日志入口
// 「不可达,只复制」——直接复制，不走本地打开的二次点击确认。
//
// 前提由夹具表达:配置引用远程目标(configs 每项带 targetId,磁盘账本 A 面字段),
// 记录的 logPath 是远程持有机上的绝对路径。
//
// 持有机归属来自 GET /runs，不取当前可能已经换了目标的配置。
//
// 跑的是构建产物 lib/client.js,挂载走 helpers/panel-harness.mjs;运行前先
// node scripts/build-client.mjs 重建产物。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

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

const REMOTE_LOG_PATH = '/data/logs/c1.log'

const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  logPath: REMOTE_LOG_PATH,
  ...patch,
})

// 一行的夹具:一个引用远程目标的配置、一条记录、一条日志读取
const mount = async ({ runs = [record('run-1', 'c1', 'stopped')], remoteLogRunIds = ['run-1'] } = {}) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { targetId: 't-remote' })], [], [])
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new' }
      if (path === '/runs') return { ok: true, runs, remoteLogRunIds }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

const spyOpen = (plugin) => {
  const opened = []
  plugin.dom.window.open = (...args) => {
    opened.push(args)
    return null
  }
  return opened
}

const spyClipboard = (plugin) => {
  const written = []
  Object.defineProperty(plugin.dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => written.push(text) },
  })
  return written
}

const rowOf = (plugin, runId) => plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`)
const menuOf = (plugin) => plugin.document.querySelector('[data-role="row-menu"]')
const logButtonOf = (plugin) => menuOf(plugin)?.querySelector('[data-role="open-log-file"]') ?? null
const openMenu = async (plugin, runId) => {
  await plugin.click(rowOf(plugin, runId).querySelector('[data-role="row-more"]'))
  assert.ok(menuOf(plugin) !== null, '行内更多按钮打开行菜单')
}

test('ACC-RAW-06:实时新增和换代按本代持有机决定复制或打开，不复用上代按钮', async t => {
  const runs = []
  const remoteLogRunIds = ['run-1']
  const plugin = await mount({ runs, remoteLogRunIds })
  t.after(() => plugin.dispose())
  const opened = spyOpen(plugin)
  const written = spyClipboard(plugin)
  const source = plugin.sources.find(item => !item.url.includes('runId='))
  const deliver = async (runSeq, logPath) => {
    runs[0] = record('run-1', 'c1', 'running', { runSeq, logPath })
    const { logPath: omitted, ...frame } = runs[0]
    await plugin.deliverRaw(source, 'message', { data: JSON.stringify({ kind: 'state', ...frame }) })
  }
  await deliver(1, REMOTE_LOG_PATH)
  await openMenu(plugin, 'run-1')
  assert.equal(logButtonOf(plugin).textContent, '复制远程日志路径')
  await plugin.click(logButtonOf(plugin))
  assert.deepEqual(written, [REMOTE_LOG_PATH])
  remoteLogRunIds.length = 0
  await deliver(2, '/local/c1.log')
  if (!menuOf(plugin)) await openMenu(plugin, 'run-1')
  assert.equal(logButtonOf(plugin).textContent, '打开原始日志文件')
  await plugin.click(logButtonOf(plugin))
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'armed')
  remoteLogRunIds.push('run-1')
  await deliver(3, REMOTE_LOG_PATH)
  if (!menuOf(plugin)) await openMenu(plugin, 'run-1')
  await plugin.click(logButtonOf(plugin))
  assert.deepEqual(written, [REMOTE_LOG_PATH, REMOTE_LOG_PATH])
  assert.deepEqual(opened, [])
})

test('ACC-RAW-06:docker-remote 记录的原始日志入口悬停写完整路径,两次点击后不发起打开', async (t) => {
  const plugin = await mount()
  t.after(() => plugin.dispose())
  const opened = spyOpen(plugin)
  const written = spyClipboard(plugin)
  await openMenu(plugin, 'run-1')
  assert.ok(logButtonOf(plugin) !== null, '远程目标的记录行同样有原始日志入口')
  assert.equal(logButtonOf(plugin).getAttribute('title'), `复制远程日志路径：${REMOTE_LOG_PATH}`)

  await plugin.click(logButtonOf(plugin))
  assert.deepEqual(written, [REMOTE_LOG_PATH])
  assert.deepEqual(opened, [], '首次点击不打开文件')

  if (!menuOf(plugin)) await openMenu(plugin, 'run-1')
  await plugin.click(logButtonOf(plugin))
  assert.deepEqual(written, [REMOTE_LOG_PATH, REMOTE_LOG_PATH])
  assert.deepEqual(opened, [], 'docker-remote 不可达,第二次点击也不发起打开,只走完整路径复制')
})

test('ACC-RAW-06:远程记录右键只有一个日志路径入口，不显示本地打开和所在目录', async (t) => {
  const plugin = await mount()
  t.after(() => plugin.dispose())
  const opened = spyOpen(plugin)
  const written = spyClipboard(plugin)

  await plugin.contextMenu(rowOf(plugin, 'run-1'))
  assert.doesNotMatch(menuOf(plugin).textContent, /打开原始日志文件|查看日志|所在目录/)
  assert.equal(menuOf(plugin).querySelectorAll('[data-role="open-log-file"]').length, 1)
  await plugin.click(logButtonOf(plugin))
  assert.deepEqual(written, [REMOTE_LOG_PATH], '复制的是远程持有机上的完整路径')
  assert.deepEqual(opened, [], '只复制不打开窗口')
})
