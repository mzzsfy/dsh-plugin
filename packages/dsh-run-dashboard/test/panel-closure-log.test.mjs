import { test } from 'node:test'
import assert from 'node:assert/strict'
import { config, loadPlugin, logTextOf, scanOf, sessionsState, workspacesState, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

const run = { configId: 'web', runId: 'live', workspace: WS_A.path, runSeq: 2, cleared: true, state: 'running' }
const page = (text, runSeq = 2) => {
  let pos = 0
  const lines = text.split('\n').map((value, i) => {
    const row = { line: i + 1, byteStart: pos, text: value }
    pos += Buffer.byteLength(value) + 1
    return row
  })
  return { ok: true, cleared: true, runSeq, lines, firstLine: 1, firstLineByte: 0, nextByte: pos, totalBytes: pos, atEnd: true, lossy: false }
}

async function view(routes, current = run) {
  const p = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes(request) {
      if (request.path === '/scan') return scanOf(WS_A.path, [config('web', 1)], [], [])
      if (request.path === '/runs') return { ok: true, runs: [{ ...current }] }
      return routes(request) ?? { ok: true }
    },
  })
  const q = selector => p.document.querySelector(selector)
  const click = selector => p.click(q(selector))
  await click('.rd-ball')
  await click('[data-config-id="web"]')
  const output = (startByte, text) => p.deliverRaw(p.selectedSources().at(-1), 'message', { data: JSON.stringify({ kind: 'output', runId: run.runId,
    runSeq: 2, startByte, endByte: startByte + Buffer.byteLength(text), text }) })
  const reconnect = async () => {
    await p.deliverRaw(p.sources[0], 'error', {})
    await p.deliverRaw(p.sources[0], 'open', {})
  }
  return { p, click, q, output, reconnect, log: () => logTextOf(p.document) }
}

test('同代文件截短到最后一行中部：用新尾页替换，恢复期间新帧从新位置续上', async () => {
  let tail = page('head\nremove')
  const { p, output, reconnect, log } = await view(({ path }) => path.endsWith('/log') ? tail : null)
  const release = p.hold('/runs/live/log')
  tail = page('head\nhi')
  await reconnect()
  await output(tail.totalBytes, 'new\n')
  await p.React.act(async () => release())
  await p.refresh()
  assert.equal(log(), 'headhinew')
  assert.equal(p.calls.filter(call => call.path === '/runs/live/log').length, 2)
})

test('快照仍在写入：短于已收到的输出，但未低于上次确认的文件大小，保留新帧', async () => {
  const { output, reconnect, log } = await view(({ path }) => path.endsWith('/log') ? page('head') : null)
  await output(5, 'first\nsecond\n')
  await reconnect()
  await output(18, 'last\n')
  assert.equal(log(), 'headfirstsecondlast')
})

test('浅搜步进滚动到对应原文，持续输出不抢位置，点击恢复跟随后滚到底部', async () => {
  const { p, click, q, output } = await view(() => page('error1\nother\nerror2'))
  const box = q('.rd-log')
  Object.defineProperties(box, { scrollHeight: { value: 1200 }, clientHeight: { value: 260 } })
  const seen = []
  p.dom.window.HTMLElement.prototype.scrollIntoView = function () {
    seen.push(this.closest('[data-log-line]')?.dataset.logLine)
    box.scrollTop = 42
  }
  await p.logMenuAction('searchLog')
  await p.typeInto(q('[data-find="input"]'), 'error')
  await click('[data-find="next"]')
  await click('[data-find="next"]')
  await click('[data-find="prev"]')
  assert.deepEqual(seen, ['1', '3', '1'])
  await output(20, 'error3\n')
  assert.equal(box.scrollTop, 42)
  await click('[data-role="resume-log"]')
  assert.equal(box.scrollTop, box.scrollHeight)
  assert.equal(q('[data-role="resume-log"]'), null)
})

const matchLog = ({ path, body }, runSeq = 2) => {
  if (path.endsWith('/log')) return page('latest', runSeq)
  if (path.endsWith('/search')) return {
    ok: true, runSeq, snapshotId: 's1', fileBytes: 320, totalMatches: 2, truncatedAt: 1000,
    page: { pageIndex: 1, pageSize: 100, hasNext: false, items: [3, 7].map((column, i) => ({
      index: i + 1, line: 30, byte: 124, column, summary: '𠀀 hit hit', inTruncatedTail: false,
    })) },
  }
  if (path === '/search/context') return { ok: true, runSeq, lines: ['previous', '𠀀 \x1b[31mhit hit', 'next'],
    matchLine: 1, matchIndex: JSON.parse(body).matchIndex, truncated: [], inTruncatedTail: false }
}

