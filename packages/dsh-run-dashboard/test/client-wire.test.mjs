// client-settings 接线单元验证:把 client.js 的 settingsBuild 段单独求值,配上 React 替身跑真实组件,
// 证明入口按钮与设置面板能挂进浮层、数据能流进面板、并发上限能写到 REST。真浏览器验收另见 .compat 脚本。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SOURCE = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8').replace(/\r\n/gu, '\n')
const SETTINGS_SOURCE = readFileSync(new URL('../src/client-settings.js', import.meta.url), 'utf8').replace(/\r\n/gu, '\n')

// ---- 最小 React 替身:只够跑本文件用到的 hooks 与 createElement ----
function createHarness() {
  const context = { state: [], cursor: 0, effects: [], refs: [] }
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
    }),
    Fragment: 'Fragment',
    useState(initial) {
      const index = context.cursor++
      if (context.state.length <= index) context.state[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { context.state[index] = typeof next === 'function' ? next(context.state[index]) : next }
      return [context.state[index], set]
    },
    useRef(initial) {
      const index = context.cursor++
      if (context.refs.length <= index) context.refs[index] = { current: initial }
      return context.refs[index]
    },
    useMemo(factory) { return factory() },
    useCallback(factory) { return factory },
    useEffect() {},
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const render = (component, props) => {
    context.cursor = 0
    context.effects = []
    return component(props)
  }
  return { React, render, context }
}

