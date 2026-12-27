// 准备阶段:用假宿主起本机夹具进程，守住有序步骤、失败归属与超时。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PassThrough } from 'node:stream'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, runPrepare } from '../src/lib/prepare.mjs'
import { composeCommand, mergeEnv } from '../src/lib/targets.mjs'
import { targetIdOf } from '../src/lib/settings.mjs'

// 进程是否还活着(只用于测试断言)
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// 构建超时:孙进程的存活标记要排在这之后,才分得清「活过终止」与「写完才被杀」
const BUILD_TIMEOUT_MS = 5_000
const GRANDCHILD_MARK_DELAY_MS = BUILD_TIMEOUT_MS + 2_000

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄,测试收尾失败不影响结论
  }
}

const withService = async (fn, spawnWrap = (spec, fake) => fake.spawn(spec)) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prep-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  // 与生产装配同一套入口:设置存储 + 工作区 store,读走锁内 read、Agent 面走 scan
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => spawnWrap(spec, fake),
    loadWorkspace: (ws) => store.read(ws),
    workspaceStore: store,
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir, fake })
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
}

const waitState = async (service, runId, wanted, timeoutMs = 20000) => {
  const list = Array.isArray(wanted) ? wanted : [wanted]
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = service.runsState().runs.find(record => record.runId === runId)?.state ?? null
    if (list.includes(last)) return last
    await delay(50)
  }
  return last
}

const saveConfig = (service, workspace, configuration) =>
  service.runAction('config.save', { configuration }, { workspace })

test('ACC-WS-79 按运行记录读取单项显示字段，不返回命令及环境变量', async () => {
  await withService(async ({ service, workspace }) => {
    const configId = 'display-only'
    const saved = await saveConfig(service, workspace, {
      configId, label: '显示名称', command: process.execPath, args: ['-e', '1'], options: { cwd: workspace, env: { SAMPLE: 'example' } },
    })
    assert.equal(saved.ok, true)
    const { runId } = await service.runAction('start', { configId }, { workspace })
    assert.equal(await waitState(service, runId, 'exited'), 'exited')
    const reply = await service.readRunDisplay(runId)
    assert.equal(reply.ok, true)
    assert.ok(Number.isInteger(reply.config.order))
    assert.deepEqual(reply.config, { configId, label: '显示名称', group: 'by-ai', order: reply.config.order, hidden: false })
    assert.deepEqual(await service.readRunDisplay('missing'), { ok: false, code: 'run/not-found' })
  })
})

for (const prepare of [false, true]) test(`ACC-LOG-02 连续启动：${prepare ? '主命令拉起后由准备句柄再清空一次' : '无准备时只在取得名额后清空一次'}`, async () => {
  const { default: fs } = await import('node:fs/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  const { statSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  await withService(async ({ service, workspace, fake }) => {
    const configId = 'clear-once'
    const saved = await saveConfig(service, workspace, {
      configId, label: '单次清空', command: process.execPath, args: ['-e', 'console.log(333)'],
      options: { cwd: workspace, env: {} }, hooks: prepare ? [{ kind: 'script', command: 'echo 111' }, { kind: 'script', command: 'echo 222' }] : [],
    })
    assert.equal(saved.ok, true)
    const file = service.logPathOf({ configId, workspace })
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'old')
    const open = fs.open
    const spawn = fake.spawn.bind(fake)
    const events = []
    const output = []
    service.events.on('output', (runId, chunk) => output.push(chunk.buffer))
    fake.spawn = spec => {
      const child = spawn(spec)
      events.push(['启动', service.store.all()[0].runSeq])
      return child
    }
    fs.open = async (path, flags, ...args) => {
      if (path !== file) return open(path, flags, ...args)
      if (flags === 'r+') {
        const handle = await open(path, flags, ...args)
        events.push('打开写入句柄')
        const truncate = handle.truncate.bind(handle)
        handle.truncate = async length => {
          const before = statSync(file).size
          await truncate(length)
          events.push(['句柄清空', before, statSync(file).size])
        }
        return handle
      }
      if (flags !== 'w') return open(path, flags, ...args)
      const before = statSync(file).size
      const owner = service.queue.activeRunId()
      const handle = await open(path, flags, ...args)
      events.push([owner, before, statSync(file).size])
      return handle
    }
    syncBuiltinESMExports()
    try {
      for (const seq of prepare ? [1, 3] : [1, 2]) {
        events.length = 0
        output.length = 0
        const size = statSync(file).size
        const { runId } = await service.runAction('start', { configId }, { workspace })
        assert.equal(await waitState(service, runId, 'exited'), 'exited')
        assert.equal(service.recordOf(runId).runSeq, prepare ? seq + 1 : seq)
        const bytes = Buffer.concat(output)
        const main = Buffer.from('333\n')
        const expected = [[runId, size, 0], '打开写入句柄', ['启动', seq]]
        if (prepare) {
          assert.match(bytes.toString(), /^执行前置步骤 1\/2：脚本 .+\r?\n111\r?\n执行前置步骤 2\/2：脚本 .+\r?\n222\r?\n333\n$/)
          expected.push(['启动', seq], ['启动', seq], ['句柄清空', bytes.length - main.length, 0])
        } else {
          assert.deepEqual(bytes, main)
        }
        assert.deepEqual(events, expected)
        assert.deepEqual(await readFile(file), main)
      }
    } finally {
      fs.open = open
      syncBuiltinESMExports()
    }
  })
})

