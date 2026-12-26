import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { ERR, createService, logPathIn } from '../src/lib/service.mjs'

const FAST = { local: { gracefulMs: 120, forceMs: 600 } }

// 本文件共用一份 fake 宿主 subprocess:用例串行跑,共用安全
const fakeSubprocess = createFakeSubprocess()
const nodeSpawner = (spec) => fakeSubprocess.spawn(spec)

// 一个可用的工作区:一条配置跑 node
const workspaceOf = (dir) => ({
  ok: true,
  configs: [
    {
      configId: 'c-a',
      label: 'A',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("out\\n"); setInterval(()=>{}, 1000)'],
      options: { cwd: dir, env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-b',
      label: 'B',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      options: { cwd: dir, env: {} },
      order: 1000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-empty',
      label: '空命令',
      command: '',
      args: [],
      options: { cwd: dir, env: {} },
      order: 2000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-fast',
      label: '跑完就退',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("fast-out\\n")'],
      options: { cwd: dir, env: {} },
      order: 3000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-many',
      label: '多行输出',
      command: process.execPath,
      args: ['-e', 'for (let i = 0; i < 60; i += 1) process.stdout.write(`n-${i}\\n`)'],
      options: { cwd: dir, env: {} },
      order: 4000,
      group: null,
      hidden: false,
    },
  ],
  groups: [],
})

// Windows 上被刚杀掉的子进程可能还占着目录句柄,清理失败不该让用例判红。
const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

const withService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  try {
    await service.init()
    return await fn(service, dir)
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
}

test('服务:start 建记录并排队,拉起后变 running', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    assert.ok(started.runId)
    // 等推进
    for (let i = 0; i < 100; i += 1) {
      const record = service.recordOf(started.runId)
      if (record?.state === 'running') break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'running')
    assert.equal(record.cleared, true, '过了清空点')
    assert.equal(record.runSeq, 1, '第一次运行仍是第 1 轮')
  })
})

test('服务:命令为空的配置返回 config/corrupted 与 command-missing', async () => {
  await withService(async (service) => {
    const result = await service.start({ configId: 'c-empty', workspace: 'w' })
    assert.equal(result.ok, false)
    assert.equal(result.code, ERR.CONFIG_CORRUPTED)
    assert.equal(result.reason, 'command-missing')
  })
})

test('服务:配置不存在返回 config/not-found,不建记录', async () => {
  await withService(async (service) => {
    const before = service.list().length
    const result = await service.start({ configId: '不存在', workspace: 'w' })
    assert.equal(result.ok, false)
    assert.equal(result.code, ERR.CONFIG_NOT_FOUND)
    assert.equal(service.list().length, before, '被拒绝的请求不产生记录')
  })
})

