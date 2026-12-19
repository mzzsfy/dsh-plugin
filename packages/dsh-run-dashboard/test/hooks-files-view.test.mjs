// UI-03 脚本项二选一:脚本文本与脚本文件是同一 kind 的两种输入形态。
// 覆盖形态切换、文件四字段、解释器必填提示、参数按 argument-line 解析且保留尾随空格输入、
// 旧文本脚本保留、禁用、排序,以及保存后重开(以序列化 JSON 模拟持久层)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createRunHooks, hooksOfDraft } from '../src/client-run-hooks.js'

let shared = null
function rig() {
  if (shared === null) {
    enableAct()
    shared = { dom: installDom(), React: loadReact(), ReactDOM: loadReactDom() }
  }
  return shared
}

const configs = () => [
  { configId: 'self', label: '订单服务' },
  { configId: 'gen', label: '生成数据' },
]

function mount(initialDraft, options = {}) {
  const { React, ReactDOM, dom } = rig()
  const h = React.createElement
  const hooks = { useState: React.useState, useRef: React.useRef }
  const RunHooks = createRunHooks({ h, hooks, toolIcon: () => null })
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
    async type(node, value) {
      assert.ok(node, '要输入的节点存在')
      await React.act(async () => {
        const proto = node.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await refresh()
    },
    async blur(node) {
      await React.act(async () => { node.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true })) })
      await refresh()
    },
    row: (index) => host.querySelector(`.rd-hooks__row[data-hook-row="${index}"]`),
    action: (name) => host.querySelector(`[data-hook-action="${name}"]`),
    kindOption: (kind) => host.querySelector(`.rd-hooks__kind-menu [data-hook-kind="${kind}"]`),
    field: (name) => host.querySelector(`[data-hook-field="${name}"]`),
    formRadio: (value) => host.querySelector(`[data-hook-field="scriptForm"][value="${value}"]`),
    async dispose() {
      await React.act(async () => root.unmount())
      host.remove()
      disableAct()
    },
  }
}

async function openScriptEditor(view, index = 0) {
  await view.click(view.row(index))
  await view.click(view.action('edit'))
}

test('新增脚本仍只有三类;脚本编辑区提供「脚本文本 / 脚本文件」二选一', async () => {
  const view = mount({ hooks: [] })
  await view.mount()
  await view.click(view.action('add'))
  const kinds = [...view.host.querySelectorAll('.rd-hooks__kind-menu [data-hook-kind]')].map((node) => node.getAttribute('data-hook-kind'))
  assert.deepEqual(kinds, ['build', 'reference', 'script'])
  assert.equal(view.host.querySelectorAll('.rd-hooks__kind-menu [data-hook-kind="script"]').length, 1)
  await view.click(view.kindOption('script'))
  const radios = [...view.host.querySelectorAll('[data-hook-field="scriptForm"]')]
  assert.deepEqual(radios.map((node) => node.value), ['text', 'file'])
  assert.equal(radios.find((node) => node.value === 'text').checked, true)
  assert.ok(view.field('command'))
  await view.dispose()
})

test('切到脚本文件写入文件四字段,切回文本保留 {kind,command}', async () => {
  const view = mount({ hooks: [] })
  await view.mount()
  await view.click(view.action('add'))
  await view.click(view.kindOption('script'))
  await view.click(view.formRadio('file'))
  assert.deepEqual(view.currentDraft().hooks[0], {
    kind: 'script', file: '', interpreter: '', interpreterArgs: [], args: [],
  })
  assert.ok(view.field('file'))
  assert.ok(view.field('interpreter'))
  assert.ok(view.field('interpreterArgs'))
  assert.ok(view.field('args'))
  assert.equal(view.field('command'), null)
  await view.click(view.formRadio('text'))
  assert.deepEqual(view.currentDraft().hooks[0], { kind: 'script', command: '' })
  await view.dispose()
})

test('脚本文件:填路径、解释器,参数按 argument-line 解析,文本显式保留', async () => {
  const view = mount({ hooks: [] })
  await view.mount()
  await view.click(view.action('add'))
  await view.click(view.kindOption('script'))
  await view.click(view.formRadio('file'))
  await view.type(view.field('file'), 'scripts/run.sh')
  await view.type(view.field('interpreter'), '/usr/bin/bash')
  await view.type(view.field('interpreterArgs'), '-e -o "pipe fail"')
  await view.type(view.field('args'), '--name "hello world" -v')
  assert.deepEqual(view.currentDraft().hooks[0], {
    kind: 'script',
    file: 'scripts/run.sh',
    interpreter: '/usr/bin/bash',
    interpreterArgs: ['-e', '-o', 'pipe fail'],
    args: ['--name', 'hello world', '-v'],
  })
  assert.equal(view.row(0).textContent.includes('scripts/run.sh'), true)
  await view.dispose()
})

test('解释器路径必填:空或空白时给出提示,填写后消失', async () => {
  const view = mount({ hooks: [{ kind: 'script', file: 'run.sh', interpreter: '  ', interpreterArgs: [], args: [] }] })
  await view.mount()
  await openScriptEditor(view)
  assert.equal(view.formRadio('file').checked, true)
  assert.ok(view.host.querySelector('[data-hook-error="interpreter"]'))
  await view.type(view.field('interpreter'), 'python3')
  assert.equal(view.host.querySelector('[data-hook-error="interpreter"]'), null)
  assert.equal(view.currentDraft().hooks[0].interpreter, 'python3')
  await view.dispose()
})

