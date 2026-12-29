import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readAfterByte, readBeforeLinePage, readTailPage } from '../src/lib/log-reader.mjs'

const PAGE = 256 * 1024
const SIZE = 4 * PAGE
const MAX_BUFFER = PAGE + 4 * 1024

// 在文件句柄边界观察实际分配,超限立即停止,避免旧实现继续为每个换行建对象。
function measuredFile(bytes, maxRead = Infinity, at = bytes.length) {
  const handle = {
    largest: 0,
    requested: 0,
    async read(buffer, offset, length, position) {
      this.largest = Math.max(this.largest, buffer.length)
      this.requested += length
      assert.ok(position + length <= at, '不得越过写入上界')
      assert.ok(buffer.length <= MAX_BUFFER, `读缓冲区 ${buffer.length} 字节,累计请求 ${this.requested} 字节`)
      const bytesRead = bytes.copy(buffer, offset, position, position + Math.min(length, maxRead))
      return { bytesRead, buffer }
    },
  }
  return { handle, at }
}

test('向后跟随:密集换行只取开头两行,不读取整份日志', async (t) => {
  const file = measuredFile(Buffer.alloc(SIZE, '\n'))
  const page = await readAfterByte(null, { ...file, afterByte: 0, limitLines: 2 })
  t.diagnostic(`最大缓冲区 ${file.handle.largest},累计请求 ${file.handle.requested}`)
  assert.ok(file.handle.requested <= MAX_BUFFER)
  assert.deepEqual(page.lines, [{ line: 1, byteStart: 0, text: '' }, { line: 2, byteStart: 1, text: '' }])
  assert.equal(page.nextByte, 2)
  assert.equal(page.atEnd, false)
})

test('打开日志:密集换行按绝对行号取尾页,总行数扫描之外只需一页', async (t) => {
  const file = measuredFile(Buffer.alloc(SIZE, '\n'))
  const page = await readTailPage(null, { ...file, limitLines: 3200 })
  t.diagnostic(`最大缓冲区 ${file.handle.largest},累计请求 ${file.handle.requested}`)
  assert.ok(file.handle.requested <= SIZE + MAX_BUFFER)
  assert.equal(page.totalLines, SIZE)
  assert.equal(page.lines.length, 3200)
  assert.deepEqual(page.lines[0], { line: SIZE - 3199, byteStart: SIZE - 3200, text: '' })
  assert.equal(page.nextByte, SIZE)
})

for (const [name, read, args, suffix] of [
  ['打开日志', readTailPage, {}, ''],
  ['向上翻页', readBeforeLinePage, { beforeLine: 3 }, '\nlast'],
  ['向后跟随', readAfterByte, { afterByte: 2 }, '\nlast'],
]) {
  test(`${name}:超长行只装预算内的完整码点,总长和行首仍按原文件`, async (t) => {
    const bytes = Buffer.concat([Buffer.from('a\n'), Buffer.alloc(SIZE, 'x'), Buffer.from(suffix)])
    bytes.write('汉', 2 + PAGE - 1)
    const file = measuredFile(bytes)
    const page = await read(null, { ...file, ...args, limitLines: 1 })
    t.diagnostic(`最大缓冲区 ${file.handle.largest},累计请求 ${file.handle.requested}`)
    assert.deepEqual(page.truncated, [{ byteOffset: 2, shownBytes: PAGE - 1, totalBytes: SIZE }])
    assert.equal(page.firstLine, 2)
    assert.equal(page.firstLineByte, 2)
    assert.equal(page.lines.length, 1)
    assert.ok(page.lines[0].text === 'x'.repeat(PAGE - 1), '截断不拆开汉字')
    assert.equal(page.atEnd, false)
    assert.equal(page.nextByte, read === readBeforeLinePage ? 2 : 2 + PAGE - 1)
  })
}

