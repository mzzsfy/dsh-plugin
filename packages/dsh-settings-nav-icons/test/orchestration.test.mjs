// 编排层契约测试:registerIcons 输入校验/幂等/持久化、队列三态与时序、启停生命周期、
// 单元格与头像槽编排、逐项异常隔离。加载 client.js 全文,window/document 以桩注入。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import * as logic from '../src/logic.mjs'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_ID = '@mzzsfy/dsh-settings-nav-icons'

const SELECTOR_ICON_SLOT = '[data-slot="settings.section.icon"]'
const SELECTOR_AV = '[class$="_av"]'
const SELECTOR_MARKED = '[data-navic]'
const SELECTOR_LIST_MARK = '[data-navic-list]'
const ATTR_LIST = 'data-navic-list'
const NAVLIST_SCROLL_CSS = '@media (min-width:768px){[data-navic-list]{flex:1 1 0;min-height:0;overflow-y:auto;scrollbar-width:thin}}'

function fakeRaf() {
  const pending = new Map()
  let nextId = 1
  return {
    requestAnimationFrame(cb) { const id = nextId++; pending.set(id, cb); return id },
    cancelAnimationFrame(id) { pending.delete(id) },
    flush() { const cbs = [...pending.values()]; pending.clear(); cbs.forEach((cb) => cb()) },
    size() { return pending.size },
  }
}

// 官方 svg 桩:gear 模拟官方齿轮路径('legacy'=0.1.x 内联 / 'rc1'=0.1.7
// primitives 齿体 / 'sprite'=0.2.2 sprite 引用形态 / true 同 legacy),否则为
// 无路径原生图形;内容改写制下 applyDecision 直接写 innerHTML(桩以 innerHTML
// 属性承接)与 dataset.navic
function makeOfficialSvg({ gear = 'legacy' } = {}) {
  const GEAR_PREFIXES = { legacy: 'M14.0861', rc1: 'M13.0107 7.79377' }
  const prefix = gear === true ? GEAR_PREFIXES.legacy : GEAR_PREFIXES[gear]
  const spriteRef = gear === 'sprite'
  const svg = {
    tagName: 'svg',
    dataset: { navic: '' },
    style: { display: '' },
    innerHTML: '',
    remove() {},
    contains(node) { return node === this },
    getAttribute(name) { return spriteRef && name === 'data-icon' ? 'dsw-icon-settings-outline-medium' : null },
    querySelector(sel) {
      if (spriteRef) return sel.includes('#dsw-icon-settings-outline') ? { nodeName: 'use' } : null
      return prefix !== undefined && sel.includes(prefix) ? {} : null
    },
  }
  return svg
}

// 导航格子结构桩(与宿主 JSX 同形):button 内两个子节点 = 图标槽 + label 文本;
// 图标槽含渲染器输出的 data-slot 锚点,格子定位只经该锚点,不碰任何类名。
// 内容改写制下不产生注入节点,remove 语义仅服务于 0.1.x 升级残留清理路径。
function makeList() {
  const list = { attrs: {} }
  list.setAttribute = (name, value) => { list.attrs[name] = value }
  list.hasAttribute = (name) => Object.hasOwn(list.attrs, name)
  list.removeAttribute = (name) => { delete list.attrs[name] }
  return list
}

function makeCell(label, { gear = 'legacy', navic = '', list = makeList() } = {}) {
  const cell = { dataset: {}, injectedCount: 0, svgs: [], lastElementChild: { textContent: label }, parentElement: list }
  const official = makeOfficialSvg({ gear })
  if (navic) official.dataset.navic = navic
  official.remove = () => {
    const index = cell.svgs.indexOf(official)
    if (index >= 0) cell.svgs.splice(index, 1)
  }
  official.insertAdjacentHTML = (position, html) => {
    const injected = {
      dataset: { navic: '1' },
      hidden: false,
      html,
      remove() {
        const index = cell.svgs.indexOf(injected)
        if (index >= 0) cell.svgs.splice(index, 1)
      },
      querySelector: () => null,
    }
    cell.svgs.push(injected)
    cell.injectedCount += 1
  }
  cell.official = official
  cell.svgs.push(official)
  cell.iconAnchor = { closest: (sel) => (sel === 'button' ? cell : null) }
  cell.matches = (sel) => sel !== SELECTOR_AV
  cell.closest = (sel) => (sel === 'button' ? cell : null)
  cell.querySelector = (sel) => (sel === SELECTOR_ICON_SLOT ? cell.iconAnchor : null)
  cell.querySelectorAll = (sel) => {
    if (sel === 'svg') return cell.svgs
    if (sel === '[data-navic="1"]') return cell.svgs.filter((s) => s !== official && s.dataset.navic === '1')
    return []
  }
  return cell
}

// 头像槽桩:原子节点 + 所在行 + 父容器(applyAvatar 经父容器扫描行内注入);
// injected 物化为真实兄弟节点:decideAvatar 的幂等判据只看槽的下一元素。
// rowFound=false 模拟 row1 锚点缺失
function makeAvatar({ name = 'plugin', rowFound = true, navic = '' } = {}) {
  const av = {
    tagName: 'IMG',
    dataset: { navic },
    hidden: false,
    style: { display: '' },
    injectedCount: 0,
    rowFound,
    name,
    matches() { return true },
    closest(sel) { return av.rowFound && sel.includes('_row1') ? av.row1 : null },
    insertAdjacentHTML(position, html) {
      av.injectedCount += 1
      av.lastInjectedHtml = html
      const injected = {
        dataset: { navic: '1' },
        innerHTML: html,
        remove() {
          const at = av.parentInjections.indexOf(injected)
          if (at >= 0) av.parentInjections.splice(at, 1)
        },
      }
      // 注入紧跟槽体:数组首位即槽的下一元素(幂等判据只看邻接节点)
      av.parentInjections.unshift(injected)
    },
    get nextElementSibling() {
      return av.parentInjections.length === 0 ? null : av.parentInjections[0]
    },
    parentElement: {
      querySelectorAll(sel) {
        // 模拟 DOM 查询:仅返回真正带标记的兄弟节点
        return sel === '[data-navic="1"]' ? av.parentInjections.filter((n) => n.dataset.navic === '1') : []
      },
    },
    parentInjections: [],
    row1: {
      querySelector(sel) { return sel.includes('_nm') && av.name !== '' ? { textContent: av.name } : null },
    },
  }
  return av
}

