// 第 7 节帧协议:三种帧、终结帧四种原因、恢复帧三键、订阅与续发。
// 这一组用例直接从服务层起:帧的广播、保留窗口、订阅连接都以服务实例为准。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EventEmitter } from 'node:events'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createFrameSource, createFrameHub, FRAME_KINDS, END_REASONS, RECOVERY_KEYS, STATE_FRAME_FIELDS } from '../src/lib/frames.mjs'
import { createFrameWindow, WINDOW_BYTES, FRAME_MAX_BYTES } from '../src/lib/frame-buffer.mjs'
import { badgeOf } from '../src/lib/state.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const FAST = { local: { gracefulMs: 120, forceMs: 600 } }
const fakeSubprocess = createFakeSubprocess()

// 一条可用的工作区:三条配置,分别用来「一直跑」「跑完就退」「等一会儿再退」
const workspaceOf = (dir) => ({
  ok: true,
  configs: [
    {
      configId: 'c-live',
      label: '一直跑',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("hello\\n"); setInterval(()=>{}, 1000)'],
      options: { cwd: dir, env: {} },
      order: 0,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-done',
      label: '跑完就退',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("done\\n")'],
      options: { cwd: dir, env: {} },
      order: 1000,
      group: null,
      hidden: false,
    },
    {
      configId: 'c-noexec',
      label: '起不来',
      command: join(dir, '不存在的可执行文件'),
      args: [],
      options: { cwd: dir, env: {} },
      order: 2000,
      group: null,
      hidden: false,
    },
  ],
  groups: [],
})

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

// 收集帧:订上帧源,把每一帧按到达顺序记下来
// 订阅请求与响应的最小替身:只提供 SSE 需要的那几个成员
const fakeSse = () => {
  const chunks = []
  const req = new EventEmitter()
  const res = new EventEmitter()
  res.chunks = chunks
  res.writeHead = () => {}
  res.flushHeaders = () => {}
  res.write = (text) => {
    chunks.push(text)
    return true
  }
  res.end = () => {
    res.ended = true
  }
  return { req, res }
}

// 把 SSE 文本解析回帧对象,忽略注释行(心跳与开场行)
const framesOf = (text) =>
  text
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data: ')))
    .filter((line) => line !== undefined)
    .map((line) => JSON.parse(line.slice('data: '.length)))

const waitFor = async (probe, { tries = 200, gap = 20 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    if (await probe()) return true
    await delay(gap)
  }
  return false
}

const withService = async (fn, { spawnProcess = (spec) => fakeSubprocess.spawn(spec), workspace } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-'))
  const service = createService({
    dataDir: dir,
    spawnProcess,
    loadWorkspace: async () => workspace ?? workspaceOf(dir),
    timings: () => FAST.local,
  })
  const seen = []
  service.frames.subscribe({ deliver: (frame) => seen.push(frame) })
  try {
    await service.init()
    return await fn({ service, seen, dir })
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
}

const settled = (seen, runId) => seen.filter((frame) => frame.runId === runId)
const kindsOf = (frames) => frames.map((frame) => frame.kind)

test('帧:三种帧都带 runId 与 runSeq,输出帧的字节区间首尾相接', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitFor(() => settled(seen, started.runId).some((frame) => frame.kind === FRAME_KINDS.OUTPUT))
    await service.stop({ runId: started.runId })
    await waitFor(() => service.recordOf(started.runId)?.state === 'stopped')

    const frames = settled(seen, started.runId)
    assert.ok(frames.length > 0, '至少要收到状态帧')
    for (const frame of frames) {
      assert.ok(['state', 'output', 'end'].includes(frame.kind), `帧类型只有三种,收到的是 ${frame.kind}`)
      assert.equal(frame.runId, started.runId, '每一帧都带 runId')
      assert.equal(typeof frame.runSeq, 'number', '每一帧都带 runSeq')
    }
    const outputs = frames.filter((frame) => frame.kind === FRAME_KINDS.OUTPUT)
    assert.ok(outputs.length > 0, '运行期必须有输出帧')
    for (let i = 1; i < outputs.length; i += 1) {
      assert.equal(outputs[i].startByte, outputs[i - 1].endByte, '输出帧的字节区间连续')
    }
    assert.equal(outputs.map((frame) => frame.text).join(''), 'hello\n', '拼起来就是子进程写出的原文')
  })
})

