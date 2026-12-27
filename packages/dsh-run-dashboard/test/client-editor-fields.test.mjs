// 配置编辑器的自动填充与目标联动(r24 L83、L265、L699、L706):
//   1. placeholder 是输入提示,不是默认值:不写盘、不改草稿、手输不受限
//   2. 目标字段按状态取文案:设置损坏 > 占位/已删(重选) > 空列表 > 常规
//   3. 目标是 select 严格限选:选项只含现存目标,value 是写入草稿的 targetId,
//      草稿里的失效旧值以禁用选项呈现,只能重选现存目标
//   4. 真实 React + jsdom 挂载 EditorView:手势按父层改 state 的受控路径驱动
//
// 纯逻辑段不碰 DOM;渲染段用 helpers/real-dom.mjs 的真实 React。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { FIELDS_OF_SECTION } from '../src/editor-page.js'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { FIELD_PLACEHOLDER, TARGET_PLACEHOLDER, openConfigEditor, placeholderOf, targetSuggestionsOf } from '../src/client-editor.js'
import { openedState, applyEdit, payloadOfDraft, draftOf } from '../src/editor-page.js'

// ---------- placeholder:提示,不是值 ----------

test('placeholder:各编辑字段给出建议文案,未知字段返回 null', () => {
  assert.equal(FIELD_PLACEHOLDER.label, '如 dev-server')
  assert.equal(placeholderOf('label'), '如 dev-server')
  assert.equal(placeholderOf('command'), FIELD_PLACEHOLDER.command)
  assert.match(placeholderOf('args'), /空格.*双引号/)
  assert.equal(placeholderOf('options.cwd'), '留空用工作区根')
  assert.equal(placeholderOf('options.env'), '一行一个 KEY=VALUE')
  assert.equal(placeholderOf('group'), '留空为未分组')
  assert.equal(placeholderOf('order'), '留空排在列表末尾')
  assert.equal(placeholderOf('不存在的字段'), null)
})

test('placeholder:目标按状态取,互斥顺序为损坏 > 占位 > 空列表 > 常规', () => {
  const targets = [{ targetId: 't-local', name: '本地', type: 'local' }]
  // 常规
  const normal = { targets, configs: [{ configId: 'c1', runnable: true, reason: null }], selectedId: 'c1' }
  assert.equal(placeholderOf('targetId', normal), TARGET_PLACEHOLDER.PICK)
  // 全局设置损坏:建议与文案都按损坏取,列表不再可信
  const corrupted = { ...normal, settingsCorrupted: true }
  assert.equal(placeholderOf('targetId', corrupted), TARGET_PLACEHOLDER.SETTINGS_CORRUPTED)
  assert.deepEqual(targetSuggestionsOf(corrupted), [])
  // 占位目标 / 目标已删:要求重选现存目标
  for (const reason of ['placeholder', 'target-deleted']) {
    const unavailable = { ...normal, configs: [{ configId: 'c1', runnable: false, reason }] }
    assert.equal(placeholderOf('targetId', unavailable), TARGET_PLACEHOLDER.RESELECT)
  }
  // 其余不可运行原因(如命令为空)与目标无关,仍是常规文案
  assert.equal(placeholderOf('targetId', { ...normal, configs: [{ configId: 'c1', runnable: false, reason: 'command-missing' }] }), TARGET_PLACEHOLDER.PICK)
  // 目标列表为空
  assert.equal(placeholderOf('targetId', { targets: [], configs: [], selectedId: null }), TARGET_PLACEHOLDER.EMPTY)
})

// ---------- 目标建议:只含现存目标 ----------

test('目标建议:value 是 targetId,label 按名称加类型;坏项与空名原样兜底', () => {
  const state = {
    targets: [
      { targetId: 't-local', name: '本地', type: 'local' },
      { targetId: 't-docker', name: '容器', type: 'docker-local' },
      { targetId: '', name: '没有 id 的不出现' },
      { targetId: 't-bare', name: null, type: null },
    ],
  }
  assert.deepEqual(targetSuggestionsOf(state), [
    { value: 't-local', label: '本地 · 本机' },
    { value: 't-docker', label: '容器 · Docker' },
    { value: 't-bare', label: '其他环境' },
  ])
  assert.deepEqual(targetSuggestionsOf(null), [])
  assert.deepEqual(targetSuggestionsOf({ targets: undefined }), [])
})

// ---------- 编辑器状态:设置损坏标记随打开进入 state ----------

