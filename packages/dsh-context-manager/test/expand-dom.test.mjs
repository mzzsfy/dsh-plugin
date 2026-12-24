import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const EXPAND_STYLE_STORAGE_KEY = 'cxExpandStyle'
const CONTROLLER_START = CLIENT_SRC.indexOf('const EXPAND_REQUEST_TIMEOUT_MS = ')
const CONTROLLER_END = CLIENT_SRC.indexOf('function useExpandSnapshot(')
assert.ok(CONTROLLER_START >= 0 && CONTROLLER_END > CONTROLLER_START, 'client.js 扩写控制器切片定位失败')
const createMirrorController = new Function(
  'api', 'EXPAND_CONFIG_URL', 'EXPAND_URL', 'EXPAND_MODEL_URL', 'fetch',
  CLIENT_SRC.slice(CONTROLLER_START, CONTROLLER_END) + '; return createExpandController',
)

// 保留真实 DOM 供 React 客户端渲染;客户端模块在导入时判定 canUseDOM
function loadOverlayWithDom({
  toast, resizeObserver, reactModule = React, initialStorage, blockStorage = false,
} = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="host-btn">宿主按钮</button>'
      + '<textarea data-composer-input></textarea><div id="root"></div></body></html>',
    { url: 'http://localhost' },
  )
  const win = dom.window
  if (blockStorage) {
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      get() { throw new Error('存储不可用') },
    })
  } else if (initialStorage) {
    for (const [key, value] of Object.entries(initialStorage)) win.localStorage.setItem(key, value)
  }
  const keys = [
    'window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
    'HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'getComputedStyle', 'ResizeObserver',
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  globalThis.window = win
  globalThis.document = win.document
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = win.requestAnimationFrame ? win.requestAnimationFrame.bind(win) : undefined
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame ? win.cancelAnimationFrame.bind(win) : undefined
  globalThis.HTMLElement = win.HTMLElement
  globalThis.Node = win.Node
  globalThis.Event = win.Event
  globalThis.KeyboardEvent = win.KeyboardEvent
  globalThis.getComputedStyle = win.getComputedStyle.bind(win)
  globalThis.ResizeObserver = resizeObserver || win.ResizeObserver
  win.__navicIcons = { register() {} }
  let captured = null
  win.__ModuleLoader__ = { load(definition) { captured = definition } }
  const slots = []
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
  runInThisContext(CLIENT_SRC, { filename: 'client.js' })
  assert.ok(captured, 'client.js 必须注册插件')
  const plugin = captured.factory((specifier) => {
    if (specifier === 'react') return reactModule
    if (specifier === '@mzzsfy/dsh-common-tools/client') return { toast: { show: toast || (() => {}) } }
    throw new Error('模块表缺依赖:' + specifier)
  })
  plugin.apply(context)
  const overlays = slots.filter(({ definition }) => definition.name === 'shell.overlay'
    && definition.id === 'context-manager-expand')
  const buttons = slots.filter(({ definition }) => (definition.name === 'conversation.input.left'
    || definition.name === 'conversation.input.right')
    && definition.id === 'context-manager-expand')
  assert.equal(overlays.length, 1, '扩写悬浮窗只允许注册一个入口')
  assert.equal(buttons.length, 1, '扩写工具栏按钮只允许注册一个入口')
  const controller = overlays[0].definition.inject().controller
  const restore = () => {
    dom.window.close()
    for (const key of keys) {
      const descriptor = saved.get(key)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
  return {
    overlay: overlays[0].component,
    button: buttons[0].component,
    buttonSlot: buttons[0].definition.name,
    buttonOrder: buttons[0].definition.order,
    controller,
    dom,
    restore,
  }
}

function makeStore(initial) {
  let state = initial
  const listeners = new Set()
  let closeCalls = 0
  let openCalls = 0
  let sendCalls = 0
  let cancelAutoSendCalls = 0
  let draftWriteCalls = 0
  const focusCalls = []
  const styleCalls = []
  const cancelCalls = []
  return {
    getCloseCalls: () => closeCalls,
    getOpenCalls: () => openCalls,
    getSendCalls: () => sendCalls,
    getCancelAutoSendCalls: () => cancelAutoSendCalls,
    getDraftWriteCalls: () => draftWriteCalls,
    getFocusCalls: () => focusCalls,
    getStyleCalls: () => styleCalls,
    getCancelCalls: () => cancelCalls,
    set(patch) {
      state = { ...state, ...patch }
      for (const listener of [...listeners]) listener()
    },
    controller: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      ensureConfig() {}, open() { openCalls += 1 }, close() { closeCalls += 1 }, focus(target) { focusCalls.push(target) }, syncComposer() {},
      setOriginal() { draftWriteCalls += 1 }, editResult() { draftWriteCalls += 1 },
      expand() {}, setStyle(style) { styleCalls.push(style) },
      cancel() { cancelCalls.push(true) }, send() { sendCalls += 1; return false },
      cancelAutoSend() { cancelAutoSendCalls += 1 }, dispose() {},
    },
  }
}

function expandSnapshot(overrides = {}) {
  return {
    enabled: true, open: true, sessionId: 's1', title: '目标会话', phase: 'expanding',
    original: '原文', result: '半截', error: '', showResult: true, resultStale: false,
    style: 'simple',
    autoSendRemainingMs: 0,
    composerChanged: false, composerPhase: 'plain',
    focusTarget: 'result', focusSeq: 1, focusReason: 'start',
    ...overrides,
  }
}

test('扩写悬浮窗与按钮:完成后不抢编辑焦点,Esc 与 Alt+: 在真实 DOM 中按预期工作', async () => {
  const { overlay, button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot())
  // react-dom 必须在 jsdom 建立后再导入,否则模块级 canUseDOM 为假
  const { createRoot } = await import('react-dom/client')
  const { createPortal } = await import('react-dom')
  const Portal = ({ children }) => createPortal(children, document.body)
  const root = createRoot(document.getElementById('root'))
  let buttonRoot = null
  try {
    await act(async () => {
      root.render(React.createElement(overlay, {
        controller: store.controller,
        useDocumentPortal: () => Portal,
      }))
    })
    const original = document.getElementById('cx-expand-original')
    const result = document.getElementById('cx-expand-result')
    assert.ok(original && result, '原文与结果编辑区必须存在')
    assert.equal(document.activeElement, result)

    original.focus()
    assert.equal(document.activeElement, original)
    await act(async () => {
      store.set({ phase: 'result', result: '完整结果', focusSeq: 2, focusReason: 'result' })
    })
    assert.equal(document.activeElement, original, '流式完成不得从原文编辑区抢走焦点')

    const hostButton = document.getElementById('host-btn')
    hostButton.focus()
    const outsideEscape = new dom.window.KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })
    hostButton.dispatchEvent(outsideEscape)
    assert.equal(store.getCloseCalls(), 0)
    assert.equal(outsideEscape.defaultPrevented, false)

    original.focus()
    const insideEscape = new dom.window.KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })
    original.dispatchEvent(insideEscape)
    assert.equal(store.getCloseCalls(), 1)
    assert.equal(insideEscape.defaultPrevented, true)
    assert.equal(document.activeElement, document.querySelector('[data-composer-input]'))

    const buttonStore = makeStore(expandSnapshot())
    const inputState = { draft: '草稿', phase: 'plain' }
    const subscribe = () => () => {}
    function useInput(selector) {
      return React.useSyncExternalStore(
        subscribe,
        () => selector(inputState),
        () => selector(inputState),
      )
    }
    const buttonHost = document.createElement('div')
    document.body.appendChild(buttonHost)
    buttonRoot = createRoot(buttonHost)
    await act(async () => {
      buttonRoot.render(React.createElement(button, {
        sessionId: 's1',
        controller: buttonStore.controller,
        useSession: () => false,
        useSessions: () => false,
        useInput,
        inputActions: { setDraft() {}, submit() {} },
      }))
    })
    const fakeOverlay = document.createElement('div')
    fakeOverlay.className = 'cx-expand'
    const fakeOriginal = document.createElement('textarea')
    fakeOriginal.id = 'cx-expand-original'
    fakeOverlay.appendChild(fakeOriginal)
    document.body.appendChild(fakeOverlay)
    fakeOriginal.focus()
    const openAgain = new dom.window.KeyboardEvent('keydown', {
      key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true,
    })
    fakeOriginal.dispatchEvent(openAgain)
    assert.deepEqual(buttonStore.getFocusCalls(), ['original'])
    assert.equal(openAgain.defaultPrevented, true)
  } finally {
    await act(async () => { root.unmount() })
    if (buttonRoot) await act(async () => { buttonRoot.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:打开时定位未就绪不聚焦隐藏文本区,可见后补聚焦且不改稿不触发发送', async () => {
  // 无 layout effect 的环境会让定位在 passive effect 中完成,模拟打开瞬间浮窗仍隐藏的时序
  const ReactWithoutLayoutEffect = { ...React, useLayoutEffect: undefined }
  const { overlay, dom, restore } = loadOverlayWithDom({ reactModule: ReactWithoutLayoutEffect })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const win = dom.window
  const originalFocus = win.HTMLElement.prototype.focus
  let hiddenFocusAttempts = 0
  win.HTMLElement.prototype.focus = function (...args) {
    const panel = typeof this.closest === 'function' ? this.closest('.cx-expand') : null
    if (panel && panel.style.visibility === 'hidden') {
      hiddenFocusAttempts += 1
      return
    }
    return originalFocus.apply(this, args)
  }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '草稿原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const original = document.getElementById('cx-expand-original')
    assert.ok(original, '原文编辑区必须渲染')
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original', '定位完成后必须自动聚焦原文编辑区')
    assert.equal(hiddenFocusAttempts, 0, '浮窗隐藏期间不得尝试聚焦文本区')
    assert.equal(document.querySelector('.cx-expand').style.visibility, 'visible')
    assert.equal(original.value, '草稿原文', '自动聚焦不得改写草稿')
    assert.equal(original.selectionStart, '草稿原文'.length)
    assert.equal(original.selectionEnd, '草稿原文'.length)
    assert.equal(store.getDraftWriteCalls(), 0, '自动聚焦不得写入原文或结果')
    assert.equal(store.getCancelAutoSendCalls(), 0, '自动聚焦不得取消自动发送')
    assert.equal(store.getSendCalls(), 0, '自动聚焦不得触发发送')
    assert.deepEqual(store.getFocusCalls(), [], '自动聚焦不得再次请求控制器聚焦')
  } finally {
    win.HTMLElement.prototype.focus = originalFocus
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:打开聚焦目标只读时保持原焦点', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const hostButton = document.getElementById('host-btn')
  hostButton.focus()
  const store = makeStore(expandSnapshot({
    phase: 'expanding', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    assert.equal(document.getElementById('cx-expand-original').readOnly, true)
    assert.equal(document.activeElement === hostButton, true, '只读文本区不得被自动聚焦')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:打开聚焦完成后重新定位不抢占已移走的焦点', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const win = dom.window
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original')
    assert.equal(panel.style.width, '520px')
    const hostButton = document.getElementById('host-btn')
    hostButton.focus()
    assert.equal(document.activeElement === hostButton, true)
    Object.defineProperty(win, 'innerWidth', { value: 390, configurable: true })
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.width, '366px', '重新定位必须实际发生')
    assert.equal(document.activeElement === hostButton, true, '重新定位不得抢回用户已移走的焦点')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:打开聚焦后,结果态可聚焦顺序保持稳定且完成不打断原文编辑', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const focusables = () => Array.from(document.querySelectorAll('.cx-expand button, .cx-expand textarea'))
    .filter((element) => !element.disabled && element.tabIndex !== -1)
    .map((element) => (element.tagName === 'TEXTAREA' ? element.id : element.textContent.trim()))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const original = document.getElementById('cx-expand-original')
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original')
    assert.deepEqual(focusables(), [
      '关闭', '简单', '详细', 'cx-expand-original', '生成',
    ])
    await act(async () => {
      store.set({
        phase: 'result', result: '完整结果', showResult: true,
        autoSendRemainingMs: 10 * 1000, focusTarget: 'result', focusReason: 'result', focusSeq: 2,
      })
    })
    assert.equal(document.activeElement === original, true, '完成聚焦不得打断正在编辑的原文区')
    assert.deepEqual(focusables(), [
      '关闭', '简单', '详细', 'cx-expand-original', 'cx-expand-result',
      '重新生成', '复制结果', '修改', '发送 (10s)',
    ])
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:结果完成聚焦不取消自动发送倒计时或触发发送', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'expanding', original: '原文', result: '半截', showResult: true,
    focusTarget: 'result', focusReason: 'start', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const close = document.querySelector('.cx-expand__close')
    close.focus()
    await act(async () => {
      store.set({
        phase: 'result', result: '完整结果', showResult: true,
        autoSendRemainingMs: 10 * 1000, focusTarget: 'result', focusReason: 'result', focusSeq: 2,
      })
    })
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-result')
    assert.equal(store.controller.getSnapshot().autoSendRemainingMs, 10 * 1000)
    assert.equal(store.getCancelAutoSendCalls(), 0, '聚焦不得取消自动发送倒计时')
    assert.equal(store.getSendCalls(), 0, '聚焦不得触发发送')
    const labels = Array.from(document.querySelectorAll('.cx-expand button'))
      .map((button) => button.textContent.trim())
    assert.ok(labels.includes('修改'))
    assert.ok(labels.includes('发送 (10s)'))
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:入口注册到输入区右侧动作排', () => {
  const { buttonSlot, buttonOrder, restore } = loadOverlayWithDom()
  try {
    assert.equal(buttonSlot, 'conversation.input.right', '扩写入口必须与模型选择器、发送按钮同排')
    assert.equal(buttonOrder, 40)
  } finally {
    restore()
  }
})

test('扩写按钮:宿主缺少 submit 时隐藏且不注册 Alt+: 打开快捷键', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false }))
  const inputState = { draft: '草稿', phase: 'plain' }
  function useInput(selector) {
    return selector(inputState)
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const element = (inputActions) => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput,
    inputActions,
  })
  try {
    await act(async () => { root.render(element({ setDraft() {} })) })
    assert.equal(document.querySelector('.cx-expand-btn'), null)
    const composer = document.querySelector('[data-composer-input]')
    composer.focus()
    const blocked = new dom.window.KeyboardEvent('keydown', {
      key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(blocked) })
    assert.equal(store.getOpenCalls(), 0)
    assert.equal(blocked.defaultPrevented, false)

    await act(async () => {
      root.render(element({ setDraft() {}, submit() {} }))
    })
    assert.ok(document.querySelector('.cx-expand-btn'), '具备提交能力时入口显示')
    composer.focus()
    const opened = new dom.window.KeyboardEvent('keydown', {
      key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(opened) })
    assert.equal(store.getOpenCalls(), 1)
    assert.equal(opened.defaultPrevented, true)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:会话切换时关闭旧会话悬浮窗', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: true, sessionId: 's1' }))
  const inputState = { draft: '草稿', phase: 'plain' }
  function useInput(selector) {
    return selector(inputState)
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const element = (sessionId) => React.createElement(button, {
    sessionId,
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput,
    inputActions: { setDraft() {}, submit() {} },
  })
  try {
    await act(async () => { root.render(element('s1')) })
    assert.equal(store.getCloseCalls(), 0)
    await act(async () => { root.render(element('s2')) })
    assert.equal(store.getCloseCalls(), 1)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:复制结果、切换风格、停止生成与新控件焦点下 Esc 正常', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'result', result: '完整结果', showResult: true,
    style: 'simple', focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const writes = []
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { writes.push(text) } },
    })
    const buttons = () => Array.from(document.querySelectorAll('.cx-expand button'))
    const byText = (text) => buttons().find((button) => button.textContent === text)
    await act(async () => {
      byText('复制结果').click()
      await Promise.resolve()
    })
    assert.deepEqual(writes, ['完整结果'])
    assert.equal(store.getSendCalls(), 0, '复制结果不得发送')

    await act(async () => { byText('详细').click() })
    assert.deepEqual(store.getStyleCalls(), ['detailed'])

    await act(async () => {
      store.set({ phase: 'expanding', result: '半截', showResult: true })
    })
    const stop = byText('停止')
    assert.ok(stop, '生成中必须有停止入口')
    await act(async () => { stop.click() })
    assert.equal(store.getCancelCalls().length, 1)
    assert.equal(store.getSendCalls(), 0, '停止生成不得自动发送')

    await act(async () => {
      store.set({ phase: 'failed', stopped: true, result: '完整结果', error: '', showResult: true })
    })
    const detail = byText('详细')
    detail.focus()
    assert.equal(document.activeElement, detail)
    const escape = new dom.window.KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })
    await act(async () => { detail.dispatchEvent(escape) })
    assert.equal(escape.defaultPrevented, true)
    assert.equal(store.getCloseCalls(), 1)
    assert.equal(document.activeElement, document.querySelector('[data-composer-input]'))
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:倒计时中可点修改取消并聚焦结果,发送按钮与结果区快捷键都触发发送', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'result', result: '完整结果', showResult: true,
    autoSendRemainingMs: 10 * 1000,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const buttons = () => Array.from(document.querySelectorAll('.cx-expand button'))
    const byText = (text) => buttons().find((button) => button.textContent === text)
    assert.equal(byText('替换输入框'), undefined)
    assert.ok(byText('发送 (10s)'), '倒计时按钮显示剩余秒数')
    const modify = byText('修改')
    assert.ok(modify, '倒计时期间出现修改按钮')

    await act(async () => { modify.click() })
    assert.equal(store.getCancelAutoSendCalls(), 1)
    assert.equal(store.getSendCalls(), 0)
    await act(async () => {
      store.set({
        autoSendRemainingMs: 0, focusTarget: 'result', focusSeq: 2, focusReason: 'manual',
      })
    })
    assert.equal(document.activeElement, document.getElementById('cx-expand-result'))
    assert.equal(byText('修改'), undefined)

    const send = byText('发送')
    assert.ok(send)
    await act(async () => { send.click() })
    assert.equal(store.getSendCalls(), 1)
    const result = document.getElementById('cx-expand-result')
    const shortcut = new dom.window.KeyboardEvent('keydown', {
      key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { result.dispatchEvent(shortcut) })
    assert.equal(store.getSendCalls(), 2)
    assert.equal(shortcut.defaultPrevented, true)
    await act(async () => {
      result.focus()
      result.blur()
    })
    assert.equal(document.activeElement, document.body)
    await act(async () => {
      store.set({
        open: false, autoSendRemainingMs: 0,
        focusTarget: 'composer', focusReason: 'sent',
      })
    })
    assert.equal(document.activeElement, document.querySelector('[data-composer-input]'))
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:Alt+Enter 在输入区触发发送并阻止默认换行,其他组合不触发', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  let windowKeydowns = 0
  const onWindowKeydown = () => { windowKeydowns += 1 }
  dom.window.addEventListener('keydown', onWindowKeydown)
  const store = makeStore(expandSnapshot({
    phase: 'result', result: '完整结果', showResult: true,
    focusTarget: 'result', focusSeq: 1, focusReason: 'open',
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const result = document.getElementById('cx-expand-result')
    const original = document.getElementById('cx-expand-original')
    const composer = document.querySelector('[data-composer-input]')
    const hostButton = document.getElementById('host-btn')
    const press = async (target, overrides = {}) => {
      target.focus()
      const event = new dom.window.KeyboardEvent('keydown', {
        key: 'Enter', altKey: true, bubbles: true, cancelable: true, ...overrides,
      })
      await act(async () => { target.dispatchEvent(event) })
      return event
    }

    const resultEvent = await press(result)
    assert.equal(store.getSendCalls(), 1, '结果区 Alt+Enter 必须进入发送入口')
    assert.equal(resultEvent.defaultPrevented, true, '命中快捷键必须阻止默认行为')
    assert.equal(windowKeydowns, 0, '命中快捷键不得继续冒泡')
    const composerEvent = await press(composer)
    assert.equal(store.getSendCalls(), 2, '主输入框 Alt+Enter 必须进入发送入口')
    assert.equal(composerEvent.defaultPrevented, true)
    const originalEvent = await press(original)
    assert.equal(store.getSendCalls(), 3, '悬浮窗原文区 Alt+Enter 必须进入发送入口')
    assert.equal(originalEvent.defaultPrevented, true)

    const plainEnter = await press(composer, { altKey: false })
    assert.equal(plainEnter.defaultPrevented, false, '普通 Enter 行为不得被吞掉')
    assert.equal(windowKeydowns, 1, '未命中的 Enter 必须继续冒泡')
    const shiftEnter = await press(composer, { altKey: false, shiftKey: true })
    assert.equal(shiftEnter.defaultPrevented, false, 'Shift+Enter 换行行为不得被吞掉')
    const ctrlAltEnter = await press(composer, { ctrlKey: true })
    assert.equal(ctrlAltEnter.defaultPrevented, false, 'Ctrl+Alt+Enter 不得被误判为 Alt+Enter')
    const altShiftEnter = await press(result, { shiftKey: true })
    assert.equal(altShiftEnter.defaultPrevented, false, 'Alt+Shift+Enter 不得被误判为 Alt+Enter')
    assert.equal(store.getSendCalls(), 3, '其他 Enter 组合不得触发发送')

    const repeated = await press(composer, { repeat: true })
    assert.equal(repeated.defaultPrevented, true, '重复按键仍须阻止默认行为')
    assert.equal(store.getSendCalls(), 3, '按住 Alt+Enter 不得自动重复发送')

    const outsideEvent = await press(hostButton)
    assert.equal(outsideEvent.defaultPrevented, false, '输入区外不得抢占 Alt+Enter')
    assert.equal(store.getSendCalls(), 3)

    const sendButton = Array.from(document.querySelectorAll('.cx-expand button'))
      .find((button) => button.textContent === '发送')
    assert.ok(sendButton)
    await act(async () => { sendButton.click() })
    assert.equal(store.getSendCalls(), 4, '原发送按钮点击入口不得回归')
    await act(async () => { store.set({ open: false }) })
    const closedEvent = await press(composer)
    assert.equal(closedEvent.defaultPrevented, false, '悬浮窗关闭后不得劫持 Alt+Enter')
    assert.equal(store.getSendCalls(), 4, '悬浮窗关闭后不得触发发送')
  } finally {
    dom.window.removeEventListener('keydown', onWindowKeydown)
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:自动发送关闭时焦点在悬浮窗外则保持原位', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'result', result: '完整结果', showResult: true,
    autoSendRemainingMs: 10 * 1000,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const hostButton = document.getElementById('host-btn')
    hostButton.focus()
    assert.equal(document.activeElement, hostButton)
    await act(async () => {
      store.set({
        open: false, autoSendRemainingMs: 0,
        focusTarget: 'composer', focusReason: 'sent',
      })
    })
    assert.equal(document.activeElement, hostButton)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:剪贴板不可用时回退 execCommand,失败只提示不发送', async () => {
  const toasts = []
  const { overlay, dom, restore } = loadOverlayWithDom({ toast: (text) => toasts.push(text) })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'result', result: '完整结果', showResult: true,
    style: 'simple', focusTarget: 'original', focusReason: 'open', focusSeq: 1,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const original = document.getElementById('cx-expand-original')
    const commands = []
    let copied = true
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('clipboard denied') } },
    })
    document.execCommand = (command) => {
      commands.push(command)
      return copied
    }
    const copyButton = () => Array.from(document.querySelectorAll('.cx-expand button'))
      .find((button) => button.textContent === '复制结果')
    const clickCopy = async () => {
      await act(async () => {
        original.focus()
        copyButton().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    await clickCopy()
    assert.deepEqual(commands, ['copy'])
    assert.equal(document.activeElement, original, '回退复制后不得把焦点留在临时文本域')
    assert.equal(document.querySelectorAll('textarea[readonly]').length, 0, '临时回退文本域必须清理')
    assert.ok(toasts.includes('已复制扩写结果'))
    assert.equal(store.getSendCalls(), 0)

    copied = false
    await clickCopy()
    assert.deepEqual(commands, ['copy', 'copy'])
    assert.ok(toasts.some((text) => text.includes('复制失败')))
    assert.equal(store.getSendCalls(), 0, '复制失败也不得发送')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:模型刷新期间不保留旧值,切换后显示新模型', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const loading = { status: 'loading', session: null, effective: null, source: 'none' }
  const unavailable = { status: 'unavailable', session: null, effective: null, source: 'none' }
  const store = makeStore(expandSnapshot({
    phase: 'draft', result: '', showResult: false,
    style: 'simple', focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: loading,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const text = () => document.querySelector('.cx-expand').textContent
    assert.ok(text().includes('加载中…'))

    const first = { provider: 'provider-one', model: 'model-one' }
    await act(async () => {
      store.set({ model: { status: 'ready', session: first, effective: first, source: 'session' } })
    })
    assert.ok(text().includes('provider-one/model-one'))
    assert.ok(!text().includes('provider-one / model-one'))

    await act(async () => { store.set({ model: loading }) })
    assert.ok(text().includes('加载中…'))
    assert.ok(!text().includes('provider-one/model-one'), '刷新期间不得保留旧模型')

    await act(async () => { store.set({ model: unavailable }) })
    assert.ok(text().includes('暂不可用'))
    assert.ok(!text().includes('provider-one/model-one'))

    const second = { provider: 'provider-two', model: 'model-two' }
    await act(async () => {
      store.set({ model: { status: 'ready', session: second, effective: second, source: 'session' } })
    })
    assert.ok(text().includes('provider-two/model-two'))
    assert.ok(!text().includes('provider-one/model-one'))
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:长模型标识完整保留且不改变焦点、编辑区与发送控件', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const sessionModel = {
    provider: 'provider-with-a-long-name',
    model: 'namespace/team/very-long-model-name-preview-2024-08-06',
  }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文草稿', result: '', showResult: false,
    autoSendRemainingMs: 0, focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: {
      status: 'ready',
      session: sessionModel,
      effective: { provider: 'custom-provider', model: 'org/custom-model' },
      source: 'override',
    },
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    const modelRow = panel.querySelector('.cx-expand__model')
    const value = panel.querySelector('.cx-expand__model-value')
    const detail = panel.querySelector('.cx-expand__model-detail')
    const expectedModel = 'provider-with-a-long-name/namespace/team/very-long-model-name-preview-2024-08-06'
    const expectedDetail = '扩写使用 custom-provider/org/custom-model(自定义)'
    assert.ok(modelRow && value && detail, '模型标识与附加说明必须渲染')
    assert.equal(value.textContent, expectedModel, '模型标识必须完整保留,不得丢失字符')
    assert.equal(value.getAttribute('title'), expectedModel, '被省略时可悬停读取完整标识')
    assert.equal(detail.textContent, expectedDetail)
    assert.equal(detail.getAttribute('title'), expectedDetail)
    assert.equal(modelRow.querySelectorAll('br').length, 0, '模型行不得使用换行元素')
    assert.ok(modelRow.textContent.includes(expectedModel))
    assert.ok(!modelRow.textContent.includes('\n'), '模型行文本不得包含换行')

    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original', '打开聚焦规则不得改变')
    await act(async () => {
      store.set({
        phase: 'result', result: '完整结果', showResult: true,
        autoSendRemainingMs: 10 * 1000, focusTarget: 'result', focusReason: 'result', focusSeq: 2,
      })
    })
    assert.equal(panel.querySelectorAll('textarea').length, 2, '模型标识不得移除原文/结果编辑区')
    assert.equal(panel.querySelector('#cx-expand-result').value, '完整结果')
    assert.ok(Array.from(panel.querySelectorAll('button')).some((button) => button.textContent === '发送 (10s)'))
    assert.ok(Array.from(panel.querySelectorAll('button')).some((button) => button.textContent === '修改'))
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original', '完成聚焦不得打断原文编辑')
    assert.equal(store.getCancelAutoSendCalls(), 0, '模型展示不得取消自动发送')
    assert.equal(store.getSendCalls(), 0, '模型展示不得触发发送')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗定位:优先贴输入区上方,跟随缩放/滚动与结构变化,上下无空间才回退右上角', async () => {
  const observers = []
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
      observers.push(this)
    }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
  }
  const { overlay, dom, restore } = loadOverlayWithDom({ resizeObserver: FakeResizeObserver })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const win = dom.window
  const document = win.document
  const structureObservers = []
  class CapturingMutationObserver {
    constructor(callback) {
      this.inner = new win.MutationObserver(callback)
      this.targets = new Set()
      this.options = []
      structureObservers.push(this)
    }
    observe(target, options) {
      this.targets.add(target)
      this.options.push(options)
      this.inner.observe(target, options)
    }
    disconnect() {
      this.targets.clear()
      this.inner.disconnect()
    }
  }
  globalThis.MutationObserver = CapturingMutationObserver
  const store = makeStore(expandSnapshot({ phase: 'result', result: '完整结果', showResult: true }))
  const seat = document.createElement('div')
  seat.setAttribute('data-composer-seat', '')
  const dockSlot = document.createElement('div')
  dockSlot.setAttribute('data-slot', 'conversation.input.dock')
  dockSlot.style.display = 'contents'
  const dockEntry = document.createElement('div')
  dockEntry.setAttribute('data-slot-item', '')
  dockEntry.style.display = 'contents'
  const dockButton = document.createElement('button')
  dockButton.textContent = '输入工具栏'
  dockEntry.appendChild(dockButton)
  dockSlot.appendChild(dockEntry)
  seat.appendChild(dockSlot)
  const card = document.createElement('div')
  card.setAttribute('data-composer-card', 'true')
  const trigger = document.createElement('button')
  trigger.setAttribute('data-cx-expand-session', 's1')
  card.appendChild(trigger)
  seat.appendChild(card)
  document.body.appendChild(seat)
  const setViewport = (width, height) => {
    Object.defineProperty(win, 'innerWidth', { value: width, configurable: true })
    Object.defineProperty(win, 'innerHeight', { value: height, configurable: true })
    Object.defineProperty(document.documentElement, 'clientWidth', { value: 0, configurable: true })
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 0, configurable: true })
  }
  let geometry = {
    seatTop: 200, dockTop: 620, cardTop: 640, cardLeft: 300, cardWidth: 600, width: 1200, height: 800,
  }
  setViewport(geometry.width, geometry.height)
  const rect = (left, top, width, height) => ({
    left, top, width, height, right: left + width, bottom: top + height, x: left, y: top,
  })
  // seat 顶部可因 hero/空态标题远高于输入区,定位必须跟随输入工具栏与卡片
  seat.getBoundingClientRect = () => rect(
    geometry.cardLeft - 10, geometry.seatTop, geometry.cardWidth + 20, geometry.height - geometry.seatTop,
  )
  card.getBoundingClientRect = () => rect(geometry.cardLeft, geometry.cardTop, geometry.cardWidth, 140)
  dockButton.getBoundingClientRect = () => rect(geometry.cardLeft, geometry.dockTop, 120, 30)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller: store.controller }))
    })
    const panel = document.querySelector('.cx-expand')
    assert.ok(panel, '悬浮窗必须渲染')
    assert.equal(panel.style.left, '300px')
    assert.equal(panel.style.bottom, '192px')
    assert.equal(panel.style.top, 'auto')
    assert.equal(panel.style.width, '520px')
    assert.equal(panel.style.maxHeight, '596px')
    const structureObserver = structureObservers.find((item) => item.targets.has(seat))
    assert.ok(structureObserver, '必须观察当前会话输入区结构变化')
    assert.deepEqual(structureObserver.options[0], { childList: true, subtree: true })

    // dock 按需插入绝对定位弹层:不触发尺寸观察和滚动,也必须移动悬浮窗
    const popup = document.createElement('div')
    popup.setAttribute('data-slot-item', '')
    popup.getBoundingClientRect = () => rect(geometry.cardLeft, geometry.dockTop - 40, 320, 200)
    await act(async () => {
      dockEntry.appendChild(popup)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(panel.style.bottom, '232px')
    await act(async () => {
      popup.remove()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(panel.style.bottom, '192px')

    geometry = {
      seatTop: 150, dockTop: 640, cardTop: 660, cardLeft: 16, cardWidth: 358, width: 390, height: 844,
    }
    setViewport(geometry.width, geometry.height)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.left, '16px')
    assert.equal(panel.style.width, '358px')
    assert.equal(panel.style.bottom, '216px')
    assert.equal(panel.style.maxHeight, '616px')

    geometry.seatTop = 100
    geometry.dockTop = 600
    geometry.cardTop = 620
    await act(async () => { win.dispatchEvent(new win.Event('scroll')) })
    assert.equal(panel.style.bottom, '256px')
    assert.equal(panel.style.maxHeight, '576px')

    const observer = observers.find((item) => item.targets.has(seat))
    assert.ok(observer, '必须观察 composer seat 尺寸变化')
    assert.ok(observer.targets.has(card), '必须观察输入卡片尺寸变化')
    assert.ok(observer.targets.has(dockButton), '必须观察输入工具栏渲染内容尺寸变化')
    geometry.seatTop = 80
    geometry.dockTop = 580
    geometry.cardTop = 600
    await act(async () => { observer.callback([]) })
    assert.equal(panel.style.bottom, '276px')
    assert.equal(panel.style.maxHeight, '556px')
    const bottomEdge = geometry.height - Number.parseFloat(panel.style.bottom)
    assert.equal(bottomEdge, geometry.dockTop - 12, '悬浮窗底边必须停在输入工具栏上方')
    assert.ok(Number.parseFloat(panel.style.maxHeight) <= geometry.dockTop - 24)

    // 上方仍有正高度时必须继续贴上方,不能被提前赶去兜底覆盖输入
    geometry = { seatTop: 120, dockTop: 150, cardTop: 160, cardLeft: 16, cardWidth: 358, width: 390, height: 400 }
    setViewport(390, 400)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.top, 'auto')
    assert.equal(panel.style.bottom, '262px')
    assert.equal(panel.style.maxHeight, '126px')
    assert.ok(400 - Number.parseFloat(panel.style.bottom) < geometry.cardTop, '上方贴附不得覆盖输入卡片')

    // 上方没有可用高度时优先贴到输入卡片下方,不让浮窗覆盖输入
    geometry = { seatTop: -10, dockTop: 16, cardTop: 40, cardLeft: 16, cardWidth: 358, width: 390, height: 400 }
    setViewport(390, 400)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.top, '192px')
    assert.equal(panel.style.bottom, 'auto')
    assert.equal(panel.style.maxHeight, '196px')

    // 上方仍有可用高度时视口即使极矮也继续贴上方,不为兜底让出位置
    geometry = { seatTop: 20, dockTop: 60, cardTop: 80, cardLeft: 16, cardWidth: 358, width: 390, height: 120 }
    setViewport(390, 120)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.top, 'auto')
    assert.equal(panel.style.bottom, '72px')
    assert.equal(panel.style.maxHeight, '36px')
    assert.ok(120 - Number.parseFloat(panel.style.bottom) < geometry.cardTop)

    // 卡片上下都无可用空间时只能回退视口;该遮挡例外由 README 明确声明
    geometry = { seatTop: -10, dockTop: 0, cardTop: 0, cardLeft: 16, cardWidth: 358, width: 390, height: 120 }
    setViewport(390, 120)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    assert.equal(panel.style.top, '12px')
    assert.equal(panel.style.bottom, 'auto')
    assert.equal(panel.style.maxHeight, '96px')

    geometry = { seatTop: 150, dockTop: 600, cardTop: 620, cardLeft: 16, cardWidth: 358, width: 390, height: 844 }
    setViewport(390, 844)
    await act(async () => { win.dispatchEvent(new win.Event('resize')) })
    seat.remove()
    await act(async () => { win.dispatchEvent(new win.Event('scroll')) })
    assert.equal(panel.style.top, '12px')
    assert.equal(panel.style.bottom, 'auto')
    assert.equal(panel.style.left, '12px')
    assert.equal(panel.style.width, '366px')
    assert.equal(panel.style.maxHeight, '680px')

    // 其他会话的输入卡片不能成为当前会话的锚点
    const otherSeat = document.createElement('div')
    otherSeat.setAttribute('data-composer-seat', '')
    const otherRoot = document.createElement('div')
    otherRoot.setAttribute('data-conversation-session', 's2')
    const otherCard = document.createElement('div')
    otherCard.setAttribute('data-composer-card', 'true')
    const otherTrigger = document.createElement('button')
    otherTrigger.setAttribute('data-cx-expand-session', 's2')
    otherCard.appendChild(otherTrigger)
    otherRoot.appendChild(otherCard)
    otherSeat.appendChild(otherRoot)
    otherCard.getBoundingClientRect = () => rect(40, 80, 400, 120)
    document.body.appendChild(otherSeat)
    await act(async () => { win.dispatchEvent(new win.Event('scroll')) })
    assert.equal(panel.style.top, '12px')
    assert.equal(panel.style.left, '12px')

    // 当前会话输入区重新出现时,结构观察必须让它恢复贴附
    const bodyObserver = structureObservers.find((item) => item.targets.has(document.body))
    assert.ok(bodyObserver, '无当前会话锚点时应观察会话外容器')
    const restoredSeat = document.createElement('div')
    restoredSeat.setAttribute('data-composer-seat', '')
    const restoredRoot = document.createElement('div')
    restoredRoot.setAttribute('data-conversation-session', 's1')
    const restoredCard = document.createElement('div')
    restoredCard.setAttribute('data-composer-card', 'true')
    const restoredTrigger = document.createElement('button')
    restoredTrigger.setAttribute('data-cx-expand-session', 's1')
    restoredCard.appendChild(restoredTrigger)
    restoredRoot.appendChild(restoredCard)
    restoredSeat.appendChild(restoredRoot)
    restoredCard.getBoundingClientRect = () => rect(40, 300, 300, 120)
    await act(async () => {
      document.body.appendChild(restoredSeat)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(panel.style.top, 'auto')
    assert.equal(panel.style.bottom, '556px')
    assert.equal(panel.style.left, '40px')
    assert.ok(bodyObserver.targets.has(restoredSeat), '锚点重新出现后应改为观察新的输入区')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:宿主忽略写稿且提交失败多次后,发送按钮每次恢复可用并最终发送', async () => {
  const { overlay, button: ExpandButton, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const api = async (url) => {
    if (String(url).startsWith('/api/context/expand-model')) {
      const ref = { provider: 'test-provider', model: 'test-model' }
      return { session: ref, effective: ref, source: 'session' }
    }
    return { enabled: true }
  }
  const controller = createMirrorController(
    api, '/api/context/expand-config', '/api/context/expand', '/api/context/expand-model',
    async () => { throw new Error('本用例不应请求扩写') },
  )({
    requestTimeoutMs: 1000,
    modelUrl: '/api/context/expand-model',
  })
  let host = { draft: '原文', phase: 'plain' }
  const hostListeners = new Set()
  const subscribeHost = (listener) => {
    hostListeners.add(listener)
    return () => { hostListeners.delete(listener) }
  }
  const getHost = () => host
  function useHostInput(selector) {
    const value = React.useSyncExternalStore(subscribeHost, getHost)
    return selector(value)
  }
  function setHost(next) {
    host = { ...host, ...next }
    for (const listener of Array.from(hostListeners)) listener()
  }
  let writeCalls = 0
  let submitCalls = 0
  const inputActions = {
    setDraft(text) {
      writeCalls += 1
      if (writeCalls === 1) return
      setHost({ draft: text })
    },
    submit() {
      submitCalls += 1
      if (submitCalls <= 3) {
        setHost({ phase: 'sending' })
        throw new Error('发送被拒绝')
      }
      setHost({ draft: '', phase: 'plain' })
    },
  }
  controller.setConfig({ enabled: true })
  controller.open('s1', {
    original: '原文', phase: 'plain', inputActions, readComposer: () => host,
  })
  controller.editResult('完整结果')
  function Host() {
    return React.createElement(React.Fragment, null,
      React.createElement(ExpandButton, {
        sessionId: 's1',
        controller,
        useSession: (selector) => selector(false),
        useSessions: (selector) => selector(false),
        useInput: useHostInput,
        inputActions,
      }),
      React.createElement(overlay, { controller }),
    )
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const sendButton = () => Array.from(document.querySelectorAll('.cx-expand button'))
    .find((button) => button.textContent === '发送')
  try {
    await act(async () => { root.render(React.createElement(Host)) })
    assert.ok(sendButton(), '结果态应有发送按钮')
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await act(async () => { sendButton().click() })
      assert.equal(submitCalls, attempt)
      assert.equal(controller.getSnapshot().open, true, '同步发送失败必须保留悬浮窗')
      assert.match(controller.getSnapshot().error, /发送被拒绝/)
      assert.equal(sendButton().disabled, true, '宿主处理中必须暂时禁用发送')
      await act(async () => { setHost({ phase: 'plain' }) })
      assert.equal(sendButton().disabled, false, `第 ${attempt} 次恢复后发送按钮必须重新可用`)
      assert.equal(controller.getSnapshot().composerChanged, false, `第 ${attempt} 次失败后不得残留外部改稿标记`)
      assert.equal(sendButton().textContent, '发送')
    }
    await act(async () => { sendButton().click() })
    assert.equal(submitCalls, 4)
    assert.equal(writeCalls, 4)
    assert.equal(controller.getSnapshot().open, false, '最终发送成功必须关闭悬浮窗')
    assert.equal(document.querySelector('.cx-expand'), null)
    assert.equal(host.draft, '')
  } finally {
    await act(async () => { root.unmount() })
    controller.dispose()
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:Alt+Enter 复用发送入口,空结果与处理中不发送,失败后可再次触发', async () => {
  const { overlay, button: ExpandButton, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const api = async (url) => {
    if (String(url).startsWith('/api/context/expand-model')) {
      const ref = { provider: 'test-provider', model: 'test-model' }
      return { session: ref, effective: ref, source: 'session' }
    }
    return { enabled: true }
  }
  let allowExpand = false
  const controller = createMirrorController(
    api, '/api/context/expand-config', '/api/context/expand', '/api/context/expand-model',
    async () => {
      if (!allowExpand) throw new Error('本用例暂不请求扩写')
      return new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"type":"done","text":"第二轮结果"}\n'))
          stream.close()
        },
      }), { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    },
  )({
    requestTimeoutMs: 1000,
    modelUrl: '/api/context/expand-model',
  })
  let host = { draft: '原文', phase: 'plain' }
  const hostListeners = new Set()
  const subscribeHost = (listener) => {
    hostListeners.add(listener)
    return () => { hostListeners.delete(listener) }
  }
  const getHost = () => host
  function useHostInput(selector) {
    const value = React.useSyncExternalStore(subscribeHost, getHost)
    return selector(value)
  }
  function setHost(next) {
    host = { ...host, ...next }
    for (const listener of Array.from(hostListeners)) listener()
  }
  let writeCalls = 0
  let submitCalls = 0
  const inputActions = {
    setDraft(text) {
      writeCalls += 1
      setHost({ draft: text })
    },
    submit() {
      submitCalls += 1
      if (submitCalls <= 2) throw new Error('发送被拒绝')
      setHost({ draft: '', phase: 'plain' })
    },
  }
  controller.setConfig({ enabled: true })
  controller.open('s1', {
    original: '原文', phase: 'plain', inputActions, readComposer: () => host,
  })
  function Host() {
    return React.createElement(React.Fragment, null,
      React.createElement(ExpandButton, {
        sessionId: 's1',
        controller,
        useSession: (selector) => selector(false),
        useSessions: (selector) => selector(false),
        useInput: useHostInput,
        inputActions,
      }),
      React.createElement(overlay, { controller }),
    )
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const composer = document.querySelector('[data-composer-input]')
  const pressAltEnter = async () => {
    composer.focus()
    const event = new dom.window.KeyboardEvent('keydown', {
      key: 'Enter', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(event) })
    return event
  }
  const sendButton = () => Array.from(document.querySelectorAll('.cx-expand button'))
    .find((button) => button.textContent === '发送')
  try {
    await act(async () => { root.render(React.createElement(Host)) })

    const empty = await pressAltEnter()
    assert.equal(empty.defaultPrevented, true)
    assert.equal(writeCalls, 0, '无结果时不得写入输入框')
    assert.equal(submitCalls, 0, '无结果时不得提交')
    assert.equal(controller.getSnapshot().open, true)

    await act(async () => { controller.editResult('完整结果') })
    await act(async () => { setHost({ phase: 'sending' }) })
    const blocked = await pressAltEnter()
    assert.equal(blocked.defaultPrevented, true)
    assert.equal(writeCalls, 0, '宿主处理中不得写入输入框')
    assert.equal(submitCalls, 0, '宿主处理中不得提交')
    await act(async () => { setHost({ phase: 'plain' }) })

    const first = await pressAltEnter()
    assert.equal(first.defaultPrevented, true)
    assert.equal(writeCalls, 1)
    assert.equal(submitCalls, 1)
    assert.equal(controller.getSnapshot().open, true, '发送失败必须保留悬浮窗')
    assert.match(controller.getSnapshot().error, /发送被拒绝/)
    assert.equal(controller.getSnapshot().composerChanged, false)
    assert.ok(sendButton())
    assert.equal(sendButton().disabled, false, 'Alt+Enter 失败后发送按钮必须仍可再次触发')

    await act(async () => { sendButton().click() })
    assert.equal(writeCalls, 2)
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, true)
    assert.match(controller.getSnapshot().error, /发送被拒绝/)

    const retry = await pressAltEnter()
    assert.equal(retry.defaultPrevented, true)
    assert.equal(writeCalls, 3)
    assert.equal(submitCalls, 3)
    assert.equal(controller.getSnapshot().open, false, 'Alt+Enter 重试成功后必须关闭悬浮窗')
    assert.equal(document.querySelector('.cx-expand'), null)
    assert.equal(host.draft, '')
    assert.equal(document.activeElement, composer)

    await act(async () => { setHost({ draft: '第二轮原文' }) })
    await act(async () => {
      controller.open('s1', {
        original: '第二轮原文', phase: 'plain', inputActions, readComposer: () => host,
      })
    })
    await act(async () => {
      allowExpand = true
      await new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          unsubscribe()
          reject(new Error('等待扩写结果超时'))
        }, 2000)
        const unsubscribe = controller.subscribe(() => {
          if (controller.getSnapshot().phase !== 'result') return
          clearTimeout(timeoutId)
          unsubscribe()
          resolve()
        })
        controller.expand()
        if (controller.getSnapshot().phase === 'result') {
          clearTimeout(timeoutId)
          unsubscribe()
          resolve()
        }
      })
    })
    assert.equal(controller.getSnapshot().phase, 'result')
    const resultField = document.getElementById('cx-expand-result')
    assert.ok(resultField)
    resultField.focus()
    const fromResult = new dom.window.KeyboardEvent('keydown', {
      key: 'Enter', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { resultField.dispatchEvent(fromResult) })
    assert.equal(fromResult.defaultPrevented, true)
    assert.equal(writeCalls, 4)
    assert.equal(submitCalls, 4)
    assert.equal(controller.getSnapshot().open, false, '结果区 Alt+Enter 成功后必须关闭悬浮窗')
    assert.equal(document.querySelector('.cx-expand'), null)
    assert.equal(document.activeElement, composer, '结果区发送成功后必须把焦点还给输入框')
  } finally {
    await act(async () => { root.unmount() })
    controller.dispose()
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:旧档位回退后仅两档可选,选择持久化且重新加载恢复', async () => {
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  let first = null
  let second = null
  try {
    first = loadOverlayWithDom({
      initialStorage: { [EXPAND_STYLE_STORAGE_KEY]: 'concise' },
    })
    const { overlay, dom, controller } = first
    assert.equal(controller.getSnapshot().style, 'simple', '旧第三档必须回退默认')
    assert.equal(dom.window.localStorage.getItem(EXPAND_STYLE_STORAGE_KEY), 'simple', '旧值必须写回默认')
    controller.setConfig({ enabled: true })
    const inputActions = { setDraft() {}, submit() {} }
    assert.equal(controller.open('s1', {
      original: '原文', phase: 'plain', inputActions,
    }), true)
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(dom.window.document.getElementById('root'))
    try {
      await act(async () => { root.render(React.createElement(overlay, { controller })) })
      const buttons = () => Array.from(dom.window.document.querySelectorAll('.cx-expand button'))
      const byText = (text) => buttons().find((button) => button.textContent === text)
      assert.ok(byText('简单'), '简单档入口存在')
      assert.ok(byText('详细'), '详细档入口存在')
      assert.equal(byText('标准'), undefined, '旧标准档入口已移除')
      assert.equal(byText('精简'), undefined, '旧精简档入口已移除')
      assert.equal(byText('简单').getAttribute('aria-pressed'), 'true')
      assert.equal(byText('详细').getAttribute('aria-pressed'), 'false')
      await act(async () => { byText('详细').click() })
      assert.equal(controller.getSnapshot().style, 'detailed')
      assert.equal(byText('详细').getAttribute('aria-pressed'), 'true')
      assert.equal(byText('简单').getAttribute('aria-pressed'), 'false')
      assert.equal(dom.window.localStorage.getItem(EXPAND_STYLE_STORAGE_KEY), 'detailed')
    } finally {
      await act(async () => { root.unmount() })
    }
    const stored = dom.window.localStorage.getItem(EXPAND_STYLE_STORAGE_KEY)
    first.restore()
    first = null
    second = loadOverlayWithDom({
      initialStorage: { [EXPAND_STYLE_STORAGE_KEY]: stored },
    })
    assert.equal(second.controller.getSnapshot().style, 'detailed', '重新加载页面后恢复上次档位')
    second.controller.setConfig({ enabled: true })
    assert.equal(second.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions,
    }), true)
    const root2 = createRoot(second.dom.window.document.getElementById('root'))
    try {
      await act(async () => {
        root2.render(React.createElement(second.overlay, { controller: second.controller }))
      })
      const buttons = () => Array.from(second.dom.window.document.querySelectorAll('.cx-expand button'))
      const detailed = buttons().find((button) => button.textContent === '详细')
      assert.equal(detailed.getAttribute('aria-pressed'), 'true')
      const simple = buttons().find((button) => button.textContent === '简单')
      assert.equal(simple.getAttribute('aria-pressed'), 'false')
    } finally {
      await act(async () => { root2.unmount() })
    }
  } finally {
    if (first) first.restore()
    if (second) second.restore()
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})

test('扩写悬浮窗:本地存储不可用时仍注册入口并可在本次会话切换风格', () => {
  const loaded = loadOverlayWithDom({ blockStorage: true })
  try {
    assert.ok(loaded.button, '扩写入口必须注册')
    assert.ok(loaded.overlay, '扩写悬浮窗必须注册')
    const { controller } = loaded
    assert.equal(controller.getSnapshot().style, 'simple')
    controller.setConfig({ enabled: true })
    assert.equal(controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: { setDraft() {}, submit() {} },
    }), true)
    controller.setStyle('detailed')
    assert.equal(controller.getSnapshot().style, 'detailed')
    controller.setStyle('simple')
    assert.equal(controller.getSnapshot().style, 'simple')
  } finally {
    loaded.restore()
  }
})
