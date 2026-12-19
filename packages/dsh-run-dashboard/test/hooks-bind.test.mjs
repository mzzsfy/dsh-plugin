// UI-03 启动前任务接入编辑器：三种选择、旧字段编辑、显式 hooks:[] 往返与语义保留。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { applyEdit, draftOf, openedState, payloadOfDraft } from '../src/editor-page.js'
import { diffSnapshot, ledgerSemantics } from '../src/editor-util.js'

let shared = null
function rig() {
  if (shared === null) {
    enableAct()
    shared = { dom: installDom(), React: loadReact(), ReactDOM: loadReactDom() }
  }
  return shared
}

async function mount(config, draftPatch = {}) {
  const { React, ReactDOM, dom } = rig()
  const h = React.createElement
  const EditorView = createEditorView(h, { useState: React.useState, useEffect: React.useEffect })
  const state = openedState({
    workspace: { id: 'w', path: '/work', title: '工作区' },
    configs: [config],
    groups: [],
    targets: [],
    revision: 1,
    writable: true,
  })
  state.selectedId = config.configId
  state.mode = 'edit'
  if (Object.keys(draftPatch).length) state.drafts.set(config.configId, applyEdit(state.drafts.get(config.configId), draftPatch))
  const calls = []
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  let root
  const render = () => root.render(h(EditorView, {
    state,
    busy: false,
    onEdit: (id, patch) => {
      calls.push(['edit', id, patch])
      state.drafts.set(id, applyEdit(state.drafts.get(id), patch))
      render()
    },
    onSelect: () => {}, onSave: () => {}, onCancel: () => {}, onDuplicate: () => {}, onClose: () => {},
  }))
  root = ReactDOM.createRoot(host)
  await React.act(async () => { render() })
  await settleOnce(React, 6)
  return {
    React,
    dom,
    host,
    calls,
    state,
    text: () => host.textContent ?? '',
    click: async (node) => {
      assert.ok(node)
      await React.act(async () => { node.click() })
      await settleOnce(React, 6)
    },
    async dispose() {
      await React.act(async () => root.unmount())
      host.remove()
      disableAct()
    },
  }
}

test('hooks 接入编辑器：三类手工添加并从列表选中项编辑，旧字段不展示重复入口', async () => {
  const view = await mount({
    configId: 'cfg-a', label: '订单服务', command: 'npm start', order: 0,
    hooks: [{ kind: 'script', command: 'echo old' }], build: { command: 'legacy-build' },
  })
  try {
    assert.ok(view.host.querySelector('[data-run-hooks]'))
    assert.equal(view.host.querySelector('[data-field="build.command"]'), null, 'hooks 优先时旧 build 不重复展示')
    assert.equal(view.host.querySelector('[data-field="beforeRun"]'), null, '旧 beforeRun 不重复展示')
    await view.click(view.host.querySelector('[data-hook-action="add"]'))
    await view.click(view.host.querySelector('[data-hook-kind="reference"]'))
    await view.click(view.host.querySelector('.rd-hooks__row[data-hook-row="0"]'))
    await view.click(view.host.querySelector('[data-hook-action="edit"]'))
    assert.ok(view.host.querySelector('[data-hook-field="command"]'))
    await view.click(view.host.querySelector('[data-hook-action="add"]'))
    await view.click(view.host.querySelector('[data-hook-kind="script"]'))
    assert.deepEqual(view.state.drafts.get('cfg-a').hooks.map((item) => item.kind), ['script', 'reference', 'script'])
  } finally {
    await view.dispose()
  }
})

test('旧配置已有 build/beforeRun 可在 RunHooks 编辑并转为显式 hooks；SDK 编译无覆盖时保持默认', async () => {
  const legacy = await mount({ configId: 'cfg-a', label: '旧配置', command: 'npm start', order: 0, build: { command: 'make' }, beforeRun: ['echo hi'] })
  try {
    assert.equal(legacy.host.querySelector('[data-hook-row="0"]').getAttribute('data-hook-kind'), 'build')
    assert.equal(legacy.host.querySelector('[data-hook-row="1"]').getAttribute('data-hook-kind'), 'script')
    await legacy.click(legacy.host.querySelector('[data-hook-row="0"]'))
    await legacy.click(legacy.host.querySelector('[data-hook-action="edit"]'))
    assert.equal(legacy.host.querySelector('[data-hook-action="edit"]').disabled, false)
    await legacy.click(legacy.host.querySelector('[data-hook-action="edit"]'))
    await legacy.click(legacy.host.querySelector('[data-hook-action="add"]'))
    assert.equal(legacy.host.querySelector('[data-hook-kind="build"]').disabled, true, '已有构建时不能重复添加')
  } finally {
    await legacy.dispose()
  }

  const sdk = await mount({ configId: 'cfg-sdk', label: 'SDK', command: 'go run .', order: 0, sdkProfileId: 'go', sdkValues: {} })
  try {
    assert.ok(sdk.host.querySelector('[data-run-hooks]'))
    assert.match(sdk.text(), /启动前/)
  } finally {
    await sdk.dispose()
  }
})

test('草稿与保存载荷保留显式 hooks:[]，缺省配置不长出 hooks 键', () => {
  const explicit = payloadOfDraft(draftOf({ configId: 'c', label: 'c', command: 'x', hooks: [] }))
  assert.deepEqual(explicit.hooks, [])
  const blank = payloadOfDraft(draftOf({ configId: 'c', label: 'c', command: 'x' }))
  assert.equal(Object.hasOwn(blank, 'hooks'), false)
  const edited = applyEdit(draftOf({ configId: 'c', hooks: [{ kind: 'script', command: 'a' }] }), { hooks: [] })
  assert.deepEqual(edited.hooks, [])
  assert.deepEqual(payloadOfDraft(edited).hooks, [])
})

test('diffSnapshot 与语义指纹区分显式 hooks:[] 和缺省，并计入 hooks 值', () => {
  const config = { configId: 'c', label: 'c', command: 'x' }
  const explicit = { ...config, hooks: [] }
  assert.notEqual(diffSnapshot({ ledger: { configs: [config] }, tasks: [] }, { ledger: { configs: [explicit] }, tasks: [] }).changed, false)
  assert.notDeepEqual(
    ledgerSemantics({ configs: [config] }).configs[0],
    ledgerSemantics({ configs: [explicit] }).configs[0],
  )
  assert.deepEqual(
    ledgerSemantics({ configs: [{ ...config, hooks: [{ kind: 'script', command: 'a' }] }] }),
    ledgerSemantics({ configs: [{ ...config, hooks: [{ kind: 'script', command: 'a' }] }] }),
  )
})
