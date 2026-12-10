// client.js 求值夹具:桩 React + 桩 DOM + 桩模块加载器,把 client.js 的 factory 真跑起来。
//
// 两个入口:
//   bootClient()   —— 求值 client.js,拿到 factory 注册的那一个模块对象(apply / __testing)
//   panelOf(fake)  —— 把 factory 内部挂在 React 句柄上的设置上下文取出来,
//                     用来在桩 React 里直接渲染设置分区(SettingsPanel)的实现本体
//
// 桩 React 的 hooks 按渲染序号取槽:同一棵组件树重复渲染共享同一份 state。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const CLIENT_SOURCE = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8').replace(/\r\n/gu, '\n')
export const SETTINGS_SOURCE = readFileSync(join(PKG_ROOT, 'src', 'client-settings.js'), 'utf8').replace(/\r\n/gu, '\n')

// 桩 React:createElement 产出纯对象树,hooks 按渲染序号取槽
export function createFakeReact() {
  const slots = []
  let cursor = 0
  const contexts = new WeakMap()
  const slotAt = (init) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof init === 'function' ? init() : init
    return index
  }
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false),
    }),
    Fragment: 'Fragment',
    useRef(initial) { return slots[slotAt({ current: initial })] },
    useState(initial) {
      const index = slotAt(initial)
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useMemo(factory) { return factory() },
    useCallback(callback) { return callback },
    useEffect() {},
    useLayoutEffect() {},
    useId() { return 'id-' + (cursor++) },
    createContext(defaultValue) {
      const context = { id: 'ctx-' + contexts.size, defaultValue }
      contexts.set(context, defaultValue)
      return context
    },
    useContext(context) {
      seen.push(context)
      return contexts.get(context) ?? context?.defaultValue
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      const index = slotAt(undefined)
      if (slots[index] === undefined) slots[index] = getSnapshot()
      return slots[index]
    },
  }
  // 最近一次读过的上下文:渲染面板时用它认出“设置模块的那一个”,随后直接读它的值
  const seen = []
  return {
    React,
    contexts,
    seen,
    render(component, props) { cursor = 0; return component(props) },
  }
}

// 桩 DOM:只提供 client.js 会碰到的那些成员
export function installDom() {
  const document = {
    documentElement: { clientWidth: 1280, clientHeight: 800, offsetWidth: 1280, getBoundingClientRect: () => ({ width: 1280 }) },
    visibilityState: 'visible',
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    activeElement: null,
    getElementById: () => null,
    createElement: (tag) => ({
      tag,
      style: {},
      children: [],
      setAttribute() {},
      appendChild(child) { this.children.push(child) },
      remove() {},
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }
  globalThis.window = win
  globalThis.document = document
  return { win, document }
}

// client.js 是 IIFE,每次求值都重新定义;用 Function 在独立作用域里跑一次
export function loadFactory(win, source = CLIENT_SOURCE) {
  const captured = []
  win.__ModuleLoader__ = { load: (entry) => captured.push(entry) }
  const run = new Function('window', 'document', 'globalThis', 'console', source)
  run(win, globalThis.document, globalThis, console)
  assert.equal(captured.length, 1, 'client.js 必须恰好注册一次')
  return captured[0]
}

// 桩 require:只给 react,其余一律报缺(公共 client 依赖缺席是允许的降级路径)
export function bootClient(source) {
  const { win } = installDom()
  const captured = loadFactory(win, source)
  const fake = createFakeReact()
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  fake.module = module
  return { module, fake, win }
}

/**
 * 取设置分区组件。
 * 分区由工厂直接给出(SettingsPanel 就是实现本体):不绕 Context——
 * 分区挂在宿主设置页的 React 根里,那份 React 未必是本模块注入的同一副本。
 */
export function panelOf(fake) {
  // 注册进插槽的就是 client.js 里的 SettingsPanel 组件,工厂把它一并挂到 __testing 上
  return fake.module.__testing.SettingsPanel
}
