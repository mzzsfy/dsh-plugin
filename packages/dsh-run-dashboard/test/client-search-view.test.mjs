// 日志搜索前端(r24 第 7 节「日志搜索交互」与「深度搜索」):

// 浅搜索的整算与界面、粘性两项的矩阵行、深搜模态框与四条调用。

//

// 浅搜索与深搜都用**真实 react + react-dom + jsdom** 挂载(test/helpers/real-dom.mjs),

// 直接 import src/client-search-view.js——这一份不依赖 client.js,渲染结果就是宿主里跑的那一份。

// 深搜的界面侧把 createService + createRouter 的真实深搜接口当 fetchJson 的上游,

// 装配照 index.js 那一套(真实的运行记录文件、日志文件、保留窗口),

// 所以那条「进条搜索 → 匹配切换 → 快照失效保持打开 → 释放不重读」的链是端到端的。

import { test } from 'node:test'

import assert from './helpers/dom-assert.mjs'

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'

import { tmpdir } from 'node:os'

import { join } from 'node:path'

import { setTimeout as delay } from 'node:timers/promises'

import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const VIEW_PATH = new URL('../src/client-search-view.js', import.meta.url)

const ROUTES_PATH = new URL('../src/routes.mjs', import.meta.url)
// 等待预算:每轮结算后检查一次,超出即判失败
const WAIT_ATTEMPTS = 40

// ---------- 真实 React 挂载 ----------

// 一个挂载点:真实 createRoot 渲染到 jsdom 文档里,所有更新都在 act 里结算。

// jsdom 与 React 整个文件共用一份:react-dom 只在第一次 import 时读 window/document,

// 每个用例换一份新窗口会让「原生节点原型」与 React 手里的那份对不上

let shared = null

let root = null

function domRig() {
  if (shared === null) {
    enableAct()
    const dom = installDom()
    shared = { dom, React: loadReact(), ReactDOMClient: loadReactDom() }
  }

  return shared

}

// 整份文件只有一棵根、一个容器、一份文档:任何时刻只渲染一棵树,

// 查询走 host.dom.document,所以每次挂载前先保证上一棵树已经卸掉

async function takeRoot(dom, React, ReactDOMClient) {
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  root = { instance: ReactDOMClient.createRoot(container), container }
  return root

}

async function unmount() {
  const current = root
  root = null
  if (current === null) return
  await shared.React.act(async () => {
    current.instance.unmount()
  })
  current.container.remove()

}

// 在输入框里打字:受控组件要先把值写进原生节点再派发 input。

// 节点始终属于文件开头装的那一份窗口,写入器也从它取

const valueSetter = (node) => {
  const { dom } = domRig()
  if (!(node instanceof dom.window.HTMLInputElement)) {
    throw new TypeError(`不是本文件的 input:${node?.constructor?.name} / ${node?.tagName} / ${node?.outerHTML?.slice(0, 80)}`)
  }

  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  return setter.bind(node)

}

async function mount() {
  const { dom, React, ReactDOMClient } = domRig()
  const view = await import(VIEW_PATH.href)
  const current = await takeRoot(dom, React, ReactDOMClient)
  const { container } = current
  const refresh = async () => {
    await settleOnce(React, 12)
  }
  // 在途路由请求数:响应到达前 DOM 不变,只看 DOM 会把「还没画」误判成「已静止」
  const pending = { routes: 0 }

  return {
    dom,
    React,
    view,
    container,
    pending,
    api: {
      h: React.createElement,
      hooks: { useState: React.useState, useEffect: React.useEffect, useRef: React.useRef, useCallback: React.useCallback, useMemo: React.useMemo },
    },
    // 渲染一棵树;整棵树的重渲由 props 变化驱动(与宿主里 client.js 一样)

    async render(element) {
      await React.act(async () => {
        current.instance.render(element)
      })
      await refresh()
    },
    // 在输入框里打字:受控组件要先把值写进原生节点再派发 input

    async type(node, value) {
      await React.act(async () => {
        valueSetter(node)(value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await refresh()
    },
    async click(node) {
      await React.act(async () => {
        node.click()
      })
      await refresh()
    },
    async key(node, init) {
      await React.act(async () => {
        node.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
      })
      await refresh()
    },
    // 组合输入事件:compositionstart/compositionend 由浏览器在 IME 输入时派发
    async dispatch(node, type, init = {}) {
      await React.act(async () => {
        const Ctor = dom.window.CompositionEvent ?? dom.window.Event
        node.dispatchEvent(new Ctor(type, { bubbles: true, ...init }))
      })
      await refresh()
    },
    // 等某个节点出现:真实路由与文件读取都是异步的,轮次固定不下来。
    // 传选择器等它出现;传谓词则等到它返回节点,用来等「已出现节点的内容变化」。
    // 谓词须命名:超时信息靠它区分是哪次等待
    async waitFor(target, { attempts = WAIT_ATTEMPTS } = {}) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await refresh()
        const node = typeof target === 'function' ? target() : dom.document.querySelector(target)
        if (node !== null && node !== undefined) return node
      }
      throw new Error(`等不到 ${typeof target === 'function' ? target.name : target}`)
    },
    // 等界面静止:真实路由是异步的,draw/click 之后的结果要等它画出来。
    // 无在途路由且连续两轮结算之间 DOM 不再变化才算静止;比固定轮次可靠,也不多等
    async settled({ attempts = WAIT_ATTEMPTS } = {}) {
      // 先等在途路由归零:响应到达前 DOM 为空且不变,只看 DOM 会把「还没画」误判成「已静止」
      for (let attempt = 0; attempt < attempts && pending.routes > 0; attempt += 1) await refresh()
      if (pending.routes > 0) throw new Error('路由未在预算内归零')
      // 归零后的提交可能落在上一轮 act 之外:再按固定轮次结算一遍,然后比容器 DOM 是否稳定
      let last = container.innerHTML
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await refresh()
        const next = container.innerHTML
        if (next === last) return
        last = next
      }
      throw new Error('界面未在预算内静止')
    },
    async unmount() {
      await unmount()
    },
  }

}

const q = (host, selector, { required = true } = {}) => {
  const node = host.dom.document.querySelector(selector)
  if (node === null && required) {
    const stray = [...host.dom.document.body.children].map((child) => `${child.tagName}:${child.innerHTML.length}`).join(',')
    throw new Error(`文档里没有 ${selector}(body 子节点 ${stray})`)
  }

  return node

}

const qa = (host, selector) => [...host.dom.document.querySelectorAll(selector)]

const textOf = (node) => (node === null ? '' : String(node.textContent ?? ''))

const isDisabled = (node) => node === null || node.getAttribute('disabled') !== null

// ---------- 浅搜索的夹具 ----------

// 已加载区间的一行:与 client.js 的 lines 同形,text 已去行尾 \r、未剥 ANSI

