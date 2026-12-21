// SDK 字段表单(UI-02 / UI-04):按 SDK 类型定义渲染控件,由真实 React + jsdom 挂载验证。
// 场景:五类控件渲染、onChange 回传完整新对象、可选项折叠与已有值自动展现、
// 折叠不清值、目标切换不改变字段结构/会话。
//
// 夹具复用仓库唯一一份真实 react / react-dom 与 jsdom(helpers/real-dom.mjs)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createSdkFields } from '../src/client-sdk-fields.js'

let shared = null
let root = null

function domRig() {
  if (shared === null) {
    const dom = installDom()
    shared = { dom, React: loadReact(), ReactDOMClient: loadReactDom() }
  }
  return shared
}

async function unmount() {
  const current = root
  root = null
  if (current === null) return
  await shared.React.act(async () => {
    current.instance.unmount()
  })
  current.container.remove()
}

// 与 client-editor-view 同款的参数输入:保留输入中原文,不在每次按键后重排文本
function createArgumentsInput(React) {
  const h = React.createElement
  return function ArgumentsInput({ value, onChange, ...props }) {
    const [editing, setEditing] = React.useState(null)
    return h('input', {
      ...props,
      spellCheck: false,
      value: editing?.formatted === value ? editing.text : value,
      onChange: (event) => {
        const text = event.currentTarget.value
        setEditing({ text, formatted: text.replace(/\s+/g, ' ').trim() })
        onChange(event)
      },
      onBlur: () => setEditing(null),
    })
  }
}

const PROFILE = {
  schemaVersion: 1,
  id: 'demo',
  name: '演示',
  fields: [
    { id: 'main', name: '主类', type: 'text' },
    { id: 'source', name: '源文件', type: 'path' },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    { id: 'mode', name: '模式', type: 'enum', optional: true, options: [
      { value: 'fast', name: '快速', args: ['--fast'] },
      { value: 'safe', name: '安全', args: ['--safe'] },
    ] },
    { id: 'debug', name: '调试', type: 'switch', args: ['--debug'] },
  ],
}

async function mount() {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  enableAct()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const SdkFields = createSdkFields({
    h: React.createElement,
    hooks: { useState: React.useState },
    ArgumentsInput: createArgumentsInput(React),
  })
  const calls = []
  const render = async (props) => {
    await React.act(async () => {
      instance.render(React.createElement(SdkFields, {
        profile: PROFILE,
        values: {},
        disabled: false,
        onChange: (next) => calls.push(next),
        ...props,
      }))
    })
    await settleOnce(React, 6)
  }
  return {
    dom,
    React,
    container,
    calls,
    render,
    controlOf: (id) => container.querySelector(`[data-field="${id}"]`),
    async changeValue(node, value) {
      await React.act(async () => {
        const proto = node instanceof dom.window.HTMLSelectElement
          ? dom.window.HTMLSelectElement.prototype
          : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
      })
      await settleOnce(React, 6)
    },
    async typeInto(node, text) {
      await this.changeValue(node, text)
      await React.act(async () => node.dispatchEvent(new dom.window.Event('input', { bubbles: true })))
      await settleOnce(React, 6)
    },
    async select(node, value) {
      await this.changeValue(node, value)
      await React.act(async () => node.dispatchEvent(new dom.window.Event('change', { bubbles: true })))
      await settleOnce(React, 6)
    },
    async dispose() {
      await unmount()
      disableAct()
    },
  }
}

test('Given 五类字段的 SDK 定义 When 挂载 Then 各类型控件按定义渲染', async () => {
  const view = await mount()
  try {
    await view.render({ values: { main: 'demo.App', source: 'src/main.go', mode: 'safe', debug: true } })
    assert.equal(view.controlOf('main').tagName.toLowerCase(), 'input')
    assert.equal(view.controlOf('main').value, 'demo.App')
    assert.equal(view.controlOf('source').value, 'src/main.go')
    assert.equal(view.controlOf('mode').tagName.toLowerCase(), 'select')
    assert.equal(view.controlOf('mode').value, 'safe')
    assert.deepEqual([...view.controlOf('mode').querySelectorAll('option')].map((node) => node.textContent), ['请选择', '快速', '安全'])
    assert.equal(view.controlOf('debug').type, 'checkbox')
    assert.equal(view.controlOf('debug').checked, true)
    // 开关结构:label.rd-switch > input + track > thumb
    const label = view.controlOf('debug').closest('label')
    assert.ok(label.classList.contains('rd-switch'))
    const track = label.querySelector('.rd-switch__track')
    assert.equal(label.querySelector('input').nextElementSibling, track, 'input 与 track 相邻')
    assert.ok(track.querySelector('.rd-switch__thumb'))
  } finally { await view.dispose() }
})

test('Given 已有完整值 When 修改主类文本 Then onChange 回传包含全部字段的新对象且不改原值', async () => {
  const view = await mount()
  try {
    const values = { main: 'demo.App', source: 'src/main.go', programArgs: ['a'], mode: 'fast', debug: false }
    await view.render({ values })
    await view.typeInto(view.controlOf('main'), 'demo.Other')
    assert.deepEqual(view.calls.at(-1), { main: 'demo.Other', source: 'src/main.go', programArgs: ['a'], mode: 'fast', debug: false })
    assert.equal(values.main, 'demo.App', '原对象不被就地修改')
  } finally { await view.dispose() }
})

