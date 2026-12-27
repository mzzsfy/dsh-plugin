// 冲突轮次与「重新加载」二次确认(r24 L227、L228-230):
//   1. 第一次冲突给 reload+overwrite;选覆盖(记一轮)后再次冲突只给 reload
//   2. 重新加载第一次点击只弹确认:取消不调 onReload,确认才调
//   3. 目标配置被别处删除时保存返回 not-found:横幅给「另存为新配置」
// 用真实 React + react-dom + jsdom 挂载 EditorView,断言渲染出的按钮与回调。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { SAVE_ACTION, openedState } from '../src/editor-page.js'
import { applySaveFailure, applyOverwriteConflict, bannerOf, reviewConflictForOverwrite, submitOverwrite } from '../src/client-editor.js'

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
    async render(state) {
      const props = { state, busy: false, ...handlers }
      await React.act(async () => {
        instance.render(React.createElement(EditorView, props))
      })
      await settleOnce(React, 6)
    },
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

const stateOf = (patch = {}) => ({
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
})

const conflictFailure = () => ({
  kind: 'conflict',
  locked: false,
  diff: { files: ['tasks.json'] },
  restoredCount: 0,
  protectedLabels: [],
  syntaxError: false,
})

test('冲突轮次:第一次冲突给两个出口,选一次覆盖后再冲突只剩重新加载', async () => {
  const view = await mountEditor()
  try {
    const { state } = await reviewConflictForOverwrite({
      state: stateOf({ saveError: conflictFailure() }), action: SAVE_ACTION.UPDATE,
      request: async () => ({ ok: true, changed: true, ledger: { configs: [] }, tasks: [] }),
    })
    assert.deepEqual(bannerOf(state).actions, ['reload', 'overwrite'], '第一次冲突两个出口都给')
    await view.render(state)
    assert.deepEqual(view.els('.rd-editor__banner-action').map((node) => node.getAttribute('data-action')), ['reload', 'overwrite'])

    const again = applyOverwriteConflict(state, conflictFailure())
    assert.deepEqual(bannerOf(again).actions, ['reload'], '之后只给重新加载')
    await view.render(again)
    assert.deepEqual(view.els('.rd-editor__banner-action').map((node) => node.getAttribute('data-action')), ['reload'])
    assert.equal(view.els('.rd-editor__banner-action').some((node) => node.getAttribute('data-action') === 'overwrite'), false, '覆盖出口消失')
  } finally {
    await view.dispose()
  }
})

test('重新加载二次确认:取消不调 onReload,确认才调', async () => {
  const view = await mountEditor()
  try {
    const state = stateOf({
      banner: { kind: 'conflict', actions: ['reload', 'overwrite'] },
      saveError: conflictFailure(),
    })
    await view.render(state)
    // 第一次点「重新加载」:只弹确认,不调 onReload
    await view.click(view.el('.rd-editor__banner-action--reload'))
    assert.equal(view.el('[data-banner-confirm="reload"]') !== null, true, '确认条出现')
    assert.match(view.text(), /确认重新加载？将丢弃未保存的修改/)
    assert.deepEqual(view.calls.filter((call) => call[0] === 'reload'), [], '未确认前不调 onReload')

    // 点取消:确认条收起,onReload 一次都没调
    await view.click(view.el('.rd-editor-reload-cancel'))
    assert.equal(view.el('[data-banner-confirm="reload"]'), null, '取消后确认条收起')
    assert.deepEqual(view.calls.filter((call) => call[0] === 'reload'), [], '取消不调 onReload')

    // 再点「重新加载」并确认:这才调 onReload
    await view.click(view.el('.rd-editor__banner-action--reload'))
    await view.click(view.el('.rd-editor-reload-confirm'))
    assert.deepEqual(view.calls.filter((call) => call[0] === 'reload'), [['reload']], '确认后才调 onReload')
  } finally {
    await view.dispose()
  }
})

test('保存失败:目标配置被别处删除时给「另存为新配置」', async () => {
  const view = await mountEditor()
  try {
    await view.render(stateOf({
      saveError: applySaveFailure(stateOf({}), { kind: 'not-found', locked: false, text: '保存失败：配置已被删除', actions: ['save-as'] }).saveError,
    }))
    const banner = view.el('[data-banner="not-found"]')
    assert.ok(banner !== null, 'not-found 横幅出现')
    const actions = view.els('.rd-editor__banner-action')
    assert.deepEqual(actions.map((node) => node.textContent), ['另存为新配置'])
    await view.click(actions[0])
    assert.deepEqual(view.calls.at(-1), ['save', SAVE_ACTION.SAVE_AS], '另存为新配置走 onSave(SAVE_AS)')
  } finally {
    await view.dispose()
  }
})

test('保存失败状态机:撞名被拦下时轮次清零,冲突时轮次保留', () => {
  // 撞名(label 的字段错误):没有写盘,也不算外部修改放弃,轮次清零
  const after = applySaveFailure(stateOf({ conflict: { rounds: 2 } }), {
    kind: 'field',
    parameter: 'label',
    reason: 'empty',
    locked: false,
  })
  assert.equal(after.conflict.rounds, 0, '撞名被拦时清零')
  // 冲突:轮次保留,横幅出口按轮次算
  const kept = applySaveFailure(stateOf({ conflict: { rounds: 1 } }), conflictFailure())
  assert.equal(kept.conflict.rounds, 1, '冲突时轮次保留')
})

test('覆盖基准:复核只供同一草稿显式覆盖，保留原编辑基准和认领任务名', async () => {
  const requestWith = (recheck) => async (path) => {
    assert.equal(path, '/editor/recheck', '覆盖前先重读磁盘')
    return recheck
  }
  const original = stateOf({ saveError: conflictFailure(), base: { ledger: { configs: [] }, tasks: [] } })
  const reviewed = { ledger: { version: 1, configs: [] }, tasks: [{ label: 'B' }], managedTaskLabels: ['B'] }
  const changed = await reviewConflictForOverwrite({
    state: original, action: SAVE_ACTION.UPDATE,
    request: requestWith({ ok: true, changed: true, ...reviewed, revision: 4 }),
  })
  assert.equal(changed.ok, true)
  assert.deepEqual(changed.state.base, original.base)
  assert.equal(changed.state.revision, original.revision)
  const writes = []
  const request = async (path, init) => { writes.push([path, JSON.parse(init.body)]); return { ok: true } }
  await submitOverwrite({ state: { ...changed.state, selectedId: 'other' }, request })
  assert.equal(writes.length, 0)
  await submitOverwrite({ state: changed.state, request })
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], '/editor/save')
  assert.deepEqual(writes[0][1].base, reviewed)

  // 重读失败:不进入覆盖
  const failed = await reviewConflictForOverwrite({
    state: original, action: SAVE_ACTION.UPDATE,
    request: requestWith({ ok: false, code: 'config/corrupted', reason: 'tasks-changed' }),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'config/corrupted')
})