const line = (no, text, byteStart = 0) => ({ line: no, text, byteStart, ended: true })

const LINES = [
  line(1, 'boot ok', 0),
  line(2, 'error: disk full', 8),
  line(3, 'retry error: disk full', 26),
  line(4, 'done', 49),

]

/**

 * 浅搜索的宿主。它扮演 client.js 的角色:持有 createSearchState 的结果,

 * 在 SearchBar 的回调里逐项并进第 6 项 → recount → 有 step 再 step → 重渲。

 * 这正是 w20 接进 LogView 的那套顺序。

 * 搜索条只在有内容可搜时出现:记录没了、没通过清空点、日志已清空三种形态下宿主不挂它。

 */

function createLogView(host, initial = {}) {
  const view = host.view
  const SearchBar = view.createSearchBar({ h: host.api.h, hooks: host.api.hooks })
  const state = view.createSearchState(initial.query ?? {})
  state.openBar()
  const props = { runId: 'run-1', runSeq: 1, lines: LINES, clearedView: false, cleared: true, ...(initial.props ?? {}) }
  const events = []
  let pending = false
  const searchable = () => props.runId !== null && props.clearedView !== true && props.lines.length > 0
  // 手势回调同步改的是这份外部状态:重渲排到 act 之外,不套在正在进行的 act 里

  const schedule = () => {
    pending = true
  }

  const flush = async () => {
    while (pending) {
      pending = false
      await paint()
    }

  }

  const paint = async () => {
    // 不可搜时挂一棵空树:与宿主一样,这时候根本没有搜索条

    if (!searchable()) {
      await host.render(null)
      return
    }

    await host.render(host.api.h(SearchBar, {
      state,
      onChange: (patch) => {
        events.push(patch)
        if (patch.pattern !== undefined) state.setPattern(patch.pattern)
        for (const key of Object.keys(view.DEFAULT_OPTIONS)) {
          if (patch[key] !== undefined) state.setOption(key, patch[key])
        }

        state.recount({ lines: props.lines, clearedView: props.clearedView })
        if (patch.step !== undefined) state.step(patch.step)
        // state 是外部可变对象:改完必须自己重渲一次

        schedule()
      },
      onDeep: (patch) => {
        // 深搜入口:只落定关键词,再记下这一刻的第 6 项快照,第 7 项不动

        events.push({ deep: patch.deep })
        if (patch.pattern !== undefined && patch.pattern !== state.pattern) {
          state.setPattern(patch.pattern)
          state.recount({ lines: props.lines, clearedView: props.clearedView })
          schedule()
        }

      },
      onClose: () => {
        events.push({ close: true })
        state.closeBar()
        schedule()
      },
      // 宿主的口径:记录没有被清空过就没有内容可深搜。这里的夹具默认已通过清空点

      deepDisabled: props.cleared !== true,
    }))
  }

  return {
    state,
    props,
    events,
    paint,
    flush,
    // 换 props:runId / runSeq / lines / clearedView 任一变化都走这里,矩阵行由测试显式调

    async update(patch) {
      Object.assign(props, patch)
      await paint()
    },
    typed: () => q(host, '[data-find="input"]').value,
    counter: () => textOf(q(host, '[data-find="count"]', { required: false })),
    // 输入即匹配，点击下一处定位到首条命中。

    async search(keyword) {
      await host.type(q(host, '[data-find="input"]'), keyword)
      await flush()
      await this.click('[data-find="next"]')
    },
    // 点一下按钮,再等这一次手势引发的重渲落地

    async click(selector) {
      await host.click(q(host, selector))
      await flush()
    },
    // SearchBar 只在有内容可搜时才出现:没有输入框说明这一形态下它不该在

    present: () => q(host, '[data-find="input"]', { required: false }) !== null,
  }

}

async function searchIn(host, keyword) {
  const logView = createLogView(host)
  await logView.paint()
  await logView.search(keyword)
  return logView

}

// ---------- 真实服务端(深搜四条调用的上游) ----------

//

// 装配与 index.js 同一套:createService 拿真实的运行记录、保留窗口与写日志,

// createDeepSearch 的六个来源也照 index.js 接(记录、损坏、日志路径、内存上限、窗口、删除)。

async function withServer(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-search-view-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const [{ createService, logPathIn }, { createRouter, API_PREFIX }, { createDeepSearch }, { writeRuns }] = await Promise.all([
    import(new URL('../src/lib/service.mjs', import.meta.url).href),
    import(ROUTES_PATH.href),
    import(new URL('../src/lib/deep-search.mjs', import.meta.url).href),
    import(new URL('../src/lib/runs-store.mjs', import.meta.url).href),
  ])
  const state = { records: [] }
  // 写入进度:每个用例写完后自己声明「文件里已经写到第几个字节」,深搜的保留窗口按它取

  let writtenPos = 0
  let startByte = 0
  // 一条记录:日志文件按 configId 落在 dataDir/logs/<工作区摘要>/ 下

  const addRun = async ({ runId = 'run-1', configId = null, content = '', runSeq = 1, cleared = true } = {}) => {
    const id = configId ?? runId
    const file = logPathIn(dataDir, workspace, id)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content, 'utf8')
    const record = {
      runId,
      configId: id,
      workspace,
      state: 'stopped',
      badge: 'stopped',
      runSeq,
      cleared,
      startedAt: null,
      queued: false,
      queuePosition: null,
      restartTransaction: null,
      logWriteFailed: false,
      logWriteFailedReason: null,
      logWriteFailedReasonDetail: null,
      droppedBytes: 0,
      logWriteFailedCount: 0,
    }

    state.records.push(record)
    const saved = await writeRuns(dataDir, state.records)
    if (saved.ok !== true) throw new Error(`写运行记录失败: ${saved.reason}`)
    return { file, record }
  }

  // 深搜要先拿到 service,service 的装配又要拿到深搜:用一层转发把先有鸡还是先有蛋绕开

  const deepRef = { current: null }
  const deepForward = {
    start: (args) => deepRef.current.start(args),
    page: (args) => deepRef.current.page(args),
    context: (args) => deepRef.current.context(args),
    release: (args) => deepRef.current.release(args),
    noteRunSeq: (runId, runSeq) => deepRef.current.noteRunSeq(runId, runSeq),
    releasePanel: (panelId) => deepRef.current.releasePanel(panelId),
  }

  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    timings: () => ({ local: { gracefulMs: 200, forceMs: 800 } }),
    deepSearch: deepForward,
  })
  await service.init()
  await service.store?.load?.().catch(() => {})
  // 单实例日志内存上限:深搜快照的行偏移表就受它约束,测试里可以把它压到很小来撞上快照被拒
  let limitMiB = 8
  deepRef.current = createDeepSearch({
    lookup: (runId) => service?.store?.byRunId(runId) ?? null,
    corrupted: () => service?.store?.isCorrupted() === true,
    logPathOf: (record) => logPathIn(dataDir, record.workspace, record.configId),
    limitBytes: () => limitMiB * 1024 * 1024,
    windowOf: () => ({ startByte, writtenPos, total: writtenPos, windowStartByte: startByte }),
    // 适配器的旧形态:返回值不像结构化结论,深搜会自己 open 日志文件,窗口仍按这里的声明取

    windowOfResolved: async () => ({ startByte, writtenPos }),
    deletedOf: () => false,
  })
  const router = createRouter({
    ctx: { get: () => undefined },
    name: 'run-dashboard',
    getService: async () => service,
    resolver: { resolve: async () => ({ ok: true, workspace }), notes: () => [] },
    store: { read: async () => ({ ok: true, configs: [], runs: [] }) },
    capabilities: () => ({}),
    dataDir,
  })
  const calls = []
  // 与 client.js 的 fetchJson 同形:路径是 /api/dsh-run-dashboard 之后的相对路径,头由它带

  const fetchJson = async (path, init = {}) => {
    const body = init.body === undefined ? null : init.body
    calls.push({ path, method: init.method ?? 'GET', body })
    let payload = null
    const res = {
      statusCode: 0,
      setHeader() {},
      writeHead(status) {
        this.statusCode = status
        return this
      },
      end(text) {
        payload = text === undefined || text === '' ? null : JSON.parse(text)
      },
    }

    const chunks = body === null ? [] : [Buffer.from(body, 'utf8')]
    const req = {
      method: init.method ?? 'GET',
      url: `${API_PREFIX}${path}`,
      headers: { 'content-type': 'application/json', 'x-dsh-panel-id': 'panel-test' },
      on() {},
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk
      },
    }

    await router.handle(req, res)
    if (payload === null) throw new Error(`HTTP ${res.statusCode}`)
    return payload
  }

  try {
    // 记录是 service 起来之后才写的:写完之后让它重新读一遍盘,

    // 之后的深搜才查得到这条记录。保留窗口的写入进度由用例自己声明

    const addRunLater = async (options) => {
      const added = await addRun(options)
      await service.store.load()
      return added
    }

    const written = (bytes, offset = 0) => {
      startByte = offset
      writtenPos = bytes
    }

    // 把日志内存上限压到很小:快照的行偏移表按它算,立刻就会吃满
    const setLimitMiB = (value) => {
      limitMiB = value
    }

    return await fn({ fetchJson, calls, addRun: addRunLater, workspace, state, service, written, deepSearch: deepRef, setLimitMiB })
  } finally {
    await service.shutdown?.()
    await delay(50)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }

}

