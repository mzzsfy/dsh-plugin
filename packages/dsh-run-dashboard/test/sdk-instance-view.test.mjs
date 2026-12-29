// SDK 实例视图：配置 sdkId 的选择、草稿、保存、重开、清空与指纹。
// 契约：
//   - sdks[] 提供 { sdkId, name, type }，type 对应 sdkProfiles[].id
//   - 先选运行类型，过滤可绑定的工具；更换运行环境不改模板字段
//   - 跨类型清空前确认；环境管理入口只提示到设置页，不改草稿与绑定
//   - 坏实例引用显式保留可修复；仅切目标不得影响 SDK
//   - 保存/重开/清空往返；语义指纹计入 sdkId

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openedState, applyEdit, draftOf, payloadOfDraft, afterSave } from '../src/editor-page.js'
import { createEditorView } from '../src/client-editor-view.js'
import { scanSdkFields, sdkCatalog } from '../src/model/sdk-profile.js'
import { submitSave } from '../src/client-editor.js'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { diffSnapshot, ledgerSemantics } from '../src/editor-util.js'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

// ---------- 夹具 ----------

const NODE_PROFILE = {
  schemaVersion: 1,
  id: 'node',
  name: 'Node.js',
  run: { executable: 'node', args: [{ field: 'entry' }, { spread: 'programArgs' }] },
  fields: [
    { id: 'entry', name: '入口文件', type: 'path', requiredFor: ['run'] },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
  ],
}

const GO_PROFILE = {
  schemaVersion: 1,
  id: 'go',
  name: 'Go',
  run: { executable: 'go', args: ['run', { field: 'source' }] },
  fields: [
    { id: 'source', name: '源文件', type: 'path', requiredFor: ['run'] },
  ],
}

const NODE_V24 = { sdkId: 'node-24', name: 'Node 24', type: 'node' }
const NODE_V22 = { sdkId: 'node-22', name: 'Node 22', type: 'node' }
const GO_123 = { sdkId: 'go-123', name: 'Go 1.23', type: 'go' }
const GENERIC = { sdkId: 'my-cli', name: 'My CLI', type: 'generic' }

const SDKS = [NODE_V24, NODE_V22, GO_123, GENERIC]
const PROFILES = [NODE_PROFILE, GO_PROFILE]

const BASE_CONFIG = {
  configId: 'cfg-a',
  label: '订单服务',
  command: 'node main.js --flag',
  args: ['main.js', '--flag'],
  options: { cwd: '/work/a', env: { MODE: 'dev' } },
  targetId: 't-local',
  order: 0,
  sdkId: 'node-24',
  sdkProfileId: 'node',
  sdkValues: { entry: 'main.js', programArgs: ['--flag'] },
}

const TARGETS = [
  { targetId: 't-local', name: '本地机器', type: 'local' },
  { targetId: 't-wsl', name: 'WSL · 开发', type: 'wsl-bare' },
  { targetId: 't-docker', name: 'Docker · 构建', type: 'docker-local' },
]

function makeState({ config = BASE_CONFIG, extraConfigs = [], draftPatch = null } = {}) {
  const state = {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '工作区' },
      configs: [config, ...extraConfigs],
      groups: [],
      targets: TARGETS,
      sdks: SDKS,
      sdkProfiles: PROFILES,
      base: null,
      revision: 3,
      writable: true,
    }),
    selectedId: config.configId,
    mode: 'edit',
  }
  if (draftPatch !== null) state.drafts.set(config.configId, { ...state.drafts.get(config.configId), ...draftPatch })
  return state
}

// ---------- 渲染层夹具(真实 React + jsdom) ----------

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

async function mount(extra = {}) {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const EditorView = createEditorView(React.createElement, { useState: React.useState, useEffect: React.useEffect, useRef: React.useRef })
  const calls = []
  const render = async (state) => {
    await React.act(async () => {
      instance.render(React.createElement(EditorView, {
        state,
        busy: false,
        onEdit: (configId, patch) => {
          calls.push(['edit', configId, patch])
          state.drafts.set(configId, applyEdit(state.drafts.get(configId), patch))
        },
        onSelect: () => {},
        onSave: () => {},
        onCancel: () => {},
        onDuplicate: () => {},
        onClose: () => {},
        ...extra,
      }))
    })
    await settleOnce(React, 8)
  }
  const drive = async (node, value) => {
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
  }
  return {
    dom,
    React,
    container,
    calls,
    render,
    drive,
    field: (name) => container.querySelector(`[data-field="${name}"]`),
    async dispose() {
      await unmount()
    },
  }
}

