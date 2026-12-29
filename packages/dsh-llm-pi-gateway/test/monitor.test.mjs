import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { CHANGE_LIMIT, monitorConfig } from '../src/history.mjs'
import { resolveProbeCall } from '../src/probe-call.mjs'
import { sampleFingerprint, setDetectorForTest } from '../src/dubias.mjs'

const minute = 60 * 1000
const target = { provider: 'echo', model: 'm/x', enabled: true }
const interval = intervalSeconds => ({ provider: target.provider, model: target.model, action: 'interval', intervalSeconds })
const key = 'echo/m/x'
const match = (id, probability = null) => ({ id, name: id.toUpperCase(), probability })

async function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: minute })
  const { createMonitor } = await import('../src/monitor.mjs')
  const requests = [], changes = [], writes = [], active = new Set()
  const scores = []
  const history = {
    monitors: () => [{ provider: target.provider, model: target.model, verified: true }],
    async putMonitor(row) { writes.push(structuredClone(row)) },
  }
  const monitor = createMonitor({
    history, active, resolveCall: async () => ({}), refresh() {},
    notify(change) { changes.push(change) },
    async sample(req, route, previous, signal) {
      requests.push({ ...req, signal })
      const outputs = [...previous, {}].slice(-3)
      return { outputs, match: outputs.length === 3 ? scores.shift() : null }
    },
    ...overrides,
  })
  const tick = async (ms = minute) => { t.mock.timers.tick(ms); await setImmediate() }
  const configure = input => monitor.configure(monitorConfig.parse(input))
  t.after(() => monitor.dispose())
  monitor.restore()
  return { monitor, active, scores, changes, requests, writes, history, tick, configure }
}

test('未验证不能计费，同名其他渠道、旧启用记录和验证失败不得解锁；验证本身不启用', async t => {
  const old = { ...monitorConfig.parse(target), match: match('old'), changes: [] }
  const writes = []
  const f = await setup(t, { history: { monitors: () => [old], async putMonitor(row) { writes.push(row) } } })
  await f.tick()
  assert.equal(f.requests.length, 0)
  assert.equal(f.monitor.snapshot()[0].enabled, false)
  assert.equal(f.monitor.snapshot()[0].match.id, 'old')
  assert.equal(writes.at(-1).enabled, false)
  await assert.rejects(f.configure(target), /先.*识别/)
  await f.monitor.verify({ ...target, provider: 'other' }, true)
  assert.equal(f.monitor.snapshot().length, 1)
  await assert.rejects(f.configure(target), /先.*识别/)
  await f.monitor.verify(target, true)
  await f.tick()
  assert.equal(f.requests.length, 0)
  assert.equal(writes.at(-1).enabled, false)
  await f.configure(target)
  await f.tick(0)
  assert.equal(f.requests.length, 1)
  await f.monitor.verify(target, false)
  assert.equal(f.monitor.snapshot()[0].enabled, true)
  await f.configure({ ...target, enabled: false })
  assert.equal(writes.at(-1).verified, false)
  await assert.rejects(f.configure(target), /先.*识别/)
  await f.tick()
  assert.equal(f.requests.length, 1)
})

test('资格提交前不开放启用；存储失效时不发布新资格，也不沿用上次验证', async t => {
  const f = await setup(t)
  const save = f.history.putMonitor
  const writing = Promise.withResolvers(), resume = Promise.withResolvers()
  f.history.putMonitor = async () => { writing.resolve(); await resume.promise }
  const grant = f.monitor.verify({ provider: 'other', model: target.model }, true)
  await writing.promise
  assert.deepEqual(f.monitor.verified(), [key])
  const denied = f.configure({ ...target, provider: 'other' })
  resume.resolve()
  await grant
  await assert.rejects(denied, /先.*识别/)
  f.history.putMonitor = async () => { throw new Error('disk') }
  await assert.rejects(f.monitor.verify(target, false), /撤销/)
  assert.equal(await f.monitor.verify(target, true), false)
  await assert.rejects(f.configure(target), /先.*识别/)
  assert.deepEqual(f.monitor.verified(), ['other/m/x'])
  assert.deepEqual(f.monitor.snapshot(), [])
  f.history.putMonitor = save
  await f.tick()
  assert.equal(f.requests.length, 0)
})

