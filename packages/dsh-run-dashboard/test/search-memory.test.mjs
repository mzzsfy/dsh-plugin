import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createDeepSearch, MAX_MATCH_LINE_BYTES, MAX_SNAPSHOTS_PER_PANEL, PAGE_BYTE_BUDGET, SUMMARY_CHARS } from '../src/lib/deep-search.mjs'

const MIB = 1024 * 1024
const LOG_LIMIT = 16 * MIB
const LONG_LINE = 5 * MIB
const needle = 'needle'

function resolveWindow(file, windowStartByte = 0, writtenPos) {
  return async (record, consume) => {
    const handle = await open(file, 'r')
    try {
      const resolved = { runSeq: record.runSeq, clean: true, windowStartByte, writtenPos: writtenPos ?? (await handle.stat()).size }
      return await consume({ handle, resolved })
    } finally {
      await handle.close()
    }
  }
}

async function search(file, wholeWord = false) {
  const record = { runId: 'test', runSeq: 1, cleared: true }
  const deep = createDeepSearch({
    lookup: () => record,
    corrupted: () => false,
    windowOfResolved: resolveWindow(file),
    limitBytes: () => LOG_LIMIT,
  })
  const result = await deep.start({ runId: record.runId, pattern: needle, regex: false, wholeWord, caseSensitive: false })
  assert.equal(result.ok, true, result.code)
  const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
  assert.equal(context.ok, true, context.code)
  return { result, context }
}

async function logFile(t, content) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-search-memory-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'run.log')
  await writeFile(file, content)
  return file
}

