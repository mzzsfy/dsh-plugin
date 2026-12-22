// 远端项目文件映射的 DOM 回归。
// 真实 React + react-dom + jsdom 挂载 EditorView, 断言用户可见的折叠、预览、确认、
// 关闭、草稿保留与旧响应隔离。

import { after, test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { applyEdit, openedState } from '../src/editor-page.js'

let shared = null
let root = null

after(() => { shared?.dom.restore(); disableAct() })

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

async function mount() {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const EditorView = createEditorView(React.createElement, { useState: React.useState, useEffect: React.useEffect, useRef: React.useRef })
  const calls = []
  const handlers = {
    onEdit: (configId, patch) => calls.push(['edit', configId, patch]),
    onSelect: () => {},
    onSave: () => {},
    onCancel: () => {},
    onDuplicate: () => {},
    onClose: () => {},
  }
  let props = null
  const sync = async (state) => {
    props = {
      state,
      busy: false,
      ...handlers,
    }
    await React.act(async () => {
      instance.render(React.createElement(EditorView, props))
    })
    await settleOnce(React, 6)
  }
  const rerender = async (override = {}) => {
    await React.act(async () => {
      instance.render(React.createElement(EditorView, { ...props, ...override }))
    })
    await settleOnce(React, 6)
  }
  return {
    dom,
    React,
    container,
    calls,
    sync,
    rerender,
    el: selector => container.querySelector(selector),
    els: selector => [...container.querySelectorAll(selector)],
    text: () => container.textContent ?? '',
    async click(node) {
      await React.act(async () => node.click())
      await settleOnce(React, 6)
    },
    async type(node, value) {
      await React.act(async () => {
        const proto = node instanceof dom.window.HTMLTextAreaElement
          ? dom.window.HTMLTextAreaElement.prototype
          : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await settleOnce(React, 6)
    },
    async openMapping() {
      const details = this.el('[data-role="remote-source"]')
      assert.ok(details !== null, '存在远端来源折叠区')
      const summary = details.querySelector('summary')
      await this.click(summary)
      assert.equal(details.open, true, '折叠区已展开')
    },
    async dispose() {
      await unmount()
    },
  }
}

function makeState({ target = { targetId: 't-ssh', name: '商城主机', type: 'ssh', cwd: '/srv/shop' } } = {}) {
  const state = {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '工作区' },
      configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, targetId: target.targetId, options: { cwd: '/srv/shop' } }],
      groups: [],
      targets: [target],
      base: null,
      revision: 3,
      writable: true,
    }),
    selectedId: 'cfg-a',
    mode: 'edit',
  }
  return state
}

const previewResult = (paths) => ({
  ok: true,
  paths,
  bytes: 12 * 1024,
  destination: '远端独立副本',
  revision: 'revision-1',
})

test('远程映射: 默认展示不上传提示, 展开后才可选文件且不自动上传', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const requests = []
  const state = makeState()
  await view.sync(state)
  await view.rerender({ onProjectMapping: async (payload) => { requests.push(payload); return previewResult(payload.paths) } })
  assert.match(view.text(), /本地修改不会自动上传/)
  assert.equal(view.el('[data-role="project-mapping-paths"]'), null, '未展开时没有输入')
  await view.openMapping()
  assert.match(view.text(), /项目文件（相对路径，每行一个）/)
  assert.match(view.text(), /最多 128 个文件/)
  assert.match(view.text(), /8 MiB/)
  assert.match(view.text(), /每次启动仅上传一次到新副本/)
  assert.match(view.text(), /不覆盖已有项目/)
  assert.match(view.text(), /不随草稿撤销/)
  assert.equal(view.el('[data-role="project-mapping-paths"]').disabled, true, '启用前不能直接输入')
  await view.click(view.el('[data-role="project-mapping-enable"]'))
  const paths = view.el('[data-role="project-mapping-paths"]')
  assert.equal(paths.disabled, false)
  await view.type(paths, 'package.json\nsrc/index.js')
  assert.deepEqual(requests, [], '仅输入不会触发上传或预览')
  assert.deepEqual(state.drafts.get('cfg-a'), applyEdit(openedState({
    workspace: { id: 'w1', path: '/work/a', title: '工作区' },
    configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, targetId: 't-ssh', options: { cwd: '/srv/shop' } }],
    groups: [],
    targets: [{ targetId: 't-ssh', name: '商城主机', type: 'ssh', cwd: '/srv/shop' }],
    base: null,
    revision: 3,
    writable: true,
  }).drafts.get('cfg-a'), {}), '输入不修改配置草稿')
})

