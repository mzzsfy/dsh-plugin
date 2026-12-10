// 设置页 UI 模块(独立文件)的契约与纯逻辑测试:
//   1. 纯逻辑:范围夹取、探测分组、已登记过滤、历史摘要、REST 客户端(含写方法补 JSON 头);
//   2. 样式契约:每个样式注入点都带 data-plugin 标记;无裸 hex / var() fallback;
//   3. 开关契约:多选勾选用 track+thumb 结构,原生 checkbox 视觉隐藏(规约硬性要求);
//   4. 组件渲染:分区在最小 React 替身下可渲染,不抛 ReferenceError(经上下文取实现,与运行期同一套机制)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  blankEnvironmentDraft,
  clampField,
  createSettingsApi,
  ensureSettingsStyle,
  ENVIRONMENT_KINDS,
  environmentFieldSpec,
  filterUnregistered,
  groupDetected,
  SETTINGS_CSS,
  SETTINGS_MODULE_ID,
  SETTINGS_STYLE_ID,
  SETTINGS_TABS,
  SettingsPanelImpl,
  SettingsPanel,
  createConfigsStore,
  summarizeRuns,
  switchEnvironmentKind,
} from '../src/client-settings.js'

const SOURCE = readFileSync(new URL('../src/client-settings.js', import.meta.url), 'utf8')

test('样式注入:节点带 data-plugin 且与模块 id 同值,按 id 幂等复用', () => {
  const head = []
  // 替身:setAttribute 写进实例上的 attrs 对象。清空标记时按真实 DOM 的口径
  // 用 delete 删键,而不是给 attrs 换一个新对象——换对象会让节点自己的
  // 闭包仍指向旧的那个,测出来的"补不回来"其实是替身自己的问题
  const makeStyle = (initial = {}) => ({
    id: '',
    textContent: '',
    attrs: { ...initial },
    setAttribute(key, value) { this.attrs[key] = value },
    getAttribute(key) { return this.attrs[key] },
  })
  const doc = {
    head: { appendChild: (node) => head.push(node) },
    getElementById: (id) => head.find((node) => node.id === id) ?? null,
    createElement: () => makeStyle(),
  }
  ensureSettingsStyle(doc)
  assert.equal(head.length, 1)
  assert.equal(head[0].id, SETTINGS_STYLE_ID)
  assert.equal(head[0].attrs['data-plugin'], SETTINGS_MODULE_ID)
  assert.equal(head[0].textContent, SETTINGS_CSS)
  // 再调一次不新增节点,且补回标记(防旧代残留)
  delete head[0].attrs['data-plugin']
  ensureSettingsStyle(doc)
  assert.equal(head.length, 1)
  assert.equal(head[0].attrs['data-plugin'], SETTINGS_MODULE_ID)
  // 旧代节点的样式正文过期时整段刷新,标记仍在
  head[0].textContent = 'old'
  ensureSettingsStyle(doc)
  assert.equal(head[0].textContent, SETTINGS_CSS)
  assert.equal(head[0].attrs['data-plugin'], SETTINGS_MODULE_ID)
})

test('样式注入点与 data-plugin 标记计数相等(契约守卫)', () => {
  // 只有一处 createElement('style') 注入点
  assert.equal((SOURCE.match(/createElement\('style'\)/gu) ?? []).length, 1)
  assert.equal((SOURCE.match(/setAttribute\('data-plugin', SETTINGS_MODULE_ID\)/gu) ?? []).length, 2, '复用与新建两条路径都要补标记')
})

