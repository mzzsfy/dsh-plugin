// SDK 类型定义表单(UI-04):独立 /sdk-profiles 接口、按需加载、字段类型编辑与高级定义保留。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom as loadReactDOM, settleOnce, tick } from './helpers/real-dom.mjs'
import { createSettingsSection } from '../src/client-settings-view.js'
import { createSdkProfiles, profileOfDraft, draftFromProfile } from '../src/client-sdk-profiles.js'
import { drag, handles, press } from './helpers/draft-sort.mjs'

let shared = null
function rig() {
  if (shared === null) {
    enableAct()
    shared = { dom: installDom(), React: loadReact(), ReactDOM: loadReactDOM(), roots: new Set() }
  }
  return shared
}
const disposeAll = async (view) => {
  await view.dispose()
  enableAct()
}
function createHarness({ sectionFactory, replyOf }) {
  const { React, ReactDOM, dom } = rig()
  const calls = []
  const request = async (path, init = {}) => {
    calls.push({ path, method: init.method ?? 'GET', body: init.body ?? null })
    return replyOf(path, init)
  }
  const h = React.createElement
  const hooks = { useState: React.useState, useEffect: React.useEffect, useCallback: React.useCallback, useRef: React.useRef }
  const Component = typeof sectionFactory === 'function' ? sectionFactory({ h, hooks, request, toolIcon: () => null }) : sectionFactory({ h, hooks, request, toolIcon: () => null })
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const refresh = () => settleOnce(React, 10)
  const view = {
    calls,
    React,
    dom,
    host,
    text: () => host.textContent ?? '',
    button: (label) => [...host.querySelectorAll('button')].find((node) => (node.textContent ?? '').trim() === label),
    field: (name) => host.querySelector(`[data-settings="${name}"]`),
    async mount() {
      await React.act(async () => {
        root.render(h(Component))
        await settleOnce(React, 10)
      })
      await refresh()
    },
    async type(node, value) {
      await React.act(async () => {
        const win = dom.window
        const proto = node.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
        node.dispatchEvent(new win.Event('input', { bubbles: true }))
      })
      await refresh()
    },
    async select(node, value) {
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await refresh()
    },
    async click(node) {
      assert.ok(node !== null && node !== undefined, '要点击的节点存在')
      await React.act(async () => {
        node.click()
        for (let index = 0; index < 10; index += 1) await tick()
      })
      await refresh()
    },
    async dispose() {
      await React.act(async () => root.unmount())
      host.remove()
      disableAct()
    },
  }
  return view
}

const goProfile = () => ({
  schemaVersion: 1,
  id: 'go',
  name: 'Go',
  version: { executable: 'go', args: ['version'] },
  build: { executable: 'go', args: ['build', { spread: 'buildArgs' }, '-o', { field: 'output' }, { field: 'source' }] },
  run: { executable: { field: 'output' }, args: [{ spread: 'programArgs' }] },
  fields: [
    { id: 'source', name: '源文件', type: 'path', requiredFor: ['build'] },
    { id: 'output', name: '可执行文件', type: 'path', requiredFor: ['build', 'run'] },
    { id: 'buildArgs', name: '编译参数', type: 'args', optional: true },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
  ],
  xAdvanced: { keep: true },
})

function store(initial) {
  let list = initial.map((item) => JSON.parse(JSON.stringify(item)))
  return {
    list: () => list,
    replyOf: (path, init = {}) => {
      if (path === '/sdk-profiles' && (init.method ?? 'GET') === 'GET') return { ok: true, sdkProfiles: list }
      if (path === '/sdk-profiles' && init.method === 'POST') {
        const profile = JSON.parse(init.body).profile
        const index = list.findIndex((item) => item.id === profile.id)
        if (index < 0) list.push(profile)
        else list[index] = profile
        return { ok: true, sdkProfiles: list }
      }
      if (path.startsWith('/sdk-profiles?') && init.method === 'DELETE') {
        const id = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('profileId')
        list = list.filter((item) => item.id !== id)
        return { ok: true, sdkProfiles: list }
      }
      return { ok: false, reason: 'unexpected ' + path }
    },
  }
}

