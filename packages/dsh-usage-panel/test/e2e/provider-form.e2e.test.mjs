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
  page = await browser.newPage({ viewport: { width: 900, height: 1000 } })
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(hostUrl)
  await page.waitForFunction(() => window.__visualHostReady === true)
  await page.locator('.up-card').first().waitFor()
})

after(async () => {
  await browser?.close()
  host?.kill()
})

test('添加账号:平台选项覆盖新增提供商,火山方舟显示 AK/SK 双字段', async () => {
  await page.getByRole('button', { name: '添加账号' }).click()
  const form = page.locator('.up-form:not(.up-form--nested)')
  await form.waitFor({ state: 'visible' })
  const select = form.locator('select').first()
  const options = (await select.locator('option').allTextContents()).map((text) => text.trim())
  assert.deepEqual(options, [
    'DeepSeek 官方',
    'OpenRouter',
    'Kimi Code',
    '智谱 GLM',
    'MiniMax',
    'OpenCode Go',
    'ZenMux',
    'Ollama Cloud',
    '小米 MiMo',
    '火山方舟',
    'Command Code',
    'OpenKodo',
    'NewApi/OneApi',
    '自定义端点',
  ])
  await select.selectOption('volcengine')
  const labels = form.locator('.up-field__label')
  await labels.filter({ hasText: 'AccessKey Secret' }).waitFor({ state: 'visible' })
  assert.equal(await labels.filter({ hasText: 'AccessKey ID' }).count(), 1)
  assert.equal(await labels.filter({ hasText: 'AccessKey Secret' }).count(), 1)
  const fields = form.locator('.up-field')
  await fields.filter({ hasText: '账号名称' }).locator('input').fill('火山测试')
  await form.getByRole('button', { name: '添加', exact: true }).click()
  const error = form.locator('.up-notice--error')
  await error.waitFor({ state: 'visible' })
  assert.equal((await error.textContent()).trim(), '火山方舟需要填写 AccessKey ID')
  await fields.filter({ hasText: 'AccessKey ID' }).locator('input').fill('AKLTtest')
  await form.getByRole('button', { name: '添加', exact: true }).click()
  await error.waitFor({ state: 'visible' })
  assert.equal((await error.textContent()).trim(), '火山方舟需要填写 AccessKey Secret')
  await select.selectOption('openkodo')
  await labels.filter({ hasText: 'AccessKey Secret' }).waitFor({ state: 'detached' })
  assert.equal(await labels.filter({ hasText: 'AccessKey ID' }).count(), 0)
  assert.equal(await labels.filter({ hasText: /^API Key$/ }).count(), 1)
  assert.deepEqual(pageErrors, [])
})
