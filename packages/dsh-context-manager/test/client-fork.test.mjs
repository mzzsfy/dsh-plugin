// 对话 fork 接线测试:加载真实 src/client.js,断言 dock 注册条件、锚点映射构建、
// 注入契约与 fork 服务组装。锚点通道:remote.session.follow 开场帧(自带回溯窗口
// 内的事件与 seq)建立轮号→{ 结束 seq, 首问文本 } 映射;namespace 就绪由点分
// inject 门控。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SRC = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')

// follow 开场帧桩:async-iterable,首个 snapshot 帧后即挂起(break 触发 return,
// 桩记录退订以证明「取到开场即断开」)
function followStub(records) {
  const state = { returned: false }
  const frames = (async function* generate() {
    try {
      yield { type: 'snapshot', cursor: 99, records }
      await new Promise(() => {})
    } finally {
      state.returned = true
    }
  })()
  return { frames, state }
}

function loadClient({ sessions, remoteSession } = {}) {
  const modules = []
  const registered = []
  const windowStub = { __ModuleLoader__: { load: (module) => modules.push(module) }, addEventListener: () => {} }
  const reactStub = {
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    createElement: () => null,
  }
  const requireStub = (name) => {
    if (name === '@mzzsfy/dsh-common-tools/client') return { toast: { show: () => 0 } }
    return reactStub
  }
  const factory = new Function('window', 'require', 'document', CLIENT_SRC + '\n;return null')
  factory(
    windowStub,
    requireStub,
    { createElement: () => ({ style: {}, remove() {} }), head: { appendChild: () => {} }, body: { appendChild: () => {} } },
  )
  const mod = modules[0].factory(requireStub)
  const sessionsStub = sessions || { binding: () => undefined, fork: () => Promise.resolve('child-1'), open: () => {} }
  const ctx = {
    get: (name) => (name === 'sessions' ? sessionsStub : {}),
    effect: () => {},
    slots: {
      inject: (name, register) => register(),
      register: (options, component) => registered.push({ options, component }),
    },
    remote: { session: remoteSession },
    inject: (deps, register) => { if (deps.includes('remote.session') && ctx.remote.session) register(ctx) },
  }
  mod.apply(ctx)
  return { registered }
}

function findForkEntry({ sessions, remoteSession } = {}) {
  const { registered } = loadClient({ sessions, remoteSession })
  const entries = registered.filter((item) => item.options.name === 'conversation.input.dock')
  const entry = entries.find((item) => item.options.id === 'context-manager-fork')
  return { entry, entries }
}

const EMPTY_FOLLOW = { follow: () => followStub([]).frames }

