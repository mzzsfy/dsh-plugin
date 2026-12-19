// r24 L31、L45、L49–50：从指针到请求、回显及下一次提交的基准。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, WS_B, SESSION_A, SESSION_B, config, loadPlugin, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const board = async (t, { writable = true, reject = null } = {}) => {
  const db = {
    revision: 7, writable,
    configs: [config('a', 0), config('x', 1000, { group: 'G' }), config('y', 2000)],
    groups: [{ name: 'G', collapsed: false, lastOrder: 1000, createdSeq: 1 }],
  }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method, body, headers }) => {
      if (path === '/scan') {
        if (headers['x-dsh-workspace-id'] === WS_B.workspaceId) return { ok: true, workspace: WS_B.path, configs: [config('other', 0)], groups: [], revision: 42 }
        return { ok: true, workspace: WS_A.path, ...structuredClone(db) }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/configs/order' && method === 'POST') {
        const request = JSON.parse(body)
        const failure = reject?.(db)
        if (failure) return failure
        if (request.expectedRevision !== db.revision) return { ok: false, code: 'config/conflict' }
        for (const patch of request.orders) Object.assign(db.configs.find(item => item.configId === patch.configId), patch)
        return { ok: true, revision: ++db.revision }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const view = plugin.dom.window
  const rows = () => [...plugin.document.querySelectorAll('.rd-list .rd-row, .rd-list .rd-group')]
  const ids = () => rows().map(node => node.dataset.configId ?? node.dataset.groupName)
  const proto = view.HTMLElement.prototype
  const original = proto.getBoundingClientRect
  proto.getBoundingClientRect = function () {
    const index = rows().indexOf(this)
    if (index === -1) return original.call(this)
    const top = index * 20
    return { top, bottom: top + 20, left: 0, right: 200, width: 200, height: 20 }
  }
  t.after(() => { proto.getBoundingClientRect = original })
  const send = (type, y, element = view, id = 1) => {
    const event = new view.MouseEvent(type, { clientX: 100, clientY: y, bubbles: true, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: id })
    element.dispatchEvent(event)
  }
  const start = id => {
    const node = rows()[ids().indexOf(id)]
    send('pointerdown', node.getBoundingClientRect().top + 10, node)
  }
  const drag = (id, to) => plugin.React.act(async () => {
    start(id)
    send('pointermove', to)
    send('pointerup', to)
  })
  const feedback = () => [...plugin.document.querySelectorAll('[data-notice-kind="feedback"]')].map(node => node.textContent)
  const writes = () => plugin.calls.filter(call => call.method !== 'GET' && call.path.startsWith('/configs/'))
  return { plugin, db, ids, rows, start, send, drag, feedback, writes }
}

test('ACC-LIST-42 跨组失败无部分写，重复同因只报一次撤销，重读后使用磁盘新修订', async t => {
  let conflict = true
  const { plugin, db, drag, ids, feedback, writes } = await board(t, { reject: db => {
    if (!conflict) return null
    db.revision = 9
    return { ok: false, code: 'config/externally-modified', revision: db.revision }
  } })
  for (let i = 1; i <= 2; i++) {
    await drag('y', 45)
    assert.deepEqual(writes().map(call => call.path), Array(i).fill('/configs/order'), '每次松手只允许一次写入')
    assert.deepEqual(JSON.parse(writes().at(-1).body), { expectedRevision: 7, orders: [{ configId: 'y', order: 500, group: 'G' }] })
    assert.deepEqual(ids(), ['a', 'G', 'x', 'y'])
    assert.deepEqual(feedback(), ['本次操作已撤销：配置文件已被外部修改，请重新加载工作区'])
  }
  assert.equal(db.configs[2].group, null)
  conflict = false
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.deepEqual(feedback(), [])
  await drag('y', 45)
  assert.equal(JSON.parse(writes().at(-1).body).expectedRevision, 9)
  assert.deepEqual(ids(), ['a', 'G', 'y', 'x'])
  assert.equal(db.revision, 10)
  assert.equal(db.configs[2].group, 'G')
})

test('分组头改序网络中断只显示写入撤销，绝不新增运行被拒，重试后移动整组', async t => {
  let offline = true
  const { drag, ids, feedback, writes } = await board(t, { reject: () => { if (offline) throw new Error('offline') } })
  await drag('G', 75)
  assert.equal(writes().length, 1)
  assert.deepEqual(feedback(), ['本次操作已撤销：网络连接失败，请重新加载工作区确认结果'])
  assert.deepEqual(ids(), ['a', 'G', 'x', 'y'])
  offline = false
  await drag('G', 75)
  assert.equal(writes().length, 2)
  assert.deepEqual(ids(), ['a', 'y', 'G', 'x'])
})

test('拖动写盘遇到真实适配器 taskLabel-mismatch，给出重读指引而不是泛化的配置损坏', async t => {
  const { drag, feedback } = await board(t, { reject: () => ({ ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch' }) })
  await drag('y', 5)
  assert.deepEqual(feedback(), ['本次操作已撤销：补充文件里的 taskLabel 与任务文件对不上，请重新加载工作区后重试'])
})

test('拖动指示跟随当前落点，取消与失焦都释放手势，下一次可正常写入', async t => {
  const { plugin, start, send, rows, writes, drag, ids } = await board(t)
  await plugin.React.act(async () => {
    start('y')
    send('pointermove', 45)
    assert.ok(rows()[1].classList.contains('rd-group--drop-inside'))
    send('pointermove', 5)
    assert.ok(rows()[0].classList.contains('rd-row--drop-before'))
    assert.equal(plugin.document.querySelector('.rd-group--drop-inside'), null)
    send('pointermove', 120)
    assert.ok(rows()[3].classList.contains('rd-row--drop-forbidden'))
    assert.equal(plugin.document.querySelector('.rd-row--drop-before'), null)
    send('pointercancel', 5)
    send('pointerup', 5)
    start('G')
    send('pointermove', 75)
    assert.ok(rows()[3].classList.contains('rd-row--drop-after'))
    send('blur', 75)
    send('pointerup', 75)
  })
  assert.equal(writes().length, 0)
  assert.equal(plugin.document.querySelector('.rd-row--dragging, .rd-row--drop-after, .rd-row--drop-forbidden'), null)
  await drag('y', 5)
  assert.deepEqual(ids(), ['y', 'a', 'G', 'x'])
})

test('工作区不可写时，配置和整组拖动都不提交', async t => {
  const { drag, writes } = await board(t, { writable: false })
  await drag('y', 5)
  await drag('G', 75)
  assert.equal(writes().length, 0)
})

test('切到另一工作区后旧拖动的迟到失败不冒泡到新面板', async t => {
  const { plugin, drag, feedback, ids } = await board(t, { reject: () => ({ ok: false, code: 'config/conflict' }) })
  const release = plugin.hold('/configs/order')
  await drag('y', 5)
  assert.equal(plugin.calls.filter(c => c.path === '/configs/order').length, 1)
  await plugin.React.act(async () => plugin.snapshots.sessions.set(sessionsState(SESSION_B)))
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.deepEqual(ids(), ['other'])
  await plugin.React.act(async () => release())
  assert.deepEqual(feedback(), [])
  assert.deepEqual(ids(), ['other'])
})
