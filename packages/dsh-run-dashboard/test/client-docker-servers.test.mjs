// Docker 服务器与单一 Docker 目标(UI-05/06):选中 Docker 才按需读取服务器,
// 服务器连接的新增、改名、删除、认证模式与测试信任流都走约定的数据面。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { createSettingsSection } from '../src/client-settings-view.js'
import {
  SSH_AUTH_LABELS,
  SSH_AUTH_MODES,
  SSH_PORT_MAX,
  SSH_PORT_MIN,
  createDockerServers,
  dockerServerDraftOf,
  dockerServerFailureText,
  dockerServerLabelOf,
  dockerServerOptions,
  dockerServerPayloadOf,
  dockerServerValidationOf,
  dockerServersOf,
  dockerTargetPayloadOf,
  sshPortPayloadOf,
} from '../src/client-docker-servers.js'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce, tick } from './helpers/real-dom.mjs'

const LOCAL_SERVER = { serverId: 'local', name: '本机 Docker', transport: 'local' }
const SSH_SERVER = { serverId: 'ssh-dev', name: '研发引擎', transport: 'ssh', sshHost: 'dev-alias' }

function routesOf(state) {
  return (path, method, body, search) => {
    if (path === '/targets' && method === 'POST') {
      const { target, base } = JSON.parse(String(body))
      if (state.targetWriteReply) return state.targetWriteReply
      if (base) {
        if (state.editFailure) return { ok: false, code: 'settings/invalid', reason: state.editFailure }
        state.targets = state.targets.map(item => item.targetId === base.targetId ? { ...target, targetId: base.targetId } : item)
        return { ok: true, targetIds: [base.targetId], targets: state.targets }
      }
      state.targets = [...state.targets, { ...target, targetId: `t-${state.targets.length + 1}` }]
      return { ok: true, targetIds: [`t-${state.targets.length}`], targets: state.targets }
    }
    if (path === '/targets' && method === 'DELETE') {
      if (state.targetDeleteReply) return state.targetDeleteReply
      const id = new URLSearchParams(search).get('targetId')
      if (state.deletedBases) {
        state.deletedBases.push(JSON.parse(String(body)).base)
        return { ok: false, reason: 'target-conflict' }
      }
      state.targets = state.targets.filter(item => item.targetId !== id)
      return { ok: true }
    }
    if (path === '/targets') return state.targetReadReply ?? { ok: true, hostPlatform: state.hostPlatform ?? 'win32', targets: state.targets }
    if (path === '/sdks') return state.sdkRead?.() ?? { ok: true, items: [] }
    if (path === '/settings') return { ok: true, settings: { logMemoryLimitMiB: 16, min: 1, max: 256, default: 16 } }
    if (path === '/environments') {
      if (new URLSearchParams(search).has('engine')) return state.probe?.(search)
      return { ok: true, wsl: { available: true, distros: state.distros ?? ['Ubuntu'] } }
    }
    if (path === '/docker-servers/test' && method === 'POST') {
      const server = JSON.parse(String(body)).server
      state.testWrites.push(server)
      if (state.testReply !== null) return state.testReply
      return state.testBehavior(server)
    }
    if (path === '/docker-servers' && method === 'GET') {
      state.serverReads += 1
      if (state.serverReply !== null) return state.serverReply
      return { ok: true, servers: state.servers.map(item => ({ ...item })) }
    }
    if (path === '/docker-servers' && method === 'POST') {
      const payload = JSON.parse(String(body))
      const server = payload.server
      state.serverWrites.push(server)
      if (state.serverWriteReply !== null) return state.serverWriteReply
      const currentId = state.serverEditSelector?.()
      const existing = state.servers.find(item => item.serverId === currentId)
      const row = existing === undefined
        ? { serverId: `ssh-${++state.serverSeq}`, ...server }
        : { ...existing, ...server, password: undefined, passwordConfigured: server.password !== undefined || existing.passwordConfigured === true }
      if (existing === undefined) state.servers.push(row)
      else state.servers = state.servers.map(item => (item.serverId === row.serverId ? row : item))
      state.lastServerId = row.serverId
      // asEnvironment 落在连接行上;运行环境由连接派生,不再产生 ssh 目标
      if (payload.asEnvironment === true) row.asEnvironment = true
      else if (payload.asEnvironment === false) delete row.asEnvironment
      return { ok: true, serverId: row.serverId, servers: state.servers.map(({ password, ...rest }) => ({ passwordConfigured: password !== undefined, ...rest })) }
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
    await settleOnce(React, 10)
  })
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
        for (let index = 0; index < 10; index += 1) await tick()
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
  testWrites: [],
  testReply: null,
  testBehavior: () => ({ ok: true, version: '27.0.3' }),
})

const PASSWORD_OK = { name: 'p', sshHost: '10.0.0.2', auth: 'password', username: 'ops', port: 22 }
const KEY_OK = { name: 'k', sshHost: '10.0.0.2', auth: 'key', username: 'ops', port: 22, identityFile: '/home/ops/.ssh/id_ed25519' }

async function openGroup(t, state, group) {
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  await view.click(view.field(`target-tab-${group}`))
  return view
}

async function openContainer(t, state) {
  const view = await openGroup(t, state, 'container')
  await view.click(view.field('target-new'))
  return view
}

const targetWrites = view => view.calls.filter(call => call.path === '/targets' && call.method === 'POST').map(call => JSON.parse(call.body))
const editTarget = (view, name) => view.click([...view.field('target-list').querySelectorAll('.rd-server-name')].find(node => node.textContent === name))

test('执行目标三个页签都只有整行入口，点行聚焦名称，取消返回原行，不写入', async t => {
  const view = await openGroup(t, { ...baseState(), targets: [
    { targetId: 'c', type: 'wslc', name: '构建', image: 'node' },
    { targetId: 'w', type: 'wsl-bare', name: '开发', distro: 'Ubuntu' },
  ] }, 'remote')
  for (const [group, prefix, name] of [['remote', 'docker-server', '研发引擎'], ['container', 'target', '构建'], ['wsl', 'target', '开发']]) {
    await view.click(view.field(`target-tab-${group}`))
    const list = view.field(`target-group-${group}`).querySelector('ul')
    assert.equal(list.querySelectorAll('button').length, 1, '每行仅一个可点击区域')
    const row = list.querySelector('li > button.rd-server-row')
    assert.equal(row.querySelector('.rd-server-name').textContent, name)
    assert.equal(row.getAttribute('aria-expanded'), 'false')
    const editor = view.field(`${prefix}-editor`)
    assert.equal(row.getAttribute('aria-controls'), editor.id)
    await view.click(row.querySelector('.rd-settings-tag'))
    assert.equal(editor.hidden, false)
    assert.equal(row.getAttribute('aria-current'), 'true')
    assert.equal(row.getAttribute('aria-expanded'), 'true')
    assert.equal(view.field(`${prefix}-new`).getAttribute('aria-expanded'), 'false')
    assert.equal(view.dom.document.activeElement, view.field(`${prefix}-name`))
    assert.equal(editor.contains(view.field(`${prefix}-remove`)), true)
    await view.click(view.field(`target-tab-${group}`))
    assert.equal(editor.hidden, false, '重复点击当前页签不丢失编辑状态')
    await view.click(view.field(group === 'remote' ? 'docker-server-close' : 'target-cancel'))
    assert.equal(editor.hidden, true)
    assert.equal(view.dom.document.activeElement, row)
    assert.equal(row.getAttribute('aria-current'), null)
    await view.click(view.field(`${prefix}-new`))
    assert.equal(view.field(`${prefix}-new`).getAttribute('aria-expanded'), 'true')
    assert.ok(!view.field(`${prefix}-remove`) || view.field(`${prefix}-remove`).hidden, '新增时不显示删除')
    await view.click(view.field(`${prefix}-editor-close`))
  }
  assert.ok(view.calls.every(call => call.method === 'GET'))
})

test('目标删除只在编辑区确认，Esc、换行和切页签均撤销确认，不能跨目标删除', async t => {
  const first = { targetId: 'a', type: 'wslc', name: '构建', image: 'node' }
  const second = { targetId: 'b', type: 'wslc', name: '调试', image: 'alpine' }
  const view = await openGroup(t, { ...baseState(), targets: [first, second] }, 'container')
  await editTarget(view, first.name)
  await view.type(view.field('target-name'), '尚未保存')
  await view.click(view.field('target-remove'))
  assert.match(view.field('target-editor').querySelector('[role="alertdialog"]').textContent, /构建/)
  await view.React.act(async () => view.field('target-cancel-remove').dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })))
  assert.equal(view.field('target-confirm-remove'), null)
  assert.equal(view.dom.document.activeElement, view.field('target-remove'))
  assert.equal(view.field('target-name').value, '尚未保存')
  await view.click(view.field('target-remove'))
  await editTarget(view, second.name)
  assert.equal(view.field('target-confirm-remove'), null)
  await view.click(view.field('target-remove'))
  await view.click(view.field('target-tab-wsl'))
  await view.click(view.field('target-tab-container'))
  await editTarget(view, first.name)
  assert.equal(view.field('target-confirm-remove'), null)
  assert.ok(view.calls.every(call => call.method === 'GET'))
  await view.click(view.field('target-remove'))
  await view.click(view.field('target-confirm-remove'))
  const deletes = view.calls.filter(call => call.method === 'DELETE')
  assert.deepEqual(deletes.map(call => JSON.parse(call.body).base), [first])
  assert.equal(view.field('target-editor').hidden, true)
  assert.deepEqual([...view.host.querySelectorAll('[data-target-id]')].map(row => row.dataset.targetId), ['b'])
})

