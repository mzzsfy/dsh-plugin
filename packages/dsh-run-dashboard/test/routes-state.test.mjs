// routes 里的浏览器状态映射段:工作区错误区分与 /runs 损坏的结构化错误。
// 只测路由层能独立成立的部分,service 用最小替身,不起真实宿主。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { API_PREFIX, createRouter, ROUTES } from '../src/routes.mjs'

// 请求头名与 routes 内一致(工作区身份由宿主注入)
const WORKSPACE_HEADER = 'x-dsh-workspace-id'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

// 走真实分发入口 router.handle:路径、方法、解析都由路由自己决定
const call = async (router, path, { headers = {}, method = 'GET', body = null } = {}) => {
  let payload = null
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) {
      payload = text === undefined ? null : JSON.parse(text)
    },
    writeHead(status) {
      this.statusCode = status
      return this
    },
  }
  const req = {
    method,
    url: `${API_PREFIX}${path}`,
    headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
    on() {},
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
  await router.handle(req, res)
  return payload
}

const withRouter = async (fn, { resolver, service, store } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-routes-state-'))
  const router = createRouter({
    ctx: { get: () => undefined },
    name: 'run-dashboard',
    getService: async () => service,
    resolver: resolver ?? { resolve: async () => ({ ok: true, workspace: dir }), notes: () => [] },
    store: store ?? { read: async () => ({ ok: true, configs: [], revision: 0, runs: [], tasks: { labels: [] } }) },
    capabilities: () => ({}),
    dataDir: dir,
    frames: { open: async () => ({ ok: true }) },
  })
  try {
    return await fn({ router, dir })
  } finally {
    await safeRm(dir)
  }
}

test('/runs:运行记录损坏时返回结构化错误,不是成功里的空列表', async () => {
  const service = {
    runsState: () => ({ ok: false, reason: 'config-duplicate', detail: '/data/runs.json' }),
    list: () => [],
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.ok, false, '损坏不能报成功')
      assert.equal(payload.code, 'store/corrupted')
      assert.equal(payload.store, 'runs')
      assert.equal(payload.reason, 'config-duplicate', 'reason 原样带出,不糊成一个')
      assert.equal('runs' in payload, false, '不带空 runs 数组')
    },
    { service },
  )
})

test('/runs/:runId/pid:返回本机运行进程的 PID,不可用时明确拒绝', async () => {
  const service = {
    pidOf: runId => runId === 'run-local' ? { ok: true, pid: 4321 } : { ok: false },
  }
  await withRouter(
    async ({ router }) => {
      assert.deepEqual(await call(router, '/runs/run-local/pid'), { ok: true, pid: 4321, runId: 'run-local' })
      assert.deepEqual(await call(router, '/runs/run-remote/pid'), { ok: false, runId: 'run-remote' })
    },
    { service },
  )
})

test('/runs:运行记录正常时返回 runs 数组', async () => {
  const service = { runsState: () => ({ ok: true, runs: [{ runId: 'r1' }], droppedCount: 2 }) }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.ok, true)
      assert.deepEqual(payload.runs, [{ runId: 'r1' }])
      assert.equal(payload.droppedCount, 2, '丢掉几条要带给浏览器')
    },
    { service },
  )
})

test('/runs:快照抛错时给 internal,不把异常冒成 500 空响应', async () => {
  const service = {
    runsState: () => {
      throw new Error('磁盘坏了')
    },
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.ok, false)
      assert.equal(payload.code, 'internal')
    },
    { service },
  )
})

test('/runs:带出名额持有者(详情区第 7 项),没人在准备时给 null', async () => {
  const service = {
    runsState: () => ({ ok: true, runs: [], droppedCount: 0 }),
    preparingSnapshot: async () => ({
      ok: true,
      preparing: { runId: 'r-holder', configId: 'c9', workspace: '/b', label: '构建服务', phase: 'build', elapsedMs: 4200 },
    }),
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.ok, true)
      assert.equal(payload.preparing?.label, '构建服务')
      assert.equal(payload.preparing?.phase, 'build')
      assert.equal(payload.preparing?.elapsedMs, 4200)
    },
    { service },
  )
  const idle = { runsState: () => ({ ok: true, runs: [], droppedCount: 0 }), preparingSnapshot: async () => ({ ok: true, preparing: null }) }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.preparing, null)
    },
    { service: idle },
  )
})

