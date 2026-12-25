import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

async function ready() {
  await page.waitForFunction(() => window.__visualHostReady === true, null, { timeout: 10000 })
  await page.locator('.up-card[data-account-id]').first().waitFor({ state: 'visible', timeout: 5000 })
}

async function order() {
  return page.locator('.up-card[data-account-id]').evaluateAll((nodes) => nodes.map((node) => node.dataset.accountId))
}

async function waitForOrder(expected) {
  await page.waitForFunction((ids) => {
    const cards = [...document.querySelectorAll('.up-card[data-account-id]')]
    return cards.map((card) => card.dataset.accountId).join(',') === ids.join(',')
  }, expected, { timeout: 5000 })
  assert.deepEqual(await order(), expected)
}

async function resetOrder(ids) {
  await page.evaluate(async (ids) => {
    const res = await fetch('/api/usage-panel/accounts')
    const data = await res.json()
    const byId = new Map(data.accounts.map((account) => [account.id, account]))
    await fetch('/api/usage-panel/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accounts: ids.map((id) => byId.get(id)), revision: data.revision }),
    })
  }, ids)
  await page.reload()
  await ready()
}

async function dragTo(handle, target, position) {
  const sourceBox = await handle.boundingBox()
  const targetBox = await target.boundingBox()
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(sourceBox.x + sourceBox.width / 2 + 20, sourceBox.y + sourceBox.height / 2 + 20, { steps: 5 })
  await page.mouse.move(targetBox.x + position.x, targetBox.y + position.y, { steps: 10 })
  await page.mouse.up()
}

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
  page = await browser.newPage({ viewport: { width: 900, height: 1600 } })
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(hostUrl)
  await ready()
})

after(async () => {
  await browser?.close()
  host?.kill()
})

test('拖动排序: 拖到目标上半区插到其前并持久化新顺序', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  let posted = null
  const onRequest = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/usage-panel/accounts') {
      try { posted = JSON.parse(request.postData() || 'null') } catch { posted = null }
    }
  }
  page.on('request', onRequest)
  // When 拖第二个账号的手柄到第一张卡上半区
  const handle = page.locator('[data-account-id="acct-b2"] .up-grip')
  await handle.waitFor({ state: 'visible', timeout: 5000 })
  try {
    await dragTo(handle, page.locator('[data-account-id="acct-b"]'), { x: 24, y: 12 })
    // Then 界面顺序改变, 提交数组同序, 且刷新后从服务端读回同一顺序
    await waitForOrder(['acct-b2', 'acct-b'])
    assert.deepEqual(posted.accounts.map((account) => account.id), ['acct-b2', 'acct-b'])
    await page.reload()
    await ready()
    await waitForOrder(['acct-b2', 'acct-b'])
    assert.deepEqual(pageErrors, [])
  } finally {
    page.off('request', onRequest)
  }
})

test('键盘排序: 方向键与相邻位交换, 首位上移不提交保存', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  const handle = page.locator('[data-account-id="acct-b"] .up-grip')
  // When 聚焦第一张卡手柄并按向下方向键
  await handle.focus()
  assert.equal(await handle.evaluate((node) => node.getAttribute('draggable')), 'true')
  await page.keyboard.press('ArrowDown')
  // Then 与下一位交换并保存
  await waitForOrder(['acct-b2', 'acct-b'])
  // When 聚焦已在第二位的账号手柄并按向上方向键
  await page.locator('[data-account-id="acct-b"] .up-grip').focus()
  await page.keyboard.press('ArrowUp')
  // Then 回到首位
  await waitForOrder(['acct-b', 'acct-b2'])
  // When 首位账号手柄按向上方向键
  let saves = 0
  const onRequest = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/usage-panel/accounts') saves += 1
  }
  page.on('request', onRequest)
  try {
    await page.locator('[data-account-id="acct-b"] .up-grip').focus()
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(300)
    // Then 仍为原顺序且不提交保存
    assert.deepEqual(await order(), ['acct-b', 'acct-b2'])
    assert.equal(saves, 0)
  } finally {
    page.off('request', onRequest)
  }
  assert.deepEqual(pageErrors, [])
})

test('拖动排序: 拖到目标下半区插到其后', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  // When 拖第一张卡的手柄到第二张卡下半区
  const handle = page.locator('[data-account-id="acct-b"] .up-grip')
  const target = page.locator('[data-account-id="acct-b2"]')
  const box = await target.boundingBox()
  await dragTo(handle, target, { x: 24, y: box.height - 12 })
  // Then 插到其后并保存
  await waitForOrder(['acct-b2', 'acct-b'])
  assert.deepEqual(pageErrors, [])
})

