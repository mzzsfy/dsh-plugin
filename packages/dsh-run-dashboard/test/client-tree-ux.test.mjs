// 列表树键鼠操作、焦点与菜单交互的挂载用例(需求第 6 节 L397-L430、第 9 节标准交互)。
//   菜单分隔线:按操作组分段,同组相邻项之间不画线(L397 表外规则:菜单项顺序与分组按 IDEA)
//   菜单点击:真实浏览器点击先派发 mousedown,菜单不得因菜单内的按下提前关闭
//   菜单 Esc:Esc 作用于最上层,菜单开着时先关菜单且不收面板(L14)
//   确认框焦点:默认动作必须是安全的那个,Enter 不直接触发破坏性动作
//   行键盘激活:tabIndex 已在行上,Enter/Space 触发选中(第 9 节 VS Code/IDEA 通行做法)
// 组件级用例直接挂 src/client-list/view.js 的纯视图(真实 React + jsdom),不经过构建产物。
// 纯层用例直接 import menu.js 源码,分隔线判据在测试里独立书写,不与实现同源。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { rowMenuOf } from '../src/client-list/menu.js'
import { ANOMALY } from '../src/client-list/visibility.js'
import { createListView } from '../src/client-list/view.js'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

// ---------- 纯层:菜单分隔线 ----------
//
// 分隔线判据(Given 一份菜单项,When 扫描相邻两项,Then 相邻项 group 不同处恰有一条分隔):
// 测试自带这份判据,不用实现里的计算,防止两边同源永远通过。

const LIFECYCLE_IDS = ['clear', 'abandon', 'retryCleanup']

const separatorsBy = (items) =>
  items.map((item, index) => index > 0 && items[index - 1].group !== item.group)

// 组内相邻处永不画线、每段交界恰一条:菜单分组行为的不变量(特征锁定,Menu 渲染重写时防回归)
const assertGroupedInvariants = (items) => {
  const marks = separatorsBy(items)
  for (let index = 1; index < items.length; index += 1) {
    const boundary = marks[index]
    if (items[index].group === items[index - 1].group) {
      assert.equal(boundary, false, `${items[index - 1].id} 与 ${items[index].id} 同组,之间不该有分隔线`)
    } else {
      assert.equal(boundary, true, `${items[index - 1].group} → ${items[index].group} 交界处缺分隔线`)
    }
  }
  return marks.filter(Boolean).length
}

test('rowMenuOf_记录行菜单_运行与配置按用途分组且菜单组连续', () => {
  // Given:已加载工作区的一条 running 记录行
  const items = rowMenuOf({ kind: 'record', state: 'running', anomaly: ANOMALY.NONE })
  const groups = [...new Set(items.map((item) => item.group))]
  assert.deepEqual(groups, ['run', 'config', 'ids'])
  assertGroupedInvariants(items)
})

test('rowMenuOf_配置行菜单_未运行时无查看日志且配置级连续', () => {
  // Given:没有记录的配置行(在某个分组里)
  const items = rowMenuOf({ kind: 'config', state: 'idle', inGroup: true, anomaly: ANOMALY.NONE })
  const groups = [...new Set(items.map((item) => item.group))]
  assert.deepEqual(groups, ['run', 'config', 'ids'], '没有记录时不出现日志组')
  assertGroupedInvariants(items)
})

test('rowMenuOf_孤儿行菜单_只有运行与标识组', () => {
  // Given:配置已删的孤儿行,记录处于已确认终态
  const items = rowMenuOf({ kind: 'orphan', state: 'exited', anomaly: ANOMALY.NONE })
  const groups = [...new Set(items.map((item) => item.group))]
  assert.deepEqual(groups, ['run', 'ids'], '孤儿行没有配置级组')
  assertGroupedInvariants(items)
})

