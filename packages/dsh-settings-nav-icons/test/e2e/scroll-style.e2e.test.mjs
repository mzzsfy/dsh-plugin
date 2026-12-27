// 真实浏览器验收:设置导航的宿主 DOM 由桌面版(Electron)实测的任意哈希前缀
// (AnXs9G_*)构造,client.js 全文在页面内启动,断言图标改写、滚动补偿的计算样式、
// 长列表可滚动、非导航 button 与官方非齿轮图标不被误改写,以及窄屏门控与卸载清理。
// 该类名只出现在夹具里,插件代码不应感知任何类名。
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// 聚合器把单元 HOME 重定向到一次性目录,playwright 按 HOME 解析浏览器注册表;
// 注册表根在 playwright 模块加载时冻结,必须在动态 import 之前修正。
// CI 经 workflow 显式 export PLAYWRIGHT_BROWSERS_PATH,已设则不覆盖。
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.DSH_REAL_HOME) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = process.platform === 'win32'
    ? join(process.env.DSH_REAL_HOME, 'AppData', 'Local', 'ms-playwright')
    : join(process.env.DSH_REAL_HOME, '.cache', 'ms-playwright')
}
const { chromium } = await import('playwright')

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const CLIENT_SOURCE = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
const GEAR_SPRITE = '<svg data-icon="dsw-icon-settings-outline-medium" width="16" height="16"><use href="#dsw-icon-settings-outline-medium"></use></svg>'
const NATIVE_ICON = '<svg data-icon="dsw-icon-data-outline-medium" width="16" height="16"><use href="#dsw-icon-data-outline-medium"></use></svg>'
const ROW_COUNT = 16

function cellHtml(label, icon = GEAR_SPRITE) {
  return '<button type="button" class="AnXs9G_navCell" aria-current="true">'
    + '<span class="AnXs9G_navIcon" aria-hidden="true"><span data-slot="settings.section.icon" style="display:contents">' + icon + '</span></span>'
    + '<span class="AnXs9G_navLabel">' + label + '</span>'
    + '</button>'
}

const FIXTURE = '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">'
  + '<div style="display:flex;height:240px">'
  + '<div class="AnXs9G_navList" id="navlist" style="display:flex;flex-direction:column;gap:4px;min-height:0">'
  + Array.from({ length: ROW_COUNT }, (_, i) => cellHtml(i === 0 ? '通用设置' : '分区' + i)).join('')
  + cellHtml('模型', NATIVE_ICON)
  + '</div>'
  + '<div style="flex:1">内容区</div>'
  + '</div>'
  // 普通 button:一个含齿轮 svg(同名 label),一个不含齿轮 svg;都不在设置导航
  // 图标槽锚点下,不得被接管
  + '<button type="button" id="plain" class="AnXs9G_toolbarButton">' + GEAR_SPRITE + '<span>设置</span></button>'
  + '<button type="button" id="plain-no-gear" class="AnXs9G_toolbarButton"><svg viewBox="0 0 16 16"><path d="M0 0L1 1"/></svg><span>普通</span></button>'
  + '</body></html>'

let browser
let page
const pageErrors = []

before(async () => {
  // 渠道与 stock 浏览器用例同规:CI 用 playwright 内置 chromium(workflow 装同版本),
  // 本地缺省走系统 Chrome(不依赖本机 playwright 缓存版本与包版本一致);
  // 聚合器重定向 HOME 后 branded Chrome 会误判默认数据目录,显式还原真实值。
  browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL === 'chromium' ? 'chromium' : 'chrome',
    env: { ...process.env, ...(process.env.DSH_REAL_HOME ? { HOME: process.env.DSH_REAL_HOME, USERPROFILE: process.env.DSH_REAL_HOME } : {}) },
  })
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.setContent(FIXTURE)
  await page.addScriptTag({ content: 'window.__ModuleLoader__ = { load(mod) { window.__navicModule = mod } }' })
  await page.addScriptTag({ content: CLIENT_SOURCE })
  await page.evaluate(() => {
    const disposers = []
    window.__navicModule.factory(() => {}).apply({ effect(fn) { disposers.push(fn()) } })
    window.__navicDispose = () => disposers.forEach((dispose) => dispose())
  })
  await page.waitForFunction((count) => document.querySelectorAll('#navlist svg[data-navic]').length >= count, ROW_COUNT)
})

after(async () => {
  await browser?.close()
})