// ---------- 纯层：草稿 / 保存 -------------------------------------------------

test('纯层：草稿保留 sdkId/sdkProfileId/sdkValues，保存 payload 带全部实例字段', () => {
  const draft = draftOf(BASE_CONFIG)
  assert.equal(draft.sdkId, 'node-24')
  assert.equal(draft.sdkProfileId, 'node')
  assert.deepEqual(draft.sdkValues, { entry: 'main.js', programArgs: ['--flag'] })
  const payload = payloadOfDraft(draft)
  assert.equal(payload.sdkId, 'node-24')
  assert.equal(payload.sdkProfileId, 'node')
  assert.deepEqual(payload.sdkValues, { entry: 'main.js', programArgs: ['--flag'] })
  assert.equal('targetId' in payload, false)
})

test('纯层：无 sdkId 的旧配置不长键；解除实例写显式 null 且模板键移除', () => {
  const old = draftOf({ configId: 'c', label: 'c', command: 'node' })
  assert.equal(Object.hasOwn(old, 'sdkId'), false)
  assert.equal(Object.hasOwn(payloadOfDraft(old), 'sdkId'), false)
  const cleared = applyEdit(draftOf(BASE_CONFIG), { sdkId: null, sdkProfileId: null, sdkValues: {} })
  assert.equal(cleared.sdkId, null)
  assert.equal('sdkProfileId' in cleared, false)
  assert.equal('sdkValues' in cleared, false)
  const payload = payloadOfDraft(cleared)
  assert.equal('sdkId' in payload, false)
  assert.equal('sdkProfileId' in payload, false)
  assert.equal('sdkValues' in payload, false)
})

test('纯层：afterSave 用保存后的配置重建草稿，sdkId 随实例保留', () => {
  const state = makeState()
  const result = afterSave(state, { configId: 'cfg-a', config: BASE_CONFIG, revision: 4 })
  const draft = result.drafts.get('cfg-a')
  assert.equal(draft.sdkId, 'node-24')
  assert.equal(draft.sdkProfileId, 'node')
  assert.deepEqual(draft.sdkValues, BASE_CONFIG.sdkValues)
})

test('纯层：实例/值/模板指纹区分 sdkId、sdkProfileId、sdkValues，值表键序与任务 env 口径一致', () => {
  const ledger = (config) => ({ ledger: { version: 1, configs: [config], groups: [], retiredIds: [] }, tasks: [] })
  const base = ledger({ configId: 'c', label: 'c', command: 'node', sdkId: 'node-24', sdkProfileId: 'node', sdkValues: { a: '1', b: true } })
  const same = ledger({ configId: 'c', label: 'c', command: 'node', sdkId: 'node-24', sdkProfileId: 'node', sdkValues: { b: true, a: '1' } })
  assert.equal(diffSnapshot(base, same).changed, false, 'sdkValues 键序不计')
  assert.equal(diffSnapshot(base, ledger({ configId: 'c', label: 'c', command: 'node', sdkId: 'node-22', sdkProfileId: 'node', sdkValues: { a: '1', b: true } })).changed, true, '换实例要变')
  assert.equal(diffSnapshot(base, ledger({ configId: 'c', label: 'c', command: 'node', sdkId: 'node-24', sdkProfileId: 'go', sdkValues: { a: '1', b: true } })).changed, true, '换模板要变')
  assert.equal(diffSnapshot(base, ledger({ configId: 'c', label: 'c', command: 'node', sdkId: 'node-24', sdkProfileId: 'node', sdkValues: { a: '1', b: false } })).changed, true, '值类型要变')
  assert.deepEqual(
    ledgerSemantics({ configs: [{ configId: 'c', sdkId: 'node-24' }] }).configs[0].sdkId,
    'node-24',
  )
})