test('参数输入保留尾随空格与未闭合引号,失焦后按规范格式回显,连续输入控件不重建', async () => {
  const view = mount({ hooks: [{ kind: 'script', file: 'a.sh', interpreter: 'bash', interpreterArgs: [], args: [] }] })
  await view.mount()
  await openScriptEditor(view)
  const firstNode = view.field('args')
  await view.type(firstNode, 'one ')
  assert.equal(view.field('args'), firstNode, '输入后输入框节点未重建')
  assert.equal(view.field('args').value, 'one ')
  assert.deepEqual(view.currentDraft().hooks[0].args, ['one'])
  await view.type(view.field('args'), 'one two ')
  assert.equal(view.field('args'), firstNode, '连续输入后输入框节点未重建')
  assert.equal(view.field('args').value, 'one two ')
  assert.deepEqual(view.currentDraft().hooks[0].args, ['one', 'two'])
  await view.type(view.field('args'), 'a "b c')
  assert.equal(view.field('args'), firstNode, '未闭合引号输入后输入框节点未重建')
  assert.deepEqual(view.currentDraft().hooks[0].args, ['a', '"b c'])
  assert.equal(view.field('args').value, 'a "b c')
  await view.blur(view.field('args'))
  assert.equal(view.field('args'), firstNode)
  assert.equal(view.field('args').value, 'a "\\"b c"')
  await view.dispose()
})

test('旧脚本文本脚本原样打开为文本形态并保持 {kind,command}', async () => {
  const legacy = { kind: 'script', command: 'echo old' }
  const view = mount({ hooks: [legacy] })
  await view.mount()
  await openScriptEditor(view)
  assert.equal(view.formRadio('text').checked, true)
  assert.equal(view.field('command').value, 'echo old')
  await view.type(view.field('command'), 'echo old\nls')
  assert.deepEqual(view.currentDraft().hooks[0], { kind: 'script', command: 'echo old\nls' })
  await view.dispose()
})

test('旧 beforeRun 仍转换为文本脚本,因带 file 的项被识别为脚本文件', async () => {
  const view = mount({ build: { command: 'x' }, beforeRun: ['npm test'] })
  await view.mount()
  assert.equal(view.row(1).getAttribute('data-hook-kind'), 'script')
  assert.equal(view.row(1).textContent.includes('npm test'), true)
  assert.equal(hooksOfDraft({ hooks: [{ kind: 'script', file: 'a.js', interpreter: 'node', interpreterArgs: [], args: [] }] })[0].file, 'a.js')
  await view.dispose()
})

test('文件脚本与文本脚本混排:排序后保存再重开,顺序与各字段不变', async () => {
  const saved = [
    { kind: 'build' },
    { kind: 'script', file: 'check.js', interpreter: 'node', interpreterArgs: ['--no-warnings'], args: ['two words', ''] },
    { kind: 'script', command: 'echo text' },
    { kind: 'reference', configId: 'gen' },
  ]
  const view = mount({ hooks: saved })
  await view.mount()
  await view.click(view.row(1))
  await view.click(view.action('down'))
  assert.deepEqual(view.currentDraft().hooks, [saved[0], saved[2], saved[1], saved[3]])
  const persisted = JSON.parse(JSON.stringify(view.currentDraft().hooks))
  await view.dispose()

  const reopened = mount({ hooks: persisted })
  await reopened.mount()
  assert.deepEqual(reopened.currentDraft().hooks, [saved[0], saved[2], saved[1], saved[3]])
  assert.equal(reopened.row(1).textContent.includes('echo text'), true)
  assert.equal(reopened.row(2).textContent.includes('check.js'), true)
  await openScriptEditor(reopened, 2)
  assert.equal(reopened.formRadio('file').checked, true)
  assert.equal(reopened.field('file').value, 'check.js')
  assert.equal(reopened.field('interpreter').value, 'node')
  assert.equal(reopened.field('interpreterArgs').value, '--no-warnings')
  assert.equal(reopened.field('args').value, '"two words" ""')
  await reopened.dispose()
})

test('只有文件字段(缺 interpreter/args)的脚本仍可编辑且不丢字段', async () => {
  const view = mount({ hooks: [{ kind: 'script', file: 'run.sh' }] })
  await view.mount()
  await openScriptEditor(view)
  assert.equal(view.formRadio('file').checked, true)
  assert.equal(view.field('interpreter').value, '')
  assert.equal(view.field('interpreterArgs').value, '')
  assert.equal(view.field('args').value, '')
  await view.type(view.field('interpreter'), 'bash')
  assert.deepEqual(view.currentDraft().hooks[0], {
    kind: 'script', file: 'run.sh', interpreter: 'bash', interpreterArgs: [], args: [],
  })
  await view.dispose()
})

test('disabled 时脚本项不可编辑且不渲染输入控件', async () => {
  const view = mount({ hooks: [
    { kind: 'script', file: 'a.sh', interpreter: 'bash', interpreterArgs: [], args: [] },
    { kind: 'script', command: 'echo hi' },
  ] }, { disabled: true })
  await view.mount()
  assert.equal(view.action('add').disabled, true)
  await view.click(view.row(0))
  assert.equal(view.action('edit').disabled, true)
  assert.equal(view.host.querySelector('[data-hook-editor="script"]'), null)
  await view.dispose()
})
