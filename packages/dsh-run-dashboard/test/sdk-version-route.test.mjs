// POST /sdks/test 的路由验收(设置页保存 SDK 后用户显式点击「检测」,未点击不执行):
// 成功 {ok:true,version:非空字符串},版本取输出首个非空行,程序固定来自已保存实例的 binDir,不回落系统 PATH;
// 失败 {ok:false,reason:'sdk-unavailable'}(条目不存在、空目录没有程序、generic 没有可用的 version 命令)
// 或 {ok:false,reason:'target-deleted'}(实例绑定的目标环境已被删除)。
// 全部经真实路由(apply + 真 HTTP 回环,夹具与 groups-route.test.mjs 同构),进程只起本机 node,不碰外部服务;
// 不预设 HTTP 状态码,只验收响应体。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { apply } from '../src/index.js'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const nodeBin = dirname(process.execPath)

const safeRm = (dir) => rm(dir, { recursive: true, force: true }).catch(() => {})

// 宿主替身:注册面收下 apply 的路由声明;执行通道用真 spawn 假宿主,记录每次拉起以便断言「只探测被点击的实例」
const createHost = (workspaces, spawns) => {
  const registrations = []
  const fake = createFakeSubprocess()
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
      if (key === 'subprocess') {
        return {
          spawn: (spec) => {
            spawns.push(spec)
            return fake.spawn(spec)
          },
        }
      }
      if (key === 'workspaceRegistry') {
        return {
          async list() {
            return workspaces.map((item) => ({ workspaceId: item.id, path: item.path, sessionIds: [item.session] }))
          },
          async get(id) {
            const found = workspaces.find((item) => item.id === id) ?? null
            return found === null ? null : { workspaceId: found.id, path: found.path, sessionIds: [found.session] }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, registrations }
}

// 起一次真实 apply + 真 HTTP 回环;返回响应体断言用的调用器
const withRoutes = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-test-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const spawns = []
  const host = createHost([{ id: 'ws-a', session: 's-a', path: workspace }], spawns)
  const dispose = await apply(host.ctx, { dataDir, workspace })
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
    const call = async (path, { method = 'GET', body = null } = {}) => {
      const init = { method, headers: { 'x-dsh-session-id': 's-a' } }
      if (method !== 'GET') {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body ?? {})
      }
      const response = await fetch(`${base}${path}`, init)
      return { status: response.status, body: await response.json() }
    }
    return await fn({ call, dataDir, spawns, workspace })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await dispose()
    await delay(80)
    await safeRm(dir)
  }
}

const saveSdk = (call, sdk) => call('/sdks', { method: 'POST', body: { sdk } })
const probe = (call, sdkId) => call('/sdks/test', { method: 'POST', body: { sdkId } })

test('运行文件方案经真实编辑器路由确认、重新读取、请求初始化和关闭，不保存连接身份', async () => {
  await withRoutes(async ({ call, dataDir, workspace, spawns }) => {
    const post = async (path, body) => (await call(path, { method: 'POST', body })).body
    const { serverId: targetId } = await post('/docker-servers', { server: { name: '预览', transport: 'ssh', sshHost: 'example.invalid', auth: 'agent', port: 22, username: 'tester' }, asEnvironment: true })
    await writeFile(join(workspace, 'app.js'), 'only-in-workspace')
    await writeFile(join(workspace, 'package.json'), '{}')
    const configuration = { label: 'web', command: 'node', args: ['app.js'], targetId }
    const created = await post('/editor/save', { mode: 'create', configuration })
    assert.ok(created.ok, JSON.stringify(created))
    const project = (action, overrides) => post('/editor/project', { workspace: dataDir, targetId, configId: created.configId, action, ...overrides })
    const input = { mode: 'direct', root: '.', extras: [], exclude: ['test'], init: { policy: 'manual', command: 'npm ci', watch: ['package.json'] } }
    assert.equal((await project('read')).plan, null)
    const { plan } = await project('preview', input)
    assert.deepEqual(plan.paths, ['app.js', 'package.json'])
    assert.equal((await project('confirm', { ...input, revision: plan.revision })).ok, true)
    assert.deepEqual((await project('read')).plan.init, input.init)
    assert.equal((await project('reinit')).plan.force, true)
    const folder = join(dataDir, 'project-plans')
    const [name] = await readdir(folder)
    assert.doesNotMatch(await readFile(join(folder, name), 'utf8'), /tester|example\.invalid|only-in-workspace/)
    assert.equal((await project('disable')).ok, true)
    assert.equal((await project('read')).plan, null)
    assert.deepEqual(spawns, [])
  })
})