test('rowMenuOf_临时行菜单_没有任何配置级项且组间交界各一条分隔线', () => {
  // Given:选中带出的临时显示行,记录已落终态(特征锁定:配置级项在临时行上不出现)
  const items = rowMenuOf({ kind: 'record', state: 'exited', temp: true, anomaly: ANOMALY.NONE })
  assert.equal(items.some((item) => item.group === 'config'), false, '配置级项一个都不出现')
  const lifecycle = items.filter((item) => LIFECYCLE_IDS.includes(item.id)).map((item) => item.id)
  assert.ok(lifecycle.length > 0, '记录级生命周期项仍在')
  assertGroupedInvariants(items)
})

test('rowMenuOf_菜单不再展示无关状态的生命周期项', () => {
  const stopped = rowMenuOf({ kind: 'record', state: 'stopped', anomaly: ANOMALY.NONE }).map(item => item.id)
  assert.ok(stopped.includes('clear'))
  assert.equal(stopped.includes('abandon'), false)
  assert.equal(stopped.includes('retryCleanup'), false)
  const live = rowMenuOf({ kind: 'record', state: 'stop-unconfirmed-live', anomaly: ANOMALY.NONE }).map(item => item.id)
  assert.ok(live.includes('abandon'))
  assert.equal(live.includes('clear'), false)
  const cleanup = rowMenuOf({ kind: 'record', state: 'stop-unconfirmed-cleanup', anomaly: ANOMALY.NONE }).map(item => item.id)
  assert.ok(cleanup.includes('retryCleanup'))
  assert.equal(cleanup.includes('abandon'), false)
})

// ---------- 组件层:真实 React + jsdom ----------

const menuItem = (id, { enabled = true, group = 'record', text = id } = {}) =>
  ({ id, text, enabled, title: enabled === true ? null : '置灰原因', level: 'record', confirm: null, group })

test.afterEach(async () => {
  // 每个用例拆掉自己的 DOM 与全局,防止下一个用例踩在旧窗口上
  if (typeof globalThis.__treeUxCleanup === 'function') {
    await globalThis.__treeUxCleanup()
    delete globalThis.__treeUxCleanup
  }
})

// 挂一个会随 menu/prompt 属性重渲的宿主:测试用 root.render 换 props,组件保持同一实例
async function mountView(node, propsOf) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const ReactDOM = loadReactDom()
  const refresh = () => settleOnce(React, 6)
  const { Menu, Row, Confirm } = createListView({ React })
  const root = ReactDOM.createRoot(dom.document.body)
  function MenuHost(props) {
    const [open, setOpen] = React.useState(true)
    return open ? React.createElement(Menu, { ...props, onClose: () => { props.onClose(); setOpen(false) } }) : null
  }
  const render = async (props) => {
    await React.act(async () => {
      root.render(node === 'menu' ? React.createElement(MenuHost, props) : node === 'row' ? React.createElement(Row, props) : React.createElement(Confirm, props))
    })
    await refresh()
  }
  await render(propsOf())
  globalThis.__treeUxCleanup = async () => {
    await React.act(async () => {
      root.unmount()
      await settleOnce(React, 4)
    })
    dom.restore()
    disableAct()
  }
  return { dom, React, refresh, render, props: propsOf(), h: React.createElement, window: dom.window, document: dom.document }
}

const keyDownOn = (window, node, key, bubbles = true) =>
  node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles, cancelable: true }))
const mouseDownOn = (window, node) =>
  node.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))

test('Menu_真实浏览器按下序列_菜单内的mousedown不提前关闭且click触发对应项', async () => {
  // Given:菜单开着,两项可用
  const picked = []
  let closeCount = 0
  const view = await mountView('menu', () => ({
    menu: { x: 10, y: 10, target: null, items: [menuItem('stop'), menuItem('copyRunId', { group: 'ids' })] },
    onPick: (item) => picked.push(item.id),
    onClose: () => { closeCount += 1 },
  }))
  const item = view.document.querySelector('[data-menu-item="stop"]')
  assert.ok(item !== null, '菜单已挂')
  // When:真实浏览器的点击序列先派发 mousedown
  mouseDownOn(view.window, item)
  await view.refresh()
  // Then:菜单内的按下不算「点击别处」,菜单保持打开
  assert.equal(view.document.querySelector('[data-menu-item="stop"]') !== null, true, '菜单内的 mousedown 不得关闭菜单')
  assert.equal(closeCount, 0, 'onClose 不因菜单内按下被调用')
  // When:紧随的 click
  item.click()
  await view.refresh()
  // Then:对应项被触发
  assert.deepEqual(picked, ['stop'], '点击菜单项触发 onPick')
})

