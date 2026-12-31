// 工作区文件夹运行标记:纯函数投影切片 + effect 扫描接线测试。
// 扫描逻辑闭包在 apply 的 effect 内,经捕获 effect 函数 + DOM 桩驱动,
// 锁定数量不变量守卫、下标对位、开关兜底与卸载清理。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mock } from 'node:test'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SRC = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')

// ── 纯函数切片:常量与 folderRunningState(无外部依赖) ──

const PURE_START = CLIENT_SRC.indexOf('const FOLD_SECTION_SELECTOR')
const PURE_END = CLIENT_SRC.indexOf('// ---- 点击直达会话')
assert.ok(PURE_START >= 0 && PURE_END > PURE_START, 'client.js 文件夹运行标记纯函数切片定位失败')
const pure = new Function(
  CLIENT_SRC.slice(PURE_START, PURE_END)
  + '; return { folderRunningState: folderRunningState, folderActivityOwners: folderActivityOwners, treeModeOrderDrifts: treeModeOrderDrifts, sectionSelector: FOLD_SECTION_SELECTOR, runningFlag: FOLD_RUNNING_FLAG, rowFlag: FOLD_ROW_RUNNING_FLAG, scanDelayMs: FOLD_SCAN_DELAY_MS }',
)()

const WS = (id, sessionIds) => ({ workspaceId: id, sessionIds })
const WSP = (id, path, sessionIds) => ({ workspaceId: id, path, sessionIds })
const ROW = (id, extra) => ({ id, ...extra })

test('folderRunningState 主路径:运行中会话所在工作区入集合,非运行中不入', () => {
  const sessions = {
    ids: ['a', 'b'],
    byId: { a: ROW('a', { running: true }), b: ROW('b', { running: false }) },
  }
  const workspaces = { items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: [] }
  const state = pure.folderRunningState(sessions, workspaces)
  assert.deepEqual(state.ids, ['w1', 'w2'])
  assert.deepEqual([...state.running], ['w1'])
  assert.deepEqual([...state.sessionRows], [], 'Agent 回合运行中由宿主原生状态点表达,行内运行点不叠加')
  assert.equal(state.ungrouped, false)
})

test('folderRunningState 未分组:游离运行中会话使末位未分组桶标记', () => {
  const sessions = {
    ids: ['a', 'stray'],
    byId: { a: ROW('a', { running: false }), stray: ROW('stray', { running: true }) },
  }
  const workspaces = { items: [WS('w1', ['a'])], archivedSessionIds: [] }
  const state = pure.folderRunningState(sessions, workspaces)
  assert.equal(state.running.has('w1'), false)
  assert.equal(state.ungrouped, true)
})

test('folderRunningState 排除项:无父级 subagent、已归档、空白非当前不标记,空白当前例外', () => {
  const sessions = {
    ids: ['sub', 'arch', 'blank', 'cur'],
    byId: {
      sub: ROW('sub', { running: true, origin: 'subagent' }),
      arch: ROW('arch', { running: true }),
      blank: ROW('blank', { running: true, blank: true }),
      cur: ROW('cur', { running: true, blank: true, retainedBy: { mainView: 1 } }),
    },
  }
  const workspaces = {
    items: [WS('w1', ['sub']), WS('w2', ['arch']), WS('w3', ['blank']), WS('w4', ['cur'])],
    archivedSessionIds: ['arch'],
    phase: 'ready',
  }
  const state = pure.folderRunningState(sessions, workspaces)
  assert.equal(state.running.has('w1'), false, 'subagent 运行不标记')
  assert.equal(state.running.has('w2'), false, '已归档运行不标记')
  assert.equal(state.running.has('w3'), false, '空白非当前运行不标记')
  assert.equal(state.running.has('w4'), true, '空白且为当前会话标记')
})

test('folderRunningState 归档集合未就绪按未知:待定快照不按归档剔除,就绪后才排除', () => {
  const sessions = { ids: ['arch'], byId: { arch: ROW('arch', { running: true }) } }
  const pending = { items: [WS('w1', ['arch'])], archivedSessionIds: ['arch'] }
  for (const phase of [undefined, 'pending']) {
    const state = pure.folderRunningState(sessions, { ...pending, phase })
    assert.ok(state.running.has('w1'), 'phase=' + String(phase) + ' 时按未知处理,不注入归档判定')
  }
  const ready = pure.folderRunningState(sessions, { ...pending, phase: 'ready' })
  assert.equal(ready.running.size, 0, 'phase=ready 时归档集合才是权威')
})

test('folderRunningState 缺省守卫:快照缺失或账本悬空不抛错', () => {
  assert.deepEqual(pure.folderRunningState(undefined, undefined), { ids: [], running: new Set(), ungrouped: false, sessionRows: new Set() })
  const state = pure.folderRunningState({ ids: ['gone'], byId: {} }, { items: [WS('w1', ['gone'])] })
  assert.deepEqual([...state.running], [])
  assert.equal(state.ungrouped, false)
})

test('folderRunningState 隐藏多级子代理不在 ids 中,仍归到主会话工作区', () => {
  const sessions = { ids: ['root', 'other'], byId: {
    root: ROW('root', { running: false, cwd: '/root' }),
    other: ROW('other', { running: false }),
    child: ROW('child', { origin: 'subagent', parentId: 'root', running: false, cwd: '/elsewhere' }),
    nested: ROW('nested', { origin: 'subagent', parentId: 'child', running: true }),
  } }
  const state = pure.folderRunningState(sessions, { items: [WS('w1', ['root']), WS('w2', ['other'])] })
  assert.deepEqual([...state.running], ['w1'])
  assert.equal(state.ungrouped, false)
})

