// 列表瘦身的契约:只裁白名单、命中缓存不重建、增删事件失效、任何异常回落到原行为。
// 安全面:包装必须保留调用方 receiver(宿主在 list 内按 invocation 逐项鉴权),
// 缓存只服务 owner/本地调用,非 owner 主体不得命中共享缓存。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installListSlim, KEEP_PROJECTIONS, slimItem } from '../src/list-slim.mjs'

/** 一条带完整投影的列表项。 */
const item = (id, values) => ({ sessionId: id, updatedAt: 1, running: false, agentAvailable: false, blank: false, projections: { kind: 'cached', asOfSeq: 1, values } })

/** 造一个只实现本模块用到表面的上下文(缺服务时不回调,模拟 cordis inject 门控)。 */
function makeContext(list, { withController = true, controller: given, effectError } = {}) {
  const handlers = new Map()
  const disposers = []
  const logs = { info: [], warn: [] }
  const controller = withController ? (given ?? { ctx: {}, list }) : undefined
  const ctx = {
    get: (name) => (name === 'sessionController' ? controller : undefined),
    on: (event, handler) => handlers.set(event, handler),
    logger: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
    },
    inject: (deps, callback) => {
      if (controller === undefined) return
      callback({
        sessionController: controller,
        on: (event, handler) => handlers.set(event, handler),
        effect: (factory) => {
          if (effectError !== undefined) throw effectError
          disposers.push(factory())
        },
      })
    },
  }
  return { ctx, controller, handlers, disposers, logs }
}

const sample = () => [
  item('a', { title: 'A', sessionListMetadata: { blank: false }, contextHeaders: [{ pad: 'x'.repeat(64) }] }),
  item('b', { title: 'B', inbox: { 'next-turn': [], 'next-step': [] } }),
]

/** 模拟宿主 service proxy 的 receiver:invocation 决定 remoteAccess 的判定。 */
const receiverOf = (principal) => ({ ctx: { invocation: principal === undefined ? undefined : { peer: { principal } } } })

test('裁剪只保留白名单里的投影', () => {
  const slim = slimItem(sample()[0], ['title'])
  assert.deepEqual(Object.keys(slim.projections.values), ['title'])
  assert.equal(slim.projections.kind, 'cached')
  assert.equal(slim.sessionId, 'a')
})

test('子会话与分支血缘投影保留在列表 block 中', () => {
  const values = {
    title: '根',
    subagentCatalog: { head: [{ childSessionId: 'child' }] },
    subagentTiming: { child: { startedAt: 1 } },
    subagent: { mode: 'continuable' },
    forkLineage: { parentSessionId: 'p' },
  }
  const slim = slimItem(item('root', values), KEEP_PROJECTIONS)
  assert.deepEqual(Object.keys(slim.projections.values).sort(), Object.keys(values).sort())
})

test('列表行消费的工作目录/预设/团队投影保留,非白名单投影仍被裁掉', () => {
  const values = {
    title: '根',
    workingDirectory: '/workspace/project',
    agentPreset: 'dev',
    agentPresetSelectable: true,
    agentTeam: { members: ['a'] },
    contextHeaders: [{ pad: 'x'.repeat(64) }],
  }
  const slim = slimItem(item('root', values), KEEP_PROJECTIONS)
  assert.deepEqual(Object.keys(slim.projections.values).sort(), [
    'agentPreset', 'agentPresetSelectable', 'agentTeam', 'title', 'workingDirectory',
  ])
  assert.equal(slim.projections.values.contextHeaders, undefined)
})

test('形状不符的条目原样返回', () => {
  const bare = { sessionId: 'c' }
  assert.equal(slimItem(bare, ['title']), bare)
  assert.equal(slimItem({ projections: { values: null } }, ['title']).projections.values, null)
  const array = { projections: { values: ['x'] } }
  assert.equal(slimItem(array, ['title']), array)
})

test('开关关闭时包装保留,但每次调用透传原方法', async () => {
  const original = async () => ({ items: sample() })
  const { ctx, controller } = makeContext(original)
  installListSlim(ctx, { isEnabled: () => false })
  assert.notEqual(controller.list, original)
  const value = await controller.list({}, undefined)
  assert.equal(value.items[0].projections.values.contextHeaders[0].pad.length, 64)
})