test('打开:settingsCorrupted 随 payload 进入 state,目标建议据此清空', () => {
  const payload = (settingsCorrupted) => ({
    ok: true,
    workspace: '/w',
    configs: [{ configId: 'c1', label: 'svc', command: 'node' }],
    groups: [],
    targets: [{ targetId: 't1', name: 'T1', type: 'local' }],
    writable: true,
    settingsCorrupted,
  })
  const healthy = openedState(payload(false), { mode: 'edit' })
  assert.deepEqual(targetSuggestionsOf(healthy), [{ value: 't1', label: 'T1 · 本机' }])
  const corrupted = { ...openedState(payload(true), { mode: 'edit' }), settingsCorrupted: true }
  assert.deepEqual(targetSuggestionsOf(corrupted), [])
})

// ---------- 渲染:真实 React + jsdom ----------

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
  const render = async (state, override = {}) => {
    await React.act(async () => {
      instance.render(React.createElement(EditorView, {
        state,
        busy: false,
        onEdit: (configId, patch) => calls.push(['edit', configId, patch]),
        onSelect: () => {},
        onSave: () => {},
        onCancel: () => {},
        onDuplicate: () => {},
        onClose: () => {},
        ...override,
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
    inputOf: (field) => container.querySelector(`[data-field="${field}"]`),
    // React 受控输入:值必须经原生 setter 写入,跨原型调用 jsdom 会拒
    async typeInto(node, value) {
      await React.act(async () => {
        const proto = node instanceof dom.window.HTMLTextAreaElement
          ? dom.window.HTMLTextAreaElement.prototype
          : node instanceof dom.window.HTMLSelectElement
            ? dom.window.HTMLSelectElement.prototype
            : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
      })
      await settleOnce(React, 6)
      const event = node instanceof dom.window.HTMLSelectElement
        ? new dom.window.Event('change', { bubbles: true })
        : new dom.window.Event('input', { bubbles: true })
      await React.act(async () => node.dispatchEvent(event))
      await settleOnce(React, 6)
    },
    async dispose() {
      await unmount()
    },
  }
}

const renderState = (patch = {}) => {
  const configs = patch.configs ?? [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }]
  const state = {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '工作区' },
      configs,
      groups: [],
      targets: [
        { targetId: 't-local', name: '本地', type: 'local' },
        { targetId: 't-docker', name: '容器', type: 'docker-local' },
      ],
      base: null,
      revision: 3,
      writable: true,
    }),
    selectedId: 'cfg-a',
    mode: 'edit',
    ...patch,
  }
  // 测试里的目标覆盖不进 openedState 的草稿:直接改草稿,与视图读取路径一致
  if (patch.draftTargetId !== undefined) {
    const draft = state.drafts.get('cfg-a')
    state.drafts.set('cfg-a', { ...draft, targetId: patch.draftTargetId })
  }
  return state
}

test('新建直接编辑空白命令，不提供模板；手输不改名称和参数，目标切换更新目录提示', async () => {
  const view = await mountEditor()
  try {
    const state = renderState({ mode: 'create', draftTargetId: 't-docker' })
    const draft = state.drafts.get('cfg-a')
    Object.assign(draft, { label: '', command: '', args: [] })
    await view.render(state)
    const task = view.container.querySelector('[data-section="task"]')
    assert.deepEqual([...task.querySelectorAll('input[data-field]')].slice(0, 3).map(node => node.dataset.field), ['label', 'command', 'args'])
    assert.equal(view.inputOf('command').value, '')
    assert.doesNotMatch(task.textContent, /添加命令|npm run dev|pnpm dev|node index\.js|python main\.py/)
    assert.equal(task.querySelector('.rd-editor__preview'), null)
    assert.match(view.inputOf('options.cwd').placeholder, /容器/)
    await view.typeInto(view.inputOf('command'), 'my-runner')
    assert.deepEqual(view.calls.at(-1)[2], { command: 'my-runner' })
    Object.assign(draft, view.calls.at(-1)[2], { args: ['--name', 'my task'], targetId: 't-local' })
    await view.render(state)
    assert.equal(task.querySelector('.rd-editor__preview'), null)
    assert.equal(view.inputOf('args').value, '--name "my task"')
    assert.doesNotMatch(view.inputOf('options.cwd').placeholder, /容器/)
    Object.assign(draft, { command: '', label: '自定义' })
    await view.render(state)
    assert.equal(task.querySelector('.rd-editor__preview'), null)
    assert.equal(view.inputOf('label').value, '自定义')
    assert.equal(view.inputOf('args').value, '--name "my task"')
    assert.doesNotMatch(task.textContent, /添加命令|npm run dev|pnpm dev|node index\.js|python main\.py/)
  } finally { await view.dispose() }
})

