// 验收矩阵 WS 组剩余条目(需求 L68-L110、L724):
//   ACC-WS-23 异常态叠加优先级(纯函数 + 面板实测)
//   ACC-WS-24 目标不可访问与全局设置损坏不改变行的显示规则
//   ACC-WS-31 文件级损坏:记录级操作可用;写配置的操作置灰且悬停按细分原因
//   ACC-WS-32 文件级损坏:选中的已确认终态记录照样临时显示
//   ACC-WS-35 迁移失败:点运行返回带 migration-failed 的配置损坏(服务层)
//   ACC-WS-37 目标不可访问:记录级操作全部可用;写配置全部置灰;提示含重载恢复指引
//   ACC-WS-39 目标不可访问:恢复后下一次成功读取清除标记;重载换工作区清除标记;与无工作区同时成立按不可访问态
//   ACC-WS-47 两者同时损坏按运行记录损坏显示
//   ACC-WS-93 右键表按六种行分别取值
//   ACC-WS-94 「配置尚无记录」只看已加载工作区名下的记录

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  WS_A,
  WS_B,
  SESSION_A,
  SESSION_B,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { ANOMALY } from '../src/client-list/visibility.js'
import { anomalyOf, configCorruptedTitle, grayReasonsOf, rowMenuOf } from '../src/client-list/menu.js'
import { createListState, listPlanOf } from '../src/client-list/state.js'

// ---------- 夹具 ----------

const UNREACHABLE_SCAN = { ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' }
const UNAVAILABLE_TITLE = '工作区目录不可访问'
const UNAVAILABLE_HINT = '目录恢复可访问后，执行重新加载工作区即可恢复'

const CORRUPTED_FILE_SCAN = {
  ok: false,
  code: 'config/corrupted',
  reason: 'syntax-error',
  detail: 'Unexpected token } in JSON at position 12',
  workspace: '/work/a',
  tasksPath: '/work/a/.vscode/tasks.json',
  supplementPath: '/work/a/.vscode/dsh-tasks.json',
  legacyPath: null,
}
const STORE_CORRUPTED_RUNS = {
  ok: false,
  code: 'store/corrupted',
  store: 'runs',
  path: '/data/runs.json',
}
const SETTINGS_CORRUPTED = {
  ok: false,
  code: 'store/corrupted',
  store: 'settings',
  reason: 'settings-corrupted',
  path: '/data/settings.json',
}

const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({
  runId,
  configId,
  workspace,
  state,
  runSeq: 1,
  ...patch,
})

const reloadButton = (document) =>
  document.querySelector('[data-role="reload"]')
  ?? [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))

const rowOf = (document, configId) => document.querySelector(`.rd-list .rd-row[data-config-id="${configId}"]`)
const menuOf = (document) => document.querySelector('[data-role="row-menu"]')
const menuItemOf = (document, id) => document.querySelector(`[data-role="row-menu"] [data-menu-item="${id}"]`)

// 写配置的操作(需求 L72/L76/L78):五种不可写态共用一份
const CONFIG_LEVEL_IDS = ['hide', 'moveToNewGroup']

const menuRowOf = (patch) => {
  const items = rowMenuOf(patch)
  return { items, byId: new Map(items.map((item) => [item.id, item])) }
}

// ---------- ACC-WS-23 异常态叠加优先级 ----------

test('ACC-WS-23 异常态叠加优先级:运行记录损坏 > 文件级损坏与迁移失败 > 目标不可访问 > 全局设置损坏,全局设置损坏与其他互不干涉', () => {
  const S = ANOMALY.STORE_CORRUPTED
  const F = ANOMALY.CONFIG_CORRUPTED
  const M = ANOMALY.MIGRATION_FAILED
  const C = ANOMALY.MIGRATION_COLLISION
  const T = ANOMALY.TARGET_UNREACHABLE
  const N = ANOMALY.NOT_WRITABLE

  // 全局运行记录损坏最高:与任何一档叠加都是它
  assert.equal(anomalyOf({ storeCorrupted: true }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, loadFailure: 'syntax-error' }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, loadFailure: 'migration-failed' }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, loadFailure: 'migration-collision' }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, targetUnreachable: true }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, notWritable: true }), S)
  assert.equal(anomalyOf({ storeCorrupted: true, loadFailure: 'migration-failed', targetUnreachable: true, notWritable: true }), S)

  // 文件级损坏与迁移失败高于目标不可访问、`.vscode` 不可写
  assert.equal(anomalyOf({ loadFailure: 'syntax-error', targetUnreachable: true }), F)
  assert.equal(anomalyOf({ loadFailure: 'shape-invalid', targetUnreachable: true, notWritable: true }), F)
  assert.equal(anomalyOf({ loadFailure: 'migration-failed', targetUnreachable: true }), M)
  assert.equal(anomalyOf({ loadFailure: 'migration-collision', targetUnreachable: true }), C)
  assert.equal(anomalyOf({ loadFailure: 'migration-failed', notWritable: true }), M)

  // 目标不可访问高于 `.vscode` 不可写;目标不可访问自带 workspace/ 前缀的 loadFailure 不上升成文件级损坏
  assert.equal(anomalyOf({ targetUnreachable: true, loadFailure: 'workspace/unavailable', notWritable: true }), T)
  assert.equal(anomalyOf({ targetUnreachable: true, notWritable: true }), T)

  // 全局设置损坏不进客户端异常态;面板读取设置并独立呈现,其余各档单独取值不受它影响
  assert.equal(anomalyOf({ loadFailure: 'syntax-error' }), F)
  assert.equal(anomalyOf({ targetUnreachable: true }), T)
  assert.equal(anomalyOf({ notWritable: true }), N)
  assert.equal(anomalyOf({}), ANOMALY.NONE)
})

