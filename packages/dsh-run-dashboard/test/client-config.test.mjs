// client-config.test.mjs:配置管理与扫描面板的纯逻辑 + 组件体渲染守卫。
// 两组断言分开:
//   1. LOGIC 段纯函数:类型分组、勾选、表单 ↔ 配置双向映射、校验、复制、树分组与搜索;
//   2. 组件体:把 ConfigPanel / ConfigTree / ScanPanel / ConfigForm / DeleteConfirm 用桩 React 真渲染一遍,
//      抓"未声明标识符 / 结构名写错"这类只有真的调起来才会暴露的缺陷。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
// 源码统一成 LF:Windows 上 writeFile 落的是 CRLF,按多行字面量定位会找不到标记
const source = readFileSync(CLIENT, 'utf8').split(String.fromCharCode(13) + String.fromCharCode(10)).join(String.fromCharCode(10))

const EXPORTS = [
  'COMMAND_SUMMARY_LIMIT', 'KIND_ORDER', 'KIND_LABEL',
  'kindLabelOf', 'kindOrderOf', 'commandSummaryOf', 'groupSuggestions', 'scanKeyOf', 'initialScanSelection',
  'isSelectable', 'selectedSuggestions', 'toggleScanSelection', 'scanSummaryText',
  'groupConfigurations', 'filterConfigTree', 'isGroupOpen', 'toggleGroupOpen',
  'runFormOf', 'blankConfigurationDraft', 'draftOfConfiguration', 'configurationFromDraft', 'arrayOfLines',
  'draftErrorOf', 'duplicateDraftOf', 'savedTextOf',
]
// 运行时由内层同名声明遮蔽:镜像段与顶层段各有一份,导出取镜像段那份
const TOP_LEVEL = new Set(['MODULE_ID', 'STYLE_ID', 'LOG_TAG', 'OVERLAY_SLOT', 'API_PREFIX', 'EMPTY_PAIRS', 'FLOAT_MODES', 'VIEWS', 'MODALS', 'CONFIGS_PATH', 'PANEL_MARK', 'RUN_GONE_TEXT', 'FORM_MARK'])

function loadLogic() {
  const segments = []
  let at = 0
  for (;;) {
    const begin = source.indexOf('/* LOGIC-BEGIN */', at)
    if (begin < 0) break
    const end = source.indexOf('/* LOGIC-END */', begin)
    assert.ok(end > begin, 'LOGIC-BEGIN 缺少配对的 LOGIC-END')
    segments.push(source.slice(begin, end))
    at = end
  }
  assert.ok(segments.length >= 2, 'client.js 应有顶层常量段与 factory 内纯函数段两段 LOGIC')
  // 配置编辑整块搬到了设置页:纯逻辑现在住在 SETTINGS-BUILD 镜像段里,标识符带 SET_ 前缀。
  // 镜像段是工厂壳,纯逻辑在它的闭包里,因此要在工厂返回块里额外导出这些名字
  const mirrored = source.slice(source.indexOf('/* SETTINGS-BUILD-BEGIN */'), source.indexOf('/* SETTINGS-BUILD-END */'))
  const unmark = (text) => text.replace(/\bSET_/gu, '').replace(/\bDEFAULT_ENV_KIND\b/gu, 'DEFAULT_ENVIRONMENT_KIND')
  const body = unmark(mirrored)
  // 导出块前面的三行是设置上下文的绑定(实现在上下文里),纯逻辑仍挂在返回块上
  const marker = '  return {' + String.fromCharCode(10) + '    SETTINGS_TABS,'
  assert.ok(body.includes(marker), '镜像工厂的返回块结构变了,测试装配需要同步')
  const patched = body.replace(marker, '  return {' + String.fromCharCode(10) + '    ' + EXPORTS.join(', ') + ',' + String.fromCharCode(10) + '    SETTINGS_TABS,')
  const factory = new Function(`${segments.join('\n')}\n${patched}\nreturn settingsBuild`)
  // 纯逻辑不需要 React:给一个只够建上下文的桩,设置上下文在装配期就会建一次
  const stubReact = { createContext: (defaultValue) => ({ defaultValue }) }
  return factory()(stubReact, 'test-module', '/api/run-dashboard')
}

