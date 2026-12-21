// 页响应预算(r24 L849):预算按**返回文本的 UTF-8 字节总数**算,
// 坐标与 shownBytes 按**原始消费位置**算。两者在坏字节日志上会差 3 倍,
// 所以三个读取方向都要逐字节验,并且 nextByte 必须落在真实字节边界上、不跳失。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PAGE_BYTE_BUDGET, readAfterByte, readBeforeLinePage, readTailPage } from '../src/lib/log-reader.mjs'

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

const withFile = async (content, fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-budget-'))
  try {
    const file = join(dir, 'run.log')
    await writeFile(file, content)
    return await fn(file, Buffer.byteLength(content))
  } finally {
    await safeRm(dir)
  }
}

const textBytes = (lines) => lines.reduce((sum, line) => sum + Buffer.byteLength(line.text, 'utf8'), 0)

test('预算:一行全是坏字节时,返回文本的字节数不超预算,坐标仍是原始字节', async () => {
  // 恰好 262144 个 0xFF:解码成 262144 个 U+FFFD,文本 UTF-8 长度是 3 倍
  const size = PAGE_BYTE_BUDGET
  const content = Buffer.alloc(size, 0xff)
  await withFile(content, async (file, total) => {
    const page = await readTailPage(file, { at: total, limitLines: 100 })
    assert.equal(page.ok, true)
    assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET, `返回文本不得超预算,实际 ${textBytes(page.lines)}`)
    assert.equal(page.lines.length, 1, '这一行自己超预算,独占一页')
    const row = page.lines[0]
    // 文本长度 = 3 倍 shownBytes(每个坏字节一个替换字符)
    assert.equal(page.truncated.length, 1, '被截短的行出现在 truncated 里')
    const cut = page.truncated[0]
    assert.equal(Buffer.byteLength(row.text, 'utf8'), cut.shownBytes * 3, '文本长度是原始字节的 3 倍')
    assert.ok(cut.shownBytes <= PAGE_BYTE_BUDGET, 'shownBytes 按原始字节算,不超过预算')
    // 这份 fixture 没有行尾换行符:totalBytes 不含换行符,就是全部源字节
    assert.equal(cut.totalBytes, total, 'totalBytes 是整行的原始字节数')
    // 截短的行本页到此为止,atEnd 为假
    assert.equal(page.atEnd, false, '有截短行时 atEnd 为假')
  })
})

test('预算:打开方向逐字节替换,nextByte 落在真实字节上且不跳失', async () => {
  // 每行 4 个坏字节:文本 12 字节、原始 4 字节
  const line = Buffer.alloc(4, 0xff)
  const lines = []
  for (let i = 0; i < 40; i += 1) lines.push(line)
  const content = Buffer.concat(lines.map((item) => Buffer.concat([item, Buffer.from('\n')])))
  await withFile(content, async (file, total) => {
    let after = 0
    let pages = 0
    const seen = []
    for (;;) {
      const page = await readAfterByte(file, { afterByte: after, at: total, limitLines: 100 })
      assert.equal(page.ok, true)
      assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET, `第 ${pages} 页文本超预算`)
      for (const row of page.lines) seen.push(row.line)
      if (page.nextByte <= after) break
      after = page.nextByte
      pages += 1
      if (page.atEnd === true) break
      assert.ok(pages < 100, '不能在原地打转')
    }
    assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => i + 1), '每行恰好读一次,不跳不失')
    assert.equal(after, total, '最后一次 nextByte 吃掉整份文件')
  })
})