test('ACC-WS-23 实测叠加:全局运行记录损坏与文件级损坏同时成立时面板按运行记录损坏显示', async (t) => {
  let storeCorrupted = false
  let fileCorrupted = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return fileCorrupted ? CORRUPTED_FILE_SCAN : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return storeCorrupted ? STORE_CORRUPTED_RUNS : { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
  storeCorrupted = true
  fileCorrupted = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.storeCorrupted, true, '运行记录损坏态成立')
  assert.ok(plugin.document.querySelector('[data-role="store-corrupted"]') !== null, '列表区显示运行记录损坏那条错误')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '其它异常态提示不显示')
  assert.equal(plugin.document.querySelector('.rd-list .rd-row'), null, '运行记录损坏时没有任何配置行')
  assert.equal(plugin.document.querySelectorAll('[data-role="other-header"]').length, 0, '没有其他工作区分组')
  const noticeKinds = [...plugin.document.querySelectorAll('[data-notice-kind]')].map((node) => node.getAttribute('data-notice-kind'))
  assert.deepEqual(noticeKinds, [], '列表区顶部提示只显示运行记录损坏那一条(其余提示不显示)')
  const text = plugin.document.querySelector('.rd-list')?.textContent ?? ''
  assert.match(text, /运行记录文件损坏/, '错误文案')
  assert.match(text, /\/data\/runs\.json/, '路径')
  assert.match(text, /打开所在目录/, '打开所在目录入口')
  assert.match(text, /复制路径/, '复制路径入口')
})

// ---------- ACC-WS-24 / ACC-WS-47 ----------

test('ACC-WS-24 目标不可访问不改变行的显示规则:已加载配置行与孤儿行原样保留', async (t) => {
  let targetGone = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return targetGone ? UNREACHABLE_SCAN : scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('r-stop', 'c1', 'stopped'), record('r-orphan', 'gone', 'stopped')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态 c1 行在')
  assert.equal(rowOf(plugin.document, 'c1')?.getAttribute('data-state'), 'stopped', '正常态 c1 有已停止记录')
  targetGone = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '目标不可访问 c1 行仍在')
  assert.equal(rowOf(plugin.document, 'c1')?.getAttribute('data-state'), 'stopped', '行的记录状态不受目标不可访问影响')
  assert.ok(rowOf(plugin.document, 'c2') !== null, '无记录的配置行仍在')
  assert.ok(plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-orphan"]') !== null, '孤儿行不受影响')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]')?.getAttribute('data-kind'), 'target-unreachable', '提示是目标不可访问')
})

test('ACC-WS-24 全局设置损坏不改变行的显示规则:列表、记录、选中照常,设置错误独立显示', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/settings') return SETTINGS_CORRUPTED
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], []), settingsCorrupted: true }
      if (path === '/runs') {
        return {
          ok: true,
          runs: [
            record('r1', 'c1', 'stopped', '/work/a', { logPath: '/data/logs/r1.log' }),
            record('r2', 'c2', 'failed-exit', '/work/a', { logPath: '/data/logs/r2.log' }),
          ],
        }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.pageSession.state.storeCorrupted, false, '运行记录没坏')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '没有读取失败提示(设置损坏不是面板异常态)')
  assert.match(plugin.document.querySelector('.rd-list-pane [data-notice-kind="anomaly"]')?.textContent ?? '', /全局设置文件损坏/, '全局设置损坏以独立提示出现在异常区')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '配置行照常显示')
  assert.equal(rowOf(plugin.document, 'c1')?.getAttribute('data-state'), 'stopped', '记录行按记录状态显示')
  assert.ok(rowOf(plugin.document, 'c2') !== null, '配置行照常显示')
  assert.equal(rowOf(plugin.document, 'c2')?.getAttribute('data-state'), 'failed-exit', '记录行按记录状态显示')
  await plugin.click(rowOf(plugin.document, 'c1'))
  assert.ok(plugin.document.querySelector('.rd-row--selected') !== null, '详情区照常出现')
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/a', '已加载工作区照常')
})