test('旧页面删除带原快照，冲突时重读而不是删除刚编辑的目标', async t => {
  const base = { type: 'wslc', image: 'node', targetId: 't', name: '旧环境' }
  const state = { ...baseState(), targets: [base], deletedBases: [] }
  const view = await openGroup(t, state, 'container')
  await editTarget(view, '旧环境')
  state.targets = [{ ...base, name: '新环境' }]
  await view.click(view.field('target-remove'))
  await view.click(view.field('target-confirm-remove'))
  assert.deepEqual(state.deletedBases, [base])
  assert.match(view.host.textContent, /目标已变更，未删除/)
  assert.match(view.field('target-list').textContent, /新环境/)
})

test('编辑容器可切换引擎，保存后保留选中行，连续编辑使用最新快照', async t => {
  const base = { type: 'docker-local', targetId: 'd', name: '构建', image: 'node' }
  const view = await openGroup(t, { ...baseState(), targets: [base] }, 'container')
  await editTarget(view, '构建')
  assert.equal(view.field('target-editor').getAttribute('aria-label'), '编辑容器')
  assert.equal(view.field('target-name').value, '构建')
  assert.equal(view.field('target-image').value, 'node')
  assert.equal(view.field('target-serverId').value, 'local')
  await view.select(view.field('target-serverId'), 'docker-wsl')
  await view.select(view.field('target-distro'), 'Ubuntu')
  await view.type(view.field('target-image'), 'node:22')
  await view.type(view.field('target-name'), '新构建')
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view), [{ base, target: { type: 'docker-wsl', name: '新构建', distro: 'Ubuntu', image: 'node:22' } }])
  assert.equal(view.field('target-editor').hidden, false)
  assert.equal(view.calls.filter(call => call.path === '/targets' && call.method === 'GET').length, 2)
  assert.match(view.host.querySelector('[data-target-id="d"]').textContent, /新构建.*WSL Docker.*Ubuntu.*node:22/)
  assert.equal(view.field('target-form-error'), null)
  assert.equal(view.host.querySelector('[data-target-id="d"]').getAttribute('aria-current'), 'true')
  await view.type(view.field('target-image'), 'node:24')
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view)[1].base, { ...targetWrites(view)[0].target, targetId: 'd' })
})

test('容器保存期间从管理器选择连接，保留新选择，下一次编辑用已保存快照', async t => {
  const base = { type: 'docker-local', targetId: 'd', name: '构建', image: 'node' }
  const state = { ...baseState(), targets: [base] }
  const view = await openGroup(t, state, 'container')
  await editTarget(view, base.name)
  await view.click(view.field('docker-servers-manage'))
  await view.type(view.field('target-image'), 'node:22')
  const pending = Promise.withResolvers()
  state.targetWriteReply = pending.promise
  await view.click(view.button('保存目标'))
  await view.click(view.field('docker-server-ssh-dev'))
  const saved = { ...base, image: 'node:22' }
  state.targets = [saved]
  await view.React.act(async () => pending.resolve({ ok: true, targetIds: ['d'], targets: state.targets }))
  assert.equal(view.field('target-serverId').value, 'ssh-dev')
  state.targetWriteReply = null
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view)[1].base, saved)
})

test('创建回执立即更新列表和选中行，SDK 重读失败或上一次目录刷新迟到都不回退', async t => {
  const ssh = { type: 'ssh', targetId: 'ssh-dev', name: '开发机', sshHost: 'dev-alias' }
  const state = { ...baseState(), targets: [ssh] }
  const view = await openContainer(t, state)
  const pending = Promise.withResolvers()
  state.targetReadReply = pending.promise
  await view.click(view.field('docker-servers-manage'))
  await view.click(view.field('docker-server-local'))
  state.targetReadReply = { ok: false }
  const created = { type: 'docker-local', targetId: 'd', name: '构建', image: 'node:22' }
  state.targetWriteReply = { ok: true, targetIds: ['d'], targets: [created] }
  state.sdkRead = () => { throw new Error('暂时无法重读 SDK') }
  await view.type(view.field('target-name'), created.name)
  await view.type(view.field('target-image'), created.image)
  await view.click(view.button('新建目标'))
  const selected = () => view.host.querySelector('[data-target-id="d"][aria-current="true"]')
  assert.ok(selected(), '不等无关请求成功即可选中已写入的条目')
  assert.match(view.text(), /暂时无法重读 SDK/)
  await view.React.act(async () => pending.resolve({ ok: true, hostPlatform: 'win32', targets: [ssh] }))
  assert.ok(selected(), '旧请求不能撤销刚保存的行')
  assert.deepEqual([...view.field('sdk-targetId').options].slice(1).map(item => item.value).sort(), ['d', 'ssh-dev'])
})

test('首载 SDK 未返回时保存 SSH 连接，最新目标列表仍按 Windows 宿主展示 WSL', async t => {
  const pending = Promise.withResolvers()
  const state = { ...baseState(), sdkRead: () => pending.promise, targets: [
    { targetId: 'c', type: 'wslc', name: '构建', image: 'node' },
    { targetId: 'w', type: 'wsl-bare', name: '开发', distro: 'Ubuntu' },
  ] }
  const view = await openGroup(t, state, 'remote')
  state.serverEditSelector = () => SSH_SERVER.serverId
  await view.click(view.field('docker-server-ssh-dev'))
  await view.type(view.field('docker-server-name'), '改名')
  await view.click(view.field('docker-server-save'))
  assert.equal(state.serverWrites.length, 1)
  await view.React.act(async () => pending.resolve({ ok: true, items: [] }))
  await view.click(view.field('target-tab-wsl'))
  assert.match(view.field('target-list').textContent, /开发.*Ubuntu/)
  await view.click(view.field('target-tab-container'))
  assert.match(view.field('target-list').textContent, /构建.*WSLC/)
})

test('切组后迟到的删除结果不会把 WSL 组切回容器表单', async t => {
  const state = { ...baseState(), targets: [{ type: 'docker-local', targetId: 'd', name: '构建', image: 'node' }] }
  const view = await openGroup(t, state, 'container')
  await editTarget(view, '构建')
  await view.click(view.field('target-remove'))
  const pending = Promise.withResolvers()
  state.targetDeleteReply = pending.promise
  await view.click(view.field('target-confirm-remove'))
  await view.click(view.field('target-tab-wsl'))
  state.targets = []
  await view.React.act(async () => pending.resolve({ ok: true }))
  assert.equal(view.field('target-editor').hidden, true)
  assert.ok(view.field('target-distro'))
  assert.equal(view.field('target-serverId'), null)
})

test('编辑 WSL 直连保留不在列表中的发行版，取消还原，重选后提交原始用户信息作为基准', async t => {
  const base = { type: 'wsl-bare', targetId: 'w', name: '开发', distro: 'Debian', user: 'dev' }
  const view = await openGroup(t, { ...baseState(), targets: [base] }, 'wsl')
  await editTarget(view, '开发')
  assert.equal(view.field('target-editor').getAttribute('aria-label'), '编辑WSL 发行版')
  assert.equal(view.field('target-distro').value, 'Debian')
  assert.equal(view.field('target-serverId'), null)
  await view.type(view.field('target-name'), '不保存')
  await view.select(view.field('target-distro'), 'Ubuntu')
  await view.click(view.field('target-cancel'))
  assert.deepEqual(targetWrites(view), [])
  assert.equal(view.dom.document.activeElement, view.host.querySelector('[data-target-id="w"]'))
  await editTarget(view, '开发')
  assert.equal(view.field('target-name').value, '开发')
  assert.equal(view.field('target-distro').value, 'Debian')
  await view.select(view.field('target-distro'), 'Ubuntu')
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view), [{ base, target: { type: 'wsl-bare', name: '开发', distro: 'Ubuntu' } }])
  assert.equal(view.field('target-editor').hidden, false)
  assert.equal(view.field('target-distro').value, 'Ubuntu')
})

test('编辑 WSL Docker 显示已移除的发行版，编辑 WSL 直连空值时不跳到首项', async t => {
  const view = await openGroup(t, { ...baseState(), targets: [
    { type: 'docker-wsl', targetId: 'd', name: '开发容器', image: 'node', distro: '已移除' },
    { type: 'wsl-bare', targetId: 'w', name: '待补齐' },
  ] }, 'container')
  await editTarget(view, '开发容器')
  assert.equal(view.field('target-serverId').value, 'docker-wsl')
  assert.equal(view.field('target-distro').selectedOptions[0].label, '已移除')
  await view.click(view.field('target-tab-wsl'))
  await editTarget(view, '待补齐')
  assert.equal(view.field('target-distro').value, '')
  await view.click(view.button('保存目标'))
  assert.match(view.field('target-form-error').textContent, /发行版/)
  assert.deepEqual(targetWrites(view), [])
})

