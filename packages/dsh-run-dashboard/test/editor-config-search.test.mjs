// 运行配置编辑器左栏搜索:过滤当前草稿列表,不改变草稿与选中,筛选时停止拖拽。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { openedState } from '../src/editor-page.js'
import { createEditorView } from '../src/client-editor-view.js'
import { enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const CONFIGS = [
  { configId: 'c-web', label: '前端 Web', command: 'npm', args: ['run', 'web'], options: { cwd: 'apps/web' }, order: 1000 },
  { configId: 'c-api', label: 'API 服务', command: 'node', args: ['server.js'], options: { cwd: 'apps/api' }, order: 2000 },
  { configId: 'c-doc', label: '文档站', command: 'vitepress', args: ['dev'], order: 3000 },
]

const mountEditor = async () => {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  const EditorView = createEditorView(React.createElement, { useState: React.useState, useEffect: React.useEffect })
  const selected = []
  const edits = []
  const sync = () => settleOnce(React, 6)
  const render = async (patch = {}) => {
    const state = {
      ...openedState({
        workspace: { id: 'w1', path: '/work/a', title: '工作区' },
        configs: CONFIGS,
        groups: [],
        targets: [],
        sdks: [],
        base: null,
        revision: 1,
        writable: true,
      }, { mode: 'edit' }),
      selectedId: 'c-api',
      mode: 'edit',
      ...patch,
    }
    await React.act(async () => {
      instance.render(React.createElement(EditorView, {
        state,
        busy: false,
        onEdit: (id, patch) => edits.push([id, patch]),
        onSelect: (id) => selected.push(id),
        onSave: () => {},
        onCancel: () => {},
        onDuplicate: () => {},
        onClose: () => {},
      }))
    })
    await sync()
    return state
  }
  const input = () => container.querySelector('[data-role="editor-config-filter"]')
  const rows = () => [...container.querySelectorAll('.rd-editor__row')]
  const typeInto = async (value) => {
    const node = input()
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set
      setter?.call(node, value)
      node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await sync()
  }
  const keyDown = async (node, key) => {
    const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await React.act(async () => node.dispatchEvent(event))
    await sync()
    return event
  }
  const click = async (node) => {
    await React.act(async () => node.click())
    await sync()
  }
  return {
    React, dom, container, render, input, rows, typeInto, keyDown, click, selected, edits,
    dispose: async () => {
      await React.act(async () => instance.unmount())
      container.remove()
    },
  }
}

test('编辑器左栏搜索:按名称、命令、参数与目录过滤,清空后恢复全部配置', async () => {
  const view = await mountEditor()
  try {
    await view.render()
    assert.ok(view.input(), '多条配置时显示搜索框')
    assert.deepEqual(view.rows().map((node) => node.textContent), ['前端 Web', 'API 服务', '文档站'])

    for (const [query, expected] of [
      ['API 服务', ['API 服务']],
      ['server.js', ['API 服务']],
      ['apps/web', ['前端 Web']],
      ['api server.js', ['API 服务']],
    ]) {
      await view.typeInto(query)
      assert.deepEqual(view.rows().map((node) => node.textContent), expected, `查询: ${query}`)
    }

    await view.typeInto('不存在的配置')
    assert.deepEqual(view.rows(), [])
    assert.match(view.container.querySelector('[data-role="editor-config-search-empty"]')?.textContent ?? '', /没有匹配的运行配置/)
    await view.click(view.container.querySelector('[data-role="editor-config-filter-reset"]'))
    assert.equal(view.input().value, '')
    assert.equal(view.rows().length, 3)
    assert.deepEqual(view.selected, [], '过滤不触发切换草稿')
    assert.deepEqual(view.edits, [], '过滤不修改任何草稿')
  } finally {
    await view.dispose()
  }
})

test('编辑器左栏搜索:筛选时行不可拖动,清除按钮也能恢复', async () => {
  const view = await mountEditor()
  try {
    await view.render()
    assert.ok(view.rows().every((node) => node.getAttribute('draggable') === 'true'))
    await view.typeInto('server.js')
    assert.equal(view.rows().length, 1)
    assert.equal(view.rows()[0].getAttribute('draggable'), 'false', '搜索时禁用拖拽排序')
    await view.click(view.container.querySelector('[data-role="editor-config-filter-clear"]'))
    assert.equal(view.input().value, '')
    assert.ok(view.rows().every((node) => node.getAttribute('draggable') === 'true'))
  } finally {
    await view.dispose()
  }
})

test('编辑器左栏搜索:Esc 先清空或失焦,不触发未保存关闭确认', async () => {
  const view = await mountEditor()
  try {
    await view.render({ dirty: true })
    await view.typeInto('server.js')
    const composing = new view.dom.window.KeyboardEvent('keydown', {
      key: 'Escape', isComposing: true, bubbles: true, cancelable: true,
    })
    await view.React.act(async () => view.input().dispatchEvent(composing))
    await settleOnce(view.React, 6)
    assert.equal(view.input().value, 'server.js', '输入法组合期间的 Esc 不清空搜索')

    const first = await view.keyDown(view.input(), 'Escape')
    assert.equal(first.defaultPrevented, true)
    assert.equal(view.input().value, '')
    assert.equal(view.container.querySelector('[data-banner-confirm="close"]'), null)

    const second = await view.keyDown(view.input(), 'Escape')
    assert.equal(second.defaultPrevented, true)
    assert.notEqual(view.dom.document.activeElement, view.input(), '空查询时 Esc 让输入框失焦')
    assert.equal(view.container.querySelector('[data-banner-confirm="close"]'), null)

    await view.keyDown(view.container, 'Escape')
    assert.ok(view.container.querySelector('[data-banner-confirm="close"]'), '离开输入框后的 Esc 才走关闭确认')
  } finally {
    await view.dispose()
  }
})