// ---------- 保存请求：清空实例写显式 null -----------------------------------

test('保存：解除实例时请求带显式 sdkId 清空标记与模板解除，普通命令保持无键', async () => {
  const config = { configId: 'cfg-a', label: '订单服务', command: 'node main.js', sdkId: 'node-24', sdkProfileId: 'node', sdkValues: { entry: 'main.js' } }
  const draft = applyEdit(draftOf(config), { sdkId: null, sdkProfileId: null, sdkValues: {} })
  const state = { configs: [config], selectedId: 'cfg-a', drafts: new Map([['cfg-a', draft]]) }
  let body
  await submitSave({ state, action: 'update', request: async (_, init) => {
    body = JSON.parse(init.body)
    return { ok: true, configId: 'cfg-a', config }
  } })
  assert.equal(body.configuration.sdkId, null)
  assert.equal(body.configuration.sdkProfileId, null)
})

test('保存：未改绑定的更新不带 sdkId，带实例的更新原样提交 sdkId', async () => {
  const config = { configId: 'cfg-a', label: '订单服务', command: 'node main.js', sdkId: 'node-24', sdkProfileId: 'node', sdkValues: { entry: 'main.js' } }
  for (const [patch, expected] of [[{ label: '改名' }, 'node-24'], [{ sdkId: 'node-22' }, 'node-22']]) {
    const draft = applyEdit(draftOf(config), patch)
    const state = { configs: [config], selectedId: 'cfg-a', drafts: new Map([['cfg-a', draft]]) }
    let body
    await submitSave({ state, action: 'update', request: async (_, init) => {
      body = JSON.parse(init.body)
      return { ok: true, configId: 'cfg-a', config }
    } })
    assert.equal(body.configuration.sdkId, expected)
  }
})

// ---------- 渲染层：实例下拉 ------------------------------------------------

test('扫描配置：直接显示语言与本机默认环境，可编辑项目工具与参数，不索要单文件入口', async () => {
  const view = await mount()
  try {
    for (const [kind, command, args] of [['go', 'go', ['run', '.']], ['node', 'pnpm', ['run', 'dev']]]) {
      const config = { configId: 'cfg-a', label: kind, command, args, ...scanSdkFields({}, { kind, command, args }) }
      const state = makeState({ config })
      state.sdkProfiles = sdkCatalog()
      await view.render(state)
      assert.equal(view.field('sdkProfileId').value, kind)
      assert.equal(view.field('sdkId').value, '')
      assert.equal(view.field('sdkId').selectedOptions[0].textContent, '本机默认环境')
      assert.equal(view.field('projectTool').value, command)
      assert.equal(view.field('projectArgs').value, args.join(' '))
      assert.equal(view.field('output'), null)
      assert.equal(view.field('entry'), null)
      await view.drive(view.field('projectArgs'), `${args.join(' ')} "a b"`)
      const draft = state.drafts.get(config.configId)
      assert.deepEqual(draft.args, [...args, 'a b'])
      if (kind === 'node') {
        await view.render(state)
        await view.drive(view.field('projectTool'), 'npm')
        assert.equal(state.drafts.get(config.configId).command, 'npm')
      }
    }
  } finally { await view.dispose() }
})

test('渲染：一个下拉选 SDK 实例；实例标签带名称与环境/binDir，并保留系统命令选项', async () => {
  const view = await mount()
  try {
    const state = makeState()
    await view.render(state)
    const select = view.field('sdkId')
    assert.ok(select !== null, 'SDK 实例下拉存在')
    assert.equal(select.tagName.toLowerCase(), 'select')
    assert.equal(select.value, 'node-24')
    assert.equal(view.field('sdkProfileId').value, 'node', '有实例时显示已选配置类型')
    const options = [...select.querySelectorAll('option')].map((node) => [node.getAttribute('value'), (node.textContent ?? '').trim(), node.disabled])
    // SDK 与模板不强关联:实例下拉列出全部 SDK,用户只选模板也能用运行环境默认工具链
    assert.deepEqual(options.map(([value]) => value), ['', 'node-24', 'node-22', 'go-123', 'my-cli', '__system:t-local', '__system:t-wsl', '__system:t-docker'])
    assert.match(options[1][1], /Node 24.*Node\.js.*本机/)
    await view.drive(select, '')
    await view.render(state)
    assert.equal(view.field('sdkId').value, '')
    assert.equal(state.drafts.get('cfg-a').targetId, null)
    await view.drive(view.field('sdkProfileId'), 'go')
    assert.equal(state.drafts.get('cfg-a').sdkProfileId, 'node')
    await view.React.act(async () => view.container.querySelector('[data-role="type-cancel"]').click())
    assert.deepEqual(state.drafts.get('cfg-a').sdkValues, BASE_CONFIG.sdkValues)
    assert.equal(state.drafts.get('cfg-a').sdkId, null)
  } finally {
    await view.dispose()
  }
})