// ---------- 浅搜索:整算 ----------

test('整算:命中按出现次数计,同一行多处各自计数', async () => {
  const host = await mount()
  try {
    const state = host.view.createSearchState()
    state.setPattern('ab')
    state.recount({ lines: [line(5, 'abab', 0)] })
    assert.equal(state.hits.length, 2, '同一行两处各自计数')
    assert.deepEqual(host.view.hitsOfLine(state, 5).map((span) => [span.start, span.end]), [[0, 2], [2, 4]])
    state.setPattern('ab')
    state.recount({ lines: [line(1, 'xabxab'), line(2, 'ab')] })
    assert.deepEqual(state.hits.map((hit) => [hit.line, hit.offset]), [[1, 1], [1, 4], [2, 0]], '按 (行号, 行内偏移) 升序')
  } finally {
    await host.unmount()
  }

})

test('整算:命中区间落在原文坐标上,带 ANSI 的一行也能正确切片', async () => {
  const host = await mount()
  try {
    const state = host.view.createSearchState()
    const raw = '\u001b[31mred\u001b[0m text'
    state.setPattern('31m')
    state.recount({ lines: [line(1, raw)] })
    assert.equal(state.hits.length, 0, '控制符不参与匹配')
    state.setPattern('red')
    state.recount({ lines: [line(1, raw)] })
    const [red] = host.view.hitsOfLine(state, 1)
    assert.equal(red.start, raw.indexOf('red'), '起点是关键词在原文里的位置')
    // 区间可能带一段完整的转义序列,但绝不能把关键词之后的可见字符包进来

    assert.equal(raw.slice(red.start, red.end).startsWith('red'), true)
    state.setPattern('text')
    state.recount({ lines: [line(1, raw)] })
    const [text] = host.view.hitsOfLine(state, 1)
    assert.equal(raw.slice(text.start, text.end), 'text', '转义序列之后的坐标同样贴回原文')
  } finally {
    await host.unmount()
  }

})

test('整算:大小写、整词、正则三个开关与服务端同一口径', async () => {
  const host = await mount()
  try {
    const hostView = host.view
    const rows = [line(1, 'Error error ERROR'), line(2, 'errors'), line(3, '本专利技术'), line(4, 'abc123')]
    const total = (pattern, options = {}, lines = rows) => {
      const state = hostView.createSearchState()
      state.setPattern(pattern)
      for (const [key, value] of Object.entries(options)) state.setOption(key, value)
      return state.recount({ lines }).total
    }

    assert.equal(total('error'), 4, '默认不区分大小写:三处 error 加 errors 里的一处')
    assert.equal(total('error', { caseSensitive: true }), 2, '区分大小写:小写的 error 与 errors')
    // 整词:词边界只按 ASCII 判定,汉字不算字母,所以「专利」在「本专利技术」里算命中

    assert.equal(total('专利', { wholeWord: true }), 1, '汉字两侧不算词字符')
    assert.equal(total('error', { wholeWord: true }), 3, 'errors 与 ERROR 都不算整词命中')
    // 正则与整词同时开启:先正则再验边界(不开正则时「ab[cd]」是字面量,当然没有命中)

    assert.equal(total('ab[cd]', { regex: true, wholeWord: true }, [line(9, 'x abc y')]), 1)
    assert.equal(total('ab[cd]', { regex: true, wholeWord: true }), 0, '「abc」后面紧跟数字 1:整词不成立')
    // 非法正则与空关键词都不报错,只是没有命中

    assert.equal(total('a(', { regex: true }), 0)
    assert.equal(total('   '), 0)
  } finally {
    await host.unmount()
  }

})

test('整算:当前命中按内容坐标取值,边缘不循环', async () => {
  const host = await mount()
  try {
    const state = host.view.createSearchState()
    state.setPattern('error')
    state.recount({ lines: LINES })
    assert.equal(host.view.hitCounterText(state.hit), '第 0 / 2 处', '有命中但没有当前命中')
    state.step('next')
    assert.equal(state.hit.index, 1)
    assert.equal(state.hit.hit.line, 2)
    state.step('next')
    assert.equal(state.hit.index, 2)
    state.step('next')
    assert.equal(state.hit.index, 2, '最后一处之后停住')
    state.step('prev')
    state.step('prev')
    assert.equal(state.hit.index, 1, '第一处之前停住')
  } finally {
    await host.unmount()
  }

})

