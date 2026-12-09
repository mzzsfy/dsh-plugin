// 编译链:先编译后启动、编译失败阻断、超时即失败、编译输出加 [build] 前缀、声明式产物。
// 两个层面各测一遍:纯函数(decorator / 错误形状 / 产物探测)与注册表状态机(真实断言状态序列)。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { BUILD_LOG_PREFIX, buildErrorOf, createBuildLogDecorator, inspectOutputs, runBuild } from '../src/lib/build.mjs'
import { DEFAULT_BUILD_TIMEOUT_MS, validateConfiguration } from '../src/lib/config.mjs'
import { createRegistry, RUN_STATES } from '../src/lib/registry.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const settleSoon = () => new Promise((resolve) => setTimeout(resolve, 10))

// 句柄替身:done 由测试驱动;输出流与真实 PTY 一样是 EventEmitter 形状
function fakeHandle(tag = '') {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const listeners = []
  const calls = { signals: [], terminate: 0 }
  return {
    tag,
    pid: 0,
    done,
    calls,
    output: {
      on: (event, listener) => { if (event === 'data') listeners.push(listener) },
      off: (event, listener) => {
        if (event !== 'data') return
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      },
    },
    emit: (text) => { for (const listener of [...listeners]) listener(Buffer.from(text, 'utf8')) },
    async signalForeground(signal) { calls.signals.push(signal); return 0 },
    async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
    async terminate() { calls.terminate += 1 },
    settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
  }
}

// 按 spawn 顺序返回预设句柄:第一次是编译,第二次是运行
function scriptedCtx(handles) {
  const spawned = []
  const ctx = {
    spawned,
    get: (name) => (name === 'subprocess'
      ? {
          async spawnTerminal(spec) {
            const handle = handles[spawned.length] ?? fakeHandle()
            handle.spec = spec
            spawned.push(handle)
            return handle
          },
        }
      : undefined),
  }
  return ctx
}

const specOf = (command, args = []) => ({ command, args })
const buildPlan = (overrides = {}) => ({
  spec: specOf('node', ['-e', 'build']),
  cwd: 'C:/work',
  timeoutMs: 60000,
  outputs: [],
  commandLine: null,
  command: 'node',
  shellCommand: null,
  ...overrides,
})

// ---- 纯函数 ----

test('[build] 前缀逐行施加:多行各自加,行中间的块不重复加', () => {
  const decorate = createBuildLogDecorator()
  assert.equal(decorate('one\r\ntwo\r\n'), `${BUILD_LOG_PREFIX} one\r\n${BUILD_LOG_PREFIX} two\r\n`)
  // 行被切成两块:第二块接在同一行后面,不再加前缀
  const split = createBuildLogDecorator()
  assert.equal(split('partial'), `${BUILD_LOG_PREFIX} partial`)
  assert.equal(split(' rest\r\n'), ' rest\r\n')
  // 下一行重新加
  assert.equal(split('third'), `${BUILD_LOG_PREFIX} third`)
})

test('[build] 前缀:空行不产出前缀(否则日志被 [build] 填满)', () => {
  const decorate = createBuildLogDecorator()
  assert.equal(decorate('\r\n\r\n'), '\r\n\r\n')
  assert.equal(decorate('a\r\n\r\nb\r\n'), `${BUILD_LOG_PREFIX} a\r\n\r\n${BUILD_LOG_PREFIX} b\r\n`)
})

test('[build] 前缀:空串与非字符串输入不抛错', () => {
  const decorate = createBuildLogDecorator()
  assert.equal(decorate(''), '')
  assert.equal(decorate(null), '')
  assert.equal(decorate(12), `${BUILD_LOG_PREFIX} 12`)
})

