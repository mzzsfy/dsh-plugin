// before-run.test.mjs:启动前任务(IDEA Before launch tasks)的语义。
// 四条行为各自独立钉住:
//   1. 顺序:启动前任务在编译之前串行执行,全部通过才进 starting;
//   2. 阻断:失败且未声明 continueOnError → build_failed(segment=beforeRun),服务进程从未启动;
//   3. 放行:声明了 continueOnError 的失败不阻断,后续任务与编译照跑,失败事实仍记在快照里;
//   4. 中止:准备途中停止 → 按停止语义落 stopped,不出 build_failed。
// 假 PTY 只做一件事:按命令文本决定退出码,并回显一行输出(日志段靠它断言)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validateConfiguration, DEFAULT_BEFORE_RUN_TIMEOUT_MS } from '../src/lib/config.mjs'
import { BEFORE_RUN_LOG_PREFIX } from '../src/lib/build.mjs'
import { createRegistry } from '../src/lib/registry.mjs'

const fakeSubprocess = (exitFor) => ({
  async spawnTerminal({ argv, cwd }) {
    const text = argv.join(' ')
    const output = new EventEmitter()
    const done = new Promise((resolveDone) => {
      // 让出一次事件循环:句柄先交回去,调用方先挂 data 监听
      setImmediate(() => {
        output.emit('data', Buffer.from(`ran ${text} in ${cwd}\r\n`))
        resolveDone({ exitCode: exitFor(text), signal: null })
      })
    })
    return { output, done, inspectForeground: () => undefined }
  },
})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 等到记录落终态或超时:注册表的结算在 done 之后还要排空缓冲,不能只看 exitCode
async function until(registry, runId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = registry.get(runId)
    if (run !== undefined && predicate(run)) return run
    await wait(20)
  }
  return registry.get(runId)
}