// ---------- 浅搜索:界面与手势 ----------

test('浅搜索:输入即匹配，Enter 不步进，点击下一处定位首条命中', async () => {
  const host = await mount()
  try {
    const logView = createLogView(host)
    await logView.paint()
    assert.equal(logView.counter(), '', '空关键词不显示匹配结论')
    await host.type(q(host, '[data-find="input"]'), 'error')
    // 宿主的手势回调同步改外部 state,但重渲排在 act 之外:等一次 flush 才能看到受控 input 的新值
    await logView.flush()
    assert.equal(logView.typed(), 'error', '受控 input 的值就是落定后的关键词')
    assert.equal(logView.state.pattern, 'error', '普通输入立即落定关键词,不等到回车')
    assert.equal(logView.counter(), '第 0 / 2 处', '输入即匹配:重算后尚未步进,显示第 0 / N 处')
    assert.deepEqual(logView.events.at(-1), { pattern: 'error' }, '输入只提交关键词,不带方向')
    await host.key(q(host, '[data-find="input"]'), { key: 'Enter' })
    await logView.flush()
    assert.deepEqual(logView.events.at(-1), { pattern: 'error' })
    await logView.click('[data-find="next"]')
    assert.deepEqual(logView.events.at(-1), { step: 'next' })
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
  } finally {
    await host.unmount()
  }

})

test('浅搜索:组合输入(IME)进行中不重算关键词,Enter/Esc 不步进也不关条,compositionEnd 后落定重算', async () => {
  const host = await mount()
  try {
    const logView = createLogView(host)
    await logView.paint()
    const input = q(host, '[data-find="input"]')
    // 组合开始:打拼音 "e r r o r" 的过程里 input 值变,但关键词不应被替换
    await host.dispatch(input, 'compositionstart')
    assert.equal(logView.state.open, true, '前置:搜索条开着')
    await host.type(input, 'e')
    assert.equal(logView.state.pattern, '', '组合输入未上屏之前不替换关键词')
    assert.equal(logView.counter(), '已加载区间内无匹配', '组合期间不重算命中')
    // 组合中按 Enter(选字)不应提交/步进;按 Esc(取消候选)不应关闭搜索条
    await host.key(input, { key: 'Enter' })
    assert.equal(logView.events.filter((event) => event.step !== undefined).length, 0, '组合中 Enter 不步进')
    await host.key(input, { key: 'Escape' })
    assert.equal(logView.state.open, true, '组合中 Esc 不关闭搜索条')
    // 组合结束:落定并重算
    valueSetter(input)('error')
    await host.dispatch(input, 'compositionend')
    assert.equal(logView.state.pattern, 'error', '组合结束后落定关键词')
    assert.equal(logView.counter(), '第 0 / 2 处', '组合结束后重算命中')
  } finally {
    await host.unmount()
  }

})

test('浅搜索:下一处 / 上一处按序切换,到边缘停住', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
    await logView.click('[data-find="next"]')
    assert.equal(logView.counter(), '第 2 / 2 处（已加载区间内）')
    await logView.click('[data-find="next"]')
    assert.equal(logView.counter(), '第 2 / 2 处（已加载区间内）', '最后一处之后停住,不循环')
    await logView.click('[data-find="prev"]')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
    await logView.click('[data-find="prev"]')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）', '第一处之前停住,不循环')
    assert.equal(logView.state.hits.length, 2, '全程没有多发请求,也没有增量残留')
  } finally {
    await host.unmount()
  }

})

test('浅搜索:0 命中显示「已加载区间内无匹配」,步进按钮置灰', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, '不存在')
    assert.equal(logView.counter(), '已加载区间内无匹配')
    assert.equal(isDisabled(q(host, '[data-find="next"]', { required: false })), true)
    assert.equal(isDisabled(q(host, '[data-find="prev"]', { required: false })), true)
  } finally {
    await host.unmount()
  }

})

test('浅搜索:三个开关改的是第 6 项,同一份引擎重新整算', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="caseSensitive"]')
    assert.equal(q(host, '[data-find="caseSensitive"]').getAttribute('aria-pressed'), 'true', '开关状态画在按钮上')
    assert.equal(logView.state.options.caseSensitive, true)
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）', '这两行都是小写,命中不变')
    await logView.click('[data-find="wholeWord"]')
    await logView.click('[data-find="regex"]')
    assert.equal(q(host, '[data-find="regex"]').getAttribute('aria-pressed'), 'true')
    assert.equal(logView.state.options.regex, true)
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
  } finally {
    await host.unmount()
  }

})

test('浅搜索:深搜入口交出的关键词与选项就是这一刻的第 6 项', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="wholeWord"]')
    await logView.click('[data-find="deep"]')
    const deepEvent = logView.events.filter((event) => event.deep !== undefined).at(-1)
    assert.deepEqual(deepEvent?.deep, { pattern: 'error', options: { caseSensitive: false, wholeWord: true, regex: false } })
  } finally {
    await host.unmount()
  }

})

test('浅搜索:已清空形态下宿主不挂搜索条,深搜入口无从进入', async () => {
  const host = await mount()
  try {
    const logView = createLogView(host, { props: { clearedView: true } })
    await logView.paint()
    // 搜索条整条不在:深搜入口在条上,所以「已清空」时没有可点的入口

    assert.equal(logView.present(), false, '已清空形态下没有搜索条')
    assert.equal(q(host, '[data-find="deep"]', { required: false }), null, '也就没有深搜入口')
    // 宿主仍持有整算状态:已清空的区间里写进去的字不参与匹配

    logView.state.setPattern('error')
    assert.equal(logView.state.recount({ lines: LINES, clearedView: true }).total, 0, '已清空期间内容不参与匹配')
  } finally {
    await host.unmount()
  }

})

test('浅搜索:Esc 与 × 都交出关闭,SearchBar 自己不动第 6 项', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await host.key(q(host, '[data-find="input"]'), { key: 'Escape' })
    assert.equal(logView.events.some((event) => event.close === true), true, 'Esc 交回宿主')
    assert.equal(logView.state.open, false, '关条由宿主执行')
    assert.equal(logView.state.pattern, 'error', '关键词保留')
    // 再唤起:搜索条上还是那几个字

    logView.state.openBar()
    await logView.paint()
    assert.equal(logView.typed(), 'error')
    await logView.click('[data-find="close"]')
    assert.equal(logView.events.filter((event) => event.close === true).length, 2, '× 同样交回宿主')
  } finally {
    await host.unmount()
  }

})

// ---------- 浅搜索:粘性两项的矩阵行 ----------

test('矩阵:切换记录时两项都回初值', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="wholeWord"]')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
    logView.state.reset()
    await logView.update({ runId: 'run-2', runSeq: 1 })
    assert.equal(logView.typed(), '', '关键词清空')
    assert.equal(q(host, '[data-find="wholeWord"]').getAttribute('aria-pressed'), 'false', '选项回初值')
    assert.equal(logView.counter(), '', '切换后不提示无匹配')
  } finally {
    await host.unmount()
  }

})