test('帧:状态帧字段集封闭且带失败详情,三键只在恢复帧上', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    await waitFor(() => settled(seen, started.runId).some((frame) => frame.kind === FRAME_KINDS.STATE))
    const states = settled(seen, started.runId).filter((frame) => frame.kind === FRAME_KINDS.STATE)
    assert.ok(states.length > 0)
    for (const frame of states) {
      const fields = Object.keys(frame).filter((key) => key !== 'kind')
      assert.deepEqual(fields.sort(), [...STATE_FRAME_FIELDS].sort(), '状态帧载荷就是 STATE_FRAME_FIELDS,不多不少')
      for (const field of ['failureStage', 'failureDetail', 'exitCode']) {
        assert.equal(Object.hasOwn(frame, field), true, `状态帧要带 ${field}`)
      }
      for (const key of ['logPath', 'revision', 'interruptedFrom', 'createdAt', 'configLabel', 'group', 'order', 'history']) {
        assert.equal(Object.hasOwn(frame, key), false, `状态帧不带 ${key}`)
      }
      for (const key of RECOVERY_KEYS) {
        assert.equal(Object.hasOwn(frame, key), false, `普通状态帧不带 ${key}`)
      }
      // badge 与 failureMark 是派生字段:记录上没有,帧里必须按 state 现算,不能是 null
      assert.equal(frame.badge, badgeOf(frame.state), `badge 要按 state 派生,实际 ${frame.badge}`)
    }
    // 列表与扫描结果同样不带三键
    for (const record of service.list()) {
      for (const key of RECOVERY_KEYS) assert.equal(Object.hasOwn(record, key), false, `list 不带 ${key}`)
      assert.equal(Object.hasOwn(record, 'configLabel'), false, 'Agent list 不带 configLabel')
    }
    const scanned = await service.runAction('scan', {}, { workspace: 'w' })
    for (const record of scanned.runs ?? []) {
      for (const key of RECOVERY_KEYS) assert.equal(Object.hasOwn(record, key), false, `scan.runs 不带 ${key}`)
      assert.equal(Object.hasOwn(record, 'configLabel'), false, 'scan.runs 不带 configLabel')
    }
    await service.stop({ runId: started.runId })
  })
})

test('帧源:恢复帧带空洞三键,普通状态帧不带', () => {
  const source = createFrameSource({ records: () => ({ byRunId: () => record }) })
  const seen = []
  source.subscribe({ deliver: (frame) => seen.push(frame) })
  const record = { runId: 'r-1', runSeq: 3, state: 'running', cleared: true, droppedBytes: 42 }
  source.state(record)
  source.recovery(record, { droppedBytesNow: 42, holeStartByte: 100, holeEndByte: 142 })
  assert.equal(seen.length, 2)
  assert.equal(seen[0].kind, FRAME_KINDS.STATE)
  for (const key of RECOVERY_KEYS) assert.equal(Object.hasOwn(seen[0], key), false)
  assert.equal(seen[1].kind, FRAME_KINDS.STATE, '恢复帧仍是状态帧')
  assert.equal(seen[1].droppedBytesNow, 42, '恢复帧交代这一次丢了几个字节')
  assert.equal(seen[1].holeStartByte, 100)
  assert.equal(seen[1].holeEndByte, 142)
  assert.equal(seen[1].droppedBytes, 42, '这一代的累计丢弃字节不归零')
  assert.equal(seen[1].runId, 'r-1', '订阅参数里的 runId 原样回带')
  assert.equal(seen[1].runSeq, 3)
})

test('帧:clear 清掉记录只发 cleared 终结帧,不发状态帧', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    await waitFor(() => service.recordOf(started.runId)?.state === 'running')
    await service.stop({ runId: started.runId })
    await waitFor(() => service.recordOf(started.runId)?.state === 'stopped')
    const before = settled(seen, started.runId).length
    const cleared = await service.clear(started.runId)
    assert.equal(cleared.ok, true)
    const after = settled(seen, started.runId).slice(before)
    assert.deepEqual(kindsOf(after), [FRAME_KINDS.END], '清掉记录只发一帧终结帧')
    assert.equal(after[0].reason, 'cleared')
    assert.equal(after[0].runId, started.runId)
  })
})

test('ACC-SEARCH-11 卸载中断排队记录只发送 interrupted 终结帧', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-interrupt-'))
  const service = createService({ dataDir: dir })
  try {
    await service.init()
    const { runId } = service.store.create({ configId: 'waiting', workspace: dir })
    service.store.update(runId, { state: 'starting', queued: true, queuePosition: 1 })
    service.queue.enqueue(runId)
    const seen = []
    service.frames.subscribe({ deliver: frame => seen.push(frame) })
    await service.shutdown()
    assert.equal(service.recordOf(runId), null)
    assert.deepEqual(kindsOf(seen), [FRAME_KINDS.END])
    assert.equal(seen[0].reason, 'interrupted')
    assert.equal(seen[0].runId, runId)
    assert.equal(Object.hasOwn(seen[0], 'instanceKey'), false)
  } finally {
    await safeRm(dir)
  }
})

