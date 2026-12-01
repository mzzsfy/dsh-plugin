// 环境变量删除的应用内确认契约:浏览器原生 window.confirm 无法统一风格/主题、不可样式化、
// 阻塞主线程,且 ESC 语义由浏览器决定。删除这类可失败破坏动作必须走应用内浮层。
// client.js 单文件自包含无法 import:经 __ModuleLoader__ 捕获模块,配最小 hooks 运行时
// (按渲染路径复用槽位、setState 触发重渲染、effect 按依赖重跑)后挂载真实组件,
// 从面板 → 环境变量 Tab → 删除按钮逐层驱动,断言只落在可观察输出(渲染出的确认浮层 / 实际 HTTP 请求)。
// 运行时保真度边界(不影响本文件结论,新增用例前先读):
// 1) createElement 过滤 null 子元素,React 保留数组槽位——槽位路径与真实 React 的 index key 不同;
//    本文件里互斥的浮层兄弟不会同时非空,一旦出现「确认层与表单并存」的用例就会假绿。
// 2) cleanup 只在 deps 变化与整体 unmount 时执行,单组件卸载不跑;Modal 的 keydown 在用例内滞留(document 桩为空实现)。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const API = '/api/cron-board/'

// ---- 最小 hooks 运行时(同位复用槽位) ----
let active = null

const ReactStub = {
  createElement: (type, props, ...children) => {
    const element = {
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
    }
    if (element.props.ref && typeof element.props.ref === 'object') element.props.ref.current = element
    // Modal 经 bodyRef.current.querySelector 定位首个表单控件以聚焦;宿主元素需提供该方法
    if (typeof type === 'string') element.querySelector = () => null
    return element
  },
  useState: (init) => active.useState(init),
  useEffect: (effect, deps) => active.useEffect(effect, deps),
  useRef: (value) => active.useRef(value),
  useCallback: (fn) => fn,
}

function createRuntime(component, props) {
  const instances = new Map()
  const order = []
  const captured = []
  let scheduled = false
  let unmounted = false
  let renderCount = 0
  let failure = null
  const MAX_RENDERS = 300

  const instanceFor = (path) => {
    let instance = instances.get(path)
    if (!instance) {
      instance = { path, index: 0, slots: [], effectSlots: [] }
      instances.set(path, instance)
      order.push(instance)
    }
    return instance
  }
  const slotAt = (instance) => {
    const index = instance.index
    instance.index += 1
    if (!instance.slots[index]) instance.slots[index] = { value: undefined, hasValue: false, setter: null, ref: null, hasRef: false, deps: undefined, hasEffect: false, pending: null, cleanup: null }
    return instance.slots[index]
  }
  const runEffects = (instance) => {
    for (const slot of instance.effectSlots) {
      if (!slot.pending) continue
      const effect = slot.pending
      slot.pending = null
      if (typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup
        slot.cleanup = null
        cleanup()
      }
      const cleanup = effect()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
  }
  const renderComponent = (target, componentProps, path) => {
    if (renderCount >= MAX_RENDERS) {
      failure = failure || new Error('重渲染次数超过 ' + MAX_RENDERS)
      unmounted = true
      return
    }
    renderCount += 1
    const instance = instanceFor(path)
    instance.index = 0
    const previous = active
    active = runtime
    active.currentInstance = instance
    let element
    try {
      element = target(componentProps || {})
    } finally {
      active.currentInstance = null
      active = previous
    }
    captured.push({ path, type: target, props: componentProps || {}, element })
    const walk = (node, childPath) => {
      if (Array.isArray(node)) {
        node.forEach((child, index) => walk(child, `${childPath}/${index}`))
        return
      }
      if (node === null || typeof node !== 'object') return
      if (typeof node.type === 'function') {
        renderComponent(node.type, node.props, childPath)
        return
      }
      ;(node.children ?? []).forEach((child, index) => walk(child, `${childPath}/${index}`))
    }
    ;(element?.children ?? []).forEach((child, index) => walk(child, `${path}/${index}`))
    runEffects(instance)
  }
  const renderAll = () => {
    if (unmounted || failure) return
    captured.length = 0
    renderComponent(component, props, 'root')
  }
  const schedule = () => {
    if (scheduled || unmounted || failure) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (unmounted || failure) return
      try {
        renderAll()
      } catch (error) {
        failure = error
        unmounted = true
      }
    })
  }
  const runtime = {
    currentInstance: null,
    useState(init) {
      const slot = slotAt(runtime.currentInstance)
      if (!slot.hasValue) {
        slot.value = typeof init === 'function' ? init() : init
        slot.hasValue = true
      }
      if (!slot.setter) {
        slot.setter = (next) => {
          if (unmounted) return
          const value = typeof next === 'function' ? next(slot.value) : next
          if (Object.is(value, slot.value)) return
          slot.value = value
          schedule()
        }
      }
      return [slot.value, slot.setter]
    },
    useEffect(effect, deps) {
      const instance = runtime.currentInstance
      const slot = slotAt(instance)
      const previous = slot.deps
      const unchanged = slot.hasEffect && deps !== undefined && previous !== undefined
        && deps.length === previous.length && deps.every((dep, index) => Object.is(dep, previous[index]))
      slot.hasEffect = true
      slot.deps = deps
      if (unchanged) return
      slot.pending = effect
      if (!instance.effectSlots.includes(slot)) instance.effectSlots.push(slot)
    },
    useRef(value) {
      const slot = slotAt(runtime.currentInstance)
      if (!slot.hasRef) {
        slot.ref = { current: value }
        slot.hasRef = true
      }
      return slot.ref
    },
    render() {
      active = runtime
      renderAll()
    },
    async flush() {
      for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve))
      if (failure) throw failure
    },
    unmount() {
      if (unmounted) return
      unmounted = true
      for (let i = order.length - 1; i >= 0; i -= 1) {
        const instance = order[i]
        for (let j = instance.effectSlots.length - 1; j >= 0; j -= 1) {
          const slot = instance.effectSlots[j]
          if (typeof slot.cleanup !== 'function') continue
          const cleanup = slot.cleanup
          slot.cleanup = null
          cleanup()
        }
      }
    },
    captured,
    find(predicate) {
      return captured.find((item) => predicate(item)) ?? null
    },
  }
  active = runtime
  return runtime
}