function fakeDocument() {
  const doc = {
    body: {},
    marked: [],
    cells: [],
    avatars: [],
    // 生命周期事件序:锁定"样式注入先于观察器挂载"的顺序契约
    events: [],
    head: {
      children: [],
      appendChild(el) { doc.head.children.push(el); doc.events.push('style') },
    },
    createdStyles: [],
    listeners: {},
    createElement(tag) {
      const el = {
        tag,
        textContent: '',
        children: [],
        className: '',
        value: '',
        placeholder: '',
        innerHTML: '',
        attrs: {},
        setAttribute(name, value) { el.attrs[name] = value },
        appendChild(child) { el.children.push(child) },
        focus() { el.focused = true },
        addEventListener(type, fn) { el.handlers[type] = fn },
        handlers: {},
        classList: {
          add(cls) { el.classes.add(cls) },
          remove(cls) { el.classes.delete(cls) },
        },
        classes: new Set(),
        remove() {
          const list = doc.bodyChildren
          const at = list.indexOf(el)
          if (at >= 0) list.splice(at, 1)
          doc.createdStyles.splice(doc.createdStyles.indexOf(el), 1)
          doc.head.children.splice(doc.head.children.indexOf(el), 1)
        },
      }
      if (tag === 'style') doc.createdStyles.push(el)
      return el
    },
    bodyChildren: [],
    addEventListener(type, fn) {
      ;(doc.listeners[type] ??= []).push(fn)
    },
    removeEventListener(type, fn) {
      const list = doc.listeners[type] ?? []
      const at = list.indexOf(fn)
      if (at >= 0) list.splice(at, 1)
    },
    dispatch(type, event) {
      for (const fn of [...(doc.listeners[type] ?? [])]) fn(event)
    },
    querySelectorAll(sel) {
      if (sel === SELECTOR_ICON_SLOT) return doc.cells.map((cell) => cell.iconAnchor)
      if (sel === SELECTOR_AV) return doc.avatars
      if (sel === SELECTOR_MARKED) return doc.marked
      // 列表标记查询服务于 stop 清理:从已登记格子反推父容器
      if (sel === SELECTOR_LIST_MARK) {
        const lists = []
        for (const cell of doc.cells) {
          const list = cell.parentElement
          if (list !== undefined && list.hasAttribute(ATTR_LIST) && lists.indexOf(list) < 0) lists.push(list)
        }
        return lists
      }
      return []
    },
  }
  doc.body.appendChild = (el) => { doc.bodyChildren.push(el) }
  return doc
}

// 加载 client.js 全文到独立 window/document 环境,返回模块句柄(console 警告被记录)
function loadClient() {
  const src = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
  const raf = fakeRaf()
  const warns = []
  const observed = []
  const observers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      observers.push(this)
    }
    observe(...args) { observed.push(args); if (doc.events) doc.events.push('observe') }
    disconnect() { observed.length = 0 }
    takeRecords() { return [] }
  }
  const win = {
    __ModuleLoader__: { load(mod) { win.__loaded = mod } },
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
  }
  const doc = fakeDocument()
  new Function('window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'console', src)(
    win, doc, FakeMutationObserver, raf.requestAnimationFrame, raf.cancelAnimationFrame,
    { warn: (...parts) => warns.push(parts.join(' ')), error() {}, log() {} },
  )
  assert.equal(win.__loaded.id, CLIENT_ID, 'client.js 应自注册')
  return { win, doc, raf, observed, observers, warns }
}

// 应用插件 effect,返回卸载函数
function boot(mod, doc) {
  const disposers = []
  mod.factory(() => {}).apply({ effect(fn) { disposers.push(fn()) } })
  return () => disposers.forEach((dispose) => dispose())
}