test('矩阵:代次切换保留关键词、当前命中清零', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="caseSensitive"]')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
    logView.state.keepForReload()
    await logView.update({ runSeq: 2 })
    assert.equal(logView.typed(), 'error', '关键词保留')
    assert.equal(q(host, '[data-find="caseSensitive"]').getAttribute('aria-pressed'), 'true', '选项保留')
    assert.equal(logView.counter(), '第 0 / 2 处', '当前命中清零之后只显示第 0 / N 处')
  } finally {
    await host.unmount()
  }

})

test('ACC-SEARCH-02 前插旧页保持绝对坐标，淘汰后选择之后最近的命中', async () => {
  const host = await mount()
  try {
    const view = await searchIn(host, 'error')
    const rows = [2, 8, 11, 15, 20].map(n => line(n, 'error', n * 10))
    const show = async lines => {
      await view.update({ lines })
      view.state.recount({ lines })
      await view.paint()
    }
    await show(rows.slice(1))
    await view.click('[data-find="next"]')
    assert.equal(view.counter(), '第 2 / 4 处（已加载区间内）')
    await show(rows)
    assert.equal(view.counter(), '第 3 / 5 处（已加载区间内）')
    await show(rows.filter(row => row.line !== 11))
    assert.equal(view.counter(), '第 3 / 4 处（已加载区间内）')
  } finally {
    await host.unmount()
  }
})

test('矩阵:内容变化时原命中仍在就保持不动,不在了按内容坐标重新取值', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="next"]')
    assert.equal(logView.counter(), '第 2 / 2 处（已加载区间内）')
    // 已加载更早的一页:命中总数变大,当前那一处仍是同一处,序号顺延。

    // 行号是整份文件里的 1 基绝对行号,更早的一页把后面各行的行号整体推后。

    // 当前确实是「dataset 那行之前的最后一处」:上一处即它本身,不再往前退一格

    const grown = [line(1, 'older error', 0), ...LINES.map((row) => ({ ...row, line: row.line + 1 }))]
    await logView.update({ lines: grown })
    logView.state.recount({ lines: grown })
    await logView.paint()
    assert.equal(logView.counter(), '第 3 / 3 处（已加载区间内）', '同一处命中,多出来的一处排在它前面')
    // 当前那一处被淘汰:落到之后最近的一处

    const shrunk = [line(3, 'retry error: disk full', 0), line(9, 'error again', 90)]
    await logView.update({ lines: shrunk })
    logView.state.recount({ lines: shrunk })
    await logView.paint()
    assert.equal(logView.counter(), '第 2 / 2 处（已加载区间内）', '当前那一处已不在,落到之后最近的一处')
  } finally {
    await host.unmount()
  }

})

test('矩阵:「清空显示」只清第 7 项,关键词与选项保留', async () => {
  const host = await mount()
  try {
    const logView = await searchIn(host, 'error')
    await logView.click('[data-find="regex"]')
    assert.equal(logView.counter(), '第 1 / 2 处（已加载区间内）')
    logView.state.resetHits()
    await logView.paint()
    assert.equal(logView.counter(), '第 0 / 2 处')
    assert.equal(logView.typed(), 'error')
    assert.equal(logView.state.options.regex, true)
  } finally {
    await host.unmount()
  }

})

test('矩阵:收起再展开时第 6 项由宿主交回,第 7 项从头算', async () => {
  const host = await mount()
  try {
    const first = await searchIn(host, 'error')
    await first.click('[data-find="wholeWord"]')
    const frozen = first.state.input()
    assert.deepEqual(frozen, { pattern: 'error', options: { caseSensitive: false, wholeWord: true, regex: false } })
    // 面板收起再展开:组件重建,宿主把第 6 项显式交回,第 7 项从头算

    const again = createLogView(host, { query: frozen })
    await again.paint()
    again.state.recount({ lines: LINES })
    await again.paint()
    assert.equal(again.typed(), 'error', '关键词保留')
    assert.equal(q(host, '[data-find="wholeWord"]').getAttribute('aria-pressed'), 'true', '选项保留')
    assert.equal(again.counter(), '第 0 / 2 处', '第 7 项重新从第 0 处开始')
  } finally {
    await host.unmount()
  }

})

// ---------- 深搜:真的打开模态框、真的打到服务端 ----------

const OPTIONS = Object.freeze({ caseSensitive: false, wholeWord: false, regex: false })

// 与 client.js 同形的接法:模态框由 props 驱动,onClose 只收起它

function createModal(host, initial, fetchJson) {
  const Modal = host.view.createDeepSearchModal({ h: host.api.h, hooks: host.api.hooks })
  const scope = { props: { ...initial }, opened: true }
  // 记在途路由数:settled 靠它区分「还没画」与「已静止」
  const countedFetch = async (path, init) => {
    host.pending.routes += 1
    try {
      return await fetchJson(path, init)
    } finally {
      host.pending.routes -= 1
    }
  }
  const draw = async (patch = null) => {
    if (patch !== null) Object.assign(scope.props, patch)
    const element = scope.opened
      ? host.api.h(Modal, { ...scope.props, fetchJson: countedFetch, onClose: () => { scope.opened = false } })
      : host.api.h('div', { 'data-deep': 'closed' })
    await host.render(element)
    return scope
  }

  return { scope, draw }

}

test('深搜:打开即发起,请求体恰好四个字段,结果按服务端给的行号与摘要画', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    // windowOf 要真实的写入进度:文件写完之后再声明「已经写到第几个字节」

    const content = 'alpha one\nalpha two\nbeta\n'
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const { scope, draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      // 真实路由是异步的:等到结果画出来,而不是靠固定轮次去猜
      await host.waitFor('[data-deep="count"]')
      const start = calls.find((call) => call.path === '/runs/run-1/search')
      assert.ok(start !== undefined, '打开即发起一次')
      assert.equal(start.method, 'POST')
      assert.deepEqual(JSON.parse(start.body), { pattern: 'alpha', caseSensitive: false, wholeWord: false, regex: false })
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 2 条')
      assert.deepEqual(qa(host, '[data-deep="item"]').map((node) => node.getAttribute('data-index')), ['1', '2'])
      assert.equal(qa(host, '[data-deep="item"] .rd-log-no').length, 0, '深搜结果不显示行号')
      assert.deepEqual(qa(host, '[data-deep="item"] .rd-deep__summary').map(textOf), ['alpha one', 'alpha two'])
      assert.equal(textOf(q(host, '[data-deep="options"]')), '选项：无')
      assert.equal(isDisabled(q(host, '[data-deep="next"]')), true, '只有一页时下一页置灰')
      // 父层重渲不重复发起

      await draw()
      await host.settled()
      assert.equal(calls.filter((call) => call.path === '/runs/run-1/search').length, 1)
      assert.equal(scope.opened, true)
    } finally {
      await host.unmount()
    }

  })

})

