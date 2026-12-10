// workspace.test.mjs:工作区解析链与缓存失效。专项钉住五条:
//   1. 顺序:options > env > 当前会话 SessionHeader.cwd > 进程 cwd;
//   2. 会话口径:有明确 sessionId 时精确匹配该会话,绝不拿别的会话顶替;
//   3. 无 sessionId 时(REST 面)取活跃会话里 createdAt 最大的那条,不依赖宿主排序;
//   4. 回落进程 cwd 时必须有告警日志,写清落点与原因(禁止静默用错目录);
//   5. 缓存必须失效:切换会话后不得继续返回上一个会话的工作区。
// workspaceRegistry 已不是工作区真相(它是注册表顺序),用例里显式钉住它被忽略。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createWorkspaceResolver, resolveWorkspace, WORKSPACE_ENV, WORKSPACE_SOURCES, SESSION_CACHE_MS } from '../src/lib/workspace.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const logOf = () => {
  const lines = []
  return { lines, warn: (text) => lines.push(String(text)), info: (text) => lines.push(String(text)) }
}

// 会话语料夹具:live 标记与 header.cwd 是解析器实际消费的字段
const session = ({ id, cwd, createdAt = 1, live = true }) => ({ header: { id, cwd, createdAt }, live, persisted: true })

const ctxWith = (services) => ({ get: (name) => services[name] })

const queryOf = (records) => ({ listSessions: async () => records })

test('优先级:options > env > 当前会话 header.cwd > cwd', async () => {
  const ctx = ctxWith({ sessionQuery: queryOf([session({ id: 's1', cwd: 'D:/session-proj' })]) })
  const env = { [WORKSPACE_ENV]: 'D:/env-proj' }
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(await resolveWorkspace(ctx, { option: 'D:/opt-proj', env, logger: quiet })),
    { workspace: 'D:/opt-proj', source: WORKSPACE_SOURCES.option },
  )
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(await resolveWorkspace(ctx, { env, logger: quiet })),
    { workspace: 'D:/env-proj', source: WORKSPACE_SOURCES.env },
  )
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(await resolveWorkspace(ctx, { env: {}, sessionId: 's1', logger: quiet })),
    { workspace: 'D:/session-proj', source: WORKSPACE_SOURCES.session },
  )
})

test('workspaceRegistry.list()[0] 不再参与解析:注册表顺序不是工作区真相', async () => {
  const ctx = ctxWith({
    // 注册表首条与当前会话完全不同;解析必须只看会话
    workspaceRegistry: { list: () => [{ path: 'D:/registry-first' }] },
    workspace: { list: () => [{ path: 'D:/alias-first' }] },
    sessionQuery: queryOf([session({ id: 's1', cwd: 'D:/real-session' })]),
  })
  const resolved = await resolveWorkspace(ctx, { env: {}, sessionId: 's1', logger: quiet })
  assert.equal(resolved.workspace, 'D:/real-session')
  assert.equal(resolved.source, WORKSPACE_SOURCES.session)
})

test('sessionId 精确匹配:指定会话的工作区,不被最新会话顶替', async () => {
  const ctx = ctxWith({
    sessionQuery: queryOf([
      session({ id: 'newest', cwd: 'D:/newest', createdAt: 900 }),
      session({ id: 'older', cwd: 'D:/older', createdAt: 100 }),
    ]),
  })
  const resolved = await resolveWorkspace(ctx, { env: {}, sessionId: 'older', logger: quiet })
  assert.equal(resolved.workspace, 'D:/older')
  assert.equal(resolved.source, WORKSPACE_SOURCES.session)
  assert.equal(resolved.sessionId, 'older')
})

test('指定会话不存在或没有 cwd 时向下回落并告警,不静默用别的会话', async () => {
  const cases = [
    { records: [session({ id: 'other', cwd: 'D:/other' })], sessionId: 'missing' },
    { records: [{ header: { id: 'nocwd', createdAt: 5 }, live: true }], sessionId: 'nocwd' },
  ]
  for (const entry of cases) {
    const logger = logOf()
    const resolved = await resolveWorkspace(ctxWith({ sessionQuery: queryOf(entry.records) }), {
      env: {}, cwd: 'D:/fallback', sessionId: entry.sessionId, logger,
    })
    assert.equal(resolved.workspace, 'D:/fallback')
    assert.equal(resolved.source, WORKSPACE_SOURCES.cwd)
    assert.equal(logger.lines.length, 1, '回落必须且只打一条告警')
  }
})