test('接续样本不串同名渠道，运行中手动识别更新匹配并保留原巡检节奏，失败保留好样本', async t => {
  const inputs = []
  const f = await setup(t, { async sample(req, route, outputs) {
    inputs.push(outputs.map(o => o.text))
    return { outputs, error: '失败' }
  } })
  const seed = id => ({ match: match(id), outputs: [1, 2, 3].map(n => ({ text: `${id}${n}` })) })
  const other = { ...target, provider: 'other' }
  await f.monitor.verify(other, true, undefined, seed('a'))
  await f.configure(target)
  await f.tick(0)
  assert.deepEqual(inputs, [[]])
  await f.configure({ ...target, enabled: false })
  await f.configure(other)
  await f.tick(minute / 2)
  assert.equal(inputs.length, 1)
  await f.monitor.verify(other, false)
  await f.monitor.verify(other, true, undefined, seed('b'))
  assert.equal(f.monitor.snapshot()[1].count, 3)
  assert.equal(f.monitor.snapshot()[1].match.id, 'b')
  assert.deepEqual(f.changes.map(item => [item.from.id, item.to.id]), [['a', 'b']])
  await f.monitor.verify(other, false)
  await f.tick(minute / 2)
  assert.deepEqual(inputs, [[], ['b1', 'b2', 'b3']])
  assert.equal(f.monitor.snapshot()[1].count, 3)
  assert.ok(!f.writes.some(row => 'outputs' in row))
})

test('按路由显式启动，重复启用不额外计费；按默认间隔巡检，概率波动不报，换模及恢复分别记一条', async t => {
  const f = await setup(t)
  await f.tick()
  assert.equal(f.requests.length, 0)
  f.scores.push(match('a', 0.5), match('a', 0.6), match('b'), match('a'))
  await f.configure(target)
  await f.tick(0)
  await f.configure(target)
  await f.tick(minute - 1)
  assert.equal(f.requests.length, 1)
  await f.tick(1)
  assert.equal(f.monitor.snapshot()[0].count, 2)
  await f.tick()
  await f.tick()
  assert.equal(f.changes.length, 0)
  assert.equal(f.writes.length, 2, '仅开启和首次完整基线落盘')
  await f.tick()
  await f.tick()
  assert.equal(f.requests.length, 6)
  assert.deepEqual(f.changes.map(c => [c.provider, c.model, c.from, c.to]), [
    ['echo', 'm/x', match('a', 0.6), match('b')], ['echo', 'm/x', match('b'), match('a')],
  ])
  const [row] = f.monitor.snapshot()
  assert.equal(row.changes[0].at, Date.now())
  assert.equal(row.changes[1].at, Date.now() - minute)
  assert.deepEqual(row.changes, f.writes.at(-1).changes)
  assert.ok(!('outputs' in row))
  await f.configure({ ...target, enabled: false })
  await f.tick()
  assert.equal(f.requests.length, 6)
  assert.deepEqual(f.monitor.snapshot()[0].changes, row.changes)
})

test('最低间隔按秒计时，到期才发下一轮', async t => {
  const f = await setup(t)
  const intervalSeconds = 10
  await f.configure({ ...target, intervalSeconds })
  await f.tick(0)
  assert.equal(f.requests.length, 1)
  await f.tick(intervalSeconds * 1000 - 1)
  assert.equal(f.requests.length, 1)
  await f.tick(1)
  assert.equal(f.requests.length, 2)
})

test('原位改间隔只替换待触发计时，保留样本、变更和错误；同值与重复开启不推迟下轮', async t => {
  const requests = []
  const f = await setup(t, { sample(req, route, outputs, signal, onSend) {
    onSend()
    requests.push({ effort: req.reasoningEffort, outputs: outputs.map(o => o.text) })
    return requests.length === 1
      ? { outputs: [...outputs.slice(1), { text: 'd' }], match: match('b'), ttftMs: 80, speed: 32 }
      : { outputs, error: '上游失败' }
  } })
  await f.monitor.verify(target, true, undefined, { outputs: ['a', 'b', 'c'].map(text => ({ text })), match: match('a') })
  await f.configure({ ...target, reasoningEffort: 'low' })
  await f.tick(); await f.tick(); await f.tick(minute / 2)
  const [before] = structuredClone(f.monitor.snapshot())
  assert.equal(before.error, '上游失败')
  assert.equal(before.changes.length, 1)
  const saved = f.writes.at(-1)

  await f.monitor.configure(interval(2 * 60))
  assert.deepEqual(f.monitor.snapshot(), [{ ...before, intervalSeconds: 2 * 60 }])
  assert.deepEqual(f.writes.at(-1), { ...saved, intervalSeconds: 2 * 60 })
  const writes = f.writes.length
  await f.tick(minute / 2)
  await f.monitor.configure(interval(2 * 60))
  await f.configure(target)
  await f.tick(1.5 * minute - 1)
  assert.equal(f.writes.length, writes)
  assert.equal(f.changes.length, 1)
  assert.equal(requests.length, 2)
  await f.tick(1)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2], { effort: 'low', outputs: ['b', 'c', 'd'] })
  await f.tick()
  assert.equal(requests.length, 3)
  await f.tick()
  assert.equal(requests.length, 4)
})

