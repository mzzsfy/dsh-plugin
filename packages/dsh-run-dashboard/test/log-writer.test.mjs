import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLogWriter, reasonOfError } from '../src/lib/log-writer.mjs'

const withTempDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-log-writer-'))
  // 本用例里建过的 writer:收尾统一关掉。
  // 漏掉一个就会让它的 FileHandle 落到 GC 才释放,Node 会报
  // 「Closing file descriptor N on garbage collection」——那是真泄漏,不是噪音
  const opened = []
  const makeWriter = (options) => {
    const writer = createLogWriter(options)
    opened.push(writer)
    return writer
  }
  try {
    return await fn(dir, makeWriter)
  } finally {
    for (const writer of opened) {
      try {
        await writer.close()
      } catch {
        // 用例自己已经关过或关失败:收尾不再抛
      }
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('写入:普通追加推进写入位置', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.openAtEnd()
    const r1 = await writer.write('abc')
    assert.deepEqual(r1, { ok: true, byteStart: 0, byteEnd: 3 })
    const r2 = await writer.write('de')
    assert.deepEqual(r2, { ok: true, byteStart: 3, byteEnd: 5 })
    assert.equal(writer.writtenPosition(), 5)
    await writer.close()
    assert.equal(await readFile(join(dir, 'x.log'), 'utf8'), 'abcde')
  })
})

test('写入:空写入不推进位置', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    const result = await writer.write('')
    assert.deepEqual(result, { ok: true, byteStart: 0, byteEnd: 0 })
  })
})

test('写入:打开时定位到已有文件末尾', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const file = join(dir, 'x.log')
    const first = makeWriter({ file })
    await first.write('hello')
    await first.close()
    const second = makeWriter({ file })
    const pos = await second.openAtEnd()
    assert.equal(pos, 5)
    assert.equal(second.writtenPosition(), 5)
    await second.close()
  })
})

test('清空:截断到 0 并把写失败五个字段与空洞一起归零', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.write('abc')
    const before = writer.state()
    assert.equal(before.writtenPos, 3)
    await writer.truncate()
    const after = writer.state()
    assert.equal(after.writtenPos, 0)
    assert.equal(after.droppedBytes, 0)
    assert.equal(after.logWriteFailedCount, 0)
    assert.equal(after.logWriteFailed, false)
    assert.equal(after.logWriteFailedReason, null)
    assert.equal(after.holeStart, null)
    await writer.close()
  })
})

test('写失败:原因按 errno 归类', () => {
  assert.equal(reasonOfError({ code: 'ENOSPC' }), 'disk-full')
  assert.equal(reasonOfError({ code: 'EDQUOT' }), 'quota-exceeded')
  assert.equal(reasonOfError({ code: 'EACCES' }), 'directory-unwritable')
  assert.equal(reasonOfError({ code: 'EROFS' }), 'directory-unwritable')
  assert.equal(reasonOfError({ code: 'EWHATEVER' }), 'write-error')
  assert.equal(reasonOfError({}), 'write-error')
})

test('写失败:目录不可建时计入失败与丢弃字节,不抛出', async () => {
  await withTempDir(async (dir, makeWriter) => {
    // 用一个不可能建成的路径:父级是个文件
    const blocker = join(dir, 'blocker')
    const writer0 = makeWriter({ file: blocker })
    await writer0.write('x')
    await writer0.close()
    const writer = makeWriter({ file: join(blocker, 'x.log') })
    const result = await writer.write('abc')
    assert.equal(result.ok, false)
    const state = writer.state()
    assert.equal(state.logWriteFailed, true)
    assert.equal(state.logWriteFailedCount, 1)
    assert.equal(state.droppedBytes, 3)
    assert.equal(state.logWriteFailedReason, 'directory-unwritable')
  })
})

test('冻结:冻结后写入位置不再变化', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.write('abc')
    // 冻结要等排队的写入放完,是异步的
    await writer.freeze()
    const result = await writer.write('de')
    assert.equal(result.ok, false)
    assert.equal(writer.writtenPosition(), 3)
    assert.equal(writer.isFrozen(), true)
    await writer.close()
  })
})

test('冻结:进程退出前已排队的写入不会被吞掉', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.openAtEnd()
    // 子进程退出的典型时序:数据刚进队列,退出事件就到了
    const pending = [writer.write('tail-a'), writer.write('tail-b')]
    await writer.freeze()
    await writer.close()
    await Promise.all(pending)
    assert.equal(await readFile(join(dir, 'x.log'), 'utf8'), 'tail-atail-b')
  })
})

test('写入:UTF-8 多字节按字节推进位置', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    const result = await writer.write('中')
    assert.equal(result.byteEnd, 3, '中文在 UTF-8 里占 3 字节')
    const stat1 = await stat(join(dir, 'x.log'))
    assert.equal(stat1.size, 3)
    await writer.close()
  })
})

