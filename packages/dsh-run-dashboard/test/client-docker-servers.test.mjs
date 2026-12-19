// Docker 服务器与单一 Docker 目标(UI-05/06):选中 Docker 才按需读取服务器,
// 服务器别名的新增、改名、删除与目标提交都走约定的数据面。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { createSettingsSection } from '../src/client-settings-view.js'
import {
  dockerServerFailureText,
  dockerServerLabelOf,
  dockerServerOptions,
  dockerServerPayloadOf,
  dockerServerValidationOf,
  dockerServersOf,
  dockerTargetPayloadOf,
} from '../src/client-docker-servers.js'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const LOCAL_SERVER = { serverId: 'local', name: '本机 Docker', transport: 'local' }
const SSH_SERVER = { serverId: 'ssh-dev', name: '研发引擎', transport: 'ssh', sshHost: 'dev-alias' }

function routesOf(state) {
  return (path, method, body, search) => {
    if (path === '/targets' && method === 'POST') {
      const target = JSON.parse(String(body)).target
      state.targets.push(target)
      return { ok: true, targetIds: [`t-${state.targets.length}`], targets: state.targets }
    }
    if (path === '/targets' && method === 'DELETE') {
      const id = new URLSearchParams(search).get('targetId')
      state.targets = state.targets.filter(item => item.targetId !== id)
      return { ok: true }
    }
    if (path === '/targets') return { ok: true, hostPlatform: state.hostPlatform ?? 'win32', targets: state.targets }
    if (path === '/sdks') return { ok: true, items: [] }
    if (path === '/settings') return { ok: true, settings: { logMemoryLimitMiB: 16, min: 1, max: 256, default: 16 } }
    if (path === '/environments') return { wsl: { available: true, distros: ['Ubuntu'] }, docker: { available: false }, remote: [] }
    if (path === '/docker-servers' && method === 'GET') {
      state.serverReads += 1
      if (state.serverReply !== null) return state.serverReply
      return { ok: true, servers: state.servers.map(item => ({ ...item })) }
    }
    if (path === '/docker-servers' && method === 'POST') {
      const server = JSON.parse(String(body)).server
      state.serverWrites.push(server)
      if (state.serverWriteReply !== null) return state.serverWriteReply
      const currentId = state.serverEditSelector?.()
      const existing = state.servers.find(item => item.serverId === currentId)
      const row = existing === undefined
        ? { serverId: `ssh-${++state.serverSeq}`, ...server }
        : { ...existing, ...server }
      if (existing === undefined) state.servers.push(row)
      else state.servers = state.servers.map(item => (item.serverId === row.serverId ? row : item))
      state.lastServerId = row.serverId
      return { ok: true, serverId: row.serverId, servers: state.servers.map(item => ({ ...item })) }
    }
    if (path === '/docker-servers' && method === 'DELETE') {
      const id = new URLSearchParams(search).get('serverId')
      state.serverDeletes.push(id)
      if (state.serverDeleteReply !== null) return state.serverDeleteReply
      state.servers = state.servers.filter(item => item.serverId !== id)
      return { ok: true, servers: state.servers.map(item => ({ ...item })) }
    }
    return { ok: true }
  }
}

async function mount(state) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const ReactDOM = loadReactDom()
  const calls = []
  const routes = routesOf(state)
  const request = async (path, init = {}) => {
    const method = init.method ?? 'GET'
    const full = new URL(path, 'http://host')
    calls.push({ path: full.pathname, method, body: init.body ?? null, search: full.search })
    return routes(full.pathname, method, init.body ?? null, full.search)
  }
  const h = React.createElement
  const hooks = { useState: React.useState, useEffect: React.useEffect, useCallback: React.useCallback, useRef: React.useRef }
  const Section = createSettingsSection({ h, hooks, request, toolIcon: () => null })
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  await React.act(async () => {
    root.render(h(Section))
    for (let index = 0; index < 10; index += 1) await new Promise(done => setTimeout(done, 0))
  })
  await settleOnce(React, 10)
  const view = {
    React,
    dom,
    host,
    calls,
    text: () => host.textContent ?? '',
    field: name => host.querySelector(`[data-settings="${name}"]`),
    button: label => [...host.querySelectorAll('button')].find(node => (node.textContent ?? '').trim() === label),
    async type(node, value) {
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await settleOnce(React, 6)
    },
    async select(node, value) {
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await settleOnce(React, 10)
    },
    async click(node) {
      assert.ok(node !== null && node !== undefined, '要点击的节点存在')
      await React.act(async () => {
        node.click()
        for (let index = 0; index < 10; index += 1) await new Promise(done => setTimeout(done, 0))
      })
      await settleOnce(React, 10)
    },
    async dispose() {
      await React.act(async () => root.unmount())
      host.remove()
      dom.restore()
      disableAct()
    },
  }
  return view
}