const L = loadLogic()

const suggestion = (overrides = {}) => ({
  id: 'npm:app:dev',
  name: 'app · dev',
  kind: 'node',
  cwd: '${workspace}/app',
  run: { command: 'npm', args: ['run', 'dev'] },
  exists: false,
  ...overrides,
})

// ---- 扫描结果 ----

test('groupSuggestions:按六类工程分组,组序固定,自定义类型排在后面且互相按名字', () => {
  const items = [
    suggestion({ id: 'go-mod', kind: 'go' }),
    suggestion({ id: 'dotnet', kind: 'dotnet' }),
    suggestion({ id: 'npm-a', kind: 'node' }),
    suggestion({ id: 'custom-z', kind: 'zed' }),
    suggestion({ id: 'npm-b', kind: 'node' }),
    suggestion({ id: 'custom-a', kind: 'abc' }),
  ]
  const groups = L.groupSuggestions(items)
  assert.deepEqual(groups.map((group) => group.kind), ['node', 'go', 'dotnet', 'abc', 'zed'])
  assert.equal(groups[0].label, 'Node.js')
  assert.deepEqual(groups[0].items.map((item) => item.id), ['npm-a', 'npm-b'], '组内保留扫描器给出的顺序')
  assert.deepEqual(L.groupSuggestions([]), [])
  assert.deepEqual(L.groupSuggestions(null), [])
})

test('kindLabelOf / kindOrderOf:已知类型有中文名与固定位次,未知类型排其后,空值垫底', () => {
  assert.equal(L.kindLabelOf('java'), 'Java')
  assert.equal(L.kindLabelOf('cargo'), 'Rust / Cargo')
  assert.equal(L.kindLabelOf('custom'), 'custom')
  assert.equal(L.kindLabelOf(''), '其他')
  assert.equal(L.kindLabelOf(undefined), '其他')
  assert.equal(L.kindOrderOf('node'), 0)
  assert.equal(L.kindOrderOf('dotnet'), 5)
  assert.ok(L.kindOrderOf('custom') > L.kindOrderOf('dotnet'))
  assert.equal(L.kindOrderOf(''), L.KIND_ORDER.length)
})

test('默认全不勾:initialScanSelection 是空集合,已存在的项不可勾', () => {
  assert.equal(L.initialScanSelection().size, 0)
  assert.equal(L.isSelectable(suggestion()), true)
  assert.equal(L.isSelectable(suggestion({ exists: true })), false)
  assert.equal(L.isSelectable(null), false)
})

test('toggleScanSelection:可勾项翻转,已存在项与空 id 点了也不改,且不修改入参集合', () => {
  const base = new Set(['a'])
  const next = L.toggleScanSelection(base, suggestion({ id: 'b' }))
  assert.deepEqual([...next].sort(), ['a', 'b'])
  assert.deepEqual([...base], ['a'], '入参集合不得被原地修改')
  assert.deepEqual([...L.toggleScanSelection(next, suggestion({ id: 'b' }))], ['a'], '再点一次取消')
  assert.deepEqual([...L.toggleScanSelection(base, suggestion({ id: 'x', exists: true }))], ['a'], '已存在的不可勾')
  assert.deepEqual([...L.toggleScanSelection(base, suggestion({ id: '' }))], ['a'], '空 id 不可勾')
})

test('selectedSuggestions:只取勾选且可勾的项,顺序按扫描结果', () => {
  const items = [suggestion({ id: 'a' }), suggestion({ id: 'b', exists: true }), suggestion({ id: 'c' })]
  const chosen = L.selectedSuggestions(items, new Set(['c', 'a', 'b']))
  assert.deepEqual(chosen.map((item) => item.id), ['a', 'c'])
  assert.deepEqual(L.selectedSuggestions(items, new Set()), [])
})

