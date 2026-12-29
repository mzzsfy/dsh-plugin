// 日志读取侧(第 7 节行计数口径 + 第 12 节 log 三组参数):行切分、解码、打开 / 向上翻页 / 向后跟随。
// 全部用例落在真实临时文件上:读取的数据来源就是磁盘上的字节。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_FOLLOW_LINES,
  DEFAULT_LIMIT_LINES,
  DEFAULT_PAGE_LINES,
  MAX_LIMIT_LINES,
  PAGE_BYTE_BUDGET,
  alignToCodePoint,
  countNewlines,
  decodeBytes,
  decodeWithUnits,
  lineNumberOfByte,
  measureLog,
  openLogFile,
  packByBudget,
  readAfterByte,
  readBeforeLinePage,
  readTailPage,
  splitLines,
} from '../src/lib/log-reader.mjs'

const withFile = async (content, fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-log-reader-'))
  const file = join(dir, 'x.log')
  try {
    await writeFile(file, content)
    return await fn(file, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 文件长度:读取的上界 at 由调用方给(服务层取 min(文件长度, 写入位置))
const atOf = async (file) => {
  const handle = await open(file, 'r')
  try {
    return (await handle.stat()).size
  } finally {
    await handle.close()
  }
}

const readTail = (file, options) => readTailPage(file, options)
const readBefore = (file, options) => readBeforeLinePage(file, options)
const readAfter = (file, options) => readAfterByte(file, options)

// 无关前缀大于整页，窗口与页共用同一份行数和句柄。
const prefixLines = PAGE_BYTE_BUDGET * 4
for (const [name, read, options, expected, texts] of [
  ['尾页', readTail, {}, 3, ['last']],
  ['上翻', readBefore, { beforeLine: prefixLines + 3 }, 2, ['beta']],
  ['跟随到末尾', readAfter, { afterByte: prefixLines + 'alpha\nbeta\nlast'.length }, 4, []],
  ['跟随末行', readAfter, { afterByte: prefixLines + 'alpha\nbeta\n'.length }, 3, ['last']],
  ['窗口内首个完整行', readAfter, { afterByte: 0, windowStart: prefixLines + 1 }, 2, ['beta']],
]) {
  test(`已量总行数:${name}不再扫描整份日志`, async () => {
    const content = '\n'.repeat(prefixLines) + 'alpha\nbeta\nlast'
    await withFile(content, async file => {
      const source = await open(file, 'r')
      try {
        const { totalLines } = await measureLog(source, content.length)
        let bytes = 0
        const handle = {
          async read(...args) {
            const result = await source.read(...args)
            bytes += result.bytesRead
            return result
          },
        }
        const page = await read(file, { ...options, at: content.length, handle, knownLines: totalLines, limitLines: 1 })
        assert.equal(page.firstLine, prefixLines + expected)
        assert.deepEqual(page.lines.map(line => line.text), texts)
        if (options.windowStart) assert.deepEqual(page.windowStart, { byte: options.windowStart, line: prefixLines + 1 })
        assert.ok(bytes < prefixLines, `分页额外读取 ${bytes} 字节`)
      } finally {
        await source.close()
      }
    })
  })
}

// ---- 行切分与解码 ----

test('切分:CRLF 下 \\r 计入行首与字节坐标,行文本保留 \\r', () => {
  const buffer = Buffer.from('a\r\nb\r\n')
  const { lines } = splitLines(buffer)
  assert.equal(lines.length, 2)
  assert.equal(lines[0].byteStart, 0)
  assert.equal(lines[0].byteEnd, 3, '\\r\\n 共 2 字节,加上 a 是 3')
  assert.equal(lines[0].text, 'a\r')
  assert.equal(lines[1].byteStart, 3)
})

test('切分:只有 \\n 的文件为 1 行', () => {
  const { lines } = splitLines(Buffer.from('abc\n'))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].text, 'abc')
})

test('切分:无换行结尾的最后一段也是一行', () => {
  const { lines } = splitLines(Buffer.from('a\nb'))
  assert.equal(lines.length, 2)
  assert.equal(lines[1].text, 'b')
  assert.equal(lines[1].byteEnd, 3)
})

test('切分:空文件 0 行', () => {
  const { lines } = splitLines(Buffer.alloc(0))
  assert.equal(lines.length, 0)
})

test('切分:超长无换行行按一行处理', () => {
  const { lines } = splitLines(Buffer.from('x'.repeat(5000)))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].text.length, 5000)
})