test('boot 观察:body 目标与四开关齐全,卸载后断开', () => {
  const { win, doc, observed } = loadClient()
  const unload = boot(win.__loaded, doc)
  try {
    assert.equal(observed.length, 1, '恰一次 observe')
    assert.equal(observed[0][0], doc.body, '观察目标是 body')
    assert.deepEqual(observed[0][1], { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style'] }, '四开关齐全(style 属性域精确)')
  } finally {
    unload()
  }
  assert.equal(observed.length, 0, '卸载后 disconnect')
})

test('启动样式:滚动样式注入 head,卸载移除,重装恢复,先于观察器挂载', () => {
  const { win, doc, observed } = loadClient()
  assert.equal(doc.createdStyles.length, 0, '启动前无注入')
  const unload = boot(win.__loaded, doc)
  try {
    assert.equal(doc.createdStyles.length, 1, '恰一次注入(滚动)')
    assert.ok(doc.createdStyles.some((el) => el.textContent === NAVLIST_SCROLL_CSS), '滚动规则与实现同源')
    assert.ok(doc.createdStyles.every((el) => el.attrs['data-plugin'] === '@mzzsfy/dsh-settings-nav-icons'), '样式自带 data-plugin,防宿主 claimStyles 误归属后随他插件 HMR 整批误删')
    assert.equal(doc.head.children.length, 1, '样式挂载在 head')
    assert.deepEqual(doc.events, ['style', 'observe'], '样式注入先于观察器挂载')
    unload()
    assert.equal(doc.createdStyles.length, 0, '卸载后移除')
    assert.equal(doc.head.children.length, 0, 'head 无残留')
    const unload2 = boot(win.__loaded, doc)
    try {
      assert.equal(doc.createdStyles.length, 1, '重装恢复注入')
    } finally {
      unload2()
    }
    assert.equal(doc.createdStyles.length, 0, '二次卸载移除')
  } finally {
    unload()
  }
})

test('启动样式代际:HMR 不卸载重评估由新实例代拆,旧形槽跨版本容忍', () => {
  // HMR 路径:旧实例未 stop 直接二次 boot(新实例读槽代拆上一代样式)
  const { win, doc } = loadClient()
  const unload1 = boot(win.__loaded, doc)
  const oldStyles = [...doc.createdStyles]
  const unload2 = boot(win.__loaded, doc)
  try {
    assert.equal(doc.createdStyles.length, 1, '代拆后恰一份样式')
    assert.equal(doc.head.children.length, 1, 'head 无旧代残留')
    for (const old of oldStyles) {
      assert.ok(!doc.createdStyles.includes(old), '旧代样式被替换')
    }
    unload2()
    assert.equal(doc.createdStyles.length, 0, '新实例卸载后干净')
  } finally {
    unload1()
    unload2()
  }

  // 升级路径:上一代是旧版本槽(无 scrollStyle 字段),代拆不得抛错
  const { win: win2, doc: doc2 } = loadClient()
  win2[Symbol.for('@mzzsfy/dsh-settings-nav-icons')] = { observer: null, rafId: 0 }
  const unload3 = boot(win2.__loaded, doc2)
  try {
    assert.equal(doc2.createdStyles.length, 1, '旧形槽不阻塞注入')
  } finally {
    unload3()
  }
})

test('registerIcons 输入校验:数组与空值拒收', () => {
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  raf.flush() // 排空启动期自声明的重贴,后续断言只看本次入参的增量
  try {
    win.__navicIcons.register(['bell'])
    win.__navicIcons.register(null)
    win.__navicIcons.register('bell')
    assert.deepEqual(Object.keys(win.__navicIconDeclarations ?? {}), ['dsh-settings-nav-icons'], '非法入参不写入注册表(仅启动期自声明在场)')
    assert.equal(raf.size(), 0, '非法入参不触发重贴')
    assert.equal(doc.marked.length, 0)
  } finally {
    unload()
  }
})

test('registerIcons:归一化精确等值,__proto__ 键跳过,非法值撤销,同值幂等', () => {
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  try {
    win.__navicIcons.register({ bell: 'bell' })
    assert.equal(win.__navicIconDeclarations.bell, logic.GLYPHS.bell, 'glyph 名归一化为 svg,与 logic 同源')
    raf.flush()
    const rafCount = raf.size()
    win.__navicIcons.register({ bell: 'bell' })
    assert.equal(raf.size(), rafCount, '同值重复注册不触发重贴')
    win.__navicIcons.register({ __proto__: 'bell', wrench: 'wrench' })
    assert.equal(win.__navicIconDeclarations.bell, logic.GLYPHS.bell, '原型键不覆盖既有声明')
    assert.equal(win.__navicIconDeclarations.wrench, logic.GLYPHS.wrench, '合法值写入')
    win.__navicIcons.register({ wrench: 42 })
    assert.equal(win.__navicIconDeclarations.wrench, undefined, '非法值撤销声明')
    assert.ok(raf.size() > rafCount, '撤销后触发重贴')
  } finally {
    unload()
  }
})

test('registerIcons:受影响 nav svg 就地重写内容,无关记账保留,纯标记不误清', () => {
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  try {
    const hit = { tagName: 'svg', dataset: { navic: '目标分区' }, innerHTML: '' }
    const other = { tagName: 'svg', dataset: { navic: '无关分区' }, innerHTML: '' }
    const avMark = { dataset: { navic: '无关插件' } }
    const svgMark = { dataset: { navic: '1' } }
    doc.marked.push(hit, other, avMark, svgMark)
    win.__navicIcons.register({ 目标分区: 'bell' })
    raf.flush()
    assert.equal(hit.innerHTML, logic.svgInner(logic.GLYPHS.bell), '受影响 nav svg 内容就地重写')
    assert.equal(hit.dataset.navic, '目标分区', 'nav svg 记账保留(清账会令 isGear 失配)')
    assert.equal(other.innerHTML, '', '无关 nav svg 不重写')
    assert.equal(other.dataset.navic, '无关分区', '无关记账保留')
    assert.equal(avMark.dataset.navic, '无关插件', '头像槽记账不误清')
    assert.equal(svgMark.dataset.navic, '1', 'svg 纯标记不误清')
  } finally {
    unload()
  }
})

test('队列三态:启动前排队消化,启动后直通,卸载后重归排队', () => {
  const { win, doc, raf } = loadClient()
  win.__navicIconQueue = [{ queued: 'bell' }]
  const unload = boot(win.__loaded, doc)
  try {
    assert.equal(win.__navicIconDeclarations.queued, logic.GLYPHS.bell, '启动前排队条目被消化(值为归一化 svg)')
    assert.equal(typeof win.__navicIconQueue.push, 'function', '队列替换为直通桩')
    win.__navicIcons.register({ direct: 'wrench' })
    assert.equal(win.__navicIconDeclarations.direct, logic.GLYPHS.wrench, '启动后 push 直通')
    unload()
    assert.deepEqual(win.__navicIconQueue, [], '卸载后队列恢复数组形态')
    raf.flush()
    win.__navicIconQueue.push({ after: 'bell' })
    assert.equal(win.__navicIconDeclarations.after, undefined, '卸载后 push 仅排队不生效')
    assert.equal(raf.size(), 0, '卸载后不驱动 DOM')
    const unload2 = boot(win.__loaded, doc)
    try {
      assert.equal(win.__navicIconDeclarations.after, logic.GLYPHS.bell, '重装后排队声明生效')
    } finally {
      unload2()
    }
  } finally {
    unload()
  }
})

test('队列时序:畸形条目不中断排空,同键后者覆盖,排空先于首扫', () => {
  const cell = makeCell('目标分区')
  const { win, doc, raf, warns } = loadClient()
  win.__navicIconQueue = [null, '畸形', ['数组'], { 目标分区: 'spark' }, { 目标分区: 'bell' }]
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    assert.equal(win.__navicIconDeclarations.目标分区, logic.GLYPHS.bell, '同键后者覆盖')
    assert.ok(cell.official.innerHTML.length > 0, '排空先于首扫:队列声明直接参与首帧改写')
    assert.equal(cell.official.dataset.navic, '目标分区', '首帧已完成改写')
    assert.ok(warns.length >= 3, '畸形条目逐条告警但不中断')
    raf.flush()
    assert.equal(cell.svgs.length, 1, '二扫幂等,不产生新节点')
  } finally {
    unload()
  }
})

test('卸载:__navicIcons 删除,rAF 取消,异常不外抛', () => {
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  raf.flush() // 排空启动期自声明的重贴,断言只看本次注册的增量
  win.__navicIcons.register({ bell: 'bell' })
  assert.equal(raf.size(), 1, '重贴已排定')
  unload()
  assert.equal(win.__navicIcons, undefined, '注册入口删除')
  assert.equal(raf.size(), 0, '已排定 rAF 取消')
  assert.equal(win.__navicIconDeclarations.bell, logic.GLYPHS.bell, '声明持久层保留(重装恢复)')
})

test('声明持久层:重装恢复走安全门,同值注册幂等,恶意值不参与贴图', () => {
  const evilCell = makeCell('evil')
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  win.__navicIcons.register({ persisted: 'bell' })
  unload()
  // 模拟外部篡改持久层:带事件属性的自定义 svg 恢复时必须被闸门拦下
  win.__navicIconDeclarations = { persisted: logic.GLYPHS.bell, evil: '<svg onload="x"></svg>' }
  const rafBefore = raf.size()
  doc.cells.push(evilCell)
  const unload2 = boot(win.__loaded, doc)
  try {
    assert.equal(win.__navicIconDeclarations.persisted, logic.GLYPHS.bell, '新实例恢复声明')
    win.__navicIcons.register({ persisted: 'bell' })
    assert.equal(raf.size(), rafBefore, '恢复后同值注册幂等短路')
    raf.flush()
    assert.notEqual(evilCell.official.innerHTML, '<svg onload="x"></svg>', '恶意声明未过闸')
    assert.equal(
      evilCell.official.innerHTML,
      logic.svgInner(logic.FALLBACK[logic.poolIndexOf('evil')]),
      '恶意声明未过闸,贴图走默认管线',
    )
  } finally {
    unload2()
  }
})

// P1-13:属性级载荷(style / fill 外链 url / xlink:href / href / onload / SMIL)
// 走真实 register 入口同样被拒;合法本地渐变引用照常生效——安全门是四重白名单
// 而非一刀切,能力边界见 README「声明机制」。
test('registerIcons 属性门:属性级载荷拒收,合法本地渐变声明生效', () => {
  const cell = makeCell('目标分区')
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  const payloads = [
    '<svg><path style="background:url(https://evil.example/x)" d="M0 0L1 1"/></svg>',
    '<svg style="position:fixed"><path d="M0 0L1 1"/></svg>',
    '<svg><path fill="url(https://evil.example/p.svg#g)" d="M0 0L1 1"/></svg>',
    '<svg><path stroke="url(//evil.example/p.svg#g)" d="M0 0L1 1"/></svg>',
    '<svg><path xlink:href="https://evil.example/x.svg#a" d="M0 0L1 1"/></svg>',
    '<svg><path href="https://evil.example/x.svg#a" d="M0 0L1 1"/></svg>',
    '<svg onload="alert(1)"></svg>',
    '<svg><animate attributeName="href" to="https://evil.example/x.svg#a"/></svg>',
    '<svg><style>@import url("https://evil.example/x.css")</style></svg>',
  ]
  try {
    raf.flush()
    doc.marked.push(cell.official) // 假文档的 [data-navic] 查询走登记表,记账节点入表
    for (const payload of payloads) {
      win.__navicIcons.register({ 目标分区: payload })
      assert.equal(win.__navicIconDeclarations.目标分区, undefined, '载荷未过门: ' + payload)
    }
    raf.flush()
    assert.equal(
      cell.official.innerHTML,
      logic.svgInner(logic.FALLBACK[logic.poolIndexOf('目标分区')]),
      '载荷未过门时贴图走默认兜底,畸形属性未进入官方 svg',
    )
    const gradient = '<svg><defs><linearGradient id="g"><stop offset="0" stop-color="#0af"/><stop offset="1" stop-color="currentColor"/></linearGradient></defs><path fill="url(#g)" d="M0 0L1 1"/></svg>'
    win.__navicIcons.register({ 目标分区: gradient })
    raf.flush()
    assert.equal(win.__navicIconDeclarations.目标分区, gradient, '合法声明归一化写入')
    assert.equal(cell.official.innerHTML, logic.svgInner(gradient), '合法声明就地生效')
    assert.equal(cell.official.dataset.navic, '目标分区', '记账保留')
  } finally {
    unload()
  }
})

// 零绘制声明(空 svg / 仅 defs / 仅 title+desc / 几何缺失)不是图标:声明被撤销,
// 官方齿轮与头像槽都回落默认管线。历史缺陷是零绘制值过门 → svgInner 得空串 →
// 写进官方 innerHTML 且记账后永久空白(nav 槽)与空注入(头像槽)。
test('零绘制声明回落默认管线:nav 槽与头像槽都不写空内容,且撤销声明后可自愈', () => {
  const cell = makeCell('目标分区')
  const av = makeAvatar({ name: '零绘制插件' })
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  doc.avatars.push(av)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    // 假文档的 [data-navic] 查询走登记表:真实 DOM 里两处记账节点都会被查到
    doc.marked.push(cell.official, av)
    const navDefault = logic.svgInner(logic.FALLBACK[logic.poolIndexOf('目标分区')])
    const avatarDefault = logic.themedIcon('零绘制插件')
    assert.equal(avatarDefault, logic.GLYPHS.cube, '头像槽默认管线命中「插件」关键词(非哈希,防断言自证)')
    const zeroDraw = [
      '<svg width="16" height="16" viewBox="0 0 16 16"></svg>',
      '<svg><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs></svg>',
      '<svg><defs><path d="M0 0L1 1"/></defs></svg>',
      '<svg><title>零绘制</title><desc>说明</desc></svg>',
      '<svg><path/></svg>',
      '<svg><path d="M0 0"/></svg>',
    ]
    win.__navicIcons.register({ 目标分区: 'bell', 零绘制插件: 'wrench' })
    raf.flush()
    assert.equal(cell.official.innerHTML, logic.svgInner(logic.GLYPHS.bell), '合法声明生效(nav 槽)')
    assert.equal(av.lastInjectedHtml, logic.GLYPHS.wrench, '合法声明生效(头像槽)')
    for (const markup of zeroDraw) {
      win.__navicIcons.register({ 目标分区: markup, 零绘制插件: markup })
      assert.equal(win.__navicIconDeclarations.目标分区, undefined, 'nav 槽零绘制声明未入注册表: ' + markup)
      assert.equal(win.__navicIconDeclarations.零绘制插件, undefined, '头像槽零绘制声明未入注册表: ' + markup)
      raf.flush()
      assert.equal(cell.official.innerHTML, navDefault, 'nav 槽回落默认管线且非空: ' + markup)
      assert.equal(av.lastInjectedHtml, avatarDefault, '头像槽回落默认管线: ' + markup)
      assert.notEqual(logic.svgInner(av.lastInjectedHtml), '', '头像槽注入内容非空')
      assert.equal(cell.official.dataset.navic, '目标分区', 'nav 槽记账保留')
      assert.equal(av.dataset.navic, '零绘制插件', '头像槽记账保留')
    }
  } finally {
    unload()
  }
})

