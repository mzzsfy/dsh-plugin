// 容器在远端执行，客户端的输出仍由宿主写入日志。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { localDockerArgs, localDockerInspectName } from './helpers/local-docker.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { API_PREFIX, ROUTES, createRouter } from '../src/routes.mjs'

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-origin-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const callRuns = async (service) => {
  const router = createRouter({
    ctx: { get: () => undefined },
    name: 'run-dashboard',
    getService: async () => service,
    resolver: { resolve: async () => ({ ok: true, workspace: '' }), notes: () => [] },
    store: { read: async () => ({ ok: true, configs: [], groups: [], revision: 0 }) },
    capabilities: () => ({}),
    dataDir: join(tmpdir(), 'unused'),
  })
  let payload = null
  const res = {
    writeHead() {},
    end(text) {
      payload = JSON.parse(text)
    },
  }
  const req = { method: 'GET', url: `${API_PREFIX}${ROUTES.runs}`, headers: {} }
  await router.handle(req, res)
  return payload
}

const waitState = async (service, runId, states) => {
  for (let i = 0; i < 300; i += 1) {
    const state = service.recordOf(runId)?.state ?? service.store.byRunId(runId)?.state
    if (states.includes(state)) return state
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return null
}

// SSH 的最后一个参数是完整远端命令。只有 run 等待终止，清理命令立即完成。
const spawnProcess = ({ argv }) => {
  const [binary, action] = argv[0] === 'ssh'
    ? argv.at(-1).split(' ', 2).map(word => word.replaceAll("'", ''))
    : [argv[0], ...localDockerArgs(argv)]
  if (argv[0] === 'ssh' && action === 'run') assert.match(argv.at(-1), /'-w' '\/work'/, '远程工作目录由容器目标提供')
  assert.equal(binary, 'docker')
  assert.ok(['run', 'rm', 'inspect', 'image'].includes(action))
  const exit = Promise.withResolvers()
  const terminate = () => exit.resolve({ exitCode: action === 'inspect' ? 1 : 0, signal: null })
  if (action !== 'run') terminate()
  return {
    done: exit.promise,
    terminate,
    waitForExit: async () => { await exit.promise; return true },
  }
}

const buildFixture = async (dir) => {
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const remote = await settingsStore.upsertTargets([{ type: 'docker-remote', sshHost: 'dev17', image: 'alpine' }])
  assert.equal(remote.ok, true, JSON.stringify(remote))
  const local = await settingsStore.upsertTargets([{ type: 'docker-local', image: 'alpine' }])
  assert.equal(local.ok, true, JSON.stringify(local))
  const remoteId = remote.targetIds[0]
  const localId = local.targetIds[0]
  const configs = [
    { configId: 'c-remote', label: '远端', targetId: remoteId, command: 'node', args: ['run.js'], options: { cwd: '${workspaceFolder}', env: {} }, order: 0, group: null, hidden: false },
    { configId: 'c-local', label: '本机容器', targetId: localId, command: 'node', args: ['run.js'], options: { cwd: '/work', env: {} }, order: 1, group: null, hidden: false },
  ]
  const loadWorkspace = async () => ({ ok: true, configs, groups: [] })
  const deps = {
    dataDir,
    spawnProcess,
    probeServer: async server => ({ ok: server.sshHost === 'dev17' }),
    // 停止前的身份复核也走独立探针，不能只替换进程状态查询。
    async inspectCarrier(file, args) {
      const name = file === 'ssh' ? /^docker inspect '([^']+)'$/.exec(args.at(-1))?.[1] : localDockerInspectName(file, args)
      assert.ok(name)
      throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such container: ${name}` })
    },
    loadWorkspace,
    settingsStore,
    timings: () => ({ gracefulMs: 80, forceMs: 800 }),
    containerLogHostDir: join(dir, 'remote-host-log'),
  }
  const makeService = () => createService(deps)
  return { workspace, localId, configs, makeService }
}

test('远端容器日志归属：和本机容器一样，快照提供有实际内容的宿主文件，清理后消失', async () => {
  await withDir(async (dir) => {
    const fx = await buildFixture(dir)
    const service = fx.makeService()
    try {
      await service.init()
      const remote = await service.start({ configId: 'c-remote', workspace: fx.workspace })
      assert.equal(remote.ok, true, JSON.stringify(remote))
      assert.notEqual(await waitState(service, remote.runId, ['running']), null)
      const local = await service.start({ configId: 'c-local', workspace: fx.workspace })
      assert.equal(local.ok, true, JSON.stringify(local))
      assert.notEqual(await waitState(service, local.runId, ['running']), null)

      const payload = await callRuns(service)
      assert.equal(payload.ok, true)
      assert.deepEqual(payload.remoteLogRunIds, [])
      assert.equal(Array.isArray(payload.runs), true)
      const row = payload.runs.find(item => item.runId === remote.runId)
      await service.processes.appendOutput(remote.runId, 'from-remote-engine')
      assert.ok(row.logPath.startsWith(join(dir, 'remote-host-log')))
      assert.match(await readFile(row.logPath, 'utf8'), /from-remote-engine/)

      const stopped = await service.stop({ runId: remote.runId })
      assert.equal(stopped.ok, true, JSON.stringify(stopped))
      assert.notEqual(await waitState(service, remote.runId, ['stopped', 'failed-exit', 'exited']), null)
      assert.equal((await callRuns(service)).remoteLogRunIds.includes(remote.runId), false)

      const cleared = await service.clear(remote.runId)
      assert.equal(cleared.ok, true, JSON.stringify(cleared))
      await assert.rejects(readFile(row.logPath), { code: 'ENOENT' })
      assert.deepEqual((await callRuns(service)).remoteLogRunIds, [], '清理后归属消失')
    } finally {
      await service.shutdown()
    }
  })
})

test('远端日志归属:宿主重启回灌仍保留 docker-remote 记录', async () => {
  await withDir(async (dir) => {
    const fx = await buildFixture(dir)
    const first = fx.makeService()
    let runId = null
    try {
      await first.init()
      const started = await first.start({ configId: 'c-remote', workspace: fx.workspace })
      assert.equal(started.ok, true, JSON.stringify(started))
      runId = started.runId
      assert.notEqual(await waitState(first, runId, ['running']), null)
    } finally {
      await first.shutdown()
    }
    // 第一次 shutdown 把 running 落成 stop-unconfirmed-live
    const second = fx.makeService()
    try {
      await second.init()
      const payload = await callRuns(second)
      assert.equal(payload.ok, true)
      assert.ok(payload.runs.some((run) => run.runId === runId), '记录仍在')
      assert.ok(payload.runs.find(row => row.runId === runId).logPath.startsWith(join(dir, 'remote-host-log')))
      assert.deepEqual(payload.remoteLogRunIds, [])
    } finally {
      await second.shutdown()
    }
  })
})

test('远端日志归属:记录复用到另一目标后不再带出', async () => {
  await withDir(async (dir) => {
    const fx = await buildFixture(dir)
    const service = fx.makeService()
    try {
      await service.init()
      const first = await service.start({ configId: 'c-remote', workspace: fx.workspace })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.notEqual(await waitState(service, first.runId, ['running']), null)
      const stopped = await service.stop({ runId: first.runId })
      assert.equal(stopped.ok, true, JSON.stringify(stopped))
      assert.notEqual(await waitState(service, first.runId, ['stopped', 'failed-exit', 'exited']), null)
      assert.equal((await callRuns(service)).remoteLogRunIds.includes(first.runId), false)

      fx.configs[0].targetId = fx.localId
      const second = await service.start({ configId: 'c-remote', workspace: fx.workspace })
      assert.equal(second.ok, true, JSON.stringify(second))
      assert.notEqual(second.runId, first.runId)
      assert.notEqual(await waitState(service, second.runId, ['running']), null)
      assert.equal((await callRuns(service)).remoteLogRunIds.includes(second.runId), false, '复用后属于本地容器,不带远端归属')
    } finally {
      await service.shutdown()
    }
  })
})

test('远端日志归属:运行中记录被宿主中断删除后归属消失', async () => {
  await withDir(async (dir) => {
    const fx = await buildFixture(dir)
    const service = fx.makeService()
    try {
      await service.init()
      const started = await service.start({ configId: 'c-remote', workspace: fx.workspace })
      assert.equal(started.ok, true, JSON.stringify(started))
      assert.notEqual(await waitState(service, started.runId, ['running']), null)
      assert.equal((await callRuns(service)).remoteLogRunIds.includes(started.runId), false)
      service.store.remove(started.runId, 'host-interrupted')
      assert.equal((await callRuns(service)).remoteLogRunIds.includes(started.runId), false, '记录不在后不再带出,不等清理')
    } finally {
      await service.shutdown()
    }
  })
})
