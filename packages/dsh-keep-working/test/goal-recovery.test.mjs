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

import { DEFAULTS, resolveConfig } from '../src/config.mjs'
import { RESUME_SOURCE } from '../src/inbox.mjs'
import { goalOwnsRecovery } from '../src/goal.mjs'
import { coldResumeReason, goalViewOf, scanStoredSessions, tailVerdict } from '../src/scan.mjs'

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
const inboxSpliced = (seq, inserted, target = 'next-turn', removedCount = 0) =>
  event(seq, 'agent/inbox/spliced', { target, start: 0, removedCount, inserted })
const queuedMessage = (seq, text = '排队消息') => ({
  id: `q-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
})

/**
 * 最小宿主:真实扫描入口、持久层观察、目标服务记录与可物化的空闲 agent。
 * sent 记录每次投递尝试(抛错前也计);goalReads 记录读取时已有的投递次数。
 */
function stubHost({ records, goalsView, noGoalsService = false, goalReadFault, sendFault } = {}) {
  const sent = []
  const goalReads = []
  const goalWrites = []
  const warnings = []
  const agents = new Map()
  const find = (id) => records.find((item) => item.header.id === id)
  const service = noGoalsService ? undefined : {
    get: () => {
      goalReads.push(sent.length)
      if (goalReadFault) throw goalReadFault
      return goalsView
    },
    resume: () => goalWrites.push('resume'),
    create: () => goalWrites.push('create'),
    edit: () => goalWrites.push('edit'),
    clear: () => goalWrites.push('clear'),
  }
  const agentsService = {
    get: (id) => agents.get(id),
    resume: async ({ resumeSessionId }) => {
      const record = find(resumeSessionId)
      const deliver = (via) => (message) => {
        sent.push({ id: resumeSessionId, via, message })
        if (sendFault) throw sendFault
      }
      const agent = {
        id: resumeSessionId,
        session: { seq: record.events.at(-1).seq + 1 },
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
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

test('尾态裁定:末行标记与人的停止不可恢复,其余一律恢复', () => {
  const cfg = CONFIG()
  const completedAt = (tail) => [turnStart(1), ...(tail === undefined ? [] : [assistantAt(2, tail)]), turnEnd(3, { kind: 'completed' })]
  assert.equal(tailVerdict(completedAt('结论\nTASK_DONE'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(completedAt('结论\n(TASK_DONE)'), NOW, cfg), 'resume', '装饰标记不算结案')
  assert.equal(tailVerdict(completedAt('正常交代'), NOW, cfg), 'resume', '无标记继续')
  assert.equal(tailVerdict(completedAt('   '), NOW, cfg), 'resume')
  assert.equal(tailVerdict(completedAt(undefined), NOW, cfg), 'resume', '末步无 assistant 消息也继续')
  const endedAt = (kind, tail) => [turnStart(1), ...(tail ? [assistantAt(2, tail)] : []), turnEnd(3, { kind })]
  assert.equal(tailVerdict(endedAt('error'), NOW, cfg), 'resume')
  assert.equal(tailVerdict(endedAt('error', '结论\nTASK_DONE'), NOW, cfg), 'skip:已结案', '失败回合末行标记算声明')
  assert.equal(tailVerdict(endedAt('error', '受阻\nTASK_BLOCKED: 依赖缺失'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(endedAt('max-tokens'), NOW, cfg), 'resume')
  assert.equal(tailVerdict(endedAt('max-tokens', '结论\nTASK_DONE'), NOW, cfg), 'skip:已结案')
  assert.equal(tailVerdict(endedAt('blocked'), NOW, cfg), 'resume')
  assert.equal(tailVerdict(endedAt('interrupted', '结论\nTASK_DONE'), NOW, cfg), 'skip:已结案', '末行标记统一算结案')
  assert.equal(tailVerdict([turnStart(1), doneLine(2)], NOW, cfg), 'resume', '未闭合回合按恢复处理')
  assert.equal(tailVerdict([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'disposed' } })], NOW, cfg), 'resume')
  assert.equal(tailVerdict([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })], NOW, cfg), 'skip:用户取消')
  const queueAfter = (end) => [...end, inboxSpliced(4, [queuedMessage(4)])]
  assert.equal(tailVerdict(queueAfter([turnStart(1), turnEnd(2, { kind: 'completed' })]), NOW, cfg), 'skip:等待输入')
  assert.equal(tailVerdict(queueAfter([turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })]), NOW, cfg), 'skip:等待输入', '待输入先于结束原因')
  assert.equal(tailVerdict([inboxSpliced(1, [queuedMessage(1)])], NOW, cfg), 'skip:等待输入', '无边界但队列有输入')
  assert.equal(tailVerdict([], NOW, cfg), 'skip:空日志')
  const stale = [turnStart(1), assistantAt(2, '   '), turnEnd(3, { kind: 'completed' })]
  assert.equal(tailVerdict(stale, stale.at(-1).time + cfg.freshMs + 1, cfg), 'skip:超出时间窗口')
  const declared = [turnStart(1), doneLine(2), turnEnd(3, { kind: 'completed' }, { declared: { marker: 'TASK_DONE' } })]
  assert.equal(tailVerdict(declared, declared.at(-1).time + cfg.freshMs + 1, cfg), 'resume', '声明豁免窗口')
})

test('冷扫目标口径:active 正常收尾交给目标驱动,其余恢复判定不变', () => {
  const withGoal = (phase, ...tail) => [turnStart(1), goalChange(2, phase), ...tail]
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'interrupted' })), 'resume', ACTIVE_VIEW), 'resume')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'error' })), 'resume', ACTIVE_VIEW), 'resume')
  assert.equal(coldResumeReason(withGoal('active', doneLine(3), turnEnd(4, { kind: 'error' })), 'skip:已结案', ACTIVE_VIEW), undefined, '末行标记结案')
  assert.equal(coldResumeReason(withGoal('active', doneLine(3), turnEnd(4, { kind: 'blocked' })), 'skip:已结案', ACTIVE_VIEW), undefined, '末行标记结案')
  assert.equal(coldResumeReason(withGoal('active'), 'resume', ACTIVE_VIEW), 'resume', '未闭合回合恢复')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'completed' })), 'resume', ACTIVE_VIEW), undefined, '正常收尾归 driver')
  assert.equal(coldResumeReason(withGoal('active', turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } })), 'skip:用户取消', ACTIVE_VIEW), undefined)
  for (const phase of ['paused', 'blocked', 'complete']) {
    assert.equal(coldResumeReason(withGoal(phase, turnEnd(3, { kind: 'completed' })), 'resume', { id: 'g1', revision: 5, phase }), 'resume', phase)
    assert.equal(coldResumeReason(withGoal(phase, turnEnd(3, { kind: 'completed' })), 'skip:已结案', { id: 'g1', revision: 5, phase }), undefined, `${phase}: 结案不复活`)
  }
  const cleared = [turnStart(1), goalChange(2, 'active'), goalClear(3), turnEnd(4, { kind: 'completed' })]
  assert.equal(coldResumeReason(cleared, 'resume', goalViewOf(cleared)), 'resume', 'clear 后按普通规则')
})

test('目标视图折叠:末次 change 生效,clear 之后无目标', () => {
  assert.equal(goalViewOf([goalChange(1, 'active'), goalChange(2, 'paused')]).phase, 'paused')
  assert.equal(goalViewOf([goalChange(1, 'active'), goalClear(2)]), undefined)
  assert.equal(goalViewOf([goalChange(1, 'active')]).id, 'g1')
  assert.equal(goalViewOf([]), undefined)
})

test('冷扫 active:正常收尾静默且零接触', async () => {
  for (const [label, tail] of [
    ['无 assistant 收尾', [turnEnd(3, { kind: 'completed' })]],
    ['空白尾部', [assistantAt(3, '   '), turnEnd(4, { kind: 'completed' })]],
    ['可见回答', [assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' })]],
    ['TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'completed' })]],
    ['TASK_BLOCKED', [blockedLine(3), turnEnd(4, { kind: 'completed' })]],
    ['人已停止', [turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } })]],
  ]) {
    const events = [turnStart(1), goalChange(2, 'active'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
    const result = await scan(h)
    assert.equal(result.resumed, 0, label)
    assert.equal(h.sent.length, 0, `${label}: driver 负责正常收尾`)
    assert.deepEqual(h.goalWrites, [], `${label}: 不写目标`)
    assert.equal(h.agents.size, 0, `${label}: 未物化 agent`)
    assert.equal(h.goalReads.length, 0, `${label}: 无目标读取`)
  }
})

test('冷扫 active:错误回合已有子任务回灌，撤回也不再补发', async () => {
  const relay = { ...queuedMessage(3), source: { kind: 'subagent-settled' } }
  const events = [turnStart(1), goalChange(2, 'active'), inboxSpliced(3, [relay], 'next-step'),
    turnEnd(4, { kind: 'error' }), inboxSpliced(5, [], 'next-step', 1)]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
  await scan(h)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.goalWrites, [], 'active 不写目标')
  assert.equal(h.agents.size, 0)
})

test('冷扫 active:无结案标记一律补同一条文案,目标零改动', async () => {
  for (const [label, tail] of [
    ['error', [turnEnd(3, { kind: 'error' })]],
    ['max-tokens', [turnEnd(3, { kind: 'max-tokens' })]],
    ['blocked', [turnEnd(3, { kind: 'blocked' })]],
    ['interrupted', [turnEnd(3, { kind: 'interrupted' })]],
    ['宿主 disposed', [turnEnd(3, { kind: 'aborted', reason: { kind: 'disposed' } })]],
    ['回合未闭合', [assistantAt(3, '话说到一半')]],
  ]) {
    const events = [turnStart(1), goalChange(2, 'active'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
    const result = await scan(h)
    assert.equal(result.resumed, 1, `${label}: 异常回合补发`)
    assert.equal(h.sent.length, 1, label)
    assert.equal(h.sent[0].via, 'followup', label)
    assert.equal(h.sent[0].message.content[0].text, DEFAULTS.continueText, label)
    assert.equal(h.sent[0].message.source.kind, RESUME_SOURCE, label)
    assert.deepEqual(h.goalWrites, [], `${label}: active 目标零写`)
    assert.ok(h.goalReads.length >= 1, `${label}: live 视图只读复核`)
  }
})

test('冷扫 active:末行结案标记一律不可恢复', async () => {
  for (const [label, tail] of [
    ['error 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'error' })]],
    ['max-tokens 带 TASK_BLOCKED', [blockedLine(3), turnEnd(4, { kind: 'max-tokens' })]],
    ['blocked 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'blocked' })]],
    ['interrupted 带 TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'interrupted' })]],
  ]) {
    const events = [turnStart(1), goalChange(2, 'active'), ...tail]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
    const result = await scan(h)
    assert.equal(result.resumed, 0, label)
    assert.equal(h.sent.length, 0, label)
    assert.deepEqual(h.goalWrites, [], `${label}: active 目标零写`)
  }
})

test('冷扫 active：物化核实真人积压，实时队列不匹配时不发送、不写目标', async () => {
  const original = queuedMessage(4, '真人的排队指令')
  const events = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'interrupted' }), inboxSpliced(4, [original])]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
  const result = await scan(h)
  assert.equal(result.resumed, 0)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.goalWrites, [], 'active 不写目标')
  assert.deepEqual(h.agents.get('s1').inbox, { nextTurn: [], nextStep: [] })
  assert.deepEqual(events.at(-1).data.inserted, [original])
})

test('冷扫 live 优先:物化后只读当前相位复判补发资格', async () => {
  const toActive = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'completed' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: toActive }], goalsView: ACTIVE_VIEW })
  await scan(h1)
  assert.equal(h1.agents.size, 1, '折叠 paused: 空回合进入物化')
  assert.equal(h1.sent.length, 0, 'live active: 正常收尾交给目标驱动')
  assert.deepEqual(h1.goalWrites, [], 'live active 不写目标')

  const toPaused = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'interrupted' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: toPaused }], goalsView: PAUSED_VIEW })
  await scan(h2)
  assert.equal(h2.sent.length, 1, '折叠 active,live paused: 照常补发')
  assert.deepEqual(h2.goalWrites, [], 'live paused 不写目标')
})

test('冷扫 live 优先:失败回合末行结案标记不再补发', async () => {
  const events = [turnStart(1), doneLine(2), turnEnd(3, { kind: 'error' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: ACTIVE_VIEW })
  await h.ctx.agents.resume({ resumeSessionId: 's1' })
  await scan(h)
  assert.equal(h.sent.length, 0, '末行标记算结案')
  assert.deepEqual(h.goalWrites, [])
})

test('冷扫目标切换:末次 goal/change 决定相位,clear 后按普通规则', async () => {
  const switched = [turnStart(1), goalChange(2, 'active'), goalChange(3, 'paused'), turnEnd(4, { kind: 'completed' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: switched }] })
  await scan(h1)
  assert.equal(h1.sent.length, 1)
  assert.equal(h1.sent[0].message.content[0].text, DEFAULTS.continueText, '切换到 paused 后按统一文案补发')
  assert.deepEqual(h1.goalWrites, [])

  const cleared = [turnStart(1), goalChange(2, 'active'), goalClear(3), turnEnd(4, { kind: 'completed' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: cleared }], goalsView: undefined })
  await scan(h2)
  assert.equal(h2.sent.length, 1, 'clear 后无目标按普通规则补发')
  assert.equal(h2.sent[0].message.content[0].text, DEFAULTS.continueText)
  assert.deepEqual(h2.goalWrites, [])
})

test('冷扫非 active:按普通规则裁决,所有相位零目标写', async () => {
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
    {
      const { h, result } = await run([turnEnd(3, { kind: 'interrupted' })])
      assert.equal(result.resumed, 1, `${phase}/interrupted`)
      assert.equal(h.sent[0].message.content[0].text, DEFAULTS.continueText, `${phase}/interrupted`)
      assert.deepEqual(h.goalWrites, [], `${phase}/interrupted 目标写`)
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'error' })])
      assert.equal(h.sent.length, 1, `${phase}/error`)
      assert.equal(h.sent[0].message.content[0].text, DEFAULTS.continueText, `${phase}/error`)
      assert.deepEqual(h.goalWrites, [], `${phase}/error 目标写`)
    }
    {
      const { h, result } = await run([assistantAt(3, '   '), turnEnd(4, { kind: 'completed' })])
      assert.equal(result.resumed, 1, `${phase}/空回合`)
      assert.equal(h.sent[0].message.content[0].text, DEFAULTS.continueText, `${phase}/空回合`)
      assert.deepEqual(h.goalWrites, [], `${phase}/空回合 目标写`)
    }
    for (const [label, tail, expected] of [
      ['可见回答', [assistantAt(3, '正常交代'), turnEnd(4, { kind: 'completed' })], 1],
      ['TASK_DONE', [doneLine(3), turnEnd(4, { kind: 'completed' })], 0],
    ]) {
      const { h } = await run(tail)
      assert.equal(h.sent.length, expected, `${phase}/${label}`)
      assert.deepEqual(h.goalWrites, [], `${phase}/${label}`)
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'completed' }), inboxSpliced(4, [queuedMessage(4)])])
      assert.equal(h.sent.length, 0, `${phase}/排队: 队列输入留给宿主`)
      assert.equal(h.goalWrites.length, 0, `${phase}/排队 目标写`)
    }
    {
      const { h } = await run([turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } }), inboxSpliced(4, [queuedMessage(4)])])
      assert.equal(h.sent.length, 0, `${phase}/人停: 排队不改写人的决定`)
      assert.equal(h.goalWrites.length, 0, `${phase}/人停 目标写`)
    }
  }
  const silent = stubHost({
    records: [{ header: { id: 's1' }, events: [turnStart(1), assistantAt(2, '   '), turnEnd(3, { kind: 'completed' })] }],
    goalsView: undefined,
  })
  await scan(silent)
  assert.equal(silent.sent.length, 1, '空回合始终按未结案恢复')
})

test('冷扫 paused：目标恢复开关不影响消息投递，投递后不再读写目标', async () => {
  for (const [label, overrides] of [
    ['双开', {}],
    ['关闭恢复目标', { resumeGoals: false }],
    ['关闭恢复暂停目标', { resumePausedGoals: false }],
    ['双关', { resumeGoals: false, resumePausedGoals: false }],
  ]) {
    const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW })
    await scan(h, { overrides })
    assert.equal(h.sent.length, 1, `${label}: 发送不受开关影响`)
    assert.ok(h.goalReads.length > 0 && h.goalReads.every(count => count === 0), `${label}: 仅投递前读取目标`)
    assert.deepEqual(h.goalWrites, [], label)
  }
})

test('冷扫无 goals 服务:事件折叠回退裁决,发送零目标写', async () => {
  const normal = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'completed' })]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: normal }], noGoalsService: true })
  await scan(h1)
  assert.equal(h1.sent.length, 0, 'active 折叠视图正常收尾静默')

  const anomaly = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'error' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: anomaly }], noGoalsService: true })
  const result = await scan(h2)
  assert.equal(result.resumed, 1, 'active 折叠异常补发')
  assert.equal(h2.sent[0].message.content[0].text, DEFAULTS.continueText)
})

test('跨代接管:队列输入直接跳过,非 active 无队列重放尾态投递', async () => {
  const occupied = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'completed' }), inboxSpliced(4, [queuedMessage(4)])]
  const h1 = stubHost({ records: [{ header: { id: 's1' }, events: occupied }], noGoalsService: true })
  const pending1 = (await h1.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers1 = new Map([['s1', {
    sessionId: 's1', agent: pending1, verdict: 'resume', at: 50,
  }]])
  assert.equal((await scan(h1, { pendingTakeovers: takeovers1 })).scanned, 0)
  assert.equal(h1.sent.length, 0)
  assert.equal(takeovers1.size, 0)
  assert.deepEqual(h1.goalWrites, [])

  const pausedInterrupted = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: pausedInterrupted }], goalsView: PAUSED_VIEW })
  const pending2 = (await h2.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers2 = new Map([['s1', {
    sessionId: 's1', agent: pending2, verdict: 'resume', at: 50,
  }]])
  const result2 = await scan(h2, { pendingTakeovers: takeovers2 })
  assert.equal(result2.resumed, 1, '非 active 按重放尾态投递')
  assert.equal(takeovers2.size, 0)
  assert.equal(h2.sent.length, 1)
  assert.equal(h2.sent[0].via, 'followup')
  assert.equal(h2.sent[0].message.content[0].text, DEFAULTS.continueText, '重放尾态取代陈旧 goal 裁决')
  assert.deepEqual(h2.goalWrites, [], '接管只补发消息')
})

test('投递故障:发送抛错由扫描捕获保留重试,无重发无目标写', async () => {
  const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW, sendFault: new Error('send rejected') })
  const takeovers = new Map()
  const result = await scan(h, { pendingTakeovers: takeovers })
  assert.equal(result.complete, false, '发送抛错保留重试')
  assert.equal(h.sent.length, 1, '只尝试一次不重发')
  assert.deepEqual(h.goalWrites, [], '发送失败不走目标')
  assert.ok(h.warnings.some((item) => item.includes('send rejected')), '失败进告警')
  assert.equal(takeovers.size, 1, '条目留待重排')
})

test('跨代接管:发送抛错保留条目重试,本轮不再投第二次', async () => {
  const events = [turnStart(1), goalChange(2, 'paused'), turnEnd(3, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goalsView: PAUSED_VIEW, sendFault: new Error('followup rejected') })
  const pending = (await h.ctx.agents.resume({ resumeSessionId: 's1' })).agent
  const takeovers = new Map([['s1', {
    sessionId: 's1', agent: pending, at: 50,
  }]])
  const result = await scan(h, { pendingTakeovers: takeovers })
  assert.equal(result.complete, false)
  assert.equal(h.sent.length, 1, '只尝试一次')
  assert.equal(takeovers.size, 1, '失败条目保留')
  assert.deepEqual(h.goalWrites, [])
})

test('冷扫 live 目标读取抛错：回退到事件折叠的 active 判定，只补发一次', async () => {
  const events = [turnStart(1), goalChange(2, 'active'), turnEnd(3, { kind: 'error' })]
  const h = stubHost({
    records: [{ header: { id: 's1' }, events }],
    goalReadFault: new Error('目标读取失败'),
  })
  const result = await scan(h)
  assert.equal(result.resumed, 1)
  assert.deepEqual(h.sent.map(item => item.via), ['followup'])
  assert.ok(h.goalReads.length > 0 && h.goalReads.every(count => count === 0), '仅投递前尝试读取')
  assert.deepEqual(h.goalWrites, [])
})
