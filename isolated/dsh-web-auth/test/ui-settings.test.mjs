import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import { JSDOM, VirtualConsole } from 'jsdom'
import React, { act } from 'react'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const moduleId = '@mzzsfy/dsh-web-auth'
const currentPassword = ' test-secret '
const times = { createdAt: Date.UTC(2026, 5, 1), expiresAt: Date.UTC(2026, 6, 1) }
const snapshot = {
  username: 'tester', currentId: 'this', sessionDays: 30, autoTrust: false, maxHosts: 100,
  sessions: [{ id: 'other', label: '其他设备', ...times }, { id: 'this', label: '测试设备', ...times }],
  trust: { active: false, reason: 'disabled', hosts: [] },
}

async function mount(t, ...replies) {
  const errors = []
  const virtualConsole = new VirtualConsole().on('jsdomError', err => errors.push(err))
  const dom = new JSDOM('<body></body>', { url: 'https://example.invalid/', virtualConsole })
  const { document } = dom.window
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window: dom.window, document, IS_REACT_ACT_ENVIRONMENT: true })
  const roots = []
  // React DOM 在导入时判断当前环境支持哪些输入事件。
  const { createRoot } = await import('react-dom/client')
  t.after(async () => {
    await act(() => roots.forEach(root => root.unmount()))
    dom.window.close()
    Object.assign(globalThis, previous)
    assert.deepEqual(errors, [])
  })
  const requests = []
  const redirects = []
  const fetch = async (url, options) => {
    const request = new Request(new URL(url, document.baseURI), options)
    requests.push(request)
    const value = typeof replies[0] === 'function' ? await replies[0](request.clone()) : await replies.shift()
    return value instanceof Response ? value : Response.json(value)
  }
  let registration, slot, component
  const window = { __ModuleLoader__: { load: value => { registration = value } } }
  vm.runInNewContext(source, { window, fetch, AbortController, location: { replace: path => redirects.push(path) } })
  assert.equal(registration.id, moduleId)
  const plugin = registration.factory(id => { assert.equal(id, 'react'); return React })
  assert.ok(plugin.inject.includes('slots'))
  assert.equal(requests.length, 0)
  plugin.apply({ slots: {
    inject(key, setup) { assert.equal(key, 'settings.section'); return setup() },
    register(meta, view) { slot = meta; component = view },
  } })
  assert.equal(slot.label, 'Web 认证')
  assert.equal(slot.name, 'settings.section')
  assert.equal(window.__navicIconQueue[0]['Web 认证'], 'lock')
  assert.equal(requests.length, 0)
  async function openPanel() {
    const main = document.body.appendChild(document.createElement('main'))
    const root = createRoot(main)
    roots.push(root)
    await act(() => root.render(React.createElement(component)))
    const button = text => [...main.querySelectorAll('button')].find(el => el.textContent === text)
    const click = async text => act(() => button(text).click())
    const policy = () => main.querySelector('[name="sessionDays"]').form.elements
    return { main, root, requests, redirects, button, click, policy, openPanel }
  }
  return openPanel()
}

