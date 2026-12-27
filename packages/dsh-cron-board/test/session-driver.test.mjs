// session-driver 测试:HostApiDriver 会话编排语义(设计 §4.3、§7 BDD 会话组)。
// 桩替 sessionController/agents/sessionQuery/workspaceRegistry,验证会话准入、绑定、投递与分组挂载。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSessionDriver } from '../src/session-driver.mjs'

// 可控桩:会话注册表 + 控制器(autoIdle 模拟宿主投递后处理完成转 idle;投递即终态下仅影响忙判定)
function makeStubs({ autoIdle = true, persisted = [], catalog, agentLookupError } = {}) {
  const sessions = new Map()
  let nextId = 0
  const created = []
  const createRequests = []
  const prompts = []
  const selections = []
  const resolveAgentIds = []
  const sessionController = {
    async create(request) {
      // 镜像宿主 host 方法契约:无默认参,首行即读 request.workspaceId(dsh-api-session-controller L756)
      if (request === undefined || request === null) throw new TypeError("Cannot read properties of undefined (reading 'workspaceId')")
      const sessionId = 'sess-' + (++nextId)
      const cwd = request.cwd
      sessions.set(sessionId, { id: sessionId, cwd, status: 'idle' })
      created.push({ sessionId, cwd })
      createRequests.push(request)
      return { sessionId }
    },
    // 镜像宿主 facade 契约(dsh-api-session-controller):prompt 准入首行非可选链校验 signal
    async prompt(args, signal) {
      signal.throwIfAborted()
      prompts.push(args)
      if (autoIdle) {
        queueMicrotask(() => {
          const entry = sessions.get(args.sessionId)
          if (entry) entry.status = 'idle'
        })
      } else if (sessions.has(args.sessionId)) sessions.get(args.sessionId).status = 'running'
      return { accepted: true }
    },
    async resolveAgent(id) {
      resolveAgentIds.push(id)
      if (agentLookupError) return { error: agentLookupError }
      const agent = sessions.get(id) ?? { id, status: 'idle' }
      agent.inbox ??= { nextTurn: [], nextStep: [] }
      agent.model ??= {
        current: () => agent.selection,
        select(selection) { agent.selection = selection; selections.push({ agent, selection }) },
      }
      return { agent }
    },
    async selectModel() { throw new Error('不得写全局默认模型') },
  }
  const llm = catalog && {
    async isModelInCatalog(provider, model) {
      const failure = catalog.failures.find(item => item.id === provider)
      if (failure) throw new Error(failure.message)
      return catalog.groups.some(g => g.id === provider && g.models.some(m => m.id === model))
    },
    async resolveCallConfig(selection) {
      const meta = catalog.groups.find(g => g.id === selection.provider).models.find(m => m.id === selection.model)
      if (selection.reasoningEffort && !meta.reasoning?.efforts.some(e => e.id === selection.reasoningEffort)) {
        throw new Error('不支持推理强度 ' + selection.reasoningEffort)
      }
      return selection
    },
  }
  const agents = {
    get: (id) => sessions.get(id),
  }
  const sessionQuery = {
    // 镜像宿主最严准入契约:守护 driver 总是传信号(真实宿主各版本为可选链,将来收紧不崩);
    // 记录形态镜像官方 SessionRecord(dsh-session-query):id 在 header.id
    async listSessions(signal) {
      signal.throwIfAborted()
      return [
        ...[...sessions.values()].map((entry) => ({ header: { id: entry.id }, live: true, persisted: false })),
        ...persisted.map((id) => ({ header: { id }, live: false, persisted: true })),
      ]
    },
  }
  return { sessions, created, createRequests, prompts, selections, resolveAgentIds, sessionController, agents, sessionQuery, llm }
}

// workspaceRegistry 桩:resolveByPath 按规范化 path 命中,createCanonical 建新组
function makeRegistry({ paths = {}, archived = [] } = {}) {
  const workspaces = new Map(Object.entries(paths))
  let nextId = 0
  return {
    archivedSessionIds: archived,
    async resolveByPath(path) {
      const id = workspaces.get(path)
      return id ? { id, path } : undefined
    },
    async createCanonical(canonical) {
      const id = 'w-' + (++nextId)
      workspaces.set(canonical, id)
      return { id, path: canonical }
    },
  }
}

function makeDriver(stubs, extra = {}) {
  return createSessionDriver({
    getSessionController: () => stubs.sessionController,
    getLlm: () => stubs.llm,
    getWorkspaceRegistry: stubs.getWorkspaceRegistry,
    getAgents: () => stubs.agents,
    getSessionQuery: () => stubs.sessionQuery,
    ...extra,
  })
}

const BASE_JOB = { id: 'j1', kind: 'session', prompt: '跑日报', session: { mode: 'fresh' } }
const PINNED_S1 = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 's-1' } }
const AUTO = { ...PINNED_S1, session: { ...PINNED_S1.session, autoUnarchive: true } }
const PINNED_GONE = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 'gone' } }