test('切分:UTF-8 多字节不破坏', () => {
  const { lines } = splitLines(Buffer.from('中文\n'))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].text, '中文')
  assert.equal(lines[0].byteEnd, 7)
})

test('行计数:裸 CR 不切行,计入行中间的内容', () => {
  const { lines } = splitLines(Buffer.from('a\rb\r\nc'))
  assert.equal(lines.length, 2, '只有 \\n 才切行')
  assert.equal(lines[0].text, 'a\rb\r')
  assert.equal(lines[1].text, 'c')
})

test('行计数:一行一个 \\n 的文件为 1 行,末尾没换行的片段也算一行', async () => {
  await withFile('\n', async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 10, at })
    assert.equal(page.totalLines, 1)
  })
  await withFile('a\nb', async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 10, at })
    assert.equal(page.totalLines, 2, '末行没有换行符也算一行')
    assert.equal(page.lines[1].text, 'b')
  })
})

test('解码:非法字节各成一个替换字符,不合并([0xe2,0x82] 出两个)', () => {
  assert.equal(decodeBytes(Buffer.from([0xe2, 0x82, 0x0a])), '\ufffd\ufffd\n')
  assert.equal(decodeBytes(Buffer.from([0xc0, 0xaf])), '\ufffd\ufffd')
  // 非法首字节后面就是合法 ASCII:只坏它自己,不吞后面的字节
  assert.equal(decodeBytes(Buffer.from([0xff, 0x41])), '\ufffdA')
  assert.equal(decodeBytes(Buffer.from([0x41, 0xff, 0xff, 0x42])), 'A\ufffd\ufffdB')
  // 合法序列照常解出
  assert.equal(decodeBytes(Buffer.from('中文')), '中文')
  assert.equal(decodeBytes(Buffer.from([0xf0, 0x9f, 0x98, 0x80])), '😀')
})

test('解码:文件尾没收全的合法前缀按字节出替换字符', () => {
  assert.equal(decodeBytes(Buffer.from([0xe4, 0xb8])), '\ufffd\ufffd')
})

test('解码:内容开头的 BOM 不吞掉', () => {
  const text = decodeBytes(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))
  assert.equal(text.length, 2)
  assert.equal(text.charCodeAt(0), 0xfeff, 'BOM 是日志里的三个字节,不是文件编码标记')
  assert.equal(text[1], 'A')
})

test('解码:单元表的前缀和与 decodeBytes 同源,坏单元记下字符数与被吃掉的字节数', () => {
  const { text, bytes } = decodeWithUnits(Buffer.from([0xe2, 0x82, 0x0a]))
  assert.equal(text, '\ufffd\ufffd\n')
  assert.deepEqual([...bytes], [0, 1, 2, 3], '两个坏字节各占一个源字节')
  const big = decodeWithUnits(Buffer.from('中文A'))
  assert.equal(big.text, '中文A')
  assert.deepEqual([...big.bytes], [0, 3, 6, 7], '字符下标映射回行内字节偏移')
  for (const sample of [[0xff, 0x41], [0x41, 0xff, 0xff, 0x42], [0xef, 0xbb, 0xbf, 0x41], [0xe4, 0xb8]]) {
    const buffer = Buffer.from(sample)
    const units = decodeWithUnits(buffer)
    assert.equal(units.text, decodeBytes(buffer), '两个入口必须给同一段文本')
    assert.equal(units.bytes[units.bytes.length - 1], buffer.length, '单元表必须覆盖全部源字节')
  }
})