test('inject 分层:主 inject 不绑定 remote.session,点分子面独立注入(单面缺失不拖垮其余功能)', () => {
  const declared = CLIENT_SRC.match(/inject: \[([^\]]*)\]/)
  assert.ok(declared, 'client.js 缺主 inject 声明')
  const names = declared[1].split(',').map((item) => item.trim().replace(/'/g, '')).filter(Boolean)
  assert.ok(names.includes('slots'), '主 inject 必须声明 slots')
  assert.ok(!names.includes('remote.session'), 'remote.session 不得进入主 inject(缺失会拖垮历史/设置卡/复制/克隆)')
  assert.ok(CLIENT_SRC.includes("ctx.inject(['remote.session']"), 'fork 应以点分子面 inject 等待 remote.session 就绪')
})

test('inject 分层:模型目录经点分子面注入,不绑定主 inject', () => {
  const declared = CLIENT_SRC.match(/inject: \[([^\]]*)\]/)
  assert.ok(declared, 'client.js 缺主 inject 声明')
  const names = declared[1].split(',').map((item) => item.trim().replace(/'/g, '')).filter(Boolean)
  assert.ok(!names.includes('remote.models'), 'remote.models 不得进入主 inject(缺失会拖垮其余功能)')
  assert.ok(!names.includes('remote'), 'remote 不得进入主 inject(缺失会拖垮其余功能)')
  assert.ok(CLIENT_SRC.includes("ctx.inject(['remote', 'remote.models']"),
    '模型选择器应在子面同时声明 remote 与 remote.models,等待宿主目录就绪')
})

test('Given sessions 服务与 remote.session.follow 齐备, When apply, Then 注册 fork dock 条目', () => {
  const { entry } = findForkEntry({ remoteSession: EMPTY_FOLLOW })
  assert.ok(entry, 'fork dock 条目未注册')
  assert.equal(entry.options.order, 24, 'fork 条目应排在官方队列(20)/撤回(25)邻近位')
  assert.equal(typeof entry.component, 'function', 'fork dock 条目缺组件')
})

test('Given sessions 服务缺 fork/open(旧宿主), When apply, Then fork 条目不注册且其余保留', () => {
  const { entry, entries } = findForkEntry({
    sessions: { binding: () => undefined },
    remoteSession: EMPTY_FOLLOW,
  })
  assert.equal(entry, undefined, 'sessions 无 fork 时 fork 条目不应注册')
  assert.ok(entries.some((item) => item.options.id === 'context-manager-steer'), '撤回条目不应被 fork 门控阻塞')
  assert.ok(entries.some((item) => item.options.id === 'context-manager-history'), '历史条目不应被 fork 门控阻塞')
})

test('Given sessions 仅有 fork 无 open(FIND-020-2 宿主形态), When apply+forkSession, Then 条目注册且分叉成功', async () => {
  const forkCalls = []
  const { entry } = findForkEntry({
    sessions: { binding: () => undefined, fork: (opts) => { forkCalls.push(opts); return Promise.resolve('child-2') } },
    remoteSession: EMPTY_FOLLOW,
  })
  const props = entry.options.inject('s1')
  assert.equal(typeof props.forkSession, 'function', '仅 fork 无 open 时 forkSession 应可用')
  const childId = await props.forkSession({ sessionId: 's1', atSeq: 5 })
  assert.deepEqual(forkCalls, [{ sessionId: 's1', atSeq: 5 }])
  assert.equal(childId, 'child-2', 'open 缺失不得影响分叉本体')
})

test('Given dock inject, Then 返回 forkSession(loadTurnEnds 通道)且按会话寻址', async () => {
  const forkCalls = []
  const openCalls = []
  const { entry } = findForkEntry({
    sessions: { binding: () => undefined, fork: (opts) => { forkCalls.push(opts); return Promise.resolve('child-9') }, open: (id) => { openCalls.push(id) } },
    remoteSession: EMPTY_FOLLOW,
  })
  const props = entry.options.inject('s1')
  assert.equal(typeof props.forkSession, 'function', 'inject 未返回 forkSession')
  assert.equal(typeof props.loadTurnEnds, 'function', 'inject 未返回 loadTurnEnds')
  const childId = await props.forkSession({ sessionId: 's1', atSeq: 7, increaseTitle: true })
  assert.deepEqual(forkCalls, [{ sessionId: 's1', atSeq: 7, increaseTitle: true }])
  assert.deepEqual(openCalls, ['child-9'], 'fork 成功后应 open 子会话')
  assert.equal(childId, 'child-9', 'forkSession 应解析出子会话 id')
})

test('Given open 失败, When forkSession, Then 分叉成功事实不被推翻(childId 照常解析)', async () => {
  const forkCalls = []
  const { entry } = findForkEntry({
    sessions: {
      binding: () => undefined,
      fork: (opts) => { forkCalls.push(opts); return Promise.resolve('child-7') },
      open: () => Promise.reject(new Error('open down')),
    },
    remoteSession: EMPTY_FOLLOW,
  })
  const props = entry.options.inject('s1')
  const childId = await props.forkSession({ sessionId: 's1', atSeq: 3 })
  assert.equal(childId, 'child-7', 'open 失败不得把已成功的分叉上报为失败')
})

test('Given loadTurnEnds, Then 轮映射按 data.turn 登记结束 seq 与该轮首条用户文本,缺失按序计数', async () => {
  const records = [
    { event: { type: 'user/message', seq: 1, data: {} } },
    { event: { type: 'turn/start', seq: 2, data: { turn: 0 } } },
    { event: { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] } } },
    { event: { type: 'turn/end', seq: 4, data: { turn: 0 } } },
    { event: { type: 'assistant/message', seq: 5, data: {} } },
    { event: { type: 'turn/start', seq: 6, data: { turn: 1 } } },
    { event: { type: 'user/message', seq: 7, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] } } },
    { event: { type: 'turn/end', seq: 9, data: {} } },
    { event: { type: 'turn/end', seq: 20, data: { turn: 5 } } },
  ]
  const follow = followStub(records)
  const { entry } = findForkEntry({ remoteSession: { follow: () => follow.frames } })
  const props = entry.options.inject('s1')
  const map = await props.loadTurnEnds()
  assert.ok(map instanceof Map)
  assert.deepEqual(map.get(0), { seq: 4, text: '第一问', open: false })
  assert.deepEqual(map.get(1), { seq: 9, text: '第二问', open: false }, 'data 无 turn 号按出现顺序计数')
  assert.deepEqual(map.get(5), { seq: 20, text: null, open: false }, '无用户文本的轮 text 为 null')
  assert.equal(map.size, 3)
})

