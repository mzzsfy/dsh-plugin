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
  // 视口高度让首张卡向下、末张卡因下方余量不足而向上,两种方向都覆盖
  page = await browser.newPage({ viewport: { width: 900, height: 1000 } })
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

async function hoverReading(card) {
  await card.locator('.up-card__reading').hover()
}

async function waitTrendsHidden() {
  await page.waitForFunction(() => [...document.querySelectorAll('.up-trend')]
    .every((node) => getComputedStyle(node).visibility === 'hidden'), null, { timeout: 3000 })
}

async function resetHover() {
  await page.evaluate(() => { document.activeElement?.blur() })
  await page.mouse.move(1, 1)
  await waitTrendsHidden()
}

async function focusFirstGripByKeyboard() {
  await page.keyboard.press('Tab')
  let focusedGrip = false
  for (let index = 0; index < 80; index += 1) {
    focusedGrip = await page.evaluate(() => document.activeElement?.classList.contains('up-grip') === true)
    if (focusedGrip) break
    await page.keyboard.press('Tab')
  }
  assert.equal(focusedGrip, true, '应能 Tab 聚焦到账号手柄')
  const accountId = await page.evaluate(() => document.activeElement?.closest('.up-card')?.getAttribute('data-account-id'))
  assert.ok(accountId, '聚焦手柄应位于账号卡内')
  return page.locator('.up-card[data-account-id="' + accountId + '"]')
}

test('趋势弹层:仅悬停读数区触发,标题/操作区与拖拽手柄不触发,移入弹层可点击,离开后延迟隐藏', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  const trend = card.locator('.up-trend')
  const header = card.locator('.up-card__row').first()
  await resetHover()
  // 标题区与拖拽手柄悬停不触发
  await header.hover()
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'hidden')
  await card.locator('.up-btn').filter({ hasText: '刷新' }).first().hover()
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'hidden', '操作按钮悬停不应打开弹层')
  const handleBox = await card.locator('.up-grip').boundingBox()
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
  await page.waitForTimeout(80)
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'hidden')
  await page.mouse.down()
  try {
    assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'hidden', '手柄按下进入焦点不应打开弹层')
  } finally {
    await page.mouse.up()
  }
  // 读数区悬停才打开
  await hoverReading(card)
  await trend.waitFor({ state: 'visible' })
  // 移入弹层并点击时间范围;离开读数区后的延迟保证指针能到达弹层
  const ranges = trend.locator('.up-trend__ranges button')
  await ranges.nth(1).click()
  assert.equal(await ranges.nth(1).getAttribute('aria-pressed'), 'true')
  await ranges.nth(0).click()
  assert.equal(await ranges.nth(0).getAttribute('aria-pressed'), 'true')
  // 点击后焦点留在弹层会按既有的 focus-within 规则保持显示;先失焦以验证离开读数区的延迟隐藏
  await page.evaluate(() => { document.activeElement?.blur() })
  // 离开读数区到标题区,延迟窗口内仍可见,超时后隐藏
  await hoverReading(card)
  const headerBox = await header.boundingBox()
  await page.mouse.move(headerBox.x + 80, headerBox.y + headerBox.height / 2)
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'visible', '离开读数区后应延迟隐藏以便移入弹层')
  await trend.waitFor({ state: 'hidden', timeout: 2000 })
  await resetHover()
  assert.deepEqual(pageErrors, [])
})

test('趋势弹层:键盘 Tab 聚焦卡片控件仍可打开', async () => {
  await resetHover()
  const card = await focusFirstGripByKeyboard()
  assert.equal(await card.locator('.up-grip').evaluate((node) => node.matches(':focus-visible')), true)
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  let focusedTrend = false
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press('Tab')
    focusedTrend = await page.evaluate(() => document.activeElement?.closest('.up-trend') !== null)
    if (focusedTrend) break
  }
  assert.equal(focusedTrend, true, '键盘焦点应可进入已展开的弹层')
  await page.mouse.move(1, 1)
  await page.waitForTimeout(400)
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'visible', '焦点留在弹层内时保持可见')
  await resetHover()
  assert.deepEqual(pageErrors, [])
})

