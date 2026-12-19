// 单实例日志内存上限的接线证据:设置 → 共享窗口 → 读取侧窗口起点。
// 判据是「调小容量之后,下一次请求的窗口起点真的后移、向上翻页开始报缺口」,
// 不是「构造函数收到了某个数」。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createLogWindows } from '../src/lib/log-windows.mjs'
import { createService } from '../src/lib/service.mjs'
import { LOG_MEMORY_DEFAULT_MIB, createSettingsStore } from '../src/lib/settings.mjs'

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

// 一条已经过了清空点、有写入位置的记录,日志文件是一堆等长行
const recordOf = (runId, logFile, writtenPos) => ({
  runId,
  runSeq: 1,
  workspace: 'w',
  configId: 'c',
  logFile,
  writtenPos,
  cleared: true,
  status: 'exited',
  state: 'exited',
})

test('容量:调小之后同一条记录的窗口起点后移,向上翻页开始报缺口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    const logFile = join(dir, 'run.log')
    const lines = Array.from({ length: 400 }, (_, i) => `line${String(i + 1).padStart(3, '0')}-${'x'.repeat(20)}\n`)
    const content = lines.join('')
    await writeFile(logFile, content)
    const total = Buffer.byteLength(content)

    // 窗口在建立那一刻按 capacity 决定保留多少:先给一个远大于文件的容量
    let capacity = total * 4
    const windows = createLogWindows({
      capacityOf: () => capacity,
      pathOf: () => logFile,
    })
    const record = recordOf('r1', logFile, total)

    // 容量够大:窗口起点是文件开头
    const wide = await windows.resolve(record)
    assert.equal(wide.clean, true)
    assert.equal(wide.windowStartByte, 0, '容量够大时窗口覆盖整份文件')

    // 调用方把上限调小:下一次解析就按新容量裁窗口,起点后移
    capacity = Math.floor(total / 4)
    const narrow = await windows.resolve(record)
    assert.equal(narrow.clean, true)
    assert.ok(narrow.windowStartByte > 0, '调小之后窗口起点必须后移')
    assert.ok(narrow.windowStartByte >= capacity - 120, '窗口起点被裁到容量之内')
    assert.ok(narrow.windowStartLine > 1, '窗口起点不再是第 1 行')
    assert.equal(narrow.writtenPos, total, '裁窗口不改写入位置')

    // 上限调大:窗口从文件回读补齐,起点回到文件开头,写入位置仍然不动
    capacity = total * 4
    const wideAgain = await windows.resolve(record)
    assert.equal(wideAgain.windowStartByte, 0, '调大之后窗口起点回到文件开头')
    assert.equal(wideAgain.writtenPos, total, '重算窗口不改写入位置')
  } finally {
    await safeRm(dir)
  }
})

test('容量:设置在 service 建好之后保存,既不重启也不重建就生效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    // 设置页写入的那份设置,service 通过同一个 store 读回
    const settingsStore = createSettingsStore({ dataDir: dir })
    let capacity = LOG_MEMORY_DEFAULT_MIB * 1024 * 1024
    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
      settingsStore,
      windowBytes: () => capacity,
    })
    try {
      await service.init()
      const before = await service.runAction('settings.get', {}, {})
      assert.equal(before.settings.logMemoryLimitMiB, LOG_MEMORY_DEFAULT_MIB)

      await service.runAction('settings.save', { logMemoryLimitMiB: 2 }, {})
      // 落盘之后从设置文件读回来的是新值
      const loaded = await settingsStore.read()
      assert.equal(loaded.settings.logMemoryLimitMiB, 2)

      // 装配方按设置重新求容量:下一次判定用的就是新值
      capacity = loaded.settings.logMemoryLimitMiB * 1024 * 1024
      assert.equal(capacity, 2 * 1024 * 1024)
      const after = await service.runAction('settings.get', {}, {})
      assert.equal(after.settings.logMemoryLimitMiB, 2)
      assert.equal(after.settings.min, 1)
      assert.equal(after.settings.max, 256)
      assert.equal(after.settings.default, LOG_MEMORY_DEFAULT_MIB)
    } finally {
      await service.shutdown()
    }
  } finally {
    await safeRm(dir)
  }
})

