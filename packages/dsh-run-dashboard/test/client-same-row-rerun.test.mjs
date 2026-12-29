import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, WS_B, SESSION_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const previous = { runId: 'same', configId: 'test', workspace: '/work/a', state: 'failed-exit', runSeq: 21, cleared: true, failureStage: '退出', failureDetail: null, exitCode: 1 }
const current = { ...previous, runId: 'next', state: 'running', runSeq: 2, failureStage: null, exitCode: null }
const page = run => ({ ok: true, ...run, lines: [{ line: 1, byteStart: 0, text: run.runSeq === 2 ? 'new' : 'old', ended: true }], nextByte: 4, atEnd: true })

async function mount(t, { queued = false, late = null } = {}) {
  let run = previous
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('test', 1000), config('other', 2000)], [], [])
      if (path === '/runs' && method === 'POST') {
        run = queued ? { ...current, state: 'queued', runSeq: 1, cleared: false } : current
        return { ok: true, ...run }
      }
      if (path === '/runs') return { ok: true, runs: [run] }
      if (path.endsWith('/log')) return run === previous && late ? late.promise : page(run)
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  await plugin.refresh()
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row[data-config-id="test"]'))
  return { plugin, q, fail: async () => {
    run = { ...current, state: 'failed-exit', failureMark: 'failed-exit', failureStage: '退出', exitCode: 7 }
    await plugin.emitFrame({ kind: 'state', ...run })
  }, start: () => plugin.click(q('.rd-row [data-action="run"]')), advance: async (source = null) => {
    run = current
    if (source) return plugin.deliverRaw(source, 'message', { data: JSON.stringify({ kind: 'state', ...run }) })
    await plugin.emitFrame({ kind: 'state', ...run })
  } }
}

test('选中记录实时失败后补齐本代退出码，不沿用上代的退出码', async t => {
  const { plugin, q, start, fail } = await mount(t)
  await start()
  const runsReads = () => plugin.calls.filter((call) => call.path === '/runs' && call.method === 'GET').length
  const before = runsReads()
  await fail()
  await plugin.refresh()
  const tailText = q('.rd-log-tail')?.textContent ?? ''
  assert.match(tailText, /失败阶段：退出/)
  assert.match(tailText, /退出码 7/)
  assert.equal(runsReads(), before, '终态状态帧自带退出码，不额外补拉 /runs')
})

test('同一行再次运行：旧代退出后不切行，接受新代并持续跟随新流', async t => {
  const { plugin, q, start } = await mount(t)
  assert.equal(q('.rd-log-text').textContent, 'old')
  const prior = plugin.sources.findLast(source => source.url.includes('runId=same'))
  await start()
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.equal(q('.rd-logbar__title'), null, '日志不再显示标题')
  assert.equal(prior.readyState, 2)
  const selected = plugin.sources.filter(s => s.readyState !== 2 && s.url.includes('runId=next'))
  assert.equal(selected.length, 1)
  assert.match(selected[0].url, /seq=2\b/)
  const send = (runSeq, text) => plugin.deliverRaw(selected[0], 'message', { data: JSON.stringify({ kind: 'output', runId: 'next', runSeq, startByte: 4, endByte: 9, text }) })
  await send(1, 'late\n')
  await send(2, 'live\n')
  assert.match(q('.rd-log').textContent, /new.*live/s)
  assert.doesNotMatch(q('.rd-log').textContent, /old|late|退出码/)
})

test('同一行再次运行：排队实例不继承旧清屏，收到全局新代状态后换流', async t => {
  const { plugin, q, start, advance } = await mount(t, { queued: true })
  await plugin.logMenuAction('clearDisplay')
  await start()
  assert.equal(q('.rd-log-text'), null, '新实例尚未过清空点，不显示上一轮的日志')
  assert.equal(plugin.calls.some(call => call.path === '/runs/next/log'), false)
  await advance()
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.equal(q('.rd-empty'), null, '新代内容回来之后不再显示已清空标记')
})