test('帧:排队中被取消发 cancelled 终结帧,cancelled 只在拉起阶段终止失败时才带实例标识键', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-q-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: (spec) => fakeSubprocess.spawn(spec),
    loadWorkspace: async () => ({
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
    }),
    timings: () => FAST.local,
  })
  const seen = []
  service.frames.subscribe({ deliver: (frame) => seen.push(frame) })
  try {
    await service.init()
    // 占住全局名额:用一条永远不会退出的进程顶住,排队的第二条才真的会等
    service.queue.enqueue('holder')
    service.queue.acquire()
    const waiting = await service.start({ configId: 'c-wait', workspace: 'w' })
    assert.equal(waiting.queued, true, JSON.stringify(waiting))
    const before = seen.length
    const stopped = await service.stop({ runId: waiting.runId })
    assert.equal(stopped.outcome, 'dequeued')
    const after = seen.slice(before)
    assert.deepEqual(kindsOf(after), [FRAME_KINDS.END], '排队取消只发终结帧')
    assert.equal(after[0].reason, 'cancelled')
    assert.equal(Object.hasOwn(after[0], 'instanceKey'), false, '排队取消没有实例,不带实例标识键')
    assert.equal(service.recordOf(waiting.runId), null)
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('帧:run.clear 只发 cleared 终结帧,记录从列表消失', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-done', workspace: 'w' })
    await waitFor(() => service.recordOf(started.runId)?.state === 'exited')
    const before = seen.length
    const cleared = await service.runAction('run.clear', { runId: started.runId, confirm: true }, {})
    assert.equal(cleared.ok, true)
    const after = seen.slice(before).filter((frame) => frame.runId === started.runId)
    assert.deepEqual(kindsOf(after), [FRAME_KINDS.END], '清掉记录只发一帧终结帧')
    assert.equal(after[0].reason, 'cleared')
    assert.equal(service.recordOf(started.runId), null, '记录已经不在列表里')
  })
})