test('ACC-WS-47 两者同时损坏(运行记录与文件)按运行记录损坏显示', async (t) => {
  let both = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return both ? CORRUPTED_FILE_SCAN : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return both ? STORE_CORRUPTED_RUNS : { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
  both = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.storeCorrupted, true, '按运行记录损坏')
  assert.ok(plugin.document.querySelector('[data-role="store-corrupted"]') !== null, '显示运行记录损坏那条')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '文件级损坏提示不显示')
  // 顶部只保留「运行配置」入口,不再提供紧邻的 ＋ 新建入口
  assert.equal(plugin.document.querySelector('[data-role="new-config"]'), null, '顶部不显示新建配置入口')
  assert.equal(plugin.document.querySelectorAll('.rd-float-actions [data-role="open-configs"]').length, 1, '顶部保留唯一的运行配置入口')
  assert.equal(plugin.document.querySelector('[data-role="empty-new"]'), null, '已有配置时不出现空态新建入口')
})

test('ACC-WS-47 两者同时损坏且零配置:置灰的新建入口照常显示,零配置那句不显示', async (t) => {
  let both = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return both ? { ...CORRUPTED_FILE_SCAN, ok: true, corrupted: true } : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return both ? STORE_CORRUPTED_RUNS : { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  both = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.storeCorrupted, true, '按运行记录损坏')
  assert.equal(rowOf(plugin.document, 'c1'), null, '运行记录损坏时没有配置行')
  const emptyNew = plugin.document.querySelector('[data-role="empty-new"]')
  assert.ok(emptyNew !== null, '零配置时保留置灰的新建入口')
  assert.equal(emptyNew.disabled, true)
  assert.equal(emptyNew.getAttribute('title'), '运行记录文件损坏，修复后重新加载再新建')
  assert.doesNotMatch(plugin.document.querySelector('.rd-list')?.textContent ?? '', /还没有运行配置/, '零配置空态标题不显示')
})

// ---------- ACC-WS-31 文件级损坏 ----------

test('ACC-WS-31 文件级损坏:置灰悬停文案按细分原因取那一句', () => {
  const plan = grayReasonsOf({ anomaly: ANOMALY.CONFIG_CORRUPTED })
  assert.equal(plan.plan, '配置文件损坏', '写配置一组悬停')
  assert.equal(plan.editConfig, '配置文件损坏', '编辑器入口悬停')
  assert.equal(plan.newConfig, '配置文件损坏', '新建入口悬停')
  assert.equal(plan.record, null, '记录级操作不置灰')
  assert.equal(configCorruptedTitle('syntax-error'), '配置文件损坏')
  assert.equal(configCorruptedTitle('shape-invalid'), '配置文件损坏')
  assert.equal(configCorruptedTitle('order-invalid'), '配置顺序字段不合法')
  assert.equal(configCorruptedTitle('label-collision'), '任务文件里有同名任务')
  assert.equal(configCorruptedTitle('unknown-reason'), '配置文件损坏')
})