// 旧版本写在页面上的零绘制记账(navic 相等、内容为空/仅 defs/仅 title)必须自愈,
// 只认 innerHTML==='' 会把非空的 defs/title 残留判成已完成改写而永久空白
test('零绘制残留记账自愈:空壳/仅 defs/仅 title 的旧内容按默认管线重写', () => {
  const staleCases = ['', '<defs><path d="M0 0L1 1"/></defs>', '<title>零绘制</title>']
  for (const stale of staleCases) {
    const cell = makeCell('目标分区', { gear: 'legacy', navic: '目标分区' })
    const { win, doc, raf } = loadClient()
    doc.cells.push(cell)
    cell.official.innerHTML = stale
    const unload = boot(win.__loaded, doc)
    try {
      raf.flush()
      assert.equal(
        cell.official.innerHTML,
        logic.svgInner(logic.FALLBACK[logic.poolIndexOf('目标分区')]),
        '零绘制残留被默认管线图形替换: ' + JSON.stringify(stale),
      )
      win.__navicIcons.register({ 触发二扫: 'bell' })
      raf.flush()
      assert.equal(cell.official.dataset.navic, '目标分区', '重写后记账不变')
    } finally {
      unload()
    }
  }
})

// 头像槽幂等旧判据只看记账 + 行内隐藏:注入节点被 React 摘掉或内容为空壳时不再重贴
test('头像槽自愈:注入节点被摘掉或为空壳时重贴并回归幂等', () => {
  const av = makeAvatar({ name: 'plugin-a' })
  const { win, doc, raf } = loadClient()
  doc.avatars.push(av)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    const expected = logic.themedIcon('plugin-a')
    assert.equal(av.injectedCount, 1, '首帧注入')
    assert.equal(av.lastInjectedHtml, expected)
    // React 重渲染摘掉注入节点:记账与行内隐藏都还在
    av.parentInjections.length = 0
    win.__navicIcons.register({ 触发重扫: 'bell' })
    raf.flush()
    assert.equal(av.injectedCount, 2, '注入节点丢失后重贴')
    assert.equal(av.lastInjectedHtml, expected)
    // 旧版本零绘制声明写下的空壳注入
    av.parentInjections.length = 0
    av.parentInjections.push({ dataset: { navic: '1' }, innerHTML: '', remove() {} })
    win.__navicIcons.register({ 触发三扫: 'bell' })
    raf.flush()
    assert.equal(av.injectedCount, 3, '空壳注入后重贴')
    // 注入内容可绘制后回归幂等
    win.__navicIcons.register({ 触发四扫: 'bell' })
    raf.flush()
    assert.equal(av.injectedCount, 3, '正常注入后不再重贴')
    assert.equal(av.dataset.navic, 'plugin-a', '记账不变')
    assert.equal(av.style.display, 'none', '行内隐藏保持')
  } finally {
    unload()
  }
})

