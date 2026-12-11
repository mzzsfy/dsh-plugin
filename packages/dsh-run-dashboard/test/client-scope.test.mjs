// client.js 组件体执行守卫:不用浏览器,但也真正跑一遍——用桩 React(hooks 语义 + createElement 直接产出
// 纯对象树)与最小 DOM 桩,把 client.js 交给 __ModuleLoader__,取出 factory 求值,再渲染 RunDashboardOverlay。
//
// 为什么需要:LOGIC 段的求值只覆盖纯函数,组件体(RunDashboardOverlay / LogDrawer)不进任何单测。
// M5 里一个未声明的 `orderKey` 让 overlay 每次渲染都抛 ReferenceError,272 个用例全绿而隔离宿主
// UI 完全打不开——只有真的把组件调起来才抓得到这一类缺陷。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

// ---- 桩 React:函数组件直接调用,hooks 用"按渲染序号取槽"的极简实现 ----
const setStateCalls = []
function createFakeReact() {
  let slots = []
  let cursor = 0
  let queue = []
  const beginRender = () => { cursor = 0; queue = [] }
  const slotAt = (init) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof init === 'function' ? init() : init
    return { index }
  }
  // 设置区域的实现挂在上下文上:桩 React 必须提供 createContext/useContext 才能求值 factory
  const contexts = new WeakMap()
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false) }
    },
    createContext(defaultValue) {
      const context = { defaultValue }
      contexts.set(context, defaultValue)
      return context
    },
    useContext(context) { return contexts.get(context) ?? context?.defaultValue },
    useRef(initial) {
      const slot = slotAt({ current: initial })
      return slots[slot.index]
    },
    useState(initial) {
      const slot = slotAt(initial)
      const setter = (next) => {
        const value = typeof next === 'function' ? next(slots[slot.index]) : next
        setStateCalls.push({ index: slot.index, value })
        slots[slot.index] = value
        queue.push(value)
      }
      return [slots[slot.index], setter]
    },
    useMemo(factory) { return factory() },
    useCallback(callback) { return callback },
    useEffect(effect) { queue.push({ effect }) },
    useLayoutEffect(effect) { queue.push({ effect }) },
    // 与真实 React 一致:snapshot 必须是稳定引用,否则 useSyncExternalStore 每帧都判为变化
    useSyncExternalStore(_subscribe, getSnapshot) {
      const slot = slotAt(undefined)
      if (slots[slot.index] === undefined) slots[slot.index] = { snapshot: getSnapshot() }
      return slots[slot.index].snapshot
    },
  }
  return {
    React,
    beginRender,
    // 桩渲染:宿主每次状态变化都会重渲染,这里把整棵组件树重跑一遍。
    // 函数组件元素要递归展开(和 React 一样),否则只测到最外层的一层壳
    render(component) {
      beginRender()
      return component()
    },
    // 把元素树里的函数组件逐个展开,每层各自从 hook 槽起点开始
    expand(tree, depth = 0) {
      if (tree === null || typeof tree !== 'object') return tree
      if (Array.isArray(tree)) return tree.map((item) => this.expand(item, depth))
      if (typeof tree.type === 'function') {
        beginRender()
        const rendered = tree.type(tree.props)
        return this.expand(rendered, depth + 1)
      }
      return { ...tree, children: this.expand(tree.children, depth) }
    },
  }
}

