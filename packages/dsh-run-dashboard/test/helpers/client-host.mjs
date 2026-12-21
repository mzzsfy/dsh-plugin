// client 半区测试基建:构建产物竖切、假宿主(会话/HTTP/事件源)、极简 DOM。
//
// 运行看板的 client 半区按宿主 0.2.2-rc.5 的装载方式交付:exports["./client"] 指向**构建产物**,
// 宿主 client-modules 把它当普通脚本用 <script> 加载(不按 ESM 解析相对 import)。
// 所以测试也必须先构建,读到的是同一份产物,而不是源码。

import { mkdtemp, readFile, rm, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGE_DIR = new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
export const PACKAGE_NAME = '@mzzsfy/dsh-run-dashboard'
export { PACKAGE_ROOT } from '../../scripts/build-client.mjs'

let built = null

/** 构建一次并缓存:同一进程内多个测试文件共用一份产物。 */
export async function clientBundle() {
  if (built !== null) return built
  const { bundleClient, DEFAULT_OUT } = await import('../../scripts/build-client.mjs')
  const outDir = await mkdtemp(join(tmpdir(), 'rd-client-'))
  const result = await bundleClient({ outDir })
  built = { ...result, realOutFile: DEFAULT_OUT, cleanup: () => rm(outDir, { recursive: true, force: true }).catch(() => {}) }
  return built
}

/** 构建产物里是不是只有一条自注册记录,且 id 是包名。返回 { id, source }。 */
export async function loadBundleSource() {
  const bundle = await clientBundle()
  const source = await readFile(bundle.outFile, 'utf8')
  return { id: bundle.id, source }
}

/**
 * 在假窗口里执行产物,拿到自注册的 factory,再以给定的 require 材质化。
 * window 与 document 都是最少够用的桩:产物只在 factory 内部碰 DOM。
 */
export async function materialize({ window: windowOverrides = {}, require: requireOverride = null, global: globalOverrides = {} } = {}) {
  const { source, id } = await loadBundleSource()
  let entry = null
  const windowListeners = new Set()
  const window = {
    __ModuleLoader__: { load: (value) => (entry = value) },
    innerWidth: 1280,
    innerHeight: 900,
    // 悬浮根会挂 resize / keydown 监听:假窗口要能收下并在卸载时摘掉
    addEventListener: (type, listener) => windowListeners.add(`${type}:${windowListeners.size}`) && undefined,
    removeEventListener: () => {},
    ...windowOverrides,
  }
  const document = createDocument()
  const run = new Function('window', 'document', 'require', 'exports', 'module', source)
  run(window, document, () => ({}), {}, {})
  if (entry === null) throw new Error('产物必须自注册')
  if (entry.id !== id) throw new Error(`自注册 id 与包名不一致: ${entry.id}`)
  const react = createReactStub()
  const require = requireOverride ?? ((name) => (name === 'react' ? react.proxy : name === 'react-dom/client' ? { createRoot: () => ({ render() {}, unmount() {} }) } : {}))
  // 产物里的模块级代码与组件运行期都读 globalThis(fetch、EventSource、crypto)。
  // 桩要一直有效到测试结束:组件在挂载后才发请求,提前还原会让它打到真实 fetch
  const saved = new Map()
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
    saved.clear()
  }
  for (const [key, value] of Object.entries(globalOverrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  let exports
  try {
    exports = entry.factory(require)
  } catch (error) {
    restore()
    throw error
  }
  return { exports, window, document, react, id, restore }
}

// ---------- 极简 DOM ----------

function createElementStub(doc, tag) {
  const listeners = new Map()
  const attributes = new Map()
  const classSet = new Set()
  const node = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: doc,
    children: [],
    childNodes: [],
    parentNode: null,
    style: {},
    dataset: {},
    textContent: '',
    value: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    offsetWidth: 0,
    offsetHeight: 0,
    isConnected: false,
    classList: {
      add: (...names) => names.forEach((name) => classSet.add(name)),
      remove: (...names) => names.forEach((name) => classSet.delete(name)),
      toggle: (name, force) => {
        const next = force === undefined ? !classSet.has(name) : force
        if (next) classSet.add(name)
        else classSet.delete(name)
        return next
      },
      contains: (name) => classSet.has(name),
    },
    get className() {
      return [...classSet].join(' ')
    },
    set className(value) {
      classSet.clear()
      String(value ?? '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((name) => classSet.add(name))
    },
    setAttribute(name, value) {
      attributes.set(String(name), String(value))
    },
    getAttribute(name) {
      return attributes.has(String(name)) ? attributes.get(String(name)) : null
    },
    removeAttribute(name) {
      attributes.delete(String(name))
    },
    hasAttribute: (name) => attributes.has(String(name)),
    attributesOf: () => new Map(attributes),
    appendChild(child) {
      if (child === null || child === undefined) return child
      child.parentNode = node
      child.isConnected = true
      node.children.push(child)
      node.childNodes.push(child)
      if (child.tagName === 'STYLE') doc.styles.push(child)
      return child
    },
    insertBefore(child, ref) {
      const index = node.children.indexOf(ref)
      if (index < 0) return node.appendChild(child)
      child.parentNode = node
      child.isConnected = true
      node.children.splice(index, 0, child)
      node.childNodes.splice(index, 0, child)
      return child
    },
    removeChild(child) {
      const index = node.children.indexOf(child)
      if (index >= 0) node.children.splice(index, 1)
      const nodeIndex = node.childNodes.indexOf(child)
      if (nodeIndex >= 0) node.childNodes.splice(nodeIndex, 1)
      child.parentNode = null
      child.isConnected = false
      return child
    },
    remove() {
      node.parentNode?.removeChild(node)
    },
    append(...children) {
      for (const child of children) node.appendChild(child)
    },
    replaceChildren(...children) {
      for (const child of [...node.children]) node.removeChild(child)
      for (const child of children) node.appendChild(child)
    },
    addEventListener(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
    },
    removeEventListener(name, handler) {
      const list = listeners.get(name) ?? []
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
    },
    dispatchEvent(event) {
      const list = [...(listeners.get(event.type) ?? [])]
      for (const handler of list) handler(event)
      return true
    },
    listenersOf: (name) => [...(listeners.get(name) ?? [])],
    click() {
      node.dispatchEvent({ type: 'click', target: node, currentTarget: node, stopPropagation() {}, preventDefault() {} })
    },
    closest(selector) {
      let current = node
      while (current !== null) {
        if (matches(current, selector)) return current
        current = current.parentNode
      }
      return null
    },
    querySelector: (selector) => queryAll(node, selector)[0] ?? null,
    querySelectorAll: (selector) => queryAll(node, selector),
    // 测试里用来模拟滚动:读回的就是写进去的值
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    setPointerCapture() {},
    releasePointerCapture() {},
    focus() {},
    blur() {},
  }
  return node
}

function matches(node, selector) {
  if (typeof selector !== 'string') return false
  for (const part of selector.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const attr = /^\[([^=\]]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]$/.exec(trimmed)
    if (attr !== null) {
      const [, name, dq, sq] = attr
      const want = dq ?? sq
      const has = node.hasAttribute?.(name) === true || node[name] !== undefined && name.startsWith('data-') === false && String(node[name]) !== ''
      if (want === undefined) {
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
          if (String(node.dataset?.[key] ?? '') === '') continue
        } else if (has === false) continue
      } else if (node.getAttribute?.(name) !== want) continue
      return true
    }
    const cls = /^\.([\w-]+)$/.exec(trimmed)
    if (cls !== null) {
      if (node.classList?.contains(cls[1]) === true) return true
      continue
    }
    const tag = /^[a-z][\w-]*$/i.exec(trimmed)
    if (tag !== null) {
      if (node.tagName?.toLowerCase() === trimmed.toLowerCase()) return true
      continue
    }
    if (trimmed === '*') return true
  }
  return false
}

function queryAll(root, selector) {
  const out = []
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (matches(child, selector)) out.push(child)
      walk(child)
    }
  }
  walk(root)
  return out
}

