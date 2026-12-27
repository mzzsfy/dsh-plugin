import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const PKG_ID = '@mzzsfy/dsh-bug-perf'
const IFRAME_ID = 'dsh-bug-perf-terminal-width-measure'
const MEASURE_CLASS = 'xterm-char-measure-element'
const MEASURE_TEXT = '中'.repeat(32)
const STORAGE_KEY = 'dsh-bug-perf.terminal-width-measure'

const BASE_COMPUTED = Object.freeze({
  'font-family': 'monospace',
  'font-size': '10px',
  'font-weight': '400',
  'font-style': 'normal',
  'font-stretch': '100%',
  'font-kerning': 'none',
  'font-size-adjust': 'none',
  'font-optical-sizing': 'auto',
  'font-feature-settings': 'normal',
  'font-variation-settings': 'normal',
  'font-variant-caps': 'normal',
  'font-variant-ligatures': 'normal',
  'font-variant-numeric': 'normal',
  'font-variant-east-asian': 'normal',
  'font-variant-position': 'normal',
  'font-variant-alternates': 'normal',
  'letter-spacing': 'normal',
  'word-spacing': 'normal',
  'text-transform': 'none',
  'text-rendering': 'auto',
  'text-indent': '0px',
  'white-space': 'pre',
  'writing-mode': 'horizontal-tb',
  zoom: '1',
  display: 'block',
  direction: 'ltr',
  position: 'absolute',
  'min-width': '0px',
  'max-width': 'none',
  'box-sizing': 'content-box',
  'padding-top': '0px',
  'padding-right': '0px',
  'padding-bottom': '0px',
  'padding-left': '0px',
  'border-top-width': '0px',
  'border-right-width': '0px',
  'border-bottom-width': '0px',
  'border-left-width': '0px',
  'border-top-style': 'none',
  'border-right-style': 'none',
  'border-bottom-style': 'none',
  'border-left-style': 'none',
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

function createMemoryStorage() {
  const values = new Map()
  const calls = { getItem: 0, setItem: 0 }
  return {
    values,
    calls,
    throwOnRead: false,
    throwOnWrite: false,
    getItem(key) {
      calls.getItem += 1
      if (this.throwOnRead) throw new Error('storage read blocked')
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      calls.setItem += 1
      if (this.throwOnWrite) throw new Error('storage write blocked')
      values.set(key, String(value))
    },
    removeItem(key) {
      values.delete(key)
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

function createFakeEnv({ fonts = createFontSet(), computedError, frameWidth, mainWidth, storage } = {}) {
  const counters = {
    mainReads: [],
    frameReads: [],
    frameTexts: [],
    frameWidths: [],
    mainTextWrites: [],
    createdIframes: 0,
    computedCalls: 0,
  }

  const querySelectorAllByClass = (root, selector) => {
    if (!selector.startsWith('.')) return []
    const className = selector.slice(1)
    const matches = []
    const visit = (node) => {
      for (const child of node.children ?? []) {
        if (child.classList?.contains(className)) matches.push(child)
        visit(child)
      }
    }
    visit(root)
    return matches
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
      if (this.ownerDocument === doc) counters.mainTextWrites.push({ element: this, value: this._nativeTextContent })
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
      counters.frameTexts.push(this.textContent)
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
    frameDoc.querySelectorAll = (selector) => querySelectorAllByClass(root, selector)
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
  root.lang = 'zh-CN'
  root.setAttribute('lang', root.lang)
  const body = new MainElement('body', doc)
  root.appendChild(body)
  doc.documentElement = root
  doc.body = body
  doc.querySelectorAll = (selector) => querySelectorAllByClass(root, selector)

  const win = {
    document: doc,
    devicePixelRatio: 1.25,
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

  const timers = new Map()
  let nextTimerId = 0
  const timerApi = {
    pending: () => timers.size,
    runAll: () => {
      let count = 0
      while (timers.size > 0 && count < 100000) {
        const batch = [...timers.values()]
        timers.clear()
        for (const callback of batch) callback()
        count += batch.length
      }
      return count
    },
  }
  win.setTimeout = (callback) => {
    nextTimerId += 1
    timers.set(nextTimerId, callback)
    return nextTimerId
  }
  win.clearTimeout = (id) => { timers.delete(id) }

  const idleCallbacks = new Map()
  let nextIdleId = 0
  const idleApi = {
    pending: () => idleCallbacks.size,
    runAll: ({ timeRemaining = 100, limit = 1000 } = {}) => {
      let count = 0
      while (idleCallbacks.size > 0 && count < limit) {
        const [id, callback] = idleCallbacks.entries().next().value
        idleCallbacks.delete(id)
        callback({ didTimeout: false, timeRemaining: () => timeRemaining })
        count += 1
      }
      return count
    },
  }
  win.requestIdleCallback = (callback) => {
    nextIdleId += 1
    idleCallbacks.set(nextIdleId, callback)
    return nextIdleId
  }
  win.cancelIdleCallback = (id) => { idleCallbacks.delete(id) }

  const listeners = new Map()
  win.addEventListener = (type, callback) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(callback)
  }
  win.removeEventListener = (type, callback) => {
    listeners.get(type)?.delete(callback)
  }
  const events = {
    dispatch: (type) => {
      for (const callback of [...(listeners.get(type) ?? [])]) callback({ type })
    },
  }
  if (storage !== undefined) win.localStorage = storage

  return { win, doc, counters, MainElement, timers: timerApi, idle: idleApi, events }
}

function createCanvasEnv({ canvasWidth, ...options } = {}) {
  const env = createFakeEnv(options)
  const { win, counters } = env
  counters.canvasReads = []
  counters.canvasWidth = canvasWidth ?? (({ text, font }) => text.length * Number.parseFloat(font.match(/[\d.]+px/)?.[0]) / 2)
  win.OffscreenCanvas = class {
    context = {
      font: '10px sans-serif',
      lang: 'inherit',
      direction: 'inherit',
      fontKerning: 'auto',
      textRendering: 'auto',
      measureText(text) {
        const { font, lang, direction, fontKerning, textRendering } = this
        const read = { text, font, lang, direction, fontKerning, textRendering }
        counters.canvasReads.push(read)
        return { width: counters.canvasWidth(read) }
      },
    }

    getContext(type) { return type === '2d' ? this.context : null }
  }
  return env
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

// Given 非整数 DPR, When 分别测量 ASCII 和汉字, Then 各自校验后同类冷字不再触发布局
test('终端字宽代理_Canvas按字符类别校验并还原CSS像素后取整', () => {
  const env = createCanvasEnv({ frameWidth: () => 163, canvasWidth: () => 203.25 })
  const { counters } = env
  install(loadPlugin(), env)
  const { element } = makeMeasure(env)
  for (const [seed, cold] of [['中', '邃'], ['A', 'q']]) {
    const before = counters.frameReads.length
    element.textContent = seed.repeat(32)
    assert.equal(element.offsetWidth, 163)
    const calibrated = counters.frameReads.length
    assert.ok(calibrated > before, `${seed} 所属类别须独立实测校验`)
    element.textContent = cold.repeat(32)
    assert.equal(element.offsetWidth, 163)
    assert.equal(counters.frameReads.length, calibrated, `${cold} 不应再读镜像`)
    const read = counters.canvasReads.find(({ text }) => text === element.textContent)
    assert.ok(read)
    assert.match(read.font, /\b12\.5px\s+monospace\b/)
    assert.equal(read.lang, 'zh-CN')
    assert.equal(read.direction, 'ltr')
    assert.equal(read.fontKerning, 'none')
    const reads = counters.canvasReads.length
    assert.equal(element.offsetWidth, 163)
    assert.equal(counters.canvasReads.length, reads)
    assert.equal(counters.frameReads.length, calibrated)
  }
  assert.equal(counters.mainReads.length, 0)
})

// Given 同类冷字由 Canvas 测得, When 重建元素或刷新页面, Then 缓存先于 Canvas 和镜像命中
test('终端字宽代理_Canvas结果跨元素和跨刷新复用', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const env = createCanvasEnv({ storage })
  const installed = install(plugin, env)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 160)
  const frames = env.counters.frameReads.length
  const text = '鹭'.repeat(32)
  element.textContent = text
  assert.equal(element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, frames)
  const reads = env.counters.canvasReads.length
  assert.equal(makeMeasure(env, { text }).element.offsetWidth, 160)
  assert.equal(env.counters.canvasReads.length, reads)
  assert.equal(env.counters.frameReads.length, frames)
  installed.dispose()

  const reload = createCanvasEnv({ storage })
  install(plugin, reload)
  assert.equal(makeMeasure(reload, { text }).element.offsetWidth, 160)
  assert.equal(reload.counters.createdIframes, 0)
  assert.equal(reload.counters.canvasReads.length, 0)
})

// Given 代表字校验不一致, When 继续读取同类冷字并刷新, Then 只复用镜像实测值
test('终端字宽代理_Canvas校验失败不污染持久化', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const env = createCanvasEnv({ storage, frameWidth: () => 173 })
  const installed = install(plugin, env)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 173)
  assert.ok(env.counters.canvasReads.length > 0)
  const text = '鹭'.repeat(32)
  element.textContent = text
  assert.equal(element.offsetWidth, 173)
  assert.ok(env.counters.frameTexts.includes(text))
  installed.dispose()

  const reload = createCanvasEnv({ storage })
  install(plugin, reload)
  assert.equal(makeMeasure(reload).element.offsetWidth, 173)
  assert.equal(makeMeasure(reload, { text }).element.offsetWidth, 173)
  assert.equal(reload.counters.createdIframes, 0)
  assert.equal(reload.counters.canvasReads.length, 0)
})

// 首字一致不能代表整类；其余代表字有偏差时只禁用相应类别。
test('终端字宽代理_代表字校验失败不影响另一类快速测宽', () => {
  const env = createCanvasEnv({ frameWidth: (el) => el.textContent.startsWith('W') ? 161 : 160 })
  install(loadPlugin(), env)
  const { element } = makeMeasure(env, { text: 'q'.repeat(32) })
  assert.equal(element.offsetWidth, 160)
  element.textContent = 'W'.repeat(32)
  assert.equal(element.offsetWidth, 161)
  element.textContent = MEASURE_TEXT
  assert.equal(element.offsetWidth, 160)
  const reads = env.counters.frameReads.length
  element.textContent = '字'.repeat(32)
  assert.equal(element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, reads)
})

// 同样的样式与文本遇到新的字体代际或文档语言，必须让镜像重新裁决。
test('终端字宽代理_字体加载与页面语言变化时不沿用旧的持久宽度', () => {
  const env = createCanvasEnv({ storage: createMemoryStorage() })
  install(loadPlugin(), env)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 160)
  env.timers.runAll()
  env.counters.frameWidth = () => 170
  env.doc.fonts.dispatch('loadingdone')
  assert.equal(element.offsetWidth, 170)
  env.doc.documentElement.lang = 'ja'
  env.counters.frameWidth = () => 180
  assert.equal(element.offsetWidth, 180)
  assert.equal(env.counters.canvasReads.at(-1).lang, 'ja')
  assert.equal(env.counters.frameReads.at(-1).ownerDocument.documentElement.lang, 'ja')
})

// 旧字体已预热并落盘，字体加载后成功读一次应允许再次预热，避免其他字符一直等到前台实测。
test('终端字宽代理_字体代际变化后重新空闲预热并更新持久缓存', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const env = createCanvasEnv({ storage })
  const installed = install(plugin, env)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 160)
  env.idle.runAll()
  env.timers.runAll()
  env.counters.frameWidth = () => 170
  env.doc.fonts.dispatch('loadingdone')
  assert.equal(element.offsetWidth, 170)
  assert.ok(env.idle.runAll() > 0)
  const before = env.counters.frameReads.length
  const text = '─'.repeat(32)
  element.textContent = text
  assert.equal(element.offsetWidth, 170)
  assert.equal(env.counters.frameReads.length, before)
  installed.dispose()
  const reload = createCanvasEnv({ storage })
  install(plugin, reload)
  assert.equal(makeMeasure(reload, { text }).element.offsetWidth, 170)
  assert.equal(reload.counters.createdIframes, 0)
})

