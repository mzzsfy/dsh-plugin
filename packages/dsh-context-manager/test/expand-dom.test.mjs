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

// 手动触发 MutationObserver 回调,用于验证宿主重建工具排后的补注
function createManualMutationObserver() {
  const callbacks = []
  class ManualMutationObserver {
    constructor(callback) { callbacks.push(callback) }
    observe() {}
    disconnect() {}
  }
  return {
    MutationObserver: ManualMutationObserver,
    flush() { for (const callback of [...callbacks]) callback() },
  }
}

// 保留真实 DOM 供 React 客户端渲染;客户端模块在导入时判定 canUseDOM
function loadOverlayWithDom({
  toast, resizeObserver, reactModule = React, initialStorage, blockStorage = false,
  withHistoryButton = true, mutationObserver = null, remoteModels = null,
} = {}) {
  const toolbar = '<div class="host_tools">'
    + '<button id="host-add" type="button" class="host_add"></button>'
    + (withHistoryButton
      ? '<button id="host-history" type="button" class="host_add" data-cx-hist-trigger title="历史输入"></button>'
      : '')
    + '<input type="file" hidden>'
    + '<div class="host_modes"><button type="button" class="host_mode">工作区内修改</button></div>'
    + '<div id="bridge-root"></div>'
    + '</div>'
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="host-btn">宿主按钮</button>'
      + toolbar
      + '<textarea data-composer-input></textarea>'
      + '<div id="right-slot" data-slot="conversation.input.right"></div>'
      + '<div id="root"></div></body></html>',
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
  globalThis.MutationObserver = mutationObserver || class {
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
    remote: remoteModels ? { models: remoteModels } : undefined,
    inject: (deps, register) => {
      if (remoteModels && deps.includes('remote') && deps.includes('remote.models')) register(context)
      if (context.remote?.session && deps.includes('remote.session')) register(context)
    },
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
  const buttons = slots.filter(({ definition }) => definition.name === 'conversation.input.left'
    && definition.id === 'context-manager-expand-entry')
  const visibleInputEntries = slots.filter(({ definition }) => (definition.name === 'conversation.input.left'
    || definition.name === 'conversation.input.right'
    || definition.name === 'conversation.input.dock')
    && definition.id === 'context-manager-expand')
  assert.equal(overlays.length, 1, '扩写悬浮窗只允许注册一个入口')
  assert.equal(buttons.length, 1, '扩写会话桥只允许注册一个入口')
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
    buttonId: buttons[0].definition.id,
    buttonOrder: buttons[0].definition.order,
    expandVisibleEntries: visibleInputEntries.map(({ definition }) => definition.name),
    controller,
    dom,
    restore,
  }
}

function makeStore(initial, {
  setModelResult = true,
  savePromptResult = { ok: true },
  cancelPromptResult = true,
} = {}) {
  let state = initial
  const listeners = new Set()
  let closeCalls = 0
  let openCalls = 0
  const openArguments = []
  let sendCalls = 0
  let cancelAutoSendCalls = 0
  let draftWriteCalls = 0
  const focusCalls = []
  const styleCalls = []
  const cancelCalls = []
  const setModelCalls = []
  const setPromptCalls = []
  let nextSetModelResult = setModelResult
  let promptSaveCalls = 0
  let nextSavePromptResult = savePromptResult
  let nextCancelPromptResult = cancelPromptResult
  let cancelPromptCalls = 0
  return {
    getCloseCalls: () => closeCalls,
    getOpenCalls: () => openCalls,
    getOpenArguments: () => openArguments,
    getSendCalls: () => sendCalls,
    getCancelAutoSendCalls: () => cancelAutoSendCalls,
    getDraftWriteCalls: () => draftWriteCalls,
    getFocusCalls: () => focusCalls,
    getStyleCalls: () => styleCalls,
    getCancelCalls: () => cancelCalls,
    getSetModelCalls: () => setModelCalls,
    getSetPromptCalls: () => setPromptCalls,
    getPromptSaveCalls: () => promptSaveCalls,
    getCancelPromptCalls: () => cancelPromptCalls,
    setSetModelResult: (result) => { nextSetModelResult = result },
    setSavePromptResult: (result) => { nextSavePromptResult = result },
    setCancelPromptResult: (result) => { nextCancelPromptResult = result },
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
      ensureConfig() {}, open(...args) { openCalls += 1; openArguments.push(args) }, close() { closeCalls += 1 }, focus(target) { focusCalls.push(target) }, syncComposer() {},
      setOriginal() { draftWriteCalls += 1 }, editResult() { draftWriteCalls += 1 },
      expand() {}, setStyle(style) { styleCalls.push(style) },
      setModel(provider, model) {
        setModelCalls.push({ provider, model })
        return Promise.resolve(nextSetModelResult)
      },
      setPrompt(prompt) {
        setPromptCalls.push(prompt)
        state = { ...state, prompt }
        for (const listener of [...listeners]) listener()
      },
      async savePrompt() {
        promptSaveCalls += 1
        return nextSavePromptResult
      },
      cancelPrompt() {
        cancelPromptCalls += 1
        if (!nextCancelPromptResult) return false
        state = { ...state, prompt: state.savedPrompt }
        for (const listener of [...listeners]) listener()
        return true
      },
      cancel() { cancelCalls.push(true) }, send() { sendCalls += 1; return false },
      cancelAutoSend() { cancelAutoSendCalls += 1 }, dispose() {},
    },
  }
}

// 额外输入框工具排;类名仍需以 _tools / _add 结尾,供工具排与官方添加按钮识别
function appendComposerTools(document, { id, withHistory = true }) {
  const row = document.createElement('div')
  row.className = 'other_tools'
  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'other_add'
  row.appendChild(add)
  let history = null
  if (withHistory) {
    history = document.createElement('button')
    history.type = 'button'
    history.className = 'other_add'
    history.setAttribute('data-cx-hist-trigger', '')
    history.title = '历史输入'
    row.appendChild(history)
  }
  const mount = document.createElement('div')
  mount.id = id
  row.appendChild(mount)
  document.body.appendChild(row)
  return { row, mount, add, history }
}