test('帧:abandon 先发 abandoned 终结帧,再发落 failed-exit 的状态帧', async () => {
  // 拉起阶段(main 命令还没创建)终止失败,记录停在 stop-unconfirmed-live
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-a-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: () => ({ pid: null, kill: () => {}, on: () => {} }),
    loadWorkspace: async () => workspaceOf(dir),
    timings: () => FAST.local,
  })
  const seen = []
  service.frames.subscribe({ deliver: (frame) => seen.push(frame) })
  try {
    await service.init()
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitFor(() => service.recordOf(started.runId)?.state === 'running')
    // 手推成「确认不了正在跑」并将终止权置为丢失:这是 abandon 唯一受理的状态
    service.store.update(started.runId, { state: 'stop-unconfirmed-live' })
    service.processes.abandon(started.runId)
    const before = seen.length
    const abandoned = await service.abandon(started.runId)
    assert.equal(abandoned.ok, true)
    await waitFor(() => settled(seen, started.runId).slice(before).some((frame) => frame.kind === FRAME_KINDS.END))
    const after = settled(seen, started.runId).slice(before)
    const endIndex = after.findIndex((frame) => frame.kind === FRAME_KINDS.END)
    assert.ok(endIndex >= 0, '必须发终结帧')
    assert.equal(after[endIndex].reason, 'abandoned')
    const states = after.filter((frame) => frame.kind === FRAME_KINDS.STATE)
    assert.ok(states.length > 0, 'abandoned 之后还要落状态帧')
    assert.equal(states.at(-1).state, 'failed-exit', '清理完成之后落 failed-exit')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('准备中取消:仍在终止的 build 成功后不带实例标识键，记录被删', async () => {
  const harness = createFakeSubprocess()
  let onSpawn
  const spawned = new Promise(resolve => { onSpawn = resolve })
  let timer
  let startedPromise = null
  const unexpected = []
  const spawnProcess = (spec) => {
    const started = harness.spawn(spec)
    // POSIX 上 argv 是 ['sh','-lc',<命令串>](含 probe 串); Windows 上是 cmd /c <临时脚本>,
    // 脚本名带 -build-。两种形态都算「这是 build 步骤」
    if (spec.argv.some(arg => arg.includes('prepare-cancel-probe') || arg.includes('-build-'))) {
      onSpawn()
      return started
    }
    if (started?.terminate != null) started.terminate()
    unexpected.push(spec)
    return started
  }
  const build = `"${process.execPath}" -e "console.log('prepare-cancel-probe',process.pid);setTimeout(()=>{},30000)"`
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prepare-cancel-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: (spec) => spawnProcess(spec),
    loadWorkspace: (path) => workspaceStore.read(path),
    settingsStore,
    timings: () => FAST.local,
  })
  const seen = []
  service.frames.subscribe({ deliver: (frame) => seen.push(frame) })
  try {
    await service.init()
    const saved = await service.runAction('config.save', {
      configuration: {
        configId: 'prepare-cancel', label: '准备取消', command: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} },
        hooks: [{ kind:'build', command: build, timeoutMs: 60000 }],
      },
    }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    // start 的受理返回要等这一轮推进跑完(含 build)才回来,等它等于等事务结束,
    // 准备中取消就无从谈起:只触发受理,不等返回
    startedPromise = service.start({ configId: 'prepare-cancel', workspace })
    await Promise.race([new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未观察到载入的 build')), 30000) }), spawned])
    // 记录已受理但受理结果还在事务里,runId 从记录列表取
    let runId = null
    let probePid = 0
    for (let i = 0; i < 100; i += 1) {
      const record = service.list().find((item) => item.configId === 'prepare-cancel') ?? null
      runId = record?.runId ?? null
      if (runId !== null) {
        const log = await readFile(record.logPath, 'utf8').catch(() => '')
        probePid = Number(log.match(/prepare-cancel-probe (\d+)/)?.[1]) || 0
        if (probePid > 0) break
      }
      await delay(20)
    }
    assert.ok(runId, '受理之后记录已建立')
    assert.ok(probePid > 0, '实际构建已经打印 PID')
    assert.equal(service.recordOf(runId)?.state, 'building', '取消落在 build 执行中')
    // 取消必须落在 build 仍存活时:契约测的是终止正在跑的构建,不是收殓已退出的
    let buildAlive = true
    try { process.kill(probePid, 0) } catch { buildAlive = false }
    assert.equal(buildAlive, true, '取消时构建进程仍在运行')
    const stopping = await service.stop({ runId })
    assert.equal(stopping.outcome, 'cancelled', JSON.stringify({ stopping, record: service.recordOf(runId) }))
    const after = seen.filter(frame => frame.runId === runId)
    const end = after.find(frame => frame.kind === FRAME_KINDS.END)
    assert.ok(end, '记录删除后发取消终结帧')
    assert.equal(end.reason, 'cancelled')
    assert.equal(Object.hasOwn(end, 'instanceKey'), false, '终止成功不带实例标识键')
    assert.equal(service.recordOf(runId), null)
    assert.equal(unexpected.length, 0, '取消后不再起承载主命令')
    assert.ok(saved.ok)
  } finally {
    clearTimeout(timer)
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
  // 收尾之后才收受理结果:shutdown 已中止事务,等待只用于放掉悬空 promise 与暴露意外拒绝
  await startedPromise?.catch(() => {})
})

test('帧:终结原因只认 cleared/cancelled/interrupted/abandoned 四种', () => {
  const source = createFrameSource({ records: () => ({ byRunId: () => null }) })
  assert.deepEqual([...END_REASONS], ['cleared', 'cancelled', 'interrupted', 'abandoned'])
  const seen = []
  source.subscribe({ deliver: (frame) => seen.push(frame) })
  for (const reason of END_REASONS) source.end('r-x', 2, reason)
  assert.deepEqual(
    seen.map((frame) => frame.reason),
    [...END_REASONS],
  )
  assert.throws(() => source.end('r-x', 2, 'finished'), /未知终结原因/, '别的原因不是终结帧')
})

test('帧:终结帧之后这一代不再有输出帧,记录再次受理后恢复', () => {
  const source = createFrameSource({ records: () => ({ byRunId: () => null }) })
  const seen = []
  source.subscribe({ deliver: (frame) => seen.push(frame) })
  const text = Buffer.from('before\n')
  source.output('r-y', 1, { startByte: 0, endByte: text.length, buffer: text })
  source.end('r-y', 1, 'cancelled')
  const afterEnd = Buffer.from('ghost\n')
  source.output('r-y', 1, {
    startByte: text.length,
    endByte: text.length + afterEnd.length,
    buffer: afterEnd,
  })
  assert.equal(seen.filter((frame) => frame.kind === FRAME_KINDS.OUTPUT).length, 1, '终结之后这一代的输出帧不再发')
  source.resume('r-y')
  source.output('r-y', 2, { startByte: 0, endByte: text.length, buffer: text })
  assert.equal(seen.filter((frame) => frame.kind === FRAME_KINDS.OUTPUT).length, 2, '再受理之后输出帧恢复')
})

test('保留窗口:按字节容量截短,切口回退到码点边界', () => {
  const chinese = Buffer.from('汉字汉字')
  const window = createFrameWindow({ file: '', capacity: chinese.length })
  window.push(0, chinese)
  assert.equal(window.range().endByte, chinese.length)
  assert.equal(window.isLossyAt(0), false, '装得下就没有缺口')
  // 容量收到「一个汉字再加一个字节」:多出来的那一个字节要整块让出去,不许从字中间切
  const tight = createFrameWindow({ file: '', capacity: 4 })
  tight.push(0, chinese)
  const kept = tight.range()
  assert.ok(kept.endByte - kept.startByte <= 4, '留下的字节不超过容量')
  // 被淘汰的字节算缺口;留下的这一段从第 (kept.startByte - 0) 个字节起,
  // 小于它前面那些字节数时说明切口落在字中间
  assert.equal(tight.isLossyAt(0), true, '被淘汰的字节算缺口')
  assert.equal(tight.isLossyAt(kept.startByte), false, '留下这一段不算缺口')
})

test('保留窗口:写失败的空洞不占窗口,前后两段直接相接', () => {
  const window = createFrameWindow({ file: '', capacity: WINDOW_BYTES })
  const first = Buffer.from('aa\n')
  window.push(0, first)
  // 第 3 到 9 字节写失败了,没有帧,窗口从空洞之后重新起算
  window.advance(9)
  assert.deepEqual(window.range(), { startByte: 9, endByte: 9 }, '空洞之后窗口为空,位置推到空洞末尾')
  const second = Buffer.from('bb\n')
  window.push(9, second)
  assert.deepEqual(window.range(), { startByte: 9, endByte: 12 }, '窗口只覆盖空洞之后连续的那一段')
  assert.equal(window.writtenPosition(), 12)
})

test('帧源:输出按帧上限切段,切点回退到码点边界', async () => {
  const source = createFrameSource({ records: () => ({ byRunId: () => null }) })
  const text = 'a'.repeat(FRAME_MAX_BYTES - 1) + '汉' + 'b'.repeat(10)
  const buffer = Buffer.from(text)
  source.output('r-z', 1, { startByte: 0, endByte: buffer.length, buffer })
  const window = source.cursorOf('r-z')
  assert.equal(window.range().endByte, buffer.length)
  // 续发时按帧上限切:每一段都不超过上限,拼起来是原文
  const { splitFrameRanges } = await import('../src/lib/frame-buffer.mjs')
  const ranges = splitFrameRanges(0, buffer.length, buffer)
  assert.ok(ranges.length >= 2)
  for (const range of ranges) assert.ok(range.endByte - range.startByte <= FRAME_MAX_BYTES)
  assert.equal(ranges.map((range) => buffer.subarray(range.startByte, range.endByte).toString('utf8')).join(''), text)
})

test('订阅:按 at 续发,先给状态帧再给该位置之后的输出', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitFor(() => service.recordOf(started.runId)?.cleared === true)
    const produced = await waitFor(() =>
      settled(seen, started.runId).some((frame) => frame.kind === FRAME_KINDS.OUTPUT),
    )
    assert.equal(produced, true, '运行期的输出帧必须到齐')
    const cursor = service.frames.cursorOf(started.runId)
    const upper = cursor.range().endByte
    assert.ok(upper > 0, '窗口里已经有字节')
    // 从窗口末尾订阅:只补一帧状态帧,不再补输出
    const tail = fakeSse()
    const url = new URL(`http://x/api/dsh-run-dashboard/events?runId=${started.runId}&at=${upper}`)
    await service.subscribeFrames({ req: tail.req, res: tail.res, url, fallbackClientId: 'panel-1' })
    const tailFrames = framesOf(tail.res.chunks.join(''))
    assert.equal(tailFrames.length, 1, '到末尾了就没有要补的输出')
    assert.equal(tailFrames[0].kind, FRAME_KINDS.STATE)
    assert.equal(tailFrames[0].runId, started.runId)
    // 从 0 订阅:补发整窗口
    const whole = fakeSse()
    const urlAll = new URL(`http://x/api/dsh-run-dashboard/events?runId=${started.runId}&at=0&seq=1`)
    await service.subscribeFrames({ req: whole.req, res: whole.res, url: urlAll, fallbackClientId: 'panel-2' })
    const wholeFrames = framesOf(whole.res.chunks.join(''))
    assert.equal(wholeFrames[0].kind, FRAME_KINDS.STATE, '第一帧必须是状态帧')
    const replayed = wholeFrames.filter((frame) => frame.kind === FRAME_KINDS.OUTPUT)
    assert.ok(replayed.length > 0, '从 0 订阅要补发整窗口')
    assert.equal(replayed.map((frame) => frame.text).join(''), 'hello\n')
    for (let i = 1; i < replayed.length; i += 1) assert.equal(replayed[i].startByte, replayed[i - 1].endByte)
    await service.stop({ runId: started.runId })
  })
})