test('UI-04:进入 SDK 类型页才请求 /sdk-profiles,列表来自响应', async () => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  assert.equal(view.calls.filter((call) => call.path === '/sdk-profiles').length, 1, '挂载后按需请求一次')
  assert.match(view.text(), /Go · go/)
  await disposeAll(view)
})

test('内置 SDK 命令只读，复制后可以独立编辑且不保留内置标记', async () => {
  const s = store([{ ...goProfile(), builtin: true }])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  try {
    await view.click(view.field('sdk-profile-go'))
    assert.equal(view.field('sdk-profile-delete').disabled, true)
    assert.equal(view.field('sdk-profile-form').disabled, true)
    assert.equal(handles(view.host).length, 0)
    await view.click(view.field('sdk-profile-copy'))
    assert.equal(view.field('sdk-profile-form').disabled, false)
    assert.equal(handles(view.host).length, 4)
    await view.click(view.field('sdk-profile-save'))
    const [original, copy] = s.list()
    assert.equal(original.builtin, true)
    assert.equal(copy.id, 'go-copy')
    assert.equal(copy.builtin, undefined)
    assert.deepEqual(copy.build, original.build)
  } finally { await disposeAll(view) }
})

test('UI-04:跨行拖动只改草稿，保存重开后字段、输入、扩展属性和命令引用一致', async () => {
  const original = goProfile()
  original.fields[0].hint = '保留扩展属性'
  const s = store([original])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  try {
    await view.click(view.field('sdk-profile-go'))
    assert.equal(view.field('sdk-field-0-up'), null)
    assert.equal(view.field('sdk-field-0-down'), null)
    await view.type(view.field('sdk-field-0-name'), '主文件')
    await drag(view.React, view.host, 0, 3, 'after')
    assert.equal(view.field('sdk-field-3-name').value, '主文件')
    assert.equal(view.calls.some(call => call.method === 'POST'), false)
    await view.click(view.field('sdk-profile-save'))
    const [saved] = s.list()
    assert.deepEqual(saved.fields, [...original.fields.slice(1), { ...original.fields[0], name: '主文件' }])
    assert.deepEqual(saved.build, original.build)
    await view.click(view.field('sdk-profile-cancel'))
    await view.click(view.field('sdk-profile-go'))
    assert.equal(view.field('sdk-field-3-id').value, 'source')
  } finally { await disposeAll(view) }
})

test('UI-04:方向键移动字段后焦点跟随，取消编辑后重开恢复原序', async () => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  try {
    await view.click(view.field('sdk-profile-go'))
    assert.equal(handles(view.host).length, 4)
    const grip = handles(view.host)[3]
    let revealed = false
    grip.scrollIntoView = () => { revealed = true }
    await press(view.React, grip, 'ArrowUp')
    assert.equal(view.field('sdk-field-2-id').value, 'programArgs')
    assert.equal(view.dom.document.activeElement, handles(view.host)[2])
    assert.ok(revealed, '即使字段复用原焦点节点，也要将手柄滚入视野')
    await view.click(view.field('sdk-profile-cancel'))
    await view.click(view.field('sdk-profile-go'))
    assert.equal(view.field('sdk-field-2-id').value, 'buildArgs')
    assert.equal(view.calls.some(call => call.method === 'POST'), false)
  } finally { await disposeAll(view) }
})

