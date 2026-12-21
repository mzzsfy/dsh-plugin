// 容量设置的活接线证据(端到端):真进程写出日志 → settings.save 调小上限 →
// 紧接着的 log 请求与深搜用的窗口起点都按新容量算。三条路径一起验。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const fakeSubprocess = createFakeSubprocess()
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

// 一次写出足够多的行,再常驻。脚本落成文件再跑:经过 cmd 传 -e 时引号与换行会被吃掉
const WRITER_SOURCE = [
  "const line = 'x'.repeat(60) + String.fromCharCode(10)",
  'for (let i = 0; i < 60000; i += 1) process.stdout.write(line)',
  'setInterval(() => {}, 1000)',
  '',
].join(String.fromCharCode(10))

test('容量:保存响应之后,紧接着的 log 请求与 windowOf 都按新容量算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-live-'))
  const script = join(dir, 'writer.mjs')
  await writeFile(script, WRITER_SOURCE)
  // 装配方缓存的上限:与 index.js 同构,函数形式传给 service
  let cached = 16 * 1024 * 1024
  const settingsStore = createSettingsStore({ dataDir: dir })
  const service = createService({
    dataDir: dir,
    spawnProcess: (spec) => fakeSubprocess.spawn(spec),
    loadWorkspace: async () => ({
      ok: true,
      configs: [{ configId: 'c1', label: 'c1', command: process.execPath, args: [script], options: { cwd: dir, env: {} }, order: 0, group: null, hidden: false }],
      groups: [],
    }),
    timings: () => ({ local: { gracefulMs: 120, forceMs: 600 } }),
    settingsStore,
    windowBytes: () => cached,
    // 与 index.js 一致:保存时立刻把装配方的缓存换掉
    onSettingsSaved: async (value) => {
      cached = value * 1024 * 1024
    },
  })
  try {
    await service.init()
    const started = await service.start({ configId: 'c1', workspace: 'w' })
    assert.equal(started.ok, true)
    const runId = started.runId

    // 等写出足够多的字节(写入位置从共享窗口读,记录本身不存这个字段)
    let written = 0
    // 并发跑其它用例时进程调度会慢:给足等待时间,别把慢当成失败
    for (let i = 0; i < 1500; i += 1) {
      const record = service.recordOf(runId)
      written = record === null ? 0 : service.windowOf(record).writtenPos
      if (written > 3 * 1024 * 1024) break
      await delay(20)
    }
    assert.ok(written > 3 * 1024 * 1024, `写出超过 3 MiB,实际 ${written}`)
    const record = service.recordOf(runId)

    // 大容量下向上翻页到最早:窗口起点是文件开头,没有缺口
    const wide = await service.runAction('log', { runId, beforeLine: 2, runSeq: 1 }, { runId })
    assert.equal(wide.ok, true)
    const wideWindow = service.windowOf(record)
    assert.equal(wideWindow.startByte, 0, '大容量时窗口覆盖整份文件')

    // 保存 1 MiB:响应里就是新值
    const saved = await service.runAction('settings.save', { logMemoryLimitMiB: 1 }, {})
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.logMemoryLimitMiB, 1)
    assert.equal(cached, 1024 * 1024, '保存响应之前装配方缓存已换')

    // 同一请求链路里紧接着的读取:窗口起点按新容量后移
    const narrowed = service.windowOf(service.recordOf(runId))
    assert.ok(narrowed.startByte > 0, '调小之后 windowOf 的起点后移')
    assert.ok(narrowed.startByte >= 1024 * 1024 - 128, `起点被裁到 1 MiB 之内,实际 ${narrowed.startByte}`)
    assert.ok(narrowed.writtenPos >= written, '写入位置不受容量影响,只增不减')

    // ACC-SETTINGS-07 在同一运行实例上重新打开，不传分页游标和条数。
    const tail = await service.runAction('log', { runId, runSeq: 1 }, { runId })
    assert.equal(tail.ok, true)
    assert.equal(tail.lines.length, 100)
    assert.equal(tail.atEnd, true)
    assert.equal(tail.lines.at(-1).line - tail.lines[0].line, 99)

    // 向上翻页碰到缺口:报 lossy。
    // 缺口与起点来自**同一次观测**:进程还在持续写,拿上一次观察到的起点来比是错的——
    // 两次观察之间窗口自己会往前推(移动到 2305997、前一次 2293736 就是这么来的)。
    // 「观察对象静止时两次观察必须一致」由下面的受控写入用例负责
    const narrowedAgain = service.windowOf(service.recordOf(runId))
    const paged = await service.runAction('log', { runId, beforeLine: 2, runSeq: 1 }, { runId })
    assert.equal(paged.ok, true)
    assert.equal(paged.lossy, true, '起点之前的字节被淘汰,向上翻页要报缺口')
    const afterPage = service.windowOf(service.recordOf(runId))
    // 报告的缺口必须落在「翻页之前与翻页之后」这两个真实起点之间,不能是更早的位置
    assert.ok(
      paged.windowStart.byte >= narrowedAgain.startByte && paged.windowStart.byte <= afterPage.startByte,
      `缺口 ${paged.windowStart.byte} 应落在 [${narrowedAgain.startByte}, ${afterPage.startByte}] 之间`,
    )
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})

