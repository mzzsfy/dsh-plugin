// ACC-AGENT-25 后半:放弃确认 → 再运行 → 旧进程续写同一份日志文件时,
// log 工具返回的 totalBytes 与 lines 都不含 DSH 写入位置之后的字节
// (写入位置之后的字节一律不读、不显示、不计入)。
//
// 走注入工具和真实服务，使用隔离临时目录。
// 夹具:不可终止的假子进程(同 stop-upper-bound.test.mjs 的挤占思路),其 stdout 由测试喂入;
// 已放弃确认的旧进程用直接追加文件末尾来模拟「旧进程继续往同一份文件里写」。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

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

const waitFor = async (fn, timeoutMs = 8000, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

// 假子进程:done 由 release() 放行(收尾),waitForExit 同步等待同一个 Promise。
// 进程管理器在「未 release」时确认不了退出:停止超时落 stop-unconfirmed-live。
const makeStuckChild = () => {
  let resolveExit = null
  const finished = new Promise((resolve) => {
    resolveExit = resolve
  })
  const stdout = new PassThrough()
  const child = {
    stdin: undefined,
    stdout,
    stderr: undefined,
    done: finished,
    terminate() {},
    waitForExit: async () => {
      await finished
      return true
    },
    control: undefined,
    collected: {},
  }
  return {
    child,
    push: (text) => {
      if (!stdout.destroyed) stdout.write(text)
    },
    // 收尾放行:进程「自己退出」,让 service.shutdown 的 stopAll 能落定
    release: () => {
      stdout.end()
      resolveExit({ exitCode: 0, signal: null })
    },
  }
}

// 记录每次启动对应的假子进程,让测试能往指定那一轮的 stdout 喂字节
const createFakeHost = () => {
  const spawned = []
  return {
    spawned,
    spawnProcess: () => {
      const stuck = makeStuckChild()
      spawned.push(stuck)
      return stuck.child
    },
  }
}

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agent-old-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const host = createFakeHost()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => host.spawnProcess(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 120, forceMs: 300 }),
  })
  await service.init()
  const [run, config] = createActionTools({
    call: async (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true }),
  })
  const inv = args => (args.action === 'config.save' ? config : run).execute(args, {})
  const teardown = async () => {
    for (const stuck of host.spawned) stuck.release()
    await service.shutdown().catch(() => {})
    await delay(50)
    await safeRm(dir)
  }
  return { dir, workspace, dataDir, settingsStore, store, host, service, inv, teardown }
}

const save = async (inv, configId, label) => {
  const saved = await inv({
    action: 'config.save',
    data: { configId, label, command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] },
  })
  assert.ok(saved.ok !== false, JSON.stringify(saved))
  return saved
}