const baseState = () => ({
  targets: [],
  servers: [{ ...LOCAL_SERVER }, { ...SSH_SERVER }],
  serverReads: 0,
  serverDeletes: [],
  serverWrites: [],
  serverSeq: 0,
  serverEditSelector: null,
  lastServerId: null,
  serverReply: null,
  serverWriteReply: null,
  serverDeleteReply: null,
})

test('Windows 将 WSLC 并入运行容器，保留原执行协议和工作目录', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  const options = [...view.field('target-type').querySelectorAll('option')]
  assert.deepEqual(options.map(option => option.textContent), ['本机', 'WSL 直连', '运行容器'])
  await view.select(view.field('target-type'), 'docker')
  await view.select(view.field('target-serverId'), 'wslc')
  assert.equal(view.field('target-serverId').querySelectorAll('option[value="wslc"]').length, 1)
  await view.type(view.field('target-image'), 'example')
  await view.click(view.button('新建目标'))
  const saved = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.deepEqual(JSON.parse(saved.body).target, { type: 'wslc', image: 'example', cwd: '/work' })
})

for (const hostPlatform of ['linux', 'darwin']) test(`${hostPlatform} 宿主即便探测返回发行版也不显示 WSL`, async t => {
  const state = { ...baseState(), hostPlatform, targets: [{ type: 'wslc', name: '旧容器', targetId: 'old' }] }
  const view = await mount(state)
  t.after(() => view.dispose())
  assert.deepEqual([...view.field('target-type').options].map(item => item.textContent), ['本机', '运行容器'])
  await view.select(view.field('target-type'), 'docker')
  assert.deepEqual([...view.field('target-serverId').options].map(item => item.value), ['', 'local', 'ssh-dev'])
  assert.doesNotMatch(view.text(), /WSL|旧容器/i)
})

test('Docker 服务器按需 GET,下拉显示本机与 SSH 别名,目标提交 serverId 且不带 sshHost', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  assert.equal(state.serverReads, 0, '未选 Docker 不读取服务器')
  await view.select(view.field('target-type'), 'docker')
  assert.equal(state.serverReads, 1, '选 Docker 后读取一次服务器')
  const select = view.field('target-serverId')
  assert.equal(select.tagName, 'SELECT')
  assert.deepEqual([...select.querySelectorAll('option')].map(option => option.value), ['', 'wslc', 'local', 'ssh-dev'])
  assert.deepEqual([...select.querySelectorAll('option')].slice(1).map(option => option.textContent), ['WSLC', '本机 Docker', '研发引擎 · SSH dev-alias'])
  assert.equal(select.value, 'local')
  await view.select(select, 'ssh-dev')
  await view.type(view.field('target-name'), '构建容器')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.type(view.field('target-cwd'), '/app')
  await view.click(view.button('新建目标'))
  const write = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.ok(write !== undefined, '发出目标保存请求')
  assert.deepEqual(JSON.parse(String(write.body)).target, {
    type: 'docker',
    name: '构建容器',
    serverId: 'ssh-dev',
    image: 'node:22-alpine',
    cwd: '/app',
  })
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(String(write.body)).target, 'sshHost'), false)
})