test('同一行再次运行：选中订阅先收到换代帧，无须等待全局刷新', async t => {
  const { plugin, q, start, advance } = await mount(t, { queued: true })
  await start()
  const selected = () => plugin.sources.findLast(s => s.readyState !== 2 && s.url.includes('runId=next'))
  const prior = selected()
  assert.match(prior.url, /seq=1\b/)
  assert.equal(q('.rd-log-text'), null)
  assert.equal(plugin.calls.some(call => call.path === '/runs/next/log'), false)
  const pageGate = plugin.holdEach('/runs/next/log')
  try {
    await advance(prior)
    await pageGate.waitFor(1)
    assert.equal(q('.rd-log').textContent, '加载中…', '新代尾页在途时只显示加载标记')
    assert.equal(q('.rd-log-line, .rd-log-tail, .rd-log-error'), null, '换流前清空旧代输出、退出信息和错误')
    assert.equal(prior.readyState, 2)
  } finally {
    pageGate.release(0)
    pageGate.stop()
    await plugin.refresh()
  }
  const switched = selected()
  assert.notEqual(switched, prior)
  assert.match(switched.url, /seq=2\b/)
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.doesNotMatch(q('.rd-log').textContent, /old|退出码/)
  const stream = switched
  await plugin.deliverRaw(stream, 'message', { data: JSON.stringify({ kind: 'output', runId: 'next', runSeq: 2, startByte: 4, endByte: 9, text: 'live\n' }) })
  assert.match(q('.rd-log').textContent, /new.*live/s)
  await advance()
  assert.match(q('.rd-log').textContent, /new.*live/s, '全局同代状态迟到不得重置实时输出')
  assert.equal(selected(), stream, '本轮订阅保持不变')
  assert.equal(plugin.calls.filter(call => call.path === '/runs/next/log').length, 1, '全局同代状态迟到不得重复首读')
})

const queued = { ...current, runId: 'job', configId: 'app', state: 'queued', runSeq: 1, cleared: false, queued: true, queuePosition: 1 }
const prep = { ...queued, state: 'building', cleared: true, queued: false, queuePosition: null }
const main = { ...prep, state: 'running', runSeq: 2 }

async function startFromMenu(t) {
  let live
  const gate = Promise.withResolvers()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('test', 1000), config('app', 2000)], [], [])
      if (path === '/runs' && method === 'POST') return gate.promise
      if (path === '/runs') return { ok: true, runs: [previous, ...(live ? [live] : [])] }
      if (path === '/runs/job/log') {
        if (!live) return { ok: false, code: 'run/not-found' }
        if (!live.cleared) return { ...page(live), lines: [], nextByte: 0 }
        return { ...page(live), lines: [{ line: 1, byteStart: 0, text: live.runSeq === 1 ? 'pre' : 'app', ended: true }] }
      }
      if (path.endsWith('/log')) return page(previous)
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  await plugin.refresh()
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('[data-config-id="test"]'))
  await plugin.contextMenu(q('[data-config-id="app"]'))
  await plugin.click(q('[data-menu-item="run"]'))
  const state = async record => {
    live = record
    await plugin.emitFrame({ kind: 'state', ...record })
  }
  const cancel = async () => {
    live = null
    await plugin.emitFrame({ kind: 'end', runId: 'job', runSeq: 1, reason: 'cancelled' })
  }
  const accept = async () => {
    if (live === undefined) live = queued
    gate.resolve({ ok: true, ...queued })
    await plugin.refresh()
  }
  return { plugin, q, state, accept, cancel, gate, row: () => q('.rd-row[data-config-id="app"]') }
}

test('准备日志：右键启动未选配置，受理前保留原选中，受理后不等行回读即可见准备日志', async t => {
  const { plugin, q, state, accept, row } = await startFromMenu(t)
  await state(prep)
  assert.equal(q('[data-config-id="test"]').getAttribute('aria-selected'), 'true')
  assert.equal(q('.rd-log-text')?.textContent, 'old')
  const release = plugin.hold('/runs')
  await accept()
  assert.equal(row().getAttribute('aria-selected'), 'true')
  assert.equal(row().dataset.state, 'building')
  assert.equal(q('.rd-log-text')?.textContent, 'pre')
  await state(main)
  assert.equal(q('.rd-log-text')?.textContent, 'app')
  const stream = plugin.sources.findLast(s => s.url.includes('runId=job'))
  release()
  await plugin.refresh()
  assert.equal(row().dataset.state, 'running')
  assert.equal(q('.rd-log-text')?.textContent, 'app')
  assert.notEqual(stream.readyState, 2)
})

test('准备日志：另一面板先启动同一配置，本次被拒不切换原选中和订阅', async t => {
  const { plugin, q, state, gate, row } = await startFromMenu(t)
  const stream = plugin.sources.findLast(s => s.url.includes('runId=same'))
  await state(prep)
  gate.resolve({ ok: false, code: 'run/conflict', reason: '已有活动态记录' })
  await plugin.refresh()
  assert.match(q('.rd-notice').textContent, /运行被拒.*run\/conflict/)
  assert.equal(row().dataset.state, 'building')
  assert.equal(q('[data-config-id="test"]').getAttribute('aria-selected'), 'true')
  assert.equal(q('.rd-log-text')?.textContent, 'old')
  assert.notEqual(stream.readyState, 2)
  assert.equal(plugin.calls.some(call => call.path === '/runs/job/log'), false)
})

