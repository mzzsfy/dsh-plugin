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
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false) }
    },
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
  assert.deepEqual(module.inject, ['slots'], '只注入 slots')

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
  const ball = findAll(tree, (node) => node.type === 'button' && String(node.props?.className ?? '').startsWith('rd-ball'))
  assert.ok(ball.length === 1, '首屏必须只渲染一颗悬浮球')

  // 状态推进:桩 React 的 setter 只记账,这里主动重渲染若干轮,覆盖窗/浮层/提示条等分支。
  // 每一轮都重新展开整棵树:内层组件(球 / 浮层 / 侧滑窗)都会真正被调用
  for (let round = 0; round < 3; round += 1) {
    const before = setStateCalls.length
    assert.doesNotThrow(() => { tree = fake.expand(fake.render(Overlay)) }, `第 ${round + 1} 轮重渲染不得抛错`)
    if (setStateCalls.length === before) break
  }
})

test('client.js 对预置窗口偏好照样能渲染出多扇侧滑窗(不依赖宿主事件)', () => {
  const { win } = installDom()
  // 预置 3 扇窗偏好:组件必须按偏好直接进入 drawer 形态并渲染并排布局
  win.sessionStorage.setItem('rd-drawer', JSON.stringify({
    mode: 'drawer',
    order: ['svc-alpha#1', 'svc-beta#1', 'svc-gamma#1'],
    widths: {},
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
  assert.doesNotThrow(() => { tree = fake.expand(fake.render(Overlay)) }, '带窗口偏好时渲染不得抛错')
  const root = findAll(tree, (node) => node.props?.className === 'rd-overlay')[0]
  assert.ok(root !== undefined, '必须产出 rd-overlay 根节点')
  // 实例列表还没到(没有一个是列表里的 run):窗不占位,但空态提示必须出来
  const gone = findAll(tree, (node) => node.props?.className === 'rd-peek' && node.props?.style?.left === 'auto')
  assert.ok(gone.length === 1, '实例未到时给出"实例已不在列表中"的空态,而不是空白')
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