test('UI-04:新增普通 CLI 类型走独立 POST,字段增删与可选/必填可编辑', async () => {
  const s = store([])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  await view.click(view.field('sdk-profile-add'))
  await view.type(view.field('sdk-profile-name'), 'My CLI')
  await view.type(view.field('sdk-profile-id'), 'my-cli')
  await view.type(view.field('sdk-run-executable'), 'mycli')
  await view.type(view.field('sdk-run-args'), 'run --name "a b"')
  await view.click(view.field('sdk-field-add'))
  assert.equal(handles(view.host).length, 0)
  await view.type(view.field('sdk-field-0-id'), 'source')
  await view.type(view.field('sdk-field-0-name'), 'Source')
  await view.select(view.field('sdk-field-0-type'), 'path')
  await view.click(view.field('sdk-field-0-required-run'))
  await view.click(view.field('sdk-field-0-optional'))
  await view.click(view.field('sdk-field-add'))
  await view.type(view.field('sdk-field-1-id'), 'programArgs')
  await view.type(view.field('sdk-field-1-name'), 'Args')
  await view.select(view.field('sdk-field-1-type'), 'args')
  await view.click(view.field('sdk-field-1-optional'))
  await view.click(view.field('sdk-profile-save'))
  const save = view.calls.find((call) => call.path === '/sdk-profiles' && call.method === 'POST')
  assert.ok(save !== undefined, '保存发 POST /sdk-profiles')
  const profile = JSON.parse(save.body).profile
  assert.equal(profile.id, 'my-cli')
  assert.equal(profile.name, 'My CLI')
  assert.deepEqual(profile.run, { executable: 'mycli', args: ['run', '--name', 'a b'] })
  assert.deepEqual(profile.fields.map((field) => [field.id, field.type, field.optional === true]), [['source', 'path', true], ['programArgs', 'args', true]])
  assert.equal(profile.fields[0].requiredFor.includes('run'), true)
  assert.equal(s.list().length, 1)
  assert.equal(view.field('sdk-profile-status').textContent, '已保存')
  await disposeAll(view)
})

test('UI-04:枚举与开关字段按选择类型编辑,选项与参数片段随保存回写', async () => {
  const s = store([])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  await view.click(view.field('sdk-profile-add'))
  await view.type(view.field('sdk-profile-name'), 'Enum CLI')
  await view.type(view.field('sdk-profile-id'), 'enum-cli')
  await view.type(view.field('sdk-run-executable'), 'tool')
  await view.click(view.field('sdk-field-add'))
  await view.type(view.field('sdk-field-0-id'), 'mode')
  await view.type(view.field('sdk-field-0-name'), '模式')
  await view.select(view.field('sdk-field-0-type'), 'enum')
  await view.click(view.field('sdk-field-0-options-edit'))
  await view.type(view.field('sdk-field-0-options-editor').querySelector('textarea'), 'fast|快速|-O2\nsafe|安全|--safe "a b"')
  await view.click(view.field('sdk-field-0-options-done'))
  await view.click(view.field('sdk-field-add'))
  await view.type(view.field('sdk-field-1-id'), 'verbose')
  await view.type(view.field('sdk-field-1-name'), '详细')
  await view.select(view.field('sdk-field-1-type'), 'switch')
  await view.type(view.field('sdk-field-1-args'), '--verbose -v')
  await view.click(view.field('sdk-profile-save'))
  const profile = JSON.parse(view.calls.find((call) => call.path === '/sdk-profiles' && call.method === 'POST').body).profile
  assert.deepEqual(profile.fields[0].options, [
    { value: 'fast', name: '快速', args: ['-O2'] },
    { value: 'safe', name: '安全', args: ['--safe', 'a b'] },
  ])
  assert.deepEqual(profile.fields[1].args, ['--verbose', '-v'])
  await disposeAll(view)
})

