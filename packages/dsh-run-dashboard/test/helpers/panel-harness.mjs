// 面板测试的共享夹具:真实 DOM + 真实 React + 假宿主服务。
// 跑的是构建产物,挂载走生产路径(注入 ctx 后由 apply 自己 mountRoot)。

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { after } from 'node:test'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce, tick, waitFor as waitForSettled } from './real-dom.mjs'

export const PACKAGE_ROOT = resolve(import.meta.dirname, '..', '..')

// 身份用真实 UUID:宿主给的就是这种形态,测试里也照它写
export const WS_A = {
  workspaceId: '6f1d3c1e-9a4b-4f27-8f0e-2b6a7c5d1e01',
  path: '/work/a',
  title: '工作区 A',
  sessionIds: ['1c7a5f52-3f6e-4f52-9a2d-0e5b8c1a7d21', '8b2e4d10-6c3a-4a8f-b1d9-5f7c2e0a9b32'],
}
export const WS_B = {
  workspaceId: 'a4c9e7f0-2d51-4b83-9c6a-7e1f0b3d8c44',
  path: '/work/b',
  title: '工作区 B',
  sessionIds: ['d90b7a18-5e2c-4c39-8b7f-3a6d1e4c9f53'],
}

export const SESSION_A = '1c7a5f52-3f6e-4f52-9a2d-0e5b8c1a7d21'
export const SESSION_B = 'd90b7a18-5e2c-4c39-8b7f-3a6d1e4c9f53'

export const scanOf = (workspace, configs, groups, runs) => ({ ok: true, workspace, revision: 1, configs, groups, runs })
export const config = (configId, order, patch = {}) => ({ configId, name: configId, order, group: null, ...patch })

// ObservableSnapshot:<workspace>/<sessions> 的 list 就是这个形状
export function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

export const sessionsState = (mainId) => ({ byId: { [mainId]: { id: mainId, retainedBy: { mainView: 1 } } } })
export const workspacesState = (...items) => ({ items, state: 'ready', phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [] })

// 假 HTTP:按路径给响应,并记下每次请求(路径、方法、头)。
// hold 让某个路径的读取挂在闸门上;holdEach 给每一次请求单独一个闸门,
// 用来构造「两轮读取同时悬停、先后放行」这类跨会话竞态
export function fakeFetch(handler, base = 'http://host') {
  const calls = []
  const gates = new Map()
  // 路径 -> 每次到达的请求各自待发的闸门
  const queues = new Map()
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url, base)
    const path = parsed.pathname.replace('/api/dsh-run-dashboard', '')
    const headers = init.headers ?? {}
    calls.push({ path, method: init.method ?? 'GET', headers, search: parsed.search, body: init.body })
    const queue = queues.get(path)
    if (queue !== undefined) {
      const slot = {}
      slot.gate = new Promise((done) => {
        slot.release = done
      })
      queue.pending.push(slot)
      queue.waiting?.()
      await slot.gate
    }
    const gate = gates.get(path)
    if (gate !== undefined) await gate
    const body = await handler({ path, method: init.method ?? 'GET', headers, search: parsed.search, body: init.body })
    if (typeof Response !== 'undefined' && body instanceof Response) return body
    return { ok: true, status: 200, json: async () => body }
  }
  return { fetch, calls, gates, queues }
}

// 假 EventSource:记下地址,并提供投帧入口,用来验证「帧推着列表走」
export function eventSourceStub(sink, sources) {
  return class EventSourceStub {
    constructor(url) {
      this.url = String(url)
      this.readyState = 0
      this.listeners = new Map()
      sink.push(this.url)
      sources.push(this)
    }
    addEventListener(name, handler) {
      const list = this.listeners.get(name) ?? []
      list.push(handler)
      this.listeners.set(name, list)
    }
    close() {
      this.readyState = 2
    }
    deliver(name, payload) {
      // 关掉的连接不再投帧:真实 EventSource 也是这样,迟到的帧不会送到监听者
      if (this.readyState === 2) return
      for (const handler of this.listeners.get(name) ?? []) handler(payload)
    }
  }
}

// 装载产物:真实 DOM + 真实 React + 假宿主服务。
// 挂载走生产路径:注入 ctx 后由 apply 自己 mountRoot,测试只驱动手势与宿主快照。
// 宿主的 ReactDOMClient 由桩转交真实 react-dom,渲染结果与浏览器一致
// 一个测试进程只编译一次产物；每次挂载仍执行独立的模块、创建新的 DOM。
let run
const REQUEST_TIMEOUT_MS = 5 * 1000

