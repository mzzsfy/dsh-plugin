import { test } from 'node:test'
import assert from 'node:assert/strict'
import { config, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, SESSION_B, WS_A, WS_B } from './helpers/panel-harness.mjs'

const record = { runId: 'run1', configId: 'svc', configLabel: '服务', workspace: WS_A.path, runSeq: 1, state: 'stop-unconfirmed-live', logPath: '/logs/svc.log' }
const panelOf = async (run = record, workspaces = [WS_A, WS_B]) => {
  const configs = [config('svc', 1, { label: '服务' })]
  const groups = [{ name: 'one' }, { name: 'two' }]
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(...workspaces),
    routes({ path, headers, body }) {
      const ws = headers['x-dsh-workspace-id'] === WS_B.workspaceId ? WS_B : WS_A
      if (path === '/scan') return scanOf(ws.path, configs, groups, [])
      if (path === '/editor') return { ...scanOf(ws.path, configs, groups, []), base: { ledger: { configs }, tasks: [] } }
      if (path === '/runs') return { ok: true, runs: [run] }
      if (path === '/groups') return { ok: true, group: JSON.parse(body), revision: 2 }
      if (path.endsWith('/log')) return { ok: true, lines: [], runSeq: 1, nextByte: 0, atEnd: true }
      return { ok: true }
    },
  })
  await panel.click(panel.document.querySelector('.rd-ball'))
  return panel
}
const role = (p, id) => p.document.querySelector(`[data-role="${id}"]`)
const abandon = async p => {
  await p.contextMenu(p.document.querySelector('[data-run-id="run1"]'))
  await p.click(p.document.querySelector('[data-menu-item="abandon"]'))
}
const abandoned = p => p.calls.filter(call => call.path.endsWith('/abandon'))

test('放弃失联确认：先展示目标和后果，取消不写，再确认才提交', async () => {
  const p = await panelOf()
  await abandon(p)
  assert.equal(abandoned(p).length, 0)
  const dialog = role(p, 'confirm').textContent
  for (const text of ['服务', WS_A.path, 'run1', '不会终止', '重复']) assert.ok(dialog.includes(text), dialog)
  await p.click(role(p, 'confirm-cancel'))
  assert.equal(abandoned(p).length, 0)
  await abandon(p)
  await p.click(role(p, 'confirm-ok'))
  assert.deepEqual(abandoned(p).map(call => [call.method, call.path, JSON.parse(call.body)]), [['POST', '/runs/run1/abandon', { confirm: true }]])
})

test('放弃确认期间换代，撤下旧确认，不能提交旧目标', async () => {
  const p = await panelOf()
  await abandon(p)
  assert.ok(role(p, 'confirm'))
  await p.emitFrame({ kind: 'state', ...record, runSeq: 2 })
  assert.equal(role(p, 'confirm'), null)
  assert.equal(abandoned(p).length, 0)
})

test('折叠写入排队期间切工作区：旧队列不再写入，同名分组不被错误折叠', async () => {
  const p = await panelOf()
  const release = p.hold('/groups')
  const group = name => p.document.querySelector(`[data-group-name="${name}"]`)
  await p.click(group('one'))
  await p.click(group('two'))
  await p.setSessions(sessionsState(SESSION_B))
  await p.click(role(p, 'reload'))
  assert.equal(p.document.querySelector('.rd-workspace__title').title, WS_B.path)
  await p.React.act(async () => release())
  await p.refresh()
  assert.deepEqual(p.calls.filter(call => call.path === '/groups').map(call => JSON.parse(call.body).name), ['one'])
  assert.equal(group('two').getAttribute('aria-expanded'), 'true')
})

test('编辑器保持打开时禁用插件，独立 React 根也卸载而非只摘容器', async () => {
  const p = await panelOf()
  await p.click(role(p, 'open-configs'))
  const host = p.pageSession.editorHost
  assert.ok(host?.querySelector('.rd-editor-close'))
  await p.React.act(async () => p.teardown())
  assert.equal(host.isConnected, false)
  assert.equal(host.childElementCount, 0)
})

for (const registered of [true, false]) test(`跨工作区原日志：${registered ? '按所属工作区打开，被拦截后' : '工作区未注册时不打开，'}提供复制`, async () => {
  const p = await panelOf({ ...record, workspace: WS_B.path }, registered ? [WS_A, WS_B] : [WS_A])
  const opened = []
  p.dom.window.open = path => { opened.push(path); return null }
  await p.click(role(p, 'other-header'))
  await p.contextMenu(p.document.querySelector('[data-run-id="run1"]'))
  await p.click(role(p, 'open-log-file'))
  await p.click(role(p, 'open-log-file'))
  assert.deepEqual(opened, registered ? [`/api/dsh-run-dashboard/runs/run1/raw?workspaceId=${WS_B.workspaceId}`] : [])
  assert.ok(role(p, 'copy-log-path'))
  assert.match(role(p, 'row-menu').textContent, registered ? /拦截/ : /工作区/)
})

test('复制编号等待剪贴板确认，拒绝时不能误报成功', async () => {
  const p = await panelOf()
  const gate = Promise.withResolvers()
  Object.defineProperty(p.dom.window.navigator, 'clipboard', { value: { writeText: () => gate.promise } })
  await p.contextMenu(p.document.querySelector('.rd-row'))
  await p.click(p.document.querySelector('[data-menu-item="copyRunId"]'))
  assert.doesNotMatch(p.document.body.textContent, /已复制 runId/)
  await p.React.act(async () => gate.reject(new Error('denied')))
  assert.match(p.document.body.textContent, /复制失败/)
})