test('UI-04:修改已有高级定义保留未知字段、命令引用与原型', async () => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  await view.click(view.field('sdk-profile-go'))
  assert.equal(view.field('sdk-profile-form') !== null, true, '选中后出现编辑表单')
  assert.equal(view.field('sdk-run-executable').value, '{output}', '命令可执行文件引用按字段回显')
  await view.type(view.field('sdk-profile-name'), 'Go 改名')
  await view.click(view.field('sdk-profile-save'))
  const saved = JSON.parse(view.calls.find((call) => call.path === '/sdk-profiles' && call.method === 'POST').body).profile
  assert.equal(saved.name, 'Go 改名')
  assert.deepEqual(saved.xAdvanced, { keep: true })
  assert.deepEqual(saved.run, { executable: { field: 'output' }, args: [{ spread: 'programArgs' }] })
  assert.deepEqual(saved.build, { executable: 'go', args: ['build', { spread: 'buildArgs' }, '-o', { field: 'output' }, { field: 'source' }] })
  assert.deepEqual(saved.fields, goProfile().fields)
  await disposeAll(view)
})

test('闭环 03：新增已有标识会提示冲突，不能覆盖已有命令', async t => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  t.after(() => disposeAll(view))
  await view.mount()
  await view.click(view.field('sdk-profile-add'))
  await view.type(view.field('sdk-profile-name'), '其他命令')
  await view.type(view.field('sdk-profile-id'), ' go ')
  await view.type(view.field('sdk-run-executable'), 'other')
  await view.click(view.field('sdk-profile-save'))
  assert.equal(view.calls.some(call => call.method === 'POST'), false)
  assert.match(view.field('sdk-profile-error').textContent, /已存在/)
  assert.equal(view.field('sdk-run-executable').value, 'other')
  assert.deepEqual(s.list(), [goProfile()])
})

test('闭环 03：冲突仅更新目录，保留草稿和编辑基准，取消重选可获取最新定义', async t => {
  let original = goProfile()
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: (_, init) => init.method === 'POST'
    ? { ok: false, field: 'id', reason: '类型已变更' } : { ok: true, sdkProfiles: [original] } })
  t.after(() => disposeAll(view))
  await view.mount()
  await view.click(view.field('sdk-profile-go'))
  await view.type(view.field('sdk-profile-name'), '草稿')
  original = { ...original, name: '外部' }
  await view.click(view.field('sdk-profile-save'))
  assert.equal(view.field('sdk-profile-name').value, '草稿')
  await view.click(view.field('sdk-profile-save'))
  assert.deepEqual(view.calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body).base), [goProfile(), goProfile()])
  await view.click(view.field('sdk-profile-cancel'))
  await view.click(view.field('sdk-profile-go'))
  assert.equal(view.field('sdk-profile-name').value, '外部')
})

test('闭环 03：编辑原 ID 只读，连续编辑分别基于打开时和上次成功保存的定义', async t => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  t.after(() => disposeAll(view))
  await view.mount()
  await view.click(view.field('sdk-profile-go'))
  assert.equal(view.field('sdk-profile-id').readOnly, true)
  for (const name of ['Go 甲', 'Go 乙']) {
    await view.type(view.field('sdk-profile-name'), name)
    await view.click(view.field('sdk-profile-save'))
  }
  const writes = view.calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body))
  assert.deepEqual(writes.map(item => item.base), [goProfile(), { ...goProfile(), name: 'Go 甲' }])
  assert.equal(s.list()[0].name, 'Go 乙')
})

test('闭环 23：清空已存开关参数后重开仍为空，清空枚举选项不能提交旧值', async t => {
  const s = store([{
    id: 'demo', schemaVersion: 1, name: '演示', run: { executable: 'tool', args: [{ field: 'watch' }, { field: 'mode' }] },
    fields: [{ id: 'watch', type: 'switch', name: '观察', args: ['--watch'] },
      { id: 'mode', type: 'enum', name: '模式', options: [{ name: '快速', value: 'fast', args: ['--fast'] }] }],
  }])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  t.after(() => disposeAll(view))
  await view.mount()
  await view.click(view.field('sdk-profile-demo'))
  await view.type(view.field('sdk-field-0-args'), '')
  await view.click(view.field('sdk-profile-save'))
  assert.deepEqual(s.list()[0].fields[0].args, [])
  await view.click(view.field('sdk-profile-cancel'))
  await view.click(view.field('sdk-profile-demo'))
  assert.equal(view.field('sdk-field-0-args').value, '')
  await view.click(view.field('sdk-field-1-options-edit'))
  await view.type(view.field('sdk-field-1-options-editor').querySelector('textarea'), '')
  await view.click(view.field('sdk-field-1-options-done'))
  await view.click(view.field('sdk-profile-save'))
  assert.match(view.field('sdk-profile-error').textContent, /枚举字段必须提供选项/)
  assert.equal(view.calls.filter(call => call.method === 'POST').length, 1)
})