function expandSnapshot(overrides = {}) {
  return {
    enabled: true, buttonEnabled: true, open: true, sessionId: 's1', title: '目标会话', phase: 'expanding',
    prompt: '', savedPrompt: '', promptSaving: false,
    original: '原文', result: '半截', error: '', showResult: true, resultStale: false,
    style: 'simple',
    modelChoice: null, modelSaving: false,
    modelCatalog: { status: 'idle', groups: [], error: '' },
    autoSendRemainingMs: 0,
    composerChanged: false, composerPhase: 'plain',
    focusTarget: 'result', focusSeq: 1, focusReason: 'start',
    ...overrides,
  }
}

function findExpandModelSelect(panel) {
  const label = [...panel.querySelectorAll('label')]
    .find((node) => node.textContent.trim() === '扩写模型')
  return { label, select: label ? label.control : null }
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

test('扩写悬浮窗:关闭重开折叠项复位且未保存提示词草稿保留', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    prompt: '已保存提示词', promptSaving: false,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const toggle = () => document.querySelector('.cx-expand button.cx-expand__prompt-toggle')
    await act(async () => { toggle().click() })
    const textarea = document.getElementById('cx-expand-prompt')
    assert.ok(textarea, '展开后必须出现提示词编辑区')
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    await act(async () => {
      setValue.call(textarea, '未保存草稿')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.deepEqual(store.getSetPromptCalls(), ['未保存草稿'])
    assert.equal(textarea.value, '未保存草稿')

    await act(async () => { store.set({ open: false }) })
    assert.ok(document.querySelector('.cx-expand') === null, '关闭悬浮窗后不再渲染')
    await act(async () => { store.set({ open: true }) })
    assert.ok(toggle(), '重开后折叠入口必须存在')
    assert.equal(toggle().getAttribute('aria-expanded'), 'false', '重开后折叠项必须复位收起')
    assert.ok(document.getElementById('cx-expand-prompt') === null, '重开后默认不得展开提示词编辑区')

    await act(async () => { toggle().click() })
    assert.equal(document.getElementById('cx-expand-prompt').value, '未保存草稿',
      '重开后必须保留未保存提示词草稿')
    assert.equal(store.getPromptSaveCalls(), 0, '未点击保存时不得自动保存')
    assert.equal(store.getSendCalls(), 0)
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
  const focusables = () => Array.from(document.querySelectorAll('.cx-expand button, .cx-expand textarea, .cx-expand input'))
    .filter((element) => !element.disabled && element.tabIndex !== -1)
    .map((element) => (element.tagName === 'BUTTON' ? element.textContent.trim() : element.id))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const original = document.getElementById('cx-expand-original')
    assert.equal(document.activeElement && document.activeElement.id, 'cx-expand-original')
    assert.deepEqual(focusables(), [
      '关闭', 'cx-expand-original', '简单', '详细', '编辑', 'cx-expand-auto-send', '生成',
    ])
    await act(async () => { document.querySelector('.cx-expand__prompt-toggle').click() })
    assert.deepEqual(focusables(), [
      '关闭', 'cx-expand-original', '简单', '详细', '收起', 'cx-expand-prompt', '取消', '保存', 'cx-expand-auto-send', '生成',
    ], '展开提示词后,输入区与取消/保存按钮必须进入原有焦点顺序')
    await act(async () => { original.focus() })
    await act(async () => {
      store.set({
        phase: 'result', result: '完整结果', showResult: true,
        autoSendRemainingMs: 10 * 1000, focusTarget: 'result', focusReason: 'result', focusSeq: 2,
      })
    })
    assert.equal(document.activeElement === original, true, '完成聚焦不得打断正在编辑的原文区')
    assert.deepEqual(focusables(), [
      '关闭', 'cx-expand-result', 'cx-expand-original', '简单', '详细', '收起', 'cx-expand-prompt', '取消', '保存',
      'cx-expand-auto-send',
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

test('扩写按钮:会话桥注册到输入区左侧,不再注册输入动作排可见入口', () => {
  const { buttonSlot, buttonId, expandVisibleEntries, restore } = loadOverlayWithDom()
  try {
    assert.equal(buttonSlot, 'conversation.input.left', '扩写会话桥必须复用提供输入状态的左侧槽')
    assert.equal(buttonId, 'context-manager-expand-entry', '会话桥应使用独立 id,可见入口由工具排注入')
    assert.deepEqual(expandVisibleEntries, [], '输入动作排不得再注册扩写入口')
  } finally {
    restore()
  }
})

test('扩写按钮:注入官方工具排并紧邻历史按钮,点击打开且卸载移除', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const inputActions = { setDraft() {}, submit() {} }
  const useInput = (selector) => selector(inputState)
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput,
    inputActions,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  let mounted = true
  try {
    await act(async () => { root.render(element()) })
    const row = document.querySelector('.host_tools')
    const history = document.getElementById('host-history')
    const injected = document.querySelector('.cx-expand-btn')
    assert.ok(row && history && injected, '历史按钮与扩写入口必须同时出现')
    assert.equal(injected.parentElement, row, '入口必须位于官方输入工具排')
    assert.equal(injected.previousElementSibling, history, '入口必须紧邻历史按钮右侧')
    assert.equal(document.getElementById('right-slot').querySelector('.cx-expand-btn'), null, '右侧动作排不得出现入口')
    assert.equal(document.getElementById('bridge-root').querySelector('.cx-expand-btn'), null, '入口不得渲染在会话桥根节点')
    assert.ok(injected.hasAttribute('data-cx-expand-trigger'), '注入按钮必须带标记')
    assert.equal(injected.getAttribute('data-cx-expand-session'), 's1')
    assert.equal(injected.title, '提示词扩写(Alt+:)')
    assert.equal(injected.getAttribute('aria-label'), '提示词扩写(Alt+:)')
    assert.equal(injected.disabled, false)
    assert.equal(injected.textContent, '', '纯图标按钮不得含文字节点')
    const icon = injected.querySelector('.cx-expand-btn__icon')
    assert.ok(icon, '入口必须包含图标容器')
    assert.equal(icon.getAttribute('aria-hidden'), 'true')
    const svg = icon.querySelector('svg')
    assert.ok(svg, '入口必须渲染图标 svg')
    assert.equal(svg.getAttribute('viewBox'), '0 0 16 16')
    assert.equal(svg.querySelectorAll('path').length, 2)

    await act(async () => { injected.click() })
    assert.equal(store.getOpenCalls(), 1, '点击注入按钮必须打开扩写')
    const opened = store.getOpenArguments()
    assert.equal(opened.length, 1)
    assert.equal(opened[0][0], 's1')
    assert.equal(opened[0][1].original, '草稿')
    assert.equal(opened[0][1].phase, 'plain')
    assert.equal(opened[0][1].inputActions, inputActions)

    await act(async () => { root.render(element()) })
    assert.equal(document.querySelectorAll('.cx-expand-btn').length, 1, '重复渲染不得重复注入')
    await act(async () => { root.unmount() })
    mounted = false
    assert.equal(document.querySelector('.cx-expand-btn'), null, '卸载必须移除注入按钮')
  } finally {
    if (mounted) await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:历史按钮不存在时紧跟官方添加按钮', async () => {
  const { button, dom, restore } = loadOverlayWithDom({ withHistoryButton: false })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(inputState),
    inputActions: { setDraft() {}, submit() {} },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => { root.render(element()) })
    const add = document.getElementById('host-add')
    const injected = document.querySelector('.cx-expand-btn')
    assert.ok(add && injected, '无历史按钮时仍应注入扩写入口')
    assert.equal(injected.parentElement, add.parentElement)
    assert.equal(injected.previousElementSibling, add, '无历史按钮时必须紧跟官方添加按钮')
    assert.equal(document.querySelector('[data-cx-hist-trigger]'), null)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:处理中禁用,恢复后可打开;关停与卸载移除', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  let inputState = { draft: '草稿', phase: 'plain' }
  const useInput = (selector) => selector(inputState)
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput,
    inputActions: { setDraft() {}, submit() {} },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  let mounted = true
  try {
    await act(async () => { root.render(element()) })
    let injected = document.querySelector('.cx-expand-btn')
    assert.ok(injected)
    assert.equal(injected.disabled, false)

    inputState = { ...inputState, phase: 'submitting' }
    await act(async () => { root.render(element()) })
    injected = document.querySelector('.cx-expand-btn')
    assert.ok(injected, '处理中应保留入口但禁用')
    assert.equal(injected.disabled, true)
    assert.equal(injected.title, '输入框处理中,暂不能扩写')
    await act(async () => { injected.click() })
    assert.equal(store.getOpenCalls(), 0, '处理中点击不得打开')

    inputState = { ...inputState, draft: '新草稿', phase: 'plain' }
    await act(async () => { root.render(element()) })
    injected = document.querySelector('.cx-expand-btn')
    assert.ok(injected)
    assert.equal(injected.disabled, false)
    await act(async () => { injected.click() })
    assert.equal(store.getOpenCalls(), 1)
    assert.equal(store.getOpenArguments()[0][1].original, '新草稿', '点击必须读取最新草稿')

    await act(async () => { store.set({ enabled: false }) })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '扩写开关关闭必须移除入口')
    await act(async () => { store.set({ enabled: true }) })
    assert.ok(document.querySelector('.cx-expand-btn'), '扩写开关恢复必须重新注入入口')
    await act(async () => { root.unmount() })
    mounted = false
    assert.equal(document.querySelector('.cx-expand-btn'), null, '卸载必须移除入口')
  } finally {
    if (mounted) await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:图标开关关闭只隐藏按钮,Alt+: 仍可打开;总开关仍优先', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true, buttonEnabled: false }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const inputActions = { setDraft() {}, submit() {} }
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(inputState),
    inputActions,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => { root.render(element()) })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '图标开关关闭不得注入可见按钮')
    assert.equal(document.querySelectorAll('[data-cx-expand-anchor]').length, 1, '隐藏会话桥必须在场')

    const composer = document.querySelector('[data-composer-input]')
    composer.focus()
    const opened = new dom.window.KeyboardEvent('keydown', {
      key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(opened) })
    assert.equal(store.getOpenCalls(), 1, '图标开关关闭时 Alt+: 仍必须打开扩写')
    assert.equal(opened.defaultPrevented, true)

    await act(async () => { store.set({ buttonEnabled: true }) })
    assert.ok(document.querySelector('.cx-expand-btn'), '恢复图标开关必须重新注入按钮')

    await act(async () => { store.set({ enabled: false }) })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '总开关关闭必须隐藏图标')
    composer.focus()
    const blocked = new dom.window.KeyboardEvent('keydown', {
      key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(blocked) })
    assert.equal(store.getOpenCalls(), 1, '总开关关闭后不得再打开扩写')
    assert.equal(blocked.defaultPrevented, false)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:子会话与缺少输入能力时隐藏', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const inputActions = { setDraft() {}, submit() {} }
  const element = (overrides = {}) => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: (selector) => selector({ subagent: null }),
    useSessions: (selector) => selector({ byId: { s1: { origin: 'user' } } }),
    useInput: (selector) => selector(inputState),
    inputActions,
    ...overrides,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => { root.render(element()) })
    assert.ok(document.querySelector('.cx-expand-btn'))
    await act(async () => {
      root.render(element({ useSession: (selector) => selector({ subagent: { id: 'child' } }) }))
    })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '子会话必须隐藏入口')
    await act(async () => { root.render(element()) })
    assert.ok(document.querySelector('.cx-expand-btn'))
    await act(async () => {
      root.render(element({ useSessions: (selector) => selector({ byId: { s1: { origin: 'subagent' } } }) }))
    })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '列表来源为子会话时也必须隐藏入口')
    await act(async () => { root.render(element()) })
    assert.ok(document.querySelector('.cx-expand-btn'))
    await act(async () => { root.render(element({ inputActions: undefined })) })
    assert.equal(document.querySelector('.cx-expand-btn'), null, '缺少输入能力时必须隐藏入口')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:宿主未提供输入框钩子时隐藏', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => {
      root.render(React.createElement(button, {
        sessionId: 's1',
        controller: store.controller,
        useSession: () => false,
        useSessions: () => false,
        inputActions: { setDraft() {}, submit() {} },
      }))
    })
    assert.equal(document.querySelector('.cx-expand-btn'), null)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:宿主重建工具排按钮后经共享扫描补注入', async () => {
  const observer = createManualMutationObserver()
  const { button, dom, restore } = loadOverlayWithDom({ mutationObserver: observer.MutationObserver })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(inputState),
    inputActions: { setDraft() {}, submit() {} },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => { root.render(element()) })
    const row = document.querySelector('.host_tools')
    const first = row.querySelector('.cx-expand-btn')
    assert.ok(first)
    await act(async () => {
      document.getElementById('host-add').remove()
      document.getElementById('host-history').remove()
      first.remove()
      const add = document.createElement('button')
      add.type = 'button'
      add.className = 'host_add'
      row.insertBefore(add, row.firstChild)
      const history = document.createElement('button')
      history.type = 'button'
      history.className = 'host_add'
      history.setAttribute('data-cx-hist-trigger', '')
      row.insertBefore(history, add.nextSibling)
      observer.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const injected = row.querySelector('.cx-expand-btn')
    assert.ok(injected, '宿主重建工具排后必须重新注入入口')
    assert.equal(injected.previousElementSibling, row.querySelector('[data-cx-hist-trigger]'))
    assert.equal(document.querySelectorAll('.cx-expand-btn').length, 1)
    assert.notEqual(injected, first)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:隐藏子会话实例不清理其他输入框入口', async () => {
  const observer = createManualMutationObserver()
  const { button, dom, restore } = loadOverlayWithDom({ mutationObserver: observer.MutationObserver })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const useInput = (selector) => selector(inputState)
  const inputActions = { setDraft() {}, submit() {} }
  const extra = appendComposerTools(document, { id: 'hidden-bridge-root' })
  const mainElement = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput,
    inputActions,
  })
  const hiddenElement = () => React.createElement(button, {
    sessionId: 'child-session',
    controller: store.controller,
    useSession: (selector) => selector({ subagent: { id: 'child-session' } }),
    useSessions: () => false,
    useInput,
    inputActions,
  })
  const { createRoot } = await import('react-dom/client')
  const mainRoot = createRoot(document.getElementById('bridge-root'))
  const hiddenRoot = createRoot(extra.mount)
  try {
    await act(async () => {
      mainRoot.render(mainElement())
      hiddenRoot.render(hiddenElement())
    })
    const mainRow = document.querySelector('.host_tools')
    assert.equal(mainRow.querySelectorAll('.cx-expand-btn').length, 1, '可见主会话入口必须保留')
    assert.equal(extra.row.querySelectorAll('.cx-expand-btn').length, 0, '隐藏子会话实例不得注入入口')
    await act(async () => {
      observer.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
      observer.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const mainButton = mainRow.querySelector('.cx-expand-btn')
    assert.ok(mainButton, '共享扫描不得删除可见实例入口')
    assert.equal(mainButton.previousElementSibling, mainRow.querySelector('[data-cx-hist-trigger]'))
    assert.equal(extra.row.querySelectorAll('.cx-expand-btn').length, 0)
  } finally {
    await act(async () => { mainRoot.unmount(); hiddenRoot.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:两个可见输入框各自注入并独立路由,卸载不影响对方', async () => {
  const { button, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const mainInput = { draft: '甲', phase: 'plain' }
  const otherInput = { draft: '乙', phase: 'plain' }
  const extra = appendComposerTools(document, { id: 'other-bridge-root' })
  const mainElement = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(mainInput),
    inputActions: { setDraft() {}, submit() {} },
  })
  const otherElement = () => React.createElement(button, {
    sessionId: 's2',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(otherInput),
    inputActions: { setDraft() {}, submit() {} },
  })
  const { createRoot } = await import('react-dom/client')
  const mainRoot = createRoot(document.getElementById('bridge-root'))
  const otherRoot = createRoot(extra.mount)
  let otherMounted = true
  try {
    await act(async () => {
      mainRoot.render(mainElement())
      otherRoot.render(otherElement())
    })
    const mainRow = document.querySelector('.host_tools')
    const mainButton = mainRow.querySelector('.cx-expand-btn')
    const otherButton = extra.row.querySelector('.cx-expand-btn')
    assert.ok(mainButton && otherButton, '两个可见输入框必须各自拥有入口')
    assert.equal(mainButton.getAttribute('data-cx-expand-session'), 's1')
    assert.equal(otherButton.getAttribute('data-cx-expand-session'), 's2')
    assert.equal(mainButton.previousElementSibling, mainRow.querySelector('[data-cx-hist-trigger]'))
    assert.equal(otherButton.previousElementSibling, extra.history)
    assert.equal(mainRow.querySelectorAll('.cx-expand-btn').length, 1)
    assert.equal(extra.row.querySelectorAll('.cx-expand-btn').length, 1)
    await act(async () => { mainButton.click() })
    await act(async () => { otherButton.click() })
    const opened = store.getOpenArguments()
    assert.equal(opened[0][0], 's1')
    assert.equal(opened[0][1].original, '甲')
    assert.equal(opened[1][0], 's2')
    assert.equal(opened[1][1].original, '乙')
    mainInput.phase = 'submitting'
    await act(async () => { mainRoot.render(mainElement()) })
    assert.equal(mainButton.disabled, true, '处理中状态只影响本输入框入口')
    assert.equal(otherButton.disabled, false)
    otherMounted = false
    await act(async () => { otherRoot.unmount() })
    assert.equal(mainRow.querySelectorAll('.cx-expand-btn').length, 1, '卸载一个实例不得移除另一个入口')
    assert.equal(extra.row.querySelectorAll('.cx-expand-btn').length, 0)
  } finally {
    await act(async () => { mainRoot.unmount() })
    if (otherMounted) await act(async () => { otherRoot.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写按钮:历史按钮动态消失后仍紧跟官方添加按钮并可重建入口', async () => {
  const observer = createManualMutationObserver()
  const { button, dom, restore } = loadOverlayWithDom({ mutationObserver: observer.MutationObserver })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ open: false, enabled: true }))
  const inputState = { draft: '草稿', phase: 'plain' }
  const element = () => React.createElement(button, {
    sessionId: 's1',
    controller: store.controller,
    useSession: () => false,
    useSessions: () => false,
    useInput: (selector) => selector(inputState),
    inputActions: { setDraft() {}, submit() {} },
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('bridge-root'))
  try {
    await act(async () => { root.render(element()) })
    const row = document.querySelector('.host_tools')
    const add = document.getElementById('host-add')
    const first = row.querySelector('.cx-expand-btn')
    assert.equal(first.previousElementSibling, document.getElementById('host-history'))
    await act(async () => {
      document.getElementById('host-history').remove()
      observer.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    assert.equal(row.querySelectorAll('.cx-expand-btn').length, 1)
    assert.equal(first.isConnected, true)
    assert.equal(first.previousElementSibling, add, '历史按钮关闭后现有入口必须紧跟官方添加按钮')
    await act(async () => {
      first.remove()
      observer.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const injected = row.querySelector('.cx-expand-btn')
    assert.ok(injected, '历史按钮不在时入口被移除后必须补注入')
    assert.notEqual(injected, first)
    assert.equal(injected.previousElementSibling, add, '回退时紧跟最后一个官方添加按钮')
    assert.equal(row.querySelectorAll('.cx-expand-btn').length, 1)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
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
  const root = createRoot(document.getElementById('bridge-root'))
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

test('扩写按钮:会话切换时不关闭旧会话悬浮窗,后台任务保留', async () => {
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
  const root = createRoot(document.getElementById('bridge-root'))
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
    assert.equal(store.getCloseCalls(), 0, '会话切换不得关闭扩写任务')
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

test('EXP-01 弹窗开关随时可达，关闭后保留结果且不显示自动发送承诺', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({ autoSendEnabled: true }))
  const changes = []
  store.controller.setAutoSendEnabled = enabled => {
    changes.push(enabled)
    store.set({ autoSendEnabled: enabled, autoSendRemainingMs: 0 })
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => root.render(React.createElement(overlay, { controller: store.controller })))
    const panel = document.querySelector('[role="dialog"]')
    const toggle = panel.querySelector('input[role="switch"]')
    assert.ok(toggle && toggle.checked && !toggle.disabled, '流中即可关闭')
    toggle.focus()
    await act(async () => store.set({ phase: 'result', result: '完整结果', autoSendRemainingMs: 5000,
      focusReason: 'result', focusSeq: 2 }))
    assert.equal(document.activeElement, toggle)
    await act(async () => toggle.closest('label').click())
    assert.deepEqual(changes, [false])
    assert.equal(toggle.checked, false)
    assert.equal(document.getElementById('cx-expand-result').value, '完整结果')
    assert.doesNotMatch(panel.textContent, /生成完成后自动发送|即将自动发送/)
    assert.match(panel.textContent, /手动发送/)
    assert.equal(store.getSendCalls(), 0)
    await act(async () => store.set({ autoSendSaveError: '偏好未保存', autoSendCancelError: '撤销未确认' }))
    assert.match(panel.textContent, /偏好未保存/)
    assert.match(panel.textContent, /撤销未确认/)
  } finally {
    await act(async () => root.unmount())
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous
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

test('扩写按钮:主输入框 Alt+Enter 在关闭态直接打开并生成,已有结果时发送', async () => {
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
  const bodies = []
  const controller = createMirrorController(
    api, '/api/context/expand-config', '/api/context/expand', '/api/context/expand-model',
    async (url, options) => {
      if (url !== '/api/context/expand') throw new Error('未预期的请求: ' + url)
      bodies.push(JSON.parse(options.body))
      return new Response(new ReadableStream({
        start(stream) {
          const encoder = new TextEncoder()
          stream.enqueue(encoder.encode('{"type":"delta","text":"扩写后的"}\n'))
          stream.enqueue(encoder.encode('{"type":"delta","text":"结果"}\n'))
          stream.enqueue(encoder.encode('{"type":"done","text":"扩写后的结果"}\n'))
          stream.close()
        },
      }), { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    },
  )({
    requestTimeoutMs: 1000,
    modelUrl: '/api/context/expand-model',
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
  })
  let host = { draft: '请扩写', phase: 'plain' }
  const hostListeners = new Set()
  const getHost = () => host
  function useHostInput(selector) {
    const value = React.useSyncExternalStore(
      (listener) => { hostListeners.add(listener); return () => { hostListeners.delete(listener) } },
      getHost,
    )
    return selector(value)
  }
  const setHost = (next) => {
    host = { ...host, ...next }
    for (const listener of Array.from(hostListeners)) listener()
  }
  let writes = 0
  let submits = 0
  const inputActions = {
    setDraft(text) {
      writes += 1
      setHost({ draft: text })
    },
    submit() {
      submits += 1
      setHost({ draft: '', phase: 'plain' })
    },
  }
  controller.setConfig({ enabled: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const bridgeRoot = createRoot(document.getElementById('bridge-root'))
  const bridgeElement = () => React.createElement(ExpandButton, {
    sessionId: 's1',
    controller,
    useSession: (selector) => selector(false),
    useSessions: (selector) => selector(false),
    useInput: useHostInput,
    inputActions,
  })
  const composer = document.querySelector('[data-composer-input]')
  const pressAltEnter = async () => {
    composer.focus()
    const event = new dom.window.KeyboardEvent('keydown', {
      key: 'Enter', altKey: true, bubbles: true, cancelable: true,
    })
    await act(async () => { composer.dispatchEvent(event) })
    return event
  }
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller }))
      bridgeRoot.render(bridgeElement())
    })
    const first = await pressAltEnter()
    assert.equal(first.defaultPrevented, true, '主输入框 Alt+Enter 必须被接管')
    for (let tick = 0; tick < 50 && controller.getSnapshot().phase !== 'result'; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const snap = controller.getSnapshot()
    assert.equal(snap.open, true, '关闭态按 Alt+Enter 必须打开悬浮窗')
    assert.equal(snap.phase, 'result')
    assert.equal(snap.result, '扩写后的结果')
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].original, '请扩写')
    assert.equal(writes, 0, '生成阶段不得提前写入输入框')
    assert.equal(submits, 0, '生成阶段不得提前发送')

    controller.cancelAutoSend()
    const second = await pressAltEnter()
    assert.equal(second.defaultPrevented, true)
    assert.equal(writes, 1, '已有结果时主输入框 Alt+Enter 发送结果')
    assert.equal(submits, 1)
  } finally {
    await act(async () => { root.unmount(); bridgeRoot.unmount() })
    controller.dispose()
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

test('扩写悬浮窗:模型选择器列出宿主目录,切换与清空只调用控制器', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const sessionModel = { provider: 'provider-session', model: 'model-session' }
  const override = { provider: 'provider-a', model: 'model-a' }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: { status: 'ready', session: sessionModel, effective: override, source: 'override' },
    modelChoice: override,
    modelCatalog: {
      status: 'ready', error: '',
      groups: [
        { id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A' }] },
        {
          id: 'provider-b',
          name: 'Provider B',
          models: [
            { id: 'model-b', name: 'Model B' },
            { id: 'model-b2', name: 'Model B2' },
          ],
        },
      ],
    },
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    const { label, select } = findExpandModelSelect(panel)
    assert.ok(label && select, '扩写模型必须有可见标签并关联下拉框')
    assert.ok(label.control === select, '扩写模型标签必须关联到选择器')
    assert.equal(select.tagName, 'SELECT')
    assert.equal(select.disabled, false)
    assert.equal(select.selectedOptions[0]?.textContent, 'Model A', '已保存覆盖必须回显为当前选项')
    const groups = [...select.querySelectorAll('optgroup')]
    assert.deepEqual(groups.map((group) => group.label), ['Provider A', 'Provider B'])
    assert.deepEqual(
      [...groups[1].querySelectorAll('option')].map((option) => option.textContent),
      ['Model B', 'Model B2'],
    )
    const follow = [...select.options].find((option) => option.textContent.startsWith('跟随当前会话'))
    assert.ok(follow, '模型选择器必须提供跟随当前会话选项')
    assert.equal(follow.value, '', '跟随当前会话必须以空值清除覆盖')
    assert.ok(follow.textContent.includes('provider-session/model-session'),
      '跟随项应显示当前会话模型标识')
    const optionB = [...select.options].find((option) => option.textContent === 'Model B')
    assert.ok(optionB, '目录内模型应出现在选择器中')

    await act(async () => {
      select.value = optionB.value
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    assert.deepEqual(store.getSetModelCalls(), [{ provider: 'provider-b', model: 'model-b' }])
    await act(async () => {
      const current = findExpandModelSelect(panel).select
      const followOption = [...current.options].find((option) => option.textContent.startsWith('跟随当前会话'))
      current.value = followOption.value
      current.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    assert.deepEqual(store.getSetModelCalls(), [
      { provider: 'provider-b', model: 'model-b' },
      { provider: '', model: '' },
    ])
    assert.equal(store.getSendCalls(), 0, '切换模型不得发送')
    assert.equal(store.getCancelAutoSendCalls(), 0, '切换模型不得影响自动发送')
    assert.equal(store.getDraftWriteCalls(), 0, '切换模型不得改写原文或结果')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:模型选择器在生成与保存中禁用,目录状态有明确占位', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const sessionModel = { provider: 'provider-session', model: 'model-session' }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: { status: 'ready', session: sessionModel, effective: sessionModel, source: 'session' },
    modelChoice: { provider: '', model: '' },
    modelCatalog: {
      status: 'ready', error: '',
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    },
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    assert.equal(findExpandModelSelect(panel).select.disabled, false)

    await act(async () => { store.set({ phase: 'expanding' }) })
    assert.equal(findExpandModelSelect(panel).select.disabled, true, '生成中不得切换模型')
    await act(async () => { store.set({ phase: 'draft', modelSaving: true }) })
    assert.equal(findExpandModelSelect(panel).select.disabled, true, '保存中不得切换模型')
    await act(async () => { store.set({ modelSaving: false, modelChoice: null }) })
    assert.equal(findExpandModelSelect(panel).select.disabled, true, '当前模型未知时不得切换')

    await act(async () => {
      store.set({
        modelChoice: { provider: '', model: '' },
        modelCatalog: { status: 'loading', groups: [], error: '' },
      })
    })
    let select = findExpandModelSelect(panel).select
    assert.equal(select.disabled, true, '模型目录加载中不得切换')
    assert.ok([...select.options].some((option) => option.disabled
      && option.textContent.includes('模型目录加载中')), '模型目录加载中必须有明确占位')
    assert.equal(select.querySelectorAll('optgroup').length, 0, '加载中不得显示旧模型分组')

    await act(async () => {
      store.set({ modelCatalog: { status: 'error', groups: [], error: '目录读取失败' } })
    })
    select = findExpandModelSelect(panel).select
    assert.equal(select.disabled, false, '目录失败后仍可切回跟随当前会话')
    assert.ok([...select.options].some((option) => option.disabled
      && option.textContent.includes('模型目录加载失败')), '模型目录失败必须有明确占位')
    assert.equal(select.querySelectorAll('optgroup').length, 0)

    await act(async () => {
      store.set({ modelCatalog: { status: 'unavailable', groups: [], error: '' } })
    })
    select = findExpandModelSelect(panel).select
    assert.ok([...select.options].some((option) => option.disabled
      && option.textContent.includes('模型目录不可用')), '宿主无模型目录时必须有降级占位')

    await act(async () => {
      store.set({ modelCatalog: { status: 'ready', groups: [], error: '' } })
    })
    select = findExpandModelSelect(panel).select
    assert.equal(select.disabled, false)
    assert.ok([...select.options].some((option) => option.disabled
      && option.textContent.includes('模型目录暂无可用模型')), '空模型目录必须有明确空态')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:模型信息不可用时仍可选择目录模型', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: { status: 'unavailable', session: null, effective: null, source: 'none' },
    modelChoice: { provider: '', model: '' },
    modelCatalog: {
      status: 'ready', error: '',
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    },
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    const select = findExpandModelSelect(panel).select
    assert.equal(select.disabled, false, '模型信息不可用但目录可用时必须允许选择扩写模型')
    assert.ok(select.title.includes('当前会话模型不可用'), '模型信息不可用时标题不得停在加载中')
    assert.equal(select.title.includes('加载中'), false)
    const optionB = [...select.options].find((option) => option.textContent === 'Model B')
    assert.ok(optionB, '目录内模型必须可操作')

    await act(async () => {
      select.value = optionB.value
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    assert.deepEqual(store.getSetModelCalls(), [{ provider: 'provider-b', model: 'model-b' }])
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:目录外的已保存覆盖仍显示为当前自定义模型', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const sessionModel = { provider: 'provider-session', model: 'model-session' }
  const override = { provider: 'custom-provider', model: 'org/custom-model' }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: { status: 'ready', session: sessionModel, effective: override, source: 'override' },
    modelChoice: override,
    modelCatalog: {
      status: 'ready', error: '',
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    },
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    const select = findExpandModelSelect(panel).select
    const selected = select.selectedOptions[0]
    assert.ok(selected, '目录外的覆盖仍必须有当前选项')
    assert.ok(selected.textContent.includes('custom-provider/org/custom-model'),
      '目录外覆盖必须显示完整模型标识')
    assert.ok(selected.textContent.includes('自定义'))
    assert.deepEqual([...select.querySelectorAll('optgroup')].map((group) => group.label), ['Provider B'])
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:模型切换失败时提示用户且不改写内容或发送', async () => {
  const toasts = []
  const { overlay, dom, restore } = loadOverlayWithDom({
    toast: (...args) => { toasts.push(args) },
  })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const sessionModel = { provider: 'provider-session', model: 'model-session' }
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    model: { status: 'ready', session: sessionModel, effective: sessionModel, source: 'session' },
    modelChoice: { provider: '', model: '' },
    modelCatalog: {
      status: 'ready', error: '',
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    },
  }), { setModelResult: false })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const panel = document.querySelector('.cx-expand')
    const select = findExpandModelSelect(panel).select
    const optionB = [...select.options].find((option) => option.textContent === 'Model B')
    await act(async () => {
      select.value = optionB.value
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await new Promise((resolve) => setImmediate(resolve))
    })
    assert.deepEqual(store.getSetModelCalls(), [{ provider: 'provider-b', model: 'model-b' }])
    assert.ok(toasts.some(([text]) => String(text).includes('切换扩写模型失败')),
      '模型切换失败必须提示用户')
    assert.equal(store.getSendCalls(), 0)
    assert.equal(store.getDraftWriteCalls(), 0)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:控制器接入宿主模型目录并读取分组', async () => {
  const sessionModel = { provider: 'provider-session', model: 'model-session' }
  let catalogCalls = 0
  const remoteModels = {
    catalog: async () => {
      catalogCalls += 1
      return {
        ok: true,
        value: {
          default: { provider: 'provider-a', model: 'model-a' },
          routableProviders: ['provider-a'],
          groups: [{
            id: 'provider-a',
            name: 'Provider A',
            models: [{ id: 'model-a', name: 'Model A' }],
          }],
          failures: [],
        },
      }
    },
  }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/context/expand-model')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ session: sessionModel, effective: sessionModel, source: 'session' }),
      }
    }
    throw new Error('未预期的请求: ' + url)
  }
  let loaded = null
  try {
    loaded = loadOverlayWithDom({ remoteModels })
    const { controller } = loaded
    controller.setConfig({ enabled: true })
    assert.equal(controller.open('s1', {
      original: '原文',
      phase: 'plain',
      inputActions: { setDraft() {}, submit() {} },
    }), true)
    for (let tick = 0; tick < 50; tick += 1) {
      const snap = controller.getSnapshot()
      if (snap.model.status === 'ready' && snap.modelCatalog.status === 'ready') break
      await new Promise((resolve) => setImmediate(resolve))
    }
    const snap = controller.getSnapshot()
    assert.equal(catalogCalls, 1, '打开悬浮窗应读取一次宿主模型目录')
    assert.equal(snap.modelCatalog.status, 'ready')
    assert.deepEqual(snap.modelCatalog.groups.map((group) => group.id), ['provider-a'])
    assert.deepEqual(snap.modelCatalog.groups[0].models.map((entry) => entry.id), ['model-a'])
    assert.deepEqual(snap.modelChoice, { provider: '', model: '' })
  } finally {
    if (loaded) {
      loaded.controller.dispose()
      loaded.restore()
    }
    globalThis.fetch = previousFetch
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
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const bridgeRoot = createRoot(document.getElementById('bridge-root'))
  const bridgeElement = () => React.createElement(ExpandButton, {
    sessionId: 's1',
    controller,
    useSession: (selector) => selector(false),
    useSessions: (selector) => selector(false),
    useInput: useHostInput,
    inputActions,
  })
  const sendButton = () => Array.from(document.querySelectorAll('.cx-expand button'))
    .find((button) => button.textContent === '发送')
  try {
    await act(async () => {
      root.render(React.createElement(overlay, { controller }))
      bridgeRoot.render(bridgeElement())
    })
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
    await act(async () => { root.unmount(); bridgeRoot.unmount() })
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
    async (url) => {
      if (String(url) === '/api/context/expand-auto-send/claim') {
        return new Response(JSON.stringify({ owner: 'client', state: 'client' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url) === '/api/context/expand-auto-send/cancel') {
        return new Response(JSON.stringify({ state: 'canceled' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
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
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const bridgeRoot = createRoot(document.getElementById('bridge-root'))
  const bridgeElement = () => React.createElement(ExpandButton, {
    sessionId: 's1',
    controller,
    useSession: (selector) => selector(false),
    useSessions: (selector) => selector(false),
    useInput: useHostInput,
    inputActions,
  })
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
    await act(async () => {
      root.render(React.createElement(overlay, { controller }))
      bridgeRoot.render(bridgeElement())
    })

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
    await act(async () => {
      resultField.dispatchEvent(fromResult)
      for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(fromResult.defaultPrevented, true)
    assert.equal(writeCalls, 4)
    assert.equal(submitCalls, 4)
    assert.equal(controller.getSnapshot().open, false, '结果区 Alt+Enter 成功后必须关闭悬浮窗')
    assert.equal(document.querySelector('.cx-expand'), null)
    assert.equal(document.activeElement, composer, '结果区发送成功后必须把焦点还给输入框')
  } finally {
    await act(async () => { root.unmount(); bridgeRoot.unmount() })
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

test('扩写悬浮窗:提示词折叠编辑保存只调用控制器并提示成功', async () => {
  const toasts = []
  const { overlay, dom, restore } = loadOverlayWithDom({
    toast: (...args) => { toasts.push(args) },
  })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    prompt: '系统提示词', promptSaving: false,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const toggle = () => document.querySelector('.cx-expand button.cx-expand__prompt-toggle')
    assert.ok(toggle(), '提示词折叠入口必须存在')
    assert.equal(toggle().getAttribute('aria-expanded'), 'false')
    assert.equal(toggle().getAttribute('aria-controls'), null, '折叠态不得指向未渲染编辑区')
    assert.equal(toggle().closest('.cx-expand__control-row')?.querySelector('.cx-expand__control-label')?.tagName, 'SPAN',
      '折叠态标签必须是普通文本,不得悬挂 label 关联')
    assert.ok(document.getElementById('cx-expand-prompt') === null, '默认不得展开提示词编辑区')

    await act(async () => { toggle().click() })
    assert.equal(toggle().getAttribute('aria-expanded'), 'true')
    assert.equal(toggle().getAttribute('aria-controls'), 'cx-expand-prompt-panel', '展开后必须关联编辑区')
    const textarea = document.getElementById('cx-expand-prompt')
    assert.ok(textarea, '展开后必须出现提示词编辑区')
    assert.equal(textarea.value, '系统提示词')
    const label = document.querySelector('label[for="cx-expand-prompt"]')
    assert.equal(label?.textContent, '扩写提示词')
    assert.ok(label?.control === textarea, '提示词编辑区必须关联可见 label')

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    await act(async () => {
      setValue.call(textarea, '新的提示词')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.deepEqual(store.getSetPromptCalls(), ['新的提示词'])
    assert.equal(textarea.value, '新的提示词', '受控编辑区必须保留输入')

    const save = document.querySelector('.cx-expand__prompt-save')
    assert.ok(save, '展开后必须出现保存按钮')
    assert.equal(save.textContent, '保存')
    assert.equal(save.getAttribute('aria-label'), '保存扩写配置')
    const cancel = document.querySelector('.cx-expand__prompt-cancel')
    assert.ok(cancel, '展开后必须出现取消按钮')
    assert.equal(cancel.textContent, '取消')
    await act(async () => {
      save.click()
      await new Promise((resolve) => setImmediate(resolve))
    })
    assert.equal(store.getPromptSaveCalls(), 1)
    assert.ok(toasts.some(([text]) => text === '扩写配置已保存'), '保存成功必须提示')
    assert.equal(store.getSendCalls(), 0)
    assert.equal(store.getDraftWriteCalls(), 0)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:取消提示词编辑丢弃草稿并收起,重新展开回到已保存值', async () => {
  const { overlay, dom, restore } = loadOverlayWithDom()
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    prompt: '已保存提示词', savedPrompt: '已保存提示词', promptSaving: false,
  }))
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    const toggle = () => document.querySelector('.cx-expand button.cx-expand__prompt-toggle')
    await act(async () => { toggle().click() })
    const textarea = document.getElementById('cx-expand-prompt')
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    await act(async () => {
      setValue.call(textarea, '未保存草稿')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(textarea.value, '未保存草稿')

    const cancel = document.querySelector('.cx-expand__prompt-cancel')
    assert.ok(cancel, '展开后必须出现取消按钮')
    await act(async () => {
      cancel.focus()
      cancel.click()
    })
    assert.equal(store.getCancelPromptCalls(), 1)
    assert.equal(store.getPromptSaveCalls(), 0, '取消不得触发保存')
    assert.equal(store.getSendCalls(), 0)
    assert.equal(document.getElementById('cx-expand-prompt'), null, '取消后编辑区必须收起')
    assert.equal(toggle().getAttribute('aria-expanded'), 'false')
    assert.equal(toggle().getAttribute('aria-controls'), null, '取消收起后不得指向未渲染编辑区')
    assert.equal(toggle().closest('.cx-expand__control-row')?.querySelector('.cx-expand__control-label')?.tagName, 'SPAN',
      '取消收起后标签不得悬挂 label 关联')
    assert.equal(document.activeElement === toggle(), true, '取消后焦点必须回到提示词编辑入口')

    await act(async () => { toggle().click() })
    assert.equal(document.getElementById('cx-expand-prompt').value, '已保存提示词',
      '重新展开必须显示最近一次已保存提示词')

    store.setCancelPromptResult(false)
    await act(async () => { document.querySelector('.cx-expand__prompt-cancel').click() })
    assert.equal(store.getCancelPromptCalls(), 2)
    assert.equal(store.getPromptSaveCalls(), 0)
    assert.ok(document.getElementById('cx-expand-prompt'), '控制器拒绝取消时不得收起编辑区')
    assert.equal(toggle().getAttribute('aria-expanded'), 'true')
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})

test('扩写悬浮窗:提示词生成或保存中禁用取消与保存,保存失败保留面板并提示', async () => {
  const toasts = []
  const { overlay, dom, restore } = loadOverlayWithDom({
    toast: (...args) => { toasts.push(args) },
  })
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = dom.window.document
  const store = makeStore(expandSnapshot({
    phase: 'draft', original: '原文', result: '', showResult: false,
    focusTarget: 'original', focusReason: 'open', focusSeq: 1,
    prompt: '系统提示词', promptSaving: false,
  }), { savePromptResult: { ok: false, error: '写入失败' } })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => { root.render(React.createElement(overlay, { controller: store.controller })) })
    await act(async () => {
      document.querySelector('.cx-expand button.cx-expand__prompt-toggle').click()
    })
    const promptText = () => document.getElementById('cx-expand-prompt')
    const saveButton = () => document.querySelector('.cx-expand__prompt-save')
    const cancelButton = () => document.querySelector('.cx-expand__prompt-cancel')
    assert.ok(promptText() && saveButton() && cancelButton(), '展开后必须出现提示词编辑区与取消/保存按钮')

    await act(async () => { store.set({ promptSaving: true }) })
    assert.equal(promptText().readOnly, true, '保存中提示词必须只读')
    assert.equal(saveButton().disabled, true, '保存中不得再次保存')
    assert.equal(cancelButton().disabled, true, '保存中不得取消提示词')
    assert.equal(saveButton().textContent, '保存中…')

    await act(async () => { store.set({ promptSaving: false, phase: 'expanding' }) })
    assert.equal(promptText().readOnly, true, '生成中提示词必须只读')
    assert.equal(saveButton().disabled, true, '生成中不得保存')
    assert.equal(cancelButton().disabled, true, '生成中不得取消提示词')

    await act(async () => { store.set({ phase: 'draft' }) })
    assert.equal(saveButton().disabled, false, '恢复可保存后按钮必须可用')
    assert.equal(cancelButton().disabled, false, '恢复可取消后按钮必须可用')
    await act(async () => {
      saveButton().click()
      await new Promise((resolve) => setImmediate(resolve))
    })
    assert.equal(store.getPromptSaveCalls(), 1)
    assert.ok(toasts.some(([text]) => String(text).includes('保存失败: 写入失败')), '保存失败必须提示原因')
    assert.ok(promptText(), '保存失败后必须保留提示词编辑区')
    assert.equal(store.getSendCalls(), 0)
  } finally {
    await act(async () => { root.unmount() })
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    restore()
  }
})