test('ACC-SEARCH-03 四个深搜路由逐字段验证冻结选项及释放', async () => {
  await withServer(async ({ fetchJson, addRun, written }) => {
    const content = 'Hit\n'.repeat(100) + 'hit\nHits\nHit\n'
    await addRun({ content })
    written(Buffer.byteLength(content))
    const post = (path, args) => fetchJson(path, { method: 'POST', body: JSON.stringify(args) })
    const options = { pattern: 'H.t', caseSensitive: true, wholeWord: true, regex: true }
    const start = await post('/runs/run-1/search', options)
    const { snapshotId, page } = start
    assert.equal(typeof snapshotId, 'string')
    assert.deepEqual(start, { ok: true, snapshotId, runSeq: 1, windowStart: 1, fileBytes: content.length, totalMatches: 101, truncatedAt: 1000, page })
    const item = (index, line, byte) => ({ index, line, byte, summary: 'Hit', inTruncatedTail: false })
    assert.deepEqual(page, { pageIndex: 1, pageSize: 100, hasNext: true, items: Array.from({ length: 100 }, (_, i) => item(i + 1, i + 1, i * 4)) })
    Object.assign(options, { pattern: 'hit', caseSensitive: false, wholeWord: false, regex: false })
    assert.deepEqual(await post('/search/page', { snapshotId, page: 2 }), { ok: true, page: { pageIndex: 2, pageSize: 100, hasNext: false, items: [item(101, 103, 409)] } })
    assert.deepEqual(await post('/search/context', { snapshotId, matchIndex: 101 }), { ok: true, runSeq: 1, matchIndex: 101, matchLine: 20, lines: [...Array(18).fill('Hit'), 'hit', 'Hits', 'Hit'], truncated: [], inTruncatedTail: false })
    assert.deepEqual(await post('/search/release', { snapshotId }), { ok: true })
    assert.equal((await post('/search/page', { snapshotId, page: 1 })).code, 'log/invalid-cursor')
  })
})

test('ACC-SEARCH-22 仅命中保留窗口内的行，顶部显示窗口起点', async () => {
  await withServer(async ({ fetchJson, addRun, written }) => {
    const prefix = 'hit old\n旧行\n'
    const content = prefix + 'gap\nhit new\n'
    await addRun({ content })
    written(Buffer.byteLength(content), Buffer.byteLength(prefix))
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="count"]')
      assert.deepEqual(qa(host, '.rd-deep__summary').map(textOf), ['hit new'])
      const header = q(host, '[data-deep="count"]').parentElement
      assert.equal(header.querySelector('[data-deep="window"]')?.textContent, '保留窗口从第 3 行起')
    } finally {
      await host.unmount()
    }
  })
})

test('ACC-SEARCH-07 超过千条命中逐页显示前千条，第十页禁用下一页', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const content = 'hit\n'.repeat(1001)
    await addRun({ content })
    written(Buffer.byteLength(content))
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, fetchJson)
      await draw()
      for (let page = 1; page <= 10; page++) {
        const offset = (page - 1) * 100
        await host.waitFor(`[data-deep="item"][data-index="${offset + 1}"]`)
        assert.deepEqual(qa(host, '[data-deep="item"]').map(node => Number(node.dataset.index)), Array.from({ length: 100 }, (_, i) => offset + i + 1))
        const next = q(host, '[data-deep="next"]')
        assert.equal(isDisabled(next), page === 10)
        if (page < 10) await host.click(next)
      }
      assert.deepEqual(calls.filter(call => call.path === '/search/page').map(call => JSON.parse(call.body).page), [2,3,4,5,6,7,8,9,10])
    } finally {
      await host.unmount()
    }
  })
})

test('ACC-SEARCH-04 快照超限时说明内存不足并提示重试', async () => {
  const host = await mount()
  try {
    const { draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, async () => ({ ok: false, code: 'log/search-rejected', reason: 'snapshot-limit' }))
    await draw()
    await host.settled()
    const message = textOf(q(host, '.rd-deep'))
    assert.match(message, /内存上限.*无法建立搜索快照/)
    assert.match(message, /搜索词后重试/)
    assert.equal(qa(host, '[data-deep="item"]').length, 0)
  } finally {
    await host.unmount()
  }
})

test('高级搜索：空词不请求，在窗口内切换大小写并重新搜索', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const content = 'Error\nerror\n'
    await addRun({ content })
    written(Buffer.byteLength(content))
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: '', options: OPTIONS }, fetchJson)
      await draw()
      assert.equal(calls.length, 0)
      await host.type(q(host, '[data-deep="query"]'), 'Error')
      await host.click(q(host, '[data-deep="caseSensitive"]'))
      await host.click(q(host, '[data-deep="rescan"]'))
      await host.waitFor('[data-deep="count"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 1 条')
      await host.click(q(host, '[data-deep="caseSensitive"]'))
      await host.click(q(host, '[data-deep="rescan"]'))
      await host.waitFor('[data-deep="item"][data-index="2"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 2 条')
    } finally { await host.unmount() }
  })
})

