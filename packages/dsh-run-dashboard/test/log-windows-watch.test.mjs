// 第 12 节 L859:同一 watcher 的文件替换与普通截短的单路检测。
// 两条路不能混:身份(dev+ino)变化走换代,同身份截短走活窗口重建;
// 一次解析只判一次身份,写入继续走旧句柄,新代不混入旧代字节。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, truncate, rename, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLogWindows } from '../src/lib/log-windows.mjs'
import { WINDOW_BYTES } from '../src/lib/frame-buffer.mjs'

const identityOfPath = async (path) => {
  const handle = await open(path, 'r')
  try {
    const stat = await handle.stat()
    return `${stat.dev}:${stat.ino}`
  } finally {
    await handle.close()
  }
}

const recordOf = (runId, overrides = {}) => ({
  runId,
  runSeq: 1,
  workspace: 'w',
  configId: 'c',
  cleared: true,
  state: 'running',
  status: 'running',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
})

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-watch-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const contentOf = (count, prefix = 'line') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(3, '0')}\n`).join('')

test('身份变化:换文件后换代一次,旧窗口转死,新窗口从第 1 行重建', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(20))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push({ runId, ...info }) })
    const record = recordOf('r1')

    const first = await windows.resolve(record)
    assert.equal(first.clean, true)
    assert.equal(first.totalLines, 20)
    assert.equal(first.windowStartLine, 1)
    const seqBefore = windows.peek('r1').runSeq()

    // 外部替换成另一个文件(rename 覆盖,ino 必变),内容更少
    const other = join(dir, 'other.log')
    await writeFile(other, contentOf(3, 'fresh'))
    await rename(other, file)

    const second = await windows.resolve(record)
    assert.equal(second.clean, true)
    assert.equal(second.totalLines, 3, '新代按当前文件重建')
    assert.equal(second.writtenPos, contentOf(3, 'fresh').length, '写入位置回到新文件长度')
    assert.equal(second.windowStartLine, 1, '从第 1 行开始,不沿用旧代边界')
    assert.equal(replaced.length, 1, '只通知一次')
    assert.equal(replaced[0].reason, 'identity')
    assert.equal(replaced[0].runId, 'r1')
    assert.ok(replaced[0].fileSize > 0)
    assert.match(replaced[0].identity, /^\d+:\d+$/)
    assert.equal(replaced[0].oldSeq, seqBefore)
    assert.notEqual(replaced[0].newSeq, seqBefore, '新窗口必须是新代次,不能沿用旧代')
    assert.equal(replaced[0].newSeq, seqBefore + 1, '代次只进一格')
    // 旧窗口成为死窗口,还能接待旧代游标
    assert.notEqual(windows.deadOf('r1'), null)
  })
})

test('同身份截短:不换代,活窗口清空并按当前全部文件从第 1 行重建', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    const shrinks = []
    await writeFile(file, contentOf(40))
    const windows = createLogWindows({
      pathOf: () => file,
      onReplace: (runId, info) => replaced.push(info),
      onShrink: (runId, info) => shrinks.push(info),
    })
    const record = recordOf('r1')
    const before = await windows.resolve(record)
    assert.equal(before.totalLines, 40)

    // 同一 inode 上截到非零长度后重写
    const shorter = contentOf(5, 'again')
    await writeFile(file, shorter)
    await truncate(file, Buffer.byteLength(shorter))

    const after = await windows.resolve(record)
    assert.equal(after.totalLines, 5, '按截短后的全部文件重建')
    assert.equal(after.writtenPos, Buffer.byteLength(shorter), '写入位置收到新长度')
    assert.equal(after.windowStartLine, 1, '从第 1 行重建')
    assert.deepEqual(replaced, [], '同身份截短不是换代:不发外部替换通知')
    assert.deepEqual(shrinks, [], '非写失败进行中不触发写失败统计口径')
    assert.match(windows.peek('r1').identity(), /^-?\d+:-?\d+$/, '身份仍登记在活窗口上')
  })
})

test('同身份截短到 0:窗口清空,保留内容为空,起点等于写入位置', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(10))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    await windows.resolve(record)

    await truncate(file, 0)
    const after = await windows.resolve(record)
    assert.equal(after.total, 0)
    assert.equal(after.totalLines, 0)
    assert.equal(after.windowStartByte, after.writtenPos, '空窗口:起点等于写入位置')
    assert.equal(after.writtenPos, 0)
    assert.equal(windows.peek('r1').isEmpty(), true)
    assert.deepEqual(replaced, [], '截短到 0 也不是换代')
  })
})

test('同大小替换但身份变化:仍按换代处理(不靠长度判)', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    const unchanged = contentOf(6)
    await writeFile(file, unchanged)
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    await windows.resolve(record)

    const sameSize = contentOf(6, 'line')
    assert.equal(Buffer.byteLength(sameSize), Buffer.byteLength(unchanged), '长度一致')
    const other = join(dir, 'other.log')
    await writeFile(other, sameSize)
    await rename(other, file)

    const after = await windows.resolve(record)
    assert.equal(replaced.length, 1)
    assert.equal(replaced[0].reason, 'identity', '长度没变但身份变了:这是另一个文件')
    assert.equal(after.totalLines, 6)
    assert.notEqual(windows.deadOf('r1'), null, '旧窗口转死')
  })
})

test('身份不变的外部追加:既不换代也不截短重建,只在写入位置内读取', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(4))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    const before = await windows.resolve(record)
    const writtenBefore = before.writtenPos

    // 同一文件追加(身份不变、长度变大):不属于 DSH 写入,不改变写入位置
    const handle = await open(file, 'a')
    await handle.write('appended\n')
    await handle.close()

    const after = await windows.resolve(record)
    assert.equal(replaced.length, 0, '追加不是换代也不是截短')
    assert.equal(after.writtenPos, writtenBefore, '写入位置不动:外部追加不推进')
    assert.equal(after.total, writtenBefore, '读取上界仍停在写入位置')
    assert.equal(after.totalLines, 4, '追加的内容不进读取')
  })
})

test('同一轮解析里身份与长度取自同一份 stat:替换后长度与身份不会各判一半', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    await writeFile(file, contentOf(8))
    const windows = createLogWindows({ pathOf: () => file })
    const record = recordOf('r1')
    const first = await windows.resolve(record)
    assert.equal(first.totalLines, 8)

    // 换成「更长的另一个文件」:只按长度判会误认为普通追加,必须按身份换代
    const longer = contentOf(20, 'zzz')
    const other = join(dir, 'b.log')
    await writeFile(other, longer)
    await rename(other, file)

    const after = await windows.resolve(record)
    assert.equal(after.totalLines, 20, '按新文件的全部内容重建')
    assert.equal(after.writtenPos, Buffer.byteLength(longer), '写入位置与新文件长度一致')
    assert.equal(after.total, Buffer.byteLength(longer), '读取上界与新文件长度一致')
    assert.equal(after.windowStartLine, 1)
  })
})

test('消失后重建(同路径新文件):按文档回灌,新窗口从第 1 行开始', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(12))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    await windows.resolve(record)

    const rebuilt = contentOf(2, 'new')
    // 新身份要可判:重建文件与原文件必须同时存在才算得到另一个 inode。先删后建时
    // 是否复用刚释放的 inode 由文件系统决定,复用了就与同身份截短不可区分(换代不触发)
    const rebuiltFile = join(dir, 'rebuilt.log')
    await writeFile(rebuiltFile, rebuilt)
    await rm(file)
    const missing = await windows.resolve(record)
    assert.equal(missing.clean, false, '文件不在时如实报不可读')

    await rename(rebuiltFile, file)
    const after = await windows.resolve(record)
    assert.equal(after.clean, true, '重建后可读')
    assert.equal(after.totalLines, 2)
    assert.equal(after.writtenPos, Buffer.byteLength(rebuilt))
    assert.equal(after.windowStartLine, 1, '重建的文件从第 1 行回灌')
    assert.equal(replaced.length, 1)
    assert.equal(replaced[0].reason, 'identity')
  })
})

test('ACC-AGENT-29 已退出后改名并新建同名日志不换代', async () => {
  await withDir(async dir => {
    const file = join(dir, 'run.log')
    const replaced = []
    const windows = createLogWindows({ pathOf: () => file, onReplace: id => replaced.push(id) })
    const record = recordOf('r1', { state: 'exited', status: 'exited' })
    await writeFile(file, contentOf(10))
    await windows.resolve(record)
    const seq = record.runSeq
    await rename(file, join(dir, 'run.old'))
    await writeFile(file, contentOf(3))
    const after = await windows.resolve(record)
    assert.equal(after.clean, true)
    assert.equal(record.runSeq, seq)
    assert.deepEqual(replaced, [])
  })
})

test('终态记录不比身份:已确认终态的同身份截短只收读取上界', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(10))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1', { state: 'exited', status: 'exited' })
    await windows.resolve(record)

    await truncate(file, Buffer.byteLength(contentOf(4)))
    const after = await windows.resolve(record)
    assert.equal(after.clean, true)
    assert.equal(after.totalLines, 4)
    // 已确认终态:同身份截短同样只收上界,不发换代通知
    assert.deepEqual(replaced, [], '终态记录不参与身份换代')
  })
})

test('读取边界:换代后新窗口的 nextByte/atEnd 从重建后的文件算起', async () => {
  const { readTailPage, readBeforeLinePage } = await import('../src/lib/log-reader.mjs')
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    await writeFile(file, contentOf(30))
    const windows = createLogWindows({ pathOf: () => file })
    const record = recordOf('r1')
    await windows.resolve(record)

    const fresh = contentOf(4, 're')
    await writeFile(file, fresh)
    await truncate(file, Buffer.byteLength(fresh))
    const after = await windows.resolve(record)
    assert.equal(after.writtenPos, Buffer.byteLength(fresh))

    // 打开页只认重建后的上界
    const tail = await readTailPage(file, { at: after.total, limitLines: 100 })
    assert.equal(tail.ok, true)
    assert.deepEqual(tail.lines.map((row) => row.text), ['re001', 're002', 're003', 're004'])
    assert.equal(tail.atEnd, true)

    // 向上翻页同样从重建后的第 1 行起
    const before = await readBeforeLinePage(file, { beforeLine: 3, limitLines: 100, at: after.total })
    assert.equal(before.ok, true)
    assert.deepEqual(before.lines.map((row) => row.text), ['re001', 're002'])
  })
})

test('写入仍走旧句柄:换代时未关闭的旧写入流写到旧文件,新代读不到这些字节', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(10))
    // 写入流指向当前 inode(DSH 进程自己的日志句柄)
    const live = await open(file, 'a')
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    await windows.resolve(record)

    // 外部先把旧文件挪走再放新文件(Windows 不允许覆盖被打开的 inode)
    const parked = join(dir, 'parked.log')
    await rename(file, parked)
    const fresh = contentOf(3, 'new')
    await writeFile(file, fresh)

    const after = await windows.resolve(record)
    assert.equal(replaced.length, 1, '变一个文件:只换代一次')
    assert.equal(after.total, Buffer.byteLength(fresh), '新代上界只认新文件')

    // 旧写入流继续写:写进被挪走的那个 inode
    await live.write('ghost' + String.fromCharCode(10))
    await live.close()

    const again = await windows.resolve(record)
    assert.equal(replaced.length, 1, '旧句柄写入不触发换代')
    assert.equal(again.total, Buffer.byteLength(fresh), '上界不变')
    const { readTailPage } = await import('../src/lib/log-reader.mjs')
    const tail = await readTailPage(file, { at: again.total, limitLines: 100 })
    assert.deepEqual(tail.lines.map((row) => row.text), ['new001', 'new002', 'new003'], '新代读不到旧句柄写的字节')
    // 旧代内容进了死窗口接待范围,而不是混进新代
    assert.notEqual(windows.deadOf('r1'), null)
  })
})

test('订阅重建:换代后同一条记录的身份元数据随之更新,后续解析不再重复换代', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const replaced = []
    await writeFile(file, contentOf(5))
    const windows = createLogWindows({ pathOf: () => file, onReplace: (runId, info) => replaced.push(info) })
    const record = recordOf('r1')
    await windows.resolve(record)
    const identityBefore = windows.peek('r1').identity()
    assert.match(identityBefore, /^\d+:\d+$/)

    const other = join(dir, 'b.log')
    await writeFile(other, contentOf(2, 'x'))
    await rename(other, file)
    await windows.resolve(record)
    const identityAfter = windows.peek('r1').identity()
    assert.notEqual(identityAfter, identityBefore, '活窗口带上新文件身份')
    assert.equal(replaced.length, 1)

    // 再解析几次:身份已对齐,不会重复换代
    await windows.resolve(record)
    await windows.resolve(record)
    assert.equal(replaced.length, 1, '身份已记录,不重复通知')
  })
})

test('旧代游标:换代发生在 resolve 里,后置比对必须判无效并给出新代', async () => {
  const { createService } = await import('../src/lib/service.mjs')
  const { logPathIn } = await import('../src/lib/service.mjs')
  const { mkdir } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await withDir(async (dir) => {
    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    })
    try {
      await service.init()
      const logFile = logPathIn(dir, 'w', 'c1')
      await mkdir(dirname(logFile), { recursive: true })
      await writeFile(logFile, 'needle\n')
      service.store.replace({
        runId: 'r-gen',
        runSeq: 1,
        workspace: 'w',
        configId: 'c1',
        cleared: true,
        state: 'running',
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      // 建起第 1 代的窗口
      await service.runAction('log', { runId: 'r-gen', limitLines: 10 })

      // 外部换成同样长度的另一个文件(只靠长度看不出来)
      const parked = join(dir, 'parked.log')
      await rename(logFile, parked)
      await writeFile(logFile, 'orange\n')

      // 带旧代游标的跟随请求:换代发生在 resolve 内部,必须判游标失效
      const stale = await service.runAction('log', { runId: 'r-gen', afterByte: 0, runSeq: 1, limitLines: 10 })
      assert.equal(stale.ok, false, '旧代游标不能读到新代内容')
      assert.equal(stale.code, 'log/invalid-cursor')
      assert.equal(stale.runSeq, 2, '如实给出新代次')

      // 记录上的代次已经落成新代
      assert.equal(service.recordOf('r-gen').runSeq, 2)

      // 不带游标的打开请求读到新代内容
      const opened = await service.runAction('log', { runId: 'r-gen', limitLines: 10 })
      assert.equal(opened.ok, true)
      assert.equal(opened.runSeq, 2)
      assert.deepEqual(opened.lines.map((row) => row.text), ['orange'])

      // 用新代游标就能继续读
      const fresh = await service.runAction('log', { runId: 'r-gen', afterByte: 0, runSeq: 2, limitLines: 10 })
      assert.equal(fresh.ok, true, '新代游标可用')
    } finally {
      await service.shutdown()
    }
  })
})

test('resolve(record, consume):回调在句柄关闭前拿到原文件内容,rename 之后也一样', async () => {
  const { readTailPage } = await import('../src/lib/log-reader.mjs')
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    await writeFile(file, 'needle\n')
    const windows = createLogWindows({ pathOf: () => file })
    const record = recordOf('r1')
    await windows.resolve(record)

    // 外部换成同长度的另一个文件
    const parked = join(dir, 'parked.log')
    await rename(file, parked)
    await writeFile(file, 'orange\n')

    // 解析时换代:回调必须读到**新代**那个文件(就是路径现在指向的 orange)
    let seen = null
    const resolved = await windows.resolve(record, async ({ handle, resolved: info }) => {
      const page = await readTailPage(file, { at: info.total, limitLines: 10, handle })
      seen = { lines: page.lines.map((row) => row.text), total: info.total, replaced: info.replaced, runSeq: info.runSeq }
      return info
    })
    assert.equal(resolved.replaced, true, '这次解析里发生了换代')
    assert.equal(resolved.runSeq, 2)
    assert.deepEqual(seen.lines, ['orange'], '回调读到的是新代内容')
    assert.equal(seen.total, Buffer.byteLength('orange\n'))
    assert.equal(seen.runSeq, resolved.runSeq, '回调看到的代次与返回值一致')

    // 回调拿到句柄之后仍然可用:**由 resolve 负责关闭**,回调自己不许关
    let handleAfter = null
    await windows.resolve(record, async ({ handle }) => {
      handleAfter = handle
      return null
    })
    // 句柄已被 resolve 关闭:再读会失败(证明关闭点归 resolve 管)
    await assert.rejects(async () => {
      const buffer = Buffer.alloc(4)
      await handleAfter.read(buffer, 0, 4, 0)
    })
  })
})

test('resolve(record, consume):没有换代时也用同一个句柄读,内容与分辨率一致', async () => {
  const { readTailPage, readBeforeLinePage } = await import('../src/lib/log-reader.mjs')
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const content = contentOf(6)
    await writeFile(file, content)
    const windows = createLogWindows({ pathOf: () => file })
    const record = recordOf('r1')
    let tailSeen = null
    let beforeSeen = null
    const resolved = await windows.resolve(record, async ({ handle, resolved: info }) => {
      const tail = await readTailPage(file, { at: info.total, limitLines: 10, handle })
      const before = await readBeforeLinePage(file, { beforeLine: 3, limitLines: 10, at: info.total, handle })
      tailSeen = tail.lines.map((row) => row.text)
      beforeSeen = before.lines.map((row) => row.text)
      return info
    })
    assert.equal(resolved.replaced, false)
    assert.equal(tailSeen.length, 6)
    assert.deepEqual(beforeSeen, ['line001', 'line002'], '同一个句柄上先后两次读都正常')
  })
})

test('resolve(record, consume):回调**开始之后**才 rename,本次读取仍落在原文件上', async () => {
  const { readTailPage } = await import('../src/lib/log-reader.mjs')
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    await writeFile(file, 'needle\n')
    const windows = createLogWindows({ pathOf: () => file })
    const record = recordOf('r1')
    await windows.resolve(record)

    // 回调一开始就由外部把文件换掉:句柄已经在手上,这一次读必须还是 needle
    let seen = null
    let renamedInside = false
    const resolved = await windows.resolve(record, async ({ handle, resolved: info }) => {
      const parked = join(dir, 'parked.log')
      await rename(file, parked)
      await writeFile(file, 'orange\n')
      renamedInside = true
      // 换文件之后才读:句柄指向原文件,拿到的必须还是原来那一代的内容
      const page = await readTailPage(file, { at: info.total, limitLines: 10, handle })
      seen = { lines: page.lines.map((row) => row.text), total: info.total, runSeq: info.runSeq, replaced: info.replaced }
      return info
    })
    assert.equal(renamedInside, true, 'rename 确实发生在回调内部')
    assert.deepEqual(seen.lines, ['needle'], '读到的是本次解析打开的那个文件,不是路径上的新文件')
    assert.equal(seen.total, Buffer.byteLength('needle\n'))
    assert.equal(resolved.replaced, false, '这一次解析本身没有换代:换文件发生在读取之后')

    // 下一次解析才会发现身份变了
    let next = null
    const resolved2 = await windows.resolve(record, async ({ handle, resolved: info }) => {
      const page = await readTailPage(file, { at: info.total, limitLines: 10, handle })
      next = { lines: page.lines.map((row) => row.text), runSeq: info.runSeq }
      return info
    })
    assert.equal(resolved2.replaced, true, '下一次解析发现身份变化')
    assert.deepEqual(next.lines, ['orange'], '新代读到新文件内容')
    assert.equal(next.runSeq, 2)
  })
})

test('轮转文件索引超出安全整数时仍能区分相邻文件', async () => {
  const { identityOf } = await import('../src/lib/log-windows.mjs')
  const ino = 2n ** 60n
  assert.equal(Number(ino), Number(ino + 1n))
  assert.notEqual(identityOf({ dev: 1n, ino }), identityOf({ dev: 1n, ino: ino + 1n }))
  const signed = BigInt.asIntN(64, 2n ** 63n + ino)
  assert.notEqual(identityOf({ dev: 1n, ino: signed }), null)
  assert.notEqual(identityOf({ dev: 1n, ino: signed }), identityOf({ dev: 1n, ino: signed + 1n }))
  assert.equal(identityOf({ dev: 1n, ino: 0n }), null)
})

test('HTTP 与 Agent 两条路都按同一份游标判定:rename 之后旧游标一律 invalid-cursor', async () => {
  const { createService, logPathIn } = await import('../src/lib/service.mjs')
  const { mkdir } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await withDir(async (dir) => {
    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
      scanWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
      inspectWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    })
    try {
      await service.init()
      const logFile = logPathIn(dir, 'w', 'c1')
      await mkdir(dirname(logFile), { recursive: true })
      await writeFile(logFile, 'needle\n')
      service.store.replace({
        runId: 'r-http',
        runSeq: 1,
        workspace: 'w',
        configId: 'c1',
        cleared: true,
        state: 'running',
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      await service.runAction('log', { runId: 'r-http', limitLines: 10 })
      await rename(logFile, join(dir, 'parked.log'))
      await writeFile(logFile, 'orange\n')

      // HTTP 路:走 runAction 的 'log' 分支
      const http = await service.runAction('log', { runId: 'r-http', afterByte: 0, runSeq: 1, limitLines: 10 })
      assert.notEqual(http.ok, true, 'HTTP 路不得用旧游标读到新代内容')
      assert.equal(http.code, 'log/invalid-cursor')
      assert.equal(http.runSeq, 2)

      // Agent 路:走工具面同一份处理函数
      const agent = await service.readLog({ runId: 'r-http', afterByte: 0, runSeq: 1, limitLines: 10 })
      assert.notEqual(agent.ok, true, 'Agent 路不得用旧游标读到新代内容')
      assert.equal(agent.code, 'log/invalid-cursor')
      assert.equal(agent.runSeq, 2)

      // 两条路在新代游标上都能正常读,内容一致
      const agentNew = await service.readLog({ runId: 'r-http', afterByte: 0, runSeq: 2, limitLines: 10 })
      assert.equal(agentNew.ok, true)
      assert.deepEqual(agentNew.lines.map((row) => row.text), ['orange'])
    } finally {
      await service.shutdown()
    }
  })
})

test('w17 契约:null handle 只在打开失败出现,回调异常原样抛出,resolved 字段与同句柄一致', async () => {
  const { readTailPage } = await import('../src/lib/log-reader.mjs')
  await withDir(async (dir) => {
    const file = join(dir, 'run.log')
    const windows = createLogWindows({ pathOf: () => file })

    // 文件不存在:clean=false 且**不调用回调**(w17 按 clean 判不可读,不需要 null handle)
    let calledOnMissing = false
    const missing = await windows.resolve(recordOf('r-missing'), async () => {
      calledOnMissing = true
      return null
    })
    assert.equal(missing.clean, false)
    assert.equal(calledOnMissing, false, '拿不到文件时不进回调')

    // 未过清空点:同样不走回调
    await writeFile(file, 'hello\n')
    let calledUncleared = false
    const uncleared = await windows.resolve({ ...recordOf('r-uncleared'), cleared: false }, async () => {
      calledUncleared = true
      return null
    })
    assert.equal(uncleared.cleared, false)
    assert.equal(calledUncleared, false, '未过清空点时不进回调')

    // 正常路径:resolved 的 total / windowStartByte / writtenPos 与同句柄读到的一致。
    // 写入位置要覆盖整段内容,不然读取上界只到前一行
    const content = 'aaaa\nbbbb\ncccc\n'
    const fullRecord = { ...recordOf('r1'), writtenPos: Buffer.byteLength(content) }
    await writeFile(file, content)
    await windows.resolve(fullRecord)
    let seen = null
    const resolved = await windows.resolve(fullRecord, async ({ handle, resolved: info }) => {
      assert.notEqual(handle, null, '正常路径必须给真实句柄')
      const stat = await handle.stat()
      seen = { size: stat.size, total: info.total, windowStartByte: info.windowStartByte, writtenPos: info.writtenPos }
      return info
    })
    assert.equal(seen.total, Math.min(seen.size, seen.writtenPos), 'total = min(size, writtenPos)')
    assert.equal(seen.windowStartByte <= seen.total, true, 'windowStartByte 落在读取上界之内')
    assert.equal(resolved.total, seen.total)

    // 回调抛错:原样上抛,不被包装
    await assert.rejects(
      () =>
        windows.resolve(recordOf('r1'), async () => {
          const error = new Error('w17-sentinel')
          error.code = 'W17_SENTINEL'
          throw error
        }),
      (error) => error.message === 'w17-sentinel' && error.code === 'W17_SENTINEL',
    )

    // 抛错之后串行链仍然可用:下一次 resolve 正常
    let afterError = null
    await windows.resolve(fullRecord, async ({ handle, resolved: info }) => {
      const page = await readTailPage(file, { at: info.total, limitLines: 10, handle })
      afterError = page.lines.map((row) => row.text)
      return info
    })
    assert.deepEqual(afterError, ['aaaa', 'bbbb', 'cccc'], '抛错之后串行链仍然可用,并且能读满整段')
  })
})