test('恢复守卫:持久层被写成数组/字符串/null 时跳过恢复且不抛,注册功能不受损', () => {
  for (const bad of [['bell'], 'bell', null]) {
    const { win, doc } = loadClient()
    win.__navicIconDeclarations = bad
    const unload = boot(win.__loaded, doc)
    try {
      win.__navicIcons.register({ k: 'bell' })
      assert.equal(win.__navicIconDeclarations.k, logic.GLYPHS.bell, '坏形态 ' + JSON.stringify(bad) + ' 不影响注册')
    } finally {
      unload()
    }
  }
})

test('replacePass:官方齿轮 svg 内容改写 + 记账,不建节点,再扫幂等', () => {
  const cell = makeCell('插件市场')
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.ok(cell.official.innerHTML.length > 0, '官方 svg 内容被改写')
    assert.equal(cell.svgs.length, 1, '不新建 svg 节点')
    assert.equal(cell.official.dataset.navic, '插件市场', '记账在官方 svg 上')
    win.__navicIcons.register({ 触发二扫: 'bell' })
    raf.flush()
    assert.equal(cell.svgs.length, 1, '幂等:再扫无新节点')
    assert.equal(cell.official.dataset.navic, '插件市场')
  } finally {
    unload()
  }
})

// 0.2.2-rc.1 官方图标改 sprite 引用形态(use[href^="#dsw-icon-settings-outline"]),
// 内联齿体 path 消失,旧 path 前缀识别全部落空 → 全部格子判非齿轮零动作(生产
// 实爆:__navicIcons 在场、17 cell 零标记零替换)。sprite 形态必须等同齿轮强补。
test('replacePass:0.2.2 sprite 形态齿轮等同识别并改写(legacy/rc1 之外第三代)', () => {
  for (const gear of ['legacy', 'rc1', 'sprite']) {
    const cell = makeCell('插件市场', { gear })
    const { win, doc, raf } = loadClient()
    doc.cells.push(cell)
    const unload = boot(win.__loaded, doc)
    try {
      raf.flush()
      assert.ok(cell.official.innerHTML.length > 0, gear + ' 形态识别为齿轮并改写')
      assert.equal(cell.official.dataset.navic, '插件市场', gear + ' 形态记账正常')
    } finally {
      unload()
    }
  }
})

// 非齿轮语义 sprite(官方分区原生图形)仍不强补:只放行 settings-outline 语义
test('replacePass:非齿轮 sprite(官方语义图标)仍零动作', () => {
  const cell = makeCell('模型', { gear: 'none' })
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.innerHTML.length, 0, '非齿轮不强补')
    assert.equal(cell.official.dataset.navic, '', '无记账')
  } finally {
    unload()
  }
})

