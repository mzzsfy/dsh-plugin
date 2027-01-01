// 常驻动画降频: 无限 CSS 动画压成一轮; 运行状态点保留旋转但按步进降频。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const STYLE_ID = 'dsh-bug-perf-low-motion-style'
const STYLE_MARKER = 'low-motion'
const PLUGIN_ID = '@mzzsfy/dsh-bug-perf'
const FREEZE_CSS = '*,*::before,*::after{animation-iteration-count:1 !important}'
const spinnerCss = (steps) => `[class*="_spinnerRotor"]{animation-iteration-count:infinite !important;animation-timing-function:steps(${steps},end) !important}`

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

// Given 默认配置与非法值, When 归一化, Then 降频默认开启、状态点默认保留, 非法输入回退默认, 步数越界按 LIMITS 收敛
test('常驻动画降频_配置归一化', () => {
  const { __test } = loadPlugin()
  const defaults = __test.DEFAULT_CONFIG.lowMotion
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.keepSpinner, true)
  assert.equal(defaults.spinnerSteps, 8)

  const empty = __test.normalizeConfig({}).lowMotion
  assert.deepEqual(empty, defaults)

  const disabled = __test.normalizeConfig({ lowMotion: { enabled: false } }).lowMotion
  assert.equal(disabled.enabled, false)

  const invalid = __test.normalizeConfig({ lowMotion: { enabled: 'false', keepSpinner: 'false', spinnerSteps: '4' } }).lowMotion
  assert.deepEqual(invalid, defaults)

  const keepOff = __test.normalizeConfig({ lowMotion: { keepSpinner: false } }).lowMotion
  assert.equal(keepOff.keepSpinner, false)

  const low = __test.normalizeConfig({ lowMotion: { spinnerSteps: 1 } }).lowMotion
  assert.equal(low.spinnerSteps, defaults.spinnerSteps)
  const high = __test.normalizeConfig({ lowMotion: { spinnerSteps: 999 } }).lowMotion
  assert.equal(high.spinnerSteps, __test.LIMITS.lowMotion.spinnerSteps.max)
  const fractional = __test.normalizeConfig({ lowMotion: { spinnerSteps: 6.9 } }).lowMotion
  assert.equal(fractional.spinnerSteps, 6)
})

// Given 设置节定义, When 检查字段, Then 数值字段与开关字段都对应配置里的同名键
test('常驻动画降频_设置节与配置同源', () => {
  const { __test } = loadPlugin()
  const section = __test.UI_SECTIONS.find((item) => item.key === 'lowMotion')
  assert.ok(section)
  assert.equal(section.title, '常驻动画降频')
  assert.deepEqual(section.fields.map((field) => field.name), ['spinnerSteps'])
  assert.deepEqual(section.toggles.map((toggle) => toggle.name), ['keepSpinner'])
  assert.equal(typeof __test.DEFAULT_CONFIG.lowMotion.spinnerSteps, 'number')
  assert.equal(typeof __test.DEFAULT_CONFIG.lowMotion.keepSpinner, 'boolean')
  assert.match(section.description, /无限/)
  assert.match(section.description, /状态点/)
})

// Given 文档与启用配置, When 安装, Then 注入一条带归属标记的样式: 全局压迭代次数, 状态点恢复旋转并改步进
test('常驻动画降频_安装注入全局与状态点样式', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const result = __test.installLowMotion({ doc, options: { enabled: true, keepSpinner: true, spinnerSteps: 8 } })
  assert.equal(result.installed, true)
  assert.equal(doc.created.length, 1)
  const style = doc.created[0]
  assert.equal(style.tag, 'style')
  assert.equal(style.attrs.id, STYLE_ID)
  assert.equal(style.attrs['data-plugin'], PLUGIN_ID)
  assert.equal(style.attrs['data-style'], STYLE_MARKER)
  assert.equal(style.textContent, FREEZE_CSS + spinnerCss(8))
  assert.equal(doc.head.children.length, 1)
})

// Given 状态点关闭或步数为其他值, When 安装, Then 关闭时只剩全局停帧, 步数写入 steps() 且非法值回退默认
test('常驻动画降频_状态点开关与步数', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  __test.installLowMotion({ doc, options: { enabled: true, keepSpinner: false, spinnerSteps: 4 } })
  assert.equal(doc.head.children[0].textContent, FREEZE_CSS)
  __test.installLowMotion({ doc, options: { enabled: true, keepSpinner: true, spinnerSteps: 4 } })
  assert.equal(doc.head.children.length, 1)
  assert.equal(doc.head.children[0].textContent, FREEZE_CSS + spinnerCss(4))
  __test.installLowMotion({ doc, options: { enabled: true, keepSpinner: true, spinnerSteps: 0 } })
  assert.equal(doc.head.children[0].textContent, FREEZE_CSS + spinnerCss(8))
})

// Given 已安装, When 卸载并重复安装, Then 样式移除且按 id 幂等复用同一节点
test('常驻动画降频_卸载与幂等复用', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const options = { enabled: true, keepSpinner: true, spinnerSteps: 8 }
  const first = __test.installLowMotion({ doc, options })
  const second = __test.installLowMotion({ doc, options })
  assert.equal(doc.head.children.length, 1)
  assert.equal(doc.created.length, 1)
  first.dispose()
  assert.equal(doc.head.children.length, 0)
  second.dispose()
  assert.equal(doc.head.children.length, 0)
  const third = __test.installLowMotion({ doc, options })
  assert.equal(doc.head.children.length, 1)
  third.dispose()
  assert.equal(doc.head.children.length, 0)
})

// Given 关闭配置或缺少文档, When 安装, Then 不注入样式并给出原因
test('常驻动画降频_关闭与缺文档', () => {
  const { __test } = loadPlugin()
  const doc = fakeDocument()
  const disabled = __test.installLowMotion({ doc, options: { enabled: false } })
  assert.deepEqual(disabled, { installed: false, reason: 'disabled' })
  assert.equal(doc.head.children.length, 0)
  const missing = __test.installLowMotion({ doc: undefined, options: { enabled: true } })
  assert.deepEqual(missing, { installed: false, reason: 'document unavailable' })
  const headless = __test.installLowMotion({ doc: { createElement() {} }, options: { enabled: true } })
  assert.deepEqual(headless, { installed: false, reason: 'document unavailable' })
})

// Given 降频样式, When 审查源码契约, Then 全局规则只压迭代次数, 状态点规则只改迭代次数与时间函数, 不动时长与过渡
test('常驻动画降频_源码契约', () => {
  assert.ok(source.includes(`const LOW_MOTION_FREEZE_CSS = '${FREEZE_CSS}'`))
  assert.ok(source.includes("animation-iteration-count:infinite !important;animation-timing-function:steps("))
  assert.ok(!/const LOW_MOTION_FREEZE_CSS = '[^']*(animation-duration|transition)/.test(source))
  assert.ok(!/lowMotionSpinnerCss = \(steps\) => `[^`]*(animation-duration|transition)/.test(source))
  assert.ok(source.includes('LOW_MOTION_STYLE_MARKER'))
  assert.ok(source.includes('installLowMotion({ doc: window.document, options: config.lowMotion })'))
})
