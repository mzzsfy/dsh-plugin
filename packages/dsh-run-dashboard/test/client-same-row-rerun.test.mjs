import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, WS_B, SESSION_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const previous = { runId: 'same', configId: 'test', workspace: '/work/a', state: 'failed-exit', runSeq: 21, cleared: true, failureStage: '退出', failureDetail: null, exitCode: 1 }
const current = { ...previous, state: 'running', runSeq: 22, failureStage: null, exitCode: null }
const page = run => ({ ok: true, ...run, lines: [{ line: 1, byteStart: 0, text: run.runSeq === 21 ? 'old' : 'new', ended: true }], nextByte: 4, atEnd: true })

async function mount(t, { queued = false, late = null } = {}) {
  let run = previous
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('test', 1000), config('other', 2000)], [], [])
      if (path === '/runs' && method === 'POST') {
        run = queued ? { ...previous, state: 'queued' } : current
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
  const selected = plugin.sources.filter(s => s.readyState !== 2 && s.url.includes('runId=same'))
  assert.equal(selected.length, 1)
  assert.match(selected[0].url, /seq=22/)
  const send = (runSeq, text) => plugin.deliverRaw(selected[0], 'message', { data: JSON.stringify({ kind: 'output', runId: 'same', runSeq, startByte: 4, endByte: 9, text }) })
  await send(21, 'late\n')
  await send(22, 'live\n')
  assert.match(q('.rd-log').textContent, /new.*live/s)
  assert.doesNotMatch(q('.rd-log').textContent, /old|late|退出码/)
})

test('同一行再次运行：排队尚未过清空点，收到全局新代状态后解除清屏并换流', async t => {
  const { plugin, q, start, advance } = await mount(t, { queued: true })
  await plugin.logMenuAction('clearDisplay')
  await start()
  assert.match(q('.rd-empty')?.textContent ?? '', /已清空显示/)
  await advance()
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.equal(q('.rd-empty'), null, '新代内容回来之后不再显示已清空标记')
})

test('同一行再次运行：选中订阅先收到换代帧，无须等待全局刷新', async t => {
  const { plugin, q, start, advance } = await mount(t, { queued: true })
  await start()
  const selected = () => plugin.sources.findLast(s => s.readyState !== 2 && s.url.includes('runId=same'))
  const prior = selected()
  assert.match(prior.url, /seq=21\b/)
  assert.equal(q('.rd-log-text').textContent, 'old')
  const pageGate = plugin.holdEach('/runs/same/log')
  await advance(prior)
  await pageGate.waitFor(1)
  assert.equal(q('.rd-log').textContent, '', '换流前先清空旧代输出')
  assert.equal(prior.readyState, 2)
  pageGate.release(0)
  pageGate.stop()
  await plugin.refresh()
  const switched = selected()
  assert.notEqual(switched, prior)
  assert.match(switched.url, /seq=22\b/)
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.doesNotMatch(q('.rd-log').textContent, /old|退出码/)
  const stream = switched
  await plugin.deliverRaw(stream, 'message', { data: JSON.stringify({ kind: 'output', runId: 'same', runSeq: 22, startByte: 4, endByte: 9, text: 'live\n' }) })
  assert.match(q('.rd-log').textContent, /new.*live/s)
  await advance()
  assert.match(q('.rd-log').textContent, /new.*live/s, '全局同代状态迟到不得重置实时输出')
  assert.equal(selected(), stream, '本轮订阅保持不变')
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