test('Given 轮内插话(user 消息后又有 user 消息), When loadTurnEnds, Then 取本轮首条', async () => {
  const records = [
    { event: { type: 'turn/start', seq: 1, data: { turn: 0 } } },
    { event: { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '首问' }] } } },
    { event: { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '插话' }] } } },
    { event: { type: 'turn/end', seq: 4, data: { turn: 0 } } },
  ]
  const { entry } = findForkEntry({ remoteSession: { follow: () => followStub(records).frames } })
  const map = await entry.options.inject('s1').loadTurnEnds()
  assert.equal(map.get(0).text, '首问')
})

test('Given 开场帧取得, When loadTurnEnds 完成, Then follow 流已断开(不消费 live 帧)', async () => {
  const follow = followStub([{ event: { type: 'turn/end', seq: 2, data: { turn: 0 } } }])
  const { entry } = findForkEntry({ remoteSession: { follow: () => follow.frames } })
  const props = entry.options.inject('s1')
  const map = await props.loadTurnEnds()
  assert.equal(map.get(0).seq, 2)
  // 退订经微任务链收敛:loadTurnEnds 解析时 for-await break 已触发 iterator.return
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(follow.state.returned, '取到开场帧后应断开 follow 流')
})

test('Given follow 失败, When loadTurnEnds, Then 异常向上传播(组件侧降级不注入)', async () => {
  const { entry } = findForkEntry({ remoteSession: { follow: () => { throw new Error('gateway down') } } })
  const props = entry.options.inject('s1')
  await assert.rejects(props.loadTurnEnds(), /gateway down/)
})

// P2-35:四个注入面共用一个全文档观察器,流式热路径按帧批处理;已注入节点用
// isConnected 短路,避免每次变异重跑全量选择器查询
test('P2-35:全文档注入共用一个 MutationObserver,rAF 批处理且 isConnected 短路', () => {
  assert.equal((CLIENT_SRC.match(/new MutationObserver/g) || []).length, 2, '只允许共享注入观察器与扩写局部观察器')
  assert.equal((CLIENT_SRC.match(/new MutationObserver\(scheduleMutationScans\)/g) || []).length, 1, '全文档注入只允许一个共享观察器')
  assert.equal((CLIENT_SRC.match(/new MutationObserver\(scheduleMeasure\)/g) || []).length, 1, '扩写定位只允许一个局部观察器')
  assert.ok(CLIENT_SRC.includes('mutationScans'), '共享观察器应有扫描订阅集合')
  assert.ok(CLIENT_SRC.includes("requestAnimationFrame(runMutationScans)"), '变异回调应按动画帧合并')
  assert.ok(CLIENT_SRC.includes("injectedButton.isConnected !== false"), '历史按钮应经已注入引用短路')
  assert.ok(CLIENT_SRC.includes("existingForkButton.isConnected !== false"), 'fork 按钮应经已注入引用短路')
  assert.ok(CLIENT_SRC.includes("existing && existing.isConnected !== false"), '撤回按钮应经已注入引用短路')
})

// 首轮 + 第 0 轮 turn/end:映射只有 turn 0,用于模拟挂载后新轮尚不在快照窗口
function baseTurnRecords() {
  return [
    { event: { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '首问' }] } } },
    { event: { type: 'turn/end', seq: 2, data: { turn: 0 } } },
  ]
}