test('趋势弹层:从读数区右端经卡片外移入弹层仍可点击', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  const trend = card.locator('.up-trend')
  await resetHover()
  const points = await page.evaluate(() => {
    const target = [...document.querySelectorAll('.up-card')].find((node) => node.querySelector('.up-trend'))
    const reading = target.querySelector('.up-card__reading')
    const trendNode = target.querySelector('.up-trend')
    const cardBox = target.getBoundingClientRect()
    const readingBox = reading.getBoundingClientRect()
    const trendBox = trendNode.getBoundingClientRect()
    return {
      readingRight: [readingBox.right - 24, readingBox.top + readingBox.height / 2],
      outside: [cardBox.right - 24, cardBox.bottom + 24],
      popover: [trendBox.left + trendBox.width - 24, trendBox.top + 24],
      cardWidth: cardBox.width,
      popoverWidth: trendBox.width,
    }
  })
  assert.ok(points.cardWidth > points.popoverWidth, '卡片宽度须大于弹层宽度以覆盖右端绕行路径')
  await page.mouse.move(points.readingRight[0], points.readingRight[1])
  await trend.waitFor({ state: 'visible' })
  await page.mouse.move(points.outside[0], points.outside[1])
  await page.mouse.move(points.popover[0], points.popover[1])
  const ranges = trend.locator('.up-trend__ranges button')
  await ranges.nth(1).click()
  assert.equal(await ranges.nth(1).getAttribute('aria-pressed'), 'true')
  await ranges.nth(0).click()
  await resetHover()
  assert.deepEqual(pageErrors, [])
})

test('趋势弹层:键盘聚焦手柄开始拖动时隐藏', async () => {
  await resetHover()
  const card = await focusFirstGripByKeyboard()
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  const grip = card.locator('.up-grip')
  await grip.evaluate((node) => {
    node.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }))
  })
  await trend.waitFor({ state: 'hidden', timeout: 1000 })
  assert.equal(await card.evaluate((node) => node.classList.contains('up-card--dragging')), true)
  await hoverReading(card)
  assert.equal(await trend.evaluate((node) => getComputedStyle(node).visibility), 'hidden', '拖动期间经过读数区不应打开弹层')
  await grip.evaluate((node) => {
    node.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: new DataTransfer() }))
  })
  await trend.waitFor({ state: 'visible', timeout: 1000 })
  await resetHover()
  assert.deepEqual(pageErrors, [])
})

test('余额多币种各自成图,标题按币种固定顺序', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await hoverReading(card)
  const trend = card.locator('.up-trend')
  await trend.locator('.up-trend__chart').first().waitFor()
  await trend.waitFor({ state: 'visible' })
  const titles = await trend.locator('.up-trend__title').allTextContents()
  assert.deepEqual(titles, ['余额 CNY', '余额 USD'])
  assert.deepEqual(await card.locator('.up-reading .up-row__label').allTextContents(), ['CNY', 'USD'])
  assert.deepEqual(
    await page.locator('.up-card').nth(1).locator('.up-reading .up-row__label').allTextContents(),
    ['CNY', 'USD'],
  )
  assert.equal((await card.locator('.up-forecast').textContent()).includes('JPY'), false)
  const overviewBalance = await page.locator('.up-stat').filter({ hasText: '余额合计' })
    .locator('.up-stat__value').textContent()
  assert.equal(overviewBalance.includes('JPY'), false, '总览不显示零余额币种')
  assert.match(overviewBalance, /¥8764\.60/)
  assert.match(overviewBalance, /\$12\.51/)
  assert.deepEqual(pageErrors, [])
})

