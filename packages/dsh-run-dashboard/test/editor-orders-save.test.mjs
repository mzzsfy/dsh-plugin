// /editor/save 可选 orders:保存同时给两条已有配置换序;落盘确认,取消或校验失败时两个文件原字节不变。
// 直接起真 HTTP 走生产路由,不碰宿主。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { apply } from '../src/index.js'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

// 宿主替身:单工作区
const createHost = (workspace) => {
  const registrations = []
  const ctx = {
    get: (key) => {
      if (key === 'webServer') {
        return {
          register(spec) {
            registrations.push(spec)
            return () => {}
          },
        }
      }
      if (key === 'subprocess') return createFakeSubprocess()
      if (key === 'workspaceRegistry') {
        const row = { workspaceId: 'ws-a', path: workspace, sessionIds: ['s-a'] }
        return {
          async list() {
            return [row]
          },
          async get(id) {
            return id === row.workspaceId ? row : null
          },
        }
      }
      return undefined
    },
  }
  return { ctx, registrations }
}

const withRoutes = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-orders-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const host = createHost(workspace)
  const dispose = await apply(host.ctx, { dataDir: join(dir, 'data'), workspace })
  const server = createServer((req, res) => {
    const reg = host.registrations.find((item) => (req.url ?? '').startsWith(item.path))
    if (reg === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void reg.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-run-dashboard`
  try {
    return await fn({ base, workspace })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await dispose()
    await delay(80)
    await safeRm(dir)
  }
}

const call = async (base, path, { method = 'GET', body = null } = {}) => {
  const init = { method, headers: { 'x-dsh-session-id': 's-a' } }
  if (method !== 'GET') {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body ?? {})
  }
  const response = await fetch(`${base}${path}`, init)
  return { status: response.status, body: await response.json() }
}

const twoConfigs = async (workspace) => {
  const tasks = {
    version: '2.0.0',
    tasks: [
      { label: 'A 任务', type: 'process', command: 'node', args: ['a.js'], options: { cwd: '${workspaceFolder}', env: {} } },
      { label: 'B 任务', type: 'process', command: 'node', args: ['b.js'], options: { cwd: '${workspaceFolder}', env: {} } },
    ],
  }
  const supplement = {
    version: 1,
    retiredIds: [],
    configs: [
      { configId: 'cfg-a', label: 'A 任务', hidden: false, order: 1000, targetId: null, task: { taskLabel: 'A 任务', command: 'node', args: ['a.js'], options: { cwd: null, env: {} } } },
      { configId: 'cfg-b', label: 'B 任务', hidden: false, order: 2000, targetId: null, task: { taskLabel: 'B 任务', command: 'node', args: ['b.js'], options: { cwd: null, env: {} } } },
    ],
  }
  await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify(tasks, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(supplement, null, 2)}\n`, 'utf8')
}

const readBoth = async (workspace) => ({
  tasks: await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'),
  supplement: await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'),
})

const orderOf = (text) => Object.fromEntries(JSON.parse(text).configs.map((item) => [item.configId, item.order]))

test('POST /editor/save:带 orders 同时保存两条已有配置并换序,写盘后次序生效', async () => {
  await withRoutes(async ({ base, workspace }) => {
    await twoConfigs(workspace)
    const opened = await call(base, '/editor')
    assert.equal(opened.body.ok, true, JSON.stringify(opened.body))

    const saved = await call(base, '/editor/save', {
      method: 'POST',
      body: {
        mode: 'update',
        base: opened.body.base,
        configuration: { configId: 'cfg-a', label: 'A 任务', command: 'node', args: ['a2.js'], hidden: true },
        orders: [
          { configId: 'cfg-a', order: 2000 },
          { configId: 'cfg-b', order: 1000 },
        ],
      },
    })
    assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
    assert.equal(saved.body.config.hidden, true, '配置自身的修改仍然生效')

    const both = await readBoth(workspace)
    assert.deepEqual(orderOf(both.supplement), { 'cfg-a': 2000, 'cfg-b': 1000 }, '两条既有配置的 order 都落到账本')
    assert.equal(JSON.parse(both.supplement).configs.find((item) => item.configId === 'cfg-a').hidden, true)
    assert.ok(both.tasks.includes('a2.js'), '任务文件已更新')
    assert.ok(both.supplement.includes('"committed"'), '事务已提交')

    const reopened = await call(base, '/editor')
    assert.equal(reopened.body.ok, true, JSON.stringify(reopened.body))
    assert.deepEqual(orderOf(JSON.stringify({ configs: reopened.body.configs })), { 'cfg-a': 2000, 'cfg-b': 1000 })
  })
})

test('POST /editor/save:不带 orders 只保存自身,既有配置次序不变', async () => {
  await withRoutes(async ({ base, workspace }) => {
    await twoConfigs(workspace)
    const opened = await call(base, '/editor')
    const saved = await call(base, '/editor/save', {
      method: 'POST',
      body: {
        mode: 'update',
        base: opened.body.base,
        configuration: { configId: 'cfg-a', label: 'A 任务', command: 'node', args: ['a2.js'] },
      },
    })
    assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
    const both = await readBoth(workspace)
    assert.deepEqual(orderOf(both.supplement), { 'cfg-a': 1000, 'cfg-b': 2000 }, '缺省不改次序')
    assert.ok(both.tasks.includes('a2.js'))
  })
})

test('POST /editor/save:更新已有内容或批量调整已有顺序必须提交编辑快照', async () => {
  await withRoutes(async ({ base, workspace }) => {
    await twoConfigs(workspace)
    const before = await readBoth(workspace)
    for (const body of [
      { mode: 'update', configuration: { configId: 'cfg-a', hidden: true } },
      { mode: 'create', configuration: { label: 'new', command: 'node' }, orders: [{ configId: 'cfg-a', order: 500 }] },
    ]) {
      const reply = await call(base, '/editor/save', { method: 'POST', body })
      assert.equal(reply.body.code, 'config/invalid')
      assert.equal(reply.body.parameter, 'base')
    }
    assert.deepEqual(await readBoth(workspace), before)
  })
})

test('POST /editor/save:orders 不合法时拒绝,取消/失败前两个文件原字节不变', async () => {
  await withRoutes(async ({ base, workspace }) => {
    await twoConfigs(workspace)
    const opened = await call(base, '/editor')
    assert.equal(opened.body.ok, true, JSON.stringify(opened.body))
    const before = await readBoth(workspace)

    // 非数组 orders 不 accepted;刷新一次 openEditor 不落盘
    const afterOpen = await call(base, '/editor')
    assert.equal(afterOpen.body.ok, true, JSON.stringify(afterOpen.body))
    assert.deepEqual(await readBoth(workspace), before, '打开/取消不写盘')

    // 版本冲突:拒绝时不写盘
    const conflict = await call(base, '/editor/save', {
      method: 'POST',
      body: {
        mode: 'update',
        base: opened.body.base,
        configuration: { configId: 'cfg-a', label: 'A 任务', command: 'node', args: ['a2.js'] },
        orders: [
          { configId: 'cfg-a', order: 2000 },
          { configId: 'cfg-b', order: 1000 },
        ],
        expectedRevision: 999,
      },
    })
    assert.equal(conflict.body.ok, false, JSON.stringify(conflict.body))
    assert.deepEqual(await readBoth(workspace), before, '失败时两个文件原字节不变')

    // 指向不存在的配置:拒绝时不写盘
    const missing = await call(base, '/editor/save', {
      method: 'POST',
      body: {
        mode: 'update',
        base: opened.body.base,
        configuration: { configId: 'cfg-a', label: 'A 任务', command: 'node', args: ['a2.js'] },
        orders: [{ configId: 'cfg-nope', order: 1500 }],
      },
    })
    assert.equal(missing.body.ok, false, JSON.stringify(missing.body))
    assert.deepEqual(await readBoth(workspace), before, '目标不存在时两个文件原字节不变')
  })
})