// Given 宿主没有 sessionController, When 装载, Then inject 不回调、不接管、不抛错
test('宿主没有 sessionController 时静默等待', () => {
  const { ctx, logs } = makeContext(undefined, { withController: false })
  assert.equal(installListSlim(ctx), true)
  assert.deepEqual(logs.warn, [])
})

// Given 服务在场但没有 list 方法, When 装载, Then 记录原因并放弃
test('controller 缺 list 方法时记录原因', () => {
  const { ctx, logs } = makeContext(undefined, { controller: { ctx: {} } })
  installListSlim(ctx)
  assert.ok(logs.warn.some((message) => message.includes('list 不可用')))
})

test('第二次调用命中缓存,不重建', async () => {
  let built = 0
  const { ctx, controller } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  installListSlim(ctx)
  await controller.list({}, undefined)
  const value = await controller.list({}, undefined)
  assert.equal(built, 1)
  assert.equal(value.items[0].projections.values.contextHeaders, undefined)
})

test('过期后重建', async () => {
  let built = 0
  const { ctx, controller } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  installListSlim(ctx, { ttlMs: 0 })
  await controller.list({}, undefined)
  await controller.list({}, undefined)
  assert.equal(built, 2)
})

test('会话增删让缓存失效', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  installListSlim(ctx)
  await controller.list({}, undefined)
  handlers.get('api-session/added')()
  await controller.list({}, undefined)
  assert.equal(built, 2)
  handlers.get('api-session/removed')()
  await controller.list({}, undefined)
  assert.equal(built, 3)
})

test('并发请求只触发一次重建', async () => {
  let built = 0
  const { ctx, controller } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  installListSlim(ctx)
  await Promise.all([controller.list({}, undefined), controller.list({}, undefined), controller.list({}, undefined)])
  assert.equal(built, 1)
})

test('不同 signal 的并发调用共享一次构建,取消互不影响', async () => {
  let built = 0
  let release
  const { ctx, controller } = makeContext(() => {
    built += 1
    return new Promise((resolve) => {
      release = () => resolve({ items: sample() })
    })
  })
  installListSlim(ctx)
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = controller.list({}, firstController.signal)
  const second = controller.list({}, secondController.signal)
  firstController.abort()
  release()
  const [firstResult, secondResult] = await Promise.allSettled([first, second])
  assert.equal(built, 1)
  assert.equal(firstResult.status, 'rejected')
  assert.equal(secondResult.status, 'fulfilled')
})

test('原方法抛错时错误照旧透传给调用方', async () => {
  const { ctx, controller } = makeContext(async () => {
    throw new Error('宿主故障')
  })
  installListSlim(ctx)
  await assert.rejects(() => controller.list({}, undefined), /宿主故障/)
})

test('响应形状不符时原样透传,不缓存', async () => {
  let built = 0
  const { ctx, controller } = makeContext(async () => {
    built += 1
    return { sessions: sample() }
  })
  installListSlim(ctx)
  const first = await controller.list({}, undefined)
  const second = await controller.list({}, undefined)
  assert.deepEqual(Object.keys(first), ['sessions'])
  assert.equal(built, 2)
  assert.notEqual(second, first)
})

test('把调用方 request 原样交给原方法', async () => {
  const seen = []
  const { ctx, controller } = makeContext(async (request) => {
    seen.push(request)
    return { items: sample() }
  })
  installListSlim(ctx)
  const request = { cursor: 'abc' }
  await controller.list(request, undefined)
  assert.equal(seen[0], request)
})

test('没有真实请求时不定时预热列表', (t) => {
  let built = 0
  const { ctx } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  installListSlim(ctx)
  t.mock.timers.runAll()
  assert.equal(built, 0)
})

test('卸载时恢复原方法', async () => {
  const original = async () => ({ items: sample() })
  const { ctx, controller, disposers } = makeContext(original)
  installListSlim(ctx)
  assert.notEqual(controller.list, original)
  for (const dispose of disposers) dispose()
  assert.equal(controller.list, original)
})

