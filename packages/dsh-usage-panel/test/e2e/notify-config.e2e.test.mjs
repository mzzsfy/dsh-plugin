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

before(async () => {
  host = spawn(process.execPath, [visualHost, '--port', '0', '--fixture', 'quota'], {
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
  page = await browser.newPage({ viewport: { width: 900, height: 1200 } })
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(hostUrl)
  await page.waitForFunction(() => window.__visualHostReady === true)
  await page.locator('.up-fold summary').click()
})

after(async () => {
  await browser?.close()
  host?.kill()
})

const slopeSection = () => page.locator('.up-section', { hasText: '变化告警' })

async function placeholdersOf() {
  return slopeSection().locator('input[type="number"]').evaluateAll((nodes) => nodes.map((node) => node.placeholder))
}

test('变化告警卡:四档阈值保存后回显并可清除', async () => {
  const section = slopeSection()
  await section.waitFor({ state: 'visible' })
  const inputs = section.locator('input[type="number"]')
  assert.equal(await inputs.count(), 4)
  assert.deepEqual(await placeholdersOf(), ['不启用', '不启用', '不启用', '不启用'])
  // 未配置时清除按钮不出现
  assert.equal(await section.getByRole('button', { name: '清除变化阈值' }).count(), 0)
  // When 填入四档阈值并保存
  await inputs.nth(0).fill('5')
  await inputs.nth(1).fill('20')
  await inputs.nth(2).fill('3')
  await inputs.nth(3).fill('10.5')
  await section.getByRole('button', { name: '保存变化阈值' }).click()
  // Then 输入框清空为草稿,placeholder 回显已保存值,清除按钮出现
  await page.waitForFunction(() => {
    const section = [...document.querySelectorAll('.up-section')].find((node) => node.textContent.includes('变化告警'))
    if (!section) return false
    const nodes = [...section.querySelectorAll('input[type="number"]')]
    if (nodes.length !== 4 || nodes.some((node) => node.value !== '')) return false
    return nodes.map((node) => node.placeholder).join(',') === '5,20,3,10.5'
  })
  const clear = section.getByRole('button', { name: '清除变化阈值' })
  await clear.waitFor({ state: 'visible' })
  // When 清除
  await clear.click()
  // Then 四档回到未启用,清除按钮消失
  await page.waitForFunction(() => {
    const section = [...document.querySelectorAll('.up-section')].find((node) => node.textContent.includes('变化告警'))
    if (!section) return false
    const nodes = [...section.querySelectorAll('input[type="number"]')]
    return nodes.length === 4
      && nodes.every((node) => node.placeholder === '不启用')
      && ![...section.querySelectorAll('button')].some((node) => node.textContent.includes('清除变化阈值'))
  })
  assert.deepEqual(pageErrors, [])
})

test('账号表单:通知覆盖含四档斜率字段并拦截非正阈值', async () => {
  await page.getByRole('button', { name: '添加账号' }).click()
  const form = page.locator('.up-form:not(.up-form--nested)')
  await form.waitFor({ state: 'visible' })
  await form.locator('summary', { hasText: '通知规则覆盖' }).click()
  for (const label of ['10分钟用量上升(百分点)', '1小时用量上升(百分点)', '10分钟余额下降', '1小时余额下降']) {
    await form.locator('.up-field__label', { hasText: label }).waitFor({ state: 'visible' })
  }
  // When 填入非正斜率阈值后提交
  await form.locator('.up-field', { hasText: '账号名称' }).locator('input').fill('测试账号')
  await form.locator('.up-field', { hasText: 'API Key' }).locator('input').fill('sk-test')
  await form.locator('.up-field', { hasText: '10分钟用量上升(百分点)' }).locator('input').fill('0')
  await form.getByRole('button', { name: '添加' }).click()
  // Then 客户端值域校验阻断保存并展示错误
  await form.locator('.up-notice--error', { hasText: '10分钟用量上升阈值须为正数值' }).waitFor({ state: 'visible' })
  assert.deepEqual(pageErrors, [])
})
