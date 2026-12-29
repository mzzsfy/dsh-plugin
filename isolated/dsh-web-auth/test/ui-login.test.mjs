import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { loginPage } from '../src/login.mjs'

const username = 'tester'
const password = ' sample pass '

test('AUTH-04 Windows 工作副本的内联脚本与样式保留浏览器解析后的换行，供宿主计算 CSP', async () => {
  const source = readFileSync(new URL('../src/login.mjs', import.meta.url), 'utf8').replace(/\r?\n/g, '\r\n')
  const windows = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  const html = windows.loginPage()
  const dom = new JSDOM(html)
  for (const tag of ['style', 'script']) {
    const content = dom.window.document.querySelector(tag).textContent
    assert.ok(content.length > 0 && html.includes(`<${tag}>${content}</${tag}>`), tag)
  }
  dom.window.close()
})

async function openLogin(t, ...responses) {
  const dom = new JSDOM(loginPage(), { url: 'https://example.invalid/login' })
  t.after(() => dom.window.close())
  const { document } = dom.window
  assert.equal(document.querySelector('meta[name="referrer"]').content, 'strict-origin')
  const requests = []
  const redirects = []
  const fetch = async (url, options) => {
    requests.push(new Request(new URL(url, document.baseURI), options))
    return responses.shift()
  }
  assert.equal(document.querySelectorAll('[src],link[href],iframe').length, 0)
  assert.doesNotMatch(document.querySelector('style').textContent, /@import|url\(/i)
  assert.equal(document.scripts.length, 1)
  vm.runInNewContext(document.scripts[0].textContent, {
    document, fetch, location: { replace: path => redirects.push(path) },
  })
  await setImmediate()
  const form = document.querySelector('form')
  const submit = form.querySelector('button[type="submit"]')
  const fields = form.elements
  return { document, requests, redirects, form, submit, fields }
}

for (const initialized of [false, true]) {
  test(initialized ? 'AUTH-02 登录只提交账号和密码' : 'AUTH-01 初始化要求一次性初始化码', async t => {
    const { requests, redirects, fields, form, submit } = await openLogin(t,
      Response.json({ initialized }), Response.json({ ok: true }))
    assert.equal(requests[0].method, 'GET')
    assert.equal(requests[0].url, 'https://example.invalid/api/web-auth/status')
    assert.equal(requests[0].cache, 'no-store')
    assert.equal(form.hidden, false)
    assert.equal(form.method, 'post')
    assert.equal(fields.username.autocomplete, 'username')
    assert.equal(fields.password.autocomplete, initialized ? 'current-password' : 'new-password')
    assert.equal(fields.password.type, 'password')
    assert.equal(fields.setupCode.disabled, initialized)
    fields.username.value = username
    fields.password.value = password
    assert.equal(form.checkValidity(), initialized)
    fields.setupCode.value = 'test-code'
    submit.click()
    assert.equal(submit.disabled, true)
    form.requestSubmit()
    await setImmediate()
    assert.equal(requests.length, 2)
    assert.equal(requests[1].url, `https://example.invalid/api/web-auth/${initialized ? 'login' : 'setup'}`)
    assert.equal(requests[1].method, 'POST')
    assert.equal(requests[1].redirect, 'error')
    assert.equal(requests[1].mode, 'same-origin')
    assert.equal(requests[1].referrerPolicy, 'strict-origin')
    assert.equal(requests[1].headers.get('content-type'), 'application/json')
    assert.deepEqual(await requests[1].json(), initialized ? { username, password } : { username, password, setupCode: 'test-code' })
    assert.deepEqual(redirects, ['/'])
  })
}

test('AUTH-01 用户名去首尾空格，口令按 Unicode 码点检查，保留空格和非 BMP 字符', async t => {
  const { requests, fields, submit } = await openLogin(t, Response.json({ initialized: false }), Response.json({ ok: true }))
  fields.setupCode.value = 'test-code'
  fields.username.value = '  tester  '
  for (const size of [11, 129]) {
    fields.password.value = '𠮷'.repeat(size)
    submit.click()
    assert.equal(requests.length, 1)
  }
  fields.password.value = '𠮷'.repeat(128)
  submit.click()
  await setImmediate()
  assert.deepEqual(await requests[1].json(), { username, password: '𠮷'.repeat(128), setupCode: 'test-code' })
})

for (const initialized of [false, true]) {
  test(`AUTH-01 首注冲突不推断结果，重试读取状态后显示${initialized ? '登录' : '首注'}表单`, async t => {
    const { document, fields, form, requests, redirects, submit } = await openLogin(t,
      Response.json({ initialized: false }), Response.json({}, { status: 409 }), Response.json({ initialized }))
    fields.username.value = username
    fields.password.value = password
    fields.setupCode.value = 'test-code'
    submit.click()
    await setImmediate()
    const retry = document.querySelector('#retry')
    const alert = document.querySelector('[role="alert"]').textContent
    assert.doesNotMatch(alert, /已创建|已初始化|进入登录/)
    assert.match(alert, /重试.*状态/)
    assert.equal(form.hidden, true)
    assert.equal(retry.hidden, false)
    assert.equal(document.activeElement, retry)
    assert.equal(fields.password.value, '')
    assert.equal(fields.setupCode.value, '')
    assert.deepEqual(redirects, [])
    assert.equal(requests.length, 2)
    retry.click()
    await setImmediate()
    assert.equal(requests.length, 3)
    assert.equal(requests[2].method, 'GET')
    assert.equal(requests[2].url, 'https://example.invalid/api/web-auth/status')
    assert.equal(form.hidden, false)
    assert.equal(fields.setupCode.disabled, initialized)
    assert.equal(fields.password.autocomplete, initialized ? 'current-password' : 'new-password')
  })
}

test('AUTH-13 状态无效时不推断可初始化，只在主动重试后开放登录', async t => {
  const { document, requests, form, fields } = await openLogin(t, Response.json({}), Response.json({ initialized: true }))
  assert.equal(form.hidden, true)
  assert.ok(document.querySelector('[role="alert"]').textContent)
  assert.equal(requests.length, 1)
  const retry = [...document.querySelectorAll('button')].find(button => button.textContent.includes('重试'))
  retry.click()
  await setImmediate()
  assert.equal(requests.length, 2)
  assert.equal(form.hidden, false)
  assert.equal(fields.setupCode.disabled, true)
})

test('AUTH-01 初始化码仅空格时阻止提交，并聚焦初始化码', async t => {
  const { document, fields, requests, submit } = await openLogin(t, Response.json({ initialized: false }))
  fields.username.value = username
  fields.password.value = password
  fields.setupCode.value = '   '
  submit.click()
  assert.equal(requests.length, 1)
  assert.equal(document.activeElement, fields.setupCode)
})

test('AUTH-01 与账号规则一致，拒绝含未配对代理码的用户名或密码', async t => {
  const { fields, requests, submit } = await openLogin(t, Response.json({ initialized: false }))
  for (const invalid of ['username', 'password']) {
    fields.setupCode.value = 'test-code'
    fields.username.value = username
    fields.password.value = password
    fields[invalid].value += '\ud800'
    submit.click()
    assert.equal(requests.length, 1)
  }
})

for (const status of [200, 401, 429]) {
  test(`AUTH-02 登录未确认成功 (${status})：保留用户名，清空口令并允许重试`, async t => {
    const { document, fields, submit, redirects } = await openLogin(t,
      Response.json({ initialized: true }), Response.json({ error: '<img src=x>' }, { status }))
    fields.username.value = username
    fields.password.value = password
    submit.click()
    await setImmediate()
    assert.deepEqual(redirects, [])
    assert.ok(document.querySelector('[role="alert"]').textContent)
    assert.equal(document.querySelector('img'), null)
    assert.equal(fields.username.value, username)
    assert.equal(fields.password.value, '')
    assert.equal(submit.disabled, false)
  })
}