test('UI-04:删除类型带 profileId 查询串与确认框,取消不发请求', async () => {
  const s = store([goProfile()])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  await view.click(view.field('sdk-profile-delete-go'))
  assert.ok(view.field('sdk-profile-delete-confirm') !== null, '删除前确认')
  const cancel = [...view.field('sdk-profile-delete-confirm').querySelectorAll('button')].find((node) => node.textContent === '取消')
  await view.click(cancel)
  assert.equal(view.calls.some((call) => call.method === 'DELETE'), false)
  await view.click(view.field('sdk-profile-delete-go'))
  await view.click(view.field('sdk-profile-delete-confirm-button'))
  const call = view.calls.find((item) => item.method === 'DELETE')
  assert.equal(call.path, '/sdk-profiles?profileId=go')
  assert.equal(s.list().length, 0)
  await disposeAll(view)
})

test('UI-04:校验失败按服务端 field/reason 定位并保留草稿', async () => {
  const s = store([])
  let reject = true
  const view = createHarness({
    sectionFactory: createSdkProfiles,
    replyOf: (path, init) => {
      if (path === '/sdk-profiles' && init.method === 'POST' && reject) {
        return { ok: false, field: 'fields[0]', reason: '字段标识重复' }
      }
      return s.replyOf(path, init)
    },
  })
  await view.mount()
  await view.click(view.field('sdk-profile-add'))
  await view.type(view.field('sdk-profile-name'), 'Bad')
  await view.type(view.field('sdk-profile-id'), 'bad')
  await view.type(view.field('sdk-run-executable'), 'bad')
  await view.click(view.field('sdk-profile-save'))
  assert.equal(view.field('sdk-profile-error').textContent, '字段标识重复')
  assert.equal(view.field('sdk-profile-name').value, 'Bad', '失败不改草稿')
  await disposeAll(view)
})

test('UI-04:命令模板位于其他设置页签，挂载仍加载类型定义供 SDK 类型候选', async () => {
  const s = store([goProfile()])
  const view = createHarness({
    sectionFactory: (deps) => createSettingsSection(deps),
    replyOf: (path, init) => {
      if (path === '/targets') return { ok: true, targets: [] }
      if (path === '/sdks') return { ok: true, items: [] }
      if (path === '/settings') return { ok: true, settings: { logMemoryLimitMiB: 16, min: 1, max: 256, default: 16 } }
      if (path === '/environments') return { wsl: { available: false }, docker: { available: false }, remote: [] }
      return s.replyOf(path, init)
    },
  })
  await view.mount()
  // 模板管理在隐藏的其他设置面板中挂载:仍只加载一次类型定义,SDK 类型候选立即可用
  const tabs = [...view.host.querySelectorAll('[role="tablist"][aria-label="运行看板设置"] [role="tab"]')]
  assert.equal(/SDK/.test(tabs[0].textContent), true, '第一个页签是 SDK')
  assert.equal(view.calls.filter((call) => call.path === '/sdk-profiles' && call.method === 'GET').length, 1)
  assert.equal(view.field('sdk-type').querySelector('option[value="go"]').textContent, 'Go')
  const templates = view.field('sdk-templates')
  assert.ok(templates.querySelector('summary'))
  assert.equal(templates.closest('[role="tabpanel"]').id, tabs[2].getAttribute('aria-controls'), '命令模板位于其他设置面板')
  await view.click(tabs[2])
  assert.equal(templates.closest('[role="tabpanel"]').hidden, false, '切到其他设置后模板可见')
  assert.ok(templates.querySelector('[data-settings="sdk-profiles-list"]'), '模板管理随页签展开可用')
  await view.click(templates.querySelector('summary'))
  await view.click(view.field('sdk-profile-go'))
  await view.click(view.field('sdk-profile-copy'))
  await view.click(view.field('sdk-profile-save'))
  await view.click(tabs[0])
  assert.ok(view.field('sdk-type').querySelector('option[value="go-copy"]'), '保存后的类型成为 SDK 类型候选')
  await view.click(tabs[2])
  await view.click(view.field('sdk-profile-delete'))
  await view.click(view.field('sdk-profile-delete-confirm-button'))
  await view.click(tabs[0])
  assert.equal(view.field('sdk-type').querySelector('option[value="go-copy"]'), null, '删除后的类型从 SDK 类型候选移除')
  await disposeAll(view)
})