test('folderRunningState 使用全局即时状态覆盖惰性子行,显式 false 结束不残留', () => {
  const sessions = { ids: ['root'], byId: {
    root: ROW('root', { running: false }),
    child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
  } }
  const ws = { items: [WS('w1', ['root'])] }
  assert.ok(pure.folderRunningState(sessions, ws, undefined, new Map([['child', { running: true }]])).running.has('w1'))
  sessions.byId.child.running = true
  assert.equal(pure.folderRunningState(sessions, ws, undefined, new Map([['child', { running: false }]])).running.size, 0)
})

test('folderRunningState 会话行集合:只收后台任务独活的可见主会话根,子代理与快照外 id 不标', () => {
  const sessions = { ids: ['root', 'idle'], byId: {
    root: ROW('root', { running: false }),
    idle: ROW('idle', { running: false }),
    child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
    hidden: ROW('hidden', { running: true }),
  } }
  const workspaces = { items: [WS('w1', ['root']), WS('w2', ['idle'])] }
  const jobs = { rows: { child: [{ owner: 'child', status: 'running' }] } }
  const state = pure.folderRunningState(sessions, workspaces, jobs)
  assert.deepEqual([...state.sessionRows], ['root'], '子代理的后台任务归到根行,快照 ids 外的运行会话不产生行标记')
  assert.equal(state.sessionRows.has('hidden'), false, 'ids 外的 root 不在行集合内')
  assert.equal(state.sessionRows.has('child'), false, '子代理会话不单独标记')
})

test('folderRunningState 行点让位 Agent 运行:回合运行中即使有后台任务也不标行,组头仍亮', () => {
  const sessions = { ids: ['root'], byId: { root: ROW('root', { running: true }) } }
  const workspaces = { items: [WS('w1', ['root'])] }
  const jobs = { rows: { root: [{ owner: 'root', status: 'running' }] } }
  const state = pure.folderRunningState(sessions, workspaces, jobs)
  assert.deepEqual([...state.running], ['w1'], '工作区组头仍表示工作区有活动')
  assert.deepEqual([...state.sessionRows], [], 'Agent 回合运行中由原生状态点表达,不叠加行内运行点')
})

test('folderRunningState 行点按根归集:根/子代理任一 Agent 运行都让位,兄弟后台任务不叠点', () => {
  const sessions = { ids: ['root'], byId: {
    root: ROW('root', { running: true }),
    childBusy: ROW('childBusy', { origin: 'subagent', parentId: 'root', running: true }),
    childJob: ROW('childJob', { origin: 'subagent', parentId: 'root', running: false }),
  } }
  const workspaces = { items: [WS('w1', ['root'])] }
  const jobs = { rows: { childJob: [{ owner: 'childJob', status: 'running' }] } }
  const state = pure.folderRunningState(sessions, workspaces, jobs)
  assert.deepEqual([...state.running], ['w1'], '组头按根活动集合点亮')
  assert.deepEqual([...state.sessionRows], [], '同根任一 Agent 运行(主会话或子代理)即让位原生状态点')
  const noAgent = { ...sessions, byId: { ...sessions.byId, root: ROW('root', { running: false }), childBusy: ROW('childBusy', { origin: 'subagent', parentId: 'root', running: false }) } }
  assert.deepEqual([...pure.folderRunningState(noAgent, workspaces, jobs).sessionRows], ['root'], 'Agent 全停、仅子代理后台任务时归到根行')
})

test('folderRunningState 会话行集合:归档与空白非当前根不标,后台任务结束即移除', () => {
  const sessions = { ids: ['root', 'arch', 'blank'], byId: {
    root: ROW('root', { running: false }),
    arch: ROW('arch', { running: true }),
    blank: ROW('blank', { running: true, blank: true }),
  } }
  const ws = { items: [WS('w1', ['root']), WS('w2', ['arch']), WS('w3', ['blank'])], archivedSessionIds: ['arch'], phase: 'ready' }
  const jobs = { rows: { root: [{ owner: 'root', status: 'running' }] } }
  assert.deepEqual([...pure.folderRunningState(sessions, ws, jobs).sessionRows], ['root'])
  jobs.rows.root = [{ owner: 'root', status: 'completed' }]
  assert.deepEqual([...pure.folderRunningState(sessions, ws, jobs).sessionRows], [], '终态撤销行标记')
})

test('folderRunningState 后台 Bash 与停止中任务使空闲主会话保持标记,终态全部熄灭', () => {
  const sessions = { ids: ['root'], byId: { root: ROW('root', { running: false }) } }
  const ws = { items: [WS('w1', ['root'])] }
  for (const status of ['running', 'stopping', 'completed', 'failed', 'killed']) {
    const state = pure.folderRunningState(sessions, ws, { rows: { root: [{ id: 'bash-1', kind: 'bash', owner: 'root', status }] } })
    assert.equal(state.running.has('w1'), status === 'running' || status === 'stopping', status)
  }
})

test('folderRunningState 子代理后台任务归父主会话,未分组根同样受理', () => {
  const sessions = { ids: ['root'], byId: {
    root: ROW('root', { running: false }),
    child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
  } }
  const jobs = { rows: { child: [{ owner: 'child', status: 'running' }] } }
  assert.ok(pure.folderRunningState(sessions, { items: [WS('w1', ['root'])] }, jobs).running.has('w1'))
  assert.ok(pure.folderRunningState(sessions, { items: [] }, jobs).ungrouped)
})

test('folderRunningState 无主或其他 owner 任务不归到名册查看者', () => {
  const sessions = { ids: ['root'], byId: { root: ROW('root', { running: false }) } }
  const state = pure.folderRunningState(sessions, { items: [WS('w1', ['root'])] }, {
    rows: { root: [{ status: 'running' }, { owner: 'other', status: 'stopping' }] },
  })
  assert.equal(state.running.size, 0)
  assert.equal(state.ungrouped, false)
})