test('ACC-LIST-50 在运行配置中复制隐藏的实例配置，关闭后默认列表显示副本', async t => {
  const source = { ...config('original', 1000), hidden: true }
  const configs = [source]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [...configs], [], [])
      if (path === '/runs') return { ok: true, runs: [record('r1', 'original', 'running')] }
      if (path === '/editor') return { ...scanOf('/work/a', [...configs], [], []), base: { ledger: { configs }, tasks: [] } }
      if (path === '/editor/duplicate' && method === 'POST') {
        const copy = { ...config('copy', 2000), label: '服务副本', hidden: false }
        configs.push(copy)
        return { ok: true, config: copy, configId: copy.configId, revision: 2, base: { ledger: { configs }, tasks: [] } }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(rowOf(plugin.document, 'copy'), null)
  await plugin.click(rowOf(plugin.document, 'original'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="copy"]'))
  await plugin.click(plugin.document.querySelector('.rd-editor-close'))
  await plugin.refresh()
  assert.match(rowOf(plugin.document, 'copy').textContent, /服务副本/)
  assert.equal(configs.length, 2)
  assert.equal(source.hidden, true)
})

test('ACC-WS-66 文件损坏与迁移失败按各自规则显示，恢复后还原配置名', async t => {
  let failure = null
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return failure ?? scanOf('/work/a', ['live', 'done', 'idle'].map((id, i) => ({ ...config(id, 1000 * (i + 1)), label: `名称-${id}` })), [], [])
      if (path === '/runs') return { ok: true, runs: [record('a', 'live', 'running'), record('b', 'done', 'exited'), record('c', 'orphan', 'exited')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rows = () => [...plugin.document.querySelectorAll('.rd-list .rd-row')].map(row => row.dataset.configId ?? ({ a: 'live', b: 'done', c: 'orphan' })[row.dataset.runId]).sort()
  const normal = ['done', 'idle', 'live', 'orphan']
  assert.deepEqual(rows(), normal)
  failure = CORRUPTED_FILE_SCAN
  await plugin.click(reloadButton(plugin.document))
  assert.deepEqual(rows(), ['live', 'orphan'])
  failure = { ...failure, reason: 'migration-failed', legacyPath: '/work/a/legacy.json' }
  await plugin.click(reloadButton(plugin.document))
  assert.deepEqual(rows(), normal)
  for (const id of ['a', 'b', 'c']) assert.ok(plugin.document.querySelector(`.rd-list .rd-row[data-run-id="${id}"]`))
  assert.doesNotMatch(rowOf(plugin.document, 'live').textContent, /名称-/)
  assert.match(rowOf(plugin.document, 'live').textContent, /live/)
  failure = null
  await plugin.click(reloadButton(plugin.document))
  assert.deepEqual(rows(), normal)
  assert.match(rowOf(plugin.document, 'live').textContent, /名称-live/)
})

test('ACC-WS-31 文件级损坏:记录级操作与原始日志入口、重新加载可用;写配置的操作置灰且悬停写明原因', async (t) => {
  let corrupted = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return corrupted ? CORRUPTED_FILE_SCAN : scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'GET') return { ok: true, runs: [record('r-run', 'c1', 'running', '/work/a', { logPath: '/data/logs/r-run.log' })] }
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'r-new' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态配置行在')
  corrupted = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/a', '读取失败保留已加载工作区')
  const failure = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(failure !== null, '列表区顶部出现读取失败提示')
  assert.equal(failure.getAttribute('data-kind'), 'config-corrupted', '提示档位是文件级损坏')
  // 需求 L68 前置例外:没有配置行,只有活动态记录行(它承载在同一个 configId 上)
  // 行自身的 typeof 由 listPlanOf 定:配置行 data-kind=config,带上记录的状态徽章
  const liveRow = plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-run"]')
  assert.ok(liveRow !== null, '活动态记录行照常显示')
  assert.equal(liveRow.getAttribute('data-state'), 'running', '活动态记录行带记录状态')
  assert.equal(liveRow.getAttribute('data-kind'), 'config', '行按配置行形态出现(配置行按服务端 listPlanOf 判定)')
  // 没有记录的配置行不出:另一条配置 c2 无记录,文件级损坏时没有 c2 行
  assert.equal(rowOf(plugin.document, 'c2'), null, '无记录的配置行不显示')
  // 重新加载可用
  assert.equal(reloadButton(plugin.document)?.disabled, false, '重新加载工作区可用')
  // 顶部只保留「运行配置」入口,不再提供紧邻的 ＋ 新建入口
  assert.equal(plugin.document.querySelector('[data-role="new-config"]'), null, '顶部不显示新建配置入口')
  assert.equal(plugin.document.querySelectorAll('.rd-float-actions [data-role="open-configs"]').length, 1, '顶部保留唯一的运行配置入口')
  // 文件级损坏属硬失败(grayReasonsOf):运行配置入口置灰并悬停原因
  const openConfigs = plugin.document.querySelector('[data-role="open-configs"]')
  assert.equal(openConfigs?.disabled, true, '文件级损坏时运行配置入口置灰')
  assert.equal(openConfigs?.getAttribute('title'), '配置文件损坏', '运行配置入口悬停写明原因')
  // 右键菜单:记录级操作可用,写配置的操作置灰并悬停
  await plugin.contextMenu(liveRow)
  assert.ok(menuOf(plugin.document) !== null, '活动态记录行右键菜单出现')
  const stop = menuItemOf(plugin.document, 'stop')
  assert.ok(stop !== null, '记录级「停止」在菜单里')
  assert.equal(stop.disabled, false, '记录级「停止」可用')
  assert.equal(stop.getAttribute('title'), null, '可用的记录级项没有置灰原因')
  assert.equal(menuItemOf(plugin.document, 'viewLog'), null)
  assert.equal(menuOf(plugin.document).querySelector('[data-role="open-log-file"]').disabled, false)
  // 这条行是配置存在、带活动态记录的行:写配置的操作整组置灰并悬停
  for (const id of CONFIG_LEVEL_IDS) {
    const item = menuItemOf(plugin.document, id)
    assert.ok(item !== undefined, `写配置的 ${id} 在菜单里`)
    assert.equal(item.disabled, true, `写配置的 ${id} 在文件级损坏下置灰`)
    assert.equal(item.getAttribute('title'), '配置文件损坏', `${id} 悬停写明原因`)
  }
  // 点置灰的配置级项不发调用(持有节点引用再点,菜单项本身在点击前仍在文档里)
  const before = plugin.calls.filter((call) => call.method !== 'GET').length
  assert.equal(menuItemOf(plugin.document, 'duplicate'), null)
  await plugin.click(menuItemOf(plugin.document, 'hide'))
  assert.equal(plugin.calls.filter((call) => call.method !== 'GET').length, before, '点置灰的隐藏不发请求')
  // 原始日志入口可用(行上的原始日志图标)
  await plugin.click(liveRow.querySelector('[data-role="row-more"]'))
  const logIcon = plugin.document.querySelector('[data-role="open-log-file"]')
  assert.ok(logIcon !== null, '活动态记录行上有原始日志入口')
  assert.equal(logIcon.disabled, false, '原始日志入口不受影响')
})

// ---------- ACC-WS-32 文件级损坏:选中的已确认终态记录照样临时显示 ----------

test('ACC-WS-32 文件级损坏:选中的已确认终态记录照样临时显示(temp 行),可清理可打开日志', async (t) => {
  let corrupted = false
  const stopped = record('r-stop', 'c1', 'stopped', '/work/a', { logPath: '/data/logs/r-stop.log' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return corrupted ? CORRUPTED_FILE_SCAN : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [stopped] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态配置行在')
  const stopRow = () => plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-stop"]')
  assert.ok(stopRow() !== null, '正常态记录行在')
  // 选中已确认终态记录
  await plugin.click(stopRow())
  assert.ok(plugin.document.querySelector('.rd-row--selected') !== null, '选中后详情区出现')
  // 进入文件级损坏
  corrupted = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/a', '已加载工作区保留')
  // 需求 L68:选中的已确认终态记录按临时显示留在屏上
  const temp = stopRow()
  assert.ok(temp !== null, '选中的已确认终态记录照样临时显示')
  assert.equal(temp.classList.contains('rd-row--temp'), true, '临时显示的行有 temp 标记')
  assert.equal(temp.getAttribute('data-state'), 'stopped', '记录状态照常')
  // 详情区还在
  assert.ok(plugin.document.querySelector('.rd-row--selected') !== null, '详情区保留')
  // 临时行上的记录级操作:清理与原始日志入口可用
  await plugin.contextMenu(temp)
  const clear = menuItemOf(plugin.document, 'clear')
  assert.ok(clear !== null, '临时显示的行有清理入口')
  assert.equal(clear.disabled, false, '清理可用(记录级操作)')
  assert.equal(menuItemOf(plugin.document, 'viewLog'), null)
  await plugin.click(temp.querySelector('[data-role="row-more"]'))
  const logIcon = plugin.document.querySelector('[data-role="open-log-file"]')
  assert.ok(logIcon !== null, '临时行使有原始日志入口')
  assert.equal(logIcon.disabled, false, '原始日志入口可用')
})

// ---------- ACC-WS-35 迁移失败:点运行返回带 migration-failed 的配置损坏 ----------

test('ACC-WS-35 迁移失败:点运行返回带 migration-failed 的配置损坏,不启动(服务层)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rd-ws35-'))
  const workspace = join(dir, 'ws')
  const data = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await mkdir(data, { recursive: true })
  // 旧配置无法解析 → 迁移失败(需求 L80)
  await writeFile(join(workspace, '.dsh', 'run', 'configs.json'), '{ "version": "1", "configurations": [ }', 'utf8')
  const store = createWorkspaceStore({ dataDir: data })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir: data,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    workspaceStore: store,
    timings: () => ({ gracefulMs: 400, forceMs: 3000 }),
  })
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await new Promise((done) => setTimeout(done, 100))
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  await service.init().catch(() => {})
  const started = await service.start({ workspace, configId: 'c1' })
  assert.equal(started.ok, false, '迁移失败时点运行不启动')
  assert.equal(started.code, 'config/corrupted', '返回配置损坏')
  assert.equal(started.reason, 'migration-failed', '带 migration-failed')
  // 不产生记录
  const report = await service.listReport()
  const runs = report.runs ?? []
  assert.equal(runs.length, 0, '被拒绝的请求不留记录')
})