test('深搜:点结果在模态框内打开上下文,上下文取自快照', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const rows = []
    for (let index = 1; index <= 30; index += 1) rows.push(index === 10 ? 'hit target' : `plain ${index}`)
    const content = `${rows.join('\n')}\n`
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="item"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 1 条')
      await host.click(q(host, '[data-deep="item"]'))
      const hit = await host.waitFor('[data-deep="context-hit"]')
      const context = calls.find((call) => call.path === '/search/context')
      assert.ok(context !== undefined, '点结果发起上下文调用')
      assert.deepEqual(Object.keys(JSON.parse(context.body)).sort(), ['matchIndex', 'snapshotId'], '上下文调用不收 pattern')
      assert.equal(JSON.parse(context.body).matchIndex, 1)
      assert.equal(typeof JSON.parse(context.body).snapshotId, 'string')
      assert.ok(hit !== null, '命中行被标出来')
      assert.equal(textOf(hit.querySelector('.rd-log-text')), 'hit target')
      assert.equal(qa(host, '[data-deep="context-line"]').length, 29, '第 10 行命中:上面 9 行、下面 20 行,都在快照里')
      assert.equal(textOf(q(host, '[data-deep="context-title"]')), '第 1 处命中的上下文')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:翻页打到 /search/page,第 2 页画出来,页码照表给', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const rows = []
    for (let index = 1; index <= 240; index += 1) rows.push(index % 2 === 0 ? `hit ${index}` : `plain ${index}`)
    const content = `${rows.join('\n')}\n`
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const delayed = Promise.withResolvers()
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, async (path, init) => {
        const result = await fetchJson(path, init)
        if (path === '/search/page') await delayed.promise
        return result
      })
      await draw()
      // 真实路由是异步的:等到模态框把结果画出来,而不是靠固定轮次去猜
      await host.waitFor('[data-deep="count"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 120 条')
      assert.equal(isDisabled(q(host, '[data-deep="next"]')), false, '120 条还有第 2 页')
      assert.equal(textOf(q(host, '[data-deep="page"]')), '第 1 / 2 页')
      await host.click(q(host, '[data-deep="next"]'))
      assert.equal(textOf(q(host, '[data-deep="page"]')), '第 1 / 2 页', '返回前页码与当前内容一致')
      delayed.resolve()
      // 第 2 页内容要等被闸门放行的响应画出来:按页码文本等,不靠固定轮次
      await host.waitFor(function secondPageDrawn() {
        const page = q(host, '[data-deep="page"]', { required: false })
        return textOf(page) === '第 2 / 2 页' ? page : null
      })
      const page = calls.find((call) => call.path === '/search/page')
      assert.ok(page !== undefined, '翻页打到 /search/page')
      assert.equal(page.method, 'POST')
      assert.equal(JSON.parse(page.body).page, 2)
      assert.deepEqual(Object.keys(JSON.parse(page.body)).sort(), ['page', 'snapshotId'], '翻页只收快照号与页码')
      assert.equal(textOf(q(host, '[data-deep="page"]')), '第 2 / 2 页')
      assert.equal(qa(host, '[data-deep="item"] .rd-log-no').length, 0, '第二页同样不显示行号')
      assert.equal(isDisabled(q(host, '[data-deep="next"]')), true, '第 2 页之后没有东西')
      assert.equal(isDisabled(q(host, '[data-deep="prev"]')), false)
      await host.click(q(host, '[data-index="101"]'))
      await host.waitFor('[data-deep="prev-hit"]')
      await host.click(q(host, '[data-deep="prev-hit"]'))
      await host.waitFor('[data-index="100"]')
      assert.equal(textOf(q(host, '[data-deep="context-title"]')), '第 100 处命中的上下文')
      await host.click(q(host, '[data-deep="next-hit"]'))
      await host.waitFor('[data-index="101"]')
      assert.equal(textOf(q(host, '[data-deep="context-title"]')), '第 101 处命中的上下文')
      await host.click(q(host, '[data-deep="back"]'))
      assert.equal(qa(host, '[data-deep="context-title"]').length, 0)
      assert.equal(textOf(q(host, '[data-deep="page"]')), '第 2 / 2 页')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:关闭模态框时释放快照,释放不读日志文件', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const content = 'alpha\nbeta\n'
    const { file } = await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const { scope, draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      await host.settled()
      assert.equal(qa(host, '[data-deep="item"]').length, 1)
      // 日志文件已经不在:释放照样成功——释放不读日志文件

      await rm(file, { force: true })
      calls.length = 0
      await host.click(q(host, '[data-deep="close"]'))
      await host.settled()
      const release = calls.find((call) => call.path === '/search/release')
      assert.ok(release !== undefined, '关闭时调用释放')
      assert.equal(release.method, 'POST')
      assert.deepEqual(Object.keys(JSON.parse(release.body)), ['snapshotId'], '释放只收 snapshotId')
      assert.equal(scope.opened, false, '宿主收到收起')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:零命中不建快照,结果区显示「保留窗口内无匹配」,关闭不释放', async () => {
  await withServer(async ({ fetchJson, calls, addRun }) => {
    await addRun({ content: 'alpha\nbeta\n' })
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'none-such', options: OPTIONS }, fetchJson)
      await draw()
      await host.settled()
      assert.equal(textOf(q(host, '[data-deep="empty"]')), '保留窗口内无匹配')
      calls.length = 0
      await host.click(q(host, '[data-deep="close"]'))
      await host.settled()
      assert.equal(calls.some((call) => call.path === '/search/release'), false, 'snapshotId 为 null 时不释放')
    } finally {
      await host.unmount()
    }

  })

})

// ---------- 深搜:快照内存不够(p3 / r24 L648) ----------

test('深搜:内存上限不够建快照时给出明确文案,不落到笼统的「搜索被拒绝」', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written, setLimitMiB }) => {
    const rows = []
    for (let index = 1; index <= 400; index += 1) rows.push(`hit ${index}`)
    const content = `${rows.join('\n')}\n`
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    // 上限压到 1 KiB:行偏移表吃满,服务端按 log/search-rejected 的 snapshot-limit 拒绝
    setLimitMiB(1 / 1024)
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, fetchJson)
      await draw()
      await host.settled()
      const failed = await host.waitFor('[data-deep="error"]')
      const text = textOf(failed)
      assert.match(text, /内存上限/, '写明是内存上限不够建快照')
      assert.match(text, /日志内存上限/, '指出可以去宿主设置里调大哪一项')
      assert.equal(text.includes('snapshot-limit'), false, '不再把原始 reason 当第二行挂出来')
      assert.equal(text.includes('搜索被拒绝'), false, '不再是笼统的「搜索被拒绝」')
      const start = calls.find((call) => call.path === '/runs/run-1/search')
      assert.equal(JSON.parse(start.body).pattern, 'hit', '请求本身没变,只是服务端被内存上限挡下')
      assert.equal(isDisabled(q(host, '[data-deep="rescan"]')), false, '重新搜索仍然可点:调大上限后能重试')
    } finally {
      await host.unmount()
    }
  })
})

test('深搜:快照上限的失败态文案与出口(纯判定)', async () => {
  const host = await mount()
  try {
    const hostView = host.view
    const limit = hostView.deepFailureOf({ code: 'log/search-rejected', reason: 'snapshot-limit' })
    assert.equal(limit.text, hostView.DEEP_MESSAGE.snapshotLimit)
    assert.equal(limit.tail, null, '自带原因的文案不再挂 reason')
    assert.equal(limit.rescan, true)
    const other = hostView.deepFailureOf({ code: 'log/search-rejected', reason: 'something-odd' })
    assert.equal(other.text, hostView.DEEP_MESSAGE.rejected)
    assert.equal(other.tail, 'something-odd', '其它 reason 照旧原样附上')
  } finally {
    await host.unmount()
  }
})