test('folderRunningState 归档或空白根、孤儿和循环子代理不误标,普通 fork 不回传', () => {
  const sessions = { ids: ['root', 'fork', 'blank'], byId: {
    root: ROW('root', { running: false }),
    fork: ROW('fork', { parentId: 'root', running: true }),
    blank: ROW('blank', { blank: true }),
    blankChild: ROW('blankChild', { origin: 'subagent', parentId: 'blank', running: true }),
    orphan: ROW('orphan', { origin: 'subagent', parentId: 'missing', running: true }),
    cycleA: ROW('cycleA', { origin: 'subagent', parentId: 'cycleB', running: true }),
    cycleB: ROW('cycleB', { origin: 'subagent', parentId: 'cycleA', running: true }),
  } }
  const ws = { items: [WS('source', ['root']), WS('forked', ['fork']), WS('empty', ['blank'])] }
  assert.deepEqual([...pure.folderRunningState(sessions, ws).running], ['forked'])
  sessions.byId.child = ROW('child', { origin: 'subagent', parentId: 'root', running: true })
  ws.archivedSessionIds = ['root', 'fork']
  ws.phase = 'ready'
  assert.equal(pure.folderRunningState(sessions, ws).running.size, 0)
})

test('folderRunningState 归档子链中段:链上中段归档即截断,子代理与根均不活动', () => {
  const sessions = { ids: ['root'], byId: {
    root: ROW('root', { running: false }),
    mid: ROW('mid', { origin: 'subagent', parentId: 'root', running: true }),
    leaf: ROW('leaf', { origin: 'subagent', parentId: 'mid', running: true }),
  } }
  const ws = { items: [WS('w1', ['root'])], archivedSessionIds: ['mid'], phase: 'ready' }
  const state = pure.folderRunningState(sessions, ws)
  assert.equal(state.running.size, 0, '中段归档截断整链')
  const openOwners = pure.folderActivityOwners(sessions, { items: [] })
  assert.equal(openOwners.get('leaf'), 'root', '归档集合为空时叶链通到根')
  assert.equal(openOwners.get('mid'), 'root', '归档集合为空时中段链通到根')
})

test('treeModeOrderDrifts:路径前缀嵌套且树先序异于快照序时漂移', () => {
  const drift = { items: [WSP('child', '/proj/sub', []), WSP('parent', '/proj', [])] }
  assert.equal(pure.treeModeOrderDrifts(drift), true, '父在子后,先序父先渲染,平铺序错位')
  const aligned = { items: [WSP('parent', '/proj', []), WSP('child', '/proj/sub', [])] }
  assert.equal(pure.treeModeOrderDrifts(aligned), false, '先序与平铺序一致不漂移')
  assert.equal(pure.treeModeOrderDrifts({ items: [] }), false)
  const nested = { items: [WSP('mid', '/a/b', []), WSP('root', '/a', []), WSP('leaf', '/a/b/c', [])] }
  assert.equal(pure.treeModeOrderDrifts(nested), true, '多级嵌套按最长前缀取父,先序错位即漂移')
  const siblings = { items: [WSP('x', '/proj-x', []), WSP('y', '/proj-y', [])] }
  assert.equal(pure.treeModeOrderDrifts(siblings), false, '前缀撞名不构成嵌套')
})

// ── effect 扫描接线:DOM 桩 + 捕获 effect 函数驱动 ──

const SCAN_SETTLE_MS = pure.scanDelayMs * 4
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 组容器桩:属性集合语义与 Element 同构
function sectionStub() {
  const attrs = new Set()
  return {
    attrs,
    setAttribute: (name) => attrs.add(name),
    removeAttribute: (name) => attrs.delete(name),
    hasAttribute: (name) => attrs.has(name),
  }
}

// 会话行桩:身份只由 data-row-key 承载,其余属性集合语义与 Element 同构
const SESSION_ROW_PREFIX = 'session:'
function rowStub(sessionId) {
  const attrs = new Map([['data-row-key', SESSION_ROW_PREFIX + sessionId]])
  return {
    attrs,
    className: '',
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
    hasAttribute: (name) => attrs.has(name),
  }
}