test('解码:坐标不因替换而变,行号与字节偏移照常', async () => {
  // 0xe2 0x82 是坏的,后面紧跟 0x0a:行 1 的内容是两个替换字符
  await withFile(Buffer.from([0xe2, 0x82, 0x0a, 0x62, 0x0a]), async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 10, at })
    assert.equal(page.lines.length, 2)
    assert.equal(page.lines[0].text, '\ufffd\ufffd')
    assert.equal(page.lines[1].byteStart, 3, '第 2 行从第 3 个字节开始,替换不改坐标')
    assert.equal(page.lines[1].text, 'b')
  })
})

test('码点回退:落在多字节字符中间时退到字符起点', () => {
  const buffer = Buffer.from('中文')
  assert.equal(alignToCodePoint(buffer, 4), 3)
  assert.equal(alignToCodePoint(buffer, 3), 3)
  assert.equal(alignToCodePoint(buffer, 6), 6)
})

// ---- 单页预算 ----

test('分页:装得下时整页返回,atEnd 由调用方按文件长度判', () => {
  const buffer = Buffer.from('a\nb\n')
  const { picked } = packByBudget(buffer, splitLines(buffer).lines, { limitLines: 10 })
  assert.equal(picked.length, 2)
})

test('分页:行数用满但还有内容时下一页才有', () => {
  const buffer = Buffer.from('a\nb\nc\n')
  const { picked } = packByBudget(buffer, splitLines(buffer).lines, { limitLines: 2 })
  assert.equal(picked.length, 2)
  assert.equal(picked[1].text, 'b')
})

test('分页:单行超预算被截短时它独占一页,切口回退到码点边界', () => {
  const buffer = Buffer.from('中中文\nnext\n')
  const { picked } = packByBudget(buffer, splitLines(buffer).lines, { limitLines: 10, limitBytes: 4 })
  assert.equal(picked.length, 1, '被截短的行独占一页')
  assert.equal(picked[0].currentTruncated, true)
  assert.equal(picked[0].truncated.byteOffset, 0)
  assert.equal(picked[0].truncated.shownBytes, 3, '4 字节的切口落在字符中间时退到 3')
  assert.equal(picked[0].truncated.totalBytes, 9)
})

// ---- 文件句柄与底层读 ----

test('文件:不存在返回 log/unreadable', async () => {
  const result = await openLogFile(join(tmpdir(), '不存在的文件-xyz.log'))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'log/unreadable')
})

test('计数:countNewlines 数出 [0, at) 里的换行', async () => {
  await withFile('a\nb\nc', async (file) => {
    const opened = await openLogFile(file)
    try {
      assert.equal(await countNewlines(opened.handle, 0, 5), 2)
      assert.equal(await countNewlines(opened.handle, 0, 1), 0, '不含未出现的换行')
      const measured = await measureLog(opened.handle, 5)
      assert.equal(measured.totalLines, 3, '末尾没有换行的片段也是一行')
    } finally {
      await opened.handle.close()
    }
  })
})

test('行号反推:字节 0 是第 1 行,第二个行首是第 2 行', async () => {
  await withFile('a\nb\nc\n', async (file) => {
    assert.equal(await lineNumberOfByte(file, 0), 1)
    assert.equal(await lineNumberOfByte(file, 2), 2)
    assert.equal(await lineNumberOfByte(file, 4), 3)
  })
})

test('行号反推:多字节字符不影响行号', async () => {
  await withFile('中文\n二行\n', async (file) => {
    // '中文\n' 是 7 字节,第 2 行从 7 开始
    assert.equal(await lineNumberOfByte(file, 7), 2)
  })
})

// ---- 打开日志 ----

test('打开日志:空文件返回空行、同一次请求可重发的游标', async () => {
  await withFile('', async (file) => {
    const page = await readTail(file, { limitLines: 10, at: 0 })
    assert.equal(page.ok, true)
    assert.deepEqual(page.lines, [])
    assert.equal(page.atEnd, true)
    assert.equal(page.firstLine, 1)
    assert.equal(page.nextByte, 0)
    assert.equal(page.totalLines, 0)
    assert.deepEqual(page.truncated, [])
    assert.equal(page.windowStart, null)
  })
})