test('Menu_靠近视口底部时进入较短的分组菜单不跳位，返回恢复触发项焦点', async () => {
  const view = await mountView('menu', () => ({
    menu: { x: 50, y: 590, target: { inGroup: null }, groups: [{ name: '开发' }], items: [menuItem('manageGroup')] },
    onPick: () => assert.fail('切换菜单不应写入分组'), onClose: () => assert.fail('不应关掉主菜单'),
  }))
  const root = view.document.querySelector('[data-role="row-menu"]')
  Object.defineProperty(view.window, 'innerWidth', { value: 320, configurable: true })
  Object.defineProperty(view.window, 'innerHeight', { value: 626, configurable: true })
  Object.defineProperty(root, 'offsetHeight', { get: () => root.querySelector('[data-menu-item="back"]') ? 140 : 373 })
  view.window.dispatchEvent(new view.window.Event('resize'))
  assert.equal(root.style.top, '249px')
  await view.React.act(async () => root.querySelector('[data-menu-item="manageGroup"]').click())
  assert.equal(root.style.top, '249px')
  await view.React.act(async () => root.querySelector('[data-menu-item="back"]').click())
  assert.equal(root.style.top, '249px')
  assert.equal(view.document.activeElement.dataset.menuItem, 'manageGroup')
})

test('Menu_桌面移到分组在旁边打开，靠边翻转，Esc 只收子菜单，缩窄后回宽恢复旁列', async () => {
  const picked = []
  const view = await mountView('menu', () => ({
    menu: { x: 500, y: 70, target: { inGroup: '开发' }, groups: [{ name: '开发' }, { name: '测试' }], items: [menuItem('manageGroup')] },
    onPick: item => picked.push(item), onClose: () => assert.fail('子菜单内操作不关闭父层'),
  }))
  const { document: doc, window: win } = view
  const parent = () => doc.querySelector('[data-role="row-menu"]')
  const trigger = parent().querySelector('[data-menu-item="manageGroup"]')
  Object.defineProperty(win, 'innerWidth', { value: 720, configurable: true })
  parent().getBoundingClientRect = () => ({ left: 500, right: 696, width: 196, top: 70 })
  trigger.getBoundingClientRect = () => ({ top: 220, bottom: 248 })
  await view.React.act(async () => trigger.click())
  const sub = doc.querySelector('[data-role="group-menu"]')
  assert.ok(sub, '有空间时不替换主菜单')
  assert.equal(trigger.isConnected, true)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(sub.dataset.side, 'left')
  assert.equal(doc.querySelector('[data-role="row-menu"] [data-menu-item="manageGroup"]').dataset.groupSide, 'left')
  assert.equal(sub.querySelector('[aria-checked="true"]').disabled, true)
  assert.equal(sub.querySelector('[data-menu-item="back"]'), null)
  assert.equal(doc.activeElement.textContent, '测试')
  await view.React.act(async () => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  assert.equal(doc.querySelector('[data-role="group-menu"]'), null)
  assert.equal(doc.activeElement, trigger)
  assert.deepEqual(picked, [])
  parent().getBoundingClientRect = () => ({ left: 20, right: 216, width: 196, top: 70 })
  await view.React.act(async () => trigger.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true })))
  const right = () => doc.querySelector('[data-role="group-menu"]')
  assert.equal(right().dataset.side, 'right')
  const resize = async width => {
    Object.defineProperty(win, 'innerWidth', { value: width, configurable: true })
    await view.React.act(async () => {
      win.dispatchEvent(new win.Event('resize'))
    })
    await view.refresh()
  }
  await resize(320)
  assert.ok(doc.querySelector('[data-role="row-menu"]'))
  assert.ok(doc.querySelector('[data-role="row-menu"] [data-menu-item="back"]'))
  await resize(720)
  const restored = right()
  assert.equal(restored?.dataset.side, 'right', '视口恢复后重新并列')
  const positionRight = () => doc.querySelector('[data-role="row-menu"]').getBoundingClientRect = () => ({ left: 20, right: 216, width: 196, top: 70 })
  positionRight()
  await resize(720)
  const test = doc.querySelector('[data-role="group-menu"] [aria-checked="false"]')
  mouseDownOn(win, test)
  await view.React.act(async () => test.click())
  assert.deepEqual(picked.map(p => [p.id, p.name]), [['moveToGroup', '测试']])
})