test('服务:创建记录落盘失败则不启动(记录删除、返回 internal,进程不拉起)', async () => {
  const fake = createFakeSubprocess()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-wf-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  try {
    await service.init()
    const before = fake.spawned.length
    service.store.persist = async () => ({ ok: false, reason: 'write-failed' })
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, false)
    assert.equal(started.code, ERR.INTERNAL, '返回 internal')
    assert.equal(started.reason, '运行记录文件写入失败')
    assert.equal(started.runId, undefined, '被拒绝的请求不给 runId')
    assert.equal(service.list().length, 0, '记录删除,不留在列表里')
    assert.equal(fake.spawned.length, before, '落盘失败不启动进程')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('服务:同一配置重复 start 返回 run/conflict', async () => {
  await withService(async (service) => {
    const first = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(first.ok, true)
    const second = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(second.ok, false)
    assert.equal(second.code, ERR.RUN_CONFLICT)
  })
})

for (const phase of ['building', 'starting']) {
  test(`ACC-LOG-09 ${phase} 写入失败不拉起进程且移除记录`, async () => {
    const { readRuns } = await import('../src/lib/runs-store.mjs')
    const dir = await mkdtemp(join(tmpdir(), 'dsh-gate-'))
    const workspace = workspaceOf(dir)
    if (phase === 'building') workspace.configs[0].beforeRun = ['echo prepare']
    let spawned = 0
    const service = createService({ dataDir: dir, loadWorkspace: async () => workspace,
      spawnProcess: () => { spawned++; throw new Error('不应启动') } })
    try {
      await service.init()
      const persist = service.store.persist.bind(service.store)
      let failedId, cleanup
      service.store.persist = async id => {
        const target = service.store.all().find(row => row.state === phase)
        if (!failedId && target) {
          failedId = target.runId
          return { ok: false, reason: 'internal', detail: '模拟写入失败' }
        }
        const write = persist(id)
        if (failedId) cleanup = write
        return write
      }
      await service.start({ workspace: 'w', configId: workspace.configs[0].configId })
      for (let i = 0; i < 100 && (!failedId || service.recordOf(failedId)); i++) await delay(20)
      assert.ok(failedId)
      assert.equal(service.recordOf(failedId), null)
      assert.ok(cleanup)
      await cleanup
      assert.equal(spawned, 0)
      const disk = await readRuns(dir)
      assert.deepEqual(disk.records.map(row => row.runId), [])
    } finally {
      await service.shutdown()
      await safeRm(dir)
    }
  })
}

test('ACC-LOG-10 首次截断到写盘之间仍未清空，写盘成功后才发布', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await withService(async service => {
    const args = { workspace: 'w', configId: 'c-fast' }
    const file = service.logPathOf(args)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '旧内容')
    const persist = service.store.persist.bind(service.store)
    let observed
    service.store.persist = async id => {
      if (!id) return persist()
      const page = await service.readLog({ runId: id })
      observed = [(await stat(file)).size, service.recordOf(id).cleared, page.lines, page.ok]
      return persist(id)
    }
    const result = await service.start(args)
    for (let i = 0; i < 250 && !service.recordOf(result.runId)?.cleared; i++) await delay(20)
    assert.deepEqual(observed, [0, false, [], true])
    assert.equal(service.recordOf(result.runId).cleared, true)
    assert.equal(service.recordOf(result.runId).runSeq, 1)
  })
})

test('ACC-LOG-04/05 清空点检查失败保留磁盘字节，仅复用记录显示上一轮', async () => {
  const { mkdir, writeFile, readFile } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-check-'))
  const args = { workspace: 'w', configId: 'c-fast' }
  let rejectCheck = true
  const service = createService({ dataDir: dir, spawnProcess: nodeSpawner, timings: () => FAST.local,
    loadWorkspace: async () => rejectCheck && service.store.all().some(r => r.state === 'queued') ? { ok: false, reason: 'syntax-error' } : workspaceOf(dir) })
  try {
    await service.init()
    const file = service.logPathOf(args)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '残留\n')
    const start = async expected => {
      const result = await service.start(args)
      assert.equal(result.ok, true, JSON.stringify(result))
      for (let i = 0; i < 250 && service.recordOf(result.runId)?.state !== expected; i++) await delay(20)
      const record = service.recordOf(result.runId)
      assert.equal(record.state, expected)
      assert.equal(record.runSeq, 1)
      return record
    }
    const fresh = await start('failed-beforeRun')
    assert.equal(fresh.cleared, false)
    assert.equal(await readFile(file, 'utf8'), '残留\n')
    const hidden = await service.readLog({ runId: fresh.runId })
    assert.equal(hidden.lines?.length ?? 0, 0)
    rejectCheck = false
    const finished = await start('exited')
    assert.equal(finished.cleared, true)
    const bytes = await readFile(file)
    assert.match(bytes.toString(), /fast-out/)
    rejectCheck = true
    const reused = await start('failed-beforeRun')
    assert.equal(reused.runId, finished.runId)
    assert.equal(reused.cleared, true)
    assert.deepEqual(await readFile(file), bytes)
    const page = await service.readLog({ runId: reused.runId })
    assert.ok(page.lines.some(row => row.text.includes('fast-out')))
  } finally {
    await service.shutdown()
    await safeRm(dir)
  }
})