test('windowOfResolved:升容量后第一次深搜取值就准确,且与同步口形状一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-live-'))
  try {
    const { logPathIn } = await import('../src/lib/service.mjs')
    const { mkdir } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    const logFile = logPathIn(dir, 'w', 'c1')
    await mkdir(dirname(logFile), { recursive: true })
    const content = Array.from({ length: 2000 }, (_, i) => `row${String(i + 1).padStart(4, '0')}-${'y'.repeat(40)}\n`).join('')
    await writeFile(logFile, content)
    const total = Buffer.byteLength(content)

    let capacity = Math.floor(total / 5)
    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
      windowBytes: () => capacity,
    })
    try {
      await service.init()
      service.store.replace({
        runId: 'r-res',
        runSeq: 1,
        workspace: 'w',
        configId: 'c1',
        cleared: true,
        state: 'exited',
        status: 'exited',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      const record = service.recordOf('r-res')
      // 窄容量下先把窗口定下来
      const narrow = await service.windowOfResolved(record)
      assert.ok(narrow.startByte > 0, '窄容量下起点被裁')
      assert.equal(narrow.writtenPos, total)

      // 升容量:异步口的第一读就是补齐后的准确值
      capacity = total * 4
      const wide = await service.windowOfResolved(record)
      assert.equal(wide.startByte, 0, '升容量后第一次取值就补齐')
      assert.equal(wide.writtenPos, total, '写入位置不动')

      // 形状与同步口逐字段一致
      const sync = service.windowOf(record)
      assert.deepEqual(Object.keys(wide).sort(), Object.keys(sync).sort())
      assert.deepEqual(wide, sync)
      for (const value of Object.values(wide)) {
        assert.ok(Number.isSafeInteger(value) && value >= 0, '都是非负安全整数')
      }
    } finally {
      await service.shutdown()
    }
  } finally {
    await safeRm(dir)
  }
})

// 受控写入:写完就停,观察之间文件不再增长。
// 上面那条用常驻进程持续写,两次观察之间窗口会自己往前推,
// 「缺口等于上一次的起点」这类断言本来就不该对它成立——那不是实现不一致,是观察对象在动。
const FINITE_WRITER_SOURCE = [
  "const line = 'z'.repeat(60) + String.fromCharCode(10)",
  'for (let i = 0; i < 60000; i += 1) process.stdout.write(line)',
  "process.stdout.write('END' + String.fromCharCode(10))",
  '',
].join(String.fromCharCode(10))

test('容量:写入停止后,同一代窗口的起点只由容量决定(受控写入)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-quiet-'))
  const script = join(dir, 'writer-quiet.mjs')
  await writeFile(script, FINITE_WRITER_SOURCE)
  let cached = 16 * 1024 * 1024
  const settingsStore = createSettingsStore({ dataDir: dir })
  const service = createService({
    dataDir: dir,
    spawnProcess: (spec) => fakeSubprocess.spawn(spec),
    loadWorkspace: async () => ({
      ok: true,
      configs: [{ configId: 'c1', label: 'c1', command: process.execPath, args: [script], options: { cwd: dir, env: {} }, order: 0, group: null, hidden: false }],
      groups: [],
    }),
    timings: () => ({ local: { gracefulMs: 120, forceMs: 600 } }),
    settingsStore,
    windowBytes: () => cached,
    onSettingsSaved: async (value) => {
      cached = value * 1024 * 1024
    },
  })
  try {
    await service.init()
    const started = await service.start({ configId: 'c1', workspace: 'w' })
    assert.equal(started.ok, true)
    const runId = started.runId

    // 等它把内容写完并退出:此后写入位置不再变化,两次观察必然可比
    const deadline = Date.now() + 30000
    let state = null
    while (Date.now() < deadline) {
      state = service.recordOf(runId)?.state
      if (state === 'exited' || state === 'failed') break
      await delay(50)
    }
    assert.ok(state === 'exited' || state === 'failed', `写入进程已结束,实际 ${state}`)

    // 探针:确认文件长度稳定(同一个值连续两次)
    const record = service.recordOf(runId)
    const firstRead = service.windowOf(record).writtenPos
    await delay(120)
    const secondRead = service.windowOf(record).writtenPos
    assert.equal(secondRead, firstRead, '写入已停止:两次观察的写入位置必须相同')
    assert.ok(firstRead > 3 * 1024 * 1024, `写出超过 3 MiB,实际 ${firstRead}`)

    // 大容量:窗口覆盖整份文件
    const wide = await service.runAction('log', { runId, beforeLine: 2, runSeq: 1 }, { runId })
    assert.equal(wide.ok, true)
    assert.equal(service.windowOf(record).startByte, 0, '大容量时窗口覆盖整份文件')

    // 调小到 1 MiB
    const saved = await service.runAction('settings.save', { logMemoryLimitMiB: 1 }, {})
    assert.equal(saved.ok, true)

    // 观察对象静止:这里前后的两次观察必须给出同一个起点
    const a = service.windowOf(service.recordOf(runId))
    const b = service.windowOf(service.recordOf(runId))
    assert.deepEqual(b, a, '写入停止后,同一代窗口的两次观察必须完全一致')
    assert.equal(a.writtenPos, firstRead, '写入位置不因容量变化')
    assert.ok(a.startByte > 0 && a.startByte >= 1024 * 1024 - 128, `起点裁到 1 MiB 之内,实际 ${a.startByte}`)

    // 向上翻页碰到缺口:报的缺口就是刚刚观察到的起点
    const paged = await service.runAction('log', { runId, beforeLine: 2, runSeq: 1 }, { runId })
    assert.equal(paged.ok, true)
    assert.equal(paged.lossy, true, '起点之前的字节被淘汰,向上翻页要报缺口')
    assert.equal(paged.windowStart.byte, a.startByte, '报的缺口就是 windowOf 的起点')
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
})
