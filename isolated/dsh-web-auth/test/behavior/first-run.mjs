import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from '../e2e/password.mjs'
import { check, withStation } from '../e2e/station.mjs'
import { verifySettings } from './settings.mjs'

// 从首页开始，管理员初始化也通过浏览器完成，不借助 HTTP 测试夹具设置登录态。
const result = {}
let phase = 'station'
try {
  await withStation({ mode: 'C', hostDir: process.argv[2] }, async station => {
    const { base, version, owns, env, setupCode, deadline } = station
    result.version = version
    phase = 'ready'
    const status = `${base}/api/web-auth/status`
    while (true) {
      check(owns() && Date.now() < deadline, 'unavailable')
      const res = await fetch(status, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      if (res.status === 200 && (await res.json()).initialized === false) break
      await delay(250)
    }
    phase = 'browser'
    const browser = await launch(env)
    try {
      const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
      context.setDefaultTimeout(12000)
      const wsBase = base.replace('http:', 'ws:')
      await context.route('**/*', route => owns() && new URL(route.request().url()).origin === base ? route.continue() : route.abort())
      await context.routeWebSocket(url => !owns() || url.origin !== wsBase, route => route.close())
      const page = await context.newPage()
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
      await page.locator('button[type=submit]').click()
      await page.waitForURL(`${base}/`, { waitUntil: 'domcontentloaded' })
      phase = 'settings'
      result.settings = await verifySettings(page, credentials)
    } finally { await browser.close() }
  })
  result.ok = true
} catch (error) {
  result.ok = false
  if (error.settings) result.settings = error.settings
  result.failure = error.fixture ?? phase
  process.exitCode = 1
}
console.log(JSON.stringify(result))
