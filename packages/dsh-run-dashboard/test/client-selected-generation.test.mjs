import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, SESSION_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const before = { runId: 'same', workspace: '/work/a', configId: 'c1', state: 'failed-exit', runSeq: 21, cleared: true, exitCode: 1 }
const newer = { ...before, runSeq: 22, state: 'running', exitCode: null }

test('选中流先见新代：对账前清屏，恢复后只追加连续且不重复的本代输出', async t => {
  let run = before
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [run] }
      if (path === '/runs/same/log') {
        const text = run === before ? 'old' : 'new'
        return { ok: true, ...run, atEnd: true, nextByte: Buffer.byteLength(`${text}\n`),
          lines: [{ line: 1, byteStart: 0, text, ended: true }] }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  const selected = () => plugin.selectedSources().filter(s => s.readyState !== 2)
  const send = (source, frame) => plugin.deliverRaw(source, 'message', { data: JSON.stringify(frame) })
  await plugin.refresh()
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('[data-config-id="c1"]'))
  const [prior] = selected()
  assert.match(prior.url, /seq=21\b/)
  assert.equal(q('.rd-log-text').textContent, 'old')
  const gated = plugin.holdEach('/runs')
  run = newer
  await send(prior, { ...newer, kind: 'state', badge: '运行中', failureMark: null })
  await gated.waitFor(1)
  assert.equal(q('.rd-log').textContent, '')
  assert.equal(prior.readyState, 2)
  const baseline = plugin.calls.length
  gated.release(0)
  gated.stop()
  await plugin.refresh()
  await plugin.refresh()
  assert.equal(selected().length, 1)
  const [next] = selected()
  assert.match(next.url, /seq=22&at=0\b/)
  assert.deepEqual(plugin.calls.slice(baseline).filter(c => c.path === '/runs/same/log').map(c => c.search), ['?limitLines=100'])
  assert.equal(q('.rd-log-text').textContent, 'new')
  assert.doesNotMatch(q('.rd-logbar__title').textContent, /第 \d+ 轮日志/)
  await plugin.deliverRaw(next, 'open', {})
  const reads = plugin.calls.length
  const live = { kind: 'output', runId: 'same', runSeq: 22, startByte: 4, endByte: 9, text: 'live\n' }
  await send(next, { ...live, runSeq: 21, text: 'late\n' })
  assert.equal(q('.rd-log').textContent, 'new')
  await send(next, live)
  assert.equal(q('.rd-log').textContent, 'newlive')
  await send(next, live)
  assert.equal(q('.rd-log').textContent, 'newlive', '重复帧不得再次追加')
  assert.equal(plugin.calls.length, reads, '连续输出和重复帧均无需补读')
})
