// 端到端:用假宿主(带 webServer 与 subprocess)装载插件,走真实 HTTP 请求。
// 这条测试守的是「包能装起来、路由能应答、启停能真的落下记录」这一整条链路。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { apply, name } from '../src/index.js'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createDeepSearch } from '../src/lib/deep-search.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore, SETTINGS_VERSION, settingsPathOf } from '../src/lib/settings.mjs'
import { isConfirmedTerminal } from '../src/lib/state.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { readSupplement } from '../src/lib/ledger.mjs'

// wsl-bare 目标的产品准入只在 Windows 宿主放开
const WSL_ONLY_SKIP = process.platform === 'win32' ? false : 'wsl 目标是 Windows 宿主专属'

// 等进程退出的上限:到点就断言失败,不无限等
const WAIT_EXIT_MS = 15_000

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

// 假宿主:webServer.register 把 prefix 处理器接到一个真 HTTP 服务上
function createFakeHost({ workspace }) {
  const registrations = []
  const services = new Map()
  const workspaces = [{ workspaceId: 'ws-1', path: workspace, sessionIds: ['s-1'] }]
  const ctx = {
    get: (key) => {
      if (key === 'webServer') return webServer
      if (key === 'subprocess') return subprocess
      if (key === 'workspaceRegistry') return registry
      if (key === 'tools') return { register(tool) {
        services.set(tool.name, tool)
        return () => services.delete(tool.name)
      } }
      return undefined
    },
  }
  const webServer = {
    register(spec) {
      registrations.push(spec)
      return () => {
        const index = registrations.indexOf(spec)
        if (index >= 0) registrations.splice(index, 1)
      }
    },
  }
  const subprocess = createFakeSubprocess()
  const registry = {
    async list() {
      return workspaces
    },
    async get(id) {
      return workspaces.find((item) => item.workspaceId === id) ?? null
    },
  }
  return { ctx, webServer, registrations, services, workspaces }
}

test('宿主工具从执行 Agent 的会话头解析已登记的工作区，不使用启动目录', async () => {
  await withHarness(async ({ host, workspace }) => {
    const tool = host.services.get('runner_run')
    const scan = header => tool.execute({ action: 'scan', query: 'part=unowned' }, { agent: { session: { header } } })
    const result = await scan({ id: 's-1' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.items, ['echo'])
    // 子会话没有独立登记，使用它自己的工作区，不猜父会话的目录。
    const child = { id: 'sub', origin: 'subagent', parentSession: 's-1', delegationDepth: 1 }
    assert.deepEqual((await scan({ ...child, cwd: workspace })).items, ['echo'])
    for (const header of [undefined, child, { ...child, cwd: dirname(workspace) }, { id: 'unknown' }]) {
      assert.equal((await scan(header)).reason, 'no-workspace')
    }
    const noWorkspaceList = await tool.execute({ action: 'list' }, {})
    assert.deepEqual([noWorkspaceList.ok, noWorkspaceList.code, noWorkspaceList.reason], [false, 'workspace/unavailable', 'no-workspace'])
    for (const invocation of [
      { action: 'stop', id: 'r-x' },
      { action: 'restart', id: 'r-x' },
      { action: 'run.recover', id: 'r-x' },
      { action: 'run.recover', query: 'configId=api' },
      { action: 'log', id: 'r-x' },
      { action: 'log.search', id: 'r-x', query: 'q=error' },
      { action: 'run.clear', id: 'r-x', query: 'confirm=true' },
      { action: 'run.abandon', id: 'r-x', query: 'confirm=true' },
    ]) {
      const denied = await tool.execute(invocation, {})
      assert.deepEqual(
        [denied.ok, denied.code, denied.reason],
        [false, 'workspace/unavailable', 'no-workspace'],
        JSON.stringify(invocation),
      )
    }
    const ownList = await tool.execute({ action: 'list' }, { agent: { session: { header: { id: 's-1' } } } })
    assert.equal(ownList.ok, true)
    assert.deepEqual(ownList.runs, [])
    // query 是 URL 参数格式的可变参数：空查询照常扫描，未知旧字段在业务层之前拒绝。
    const withQuery = await tool.execute({ action: 'scan', query: '' }, { agent: { session: { header: { id: 's-1' } } } })
    assert.equal(withQuery.ok, true, JSON.stringify(withQuery))
    assert.equal(withQuery.part, 'summary')
    const badParams = await tool.execute({ action: 'scan', params: 'id=r1' }, {})
    assert.deepEqual([badParams.ok, badParams.code, badParams.parameter], [false, 'internal', 'params'])
  })
})

test('宿主工具只能访问执行会话当前工作区，不能读取或操作其他工作区的内容', async () => {
  await withHarness(async ({ host, workspace }) => {
    const runTool = host.services.get('runner_run')
    const configTool = host.services.get('runner_config')
    const execOf = id => ({ agent: { session: { header: { id } } } })
    const otherWorkspace = join(dirname(workspace), 'ws-2')
    await mkdir(join(otherWorkspace, '.vscode'), { recursive: true })
    host.workspaces.push({ workspaceId: 'ws-2', path: otherWorkspace, sessionIds: ['s-2'] })

    const saved = await configTool.execute({
      action: 'config.save',
      data: {
        configId: 'ws2-service',
        label: 'ws2-service',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      },
    }, execOf('s-2'))
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await runTool.execute({ action: 'start', id: 'ws2-service' }, execOf('s-2'))
    assert.equal(started.ok, true, JSON.stringify(started))
    const { runId } = started

    const listA = await runTool.execute({ action: 'list' }, execOf('s-1'))
    assert.equal(listA.ok, true, JSON.stringify(listA))
    assert.equal(listA.runs.some(run => run.runId === runId), false, '另一个工作区的 list 不得出现本区运行')
    assert.equal(listA.runs.every(run => run.workspace === workspace), true)
    const listB = await runTool.execute({ action: 'list' }, execOf('s-2'))
    assert.equal(listB.ok, true)
    assert.equal(listB.runs.some(run => run.runId === runId), true)

    const crossCalls = [
      { action: 'log', id: runId },
      { action: 'log.search', id: runId, query: 'q=error' },
      { action: 'log.search', id: runId, query: 'snapshotId=unknown&matchIndex=1' },
      { action: 'run.recover', id: runId },
      { action: 'stop', id: runId },
      { action: 'restart', id: runId },
      { action: 'run.clear', id: runId, query: 'confirm=true' },
      { action: 'run.abandon', id: runId, query: 'confirm=true' },
    ]
    for (const invocation of crossCalls) {
      const denied = await runTool.execute(invocation, execOf('s-1'))
      assert.deepEqual(
        [denied.ok, denied.code, denied.reason],
        [false, 'workspace/unavailable', 'workspace-mismatch'],
        JSON.stringify(invocation),
      )
    }
    const stillThere = await runTool.execute({ action: 'list' }, execOf('s-2'))
    assert.equal(stillThere.runs.some(run => run.runId === runId), true, '被拒绝的跨区操作不得改变对方记录')
    const stopped = await runTool.execute({ action: 'stop', id: runId }, execOf('s-2'))
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
  })
})

test('宿主工具：同工作区的根会话与子会话各用自己的搜索快照', async () => {
  await withHarness(async ({ host, workspace }) => {
    const tool = host.services.get('runner_run')
    const root = { id: 's-1' }
    const child = { id: 'sub', cwd: workspace, origin: 'subagent', parentSession: 's-1', delegationDepth: 1 }
    const call = (args, header) => tool.execute(args, { agent: { session: { header } } })
    const once = await call({ action: 'exec', data: { command: process.execPath, args: ['-e', 'console.log("ready")'] } }, root)
    const search = (header, query) => call({ action: 'log.search', id: once.runId, query }, header)
    const first = await search(root, 'q=ready')
    assert.equal(first.totalMatches, 1, JSON.stringify(first))
    const query = `snapshotId=${first.snapshotId}&matchIndex=1`
    for (const caller of [child, { ...child, id: 'grandchild', parentSession: child.id, delegationDepth: 2 },
      { ...child, id: 'orphan', parentSession: 'absent' }, { ...child, id: 'cycle', parentSession: 'cycle' }]) {
      assert.equal((await search(caller, query)).code, 'log/invalid-cursor')
      assert.equal((await search({ ...caller, cwd: dirname(workspace) }, 'q=ready')).code, 'workspace/unavailable')
    }
    assert.equal((await search(child, 'q=ready')).totalMatches, 1)
    assert.deepEqual((await search(root, query)).lines, ['ready'])
  })
})

test('只读工具: list/scan 按 query 白名单筛选与分段分页，默认不返回全量', async () => {
  await withHarness(async ({ host, workspace }) => {
    const runTool = host.services.get('runner_run')
    const configTool = host.services.get('runner_config')
    const exec = { agent: { session: { header: { id: 's-1' } } } }
    const saveGo = await configTool.execute({
      action: 'config.save',
      data: {
        configId: 'go-svc',
        label: 'go-svc',
        sdkProfileId: 'go',
        sdkValues: { output: process.execPath, programArgs: ['-e', 'setInterval(() => {}, 1000)'] },
      },
    }, exec)
    assert.equal(saveGo.ok, true, JSON.stringify(saveGo))
    const saveNode = await configTool.execute({
      action: 'config.save',
      data: {
        configId: 'node-svc',
        label: 'node-svc',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      },
    }, exec)
    assert.equal(saveNode.ok, true, JSON.stringify(saveNode))

    const started = []
    try {
      for (const configId of ['go-svc', 'node-svc']) {
        const result = await runTool.execute({ action: 'start', id: configId }, exec)
        assert.equal(result.ok, true, JSON.stringify(result))
        started.push(result.runId)
      }

      const all = await runTool.execute({ action: 'list' }, exec)
      assert.equal(all.ok, true, JSON.stringify(all))
      assert.equal(all.total, 2)
      assert.equal(all.limit, 20)
      assert.equal(all.offset, 0)
      assert.equal(all.truncated, false)
      assert.equal(all.nextOffset, null)
      assert.deepEqual(new Set(all.runs.map((run) => run.configId)), new Set(['go-svc', 'node-svc']))

      const goOnly = await runTool.execute({ action: 'list', query: 'lang=go' }, exec)
      assert.equal(goOnly.ok, true, JSON.stringify(goOnly))
      assert.equal(goOnly.total, 1)
      assert.equal(goOnly.runs[0].configId, 'go-svc')

      const page = await runTool.execute({ action: 'list', query: 'limit=1' }, exec)
      assert.equal(page.runs.length, 1)
      assert.equal(page.total, 2)
      assert.equal(page.truncated, true)
      assert.equal(page.nextOffset, 1)
      const secondPage = await runTool.execute({ action: 'list', query: 'limit=1&offset=1' }, exec)
      assert.equal(secondPage.runs.length, 1)
      assert.notEqual(secondPage.runs[0].runId, page.runs[0].runId)
      assert.equal(secondPage.nextOffset, null)

      const nodeRecord = all.runs.find((run) => run.configId === 'node-svc')
      const filtered = await runTool.execute({ action: 'list', query: `configId=node-svc&state=${nodeRecord.state}` }, exec)
      assert.equal(filtered.ok, true, JSON.stringify(filtered))
      assert.equal(filtered.total, 1)
      assert.ok(filtered.runs.every((run) => run.configId === 'node-svc' && run.state === nodeRecord.state))

      const summary = await runTool.execute({ action: 'scan' }, exec)
      assert.equal(summary.ok, true, JSON.stringify(summary))
      assert.equal(summary.part, 'summary')
      assert.equal(summary.counts.configs, 2)
      assert.equal(summary.counts.runs, 2)
      assert.equal(typeof summary.counts.unownedTasks, 'number')
      assert.equal(Object.hasOwn(summary, 'configs'), false, 'summary 不得带全量配置数组')

      const configs = await runTool.execute({ action: 'scan', query: 'part=configs&lang=go&limit=1' }, exec)
      assert.equal(configs.ok, true, JSON.stringify(configs))
      assert.equal(configs.part, 'configs')
      assert.equal(configs.total, 1)
      assert.equal(configs.items.length, 1)
      assert.equal(configs.items[0].configId, 'go-svc')
      assert.equal(configs.items[0].lang, 'go')
      assert.equal(configs.truncated, false)

      const unowned = await runTool.execute({ action: 'scan', query: 'part=unowned&limit=1' }, exec)
      assert.equal(unowned.ok, true, JSON.stringify(unowned))
      assert.equal(unowned.total, summary.counts.unownedTasks)
      assert.equal(unowned.items.length, Math.min(1, unowned.total))
      assert.equal(unowned.truncated, unowned.total > 1)

      await writeFile(join(workspace, 'package.json'), JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }))
      const suggestions = await runTool.execute({ action: 'scan', query: 'part=suggestions&lang=node&limit=1' }, exec)
      assert.equal(suggestions.ok, true, JSON.stringify(suggestions))
      assert.equal(suggestions.part, 'suggestions')
      assert.ok(suggestions.total >= 1)
      assert.equal(suggestions.items.length, 1)
      assert.equal(suggestions.items[0].kind, 'node')
      assert.equal(typeof suggestions.scanTruncated, 'boolean')
    } finally {
      for (const runId of started) await runTool.execute({ action: 'stop', id: runId }, exec)
    }
  })
})