// 我方改写残留 + 第三方自供图:第三方(如 dshmarket mask 插头)自己供图的格,
// 本包此前的改写残留必须回退——恢复官方原样(data-icon sprite 重建)、清记账
// 留 yield 永不重入;第三方改的图标非官方默认形态,一律不管。
test('replacePass:第三方自供图行回退我方残留恢复官方原样', () => {
  const cell = makeCell('插件市场', { gear: 'sprite', navic: '插件市场' })
  cell.dataset.marketNavIcon = ''
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.dataset.navic, undefined, '记账清除')
    assert.equal(cell.official.dataset.navicYield, '插件市场', '留 yield 永不重入')
    assert.equal(cell.official.innerHTML, '<use href="#dsw-icon-settings-outline-medium"></use>', '官方 sprite 原样重建')
    assert.deepEqual(Object.keys(cell.official.dataset).sort(), ['navicYield'], '回退后三条 data-* 只剩 yield(navic 删、无备份)')
  } finally {
    unload()
  }
})

// 残留清理在裁决入口且无条件:外部供给格/让位格不产生决策,清理不能挂在 apply 之后。
// 0.1.x 注入制的兄弟节点(data-navic="1")在这两类格上若无此入口就永久残留双图。
test('replacePass:外部供给格与 yield 格无决策时残留也被清除', () => {
  const cases = [
    ['外部供给格', (cell) => { cell.dataset.marketNavIcon = '' }],
    ['yield 格', (cell) => { cell.official.dataset.navicYield = '插件市场' }],
  ]
  for (const [name, prepare] of cases) {
    const cell = makeCell('插件市场', { gear: 'sprite' })
    prepare(cell)
    const stale = {
      dataset: { navic: '1' },
      remove() {
        const at = cell.svgs.indexOf(stale)
        if (at >= 0) cell.svgs.splice(at, 1)
      },
    }
    cell.svgs.push(stale)
    const { win, doc, raf } = loadClient()
    doc.cells.push(cell)
    const unload = boot(win.__loaded, doc)
    try {
      raf.flush()
      assert.equal(cell.svgs.includes(stale), false, name + ':升级残留被清除')
      assert.equal(cell.svgs.length, 1, name + ':官方 svg 保留(首个 svg 不移除)')
      assert.equal(cell.official.dataset.navic, '', name + ':零决策不写记账')
      assert.equal(cell.official.innerHTML, '', name + ':官方内容未动')
    } finally {
      unload()
    }
  }
})

// 改写路径同样先清残留:0.1.x 升级格首次进入 0.2.x 时不得同时留下注入节点与我方改写
test('replacePass:改写路径裁决前清除升级残留', () => {
  const cell = makeCell('插件市场')
  const stale = {
    dataset: { navic: '1' },
    remove() {
      const at = cell.svgs.indexOf(stale)
      if (at >= 0) cell.svgs.splice(at, 1)
    },
  }
  cell.svgs.push(stale)
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.svgs.includes(stale), false, '残留清除')
    assert.equal(cell.svgs.length, 1, '只剩官方 svg')
    assert.equal(cell.official.dataset.navic, '插件市场', '改写记账正常')
    assert.ok(cell.official.innerHTML.length > 0, '官方 svg 内容被改写')
  } finally {
    unload()
  }
})

// 图标内容里的嵌套 svg 也可能带纯标记(安全门允许嵌套 svg 与 data-navic):
// 清残留只认 primary 之外的直接兄弟,误删嵌套节点会把当前图标掏空
test('replacePass:图标内部嵌套 svg(纯标记)不被清除', () => {
  const cell = makeCell('插件市场', { gear: 'sprite', navic: '插件市场' })
  const nested = {
    dataset: { navic: '1' },
    remove() {
      const at = cell.svgs.indexOf(nested)
      if (at >= 0) cell.svgs.splice(at, 1)
    },
  }
  nested.parentElement = cell.official
  cell.official.parentElement = {}
  cell.official.contains = (node) => node === nested
  cell.svgs.push(nested)
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.ok(cell.svgs.includes(nested), '嵌套 svg 保留(不是 0.1.x 注入残留)')
    assert.equal(cell.official.dataset.navic, '插件市场', '改写记账保持')
  } finally {
    unload()
  }
})

// 回退只认两条线索:navicOrig 备份 / data-icon 自描述重建;都没有就零动作,
// 不猜官方原样(猜错即把第三方当前图标覆盖成畸形内容)。
test('replacePass:外部供给格无备份可重建时零动作', () => {
  const cell = makeCell('插件市场', { gear: 'legacy', navic: '插件市场' })
  cell.dataset.marketNavIcon = ''
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.dataset.navic, '插件市场', '残留记账保留(无可信原样)')
    assert.equal(cell.official.dataset.navicYield, undefined, '不写 yield:未回退,下一轮仍可重试')
    assert.equal(cell.official.innerHTML, '', '官方内容未动')
  } finally {
    unload()
  }
})

// 回退后幂等:yield 记账在,外部声明格永不重入,第三方 mask 单图
test('replacePass:回退后 yield 记账永不重入', () => {
  const cell = makeCell('插件市场', { gear: 'sprite', navic: '插件市场' })
  cell.dataset.marketNavIcon = ''
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    win.__navicIcons.register({ 触发二扫: 'bell' })
    raf.flush()
    assert.equal(cell.official.dataset.navic, undefined, '仍无强补记账')
    assert.equal(cell.official.dataset.navicYield, '插件市场', 'yield 仍在')
    assert.equal(cell.official.innerHTML, '<use href="#dsw-icon-settings-outline-medium"></use>', '官方原样保持')
  } finally {
    unload()
  }
})

// 外部声明格无我方残留:零动作不碰官方 svg(供给权归外部,无论其何时接管)
test('replacePass:外部声明格无残留零动作', () => {
  const cell = makeCell('插件市场', { gear: 'sprite' })
  cell.dataset.marketNavIcon = ''
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.dataset.navic, '', '无强补记账')
    assert.equal(cell.official.innerHTML, '', '官方 svg 原样未动')
  } finally {
    unload()
  }
})

test('replacePass:语言切换 label 变化按新 label 重写', () => {
  const cell = makeCell('插件市场')
  const { win, doc, raf } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.dataset.navic, '插件市场')
    cell.lastElementChild.textContent = 'General'
    win.__navicIcons.register({ 触发二扫: 'bell' })
    raf.flush()
    assert.equal(cell.official.dataset.navic, 'General', '按新 label 重写')
    assert.equal(cell.injectedCount, 0, '内容改写制无注入')
    assert.equal(cell.svgs.length, 1, '结构仍为官方单 svg')
  } finally {
    unload()
  }
})