// ---------- ACC-WS-37 目标不可访问 ----------

test('ACC-WS-23 只读时可运行和重启，叠加目标不可访问后置灰，停止仍可用', async t => {
  let gone = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return gone ? UNREACHABLE_SCAN : { ...scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], []), writable: false }
      if (path === '/runs') return { ok: true, runs: [record('r-run', 'c1', 'running', '/work/a')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  for (const unreachable of [false, true, false]) {
    gone = unreachable
    await plugin.click(reloadButton(plugin.document))
    assert.equal(plugin.pageSession.state.notWritable, true)
    for (const [id, action] of [['c1', 'restart'], ['c2', 'run']]) {
      const row = rowOf(plugin.document, id)
      await plugin.click(row)
      const button = row.querySelector(`[data-action="${action}"]`)
      assert.equal(button?.disabled, unreachable, action)
      if (unreachable) assert.match(button.title, /不可访问/)
      if (id === 'c1') assert.equal(row.querySelector('[data-action="stop"]')?.disabled, false)
    }
  }
})

test('ACC-WS-37 目标不可访问:记录级操作(含原始日志入口与复制路径)全部可用;写配置全部置灰且提示含重载恢复指引', async (t) => {
  let gone = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return gone ? UNREACHABLE_SCAN : scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'GET') {
        return {
          ok: true,
          runs: [
            record('r-run', 'c1', 'running', '/work/a', { logPath: '/data/logs/r-run.log' }),
            record('r-stop', 'c1', 'stopped', '/work/a', { logPath: '/data/logs/r-stop.log' }),
          ],
        }
      }
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'r-new' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态配置行在')
  gone = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  assert.equal(rowOf(plugin.document, 'c1')?.getAttribute('data-state'), 'running', '已加载列表保留')
  // 提示与恢复指引
  const failure = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(failure !== null, '列表区顶部出现不可访问提示')
  assert.equal(failure.getAttribute('data-kind'), 'target-unreachable', '提示档位')
  const hint = plugin.document.querySelector('[data-role="read-failure-hint"]')
  assert.equal(hint?.textContent, UNAVAILABLE_HINT, '提示含重载恢复指引')
  assert.equal(plugin.document.querySelectorAll('[data-role="read-failure-action"]').length, 0, '不带三个恢复动作')
  // 顶部只保留「运行配置」入口,不再提供紧邻的 ＋ 新建入口
  assert.equal(plugin.document.querySelector('[data-role="new-config"]'), null, '顶部不显示新建配置入口')
  assert.equal(plugin.document.querySelectorAll('.rd-float-actions [data-role="open-configs"]').length, 1, '顶部保留唯一的运行配置入口')
  assert.equal(plugin.document.querySelector('[data-role="empty-new"]'), null, '已有配置时不出现空态新建入口')
  // 原始日志入口可用
  await plugin.click(rowOf(plugin.document, 'c1').querySelector('[data-role="row-more"]'))
  const logIcon = plugin.document.querySelector('[data-role="open-log-file"]')
  assert.ok(logIcon !== null, '有原始日志入口')
  assert.equal(logIcon.disabled, false, '原始日志入口可用')
  // 右键菜单:记录级可用,写配置全部置灰,悬停「工作区目录不可访问」
  await plugin.contextMenu(rowOf(plugin.document, 'c1'))
  assert.ok(menuOf(plugin.document) !== null, '菜单出现')
  for (const id of ['copyRunId', 'copyConfigId', 'stop']) {
    const item = menuItemOf(plugin.document, id)
    assert.ok(item !== undefined, `记录级 ${id} 在菜单里`)
    assert.equal(item.disabled, false, `记录级 ${id} 可用`)
    assert.equal(item.getAttribute('title'), null, `记录级 ${id} 悬停没有置灰原因`)
  }
  for (const id of CONFIG_LEVEL_IDS) {
    const item = menuItemOf(plugin.document, id)
    assert.ok(item !== undefined, `写配置 ${id} 在菜单里`)
    assert.equal(item.disabled, true, `目标不可访问时 ${id} 置灰`)
    assert.equal(item.getAttribute('title'), UNAVAILABLE_TITLE, `${id} 悬停是工作区目录不可访问`)
  }
  // 点置灰项不产生调用,且不进「已撤销」分支
  const before = plugin.calls.length
  await plugin.click(menuItemOf(plugin.document, 'hide'))
  assert.equal(plugin.calls.length, before, '点置灰配置级项不发任何请求')
  const noticeTexts = [...plugin.document.querySelectorAll('[data-notice-kind]')].map((node) => node.textContent ?? '')
  assert.equal(noticeTexts.join('').includes('已撤销'), false, '置灰项不进入「本次操作已撤销」分支')
})