test('只读服务: sdks 与 environments 支持筛选、概览和分段分页', async () => {
  await withService(async ({ service }) => {
    const binDir = dirname(process.execPath)
    for (const type of ['node', 'python', 'go']) {
      const saved = await service.runAction(
        'sdk.save',
        { sdk: { sdkId: `sdk-${type}`, type, name: `本机 ${type}`, binDir, isDefault: true } },
        {},
      )
      assert.equal(saved.ok, true, JSON.stringify(saved))
    }
    const page = await service.runAction('sdks', { limit: 1, offset: 0 }, {})
    assert.equal(page.ok, true, JSON.stringify(page))
    assert.equal(page.items.length, 1)
    assert.equal(page.total, 3)
    assert.equal(page.truncated, true)
    assert.equal(page.nextOffset, 1)
    const next = await service.runAction('sdks', { limit: 1, offset: 1 }, {})
    assert.equal(next.items.length, 1)
    assert.equal(next.nextOffset, 2)
    const last = await service.runAction('sdks', { limit: 1, offset: 2 }, {})
    assert.equal(last.truncated, false)
    assert.equal(last.nextOffset, null)
    const available = await service.runAction('sdks', { type: 'node', available: true, limit: 20, offset: 0 }, {})
    assert.equal(available.total, 1)
    assert.equal(available.items[0].id, 'sdk-node')
    assert.equal(available.items[0].available, true)
    const source = await service.runAction('sdks', { source: 'builtin', limit: 20, offset: 0 }, {})
    assert.equal(source.total, 0)

    const summary = await service.runAction('environments', { section: 'summary' }, {})
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.equal(summary.section, 'summary')
    assert.equal(typeof summary.summary.wsl.available, 'boolean')
    assert.equal(typeof summary.summary.docker.available, 'boolean')
    assert.equal(summary.summary.remote.configured, 0)
    assert.equal(Object.hasOwn(summary, 'remote'), false, '概览不得携带 remote 全量列表')

    const wsl = await service.runAction('environments', { section: 'wsl' }, {})
    assert.equal(wsl.ok, true)
    assert.equal(wsl.section, 'wsl')
    assert.equal(typeof wsl.wsl, 'object')
    assert.equal(Object.hasOwn(wsl, 'docker'), false, '分段只返回请求的那一段')

    const remote = await service.runAction('environments', { section: 'remote', limit: 5, offset: 0 }, {})
    assert.equal(remote.ok, true, JSON.stringify(remote))
    assert.equal(remote.section, 'remote')
    assert.equal(remote.total, 0)
    assert.equal(remote.limit, 5)
    assert.equal(remote.offset, 0)
    assert.equal(remote.truncated, false)
    assert.deepEqual(remote.items, [])
  })
})

