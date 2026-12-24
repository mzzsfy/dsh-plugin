import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// 用真实 React 的 hooks/SSR 渲染扩写组件:验证 hook 顺序与可见性判断,
// 单文件 client.js 无法直接 import 组件,故经 ModuleLoader 桩加载后取注册条目。
const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')

function loadExpandComponents() {
  const slots = []
  let captured = null
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
  }
  const stubDocument = {
    createElement: () => ({
      style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, appendChild() {}, addEventListener() {}, querySelector: () => null,
      querySelectorAll: () => [],
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    documentElement: { appendChild() {} },
    head: { appendChild() {} },
  }
  globalThis.window = {
    __ModuleLoader__: { load(definition) { captured = definition } },
    __navicIcons: { register() {} },
  }
  globalThis.document = stubDocument
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  try {
    runInThisContext(CLIENT_SRC, { filename: 'client.js' })
    assert.ok(captured, 'client.js 必须注册插件')
    const context = {
      get: () => undefined,
      slots: {
        inject: (_name, register) => { register() },
        register: (definition, component) => { slots.push({ definition, component }); return () => {} },
      },
      inject: () => {},
      on: () => () => {},
      effect: () => {},
    }
    const plugin = captured.factory((specifier) => {
      if (specifier === 'react') return React
      if (specifier === '@mzzsfy/dsh-common-tools/client') return { toast: { show() {} } }
      throw new Error('模块表缺依赖:' + specifier)
    })
    plugin.apply(context)
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.MutationObserver = saved.MutationObserver
  }
  const overlay = slots.find(({ definition }) => definition.name === 'shell.overlay'
    && definition.id === 'context-manager-expand')
  const button = slots.find(({ definition }) => definition.name === 'conversation.input.right'
    && definition.id === 'context-manager-expand')
  assert.ok(overlay && button, '扩写悬浮窗与工具栏按钮必须注册')
  return { overlay: overlay.component, button: button.component }
}

function fakeController(snapshot) {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    ensureConfig() {},
    open() {}, close() {}, focus() {}, syncComposer() {},
    setOriginal() {}, editResult() {}, expand() {}, send() { return false },
    cancelAutoSend() { return false }, dispose() {},
  }
}

function snapshot(overrides = {}) {
  return {
    enabled: true, open: true, sessionId: 's1', title: '目标会话', phase: 'draft',
    original: '输入框草稿', result: '', error: '',
    showResult: false, resultStale: false, autoSendRemainingMs: 0,
    composerChanged: false, composerPhase: 'plain',
    focusTarget: 'original', focusSeq: 1, focusReason: 'open',
    ...overrides,
  }
}

test('扩写悬浮窗:关闭时不渲染;结果态同时保留原文与结果并提示直接发送', () => {
  const { overlay } = loadExpandComponents()
  assert.equal(renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({ open: false })),
  })), '')

  const html = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'result', result: '扩写结果', showResult: true,
    })),
  }))
  assert.ok(html.includes('目标会话'))
  assert.ok(html.includes('输入框草稿'))
  assert.ok(html.includes('扩写结果'))
  assert.equal(html.match(/<textarea/g)?.length, 2)
  assert.ok(html.includes('重新生成'))
  assert.ok(html.includes('发送'))
  assert.ok(html.includes('已生成,点「发送」或按 Ctrl/⌘+Enter 或 Alt+Enter 发送'))
  assert.ok(html.includes('Ctrl/⌘+Enter 生成'))
  assert.ok(html.includes('Ctrl/⌘+Enter 或 Alt+Enter 发送'))
  assert.ok(!html.includes('替换输入框'))
  assert.ok(!html.includes('写回'))
  assert.ok(!/<button[^>]*>修改<\/button>/.test(html))
})

test('扩写悬浮窗:风格选择不显示面向持久化的额外提示', () => {
  const { overlay } = loadExpandComponents()
  const html = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'result', result: '扩写结果', showResult: true, style: 'simple',
    })),
  }))
  assert.ok(html.includes('扩写风格'))
  assert.ok(html.includes('简单'))
  assert.ok(html.includes('详细'))
  assert.ok(!html.includes('下次生成生效'))
})