test('渲染：点击管理环境和 SDK 只提示到设置页管理，不打开内嵌管理页也不改草稿', async t => {
  const state = makeState({ extraConfigs: [{ ...BASE_CONFIG, configId: 'cfg-b', label: '库存服务' }] })
  const before = structuredClone(state.drafts.get('cfg-a'))
  let loads = 0
  let saves = 0
  let selects = 0
  const view = await mount({
    Manager: () => view.React.createElement('span', { 'data-role': 'manager-mounted' }, '不应出现'),
    onRefreshCatalog: async () => { loads++ },
    onSave: () => { saves++ },
    onSelect: () => { selects++ },
  })
  t.after(view.dispose)
  await view.render(state)
  const open = view.container.querySelector('[data-role="manage-environments"]')
  assert.ok(open !== null)
  assert.equal(view.container.querySelector('[data-role="manage-environments-hint"]'), null, '点击前不显示提示')
  await view.React.act(async () => open.click())
  await view.React.act(async () => open.click())
  const hint = view.container.querySelector('[data-role="manage-environments-hint"]')
  assert.ok(hint !== null, '点击后显示引导提示')
  assert.equal(view.container.querySelectorAll('[data-role="manage-environments-hint"]').length, 1, '重复点击只保留一条提示')
  assert.equal(hint.getAttribute('role'), 'status')
  assert.match(hint.textContent, /环境和 SDK.*设置页.*运行看板/)
  state.selectedId = 'cfg-b'
  await view.render(state)
  assert.equal(view.container.querySelector('[data-role="manage-environments-hint"]'), null, '切换配置后提示清除')
  state.selectedId = 'cfg-a'
  await view.render(state)
  assert.equal(view.container.querySelector('[data-role="manage-environments-hint"]'), null, '切回原配置不复活提示')
  assert.equal(view.container.querySelector('[data-role="manager-mounted"]'), null, '不挂载管理组件')
  assert.equal(view.container.querySelector('.rd-editor__manager'), null, '不打开第二套管理页')
  assert.equal(view.container.querySelector('[data-role="return-to-draft"]'), null, '没有内嵌管理返回条')
  assert.equal(view.container.querySelector('.rd-editor__right').hasAttribute('inert'), false, '编辑器仍可编辑')
  assert.deepEqual(state.drafts.get('cfg-a'), before, '草稿与绑定不变')
  assert.equal(loads, 0, '不刷新候选目录')
  assert.equal(saves, 0, '不触发保存')
  assert.equal(selects, 0, '不触发选择')
  assert.deepEqual(view.calls, [], '不触发编辑或保存')
})

test('渲染：只读配置仍可点击环境管理入口查看提示', async t => {
  const view = await mount()
  t.after(view.dispose)
  const state = { ...makeState(), readOnly: true }
  await view.render(state)
  const open = view.container.querySelector('[data-role="manage-environments"]')
  assert.equal(open.disabled, false, '仅显示提示，只读时也可点击')
  assert.equal(view.container.querySelector('[data-role="manage-environments-hint"]'), null)
  await view.React.act(async () => open.click())
  await view.React.act(async () => open.click())
  const hint = view.container.querySelector('[data-role="manage-environments-hint"]')
  assert.ok(hint !== null)
  assert.equal(view.container.querySelectorAll('[data-role="manage-environments-hint"]').length, 1, '重复点击只保留一条提示')
  assert.match(hint.textContent, /先保存当前配置并关闭编辑器/)
})