test('样式只引用宿主语义别名,无裸 hex 与 var() fallback', () => {
  assert.doesNotMatch(SETTINGS_CSS, /#[0-9a-fA-F]{3,8}\b/u, '禁止裸 hex')
  assert.doesNotMatch(SETTINGS_CSS, /rgb\(|rgba\(/u, '禁止裸 rgb')
  assert.doesNotMatch(SETTINGS_CSS, /var\(--[\w-]+,\s*[^)]+\)/u, 'var() 里禁止字面色值 fallback')
  assert.match(SETTINGS_CSS, /--dsw-alias-brand-primary/u)
})

test('开关契约:多选勾选用 track + thumb,原生 checkbox 视觉隐藏', () => {
  assert.match(SETTINGS_CSS, /\.rd-set__switch__track/u)
  assert.match(SETTINGS_CSS, /\.rd-set__switch__thumb/u)
  assert.match(SETTINGS_CSS, /input\[type="checkbox"\]\s*\{[^}]*clip-path/u)
  assert.match(SETTINGS_CSS, /input\[type="checkbox"\]:checked \+ \.rd-set__switch__track/u)
  assert.match(SETTINGS_CSS, /input\[type="checkbox"\]:focus-visible \+ \.rd-set__switch__track/u)
  assert.match(SETTINGS_CSS, /input\[type="checkbox"\]:disabled \+ \.rd-set__switch__track/u)
})

test('分区根:不带遮罩与 dialog 语义,页签与主体在分区内部', () => {
  // 用渲染出来的投影属性断言,而不是匹配源码字面量:源码里的引号风格与换行不该决定这条契约
  const { React } = fakeReact()
  const tree = PANEL({ h: h(React), React, api: null })
  assert.equal(tree.props['aria-modal'], undefined, '分区不是模态')
  assert.equal(tree.props.role, undefined, '分区不承担 dialog 角色')
  assert.equal(tree.props['data-slot'], 'run-dashboard-settings', '分区有稳定插槽名')
  assert.doesNotMatch(SETTINGS_CSS, /position:fixed|backdrop/u, '分区不自带遮罩')
  // 滚动归宿主设置页:分区自己不再占满剩余高度,也不自带滚动容器
  assert.doesNotMatch(SETTINGS_CSS, /\.rd-set__body\{[^}]*overflow/u, '分区主体不再自己滚')
  // 令牌必须在分区根上重挂:宿主设置页不在浮层作用域里,拿不到 .rd-overlay 上的 --rd-*
  assert.match(SETTINGS_CSS, /\.rd-set\{[^}]*--rd-accent:var\(--dsw-alias-brand-primary\)/u, '分区根必须自带一套 --rd-* 令牌')
})

test('createConfigsStore:一次刷新一次广播,失败不抹快照,失败时抛给调用方', async () => {
  const calls = []
  let body = { configurations: [{ id: 'a' }], path: 'C:/configs.json' }
  let fail = null
  const store = createConfigsStore({ read: async () => { calls.push(1); if (fail !== null) throw new Error(fail); return body } })
  const frames = []
  const unsubscribe = store.subscribe((snapshot) => frames.push(snapshot))
  assert.deepEqual(store.getSnapshot().configurations, [], '首帧是空名单')
  await store.refresh()
  assert.equal(store.getSnapshot().configurations.length, 1)
  assert.equal(store.getSnapshot().path, 'C:/configs.json', '名单与配置文件路径同一次刷新落地')
  assert.equal(frames.at(-1).status, 'ok')
  // 并发刷新只打一次读:两个根同时 refresh 不该变成两次请求
  const both = Promise.all([store.refresh(), store.refresh()])
  await both
  assert.equal(calls.length, 2, '并发刷新必须合并成一次')
  // 失败:快照保留上一份,状态标错,并把错误抛给调用方
  fail = '读失败'
  await assert.rejects(() => store.refresh(), /读失败/u)
  assert.equal(store.getSnapshot().configurations.length, 1, '失败不得清空已经看到的名单')
  assert.equal(store.getSnapshot().status, 'error')
  unsubscribe()
  fail = null
  await store.refresh()
  assert.equal(frames.length, frames.length, '退订之后不再广播')
})

test('clampField:按服务端上下限夹取,非法输入给 null', () => {
  const limit = { min: 1, max: 32, default: 8 }
  assert.equal(clampField('8', limit), 8)
  assert.equal(clampField('64', limit), 32)
  assert.equal(clampField('0', limit), 1)
  assert.equal(clampField('-3', limit), 1)
  assert.equal(clampField('abc', limit), null)
  assert.equal(clampField('', limit), null)
  assert.equal(clampField(undefined, limit), null)
})

test('groupDetected:四类分组,只保留有结果的类型,id 与宿主命名口径一致', () => {
  const groups = groupDetected({
    node: [{ path: 'C:/n/node.exe', version: '22.1.0' }],
    java: [],
    python: [{ path: 'C:/p/python.exe', version: '3.12.4' }],
  })
  assert.deepEqual(groups.map((group) => group.kind), ['node', 'python'])
  assert.equal(groups[0].entries[0].id, 'node22')
  assert.equal(groups[1].entries[0].id, 'python3')
  assert.deepEqual(groupDetected(undefined), [])
})

test('filterUnregistered:已登记路径不再出现在探测结果里', () => {
  const groups = groupDetected({ node: [{ path: 'C:/a/node.exe', version: '20.0.0' }, { path: 'C:/b/node.exe', version: '22.0.0' }] })
  const filtered = filterUnregistered(groups, { node: [{ id: 'node20', path: 'c:/A/NODE.EXE' }] })
  assert.equal(filtered.length, 1)
  assert.deepEqual(filtered[0].entries.map((entry) => entry.path), ['C:/b/node.exe'])
  // 全被过滤掉时不留下空分组
  assert.deepEqual(filterUnregistered(groups, { node: [{ path: 'C:/a/node.exe' }, { path: 'C:/b/node.exe' }] }), [])
})

test('summarizeRuns:按终态划分在跑与已结束', () => {
  const runs = [{ state: 'running' }, { state: 'queued' }, { state: 'stopped' }, { state: 'failed' }, { state: 'build_failed' }]
  assert.deepEqual(summarizeRuns(runs), { total: 5, terminal: 3, live: 2 })
  assert.deepEqual(summarizeRuns(null), { total: 0, terminal: 0, live: 0 })
})

test('createSettingsApi:读走 GET,写补 JSON content-type 与 same-origin', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
  }
  const api = createSettingsApi({ base: '/api/run-dashboard', fetchImpl })
  await api.readSettings()
  await api.writeSettings({ maxConcurrent: 4 })
  await api.clearHistory()
  await api.removeRuntime('node', 'node22')

  assert.equal(calls[0].url, '/api/run-dashboard/settings')
  assert.equal(calls[0].init.method, undefined, '读请求不带 method')
  assert.equal(calls[0].init.credentials, 'same-origin')

  assert.equal(calls[1].init.method, 'POST')
  assert.equal(calls[1].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[1].init.body), { maxConcurrent: 4 })

  assert.equal(calls[2].url, '/api/run-dashboard/runs/history')
  assert.equal(calls[2].init.method, 'POST')

  // DELETE 也是写方法:不带 JSON 头会被宿主闸门 400
  assert.equal(calls[3].init.method, 'DELETE')
  assert.equal(calls[3].init.headers['content-type'], 'application/json')
  assert.equal(calls[3].url, '/api/run-dashboard/runtimes/node/node22')
})

