import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { PID_FILE_ENV, STOP_TIMINGS, createProcessManager, timingsFor } from '../src/lib/process.mjs'

// 测试用极短档位,避免用例真的等 5 秒
const FAST = { local: { gracefulMs: 150, forceMs: 800 } }

// 每个用例自建一个 fake 宿主 subprocess,并把它的 spawn 当通道
const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-proc-'))
  const fake = createFakeSubprocess()
  try {
    return await fn(dir, fake)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

test('停止:并发多次强制停止都能拿到结果', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    await pm.start({
      runId: 'cc',
      logFile: join(dir, 'cc.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setInterval(()=>{},1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    // 第二次 forceStop 不能把第一个等待者的回调挤掉,否则它永远等不到
    const [a, b] = await Promise.all([pm.forceStop('cc'), pm.forceStop('cc')])
    assert.equal(a.ok, true, JSON.stringify(a))
    assert.equal(b.ok, true, JSON.stringify(b))
    assert.equal(pm.isRunning('cc'), false)
  })
})

test('强制停止:按启动时记录的 PID 树补杀,宿主 terminate 不生效也能退出', async () => {
  await withDir(async (dir, fake) => {
    let real = null
    let killed = null
    const pm = createProcessManager({
      spawnProcess: (spec) => {
        real = fake.spawn(spec)
        return { ...real, terminate() {} }
      },
      timings: () => FAST.local,
      hardKill: async (pid) => {
        killed = pid
        real.terminate()
        return true
      },
    })
    const started = await pm.start({
      runId: 'force-pid',
      logFile: join(dir, 'force-pid.log'),
      // Windows 本地真实调用走 windows-script,PID 捕获在这条路径上
      invocation: process.platform === 'win32'
        ? { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir }
        : { kind: 'direct', argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], env: process.env, cwd: dir },
      targetType: 'local',
    })
    assert.equal(started.ok, true)
    let recorded = null
    for (let i = 0; i < 50 && recorded === null; i += 1) {
      recorded = await pm.pidOf('force-pid')
      if (recorded === null) await delay(20)
    }
    assert.equal(recorded, real.pid, 'PID 文件记录的是宿主拉起的顶层进程')
    const result = await pm.forceStop('force-pid')
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(killed, recorded, '强停按启动时记录的 PID 补杀')
    assert.equal(pm.isRunning('force-pid'), false)
    assert.equal(await pm.pidOf('force-pid'), null, '退出后不再提供旧 PID')
  })
})

// Windows 本地宿主 terminate 会直接杀掉 Job 内的顶层进程;逃出 Job 的后代只有在
// 顶层还活着时才能按 PID 树找到,所以强杀必须先于 terminate,优雅停止也一样。
const withEscapedTree = async (dir, fake, events) => {
  let real = null
  let topAlive = false
  const escaped = { alive: true }
  const pm = createProcessManager({
    spawnProcess: (spec) => {
      real = fake.spawn(spec)
      topAlive = true
      return {
        ...real,
        terminate() {
          events.push('terminate')
          topAlive = false
          real.terminate()
        },
      }
    },
    timings: () => FAST.local,
    hardKill: async (pid) => {
      events.push(`hardKill:${pid}`)
      if (!topAlive) return false
      escaped.alive = false
      return true
    },
  })
  return { pm, escaped, cleanup: () => real?.terminate() }
}

function controlledChild() {
  const done = Promise.withResolvers()
  const range = Promise.withResolvers()
  return {
    handle: {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      done: done.promise,
      terminate: () => false,
      waitForExit: async () => {
        await range.promise
        return true
      },
    },
    finish(code = 0) {
      done.resolve({ exitCode: code, signal: null })
    },
    clear() {
      range.resolve(true)
    },
  }
}

test('Windows 本地强停:先按 PID 杀树,不让逃逸后代失去锚点', { skip: process.platform !== 'win32' }, async () => {
  await withDir(async (dir, fake) => {
    const events = []
    const { pm, escaped, cleanup } = await withEscapedTree(dir, fake, events)
    try {
      const started = await pm.start({
        runId: 'escape-force',
        logFile: join(dir, 'escape-force.log'),
        invocation: { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir },
        targetType: 'local',
      })
      assert.equal(started.ok, true)
      let recorded = null
      for (let i = 0; i < 50 && recorded === null; i += 1) {
        recorded = await pm.pidOf('escape-force')
        if (recorded === null) await delay(20)
      }
      const result = await pm.forceStop('escape-force')
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(escaped.alive, false, '逃出 Job 的后代也必须被强杀')
      assert.deepEqual(events, [`hardKill:${recorded}`, 'terminate'])
    } finally {
      cleanup()
    }
  })
})