// Given 代表字已通过校验, When 待测字返回集合外的宽度, Then 实测该字而不直接采用或套用代表字宽度
test('终端字宽代理_Canvas遇到未知宽度必须实测', () => {
  const env = createCanvasEnv()
  const { counters } = env
  install(loadPlugin(), env)
  const { element } = makeMeasure(env)
  assert.equal(element.offsetWidth, 160)
  const text = '罄'.repeat(32)
  counters.canvasWidth = () => 225
  counters.frameWidth = () => 187
  element.textContent = text
  assert.equal(element.offsetWidth, 187)
  assert.ok(counters.canvasReads.some((read) => read.text === text))
  assert.equal(counters.frameTexts.at(-1), text)
  const reads = counters.frameReads.length
  assert.equal(element.offsetWidth, 187)
  assert.equal(counters.frameReads.length, reads)
})

// Given Canvas 不可用或创建失败, When 连续读取冷字, Then 仍在镜像内完成测量
test('终端字宽代理_Canvas上下文不可用不关闭镜像', () => {
  for (const OffscreenCanvas of [
    class { getContext() { return null } },
    class { constructor() { throw new Error('canvas blocked') } },
  ]) {
    const env = createFakeEnv()
    env.win.OffscreenCanvas = OffscreenCanvas
    install(loadPlugin(), env)
    const { element } = makeMeasure(env)
    assert.equal(element.offsetWidth, 160)
    element.textContent = '楷'.repeat(32)
    assert.equal(element.offsetWidth, 160)
    assert.equal(env.counters.frameTexts.at(-1), element.textContent)
    assert.equal(env.counters.mainReads.length, 0)
  }
})