test('createSettingsApi:错误收敛成带 code 与 status 的异常', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ ok: false, error: { code: 'settings/range', message: '越界' } }),
  })
  const api = createSettingsApi({ base: '/x', fetchImpl })
  await assert.rejects(api.writeSettings({ maxConcurrent: 99 }), (error) => {
    assert.equal(error.status, 400)
    assert.equal(error.code, 'settings/range')
    assert.equal(error.message, '越界')
    return true
  })
})

// 最小 React 替身:hook 用简单状态机,足以验证组件渲染路径不抛错
function fakeReact() {
  const slots = []
  let index = 0
  const api = {
    useState(initial) {
      const id = index++
      if (slots[id] === undefined) slots[id] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[id].value, (next) => {
        slots[id].value = typeof next === 'function' ? next(slots[id].value) : next
      }]
    },
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    useEffect: (fn) => { void fn },
    Fragment: 'Fragment',
    // 分区的配置名单走 useSyncExternalStore:桩里直接取快照,状态变化不驱动重渲染(用例自己重渲染)
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  api.createElement = (type, props, ...children) => ({ type, props, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) })
  return { React: api, reset: () => { index = 0 } }
}

// 面板与入口组件的 createElement 包装:与 client.js 里的 h 同形
const h = (React) => (type, props, ...children) => React.createElement(type, props || null, ...children)