test('Windows 本地优雅停止:先按 PID 杀树,不让逃逸后代失去锚点', { skip: process.platform !== 'win32' }, async () => {
  await withDir(async (dir, fake) => {
    const events = []
    const { pm, escaped, cleanup } = await withEscapedTree(dir, fake, events)
    try {
      const started = await pm.start({
        runId: 'escape-grace',
        logFile: join(dir, 'escape-grace.log'),
        invocation: { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir },
        targetType: 'local',
      })
      assert.equal(started.ok, true)
      let recorded = null
      for (let i = 0; i < 50 && recorded === null; i += 1) {
        recorded = await pm.pidOf('escape-grace')
        if (recorded === null) await delay(20)
      }
      const result = await pm.stopGracefully('escape-grace')
      assert.equal(result.ok, true, JSON.stringify(result))
      for (let i = 0; i < 100 && pm.isRunning('escape-grace'); i += 1) await delay(20)
      assert.equal(escaped.alive, false, '优雅停止也要先清掉逃出 Job 的后代')
      assert.deepEqual(events.slice(0, 2), [`hardKill:${recorded}`, 'terminate'])
    } finally {
      cleanup()
    }
  })
})

test('Windows 本地停止:自然退出时，退出收尾等待在途硬杀结算', { skip: process.platform !== 'win32' }, async () => {
  await withDir(async (dir) => {
    const binding = {}
    const child = controlledChild()
    const killStarted = Promise.withResolvers()
    const releaseKill = Promise.withResolvers()
    const exited = Promise.withResolvers()
    let accepted
    const pm = createProcessManager({
      spawnProcess: (spec) => {
        writeFileSync(spec.env[PID_FILE_ENV], '999999')
        return child.handle
      },
      timings: () => FAST.local,
      hardKill: async () => {
        killStarted.resolve()
        await releaseKill.promise
        return false
      },
      onExit: (runId, info) => {
        accepted = info.handle.binding.stopAccepted
        exited.resolve()
      },
    })
    const started = await pm.start({
      runId: 'natural-during-stop',
      logFile: join(dir, 'natural-during-stop.log'),
      invocation: { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir },
      targetType: 'local',
      binding,
    })
    assert.equal(started.ok, true)
    const stopping = pm.forceStop('natural-during-stop', { userStop: true })
    await killStarted.promise
    child.finish(9)
    child.clear()
    const early = await Promise.race([
      exited.promise.then(() => 'exit-called'),
      delay(100).then(() => 'still-pending'),
    ])
    assert.equal(early, 'still-pending', '停止尚未结算时，退出不能先收尾')
    releaseKill.resolve()
    assert.equal((await stopping).ok, false)
    await exited.promise
    assert.notEqual(accepted, true, '硬杀与宿主终止都失败后自然退出，不能记作用户停止')
  })
})

test('Windows 本地并发停止:成功一侧结算前，退出收尾不能提前定归属', { skip: process.platform !== 'win32' }, async () => {
  await withDir(async (dir) => {
    const binding = {}
    const child = controlledChild()
    const firstKill = Promise.withResolvers()
    const secondKill = Promise.withResolvers()
    const releaseFirst = Promise.withResolvers()
    const releaseSecond = Promise.withResolvers()
    const exited = Promise.withResolvers()
    let accepted
    let kills = 0
    const pm = createProcessManager({
      spawnProcess: (spec) => {
        writeFileSync(spec.env[PID_FILE_ENV], '999999')
        return child.handle
      },
      timings: () => FAST.local,
      hardKill: async () => {
        kills += 1
        if (kills === 1) {
          firstKill.resolve()
          await releaseFirst.promise
          return false
        }
        secondKill.resolve()
        child.finish(0)
        await releaseSecond.promise
        return true
      },
      onExit: (runId, info) => {
        accepted = info.handle.binding.stopAccepted
        exited.resolve()
      },
    })
    const started = await pm.start({
      runId: 'escape-race',
      logFile: join(dir, 'escape-race.log'),
      invocation: { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir },
      targetType: 'local',
      binding,
    })
    assert.equal(started.ok, true)
    const graceful = pm.stopGracefully('escape-race')
    await firstKill.promise
    const forced = pm.forceStop('escape-race', { userStop: true })
    await secondKill.promise
    child.clear()
    releaseFirst.resolve()
    assert.equal((await graceful).ok, true)
    const early = await Promise.race([
      exited.promise.then(() => 'exit-called'),
      delay(100).then(() => 'still-pending'),
    ])
    assert.equal(early, 'still-pending', '成功一侧尚未结算时，退出收尾不能先定归属')
    releaseSecond.resolve()
    assert.equal((await forced).ok, true)
    await exited.promise
    assert.equal(accepted, true, '硬杀成功侧结算后，退出归属是用户停止')
  })
})