const withHarness = async (fn, { withBus = false } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  // 工作区里放一条真能跑的配置
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify(
      {
        version: '2.0.0',
        tasks: [
          { label: 'echo', type: 'process', command: process.execPath, args: ['-e', 'process.stdout.write("hi\\n")'] },
        ],
      },
      null,
      2,
    ),
  )

  const dataDir = join(dir, 'data')
  const host = createFakeHost({ workspace })
  const cleanups = []
  if (withBus) {
    host.ctx.fiber = { entry: { options: { name } } }
    host.ctx.effect = effect => cleanups.push(effect())
    host.ctx.webServer = host.webServer
    host.webServer.registerUpgrade = ({ handler }) => {
      host.upgrade = handler
      return () => { host.upgrade = null }
    }
  }
  const dispose = await apply(host.ctx, { dataDir, workspace })

  // 把 register 收到的 prefix 处理器挂到真 HTTP 服务上
  const server = createServer((req, res) => {
    const reg = host.registrations.find((item) => (req.url ?? '').startsWith(item.path))
    if (reg === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void reg.handler(req, res)
  })
  if (host.upgrade) server.on('upgrade', host.upgrade)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}${'/api/dsh-run-dashboard'}`

  try {
    return await fn({ base, workspace, dataDir, host, dispose })
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup()
    await new Promise((resolve) => server.close(resolve))
    await dispose()
    await delay(100)
    await safeRm(dir)
  }
}

const getJson = async (url, init) => {
  const response = await fetch(url, init)
  return { status: response.status, body: await response.json() }
}

test('首次订阅时执行通道不可用，恢复后同一个公共订阅收到计数', async t => {
  await withHarness(async ({ base, host }) => {
    const subprocess = host.ctx.get('subprocess')
    const { spawn } = subprocess
    subprocess.spawn = undefined
    const ws = new WebSocket(new URL('/api/bus/ws', base.replace('http:', 'ws:')))
    const messages = []
    ws.addEventListener('message', ({ data }) => messages.push(JSON.parse(data)))
    try {
      await once(ws, 'open', { signal: AbortSignal.timeout(WAIT_EXIT_MS) })
      ws.send(JSON.stringify({ type: 'subscribe', plugins: [name], revision: 1 }))
      await t.waitFor(() => assert.equal(messages[0]?.type, 'ready'))
      assert.equal((await getJson(`${base}/runs`)).body.reason, 'subprocess-unavailable')
      subprocess.spawn = spawn
      assert.equal((await getJson(`${base}/runs`)).body.ok, true)
      await t.waitFor(() => assert.deepEqual(messages[1]?.payload, { type: 'run-counts', ok: true, runs: [] }), { timeout: 3000 })
    } finally {
      subprocess.spawn = spawn
      ws.close()
    }
  }, { withBus: true })
})

test('AI 运行提示：仅运行工具受理时广播，手动启动、只读操作和拒绝的命令不广播', { timeout: 2 * WAIT_EXIT_MS }, async t => {
  await withHarness(async ({ base, host, workspace }) => {
    const ws = new WebSocket(new URL('/api/bus/ws', base.replace('http:', 'ws:')))
    const notices = []
    const counts = []
    const ready = new EventTarget()
    ws.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data)
      if (frame.type === 'message' && frame.payload.type === 'run-counts') counts.push([frame.plugin, frame.payload])
      else if (frame.type === 'message') notices.push([frame.plugin, frame.payload])
      if (frame.type === 'ready') ready.dispatchEvent(new Event(String(frame.revision)))
    })
    // 用同一连接上的订阅回执划分消息批次，不靠定时等待判断漏报或多报。
    const flush = async revision => {
      const ack = once(ready, String(revision), { signal: AbortSignal.timeout(WAIT_EXIT_MS) })
      ws.send(JSON.stringify({ type: 'subscribe', plugins: [name], revision }))
      await ack
      return notices.splice(0)
    }
    const exec = { agent: { session: { header: { id: 's-1' } } } }
    const run = (args, context = exec) => host.services.get('runner_run').execute(args, context)
    const save = (configId, scripts = []) => host.services.get('runner_config').execute({
      action: 'config.save', data: { configId, label: configId, command: process.execPath, hooks: scripts.map(command => ({kind:'script',command})) },
    }, exec)
    const subprocess = host.ctx.get('subprocess')
    const spawnService = () => {
      const child = Promise.withResolvers()
      return { done: child.promise, terminate: () => child.resolve({ exitCode: 0 }), waitForExit: () => child.promise.then(() => true) }
    }
    const manualSpawned = Promise.withResolvers()
    subprocess.spawn = () => {
      manualSpawned.resolve()
      return spawnService()
    }
    const notice = [name, { type: 'ai-task-run' }]
    try {
      await once(ws, 'open', { signal: AbortSignal.timeout(WAIT_EXIT_MS) })
      await flush(1)
      await t.waitFor(() => {
        assert.deepEqual(counts[0], [name, { type: 'run-counts', ok: true, runs: [] }], '没有 HTTP 首读也能从总线取得初始计数')
      }, { timeout: 3000 })
      assert.equal((await save('manual')).ok, true)
      assert.equal((await save('agent', ['hold-before-run'])).ok, true)
      const manual = await getJson(`${base}/runs`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1' },
        body: JSON.stringify({ configId: 'manual' }),
      })
      assert.equal(manual.body.ok, true)
      // 面板在入队时即收到响应；手动命令真正拉起后才能把替身切到下一条前置任务。
      await manualSpawned.promise
      assert.equal((await run({ action: 'start', id: 'missing' })).ok, false)
      assert.equal((await run({ action: 'restart', id: 'missing' })).ok, false)
      assert.equal((await run({ action: 'exec', data: { command: '' } })).ok, false)
      assert.deepEqual(await flush(2), [])

      // 只拦住下一条前置命令；主命令和重启的服务仍返回可终止的句柄。
      const prepared = Promise.withResolvers()
      const preparing = once(ready, 'preparing', { signal: AbortSignal.timeout(WAIT_EXIT_MS) })
      subprocess.spawn = () => {
        subprocess.spawn = spawnService
        ready.dispatchEvent(new Event('preparing'))
        return { done: prepared.promise }
      }
      const starting = run({ action: 'start', id: 'agent' })
      let started
      try {
        await preparing
        started = await starting
        assert.equal(started.ok, true)
        assert.ok((await run({ action: 'list' })).runs.some(row => row.runId === started.runId && row.state === 'building'))
        assert.deepEqual(await flush(3), [notice], '前置命令尚未结束时应已收到一次运行提示')
      } finally {
        prepared.resolve({ exitCode: 0 })
      }
      await t.waitFor(async () => {
        assert.ok((await run({ action: 'list' })).runs.some(row => row.runId === started.runId && row.state === 'running'))
      }, { timeout: WAIT_EXIT_MS })
      assert.deepEqual(await flush(4), [])
      assert.equal((await run({ action: 'restart', id: manual.body.runId })).ok, true)
      assert.deepEqual(await flush(5), [notice])
      subprocess.spawn = ({ env }) => {
        if (env.TEST_ONCE === 'reject') throw new Error('拒绝启动')
        if (env.TEST_ONCE === 'accept') return { done: Promise.resolve({ exitCode: 0 }) }
        return spawnService()
      }
      const command = mode => ({ action: 'exec', data: { command: process.execPath, timeoutMs: 2_000, options: { env: { TEST_ONCE: mode } } } })
      const child = cwd => ({ agent: { session: { header: { id: 'sub', origin: 'subagent', parentSession: 's-1', delegationDepth: 1, cwd } } } })
      assert.equal((await run(command('accept'), child())).reason, 'no-workspace')
      assert.equal((await run(command('reject'))).reason, 'spawn-failed')
      assert.deepEqual(await flush(6), [])
      assert.equal((await run(command('accept'), child(workspace))).exitCode, 0)
      assert.deepEqual(await flush(7), [notice])
      await t.waitFor(() => {
        assert.ok(counts.at(-1)[1].runs.some(row => row.runId === started.runId && row.state === 'running'))
      }, { timeout: WAIT_EXIT_MS })
      assert.ok(counts.every(([plugin, data]) => plugin === name && data.runs.every(row => Object.keys(row).sort().join() === 'runId,runSeq,state')))
    } finally {
      ws.close()
    }
  }, { withBus: true })
})

test('设置恢复只读修好的全局文件，目录、可用性和普通读取一致，不泄露连接密码', async () => {
  await withHarness(async ({ base, dataDir }) => {
    const file = settingsPathOf(dataDir)
    const get = async path => (await getJson(`${base}/${path}`)).body
    await mkdir(dataDir, { recursive: true })
    await writeFile(file, '{')
    const failed = await get('settings?recover=1')
    assert.equal(failed.code, 'store/corrupted')
    assert.equal(failed.path, file)
    const repaired = JSON.stringify({
      version: SETTINGS_VERSION,
      targets: [{ name: '本地构建', type: 'docker-local', image: 'alpine' }],
      dockerServers: [{ name: '远端', transport: 'ssh', sshHost: 'build.example', asEnvironment: true,
        auth: 'password', username: 'test', port: 22, hostFingerprint: `SHA256:${'a'.repeat(43)}`, password: 'not-for-ui' }],
      sdks: [{ sdkId: 'local', name: '本机测试', type: 'generic', binDir: dataDir }],
      logMemoryLimitMiB: 8,
    })
    await writeFile(file, repaired)
    const ordinary = await get('settings')
    assert.deepEqual(Object.keys(ordinary).sort(), ['ok', 'settings'])
    const result = await get('settings?recover=1')
    assert.equal(result.ok, true)
    assert.deepEqual(result.settings, ordinary.settings)
    assert.equal(result.hostPlatform, process.platform)
    assert.deepEqual(result.targets, (await get('targets')).targets)
    assert.equal(result.targets.length, 2)
    assert.deepEqual(result.items, (await get('sdks')).items)
    assert.equal(result.items[0].available, true)
    assert.deepEqual(result.servers, (await get('docker-servers')).servers)
    assert.equal(result.servers.find(server => server.name === '远端').passwordConfigured, false)
    assert.deepEqual(result.sdkProfiles, (await get('sdk-profiles')).sdkProfiles)
    assert.equal(JSON.stringify(result).includes('not-for-ui'), false)
    assert.equal(await readFile(file, 'utf8'), repaired)
  })
})

test('高版本全局设置不能由旧版面板读写或降级', async () => {
  await withHarness(async ({ base, dataDir }) => {
    const file = settingsPathOf(dataDir)
    const future = JSON.stringify({ version: SETTINGS_VERSION + 1, targets: [], sdks: [], future: '保留' })
    await mkdir(dataDir, { recursive: true })
    await writeFile(file, future)
    const { body } = await getJson(`${base}/settings?recover=1`)
    assert.equal(body.code, 'store/corrupted')
    assert.equal(body.path, file)
    const save = await getJson(`${base}/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(base).origin },
      body: JSON.stringify({ logMemoryLimitMiB: 8 }),
    })
    assert.equal(save.body.code, 'store/corrupted')
    assert.equal((await createSettingsStore({ dataDir }).upsertTargets([{ type: 'local' }])).ok, false)
    assert.equal(await readFile(file, 'utf8'), future)
  })
})

test('端到端:插件导出 name 与 apply,注册了前缀路由', async () => {
  await withHarness(async ({ host }) => {
    assert.equal(name, '@mzzsfy/dsh-run-dashboard')
    assert.equal(host.registrations.length, 1)
    assert.equal(host.registrations[0].kind, 'prefix')
    assert.equal(host.registrations[0].path, '/api/dsh-run-dashboard')
  })
})

test('端到端:真实 apply 后访问编辑器不导入旧运行池，不创建工作区文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-apply-mig-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const dshHome = join(dir, 'home')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await mkdir(join(dshHome, 'run'), { recursive: true })
  // 旧运行池和配置不得被自动读入或改写。
  await writeFile(
    join(dshHome, 'run', 'runtimes.json'),
    `${JSON.stringify({ node: [{ id: 'node-20', label: 'Node 20', path: join(process.execPath, '..') }] })}\n`,
    'utf8',
  )
  await writeFile(
    join(workspace, '.dsh', 'run', 'configs.json'),
    `${JSON.stringify(
      {
        version: '1',
        configurations: [
          { id: 'legacy-svc', label: '旧服务', name: '旧服务', runtime: 'node-20', run: { command: process.execPath, args: ['-e', '1'] } },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const host = createFakeHost({ workspace })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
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
  const port = server.address().port
  const base = `http://127.0.0.1:${port}/api/dsh-run-dashboard`
  try {
    // 起点:账本不存在
    const before = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8').catch(() => null)
    assert.equal(before, null)
    const oldPath = join(workspace, '.dsh', 'run', 'configs.json')
    const original = await readFile(oldPath)
    const { body } = await getJson(`${base}/editor`, { headers: { 'x-dsh-workspace-id': 'ws-1' } })
    assert.equal(body.ok, true, JSON.stringify(body).slice(0, 300))
    assert.deepEqual(body.configs, [])
    const second = await getJson(`${base}/editor`, { headers: { 'x-dsh-workspace-id': 'ws-1' } })
    assert.deepEqual(second.body.configs, [])
    for (const file of ['tasks.json', 'dsh-tasks.json']) await assert.rejects(readFile(join(workspace, '.vscode', file)), {code:'ENOENT'})
    assert.deepEqual(await readFile(oldPath), original)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await new Promise((resolve) => server.close(resolve))
    await dispose()
    await delay(100)
    await safeRm(dir)
  }
})