// ---------- ACC-WS-39 恢复后清除标记 / 换工作区清除 / 与无工作区同时成立 ----------

test('ACC-WS-39 目标不可访问:恢复后下一次成功读取清除标记', async (t) => {
  let gone = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return gone ? UNREACHABLE_SCAN : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态')
  gone = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入不可访问态')
  assert.ok(plugin.document.querySelector('[data-role="read-failure"]') !== null, '提示出现')
  // 目录恢复:下一次成功读取清除标记
  gone = false
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, false, '恢复后清除不可访问标记')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '提示消失')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '配置行仍在')
})

test('ACC-WS-39 目标不可访问:重新加载第 1 步照常执行,宿主给出另一个有效工作区时目标换成它并清除标记', async (t) => {
  let gone = false
  let currentPath = '/work/a'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        if (gone) return UNREACHABLE_SCAN
        if (currentPath === '/work/b') return scanOf('/work/b', [config('c9', 1000)], [], [])
        return scanOf('/work/a', [config('c1', 1000)], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态')
  gone = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入不可访问态')
  // 宿主会话切到工作区 B(原来那个目录恢复可访问),重新加载第 1 步给出另一个有效工作区
  gone = false
  currentPath = '/work/b'
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/b', '目标换成宿主给出的新工作区 B')
  assert.equal(plugin.pageSession.state.targetUnreachable, false, '不可访问标记随之清除')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '提示消失')
  assert.ok(rowOf(plugin.document, 'c9') !== null, '显示新工作区的配置行')
})