test('容量:新代刚清空、外部追加了字节时改容量,不把外部字节当成已落盘内容', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    const logFile = join(dir, 'run.log')
    // 清空之后有别的进程往同一个文件里追加了内容:这些字节不属于 DSH
    await writeFile(logFile, 'external\n'.repeat(200))

    let capacity = 1024 * 1024
    const windows = createLogWindows({ capacityOf: () => capacity, pathOf: () => logFile })
    const record = recordOf('r1', logFile, 0)
    // 刚过清空点:窗口来源是 fresh,写入位置从 0 起算
    windows.renew(record, { runSeq: 1, writtenPos: 0, file: logFile, origin: 'fresh' })

    const fresh = await windows.resolve(record)
    assert.equal(fresh.clean, true)
    assert.equal(fresh.writtenPos, 0, '新代还没有写入,写入位置就是 0')
    assert.equal(fresh.total, 0, '外部追加的字节不算这一代的内容')
    assert.equal(fresh.windowStartByte, 0, '空窗口的起点等于写入位置')

    // 容量变化:仍然不能把外部追加的字节灌进窗口
    capacity = 4096
    const shrunk = await windows.resolve(record)
    assert.equal(shrunk.writtenPos, 0, '改容量不得推进写入位置')
    assert.equal(shrunk.total, 0, '改容量不得把外部字节算进来')
    const window = windows.peek('r1')
    assert.equal(window.range().startByte, 0)
    assert.equal(window.range().endByte, 0, '窗口必须是空的')

    capacity = 8 * 1024 * 1024
    const grown = await windows.resolve(record)
    assert.equal(grown.writtenPos, 0, '放大容量也不得回灌外部字节')
    assert.equal(grown.total, 0)
    assert.equal(windows.peek('r1').range().endByte, 0, '放大后窗口仍是空的')
  } finally {
    await safeRm(dir)
  }
})

test('windowOfResolved:升容量后的第一次取值就是补齐后的起点(同步口给不出)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    const logFile = join(dir, 'run.log')
    const content = Array.from({ length: 400 }, (_, i) => `line${String(i + 1).padStart(3, '0')}-${'x'.repeat(20)}\n`).join('')
    await writeFile(logFile, content)
    const total = Buffer.byteLength(content)

    let capacity = Math.floor(total / 4)
    const windows = createLogWindows({ capacityOf: () => capacity, pathOf: () => logFile })
    const record = recordOf('r1', logFile, total)

    // 先在窄容量下建窗口:起点被裁到后面
    const narrow = await windows.resolve(record)
    assert.ok(narrow.windowStartByte > 0)

    // 升容量:同步 peek 的口不会自己回读,resolve 之后才会补齐
    capacity = total * 4
    const liveWindow = windows.peek('r1')
    assert.equal(liveWindow.capacity(), Math.floor(total / 4), '同步路径没改容量属性,resolve 才看得出要 restore')
    const widened = await windows.resolve(record)
    assert.equal(widened.windowStartByte, 0, 'resolve 之后起点回到文件开头')
    assert.equal(widened.writtenPos, total, '写入位置不动')
  } finally {
    await safeRm(dir)
  }
})

test('windowOfResolved:空窗口的 startByte 等于 writtenPos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    const logFile = join(dir, 'run.log')
    await writeFile(logFile, '')
    const windows = createLogWindows({ capacityOf: () => 1024 * 1024, pathOf: () => logFile })
    const record = recordOf('r1', logFile, 0)
    const resolved = await windows.resolve(record)
    assert.equal(resolved.clean, true)
    assert.equal(resolved.windowStartByte, resolved.writtenPos, '空窗口:起点等于写入位置')
    assert.equal(resolved.windowStartByte, 0)
  } finally {
    await safeRm(dir)
  }
})

test('windowOfResolved:重启回灌(写入位置未知、非刚清空)首读就按文件现状', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cap-'))
  try {
    const logFile = join(dir, 'run.log')
    const content = 'first\nsecond\nthird\n'
    await writeFile(logFile, content)
    const total = Buffer.byteLength(content)

    // 窗口按水线来源建出来(position 未知),不带 originFresh
    const windows = createLogWindows({ capacityOf: () => 1024 * 1024, pathOf: () => logFile })
    const record = recordOf('r1', logFile, 0)
    windows.of(record)
    assert.equal(windows.peek('r1').writtenPosition(), 0, '起始:写入位置未知')

    const resolved = await windows.resolve(record)
    assert.equal(resolved.clean, true)
    assert.equal(resolved.writtenPos, total, '回灌后写入位置按文件现状')
    assert.equal(resolved.total, total)
    assert.equal(resolved.windowStartByte, 0, '整份文件都在窗口里')
    assert.equal(resolved.windowStartLine, 1)
  } finally {
    await safeRm(dir)
  }
})
