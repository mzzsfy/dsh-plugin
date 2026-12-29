import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { registerTool } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createRouter, API_PREFIX } from '../src/routes.mjs'
import { createSearchState } from '../src/client-search-view.js'

test('浅搜关闭期间不扫描新增内容，再开匹配当前视图，保留颜色与码点位置', () => {
  const search = createSearchState({ pattern: 'a' })
  search.openBar()
  search.recount({ lines: [{ line: 1, text: 'abc' }] })
  search.step('next')
  search.closeBar()
  let reads = 0
  const lines = [{ line: 2, get text() { reads++; return '文\u001b[31maa\u001b[0m!' } }]
  search.recount({ lines })
  assert.equal(reads, 0)
  search.openBar()
  assert.equal(search.hit.total, 2)
  assert.equal(search.hit.index, 0)
  assert.equal(search.hits[0].line, 2)
  assert.equal(lines[0].text.slice(search.hits[0].offset, search.hits[0].end), 'a')
})

async function setup(t, { badHistory = false, probeServer } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rd-boundary-'))
  const dataDir = join(root, 'data'), workspace = join(root, 'workspace')
  await mkdir(workspace)
  await mkdir(dataDir)
  const history = join(dataDir, 'previous-runs')
  if (badHistory) await writeFile(history, 'unavailable')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const children = []
  const service = createService({ dataDir, workspaceStore, settingsStore, probeServer,
    containerLogHostDir: join(root, 'logs'),
    loadWorkspace: ws => workspaceStore.read(ws), scanWorkspace: ws => workspaceStore.scan(ws),
    spawnProcess() {
      const exit = Promise.withResolvers(), stdout = new PassThrough()
      const child = { stdout, done: exit.promise, waitForExit: async () => { await exit.promise; return true },
        terminate() { stdout.end(); exit.resolve({ exitCode: 0 }) } }
      children.push(child)
      return child
    } })
  t.after(async () => {
    for (const child of children) child.terminate()
    await service.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const act = (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true })
  const saved = await act('config.save', { configuration: { label: 'demo', command: 'node' } })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const { configId } = saved.config
  const start = async () => {
    const accepted = await service.start({ configId, workspace })
    assert.ok(accepted.ok, JSON.stringify(accepted))
    return accepted.runId
  }
  const finish = async runId => {
    children.at(-1).terminate()
    assert.equal((await act('wait', { runId, until: 'exit', timeoutMs: 3000 })).state, 'exited')
  }
  return { service, act, workspace, configId, history, start, finish, workspaceStore, dataDir }
}

async function http(service, workspace, method, path, body) {
  const router = createRouter({ getService: async () => service, resolver: { resolve: async () => ({ ok: true, workspace }) } })
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method, url: `${API_PREFIX}${path}`, headers: { 'content-type': 'application/json' },
  })
  let result
  await router.handle(req, { writeHead: status => assert.equal(status, 200), end: data => { result = JSON.parse(data) } })
  return result
}

test('运行库损坏时，面板读到的是实际待修复文件', async t => {
  const { service, workspace, dataDir } = await setup(t)
  const path = join(dataDir, 'runs.json')
  await writeFile(path, 'broken')
  assert.equal((await service.store.persist()).ok, false)
  const result = await http(service, workspace, 'GET', '/runs')
  assert.equal(result.code, 'store/corrupted')
  assert.equal(result.path, path)
  assert.equal(await readFile(result.path, 'utf8'), 'broken')
})

test('归档不可读时工具仍返回删除成功；修复后仅重试已删除配置的历史清理', async t => {
  const { act, configId, history } = await setup(t, { badHistory: true })
  const root = new Context()
  new SystemPrompt(root, {})
  new ToolRuntime(root, {})
  const dispose = registerTool({ get: key => root.get(key) }, { call: act })
  t.after(() => { dispose(); root.fiber.dispose() })
  const tool = async (name, args) => {
    const result = await root.tools.execute({ name, arguments: args, callId: args.action, signal: new AbortController().signal })
    assert.equal(result.isError, false, JSON.stringify(result.error))
    assert.deepEqual(JSON.parse(JSON.stringify(result.value)), result.value)
    return result.value
  }
  const retry = { action: 'run.clear', query: `configId=${configId}&confirm=true` }
  assert.equal((await tool('runner_run', retry)).ok, false)
  const deleted = await tool('runner_config', { action: 'config.delete', id: configId })
  assert.ok(deleted.ok)
  assert.deepEqual(deleted.cleanupFailures, [{ configId, code: 'internal', reason: 'previous-runs-unavailable' }])
  assert.equal((await act('config.get', { configId })).code, 'config/not-found')
  assert.equal((await tool('runner_run', retry)).reason, 'previous-runs-unavailable')
  await rm(history)
  assert.equal((await tool('runner_run', { ...retry, id: configId })).ok, false)
  assert.equal((await tool('runner_run', { ...retry, query: `configId=${configId}` })).ok, false)
  assert.equal((await tool('runner_run', retry)).ok, true)
  assert.equal((await tool('runner_run', retry)).ok, true)
})