test('同步模板：从配置类型选择，在本机填写独立源、SSH 目录和排除项，切错运行环境时有提示', async t => {
  const state = makeState({ config: { configId: 'sync', label: '同步', command: '' } })
  state.sdkProfiles = sdkCatalog()
  const view = await mount()
  t.after(view.dispose)
  await view.render(state)
  assert.match(view.field('sdkProfileId').querySelector('[value="rsync"]').textContent, /同步文件到远程服务器/)
  await view.drive(view.field('sdkProfileId'), 'rsync')
  await view.render(state)
  assert.match(view.container.textContent, /本机.*系统 SSH.*引用/)
  for (const [id, text] of [['source', './my api/'], ['destination', 'build-box:/srv/api/']]) {
    await view.drive(view.field(id), text)
    await view.render(state)
  }
  await view.drive(view.container.querySelector('[data-role="sdk-add-optional"]'), 'exclude')
  await view.drive(view.field('exclude'), '*.log "local files/"')
  const data = payloadOfDraft(state.drafts.get('sync'))
  assert.equal(data.command, 'rsync')
  assert.deepEqual(data.sdkValues, { source: './my api/', destination: 'build-box:/srv/api/', exclude: ['*.log', 'local files/'] })
  assert.deepEqual(data.args.slice(-5), ['--exclude=*.log', '--exclude=local files/', '--', './my api/', 'build-box:/srv/api/'])
  await view.drive(view.field('sdkId'), '__system:t-docker')
  await view.render(state)
  assert.match(view.container.textContent, /同步配置.*请选择本机/)
})

test('渲染：同类型版本切换保留已填的模板值', async () => {
  const view = await mount()
  try {
    const state = makeState()
    await view.render(state)
    const before = state.drafts.get('cfg-a').sdkValues
    await view.drive(view.field('sdkId'), 'node-22')
    const draft = state.drafts.get('cfg-a')
    assert.equal(draft.sdkId, 'node-22')
    assert.equal(draft.sdkProfileId, 'node')
    assert.deepEqual(draft.sdkValues, before, '同类型模板已有值时不重置')
    assert.equal(view.field('sdkProfileId').value, 'node')
    await view.drive(view.field('sdkProfileId'), '')
    await view.React.act(async () => view.container.querySelector('[data-role="type-confirm"]').click())
    await view.render(state)
    await view.drive(view.field('sdkId'), 'my-cli')
    const generic = state.drafts.get('cfg-a')
    assert.equal(generic.sdkId, 'my-cli')
    assert.equal('sdkProfileId' in generic, false)
    await view.render(state)
    assert.ok(view.field('command') !== null, '通用实例允许手填命令')
    await view.drive(view.field('command'), 'my-cli --run')
    assert.deepEqual(state.drafts.get('cfg-a').command, 'my-cli --run')
  } finally {
    await view.dispose()
  }
})

test('渲染：跨类型先确认再清空专属字段，不能从实例列表误选其他语言', async () => {
  const view = await mount()
  try {
    const state = makeState()
    // 旧纯模板(无实例)应保留模板下拉
    const stateTemplateOnly = makeState({
      config: { configId: 'cfg-t', label: '模板配置', command: 'go run a.go', sdkProfileId: 'go', sdkValues: { source: 'a.go' } },
    })
    stateTemplateOnly.sdks = []
    await view.render(stateTemplateOnly)
    assert.ok(view.field('sdkProfileId') !== null, '无实例目录时保留纯模板选项')
    await view.render(state)
    assert.ok(view.field('sdkId').querySelector('[value="go-123"]'), 'SDK 与模板不强关联,其他语言实例也可选')
    await view.drive(view.field('sdkProfileId'), 'go')
    assert.equal(state.drafts.get('cfg-a').sdkProfileId, 'node')
    await view.React.act(async () => view.container.querySelector('[data-role="type-confirm"]').click())
    await view.render(state)
    await view.drive(view.field('sdkId'), 'go-123')
    const draft = state.drafts.get('cfg-a')
    assert.equal(draft.sdkProfileId, 'go')
    assert.deepEqual(draft.sdkValues, {}, '切到 go 实例自动套用 go 模板的默认值')
    assert.equal('sdkProfileId' in draft, true)
  } finally {
    await view.dispose()
  }
})