test('Menu_打开即聚焦首个可用项_首项置灰时落在首个可用项上', async () => {
  // Given:首项置灰的菜单
  const view = await mountView('menu', () => ({
    menu: { x: 10, y: 10, target: null, items: [menuItem('clear', { enabled: false }), menuItem('stop'), menuItem('copyRunId', { group: 'ids' })] },
    onPick: () => {},
    onClose: () => {},
  }))
  // Then:焦点在第一个可用项上
  const active = view.document.activeElement
  assert.equal(active?.getAttribute?.('data-menu-item'), 'stop', '焦点落在首个可用项')
  // Then:焦点只会落在可用项上,置灰项不可聚焦
  const disabled = view.document.querySelector('[data-menu-item="clear"]')
  assert.equal(disabled.disabled, true, '置灰项保持 disabled')
})

test('Menu_方向键与Home_End在可用项间移动_Enter触发焦点项', async () => {
  // Given:中间夹着置灰项的菜单,焦点已落在首个可用项
  const picked = []
  const view = await mountView('menu', () => ({
    menu: { x: 10, y: 10, target: null, items: [menuItem('stop'), menuItem('abandon', { enabled: false }), menuItem('retryCleanup', { enabled: false }), menuItem('copyRunId', { group: 'ids' })] },
    onPick: (item) => picked.push(item.id),
    onClose: () => {},
  }))
  assert.equal(view.document.activeElement?.getAttribute?.('data-menu-item'), 'stop', '初始焦点在首个可用项')
  const root = view.document.querySelector('[data-role="row-menu"]')
  // When:ArrowDown 两次(跨过两个置灰项)
  keyDownOn(view.window, view.document.activeElement, 'ArrowDown')
  await view.refresh()
  // Then:焦点落在下一个可用项
  assert.equal(view.document.activeElement?.getAttribute?.('data-menu-item'), 'copyRunId', '方向键跳过置灰项')
  // When:Home 回到第一个可用项
  keyDownOn(view.window, view.document.activeElement, 'Home')
  await view.refresh()
  assert.equal(view.document.activeElement?.getAttribute?.('data-menu-item'), 'stop', 'Home 到首个可用项')
  // When:End 到最后一个可用项,再按 Enter
  keyDownOn(view.window, view.document.activeElement, 'End')
  await view.refresh()
  assert.equal(view.document.activeElement?.getAttribute?.('data-menu-item'), 'copyRunId', 'End 到最后一个可用项')
  keyDownOn(view.window, view.document.activeElement, 'Enter')
  await view.refresh()
  // Then:Enter 触发的是焦点那一项
  assert.deepEqual(picked, ['copyRunId'], 'Enter 触发焦点项')
  assert.equal(root !== null, true, '整个过程菜单保持打开')
})

