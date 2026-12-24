// UI-02「运行于」目标切换回归(.work/run-dashboard-reference/idea-targets/ui.md):
//   验收表「UI-02 → UI-05 → UI-02」行——输入参数,依次切换本机、WSL、Docker,再切回,
//   除目标引用外,字段、值、SDK、钩子和可选项完全一致;
//   第 70 行规则——已有配置切换「运行于」不切换类型、不替换 SDK、不重建表单。
// 本文件是既有行为的特征测试(行为锁定):真实 React + jsdom 挂编辑器视图,
// 从本机切 WSL、Docker 再回本机,核对 SDK 类型与值、可选项、hooks 与其余配置字段,
// 且保存 payload 除 targetId 外逐字段不变。只读产品代码,不修改任何实现。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { openedState, applyEdit, payloadOfDraft, draftOf } from '../src/editor-page.js'
import { createEditorView } from '../src/client-editor-view.js'
import { resolveSdkCommand } from '../src/model/sdk-profile.js'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

// ---------- 夹具:SDK 类型定义与字段值(数据,不是枚举) ----------

const GO_PROFILE = {
  schemaVersion: 1,
  id: 'go',
  name: 'Go',
  version: { executable: 'go', args: ['version', { spread: 'versionFlags' }] },
  build: { executable: 'go', args: ['build', { spread: 'programArgs' }, '-tags', 'prod', '-o', { field: 'output' }, { field: 'source' }] },
  run: { executable: { field: 'main' }, args: [{ spread: 'programArgs' }, { field: 'mode' }, { field: 'debug' }] },
  fields: [
    { id: 'main', name: '主程序', type: 'path', requiredFor: ['run'] },
    { id: 'source', name: '源文件', type: 'path', optional: true },
    { id: 'output', name: '输出文件', type: 'path', requiredFor: ['build', 'run'] },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    { id: 'versionFlags', name: '版本参数', type: 'args', optional: true },
    { id: 'mode', name: '模式', type: 'enum', optional: true, options: [
      { value: 'fast', name: '快速', args: ['-O2'] },
      { value: 'safe', name: '安全', args: ['--safe'] },
    ] },
    { id: 'debug', name: '调试', type: 'switch', args: ['-debug'], optional: true },
  ],
}

const SDK_VALUES = {
  main: 'demo.OrderApplication',
  source: '/app/src',
  output: '/app/out.bin',
  programArgs: ['-Xmx512m', '--profile', 'local dev'],
  mode: 'fast',
  debug: true,
  versionFlags: ['-count=1'],
}

// ---------- 夹具:运行配置与目标(同一条配置贯穿全部场景) ----------

const BASE_CONFIG = {
  configId: 'cfg-a',
  label: '订单服务',
  command: 'demo.OrderApplication',
  args: ['-Xmx512m', '--profile', 'local dev'],
  options: { cwd: '/work/a/server', env: { MODE: 'dev', TRACE: 'on' } },
  group: '后端',
  order: 0,
  hidden: true,
  build: { command: 'make', args: ['-j', '8'] },
  hooks: [
    { kind: 'build' },
    { kind: 'reference', configId: 'cfg-data' },
    { kind: 'script', command: 'check-resource --quiet' },
  ],
  sdkId: 'go-local',
  sdkProfileId: 'go',
  sdkValues: { main: 'demo.OrderApplication', source: '/app/src', programArgs: ['-Xmx512m', '--profile', 'local dev'], mode: 'fast', debug: true },
}

const REFERENCE_CONFIG = { configId: 'cfg-data', label: '生成数据', command: 'node gen.js', order: 1 }

const TARGETS = [
  { targetId: 't-local', name: '本地机器', type: 'local' },
  { targetId: 't-wsl', name: 'WSL · 开发', type: 'wsl-bare', distro: 'Ubuntu-22.04' },
  { targetId: 't-docker', name: 'Docker · 构建', type: 'docker-local', image: 'golang:1.23' },
]

