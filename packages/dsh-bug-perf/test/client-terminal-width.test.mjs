import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const PKG_ID = '@mzzsfy/dsh-bug-perf'
const IFRAME_ID = 'dsh-bug-perf-terminal-width-measure'
const MEASURE_CLASS = 'xterm-char-measure-element'
const MEASURE_TEXT = '中'.repeat(32)

const BASE_COMPUTED = Object.freeze({
  'font-family': 'monospace',
  'font-size': '10px',
  'font-weight': '400',
  'font-style': 'normal',
  'font-kerning': 'none',
  'letter-spacing': 'normal',
  'word-spacing': 'normal',
  'text-transform': 'none',
  'text-rendering': 'auto',
  'text-indent': '0px',
  'white-space': 'pre',
  'writing-mode': 'horizontal-tb',
  zoom: '1',
  display: 'inline',
  direction: 'ltr',
  position: 'absolute',
  'min-width': '0px',
  'max-width': 'none',
})

function loadPlugin() {
  let registered
  const window = { __ModuleLoader__: { load: (entry) => { registered = entry } } }
  new Function('window', source)(window)
  return registered.factory(() => { throw new Error('module not registered') })
}

function createFontSet(families = []) {
  const listeners = new Map()
  const faces = families.map((family) => ({ family }))
  return {
    [Symbol.iterator]: () => faces[Symbol.iterator](),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type) {
      for (const fn of listeners.get(type) ?? []) fn()
    },
  }
}

class FakeStyle {
  constructor() {
    this.values = new Map()
  }

  setProperty(name, value) {
    if (value === '' || value === null || value === undefined) this.values.delete(name)
    else this.values.set(name, String(value))
  }

  getPropertyValue(name) {
    return this.values.get(name) ?? ''
  }

  set cssText(value) {
    this.values.clear()
    for (const part of String(value).split(';')) {
      const at = part.indexOf(':')
      if (at <= 0) continue
      this.values.set(part.slice(0, at).trim(), part.slice(at + 1).trim())
    }
  }

  get cssText() {
    return [...this.values].map(([name, value]) => `${name}:${value}`).join(';')
  }
}

function createFakeEnv({ fonts = createFontSet(), computedError, frameWidth, mainWidth } = {}) {
  const counters = {
    mainReads: [],
    frameReads: [],
    frameWidths: [],
    mainTextWrites: [],
    createdIframes: 0,
    computedCalls: 0,
  }

  class FakeNode {
    constructor(ownerDocument) {
      this.ownerDocument = ownerDocument
      this._nativeTextContent = ''
    }

    get textContent() {
      return this._nativeTextContent
    }

    set textContent(value) {
      this._nativeTextContent = value === null ? '' : String(value)
      counters.mainTextWrites.push({ element: this, value: this._nativeTextContent })
    }
  }

  class MainElement extends FakeNode {
    constructor(tagName, ownerDocument) {
      super(ownerDocument)
      this.tagName = String(tagName).toUpperCase()
      this.attrs = new Map()
      this.children = []
      this.parentElement = null
      this.style = new FakeStyle()
      this.computed = undefined
      this.classList = {
        contains: (name) => (this.getAttribute('class') ?? '').split(/\s+/).includes(name),
      }
    }

    setAttribute(name, value) {
      this.attrs.set(name, String(value))
      if (name === 'style') this.style.cssText = String(value)
    }

    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null
    }

    removeAttribute(name) {
      this.attrs.delete(name)
      if (name === 'style') this.style.cssText = ''
    }

    appendChild(child) {
      if (child.parentElement !== null) child.parentElement.removeChild(child)
      this.children.push(child)
      child.parentElement = this
      return child
    }

    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index >= 0) this.children.splice(index, 1)
      child.parentElement = null
    }

    remove() {
      if (this.parentElement !== null) this.parentElement.removeChild(this)
    }

    get isConnected() {
      let node = this
      while (node !== null) {
        if (node.ownerDocument.body === node) return true
        node = node.parentElement
      }
      return false
    }

    get offsetWidth() {
      counters.mainReads.push(this)
      return counters.mainWidth(this)
    }
  }

  // 同源 iframe 的节点有独立 realm 原型, 主文档补丁不拦截它
  class FrameElement extends MainElement {
    get offsetWidth() {
      counters.frameReads.push(this)
      const width = counters.frameWidth(this)
      counters.frameWidths.push(width)
      return width
    }
  }

  const nativeTextGetter = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'textContent').get
  counters.actualText = (element) => nativeTextGetter.call(element)
  counters.mainWidth = mainWidth ?? ((element) => 5000 + counters.actualText(element).length)
  counters.frameWidth = frameWidth ?? ((mirror) => {
    const fontSize = Number.parseFloat(mirror.style.getPropertyValue('font-size')) || 10
    const weight = Number.parseInt(mirror.style.getPropertyValue('font-weight'), 10) || 400
    return Math.round((mirror.textContent?.length ?? 0) * fontSize * (weight >= 700 ? 1 : 0.5))
  })

  const createFrameDoc = () => {
    const frameDoc = {
      fonts: createFontSet(),
      documentElement: undefined,
      body: undefined,
      createElement: (tag) => new FrameElement(tag, frameDoc),
    }
    const root = new FrameElement('html', frameDoc)
    const body = new FrameElement('body', frameDoc)
    root.appendChild(body)
    frameDoc.documentElement = root
    frameDoc.body = body
    return frameDoc
  }

  const doc = {
    documentElement: undefined,
    body: undefined,
    fonts,
    createElement: (tag) => {
      if (String(tag).toLowerCase() === 'iframe') {
        counters.createdIframes += 1
        const iframe = new MainElement('iframe', doc)
        const frameDoc = createFrameDoc()
        iframe.contentDocument = frameDoc
        iframe.contentWindow = { document: frameDoc }
        return iframe
      }
      return new MainElement(tag, doc)
    },
  }
  const root = new MainElement('html', doc)
  const body = new MainElement('body', doc)
  root.appendChild(body)
  doc.documentElement = root
  doc.body = body

  const win = {
    document: doc,
    Node: FakeNode,
    HTMLElement: MainElement,
    getComputedStyle(element) {
      counters.computedCalls += 1
      if (computedError !== undefined) throw computedError
      const merged = { ...BASE_COMPUTED }
      const chain = []
      for (let node = element; node !== null; node = node.parentElement) chain.unshift(node)
      for (const node of chain) Object.assign(merged, node.computed ?? {})
      return { getPropertyValue: (name) => merged[name] ?? '' }
    },
  }
  return { win, doc, counters, MainElement }
}

