import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const EXPAND_CONFIG_URL = '/api/context/expand-config'

function jsonResponse(payload) {
  return { ok: true, json: async () => payload }
}

function loadSettingsWithDom(overrides = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost',
  })
  const win = dom.window
  const keys = [
    'window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
    'HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'getComputedStyle', 'ResizeObserver', 'fetch',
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
  globalThis.ResizeObserver = win.ResizeObserver
  win.__navicIcons = { register() {} }
  let captured = null
  win.__ModuleLoader__ = { load(definition) { captured = definition } }

  const config = {
    enabled: true, buttonEnabled: true, prompt: '系统提示词', provider: 'provider-a', model: 'model-b',
    ...overrides,
  }
  const requests = []
  const toasts = []
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET'
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined
    requests.push({ url, method, body })
    if (url === EXPAND_CONFIG_URL) {
      if (method === 'GET') return jsonResponse(config)
      return jsonResponse({
        enabled: typeof body.enabled === 'boolean' ? body.enabled : config.enabled,
        buttonEnabled: typeof body.buttonEnabled === 'boolean' ? body.buttonEnabled : config.buttonEnabled,
        prompt: body.prompt === undefined ? config.prompt : body.prompt,
        provider: body.provider === undefined ? config.provider : body.provider,
        model: body.model === undefined ? config.model : body.model,
      })
    }
    return jsonResponse({ enabled: true })
  }

  runInThisContext(CLIENT_SRC, { filename: 'client.js' })
  assert.ok(captured, 'client.js 必须注册插件')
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
  const plugin = captured.factory((specifier) => {
    if (specifier === 'react') return React
    if (specifier === '@mzzsfy/dsh-common-tools/client') {
      return { toast: { show: (...args) => { toasts.push(args) } } }
    }
    throw new Error('模块表缺依赖:' + specifier)
  })
  plugin.apply(context)
  const registration = slots.find(({ definition }) => definition.name === 'settings.plugin.item'
    && definition.id === 'context')
  assert.ok(registration, '必须注册设置卡片')
  return {
    panel: registration.component,
    dom,
    requests,
    toasts,
    restore: () => {
      dom.window.close()
      for (const key of keys) {
        const descriptor = saved.get(key)
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    },
  }
}