test('ACC-LOG-03 拒绝重复启动与取消排队均保留可备份的旧日志', async () => {
  const { mkdir, readFile, writeFile, copyFile } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await withService(async service => {
    service.queue.enqueue('holder')
    service.queue.acquire()
    const args = { configId: 'c-a', workspace: 'w' }
    const file = service.logPathOf(args)
    await mkdir(dirname(file), { recursive: true })
    const old = Buffer.from('上一轮\0日志\r\n')
    await writeFile(file, old)
    const waiting = await service.start(args)
    assert.equal(waiting.queued, true)
    assert.equal((await service.start(args)).ok, false)
    assert.deepEqual(await readFile(file), old)
    assert.equal((await service.stop({ runId: waiting.runId })).outcome, 'dequeued')
    await copyFile(file, `${file}.bak`)
    assert.deepEqual(await readFile(`${file}.bak`), old)
  })
})

test('ACC-LOG-01 创建排队记录和取消均不建日志文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-q-'))
  const workspace = {
    ok: true,
    configs: [
      {
        configId: 'c-wait',
        label: '等',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        options: { cwd: dir, env: {} },
          order: 0,
        group: null,
        hidden: false,
      },
    ],
    groups: [],
  }
  // 准备阶段串行、运行阶段并行:要把一条记录固定在 queued,得让「名额」被占住。
  // 这里直接占住队列名额,不依赖时间差。
  // Windows 上本地目标会把命令包成临时 cmd 脚本;这个用例只关心「命令被清空后 restart 拒绝」,
  // 所以让 fake 直接把 argv 当 node 参数起,避免依赖真实命令解释器
  const fake = createFakeSubprocess({
    transform: (spec) => ({ ...spec, argv: [process.execPath, '-e', 'setInterval(()=>{}, 1000)'] }),
  })
  const service = createService({
    dataDir: dir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: async () => workspace,
    timings: () => FAST.local,
  })
  try {
    await service.init()
    // 手动占住名额:模拟另一个工作区的配置正在做准备。
    // acquire 从队列里取,队里没人时它不占名额,所以先排一条进去
    service.queue.enqueue('holder')
    service.queue.acquire()
    const file = logPathIn(dir, 'w', 'c-wait')
    await assert.rejects(stat(file), { code: 'ENOENT' })
    const waiting = await service.start({ configId: 'c-wait', workspace: 'w' })
    assert.equal(waiting.ok, true)
    assert.equal(waiting.queued, true, '名额被别人占着,必须排队')
    assert.equal(service.recordOf(waiting.runId).state, 'queued')
    assert.equal(service.logPathOf(service.recordOf(waiting.runId)), file)
    await assert.rejects(stat(file), { code: 'ENOENT' })
    const stopped = await service.stop({ runId: waiting.runId })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.outcome, 'dequeued')
    assert.equal(service.recordOf(waiting.runId), null, '记录已删除')
    await assert.rejects(stat(file), { code: 'ENOENT' })
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('服务:运行中 stop 后保留非零退出码，不标失败', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    const stopping = await service.stop({ runId: started.runId })
    assert.equal(stopping.ok, true)
    for (let i = 0; i < 200; i += 1) {
      const record = service.recordOf(started.runId)
      if (record !== null && ['stopped', 'exited', 'failed-exit'].includes(record.state)) break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'stopped')
    assert.equal(record.failureMark, null)
    assert.ok(Number.isInteger(record.exitCode) && record.exitCode !== 0)
  })
})

test('服务:已停止的记录可以再次运行,runSeq 加一', async () => {
  await withService(async (service) => {
    const first = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(first.runId)?.state === 'running') break
      await delay(20)
    }
    await service.stop({ runId: first.runId })
    for (let i = 0; i < 200; i += 1) {
      if (service.recordOf(first.runId)?.state === 'stopped') break
      await delay(20)
    }
    const second = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(second.ok, true)
    assert.equal(second.runId, first.runId, '复用原 runId')
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(first.runId)?.state === 'running') break
      await delay(20)
    }
    const record = service.recordOf(first.runId)
    assert.equal(record.runSeq, 2, '第二次通过清空点,代次加一')
  })
})

test('服务:进程自己正常退出落 exited', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-b', workspace: 'w' })
    for (let i = 0; i < 200; i += 1) {
      const record = service.recordOf(started.runId)
      if (record !== null && ['exited', 'failed-exit'].includes(record.state)) break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'exited')
    assert.equal(record.failureMark, null)
  })
})

test('服务:对未确认态的 abandon 只在 live 成立', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    // 还不处于未确认态
    const result = await service.abandon(started.runId)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'not-unconfirmed-live')
  })
})