function makeMeasure(env, { text = MEASURE_TEXT, style = '', parentStyle = '', computed = {}, parentComputed = {} } = {}) {
  const parent = new env.MainElement('div', env.doc)
  parent.setAttribute('style', parentStyle)
  parent.computed = parentComputed
  const element = new env.MainElement('span', env.doc)
  element.setAttribute('class', MEASURE_CLASS)
  element.setAttribute('style', style)
  element.computed = computed
  element.textContent = text
  parent.appendChild(element)
  env.doc.body.appendChild(parent)
  return { element, parent }
}

const install = (plugin, env, options = { enabled: true }) =>
  plugin.__test.installTerminalWidthMeasure({ win: env.win, options })

// Given 补丁启用且页面只有普通元素, When 读取宽度, Then 走原生且不创建 iframe
test('终端字宽代理_普通元素直通且懒建iframe', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  const installed = install(plugin, env)
  assert.equal(installed.installed, true)
  const normal = new env.MainElement('span', env.doc)
  normal.textContent = 'abc'
  env.doc.body.appendChild(normal)
  assert.equal(normal.offsetWidth, 5003)
  assert.equal(env.counters.createdIframes, 0)
  assert.equal(env.counters.frameReads.length, 0)

  const { element } = makeMeasure(env)
  const width = element.offsetWidth
  assert.equal(env.counters.createdIframes, 1)
  assert.equal(Object.getOwnPropertyDescriptor(element, 'textContent') !== undefined, true)
  assert.equal(width, env.counters.frameWidths.at(-1))
  assert.equal(env.counters.mainReads.includes(element), false)
  const iframe = env.doc.body.children.find((child) => child.tagName === 'IFRAME')
  assert.ok(iframe !== undefined)
  assert.equal(iframe.getAttribute('id'), IFRAME_ID)
  assert.equal(iframe.getAttribute('aria-hidden'), 'true')
  assert.equal(iframe.getAttribute('data-plugin'), PKG_ID)
  assert.equal(iframe.isConnected, true)
  assert.equal(iframe.contentDocument.body.children.length, 1)
  assert.equal(element.offsetWidth, width)
  assert.equal(env.counters.createdIframes, 1)
})

// Given 补丁安装后读取非测宽元素, When 读取 offsetWidth, Then 始终走原生而不被 iframe 代理
test('终端字宽代理_仅命中xterm测量元素', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  install(plugin, env)
  const { element } = makeMeasure(env)
  element.offsetWidth
  const normal = new env.MainElement('span', env.doc)
  normal.setAttribute('class', 'xterm-rows')
  normal.textContent = 'abcd'
  env.doc.body.appendChild(normal)
  const readsBefore = env.counters.mainReads.length
  assert.equal(normal.offsetWidth, 5004)
  assert.equal(env.counters.mainReads.length, readsBefore + 1)
  assert.equal(env.counters.mainReads.at(-1), normal)
})