// Given Canvas 校验已通过, When 后续测量抛错或返回非有限值, Then 本次和后续镜像测量都可用
test('终端字宽代理_Canvas运行时异常保留镜像服务', () => {
  for (const fail of [() => { throw new Error('measureText failed') }, () => NaN]) {
    const env = createCanvasEnv()
    const { counters } = env
    install(loadPlugin(), env)
    const { element } = makeMeasure(env)
    assert.equal(element.offsetWidth, 160)
    counters.canvasWidth = fail
    counters.frameWidth = () => 181
    element.textContent = '筝'.repeat(32)
    assert.equal(element.offsetWidth, 181)
    assert.ok(counters.canvasReads.some((read) => read.text === element.textContent))
    assert.equal(counters.frameTexts.at(-1), element.textContent)
    element.textContent = 'e\u0301'.repeat(32)
    assert.equal(element.offsetWidth, 181)
    assert.equal(counters.frameTexts.at(-1), element.textContent)
    assert.equal(counters.mainReads.length, 0)
  }
})

// Given 不符合 xterm 单字重复格式或不在安全字符集, When 测宽, Then 不尝试 Canvas
test('终端字宽代理_复杂字符和非标准测量文本只读镜像', () => {
  const env = createCanvasEnv({ frameWidth: () => 171 })
  install(loadPlugin(), env)
  const { element } = makeMeasure(env)
  for (const text of [
    '', 'A'.repeat(31), 'A'.repeat(33), 'A'.repeat(31) + 'B', '甲乙'.repeat(16),
    'e\u0301'.repeat(32), '\u0301'.repeat(32), '\u200d'.repeat(32), '\u{1f680}'.repeat(32),
    '\u3400'.repeat(32), '\u{20000}'.repeat(32), '\u2500'.repeat(32), '\u001f'.repeat(32), '\u007f'.repeat(32),
  ]) {
    element.textContent = text
    assert.equal(element.offsetWidth, 171)
    assert.equal(env.counters.frameTexts.at(-1), text)
    assert.equal(env.counters.canvasReads.length, 0, JSON.stringify(text))
  }
})