test('Menu_按Escape_菜单自己关闭且事件被标记已处理', async () => {
  // Given:菜单开着,焦点在菜单项上
  let closeCount = 0
  const view = await mountView('menu', () => ({
    menu: { x: 10, y: 10, target: null, items: [menuItem('stop')] },
    onPick: () => {},
    onClose: () => { closeCount += 1 },
  }))
  assert.ok(view.document.querySelector('[data-role="row-menu"]') !== null, '菜单已挂')
  // When:在焦点项上按 Esc(冒泡,模拟面板层级链里的事件)
  const event = new view.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  view.document.activeElement.dispatchEvent(event)
  await view.refresh()
  // Then:菜单自己关闭,且事件被 preventDefault(面板的收起分支靠它跳过)
  assert.equal(closeCount, 1, 'Esc 关闭菜单')
  assert.equal(event.defaultPrevented, true, 'Esc 被标记已处理,面板不得再收起')
  assert.equal(view.document.querySelector('[data-role="row-menu"]'), null, '菜单已从 DOM 移除')
})

test('Menu_关闭后_文档级按下监听不残留', async () => {
  // Given:菜单开着然后被关掉
  let closeCount = 0
  const view = await mountView('menu', () => ({
    menu: { x: 10, y: 10, target: null, items: [menuItem('stop')] },
    onPick: () => {},
    onClose: () => { closeCount += 1 },
  }))
  await view.render({ menu: null, onPick: () => {}, onClose: () => { closeCount += 1 } })
  // When:对文档派发菜单外的 mousedown
  mouseDownOn(view.window, view.document.body)
  await view.refresh()
  // Then:清理函数已把监听摘掉,onClose 不再被调用
  assert.equal(closeCount, 0, '关闭后的 mousedown 不触发 onClose')
})

test('行操作：悬停未选行即可操作，移出隐藏，选中行常驻', async () => {
  const actions = []
  const view = await mountView('row', () => ({
    row: {
      label: '服务二', selected: false, record: { runId: 'r2', state: 'running' },
      buttons: [{ id: 'run', enabled: false }, { id: 'stop', enabled: true }, { id: 'restart', enabled: true }],
    },
    onAction: (row, button) => actions.push([row.record.runId, button.id]),
    onSelect: () => actions.push('选中'),
  }))
  const row = view.document.querySelector('.rd-row')
  const buttons = () => [...row.querySelectorAll('[data-action]')].map(node => node.dataset.action).sort()
  const move = type => view.React.act(async () => row.dispatchEvent(new view.window.MouseEvent(type, { bubbles: true })))
  assert.deepEqual(buttons(), [])
  await move('mouseover')
  assert.deepEqual(buttons(), ['restart', 'stop'])
  assert.equal(row.getAttribute('aria-selected'), 'false')
  await view.React.act(async () => row.querySelector('[data-action="stop"]').click())
  assert.deepEqual(actions, [['r2', 'stop']])
  await move('mouseout')
  assert.deepEqual(buttons(), [])
  await view.render({ ...view.props, row: { ...view.props.row, selected: true } })
  await move('mouseover')
  await move('mouseout')
  assert.deepEqual(buttons(), ['restart', 'stop'])
})

test('Row_按Enter或Space_触发选中', async () => {
  // Given:一行挂在文档里
  const selected = []
  const row = {
    kind: 'record',
    label: '服务一',
    record: { runId: 'run-1', configId: 'c1', state: 'running', runSeq: 1 },
    badgeText: '运行中',
    badgeClass: 'rd-badge--running',
    hasRecord: true,
  }
  const view = await mountView('row', () => ({
    row: { ...row, selected: false },
    onSelect: () => selected.push('run-1'),
    onAction: () => {},
    onMenu: () => {},
    onLogFile: () => {},
    onLogCopy: () => {},
    onRowPointerDown: null,
    suppressClick: () => false,
  }))
  const node = view.document.querySelector('.rd-row')
  assert.ok(node !== null, '行已挂')
  // When:行获得焦点后按 Enter,再按 Space
  keyDownOn(view.window, node, 'Enter')
  await view.refresh()
  keyDownOn(view.window, node, ' ')
  await view.refresh()
  // Then:两次都触发选中
  assert.deepEqual(selected, ['run-1', 'run-1'], 'Enter 与 Space 都触发选中')
})