test('类型定义层次:默认只显示列表,新增、查看与复制按需展开编辑区', async () => {
  const s = store([{ ...goProfile(), builtin: true }])
  const view = createHarness({ sectionFactory: createSdkProfiles, replyOf: s.replyOf })
  await view.mount()
  try {
    const editor = () => view.field('sdk-profile-editor')
    assert.ok(editor() !== null, '组件提供独立编辑区容器')
    assert.equal(editor().hidden, true, '挂载后编辑区收起')
    assert.equal(view.field('sdk-profile-go').getAttribute('aria-expanded'), 'false')
    await view.click(view.field('sdk-profile-add'))
    assert.equal(editor().hidden, false, '新增类型展开编辑区')
    assert.equal(view.field('sdk-profile-add').getAttribute('aria-expanded'), 'true')
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-name'), '展开后焦点进入首个字段')
    await view.click(view.field('sdk-profile-cancel'))
    assert.equal(editor().hidden, true, '取消收起编辑区')
    assert.equal(view.field('sdk-profile-add').getAttribute('aria-expanded'), 'false')
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-add'), '收起后焦点回到新增按钮')
    await view.click(view.field('sdk-profile-go'))
    assert.equal(editor().hidden, false, '点列表条目展开类型定义')
    assert.equal(view.field('sdk-profile-go').getAttribute('aria-expanded'), 'true')
    assert.equal(view.field('sdk-profile-form').disabled, true, '内置类型展开后仍只读')
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-editor').querySelector('.rd-settings-editor__title'), '只读类型没有可聚焦字段时焦点进入编辑区标题')
    await view.click(view.field('sdk-profile-copy'))
    assert.equal(editor().hidden, false, '复制后继续在编辑区自定义')
    assert.equal(view.field('sdk-profile-form').disabled, false)
    assert.equal(view.field('sdk-profile-name').value, 'Go 副本')
    await view.click(view.field('sdk-profile-cancel'))
    assert.equal(editor().hidden, true)
    assert.equal(view.field('sdk-profile-go').getAttribute('aria-expanded'), 'false')
    assert.equal(view.field('sdk-profile-go').getAttribute('aria-current'), null, '取消后清除类型选中')
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-go'), '取消后焦点回到原类型条目')
    await view.click(view.field('sdk-profile-go'))
    view.field('sdk-profile-add').focus()
    await view.click(view.field('sdk-profile-add'))
    assert.equal(editor().hidden, false, '编辑区已展开时新增类型仍保持展开')
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-name'), '编辑区已展开时新增也聚焦首个字段')
    await view.click(view.field('sdk-profile-cancel'))
    assert.equal(view.dom.document.activeElement, view.field('sdk-profile-add'), '再次取消后焦点回到新增按钮')
    assert.equal(view.calls.filter(call => call.method === 'POST' && call.path === '/sdk-profiles').length, 0, '展开与取消不发保存请求')
  } finally { await disposeAll(view) }
})