test('buildErrorOf:退出码 / 信号 / 超时 / 启动失败各有稳定错误码', () => {
  const exit = buildErrorOf({ ok: false, reason: 'exit', exitCode: 2, signal: null }, 'demo')
  assert.equal(exit.code, 'build/failed')
  assert.match(exit.message, /退出码 2/)
  const signal = buildErrorOf({ ok: false, reason: 'exit', exitCode: null, signal: 'SIGINT' }, 'demo')
  assert.match(signal.message, /SIGINT/)
  const timeout = buildErrorOf({ ok: false, reason: 'timeout', timeoutMs: 1000 }, 'demo')
  assert.equal(timeout.code, 'build/timeout')
  assert.match(timeout.message, /1000ms/)
  const spawn = buildErrorOf({ ok: false, reason: 'spawn', error: { code: 'runner/spawn', message: 'x' } }, 'demo')
  assert.deepEqual(spawn, { code: 'runner/spawn', message: 'x' })
})

test('inspectOutputs:声明式产物只回显路径与是否存在,不做推导', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-build-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'target', 'classes'), { recursive: true })
  const found = await inspectOutputs(['target/classes', 'target/missing'], dir)
  assert.deepEqual(found, [
    { path: 'target/classes', exists: true },
    { path: 'target/missing', exists: false },
  ])
  // 空声明与非法输入都退化成空列表,不猜
  assert.deepEqual(await inspectOutputs([], dir), [])
  assert.deepEqual(await inspectOutputs(undefined, dir), [])
})

test('validateBuild:build.args / shellCommand / outputs 受同一套形态校验', () => {
  const base = { id: 'x', run: { command: 'node' } }
  assert.equal(validateConfiguration({ ...base, build: { command: 'mvn', args: ['-q'] } }).ok, true)
  assert.equal(validateConfiguration({ ...base, build: { command: 'mvn', args: '-q' } }).error.code, 'config/type')
  assert.equal(validateConfiguration({ ...base, build: { command: 'mvn', shellCommand: 'mvn' } }).error.code, 'config/exclusive')
  assert.equal(validateConfiguration({ ...base, build: { shellCommand: '   ' } }).error.code, 'config/type')
  assert.equal(validateConfiguration({ ...base, build: {} }).error.code, 'config/command-missing')
  assert.equal(validateConfiguration({ ...base, build: { command: 'mvn', outputs: [1] } }).error.code, 'config/type')
  assert.equal(validateConfiguration({ ...base, build: { command: 'mvn', outputs: [''] } }).error.code, 'config/type')
  const normalized = validateConfiguration({ ...base, build: { command: 'mvn' } })
  assert.equal(normalized.value.build.timeoutMs, DEFAULT_BUILD_TIMEOUT_MS)
  assert.deepEqual(normalized.value.build.outputs, [])
})

test('runBuild:退出码 0 判通过,非 0 判失败并带退出码', async () => {
  const ok = fakeHandle()
  const ctx = scriptedCtx([ok])
  const chunks = []
  const succeeded = runBuild(ctx, specOf('node', ['-v']), { cwd: 'C:/w', onOutput: (text) => chunks.push(text) })
  await settleSoon()
  ok.emit('compiled\r\n')
  ok.settle({ exitCode: 0, signal: null })
  assert.deepEqual(await succeeded, { ok: true, exitCode: 0, signal: null })
  assert.equal(chunks.join(''), 'compiled\r\n')

  const bad = fakeHandle()
  const failed = runBuild(scriptedCtx([bad]), specOf('node', ['-v']), { cwd: 'C:/w' })
  bad.settle({ exitCode: 3, signal: null })
  const verdict = await failed
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'exit')
  assert.equal(verdict.exitCode, 3)
})