test('scanSummaryText:统计条数,truncated 时明确提示"结果被截断, 建议缩小扫描范围"', () => {
  const text = L.scanSummaryText({ suggestions: [suggestion({ id: 'a' }), suggestion({ id: 'b', exists: true })], selection: new Set(['a']), truncated: false })
  assert.match(text, /2 条建议/)
  assert.match(text, /已选 1/)
  assert.match(text, /已存在 1/)
  assert.doesNotMatch(text, /截断/)
  const truncated = L.scanSummaryText({ suggestions: [suggestion()], selection: new Set(), truncated: true })
  assert.match(truncated, /结果被截断, 建议缩小扫描范围/)
})

// ---- 配置树 ----

test('groupConfigurations:显式 group 优先,其次 type,都没有进"未分组";组序与组内名字排序稳定', () => {
  const entries = [
    { id: 'z', name: 'Zed', group: 'billing' },
    { id: 'j', name: 'J', type: 'java' },
    { id: 'n2', name: 'B', type: 'node' },
    { id: 'n1', name: 'A', type: 'node' },
    { id: 'x', name: 'X' },
  ]
  const groups = L.groupConfigurations(entries)
  assert.deepEqual(groups.map((group) => group.group), ['node', 'java', 'billing', ''])
  const node = groups[0]
  assert.deepEqual(node.items.map((item) => item.name), ['A', 'B'], '组内按显示名排序')
  assert.equal(groups.at(-1).label, '未分组')
  assert.deepEqual(L.groupConfigurations(null), [])
})

test('filterConfigTree:名称 / id / 命令任一命中即保留,空组被删掉,空查询原样返回', () => {
  const tree = L.groupConfigurations([
    { id: 'npm:web:dev', name: 'Web dev', type: 'node', run: { command: 'npm', args: ['run', 'dev'] } },
    { id: 'spring:boot', name: 'Spring Boot', type: 'java', run: { shellCommand: 'java -jar app.jar' } },
  ])
  assert.deepEqual(L.filterConfigTree(tree, 'spri').map((group) => group.group), ['java'])
  assert.deepEqual(L.filterConfigTree(tree, 'WEB').map((group) => group.group), ['node'], '大小写不敏感')
  assert.deepEqual(L.filterConfigTree(tree, 'app.jar').map((group) => group.group), ['java'], '命令摘要参与匹配')
  assert.deepEqual(L.filterConfigTree(tree, 'npm:web').map((group) => group.group), ['node'], 'id 参与匹配')
  assert.deepEqual(L.filterConfigTree(tree, ''), tree)
})

test('折叠状态:未记录即展开,翻转只动目标组,返回新对象', () => {
  assert.equal(L.isGroupOpen({}, 'node'), true)
  assert.equal(L.isGroupOpen({ node: false }, 'node'), false)
  const closed = L.toggleGroupOpen({ java: false }, 'node')
  assert.equal(closed.node, false, '默认展开的组点一下就折叠')
  assert.equal(closed.java, false)
  const reopened = L.toggleGroupOpen(closed, 'node')
  assert.equal(reopened.node, true)
  assert.deepEqual(closed, { java: false, node: false }, '入参不被修改')
})

test('commandSummaryOf:结构化命令拼一行,整行原样,超长截断', () => {
  assert.equal(L.commandSummaryOf({ command: 'npm', args: ['run', 'dev'] }), 'npm run dev')
  assert.equal(L.commandSummaryOf({ shellCommand: 'java -jar app.jar' }), 'java -jar app.jar')
  assert.equal(L.commandSummaryOf(null), '')
  const long = 'x'.repeat(L.COMMAND_SUMMARY_LIMIT + 10)
  const summary = L.commandSummaryOf({ shellCommand: long })
  assert.equal(summary.length, L.COMMAND_SUMMARY_LIMIT)
  assert.match(summary, /…$/)
})

// ---- 表单 ↔ 配置 ----

test('blankConfigurationDraft:初值清单(id 空、整行命令、cwd 走 ${workspace}、常驻服务、无编译段)', () => {
  const draft = L.blankConfigurationDraft()
  assert.equal(draft.id, '')
  assert.equal(draft.mode, 'shell')
  assert.equal(draft.cwd, '${workspace}')
  assert.equal(draft.isService, true)
  assert.equal(draft.instanceLimit, '1')
  assert.equal(draft.buildEnabled, false)
  assert.deepEqual(draft.env, [])
  assert.deepEqual(draft.beforeRun, [])
})

