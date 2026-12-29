import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { editDraft, submitSave } from '../src/client-editor.js'
import { openedState, SAVE_ACTION, saveFailureOf } from '../src/editor-page.js'

async function mount(t) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const root = loadReactDom().createRoot(dom.document.body)
  t.after(async () => {
    await React.act(async () => root.unmount())
    dom.restore()
    disableAct()
  })
  const View = createEditorView(React.createElement, React)
  const configs = [{ configId: 'svc', label: '本地命令', command: 'node' }]
  let state = { ...openedState({ configs, base: { ledger: { configs }, tasks: [] } }), selectedId: 'svc', mode: 'edit' }
  const onEdit = (id, patch) => { state = editDraft(state, id, patch) }
  const render = saveError => React.act(async () => root.render(React.createElement(View, { state: { ...state, saveError }, onEdit })))
  const field = name => dom.document.querySelector(`[data-field="${name}"]`)
  async function input(name, value) {
    const element = field(name)
    assert.ok(element, `应显示 ${name}`)
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value)
      element.dispatchEvent(new dom.window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })
    await render()
  }
  const save = async () => {
    const submitted = []
    const result = await submitSave({ state, action: SAVE_ACTION.UPDATE, request: async (_path, init) => {
      submitted.push(JSON.parse(init.body).configuration)
      return { ok: true, configId: 'svc' }
    } })
    return { submitted, failure: result.failure }
  }
  await render()
  return { document: dom.document, field, render, input, save }
}

test('统一环境选择框能关联 SDK 和目标校验错误，模板和其他字段错误不会静默丢失', async t => {
  const { document, render, field } = await mount(t)
  for (const [parameter, reason] of [['sdkId', 'sdk-unavailable'], ['targetId', 'target-not-found'], ['sdkProfileId', 'sdk-profile-not-found'], ['sdkValues.entry', '请补充入口文件'], ['orders', '顺序已失效']]) {
    await render(saveFailureOf({ code: 'config/invalid', parameter, reason }))
    const message = document.querySelector('[role="alert"]')
    assert.ok(message?.textContent, `应显示 ${parameter} 对应的错误`)
    if (['sdkId', 'targetId'].includes(parameter)) {
      const control = field('sdkId')
      assert.equal(control.getAttribute('aria-invalid'), 'true')
      assert.equal(document.getElementById(control.getAttribute('aria-describedby')), message)
    } else if (parameter !== 'sdkProfileId') assert.match(message.textContent, new RegExp(reason))
  }
})

test('可选就绪条件：切换类型不夹带前一种字段，超时可留空，关闭后提交 null', async t => {
  const { input, field, save, document } = await mount(t)
  await input('readiness.kind', 'log')
  await input('readiness.text', 'listening')
  await input('readiness.timeoutMs', '500')
  assert.deepEqual((await save()).submitted[0].readiness, { kind: 'log', text: 'listening', timeoutMs: 500 })
  await input('readiness.kind', 'tcp')
  assert.equal(field('readiness.text'), null)
  await input('readiness.timeoutMs', '')
  await input('readiness.port', '3456')
  assert.match(document.body.textContent, /宿主.*127\.0\.0\.1/)
  assert.deepEqual((await save()).submitted[0].readiness, { kind: 'tcp', port: 3456 })
  await input('readiness.kind', 'http')
  await input('readiness.url', 'http://localhost/health')
  assert.deepEqual((await save()).submitted[0].readiness, { kind: 'http', url: 'http://localhost/health' })
  await input('readiness.kind', '')
  assert.equal((await save()).submitted[0].readiness, null)
})

test('就绪参数非法时不提交，自动展开折叠区域并关联具体报错', async t => {
  const { input, field, save, render, document } = await mount(t)
  await input('readiness.kind', 'tcp')
  await input('readiness.port', '65536')
  const { submitted, failure } = await save()
  assert.deepEqual(submitted, [])
  assert.equal(failure.parameter, 'readiness.port')
  await render(failure)
  const port = field('readiness.port')
  assert.ok(port.closest('details').open)
  assert.match(document.getElementById(port.getAttribute('aria-describedby')).textContent, /端口/)
})