test('ACC-LOG-08 两条前置命令均占准备名额，主命令启动时已释放', async () => {
  await withService(async ({ service, workspace, fake }) => {
    const configId = 'slot'
    const saved = await saveConfig(service, workspace, {
      configId, label: '名额', command: process.execPath, args: ['-e', '1'],
      options: { cwd: workspace, env: {} }, hooks: [{ kind: 'script', command: 'echo first' }, { kind: 'script', command: 'echo second' }],
    })
    assert.equal(saved.ok, true)
    const observations = []
    const persist = service.store.persist.bind(service.store)
    const slots = []
    service.store.persist = id => {
      const [record] = service.store.all()
      if (record) slots.push([record.state, service.queue.activeRunId()])
      return persist(id)
    }
    const spawn = fake.spawn.bind(fake)
    fake.spawn = spec => {
      const [record] = service.store.all()
      observations.push([record.state, service.queue.activeRunId(), record.queuePosition])
      return spawn(spec)
    }
    const started = await service.runAction('start', { configId }, { workspace })
    assert.equal(started.ok, true)
    assert.equal(await waitState(service, started.runId, 'exited'), 'exited')
    assert.deepEqual(slots.find(([state]) => state === 'queued'), ['queued', null])
    assert.deepEqual(slots.find(([state]) => state === 'building'), ['building', started.runId])
    assert.deepEqual(slots.find(([state]) => state === 'starting'), ['starting', null])
    assert.deepEqual(observations, [
      ['building', started.runId, null],
      ['building', started.runId, null],
      ['starting', null, null],
    ])
  })
})