for (const bound of [false, true]) {
  test(`JOB-01B: 并发准入串行交接,不同运行各投递一次 (bound=${bound})`, async () => {
    const stubs = makeStubs({ autoIdle: false, persisted: ['s-1'] })
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const prompt = stubs.sessionController.prompt
    stubs.sessionController.prompt = async (...args) => { entered.resolve(); await release.promise; return prompt(...args) }
    const a = makeDriver(stubs), b = makeDriver(stubs)
    const job = bound ? PINNED_S1 : { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: '' } }
    let binding = job.session.pinnedSessionId
    const first = a.run({ job, env: {}, updateBinding: id => { binding = id } })
    await entered.promise
    const second = b.run({ job: bound ? { ...job, id: 'other-job' } : { ...job }, env: {}, readBinding: () => binding })
    release.resolve()
    const results = await Promise.all([first, second])
    assert.deepEqual(results.map((result) => result.status), ['success', 'success'])
    assert.equal(stubs.created.length, bound ? 0 : 1)
    assert.deepEqual(stubs.prompts.map(p => p.sessionId), [binding, binding])
    assert.notEqual(stubs.prompts[0].requestId, stubs.prompts[1].requestId)
  })
}

test('session-driver:删除/停止谓词为真时不建会话、不投递 prompt', async () => {
  // Given 投递前任务已被删除(执行链 stopJob 的拒绝谓词)
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 运行传入取消谓词:建会话前仍允许,建完后、prompt 前变为取消
  const result = await driver.run({
    job: BASE_JOB,
    env: {},
    isCancelled: () => stubs.created.length > 0,
  })
  // Then 只建了会话,不投递 prompt,运行记为 cancelled
  assert.equal(result.status, 'cancelled')
  assert.equal(stubs.created.length, 1)
  assert.equal(stubs.prompts.length, 0)
})

test('session-driver:宿主无控制器时记 fail 并上报缺失告警', async () => {
  // Given 宿主未挂载 sessionController(旧宿主 / web-app 卸载期)
  const reported = []
  const driver = createSessionDriver({
    getSessionController: () => undefined,
    reportSessionMissing: () => reported.push(1),
  })
  // When 定时触发落到该宿主
  const outcome = await driver.run({ job: BASE_JOB, env: {} })
  // Then 记 fail 留痕,并补一次系统告警
  assert.equal(outcome.status, 'fail')
  assert.match(outcome.message, /会话服务不可用/)
  assert.deepEqual(reported, [1])
})

test('JOB-01B: 控制器代理不同仍按目标串行,前项拒绝不阻塞后项', async () => {
  // 宿主 ctx.get 每次返回新的 traceable 代理:闸门若按控制器对象身份做键,
  // 两个插件实例会各持一键、互斥失效(热重载实例共享也依赖同一口径)
  const stubs = makeStubs({ autoIdle: false, persisted: ['s-1'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const prompt = stubs.sessionController.prompt
  const calls = []
  stubs.sessionController.prompt = async (...args) => {
    calls.push(args[0].content[0].text)
    if (calls.length === 1) { entered.resolve(); await release.promise; return { accepted: false } }
    return prompt(...args)
  }
  const makeProxyDriver = () => createSessionDriver({
    getSessionController: () => ({ ...stubs.sessionController }),
    getWorkspaceRegistry: stubs.getWorkspaceRegistry,
    getAgents: () => stubs.agents,
    getSessionQuery: () => stubs.sessionQuery,
  })
  const a = makeProxyDriver(), b = makeProxyDriver()
  const first = a.run({ job: PINNED_S1, env: {} })
  await entered.promise
  const second = b.run({ job: { ...PINNED_S1, id: 'other-job', prompt: '另一任务' }, env: {} })
  await new Promise(setImmediate)
  assert.equal(calls.length, 1)
  release.resolve()
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map((result) => result.status), ['fail', 'success'])
  assert.equal(calls.length, 2)
  assert.equal(stubs.prompts.length, 1)
})

test('C4 Given pinned admission throws, When same job retries, Then the gate is released', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  const create = stubs.sessionController.create
  stubs.sessionController.create = async () => { throw new Error('create unavailable') }
  const job = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: '' } }
  await assert.rejects(driver.run({ job, env: {} }), /create unavailable/)
  stubs.sessionController.create = create
  assert.equal((await driver.run({ job, env: {} })).status, 'success')
  assert.equal(stubs.created.length, 1)
})

test('session-driver:fresh 每次新建,两次触发不同 sessionId', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 同一 fresh 任务发起两次
  const first = await driver.run({ job: BASE_JOB, env: {} })
  const second = await driver.run({ job: BASE_JOB, env: {} })
  // Then 两个不同会话,均被投递
  assert.notEqual(first.sessionId, second.sessionId)
  assert.equal(stubs.created.length, 2)
  assert.equal(stubs.prompts.length, 2)
  assert.equal(first.status, 'success')
})

test('session-driver:pinned 复用同一会话,投递指向 S1', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const driver = makeDriver(stubs)
  // When pinned 任务触发
  const outcome = await driver.run({ job: PINNED_S1, env: {} })
  // Then 向 S1 投递且 outcome.sessionId=S1
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.sessionId, 's-1')
  assert.equal(stubs.prompts[0].sessionId, 's-1')
  assert.equal(stubs.prompts[0].mode, 'queue')
  assert.equal(stubs.created.length, 0)
})

