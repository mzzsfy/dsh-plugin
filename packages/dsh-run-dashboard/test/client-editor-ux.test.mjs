import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { SESSION_A, WS_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

async function openEditor(t, { failOnce = false, env = {} } = {}) {
  const configs = [config('web', 1000, { label: '前端', command: 'node', options: { env } }), config('api', 2000, { label: '后端', command: 'go' })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf(WS_A.path, configs, [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/editor') return { ok: true, configs, base: { ledger: { configs }, tasks: [] }, writable: true }
      if (path === '/editor/save' && failOnce) {
        failOnce = false
        throw new Error('连接中断')
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const el = selector => doc.querySelector(selector)
  const click = selector => plugin.click(el(selector))
  const type = (selector, value) => plugin.typeInto(el(selector), value)
  const saves = () => plugin.calls.filter(call => call.path === '/editor/save').map(call => JSON.parse(call.body))
  await click('.rd-ball')
  await click('[data-role="open-configs"]')
  assert.equal(el('[data-field="label"]').value, '前端')
  return { doc, el, click, type, saves, React: plugin.React, escape: () => plugin.keyDown(doc.activeElement, 'Escape') }
}

test('逐项编辑：有值无名、去空白后重名均阻止提交，定位到对应行，改正后空值和等号原样保存', async t => {
  const { doc, el, click, type, saves } = await openEditor(t)
  await type('[data-env-value="0"]', ' dev=true ')
  await click('.rd-editor-save')
  assert.deepEqual(saves(), [])
  assert.equal(doc.activeElement, el('[data-env-key="0"]'))
  assert.match(doc.getElementById(doc.activeElement.getAttribute('aria-describedby')).textContent, /变量名/)
  await type('[data-env-key="0"]', ' MODE ')
  await click('[data-env-action="add"]')
  await type('[data-env-key="1"]', 'MODE')
  await click('.rd-editor-save')
  assert.deepEqual(saves(), [])
  assert.equal(doc.activeElement, el('[data-env-key="1"]'))
  assert.equal(doc.activeElement.getAttribute('aria-invalid'), 'true')
  assert.match(doc.getElementById(doc.activeElement.getAttribute('aria-describedby')).textContent, /重复/)
  assert.equal(el('[data-env-value="0"]').value, ' dev=true ')
  await type('[data-env-key="1"]', 'EMPTY')
  assert.equal(el('.rd-editor__env [aria-invalid="true"]'), null)
  assert.equal(el('.rd-editor__env [role="alert"]'), null)
  await click('[data-env-action="add"]')
  await click('.rd-editor-save')
  assert.deepEqual(saves().map(item => item.configuration.options.env), [{ MODE: ' dev=true ', EMPTY: '' }])
})

test('批量编辑：空行参与行号，错误同时可见且不泄露值，首次错误被选中，切换模式保留输入', async t => {
  const { doc, el, click, type, saves } = await openEditor(t)
  await click('[data-env-action="mode"]')
  const selector = '[data-field="options.env"]'
  const raw = 'MODE=dev\n\n   =hidden\n MODE =prod\n'
  await type(selector, raw)
  await click('.rd-editor-save')
  assert.deepEqual(saves(), [])
  const field = el(selector)
  assert.equal(field.value, raw)
  assert.equal(doc.activeElement, field)
  assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), '   =hidden')
  const error = doc.getElementById(field.getAttribute('aria-describedby'))
  assert.match(error.textContent, /第 3 行.*变量名/)
  assert.match(error.textContent, /第 4 行.*重复/)
  assert.doesNotMatch(error.textContent, /hidden|prod/)
  await click('[data-env-action="mode"]')
  assert.equal(el('[data-env-value="2"]').value, 'hidden')
  assert.equal(el('[data-env-key="3"]').getAttribute('aria-invalid'), 'true')
  await click('[data-env-action="mode"]')
  assert.equal(el(selector).value, raw)
  await type(selector, '\nMODE=dev\n\nEMPTY=\nFLAG=x=y\n')
  await click('.rd-editor-save')
  assert.deepEqual(saves().map(item => item.configuration.options.env), [{ MODE: 'dev', EMPTY: '', FLAG: 'x=y' }])
})

test('逐项变量名不能带等号，切批量不能悄悄改变键值边界', async t => {
  const { doc, el, click, type, saves } = await openEditor(t)
  await type('[data-env-key="0"]', 'MODE=dev')
  await type('[data-env-value="0"]', 'x=y')
  assert.ok(el('[data-env-action="mode"]').disabled)
  await click('.rd-editor-save')
  assert.deepEqual(saves(), [])
  assert.equal(doc.activeElement, el('[data-env-key="0"]'))
  assert.match(el('.rd-editor__env [role="alert"]').textContent, /等号/)
  await type('[data-env-key="0"]', 'MODE')
  await click('[data-env-action="mode"]')
  assert.equal(el('[data-field="options.env"]').value, 'MODE=x=y')
  await click('.rd-editor-save')
  assert.deepEqual(saves()[0].configuration.options.env, { MODE: 'x=y' })
})

test('已有变量名含换行时禁止批量拆行和保存，改名后保留原值', async t => {
  const { el, click, type, saves } = await openEditor(t, { env: { 'MO\r\nDE': 'x=y' } })
  assert.ok(el('[data-env-action="mode"]').disabled)
  await click('.rd-editor-save')
  assert.deepEqual(saves(), [])
  assert.match(el('.rd-editor__env [role="alert"]').textContent, /换行/)
  await type('[data-env-key="0"]', 'FIXED')
  await click('.rd-editor-save')
  assert.deepEqual(saves()[0].configuration.options.env, { FIXED: 'x=y' })
})

test('批量编辑：从等号开始输入不能吞字符；保存并切换也不得提交无名变量', async t => {
  const { doc, el, click, type, saves } = await openEditor(t)
  await click('[data-env-action="mode"]')
  const selector = '[data-field="options.env"]'
  await type(selector, '=')
  assert.equal(el(selector).value, '=')
  await type(selector, '=value')
  await click('.rd-editor__row:not(.rd-editor__row--selected) button')
  await click('[role="alertdialog"] .rd-button-primary')
  assert.deepEqual(saves(), [])
  assert.equal(el(selector).value, '=value')
  assert.equal(doc.activeElement, el(selector), '失败后焦点应落在出错变量，不应退回切换按钮')
  assert.equal(el('[data-field="label"]').value, '前端')
})

test('批量编辑：已有就绪检测错误时，环境变量提示仍有独立的无障碍描述', async t => {
  const { doc, el, click, type, saves, React } = await openEditor(t)
  const readiness = el('[data-field="readiness.kind"]')
  await click('[data-section="readiness"] summary')
  await React.act(async () => {
    readiness.value = 'tcp'
    readiness.dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }))
  })
  await click('.rd-editor-save')
  const port = el('[data-field="readiness.port"]')
  assert.equal(port.getAttribute('aria-invalid'), 'true')
  await click('[data-env-action="mode"]')
  await type('[data-field="options.env"]', 'A=1\n A =2')
  const field = el('[data-field="options.env"]')
  assert.notEqual(field.getAttribute('aria-describedby'), port.getAttribute('aria-describedby'))
  assert.match(doc.getElementById(field.getAttribute('aria-describedby')).textContent, /重复/)
  assert.deepEqual(saves(), [])
})