test('服务器管理可新增、改名 SSH 别名与删除,且不新增顶层页签', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  const tabs = [...view.host.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)
  assert.deepEqual(tabs, ['执行目标', 'SDK', '日志内存上限', '环境探测'])
  await view.select(view.field('target-type'), 'docker')
  await view.click(view.field('docker-servers-manage'))
  assert.ok(view.field('docker-servers') !== null, '管理区在目标表单下展开')
  assert.equal(view.field('docker-server-remove').disabled, true, '本机内建服务器不可删除')
  assert.equal(view.field('docker-server-save').disabled, true)

  await view.click(view.field('docker-server-new'))
  state.serverEditSelector = () => null
  await view.type(view.field('docker-server-name'), '测试机')
  await view.type(view.field('docker-server-ssh-host'), 'qa-alias')
  await view.click(view.field('docker-server-save'))
  const first = state.serverWrites.at(-1)
  assert.deepEqual(first, { name: '测试机', transport: 'ssh', sshHost: 'qa-alias' })
  assert.equal(view.field('target-serverId').value, 'ssh-1', '新增后目标下拉选中新服务器')
  state.serverEditSelector = () => state.lastServerId

  await view.click([...view.host.querySelectorAll('[data-docker-server-id] button')].find(node => node.textContent.includes('测试机')))
  await view.type(view.field('docker-server-name'), '测试机改名')
  assert.equal(view.field('docker-server-ssh-host').disabled, true, '改名不得改变连接身份')
  await view.click(view.field('docker-server-save'))
  assert.equal(state.serverWrites.at(-1).name, '测试机改名', '改名走同一 POST 接口')
  assert.match(view.text(), /测试机改名 · SSH qa-alias/)

  await view.click(view.field('docker-server-remove'))
  assert.equal(state.serverDeletes.at(-1), 'ssh-1', '删除带 serverId 查询参数')
  const deleteCall = view.calls.filter(call => call.path === '/docker-servers' && call.method === 'DELETE').at(-1)
  assert.equal(deleteCall.search, '?serverId=ssh-1')
  assert.doesNotMatch(view.text(), /测试机改名/)
  assert.equal(view.field('target-serverId').value, '', '删除后不静默改为本机')
  await view.click(view.field('docker-server-ssh-dev'))
  state.serverDeleteReply = { ok: false, reason: 'server-in-use', field: 'serverId' }
  await view.click(view.field('docker-server-remove'))
  assert.match(view.field('docker-server-error').textContent, /server-in-use/)
  state.serverDeleteReply = null

  const firstOptions = [...view.field('target-serverId').querySelectorAll('option')].map(option => option.value)
  assert.deepEqual(firstOptions, ['', 'wslc', 'local', 'ssh-dev'])
})

test('服务器接口错误按字段与 reason 就地显示,不提交目标', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.select(view.field('target-type'), 'docker')
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null
  state.serverWriteReply = { ok: false, reason: 'invalid-ssh-host', field: 'sshHost' }
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '新服务器')
  await view.type(view.field('docker-server-ssh-host'), 'host')
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-error').textContent, 'SSH 连接别名不合法')
  assert.equal(state.serverWrites.length, 1)
  await view.type(view.field('docker-server-name'), '')
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-error').textContent, '请先填写服务器名称')
  assert.equal(state.serverWrites.length, 1, '缺名称就地拦截')
  state.serverWriteReply = null
  await view.type(view.field('docker-server-name'), '新服务器')
  await view.type(view.field('docker-server-ssh-host'), 'host')
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-error'), null)
  assert.equal(state.serverWrites.length, 2, '修复后重试成功')
  assert.equal(view.field('target-serverId').value, 'ssh-1')
  const beforeSave = view.calls.filter(call => call.path === '/targets' && call.method === 'POST').length
  assert.equal(beforeSave, 0, '服务器错误与修复过程不提交目标')
})

test('Docker 服务器与目标载荷纯函数', () => {
  assert.deepEqual(dockerServersOf({ ok: true, servers: [LOCAL_SERVER, SSH_SERVER] }), [LOCAL_SERVER, SSH_SERVER])
  assert.deepEqual(dockerServersOf({ ok: false, servers: [LOCAL_SERVER] }), [])
  assert.deepEqual(dockerServerOptions([LOCAL_SERVER, SSH_SERVER], 'kept'), ['local', 'ssh-dev', 'kept'])
  assert.equal(dockerServerLabelOf(LOCAL_SERVER), '本机 Docker')
  assert.equal(dockerServerLabelOf(SSH_SERVER), '研发引擎 · SSH dev-alias')
  assert.deepEqual(dockerServerPayloadOf({ name: ' 研发引擎 ', sshHost: ' dev-alias ' }), { name: '研发引擎', transport: 'ssh', sshHost: 'dev-alias' })
  assert.deepEqual(dockerServerValidationOf({ name: '', sshHost: 'x' }), { ok: false, field: 'name', text: '请先填写服务器名称' })
  assert.deepEqual(dockerServerValidationOf({ name: 'x', sshHost: '' }), { ok: false, field: 'sshHost', text: '请先填写 SSH 连接别名' })
  assert.equal(dockerServerFailureText({ ok: false, reason: 'dup', field: 'name' }), '服务器名称不合法')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'dup', field: 'sshHost' }), 'SSH 连接别名不合法')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'dup', field: 'serverId' }), 'dup')
  assert.deepEqual(dockerTargetPayloadOf({ name: ' 构建 ', serverId: 'ssh-dev', image: ' img ', cwd: '', sshHost: 'must-not-leak' }), {
    type: 'docker', name: '构建', serverId: 'ssh-dev', image: 'img', cwd: '/work',
  })
  assert.deepEqual(dockerTargetPayloadOf({ type: 'docker', serverId: 'local', image: 'img' }), {
    type: 'docker', serverId: 'local', image: 'img', cwd: '/work',
  })
})
