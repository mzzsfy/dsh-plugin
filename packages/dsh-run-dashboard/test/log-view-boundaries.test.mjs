import { test } from 'node:test'
import { splitLines } from '../src/lib/log-reader.mjs'
import assert from './helpers/dom-assert.mjs'
import {
  SESSION_A, WS_A, buttonByAria, config, loadPlugin, scanOf, sessionsState, workspacesState,
} from './helpers/panel-harness.mjs'

const runs = ['alpha', 'beta'].map(configId => ({
  configId, runId: `run-${configId}`, workspace: WS_A.path, state: 'running', runSeq: 3, cleared: true,
}))
const alphaLog = '/runs/run-alpha/log'
const betaLog = '/runs/run-beta/log'

// 按实际读取协议切行，正文不含 LF，游标包含 LF。
function page(run, text, firstLine = 1) {
  const bytes = Buffer.from(text)
  const { lines } = splitLines(bytes)
  const first = lines[firstLine - 1]
  return {
    ok: true, runId: run.runId, runSeq: run.runSeq, cleared: true,
    totalLines: lines.length, totalBytes: bytes.length, firstLine, firstLineByte: first.byteStart,
    lines: lines.slice(firstLine - 1).map(({ line, text, byteStart }) => ({ line, text, byteStart })),
    nextByte: bytes.length, atEnd: true, lossy: false, truncated: [], windowStart: null,
  }
}

async function openAlpha(t, readAlpha) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, search }) => {
      if (path === '/scan') return scanOf(WS_A.path, [config('alpha', 1), config('beta', 2)], [], [])
      if (path === '/runs') return { ok: true, runs }
      if (path === alphaLog) return readAlpha(new URLSearchParams(search))
      if (path === betaLog) return page(runs[1], 'new-record\n')
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  const visibleLines = () => [...plugin.document.querySelectorAll('.rd-log .rd-log-text')].map(node => node.textContent)
  const reads = () => plugin.calls.filter(call => call.path === alphaLog).map(call => Object.fromEntries(new URLSearchParams(call.search)))
  const reconnect = async () => {
    const global = plugin.sources.find(source => !source.url.includes('runId='))
    await plugin.deliverRaw(global, 'error', {})
    await plugin.deliverRaw(global, 'open', {})
  }
  const output = async (startByte, text) => {
    const stream = plugin.selectedSources().findLast(source => source.readyState !== 2)
    assert.ok(stream, '选中记录仍有活动订阅')
    const frame = { kind: 'output', runId: 'run-alpha', runSeq: 3, startByte, endByte: startByte + Buffer.byteLength(text), text }
    await plugin.deliverRaw(stream, 'message', { data: JSON.stringify(frame) })
  }
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row[data-config-id="alpha"]'))
  assert.deepEqual(visibleLines(), ['seed'])
  return { plugin, q, visibleLines, reads, reconnect, output }
}

// 两个场景只改变清空时机：先清空不阻止后续恢复，补读中清空则取消本次恢复。
for (const clearFirst of [true, false]) {
  const scenario = clearFirst
    ? 'ACC-LOGV-52 / ACC-LOGV-35 先清空再重连：从隐藏的帧末尾补读，恢复显示时顺序接上重拉页与暂存帧'
    : 'ACC-LOGV-40 / ACC-LOGV-43 补读中清空：保留原区间，丢弃未显示的重拉页、暂存帧和迟到的补读页'
  test(scenario, async t => {
    const tail = Array.from({ length: 100 }, (_, index) => `tail-${index + 1}`)
    const snapshot = ['seed', '热', 'missed', ...tail].join('\n') + '\n'
    const pending = Promise.withResolvers()
    let disconnected = false
    const { plugin, q, visibleLines, reads, reconnect, output } = await openAlpha(t, query => {
      if (!disconnected) return page(runs[0], 'seed\n')
      if (query.has('afterByte')) return pending.promise
      return page(runs[0], snapshot, 4)
    })
    if (clearFirst) await plugin.click(buttonByAria(plugin.document, '清空显示'))
    await output(Buffer.byteLength('seed\n'), '热\n')
    disconnected = true
    try {
      await reconnect()
      assert.deepEqual(reads(), [
        { limitLines: '100' }, { limitLines: '100' },
        { afterByte: String(Buffer.byteLength('seed\n热\n')), runSeq: '3', limitLines: '200' },
      ])
      await output(Buffer.byteLength(snapshot), 'staged\n')
      assert.deepEqual(visibleLines(), clearFirst ? [] : ['seed', '热'], '补读未返回时不提前放出重拉结果或暂存帧')
      if (!clearFirst) await plugin.click(buttonByAria(plugin.document, '清空显示'))
    } finally {
      pending.resolve(page(runs[0], snapshot, 3))
      await plugin.refresh()
    }
    assert.match(q('.rd-logbar__title').textContent, /已清空显示/)
    assert.deepEqual(visibleLines(), [])
    await plugin.click(buttonByAria(plugin.document, '恢复显示'))
    assert.equal(reads().length, 3, '恢复显示直接使用区间，不再发起读取')
    assert.deepEqual(visibleLines(), clearFirst ? ['seed', '热', 'missed', ...tail, 'staged'] : ['seed', '热'])
  })
}

