import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, SESSION_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

test('ACC-LIST-27 移除仅有孤儿的组，原行按继承顺序平铺并保留组名与选中日志', async t => {
  const configs = [config('first', 1000), config('last', 2000)]
  const run = { workspace: '/work/a', runId: 'kept', configId: 'gone', configLabel: '服务', state: 'stopped',
    runSeq: 1, cleared: true, group: '原组', order: 1500 }
  let groups = [{ name: '原组', collapsed: false, lastOrder: 3000, createdSeq: 1 }]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method, search }) => {
      if (path === '/scan') return scanOf('/work/a', configs, groups, [run])
      if (path === '/runs') return { ok: true, runs: [run] }
      if (path === '/runs/kept/log') return { ok: true, ...run, lines: [{ line: 1, byteStart: 0, text: 'kept', ended: true }], nextByte: 5, atEnd: true }
      if (path === '/groups' && method === 'DELETE' && new URLSearchParams(search).get('name') === '原组') {
        groups = []
        return { ok: true, revision: 2, name: '原组' }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = s => plugin.document.querySelector(s)
  const labels = () => [...plugin.document.querySelectorAll('.rd-row__label')].map(el => el.textContent)
  await plugin.refresh()
  await plugin.click(q('.rd-ball'))
  assert.equal(q('.rd-group__count').textContent, '0')
  assert.deepEqual(labels(), ['first', 'last', '服务（配置已删除）'])
  await plugin.click(q('.rd-row[data-run-id="kept"]'))
  assert.equal(q('.rd-log-text').textContent, 'kept')
  await plugin.contextMenu(q('.rd-group'))
  const remove = q('[data-menu-item="removeEmptyGroup"]')
  assert.equal(remove.disabled, false)
  await plugin.click(remove)
  await plugin.click(q('[data-role="confirm-ok"]'))
  assert.equal(q('.rd-group'), null)
  assert.deepEqual(labels(), ['first', '服务（配置已删除）', 'last'])
  assert.match(q('.rd-row[data-run-id="kept"]').textContent, /原组/)
  assert.equal(q('.rd-log-text').textContent, 'kept')
})