export function createDocument() {
  const doc = {
    styles: [],
    head: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => {
      const all = []
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (child.getAttribute?.('id') === id) all.push(child)
          walk(child)
        }
      }
      walk(doc.head)
      walk(doc.body)
      return all[0] ?? null
    },
    querySelector: (selector) => queryAll(doc.body, selector)[0] ?? null,
    querySelectorAll: (selector) => [...queryAll(doc.head, selector), ...queryAll(doc.body, selector)],
    createElement: (tag) => createElementStub(doc, tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  }
  doc.head = createElementStub(doc, 'head')
  doc.body = createElementStub(doc, 'body')
  doc.head.isConnected = true
  doc.body.isConnected = true
  return doc
}

// ---------- React 桩 ----------

// 极小的 hook 运行时:渲染结果是一棵 { type, props, children } 树。
// 与真实 React 对齐的三条规矩:
//   1. hooks 按实例存放,子组件渲染不会踩到父组件的 hook 位置
//   2. setState 只重渲发起它的那个实例,且重渲结果要顺着父级一路上浮到根
//   3. 渲染期间的 setState 排队,由最外层那次渲染统一补渲,不重入
export function createReactStub() {
  // 当前渲染上下文的 hook 存储与游标
  let hooks = []
  let cursor = 0
  // 渲染栈:每层一个 { instance, hooks, cursor }
  const stack = []
  // hooks 数组 -> 所属实例
  const ownerOf = new WeakMap()
  // 实例 -> 渲染器
  const renderers = new Map()
  // 实例 -> 父实例(子实例变化时父树要重建)
  const parents = new WeakMap()
  // 正在渲染的实例数(>0 表示不能重入)
  let rendering = 0
  // 渲染期间收到的重渲请求
  const queued = new Set()
  // 没有归属实例的兜底 effect 队列
  const globalEffects = []

  function take() {
    const frame = stack.at(-1)
    if (frame === undefined) return cursor++
    const index = frame.cursor
    frame.cursor += 1
    return index
  }

  function enter(instance) {
    const frame = { instance, hooks: instance.hooks, cursor: 0, outerHooks: hooks, outerCursor: cursor }
    ownerOf.set(frame.hooks, instance)
    stack.push(frame)
    hooks = frame.hooks
    cursor = 0
    return frame
  }

  function leave(frame) {
    stack.pop()
    hooks = frame.outerHooks
    cursor = frame.outerCursor
  }

  function requestRender(instance) {
    if (rendering > 0) {
      queued.add(instance)
      return
    }
    const render = renderers.get(instance)
    if (render === undefined) return
    render()
    // 结果上浮:父实例自己的组合不变,但树里嵌着本实例的旧节点,需要重建父树
    let parent = parents.get(instance)
    while (parent !== undefined) {
      const parentRender = renderers.get(parent)
      if (parentRender === undefined) break
      const next = parents.get(parent)
      parentRender({ refreshChildren: true })
      parent = next
    }
  }

  const Fragment = Symbol('fragment')

  function createElement(type, props, ...children) {
    return {
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
    }
  }

  function sameDeps(a, b) {
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    return a.every((value, index) => Object.is(value, b[index]))
  }

  const proxy = {
    createElement,
    Fragment,
    useState(initial) {
      const index = take()
      const store = hooks
      if (!(index in store)) store[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(store[index]) : next
        if (Object.is(value, store[index])) return
        store[index] = value
        requestRender(ownerOf.get(store))
      }
      return [store[index], set]
    },
    useReducer(reducer, initial) {
      const index = take()
      const store = hooks
      if (!(index in store)) store[index] = typeof initial === 'function' ? initial() : initial
      // 桩里的 dispatch 只请求重渲;真实状态由模块级页面会话持有
      const dispatch = () => requestRender(ownerOf.get(store))
      return [store[index], dispatch]
    },
    useRef(initial) {
      const index = take()
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useMemo(factory, deps) {
      const index = take()
      const prev = hooks[index]
      if (prev !== undefined && sameDeps(prev.deps, deps)) return prev.value
      const value = factory()
      hooks[index] = { deps, value }
      return value
    },
    useCallback(fn, deps) {
      const index = take()
      const prev = hooks[index]
      if (prev !== undefined && sameDeps(prev.deps, deps)) return prev.value
      hooks[index] = { deps, value: fn }
      return fn
    },
    useEffect(fn, deps) {
      const index = take()
      const prev = hooks[index]
      if (prev !== undefined && sameDeps(prev.deps, deps)) return
      hooks[index] = { deps }
      const owner = ownerOf.get(hooks)
      ;(owner === undefined ? globalEffects : owner.pending).push(fn)
    },
    useLayoutEffect(fn, deps) {
      proxy.useEffect(fn, deps)
    },
  }

  // 子实例按「组件类型 + 位置」复用:父级重渲时不能重新挂载,否则子组件状态全丢
  function childKey(node) {
    return node
  }

  function expandTree(tree, instance, options = {}) {
    const skip = options.skipChildren ?? new Set()
    const refresh = options.refreshChildren === true
    void refresh
    // 本轮渲染里刚挂上的子实例:它自己的渲染已经产生完整树
    const ready = options.ready ?? new Set()
    const walk = (node) => {
      if (node === null || node === undefined || node === false) return node
      if (typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map(walk)
      if (typeof node.type === 'function' && node.type !== Fragment) {
        const key = childKey(node)
        let inner = instance.children.get(key)
        if (inner === undefined) {
          inner = mount(node.type, node.props)
          instance.children.set(key, inner)
          parents.set(inner.instance, instance)
          ready.add(inner)
        } else if (ready.has(inner) === false) {
          // 已有实例但还没在树里走过一次(同一轮渲染里重复出现):沿用它的树
        }
        return walk(inner.tree)
      }
      return { ...node, children: (node.children ?? []).map(walk) }
    }
    return walk(tree)
  }

  /** 挂载一个组件,返回 { tree, renders, render, flushEffects, unmount, find, findAll } */
  function mount(Component, props) {
    const instance = { hooks: [], tree: null, renders: 0, cleanups: [], pending: [], children: new Map() }
    const root = {
      instance,
      get tree() {
        return instance.tree
      },
      get renders() {
        return instance.renders
      },
      cleanups: instance.cleanups,
      render(options) {
        render(options)
      },
      rerender() {
        render()
      },
      flushEffects() {
        for (const effect of instance.pending.splice(0)) {
          const cleanup = effect()
          if (typeof cleanup === 'function') instance.cleanups.push(cleanup)
        }
      },
      unmount() {
        for (const cleanup of instance.cleanups.splice(0)) cleanup?.()
      },
    }

    const render = (options = {}) => {
      rendering += 1
      const frame = enter(instance)
      instance.renders += 1
      let tree = null
      try {
        tree = Component(props)
      } finally {
        leave(frame)
      }
      instance.tree = expandTree(tree, instance, options)
      rendering -= 1
      root.flushEffects()
      if (rendering === 0) {
        const pending = [...queued]
        queued.clear()
        for (const next of pending) {
          renderers.get(next)?.()
        }
      }
    }

    renderers.set(instance, render)
    root.find = (predicate) => findInTree(root.tree, predicate)
    root.findAll = (predicate) => findAllInTree(root.tree, predicate)
    render()
    return root
  }

  return {
    createElement,
    Fragment,
    mount,
    proxy,
    statsOf: () => ({ hookCount: hooks.length, queued: globalEffects.length }),
  }
}

export const textOfTree = (tree) => {
  if (tree === null || tree === undefined || tree === false) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOfTree).join('')
  const own = typeof tree.type === 'string' ? '' : ''
  return own + tree.children.map(textOfTree).join('')
}

export function findInTree(tree, predicate) {
  let found = null
  walk(tree, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}

export function findAllInTree(tree, predicate) {
  const out = []
  walk(tree, (node) => {
    if (predicate(node)) out.push(node)
  })
  return out
}

function walk(tree, visit) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return
  if (Array.isArray(tree)) {
    for (const child of tree) walk(child, visit)
    return
  }
  if (tree.type === undefined) return
  visit(tree)
  for (const child of tree.children ?? []) walk(child, visit)
}

export const byClass = (name) => (node) =>
  node?.type !== undefined && (node.props?.className ?? '').split(/\s+/).includes(name)
export const byTag = (tag) => (node) => node?.type === tag
export const byText = (text) => (node) => textOfTree(node) === text

/** 找到树里第一个匹配的节点并触发它的 onClick */
export function clickNode(root, predicate) {
  const node = typeof predicate === 'function' ? root.find(predicate) : root.find(byText(predicate))
  if (node === null) throw new Error('没有找到要点的节点')
  const onClick = node.props?.onClick
  if (typeof onClick !== 'function') throw new Error('节点没有 onClick')
  onClick({ stopPropagation() {}, preventDefault() {}, target: node })
  return node
}

export const relativeTo = (from, to) => relative(from, to)
export const fileUrl = (path) => pathToFileURL(path).href
export const packageDir = () => PACKAGE_DIR
export { cp, dirname }