// ---- 宿主桩 ----
function createDocumentStub() {
  const node = () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {}, querySelector: () => null })
  return {
    documentElement: {},
    head: { appendChild() {} },
    body: { appendChild() {} },
    getElementById: () => null,
    createElement: () => node(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
}

const ENV_ROW = { id: 'env-1', name: 'TOKEN', value: 'sec***', remarks: '', multi: false, enabled: true }

function createHarness({ deleteError = null } = {}) {
  const calls = []
  const bus = {
    subscribe: (fn, options) => {
      const initial = options?.onReset ?? fn
      queueMicrotask(() => initial())
      return () => {}
    },
    publish: () => {},
  }
  const tools = {
    setupCommonTools: () => bus,
    createSnapshotRefresh: (fn) => ({ refresh: () => { void fn() }, dispose() {} }),
    toast: { show() {} },
    subscribeChanges: () => () => {},
  }
  const fetchStub = async (url, options = {}) => {
    const target = String(url)
    const method = (options.method ?? 'GET').toUpperCase()
    const body = options.body === undefined ? undefined : JSON.parse(options.body)
    calls.push({ method, target, body })
    const respond = (payload) => ({ ok: true, status: 200, json: async () => payload })
    if (method === 'GET' && target === API + 'envs') return respond({ items: [ENV_ROW] })
    if (method === 'GET' && target === API + 'jobs') return respond({ items: [] })
    if (method === 'GET' && target === API + 'status') return respond({ scheduler: { active: 0, queued: 0 }, serverTzOffset: 8, ui: { sidebarTab: false, showAutomationTasks: false } })
    if (method === 'DELETE' && target === API + 'envs/' + ENV_ROW.id) {
      if (deleteError) return { ok: false, status: 409, json: async () => ({ error: deleteError }) }
      return respond({ ok: true })
    }
    return respond({})
  }
  const registered = []
  const holder = {}
  const windowStub = {
    __ModuleLoader__: { load: (definition) => { holder.definition = definition } },
    addEventListener() {},
    removeEventListener() {},
  }
  const requireStub = (name) => {
    if (name === 'react') return ReactStub
    if (name === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (name === '@mzzsfy/dsh-common-tools/client') return tools
    throw new Error('模块表缺依赖:' + name)
  }
  new Function('window', 'document', 'navigator', 'fetch', `${CLIENT_SRC}\n;return null`)(windowStub, createDocumentStub(), {}, fetchStub)
  assert.ok(holder.definition, 'client.js 未自注册')
  const plugin = holder.definition.factory(requireStub)
  plugin.apply({
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
    inject: (names, fn) => fn({ effect: (factory) => factory() }),
    slots: {
      inject: (name, factory) => factory(),
      register: (meta, component) => { registered.push({ meta, component }); return () => {} },
    },
  })
  return { calls, registered }
}

const nodesOf = (tree) => {
  const out = []
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (node === null || typeof node !== 'object') return
    out.push(node)
    ;(node.children ?? []).forEach(walk)
  }
  walk(tree)
  return out
}
const textOf = (tree) => (typeof tree === 'string' ? tree : (tree?.children ?? []).map(textOf).join(''))
const buttonOf = (tree, label) => nodesOf(tree).find((node) => node.type === 'button' && textOf(node) === label)

// 全部挂载过的运行时:任一用例中途失败也必须卸载(面板本地时钟 interval 不释放会挂住进程)
const createdRuntimes = []
after(() => {
  for (const runtime of createdRuntimes) runtime.unmount()
})

/** 挂载面板 → 环境变量 Tab。 */
async function openEnvsTab(options) {
  const harness = createHarness(options)
  const entry = harness.registered.find((item) => item.meta.name === 'main')
  assert.ok(entry, '未注册主面板')
  const runtime = createRuntime(entry.component, { visible: true })
  createdRuntimes.push(runtime)
  runtime.render()
  await runtime.flush()

  const pills = runtime.find((item) => Array.isArray(item.props.options) && item.props.options.some((option) => option.value === 'envs'))
  assert.ok(pills, '未找到 Tab 切换组件')
  pills.props.onChange('envs')
  await runtime.flush()
  return { ...harness, runtime }
}

const confirmDialogOf = (runtime) => runtime.find((item) => typeof item.type === 'function' && item.type.name === 'ConfirmDialog')
const deleteCalls = (calls) => calls.filter((call) => call.method === 'DELETE')

test('环境变量删除:点击删除只打开应用内确认浮层,不发 DELETE', async (t) => {
  const { calls, runtime } = await openEnvsTab()
  t.after(() => runtime.unmount())
  const envsTab = () => runtime.find((item) => Array.isArray(item.props.envs))
  assert.ok(envsTab(), '环境变量 Tab 未渲染')

  const removeButton = buttonOf(envsTab().element, '删除')
  assert.ok(removeButton, '环境变量行缺少删除按钮')
  removeButton.props.onClick()
  await runtime.flush()

  assert.equal(deleteCalls(calls).length, 0, '未确认前不得发出 DELETE')
  const dialog = confirmDialogOf(runtime)
  assert.ok(dialog, '应打开应用内确认浮层(浏览器原生 confirm 不可用)')
  assert.match(textOf(dialog.element), /删除变量「TOKEN」/, '确认文案须指明删除对象')
  assert.match(textOf(dialog.element), /取消/, '确认浮层须提供取消入口')
})

test('环境变量删除:确认后发出 DELETE 并关闭浮层', async (t) => {
  const { calls, runtime } = await openEnvsTab()
  t.after(() => runtime.unmount())
  const envsTab = () => runtime.find((item) => Array.isArray(item.props.envs))
  buttonOf(envsTab().element, '删除').props.onClick()
  await runtime.flush()

  const dialog = confirmDialogOf(runtime)
  assert.ok(dialog, '确认浮层未渲染')
  buttonOf(dialog.element, '删除').props.onClick()
  await runtime.flush()

  const deletes = deleteCalls(calls)
  assert.equal(deletes.length, 1, '确认后应发出唯一一条 DELETE')
  assert.equal(deletes[0].target, API + 'envs/' + ENV_ROW.id, '删除目标须是被点击的变量')
  assert.equal(confirmDialogOf(runtime), null, '确认后浮层须关闭')
})

test('环境变量删除:取消不删除且关闭浮层', async (t) => {
  const { calls, runtime } = await openEnvsTab()
  t.after(() => runtime.unmount())
  const envsTab = () => runtime.find((item) => Array.isArray(item.props.envs))
  buttonOf(envsTab().element, '删除').props.onClick()
  await runtime.flush()

  const dialog = confirmDialogOf(runtime)
  assert.ok(dialog, '确认浮层未渲染')
  buttonOf(dialog.element, '取消').props.onClick()
  await runtime.flush()

  assert.equal(deleteCalls(calls).length, 0, '取消后不得发出 DELETE')
  assert.equal(confirmDialogOf(runtime), null, '取消后浮层须关闭')
})

test('环境变量删除:服务端失败时提示失败原因并以服务端状态对账', async (t) => {
  const { calls, runtime } = await openEnvsTab({ deleteError: '变量不存在' })
  t.after(() => runtime.unmount())
  const envsTab = () => runtime.find((item) => Array.isArray(item.props.envs))
  buttonOf(envsTab().element, '删除').props.onClick()
  await runtime.flush()
  buttonOf(confirmDialogOf(runtime).element, '删除').props.onClick()
  await runtime.flush()

  assert.equal(deleteCalls(calls).length, 1, '只发一条 DELETE')
  assert.equal(confirmDialogOf(runtime), null, '失败后浮层同样关闭')
  assert.match(textOf(envsTab().element), /删除失败:变量不存在/, '失败原因必须可见,不得静默当作已删除')
  assert.ok(calls.filter((call) => call.method === 'GET' && call.target === API + 'envs').length >= 2, '失败后重新拉取以服务端状态对账')
})

test('源码门禁:client 不得再使用浏览器原生弹窗', () => {
  // 注释里出现函数名不算使用: 剥掉注释再匹配, 否则文档性注释会误报
  const code = CLIENT_SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  // 前导字符允许 `.`(window.confirm / globalThis.confirm): 仓库内没有合法的 xxx.confirm( 方法
  assert.doesNotMatch(code, /(?:^|[^\w$])(?:confirm|alert|prompt)\s*\(/, '原生 confirm / alert / prompt 均不可用')
})
