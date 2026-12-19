// 新建入口的草稿契约:空态与工具栏新建都必须带着一条可保存的空白草稿。
//
// 之前 openedState 只给已有配置建草稿,新建入口 selectedId 为 null,
// submitSave 取不到草稿一律回 label/empty——空态和工具栏新建根本存不下去。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { openConfigEditor, submitSave } from '../src/client-editor.js'
import { NEW_DRAFT_KEY, SAVE_ACTION, applyEdit, closedEditorPlan, openedState } from '../src/editor-page.js'

const editorPayload = (configs) => ({
  ok: true,
  workspace: '/work/a',
  base: null,
  revision: 11,
  configs,
  groups: [],
  targets: [],
  sdks: [],
  writable: true,
})

function recordingRequest(handlers) {
  const calls = []
  const request = async (path, init = {}) => {
    calls.push({ path, init, body: init.body === undefined ? null : JSON.parse(init.body) })
    const handler = handlers[path]
    return handler === undefined ? { ok: true } : handler(init)
  }
  return { request, calls }
}

test('编辑器新建:空态入口带空白草稿,填完就能保存', async () => {
  const { request, calls } = recordingRequest({
    '/editor': () => editorPayload([]),
    '/editor/save': () => ({ ok: true, configId: 'cfg-new', revision: 12, base: null }),
  })
  const opened = await openConfigEditor({ entry: 'empty-state', request })
  assert.equal(opened.ok, true)
  assert.equal(opened.state.mode, 'create', '空态是新建模式')
  assert.equal(opened.state.selectedId, NEW_DRAFT_KEY, '默认选中那条空白草稿')
  const draft = opened.state.drafts.get(opened.state.selectedId)
  assert.ok(draft !== undefined, '新建必须有草稿,否则保存必被拒')
  assert.equal(draft.configId, null, '落盘前没有身份')

  opened.state.drafts.set(NEW_DRAFT_KEY, applyEdit(draft, { label: '新配置', command: 'node' }))
  const saved = await submitSave({ state: opened.state, request, action: SAVE_ACTION.CREATE })
  assert.equal(saved.ok, true, '填完草稿要能保存')
  const save = calls.find((call) => call.path === '/editor/save')
  assert.equal(save.body.mode, 'create')
  assert.equal(save.body.configuration.label, '新配置')
})

test('编辑器新建:工具栏入口在已有配置之上新建,原配置草稿不受影响', async () => {
  const existing = { configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }
  const { request } = recordingRequest({
    '/editor': () => editorPayload([existing]),
    '/editor/save': () => ({ ok: true, configId: 'cfg-b', revision: 13, base: null }),
  })
  const opened = await openConfigEditor({ entry: 'toolbar', request })
  assert.equal(opened.state.mode, 'create')
  assert.ok(opened.state.drafts.has('cfg-a'), '已有配置的草稿仍在')
  assert.equal(opened.state.selectedId, NEW_DRAFT_KEY, '新建选中的是空白草稿,不是已有配置')
  const blank = opened.state.drafts.get(NEW_DRAFT_KEY)
  assert.equal(blank.label, '')
  assert.equal(blank.order, null, '顺序由服务端算,面板不猜')

  opened.state.drafts.set(NEW_DRAFT_KEY, applyEdit(blank, { label: '第二条', command: 'node' }))
  const saved = await submitSave({ state: opened.state, request, action: SAVE_ACTION.CREATE })
  assert.equal(saved.ok, true)
})

test('编辑器打开:顶部运行配置沿用那条配置的草稿,不建空白草稿', async () => {
  const existing = { configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }
  const { request } = recordingRequest({ '/editor': () => editorPayload([existing]) })
  const opened = await openConfigEditor({ entry: 'manage', configId: 'cfg-a', request })
  assert.equal(opened.state.mode, 'edit')
  assert.equal(opened.state.selectedId, 'cfg-a')
  assert.equal(opened.state.drafts.has(NEW_DRAFT_KEY), false, '编辑入口不塞空白草稿')
})

test('编辑器草稿:空白草稿的 order 缺省为 null,不凭空造 0', () => {
  const state = openedState({ configs: [] }, { mode: 'create' })
  assert.equal(state.drafts.get(NEW_DRAFT_KEY).order, null)
})

// 关闭编辑器只做第 2、3 步,且只读打开时绑定的工作区(宿主切换期间也不改读另一个)
test('编辑器关闭:只重读绑定工作区,宿主切走也不改读当前会话', () => {
  const bound = { id: 'ws-a', path: '/work/a', title: 'A' }
  const other = { id: 'ws-b', path: '/work/b', title: 'B' }
  const plain = closedEditorPlan({ workspace: bound })
  assert.deepEqual(plain.steps, [2, 3])
  assert.equal(plain.read, true)
  assert.equal(plain.workspace, bound)
  assert.equal(plain.notice, null)

  // 宿主会话已切到 B:关闭时仍读 A,并给切换提示
  const switched = closedEditorPlan({ workspace: bound, hostWorkspace: other, loadedWorkspace: bound })
  assert.equal(switched.workspace, bound, '读的是打开时绑定的那个')
  assert.deepEqual(switched.steps, [2, 3])
  assert.match(switched.notice ?? '', /切换/)
})

test('编辑器关闭:绑定目录不可访问时不发工作区文件读取', () => {
  const bound = { id: 'ws-a', path: '/work/a', title: 'A' }
  const other = { id: 'ws-b', path: '/work/b', title: 'B' }
  const plan = closedEditorPlan({ workspace: bound, reachable: false, hostWorkspace: other, loadedWorkspace: bound })
  assert.equal(plan.read, false, '不发读取')
  assert.deepEqual(plan.steps, [], '第 2、3 步都不执行')
  assert.equal(plan.unreachable, true)
  assert.equal(plan.workspace, bound, '仍记着绑定的是谁')
  assert.match(plan.notice ?? '', /切换/, '切换提示保留')
})