test('订阅:代次不符或位置越界按「位置为空」处理,不报错并补发整窗口', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    await waitFor(() => settled(seen, started.runId).some((frame) => frame.kind === FRAME_KINDS.OUTPUT))
    const record = service.recordOf(started.runId)
    const cases = [
      new URL(`http://x/e?runId=${started.runId}&seq=${record.runSeq + 1}&at=0`),
      new URL(`http://x/e?runId=${started.runId}&seq=${record.runSeq}&at=999999999`),
      new URL(`http://x/e?runId=${started.runId}&seq=abc&at=-5`),
    ]
    for (const url of cases) {
      const sse = fakeSse()
      const connection = await service.subscribeFrames({ req: sse.req, res: sse.res, url, fallbackClientId: 'panel-x' })
      assert.ok(connection, '一律受理,不报错')
      const frames = framesOf(sse.res.chunks.join(''))
      assert.equal(frames[0].kind, FRAME_KINDS.STATE)
      assert.ok(frames.some((frame) => frame.kind === FRAME_KINDS.OUTPUT), '补发起点是当前代保留窗口的起点')
      service.frameSubscribers()
    }
    await service.stop({ runId: started.runId })
  })
})

test('订阅:连接按前端标识回收,同一标识订阅同一条记录的新连接顶掉旧连接', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    await waitFor(() => service.recordOf(started.runId)?.cleared === true)
    const first = fakeSse()
    const url = new URL(`http://x/e?runId=${started.runId}&seq=1&at=0`)
    await service.subscribeFrames({ req: first.req, res: first.res, url, fallbackClientId: 'panel-a' })
    assert.equal(service.frameSubscribers().filter((item) => item.clientId === 'panel-a').length, 1)
    const second = fakeSse()
    await service.subscribeFrames({ req: second.req, res: second.res, url, fallbackClientId: 'panel-a' })
    const alive = service.frameSubscribers().filter((item) => item.clientId === 'panel-a')
    assert.equal(alive.length, 1, '同一条记录只留一个连接')
    assert.equal(first.res.ended, true, '旧连接被回收')
    // 断开即回收
    second.res.emit('close')
    assert.equal(service.frameSubscribers().filter((item) => item.clientId === 'panel-a').length, 0, '断开即回收')
    // 别的面板不受影响
    const third = fakeSse()
    await service.subscribeFrames({ req: third.req, res: third.res, url, fallbackClientId: 'panel-b' })
    assert.equal(service.frameSubscribers().filter((item) => item.clientId === 'panel-b').length, 1)
    await service.stop({ runId: started.runId })
  })
})

