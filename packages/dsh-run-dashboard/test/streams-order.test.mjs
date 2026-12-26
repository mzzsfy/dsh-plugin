// ACC-LIFE-64:准备阶段(build/beforeRun)与主进程的 stdout/stderr 按读取事件顺序、
// 以原始字节写入同一条日志文件。两个场景互补:
//   1) 进程管理器级:准备段先写,主进程接管同一个 writer,按事件给出的字节逐段落盘,
//      文件内容与分发偏移逐字节可对账;
//   2) 服务级端到端:真实子进程三段输出(build、beforeRun、主命令),校验阶段顺序、
//      单流内部顺序与文件字节内容(非法 UTF-8 原样保留,不被改写成替换符)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createProcessManager } from '../src/lib/process.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

// 非法 UTF-8 序列:任何「从文本重新编码」的实现都会把它改写成替换符,字节对不上
const RAW_INVALID = Buffer.from([0xff, 0xfe, 0x00, 0x01])
// 非法 UTF-8 被改写时会出现的替换符字节
const RAW_REPLACEMENT = Buffer.from([0xef, 0xbf, 0xbd])

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄,收尾失败不影响结论
  }
}

const waitUntil = async (probe, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await probe()
    if (last === true) return
    await delay(25)
  }
  assert.ok(false, `等待超时:${label}`)
}

const waitState = async (service, runId, wanted, timeoutMs = 20000) => {
  const list = Array.isArray(wanted) ? wanted : [wanted]
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = service.recordOf(runId)?.state ?? null
    if (list.includes(last)) return last
    await delay(50)
  }
  return last
}

test('ACC-LIFE-64 进程管理器:准备段与主进程输出按事件顺序以原始字节写进同一文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-streams-unit-'))
  try {
    const logFile = join(dir, 'logs', 'unit.log')
    const runId = `unit-${Date.now()}`
    // 六段字节:前三段走准备阶段的 writer,后三段走主进程接管后的同一条 writer
    const chunks = [
      Buffer.from('prep-a\n', 'utf8'),
      Buffer.from([0xff, 0x00, 0xfe]),
      Buffer.from('prep-b\n', 'utf8'),
      Buffer.from('main-1\n', 'utf8'),
      Buffer.from([0x00, 0x01, 0xff, 0xfe]),
      Buffer.from('main-2\n', 'utf8'),
    ]
    const expected = Buffer.concat(chunks)
    const dispatched = []
    let fakeChild = null
    const manager = createProcessManager({
      spawnProcess: () => {
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        fakeChild = { stdout, stderr, done: Promise.resolve({ exitCode: 0, signal: null }) }
        return fakeChild
      },
      carrierProbe: async () => 'clean',
      onOutput: (id, frame) => dispatched.push(frame),
    })

    // 准备阶段:先开 writer,输出按事件到达顺序逐段落盘
    await manager.openPrepareWriter({ runId, logFile })
    for (const chunk of chunks.slice(0, 3)) await manager.appendOutput(runId, chunk)

    // 主进程拉起:接管准备段那个 writer,不另开
    const started = await manager.start({
      runId,
      logFile,
      invocation: { kind: 'direct', argv: ['unused'], env: {} },
      targetType: 'local',
    })
    assert.equal(started.ok, true, JSON.stringify(started))

    // 两路交错发出，文件和帧必须按读取事件顺序而非按流拼接。
    fakeChild.stdout.write(chunks[3])
    fakeChild.stderr.write(chunks[4])
    fakeChild.stdout.write(chunks[5])
    fakeChild.stdout.end()
    fakeChild.stderr.end()

    await waitUntil(
      async () => (await readFile(logFile).catch(() => Buffer.alloc(0))).equals(expected),
      5000,
      '日志文件内容与事件字节序列逐字节一致',
    )
    assert.equal(manager.isRunning(runId), false, '假进程结束后不再在管理里')

    // 分发与落盘共用同一次写入:偏移逐段衔接,字节与事件给出的原始字节一致
    let offset = 0
    for (const [i, frame] of dispatched.entries()) {
      assert.equal(frame.byteStart, offset, `第 ${i} 段起始偏移应接在上一次写入之后`)
      assert.ok(Buffer.from(frame.buffer).equals(chunks[i]), `第 ${i} 段字节应与事件给出的原始字节一致`)
      offset += chunks[i].length
    }
    assert.equal(offset, expected.length, '分发应覆盖全部六段')
    assert.ok((await readFile(logFile)).equals(expected), '文件内容逐字节等于六段按顺序拼接')
  } finally {
    await safeRm(dir)
  }
})