for (const active of [false, true]) test(`归档不可读时${active ? '活动号不作为清除对象' : '终态号能补清两轮'}，不扩大重试范围`, async t => {
  const { service, workspace, configId, history, start, finish, act } = await setup(t, { badHistory: true })
  const runId = await start()
  if (!active) await finish(runId)
  const deleted = await act('config.delete', { configId })
  assert.equal(deleted.ok, true)
  const [failure] = deleted.cleanupFailures
  assert.deepEqual(failure, { ...(active ? { configId } : { runId }), code: 'internal', reason: 'previous-runs-unavailable' })
  await rm(history)
  const outside = join(workspace, 'other')
  await mkdir(outside)
  const wrong = await service.runAction('run.clear', { configId, confirm: true }, { workspace: outside, workspaceScoped: true })
  assert.equal(wrong.reason, 'config-not-retired')
  assert.ok((await act('run.clear', { ...failure, confirm: true })).ok)
  if (active) {
    assert.equal(service.recordOf(runId).state, 'running')
    await finish(runId)
  } else assert.equal(service.recordOf(runId), null)
})

test('配置工具保留部分回滚结果，使用者可以区分保留外改与恢复失败', async t => {
  const { act, workspaceStore, configId } = await setup(t)
  for (const flag of ['keptExternal', 'restoreFailed']) {
    const failure = { ok: false, code: 'workspace/unavailable', reason: 'storage-path-invalid', inconsistent: true, [flag]: true }
    const transaction = t.mock.method(workspaceStore, 'transact', async () => failure)
    for (const action of ['config.save', 'config.delete', 'config.duplicate']) {
      const result = await act(action, { configId, configuration: { configId, hidden: true } })
      assert.equal(result.inconsistent, true, `${action} ${JSON.stringify(result)}`)
      assert.equal(result[flag], true)
      assert.match(result.hint, /核对/)
    }
    transaction.mock.restore()
  }
})

test('未确认的上一轮范围不得随清理当前号而删除', async t => {
  const { service, workspace, start, finish } = await setup(t)
  await finish(await start())
  const runId = await start()
  await finish(runId)
  const prior = service.runsState().runs.find(row => row.runId === runId).previous
  assert.ok(prior?.runId)
  const clear = expectedArchiveRunId => http(service, workspace, 'DELETE', `/runs/${runId}`, { confirm: true, expectedArchiveRunId })
  const rejected = await clear(null)
  assert.equal(rejected.reason, 'archive-changed')
  assert.equal((await clear('old-confirmation')).reason, 'archive-changed')
  assert.ok(service.recordOf(prior.runId))
  assert.ok(service.recordOf(runId))
  assert.equal((await clear(prior.runId)).ok, true)
  assert.equal(service.recordOf(prior.runId), null)
})

test('旧号的原文下载在背压期间换轮，响应不混入后继字节', { timeout: 10000 }, async t => {
  const { service, workspace, start, finish } = await setup(t)
  const router = createRouter({ getService: async () => service, resolver: { resolve: async () => ({ ok: true, workspace }) } })
  const first = await start(), size = 1024 * 1024
  await service.processes.appendOutput(first, Buffer.alloc(size, 65))
  await finish(first)
  const paused = Promise.withResolvers(), resume = Promise.withResolvers(), parts = []
  const res = new Writable({ highWaterMark: 1, write(chunk, _, done) { parts.push(chunk); paused.resolve(); resume.promise.then(() => done()) } })
  res.writeHead = status => { res.statusCode = status; res.headersSent = true }
  const downloading = router.handle({ method: 'GET', url: `${API_PREFIX}/runs/${first}/raw?workspaceId=w`, headers: {} }, res)
  try {
    await Promise.race([paused.promise, downloading])
    assert.equal(res.statusCode, 200)
    const second = await start()
    await service.processes.appendOutput(second, Buffer.alloc(size, 66))
    assert.equal((await readFile(service.logPathOf(service.recordOf(second)))).at(-1), 66)
    await finish(second)
  } finally { resume.resolve(); await downloading }
  const output = Buffer.concat(parts)
  assert.equal(output.indexOf(66), -1)
  assert.ok(output.length > 0 && (output.length === size || res.errored))
})

test('仅 SSH 别名的远程 Docker 在重启前探测，失败保留旧实例；离线检查不探测', async t => {
  const probes = []
  const { service, act, configId, start, finish } = await setup(t, { probeServer: async server => {
    probes.push(server.sshHost)
    return { ok: false, reason: 'ssh-unreachable' }
  } })
  const runId = await start()
  const { targetIds } = await act('target.save', { target: { type: 'docker-remote', sshHost: 'rd-alias', image: 'alpine' } })
  const saved = await act('config.save', { configuration: { configId, targetId: targetIds[0] } })
  assert.ok(saved.ok, JSON.stringify(saved))
  assert.equal((await act('config.check', { configId })).ok, true)
  assert.equal(probes.length, 0)
  const restarted = await service.restart(runId)
  assert.deepEqual(probes, ['rd-alias'])
  assert.equal(restarted.ok, false)
  assert.equal(service.recordOf(runId).state, 'running')
  await finish(runId)
})