test('预算:向上翻页方向同样按文本字节算,页首行号与实际一致', async () => {
  const line = Buffer.alloc(8, 0xff)
  const lines = []
  for (let i = 0; i < 120; i += 1) lines.push(line)
  const content = Buffer.concat(lines.map((item) => Buffer.concat([item, Buffer.from('\n')])))
  await withFile(content, async (file, total) => {
    const page = await readBeforeLinePage(file, { beforeLine: 121, limitLines: 200, at: total })
    assert.equal(page.ok, true)
    assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET, `向上翻页文本超预算,实际 ${textBytes(page.lines)}`)
    assert.ok(page.lines.length > 0)
    // 页首行号 = 最后一行的行号 - 页里行数 + 1
    const last = page.lines[page.lines.length - 1].line
    assert.equal(page.lines[0].line, last - page.lines.length + 1, '行号连续')
    // 这条请求把窗口里剩下的行一次给完(分档 2),nextByte 按 L852 取本页最后一行之后
    assert.equal(page.atEnd, true, '整批给完:本方向到头')
    assert.equal(page.lines[page.lines.length - 1].line, 120, '最后一行也在页里')
    // 末行就是这个文件的最后一行:它之后的位置就是文件末尾
    assert.equal(page.nextByte, total, '分档 2 的 nextByte 是本页最后一行之后')
    assert.ok(page.nextByte > 0 && page.nextByte <= total, 'nextByte 落在文件之内')
  })
})

test('预算:合法多字节字符按原始字节计,不受替换字符影响', async () => {
  // 每行 100 个汉字(300 源字节、300 文本字节):两者应该一致
  const line = '汉'.repeat(100)
  const rows = Array.from({ length: 2000 }, () => line).join('\n')
  await withFile(rows, async (file, total) => {
    const page = await readTailPage(file, { at: total, limitLines: 3200 })
    assert.equal(page.ok, true)
    assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET, '合法字符也守预算')
    for (const row of page.lines) assert.equal(Buffer.byteLength(row.text, 'utf8'), 300, '整行不截短')
  })
})

test('预算:更早的超长行不塞进已有行之后,末行短行原样给出(L849 网格)', async () => {
  // 262144 个 0xFF + 两个短行:tail 只给 after/end,超长行留给上翻
  const content = Buffer.concat([Buffer.alloc(PAGE_BYTE_BUDGET, 0xff), Buffer.from('\nafter\nend\n')])
  await withFile(content, async (file, total) => {
    const page = await readTailPage(file, { at: total, limitLines: 100 })
    assert.equal(page.ok, true)
    assert.deepEqual(page.lines.map((row) => row.text), ['after', 'end'], '只给末两行')
    assert.equal(page.truncated.length, 0, '超长行不在这一页')
    assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET)
    assert.equal(page.atEnd, true)
  })
})

test('预算:向上翻页时超长行独占一页并被截短,文本不超预算(L849 网格)', async () => {
  const content = Buffer.concat([Buffer.alloc(PAGE_BYTE_BUDGET, 0xff), Buffer.from('\nafter\nend\n')])
  await withFile(content, async (file, total) => {
    const page = await readBeforeLinePage(file, { beforeLine: 2, at: total })
    assert.equal(page.ok, true)
    const text = textBytes(page.lines)
    assert.ok(text <= PAGE_BYTE_BUDGET, `向上翻页文本超预算:${text}`)
    assert.equal(page.truncated.length, 1, '超长行被截短')
    const cut = page.truncated[0]
    assert.equal(cut.totalBytes, PAGE_BYTE_BUDGET, 'totalBytes 是整行源字节')
    assert.ok(cut.shownBytes < cut.totalBytes, 'shownBytes 小于整行')
    assert.equal(Buffer.byteLength(page.lines[0].text, 'utf8'), cut.shownBytes * 3, '文本是源字节的 3 倍')
    // L853:真实文件第 1 行被预算截短时本方向没到头(还能再翻一次拿空页)
    assert.equal(page.atEnd, false, '真实第 1 行被截短:上翻还能拿到空页')

    // 再往上就没有内容了
    const empty = await readBeforeLinePage(file, { beforeLine: 1, at: total })
    assert.equal(empty.ok, true)
    assert.deepEqual(empty.lines, [])
  })
})

// ---- 验收反例(log-window-acceptance L23):截短行与跨块边界 ----