// 加载 client.js 并执行 apply(mock 最小服务面),effect 函数捕获不执行;
// MutationObserver 经工厂形参注入(源码自由变量),document 桩承载组容器查询;
// 通知总线订阅静默(handler 捕获),测试只驱动 fold effect,不消费投影
function loadClient() {
  const modules = []
  const effects = []
  const busHandlers = []
  const windowStub = {
    __ModuleLoader__: { load: (module) => modules.push(module) },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const reactStub = {
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useSyncExternalStore: () => [],
    useRef: (value) => ({ current: value }),
    createElement: () => null,
  }
  const requireStub = (name) => {
    if (name === '@mzzsfy/dsh-common-tools/client') {
      return {
        createSnapshotRefresh: refresh => ({ refresh, dispose() {} }),
        toast: { show: () => 0 },
        setupCommonTools: () => ({ subscribe: (onMessage, { onReset } = {}) => {
          busHandlers.push({ onMessage, onReset })
          return () => {}
        } }),
      }
    }
    return reactStub
  }
  const sections = []
  const rows = []
  const documentStub = {
    documentElement: {},
    createElement: () => ({ style: {}, remove() {} }),
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: (selector) => {
      if (selector === pure.sectionSelector) return [...sections]
      if (selector === '[' + pure.runningFlag + ']') return sections.filter((section) => section.hasAttribute(pure.runningFlag))
      if (selector === '[' + pure.rowFlag + ']') return rows.filter((row) => row.hasAttribute(pure.rowFlag))
      if (selector === '[data-row-key]') return [...rows]
      return []
    },
  }
  const observerCallbacks = []
  class MutationObserverStub {
    constructor(callback) { observerCallbacks.push(callback) }
    observe() {}
    disconnect() {}
  }
  // 不传 fetch 工厂参数:源码内裸 fetch 解析到 globalThis.fetch,由 withFetch 显式 mock;
  // 传参数会把 fetch 绑定进沙箱,mock 永远打不到
  const factory = new Function('window', 'require', 'document', 'MutationObserver', CLIENT_SRC + '\n;return null')
  factory(windowStub, requireStub, documentStub, MutationObserverStub)
  assert.equal(modules.length, 1, 'client.js 模块未被捕获')
  const mod = modules[0].factory(requireStub)

  // 快照源桩:监听器捕获 + emit,供测试模拟服务变更触发的重扫(生产由订阅驱动)
  let sessionsState = { ids: [], byId: {} }
  let workspacesState = undefined
  let jobsState = { rows: {} }
  let statusState = new Map()
  const watched = new Set()
  const released = []
  function sourceStub(getSnapshot) {
    const listeners = new Set()
    return {
      list: {
        subscribe: (cb) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        getSnapshot,
      },
      emit: () => {
        for (const cb of [...listeners]) cb()
      },
    }
  }
  const sessions = { binding: () => undefined, ...sourceStub(() => sessionsState) }
  const workspaces = sourceStub(() => workspacesState)
  const jobSource = sourceStub(() => jobsState)
  const statusSource = sourceStub(() => statusState)
  const jobs = {
    state: jobSource.list,
    watchRows(id) {
      assert.equal(watched.has(id), false, '同一会话不得重复持有名册')
      watched.add(id)
      return () => { watched.delete(id); released.push(id) }
    },
  }
  // 生产形态:sessionStatus 是独立点分服务,uiSession 实例本身没有该属性
  const services = { sessions, workspaces, jobs, 'uiSession.sessionStatus': statusSource.list, uiSession: {} }
  const ctx = {
    get: (name) => services[name] || {},
    inject: (names, callback) => { if (names.every((name) => services[name])) callback(ctx) },
    effect: (fn, tag) => effects.push({ fn, tag }),
    slots: { inject: () => {}, register: () => {} },
  }
  mod.apply(ctx)
  const entry = effects.find((item) => item.tag === 'turn-notify folder running mark')
  assert.ok(entry, 'apply 未挂文件夹运行标记 effect')
  return {
    sections,
    rows,
    runEffect: entry.fn,
    mutate: () => { for (const callback of observerCallbacks) callback([]) },
    emitSessions: sessions.emit,
    emitWorkspaces: workspaces.emit,
    emitJobs: jobSource.emit,
    emitStatus: statusSource.emit,
    watched,
    released,
    setJobs: (next) => { jobsState = next },
    setStatus: (next) => { statusState = next },
    setSessions: (next) => { sessionsState = next },
    setWorkspaces: (next) => { workspacesState = next },
    busHandlers,
  }
}

// 两工作区一活跃一的基准快照:会话行运行点要求 Agent 回合已结束、后台任务独活,
// 因此用 a 的后台任务而非 running 标记制造行内运行点(组头仍由同一活动集合点亮)
function baseSnapshots(client) {
  client.setSessions({
    ids: ['a', 'b'],
    byId: { a: ROW('a', { running: false }), b: ROW('b', { running: false }) },
  })
  client.setJobs({ rows: { a: [{ owner: 'a', status: 'running' }] } })
  client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: [] })
}

async function withFetch(implOrPayload, run) {
  // mock.method 返回被 mock 的函数,还原须经 .mock.restore(),不可直接调用返回值;
  // 传函数即显式 fetch 实现(构造拉取失败),传对象即固定响应,undefined 即固定
  // 成功响应 {folderRunningEnabled:true}——默认路径显式 mock,不依赖运行环境对相对
  // URL 的 fetch 行为(隐式环境耦合会随 Node 升级漂移);
  // 通知长轮询路径恒返回挂起 Promise,测试期间不产生投影循环
  const impl = typeof implOrPayload === 'function'
    ? async (path) => (String(path).indexOf('/api/turn-notify/projection') === 0 ? new Promise(() => {}) : implOrPayload(path))
    : async (path) => {
      if (String(path).indexOf('/api/turn-notify/projection') === 0) return new Promise(() => {})
      return { ok: true, json: async () => (implOrPayload === undefined ? { folderRunningEnabled: true } : implOrPayload) }
    }
  const mocked = mock.method(globalThis, 'fetch', impl)
  try {
    await run()
  } finally {
    mocked.mock.restore()
  }
}

test('Given 后台任务独活与空闲会话行同时渲染, When 扫描, Then 只有后台任务会话行带行内运行点', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.sections.push(sectionStub(), sectionStub())
    const [ra, rb] = [rowStub('a'), rowStub('b')]
    client.rows.push(ra, rb)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(ra.hasAttribute(pure.rowFlag), '运行中会话行应带运行点')
    assert.equal(rb.hasAttribute(pure.rowFlag), false, '空闲会话行不带运行点')
  })
})

test('Given 回合已结束仅剩后台 Bash 任务, When 扫描, Then 组头与会话行同时标记,任务结束一起撤标', async () => {
  // 报告场景:宿主原生 SessionStatusDots 已消失(回合结束),仅后台任务在跑
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['a', 'b'], byId: { a: ROW('a', { running: false }), b: ROW('b', { running: false }) } })
    client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: [] })
    const [s1, s2] = [sectionStub(), sectionStub()]
    const [ra, rb] = [rowStub('a'), rowStub('b')]
    client.sections.push(s1, s2)
    client.rows.push(ra, rb)
    client.setJobs({ rows: { a: [{ id: 'bash-1', kind: 'bash', owner: 'a', status: 'running' }] } })
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '组头运行点')
    assert.ok(ra.hasAttribute(pure.rowFlag), '回合结束后仅后台任务仍标记会话行')
    assert.equal(rb.hasAttribute(pure.rowFlag), false)
    client.setJobs({ rows: { a: [{ id: 'bash-1', kind: 'bash', owner: 'a', status: 'completed' }] } })
    client.emitJobs()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '组头任务结束撤标')
    assert.equal(ra.hasAttribute(pure.rowFlag), false, '会话行任务结束撤标')
  })
})