test('打开日志:取末尾 100 行,更早的内容不在这一页', async () => {
  const content = Array.from({ length: 200 }, (_, i) => `line${i + 1}\n`).join('')
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 100, at })
    assert.equal(page.ok, true)
    assert.equal(page.lines.length, 100)
    assert.equal(page.lines[99].text, 'line200')
    assert.equal(page.lines[0].line, 101)
    assert.equal(page.atEnd, true, '末尾 100 行已经到文件末尾')
    assert.equal(page.nextByte, at)
  })
})

test('打开日志:文件短于 limitLines 时全部返回且 atEnd 为真', async () => {
  await withFile('a\nb\nc\n', async (file) => {
    const page = await readTail(file, { limitLines: 100, at: await atOf(file) })
    assert.equal(page.lines.length, 3)
    assert.equal(page.atEnd, true)
    assert.equal(page.lines[2].text, 'c')
  })
})

test('打开日志:末行没有换行符时它就是最后一行,nextByte 等于文件长度', async () => {
  await withFile('first\nlast-no-lf', async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 100, at })
    assert.equal(page.lines.length, 2)
    assert.equal(page.lines[1].text, 'last-no-lf')
    assert.equal(page.lines[1].line, 2)
    assert.equal(page.atEnd, true, '这一行已是末行,再往后没有东西')
    assert.equal(page.nextByte, at, 'nextByte 消费末行全部字节,等于文件长度')
    assert.deepEqual(page.truncated, [])
  })
})

test('打开日志:成对幂等,同一个 at 再读一次得到同一页', async () => {
  const content = Array.from({ length: 30 }, (_, i) => `l${i}\n`).join('')
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const first = await readTail(file, { limitLines: 7, at })
    const second = await readTail(file, { limitLines: 7, at })
    assert.deepEqual(first.lines, second.lines)
    assert.equal(first.nextByte, second.nextByte)
  })
})

test('打开日志:单行超过预算时截短保留靠行首的一段,atEnd 为假等待续读', async () => {
  const huge = 'x'.repeat(PAGE_BYTE_BUDGET + 1000)
  await withFile(`${huge}\n`, async (file) => {
    const at = await atOf(file)
    const page = await readTail(file, { limitLines: 100, at })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].text.length, PAGE_BYTE_BUDGET)
    assert.equal(page.truncated.length, 1)
    assert.deepEqual(page.truncated[0], { byteOffset: 0, shownBytes: PAGE_BYTE_BUDGET, totalBytes: PAGE_BYTE_BUDGET + 1000 })
    assert.equal(page.atEnd, false, '这一行没给完,再往后不是到头')
    assert.equal(page.nextByte, PAGE_BYTE_BUDGET, '被截短的行只到切口')
    // 带这个 nextByte 续读,拿到这一行剩下的部分
    const rest = await readAfter(file, { afterByte: page.nextByte, limitLines: 3200, at })
    assert.equal(rest.ok, true)
    assert.equal(rest.lines[0].line, 1)
    assert.equal(rest.firstLineByte, PAGE_BYTE_BUDGET)
    assert.equal(rest.lines[0].text.length, 1000, '剩下的内容(换行符不算行内容)')
    assert.deepEqual(rest.truncated, [], '这一页把这一行给完了')
    assert.equal(rest.atEnd, true)
  })
})

test('写入位置之后不读:at 就是读取上界', async () => {
  await withFile('abcdefgh', async (file) => {
    const page = await readTail(file, { limitLines: 10, at: 4 })
    assert.equal(page.ok, true)
    assert.equal(page.totalBytes, 4)
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].text, 'abcd')
    // 被上界截断的那一行没有换行符,nextByte 停在内容末尾(可续读)
    assert.equal(page.nextByte, 4)
  })
})

// ---- 向后跟随 ----

