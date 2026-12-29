import { check } from '../e2e/station.mjs'

// 两组均先完成新工位的首启说明，再操作设置，防止导航刚显示便被另一个对话框替换。
export async function openSettings(page, samePage) {
  const dismissed = { welcome: 0, account: 0, later: 0 }
  async function dismiss(kind, dialog, action) {
    samePage()
    await dialog.getByRole('button', { name: action }).click()
    await dialog.waitFor({ state: 'hidden' })
    dismissed[kind]++
  }
  const welcome = page.getByRole('dialog', { name: /^(预览版说明|Preview Notice)$/ })
  const account = page.getByRole('dialog', { name: /^(开始使用|Get started)$/ })
  const provider = page.getByRole('dialog', { name: /^(添加一个 API Key 开始使用|Add an API key to get started)$/ })
  await welcome.or(account).or(provider).first().waitFor({ timeout: 30 * 1000 })
  if (await welcome.isVisible()) await dismiss('welcome', welcome, /^(继续|Continue)$/)
  await account.or(provider).first().waitFor()
  if (await account.isVisible()) await dismiss('account', account, /^(关闭|Close)$/)
  else await dismiss('later', provider, /^(稍后配置|Configure later)$/)
  const menu = page.locator('button[aria-haspopup="menu"][data-signed-out]')
  const direct = page.getByRole('button', { name: /^(设置|Settings)$/ })
  samePage()
  await menu.or(direct).first().click()
  if (await menu.isVisible()) await page.getByRole('menuitem', { name: /^(设置|Settings)/ }).click()
  return dismissed
}