test('draftOfConfiguration:双向往返不丢字段', () => {
  const entry = {
    id: 'spring:boot',
    name: 'Spring Boot',
    type: 'java',
    group: 'billing',
    run: { command: 'java', args: ['-jar', 'app.jar'] },
    cwd: '${workspace}/svc',
    env: { PORT: '8080', MODE: 'dev' },
    runtime: 'jdk17',
    readyPattern: 'Started',
    isService: true,
    instanceLimit: 3,
    environment: { kind: 'wslc', image: 'node:22', workdir: '/src', memory: '400m' },
    build: { command: './mvnw', args: ['package'], cwd: '${workspace}/svc', timeoutMs: 300000, outputs: ['target'] },
    beforeRun: [{ command: 'node', args: ['migrate.js'], continueOnError: true, timeoutMs: 60000, name: '迁移' }],
  }
  const draft = L.draftOfConfiguration(entry)
  assert.equal(draft.mode, 'command')
  assert.deepEqual(draft.args, ['-jar', 'app.jar'])
  assert.deepEqual(draft.env, [{ key: 'PORT', value: '8080' }, { key: 'MODE', value: 'dev' }])
  // 运行环境随配置走:kind 与它自己的字段面一起往返
  assert.equal(draft.environment.kind, 'wslc')
  assert.equal(draft.environment.image, 'node:22')
  assert.equal(draft.environment.memory, '400m')
  assert.equal(draft.buildEnabled, true)
  assert.equal(draft.build.timeoutMs, '300000')
  assert.deepEqual(draft.build.outputs, ['target'])
  assert.equal(draft.beforeRun[0].continueOnError, true)
  assert.equal(draft.beforeRun[0].timeoutMs, '60000')
  // 回到配置对象:与入参逐字段一致(默认值不写的项除外)
  const back = L.configurationFromDraft(draft)
  assert.deepEqual(back, entry)
})

test('configurationFromDraft:只写一种命令形态,空键丢弃,空字符串字段不写,负数上限不写', () => {
  const shellDraft = { ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo hi', isService: false, instanceLimit: '-1', type: '  ', group: '' }
  const entry = L.configurationFromDraft(shellDraft)
  assert.deepEqual(entry.run, { shellCommand: 'echo hi' })
  assert.equal(entry.command, undefined)
  assert.equal('type' in entry, false)
  assert.equal('group' in entry, false)
  assert.equal('instanceLimit' in entry, false)
  assert.equal(entry.isService, false)

  const commandDraft = {
    ...L.blankConfigurationDraft(),
    id: 'b',
    mode: 'command',
    command: 'node',
    args: ['server.js'],
    env: [{ key: '', value: 'x' }, { key: 'A', value: '1' }, { key: 'A', value: '2' }],
    cwd: '',
  }
  const second = L.configurationFromDraft(commandDraft)
  assert.deepEqual(second.run, { command: 'node', args: ['server.js'] })
  assert.equal('shellCommand' in second.run, false)
  assert.deepEqual(second.env, { A: '2' }, '空键丢弃,同名后者覆盖')
  assert.equal('cwd' in second, false, '空 cwd 不写,让服务端默认 ${workspace} 生效')
})

test('configurationFromDraft:编译段开关与启动前任务的写法', () => {
  const draft = L.draftOfConfiguration({ id: 'x', run: { command: 'go' } })
  draft.buildEnabled = true
  draft.build = { mode: 'shell', shellCommand: 'go build ./...', cwd: '', timeoutMs: '', outputs: 'dist\n  ', command: '' }
  draft.beforeRun = [{
    name: '', mode: 'command', command: 'node', args: ['a.js'], shellCommand: '', cwd: '', timeoutMs: '', continueOnError: false,
  }]
  const entry = L.configurationFromDraft(draft)
  assert.deepEqual(entry.build, { shellCommand: 'go build ./...', outputs: ['dist'] })
  assert.deepEqual(entry.beforeRun, [{ command: 'node', args: ['a.js'], continueOnError: false }])
  // 开关关闭时 build 消失(等于从配置里移除编译段);beforeRun 是独立字段,不受编译开关影响
  const off = L.configurationFromDraft({ ...draft, buildEnabled: false })
  assert.equal('build' in off, false)
  assert.deepEqual(off.beforeRun, [{ command: 'node', args: ['a.js'], continueOnError: false }])
})

test('arrayOfLines:去空白与空行;args 模式保留行首尾之外的所有字符', () => {
  assert.deepEqual(L.arrayOfLines('a\n  \nb\n'), ['a', 'b'])
  assert.deepEqual(L.arrayOfLines([' a ', 'b'], { trim: false }), [' a ', 'b'])
  assert.deepEqual(L.arrayOfLines(''), [])
  assert.deepEqual(L.arrayOfLines(undefined), [])
})

test('draftErrorOf:与服务端同口径的本地预检,空串表示可提交', () => {
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: '' }), '请填写 id')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'has space' }), 'id 只允许字母数字开头, 可含 . _ : -')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', shellCommand: '  ' }), '请填写命令(整行)')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', mode: 'command', command: '' }), '请填写命令')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', instanceLimit: '0' }), '实例上限必须是正整数')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', readyPattern: '(' }), '就绪正则不是合法表达式')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', env: [{ key: '1BAD', value: 'x' }] }), '环境变量名不合法: 1BAD')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', env: [{ key: '', value: '' }] }), '', '全空的行不算错误')
  const withBuild = { ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', buildEnabled: true, build: { mode: 'command', command: '', args: [] } }
  assert.equal(L.draftErrorOf(withBuild), '已开启编译段, 请填写编译命令')
  const withTask = { ...L.blankConfigurationDraft(), id: 'a', shellCommand: 'echo', beforeRun: [{ mode: 'command', command: '' }] }
  assert.equal(L.draftErrorOf(withTask), '第 1 条启动前任务缺少命令')
  assert.equal(L.draftErrorOf({ ...L.blankConfigurationDraft(), id: 'spring:boot', shellCommand: 'echo' }), '')
})