test('session-driver:pinned 冷会话仅持久层可见时复用不重建', async () => {
  const stubs = makeStubs({ persisted: ['cold-1'] })
  const driver = makeDriver(stubs)
  // When pinned 指向的会话不在 agents 注册表,仅持久层 headers 可见
  const outcome = await driver.run({ job: { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 'cold-1' } }, env: {} })
  // Then 复用冷会话投递,不触发新建
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.sessionId, 'cold-1')
  assert.equal(stubs.prompts[0].sessionId, 'cold-1')
  assert.equal(stubs.created.length, 0)
})

test('JOB-01A: pinned 忙时仍向原会话入队,不等模型', async () => {
  const stubs = makeStubs({ autoIdle: false })
  stubs.sessions.set('s-1', { id: 's-1', status: 'running' })
  const driver = makeDriver(stubs)
  // When pinned 会话正在运行
  const outcome = await driver.run({ job: PINNED_S1, env: {} })
  assert.equal(outcome.status, 'success')
  assert.equal(stubs.sessions.get('s-1').status, 'running')
  assert.deepEqual(stubs.prompts.map(p => [p.sessionId, p.mode]), [['s-1', 'queue']])
  assert.equal(stubs.created.length, 0)
})

test('session-driver:pinned 会话丢失自愈:新建并回写', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When pinned 指向的会话不存在
  const outcome = await driver.run({ job: PINNED_GONE, env: {} })
  // Then 新建会话顶替,message 含「原会话丢失已重建」
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.pinnedNewId, outcome.sessionId)
  assert.ok(String(outcome.message).includes('原会话丢失已重建'))
  assert.equal(stubs.created.length, 1)
})

test('JOB-07: 无法判断是否存在时不重建、不绑定、不投递', async () => {
  for (const query of [undefined, {}, { async listSessions() { throw new Error('冷库不可用') } }, { async listSessions() { return null } }]) {
    const stubs = makeStubs(), bindings = []
    const driver = makeDriver(stubs, { getSessionQuery: () => query, getAgents: () => ({}) })
    const outcome = await driver.run({ job: PINNED_S1, env: {}, updateBinding: id => bindings.push(id) })
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /无法核实/)
    assert.equal(outcome.sessionId, 's-1')
    assert.deepEqual([stubs.created, stubs.prompts, bindings], [[], [], []])
  }
})

test('JOB-07: 无查询服务时只接受能核实身份的在线主会话', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs, { getSessionQuery: () => undefined })
  const agent = { id: 's-1', status: 'running' }
  stubs.sessions.set(agent.id, agent)
  assert.equal((await driver.run({ job: PINNED_S1, env: {} })).status, 'fail')
  agent.session = { header: { id: 's-1', origin: 'root' } }
  assert.equal((await driver.run({ job: PINNED_S1, env: {} })).status, 'success')
  assert.deepEqual(stubs.prompts.map(p => [p.mode, p.sessionId]), [['queue', 's-1']])
  assert.deepEqual(stubs.created, [])
})

for (const situation of ['回收后残留', '待首次写入', '读取失败', '标识不符', '创建身份不同', '快照不完整']) {
  test(`JOB-08: 在线固定会话${situation}时按公开持久层快照核实`, async () => {
    const stubs = makeStubs({ persisted: ['s-1'] }), bindings = []
    const header = { id: 's-1', createdAt: 1, origin: 'root' }
    stubs.sessions.set(header.id, { id: header.id, status: 'idle', session: { header } })
    const driver = makeDriver(stubs, { getSessionPersistence: () => ({ async stat(id) {
      assert.equal(id, header.id)
      if (situation === '回收后残留') return undefined
      if (situation === '读取失败') throw new Error('持久层未就绪')
      if (situation === '标识不符') return { header: { ...header, id: 's-2' } }
      if (situation === '创建身份不同') return { header: { ...header, createdAt: 2 } }
      if (situation === '快照不完整') return {}
      return { header, revision: 'pending' }
    } }) })
    const result = await driver.run({ job: PINNED_S1, env: {}, updateBinding: id => bindings.push(id) })
    const deleted = situation === '回收后残留'
    const rejected = !deleted && situation !== '待首次写入'
    assert.equal(result.status, rejected ? 'fail' : 'success')
    assert.deepEqual(stubs.prompts.map(p => p.sessionId), rejected ? [] : [deleted ? 'sess-1' : 's-1'])
    assert.deepEqual(bindings, deleted ? ['sess-1'] : [])
    assert.equal(stubs.created.length, deleted ? 1 : 0)
  })
}