// Given 源文本相同但粗细/字体样式不同, When 交替读取, Then 各自套用对应镜像样式且不串宽度
test('终端字宽代理_字重样式切换不串宽度', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  install(plugin, env)
  const normal = makeMeasure(env, {
    style: 'font-weight: 400',
    computed: { 'font-weight': '400' },
    parentComputed: { 'font-family': 'monospace', 'font-size': '10px' },
  })
  const bold = makeMeasure(env, {
    style: 'font-weight: 700',
    computed: { 'font-weight': '700' },
    parentComputed: { 'font-family': 'monospace', 'font-size': '10px' },
  })
  assert.equal(normal.element.offsetWidth, 160)
  assert.equal(bold.element.offsetWidth, 320)
  assert.equal(normal.element.offsetWidth, 160)
  // 同一测量元素的字体粗细变化应使镜像样式重新套用
  normal.element.setAttribute('style', 'font-weight: 700')
  normal.element.computed = { 'font-weight': '700' }
  assert.equal(normal.element.offsetWidth, 320)
  assert.deepEqual(env.counters.frameWidths, [160, 320])
})

// Given 前一个测量元素已测过文本, When 重建测量元素并读取同样文本, Then 直接复用宽度缓存
test('终端字宽代理_重建测量元素复用宽度缓存', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  install(plugin, env)
  const text = '甲'.repeat(32)
  const options = {
    text,
    parentComputed: { 'font-family': 'monospace', 'font-size': '10px' },
  }
  const first = makeMeasure(env, options)
  assert.equal(first.element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, 1)
  const second = makeMeasure(env, options)
  assert.equal(env.counters.frameReads.length, 1)
  assert.equal(second.element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, 1)
  assert.equal(env.counters.mainReads.includes(second.element), false)
  assert.equal(Object.getOwnPropertyDescriptor(second.element, 'textContent') !== undefined, true)
  const writes = env.counters.mainTextWrites.length
  second.element.textContent = '丁'.repeat(16)
  assert.equal(env.counters.mainTextWrites.length, writes)
  assert.equal(second.element.offsetWidth, 80)
  assert.equal(env.counters.frameReads.length, 2)
  // 设备像素比变化后不得继续命中旧宽度
  env.win.devicePixelRatio = 2
  assert.equal(second.element.offsetWidth, 80)
  assert.equal(env.counters.frameReads.length, 3)
})

// Given 文档字体加载完成, When 重新读取, Then 缓存失效并套用最新计算样式
test('终端字宽代理_字体加载后重新读取计算样式', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  install(plugin, env)
  const { element } = makeMeasure(env, {
    computed: { 'font-weight': '400' },
    parentComputed: { 'font-family': 'monospace', 'font-size': '10px' },
  })
  assert.equal(element.offsetWidth, 160)
  assert.equal(env.counters.computedCalls, 1)
  // 仅计算样式随字体变化, 源元素没有 inline style 改动
  element.computed = { 'font-weight': '700' }
  env.doc.fonts.dispatch('loadingdone')
  assert.equal(element.offsetWidth, 320)
  assert.equal(env.counters.computedCalls, 2)
})

// Given 终端字体栈命中文档 @font-face, When 读取, Then 保守回退原生测宽
test('终端字宽代理_自定义字体回退原生', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv({ fonts: createFontSet(['Custom Mono']) })
  install(plugin, env)
  const { element, parent } = makeMeasure(env, {
    parentComputed: { 'font-family': '"Custom Mono", monospace', 'font-size': '10px' },
  })
  assert.equal(element.offsetWidth, 5032)
  assert.equal(env.counters.frameReads.length, 0)
  assert.equal(env.counters.createdIframes, 0)
  // 换成系统字体栈后同一路径即可走镜像
  parent.computed = { 'font-family': 'monospace', 'font-size': '10px' }
  parent.setAttribute('style', 'font-family: monospace')
  assert.equal(element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, 1)
})