test('配置已删除时计划文件清理异常不造成假失败', async () => {
  await withRoutes(async ({ call, dataDir, workspace }) => {
    const post = async (path, body) => (await call(path, { method: 'POST', body })).body
    await writeFile(join(workspace, 'app.js'), 'console.log(1)')
    const configuration = { label: 'web', command: 'node', args: ['app.js'] }
    const { configId } = await post('/editor/save', { mode: 'create', configuration })
    const request = { configId, targetId: null, action: 'preview' }
    const { plan } = await post('/editor/project', request)
    assert.ok((await post('/editor/project', { ...request, action: 'confirm', revision: plan.revision })).ok)
    const dir = join(dataDir, 'project-plans')
    const [name] = await readdir(dir)
    await rm(join(dir, name))
    await mkdir(join(dir, name))
    assert.equal((await call(`/configs?configId=${configId}`, { method: 'DELETE' })).body.ok, true)
    assert.equal((await call('/editor')).body.configs.some(c => c.configId === configId), false)
  })
})

test('项目清单经编辑器路由独立确认：不信任请求体工作区，重开可读，损坏不回退，关闭不改任务', async () => {
  await withRoutes(async ({ call, dataDir, workspace, spawns }) => {
    const post = async (path, body) => (await call(path, { method: 'POST', body })).body
    const task = join(workspace, '.vscode', 'tasks.json')
    const original = JSON.stringify({ version: '2.0.0', tasks: [] })
    await writeFile(task, original)
    await writeFile(join(workspace, 'site.js'), 'only-in-workspace')
    // SSH 连接勾选作为运行目标后即运行环境:环境 ID 即 serverId,不再另建 ssh 目标
    const saved = await post('/docker-servers', { server: { name: '隔离测试', transport: 'ssh', sshHost: 'example.invalid', auth: 'agent', port: 22, username: 'tester' }, asEnvironment: true })
    const serverId = saved.serverId
    assert.ok(serverId)
    const targetId = serverId
    const open = async () => (await call('/editor')).body.targets.find(target => target.targetId === targetId)
    const project = (action, overrides) => post('/editor/project', { workspace: dataDir, targetId, action, paths: ['site.js'], ...overrides })
    assert.equal((await open()).projectMapping, undefined)
    const preview = await project('preview')
    assert.equal(preview.ok, true, preview.detail)
    assert.equal(preview.bytes, Buffer.byteLength('only-in-workspace'))
    assert.match(preview.destination, /tester@example\.invalid:22/)
    assert.equal((await open()).projectMapping, undefined)
    assert.equal((await project('confirm')).ok, false)
    assert.equal((await project('confirm', { revision: preview.revision })).ok, true)
    assert.deepEqual((await open()).projectMapping, { paths: ['site.js'] })
    const folder = join(dataDir, 'project-mappings')
    const [file] = await readdir(folder)
    const data = await readFile(join(folder, file), 'utf8')
    assert.doesNotMatch(data, /tester|example\.invalid|only-in-workspace/)
    assert.equal(data.includes(workspace), false)
    await writeFile(join(folder, file), '{')
    assert.deepEqual((await open()).projectMapping, { invalid: true })
    assert.equal((await project('disable')).ok, true)
    assert.equal((await open()).projectMapping, undefined)
    assert.equal(await readFile(task, 'utf8'), original)
    assert.deepEqual(spawns, [])
  })
})

test('已保存的本机 Node:点击检测返回 binDir 内 node 的版本;列表读取不触发探测', async () => {
  await withRoutes(async ({ call, spawns }) => {
    const sdkId = 'node-local'
    const spawnsAt = () => spawns.length
    const beforeSave = spawnsAt()
    assert.equal((await saveSdk(call, { sdkId, type: 'node', name: '本机 Node', binDir: nodeBin })).body.ok, true)
    assert.equal(spawnsAt(), beforeSave, '保存不触发探测')
    assert.equal((await call('/sdks')).body.items.length, 1)
    assert.equal(spawnsAt(), beforeSave, 'GET /sdks 只是读取,未点击不执行')

    const beforeProbe = spawnsAt()
    const result = await probe(call, sdkId)
    assert.equal(result.body.ok, true, JSON.stringify(result.body))
    assert.equal(result.body.version, process.version, '是 binDir 里那颗 node 的版本,不是别的')
    assert.ok(typeof result.body.version === 'string' && result.body.version !== '', '版本是非空字符串')
    assert.ok(spawnsAt() > beforeProbe, '检测真实拉起了探测进程')
  })
})

