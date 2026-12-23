import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRouter, ROUTES } from '../src/routes.mjs'

async function scan({ query = '?probe=1', id = 'a', corrupted = false, unreachable = false } = {}) {
  const calls = []
  const records = ['a', 'b'].map(key => ({ runId: key, workspace: `/ws/${key}`, state: 'stop-unconfirmed-live' }))
  const service = {
    async probeWorkspace(workspace) {
      calls.push(workspace)
      if (unreachable) throw new Error('目标不可达')
      await new Promise(resolve => setImmediate(resolve))
      records.find(run => run.workspace === workspace).state = 'stopped'
    },
    list() { return records },
  }
  const router = createRouter({
    ctx: { get: () => undefined },
    getService: async () => service,
    resolver: { resolve: async ({ workspaceId }) => workspaceId ? { ok: true, workspace: `/ws/${workspaceId}` } : { ok: false } },
    store: { read: async () => corrupted ? { ok: false, reason: 'syntax-error' } : { ok: true, configs: [], groups: [], revision: 0 } },
  })
  const req = { method: 'GET', url: `/api/dsh-run-dashboard${ROUTES.scan}${query}`, headers: id ? { 'x-dsh-workspace-id': id } : {} }
  let reply
  await router.handle(req, { writeHead() {}, setHeader() {}, end(text) { reply = JSON.parse(text) } })
  return { reply, calls }
}

for (const id of ['a', 'b']) {
  test(`展开工作区 ${id} 时只探测该工作区，等待探测完成后返回新摘要`, async () => {
    const { calls, reply } = await scan({ id })
    assert.deepEqual(calls, [`/ws/${id}`])
    assert.equal(reply.ok, true)
    assert.deepEqual(reply.runs, [{ runId: id, workspace: `/ws/${id}`, state: 'stopped' }])
  })
}

for (const query of ['', '?probe=0', '?probe=true']) {
  test(`普通 /scan${query} 不触发探测`, async () => {
    const { calls, reply } = await scan({ query })
    assert.deepEqual(calls, [])
    assert.equal(reply.runs[0].state, 'stop-unconfirmed-live')
  })
}

for (const [code, options] of [['workspace/unavailable', { id: null }], ['config/corrupted', { corrupted: true }]]) {
  test(`工作区读取失败 ${code} 不触发探测`, async () => {
    const { calls, reply } = await scan(options)
    assert.deepEqual(calls, [])
    assert.equal(reply.code, code)
  })
}

test('探测失败不阻断工作区读取，也不误报已退出', async () => {
  const { calls, reply } = await scan({ unreachable: true })
  assert.deepEqual(calls, ['/ws/a'])
  assert.equal(reply.ok, true)
  assert.equal(reply.runs[0].state, 'stop-unconfirmed-live')
})
