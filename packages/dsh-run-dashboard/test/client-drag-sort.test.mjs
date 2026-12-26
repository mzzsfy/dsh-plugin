// 列表行拖动排序的手势测试:阈值、可拖行封闭清单、组内/组间/序列落点、禁止落点与整组拖动。
// 纯函数层在 drop-pure.test.mjs;这里用真实 DOM 驱动 pointerdown/move/up,断言请求与指示 DOM。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { buildUnits, unitsAreSpaced } from '../src/lib/order.mjs'
import { loadReact } from './helpers/real-dom.mjs'
import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({
  runId,
  configId,
  workspace,
  state,
  runSeq: 1,
  ...patch,
})

// 一份可变的工作区账本:scan 与 /runs 每次都读它,两次拖动之间的重载能看到上一次的结果
const makeDragRoutes = ({ configs = [], groups = [], runs = [], revision = 7 } = {}) => {
  const db = { configs, groups, runs, revision }
  const routes = ({ path, method, body }) => {
    if (path === '/scan') {
      return { ok: true, workspace: '/work/a', revision: db.revision, configs: db.configs, groups: db.groups, runs: db.runs }
    }
    if (path === '/runs') return { ok: true, runs: db.runs }
    if (path === '/configs/group' && method === 'PATCH') {
      const payload = JSON.parse(String(body))
      db.configs = db.configs.map((item) => (item.configId === payload.configId ? { ...item, group: payload.group ?? null } : item))
      db.revision += 1
      return { ok: true, revision: db.revision }
    }
    if (path === '/configs/order' && method === 'POST') {
      const payload = JSON.parse(String(body))
      if (payload.expectedRevision !== undefined && payload.expectedRevision !== null && payload.expectedRevision !== db.revision) {
        return { ok: false, code: 'config/conflict', revision: db.revision }
      }
      const wanted = new Map(payload.orders.map((item) => [item.configId, item]))
      db.configs = db.configs.map((item) => ({ ...item, ...wanted.get(item.configId) }))
      const positions = new Map((payload.groupOrders ?? []).map(item => [item.name, item.lastOrder]))
      db.groups = db.groups.map(item => positions.has(item.name) ? { ...item, lastOrder: positions.get(item.name) } : item)
      db.revision += 1
      return { ok: true, revision: db.revision }
    }
    return { ok: true }
  }
  return { db, routes }
}

// 行的几何:按 data-config-id / data-group-name / rd-list 给矩形,其余元素用 jsdom 原值
const withRects = (plugin, rects, t) => {
  const proto = plugin.dom.window.HTMLElement.prototype
  const original = proto.getBoundingClientRect
  proto.getBoundingClientRect = function () {
    const id = this.getAttribute?.('data-config-id')
    const name = this.getAttribute?.('data-group-name')
    const key = id !== null && id !== undefined && id !== ''
      ? id
      : (name !== null && name !== undefined && name !== '' ? `group:${name}` : (this.classList?.contains('rd-list') === true ? 'rd-list' : null))
    const rect = key !== null ? rects.get(key) : undefined
    if (rect !== undefined) {
      return { top: rect.top, bottom: rect.bottom, left: 0, right: 200, width: 200, height: rect.bottom - rect.top }
    }
    return original.call(this)
  }
  t.after(() => { proto.getBoundingClientRect = original })
}

