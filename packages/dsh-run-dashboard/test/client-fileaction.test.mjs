// 代码详情页「运行当前文件」按钮:M8。
// 这里做两件事:纯逻辑一致性(客户端语言表必须与 host 半区 fileaction.mjs 同表)与
// 组件真渲染(用 client-scope 同款桩 React 把 RunCurrentFileAction 调起来,断言禁用态、
// title 说明、点击发请求与失败保留原因)。纯源码正则抓不到组件体里的引用错误,所以走渲染。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

import { languageOf, SUPPORTED_HINT } from '../src/lib/fileaction.mjs'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

// 桩 React:hooks 按渲染序号取槽,createElement 直接产出纯对象树(与 client-scope 同款)
function createFakeReact() {
  const slots = []
  let cursor = 0
  const slotAt = (init) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof init === 'function' ? init() : init
    return index
  }
  const queue = []
  // 设置区域的实现挂在上下文上:桩 React 必须提供 createContext/useContext 才能求值 factory
  const contexts = new WeakMap()
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false) }),
    createContext(defaultValue) { const context = { defaultValue }; contexts.set(context, defaultValue); return context },
    useContext(context) { return contexts.get(context) ?? context?.defaultValue },
    useRef(initial) { const index = slotAt({ current: initial }); return slots[index] },
    useState(initial) {
      const index = slotAt(initial)
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useMemo(factory) { return factory() },
    useCallback(callback) { return callback },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore(_subscribe, getSnapshot) { const index = slotAt(undefined); if (slots[index] === undefined) slots[index] = getSnapshot(); return slots[index] },
  }
  return {
    React,
    beginRender() { cursor = 0 },
    render(component, props) { cursor = 0; return component(props) },
    queue,
  }
}

function installDom() {
  const document = {
    documentElement: { clientWidth: 1280, clientHeight: 800, offsetWidth: 1280, getBoundingClientRect: () => ({ width: 1280 }) },
    visibilityState: 'visible',
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    activeElement: null,
    getElementById: () => null,
    createElement: (tag) => ({ tag, style: {}, children: [], setAttribute() {}, appendChild(child) { this.children.push(child) }, remove() {} }),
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

// 把 client.js 交给桩 loader,取出 factory 求值
function loadFactory(win) {
  const captured = []
  win.__ModuleLoader__ = { load: (entry) => captured.push(entry) }
  // 源码是 IIFE,每次求值都会重新定义;用 Function 在独立作用域里跑一次
  const run = new Function('window', 'document', 'globalThis', 'console', source)
  run(win, globalThis.document, globalThis, console)
  assert.equal(captured.length, 1, 'client.js 必须恰好注册一次')
  return captured[0]
}

function boot() {
  const { win } = installDom()
  const captured = loadFactory(win)
  const fake = createFakeReact()
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  return { module, fake, win }
}

// factory 里的闭包逻辑(extensionOf / fileLanguageOf)经 __testing 暴露
const testing = () => boot().module.__testing

test('客户端语言表与 host 半区 fileaction.mjs 同表(双实现同源)', () => {
  const { FILE_LANGUAGES } = testing().constants
  const files = ['a.js', 'a.mjs', 'a.ts', 'a.java', 'a.py', 'a.go']
  for (const file of files) {
    const host = languageOf('/w/' + file)
    assert.equal(host.ok, true, file)
    assert.equal(FILE_LANGUAGES['.' + file.split('.').pop()], host.value.language, file)
  }
  // 表里不该多出 host 不认识的类型
  for (const extension of Object.keys(FILE_LANGUAGES)) {
    assert.equal(languageOf('/w/a' + extension).ok, true, `${extension} 在 host 半区也必须可运行`)
  }
})

test('extensionOf / fileLanguageOf:取最后一段的扩展名,大小写不敏感,反斜杠路径同样成立', () => {
  const { extensionOf, fileLanguageOf } = testing()
  assert.equal(extensionOf('/w/a.js'), '.js')
  assert.equal(extensionOf('C:\\work\\a.JAVA'), '.java')
  assert.equal(extensionOf('/w/dir.with.dots/file'), '')
  assert.equal(extensionOf(''), '')
  assert.equal(extensionOf(null), '')
  assert.equal(fileLanguageOf('/w/a.go'), 'go')
  assert.equal(fileLanguageOf('/w/a.rs'), null)
  assert.equal(fileLanguageOf('/w/Makefile'), null)
})

test('按钮:支持的语言渲染为可点击按钮,title 说明语言', () => {
  const { module, fake } = boot()
  const tree = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/a.js', sessionId: 's1' })
  assert.equal(tree.type, 'button')
  assert.equal(tree.props.disabled, false)
  assert.equal(tree.props['data-language'], 'node')
  assert.ok(tree.props.title.includes('Node.js'), tree.props.title)
  assert.equal(tree.props['data-file-action'], 'run-current-file')
})

test('按钮:不支持的语言按钮仍在场但禁用,title 给出可运行类型', () => {
  const { module, fake } = boot()
  const tree = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/readme.md' })
  assert.equal(tree.type, 'button', '不支持的也要显示按钮,不能凭空消失')
  assert.equal(tree.props.disabled, true)
  assert.equal(tree.props['data-language'], '')
  assert.ok(tree.props.title.includes('不支持'), tree.props.title)
  for (const extension of SUPPORTED_HINT.split(' ')) assert.ok(tree.props.title.includes(extension), tree.props.title)
})

test('按钮:宿主没给路径时禁用并说明原因', () => {
  const { module, fake } = boot()
  for (const props of [{}, { absolutePath: '' }, { absolutePath: 42 }]) {
    const tree = fake.render(module.__testing.FileAction, props)
    assert.equal(tree.props.disabled, true, JSON.stringify(props))
    assert.ok(tree.props.title.includes('没有给出文件路径'), tree.props.title)
  }
})

test('按钮:点击后进入 busy 并 POST 绝对路径到 /runs/file', async () => {
  const { module, fake, win } = boot()
  const calls = []
  let release = () => {}
  win.fetch = (url, init) => {
    calls.push({ url, init })
    return new Promise((resolve) => { release = () => resolve({ ok: true, status: 201, json: async () => ({ ok: true, run: { id: 'file:a.js#1', name: 'a.js' }, queued: false }) }) })
  }
  const tree = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/a.js' })
  assert.equal(calls.length, 0, '渲染不该发请求')
  tree.props.onClick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/run-dashboard/runs/file')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), { absolutePath: '/w/demo/a.js' })
  // 请求在途时重渲染:按钮转 busy 且禁用,再点也不发第二个请求
  const pending = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/a.js' })
  assert.equal(pending.props['data-busy'], '1')
  assert.equal(pending.props.disabled, true)
  pending.props.onClick()
  assert.equal(calls.length, 1, 'busy 期间重复点击不得重复启动')
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  // 请求落定后按钮回到可点
  const settled = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/a.js' })
  assert.equal(settled.props['data-busy'], '0')
  assert.equal(settled.props.disabled, false)
})

test('按钮:启动失败把原因留在 title 里,下一次点击重新尝试', async () => {
  const { module, fake, win } = boot()
  let attempt = 0
  win.fetch = () => {
    attempt += 1
    if (attempt === 1) {
      return Promise.resolve({ ok: false, status: 400, json: async () => ({ ok: false, error: { code: 'file/classpath', message: '找不到 Java 编译产物' } }) })
    }
    return Promise.resolve({ ok: true, status: 201, json: async () => ({ ok: true, run: { id: 'file:A.java#1', name: 'A.java' }, queued: true }) })
  }
  const tree = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/A.java' })
  tree.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const failed = fake.render(module.__testing.FileAction, { absolutePath: '/w/demo/A.java' })
  assert.ok(failed.props.title.includes('找不到 Java 编译产物'), failed.props.title)
  assert.equal(failed.props.disabled, false, '失败后必须能再点')
})

test('startFileRun:非 2xx、非 JSON、网络异常都收敛成 { ok:false, error }', async () => {
  const { module, win } = boot()
  win.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: { message: '宿主缺能力' } }) })
  assert.deepEqual(await module.__testing.startFileRun('/w/a.js'), { ok: false, error: '宿主缺能力' })
  win.fetch = async () => ({ ok: false, status: 500, json: async () => { throw new Error('not json') } })
  assert.deepEqual(await module.__testing.startFileRun('/w/a.js'), { ok: false, error: 'HTTP 500' })
})

