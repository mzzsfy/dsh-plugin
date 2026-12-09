// runner:停止阶梯的分级语义、terminate 抛错时的收束、平台约束(不出手 SIGTERM / 不用 pid)。
import test from 'node:test'
import assert from 'node:assert/strict'

import { start, stop, observe, STOP_SIGNAL } from '../src/lib/runner.mjs'

// 句柄替身:done 由测试驱动,记录每一次信号投递
function fakeHandle({ settleOnInterrupt = false, settleOnTerminate = false, terminateThrows = false, foreground } = {}) {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const calls = { signals: [], terminate: 0, inspectForeground: 0, inspectActivity: 0 }
  const handle = {
    // 恒为 0:与 Windows 真实行为一致,任何依赖它的判定都会暴露
    pid: 0,
    done,
    calls,
    output: { on() {} },
    async signalForeground(signal) {
      calls.signals.push(signal)
      if (settleOnInterrupt) resolveDone({ exitCode: null, signal: 'SIGINT' })
      return 0
    },
    async inspectForeground() {
      calls.inspectForeground += 1
      return foreground
    },
    async inspectActivity() {
      calls.inspectActivity += 1
      return { state: 'unknown', revision: 0 }
    },
    async terminate() {
      calls.terminate += 1
      if (terminateThrows) throw new Error('terminal cleanup failed; surviving pid: 0')
      if (settleOnTerminate) resolveDone({ exitCode: 1, signal: null })
    },
    settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
  }
  return handle
}

test('层级 1:发出了 SIGINT 后 done 结算 → stopped,不再 terminate', async () => {
  const handle = fakeHandle({ settleOnInterrupt: true })
  const result = await stop(handle, { graceMs: 1000, terminateTimeoutMs: 1000 })
  assert.deepEqual(result, { state: 'stopped', lastTier: 1, signalDelivered: true })
  assert.deepEqual(handle.calls.signals, ['SIGINT'])
  assert.equal(handle.calls.terminate, 0)
})

test('层级 2:SIGINT 无效(真实 Windows 行为),terminate 后结算 → stopped', async () => {
  const handle = fakeHandle({ settleOnTerminate: true })
  const result = await stop(handle, { graceMs: 60, terminateTimeoutMs: 1000 })
  assert.equal(result.state, 'stopped')
  assert.equal(result.lastTier, 2)
  assert.deepEqual(handle.calls.signals, ['SIGINT'])
  assert.equal(handle.calls.terminate, 1)
})

test('terminate 抛错不能把停止挂在抛错上:仍按时收束为 killed', async () => {
  // 真实缺陷回归:terminate 清理完进程树后抛 "surviving pid: 0",done 永不结算
  const handle = fakeHandle({ terminateThrows: true })
  const started = Date.now()
  const result = await stop(handle, { graceMs: 60, terminateTimeoutMs: 120 })
  const elapsed = Date.now() - started
  assert.equal(result.state, 'killed')
  assert.equal(result.lastTier, 3)
  assert.match(result.note, /terminal cleanup failed/)
  assert.ok(elapsed < 2000, `停止必须按时收束, 实际耗时 ${elapsed}ms`)
})

test('done 永不结算:总耗时受 graceMs + terminateTimeoutMs 约束,不无限挂起', async () => {
  const handle = fakeHandle()
  const started = Date.now()
  const result = await stop(handle, { graceMs: 80, terminateTimeoutMs: 120 })
  const elapsed = Date.now() - started
  assert.equal(result.state, 'killed')
  assert.ok(elapsed >= 180, `应至少等完两级窗口, 实际 ${elapsed}ms`)
  assert.ok(elapsed < 3000, `不得超出两级窗口太多, 实际 ${elapsed}ms`)
})

test('已经结束的实例:不再投递任何信号', async () => {
  const handle = fakeHandle()
  handle.settle({ exitCode: 0, signal: null })
  const result = await stop(handle, { graceMs: 50, terminateTimeoutMs: 50 })
  assert.deepEqual(result, { state: 'stopped', lastTier: 0, signalDelivered: false })
  assert.deepEqual(handle.calls.signals, [])
  assert.equal(handle.calls.terminate, 0)
})

test('没有句柄时按 none 返回', async () => {
  for (const handle of [null, undefined]) {
    assert.deepEqual(await stop(handle), { state: 'none', lastTier: 0, signalDelivered: false })
  }
})

test('停止信号恒为 SIGINT:整条阶梯不会投出 SIGTERM', async () => {
  assert.equal(STOP_SIGNAL, 'SIGINT')
  for (const options of [{}, { settleOnInterrupt: true }, { settleOnTerminate: true }, { terminateThrows: true }]) {
    const handle = fakeHandle(options)
    const sealed = handle.signalForeground.bind(handle)
    handle.signalForeground = async (signal) => {
      assert.notEqual(signal, 'SIGTERM', 'Windows PTY 上 SIGTERM 不送达, 禁止投递')
      return sealed(signal)
    }
    await stop(handle, { graceMs: 30, terminateTimeoutMs: 60 })
  }
})