test('不可探测一律 sdk-unavailable:条目不存在、空目录没有程序、generic 没有可用 version,不回落系统版本', async () => {
  await withRoutes(async ({ call }) => {
    assert.deepEqual((await probe(call, 'no-such-sdk')).body, { ok: false, reason: 'sdk-unavailable' })
    assert.deepEqual((await probe(call)).body, { ok: false, reason: 'sdk-unavailable' }, '请求体缺 sdkId 也按条目不存在处理')
    const emptyBin = await mkdtemp(join(tmpdir(), 'dsh-sdk-empty-'))
    try {
      assert.equal((await saveSdk(call, { sdkId: 'empty-dir', type: 'node', name: '空目录', binDir: emptyBin })).body.ok, true)
      assert.deepEqual((await probe(call, 'empty-dir')).body, { ok: false, reason: 'sdk-unavailable' }, 'binDir 里没有 node,不能回落系统 PATH 上的 node')
      assert.equal((await saveSdk(call, { sdkId: 'plain-generic', type: 'generic', name: '通用脚本', binDir: nodeBin })).body.ok, true)
      assert.deepEqual((await probe(call, 'plain-generic')).body, { ok: false, reason: 'sdk-unavailable' }, 'generic 没有 version 命令')
    } finally {
      await safeRm(emptyBin)
    }
  })
})

test('绑定的目标环境被删除后检测按 target-deleted 失败,实例条目仍在', async () => {
  await withRoutes(async ({ call }) => {
    const created = await call('/targets', { method: 'POST', body: { target: { type: 'local', name: '本机绑定', sdkId: 'bound-node' } } })
    assert.equal(created.body.ok, true, JSON.stringify(created.body))
    const targetId = created.body.targetIds[0]
    assert.ok(targetId)
    assert.equal((await saveSdk(call, { sdkId: 'bound-node', type: 'node', name: '绑定目标', binDir: nodeBin, targetId })).body.ok, true)
    assert.equal((await probe(call, 'bound-node')).body.ok, true, JSON.stringify((await probe(call, 'bound-node')).body))

    assert.equal((await call(`/targets?targetId=${encodeURIComponent(targetId)}`, { method: 'DELETE' })).body.ok, true)
    assert.deepEqual((await probe(call, 'bound-node')).body, { ok: false, reason: 'target-deleted' })
  })
})

test('自定义类型的 version 探测:取输出首个非空行,stdout 为空时取 stderr', async () => {
  await withRoutes(async ({ call }) => {
    // 校验要求 run 必备、version 可选:这里只探测 version,run 给最小合法形状
    const blankLead = { schemaVersion: 1, id: 'probe', name: '探针类型',
      run: { executable: 'node' },
      version: { executable: 'node', args: ['--eval', 'console.log("");console.log("v-fixture-first")'] } }
    assert.equal((await call('/sdk-profiles', { method: 'POST', body: { profile: blankLead } })).body.ok, true)
    assert.equal((await saveSdk(call, { sdkId: 'probe-sdk', type: 'probe', name: '探针实例', binDir: nodeBin })).body.ok, true)
    const first = await probe(call, 'probe-sdk')
    assert.equal(first.body.ok, true, JSON.stringify(first.body))
    assert.equal(first.body.version, 'v-fixture-first', '前导空行不算版本,取首个非空行')

    const toStderr = { schemaVersion: 1, id: 'probe-stderr', name: '探针stderr',
      run: { executable: 'node' },
      version: { executable: 'node', args: ['--eval', 'console.error("v-fixture-stderr")'] } }
    assert.equal((await call('/sdk-profiles', { method: 'POST', body: { profile: toStderr } })).body.ok, true)
    assert.equal((await saveSdk(call, { sdkId: 'probe-stderr-sdk', type: 'probe-stderr', name: 'stderr 实例', binDir: nodeBin })).body.ok, true)
    const second = await probe(call, 'probe-stderr-sdk')
    assert.equal(second.body.ok, true, JSON.stringify(second.body))
    assert.equal(second.body.version, 'v-fixture-stderr', 'stdout 为空时版本来自 stderr')
  })
})
