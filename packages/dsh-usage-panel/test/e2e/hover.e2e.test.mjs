import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// 趋势弹层与账号卡之间存在视觉间隙,悬停移入必须跨过间隙;用真实浏览器验证真实 CSS 命中区域。
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.DSH_REAL_HOME) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = process.platform === 'win32'
    ? join(process.env.DSH_REAL_HOME, 'AppData', 'Local', 'ms-playwright')
    : join(process.env.DSH_REAL_HOME, '.cache', 'ms-playwright')
}
const { chromium } = await import('playwright')

const here = dirname(fileURLToPath(import.meta.url))
const visualHost = join(here, '..', 'visual-host.mjs')

function browserEnv() {
  const realHome = process.env.DSH_REAL_HOME
  return realHome ? { ...process.env, HOME: realHome, USERPROFILE: realHome } : { ...process.env }
}

let browser, page, host, hostUrl, pageErrors

before(async () => {
  host = spawn(process.execPath, [visualHost, '--port', '0', '--fixture', 'balance'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  host.stderr.on('data', (chunk) => process.stderr.write(chunk))
  hostUrl = await new Promise((resolve, reject) => {
    let buffer = ''
    host.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)
      if (match) resolve(match[0])
    })
    host.on('exit', (code) => reject(new Error('visual-host 提前退出: ' + code)))
  })
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL === 'chromium' ? 'chromium' : 'chrome',
    env: browserEnv(),
  })
  // 视口需容纳整页,避免 hover 自动滚动把位于卡片上方的弹层挤出视口
  page = await browser.newPage({ viewport: { width: 900, height: 2200 } })
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(hostUrl)
  await page.waitForFunction(() => window.__visualHostReady === true)
  await page.waitForSelector('.up-card')
})

after(async () => {
  await browser?.close()
  host?.kill()
})

test('余额多币种各自成图,标题按币种固定顺序', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await card.hover()
  const trend = card.locator('.up-trend')
  await trend.locator('.up-trend__chart').first().waitFor()
  await trend.waitFor({ state: 'visible' })
  const titles = await trend.locator('.up-trend__title').allTextContents()
  assert.deepEqual(titles, ['余额 CNY', '余额 USD'])
  assert.deepEqual(pageErrors, [])
})

async function assertBridge(index, expectedBelow) {
  const cards = page.locator('.up-card:has(.up-trend)')
  const card = cards.nth(index)
  // 先移出面板,确保上一张卡的弹层已收起,避免其遮挡下一张卡
  await page.mouse.move(1, 1)
  await card.hover()
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  const gapPoint = await page.evaluate((cardIndex) => {
    const list = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const card = list[cardIndex]
    const trend = card.querySelector('.up-trend')
    const cardBox = card.getBoundingClientRect()
    const trendBox = trend.getBoundingClientRect()
    const below = trendBox.top >= cardBox.bottom
    const visibleTop = Math.max(trendBox.top, 0)
    const visibleBottom = Math.min(trendBox.bottom, window.innerHeight)
    return {
      below,
      x: Math.round(cardBox.left + Math.min(24, cardBox.width / 2)),
      y: below ? (cardBox.bottom + trendBox.top) / 2 : (trendBox.bottom + cardBox.top) / 2,
      gap: below ? trendBox.top - cardBox.bottom : cardBox.top - trendBox.bottom,
      trendX: trendBox.left + trendBox.width / 2,
      trendY: visibleTop + Math.min(40, (visibleBottom - visibleTop) / 2),
    }
  }, index)
  assert.equal(gapPoint.below, expectedBelow, '弹层方向应与卡片位置对应')
  assert.ok(gapPoint.gap > 0, '卡片与弹层应有可见间隙')
  await page.mouse.move(gapPoint.x, gapPoint.y, { steps: 4 })
  const inGap = await page.evaluate((cardIndex) => {
    const list = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const card = list[cardIndex]
    const trend = card.querySelector('.up-trend')
    const style = getComputedStyle(trend)
    return {
      hovered: card.matches(':hover'),
      visibility: style.visibility,
      opacity: Number(style.opacity),
    }
  }, index)
  assert.equal(inGap.hovered, true, '指针位于间隙时应仍在卡片悬停范围内')
  assert.equal(inGap.visibility, 'visible', '指针位于间隙时弹层必须保持可见')
  assert.ok(inGap.opacity > 0, '指针位于间隙时弹层不应淡出')
  await page.mouse.move(gapPoint.trendX, gapPoint.trendY, { steps: 4 })
  await page.waitForTimeout(200)
  const onTrend = await page.evaluate((cardIndex) => {
    const list = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const trend = list[cardIndex].querySelector('.up-trend')
    const style = getComputedStyle(trend)
    return { visibility: style.visibility, opacity: Number(style.opacity), hovered: trend.matches(':hover') }
  }, index)
  assert.equal(onTrend.visibility, 'visible', '指针移入弹层后保持可见')
  assert.ok(onTrend.opacity > 0.9, '指针移入弹层后完全显示')
  assert.deepEqual(pageErrors, [])
}

test('默认向下弹层:指针跨过卡片与弹层间隙时弹层不消失,可移入并保持', async () => {
  assert.equal(await page.locator('.up-card:has(.up-trend)').count(), 2)
  await assertBridge(0, true)
})

test('末尾卡向上弹层:指针跨过卡片与弹层间隙时弹层不消失,可移入并保持', async () => {
  await assertBridge(1, false)
})