test('契约:scan 的 run-active 附 runId 与 state,且与 start 的真实拒绝一致', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'slow-one', label: '慢进程', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))

    // 还没有记录:可运行,reason 为 null,不带 runId
    const idle = await service.runAction('scan', {}, { workspace })
    const idleConfig = idle.configs.find((item) => item.configId === 'slow-one')
    assert.equal(idleConfig.runnable, true, JSON.stringify(idleConfig))
    assert.equal(idleConfig.reason, null)
    assert.equal('runId' in idleConfig, false, '没说 run-active 时不该带 runId')

    const started = await service.runAction('start', { configId: 'slow-one' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    try {
      const busy = await service.runAction('scan', {}, { workspace })
      const busyConfig = busy.configs.find((item) => item.configId === 'slow-one')
      assert.equal(busyConfig.runnable, false, '活动记录在时不可运行')
      assert.equal(busyConfig.reason, 'run-active')
      assert.equal(busyConfig.runId, runId, 'run-active 要指到具体那条记录')
      assert.equal(typeof busyConfig.state, 'string', 'run-active 要带那条记录的状态')

      // 与真实拒绝一致:同一个 configId 再 start 会被 run/conflict 拒绝
      const again = await service.runAction('start', { configId: 'slow-one' }, { workspace })
      assert.equal(again.ok, false)
      assert.equal(again.code, 'run/conflict')
    } finally {
      await service.runAction('stop', { runId }, { workspace })
    }
  })
})

test('契约:深搜走同句柄;日志文件不在时给结构化 log/unreadable,不退回自己按路径 open', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const saved = await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'deep-one',
          label: '深搜目标',
          command: process.execPath,
          // 由 Node 生成中文，避免 Windows 临时脚本的活动代码页改变样本。
          args: ['-e', 'for (let i = 1; i <= 40; i += 1) console.log(`\\u7b2c${i}\\u884c`)'],
        },
      },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'deep-one' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    // 等这一代真的跑完
    const deadline = Date.now() + 20000
    let record = null
    while (Date.now() < deadline) {
      record = service.store.byRunId(runId)
      if (record !== null && isConfirmedTerminal(record.state)) break
      await delay(50)
    }
    if (record?.state !== 'exited') {
      const output = await readFile(logPathIn(dataDir, workspace, 'deep-one'), 'utf8').catch(() => '')
      assert.fail(`深搜样本生成失败: ${record?.state}, code=${record?.exitCode}, ${output.slice(0, 240)}`)
    }

    // ① 正常路径:同句柄真的读到了内容
    const hit = await service.startDeepSearch({ runId, pattern: '第40行', caseSensitive: true, wholeWord: false, regex: false, panelId: 'p-1' })
    assert.equal(hit.ok, true, JSON.stringify(hit).slice(0, 300))
    assert.equal(hit.totalMatches, 1, '同句柄读到了日志内容')
    assert.equal(hit.page.items[0].line, 40, '命中的是第 40 行')

    // ② 把日志文件移走:适配器打开失败,深搜必须拿到结构化 log/unreadable,
    //    而不是按路径自己再 open 一次(那样会把同一件事报成两种不同的结果)
    const logFile = logPathIn(dataDir, workspace, 'deep-one')
    await rename(logFile, `${logFile}.moved`)
    try {
      const gone = await service.startDeepSearch({ runId, pattern: '第40行', caseSensitive: true, wholeWord: false, regex: false, panelId: 'p-2' })
      assert.equal(gone.ok, false, JSON.stringify(gone).slice(0, 300))
      assert.equal(gone.code, 'log/unreadable', '打开失败要按结构化不可读报')
      assert.equal(gone.reason, 'file-missing', '原因要带出来')
    } finally {
      await rename(`${logFile}.moved`, logFile)
    }

    // ③ 文件放回去:同一条记录还能正常搜到(证明上面没把窗口/快照搞坏)
    const again = await service.startDeepSearch({ runId, pattern: '第1行', caseSensitive: true, wholeWord: false, regex: false, panelId: 'p-3' })
    assert.equal(again.ok, true, JSON.stringify(again).slice(0, 300))
  })
})

test('端到端:health 返回能力与数据目录', async () => {
  await withHarness(async ({ base, dataDir }) => {
    const { status, body } = await getJson(`${base}/health`)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.plugin, '@mzzsfy/dsh-run-dashboard')
    assert.equal(body.phase, 'execution')
    assert.equal(body.dataDir, dataDir)
    assert.equal(body.capabilities.spawnProcess, true)
  })
})

test('端到端:scan 返回工作区配置与 revision', async () => {
  await withHarness(async ({ base }) => {
    const { body } = await getJson(`${base}/scan`, { headers: { 'x-dsh-session-id': 's-1' } })
    assert.equal(body.ok, true)
    assert.equal(body.workspace.endsWith('ws'), true)
    assert.ok(Array.isArray(body.configs))
    assert.equal(body.revision, null, '空工作区未提交过账本，不虚构版本号')
  })
})

test('端到端:runs 初始为空', async () => {
  await withHarness(async ({ base }) => {
    const { body } = await getJson(`${base}/runs`)
    assert.equal(body.ok, true)
    assert.deepEqual(body.runs, [])
  })
})

test('端到端:config.save 建配置后 scan 能读到', async () => {
  await withHarness(async ({ base }) => {
    const saved = await getJson(`${base}/configs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1' },
      body: JSON.stringify({
        configuration: {
          configId: 'demo',
          label: 'demo-service',
          command: process.execPath,
          args: ['-e', 'process.stdout.write("hi\\n")'],
        },
      }),
    })
    assert.equal(saved.body.ok, true, `保存失败: ${JSON.stringify(saved.body)}`)

    const scan = await getJson(`${base}/scan`, { headers: { 'x-dsh-session-id': 's-1' } })
    assert.equal(scan.body.ok, true)
    const found = scan.body.configs.find((item) => item.label === 'demo-service')
    assert.ok(found !== undefined, 'scan 必须能读到刚保存的配置')
    assert.equal(found.configId, 'demo')
    assert.ok(scan.body.revision > 0, 'revision 必须推进')
  })
})

async function startWithPendingRange(base, host) {
  const range = Promise.withResolvers()
  const calls = { starts: 0, signals: 0 }
  host.ctx.get('subprocess').spawn = () => {
    calls.starts++
    return {
      done: Promise.resolve({ exitCode: 0 }),
      waitForExit: () => range.promise,
      terminate() { calls.signals++ },
    }
  }
  const post = async (path, body) => getJson(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1' },
    body: JSON.stringify(body),
  })
  const saved = await post('/configs', { configuration: { configId: 'demo', label: 'demo', command: process.execPath, args: [] } })
  assert.equal(saved.body.ok, true)
  const started = await post('/runs', { configId: 'demo' })
  assert.equal(started.body.ok, true)
  for (let i = 0; i < 100 && calls.starts === 0; i++) await delay(20)
  assert.equal(calls.starts, 1)
  return { calls, range, post }
}

test('宿主卸载：命令外壳先退，仍须终止其余进程并可等待回收', async () => {
  await withHarness(async ({ base, host, dispose, dataDir }) => {
    const { calls, range, post } = await startWithPendingRange(base, host)
    const old = host.registrations[0]
    const first = dispose()
    const next = dispose()
    let settled = false
    void Promise.resolve(first).then(() => { settled = true })
    try {
      await delay(25)
      assert.equal(calls.signals, 1, '重复卸载不重复终止')
      assert.equal(settled, false, '应由宿主等待范围清空')
      assert.equal(first, next)
    } finally {
      range.resolve(true)
      await first
    }
    const state = JSON.parse(await readFile(join(dataDir, 'runs.json'), 'utf8')).runs[0]
    assert.equal(state.state, 'stop-unconfirmed-live')
    assert.equal(state.interruptedFrom, 'running')
    // 模拟宿主已拿到处理器、但卸载后才送达的请求。
    host.registrations.push(old)
    const late = await post('/runs', { configId: 'demo' })
    assert.equal(late.status, 503)
    assert.equal(calls.starts, 1)
  })
})

test('宿主卸载：超过等待时限的旧进程退出回执不能覆盖新宿主的运行记录', async () => {
  await withHarness(async ({ base, host, dispose, dataDir }) => {
    const { calls, range } = await startWithPendingRange(base, host)
    const file = join(dataDir, 'runs.json')
    try {
      await dispose()
      assert.equal(calls.signals, 1)
      const interrupted = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(interrupted.runs[0].state, 'stop-unconfirmed-live')
      assert.equal(interrupted.localExits, undefined)
      // 下一宿主已接管，模拟确认并清理了旧记录。
      await writeFile(file, JSON.stringify({ version: interrupted.version, runs: [] }))
    } finally {
      range.resolve(true)
    }
    await delay(200)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).runs.length, 0)
  })
})

test('端到端:start 之后能查到运行记录', async () => {
  await withHarness(async ({ base }) => {
    const saved = await getJson(`${base}/configs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1' },
      body: JSON.stringify({
        configuration: {
          configId: 'demo',
          label: 'demo-service',
          command: process.execPath,
          args: ['-e', 'process.stdout.write("hi\\n")'],
        },
      }),
    })
    assert.equal(saved.body.ok, true)

    const started = await getJson(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1' },
      body: JSON.stringify({ configId: 'demo' }),
    })
    assert.equal(started.body.ok, true, `启动失败: ${JSON.stringify(started.body)}`)
    assert.ok(started.body.runId)

    const runs = await getJson(`${base}/runs`)
    assert.equal(runs.body.runs.length, 1)
    assert.equal(runs.body.runs[0].runId, started.body.runId)
    assert.equal(runs.body.runs[0].configId, 'demo')
  })
})

test('端到端:未知路由返回 404 结构', async () => {
  await withHarness(async ({ base }) => {
    const { status, body } = await getJson(`${base}/不存在`)
    assert.equal(status, 404)
    assert.equal(body.ok, false)
    assert.equal(body.code, 'route/not-found')
  })
})

test('端到端:没有 webServer 时干净停用,不抛错', async () => {
  const disposed = await apply({ get: () => undefined }, {})
  assert.equal(typeof disposed, 'function')
})