test('编辑远程容器按连接 ID 回填，旧目标只匹配无认证参数的同主机连接', async t => {
  const server = { ...SSH_SERVER, serverId: 'ssh-key', auth: 'key', username: 'dev', port: 22 }
  const legacy = { type: 'docker-remote', targetId: 'a', sshHost: 'dev-alias', name: '旧容器', image: 'alpine' }
  const current = { ...legacy, targetId: 'b', name: '新容器', serverId: 'ssh-key' }
  const view = await openGroup(t, { ...baseState(), servers: [LOCAL_SERVER, server, SSH_SERVER], targets: [legacy, current] }, 'container')
  await editTarget(view, '新容器')
  assert.equal(view.field('target-serverId').value, 'ssh-key')
  await editTarget(view, '旧容器')
  assert.equal(view.field('target-serverId').value, 'ssh-dev')
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view), [{ base: legacy, target: { type: 'docker', serverId: 'ssh-dev', image: 'alpine', name: '旧容器' } }])
})

test('编辑丢失连接的远程容器不改用本机、同主机认证连接或其他连接，必须重选', async t => {
  const legacy = { type: 'docker-remote', targetId: 'a', sshHost: 'other', image: 'node', name: '旧连接已删' }
  const current = { ...legacy, targetId: 'b', sshHost: 'dev-alias', serverId: 'gone', name: '新连接已删' }
  const state = { ...baseState(), targets: [legacy, current] }
  state.servers.push({ ...SSH_SERVER, serverId: 'ssh-key', auth: 'key', sshHost: 'other' })
  const view = await openGroup(t, state, 'container')
  for (const name of ['旧连接已删', '新连接已删']) {
    await editTarget(view, name)
    assert.equal(view.field('target-serverId').value, '')
    assert.match(view.field('target-serverId').selectedOptions[0].label, /连接.*不可用/)
    await view.click(view.button('保存目标'))
    assert.match(view.field('target-form-error').textContent, /容器引擎/)
    assert.deepEqual(targetWrites(view), [])
  }
  await view.select(view.field('target-serverId'), 'wslc')
  await view.click(view.button('保存目标'))
  assert.deepEqual(targetWrites(view), [{ base: current, target: { type: 'wslc', image: 'node', name: '新连接已删' } }])
})

test('编辑远程容器等待目录时不误报连接丢失，目录迟到不得覆盖手选引擎', async t => {
  const pending = Promise.withResolvers()
  const base = { type: 'docker-remote', targetId: 'd', name: '构建', image: 'node', sshHost: SSH_SERVER.sshHost }
  const view = await openGroup(t, { ...baseState(), targets: [base], serverReply: pending.promise }, 'container')
  await editTarget(view, '构建')
  const select = view.field('target-serverId')
  assert.equal(select.value, '')
  assert.doesNotMatch(select.selectedOptions[0].label, /不可用/)
  await view.select(select, 'wslc')
  await view.React.act(async () => pending.resolve({ ok: true, servers: [LOCAL_SERVER, SSH_SERVER] }))
  assert.equal(select.value, 'wslc')
  await editTarget(view, '构建')
  assert.equal(select.value, 'ssh-dev')
})

test('编辑目标与新建有独立的展开状态及连接反馈，切换主标签清空编辑基准', async t => {
  const base = { type: 'docker-local', targetId: 'd', name: '构建', image: 'node' }
  const state = { ...baseState(), targets: [base], probe: () => ({ ok: true, engine: { available: true, version: '28.0', reason: null } }) }
  const view = await openGroup(t, state, 'container')
  await editTarget(view, '构建')
  assert.equal(view.field('target-new').getAttribute('aria-expanded'), 'false')
  await view.click(view.button('测试连接'))
  assert.match(view.field('target-editor').textContent, /连接成功/)
  await view.click(view.field('target-new'))
  assert.doesNotMatch(view.field('target-editor').textContent, /连接成功/)
  await editTarget(view, '构建')
  await view.click(view.button('SDK'))
  await view.click(view.button('执行目标'))
  assert.equal(view.field('target-editor').hidden, true)
  assert.equal(view.button('保存目标'), undefined)
})

test('编辑被拒绝显示原因并保留输入与原基准，切组或新建后不再提交旧基准', async t => {
  const base = { type: 'wslc', targetId: 'c', name: '构建', image: 'node' }
  const state = { ...baseState(), targets: [base] }
  const view = await openGroup(t, state, 'container')
  await editTarget(view, '构建')
  assert.equal(view.field('target-serverId').value, 'wslc')
  await view.type(view.field('target-image'), 'node:22')
  for (const [reason, message] of [
    ['target-conflict', /已变更|已删除/], ['target-duplicate', /已存在|重复/],
    ['target-options-incompatible', /高级|挂载|端口/], ['invalid', /参数/],
  ]) {
    state.editFailure = reason
    await view.click(view.button('保存目标'))
    assert.match(view.field('target-form-error').textContent, message)
    assert.equal(view.field('target-image').value, 'node:22')
    assert.deepEqual(targetWrites(view).at(-1).base, base)
    assert.equal(view.field('target-editor').hidden, false)
  }
  await view.click(view.field('target-tab-wsl'))
  assert.equal(view.field('target-editor').hidden, true)
  assert.equal(view.field('target-form-error'), null)
  assert.equal(view.button('保存目标'), undefined)
  await view.click(view.field('target-new'))
  await view.click(view.button('新建目标'))
  assert.deepEqual(targetWrites(view).at(-1), { target: { type: 'wsl-bare', distro: 'Ubuntu' } })
  await view.click(view.field('target-tab-container'))
  await editTarget(view, '构建')
  await view.click(view.field('target-new'))
  assert.equal(view.field('target-image').value, '')
  await view.type(view.field('target-image'), 'alpine')
  await view.click(view.button('新建目标'))
  assert.deepEqual(targetWrites(view).at(-1), { target: { type: 'docker', serverId: 'local', image: 'alpine' } })
})

test('Windows 本机引擎不依赖 SSH 目录，Docker Desktop 仍用 local 提交', async t => {
  const view = await openContainer(t, { ...baseState(), serverReply: { ok: false, reason: 'server-not-found' } })
  const select = view.field('target-serverId')
  assert.deepEqual([...select.options].slice(1).map(option => [option.value, option.label]), [
    ['wslc', 'WSLC'], ['local', 'Docker Desktop'], ['docker-wsl', 'WSL Docker'],
  ])
  await view.select(select, 'local')
  await view.type(view.field('target-image'), 'alpine')
  await view.click(view.button('新建目标'))
  const saved = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.deepEqual(JSON.parse(saved.body).target, { type: 'docker', serverId: 'local', image: 'alpine' })
  assert.equal(view.calls.some(call => call.path === '/environments'), false)
})

test('Windows 容器列表与 SDK 环境按引擎和发行版区分同名镜像', async t => {
  const state = { ...baseState(), targets: [
    { type: 'wslc', targetId: 'c', image: 'node' },
    { type: 'docker-local', targetId: 'd', image: 'node' },
    { type: 'docker-wsl', targetId: 'u', distro: 'Ubuntu', image: 'node' },
    { type: 'docker-wsl', targetId: 'b', distro: 'Debian', image: 'node' },
  ] }
  const view = await openContainer(t, state)
  const labels = ['运行容器 · WSLC · node', '运行容器 · Docker Desktop · node',
    '运行容器 · WSL Docker · Ubuntu · node', '运行容器 · WSL Docker · Debian · node']
  assert.deepEqual([...view.field('target-list').querySelectorAll('[data-target-id]')].map(node => node.textContent), labels)
  await view.click(view.button('SDK'))
  const options = [...view.field('sdk-targetId').options].slice(1)
  assert.deepEqual(options.map(item => item.label), labels)
  assert.deepEqual(options.map(item => item.value), ['c', 'd', 'u', 'b'])
})

test('WSL Docker 单独枚举发行版，必须明确选择，保存不带服务器或其他引擎的字段', async t => {
  const view = await openContainer(t, { ...baseState(), distros: ['Ubuntu', 'Debian'] })
  const queries = () => view.calls.filter(call => call.path === '/environments').map(call => call.search)
  assert.deepEqual(queries(), [])
  await view.select(view.field('target-serverId'), 'docker-wsl')
  assert.deepEqual(queries(), ['?localOnly=true&section=wsl'])
  assert.equal(view.field('docker-servers-manage').hidden, true)
  const distro = view.field('target-distro')
  assert.equal(distro.tagName, 'SELECT')
  assert.equal(distro.required, true)
  assert.equal(distro.value, '')
  assert.deepEqual([...distro.options].map(item => item.value), ['', 'Ubuntu', 'Debian'])
  await view.type(view.field('target-name'), ' 构建 ')
  await view.type(view.field('target-image'), ' alpine ')
  await view.click(view.button('新建目标'))
  assert.match(view.field('target-form-error').textContent, /发行版/)
  assert.equal(view.calls.some(call => call.path === '/targets' && call.method === 'POST'), false)
  await view.select(distro, 'Debian')
  await view.click(view.button('新建目标'))
  const saved = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.deepEqual(JSON.parse(saved.body).target, { type: 'docker-wsl', distro: 'Debian', image: 'alpine', name: '构建' })
  assert.equal(view.field('target-serverId').value, 'docker-wsl')
  assert.deepEqual(queries(), ['?localOnly=true&section=wsl'])
})