test('BAL-01 余额估算依据在窄卡片内可见，不撑破预测行', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  const line = card.locator('.up-forecast')
  await resetHover()
  await line.evaluate(node => { node.style.width = '200px' })
  try {
    const notes = await line.locator('.up-forecast__item').allTextContents()
    assert.match(notes[0], /CNY 观测 .*按累计下降估算.*日均消耗 ¥3\.60/)
    assert.match(notes[1], /USD 观测 .*余额无变化/)
    assert.equal(await line.evaluate(node => node.scrollWidth <= node.clientWidth), true)
  } finally {
    await line.evaluate(node => { node.style.width = '' })
  }
})

async function assertBridge(index, expectedBelow) {
  const cards = page.locator('.up-card:has(.up-trend)')
  const card = cards.nth(index)
  // 先移出面板,确保上一张卡的弹层已收起,避免其遮挡下一张卡
  await resetHover()
  await hoverReading(card)
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  await trend.evaluate(async (node) => {
    await Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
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
      top: trendBox.top,
      bottom: trendBox.bottom,
      viewportHeight: window.innerHeight,
      scrollable: (() => {
        const scroll = trend.querySelector('.up-trend__scroll')
        return scroll !== null && scroll.scrollHeight > scroll.clientHeight + 1
      })(),
      x: Math.round(cardBox.left + Math.min(24, cardBox.width / 2)),
      y: below ? (cardBox.bottom + trendBox.top) / 2 : (trendBox.bottom + cardBox.top) / 2,
      gap: below ? trendBox.top - cardBox.bottom : cardBox.top - trendBox.bottom,
      trendX: trendBox.left + trendBox.width / 2,
      trendY: visibleTop + Math.min(40, (visibleBottom - visibleTop) / 2),
    }
  }, index)
  assert.equal(gapPoint.below, expectedBelow, '弹层方向应与卡片位置对应')
  assert.ok(gapPoint.top >= -1, '弹层顶部不应被视口裁切')
  assert.ok(gapPoint.bottom <= gapPoint.viewportHeight + 1, '弹层底部不应被视口裁切')
  if (!expectedBelow) assert.equal(gapPoint.scrollable, true, '空间不足时弹层应内部滚动')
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
  await resetHover()
  try {
    await page.evaluate(() => {
      const root = document.getElementById('root')
      root.style.overflowY = 'auto'
      root.style.height = '420px'
      root.style.marginTop = '96px'
      const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
      cards[cards.length - 1].scrollIntoView({ block: 'end' })
    })
    await assertBridge(1, false)
  } finally {
    await page.evaluate(() => {
      const root = document.getElementById('root')
      root.style.overflowY = ''
      root.style.height = ''
      root.style.marginTop = ''
      root.scrollTop = 0
    })
    await resetHover()
  }
})

test('趋势图时间范围:默认 24 小时,切换 7 天后重绘更长的历史', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await resetHover()
  await hoverReading(card)
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  const buttons = trend.locator('.up-trend__ranges button')
  assert.deepEqual(await buttons.allTextContents(), ['24 小时', '7 天', '30 天'])
  assert.equal(await buttons.nth(0).getAttribute('aria-pressed'), 'true')
  const before = await trend.locator('.up-trend__chart').first().locator('polyline').getAttribute('points')
  const beforeCount = before.trim().split(/\s+/).length
  assert.ok(beforeCount > 100, '默认 24 小时范围保留全部 10 分钟原始点')
  await buttons.nth(1).click()
  assert.equal(await buttons.nth(1).getAttribute('aria-pressed'), 'true')
  await page.waitForFunction(({ index, minimum }) => {
    const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const line = cards[index].querySelector('.up-trend__chart polyline')
    return line !== null && line.getAttribute('points').trim().split(/\s+/).length > minimum
  }, { index: 0, minimum: beforeCount })
  const after = await trend.locator('.up-trend__chart').first().locator('polyline').getAttribute('points')
  const afterCount = after.trim().split(/\s+/).length
  assert.ok(afterCount > beforeCount, '切换长范围后应绘制更多采样点')
  assert.ok(afterCount > beforeCount + 100, '长范围包含 24 小时外的小时点')
  const xs = after.trim().split(/\s+/).map((pair) => Number(pair.split(',')[0]))
  // 7 天范围只比 24 小时范围多出更早的小时点,故点数差即 24 小时原始段起点索引。
  const rawStart = afterCount - beforeCount
  const boundaryRatio = (xs[rawStart] - xs[0]) / (xs[xs.length - 1] - xs[0])
  assert.ok(boundaryRatio > 0.8, '7 天图按真实时间铺开，24 小时原始段起点约位于 6/7 处')
  const rawWidthRatio = (xs[xs.length - 1] - xs[rawStart]) / (xs[xs.length - 1] - xs[0])
  assert.ok(rawWidthRatio > 0.1 && rawWidthRatio < 0.2, '24 小时原始段约占 7 天时间轴 1/7 宽度')
  await buttons.nth(0).click()
  assert.deepEqual(pageErrors, [])
})

