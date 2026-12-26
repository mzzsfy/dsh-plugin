// 删除确认链与强提示契约:删除 = 两击行内确认 + 弹窗强提示,弹窗内确认才发请求。
// 文案与行为同源锁定,防重构丢失强提示使用户误删。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')

test('源码契约:删除按钮悬停强提示齐备', () => {
  assert.ok(CLIENT_SRC.includes('会影响其他插件'), '删除提示缺其他插件影响声明')
  assert.ok(CLIENT_SRC.includes('若无特殊需求,请不要删除'), '删除提示缺"若无特殊需求不要删除"劝阻语')
})

// Given 弹窗确认层, When 渲染, Then 强提示文案、会话标题、双按钮齐备且受控挂载
test('源码契约:删除弹窗强提示与受控挂载齐备', () => {
  assert.ok(CLIENT_SRC.includes('sm-dialog'), '缺弹窗样式锚点')
  assert.ok(CLIENT_SRC.includes('DELETE_DIALOG_TITLE'), '缺弹窗标题常量')
  assert.ok(CLIENT_SRC.includes('DELETE_DIALOG_BODY'), '缺弹窗正文常量')
  assert.ok(/DELETE_DIALOG_BODY[\s\S]{0,60}row\.title/.test(CLIENT_SRC), '弹窗正文未携带会话标题')
  assert.ok(CLIENT_SRC.includes("h(DeleteDialog"), '弹窗组件未在应用内挂载')
  assert.ok(CLIENT_SRC.includes('pendingDelete'), '缺待删会话受控状态')
  assert.ok(CLIENT_SRC.includes('setPendingDelete(null)'), '弹窗取消未清空待删状态')
  // 可达性:aria 关联 + 初始焦点落取消 + Escape 出口
  assert.ok(CLIENT_SRC.includes("'aria-labelledby'"), '弹窗缺 aria-labelledby')
  assert.ok(CLIENT_SRC.includes("'aria-describedby'"), '弹窗缺 aria-describedby')
  assert.ok(/cancelRef\.current\.focus\(\)/.test(CLIENT_SRC), '弹窗初始焦点未落取消键')
  assert.ok(/key === 'Escape'/.test(CLIENT_SRC), '弹窗缺 Escape 取消出口')
})

// Given 弹窗确认, When 确认删除, Then 才发删除请求;成功文案按处置模式区分
test('源码契约:弹窗确认触发请求且成功文案区分处置模式', () => {
  assert.ok(CLIENT_SRC.includes('DELETE_TOAST_OS'), '缺 OS 回收站成功文案常量')
  assert.ok(CLIENT_SRC.includes('DELETE_TOAST_QUARANTINE'), '缺回收区成功文案常量')
  assert.ok(CLIENT_SRC.includes("mode === 'quarantine'"), '成功文案未按响应 mode 区分')
  assert.ok(CLIENT_SRC.includes('DELETE_URL'), '缺删除请求地址')
  // 弹窗确认函数与删除请求联动:确认键处理体内发出 DELETE 请求
  assert.ok(/function onDialogConfirm[\s\S]{0,700}DELETE_URL/.test(CLIENT_SRC), '弹窗确认未触发删除请求')
})

// Given 已删除区, When 渲染提示, Then 两种找回路径(OS 还原 / 回收区直接重挂载)均有说明
test('源码契约:已删除区说明覆盖两种找回路径', () => {
  assert.ok(CLIENT_SRC.includes('系统回收站逐个还原'), '缺 OS 回收站还原指引')
  assert.ok(CLIENT_SRC.includes('尝试移回插件暂存'), '缺回收区重挂载指引')
})

