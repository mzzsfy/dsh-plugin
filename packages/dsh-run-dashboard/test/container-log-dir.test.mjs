// 容器类目标的日志目录(r24 L665):容器内 /var/log/dsh-run/<工作区标识>/,
// Windows 绑定到数据目录的 container-logs，其余持有机用固定目录;默认目标留在数据目录 logs/ 下。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'

import { buildInvocation, CONTAINER_LOG_HOST_DIR, CONTAINER_LOG_ROOT } from '../src/lib/targets.mjs'
import { normalizeTarget } from '../src/lib/settings.mjs'
import { createService, logPathIn, workspaceIdOf } from '../src/lib/service.mjs'
import { writeRuns } from '../src/lib/runs-store.mjs'

// 这三条走 wslc 目标(产品在非 Windows 宿主判 platform-unsupported), win32 上照跑
const WSL_ONLY_SKIP = process.platform === 'win32' ? false : 'wsl 目标只在 Windows 宿主可用'
test('容器类目标日志路径:持有机固定目录 + 工作区标识 + 文件名', () => {
  const workspace = 'C:/work/demo'
  const path = logPathIn('/data', workspace, 'svc', { container: true })
  const id = workspaceIdOf(workspace)
  const root = process.platform === 'win32' ? resolve('/data', 'container-logs') : CONTAINER_LOG_HOST_DIR
  assert.equal(path, join(root, id, 'svc.log'))
  const parts = path.split(/[\\/]/)
  assert.equal(parts.includes(root.split(/[\\/]/).pop()), true, path)
  assert.equal(parts.includes(id), true, path)
  assert.match(id, /^[0-9a-f]{32}$/)
})

test('非容器目标日志路径:保持数据目录下的 logs/<标识>/<configId>.log', () => {
  const path = logPathIn('/data', 'C:/work/demo', 'svc')
  const parts = path.split(/[\\/]/)
  assert.equal(parts.includes('logs'), true, path)
  assert.equal(parts.includes(workspaceIdOf('C:/work/demo')), true, path)
  assert.equal(parts[parts.length - 1], 'svc.log', path)
})

test('容器类目标 argv 绑定日志目录挂载:本地两种容器类型同形', () => {
  const mount = `${CONTAINER_LOG_HOST_DIR}:${CONTAINER_LOG_ROOT}`
  for (const type of ['wslc', 'docker-local']) {
    const target = normalizeTarget({ type, image: 'node:24-alpine', cwd: '/work' })
    const invocation = buildInvocation({ target, sdk: null, composed: 'echo x', cwd: '/ws', envOverrides: {}, platform: 'posix', hostEnv: { PATH: '/bin' } })
    assert.ok(invocation.argv.some((value, index) => value === '-v' && invocation.argv[index + 1] === mount), invocation.argv.join(' '))
  }
})

test('docker-remote 的日志目录挂载在 ssh 的 docker run 命令里,位于远端持有机', () => {
  const target = normalizeTarget({ type: 'docker-remote', sshHost: 'dev17', image: 'alpine', cwd: '/work' })
  const invocation = buildInvocation({ target, sdk: null, composed: 'echo x', cwd: '/ws', envOverrides: {}, platform: 'posix', hostEnv: { PATH: '/bin' } })
  const remote = invocation.argv[invocation.argv.length - 1]
  assert.ok(remote.includes(`'${CONTAINER_LOG_HOST_DIR}:${CONTAINER_LOG_ROOT}'`), remote)
})

// ---- 运行时接线:不真启容器,wslc 命令替换成 node ----
//
// 目标写 wslc,把 argv[0] 换成 node 后宿主直接跑;日志写端(管道 → host writer)不感知承载,
// 所以「写进哪、/runs 报哪」可以脱离容器验证。宿主目录由 containerLogHostDir 注入到临时目录,
// 不碰真机 /var/log(Windows 上那会变成 C:\var\log)。

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const HOST_DIR = join(tmpdir(), `dsh-ct-log-${process.pid}`)

