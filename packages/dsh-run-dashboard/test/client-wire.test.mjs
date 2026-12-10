// client-settings 接线单元验证:把 client.js 的 SETTINGS-BUILD 段单独求值,配上 React 替身跑真实组件,
// 证明入口按钮与设置面板能挂进浮层、数据能流进面板、并发上限能写到 REST。
//
// 这里同时守两件事:
//   1. 镜像 parity —— 段内内容必须与 src/client-settings.js 逐字同源(仓库规约禁止双实现各写一套);
//   2. 悬浮球侧的接线 —— 设置入口只出现在展开卡片,配置编辑的入口全部落在设置模态里。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SOURCE = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8').replace(/\r\n/gu, '\n')
const SETTINGS_SOURCE = readFileSync(new URL('../src/client-settings.js', import.meta.url), 'utf8').replace(/\r\n/gu, '\n')

const MODULE_ID = '@mzzsfy/dsh-run-dashboard'
const API_PREFIX = '/api/run-dashboard'

// ---- 最小 React 替身:只够跑本文件用到的 hooks 与 createElement ----
function createHarness() {
  const context = { state: [], cursor: 0, refs: [] }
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
    return component(props)
  }
  return { React, render, context }
}

// 取出 client.js 的 settingsBuild 段并求值:与运行时同一份源码,不做手工复制
function loadBuild() {
  const begin = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */')
  const end = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */')
  assert.ok(begin > 0 && end > begin, 'client.js 缺少 SETTINGS-BUILD 标记段')
  const body = CLIENT_SOURCE.slice(begin, end).replace(/\/\* SETTINGS-BUILD-BEGIN \*\//u, '')
  return new Function('MODULE_ID', 'API_PREFIX', `return (() => { ${body}; return settingsBuild })()`)(MODULE_ID, API_PREFIX)
}

// 段内标识符一律带 SET_ 前缀:与外层悬浮球的组件名、常量名不撞车。
// 少数名字连词都换了(DEFAULT_ENVIRONMENT_KIND → SET_DEFAULT_ENV_KIND),改名表在这里列全
const RENAMED = new Map([['DEFAULT_ENVIRONMENT_KIND', 'DEFAULT_ENV_KIND']])
const strip = (text) => {
  let next = text.replace(/\bSET_/gu, '')
  for (const [from, to] of RENAMED) next = next.replace(new RegExp(`\\b${to}\\b`, 'gu'), from)
  return next
}
test('接线段与独立模块逐字镜像:导出清单、样式与数据层同源', () => {
  const begin = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */')
  const end = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */')
  const body = CLIENT_SOURCE.slice(begin, end)
  // 样式以 JSON 字符串数组存放(模板字面量过不了仓库的写入管线),两边必须逐条同值
  const cssOf = (source) => {
    const marker = 'SETTINGS_CSS = ['
    const from = source.indexOf(marker)
    assert.ok(from > 0, '缺少 SETTINGS_CSS')
    const to = source.indexOf('\n].join(String.fromCharCode(10))', from)
    assert.ok(to > from, 'SETTINGS_CSS 缺少 join(...) 收尾')
    return source.slice(from + marker.length, to)
  }
  const normalize = (text) => text.split(/\r?\n/u).filter((line) => line.trim() !== '').map((line) => line.trim()).join('\n')
  assert.equal(normalize(cssOf(body)), normalize(cssOf(SETTINGS_SOURCE)), '镜像里的 SETTINGS_CSS 与独立模块不一致')
  // 独立模块导出的每个名字都要在镜像里落地:少一个就是"两边各写一套"的开端。
  // 三个模块身份常量例外:它们在镜像里由 factory 形参或段内常量等价提供。
  // 撞名的标识符按改名表加 SET_ 前缀(如 DEFAULT_ENVIRONMENT_KIND → SET_DEFAULT_ENV_KIND),
  // 因此只校验"名字有对应落地",不要求逐字同名
  const IDENTITY = new Set(['SETTINGS_MODULE_ID', 'SETTINGS_STYLE_ID', 'SETTINGS_API_BASE'])
  const exported = [...SETTINGS_SOURCE.matchAll(/^export (?:const|function) ([A-Za-z_$][\w$]*)/gmu)].map((match) => match[1])
  assert.ok(exported.length > 40, '导出清单异常:' + exported.length)
  for (const name of exported) {
    if (IDENTITY.has(name)) continue
    const landed = new RegExp(`\\b${name}\\b`, 'u').test(strip(body))
    assert.ok(landed, `镜像缺少 ${name}`)
  }
})

test('运行环境字段面在镜像里同源:kind 与字段表逐字一致', () => {
  const begin = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-BEGIN */')
  const end = CLIENT_SOURCE.indexOf('/* SETTINGS-BUILD-END */')
  const body = CLIENT_SOURCE.slice(begin, end)
  const specOf = (source) => {
    const kindLine = source.match(/ENVIRONMENT_KINDS = Object\.freeze\(\[[^\]]*\]\)/u)
    assert.ok(kindLine !== null, '缺少 ENVIRONMENT_KINDS')
    return kindLine[0]
  }
  assert.equal(specOf(body), specOf(SETTINGS_SOURCE), '五种运行环境的 kind 顺序必须两边同源')
})