test('订阅:不带 runId 的全局连接不补发整窗口,但此后的状态帧照常推送', async () => {
  await withService(async ({ service, seen }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    await waitFor(() => service.recordOf(started.runId)?.state === 'running')
    const sse = fakeSse()
    const url = new URL('http://x/e')
    await service.subscribeFrames({ req: sse.req, res: sse.res, url, fallbackClientId: 'panel-all' })
    assert.deepEqual(framesOf(sse.res.chunks.join('')), [], '补发整窗口只对选中的那一条记录有意义')
    // 订阅之后再让另一条记录走到头:它的状态帧与终结帧照常推给这个连接
    const other = await service.start({ configId: 'c-done', workspace: 'w' })
    const exited = await waitFor(() => service.recordOf(other.runId)?.state === 'exited')
    assert.equal(exited, true, '记录照常推进')
    const frames = framesOf(sse.res.chunks.join(''))
    assert.ok(frames.length > 0, '订阅之后的状态帧照常推送')
    assert.ok(kindsOf(frames).includes(FRAME_KINDS.STATE), '状态帧照常推送')
    assert.ok(seen.length > 0)
    await service.stop({ runId: started.runId })
  })
})

test('帧通道:心跳保活只写注释行,不算帧', async () => {
  const source = createFrameSource({ records: () => ({ byRunId: () => null }) })
  const hub = createFrameHub({ logger: null, heartbeatMs: 5, recordOf: () => null }).attach(source)
  const sse = fakeSse()
  await hub.subscribe({ req: sse.req, res: sse.res, url: new URL('http://x/e'), fallbackClientId: 'panel-h' })
  await delay(20)
  clearInterval(hub.heartbeat)
  const text = sse.res.chunks.join('')
  assert.ok(text.includes(': ping'), '空闲时写心跳')
  assert.deepEqual(framesOf(text), [], '心跳不是帧')
  for (const connection of [...hub.connections]) hub.closeConnection(connection)
})