const TARGET_IDS = TARGETS.map((target) => target.targetId)

// 手写的期望值(不借被测代码推导):切换一轮回到本机后,保存 payload 应当逐字段等于它
const EXPECTED_SAVED = {
  configId: 'cfg-a',
  label: '订单服务',
  command: 'demo.OrderApplication',
  args: ['-Xmx512m', '--profile', 'local dev'],
  options: { cwd: '/work/a/server', env: { MODE: 'dev', TRACE: 'on' } },
  group: '后端',
  hidden: true,
  build: { command: 'make', args: ['-j', '8'] },
  beforeRun: [],
  hooks: [
    { kind: 'build' },
    { kind: 'reference', configId: 'cfg-data' },
    { kind: 'script', command: 'check-resource --quiet' },
  ],
  sdkId: 'go-local',
  sdkProfileId: 'go',
  sdkValues: { main: 'demo.OrderApplication', source: '/app/src', programArgs: ['-Xmx512m', '--profile', 'local dev'], mode: 'fast', debug: true },
}

const payloadWithoutSdkId = (payload) => {
  const out = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'sdkId') out[key] = value
  }
  return out
}

// ---------- 纯逻辑层:payload 与草稿在目标切换下的不变量 ----------

test('UI-02 纯层:实例切换时 payload 不提交 targetId，SDK 与 hooks 保持不变', () => {
  const draft = draftOf(BASE_CONFIG)
  const initial = payloadOfDraft(draft)
  for (const key of ['options', 'build', 'beforeRun', 'hooks', 'sdkProfileId', 'sdkValues']) {
    assert.ok(Object.hasOwn(initial, key), `payload 含 ${key}`)
  }
  assert.equal('targetId' in initial, false)
  let current = draft
  for (const sdkId of ['go-docker', 'go-local']) {
    current = applyEdit(current, { sdkId })
    const payload = payloadOfDraft(current)
    assert.equal(payload.sdkId, sdkId)
    assert.equal('targetId' in payload, false)
    assert.deepEqual(payloadWithoutSdkId(payload), payloadWithoutSdkId(initial))
  }
  assert.equal(current.sdkId, 'go-local')
  assert.deepEqual(payloadOfDraft(current), EXPECTED_SAVED, '回到原实例后保存 payload 与手写期望全等')
})

test('UI-02 纯层:目标切换的编辑补丁经 applyEdit 落草稿,sdkValues 不被清洗', () => {
  const base = draftOf({ configId: 'c1', sdkProfileId: 'go', sdkValues: { source: '/a.go', programArgs: ['-v'] } })
  // 只切目标:字段值表原样保留
  const step1 = applyEdit(base, { targetId: 't-wsl' })
  assert.deepEqual(step1.sdkValues, base.sdkValues, '切目标不动 sdkValues')
  // 切目标途中用户改了 SDK 字段:补丁携带整份值表
  const step2 = applyEdit(step1, { targetId: 't-docker', sdkValues: { source: '/b.go', programArgs: ['-v', '-race'] } })
  assert.deepEqual(step2.sdkValues.programArgs, ['-v', '-race'])
  // 再切回:改过的值保持
  const step3 = applyEdit(step2, { targetId: 't-local' })
  assert.deepEqual(step3.sdkValues, step2.sdkValues)
  const payload = payloadOfDraft(step3)
  assert.equal(payload.sdkProfileId, 'go')
  assert.deepEqual(payload.sdkValues, { source: '/b.go', programArgs: ['-v', '-race'] })
})