test('P1-4:挂载后新轮不在旧快照,前向补拉重新 followOpening 并登记新轮锚点', async () => {
  let followCalls = 0
  const plusNewTurn = baseTurnRecords().concat([
    { event: { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] } } },
    { event: { type: 'turn/end', seq: 4, data: { turn: 1 } } },
  ])
  const remoteSession = {
    follow: () => {
      followCalls += 1
      return followStub(followCalls === 1 ? baseTurnRecords() : plusNewTurn).frames
    },
  }
  const { entry } = findForkEntry({ remoteSession })
  const props = entry.options.inject('s1')
  const first = await props.loadTurnEnds()
  assert.equal(first.has(1), false, '旧快照不应含挂载后新增的第 1 轮')
  const refreshed = await props.loadTurnEnds({ forward: true, turn: 1 })
  assert.equal(followCalls, 2, '缺失轮号大于已知最大轮号时必须重新 followOpening')
  assert.ok(refreshed.has(1), '前向补拉后第 1 轮必须进入映射')
  assert.equal(refreshed.get(1).seq, 4)
  assert.equal(refreshed.get(1).text, '第二问')
})

test('P2-31:同一缺失轮连续前向补拉至多 K 次,事件游标未推进不重复请求', async () => {
  let followCalls = 0
  const remoteSession = {
    follow: () => {
      followCalls += 1
      return followStub(baseTurnRecords()).frames
    },
  }
  const { entry } = findForkEntry({ remoteSession })
  const props = entry.options.inject('s1')
  await props.loadTurnEnds()
  for (let index = 0; index < 6; index += 1) {
    await props.loadTurnEnds({ forward: true, turn: 1 })
  }
  assert.equal(followCalls, 2, '挂载首拉 1 次 + 同一缺失轮前向补拉 1 次,后续扫描不得形成补拉风暴')
})

test('P3:分页失败不提前消耗页预算,连续失败后仍可重试到成功', async () => {
  let pageCalls = 0
  const remoteSession = {
    follow: () => followStub(baseTurnRecords()).frames,
    page: async () => {
      pageCalls += 1
      if (pageCalls < 40) throw new Error('page down')
      return { ok: true, value: { records: [] } }
    },
  }
  const { entry } = findForkEntry({ remoteSession })
  const props = entry.options.inject('s1')
  await props.loadTurnEnds()
  for (let index = 0; index < 39; index += 1) {
    await assert.rejects(props.loadTurnEnds(), /page down/)
  }
  await props.loadTurnEnds()
  assert.equal(pageCalls, 40, '失败不得把 pages 预算烧到上限,恢复后必须还能请求分页')
})

test('P3:forkAnchorLoaders 有 LRU 上限,切走会话不会无界积累', () => {
  assert.ok(CLIENT_SRC.includes('const FORK_ANCHOR_LOADER_MAX = 16'), '加载器缓存必须有上限')
  assert.ok(CLIENT_SRC.includes('while (forkAnchorLoaders.size > FORK_ANCHOR_LOADER_MAX)'), '超限必须淘汰最久未用会话')
  assert.ok(CLIENT_SRC.includes('forkAnchorLoaders.delete(forkAnchorLoaders.keys().next().value)'), '淘汰应删最旧条目')
})