// ---- 全局连接(无 runId)与连接所有权 ----

const fakeResponse = () => {
  const chunks = []
  const res = new EventEmitter()
  res.write = (text) => {
    chunks.push(text)
    return true
  }
  res.end = () => {}
  res.flushHeaders = () => {}
  res.writeHead = () => res
  res.chunks = chunks
  // 从 chunks 里解出所有帧
  res.framesOf = () =>
    chunks
      .join('')
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice('data: '.length).split('\n')[0]))
  return res
}

const fakeRequest = () => {
  const req = new EventEmitter()
  return req
}

test('订阅:没有 runId 的连接只收全局状态与终结帧,不收日志输出', async () => {
  await withService(async ({ service }) => {
    const url = new URL('http://localhost/events?clientId=g1')
    const res = fakeResponse()
    await service.subscribeFrames({ req: fakeRequest(), res, url, fallbackClientId: null })

    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    assert.equal(started.ok, true)
    await waitFor(() => service.recordOf(started.runId)?.state === 'running')
    await waitFor(() => res.framesOf().some((frame) => frame.kind === FRAME_KINDS.STATE && frame.runId === started.runId))
    await delay(200)

    const frames = res.framesOf()
    assert.ok(frames.some((frame) => frame.kind === FRAME_KINDS.STATE), '要收状态帧')
    assert.equal(
      frames.some((frame) => frame.kind === FRAME_KINDS.OUTPUT),
      false,
      '全局连接不得收输出帧',
    )

    await service.stop({ runId: started.runId })
    await waitFor(() => res.framesOf().some((frame) => frame.kind === FRAME_KINDS.END && frame.runId === started.runId))
    assert.equal(res.framesOf().some((frame) => frame.kind === FRAME_KINDS.OUTPUT), false, '终结之后也不收输出')
  })
})

test('订阅:指定 runId 的连接照常收输出帧(与全局连接分开)', async () => {
  await withService(async ({ service }) => {
    const started = await service.start({ configId: 'c-live', workspace: 'w' })
    assert.equal(started.ok, true)
    const url = new URL(`http://localhost/events?clientId=r1&runId=${started.runId}`)
    const res = fakeResponse()
    await service.subscribeFrames({ req: fakeRequest(), res, url, fallbackClientId: null })
    await waitFor(() => res.framesOf().some((frame) => frame.kind === FRAME_KINDS.OUTPUT), 2000)
    const outputs = res.framesOf().filter((frame) => frame.kind === FRAME_KINDS.OUTPUT)
    assert.ok(outputs.length > 0, '订阅了这条记录就要收到它的输出')
    for (const frame of outputs) assert.equal(frame.runId, started.runId)
    await service.stop({ runId: started.runId })
  })
})

test('订阅:关掉同一 clientId 的一条连接,不回收另一条仍活着的连接', async () => {
  const closedPanels = []
  const source = createFrameSource({ records: () => null, capacityOf: () => WINDOW_BYTES, logger: { warn: () => {} } })
  const hub = createFrameHub({ logger: { warn: () => {} }, recordOf: () => null, onConnectionClosed: (clientId) => closedPanels.push(clientId) }).attach(source)

  const urlA = new URL('http://localhost/events?clientId=panel-1&runId=aaa')
  const urlB = new URL('http://localhost/events?clientId=panel-1&runId=bbb')
  const resA = fakeResponse()
  const resB = fakeResponse()
  const connA = await hub.subscribe({ req: fakeRequest(), res: resA, url: urlA, fallbackClientId: null })
  const connB = await hub.subscribe({ req: fakeRequest(), res: resB, url: urlB, fallbackClientId: null })

  // 关掉其中一条(切换订阅):面板名下的所有权还在另一条上,不能回收
  hub.closeConnection(connA)
  assert.equal(connA.closed, true)
  assert.equal(connB.closed, false, '另一条仍活着')
  assert.deepEqual(closedPanels, [], '还有活连接时不得回收面板')

  // 最后一条也关掉:这才算真正断开,回收一次
  hub.closeConnection(connB)
  assert.deepEqual(closedPanels, ['panel-1'], '真正断开才回收,且只回收一次')
})

// ---- 连接回收的三处缺陷(真实 hub 探针复现) ----
//
// 缺陷 1:关掉普通日志订阅、同一 clientId 的全局连接还活着时提前 return,res.end() 没执行。
// 缺陷 2:只有一个全局连接时用同一 clientId/runId 替换,旧连接在 connections.add 之前 close,
//         所有权判定看不到即将登记的新连接,提前 releasePanel。
// 缺陷 3:监听 req 的 close:正常 GET 的请求体消费完就触发它,响应还在,面板被误回收。