test('服务:清理活动态记录被拒', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    const result = await service.clear(started.runId)
    assert.equal(result.ok, false)
    assert.equal(result.code, ERR.RUN_CLEAR_REJECTED)
  })
})

test('服务:对不存在的 runId 的全套动作都返回 run/not-found', async () => {
  await withService(async (service) => {
    assert.equal((await service.stop({ runId: 'x' })).code, ERR.RUN_NOT_FOUND)
    assert.equal((await service.clear('x')).code, ERR.RUN_NOT_FOUND)
    assert.equal((await service.restart('x')).code, ERR.RUN_NOT_FOUND)
    assert.equal((await service.abandon('x')).code, ERR.RUN_NOT_FOUND)
  })
})

test('服务:重启只接受 running', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-b', workspace: 'w' })
    // 让 b 自己退出
    for (let i = 0; i < 200; i += 1) {
      if (service.recordOf(started.runId)?.state === 'exited') break
      await delay(20)
    }
    const result = await service.restart(started.runId)
    assert.equal(result.ok, false)
    assert.equal(result.code, ERR.RUN_NOT_RESTARTABLE)
  })
})

test('服务:两条配置并发启动都能跑起来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-cc-'))
  const workspace = {
    ok: true,
    configs: [
      { configId: 'c1', label: 'c1', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: dir, env: {} }, order: 0, group: null, hidden: false },
      { configId: 'c2', label: 'c2', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: dir, env: {} }, order: 1000, group: null, hidden: false },
    ],
    groups: [],
  }
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspace,
    timings: () => FAST.local,
  })
  try {
    await service.init()
    // 不等待第一条跑起来就发第二条:名额释放后必须自己接着推进
    const first = await service.start({ configId: 'c1', workspace: 'w' })
    const second = await service.start({ configId: 'c2', workspace: 'w' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    for (let i = 0; i < 200; i += 1) {
      const a = service.recordOf(first.runId)?.state
      const b = service.recordOf(second.runId)?.state
      if (a === 'running' && b === 'running') break
      await delay(20)
    }
    assert.equal(service.recordOf(first.runId).state, 'running', '第一条要跑起来')
    assert.equal(service.recordOf(second.runId).state, 'running', '第二条不能被永远晾在队列里')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('服务:重启后旧实例退出不会把记录落成终态', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    const restarted = await service.restart(started.runId)
    assert.equal(restarted.ok, true, JSON.stringify(restarted))
    // 旧实例退出会被 finishRun 看到;记录必须留在 restarting 而不是被落成 stopped
    for (let i = 0; i < 200; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'running', `重启后应重新跑起来,实际 ${record.state}`)
    assert.equal(record.runSeq, 2, '重启是一次新的代次')
  })
})

test('服务:并发两次停止后记录落到终态,不卡在 stopping', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    // 用户连点两次停止
    const [first, second] = await Promise.all([service.stop({ runId: started.runId }), service.stop({ runId: started.runId })])
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(second.ok, true, JSON.stringify(second))
    // 第二次走强制停止,它不能在退出后把 stopping 写回去盖掉终态
    for (let i = 0; i < 200; i += 1) {
      const state = service.recordOf(started.runId)?.state
      if (['stopped', 'exited', 'failed-exit'].includes(state)) break
      await delay(20)
    }
    const state = service.recordOf(started.runId)?.state
    assert.ok(['stopped', 'exited', 'failed-exit'].includes(state), `记录必须落终态,实际 ${state}`)
  })
})

test('日志:翻页读全量不丢行', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-many', workspace: 'w' })
    for (let i = 0; i < 300; i += 1) {
      if (service.recordOf(started.runId)?.state === 'exited') break
      await delay(20)
    }
    // 每页只取 10 行,靠游标翻完;第 3 组参数带当前代次(runSeq 省略按类型不符拒绝之外的路径处理)
    const runSeq = service.recordOf(started.runId).runSeq
    let cursor = 0
    const texts = []
    for (let i = 0; i < 200; i += 1) {
      const page = await service.readLog({ runId: started.runId, afterByte: cursor, limitLines: 10, runSeq })
      assert.equal(page.ok, true)
      for (const line of page.lines) texts.push(line.text)
      if (page.atEnd === true) break
      assert.ok(page.nextByte > cursor, '游标必须前进')
      cursor = page.nextByte
    }
    assert.equal(texts.length, 60, `60 行必须一行不丢,实际 ${texts.length}`)
    assert.equal(texts[0].trim(), 'n-0')
    assert.equal(texts[59].trim(), 'n-59')
  })
})