test('Windows 回灌：旧容器记录保留原日志目录，新记录使用数据目录，不从配置推测', { skip: WSL_ONLY_SKIP }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-log-host-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const workspace = join(dataDir, 'workspace')
  const record = { workspace, runSeq: 1, startedAt: null, containerLogType: 'docker-local', state: 'exited', cleared: false }
  await writeRuns(dataDir, [
    { ...record, runId: 'old', configId: 'prior' },
    { ...record, runId: 'new', configId: 'current', containerLogInData: true },
  ])
  const service = createService({ dataDir })
  t.after(() => service.shutdown())
  await service.init()
  const paths = new Map(service.runsState().runs.map(item => [item.runId, item.logPath]))
  assert.equal(paths.get('old'), join(CONTAINER_LOG_HOST_DIR, workspaceIdOf(workspace), 'prior.log'))
  assert.equal(paths.get('new'), join(dataDir, 'container-logs', workspaceIdOf(workspace), 'current.log'))
})

const waitRunning = async (service, runId) => {
  for (let i = 0; i < 250; i += 1) {
    const state = service.recordOf(runId)?.state
    if (state === 'running' || (state ?? '').startsWith('failed')) return state
    await delay(20)
  }
  return null
}

const waitTerminal = async (service, runId) => {
  for (let i = 0; i < 250; i += 1) {
    const state = service.recordOf(runId)?.state
    if (['exited', 'failed-exit', 'stopped', 'failed-spawn'].includes(state) === true) return state
    await delay(20)
  }
  return null
}