test('WSL Docker 没有发行版时不可手填或保存，可重读发行版列表', async t => {
  const state = { ...baseState(), distros: [] }
  const view = await openContainer(t, state)
  await view.select(view.field('target-serverId'), 'docker-wsl')
  assert.equal(view.field('target-distro')?.tagName, 'SELECT')
  assert.match(view.field('target-distro').textContent, /没有可用发行版/)
  await view.type(view.field('target-image'), 'alpine')
  await view.click(view.button('新建目标'))
  assert.equal(view.calls.some(call => call.path === '/targets' && call.method === 'POST'), false)
  state.distros = ['Ubuntu']
  await view.click(view.button('重新读取发行版'))
  assert.equal(view.field('target-distro').options[1].value, 'Ubuntu')
  assert.equal(view.field('target-distro').value, '')
})

test('仅点击才测试当前本机引擎，失败不切换，SSH 不显示本机测试按钮', async t => {
  const state = { ...baseState(), probe: () => ({ ok: true, engine: { available: false, reason: '服务未启动', version: null } }) }
  const view = await openContainer(t, state)
  const select = view.field('target-serverId')
  const probes = () => view.calls.filter(call => call.path === '/environments' && call.method === 'GET').map(call => call.search)
  assert.deepEqual(probes(), [])
  await view.click(view.button('测试连接'))
  assert.deepEqual(probes(), ['?localOnly=true&engine=docker-local'])
  assert.match(view.field('target-editor').textContent, /服务未启动/)
  assert.equal(select.value, 'local')
  await view.select(select, 'wslc')
  assert.doesNotMatch(view.field('target-editor').textContent, /服务未启动/)
  state.probe = () => ({ ok: true, engine: { available: true, reason: null, version: '3.2.1' } })
  await view.click(view.button('测试连接'))
  assert.match(view.field('target-editor').textContent, /连接成功.*3\.2\.1/)
  await view.select(select, 'ssh-dev')
  assert.equal(view.button('测试连接'), undefined)
  assert.doesNotMatch(view.field('target-editor').textContent, /连接成功/)
  assert.deepEqual(probes(), ['?localOnly=true&engine=docker-local', '?localOnly=true&engine=wslc'])
  assert.deepEqual(state.testWrites, [], '本机引擎不走 SSH 测试')
})

test('WSL Docker 测试绑定所选发行版，重复点击不重发，旧结果不覆盖新选择', async t => {
  const old = Promise.withResolvers()
  const state = { ...baseState(), distros: ['Dev & QA', 'Debian'], probe: () => old.promise }
  const view = await openContainer(t, state)
  await view.select(view.field('target-serverId'), 'docker-wsl')
  const distro = view.field('target-distro')
  assert.equal(view.button('测试连接')?.disabled, true)
  await view.select(distro, 'Dev & QA')
  const first = view.button('测试连接')
  await view.click(first)
  assert.equal(first.disabled, true)
  await view.click(first)
  await view.select(distro, 'Debian')
  state.probe = () => ({ ok: true, engine: { available: true, version: '28.0', reason: null } })
  await view.click(view.button('测试连接'))
  await view.React.act(async () => old.resolve({ ok: true, engine: { available: false, version: null, reason: '旧版不可达' } }))
  const queries = view.calls.filter(call => call.path === '/environments').map(call => Object.fromEntries(new URLSearchParams(call.search)))
  assert.deepEqual(queries, [
    { localOnly: 'true', section: 'wsl' },
    { localOnly: 'true', engine: 'docker-wsl', distro: 'Dev & QA' },
    { localOnly: 'true', engine: 'docker-wsl', distro: 'Debian' },
  ])
  assert.match(view.field('target-editor').textContent, /连接成功.*28\.0/)
  assert.doesNotMatch(view.field('target-editor').textContent, /旧版不可达/)
  assert.equal(distro.value, 'Debian')
})

test('连接请求异常时可原地重试，切换引擎后迟到的结果不显示', async t => {
  const state = { ...baseState(), probe: () => { throw new Error('HTTP 500') } }
  const view = await openContainer(t, state)
  await view.click(view.button('测试连接'))
  assert.match(view.field('target-editor').textContent, /失败.*重试/)
  const old = Promise.withResolvers()
  state.probe = () => old.promise
  await view.click(view.button('测试连接'))
  await view.select(view.field('target-serverId'), 'wslc')
  await view.React.act(async () => old.resolve({ ok: true, engine: { available: true, version: '28.0', reason: null } }))
  assert.doesNotMatch(view.field('target-editor').textContent, /连接成功|失败|测试中/)
  assert.equal(view.button('测试连接').disabled, false)
  assert.equal(view.calls.filter(call => call.path === '/environments').length, 2)
})

test('Windows 将 WSLC 并入运行容器，保留原执行协议', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  assert.equal(view.field('target-type'), null, '类型由分组 tab 决定,表单不再有类型下拉')
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'wslc')
  assert.equal(view.field('target-serverId').querySelectorAll('option[value="wslc"]').length, 1)
  await view.type(view.field('target-image'), 'example')
  await view.click(view.button('新建目标'))
  const saved = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.deepEqual(JSON.parse(saved.body).target, { type: 'wslc', image: 'example' })
  await view.click(view.field('target-tab-wsl'))
  await view.select(view.field('target-distro'), 'Ubuntu')
  await view.click(view.button('新建目标'))
  assert.equal(JSON.parse(view.calls.filter(call => call.path === '/targets' && call.method === 'POST').at(-1).body).target.type, 'wsl-bare', 'WSL 组建 WSL 直连')
})

for (const hostPlatform of ['linux', 'darwin']) test(`${hostPlatform} 宿主即便探测返回发行版也不显示 WSL`, async t => {
  const state = { ...baseState(), hostPlatform, targets: [
    { type: 'wslc', name: '旧容器', targetId: 'old' },
    { type: 'docker-wsl', name: '旧目标', targetId: 'old-wsl', distro: 'Ubuntu', image: 'node' },
  ] }
  const view = await mount(state)
  t.after(() => view.dispose())
  assert.equal(view.field('target-tab-wsl'), null, '非 Windows 不显示 WSL 分组页签')
  await view.click(view.field('target-tab-container'))
  assert.deepEqual([...view.field('target-serverId').options].map(item => item.value), ['', 'local', 'ssh-dev'])
  assert.equal(view.field('target-serverId').selectedOptions[0].label, '本机 Docker')
  assert.doesNotMatch(view.text(), /WSL|旧容器|旧目标|Docker Desktop/i)
})

test('容器组复用 SSH 连接，目标不含运行路径', async t => {
  const view = await mount(baseState())
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  assert.equal(view.field('target-cwd'), null, '运行路径由运行命令指定，目标表单没有工作目录')
  assert.deepEqual([...view.field('target-serverId').options].map(item => item.value), ['', 'wslc', 'local', 'docker-wsl', 'ssh-dev'])
  await view.select(view.field('target-serverId'), 'ssh-dev')
  await view.click(view.field('target-tab-container'))
  assert.equal(view.field('target-serverId').value, 'ssh-dev')
  await view.type(view.field('target-image'), 'node:22')
  await view.click(view.button('新建目标'))
  const write = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.deepEqual(JSON.parse(write.body).target, { type: 'docker', serverId: 'ssh-dev', image: 'node:22' })
})

test('Docker 服务器按需 GET,下拉显示本机与 SSH 主机,目标提交 serverId 且不带 sshHost', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  assert.equal(state.serverReads, 1, '新建表单默认停在需要 SSH 连接的类型，进入即按需读取一次服务器列表')
  await view.click(view.field('target-tab-container'))
  const select = view.field('target-serverId')
  assert.equal(select.tagName, 'SELECT')
  assert.deepEqual([...select.querySelectorAll('option')].map(option => option.value), ['', 'wslc', 'local', 'docker-wsl', 'ssh-dev'])
  assert.deepEqual([...select.querySelectorAll('option')].slice(1).map(option => option.textContent), ['WSLC', 'Docker Desktop', 'WSL Docker', '研发引擎 · SSH dev-alias'])
  assert.equal(select.value, 'local')
  await view.select(select, 'ssh-dev')
  await view.type(view.field('target-name'), '构建容器')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.click(view.button('新建目标'))
  const write = view.calls.find(call => call.path === '/targets' && call.method === 'POST')
  assert.ok(write !== undefined, '发出目标保存请求')
  assert.deepEqual(JSON.parse(String(write.body)).target, {
    type: 'docker',
    name: '构建容器',
    serverId: 'ssh-dev',
    image: 'node:22-alpine',
  })
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(String(write.body)).target, 'sshHost'), false)
})

test('远程服务器组就是 SSH 连接管理,不另设入口；只列 SSH 连接', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  const subtabs = [...view.host.querySelectorAll('[aria-label="运行环境分组"] [role="tab"]')].map(tab => tab.textContent)
  assert.deepEqual(subtabs, ['远程服务器', '容器', 'WSL 发行版'], '连接管理不是与分组平级的 tab')
  assert.equal(view.field('ssh-connections-open'), null, '不再有单独的「管理 SSH 连接」入口')
  assert.ok(view.field('ssh-connections-page') !== null, '连接管理就在远程服务器组内')
  assert.equal(view.field('target-type'), null, '远程组不显示新建运行环境表单')
  const ids = [...view.host.querySelectorAll('[data-docker-server-id]')].map(node => node.getAttribute('data-docker-server-id'))
  assert.deepEqual(ids, ['ssh-dev'], '连接页不列本机 Docker')
  await view.click(view.field('target-tab-container'))
  assert.ok(view.field('docker-servers-manage') !== null, '容器组仍就地管理服务器')
  await view.click(view.field('target-tab-remote'))
  assert.ok(view.field('ssh-connections-page') !== null, '切回远程组仍是连接管理')
})