test('Given 子代理后台任务且子代理行也出现在 DOM, When 扫描, Then 只标根会话行,子代理不单独标记', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['root'], byId: {
      root: ROW('root', { running: false }),
      child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
    } })
    client.setJobs({ rows: { child: [{ owner: 'child', status: 'running' }] } })
    client.setWorkspaces({ items: [WS('w1', ['root'])], archivedSessionIds: [] })
    client.sections.push(sectionStub())
    const [rootRow, childRow] = [rowStub('root'), rowStub('child')]
    client.rows.push(rootRow, childRow)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(rootRow.hasAttribute(pure.rowFlag), '子代理后台任务归到根会话行')
    assert.equal(childRow.hasAttribute(pure.rowFlag), false, '子代理会话不单独标记')
  })
})

test('Given 主会话回合运行且子代理保留后台任务, When 回合结束, Then 组头全程亮而行点仅在回合结束后出现', async () => {
  // 根会话与子代理同属一行:任一 Agent 运行即让位原生状态点,不能因兄弟会话的后台任务叠点
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['root'], byId: {
      root: ROW('root', { running: true }),
      child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
    } })
    client.setJobs({ rows: { child: [{ owner: 'child', status: 'running' }] } })
    client.setWorkspaces({ items: [WS('w1', ['root'])], archivedSessionIds: [] })
    const section = sectionStub()
    const rootRow = rowStub('root')
    client.sections.push(section)
    client.rows.push(rootRow)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(section.hasAttribute(pure.runningFlag), '主会话回合运行中组头亮')
    assert.equal(rootRow.hasAttribute(pure.rowFlag), false, '根会话 Agent 运行中不叠行点')
    client.setSessions({ ids: ['root'], byId: {
      root: ROW('root', { running: false }),
      child: ROW('child', { origin: 'subagent', parentId: 'root', running: false }),
    } })
    client.emitSessions()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(section.hasAttribute(pure.runningFlag), '回合结束后组头仍亮')
    assert.ok(rootRow.hasAttribute(pure.rowFlag), '回合结束、子代理后台任务独活时行点出现')
  })
})

test('Given 会话行未渲染(折叠/懒加载), When 行后置出现或宿主重建, Then 静默跳过并在同一扫描窗口补齐', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.sections.push(sectionStub(), sectionStub())
    client.rows.push(rowStub('b'))
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(client.rows.length, 1, '未渲染的行不会被凭空创建')
    const appear = rowStub('a')
    client.rows.push(appear)
    client.mutate()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(appear.hasAttribute(pure.rowFlag), '行出现后按扫描窗口补齐运行点')
    // 宿主重渲染重建行:旧节点脱离文档且不带标记,新节点由重扫补齐
    const rebuilt = rowStub('a')
    appear.removeAttribute(pure.rowFlag)
    client.rows[client.rows.indexOf(appear)] = rebuilt
    client.mutate()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(rebuilt.hasAttribute(pure.rowFlag), '重建行同一帧补齐运行点')
    assert.equal(appear.hasAttribute(pure.rowFlag), false, '已脱离文档的旧行不再被写入')
  })
})

test('Given 同一会话 id 出现重复行(身份歧义), When 扫描, Then 全部不标(宁缺不误)', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.sections.push(sectionStub(), sectionStub())
    const [first, second] = [rowStub('a'), rowStub('a')]
    client.rows.push(first, second)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(first.hasAttribute(pure.rowFlag), false, '重复身份不标首行')
    assert.equal(second.hasAttribute(pure.rowFlag), false, '重复身份不标次行')
  })
})

test('Given 行运行点与通知高亮同在一行, When 扫描, Then 运行点属性与 tn-sess-hl 类共存互不清除', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.sections.push(sectionStub(), sectionStub())
    const row = rowStub('a')
    row.className = 'tn-sess-hl tn-sess-hl--completed'
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(row.hasAttribute(pure.rowFlag), '运行点照常挂载')
    assert.equal(row.className, 'tn-sess-hl tn-sess-hl--completed', '运行点不碰通知高亮类')
  })
})

test('Given 归档根会话或离开工作区分组, When 重新扫描, Then 会话行运行点清除', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['a', 'b'], byId: { a: ROW('a', { running: false }), b: ROW('b', { running: false }) } })
    client.setJobs({ rows: { a: [{ owner: 'a', status: 'running' }] } })
    client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: [] })
    const [ra, rb] = [rowStub('a'), rowStub('b')]
    client.sections.push(sectionStub(), sectionStub())
    client.rows.push(ra, rb)
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(ra.hasAttribute(pure.rowFlag), '前置:运行会话行已标记')
    client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: ['a'], phase: 'ready' })
    client.emitWorkspaces()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(ra.hasAttribute(pure.rowFlag), false, '归档后清除行运行点')
    // 离开工作区分组:无组容器(单列表/搜索态)整体放弃并清除
    client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])], archivedSessionIds: [] })
    client.setSessions({ ids: ['a', 'b'], byId: { a: ROW('a', { running: false }), b: ROW('b', { running: false }) } })
    client.setJobs({ rows: { a: [{ owner: 'a', status: 'running' }] } })
    client.emitWorkspaces()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(ra.hasAttribute(pure.rowFlag), '前置:归档解除后恢复标记')
    client.sections.length = 0
    client.emitSessions()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(ra.hasAttribute(pure.rowFlag), false, '无组容器时清除行运行点')
    cleanup()
  })
})