test('在途巡检改短间隔仍完成本轮，从迟到的实际发问按新间隔计时', async t => {
  const lookup = Promise.withResolvers(), sent = []
  const f = await setup(t, { resolveCall: () => lookup.promise, sample(req, route, outputs, signal, onSend) {
    onSend()
    sent.push(Date.now())
    return { outputs: [{}], match: match('a') }
  } })
  await f.configure({ ...target, intervalSeconds: 3 * 60 })
  await f.tick(0)
  assert.ok(f.active.has(key))
  await f.monitor.configure(interval(60))
  await f.tick(1000)
  lookup.resolve({})
  await f.tick(0)
  assert.equal(f.writes.at(-1).match.id, 'a')
  assert.equal(f.writes.at(-1).intervalSeconds, 60)
  await f.tick(minute - 1)
  assert.equal(sent.length, 1)
  await f.tick(1)
  assert.equal(sent[1] - sent[0], minute)
})

test('本轮已发问再改间隔：迟到的评分沿用新间隔，不把计时推迟到回包', async t => {
  const response = Promise.withResolvers(), sent = []
  const f = await setup(t, { sample(req, route, outputs, signal, onSend) {
    onSend()
    sent.push(Date.now())
    return response.promise
  } })
  await f.configure(target)
  await f.tick(0)
  assert.equal(sent.length, 1)
  await f.tick(minute / 2)
  await f.monitor.configure(interval(2 * 60))
  const savedAt = Date.now()
  await f.tick(minute / 2)
  response.resolve({ outputs: [{}], match: match('b') })
  await f.tick(0)
  assert.equal(f.writes.at(-1).match.id, 'b')
  assert.equal(f.writes.at(-1).intervalSeconds, 2 * 60)
  await f.tick(1.5 * minute - 1)
  assert.equal(sent.length, 1)
  await f.tick(1)
  assert.equal(sent[1] - savedAt, 2 * minute)
})

test('间隔写入失败不推迟原定时，重试从保存成功时起算', async t => {
  const f = await setup(t)
  await f.configure(target)
  await f.tick(0); await f.tick(minute / 2)
  f.history.putMonitor = async () => { throw Error('disk') }
  await assert.rejects(f.monitor.configure(interval(2 * 60)), /disk/)
  await f.tick(minute / 2)
  assert.equal(f.requests.length, 2)

  const resume = Promise.withResolvers()
  f.history.putMonitor = () => resume.promise
  const edit = f.monitor.configure(interval(2 * 60))
  await f.tick(minute / 2)
  const [during] = f.monitor.snapshot()
  resume.resolve()
  await edit
  assert.equal(during.intervalSeconds, 60)
  await f.tick(2 * minute - 1)
  assert.equal(f.requests.length, 2)
  await f.tick(1)
  assert.equal(f.requests.length, 3)
})

test('并发停用已先入队，改间隔提交时复核任务，不复活或改写停用项', async t => {
  const f = await setup(t)
  await f.configure(target)
  await f.tick(0)
  const stop = f.configure({ ...target, enabled: false })
  const edit = f.monitor.configure(interval(2 * 60))
  await Promise.all([stop, assert.rejects(edit, /已开启/)])
  await f.tick(2 * minute)
  assert.equal(f.requests.length, 1)
  assert.equal(f.writes.length, 2)
  assert.equal(f.writes.at(-1).enabled, false)
  assert.equal(f.writes.at(-1).intervalSeconds, 60)
})

test('查询目录耗时不挤占计费间隔；对比指标与上次有效匹配同步，不以错误轮次时间冒充', async t => {
  const lookup = Promise.withResolvers(), sent = []
  const f = await setup(t, { resolveCall: () => lookup.promise, sample(req, route, outputs, signal, onSend) {
    onSend()
    sent.push(Date.now())
    return sent.length === 1 ? { outputs, match: match('a'), ttftMs: 0, speed: 36 } : { outputs, error: '失败' }
  } })
  await f.configure(target)
  await f.tick(0)
  await f.tick(3000)
  lookup.resolve({})
  await f.tick(0)
  await f.tick(minute - 1)
  assert.equal(sent.length, 1)
  await f.tick(1)
  assert.equal(sent[1] - sent[0], minute)
  const [row] = f.monitor.snapshot()
  assert.equal(row.matchedAt, sent[0])
  assert.equal(row.lastAt, sent[1])
  assert.equal(row.ttftMs, 0)
  assert.equal(row.speed, 36)
})

test('经过慢凭据准备后仍从调用 stream 时起算间隔', async t => {
  const gate = Promise.withResolvers(), sent = []
  const llm = { adapters: new Map([['echo', { adapter: {} }]]), async prepareCall() {
    await gate.promise
    return { stream() { sent.push(Date.now()); return [] } }
  } }
  setDetectorForTest({ sdk: { generateChallenges: () => [{ prompt: 'p' }] } })
  t.after(() => setDetectorForTest(null))
  const f = await setup(t, { resolveCall: (p, m) => resolveProbeCall(llm, p, m), sample: sampleFingerprint })
  await f.configure(target)
  await f.tick(0); await f.tick(minute - 1000)
  gate.resolve(); await f.tick(0); await f.tick(1000)
  assert.equal(sent.length, 1)
  await f.tick(minute - 1000)
  assert.equal(sent[1] - sent[0], minute)
})