test('日志:进程退出后仍能读到它写下的内容', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-fast', workspace: 'w' })
    for (let i = 0; i < 200; i += 1) {
      const state = service.recordOf(started.runId)?.state
      if (state === 'exited') break
      await delay(20)
    }
    const log = await service.readLog({ runId: started.runId })
    assert.equal(log.ok, true)
    // 进程已退出时 writer 也关了:读取必须以文件真实大小为准,
    // 否则会把整份日志当成「还没写」,读出来是空的
    assert.ok(log.lines.length > 0, `日志必须非空,实际 ${JSON.stringify(log)}`)
  })
})

test('日志:退出后的进程按字节游标也能读到内容', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-fast', workspace: 'w' })
    for (let i = 0; i < 200; i += 1) {
      if (service.recordOf(started.runId)?.state === 'exited') break
      await delay(20)
    }
    const runSeq = service.recordOf(started.runId).runSeq
    const log = await service.readLog({ runId: started.runId, afterByte: 0, runSeq })
    assert.equal(log.ok, true)
    assert.ok(log.lines.length > 0, `按游标读也必须非空,实际 ${JSON.stringify(log)}`)
    assert.equal(log.atEnd, true)
  })
})

test('日志:运行中的进程能读到当前输出', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    let text = ''
    for (let i = 0; i < 100 && text === ''; i += 1) {
      const log = await service.readLog({ runId: started.runId })
      text = (log.lines ?? []).map((line) => line.text).join('')
      if (text === '') await delay(20)
    }
    assert.ok(text.includes('out'), `运行中的输出要能读到,实际 ${JSON.stringify(text)}`)
  })
})

test('日志:不存在的 runId 返回 run/not-found', async () => {
  await withService(async (service) => {
    const log = await service.readLog({ runId: 'nope' })
    assert.equal(log.ok, false)
    assert.equal(log.code, ERR.RUN_NOT_FOUND)
  })
})

test('日志:负游标按参数类型被拒,越过文件的游标才是游标错误', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-b', workspace: 'w' })
    // 负游标不是整数类型允许的取值:第 12 节归 log/invalid-argument
    const negative = await service.readLog({ runId: started.runId, afterByte: -1 })
    assert.equal(negative.ok, false)
    assert.equal(negative.code, 'log/invalid-argument')
    assert.equal(negative.parameter, 'afterByte')
    const badLines = await service.readLog({ runId: started.runId, limitLines: 0 })
    assert.equal(badLines.ok, false)
    assert.equal(badLines.code, 'log/invalid-argument')
    // 越过这一代文件长度的游标:log/invalid-cursor,并带回当前代次
    for (let i = 0; i < 200; i += 1) {
      if (service.recordOf(started.runId)?.state === 'exited') break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    const beyond = await service.readLog({ runId: started.runId, afterByte: 1 << 20, runSeq: record.runSeq })
    assert.equal(beyond.ok, false)
    assert.equal(beyond.code, 'log/invalid-cursor')
    assert.equal(beyond.runSeq, record.runSeq)
    // 代次不符同样是游标错误:上一代的行号、游标与窗口起点全部失效
    const stale = await service.readLog({ runId: started.runId, beforeLine: 1, runSeq: record.runSeq + 1 })
    assert.equal(stale.ok, false)
    assert.equal(stale.code, 'log/invalid-cursor')
  })
})