test('Given 开关关闭, When 扫描, Then 会话行运行点与组头一起不标记', async () => {
  await withFetch({ folderRunningEnabled: false }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.sections.push(sectionStub(), sectionStub())
    const row = rowStub('a')
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(row.hasAttribute(pure.rowFlag), false, '跟随 folderRunningEnabled 关闭')
  })
})

test('Given 仅关闭会话行运行点, When 扫描, Then 组头照常标记而会话行不标', async () => {
  await withFetch({ folderRunningEnabled: true, folderRowRunningEnabled: false }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    const row = rowStub('a')
    client.sections.push(s1, s2)
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '组头标记不受行开关影响')
    assert.equal(s2.hasAttribute(pure.runningFlag), false)
    assert.equal(row.hasAttribute(pure.rowFlag), false, '行开关关闭时不标记会话行')
  })
})

test('Given 行开关为开但工作区运行标记关闭, When 扫描, Then 组头与会话行都不标(总开关优先)', async () => {
  await withFetch({ folderRunningEnabled: false, folderRowRunningEnabled: true }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1] = [sectionStub()]
    const row = rowStub('a')
    client.sections.push(s1, sectionStub())
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '总开关关闭时组头不标')
    assert.equal(row.hasAttribute(pure.rowFlag), false, '总开关关闭时行点不标')
  })
})

test('Given 配置拉取失败, When 扫描, Then 组头与会话行都按启用兜底标记', async () => {
  await withFetch(async (path) => {
    if (String(path).indexOf('/api/turn-notify/projection') === 0) return new Promise(() => {})
    throw new Error('network down')
  }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    const row = rowStub('a')
    client.sections.push(s1, s2)
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '拉取失败时行开关按启用兜底')
    assert.ok(row.hasAttribute(pure.rowFlag), '行内运行点同样按启用兜底')
  })
})

test('Given 两工作区组容器与快照同序, When 扫描, Then 运行中工作区组容器带标记', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    client.sections.push(s1, s2)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '运行中工作区组容器应带标记')
    assert.equal(s2.hasAttribute(pure.runningFlag), false, '空闲工作区组容器不带标记')
  })
})

test('Given 末位未分组桶存在, When 扫描, Then 组容器数 = 工作区数+1 且游离运行中落末位', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    client.setSessions({
      ids: ['a', 'b', 'stray'],
      byId: { a: ROW('a', { running: true }), b: ROW('b', { running: false }), stray: ROW('stray', { running: true }) },
    })
    const [s1, s2, s3] = [sectionStub(), sectionStub(), sectionStub()]
    client.sections.push(s1, s2, s3)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '首工作区(运行中)带标记')
    assert.equal(s2.hasAttribute(pure.runningFlag), false, '次工作区(空闲)不带标记')
    assert.ok(s3.hasAttribute(pure.runningFlag), '末位未分组桶(游离运行中)带标记')
  })
})

test('Given 组容器数与不变量漂移(单列表/搜索态/结构变更), When 扫描, Then 清除全部标记不误标', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    const row = rowStub('a')
    client.sections.push(s1, s2)
    client.rows.push(row)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '前置:正常对位时首组带标记')
    assert.ok(row.hasAttribute(pure.rowFlag), '前置:正常对位时会话行带标记')
    // 漂移:两工作区只剩一个组容器(或多余两个)均不匹配不变量
    client.sections.length = 0
    client.sections.push(s1)
    client.emitSessions()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '数量漂移后标记被清除')
    assert.equal(row.hasAttribute(pure.rowFlag), false, '数量漂移后行标记一并清除')
  })
})

test('Given 开关关闭(拉取返回 folderRunningEnabled:false), When 扫描, Then 不标记且既有标记清除', async () => {
  await withFetch({ folderRunningEnabled: false }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const s1 = sectionStub()
    client.sections.push(s1)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '停用后不新增标记')
  })
})

test('Given 开关拉取失败, When 扫描, Then 按启用兜底照常标记', async () => {
  await withFetch(async (path) => {
    if (String(path).indexOf('/api/turn-notify/projection') === 0) return new Promise(() => {})
    throw new Error('network down')
  }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    client.sections.push(s1, s2)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '拉取失败按启用兜底(默认启用)')
    assert.equal(s2.hasAttribute(pure.runningFlag), false, '兜底不改变运行态判定')
  })
})

test('Given 运行态变化经服务订阅到达(折叠组无 DOM 变更), When 快照更新, Then 标记跟随', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    client.sections.push(s1, s2)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '前置:首工作区运行中')
    // 唯一运行会话转入另一工作区(模拟会话被归档/挂到他处后的快照差)
    client.setSessions({
      ids: ['a', 'b'],
      byId: { a: ROW('a', { running: false }), b: ROW('b', { running: true }) },
    })
    client.setJobs({ rows: {} })
    client.emitSessions()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '原运行工作区标记消除')
    assert.ok(s2.hasAttribute(pure.runningFlag), '新运行工作区获得标记')
  })
})

test('Given effect 卸载, When 清理执行, Then 标记移除且资源退订', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const [s1, s2] = [sectionStub(), sectionStub()]
    const row = rowStub('a')
    client.sections.push(s1, s2)
    client.rows.push(row)
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '前置:标记已应用')
    assert.ok(row.hasAttribute(pure.rowFlag), '前置:行标记已应用')
    cleanup()
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '卸载清除运行中工作区的标记')
    assert.equal(s2.hasAttribute(pure.runningFlag), false, '卸载不残留其他标记')
    assert.equal(row.hasAttribute(pure.rowFlag), false, '卸载清除会话行运行点')
  })
})