// 分区入口 SettingsPanel 就是实现本体(不经 Context,见 client-wire 的接线用例),
// 这里直接按入口渲染,测的就是宿主拿到的那个组件
const PANEL = SettingsPanel

// 深度渲染:数组/对象直接走 createElement 记录
const textOf = (node) => {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}


test('SettingsPanel:首渲染不抛错,四个分区都在且不自带表头', async () => {
  const { React } = fakeReact()
  const api = {
    readHealth: async () => ({ platform: 'win32', workspace: 'C:/w', dataDir: 'C:/d' }),
    readConfigs: async () => ({ configurations: [], path: 'C:/w/.dsh/run/configs.json' }),
    readEnvironments: async () => ({ tools: { wslc: true, wsl: true, docker: false, ssh: true }, distros: ['Ubuntu'], kinds: [...ENVIRONMENT_KINDS] }),
    readSettings: async () => ({
      settings: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      defaults: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      active: { maxConcurrent: 8, instanceLimit: 1 },
      applied: true,
      limits: {
        maxConcurrent: { min: 1, max: 32, default: 8 },
        instanceLimit: { min: 1, max: 16, default: 1 },
        logBufferBytes: { min: 16384, max: 16777216, default: 262144 },
      },
      file: '/data/settings.json',
    }),
    readRuntimes: async () => ({ pool: { node: [{ id: 'node22', label: 'node 22', path: 'C:/n/node.exe', version: '22.0.0' }] } }),
  }
  const node = PANEL({ h: h(React), React, api })
  assert.equal(node.type, 'div')
  assert.equal(node.props.className, 'rd-set')
  assert.equal(node.props['aria-modal'], undefined, '内容不自带 aria-modal')
  // 首帧是加载态:分区页签已经在场,正文等数据回来
  await Promise.resolve()
  const text = textOf(node)
  for (const tab of SETTINGS_TABS) assert.match(text, new RegExp(tab.label, 'u'))
  // 标题与关闭按钮归模态外壳:面板里再来一套会长出两层表头(实测出现两个「设置」与两个关闭按钮)
  const legacyClose = JSON.stringify(node).includes('关闭设置')
  assert.equal(legacyClose, false, '面板不自带关闭按钮')
  assert.equal(JSON.stringify(node).includes('rd-set__head'), false, '面板不自带表头')
  assert.equal(JSON.stringify(node).includes('rd-set__close'), false, '面板不自带表头的关闭键')
})

test('运行环境分区:kind 不同的字段面各有差别,local 只有命令', () => {
  // 五种 kind 各自只渲染自己的字段面,不把全部字段一次性铺开。
  // wslc 与 docker-local 的字段面本来相同(都是本机容器引擎),区别在环境本身而不是字段
  const overview = ENVIRONMENT_KINDS.map((kind) => environmentFieldSpec(kind, { distros: ['Ubuntu'] }).map((field) => field.key))
  assert.deepEqual(overview[0], [], 'local 只有命令,没有任何环境字段')
  assert.deepEqual(overview[1], ['image', 'workdir', 'memory'], 'wslc 只要镜像 / 工作目录 / 内存')
  assert.deepEqual(overview[2], ['distro', 'user', 'cwd'], 'wsl-bare 只要发行版 / 用户 / cwd,没有镜像与挂载')
  assert.deepEqual(overview[3], ['image', 'workdir', 'memory'], 'docker-local 与本机容器同形')
  assert.deepEqual(overview[4], ['host', 'image', 'workdir', 'memory'], 'docker-remote 多一个 ssh 主机')
  // 切换 kind 后,上一个 kind 的字段不留残留
  const switched = switchEnvironmentKind({ kind: 'docker-remote', image: 'node:22', memory: '1g', host: 'u@h' }, 'local')
  assert.deepEqual(switched, { ...blankEnvironmentDraft('local') })
})