test('槽注册:注入 sidebar.right.tab.document.actions,id 用完整包名,卸载走 disposer', () => {
  const { module } = boot()
  const effects = []
  const injected = []
  const disposed = []
  const ctx = {
    effect: (factory) => { effects.push(factory()) },
    slots: {
      inject: (name, register) => { injected.push(name); return register() },
      register: (entry, component) => { disposed.push({ entry, component }); return () => { disposed.push({ unmount: entry.name }) } },
    },
  }
  module.apply(ctx)
  assert.ok(injected.includes('sidebar.right.tab.document.actions'), injected.join(','))
  const entry = disposed.find((item) => item.entry?.name === 'sidebar.right.tab.document.actions')
  assert.ok(entry !== undefined, JSON.stringify(disposed.map((item) => item.entry?.name ?? item.unmount)))
  assert.equal(entry.entry.id, '@mzzsfy/dsh-run-dashboard')
  assert.equal(typeof entry.component, 'function')
  // 退订必须真的回指宿主给的那一个 disposer
  for (const disposer of effects) assert.equal(typeof disposer, 'function', '每个 effect 都要返回 disposer')
  for (const disposer of effects) disposer()
  assert.ok(disposed.some((item) => item.unmount === 'sidebar.right.tab.document.actions'), '卸载后必须注销槽条目')
})

test('槽注册:宿主没有该槽(register 抛错)时干净禁用,不影响悬浮层注册', () => {
  const { module } = boot()
  const registered = []
  const ctx = {
    effect: (factory) => factory(),
    slots: {
      inject: (name, register) => {
        if (name === 'sidebar.right.tab.document.actions') throw new Error('unknown slot')
        return register()
      },
      register: (entry) => { registered.push(entry.name); return () => {} },
    },
  }
  assert.doesNotThrow(() => module.apply(ctx))
  assert.ok(registered.includes('shell.overlay'), registered.join(','))
  assert.ok(!registered.includes('sidebar.right.tab.document.actions'))
})

test('槽注册:缺 slots 服务时同样不抛错', () => {
  const { module } = boot()
  assert.doesNotThrow(() => module.apply({ effect: (factory) => factory() }))
})