test('/scan:工作区不可访问时把 L776 的 reason 原样带出(directory-unreadable)', async () => {
  const resolver = {
    resolve: async () => ({ ok: false, reason: 'workspace/unavailable', detail: 'directory-unreadable' }),
    notes: () => [],
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.scan, { headers: { [WORKSPACE_HEADER]: 'ws-1' } })
      assert.equal(payload.ok, false)
      assert.equal(payload.code, 'workspace/unavailable')
      assert.equal(payload.reason, 'directory-unreadable')
    },
    { resolver, service: {} },
  )
})

test('/scan:没有工作区时给 no-workspace,与目录不可访问分开', async () => {
  const resolver = { resolve: async () => ({ ok: false, reason: 'workspace/unavailable', detail: 'no-workspace' }), notes: () => [] }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.scan, {})
      assert.equal(payload.ok, false)
      assert.equal(payload.reason, 'no-workspace')
    },
    { resolver, service: {} },
  )
})

test('/scan:工作区正常但配置损坏时按损坏返回,不当成工作区问题', async () => {
  const store = {
    read: async () => ({ ok: false, reason: 'shape-invalid', detail: '顶层必须是对象,tasks 必须是数组' }),
    tasksPathOf: (workspace) => `${workspace}/.vscode/tasks.json`,
    supplementPathOf: (workspace) => `${workspace}/.vscode/dsh-tasks.json`,
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.scan, {})
      assert.equal(payload.ok, false)
      assert.equal(payload.code, 'config/corrupted')
      assert.equal(payload.reason, 'shape-invalid')
      assert.equal(payload.detail, '顶层必须是对象,tasks 必须是数组', '带出读取失败的原因详情')
      assert.ok(payload.workspace, '带出工作区路径')
      assert.match(String(payload.tasksPath), /\.vscode[\\/]tasks\.json$/, '带出两个工作区文件的路径')
      assert.match(String(payload.supplementPath), /dsh-tasks\.json$/)
      assert.equal('legacyPath' in payload, false)
    },
    { store, service: {} },
  )
})

test('/scan:.vscode 不可写时读取照常成功,writable 给 false', async () => {
  const store = {
    read: async () => ({ ok: true, configs: [], groups: [], revision: 2, notes: [], unownedTasks: [] }),
    writable: async () => false,
  }
  const service = { list: () => [] }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.scan, { headers: { [WORKSPACE_HEADER]: 'ws-1' } })
      assert.equal(payload.ok, true)
      assert.equal(payload.writable, false)
      assert.equal(payload.revision, 2)
    },
    { store, service },
  )
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.scan, { headers: { [WORKSPACE_HEADER]: 'ws-1' } })
      assert.equal(payload.ok, true)
      assert.equal(payload.writable, true, '没有写探针的 store 缺省按可写')
    },
    { service },
  )
})

test('/runs:先 await recoverIfReadable 再取 runsState,面板重新加载一次就吃到恢复结果(L82)', async () => {
  const order = []
  const service = {
    recoverIfReadable: async () => {
      order.push('recover')
      return { ok: true }
    },
    runsState: () => {
      order.push('runsState')
      return { ok: true, runs: [], droppedCount: 0 }
    },
    preparingSnapshot: async () => ({ preparing: null }),
  }
  await withRouter(
    async ({ router }) => {
      const payload = await call(router, ROUTES.runs)
      assert.equal(payload.ok, true)
      assert.deepEqual(order, ['recover', 'runsState'], '恢复校正先于快照')
    },
    { service },
  )
})