test('服务器加载失败不是空列表，重试后可恢复连接和键盘切换', async t => {
  const state = { ...baseState(), serverReply: { ok: false, reason: 'server-not-found' } }
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  assert.ok(view.field('docker-servers-error'))
  assert.equal(view.field('docker-servers-empty'), null)
  await view.click(view.field('target-tab-container'))
  assert.equal(view.field('docker-servers-manage').disabled, true, '连接列表未知时不打开空管理器')
  await view.select(view.field('target-serverId'), 'wslc')
  await view.click(view.field('target-tab-remote'))
  assert.ok(view.field('docker-servers-error'), '切换到本地引擎不代表 SSH 列表已恢复')
  state.serverReply = null
  await view.click(view.field('docker-servers-error').querySelector('button'))
  assert.equal(view.field('docker-server-name').value, '研发引擎')
  await view.React.act(async () => {
    view.field('target-tab-remote').dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }))
  })
  assert.equal(view.field('target-tab-container').getAttribute('aria-selected'), 'true')
  assert.equal(view.dom.document.activeElement === view.field('target-tab-container'), true)
  const tab = view.field('target-tab-container')
  const panel = view.dom.document.getElementById(tab.getAttribute('aria-controls'))
  assert.equal(panel.getAttribute('role'), 'tabpanel')
  assert.equal(panel.getAttribute('aria-labelledby'), tab.id)
})

test('密钥认证不另选来源：空路径用默认密钥，原有主机直接回显，取消还原当前连接', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  assert.equal(view.field('settings-reload'), null)
  const row = view.field('docker-server-ssh-dev')
  await view.click(row)
  assert.equal(row.getAttribute('aria-current'), 'true')
  assert.equal(row.querySelector('.rd-settings-tag').textContent, 'SSH dev-alias')
  assert.equal(view.field('docker-server-name').value, '研发引擎')
  assert.equal(view.field('docker-server-auth').value, 'key')
  assert.ok(view.field('docker-server-as-environment').closest('.rd-switch'))
  await view.type(view.field('docker-server-name'), '未保存')
  await view.click(view.field('docker-server-close'))
  assert.equal(view.field('docker-server-name').value, '研发引擎')
  await view.click(view.field('docker-server-remove'))
  await view.click(view.field('docker-server-cancel-remove'))
  assert.equal(state.serverDeletes.length, 0)
  await view.click(view.field('docker-server-new'))
  assert.deepEqual([...view.field('docker-server-auth').options].map(opt => opt.textContent), ['密钥', '密码', 'ssh-agent'])
  assert.doesNotMatch(view.field('docker-servers').textContent, /连接别名/)
  assert.match(view.field('docker-server-identity-file').placeholder, /留空.*默认密钥/)
  await view.type(view.field('docker-server-name'), '构建机')
  await view.type(view.field('docker-server-ssh-host'), 'build-lab')
  await view.click(view.field('docker-server-test'))
  assert.deepEqual(state.testWrites.at(-1), { name: '构建机', transport: 'ssh', sshHost: 'build-lab' })
  await view.type(view.field('docker-server-port'), '22')
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-error').textContent, '请先填写用户名', '明确输入的端口不能被系统配置静默覆盖')
  await view.type(view.field('docker-server-username'), 'build')
  await view.type(view.field('docker-server-port'), '2202')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(state.serverWrites.at(-1), { ...state.testWrites.at(-1), auth: 'key', username: 'build', port: 2202 })
  assert.equal(view.field('docker-server-identity-file').value, '')
  assert.equal(view.field('docker-server-username').value, 'build')
})

test('服务器管理可新增、改名 SSH 主机与删除,且不新增顶层页签', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  const tabs = [...view.host.querySelectorAll('[role="tablist"][aria-label="运行看板设置"] [role="tab"]')].map(tab => tab.textContent)
  assert.deepEqual(tabs, ['SDK', '执行目标', '其他设置'])
  await view.click(view.field('target-tab-container'))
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
  assert.match(view.text(), /测试机 · SSH qa-alias/, '系统 SSH 配置不显示虚构的用户与端口')

  await view.click([...view.host.querySelectorAll('[data-docker-server-id] button')].find(node => node.textContent.includes('测试机')))
  await view.type(view.field('docker-server-name'), '测试机改名')
  assert.equal(view.field('docker-server-ssh-host').disabled, true, '改名不得改变连接身份')
  assert.equal(view.field('docker-server-auth').disabled, true, '选中已有后认证方式只读')
  await view.click(view.field('docker-server-save'))
  assert.equal(state.serverWrites.at(-1).name, '测试机改名', '改名走同一 POST 接口')
  assert.equal(Object.prototype.hasOwnProperty.call(state.serverWrites.at(-1), 'auth'), false, '仅主机名时保持原连接身份')
  assert.match(view.text(), /测试机改名 · SSH qa-alias/)

  await view.click(view.field('docker-server-remove'))
  assert.equal(state.serverDeletes.length, 0)
  await view.click(view.field('docker-server-confirm-remove'))
  assert.equal(state.serverDeletes.at(-1), 'ssh-1', '删除带 serverId 查询参数')
  const deleteCall = view.calls.filter(call => call.path === '/docker-servers' && call.method === 'DELETE').at(-1)
  assert.equal(deleteCall.search, '?serverId=ssh-1')
  assert.doesNotMatch(view.text(), /测试机改名/)
  assert.equal(view.field('target-serverId').value, '', '删除后不静默改为本机')
  await view.click(view.field('docker-server-ssh-dev'))
  state.serverDeleteReply = { ok: false, reason: 'server-in-use', field: 'serverId' }
  await view.click(view.field('docker-server-remove'))
  await view.click(view.field('docker-server-confirm-remove'))
  assert.match(view.field('docker-server-error').textContent, /Docker 服务器仍被目标引用/)
  state.serverDeleteReply = null

  const firstOptions = [...view.field('target-serverId').querySelectorAll('option')].map(option => option.value)
  assert.deepEqual(firstOptions, ['', 'wslc', 'local', 'docker-wsl', 'ssh-dev'])
})

test('SSH 连接管理:勾选作为运行目标随保存提交,未勾选不勾,已有环境回显勾选', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  assert.equal(view.field('docker-servers-manage'), null, '远程组不另设内联管理按钮')
  assert.ok(view.field('ssh-connections-page') !== null, '远程服务器组就是连接管理')
  await view.click(view.field('docker-server-new'))
  const check = () => view.field('docker-server-as-environment')
  assert.ok(check() !== null, 'SSH 连接表单有「作为运行目标」勾选')
  assert.equal(check().checked, false, '默认不勾')
  await view.type(view.field('docker-server-name'), '测试机')
  await view.type(view.field('docker-server-ssh-host'), 'qa-alias')
  await view.click(check())
  assert.equal(check().checked, true)
  await view.click(view.field('docker-server-save'))
  const saveCall = view.calls.filter(call => call.path === '/docker-servers' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(saveCall.body)).asEnvironment, true, '勾选随保存发送')
  assert.ok(view.field('docker-servers') !== null, '连接页保存后仍在,不回退')
  // 标志落在连接行上:选中该连接时回显勾选
  assert.equal(state.targets.length, 0, '不再产生 ssh 目标')
  assert.equal(state.servers.find(item => item.serverId === state.lastServerId).asEnvironment, true, '标志落在连接行')
  await view.click(view.field('docker-server-ssh-dev'))
  assert.equal(check().checked, false, '没有对应环境的连接不勾')
  await view.click(view.field('docker-server-ssh-1'))
  assert.equal(check().checked, true, '已有对应环境的连接回显勾选')
  await view.click(check())
  await view.click(view.field('docker-server-save'))
  const saveCall2 = view.calls.filter(call => call.path === '/docker-servers' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(saveCall2.body)).asEnvironment, false, '取消勾选随保存发送')
})

test('密钥模式保存失败按字段与 reason 就地显示,不提交目标', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null
  state.serverWriteReply = { ok: false, reason: 'invalid-ssh-host', field: 'sshHost' }
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '新服务器')
  await view.type(view.field('docker-server-ssh-host'), 'host')
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-error').textContent, '主机名或 IP 不合法')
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