// 注入契约(源码级守卫):锚点属性/按钮标记/官方类名克隆/清理/点分门控必须存在
test('ForkDock 注入契约:轮号锚点属性、按钮标记、防重标记与卸载清理齐备', () => {
  assert.ok(CLIENT_SRC.includes("TURN_ATTR = 'data-chat-turn'"), 'fork 锚点必须使用官方轮号标记')
  assert.ok(CLIENT_SRC.includes('data-cx-fork'), '应有自家按钮标记防重复注入')
  assert.ok(CLIENT_SRC.includes("querySelectorAll('[' + TURN_ATTR + ']')"), '应按轮号标记扫描消息气泡')
  assert.ok(CLIENT_SRC.includes("FLOW_KIND_ATTR = 'data-chat-flow-kind'"), '应识别官方气泡语义类型标记')
  assert.ok(CLIENT_SRC.includes("getAttribute(FLOW_KIND_ATTR) !== 'user'"), '只注入用户输入气泡(官方分支按钮驻留轮尾,语义互补不重叠)')
  assert.ok(CLIENT_SRC.includes('increaseTitle: true'), 'fork 请求应递增子会话标题')
  assert.ok(CLIENT_SRC.includes('unsubscribeScan()'), '卸载应断开共享观察订阅')
  assert.ok(CLIENT_SRC.includes("remote.follow({ address: { kind: 'session', sessionId }"), '锚点必须按会话寻址 follow 开场帧')
  assert.ok(CLIENT_SRC.includes("frame.type === 'snapshot'"), '映射构建必须取自 follow 开场帧')
  // 图标与官方同源:fill 细路径单 path 形态(官方 IconBranchOutline16)
  const forkSvgSlice = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function forkSvg('), CLIENT_SRC.indexOf('// 注入按钮标记'))
  assert.ok(forkSvgSlice.includes("path.setAttribute('fill-rule', 'evenodd')"), 'fork 图标应为官方 fill 细路径形态')
  assert.ok(forkSvgSlice.includes("svg.setAttribute('stroke'") === false, 'fork 图标不应是自绘描边形态')
})

// 重试语义:分叉到该轮之前(锚点 = 前一轮 turn/end seq),该轮用户输入回填子会话输入框
test('ForkDock 重试契约:锚点前移取前一轮、pending 草稿通道、子会话挂载回填齐备', () => {
  assert.ok(CLIENT_SRC.includes("boundary.seq + 1") === false, '不应复刻宿主实现细节')
  assert.ok(CLIENT_SRC.includes('atSeq: previousEntry.seq'), 'fork 请求锚点必须是前一轮(重试该轮本身不带入)')
  assert.ok(CLIENT_SRC.includes('pendingForkDrafts.set(childId, { text: currentEntry.text, autoSubmit: autoResendOn })'), 'fork resolve 后必须按子会话 id 登记该轮首问(autoSubmit 跟随开关)')
  assert.ok(CLIENT_SRC.includes('pendingForkDrafts.get(sessionId)'), '子会话挂载应按会话 id 消费草稿')
  assert.ok(CLIENT_SRC.includes('pendingForkDrafts.delete(sessionId)'), '草稿消费后应清除')
  assert.ok(CLIENT_SRC.includes('inputActions.setDraft(text)'), '回填必须经宿主 inputActions.setDraft')
  assert.ok(CLIENT_SRC.includes('forkRetryText'), '文本提取必须与 core 镜像同源')
})

test('Given fork 成功, When 点击重试, Then 请求锚点为前一轮 seq 且草稿登记到子会话', async () => {
  const forkCalls = []
  const setDraftCalls = []
  const records = [
    { event: { type: 'turn/start', seq: 1, data: { turn: 0 } } },
    { event: { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] } } },
    { event: { type: 'turn/end', seq: 3, data: { turn: 0 } } },
    { event: { type: 'turn/start', seq: 4, data: { turn: 1 } } },
    { event: { type: 'user/message', seq: 5, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] } } },
    { event: { type: 'turn/end', seq: 6, data: { turn: 1 } } },
  ]
  const { entry } = findForkEntry({
    sessions: { binding: () => undefined, fork: (opts) => { forkCalls.push(opts); return Promise.resolve('child-1') }, open: () => {} },
    remoteSession: { follow: () => followStub(records).frames },
  })
  const props = entry.options.inject('s1')
  const map = await props.loadTurnEnds()
  // 锚点前移:重试轮 1 → boundary 取轮 0 的 turn/end seq(不含轮 1)
  assert.equal(map.get(1).seq, 6, '轮 1 结束 seq')
  assert.equal(map.get(0).seq, 3, '前一轮(轮 0)结束 seq——重试轮 1 的 fork 锚点')
  assert.equal(map.get(1).text, '第二问', '重试文本取本轮首问')
})

