import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { localDockerArgs, localDockerInspectName, localDockerPrefix } from './helpers/local-docker.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

async function container(t, { inspectCarrier, terminate } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-launch-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5 }))
  const settingsStore = createSettingsStore({ dataDir: workspace })
  const saved = await settingsStore.upsertTargets([{ type: 'docker-local', image: 'alpine:latest' }])
  assert.equal(saved.ok, true)
  const config = { configId: 'app', label: '项目', targetId: saved.targetIds[0], command: 'serve', args: ['--secret=hidden'], options: { cwd: '/work', env: { PRIVATE: 'hidden' } } }
  const stdout = new PassThrough(), stderr = new PassThrough()
  const done = Promise.withResolvers()
  const finish = exitCode => { stdout.end(); stderr.end(); done.resolve({ exitCode }) }
  const calls = []
  const changes = []
  const service = createService({
    dataDir: workspace, containerLogHostDir: join(workspace, 'logs'), settingsStore,
    loadWorkspace: async () => ({ ok: true, configs: [config], groups: [] }),
    spawnProcess({ argv }) {
      const [command, subcommand] = localDockerArgs(argv)
      if (command === 'image' && subcommand === 'inspect') return { done: Promise.resolve({ exitCode: 0 }) }
      assert.equal(command, 'run')
      calls.push(argv)
      return { stdout, stderr, done: done.promise, terminate: terminate ?? (() => finish(1)) }
    },
    async inspectCarrier(file, args) {
      const name = localDockerInspectName(file, args)
      if (inspectCarrier) return inspectCarrier(file, args)
      throw Object.assign(new Error('absent'), { code: 1, stderr: `No such container: ${name}` })
    },
  })
  await service.init()
  t.after(async () => { finish(0); await service.shutdown() })
  service.events.on('output', (id, chunk) => changes.push({ seq: service.recordOf(id).runSeq, ...chunk }))
  const { runId } = await service.start({ workspace, configId: config.configId })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, localDockerPrefix.length + 1), [...localDockerPrefix, 'run'])
  const ready = () => {
    const token = calls[0].at(-1).match(/DSH_READY_[a-f0-9]{32}/)?.[0]
    assert.ok(token, '目标 shell 发回本次启动信号')
    const signal = `printf '\\036${token}\\037'`
    const alias = calls[0][calls[0].indexOf('-e') + 1]
    assert.match(alias, /^DSH_RD_ENV_\d+$/)
    assert.ok(calls[0].at(-1).startsWith(`export PRIVATE="$${alias}"; unset ${alias}; ${signal}; ${signal} >&2; serve `))
    return Buffer.from(`\x1e${token}\x1f`)
  }
  const record = () => service.runsState().runs[0]
  const text = () => readFile(record().logPath, 'utf8')
  const until = async (event, check) => {
    const signal = AbortSignal.timeout(5000)
    while (!check()) await once(service.events, event, { signal })
  }
  return { service, runId, changes, until, record, text, ready, finish, stdout, stderr }
}

test('镜像拉取实时可见，准备期间保持方块；两路信号分块、错序，首段输出只写入主日志一次', async t => {
  const { service, runId, changes, until, record, text, ready, finish, stdout, stderr } = await container(t)
  assert.equal(record().state, 'starting')
  stderr.write('Pulling layer A\n')
  await until('output', () => changes.some(c => c.text.includes('Pulling')))
  const prep = await service.readLog({ runId })
  assert.equal(prep.runSeq, 1)
  assert.deepEqual(prep.lines.map(line => line.text.trim()), ['准备 Docker 中：alpine:latest', 'Pulling layer A'])
  const mark = ready()
  stdout.write(mark.subarray(0, 3))
  stdout.write(Buffer.concat([mark.subarray(3), Buffer.from('first output\n')]))
  stderr.write(Buffer.concat([Buffer.from('Extracted\n'), mark.subarray(0, -1)]))
  await until('output', () => changes.some(c => c.text.includes('Extracted')))
  assert.equal(record().state, 'starting')
  assert.doesNotMatch(await text(), /first output|DSH_READY|hidden/)
  stderr.write(Buffer.concat([mark.subarray(-1), Buffer.from('first error\n')]))
  await until('output', () => changes.filter(c => c.seq === 2).length === 2)
  assert.equal(record().state, 'running')
  assert.equal(changes.find(c => c.seq === 2).byteStart, 0)
  assert.deepEqual((await text()).trim().split('\n').sort(), ['first error', 'first output'])
  const old = await service.readLog({ runId, afterByte: 0, runSeq: prep.runSeq })
  assert.deepEqual(old, { ok: false, code: 'log/invalid-cursor', runSeq: 2 })
  finish(0)
  await until('record-changed', () => record().state === 'exited')
  assert.equal(record().runSeq, 2)
})