async function waitFor(check, message) {
  for (let tick = 0; tick < 50; tick += 1) {
    if (check()) return
    await act(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  }
  assert.fail(message)
}

async function mountAndOpen(loaded) {
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const document = loaded.dom.window.document
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  await act(async () => { root.render(React.createElement(loaded.panel)) })
  await act(async () => { document.querySelector('.cx-card__header').click() })
  return {
    document,
    root,
    restore: async () => {
      await act(async () => { root.unmount() })
      globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
      loaded.restore()
    },
  }
}

test('设置页:九个开关按四组排列并保留全部扩写配置', async () => {
  const loaded = loadSettingsWithDom()
  let mounted
  try {
    mounted = await mountAndOpen(loaded)
    const { document } = mounted
    assert.equal(document.querySelector('.cx-card__name')?.textContent, '对话增强')
    assert.equal(
      document.querySelector('.cx-card__description')?.textContent,
      '历史输入、对话操作、会话与工作区、提示词扩写的启停与配置',
    )
    await waitFor(() => document.querySelector('.cx-card--open'), '设置卡片未展开')
    assert.equal(document.querySelector('.cx-panel__hint')?.textContent, '开关变更刷新页面后生效。')

    const groupTitles = [...document.querySelectorAll('.cx-group__title')].map((el) => el.textContent)
    assert.deepEqual(groupTitles, ['历史输入', '对话操作', '会话与工作区', '提示词扩写'])
    const switchLabels = [...document.querySelectorAll('.cx-switch__label')].map((el) => el.textContent)
    assert.deepEqual(switchLabels, [
      '历史输入浮层(Alt+↑)',
      '输入框历史按钮',
      '插话撤回',
      '对话 fork',
      '分叉后自动重发',
      '标题栏复制 sessionId',
      '克隆仓库按钮',
      '提示词扩写(Alt+:)',
      '输入框扩写图标',
    ])
    const directSwitchLabels = (group, containerClass) => {
      const container = [...group.children].find((child) => child.classList.contains(containerClass))
      if (!container) return []
      return [...container.children]
        .filter((child) => child.classList.contains('cx-switch'))
        .map((row) => row.querySelector('.cx-switch__label')?.textContent)
    }
    const groups = [...document.querySelectorAll('.cx-group')].map((group) => ({
      title: group.querySelector('.cx-group__title')?.textContent,
      rows: directSwitchLabels(group, 'cx-group__rows'),
      children: directSwitchLabels(group, 'cx-group__children'),
    }))
    assert.deepEqual(groups, [
      { title: '历史输入', rows: ['历史输入浮层(Alt+↑)'], children: ['输入框历史按钮'] },
      { title: '对话操作', rows: ['插话撤回', '对话 fork'], children: ['分叉后自动重发'] },
      { title: '会话与工作区', rows: ['标题栏复制 sessionId', '克隆仓库按钮'], children: [] },
      { title: '提示词扩写', rows: ['提示词扩写(Alt+:)'], children: ['输入框扩写图标'] },
    ])

    await waitFor(() => document.getElementById('cx-expand-prompt'), '扩写配置字段未加载')
    assert.equal(document.getElementById('cx-expand-prompt').value, '系统提示词')
    assert.equal(document.getElementById('cx-expand-provider').value, 'provider-a')
    assert.equal(document.getElementById('cx-expand-model').value, 'model-b')
    assert.equal(document.querySelector('label[for="cx-expand-prompt"]')?.textContent, '扩写提示词')
    assert.equal(document.querySelector('label[for="cx-expand-provider"]')?.textContent, '扩写模型 provider')
    assert.equal(document.querySelector('label[for="cx-expand-model"]')?.textContent, '扩写模型 id')
    assert.equal(document.querySelectorAll('.cx-expand-config__help').length, 1)
    assert.equal(document.querySelector('.cx-expand-config__help')?.textContent,
      'provider 与模型 id 需同时填写,留空任一使用目标会话当前模型')
    assert.equal(document.getElementById('cx-expand-provider')?.getAttribute('aria-describedby'), 'cx-expand-route-help')
    assert.equal(document.getElementById('cx-expand-model')?.getAttribute('aria-describedby'), 'cx-expand-route-help')
    assert.equal(document.getElementById('cx-expand-route-help')?.textContent,
      'provider 与模型 id 需同时填写,留空任一使用目标会话当前模型')
    assert.equal(document.querySelector('.cx-expand-config__btn')?.textContent, '保存扩写配置')
    assert.equal(document.querySelectorAll('.cx-expand-config textarea, .cx-expand-config input').length, 3)
    assert.ok(document.querySelectorAll('.cx-group')[3].querySelector('.cx-expand-config'),
      '扩写配置必须归在提示词扩写组内')
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})

test('设置页:扩写开关默认勾选,可关闭并保存扩写配置', async () => {
  const loaded = loadSettingsWithDom()
  let mounted
  try {
    mounted = await mountAndOpen(loaded)
    const { document } = mounted
    const expandInput = () => {
      const label = [...document.querySelectorAll('.cx-switch__label')]
        .find((el) => el.textContent === '提示词扩写(Alt+:)')
      return label?.closest('.cx-switch')?.querySelector('input[type="checkbox"]')
    }
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'GET'), '扩写配置未读取')
    const input = expandInput()
    assert.ok(input, '提示词扩写开关必须存在')
    assert.equal(input.checked, true, '提示词扩写默认勾选')

    await waitFor(() => document.getElementById('cx-expand-prompt'), '扩写配置字段未加载')
    await act(async () => { document.querySelector('.cx-expand-config__btn').click() })
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && Object.hasOwn(request.body, 'prompt')),
    '保存扩写配置未提交')
    const saved = loaded.requests.find((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && Object.hasOwn(request.body, 'prompt'))
    assert.deepEqual(saved.body, { prompt: '系统提示词', provider: 'provider-a', model: 'model-b' })

    await act(async () => { input.click() })
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.enabled === false),
    '关闭扩写开关未提交')
    await waitFor(() => loaded.toasts.some(([text]) => text === '提示词扩写已停用,刷新页面后生效'),
      '关闭扩写开关后缺少刷新生效提示')
    assert.equal(input.checked, false, '关闭后开关应显示未勾选')
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})

