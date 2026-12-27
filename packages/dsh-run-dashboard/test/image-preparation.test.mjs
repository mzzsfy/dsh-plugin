import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { localDockerArgs, localDockerInspectName, localDockerPrefix } from './helpers/local-docker.mjs'
import { prepareImage } from '../src/lib/prepare.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

async function setup(t, { image = 'alpine', cached = false, missing = false, offline = false, hooks = [], lookup, agent = false, onHeading, inspectError, shared = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-pull-'))
  const settingsStore = createSettingsStore({ dataDir: workspace })
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker-local', image }])
  const config = { configId: 'alpine', label: '容器', command: 'serve', hooks, targetId: targetIds[0], options: { cwd: '/work' } }
  const calls = [], events = []
  const service = createService({
    dataDir: workspace, settingsStore, containerLogHostDir: join(workspace, 'log'),
    loadWorkspace: async () => ({ ok: true, configs: [config], groups: [] }),
    resolveExecutable: lookup ?? (async file => { if (missing) throw Object.assign(new Error(file), { code: 'ENOENT' }) }),
    async inspectCarrier(file, args) {
      localDockerInspectName(file, args)
      throw new Error('不应把镜像检查失败当成容器退出')
    },
    spawnProcess({ argv }) {
      const [command, subcommand] = localDockerArgs(argv)
      if (command === 'image') assert.ok(['inspect', 'pull'].includes(subcommand))
      else assert.equal(command, 'run')
      const stdout = new PassThrough(), stderr = new PassThrough(), done = Promise.withResolvers()
      const finish = code => { stdout.end(); stderr.end(); done.resolve({ exitCode: code }) }
      const action = command === 'image' ? subcommand : command
      const call = { argv, action, stdout, stderr, finish }
      calls.push(call)
      if (action === 'inspect') {
        if (inspectError) stderr.write(inspectError)
        else if (offline) stderr.write('Cannot connect to the Docker daemon\n')
        else if (!cached) stderr.write('Error response from daemon: No such image: alpine:latest\n')
        else stdout.write('not-for-logs\n')
        finish(offline || !cached ? 1 : 0)
      }
      if (action === 'pull') { stdout.write('Pulling fs layer\n'); stderr.write('Downloading 3 MB\n') }
      if (action === 'run' && argv.at(-1).includes('pre-compile')) { stdout.write('compiled\n'); finish(0) }
      return { stdout, stderr, done: done.promise, terminate: () => {
        if (call.onStop) call.onStop()
        call.stopped = true
        finish(1)
      } }
    },
  })
  await service.init()
  t.after(async () => {
    for (const call of calls) call.finish(0)
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  service.events.on('output', (_, chunk) => events.push(chunk.text))
  if (onHeading) service.events.on('output', (runId, chunk) => {
    if (chunk.text.includes('准备 Docker 中')) onHeading(service, runId)
  })
  if (shared) {
    await mkdir(join(workspace, 'api'))
    config.options.cwd = 'api'
    const request = { workspace, targetId: config.targetId, configId: config.configId }
    const { plan } = await service.projectMapping({ ...request, action: 'preview' })
    assert.ok((await service.projectMapping({ ...request, action: 'confirm', revision: plan.revision })).ok)
  }
  const started = agent
    ? await service.runAction('start', { configId: config.configId }, { workspace, workspaceScoped: true, waitForLaunch: false })
    : await service.start({ configId: config.configId, workspace, waitForLaunch: false })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { runId } = started
  const snapshot = () => service.runsState().runs[0]
  const text = () => readFile(snapshot().logPath, 'utf8')
  const wait = check => t.waitFor(() => assert.ok(check()), { timeout: 4000 })
  if (!lookup) await wait(() => calls.some(c => c.action !== 'inspect') || snapshot()?.state.startsWith('failed'))
  return { service, workspace, runId, snapshot, calls, events, wait, text }
}

test('镜像下载期间共享项目被替换为链接，拒绝将新目录挂进容器', async t => {
  const { workspace, snapshot, calls, wait } = await setup(t, { shared: true })
  const api = join(workspace, 'api'), moved = join(workspace, 'old')
  assert.equal(calls.at(-1).action, 'pull')
  await rename(api, moved)
  await symlink(moved, api, process.platform === 'win32' ? 'junction' : 'dir')
  calls.at(-1).finish(0)
  await wait(() => snapshot().state.startsWith('failed') || calls.at(-1).action === 'run')
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'pull'])
})

test('缺镜像先拉取，刷新期间两路进度仍可见，直到主命令回执才换代', async t => {
  const { service, workspace, runId, snapshot, calls, events, wait, text } = await setup(t)
  assert.deepEqual(calls.map(c => c.argv), [
    [...localDockerPrefix, 'image', 'inspect', 'alpine'],
    [...localDockerPrefix, 'image', 'pull', 'alpine'],
  ])
  await wait(() => events.join('').includes('Downloading 3 MB'))
  for (let i = 0; i < 2; i++) {
    await service.probeWorkspace(workspace)
    assert.equal(snapshot().state, 'starting')
    assert.equal(snapshot().runSeq, 1)
    assert.equal(snapshot().history, null)
    const log = (await service.readLog({ runId })).lines.map(line => line.text).join('\n')
    assert.match(log, /^准备 Docker 中：alpine\n正在拉取镜像：alpine\n/)
    assert.match(log, /Pulling fs layer/)
    assert.match(log, /Downloading 3 MB/)
  }
  calls[1].finish(0)
  await wait(() => calls.at(-1).action === 'run')
  const main = calls.at(-1)
  assert.equal(snapshot().state, 'starting')
  assert.match(await text(), /镜像拉取完成：alpine\n$/)
  const token = main.argv.at(-1).match(/DSH_READY_[a-f0-9]{32}/)[0]
  main.stdout.write(`\x1e${token}\x1fOK\n`)
  main.stderr.write(`\x1e${token}\x1f`)
  await wait(() => events.at(-1) === 'OK\n')
  assert.equal(snapshot().state, 'running')
  assert.equal(snapshot().runSeq, 2)
  assert.equal(await text(), 'OK\n')
})

test('拉取失败保留镜像进度和错误，不创建容器或触发停止未确认', async t => {
  const { service, workspace, snapshot, calls, wait, text } = await setup(t)
  assert.equal(calls.at(-1).action, 'pull')
  calls.at(-1).stderr.write('denied: access forbidden\n')
  calls.at(-1).finish(1)
  await wait(() => snapshot().state === 'failed-beforeRun')
  await service.probeWorkspace(workspace)
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'pull'])
  assert.match(await text(), /Downloading 3 MB[\s\S]*denied: access forbidden/)
  assert.equal(snapshot().history, null)
})