test('环境变量默认逐项编辑；添加、删除和切换批量模式只改当前配置草稿', async () => {
  const view = await mountEditor()
  try {
    const state = renderState()
    await view.render(state)
    const field = selector => view.container.querySelector(selector)
    const click = async selector => view.React.act(async () => field(selector).click())
    const sync = async () => {
      state.drafts.set('cfg-a', applyEdit(state.drafts.get('cfg-a'), view.calls.at(-1)[2]))
      await view.render(state)
    }
    assert.equal(view.inputOf('options.env'), null)
    assert.equal(field('[data-env-key]').value, '')
    await view.typeInto(field('[data-env-key]'), 'NODE_ENV')
    await sync()
    await view.typeInto(field('[data-env-value]'), 'a=b')
    await sync()
    await click('[data-env-action="add"]')
    await sync()
    await view.typeInto(field('[data-env-key="1"]'), 'EMPTY')
    await sync()
    await click('[data-env-action="mode"]')
    assert.equal(view.inputOf('options.env').value, 'NODE_ENV=a=b\nEMPTY=')
    await click('[data-env-action="mode"]')
    await click('[data-env-action="remove"]')
    await sync()
    assert.equal(field('[data-env-key]').value, 'EMPTY')
    assert.deepEqual(payloadOfDraft(state.drafts.get('cfg-a')).options.env, { EMPTY: '' })
    assert.ok(view.calls.every(call => call[0] === 'edit' && call[1] === 'cfg-a'))
  } finally { await view.dispose() }
})

test('单行参数保留输入中的空格和引号，批量环境变量保持多行', async () => {
  const view = await mountEditor()
  try {
    const state = renderState()
    await view.render(state)
    await view.React.act(async () => view.container.querySelector('[data-env-action="mode"]').click())
    for (const [field, text] of [['args', 'run '], ['args', 'run "my '], ['args', 'run "my dev" ""'], ['options.env', 'A=a=b\n'], ['options.env', 'A=a=b\nB=']]) {
      await view.typeInto(view.inputOf(field), text)
      state.drafts.set('cfg-a', applyEdit(state.drafts.get('cfg-a'), view.calls.at(-1)[2]))
      await view.render(state)
      assert.equal(view.inputOf(field).value, text)
    }
    const saved = payloadOfDraft(state.drafts.get('cfg-a'))
    assert.deepEqual(saved.options.env, { A: 'a=b', B: '' })
    assert.deepEqual(saved.args, ['run', 'my dev', ''])
    state.drafts.set('cfg-a', draftOf(saved))
    await view.render(state)
    assert.equal(view.inputOf('options.env').value, 'A=a=b\nB=')
    assert.equal(view.inputOf('args').value, 'run "my dev" ""')
  } finally { await view.dispose() }
})

test('渲染:各文本字段带 placeholder,值优先于 placeholder,手输不受限', async () => {
  const view = await mountEditor()
  try {
    await view.render(renderState({ configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, hooks: [{ kind: 'build', command: 'make' }] }] }))
    assert.equal(view.inputOf('label').getAttribute('placeholder'), '如 dev-server')
    assert.equal(view.inputOf('command').getAttribute('placeholder'), FIELD_PLACEHOLDER.command)
    assert.equal(view.inputOf('options.cwd').getAttribute('placeholder'), '留空用工作区根')
    assert.equal(view.inputOf('group').getAttribute('placeholder'), '留空为未分组')
    assert.equal(view.inputOf('args').placeholder, FIELD_PLACEHOLDER.args)
    assert.equal(view.container.querySelector('[data-field="beforeRun"]'), null, '不展示会被有序步骤覆盖的旧文本框')
    await view.React.act(async () => view.container.querySelector('[data-hook-row="0"]').click())
    await view.React.act(async () => view.container.querySelector('[data-hook-action="edit"]').click())
    // 数字字段
    assert.ok(view.container.querySelector('[data-hook-editor="build"] [data-hook-field="timeoutMs"]')?.placeholder)
    // 有值时不显示 placeholder(属性在,但浏览器不渲染占位)
    assert.equal(view.inputOf('command').value, 'node')
    // 手输照常回写草稿:placeholder 不拦输入
    await view.typeInto(view.inputOf('label'), '手输名称')
    assert.deepEqual(view.calls.at(-1), ['edit', 'cfg-a', { label: '手输名称' }])
  } finally {
    await view.dispose()
  }
})

