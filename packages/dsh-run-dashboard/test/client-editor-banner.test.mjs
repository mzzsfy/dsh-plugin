// 配置编辑器的横幅:保存失败与外部修改的文案、出口(r24 L119、L227-L234)。
//
// 真实 React + react-dom + jsdom 挂载 src/client-editor-view.js 的 EditorView,
// 断言的是渲染出来的横幅文本与按钮,以及点了按钮之后回调收到的动作。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { SAVE_ACTION, openedState } from '../src/editor-page.js'

let shared = null
let root = null

function domRig() {
  if (shared === null) {
    enableAct()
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

// 挂起 EditorView:手势回调全部记到 calls 里,整棵树由 props 驱动(与 client.js 一样)
async function mountEditor() {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const EditorView = createEditorView(React.createElement, { useState: React.useState, useEffect: React.useEffect })
  const calls = []
  const handlers = {
    onEdit: (configId, patch) => calls.push(['edit', configId, patch]),
    onSelect: (configId) => calls.push(['select', configId]),
    onSave: (action) => calls.push(['save', action]),
    onCancel: () => calls.push(['cancel']),
    onDuplicate: (configId) => calls.push(['duplicate', configId]),
    onClose: () => calls.push(['close']),
    onReload: () => calls.push(['reload']),
    onOverwrite: () => calls.push(['overwrite']),
    onReselect: () => calls.push(['reselect']),
  }
  return {
    dom,
    React,
    container,
    calls,
    handlers,
    async render(state, override = {}) {
      const props = { state, busy: false, onEdit: handlers.onEdit, onSelect: handlers.onSelect, onSave: handlers.onSave, onCancel: handlers.onCancel, onDuplicate: handlers.onDuplicate, onClose: handlers.onClose, onReload: handlers.onReload, onOverwrite: handlers.onOverwrite, onReselect: handlers.onReselect, ...override }
      // override 里显式写 undefined 就是「这个动作没注入」
      for (const [key, value] of Object.entries(override)) {
        if (value === undefined) delete props[key]
      }
      await React.act(async () => {
        instance.render(React.createElement(EditorView, props))
      })
      await settleOnce(React, 6)
    },
    // 文本与选择器都查 jsdom 文档:React 真正渲染进去的那棵 DOM
    text: () => container.textContent ?? '',
    el: (selector) => container.querySelector(selector),
    els: (selector) => [...container.querySelectorAll(selector)],
    async click(node) {
      await React.act(async () => {
        node.click()
      })
      await settleOnce(React, 6)
    },
    async dispose() {
      await unmount()
    },
  }
}

// 一个打开的编辑器状态:一条配置 + 一个选中项
function baseState(patch = {}) {
  return {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '工作区' },
      configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }],
      base: null,
      revision: 3,
      writable: true,
    }),
    selectedId: 'cfg-a',
    mode: 'edit',
    ...patch,
  }
}

test('ACC-WS-28 只读时保存与失败横幅另存均置灰，恢复可写后可另存', async t => {
  const view = await mountEditor()
  t.after(() => view.dispose())
  const saveError = { kind: 'not-found', locked: false, text: '配置已被删除', actions: ['save-as'] }
  await view.render(baseState({ readOnly: true, saveError }))
  for (const selector of ['.rd-editor-save', '[data-action="save-as"]']) {
    const button = view.el(selector)
    assert.equal(button.disabled, true)
    await view.click(button)
  }
  assert.deepEqual(view.calls, [])
  await view.render(baseState({ readOnly: false, saveError }))
  await view.click(view.el('[data-action="save-as"]'))
  assert.deepEqual(view.calls, [['save', SAVE_ACTION.SAVE_AS]])
})