test('JOB-07: 宿主归档状态读取抛错或恢复后不可复核,不假定成功也不改绑', async () => {
  for (const interrupted of [true, false]) {
    const stubs = makeStubs({ persisted: ['s-1'] })
    const registry = { get archivedSessionIds() {
      if (interrupted) throw new Error('registry not ready')
      return this.resumed ? undefined : ['s-1']
    }, async unarchiveSession() { this.resumed = true } }
    const driver = makeDriver(stubs, { getWorkspaceRegistry: () => registry })
    const outcome = await driver.run({ job: AUTO, env: {} })
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /无法核实/)
    assert.deepEqual([stubs.created, stubs.prompts], [[], []])
  }
})

test('JOB-01C: 拒收或回执不确定时不报成功、不绑定、不重发', async () => {
  for (const result of [{ accepted: false }, undefined, { accepted: 'true' }, new Error('超时')]) {
    const stubs = makeStubs()
    let attempts = 0, binding
    stubs.sessionController.prompt = async () => { attempts++; if (result instanceof Error) throw result; return result }
    const outcome = await makeDriver(stubs).run({ job: PINNED_GONE, env: {}, updateBinding: id => { binding = id } })
    assert.equal(outcome.status, 'fail')
    assert.equal(outcome.sessionId, 'sess-1')
    assert.match(outcome.message, result?.accepted === false ? /拒绝/ : /未确认/)
    assert.equal(binding, undefined)
    assert.equal(attempts, 1)
  }
})

test('JOB-01D: 宿主接收后绑定失败不翻案,告警并保留目标', async () => {
  const stubs = makeStubs(), logs = []
  const outcome = await makeDriver(stubs, { logSystem: line => logs.push(line) }).run({
    job: PINNED_GONE, env: {}, updateBinding: async () => { throw new Error('只读') },
  })
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.sessionId, 'sess-1')
  assert.match(outcome.message, /绑定.*失败/)
  assert.match(logs.join(), /只读/)
  assert.equal(stubs.prompts.length, 1)
})

test('session-driver:发起成功即写 RunRecord.sessionId', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  const updates = []
  // When 发起(updateRecord 回调捕获)
  await driver.run({ job: BASE_JOB, env: {}, updateRecord: (patch) => updates.push(patch) })
  // Then sessionId 在完成等待前已写入
  assert.ok(updates.some((patch) => typeof patch.sessionId === 'string' && patch.sessionId !== ''))
})

test('session-driver:投递即终态,会话持续 running 也不等待', async () => {
  // 会话持续 running(autoIdle 关):投递成功立即返回,不等执行
  const stubs = makeStubs({ autoIdle: false })
  const driver = makeDriver(stubs)
  const outcome = await driver.run({ job: BASE_JOB, env: {} })
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.message, '已投递会话')
  assert.equal(stubs.prompts.length, 1)
})

test('session-driver:prompt 携带变量折叠文本', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 带环境变量发起
  await driver.run({ job: BASE_JOB, env: { CITY: 'hangzhou' }, mask: false })
  // Then 投递文本含 prompt 与变量段
  const text = stubs.prompts[0].content[0].text
  assert.ok(text.includes('跑日报'))
  assert.ok(text.includes('CITY=hangzhou'))
})

test('session-driver:prompt 必须携带非中止 AbortSignal(宿主 facade 准入契约)', async () => {
  const seen = []
  const stubs = makeStubs()
  stubs.sessionController.prompt = (args, signal) => {
    seen.push(signal)
    queueMicrotask(() => {
      const entry = stubs.sessions.get(args.sessionId)
      if (entry) entry.status = 'idle'
    })
    return Promise.resolve({ accepted: true })
  }
  const driver = makeDriver(stubs)
  // When 正常发起
  const outcome = await driver.run({ job: BASE_JOB, env: {} })
  // Then 传入 AbortSignal 且非中止(宿主首行 throwIfAborted 可通过)
  assert.equal(outcome.status, 'success')
  assert.equal(seen.length, 1)
  assert.ok(seen[0] instanceof AbortSignal)
  assert.equal(seen[0].aborted, false)
})

test('session-driver:pinned 首跑未绑定报「已创建并绑定」而非丢失', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When pinned 任务尚未绑定会话(pinnedSessionId 为空)
  const job = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: '' } }
  const outcome = await driver.run({ job, env: {} })
  // Then 文案区分:首次绑定,非丢失重建;pinnedNewId 回写供 executor 落库
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.message, '首次运行已创建并绑定会话')
  assert.equal(outcome.pinnedNewId, outcome.sessionId)
})

test('session-driver:pinned 会话已归档视为丢失,重建并回写', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  stubs.getWorkspaceRegistry = () => makeRegistry({ archived: ['s-1'] })
  const driver = makeDriver(stubs)
  // When pinned 指向的会话存在于持久层但已归档
  const outcome = await driver.run({ job: PINNED_S1, env: {} })
  // Then 归档视同丢失:新建会话 + 丢失文案 + pinnedNewId 回写
  assert.equal(outcome.status, 'success')
  assert.notEqual(outcome.sessionId, 's-1')
  assert.equal(outcome.message, '原会话丢失已重建')
  assert.equal(outcome.pinnedNewId, outcome.sessionId)
  assert.equal(stubs.created.length, 1)
})