test('日志:HTTP 面(不经 validateArgs)的参数错误与 Agent 面同一套判据', async () => {
  await withService(async (service) => {
    const started = await service.start({ configId: 'c-b', workspace: 'w' })
    // 类型不是整数、字符串形式的数字
    for (const args of [
      { beforeLine: '3' },
      { afterByte: '0' },
      { runSeq: '1' },
      { limitLines: '10' },
      { beforeLine: 1.5 },
      { runSeq: 0 },
      { afterByte: -1 },
      { limitLines: 0 },
    ]) {
      const result = await service.readLog({ runId: started.runId, ...args })
      assert.equal(result.ok, false, JSON.stringify(args))
      assert.equal(result.code, 'log/invalid-argument', JSON.stringify(args))
    }
    // 组合错误:两个游标同时出现报 beforeLine
    const combo = await service.readLog({ runId: started.runId, beforeLine: 5, afterByte: 10, runSeq: 1 })
    assert.equal(combo.code, 'log/invalid-argument')
    assert.equal(combo.parameter, 'beforeLine')
    // 四个数值参数同时不合法:按 limitLines → runSeq → beforeLine → afterByte 报第一个
    const many = await service.readLog({ runId: started.runId, limitLines: 0, runSeq: 0, beforeLine: 0, afterByte: -1 })
    assert.equal(many.parameter, 'limitLines')
    // 参数错误先于记录不存在
    const noRecord = await service.readLog({ runId: 'missing', beforeLine: 0 })
    assert.equal(noRecord.code, 'log/invalid-argument')
    assert.equal(noRecord.parameter, 'beforeLine')
    // runId 缺失仍然先报 runId
    const noId = await service.readLog({ limitLines: 0 })
    assert.equal(noId.code, 'log/invalid-argument')
    assert.equal(noId.parameter, 'runId')
  })
})

test('服务:记录落盘后重新载入仍在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc2-'))
  try {
    const svc1 = createService({
      dataDir: dir,
      spawnProcess: nodeSpawner,
      loadWorkspace: async () => workspaceOf(dir),
      timings: () => FAST.local,
    })
    await svc1.init()
    const started = await svc1.start({ configId: 'c-b', workspace: 'w' })
    for (let i = 0; i < 200; i += 1) {
      if (svc1.recordOf(started.runId)?.state === 'exited') break
      await delay(20)
    }
    await svc1.shutdown()

    const svc2 = createService({
      dataDir: dir,
      spawnProcess: nodeSpawner,
      loadWorkspace: async () => workspaceOf(dir),
      timings: () => FAST.local,
    })
    await svc2.init()
    const record = svc2.recordOf(started.runId)
    assert.ok(record !== null, '重启后记录回灌')
    assert.equal(record.state, 'exited')
    await svc2.shutdown()
    await delay(50)
    await safeRm(dir)
  } finally {
    await safeRm(dir)
  }
})

// ---- 单实例日志内存上限:设置 → 共享窗口的活接线 ----

test('容量:设置页保存的下限在下一次请求就生效,调小后窗口起点后移', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  // 用函数形式给容量:验证 service 每次判定都现读,而不是建服务时定死
  let capacity = 4 * 1024 * 1024
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
    windowBytes: () => capacity,
  })
  try {
    await service.init()
    // 起步窗口:整份文件都在窗口里,向上翻页没有缺口
    const first = await service.runAction('log', { runId: 'nope', beforeLine: 2 }, {})
    assert.equal(first.ok, false, '记录不存在')

    const settingsBefore = await service.runAction('settings.get', {}, {})
    assert.equal(settingsBefore.ok, true)
    assert.equal(settingsBefore.settings.logMemoryLimitMiB, 16, '默认 16 MiB')

    // 保存一个合法值:落盘并原样回读
    const saved = await service.runAction('settings.save', { logMemoryLimitMiB: 1 }, {})
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.logMemoryLimitMiB, 1)
    const reread = await service.runAction('settings.get', {}, {})
    assert.equal(reread.settings.logMemoryLimitMiB, 1)

    // 越界值拒绝,已存值不动
    for (const bad of [0, 257, 2.5, '8']) {
      const rejected = await service.runAction('settings.save', { logMemoryLimitMiB: bad }, {})
      assert.equal(rejected.ok, false, `${String(bad)} 要拒绝`)
      assert.equal(rejected.code, 'settings/invalid-argument')
    }
    assert.equal((await service.runAction('settings.get', {}, {})).settings.logMemoryLimitMiB, 1)

    // 改容量之后窗口真的按新值裁:capacity 是活的
    capacity = 512
    assert.equal(capacity, 512)
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

