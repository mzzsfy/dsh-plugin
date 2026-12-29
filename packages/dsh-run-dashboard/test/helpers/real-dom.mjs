// 真实 DOM 夹具:jsdom 文档 + 仓库里已有的真实 react / react-dom。
//
// 组件测试必须跑真 React:自制 hook 运行时会把 hooks、重渲与状态上浮的顺序搞错,
// 测出来的东西和宿主里跑的不是一回事。
// React 19 从兄弟包 dsh-stock-assistant 的安装目录解析(仓库里唯一一份真实安装)。

import { createRequire } from 'node:module'
import { getActiveResourcesInfo } from 'node:process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = resolve(here, '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const REACT_HOME = join(REPO_ROOT, 'packages', 'dsh-stock-assistant')
const require = createRequire(join(REPO_ROOT, 'package.json'))

// jsdom 的全局要装到 globalThis:react-dom 在模块内直接读 window / document
const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'CustomEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'ResizeObserver',
]

export function installDom() {
  const { JSDOM } = require(require.resolve('jsdom', { paths: [REPO_ROOT] }))
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
  const saved = new Map()
  for (const key of GLOBALS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    const value = dom.window[key]
    if (value === undefined) continue
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    window: dom.window,
    document: dom.window.document,
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
      dom.window.close()
    },
  }
}

export function loadReact() {
  return require(require.resolve('react', { paths: [REACT_HOME] }))
}

export function loadReactDom() {
  return require(require.resolve('react-dom/client', { paths: [REACT_HOME] }))
}

// 让出一拍宏任务:微任务与 Promise 链在此期间全部结算。
// 不用 setTimeout(0):Windows 定时器分辨率粗,单拍即达十几毫秒,按拍等待的渲染夹具会被整体拖慢
export const tick = () => new Promise((done) => setImmediate(done))

// 让 timer 队列走一轮:线程池 IO(真实文件读取)的完成回调与浏览器式异步任务(受控 details 的 toggle 等)
// 都不经 immediate 队列,只有定时器拍能让它们执行
const ioTick = () => new Promise((done) => setTimeout(done, 0))
// 在途线程池 IO 的句柄类型:完成后从活动资源里消失。PipeWrap/TTYWrap/Server 等常驻句柄不在此列,
// 否则等不到归零
// readFile 最后一段异步关闭在 Node 上显示为 CloseReq，仍属于未完成的读取。
const THREADPOOL_RESOURCE_PREFIXES = ['FSReq', 'CloseReq', 'GetAddrInfoReq', 'GetNameInfoReq', 'DNSChannel']
// 在途 IO 的等待上限:完成时机随负载浮动,上限只防夹具挂死,不是正常路径
const MAX_IO_WAIT_ROUNDS = 1_000
const WAIT_TIMEOUT_MS = 5 * 1000

const pendingThreadpoolIO = () => getActiveResourcesInfo()
  .some((resource) => THREADPOOL_RESOURCE_PREFIXES.some((prefix) => resource.startsWith(prefix)))

// 一次 act 里把所有轮次跑完:act 作用域不重叠,也不会在两次 act 之间漏出更新。
// 用 act 包裹刷新:组件里的异步读取与 setState 都在 act 的作用域里结算,
// 测试结束后不会再有游离的 React 任务跑在已拆除的窗口上。
// 末尾先留一拍定时器让 timer 队列走一轮(浏览器式异步任务靠它,契约由 helper-settle.test.mjs 锁定);
// 之后若仍有在途线程池 IO 则等到归零,不赌一拍够不够。多段链路仍由调用方按谓词等
export async function settleOnce(React, rounds = 10) {
  await React.act(async () => {
    for (let index = 0; index < rounds; index += 1) {
      await tick()
    }
    await ioTick()
    await tick()
    for (let waited = 0; pendingThreadpoolIO(); waited += 1) {
      if (waited >= MAX_IO_WAIT_ROUNDS) throw new Error(`线程池 IO 超过 ${MAX_IO_WAIT_ROUNDS} 轮未完成`)
      await ioTick()
      await tick()
    }
    // 线程池句柄归零可能早于完成回调派发一轮,再走一圈事件循环让 promise 链接收
    await tick()
  })
}

export async function waitFor(refresh, predicate, message, { React = null, timeoutMs = WAIT_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs
  const pause = () => new Promise((done) => setTimeout(done, 0))
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message ?? `等待条件超时: ${predicate.name || '未命名谓词'}`)
    if (React === null) await pause()
    else await React.act(async () => { await pause() })
    await refresh()
  }
}

// 等 React 把这次更新刷到 DOM 上。
export async function settle(React, rounds = 6) {
  await settleOnce(React, rounds)
}

// 装 act 支持:React 19 用它标记「这次更新由测试驱动」。
// act 环境是全局开关,必须在**装载产物之前**打开,否则首次挂载与 effect 里的更新都会告警
export function enableAct() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
}

// 拆掉 act 环境:测试结束后不能让别的测试文件继承这个开关
export function disableAct() {
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
}