async function harness(t, { exitFor = () => 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-before-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = { get: (name) => (name === 'subprocess' ? fakeSubprocess(exitFor) : undefined) }
  const registry = createRegistry({ ctx, dataDir: dir, platform: 'linux', shell: '/bin/sh', logger: { warn() {} } })
  t.after(() => registry.dispose())
  return { registry, dir }
}

const config = { id: 'demo', name: 'demo', instanceLimit: 1 }
const spec = { command: 'node', args: ['server.js'] }

test('beforeRun 校验:字段白名单、类型、默认值回填', () => {
  const base = { id: 'x', run: { command: 'node' } }
  const ok = validateConfiguration({
    ...base,
    beforeRun: [
      { command: 'node', args: ['migrate.js'], timeoutMs: 5000, continueOnError: true, name: '迁移' },
      { shellCommand: 'npm run gen', cwd: '${workspace}/app' },
    ],
  })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  const [first, second] = ok.value.beforeRun
  assert.equal(first.continueOnError, true)
  assert.equal(first.timeoutMs, 5000)
  assert.equal(second.continueOnError, false, '未声明即阻断')
  assert.equal(second.timeoutMs, DEFAULT_BEFORE_RUN_TIMEOUT_MS)
  assert.deepEqual(validateConfiguration(base).value.beforeRun, [], '缺省是空数组')

  const notArray = validateConfiguration({ ...base, beforeRun: {} })
  assert.equal(notArray.ok, false)
  assert.equal(notArray.error.code, 'config/type')
  const unknownField = validateConfiguration({ ...base, beforeRun: [{ command: 'node', outputs: ['x'] }] })
  assert.equal(unknownField.ok, false)
  assert.match(unknownField.error.message, /outputs/)
  const bothForms = validateConfiguration({ ...base, beforeRun: [{ command: 'node', shellCommand: 'node' }] })
  assert.equal(bothForms.ok, false)
  assert.equal(bothForms.error.code, 'config/exclusive')
  const missingCommand = validateConfiguration({ ...base, beforeRun: [{ args: ['x'] }] })
  assert.equal(missingCommand.ok, false)
  assert.equal(missingCommand.error.code, 'config/command-missing')
  const badName = validateConfiguration({ ...base, beforeRun: [{ command: 'node', name: 5 }] })
  assert.equal(badName.ok, false)
})

test('启动前任务全部通过后才进 starting:日志依次是 [before] → [build] → 运行段', async (t) => {
  const { registry } = await harness(t)
  const started = await registry.startRun({
    config,
    spec,
    cwd: '/tmp',
    env: {},
    before: [
      { spec: { command: 'node', args: ['gen.js'] }, cwd: '/tmp', timeoutMs: 2000, continueOnError: false, name: '生成' },
    ],
    build: { spec: { command: 'node', args: ['build.js'] }, cwd: '/tmp', timeoutMs: 2000, outputs: [] },
  })
  assert.equal(started.error, undefined, JSON.stringify(started.error))
  const run = await until(registry, started.run.id, (item) => item.state === 'stopped' || item.state === 'failed')
  assert.equal(run.build.state, 'ok')
  assert.equal(run.build.before.length, 1)
  assert.equal(run.build.before[0].state, 'ok')
  assert.equal(run.build.before[0].name, '生成')
  const page = registry.readPage(started.run.id, 0, 64 * 1024)
  const beforeAt = page.text.indexOf(BEFORE_RUN_LOG_PREFIX)
  const buildAt = page.text.indexOf('[build]')
  assert.ok(beforeAt >= 0, '启动前任务的输出带 [before] 前缀')
  assert.ok(buildAt > beforeAt, '编译段排在启动前任务之后')
  assert.match(page.text, /node gen\.js/)
  assert.match(page.text, /node build\.js/)
})

test('启动前任务失败且未声明 continueOnError:落 build_failed,编译与服务都没跑', async (t) => {
  const { registry } = await harness(t, { exitFor: (text) => (text.includes('gen.js') ? 2 : 0) })
  const started = await registry.startRun({
    config,
    spec,
    cwd: '/tmp',
    env: {},
    before: [{ spec: { command: 'node', args: ['gen.js'] }, cwd: '/tmp', timeoutMs: 2000, continueOnError: false, name: '生成' }],
    build: { spec: { command: 'node', args: ['build.js'] }, cwd: '/tmp', timeoutMs: 2000, outputs: [] },
  })
  assert.equal(started.error.code, 'before-run/exit')
  const run = registry.get(started.run.id)
  assert.equal(run.state, 'build_failed')
  assert.equal(run.reason, 'beforeRun')
  assert.equal(run.build.error.segment, 'beforeRun')
  assert.match(run.build.error.message, /启动前任务 生成/)
  const page = registry.readPage(started.run.id, 0, 64 * 1024)
  assert.doesNotMatch(page.text, /node build\.js/, '任务被阻断后不跑编译')
  assert.doesNotMatch(page.text, /node server\.js/, '更不会起服务')
})

test('continueOnError:失败不阻断,后续任务与编译照跑,失败事实留在快照里', async (t) => {
  const { registry } = await harness(t, { exitFor: (text) => (text.includes('flaky.js') ? 1 : 0) })
  const started = await registry.startRun({
    config,
    spec,
    cwd: '/tmp',
    env: {},
    before: [
      { spec: { command: 'node', args: ['flaky.js'] }, cwd: '/tmp', timeoutMs: 2000, continueOnError: true, name: '可失败' },
      { spec: { command: 'node', args: ['gen.js'] }, cwd: '/tmp', timeoutMs: 2000, continueOnError: false, name: '生成' },
    ],
    build: { spec: { command: 'node', args: ['build.js'] }, cwd: '/tmp', timeoutMs: 2000, outputs: [] },
  })
  assert.equal(started.error, undefined, JSON.stringify(started.error))
  const run = await until(registry, started.run.id, (item) => item.state === 'stopped' || item.state === 'failed')
  assert.equal(run.state, 'stopped')
  assert.equal(run.build.before.length, 2, '两条任务都有结果')
  assert.equal(run.build.before[0].state, 'failed')
  assert.equal(run.build.before[0].continueOnError, true)
  assert.equal(run.build.before[1].state, 'ok')
  assert.equal(run.build.state, 'ok')
  const page = registry.readPage(started.run.id, 0, 64 * 1024)
  assert.match(page.text, /已声明 continueOnError/)
  assert.match(page.text, /node build\.js/)
})

test('只有启动前任务没有编译段:build 快照给出 skipped 说明,服务照常启动', async (t) => {
  const { registry } = await harness(t)
  const started = await registry.startRun({
    config,
    spec,
    cwd: '/tmp',
    env: {},
    before: [{ spec: { command: 'node', args: ['gen.js'] }, cwd: '/tmp', timeoutMs: 2000, continueOnError: false }],
    build: null,
  })
  assert.equal(started.error, undefined, JSON.stringify(started.error))
  const run = await until(registry, started.run.id, (item) => item.state === 'stopped' || item.state === 'failed')
  assert.equal(run.build.state, 'ok')
  assert.ok(run.build.skipped, '要说明这一轮没有编译段')
  assert.match(registry.readPage(started.run.id, 0, 64 * 1024).text, /node server\.js/)
})

test('准备途中停止:在途的前置任务被中止,落 stopped 而非 build_failed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-before-stop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // 这条命令在收到 SAS(替换成 done 结算)前不结束:模拟"用户点停止时任务还在跑"
  let release = null
  let signalled = 0
  const hanging = {
    async spawnTerminal() {
      const output = new EventEmitter()
      const done = new Promise((resolveDone) => { release = () => resolveDone({ exitCode: 130, signal: null }) })
      return {
        output,
        done,
        signalForeground: async () => { signalled += 1; release?.(); return true },
        terminate: async () => true,
      }
    },
  }
  const ctx = { get: (name) => (name === 'subprocess' ? hanging : undefined) }
  const registry = createRegistry({ ctx, dataDir: dir, platform: 'linux', shell: '/bin/sh', logger: { warn() {} } })
  t.after(() => registry.dispose())
  const starting = registry.startRun({
    config,
    spec,
    cwd: '/tmp',
    env: {},
    before: [{ spec: { command: 'node', args: ['slow.js'] }, cwd: '/tmp', timeoutMs: 60000, continueOnError: false, name: '慢任务' }],
    build: null,
  })
  const settled = await until(registry, 'demo#1', (item) => item.state === 'building')
  assert.equal(settled.state, 'building')
  const stopped = await registry.stopRun('demo#1', { graceMs: 500, terminateTimeoutMs: 500 })
  assert.equal(stopped.error, undefined, JSON.stringify(stopped.error))
  assert.ok(signalled > 0, '停止流程必须把信号投给在途的启动前任务')
  const run = await until(registry, 'demo#1', (item) => item.state === 'stopped', 3000)
  assert.equal(run.state, 'stopped')
  assert.equal(run.reason, 'requested')
  // startRun 是"等准备段收口"的那一端:停止后它也必须返回,且带回来的状态就是 stopped
  const started = await Promise.race([starting, wait(3000).then(() => ({ timeout: true }))])
  assert.ok(started.timeout !== true, 'stopRun 之后 startRun 必须收口')
  assert.equal(started.run.state, 'stopped')
  assert.equal(registry.readPage('demo#1', 0, 64 * 1024).text.includes('node server.js'), false)
})