import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PACKAGE_ROOT, enableAct, disableAct, installDom, loadReact, loadReactDom, settle } from './helpers/real-dom.mjs'
import assert from './helpers/dom-assert.mjs'
import { fakeFetch } from './helpers/panel-harness.mjs'

// 真实设置页模块；响应形状按本仓库 GET /settings、/targets 与 /sdks 的约定。
test('设置页损坏时保留文件路径，并可以只重新加载设置恢复', async (t) => {
  enableAct()
  t.after(() => disableAct())
  const dom = installDom()
  const React = loadReact()
  const rootReact = loadReactDom()
  const opened = []
  dom.window.open = (...args) => { opened.push(args); return null }
  const state = { settings: { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' } }
  const { fetch, calls } = fakeFetch(({ path, method }) => {
    if (path === '/settings' && method === 'GET') return state.settings
    if (path === '/settings' && method === 'POST') return state.settings
    if ((path === '/targets' || path === '/sdks') && method === 'POST') return state.settings
    if (path === '/targets' && method === 'GET') return { ok: true, targets: [] }
    if (path === '/sdks' && method === 'GET') return { ok: true, sdks: [] }
    if (path === '/environments' && method === 'GET') return { ok: true, environments: { wsl: { available: true, distros: [] }, docker: { available: false, reason: 'isolated' }, remote: [] } }
    if (path === '/docker-servers' && method === 'GET') return { ok: true, servers: [] }
    if (path === '/sdk-profiles' && method === 'GET') return { ok: true, sdkProfiles: [] }
    return { ok: true }
  })
  const { createSettingsSection: start } = await import(pathToFileURL(join(PACKAGE_ROOT, 'src', 'client-settings-view.js')))
  const document = dom.document
  const container = document.createElement('div')
  document.body.append(container)
  const root = rootReact.createRoot(container)
  t.after(async () => {
    await React.act(async () => { root.unmount() })
    dom.restore()
    disableAct()
  })
  const Session = start({
    h: React.createElement,
    hooks: { useState: React.useState, useRef: React.useRef, useEffect: React.useEffect, useMemo: React.useMemo, useCallback: React.useCallback },
    request: async (path, options) => { const body = await fetch(`http://host/api/dsh-run-dashboard${path}`, options); return body.json() },
    toolIcon: () => null,
    openInHost: path => dom.window.open(path, '_blank'),
    copyText: path => dom.window.navigator.clipboard.writeText(path),
  })
  await React.act(async () => { root.render(React.createElement(Session)) })
  await settle(React)
  assert.ok(calls.some(call => call.path === '/settings'), '实际发起设置读取')
  assert.equal(document.querySelectorAll('[data-settings="settings-open-dir"]').length, 1)
  assert.equal(document.querySelectorAll('[data-settings="settings-copy-path"]').length, 1)
  const copy = Object.getOwnPropertyDescriptor(dom.window.navigator, 'clipboard')
  const copied = []
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(text) } } })
  document.querySelector('[data-settings="settings-copy-path"]').click()
  assert.deepEqual(copied, ['/isolated/settings.json'])
  document.querySelector('[data-settings="settings-open-dir"]').click()
  assert.deepEqual(opened, [['/isolated', '_blank']])
  if (copy === undefined) delete dom.window.navigator.clipboard
  else Object.defineProperty(dom.window.navigator, 'clipboard', copy)
  const targetsBlock = document.querySelector('#rd-panel-targets')
  const sdksBlock = document.querySelector('#rd-panel-sdks')
  const environmentBlock = document.querySelector('[data-settings="environment"]')
  const tabs = [...document.querySelectorAll('[role="tab"]')]
  const activePanel = () => document.querySelector('[role="tabpanel"]:not([hidden])')
  const selectTab = async (index) => {
    await React.act(async () => {
      tabs[index].click()
      for (let round = 0; round < 8; round += 1) await new Promise(done => setTimeout(done, 0))
    })
    assert.equal(tabs[index].getAttribute('aria-selected'), 'true')
  }
  const corruptedCheck = document.querySelector('[data-settings="corrupted"]')
  const observations = {
    fourBlocks: [targetsBlock, sdksBlock, environmentBlock, corruptedCheck?.closest('.rd-settings-block')].every(Boolean),
    path: document.body.textContent.split('/isolated/settings.json').length >= 2,
    targetError: targetsBlock.textContent.includes('全局设置文件损坏'),
    targetEmpty: targetsBlock.querySelectorAll('.rd-settings-item').length === 0,
    sdkError: sdksBlock.textContent.includes('全局设置文件损坏'),
    sdkLocked: await (async () => {
      await selectTab(1)
      return [...activePanel().querySelectorAll('.rd-button-primary')].every(button => button.disabled)
    })(),
    sdkEmpty: sdksBlock.querySelectorAll('.rd-settings-item').length === 0,
    envError: environmentBlock.textContent.includes('全局设置文件损坏'),
    envLocked: await (async () => {
      await selectTab(3)
      return document.querySelector('[data-settings="environment-reprobe"]').disabled
    })(),
  }
  assert.ok(Object.values(observations).every(Boolean), `设置页显示损坏、路径、降级，并保留四块：${JSON.stringify(observations)}`)
  const reload = document.querySelector('[data-settings="settings-reload"]')
  const unfixedCalls = calls.length
  await React.act(async () => { reload.click() })
  await settle(React, 10)
  assert.equal(targetsBlock.querySelectorAll('[data-settings="corrupted-path"]').length, 1, '仍损坏时不改变提示')
  assert.equal(document.querySelectorAll('[data-settings="settings-open-dir"]').length, 1, '仍损坏时不丢失路径入口')
  assert.equal(document.querySelectorAll('[data-settings="settings-copy-path"]').length, 1)
  assert.deepEqual(calls.slice(unfixedCalls).map(call => [call.path, call.method]), [['/settings', 'GET']], '仍损坏时也只重读设置')
  const normalSettings = { ok: true, settings: { logMemoryLimitMiB: 8, min: 1, max: 128, default: 8 } }
  state.settings = normalSettings

  await selectTab(0)
  const count = calls.filter(call => call.path === '/settings').length
  const otherReads = calls.filter(call => call.path !== '/settings' && call.method === 'GET').length
  await React.act(async () => { reload.click() })
  await settle(React, 12)
  assert.equal(calls.filter(call => call.path === '/settings').length, count + 1, '重新加载实际重新读取设置')
  assert.equal(calls.filter(call => call.path !== '/settings' && call.method === 'GET').length, otherReads, '重新加载不读取其他区块')
  const restored = await fetch('http://host/api/dsh-run-dashboard/settings')
  assert.equal((await restored.json()).ok, true, '设置文件已修复')
  assert.equal(Boolean(document.body.textContent.includes('全局设置文件损坏')), false, '设置修复后损坏提示消失')
  assert.equal(calls.some(call => call.path === '/settings' && call.method === 'POST'), false, '重新加载只读设置')
})