test('回收缺陷 1:关掉同一 clientId 的订阅连接,全局连接仍活着时也要结束那条响应', async () => {
  const closedPanels = []
  const source = createFrameSource({ records: () => null, capacityOf: () => WINDOW_BYTES, logger: { warn: () => {} } })
  const hub = createFrameHub({ logger: { warn: () => {} }, recordOf: () => null, onConnectionClosed: (clientId) => closedPanels.push(clientId) }).attach(source)

  const globalRes = fakeResponse()
  const globalEnded = []
  globalRes.end = () => globalEnded.push('global')
  const logRes = fakeResponse()
  const logEnded = []
  logRes.end = () => logEnded.push('log')

  await hub.subscribe({ req: fakeRequest(), res: globalRes, url: new URL('http://x/e?clientId=p'), fallbackClientId: null })
  const log = await hub.subscribe({ req: fakeRequest(), res: logRes, url: new URL('http://x/e?clientId=p&runId=aaa'), fallbackClientId: null })

  hub.closeConnection(log)
  assert.deepEqual(logEnded, ['log'], '被关掉的那条连接必须结束自己的响应')
  assert.deepEqual(closedPanels, [], '同面板还有全局连接活着,不得回收')
  assert.equal(globalEnded.length, 0, '活着的连接不结束')

  hub.closeConnection([...hub.connections][0])
  assert.deepEqual(closedPanels, ['p'], '最后一条关闭才回收一次')
  hub.heartbeat?.unref?.()
  clearInterval(hub.heartbeat)
})

test('回收缺陷 2:只有一个全局连接时同 clientId 替换,不得提前回收', async () => {
  const closedPanels = []
  const source = createFrameSource({ records: () => null, capacityOf: () => WINDOW_BYTES, logger: { warn: () => {} } })
  const hub = createFrameHub({ logger: { warn: () => {} }, recordOf: () => null, onConnectionClosed: (clientId) => closedPanels.push(clientId) }).attach(source)
  const firstRes = fakeResponse()
  const firstEnded = []
  firstRes.end = () => firstEnded.push('first')
  const first = await hub.subscribe({ req: fakeRequest(), res: firstRes, url: new URL('http://x/e?clientId=q'), fallbackClientId: null })

  const secondRes = fakeResponse()
  const secondEnded = []
  secondRes.end = () => secondEnded.push('second')
  const second = await hub.subscribe({ req: fakeRequest(), res: secondRes, url: new URL('http://x/e?clientId=q'), fallbackClientId: null })

  assert.equal(first.closed, true, '旧连接被顶掉')
  assert.deepEqual(firstEnded, ['first'], '旧连接的响应必须结束')
  assert.deepEqual(closedPanels, [], '替换不是断开,不得回收面板')
  assert.equal(second.closed, false)
  assert.equal([...hub.connections].filter((item) => item.clientId === 'q').length, 1, '同一时刻只留一条')

  hub.closeConnection(second)
  assert.deepEqual(closedPanels, ['q'], '最后一条新连接关闭才回收一次')
  assert.deepEqual(secondEnded, ['second'], '新连接的响应在被关闭时结束')
  clearInterval(hub.heartbeat)
})

test('回收缺陷 3:请求体消费完触发的 req close 不得回收响应仍在的 SSE 连接', async () => {
  const { createServer } = await import('node:http')
  const closedPanels = []
  const source = createFrameSource({ records: () => null, capacityOf: () => WINDOW_BYTES, logger: { warn: () => {} } })
  const hub = createFrameHub({ logger: { warn: () => {} }, recordOf: () => null, onConnectionClosed: (clientId) => closedPanels.push(clientId) }).attach(source)

  // 与生产入口同形:handler 里 await subscribe 之后 req.resume()
  const server = createServer(async (req, res) => {
    await hub.subscribe({ req, res, url: new URL(req.url, 'http://localhost'), fallbackClientId: 'real-panel' })
    req.resume()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const ac = new AbortController()
    const response = await fetch(`http://127.0.0.1:${port}/events?clientId=real-panel`, { signal: ac.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    await reader.read()
    // 请求体(空)已被消费:req 的 close 已触发。连接必须还活着
    await delay(180)
    assert.deepEqual(closedPanels, [], 'GET 请求体消费完触发的 req close 不得回收面板')
    assert.equal([...hub.connections].filter((item) => item.closed === false).length, 1, 'SSE 连接仍活着')
    ac.abort()
    await waitFor(() => closedPanels.length > 0)
    assert.deepEqual(closedPanels, ['real-panel'], '客户端真的断开时才回收一次')
  } finally {
    clearInterval(hub.heartbeat)
    await new Promise((resolve) => server.close(resolve))
  }
})