test('深搜 Enter 单次发起，组合选字不误搜', async () => {
  const { p, q, click } = await view(matchLog)
  await p.logMenuAction('searchLog')
  await click('[data-find="deep"]')
  const input = q('[data-deep="query"]')
  await p.typeInto(input, 'hit')
  const searches = () => p.calls.filter(call => call.path.endsWith('/search'))
  await p.React.act(async () => input.dispatchEvent(new p.dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
  assert.equal(searches().length, 0)
  await p.keyDown(input, 'Enter')
  assert.equal(searches().length, 1)
  assert.equal(JSON.parse(searches()[0].body).pattern, 'hit')
  assert.ok(q('[data-deep="item"]'))
})

async function locate({ p, click, q }) {
  await p.logMenuAction('searchLog')
  await p.typeInto(q('[data-find="input"]'), 'hit')
  await click('[data-find="deep"]')
  await click('[data-deep="item"][data-index="2"]')
  assert.ok(q('[data-deep="locate"]'))
  await click('[data-deep="locate"]')
  assert.equal(q('[data-deep="modal"]'), null)
  const line = q('.rd-log [data-log-line="30"]')
  assert.equal(line?.querySelector('.rd-find-hit--current')?.textContent, 'hit')
  assert.equal(line.querySelectorAll('mark')[1].classList.contains('rd-find-hit--current'), true)
  assert.equal(p.calls.filter(call => call.path === '/search/release').length, 1)
}

test('定位未加载的深搜命中：按剥 ANSI 后的码点列定位同一行第二处，返回实时不丢输出', async () => {
  const v = await view(matchLog)
  await locate(v)
  await v.output(7, 'more\n')
  assert.doesNotMatch(v.log(), /more/)
  await v.click('[data-role="resume-log"]')
  assert.match(v.log(), /latestmore/)
  assert.doesNotMatch(v.log(), /previous/)
  assert.equal(v.p.selectedSources().length, 1)
})

const previous = { ...run, archived: true, runId: 'archive-1', runSeq: 1, state: 'failed-exit', exitCode: 17,
  startedAt: '2025-01-01T00:00:00.000Z', logPath: '/logs/archive.log' }
const historyView = async (current = { ...run, previous }) => {
  const v = await view(request => {
    if (request.path === '/runs/live/log') return page('running')
    if (request.path === '/runs/archive-1' && request.method === 'DELETE') {
      delete current.previous
      return { ok: true }
    }
    return matchLog(request, 1)
  }, current)
  assert.ok(v.q('.rd-more [data-role="previous-run"]'), '上次运行只在更多菜单内')
  return v
}

async function moreAction({ q, click }, role) {
  if (!q('.rd-more').open) await click('.rd-more summary')
  await click(`.rd-more[open] [data-role="${role}"]`)
  if (q('.rd-more')?.open) await click('.rd-more summary')
}

test('上次运行紧跟只看异常，开关前后日志区都不占切换或摘要行', async () => {
  const v = await historyView({ ...run, previous, state: 'failed-exit', exitCode: 2 })
  const { q, log } = v
  const currentLog = log()
  const entry = () => q('.rd-more [data-role="previous-run"]')
  const noBar = () => {
    assert.ok(!q('.rd-float-body :is([data-role="history"], [data-role="history-more"], [data-role="previous-run"]), [data-role="current-run"]'))
    assert.doesNotMatch(q('.rd-log-pane').textContent, /上次运行|当前运行/)
  }
  assert.equal(entry().type, 'checkbox')
  assert.equal(entry().getAttribute('aria-label'), '上次运行')
  assert.ok(q('[data-role="only-issues"]').closest('label').nextElementSibling === entry().closest('label'))
  assert.equal(entry().checked, false)
  noBar()
  await moreAction(v, 'previous-run')
  assert.equal(entry().checked, true)
  assert.match(log(), /latest/)
  const source = () => q('.rd-float-bar [data-role="log-source"]')
  assert.match(source()?.textContent ?? '', /.+上次运行/)
  assert.match(q('.rd-more [data-role="history"]').textContent, /退出码 17/)
  const actions = q('.rd-more [data-role="history-more"]')
  assert.match(actions.getAttribute('aria-label') ?? actions.textContent, /上次运行更多操作.*退出码 17/)
  noBar()
  await moreAction(v, 'previous-run')
  assert.equal(entry().checked, false)
  assert.equal(log(), currentLog)
  assert.equal(source(), null)
  assert.ok(!q('[data-role="history-more"]'))
  noBar()
})

test('上次运行的搜索、原文、单独清理都指向独立编号，禁用过程控制且不订阅历史，成功回当前跟随', async () => {
  const v = await historyView()
  const { p, q, click, log, output } = v
  const opened = []
  p.dom.window.open = url => { opened.push(url); return {} }
  await moreAction(v, 'previous-run')
  assert.match(log(), /latest/)
  assert.match(q('[data-role="history"]').textContent, /17/)
  assert.ok(p.selectedSources().every(source => source.readyState === 2))
  assert.equal(q('[data-run-id="live"] [data-action]'), null)
  await locate(v)
  assert.equal(q('[data-role="resume-log"]').textContent, '返回日志末尾')
  await click('[data-role="resume-log"]')
  assert.match(log(), /latest/)
  await moreAction(v, 'history-more')
  assert.equal(q('[data-menu-item="stop"], [data-menu-item="restart"], [data-menu-item="run"]'), null)
  await click('[data-role="open-log-file"]')
  await click('[data-role="open-log-file"]')
  assert.deepEqual(opened, [`/api/dsh-run-dashboard/runs/archive-1/raw?workspaceId=${WS_A.workspaceId}`])
  await click('[data-menu-item="clear"]')
  const confirm = q('[data-role="confirm"]').textContent
  assert.match(confirm, /archive-1/)
  assert.match(confirm, /不影响当前/)
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
  await click('[data-role="confirm-ok"]')
  assert.ok(!q('[data-role="history"], [data-role="previous-run"]'))
  await output(8, 'back\n')
  assert.equal(log(), 'runningback')
  const calls = p.calls.filter(call => call.path.includes('archive-1') || call.path.startsWith('/search/'))
  assert.deepEqual(calls.map(call => call.path), ['/runs/archive-1/log', '/runs/archive-1/search', '/search/context', '/search/release', '/runs/archive-1'])
  assert.equal(calls.at(-1).method, 'DELETE')
  assert.deepEqual(JSON.parse(calls.at(-1).body), { confirm: true })
  for (const call of calls) assert.equal(call.headers['x-dsh-workspace-id'], WS_A.workspaceId)
})

test('保留同号状态帧的历史摘要，外部清理时撤销确认并自动回当前', async () => {
  const { p, q, click, log } = await historyView()
  await moreAction({ q, click }, 'previous-run')
  await p.emitFrame({ kind: 'state', ...run })
  assert.match(log(), /latest/)
  await moreAction({ q, click }, 'history-more')
  await click('[data-menu-item="clear"]')
  await p.emitFrame({ kind: 'end', runId: previous.runId, runSeq: previous.runSeq, reason: 'cleared' })
  assert.equal(q('[data-role="confirm"]'), null)
  assert.ok(!q('[data-role="history"], [data-role="previous-run"]'))
  assert.equal(log(), 'running')
  assert.equal(p.calls.some(call => call.method === 'DELETE'), false)
})

test('新编号取代选中的运行时回到当前，按需补读上次摘要，不复活老编号', async () => {
  const current = { ...run, previous }
  const v = await historyView(current)
  const { p, q } = v
  await moreAction(v, 'previous-run')
  Object.assign(current, { runId: 'new', runSeq: 1, previous: { ...previous, runId: 'archive-2' } })
  await p.emitFrame({ kind: 'state', ...run, runId: 'new', runSeq: 1, archiveRunId: 'archive-2' })
  assert.match(p.selectedSources().at(-1).url, /runId=new/)
  assert.equal(q('[data-role="previous-run"]')?.checked, false)
  await moreAction(v, 'previous-run')
  assert.equal(p.calls.some(call => call.path === '/runs/archive-2/log'), true)
  await moreAction(v, 'previous-run')
  assert.match(p.selectedSources().at(-1).url, /runId=new/)
})

test('清理本轮时先告知上次日志会一并被清理', async () => {
  const { p, click, q } = await historyView({ ...run, state: 'exited', previous })
  await p.contextMenu(q('[data-run-id="live"]'))
  await click('[data-menu-item="clear"]')
  assert.match(q('[data-role="confirm"]').textContent, /上次运行/)
})

test('新实例受理仍在准备：清空点淘汰前次历史后，按新代取回刚归档的日志', async () => {
  const current = { ...run, previous }
  const { p, q, click } = await historyView(current)
  Object.assign(current, { runId: 'new', state: 'queued' })
  await p.emitFrame({ kind: 'state', ...run, runId: 'new', state: 'queued', archiveRunId: previous.runId })
  assert.ok(q('[data-role="previous-run"]'))
  await p.emitFrame({ kind: 'end', runId: previous.runId, runSeq: previous.runSeq, reason: 'cleared' })
  assert.equal(q('[data-role="previous-run"]'), null)
  Object.assign(current, { state: 'running', runSeq: 3, previous: { ...previous, runId: 'archive-2' } })
  await p.emitFrame({ kind: 'state', ...run, runId: 'new', runSeq: 3, archiveRunId: 'archive-2' })
  assert.ok(q('[data-role="previous-run"]'))
  await moreAction({ q, click }, 'previous-run')
  assert.equal(p.calls.at(-1).path, '/runs/archive-2/log')
})

test('在途补读尚未取得归档时收到淘汰帧，不能重新展示已淘汰的历史编号', async () => {
  const current = { ...run, previous }
  const { p, q } = await historyView(current)
  const release = p.hold('/runs')
  Object.assign(current, { runId: 'new' })
  await p.emitFrame({ kind: 'state', ...run, runId: 'new', archiveRunId: previous.runId })
  await p.emitFrame({ kind: 'end', runId: previous.runId, runSeq: previous.runSeq, reason: 'cleared' })
  await p.React.act(async () => release())
  await p.refresh()
  assert.equal(q('[data-role="previous-run"]') !== null, false)
})