test('准备日志：主日志已经换代，迟到的受理快照不能盖回排队', async t => {
  const { plugin, q, state, accept, row } = await startFromMenu(t)
  await state(main)
  const release = plugin.hold('/runs')
  await accept()
  assert.equal(row().dataset.state, 'running')
  assert.equal(q('.rd-log-text')?.textContent, 'app')
  const stream = plugin.sources.findLast(s => s.url.includes('runId=job'))
  assert.match(stream.url, /seq=2\b/)
  release()
  await plugin.refresh()
  assert.notEqual(stream.readyState, 2)
})

test('准备日志：清空点之前已失败，迟到的同代受理快照不能盖回排队', async t => {
  const { plugin, state, accept, row } = await startFromMenu(t)
  await state({ ...queued, queued: false, queuePosition: null, state: 'failed-beforeRun', failureStage: '清空点' })
  const release = plugin.hold('/runs')
  await accept()
  assert.equal(row().dataset.state, 'failed-beforeRun')
  release()
  await plugin.refresh()
})

test('准备日志：排队已取消，迟到的受理快照不能复活记录或打开已删除的日志', async t => {
  const { plugin, state, cancel, accept, row } = await startFromMenu(t)
  await state(queued)
  await cancel()
  const release = plugin.hold('/runs')
  await accept()
  assert.equal(row().dataset.state, 'idle')
  assert.equal(row().getAttribute('aria-selected'), 'true')
  assert.equal(plugin.calls.some(call => call.path === '/runs/job/log'), false)
  release()
  await plugin.refresh()
})

for (const record of [prep, { ...prep, state: 'failed-build', failureMark: 'failed-build', failureStage: 'build', failureDetail: '编译失败' }, main]) {
  test(`准备日志：行回读拿到排队快照，等待扫描期间收到 ${record.state}，扫描完成后保留实况`, async t => {
    const { plugin, q, state, accept, row } = await startFromMenu(t)
    const release = plugin.hold('/scan')
    const reads = () => plugin.calls.filter(call => call.path === '/runs' && call.method === 'GET').length
    const before = reads()
    await accept()
    assert.equal(reads(), before + 1)
    assert.equal(row().dataset.state, 'queued')
    assert.equal(row().getAttribute('aria-selected'), 'true')
    await state(prep)
    const stream = plugin.sources.findLast(s => s.url.includes('runId=job'))
    await plugin.deliverRaw(stream, 'message', { data: JSON.stringify({ kind: 'output', runId: 'job', runSeq: 1, startByte: 0, endByte: 4, text: 'pre\n' }) })
    assert.equal(q('.rd-log-text')?.textContent, 'pre')
    if (record !== prep) await state(record)
    assert.equal(row().dataset.state, record.state)
    release()
    await plugin.refresh()
    assert.equal(row().dataset.state, record.state)
    assert.equal(q('.rd-log-text')?.textContent, record === main ? 'app' : 'pre')
    assert.equal(reads(), before + 1, '订阅帧不触发额外回读')
    if (record.state === 'failed-build') assert.match(q('.rd-log-tail').textContent, /失败阶段：build.*编译失败/)
  })
}

test('准备日志：行回读等待扫描期间收到终结帧，旧快照不能复活已删除的记录', async t => {
  const { plugin, accept, cancel, row } = await startFromMenu(t)
  const release = plugin.hold('/scan')
  await accept()
  assert.equal(row().dataset.state, 'queued')
  await cancel()
  assert.equal(row().dataset.state, 'idle')
  release()
  await plugin.refresh()
  assert.equal(row().dataset.state, 'idle')
  assert.equal(row().getAttribute('aria-selected'), 'true')
})

test('同一行再次运行：旧代首屏在途时新代先返回，旧页迟到不能盖回去', async t => {
  const late = Promise.withResolvers()
  const { plugin, q, start } = await mount(t, { late })
  await start()
  late.resolve(page(previous))
  await plugin.refresh()
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.doesNotMatch(q('.rd-log').textContent, /old/)
})

test('失败说明直接接在最后一行输出后，列表不展开；清屏隐藏、恢复重现、换选移除', async t => {
  const { plugin, q } = await mount(t)
  assert.equal(q('.rd-row-feedback'), null)
  assert.equal(q('.rd-list [data-item]'), null)
  const tail = q('.rd-log .rd-log-tail')
  assert.equal(tail?.previousElementSibling?.textContent, 'old')
  assert.match(tail.textContent, /失败阶段：退出/)
  assert.match(tail.textContent, /退出码 1/)
  assert.equal(tail.closest('button,[role="button"]'), null)
  await plugin.click(tail)
  assert.equal(q('.rd-menu'), null)
  await plugin.logMenuAction('clearDisplay')
  assert.equal(q('.rd-log-tail'), null)
  await plugin.logMenuAction('clearDisplay')
  assert.match(q('.rd-log-tail').textContent, /退出码 1/)
  await plugin.click(q('[data-config-id="other"]'))
  assert.equal(q('.rd-log-tail'), null)
})
