import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createBoardApi } from '../../lib/board.mjs'
import { makeSeedBoard } from '../fixtures/seed-board.mjs'

// 聚合器重定向 HOME，Playwright 在模块加载时固定浏览器缓存位置。
const home = process.env.DSH_REAL_HOME
if (home && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const cache = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : process.platform === 'darwin' ? join(home, 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(home, '.cache')
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(cache, 'ms-playwright')
}
const { chromium, expect } = await import('playwright/test')

const origin = 'https://workbench.invalid'
let browser
let bundle

before(async () => {
  // 复用真实面板和快照调度器，只提供只读场景用到的槽位、空会话目录和首连信号。
  const result = await build({
    bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: import.meta.dirname, contents: `
      const React = require('react')
      const { createRoot } = require('react-dom/client')
      const modules = { react: React, 'react-dom/client': { createRoot }, 'react-dom': require('react-dom') }
      window.__ModuleLoader__ = { load({ id, factory }) { modules[id] = factory(name => modules[name]) } }
      require('../../../dsh-common-tools/src/client.js')
      modules['@mzzsfy/dsh-common-tools/client'] = {
        ...modules['@mzzsfy/dsh-common-tools'],
        setupCommonTools: () => ({ subscribe(_, { onReset }) { onReset(); return () => {} } }),
      }
      require('../../src/client.js')
      const catalog = { ids: [], byId: {} }
      const root = createRoot(document.querySelector('main'))
      modules['@mzzsfy/dsh-boss-simulator'].apply({
        slots: {
          inject: (_, activate) => activate(),
          register({ name }, render) {
            if (name === 'main') root.render(render({}))
            return () => {}
          },
        },
        sessions: { list: { getSnapshot: () => catalog, subscribe: () => () => {} }, refresh: async () => {} },
      })
    ` },
  })
  bundle = result.outputFiles[0].text
  browser = await chromium.launch({
    headless: true, channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL || 'chrome',
    env: home ? { ...process.env, HOME: home, USERPROFILE: home } : process.env,
  })
})
after(async () => { await browser?.close() })

async function mount(t, { tasks, globalControl }) {
  const api = createBoardApi({ store: {
    listAggregates: async () => tasks, loadControl: async () => globalControl, loadAdminBinding: async () => null,
  } })
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' })
  const errors = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [], '只读面板不应报错、写入或访问夹具外的服务')
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin === origin && request.method() === 'GET') {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><main style="height:90vh"></main><script src="/fixture.js"></script>' })
      if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle })
      if (url.pathname === '/api/boss-simulator/workspaces') return route.fulfill({ json: { items: [] } })
      if (url.pathname === '/api/boss-simulator/board') {
        const response = { writeHead(status) { this.status = status }, end(body) { this.body = body } }
        await api.handleBoard({ method: 'GET', url: url.href }, response)
        return route.fulfill({ status: response.status, body: response.body, contentType: 'application/json' })
      }
    }
    errors.push(`${request.method()} ${url.href}`)
    await route.abort()
  })
  await page.goto(origin)
  return page
}

test('已结束分组默认收起，展开后七种状态完整，详情目标只作文本渲染', async t => {
  const fixture = makeSeedBoard()
  const task = fixture.tasks.find(item => item.taskId === 'fixture-blocked-1')
  task.control.state = 'paused'
  task.definition.goal = '<img src=x onerror="window.fixtureExecuted=true">'
  const page = await mount(t, fixture)
  const done = page.getByRole('region', { name: '已结束' })
  await expect(done.getByRole('button', { name: '展开' })).toHaveAttribute('aria-expanded', 'false')
  await expect(done.getByRole('article')).toHaveCount(0)
  await done.getByRole('button', { name: '展开' }).click()
  await expect(done.getByRole('article')).toHaveCount(4)
  for (const state of ['已结案', '已取消']) await expect(done.getByText(state, { exact: true })).toHaveCount(2)
  for (const state of ['草稿', '已授权待调度', '实施中', '待验收', '已结案', '受阻', '已取消']) {
    await expect(page.getByRole('article').getByText(state, { exact: true })).toHaveCount(2)
  }
  await expect(page.getByRole('button', { name: /，fixture-running$/ })).toContainText('已知 4820 token · 不完整')
  await expect(page.getByRole('button', { name: /，fixture-draft-1$/ })).toContainText('token 未知')
  await page.getByRole('button', { name: /，fixture-blocked-1$/ }).click()
  const detail = page.getByRole('complementary')
  await expect(detail).toContainText('受阻原因：等待上游 API 冻结')
  await expect(detail).toContainText('已暂停')
  await expect(detail).toContainText(task.definition.goal)
  await expect(detail.locator('img')).toHaveCount(0)
  assert.equal(await page.evaluate(() => window.fixtureExecuted), undefined)
})

test('窄容器详情不越界，会话缺失时保留引用且不能打开，Esc 后焦点返回任务行', async t => {
  const page = await mount(t, makeSeedBoard())
  await page.locator('main').evaluate(main => { main.style.width = '640px' })
  const task = page.getByRole('button', { name: /，fixture-running$/ })
  await task.click()
  const detail = page.getByRole('dialog', { name: /账务结算运行簿/ })
  await expect(detail).toHaveAttribute('aria-modal', 'true')
  const unavailable = detail.getByRole('button', { name: '会话不可用' })
  await expect(unavailable).toHaveCount(2)
  for (const button of await unavailable.all()) await expect(button).toBeDisabled()
  await expect(detail.getByRole('button', { name: '打开会话' })).toHaveCount(0)
  await expect(detail).toContainText('session-fixture-running-run-implementation')
  const bounds = await page.locator('main').boundingBox()
  const box = await detail.boundingBox()
  assert.ok(box.x >= bounds.x && box.x + box.width <= bounds.x + bounds.width && box.y >= bounds.y)
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(task).toBeFocused()
})

test('空看板打开管理员对话不发消息，刷新重进保留未发送的首条输入', async t => {
  const page = await mount(t, { ...makeSeedBoard(), tasks: [] })
  await expect(page.getByText('还没有任务')).toBeVisible()
  const entry = page.getByRole('button', { name: '管理员对话' })
  await entry.click()
  const chat = page.getByRole('region', { name: '管理员对话' })
  const draft = chat.getByRole('textbox', { name: '给管理员安排工作' })
  const send = chat.getByRole('button', { name: '发送' })
  await expect(send).toBeDisabled()
  await draft.fill('先讨论项目目标，不执行')
  await expect(send).toBeEnabled()
  await page.reload()
  await entry.click()
  await expect(draft).toHaveValue('先讨论项目目标，不执行')
})