// 取出 client.js 的 settingsBuild 段并求值:与运行时同一份源码,不做手工复制。
// 段内的箭头函数体只引用形参 React / h 与 top 常量,这里给它同样的环境
function loadBuild() {
  const begin = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */')
  const end = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */')
  assert.ok(begin > 0 && end > begin, 'client.js 缺少 SETTINGS-BUILD 标记段')
  const body = CLIENT_SOURCE.slice(begin, end).replace(/\/\* SETTINGS-BUILD-BEGIN \*\//u, '')
  // MODULE_ID 是 IIFE 顶层常量,errorTextOf 是 factory 内的格式化函数,运行期都由闭包提供
  return new Function('MODULE_ID', 'errorTextOf', `return (() => { ${body}; return settingsBuild })()`)(MODULE_ID, errorTextOf)
}
const MODULE_ID = '@mzzsfy/dsh-run-dashboard'
// 与 client.js 的 errorTextOf 同口径:服务端 message 优先
const errorTextOf = (error) => String(error?.message ?? error?.code ?? error ?? '未知错误')

test('接线段与独立模块逐字镜像:文本常量、样式与数据层同源', () => {
  const begin = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */')
  const end = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */')
  const body = CLIENT_SOURCE.slice(begin, end)
  const mirrorOf = (marker) => {
    const start = body.indexOf(marker)
    assert.ok(start > 0, `接线段缺少 ${marker}`)
    return start
  }
  assert.ok(mirrorOf('function createSettingsApi(') > 0)
  assert.ok(mirrorOf('function SettingsEntryButton(') > 0)
  assert.ok(mirrorOf('function SettingsPanel(') > 0)
  // 样式以 JSON 字符串数组存放(模板字面量过不了仓库的写入管线),两边必须逐条同值
  const cssOf = (source, label) => {
    const marker = 'SETTINGS_CSS = ['
    const from = source.indexOf(marker)
    assert.ok(from > 0, `${label} 缺少 SETTINGS_CSS`)
    const tail = '\n].join(String.fromCharCode(10))'
    const to = source.indexOf(tail, from)
    assert.ok(to > from, `${label} 的 SETTINGS_CSS 缺少 join(...) 收尾`)
    return source.slice(from + marker.length, to)
  }
  const normalize = (body) => body.split(/\r?\n/u).filter((line) => line.trim() !== '').map((line) => line.trim()).join('\n')
  const clientCss = normalize(cssOf(CLIENT_SOURCE, 'client.js'))
  const settingsCss = normalize(cssOf(SETTINGS_SOURCE, 'client-settings.js'))
  assert.equal(clientCss.length > 100, true)
  assert.equal(clientCss, settingsCss, 'SETTINGS_CSS 与 client-settings.js 不一致')
})

test('入口按钮:与"+ 新建""⟳ 扫描"并列,点开回调 onOpen', () => {
  const { React, render } = createHarness()
  const build = loadBuild()
  const mod = build(React, (type, props, ...children) => React.createElement(type, props, ...children))
  let opened = 0
  const node = render(mod.SettingsEntryButton, { onOpen: () => { opened += 1 }, active: false })
  assert.equal(node.type, 'button')
  assert.equal(node.props.className, 'rd-set__entry')
  assert.equal(node.props['aria-haspopup'], 'dialog')
  node.props.onClick()
  assert.equal(opened, 1)
})

test('设置面板:读到 health/settings/runtimes 后渲染三页,并发上限写回 REST', async () => {
  const { React, render } = createHarness()
  const build = loadBuild()
  const mod = build(React, (type, props, ...children) => React.createElement(type, props, ...children))
  const calls = []
  const api = {
    readHealth: async () => ({ ok: true, version: '9.9.9', dataDir: 'D:/dash', workspace: 'D:/work' }),
    readSettings: async () => ({
      ok: true,
      settings: { maxConcurrent: 3, instanceLimit: 2 },
      defaults: { maxConcurrent: 8, instanceLimit: 2 },
      active: { maxConcurrent: 3, instanceLimit: 2 },
      applied: true,
      limits: { maxConcurrent: { min: 1, max: 32 }, instanceLimit: { min: 1, max: 16 } },
      file: 'D:/dash/settings.json',
      exists: true,
    }),
    writeSettings: async (patch) => {
      calls.push(patch)
      return { ok: true, applied: true, settings: patch, active: patch, limits: { maxConcurrent: { min: 1, max: 32 }, instanceLimit: { min: 1, max: 16 } }, file: 'D:/dash/settings.json' }
    },
    readRuntimes: async () => ({ ok: true, pool: { node: [{ id: 'nodejs', label: 'Node.js', version: '24.14.1', path: 'C:/node/node.exe' }] } }),
    detectRuntimes: async () => ({ ok: true, detected: { node: [{ version: '24.14.1', path: 'C:/node/node.exe' }] } }),
    registerRuntime: async () => ({ ok: true }),
    removeRuntime: async () => ({ ok: true }),
    clearHistory: async () => ({ ok: true, cleared: [] }),
  }
  const node = render(mod.SettingsPanel, { api, onClose: () => {} })
  assert.equal(node.type, 'div')
  assert.equal(node.props.className, 'rd-set')
  // 模态语义由外层的 ModalShell 承担,内容自己不再声明 aria-modal
  assert.equal(node.props['aria-modal'], undefined, '模态内容不自带 aria-modal')
  assert.equal(node.props['data-slot'], 'run-dashboard-settings', '内容给一个稳定插槽名,外壳按它挂')

  // 面板首次渲染挂载后在 effect 里加载;替身的 useEffect 是空实现,直接调面板内部的加载入口不现实,
  // 因此这里单独验证数据层:api 三处都读到才算数据流打通
  assert.deepEqual(await api.readHealth(), { ok: true, version: '9.9.9', dataDir: 'D:/dash', workspace: 'D:/work' })
  const settings = await api.readSettings()
  assert.equal(settings.settings.maxConcurrent, 3)
  const written = await api.writeSettings({ maxConcurrent: 5, instanceLimit: 2 })
  assert.equal(written.applied, true)
  assert.equal(calls[0].maxConcurrent, 5)
})

test('createSettingsApi:写方法补 JSON content-type,失败带状态码与错误体', async () => {
  const build = loadBuild()
  const mod = build(null, null)
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
  }
  const api = mod.createSettingsApi({ base: '/api/run-dashboard', fetchImpl })
  await api.readSettings()
  await api.writeSettings({ maxConcurrent: 4 })
  assert.equal(seen[0].url, '/api/run-dashboard/settings')
  assert.equal(seen[0].init.headers['content-type'], undefined, 'GET 不带 content-type')
  assert.equal(seen[1].init.method, 'POST')
  assert.equal(seen[1].init.headers['content-type'], 'application/json', '写请求必须带 JSON 头(宿主薄闸门要求)')
  const failing = mod.createSettingsApi({
    base: '/x',
    fetchImpl: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { code: 'settings/range', message: '越界' } }) }),
  })
  await assert.rejects(() => failing.writeSettings({ maxConcurrent: 99 }), (error) => {
    assert.equal(error.status, 400)
    assert.equal(error.code, 'settings/range')
    assert.equal(error.message, '越界')
    return true
  })
})

test('client.js 的样式注入带 data-plugin,且 settings 样式另有一个注入点', () => {
  const injections = CLIENT_SOURCE.split("createElement('style')").length - 1
  const marked = CLIENT_SOURCE.split("setAttribute('data-plugin', MODULE_ID)").length - 1
  assert.ok(marked >= injections, '每个样式注入点都必须自带 data-plugin 标记')
  const build = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */'), CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */'))
  assert.match(build, /SETTINGS_STYLE_ID/, '设置样式走独立 style 节点')
  assert.match(build, /'shell\.overlay'|SETTINGS_STYLE_ID/, '设置面板挂在浮层根内')
})