test('趋势图键盘浏览:聚焦后显示采样点提示,方向键切换前一点', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await resetHover()
  await hoverReading(card)
  const chart = card.locator('.up-trend .up-chart').first()
  await chart.waitFor({ state: 'visible' })
  assert.equal(await chart.getAttribute('tabindex'), '0')
  await chart.focus()
  const tip = chart.locator('.up-chart__tip')
  await tip.waitFor({ state: 'visible' })
  const firstTip = await tip.textContent()
  assert.match(firstTip, /较前值/)
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(({ index, previous }) => {
    const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const node = cards[index].querySelector('.up-chart__tip')
    return node !== null && node.textContent !== previous
  }, { index: 0, previous: firstTip })
  assert.notEqual(await tip.textContent(), firstTip)
  assert.deepEqual(pageErrors, [])
})

test('趋势图变化量视图:悬停提示采样间隔,差值不按间隔归一', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await resetHover()
  await hoverReading(card)
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  const modes = trend.locator('.up-trend__modes button')
  assert.equal(await modes.nth(1).getAttribute('title'), '变化量为相邻采样点差值,不按采样间隔归一')
  await modes.nth(1).click()
  const chart = trend.locator('.up-chart').first()
  await chart.focus()
  const tip = chart.locator('.up-chart__tip')
  await tip.waitFor({ state: 'visible' })
  assert.match(await tip.textContent(), /采样间隔 10 分钟/)
  await trend.locator('.up-trend__ranges button').nth(1).click()
  await page.waitForFunction(({ index }) => {
    const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    return cards[index].querySelectorAll('.up-chart__bar').length > 200
  }, { index: 0 })
  await chart.focus()
  await page.keyboard.press('Home')
  await page.waitForFunction(({ index }) => {
    const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
    const node = cards[index].querySelector('.up-chart__tip')
    return node !== null && node.textContent.includes('采样间隔 1 小时')
  }, { index: 0 })
  await modes.nth(0).click()
  assert.deepEqual(pageErrors, [])
})