// ---- Agent 工具面(直接调 runAction,不走 HTTP) ----

const withService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-act-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  // 与生产装配同一套入口:设置存储 + 工作区 store,读走锁内 read、Agent 面走 scan
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  // 深搜与 index.js 同一套接线:关键 windowOfResolved 必须把 consume 往下传
  let service = null
  const deepSearch = createDeepSearch({
    lookup: (runId) => service?.store?.byRunId(runId) ?? null,
    corrupted: () => service?.store?.isCorrupted() === true,
    logPathOf: (record) => logPathIn(dataDir, record.workspace, record.configId),
    limitBytes: () => 8 * 1024 * 1024,
    windowOf: (record) => service?.windowOf?.(record) ?? { startByte: 0, writtenPos: 0 },
    windowOfResolved: async (record, consume = null) =>
      service?.windowOfResolved?.(record, consume) ?? { startByte: 0, writtenPos: 0 },
    deletedOf: () => false,
  })
  const openedDeep = deepSearch
  service = createService({
    dataDir,
    inspectEnvironment: async file => ({ stdout: file === 'docker' ? '27.0.1 linux' : 'Ubuntu\r\n' }),
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    deepSearch: openedDeep,
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir, store, deepSearch: openedDeep })
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
}

test('日志:beforeLine 向前翻页,页尾接上一页页首', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'many-lines',
          label: '三百行',
          command: process.execPath,
          args: ['-e', 'for (let i = 1; i <= 300; i += 1) console.log(`L${i}`)'],
        },
      },
      { workspace },
    )
    assert.equal(saved.ok, true)
    const started = await service.runAction('start', { configId: 'many-lines' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    // 等进程真的退出:终态是 exited('stopped' 不是合法状态,等它会白等到超时)
    const exitedBy = Date.now() + WAIT_EXIT_MS
    let settled = null
    while (Date.now() < exitedBy) {
      const list = await service.runAction('list', {}, { workspace })
      const run = (list.runs ?? []).find((item) => item.configId === 'many-lines')
      if (run?.state === 'exited' || isConfirmedTerminal(run?.state) === true) {
        settled = run
        break
      }
      await delay(50)
    }
    assert.notEqual(settled, null, `等到进程退出超时(${WAIT_EXIT_MS}ms)`)


    const opened = await service.runAction('log', { runId: started.runId, limitLines: 100 }, { workspace })
    assert.equal(opened.ok, true)
    assert.equal(opened.lines.length, 100)
    assert.equal(opened.lines[0].line, 201, '末尾一百行从第 201 行起')
    // 第 2、3 组参数必须带当前代次;打开日志不带游标,runSeq 省略
    const seq = opened.runSeq

    // 从第 201 行往前翻一页,页尾必须正好停在 200
    const earlier = await service.runAction('log', { runId: started.runId, beforeLine: 201, limitLines: 100, runSeq: seq }, { workspace })
    assert.equal(earlier.ok, true)
    assert.equal(earlier.lines.length, 100)
    assert.equal(earlier.lines[earlier.lines.length - 1].line, 200, '页尾接上一页页首')
    assert.equal(earlier.atEnd, false, '本页之前还有第 1 行,没到开头')

    // 再往前翻,这次到开头
    const head = await service.runAction('log', { runId: started.runId, beforeLine: 101, limitLines: 200, runSeq: seq }, { workspace })
    assert.equal(head.ok, true)
    assert.equal(head.lines[0].line, 1)
    assert.equal(head.atEnd, true, '顶到文件开头')

    // 响应必须带 firstLineByte 与 windowStart:补读靠前者判续接、靠后者判缺口
    assert.equal(earlier.firstLineByte, earlier.lines[0].byteStart, 'firstLineByte 是本页第一行的行首字节')
    assert.ok(opened.firstLineByte >= 0)
    for (const page of [opened, earlier, head]) {
      assert.ok(Object.hasOwn(page, 'windowStart'), 'windowStart 字段不许省略')
      if (page.lossy) assert.equal(typeof page.windowStart.byte, 'number')
      else assert.equal(page.windowStart, null, '没有缺口时 windowStart 为 null')
    }
  })
})

test('动作:已注册的运行工具返回动作表与示例', async () => {
  await withHarness(async ({ host }) => {
    const result = await host.services.get('runner_run').execute({action:'help',query:'target=all'}, {})
    assert.equal(result.ok, true)
    assert.ok(Array.isArray(result.actions))
    assert.ok(result.actions.some((item) => item.action === 'start' && item.examples.length > 0))
  })
})

test('动作:list 初始为空', async () => {
  await withService(async ({ service }) => {
    const result = await service.runAction('list', {}, {})
    assert.equal(result.ok, true)
    assert.deepEqual(result.runs, [])
  })
})

test('动作:scan 在空工作区返回空配置与 null 版本', async () => {
  await withService(async ({ service, workspace }) => {
    const result = await service.runAction('scan', {}, { workspace })
    assert.equal(result.ok, true)
    assert.deepEqual(result.configs, [])
    assert.equal(result.revision, null)
  })
})

test('动作:没有工作区时工作区动作被拒', async () => {
  await withService(async ({ service }) => {
    for (const action of ['scan', 'start', 'config.save']) {
      const args = action === 'start' ? { configId: 'x' } : action === 'config.save' ? { configuration: {} } : {}
      const result = await service.runAction(action, args, { workspace: null })
      assert.equal(result.ok, false, `${action} 应被拒`)
      assert.equal(result.code, 'workspace/unavailable')
    }
  })
})

test('动作:config.save 之后 scan 与 list 都能读到', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'demo',
          label: 'demo-service',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.ok(saved.revision > 0)

    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.ok, true)
    assert.equal(scan.configs.length, 1)
    assert.equal(scan.configs[0].configId, 'demo')
  })
})

test('动作:start 之后 list 出现记录,stop 后落终态', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'demo',
          label: 'demo-service',
          command: process.execPath,
          args: ['-e', 'setInterval(()=>{}, 1000)'],
        },
      },
      { workspace },
    )
    const started = await service.runAction('start', { configId: 'demo' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(started.runSeq, 1)

    const listed = await service.runAction('list', {}, {})
    assert.equal(listed.runs.length, 1)
    assert.equal(listed.runs[0].runId, started.runId)

    // 等它真的跑起来
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }

    const stopped = await service.runAction('stop', { runId: started.runId }, {})
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    for (let i = 0; i < 200; i += 1) {
      const state = service.recordOf(started.runId)?.state
      if (['stopped', 'exited', 'failed-exit'].includes(state)) break
      await delay(20)
    }
    assert.equal(service.recordOf(started.runId).state, 'stopped')
    assert.equal(service.recordOf(started.runId).failureMark, null)
  })
})

test('动作:run.clear 不带 confirm 时为 confirm-required', async () => {
  await withService(async ({ service }) => {
    const result = await service.runAction('run.clear', { runId: 'x', confirm: false }, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'run/clear-rejected')
    assert.equal(result.reason, 'confirm-required')
  })
})

test('动作:run.abandon 不带 confirm 时为 confirm-required', async () => {
  await withService(async ({ service }) => {
    const result = await service.runAction('run.abandon', { runId: 'x', confirm: false }, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'run/abandon-rejected')
  })
})

test('动作:log 对不存在的 runId 返回 run/not-found', async () => {
  await withService(async ({ service }) => {
    const result = await service.runAction('log', { runId: '不存在' }, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'run/not-found')
  })
})

test('内置 Node.js 实例：编辑器保存后真实启动，路径空格与参数边界不经过 shell', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const configId = 'builtin-node-run'
    const sdk = { sdkId: 'local-node', type: 'node', name: 'Node.js', binDir: dirname(process.execPath) }
    assert.ok((await service.runAction('sdk.save', { sdk }, {})).ok)
    const sdkValues = { entry: 'entry point.cjs', programArgs: ['two words', '', 'a&b', '"quoted"', '%PATH%', '$HOME'] }
    await writeFile(join(workspace, sdkValues.entry), 'console.log(JSON.stringify(process.argv.slice(2)))')
    const saved = await service.saveConfig({ workspace, configuration: { configId, label: '示例', sdkProfileId:'node', sdkId: sdk.sdkId, sdkValues } })
    assert.ok(saved.ok, JSON.stringify(saved))
    const started = await service.start({ configId, workspace })
    assert.ok(started.ok, JSON.stringify(started))
    const deadline = Date.now() + WAIT_EXIT_MS
    while (Date.now() < deadline && !isConfirmedTerminal(service.recordOf(started.runId)?.state)) await delay(20)
    assert.equal(service.recordOf(started.runId).state, 'exited')
    const output = await readFile(logPathIn(dataDir, workspace, configId), 'utf8')
    assert.deepEqual(JSON.parse(output), sdkValues.programArgs)
  })
})

test('动态类型启动重新解析最新定义，类型删除后禁止用旧投影启动', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const configId = 'sdk-run'
    const profile = text => ({ schemaVersion: 1, id: 'tool', name: '项目工具', run: { executable: process.execPath, args: ['-e', `console.log("${text}")`] } })
    assert.equal((await service.saveSdkProfile(profile('old-marker'))).ok, true)
    const saved = await service.saveConfig({ workspace, configuration: { configId, label: '工具', sdkProfileId: 'tool', sdkValues: {} } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    await service.removeSdkProfile('tool')
    const denied = await service.runAction('start', { configId }, { workspace })
    assert.equal(denied.reason, 'sdk-profile-not-found', JSON.stringify(denied))
    await service.saveSdkProfile(profile('new-marker'))
    const started = await service.runAction('start', { configId }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const deadline = Date.now() + WAIT_EXIT_MS
    while (Date.now() < deadline && !isConfirmedTerminal(service.recordOf(started.runId)?.state)) await delay(20)
    const output = await readFile(logPathIn(dataDir, workspace, configId), 'utf8')
    assert.match(output, /new-marker/)
    assert.doesNotMatch(output, /old-marker/)
  })
})