test('编辑器:保存失败时横幅给出具体文案与出口,不再只写一句「保存失败」', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState({ saveError: { kind: 'not-found', locked: false, text: '保存失败：配置已被删除', actions: ['save-as'] } }))
    const banner = view.el('[data-banner="not-found"]')
    assert.ok(banner !== null, '失败横幅挂出来了')
    assert.equal(banner.getAttribute('data-banner'), 'not-found')
    assert.match(view.text(), /保存失败：配置已被删除/, '横幅文案取 saveError.text')
    // r24:not-found 的唯一出口是另存为新配置;底栏不再重复放一个入口
    const actions = view.els('.rd-editor__banner-action')
    assert.deepEqual(actions.map((node) => node.textContent), ['另存为新配置'])
    assert.equal(view.els('.rd-editor__foot .rd-button').map((node) => node.textContent).includes('另存为新配置'), false, '底栏没有第二个另存为入口')
    await view.click(actions[0])
    assert.deepEqual(view.calls.at(-1), ['save', SAVE_ACTION.SAVE_AS], '另存为新配置走 onSave(SAVE_AS)')
  } finally {
    await view.dispose()
  }
})

test('编辑器:字段级错误落在字段上,不另挂横幅', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState({ saveError: { kind: 'field', parameter: 'label', reason: 'empty', locked: false } }))
    assert.equal(view.el('[data-banner]'), null, '字段错误没有横幅')
    assert.ok(view.el('.rd-editor__field--invalid') !== null, '出错字段标红')
    assert.match(view.text(), /不能为空/)
  } finally {
    await view.dispose()
  }
})

test('编辑器:冲突横幅带「重新加载」与「覆盖」两个出口,点了各自回调', async () => {
  const view = await mountEditor()
  try {
    const state = baseState({
      // 打开期间磁盘变了:横幅来自状态里的 banner,动作清单由冲突计数定
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
      saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json'] }, restoredCount: 0, protectedLabels: [], syntaxError: false },
    })
    await view.render(state)
    const banner = view.el('[data-banner="conflict"]')
    assert.ok(banner !== null, '冲突横幅挂出来了')
    assert.match(view.text(), /配置文件已被外部修改/, '横幅写明冲突')
    // r24 L119:逐条列出覆盖的后果
    assert.match(view.text(), /覆盖将丢弃打开编辑器之后对 DSH 任务和运行配置的全部外部改动/)
    assert.match(view.text(), /包括 Agent 的保存/)
    assert.match(view.text(), /涉及的文件：tasks\.json/, '列出涉及的文件')
    const actions = view.els('.rd-editor__banner-action')
    assert.deepEqual(actions.map((node) => node.textContent), ['重新加载', '覆盖'], '两个出口按这个顺序')
    assert.equal(actions[0].getAttribute('data-action'), 'reload')
    assert.equal(actions[0].disabled, false, '重新加载可点')
    assert.equal(actions[1].getAttribute('data-action'), 'overwrite')
    assert.equal(actions[1].disabled, false, '覆盖可点')
    // r24 L227:重新加载要二次确认——第一次点击只弹确认,不触达 onReload
    await view.click(actions[0])
    assert.deepEqual(view.calls.filter((call) => call[0] === 'reload'), [], '未确认前不调 onReload')
    const confirm = view.el('[data-banner-confirm="reload"]')
    assert.ok(confirm !== null, '确认条挂出来了')
    assert.match(view.text(), /确认重新加载？将丢弃未保存的修改/)
    await view.click(view.el('.rd-editor-reload-confirm'))
    assert.deepEqual(view.calls.filter((call) => call[0] === 'reload'), [['reload']], '确认后才调 onReload')
    await view.click(view.els('.rd-editor__banner-action')[1])
    assert.deepEqual(view.calls.at(-1), ['overwrite'], '覆盖走 onOverwrite')
  } finally {
    await view.dispose()
  }
})

test('编辑器:覆盖的后果按 r24 逐条写,恢复数与占用名都写出', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState({
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
      saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json', 'dsh-tasks.json'] }, restoredCount: 2, protectedLabels: ['我的任务'], syntaxError: false },
    }))
    const text = view.text()
    assert.match(text, /覆盖将丢弃打开编辑器之后对 DSH 任务和运行配置的全部外部改动,恢复 2 个被删除的任务,包括 Agent 的保存/, '恢复数写进后果')
    assert.match(text, /涉及的文件：tasks\.json、dsh-tasks\.json/)
    assert.match(text, /以下任务名已被用户任务占用，不会被替换：我的任务/)
  } finally {
    await view.dispose()
  }
})