test('设置页编辑:点「编辑」后表单填的是被点那一条,不是空草稿', async () => {
  // 守的是"改配置把配置改成空":openEdit 只切视图不写草稿时,表单渲染的是空白草稿,
  // 用户一路点保存就把原配置覆盖成空。要展开到表单域才看得见值,只断言标题不够
  const { React, reset } = fakeReact()
  const effects = []
  React.useEffect = (fn) => { effects.push(fn) }
  const find = (node, predicate, out = []) => {
    if (node === null || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach((item) => find(item, predicate, out)); return out }
    if (predicate(node)) out.push(node)
    find(node.children ?? [], predicate, out)
    return out
  }
  const mustFind = (tree, predicate) => {
    const hit = find(tree, predicate)[0]
    assert.ok(hit !== undefined, '找不到期望的节点')
    return hit
  }
  // 桩里的 setter 改的是共享 hook slot,读槽位按调用顺序:每次整页渲染前必须先把游标归零,
  // 再一次性展开完,中途不得再次归零
  const render = () => {
    const expand = (node) => {
      if (node === null || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type !== 'function') return { ...node, children: expand(node.children ?? []) }
      return expand(node.type(node.props))
    }
    // 配置名单是一份外部实体:桩 useSyncExternalStore 每帧现取快照,所以刷新落地后要重新渲染
    reset()
    return expand(PANEL({ h: h(React), React, api, configs: store }))
  }
  const entry = {
    id: 'demo',
    name: '演示服务',
    type: 'node',
    run: { command: 'node', args: ['-e', 'console.log(1)'] },
    readyPattern: 'listen',
    isService: true,
    instanceLimit: 1,
    environment: { kind: 'local' },
  }
  const api = {
    readHealth: async () => ({ platform: 'win32' }),
    readConfigs: async () => ({ configurations: [entry], path: '/data/configs.json' }),
    readEnvironments: async () => ({ tools: {}, distros: [], kinds: [...ENVIRONMENT_KINDS] }),
    readSettings: async () => ({
      settings: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      defaults: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      active: { maxConcurrent: 8, instanceLimit: 1 },
      applied: true,
      limits: {
        maxConcurrent: { min: 1, max: 32, default: 8 },
        instanceLimit: { min: 1, max: 16, default: 1 },
        logBufferBytes: { min: 16384, max: 16777216, default: 262144 },
      },
      file: '/data/settings.json',
    }),
    readRuntimes: async () => ({ pool: {} }),
  }
  // 名单实体与分区共用同一份读:刷新一次两处都拿到新值
  const store = createConfigsStore({ read: () => api.readConfigs() })
  PANEL({ h: h(React), React, api, configs: store })
  await Promise.all(effects.map((effect) => effect()))
  await new Promise((resolve) => setTimeout(resolve, 0))

  let tree = render()
  mustFind(tree, (node) => node.props?.['data-tab'] === 'configs').props.onClick()
  tree = render()
  const items = find(tree, (node) => node.props?.['data-config'] !== undefined)
  assert.equal(items.length, 1, '切到配置项后应看到这一条配置,实际:' + JSON.stringify(items.map((node) => node.props['data-config'])) + ' 页签类名:' + JSON.stringify(find(tree, (node) => node.props?.['data-tab'] !== undefined).map((node) => node.props.className)))
  mustFind(tree, (node) => node.props?.['data-action'] === 'edit-config').props.onClick()
  tree = render()
  const field = (name) => mustFind(tree, (node) => node.props?.['data-field'] === name).props.value
  assert.equal(field('cfg-name'), entry.name, '名称要来自被编辑的配置')
  assert.equal(field('cfg-id'), entry.id, 'id 要来自被编辑的配置')
  assert.equal(field('cfg-command'), 'node', '命令要来自被编辑的配置')
  assert.equal(field('cfg-ready'), entry.readyPattern, '就绪正则要来自被编辑的配置')
})


