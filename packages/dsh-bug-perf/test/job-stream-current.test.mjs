// 宿主 rc.4/rc.5 的 uiSession 没有 isMain;当前主视图经 uiSession.adapter.current 绑定源公开。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function loadPlugin() {
  let registered
  const window = { __ModuleLoader__: { load: (entry) => { registered = entry } } }
  new Function('window', source)(window)
  return registered.factory(() => { throw new Error('no modules') })
}

function install(uiSession) {
  const watched = []
  const jobs = { watchRows(sessionId) { watched.push(sessionId); return () => {} } }
  const workspaces = { list: { getSnapshot: () => ({ phase: 'ready', archivedSessionIds: [] }), subscribe: () => () => {} } }
  const plugin = loadPlugin()
  const result = plugin.__test.installJobStreamLimit({
    jobs,
    workspacesOf: () => workspaces,
    uiSessionOf: () => uiSession,
    doc: { addEventListener() {}, removeEventListener() {} },
    options: { enabled: true, base: 3, max: 5 },
  })
  return { watched, jobs, result }
}

test('任务流_真实宿主 uiSession 形态_当前视图窗口满也放行且不占额度', () => {
  const current = { key: 's9' }
  const uiSession = { adapter: { current: { getSnapshot: () => current, value: current } } }
  const { watched, jobs, result } = install(uiSession)
  for (const id of ['s1', 's2', 's3']) jobs.watchRows(id)
  jobs.watchRows('s9')
  assert.deepEqual(watched, ['s1', 's2', 's3', 's9'])
  assert.equal(result.state.current, 1)
  assert.equal(result.state.windowUsed, 3)
  assert.equal(result.state.active, 4)
})