// 仅在 C 组隔离页面执行，沿用调用方的工位归属检查、同源路由和超时。
export async function verifySettings(page, credentials) {
  let phase = 'origin'
  let navigation
  let dismissed
  let directory
  try {
    const { origin, hostname, protocol, port } = new URL(page.url())
    check(protocol === 'http:' && hostname === '127.0.0.1' && Number(port) >= 9296 && Number(port) <= 9310, 'settings-origin')
    const samePage = () => check(new URL(page.url()).origin === origin, 'settings-origin')
    const endpoint = `${origin}/api/web-auth/settings`
    const network = { GET: 0, POST: 0 }
    const devtools = await page.context().newCDPSession(page)
    await devtools.send('Network.enable')
    devtools.on('Network.requestWillBeSent', ({ request }) => {
      if (request.url === endpoint && Object.hasOwn(network, request.method)) network[request.method]++
    })
    const response = method => page.waitForResponse(res => res.url() === endpoint && res.request().method() === method && res.frame() === page.mainFrame())
    const panel = page.locator('[role="dialog"][data-shortcut-modal="settings"]')
    const nav = panel.getByRole('navigation')
    const webAuth = nav.getByRole('button', { name: 'Web 认证', exact: true })
    async function checkNavigation() {
      navigation = {
        webAuth: await webAuth.count(),
        remote: await nav.getByRole('button', { name: /^(远程连接|remote connection)$/i }).count(),
        general: await nav.getByRole('button', { name: /^(通用设置|general)$/i }).count(),
      }
      check(navigation.webAuth === 1 && navigation.remote === 0 && navigation.general === 1, 'navigation-counts')
    }
    const section = panel.locator('section.dwa-section')
    const form = section.locator('form').filter({ has: page.locator('[name="autoTrust"]') })
    const toggle = form.getByRole('switch')
    const capacity = form.locator('[name="maxHosts"]')
    const password = form.locator('[name="currentPassword"]')
    const submit = form.getByRole('button', { name: '保存设置', exact: true })

    phase = 'launcher'
    dismissed = await openSettings(page, samePage)
    phase = 'navigation'
    await webAuth.waitFor()
    await checkNavigation()

    phase = 'initial'
    const [initial] = await Promise.all([
      response('GET'), webAuth.click(),
    ])
    const before = await initial.json()
    check(initial.status() === 200 && before.username === credentials.username && Boolean(before.currentId) &&
      before.autoTrust === false && before.trust.active === false && before.trust.hosts.length === 0, 'settings-initial')
    const original = before.maxHosts
    const changed = original === 1 ? 2 : original - 1
    const status = active => form.getByText(active ? /^正在运行，已登记/ : '当前已关闭。', { exact: true })
    await status(false).waitFor()
    check(!await toggle.isChecked() && await capacity.inputValue() === String(original), 'settings-controls')

    async function save(step, active, limit, field) {
      phase = `${step}-toggle`
      samePage()
      if (await toggle.isChecked() !== active) await form.locator('label.dwa-switch').click()
      check(await toggle.isChecked() === active, 'switch-unchanged')
      phase = `${step}-capacity`
      await capacity.fill(String(limit))
      samePage()
      phase = `${step}-password`
      await password.fill(credentials.password)
      phase = `${step}-submit`
      check(await form.evaluate(node => node.checkValidity()), 'invalid-form')
      const [write, read] = await Promise.all([
        response('POST').then(res => {
          phase = `${step}-readback`
          check(res.status() === 200, 'write-rejected')
          return res
        }), response('GET'), submit.click(),
      ])
      samePage()
      check((await write.json()).ok === true, 'settings-write')
      const keys = Object.keys(write.request().postDataJSON())
      check(keys.length === 2 && keys.includes('currentPassword') && keys.includes(field), 'settings-delta')
      const after = await read.json()
      check(read.status() === 200 && after.currentId === before.currentId && after.username === before.username &&
        after.sessionDays === before.sessionDays && after.autoTrust === active && after.maxHosts === limit &&
        after.trust.active === active && (active || after.trust.hosts.length === 0), 'settings-readback')
      phase = `${step}-notice`
      await section.getByRole('status').filter({ hasText: '设置已保存。' }).waitFor()
      phase = `${step}-state`
      await status(active).waitFor()
      phase = `${step}-controls`
      check(await toggle.isChecked() === active && await capacity.inputValue() === String(limit) &&
        await password.inputValue() === '' && !await section.getByRole('alert').isVisible(), 'settings-render')
    }

    await save('enable', true, original, 'autoTrust')
    await save('capacity', true, changed, 'maxHosts')
    await save('disable', false, changed, 'autoTrust')
    await save('restore', false, original, 'maxHosts')
    phase = 'network'
    check(network.GET === 5 && network.POST === 4, 'settings-requests')
    await devtools.detach()
    phase = 'close'
    await checkNavigation()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    samePage()
    phase = 'directory'
    const add = page.locator('button[aria-label="添加工作区"]')
    const triggers = await add.count()
    check(triggers === 1, 'directory-trigger')
    const requests = { list: 0, pick: 0 }
    const onRequest = request => {
      const path = new URL(request.url()).pathname
      if (path === '/api/directoryPicker/list') requests.list++
      if (path === '/api/directoryPicker/pick') requests.pick++
    }
    page.on('request', onRequest)
    try {
      const list = page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.origin === origin && url.pathname === '/api/directoryPicker/list' && response.request().method() === 'POST'
      })
      await add.click()
      const listing = await list
      const body = await listing.json()
      check(listing.status() === 200 && body?.type === 'server-response' && body.result?.ok === true &&
        typeof body.result.value?.path === 'string' && Array.isArray(body.result.value?.entries) &&
        Array.isArray(body.result.value?.crumbs), 'directory-list')
      const picker = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(打开|Open)$/ }) })
      await picker.waitFor()
      samePage()
      const cancel = picker.getByRole('button', { name: /^(取消|Cancel)$/ })
      check(await cancel.count() === 1, 'directory-browser')
      await cancel.click()
      await picker.waitFor({ state: 'hidden' })
      check(requests.list > 0 && requests.pick === 0, 'directory-requests')
      directory = { triggers, browser: true, list: requests.list, pick: requests.pick, cancelled: true }
    } finally {
      page.off('request', onRequest)
    }
    return { navigation, dismissed, network, directory, enabled: true, capacityChanged: true, disabled: true, restored: true, sameSession: true }
  } catch (error) {
    // Playwright 的原始诊断可能携带输入值或页面内容。
    const detail = error.fixture ?? (error.name === 'TimeoutError' ? 'timeout' : 'failed')
    const fixture = `settings-ui-${phase}-${detail}`
    throw Object.assign(new Error(fixture), { fixture, settings: { navigation, dismissed, phase, detail } })
  }
}