test('拖动排序: 拖到目标上半区仍为原顺序时不提交保存', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  await page.evaluate(() => {
    window.__dragStarts = 0
    document.addEventListener('dragstart', () => { window.__dragStarts += 1 }, { capture: true })
  })
  let saves = 0
  const onRequest = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/usage-panel/accounts') saves += 1
  }
  page.on('request', onRequest)
  try {
    // When 把第一张卡拖到第二张卡上半区(插入位置仍在原位)
    await dragTo(page.locator('[data-account-id="acct-b"] .up-grip'), page.locator('[data-account-id="acct-b2"]'), { x: 24, y: 12 })
    await page.waitForTimeout(300)
    // Then 顺序不变且没有保存请求
    assert.deepEqual(await order(), ['acct-b', 'acct-b2'])
    assert.equal(saves, 0)
    assert.equal(await page.evaluate(() => window.__dragStarts), 1, '拖拽事件确实发生')
  } finally {
    page.off('request', onRequest)
  }
})

test('排序冲突: revision 过期返回 409 后重拉权威顺序', async () => {
  // Given 界面顺序为 A、B, 页面外另一次保存把服务端改为 B、A、C 并推进 revision
  await resetOrder(['acct-b', 'acct-b2'])
  await page.evaluate(async () => {
    const res = await fetch('/api/usage-panel/accounts')
    const data = await res.json()
    const byId = new Map(data.accounts.map((account) => [account.id, account]))
    const third = { ...byId.get('acct-b2'), id: 'acct-c', name: '账号C' }
    await fetch('/api/usage-panel/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accounts: [byId.get('acct-b2'), byId.get('acct-b'), third],
        revision: data.revision,
      }),
    })
  })
  assert.deepEqual(await order(), ['acct-b', 'acct-b2'])
  // When 界面仍按旧 revision 拖动 A 到 B 之后(本地期望 B、A)
  const handle = page.locator('[data-account-id="acct-b"] .up-grip')
  const target = page.locator('[data-account-id="acct-b2"]')
  const box = await target.boundingBox()
  await dragTo(handle, target, { x: 24, y: box.height - 12 })
  // Then 提交被 409 拒绝, 重拉后显示服务端权威顺序 B、A、C
  await waitForOrder(['acct-b2', 'acct-b', 'acct-c'])
  assert.deepEqual(pageErrors, [])
})

test('编辑账号: 保存后账号保持原位不移动到末尾', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  let posted = null
  const onRequest = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/usage-panel/accounts') {
      try { posted = JSON.parse(request.postData() || 'null') } catch { posted = null }
    }
  }
  page.on('request', onRequest)
  // When 编辑首个账号并保存(旧实现会把该账号挪到末尾)
  await page.locator('[data-account-id="acct-b"]').getByRole('button', { name: '编辑' }).click()
  const form = page.locator('.up-form:not(.up-form--nested)')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('.up-field', { hasText: '账号名称' }).locator('input').fill('改名主号')
  await form.locator('.up-field', { hasText: 'API Key' }).locator('input').fill('sk-test')
  await form.getByRole('button', { name: '保存' }).click()
  // Then 名称更新, 顺序保持不变
  await page.locator('[data-account-id="acct-b"] .up-card__name', { hasText: '改名主号' }).waitFor({ state: 'visible', timeout: 5000 })
  await waitForOrder(['acct-b', 'acct-b2'])
  assert.deepEqual(posted.accounts.map((account) => account.id), ['acct-b', 'acct-b2'])
  page.off('request', onRequest)
  assert.deepEqual(pageErrors, [])
})

test('新增账号: 保存后追加到末尾', async () => {
  // Given 顺序为 DeepSeek 官方、DeepSeek 备用
  await resetOrder(['acct-b', 'acct-b2'])
  // When 新建账号并保存
  await page.getByRole('button', { name: '添加账号' }).click()
  const form = page.locator('.up-form:not(.up-form--nested)')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('.up-field', { hasText: '账号名称' }).locator('input').fill('新增账号')
  await form.locator('.up-field', { hasText: 'API Key' }).locator('input').fill('sk-new')
  await form.getByRole('button', { name: '添加' }).click()
  // Then 新账号排在末尾, 原有两个账号顺序不变
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.up-card[data-account-id]')]
    return cards.length === 3
      && cards[0].dataset.accountId === 'acct-b'
      && cards[1].dataset.accountId === 'acct-b2'
      && cards[2].querySelector('.up-card__name')?.textContent === '新增账号'
  }, null, { timeout: 5000 })
  assert.deepEqual(pageErrors, [])
})

test('单账号: 只有一张卡时不渲染拖拽手柄', async () => {
  // Given 仅保留一个账号
  await resetOrder(['acct-b'])
  // Then 卡片可见但无拖拽手柄
  assert.equal(await page.locator('.up-card[data-account-id]').count(), 1)
  assert.equal(await page.locator('.up-grip').count(), 0)
  assert.deepEqual(pageErrors, [])
})
