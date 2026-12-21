import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 扫描判定会写 trace 日志:DSH_HOME 必须隔离到临时目录,禁止触碰真实 home
const previousHome = process.env.DSH_HOME
const isolatedHome = mkdtempSync(join(tmpdir(), 'keep-working-goal-recovery-'))
process.env.DSH_HOME = isolatedHome

after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(isolatedHome, { recursive: true, force: true })
})

import { resolveConfig } from '../src/config.mjs'
import { QUEUED_RESUME_TEXT, RESUME_SOURCE } from '../src/inbox.mjs'
import { goalOwnsRecovery, isRecoveryBoundary } from '../src/goal.mjs'
import { coldResumeReason, goalViewOf, resumeText, scanStoredSessions, tailVerdict } from '../src/scan.mjs'

const TURN = 7
const NOW = 100
const CONFIG = () => resolveConfig({ resumeGoals: true, resumePausedGoals: true })
const ACTIVE_VIEW = { id: 'g1', revision: 5, phase: 'active', activation: 'armed' }
const PAUSED_VIEW = { id: 'g1', revision: 5, phase: 'paused' }

const event = (seq, type, data) => ({ seq, time: seq, type, data })
const turnStart = (seq) => event(seq, 'turn/start', { turn: TURN })
const turnEnd = (seq, reason, extra = {}) => event(seq, 'turn/end', { turn: TURN, reason, ...extra })
const assistantAt = (seq, text) => event(seq, 'assistant/message', {
  turn: TURN, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [],
})
const doneLine = (seq, prefix = '结论') => assistantAt(seq, `${prefix}\nTASK_DONE`)
const blockedLine = (seq) => assistantAt(seq, '受阻\nTASK_BLOCKED: 依赖缺失')
const goalChange = (seq, phase, extra = {}) =>
  event(seq, 'goal/change', { operation: 'create', goal: { id: 'g1', revision: 3, phase, ...extra } })
const goalClear = (seq) => event(seq, 'goal/change', { operation: 'clear', cleared: { id: 'g1', revision: 3 } })
const inboxSpliced = (seq, inserted, target = 'next-turn') =>
  event(seq, 'agent/inbox/spliced', { target, start: 0, removedCount: 0, inserted })