test('层级 1:见到批处理 ^C 提问就用 Y 回答,让 cmd 主动退出', async () => {
  // cmd 在 .bat 载体里收 ^C 会问 "Terminate batch job (Y/N)?",没人答就一直挂着
  const written = []
  const listeners = []
  // 真实的 cmd 在提问被回答前不会结算,所以这里靠 terminate 收尾,信号阶段必然还在等
  const handle = fakeHandle({ settleOnTerminate: true })
  handle.output = {
    on: (event, listener) => { if (event === 'data') listeners.push(listener) },
    off: (event, listener) => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    },
  }
  handle.write = async (data) => { written.push(data); return undefined }
  const emit = (text) => { for (const listener of [...listeners]) listener(Buffer.from(text, 'utf8')) }

  const stopping = stop(handle, { graceMs: 60, terminateTimeoutMs: 500 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  emit('^CTerminate batch job (Y/N)? ')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(written, ['Y\r'], '信号阶段就该回答,不必等到 terminate')
  const result = await stopping
  assert.equal(result.state, 'stopped')
  // 停止结束必须摘掉监听,不能在长驻的会话句柄上留钩子
  assert.equal(listeners.length, 0)
})

test('层级 1:没有提问时不写任何东西进输入流', async () => {
  const written = []
  const listeners = []
  const handle = fakeHandle({ settleOnTerminate: true })
  handle.output = { on: (event, listener) => { if (event === 'data') listeners.push(listener) }, off() {} }
  handle.write = async (data) => { written.push(data) }
  const stopping = stop(handle, { graceMs: 60, terminateTimeoutMs: 100 })
  for (const listener of [...listeners]) listener(Buffer.from('plain output\r\n', 'utf8'))
  await stopping
  assert.deepEqual(written, [])
})

test('层级 1:提问应答失败不阻塞阶梯', async () => {
  const handle = fakeHandle({ settleOnTerminate: true })
  const listeners = []
  handle.output = { on: (event, listener) => { if (event === 'data') listeners.push(listener) }, off() {} }
  handle.write = async () => { throw new Error('pty closed') }
  const stopping = stop(handle, { graceMs: 60, terminateTimeoutMs: 100 })
  for (const listener of [...listeners]) listener(Buffer.from('Terminate batch job (Y/N)? ', 'utf8'))
  const result = await stopping
  assert.equal(result.state, 'stopped')
})

test('observe:done 已结算 → exited;前台有进程 → alive;抛错 → unknown', async () => {
  const settled = fakeHandle()
  settled.settle({ exitCode: 0, signal: null })
  assert.deepEqual(await observe(settled), { state: 'exited', outcome: { exitCode: 0, signal: null } })

  // 真实 Windows 上 inspectForeground 返回 processGroupId=0,仍表示"前台有进程"
  const alive = fakeHandle({ foreground: { processGroupId: 0, inputWaiting: false } })
  assert.equal((await observe(alive)).state, 'alive')

  // 返回 undefined = 前台无进程
  const gone = fakeHandle({ foreground: undefined })
  assert.equal((await observe(gone)).state, 'exited')

  const broken = fakeHandle()
  broken.inspectForeground = async () => { throw new Error('snapshot failed') }
  assert.equal((await observe(broken)).state, 'unknown')

  // done 拒绝同样是一次结算,不得当作"还在跑"
  const rejected = fakeHandle()
  rejected.done = Promise.reject(new Error('transport failed'))
  assert.equal((await observe(rejected)).state, 'exited')
  assert.equal((await observe(rejected)).outcome, null)
})

test('observe 不碰 inspectActivity:Windows 上它恒为 unknown', async () => {
  const handle = fakeHandle({ foreground: { processGroupId: 0, inputWaiting: false } })
  await observe(handle)
  const gone = fakeHandle({ foreground: undefined })
  await observe(gone)
  assert.equal(handle.calls.inspectActivity + gone.calls.inspectActivity, 0)
})

test('start:缺执行通道时返回结构化错误,不抛错', async () => {
  const ctx = { get: () => undefined }
  const result = await start(ctx, { command: 'node', args: ['-e', '0'] })
  assert.equal(result.error.code, 'runner/channel')
  const partial = await start({ get: () => ({ spawnTerminal: 'not-a-function' }) }, { command: 'node' })
  assert.equal(partial.error.code, 'runner/channel')
})

test('start:把 spec 转成 argv 后交给 spawnTerminal,并透传 cwd/env/尺寸', async () => {
  const seen = []
  const ctx = {
    get: () => ({
      async spawnTerminal(spec) {
        seen.push(spec)
        return fakeHandle()
      },
    }),
  }
  const result = await start(ctx, { command: 'node', args: ['-e', '1+1'] }, {
    cwd: 'C:/work', env: { A: '1' }, platform: 'win32', shell: 'cmd.exe',
  })
  assert.equal(result.error, undefined)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].cwd, 'C:/work')
  assert.deepEqual(seen[0].env, { A: '1' })
  assert.equal(seen[0].argv[0], 'cmd.exe')
  assert.equal(seen[0].shellActivity, false, '一次性命令不需要交互 shell 生命周期观测')
  assert.equal(result.file, 'cmd.exe')
})