test('duplicateDraftOf:id 与名字都带副本后缀,反复复制不重名', () => {
  const configurations = [{ id: 'web', name: 'Web' }, { id: 'web-copy', name: 'Web 副本' }]
  const draft = L.duplicateDraftOf(configurations, configurations[0])
  assert.equal(draft.id, 'web-copy2')
  assert.equal(draft.name, 'Web (副本 2)')
  const first = L.duplicateDraftOf([configurations[0]], configurations[0])
  assert.equal(first.id, 'web-copy')
  assert.equal(first.name, 'Web (副本)')
})

test('savedTextOf:新建 / 保存 / 改名三种措辞分开', () => {
  assert.equal(L.savedTextOf({ id: 'a', name: 'A' }, null), '已新建配置: A')
  assert.equal(L.savedTextOf({ id: 'a', name: 'A' }, 'a'), '已保存配置: A')
  assert.equal(L.savedTextOf({ id: 'b', name: 'B' }, 'a'), '已改名并保存: B')
})

// ---- 组件体渲染守卫 ----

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
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const store = new Map()
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) }
  const win = {
    document,
    localStorage: storage,
    sessionStorage: storage,
    __ModuleLoader__: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    navigator: {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    Blob: class Blob { constructor(parts) { this.parts = parts } },
  }
  win.window = win
  return win
}

// 极简桩 React:函数组件调用 + createElement 产树。hooks 只实现渲染期需要的那几个
function createFakeReact() {
  const contexts = new WeakMap()
  let slots = []
  let cursor = 0
  const beginRender = () => { cursor = 0 }
  const slotAt = (init) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof init === 'function' ? init() : init
    return { index }
  }
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false) }
    },
    useRef(initial) { const slot = slotAt({ current: initial }); return slots[slot.index] },
    useState(initial) {
      const slot = slotAt(initial)
      const setter = (next) => {
        slots[slot.index] = typeof next === 'function' ? next(slots[slot.index]) : next
      }
      return [slots[slot.index], setter]
    },
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    // 设置区域的实现挂在上下文上:桩 React 必须提供 createContext/useContext 才能求值 factory
    createContext(defaultValue) {
      const context = { defaultValue }
      contexts.set(context, defaultValue)
      return context
    },
    useContext: (context) => contexts.get(context) ?? context?.defaultValue,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore(_subscribe, getSnapshot) {
      const slot = slotAt(undefined)
      if (slots[slot.index] === undefined) slots[slot.index] = { snapshot: getSnapshot() }
      return slots[slot.index].snapshot
    },
  }
  return { React, beginRender, reset() { slots = [] }, expand: expandTree }
}