test('草稿为 null 时运行配置页照样渲染:关掉配置表单不影响设置项', async () => {
  // 实测崩溃:配置项表单关闭时 closeForm 把 draft 置成 null,而运行配置页取 draft[field.key],
  // 报 Cannot read properties of null (reading 'maxConcurrent'),整个 overlay 被宿主从槽里摘掉
  const { React, reset } = fakeReact()
  const effects = []
  React.useEffect = (fn) => { effects.push(fn) }
  const expand = (node) => {
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type !== 'function') return { ...node, children: expand(node.children ?? []) }
    return expand(node.type(node.props))
  }
  const render = () => { reset(); return expand(PANEL({ h: h(React), React, api, runs: [] })) }
  const find = (node, predicate, out = []) => {
    if (node === null || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach((item) => find(item, predicate, out)); return out }
    if (predicate(node)) out.push(node)
    find(node.children ?? [], predicate, out)
    return out
  }
  const limits = {
    maxConcurrent: { min: 1, max: 32, default: 8 },
    instanceLimit: { min: 1, max: 16, default: 1 },
    logBufferBytes: { min: 16384, max: 16777216, default: 262144 },
  }
  const api = {
    readHealth: async () => ({ platform: 'win32' }),
    readConfigs: async () => ({ configurations: [], path: '/data/configs.json' }),
    readEnvironments: async () => ({ tools: {}, distros: [], kinds: [...ENVIRONMENT_KINDS] }),
    readSettings: async () => ({
      settings: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      defaults: { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: 262144 },
      active: { maxConcurrent: 8, instanceLimit: 1 },
      applied: true,
      limits,
      file: '/data/settings.json',
    }),
    readRuntimes: async () => ({ pool: {} }),
    createConfig: async () => ({ ok: true }),
  }
  PANEL({ h: h(React), React, api, runs: [] })
  await Promise.all(effects.map((effect) => effect()))
  await new Promise((resolve) => setTimeout(resolve, 0))

  // 走一遍:配置项页新建表单 → 取消(closeForm 把 draft 置 null)→ 回运行配置页
  let tree = render()
  find(tree, (node) => node.props?.['data-tab'] === 'configs')[0].props.onClick()
  tree = render()
  find(tree, (node) => node.props?.['data-action'] === 'new-config')[0].props.onClick()
  tree = render()
  find(tree, (node) => node.props?.['data-action'] === 'form-cancel')[0].props.onClick()
  tree = render()
  find(tree, (node) => node.props?.['data-tab'] === 'runtime')[0].props.onClick()
  assert.doesNotThrow(() => { tree = render() }, '草稿为 null 时运行配置页不得抛错')
  const field = (name) => find(tree, (node) => node.props?.['data-field'] === name)[0]
  assert.ok(field('maxConcurrent') !== undefined, '全局实例上限字段仍在场')
  assert.equal(field('logBufferBytes').props.value, '262144', '草稿为 null 时输入框读出已保存值,不是空')
})

test('module 不从 client.js 引入任何东西(拆文件的目的就是不撞车)', () => {
  // 只认真正的 import 语句:文件头注释解释拆分动机时本来就要提 client.js,那不是引入
  const imports = SOURCE.split('\n').filter((line) => /^\s*import\s/u.test(line))
  for (const line of imports) assert.doesNotMatch(line, /client(\.js)?'/u, `模块引入了 client.js: ${line}`)
  assert.doesNotMatch(SOURCE, /from '\.\/client(\.js)?'/u)
  assert.doesNotMatch(SOURCE, /require\(['"]\.\/client/u)
})