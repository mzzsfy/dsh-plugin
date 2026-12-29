import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from '../e2e/password.mjs'
import { check, withStation } from '../e2e/station.mjs'

const result = { case: 'AUTH-16', mode: 'B' }
let phase = 'station'
const timeout = 20 * 1000

async function verify(station) {
  const { base, owns, env, nativeToken, deadline, signal } = station
  result.version = station.version
  result.port = station.port
  phase = 'publication'
  while (!nativeToken()) {
    check(owns() && Date.now() < deadline, 'publication')
    await delay(250, undefined, { signal })
  }
  phase = 'browser'
  const browser = await launch(env)
  const close = () => { void browser.close().catch(() => {}) }
  signal.addEventListener('abort', close, { once: true })
  try {
    result.browser = browser.version()
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' })
    context.setDefaultTimeout(timeout)
    const wsOrigin = base.replace('http:', 'ws:')
    await context.routeWebSocket(url => !owns() || url.origin !== wsOrigin, route => route.close())
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (!owns() || url.origin !== base || url.searchParams.has('token') ||
          url.pathname.startsWith('/pairing/') || url.pathname === '/api/remoteConnection/loginUrl') return route.abort()
      return route.continue()
    })
    phase = 'native-login'
    check(owns() && !signal.aborted && (await context.cookies()).length === 0, 'fresh')
    // 只在此空上下文中兑换本轮官方入口，不把带凭据的地址交给页面或浏览历史。
    const options = { maxRedirects: 0, timeout, headers: { origin: base, referer: `${base}/` } }
    const entry = await context.request.get(`${base}/`, { ...options, params: { token: nativeToken() } })
    result.exchange = entry.status()
    check(entry.status() === 303 && owns(), 'exchange')
    phase = 'inventory'
    const method = 'pluginInventory/list'
    const rpcId = randomUUID()
    const response = await context.request.post(`${base}/api/${method}`, { ...options,
      data: { type: 'client-request', method, rpcId, payload: { args: {} } } })
    const rpc = await response.json()
    const rows = rpc?.result?.value?.entries
    check(response.ok() && rpc.rpcId === rpcId && rpc.result?.ok && Array.isArray(rows), 'inventory')
    const active = name => rows.some(row => row.moduleName === name && row.fiberPhase === 'active')
    result.remote = active('@deepseek-ai/dsh-client-remote-connection')
    result.deviceHub = active('@deepseek-ai/dsh-device-hub')
    result.candidate = active('@mzzsfy/dsh-web-auth')
    check(result.remote && result.deviceHub && !result.candidate, 'inventory')
    phase = 'launcher'
    const page = await context.newPage()
    const samePage = () => check(owns() && new URL(page.url()).origin === base, 'origin')
    await page.goto(base, { waitUntil: 'domcontentloaded' })
    for (const [name, action] of [
      [/^(预览版说明|Preview Notice)$/, /^(继续|Continue)$/],
      [/^(开始使用|Get started)$/, /^(关闭|Close)$/],
      [/^(添加一个 API Key 开始使用|Add an API key to get started)$/, /^(稍后配置|Configure later)$/],
    ]) {
      const modal = page.getByRole('dialog', { name })
      await page.addLocatorHandler(modal, async () => {
        samePage()
        await modal.getByRole('button', { name: action }).click()
      }, { times: 1 })
    }
    const menu = page.locator('button[aria-haspopup="menu"][data-signed-out]')
    const direct = page.getByRole('button', { name: /^(设置|Settings)$/ })
    samePage()
    await menu.or(direct).first().click()
    if (await menu.isVisible()) {
      phase = 'menu'
      await page.getByRole('menuitem', { name: /^(设置|Settings)/ }).click()
    }
    // 只核对导航，不打开远程面板：进入面板会自动请求私密登录链接。
    phase = 'navigation'
    const navigation = page.locator('[role="dialog"][data-shortcut-modal="settings"]').getByRole('navigation')
    const remote = navigation.getByRole('button', { name: /^(远程连接|Remote connection)$/ })
    await remote.waitFor({ state: 'visible' })
    samePage()
    result.label = await navigation.getByRole('button', { name: '远程连接', exact: true }).isVisible() ? '远程连接' : 'Remote connection'
    result.remoteButtons = await remote.count()
    result.authButtons = await navigation.getByRole('button', { name: 'Web 认证', exact: true, includeHidden: true }).count()
    check(result.remoteButtons === 1 && await remote.isEnabled() && result.authButtons === 0, 'navigation')
  } finally {
    signal.removeEventListener('abort', close)
    await browser.close()
  }
}

try {
  await withStation({ mode: 'B', hostDir: process.argv[2] }, verify)
  result.cleanup = 'ok'
  result.ok = true
} catch {
  result.failure = phase
  result.ok = false
  process.exitCode = 1
}
console.log(JSON.stringify(result))