test('在前置任务拉取镜像时停止，不会执行任务或运行主命令', async t => {
  const { service, runId, calls, text, wait, events } = await setup(t, { hooks: [{ kind: 'script', command: 'pre-compile' }] })
  assert.equal(calls.at(-1).action, 'pull')
  await wait(() => events.join('').includes('Downloading'))
  assert.match(await text(), /^执行前置步骤 1\/1：脚本 容器\n准备 Docker 中：alpine\n正在拉取镜像：alpine/)
  assert.equal((await service.stop({ runId })).outcome, 'cancelled')
  assert.equal(calls[1].stopped, true)
  assert.equal(service.recordOf(runId), null)
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'pull'])
})

test('镜像下载取消时终止被拒，重试仍控制原下载进程', async t => {
  const {service, runId, calls, wait, snapshot} = await setup(t)
  const pull = calls.find(call => call.action === 'pull')
  let signals = 0
  pull.onStop = () => { if (++signals === 1) throw new Error('暂时不可用') }
  assert.equal((await service.stop({runId})).outcome,'stopUnconfirmedLive')
  await wait(() => service.queue.isIdle())
  assert.equal(snapshot().state, 'stop-unconfirmed-live')
  await service.stop({runId, force:true})
  assert.equal(signals, 2)
  await wait(() => snapshot().state !== 'stop-unconfirmed-live')
  assert.equal(calls.some(c => c.action === 'run'), false)
})

test('镜像已缓存，不拉取也不把 inspect 内容写进用户日志', async t => {
  const { calls, text } = await setup(t, { cached: true })
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'run'])
  assert.equal(await text(), '准备 Docker 中：alpine\n')
})

test('本机找不到 Docker 时直接提示命令缺失，不创建容器', async t => {
  const { calls, text, snapshot } = await setup(t, { missing: true })
  assert.equal(snapshot().state, 'failed-beforeRun')
  assert.match(await text(), /找不到.*docker/i)
  assert.equal(calls.length, 0)
})

test('Docker 引擎离线时显示原始错误，不误报镜像缺失或创建容器', async t => {
  const { calls, text, snapshot } = await setup(t, { offline: true })
  assert.equal(snapshot().state, 'failed-beforeRun')
  assert.match(await text(), /Cannot connect to the Docker daemon/)
  assert.deepEqual(calls.map(c => c.action), ['inspect'])
})