test('Given 无工作区且游离会话运行, When 扫描, Then 末位未分组桶正确标记', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['stray'], byId: { stray: ROW('stray', { running: true }) } })
    client.setWorkspaces({ items: [], archivedSessionIds: [] })
    const s1 = sectionStub()
    client.sections.push(s1)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '零工作区时组容器数 1 = 工作区数 0 + 1,末位按未分组桶标记')
  })
})

test('Given 组容器数多于不变量上界, When 扫描, Then 清除全部标记不误标', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    baseSnapshots(client)
    // 数量漂移「变多」:两工作区出现四个组容器(> 工作区数+1)
    const sections = [sectionStub(), sectionStub(), sectionStub(), sectionStub()]
    client.sections.push(...sections)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    for (const [index, section] of sections.entries()) {
      assert.equal(section.hasAttribute(pure.runningFlag), false, '容器 ' + index + ' 数量漂移时不带标记')
    }
  })
})

test('Given 拉取未完成即卸载, When 后续拉取完成并触发调度, Then 标记不复活', async () => {
  // 拉取挂起(永不resolve),标记先经拉取完成前的唯一路径产生:
  // 未决期 scan 仅清除,故先注入「已启用 + 已标记」状态再卸载
  let release
  await withFetch((path) => {
    if (String(path).indexOf('/api/turn-notify/projection') === 0) return new Promise(() => {})
    return new Promise((resolve) => { release = resolve })
  }, async () => {
    const client = loadClient()
    baseSnapshots(client)
    const s1 = sectionStub()
    client.sections.push(s1)
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '拉取未决期间不产生标记')
    // 模拟标记已在(如卸载前最后一次 scan 的残留):卸载后拉取完成不得复活
    s1.setAttribute(pure.runningFlag, '')
    cleanup()
    release({ ok: true, json: async () => ({ folderRunningEnabled: true }) })
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '卸载后拉取完成不复活标记')
  })
})

test('Given 开关停用, When 拉取完成前的首次扫描, Then 不产生标记(未决期仅清除)', async () => {
  // 拉取延迟释放(3 个扫描窗口后返回停用),未决期内的扫描不得标记
  await withFetch((path) => new Promise((resolve) => {
    if (String(path).indexOf('/api/turn-notify/projection') === 0) return
    setTimeout(() => resolve({ ok: true, json: async () => ({ folderRunningEnabled: false }) }), pure.scanDelayMs * 3)
  }), async () => {
    const client = loadClient()
    baseSnapshots(client)
    const s1 = sectionStub()
    client.sections.push(s1)
    client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '拉取未决期首次扫描不标记')
    await sleep(SCAN_SETTLE_MS * 2)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '拉取返回停用后维持无标记')
  })
})

test('Given 非当前折叠组仅有后台任务, When jobs 推送开始/结束, Then 标记实时跟随且名册幂等', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['a', 'b'], byId: {
      a: ROW('a', { running: false }), b: ROW('b', { running: false, retainedBy: { mainView: 1 } }),
      child: ROW('child', { origin: 'subagent', parentId: 'a', running: false }),
    } })
    client.setWorkspaces({ items: [WS('w1', ['a']), WS('w2', ['b'])] })
    const [s1, s2] = [sectionStub(), sectionStub()]
    client.sections.push(s1, s2)
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.deepEqual([...client.watched].sort(), ['a', 'b', 'child'])
    client.setJobs({ rows: { child: [{ owner: 'child', status: 'running' }] } })
    client.emitJobs()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag))
    assert.equal(s2.hasAttribute(pure.runningFlag), false)
    client.setJobs({ rows: { child: [{ owner: 'child', status: 'completed' }] } })
    client.emitJobs()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false)
    client.setStatus(new Map([['child', { running: true }]]))
    client.emitStatus()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '全局子代理状态也独立触发重扫')
    cleanup()
    assert.equal(client.watched.size, 0)
    assert.equal(s1.hasAttribute(pure.runningFlag), false)
    client.emitJobs()
    client.emitStatus()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(client.watched.size, 0, '卸载后不重新持有名册')
    assert.equal(s1.hasAttribute(pure.runningFlag), false)
  })
})

test('Given 主会话归档或离开分组, When 重新扫描, Then 释放整棵子树名册', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['a'], byId: {
      a: ROW('a', { running: false }),
      child: ROW('child', { origin: 'subagent', parentId: 'a', running: false }),
    } })
    client.setWorkspaces({ items: [WS('w1', ['a'])] })
    client.sections.push(sectionStub())
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.deepEqual([...client.watched].sort(), ['a', 'child'])
    client.setWorkspaces({ items: [WS('w1', ['a'])], archivedSessionIds: ['a'], phase: 'ready' })
    client.emitWorkspaces()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(client.watched.size, 0)
    client.setWorkspaces({ items: [WS('w1', ['a'])] })
    client.emitWorkspaces()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(client.watched.size, 2)
    client.sections.length = 0
    client.emitSessions()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(client.watched.size, 0)
    cleanup()
  })
})

test('Given 树模式路径嵌套错序, When 重新扫描, Then 放弃标记并释放名册,平铺序恢复后重新激活', async () => {
  await withFetch(undefined, async () => {
    const client = loadClient()
    client.setSessions({ ids: ['p'], byId: { p: ROW('p', { running: false }) } })
    client.setJobs({ rows: { p: [{ owner: 'p', status: 'running' }] } })
    client.setWorkspaces({ items: [WSP('child', '/proj/sub', []), WSP('parent', '/proj', ['p'])] })
    const s1 = sectionStub()
    const row = rowStub('p')
    client.sections.push(s1, sectionStub())
    client.rows.push(row)
    const cleanup = client.runEffect()
    await sleep(SCAN_SETTLE_MS)
    assert.equal(s1.hasAttribute(pure.runningFlag), false, '树先序错位不误标')
    assert.equal(row.hasAttribute(pure.rowFlag), false, '树先序错位不标会话行')
    assert.equal(client.watched.size, 0, '树漂移期不持名册')
    s1.removeAttribute(pure.runningFlag)
    client.setWorkspaces({ items: [WSP('parent', '/proj', ['p']), WSP('child', '/proj/sub', [])] })
    client.emitWorkspaces()
    await sleep(SCAN_SETTLE_MS)
    assert.ok(s1.hasAttribute(pure.runningFlag), '平铺序恢复后照常标记')
    assert.ok(row.hasAttribute(pure.rowFlag), '平铺序恢复后会话行照常标记')
    assert.deepEqual([...client.watched], ['p'])
    cleanup()
    assert.equal(client.watched.size, 0)
  })
})

