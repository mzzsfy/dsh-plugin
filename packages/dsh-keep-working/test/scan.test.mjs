import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 扫描日志必须落在临时目录,否则测试会写进真实 home
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'keep-working-test-'))

import { DEFAULTS, resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'
import { listFreshByDirectory } from '../src/discovery.mjs'
import { hasPendingInput } from '../src/inbox.mjs'
import {
  createTraceThrottle,
  scanStoredSessions,
  tailVerdict,
} from '../src/scan.mjs'

const TURN = 3
const NOW = 10_000_000

const event = (seq, type, data) => ({ seq, time: NOW, type, data })

const turnStart = (seq, turn) => event(seq, 'turn/start', { turn })
const turnEnd = (seq, turn, reason) => event(seq, 'turn/end', { turn, reason })
const assistant = (seq, turn, text) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    stream: [],
  })
const reasoningOnly = (seq, turn) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'reasoning', text: '还在想' }] },
    stream: [],
  })
const userMessage = (seq, kind = 'user') =>
  event(seq, 'user/message', { id: `m-${seq}`, source: { kind }, content: [{ type: 'text', text: 'go' }] })
const queuedMessage = (seq, text = '排队消息') => ({
  id: `q-${seq}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})
const inboxSpliced = (seq, target, inserted, start = 0, removedCount = 0) =>
  event(seq, 'agent/inbox/spliced', { target, start, removedCount, inserted })
const stepInput = (seq, kind) => inboxSpliced(seq, 'next-step', [{ ...queuedMessage(seq), source: { kind } }])
const presented = (seq, turn) =>
  event(seq, 'deliverables/presented', { turn, callId: `p-${seq}`, files: [{ path: 'out.md' }] })

const textOf = (entry) => entry.message.content.map((block) => block.text).join('')

const openTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '没结案'),
  turnEnd(4, TURN, { kind: 'completed' }),
]

const danglingTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '话说到一半'),
]

const closedDanglingTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '结论\nTASK_DONE'),
]

const closedTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '结论\nTASK_DONE'),
  turnEnd(4, TURN, { kind: 'completed' }),
]
const silentCompletion = [turnStart(1, TURN), userMessage(2), turnEnd(3, TURN, { kind: 'completed' })]

function createHarness({
  records,
  archived = [],
  goals,
  resumeFails = false,
  resumeFailures = {},
  resumeNoAgent = false,
  observeFailures = {},
  sendFailures = {},
  registryThrows = false,
  onObserve,
  archivedRead,
} = {}) {
  const resumed = []
  const sent = []
  const agentsById = new Map()
  let noAgentRemaining = typeof resumeNoAgent === 'number' ? resumeNoAgent : (resumeNoAgent ? Infinity : 0)
  const query = {
    listSessions: async () => records,
    observeSession: async (id, options) => {
      onObserve?.(id, options)
      if ((observeFailures[id] ?? 0) > 0) {
        observeFailures[id] -= 1
        throw new Error(`observe failed: ${id}`)
      }
      const record = records.find((item) => item.header.id === id)
      return {
        header: record.header,
        events: record.events,
        [Symbol.dispose]() {},
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') return query
      if (name === 'goals') return goals
      if (name === 'workspaceRegistry') {
        if (registryThrows) throw new Error('workspace registry is not started yet')
        return { get archivedSessionIds() { return archivedRead === undefined ? archived : archivedRead() } }
      }
      return undefined
    },
    agents: {
      get: (id) => agentsById.get(id),
      resume: async ({ resumeSessionId }) => {
        if (resumeFails) throw new Error('resume failed')
        if ((resumeFailures[resumeSessionId] ?? 0) > 0) {
          resumeFailures[resumeSessionId] -= 1
          throw new Error(`resume failed: ${resumeSessionId}`)
        }
        resumed.push(resumeSessionId)
        if (noAgentRemaining > 0) {
          noAgentRemaining -= 1
          return { agent: undefined }
        }
        agentsById.set(resumeSessionId, {
          id: resumeSessionId,
          // 续接的 agent 引擎切面停在最后一条事件上,冷扫的提交前校验按它比对
          session: { id: resumeSessionId, seq: (records.find((item) => item.header.id === resumeSessionId)?.events.at(-1)?.seq ?? -1) + 1 },
          inbox: { nextTurn: [], nextStep: [] },
          status: 'idle',
          followup: (message) => {
            if ((sendFailures[resumeSessionId] ?? 0) > 0) {
              sendFailures[resumeSessionId] -= 1
              throw new Error(`send failed: ${resumeSessionId}`)
            }
            sent.push({ id: resumeSessionId, message, via: 'followup' })
          },
          steer: (message) => {
            if ((sendFailures[resumeSessionId] ?? 0) > 0) {
              sendFailures[resumeSessionId] -= 1
              throw new Error(`send failed: ${resumeSessionId}`)
            }
            sent.push({ id: resumeSessionId, message, via: 'steer' })
          },
        })
        return { agent: agentsById.get(resumeSessionId) }
      },
    },
    workspaceRegistry: { archivedSessionIds: archived },
    logger: { info() {}, warn() {} },
  }
  return { ctx, resumed, sent, agentsById }
}

const record = (id, events, extra = {}) => ({
  header: { id, ...extra },
  events,
})

test('目录扫描成功但没有近期会话时收工,不再每秒重扫', async () => {
  const h = createHarness({ records: [] })
  const base = h.ctx.get.bind(h.ctx)
  // 目录路径需要持久层提供会话头,否则无法区分子会话
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] }, async stat() { return undefined } } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [], partial: false }),
  })
  assert.equal(result.source, 'directory')
  assert.equal(result.complete, true, '权威空快照一轮即止')
})

test('目录部分可读时不当作权威快照', async () => {
  const h = createHarness({ records: [] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] }, async stat() { return undefined } } : base(name))
  // 有子目录读取失败:快照不完整,不能宣称近期没有待恢复会话
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [], partial: true }),
  })
  assert.equal(result.source, 'partial')
  assert.equal(result.complete, false, '快照不完整不能宣称扫完')
})

test('目录部分可读但仍有候选时也不收工', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = name => name === 'sessionPersistence' ? { stat: async id => ({ header: { id } }) } : base(name)
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), now: () => NOW,
    createUserMessage: options => ({ id: 'auto-1', ...options }),
    scanDirectory: () => ({ items: [{ id: 's1', mtimeMs: NOW }], partial: true }),
  })
  assert.deepEqual(h.sent.map(item => item.id), ['s1'])
  assert.equal(result.source, 'partial')
  assert.equal(result.complete, false)
  assert.equal(result.incompleteReason, '候选快照不完整')
})

test('持久层缺路径或产物消失时用尾态查漏，不越过时窗、归档和子会话限制', async () => {
  const stale = danglingTail.map(item => ({ ...item, time: NOW - DEFAULTS.freshMs - 1 }))
  const records = [
    record('missing', danglingTail, { createdAt: 0 }), record('gone', danglingTail),
    record('stale', stale), record('closed', closedTail), record('archived', danglingTail),
    record('child', danglingTail, { origin: 'subagent' }),
    record('legacy', danglingTail, { parentSession: 'missing', delegationDepth: 1 }),
  ]
  const observed = []
  const h = createHarness({ records, archived: ['archived'], onObserve: id => observed.push(id) })
  const base = h.ctx.get.bind(h.ctx)
  let lists = 0
  const persistence = { async list() {
    lists++
    return records.map(({ header }) => ({
      header, location: header.id === 'gone' ? { path: join(process.env.DSH_HOME, 'gone.jsonl') } : undefined,
    }))
  } }
  h.ctx.get = name => name === 'sessionPersistence' ? persistence : base(name)
  const options = {
    ctx: h.ctx, config: resolveConfig({ scanLimit: 1 }), now: () => NOW, scanProgress: {},
    createUserMessage: options => ({ id: 'auto-1', ...options }), scanDirectory: () => undefined,
  }
  let result = await scanStoredSessions(options)
  for (let batch = 1; result.nextBatch && batch < records.length; batch++) result = await scanStoredSessions(options)
  assert.deepEqual(h.sent.map(item => item.id).sort(), ['gone', 'missing'])
  assert.deepEqual(observed.sort(), ['closed', 'gone', 'missing', 'stale'])
  assert.equal(lists, 1)
  assert.equal(result.retryDiscovery, undefined)
  assert.equal(result.retry, undefined)
  assert.equal(result.remaining, 0)
  assert.equal(result.source, 'partial')
  assert.equal(result.complete, false)
})

test('目录不可用且持久层给出空快照:没有候选可判', async () => {
  const h = createHarness({ records: [] })
  const base = h.ctx.get.bind(h.ctx)
  // 持久层能连上但列出空快照:服务尚未就绪的典型形态,标记为未扫完
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] } } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.source, 'persistence')
  assert.equal(result.listed, 0)
})

test('目录与持久层都不可用时全量回退', async () => {
  const h = createHarness({ records: [] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.source, 'query')
  assert.equal(result.listed, 0)
})

test('候选多于本轮恢复上限时不算扫完', async () => {
  const h = createHarness({ records: [record('s1', danglingTail), record('s2', danglingTail), record('s3', danglingTail)] })
  const items = ['s1', 's2', 's3'].map((id) => ({ id, path: `p/${id}`, mtimeMs: NOW }))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ scanLimit: 1 }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items, partial: false }),
  })
  assert.equal(result.resumed, 1)
  assert.equal(result.complete, false, '还有候选未处理,不能宣称扫完')
  assert.equal(result.complete, false, '还有候选未扫')
})

test('持久层读会话头失败时不算快照完整', async () => {
  const h = createHarness({ records: [] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] }, async stat() { throw new Error('service not ready') } } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [{ id: 's1', path: 'p/s1', mtimeMs: NOW }], partial: false }),
  })
  assert.equal(result.source, 'partial', '服务读失败不能让候选静默消失')
  assert.equal(result.complete, false)
})

test('拿不到会话头时不凭 id 伪装主会话恢复', async () => {
  const h = createHarness({ records: [record('s1', danglingTail, { origin: 'subagent' })] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] }, async stat() { return undefined } } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [{ id: 's1', path: 'p/s1', mtimeMs: NOW }], partial: false }),
  })
  assert.equal(result.resumed, 0, '无法判定子会话身份时不得恢复')
  assert.equal(h.sent.length, 0)
  assert.equal(result.source, 'directory', '拿不到头部不等于读取失败,不该误报快照不完整')
})

test('会话根目录不存在时视为权威空快照', async () => {
  const { mkdtempSync: mkdtemp } = await import('node:fs')
  const { tmpdir: temp } = await import('node:os')
  const { join: joinPath } = await import('node:path')
  // 新装或被清空:home 下没有 sessions 目录
  const home = mkdtemp(joinPath(temp(), 'keep-working-nodir-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.deepEqual(found.items, [])
    assert.equal(found.partial, false, '目录不存在等于没有会话,不是读取失败')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('目录命中且能读到会话头时按头部信息恢复', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? {
    async list() { return [] },
    async stat(id) { return { header: { id, agentPreset: 'default' }, eventCount: danglingTail.length } },
  } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [{ id: 's1', path: 'p/s1', mtimeMs: NOW }], partial: false }),
  })
  assert.equal(result.resumed, 1, '目录命中且头部可读时应恢复')
  assert.equal(result.source, 'directory')
  assert.deepEqual(h.resumed, ['s1'])
})

test('会话头没有 preset 时仍按主会话恢复', async () => {
  // 老会话的头部可能没有 agentPreset:这不影响是不是子会话的判定
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? {
    async list() { return [] },
    async stat(id) { return { header: { id }, eventCount: danglingTail.length } },
  } : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items: [{ id: 's1', path: 'p/s1', mtimeMs: NOW }], partial: false }),
  })
  assert.equal(result.resumed, 1, '缺少 preset 不是跳过候选的理由')
})

test('部分会话头读取失败仍算快照不完整', async () => {
  const h = createHarness({ records: [record('s1', danglingTail), record('s2', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? {
    async list() { return [] },
    async stat(id) {
      if (id === 's2') throw new Error('read failed')
      return { header: { id, agentPreset: 'default' }, eventCount: danglingTail.length }
    },
  } : base(name))
  const items = ['s1', 's2'].map((id) => ({ id, path: `p/${id}`, mtimeMs: NOW }))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => ({ items, partial: false }),
  })
  assert.equal(result.source, 'partial', '只要有一个读失败,快照就不完整')
  assert.equal(result.complete, false)
})

test('会话根路径不是目录时交给持久层回退', async () => {
  const { mkdtempSync: mkdtemp, writeFileSync } = await import('node:fs')
  const { tmpdir: temp } = await import('node:os')
  const { join: joinPath } = await import('node:path')
  const home = mkdtemp(joinPath(temp(), 'keep-working-notdir-'))
  // sessions 是普通文件:ENOTDIR 不同于 ENOENT,不能当成"没有会话"
  writeFileSync(joinPath(home, 'sessions'), 'x')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(await listFreshByDirectory(resolveConfig(), NOW), undefined, '非 ENOENT 应回退持久层')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('会话根目录不存在时整轮扫描直接收工', async () => {
  const { mkdtempSync: mkdtemp } = await import('node:fs')
  const { tmpdir: temp } = await import('node:os')
  const { join: joinPath } = await import('node:path')
  const home = mkdtemp(joinPath(temp(), 'keep-working-settle-'))
  const h = createHarness({ records: [] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence' ? { async list() { return [] }, async stat() { return undefined } } : base(name))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // 走真实的 listFreshByDirectory:根目录不存在必须让整轮直接收工,而不是回退持久层重试
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
    })
    assert.equal(result.source, 'directory')
    assert.equal(result.complete, true, '没有会话目录就是没有会话')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('单个产物缺失不算快照不完整', async () => {
  const { mkdtempSync: mkdtemp, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir: temp } = await import('node:os')
  const { join: joinPath } = await import('node:path')
  const home = mkdtemp(joinPath(temp(), 'keep-working-partial-'))
  const dir = joinPath(home, 'sessions', 'ws', 'session-a')
  mkdirSync(dir, { recursive: true })
  // 只有非 zstd 形态的产物:可能是别的后端或旧代际,属常态
  writeFileSync(joinPath(dir, 'session.v4.jsonl'), 'x')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.equal(found.partial, false, '缺少 zstd 产物不代表目录不可读')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('未闭合的存储会话被物化并补一条恢复消息', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.resumed, ['s1'])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].via, 'followup')
  assert.equal(h.sent[0].message.source.kind, 'keep-working:resume')
})

test('已结案的会话不恢复', async () => {
  const h = createHarness({ records: [record('s1', closedTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('没闭合即使已输出 TASK_DONE:仍恢复中断', async () => {
  const h = createHarness({ records: [record('s1', closedDanglingTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].message.content[0].text, DEFAULTS.restartText, '重启恢复用独立文案')
})

test('未闭合即使已有 present:仍恢复中断', async () => {
  const events = [...danglingTail, presented(4, TURN)]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].message.content[0].text, DEFAULTS.restartText, '重启恢复用独立文案')
})

test('interrupted 即使已输出 TASK_DONE:仍恢复中断', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '结论\nTASK_DONE'),
    turnEnd(4, TURN, { kind: 'interrupted' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].message.content[0].text, DEFAULTS.restartText, '重启恢复用独立文案')
})

test('宿主重启取消即使已输出 TASK_DONE:仍恢复中断', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '结论\nTASK_DONE'),
    turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('账号态失效取消即使已输出 TASK_DONE:仍恢复中断', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '结论\nTASK_DONE'),
    turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'hook' } }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].message.content[0].text, DEFAULTS.restartText)
})

test('重启恢复文案可单独配置,且不吞掉截断 / 空回合的专项文案', async () => {
  const interrupted = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '话说到一半'),
    turnEnd(4, TURN, { kind: 'interrupted' }),
  ]
  const truncated = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '话说到一半'),
    turnEnd(4, TURN, { kind: 'max-tokens' }),
  ]
  const custom = resolveConfig({}, { restartText: '[keepWork] 继续,dsh 刚重启' })

  const interruptedRun = createHarness({ records: [record('s1', interrupted)] })
  await scanStoredSessions({
    ctx: interruptedRun.ctx,
    config: custom,
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(interruptedRun.sent[0].message.content[0].text, '[keepWork] 继续,dsh 刚重启')

  const truncatedRun = createHarness({ records: [record('s1', truncated)] })
  await scanStoredSessions({
    ctx: truncatedRun.ctx,
    config: custom,
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(truncatedRun.sent[0].message.content[0].text, DEFAULTS.continueTextMaxTokens)
})

test('冷启动错误回合:请求结构与上游错误都重试', async () => {
  const errorTail = (code, message) => [
    turnStart(1, TURN),
    userMessage(2),
    turnEnd(3, TURN, { kind: 'error', error: { code, message } }),
  ]
  const scan = async (tail, config) => {
    const h = createHarness({ records: [record('s1', tail)] })
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config,
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    return { result, h }
  }

  const structured = await scan(
    errorTail('CONTEXT_WINDOW_EXCEEDED', 'the request failed'),
    resolveConfig(),
  )
  assert.equal(structured.result.resumed, 1)
  assert.equal(structured.h.sent.length, 1)

  const upstream = await scan(errorTail('AUTH', 'invalid api key'), resolveConfig())
  assert.equal(upstream.result.resumed, 1)
  assert.equal(upstream.h.sent.length, 1)
})

test('正常结束且已 present 的会话不恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '完成'),
    presented(4, TURN),
    turnEnd(5, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('失败回合即使已 present:不结案,仍恢复', async () => {
  for (const reason of [{ kind: 'max-tokens' }, { kind: 'error', error: { code: 'EMPTY_RESPONSE', message: 'no content' } }]) {
    const tail = [
      turnStart(1, TURN),
      userMessage(2),
      presented(3, TURN),
      turnEnd(4, TURN, reason),
    ]
    const h = createHarness({ records: [record('s1', tail)] })
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    assert.equal(result.resumed, 1, `${reason.kind}: 交付过文件不等于过程走完`)
    assert.equal(h.sent.length, 1)
  }
})

test('max-tokens 回合的 present 不结案,仍恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    presented(3, TURN),
    assistant(4, TURN, '进展 1'),
    assistant(5, TURN, '进展 2'),
    assistant(6, TURN, '进展 3'),
    assistant(7, TURN, '进展 4'),
    assistant(8, TURN, '进展 5'),
    assistant(9, TURN, '进展 6'),
    assistant(10, TURN, '进展 7'),
    assistant(11, TURN, '进展 8'),
    assistant(12, TURN, '进展 9'),
    assistant(13, TURN, '进展 10'),
    turnEnd(14, TURN, { kind: 'max-tokens' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('present 之后改别的文件但末步无可见文本:仍恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    presented(3, TURN),
    event(4, 'tool/call', { turn: TURN, step: 1, callId: 'c-4', name: 'edit', arguments: '{"file_path":"docs/plan.md"}' }),
    turnEnd(5, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('上一回合的 done 不当作新回合的结案', async () => {
  const events = [
    turnStart(1, 1),
    userMessage(2),
    assistant(3, 1, '结论\nTASK_DONE'),
    turnEnd(4, 1, { kind: 'completed' }),
    turnStart(5, 2),
    userMessage(6),
  ]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('写入且无可见回答的正常结束会话仍按空回合恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    event(3, 'tool/call', {
      turn: TURN,
      step: 1,
      callId: 'c-3',
      name: 'write',
      arguments: JSON.stringify({ file_path: 'C:/tmp/restart-watchdog.ps1' }),
    }),
    turnEnd(4, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].message.content[0].text, /没有可见输出/)
})

test('写入但有可见回答的会话重启不恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    event(3, 'tool/call', {
      turn: TURN,
      step: 1,
      callId: 'c-3',
      name: 'write',
      arguments: JSON.stringify({ file_path: 'C:/tmp/restart-watchdog.ps1' }),
    }),
    assistant(4, TURN, '结论'),
    turnEnd(5, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('末步只剩思考的会话重启仍恢复:写入过也按空回合', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    event(3, 'tool/call', {
      turn: TURN,
      step: 1,
      callId: 'c-3',
      name: 'write',
      arguments: JSON.stringify({ file_path: 'C:/tmp/restart-watchdog.ps1' }),
    }),
    assistant(4, TURN, '先说明在改什么'),
    reasoningOnly(5, TURN),
    turnEnd(6, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('末步只剩思考的会话重启仍恢复:没写文件按空回合', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '先说明在查什么'),
    reasoningOnly(4, TURN),
    turnEnd(5, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('有可见回答的正常结束会话不恢复', async () => {
  const h = createHarness({ records: [record('s1', openTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

// 对齐宿主 runMaintenance：维护中只记唤醒，退出后才按原位领取整批步骤输入和一条回合输入。
function backlogHarness(events, nextTurn, nextStep = [], options = {}) {
  const h = createHarness({ records: [record('s1', events, options.header)], ...options })
  const batches = []
  const pulses = []
  const removed = []
  const resume = h.ctx.agents.resume
  h.ctx.agents.resume = async (input) => {
    const { agent } = await resume(input)
    const inbox = agent.inbox
    inbox.nextTurn = nextTurn.slice()
    inbox.nextStep = nextStep.slice()
    let maintaining = false
    let wake = false
    agent.runMaintenance = async task => {
      maintaining = true
      try { return await task(new AbortController().signal) } finally {
        maintaining = false
        while (wake && (inbox.nextStep.length || inbox.nextTurn.length)) {
          const batch = inbox.nextStep.splice(0)
          if (inbox.nextTurn.length) batch.push(inbox.nextTurn.shift())
          batches.push(batch)
        }
        wake = false
      }
    }
    agent.steer = message => {
      assert.ok(maintaining)
      pulses.push(message)
      inbox.nextStep.push(message)
      wake = true
    }
    inbox.remove = id => {
      removed.push(id)
      const i = inbox.nextStep.findIndex(m => m.id === id)
      if (i < 0) return false
      inbox.nextStep.splice(i, 1)
      return true
    }
    options.onMaterialize?.(agent)
    return { agent }
  }
  const scan = (extra) => scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: input => ({ id: 'pulse', ...input }),
    now: () => NOW, scanDirectory: () => undefined, ...extra,
  })
  return { ...h, scan, batches, pulses, removed }
}

for (const kind of ['user', undefined, 'legacy', 'shutdown', 'disposed', 'parent', 'hook']) {
  for (const queued of [false, true]) {
    test(`KEEP-02 冷扫 ${kind}、${queued ? '原队列' : '空队列'}：只有明确宿主中断可恢复`, async () => {
      const a = queuedMessage('A')
      const events = [...danglingTail, ...(queued ? [inboxSpliced(4, 'next-turn', [a])] : []),
        turnEnd(queued ? 5 : 4, TURN, { kind: 'aborted', ...(kind && { reason: { kind } }) })]
      const h = backlogHarness(events, queued ? [a] : [])
      const allowed = ['disposed', 'parent', 'hook'].includes(kind)
      const result = await h.scan()
      assert.equal(result.resumed, Number(allowed))
      assert.equal(h.sent.length, Number(allowed && !queued))
      assert.deepEqual(h.batches, allowed && queued ? [[a]] : [])
      if (!allowed) assert.deepEqual(h.resumed, [])
    })
  }
}

for (const queued of [false, true]) {
  test(`KEEP-03 物化后实际为子会话时不${queued ? '唤醒' : '补发'}`, async () => {
    const a = queuedMessage('A')
    const h = backlogHarness([...danglingTail, ...(queued ? [inboxSpliced(4, 'next-turn', [a])] : [])],
      queued ? [a] : [], [], { onMaterialize(agent) { agent.session.header = { origin: 'subagent' } } })
    await h.scan()
    assert.deepEqual([h.sent, h.pulses], [[], []])
  })
}

test('KEEP-04 继承父失败不补发，自身失败及普通重开仍可补发', async () => {
  const failed = [...danglingTail, turnEnd(4, TURN, { kind: 'error' })]
  const cut = event(5, 'session/end-seed', { inherited: true })
  for (const [tail, count] of [
    [[cut], 0], [[event(5, 'session/end-seed', {})], 1],
    [[cut, turnStart(6, TURN + 1), userMessage(7), turnEnd(8, TURN + 1, { kind: 'error' })], 1],
  ]) {
    const h = backlogHarness([...failed, ...tail], [], [], { header: { origin: 'side', parentSession: 'root' } })
    await h.scan()
    assert.equal(h.sent.length, count)
  }
})

for (const queued of [false, true]) {
  test(`KEEP-05 prepared 合成中断，物化后同序号实际为停止，不${queued ? '唤醒' : '补发'}`, async () => {
    const a = queuedMessage('A')
    const prefix = [...danglingTail, ...(queued ? [inboxSpliced(4, 'next-turn', [a])] : [])]
    const prepared = [...prefix, turnEnd(prefix.length + 1, TURN, { kind: 'interrupted' })]
    const live = [...prefix, turnEnd(prefix.length + 1, TURN, { kind: 'aborted', reason: { kind: 'user' } })]
    const h = backlogHarness(prepared, queued ? [a] : [])
    h.ctx.get('sessionQuery').observeSession = async id => ({
      header: { id }, cursor: prepared.length,
      ...(h.agentsById.has(id) ? { source: 'live', events: live } : { source: 'prepared', events: prepared }),
    })
    const result = await h.scan()
    assert.equal(result.resumed, 0)
    assert.deepEqual([h.sent, h.pulses], [[], []])
    assert.deepEqual(h.agentsById.get('s1').inbox.nextTurn, queued ? [a] : [])
  })
}

for (const change of ['归档', '切为子代理', '替换代理']) {
  test(`KEEP-03 补发已受理时${change}，不重投也不再写目标`, async () => {
    const archived = []
    const writes = []
    const h = backlogHarness(danglingTail, [], [], {
      archived,
      goals: { get: () => ({ id: 'g', revision: 1, phase: 'paused' }), resume: (_, ref) => writes.push(ref) },
      onMaterialize(agent) {
        const send = agent.followup
        agent.followup = message => {
          send(message)
          if (change === '归档') archived.push(agent.id)
          if (change === '切为子代理') agent.session.header = { origin: 'subagent' }
          if (change === '替换代理') h.agentsById.set(agent.id, { ...agent })
        }
      },
    })
    await h.scan()
    assert.equal(h.sent.length, 1)
    assert.deepEqual(writes, [])
  })
}

test('KEEP-05 消息构造期间收到停止，旧扫描不得发送或恢复目标', async () => {
  const history = [...danglingTail, turnEnd(4, TURN, { kind: 'error' })]
  const resumed = []
  const h = backlogHarness(history, [], [], { goals: {
    get: () => ({ id: 'g', revision: 1, phase: 'paused' }), resume: (_, ref) => resumed.push(ref),
  } })
  await h.scan({ createUserMessage(input) {
    history.push(turnStart(5, TURN + 1), turnEnd(6, TURN + 1, { kind: 'aborted', reason: { kind: 'user' } }))
    h.agentsById.get('s1').session.seq = 7
    return { id: 'stale', ...input }
  } })
  assert.deepEqual([h.sent, resumed], [[], []])
})

for (const [label, tail] of [['已结案', closedTail], ['有回答', openTail], ['首轮尚未开始', []],
  ['未闭合', danglingTail], ['最终错误', [...danglingTail, turnEnd(4, TURN, { kind: 'error' })]]]) {
  test(`重启积压：${label}，按原 ID 领取 S+A、B，无模型可见补发`, async () => {
    const [a, b, s] = ['A', 'B', 'S'].map(id => queuedMessage(id, id))
    const events = [...tail, inboxSpliced(5, 'next-turn', [a, b]), inboxSpliced(6, 'next-step', [s])]
    const h = backlogHarness(events, [a, b], [s])
    const result = await h.scan()
    assert.equal(result.resumed, 1)
    assert.deepEqual(h.batches, [[s, a], [b]])
    assert.equal(h.batches[0][1], a)
    assert.equal(h.pulses.length, 1)
    assert.equal(h.pulses[0].source.kind, 'keep-working:boot-wake')
    assert.deepEqual(h.pulses[0].content, [])
    assert.deepEqual(h.removed, ['pulse'])
    assert.deepEqual(h.sent, [])
    assert.equal((await h.scan()).resumed, 0)
    assert.equal(h.pulses.length, 1)
  })
}

for (const [label, tail, phase] of [
  ['中断', danglingTail, 'active'],
  ['正常收尾', closedTail, 'active'],
  ['已暂停', danglingTail, 'paused'],
  ['已阻塞', danglingTail, 'blocked'],
]) {
  test(`重启积压：${label}，唤醒原输入不依赖目标服务`, async () => {
    const input = queuedMessage('A')
    const goal = { id: 'g1', revision: 3, phase, activation: 'disarmed' }
    const events = [...tail, event(5, 'goal/change', { operation: 'create', goal }), inboxSpliced(6, 'next-turn', [input])]
    const calls = []
    const h = backlogHarness(events, [input], [], { goals: {
      get() { calls.push('get'); return goal },
      resume: () => calls.push('resume'),
    } })
    assert.equal((await h.scan()).resumed, 1)
    assert.deepEqual(h.batches, [[input]])
    assert.deepEqual(h.sent, [])
    assert.deepEqual(calls, [])
  })
}

for (const [label, reason] of [
  ['仍在运行', undefined],
  ['被用户停止', { kind: 'aborted', reason: { kind: 'user' } }],
  ['开步前报错', { kind: 'error', error: { code: 'UNKNOWN', message: 'no provider/model' } }],
]) {
  test(`重启积压：唤醒后新轮${label}，不补发也不改动宿主退回的输入`, async () => {
    const input = queuedMessage('A')
    const events = [...danglingTail, inboxSpliced(4, 'next-turn', [input])]
    const h = backlogHarness(events, [input], [], {
      onMaterialize(agent) {
        const run = agent.runMaintenance
        agent.runMaintenance = async task => {
          const result = await run(task)
          events.push(turnStart(5, TURN + 1), inboxSpliced(6, 'next-turn', [], 0, 1))
          if (reason) {
            agent.inbox.nextTurn.push(input)
            events.push(inboxSpliced(7, 'next-turn', [input]), turnEnd(8, TURN + 1, reason))
          }
          agent.session.seq = events.at(-1).seq + 1
          return result
        }
      },
    })
    assert.equal((await h.scan()).resumed, 1)
    assert.deepEqual(h.batches, [[input]])
    assert.deepEqual(h.agentsById.get('s1').inbox.nextTurn, reason ? [input] : [])
    assert.deepEqual(h.sent, [])
    assert.equal(h.pulses.length, 1)
  })
}

test('重启积压：上次已领取但未开步，宿主物化后退回原 ID，旧补发回执不挡领取', async () => {
  const a = queuedMessage('A')
  const b = queuedMessage('B')
  const events = [inboxSpliced(1, 'next-turn', [a, b]), turnStart(2, TURN),
    inboxSpliced(3, 'next-turn', [], 0, 1), turnEnd(4, TURN, { kind: 'interrupted' })]
  const h = backlogHarness(events, [a, b], [], { onMaterialize(agent) {
    events.push({ ...inboxSpliced(5, 'next-turn', [a]), time: Date.now() })
    agent.session.seq++
  } })
  const result = await h.scan({ isRealtimeRecovering: () => true, recoverFromScan: () => assert.fail('不重放回执') })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.batches, [[a], [b]])
})

test('重启积压：只剩中断前的未开步领取，物化后按宿主退回事件重判', async () => {
  const a = queuedMessage('A')
  for (const inherited of [true, false]) {
    const events = [inboxSpliced(1, 'next-turn', [a]), turnStart(2, TURN),
      inboxSpliced(3, 'next-turn', [], 0, 1), turnEnd(4, TURN, { kind: 'interrupted' }),
      event(5, 'session/end-seed', inherited ? { inherited } : {})]
    const h = backlogHarness(events, inherited ? [] : [a])
    const query = h.ctx.get('sessionQuery')
    const restored = { ...inboxSpliced(6, 'next-turn', [a]), time: Date.now() }
    query.observeSession = async () => {
      const agent = h.ctx.agents.get('s1')
      const latest = agent && !inherited ? [...events, restored] : events
      return { events: latest, cursor: latest.at(-1).seq }
    }
    const resume = h.ctx.agents.resume
    h.ctx.agents.resume = async input => {
      const result = await resume(input)
      if (!inherited) result.agent.session.seq++
      return result
    }
    await h.scan({ isRealtimeRecovering: () => true })
    assert.deepEqual(h.batches, inherited ? [] : [[a]])
    assert.deepEqual(h.sent, [])
  }
})

test('重启积压：物化期间出现同 ID 的本进程修改或新轮，必须重读并让行', async () => {
  const a = queuedMessage('A')
  const replacement = inboxSpliced(6, 'next-turn', [a], 0, 1)
  replacement.data.outcome = 'canceled'
  for (const change of [replacement, turnStart(6, TURN + 1)]) {
    const events = [...closedTail, inboxSpliced(5, 'next-turn', [a])]
    const h = backlogHarness(events, [a], [], { onMaterialize(agent) { agent.session.seq++ } })
    const query = h.ctx.get('sessionQuery')
    let reads = 0
    query.observeSession = async () => ++reads === 1 ? { events, cursor: 5 } :
      { events: [...events, { ...change, time: Date.now() }], cursor: 6 }
    await h.scan()
    assert.equal(reads, 2)
    assert.deepEqual(h.pulses, [])
    assert.deepEqual(h.sent, [])
  }
})

test('重启积压：用户已选不继续，冷扫不再唤醒该次报错的原输入', async () => {
  const input = queuedMessage('A')
  const events = [...danglingTail, inboxSpliced(4, 'next-turn', [input]), turnEnd(5, TURN, { kind: 'error' })]
  const h = backlogHarness(events, [input])
  const result = await h.scan({ isRetryStopped: (id, observed) => id === 's1' && observed.at(-1).seq === 5 })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.pulses, [])
  assert.deepEqual(h.batches, [])
})

test('重启积压：不继续后新增又撤回的真人输入不能解除停手', async () => {
  const input = queuedMessage('A')
  const extra = queuedMessage('H')
  const stopped = { id: 's1', seq: 5, turn: TURN, dueAt: NOW, cancelled: true, userStopped: true }
  const events = [...danglingTail, inboxSpliced(4, 'next-turn', [input]), turnEnd(5, TURN, { kind: 'error' }),
    inboxSpliced(6, 'next-turn', [extra]), inboxSpliced(7, 'next-turn', [], 0, 1)]
  const h = backlogHarness(events, [input])
  const ctx = { ...h.ctx, on: () => () => {} }
  const engine = createEngine({
    ctx, config: resolveConfig(), createUserMessage: () => ({}),
    journal: { list: () => [stopped], put() {}, remove() {} },
  })
  engine.attach()
  try {
    const result = await h.scan({ ctx, isRetryStopped: engine.isRetryStopped })
    assert.equal(result.resumed, 0)
    assert.deepEqual(h.batches, [])
    assert.equal(h.agentsById.size, 0, '已停止的积压不应触发物化')
  } finally {
    engine.dispose()
  }
})

test('重启积压：旧回执已占用且仅剩原恢复消息，直接领取而非重复补发', async () => {
  const old = { ...queuedMessage('R'), source: { kind: 'keep-working:resume' } }
  const h = backlogHarness([...closedTail, inboxSpliced(5, 'next-turn', [old])], [old])
  const result = await h.scan({ isRealtimeRecovering: () => true, recoverFromScan: () => assert.fail('不能补发') })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.batches, [[old]])
  assert.deepEqual(h.sent, [])
})

test('重启积压：回灌及原停轮提示可执行，仅上下文或临时信号不单独开轮', async () => {
  for (const [source, expected] of [
    [{ kind: 'agent-message' }, 1], [{ kind: 'subagent-settled' }, 1], [{ kind: 'user' }, 1],
    [{ kind: 'user-question-reply', outcome: 'answered' }, 1],
    [{ kind: 'keep-working:reminder', form: 'notice', stopTurn: TURN }, 1],
    [{ kind: 'runtime-context' }, 0], [{ kind: 'keep-working:boot-wake' }, 0],
    [{ kind: 'keep-working:reminder' }, 0], [{ kind: 'other', stopTurn: TURN }, 0],
  ]) {
    const m = { ...queuedMessage(5), source }
    const h = backlogHarness([...closedTail, inboxSpliced(5, 'next-step', [m])], [], [m])
    assert.equal((await h.scan()).resumed, expected, source.kind)
    assert.deepEqual(h.batches, expected ? [[m]] : [])
  }
})

test('重启积压：本进程输入、撤回后旧裁决、主动取消和不合格会话均不点火', async () => {
  const a = queuedMessage('A')
  const old = inboxSpliced(5, 'next-turn', [a])
  const recent = { ...old, time: Date.now() }
  const withdrawn = inboxSpliced(6, 'next-turn', [], 0, 1)
  withdrawn.data.outcome = 'canceled'
  const stopped = turnEnd(6, TURN, { kind: 'aborted', reason: { kind: 'user' } })
  for (const [events, options] of [
    [[...closedTail, recent]], [[...closedTail, old, { ...turnStart(6, TURN + 1), time: Date.now() }]],
    [[...closedTail, old, withdrawn]],
    [[...danglingTail, old, stopped]], [[...closedTail, { ...old, time: NOW - DEFAULTS.freshMs - 1 }]],
    [[...closedTail, old], { archived: ['s1'] }], [[...closedTail, old], { header: { origin: 'subagent' } }],
    [[...closedTail, old], { onMaterialize: agent => { agent.status = 'running' } }],
    [[...closedTail, old], { onMaterialize: agent => { agent.inbox.nextTurn[0] = queuedMessage('B') } }],
  ]) {
    const h = backlogHarness(events, [a], [], options)
    await h.scan()
    assert.deepEqual(h.pulses, [])
    assert.deepEqual(h.sent, [])
  }
})

test('重启积压：构造期间归档、失效或输入 ID 冲突时，不操作任何原输入', async () => {
  for (const mode of ['archive', 'cancel', 'collision', 'input']) {
    const a = queuedMessage('A')
    const archived = []
    const h = backlogHarness([...closedTail, inboxSpliced(5, 'next-turn', [a])], [a], [], { archived })
    const controller = new AbortController()
    await h.scan({ signal: controller.signal, createUserMessage: input => {
      if (mode === 'archive') archived.push('s1')
      if (mode === 'cancel') controller.abort()
      if (mode === 'input') h.ctx.agents.get('s1').inbox.nextStep.push(queuedMessage('late'))
      return { id: mode === 'collision' ? a.id : 'new', ...input }
    } })
    assert.deepEqual(h.pulses, [])
    assert.deepEqual(h.removed, [])
    assert.deepEqual(h.ctx.agents.get('s1').inbox.nextTurn, [a])
  }
})

test('重启积压：维护竞争按候选重试，不记为独立补发', async () => {
  const a = queuedMessage('A')
  const h = backlogHarness([...closedTail, inboxSpliced(5, 'next-turn', [a])], [a], [], { onMaterialize(agent) {
    const run = agent.runMaintenance
    agent.runMaintenance = () => { agent.runMaintenance = run; throw Error('已有维护任务') }
  } })
  const options = { scanProgress: {}, recoverFromScan: () => assert.fail('不得登记补发') }
  assert.equal((await h.scan(options)).retry, true)
  assert.equal((await h.scan(options)).resumed, 1)
  assert.deepEqual(h.batches, [[a]])
  assert.equal(h.pulses.length, 1)
})

test('未闭合回合内已删除的输入不阻塞，运行时注入仍算排队', () => {
  const queued = queuedMessage(1)
  const events = [
    { seq: 1, time: 1_000, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [queued] } },
    { seq: 2, time: 2_000, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  ]
  events.push({ seq: 3, time: 3_000, type: 'agent/inbox/spliced', data: {
    target: 'next-step', start: 0, removedCount: 0, inserted: [{ ...queued, source: { kind: 'agent-instructions' } }],
  } })
  assert.equal(hasPendingInput(events.slice(0, 2)), false)
  assert.equal(hasPendingInput(events), true)
})

test('next-step 不排除提醒或上下文，全部领取后才为空', () => {
  const events = [
    { ...stepInput(1, 'keep-working:wake'), time: NOW - 2 },
    { ...stepInput(2, 'keep-working:resume'), time: NOW - 1 },
    stepInput(3, 'keep-working:reminder'),
    stepInput(4, 'runtime-context'),
  ]
  const before = structuredClone(events)
  assert.equal(hasPendingInput(events), true)
  const removed = [...events, inboxSpliced(5, 'next-step', [], 2, 2)]
  assert.equal(hasPendingInput(removed), true)
  assert.equal(hasPendingInput([...removed, inboxSpliced(6, 'next-step', [], 0, 2)]), false)
  assert.deepEqual(events, before)
})

test('失败终态和正常结束同样给 next-step 子 agent 回灌让行', () => {
  const relay = { id: 'r1', role: 'user', content: [], source: { kind: 'subagent-settled' } }
  const errorTail = [...openTail.slice(0, 3), turnEnd(4, TURN, { kind: 'error', error: { code: 'X', message: 'x' } }), inboxSpliced(5, 'next-step', [relay])]
  assert.equal(hasPendingInput(errorTail), true)
  const completedTail = [...openTail.slice(0, 3), turnEnd(4, TURN, { kind: 'completed' }), inboxSpliced(5, 'next-step', [relay])]
  assert.equal(hasPendingInput(completedTail), true)
})

test('未闭合回合带真人积压，物化后队列已空时不补发', async () => {
  const events = [...danglingTail, inboxSpliced(4, 'next-turn', [queuedMessage(4)])]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
})

test('next-step 仅上下文不物化，真人插话物化后已不在队则不补发', async () => {
  const context = [{ id: 'c-1', role: 'user', content: [], source: { kind: 'runtime-context' } }]
  const withContext = createHarness({
    records: [record('s1', [...openTail, inboxSpliced(5, 'next-step', context)])],
  })
  const contextResult = await scanStoredSessions({
    ctx: withContext.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(contextResult.resumed, 0)
  assert.deepEqual(withContext.resumed, [])

  const withSteering = createHarness({
    records: [record('s1', [...openTail, inboxSpliced(5, 'next-step', [queuedMessage(5)])])],
  })
  const steeringResult = await scanStoredSessions({
    ctx: withSteering.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(steeringResult.resumed, 0)
  assert.deepEqual(withSteering.resumed, ['s1'])
  assert.deepEqual(withSteering.sent, [])
})

for (const kind of ['keep-working:wake', 'keep-working:resume', 'subagent-settled', 'agent-message']) {
  test(`冷扫失败和空回合：next-step ${kind} 不再留队则不补，撤回不复活，新边界可恢复`, async () => {
    const h = createHarness({ records: [
      record('error', [...danglingTail, turnEnd(4, TURN, { kind: 'error' }), stepInput(5, kind)]),
      record('silent', [...silentCompletion, stepInput(4, kind)]),
      record('removed', [...silentCompletion, stepInput(4, kind), inboxSpliced(5, 'next-step', [], 0, 1)]),
      record('claimed', [...silentCompletion, stepInput(4, kind), turnStart(5, TURN + 1), inboxSpliced(6, 'next-step', [], 0, 1),
        event(7, 'step/start', { turn: TURN + 1, step: 1 }), event(8, 'user/message', stepInput(4, kind).data.inserted[0]),
        turnEnd(9, TURN + 1, { kind: 'completed' })]),
    ] })
    const result = await scanStoredSessions({
      ctx: h.ctx, config: resolveConfig({ continueTextSilent: '空回合补发' }),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }), now: () => NOW, scanDirectory: () => undefined,
    })
    assert.equal(result.resumed, 1)
    assert.deepEqual(h.sent.map((item) => [item.id, item.via, textOf(item)]), [
      ['claimed', 'followup', '空回合补发'],
    ])
  })
}

test('正常收尾待处理的回灌需要物化复核，普通增量提醒不单独唤醒', async () => {
  const stale = silentCompletion.map((item) => ({ ...item, time: NOW - DEFAULTS.freshMs - 1 }))
  const relay = stepInput(5, 'agent-message')
  const active = event(4, 'goal/change', { operation: 'create', goal: { id: 'g1', revision: 1, phase: 'active' } })
  for (const resumeSilentTurns of [true, false]) {
    const h = createHarness({ records: [
      record('answered', [...openTail, relay]), record('marked', [...closedTail, relay]),
      record('fresh-relay', [...stale, relay]), record('active', [...silentCompletion, active, relay]),
      record('silent', [...silentCompletion, stepInput(4, 'keep-working:reminder')]),
      record('relay', [...silentCompletion, relay]),
    ] })
    const result = await scanStoredSessions({
      ctx: h.ctx, config: resolveConfig({ resumeSilentTurns }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW, scanDirectory: () => undefined,
    })
    assert.equal(result.complete, true)
    assert.deepEqual(h.resumed, ['answered', 'marked', 'fresh-relay', 'active', 'relay'])
    assert.deepEqual(h.sent, [])
  }
})

test('物化期间空回合新增子回灌,重读后不投递', async () => {
  const session = record('s1', silentCompletion)
  const h = createHarness({ records: [session] })
  const resume = h.ctx.agents.resume
  h.ctx.agents.resume = (options) => {
    session.events = [...silentCompletion, stepInput(4, 'subagent-settled')]
    return resume(options)
  }
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.deepEqual(h.sent, [])
})

test('next-step 只有运行时上下文时冷扫不唤醒', async () => {
  const context = [{ id: 'c-1', role: 'user', content: [], source: { kind: 'runtime-context' } }]
  const events = [...openTail.slice(0, 3), turnEnd(4, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }), inboxSpliced(5, 'next-step', context)]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
})

test('用户主动取消的回合即使有排队消息也不恢复', async () => {
  const events = [
    ...openTail.slice(0, 3),
    turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'user' } }),
    inboxSpliced(5, 'next-turn', [queuedMessage(5)]),
  ]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('排队消息本身超出新鲜窗口时不恢复', async () => {
  const stale = [...openTail, inboxSpliced(5, 'next-turn', [queuedMessage(5)])].map((item) => ({
    ...item,
    time: NOW - 2 * 60 * 60_000,
  }))
  const h = createHarness({ records: [record('s1', stale)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

test('子会话不单独恢复', async () => {
  const h = createHarness({ records: [record('s1', danglingTail, { origin: 'subagent' })] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

test('旧格式子会话(parentSession + delegationDepth)不恢复', async () => {
  for (const extra of [
    { parentSession: 'root', delegationDepth: 1 },
    { parentSession: 'root', delegationDepth: 2 },
  ]) {
    const h = createHarness({ records: [record('s1', danglingTail, extra)] })
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    assert.equal(result.resumed, 0)
  }
  const fork = createHarness({ records: [record('s1', danglingTail, { parentSession: 'root', delegationDepth: 0 })] })
  const result = await scanStoredSessions({
    ctx: fork.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1, 'depth 0 是普通 fork,应参与恢复')
})

test('已归档会话不恢复', async () => {
  const h = createHarness({ records: [record('s1', openTail)], archived: ['s1'] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

test('超出新鲜窗口的会话不恢复', async () => {
  const stale = openTail.map((item) => ({ ...item, time: NOW - 2 * 60 * 60_000 }))
  const h = createHarness({ records: [record('s1', stale)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

test('用户主动取消的会话不恢复', async () => {
  const tail = [...openTail.slice(0, 3), turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'user' } })]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

test('未闭合的回合按未结案恢复', async () => {
  const tail = [turnStart(1, TURN), userMessage(2)]
  const h = createHarness({ records: [record('s1', tail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
})

test('scanLimit 限制单轮恢复数量', async () => {
  const records = [
    record('s1', openTail),
    record('s2', danglingTail),
    record('s3', danglingTail),
  ]
  const h = createHarness({ records })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ scanLimit: 2 }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 2)
})

test('物化失败不阻断后续会话', async () => {
  const h = createHarness({ records: [record('s1', openTail)], resumeFails: true })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
})

const blockedTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '做到一半'),
  turnEnd(4, TURN, { kind: 'blocked' }),
]

/** 模型在本回合末行写下阻塞声明:目标落到 blocked,等人开口再推进。 */
const declaredBlockedTail = [
  turnStart(1, TURN),
  userMessage(2),
  assistant(3, TURN, '等子 agent 回报\nTASK_BLOCKED: 等子 agent 回报'),
  turnEnd(4, TURN, { kind: 'completed' }),
]

test('宿主预检拒绝(blocked)按中断恢复', async () => {
  const h = createHarness({ records: [record('s1', blockedTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.deepEqual(h.resumed, ['s1'])
  assert.equal(result.resumed, 1)
  assert.match(h.sent[0].message.content[0].text, /dsh已重启/)
})

test('blocked 但末行已结案:不恢复', async () => {
  const tail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '结论\nTASK_DONE'),
    turnEnd(4, TURN, { kind: 'blocked' }),
  ]
  const h = createHarness({ records: [record('s1', tail)] })
  await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.deepEqual(h.resumed, [])
  assert.equal(h.sent.length, 0)
})

test('blocked 目标与无目标同口径:按普通恢复补消息,扫描不重新武装', async () => {
  const resumedGoals = []
  const goals = {
    get: () => ({
      id: 'g1',
      revision: 2,
      phase: 'blocked',
      activation: 'disarmed',
      blockedReason: { code: 'prompt-rejected', message: 'Goal round was rejected before entering its step.' },
    }),
    resume: (agent, ref) => resumedGoals.push({ agent: agent.id, ref }),
  }
  const h = createHarness({ records: [record('s1', blockedTail)], goals })
  await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ resumeGoals: true }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.deepEqual(resumedGoals, [], '扫描不写目标')
  assert.equal(h.sent.length, 1, '与无目标同口径按普通恢复补消息')
  assert.equal(h.sent[0].via, 'followup')
  assert.match(h.sent[0].message.content[0].text, /dsh已重启/)
})

test('blocked 目标末行已声明阻塞:与无目标同口径按结案跳过', async () => {
  const goal = { id: 'g1', revision: 2, phase: 'blocked', blockedReason: { code: 'needs-input', message: '缺凭据' } }
  const events = [...declaredBlockedTail, event(5, 'goal/change', { operation: 'block', goal })]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ resumeGoals: true }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.complete, true)
  assert.deepEqual(h.resumed, [])
  assert.equal(h.sent.length, 0, '阻塞是模型自己的结案声明,不再点火')
})

const queuedCompletion = [...closedTail, inboxSpliced(5, 'next-turn', [queuedMessage(5)])]
const markedError = [...closedDanglingTail, turnEnd(4, TURN, { kind: 'error' })]

for (const [label, events, phase, via] of [
  ['已结案且排队时不发', queuedCompletion, 'paused', undefined],
  ['空回合仅余子回灌时不发', [...silentCompletion, stepInput(4, 'agent-message')], 'paused', undefined],
  ['active 正常收尾真人排队不发', queuedCompletion, 'active', undefined],
  ['active 正常收尾仅恢复输入不唤醒', [...closedTail, stepInput(5, 'keep-working:resume')], 'active', undefined],
  ['空队列暂停目标只补发消息', danglingTail, 'paused', 'followup'],
  ['active 异常边界不因标记而跳过', markedError, 'active', 'followup'],
]) {
  test(`跨代接管重读尾态与目标:${label}`, async () => {
    const resumedGoals = []
    const goals = {
      get: () => ({ id: 'g1', revision: 9, phase }),
      resume: (_, ref) => resumedGoals.push(ref),
    }
    const h = createHarness({ records: [record('s1', events)], goals })
    const { agent } = await h.ctx.agents.resume({ resumeSessionId: 's1' })
    const pendingTakeovers = new Map([
      ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:max-tokens', at: NOW }],
    ])
    const result = await scanStoredSessions({
      ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW, scanDirectory: () => undefined, pendingTakeovers,
    })
    assert.equal(result.scanned, 0, '由接管项裁决,不回退到候选循环')
    assert.equal(pendingTakeovers.size, 0)
    assert.equal(result.resumed, via === undefined ? 0 : 1)
    assert.deepEqual(h.sent.map((item) => item.via), via === undefined ? [] : [via])
    if (via !== undefined) {
      assert.equal(textOf(h.sent[0]), DEFAULTS.restartText)
      assert.equal(h.sent[0].message.source.kind, 'keep-working:resume')
    }
    assert.deepEqual(resumedGoals, [])
  })
}

test('物化前 active 使带标记的失败回合进入恢复,物化后 paused 按原始结案判定不发', async () => {
  const events = [...markedError, event(5, 'goal/change', { operation: 'create', goal: { id: 'g1', revision: 3, phase: 'active' } })]
  const resumedGoals = []
  const goals = {
    get: () => ({ id: 'g1', revision: 4, phase: 'paused' }),
    resume: (agent, ref) => resumedGoals.push(ref),
  }
  const h = createHarness({ records: [record('s1', events)], goals })
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.deepEqual(h.resumed, ['s1'], '必须先按 active 进入物化,而非见标记即跳过')
  assert.equal(result.complete, true, '复判跳过不是失败重试')
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(resumedGoals, [])
})

test('重启前未闭合，物化后 active + disarmed 只补发消息', async () => {
  const resumedGoals = []
  const goals = {
    get: (agent) => ({ id: 'g1', revision: 4, phase: 'active', activation: 'disarmed', agent: agent.id }),
    resume: (agent, ref) => resumedGoals.push({ agent: agent.id, ref }),
  }
  const events = [...danglingTail, event(4, 'goal/change', { operation: 'pause', goal: { id: 'g1', revision: 3, phase: 'paused' } })]
  const h = createHarness({ records: [record('s1', events)], goals })
  await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ resumeGoals: true }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.deepEqual(h.resumed, ['s1'])
  assert.deepEqual(resumedGoals, [])
  assert.deepEqual(h.sent.map((item) => item.via), ['followup'])
})

for (const [label, options] of [
  ['重启后补记中断', {}],
  ['仅热重载', { currentProcess: true }],
  ['目标恢复关闭', { config: { resumeGoals: false } }],
  ['暂停目标恢复关闭', { config: { resumePausedGoals: false } }],
  ['轮次用尽', { view: { roundsStarted: 9 } }],
  ['用户停止', { stopped: true }],
]) {
  test(`重启补发：${label}，按中断来源决定投递且不写目标`, async () => {
    const start = { ...turnStart(1, TURN), time: options.currentProcess ? Date.now() : NOW }
    const reason = options.stopped ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'interrupted' }
    const events = [start, { ...turnEnd(2, TURN, reason), time: Date.now() }]
    const goal = { id: 'g1', revision: 2, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 9, ...options.view }
    const writes = []
    const h = backlogHarness(events, [], [], { goals: {
      get: () => ({ ...goal }),
      resume: (_, ref) => writes.push(ref),
    } })
    await h.scan({ config: resolveConfig(options.config) })
    assert.deepEqual(h.sent.map(item => item.via), options.stopped ? [] : ['followup'])
    assert.deepEqual(writes, [])
  })
}

test('scanOnBoot 关闭时不扫描', async () => {
  const h = createHarness({ records: [record('s1', openTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ scanOnBoot: false }),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.resumed.length, 0)
})

test('预算用尽时标记未完成', async () => {
  const h = createHarness({ records: [record('s1', openTail), record('s2', danglingTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    budgetMs: 0,
  })
  assert.equal(result.complete, false)
  assert.equal(result.resumed, 0)
})

test('新输入取消已有恢复:冷扫物化期间插入后撤回,零投递零目标写', async () => {
  const base = [turnStart(1, TURN), userMessage(2), turnEnd(3, TURN, { kind: 'error' })]
  let events = base
  const goalWrites = []
  const goals = {
    get: () => ({ id: 'g1', revision: 7, phase: 'paused' }),
    resume: () => goalWrites.push('resume'),
  }
  const h = createHarness({ records: [record('s1', events)], goals })
  const query = h.ctx.get('sessionQuery')
  const observe = query.observeSession
  query.observeSession = async (id, options) => ({
    ...await observe(id, options), events, cursor: events.at(-1)?.seq,
  })
  const resume = h.ctx.agents.resume
  h.ctx.agents.resume = async (options) => {
    const result = await resume(options)
    events = [...base, inboxSpliced(4, 'next-turn', [queuedMessage(4)]), inboxSpliced(5, 'next-turn', [], 0, 1)]
    result.agent.session.seq = events.at(-1).seq + 1
    return result
  }
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined, seen: new Set(),
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(goalWrites, [])
  assert.equal(hasPendingInput(events), true)
})

test('提交点已有队列输入时放弃恢复，不计数也不保留重排', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const pendingTakeovers = new Map()
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    recoverFromScan: (id, events, messageId, submit) => {
      const agent = h.ctx.agents.get(id)
      agent.inbox.nextStep = [{ id: 'new' }]
      return submit() ? 'submitted' : false
    },
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.ctx.agents.get('s1').inbox.nextStep, [{ id: 'new' }])
  assert.equal(pendingTakeovers.has('s1'), false)
  assert.equal(result.complete, true)
})

test('空队列冷扫只用 followup 发送重启文案', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.sent.map(({ via }) => via), ['followup'])
  assert.equal(h.sent[0].message.source.kind, 'keep-working:resume')
  assert.equal(textOf(h.sent[0]), DEFAULTS.restartText)
})

test('接管在提交点遇到新队列消息时零投递零目标写', async () => {
  const events = [turnStart(1, TURN), userMessage(2), turnEnd(3, TURN, { kind: 'interrupted' })]
  const goalWrites = []
  const goals = { get: () => ({ id: 'g1', revision: 7, phase: 'paused' }), resume: () => goalWrites.push('resume') }
  const h = createHarness({ records: [record('s1', events)], goals })
  const { agent } = await h.ctx.agents.resume({ resumeSessionId: 's1' })
  agent.inbox.nextTurn = [queuedMessage(4)]
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0, content: 0, plugin: 0, lastAt: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined, pendingTakeovers,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(goalWrites, [])
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('接管复核尾态正常收尾但队列非空:不写目标不投递', async () => {
  const events = [turnStart(1, TURN), userMessage(2), assistant(3, TURN, 'done'), turnEnd(4, TURN, { kind: 'completed' })]
  const goalWrites = []
  const goals = { get: () => ({ id: 'g1', revision: 7, phase: 'paused' }), resume: () => goalWrites.push('resume') }
  const h = createHarness({ records: [record('s1', events)], goals })
  const { agent } = await h.ctx.agents.resume({ resumeSessionId: 's1' })
  agent.inbox.nextTurn = [queuedMessage(5)]
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0, content: 0, plugin: 0, lastAt: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined, pendingTakeovers,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(goalWrites, [])
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('冷扫与接管不拉起 running 且队列非空的会话', async () => {
  const running = (h) => {
    const agent = { id: 's1', status: 'running', session: { id: 's1', seq: 5 }, inbox: { nextTurn: [queuedMessage(4)], nextStep: [] },
      followup() { throw new Error('not allowed') }, steer() { throw new Error('not allowed') } }
    h.agentsById.set('s1', agent)
    return agent
  }
  const cold = createHarness({ records: [record('s1', danglingTail)] })
  running(cold)
  const coldResult = await scanStoredSessions({
    ctx: cold.ctx, config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.equal(coldResult.resumed, 0)
  assert.deepEqual(cold.resumed, [])
  assert.deepEqual(cold.sent, [])

  const takeover = createHarness({ records: [record('s1', danglingTail)] })
  const agent = running(takeover)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0, content: 0, plugin: 0, lastAt: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const takeoverResult = await scanStoredSessions({
    ctx: takeover.ctx, config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined, pendingTakeovers,
  })
  assert.equal(takeoverResult.resumed, 0)
  assert.deepEqual(takeover.sent, [])
  assert.equal(pendingTakeovers.has('s1'), true, 'running 让路，非抢占')
})

test('tailVerdict 有排队输入时跳过，无输入时才判尾态', () => {
  const config = resolveConfig()
  assert.equal(tailVerdict([...danglingTail, inboxSpliced(4, 'next-turn', [queuedMessage(4)])], NOW, config), 'skip:等待输入')
  assert.equal(tailVerdict([...openTail, inboxSpliced(5, 'next-turn', [queuedMessage(5)])], NOW, config), 'skip:等待输入')
  assert.equal(tailVerdict([...openTail, inboxSpliced(5, 'next-turn', [queuedMessage(5)]), inboxSpliced(6, 'next-turn', [], 0, 1)], NOW, config, false), 'skip:等待输入')
  assert.equal(tailVerdict(danglingTail, NOW, config), 'resume:interrupted')
})

test('下一轮跳过已裁决会话,继续处理剩余', async () => {
  const h = createHarness({ records: [record('s1', closedTail), record('s2', danglingTail)] })
  const seen = new Set(['s1'])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(result.complete, true)
  assert.equal(result.scanned, 1)
  assert.deepEqual(h.resumed, ['s2'])
})

test('归档集合未就绪时本轮不恢复', async () => {
  // 字段已就位但读取抛错:服务加载中的时序问题,按未知处理
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => {
    if (name !== 'workspaceRegistry') return base(name)
    return { get archivedSessionIds() { throw new Error('workspace registry is not started yet') } }
  }
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(result.complete, false)
  assert.deepEqual(h.resumed, [])
})

test('归档集合字段缺失时按未知处理,不当作空集', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'workspaceRegistry' ? {} : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0, '未就绪的集合不是空集,不能恢复')
  assert.equal(result.complete, false)
})

test('工作区服务缺席时归档面视为空集,重启恢复照常进行', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'workspaceRegistry' ? undefined : base(name))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1, '没有工作区服务的宿主照样要恢复')
  assert.equal(result.complete, true)
  assert.deepEqual(h.resumed, ['s1'])
})

test('目录扫描按修改时间筛出近期会话', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, utimesSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const home = mkdtempSync(join(tmpdir(), 'keep-working-dir-'))
  const artifact = (id) => {
    const dir = join(home, 'sessions', 'ws', id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, 'x')
    return file
  }
  const freshPath = artifact('session-fresh')
  const stalePath = artifact('session-stale')
  const nowSeconds = NOW / 1000
  utimesSync(freshPath, nowSeconds, nowSeconds)
  utimesSync(stalePath, nowSeconds - 7200, nowSeconds - 7200)

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.equal(found.partial, false, '全部子项可读时快照完整')
    assert.deepEqual(found.items.map((item) => item.id), ['session-fresh'])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('目录名是裸 UUID 时按 session- 前缀反查 exact id', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, utimesSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const home = mkdtempSync(join(tmpdir(), 'keep-working-bare-'))
  const uuid = '2ee6d1f4-0a84-4c2f-9d33-1f76a03f0b11'
  const exact = `session-${uuid}`
  const dir = join(home, 'sessions', 'ws', uuid)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, 'x')
  const nowSeconds = NOW / 1000
  utimesSync(file, nowSeconds, nowSeconds)

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.deepEqual(found.items.map((item) => item.id), [uuid])
    const asked = []
    const persistence = {
      async stat(id) {
        asked.push(id)
        return id === exact ? { header: { id: exact }, eventCount: 1 } : undefined
      },
    }
    const h = createHarness({ records: [record(exact, danglingTail)] })
    const base = h.ctx.get.bind(h.ctx)
    h.ctx.get = (name) => (name === 'sessionPersistence' ? persistence : base(name))
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: (scanConfig, nowTime) => listFreshByDirectory(scanConfig, nowTime, persistence),
    })
    assert.ok(asked.includes(uuid), '目录名先按原样问一次')
    assert.equal(result.resumed, 1, '裸 UUID 目录对应的会话能进入判定并恢复')
    assert.deepEqual(h.resumed, [exact], '恢复的是 exact id 而不是目录名')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('会话查询服务缺失是终态,本轮直接收工', async () => {
  const result = await scanStoredSessions({
    ctx: { get: () => undefined, agents: { get: () => undefined } },
    config: resolveConfig(),
    createUserMessage: () => ({ id: 'auto-1' }),
    scanDirectory: () => undefined,
  })
  assert.equal(result.settled, true)
})

test('扫描关闭与全局暂停同样是终态', async () => {
  for (const overrides of [{ scanOnBoot: false }, { paused: true }]) {
    const result = await scanStoredSessions({
      ctx: { get: () => undefined, agents: { get: () => undefined } },
      config: resolveConfig(overrides),
      createUserMessage: () => ({ id: 'auto-1' }),
      scanDirectory: () => undefined,
    })
    assert.equal(result.settled, true)
  }
})

test('空回合恢复开关关闭时重启扫描不补发', async () => {
  const silentTail = [
    turnStart(1, TURN),
    userMessage(2),
    turnEnd(4, TURN, { kind: 'completed' }),
  ]
  for (const [resumeSilentTurns, expected] of [
    [false, 0],
    [true, 1],
  ]) {
    const h = createHarness({ records: [record('s-silent', silentTail)] })
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig({ resumeSilentTurns }),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    assert.equal(result.resumed, expected, `resumeSilentTurns=${resumeSilentTurns}`)
    assert.equal(h.sent.length, expected)
  }
})

test('关闭结案强制后重启扫描不再补结案提醒', async () => {
  const writeSilentTail = [
    turnStart(1, TURN),
    userMessage(2),
    event(3, 'tool/call', { turn: TURN, step: 1, callId: 'c-1', name: 'write', arguments: '{}' }),
    turnEnd(4, TURN, { kind: 'completed' }),
  ]
  for (const [label, overrides, expected] of [
    ['默认', {}, 1],
    ['关闭强制且关闭空回合', { enforceClosure: false, resumeSilentTurns: false }, 0],
    ['关闭强制但开空回合', { enforceClosure: false }, 1],
  ]) {
    const h = createHarness({ records: [record('s-write-silent', writeSilentTail)] })
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(overrides),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    assert.equal(result.resumed, expected, label)
    assert.equal(h.sent.length, expected, label)
    if (expected === 1) {
      assert.equal(textOf(h.sent[0]), DEFAULTS.continueTextSilent, '关闭强制后一律按空回合文案补发')
    }
  }
})

test('第零代与多代际产物都能被目录扫描识别', async () => {
  const home = mkdtempSync(join(tmpdir(), 'keep-working-gen-'))
  const workspace = join(home, 'sessions', 'ws')
  const nowSeconds = NOW / 1000
  const make = (sessionId, fileName) => {
    const dir = join(workspace, sessionId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, fileName)
    writeFileSync(file, 'x')
    utimesSync(file, nowSeconds, nowSeconds)
  }
  make('session-zero', 'session.jsonl.zstd')
  make('session-v3', 'session.v3.jsonl.zstd')
  make('session-v5', 'session.v5.jsonl.zstd')

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.equal(found.partial, false)
    assert.deepEqual(found.items.map((item) => item.id).sort(), ['session-v3', 'session-v5', 'session-zero'])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('目录冷启动识别 import-* 与裸 UUID 主会话', async () => {
  const home = mkdtempSync(join(tmpdir(), 'keep-working-import-'))
  const ids = ['import-20261114-abc', '550e8400-e29b-41d4-a716-446655440000']
  const nowSeconds = NOW / 1000
  for (const id of ids) {
    const dir = join(home, 'sessions', 'ws', id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(file, 'x')
    utimesSync(file, nowSeconds, nowSeconds)
  }
  const h = createHarness({ records: ids.map((id) => record(id, danglingTail)) })
  const base = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => (name === 'sessionPersistence'
    ? { stat: async (id) => ({ header: { id }, eventCount: 1 }) }
    : base(name))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
    })
    assert.equal(result.source, 'directory')
    assert.deepEqual(h.resumed.sort(), [...ids].sort())
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('非会话产物不参与代际筛选,不遮蔽真实产物', async () => {
  const home = mkdtempSync(join(tmpdir(), 'keep-working-artifact-'))
  const nowSeconds = NOW / 1000
  const make = (sessionId, fileName) => {
    const dir = join(home, 'sessions', 'ws', sessionId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, fileName)
    writeFileSync(file, 'x')
    utimesSync(file, nowSeconds, nowSeconds)
  }
  // 只有迁移中间产物的目录不构成候选
  make('session-temp-only', 'session.jsonl.tmp-1')
  make('session-real', 'session.jsonl.zstd')
  make('session-real', 'session.jsonl.tmp-1')

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const found = await listFreshByDirectory(resolveConfig(), NOW)
    assert.deepEqual(found.items.map((item) => item.id), ['session-real'])
    assert.match(found.items[0].path, /session\.jsonl\.zstd$/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('待接管项先复核归档集合:已归档会话不得被补投', async () => {
  const h = createHarness({ records: [], archived: ['s1'] })
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => { throw new Error('已归档会话不得 followup') },
    steer: () => { throw new Error('已归档会话不得 steer') },
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(result.resumed, 0)
  assert.equal(pendingTakeovers.has('s1'), false, '已归档待接管项必须丢弃')
  assert.equal(h.sent.length, 0)
})

test('待接管项按新代设置重放尾态:关闭结案强制后按空回合口径', async () => {
  const silentTail = [turnStart(1, TURN), userMessage(2), turnEnd(4, TURN, { kind: 'completed' })]
  for (const [resumeSilentTurns, expected] of [
    [true, 1],
    [false, 0],
  ]) {
    const h = createHarness({ records: [record('s1', silentTail)] })
    const { agent } = await h.ctx.agents.resume({ resumeSessionId: 's1' })
    const pendingTakeovers = new Map([
      ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
    ])
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig({ enforceClosure: false, resumeSilentTurns, continueTextSilent: '空回合补发' }),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
      pendingTakeovers,
    })
    assert.equal(result.resumed, expected, `resumeSilentTurns=${resumeSilentTurns}`)
    assert.equal(h.sent.length, expected)
    assert.equal(pendingTakeovers.has('s1'), false)
    if (expected === 1) {
      assert.equal(h.sent[0].via, 'followup')
      assert.equal(textOf(h.sent[0]), '空回合补发')
    }
  }
})

test('待接管项投递前复核:用户已中断的会话不得补消息', async () => {
  const userCancelledTail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '做到一半'),
    turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'user' } }),
  ]
  const h = createHarness({ records: [record('s1', userCancelledTail)] })
  const sent = []
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push(message),
    steer: (message) => sent.push(message),
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(result.resumed, 0)
  assert.equal(sent.length, 0, '旧代裁决不能越过用户的中断')
  assert.equal(pendingTakeovers.has('s1'), false, '已裁决为人的决定,不再重排')
})

test('待接管项复核:agent 正在跑回合时让路并保留待重排', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  let delivered = 0
  const agent = {
    id: 's1',
    session: { id: 's1' },
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {
      delivered += 1
    },
    steer: () => {
      delivered += 1
    },
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(delivered, 0, '运行中的会话不得被补投')
  assert.equal(result.resumed, 0)
  assert.equal(pendingTakeovers.has('s1'), true, '让路不是丢弃,下一轮空闲后再投')
  assert.equal(result.complete, false, '还有待接管项时不能宣称扫完')
})

test('待接管项连续三批让路仍在交接表:不计数、不进 failed,agent 空闲后正常接管', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  let delivered = 0
  const agent = {
    id: 's1',
    session: { id: 's1' },
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {
      delivered += 1
    },
    steer: () => {
      delivered += 1
    },
  }
  h.agentsById.set('s1', agent)
  const entry = { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }
  const pendingTakeovers = new Map([['s1', entry]])
  const progress = {}
  const scan = () => scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    scanProgress: progress,
  })
  for (let batch = 1; batch <= 3; batch += 1) {
    const result = await scan()
    assert.equal(delivered, 0, `第 ${batch} 批运行中的会话不得被补投`)
    assert.equal(pendingTakeovers.get('s1'), entry, `第 ${batch} 批让路不是丢弃,条目原样保留`)
    assert.equal(progress.failed, undefined, '让路不是候选失败')
    assert.equal(progress.queue.has('s1'), false, '让路不按候选重试排回队列')
    assert.equal(result.complete, false, '还有待接管项时不能宣称扫完')
  }
  agent.status = 'idle'
  const result = await scan()
  assert.equal(delivered, 1, 'agent 空闲后按原条目接管投递')
  assert.equal(result.resumed, 1)
  assert.equal(result.complete, true)
  assert.equal(pendingTakeovers.has('s1'), false)
  assert.equal(progress.failed, undefined)
})

test('待接管项投递前重放:尾态已正常结案则不补', async () => {
  const answeredTail = [
    turnStart(1, TURN),
    userMessage(2),
    assistant(3, TURN, '已经做完了,结论如下'),
    turnEnd(4, TURN, { kind: 'completed' }),
  ]
  const h = createHarness({ records: [record('s1', answeredTail)] })
  const sent = []
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push(message),
    steer: (message) => sent.push(message),
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(sent.length, 0, '旧代声明的中断不能覆盖新代尾态里的结案')
  assert.equal(result.resumed, 0)
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('待接管项复核:冷读期间被归档则丢弃', async () => {
  const archived = []
  const h = createHarness({
    records: [record('s1', danglingTail)],
    archived,
    onObserve: () => archived.push('s1'),
  })
  let delivered = 0
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {
      delivered += 1
    },
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(delivered, 0, '冷读期间归档的会话不得补投')
  assert.equal(result.resumed, 0)
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('待接管项复核:冷读期间会话重新物化则交回本代冷启动判定', async () => {
  let staleDelivered = 0
  const stale = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {
      staleDelivered += 1
    },
  }
  const freshSent = []
  const fresh = {
    id: 's1',
    status: 'idle',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => freshSent.push(message),
  }
  // 冷读期间宿主换掉了 agent:旧 agent 不得收到消息,当前 live agent 仍要按尾态补投
  const h = createHarness({
    records: [record('s1', danglingTail)],
    onObserve: () => h.agentsById.set('s1', fresh),
  })
  h.agentsById.set('s1', stale)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent: stale, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(staleDelivered, 0, '消息不得投向已被替换的 agent')
  assert.equal(freshSent.length, 1, '交回冷启动判定后必须投给当前 live agent')
  assert.equal(result.resumed, 1)
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('待接管项复核:会话日志为空则丢弃', async () => {
  const h = createHarness({ records: [] })
  let delivered = 0
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {
      delivered += 1
    },
  }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([
    ['s1', { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }],
  ])
  // observeSession 找不到记录会抛错:换成返回空事件,验证"无证据不按旧裁决投递"
  h.ctx.get = ((original) => (name) => {
    if (name !== 'sessionQuery') return original(name)
    return { ...original(name), observeSession: async () => ({ events: [], [Symbol.dispose]() {} }) }
  })(h.ctx.get.bind(h.ctx))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(delivered, 0, '没有事件就没有恢复依据')
  assert.equal(result.resumed, 0)
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('待接管项并发认领:另一代已认领后本代不得重复投递', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const sent = []
  const agent = {
    id: 's1',
    session: { id: 's1' },
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push(message),
  }
  h.agentsById.set('s1', agent)
  const entry = { sessionId: 's1', agent, inbox: { count: 0 }, verdict: 'resume:interrupted', at: NOW }
  const pendingTakeovers = new Map([['s1', entry]])
  // 冷读期间另一代认领并删除条目:本代认领必须失败,不能再补一条
  h.ctx.get = ((original) => (name) => {
    if (name !== 'sessionQuery') return original(name)
    const query = original(name)
    return {
      ...query,
      observeSession: async (...args) => {
        pendingTakeovers.delete('s1')
        return query.observeSession(...args)
      },
    }
  })(h.ctx.get.bind(h.ctx))
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  })
  assert.equal(sent.length, 0, '同一条目只允许一个代投递')
  assert.equal(result.resumed, 0)
})

test('归档集合在观察期间变化时,物化前复核并跳过', async () => {
  const archived = []
  const h = createHarness({
    records: [record('s1', danglingTail)],
    archived,
    onObserve: (id) => archived.push(id),
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.resumed, [], '观察后已归档的会话不得物化恢复')
  assert.equal(h.sent.length, 0)
})

for (const failedRead of [1, 2]) test(`旧回执第 ${failedRead} 次读取失败时保留候选，读回已过期时仅恢复新边界一次`, async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const seen = new Set()
  const scanProgress = {}
  let reads = 0
  const scan = () => scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), seen, scanProgress,
    createUserMessage: options => ({ id: 'candidate', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
    isRealtimeRecovering: () => ++reads === failedRead ? 'retry' : false,
  })
  const first = await scan()
  assert.equal(first.complete, false)
  assert.equal(first.retry, true)
  assert.equal(seen.has('s1'), false)
  assert.deepEqual(h.resumed, [])
  assert.equal((await scan()).resumed, 1)
  assert.equal((await scan()).resumed, 0)
  assert.equal(h.sent.length, 1)
})

test('物化前归档集合复核失败时跳过且下一轮可重试', async () => {
  let reads = 0
  const h = createHarness({
    records: [record('s1', danglingTail)],
    archivedRead: () => {
      reads += 1
      if (reads === 2) throw new Error('workspace registry is not started yet')
      return []
    },
  })
  const seen = new Set()
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(result.resumed, 0)
  assert.equal(result.complete, false, '复核失败不能宣称本轮扫完')
  assert.equal(seen.has('s1'), false, '未裁决的会话不能被跨轮去重吞掉')

  const retry = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(retry.resumed, 1, '权威集合恢复后应能重试成功')
})

test('归档集合中途连续三批未就绪:不计重试次数、不进 failed,就绪后按原候选恢复', async () => {
  let reads = 0
  const h = createHarness({
    records: [record('s1', danglingTail)],
    archivedRead: () => {
      reads += 1
      // 轮次开头的读取就绪;物化前复核(偶数次)连续三批未就绪
      if (reads % 2 === 0 && reads <= 6) throw new Error('workspace registry is not started yet')
      return []
    },
  })
  const progress = {}
  const seen = new Set()
  const scan = () => scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
    scanProgress: progress,
  })
  for (let batch = 1; batch <= 3; batch += 1) {
    const result = await scan()
    assert.equal(result.resumed, 0, `第 ${batch} 批未就绪不得恢复`)
    assert.equal(result.waitForArchives, true, `第 ${batch} 批应交给归档退避而不是普通重试`)
    assert.equal(result.retry, undefined, `第 ${batch} 批不按秒重扫`)
    assert.equal(progress.failed, undefined, '环境未就绪不是候选失败')
    assert.equal(seen.has('s1'), false, '未裁决的会话不能被跨轮去重吞掉')
    assert.equal(progress.queue.has('s1'), true, '候选保留给下一轮,不重新发现')
  }
  const recovered = await scan()
  assert.equal(recovered.resumed, 1, '归档集合就绪后按原候选正常恢复')
  assert.equal(recovered.complete, true)
  assert.equal(progress.failed, undefined)
  assert.deepEqual(h.resumed, ['s1'])
})

test('重复扫描日志按最小间隔降频', () => {
  const allow = createTraceThrottle(60_000)
  assert.equal(allow('扫描开始', 1_000), true)
  assert.equal(allow('扫描开始', 30_000), false, '间隔内重复内容不写')
  assert.equal(allow('已归档 2 个', 30_001), true, '不同内容不受影响')
  assert.equal(allow('扫描开始', 61_000), true, '超过间隔后恢复一次')
})

test('单会话读取失败:本轮标未完成且下一轮重试成功', async () => {
  const h = createHarness({
    records: [record('s1', danglingTail), record('s2', danglingTail)],
    observeFailures: { s1: 1 },
  })
  const seen = new Set()
  const first = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(first.resumed, 1, '另一个会话照常恢复')
  assert.equal(first.complete, false, '单会话失败不得宣称本轮扫完')
  assert.equal(seen.has('s1'), false, '失败会话必须回到待重试集合')

  const retry = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(retry.resumed, 1, '下一轮重试成功')
  assert.deepEqual(h.resumed, ['s2', 's1'])
})

test('扫描 observeSession 传 projectionMode:none 与 AbortSignal,投影失败下一轮重试', async () => {
  const controller = new AbortController()
  let observedOptions
  const h = createHarness({
    records: [record('s1', danglingTail)],
    observeFailures: { s1: 1 },
    onObserve: (_id, options) => { observedOptions = options },
  })
  const seen = new Set()
  const first = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    signal: controller.signal,
    seen,
  })
  assert.deepEqual(observedOptions, { projectionMode: 'none', signal: controller.signal })
  assert.equal(first.resumed, 0)
  assert.equal(first.complete, false, '投影失败不能宣称本轮扫完')
  assert.equal(seen.has('s1'), false, '投影失败会话必须下一轮重试')

  const retry = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    signal: controller.signal,
    seen,
  })
  assert.equal(retry.resumed, 1)
})

for (const [label, events, live] of [
  ['全量回退发现空闲 live 会话仍恢复', danglingTail, true],
  ['错误载荷缺失按临时错误恢复', [...danglingTail, turnEnd(4, TURN, { kind: 'error' })], false],
  ['较早的标记不能替末条思考消息结案', [turnStart(1, TURN), assistant(2, TURN, 'TASK_DONE'), reasoningOnly(3, TURN), turnEnd(4, TURN, { kind: 'max-tokens' })], false],
]) {
  test(label, async () => {
    const h = createHarness({ records: [{ ...record('s1', events), live }] })
    if (live) {
      h.agentsById.set('s1', { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => h.sent.push({ message }) })
    }
    await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
    })
    assert.equal(h.sent.length, 1)
    if (live) assert.deepEqual(h.resumed, [])
  })
}

test('宿主普通会话控制器可用时，不向插件 fiber 申请 agent ownership', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const get = h.ctx.get
  const hostResumes = []
  h.ctx.get = (name) => name === 'sessionController' ? {
    resolveAgent: async (id) => {
      hostResumes.push(id)
      const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => h.sent.push({ message }) }
      h.agentsById.set(id, agent)
      return { agent }
    },
  } : get(name)
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.deepEqual(hostResumes, ['s1'])
  assert.deepEqual(h.resumed, [])
  assert.equal(h.sent.length, 1)
})

test('控制器返回 { agent } 外壳时补的是真实 agent,不能把外壳当 agent 用', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const get = h.ctx.get
  h.ctx.get = (name) => name === 'sessionController' ? {
    // 宿主契约:成功回 { agent },失败回 { error };agent 只进注册表
    resolveAgent: async (id) => {
      const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => h.sent.push({ message, via: 'followup' }) }
      h.agentsById.set(id, agent)
      return { agent }
    },
  } : get(name)
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.deepEqual(h.sent.map((entry) => entry.via), ['followup'], '投递必须落到真 agent 的 followup')
})

test('控制器回 { error } 时按失败处理并保留重排', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const get = h.ctx.get
  h.ctx.get = (name) => name === 'sessionController' ? {
    resolveAgent: async () => ({ error: new Error('gateway/internal: resume failed') }),
  } : get(name)
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
})

test('preset 挂载的返回值是发布提交而非 agent,setup 不得把它交回去', async () => {
  const h = createHarness({ records: [record('s1', danglingTail, { agentPreset: 'fast' })] })
  const get = h.ctx.get
  const setupArgs = []
  h.ctx.get = (name) => {
    if (name === 'agentPresets') {
      return {
        resolve: async (id) => ({ id }),
        // 真实实现回 { id },宿主随后调用 setupCommit?.commit 时会炸
        mount: async () => ({ id: 'fast' }),
      }
    }
    return get(name)
  }
  const baseAgents = h.ctx.agents
  h.ctx.agents = {
    ...baseAgents,
    resume: async ({ resumeSessionId, setup }) => {
      const commit = await setup?.({ id: resumeSessionId }, {})
      setupArgs.push(commit)
      if (typeof commit?.commit === 'function') throw new TypeError('setupCommit?.commit is not a function')
      return baseAgents.resume({ resumeSessionId })
    },
  }
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.deepEqual(setupArgs, [undefined], 'setup 只等待挂载,不回传任何提交对象')
  assert.equal(result.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('解析 preset 期间扫描失效:不得再物化恢复', async () => {
  let active = true
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const get = h.ctx.get
  h.ctx.get = (name) => name === 'agentPresets' ? {
    resolve: async () => { active = false; return { id: 'standard' } },
    mount: async () => {},
  } : get(name)
  await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    isActive: () => active,
  })
  assert.deepEqual(h.resumed, [])
})

test('待接管项本轮投递失败后不在候选循环立即重投', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)] })
  let attempts = 0
  const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() { if (++attempts === 1) throw new Error('临时失败') } }
  h.agentsById.set('s1', agent)
  const pendingTakeovers = new Map([['s1', { agent, at: NOW }]])
  const args = {
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
  }
  const first = await scanStoredSessions(args)
  assert.equal(attempts, 1)
  assert.equal(first.resumed, 0)
  assert.equal(first.complete, false)
  assert.equal((await scanStoredSessions(args)).resumed, 1)
})

test('物化期间会话被归档:不投递恢复消息', async () => {
  const archived = []
  const h = createHarness({ records: [record('s1', danglingTail)], archived })
  const resume = h.ctx.agents.resume
  h.ctx.agents.resume = async (options) => {
    const result = await resume(options)
    archived.push('s1')
    return result
  }
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.deepEqual(h.resumed, ['s1'])
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
})

test('物化期间用户完成中断:不使用物化前的恢复裁决', async () => {
  const events = [...danglingTail]
  const h = createHarness({ records: [record('s1', events)] })
  const query = h.ctx.get('sessionQuery')
  const observe = query.observeSession
  query.observeSession = async (...args) => {
    const view = await observe(...args)
    return { ...view, events: [...view.events], cursor: view.events.at(-1)?.seq }
  }
  const resume = h.ctx.agents.resume
  h.ctx.agents.resume = async (options) => {
    const result = await resume(options)
    events.push(turnEnd(4, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
    h.agentsById.get('s1').session.seq = 5
    return result
  }
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(h.sent, [])
})

test('物化未得到 live agent 视为失败:本轮不完成且下一轮重试', async () => {
  const h = createHarness({ records: [record('s1', danglingTail)], resumeNoAgent: 1 })
  const seen = new Set()
  const first = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(first.resumed, 0)
  assert.equal(first.complete, false)
  assert.equal(seen.has('s1'), false)
  assert.deepEqual(h.resumed, ['s1'], 'resume 已调用但未得到 agent,仍算失败')

  const retry = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
  })
  assert.equal(retry.resumed, 1)
  assert.equal(h.sent.length, 1)
})

test('冷启动会话已被客户端打开(空闲 live agent):补恢复消息且不重复物化', async () => {
  // 崩溃后浏览器重连会打开上次的会话并物化 agent;打开不等于接管,中断的回合仍要续跑
  const h = createHarness({ records: [record('s1', danglingTail)] })
  const sent = []
  h.agentsById.set('s1', {
    id: 's1',
    session: { id: 's1' },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push({ via: 'followup', message }),
    steer: (message) => sent.push({ via: 'steer', message }),
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.resumed, [], '已 live 的会话不得再 resume')
  assert.equal(sent.length, 1, '空闲 live agent 必须收到恢复消息')
  assert.equal(sent[0].via, 'followup')
})

test('候选会话正在跑回合:不判定也不补消息', async () => {
  let observed = 0
  const h = createHarness({ records: [record('s1', danglingTail)], onObserve: () => { observed += 1 } })
  h.agentsById.set('s1', {
    id: 's1',
    session: { id: 's1' },
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => { throw new Error('must not followup a running session') },
    steer: () => { throw new Error('must not steer a running session') },
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(observed, 0, '正在跑回合的会话不进入判定')
})

test('判定期间客户端打开会话:空闲则复用 live agent 补消息', async () => {
  let h
  const sent = []
  h = createHarness({
    records: [record('s1', danglingTail)],
    onObserve: () => {
      h.agentsById.set('s1', {
        id: 's1',
        session: { id: 's1' },
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        followup: (message) => sent.push({ via: 'followup', message }),
        steer: (message) => sent.push({ via: 'steer', message }),
      })
    },
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.resumed, [])
  assert.equal(sent.length, 1)
})

test('判定期间会话进入运行:不得补消息', async () => {
  let h
  h = createHarness({
    records: [record('s1', danglingTail)],
    onObserve: () => {
      h.agentsById.set('s1', {
        id: 's1',
        session: { id: 's1' },
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        followup: () => { throw new Error('must not followup a running session') },
        steer: () => { throw new Error('must not steer a running session') },
      })
    },
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('scan 在途失效:isActive 变为 false 后不再物化恢复', async () => {
  let active = true
  const h = createHarness({
    records: [record('s1', danglingTail)],
    onObserve: () => { active = false },
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    isActive: () => active,
  })
  assert.equal(result.cancelled, true)
  assert.deepEqual(h.resumed, [])
})

for (const takeover of [false, true]) {
  test(`冷扫${takeover ? '接管' : '首投'}被协调引擎拒绝时不回退直投`, async () => {
    const h = createHarness({ records: [record('s1', danglingTail)] })
    const pendingTakeovers = new Map()
    if (takeover) {
      await h.ctx.agents.resume({ resumeSessionId: 's1' })
      pendingTakeovers.set('s1', { sessionId: 's1', agent: h.ctx.agents.get('s1'), at: NOW })
    }
    let claims = 0
    const result = await scanStoredSessions({
      ctx: h.ctx,
      config: resolveConfig(),
      createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => NOW,
      scanDirectory: () => undefined,
      pendingTakeovers,
      recoverFromScan() { claims += 1; return false },
    })
    assert.equal(claims, 1)
    assert.equal(result.resumed, 0)
    assert.deepEqual(h.sent, [])
  })
}

test('scan 在途失效:AbortSignal 触发后停止后续会话', async () => {
  const abort = new AbortController()
  const h = createHarness({
    records: [record('s1', danglingTail), record('s2', danglingTail)],
    onObserve: () => abort.abort(),
  })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    signal: abort.signal,
  })
  assert.equal(result.cancelled, true)
  assert.deepEqual(h.resumed, [])
})

test('followup 失败保留待重排,下一轮只补发消息且不写 paused 目标', async () => {
  const resumedGoals = []
  const h = createHarness({
    records: [record('s1', danglingTail)],
    sendFailures: { s1: 1 },
    goals: {
      get: () => ({ id: 'g1', revision: 7, phase: 'paused' }),
      resume: (_, ref) => resumedGoals.push(ref),
    },
  })
  const pendingTakeovers = new Map()
  const args = {
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    seen: new Set(),
  }
  const first = await scanStoredSessions(args)
  assert.equal(first.resumed, 0)
  assert.equal(first.complete, false, '本次投递失败不能宣称扫完')
  assert.equal(pendingTakeovers.get('s1')?.at, NOW, '待重排条目和跨代过期判断须用同一时钟')
  assert.equal(h.sent.length, 0)
  assert.deepEqual(resumedGoals, [])

  const retry = await scanStoredSessions(args)
  assert.equal(retry.resumed, 1)
  assert.deepEqual(h.sent.map((item) => item.via), ['followup'])
  assert.deepEqual(resumedGoals, [])
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('active 缺 revision 不阻止唤醒真人队列，不要求重新武装目标', async () => {
  const resumedGoals = []
  const goals = {
    get: () => ({ phase: 'active', activation: 'disarmed' }),
    resume: (agent, ref) => resumedGoals.push(ref),
  }
  const input = queuedMessage(5)
  const h = backlogHarness([...openTail, inboxSpliced(5, 'next-turn', [input])], [input], [], { goals })
  const result = await h.scan()
  assert.deepEqual(h.resumed, ['s1'])
  assert.equal(result.complete, true)
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.batches, [[input]])
  assert.deepEqual(h.sent, [])
  assert.deepEqual(resumedGoals, [])
})

test('无边界事件流的冷扫会话按受控提交恢复', async () => {
  // 物化产物缺 seq(边界不可证):提交前置退化为身份+空闲复核,仍要投出恢复消息
  const h = createHarness({ records: [record('s1', danglingTail.map(({ seq, ...rest }) => ({ ...rest })))] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 1, '无边界不等于不可恢复')
  assert.equal(h.sent.length, 1)
})

test('无边界冷扫过真实引擎:缺 turn/start 的旧事件不经受控提交', async () => {
  // Given 有效 seq 的会话事件没有 turn/start,只有非真人事件
  const events = [assistant(10, TURN, '没有回合边界')]
  const h = createHarness({ records: [record('s1', events)] })
  const sent = []
  const timers = {
    setTimeout: () => 1,
    clearTimeout() {},
  }
  const engine = createEngine({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: `auto-${sent.length + 1}`, ...options }),
    now: () => NOW,
    timers,
    journal: { list: () => [], put() {}, remove() {} },
  })
  const resume = h.ctx.agents.resume
  await resume({ resumeSessionId: 's1' })
  const agent = h.agentsById.get('s1')
  agent.followup = (message) => { sent.push(message); agent.inbox.nextTurn.push(message) }
  agent.steer = (message) => { sent.push(message); agent.inbox.nextTurn.push(message) }
  agent.status = 'idle'
  agent.session.seq = events.at(-1).seq + 1
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => name === 'sessionQuery' ? {
    listSessions: () => get('sessionQuery').listSessions(),
    observeSession: async (...args) => {
      const view = await get('sessionQuery').observeSession(...args)
      return { ...view, events, cursor: events.at(-1)?.seq }
    },
  } : get(name)
  const pendingTakeovers = new Map()
  const seen = new Set()
  const scan = (entries) => scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: `auto-${sent.length + 1}`, ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers: entries,
    seen,
    recoverFromScan: (...args) => engine.recoverFromScan(...args),
  })
  // 没有边界不能为已有事件合成额外回合。
  const first = await scan(pendingTakeovers)
  assert.equal(first.resumed, 0)
  assert.equal(sent.length, 0)
  agent.session.seq = events.at(-1).seq + 1
  const second = await scan(pendingTakeovers)
  assert.equal(second.resumed, 0)
  assert.equal(sent.length, 0)
})

test('仅有有效 seq 的真人 splice 时真实引擎不投递，重复扫描也不补发', async () => {
  // Given 事件只有一条有效 seq 的真人 next-turn splice,没有 turn/start/turn/end
  const events = () => [
    { seq: 1, time: NOW, type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, removedCount: 0, inserted: [queuedMessage(1)],
    } },
  ]
  const h = createHarness({ records: [record('s1', events())] })
  const engine = createEngine({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    timers: { setTimeout: () => 1, clearTimeout() {} },
    journal: { list: () => [], put() {}, remove() {} },
  })
  const resume = h.ctx.agents.resume
  await resume({ resumeSessionId: 's1' })
  const agent = h.agentsById.get('s1')
  agent.status = 'idle'
  agent.session.seq = events()[0].seq + 1
  agent.steer = (message) => { h.sent.push(message) }
  agent.followup = (message) => { h.sent.push(message) }
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => name === 'sessionQuery' ? {
    listSessions: () => get('sessionQuery').listSessions(),
    observeSession: async (...args) => {
      const view = await get('sessionQuery').observeSession(...args)
      const current = events()
      return { ...view, events: current, cursor: current.at(-1).seq }
    },
  } : get(name)
  // When 冷扫读取无边界事件流
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    recoverFromScan: (...args) => engine.recoverFromScan(...args),
  })
  assert.equal(result.complete, true)
  assert.equal(h.sent.length, 0)
  agent.session.seq = events()[0].seq + 1
  const seen = new Set()
  const second = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-2', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    seen,
    recoverFromScan: (...args) => engine.recoverFromScan(...args),
  })
  assert.equal(second.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('仅有 splice 的超窗事件不经受控提交', async () => {
  const events = [
    { seq: 1, time: NOW - 2 * 60 * 60_000, type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, removedCount: 0, inserted: [queuedMessage(1)],
    } },
  ]
  const h = createHarness({ records: [record('s1', events)] })
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
  })
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
})

test('仅有 splice 无边界事件流不创建待接管项', async () => {
  const events = [
    { seq: 1, time: NOW, type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, removedCount: 0, inserted: [queuedMessage(1)],
    } },
  ]
  const h = createHarness({ records: [record('s1', events)] })
  let sent = 0
  const engine = createEngine({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    timers: { setTimeout: () => 1, clearTimeout() {} },
    journal: { list: () => [], put() {}, remove() {} },
  })
  const resume = h.ctx.agents.resume
  await resume({ resumeSessionId: 's1' })
  const agent = h.agentsById.get('s1')
  agent.status = 'idle'
  agent.session.seq = events.at(-1).seq + 1
  agent.followup = () => { sent += 1 }
  const get = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => name === 'sessionQuery' ? {
    listSessions: () => get('sessionQuery').listSessions(),
    observeSession: async (...args) => {
      const view = await get('sessionQuery').observeSession(...args)
      return { ...view, events, cursor: events.at(-1).seq }
    },
  } : get(name)
  const pendingTakeovers = new Map()
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    recoverFromScan: (...args) => engine.recoverFromScan(...args),
  })
  assert.equal(result.resumed, 0)
  assert.equal(sent, 0)
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('实际发送前 agent 被换掉:不得投给旧 agent', async () => {
  const sent = []
  const fresh = {
    id: 's1',
    session: { id: 's1', seq: danglingTail.at(-1).seq + 1 },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push({ agent: 'fresh', message }),
    steer: (message) => sent.push({ agent: 'fresh', message }),
  }
  const h = createHarness({ records: [record('s1', danglingTail)] })
  let swapped = false
  const pendingTakeovers = new Map()
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    // 协调引擎把 submit 延后调用,注册表在判定与发送之间可被换掉
    recoverFromScan: (id, events, messageId, submit) => {
      if (!swapped) {
        swapped = true
        h.agentsById.set(id, fresh)
      }
      try {
        return submit() ? 'submitted' : false
      } catch {
        return false
      }
    },
  })
  assert.equal(result.resumed, 0, '发送前身份复核失败时不得计数')
  assert.deepEqual(sent, [], '恢复消息不得投向已被替换的 agent')
  assert.equal(swapped, true)
  assert.deepEqual(h.sent, [])
  assert.equal(result.complete, true, '引擎已明确返回 false，不能复投旧决定')
  assert.equal(pendingTakeovers.has('s1'), false)
})

test('实际发送前 agent 被换掉且 journal 已接管:裁决权归引擎', async () => {
  const sent = []
  const fresh = {
    id: 's1',
    session: { id: 's1', seq: danglingTail.at(-1).seq + 1 },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push(message),
    steer: (message) => sent.push(message),
  }
  const h = createHarness({ records: [record('s1', danglingTail)] })
  let swapped = false
  const pendingTakeovers = new Map()
  const result = await scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig(),
    createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW,
    scanDirectory: () => undefined,
    pendingTakeovers,
    recoverFromScan: (id, events, messageId, submit) => {
      if (!swapped) {
        swapped = true
        h.agentsById.set(id, fresh)
      }
      try {
        submit()
      } catch {}
      return 'pending'
    },
  })
  assert.equal(result.resumed, 0)
  assert.deepEqual(sent, [], '复核失败时消息不得落地')
  assert.equal(pendingTakeovers.has('s1'), false, 'journal 接管后条目不再留在扫描侧')
  assert.equal(result.complete, true, '已裁决收口')
})

test('冷扫原样保留真人排队和旧唤醒,重复扫描也不投递', async () => {
  const wake = { ...queuedMessage(6, '[keepWork] 唤醒'), source: { kind: 'keep-working:wake' } }
  const queue = [queuedMessage(5, 'A'), wake, queuedMessage(7, 'B')]
  const h = createHarness({ records: [record('s1', [...openTail, inboxSpliced(5, 'next-turn', queue)])] })
  const { agent } = await h.ctx.agents.resume({ resumeSessionId: 's1' })
  agent.inbox.nextTurn = structuredClone(queue)
  const before = structuredClone(queue)
  const args = {
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined, seen: new Set(),
  }
  assert.equal((await scanStoredSessions(args)).resumed, 0)
  assert.equal((await scanStoredSessions(args)).resumed, 0)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(agent.inbox.nextTurn, before)
})

test('仅有旧唤醒:无回合或未闭合回合均不拉起', async () => {
  const wake = { ...queuedMessage(4, '[keepWork] 唤醒'), source: { kind: 'keep-working:wake' } }
  const h = createHarness({ records: [
    record('no-turn', [inboxSpliced(1, 'next-turn', [wake])]),
    record('no-step-turn', [stepInput(1, 'keep-working:wake')]),
    record('unfinished', [...danglingTail, inboxSpliced(4, 'next-turn', [wake])]),
  ] })
  const result = await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig(), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => NOW, scanDirectory: () => undefined,
  })
  assert.equal(result.scanned, 3)
  assert.deepEqual(h.resumed, [])
  assert.deepEqual(h.sent, [])
})
