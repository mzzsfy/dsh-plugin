import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { config, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

async function openPanel(t, { history = false } = {}) {
  const configs = [config('first', 1), config('second', 2)]
  const runs = ['first', 'deleted'].map(configId => ({
    configId, runId: `run-${configId}`, workspace: WS_A.path, state: 'stopped', runSeq: 1,
  }))
  if (history) runs[0].previous = { ...runs[0], runId: 'previous', archived: true }
  const p = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes({ path, method }) {
      if (path === '/scan') return scanOf(WS_A.path, configs, [], runs)
      if (path === '/runs') return { ok: true, runs }
      if (method === 'DELETE' && path === '/runs/run-first') runs.shift()
      if (path.endsWith('/log')) return { ok: true, lines: [], runSeq: 1, nextByte: 0, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => p.dispose())
  // jsdom 未实现原生顶层，只记录模态请求；真实遮罩命中由浏览器验收。
  const opened = []
  const proto = p.dom.window.HTMLDialogElement.prototype
  proto.showModal = function () { opened.push(this); this.open = true }
  proto.close = function () { this.open = false }
  const q = selector => p.document.querySelector(selector)
  await p.click(q('.rd-ball'))
  const more = q('[data-config-id="first"] [data-role="row-more"]')
  more.getBoundingClientRect = () => ({ left: 420, bottom: 180, top: 152, right: 448, width: 28, height: 28 })
  more.focus()
  const pick = async id => {
    await p.click(more)
    await p.click(q(`[data-role="row-menu"] [data-menu-item="${id}"]`))
  }
  const tab = async (shiftKey = false) => {
    const event = new p.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true, bubbles: true })
    await p.React.act(async () => { p.document.activeElement.dispatchEvent(event) })
    assert.ok(event.defaultPrevented, '边界处不交给浏览器移出窗口')
  }
  return { p, q, more, pick, tab, opened }
}

test('行尾更多：键盘合成的零坐标点击在按钮下打开，不改变选择', async t => {
  const { p, q, more } = await openPanel(t)
  const selected = q('.rd-row[aria-selected="true"]')
  await p.click(more)
  const menu = q('[data-role="row-menu"]')
  assert.deepEqual([menu.style.left, menu.style.top], ['420px', '180px'])
  assert.equal(p.document.activeElement, menu.querySelector('[role="menuitem"]:enabled'))
  assert.equal(q('.rd-row[aria-selected="true"]'), selected)
})

test('行尾更多：指针坐标不被替换，Esc 仅关菜单并回到同一按钮', async t => {
  const { p, q, more } = await openPanel(t)
  await p.React.act(async () => {
    more.dispatchEvent(new p.dom.window.MouseEvent('click', { bubbles: true, detail: 1, clientX: 435, clientY: 168 }))
  })
  const menu = q('[data-role="row-menu"]')
  assert.deepEqual([menu.style.left, menu.style.top], ['435px', '168px'])
  const event = await p.keyDown(p.document.activeElement, 'Escape')
  assert.ok(event.defaultPrevented)
  assert.equal(q('[data-role="row-menu"]'), null)
  assert.ok(q('.rd-float-panel'))
  assert.equal(p.document.activeElement, more)
})