test('编辑器:第二次冲突之后横幅只剩「重新加载」,没有覆盖出口', async () => {
  const view = await mountEditor()
  try {
    // 轮次由 state.conflict 定:两轮已满,横幅只剩重新加载(不再看 banner.actions)
    await view.render(baseState({
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
      conflict: { rounds: 2 },
      saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json'] }, restoredCount: 0 },
    }))
    const actions = view.els('.rd-editor__banner-action')
    assert.deepEqual(actions.map((node) => node.getAttribute('data-action')), ['reload'], '只留重新加载')
  } finally {
    await view.dispose()
  }
})

test('编辑器:任务文件有语法错误时冲突文案换成语法错误那一句', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState({
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
      saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json'] }, syntaxError: true, restoredCount: 0 },
    }))
    assert.match(view.text(), /磁盘文件当前有语法错误,覆盖将丢弃打开编辑器之后对它的全部外部改动,包括期间新增的用户任务/)
  } finally {
    await view.dispose()
  }
})

test('编辑器:冲突横幅里选中项被改过时多一句提示', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState({
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'], highlightSelected: true },
      saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json'] } },
    }))
    assert.match(view.text(), /你在编辑器里还有未保存的改动,重新加载会丢掉它,覆盖会丢掉刚才那一次保存/)
  } finally {
    await view.dispose()
  }
})

test('编辑器:覆盖动作没有注入时按钮置灰并写明原因,编辑器不崩', async () => {
  const view = await mountEditor()
  try {
    await view.render(
      baseState({
        banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
        saveError: { kind: 'conflict', locked: false, diff: { files: ['tasks.json'] } },
      }),
      { onOverwrite: undefined, onReload: undefined },
    )
    const actions = view.els('.rd-editor__banner-action')
    assert.equal(actions[0].disabled, true, '重新加载未接线时置灰')
    assert.equal(actions[0].getAttribute('title'), '这个动作还没有接通')
    assert.equal(actions[1].disabled, true, '覆盖未接线时置灰')
    assert.equal(actions[1].getAttribute('title'), '这个动作还没有接通')
    // 底栏的保存、取消、复制仍在,没被未接线的出口连累
    await view.click(view.els('.rd-editor__foot .rd-button')[0])
    assert.deepEqual(view.calls.at(-1), ['save', SAVE_ACTION.UPDATE], '底栏保存照常可用')
  } finally {
    await view.dispose()
  }
})

test('编辑器:configId 占用这类字段错误不挂横幅', async () => {
  const view = await mountEditor()
  try {
    const state = baseState()
    state.saveError = { kind: 'field', parameter: 'configId', reason: 'duplicate-config-id', locked: false }
    await view.render(state)
    // 字段错误不是横幅:横幅只在 conflict/not-found/corrupted/internal 这些整次保存失败时出现
    assert.equal(view.el('[data-banner]'), null, '字段级错误没有横幅')
    assert.equal(view.els('.rd-editor__banner-action').length, 0, '没有横幅按钮')
  } finally {
    await view.dispose()
  }
})

test('编辑器:没有任何失败时不挂横幅;保存成功路径下底栏按钮齐全', async () => {
  const view = await mountEditor()
  try {
    await view.render(baseState())
    assert.equal(view.el('[data-banner]'), null, '没有横幅')
    const labels = view.els('.rd-editor__foot .rd-button').map((node) => node.textContent)
    assert.deepEqual(labels, ['保存', '取消', '复制'], '底栏固定这三个')
    await view.click(view.els('.rd-editor__foot .rd-button')[0])
    assert.deepEqual(view.calls.at(-1), ['save', SAVE_ACTION.UPDATE], '编辑已有配置走修改已有')
  } finally {
    await view.dispose()
  }
})
