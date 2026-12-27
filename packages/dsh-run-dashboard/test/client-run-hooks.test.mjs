// UI-03 启动前任务:三类增删改、拖动排序、引用缺失保留与构建模式。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createRunHooks } from '../src/client-run-hooks.js'
import { drag, handles, press } from './helpers/draft-sort.mjs'

let shared = null
function rig() {
  enableAct()
  if (shared === null) {
    shared = { dom: installDom(), React: loadReact(), ReactDOM: loadReactDom() }
  }
  return shared
}

const configs = () => [
  { configId: 'self', label: '订单服务' },
  { configId: 'gen', label: '生成数据' },
  { configId: 'check', label: '检查资源' },
]

function mount(initialDraft, options = {}) {
  const { React, ReactDOM, dom } = rig()
  const h = React.createElement
  const RunHooks = createRunHooks({ h, hooks: React, toolIcon: () => null })
  let draft = { configId: 'self', ...initialDraft }
  const edits = []
  let root
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const render = () => root.render(h(RunHooks, {
    draft,
    configs: options.configs ?? configs(),
    profile: options.profile === undefined ? { id: 'go', build: { executable: 'go' } } : options.profile,
    onEdit: (patch) => { edits.push(patch); draft = { ...draft, ...patch }; render() },
    disabled: options.disabled === true,
  }))
  root = ReactDOM.createRoot(host)
  const refresh = () => settleOnce(React, 4)
  return {
    host,
    edits,
    currentDraft: () => draft,
    text: () => host.textContent ?? '',
    async mount() {
      await React.act(async () => { render() })
      await refresh()
    },
    async click(node) {
      assert.ok(node, '要点击的节点存在')
      await React.act(async () => { node.click() })
      await refresh()
    },
    async select(node, value) {
      assert.ok(node, '要选择的节点存在')
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await refresh()
    },
    async type(node, value) {
      assert.ok(node, '要输入的节点存在')
      await React.act(async () => {
        const proto = node.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await refresh()
    },
    row: (index) => host.querySelector(`.rd-hooks__row[data-hook-row="${index}"]`),
    action: (name) => host.querySelector(`[data-hook-action="${name}"]`),
    kindOption: (kind) => host.querySelector(`.rd-hooks__kind-menu [data-hook-kind="${kind}"]`),
    async dispose() {
      await React.act(async () => root.unmount())
      host.remove()
      disableAct()
    },
  }
}

test('缺省列表不读取配置顶层的准备命令', async () => {
  const view = mount({ build: { command: 'npm run build' }, beforeRun: ['npm test', 'echo done'] })
  await view.mount()
  assert.equal(view.row(0), null)
  await view.dispose()
})

test('已有 hooks 优先于旧字段;空列表显示提示', async () => {
  const empty = mount({ hooks: [] }, {})
  await empty.mount()
  assert.ok(empty.text().includes('启动前没有要运行的任务'))
  await empty.dispose()
  const view = mount({ hooks: [{ kind: 'script', command: 'make' }], build: { command: 'x' }, beforeRun: ['y'] })
  await view.mount()
  assert.equal(view.row(0).getAttribute('data-hook-kind'), 'script')
  assert.ok(view.row(0).textContent.includes('make'))
  assert.equal(view.row(1), null)
  await view.dispose()
})

test('新增三类:构建只能一次,引用排除自身,脚本支持文本', async () => {
  const view = mount({ hooks: [] })
  await view.mount()
  // 构建
  await view.click(view.action('add'))
  await view.click(view.kindOption('build'))
  assert.deepEqual(view.edits.at(-1).hooks, [{ kind: 'build' }])
  // 构建已存在:再次打开菜单时该项禁用
  await view.click(view.action('add'))
  assert.equal(view.kindOption('build').disabled, true)
  assert.ok((view.kindOption('build').getAttribute('title') ?? '').length > 0)
  await view.click(view.action('add'))
  // 引用
  await view.click(view.action('add'))
  await view.click(view.kindOption('reference'))
  await view.click(view.row(1))
  await view.click(view.action('edit'))
  const select = view.host.querySelector('[data-hook-field="configId"]')
  const values = [...select.querySelectorAll('option')].map((option) => option.value)
  assert.equal(values.includes('self'), false)
  assert.equal(values.includes('gen'), true)
  await view.select(select, 'gen')
  assert.deepEqual(view.currentDraft().hooks[1], { kind: 'reference', configId: 'gen' })
  // 脚本
  await view.click(view.action('add'))
  await view.click(view.kindOption('script'))
  await view.click(view.row(2))
  await view.click(view.action('edit'))
  await view.type(view.host.querySelector('[data-hook-field="command"]'), 'echo hi\nls')
  assert.deepEqual(view.currentDraft().hooks[2], { kind: 'script', command: 'echo hi\nls' })
  await view.dispose()
})

test('编辑、拖动插入、删除', async () => {
  const view = mount({ hooks: [
    { kind: 'script', command: 'one' },
    { kind: 'reference', configId: 'gen' },
    { kind: 'script', command: 'three' },
  ] })
  await view.mount()
  assert.equal(view.action('up'), null)
  assert.equal(view.action('down'), null)
  // 编辑文本
  await view.click(view.row(0))
  await view.click(view.action('edit'))
  await view.type(view.host.querySelector('[data-hook-field="command"]'), 'one-edited')
  assert.equal(view.currentDraft().hooks[0].command, 'one-edited')
  // 编辑引用
  await view.click(view.row(1))
  await view.click(view.action('edit'))
  await view.select(view.host.querySelector('[data-hook-field="configId"]'), 'check')
  assert.equal(view.currentDraft().hooks[1].configId, 'check')
  await drag(rig().React, view.host, 1, 2, 'after')
  assert.deepEqual(view.currentDraft().hooks.map((item) => item.kind), ['script', 'script', 'reference'])
  assert.equal(view.row(2).getAttribute('aria-pressed'), 'true')
  await drag(rig().React, view.host, 2, 1, 'before')
  assert.deepEqual(view.currentDraft().hooks.map((item) => item.kind), ['script', 'reference', 'script'])
  // 删除
  await view.click(view.row(2))
  assert.equal(view.action('remove').disabled, false)
  await view.click(view.action('remove'))
  assert.deepEqual(view.currentDraft().hooks.map((item) => item.command ?? item.configId), ['one-edited', 'check'])
  await view.dispose()
})

const scripts = (...commands) => ({ hooks: commands.map(command => ({ kind: 'script', command })) })

test('跨行插入时，编辑与选中各自跟随原任务，重复脚本也不串行', async () => {
  const view = mount(scripts('first', 'same', 'same', 'last'))
  await view.mount()
  try {
    await view.click(view.row(1))
    await view.click(view.action('edit'))
    await view.type(view.host.querySelector('textarea'), 'same!')
    await view.type(view.host.querySelector('textarea'), 'same')
    await view.click(view.row(2))
    await drag(rig().React, view.host, 0, 3, 'after')
    assert.deepEqual(view.currentDraft().hooks.map(item => item.command), ['same', 'same', 'last', 'first'])
    assert.equal(view.row(1).getAttribute('aria-pressed'), 'true')
    assert.equal(view.host.querySelector('textarea').value, 'same')
    await view.type(view.host.querySelector('textarea'), 'changed')
    assert.equal(view.currentDraft().hooks[0].command, 'changed')
  } finally { await view.dispose() }
})

test('拖动后接着按方向键时继续移动原任务，不误动原位置的任务', async () => {
  const view = mount(scripts('one', 'two', 'three'))
  await view.mount()
  try {
    const { React, dom } = rig()
    await drag(React, view.host, 2, 0, 'before')
    await press(React, dom.document.activeElement, 'ArrowDown')
    assert.deepEqual(view.currentDraft().hooks.map(item => item.command), ['one', 'three', 'two'])
  } finally { await view.dispose() }
})

test('原位、取消或列表外松手均不把旧启动前步骤写进草稿', async () => {
  const view = mount(scripts('one', 'two'))
  await view.mount()
  try {
    for (const end of ['Escape', 'blur', 'pointercancel', 'outside']) {
      await drag(rig().React, view.host, 0, 1, 'after', end)
    }
    await drag(rig().React, view.host, 0, 1, 'before')
    assert.equal(view.edits.length, 0)
  } finally { await view.dispose() }
})

test('长列表拖出窗口松手，不会命中被裁剪的任务', async () => {
  const view = mount(scripts('one', 'two', 'three'))
  await view.mount()
  try {
    await drag(rig().React, view.host, 2, 0, 'before', 'offscreen')
    assert.equal(view.edits.length, 0)
  } finally { await view.dispose() }
})

test('拖动时指针不动、列表滚动，插入线与松手结果一致', async () => {
  const view = mount(scripts('one', 'two', 'three'))
  await view.mount()
  try {
    await drag(rig().React, view.host, 0, 1, 'after', 'scroll')
    assert.deepEqual(view.currentDraft().hooks.map(item => item.command), ['two', 'three', 'one'])
  } finally { await view.dispose() }
})

test('边缘自动滚动跨过行中线，在下一次滚动事件前就能按预览松手', async () => {
  const view = mount(scripts('one', 'two', 'three', 'four'))
  await view.mount()
  try {
    await drag(rig().React, view.host, 0, 2, 'before', 'edge')
    assert.deepEqual(view.currentDraft().hooks.map(item => item.command), ['two', 'three', 'one', 'four'])
  } finally { await view.dispose() }
})

test('方向键仅在手柄上排序，焦点跟随，边界不提交', async () => {
  const view = mount(scripts('a', 'b', 'c'))
  await view.mount()
  try {
    const { React, dom } = rig()
    assert.equal(handles(view.host).length, 3)
    await press(React, handles(view.host)[0], 'ArrowUp')
    await press(React, handles(view.host)[0], 'ArrowDown')
    assert.equal(dom.document.activeElement, handles(view.host)[1])
    assert.deepEqual(view.currentDraft().hooks.map(item => item.command), ['b', 'a', 'c'])
    assert.equal(view.edits.length, 1)
  } finally { await view.dispose() }
})

test('引用保留缺失项,不悄悄清空', async () => {
  const view = mount({ configId: 'self', hooks: [{ kind: 'reference', configId: 'ghost' }] })
  await view.mount()
  assert.equal(handles(view.host).length, 0)
  await view.click(view.row(0))
  await view.click(view.action('edit'))
  const select = view.host.querySelector('[data-hook-field="configId"]')
  assert.equal(select.value, 'ghost')
  const missing = select.querySelector('option[value="ghost"]')
  assert.ok(missing)
  assert.equal(missing.disabled, true)
  await view.dispose()
})

test('没有构建模板时只能添加自定义构建', async () => {
  const noProfile = mount({ hooks: [] }, { profile: null })
  await noProfile.mount()
  await noProfile.click(noProfile.action('add'))
  assert.equal(noProfile.kindOption('build').disabled, false)
  await noProfile.click(noProfile.kindOption('build'))
  assert.deepEqual(noProfile.currentDraft().hooks, [{ kind: 'build', command: '' }])
  assert.ok(noProfile.host.querySelector('[data-hook-editor="build"] [data-hook-field="command"]'))
  await noProfile.dispose()

  const noBuild = mount({ hooks: [] }, { profile: { id: 'node', run: { executable: 'node' } } })
  await noBuild.mount()
  await noBuild.click(noBuild.action('add'))
  await noBuild.click(noBuild.kindOption('build'))
  assert.deepEqual(noBuild.currentDraft().hooks, [{ kind: 'build', command: '' }])
  await noBuild.dispose()
})

test('构建编辑区：模板与自定义二选一，切回模板不保留参数、目录和超时', async () => {
  const view = mount({ configId: 'self', hooks: [{ kind: 'build' }] })
  await view.mount()
  await view.click(view.row(0))
  await view.click(view.action('edit'))
  const editor = view.host.querySelector('[data-hook-editor="build"]')
  assert.ok(editor)
  const input = key => editor.querySelector(`[data-hook-field="${key}"]`)
  assert.equal(input('command'), null)
  await view.click(editor.querySelector('[data-hook-field="buildForm"][value="custom"]'))
  await view.type(input('command'), 'make')
  await view.type(input('args'), '-j "two words" ""')
  await view.type(input('cwd'), 'sub')
  await view.type(input('timeoutMs'), '1234')
  const hook = { kind: 'build', command: 'make', args: ['-j', 'two words', ''], cwd: 'sub', timeoutMs: 1234 }
  assert.deepEqual(view.currentDraft().hooks, [hook])
  await view.type(input('timeoutMs'), '')
  delete hook.timeoutMs
  assert.deepEqual(view.currentDraft().hooks, [hook])
  await view.click(editor.querySelector('[data-hook-field="buildForm"][value="template"]'))
  assert.deepEqual(view.currentDraft().hooks, [{ kind: 'build' }])
  assert.equal(input('command'), null)
  await view.dispose()
})

test('disabled 时所有操作不可用', async () => {
  const view = mount({ hooks: [{ kind: 'script', command: 'x' }, { kind: 'script', command: 'y' }] }, { disabled: true })
  await view.mount()
  assert.equal(view.action('add').disabled, true)
  await view.click(view.row(0))
  assert.equal(view.action('remove').disabled, true)
  assert.equal(view.action('edit').disabled, true)
  assert.equal(handles(view.host).length, 0)
  assert.equal(view.host.querySelector('[data-hook-field="command"]'), null)
  await view.dispose()
})