test('扩写悬浮窗:倒计时期间发送按钮显示剩余秒数并出现修改按钮', () => {
  const { overlay } = loadExpandComponents()
  const render = (overrides) => renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'result', result: '扩写结果', showResult: true, ...overrides,
    })),
  }))
  const html = render({ autoSendRemainingMs: 10 * 1000 })
  assert.ok(html.includes('发送 (10s)'))
  assert.match(html, /<button[^>]*>修改<\/button>/)
  assert.ok(html.includes('即将自动发送,点「修改」可取消并编辑结果'))
  assert.ok(html.includes('取消自动发送并聚焦结果编辑'))
  const later = render({ autoSendRemainingMs: 9 * 1000 })
  assert.ok(later.includes('发送 (9s)'))
  assert.ok(later.includes('即将自动发送,点「修改」可取消并编辑结果'))
  assert.ok(!later.includes('9 秒后自动发送'))
  const ended = render({ autoSendRemainingMs: 0 })
  assert.ok(!/<button[^>]*>修改<\/button>/.test(ended))
  assert.ok(ended.includes('>发送</button>'))
})

test('扩写悬浮窗:无结果时只显示原文,失败时保留错误与重试入口', () => {
  const { overlay } = loadExpandComponents()
  const draftHtml = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({ phase: 'draft', showResult: false })),
  }))
  assert.ok(draftHtml.includes('输入框草稿'))
  assert.equal(draftHtml.match(/<textarea/g)?.length, 1)
  assert.ok(!draftHtml.includes('role="alert"'))

  const emptyHtml = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({ phase: 'draft', original: '', showResult: false })),
  }))
  assert.ok(emptyHtml.includes('输入框为空,可直接在这里输入'))

  const failedHtml = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'failed', showResult: true, result: '半截', error: '模型调用失败',
    })),
  }))
  assert.ok(failedHtml.includes('模型调用失败'))
  assert.ok(failedHtml.includes('role="alert"'))
  assert.ok(failedHtml.includes('扩写失败,可重试'))
  assert.ok(failedHtml.includes('半截'))
  assert.ok(failedHtml.includes('输入框草稿'))

  const failedStaleHtml = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'failed', showResult: true, result: '半截', resultStale: true, error: '',
    })),
  }))
  assert.ok(failedStaleHtml.includes('原文已修改,结果可能已过期,编辑结果或重新生成后再发送'))
  const failedStaleSend = failedStaleHtml.match(/<button[^>]*>发送<\/button>/)?.[0] || ''
  assert.ok(failedStaleSend.includes('disabled=""'))
  assert.ok(failedStaleSend.includes('title="编辑结果或重新生成后再发送"'))
})

test('扩写悬浮窗:输入框变化、处理中与结果过期分别提示并禁用发送', () => {
  const { overlay } = loadExpandComponents()
  const render = (overrides) => renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'result', result: '扩写结果', showResult: true, ...overrides,
    })),
  }))
  const changed = render({ composerChanged: true })
  assert.ok(changed.includes('输入框内容已变化,已停止自动发送'))
  assert.ok(changed.includes('disabled=""'))
  const busy = render({ composerPhase: 'submitting' })
  assert.ok(busy.includes('输入框正在处理中,暂不能发送'))
  assert.ok(busy.includes('disabled=""'))
  const stale = render({ resultStale: true })
  assert.ok(stale.includes('原文已修改,结果可能已过期,可重新生成'))
  assert.ok(stale.includes('扩写结果'))
})

test('扩写悬浮窗:扩写中显示流式结果与进度', () => {
  const { overlay } = loadExpandComponents()
  const html = renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({
      phase: 'expanding', result: '半截', showResult: true,
    })),
  }))
  assert.ok(html.includes('正在扩写…'))
  assert.ok(html.includes('半截'))
  assert.ok(html.includes('readOnly=""'))
  assert.ok(html.includes('disabled=""'))
  assert.ok(!html.includes('已生成,点「发送」或按 Ctrl/⌘+Enter 或 Alt+Enter 发送'))
})