test('头像槽编排:img 隐藏+注入+记账,锚点缺失与空名跳过,坏头像不中断', () => {
  const good = makeAvatar({ name: 'plugin-a' })
  const noRow = makeAvatar({ name: 'plugin-b', rowFound: false })
  const noNm = makeAvatar({ name: '' })
  const bad = makeAvatar({ name: 'plugin-c' })
  bad.closest = () => { throw new Error('宿主 DOM 异常') }
  const { win, doc, raf, warns } = loadClient()
  doc.avatars.push(good, noRow, noNm, bad)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(good.hidden, true, '原子节点隐藏')
    assert.equal(good.injectedCount, 1, '注入图标')
    assert.equal(good.dataset.navic, 'plugin-a', '记账为插件名')
    assert.equal(noRow.hidden, false, 'row1 缺失跳过')
    assert.equal(noNm.hidden, false, '空名跳过')
    assert.ok(warns.length >= 1, '坏头像告警留痕')
  } finally {
    unload()
  }
})

test('头像槽换名:重贴清行内旧注入(父容器范围),外来兄弟不误删', () => {
  const av = makeAvatar({ name: 'plugin-b' })
  av.dataset.navic = 'plugin-a'
  const removed = []
  const oldInjection = { dataset: { navic: '1' }, remove() { removed.push('old') } }
  const foreign = { dataset: {}, remove() { removed.push('foreign') } }
  av.parentInjections.push(oldInjection, foreign)
  av.name = 'plugin-b'
  const { win, doc, raf } = loadClient()
  doc.avatars.push(av)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.deepEqual(removed, ['old'], '仅清带标记的旧注入')
    assert.equal(av.dataset.navic, 'plugin-b', '记账更新')
    assert.equal(av.injectedCount, 1, '新图标注入')
    assert.equal(av.hidden, true, '原子节点隐藏')
  } finally {
    unload()
  }
})

test('rAF 合批:同一帧内多次 register 只排一帧,flush 后重新排定', () => {
  const { win, doc, raf } = loadClient()
  const unload = boot(win.__loaded, doc)
  raf.flush() // 排空启动期自声明的重贴,断言只看本次注册的增量
  try {
    win.__navicIcons.register({ a: 'bell' })
    win.__navicIcons.register({ b: 'wrench' })
    assert.equal(raf.size(), 1, '同帧合批')
    raf.flush()
    win.__navicIcons.register({ c: 'zap' })
    assert.equal(raf.size(), 1, 'flush 后重新排定')
  } finally {
    unload()
  }
})

test('replacePass 逐项异常隔离:单项失败不中断其余', () => {
  const { win, doc, raf, warns } = loadClient()
  const unload = boot(win.__loaded, doc)
  try {
    const bad = makeCell('坏格')
    bad.querySelectorAll = () => { throw new Error('宿主 DOM 异常') }
    const good = makeCell('插件市场')
    doc.cells.push(bad, good)
    win.__navicIcons.register({ 触发: 'bell' })
    raf.flush()
    assert.equal(good.official.dataset.navic, '插件市场', '异常项之后的正常项完成改写')
    assert.ok(warns.some((line) => line.includes('单元格')), '异常告警留痕')
  } finally {
    unload()
  }
})

test('onMutations 过滤:元素级变更唤醒,文本节点与域外文本不唤醒', () => {
  const { win, doc, raf, observers } = loadClient()
  const unload = boot(win.__loaded, doc)
  raf.flush() // 排空启动期自声明的重贴,断言只看本次变更的增量
  try {
    const observer = observers[observers.length - 1]
    // 格内 label 文本:最近 button 祖先命中图标槽锚点;其它 button 不算导航格
    const navCell = makeCell('插件市场')
    const inCellText = { parentElement: { closest(sel) { return sel === 'button' ? navCell : null } } }
    const otherButton = { querySelector() { return null } }
    const otherText = { parentElement: { closest(sel) { return sel === 'button' ? otherButton : null } } }
    const outText = { parentElement: { closest() { return null } } }
    const rowText = { parentElement: { closest(sel) { return sel.includes('_row1') ? {} : null } } }
    const avStyle = { matches(sel) { return sel === '[class$="_av"]' } }
    const outStyle = { matches() { return false } }
    observer.cb([{ type: 'childList', addedNodes: [{ nodeType: 3 }], removedNodes: [] }])
    assert.equal(raf.size(), 0, '纯文本节点级 childList 不唤醒')
    observer.cb([{ type: 'childList', addedNodes: [{ nodeType: 1 }], removedNodes: [] }])
    assert.equal(raf.size(), 1, '元素级 childList 唤醒')
    raf.flush()
    observer.cb([{ type: 'characterData', target: outText }])
    assert.equal(raf.size(), 0, '域外文本变更不唤醒')
    observer.cb([{ type: 'characterData', target: otherText }])
    assert.equal(raf.size(), 0, '非导航格 button 内文本变更不唤醒')
    observer.cb([{ type: 'characterData', target: inCellText }])
    assert.equal(raf.size(), 1, 'label 域内文本变更(语言切换)唤醒')
    raf.flush()
    observer.cb([{ type: 'characterData', target: rowText }])
    assert.equal(raf.size(), 1, '市场卡片名域内文本变更唤醒')
    raf.flush()
    observer.cb([{ type: 'attributes', attributeName: 'class', target: avStyle }])
    assert.equal(raf.size(), 0, '非 style 属性变更不唤醒')
    observer.cb([{ type: 'attributes', attributeName: 'style', target: outStyle }])
    assert.equal(raf.size(), 0, '域外元素 style 变更不唤醒')
    observer.cb([{ type: 'attributes', attributeName: 'style', target: avStyle }])
    assert.equal(raf.size(), 1, '头像槽 style 变更(行内隐藏被清)唤醒自愈')
    raf.flush()
  } finally {
    unload()
  }
})

test('语言切换端到端:characterData 域内变更经回调触发重贴', () => {
  const cell = makeCell('插件市场')
  const { win, doc, raf, observers } = loadClient()
  doc.cells.push(cell)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cell.official.dataset.navic, '插件市场')
    // 语言切换:label 文本原地改写(characterData 通道)
    cell.lastElementChild.textContent = 'General'
    const labelParent = { closest(sel) { return sel === 'button' ? cell : null } }
    observers[observers.length - 1].cb([{ type: 'characterData', target: { parentElement: labelParent } }])
    raf.flush()
    assert.equal(cell.official.dataset.navic, 'General', '穿真实唤醒通道完成重写')
  } finally {
    unload()
  }
})