test('趋势弹层:受滚动容器裁剪时仍停留在容器可见区内', async () => {
  await resetHover()
  try {
    await page.evaluate(() => {
      const root = document.getElementById('root')
      root.style.overflowY = 'auto'
      root.style.height = '420px'
      root.style.marginTop = '96px'
      const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
      cards[cards.length - 1].scrollIntoView({ block: 'end' })
    })
    const card = page.locator('.up-card:has(.up-trend)').last()
    await hoverReading(card)
    const trend = card.locator('.up-trend')
    await trend.waitFor({ state: 'visible' })
    const geometry = await page.evaluate(() => {
      const root = document.getElementById('root')
      const cards = [...document.querySelectorAll('.up-card')].filter((node) => node.querySelector('.up-trend'))
      const card = cards[cards.length - 1]
      const trend = card.querySelector('.up-trend')
      const rootBox = root.getBoundingClientRect()
      const trendBox = trend.getBoundingClientRect()
      const rangesBox = trend.querySelector('.up-trend__ranges').getBoundingClientRect()
      const headBox = trend.querySelector('.up-trend__head').getBoundingClientRect()
      const scroll = trend.querySelector('.up-trend__scroll')
      return {
        placement: card.getAttribute('data-trend-placement'),
        rootTop: rootBox.top,
        rootBottom: rootBox.bottom,
        trendTop: trendBox.top,
        trendBottom: trendBox.bottom,
        rangesTop: rangesBox.top,
        rangesBottom: rangesBox.bottom,
        headTop: headBox.top,
        headBottom: headBox.bottom,
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
      }
    })
    assert.equal(geometry.placement, 'up', '底部账号卡的弹层应向上展开')
    assert.ok(geometry.rangesTop >= geometry.rootTop - 1, '弹层范围行应位于滚动容器可见区内')
    assert.ok(geometry.rangesBottom <= geometry.rootBottom + 1, '弹层范围行底部不应越过滚动容器')
    assert.ok(geometry.headTop >= geometry.rootTop - 1, '首个图表标题行不应被滚动容器顶部裁掉')
    assert.ok(geometry.headBottom <= geometry.rootBottom + 1, '首个图表标题行底部不应越过滚动容器')
    assert.ok(geometry.headBottom <= geometry.trendBottom + 1, '首个图表标题行应位于弹层可见高度内')
    assert.ok(geometry.trendTop >= geometry.rootTop - 1, '弹层顶部不应超出滚动容器')
    assert.ok(geometry.trendBottom <= geometry.rootBottom + 1, '弹层底部不应超出滚动容器')
    assert.equal(geometry.scrollTop, 0, '弹层初始应显示顶部内容')
    assert.ok(geometry.scrollHeight > geometry.clientHeight + 1, '空间不足时弹层内部应可滚动')
    assert.deepEqual(pageErrors, [])
  } finally {
    await page.evaluate(() => {
      const root = document.getElementById('root')
      root.style.overflowY = ''
      root.style.height = ''
      root.style.marginTop = ''
      root.scrollTop = 0
    })
    await resetHover()
  }
})

test('趋势图标注通知阈值,阈值落在纵轴范围内时绘制虚线', async () => {
  const card = page.locator('.up-card:has(.up-trend)').first()
  await page.mouse.move(1, 1)
  await hoverReading(card)
  const trend = card.locator('.up-trend')
  await trend.waitFor({ state: 'visible' })
  const stat = trend.locator('.up-trend__threshold').first()
  await stat.waitFor({ state: 'visible' })
  assert.equal(await stat.textContent(), '阈值 ¥6578')
  const chart = trend.locator('.up-trend__chart').first()
  await chart.locator('.up-chart__threshold-label').waitFor({ state: 'visible' })
  assert.equal(await chart.locator('.up-chart__threshold-label').textContent(), '阈值 ¥6578')
  const secondChart = trend.locator('.up-trend__chart').nth(1)
  const outOfRange = secondChart.locator('.up-trend__threshold')
  assert.equal(await outOfRange.getAttribute('title'), '阈值不在当前纵轴范围内')
  assert.equal(await secondChart.locator('.up-chart__threshold-label').count(), 0)
  await trend.locator('.up-trend__head button', { hasText: '详情' }).first().click()
  const dialog = page.locator('.up-dialog')
  await dialog.waitFor({ state: 'visible' })
  await dialog.locator('.up-chart__threshold-label').waitFor({ state: 'visible' })
  assert.equal(await dialog.locator('.up-chart__threshold-label').textContent(), '阈值 ¥6578')
  assert.match(await dialog.locator('.up-dialog__summary').textContent(), /变化率/)
  assert.deepEqual(pageErrors, [])
})
