// r24 L31/L50: 拖动写盘失败保留真实原因、回滚与读回后的基准。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { loadReact } from './helpers/real-dom.mjs'
import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const rowText = (plugin) => plugin.document.querySelector('.rd-list')?.textContent ?? ''
const undoLines = (plugin) => [...plugin.document.querySelectorAll('[data-notice-kind="feedback"]')].map(node => node.textContent)
const body = value => value ?? value?.textContent ?? ''
const appBodyOf = plugin => [...plugin.document.querySelectorAll('.rd-float-panel')].map(node => node.textContent).join('')
const writeOf = (plugin, path) => plugin.calls.filter(call => call.path === path && call.method !== 'GET')
const stubDrag = (plugin, node, top, bottom) => {
  const React = loadReact()
  const propsKey = Object.keys(node).find(key => key.startsWith('__reactProps$'))
  const onPointerDown = node[propsKey]?.onPointerDown
  assert.equal(typeof onPointerDown, 'function')
  return { React, onPointerDown }
}

test('跨组拖动第二步被服务端拒绝，真实撤销原因被保留而不会被伪装成运行被拒', async t => {
  let fail = false
  let externalWrites = 0
  let authoritativeRevision = 7
  const seenRevisions = []
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method, body }) => {
      if (path === '/scan') return { ok: true, workspace: '/work/a', revision: 7, configs: [config('a', 0), config('x', 1000, { group: 'G' }), config('y', 2000)], groups: [{ name: 'G', collapsed: false, lastOrder: null, createdSeq: 1 }], runs: [] }
      if (path === '/configs/group' && method === 'PATCH') {
        return { ok: true, revision: 8 + externalWrites }
      }
      if (path === '/configs/order' && method === 'POST') {
        const wanted = JSON.parse(String(body))
        seenRevisions.push(wanted.expectedRevision)
        if (fail) {
          externalWrites = 1
          authoritativeRevision = 9
          return { ok: false, code: 'config/externally-modified', revision: authoritativeRevision }
        }
        return { ok: true, revision: wanted.expectedRevision + 1 }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = id => plugin.document.querySelector(`.rd-row[data-config-id="${id}"]`)
  const old = plugin.dom.window.HTMLElement.prototype.getBoundingClientRect
  plugin.dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const id = this.getAttribute?.('data-config-id')
    if (id === 'a' || id === 'x' || id === 'y') return { top: id === 'a' ? 0 : id === 'x' ? 20 : 40, bottom: id === 'a' ? 20 : id === 'x' ? 40 : 60, left: 0, right: 200, width: 200, height: 20 }
    return old.call(this)
  }
  const drag = async () => {
    const { React, onPointerDown } = stubDrag(plugin, row('y'), 40, 60)
    await React.act(async () => {
      onPointerDown({ currentTarget: row('y'), target: row('y'), clientX: 100, clientY: 50, pointerId: 1, preventDefault() {}, stopPropagation() {} })
      for (const y of [56, 25]) {
        const move = new plugin.dom.window.Event('pointermove', { bubbles: true })
        Object.defineProperty(move, 'clientX', { value: 100 })
        Object.defineProperty(move, 'clientY', { value: y })
        plugin.dom.window.dispatchEvent(move)
      }
      const up = new plugin.dom.window.Event('pointerup', { bubbles: true })
      Object.defineProperty(up, 'clientX', { value: 100 })
      Object.defineProperty(up, 'clientY', { value: 25 })
      plugin.dom.window.dispatchEvent(up)
    })
  }
  fail = true
  await drag()
  assert.equal(writeOf(plugin, '/configs/group').length, 1, '分组已写入')
  assert.equal(writeOf(plugin, '/configs/order').length, 1, '排序失败一次')
  assert.equal(plugin.pageSession.rejected, null, '面板拖动失败不记运行被拒')
  assert.deepEqual(undoLines(plugin), ['本次操作已撤销：配置文件已被外部修改，请重新加载工作区'])
  assert.equal(seenRevisions.at(-1), 9, '分组已经落盘，后续使用新版本而不是旧版本')
  const failedRevision = seenRevisions.at(-1)
  for (const offset of [1, 2]) {
    await drag()
    assert.equal(writeOf(plugin, '/configs/group').length, offset + 1, '仍使用公开拖动操作')
    assert.equal(seenRevisions.at(-1), failedRevision, '重读后仍以磁盘最新版本提交')
  }
  assert.deepEqual(undoLines(plugin), ['本次操作已撤销：配置文件已被外部修改，请重新加载工作区'], '重复失败合并为事件而非重复同文案')
})