test('UI-02 纯层:同一 SDK 类型与字段值在三种目标下解析出同一命令(run/build/version)', () => {
  const resolve = () => ({
    run: resolveSdkCommand(GO_PROFILE, 'run', SDK_VALUES),
    build: resolveSdkCommand(GO_PROFILE, 'build', SDK_VALUES),
    version: resolveSdkCommand(GO_PROFILE, 'version', SDK_VALUES),
  })
  const [first, ...rest] = TARGET_IDS.map(() => resolve())
  for (const [index, other] of rest.entries()) {
    assert.deepEqual(other, first, `目标 ${TARGET_IDS[index + 1]} 的解析与第一份全等`)
  }
  // 枚举片段与开关片段按所选值展开:fast → -O2,开 → -debug
  assert.deepEqual(first.run, { ok: true, command: 'demo.OrderApplication', args: ['-Xmx512m', '--profile', 'local dev', '-O2', '-debug'] })
  assert.deepEqual(first.build, { ok: true, command: 'go', args: ['build', '-Xmx512m', '--profile', 'local dev', '-tags', 'prod', '-o', '/app/out.bin', '/app/src'] })
  assert.deepEqual(first.version, { ok: true, command: 'go', args: ['version', '-count=1'] })
})

// ---------- 渲染层:真实 React + jsdom 挂 EditorView ----------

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