test('远程映射: 预览按服务端字节排序返回后仍可确认, 传回原 paths 与 revision', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const requests = []
  const state = makeState()
  const onProjectMapping = async (payload) => {
    requests.push(payload)
    if (payload.action === 'preview') return previewResult(['a.js', 'z.js'])
    return { ok: true }
  }
  await view.sync(state)
  await view.rerender({ onProjectMapping })
  await view.openMapping()
  await view.click(view.el('[data-role="project-mapping-enable"]'))
  await view.type(view.el('[data-role="project-mapping-paths"]'), 'z.js\na.js')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  assert.ok(view.el('[data-role="project-mapping-preview"]') !== null, '排序后的预览仍显示')
  await view.click(view.el('[data-role="project-mapping-confirm"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'confirm', paths: ['a.js', 'z.js'], revision: 'revision-1' })
})

test('远程映射: 预览后改输入失效, 重新检查后确认传回原 paths 与 revision', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const requests = []
  const state = makeState()
  const onProjectMapping = async (payload) => {
    requests.push(payload)
    if (payload.action === 'preview') return previewResult(payload.paths)
    return { ok: true }
  }
  await view.sync(state)
  await view.rerender({ onProjectMapping })
  await view.openMapping()
  await view.click(view.el('[data-role="project-mapping-enable"]'))
  await view.type(view.el('[data-role="project-mapping-paths"]'), 'package.json\nsrc/index.js')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'preview', paths: ['package.json', 'src/index.js'] })
  assert.ok(view.el('[data-role="project-mapping-preview"]') !== null, '有预览')
  assert.match(view.text(), /12\.0 KiB/)
  assert.match(view.text(), /远端独立副本/)
  const paths = view.el('[data-role="project-mapping-paths"]')
  await view.type(paths, 'package.json\nsrc/index.js\nREADME.md')
  assert.equal(view.el('[data-role="project-mapping-preview"]'), null, '改动后预览立即失效')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'preview', paths: ['package.json', 'src/index.js', 'README.md'] })
  await view.click(view.el('[data-role="project-mapping-confirm"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'confirm', paths: ['package.json', 'src/index.js', 'README.md'], revision: 'revision-1' })
})

test('远程映射: 已启用可修改或关闭, 成功写入后刷新目录且草稿不变', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const requests = []
  let refreshes = 0
  const state = makeState({
    target: { targetId: 't-ssh', name: '商城主机', type: 'ssh', cwd: '/srv/shop', projectMapping: { paths: ['package.json'] } },
  })
  const before = structuredClone(state.drafts.get('cfg-a'))
  const onProjectMapping = async (payload) => {
    requests.push(payload)
    if (payload.action === 'preview') return previewResult(payload.paths)
    return { ok: true }
  }
  await view.sync(state)
  await view.rerender({ onProjectMapping, onRefreshCatalog: async () => { refreshes += 1 } })
  await view.openMapping()
  assert.match(view.text(), /已启用 1 个文件/)
  await view.click(view.el('[data-role="project-mapping-edit"]'))
  assert.equal(view.el('[data-role="project-mapping-paths"]').value, 'package.json')
  await view.type(view.el('[data-role="project-mapping-paths"]'), 'package.json\nsrc/index.js')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  assert.equal(view.el('[data-role="project-mapping-disable"]'), null, '修改状态先预览或取消')
  await view.click(view.el('[data-role="project-mapping-cancel"]'))
  assert.match(view.text(), /已启用 1 个文件/)
  await view.click(view.el('[data-role="project-mapping-disable"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'disable' })
  assert.equal(refreshes, 1, '关闭成功后刷新目录')
  assert.deepEqual(state.drafts.get('cfg-a'), before, '关闭不改草稿')
  state.targets[0] = { targetId: 't-ssh', name: '商城主机', type: 'ssh', cwd: '/srv/shop', projectMapping: { paths: ['package.json'] } }
  await view.rerender({ state, onProjectMapping, onRefreshCatalog: async () => { refreshes += 1 } })
  await view.click(view.el('[data-role="project-mapping-edit"]'))
  await view.type(view.el('[data-role="project-mapping-paths"]'), 'package.json\nsrc/index.js')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  await view.click(view.el('[data-role="project-mapping-confirm"]'))
  assert.deepEqual(requests.at(-1), { targetId: 't-ssh', cwd: '/srv/shop', action: 'confirm', paths: ['package.json', 'src/index.js'], revision: 'revision-1' })
  assert.equal(refreshes, 2, '修改成功后刷新目录')
  assert.deepEqual(state.drafts.get('cfg-a'), before, '修改映射不改配置草稿')
})

test('远程映射: 目标切换后旧预览和旧响应不串入', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const state = makeState()
  const requests = []
  let release
  const onProjectMapping = async (payload) => {
    requests.push(payload)
    if (payload.action === 'preview') return new Promise(resolve => { release = () => resolve(previewResult(payload.paths)) })
    return { ok: true }
  }
  await view.sync(state)
  await view.rerender({ onProjectMapping })
  await view.openMapping()
  await view.click(view.el('[data-role="project-mapping-enable"]'))
  await view.type(view.el('[data-role="project-mapping-paths"]'), 'package.json')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  await view.sync(makeState({
    target: { targetId: 't-docker', name: '商城容器', type: 'docker-remote', cwd: '/app' },
  }))
  release()
  await settleOnce(view.React, 4)
  assert.equal(view.el('[data-role="project-mapping-preview"]'), null, '旧预览不会出现在新目标')
  assert.equal(view.text().includes('package.json'), false, '旧输入已清理')
})

test('远程映射: 非法输入本地拦截, 不请求预览', async t => {
  const view = await mount()
  t.after(() => view.dispose())
  const requests = []
  await view.sync(makeState())
  await view.rerender({ onProjectMapping: async (payload) => { requests.push(payload); return previewResult(payload.paths) } })
  await view.openMapping()
  await view.click(view.el('[data-role="project-mapping-enable"]'))
  await view.type(view.el('[data-role="project-mapping-paths"]'), '/abs/file')
  await view.click(view.el('[data-role="project-mapping-preview-action"]'))
  assert.deepEqual(requests, [])
  assert.match(view.text(), /相对文件路径/)
})