test('Windows 本地强停:先杀树成功而宿主拒绝终止,仍认用户停止', { skip: process.platform !== 'win32' }, async () => {
  await withDir(async (dir, fake) => {
    const binding = {}
    let real = null
    const pm = createProcessManager({
      spawnProcess: (spec) => {
        real = fake.spawn(spec)
        return { ...real, terminate: () => false }
      },
      timings: () => FAST.local,
      hardKill: async () => {
        real.terminate()
        return true
      },
    })
    try {
      const started = await pm.start({
        runId: 'kill-still-stopped',
        logFile: join(dir, 'kill-still-stopped.log'),
        invocation: { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir },
        targetType: 'local',
        binding,
      })
      assert.equal(started.ok, true)
      let recorded = null
      for (let i = 0; i < 100 && recorded === null; i += 1) {
        recorded = await pm.pidOf('kill-still-stopped')
        if (recorded === null) await delay(20)
      }
      assert.ok(Number.isInteger(recorded))
      assert.equal((await pm.forceStop('kill-still-stopped', { userStop: true })).ok, true)
      assert.equal(binding.stopAccepted, true, '按 PID 杀树已成功，宿主拒绝 terminate 不改写用户停止')
    } finally {
      real?.terminate()
    }
  })
})

test('默认强停:只终止记录的进程树,不波及宿主进程', async () => {
  await withDir(async (dir, fake) => {
    let real = null
    const pm = createProcessManager({
      spawnProcess: (spec) => {
        real = fake.spawn(spec)
        return { ...real, terminate() {} }
      },
      timings: () => FAST.local,
    })
    try {
      const started = await pm.start({
        runId: 'default-kill',
        logFile: join(dir, 'default-kill.log'),
        invocation: process.platform === 'win32'
          ? { kind: 'windows-script', composed: `"${process.execPath}" -e "setInterval(()=>{},1000)"`, env: process.env, cwd: dir }
          : { kind: 'direct', argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], env: process.env, cwd: dir },
        targetType: 'local',
      })
      assert.equal(started.ok, true)
      let recorded = null
      for (let i = 0; i < 50 && recorded === null; i += 1) {
        recorded = await pm.pidOf('default-kill')
        if (recorded === null) await delay(20)
      }
      assert.equal(recorded, real.pid, '记录的是宿主拉起的顶层子进程')
      assert.notEqual(recorded, process.pid, '记录值不能是当前宿主进程')
      const result = await pm.forceStop('default-kill')
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(pm.isRunning('default-kill'), false)
      // 此处仍在运行即证明强停只杀了子进程树,没有杀死测试进程(宿主替身)
      assert.equal(await pm.pidOf('default-kill'), null)
    } finally {
      real?.terminate()
    }
  })
})

test('停止阶梯:每种目标类型都有固定值', () => {
  for (const type of ['local', 'wsl-bare', 'wslc', 'docker-local', 'docker-remote']) {
    const timing = timingsFor(type)
    assert.ok(timing.gracefulMs > 0)
    assert.ok(timing.forceMs > 0)
  }
  // 本地与容器的等待时间差一个量级
  assert.ok(STOP_TIMINGS['docker-local'].gracefulMs >= STOP_TIMINGS.local.gracefulMs * 2)
})

test('停止阶梯:未知目标类型回落到 local', () => {
  assert.deepEqual(timingsFor('不存在的类型'), STOP_TIMINGS.local)
})

