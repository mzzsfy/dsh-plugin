// 增量提醒:计量增量与工具调用次数双重闸门,表面被改写(剪枝/压缩)导致计量下降时重锚基线。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { advanceReminder, attachReminder, createReminderState } from '../src/reminder.mjs'

const THRESHOLD = 30_000
const FLOOR = 60_000
const TOOL_CALLS = 20

/** 默认参数下的推进:不带工具次数闸门时不会触发。 */
const step = (state, totalTokens, toolCalls = 0) =>
  advanceReminder(state, totalTokens, toolCalls, THRESHOLD, 0, 0)

test('首次观测只取基准,不触发', () => {
  const { state, fire } = step(createReminderState(), 12_000)
  assert.equal(fire, false)
  assert.equal(state.baseline, 12_000)
})

test('增量不足阈值不触发', () => {
  const state = step(createReminderState(), 1_000).state
  const next = step(state, 1_000 + THRESHOLD - 1)
  assert.equal(next.fire, false)
  assert.equal(next.state.baseline, 1_000)
})

test('增量达到阈值触发一次,基线前移且工具计数清零', () => {
  const state = step(createReminderState(), 1_000).state
  const hit = step(state, 1_000 + THRESHOLD, 7)
  assert.equal(hit.fire, true)
  assert.equal(hit.state.baseline, 1_000 + THRESHOLD)
  assert.equal(hit.state.fired, 1)
  assert.equal(hit.state.sinceTools, 0)
})

test('一步跨过两倍阈值只触发一次', () => {
  const state = step(createReminderState(), 0).state
  const hit = step(state, THRESHOLD * 2)
  assert.equal(hit.fire, true)
  assert.equal(hit.state.fired, 1)
  // 基线落在当前计量,下一观测重新累计
  const again = step(hit.state, THRESHOLD * 2 + 1)
  assert.equal(again.fire, false)
})

test('计量下降时重锚基线,不触发且后续从新基线起算', () => {
  const state = step(createReminderState(), 10_000).state
  const fired = step(state, 10_000 + THRESHOLD)
  assert.equal(fired.fire, true)
  // 剪枝/压缩把表面改写小了
  const shrunk = step(fired.state, 20_000)
  assert.equal(shrunk.fire, false)
  assert.equal(shrunk.state.baseline, 20_000)
  const next = step(shrunk.state, 20_000 + THRESHOLD)
  assert.equal(next.fire, true)
})

test('起注水位之前不注入,越过水位后从这里起算增量', () => {
  // 默认 60k 水位 + 30k 阈值:90k 才第一次提醒,60k 之前的上下文不计入增量
  const fired = []
  let state = createReminderState()
  for (const total of [2_000, 30_000, 59_999, 60_000, 75_000, 89_999, 90_000]) {
    const next = advanceReminder(state, total, total, THRESHOLD, FLOOR, TOOL_CALLS)
    state = next.state
    if (next.fire) fired.push(total)
  }
  assert.deepEqual(fired, [90_000])
})

test('水位前观测过更小的值时不被当成改写而重锚', () => {
  let state = createReminderState()
  for (const total of [0, 10_000, FLOOR, FLOOR + THRESHOLD - 1]) {
    state = advanceReminder(state, total, 999, THRESHOLD, FLOOR, TOOL_CALLS).state
  }
  const hit = advanceReminder(state, FLOOR + THRESHOLD, 999, THRESHOLD, FLOOR, TOOL_CALLS)
  assert.equal(hit.fire, true)
})

test('一步从水位前跨过阈值:水位处起算,不在同一步内补发', () => {
  const state = advanceReminder(createReminderState(), 10_000, 0, THRESHOLD, FLOOR, TOOL_CALLS).state
  const jump = advanceReminder(state, FLOOR + THRESHOLD, 999, THRESHOLD, FLOOR, TOOL_CALLS)
  assert.equal(jump.fire, false, '第一次越过水位只取基准')
  const next = advanceReminder(jump.state, FLOOR + THRESHOLD * 2, 999, THRESHOLD, FLOOR, TOOL_CALLS)
  assert.equal(next.fire, true)
})

