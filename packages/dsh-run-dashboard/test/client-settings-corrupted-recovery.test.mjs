import { test } from 'node:test'
import { enableAct, disableAct, installDom, loadReact, loadReactDom, settle } from './helpers/real-dom.mjs'
import assert from './helpers/dom-assert.mjs'
import { fakeFetch } from './helpers/panel-harness.mjs'
import { createSettingsSection } from '../src/client-settings-view.js'

const damaged = { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' }
const repaired = {
  ok: true, hostPlatform: 'win32', settings: { logMemoryLimitMiB: 8, min: 1, max: 256, default: 16 },
  targets: [{ targetId: 't-docker', type: 'docker-local', name: '本地构建' }],
  items: [{ id: 'sdk-1', type: 'generic', label: '默认 JDK', bin: '/usr/jdk', env: {}, available: true }],
  servers: [{ serverId: 'local', transport: 'local', name: '本机' }, { serverId: 's-ssh', name: '构建机', transport: 'ssh', sshHost: 'build.example' }],
  sdkProfiles: [{ id: 'java', name: 'Java', fields: [] }],
}

async function mount(t, initialServers = damaged, canOpen = true) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const document = dom.document
  const root = loadReactDom().createRoot(document.body.appendChild(document.createElement('div')))
  t.after(async () => {
    await React.act(async () => root.unmount())
    dom.restore()
    disableAct()
  })
  const opened = [], copied = []
  let recovery = damaged
  const { fetch, calls } = fakeFetch(({ path, search }) => {
    if (path === '/settings') return search === '?recover=1' ? recovery : damaged
    if (path === '/docker-servers') return initialServers
    // 其余并行请求比设置读取早，可能还持有上一版的目录。
    if (path === '/targets') return { ok: true, hostPlatform: 'win32', targets: [{ targetId: 'old', type: 'docker-local', name: '旧目标' }] }
    if (path === '/sdks') return { ok: true, items: [{ id: 'old', type: 'generic', label: '旧 SDK' }] }
    if (path === '/sdk-profiles') return { ok: true, sdkProfiles: [] }
    return { ok: true }
  })
  const Section = createSettingsSection({
    h: React.createElement, hooks: React, toolIcon: () => null,
    request: async (path, options) => (await fetch(`http://host/api/dsh-run-dashboard${path}`, options)).json(),
    openInHost: canOpen ? path => opened.push(path) : undefined, copyText: text => copied.push(text),
  })
  await React.act(async () => root.render(React.createElement(Section)))
  await settle(React)
  assert.ok(calls.some(call => call.path === '/settings' && call.search === ''))
  const one = selector => document.querySelector(selector)
  const click = async selector => React.act(async () => one(selector).click())
  const retry = async next => {
    recovery = next
    const before = calls.length
    await click('[data-settings="settings-reload"]')
    await settle(React)
    assert.deepEqual(calls.slice(before).map(call => [call.path, call.search, call.method]), [['/settings', '?recover=1', 'GET']])
  }
  return { React, document, calls, copied, opened, one, click, retry }
}

test('闭环 39：宿主没有打开目录的能力时，只提供可用的复制和重载操作', async t => {
  const { one, click, copied } = await mount(t, damaged, false)
  assert.equal(one('[data-settings="settings-open-dir"]'), null)
  await click('[data-settings="settings-copy-path"]')
  assert.deepEqual(copied, [damaged.path])
  assert.ok(one('[data-settings="settings-reload"]'))
})

test('损坏期间只读重试，保留路径入口，不显示过期目录或可操作的旧连接', async t => {
  const { document, copied, opened, one, click, retry } = await mount(t, { ok: true, servers: repaired.servers })
  assert.ok(one('[data-settings="settings-reload"]').closest('.rd-read-failure__actions'))
  await click('[data-settings="settings-copy-path"]')
  await click('[data-settings="settings-open-dir"]')
  assert.deepEqual(copied, [damaged.path])
  assert.deepEqual(opened, ['/isolated'])
  await click('#rd-tab-targets')
  assert.equal(one('#rd-tab-targets').getAttribute('aria-selected'), 'true')
  await retry(damaged)
  await retry({ ok: true, settings: repaired.settings })
  assert.ok(document.body.textContent.includes('全局设置返回不完整'))
  for (const tab of ['targets', 'sdks']) {
    const panel = one(`#rd-panel-${tab}`)
    assert.ok(panel.textContent.includes('全局设置文件损坏'))
    assert.equal(panel.querySelectorAll('.rd-settings-item,.rd-server-row,.rd-button-primary:not(:disabled)').length, 0)
  }
  assert.ok(one('[data-settings="corrupted"]').closest('.rd-settings-block'))
  assert.ok(document.body.textContent.includes(damaged.path))
  for (const action of ['settings-open-dir', 'settings-copy-path', 'settings-reload']) {
    assert.equal(document.querySelectorAll(`[data-settings="${action}"]`).length, 1)
  }
})

test('修好后一次读取恢复目标、连接、SDK、模板和容量，不重读工作区', async t => {
  const { document, calls, one, click, retry } = await mount(t)
  const before = calls.length
  await retry(repaired)
  assert.equal(document.body.textContent.includes('全局设置文件损坏'), false)
  assert.equal(one('[data-settings="settings-reload"]'), null)
  assert.ok(one('#rd-panel-targets').textContent.includes('构建机'))
  assert.equal(one('#rd-panel-targets').textContent.includes('本地构建'), false)
  await click('[data-settings="target-tab-container"]')
  assert.ok(one('#rd-panel-targets').textContent.includes('本地构建'))
  assert.equal(one('[data-settings="target-serverId"]').value, 'local')
  assert.ok(one('#rd-panel-sdks').textContent.includes('默认 JDK'))
  await click('[data-settings="sdk-templates"] summary')
  assert.ok(one('[data-profile-id="java"]').textContent.includes('Java'))
  assert.equal(one('[data-settings="log-memory-input"]').value, '8')
  assert.equal(calls.length, before + 1, '展开模板也不补读')
})

test('恢复成功后迟到的首次连接读取不能把新目录换回错误状态', async t => {
  const old = Promise.withResolvers()
  const { React, one, retry } = await mount(t, old.promise)
  await retry(repaired)
  await React.act(async () => old.resolve(damaged))
  assert.equal(one('[data-settings="docker-servers-error"]'), null)
  assert.ok(one('#rd-panel-targets').textContent.includes('构建机'))
})