test('密码模式:完整载荷,host-key-untrusted 后先信任再保存,身份变化作废指纹', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null

  await view.click(view.field('docker-server-new'))
  assert.equal(view.field('docker-server-password'), null, '未选密码模式不出现口令框')
  await view.select(view.field('docker-server-auth'), 'password')
  assert.equal(view.field('docker-server-password').type, 'password', '口令框是密码形态')
  assert.deepEqual([...view.field('docker-server-auth').querySelectorAll('option')].map(item => item.value), SSH_AUTH_MODES)
  assert.deepEqual([...view.field('docker-server-auth').querySelectorAll('option')].map(item => item.textContent), SSH_AUTH_MODES.map(mode => SSH_AUTH_LABELS[mode]))

  state.testReply = { ok: false, reason: 'host-key-untrusted', hostFingerprint: 'SHA256:test-fingerprint' }
  await view.type(view.field('docker-server-name'), '密码机')
  await view.type(view.field('docker-server-ssh-host'), ' 10.0.0.2 ')
  await view.type(view.field('docker-server-port'), '2222')
  await view.type(view.field('docker-server-username'), 'ops')
  await view.type(view.field('docker-server-password'), 'secret-pass')
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-error').textContent, '请先测试连接并信任主机指纹', '未测试的密码服务器不能保存')
  assert.equal(state.serverWrites.length, 0)

  await view.click(view.field('docker-server-test'))
  assert.deepEqual(state.testWrites.at(-1), { name: '密码机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'password', username: 'ops', port: 2222, password: 'secret-pass' }, '测试载荷带完整密码模式字段')
  const fingerprint = view.field('docker-server-fingerprint')
  assert.equal(fingerprint.textContent, 'SHA256:test-fingerprint', '指纹原文单独展示供核对')
  assert.ok(view.text().includes('首次连接'), '给出核对指引')
  assert.match(view.text(), /密码由 DSH 宿主凭据服务保管/, '提示走宿主凭据服务口径')

  await view.click(view.field('docker-server-trust'))
  assert.equal(view.field('docker-server-trusted')?.textContent, '已信任指纹 SHA256:test-fingerprint，请再次「测试连接」确认后保存')

  // 身份一变指纹立即作废:改端口后必须重新走测试信任
  await view.type(view.field('docker-server-port'), '2200')
  assert.equal(view.field('docker-server-trusted'), null, '端口变化作废已信任状态')
  state.testReply = { ok: false, reason: 'host-key-untrusted', hostFingerprint: 'SHA256:test-fingerprint' }
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-fingerprint').textContent, 'SHA256:test-fingerprint', '端口变化后重新进入信任流程')
  await view.click(view.field('docker-server-trust'))
  state.testReply = null
  await view.click(view.field('docker-server-test'))
  assert.equal(state.testWrites.at(-1).port, 2200, '改后的端口进测试载荷')
  assert.equal(view.field('docker-server-test-ok')?.textContent, '连接成功 · Docker 27.0.3')
  assert.equal(state.testWrites.at(-1).hostFingerprint, 'SHA256:test-fingerprint', '测试载荷带已信任指纹')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(state.serverWrites.at(-1), { name: '密码机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'password', username: 'ops', port: 2200, password: 'secret-pass', hostFingerprint: 'SHA256:test-fingerprint' }, '保存载荷含指纹与密码')
  assert.equal(view.field('target-serverId').value, 'ssh-1')
  assert.match(view.text(), /密码机 · SSH ops@10\.0\.0\.2:2200/, '显式登录在列表显示 用户@主机:端口')

  // 重新打开:口令不回填,提示可留空复用;改名不带指纹与口令
  await view.click([...view.host.querySelectorAll('[data-docker-server-id] button')].find(node => node.textContent.includes('密码机')))
  assert.equal(view.field('docker-server-password').value, '', '口令不回填')
  assert.equal(view.field('docker-server-password').placeholder, '留空复用已保存的密码')
  assert.equal(view.field('docker-server-auth').value, 'password')
  await view.type(view.field('docker-server-password'), '')
  await view.type(view.field('docker-server-name'), '密码机改名')
  await view.click(view.field('docker-server-save'))
  const rename = state.serverWrites.at(-1)
  assert.deepEqual(rename, { name: '密码机改名', transport: 'ssh', sshHost: '10.0.0.2', auth: 'password', username: 'ops', port: 2200, hostFingerprint: 'SHA256:test-fingerprint' }, '已保存口令留空即复用,密码与指纹均保留')
})

test('密码模式失败文案:变更指纹就地清除,异常原文不回显', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null
  await view.click(view.field('docker-server-new'))
  await view.select(view.field('docker-server-auth'), 'password')
  await view.type(view.field('docker-server-name'), '密码机')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.2')
  await view.type(view.field('docker-server-username'), 'ops')
  await view.type(view.field('docker-server-password'), 'wrong')

  state.testReply = { ok: false, reason: 'ssh-auth-failed', message: 'Permission denied (publickey,password) for wrong user from 10.0.0.2 port 22 ssh2' }
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-error').textContent, 'SSH 认证失败，请检查用户名、密码或密钥', '译成友好文案,兼顾私钥模式')
  assert.doesNotMatch(view.text(), /Permission denied/, '异常原文不回显')

  state.testReply = { ok: false, reason: 'host-key-changed', hostFingerprint: 'SHA256:new-fp' }
  await view.type(view.field('docker-server-password'), 'secret-pass')
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-error').textContent, '主机指纹与已信任的不一致，连接已被拒绝。若确认服务器重装过，请删除该服务器后重新添加并核对新指纹')
  assert.equal(view.field('docker-server-trust'), null, '变更指纹不给一键信任')
  state.testReply = null
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-ok')?.textContent, '连接成功 · Docker 27.0.3', '原指纹已随变更清除,重测通过')

  for (const [reason, expected] of [
    ['ssh-unreachable', '无法连到主机'],
    ['docker-missing', '没有可用的 Docker'],
    ['credentials-unavailable', '宿主凭据服务不可用'],
    ['invalid-password', '密码不合法'],
  ]) {
    state.testReply = { ok: false, reason, message: `raw ${reason} internals` }
    await view.click(view.field('docker-server-test'))
    assert.equal(view.field('docker-server-test-error') !== null, true, `${reason} 有就地错误`)
    assert.doesNotMatch(view.field('docker-server-test-error').textContent, new RegExp(reason), `${reason} 内部码不回显`)
    assert.ok(view.field('docker-server-test-error').textContent.length > 4)
  }
  state.testReply = null
})

test('密钥模式:私钥路径可留空，证书与指定私钥配套，路径可更新，失败给指引', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null
  await view.click(view.field('docker-server-new'))
  await view.select(view.field('docker-server-auth'), 'key')
  await view.type(view.field('docker-server-name'), '私钥机')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.2')
  await view.type(view.field('docker-server-username'), 'ops')
  await view.click(view.field('docker-server-test'))
  assert.deepEqual(state.testWrites.at(-1), { name: '私钥机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'key', username: 'ops', port: 22 })
  await view.type(view.field('docker-server-certificate-file'), '/home/ops/.ssh/id_ed25519-cert.pub')
  await view.click(view.field('docker-server-test'))
  assert.match(view.field('docker-server-error').textContent, /私钥路径/)
  assert.equal(state.testWrites.length, 1, '未配对的证书不得发送')
  await view.type(view.field('docker-server-identity-file'), '/home/ops/.ssh/id_ed25519')
  await view.type(view.field('docker-server-certificate-file'), '/home/ops/.ssh/id_ed25519-cert.pub')
  state.testReply = { ok: false, reason: 'identity-file-unreadable', message: 'stat /home/ops/.ssh/id_ed25519: no such file' }
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-error').textContent, '私钥文件不可读，请确认它是 DSH 所在主机上的有效路径且当前用户有读取权限')
  assert.doesNotMatch(view.text(), /stat \/home/)
  state.testReply = { ok: false, reason: 'certificate-file-unreadable', message: 'open cert: eacces' }
  await view.click(view.field('docker-server-test'))
  assert.match(view.field('docker-server-test-error').textContent, /证书文件不可读/)
  state.testReply = { ok: false, reason: 'host-key-unknown', message: 'Host key verification failed.' }
  await view.click(view.field('docker-server-test'))
  assert.match(view.field('docker-server-test-error').textContent, /系统 OpenSSH 尚未信任该主机/)
  state.testReply = null
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-ok')?.textContent, '连接成功 · Docker 27.0.3')
  assert.deepEqual(state.testWrites.at(-1), { name: '私钥机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'key', username: 'ops', port: 22, identityFile: '/home/ops/.ssh/id_ed25519', certificateFile: '/home/ops/.ssh/id_ed25519-cert.pub' })
  assert.equal(view.field('docker-server-fingerprint'), null, '私钥模式不采集指纹')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(state.serverWrites.at(-1), { name: '私钥机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'key', username: 'ops', port: 22, identityFile: '/home/ops/.ssh/id_ed25519', certificateFile: '/home/ops/.ssh/id_ed25519-cert.pub' })
  assert.equal(view.field('target-serverId').value, 'ssh-1')
  await view.click([...view.host.querySelectorAll('[data-docker-server-id] button')].find(node => node.textContent.includes('私钥机')))
  assert.equal(view.field('docker-server-identity-file').disabled, false, '选中已有后文件路径可改')
  assert.equal(view.field('docker-server-auth').disabled, true, '认证方式锁定')
})

test('agent 模式:无凭据字段,测试失败给 agent 指引,保存载荷最简', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null
  await view.click(view.field('docker-server-new'))
  await view.select(view.field('docker-server-auth'), 'agent')
  await view.type(view.field('docker-server-name'), '代理机')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.2')
  await view.type(view.field('docker-server-username'), 'ops')
  assert.equal(view.field('docker-server-password'), null, 'agent 模式没有口令框')
  assert.equal(view.field('docker-server-identity-file'), null, 'agent 模式没有文件字段')
  state.testReply = { ok: false, reason: 'ssh-agent-unavailable', message: 'SSH_AUTH_SOCK not set' }
  await view.click(view.field('docker-server-test'))
  assert.match(view.field('docker-server-test-error').textContent, /ssh-agent 不可用/)
  assert.doesNotMatch(view.text(), /SSH_AUTH_SOCK/)
  state.testReply = null
  await view.click(view.field('docker-server-test'))
  assert.equal(view.field('docker-server-test-ok') !== null, true)
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(state.serverWrites.at(-1), { name: '代理机', transport: 'ssh', sshHost: '10.0.0.2', auth: 'agent', username: 'ops', port: 22 })
  assert.equal(view.field('target-serverId').value, 'ssh-1')
})

test('切换认证方式清掉另一模式残留,口令不带入新服务器', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('docker-servers-manage'))
  state.serverEditSelector = () => null

  await view.click(view.field('docker-server-new'))
  await view.select(view.field('docker-server-auth'), 'password')
  await view.type(view.field('docker-server-name'), '先填密码')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.2')
  await view.type(view.field('docker-server-username'), 'ops')
  await view.type(view.field('docker-server-password'), 'ghost-pass')
  await view.select(view.field('docker-server-auth'), 'agent')
  await view.click(view.field('docker-server-test'))
  assert.equal(state.testWrites.at(-1).password, undefined, '切走密码后口令不进 agent 载荷')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(state.serverWrites.at(-1), { name: '先填密码', transport: 'ssh', sshHost: '10.0.0.2', auth: 'agent', username: 'ops', port: 22 }, '保存不落幽灵口令')

  // 新增时草稿归零:上一台的口令与指纹不带入
  await view.click(view.field('docker-server-new'))
  assert.equal(view.field('docker-server-password'), null, '新草稿回到密钥模式')
  assert.equal(view.field('docker-server-name').value, '')
  await view.select(view.field('docker-server-auth'), 'password')
  assert.equal(view.field('docker-server-password').value, '', '上一台的口令不带入')
  assert.equal(view.field('docker-server-fingerprint'), null, '上一台的指纹不带入')
  await view.type(view.field('docker-server-name'), '第二台')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.3')
  await view.type(view.field('docker-server-username'), 'ops2')
  await view.type(view.field('docker-server-password'), 'own-pass')
  await view.click(view.field('docker-server-test'))
  assert.deepEqual(state.testWrites.at(-1).password, 'own-pass', '第二台用自己的口令')
})

test('SSH 口径纯函数:端口归一、草稿转载荷、校验与失败文案', () => {
  assert.equal(sshPortPayloadOf(''), 22)
  assert.equal(sshPortPayloadOf(' 2222 '), 2222)
  assert.equal(sshPortPayloadOf('0'), null)
  assert.equal(sshPortPayloadOf(String(SSH_PORT_MAX + 1)), null)
  assert.equal(sshPortPayloadOf(SSH_PORT_MIN), SSH_PORT_MIN)
  assert.equal(sshPortPayloadOf(SSH_PORT_MAX), SSH_PORT_MAX)
  assert.equal(sshPortPayloadOf('abc'), null)

  assert.deepEqual(dockerServerDraftOf(null), { name: '', auth: 'key', sshHost: '', port: '', username: '', password: '', passwordConfigured: false, identityFile: '', certificateFile: '', hostFingerprint: '' })
  assert.deepEqual(dockerServerDraftOf({ name: 'x', transport: 'ssh', sshHost: 'h', auth: 'password', username: 'u', port: 2222, password: 'no-leak', passwordConfigured: true, hostFingerprint: 'SHA256:fp' }).password, '')
  assert.equal(dockerServerDraftOf({ name: 'x', auth: 'unknown' }).auth, 'key')

  assert.deepEqual(dockerServerPayloadOf({ name: ' 别名 ', sshHost: ' dev-alias ' }), { name: '别名', transport: 'ssh', sshHost: 'dev-alias' })
  assert.deepEqual(dockerServerPayloadOf({ name: 'p', sshHost: 'h', auth: 'password', username: 'u', port: ' 22 ', password: 'pw', hostFingerprint: ' SHA256:fp ' }), { name: 'p', transport: 'ssh', sshHost: 'h', auth: 'password', username: 'u', port: 22, password: 'pw', hostFingerprint: 'SHA256:fp' })
  assert.deepEqual(dockerServerPayloadOf({ name: 'p', sshHost: 'h', auth: 'password', username: 'u', port: '', password: 'pw' }), { name: 'p', transport: 'ssh', sshHost: 'h', auth: 'password', username: 'u', port: 22, password: 'pw' })
  assert.deepEqual(dockerServerPayloadOf({ name: 'p', sshHost: 'h', auth: 'password', username: 'u', port: '', password: '', passwordConfigured: true }), { name: 'p', transport: 'ssh', sshHost: 'h', auth: 'password', username: 'u', port: 22 })
  assert.deepEqual(dockerServerPayloadOf({ name: 'k', sshHost: 'h', auth: 'key', username: 'u', port: 22, identityFile: ' /key ', certificateFile: '' }), { name: 'k', transport: 'ssh', sshHost: 'h', auth: 'key', username: 'u', port: 22, identityFile: '/key' })
  assert.deepEqual(dockerServerPayloadOf({ name: 'a', sshHost: 'h', auth: 'agent', username: 'u', port: 22, password: 'ghost', identityFile: 'ghost', hostFingerprint: 'SHA256:ghost' }), { name: 'a', transport: 'ssh', sshHost: 'h', auth: 'agent', username: 'u', port: 22 })

  assert.deepEqual(dockerServerValidationOf({ name: '', sshHost: 'x' }), { ok: false, field: 'name', text: '请先填写服务器名称' })
  assert.deepEqual(dockerServerValidationOf({ name: 'x', sshHost: '' }), { ok: false, field: 'sshHost', text: '请先填写主机名或 IP' })
  assert.equal(dockerServerValidationOf({ name: 'x', sshHost: 'h', port: '2202' }).field, 'username')
  assert.deepEqual(dockerServerValidationOf({ name: 'x', sshHost: '', auth: 'password' }), { ok: false, field: 'sshHost', text: '请先填写主机名或 IP' })
  assert.deepEqual(dockerServerValidationOf({ ...PASSWORD_OK }), { ok: false, field: 'password', text: '请先填写密码' })
  assert.equal(dockerServerValidationOf({ ...PASSWORD_OK, password: 'pw' }).field, 'hostFingerprint')
  assert.deepEqual(dockerServerValidationOf({ ...PASSWORD_OK, password: 'pw' }, { requireTrustedFingerprint: false }), { ok: true })
  assert.equal(dockerServerValidationOf({ ...PASSWORD_OK, passwordConfigured: true }).field, 'hostFingerprint', '已存口令留空可过')
  assert.deepEqual(dockerServerValidationOf({ ...PASSWORD_OK, password: 'pw', hostFingerprint: 'SHA256:fp' }), { ok: true })
  assert.equal(dockerServerValidationOf({ ...PASSWORD_OK, port: 'bad', password: 'pw', hostFingerprint: 'f' }).field, 'port')
  assert.equal(dockerServerValidationOf({ ...PASSWORD_OK, password: 'pw', hostFingerprint: 'f', username: '' }).field, 'username')
  assert.deepEqual(dockerServerValidationOf({ ...KEY_OK, identityFile: '' }), { ok: true })
  assert.deepEqual(dockerServerValidationOf(KEY_OK), { ok: true })
  assert.deepEqual(dockerServerValidationOf({ ...KEY_OK, certificateFile: 'c' }), { ok: true })
  assert.deepEqual(dockerServerValidationOf({ sshHost: 'h', auth: 'agent', username: 'u', port: 22 }), { ok: false, field: 'name', text: '请先填写服务器名称' })
  assert.deepEqual(dockerServerValidationOf({ name: 'a', sshHost: 'h', auth: 'agent', username: 'u', port: 22 }), { ok: true })

  assert.equal(dockerServerFailureText({ ok: false, reason: 'dup', field: 'name' }), '服务器名称不合法')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'dup', field: 'sshHost' }), '主机名或 IP 不合法')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'host-key-changed', message: 'raw' }), '主机指纹与已信任的不一致，连接已被拒绝。若确认服务器重装过，请删除该服务器后重新添加并核对新指纹')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'host-key-unknown', message: 'raw' }), '系统 OpenSSH 尚未信任该主机，请先在 DSH 所在主机手动 ssh 登录一次并确认指纹')
  assert.equal(dockerServerFailureText({ ok: false, reason: 'unknown-reason', message: 'ENOENT weird internals' }), 'Docker 服务器操作失败，请重试', '未知原因给统一出口,不回显原文')

  // 运行路径不在目标里:草稿里的 cwd 不进载荷
  assert.deepEqual(dockerTargetPayloadOf({ name: ' 构建 ', serverId: 'ssh-dev', image: ' img ', cwd: '', sshHost: 'must-not-leak' }), {
    type: 'docker', name: '构建', serverId: 'ssh-dev', image: 'img',
  })
  assert.deepEqual(dockerTargetPayloadOf({ type: 'docker', serverId: 'local', image: 'img' }), {
    type: 'docker', serverId: 'local', image: 'img',
  })
  assert.deepEqual(SSH_AUTH_MODES, ['key', 'password', 'agent'])
})