// Given 另一个插件在本插件之后包装了 list, When 本插件卸载, Then 不摘掉后装包装且链上透传
test('卸载不摘掉后装的包装', async () => {
  const original = async () => ({ items: sample() })
  const { ctx, controller, disposers } = makeContext(original)
  installListSlim(ctx)
  const wrapped = controller.list
  const later = async function (request, signal) {
    return wrapped.call(this, request, signal)
  }
  controller.list = later
  for (const dispose of disposers) dispose()
  assert.equal(controller.list, later)
  const value = await controller.list({}, undefined)
  assert.equal(value.items[0].projections.values.contextHeaders[0].pad.length, 64, '卸载后链上的旧包装应透传')
})

// Given 服务代理每次读取 list 都返回新引用(真实 cordis traceable), When 卸载, Then 按包装标记仍恢复原方法
test('服务代理返回新引用时卸载仍恢复原方法', async () => {
  const original = async () => ({ items: sample() })
  let current = original
  const service = {
    ctx: {},
    get list() {
      return new Proxy(current, {})
    },
    set list(value) {
      current = value
    },
  }
  const { ctx, disposers } = makeContext(undefined, { controller: service })
  installListSlim(ctx)
  const installed = current
  assert.notEqual(service.list, installed, '代理每次返回新引用')
  for (const dispose of disposers) dispose()
  assert.notEqual(current, installed, '卸载后不再指向包装')
  const value = await current({})
  assert.equal(value.items[0].projections.values.contextHeaders[0].pad.length, 64, '恢复后透传完整投影')
})

// Given 宿主 effect 注册失败, When 装载, Then 包装与标记回滚,不留下无法卸载的包装
test('effect 注册失败时回滚包装', () => {
  const original = async () => ({ items: sample() })
  const { ctx, controller, logs } = makeContext(original, { effectError: new Error('inactive') })
  installListSlim(ctx)
  assert.equal(controller.list, original)
  assert.equal(controller[Symbol.for('@mzzsfy/dsh-bug-perf/list-slim')], undefined)
  assert.ok(logs.warn.some((message) => message.includes('装载失败')))
})

// Given 第一实例的安装标记不可见, When 第二实例再包装且第一实例卸载, Then 不摘掉第二实例的包装
test('不摘掉其它实例的包装', () => {
  const original = async () => ({ items: sample() })
  const first = makeContext(original)
  installListSlim(first.ctx)
  const firstWrapped = first.controller.list
  delete first.controller[Symbol.for('@mzzsfy/dsh-bug-perf/list-slim')]
  const second = makeContext(undefined, { controller: first.controller })
  installListSlim(second.ctx)
  const secondWrapped = first.controller.list
  assert.notEqual(secondWrapped, firstWrapped)
  for (const dispose of first.disposers) dispose()
  assert.equal(first.controller.list, secondWrapped)
})