test('顺序:按 hooks 先构建再执行脚本,主命令最后', async () => {
  await withService(async ({ service, workspace }) => {
    const order = join(workspace, 'order.txt')
    const node = process.execPath
    const saved = await saveConfig(service, workspace, {
      configId: 'ord',
      label: '顺序',
      command: node,
      args: ['-e', 'require("fs").appendFileSync("order.txt","main\\n");setInterval(()=>{},1000)'],
      options: { cwd: workspace, env: {} },
      hooks: [
        { kind: 'build', command: node, args: ['-e', 'require("fs").appendFileSync("order.txt","build\\n")'] },
        { kind: 'script', command: `"${node}" -e "require('fs').appendFileSync('order.txt','before\\n')"` },
      ],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'ord' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitState(service, started.runId, 'running')
    assert.equal(state, 'running', `实际 ${state}`)
    let text = ''
    for (let attempt = 0; attempt < 100; attempt += 1) {
      text = await readFile(order, 'utf8')
      if (text.includes('main\n')) break
      await delay(30)
    }
    assert.equal(text, 'build\nbefore\nmain\n', JSON.stringify(text))
    await service.stop({ runId: started.runId })
  })
})

test('失败归属:构建非零退出落 failed-build,后续脚本不执行', async () => {
  await withService(async ({ service, workspace }) => {
    const marker = join(workspace, 'before-ran.txt')
    const node = process.execPath
    const saved = await saveConfig(service, workspace, {
      configId: 'bfail',
      label: '构建失败',
      command: node,
      args: ['-e', '1'],
      options: { cwd: workspace, env: {} },
      hooks: [
        { kind: 'build', command: `"${node}" -e "console.error('build-failed');process.exitCode=3"` },
        { kind: 'script', command: `"${node}" -e "require('fs').writeFileSync('before-ran.txt','yes')"` },
      ],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'bfail' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitState(service, started.runId, ['failed-build', 'failed-beforeRun', 'exited'])
    assert.equal(state, 'failed-build', `实际 ${state}`)
    const record = service.recordOf(started.runId)
    assert.equal(record.failureMark, 'failed-build')
    assert.equal(record.failureStage, 'build')
    assert.match(record.failureDetail, /退出码 3/)
    assert.equal(record.runSeq, 1)
    // 前一步失败后一步不执行
    await assert.rejects(readFile(marker, 'utf8'))
    const log = await service.readLog({ runId: started.runId })
    assert.equal(log.runSeq, 1)
    assert.match(log.lines[0].text, /^执行前置步骤 1\/2：编译 .+/)
    assert.deepEqual(log.lines.slice(1).map(line => line.text), ['build-failed'])
  })
})

test('ACC-LOG-06 首次清空代次为一，中断准备后保留已写日志', async () => {
  await withService(async ({ service, workspace }) => {
    const configId = 'interrupt-prep'
    const saved = await saveConfig(service, workspace, {
      configId, label: '中断准备', command: process.execPath, args: ['-e', '1'],
      options: { cwd: workspace, env: {} },
      hooks: [{ kind: 'script', command: `"${process.execPath}" -e "console.log('ready-for-stop',process.pid);setTimeout(()=>{},15000)"` }],
    })
    assert.equal(saved.ok, true)
    const pending = service.runAction('start', { configId }, { workspace })
    for (let i = 0; i < 200 && !service.store.all().length; i++) await delay(25)
    const { runId } = service.store.all()[0]
    assert.equal(await waitState(service, runId, 'building'), 'building')
    const record = service.recordOf(runId)
    assert.equal(record.cleared, true)
    assert.equal(record.runSeq, 1)
    const file = service.logPathOf(record)
    const ready = /^ready-for-stop (\d+)\r?\n/m
    let bytes = await readFile(file)
    for (let i = 0; i < 200 && !ready.test(bytes.toString()); i++) {
      await delay(25)
      bytes = await readFile(file)
    }
    assert.match(bytes.toString(), ready)
    const pid = Number(bytes.toString().match(ready)[1])
    assert.ok(pidAlive(pid))
    const stopped = await service.stop({ runId })
    assert.equal(pidAlive(pid), false)
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    await pending
    assert.equal(service.recordOf(runId), null)
    assert.deepEqual(await readFile(file), bytes)
    assert.match(bytes.toString(), /^执行前置步骤 1\/1：脚本 .+\r?\nready-for-stop \d+\r?\n$/)
  })
})

test('失败归属:beforeRun 非零退出落 failed-beforeRun', async () => {
  await withService(async ({ service, workspace }) => {
    const node = process.execPath
    const saved = await saveConfig(service, workspace, {
      configId: 'prfail',
      label: '前置失败',
      command: node,
      args: ['-e', '1'],
      options: { cwd: workspace, env: {} },
      hooks: [{ kind: 'script', command: `"${node}" -e "process.exit(4)"` }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'prfail' }, { workspace })
    const state = await waitState(service, started.runId, ['failed-build', 'failed-beforeRun', 'exited'])
    assert.equal(state, 'failed-beforeRun', `实际 ${state}`)
    assert.equal(service.recordOf(started.runId).cleared, true)
    assert.equal(service.recordOf(started.runId).runSeq, 1)
  })
})

for (const asyncFailure of [false, true]) test(`准备成功但主命令${asyncFailure ? '异步' : '同步'}拉起失败：不清空准备日志，保留失败详情`, async () => {
  await withService(async ({ service, workspace }) => {
    const configId = 'spawn-fail'
    const saved = await saveConfig(service, workspace, {
      configId, label: '拉起失败', command: process.execPath, args: ['-e', '1'],
      hooks: [{ kind: 'script', command: `"${process.execPath}" -e "console.log('prepared')"` }],
    })
    assert.equal(saved.ok, true)
    const { runId } = await service.runAction('start', { configId }, { workspace })
    assert.equal(await waitState(service, runId, ['failed-spawn', 'failed-beforeRun', 'exited']), 'failed-spawn')
    const record = service.recordOf(runId)
    assert.equal(record.runSeq, 1)
    assert.equal(record.failureStage, '拉起')
    assert.match(record.failureDetail, /主命令拉起失败/)
    const log = await service.readLog({ runId })
    assert.equal(log.runSeq, 1)
    assert.equal(await readFile(service.logPathOf(record), 'utf8'), '执行前置步骤 1/1：脚本 拉起失败\nprepared\n')
    assert.deepEqual(log.lines.map(line => line.text), ['执行前置步骤 1/1：脚本 拉起失败', 'prepared'])
  }, (spec, fake) => {
    if (!fake.spawned.length) return fake.spawn(spec)
    const error = Object.assign(new Error('主命令拉起失败'), { code: 'ENOENT' })
    if (!asyncFailure) throw error
    return { stdout: new PassThrough(), stderr: new PassThrough(), done: delay(20).then(() => { throw error }) }
  })
})

test('本地结构化 SDK 直接传参：静默运行后宿主才报告创建失败，仍能找回完整准备输出', async () => {
  const done = Promise.withResolvers()
  await withService(async ({ service, workspace }) => {
    const configId = 'sdk-launch'
    const saved = await saveConfig(service, workspace, {
      configId, label: '结构化启动', sdkProfileId: 'go',
      sdkValues: { output: process.execPath, programArgs: ['-e', '1'] },
      hooks: [{ kind: 'script', command: `"${process.execPath}" -e "console.log('prepared')"` }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const { runId } = await service.runAction('start', { configId }, { workspace })
    assert.equal(await waitState(service, runId, ['running', 'failed-beforeRun', 'failed-spawn']), 'running')
    const record = service.recordOf(runId)
    assert.equal(await readFile(service.logPathOf(record), 'utf8'), '')
    done.reject(Object.assign(new Error('SDK 拉起失败'), { code: 'ENOENT' }))
    assert.equal(await waitState(service, runId, ['failed-spawn', 'failed-exit']), 'failed-spawn')
    assert.equal(await readFile(service.logPathOf(record), 'utf8'), '执行前置步骤 1/1：脚本 结构化启动\nprepared\n')
    assert.deepEqual((await service.readLog({ runId })).lines.map(line => line.text), ['执行前置步骤 1/1：脚本 结构化启动', 'prepared'])
  }, (spec, fake) => {
    if (!fake.spawned.length) return fake.spawn(spec)
    assert.deepEqual(spec.argv, [process.execPath, '-e', '1'])
    return { stdout: new PassThrough(), stderr: new PassThrough(), done: done.promise, terminate: () => done.resolve({ exitCode: 1 }) }
  })
})

test('本地 SDK 释放准备日志副本时，两条管道的首块仍按抵达顺序入队', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough()
  const done = Promise.withResolvers(), closing = Promise.withResolvers(), release = Promise.withResolvers()
  const finish = () => { release.resolve(); stdout.end(); stderr.end(); done.resolve({ exitCode: 0 }) }
  await withService(async ({ service, workspace }) => {
    const configId = 'sdk-order'
    const saved = await saveConfig(service, workspace, {
      configId, label: '主日志顺序', sdkProfileId: 'go',
      sdkValues: { output: process.execPath, programArgs: ['-e', '1'] }, hooks: [{ kind: 'script', command: 'echo prepared' }],
    })
    assert.equal(saved.ok, true)
    const { runId } = await service.runAction('start', { configId }, { workspace })
    const writer = service.processes.writerOf(runId)
    const close = writer.finishStartup
    writer.finishStartup = async () => { closing.resolve(); await release.promise; await close() }
    try {
      stdout.write('A')
      await closing.promise
      stderr.write('B')
    } finally { finish() }
    assert.equal(await waitState(service, runId, 'exited'), 'exited')
    assert.equal(await readFile(service.logPathOf(service.recordOf(runId)), 'utf8'), 'AB')
  }, (spec, fake) => fake.spawned.length ? { stdout, stderr, done: done.promise, terminate: finish } : fake.spawn(spec))
})

test('准备阶段:build 实时写入日志，静默主命令一拉起即切换为空日志', async () => {
  await withService(async ({ service, workspace }) => {
    const node = process.execPath
    const configId = 'bout'
    const saved = await saveConfig(service, workspace, {
      configId,
      label: '构建输出',
      command: node,
      args: ['-e', 'setInterval(()=>{},1000)'],
      options: { cwd: workspace, env: {} },
      hooks: [{ kind: 'build', command: `"${node}" -e "console.log('build-line');const timer=setInterval(()=>{if(require('fs').existsSync('release'))clearInterval(timer)},25)"` }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const pending = service.runAction('start', { configId }, { workspace })
    const file = service.logPathOf({ workspace, configId })
    let bytes = ''
    for (let i = 0; i < 200 && !/^build-line$/m.test(bytes); i++) {
      await delay(25)
      bytes = await readFile(file, 'utf8').catch(() => '')
    }
    const [{ runId }] = service.store.all()
    const state = service.recordOf(runId).state
    const building = await service.readLog({ runId, limitLines: 100 })
    await writeFile(join(workspace, 'release'), '')
    const started = await pending
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(state, 'building')
    assert.equal(building.runSeq, 1)
    assert.ok(building.lines.some(line => line.text === 'build-line'))
    assert.equal(await waitState(service, runId, 'running'), 'running')
    assert.equal(service.recordOf(runId).runSeq, 2)
    assert.match(bytes, /^执行前置步骤 1\/1：编译 .+\r?\nbuild-line\n$/)
    assert.equal(await readFile(file, 'utf8'), '')
    const log = await service.readLog({ runId })
    assert.equal(log.runSeq, 2)
    assert.deepEqual(log.lines, [])
    assert.equal(log.totalBytes, 0)
    assert.equal(log.nextByte, 0)
    await service.stop({ runId })
  })
})

test('超时:build 跑到界后被制终止后仍落 failed-build', async () => {
  await withService(async ({ service, workspace, fake }) => {
    const node = process.execPath
    const saved = await saveConfig(service, workspace, {
      configId: 'btimeout',
      label: '构建超时',
      command: node,
      args: ['-e', '1'],
      options: { cwd: workspace, env: {} },
      // 睡 30 秒,但 1 秒就判超时
      hooks: [{ kind: 'build', command: `"${node}" -e "setTimeout(()=>{},30000)"`, timeoutMs: 1000 }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'btimeout' }, { workspace })
    const state = await waitState(service, started.runId, ['failed-build', 'exited'], 20000)
    assert.equal(state, 'failed-build', `实际 ${state}`)

    // 真实子进程收尾证据:超时之后等它退出,不许留活着的进程树
    const spawned = fake.spawned
    assert.ok(spawned.length > 0, '这次启动确实拉起了真实子进程')
    for (const child of spawned) {
      const exited = child.exitCode !== null || child.signalCode !== null
      assert.equal(exited, true, `子进程 ${child.pid} 在终态之后仍在运行`)
    }
  })
})

test('超时:build 的孙进程在终态后不再存活(整树范围)', async () => {
  await withService(async ({ service, workspace }) => {
    const node = process.execPath
    // 孙进程一启动就写下自己的 PID(ready),超时之后才写存活标记。
    // 两个文件分开:ready 证明孙进程真的起来了,alive 证明它有没有活过终止。
    // 标记必须晚于超时:否则看到的是「写完了才被杀」,测不出存活
    const readyFile = join(workspace, 'grandchild.pid')
    const aliveFile = join(workspace, 'grandchild-alive.txt')
    const grandchild = [
      `require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, String(process.pid))`,
      `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(aliveFile)},'alive'),${GRANDCHILD_MARK_DELAY_MS})`,
    ].join(';')
    // 脚本写成文件再执行:嵌套引号在 Windows 命令行里会被吃掉,写文件才能保证真的跑起来
    const grandchildFile = join(workspace, 'grandchild.js')
    const parentFile = join(workspace, 'parent.js')
    await writeFile(grandchildFile, grandchild)
    await writeFile(parentFile, [
      "const { spawn } = require('node:child_process')",
      `spawn(process.execPath, [${JSON.stringify(grandchildFile)}], { stdio: 'ignore' })`,
      'setTimeout(()=>{},30000)',
    ].join(String.fromCharCode(10)))
    const saved = await saveConfig(service, workspace, {
      configId: 'btree',
      label: '构建树超时',
      command: node,
      args: ['-e', '1'],
      options: { cwd: workspace, env: {} },
      hooks: [{ kind: 'build', command: `"${node}" "${parentFile}"`, timeoutMs: BUILD_TIMEOUT_MS }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'btree' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))

    // 先证明孙进程真的起来了:超时之前 ready 必须出现
    const readyBy = Date.now() + BUILD_TIMEOUT_MS + 5000
    let grandchildPid = null
    while (Date.now() < readyBy) {
      try {
        grandchildPid = Number((await readFile(readyFile, 'utf8')).trim())
        break
      } catch {
        await delay(50)
      }
    }
    assert.equal(Number.isInteger(grandchildPid) && grandchildPid > 0, true, '孙进程在超时前没有启动:这个用例没测到东西')

    const state = await waitState(service, started.runId, ['failed-build', 'exited'], 20000)
    assert.equal(state, 'failed-build', `实际 ${state}`)
    assert.equal(pidAlive(grandchildPid), false, `孙进程 ${grandchildPid} 在终态之后仍然存活`)

    // 再等过它写存活标记的时刻:整棵树被终止时这个文件不会出现
    await delay(GRANDCHILD_MARK_DELAY_MS + 1_000)
    let alive = false
    try {
      await readFile(aliveFile)
      alive = true
    } catch {
      alive = false
    }
    assert.equal(alive, false, '孙进程活过了终止并写了标记:杀树范围没有覆盖整棵树')
  })
})

test('runPrepare:空步骤直接成功', async () => {
  const result = await runPrepare({
    steps: [],
    makeInvocation: async () => ({ kind: 'direct', argv: [], env: {}, cwd: undefined }),
    spawnProcess: () => {
      throw new Error('不该被调用')
    },
    killTree: () => {},
    compose: (command, args) => composeCommand({ command, args, platform: 'posix' }),
  })
  assert.deepEqual(result, { ok: true })
})

test('ACC-LIFE-29 准备超时上界已到仍未退出时返回失败详情并带进程树残留标记', async () => {
  const { runPrepare } = await import('../src/lib/prepare.mjs')
  const result = await runPrepare({
    steps: [{ kind: 'build', command: 'stuck', timeoutMs: 5 }],
    makeInvocation: async composed => ({ kind: 'direct', argv: ['stuck'], cwd: '.', composed }),
    spawnProcess: () => ({ done: new Promise(() => {}), pid: 123, stdout: null, stderr: null }),
    killTree: () => {},
    onOutput: () => {},
    compose: command => command,
  })
  assert.equal(result.ok, false)
  assert.equal(result.phase, 'build')
  assert.equal(result.reason, 'timeout')
  assert.equal(result.treeAlive, true, '杀树预算耗尽后仍带残留标记')
  assert.match(result.detail, /手动检查/)
  // service.mjs 落状态在本文调用方，当前仅证明返回契约，不声称实时记录已落 failed-build。
})

test('ACC-LIFE-61 单次准备逐项执行 build 与 beforeRun，同次命令的承载参数一致', async () => {
  const { runPrepare } = await import('../src/lib/prepare.mjs')
  const invoked = []
  const carrier = { kind: 'carrier', argv: ['carrier', '--name', 'fixed-instance', 'sh', '-lc', 'step'], cwd: '/same', env: {} }
  const result = await runPrepare({
    steps: [{ kind: 'build', command: 'build', cwd: '/build' }, { kind: 'script', command: 'first', cwd: '/same' }, { kind: 'script', command: 'second', cwd: '/same' }],
    makeInvocation: async (command, cwd, slot) => {
      invoked.push([command, cwd, slot])
      return carrier
    },
    spawnProcess: spec => {
      assert.equal(spec.argv.includes('fixed-instance'), true, '传入同一承载命名参数')
      assert.equal(spec.env, carrier.env)
      return { done: Promise.resolve({ exitCode: 0, signal: null }), stdout: null, stderr: null }
    },
    killTree: () => {},
    onOutput: () => {},
    compose: command => command,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(invoked, [['build', '/build', 'build'], ['first', '/same', 'beforeRun'], ['second', '/same', 'beforeRun']])
})

test('准备超时:默认值不低于 1 秒', () => {
  assert.ok(DEFAULT_STEP_TIMEOUT_MS >= 1000, String(DEFAULT_STEP_TIMEOUT_MS))
})

test('命令行:POSIX 下参数整体包起来,里面的特殊字符不展开', () => {
  const composed = composeCommand({ command: 'echo hi', args: ['a b', '$HOME', '`id`'], platform: 'posix' })
  assert.equal(composed, `echo hi 'a b' '$HOME' '\`id\`'`)
  // 参数里的单引号折成 '\''
  assert.equal(composeCommand({ command: 'echo', args: ["it's"], platform: 'posix' }), `echo 'it'\\''s'`)
})

test('命令行:Windows 下参数按 cmd 规则加引号,内部引号写成两个', () => {
  // cmd 不认反斜杠转义,元素里的双引号要写成两个
  assert.equal(composeCommand({ command: 'node a.js', args: ['hello world'], platform: 'windows' }), 'node a.js "hello world"')
  assert.equal(composeCommand({ command: 'node a.js', args: ['say "hi"'], platform: 'windows' }), 'node a.js "say ""hi"""')
  // 不含特殊字符的参数不加引号
  assert.equal(composeCommand({ command: 'node a.js', args: ['plain'], platform: 'windows' }), 'node a.js plain')
  // 百分号在批处理中按字面传参,引用保留原参数边界
  assert.equal(composeCommand({ command: 'node a.js', args: ['%PATH%'], platform: 'windows' }), 'node a.js "%%PATH%%"')
  assert.equal(composeCommand({ command: 'node a.js', args: [''], platform: 'windows' }), 'node a.js ""')
})

test('环境叠加:SDK 的 bin 前置到 PATH,配置覆盖压过 SDK', () => {
  const merged = mergeEnv({
    base: { PATH: '/usr/bin', KEEP: '1' },
    sdk: { binDir: '/sdk/bin', env: { SDKVAR: 'on', SHARED: 'sdk' } },
    overrides: { SHARED: 'config' },
    platform: 'posix',
  })
  assert.equal(merged.PATH, '/sdk/bin:/usr/bin')
  assert.equal(merged.SDKVAR, 'on')
  assert.equal(merged.SHARED, 'config', '配置覆盖要压过 SDK')
  assert.equal(merged.KEEP, '1', '宿主环境要保留')
})

test('环境叠加:Windows 下 PATH 按不区分大小写找键', () => {
  const merged = mergeEnv({
    base: { Path: 'C:\\Windows' },
    sdk: { binDir: 'C:\\sdk\\bin', env: {} },
    overrides: {},
    platform: 'windows',
  })
  const keys = Object.keys(merged).filter((key) => key.toLowerCase() === 'path')
  assert.equal(keys.length, 1, JSON.stringify(keys))
  assert.equal(merged[keys[0]], 'C:\\sdk\\bin;C:\\Windows')
})

test('目标 ID:同参数同 ID,顺序不影响,名称不参与', () => {
  const a = targetIdOf('docker-local', { image: 'node:24', volumes: ['/a:/b:rw', '/c:/d:ro'], ports: ['8080:80'] })
  const b = targetIdOf('docker-local', { image: 'node:24', volumes: ['/c:/d:ro', '/a:/b:rw'], ports: ['8080:80'] })
  assert.equal(a, b, '参数顺序不能影响 ID')
  assert.equal(a.length, 16)
  const c = targetIdOf('docker-local', { image: 'node:25', volumes: ['/a:/b:rw', '/c:/d:ro'], ports: ['8080:80'] })
  assert.notEqual(a, c, '参数不同 ID 必须不同')
  const d = targetIdOf('docker-local', { image: 'node:24', cwd: '/w2', volumes: ['/a:/b:rw', '/c:/d:ro'], ports: ['8080:80'] })
  assert.equal(a, d, '运行路径不参与目标 ID')
})

test('beforeRun 的空白项是合法项:逐条交给执行器,按原顺序,成功步骤不中断', async () => {
  await withService(async ({ service, workspace }) => {
    const order = join(workspace, 'order.txt')
    const node = process.execPath
    // 每条有名字的命令各写一行;空白项交给外壳执行(空串退出码 0),不写行
    const step = (tag) => `"${node}" -e "require('fs').appendFileSync('order.txt','${tag}\\n')"`
    const saved = await saveConfig(service, workspace, {
      configId: 'blank',
      label: '空白项',
      command: node,
      args: ['-e', 'setInterval(()=>{},1000)'],
      options: { cwd: workspace, env: {} },
      hooks: [step('one'), '', '   ', step('two'), '\t', step('three')].map(command => ({ kind: 'script', command })),
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'blank' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitState(service, started.runId, 'running')
    assert.equal(state, 'running', `空白项不该阻断准备阶段,实际 ${state}`)
    await delay(300)
    const text = await readFile(order, 'utf8')
    assert.equal(text, 'one\ntwo\nthree\n', `三条命令都要执行且按原顺序,实际 ${JSON.stringify(text)}`)
    await service.stop({ runId: started.runId })
  })
})
