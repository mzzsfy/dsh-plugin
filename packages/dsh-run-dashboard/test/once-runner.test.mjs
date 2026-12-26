import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createOnceRunner } from '../src/lib/once.mjs'

test('raceMonotonic: ref=true 等待期间保持事件循环到结果可返回', async () => {
  const clockHref = pathToFileURL(fileURLToPath(new URL('../src/lib/clock.mjs', import.meta.url))).href
  const script = `import { raceMonotonic } from ${JSON.stringify(clockHref)}; const result = await raceMonotonic(30, Promise.resolve('ok'), { ref: true }); process.stdout.write(JSON.stringify(result))`
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '--eval', script], { timeout: 5_000 }, (error, output, stderr) => {
      if (error !== null) reject(new Error(`${error.message}: ${stderr}`))
      else resolve(output)
    })
  })
  assert.deepEqual(JSON.parse(stdout), { settled: true, value: 'ok' })
})

function runnerWith(child, stopConfirmMs = 500) {
  return createOnceRunner({
    spawnProcess: () => child,
    materializeInvocation: async (_id, invocation) => invocation,
    dropScriptFile: async () => {},
    platform: 'linux',
    hostEnv: {},
    stopConfirmMs,
  })
}

test('AI 运行提示：一次性命令已交给宿主且还没有退出时就通知一次', async () => {
  const child = Promise.withResolvers()
  const spawned = Promise.withResolvers()
  const events = []
  const runner = createOnceRunner({
    spawnProcess: () => {
      events.push('spawn')
      spawned.resolve()
      return { done: child.promise }
    },
    materializeInvocation: async (_id, invocation) => invocation,
    dropScriptFile: async () => {},
  })
  const pending = runner.run({ workspace: process.cwd(), configuration: { command: 'node' }, onStarted: () => events.push('notify') })
  try {
    await spawned.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, ['spawn', 'notify'])
  } finally {
    child.resolve({ exitCode: 0 })
    await pending
  }
  assert.deepEqual(events, ['spawn', 'notify'])
})

test('createOnceRunner: 子进程异步启动失败时不等待输出管道', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = {
    stdout,
    stderr,
    done: Promise.reject(new Error('spawn ENOENT')),
    terminate() {},
  }
  const runner = createOnceRunner({
    spawnProcess: () => child,
    materializeInvocation: async (_id, invocation) => invocation,
    dropScriptFile: async () => {},
    platform: 'linux',
    hostEnv: {},
  })
  try {
    const started = Date.now()
    const result = await runner.run({
      workspace: 'C:/ws',
      configuration: { command: 'definitely-missing', timeoutMs: 100 },
      onStarted: () => assert.fail('启动失败不应发出运行提示'),
    })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, 'internal')
    assert.equal(result.reason, 'spawn-failed')
    assert.match(result.detail, /ENOENT/)
    assert.ok(Date.now() - started < 2000, 'spawn 失败应立即返回，不等输出收尾')
  } finally {
    stdout.destroy()
    stderr.destroy()
  }
})

test('createOnceRunner: 启动前物化失败返回 internal,不调用 spawn', async () => {
  let spawned = 0
  const runner = createOnceRunner({
    spawnProcess: () => {
      spawned += 1
      return {}
    },
    materializeInvocation: async () => {
      throw new Error('materialize refused')
    },
    dropScriptFile: async () => {},
    platform: 'linux',
    hostEnv: {},
  })
  const result = await runner.run({
    workspace: 'C:/ws',
    configuration: { command: 'node', timeoutMs: 100 },
    onStarted: () => assert.fail('物化失败不应发出运行提示'),
  })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'internal')
  assert.equal(result.reason, 'materialize-failed')
  assert.match(result.detail, /materialize refused/)
  assert.equal(spawned, 0)
})

test('createOnceRunner: 同步启动抛错返回 internal 并清理临时脚本', async () => {
  const dropped = []
  const runner = createOnceRunner({
    spawnProcess: () => {
      throw new Error('spawn refused')
    },
    materializeInvocation: async (_id, invocation) => invocation,
    dropScriptFile: async (id) => {
      dropped.push(id)
    },
    platform: 'linux',
    hostEnv: {},
  })
  const result = await runner.run({
    workspace: 'C:/ws',
    configuration: { command: 'node', timeoutMs: 100 },
    onStarted: () => assert.fail('宿主拒绝启动不应发出运行提示'),
  })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, 'internal')
  assert.equal(result.reason, 'spawn-failed')
  assert.match(result.detail, /spawn refused/)
  assert.equal(dropped.length, 1)
  assert.match(dropped[0], /^once-/)
})

test('createOnceRunner: 超时后等待宿主确认托管范围清空，直接命令退出不代表范围已清空', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const terminated = Promise.withResolvers()
  let releaseRange
  const range = new Promise((resolve) => {
    releaseRange = resolve
  })
  const child = {
    stdout,
    stderr,
    done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
    terminate() {
      stdout.end()
      stderr.end()
      terminated.resolve()
    },
    waitForExit() {
      return range
    },
  }
  const runner = runnerWith(child)
  try {
    const running = runner.run({
      workspace: 'C:/ws',
      configuration: { command: 'slow', timeoutMs: 20 },
    })
    await terminated.promise
    const state = await Promise.race([
      running.then(() => 'resolved'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 80)),
    ])
    assert.equal(state, 'pending', '宿主未确认范围清空前不得返回结果')
    releaseRange(true)
    const result = await running
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.timedOut, true)
  } finally {
    releaseRange(true)
    stdout.destroy()
    stderr.destroy()
  }
})

test('createOnceRunner: 超时后宿主未确认范围清空时返回 internal,不伪装成功', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = {
    stdout,
    stderr,
    done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
    terminate() {
      stdout.end('partial-out')
      stderr.end('partial-err')
    },
    waitForExit() {
      return Promise.resolve(false)
    },
  }
  try {
    const result = await runnerWith(child, 30).run({
      workspace: 'C:/ws',
      configuration: { command: 'slow', timeoutMs: 20 },
    })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, 'internal')
    assert.equal(result.reason, 'stop-unconfirmed')
    assert.equal(result.timedOut, true)
    assert.equal(result.stdout, 'partial-out')
    assert.equal(result.stderr, 'partial-err')
    assert.equal(typeof result.detail, 'string')
  } finally {
    stdout.destroy()
    stderr.destroy()
  }
})

test('createOnceRunner: 范围确认清空但拿不到退出事实时返回 internal', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = {
    stdout,
    stderr,
    done: new Promise(() => {}),
    terminate() {},
    waitForExit() {
      return Promise.resolve(true)
    },
  }
  try {
    const result = await runnerWith(child, 30).run({
      workspace: 'C:/ws',
      configuration: { command: 'slow', timeoutMs: 20 },
    })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, 'internal')
    assert.equal(result.reason, 'exit-unconfirmed')
    assert.equal(result.timedOut, true)
  } finally {
    stdout.destroy()
    stderr.destroy()
  }
})