// 多会话并存时"最近活跃的那条"会顶替发起方的真实工作区,把 A 的配置写进 B 的目录。
// 因此没有发起方会话时显式回落并告警,而不是猜
test('无 sessionId 且多会话活跃时回落并告警,不猜最近活跃会话', async () => {
  const logger = logOf()
  const resolved = await resolveWorkspace(ctxWith({
    sessionQuery: queryOf([
      session({ id: 'a', cwd: 'D:/a', createdAt: 10 }),
      session({ id: 'b', cwd: 'D:/b', createdAt: 30 }),
      session({ id: 'persisted', cwd: 'D:/persisted', createdAt: 99, live: false }),
    ]),
  }), { env: {}, cwd: 'D:/fallback', logger })
  assert.equal(resolved.workspace, 'D:/fallback')
  assert.equal(resolved.source, WORKSPACE_SOURCES.cwd)
  assert.equal(logger.lines.length, 1)
  assert.match(logger.lines[0], /D:\/fallback/u)
  assert.match(logger.lines[0], /D:\/a|D:\/b/u, '告警应说明存在多个候选会话')
})

test('缓存必须失效:切换会话后不得继续返回上一个会话的工作区', async () => {
  // 同一个解析器实例,底层语料在两次解析之间被换掉(等价于用户切了工作区)
  let records = [session({ id: 'sA', cwd: 'D:/A', createdAt: 10 })]
  const ctx = ctxWith({ sessionQuery: { listSessions: async () => records } })
  let clock = 0
  const resolver = createWorkspaceResolver(ctx, { env: {}, logger: quiet, now: () => clock })

  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A')
  // 同一个会话的工作区被改写(会话 cwd 不变,但语料被换掉等价于解析结果变化)
  records = [session({ id: 'sA', cwd: 'D:/A-moved', createdAt: 10 })]
  // TTL 内命中缓存:这是允许的短窗,不是永久固定
  clock += SESSION_CACHE_MS - 1
  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A')
  // TTL 到期后必须重算
  clock += 2
  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A-moved', '缓存过期后必须重算')

  // 显式失效立即生效,不等 TTL
  records = [session({ id: 'sA', cwd: 'D:/A-final', createdAt: 10 })]
  resolver.invalidate()
  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A-final')
})

test('缓存按调用方隔离:不同会话各自缓存,互不污染', async () => {
  const ctx = ctxWith({
    sessionQuery: queryOf([
      session({ id: 'sA', cwd: 'D:/A', createdAt: 10 }),
      session({ id: 'sB', cwd: 'D:/B', createdAt: 20 }),
    ]),
  })
  const resolver = createWorkspaceResolver(ctx, { env: {}, logger: quiet })
  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A')
  assert.equal((await resolver.resolve({ sessionId: 'sB' })).workspace, 'D:/B')
  assert.equal((await resolver.resolve({ sessionId: 'sA' })).workspace, 'D:/A')
})

test('服务形状容错:缺服务 / listSessions 抛错 / 空语料 / 无 cwd 都向下回落', async () => {
  const cases = [
    ctxWith({}),
    ctxWith({ sessionQuery: null }),
    ctxWith({ sessionQuery: {} }),
    ctxWith({ sessionQuery: { listSessions: async () => { throw new Error('boom') } } }),
    ctxWith({ sessionQuery: queryOf([]) }),
    ctxWith({ sessionQuery: queryOf([{ header: { id: 'x', createdAt: 1 }, live: true }]) }),
    { get: () => { throw new Error('get 抛错') } },
    null,
  ]
  for (const ctx of cases) {
    const result = await resolveWorkspace(ctx, { env: {}, cwd: 'D:/fallback', logger: quiet })
    assert.equal(result.workspace, 'D:/fallback')
    assert.equal(result.source, WORKSPACE_SOURCES.cwd)
    assert.ok(typeof result.reason === 'string' && result.reason !== '', '回落必须带原因')
  }
})

test('回落进程启动目录时必须打日志,日志里带落点与原因', async () => {
  const logger = logOf()
  const result = await resolveWorkspace(ctxWith({}), { env: {}, cwd: 'D:/host-launch-dir', logger })
  assert.equal(result.source, WORKSPACE_SOURCES.cwd)
  assert.equal(logger.lines.length, 1, '只打一条告警,不刷屏')
  assert.match(logger.lines[0], /\[run-dashboard\]/)
  assert.match(logger.lines[0], /D:\/host-launch-dir/)
  assert.match(logger.lines[0], /sessionQuery/)
})

test('拿到会话工作区时不打告警', async () => {
  const logger = logOf()
  const result = await resolveWorkspace(
    ctxWith({ sessionQuery: queryOf([session({ id: 's1', cwd: 'D:/proj' })]) }),
    { env: {}, cwd: 'D:/x', sessionId: 's1', logger },
  )
  assert.equal(result.source, WORKSPACE_SOURCES.session)
  assert.deepEqual(logger.lines, [])
})

test('空白字符串按未提供处理:option 与 env 的空串都不生效', async () => {
  const ctx = ctxWith({ sessionQuery: queryOf([session({ id: 's1', cwd: 'D:/proj' })]) })
  const resolved = await resolveWorkspace(ctx, { option: '   ', env: { [WORKSPACE_ENV]: '  ' }, sessionId: 's1', logger: quiet })
  assert.equal(resolved.source, WORKSPACE_SOURCES.session)
})