test('向后跟随:取 beforeLine 之前的整页,行号绝对', async () => {
  const content = Array.from({ length: 200 }, (_, i) => `line${i + 1}\n`).join('')
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: 0, limitLines: 100, at })
    assert.equal(page.ok, true)
    assert.equal(page.lines.length, 100)
    assert.equal(page.lines[0].line, 1)
    assert.equal(page.lines[0].text, 'line1')
    assert.equal(page.lines[99].text, 'line100')
    assert.equal(page.atEnd, false, '后面还有内容')
    // nextByte 是第 100 行之后那个字节(含它自己的换行符)
    assert.equal(page.nextByte, page.lines[99].byteStart + 'line100\n'.length)
  })
})

test('向后跟随:一路跟随到末行时 atEnd 为真,游标收敛到文件长度', async () => {
  await withFile('one\ntwo\nthree', async (file) => {
    const at = await atOf(file)
    let cursor = 0
    const texts = []
    let finished = false
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await readAfter(file, { afterByte: cursor, limitLines: 2, at })
      for (const line of page.lines) texts.push(line.text)
      cursor = page.nextByte
      if (page.atEnd === true) {
        finished = true
        break
      }
    }
    assert.equal(finished, true, '跟随必须在到达末行时结束')
    assert.deepEqual(texts, ['one', 'two', 'three'])
    assert.equal(cursor, at, '末行没有换行符:游标最终等于文件长度')
  })
})

test('向后跟随:末行已用换行符终结时,游标停在它之后一个字节并报 atEnd', async () => {
  await withFile('one\ntwo\n', async (file) => {
    const at = await atOf(file)
    let cursor = 0
    let pages = 0
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await readAfter(file, { afterByte: cursor, limitLines: 5, at })
      pages += 1
      cursor = page.nextByte
      if (page.atEnd === true) break
    }
    assert.equal(pages, 1, '一页就能拿到全部并报 atEnd')
    assert.equal(cursor, at, '整行连换行符一起消费,游标正好等于文件长度')
  })
})

test('向后跟随:起点恰在文件末尾返回空页,firstLine 取末行行号加一', async () => {
  await withFile('a\nb\n', async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: at, limitLines: 10, at })
    assert.deepEqual(page.lines, [])
    assert.equal(page.atEnd, true)
    assert.equal(page.firstLine, 3)
    assert.equal(page.nextByte, at)
  })
})

test('向后跟随:起点落在中间行中间时丢弃这半行,顺延到下一个真实行首', async () => {
  await withFile('first\nsecond\nthird\n', async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: 8, limitLines: 10, at })
    assert.equal(page.ok, true)
    assert.equal(page.lines[0].text, 'third', '半行被丢弃,从下一个真实行首开始')
    assert.equal(page.lines[0].line, 3)
    assert.equal(page.lines[0].byteStart, 13)
  })
})

test('向后跟随:起点落在最后一行中间时返回这一行的后半个片段', async () => {
  // 末行已用换行符终结
  await withFile('first\nsecond\n', async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: 8, limitLines: 10, at })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2, '行号取这一行的行号')
    assert.equal(page.lines[0].text, 'cond', '从起点到这一行内容末尾这一段')
    assert.equal(page.firstLineByte, 8, 'firstLineByte 等于起点,不是这一行的行首字节')
    assert.equal(page.nextByte, at, 'nextByte 越过这一行自己的换行符,等于文件长度')
    assert.equal(page.atEnd, true)
  })
  // 末行没有换行符,同样按半片段返回
  await withFile('first\nsecond', async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: 7, limitLines: 10, at })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2)
    assert.equal(page.lines[0].text, 'econd')
    assert.equal(page.firstLineByte, 7)
    assert.equal(page.nextByte, 12)
    assert.equal(page.atEnd, true)
    assert.deepEqual(page.truncated, [])
  })
})

