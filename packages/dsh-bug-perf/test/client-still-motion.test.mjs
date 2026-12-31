// 常驻动画停帧: 把无限 CSS 动画压成一轮, 一次性动画与滚动驱动动画保持原样。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const STYLE_ID = 'dsh-bug-perf-still-motion-style'
const STYLE_MARKER = 'still-motion'
const PLUGIN_ID = '@mzzsfy/dsh-bug-perf'

function loadPlugin() {
  let registered
  const window = { __ModuleLoader__: { load: (entry) => { window.__entry = entry; registered = entry } } }
  new Function('window', source)(window)
  return registered.factory((id) => { throw new Error(`module not registered: ${id}`) })
}

function fakeDocument() {
  const headChildren = []
  const head = {
    children: headChildren,
    appendChild(element) {
      headChildren.push(element)
      element.parentNode = head
      return element
    },
    removeChild(element) {
      const index = headChildren.indexOf(element)
      if (index >= 0) headChildren.splice(index, 1)
      element.parentNode = null
      return element
    },
  }
  const doc = {
    head,
    created: [],
    createElement(tag) {
      const element = {
        tag,
        attrs: {},
        textContent: '',
        parentNode: null,
        setAttribute(key, value) { element.attrs[key] = String(value) },
        getAttribute(key) { return element.attrs[key] ?? null },
        remove() { head.removeChild(element) },
      }
      doc.created.push(element)
      return element
    },
    getElementById(id) { return headChildren.find((element) => element.attrs.id === id) ?? null },
  }
  return doc
}

// Given 默认配置与非法值, When 归一化, Then 停帧默认开启, 非布尔回退默认, 显式关闭被保留
test('常驻动画停帧_配置归一化', () => {
  const { __test } = loadPlugin()
  assert.equal(__test.DEFAULT_CONFIG.stillMotion.enabled, true)
  assert.equal(__test.normalizeConfig({}).stillMotion.enabled, true)
  assert.equal(__test.normalizeConfig({ stillMotion: { enabled: false } }).stillMotion.enabled, false)
  assert.equal(__test.normalizeConfig({ stillMotion: { enabled: 'false' } }).stillMotion.enabled, true)
  assert.equal(__test.normalizeConfig({ stillMotion: { enabled: null, extra: 1 } }).stillMotion.enabled, true)
})

// Given 设置节定义, When 检查字段, Then 节存在且只有开关, 不引入数值字段
test('常驻动画停帧_设置节与配置同源', () => {
  const { __test } = loadPlugin()
  const section = __test.UI_SECTIONS.find((item) => item.key === 'stillMotion')
  assert.ok(section)
  assert.equal(section.title, '常驻动画停帧')
  assert.deepEqual(section.fields, [])
  assert.match(section.description, /无限/)
})

// Given 文档与启用配置, When 安装, Then 只注入一条带归属标记的停帧样式
test('常驻动画停帧_安装注入全局样式', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const result = __test.installStillMotion({ doc, options: { enabled: true } })
  assert.equal(result.installed, true)
  assert.equal(doc.created.length, 1)
  const style = doc.created[0]
  assert.equal(style.tag, 'style')
  assert.equal(style.attrs.id, STYLE_ID)
  assert.equal(style.attrs['data-plugin'], PLUGIN_ID)
  assert.equal(style.attrs['data-style'], STYLE_MARKER)
  assert.equal(style.textContent, '*,*::before,*::after{animation-iteration-count:1 !important}')
  assert.equal(doc.head.children.length, 1)
})

// Given 已安装, When 卸载并重复安装, Then 样式移除且按 id 幂等复用同一节点
test('常驻动画停帧_卸载与幂等复用', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const first = __test.installStillMotion({ doc, options: { enabled: true } })
  const second = __test.installStillMotion({ doc, options: { enabled: true } })
  assert.equal(doc.head.children.length, 1)
  assert.equal(doc.created.length, 1)
  first.dispose()
  assert.equal(doc.head.children.length, 0)
  assert.equal(doc.head.children.length, 0)
  second.dispose()
  assert.equal(doc.head.children.length, 0)
  const third = __test.installStillMotion({ doc, options: { enabled: true } })
  assert.equal(doc.head.children.length, 1)
  third.dispose()
  assert.equal(doc.head.children.length, 0)
})

// Given 关闭配置或缺少文档, When 安装, Then 不注入样式并给出原因
test('常驻动画停帧_关闭与缺文档', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const disabled = __test.installStillMotion({ doc, options: { enabled: false } })
  assert.deepEqual(disabled, { installed: false, reason: 'disabled' })
  assert.equal(doc.head.children.length, 0)
  const missing = __test.installStillMotion({ doc: undefined, options: { enabled: true } })
  assert.deepEqual(missing, { installed: false, reason: 'document unavailable' })
  const headless = __test.installStillMotion({ doc: { createElement() {} }, options: { enabled: true } })
  assert.deepEqual(headless, { installed: false, reason: 'document unavailable' })
})

// Given 停帧样式, When 审查源码契约, Then 只压迭代次数, 不动动画时长与过渡
test('常驻动画停帧_源码契约', () => {
  assert.ok(source.includes("const STILL_MOTION_CSS = '*,*::before,*::after{animation-iteration-count:1 !important}'"))
  assert.ok(!/const STILL_MOTION_CSS = '[^']*(animation-duration|transition)/.test(source), '停帧只压迭代次数, 不得清零动画时长或关闭过渡')
  assert.ok(source.includes('STILL_MOTION_STYLE_MARKER'))
  assert.ok(source.includes('installStillMotion({ doc: window.document, options: config.stillMotion })'))
})