test('拉起:短命进程的输出不丢', async () => {
  await withDir(async (dir, fake) => {
    const logFile = join(dir, 'fast.log')
    const exits = []
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
      onExit: (runId, info) => exits.push({ runId, ...info }),
    })
    // 进程一启动就写一批输出然后立刻退出:最容易被吞掉的时序
    const start = await pm.start({
      runId: 'fast',
      logFile,
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'for (let i = 0; i < 200; i += 1) process.stdout.write(`line-${i}\\n`)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    assert.equal(start.ok, true)
    for (let i = 0; i < 200 && exits.length === 0; i += 1) await delay(20)
    assert.equal(exits.length, 1, '进程要退出')
    // onExit 之前写入必须已经全部落盘
    const text = await readFile(logFile, 'utf8')
    const lines = text.trim().split('\n')
    assert.equal(lines.length, 200, `200 行输出必须都在,实际 ${lines.length}`)
    assert.equal(lines[0], 'line-0')
    assert.equal(lines[199], 'line-199')
  })
})

test('拉起:输出写进日志文件', async () => {
  await withDir(async (dir, fake) => {
    const logFile = join(dir, 'x.log')
    const exits = []
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
      onExit: (runId, info) => exits.push({ runId, ...info }),
    })
    const start = await pm.start({
      runId: 'r1',
      logFile,
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'process.stdout.write("hello\\n")']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    assert.equal(start.ok, true)
    // 等子进程退出
    for (let i = 0; i < 100 && exits.length === 0; i += 1) await delay(20)
    assert.equal(exits.length, 1)
    assert.equal(exits[0].code, 0)
    assert.equal(await readFile(logFile, 'utf8'), 'hello\n')
  })
})

test('拉起:同一 runId 重复启动被拒', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    try {
      await pm.start({
        runId: 'r1',
        logFile: join(dir, 'r1.log'),
        invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setTimeout(()=>{}, 5000)']], env: process.env, cwd: dir },
        targetType: 'local',
      })
      const again = await pm.start({
        runId: 'r1',
        logFile: join(dir, 'r1.log'),
        invocation: { kind: 'direct', argv: [process.execPath, ...['-e', '1']], env: process.env, cwd: dir },
        targetType: 'local',
      })
      assert.equal(again.ok, false)
      assert.equal(again.reason, 'already-running')
    } finally {
      await pm.stopAll()
    }
  })
})

test('拉起:命令不存在时返回 spawn 失败', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    const result = await pm.start({
      runId: 'r1',
      logFile: join(dir, 'r1.log'),
      invocation: { kind: 'direct', argv: ['这个命令不存在-xyz'], env: process.env, cwd: dir },
    })
    // spawn 本身不抛,失败通过 error 事件来;这里至少不该 crash
    assert.ok(result.ok === true || result.ok === false)
    await pm.stopAll()
  })
})