test('扩写悬浮窗:加载中、不可用、当前会话模型、自定义覆盖与最近请求回退都有明确文案', () => {
  const { overlay } = loadExpandComponents()
  const render = (model) => renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({ model })),
  }))
  const loading = render({ status: 'loading', session: null, effective: null, source: 'none' })
  assert.ok(loading.includes('当前会话模型'))
  assert.ok(loading.includes('加载中…'))
  assert.ok(!loading.includes('暂不可用'))

  const unavailable = render({ status: 'unavailable', session: null, effective: null, source: 'none' })
  assert.ok(unavailable.includes('当前会话模型'))
  assert.ok(unavailable.includes('暂不可用'))

  const sessionRef = { provider: 'deepseek', model: 'chat' }
  const current = render({ status: 'ready', session: sessionRef, effective: sessionRef, source: 'session' })
  assert.ok(current.includes('deepseek/chat'))
  assert.ok(!current.includes('deepseek / chat'))
  assert.ok(!current.includes('暂不可用'))

  const override = render({
    status: 'ready',
    session: sessionRef,
    effective: { provider: 'custom-provider', model: 'custom-model' },
    source: 'override',
  })
  assert.ok(override.includes('deepseek/chat'))
  assert.ok(override.includes('custom-provider/custom-model'))
  assert.ok(!override.includes('custom-provider / custom-model'))
  assert.ok(override.includes('自定义'))

  const history = render({
    status: 'ready',
    session: null,
    effective: { provider: 'last-provider', model: 'last-model' },
    source: 'history',
  })
  assert.ok(history.includes('暂不可用'))
  assert.ok(history.includes('last-provider/last-model'))
  assert.ok(history.includes('最近请求'))
})

test('扩写悬浮窗:模型名含斜杠时完整展示且不按斜杠拆分', () => {
  const { overlay } = loadExpandComponents()
  const render = (model) => renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot({ model })),
  }))
  const nested = { provider: 'openrouter', model: 'openai/gpt-4o/2024-08-06' }
  const html = render({ status: 'ready', session: nested, effective: nested, source: 'session' })
  assert.ok(html.includes('openrouter/openai/gpt-4o/2024-08-06'))
  assert.ok(!html.includes('openrouter / '), '提供方与模型名之间不得带空格')
  assert.match(
    html,
    /class="cx-expand__model-value"[^>]*title="openrouter\/openai\/gpt-4o\/2024-08-06"/,
    '模型值必须带完整标识的悬停说明',
  )
  assert.ok(html.includes('class="cx-expand__model"'))

  const override = render({
    status: 'ready',
    session: nested,
    effective: { provider: 'custom', model: 'org/custom-model' },
    source: 'override',
  })
  assert.ok(override.includes('custom/org/custom-model'))
  assert.ok(override.includes('扩写使用 custom/org/custom-model(自定义)'))
  assert.ok(!override.includes('custom / '), '附加说明中的模型标识同样使用单斜杠')
  assert.match(override, /class="cx-expand__model-detail"[^>]*title="扩写使用 custom\/org\/custom-model\(自定义\)"/)
})

test('扩写悬浮窗:提供停止生成、复制结果、风格选择与字数统计', () => {
  const { overlay } = loadExpandComponents()
  const render = (overrides) => renderToStaticMarkup(React.createElement(overlay, {
    controller: fakeController(snapshot(overrides)),
  }))
  const resultHtml = render({
    phase: 'result', result: '扩写结果', showResult: true, style: 'simple',
  })
  assert.ok(resultHtml.includes('扩写风格'))
  assert.ok(resultHtml.includes('简单'))
  assert.ok(resultHtml.includes('详细'))
  assert.equal(/<button[^>]*>标准<\/button>/.test(resultHtml), false)
  assert.equal(/<button[^>]*>精简<\/button>/.test(resultHtml), false)
  const simpleTag = resultHtml.match(/<button[^>]*>简单<\/button>/)?.[0] || ''
  assert.ok(simpleTag.includes('aria-pressed="true"'))
  assert.ok(resultHtml.includes('复制结果'))
  assert.ok(resultHtml.includes('5 字符'))
  assert.ok(resultHtml.includes('4 字符'))
  assert.ok(resultHtml.includes('重新生成'))

  const expandingHtml = render({
    phase: 'expanding', result: '半截', showResult: true,
  })
  assert.ok(expandingHtml.includes('停止'))
  assert.ok(expandingHtml.includes('正在扩写…'))
  const copyTag = expandingHtml.match(/<button[^>]*>复制结果<\/button>/)?.[0] || ''
  assert.ok(copyTag.includes('disabled=""'), '生成中禁止复制半截结果')
  const simpleTagWhileExpanding = expandingHtml.match(/<button[^>]*>简单<\/button>/)?.[0] || ''
  assert.ok(simpleTagWhileExpanding.includes('disabled=""'), '生成中禁止切换风格')

  const stoppedHtml = render({
    phase: 'failed', stopped: true, result: '半截', showResult: true, error: '',
  })
  assert.ok(stoppedHtml.includes('已停止生成'))
  assert.ok(!stoppedHtml.includes('扩写失败'))
  assert.ok(stoppedHtml.includes('重新生成'))
  const stoppedCopyTag = stoppedHtml.match(/<button[^>]*>复制结果<\/button>/)?.[0] || ''
  assert.ok(stoppedCopyTag && !stoppedCopyTag.includes('disabled=""'))
  const stoppedSendTag = stoppedHtml.match(/<button[^>]*>发送<\/button>/)?.[0] || ''
  assert.ok(stoppedSendTag.includes('disabled=""'), '停止后编辑结果前不得发送')

  const stoppedStaleHtml = render({
    phase: 'failed', stopped: true, result: '半截', showResult: true, resultStale: true, error: '',
  })
  assert.ok(stoppedStaleHtml.includes('原文已修改,结果可能已过期,编辑结果或重新生成后再发送'))
  const stoppedStaleSend = stoppedStaleHtml.match(/<button[^>]*>发送<\/button>/)?.[0] || ''
  assert.ok(stoppedStaleSend.includes('disabled=""'))
  assert.ok(stoppedStaleSend.includes('title="编辑结果或重新生成后再发送"'))
})