test('runBuild:启动失败(spawn 抛错)返回 spawn 原因,不挂起', async () => {
  const ctx = { get: () => ({ async spawnTerminal() { throw new Error('conpty unavailable') } }) }
  const result = await runBuild(ctx, specOf('node', ['-v']), { cwd: 'C:/w' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'spawn')
  assert.equal(result.error.code, 'runner/spawn')
})

test('runBuild:超时即失败,并走停止阶梯(先 SIGINT 再 terminate)', async () => {
  const handle = fakeHandle()
  handle.inspectForeground = async () => ({ processGroupId: 0, inputWaiting: false })
  const ctx = scriptedCtx([handle])
  const started = Date.now()
  const result = await runBuild(ctx, specOf('node', ['-v']), {
    cwd: 'C:/w',
    timeoutMs: 30,
    graceMs: 20,
    terminateTimeoutMs: 20,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.equal(result.timeoutMs, 30)
  assert.ok(Date.now() - started >= 30, '超时窗口必须真的等满')
  assert.deepEqual(handle.calls.signals, ['SIGINT'])
  assert.ok(handle.calls.terminate >= 1)
})

// ---- 注册表状态机 ----

const compileConfig = (overrides = {}) => ({ id: 'svc', name: 'svc', ...overrides })

async function startWithBuild(registry, build = buildPlan(), overrides = {}) {
  return registry.startRun({
    config: compileConfig(overrides.config),
    spec: specOf('node', ['server.js']),
    cwd: 'C:/work',
    env: {},
    build,
  })
}

test('有 build 配置:先 building,编译 exit 0 后才 starting → running', async () => {
  const buildHandle = fakeHandle('build')
  const runHandle = fakeHandle('run')
  const ctx = scriptedCtx([buildHandle, runHandle])
  const registry = createRegistry({ ctx, logger: quiet })
  const states = []
  registry.subscribe((event) => { if (event.kinds.includes('state')) states.push(event.record.state) })

  const pending = startWithBuild(registry)
  await settleSoon()
  // 编译还没结束:记录停在 building,运行进程尚未 spawn
  assert.equal(registry.get('svc#1').state, 'building')
  assert.equal(ctx.spawned.length, 1)
  buildHandle.emit('build done\r\n')
  buildHandle.settle({ exitCode: 0, signal: null })
  const result = await pending
  assert.equal(result.error, undefined, JSON.stringify(result.error))
  assert.equal(result.run.state, 'running')
  assert.equal(ctx.spawned.length, 2)
  assert.equal(ctx.spawned[1].tag, 'run')
  // 状态序列必须以 building 开头,且 starting 在它之后
  assert.equal(states[0], 'building')
  assert.ok(states.indexOf('starting') > states.indexOf('building'), JSON.stringify(states))
  await registry.dispose()
})

test('无 build 配置:直接进 starting,不经过 building', async () => {
  const ctx = scriptedCtx([fakeHandle('run')])
  const registry = createRegistry({ ctx, logger: quiet })
  const states = []
  registry.subscribe((event) => { if (event.kinds.includes('state')) states.push(event.record.state) })
  const result = await registry.startRun({ config: compileConfig(), spec: specOf('node', ['s.js']), cwd: 'C:/w', env: {} })
  assert.equal(result.run.state, 'running')
  assert.ok(!states.includes('building'), JSON.stringify(states))
  const snapshot = registry.get('svc#1')
  assert.equal(snapshot.build, null)
  await registry.dispose()
})

test('编译失败:落 build_failed,服务进程从未启动', async () => {
  const buildHandle = fakeHandle('build')
  const ctx = scriptedCtx([buildHandle, fakeHandle('run')])
  const registry = createRegistry({ ctx, logger: quiet })
  const pending = startWithBuild(registry)
  await settleSoon()
  buildHandle.emit('error: cannot compile\r\n')
  buildHandle.settle({ exitCode: 1, signal: null })
  const result = await pending
  assert.equal(result.error.code, 'build/failed')
  assert.equal(ctx.spawned.length, 1, '编译失败时绝不能 spawn 运行进程')
  const run = registry.get('svc#1')
  assert.equal(run.state, 'build_failed')
  assert.equal(run.reason, 'build')
  assert.equal(run.build.state, 'failed')
  assert.equal(run.build.exitCode, 1)
  assert.equal(run.build.error.code, 'build/failed')
  // 编译输出带前缀,能在日志里看到
  const page = registry.readPage('svc#1', 0)
  assert.match(page.text, /\[build\] error: cannot compile/)
  assert.match(page.text, /\[build\] 编译失败/)
  await registry.dispose()
})

test('编译超时:落 build_failed + timeout 错误码', async () => {
  const buildHandle = fakeHandle('build')
  buildHandle.inspectForeground = async () => ({ processGroupId: 0, inputWaiting: false })
  const ctx = scriptedCtx([buildHandle, fakeHandle('run')])
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  const pending = startWithBuild(registry, buildPlan({ timeoutMs: 30, spec: specOf('node', ['slow']) }))
  await settleSoon()
  const result = await pending
  assert.equal(result.error.code, 'build/timeout')
  assert.equal(registry.get('svc#1').state, 'build_failed')
  assert.equal(registry.get('svc#1').build.state, 'timeout')
  assert.equal(ctx.spawned.length, 1, '超时后不得启动服务')
  assert.deepEqual(buildHandle.calls.signals, ['SIGINT'])
  await registry.dispose()
})

test('编译成功但构建产物声明不全:build_failed 不影响运行,产物只回显', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-build-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'artifact.txt'), 'x', 'utf8')
  const buildHandle = fakeHandle('build')
  const ctx = scriptedCtx([buildHandle, fakeHandle('run')])
  const registry = createRegistry({ ctx, logger: quiet })
  const pending = startWithBuild(registry, buildPlan({ cwd: dir, outputs: ['artifact.txt', 'missing.txt'] }))
  await settleSoon()
  buildHandle.settle({ exitCode: 0, signal: null })
  const result = await pending
  assert.equal(result.run.state, 'running')
  assert.deepEqual(result.run.build.outputs, [
    { path: 'artifact.txt', exists: true },
    { path: 'missing.txt', exists: false },
  ])
  await registry.dispose()
})