test('session-driver:pinned 会话已删除视为丢失(既有语义守护)', async () => {
  const stubs = makeStubs()
  stubs.getWorkspaceRegistry = () => makeRegistry()
  const driver = makeDriver(stubs)
  const outcome = await driver.run({ job: PINNED_GONE, env: {} })
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.message, '原会话丢失已重建')
})

test('session-driver:workdir 命中已有分组时以 workspaceId 建会话(dsh-im 同构)', async () => {
  const stubs = makeStubs()
  stubs.getWorkspaceRegistry = () => makeRegistry({ paths: { 'C:\\work\\demo': 'w-1' } })
  const driver = makeDriver(stubs)
  // When 任务 workdir 与已有分组 path 一致
  const outcome = await driver.run({ job: { ...BASE_JOB, workdir: 'C:\\work\\demo' }, env: {} })
  // Then create 收到 workspaceId 而非 cwd
  assert.equal(outcome.status, 'success')
  assert.deepEqual(stubs.createRequests[0], { workspaceId: 'w-1' })
})

test('session-driver:agentPreset 非空时并入 create 请求', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 任务配置了执行预设
  await driver.run({ job: { ...BASE_JOB, session: { mode: 'fresh', agentPreset: 'coder' } }, env: {} })
  // Then create 请求携带 agentPreset
  assert.deepEqual(stubs.createRequests[0], { agentPreset: 'coder' })
})

test('session-driver:agentPreset 缺省时请求不带该字段(跟随宿主默认)', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 任务未配置执行预设
  await driver.run({ job: BASE_JOB, env: {} })
  // Then create 请求无 agentPreset 键(空载时请求体整体缺省)
  const request = stubs.createRequests[0] || {}
  assert.ok(!('agentPreset' in request))
})

test('session-driver:pinned 复用已有会话不触发 create(preset 不改写)', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const driver = makeDriver(stubs)
  // When pinned 命中可用会话且配置了执行预设
  await driver.run({ job: { ...PINNED_S1, session: { mode: 'pinned', pinnedSessionId: 's-1', agentPreset: 'coder' } }, env: {} })
  // Then preset 是 create 语义,复用路径零 create
  assert.equal(stubs.createRequests.length, 0)
  assert.equal(stubs.prompts[0].sessionId, 's-1')
})

test('JOB-09: 等待工作区查询时停止，不再创建工作区或会话', async () => {
  const stubs = makeStubs()
  let cancelled = false, created = 0
  stubs.getWorkspaceRegistry = () => ({
    async resolveByPath() { cancelled = true },
    async createCanonical() { created++; return { id: 'unwanted' } },
  })
  const outcome = await makeDriver(stubs).run({ job: { ...BASE_JOB, workdir: tmpdir() }, env: {}, isCancelled: () => cancelled })
  assert.equal(outcome.status, 'cancelled')
  assert.equal(created, 0)
  assert.deepEqual(stubs.created, [])
})

test('session-driver:workdir 未命中分组时建组再挂载', async (t) => {
  // createCanonical 前有 realpath 校验,须用真实存在的目录
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-ws-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const stubs = makeStubs()
  stubs.getWorkspaceRegistry = () => makeRegistry()
  const driver = makeDriver(stubs)
  // When 任务 workdir 无对应分组
  const outcome = await driver.run({ job: { ...BASE_JOB, workdir: dir }, env: {} })
  // Then create 收到新建分组的 workspaceId
  assert.equal(outcome.status, 'success')
  assert.deepEqual(stubs.createRequests[0], { workspaceId: 'w-1' })
})

test('session-driver:registry 缺失时降级 cwd 建会话', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  // When 未注入 workspaceRegistry
  const outcome = await driver.run({ job: { ...BASE_JOB, workdir: 'C:\\work\\x' }, env: {} })
  // Then 回落 cwd 形态(旧行为),不影响可用性
  assert.equal(outcome.status, 'success')
  assert.deepEqual(stubs.createRequests[0], { cwd: 'C:\\work\\x' })
})

const MODEL_CATALOG = {
  default: { provider: 'p0', model: 'm0' },
  routableProviders: ['p1'],
  groups: [
    { id: 'p1', name: 'P1', models: [
      { id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'high', name: '高' }], defaultEffort: 'high' } },
      { id: 'm2', name: 'M2' },
    ] },
  ],
  failures: [{ id: 'p9', name: 'P9', message: '凭据未配置' }],
}

test('session-driver:fresh 指定模型在投递前安装选择并记 model', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } } }
  // When 带模型指定发起
  const outcome = await driver.run({ job, env: {} })
  // Then 新会话上安装选择,记录 'p1/m1(high)',投递成功
  assert.equal(outcome.status, 'success')
  assert.equal(stubs.selections.length, 1)
  assert.equal(stubs.selections[0].agent.id, outcome.sessionId)
  assert.deepEqual(stubs.selections[0].selection, { provider: 'p1', model: 'm1', reasoningEffort: 'high' })
  assert.equal(outcome.model, 'p1/m1(high)')
})