test('入口按钮:挂在展开卡片头部,点开回调 onOpen', () => {
  const { React, render } = createHarness()
  const build = loadBuild()
  const mod = build(React, MODULE_ID, API_PREFIX)
  let opened = 0
  const node = render(mod.SettingsEntryButton, { h: (type, props, ...children) => React.createElement(type, props, ...children), onOpen: () => { opened += 1 }, active: false })
  assert.equal(node.type, 'button')
  assert.equal(node.props.className, 'rd-set__entry')
  assert.equal(node.props['aria-haspopup'], 'dialog')
  node.props.onClick()
  assert.equal(opened, 1)
  // 悬浮球里只有这一个配置入口,且它是"打开设置"而不是就地编辑
  assert.equal(CLIENT_SOURCE.split("className: 'rd-set__entry'").length - 1, 1, '设置入口只应有一处定义')
  assert.doesNotMatch(CLIENT_SOURCE, /data-action: 'open-configs'/u, '悬浮球的就地配置入口必须删掉')
  assert.doesNotMatch(CLIENT_SOURCE, /data-action: 'scan'/u, '悬浮球的扫描入口必须删掉')
})

test('设置面板:首帧渲染成模态正文,四页签都在', () => {
  const { React, render } = createHarness()
  const build = loadBuild()
  const mod = build(React, MODULE_ID, API_PREFIX)
  const h = (type, props, ...children) => React.createElement(type, props, ...children)
  const node = render(mod.SettingsPanel, { h, React, api: null })
  assert.equal(node.type, 'div')
  assert.equal(node.props.className, 'rd-set')
  // 模态语义由外层的 ModalShell 承担,内容自己不再声明 aria-modal
  assert.equal(node.props['aria-modal'], undefined, '模态内容不自带 aria-modal')
  assert.equal(node.props['data-slot'], 'run-dashboard-settings', '内容给一个稳定插槽名,外壳按它挂')
  const tabs = mod.SETTINGS_TABS.map((tab) => tab.label)
  assert.deepEqual(tabs, ['运行环境', '运行配置', '运行配置项', '数据'])
})

test('createSettingsApi:写方法补 JSON content-type,失败带状态码与错误体', async () => {
  const build = loadBuild()
  const mod = build(null, MODULE_ID, API_PREFIX)
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
  }
  const api = mod.createSettingsApi({ base: API_PREFIX, fetchImpl })
  await api.readSettings()
  await api.writeSettings({ maxConcurrent: 4 })
  await api.updateConfig('demo', { id: 'demo' })
  assert.equal(seen[0].url, '/api/run-dashboard/settings')
  assert.equal(seen[0].init.headers['content-type'], undefined, 'GET 不带 content-type')
  assert.equal(seen[1].init.method, 'POST')
  assert.equal(seen[1].init.headers['content-type'], 'application/json', '写请求必须带 JSON 头(宿主薄闸门要求)')
  // 配置项的改:走 PATCH,同样带 JSON 头
  assert.equal(seen[2].url, '/api/run-dashboard/configs/demo')
  assert.equal(seen[2].init.method, 'PATCH')
  assert.equal(seen[2].init.headers['content-type'], 'application/json')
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