test('任意哈希前缀夹具:图标改写、滚动补偿计算样式与长列表可滚动', async () => {
  const state = await page.evaluate((rows) => {
    const list = document.querySelector('#navlist')
    const cells = [...list.querySelectorAll('button.AnXs9G_navCell')]
    const style = getComputedStyle(list)
    return {
      rows,
      marked: list.getAttribute('data-navic-list'),
      cellCount: cells.length,
      navic: cells.map((cell) => ({
        label: cell.querySelector('span.AnXs9G_navLabel').textContent,
        navic: cell.querySelector('svg')?.dataset.navic ?? null,
        html: cell.querySelector('svg')?.innerHTML ?? '',
      })),
      overflowY: style.overflowY,
      flexGrow: style.flexGrow,
      flexBasis: style.flexBasis,
      scrollbarWidth: style.scrollbarWidth,
      scrollable: list.scrollHeight > list.clientHeight,
      styleCount: document.querySelectorAll('style[data-plugin="@mzzsfy/dsh-settings-nav-icons"]').length,
      styleText: document.querySelector('style[data-plugin="@mzzsfy/dsh-settings-nav-icons"]')?.textContent ?? null,
    }
  }, ROW_COUNT)

  assert.equal(state.marked, '', '列表元素带插件自有标记')
  assert.equal(state.cellCount, ROW_COUNT + 1, '夹具含 16 个齿轮格 + 1 个官方非齿轮格')
  assert.equal(state.navic[0].navic, '通用设置', '齿轮格按标签改写')
  assert.ok(state.navic[0].html.includes('M2.5 5h4.6'), '通用设置取内置调节滑杆图形')
  assert.ok(state.navic.slice(1, ROW_COUNT).every((row) => row.navic !== null && row.html.length > 0), '长列表逐格改写且内容非空')
  assert.equal(state.navic.at(-1).navic, null, '官方非齿轮图标不接管')
  assert.equal(state.overflowY, 'auto', '滚动补偿:overflow-y 生效')
  assert.equal(state.flexGrow, '1', '滚动补偿:flex-grow 生效')
  assert.equal(state.flexBasis, '0px', '滚动补偿:flex-basis 生效')
  assert.equal(state.scrollbarWidth, 'thin', '滚动补偿:细滚动条生效')
  assert.equal(state.scrollable, true, '16 格长列表溢出,容器可滚动')
  assert.equal(state.styleCount, 1, '样式元素恰一份')
  assert.ok(state.styleText.includes('[data-navic-list]'), '样式选择器是插件自有标记')
  assert.ok(!/VOzbGW|_navList/.test(state.styleText), '样式不含任何宿主类名')

  const scrolled = await page.evaluate(() => {
    const list = document.querySelector('#navlist')
    list.scrollTop = 10_000
    return list.scrollTop
  })
  assert.ok(scrolled > 0, '滚到底可达(底部分区不再被弹窗裁剪)')

  const plain = await page.evaluate(() => {
    const read = (id) => {
      const button = document.querySelector('#' + id)
      const svg = button.querySelector('svg')
      return { navic: svg.dataset.navic ?? null, html: svg.innerHTML, marker: button.getAttribute('data-navic-list') }
    }
    return { gear: read('plain'), noGear: read('plain-no-gear') }
  })
  assert.equal(plain.gear.navic, null, '非导航 button 的齿轮不被接管')
  assert.equal(plain.gear.html, '<use href="#dsw-icon-settings-outline-medium"></use>', '非导航 button 内容未动')
  assert.equal(plain.gear.marker, null, '非导航 button 不打列表标记')
  assert.equal(plain.noGear.navic, null, '不含齿轮 svg 的普通 button 不被接管')
  assert.equal(plain.noGear.html, '<path d="M0 0L1 1"></path>', '不含齿轮 svg 的普通 button 内容未动')

  assert.deepEqual(pageErrors, [], '页面无脚本错误')
})

test('label 取 label 子节点:图标内容的 <title> 文本不污染分区名', async () => {
  // 声明值允许带 <title>(安全门标签白名单),它位于图标槽内、会进入整格 textContent;
  // label 若取整格文本,下一轮扫描会把 "通用设置图标标题" 当成分区名而丢语义映射。
  await page.evaluate(() => window.__navicIcons.register({
    通用设置: '<svg><title>图标标题</title><path d="M0 0L1 1"/></svg>',
  }))
  await page.waitForFunction(() => {
    const svg = document.querySelector('#navlist svg[data-navic]')
    return svg !== null && svg.dataset.navic === '通用设置' && svg.innerHTML.includes('图标标题')
  })
  await page.evaluate(() => window.__navicIcons.register({ 触发重扫: 'bell' }))
  await page.waitForTimeout(50)
  const state = await page.evaluate(() => {
    const cell = document.querySelector('#navlist button')
    const svg = cell.querySelector('svg')
    return {
      navic: svg.dataset.navic,
      hasTitle: svg.innerHTML.includes('图标标题'),
      label: cell.lastElementChild.textContent,
      cellText: cell.textContent,
    }
  })
  assert.equal(state.label, '通用设置', 'label 子节点不受图标内容影响')
  assert.ok(state.cellText.includes('图标标题'), '夹具确实把 <title> 文本带进了整格文本')
  assert.equal(state.navic, '通用设置', '重扫后记账仍是分区名,语义映射不漂移')
  assert.equal(state.hasTitle, true, '声明图标保持生效')
})