if (process.argv[2] === '--wide') {
  const { result, context } = await search(process.argv[3], true)
  assert.equal(result.totalMatches, 1)
  assert.equal(result.page.items[0].inTruncatedTail, true)
  assert.ok(context.lines[0].startsWith('𠮷'))
} else if (process.argv[2] === '--probe') {
  const { result, context } = await search(process.argv[3])
  assert.equal(result.totalMatches, 2)
  assert.deepEqual(result.page.items.map(hit => hit.inTruncatedTail), [false, true])
  assert.equal(result.page.items[0].summary, needle + 'x'.repeat(SUMMARY_CHARS - needle.length) + '…')
  assert.equal(context.lines[0].length, PAGE_BYTE_BUDGET)
  assert.equal(context.truncated[0].shownBytes, PAGE_BYTE_BUDGET)
  assert.equal(context.truncated[0].totalBytes, LONG_LINE + needle.length * 2)
} else {
  test('深搜小堆：跨块 ASCII 末行首尾均命中，摘要和上下文只返回保留段', async t => {
    const file = await logFile(t, needle + 'x'.repeat(LONG_LINE) + needle)
    // 命令行堆上限优先于宿主 NODE_OPTIONS，工作线程的限制可能被它覆盖。
    execFileSync(process.execPath, ['--max-old-space-size=48', fileURLToPath(import.meta.url), '--probe', file], {
      stdio: 'pipe', windowsHide: true, timeout: 30 * 1000,
    })
  })

  test('深搜小堆：长行以非 BMP 开头且整词匹配，不建逐字符数组', async t => {
    const file = await logFile(t, `𠮷${'x'.repeat(8 * MIB)} ${needle}`)
    execFileSync(process.execPath, ['--max-old-space-size=48', fileURLToPath(import.meta.url), '--wide', file], {
      stdio: 'pipe', windowsHide: true, timeout: 30 * 1000,
    })
  })

  test('长行上下文只读预算前缀，跨块行尾回车不计入正文', async () => {
    const buffer = Buffer.from(`${needle}${'x'.repeat(MIB)}${'\r'.repeat(PAGE_BYTE_BUDGET)}\n`)
    let largest = 0
    const handle = {
      stat: async () => ({ size: buffer.length }),
      read: async (target, offset, size, at) => {
        largest = Math.max(largest, target.length)
        return { bytesRead: buffer.copy(target, offset, at, at + size) }
      },
    }
    const deep = createDeepSearch({
      lookup: runId => ({ runId, runSeq: 1, cleared: true }), corrupted: () => false,
      limitBytes: () => LOG_LIMIT,
      windowOfResolved: (record, consume) => consume({ handle, resolved: { runSeq: 1, clean: true, windowStartByte: 0, writtenPos: buffer.length } }),
    })
    const result = await deep.start({ runId: 'a', pattern: needle, regex: false, wholeWord: false, caseSensitive: true })
    assert.equal(result.ok, true)
    largest = 0
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.truncated[0].totalBytes, MIB + needle.length)
    assert.equal(context.lines[0].length, PAGE_BYTE_BUDGET)
    assert.ok(largest <= PAGE_BYTE_BUDGET + 4, `单次读取申请 ${largest} 字节`)
  })

  test('同一面板并发创建不同记录的快照也不能突破名额，反复重搜后断开全部回收', async t => {
    const file = await logFile(t, needle)
    const deep = createDeepSearch({
      lookup: runId => ({ runId, runSeq: 1, cleared: true }), corrupted: () => false,
      windowOfResolved: resolveWindow(file), limitBytes: () => LOG_LIMIT,
    })
    const start = runId => deep.start({ runId, pattern: needle, panelId: 'p', regex: false, wholeWord: false, caseSensitive: true })
    const results = await Promise.all(Array.from({ length: MAX_SNAPSHOTS_PER_PANEL + 2 }, (_, i) => start(String(i))))
    assert.ok(results.every(result => result.ok))
    assert.equal(deep.liveCount(), MAX_SNAPSHOTS_PER_PANEL)
    for (let i = 0; i < 32; i += 1) assert.equal((await start('again')).ok, true)
    assert.equal(deep.releasePanel('p'), MAX_SNAPSHOTS_PER_PANEL)
    assert.equal(deep.retainedBytes(), 0)
    assert.equal(deep.liveCount(), 0)
  })

  test('窗口回溯遇超预算无换行行：明确拒绝，不发布残缺快照', async () => {
    const size = MAX_MATCH_LINE_BYTES + 1
    const handle = {
      stat: async () => ({ size }),
      read: async (target, offset, length) => {
        target.fill(0x78, offset, offset + length)
        return { bytesRead: length }
      },
    }
    const deep = createDeepSearch({
      lookup: runId => ({ runId, runSeq: 1, cleared: true }), corrupted: () => false,
      limitBytes: () => LOG_LIMIT,
      windowOfResolved: (record, consume) => consume({ handle, resolved: { runSeq: 1, clean: true, windowStartByte: size - 100, writtenPos: size } }),
    })
    const result = await deep.start({ runId: 'a', pattern: needle, regex: true, wholeWord: false, caseSensitive: true })
    assert.equal(result.reason, 'snapshot-limit')
    assert.equal(deep.liveCount(), 0)
  })

  test('窗口落在行内：搜索整行，上下文只返回保留段一次，截短按原行首计', async t => {
    const file = await logFile(t, `head\nabc${needle}\nend`)
    const deep = createDeepSearch({
      lookup: runId => ({ runId, runSeq: 1, cleared: true }), corrupted: () => false,
      windowOfResolved: resolveWindow(file, 8, 18), limitBytes: () => LOG_LIMIT,
    })
    const result = await deep.start({ runId: 'a', pattern: 'abc', regex: false, wholeWord: false, caseSensitive: true })
    assert.equal(result.page.items[0].line, 2)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.deepEqual(context.lines, [needle, 'end'])
    assert.equal(context.matchLine, 0)
    assert.deepEqual(context.truncated, [{ lineIndex: 0, byteOffset: 5, shownBytes: 6, totalBytes: 9 }])
  })

  for (const [name, prefix, head] of [
    ['窗口前的字节不占页预算', 'x'.repeat(PAGE_BYTE_BUDGET + 1), ''],
    ['窗口切入汉字保留完整码点', 'x', '中'],
  ]) {
    test(`深搜上下文与命中尾标使用相同保留段：${name}`, async t => {
      const content = prefix + head + needle + 'x'.repeat(MIB - needle.length - (head ? 2 : 0))
      const file = await logFile(t, content)
      const writtenPos = Buffer.byteLength(content)
      const deep = createDeepSearch({
        lookup: runId => ({ runId, runSeq: 1, cleared: true }), corrupted: () => false,
        windowOfResolved: resolveWindow(file, writtenPos - MIB, writtenPos), limitBytes: () => LOG_LIMIT,
      })
      const result = await deep.start({ runId: 'a', pattern: needle, regex: false, wholeWord: false, caseSensitive: true })
      const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
      assert.equal(context.lines[0].slice(0, head.length + needle.length), head + needle)
      assert.equal(context.inTruncatedTail, false)
      assert.equal(result.page.items[0].inTruncatedTail, false)
    })
  }

  test('深搜长行摘要与共用规则一致：转义、首尾空白、非 BMP、截断处空白', async t => {
    const prefix = ' \t'.repeat(SUMMARY_CHARS) + '\x1b[31m' + needle + '\x1b[0m'
    const first = prefix + '𠮷'.repeat(SUMMARY_CHARS - needle.length - 1) + '  末尾'
    const second = prefix + ' '.repeat(SUMMARY_CHARS * 2)
    const file = await logFile(t, `${first}\r\n${second}\n`)
    const { result, context } = await search(file)
    assert.deepEqual(result.page.items.map(hit => hit.summary), [needle + '𠮷'.repeat(SUMMARY_CHARS - needle.length - 1) + ' …', needle])
    assert.deepEqual(context.lines, [first, second])
  })

  test('页末落在 ANSI 序列内部时，半截颜色码不能掩盖尾部命中', async t => {
    const file = await logFile(t, 'x'.repeat(PAGE_BYTE_BUDGET - 7) + needle.slice(0, 3) + '\x1b[31m' + needle.slice(3))
    const { result, context } = await search(file)
    assert.ok(context.lines[0].endsWith('\x1b[31'))
    assert.equal(context.inTruncatedTail, true)
    assert.equal(result.page.items[0].inTruncatedTail, true)
  })

  test('深搜跨块：坏字节、合法多字节和转义相邻，命中剥离转义但上下文保留原文', async t => {
    const prefix = 'x'.repeat(PAGE_BYTE_BUDGET - 2)
    const tail = '中nee\x1b[31mdle\x1b[0m\r\n'
    const file = await logFile(t, Buffer.concat([Buffer.from(prefix + tail), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('中' + tail)]))
    const { result, context } = await search(file)
    assert.deepEqual(result.page.items.map(hit => [hit.line, hit.byte, hit.inTruncatedTail]), [
      [1, 0, true], [2, Buffer.byteLength(prefix + tail), false],
    ])
    assert.equal(result.page.items[1].summary, '\ufffd\ufffd\ufffd中中needle')
    assert.equal(context.lines[0].length, prefix.length)
    assert.equal(context.truncated[0].shownBytes, prefix.length)
    assert.equal(context.lines[1], '\ufffd\ufffd\ufffd中中nee\x1b[31mdle\x1b[0m')
  })
}