test('渲染：坏实例引用显式保留为不可用项并可修复；解除实例回到普通命令', async () => {
  const view = await mount()
  try {
    const state = makeState({ draftPatch: { sdkId: 'ghost', sdkProfileId: null, sdkValues: {} } })
    await view.render(state)
    const select = view.field('sdkId')
    assert.equal(select.value, 'ghost', '失效实例保留为当前选项以便修复')
    const stale = [...select.querySelectorAll('option')].find((node) => node.value === 'ghost')
    assert.ok(stale !== undefined, '坏实例保留为选项')
    assert.equal(stale.disabled, true)
    assert.match(stale.textContent, /实例不可用/)
    assert.match(view.container.textContent, /保留.*修复|待修复/)
    // 改回系统命令
    await view.drive(select, '__system:t-local')
    const cleared = state.drafts.get('cfg-a')
    assert.equal(cleared.sdkId, null)
    assert.equal('sdkProfileId' in cleared, false)
    assert.equal(cleared.targetId, 't-local')
  } finally {
    await view.dispose()
  }
})

test('渲染：有 SDK 实例时首次选择系统命令会解除实例并写入所选 targetId，后续可切换系统环境', async () => {
  const view = await mount()
  try {
    const state = makeState()
    await view.render(state)
    const before = { sdkId: state.drafts.get('cfg-a').sdkId, sdkProfileId: state.drafts.get('cfg-a').sdkProfileId, sdkValues: { ...state.drafts.get('cfg-a').sdkValues } }
    await view.drive(view.field('sdkId'), '__system:t-wsl')
    const after = state.drafts.get('cfg-a')
    assert.equal(after.sdkId, null)
    assert.equal(after.sdkProfileId, before.sdkProfileId)
    assert.deepEqual(after.sdkValues, before.sdkValues)
    assert.equal(after.targetId, 't-wsl')
  } finally {
    await view.dispose()
  }
})

// ---------- 端到端：保存 / 重开 / 清空(真实服务端 + 客户端) ----------

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-view-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  try {
    return await fn({ workspace, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('端到端：配置 sdkId 保存后重开保留；解除实例后服务端不再返回 sdkId', async () => {
  await withWorkspace(async ({ workspace }) => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [] }, null, 2) + '\n', 'utf8')
    const { createConfigEditor } = await import('../src/lib/config-editor.mjs')
    const settings = async () => ({ ok: true, settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: SDKS, sdkProfiles: PROFILES } })
    const editor = createConfigEditor({ workspace, settings, store: createWorkspaceStore({ settings }), orphanIds: () => new Set() })
    const created = await editor.saveConfiguration({
      configuration: payloadOfDraft(draftOf({ ...BASE_CONFIG, configId: undefined })),
      mode: 'create',
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    const configId = created.configId
    const opened = await editor.openEditor()
    const reopened = opened.configs.find((item) => item.configId === configId)
    assert.equal(reopened.sdkId, 'node-24', '保存后重开带实例引用')
    assert.equal(reopened.sdkProfileId, 'node')
    assert.deepEqual(reopened.sdkValues, BASE_CONFIG.sdkValues)

    // 通过客户端 submitSave 解除实例（草稿显式 null）
    const state = {
      ...opened,
      selectedId: configId,
      configs: [reopened],
      drafts: new Map([[configId, applyEdit(draftOf(reopened), { sdkId: null, sdkProfileId: null, sdkValues: {}, command: 'echo hi', args: [] })]]),
    }
    let requestBody
    const saved = await submitSave({
      state,
      action: 'update',
      request: async (_, init) => {
        requestBody = JSON.parse(init.body)
        return editor.saveConfiguration({ configuration: requestBody.configuration, mode: requestBody.mode, base: requestBody.base })
      },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(requestBody.configuration.sdkProfileId, null)
    assert.equal(requestBody.configuration.sdkId, null)
    const afterClear = (await editor.openEditor()).configs.find((item) => item.configId === configId)
    assert.equal('sdkId' in afterClear, false)
    assert.equal('sdkProfileId' in afterClear, false, '解除后模板清空')
  })
})