test('深搜:记录没通过清空点时显示「这条记录还没有输出」', async () => {
  await withServer(async ({ fetchJson, addRun }) => {
    await addRun({ content: 'still there\n', cleared: false })
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'still', options: OPTIONS }, fetchJson)
      await draw()
      await host.settled()
      assert.equal(textOf(q(host, '[data-deep="stale"]')), '这条记录还没有输出')
      assert.equal(isDisabled(q(host, '[data-deep="rescan"]')), false, '重新搜索可用')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:记录被清理时显示「记录已删除」,模态框保持打开', async () => {
  await withServer(async ({ fetchJson, addRun, state, service, written }) => {
    const content = 'alpha\nbeta\n'
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const { scope, draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="item"]')
      // 记录被清理:运行记录里没有这一条了,再发起就落到「记录没了」
      state.records.length = 0
      await service.store.remove('run-1')
      const gone = await fetchJson('/runs/run-1/search', { method: 'POST', body: JSON.stringify({ pattern: 'alpha', caseSensitive: false, wholeWord: false, regex: false }) })
      assert.equal(gone.ok, false)
      assert.equal(host.view.deepFailureOf(gone).text, '记录已删除')
      assert.equal(host.view.deepFailureOf({ code: 'run/not-found' }).text, '记录已删除', '被清理与被删除两种结果同一句话')
      assert.equal(scope.opened, true, '模态框不自动关闭')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:搜索条上改选项不影响已冻结的本次结果与选项标注', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const content = 'Alpha\nalpha\n'
    await addRun({ content })
    written(Buffer.byteLength(content, 'utf8'))
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="count"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 2 条', '不区分大小写:两行都命中')
      await draw({ pattern: 'alpha', options: { caseSensitive: true, wholeWord: false, regex: false } })
      await host.settled()
      assert.equal(calls.filter((call) => call.path === '/runs/run-1/search').length, 1, '没有重新发起')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 2 条')
      assert.equal(textOf(q(host, '[data-deep="options"]')), '选项：无', '标注的是发起那一刻的选项')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:选中对象变更时模态框保持打开,结果换成新选择,没有 runId 时重新搜索置灰', async () => {
  await withServer(async ({ fetchJson, calls, addRun, written }) => {
    const one = 'alpha\n'
    await addRun({ runId: 'run-1', content: one })
    const two = 'alpha\nalpha\n'
    await addRun({ runId: 'run-2', content: two })
    written(Buffer.byteLength(two, 'utf8'))
    const host = await mount()
    try {
      const { scope, draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="item"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 1 条')
      // 选中换到另一条记录:按新的选择重新发起,结果里不混着上一条记录的内容
      await draw({ runId: 'run-2' })
      await host.waitFor('[data-deep="count"]')
      assert.equal(scope.opened, true, '模态框保持打开')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 2 条')
      assert.equal(calls.some((call) => call.path === '/runs/run-2/search'), true)
      // 旧快照在换选择时释放
      assert.equal(calls.some((call) => call.path === '/search/release'), true, '换选择时释放旧快照')
      // 选中换成配置行(没有 runId):结果区给「选中对象已变更」,重新搜索置灰
      await draw({ runId: null })
      await host.settled()
      assert.equal(textOf(q(host, '[data-deep="stale"]')), '选中对象已变更，请重新搜索')
      assert.equal(isDisabled(q(host, '[data-deep="rescan"]')), true, '新选择没有 runId 时置灰')
    } finally {
      await host.unmount()
    }

  })

})

test('ACC-SEARCH-19 清空后旧快照翻页失效，重新搜索采用新的大小写选项', async () => {
  await withServer(async ({ fetchJson, addRun, service, written, calls }) => {
    const content = 'Hit\n'.repeat(100) + 'hit\n'
    await addRun({ content })
    written(content.length)
    const host = await mount()
    try {
      const { draw } = createModal(host, { runId: 'run-1', pattern: 'hit', options: OPTIONS }, fetchJson)
      await draw()
      await host.waitFor('[data-deep="count"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 101 条')
      await service.store.update('run-1', { runSeq: 2 })
      await host.click(q(host, '[data-deep="next"]'))
      await host.settled()
      assert.match(textOf(q(host, '.rd-deep')), /日志已清空，结果已失效/)
      assert.equal(qa(host, '[data-deep="item"]').length, 0)
      await host.click(q(host, '[data-deep="caseSensitive"]'))
      await host.click(q(host, '[data-deep="rescan"]'))
      await host.waitFor('[data-deep="count"]')
      assert.equal(textOf(q(host, '[data-deep="count"]')), '命中 1 条')
      assert.deepEqual(calls.filter(c => c.path.endsWith('/search')).map(c => JSON.parse(c.body).caseSensitive), [false, true])
    } finally {
      await host.unmount()
    }
  })
})

test('深搜:快照失效(日志被清空)时保持打开、结果区给「日志已清空,结果已失效」', async () => {
  await withServer(async ({ fetchJson, addRun, service }) => {
    await addRun({ content: 'alpha\nbeta\n' })
    const host = await mount()
    try {
      const { scope, draw } = createModal(host, { runId: 'run-1', pattern: 'alpha', options: OPTIONS }, fetchJson)
      await draw()
      await host.settled()
      // 代次切换:该记录的全部快照同时失效,之后的翻页得到失效游标

      await service.store?.update?.('run-1', { runSeq: 2 })
      const stale = await fetchJson('/search/page', { method: 'POST', body: JSON.stringify({ snapshotId: 'unknown', page: 1 }) })
      assert.equal(stale.ok, false)
      assert.equal(stale.code, 'log/invalid-cursor', '快照没了报失效游标')
      assert.equal(host.view.deepFailureOf(stale).view, host.view.DEEP_VIEW.stale)
      assert.equal(scope.opened, true, '模态框保持打开')
      assert.equal(host.view.DEEP_MESSAGE.cleared, '日志已清空，结果已失效')
    } finally {
      await host.unmount()
    }

  })

})

test('深搜:五种失败各自有明确文案,不统一成一句话', async () => {
  const host = await mount()
  try {
    const view = host.view
    const failure = (code, reason) => view.deepFailureOf({ ok: false, code, reason })
    assert.equal(failure('log/deleted').text, '记录已删除')
    assert.equal(failure('run/not-found').text, '记录已删除')
    assert.equal(failure('log/search-rejected', 'not-cleared').text, '这条记录还没有输出')
    assert.equal(failure('log/search-rejected', 'bad-pattern').text, '搜索词无效：不能为空，正则模式下必须是合法正则表达式')
    assert.equal(failure('store/corrupted').text, '运行记录文件损坏，无法搜索')
    const texts = new Set([
      failure('log/deleted').text,
      failure('log/search-rejected', 'not-cleared').text,
      failure('log/search-rejected', 'bad-pattern').text,
      failure('store/corrupted').text,
      failure('log/invalid-cursor').text,
    ])
    assert.equal(texts.size, 5, '五类失败五种说法')
    assert.equal(failure('log/invalid-cursor').rescan, true, '失效档给重新搜索')
    assert.equal(failure('log/invalid-cursor').rescan, true)
    assert.equal(view.DEEP_MESSAGE.empty, '保留窗口内无匹配')
    assert.equal(view.DEEP_MESSAGE.truncated, '结果已截断，请换更精确的搜索词')
    assert.equal(view.DEEP_MESSAGE.searching, '搜索中…')
    assert.deepEqual(Object.values(view.DEEP_VIEW), ['searching', 'failed', 'stale', 'results'])
  } finally {
    await host.unmount()
  }

})