test('目标启动后即使没有任何主输出也清空准备日志；失败时保留诊断', async t => {
  const { record, ready, stdout, stderr, text, until, finish } = await container(t)
  stderr.write('image loaded\n')
  stderr.write(ready())
  stdout.write(ready())
  await until('record-changed', () => record().state === 'running' && record().runSeq === 2)
  assert.equal(await text(), '')
  stderr.write('application failed\n')
  finish(1)
  await until('record-changed', () => record().state === 'failed-exit')
  assert.equal(await text(), 'application failed\n')
})

test('镜像拉取失败时不换代，不用连接或退出提示替换引擎错误', async t => {
  const { until, finish, stderr, text, record } = await container(t)
  stderr.write('pull access denied\n')
  finish(125)
  await until('record-changed', () => record().state === 'failed-exit')
  assert.equal(record().runSeq, 1)
  assert.equal(await text(), '准备 Docker 中：alpine:latest\npull access denied\n')
})

test('仅一路收到信号，另一路失联：未确认状态与准备诊断并存，输出不被阻塞', async t => {
  const { service, stdout, stderr, ready, finish, until, text, record } = await container(t, {
    inspectCarrier: async () => { throw new Error('unreachable') },
  })
  stdout.write(Buffer.concat([ready(), Buffer.from('last output\n')]))
  stderr.write('cannot connect\n')
  finish(125)
  await until('record-changed', () => record().state === 'stop-unconfirmed-live')
  assert.equal(record().runSeq, 1)
  assert.match(record().history, /无法连接目标/)
  await service.probeWorkspace(record().workspace)
  await service.probeWorkspace(record().workspace)
  assert.equal(record().history.match(/无法连接目标/g).length, 1)
  assert.equal(await text(), '准备 Docker 中：alpine:latest\ncannot connect\nlast output\n')
})

test('拉取时停止：迟到的启动信号不能切代或恢复运行状态', async t => {
  const signal = Promise.withResolvers()
  const { service, runId, stdout, stderr, ready, finish, text, record } = await container(t, { terminate: () => signal.resolve() })
  const stopping = service.stop({ runId })
  await signal.promise
  assert.equal(record().state, 'stopping')
  stdout.write(ready())
  stderr.write(ready())
  stderr.write('cancelled\n')
  finish(1)
  await stopping
  assert.equal(record().runSeq, 1)
  assert.equal(await text(), '准备 Docker 中：alpine:latest\ncancelled\n')
})

test('二次截断失败时保留准备内容，日志位置不中断，主命令继续运行', async t => {
  const { service, runId, stdout, stderr, ready, until, changes, record, text } = await container(t)
  service.processes.writerOf(runId).truncate = async () => { throw new Error('permission denied') }
  stdout.write(ready())
  stderr.write(ready())
  stdout.write('running\n')
  await until('output', () => changes.some(c => c.text.includes('running')))
  assert.equal(record().runSeq, 1)
  assert.equal(record().state, 'running')
  assert.equal(await text(), '准备 Docker 中：alpine:latest\n\n未能清空准备日志，主命令输出将继续追加。\nrunning\n')
  assert.ok(changes.some(c => c.seq === 1 && c.text.includes('未能清空准备日志')))
})

test('目标重定向两路输出到同一管道时，两个回执跨块也必须及时释放主输出', async t => {
  const { stdout, ready, changes, until, record, text } = await container(t)
  const mark = ready()
  stdout.write(mark)
  stdout.write(mark.subarray(0, 15))
  stdout.write(Buffer.concat([mark.subarray(15), Buffer.from('joined\n')]))
  await until('output', () => changes.some(c => c.text.includes('joined')))
  assert.equal(record().state, 'running')
  assert.equal(await text(), 'joined\n')
})