// Given 删除与重挂载是服务端长事务(回收站命令 60s + 级联逐子会话), When 前端发请求,
// Then 走独立长超时,不共用普通请求的 8s(否则服务端仍在执行而面板谎报失败)
test('源码契约:删除与重挂载使用独立长超时,超时文案说明仍在执行', () => {
  const timeoutMatch = CLIENT_SRC.match(/const API_TIMEOUT_MS = (\d+) \* 1000/)
  const longMatch = CLIENT_SRC.match(/const LONG_ACTION_TIMEOUT_MS = (\d+) \* 60 \* 1000/)
  assert.ok(timeoutMatch, '缺普通请求超时常量')
  assert.ok(longMatch, '缺长事务超时常量')
  assert.ok(Number(longMatch[1]) * 60 > Number(timeoutMatch[1]), '长事务超时必须显著大于普通请求超时')
  assert.ok(/const LONG_ACTION_TIMEOUT_HINT = '[^']*仍在执行[^']*'/.test(CLIENT_SRC), '超时文案未说明服务端仍在执行')
  // 两个长事务入口都要显式传 timeoutMs(源内 2 处:删除 + 重挂载)
  const explicit = CLIENT_SRC.match(/timeoutMs: LONG_ACTION_TIMEOUT_MS/g) || []
  assert.equal(explicit.length, 2, '删除/重挂载未各自显式使用长超时')
  assert.ok(/api\(DELETE_URL, \{ method: 'POST', body: JSON\.stringify\(\{ sessionId: row\.id, revision: row\.revision \}\), timeoutMs: LONG_ACTION_TIMEOUT_MS \}\)/.test(CLIENT_SRC),
    '删除请求未接长超时')
  assert.ok(/api\(REMOUNT_URL, \{ method: 'POST', body: JSON\.stringify\(\{ sessionId: row\.sessionId, revision: row\.revision \}\), timeoutMs: LONG_ACTION_TIMEOUT_MS \}\)/.test(CLIENT_SRC),
    '重挂载请求未接长超时')
})

// 直接执行面板组件，浏览器和请求均为隔离替身，不依赖真实 profile。
async function panel(t, respond) {
  const dom = new JSDOM('<main></main>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const calls = [], notices = []
  const fetch = async (url, { body }) => {
    const route = url.split('/').at(-1)
    const data = body && JSON.parse(body)
    calls.push([route, data])
    return { ok: true, json: async () => respond(route, data) || {} }
  }
  let App
  window.__ModuleLoader__ = { load({ factory }) {
    App = factory(name => name === 'react' ? React : { toast: { show: (...args) => notices.push(args) } })
  } }
  new Function('window', 'fetch', CLIENT_SRC.replace(/return \{\s*inject: \['slots'/, "return SessionManagerApp; return { inject: ['slots'"))(window, fetch)
  const root = createRoot(document.querySelector('main'))
  t.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
    delete globalThis.window
    delete globalThis.document
  })
  await act(async () => root.render(React.createElement(App, { rows: [{ id: 'root', updatedAt: 1, title: 'test' }], listState: { byId: {} } })))
  const click = async selector => act(async () => document.querySelector(selector).click())
  return { calls, notices, click }
}

const previewItems = [{ sessionId: 'root', sizeBytes: 301 }, { sessionId: 'agent-c', sizeBytes: 302 },
  { sessionId: 'agent-g', missing: true, sizeBytes: 0 }]

test('SES-01a 面板只提交本次所见清单，Escape 清空；混合失败不弹绿色成功', async t => {
  let attempt = 0
  const { calls, notices, click } = await panel(t, route => {
    if (route === 'info') return { supported: true, items: previewItems, revision: 'v' + ++attempt }
    if (route === 'delete') return { ok: true, partial: true, message: '孙会话未清理' }
    if (route === 'deleted') return { deleted: [{ sessionId: 'p', path: '/a/p', deletedAt: 1, revision: 'p-rev',
      children: [{ sessionId: 'child-b', path: '/a/b', heldPath: '/held/b' }] }] }
  })
  await click('.sm-btn--danger')
  assert.deepEqual(calls.find(([route]) => route === 'info')[1], { sessionId: 'root', preview: true })
  await click('.sm-btn--confirm')
  const dialog = document.querySelector('[role=alertdialog]')
  assert.equal(document.activeElement.textContent, '取消')
  const tab = shiftKey => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }))
  tab(true)
  assert.equal(document.activeElement.className, 'sm-scope')
  tab(true)
  assert.equal(document.activeElement.textContent, '确认删除')
  tab(false)
  assert.equal(document.activeElement.className, 'sm-scope')
  for (const text of ['root', 'agent-c', 'agent-g', '缺失', '普通分叉', '不可恢复', '系统回收站', '302 B']) assert.ok(dialog.textContent.includes(text), text)
  let outer = false
  window.addEventListener('keydown', () => { outer = true }, { once: true })
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })))
  assert.equal(outer, false)
  assert.equal(document.querySelector('[role=alertdialog]'), null)
  assert.equal(calls.some(([route]) => route === 'delete'), false)
  await click('.sm-btn--danger')
  await click('.sm-btn--confirm')
  await click('.sm-dialog__btn--confirm')
  assert.deepEqual(calls.filter(([route]) => route === 'delete'), [['delete', { sessionId: 'root', revision: 'v2' }]])
  assert.deepEqual(notices, [['孙会话未清理', { kind: 'warn', sticky: true }]])
  const deleted = document.querySelector('.sm-deleted .sm-row')
  assert.equal(deleted.querySelectorAll('.sm-btn--restore').length, 1)
  for (const text of ['child-b', '/a/p', '/held/b', '系统回收站', '暂存']) assert.ok(deleted.textContent.includes(text), text)
})