test('向后跟随:超长末行被预算截短时给切口续读,truncated 逐页递减直到给完', async () => {
  const huge = 'y'.repeat(PAGE_BYTE_BUDGET + 2000)
  await withFile(huge, async (file) => {
    const at = await atOf(file)
    const first = await readAfter(file, { afterByte: 0, limitLines: 3200, at })
    assert.equal(first.lines.length, 1)
    assert.equal(first.lines[0].text.length, PAGE_BYTE_BUDGET)
    assert.deepEqual(first.truncated, [{ byteOffset: 0, shownBytes: PAGE_BYTE_BUDGET, totalBytes: huge.length }])
    assert.equal(first.atEnd, false, '有行被预算截短,这一页没给完')
    assert.equal(first.nextByte, PAGE_BYTE_BUDGET)
    // 终止条件只有「truncated 里不再列这一行」
    let cursor = first.nextByte
    let truncated = first.truncated
    let guard = 0
    while (truncated.length > 0 && guard < 10) {
      const page = await readAfter(file, { afterByte: cursor, limitLines: 3200, at })
      assert.equal(page.lines[0].line, 1, '续读拿到的还是这一行')
      assert.equal(page.firstLineByte, cursor, 'firstLineByte 等于切口')
      cursor = page.nextByte
      truncated = page.truncated
      guard += 1
    }
    assert.equal(truncated.length, 0)
    assert.equal(cursor, huge.length)
  })
})

test('向后跟随:请求位置早于窗口起点时 lossy,直接从窗口起点给行', async () => {
  const content = 'a'.repeat(10) + '\n' + 'b'.repeat(10) + '\n'
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const page = await readAfter(file, { afterByte: 0, limitLines: 10, at, windowStart: 11 })
    assert.equal(page.lossy, true)
    assert.deepEqual(page.windowStart, { byte: 11, line: 2 })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2)
    assert.equal(page.lines[0].text, 'b'.repeat(10))
  })
})

test('默认行数:打开 100、向上 200、向后 3200,上限 3200', () => {
  assert.equal(DEFAULT_LIMIT_LINES, 100)
  assert.equal(DEFAULT_PAGE_LINES, 200)
  assert.equal(DEFAULT_FOLLOW_LINES, 3200)
  assert.equal(MAX_LIMIT_LINES, 3200)
})

// ---- 向上翻页:分档与判定 ----

const numbered = (count) => Array.from({ length: count }, (_, i) => `line${i + 1}\n`).join('')

test('向上翻页:取 beforeLine 之前的一页,页首恰是第 1 行时 atEnd 为真', async () => {
  await withFile(numbered(200), async (file) => {
    const at = await atOf(file)
    const page = await readBefore(file, { beforeLine: 101, limitLines: 100, at })
    assert.equal(page.ok, true)
    assert.equal(page.lines.length, 100)
    assert.equal(page.lines[0].line, 1)
    assert.equal(page.lines[99].line, 100)
    assert.equal(page.atEnd, true, '页首是文件第 1 行,哪怕行数正好达到 limitLines')
    assert.equal(page.lossy, false)
  })
})

test('向上翻页:一次只取一页,没到页首为假', async () => {
  await withFile(numbered(1000), async (file) => {
    const at = await atOf(file)
    const page = await readBefore(file, { beforeLine: 501, limitLines: 200, at })
    assert.equal(page.lines.length, 200)
    assert.equal(page.lines[0].line, 301)
    assert.equal(page.lines[199].line, 500)
    assert.equal(page.atEnd, false)
  })
})

test('向上翻页:第 1 行之前没有内容', async () => {
  await withFile('a\nb\n', async (file) => {
    const page = await readBefore(file, { beforeLine: 1, limitLines: 100, at: await atOf(file) })
    assert.deepEqual(page.lines, [])
    assert.equal(page.atEnd, true)
    assert.equal(page.firstLine, 1)
    assert.equal(page.nextByte, 0)
  })
})

test('向上翻页:行数不够一批时给完剩下的', async () => {
  await withFile(numbered(30), async (file) => {
    const page = await readBefore(file, { beforeLine: 11, limitLines: 200, at: await atOf(file) })
    assert.equal(page.lines.length, 10)
    assert.equal(page.lines[0].line, 1)
    assert.equal(page.atEnd, true)
  })
})

