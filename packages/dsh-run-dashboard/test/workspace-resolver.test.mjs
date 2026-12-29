// 工作区身份解析:r24 L776 的四种 workspace/unavailable reason 只有这一处说话。
//
// 这一组只测 resolver 本身(它能独立验证的部分),不拉 service:
// 分别验证宿主工作区的默认环境和直接给出路径的工作区实体。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createWorkspaceResolver } from '../src/lib/workspace-resolver.mjs'

// 宿主注册表替身:list()/get(id)
const registryOf = (records) => ({
  async list() {
    return records
  },
  async get(id) {
    return records.find((record) => record.id === id) ?? null
  },
})

const resolverWith = (records, options = {}) =>
  createWorkspaceResolver({
    ctx: { get: (key) => (key === 'workspaceRegistry' ? registryOf(records) : undefined) },
    fallbackDir: null,
    allowFallback: false,
    ...options,
  })

const healthy = (id, path, sessionIds = []) => ({ id, path, title: id, sessionIds, status: () => 'ok' })
const missingDir = (id, path, sessionIds = []) => ({ id, path, title: id, sessionIds, status: () => 'missing-dir' })

test('默认环境：面板、工具、目录和枚举都以宿主当前主目录为准，失效时不猜路径', async () => {
  const entry = { id: 'app', sessionIds: ['current'], defaultEnvironmentId: 'local' }
  let directory = '/repo/app'
  const registry = { ...registryOf([entry]), environments: {
    mainDirectory(id) {
      assert.equal(id, 'local')
      if (!directory) throw new Error('环境已移除')
      return directory
    },
    async unavailable(resources) {
      assert.deepEqual(resources, [{ kind: 'dir', path: directory }])
      return directory === '/gone' ? resources : []
    },
  } }
  const resolver = createWorkspaceResolver({ ctx: { get: () => registry }, platform: 'linux', allowFallback: false })
  for (const identity of [{ workspaceId: 'app' }, { sessionId: 'current' }, { cwd: directory }]) {
    assert.equal((await resolver.resolve(identity)).workspace, directory)
  }
  directory = '/new'
  assert.deepEqual(await resolver.list(), [{ workspaceId: 'app', path: directory, sessionIds: ['current'] }])
  assert.equal((await resolver.resolve({ sessionId: 'current' })).workspace, directory)
  entry.path = '/stale'
  for (directory of ['/gone', null]) {
    assert.equal((await resolver.resolve({ workspaceId: 'app' })).detail, 'directory-unreadable')
  }
  assert.deepEqual(await resolver.list(), [])
})

test('解析:宿主实体正常时给出真实路径与 id', async () => {
  const resolver = resolverWith([healthy('ws-1', '/repo/app', ['s-1'])])
  const resolved = await resolver.resolve({ workspaceId: 'ws-1' })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.workspace, '/repo/app')
  assert.equal(resolved.workspaceId, 'ws-1')
})

test('解析:按会话 id 找得到工作区', async () => {
  const resolver = resolverWith([healthy('ws-1', '/repo/app', ['s-1', 's-2'])])
  const resolved = await resolver.resolve({ sessionId: 's-2' })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.workspace, '/repo/app')
})

test('解析:宿主 status 为 missing-dir 时给 directory-unreadable,不当成功', async () => {
  const resolver = resolverWith([missingDir('ws-1', '/repo/gone')])
  const resolved = await resolver.resolve({ workspaceId: 'ws-1' })
  assert.equal(resolved.ok, false, '目录不可访问不能解析成功')
  assert.equal(resolved.reason, 'workspace/unavailable')
  assert.equal(resolved.detail, 'directory-unreadable')
})

test('解析:没有这个工作区时给 no-workspace,不猜路径', async () => {
  const resolver = resolverWith([healthy('ws-1', '/repo/app')])
  const resolved = await resolver.resolve({ workspaceId: 'ws-unknown' })
  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'workspace/unavailable')
  assert.equal(resolved.detail, 'no-workspace')
})

test('解析:连身份都没给时给 no-workspace', async () => {
  const resolver = resolverWith([healthy('ws-1', '/repo/app')])
  const resolved = await resolver.resolve({})
  assert.equal(resolved.ok, false)
  assert.equal(resolved.detail, 'no-workspace')
})

test('解析:宿主没有注册表时给 no-workspace,不退装配期目录(allowFallback:false)', async () => {
  const resolver = createWorkspaceResolver({
    ctx: { get: () => undefined },
    fallbackDir: '/some/cwd',
    allowFallback: false,
  })
  const resolved = await resolver.resolve({ sessionId: 's-1' })
  assert.equal(resolved.ok, false, '不把装配期 cwd 当成会话工作区')
  assert.equal(resolved.detail, 'no-workspace')
})

test('解析:宿主实体没有 path 时不 probe 新路径,给 directory-unreadable', async () => {
  const resolver = resolverWith([{ id: 'ws-1', path: '', title: 'x', sessionIds: [], status: () => 'ok' }])
  const resolved = await resolver.resolve({ workspaceId: 'ws-1' })
  assert.equal(resolved.ok, false)
  assert.equal(resolved.detail, 'directory-unreadable')
})

test('解析:status 抛错时按未知处理,不误判为不可访问', async () => {
  const resolver = resolverWith([
    {
      id: 'ws-1',
      path: '/repo/app',
      title: 'x',
      sessionIds: [],
      status: () => {
        throw new Error('boom')
      },
    },
  ])
  const resolved = await resolver.resolve({ workspaceId: 'ws-1' })
  assert.equal(resolved.ok, true, '探测失败不该把好工作区判成不可用')
  assert.equal(resolved.workspace, '/repo/app')
})

test('list:只列出有路径的宿主实体', async () => {
  const resolver = resolverWith([healthy('ws-1', '/repo/a'), { id: 'ws-2', path: '', sessionIds: [], status: () => 'ok' }])
  const listed = await resolver.list()
  assert.deepEqual(listed.map((item) => item.workspaceId), ['ws-1'])
})