test('反例:非文件首超长行,限 1 行时不得返回它后面那一行', async () => {
  const content = Buffer.concat([Buffer.from('prefix\n'), Buffer.alloc(PAGE_BYTE_BUDGET, 0xff), Buffer.from('\nlast\n')])
  await withFile(content, async (file, total) => {
    const page = await readBeforeLinePage(file, { beforeLine: 3, limitLines: 1, at: total })
    assert.equal(page.ok, true)
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2, '第 3 行(l[0]ast)必须被排除')
    assert.equal(page.truncated.length, 1, '第 2 行被截短')
    assert.ok(textBytes(page.lines) <= PAGE_BYTE_BUDGET)
  })
})

test('反例:截短第 2 行而第 1 行仍在时 atEnd 为假,继续翻能拿到第 1 行', async () => {
  const content = Buffer.concat([Buffer.from('prefix\n'), Buffer.alloc(PAGE_BYTE_BUDGET, 0xff), Buffer.from('\nlast\n')])
  await withFile(content, async (file, total) => {
    const page = await readBeforeLinePage(file, { beforeLine: 3, limitLines: 2, at: total })
    assert.equal(page.lines[0].line, 2)
    assert.equal(page.truncated.length, 1)
    assert.equal(page.atEnd, false, '第 1 行还在,不算到头')

    // 带页首行号继续往上翻:拿到第 1 行
    const earlier = await readBeforeLinePage(file, { beforeLine: page.lines[0].line, limitLines: 2, at: total })
    assert.equal(earlier.lines.length, 1)
    assert.equal(earlier.lines[0].line, 1)
    assert.equal(earlier.lines[0].text, 'prefix')
    assert.equal(earlier.atEnd, true, '页首是第 1 行:本方向到头')
  })
})

test('反例:普通文件的 beforeLine 给的是页首偏移,不是请求游标', async () => {
  await withFile('first\nsecond\nthird\n', async (file, total) => {
    const page = await readBeforeLinePage(file, { beforeLine: 3, limitLines: 1, at: total })
    assert.equal(page.ok, true)
    assert.equal(page.lines.length, 1)
    assert.equal(page.lines[0].line, 2)
    assert.equal(page.lines[0].text, 'second')
    assert.equal(page.nextByte, 6, '页首偏移是 6(第 2 行行首),不是请求游标的 13')
    assert.equal(page.lines[0].byteStart, 6)
    assert.equal(page.atEnd, false)
  })
})

test('反例:跨块边界时整行不丢,逐行拼接与源文件一致', async () => {
  // 行足够多,让每页起点落在不同块边界上
  const lines = Array.from({ length: 3000 }, (_, i) => `row${String(i + 1).padStart(4, '0')}-${'q'.repeat(30)}`)
  const content = `${lines.join('\n')}\n`
  await withFile(content, async (file, total) => {
    let beforeLine = lines.length + 1
    const seen = []
    for (let guard = 0; guard < 500; guard += 1) {
      const page = await readBeforeLinePage(file, { beforeLine, limitLines: 37, at: total })
      assert.equal(page.ok, true)
      for (const row of page.lines) seen.push([row.line, row.text])
      if (page.lines.length === 0) break
      // 常规翻页的 nextByte 是页首偏移;分档 2(一次给完)按 L852 取最后一行之后
      if (page.atEnd === false) assert.equal(page.nextByte, page.lines[0].byteStart, 'nextByte 等于页首绝对偏移')
      else assert.ok(page.nextByte >= page.lines[page.lines.length - 1].byteStart, '分档 2 的 nextByte 落在本页最后一行之后')
      const next = page.lines[0].line
      assert.ok(next < beforeLine, '页首行号必须往前走')
      beforeLine = next
      if (page.atEnd === true) break
      assert.ok(guard < 499, '不能在原地打转')
    }
    assert.equal(seen.length, lines.length, '每一行都读到且只读一次')
    // 向上翻页是从后往前拿的:按行号排回来再逐行比对
    seen.sort((a, b) => a[0] - b[0])
    assert.deepEqual(
      seen.map(([line, text]) => [line, text]),
      lines.map((text, index) => [index + 1, text]),
      '行号与内容逐行对上',
    )
  })
})