async function mountManager(props = {}) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const ReactDOM = loadReactDom()
  const h = React.createElement
  const hooks = { useState: React.useState, useEffect: React.useEffect, useCallback: React.useCallback, useRef: React.useRef }
  const calls = []
  const request = async (path, init = {}) => {
    calls.push({ path, method: init.method ?? 'GET', body: init.body ?? null })
    return props.handler ? props.handler(path, init) : { ok: true }
  }
  const Manager = createDockerServers({ h, hooks, request, toolIcon: () => null })
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const saved = []
  await React.act(async () => {
    root.render(h(Manager, { ...props, onSaved: id => saved.push(id) }))
    await settleOnce(React, 10)
  })
  const view = {
    call: calls,
    saved,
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
        for (let index = 0; index < 10; index += 1) await tick()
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

test('直接连接模式:显示 SSH 连接管理并隐藏本机引擎,仅 SSH 登录可复用', async t => {
  const view = await mountManager({
    servers: [LOCAL_SERVER, SSH_SERVER],
    selectedId: 'local',
    direct: true,
    handler: () => ({ ok: true }),
  })
  t.after(() => view.dispose())
  assert.doesNotMatch(view.text(), /本机 Docker/)
  assert.equal(view.field('docker-server-local'), null)
  assert.ok(view.text().includes('SSH 连接'))
  assert.equal(view.field('docker-server-test').disabled, false, 'SSH 连接测试可用')
  assert.equal(view.field('docker-server-save').disabled, false, 'SSH 连接可保存')
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '密钥直连')
  await view.type(view.field('docker-server-ssh-host'), 'dev-alias')
  await view.click(view.field('docker-server-test'))
  assert.equal(JSON.parse(view.call.at(-1).body).direct, true)
})

