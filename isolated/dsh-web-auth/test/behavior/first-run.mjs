import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { check, withStation } from '../e2e/station.mjs'
import { verifySettings } from './settings.mjs'

// 从首页开始，管理员初始化也通过浏览器完成，不借助 HTTP 测试夹具设置登录态。
export async function firstRun({ hostDir, launch, runStation = withStation, checkSettings = verifySettings }) {
  const result = {}
  let phase = 'station'

  async function visit({ base, version, owns, env, setupCode, deadline, signal }) {
    result.version = version
    phase = 'ready'
    const status = `${base}/api/web-auth/status`
    while (true) {
      signal.throwIfAborted()
      const remaining = deadline - Date.now()
      check(owns() && remaining > 0, 'unavailable')
      const timeout = AbortSignal.timeout(Math.min(5 * 1000, remaining))
      const res = await fetch(status, { redirect: 'manual', signal: AbortSignal.any([signal, timeout]) })
      const ready = res.status === 200 && (await res.json()).initialized === false
      check(Date.now() < deadline && owns(), 'unavailable')
      if (ready) break
      await delay(Math.min(250, deadline - Date.now()), undefined, { signal })
    }
    signal.throwIfAborted()
    phase = 'browser'
    const browser = await launch(env, signal)
    let settings
    let closing
    let routing = true
    const active = () => routing && !signal.aborted && owns()
    // 事件回调只触发关闭，finally 等待同一次关闭并上报异常。
    const stop = () => { closing = browser.close(); void closing.catch(() => {}) }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
      context.setDefaultTimeout(12000)
      const wsBase = base.replace('http:', 'ws:')
      await context.route('**/*', route => active() && new URL(route.request().url()).origin === base ? route.continue() : route.abort())
      await context.routeWebSocket(url => !active() || url.origin !== wsBase, route => route.close())
      const page = await context.newPage()
      signal.throwIfAborted()
      phase = 'first-visit'
      await page.goto(base, { waitUntil: 'domcontentloaded' })
      await page.locator('input[name=setupCode]').waitFor()
      result.mobile = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      check(result.mobile && page.url() === `${base}/login`, 'login-layout')
      phase = 'setup'
      const credentials = { username: 'fixture', password: randomBytes(24).toString('base64url') }
      await page.locator('input[name=username]').fill(credentials.username)
      await page.locator('input[name=password]').fill(credentials.password)
      await page.locator('input[name=setupCode]').fill(setupCode)
      await page.setViewportSize({ width: 1366, height: 880 })
      signal.throwIfAborted()
      await page.locator('button[type=submit]').click()
      await page.waitForURL(`${base}/`, { waitUntil: 'domcontentloaded' })
      signal.throwIfAborted()
      phase = 'settings'
      settings = await checkSettings(page, credentials)
    } finally {
      routing = false
      signal.removeEventListener('abort', stop)
      await (closing ?? browser.close())
    }
    signal.throwIfAborted()
    return { signal, settings }
  }

  try {
    const { signal, settings } = await runStation({ mode: 'C', hostDir }, visit)
    signal.throwIfAborted()
    result.settings = settings
    result.ok = true
  } catch (error) {
    result.ok = false
    if (error.settings) result.settings = error.settings
    result.failure = error.fixture ?? phase
  }
  return result
}

if (import.meta.main) {
  const { launch } = await import('../e2e/password.mjs')
  const result = await firstRun({ hostDir: process.argv[2], launch })
  if (!result.ok) process.exitCode = 1
  console.log(JSON.stringify(result))
}