// 一个 service:两条配置,容器类(wslc)与本机(local)各一条;返回时收尾清理
const withRunner = async (fn) => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ct-wiring-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const upserted = await settingsStore.upsertTargets([{ type: 'wslc', image: 'node:24-alpine', cwd: '/work' }])
  assert.equal(upserted.ok, true, JSON.stringify(upserted))
  const targetId = upserted.targetIds[0]
  // wslc 的承载替换成等价 node 进程:run 是长驻任务;rm(inspect 同理)必须立即退出,
  // 否则假进程的 stdio 管道会把测试进程的事件循环挂住
  const fake = createFakeSubprocess({
    transform: (spec) => {
      if (spec.argv[0] !== 'wslc') return spec
      if (spec.argv[1] === 'run') {
        assert.ok(spec.argv.includes(`${HOST_DIR}:${CONTAINER_LOG_ROOT}`))
        return { ...spec, argv: [process.execPath, '-e', 'console.log("ct-out"); setInterval(() => {}, 1000)'] }
      }
      return { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
    },
  })
  const configs = (suffix) => [
    {
      configId: `c-ct-${suffix}`,
      label: '容器任务',
      targetId,
      command: 'node',
      args: ['-e', 'console.log("ct-out"); setInterval(() => {}, 1000)'],
      options: { cwd: '/work', env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
    {
      configId: `c-lc-${suffix}`,
      label: '本机任务',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      options: { cwd: workspace, env: {} },
      order: 1,
      group: null,
      hidden: false,
    },
  ]
  const makeService = () =>
    createService({
      dataDir,
      inspectCarrier: async (_, args) => {
        throw Object.assign(new Error('absent'), { code: 1, stderr: `Error: No such object: ${args.at(-1)}` })
      },
      spawnProcess: (spec) => fake.spawn(spec),
      loadWorkspace: async () => ({ ok: true, configs: configs('a'), groups: [] }),
      settingsStore,
      timings: () => ({ gracefulMs: 100, forceMs: 500 }),
      containerLogHostDir: HOST_DIR,
    })
  const service = makeService()
  try {
    await service.init()
    return await fn({ service, workspace, dataDir, targetId })
  } finally {
    await service.shutdown()
    await delay(30)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    await rm(HOST_DIR, { recursive: true, force: true }).catch(() => {})
  }
}

test('容器类目标:/runs 摘要 logPath 与写日志路径一致,落在注入的持有机固定目录', { skip: WSL_ONLY_SKIP }, async () => {
  await withRunner(async ({ service, workspace, dataDir }) => {
    const started = await service.start({ configId: 'c-ct-a', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitRunning(service, started.runId), 'running', '要跑到 running(容器命令已替换为本机 node)')
    const expected = join(HOST_DIR, workspaceIdOf(workspace), 'c-ct-a.log')
    // /runs 面板快照
    const snapshot = service.runsState()
    assert.equal(snapshot.ok, true)
    const run = snapshot.runs.find((item) => item.runId === started.runId)
    assert.equal(run.logPath, expected, '摘要 logPath 与实际写日志路径一致')
    assert.ok(expected.startsWith(HOST_DIR), '容器类目标用注入的持有机目录,不是数据目录')
    assert.ok(existsSync(run.logPath), '写端真的在按这个路径写文件')
    // running 仅表示已拉起，等首段输出实际进入日志再断言。
    const outputDeadline = Date.now() + 5000
    while (!readFileSync(run.logPath, 'utf8').includes('ct-out') && Date.now() < outputDeadline) await delay(25)
    assert.ok(readFileSync(run.logPath, 'utf8').includes('ct-out'), '容器任务的输出进了固定目录里的日志')
    // Agent list 与 /runs 同源
    const listed = await service.runAction('list', {}, {})
    const listedRun = listed.runs.find((item) => item.runId === started.runId)
    assert.equal(listedRun.logPath, expected, 'Agent list 的 logPath 同源')
    // 非容器目标不受影响:留在数据目录 logs/
    const other = await service.start({ configId: 'c-lc-a', workspace })
    assert.equal(other.ok, true, JSON.stringify(other))
    assert.equal(await waitRunning(service, other.runId), 'running')
    const otherRun = service.runsState().runs.find((item) => item.runId === other.runId)
    assert.equal(otherRun.logPath, join(dataDir, 'logs', workspaceIdOf(workspace), 'c-lc-a.log'), '非容器仍走数据目录')
    assert.ok(existsSync(otherRun.logPath), '非容器日志仍写在数据目录')
  })
})

test('容器类目标:run.clear 清掉持有机固定目录里的日志文件', { skip: WSL_ONLY_SKIP }, async () => {
  await withRunner(async ({ service, workspace }) => {
    const started = await service.start({ configId: 'c-ct-a', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.notEqual(await waitRunning(service, started.runId), null)
    const stopped = await service.stop({ runId: started.runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.notEqual(await waitTerminal(service, started.runId), null, '要落到终态')
    const before = service.runsState().runs.find((item) => item.runId === started.runId)
    assert.ok(existsSync(before.logPath), '清理前日志在固定目录')
    const cleared = await service.clear(started.runId)
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    assert.equal(existsSync(before.logPath), false, 'clear 删的是固定目录里的那一份')
    const snapshot = service.runsState()
    assert.equal(snapshot.runs.some((item) => item.runId === started.runId), false, '记录已清理')
  })
})

test('宿主重启回灌:容器类目标的运行记录按当前设置回到固定目录', { skip: WSL_ONLY_SKIP }, async () => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ct-recover-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const upserted = await settingsStore.upsertTargets([{ type: 'wslc', image: 'node:24-alpine', cwd: '/work' }])
  assert.equal(upserted.ok, true, JSON.stringify(upserted))
  const targetId = upserted.targetIds[0]
  const fake = createFakeSubprocess({
    transform: (spec) => {
      if (spec.argv[0] !== 'wslc') return spec
      if (spec.argv[1] === 'run') return { ...spec, argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] }
      return { ...spec, argv: [process.execPath, '-e', 'process.exit(0)'] }
    },
  })
  const loadWorkspace = async () => ({
    ok: true,
    configs: [
      {
        configId: 'c-ct',
        label: '容器任务',
        targetId,
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        options: { cwd: '/work', env: {} },
        order: 0,
        group: null,
        hidden: false,
      },
    ],
    groups: [],
  })
  const deps = {
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace,
    settingsStore,
    timings: () => ({ gracefulMs: 100, forceMs: 500 }),
    containerLogHostDir: HOST_DIR,
  }
  const first = createService(deps)
  try {
    await first.init()
    const started = await first.start({ configId: 'c-ct', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.notEqual(await waitRunning(first, started.runId), null)
    // 模拟宿主重启:shutdown 把 running 落成 stop-unconfirmed-live 并写盘
    await first.shutdown()
    const second = createService(deps)
    try {
      await second.init()
      const runId = second.store.all().find((record) => record.configId === 'c-ct')?.runId
      assert.ok(runId, '回灌后记录仍在')
      const run = second.runsState().runs.find((item) => item.runId === runId)
      assert.equal(run.logPath, join(HOST_DIR, workspaceIdOf(workspace), 'c-ct.log'), '回灌后摘要仍指向持有机固定目录')
    } finally {
      await second.shutdown()
    }
  } finally {
    await delay(30)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    await rm(HOST_DIR, { recursive: true, force: true }).catch(() => {})
  }
})