test('续读已终结的超长末行:截短时不提前吃掉换行,最后一页才越过它', async (t) => {
  const file = measuredFile(Buffer.concat([Buffer.alloc(SIZE, 'z'), Buffer.from('尾\n')]))
  const page = await readAfterByte(null, { ...file, afterByte: SIZE - PAGE })
  t.diagnostic(`最大缓冲区 ${file.handle.largest},累计请求 ${file.handle.requested}`)
  assert.deepEqual(page.truncated, [{ byteOffset: SIZE - PAGE, shownBytes: PAGE, totalBytes: PAGE + 3 }])
  assert.equal(page.nextByte, SIZE)
  assert.equal(page.atEnd, false)
  const last = await readAfterByte(null, { ...file, afterByte: page.nextByte })
  assert.deepEqual(last.lines, [{ line: 1, byteStart: SIZE, text: '尾' }])
  assert.equal(last.nextByte, file.at)
  assert.equal(last.atEnd, true)
})

test('续读未终结的末行:尚余多页时只分配一页,不重复扫描余下的行', async (t) => {
  const file = measuredFile(Buffer.alloc(SIZE, 'x'))
  const page = await readAfterByte(null, { ...file, afterByte: PAGE })
  t.diagnostic(`最大缓冲区 ${file.handle.largest},累计请求 ${file.handle.requested}`)
  assert.ok(file.handle.requested <= SIZE + MAX_BUFFER)
  assert.equal(page.nextByte, 2 * PAGE)
  assert.deepEqual(page.truncated, [{ byteOffset: PAGE, shownBytes: PAGE, totalBytes: SIZE - PAGE }])
})

test('向上翻页:句柄短读时仍然取到游标之前的一行', async () => {
  const file = measuredFile(Buffer.from('one\ntwo\nthree\nend'), 2)
  const page = await readBeforeLinePage(null, { ...file, beforeLine: 3, limitLines: 1 })
  assert.deepEqual(page.lines, [{ line: 2, byteStart: 4, text: 'two' }])
})

test('向后跟随:跨页查行尾遇到意外 EOF 时不虚报行长', async () => {
  const file = measuredFile(Buffer.alloc(2 * PAGE, 'x'), Infinity, SIZE)
  const page = await readAfterByte(null, { ...file, afterByte: 0 })
  assert.equal(page.ok, false)
  assert.deepEqual(page, { ok: false, reason: 'log/unreadable', detail: 'read-failed' })
})

test('末行半片段:坏字节逐个替换,预算按文本算、续读按源字节算', async () => {
  const file = measuredFile(Buffer.from([0x61, 0x0a, 0x62, 0xe2, 0x82, 0x63, 0x0a]), 2)
  const page = await readAfterByte(null, { ...file, afterByte: 3, limitBytes: 6 })
  assert.deepEqual(page.lines, [{ line: 2, byteStart: 3, text: '\ufffd\ufffd', ended: false }])
  assert.deepEqual(page.truncated, [{ byteOffset: 3, shownBytes: 2, totalBytes: 3 }])
  assert.equal(page.nextByte, 5)
})

test('向后跟随:行尾 LF 不占文本预算,下一行超长时不能挤入已装行的页', async () => {
  const file = measuredFile(Buffer.from('ab\ncd\n12345\n'))
  const page = await readAfterByte(null, { ...file, afterByte: 0, limitBytes: 4 })
  assert.deepEqual(page.lines.map((row) => row.text), ['ab', 'cd'])
  assert.deepEqual(page.truncated, [])
  assert.equal(page.nextByte, 6)
})

test('中间超长行只有真实预算切口才续读，其他半行仍顺延', async () => {
  const file = measuredFile(Buffer.from(`a\n${'x'.repeat(PAGE - 1)}汉${'y'.repeat(PAGE)}尾\nend\n`))
  const read = afterByte => readAfterByte(null, { ...file, afterByte, limitLines: 1 })
  const first = await read(2)
  assert.equal(first.nextByte, 2 + PAGE - 1)
  const second = await read(first.nextByte)
  assert.equal(second.firstLineByte, first.nextByte)
  assert.equal(second.lines[0].text.slice(0, 2), '汉y')
  const last = await read(second.nextByte)
  assert.equal(last.lines[0].text, 'yyy尾')
  assert.equal(last.truncated.length, 0)
  assert.equal((await read(first.nextByte + 3)).lines[0].text, 'end')
})