test('ACC-LIFE-64 端到端:build、beforeRun、主命令的 stdout/stderr 按读取顺序落进日志文件,非法 UTF-8 原样保留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-streams-e2e-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: createFakeSubprocess().spawn,
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
  })
  try {
    await service.init()
    const node = process.execPath
    // 单条命令行整体交给外壳解释(Windows 本地落成临时脚本),内部只用单引号避免转义分叉
    const step = (body) => `"${node}" -e "${body}"`
    const configId = 'streams-order'
    const saved = await service.runAction('config.save', {
      configuration: {
        configId,
        label: '输出顺序',
        command: node,
        args: ['-e', "process.stdout.write('M1\\n');setTimeout(()=>{process.stdout.write('M2\\n')},300);setInterval(()=>{},1000)"],
        options: { cwd: workspace, env: {} },
        // build:stdout 先 B1,stderr 同刻 EB,隔一段再写原始字节与 B2
        build: {
          command: step("process.stdout.write('B1\\n');process.stderr.write('EB\\n');setTimeout(()=>{process.stdout.write(Buffer.from([255,254,0,1]));process.stdout.write('B2\\n')},300)"),
        },
        // beforeRun:stdout 两段,间隔给出
        beforeRun: [step("process.stdout.write('P1\\n');setTimeout(()=>{process.stdout.write('P2\\n')},300)")],
      },
    }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved))

    // start 动作等到事务结束才 resolve:不 await 它,才能在准备阶段进行中做轮询
    let startOutcome = null
    const pending = service.runAction('start', { configId }, { workspace }).then((value) => {
      startOutcome = value
      return value
    }).catch(() => {})
    await waitUntil(() => service.store.all().length === 1, 10000, '运行记录创建')
    const { runId } = service.store.all()[0]
    const file = service.logPathOf(service.recordOf(runId))
    const fileHas = async (needle) => (await readFile(file).catch(() => Buffer.alloc(0))).includes(needle)

    // 准备阶段进行中,build 的输出已经在文件里:两个条件要在同一次观测里同时成立
    await waitUntil(async () => {
      if ((await fileHas(Buffer.from('B1\n'))) === false) return false
      return service.recordOf(runId)?.state === 'building'
    }, 15000, 'build 第一段输出落在准备阶段')
    assert.equal(service.recordOf(runId).state, 'building', 'build 输出落盘时记录处于准备阶段')

    // 主进程第二段落盘时记录仍在运行:输出是运行中实时写入,不是退出后补写
    await waitUntil(() => fileHas(Buffer.from('M2\n')), 15000, '主进程第二段输出')
    assert.equal(service.recordOf(runId).state, 'running', '主进程输出落盘时记录仍在运行')

    assert.equal((await pending).ok, true, JSON.stringify(startOutcome))
    const stopped = await service.stop({ runId })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(await waitState(service, runId, ['stopped', 'failed-exit', 'exited']), 'failed-exit')

    const final = await readFile(file)
    const at = (needle, label) => {
      const i = final.indexOf(needle)
      assert.notEqual(i, -1, `文件里没有 ${label}`)
      return i
    }
    const iB1 = at(Buffer.from('B1\n'), 'B1')
    const iEB = at(Buffer.from('EB\n'), 'EB')
    const iRaw = at(RAW_INVALID, '原始字节段')
    const iB2 = at(Buffer.from('B2\n'), 'B2')
    const iP1 = at(Buffer.from('P1\n'), 'P1')
    const iP2 = at(Buffer.from('P2\n'), 'P2')
    const iM1 = at(Buffer.from('M1\n'), 'M1')
    const iM2 = at(Buffer.from('M2\n'), 'M2')

    // 同一条流的内部顺序:文件字节顺序必须与读取事件顺序一致
    assert.ok(iB1 < iRaw && iRaw < iB2, `build 的 stdout 三段必须按顺序:B1@${iB1} raw@${iRaw} B2@${iB2}`)
    assert.ok(iP1 < iP2, `beforeRun 的 stdout 两段必须按顺序:P1@${iP1} P2@${iP2}`)
    assert.ok(iM1 < iM2, `主进程的 stdout 两段必须按顺序:M1@${iM1} M2@${iM2}`)

    // 阶段顺序:build 段整体在前,beforeRun 段居中,主进程段在后
    assert.ok(iB2 < iP1, `build 段必须整体在 beforeRun 之前:B2@${iB2} P1@${iP1}`)
    assert.ok(iEB < iP1, `build 的 stderr 必须落在 beforeRun 之前:EB@${iEB} P1@${iP1}`)
    assert.ok(iP2 < iM1, `beforeRun 段必须整体在主进程之前:P2@${iP2} M1@${iM1}`)

    // 文件内容:原始字节只出现一次,非法 UTF-8 没有被改写成替换符
    assert.equal(final.indexOf(RAW_INVALID), final.lastIndexOf(RAW_INVALID), '原始字节段只写一次')
    assert.equal(final.includes(RAW_REPLACEMENT), false, '非法 UTF-8 不得改写成替换符')

    // 没有任何额外字节:七个三字节标记加四字节原始段
    const total = 7 * 3 + RAW_INVALID.length
    assert.equal(final.length, total, `文件总字节数应为 ${total},实际 ${final.length}`)
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
})