test('配置:指定工作目录后连续保存，任务、读取快照和响应保留原始值', async () => {
  await withService(async ({ service, workspace, store }) => {
    for (const [index, cwd] of ['packages/api', workspace, null].entries()) {
      const base = { configId: `cwd-${index}`, label: `cwd-${index}`, command: 'node', options: { cwd, env: { MODE: 'dev' } } }
      for (const args of [['a.js'], ['a.js'], ['b.js']]) {
        const saved = await service.saveConfig({ workspace, configuration: { ...base, args } })
        assert.equal(saved.ok, true, JSON.stringify(saved))
        const disk = parseTasksText(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')).value
        const tasks = disk.tasks.filter(task => task.label === base.label)
        assert.equal(tasks.length, 1)
        assert.equal(tasks[0].options.cwd, cwd ?? undefined)
        const loaded = await store.read(workspace)
        const current = loaded.configs.find(item => item.configId === base.configId)
        for (const value of [current, saved.config]) {
          assert.equal(value.command, base.command)
          assert.deepEqual(value.args, args)
          assert.deepEqual(value.options, base.options)
        }
      }
    }
  })
})

test('配置:重复保存不堆重复任务,改命令同步更新', async () => {
  await withService(async ({ service, workspace }) => {
    const label = '同步检查'
    const base = { configId: 'sync', label, command: process.execPath, args: ['-e', '1'] }
    const first = await service.runAction('config.save', { configuration: base }, { workspace })
    assert.equal(first.ok, true, JSON.stringify(first))
    const second = await service.runAction('config.save', { configuration: base }, { workspace })
    assert.equal(second.ok, true, `第二次保存: ${JSON.stringify(second)}`)
    const afterTwice = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    const sameName = parseTasksText(afterTwice).value.tasks.filter((task) => task.label === label)
    assert.equal(sameName.length, 1, `重复保存不能堆出重复任务,实际 ${sameName.length} 条`)

    // 改命令:磁盘上那条任务要变成新内容,而不是再加一条
    const changed = { ...base, args: ['-e', '2'] }
    const third = await service.runAction('config.save', { configuration: changed }, { workspace })
    assert.equal(third.ok, true, `改命令: ${JSON.stringify(third)}`)
    const afterChange = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    const tasksNow = parseTasksText(afterChange).value.tasks.filter((task) => task.label === label)
    assert.equal(tasksNow.length, 1, '改命令不能变成两条任务')
    assert.deepEqual(tasksNow[0].args, ['-e', '2'], JSON.stringify(tasksNow[0].args))
  })
})

test('配置:删除后任务与账本都清掉,configId 进入退役集', async () => {
  await withService(async ({ service, workspace }) => {
    const label = '待删除'
    await service.runAction(
      'config.save',
      { configuration: { configId: 'gone', label, command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    assert.equal((await service.runAction('config.delete', { configId: 'gone' }, { workspace })).ok, true)
    const tasks = parseTasksText(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')).value.tasks
    assert.equal(tasks.some((task) => task.label === label), false, '删除后任务不该还在')
    const ledger = await readSupplement(workspace)
    assert.equal(ledger.ok, true)
    assert.equal((ledger.ledger.configs ?? []).some((c) => c.configId === 'gone'), false, '删除后账本不该还有')
    assert.ok((ledger.ledger.retiredIds ?? []).includes('gone'), 'configId 要进退役集')
  })
})

test('配置:保存后账本记下 taskLabel', async () => {
  await withService(async ({ service, workspace }) => {
    const label = '带任务名'
    await service.runAction(
      'config.save',
      { configuration: { configId: 'tl', label, command: process.execPath, args: [] } },
      { workspace },
    )
    const ledger = await readSupplement(workspace)
    const entry = (ledger.ledger.configs ?? []).find((c) => c.configId === 'tl')
    assert.equal(entry?.taskLabel, label, JSON.stringify(entry?.taskLabel))
  })
})

test('动作:log 能读到进程真实输出', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'talker',
          label: 'talker',
          command: process.execPath,
          args: ['-e', 'process.stdout.write("REAL-OUTPUT\\n"); setInterval(()=>{}, 1000)'],
        },
      },
      { workspace },
    )
    const started = await service.runAction('start', { configId: 'talker' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    // 等输出落盘
    let content = null
    for (let i = 0; i < 100; i += 1) {
      const result = await service.runAction('log', { runId: started.runId, limitLines: 50 }, {})
      if (result.ok === true && result.lines.length > 0) {
        content = result.lines.map((line) => line.text).join('')
        break
      }
      await delay(20)
    }
    assert.ok(content !== null, '日志里必须能读到进程输出')
    assert.ok(content.includes('REAL-OUTPUT'), `实际读到: ${JSON.stringify(content)}`)

    await service.runAction('stop', { runId: started.runId }, {})
    for (let i = 0; i < 200; i += 1) {
      const state = service.recordOf(started.runId)?.state
      if (['stopped', 'exited', 'failed-exit'].includes(state)) break
      await delay(20)
    }
  })
})

test('SDK:同一类型只能有一个默认,设新默认会摘掉旧的', async () => {
  await withService(async ({ service }) => {
    const binDir = dirname(process.execPath)
    await service.runAction('sdk.save', { sdk: { sdkId: 'a', type: 'node', name: 'A', binDir, isDefault: true } }, {})
    await service.runAction('sdk.save', { sdk: { sdkId: 'b', type: 'node', name: 'B', binDir, isDefault: true } }, {})
    const sdks = await service.runAction('sdks', {}, {})
    const defaults = sdks.items.filter((item) => item.isDefault)
    assert.equal(defaults.length, 1, `默认条目有 ${defaults.length} 个`)
    assert.equal(defaults[0].id, 'b', '后设的默认生效')

    // 不同类型互不影响
    await service.runAction('sdk.save', { sdk: { sdkId: 'p', type: 'python', name: 'P', binDir, isDefault: true } }, {})
    const after = await service.runAction('sdks', {}, {})
    assert.equal(after.items.filter((item) => item.isDefault).length, 2, '每种类型各一个默认')
  })
})

test('SDK:编辑已有条目真的覆盖,不是静默忽略', async () => {
  await withService(async ({ service, workspace }) => {
    const binDir = dirname(process.execPath)
    await service.runAction('sdk.save', { sdk: { sdkId: 'edit', type: 'node', name: '旧名', binDir } }, {})
    await service.runAction('sdk.save', { sdk: { sdkId: 'edit', type: 'node', name: '新名', binDir } }, {})
    const sdks = await service.runAction('sdks', {}, {})
    assert.equal(sdks.items.length, 1, '同 ID 不该变成两条')
    assert.equal(sdks.items[0].label, '新名', '编辑没生效')
    void workspace
  })
})

test('SDK:删掉默认条目后该类型没有默认,不自动提升别的', async () => {
  await withService(async ({ service }) => {
    const binDir = dirname(process.execPath)
    await service.runAction('sdk.save', { sdk: { sdkId: 'first', type: 'node', name: '一', binDir, isDefault: true } }, {})
    await service.runAction('sdk.save', { sdk: { sdkId: 'second', type: 'node', name: '二', binDir } }, {})
    const denied = await service.runAction('sdk.delete', { sdkId: 'first' }, {})
    assert.equal(denied.reason, 'sdk-in-use')
    assert.deepEqual(denied.references, [])
    const removed = await service.runAction('sdk.delete', { sdkId: 'first', force: true }, {})
    assert.equal(removed.ok, true, JSON.stringify(removed))
    const sdks = await service.runAction('sdks', {}, {})
    assert.equal(sdks.items.length, 1)
    assert.equal(sdks.items[0].id, 'second')
    assert.equal(sdks.items[0].isDefault, false, '不能擅自把别的条目提为默认')
  })
})

test('SDK:相对路径按宿主工作目录解析成绝对路径', async () => {
  await withService(async ({ service }) => {
    await service.runAction('sdk.save', { sdk: { sdkId: 'rel', type: 'node', name: '相对', binDir: './relative-bin' } }, {})
    const sdks = await service.runAction('sdks', {}, {})
    assert.equal(sdks.items[0].bin, resolve(process.cwd(), 'relative-bin'), '存进去的必须是绝对路径')
  })
})

test('SDK:bin 目录不存在的条目报 sdk-not-found', async () => {
  await withService(async ({ service }) => {
    await service.runAction('sdk.save', { sdk: { sdkId: 'gone', type: 'node', name: '不存在', binDir: join(process.cwd(), 'no-such-bin-dir') } }, {})
    const sdks = await service.runAction('sdks', {}, {})
    assert.equal(sdks.items[0].available, false)
    assert.equal(sdks.items[0].reason, 'sdk-not-found')
  })
})

test('SDK:删除不存在的条目报错而不是静默成功', async () => {
  await withService(async ({ service }) => {
    const result = await service.runAction('sdk.delete', { sdkId: 'never-existed' }, {})
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'sdk-not-found')
  })
})

