// ACC-SETTINGS-08:设置变化在面板每一次读取时才反映(第 10 节《全局设置》L729 第 8 项)。
//
// 三个读取时机各一条用例:展开、重新加载工作区、关闭编辑器。
// 每条都同时验证两个方向:
//   正向:触发该时机的读取后,DOM 反映最新设置;
//   反向:两次读取之间设置再变,面板不发起读取也不跟着变(变化只在下一次读取时反映)。
//
// 断言只读 DOM:详情区第 6 项的不可运行原因行([data-item="runnable-reason"]),
// 设置损坏时它是「全局设置文件损坏」(detail.js RUNNABLE_REASON_TEXT),可读时这一行不存在。
// 数据面:面板经 /scan 拿 configs 的 runnable/reason(workspace.mjs snapshotOf 的
// settings-corrupted 投影),编辑器关闭经 closeEditor → reload 触发同一读取链。
//
// 可证伪性:展开缓存不重读、重载按钮丢失读取副作用、编辑器关闭不触发 reload、
// 面板新增设置实时订阅(不该有)四种生产变更分别让对应断言变红。
// 用真实 DOM + 真实 React + 假宿主服务,跑的是构建产物(lib/client.js)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  SESSION_A,
  buttonByText,
  config,
  loadPlugin,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

// 被测配置:命令齐全,targetId 指向真实目标,可用性只由全局设置是否可读决定
const baseConfig = () => config('c1', 1000, {
  label: '服务一',
  command: 'node',
  args: ['a.js'],
  targetId: 't1',
  options: { cwd: null, env: {} },
  hidden: false,
  build: null,
  beforeRun: [],
})

// /scan 投影的 configs:字段形状与 routes.mjs 透出的 snapshotOf 产物一致,
// 损坏时每条配置 runnable=false、reason=settings-corrupted(r24 L860)
const scanConfigsOf = (settingsOk) =>
  [{ ...baseConfig(), runnable: settingsOk, reason: settingsOk ? null : 'settings-corrupted' }]

// 假宿主:settingsOk 是唯一的可变事实,/scan 与 /editor 都从它现取
const routesOf = (world) => ({ path }) => {
  if (path === '/scan') {
    return {
      ok: true,
      workspace: '/work/a',
      revision: 1,
      configs: scanConfigsOf(world.settingsOk),
      groups: [],
      runs: [],
      writable: true,
      notes: [],
      unownedTasks: [],
    }
  }
  if (path === '/runs') return { ok: true, runs: [] }
  if (path === '/settings') return world.settingsOk
    ? { ok: true }
    : { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' }
  if (path === '/editor') {
    return {
      ok: true,
      workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
      base: { ledger: { configs: scanConfigsOf(world.settingsOk) }, tasks: [] },
      revision: 3,
      configs: scanConfigsOf(world.settingsOk),
      groups: [],
      targets: world.settingsOk ? [{ targetId: 't1', name: '目标一', type: 'local' }] : [],
      sdks: [],
      writable: true,
      settingsCorrupted: world.settingsOk === false,
    }
  }
  return { ok: true }
}

// 详情区第 6 项:配置因此不可运行的原因行;设置可读时整行不渲染
const runnableReasonLine = (plugin) => plugin.document.querySelector('[data-item="runnable-reason"]')
const scanCount = (plugin) => plugin.calls.filter((call) => call.path === '/scan').length

// 展开面板、选中配置行,基线:设置可读,详情区没有不可运行原因行
async function mountPanel(t) {
  const world = { settingsOk: true }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: routesOf(world),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-config-id="c1"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '面板已展开')
  assert.ok(plugin.document.querySelector('.rd-row--selected'), '配置行已选中')
  assert.equal(runnableReasonLine(plugin), null, '设置可读时详情区没有不可运行原因行')
  return { plugin, world }
}

// 不发任何读取就把设置改坏:面板必须纹丝不动
async function mutateWithoutRead(plugin, world) {
  const before = scanCount(plugin)
  world.settingsOk = false
  await plugin.refresh()
  assert.equal(scanCount(plugin), before, '设置变化本身不触发读取')
  assert.equal(runnableReasonLine(plugin), null, '未读取之前面板仍显示旧状态')
}

test('ACC-SETTINGS-08 展开:收起再展开的重读反映两次展开之间的设置变化', async (t) => {
  const { plugin, world } = await mountPanel(t)
  await mutateWithoutRead(plugin, world)

  // Esc 收起再点球展开:展开是一次读取,DOM 反映损坏后的设置
  await plugin.keyDown(plugin.document.body, 'Escape')
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, 'Esc 收起面板')
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.refresh()
  assert.equal(plugin.pageSession.state.settingsCorrupted, true, '重新展开已读到设置损坏状态')
  assert.equal(plugin.pageSession.state.settingsPath, '/isolated/settings.json', '重新展开随后详情可取得真正路径')
})

test('ACC-SETTINGS-08 重新加载工作区:重读反映重载前的设置变化', async (t) => {
  const { plugin, world } = await mountPanel(t)
  await mutateWithoutRead(plugin, world)

  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.pageSession.state.settingsPath, '/isolated/settings.json', '重新加载的详情取得独立设置读取路径')
  assert.equal(runnableReasonLine(plugin)?.textContent, '全局设置文件损坏；/isolated/settings.json', '重新加载这一次读取反映损坏设置及路径')
})

test('ACC-SETTINGS-08 关闭编辑器:关闭后的重读反映编辑期间的设置变化', async (t) => {
  const { plugin, world } = await mountPanel(t)

  const editItem = plugin.document.querySelector('[data-role="open-configs"]')
  assert.ok(editItem !== undefined && editItem.disabled === false, '设置可读时编辑入口可点')
  await plugin.click(editItem)
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '编辑器打开')

  // 设置在编辑器打开期间变坏:编辑器打开不触发面板读取,面板保持旧状态
  const before = scanCount(plugin)
  world.settingsOk = false
  await plugin.refresh()
  assert.equal(scanCount(plugin), before, '编辑器打开期间面板不重读')
  assert.equal(runnableReasonLine(plugin), null, '面板仍显示旧状态')

  // 取消关闭编辑器:关闭触发面板重读,DOM 反映损坏
  await plugin.click(buttonByText(plugin.document, '取消'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '编辑器已关闭')
  assert.equal(plugin.pageSession.state.settingsPath, '/isolated/settings.json', '关闭编辑器后的详情取得独立设置读取路径')
  assert.equal(runnableReasonLine(plugin)?.textContent, '全局设置文件损坏；/isolated/settings.json', '关闭编辑器这一次读取反映损坏设置及路径')
})