// 与真实指针事件一致，浏览器补发的 click 由各场景单独验证。
const dragRow = async (plugin, node, { from, moves = [], to, target = null }) => {
  const React = loadReact()
  const view = plugin.dom.window
  const send = (element, type, clientY) => {
    const event = new view.MouseEvent(type, { bubbles: true, clientX: 100, clientY, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    element.dispatchEvent(event)
  }
  await React.act(async () => {
    send(node, 'pointerdown', from)
    for (const y of moves) send(target ?? view, 'pointermove', y)
    send(target ?? view, 'pointerup', to)
  })
}

const rowOf = (plugin, configId) =>
  [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-config-id') === configId)
const writes = (plugin) => plugin.calls.filter((call) => call.path === '/configs/order' || call.path === '/configs/group')
const bodiesOf = (plugin, path, method) =>
  plugin.calls.filter((call) => call.path === path && call.method === method).map((call) => JSON.parse(String(call.body)))

test('组内拖动:c2 拖到 c1 之前,只发一次批量改序且键满足间隔不变量', async (t) => {
  const { db, routes } = makeDragRoutes({
    configs: [config('c1', 1000, { group: 'G' }), config('c2', 2000, { group: 'G' })],
    groups: [{ name: 'G', collapsed: false, lastOrder: null, createdSeq: 1 }],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  withRects(plugin, new Map([
    ['group:G', { top: 0, bottom: 20 }],
    ['c1', { top: 20, bottom: 40 }],
    ['c2', { top: 40, bottom: 60 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  const c2 = rowOf(plugin, 'c2')
  assert.ok(c2 !== null, '组内成员行在')
  await dragRow(plugin, c2, { from: 50, moves: [56, 25], to: 25 })
  const orders = bodiesOf(plugin, '/configs/order', 'POST')
  assert.equal(orders.length, 1, '恰好一次批量改序')
  assert.equal(bodiesOf(plugin, '/configs/group', 'PATCH').length, 0, '组内拖动不发分组变更')
  const entries = orders[0].orders
  assert.deepEqual(entries.map((item) => item.configId).sort(), ['c1', 'c2'], '只写组内两个成员')
  const keys = entries.map((item) => item.order).sort((a, b) => a - b)
  const byId = Object.fromEntries(entries.map((item) => [item.configId, item.order]))
  assert.ok(byId.c2 < byId.c1, `c2 的键小于 c1 的键才算排到前面:实际 ${JSON.stringify(byId)}`)
  assert.ok(keys[1] - keys[0] > 1, '相邻键之间留空档')
  const units = buildUnits({ configs: db.configs, groups: db.groups })
  assert.equal(unitsAreSpaced(units), true, '落盘后的序列满足间隔不变量')
  assert.deepEqual(units.map((unit) => (unit.kind === 'config' ? unit.config.configId : `group:${unit.name}`)), ['group:G'], '分组仍是一个单元')
  assert.deepEqual([...units[0].members].sort((a, b) => a.order - b.order).map((item) => item.configId), ['c2', 'c1'], 'c2 排到 c1 之前')
  // 跨过阈值的拖动手势消费掉紧随的 click:不选中
  await plugin.click(rowOf(plugin, 'c2'))
  assert.equal(rowOf(plugin, 'c2').getAttribute('aria-selected'), 'false', '拖动后的补发 click 不选中')
})

test('ACC-LIST-03 跨组拖动:一次写入被拖配置的分组与排序，不改其余成员', async (t) => {
  const { db, routes } = makeDragRoutes({
    configs: [
      config('a', 0),
      config('x', 1000, { group: 'G' }),
      config('b', 1500, { group: 'G' }),
      config('y', 10000),
    ],
    groups: [{ name: 'G', collapsed: false, lastOrder: null, createdSeq: 1 }],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  withRects(plugin, new Map([
    ['a', { top: 0, bottom: 20 }],
    ['group:G', { top: 20, bottom: 40 }],
    ['x', { top: 40, bottom: 60 }],
    ['b', { top: 60, bottom: 80 }],
    ['y', { top: 80, bottom: 100 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  await dragRow(plugin, rowOf(plugin, 'y'), { from: 90, moves: [96, 55], to: 55 })
  assert.equal(writes(plugin).length, 1, '不允许先落分组再写排序')
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[0].orders, [{ configId: 'y', group: 'G', order: 1250 }])
  assert.deepEqual(db.configs.map(item => item.order), [0, 1000, 1500, 1250])
  assert.deepEqual([...plugin.document.querySelectorAll('.rd-list .rd-row')].map(node => node.dataset.configId), ['a', 'x', 'y', 'b'])
  assert.equal(db.configs.find((item) => item.configId === 'y').group, 'G', '落盘后 y 的分组')
  const units = buildUnits({ configs: db.configs, groups: db.groups })
  assert.equal(unitsAreSpaced(units), true, '落盘后的序列满足间隔不变量')
})

test('序列落点:按每次提交后的真实行序和修订连续拖到中间、最前、最后', async (t) => {
  const { db, routes } = makeDragRoutes({
    configs: [config('c1', 0), config('c2', 2000), config('c3', 4000)],
    groups: [],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rects = new Map([['rd-list', { top: 0, bottom: 1000 }]])
  withRects(plugin, rects, t)
  const layout = () => [...plugin.document.querySelectorAll('.rd-list .rd-row')].map((node, i) => {
    rects.set(node.dataset.configId, { top: i * 20, bottom: (i + 1) * 20 })
    return node.dataset.configId
  })
  assert.deepEqual(layout(), ['c1', 'c2', 'c3'])
  // c1 拖到 c3 上半区:锚在 c3 之前;去掉 c1 自身后的序列是 [c2(2000), c3(4000)],位置 1 = c2 之后
  // → newKey = floor((2000+4000)/2) = 3000
  await dragRow(plugin, rowOf(plugin, 'c1'), { from: 10, moves: [16, 45], to: 45 })
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[0].orders, [{ configId: 'c1', order: 3000 }])
  assert.equal(bodiesOf(plugin, '/configs/group', 'PATCH').length, 0, '本来没有分组,不发 group 请求')
  assert.deepEqual(layout(), ['c2', 'c1', 'c3'])
  await dragRow(plugin, rowOf(plugin, 'c3'), { from: 50, moves: [44, 5], to: 5 })
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[1].orders, [{ configId: 'c3', order: 1000 }])
  assert.deepEqual(layout(), ['c3', 'c2', 'c1'])
  await dragRow(plugin, rowOf(plugin, 'c3'), { from: 10, moves: [16, 55], to: 55 })
  const requests = bodiesOf(plugin, '/configs/order', 'POST')
  assert.deepEqual(requests[2].orders, [{ configId: 'c3', order: 4000 }])
  assert.deepEqual(requests.map(body => body.expectedRevision), [7, 8, 9])
  assert.deepEqual(layout(), ['c2', 'c1', 'c3'])
  const units = buildUnits({ configs: db.configs, groups: db.groups })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(units.map((unit) => unit.config.configId), ['c2', 'c1', 'c3'], '三次落盘后的次序:c2 最前,c1 中间,c3 最后')
})

test('组内插入:有记录的运行中配置行可拖,插到两行之间只写它自己的 order', async (t) => {
  const { routes } = makeDragRoutes({
    configs: [config('c1', 1000), config('c2', 2000), config('c-r', 5000)],
    groups: [],
    runs: [record('r-c-r', 'c-r', 'running', '/work/a', { logPath: '/tmp/r.log' })],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  withRects(plugin, new Map([
    ['c1', { top: 0, bottom: 20 }],
    ['c2', { top: 20, bottom: 40 }],
    ['c-r', { top: 40, bottom: 60 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  await dragRow(plugin, rowOf(plugin, 'c-r'), { from: 50, moves: [56, 25], to: 25 })
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[0].orders, [{ configId: 'c-r', order: 1500 }], '插到 c1 与 c2 之间只写被拖配置')
  assert.equal(plugin.pageSession.selectedRunId, null, '拖动不改选择')
})

test('隐藏配置行:开关打开后可拖到序列最后', async (t) => {
  const { routes } = makeDragRoutes({
    configs: [config('c1', 0), config('c-h', -1000, { hidden: true })],
    groups: [],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  withRects(plugin, new Map([
    ['c-h', { top: 0, bottom: 20 }],
    ['c1', { top: 20, bottom: 40 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  await dragRow(plugin, rowOf(plugin, 'c-h'), { from: 10, moves: [16, 35], to: 35 })
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[0].orders, [{ configId: 'c-h', order: 1000 }], '去掉自己后末键 0(c1),最后 = 0 + 大步长(1000)')
})

test('不可拖的行:孤儿行、其他工作区的行、临时显示的行按下不进入拖动,点击仍选中', async (t) => {
  const { db, routes } = makeDragRoutes({
    configs: [config('c1', 0), config('c-h', 1000)],
    groups: [],
    runs: [
      record('r-gone', 'c-gone', 'exited', '/work/a'),
      record('r-h', 'c-h', 'exited', '/work/a'),
      record('r-b', 'cb', 'running', '/work/b'),
    ],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const otherHead = plugin.document.querySelector('[data-role="other-header"]')
  assert.ok(otherHead !== null, '其他工作区分组头在')
  await plugin.click(otherHead)
  withRects(plugin, new Map([
    ['c1', { top: 0, bottom: 20 }],
    ['rd-list', { top: 0, bottom: 1000 }],
    ['other-header', { top: 40, bottom: 60 }],
  ]), t)
  // 孤儿行:手势无指示、无写盘,随后的 click 照常选中
  const orphan = [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'r-gone')
  assert.ok(orphan !== null, '孤儿行在')
  await dragRow(plugin, orphan, { from: 30, moves: [36, 30], to: 30 })
  assert.equal(writes(plugin).length, 0, '孤儿行不写盘')
  assert.equal(plugin.document.querySelector('.rd-row--drop-before'), null)
  assert.equal(plugin.document.querySelector('.rd-row--drop-after'), null)
  assert.equal(plugin.document.querySelector('.rd-row--dragging'), null)
  await plugin.click(orphan)
  assert.equal(orphan.getAttribute('aria-selected'), 'true', '孤儿行点击仍选中')
  // 其他工作区的行:以分组头为落点目标同样零写盘
  const other = [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'r-b')
  assert.ok(other, '其他工作区的行在')
  await dragRow(plugin, other, { from: 70, moves: [76, 70], to: 70, target: otherHead })
  assert.equal(writes(plugin).length, 0, '其他工作区的行不写盘')
  // 临时显示的行:先选中记录行,再把它的配置改成隐藏 → 行按 temp 留在屏上,按下不拖、不写盘
  await plugin.click([...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'r-h'))
  assert.equal(plugin.pageSession.selectedRunId, 'r-h', '选中了 r-h')
  db.configs = db.configs.map((item) => (item.configId === 'c-h' ? { ...item, hidden: true } : item))
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  const temp = [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'r-h')
  assert.ok(temp !== null, '临时显示的行在')
  assert.equal(temp.classList.contains('rd-row--temp'), true, '临时显示的行带 temp 标记')
  await dragRow(plugin, temp, { from: 30, moves: [36, 30], to: 30 })
  assert.equal(writes(plugin).length, 0, '临时显示的行不写盘')
  assert.equal(plugin.document.querySelector('.rd-row--dragging'), null, '临时行没有拖动态')
})

test('禁止落点:末单元之下的空白与其他工作区区域松手零写盘,无插入指示线', async (t) => {
  const { routes } = makeDragRoutes({
    configs: [config('a', 0), config('b', 1000)],
    groups: [],
    runs: [record('r-b', 'cb', 'running', '/work/b')],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const otherHead = plugin.document.querySelector('[data-role="other-header"]')
  withRects(plugin, new Map([
    ['a', { top: 0, bottom: 20 }],
    ['b', { top: 20, bottom: 40 }],
    ['rd-list', { top: 0, bottom: 60 }],
    ['other-header', { top: 60, bottom: 80 }],
  ]), t)
  // 列表内部末行以下仍是空白，不是末端落点。
  await dragRow(plugin, rowOf(plugin, 'a'), { from: 10, moves: [16, 50], to: 50 })
  assert.equal(writes(plugin).length, 0)
  await dragRow(plugin, rowOf(plugin, 'a'), { from: 10, moves: [16, 80], to: 80 })
  assert.equal(writes(plugin).length, 0, '空白处松手零写盘')
  assert.equal(plugin.document.querySelector('.rd-row--drop-before'), null, '无插入指示线')
  assert.equal(plugin.document.querySelector('.rd-row--drop-after'), null, '无插入指示线')
  // 其他工作区分组头上松手:禁止
  await dragRow(plugin, rowOf(plugin, 'b'), { from: 30, moves: [36, 5], to: 5, target: otherHead })
  assert.equal(writes(plugin).length, 0, '其他工作区区域松手零写盘')
  await dragRow(plugin, rowOf(plugin, 'b'), { from: 30, moves: [36, 5], to: 5 })
  assert.deepEqual(bodiesOf(plugin, '/configs/order', 'POST')[0].orders, [{ configId: 'b', order: -1000 }], '无效落点不锁死下一次合法拖动')
})

test('拖动阈值:同行微移不进入拖动、不选中、零写盘', async (t) => {
  const { routes } = makeDragRoutes({
    configs: [config('c1', 0), config('c2', 1000)],
    groups: [],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  withRects(plugin, new Map([
    ['c1', { top: 0, bottom: 20 }],
    ['c2', { top: 20, bottom: 40 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  await dragRow(plugin, rowOf(plugin, 'c2'), { from: 30, moves: [32], to: 32 })
  assert.equal(writes(plugin).length, 0, '未跨阈值不写盘')
  assert.equal(plugin.document.querySelector('.rd-row--dragging'), null, '未跨阈值无拖动态')
  await plugin.click(rowOf(plugin, 'c2'))
  assert.equal(rowOf(plugin, 'c2').getAttribute('aria-selected'), 'false', '微移后补发的点击不选中')
})

test('ACC-WS-92 拖动阈值只按位移、跨过之后的停顿与回落不退回拖动', async (t) => {
  const { routes } = makeDragRoutes({
    configs: [config('c1', 0), config('c2', 1000)],
    groups: [],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  withRects(plugin, new Map([
    ['c1', { top: 0, bottom: 20 }],
    ['c2', { top: 20, bottom: 40 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  // 跨过阈值后回落(又回到起点附近,位移总量仍大于阈值):进入拖动后不再退回点击,松手按落点写盘
  await dragRow(plugin, rowOf(plugin, 'c2'), { from: 30, moves: [36, 30, 5], to: 5 })
  assert.equal(writes(plugin).length, 1, '跨过阈值后的回落手仍按拖动写盘')
  assert.equal(bodiesOf(plugin, '/configs/order', 'POST')[0].orders.length, 1, '一次改序')
  assert.equal(rowOf(plugin, 'c2').getAttribute('aria-selected'), 'false', '拖动不触选中')
})

test('整组拖动:拖分组头把整组平移到落点区间,组内间隔保持,不触发展开/收起', async (t) => {
  const { db, routes } = makeDragRoutes({
    configs: [config('a', 1000, { group: 'G' }), config('b', 1500, { group: 'G' }), config('c', 4000), config('d', 9000)],
    groups: [{ name: 'G', collapsed: false, lastOrder: null, createdSeq: 1 }],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = plugin.document.querySelector('.rd-group[data-group-name="G"]')
  assert.ok(head !== null, '分组头在')
  withRects(plugin, new Map([
    ['group:G', { top: 0, bottom: 20 }],
    ['a', { top: 20, bottom: 40 }],
    ['b', { top: 40, bottom: 60 }],
    ['c', { top: 60, bottom: 80 }],
    ['d', { top: 80, bottom: 100 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)
  await dragRow(plugin, head, { from: 10, moves: [16, 85], to: 85 })
  const entries = bodiesOf(plugin, '/configs/order', 'POST')[0].orders
  const byId = new Map(entries.map((item) => [item.configId, item.order]))
  assert.deepEqual([...byId.keys()].sort(), ['a', 'b'], '只写整组成员')
  assert.equal(byId.get('b') - byId.get('a'), 500, '组内间隔保持')
  assert.equal(byId.get('a'), 6500, '整组平移到 c(4000) 与 d(9000) 之间的中点 6500')
  assert.equal(bodiesOf(plugin, '/configs/group', 'PATCH').length, 0, '整组拖动不改 group')
  assert.equal(plugin.calls.some((call) => call.path === '/groups'), false, '分组头拖动不触发折叠写盘')
  assert.equal(plugin.document.querySelector('.rd-group[data-group-name="G"]').getAttribute('aria-expanded'), 'true', '展开状态不变')
  const units = buildUnits({ configs: db.configs, groups: db.groups })
  assert.equal(unitsAreSpaced(units), true)
  assert.deepEqual(units.map((unit) => (unit.kind === 'config' ? unit.config.configId : `group:${unit.name}`)), ['c', 'group:G', 'd'], '整组排到 c 与 d 之间')
})

test('临时任务行与临时分组不参与拖动，也不作为排序落点', async (t) => {
  const id = 'ai-once:95d115f9-e8a0-4623-a61b-f7bc7423d37a'
  const { routes } = makeDragRoutes({
    configs: [
      config('c1', 1000),
      config(id, 2000, { group: 'by-ai-once', ephemeral: true,
        onceRun: record(id, id, 'exited', WS_A.path, { cleared: true, exitCode: 0, logPath: '/logs/task.log' }) }),
    ],
    groups: [{ name: 'by-ai-once', collapsed: false, lastOrder: null, createdSeq: 1, ephemeral: true }],
  })
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const once = rowOf(plugin, id)
  const head = plugin.document.querySelector('.rd-group[data-group-name="by-ai-once"]')
  assert.ok(once !== null, '临时任务行在')
  assert.ok(head !== null, '临时分组头在')
  withRects(plugin, new Map([
    ['c1', { top: 0, bottom: 20 }],
    ['group:by-ai-once', { top: 20, bottom: 40 }],
    [id, { top: 40, bottom: 60 }],
    ['rd-list', { top: 0, bottom: 1000 }],
  ]), t)

  await dragRow(plugin, once, { from: 50, moves: [56, 25], to: 25 })
  assert.equal(writes(plugin).length, 0, '临时任务行不可拖动')
  assert.equal(plugin.document.querySelector('.rd-row--dragging'), null)

  await dragRow(plugin, head, { from: 30, moves: [36, 60], to: 60 })
  assert.equal(writes(plugin).length, 0, '临时分组头不可拖动')
  assert.equal(plugin.document.querySelector('.rd-row--dragging'), null)

  await dragRow(plugin, rowOf(plugin, 'c1'), { from: 10, moves: [16, 30], to: 30, target: head })
  await dragRow(plugin, rowOf(plugin, 'c1'), { from: 10, moves: [16, 50], to: 50, target: once })
  assert.equal(writes(plugin).length, 0, '临时分组不作为其他配置的落点')
  assert.equal(plugin.document.querySelector('.rd-row--drop-before'), null)
  assert.equal(plugin.document.querySelector('.rd-row--drop-after'), null)
  assert.equal(plugin.document.querySelector('.rd-row--drop-into'), null)
})
