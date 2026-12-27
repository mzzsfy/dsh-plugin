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
  const registration = slots.find(({ definition }) => definition.name === 'plugins.bundle.config'
    && definition.key === '@mzzsfy/dsh-context-manager')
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

test('EXP-04 读取中和失败不伪装开启；重试后按实际值显示，写失败时不报成功', async () => {
  const loaded = loadSettingsWithDom()
  const originalFetch = globalThis.fetch
  const read = Promise.withResolvers()
  let attempts = 0
  globalThis.fetch = async (url, options) => {
    if (!url.endsWith('history-button-enabled')) return originalFetch(url, options)
    if (options.method === 'POST') return jsonResponse({ enabled: false })
    return ++attempts === 1 ? read.promise : jsonResponse({ enabled: false })
  }
  const mounted = await mountAndOpen(loaded)
  try {
    const group = mounted.document.querySelector('.cx-group__children')
    assert.equal(group.querySelectorAll('input:enabled').length, 0)
    assert.match(group.textContent, /读取/)
    await act(async () => { read.reject(new Error('离线')) })
    assert.equal(group.querySelectorAll('input:checked').length, 0)
    assert.match(group.textContent, /失败/)
    await act(async () => { group.querySelector('button').click() })
    const control = group.querySelector('input:enabled')
    assert.equal(control.checked, false)
    await act(async () => { control.click() })
    assert.equal(group.querySelector('input:enabled').checked, false)
    assert.equal(loaded.toasts.at(-1)[1].kind, 'error')
  } finally { await mounted.restore() }
})