test('ACC-WS-39 目标不可访问与无工作区同时成立时按不可访问态显示', async (t) => {
  let gone = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return gone ? UNREACHABLE_SCAN : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('r-run', 'c1', 'running')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态')
  gone = true
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入不可访问态')
  // 宿主切到无工作区会话(会话不属于任何工作区)
  await plugin.setSessions({ byId: {}, state: 'ready' })
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '目标不可访问标记不因宿主切到无工作区而改变')
  const failure = plugin.document.querySelector('[data-role="read-failure"]')
  assert.equal(failure?.getAttribute('data-kind'), 'target-unreachable', '仍按不可访问态显示')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '列表原样保留')
})

// ---------- ACC-WS-93 右键表按六种行分别取值 ----------

test('ACC-WS-93 右键表按六种行分别取值:record/config/orphan/other/临时/隐藏配置', () => {
  // 1. 运行中不可重复运行，重启和停止可点。
  const recordRow = menuRowOf({ kind: 'record', state: 'running', anomaly: ANOMALY.NONE })
  assert.equal(recordRow.byId.get('run').enabled, false, '运行中不可再运行')
  assert.equal(recordRow.byId.get('run').title, '已有活动态记录，不能再运行')
  assert.equal(recordRow.byId.get('restart').enabled, true)
  assert.equal(recordRow.byId.get('stop').enabled, true)
  assert.equal(recordRow.byId.has('clear'), false, '运行中不展示清理')
  assert.equal(recordRow.byId.has('viewLog'), false)
  assert.equal(recordRow.byId.get('manageGroup').enabled, true)
  assert.equal(recordRow.byId.get('hide').enabled, true, '运行中隐藏可点')
  assert.equal(recordRow.byId.get('editConfig').enabled, true)
  for (const id of ['duplicate', 'deleteConfig']) assert.equal(recordRow.byId.has(id), false)
  assert.equal(recordRow.byId.get('copyConfigId').enabled, true)
  assert.equal(recordRow.byId.get('copyRunId').enabled, true)
  assert.equal(recordRow.byId.has('openLogDir'), false)
  // 记录行(已停止):运行/重启可点,清理可点
  const stoppedRow = menuRowOf({ kind: 'record', state: 'stopped', anomaly: ANOMALY.NONE })
  assert.equal(stoppedRow.byId.get('run').enabled, true)
  assert.equal(stoppedRow.byId.get('restart').enabled, false, '只有运行中可重启')
  assert.equal(stoppedRow.byId.get('clear').enabled, true)
  // 2. 配置行(无记录、未隐藏):没有记录级运行/重启按按钮表,配置级项都在
  const configRow = menuRowOf({ kind: 'config', state: 'idle', anomaly: ANOMALY.NONE })
  assert.equal(configRow.byId.get('run').enabled, true, '隐藏不影响运行')
  assert.equal(configRow.byId.get('restart').enabled, false, '没有记录可重启')
  assert.equal(configRow.byId.has('viewLog'), false, '配置行没有查看日志')
  assert.equal(configRow.byId.has('copyRunId'), false, '配置行没有 runId 可复制')
  assert.equal(configRow.byId.has('openLogDir'), false, '配置行没有原始日志目录')
  assert.equal(configRow.byId.get('hide').enabled, true)
  assert.equal(configRow.byId.get('copyConfigId').enabled, true)
  // 3. 隐藏配置的记录行(开关开着):隐藏项不出现
  const hiddenRow = menuRowOf({ kind: 'record', state: 'running', hidden: true, anomaly: ANOMALY.NONE })
  assert.equal(hiddenRow.byId.has('hide'), false, '隐藏配置行没有「隐藏」')
  assert.equal(hiddenRow.byId.get('run').enabled, false, '运行中不可运行')
  assert.equal(hiddenRow.byId.get('restart').enabled, true)
  // 4. 孤儿行:没有配置级项,复制标识只留 runId;运行/重启可点返回配置不存在
  const orphanRow = menuRowOf({ kind: 'orphan', state: 'stopped', anomaly: ANOMALY.NONE })
  assert.equal(orphanRow.byId.get('run').enabled, true)
  assert.equal(orphanRow.byId.get('restart').enabled, false)
  for (const id of ['editConfig', 'duplicate', 'hide', 'manageGroup', 'deleteConfig', 'copyConfigId']) {
    assert.equal(orphanRow.byId.has(id), false, `孤儿行没有 ${id}`)
  }
  assert.equal(orphanRow.byId.get('copyRunId').enabled, true)
  assert.equal(orphanRow.byId.get('clear').enabled, true)
  // 5. 其他工作区的行:运行与重启置灰并写明属于其他工作区;配置级项不在;记录级照常
  const otherRow = menuRowOf({ kind: 'other', state: 'stopped', belongsOther: true, anomaly: ANOMALY.NONE })
  assert.equal(otherRow.byId.get('run').enabled, false, '其他工作区运行置灰')
  assert.equal(otherRow.byId.get('run').title, '该记录属于其他工作区')
  assert.equal(otherRow.byId.get('restart').title, '该记录属于其他工作区')
  for (const id of ['editConfig', 'duplicate', 'hide', 'deleteConfig', 'manageGroup']) {
    assert.equal(otherRow.byId.has(id), false, `其他工作区行没有 ${id}`)
  }
  assert.equal(otherRow.byId.get('clear').enabled, true, '清理记录级操作可用')
  assert.equal(otherRow.byId.get('copyRunId').enabled, true)
  // 6. 临时显示的行:没有任何配置级项,记录级项按状态
  const tempRow = menuRowOf({ kind: 'record', state: 'stopped', temp: true, anomaly: ANOMALY.NONE })
  for (const id of ['editConfig', 'duplicate', 'hide', 'manageGroup', 'deleteConfig']) {
    assert.equal(tempRow.byId.has(id), false, `临时行没有 ${id}`)
  }
  assert.equal(tempRow.byId.get('run').enabled, true, '临时显示的行运行可用')
  assert.equal(tempRow.byId.get('clear').enabled, true)
  assert.equal(tempRow.byId.has('viewLog'), false)
})