test('ACC-TARGET-11/12/13:删被引用 SDK 列出引用并保留绑定;ID 不复活;默认删除后 local 不预填', async () => {
  await withService(async ({ service, dataDir }) => {
    const binDir = dirname(process.execPath)
    const saved = await service.runAction('sdk.save', { sdk: { sdkId: 'node-a', type: 'node', name: '甲', binDir, isDefault: true } }, {})
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.sdkId, 'node-a', '保存返回的 ID 与提交一致')
    const targetSaved = await service.runAction('target.save', { target: { type: 'local', name: '绑甲', sdkId: 'node-a' } }, {})
    assert.equal(targetSaved.ok, true, JSON.stringify(targetSaved))
    const boundTargetId = targetSaved.targetIds[0]

    // 被引用的 SDK 不允许静默删除:响应列出引用它的目标名,绑定原样保留
    const removed = await service.runAction('sdk.delete', { sdkId: 'node-a' }, {})
    assert.equal(removed.ok, false, JSON.stringify(removed))
    assert.equal(removed.reason, 'sdk-in-use', '被引用时按 sdk-in-use 拒绝')
    assert.deepEqual(removed.references, [{ targetId: boundTargetId, name: '绑甲' }], '引用列表按目标名给出')

    const stillThere = await service.runAction('sdks', {}, {})
    assert.equal(stillThere.items.some(item => item.id === 'node-a'), true, '被引用的 SDK 条目仍在')

    // 用户可先改绑或删目标,之后 SDK 删除成功;删掉的 ID 不会被同 ID 新建复活
    const released = await service.runAction('target.delete', { targetId: boundTargetId }, {})
    assert.equal(released.ok, true, JSON.stringify(released))
    const removedAfter = await service.runAction('sdk.delete', { sdkId: 'node-a', force: true }, {})
    assert.equal(removedAfter.ok, true, JSON.stringify(removedAfter))
    assert.deepEqual(removedAfter.references, [], '无引用时删除返回空引用列表')

    // 确认删除(force)同样照常删、不改绑:引用的目标保留原 sdkId,变为 sdk-unavailable
    const rebound = await service.runAction('target.save', { target: { type: 'local', name: '绑乙', sdkId: 'node-a' } }, {})
    assert.equal(rebound.ok, true)
    const savedAgain = await service.runAction('sdk.save', { sdk: { sdkId: 'node-a', type: 'node', name: '甲', binDir } }, {})
    assert.equal(savedAgain.ok, true)
    const forced = await service.runAction('sdk.delete', { sdkId: 'node-a', force: true }, {})
    assert.equal(forced.ok, true, JSON.stringify(forced))
    assert.deepEqual(forced.references, [{ targetId: rebound.targetIds[0], name: '绑乙' }], '确认删除也返回引用列表')
    const keptTarget = (await service.runAction('target.list', {}, {})).targets.find(item => item.targetId === rebound.targetIds[0])
    assert.equal(keptTarget.sdkId, 'node-a', '确认删除后绑定原样保留,不自动改绑')

    const resurrected = await service.runAction('sdk.save', { sdk: { sdkId: 'node-a', type: 'node', name: '甲', binDir, isDefault: true } }, {})
    assert.equal(resurrected.ok, true, '同 ID 重新建是用户显式行为,不是自动复活')
    const listAfter = await service.runAction('sdks', {}, {})
    assert.equal(listAfter.items.filter(item => item.id === 'node-a').length, 1, '重新建后仍只有一条')
    void dataDir
  })
})

test('动作:sdks 与 environments 呈现本机探测结果', async () => {
  await withService(async ({ service, workspace }) => {
    // 先存一个真的能用(node 的 bin 目录),空列表断言太宽松会漏掉字段名错位
    const binDir = dirname(process.execPath)
    const saved = await service.runAction(
      'sdk.save',
      { sdk: { sdkId: 'sdk-node', type: 'node', name: '本机 node', binDir, env: { B_KEY: 'b', A_KEY: 'a' }, isDefault: true } },
      {},
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))

    const sdks = await service.runAction('sdks', {}, {})
    assert.equal(sdks.ok, true)
    assert.equal(sdks.items.length, 1)
    const item = sdks.items[0]
    // 文档定的字段名,一个都不能少、不能改名
    for (const key of ['id', 'type', 'label', 'bin', 'env', 'isDefault', 'available', 'reason', 'source']) {
      assert.ok(key in item, `缺字段 ${key}`)
    }
    assert.equal(item.id, 'sdk-node')
    assert.equal(item.type, 'node')
    assert.equal(item.label, '本机 node')
    assert.equal(item.bin, binDir)
    assert.equal(item.available, true, 'bin 目录存在就该可用')
    assert.equal(item.reason, null, '可用时 reason 必须是 null')
    assert.equal(item.isDefault, true)
    assert.equal(item.source, 'manual')
    assert.deepEqual(Object.keys(item.env), ['A_KEY', 'B_KEY'], 'env 键按字典序')

    const environments = await service.runAction('environments', {}, {})
    assert.equal(environments.ok, true)
    // 三段固定:wsl / docker / remote
    assert.equal(typeof environments.wsl, 'object', 'environments 必须给 wsl 段')
    assert.equal(typeof environments.docker, 'object', 'environments 必须给 docker 段')
    assert.ok(Array.isArray(environments.remote), 'environments 必须给 remote 段')
    for (const section of [environments.wsl, environments.docker]) {
      assert.equal(typeof section.available, 'boolean')
      // 不可用时必须带原因,不能只给一个 false
      if (section.available === false) assert.equal(typeof section.reason, 'string')
    }
    assert.ok(Array.isArray(environments.wsl.distros), 'wsl 段要给发行版列表')
  })
})

test('动作:绑定的 SDK bin 不存在时目标不可运行', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const { targetIdOf } = await import('../src/lib/settings.mjs')
    // local 目标的 ID 由它绑定的 SDK 条目决定
    const targetId = targetIdOf('local', { sdkId: 'sdk-missing' })
    const settingsFile = join(dataDir, 'settings.json')
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      settingsFile,
      JSON.stringify({
        version: 2,
        targets: [{ targetId, type: 'local', name: '缺SDK', sdkId: 'sdk-missing' }],
        sdks: [{ sdkId: 'sdk-missing', name: '缺', binDir: join(workspace, 'no-such-bin'), env: {} }],
      }),
      'utf8',
    )
    // 目标引用的 SDK 在设置里存在、但 bin 目录不存在:不可运行
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'sdk-cfg', label: '带SDK的配置', command: process.execPath, args: ['-e', '1'], targetId } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'sdk-cfg' }, { workspace })
    assert.equal(started.ok, false, JSON.stringify(started))
    assert.equal(started.code, 'target/unavailable')
    assert.equal(started.reason, 'sdk-unavailable')
  })
})

test('动作:无目标绑定、显式本机无 SDK 均按本机系统环境运行;失效绑定不回落', async () => {
  for (const [configId, targetId, label] of [
    ['no-target', null, '未绑定目标'],
    ['local-no-sdk', undefined, '显式本机无 SDK'],
  ]) {
    await withService(async ({ service, workspace }) => {
      const configuration = { configId, label: `${label}:${configId}`, command: process.execPath, args: ['-e', 'console.log("local-env-ok")'] }
      if (targetId !== undefined) configuration.targetId = targetId
      const saved = await service.runAction('config.save', { configuration }, { workspace })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      const started = await service.runAction('start', { configId }, { workspace })
      assert.equal(started.ok, true, JSON.stringify(started))
      const exitedBy = Date.now() + WAIT_EXIT_MS
      let settled = null
      while (Date.now() < exitedBy) {
        const list = await service.runAction('list', {}, { workspace })
        const run = (list.runs ?? []).find((item) => item.runId === started.runId)
        if (run !== undefined && isConfirmedTerminal(run.state)) {
          settled = run
          break
        }
        await delay(50)
      }
      assert.notEqual(settled, null, JSON.stringify(configuration))
      const log = await service.runAction('log', { runId: started.runId, limitLines: 100 }, { workspace })
      assert.equal(log.ok, true, JSON.stringify(log))
      const text = (log.lines ?? []).map((line) => line.text ?? '').join('\n')
      assert.match(text, /local-env-ok/, `${label}:${text}`)
      const diskLedger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      const diskConfig = diskLedger.configs.find((item) => item.configId === configId)
      assert.equal(diskConfig.targetId ?? null, targetId ?? null, `${label}:落盘后的 targetId`)
      const scan = await service.runAction('scan', {}, { workspace })
      const row = (scan.configs ?? []).find((item) => item.configId === configId)
      assert.equal(row?.runnable, true, `${label}:重读后仍可运行`)
      const opened = await service.openEditor({ workspace })
      assert.equal(opened.ok, true, JSON.stringify(opened))
      const edited = opened.configs.find((item) => item.configId === configId)
      assert.equal(edited?.runnable, true, `${label}:编辑器打开时仍可运行`)
      const checked = await service.recheckConfigEditor({ workspace, base: opened.base })
      assert.equal(checked.ok, true, JSON.stringify(checked))
      assert.equal(checked.changed, false, `${label}:保存后重读无外部修改`)
    })
  }
})

test('动作:显式本机目标不绑 SDK 合法,失效 SDK 绑定不从本机系统环境回落', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'target.save',
      { target: { type: 'local', name: '本机无SDK', sdkId: null } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const targetId = saved.targetIds[0]
    const configuration = { configId: 'exp-local', label: '显式本机', command: process.execPath, args: ['-e', 'console.log("explicit-local-ok")'], targetId }
    const savedConfig = await service.runAction('config.save', { configuration }, { workspace })
    assert.equal(savedConfig.ok, true, JSON.stringify(savedConfig))
    const started = await service.runAction('start', { configId: 'exp-local' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const exitedBy = Date.now() + WAIT_EXIT_MS
    let settled = null
    while (Date.now() < exitedBy) {
      const list = await service.runAction('list', {}, { workspace })
      const run = (list.runs ?? []).find((item) => item.runId === started.runId)
      if (run !== undefined && isConfirmedTerminal(run.state)) {
        settled = run
        break
      }
      await delay(50)
    }
    assert.notEqual(settled, null)
    const log = await service.runAction('log', { runId: started.runId, limitLines: 100 }, { workspace })
    assert.equal(log.ok, true, JSON.stringify(log))
    const text = (log.lines ?? []).map((line) => line.text ?? '').join('\n')
    assert.match(text, /explicit-local-ok/, text)

    const broken = await service.runAction(
      'target.save',
      { target: { type: 'local', name: '失效SDK', sdkId: 'sdk-gone' } },
      { workspace },
    )
    assert.equal(broken.ok, true, JSON.stringify(broken))
    const brokenTargetId = broken.targetIds[0]
    const brokenConfig = await service.runAction(
      'config.save',
      { configuration: { configId: 'broken-local', label: '失效绑定', command: process.execPath, args: ['-e', '1'], targetId: brokenTargetId } },
      { workspace },
    )
    assert.equal(brokenConfig.ok, true, JSON.stringify(brokenConfig))
    const rejected = await service.runAction('start', { configId: 'broken-local' }, { workspace })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'target/unavailable')
    assert.equal(rejected.reason, 'sdk-unavailable')
    assert.equal(service.list().some((item) => item.configId === 'broken-local'), false, '失效绑定不得悄悄拉起')
    const opened = await service.openEditor({ workspace })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const brokenRow = opened.configs.find((item) => item.configId === 'broken-local')
    assert.equal(brokenRow?.runnable, false, '编辑器重读同样判不可运行')
    assert.equal(brokenRow?.reason, 'sdk-unavailable', '编辑器给出 sdk-unavailable')
    const scanAfter = await service.runAction('scan', {}, { workspace })
    const scanned = (scanAfter.configs ?? []).find((item) => item.configId === 'broken-local')
    assert.equal(scanned?.runnable, false)
    assert.equal(scanned?.reason, 'sdk-unavailable')
    assert.equal(service.list().length, 1, '只有显式本机那条产生过记录,失效绑定没有记录')
  })
})