test('NAV-01 两个同图分区按名称和宿主按钮分别导航，支持鼠标和键盘', async () => {
  await page.evaluate(() => {
    const cells = document.querySelectorAll('#navlist button')
    const content = document.querySelector('#navlist + div')
    for (const [index, button] of cells.entries()) {
      button.removeAttribute('aria-current')
      button.addEventListener('click', () => {
        for (const other of cells) other.removeAttribute('aria-current')
        button.setAttribute('aria-current', 'page')
        content.textContent = `宿主内容 ${index}`
      })
    }
    window.__navicIcons.register({ 分区1: 'bell', 分区2: 'bell' })
  })
  const first = page.getByRole('button', { name: '分区1', exact: true })
  const second = page.getByRole('button', { name: '分区2', exact: true })
  const content = page.locator('#navlist + div')
  const icon = await first.locator('svg').innerHTML()
  assert.ok(icon)
  assert.equal(await second.locator('svg').innerHTML(), icon)
  await first.locator('svg').click()
  assert.equal(await first.getAttribute('aria-current'), 'page')
  assert.equal(await content.innerText(), '宿主内容 1')
  await second.focus()
  await page.keyboard.press('Enter')
  assert.equal(await first.getAttribute('aria-current'), null)
  assert.equal(await second.getAttribute('aria-current'), 'page')
  assert.equal(await content.innerText(), '宿主内容 2')
  await page.evaluate(() => window.__navicIcons.register({ 分区1: 'grid' }))
  assert.equal(await second.locator('svg').innerHTML(), icon)
  assert.equal(await second.evaluate(button => document.activeElement === button), true)
})

test('NAV-02 替换名称文本节点后，按新名记账，旧名声明不再影响此按钮', async () => {
  const state = await page.evaluate(async () => {
    const button = document.querySelectorAll('#navlist button')[3]
    const svg = button.querySelector('svg')
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    window.__navicIcons.register({ 分区3: 'bell', 改名分区: 'tune' })
    await frame()
    const oldIcon = svg.innerHTML
    button.lastElementChild.textContent = '改名分区'
    await frame()
    await frame()
    const newIcon = svg.innerHTML
    window.__navicIcons.register({ 分区3: 'grid' })
    return { booked: svg.dataset.navic, oldIcon, newIcon, finalIcon: svg.innerHTML }
  })
  assert.equal(state.booked, '改名分区')
  assert.notEqual(state.oldIcon, state.newIcon)
  assert.equal(state.newIcon, state.finalIcon)
})

test('窄屏门控:移动端布局下滚动补偿不启用', async () => {
  await page.setViewportSize({ width: 390, height: 800 })
  const state = await page.evaluate(() => {
    const list = document.querySelector('#navlist')
    const style = getComputedStyle(list)
    return { overflowY: style.overflowY, flexGrow: style.flexGrow, marked: list.getAttribute('data-navic-list') }
  })
  assert.notEqual(state.overflowY, 'auto', '窄屏不套用桌面纵向滚动规则')
  assert.equal(state.flexGrow, '0', '窄屏不强制 flex 撑满')
  assert.equal(state.marked, '', '标记仍在(样式门控在 CSS 媒体查询)')
})

test('卸载:样式与列表标记移除,页面无异常', async () => {
  await page.evaluate(() => window.__navicDispose())
  const state = await page.evaluate(() => ({
    styleCount: document.querySelectorAll('style[data-plugin="@mzzsfy/dsh-settings-nav-icons"]').length,
    marked: document.querySelector('#navlist').getAttribute('data-navic-list'),
    styleRoot: typeof window.__navicIcons,
  }))
  assert.equal(state.styleCount, 0, '样式元素移除')
  assert.equal(state.marked, null, '列表标记移除')
  assert.equal(state.styleRoot, 'undefined', '注册入口删除')
  assert.deepEqual(pageErrors, [], '页面仍无脚本错误')
})