// Given 读取 or iframe 创建抛错, When 读取测量元素, Then 只记录一次并回退原生
test('终端字宽代理_失败回退原生且不反复重试', () => {
  const plugin = loadPlugin()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  try {
    const computedEnv = createFakeEnv({ computedError: new Error('computed unavailable') })
    assert.equal(install(plugin, computedEnv).installed, true)
    const computedMeasure = makeMeasure(computedEnv)
    assert.equal(computedMeasure.element.offsetWidth, 5032)
    assert.equal(computedEnv.counters.computedCalls, 1)
    assert.equal(computedMeasure.element.offsetWidth, 5032)
    assert.equal(computedEnv.counters.computedCalls, 1)
  assert.equal(computedEnv.counters.createdIframes, 0)
    assert.equal(warnings.length, 1)

    const iframeEnv = createFakeEnv()
    const originalCreateElement = iframeEnv.doc.createElement
    iframeEnv.doc.createElement = (tag) => {
      if (String(tag).toLowerCase() === 'iframe') throw new Error('iframe blocked')
      return originalCreateElement(tag)
    }
    assert.equal(install(plugin, iframeEnv).installed, true)
    const iframeMeasure = makeMeasure(iframeEnv)
    const nativeWidth = iframeMeasure.element.offsetWidth
    assert.equal(nativeWidth, iframeEnv.counters.mainWidth(iframeMeasure.element))
    assert.equal(iframeEnv.counters.frameReads.length, 0)
    assert.equal(warnings.length, 2)
    assert.match(warnings[1], /iframe blocked/)
    iframeMeasure.element.offsetWidth
    assert.equal(warnings.length, 2)
  } finally {
    console.warn = originalWarn
  }
})

// Given 测量元素已走镜像, When xterm 再写测量文本, Then 文本留在虚拟状态且回退前落回实际 DOM
test('终端字宽代理_虚拟文本不回写DOM且回退前落回', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  install(plugin, env)
  const { element, parent } = makeMeasure(env, {
    text: '甲'.repeat(32),
    parentComputed: { 'font-family': 'monospace', 'font-size': '10px' },
  })
  assert.equal(element.offsetWidth, 160)
  assert.equal(Object.getOwnPropertyDescriptor(element, 'textContent') !== undefined, true)
  const writesAfterFirst = env.counters.mainTextWrites.length
  const nativeTextBefore = env.counters.actualText(element)
  element.textContent = '乙'.repeat(16)
  assert.equal(env.counters.mainTextWrites.length, writesAfterFirst)
  assert.equal(env.counters.actualText(element), nativeTextBefore)
  assert.equal(element.textContent, '乙'.repeat(16))
  const framesBefore = env.counters.frameReads.length
  assert.equal(element.offsetWidth, 80)
  assert.equal(env.counters.frameReads.length, framesBefore + 1)
  assert.equal(env.counters.mainReads.includes(element), false)
  // 样式变化使镜像不再适用: 回退原生测宽前必须把虚拟文本落回真实 DOM
  parent.computed = { 'font-family': 'monospace', 'font-size': '10px', 'white-space': 'normal' }
  parent.setAttribute('style', 'white-space: normal')
  assert.equal(element.offsetWidth, 5016)
  assert.equal(env.counters.actualText(element), '乙'.repeat(16))
  assert.equal(Object.getOwnPropertyDescriptor(element, 'textContent'), undefined)
  assert.equal(env.counters.mainReads.at(-1), element)
})

// Given 补丁已装并创建 iframe, When 卸载, Then 原型恢复、iframe 移除且可重新安装
test('终端字宽代理_卸载还原原型并清理iframe', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  const proto = env.win.HTMLElement.prototype
  const original = Object.getOwnPropertyDescriptor(proto, 'offsetWidth')?.get
  assert.equal(typeof original, 'function')
  const installed = install(plugin, env)
  assert.equal(installed.installed, true)
  assert.equal(install(plugin, env).installed, false)
  const { element } = makeMeasure(env)
  element.offsetWidth
  const iframe = env.doc.body.children.find((child) => child.tagName === 'IFRAME')
  assert.ok(iframe !== undefined)
  element.textContent = '丙'.repeat(8)
  assert.equal(env.counters.actualText(element).length, 32)
  installed.dispose()
  assert.equal(Object.getOwnPropertyDescriptor(proto, 'offsetWidth')?.get, original)
  assert.equal(iframe.isConnected, false)
  assert.equal(env.counters.frameReads.length, 1)
  assert.equal(Object.getOwnPropertyDescriptor(element, 'textContent'), undefined)
  assert.equal(env.counters.actualText(element), '丙'.repeat(8))
  const readsBefore = env.counters.mainReads.length
  assert.equal(element.offsetWidth, 5008)
  assert.equal(env.counters.mainReads.length, readsBefore + 1)
  assert.equal(env.counters.frameReads.length, 1)
  assert.equal(install(plugin, env).installed, true)
})

// Given 配置关闭, When 安装, Then 不包装原型且测量元素仍走原生
test('终端字宽代理_配置关闭不安装', () => {
  const plugin = loadPlugin()
  const env = createFakeEnv()
  const proto = env.win.HTMLElement.prototype
  const getter = Object.getOwnPropertyDescriptor(proto, 'offsetWidth')?.get
  const result = install(plugin, env, { enabled: false })
  assert.deepEqual(result, { installed: false, reason: 'disabled' })
  assert.equal(Object.getOwnPropertyDescriptor(proto, 'offsetWidth')?.get, getter)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 5032)
  assert.equal(env.counters.createdIframes, 0)
})