// Given 样式无法由 Canvas 等价表达, When 读取重复汉字, Then 保留镜像的排版结果
test('终端字宽代理_非默认间距盒模型和字体特性不尝试Canvas', () => {
  const env = createCanvasEnv({ frameWidth: () => 171 })
  install(loadPlugin(), env)
  for (const computed of [
    { 'letter-spacing': '1px' }, { 'word-spacing': '2px' }, { 'text-indent': '3px' },
    { 'padding-right': '1px' }, { 'border-left-width': '1px', 'border-left-style': 'solid' },
    { 'font-feature-settings': '"liga" 0' }, { 'font-variation-settings': '"wght" 650' },
    { 'font-variant-east-asian': 'full-width' }, { 'font-size-adjust': '0.5' }, { 'font-stretch': '75%' },
  ]) {
    const { element } = makeMeasure(env, { computed })
    const frames = env.counters.frameReads.length
    assert.equal(element.offsetWidth, 171)
    assert.equal(env.counters.frameReads.length, frames + 1, JSON.stringify(computed))
    assert.equal(env.counters.canvasReads.length, 0, JSON.stringify(computed))
  }
})

// Given 已校验的样式, When 字体代际、DPR 或字体栈变化, Then 新条件下重新校验再复用
for (const [change, invalidate] of [
  ['字体代际', (env) => env.doc.fonts.dispatch('loadingdone')],
  ['DPR', (env) => { env.win.devicePixelRatio = 2 }],
  ['字体栈', (env, element) => {
    element.computed = { 'font-family': 'Consolas, monospace' }
    element.setAttribute('style', 'font-family: Consolas, monospace')
  }],
]) {
  test(`终端字宽代理_${change}变化后重新校验Canvas`, () => {
    const env = createCanvasEnv()
    const { counters } = env
    install(loadPlugin(), env)
    const { element } = makeMeasure(env)
    assert.equal(element.offsetWidth, 160)
    const before = counters.frameReads.length
    invalidate(env, element)
    assert.equal(element.offsetWidth, 160)
    const calibrated = counters.frameReads.length
    assert.ok(calibrated > before)
    element.textContent = '麓'.repeat(32)
    assert.equal(element.offsetWidth, 160)
    assert.equal(counters.frameReads.length, calibrated)
    assert.ok(counters.canvasReads.some((read) => read.text === element.textContent))
  })
}