test('session-driver:pinned 指定模型复用会话不新建', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 's-1', model: { provider: 'p1', model: 'm2' } } }
  // When pinned 任务带模型指定
  const outcome = await driver.run({ job, env: {} })
  // Then 复用 s-1(resolveAgent 获取),安装选择后投递,无 create
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.sessionId, 's-1')
  assert.equal(stubs.created.length, 0)
  assert.deepEqual(stubs.resolveAgentIds, ['s-1'])
  assert.equal(stubs.selections[0].agent.id, 's-1')
  assert.deepEqual(stubs.selections[0].selection, { provider: 'p1', model: 'm2' })
  assert.equal(outcome.model, 'p1/m2')
})

for (const busy of ['running', 'nextTurn', 'nextStep']) {
  test(`JOB-05: ${busy} 时不同选择拒绝且保留当前模型,同一选择正常入队`, async () => {
    const stubs = makeStubs({ catalog: MODEL_CATALOG })
    const selected = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }
    const inbox = { nextTurn: [], nextStep: [] }
    if (busy !== 'running') inbox[busy].push({ id: 'pending' })
    stubs.sessions.set('s-1', { id: 's-1', status: busy === 'running' ? 'running' : 'idle', inbox, selection: selected })
    const driver = makeDriver(stubs)
    const run = model => driver.run({ job: { ...PINNED_S1, session: { ...PINNED_S1.session, model } }, env: {} })
    const conflict = await run({ provider: 'p1', model: 'm2' })
    assert.equal(conflict.status, 'fail')
    assert.match(conflict.message, /模型冲突.*跟随会话/)
    assert.equal(stubs.prompts.length, 0)
    assert.equal((await run({ ...selected })).status, 'success')
    assert.deepEqual(stubs.prompts.map(p => [p.sessionId, p.mode]), [['s-1', 'queue']])
    assert.deepEqual(stubs.selections, [])
  })
}

test('JOB-09: 等待其他任务释放目标时改绑，不再向旧目标投递', async () => {
  const stubs = makeStubs({ persisted: ['s-1', 's-2'] })
  const release = Promise.withResolvers(), entered = Promise.withResolvers(), queued = Promise.withResolvers()
  const prompt = stubs.sessionController.prompt
  stubs.sessionController.prompt = async (...args) => { entered.resolve(); await release.promise; return prompt(...args) }
  const driver = makeDriver(stubs)
  const first = driver.run({ job: PINNED_S1, env: {} })
  await entered.promise
  let target = 's-1'
  const second = driver.run({ job: { ...PINNED_S1, id: 'second' }, env: {}, readBinding: () => { queued.resolve(); return target } })
  await queued.promise
  target = 's-2'
  release.resolve()
  assert.equal((await first).status, 'success')
  assert.equal((await second).status, 'cancelled')
  assert.deepEqual(stubs.prompts.map(item => item.sessionId), ['s-1'])
})

test('JOB-09: 读取会话期间停止，不再执行自动取消归档', async () => {
  const stubs = makeStubs({ persisted: ['s-1'] })
  const registry = makeRegistry({ archived: ['s-1'] })
  registry.unarchiveSession = async () => { registry.archivedSessionIds = [] }
  let stopped = false
  stubs.sessionQuery.listSessions = async () => { stopped = true; return [{ header: { id: 's-1' } }] }
  const result = await makeDriver(stubs, { getWorkspaceRegistry: () => registry }).run({ job: AUTO, env: {}, isCancelled: () => stopped })
  assert.equal(result.status, 'cancelled')
  assert.deepEqual(registry.archivedSessionIds, ['s-1'])
  assert.deepEqual(stubs.prompts, [])
})

for (const stage of ['模型校验', '恢复代理']) {
  test(`JOB-09: ${stage}期间归档，不再切模型或向归档目标投递`, async () => {
    const stubs = makeStubs({ catalog: MODEL_CATALOG, persisted: ['s-1'] })
    const registry = makeRegistry()
    const archive = () => { registry.archivedSessionIds = ['s-1'] }
    if (stage === '模型校验') stubs.llm.resolveCallConfig = async selection => { archive(); return selection }
    else {
      const resolve = stubs.sessionController.resolveAgent
      stubs.sessionController.resolveAgent = async id => { archive(); return resolve(id) }
    }
    const job = { ...PINNED_S1, session: { ...PINNED_S1.session, model: { provider: 'p1', model: 'm1' } } }
    const result = await makeDriver(stubs, { getWorkspaceRegistry: () => registry }).run({ job, env: {} })
    assert.equal(result.status, 'fail')
    assert.match(result.message, /归档/)
    assert.deepEqual([stubs.created, stubs.selections, stubs.prompts], [[], [], []])
  })
}

test('JOB-05: 模型校验期间会话转忙,不得在异步返回后切换', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const agent = { id: 's-1', status: 'idle', selection: { provider: 'p1', model: 'm2' } }
  stubs.sessions.set(agent.id, agent)
  stubs.llm.resolveCallConfig = async selection => { agent.status = 'running'; return selection }
  const job = { ...PINNED_S1, session: { ...PINNED_S1.session, model: { provider: 'p1', model: 'm1' } } }
  const outcome = await makeDriver(stubs).run({ job, env: {} })
  assert.equal(outcome.status, 'fail')
  assert.match(outcome.message, /模型冲突/)
  assert.deepEqual(stubs.selections, [])
  assert.equal(stubs.prompts.length, 0)
})