test('回执合流时，另一条管道中已被背压的拉取块排完再切代，迟到的引擎信息不进主日志', async t => {
  const { service, runId, stdout, stderr, ready, changes, text, until, record, finish } = await container(t)
  const writer = service.processes.writerOf(runId)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const write = writer.write
  writer.write = async bytes => {
    if (bytes.toString() === 'Pulling A\n') { entered.resolve(); await release.promise }
    return write(bytes)
  }
  stderr.write('Pulling A\n')
  await entered.promise
  stderr.write('Pulling B\n')
  stdout.write(Buffer.concat([ready(), ready(), Buffer.from('main\n')]))
  await new Promise(resolve => setImmediate(resolve))
  release.resolve()
  await until('output', () => changes.some(c => c.text === 'main\n'))
  stderr.write('engine diagnostic\n')
  finish(0)
  await until('record-changed', () => record().state === 'exited')
  assert.deepEqual(changes.map(c => [c.seq, c.text]), [[1, '准备 Docker 中：alpine:latest\n'], [1, 'Pulling A\n'], [1, 'Pulling B\n'], [2, 'main\n']])
  assert.equal(await text(), 'main\n')
})

for (const endEarly of [false, true]) test(`回执后出现相似前缀，管道${endEarly ? '提前结束' : '保持打开'}也要即时写进主日志`, async t => {
  const { stdout, stderr, ready, changes, text, until } = await container(t)
  stdout.write(Buffer.concat([ready(), Buffer.from('\x1eDSH')]))
  if (endEarly) stdout.end()
  await new Promise(resolve => setImmediate(resolve))
  stderr.write(ready())
  await until('output', () => changes.some(c => c.seq === 2 && c.text === '\x1eDSH'))
  assert.equal(await text(), '\x1eDSH')
})

test('启动回执传到一半即断线，不输出内部标识，也不吞普通的控制字节', async t => {
  const { stderr, stdout, ready, finish, until, record, text } = await container(t)
  stderr.write('failed\x1e')
  stdout.write(ready().subarray(0, 19))
  finish(1)
  await until('record-changed', () => record().state === 'failed-exit')
  assert.equal(await text(), '准备 Docker 中：alpine:latest\nfailed\x1e')
})

test('截断进行中收到停止，停止仍追踪原实例直到退出，不把日志换代误作重新启动', async t => {
  const check = Promise.withResolvers(), signal = Promise.withResolvers()
  const { service, runId, stdout, stderr, ready, until, record, finish } = await container(t, {
    terminate: () => signal.resolve(),
    inspectCarrier: async (_, args) => {
      await check.promise
      throw Object.assign(new Error('absent'), { code: 1, stderr: `No such container: ${args.at(-1)}` })
    },
  })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const writer = service.processes.writerOf(runId)
  const truncate = writer.truncate
  writer.truncate = async () => { entered.resolve(); await release.promise; return truncate() }
  stdout.write(ready())
  stderr.write(ready())
  await entered.promise
  const stopping = service.stop({ runId })
  release.resolve()
  await until('record-changed', () => record().runSeq === 2)
  check.resolve()
  await signal.promise
  assert.equal(record().state, 'stopping')
  finish(1)
  assert.equal((await stopping).outcome, 'stopped')
})

test('打开日志与就绪切换并发时，不把新文件当旧代返回', async t => {
  const { service, runId, stdout, stderr, ready, record } = await container(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const writer = service.processes.writerOf(runId)
  const truncate = writer.truncate
  writer.truncate = async () => { entered.resolve(); await release.promise; return truncate() }
  stdout.write(ready())
  stderr.write(ready())
  await entered.promise
  const stale = service.readLog({ runId, afterByte: 0, runSeq: 1 })
  const fresh = service.readLog({ runId })
  release.resolve()
  assert.deepEqual(await stale, { ok: false, code: 'log/invalid-cursor', runSeq: 2 })
  const page = await fresh
  assert.equal(page.runSeq, 2)
  assert.equal(page.totalBytes, 0)
  assert.equal(record().state, 'running')
})