const queuedMessage = (seq, text = '排队消息') => ({
  id: `q-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
})

/**
 * 最小宿主:真实扫描入口、持久层观察、目标服务记录与可物化的空闲 agent。
 * sent 记录每次投递尝试(抛错前也计,用于断言不重发);goalWrites 只记目标写操作。
 */
function stubHost({ records, goalsView, noGoalsService = false, goalFaults = {}, sendFault, onSend } = {}) {
  const sent = []
  const goalReads = []
  const goalWrites = []
  const warnings = []
  const agents = new Map()
  const find = (id) => records.find((item) => item.header.id === id)
  const service = noGoalsService ? undefined : {
    get: (agent) => {
      goalReads.push(agent)
      if (goalFaults.get) throw goalFaults.get
      return goalsView
    },
    resume: (agent, ref) => {
      goalWrites.push({ operation: 'resume', agent, ref })
      if (goalFaults.resume) throw goalFaults.resume
    },
    create: () => goalWrites.push({ operation: 'create' }),
    edit: () => goalWrites.push({ operation: 'edit' }),
    clear: () => goalWrites.push({ operation: 'clear' }),
  }
  const agentsService = {
    get: (id) => agents.get(id),
    resume: async ({ resumeSessionId }) => {
      const record = find(resumeSessionId)
      const deliver = (via) => (message) => {
        onSend?.(via)
        sent.push({ id: resumeSessionId, via, message })
        if (sendFault) throw sendFault
      }
      const agent = {
        id: resumeSessionId,
        session: { seq: record.events.at(-1).seq + 1 },
        status: 'idle',
        followup: deliver('followup'),
        steer: deliver('steer'),
      }
      agents.set(resumeSessionId, agent)
      return { agent }
    },
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return {
        listSessions: async () => records,
        observeSession: async (id) => {
          const record = find(id)
          return { header: record.header, events: record.events, cursor: record.events.at(-1)?.seq, [Symbol.dispose]() {} }
        },
      }
      if (name === 'sessionPersistence') return { stat: async (id) => ({ header: find(id)?.header }) }
      if (name === 'goals') return service
      if (name === 'workspaceRegistry') return { archivedSessionIds: new Set() }
      return undefined
    },
    agents: agentsService,
    logger: { info() {}, warn: (message) => { warnings.push(message) } },
  }
  return { ctx, sent, agents, goalReads, goalWrites, warnings }
}

async function scan(h, { overrides = {}, ...extra } = {}) {
  let serial = 0
  return scanStoredSessions({
    ctx: h.ctx,
    config: resolveConfig({ resumeGoals: true, resumePausedGoals: true, ...overrides }),
    createUserMessage: (options) => ({ id: `auto-${++serial}`, ...options }),
    now: () => NOW,
    teams: ['s1'],
    ...extra,
  })
}

test('恢复边界:异常终态、宿主级取消与未闭合算边界,人的停止与正常收尾不算', () => {
  for (const kind of ['error', 'max-tokens', 'blocked', 'interrupted']) {
    assert.equal(isRecoveryBoundary(turnEnd(1, { kind })), true, kind)
  }
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'aborted', reason: { kind: 'disposed' } })), true)
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'aborted', reason: { kind: 'parent' } })), true)
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'aborted' })), true, '识别不出的取消按宿主级')
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })), false)
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'completed' })), false)
  assert.equal(isRecoveryBoundary(turnEnd(2, { kind: 'forked' })), false)
  assert.equal(isRecoveryBoundary(turnEnd(2, {})), false)
  assert.equal(isRecoveryBoundary(turnStart(2)), true)
  assert.equal(isRecoveryBoundary(goalChange(2, 'active')), false)
  assert.equal(isRecoveryBoundary(undefined), false)
})

test('目标归属:只有 active 相位归目标路径', () => {
  for (const activation of ['armed', 'disarmed', undefined]) {
    assert.equal(goalOwnsRecovery(activation === undefined
      ? { id: 'g', revision: 1, phase: 'active' }
      : { id: 'g', revision: 1, phase: 'active', activation }), true, activation ?? '缺 activation')
  }
  for (const phase of ['paused', 'blocked', 'complete']) {
    assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase }), false, phase)
  }
  assert.equal(goalOwnsRecovery(undefined), false)
})

test('尾态裁定:末行标记、可见回答、空回合、排队、窗口与人的停止', () => {
  const cfg = CONFIG()
  const completedAt = (tail) => [turnStart(1), ...(tail === undefined ? [] : [assistantAt(2, tail)]), turnEnd(3, { kind: 'completed' })]
  assert.equal(tailVerdict(completedAt('结论\nTASK_DONE'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(completedAt('结论\n(TASK_DONE)'), NOW, cfg), 'skip:有可见回答', '装饰标记不算结案')
  assert.equal(tailVerdict(completedAt('正常交代'), NOW, cfg), 'skip:有可见回答')
  assert.equal(tailVerdict(completedAt('   '), NOW, cfg), 'resume:silent')
  assert.equal(tailVerdict(completedAt('   '), NOW, resolveConfig({ resumeSilentTurns: false })), 'skip:无可见输出')
  assert.equal(tailVerdict(completedAt(undefined), NOW, cfg), 'resume:silent', '末步无 assistant 消息按空回合')
  const failedAt = (kind, tail) => [turnStart(1), ...(tail ? [assistantAt(2, tail)] : []), turnEnd(3, { kind })]
  assert.equal(tailVerdict(failedAt('error'), NOW, cfg), 'resume:error')
  assert.equal(tailVerdict(failedAt('error', '结论\nTASK_DONE'), NOW, cfg), 'skip:已结案', '失败回合末行标记算声明')
  assert.equal(tailVerdict(failedAt('error', '受阻\nTASK_BLOCKED: 依赖缺失'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(failedAt('max-tokens'), NOW, cfg), 'resume:max-tokens')
  assert.equal(tailVerdict(failedAt('max-tokens', '结论\nTASK_DONE'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(failedAt('blocked'), NOW, cfg), 'resume:interrupted')
  assert.equal(tailVerdict(failedAt('interrupted', '结论\nTASK_DONE'), NOW, cfg), 'resume:interrupted', '被打断的回合不认标记')
  assert.equal(tailVerdict([turnStart(1), doneLine(2)], NOW, cfg), 'resume:interrupted', '未闭合等同被打断')
  assert.equal(tailVerdict([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'disposed' } })], NOW, cfg), 'resume:interrupted')
  assert.equal(tailVerdict([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })], NOW, cfg), 'skip:用户取消')
  const queueAfter = (end) => [...end, inboxSpliced(4, [queuedMessage(4)])]
  assert.equal(tailVerdict(queueAfter([turnStart(1), turnEnd(2, { kind: 'completed' })]), NOW, cfg), 'resume:queued')
  assert.equal(tailVerdict(queueAfter([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })]), NOW, cfg), 'skip:用户取消', '人的停止优先于排队')
  assert.equal(tailVerdict([inboxSpliced(1, [queuedMessage(1)])], NOW, cfg), 'resume:queued', '无边界但队列有输入')
  assert.equal(tailVerdict([], NOW, cfg), 'skip:空日志')
  const stale = [turnStart(1), assistantAt(2, '   '), turnEnd(3, { kind: 'completed' })]
  assert.equal(tailVerdict(stale, stale.at(-1).time + cfg.freshMs + 1, cfg), 'skip:超出时间窗口')
  const declared = [turnStart(1), doneLine(2), turnEnd(3, { kind: 'completed' }, { declared: { marker: 'TASK_DONE' } })]
  assert.equal(tailVerdict(declared, declared.at(-1).time + cfg.freshMs + 1, cfg), 'resume:interrupted', '等收尾边界凭声明豁免窗口并按中断恢复')
})

test('冷扫目标口径:active 异常按边界原因改判,正常收尾剔除,其余相位原判直通', () => {
  const withGoal = (phase, ...tail) => [turnStart(1), goalChange(2, phase), ...tail]
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'interrupted' })), 'resume:interrupted', ACTIVE_VIEW, CONFIG()), 'resume:interrupted')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'error' })), 'resume:error', ACTIVE_VIEW, CONFIG()), 'resume:error', '原判带 resume 沿用')
  assert.equal(coldResumeReason(withGoal('active', doneLine(3), turnEnd(4, { kind: 'error' })), 'skip:已结案', ACTIVE_VIEW, CONFIG()), 'resume:error', 'error 末标被翻案')
  assert.equal(coldResumeReason(withGoal('active', doneLine(3), turnEnd(4, { kind: 'max-tokens' })), 'skip:已结案', ACTIVE_VIEW, CONFIG()), 'resume:max-tokens')
  assert.equal(coldResumeReason(withGoal('active', doneLine(3), turnEnd(4, { kind: 'blocked' })), 'skip:已结案', ACTIVE_VIEW, CONFIG()), 'resume:interrupted', 'blocked 拒绝按中断')
  assert.equal(coldResumeReason(withGoal('active'), 'resume:interrupted', ACTIVE_VIEW, CONFIG()), 'resume:interrupted', '未闭合回合是恢复边界')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'completed' })), 'resume:silent', ACTIVE_VIEW, CONFIG()), undefined, '正常收尾连同队列归 driver')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } })), 'skip:用户取消', ACTIVE_VIEW, CONFIG()), undefined)
  for (const phase of ['paused', 'blocked', 'complete']) {
    assert.equal(coldResumeReason(withGoal(phase, turnEnd(3, { kind: 'completed' })), 'resume:silent', { id: 'g1', revision: 5, phase }, CONFIG()), 'resume:silent', phase)
    assert.equal(coldResumeReason(withGoal(phase, turnEnd(3, { kind: 'completed' })), 'skip:已结案', { id: 'g1', revision: 5, phase }, CONFIG()), undefined, `${phase}: 结案不复活`)
  }
  assert.equal(coldResumeReason([turnStart(1), turnEnd(2, { kind: 'completed' })], 'resume:queued', undefined, CONFIG()), 'resume:queued', '无目标带队列直通')
  const cleared = [turnStart(1), goalChange(2, 'active'), goalClear(3), turnEnd(4, { kind: 'completed' })]
  assert.equal(coldResumeReason(cleared, 'skip:有可见回答', goalViewOf(cleared), CONFIG()), undefined, 'clear 后按普通规则')
})

test('目标视图折叠:末次 change 生效,clear 之后无目标', () => {
  assert.equal(goalViewOf([goalChange(1, 'active'), goalChange(2, 'paused')]).phase, 'paused')
  assert.equal(goalViewOf([goalChange(1, 'active'), goalClear(2)]), undefined)
  assert.equal(goalViewOf([goalChange(1, 'active')]).id, 'g1')
  assert.equal(goalViewOf([]), undefined)
})

test('恢复文案:截断与空回合专用模板,其余重启文案', () => {
  const cfg = CONFIG()
  assert.match(resumeText(cfg, 'resume:interrupted'), /dsh已重启/)
  assert.match(resumeText(cfg, 'resume:error'), /dsh已重启/)
  assert.match(resumeText(cfg, 'resume:max-tokens'), /输出上限截断/)
  assert.match(resumeText(cfg, 'resume:silent'), /没有可见输出/)
  assert.equal(resumeText(cfg, 'resume:queued'), QUEUED_RESUME_TEXT)
  for (const text of ['resume:error', 'resume:interrupted', 'resume:max-tokens', 'resume:silent'].map((v) => resumeText(cfg, v))) {
    assert.ok(text.startsWith('[keepWork] '), '恢复文案共用前缀')
  }
})

test('冷扫 active:正常收尾除真人排队外静默且零接触', async () => {
  for (const [label, tail] of [
    ['无 assistant 收尾', [turnEnd(3, { kind: 'completed' })]],
    ['空白尾部', [assistantAt(3, '   '), turnEnd(4, { kind: 'completed' })]],
    ['可见回答', [assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' })]],
    ['TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'completed' })]],
    ['TASK_BLOCKED', [blockedLine(3), turnEnd(4, { kind: 'completed' })]],
    ['排队等消费', [assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' }), inboxSpliced(5, [queuedMessage(5)])]],
    ['人已停止', [turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } })]],
  ]) {
    const events = [turnStart(1), goalChange(2, 'active'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
    const result = await scan(h)
    const humanQueue = label === '排队等消费'
    assert.equal(result.resumed, humanQueue ? 1 : 0, label)
    assert.equal(h.sent.length, humanQueue ? 1 : 0, `${label}: driver 负责正常收尾`)
    assert.deepEqual(h.goalWrites, [], `${label}: 不写目标`)
    assert.equal(h.agents.size, humanQueue ? 1 : 0, `${label}: 未物化 agent`)
    assert.equal(h.goalReads.length, humanQueue ? 2 : 0, `${label}: 仅真人排队时复核活动目标`)
  }
})

test('冷扫 active:异常边界补发对应文案,目标零改动', async () => {
  for (const [label, tail, textPattern] of [
    ['error', [turnEnd(3, { kind: 'error' })], /dsh已重启/],
    ['max-tokens', [turnEnd(3, { kind: 'max-tokens' })], /输出上限截断/],
    ['blocked', [turnEnd(3, { kind: 'blocked' })], /dsh已重启/],
    ['error 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'error' })], /dsh已重启/],
    ['max-tokens 带 TASK_BLOCKED', [blockedLine(3), turnEnd(4, { kind: 'max-tokens' })], /输出上限截断/],
    ['blocked 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'blocked' })], /dsh已重启/],
    ['interrupted', [turnEnd(3, { kind: 'interrupted' })], /dsh已重启/],
    ['interrupted 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'interrupted' })], /dsh已重启/],
    ['宿主 disposed', [turnEnd(3, { kind: 'aborted', reason: { kind: 'disposed' } })], /dsh已重启/],
    ['回合未闭合', [assistantAt(3, '话说到一半')], /dsh已重启/],
  ]) {
    const events = [turnStart(1), goalChange(2, 'active'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
    const result = await scan(h)
    assert.equal(result.resumed, 1, `${label}: 异常回合补发`)
    assert.equal(h.sent.length, 1, label)
    assert.equal(h.sent[0].via, 'followup', label)
    assert.match(h.sent[0].message.content[0].text, textPattern, label)
    assert.equal(h.sent[0].message.source.kind, RESUME_SOURCE, label)
    assert.deepEqual(h.goalWrites, [], `${label}: active 目标零写`)
    assert.ok(h.goalReads.length >= 1, `${label}: live 视图只读复核`)
  }
})

test('冷扫 active:异常回合带真人排队按队列继续插队,原队列位次不变', async () => {
  const original = queuedMessage(4, '真人的排队指令')
  const events = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'interrupted' }), inboxSpliced(4, [original])]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
  const resumeAgent = h.ctx.agents.resume
  h.ctx.agents.resume = async (options) => {
    const resolved = await resumeAgent(options)
    resolved.agent.inbox = { nextTurn: [structuredClone(original)] }
    return resolved
  }
  await scan(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].via, 'steer')
  assert.equal(h.sent[0].message.content[0].text, QUEUED_RESUME_TEXT)
  assert.equal(h.sent[0].message.source.kind, RESUME_SOURCE)
  assert.deepEqual(h.goalWrites, [], 'active 不写目标')
  assert.deepEqual(h.agents.get('s1').inbox.nextTurn.map((item) => item.id), ['q-4'], '原队列消息保持原位')
})

test('冷扫 live 优先:live 视图覆盖折叠相位,决定补发与是否恢复目标', async () => {
  const toActive = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: toActive }], goalsView: ACTIVE_VIEW })
  await scan(h1)
  assert.equal(h1.sent.length, 1, '折叠 paused,live active: 照常补发')
  assert.deepEqual(h1.goalWrites, [], 'live active 不写目标')

  const toPaused = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'interrupted' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: toPaused }], goalsView: PAUSED_VIEW })
  await scan(h2)
  assert.equal(h2.sent.length, 1, '折叠 active,live paused: 照常补发')
  assert.equal(h2.goalWrites.length, 1, '按当前 paused 相位恢复')
  assert.deepEqual(h2.goalWrites[0].ref, { id: 'g1', revision: 5 })
})

test('冷扫 live 优先:折叠无目标而 live 已挂 active,失败回合末标不拦补发', async () => {
  const events = [turnStart(1), doneLine(2), turnEnd(3, { kind: 'error' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
  await h.ctx.agents.resume({ resumeSessionId: 's1' })
  await scan(h)
  assert.equal(h.sent.length, 1, 'live active 翻案 skip:已结案')
  assert.match(h.sent[0].message.content[0].text, /dsh已重启/)
  assert.deepEqual(h.goalWrites, [])
})

test('冷扫目标切换:末次 goal/change 决定相位,clear 后按普通规则', async () => {
  const switched = [turnStart(1), goalChange(2, 'active'), goalChange(3, 'paused'), turnEnd(4, { kind: 'interrupted' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: switched }], goalsView: PAUSED_VIEW })
  await scan(h1)
  assert.equal(h1.sent.length, 1)
  assert.equal(h1.goalWrites.length, 1, '切换后的 paused 相位参与发送后恢复')
  assert.deepEqual(h1.goalWrites[0].ref, { id: 'g1', revision: 5 })

  const cleared = [turnStart(1), goalChange(2, 'active'), goalClear(3), turnEnd(4, { kind: 'interrupted' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: cleared }], goalsView: undefined })
  await scan(h2)
  assert.equal(h2.sent.length, 1, 'clear 后无目标按普通规则补发')
  assert.match(h2.sent[0].message.content[0].text, /dsh已重启/)
  assert.deepEqual(h2.goalWrites, [])
})

test('冷扫非 active:无目标普通规则,paused 发送后恢复,其余相位零目标写', async () => {
  const views = {
    paused: PAUSED_VIEW,
    blocked: { id: 'g1', revision: 5, phase: 'blocked' },
    complete: { id: 'g1', revision: 5, phase: 'complete' },
    none: undefined,
  }
  for (const [phase, view] of Object.entries(views)) {
    const base = [turnStart(1), ...(phase === 'none' ? [] : [goalChange(2, phase)])]
    const run = async (tail) => {
      const h = stubHost({ records: [{ header: { id: 's1' }, events: [...base, ...tail] }], goalsView: view })
      const result = await scan(h)
      return { h, result }
    }
    const expectedWrites = phase === 'paused' ? 1 : 0
    {
      const { h, result } = await run([turnEnd(3, { kind: 'interrupted' })])
      assert.equal(result.resumed, 1, `${phase}/interrupted`)
      assert.match(h.sent[0].message.content[0].text, /dsh已重启/, `${phase}/interrupted`)
      assert.equal(h.goalWrites.length, expectedWrites, `${phase}/interrupted 目标写`)
      if (expectedWrites === 1) assert.deepEqual(h.goalWrites[0].ref, { id: 'g1', revision: 5 })
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'error' })])
      assert.equal(h.sent.length, 1, `${phase}/error`)
      assert.match(h.sent[0].message.content[0].text, /dsh已重启/, `${phase}/error`)
      assert.equal(h.goalWrites.length, expectedWrites, `${phase}/error 目标写`)
    }
    {
      const { h, result } = await run([assistantAt(3, '   '), turnEnd(4, { kind: 'completed' })])
      assert.equal(result.resumed, 1, `${phase}/空回合`)
      assert.match(h.sent[0].message.content[0].text, /没有可见输出/, `${phase}/空回合`)
      assert.equal(h.goalWrites.length, expectedWrites, `${phase}/空回合 目标写`)
    }
    for (const [label, tail] of [
      ['可见回答', [assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' })]],
      ['TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'completed' })]],
    ]) {
      const { h } = await run(tail)
      assert.equal(h.sent.length, 0, `${phase}/${label}`)
      assert.deepEqual(h.goalWrites, [], `${phase}/${label}`)
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'completed' }), inboxSpliced(4, [queuedMessage(4)])])
      assert.equal(h.sent.length, 1, `${phase}/排队: resume:queued`)
      assert.equal(h.sent[0].via, 'steer', `${phase}/排队`)
      assert.equal(h.sent[0].message.content[0].text, QUEUED_RESUME_TEXT, `${phase}/排队`)
      assert.equal(h.goalWrites.length, expectedWrites, `${phase}/排队 目标写`)
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } }), inboxSpliced(4, [queuedMessage(4)])])
      assert.equal(h.sent.length, 0, `${phase}/人停: 排队不改写人的决定`)
      assert.deepEqual(h.goalWrites, [], `${phase}/人停`)
    }
  }
  const silentOff = stubHost({
    records: [{ header: { id: 's1' }, events: [turnStart(1), assistantAt(2, '   '), turnEnd(3, { kind: 'completed' })] }],
    goalsView: undefined,
  })
  await scan(silentOff, { overrides: { resumeSilentTurns: false } })
  assert.equal(silentOff.sent.length, 0, 'resumeSilentTurns 关闭时空回合不补')
})

test('发送后恢复:双开且当前 paused 才按最新 id revision resume', async () => {
  for (const [label, overrides, expected] of [
    ['双开', {}, 1],
    ['关闭恢复目标', { resumeGoals: false }, 0],
    ['关闭恢复暂停目标', { resumePausedGoals: false }, 0],
    ['双关', { resumeGoals: false, resumePausedGoals: false }, 0],
  ]) {
    const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW })
    await scan(h, { overrides })
    assert.equal(h.sent.length, 1, `${label}: 发送不受开关影响`)
    assert.equal(h.goalWrites.length, expected, label)
    if (expected === 1) assert.deepEqual(h.goalWrites[0].ref, { id: 'g1', revision: 5 }, `${label}: 只交 id 和 revision`)
  }
})

test('冷扫无 goals 服务:事件折叠回退裁决,发送零目标写', async () => {
  const normal = [turnStart(1), goalChange(2, 'active'), assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: normal }], noGoalsService: true })
  await scan(h1)
  assert.equal(h1.sent.length, 0, 'active 折叠视图正常收尾静默')

  const anomaly = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'error' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: anomaly }], noGoalsService: true })
  const result = await scan(h2)
  assert.equal(result.resumed, 1, 'active 折叠异常补发')
  assert.match(h2.sent[0].message.content[0].text, /dsh已重启/)
})

test('跨代接管:active 复判保留真人排队唤醒,非 active 重放尾态投递', async () => {
  const staleActive = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'completed' }), inboxSpliced(4, [queuedMessage(4)])]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: staleActive }], noGoalsService: true })
  const pending1 = (await h1.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers1 = new Map([['s1', {
    sessionId: 's1', agent: pending1, inbox: { count: 1, content: 1, plugin: 0, lastAt: 4 }, verdict: 'resume:queued', at: 50,
  }]])
  const result1 = await scan(h1, { pendingTakeovers: takeovers1 })
  assert.equal(result1.resumed, 1, 'active 正常收尾带真人排队应唤醒')
  assert.equal(h1.sent.length, 1)
  assert.equal(takeovers1.size, 0, '复判剔除后条目出清')
  assert.deepEqual(h1.goalWrites, [])

  const pausedInterrupted = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: pausedInterrupted }], goalsView: PAUSED_VIEW })
  const pending2 = (await h2.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers2 = new Map([['s1', {
    sessionId: 's1', agent: pending2, inbox: { count: 0, content: 0, plugin: 0, lastAt: 0 }, verdict: 'resume:goal:handoff', at: 50,
  }]])
  const result2 = await scan(h2, { pendingTakeovers: takeovers2 })
  assert.equal(result2.resumed, 1, '非 active 按重放尾态投递')
  assert.equal(takeovers2.size, 0)
  assert.equal(h2.sent.length, 1)
  assert.equal(h2.sent[0].via, 'followup')
  assert.match(h2.sent[0].message.content[0].text, /dsh已重启/, '重放尾态取代陈旧 goal 裁决')
  assert.equal(h2.goalWrites.length, 1)
  assert.deepEqual(h2.goalWrites[0].ref, { id: 'g1', revision: 5 })
})

test('投递故障:发送抛错由扫描捕获保留重试,无重发无目标写', async () => {
  for (const queued of [false, true]) {
    const tail = [turnEnd(3, { kind: 'interrupted' })]
    if (queued) tail.push(inboxSpliced(4, [queuedMessage(4)]))
    const events = [turnStart(1), goalChange(2, 'paused'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW, sendFault: new Error('send rejected') })
    const takeovers = new Map()
    const resumeAgent = h.ctx.agents.resume
    h.ctx.agents.resume = async (options) => {
      const resolved = await resumeAgent(options)
      if (queued) resolved.agent.inbox = { nextTurn: [structuredClone(queuedMessage(4))] }
      return resolved
    }
    const result = await scan(h, { pendingTakeovers: takeovers })
    assert.equal(result.complete, false, `${queued ? 'steer' : 'followup'} 抛错保留重试`)
    assert.equal(h.sent.length, 1, `${queued}: 只尝试一次不重发`)
    assert.deepEqual(h.goalWrites, [], `${queued}: 发送失败不走目标`)
    assert.ok(h.warnings.some((item) => item.includes('send rejected')), `${queued}: 失败进告警`)
    assert.equal(takeovers.size, 1, `${queued}: 条目留待重排`)
    if (queued) {
      assert.deepEqual(h.agents.get('s1').inbox.nextTurn.map((item) => item.id), ['q-4'], '队列输入不被失败消耗')
    }
  }
})

test('跨代接管:发送抛错保留条目重试,本轮不再投第二次', async () => {
  const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW, sendFault: new Error('steer rejected') })
  const pending = (await h.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers = new Map([['s1', {
    sessionId: 's1', agent: pending, inbox: { count: 0, content: 0, plugin: 0, lastAt: 0 }, verdict: 'resume:interrupted', at: 50,
  }]])
  const result = await scan(h, { pendingTakeovers: takeovers })
  assert.equal(result.complete, false)
  assert.equal(h.sent.length, 1, '只尝试一次')
  assert.equal(takeovers.size, 1, '失败条目保留')
  assert.deepEqual(h.goalWrites, [])
})

test('发送后目标故障:读取或恢复抛错只告警,消息不重发', async () => {
  const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h1 = stubHost({
    records: [{ header: { id: 's1' }, events }],
    goalsView: PAUSED_VIEW,
    goalFaults: { get: new Error('目标读取失败') },
  })
  const result1 = await scan(h1)
  assert.equal(result1.resumed, 1, 'get 抛错: 消息已发出')
  assert.equal(h1.sent.length, 1)
  assert.deepEqual(h1.goalWrites, [])
  assert.equal(h1.warnings.length, 1, '仅发送后复核告警一次')
  assert.match(h1.warnings[0], /目标读取失败/)

  const h2 = stubHost({
    records: [{ header: { id: 's1' }, events }],
    goalsView: PAUSED_VIEW,
    goalFaults: { resume: new Error('GOAL_INVALID_TRANSITION') },
  })
  await scan(h2)
  assert.equal(h2.sent.length, 1, 'resume 抛错不重发')
  assert.equal(h2.goalWrites.length, 1, '恢复尝试已记录')
  assert.match(h2.warnings[0], /GOAL_INVALID_TRANSITION/)
})

test('发送顺序:先投递后复核目标,写目标在发送成功之后', async () => {
  const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' }), inboxSpliced(4, [queuedMessage(4)])]
  let writesAtSend
  const h = stubHost({
    records: [{ header: { id: 's1' }, events }],
    goalsView: PAUSED_VIEW,
    onSend: () => { writesAtSend = h.goalWrites.length },
  })
  await scan(h)
  assert.equal(h.sent[0].via, 'steer')
  assert.equal(writesAtSend, 0, '发送时目标尚未写')
  assert.equal(h.goalWrites.length, 1, '发送成功后按 paused 相位恢复')
  assert.deepEqual(h.goalWrites[0].ref, { id: 'g1', revision: 5 })
})