test('ACC-AGENT-25 放弃确认后再运行,旧进程续写同一份日志文件:log 的 totalBytes 与 lines 排除 DSH 写入位置之后的字节', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'old25', '旧输出')

    // 运行 1:进入 running,喂一段第一轮的输出
    const first = await fx.inv({ action: 'start', id: 'old25' })
    assert.ok(first.ok !== false, JSON.stringify(first))
    const runId = first.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '第一轮进入 running')
    fx.host.spawned[0].push('first-tick\n')
    const firstOpened = await waitFor(async () => {
      const page = await fx.inv({ action: 'log', id: runId })
      return page.ok !== false && page.totalBytes > 0 ? page : null
    })
    assert.ok(firstOpened !== null, '第一轮日志可读')
    assert.ok(firstOpened.lines.some((text) => text.includes('first-tick')), '第一轮输出属于第一代')
    const firstWritten = fx.service.windowOf(fx.service.recordOf(runId)).writtenPos
    assert.equal(firstWritten, Buffer.byteLength('first-tick\n'), '第一代写入位置等于已写字节数')

    // 停不掉:强制停止发不出去(与 ACC-LIFE-12 同一手法),立即落 stop-unconfirmed-live
    fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.ok(stopped.ok !== false, JSON.stringify(stopped))
    assert.equal(stopped.outcome, 'stopUnconfirmedLive', JSON.stringify(stopped))
    assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')

    // 放弃确认:记录转 failed-exit 且带失败标记;旧进程仍在但 DSH 不再管理它
    const abandoned = await fx.inv({ action: 'run.abandon', id: runId, query: 'confirm=true' })
    assert.ok(abandoned.ok !== false, JSON.stringify(abandoned))
    assert.equal(abandoned.state, 'failed-exit', JSON.stringify(abandoned))
    assert.equal(fx.service.recordOf(runId).failureMark, 'failed-exit')
    assert.equal(fx.service.processes.isRunning(runId), false, '放弃确认后 DSH 不再监听旧进程')

    // 放弃确认之后、再运行之前:旧进程的 stdout 还被喂着字节,日志文件里已有它的续写
    fx.host.spawned[0].push('old-after-position\n')
    const logFile = fx.service.logPathOf(fx.service.recordOf(runId))
    // 旧进程续写:直接往同一份文件末尾追加(它的写入落点已不属于上一代的写入位置)
    await (async () => {
      const handle = await open(logFile, 'a')
      try {
        await handle.write(Buffer.from('old-after-position\n'), 0, Buffer.byteLength('old-after-position\n'), null)
      } finally {
        await handle.close()
      }
    })()

    // 再运行沿用配置日志位置，但旧编号不再指向新记录。
    const second = await fx.inv({ action: 'start', id: 'old25' })
    assert.ok(second.ok !== false, JSON.stringify(second))
    assert.notEqual(second.runId, runId)
    assert.ok(await waitFor(() => fx.service.recordOf(second.runId)?.state === 'running'), '第二轮进入 running')
    assert.equal((await fx.inv({ action: 'log', id: runId })).code, 'run/not-found')
    const secondRecord = fx.service.recordOf(second.runId)
    assert.ok(secondRecord.runSeq > first.runSeq, `runSeq 递增:${first.runSeq} → ${secondRecord.runSeq}`)
    assert.equal(secondRecord.cleared, true, '新一代已过清空点')

    // 第二轮喂自己的输出
    fx.host.spawned[1].push('second-tick\n')
    assert.ok(await waitFor(async () => {
      const page = await fx.inv({ action: 'log', id: second.runId })
      return page.ok !== false && page.lines.some((text) => text.includes('second-tick'))
    }), '第二轮输出进入本代日志')

    // 旧进程还在写同一份文件:它的续写位于新一代写入位置之后
    const record = fx.service.recordOf(second.runId)
    const writtenPos = fx.service.windowOf(record).writtenPos
    const extra = Buffer.from('old-after-position\n')
    await (async () => {
      const handle = await open(logFile, 'a')
      try {
        await handle.write(extra, 0, extra.length, null)
      } finally {
        await handle.close()
      }
    })()
    const fileStat = await stat(logFile)
    assert.ok(fileStat.size > writtenPos, `文件长度(${fileStat.size})应大于写入位置(${writtenPos})`)

    // log 工具:totalBytes 取 min(文件长度, 写入位置),lines 不返回写入位置之后的内容
    const opened = await fx.inv({ action: 'log', id: second.runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened))
    assert.equal(opened.totalBytes, writtenPos, `totalBytes 不含写入位置之后的字节:文件 ${fileStat.size} vs 写入位置 ${writtenPos}`)
    assert.equal(opened.lines.some((text) => text.includes('old-after-position')), false, '写入位置之后的续写不进入 lines')
    assert.equal(opened.lines.some((text) => text.includes('first-tick')), false, '上一代的字节不属于这一代')
    assert.equal(opened.lines.some((text) => text.includes('second-tick')), true, '本代输出可见')
    assert.equal(opened.totalLines, 1, 'totalLines 只按写入位置以内的内容计')

    // 游标越过写入位置:按越界处理,不读写入位置之后
    const beyond = await fx.inv({ action: 'log', id: second.runId, query: `afterByte=${writtenPos + 1}&runSeq=${opened.runSeq}` })
    assert.equal(beyond.ok, false, JSON.stringify(beyond))
    assert.equal(beyond.code, 'log/invalid-cursor', JSON.stringify(beyond))

    // 行号越过写入位置:按越界处理
    const beyondLine = await fx.inv({ action: 'log', id: second.runId, query: `beforeLine=${opened.totalLines + 1}&runSeq=${opened.runSeq}` })
    assert.equal(beyondLine.ok, false, JSON.stringify(beyondLine))
    assert.equal(beyondLine.code, 'log/invalid-cursor', JSON.stringify(beyondLine))
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-25 写入位置之后追加再多行也不计入:totalBytes 与 lines 均不包含', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'app25', '追加')
    const started = await fx.inv({ action: 'start', id: 'app25' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')
    fx.host.spawned[0].push('base\n')
    const readable = await waitFor(async () => {
      const page = await fx.inv({ action: 'log', id: runId })
      return page.ok !== false && page.totalBytes > 0 ? page : null
    })
    assert.ok(readable, `日志可读 记录=${JSON.stringify({ cleared: fx.service.recordOf(runId)?.cleared, state: fx.service.recordOf(runId)?.state, runSeq: fx.service.recordOf(runId)?.runSeq })}`)

    // 已放弃确认(与第一例同手法)之后,外部在写入位置之后追加多行
    fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    const abandoned = await fx.inv({ action: 'run.abandon', id: runId, query: 'confirm=true' })
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned))
    const logFile = fx.service.logPathOf(fx.service.recordOf(runId))
    const writtenBefore = fx.service.windowOf(fx.service.recordOf(runId)).writtenPos
    const tails = Buffer.from('EXTRA-1\nEXTRA-2\nEXTRA-3\n')
    const handle = await open(logFile, 'a')
    try {
      await handle.write(tails, 0, tails.length, null)
    } finally {
      await handle.close()
    }

    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened))
    assert.equal(opened.totalBytes, writtenBefore, 'totalBytes = 写入位置,不含追加字节')
    assert.equal(opened.lines.some((text) => text.includes('EXTRA-')), false, 'lines 不含写入位置之后的行')
    assert.deepEqual(opened.lines, ['base'])
    assert.equal(opened.totalLines, 1, 'totalLines 按写入位置以内的内容计')
  } finally {
    await fx.teardown()
  }
})