// 声明侧契约:全部生产者包的注册样板(先探测入口、数组态入队),改契约须同步全部生产者。
// 清单自动发现:扫描 packages/*/src/client.js 含 __navicIconQueue 样板者全测,
// 手工清单必然漂移(曾落后实际 5 包);发布态(无兄弟包)按单包自画像校验。
test('生产者样板契约:全包注册走 __navicIcons/__navicIconQueue', () => {
  const packagesRoot = join(PKG_ROOT, '..')
  const producers = existsSync(packagesRoot)
    ? readdirSync(packagesRoot)
      .filter((pkg) => {
        const clientPath = join(packagesRoot, pkg, 'src', 'client.js')
        return existsSync(clientPath) && readFileSync(clientPath, 'utf8').includes('__navicIconQueue')
      })
    : []
  let checked = 0
  let glyphs = 0
  for (const pkg of producers) {
    const src = readFileSync(join(packagesRoot, pkg, 'src', 'client.js'), 'utf8')
    assert.ok(/__navicIcons\s*!==\s*undefined[^]*?__navicIcons\.register\(/.test(src), pkg + ' 缺少入口探测与注册')
    assert.ok(/Array\.isArray\(window\.__navicIconQueue\)/.test(src), pkg + ' 缺少数组态入队分支')
    assert.ok(/__navicIconQueue\s*=\s*\[/.test(src), pkg + ' 缺少队列初始化分支')
    const navLiteral = /const NAV_ICON\s*=\s*\{([^}]*)\}/.exec(src)
    if (navLiteral !== null) {
      for (const [, , value] of navLiteral[1].matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)) {
        if (value.startsWith('<svg')) continue
        assert.ok(Object.hasOwn(logic.GLYPHS, value), pkg + ' 声明了未知 glyph: ' + value)
        glyphs += 1
      }
    }
    checked += 1
  }
  assert.ok(checked >= 1, 'monorepo 布局下至少应发现声明生产者(含本包自画像),实际发现 ' + checked + ' 个')
  assert.ok(glyphs >= 10, '生产者 glyph 名应可解析,实际解析 ' + glyphs + ' 个')
})

// 构建哈希回归门:桌面版(Electron)把同一设置弹窗模块编出另一套 CSS Modules
// 前缀(报告者实测 AnXs9G_navCell/navLabel/navList),任何写死前缀在另一端必然失配。
// 格子只经渲染器的 settings.section.icon slot 锚点定位,label 取格子 label 子节点。
test('选择器与构建哈希无关:源码无哈希字面量,slot 锚点驱动改写并标记滚动容器', () => {
  const src = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
  assert.ok(!src.includes('VOzbGW'), 'client.js 不得回退到 Web 构建哈希前缀')
  assert.ok(!/_[A-Za-z0-9]{6}_nav(?:Cell|Label|List|Icon)/.test(src), 'client.js 不得写死任何构建的哈希类名')
  const list = makeList()
  const general = makeCell('通用设置', { list })
  const market = makeCell('插件市场', { list })
  const { win, doc, raf } = loadClient()
  doc.cells.push(general, market)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(general.official.dataset.navic, '通用设置', '桌面版前缀格照常改写')
    assert.equal(market.official.dataset.navic, '插件市场', '同一列表的第二个格同样改写')
    assert.equal(list.hasAttribute(ATTR_LIST), true, '滚动标记落在图标格的父元素(宿主 navList)')
    assert.equal(list.attrs[ATTR_LIST], '', '标记无值,宿主属性不会被伪造')
    assert.equal(doc.createdStyles.length, 1, '样式恰一份')
    assert.equal(doc.createdStyles[0].textContent, NAVLIST_SCROLL_CSS)
  } finally {
    unload()
  }
  assert.equal(list.hasAttribute(ATTR_LIST), false, '卸载移除插件自有列表标记')
})

// 逆向保护:导航格内官方非齿轮图标不接管,齿轮判据不因锚点变稳而放宽。
// 非导航 button(含齿轮 svg)的真实 DOM 逆向覆盖见 e2e/scroll-style.e2e.test.mjs。
test('逆向保护:导航格内官方非齿轮图标不误改写', () => {
  const navNonGear = makeCell('模型', { gear: 'none' })
  const { win, doc, raf } = loadClient()
  doc.cells.push(navNonGear)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    win.__navicIcons.register({ 触发二扫: 'bell' })
    raf.flush()
    assert.equal(navNonGear.official.dataset.navic, '', '导航格内官方非齿轮图标不接管')
    assert.equal(navNonGear.official.innerHTML, '', '非齿轮内容未动')
  } finally {
    unload()
  }
})

// 长列表滚动补偿契约:CSS 选择器只能来自插件自有标记(含宽屏门控,窄屏交还宿主的
// 横向导航),标记只落一次且覆盖整张列表;真实浏览器里的计算样式断言见
// e2e/scroll-style.e2e.test.mjs。
test('滚动补偿:样式只匹配插件自有标记,宽屏门控与标记覆盖契约', () => {
  const match = /^@media \(min-width:768px\)\{(\[[^\]]+\])\{([^}]*)\}\}$/.exec(NAVLIST_SCROLL_CSS)
  assert.ok(match !== null, '样式常量形如 @media 宽屏门控 + 单条标记规则')
  assert.equal(match[1], '[' + ATTR_LIST + ']', '选择器 = 插件自有属性')
  assert.equal(match[2], 'flex:1 1 0;min-height:0;overflow-y:auto;scrollbar-width:thin')
  const list = makeList()
  const cells = Array.from({ length: 12 }, (_, i) => makeCell('分区' + i, { list }))
  const { win, doc, raf } = loadClient()
  doc.cells.push(...cells)
  const unload = boot(win.__loaded, doc)
  try {
    raf.flush()
    assert.equal(cells.filter((cell) => cell.official.dataset.navic !== '').length, 12, '长列表逐格改写')
    assert.deepEqual(Object.keys(list.attrs), [ATTR_LIST], '列表只加插件自有标记')
    assert.equal(doc.createdStyles[0].textContent, NAVLIST_SCROLL_CSS, '样式文本由同一常量驱动')
  } finally {
    unload()
  }
})