test('向上翻页:参数不合法时报错', async () => {
  await withFile('a\n', async (file) => {
    assert.equal((await readBefore(file, { beforeLine: 1, limitLines: 0, at: 2 })).ok, false)
  })
})

test('向上翻页分档 1:整页都早于窗口起点时返回空行集、lossy、atEnd 为真', async () => {
  await withFile(numbered(100), async (file) => {
    const at = await atOf(file)
    // 窗口从第 61 行开始(第 61 行行首字节)
    const windowStart = 'line1\n'.length * 60
    const page = await readBefore(file, { beforeLine: 31, limitLines: 10, at, windowStart, windowLine: 61 })
    assert.deepEqual(page.lines, [])
    assert.equal(page.lossy, true)
    assert.equal(page.atEnd, true)
    assert.equal(page.firstLine, 61)
    assert.equal(page.nextByte, windowStart)
    assert.deepEqual(page.windowStart, { byte: windowStart, line: 61 })
  })
})

test('向上翻页分档 2:窗口内剩余行不够一页时整批给完、atEnd 为真、不置「已到开头」', async () => {
  const content = numbered(100)
  await withFile(content, async (file) => {
    const at = await atOf(file)
    // 窗口起点是第 95 行的行首:第 95 至 100 行在窗口里,一页要 200 行但只有 6 行可用
    const windowStart = content.indexOf('line95\n')
    const page = await readBefore(file, { beforeLine: 101, limitLines: 200, at, windowStart, windowLine: 95 })
    assert.equal(page.lossy, true)
    assert.equal(page.lines.length, 6, '窗口里只剩第 95 到 100 行')
    assert.equal(page.lines[page.lines.length - 1].line, 100, '末行也在窗口里,不能被漏掉')
    assert.equal(page.lines[0].line, 95)
    assert.equal(page.atEnd, true, '没有行被截短,这一页是本方向最后一批')
    assert.deepEqual(page.windowStart, { byte: windowStart, line: 95 })
  })
})

test('向上翻页分档 2 之后继续的请求落进分档 3:按本页最后一行加一重发不会死循环', async () => {
  const content = numbered(100)
  await withFile(content, async (file) => {
    const at = await atOf(file)
    // 窗口起点落在第 90 行之后:第 90 行本身被淘汰,窗口从这里开始
    const windowStart = content.indexOf('line90\n')
    const windowLine = 90
    const page = await readBefore(file, { beforeLine: 101, limitLines: 200, at, windowStart, windowLine })
    assert.equal(page.lossy, true)
    assert.equal(page.atEnd, true)
    assert.equal(page.lines[0].line, windowLine)
    // 分档 2 被截短时的正确循环是「2 → 3 → 3 → 2」:这里用本页已放下的最后一行加一重发
    const nextBefore = page.lines[page.lines.length - 1].line + 1
    const again = await readBefore(file, { beforeLine: nextBefore, limitLines: 200, at, windowStart, windowLine })
    assert.equal(again.ok, true)
    assert.equal(again.lossy, true, '重发落进分档 3:页首还是窗口起点行,继续报缺口')
  })
})

test('向上翻页分档 3:页首还没到窗口起点行时 atEnd 为假、lossy 为假(缺口要等再翻一次才报)', async () => {
  const content = numbered(100)
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const windowStart = content.indexOf('line60\n')
    // 请求第 71 行之前、每页 10 行:页首是第 61 行,窗口起点是第 60 行,还没碰到缺口
    const page = await readBefore(file, { beforeLine: 71, limitLines: 10, at, windowStart, windowLine: 60 })
    assert.equal(page.lines[0].line, 61)
    assert.equal(page.lossy, false, '这一页没有缺口')
    assert.equal(page.atEnd, false, '再翻一次会碰到窗口起点并被告知缺口')
  })
})