// Given ASCII 已在前台校验, When 空闲预热, Then 可见 ASCII 无额外布局, 符号仍实测且预热结果可命中
test('终端字宽代理_空闲预热共享Canvas校验和宽度缓存', () => {
  const env = createCanvasEnv()
  const { counters } = env
  install(loadPlugin(), env)
  const { element } = makeMeasure(env, { text: 'A'.repeat(32) })
  assert.equal(element.offsetWidth, 160)
  const before = counters.frameTexts.length
  const reads = counters.canvasReads.length
  const writes = counters.mainTextWrites.length
  env.idle.runAll()
  const warmed = counters.canvasReads.slice(reads).find(({ text }) => /^[!-~]/.test(text))
  assert.ok(warmed)
  const prewarmed = counters.frameTexts.slice(before)
  assert.equal(prewarmed.some((value) => /^[!-~]/.test(value)), false)
  assert.ok(prewarmed.includes('\u2500'.repeat(32)))
  assert.equal(counters.mainTextWrites.length, writes)
  const warmedReads = counters.canvasReads.length
  const warmedFrames = counters.frameReads.length
  element.textContent = warmed.text
  assert.equal(element.offsetWidth, 160)
  assert.equal(counters.canvasReads.length, warmedReads)
  assert.equal(counters.frameReads.length, warmedFrames)
})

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

