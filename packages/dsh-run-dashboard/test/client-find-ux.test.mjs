// 日志搜索深搜模态框焦点:真实 React + jsdom 挂载 src/client-search-view.js。
//
// 场景(BDD):
//   Given 搜索条已打开且输入框持有焦点(前置由夹具布好)
//   When 打开深搜模态框
//   Then 模态框 role=dialog aria-modal=true,焦点落在模态框内(关闭按钮)
//   When 在模态框内首/尾控件上按 Tab / Shift+Tab
//   Then 焦点在模态框内首尾循环,事件被拦截,不逃到模态框外
//   When 模态框开着、焦点在模态框外按 Esc
//   Then Esc 归模态框(事件已处理)并关闭模态框
//   When 模态框关闭(关闭按钮 / Esc)
//   Then 焦点回到搜索条输入框;输入框已不在文档时回退到日志区,不留在 body

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const VIEW_PATH = new URL('../src/client-search-view.js', import.meta.url)

let shared = null

function domRig() {
  if (shared === null) {
    enableAct()
    const dom = installDom()
    shared = { dom, React: loadReact(), ReactDOMClient: loadReactDom() }
  }
  return shared
}

async function createModalHost() {
  const { dom, React, ReactDOMClient } = domRig()
  const view = await import(VIEW_PATH.href)
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  const Modal = view.createDeepSearchModal({ h: React.createElement, hooks: { useState: React.useState, useEffect: React.useEffect, useRef: React.useRef } })
  const fetchJson = async () => {
    return {
      ok: true,
      snapshotId: 'snap-1',
      runSeq: 1,
      fileBytes: 5,
      totalMatches: 1,
      truncatedAt: 1000,
      page: { pageIndex: 1, pageSize: 100, items: [{ index: 1, line: 1, byte: 0, summary: 'alpha', inTruncatedTail: false }], hasNext: false },
    }
  }
  const refresh = async () => {
    await settleOnce(React, 12)
  }
  const scope = { opened: true }
  const draw = async () => {
    await React.act(async () => {
      instance.render(scope.opened
        ? React.createElement(Modal, {
          runId: 'run-1',
          pattern: 'alpha',
          options: view.DEFAULT_OPTIONS,
          fetchJson,
          onClose: () => { scope.opened = false; instance.render(null) },
        })
        : null)
    })
    await refresh()
  }
  return {
    dom,
    React,
    view,
    container,
    scope,
    draw,
    refresh,
    async close() {
      await React.act(async () => {
        instance.unmount()
      })
      container.remove()
      dom.document.body.replaceChildren()
    },
    async click(node) {
      await React.act(async () => {
        node.click()
      })
      await refresh()
    },
  }
}

test('深搜:打开即聚焦模态框内,role=dialog 且 aria-modal=true', async () => {
  const host = await createModalHost()
  try {
    await host.draw()
    const modal = host.dom.document.querySelector('.rd-deep')
    assert.ok(modal, '模态框已打开')
    assert.equal(modal.getAttribute('role'), 'dialog')
    assert.equal(modal.getAttribute('aria-modal'), 'true')
    assert.equal(host.dom.document.activeElement, modal.querySelector('[data-deep="close"]'), '焦点落在关闭按钮')
  } finally {
    await host.close()
  }
})

test('深搜:Tab 在模态框内首尾循环,不逃到外面', async () => {
  const host = await createModalHost()
  try {
    await host.draw()
    const modal = host.dom.document.querySelector('.rd-deep')
    const focusables = [...modal.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])')]
    assert.ok(focusables.length >= 2, '模态框里有多个可聚焦控件')
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    last.focus()
    const forward = new host.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    last.dispatchEvent(forward)
    assert.equal(forward.defaultPrevented, true, '最后一个控件上 Tab 被拦截')
    assert.equal(host.dom.document.activeElement, first, 'Tab 回到第一个控件')
    first.focus()
    const backward = new host.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    first.dispatchEvent(backward)
    assert.equal(backward.defaultPrevented, true, '第一个控件上 Shift+Tab 被拦截')
    assert.equal(host.dom.document.activeElement, last, 'Shift+Tab 回到最后一个控件')
  } finally {
    await host.close()
  }
})

test('深搜:模态框开着、焦点在模态框外按 Esc,仍归模态框并关闭', async () => {
  const host = await createModalHost()
  try {
    await host.draw()
    const outside = host.dom.document.createElement('button')
    host.dom.document.body.appendChild(outside)
    outside.focus()
    const event = new host.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    outside.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true, 'Esc 被模态框拦截')
    assert.equal(host.scope.opened, false, '模态框关闭')
  } finally {
    await host.close()
  }
})

test('深搜:关闭按钮关闭后焦点回到搜索条输入框', async () => {
  const host = await createModalHost()
  try {
    const input = host.dom.document.createElement('input')
    input.setAttribute('data-find', 'input')
    host.dom.document.body.appendChild(input)
    await host.draw()
    const close = host.dom.document.querySelector('[data-deep="close"]')
    await host.React.act(async () => {
      close.click()
    })
    assert.equal(host.scope.opened, false)
    assert.equal(host.dom.document.activeElement, input, '焦点回到搜索输入框')
  } finally {
    await host.close()
  }
})

test('深搜:Esc 关闭后同样恢复焦点到搜索输入框', async () => {
  const host = await createModalHost()
  try {
    const input = host.dom.document.createElement('input')
    input.setAttribute('data-find', 'input')
    host.dom.document.body.appendChild(input)
    await host.draw()
    const close = host.dom.document.querySelector('[data-deep="close"]')
    await host.React.act(async () => {
      close.dispatchEvent(new host.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(host.scope.opened, false)
    assert.equal(host.dom.document.activeElement, input, 'Esc 关闭后焦点回搜索输入框')
  } finally {
    await host.close()
  }
})

test('深搜:输入框已不在文档时关闭,焦点回退到日志区而不是 body', async () => {
  const host = await createModalHost()
  try {
    const log = host.dom.document.createElement('div')
    log.className = 'rd-log'
    log.tabIndex = -1
    host.dom.document.body.appendChild(log)
    await host.draw()
    await host.click(host.dom.document.querySelector('[data-deep="close"]'))
    assert.equal(host.dom.document.querySelector('.rd-deep'), null)
    assert.equal(host.dom.document.activeElement, log, '焦点回退到日志区')
  } finally {
    await host.close()
  }
})