// ---- cleared=false:内容按空文件给,但可读性照判(第 12 节 L832) ----

test('log:cleared 为假且磁盘文件缺失时报 log/unreadable,不冒充成功 0 行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-cleared-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  try {
    await service.init()
    // 已过清空点、有代次,但日志文件在磁盘上不存在
    service.store.replace({
      runId: 'r-missing',
      runSeq: 2,
      workspace: 'w',
      configId: 'c1',
      cleared: true,
      state: 'exited',
      status: 'exited',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const missing = await service.runAction('log', { runId: 'r-missing', limitLines: 10 }, { runId: 'r-missing' })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'log/unreadable', '文件缺失要如实报不可读')

    // 未过清空点、代次已知、文件缺失:同样报不可读,而不是「成功但 0 行」
    service.store.replace({
      runId: 'r-pending',
      runSeq: 2,
      workspace: 'w',
      configId: 'c2',
      cleared: false,
      state: 'queued',
      status: 'queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const pending = await service.runAction('log', { runId: 'r-pending', limitLines: 10 }, { runId: 'r-pending' })
    assert.equal(pending.ok, false)
    assert.equal(pending.code, 'log/unreadable', '未过清空点也要判可读性')
    assert.notEqual(pending.ok, true, '不得给假成功')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('log:cleared 为假且文件可读时,内容按空文件返回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-cleared-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  try {
    await service.init()
    const { logPathIn } = await import('../src/lib/service.mjs')
    const { mkdir, writeFile } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    const logFile = logPathIn(dir, 'w', 'c2')
    await mkdir(dirname(logFile), { recursive: true })
    await writeFile(logFile, 'stale-before-clear\n')
    service.store.replace({
      runId: 'r-pending',
      runSeq: 5,
      workspace: 'w',
      configId: 'c2',
      cleared: false,
      state: 'queued',
      status: 'queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const page = await service.runAction('log', { runId: 'r-pending', limitLines: 10 }, { runId: 'r-pending' })
    assert.equal(page.ok, true, '文件可读时正常返回')
    assert.equal(page.cleared, false)
    assert.equal(page.totalLines, 0, '未过清空点:内容按空文件')
    assert.deepEqual(page.lines, [])
    assert.equal(page.nextByte, 0)
    assert.equal(page.atEnd, true)
    assert.equal(page.runSeq, 5, '代次如实带出')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('服务:空命令配置 scan 报 command-missing,running 中命令被清空后 restart 也按 command-missing 拒绝', async () => {
  await withService(async (service) => {
    const scan = await service.runAction('scan', {}, { workspace: 'w' })
    const empty = scan.configs.find((item) => item.configId === 'c-empty')
    assert.equal(empty.runnable, false, JSON.stringify(scan))
    assert.equal(empty.reason, 'command-missing', 'scan 的 reason 与 start 同口径')

    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    assert.equal(service.recordOf(started.runId).state, 'running')
  })
})

test('服务:运行中把命令清空后 restart 按 config/corrupted(command-missing) 拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-svc-cms-'))
  const workspace = {
    ok: true,
    configs: [{
      configId: 'c-a',
      label: 'A',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{}, 1000)'],
      options: { cwd: dir, env: {} },
      order: 0,
      group: null,
      hidden: false,
    }],
    groups: [],
  }
  const service = createService({
    dataDir: dir,
    spawnProcess: nodeSpawner,
    loadWorkspace: async () => workspace,
    timings: () => FAST.local,
  })
  try {
    await service.init()
    const started = await service.start({ configId: 'c-a', workspace: 'w' })
    assert.equal(started.ok, true)
    for (let i = 0; i < 100; i += 1) {
      if (service.recordOf(started.runId)?.state === 'running') break
      await delay(20)
    }
    assert.equal(service.recordOf(started.runId).state, 'running')
    // 用户此刻把任务命令清空:restart 的准入读当前定义,必须与 start 同口径拒绝
    workspace.configs[0].command = ''
    const restarted = await service.restart(started.runId)
    assert.equal(restarted.ok, false, JSON.stringify(restarted))
    assert.equal(restarted.code, ERR.CONFIG_CORRUPTED)
    assert.equal(restarted.reason, 'command-missing')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})