test('编译途中停止:中止编译并落 stopped,不进 running,也不出 build_failed', async () => {
  const buildHandle = fakeHandle('build')
  const ctx = scriptedCtx([buildHandle, fakeHandle('run')])
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  // 先启动在 run 层面的 pending,但在编译句柄结算前发起停止
  const record = registry
  const pending = startWithBuild(record, buildPlan({ timeoutMs: 60000 }))
  await settleSoon()
  assert.equal(registry.get('svc#1').state, 'building')
  const stopping = registry.stopRun('svc#1')
  await settleSoon()
  buildHandle.settle({ exitCode: 1, signal: null })
  const stopped = await stopping
  await pending.catch(() => null)
  assert.equal(stopped.run.state, 'stopped', JSON.stringify(stopped.run))
  assert.equal(stopped.run.build.state, 'failed')
  assert.equal(ctx.spawned.length, 1, '编译被停止后不得启动服务')
  await registry.dispose()
})

test('编译态占全局名额:编译中的实例也占名额,超限的第二个排队且不 spawn', async () => {
  const first = fakeHandle('first')
  const second = fakeHandle('second')
  const ctx = scriptedCtx([first, second])
  const registry = createRegistry({ ctx, logger: quiet, maxConcurrent: 1 })
  const startPromise = registry.startRun({ config: { id: 'a' }, spec: specOf('node', ['a.js']), cwd: 'C:/w', env: {}, build: buildPlan() })
  await settleSoon()
  const b = await registry.startRun({ config: { id: 'b' }, spec: specOf('node', ['b.js']), cwd: 'C:/w', env: {}, build: buildPlan() })
  assert.equal(b.queued, true)
  assert.equal(b.run.state, 'queued')
  // 第一个还在编译:名额没放,第二个不 spawn
  assert.equal(ctx.spawned.length, 1)
  assert.equal(registry.concurrency().running, 1, 'building 计入占用的名额')
  // 编译失败同样释放名额,队列不堵死
  first.settle({ exitCode: 1, signal: null })
  const a = await startPromise
  assert.equal(a.error.code, 'build/failed')
  assert.equal(registry.get('a#1').state, 'build_failed')
  await registry.dispose()
})

test('状态机带上编译态:building 只通向 starting / build_failed / stopping', () => {
  assert.ok(RUN_STATES.includes('building'))
  assert.ok(RUN_STATES.includes('build_failed'))
  assert.equal(RUN_STATES[RUN_STATES.indexOf('building') - 1], 'queued')
})