// Given 所有调用者都取消, When 最后一个等待者结束, Then 中止共享构建,后续调用可重试
test('所有调用者取消后中止共享构建', async () => {
  let built = 0
  const signals = []
  const original = (request, signal) => {
    built += 1
    signals.push(signal)
    if (built === 1) {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    return Promise.resolve({ items: sample() })
  }
  const { ctx, controller } = makeContext(original)
  installListSlim(ctx)
  const first = new AbortController()
  const second = new AbortController()
  const waitFirst = controller.list({}, first.signal)
  const waitSecond = controller.list({}, second.signal)
  first.abort()
  second.abort()
  await Promise.allSettled([waitFirst, waitSecond])
  assert.equal(signals[0].aborted, true, '所有等待者取消后应中止构建')
  const third = await controller.list({}, undefined)
  assert.equal(built, 2)
  assert.deepEqual(third.items.map((entry) => entry.sessionId), ['a', 'b'])
})

// Given 列表构建在途, When 卸载, Then 中止内部构建
test('卸载中止在途构建', () => {
  let internal
  const original = (request, signal) => {
    internal = signal
    return new Promise(() => {})
  }
  const { ctx, controller, disposers } = makeContext(original)
  installListSlim(ctx)
  void controller.list({}, undefined)
  for (const dispose of disposers) dispose()
  assert.equal(internal.aborted, true)
})

// Given 同一服务重复装载, When 再次 install, Then 不叠加第二层包装
test('重复装载不叠加包装', () => {
  const original = async () => ({ items: sample() })
  const { ctx, controller } = makeContext(original)
  installListSlim(ctx)
  const first = controller.list
  installListSlim(ctx)
  assert.equal(controller.list, first)
})

// Given 宿主 list 按 this.ctx.invocation 过滤, When viewer 主体调用, Then 包装保留 receiver 且只拿到可见项
test('包装保留调用方 receiver,非 owner 由宿主逐项过滤', async () => {
  const original = async function list() {
    const principal = this?.ctx?.invocation?.peer?.principal
    const items = principal?.kind === 'viewer' ? [item('shared', { title: 'S' })] : [item('secret', { title: 'X' }), item('shared', { title: 'S' })]
    return { items }
  }
  const { ctx } = makeContext(original)
  installListSlim(ctx)
  const value = await ctx.get('sessionController').list.call(receiverOf({ kind: 'viewer' }), {}, undefined)
  assert.deepEqual(value.items.map((entry) => entry.sessionId), ['shared'])
})

// Given owner 已把全量列表写入缓存, When viewer 调用, Then 不命中 owner 缓存、仍由宿主过滤
test('非 owner 不命中 owner 缓存', async () => {
  let built = 0
  const original = async function list() {
    built += 1
    const principal = this?.ctx?.invocation?.peer?.principal
    const items = principal?.kind === 'viewer' ? [item('shared', { title: 'S' })] : [item('secret', { title: 'X' }), item('shared', { title: 'S' })]
    return { items }
  }
  const { ctx, controller } = makeContext(original)
  installListSlim(ctx)
  const owner = await controller.list({}, undefined)
  assert.deepEqual(owner.items.map((entry) => entry.sessionId), ['secret', 'shared'])
  const viewer = await controller.list.call(receiverOf({ kind: 'viewer' }), {}, undefined)
  assert.deepEqual(viewer.items.map((entry) => entry.sessionId), ['shared'])
  assert.equal(built, 2, 'viewer 调用必须重新走原方法')
})

// Given 列表构建在途, When 会话增删事件触发且同 signal 再次调用, Then 不复用失效前的构建
test('在途构建遇到失效后新调用重建', async () => {
  let built = 0
  const releases = []
  const original = () => {
    built += 1
    return new Promise((resolve) => {
      releases.push(() => resolve({ items: sample() }))
    })
  }
  const { ctx, controller, handlers } = makeContext(original)
  installListSlim(ctx)
  const signal = new AbortController().signal
  const pending = controller.list({}, signal)
  handlers.get('api-session/removed')()
  const second = controller.list({}, signal)
  assert.equal(built, 2, '失效后的新调用必须重建')
  releases[0]()
  releases[1]()
  await Promise.all([pending, second])
})

// Given 在途构建期间失效, When 旧构建完成, Then 旧结果不写回缓存
test('在途构建遇到失效后不写回旧快照', async () => {
  let built = 0
  const releases = []
  const original = () => {
    built += 1
    return new Promise((resolve) => {
      releases.push(() => resolve({ items: sample() }))
    })
  }
  const { ctx, controller, handlers } = makeContext(original)
  installListSlim(ctx)
  const pending = controller.list({}, undefined)
  handlers.get('api-session/removed')()
  releases[0]()
  await pending
  const second = controller.list({}, undefined)
  assert.equal(built, 2, '失效期间的结果不得作为缓存命中')
  releases[1]()
  await second
})

// Given owner 已缓存一条会话, When 恢复流程重复发送同一条完整 summary, Then 仅替换已有行并重排
test('同一已存在会话的 added 事件单行合并', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: [
      { ...item('b', { title: 'B' }), updatedAt: 8 },
      item('a', { title: '旧标题' }),
    ] }
  })
  installListSlim(ctx)
  await controller.list({}, undefined)
  handlers.get('api-session/added')({
    agentAvailable: true,
    sessionId: 'a',
    updatedAt: 9,
    running: true,
    blank: false,
    projections: { kind: 'sequenced', asOfSeq: 7, values: { title: '新标题', contextHeaders: ['secret'] } },
  })
  const value = await controller.list({}, undefined)
  assert.equal(built, 1)
  assert.deepEqual(value.items.map((entry) => entry.sessionId), ['a', 'b'])
  assert.equal(value.items[0].updatedAt, 9)
  assert.deepEqual(value.items[0].projections, { kind: 'sequenced', asOfSeq: 7, values: { title: '新标题' } })
})