test('工具受理立刻返回，主命令的镜像拉取仍可读日志和取消', { timeout: 6000 }, async t => {
  const { service, runId, workspace, calls, wait, events } = await setup(t, { agent: true })
  await wait(() => events.join('').includes('Downloading'))
  const context = { workspace, workspaceScoped: true }
  const log = await service.runAction('log', { runId }, context)
  assert.ok(log.lines.some(line => line.text.includes('Downloading')))
  assert.equal((await service.runAction('stop', { runId }, context)).outcome, 'cancelled')
  assert.equal(calls[1].stopped, true)
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'pull'])
})

test('停止卡住的引擎定位会中止查询，下一次启动可以取得准备名额', async t => {
  const queries = []
  const { service, runId, workspace, calls, wait } = await setup(t, { cached: true, lookup: async (command, env, signal) => {
    queries.push({ command, env, signal })
    if (queries.length === 1) return new Promise(() => {})
  } })
  await wait(() => queries.length === 1)
  await service.stop({ runId })
  assert.equal(queries[0].signal.aborted, true)
  assert.equal(queries[0].command, 'docker')
  assert.ok(queries[0].env)
  assert.equal(calls.length, 0)
  const restart = await service.start({ configId: 'alpine', workspace, waitForLaunch: false })
  assert.equal(restart.ok, true)
  assert.notEqual(restart.runId, runId)
  await wait(() => calls.at(-1)?.action === 'run')
  assert.equal(queries.length, 2)
})

test('环境标题刚写完就停止：普通启动和前置步骤均不再查询引擎', async t => {
  for (const hooks of [[], [{ kind: 'script', command: 'pre-compile' }]]) {
    let stopped, lookups = 0
    const { calls, wait } = await setup(t, { hooks,
      onHeading: (service, runId) => { stopped = service.stop({ runId }) },
      lookup: async () => { lookups++ },
    })
    await wait(() => stopped)
    assert.equal((await stopped).outcome, 'cancelled')
    assert.equal(lookups, 0)
    assert.equal(calls.length, 0)
  }
})

test('检查返回其他资源缺失不能认作镜像未缓存', async t => {
  for (const image of ['alpine', 'image', 'store']) {
    const { calls, snapshot, text } = await setup(t, { image, inspectError: 'Error: image store not found\n' })
    assert.equal(snapshot().state, 'failed-beforeRun')
    assert.match(await text(), /image store not found/)
    assert.deepEqual(calls.map(c => c.action), ['inspect'])
  }
})

test('构建步骤的超时也约束它的镜像拉取，下载超时不运行构建', async t => {
  const { calls, snapshot, text, wait } = await setup(t, { hooks: [{ kind: 'build', command: 'compile', timeoutMs: 650 }] })
  await wait(() => snapshot().state === 'failed-build')
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'pull'])
  assert.equal(calls[1].stopped, true)
  assert.match(await text(), /拉取镜像失败.*超/)
})

for (const [image, diagnostic, missing] of [
  ['alpine', '错误: 找不到映像 alpine', true],
  ['alpine', "未找到映像 'alpine'。", true],
  ['alpine', "未找到映像 'alpine'.", true],
  ['alpine', "未找到映像 'alpine-dev'。", false],
  ['alpine:latest.', '错误: 找不到映像 alpine:latest.', true],
  ['alpine', '错误: 找不到映像 alpine:latest.', false],
]) {
  test(`WSLC ${image} ${missing ? '原引擎拉取' : '保留错误不拉取'}：${diagnostic}`, async () => {
    const calls = [], log = []
    const prepared = prepareImage({
      target: { type: 'wslc', image }, container: { env: { TEST: 'same-engine' } },
      heading: line => log.push(line),
      spawnProcess({ argv, env }) {
        calls.push(argv)
        assert.equal(env.TEST, 'same-engine')
        const stderr = new PassThrough()
        const inspect = argv[2] === 'inspect'
        stderr.end(inspect ? `${diagnostic}\r\n` : '')
        return { stderr, done: Promise.resolve({ exitCode: inspect ? 1 : 0 }) }
      },
    })
    if (missing) {
      await prepared
      assert.deepEqual(calls, [['wslc', 'image', 'inspect', image], ['wslc', 'image', 'pull', image]])
      assert.deepEqual(log, [`正在拉取镜像：${image}`, `镜像拉取完成：${image}`])
    } else {
      await assert.rejects(prepared, { message: `检查镜像失败：${diagnostic}` })
      assert.deepEqual(calls, [['wslc', 'image', 'inspect', image]])
      assert.deepEqual(log, [`检查镜像失败：${diagnostic}`])
    }
  })
}