// Given 宽度已经实测并写入 localStorage, When 新页面安装后读取同样样式与文本, Then 直接命中且不创建 iframe
test('终端字宽代理_宽度持久化写入节流且跨刷新命中', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const firstEnv = createFakeEnv({ storage })
  const installed = install(plugin, firstEnv)
  const first = makeMeasure(firstEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(first.element.offsetWidth, 160)
  first.element.textContent = '乙'.repeat(32)
  assert.equal(first.element.offsetWidth, 160)
  assert.equal(firstEnv.counters.frameReads.length, 2)
  assert.equal(storage.calls.setItem, 0)
  assert.equal(firstEnv.timers.pending(), 1)
  firstEnv.timers.runAll()
  assert.equal(storage.calls.setItem, 1)
  assert.equal(storage.values.size, 1)
  const stored = storage.values.get(STORAGE_KEY)
  assert.equal(typeof stored, 'string')
  assert.equal(stored.includes('甲'), false)
  installed.dispose()

  const secondEnv = createFakeEnv({ storage })
  install(plugin, secondEnv)
  const cachedFirst = makeMeasure(secondEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(cachedFirst.element.offsetWidth, 160)
  const cachedSecond = makeMeasure(secondEnv, { text: '乙'.repeat(32), parentComputed: { ...style } })
  assert.equal(cachedSecond.element.offsetWidth, 160)
  assert.ok(Object.getOwnPropertyDescriptor(cachedFirst.element, 'textContent') !== undefined)
  assert.ok(Object.getOwnPropertyDescriptor(cachedSecond.element, 'textContent') !== undefined)
  assert.equal(secondEnv.counters.createdIframes, 0)
  assert.equal(secondEnv.counters.frameReads.length, 0)
  assert.equal(secondEnv.counters.mainReads.length, 0)
  const fresh = makeMeasure(secondEnv, { text: '丙'.repeat(32), parentComputed: { ...style } })
  assert.equal(fresh.element.offsetWidth, 160)
  assert.equal(secondEnv.counters.createdIframes, 1)
  assert.equal(secondEnv.counters.frameReads.length, 1)
})

// Given 持久化里只有旧样式与旧 DPR 的宽度, When 字体大小或 DPR 或文本变化, Then 不误用旧值并重新测量
test('终端字宽代理_持久化按样式DPR与文本分桶', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const seedEnv = createFakeEnv({ storage })
  seedEnv.win.devicePixelRatio = 1
  const seedInstalled = install(plugin, seedEnv)
  const seed = makeMeasure(seedEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(seed.element.offsetWidth, 160)
  seedEnv.timers.runAll()
  seedInstalled.dispose()

  const fontSizeEnv = createFakeEnv({ storage })
  fontSizeEnv.win.devicePixelRatio = 1
  install(plugin, fontSizeEnv)
  const fontSize = makeMeasure(fontSizeEnv, {
    text: '甲'.repeat(32),
    parentComputed: { 'font-family': 'monospace', 'font-size': '12px' },
  })
  assert.equal(fontSize.element.offsetWidth, 192)
  assert.equal(fontSizeEnv.counters.createdIframes, 1)
  assert.equal(fontSizeEnv.counters.frameReads.length, 1)

  const dprEnv = createFakeEnv({ storage })
  dprEnv.win.devicePixelRatio = 2
  install(plugin, dprEnv)
  const dpr = makeMeasure(dprEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(dpr.element.offsetWidth, 160)
  assert.equal(dprEnv.counters.createdIframes, 1)
  assert.equal(dprEnv.counters.frameReads.length, 1)

  const textEnv = createFakeEnv({ storage })
  textEnv.win.devicePixelRatio = 1
  install(plugin, textEnv)
  const differentText = makeMeasure(textEnv, { text: '丁'.repeat(32), parentComputed: { ...style } })
  assert.equal(differentText.element.offsetWidth, 160)
  assert.equal(textEnv.counters.createdIframes, 1)
  assert.equal(textEnv.counters.frameReads.length, 1)
})

// Given 存储内容损坏、写入抛错或访问 localStorage 抛错, When 读取宽度, Then 仍按镜像测宽且不阻断页面
test('终端字宽代理_损坏存储与写入异常安全降级', () => {
  const plugin = loadPlugin()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const broken = createMemoryStorage()
  broken.values.set(STORAGE_KEY, '{broken')
  const brokenEnv = createFakeEnv({ storage: broken })
  install(plugin, brokenEnv)
  const brokenMeasure = makeMeasure(brokenEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(brokenMeasure.element.offsetWidth, 160)
  assert.equal(broken.calls.setItem, 0)
  brokenEnv.timers.runAll()
  assert.equal(broken.calls.setItem, 1)
  assert.doesNotThrow(() => JSON.parse(broken.values.get(STORAGE_KEY)))

  const failing = createMemoryStorage()
  failing.throwOnWrite = true
  const failingEnv = createFakeEnv({ storage: failing })
  install(plugin, failingEnv)
  const failingMeasure = makeMeasure(failingEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(failingMeasure.element.offsetWidth, 160)
  failingEnv.timers.runAll()
  assert.equal(failing.calls.setItem, 1)
  failingMeasure.element.textContent = '丙'.repeat(32)
  assert.equal(failingMeasure.element.offsetWidth, 160)
  assert.equal(failingEnv.counters.frameReads.length, 2)

  const blockedEnv = createFakeEnv()
  Object.defineProperty(blockedEnv.win, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('storage blocked')
    },
  })
  install(plugin, blockedEnv)
  const blockedMeasure = makeMeasure(blockedEnv, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(blockedMeasure.element.offsetWidth, 160)
  blockedEnv.timers.runAll()
  assert.equal(blockedEnv.counters.frameReads.length, 1)

  const invalidStorage = createMemoryStorage()
  const seedEnv = createFakeEnv({ storage: invalidStorage })
  const seedInstalled = install(plugin, seedEnv)
  const seedMeasure = makeMeasure(seedEnv, { text: '丁'.repeat(32), parentComputed: { ...style } })
  assert.equal(seedMeasure.element.offsetWidth, 160)
  seedEnv.timers.runAll()
  seedInstalled.dispose()
  const seeded = JSON.parse(invalidStorage.values.get(STORAGE_KEY))
  const styleSignature = Object.keys(seeded.styles)[0]
  const hash = Object.keys(seeded.styles[styleSignature])[0]
  for (const invalidWidth of [160.5, 2 ** 31]) {
    const corrupted = JSON.parse(invalidStorage.values.get(STORAGE_KEY))
    corrupted.styles[styleSignature][hash] = invalidWidth
    invalidStorage.values.set(STORAGE_KEY, JSON.stringify(corrupted))
    const invalidEnv = createFakeEnv({ storage: invalidStorage })
    const invalidInstalled = install(plugin, invalidEnv)
    const invalidMeasure = makeMeasure(invalidEnv, { text: '丁'.repeat(32), parentComputed: { ...style } })
    assert.equal(invalidMeasure.element.offsetWidth, 160)
    assert.equal(invalidEnv.counters.frameReads.length, 1)
    invalidEnv.timers.runAll()
    const rewritten = JSON.parse(invalidStorage.values.get(STORAGE_KEY))
    assert.equal(rewritten.styles[styleSignature][hash], 160)
    invalidInstalled.dispose()
  }
})

// Given 首个终端已产生一次成功测宽, When 页面空闲, Then 预热常见字符且不改主文档, 刷新后可直接命中
test('终端字宽代理_首次空闲预热常见字符并跨刷新复用', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const env = createFakeEnv({ storage })
  const installed = install(plugin, env)
  const source = makeMeasure(env, { text: '中'.repeat(32), parentComputed: { ...style } })
  assert.equal(source.element.offsetWidth, 160)
  assert.ok(env.idle.pending() > 0)

  // 首次空闲找不到测量样式时, 后续成功测宽仍应重新调度预热
  const querySelectorAll = env.doc.querySelectorAll
  env.doc.querySelectorAll = () => []
  env.idle.runAll()
  env.doc.querySelectorAll = querySelectorAll
  assert.equal(env.idle.pending(), 0)
  const retrigger = makeMeasure(env, { text: 'A'.repeat(32), parentComputed: { ...style } })
  assert.equal(retrigger.element.offsetWidth, 160)
  assert.ok(env.idle.pending() > 0)

  const mainWritesBefore = env.counters.mainTextWrites.length
  env.idle.runAll()
  assert.equal(env.idle.pending(), 0)
  assert.equal(env.counters.mainTextWrites.length, mainWritesBefore)
  assert.ok(env.counters.frameReads.length > 1)

  const framesAfterPrewarm = env.counters.frameReads.length
  const warmed = makeMeasure(env, { text: 'A'.repeat(32), parentComputed: { ...style } })
  assert.equal(warmed.element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, framesAfterPrewarm)
  const lateText = '➿'.repeat(32)
  const late = makeMeasure(env, { text: lateText, parentComputed: { ...style } })
  assert.equal(late.element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, framesAfterPrewarm)
  const coldText = '汉'.repeat(32)
  const cold = makeMeasure(env, { text: coldText, parentComputed: { ...style } })
  assert.equal(cold.element.offsetWidth, 160)
  assert.equal(env.counters.frameReads.length, framesAfterPrewarm + 1)
  env.timers.runAll()
  installed.dispose()

  const reloadEnv = createFakeEnv({ storage })
  install(plugin, reloadEnv)
  const hit = makeMeasure(reloadEnv, { text: 'A'.repeat(32), parentComputed: { ...style } })
  assert.equal(hit.element.offsetWidth, 160)
  assert.equal(reloadEnv.counters.createdIframes, 0)
  assert.equal(reloadEnv.counters.frameReads.length, 0)
  const reloadedLate = makeMeasure(reloadEnv, { text: lateText, parentComputed: { ...style } })
  assert.equal(reloadedLate.element.offsetWidth, 160)
  assert.equal(reloadEnv.counters.createdIframes, 0)
  assert.equal(reloadEnv.counters.frameReads.length, 0)
  const reloadedCold = makeMeasure(reloadEnv, { text: coldText, parentComputed: { ...style } })
  assert.equal(reloadedCold.element.offsetWidth, 160)
  assert.equal(reloadEnv.counters.createdIframes, 0)
  assert.equal(reloadEnv.counters.frameReads.length, 0)
  reloadEnv.idle.runAll()
  assert.equal(reloadEnv.counters.frameReads.length, 0)
})

// Given 预热已排队但尚未执行, When 卸载, Then 取消预热并同步落盘一次, 不再读取镜像
test('终端字宽代理_卸载取消未执行的预热并同步落盘', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const env = createFakeEnv({ storage })
  const installed = install(plugin, env)
  const source = makeMeasure(env, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(source.element.offsetWidth, 160)
  assert.ok(env.idle.pending() > 0)
  assert.ok(env.timers.pending() > 0)
  installed.dispose()
  assert.equal(env.idle.pending(), 0)
  assert.equal(env.timers.pending(), 0)
  assert.equal(storage.calls.setItem, 1)
  assert.equal(env.counters.frameReads.length, 1)
})

// Given 测量后防抖写入尚未到期, When 页面 pagehide, Then 立即同步落盘且不重复写入
test('终端字宽代理_pagehide立即落盘', () => {
  const plugin = loadPlugin()
  const storage = createMemoryStorage()
  const style = { 'font-family': 'monospace', 'font-size': '10px' }
  const env = createFakeEnv({ storage })
  const installed = install(plugin, env)
  const source = makeMeasure(env, { text: '甲'.repeat(32), parentComputed: { ...style } })
  assert.equal(source.element.offsetWidth, 160)
  assert.equal(storage.calls.setItem, 0)
  env.events.dispatch('pagehide')
  assert.equal(storage.calls.setItem, 1)
  assert.equal(env.timers.pending(), 0)
  installed.dispose()
  assert.equal(storage.calls.setItem, 1)
})