test('Row_其他按键_不触发选中', async () => {
  // Given:同一行
  const selected = []
  const row = {
    kind: 'record',
    label: '服务一',
    record: { runId: 'run-1', configId: 'c1', state: 'running', runSeq: 1 },
    badgeText: '运行中',
    badgeClass: 'rd-badge--running',
    hasRecord: true,
  }
  const view = await mountView('row', () => ({
    row: { ...row, selected: false },
    onSelect: () => selected.push('run-1'),
    onAction: () => {},
    onMenu: () => {},
    onLogFile: () => {},
    onLogCopy: () => {},
    onRowPointerDown: null,
    suppressClick: () => false,
  }))
  const node = view.document.querySelector('.rd-row')
  // When:按方向键与字母键
  keyDownOn(view.window, node, 'ArrowDown')
  keyDownOn(view.window, node, 'a')
  await view.refresh()
  // Then:不触发选中
  assert.deepEqual(selected, [], '其他键不触发选中')
})

test('Confirm_纯文本确认_确认与取消各自回调', async () => {
  // Given:删除配置的二次确认
  const calls = []
  const view = await mountView('confirm', () => ({
    prompt: { text: '删除配置「服务一」？', notes: [], okText: '删除配置' },
    onCancel: () => calls.push('cancel'),
    onConfirm: () => calls.push('confirm'),
  }))
  assert.ok(view.document.querySelector('[data-role="confirm"]') !== null, '确认框已挂')
  // When:点确认
  view.document.querySelector('[data-role="confirm-ok"]').click()
  await view.refresh()
  // Then:确认回调触发
  assert.deepEqual(calls, ['confirm'])
})

test('Confirm_默认焦点落在取消上_Enter不直接触发破坏性动作', async () => {
  // Given:无输入框的二次确认
  const view = await mountView('confirm', () => ({
    prompt: { text: '彻底清空「服务一」的日志？', notes: ['将删除这条运行记录和原始日志文件，不可恢复。'], okText: '彻底清空日志' },
    onCancel: () => {},
    onConfirm: () => {},
  }))
  // Then:打开即焦点在「取消」上——回车是最容易误触的路径,默认动作必须是安全的那个
  const active = view.document.activeElement
  assert.equal(active?.getAttribute?.('data-role'), 'confirm-cancel', '默认焦点在取消按钮')
})

test('Confirm_带输入框_初始焦点在输入框且输入框内Enter触发确认', async () => {
  // Given:移到分组的取名字对话框
  let confirmed = 0
  const view = await mountView('confirm', () => ({
    prompt: { text: '把配置「服务一」移到哪个分组？', notes: [], input: { placeholder: '分组名', value: '' }, okText: '移到分组' },
    onInput: () => {},
    onCancel: () => {},
    onConfirm: () => { confirmed += 1 },
  }))
  // Then:焦点在输入框上
  const input = view.document.querySelector('[data-role="confirm-input"]')
  assert.ok(input !== null, '输入框已挂')
  assert.equal(view.document.activeElement === input, true, '初始焦点在输入框')
  // When:输入框内按 Enter
  keyDownOn(view.window, input, 'Enter')
  await view.refresh()
  // Then:确认被触发
  assert.equal(confirmed, 1, '输入框内 Enter 触发确认')
})

test('Confirm_打开期间对文档派发Escape_不触发onCancel', async () => {
  // Given:确认框开着(它不挂文档级 Esc:Esc 的归属由面板层级链决定)
  let cancelled = 0
  const view = await mountView('confirm', () => ({
    prompt: { text: '删除配置「服务一」？', notes: [], okText: '删除配置' },
    onCancel: () => { cancelled += 1 },
    onConfirm: () => {},
  }))
  // When:对文档派发 Escape
  mouseEscape(view)
  await view.refresh()
  // Then:onCancel 不被调用(Confirm 没有文档级 Esc 监听)
  assert.equal(cancelled, 0, '文档级 Esc 不触发取消')
})

const mouseEscape = (view) => {
  const event = new view.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  view.document.dispatchEvent(event)
  return event
}