test('写失败:持续失败只通知一次,丢弃字节累加', async () => {
  await withTempDir(async (dir, makeWriter) => {
    let failures = 0
    let fail = true
    const writer = makeWriter({
      file: join(dir, 'x.log'),
      onFailure: () => {
        failures += 1
      },
      writeImpl: async (target, buffer, position) => {
        if (fail) throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' })
        return target.write(buffer, 0, buffer.length, position)
      },
    })
    await writer.write('a')
    await writer.write('bb')
    await writer.write('ccc')
    assert.equal(failures, 1)
    assert.equal(writer.state().logWriteFailedCount, 1)
    assert.equal(writer.state().droppedBytes, 6)
    assert.equal(writer.state().droppedBytesNow, 6, '失败期内 droppedBytesNow 与 droppedBytes 同步累加,且不再触发失败帧')
    assert.equal(writer.state().logWriteFailedReason, 'disk-full')
    assert.equal(writer.state().logWriteFailed, true, '同一原因持续失败期间失败状态不解除')
  })
})

test('写失败:失败期间没有输出时丢弃字节仍为 0', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({
      file: join(dir, 'x.log'),
      writeImpl: async () => {
        throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
      },
    })
    await writer.write('abc')
    await writer.write('')
    assert.equal(writer.state().droppedBytes, 3)
  })
})

test('写入:连续多段并发下发不会错位', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.openAtEnd()
    // 不等上一段写完就发下一段:典型是子进程连续吐输出
    const parts = ['aa', 'bbb', 'c', 'dddd', 'e']
    const results = await Promise.all(parts.map((part) => writer.write(part)))
    await writer.close()
    // 每段都拿到连续且递增的字节区间
    let expected = 0
    for (const result of results) {
      assert.equal(result.ok, true)
      assert.equal(result.byteStart, expected, `byteStart 应接在上一段后面: ${JSON.stringify(results)}`)
      expected = result.byteEnd
    }
    assert.equal(await readFile(join(dir, 'x.log'), 'utf8'), parts.join(''))
  })
})

test('写入:关闭前会放完排队的写入', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const writer = makeWriter({ file: join(dir, 'x.log') })
    await writer.openAtEnd()
    const pending = writer.write('tail')
    // 不等待写入完成就关:关之前必须把排队的内容写进去
    await writer.close()
    await pending
    assert.equal(await readFile(join(dir, 'x.log'), 'utf8'), 'tail')
  })
})

test('写失败:失败期间原因变了也通知一次', async () => {
  await withTempDir(async (dir, makeWriter) => {
    const reasons = []
    let code = 'ENOSPC'
    const writer = makeWriter({
      file: join(dir, 'x.log'),
      onFailure: ({ reason }) => reasons.push(reason),
      writeImpl: async () => {
        throw Object.assign(new Error('x'), { code })
      },
    })
    await writer.write('a')
    code = 'EROFS'
    await writer.write('b')
    assert.deepEqual(reasons, ['disk-full', 'directory-unwritable'])
    assert.equal(writer.state().logWriteFailedCount, 1, '原因变了不算新的一次失败')
  })
})

test('写失败恢复:报告空洞的起止与本次丢弃字节', async () => {
  await withTempDir(async (dir, makeWriter) => {
    let fail = false
    const recoveries = []
    const writer = makeWriter({
      file: join(dir, 'x.log'),
      onRecovery: (hole) => recoveries.push(hole),
      writeImpl: async (target, buffer, position) => {
        if (fail) throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
        return target.write(buffer, 0, buffer.length, position)
      },
    })
    await writer.write('abc')
    fail = true
    await writer.write('丢弃的一坨')
    fail = false
    await writer.write('de')
    assert.equal(recoveries.length, 1)
    const hole = recoveries[0]
    assert.equal(hole.holeStartByte, 3, '空洞起点是写失败前最后一个成功写入字节的结束位置')
    assert.equal(hole.holeEndByte, 3 + Buffer.byteLength('丢弃的一坨'))
    assert.equal(hole.droppedBytesNow, Buffer.byteLength('丢弃的一坨', 'utf8'))
    assert.equal(writer.state().logWriteFailed, false)
    assert.equal(writer.state().logWriteFailedReason, null)
    assert.equal(writer.state().holeStart, null)
    // 第二次失败期:droppedBytesNow 从零重新数,不再带上一次失败期的字节
    fail = true
    await writer.write('ee')
    assert.equal(writer.state().droppedBytesNow, 2)
    fail = false
    await writer.write('ff')
    assert.equal(recoveries.length, 2)
    assert.equal(recoveries[1].droppedBytesNow, 2, 'droppedBytesNow 是单次失败期的值,不是这一代累计')
    assert.equal(writer.state().droppedBytes, Buffer.byteLength('丢弃的一坨', 'utf8') + 2, 'droppedBytes 仍是整代累计')
  })
})

test('写失败恢复:写入位置越过空洞', async () => {
  await withTempDir(async (dir, makeWriter) => {
    let fail = false
    const writer = makeWriter({
      file: join(dir, 'x.log'),
      writeImpl: async (target, buffer, position) => {
        if (fail) throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
        return target.write(buffer, 0, buffer.length, position)
      },
    })
    await writer.write('abc') // 位置 3
    fail = true
    await writer.write('xxxx') // 丢弃 4
    fail = false
    await writer.write('de')
    assert.equal(writer.writtenPosition(), 9)
    assert.equal(await readFile(join(dir, 'x.log'), 'utf8'), 'abc\0\0\0\0de')
    assert.equal(writer.state().droppedBytes, 4)
    assert.equal(writer.state().logWriteFailedCount, 1)
  })
})