test('输入:在命令中间键入字符后保持输入框和插入文本', async () => {
  const view = await mountEditor()
  try {
    const state = renderState()
    Object.assign(state.drafts.get('cfg-a'), { command: 'alpha beta omega' })
    await view.render(state)
    const input = view.inputOf('command')
    input.focus()
    input.setSelectionRange(6, 6)
    await view.typeInto(input, 'alpha Xbeta omega')
    assert.equal(view.calls.at(-1)[2].command, 'alpha Xbeta omega', '一段输入已更新整个命令')
    state.drafts.set('cfg-a', applyEdit(state.drafts.get('cfg-a'), view.calls.at(-1)[2]))
    await view.render(state)
    assert.equal(view.inputOf('command').value, 'alpha Xbeta omega', '刷新保留完整且顺序正确的插入文本')
    assert.equal(input.isConnected, true, '父层更新时插入文本框保留')
    assert.equal(view.container.querySelector('[aria-label="命令预览"]'), null, '不再重复展示完整命令')
  } finally {
    await view.dispose()
  }
})

test('输入:复用命令输入框元素，无重挂', async () => {
  const view = await mountEditor()
  try {
    const state = renderState()
    await view.render(state)
    const input = view.inputOf('command')
    await view.typeInto(input, 'alpha')
    state.drafts.set('cfg-a', applyEdit(state.drafts.get('cfg-a'), view.calls.at(-1)[2]))
    await view.render(state)
    assert.equal(view.inputOf('command'), input, '连续录入后父层更新未替换本次输入框')
    assert.equal(input.value, 'alpha', '输入文字在父层渲染后保留')
  } finally {
    await view.dispose()
  }
})

test('输入:父层更新草稿后已挂载命令框继续编辑新草稿', async () => {
  const view = await mountEditor()
  try {
    const state = renderState()
    await view.render(renderState())
    const input = view.inputOf('command')
    await view.typeInto(input, 'node mid')
    state.drafts.set('cfg-a', applyEdit(state.drafts.get('cfg-a'), view.calls.at(-1)[2]))
    await view.render(state)
    assert.equal(input.value, 'node mid', '录入的草稿已显示')
    assert.equal(view.container.querySelector('[data-field="command"]'), input, '同一次录入已更新草稿，输入框仍与挂载时相同')
  } finally {
    await view.dispose()
  }
})

test('渲染:统一 SDK 下拉严格限选现存系统环境', async () => {
  const view = await mountEditor()
  try {
    await view.render(renderState())
    const select = view.inputOf('sdkId')
    assert.ok(select !== null, '统一 SDK 下拉存在')
    assert.equal(select.tagName.toLowerCase(), 'select', '任意手填被控件挡掉')
    const options = [...select.querySelectorAll('option')]
    assert.deepEqual(options.map((node) => node.getAttribute('value')), ['', '__system:t-local', '__system:t-docker'])
    // 两级:一级是运行环境(optgroup 标题),二级是该环境默认工具链或该环境下的 SDK
    assert.deepEqual(options.map((node) => node.textContent), ['本机默认环境', '本地 · 本机 · 默认工具链', '容器 · Docker · 默认工具链'])
    assert.deepEqual([...select.querySelectorAll('optgroup')].map((node) => node.getAttribute('label')), ['本机', '本地 · 本机', '容器 · Docker'])
    await view.typeInto(select, '__system:t-local')
    assert.deepEqual(view.calls.at(-1), ['edit', 'cfg-a', { sdkId: null, targetId: 't-local' }])
    // 目标列表为空时，仍能显式选不绑定 SDK 的本机命令。
    await view.render(renderState({ targets: [] }))
    const empty = view.inputOf('sdkId')
    assert.deepEqual([...empty.querySelectorAll('option')].map((node) => node.getAttribute('value')), [''])
    assert.equal(empty.value, '')
  } finally {
    await view.dispose()
  }
})