test('清空：打开原生模态层，取消是初始焦点，系统取消后回到原按钮且不发删除', async t => {
  const { p, q, more, pick, opened } = await openPanel(t)
  await pick('clear')
  const dialog = q('[role="alertdialog"]')
  assert.equal(opened[0], dialog)
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  assert.match(dialog.textContent, /不可恢复/)
  assert.equal(p.document.activeElement, q('[data-role="confirm-cancel"]'))
  const cancel = new p.dom.window.Event('cancel', { cancelable: true })
  await p.React.act(async () => { dialog.dispatchEvent(cancel) })
  assert.ok(cancel.defaultPrevented)
  assert.equal(dialog.open, false)
  assert.equal(q('[data-role="confirm"]'), null)
  assert.ok(q('.rd-float-panel'))
  assert.equal(p.document.activeElement, more)
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('清空：Tab 和 Shift+Tab 在首尾循环，Esc 不穿透到面板', async t => {
  const { p, q, more, pick, tab } = await openPanel(t)
  await pick('clear')
  assert.equal(p.document.activeElement, q('[data-role="confirm-cancel"]'))
  await tab()
  assert.equal(p.document.activeElement, q('[data-role="confirm-ok"]'))
  await tab(true)
  assert.equal(p.document.activeElement, q('[data-role="confirm-cancel"]'))
  const event = await p.keyDown(p.document.activeElement, 'Escape')
  assert.ok(event.defaultPrevented)
  assert.equal(q('[data-role="confirm"]'), null)
  assert.ok(q('.rd-float-panel'))
  assert.equal(p.document.activeElement, more)
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('清空：背景不能抢焦点、切行或编辑，取消后释放隔离并回焦', async t => {
  const { p, q, more, pick } = await openPanel(t)
  await pick('clear')
  const second = q('.rd-row[data-config-id="second"]')
  const cancel = q('[data-role="confirm-cancel"]')
  second.focus()
  assert.equal(p.document.activeElement, cancel)
  await p.click(second)
  await p.click(q('[data-role="open-configs"]'))
  assert.equal(q('.rd-row[aria-selected="true"]').dataset.configId, 'first')
  assert.equal(p.calls.some(call => call.path === '/editor'), false)
  assert.equal(q('[data-role="confirm-cancel"]'), cancel)
  await p.click(cancel)
  assert.equal(p.document.activeElement, more)
  await p.click(second)
  assert.equal(q('.rd-row[aria-selected="true"]'), second)
})

test('分组命名：焦点从输入框反向回绕，输入校验重绘不重置焦点', async t => {
  const { p, q, more, pick, tab, opened } = await openPanel(t)
  await pick('moveToNewGroup')
  const input = q('[data-role="confirm-input"]')
  assert.equal(p.document.activeElement, input)
  await tab(true)
  assert.equal(p.document.activeElement, q('[data-role="confirm-cancel"]'))
  await tab()
  assert.equal(p.document.activeElement, input)
  await p.keyDown(input, 'Enter')
  assert.match(q('[data-role="confirm"]').textContent, /不能为空/)
  assert.equal(opened.length, 1)
  assert.equal(p.document.activeElement, input)
  assert.equal(p.calls.some(call => call.path === '/groups'), false)
  await p.click(q('[data-role="confirm-cancel"]'))
  assert.equal(p.document.activeElement, more)
})

test('批量清理：原入口折叠后取消回到可见的更多菜单按钮', async t => {
  const { p, q } = await openPanel(t)
  const summary = q('.rd-more summary')
  await p.click(summary)
  const clear = q('[data-role="clear-deleted"]')
  clear.focus()
  await p.click(clear)
  assert.equal(q('.rd-more').open, false)
  await p.click(q('[data-role="confirm-cancel"]'))
  assert.equal(p.document.activeElement, summary)
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('上次运行：展开清理菜单后原入口折叠，Esc 取消回到可见按钮', async t => {
  const { p, q } = await openPanel(t, { history: true })
  await p.click(q('[data-config-id="first"]'))
  const summary = q('.rd-more summary')
  await p.click(summary)
  await p.click(q('[data-role="previous-run"]'))
  await p.click(q('[data-role="history-more"]'))
  await p.click(q('[data-menu-item="clear"]'))
  assert.match(q('[data-role="confirm"]').textContent, /上次运行/)
  await p.keyDown(p.document.activeElement, 'Escape')
  assert.equal(p.document.activeElement, summary)
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('清理目标被外部移除：撤销失效确认并将焦点留在看板内', async t => {
  const { p, q } = await openPanel(t)
  const more = q('[data-run-id="run-deleted"] [data-role="row-more"]')
  await p.click(more)
  await p.click(q('[data-menu-item="clear"]'))
  assert.ok(q('[data-role="confirm"]'))
  await p.emitFrame({ kind: 'end', runId: 'run-deleted', runSeq: 1, reason: 'cleared' })
  assert.equal(q('[data-role="confirm"]'), null)
  assert.ok(!more.isConnected)
  assert.ok(q('.rd-float-panel').contains(p.document.activeElement))
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('主动清理：仅明确确认才提交，回读后触发节点更换仍能继续键盘操作', async t => {
  const { p, q, pick } = await openPanel(t)
  await pick('clear')
  await p.click(q('[data-role="confirm-ok"]'))
  assert.deepEqual(p.calls.filter(call => call.method === 'DELETE').map(call => [call.path, JSON.parse(call.body)]), [
    ['/runs/run-first', { confirm: true, expectedArchiveRunId: null }],
  ])
  assert.equal(q('[data-role="confirm"]'), null)
  assert.equal(q('[data-run-id="run-first"]'), null)
  assert.ok(q('.rd-float-panel').contains(p.document.activeElement))
})