test('Given 开关关闭 When 勾选 Then onChange 回传完整对象且开关值为布尔 true', async () => {
  const view = await mount()
  try {
    await view.render({ values: { main: 'demo.App', debug: false } })
    const node = view.controlOf('debug')
    await view.React.act(async () => node.click())
    await settleOnce(view.React, 6)
    assert.deepEqual(view.calls.at(-1), { main: 'demo.App', debug: true })
  } finally { await view.dispose() }
})

test('Given 枚举字段 When 选择选项 Then onChange 回传完整对象且枚举值为选项值', async () => {
  const view = await mount()
  try {
    await view.render({ values: { main: 'demo.App', mode: 'fast' } })
    await view.select(view.controlOf('mode'), 'safe')
    assert.deepEqual(view.calls.at(-1), { main: 'demo.App', mode: 'safe' })
  } finally { await view.dispose() }
})

test('Given 参数数组已有值 When 输入带空格与引号的参数 Then onChange 回传解析后的参数数组', async () => {
  const view = await mount()
  try {
    await view.render({ values: { main: 'demo.App', programArgs: ['--name', 'my app'] } })
    const node = view.controlOf('programArgs')
    assert.equal(node.value, '--name "my app"')
    await view.typeInto(node, '--name "my app" --verbose')
    assert.deepEqual(view.calls.at(-1), { main: 'demo.App', programArgs: ['--name', 'my app', '--verbose'] })
  } finally { await view.dispose() }
})

test('Given 可选项为空 When 挂载 Then 不可见且只出现在「添加运行选项」里', async () => {
  const view = await mount()
  try {
    await view.render({ values: {} })
    assert.equal(view.controlOf('programArgs'), null)
    assert.equal(view.controlOf('mode'), null)
    const add = view.container.querySelector('[data-role="sdk-add-optional"]')
    assert.ok(add !== null)
    assert.deepEqual([...add.querySelectorAll('option')].map((node) => node.textContent), ['添加运行选项', '程序参数', '模式'])
    // 非可选与开关始终可见
    assert.ok(view.controlOf('main') !== null)
    assert.ok(view.controlOf('source') !== null)
    assert.ok(view.controlOf('debug') !== null)
  } finally { await view.dispose() }
})

test('Given 可选项已有值 When 挂载 Then 自动显示且保留原值', async () => {
  const view = await mount()
  try {
    await view.render({ values: { programArgs: ['run'], mode: 'safe' } })
    assert.equal(view.controlOf('programArgs').value, 'run')
    assert.equal(view.controlOf('mode').value, 'safe')
    assert.equal(view.container.querySelector('[data-role="sdk-add-optional"]'), null, '全部可见时不再出现添加器')
  } finally { await view.dispose() }
})

test('Given 可选项为空 When 从添加运行选项选中一个 Then 该字段出现且折叠不清值', async () => {
  const view = await mount()
  try {
    await view.render({ values: {} })
    const add = view.container.querySelector('[data-role="sdk-add-optional"]')
    await view.select(add, 'programArgs')
    assert.ok(view.controlOf('programArgs') !== null, '选中的可选项出现在表单里')
    assert.equal(view.controlOf('programArgs').value, '')
    assert.deepEqual(view.calls, [], '只展开不触发 onChange,不清值也不写值')
    // 另一个可选项仍留在添加器里
    assert.deepEqual([...view.container.querySelector('[data-role="sdk-add-optional"]').querySelectorAll('option')].map((node) => node.textContent), ['添加运行选项', '模式'])
  } finally { await view.dispose() }
})

test('Given 目标切换只改 targetId When 用同一值表重挂 Then 控件结构与值完整保留', async () => {
  const view = await mount()
  try {
    const values = { main: 'demo.App', source: '/app/main.go', programArgs: ['--name', 'my app'], mode: 'safe', debug: true }
    await view.render({ values })
    const snapshot = () => [...view.container.querySelectorAll('[data-field]')].map((node) => [node.dataset.field, node.tagName, node.value])
    const before = snapshot()
    await view.render({ values: { ...values, targetId: 't-docker' } })
    assert.deepEqual(snapshot(), before, '字段结构、控件与值在目标切换后不变')
    assert.deepEqual(view.calls, [], '目标切换不触发字段编辑')
  } finally { await view.dispose() }
})

test('Given disabled When 挂载 Then 所有控件不可编辑', async () => {
  const view = await mount()
  try {
    await view.render({ values: { main: 'demo.App', source: 'src/main.go', programArgs: ['a'], mode: 'fast', debug: false }, disabled: true })
    for (const id of ['main', 'source', 'programArgs', 'mode', 'debug']) {
      assert.equal(view.controlOf(id).disabled, true, `${id} 禁用`)
    }
  } finally { await view.dispose() }
})

test('Given 枚举值来自已删除选项 When 挂载 Then 以禁用项呈现原值,只能重选现存选项', async () => {
  const view = await mount()
  try {
    await view.render({ values: { mode: 'legacy' } })
    const node = view.controlOf('mode')
    assert.equal(node.value, 'legacy', '失效值仍显示')
    const stale = node.querySelector('option[value="legacy"]')
    assert.ok(stale !== null && stale.disabled === true, '失效选项禁用')
    await view.select(node, 'fast')
    assert.deepEqual(view.calls.at(-1), { mode: 'fast' })
  } finally { await view.dispose() }
})