test('计量够了但工具调用不足 20 次不触发,计量额度留着等工具', () => {
  const state = advanceReminder(createReminderState(), 0, 0, THRESHOLD, 0, TOOL_CALLS).state
  // 一次大输入就把计量顶过阈值,只调用了 3 次工具
  const blocked = advanceReminder(state, THRESHOLD, 3, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(blocked.fire, false)
  assert.equal(blocked.state.sinceTools, 3, '次数继续累计')
  assert.equal(blocked.state.baseline, 0, '基准不动,已经攒下的额度不算白攒')
  // 计量又涨了,但工具次数还不够
  const stillShort = advanceReminder(blocked.state, THRESHOLD * 2, TOOL_CALLS - 1, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(stillShort.fire, false)
  assert.equal(stillShort.state.baseline, 0)
  // 工具次数凑够的那一步就投递,不用再等计量多涨一个阈值
  const enough = advanceReminder(stillShort.state, THRESHOLD * 2, TOOL_CALLS, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(enough.fire, true)
  assert.equal(enough.state.baseline, THRESHOLD * 2)
})

test('计量过了阈值后工具次数才凑够:投递点取最后一次观测的计量', () => {
  const state = advanceReminder(createReminderState(), 0, 0, THRESHOLD, 0, TOOL_CALLS).state
  const overshoot = advanceReminder(state, THRESHOLD + 7_000, 5, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(overshoot.fire, false)
  const hit = advanceReminder(overshoot.state, THRESHOLD + 7_001, TOOL_CALLS, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(hit.fire, true)
  assert.equal(hit.state.baseline, THRESHOLD + 7_001)
})

test('大输入大输出:相邻两步之间不够 20 次工具调用就不会连发', () => {
  const state = advanceReminder(createReminderState(), 0, 0, THRESHOLD, 0, TOOL_CALLS).state
  const first = advanceReminder(state, THRESHOLD, TOOL_CALLS, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(first.fire, true)
  // 下一步输出巨大,计量又涨了两个阈值,但这之间只调用了 2 次工具
  const blocked = advanceReminder(first.state, THRESHOLD * 3, 2, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(blocked.fire, false)
  // 工具次数只差一次也继续等,计量再涨也不放行
  const stillBlocked = advanceReminder(blocked.state, THRESHOLD * 4, TOOL_CALLS - 1, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(stillBlocked.fire, false)
  const released = advanceReminder(stillBlocked.state, THRESHOLD * 4, TOOL_CALLS, THRESHOLD, 0, TOOL_CALLS)
  assert.equal(released.fire, true)
})

test('工具次数闸门为 0 时只看计量', () => {
  const state = advanceReminder(createReminderState(), 0, 0, THRESHOLD, 0, 0).state
  assert.equal(advanceReminder(state, THRESHOLD, 0, THRESHOLD, 0, 0).fire, true)
})

test('水位为 0 时退回首次观测取基准的旧行为', () => {
  const first = advanceReminder(createReminderState(), 1_000, 0, THRESHOLD, 0, 0)
  assert.equal(first.fire, false)
  assert.equal(first.state.baseline, 1_000)
  const hit = advanceReminder(first.state, 1_000 + THRESHOLD, 0, THRESHOLD, 0, 0)
  assert.equal(hit.fire, true)
})

test('阈值非正数时关闭,状态不变', () => {
  for (const threshold of [0, -1]) {
    const before = createReminderState()
    const result = advanceReminder(before, 500_000, 999, threshold, 0, TOOL_CALLS)
    assert.equal(result.fire, false)
    assert.deepEqual(result.state, before)
  }
})

test('计量不可用时既不触发也不改状态', () => {
  const before = createReminderState()
  for (const value of [undefined, null, Number.NaN]) {
    const result = advanceReminder(before, value, 999, THRESHOLD, 0, TOOL_CALLS)
    assert.equal(result.fire, false)
    assert.deepEqual(result.state, before)
  }
})

globalThis.KWX = 1
function makeHarness({ config = {}, header = { id: 'session-1' }, tokens = [0] } = {}) {
  const created = []
  const steered = []
  const session = { id: 'session-1', header }
  const agent = { session, steer: (message) => { steered.push(message) } }
  const agentCtx = {
    effect: (factory) => factory(),
    on: (name, handler) => {
      agent.listeners ??= new Map()
      agent.listeners.set(name, handler)
      return () => agent.listeners.delete(name)
    },
  }
  agent.ctx = agentCtx
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (name, handler) => {
      created.push({ name, handler })
      return () => {}
    },
    get: (name) => (name === 'tokenMeter' ? { measure: () => ({ totalTokens: tokens[0] }) } : undefined),
  }
  const resolved = {
    closureReminder: true,
    closureReminderTokens: THRESHOLD,
    closureReminderFloorTokens: FLOOR,
    closureReminderToolCalls: TOOL_CALLS,
    closureText: '[keepWork] 必须结案方式三选一',
    enforceClosure: true,
    paused: false,
    ...config,
  }
  attachReminder({ ctx, createUserMessage: (payload) => payload, readConfig: () => resolved })
  const createdEvent = created.find((entry) => entry.name === 'agent/created')
  assert.ok(createdEvent, '必须监听 agent/created')
  createdEvent.handler({ agent })
  const preStep = agent.listeners?.get('agent/pre-step')
  assert.ok(preStep, '必须在 agent.ctx 上注册 agent/pre-step')
  const onSessionEvent = agent.listeners?.get('session/event')
  assert.ok(onSessionEvent, '必须订阅 session/event 统计工具调用')
  const callTools = (count, owner = session) => {
    for (let index = 0; index < count; index += 1) {
      onSessionEvent(owner, { type: 'tool/call', seq: index, data: { name: 'bash' } })
    }
  }
  const tick = async (totalTokens) => {
    tokens[0] = totalTokens
    return preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  }
  return { agent, steered, tick, tokens, callTools, session }
}

test('接线:计量与工具次数都满足才投递,走 steer 赶上下一步', async () => {
  const h = makeHarness()
  assert.deepEqual(await h.tick(0), { kind: 'enter', messages: [] })
  assert.equal(h.steered.length, 0, '水位前只跟进计量')
  await h.tick(40_000)
  assert.equal(h.steered.length, 0, '未达水位不投递')
  await h.tick(70_000)
  assert.equal(h.steered.length, 0, '越过水位只落基准,同一步不补发')
  h.callTools(10)
  await h.tick(150_000)
  assert.equal(h.steered.length, 0, '计量已过阈值但工具次数还不够 20')
  await h.tick(150_001)
  assert.equal(h.steered.length, 0, '工具调用发生在观测点之间,本轮观测先于它')
  h.callTools(10)
  await h.tick(150_002)
  assert.equal(h.steered.length, 1, '工具次数凑够后的第一次观测就投递,不再多等一个阈值')
  assert.equal(h.steered[0].source.kind, 'keep-working:reminder')
  assert.deepEqual(h.steered[0].content, [{ type: 'text', text: '[keepWork] 必须结案方式三选一' }])
  h.callTools(20)
  await h.tick(180_010)
  assert.equal(h.steered.length, 2, '工具次数凑够的下一步就投递')
  h.callTools(1)
  await h.tick(180_011)
  assert.equal(h.steered.length, 2, '计量还差一点,不再投递')
})

test('接线:别的会话的工具调用不计入本会话', async () => {
  const h = makeHarness()
  await h.tick(0)
  await h.tick(FLOOR)
  h.callTools(25, { id: 'other-session' })
  await h.tick(FLOOR + THRESHOLD)
  assert.equal(h.steered.length, 0, '别的会话的调用不计入')
  h.callTools(TOOL_CALLS)
  await h.tick(FLOOR + THRESHOLD + 1)
  assert.equal(h.steered.length, 1)
})

test('接线:被拒绝的步骤不消耗提醒额度', async () => {
  const h = makeHarness({ config: { closureReminderFloorTokens: 0, closureReminderToolCalls: 0 } })
  await h.tick(0)
  h.tokens[0] = THRESHOLD
  const preStep = h.agent.listeners.get('agent/pre-step')
  const rejected = await preStep({ agent: h.agent }, async () => ({ kind: 'reject', reason: 'blocked' }))
  assert.deepEqual(rejected, { kind: 'reject', reason: 'blocked' })
  assert.equal(h.steered.length, 0, '被拒回合不投递')
  // 额度未消耗:下一次获准的步骤在同一计量下仍会投递
  await preStep({ agent: h.agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(h.steered.length, 1)
})

test('接线:阈值、开关与子会话三类拦截', async () => {
  const sub = makeHarness({ header: { id: 's', origin: 'subagent' } })
  await sub.tick(0)
  sub.callTools(TOOL_CALLS)
  await sub.tick(999_999)
  assert.equal(sub.steered.length, 0, '子会话不注入')

  const derived = makeHarness({ header: { id: 's', parentSession: 'root', delegationDepth: 1 } })
  await derived.tick(0)
  derived.callTools(TOOL_CALLS)
  await derived.tick(999_999)
  assert.equal(derived.steered.length, 0, '旧记录按 parentSession + delegationDepth 判子会话')

  const off = makeHarness({ config: { enforceClosure: false } })
  await off.tick(0)
  off.callTools(TOOL_CALLS)
  await off.tick(999_999)
  assert.equal(off.steered.length, 0, '关闭结案强制不注入')

  const paused = makeHarness({ config: { paused: true } })
  await paused.tick(0)
  paused.callTools(TOOL_CALLS)
  await paused.tick(999_999)
  assert.equal(paused.steered.length, 0, '全局暂停不注入')

  const zero = makeHarness({ config: { closureReminderTokens: 0 } })
  await zero.tick(0)
  zero.callTools(TOOL_CALLS)
  await zero.tick(999_999)
  assert.equal(zero.steered.length, 0, '阈值为 0 关闭')

  const quiet = makeHarness({ config: { closureReminder: false } })
  await quiet.tick(0)
  quiet.callTools(TOOL_CALLS)
  await quiet.tick(999_999)
  assert.equal(quiet.steered.length, 0, '运行中注入默认关闭')
})

// 面板写入落到 cordis 配置行的 volatile 覆盖层,运行中的 agent 仍挂着上一次 apply
// 注册的 pre-step;读数必须每步现取,不能由注册时刻的闭包固定。
test('接线:开关在装配之后再关闭,同一批 agent 立即停止注入', async () => {
  const STATIC = { enforceClosure: true, closureReminder: true, closureReminderTokens: THRESHOLD, closureText: '收紧' }
  // 面板覆盖层:装配时开关是开的,之后同一批 agent 上把它关掉
  let overrides = { closureReminderFloorTokens: 0, closureReminderToolCalls: 0 }
  const created = []
  const session = { id: 'session-1', header: { id: 'session-1' } }
  const steered = []
  const agent = { session, steer: (message) => steered.push(message) }
  agent.ctx = {
    effect: (factory) => factory(),
    on: (name, handler) => {
      agent.listeners ??= new Map()
      agent.listeners.set(name, handler)
      return () => agent.listeners.delete(name)
    },
  }
  // 计量随每次观测增长: 判据比的是相对上一次基准的增量, 恒定值永远不越过水位
  let totalTokens = 1_000
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (name, handler) => {
      created.push({ name, handler })
      return () => {}
    },
    get: (name) => (name === 'tokenMeter' ? { measure: () => ({ totalTokens }) } : undefined),
  }
  attachReminder({
    ctx,
    createUserMessage: (payload) => payload,
    readConfig: () => STATIC,
    readOverrides: () => overrides,
  })
  created.find((entry) => entry.name === 'agent/created').handler({ agent })
  const preStep = agent.listeners.get('agent/pre-step')
  const step = async (grow = 0) => {
    totalTokens += grow
    return preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
  }
  // 先落基准(首次只记水位不叫),再走一步就会越过水位叫出来
  await step()
  await step(THRESHOLD + 1)
  assert.ok(steered.length >= 1, '开关开着时必须注入, 否则本用例证明不了"关掉之后不注入"')
  const afterOpen = steered.length
  // 关掉之后同一 agent 再走几步:开关若读的是装配时刻的闭包, 这里会继续注入
  overrides = { ...overrides, closureReminder: false }
  for (let index = 0; index < 3; index++) await step(THRESHOLD + 1)
  assert.equal(steered.length, afterOpen, '关掉之后同一 agent 不再注入')
})