test('SES-09 未决项说明两个可能去向，不计入已确认暂存或系统回收', async t => {
  await panel(t, route => route === 'deleted' && { deleted: [{ sessionId: 'p', path: '/a/p', deletedAt: 1, revision: 'v1',
    pending: true, heldPath: '/held/p' }] })
  const row = document.querySelector('.sm-deleted .sm-row')
  const summary = row.querySelector('summary').textContent
  assert.match(summary, /系统回收站 0.*暂存 0.*待核对 1/)
  for (const text of ['/a/p', '/held/p', '系统回收站']) assert.ok(row.textContent.includes(text))
})

test('SES-08 重挂和移除只提交所见版本，同 ID 换组不沿用确认态', async t => {
  let version = 'v1'
  const { calls, click } = await panel(t, route => {
    if (route === 'deleted') return { deleted: [{ sessionId: 'p', path: '/a/p', deletedAt: 1, revision: version }] }
    if (route === 'remount') { version = 'v2'; return { ok: true } }
  })
  const forget = '.sm-deleted .sm-row__actions button:last-child'
  const confirm = '.sm-deleted .sm-btn--confirm'
  await click(forget)
  assert.ok(document.querySelector(confirm))
  await click('.sm-deleted .sm-btn--restore')
  assert.equal(document.querySelector(confirm) === null, true)
  await click(forget)
  await click(confirm)
  assert.deepEqual(calls.filter(([name]) => ['remount', 'forget'].includes(name)), [
    ['remount', { sessionId: 'p', revision: 'v1' }], ['forget', { sessionId: 'p', revision: 'v2' }],
  ])
})

test('SES-01c 处置中 Escape 不误关弹窗，等待响应后清理', async t => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { click } = await panel(t, route => {
    if (route === 'info') return { supported: true, items: previewItems, revision: 'v' }
    if (route === 'delete') return pending
  })
  await click('.sm-btn--danger')
  await click('.sm-btn--confirm')
  await click('.sm-dialog__btn--confirm')
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })))
  try {
    assert.ok(document.querySelector('[role=alertdialog]'))
    assert.equal(document.querySelector('.sm-dialog__btn--confirm').disabled, true)
  } finally { await act(async () => release({ ok: true, mode: 'os' })) }
  assert.equal(document.querySelector('[role=alertdialog]'), null)
})

test('SES-01a 预览无完整凭据或过时返回时不允许确认', async t => {
  let release, calls = 0
  const delayed = new Promise(resolve => { release = resolve })
  const { click } = await panel(t, route => {
    if (route === 'info') return ++calls === 1 ? delayed : { supported: true, sizeBytes: 1 }
  })
  await click('.sm-btn--danger')
  assert.equal(document.querySelector('.sm-btn--confirm').disabled, true)
  await click('.sm-btn--confirm + button')
  await click('.sm-btn--danger')
  await act(async () => release({ supported: true, items: previewItems, revision: 'old' }))
  assert.equal(document.querySelector('.sm-btn--confirm').disabled, true)
  assert.match(document.querySelector('.sm-row__error').textContent, /预览/)
})