for (const entry of ['底栏取消', '关闭按钮', 'Esc']) {
  test(`${entry}：有修改时只提供继续编辑、放弃并关闭，Esc 保留草稿并恢复焦点`, async t => {
    const { doc, el, click, type, saves, escape } = await openEditor(t)
    await type('[data-field="label"]', '尚未保存')
    const selector = { 底栏取消: '.rd-editor-cancel', 关闭按钮: '.rd-editor-close', Esc: '[data-field="label"]' }[entry]
    const requestExit = async () => {
      el(selector).focus()
      if (entry === 'Esc') await escape()
      else await click(selector)
    }
    await requestExit()
    const confirm = el('[role="alertdialog"]')
    assert.ok(confirm, '关闭前必须确认')
    assert.deepEqual([...confirm.querySelectorAll('button')].map(node => node.textContent), ['继续编辑', '放弃并关闭'])
    assert.equal(doc.activeElement, el('[data-action="cancel-close"]'))
    assert.ok(el('.rd-editor__left[inert]') && el('.rd-editor__right[inert]'))
    await escape()
    assert.equal(el('[role="alertdialog"]'), null)
    assert.equal(doc.activeElement, el(selector))
    await requestExit()
    await click('[data-action="cancel-close"]')
    assert.equal(el('[data-field="label"]').value, '尚未保存')
    await requestExit()
    await click('[data-action="confirm-close"]')
    assert.equal(el('.rd-editor'), null)
    assert.deepEqual(saves(), [])
  })
}

test('长表单保存遇到网络错误：原因滚入视野，草稿仍能原地重试，只有一次成功提交', async t => {
  const { el, click, type, saves } = await openEditor(t, { failOnce: true })
  await type('[data-field="label"]', '临时名称')
  const pane = el('.rd-editor__right')
  pane.scrollTop = 500
  await click('.rd-editor-save')
  assert.equal(pane.scrollTop, 0)
  assert.match(el('[data-banner="internal"][role="alert"]').textContent, /连接.*重试/)
  assert.equal(el('[data-field="label"]').value, '临时名称')
  assert.equal(saves().length, 1)
  await click('.rd-editor-save')
  assert.deepEqual(saves().map(item => item.configuration.label), ['临时名称', '临时名称'])
  assert.equal(el('.rd-editor'), null)
})

test('顺序：编辑清空提示保留原顺序且不发改序；新建才提示排在末尾', async t => {
  const { el, click, type, saves } = await openEditor(t)
  const selector = '[data-field="order"]'
  await click('[data-editor-action="new"]')
  assert.match(el(selector).placeholder, /末尾/)
  await click('.rd-editor__row button')
  await type(selector, '')
  assert.match(el(selector).placeholder, /留空.*保留.*顺序/)
  await click('.rd-editor-save')
  assert.equal(saves().length, 1)
  assert.equal(saves()[0].mode, 'update')
  assert.equal(Object.hasOwn(saves()[0].configuration, 'order'), false)
  assert.equal(Object.hasOwn(saves()[0], 'orders'), false)
})

test('环境与 SDK：入口表明是帮助，说明设置路径，点击不跳转、不丢草稿', async t => {
  const { el, click, type, saves } = await openEditor(t)
  await type('[data-field="label"]', '临时名称')
  const selector = '[data-role="manage-environments"]'
  assert.equal(el(selector).textContent, '如何管理环境和 SDK')
  await click(selector)
  const hint = el('[data-role="manage-environments-hint"]')
  assert.match(hint.textContent, /先保存.*设置页.*运行看板/)
  assert.equal(el('[data-field="label"]').value, '临时名称')
  assert.deepEqual(saves(), [])
})