test('动作:已删除目标 start 返回 target/unavailable 且带同一 reason,扫描判不可运行,不回落默认 local', { skip: WSL_ONLY_SKIP }, async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    // 先存一个真目标,配置选它,再把目标删掉
    const savedTarget = await service.runAction(
      'target.save',
      { target: { type: 'wsl-bare', name: '将被删的发行版', distro: 'Ubuntu', cwd: '/work' } },
      { workspace },
    )
    assert.equal(savedTarget.ok, true, JSON.stringify(savedTarget))
    const goneTargetId = savedTarget.targetIds[0]
    const save = async (configId, targetId) => {
      const saved = await service.runAction(
        'config.save',
        { configuration: { configId, label: configId, command: process.execPath, args: ['-e', '1'], targetId } },
        { workspace },
      )
      assert.equal(saved.ok, true, JSON.stringify(saved))
    }
    await save('gone-cfg', goneTargetId)
    const deleted = await service.runAction('target.delete', { targetId: goneTargetId }, { workspace })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    // 删掉目标后配里的 targetId 仍在,解析时按 target-deleted 拒绝,不回落到默认 local
    const savedDefault = await service.runAction(
      'config.save',
      { configuration: { configId: 'plain-cfg', label: 'plain-cfg', command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    assert.equal(savedDefault.ok, true, JSON.stringify(savedDefault))
    for (const [configId, reason] of [['gone-cfg', 'target-deleted']]) {
      const started = await service.runAction('start', { configId }, { workspace })
      assert.equal(started.ok, false, JSON.stringify(started))
      assert.equal(started.code, 'target/unavailable', configId)
      assert.equal(started.reason, reason, configId)
      assert.equal(started.runId, undefined, '不创建记录,不给 runId')
    }
    assert.equal(service.list().length, 0, '被拒绝不产生记录')
    const scan = await service.runAction('scan', {}, { workspace })
    const rows = scan.configs ?? scan.result?.configs ?? []
    for (const [configId, reason] of [['gone-cfg', 'target-deleted']]) {
      const row = rows.find((item) => item.configId === configId)
      assert.equal(row?.runnable, false, `${configId} 扫描判不可运行`)
      assert.equal(row?.reason, reason, `${configId} 扫描原因同一句`)
    }
  })
})

test('动作:config.duplicate 生成新 configId 与不重复的 label', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      {
        configuration: {
          configId: 'demo',
          label: 'demo-service',
          command: process.execPath,
          args: ['-e', '1'],
        },
      },
      { workspace },
    )
    const duplicated = await service.runAction('config.duplicate', { configId: 'demo' }, { workspace })
    assert.equal(duplicated.ok, true, JSON.stringify(duplicated))
    assert.notEqual(duplicated.config.configId, 'demo')
    assert.notEqual(duplicated.config.label, 'demo-service')

    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.configs.length, 2)
    // scan.configs 是闭合结构(r24 L860):configId/targetId/hidden/runnable/reason,不含 label
    const ids = scan.configs.map((item) => item.configId)
    assert.equal(new Set(ids).size, ids.length, 'configId 不能重复')
    assert.ok(ids.includes(duplicated.config.configId), '复制出来的配置出现在 scan 里')
  })
})

test('动作:config.duplicate 对新名字撞车时自动加序号', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'svc', command: process.execPath, args: [] } },
      { workspace },
    )
    const first = await service.runAction('config.duplicate', { configId: 'demo', label: '副本' }, { workspace })
    assert.equal(first.ok, true)
    const second = await service.runAction('config.duplicate', { configId: 'demo', label: '副本' }, { workspace })
    assert.equal(second.ok, true)
    assert.notEqual(first.config.label, second.config.label)
  })
})

test('动作:config.duplicate 对不存在的配置返回 config/not-found', async () => {
  await withService(async ({ service, workspace }) => {
    const result = await service.runAction('config.duplicate', { configId: '不存在' }, { workspace })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'config/not-found')
  })
})

test('动作:config.delete 之后 scan 不再有该配置', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'svc', command: process.execPath, args: [] } },
      { workspace },
    )
    const deleted = await service.runAction('config.delete', { configId: 'demo' }, { workspace })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.configs.length, 0)
  })
})

test('动作:config.save 的 expectedRevision 不匹配时冲突', async () => {
  await withService(async ({ service, workspace }) => {
    const first = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'svc', command: process.execPath, args: [] } },
      { workspace },
    )
    assert.equal(first.ok, true)
    const stale = await service.runAction(
      'config.save',
      {
        configuration: { configId: 'demo', label: 'svc2', command: process.execPath, args: [] },
        expectedRevision: first.revision - 1,
      },
      { workspace },
    )
    assert.equal(stale.ok, false)
    assert.equal(stale.code, 'config/conflict')
  })
})

test('动作:DSH 任务被手工加 dependsOn 后 scan 报 task-field-conflict,start 拒绝,下次保存移除该字段(r24 L130)', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'svc', command: process.execPath, args: [] } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    // 模拟用户在 VS Code 里给 DSH 任务手工加 dependsOn
    const parsed = JSON.parse(await readFile(tasksPath, 'utf8'))
    parsed.tasks[0].dependsOn = ['别人的任务']
    await writeFile(tasksPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8')

    const scan = await service.runAction('scan', {}, { workspace })
    const conflicted = scan.configs.find((item) => item.configId === 'demo')
    assert.equal(conflicted.runnable, false, JSON.stringify(scan))
    assert.equal(conflicted.reason, 'task-field-conflict')

    const started = await service.runAction('start', { configId: 'demo' }, { workspace })
    assert.equal(started.ok, false, JSON.stringify(started))
    assert.equal(started.code, 'config/corrupted')
    assert.equal(started.reason, 'task-field-conflict')

    // 下一次保存把手工加的字段移除
    const resaved = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'svc', command: process.execPath, args: [], targetId: null } },
      { workspace },
    )
    assert.equal(resaved.ok, true, JSON.stringify(resaved))
    const tasksAfter = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.equal('dependsOn' in tasksAfter.tasks[0], false, '保存后 dependsOn 应被移除')
    const scanAfter = await service.runAction('scan', {}, { workspace })
    const ok = scanAfter.configs.find((item) => item.configId === 'demo')
    assert.equal(ok.runnable, true, JSON.stringify(ok))
    assert.equal(ok.reason, null)
  })
})

test('动作:在 VS Code 改命令后下一次启动执行的是新命令', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'cmd-swap', label: 'swap', command: process.execPath, args: ['-e', 'console.log("old-command")'] } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const parsed = JSON.parse(await readFile(tasksPath, 'utf8'))
    const task = parsed.tasks.find((item) => item.label === 'swap')
    task.args = ['-e', 'console.log("new-command")']
    await writeFile(tasksPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8')

    // 下一次读取对账采纳外部改动(start 前先 scan 由服务自己走 reconcile)
    const scan = await service.runAction('scan', {}, { workspace })
    const row = scan.configs.find((item) => item.configId === 'cmd-swap')
    assert.equal(row.runnable, true, JSON.stringify(row))

    const started = await service.runAction('start', { configId: 'cmd-swap' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const exitedBy = Date.now() + WAIT_EXIT_MS
    let settled = null
    while (Date.now() < exitedBy) {
      const list = await service.runAction('list', {}, { workspace })
      const run = (list.runs ?? []).find((item) => item.runId === started.runId)
      if (run !== undefined && isConfirmedTerminal(run.state)) {
        settled = run
        break
      }
      await delay(50)
    }
    assert.notEqual(settled, null, '等到进程退出超时')
    const log = await service.runAction('log', { runId: started.runId, limitLines: 100 }, { workspace })
    assert.equal(log.ok, true, JSON.stringify(log))
    const text = (log.lines ?? []).map((line) => line.text ?? '').join('\n')
    assert.match(text, /new-command/, '启动执行的是 VS Code 里改后的新命令')
    assert.equal(text.includes('old-command'), false, '不再执行旧命令')
  })
})

test('动作:.vscode 不可写时配置保存返回 workspace/unavailable + storage-path-readonly + detail 不可写,读取照常', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ro-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  // 写事务一律失败为「有读权限、没有写权限」:这正是只读挂载时写盘的结论
  const readOnlyStore = {
    ...store,
    transact: async (ws, fn) =>
      store.transact(ws, async ({ snapshot }) =>
        fn({ snapshot, commit: async () => ({ ok: false, code: 'workspace/unavailable', reason: 'storage-path-readonly', detail: '不可写' }) })),
  }
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: readOnlyStore,
  })
  try {
    await service.init()
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'ro', label: 'svc', command: process.execPath, args: [] } },
      { workspace },
    )
    assert.equal(saved.ok, false, JSON.stringify(saved))
    assert.equal(saved.code, 'workspace/unavailable')
    assert.equal(saved.reason, 'storage-path-readonly')
    assert.equal(saved.detail, '不可写')
    // 读取动作照常成功(不是损坏态)
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.ok, true, JSON.stringify(scan))
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
})
