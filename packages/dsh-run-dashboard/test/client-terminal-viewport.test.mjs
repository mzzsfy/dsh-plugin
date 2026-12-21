import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

// jsdom 没有布局引擎。给被测 scroll 容器可控几何，操作仍走真实 DOM 事件与组件。
function viewport(box, height, content) {
  Object.defineProperties(box, {
    clientHeight: { configurable: true, value: height },
    scrollHeight: { configurable: true, get: () => content() },
  })
}

function scrollByUser(panel, box, top) {
  box.scrollTop = top
  const event = new panel.dom.window.Event('scroll', { bubbles: false })
  return panel.React.act(async () => box.dispatchEvent(event))
}

async function followed(panel) {
  const box = panel.document.querySelector('.rd-log')
  let content = 2000
  viewport(box, 200, () => content)
  panel.geometry = { box, changeContent: (height) => { content = height } }
  await scrollByUser(panel, box, 1800)
  await panel.refresh()
  return box
}

async function terminal(panel, kind, more = {}) {
  const source = panel.selectedSources().at(-1)
  assert.ok(source !== undefined)
  await panel.React.act(async () => source.deliver('message', { data: JSON.stringify({ kind, runId: 'r-end', runSeq: 3, ...more }) }))
  await panel.refresh()
}

test('终态滚动回归：非用户触发滚动不改跟随或提示，已加载尾部仍可读', async () => {
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => path === '/scan' ? scanOf('/work/a', [config('/c1', 1000)], [], [])
      : path === '/runs' ? { ok: true, runs: [{ runId: 'r-end', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a' }] }
      : path.endsWith('/log') ? { ok: true, runSeq: 3, lines: [{ line: 1, byteStart: 0, text: 'live\n' }], totalBytes: 5, nextByte: 5, atEnd: false, lossy: false }
      : { ok: true },
  })
  try {
    await panel.refresh()
    await panel.click(panel.document.querySelector('.rd-ball'))
    await panel.click(panel.document.querySelector('.rd-row[data-run-id="r-end"]'))
    await followed(panel)
    const { box, changeContent } = panel.geometry
    // 这是模拟滚动容器的尺寸，不是浏览器实测。
    changeContent(3000)
    await scrollByUser(panel, box, 1800)
    await terminal(panel, 'end', { reason: 'abandoned' })
    assert.equal(panel.document.querySelector('.rd-log-new'), null, '没有底部越界后不出新输出提示')
    assert.match(panel.document.querySelector('.rd-log-pane').textContent, /live/, '终态提示断言前正文可读')
    changeContent(3400)
    await scrollByUser(panel, box, 1800)
    assert.equal(box.scrollTop, 1800, '仅供测试派发的滚动没有发生浏览器程序化滚动')
    assert.equal(panel.document.querySelector('.rd-log-new'), null, '非真实输入不打开新输出提示')
    assert.match(panel.document.querySelector('.rd-log-pane').textContent, /live/, '不可信事件不改写写入内容')
  } finally {
    await panel.dispose()
  }
})