// Given 首次列表构建在途, When 恢复流程重复发送合法 added, Then 仍共享首个构建,不启动并发整表重建
test('在途构建遇到 added 不打掉单飞请求', async () => {
  let built = 0
  let release
  const { ctx, controller, handlers } = makeContext(() => {
    built += 1
    if (built > 1) return Promise.resolve({ items: sample() })
    return new Promise((resolve) => { release = () => resolve({ items: sample() }) })
  })
  installListSlim(ctx)
  const pending = controller.list({}, undefined)
  handlers.get('api-session/added')({
    agentAvailable: true,
    sessionId: 'new',
    updatedAt: 9,
    running: false,
    blank: true,
  })
  const shared = controller.list({}, undefined)
  assert.equal(built, 1)
  release()
  await Promise.all([pending, shared])
  await controller.list({}, undefined)
  assert.equal(built, 2, '新增行未被证明存在于旧列表时,下一次请求才保守重建')
})

test('消费队列只撤回对应行的过期提示,不清空其他行或修改水位', async () => {
  let built = 0
  const lineage = [['child', 'a'], ['grandchild', 'child'], ['orphan', 'missing'], ['cycle1', 'cycle2'], ['cycle2', 'cycle1']]
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: [item('a', {
      title: 'A',
      inbox: { 'next-turn': ['old', 'keep'], 'next-step': [] },
    }), sample()[1], item('archived', { title: '归档' }), ...lineage.map(([sessionId, parentSessionId]) => ({
      ...item(sessionId, { inbox: { 'next-turn': [], 'next-step': [] } }), origin: 'subagent', parentSessionId,
    }))] }
  })
  installListSlim(ctx)
  const first = await controller.list({}, undefined)
  const originalSeq = first.items[0].projections.asOfSeq
  handlers.get('session/event')({ id: 'a' }, {
    type: 'agent/inbox/spliced',
    seq: originalSeq + 1,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: ['new'] },
  })
  const value = await controller.list({}, undefined)
  assert.equal(built, 1)
  assert.deepEqual(value.items[0].projections.values, { title: 'A' })
  assert.deepEqual(first.items[0].projections.values.inbox['next-turn'], ['old', 'keep'])
  assert.equal(value.items.length, 8)
  for (const [index, row] of first.items.entries()) if (index !== 0) assert.equal(value.items[index], row)
  assert.equal(value.items[0].projections.asOfSeq, originalSeq)
})

test('在途重复恢复与队列变更仍只回源一次,不重放 splice', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: [item('a', { inbox: { 'next-turn': ['only'], 'next-step': [] } })] }
  })
  installListSlim(ctx)
  const first = controller.list({})
  for (let i = 0; i < 100; ++i) {
    handlers.get('api-session/added')({ sessionId: 'a', updatedAt: 2, agentAvailable: true, running: false, blank: false,
      projections: { kind: 'sequenced', asOfSeq: 2, values: { inbox: { 'next-turn': ['only'], 'next-step': [] } } } })
    handlers.get('session/event')({ id: 'a' }, { type: 'agent/inbox/spliced', seq: 3 })
  }
  const second = controller.list({})
  assert.equal((await first).items[0].projections.values.inbox, undefined)
  assert.equal((await second).items[0].projections.values.inbox, undefined)
  await controller.list({}, undefined)
  assert.equal(built, 1)
})

test('同名但来源变化、无法确认成员或形状不明时只由宿主重建', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    ++built
    return { items: sample() }
  })
  installListSlim(ctx)
  await controller.list({})
  const summary = { sessionId: 'a', agentAvailable: true, running: false, blank: false, updatedAt: 5 }
  for (const change of [{ ...summary, origin: 'subagent', parentSessionId: 'other' }, { ...summary, sessionId: 'new' }, { sessionId: 'a' }]) {
    handlers.get('api-session/added')(change)
    const value = await controller.list({})
    assert.deepEqual(value.items.map((row) => row.sessionId), ['a', 'b'])
    assert.equal(value.items[0].origin, undefined)
  }
  assert.equal(built, 4)
})

