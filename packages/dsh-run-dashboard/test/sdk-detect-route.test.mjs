// POST /sdks/detect 的路由验收:按 SDK 类型本机探测候选安装目录,只读不写设置。
// 经真实路由与真 HTTP 回环;不假设具体环境有哪些 SDK,只验收响应形状与无副作用。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { apply } from '../src/index.js'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { settingsPathOf } from '../src/lib/settings.mjs'

const createHost = (workspaces) => {
  const registrations = []
  const fake = createFakeSubprocess()
  const ctx = {
    get: (key) => {
      if (key === 'webServer') return { register(spec) { registrations.push(spec); return () => {} } }
      if (key === 'subprocess') return { spawn: (spec) => fake.spawn(spec) }
      if (key === 'workspaceRegistry') {
        return {
          async list() { return workspaces.map((item) => ({ workspaceId: item.id, path: item.path, sessionIds: [item.session] })) },
          async get(id) { const found = workspaces.find((item) => item.id === id); return found ? { workspaceId: found.id, path: found.path, sessionIds: [found.session] } : null },
        }
      }
      return undefined
    },
  }
  return { ctx, registrations }
}

test('POST /sdks/detect 返回候选本机安装且不改写设置', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-detect-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const host = createHost([{ id: 'ws-a', session: 's-a', path: workspace }])
  const dispose = await apply(host.ctx, { dataDir, workspace })
  const server = createServer((req, res) => {
    const reg = host.registrations.find((item) => (req.url ?? '').startsWith(item.path))
    if (reg === undefined) { res.writeHead(404); res.end(); return }
    void reg.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-run-dashboard`
  try {
    const post = async (path, body) => {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-a' }, body: JSON.stringify(body) })
      return response.json()
    }
    const result = await post('/sdks/detect', { type: 'java' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(Array.isArray(result.items), 'items 是数组')
    for (const item of result.items) {
      assert.equal(typeof item.binDir, 'string')
      assert.equal(typeof item.label, 'string')
      assert.ok(item.version === null || typeof item.version === 'string')
    }
    // generic 不探测:直接空列表
    assert.deepEqual((await post('/sdks/detect', { type: 'generic' })).items, [])
    // 设置文件在调用前后不存在变化(不写设置)
    const before = await readFile(settingsPathOf(dataDir), 'utf8').catch(() => null)
    await post('/sdks/detect', { type: 'node' })
    assert.equal(await readFile(settingsPathOf(dataDir), 'utf8').catch(() => null), before, '探测不写设置')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await dispose()
    await delay(80)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