test('扩写按钮:只渲染图标,装饰图标对辅助技术隐藏,悬停与可访问名称说明用途', () => {
  const { button } = loadExpandComponents()
  const html = renderToStaticMarkup(React.createElement(button, {
    sessionId: 's1',
    controller: fakeController(snapshot({ open: false })),
    useSession: (selector) => selector({ subagent: null }),
    useSessions: (selector) => selector({ byId: { s1: { origin: 'user' } } }),
    useInput: (selector) => selector({ draft: '草稿', phase: 'plain' }),
    inputActions: { setDraft() {}, submit() {} },
  }))
  assert.match(html, /<span class="cx-expand-btn__icon" aria-hidden="true">.*?<svg /)
  assert.ok(!html.includes('cx-expand-btn__label'), '按钮不得再渲染文字标签')
  const textContent = html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '').trim()
  assert.equal(textContent, '', '按钮不得包含任何文字节点')
  assert.ok(html.includes('class="cx-expand-btn"'))
  assert.ok(html.includes('title="提示词扩写(Alt+:)"'), '悬停必须显示用途说明')
  assert.ok(html.includes('aria-label="提示词扩写(Alt+:)"'), '纯图标按钮必须保留可访问名称')
})

test('扩写按钮:启用且具备输入框写入与提交能力时显示,子会话/缺少能力时隐藏,处理中禁用', () => {
  const { button } = loadExpandComponents()
  const mainSession = (selector) => selector({ subagent: null })
  const mainList = (selector) => selector({ byId: { s1: { origin: 'user' } } })
  const render = (snap, {
    useSession = mainSession,
    useSessions = mainList,
    inputPhase = 'plain',
    withInput = true,
    withInputActions = true,
    withSubmit = true,
  } = {}) => {
    const props = { sessionId: 's1', controller: fakeController(snap), useSession, useSessions }
    if (withInput) props.useInput = (selector) => selector({ draft: '输入框草稿', phase: inputPhase })
    if (withInputActions) {
      props.inputActions = {
        setDraft() {},
        ...(withSubmit ? { submit() {} } : {}),
      }
    }
    return renderToStaticMarkup(React.createElement(button, props))
  }
  const idle = snapshot({ open: false })
  const html = render(idle)
  assert.ok(html.includes('扩写'))
  assert.ok(html.includes('Alt+:'))
  assert.ok(html.includes('data-cx-expand-session="s1"'))
  assert.ok(!html.includes('disabled=""'))
  assert.equal(render(snapshot({ enabled: false, open: false })), '')
  assert.equal(render(idle, { useSession: (selector) => selector({ subagent: { id: 'child' } }) }), '')
  assert.equal(render(idle, { useSessions: (selector) => selector({ byId: { s1: { origin: 'subagent' } } }) }), '')
  assert.equal(render(idle, { withInput: false }), '')
  assert.equal(render(idle, { withInputActions: false }), '')
  assert.equal(render(idle, { withSubmit: false }), '')
  const busy = render(idle, { inputPhase: 'submitting' })
  assert.ok(busy.includes('disabled=""'))
  assert.ok(busy.includes('输入框处理中,暂不能扩写'))
})