test('session-driver:未指定模型零额外动作(行为与既有版本一致)', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const driver = makeDriver(stubs)
  // When 未配置 model 字段
  const outcome = await driver.run({ job: BASE_JOB, env: {} })
  // Then 不拉目录不装选择,无 model 记录
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.model, undefined)
  assert.equal(stubs.selections.length, 0)
  assert.equal(stubs.resolveAgentIds.length, 0)
})

test('session-driver:provider 不在可路由集时投递前失败且带原因', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p9', model: 'm1' } } }
  // When 指定 failures 内的 provider
  const outcome = await driver.run({ job, env: {} })
  // Then fail 文案含 provider 名与宿主原因,未投递未装选择未建会话
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('p9'))
  assert.ok(outcome.message.includes('凭据未配置'))
  assert.equal(stubs.prompts.length, 0)
  assert.equal(stubs.selections.length, 0)
  assert.equal(stubs.created.length, 0)
  assert.equal(outcome.model, undefined)
})

test('session-driver:model 不在 provider 目录时投递前失败', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'nope' } } }
  const outcome = await driver.run({ job, env: {} })
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('nope'))
  assert.equal(stubs.prompts.length, 0)
  assert.equal(stubs.selections.length, 0)
})

test('session-driver:effort 不在模型 efforts 目录时投递前失败', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'm1', reasoningEffort: 'nope' } } }
  const outcome = await driver.run({ job, env: {} })
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('nope'))
  assert.equal(stubs.prompts.length, 0)
  // 模型无 efforts 目录时带 effort 同样拒绝(不猜宿主行为)
  const noEfforts = await driver.run({ job: { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'm2', reasoningEffort: 'high' } } }, env: {} })
  assert.equal(noEfforts.status, 'fail')
})

test('session-driver:宿主无目录能力时指定模型即失败(干净禁用语义)', async () => {
  const stubs = makeStubs()
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'm1' } } }
  // When 缺少 llm 目录服务
  const outcome = await driver.run({ job, env: {} })
  // Then fail 可读文案,不投递
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('不支持指定模型'))
  assert.equal(stubs.prompts.length, 0)
})

test('session-driver:指定模型时 agent 解析失败投递前 fail 不投递', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG, agentLookupError: new Error('writer-held') })
  const driver = makeDriver(stubs)
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const job = { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 's-1', model: { provider: 'p1', model: 'm2' } } }
  // When 会话被其他写句柄占用(resolveAgent 返回 {error})
  const outcome = await driver.run({ job, env: {} })
  // Then fail 带宿主原因,无选择安装无投递
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('writer-held'))
  assert.equal(stubs.selections.length, 0)
  assert.equal(stubs.prompts.length, 0)
})

test('session-driver:模型安装异常投递前 fail 带可读前缀', async () => {
  const stubs = makeStubs({ catalog: MODEL_CATALOG })
  const resolve = stubs.sessionController.resolveAgent
  stubs.sessionController.resolveAgent = async id => {
    const result = await resolve(id)
    result.agent.model.select = () => { throw new Error('projection modelSelection is not registered') }
    return result
  }
  const driver = makeDriver(stubs)
  const job = { ...BASE_JOB, session: { mode: 'fresh', model: { provider: 'p1', model: 'm1' } } }
  // When 宿主安装面抛错(modelSelection 投影未注册等)
  const outcome = await driver.run({ job, env: {} })
  // Then fail 文案带「模型安装失败」前缀与宿主原因,不投递
  assert.equal(outcome.status, 'fail')
  assert.ok(outcome.message.includes('模型安装失败'))
  assert.ok(outcome.message.includes('projection modelSelection is not registered'))
  assert.equal(stubs.prompts.length, 0)
})

test('session-driver:pinned 指向子 agent 会话时按丢失重建,不向子会话投递', async () => {
  for (const header of [
    { id: 'child', origin: 'subagent', parentSession: 'root', delegationDepth: 1 },
    { id: 'child', parentSession: 'root', delegationDepth: 1 },
  ]) {
    const stubs = makeStubs()
    stubs.sessionQuery.listSessions = async () => [{ header }]
    const driver = makeDriver(stubs)
    // When pinned 指向子会话(即便它正在运行,也不得跳过或投递)
    stubs.sessions.set('child', { id: 'child', status: 'running' })
    const outcome = await driver.run({ job: { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 'child' } }, env: {} })
    // Then 新建根会话并投递,pinned 旧 id 不被调用
    assert.equal(outcome.status, 'success')
    assert.equal(outcome.pinnedNewId, 'sess-1')
    assert.equal(stubs.created.length, 1)
    assert.deepEqual(stubs.prompts.map((prompt) => prompt.sessionId), ['sess-1'])
  }
})