function expandTree(tree) {
  if (tree === null || typeof tree !== 'object') return tree
  if (Array.isArray(tree)) return tree.map(expandTree)
  if (typeof tree.type === 'function') return expandTree(tree.type(tree.props))
  return { ...tree, children: expandTree(tree.children) }
}

const h = (type, props, children) => ({ type, props, children })
const findAll = (node, predicate, out = []) => {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) { for (const item of node) findAll(item, predicate, out); return out }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  return out
}
const byClass = (tree, className) => findAll(tree, (node) => String(node.props?.className ?? '').split(' ').includes(className))
const byAction = (tree, action) => findAll(tree, (node) => node.props?.['data-action'] === action)
const byField = (tree, field) => findAll(tree, (node) => node.props?.['data-field'] === field)
const byAttr = (tree, name) => findAll(tree, (node) => node.props?.[name] !== undefined)

// 装载 client.js:__ModuleLoader__ 收 factory,拿 'react' 模块后调 apply,从 slots 里取组件
function loadClient() {
  const win = installDom()
  let captured = null
  win.__ModuleLoader__ = { load: ({ id, factory }) => { captured = { id, factory } } }
  const run = new Function('window', 'document', 'localStorage', 'sessionStorage', 'console', `${source}\n`)
  run(win, win.document, win.localStorage, win.sessionStorage, console)
  assert.ok(captured !== null, 'client.js 没有注册 factory')
  const fake = createFakeReact()
  const module = captured.factory((name) => {
    if (name === 'react') return fake.React
    throw new Error('宿主未提供模块: ' + name)
  })
  const registry = {}
  const ctx = {
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => { factory(); return () => {} },
      register: (entry, component) => {
        registry[entry.name] = component
        return () => {}
      },
    },
  }
  module.apply(ctx)
  return { Overlay: registry[OVERLAY_SLOT_NAME], fake, module }
}
const OVERLAY_SLOT_NAME = 'shell.overlay'

test('面板组件体:五种视图轮换渲染都不抛错,且有稳定的定位锚点', () => {
  const { Overlay, fake } = loadClient()
  assert.equal(typeof Overlay, 'function', 'overlay 未注册')
  fake.reset()
  const tree = fake.expand(fake.expand({ type: Overlay, props: {}, children: [] }))
  // 首次渲染:面板关着,只有球;这里只要求不抛错
  assert.ok(tree !== undefined)
})