test('向上翻页:真实文件第 1 行被截短时 atEnd 为假(L853,不泛化 D-451)', async () => {
  // 第 1 行是超长行、没有窗口:页首是真实文件首行
  const huge = 'z'.repeat(PAGE_BYTE_BUDGET + 500)
  await withFile(`${huge}
second
`, async (file) => {
    const at = await atOf(file)
    const page = await readBefore(file, { beforeLine: 2, limitLines: 200, at })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 1)
    assert.equal(page.truncated.length, 1, '这一行被单页预算截短')
    assert.equal(page.atEnd, false, '真实文件首行被截短:上翻还能拿到空页(L853)')
    // 再翻一次:空页,这一回 atEnd 为真
    const again = await readBefore(file, { beforeLine: 1, limitLines: 200, at })
    assert.deepEqual(again.lines, [])
    assert.equal(again.atEnd, true)
  })
})

test('向上翻页:D-451 窗口落在第 1 行内部、页首行被截短时 atEnd 为真', async () => {
  // 窗口起点停在第 1 行内部(淘汰掉前半段):页首行就是窗口起点行,且被预算截短
  const huge = 'z'.repeat(PAGE_BYTE_BUDGET + 500)
  await withFile(`${huge}
second
`, async (file) => {
    const at = await atOf(file)
    const page = await readBefore(file, { beforeLine: 2, limitLines: 200, at, windowStart: 1, windowLine: 1 })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 1)
    assert.equal(page.truncated.length, 1)
    assert.equal(page.atEnd, true, '窗口起点行被截短:本方向最后一次有内容可给(D-451)')
    assert.equal(page.lossy, true, '页首落在窗口起点:这一页之前有缺口')
  })
})

test('向上翻页:D-451 窗口起点行不是第 1 行且被截短时 atEnd 为真', async () => {
  const huge = 'w'.repeat(PAGE_BYTE_BUDGET + 500)
  await withFile(`first\n${huge}\nlast\n`, async (file) => {
    const at = await atOf(file)
    const windowStart = 'first\n'.length
    const near = await readBefore(file, { beforeLine: 4, limitLines: 200, at, windowStart, windowLine: 2 })
    assert.equal(near.firstLine, 3)
    assert.equal(near.lines[0].text, 'last')
    assert.equal(near.atEnd, false)
    const page = await readBefore(file, { beforeLine: near.firstLine, limitLines: 200, at, windowStart, windowLine: 2 })
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2)
    assert.equal(page.truncated.length, 1)
    assert.equal(page.atEnd, true, '页首是窗口起点行且被截短:本方向最后一次有内容可给')
    // 对窗口起点行号的重复请求落进分档 1:空行集 + lossy + atEnd 真
    const repeat = await readBefore(file, { beforeLine: 2, limitLines: 200, at, windowStart, windowLine: 2 })
    assert.deepEqual(repeat.lines, [])
    assert.equal(repeat.lossy, true)
    assert.equal(repeat.atEnd, true)
  })
})

test('向上翻页:窗口里还有放不下的行时 atEnd 为假,继续发', async () => {
  await withFile(numbered(400), async (file) => {
    const at = await atOf(file)
    // 窗口覆盖第 100 行起:第 100 至 400 行在窗口里,一页只取 10 行
    const windowStart = 'line1\n'.length * 99
    const page = await readBefore(file, { beforeLine: 401, limitLines: 10, at, windowStart, windowLine: 100 })
    assert.equal(page.lines.length, 10)
    assert.equal(page.atEnd, false, '窗口里还有更早的行没放下,继续发')
    assert.equal(page.lossy, false)
  })
})

test('向上翻页:最老的行超预算时先返回整批短行,没放下的行留到下一页', async () => {
  const huge = 'q'.repeat(PAGE_BYTE_BUDGET + 10)
  const content = `${huge}\nline2\nline3\n`
  await withFile(content, async (file) => {
    const at = await atOf(file)
    const page = await readBefore(file, { beforeLine: 4, limitLines: 3, at, windowStart: 0, windowLine: 1 })
    assert.deepEqual(page.lines.map(row => row.line), [2, 3])
    assert.equal(page.atEnd, false)
    assert.equal(page.truncated.length, 0)
  })
})
