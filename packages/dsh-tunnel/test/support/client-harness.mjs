// client 半区测试夹具: 真实源码 + 最小 React/DOM/总线替身。
// 只替代环境, 不替代行为: settings.section 是否注册、挂载后是否请求、可见性门控是否生效, 全由源码决定。
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../src/client.js', import.meta.url), 'utf8')
export const PKG = '@mzzsfy/dsh-tunnel'
export const tick = () => new Promise((resolve) => setImmediate(resolve))

const SLOT_BUCKETS = ['main', 'sidebar.panellist', 'settings.plugin.item', 'plugins.bundle.config', 'settings.section', 'shell.bottom', 'shell.overlay']

function attachRefs(element) {
  if (element === null || typeof element !== 'object') return
  if (element.props?.ref && typeof element.props.ref === 'object') {
    element.props.ref.current = {
      mockNode: true,
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
    }
  }
  for (const child of element.props?.children ?? []) attachRefs(child)
}

export function createClientHarness(options = {}) {
  // 每个夹具独立一份 fetch 替身: 不能在 new Function 里内联, 否则模块顶层会去用宿主真实 fetch
  const routeFetch = async (url, init = {}) => {
    state.requests.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) })
    let payload = { ok: true }
    if (url === '/api/tunnel/stop') {
      if (state.stopFailure !== undefined) return { ok: false, status: 400, json: async () => ({ error: state.stopFailure }) }
      payload = { ok: true, ...state.stopResult }
    } else if (url.startsWith('/api/tunnel/tunnels')) {
      if (init.method === 'GET' && options.listFailure) return { ok: false, status: 503, json: async () => ({ error: options.listFailure }) }
      payload = { items: state.rows, persistenceWarning: options.persistenceWarning }
    } else if (url === '/api/tunnel/status') {
      if (options.statusFailure) return { ok: false, status: 503, json: async () => ({ error: options.statusFailure }) }
      payload = { ui: { aiTools: true, ...state.ui }, total: state.rows.length, lanOrigin: state.lanOrigin }
      if (options.statusBarrier) await options.statusBarrier
    } else if (url === '/api/tunnel/ui-settings') {
      if (options.saveFailure) return { ok: false, status: 400, json: async () => ({ error: options.saveFailure }) }
      state.ui = { ...state.ui, ...JSON.parse(init.body) }
      payload = { ok: true, ui: { aiTools: true, ...state.ui } }
    } else if (url.startsWith('/api/tunnel/logs/clear')) payload = { ok: true, cleared: (state.logItems ?? []).length }
    else if (url.startsWith('/api/tunnel/logs/')) {
      const id = Number(url.slice('/api/tunnel/logs/'.length))
      const item = (state.logItems ?? []).find((row) => row.id === id)
      if (item === undefined) return { ok: false, status: 400, json: async () => ({ error: '日志不存在' }) }
      payload = { ok: true, item }
    } else if (url.startsWith('/api/tunnel/logs')) payload = { ok: true, limit: 500, total: (state.logItems ?? []).length, returned: (state.logItems ?? []).length, items: state.logItems ?? [], summary: state.logSummary ?? {} }
    else if (url.startsWith('/api/tunnel/ports')) payload = { supported: true, scannedAt: '2026-11-15T10:00:00.000Z', items: state.ports }
    else if (url.startsWith('/api/tunnel/probe')) payload = { ok: true, listening: true, health: { state: 'online' } }
    return { ok: true, status: 200, json: async () => payload }
  }
  const state = {
    definition: null,
    rows: options.rows ?? [],
    ports: options.ports ?? [],
    lanOrigin: options.lanOrigin ?? 'http://192.168.1.7:3080',
    visibilityState: options.visibilityState ?? 'visible',
    stopResult: options.stopResult ?? { stopped: 0, total: 0 },
    stopFailure: options.stopFailure,
    ui: options.ui ?? {},
    requests: [],
    toasts: [],
    storage: new Map(),
    bottomOccupied: options.bottomOccupied ?? false,
    buckets: new Map(SLOT_BUCKETS.map((name) => [name, new Set()])),
    subscriptions: new Set(),
    docListeners: new Map(),
    effectDisposers: [],
    pendingEffects: [],
    warnings: [],
    // 每个槽位一套 hook 槽: 重渲染按调用顺序对齐 useState/useRef, 副作用只在首次渲染后执行
    hookSets: new Map(),
    currentHooks: null,
    currentPath: '',
  }

  const document = {
    visibilityState: state.visibilityState,
    // 悬浮位尺寸测量读节点: 固定给一个非零盒, 让胶囊有可夹取的尺寸
    documentElement: { clientWidth: options.innerWidth ?? 1280, clientHeight: options.innerHeight ?? 800 },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => ({ textContent: '', setAttribute() {} }),
    createElement: () => ({ style: {}, setAttribute() {}, select() {}, id: '', textContent: '' }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    addEventListener(type, listener) {
      if (!state.docListeners.has(type)) state.docListeners.set(type, new Set())
      state.docListeners.get(type).add(listener)
    },
    removeEventListener(type, listener) {
      state.docListeners.get(type)?.delete(listener)
    },
    execCommand: () => false,
  }

  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const hooks = state.currentHooks
      const slot = hooks.index++
      if (!(slot in hooks.states)) hooks.states[slot] = typeof initial === 'function' ? initial() : initial
      // 替身不调度重渲染: 写入照实落到 hook 槽, 下一次渲染就能读到新值
      return [hooks.states[slot], (next) => {
        hooks.states[slot] = typeof next === 'function' ? next(hooks.states[slot]) : next
      }]
    },
    useRef(initial) {
      const hooks = state.currentHooks
      const slot = hooks.index++
      if (!(slot in hooks.refs)) hooks.refs[slot] = { current: initial }
      return hooks.refs[slot]
    },
    useCallback(fn, deps) {
      const hooks = state.currentHooks
      const slot = hooks.index++
      if (!(slot in hooks.callbacks)) hooks.callbacks[slot] = { fn, deps }
      const stored = hooks.callbacks[slot]
      // 依赖未变时与 React 一致地复用上一轮的函数, 否则依赖比对会恒判变化
      if (deps === undefined || !sameDeps(stored.deps, deps)) {
        stored.fn = fn
        stored.deps = deps
      }
      return stored.fn
    },
    // 布局副作用在替身里按普通副作用处理: 只验证效果, 不模拟帧时序
    useEffect: (fn, deps) => {
      const slot = state.currentHooks.index++
      state.pendingEffects.push({ path: state.currentPath, slot, fn, deps })
    },
    useLayoutEffect: (fn, deps) => {
      const slot = state.currentHooks.index++
      state.pendingEffects.push({ path: state.currentPath, slot, fn, deps })
    },
  }

  const tools = {
    createSnapshotRefresh: options.createSnapshotRefresh ?? ((refresh) => ({ refresh, dispose() {} })),
    toast: {
      show(text, opts = {}) {
        state.toasts.push({ text, ...opts })
      },
    },
    setupCommonTools(ctx) {
      const owner = { active: true, subscriptions: new Set() }
      ctx.effect(() => () => {
        owner.active = false
        owner.subscriptions.clear()
      })
      state.owner = owner
      return {
        subscribe(listener, { onReset } = {}) {
          if (!owner.active) throw new Error('不能订阅已卸载的 ctx')
          const subscription = { listener, onReset }
          owner.subscriptions.add(subscription)
          state.subscriptions.add(subscription)
          return () => { owner.subscriptions.delete(subscription); state.subscriptions.delete(subscription) }
        },
      }
    },
  }

  const window = {
    __ModuleLoader__: { load: (value) => { state.definition = value } },
    location: options.location ?? { protocol: 'http:', hostname: '127.0.0.1', port: '3080', origin: 'http://127.0.0.1:3080' },
    innerWidth: options.innerWidth ?? 1280,
    innerHeight: options.innerHeight ?? 800,
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem: (key) => state.storage.get(key) ?? null,
      setItem: (key, value) => { state.storage.set(key, String(value)) },
      removeItem: (key) => { state.storage.delete(key) },
    },
  }

  new Function('window', 'document', 'fetch', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'navigator', 'requestAnimationFrame', 'cancelAnimationFrame', source)(
    window,
    document,
    routeFetch,
    () => 0,
    () => {},
    // 组件内的延时/轮询计时在替身里不落地: 只验证逻辑, 不让待办计时器吊住测试进程
    () => 0,
    () => {},
    (callback) => { callback(); return 0 },
    () => {},
    options.navigator ?? {},
  )

  const plugin = state.definition.factory((name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node) => ({ type: 'portal', props: { children: [node] } }) }
    if (name === '@mzzsfy/dsh-common-tools/client') return tools
    throw new Error('unexpected module: ' + name)
  })

  const ctx = {
    fiber: { entry: { options: { name: PKG } } },
    get: () => undefined,
    inject() {},
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') state.effectDisposers.push(disposer)
      return disposer
    },
    slots: {
      inject(name, fn) {
        if (!SLOT_BUCKETS.includes(name)) return () => {}
        const result = fn()
        return typeof result === 'function' ? result : () => result?.return?.()
      },
      register(options_, component) {
        // 宿主 single 槽语义: 同优先级二次注册直接抛错; 夹具可用 bottomOccupied 模拟其它插件占位
        if (options_.name === 'shell.bottom' && state.bottomOccupied) {
          throw new Error(`single slot "shell.bottom" already has a registration at priority ${options_.priority ?? 0}`)
        }
        const entry = { options: options_, component }
        state.buckets.get(options_.name).add(entry)
        return () => state.buckets.get(options_.name).delete(entry)
      },
    },
  }

  // 组件按树内路径持有 hook 槽: 重渲染时同一路径取回自己的状态, 与调用顺序解耦
  function hooksOf(path) {
    if (!state.hookSets.has(path)) state.hookSets.set(path, { index: 0, states: [], refs: [], callbacks: [], effectDeps: [], effectRuns: [], effectCleanups: [] })
    const hooks = state.hookSets.get(path)
    hooks.index = 0
    return hooks
  }

  function sameDeps(previous, next) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false
    return previous.every((value, index) => Object.is(value, next[index]))
  }

  function renderTree(element, path) {
    if (element === null || element === undefined) return element
    if (typeof element !== 'object') return element
    if (Array.isArray(element)) return element.map((child, index) => renderTree(child, path + '>' + index))
    if (typeof element.type === 'function') {
      const previousHooks = state.currentHooks
      const previousPath = state.currentPath
      state.currentHooks = hooksOf(path)
      state.currentPath = path
      try {
        return renderTree(element.type({ ...element.props, children: element.props?.children }), path)
      } finally {
        state.currentHooks = previousHooks
        state.currentPath = previousPath
      }
    }
    attachRefs(element)
    // portal 替身与宿主节点都要继续下沉: 测试要拿到真实渲染出的可选控件
    if (element.type === 'portal') return { ...element, props: { ...element.props, children: renderTree(element.props?.children, path) } }
    return { ...element, props: { ...element.props, children: renderTree(element.props?.children, path) } }
  }

  // 一次渲染: 首个渲染轮次执行副作用(异步结果由调用方 await 后重渲染)。已跑过的副作用,
  // 声明了依赖数组且依赖未变时不重放; 需要重放时先跑上一轮 cleanup(与 React 语义对齐)。
  // 未声明依赖只跑首轮, 保持既有用例的请求计数稳定
  function renderPass(name, entry) {
    state.pendingEffects = []
    const tree = renderTree(entry.component(), name)
    // 组件常返回另一个组件(如状态条渲染包装层): 替身不含协调器, 这里补渲染一层, 让测试拿到最终 DOM 树
    const resolved = typeof tree?.type === 'function' ? renderTree({ ...tree, type: tree.type({ ...tree.props }) }, name + '>0') : tree
    const effects = state.pendingEffects.splice(0)
    for (const effect of effects) {
      const hooks = hooksOf(effect.path)
      const ran = hooks.effectRuns[effect.slot] === true
      const reusable = ran && (effect.deps === undefined || sameDeps(hooks.effectDeps[effect.slot], effect.deps))
      hooks.effectRuns[effect.slot] = true
      hooks.effectDeps[effect.slot] = effect.deps
      if (reusable) continue
      const previousCleanup = hooks.effectCleanups[effect.slot]
      if (typeof previousCleanup === 'function') previousCleanup()
      hooks.effectCleanups[effect.slot] = effect.fn()
    }
    return resolved
  }

  function bucketEntry(name, missing) {
    const entry = [...state.buckets.get(name)][0]
    if (entry === undefined) throw new Error(missing)
    return entry
  }

  function renderBucket(name, missing) {
    return renderPass(name, bucketEntry(name, missing))
  }

  return {
    state,
    requests: state.requests,
    warnings: state.warnings,
    activate() {
      plugin.apply(ctx)
    },
    dispose() {
      for (const hooks of state.hookSets.values()) {
        for (const cleanup of hooks.effectCleanups.splice(0)) {
          if (typeof cleanup === 'function') cleanup()
        }
      }
      for (const disposer of state.effectDisposers.splice(0).reverse()) disposer()
    },
    sectionCount: () => state.buckets.get('settings.section').size,
    bottomCount: () => state.buckets.get('shell.bottom').size,
    panelCount: () => state.buckets.get('main').size,
    panellistCount: () => state.buckets.get('sidebar.panellist').size,
    pluginCardCount: () => state.buckets.get('settings.plugin.item').size + state.buckets.get('plugins.bundle.config').size,
    publish() {
      for (const subscription of [...state.subscriptions]) subscription.listener(null)
    },
    setUi(next) {
      // 与宿主一致: 偏好是增量合并, 不是整体替换
      state.ui = { ...state.ui, ...next }
    },
    reset() {
      for (const subscription of [...state.subscriptions]) subscription.onReset?.()
    },
    hidePage() {
      document.visibilityState = 'hidden'
      for (const listener of state.docListeners.get('visibilitychange') ?? []) listener()
    },
    showPage() {
      document.visibilityState = 'visible'
      for (const listener of state.docListeners.get('visibilitychange') ?? []) listener()
    },
    renderSection() {
      return renderBucket('settings.section', '设置分区未注册')
    },
    renderBottom() {
      return renderBucket('shell.bottom', '底部状态条未注册')
    },
    renderFloat() {
      return renderBucket('shell.overlay', '悬浮胶囊未注册')
    },
    overlayCount: () => state.buckets.get('shell.overlay').size,
    occupyBottom() {
      state.bottomOccupied = true
    },
    releaseBottom() {
      state.bottomOccupied = false
    },
  }
}