test('直接连接的测试 POST 带 direct:true,成功只显示 SSH 已连接不检查 Docker', async t => {
  const view = await mountManager({
    servers: [],
    direct: true,
    handler: () => ({ ok: true }),
  })
  t.after(() => view.dispose())
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '直连机')
  await view.type(view.field('docker-server-ssh-host'), 'dev-alias')
  await view.click(view.field('docker-server-test'))
  const call = view.call.at(-1)
  assert.equal(call.path, '/docker-servers/test')
  assert.equal(call.method, 'POST')
  const body = JSON.parse(call.body)
  assert.equal(body.direct, true)
  assert.equal(body.server.name, '直连机')
  assert.equal(view.field('docker-server-test-ok')?.textContent, 'SSH 已连接')
  assert.doesNotMatch(view.text(), /Docker/)
})

test('非 direct 模式保留 Docker 测试与显示逻辑', async t => {
  const view = await mountManager({
    servers: [LOCAL_SERVER],
    handler: (path, init) => {
      if (path === '/docker-servers/test' && init.method === 'POST') return { ok: true, version: '27.0.3' }
      if (path === '/docker-servers' && init.method === 'POST') return { ok: false, reason: 'invalid-ssh-host' }
      return { ok: true }
    },
  })
  t.after(() => view.dispose())
  assert.ok(view.text().includes('本机 Docker'))
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '普通机')
  await view.type(view.field('docker-server-ssh-host'), 'h')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(view.saved, [], '保存失败不调用 onSaved')
  assert.equal(view.field('docker-server-error').textContent, '主机地址不合法')
  await view.click(view.field('docker-server-test'))
  const body = JSON.parse(view.call.at(-1).body)
  assert.equal(body.direct, undefined)
  assert.equal(view.field('docker-server-test-ok')?.textContent, '连接成功 · Docker 27.0.3')
})

test('保存成功调用 onSaved,加载与失败不触发', async t => {
  const view = await mountManager({
    servers: [],
    handler: (path) => path === '/docker-servers'
      ? { ok: true, serverId: 's-saved', servers: [{ serverId: 's-saved', name: '名', transport: 'ssh', sshHost: 'h' }] }
      : { ok: true },
  })
  t.after(() => view.dispose())
  assert.deepEqual(view.saved, [], '加载不调用')
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '名')
  await view.type(view.field('docker-server-ssh-host'), 'h')
  await view.click(view.field('docker-server-save'))
  assert.deepEqual(view.saved, ['s-saved'])
})

test('保存成功时列表缺行不回填口令与指纹', async t => {
  const view = await mountManager({
    servers: [],
    handler: (path, init) => {
      if (path === '/docker-servers/test' && init.method === 'POST') {
        return JSON.parse(String(init.body)).server.hostFingerprint === undefined
          ? { ok: false, reason: 'host-key-untrusted', hostFingerprint: 'SHA256:fp' }
          : { ok: true }
      }
      if (path === '/docker-servers' && init.method === 'POST') return { ok: true, serverId: 's-new', servers: [] }
      return { ok: true }
    },
  })
  t.after(() => view.dispose())
  await view.click(view.field('docker-server-new'))
  await view.select(view.field('docker-server-auth'), 'password')
  await view.type(view.field('docker-server-name'), '密码机')
  await view.type(view.field('docker-server-ssh-host'), '10.0.0.2')
  await view.type(view.field('docker-server-username'), 'ops')
  await view.type(view.field('docker-server-password'), 'secret')
  await view.click(view.field('docker-server-test'))
  await view.click(view.field('docker-server-trust'))
  await view.click(view.field('docker-server-test'))
  await view.click(view.field('docker-server-save'))
  assert.equal(view.field('docker-server-password').value, '', '列表缺行也不回填口令')
  assert.equal(view.field('docker-server-fingerprint'), null, '指纹不回填')
  assert.equal(view.field('docker-server-password').placeholder, '留空复用已保存的密码')
})

test('网络异常原文不回显', async t => {
  const view = await mountManager({
    servers: [],
    handler: () => { throw new Error('Raw network failure: 10.0.0.2 secret') },
  })
  t.after(() => view.dispose())
  await view.click(view.field('docker-server-new'))
  await view.type(view.field('docker-server-name'), '名')
  await view.type(view.field('docker-server-ssh-host'), 'h')
  await view.click(view.field('docker-server-save'))
  assert.doesNotMatch(view.text(), /Raw network failure/)
})

test('连接管理层次:默认只列摘要,选择连接或新增后才展开编辑区', async t => {
  const state = baseState()
  const view = await mount(state)
  t.after(() => view.dispose())
  const editor = () => view.field('docker-server-editor')
  assert.ok(editor() !== null, '管理区提供独立编辑区容器')
  assert.equal(editor().hidden, true, '挂载后不自动展开连接表单')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-current'), null, '未编辑时不高亮连接')
  await view.click(view.field('docker-server-ssh-dev'))
  assert.equal(editor().hidden, false, '点连接行展开编辑区')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-current'), 'true')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-expanded'), 'true')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-controls'), 'rd-docker-server-editor')
  assert.equal(view.field('docker-server-name').value, '研发引擎')
  assert.equal(view.dom.document.activeElement, view.field('docker-server-name'), '展开连接后焦点进入首个字段')
  view.field('docker-server-new').focus()
  await view.click(view.field('docker-server-new'))
  assert.equal(editor().hidden, false)
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-current'), null, '新增时不保留旧连接高亮')
  assert.equal(view.field('docker-server-name').value, '', '新增连接展开空白表单')
  assert.equal(view.dom.document.activeElement, view.field('docker-server-name'), '编辑区已展开时新增也聚焦名称')
  await view.click(view.field('docker-server-close'))
  assert.equal(editor().hidden, true, '取消收起连接编辑区')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-current'), null, '收起后不高亮连接')
  assert.equal(view.field('docker-server-ssh-dev').getAttribute('aria-expanded'), 'false')
  assert.equal(view.dom.document.activeElement, view.field('docker-server-new'), '取消后焦点回到触发按钮')
  assert.equal(view.calls.filter(call => call.method === 'POST').length, 0, '展开与取消不发保存请求')

  await view.click(view.button('执行目标'))
  await view.click(view.field('target-tab-container'))
  assert.equal(view.field('docker-manager-close'), null, '目标表单内的服务器管理器尚未打开')
  await view.click(view.field('target-new'))
  await view.click(view.field('docker-servers-manage'))
  assert.ok(view.field('docker-servers') !== null)
  assert.equal(view.field('docker-server-editor').hidden, true, '打开服务器管理器先看列表')
  assert.equal(view.dom.document.activeElement, view.field('docker-servers').querySelector('.rd-settings-title'), '打开管理器时焦点进入标题')
  await view.click(view.field('docker-server-new'))
  assert.equal(view.field('docker-server-editor').hidden, false)
  await view.click(view.field('docker-server-close'))
  assert.equal(view.field('docker-server-editor').hidden, true, '取消只收起编辑区,不关闭管理器')
  assert.ok(view.field('docker-servers') !== null)
  await view.click(view.field('docker-manager-close'))
  assert.equal(view.field('docker-servers'), null, '管理器自身有独立关闭入口')
  assert.equal(view.dom.document.activeElement, view.field('docker-servers-manage'), '关闭管理器后焦点回到管理服务器按钮')
})