// Given 缓存行带完整投影, When 收到不带 projections 的 added 摘要(宿主 projectionsFor 失败或冷缓存为空), Then 只刷新标量字段、保留原投影
test('不带投影的摘要只刷新标量字段,保留已有投影', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: [
      item('b', { title: 'B' }),
      { ...item('a', { title: '原标题', inbox: { 'next-turn': [], 'next-step': [] } }), updatedAt: 1, cwd: '/repo' },
    ] }
  })
  installListSlim(ctx)
  const first = await controller.list({}, undefined)
  handlers.get('api-session/added')({
    agentAvailable: true,
    sessionId: 'a',
    updatedAt: 9,
    running: true,
    blank: false,
    cwd: '/repo',
  })
  const value = await controller.list({}, undefined)
  assert.equal(built, 1)
  assert.deepEqual(value.items.map((entry) => entry.sessionId), ['a', 'b'], '按新 updatedAt 重排')
  const row = value.items[0]
  assert.deepEqual(
    { updatedAt: row.updatedAt, agentAvailable: row.agentAvailable, running: row.running, blank: row.blank, cwd: row.cwd },
    { updatedAt: 9, agentAvailable: true, running: true, blank: false, cwd: '/repo' },
  )
  assert.deepEqual(row.projections, first.items[1].projections, '原投影(含 title/inbox 与水位)整体保留')
  assert.equal(row.projections.asOfSeq, 1)
})

// Given 列表行是实时切片(kind=sequenced)且水位高于摘要, When 收到带投影的摘要, Then 保留原行不用旧快照覆盖
test('列表行水位高于摘要时保留原行', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: [{ ...item('a', { title: '实时标题' }), projections: { kind: 'sequenced', asOfSeq: 12, values: { title: '实时标题' } } }] }
  })
  installListSlim(ctx)
  const first = await controller.list({}, undefined)
  handlers.get('api-session/added')({
    agentAvailable: false,
    sessionId: 'a',
    updatedAt: 5,
    running: false,
    blank: false,
    projections: { kind: 'sequenced', asOfSeq: 3, values: { title: '过期标题' } },
  })
  const value = await controller.list({}, undefined)
  assert.equal(built, 1)
  assert.equal(value.items[0], first.items[0], '水位更高的行原样保留')
  assert.equal(value.items[0].projections.values.title, '实时标题')
})

// Given 缓存新鲜, When 收到 formatStatus='migration-required' 的摘要, Then 形状校验不通过,整份缓存硬失效并由宿主重建
test('migration-required 摘要使缓存硬失效', async () => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  installListSlim(ctx)
  await controller.list({}, undefined)
  handlers.get('api-session/added')({
    agentAvailable: false,
    sessionId: 'a',
    updatedAt: 9,
    running: false,
    blank: false,
    formatStatus: 'migration-required',
  })
  const value = await controller.list({}, undefined)
  assert.equal(built, 2, '不通过校验的摘要不得进入合并,必须重建')
  assert.deepEqual(value.items.map((entry) => entry.sessionId), ['a', 'b'])
})

// Given 合并过已有会话的摘要, Then 缓存到期时间不后移,仍按首次构建时间进入 TTL 重建
test('合并摘要不延长缓存有效期', async (t) => {
  let built = 0
  const { ctx, controller, handlers } = makeContext(async () => {
    built += 1
    return { items: sample() }
  })
  t.mock.timers.enable({ apis: ['Date'] })
  installListSlim(ctx, { ttlMs: 60 * 1000 })
  await controller.list({}, undefined)
  t.mock.timers.tick(30 * 1000)
  handlers.get('api-session/added')({ sessionId: 'a', updatedAt: 5, agentAvailable: true, running: false, blank: false })
  await controller.list({}, undefined)
  assert.equal(built, 1)
  t.mock.timers.tick(30 * 1000)
  await controller.list({}, undefined)
  assert.equal(built, 2, '摘要合并不推迟 TTL 到期')
})