test('ACC-LOGV-40 重拉悬挂时页末帧不丢失：恢复结果返回后仍显示紧邻页末尾的帧', async t => {
  const recoveryPage = page(runs[0], 'seed\nserver-tail\n')
  const pendingReload = Promise.withResolvers()
  let disconnected = false
  let recoveryReads = 0
  const { plugin, visibleLines, reconnect, output } = await openAlpha(t, query => {
    if (!disconnected) return page(runs[0], 'seed\n')
    assert.equal(query.has('afterByte'), false, '本场景只验证重拉悬挂期间的帧')
    recoveryReads += 1
    if (recoveryReads === 1) return pendingReload.promise
    return recoveryPage
  })

  disconnected = true
  await reconnect()
  assert.equal(recoveryReads, 1, '全局重连后已进入实际重拉')

  const endByte = recoveryPage.nextByte
  await output(endByte, 'frame-B\n')
  assert.deepEqual(visibleLines(), ['seed'], '重拉未返回时暂不显示重拉页或暂存帧')

  pendingReload.resolve(recoveryPage)
  await plugin.refresh()
  assert.deepEqual(visibleLines(), ['seed', 'server-tail', 'frame-B'], '帧B紧邻重拉页末尾时恢复后仍保留')
})

test('ACC-LOGV-43 补读悬挂时再次全局重连：另起恢复并保留暂存帧，迟到旧页不得污染', async t => {
  const firstReload = page(runs[0], 'seed\nmissed\nserver-tail\n', 3)
  const staleCatchup = page(runs[0], 'seed\nstale-page\n', 2)
  const secondReloadPage = page(runs[0], 'seed\nfresh-tail\n')
  const firstCatchup = Promise.withResolvers()
  const secondReload = Promise.withResolvers()
  const catchupStarted = Promise.withResolvers()
  const secondReloadStarted = Promise.withResolvers()
  let disconnected = false
  let openingReads = 0
  const { plugin, visibleLines, reconnect, output } = await openAlpha(t, query => {
    if (!disconnected) return page(runs[0], 'seed\n')
    if (query.has('afterByte')) {
      catchupStarted.resolve()
      return firstCatchup.promise
    }
    openingReads += 1
    if (openingReads === 1) return firstReload
    if (openingReads === 2) {
      secondReloadStarted.resolve()
      return secondReload.promise
    }
    return secondReloadPage
  })

  disconnected = true
  await reconnect()
  await catchupStarted.promise
  await output(secondReloadPage.nextByte, 'frame-A\n')
  assert.deepEqual(visibleLines(), ['seed'], '第一次补读悬挂时暂存帧A，不提前显示重拉页或帧')

  await reconnect()
  await plugin.refresh()
  assert.equal(openingReads, 2, '全局再次重连应另起重拉，不等待第一次补读')
  await secondReloadStarted.promise

  firstCatchup.resolve(staleCatchup)
  await plugin.refresh()
  assert.deepEqual(visibleLines(), ['seed'], '迟到的第一次补读页不得污染新一轮恢复')

  secondReload.resolve(secondReloadPage)
  await plugin.refresh()
  assert.deepEqual(visibleLines(), ['seed', 'fresh-tail', 'frame-A'], '新重拉完成后保留已暂存帧A')
})

test('ACC-LOGV-47 / ACC-LOGV-57 重拉失败后切换记录：新读取在途时只显示加载标记，不残留错误和旧正文', async t => {
  let unreadable = false
  const { plugin, q, visibleLines, reconnect, output } = await openAlpha(t, () => unreadable
    ? { ok: false, code: 'log/unreadable', reason: 'file-missing' }
    : page(runs[0], 'seed\n'))
  unreadable = true
  await reconnect()
  await output(Buffer.byteLength('seed\n'), 'still-live\n')
  assert.match(q('.rd-log-error').textContent, /读取失败/)
  assert.deepEqual(visibleLines(), ['seed', 'still-live'], '重拉读不出仍续发订阅，保留原区间并追加后续帧')

  const release = plugin.hold(betaLog)
  try {
    await plugin.click(q('.rd-row[data-config-id="beta"]'))
    assert.ok(plugin.calls.some(call => call.path === betaLog), '新记录已发起读取')
    assert.match(q('.rd-logbar__title').textContent, /beta/)
    assert.deepEqual(visibleLines(), [])
    assert.equal(q('.rd-log-error'), null)
    assert.match(q('.rd-logbox').textContent, /^加载中/)
  } finally {
    release()
    await plugin.refresh()
  }
  assert.deepEqual(visibleLines(), ['new-record'])
  assert.doesNotMatch(q('.rd-logview').textContent, /加载中|读取失败|seed|still-live/)
})