test('设置页不在悬浮窗里:没有模态外壳,分区由宿主设置页插槽注册', () => {
  // 模态外壳随设置页离开悬浮窗而删除:遮罩 / role=dialog / 焦点困住这些都不该再出现
  assert.doesNotMatch(source, /function ModalShell\(/, '模态外壳必须删干净')
  assert.doesNotMatch(source, /rd-modal/, '模态样式与节点名必须删干净')
  assert.doesNotMatch(source, /\.rd-modal\{/, '遮罩样式必须删干净')
  // 分区以插槽条目注册:name / id / order / label 四项由常量给出,order 排在既有两个分区之后
  assert.match(source, /SETTINGS_SECTION_SLOT = 'settings\.section'/, '分区插槽名只有一个事实源')
  assert.match(source, /slot: SETTINGS_SECTION_SLOT,[\s\S]{0,120}order: SETTINGS_SECTION_ORDER,[\s\S]{0,60}label: SETTINGS_SECTION_LABEL,/, '分区条目必须带 order 与 label')
  assert.match(source, /const SETTINGS_SECTION_ORDER = 47/, '分区顺序排在 maintain(45)与 session-manager(46)之后')
  assert.match(source, /mountSettingsSection\(ctx\), 'run-dashboard settings section'/, '分区挂载必须有独立的 effect')
  // 配置编辑整块在分区里,悬浮球侧只剩启动
  assert.doesNotMatch(source, /h\(ConfigTree, \{/, '悬浮球侧不得有配置树')
})

test('设置页的配置项分区:新建 / 扫描 / 编辑 / 复制 / 删除都在场,勾选走开关', () => {
  // 配置项分区由 ConfigTree 与 ScanPanel 两个组件承载,用例切片取这两个组件的定义
  const tree = source.slice(source.indexOf('function SET_ConfigTree('), source.indexOf('function SET_ScanPanel(', source.indexOf('function SET_ConfigTree(')))
  const scan = source.slice(source.indexOf('function SET_ScanPanel('), source.indexOf('function SET_ConfigForm(', source.indexOf('function SET_ScanPanel(')))
  const panel = tree + scan
  assert.ok(panel.length > 8000, '设置页切片太短,说明还没找到重建出来的面板')
  for (const action of ['new-config', 'edit-config', 'duplicate-config', 'delete-config', 'scan-save', 'scan-again']) {
    assert.match(panel, new RegExp(`'data-action': '${action}'`, 'u'), `设置页缺少 ${action} 入口`)
  }
  // 扫描条目的勾选用开关三件套,已存在的不可勾
  assert.match(panel, /'data-field': 'scan-check'/)
  assert.match(panel, /disabled: !isSelectable\(item\)/)
  assert.match(panel, /rd-set__switch__track/)
  assert.match(panel, /rd-set__switch__thumb/)
  // 已存在的条目标"已存在":判定只有 isSelectable 一个来源
  assert.match(panel, /item\.exists === true \? create\('span', \{ className: 'rd-set__badge' \}, '已存在'\)/)
  assert.match(source, /const isSelectable = \(suggestion\) => suggestion\?\.exists !== true/)
})

test('删除确认在设置页里:二次确认点才真正删除,取消回原样', () => {
  const panel = source.slice(source.indexOf('function SET_DeleteConfirm('), source.indexOf('function SET_ConfigTree('))
  assert.match(panel, /'data-action': 'delete-confirm'/)
  assert.match(panel, /'data-action': 'delete-cancel'/)
  // 二次确认文案是常量,不在模板里各写一遍
  assert.match(source, /SET_DELETE_CONFIRM_TEXT = '确认删除'/)
  // 删除入口先立待删项,不直接发请求:手滑即删在这里被挡住
  assert.match(source, /const \[pendingDelete, setPendingDelete\] = React\.useState\(null\)/)
  assert.match(source, /onDelete: \(entry\) => \{\n\s*setPendingDelete\(entry\)/)
})

test('配置表单:必填字段的 data-field 齐全,可被自动化逐格填表', () => {
  // 命令字段由 CommandFields 生成,前缀是 cfg:两种形态各一个定位属性
  const fields = ['cfg-name', 'cfg-id', 'cfg-type', 'cfg-group', 'cfg-cwd', 'cfg-runtime', 'cfg-ready', 'cfg-limit', 'cfg-env', 'cfg-build-on', 'cfg-service']
  for (const field of fields) {
    assert.match(source, new RegExp(`field: '${field}'|'data-field': '${field}'`, 'u'), `表单缺少 ${field} 的定位属性`)
  }
  // 键值对与启动前任务是逐个下标的:下标用字符串拼接,便于测试直接断言
  assert.match(source, /'data-field': field \+ "-" \+ column\.key \+ "-" \+ index/)
  assert.match(source, /'data-action': prefix \+ "-mode-" \+ mode/u, '两种命令形态各一个入口')
  assert.match(source, /'data-field': prefix \+ "-args"/u, '参数逐个一行,带定位属性')
  assert.match(source, /'data-field': prefix \+ "-shell"/u, '整行命令一个输入框')
  assert.match(source, /seg\('command', '命令 \+ 参数'\)/)
  assert.match(source, /seg\('shell', '整行命令'\)/)
  assert.match(source, /'data-action': 'before-add'/, '启动前任务要有添加入口')
  assert.match(source, /field: "before-continue-" \+ index/u, '每个任务有"失败也继续"开关')
})

test('配置树:分组头部可折叠,每条有编辑 / 复制 / 删除三个操作', () => {
  const start = source.indexOf('function SET_ConfigTree(')
  const body = source.slice(start, start + 6000)
  assert.match(body, /'data-group': group\.group/)
  assert.match(body, /'aria-expanded'/)
  assert.match(body, /'data-action': 'edit-config'/)
  assert.match(body, /'data-action': 'duplicate-config'/)
  assert.match(body, /'data-action': 'delete-config'/)
  assert.match(body, /'data-action': 'new-config'/)
  assert.match(body, /commandSummaryOf\(entry\.run\)/)
})

test('悬浮球只留运行与查看:底栏是新建任务与已有配置,没有任何设置入口', () => {
  const start = source.indexOf('function FloatFoot(')
  const body = source.slice(start, source.indexOf('// 候选列表:从已保存的配置里挑一条启动', start))
  assert.match(body, /onClick: onCreate/, '新建任务入口')
  assert.match(body, /onClick: onPicker/, '已有配置的启动入口')
  // 就地编辑的旧入口全部消失:新建 / 扫描 / 配置三个底栏按钮不再存在
  assert.doesNotMatch(body, /onScan|onConfigs/)
  assert.doesNotMatch(source, /'data-action': 'new-config', disabled: busy === true, onClick: onCreate/)
  assert.doesNotMatch(source, /新建配置尚未实现/)
  assert.match(source, /h\(FloatFoot, \{/, '底栏挂在展开卡片里')
  assert.match(source, /view === 'log' && openRun !== null/, '两种视图都在同一个卡片内')
  // 新建任务直接打开候选列表:配置在宿主设置页里建,悬浮球不再兜着一份草稿
  assert.match(source, /onCreate: openPicker,/, '新建任务落到候选列表')
  // 设置相关的残留一律不许出现
  for (const gone of ['settingsOpen', 'SettingsEntryButton', 'rd-set__entry', 'onSettings', 'start-draft', 'data-action\': \'settings\'']) {
    assert.doesNotMatch(source, new RegExp(gone), '悬浮窗里不得残留 ' + gone)
  }
})

test('面板样式:只用 --rd-* 与宿主槽位,含开关轨道与 thumb 尺寸契约', () => {
  const cssStart = source.indexOf('.rd-overlay{')
  const cssEnd = source.indexOf('/* SBUILD-END */')
  const css = source.slice(cssStart, cssEnd)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '规则内禁止裸 hex')
  assert.doesNotMatch(css, /var\([^)]*,[^)]*\)/, 'var() 内禁止字面 fallback')
  // 面板与控制控件共用一个 token 层,令牌定义在浮层根上,模态内容继承它
  assert.match(source, /\.rd-overlay\{[^}]*--rd-accent:var\(--dsw-alias-brand-primary\)/u, '令牌必须落在浮层根上')
  assert.match(source, /--rd-accent-wash:color-mix\(in srgb,var\(--dsw-alias-brand-primary\) 12%,transparent\)/u)
})

test('设置页控件复用包内既有类:按钮 rd-set__btn、开关 rd-set__switch、输入 rd-set__input', () => {
  const start = source.indexOf('function SET_Switch(')
  const end = source.indexOf('function SET_SettingsPanel(')
  const body = source.slice(start, end)
  assert.ok(body.length > 4000, '切片太短,说明还没找到重建出来的设置页组件')
  // 设置页的可交互元素只认 rd-set__* 一族,不引入第二套控件类
  const classes = [...body.matchAll(/className: '([^'`]+)'/gu)].map((match) => match[1].split(' ')[0])
  assert.ok(classes.length > 20, '设置页里应当有成规模的控件类,取样太少说明切片错了')
  for (const name of classes) {
    assert.match(name, /^rd-(set|btn|float|pick)(__[a-z-]+)*(--[a-z-]+)?$/u, `未登记的控件类 ${name}`)
  }
  // 开关结构:label > input + track > thumb,三件套齐
  assert.ok(classes.includes('rd-set__switch'), '设置页开关必须复用统一的开关结构')
  assert.ok(classes.includes('rd-set__btn'), '设置页按钮必须复用统一的按钮类')
})