// ---- 最小 DOM 桩:client.js 只在启动时读 document/head/style 与 localStorage ----
function installDom() {
  const created = []
  const document = {
    documentElement: { clientWidth: 1280, clientHeight: 800, offsetWidth: 1280, getBoundingClientRect: () => ({ width: 1280 }) },
    visibilityState: 'visible',
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    activeElement: null,
    getElementById: () => null,
    createElement: (tag) => {
      const node = { tag, style: {}, children: [], setAttribute() {}, appendChild(child) { this.children.push(child) }, remove() {} }
      created.push(node)
      return node
    },
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const store = new Map()
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const win = {
    document,
    localStorage: storage,
    sessionStorage: storage,
    __ModuleLoader__: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    navigator: {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    Blob: class Blob { constructor(parts) { this.parts = parts } },
  }
  win.window = win
  return { win, document, created }
}

// 装载 client.js:顶层 IIFE 里注册的 factory 由这里的 __ModuleLoader__ 收下
function loadFactory(win) {
  let captured = null
  win.__ModuleLoader__ = { load: ({ id, factory }) => { captured = { id, factory } } }
  const run = new Function('window', 'document', 'localStorage', 'sessionStorage', 'console', `${source}\n`)
  run(win, win.document, win.localStorage, win.sessionStorage, console)
  assert.ok(captured !== null, 'client.js 没有向 __ModuleLoader__ 注册 factory')
  return captured
}

const h = (type, props, children) => ({ type, props, children })
const findAll = (node, predicate, out = []) => {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) { for (const item of node) findAll(item, predicate, out); return out }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  return out
}
// 从渲染树上找"组件元素"(type 是函数),按名字取
const componentTree = (tree) => findAll(tree, (node) => typeof node.type === 'function')

test('client.js 的 overlay 条目能真正渲染:三态任一形态都不抛 ReferenceError', () => {
  const { win } = installDom()
  const captured = loadFactory(win)
  const fake = createFakeReact()
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  // sessions 用于认出主视图会话: 全局槽拿不到 sessionId, 工作区必须由前台指明
  assert.deepEqual(module.inject, ['slots', 'sessions'], '注入槽与会话两路服务')

  // 槽服务:把 overlay 组件注册下来,拿到组件本身。
  // inject 的语义是"宿主侧该槽就绪后回调",这里立即回调以模拟槽可用。
  // 按槽名取:同一个 apply 还会往 sidebar.right.tab.document.actions 注册代码页按钮,
  // 不按名字挑就会拿到最后注册的那个组件
  let Overlay = null
  const ctx = {
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => { factory(); return () => {} },
      register: (entry, component) => {
        if (entry.name === 'shell.overlay') Overlay = component
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.ok(typeof Overlay === 'function', 'overlay 组件未注册')

  // 首屏:展开整棵树,任何未声明标识符都会在这里抛 ReferenceError
  let tree
  assert.doesNotThrow(() => { tree = fake.expand(fake.render(Overlay)) }, 'overlay 首屏渲染不得抛错')
  const overlay = findAll(tree, (node) => node.props?.className === 'rd-overlay' || node.props?.['data-slot'] === 'shell.overlay')[0]
  assert.ok(overlay !== undefined, '首屏必须产出 rd-overlay 根节点')
  // 首屏至少要有悬浮球(实例列表还没到时也渲染):它是最外层必须存在的交互面
  const ball = findAll(tree, (node) => node.type === 'button' && String(node.props?.className ?? '').startsWith('rd-float rd-float--ball'))
  assert.ok(ball.length === 1, '首屏必须只渲染一颗悬浮球')
  // 同一时刻只有一个浮动体:球在场时不允许出现展开卡片
  const card = findAll(tree, (node) => String(node.props?.className ?? '').includes('rd-float--card'))
  assert.equal(card.length, 0, '球形态下不得同时渲染展开卡片')

  // 状态推进:桩 React 的 setter 只记账,这里主动重渲染若干轮,覆盖窗/浮层/提示条等分支。
  // 每一轮都重新展开整棵树:内层组件(球 / 浮层 / 侧滑窗)都会真正被调用
  for (let round = 0; round < 3; round += 1) {
    const before = setStateCalls.length
    assert.doesNotThrow(() => { tree = fake.expand(fake.render(Overlay)) }, `第 ${round + 1} 轮重渲染不得抛错`)
    if (setStateCalls.length === before) break
  }
})

test('悬浮球挑配置时命令摘要取自设置模块:段内实现改名后不得留下未定义的裸名', () => {
  // 实测缺陷:commandSummaryOf 移进 SETTINGS-BUILD 段后随镜像改名为 SET_commandSummaryOf,
  // 悬浮球的 FloatPicker 仍写裸名,打开「已有配置」就 ReferenceError,整个 overlay 从槽里掉下去。
  // 这条只锁住"段内实现已由骨架导出、且只经解构引用"这一形态,渲染期另有用例覆盖。
  const block = source.slice(source.indexOf('/* SETTINGS-BUILD-BEGIN */'), source.indexOf('/* SETTINGS-BUILD-END */'))
  assert.match(block, /commandSummaryOf: SET_commandSummaryOf,/u, '骨架必须把段内的命令摘要递出来')
  const outside = source.slice(source.indexOf('/* SETTINGS-BUILD-END */'))
  // 段外调用是合法的,前提是先从 settingsModule 解构;少了这句解构就是 ReferenceError
  assert.match(outside, /const \{[^}]*commandSummaryOf[^}]*\} = settingsModule/u, '段外调用前必须从 settingsModule 解构')
})

test('client.js 对预置偏好照样能渲染出展开卡片与日志视图(不依赖宿主事件)', () => {
  const { win } = installDom()
  // 预置展开态偏好:组件必须按偏好直接进入展开形态,并停在服务列表
  win.sessionStorage.setItem('rd-float-pref', JSON.stringify({
    mode: 'expanded',
    order: ['svc-alpha#1'],
    autoScroll: true,
    fontSize: 1,
  }))
  const captured = loadFactory(win)
  const fake = createFakeReact()
  let Overlay = null
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  module.apply({
    effect: (factory) => factory(),
    slots: { inject: (_name, factory) => { factory(); return () => {} }, register: (entry, component) => { if (entry.name === 'shell.overlay') Overlay = component; return () => {} } },
  })
  let tree
  assert.doesNotThrow(() => { tree = fake.expand(fake.render(Overlay)) }, '带形态偏好时渲染不得抛错')
  const root = findAll(tree, (node) => node.props?.className === 'rd-overlay')[0]
  assert.ok(root !== undefined, '必须产出 rd-overlay 根节点')
  // 偏好是展开态:同一个浮动根换成卡片形状,球不再占位
  const card = findAll(tree, (node) => String(node.props?.className ?? '').includes('rd-float--card'))
  assert.equal(card.length, 1, '展开态只渲染一张卡片')
  const ball = findAll(tree, (node) => String(node.props?.className ?? '').includes('rd-float--ball'))
  assert.equal(ball.length, 0, '展开态下不得同时留着球')
  // 实例列表还没到:卡片里给出空态文案,而不是空白面
  const empty = findAll(tree, (node) => node.props?.className === 'rd-runs__empty')
  assert.ok(empty.length >= 1, '实例未到时给出空态文案,而不是空白')
  // 卡片自身仍然声明不是模态(模态只在打开设置/配置时出现)
  assert.equal(card[0].props['aria-modal'], 'false', '展开卡片不是模态')
  const dialogs = findAll(tree, (node) => node.props?.role === 'dialog' && node.props?.['aria-modal'] === 'true')
  assert.equal(dialogs.length, 0, '未打开模态时不得有 aria-modal 的对话框')
})

test('client.js 每次渲染都会把整棵树重建一遍,连续三轮不抛错(React 严格模式下的双调用)', () => {
  const { win } = installDom()
  const captured = loadFactory(win)
  const fake = createFakeReact()
  let Overlay = null
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  module.apply({
    effect: (factory) => factory(),
    slots: { inject: (_name, factory) => { factory(); return () => {} }, register: (entry, component) => { if (entry.name === 'shell.overlay') Overlay = component; return () => {} } },
  })
  for (let round = 0; round < 3; round += 1) {
    assert.doesNotThrow(() => fake.render(Overlay), `第 ${round + 1} 次渲染`)
  }
})
// ---- 渲染期 TDZ 与未声明引用(D14 实测暴露:这两类缺陷纯正则守卫全部放行) ----

test('client.js 组件体内每个引用的标识符都有声明:setSaved/layout 一类错位会被这里拦下', () => {
  // 实测踩过两次:改了 useState 解构只留取值(丢掉 setSaved),以及把 ballCovered 提到
  // const layout 之前(TDZ)。Node 的解析器只在执行到那一步才报错,这里做静态登记:
  // 找出所有 `标识符(` 形式的调用与 `标识符.current` 形式的状态读取,逐个核对声明来源
  const renderStart = source.indexOf('function RunDashboardOverlay()')
  assert.ok(renderStart > 0, '找不到 RunDashboardOverlay')
  const renderEnd = source.indexOf('function mountOverlay(', renderStart)
  const body = source.slice(renderStart, renderEnd)
  // 声明来源:const/let/var、解构、函数参数、组件内函数与 ref
  const declared = new Set()
  for (const match of body.matchAll(/\b(?:const|let|var)\s+(?:\[([^\]]+)\]|\{([^}]+)\}|([A-Za-z_$][\w$]*))/g)) {
    for (const part of [match[1], match[2], match[3]]) {
      if (part === undefined) continue
      for (const name of part.split(',')) {
        const clean = name.trim().replace(/^\s*\.\.\./, '').split(':').pop().trim().split('=')[0].trim()
        if (/^[A-Za-z_$][\w$]*$/.test(clean)) declared.add(clean)
      }
    }
  }
  for (const match of body.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g)) {
    declared.add(match[1])
    for (const param of match[2].split(',')) {
      const clean = param.trim().split('=')[0].replace(/[{}[\]]/g, '').trim()
      if (/^[A-Za-z_$][\w$]*$/.test(clean)) declared.add(clean)
    }
  }
  // 其余具名函数的形参:const f = (a, b = 1) => … / const f = async (a) => …
  for (const match of body.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)/g)) {
    declared.add(match[1])
    for (const param of match[2].split(',')) {
      const clean = param.trim().split('=')[0].trim()
      if (/^[A-Za-z_$][\w$]*$/.test(clean)) declared.add(clean)
    }
  }
  // 箭头函数的形参同样算声明:无括号单参、括号多参、带默认值的形参都要登记
  for (const match of body.matchAll(/\(([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\)\s*=>/g)) {
    for (const name of match[1].split(',')) declared.add(name.trim())
  }
  for (const match of body.matchAll(/\(?\s*([A-Za-z_$][\w$]*)\s*(?:=\s*[^,)]*)?\s*\)?\s*=>/g)) declared.add(match[1])
  for (const match of body.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/g)) declared.add(match[1])
  const KNOWN_GLOBALS = new Set(['React', 'Math', 'JSON', 'String', 'Number', 'Boolean', 'Object', 'Array', 'Date', 'Set', 'Map', 'Error', 'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'function', 'new', 'Promise', 'encodeURIComponent', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'document', 'window', 'structuredClone', 'getComputedStyle', 'async', 'await', 'void', 'delete', 'in', 'of', 'instanceof'])
  // 同模块内其他作用域的声明:顶层常量/函数与 factory 内组件之外的纯函数,都从整份源码登记
  for (const match of source.matchAll(/^\s*(?:export\s+)?(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/gm)) declared.add(match[1])
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) declared.add(match[1])
  for (const match of source.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared.add(match[1])
  const missing = new Set()
  for (const match of body.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1]
    if (KNOWN_GLOBALS.has(name) || declared.has(name)) continue
    // 对象字面量的方法简写与箭头函数的参数不在调用位置
    if (/^(?:h|api|fetch|await|new|else|do|try|finally)$/.test(name)) continue
    missing.add(name)
  }
  assert.deepEqual([...missing], [], '组件体里出现未声明即调用的标识符(典型是丢了 setXxx 解构)')
  // 状态读取:凡是被读取的 xxx.current,其声明必须出现在同一组件体内
  const refs = new Set([...body.matchAll(/\b([A-Za-z_$][\w$]*)\.current\b/g)].map((match) => match[1]))
  for (const name of refs) {
    const declared = new RegExp(`(?:const|let|var)\\s+${name}\\b`).test(body)
      || new RegExp(`(?:const|let|var)\\s+\\[\\s*${name}\\s*[,\\]]`).test(body)
    assert.ok(declared, `组件体读取了 ${name}.current,但没有对应声明`)
  }
})

test('client.js 渲染期不许在声明之前使用同名变量:展开落点必须在球的落点之后', () => {
  // TDZ 的常见形态:先写 const x = f(later...),再在后面写 const later = ...
  const renderStart = source.indexOf('function RunDashboardOverlay()')
  const body = source.slice(renderStart)
  const boxAt = body.indexOf('const ballBox = ')
  const cardAt = body.indexOf('const cardAt = ')
  assert.ok(boxAt > 0 && cardAt > 0, '球的落点与展开卡片落点都必须存在')
  assert.ok(cardAt > boxAt, 'cardAt 读了 ballBox,声明必须排在它之后')
  // 顺序判定要覆盖到渲染出口:球的落点必须真的传给 FloatBall
  assert.match(body, /h\(FloatBall, \{ key: 'ball', summary, drag, style: ballBox/, '球的落点要传给 FloatBall')
})