test('session-driver:pinned 指向普通 fork(parentSession + depth 0)仍复用', async () => {
  const stubs = makeStubs()
  stubs.sessionQuery.listSessions = async () => [{ header: { id: 'fork-1', parentSession: 'root', delegationDepth: 0 } }]
  const driver = makeDriver(stubs)
  const outcome = await driver.run({ job: { ...BASE_JOB, session: { mode: 'pinned', pinnedSessionId: 'fork-1' } }, env: {} })
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.sessionId, 'fork-1')
  assert.equal(stubs.created.length, 0)
})

test('JOB-04: 先核实身份再取消归档,不改动残留子会话或已删除标识', async () => {
  for (const header of [undefined, { id: 's-1', origin: 'subagent' },
    { id: 's-1', parentSession: 'missing', delegationDepth: 2 },
    { id: 's-1', parentSession: 's-1', delegationDepth: 1 }]) {
    const stubs = makeStubs(), changes = []
    stubs.sessionQuery.listSessions = async () => header ? [{ header }] : []
    const registry = { archivedSessionIds: ['s-1'], async unarchiveSession(id) { changes.push(id) } }
    await makeDriver(stubs, { getWorkspaceRegistry: () => registry }).run({ job: AUTO, env: {} })
    assert.deepEqual(changes, [])
    assert.deepEqual(stubs.prompts.map(p => p.sessionId), ['sess-1'])
  }
})

test('JOB-04: 显式普通会话身份优先于旧深度,查询期间新增归档仍按开关处理', async () => {
  const stubs = makeStubs(), changes = []
  const registry = { archivedSessionIds: [], async unarchiveSession(id) { changes.push(id); this.archivedSessionIds = [] } }
  stubs.sessionQuery.listSessions = async () => {
    registry.archivedSessionIds = ['s-1']
    return [{ header: { id: 's-1', origin: 'user', parentSession: 'root', delegationDepth: 1 } }]
  }
  await makeDriver(stubs, { getWorkspaceRegistry: () => registry }).run({ job: AUTO, env: {} })
  assert.deepEqual(changes, ['s-1'])
  assert.deepEqual(stubs.prompts.map(p => p.sessionId), ['s-1'])
})

test('session-driver:自动取消归档开启时,已归档 pinned 会话原样继续投递', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const archived = ['s-1']
  const unarchived = []
  stubs.getWorkspaceRegistry = () => ({
    get archivedSessionIds() { return archived },
    async unarchiveSession(sessionId) {
      unarchived.push(sessionId)
      archived.splice(archived.indexOf(sessionId), 1)
    },
  })
  const driver = makeDriver(stubs)
  // When 任务开了自动取消归档,投递到已归档会话
  const outcome = await driver.run({ job: AUTO, env: {} })
  // Then 先取消归档,再向原会话投递(无重建、无回写)
  assert.deepEqual(unarchived, ['s-1'])
  assert.equal(outcome.sessionId, 's-1')
  assert.equal(outcome.message, '已投递会话')
  assert.equal(outcome.pinnedNewId, undefined)
  assert.equal(stubs.created.length, 0)
})

test('session-driver:任务未开自动取消归档时保持丢失重建', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  const unarchived = []
  stubs.getWorkspaceRegistry = () => ({ archivedSessionIds: ['s-1'], async unarchiveSession(id) { unarchived.push(id) } })
  const driver = makeDriver(stubs)
  const outcome = await driver.run({ job: PINNED_S1, env: {} })
  assert.deepEqual(unarchived, [])
  assert.notEqual(outcome.sessionId, 's-1')
  assert.equal(outcome.message, '原会话丢失已重建')
})

test('session-driver:取消归档失败或宿主无接口时退回重建', async () => {
  const failing = makeStubs()
  failing.sessions.set('s-1', { id: 's-1', status: 'idle' })
  failing.getWorkspaceRegistry = () => ({
    archivedSessionIds: ['s-1'],
    async unarchiveSession() { throw new Error('写入失败') },
  })
  const lost = await makeDriver(failing).run({ job: AUTO, env: {} })
  assert.equal(lost.message, '原会话丢失已重建')
  assert.equal(failing.created.length, 1)
  // 宿主版本没有该接口:同样不阻断投递
  const legacy = makeStubs()
  legacy.sessions.set('s-1', { id: 's-1', status: 'idle' })
  legacy.getWorkspaceRegistry = () => ({ archivedSessionIds: ['s-1'] })
  const rebuilt = await makeDriver(legacy).run({ job: AUTO, env: {} })
  assert.equal(rebuilt.message, '原会话丢失已重建')
  assert.equal(legacy.created.length, 1)
})

test('session-driver:取消归档未真正生效(集合仍含该 id)时按丢失处理', async () => {
  const stubs = makeStubs()
  stubs.sessions.set('s-1', { id: 's-1', status: 'idle' })
  stubs.getWorkspaceRegistry = () => ({ archivedSessionIds: ['s-1'], async unarchiveSession() {} })
  const outcome = await makeDriver(stubs).run({ job: AUTO, env: {} })
  assert.equal(outcome.message, '原会话丢失已重建')
})
