// 单行超过保留窗口被截短:行内显示 truncated 局部标记和字节偏移(r24 L599/L600,ACC-LOGV-63 第三分支的显示部分)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

test('日志行:被保留窗口截短的行带 truncated 局部标记与字节偏移,未截短的行没有', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true, logPath: '/logs/run-in.log' }] }
      }
      if (path.endsWith('/log')) {
        return {
          ok: true, runId: 'run-in', runSeq: 3, cleared: true, atEnd: true, lossy: false,
          lines: [
            { line: 1, byteStart: 0, text: 'abcdef' },
            { line: 2, byteStart: 100, text: 'second\n' },
          ],
          truncated: [{ byteOffset: 0, shownBytes: 4, totalBytes: 200 }],
          nextByte: 107,
        }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const lines = [...plugin.document.querySelectorAll('.rd-log-line')]
  assert.equal(lines.length, 2, '两行都照常占一个行号')
  const marker = lines[0].querySelector('[data-role="log-truncated"]')
  assert.ok(marker !== null, '被截短的行有 truncated 局部标记')
  assert.match(marker.textContent, /已截短：字节偏移 0，保留 4 \/ 200 字节/, '显示字节偏移与保留/总字节')
  assert.equal(lines[1].querySelector('[data-role="log-truncated"]'), null, '未截短的行没有标记')
})