async function mount() {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const EditorView = createEditorView(React.createElement, { useState: React.useState, useEffect: React.useEffect })
  const calls = []
  const render = async (state) => {
    await React.act(async () => {
      instance.render(React.createElement(EditorView, {
        state,
        busy: false,
        // 生产接线:手势按父层改 state 的受控路径驱动;这里同样经 applyEdit 落草稿
        onEdit: (configId, patch) => {
          calls.push(['edit', configId, patch])
          state.drafts.set(configId, applyEdit(state.drafts.get(configId), patch))
        },
        onSelect: () => {},
        onSave: () => {},
        onCancel: () => {},
        onDuplicate: () => {},
        onClose: () => {},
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
    // React 受控控件:值必须经原生 setter 写入,select 走 change,input 走 input
    async drive(node, value) {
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

// 编辑器状态:打开响应里只放本工作区的一条配置与三个现存目标。
// openedState 不把 targetId 之外的草稿补丁带进 drafts:需要时直接改草稿,与视图读取路径一致
function makeState({ configOverrides = {}, draftPatch = {} } = {}) {
  const state = {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '商城工作区' },
      configs: [{ ...BASE_CONFIG, ...configOverrides }, REFERENCE_CONFIG],
      sdks: [
        { sdkId: 'go-local', name: 'Go 本机', type: 'go', targetId: null, binDir: '/usr/local/go/bin' },
        { sdkId: 'go-docker', name: 'Go 容器', type: 'go', targetId: 't-docker', binDir: '/usr/local/go/bin' },
      ],
      sdkProfiles: [GO_PROFILE],
      groups: [],
      targets: TARGETS,
      base: null,
      revision: 7,
      writable: true,
    }),
    selectedId: 'cfg-a',
    mode: 'edit',
  }
  if (Object.keys(draftPatch).length > 0) {
    state.drafts.set('cfg-a', { ...state.drafts.get('cfg-a'), ...draftPatch })
  }
  return state
}

// 一次切换后右栏的可观测快照:控件当前值、SDK 字段、hooks 行、可选项添加器与目标下拉
const captureOf = (container) => ({
  valueOf: (field) => container.querySelector(`[data-field="${field}"]`)?.value ?? null,
  checkedOf: (field) => container.querySelector(`[data-field="${field}"]`)?.checked ?? null,
  envPairs: [...container.querySelectorAll('[data-env-key]')].map((keyInput) => [
    keyInput.value,
    keyInput.closest('.rd-editor__env-row')?.querySelector('[data-env-value]')?.value ?? null,
  ]),
  hookRows: [...container.querySelectorAll('[data-hook-row]')].map((row) => [row.getAttribute('data-hook-kind'), (row.textContent ?? '').trim()]),
  adderOptions: [...(container.querySelector('[data-role="sdk-add-optional"]')?.querySelectorAll('option') ?? [])].map((node) => (node.textContent ?? '').trim()),
  targetOptions: [...(container.querySelector('[data-field="sdkId"]')?.querySelectorAll('option') ?? [])].map((node) => [node.getAttribute('value'), (node.textContent ?? '').trim()]),
})

const snapshotOf = (container) => {
  const captured = captureOf(container)
  return {
    label: captured.valueOf('label'),
    cwd: captured.valueOf('options.cwd'),
    group: captured.valueOf('group'),
    order: captured.valueOf('order'),
    hiddenChecked: captured.checkedOf('hidden'),
    buildCommand: captured.valueOf('build.command'),
    buildArgs: captured.valueOf('build.args'),
    buildCwd: captured.valueOf('build.cwd'),
    buildTimeout: captured.valueOf('build.timeoutMs'),
    sdkMain: captured.valueOf('main'),
    sdkSource: captured.valueOf('source'),
    sdkProgramArgs: captured.valueOf('programArgs'),
    sdkMode: captured.valueOf('mode'),
    sdkDebugChecked: captured.checkedOf('debug'),
    // SDK 绑定后命令/参数由模板接管:这两个手填输入必须消失且不再回来
    hasCommandInput: container.querySelector('[data-field="command"]') !== null,
    hasArgsInput: container.querySelector('[data-field="args"]') !== null,
    envPairs: captured.envPairs,
    hookRows: captured.hookRows,
    adderOptions: captured.adderOptions,
    targetOptions: captured.targetOptions,
  }
}

test('UI-02 渲染:真实视图从本机切 WSL、Docker 再回本机,除目标引用外完全一致', async () => {
  const view = await mount()
  try {
    const state = makeState()
    await view.render(state)
    const select = () => view.container.querySelector('[data-field="sdkId"]')
    assert.equal(select().tagName.toLowerCase(), 'select', '统一 SDK 下拉是严格限选的下拉')
    assert.equal(select().value, 'go-local', '初始为当前实例')
    const snapshots = []
    for (const to of ['go-docker', 'go-local', 'go-docker']) {
      await view.drive(select(), to)
      assert.equal(view.calls.at(-1)[0], 'edit')
      assert.equal(view.calls.at(-1)[1], 'cfg-a')
      await view.render(state)
      assert.equal(select().value, to, `界面已显示切换后的实例 ${to}`)
      snapshots.push(snapshotOf(view.container))
    }
    assert.equal(view.calls.length, 3, '整轮只发生三次实例编辑')
    for (const [index, snapshot] of snapshots.entries()) {
      assert.deepEqual(snapshot, snapshots[0], `第 ${index + 1} 步切换后除目标引用外视图不变`)
    }
    // 快照自身的实质内容(不是空对空):SDK 值、构建、环境变量、hooks 各就各位
    assert.equal(snapshots[0].hasCommandInput, false)
    assert.equal(snapshots[0].hasArgsInput, false)
    assert.equal(snapshots[0].sdkMain, 'demo.OrderApplication')
    assert.equal(snapshots[0].sdkProgramArgs, '-Xmx512m --profile "local dev"')
    assert.equal(snapshots[0].sdkMode, 'fast')
    assert.equal(snapshots[0].sdkDebugChecked, true)
    // SDK 模板带编译命令:手填构建编辑器不出现,已有 build 沿用(不出第二个构建入口)
    assert.equal(snapshots[0].buildCommand, null)
    assert.equal(snapshots[0].buildArgs, null)
    assert.deepEqual(snapshots[0].envPairs, [['MODE', 'dev'], ['TRACE', 'on']])
    assert.deepEqual(snapshots[0].hookRows, [
      ['build', '1构建构建'],
      ['reference', '2引用另一运行配置生成数据'],
      ['script', '3执行脚本check-resource --quiet'],
    ])
    // 两级结构:本机默认 + 本机 SDK,随后每个环境(默认工具链 + 该环境的 SDK)
    const optionValues = snapshots[0].targetOptions.map(([value]) => value)
    assert.deepEqual(optionValues.slice(0, 2), ['', 'go-local'])
    for (const value of ['__system:t-local', '__system:t-wsl', '__system:t-docker', 'go-docker']) assert.ok(optionValues.includes(value), value)
    // 一整轮后保存 payload 与手写期望全等：实例绑定不提交 targetId
    const finalDraft = state.drafts.get('cfg-a')
    assert.equal(finalDraft.sdkId, 'go-docker')
    assert.equal('targetId' in payloadOfDraft(finalDraft), false)
    assert.equal(payloadOfDraft(finalDraft).sdkProfileId, 'go')
  } finally {
    await view.dispose()
  }
})

test('UI-02 渲染:可选项跨目标切换保留——添加器不清值,已展开字段不折叠', async () => {
  const view = await mount()
  try {
    // 只有带值的 source 展开;programArgs 与 mode 留在「添加运行选项」里
    const state = makeState({ configOverrides: { sdkValues: { main: 'demo.OrderApplication', source: '/app/src' } } })
    await view.render(state)
    const adder = () => view.container.querySelector('[data-role="sdk-add-optional"]')
    assert.ok(adder() !== null, '还有未展开的可选项')
    assert.deepEqual([...adder().querySelectorAll('option')].map((node) => node.textContent), ['添加运行选项', '程序参数', '版本参数', '模式'])
    assert.equal(view.container.querySelector('[data-field="source"]').value, '/app/src', '已有值的可选项自动显示')
    // 展开 programArgs:只展开,不清值也不写值
    await view.drive(adder(), 'programArgs')
    assert.deepEqual(view.calls, [], '展开可选项不触发编辑')
    await view.render(state)
    assert.equal(view.container.querySelector('[data-field="programArgs"]').value, '')
    await view.drive(view.container.querySelector('[data-field="programArgs"]'), '-Xmx512m')
    await view.render(state)
    assert.equal(view.container.querySelector('[data-field="programArgs"]').value, '-Xmx512m')
    // 切到 WSL 再回本机:展开状态与值保持,添加器里只剩没展开的「模式」
    for (const sdkId of ['go-docker', 'go-local']) {
      await view.drive(view.container.querySelector('[data-field="sdkId"]'), sdkId)
      await view.render(state)
      assert.equal(view.container.querySelector('[data-field="programArgs"]').value, '-Xmx512m', `切到 ${sdkId} 后已展开可选项不折叠不清值`)
      assert.deepEqual([...adder().querySelectorAll('option')].map((node) => node.textContent), ['添加运行选项', '版本参数', '模式'])
    }
    assert.deepEqual(payloadOfDraft(state.drafts.get('cfg-a')).sdkValues.programArgs, ['-Xmx512m'])
  } finally {
    await view.dispose()
  }
})

test('UI-02 渲染:hooks 清单跨目标切换保持原序原值,payload 里的 hooks 不变', async () => {
  const view = await mount()
  try {
    const state = makeState()
    await view.render(state)
    const rows = () => [...view.container.querySelectorAll('[data-hook-row]')].map((row) => [row.getAttribute('data-hook-kind'), (row.textContent ?? '').trim()])
    const before = rows()
    for (const sdkId of ['go-docker', 'go-local', 'go-docker']) {
      await view.drive(view.container.querySelector('[data-field="sdkId"]'), sdkId)
      await view.render(state)
      assert.deepEqual(rows(), before, `切到 ${sdkId} 后启动前任务清单不变`)
    }
    assert.deepEqual(payloadOfDraft(state.drafts.get('cfg-a')).hooks, BASE_CONFIG.hooks)
    // 目标下拉没有伪造项:每个选项都指向现存目标或占位文案
    const options = [...view.container.querySelector('[data-field="sdkId"]').querySelectorAll('option')]
    assert.equal(options.every((node) => node.disabled === false), true, '没有失效目标的禁用伪造项')
    assert.equal(options[0].value, '', '未绑定时不代选第一个实例')
    assert.equal(options.length, 1 + 2 + TARGET_IDS.length)
  } finally {
    await view.dispose()
  }
})