test('设置页:保留历史、撤回、克隆和扩写，不再请求已删除的开关', async () => {
  const loaded = loadSettingsWithDom()
  let mounted
  try {
    mounted = await mountAndOpen(loaded)
    const { document } = mounted
    assert.equal(document.querySelector('.cx-card__name')?.textContent, '对话增强')
    await waitFor(() => document.querySelector('.cx-card--open'), '设置卡片未展开')
    assert.equal(document.querySelector('.cx-panel__hint')?.textContent, '开关变更刷新页面后生效。')

    const groupTitles = [...document.querySelectorAll('.cx-group__title')].map((el) => el.textContent)
    assert.deepEqual(groupTitles, ['历史输入', '对话操作', '工作区', '提示词扩写'])
    assert.ok(!loaded.requests.some(({ url }) => /\/(fork|copy-sid)-/.test(url)))
    const switchLabels = [...document.querySelectorAll('.cx-switch__label')].map((el) => el.textContent)
    assert.deepEqual(switchLabels, [
      '历史输入浮层(Alt+↑)',
      '输入框历史按钮',
      '插话撤回',
      '克隆仓库按钮',
      '提示词扩写(Alt+:)',
      '输入框扩写图标',
    ])
    const helpPatterns = [
      /搜索.*常用提示词.*草稿/,
      /历史按钮.*关闭.*Alt\+↑/,
      /未应用.*撤回.*草稿.*附件/,
      /克隆仓库.*远程 Git 地址/,
      /Alt\+:.*Alt\+Enter.*自动发送.*修改/,
      /扩写图标.*关闭.*Alt\+:/,
    ]
    const rows = [...document.querySelectorAll('.cx-card .cx-switch')]
    assert.equal(rows.length, helpPatterns.length)
    for (const [index, row] of rows.entries()) {
      const help = document.getElementById(row.querySelector('input').getAttribute('aria-describedby'))
      assert.ok(help && help === row.nextElementSibling, `${switchLabels[index]} 应关联紧随开关的说明`)
      assert.match(help.textContent, helpPatterns[index])
    }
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
      { title: '对话操作', rows: ['插话撤回'], children: [] },
      { title: '工作区', rows: ['克隆仓库按钮'], children: [] },
      { title: '提示词扩写', rows: ['提示词扩写(Alt+:)'], children: ['输入框扩写图标'] },
    ])

    await waitFor(() => loaded.requests.filter((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'GET').length >= 2, '扩写开关配置未读取')
    await act(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    assert.ok(document.getElementById('cx-expand-prompt') === null,
      '设置页不得再出现扩写提示词输入')
    assert.ok(document.querySelector('.cx-expand-config') === null,
      '设置页不得再出现扩写配置编辑区')
    assert.ok(document.querySelector('.cx-expand-config__btn') === null,
      '设置页不得再出现保存扩写配置按钮')
    assert.ok(document.getElementById('cx-expand-provider') === null,
      '设置页不得再出现模型 provider 输入')
    assert.ok(document.getElementById('cx-expand-model') === null,
      '设置页不得再出现模型 id 输入')
    assert.ok(document.querySelector('label[for="cx-expand-provider"]') === null)
    assert.ok(document.querySelector('label[for="cx-expand-model"]') === null)
    assert.ok(document.getElementById('cx-expand-route-help') === null)
    assert.equal(document.querySelectorAll('.cx-expand-config__help').length, 0, '旧的模型填写说明必须移除')
    const expandGroup = document.querySelectorAll('.cx-group')[3]
    assert.equal(expandGroup.querySelectorAll('.cx-switch').length, 2,
      '提示词扩写组只保留两个开关')
    assert.equal(expandGroup.querySelectorAll('textarea').length, 0,
      '提示词扩写组不得再出现文本输入')
    assert.equal(expandGroup.querySelectorAll('input:not([type="checkbox"])').length, 0,
      '提示词扩写组不得再出现非开关输入')
    assert.equal(
      document.querySelector('.cx-card__description')?.textContent,
      '历史输入、插话撤回、克隆仓库和提示词扩写',
    )
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})

for (const enabled of [false, true]) {
  test(`设置页:克隆入口${enabled ? '开启' : '关闭'}时常显两种入口与目标路径说明`, async () => {
    const loaded = loadSettingsWithDom()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, options) => url === '/api/context/clone-enabled'
      ? jsonResponse({ enabled }) : originalFetch(url, options)
    let mounted
    try {
      mounted = await mountAndOpen(loaded)
      const { document } = mounted
      const row = [...document.querySelectorAll('.cx-switch')].find(el => el.textContent === '克隆仓库按钮')
      const input = row.querySelector('input')
      assert.equal(input.checked, enabled)
      const help = document.getElementById(input.getAttribute('aria-describedby'))
      assert.ok(help && row.closest('.cx-group').contains(help), '说明应在开关所在的工作区分组内')
      assert.ok(!help.closest('[hidden], [aria-hidden="true"]'))
      assert.match(help.textContent, /添加工作区.*克隆仓库/)
      assert.match(help.textContent, /工作区列表.*克隆图标/)
      assert.match(help.textContent, /远程 Git 地址/)
      assert.match(help.textContent, /完整路径.*父目录.*存在/)
      assert.match(help.textContent, /目标目录.*空.*不存在/)
      assert.match(help.textContent, /浅克隆.*最新提交/)
      assert.match(help.textContent, /自动打开.*工作区/)
    } finally {
      if (mounted) await mounted.restore()
      else loaded.restore()
    }
  })
}

test('设置页:扩写开关默认勾选,切换只提交开关字段', async () => {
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

    await act(async () => { input.click() })
    await waitFor(() => loaded.requests.some((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.enabled === false),
    '关闭扩写开关未提交')
    const toggled = loaded.requests.find((request) => request.url === EXPAND_CONFIG_URL
      && request.method === 'POST' && request.body && request.body.enabled === false)
    assert.deepEqual(toggled.body, { enabled: false }, '切换总开关只提交 enabled')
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
      && request.method === 'GET').length >= 2, '扩写设置未读取')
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
      && request.method === 'GET').length >= 2, '扩写设置未读取')
    await waitFor(() => iconInput.checked === false, '配置读取为关闭后图标开关必须未勾选')
    assert.equal(masterInput.checked, true, '总开关仍按 enabled 读取为开启')
  } finally {
    if (mounted) await mounted.restore()
    else loaded.restore()
  }
})