test('设置页:扩写图标开关可独立关闭和恢复,不改总开关', async () => {
  const loaded = loadSettingsWithDom()
  let mounted
  try {
    mounted = await mountAndOpen(loaded)
    const { document } = mounted
    const switchByLabel = (text) => {
      const label = [...document.querySelectorAll('.cx-switch__label')]
        .find((el) => el.textContent === text)
      return label?.closest('.cx-switch')
    }
    const iconRow = switchByLabel('输入框扩写图标')
    const iconInput = iconRow?.querySelector('input[type="checkbox"]')
    const masterInput = switchByLabel('提示词扩写(Alt+:)')?.querySelector('input[type="checkbox"]')
    assert.ok(iconRow && iconInput, '扩写图标开关必须存在')
    assert.equal(iconInput.checked, true, '扩写图标默认勾选')
    assert.match(iconRow.getAttribute('title'), /关闭仅隐藏图标/, '图标开关说明必须写明只隐藏图标')
    assert.match(iconRow.getAttribute('title'), /Alt\+:/, '图标开关说明必须写明快捷键保留')
    assert.match(iconRow.getAttribute('title'), /刷新页面/, '图标开关说明必须写明刷新生效')

    await waitFor(() => loaded.requests.filter((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'GET').length >= 3, '扩写设置未读取')
    await act(async () => { iconInput.click() })
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.buttonEnabled === false),
    '关闭扩写图标开关未提交')
    const off = loaded.requests.find((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.buttonEnabled === false)
    assert.equal(Object.hasOwn(off.body, 'enabled'), false, '关闭图标开关不得提交总开关字段')
    await waitFor(() => loaded.toasts.some(([text]) => text === '输入框扩写图标已停用,刷新页面后生效'),
      '关闭扩写图标开关后缺少刷新生效提示')
    assert.equal(iconInput.checked, false, '关闭后图标开关应显示未勾选')
    assert.equal(masterInput.checked, true, '关闭图标开关不得改变总开关勾选状态')

    await act(async () => { iconInput.click() })
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.buttonEnabled === true),
    '恢复扩写图标开关未提交')
    await waitFor(() => loaded.toasts.some(([text]) => text === '输入框扩写图标已启用,刷新页面后生效'),
      '恢复扩写图标开关后缺少刷新生效提示')
    assert.equal(iconInput.checked, true, '恢复后图标开关应显示勾选')
    assert.equal(masterInput.checked, true, '恢复图标开关不得改变总开关勾选状态')
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})

test('设置页:图标开关读取持久化的关闭值并显示未勾选', async () => {
  const loaded = loadSettingsWithDom({ buttonEnabled: false })
  let mounted
  try {
    mounted = await mountAndOpen(loaded)
    const { document } = mounted
    const switchByLabel = (text) => {
      const label = [...document.querySelectorAll('.cx-switch__label')]
        .find((el) => el.textContent === text)
      return label?.closest('.cx-switch')
    }
    const iconInput = switchByLabel('输入框扩写图标')?.querySelector('input[type="checkbox"]')
    const masterInput = switchByLabel('提示词扩写(Alt+:)')?.querySelector('input[type="checkbox"]')
    assert.ok(iconInput && masterInput, '扩写总开关与图标开关必须存在')
    await waitFor(() => loaded.requests.filter((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'GET').length >= 3, '扩写设置未读取')
    await waitFor(() => iconInput.checked === false, '配置读取为关闭后图标开关必须未勾选')
    assert.equal(masterInput.checked, true, '总开关仍按 enabled 读取为开启')
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})