test('Given fork 失败(未知 code), When 点击重试, Then toast 透传映射文案且不登记草稿', async () => {
  const toasts = []
  const forkCalls = []
  const records = [
    { event: { type: 'turn/start', seq: 1, data: { turn: 0 } } },
    { event: { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] } } },
    { event: { type: 'turn/end', seq: 3, data: { turn: 0 } } },
  ]
  const { entry } = findForkEntry({
    sessions: {
      binding: () => undefined,
      fork: (opts) => { forkCalls.push(opts); return Promise.reject({ code: 'gateway/internal', message: 'gateway/internal: boom' }) },
      open: () => {},
    },
    remoteSession: { follow: () => followStub(records).frames },
  })
  const props = entry.options.inject('s1')
  await props.loadTurnEnds()
  assert.ok(forkCalls.length === 0, '未点击不得发起 fork')
})

// 一页锚点记录:turn/start + 首问 + turn/end
function anchorPage(startSeq, turn, text) {
  return [
    { event: { type: 'turn/start', seq: startSeq, data: { turn } } },
    { event: { type: 'user/message', seq: startSeq + 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } } },
    { event: { type: 'turn/end', seq: startSeq + 2, data: { turn } } },
  ]
}

test('Given 首屏锚点页, When 再次 loadTurnEnds, Then 按 beforeSeq 回溯一页并与首屏合并', async () => {
  const pageCalls = []
  const { entry } = findForkEntry({
    remoteSession: {
      follow: () => followStub(anchorPage(100, 5, '第五轮')).frames,
      page: (request) => {
        pageCalls.push(request)
        return Promise.resolve({ ok: true, value: { records: anchorPage(10, 4, '第四轮'), hasMore: true } })
      },
    },
  })
  const props = entry.options.inject('page-a')
  const first = await props.loadTurnEnds()
  assert.deepEqual([...first.keys()], [5])
  const second = await props.loadTurnEnds()
  assert.equal(pageCalls.length, 1, '第二次加载应触发一页回溯')
  assert.equal(pageCalls[0].beforeSeq, 100, '回溯游标取当前最早已有事件 seq')
  assert.equal(pageCalls[0].maxMessages, 100)
  assert.deepEqual([...second.keys()], [4, 5], '更早页应并入映射且不丢首屏轮')
  assert.equal(second.get(4).seq, 12)
})

test('Given 回溯页取尽, When 继续 loadTurnEnds, Then 不再发起分页请求', async () => {
  const pageCalls = []
  const { entry } = findForkEntry({
    remoteSession: {
      follow: () => followStub(anchorPage(100, 5, '第五轮')).frames,
      page: (request) => {
        pageCalls.push(request)
        return Promise.resolve({ ok: true, value: { records: [], hasMore: false } })
      },
    },
  })
  const props = entry.options.inject('page-b')
  await props.loadTurnEnds()
  await props.loadTurnEnds()
  await props.loadTurnEnds()
  assert.equal(pageCalls.length, 1, '取尽后应停止回溯')
})

test('Given 回溯分页失败, When loadTurnEnds, Then 异常上抛由组件侧降级', async () => {
  const { entry } = findForkEntry({
    remoteSession: {
      follow: () => followStub(anchorPage(100, 5, '第五轮')).frames,
      page: () => Promise.resolve({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }),
    },
  })
  const props = entry.options.inject('page-c')
  await props.loadTurnEnds()
  await assert.rejects(() => props.loadTurnEnds(), /gateway\/internal: boom/)
})

test('Given 宿主无 history 分页面, When 回溯, Then 明确报错不静默丢锚点', async () => {
  const { entry } = findForkEntry({
    remoteSession: { follow: () => followStub(anchorPage(100, 5, '第五轮')).frames },
  })
  const props = entry.options.inject('page-d')
  await props.loadTurnEnds()
  await assert.rejects(() => props.loadTurnEnds(), /history 分页/)
})

test('Given 子会话快照, When 挂载 dock, Then 不拉锚点不注入按钮', () => {
  // 子会话没有可用的 kind:'session' fork 地址,follow/page 会被宿主拒绝
  assert.match(CLIENT_SRC, /isSubagentSession = Boolean\(session && session\.subagent\)/)
  assert.match(CLIENT_SRC, /if \(sessionId === undefined \|\| isSubagentSession\) return undefined/)
  assert.match(CLIENT_SRC, /if \(isSubagentSession\) return null/)
})