// Node 会保留已结束子用例的 after 回调。独立作用域让回调执行后不再引用整次挂载。
function onceAfter(cleanup) {
  async function dispose() {
    const pending = cleanup
    cleanup = null
    await pending?.()
  }
  after(dispose)
  return dispose
}

export async function loadPlugin({ sessions, workspaces, routes, initialStorage = null, viewport = null, uiWorkspace = null }) {
  if (!run) {
    const source = await readFile(join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8')
    run = new Function('window', 'document', 'require', 'exports', 'module', 'fetch', 'EventSource', source)
  }
  const roots = []
  const cleanups = []
  let plugin
  const dom = installDom()
  enableAct()
  // 在挂载前登记，覆盖初始化抛错、断言中断和漏调 dispose 的路径。
  const React = loadReact()
  const ReactDOM = loadReactDom()
  const dispose = onceAfter(unmount)
  const refresh = () => settleOnce(React, 10)
  const sseUrls = []
  const sources = []
  const EventSourceStub = eventSourceStub(sseUrls, sources)
  const busListeners = new Set()
  const toasts = []
  const commonToolsStub = {
    toast: {
      show(text, options = {}) {
        toasts.push({ text: String(text), ...options })
        const node = dom.document.createElement('div')
        node.className = `dsh-toast dsh-toast--${options.kind ?? 'info'}`
        node.textContent = String(text)
        dom.document.body.appendChild(node)
      },
    },
    setupCommonTools: () => ({
      subscribe(listener) {
        busListeners.add(listener)
        return () => busListeners.delete(listener)
      },
      publish() {},
    }),
  }

  let entry = null
  // 产物装配时读 window 与 document:用 jsdom 的真实 window,行为与浏览器一致
  const windowStub = dom.window
  if (viewport !== null) {
    Object.defineProperty(windowStub, 'innerWidth', { value: viewport.width, configurable: true })
    Object.defineProperty(windowStub, 'innerHeight', { value: viewport.height, configurable: true })
  }
  if (initialStorage !== null) {
    for (const [key, value] of Object.entries(initialStorage)) windowStub.localStorage.setItem(key, value)
  }
  const { fetch, calls, gates, queues } = fakeFetch(routes, windowStub.location.href)
  windowStub.__ModuleLoader__ = { load: (value) => (entry = value) }
  // 宿主交出的根:记下真实根,渲染提交由司机器的 refresh 在 act 里统一驱动
  const ReactDOMStub = {
    createRoot(container) {
      const root = ReactDOM.createRoot(container)
      roots.push(root)
      return root
    },
  }
  const hostRequire = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom/client') return ReactDOMStub
    if (name === '@mzzsfy/dsh-common-tools/client') return commonToolsStub
    return {}
  }
  windowStub.EventSource = EventSourceStub
  dom.window.globalThis.EventSource = EventSourceStub
  run(windowStub, dom.document, hostRequire, {}, {}, fetch, EventSourceStub)
  if (entry === null) throw new Error('产物必须自注册')

  const snapshots = { sessions: observable(sessions), workspaces: observable(workspaces) }
  const services = {
    sessions: { list: snapshots.sessions },
    workspaces: { list: snapshots.workspaces },
    ...(uiWorkspace === null ? {} : { uiWorkspace }),
  }
  // 插槽桩:接受 inject 与 register,记下每个注册项的渲染函数,测试可以真的把它挂起来
  const slots = { entries: [] }
  const ctx = {
    get: (name) => services[name],
    effect: (fn) => {
      const dispose = fn()
      cleanups.push(() => dispose?.())
    },
    slots: {
      inject: (name, provide) => {
        // 两种写法都要支持:直接返回清理函数的普通函数,以及宿主那套 generator
        const produced = provide?.()
        if (produced !== null && typeof produced === 'object' && typeof produced.next === 'function') {
          const step = produced.next()
          return () => produced.return?.()
        }
        return () => produced?.()
      },
      register: (spec, render) => {
        slots.entries.push({ spec, render })
        return () => {
          const index = slots.entries.findIndex((item) => item.render === render)
          if (index >= 0) slots.entries.splice(index, 1)
        }
      },
    },
    inject: (names, provide) => {
      if (names.every((name) => services[name] !== undefined)) {
        provide({
          get: (name) => services[name],
          effect: (fn) => {
            const dispose = fn()
            cleanups.push(() => dispose?.())
          },
        })
      }
    },
  }
  const exports = entry.factory(hostRequire)
  // 生产挂载:apply 自己注入样式、建根、渲染 RunDashboardRoot。
  // 首次提交与 effect 里的异步读取都在同一个 act 作用域里结算
  await React.act(async () => {
    exports.apply(ctx)
    for (let index = 0; index < 10; index += 1) {
      await tick()
    }
  })
  await refresh()


  plugin = {
    dom,
    document: dom.document,
    exports,
    // 复用同一个 factory 对象再 apply 时要用同一份 ctx 与入口
    ctx,
    // 跑一次「宿主卸载」:把这一轮 apply 登记的清理全部执行掉
    teardown: () => {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
    pageSession: exports.__testing?.pageSession ?? null,
    // 宿主快照:测试可以在两轮之间切走宿主当前会话
    snapshots,
    get ctxTarget() { const s = exports.__testing?.pageSession; return { hostWorkspace: s?.hostWorkspace, loaded: s?.state.loaded, current: s?.sessions?.list.getSnapshot()?.byId ? Object.keys(s.sessions.list.getSnapshot().byId) : null } },
    refresh,
    waitFor: (predicate, message) => waitForSettled(refresh, predicate, message, { React }),
    calls,
    sseUrls,
    // 宿主插槽里注册过的渲染函数:设置区就是这样被真的挂起来的
    slots,
    // 把某个路径的读取挡在闸门上,返回放开函数
    hold(path) {
      let release = () => {}
      const gate = new Promise((done) => {
        release = done
      })
      gates.set(path, gate)
      return (value) => {
        gates.delete(path)
        release(value)
      }
    },
    // 每次请求各自悬停:返回一个控制器,按到达顺序拿第 n 个请求的放行函数
    holdEach(path) {
      const queue = { pending: [], waiting: null }
      queues.set(path, queue)
      const controller = {
        // 等到已经有 count 个请求挂在闸门上
        async waitFor(count) {
          while (queue.pending.length < count) {
            let timer
            try {
              await new Promise((done, reject) => {
                queue.waiting = done
                timer = setTimeout(() => reject(new Error(`${path} 未收到第 ${count} 个请求`)), REQUEST_TIMEOUT_MS)
              })
            } finally {
              clearTimeout(timer)
              queue.waiting = null
            }
          }
          return controller
        },
        // 放行第 index 个(0 起):用它的 deferred 结束那一次请求
        release(index) {
          const slot = queue.pending[index]
          if (slot === undefined) throw new Error(`没有第 ${index} 个待放行的 ${path} 请求`)
          slot.release()
        },
        stop() {
          queues.delete(path)
        },
      }
      return controller
    },
    // 事件源的原生事件(open / error)投递
    async deliverRaw(source, name, payload, flushEvent = false) {
      await React.act(async () => {
        source.deliver(name, payload)
        if (flushEvent) await tick()
      })
      await refresh()
    },
    sources,
    async emitBus(payload) {
      await React.act(async () => {
        for (const listener of [...busListeners]) listener(payload)
      })
      await refresh()
    },
    busListenerCount: () => busListeners.size,
    toasts,
    React,
    Refresh: refresh,
    get pageSession() {
      return exports.__testing.pageSession
    },
    // 当前所有选中流(带 runId 的连接)
    selectedSources: () => sources.filter((source) => source.url.includes('runId=')),
    selectedUrls: () => sources.filter((source) => source.url.includes('runId=')).map((source) => source.url),
    selectedUrl: () => sources.find((source) => source.url.includes('runId='))?.url,
    // 在输入框里打字:React 受控组件要先把值写进原生节点再派发 input
    async typeInto(node, value) {
      await React.act(async () => {
        // setter 必须取自节点自己的原型:跨原型调用 jsdom 会拒
        const proto = node instanceof dom.window.HTMLTextAreaElement
          ? dom.window.HTMLTextAreaElement.prototype
          : dom.window.HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await refresh()
      // 编辑器有自己的渲染队列(微任务 + 独立 root),等它排空再返回,
      // 否则紧接的手势会读到上一轮草稿
      await refresh()
    },
    // 键盘事件:受控输入框的回车/转义由 React 的 onKeyDown 接收
    async keyDown(node, key) {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      await React.act(async () => {
        node.dispatchEvent(event)
      })
      await refresh()
      return event
    },
    // 拖动分隔条:jsdom 没有 PointerEvent,直接把 pointerdown 交给节点上 React 挂的处理函数,
    // 后续 pointermove 派发到元素所在文档的 window(与生产接线一致)
    async dragSplitter(node, delta) {
      const props = Object.keys(node).find((key) => key.startsWith('__reactProps$'))
      const onPointerDown = props === undefined ? undefined : node[props]?.onPointerDown
      assert.equal(typeof onPointerDown, 'function', '分隔条必须挂了 pointerdown 处理')
      const axis = node.getAttribute('aria-orientation') === 'vertical' ? 'clientX' : 'clientY'
      const start = 100
      onPointerDown({
        currentTarget: node,
        target: node,
        [axis]: start,
        pointerId: 1,
        button: 0,
        isPrimary: true,
        currentTarget: node,
        nativeEvent: { pointerId: 1, type: 'pointerdown' },
        preventDefault () {},
        stopPropagation () {},
        nativeEvent: { [axis]: start, pointerId: 1 },
      })
      const move = new dom.window.Event('pointermove', { bubbles: true })
      Object.defineProperty(move, 'pointerId', { value: 1 })
      Object.defineProperty(move, axis, { value: start + delta })
      // 处理函数挂在元素所在文档的 window 上:派发到同一个目标
      const view = node.ownerDocument?.defaultView ?? dom.window
      await React.act(async () => {
        view.dispatchEvent(move)
      })
      const up = new dom.window.Event('pointerup', { bubbles: true })
      Object.defineProperty(up, 'pointerId', { value: 1 })
      Object.defineProperty(up, axis, { value: start + delta })
      await React.act(async () => {
        view.dispatchEvent(up)
      })
      await refresh()
    },
    async contextMenu(node) {
      await React.act(async () => {
        node.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      await refresh()
    },
    // 日志页动作只能从右键或更多菜单进入,测试统一走右键以覆盖菜单到动作的完整路径
    async logMenuAction(id) {
      const logView = this.document.querySelector('.rd-logview')
      assert.ok(logView !== null, '日志区在')
      await this.contextMenu(logView)
      const item = this.document.querySelector(`[data-role="row-menu"] [data-menu-item="${id}"]`)
      assert.ok(item !== null, `日志菜单有 ${id}`)
      await this.click(item)
    },
    // 把日志区滚到某个位置并派发滚动事件
    async scrollLog(top) {
      const box = this.document.querySelector('.rd-log')
      assert.ok(box !== null, '日志区在')
      await React.act(async () => {
        box.scrollTop = top
        box.dispatchEvent(new dom.window.Event('scroll'))
      })
      await refresh()
    },
    // 向全局订阅投一帧(data 是线上那一行 JSON);frame 的来源是网络,更新同样要在 act 内结算
    async emitFrame(frame) {
      const global = sources.find((source) => source.url.includes('runId=') === false)
      assert.ok(global !== undefined, '需要先建立全局订阅')
      await React.act(async () => {
        global.deliver('message', { data: JSON.stringify(frame) })
      })
      await refresh()
    },
    // 用户手势:真实的 DOM click
    async click(node) {
      await React.act(async () => {
        node.click()
      })
      await refresh()
    },
    async setSessions(next) {
      await React.act(async () => {
        snapshots.sessions.set(next)
        await tick()
      })
      await refresh()
    },
    dispose,
  }
  return plugin

  async function unmount() {
    try {
      // 先让在途读取全部结算(面板还在挂载中,更新都在 act 内),再卸载
      await settleOnce(React, 12)
      await React.act(async () => {
        for (const cleanup of cleanups.splice(0)) cleanup()
        for (let index = 0; index < 4; index += 1) {
          await tick()
        }
      })
      for (const root of roots.splice(0)) {
        await React.act(async () => {
          root.unmount()
          // 卸载引发的清理(断开订阅、取消定时器)也在同一个 act 里结算
          for (let index = 0; index < 6; index += 1) {
            await tick()
          }
        })
      }
      // 卸载后可能还有在途读取:多结算几轮再拆窗口,不留游离任务
      await settleOnce(React, 10)
    } finally {
      dom.restore()
      disableAct()
      // 用例也可能自行登记 t.after(() => plugin.dispose())，只保留可重复调用的卸载入口。
      for (const key of Object.keys(plugin ?? {})) {
        if (key !== 'dispose') delete plugin[key]
      }
    }
  }
}

export const textOf = (document) => document.body.textContent ?? ''
export const buttonByText = (document, label) =>
  [...document.querySelectorAll('button')].find((node) => (node.textContent ?? '').trim() === label)
// 图标按钮没有可见文字,按无障碍名找(IDEA 式工具栏按钮的定位口径)
export const buttonByAria = (document, label) =>
  [...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? '').trim() === label)
// 列表里的配置行数(不含分组头)
export const countRows = (plugin) => plugin.document.querySelectorAll('.rd-list .rd-row').length
export const logTextOf = (document) => {
  const box = document.querySelector('.rd-log')
  return box === null ? '' : (box.textContent ?? '')
}