test('运行于收起后仍能区分 WSL、Docker 和同名镜像的不同环境，重开只按目标标识选中', async () => {
  const view = await mountEditor()
  const targets = [
    { targetId: 'deb', name: 'debian', type: 'wsl-bare', distro: 'Debian' },
    { targetId: 'alpine', name: '本地alpine', type: 'docker-local', image: 'alpine' },
    { targetId: 'ci', name: '构建', type: 'docker-local', image: 'alpine' },
  ]
  try {
    for (const [targetId, label] of [['alpine', '本地alpine · Docker · alpine'], ['deb', 'debian · WSL · Debian'], ['ci', '构建 · Docker · alpine']]) {
      await view.render(renderState({ targets, configs: [{ configId: 'cfg-a', command: 'node', label: '启动', targetId }] }))
      const select = view.inputOf('sdkId')
      assert.equal(select.value, `__system:${targetId}`)
      assert.equal(select.options[select.selectedIndex].label, `${label} · 默认工具链`)
    }
    await view.typeInto(view.inputOf('sdkId'), '__system:alpine')
    assert.deepEqual(view.calls.at(-1), ['edit', 'cfg-a', { sdkId: null, targetId: 'alpine' }])
  } finally {
    await view.dispose()
  }
})

for (const hostPlatform of ['win32', 'linux']) test(`${hostPlatform} 编辑器按宿主平台展示容器引擎和所属 SDK`, async t => {
  const view = await mountEditor()
  t.after(() => view.dispose())
  const payload = {
    ok: true, hostPlatform, configs: [{ configId: 'cfg-a', label: '启动', command: 'node', targetId: 'w' }],
    targets: [
      { type: 'wslc', targetId: 'c', image: 'node' },
      { type: 'docker-local', targetId: 'd', image: 'node' },
      { type: 'docker-wsl', targetId: 'w', distro: 'Debian', image: 'node' },
    ],
    sdks: [{ sdkId: 'sdk-w', name: 'Node', targetId: 'w', binDir: '/bin' }],
  }
  const { state } = await openConfigEditor({ entry: 'manage', configId: 'cfg-a', request: async path => path === '/editor' ? payload : null })
  await view.render(state)
  const select = view.inputOf('sdkId')
  assert.equal(select.value, '__system:w')
  const active = [...select.options].filter(option => !option.disabled)
  if (hostPlatform === 'win32') {
    assert.deepEqual(active.map(item => item.label), ['本机默认环境', 'WSLC · node · 默认工具链',
      'Docker Desktop · node · 默认工具链', 'WSL Docker · Debian · node · 默认工具链', 'Node（WSL Docker · Debian · node · /bin）'])
    await view.typeInto(select, 'sdk-w')
    assert.deepEqual(view.calls.at(-1), ['edit', 'cfg-a', { sdkId: 'sdk-w', targetId: 'w' }])
  } else {
    assert.deepEqual(active.map(item => item.label), ['本机默认环境', 'Docker · node · 默认工具链'])
    assert.equal(select.selectedOptions[0].disabled, true, '失效目标保留待修复，不能切换为本机')
    state.drafts.get('cfg-a').sdkId = 'sdk-w'
    await view.render(state)
    assert.equal(select.value, 'sdk-w')
    assert.equal(select.selectedOptions[0].disabled, true, '绑定失效目标的 SDK 也必须保留待修复')
  }
})

test('渲染:草稿里的失效目标以禁用选项呈现,只能重选现存目标', async () => {
  const view = await mountEditor()
  try {
    // 磁盘上的配置指向已删除的目标:select 显示旧值,但该项禁用
    await view.render(renderState({
      configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, targetId: 't-gone', runnable: false, reason: 'target-deleted' }],
      draftTargetId: 't-gone',
    }))
    const select = view.inputOf('sdkId')
    assert.equal(select.value, '__system:t-gone', '旧值按统一选项映射显示')
    const stale = select.querySelector('option[value="__system:t-gone"]')
    assert.ok(stale !== null, '失效旧值有对应选项')
    assert.equal(stale.disabled, true, '失效选项禁用,只能重选')
    assert.match(stale.textContent, /目标已不可用，请重选/)
    // 重选现存目标:禁用项消失
    await view.typeInto(select, '__system:t-local')
    assert.deepEqual(view.calls.at(-1), ['edit', 'cfg-a', { sdkId: null, targetId: 't-local' }])
    await view.render(renderState({
      configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, targetId: 't-gone', runnable: false, reason: 'target-deleted' }],
      draftTargetId: 't-local',
    }))
    assert.equal(select.querySelector('option[value="__system:t-gone"]'), null)
  } finally {
    await view.dispose()
  }
})

test('渲染:全局设置损坏时统一 SDK 下拉不提供目标建议', async () => {
  const view = await mountEditor()
  try {
    await view.render(renderState({ settingsCorrupted: true }))
    const select = view.inputOf('sdkId')
    assert.ok(select !== null)
    assert.equal(select.disabled, true)
    assert.deepEqual([...select.querySelectorAll('option')].map((node) => node.getAttribute('value')), [])
  } finally {
    await view.dispose()
  }
})