test('手动识别或慢请求在途跳过当轮；停用会中断，迟到结果不回写', async t => {
  const pending = Promise.withResolvers()
  let signal, calls = 0
  const f = await setup(t, { sample(req, route, prev, abort) { signal = abort; calls++; return pending.promise } })
  await f.configure(target)
  f.active.add(key)
  await f.tick(0)
  assert.equal(calls, 0)
  f.active.delete(key)
  await f.tick()
  assert.equal(f.active.has(key), true)
  await f.tick()
  assert.equal(calls, 1)
  await f.configure({ ...target, enabled: false })
  assert.equal(signal.aborted, true)
  pending.resolve({ outputs: [{}], match: match('late') })
  await f.tick()
  assert.equal(f.monitor.snapshot()[0].match, null)
  assert.equal(f.active.size, 0)
  assert.equal(f.writes.length, 2)
})

test('恢复只排启用项，不补发；保留基线、变更有界，新样本不跨供应商复用；卸载清除调度', async t => {
  const saved = { ...monitorConfig.parse(target), verified: true, match: match('a'),
    changes: Array.from({ length: CHANGE_LIMIT }, (_, i) => ({ at: CHANGE_LIMIT - i, from: match('b'), to: match('a') })) }
  const f = await setup(t, { history: {
    monitors: () => [saved, { ...saved, provider: 'stopped', enabled: false }], async putMonitor() {},
  } })
  f.scores.push(match('b'))
  await f.monitor.verify({ ...target, provider: 'other' }, true)
  await f.tick(0)
  assert.equal(f.requests.length, 0)
  await f.tick()
  await f.configure({ ...target, provider: 'other', intervalSeconds: 5 * 60 })
  await f.tick(0)
  await f.tick()
  await f.tick()
  assert.deepEqual(f.requests.map(r => r.provider), ['echo', 'other', 'echo', 'echo'])
  assert.equal(f.changes.length, 1)
  const [row, stopped, other] = f.monitor.snapshot()
  assert.equal(row.changes.length, CHANGE_LIMIT)
  assert.equal(row.changes.at(-1).at, 2)
  assert.equal(stopped.count, 0)
  assert.equal(other.count, 1)
  await f.monitor.dispose()
  await f.tick(5 * minute)
  assert.equal(f.requests.length, 4)
})

test('持久化失败不能启动；变更落盘失败不冒充已记录、后续可重试，通知失败不影响记录', async t => {
  const f = await setup(t, { notify() { throw new Error('offline') } })
  const save = f.history.putMonitor
  const fail = () => { throw new Error('disk') }
  f.history.putMonitor = fail
  await assert.rejects(f.configure(target), /disk/)
  await f.tick()
  assert.equal(f.requests.length, 0)
  f.history.putMonitor = save
  f.scores.push(match('a'), match('b'), match('b'))
  await f.configure(target)
  await f.tick(0); await f.tick(); await f.tick()
  f.history.putMonitor = fail
  await f.tick()
  assert.match(f.monitor.snapshot()[0].error, /保存/)
  assert.equal(f.monitor.snapshot()[0].changes.length, 0)
  f.history.putMonitor = save
  await f.tick()
  assert.equal(f.monitor.snapshot()[0].changes.length, 1)
  assert.equal(f.monitor.snapshot()[0].match.id, 'b')
})

test('模型目录挂起时停用仍释放互斥，旧查询迟到不得再发挑战', async t => {
  const lookup = Promise.withResolvers()
  const f = await setup(t, { resolveCall: () => lookup.promise })
  await f.configure(target)
  await f.tick(0)
  assert.ok(f.active.has(key))
  await f.configure({ ...target, enabled: false })
  await f.tick(0)
  assert.equal(f.active.has(key), false)
  lookup.resolve({})
  await f.tick()
  assert.equal(f.requests.length, 0)
})

test('路由失效不发问；重新可用后重试，仅下一轮调整思考等级', async t => {
  let available = true
  const efforts = []
  const f = await setup(t, { resolveCall: () => available ? {} : null, sample(req) {
    efforts.push(req.reasoningEffort)
    return { outputs: [], retry: 'low', error: 'retry' }
  } })
  await f.configure(target)
  available = false
  await f.tick(0)
  assert.match(f.monitor.snapshot()[0].error, /路由/)
  available = true
  await f.tick(); await f.tick()
  assert.deepEqual(efforts, ['off', 'low'])
})