test('AUTH-15 分区挂载一次读取设置，退出时清除样式，开关和颜色遵守宿主契约', async t => {
  const { main, root, requests } = await mount(t, snapshot)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://example.invalid/api/web-auth/settings')
  assert.equal(requests[0].cache, 'no-store')
  assert.equal(requests[0].method, 'GET')
  assert.equal(main.querySelector('h2').textContent, 'Web 认证')
  assert.match(main.textContent, /tester/)
  const toggle = main.querySelector('label.dwa-switch > input[type="checkbox"][role="switch"]')
  assert.equal(toggle.checked, false)
  assert.ok(toggle.nextElementSibling.matches('.dwa-switch__track:has(> .dwa-switch__thumb)'))
  const style = main.querySelector('style')
  assert.equal(style.dataset.plugin, moduleId)
  assert.doesNotMatch(style.textContent, /#[a-f\d]{3,8}\b|rgba?\(|\.dwa-switch input:/i)
  for (const state of ['checked', 'focus-visible', 'disabled']) {
    assert.ok(style.textContent.includes(`.dwa-switch input[type="checkbox"]:${state}`))
  }
  assert.equal(source.match(/\('style', \{/g)?.length, source.match(/\('style', \{ 'data-plugin': '@mzzsfy\/dsh-web-auth'/g)?.length)
  assert.equal(source.match(/type: 'checkbox'/g)?.length, 1)
  await act(() => root.render(null))
  assert.equal(style.isConnected, false)
})

test('AUTH-15 账号加载失败不展示可写表单，主动重试后恢复', async t => {
  const { main, requests, click } = await mount(t, Response.json({ error: '不可用' }, { status: 503 }), snapshot)
  assert.equal(main.querySelector('form'), null)
  assert.ok(main.querySelector('[role="alert"]').textContent)
  await click('重试')
  assert.equal(requests.length, 2)
  assert.equal(main.querySelector('[name="sessionDays"]').value, '30')
})

test('AUTH-15 加载期间卸载中止在途请求', async t => {
  const { requests, root } = await mount(t, new Promise(() => {}))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].signal.aborted, false)
  await act(() => root.render(null))
  assert.equal(requests[0].signal.aborted, true)
})

async function assertPost(request, action, body) {
  assert.equal(request.url, 'https://example.invalid/api/web-auth/' + action)
  assert.equal(request.method, 'POST')
  assert.equal(request.mode, 'same-origin')
  assert.equal(request.redirect, 'error')
  assert.equal(request.referrerPolicy, 'strict-origin')
  assert.equal(request.headers.get('content-type'), 'application/json')
  assert.deepEqual(await request.json(), body)
}

test('AUTH-12 自动登记偏好与实际状态独立，未运行时以纯文本展示原因', async t => {
  const trust = { active: false, reason: '<b>登记冲突</b>', hosts: [] }
  const { main } = await mount(t, { ...snapshot, autoTrust: true, trust })
  assert.equal(main.querySelector('[role="switch"]').checked, true)
  assert.match(main.textContent, /未运行/)
  assert.match(main.textContent, /<b>登记冲突<\/b>/)
  assert.equal(main.querySelector('b'), null)
})

test('AUTH-12 关闭偏好后仍有登记残留，明确警告并直接列出原因和入口', async t => {
  const trust = { active: false, reason: '部分入口未能撤回', hosts: ['one.invalid', 'two.invalid'] }
  const { main } = await mount(t, { ...snapshot, trust })
  const warning = main.querySelector('form [role="alert"]')
  assert.ok(warning)
  assert.match(warning.textContent, /部分入口未能撤回/)
  assert.match(warning.textContent, /one\.invalid/)
  assert.match(warning.textContent, /two\.invalid/)
  assert.doesNotMatch(main.querySelector('form').textContent, /已关闭/)
  assert.equal(warning.closest('details'), null)
})

test('AUTH-15 设备时间格式异常时提供重试而不让渲染崩溃', async t => {
  const sessions = [{ ...snapshot.sessions[0], createdAt: 'unknown' }]
  const { main, button } = await mount(t, { ...snapshot, sessions })
  assert.ok(main.querySelector('[role="alert"]'))
  assert.ok(button('重试'))
})

test('AUTH-15 两个面板交错保存，只写各自相对加载快照的改动，保留另一面板的设置', async t => {
  const server = { ...snapshot }
  const first = await mount(t, async request => {
    if (request.method === 'GET') return server
    const { currentPassword: _, ...patch } = await request.json()
    Object.assign(server, patch)
    return { ok: true }
  })
  const second = await first.openPanel()
  first.policy().sessionDays.value = '12'
  first.policy().autoTrust.click()
  first.policy().currentPassword.value = currentPassword
  await first.click('保存设置')

  assert.equal(second.policy().sessionDays.value, '30')
  second.policy().autoTrust.click()
  second.policy().autoTrust.click()
  second.policy().maxHosts.value = '42'
  second.policy().currentPassword.value = currentPassword
  await second.click('保存设置')

  assert.equal(server.sessionDays, 12)
  assert.equal(server.autoTrust, true)
  assert.equal(server.maxHosts, 42)
  assert.equal(second.policy().sessionDays.value, '12')
  assert.equal(second.policy().autoTrust.checked, true)
  assert.match(second.main.querySelector('[role="status"]').textContent, /已保存/)
  assert.deepEqual(first.requests.map(r => r.method), ['GET', 'GET', 'POST', 'GET', 'POST', 'GET'])
  await assertPost(first.requests[2], 'settings', { currentPassword, sessionDays: 12, autoTrust: true })
  await assertPost(first.requests[4], 'settings', { currentPassword, maxHosts: 42 })
})

test('AUTH-15 修改策略须校验当前密码，写入后只回读一次，部分字段不符时显示实际值并提示冲突', async t => {
  const trust = { active: true, reason: '', hosts: ['example.invalid'] }
  const { main, requests, click } = await mount(t, snapshot, { ok: true }, { ...snapshot, autoTrust: true, sessionDays: 21, maxHosts: 42, trust })
  const fields = main.querySelector('[name="sessionDays"]').form.elements
  assert.equal(fields.currentPassword.type, 'password')
  assert.equal(fields.currentPassword.autocomplete, 'current-password')
  assert.equal(fields.sessionDays.min, '1')
  assert.equal(fields.sessionDays.max, '180')
  assert.equal(fields.maxHosts.min, '1')
  assert.equal(fields.maxHosts.max, '4096')
  fields.sessionDays.value = '180'
  fields.maxHosts.value = '4096'
  fields.autoTrust.click()
  await click('保存设置')
  assert.equal(requests.length, 1)
  fields.currentPassword.value = currentPassword
  await click('保存设置')
  assert.equal(requests.length, 3)
  await assertPost(requests[1], 'settings', { currentPassword, sessionDays: 180, maxHosts: 4096, autoTrust: true })
  assert.equal(requests[2].method, 'GET')
  assert.equal(main.querySelector('[name="sessionDays"]').value, '21')
  assert.equal(main.querySelector('[name="maxHosts"]').value, '42')
  assert.equal(main.querySelector('[name="sessionDays"]').form.elements.currentPassword.value, '')
  assert.match(main.querySelector('[role="alert"]').textContent, /不一致/)
  assert.doesNotMatch(main.textContent, /已保存/)
  assert.match(main.textContent, /example\.invalid/)
})

test('AUTH-15 保存后回读与初始值完全相同，数字和开关仍回到实际值，下一次按回读值提交', async t => {
  const { policy, click, requests, main } = await mount(t, snapshot, { ok: true }, snapshot,
    { ok: true }, { ...snapshot, maxHosts: 60 })
  policy().sessionDays.value = '8'
  policy().maxHosts.value = '12'
  policy().autoTrust.click()
  policy().currentPassword.value = currentPassword
  await click('保存设置')
  assert.equal(policy().sessionDays.value, '30')
  assert.equal(policy().maxHosts.value, '100')
  assert.equal(policy().autoTrust.checked, false)
  assert.equal(policy().currentPassword.value, '')
  assert.match(main.querySelector('[role="alert"]').textContent, /不一致/)
  assert.doesNotMatch(main.textContent, /已保存/)

  policy().maxHosts.value = '60'
  policy().currentPassword.value = currentPassword
  await click('保存设置')
  await assertPost(requests[3], 'settings', { currentPassword, maxHosts: 60 })
  assert.equal(main.querySelector('[role="alert"]'), null)
  assert.match(main.querySelector('[role="status"]').textContent, /已保存/)
})

test('AUTH-15 撤销后同步未编辑项，保留未提交草稿，再保存不回写旧策略', async t => {
  const refreshed = { ...snapshot, sessions: snapshot.sessions.slice(1), maxHosts: 40 }
  const { policy, click, requests } = await mount(t, snapshot, { ok: true }, refreshed,
    { ok: true }, { ...refreshed, sessionDays: 8, autoTrust: true })
  policy().sessionDays.value = '8'
  policy().autoTrust.click()
  await click('撤销')
  await click('确认撤销')
  assert.equal(policy().sessionDays.value, '8')
  assert.equal(policy().autoTrust.checked, true)
  assert.equal(policy().maxHosts.value, '40')
  policy().currentPassword.value = currentPassword
  await click('保存设置')
  await assertPost(requests[3], 'settings', { currentPassword, sessionDays: 8, autoTrust: true })
})

test('AUTH-15 撤销后的回读失败，重试只读取，不清空草稿或重复撤销', async t => {
  const failure = Response.json({ error: '不可用' }, { status: 503 })
  const { main, policy, click, requests } = await mount(t, snapshot, { ok: true }, failure,
    { ...snapshot, sessions: snapshot.sessions.slice(1), maxHosts: 40 })
  policy().sessionDays.value = '8'
  await click('撤销')
  await click('确认撤销')
  assert.match(main.querySelector('[role="alert"]').textContent, /重新读取/)
  assert.equal(policy().sessionDays.matches(':disabled'), true)
  assert.equal(main.querySelector('li'), null)
  await click('重试')
  assert.equal(policy().sessionDays.value, '8')
  assert.equal(policy().sessionDays.matches(':disabled'), false)
  assert.equal(policy().maxHosts.value, '40')
  assert.equal(main.querySelectorAll('li').length, 1)
  assert.deepEqual(requests.map(r => r.method), ['GET', 'POST', 'GET', 'GET'])
})

test('AUTH-15 提交关闭开关后回读失败，重试读取仍开启时也明确提示冲突', async t => {
  const enabled = { ...snapshot, autoTrust: true, trust: { active: true, reason: '', hosts: [] } }
  const failure = Response.json({ error: '不可用' }, { status: 503 })
  const { main, policy, click, requests } = await mount(t, enabled, { ok: true }, failure, enabled)
  policy().autoTrust.click()
  policy().currentPassword.value = currentPassword
  await click('保存设置')
  await assertPost(requests[1], 'settings', { currentPassword, autoTrust: false })
  await click('重试')
  assert.equal(policy().autoTrust.checked, true)
  assert.match(main.querySelector('[role="alert"]')?.textContent ?? '', /不一致/)
  assert.doesNotMatch(main.textContent, /已保存/)
  assert.deepEqual(requests.map(r => r.method), ['GET', 'POST', 'GET', 'GET'])
})

test('AUTH-15 设置写入失败时保留草稿、清空密码，不自动重试或跳转', async t => {
  const { main, requests, redirects, click } = await mount(t, snapshot, Response.json({ error: '认证失败' }, { status: 401 }))
  const fields = main.querySelector('[name="sessionDays"]').form.elements
  fields.currentPassword.value = currentPassword
  fields.sessionDays.value = '8'
  await click('保存设置')
  assert.equal(requests.length, 2)
  assert.equal(fields.sessionDays.value, '8')
  assert.equal(fields.currentPassword.value, '')
  assert.ok(main.querySelector('[role="alert"]').textContent)
  assert.deepEqual(redirects, [])
})

test('AUTH-15 设置回读失败时不把旧值当成新状态，也不重复提交', async t => {
  const error = Response.json({ error: '不可用' }, { status: 503 })
  const { main, requests, click } = await mount(t, snapshot, { ok: true }, error, snapshot)
  main.querySelector('[name="sessionDays"]').form.elements.currentPassword.value = currentPassword
  await click('保存设置')
  await assertPost(requests[1], 'settings', { currentPassword })
  assert.equal(main.querySelector('form'), null)
  assert.match(main.querySelector('[role="alert"]').textContent, /重新读取/)
  await click('重试')
  assert.deepEqual(requests.map(r => r.method), ['GET', 'POST', 'GET', 'GET'])
})

test('AUTH-03 更新账号前校验新密码，确认后仅提交账号字段并转入登录', async t => {
  const { main, requests, redirects, click } = await mount(t, snapshot, { ok: true })
  const panel = main.querySelector('[name="password"]').closest('details')
  panel.querySelector('summary').click()
  const fields = panel.querySelector('form').elements
  assert.equal(fields.username.value, 'tester')
  assert.equal(fields.password.autocomplete, 'new-password')
  assert.equal(fields.currentPassword.autocomplete, 'current-password')
  fields.username.value = '   new-name  '
  fields.currentPassword.value = currentPassword
  fields.password.value = 'a'.repeat(11)
  await click('修改并重新登录')
  assert.equal(requests.length, 1)
  assert.ok(panel.querySelector('[role="alert"]').textContent)
  fields.password.value = '𠮷'.repeat(128)
  await click('修改并重新登录')
  assert.equal(requests.length, 2)
  await assertPost(requests[1], 'account', { currentPassword, username: 'new-name', password: '𠮷'.repeat(128) })
  assert.deepEqual(redirects, ['/login'])
  assert.equal(fields.password.value, '')
  assert.equal(fields.currentPassword.value, '')
})

test('AUTH-03 账号修改返回无效成功体，不应重定向或回读', async t => {
  const { main, requests, redirects, click } = await mount(t, snapshot, { ok: false })
  const fields = main.querySelector('[name="password"]').form.elements
  fields.currentPassword.value = currentPassword
  fields.password.value = 'new test password'
  await click('修改并重新登录')
  assert.equal(requests.length, 2)
  assert.deepEqual(redirects, [])
  assert.equal(fields.password.value, '')
  assert.ok(main.querySelector('[role="alert"]').textContent)
})

test('AUTH-15 只允许撤销其他设备，确认后仅带选中设备标识并回读', async t => {
  const { main, requests, click, redirects } = await mount(t, snapshot, { ok: true }, { ...snapshot, sessions: snapshot.sessions.slice(1) })
  const devices = main.querySelectorAll('li')
  assert.equal(devices.length, 2)
  const current = [...devices].find(el => el.textContent.includes('测试设备'))
  assert.match(current.textContent, /当前/)
  assert.equal(current.querySelector('button'), null)
  assert.equal(current.querySelectorAll('time').length, 2)
  assert.equal(current.querySelector('time').dateTime, '2026-06-01T00:00:00.000Z')
  await click('撤销')
  assert.equal(requests.length, 1)
  await click('确认撤销')
  assert.equal(requests.length, 3)
  await assertPost(requests[1], 'revoke', { id: 'other' })
  assert.equal(requests[2].method, 'GET')
  assert.equal(main.querySelectorAll('li').length, 1)
  assert.deepEqual(redirects, [])
})

test('AUTH-15 同标签同时间且编号前缀相同的登录可核对，撤销和确认均指向选中的短编号', async t => {
  const label = '同款浏览器'
  const sessions = [
    'fefefefe-aaaa-4000-8000-123456789012',
    'fefefefe-bbbb-4000-8000-123456789012',
    'abababab-cccc-4000-8000-123456789012',
  ].map(id => ({ id, label, ...times, token: 'not-a-display-value' }))
  const initial = { ...snapshot, currentId: sessions[2].id, sessions }
  const { main, requests } = await mount(t, initial, { ok: true }, { ...initial, sessions: [sessions[0], sessions[2]] })
  const rows = [...main.querySelectorAll('li')]
  const tags = rows.map(row => row.textContent.match(/#([\w-]+)/)?.[1])
  assert.ok(tags.every(tag => tag && tag.length < sessions[0].id.length))
  assert.equal(new Set(tags).size, sessions.length)
  for (const { id, token } of sessions) {
    assert.equal(main.innerHTML.includes(id), false)
    assert.equal(main.innerHTML.includes(token), false)
  }
  assert.equal(rows[2].querySelector('button'), null)
  function checkTarget(button, index) {
    const name = button.getAttribute('aria-label') || button.textContent
    assert.ok(name.includes(button.textContent) && name.includes(tags[index]) && name.includes(label))
  }
  checkTarget(rows[0].querySelector('button'), 0)
  const revoke = rows[1].querySelector('button')
  checkTarget(revoke, 1)
  await act(() => revoke.click())
  const [confirm, cancel] = rows[1].querySelectorAll('button')
  checkTarget(confirm, 1)
  checkTarget(cancel, 1)
  await act(() => confirm.click())
  await assertPost(requests[1], 'revoke', { id: sessions[1].id })
  assert.equal(main.querySelectorAll('li').length, 2)
})

test('AUTH-03 退出只提交空对象，等待期间阻止重复提交', async t => {
  const pending = Promise.withResolvers()
  const { requests, redirects, click, button } = await mount(t, snapshot, pending.promise)
  await click('退出登录')
  assert.equal(button('退出登录').disabled, true)
  await click('退出登录')
  assert.equal(requests.length, 2)
  await assertPost(requests[1], 'logout', {})
  assert.deepEqual(redirects, [])
  await act(async () => pending.resolve({ ok: true }))
  assert.deepEqual(redirects, ['/login'])
  assert.equal(requests.length, 2)
})