// ── 源码契约:CSS 规则、面板开关挂载、选择器与标记属性 ──

test('源码契约:运行点与图标着色规则、官方组容器锚点、面板开关挂载齐备', () => {
  assert.ok(CLIENT_SRC.includes("ctx.inject(['jobs', 'uiSession.sessionStatus']"), '文件夹运行标记须点分注入 sessionStatus 独立服务')
  assert.ok(!CLIENT_SRC.includes(".get('uiSession').sessionStatus"), 'uiSession 实例不提供 sessionStatus 属性,不得从实例上取')
  assert.ok(CLIENT_SRC.includes('div[class$="_groupSection"][data-tn-folder-running]'), '缺组容器标记 CSS 锚点')
  assert.ok(CLIENT_SRC.includes('var(--dsw-static-deepseek-450)'), '运行点色源应为官方 ongoing 实际色值(--dsh-state-ongoing 仅存在于官方状态点组件局部,组容器读不到)')
  assert.ok(!CLIENT_SRC.includes('--tn-fold-running-color: var(--dsh-state-ongoing'), '死变量引用:组容器上下文读不到 --dsh-state-ongoing,恒走回退源,不得引入永不生效的引用')
  assert.ok(CLIENT_SRC.includes('[class$="_folderActive"]'), '图标着色应让位官方 folderActive 态')
  assert.ok(CLIENT_SRC.includes('animation:tn-fold-running-pulse 1.2s ease-in-out 2'), '运行点仅新挂时有限次提示')
  assert.ok(!CLIENT_SRC.includes('tn-fold-running-pulse 1.2s ease-in-out infinite'), '运行点不得使用无限动画')
  assert.ok(CLIENT_SRC.includes('prefers-reduced-motion'), '动画应尊重减少动态偏好')
  assert.ok(CLIENT_SRC.includes('.tn-sess-hl { background-color:color-mix('), '会话行高亮应为静态着色')
  assert.ok(CLIENT_SRC.includes('animation:tn-sess-pulse 1.6s ease-in-out 2'), '会话行高亮仅新挂时有限次提示')
  assert.ok(!CLIENT_SRC.includes('tn-sess-pulse 1.6s ease-in-out infinite'), '会话行高亮不得使用无限动画')
  assert.ok(CLIENT_SRC.includes("const FOLD_ROW_RUNNING_FLAG = 'data-tn-row-running'"), '缺会话行运行点标记属性')
  assert.ok(CLIENT_SRC.includes('[data-row-key^="session:"][data-tn-row-running]'), '缺会话行运行点 CSS 锚点(按官方行身份)')
  assert.ok(CLIENT_SRC.includes('--tn-row-running-color:var(--dsw-static-deepseek-450)'), '行运行点应与组头同色')
  // 绝对定位原点=行 padding box(行左缘内缩 paint-inset);点右缘贴 16px 槽位右缘,
  // 与标题间距=label-gap。公式须同时扣除 paint-inset,否则点向标题偏移 3px。
  assert.ok(CLIENT_SRC.includes('inset-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset) + 11px + var(--dsh-workspace-indent, 0px))'), '行运行点应按宿主 padding/paint-inset/树缩进变量对齐标题左侧,不得回到行左缘外或漏算透明边框')
  assert.ok(!CLIENT_SRC.includes('tn-row-running-pulse'), '行运行点应复用组头动画语义,不另造一套')
  assert.ok(CLIENT_SRC.includes('_dropBefore') && CLIENT_SRC.includes('_dropAfter'), '行运行点应让位宿主拖拽落位线')
  assert.ok(CLIENT_SRC.includes('toggleFolderRunning'), '面板缺运行标记开关处理函数')
  assert.ok(CLIENT_SRC.includes('title: FOLD_SWITCH_TITLE'), '开关行缺悬停说明挂载')
  assert.ok(CLIENT_SRC.includes('const FOLD_SWITCH_TITLE'), '缺悬停说明常量')
  // 会话行运行点独立开关:面板控件、处理函数与配置读写字段齐备
  assert.ok(CLIENT_SRC.includes("'aria-label': '会话行运行点'"), '面板缺会话行运行点开关控件')
  assert.ok(CLIENT_SRC.includes('const FOLD_ROW_SWITCH_TITLE'), '缺会话行运行点悬停说明常量')
  assert.ok(CLIENT_SRC.includes('toggleFolderRowRunning'), '面板缺会话行运行点开关处理函数')
  assert.ok(CLIENT_SRC.includes('folderRowRunningEnabled'), '缺会话行运行点共享配置字段读写')
  assert.ok(CLIENT_SRC.includes('config.folderRunningEnabled === false'), '总开关关闭时应禁用行点开关')
  assert.ok(CLIENT_SRC.includes('rowEnabled === true'), '扫描应按行点开关分支撤标')
  // 开关经既有 config 路由读写:不新增路由,host 与 client 字面量一致
  assert.ok(!CLIENT_SRC.includes("'/api/turn-notify/folder-running"), '运行标记开关不得另开路由(经 config 路由读写)')
})