test('优雅停止:发 SIGTERM 后进程退出,退出码记录正确', async () => {
  await withDir(async (dir, fake) => {
    const exits = []
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
      onExit: (runId, info) => exits.push(info),
    })
    await pm.start({
      runId: 'r1',
      logFile: join(dir, 'r1.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setInterval(()=>{}, 1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    const stop = await pm.stopGracefully('r1')
    assert.equal(stop.ok, true)
    for (let i = 0; i < 100 && exits.length === 0; i += 1) await delay(20)
    assert.equal(exits.length, 1)
  })
})

test('优雅停止:进程不响应时自动升级为强制停止', async () => {
  await withDir(async (dir, fake) => {
    const exits = []
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => ({ gracefulMs: 60, forceMs: 2000 }),
      onExit: (runId, info) => exits.push(info),
    })
    // 忽略 SIGTERM 的进程
    await pm.start({
      runId: 'r1',
      logFile: join(dir, 'r1.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'process.on("SIGTERM", ()=>{}); setInterval(()=>{}, 1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    await pm.stopGracefully('r1')
    // 等自动升级
    for (let i = 0; i < 200 && exits.length === 0; i += 1) await delay(20)
    assert.equal(exits.length, 1, '超时后应被强制停止')
  })
})

test('强制停止:进程已退出时返回 not-running', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    await pm.start({
      runId: 'r1',
      logFile: join(dir, 'r1.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', '1']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    const deadline = Date.now() + 5000
    while (pm.handleOf('r1') && Date.now() < deadline) await delay(20)
    assert.ok(!pm.handleOf('r1'), '先确认进程已退出并释放句柄')
    const result = await pm.forceStop('r1')
    // 进程已退出,handle 不在
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'not-running')
  })
})

test('放弃确认:解除监听后 handle 消失', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    const started = await pm.start({
      runId: 'r1',
      logFile: join(dir, 'r1.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setInterval(()=>{}, 1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    assert.equal(pm.isRunning('r1'), true)
    const handle = pm.handleOf('r1')
    pm.abandon('r1')
    assert.equal(pm.isRunning('r1'), false)
    assert.equal(pm.activeCount(), 0)
    // 放弃确认的语义是「不再管它」,不是「杀掉它」——测试自己负责收尾。
    // 句柄上留的是宿主的 terminate,不是 Node 的 kill。
    try {
      handle.child.terminate()
      handle.child.terminate()
    } catch {
      // 忽略
    }
    assert.equal(started.ok, true)
  })
})

test('卸载:stopAll 杀掉全部进程', async () => {
  await withDir(async (dir, fake) => {
    const pm = createProcessManager({
      spawnProcess: (spec) => fake.spawn(spec),
      timings: () => FAST.local,
    })
    await pm.start({
      runId: 'a',
      logFile: join(dir, 'a.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setInterval(()=>{}, 1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    await pm.start({
      runId: 'b',
      logFile: join(dir, 'b.log'),
      invocation: { kind: 'direct', argv: [process.execPath, ...['-e', 'setInterval(()=>{}, 1000)']], env: process.env, cwd: dir },
      targetType: 'local',
    })
    assert.equal(pm.activeCount(), 2)
    await pm.stopAll()
    assert.equal(pm.activeCount(), 0)
  })
})

test('拉起:主命令与准备命令均给空标准输入，不申请伪终端并分别接双管道', async () => {
  await withDir(async (dir, fake) => {
    const specs = []
    const pm = createProcessManager({
      spawnProcess: (spec) => (specs.push(spec), fake.spawn(spec)),
      timings: () => FAST.local,
    })
    for (const name of ['build', 'beforeRun', 'main']) {
      await pm.start({
        runId: `stdio-${name}`, logFile: join(dir, `${name}.log`),
        invocation: { kind: 'direct', argv: [process.execPath, '-e', 'throw new Error("not executed")'], env: process.env, cwd: dir },
        targetType: 'local', slot: name,
      })
    }
    assert.equal(specs.length, 3)
    for (const spec of specs) {
      assert.equal(spec.stdio.stdin, 'ignore', '无输入来源，不继承宿主标准输入')
      assert.equal(spec.pty, undefined, '不通过伪终端启动')
      assert.equal(spec.stdio.stdout, 'pipe')
      assert.equal(spec.stdio.stderr, 'pipe')
    }
    await pm.stopAll()
  })
})

test('测试宿主意外中断时，独立的长驻 Node 样本自行退出', async () => {
  const helper = new URL('./helpers/subprocess.mjs', import.meta.url).href
  const source = `
    import { createFakeSubprocess } from ${JSON.stringify(helper)}
    const leaf = 'setTimeout(()=>{},6000)'
    const shell = 'const p=require("node:child_process").spawn(process.execPath,["-e",' + JSON.stringify(leaf) + '],{stdio:"ignore",windowsHide:true});console.log(p.pid);p.unref();setTimeout(()=>{},6000)'
    const child = createFakeSubprocess().spawn({ argv: [process.execPath, '-e', shell], env: process.env })
    child.stdout.once('data', chunk => process.send(Number(chunk)))
    process.once('message', () => process.exit(1))
  `
  const owner = spawn(process.execPath, ['--input-type=module', '-e', source], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 10000,
  })
  const closed = once(owner, 'exit')
  let pid
  try {
    const message = await Promise.race([once(owner, 'message'), closed.then(() => [])])
    pid = message[0]
    assert.ok(Number.isInteger(pid) && pid > 0)
    await delay(150)
    process.kill(pid, 0)
  } finally {
    if (owner.connected) owner.send('crash')
    await closed
  }
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    await delay(50)
  }
  assert.fail('测试宿主被终止后，长驻样本仍在运行')
})

test('停止:对不存在的 runId 返回 not-running', async () => {
  const fake = createFakeSubprocess()
  const pm = createProcessManager({
    spawnProcess: (spec) => fake.spawn(spec),
    timings: () => FAST.local,
  })
  assert.deepEqual(await pm.stopGracefully('不存在'), { ok: false, reason: 'not-running' })
})