test('ACC-WS-93 隐藏不影响运行与重启:隐藏配置记录行上运行/重启按按钮表取值,隐藏不改运行结果', () => {
  const shown = menuRowOf({ kind: 'record', state: 'stopped', hidden: false })
  const hidden = menuRowOf({ kind: 'record', state: 'stopped', hidden: true })
  for (const id of ['run', 'restart', 'stop', 'clear', 'editConfig', 'manageGroup', 'copyRunId']) {
    assert.equal(hidden.byId.get(id)?.enabled, shown.byId.get(id)?.enabled, `隐藏不改变 ${id} 的取值`)
  }
  assert.equal(hidden.byId.get('run').enabled, true, '隐藏配置的已停止记录「运行」照常可点')
  // 隐藏配置无记录的配置行:运行可点,隐藏与运行无关
  const hiddenConfig = menuRowOf({ kind: 'config', state: 'idle', hidden: true })
  assert.equal(hiddenConfig.byId.get('run').enabled, true)
  assert.equal(hiddenConfig.byId.get('restart').enabled, false)
})

// ---------- ACC-WS-94 「配置尚无记录」只看已加载工作区名下的记录 ----------

test('ACC-WS-94 「配置尚无记录」只看已加载工作区名下的记录:其他工作区同名 configId 的记录不算', () => {
  const configs = [config('c1', 1000)]
  // 工作区 A 的 c1 无记录,但工作区 B 有一个同 configId 的记录
  const plan = listPlanOf({
    loaded: { id: 'w-a', path: '/work/a', title: '工作区 A' },
    configs,
    runs: [record('r-b', 'c1', 'running', '/work/b')],
    list: createListState(),
    selected: { workspacePath: '/work/a', runId: null, configId: 'c1' },
  })
  const row = plan.configRows.find((item) => item.config.configId === 'c1')
  assert.equal(row.record, null, '已加载工作区名下 c1 没有记录(其他工作区的同名记录不算)')
  assert.equal(row.visible, true, '配置行可见')
  // 那条记录归入其他工作区分组,不挂到已加载工作区的配置行上
  assert.deepEqual(plan.others.map((group) => group.path), ['/work/b'])
  assert.equal(plan.others[0].records[0].record.runId, 'r-b')
})

test('ACC-WS-94 面板实测:已加载工作区同名 configId 无记录时日志区显示「配置尚无记录」,其他工作区同名记录不改变它', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('r-b', 'c1', 'running', '/work/b')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = rowOf(plugin.document, 'c1')
  assert.ok(row !== null, '配置行出现')
  assert.equal(row.getAttribute('data-run-id'), 'c1', '无记录配置行用 configId 作行标识')
  assert.equal(row.getAttribute('data-state'), 'idle', '行状态是未运行')
  await plugin.click(row)
  assert.match(plugin.document.querySelector('.rd-log-pane')?.textContent ?? '', /配置尚无记录/, '日志区显示「配置尚无记录」')
})

test('ACC-WS-94 面板实测:已加载工作区有记录时行取 runId 与记录状态,不当作无记录', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('r-a', 'c1', 'exited', '/work/a', { cleared: true })] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = rowOf(plugin.document, 'c1')
  assert.ok(row !== null)
  assert.equal(row.getAttribute('data-run-id'), 'r-a', '有记录配置行用 runId 作行标识')
  assert.equal(row.getAttribute('data-state'), 'exited', '行状态来自已加载工作区的记录')
})
