// r24 L31/L50: 元数据写入失败显示撤销提示，读到外部新值才清除。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

test('移除空分组写入失败时保留组，撤销原因留到重新读取并读到外部新标题', async t => {
  const group = { name: 'r160 归属观察组', createdSeq: 1, lastOrder: null, collapsed: false }
  const reason = 'r160 写盘前指定原因'
  let disk = scanOf('/work/a', [config('c1', 1000, { label: 'r160 写盘前标题' })], [group], [])
  let deleteFails = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return disk
      if (path === '/groups' && method === 'DELETE') {
        return deleteFails === true
          ? { ok: false, code: 'config/invalid', reason }
          : { ok: true, revision: 8 }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-group[data-group-name="r160 归属观察组"]'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="removeEmptyGroup"]'))
  deleteFails = true
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  const feedback = () => plugin.document.querySelector('[data-notice-kind="feedback"]')?.textContent ?? ''
  assert.equal(feedback(), `本次操作已撤销：${reason}`)
  assert.equal(plugin.document.querySelector('.rd-group[data-group-name="r160 归属观察组"]') !== null, true, '删除失败分组不消失')
  disk = scanOf('/work/a', [config('c1', 1000, { label: 'r160 外部修改名称' })], [group], [])
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.match(plugin.document.querySelector('.rd-row[data-config-id="c1"]')?.textContent ?? '', /r160 外部修改名称/)
  assert.equal(feedback(), '', '读回外部新名字后撤销原因清零')
})
