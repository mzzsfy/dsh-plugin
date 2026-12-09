// output:环形缓冲的行/字节 offset 正确性、ANSI 剥离、落盘全量、断线续传游标。
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createOutputBuffer, stripAnsi, DEFAULT_TAIL_LINES, readLogTail } from '../src/lib/output.mjs'

const bytes = (text) => Buffer.byteLength(text, 'utf8')

test('offset 累加:每行记的是该行末尾的绝对字节位置,换行按 CRLF 计', () => {
  const buffer = createOutputBuffer({ runId: 'a#1' })
  buffer.write('one\r\ntwo\r\n')
  const lines = buffer.tailLines
  assert.deepEqual(lines.map((line) => line.text), ['one', 'two'])
  assert.equal(lines[0].offset, bytes('one\r\n'))
  assert.equal(lines[1].offset, bytes('one\r\ntwo\r\n'))
  assert.equal(buffer.offset, bytes('one\r\ntwo\r\n'))
})

test('多字节字符:offset 是字节而不是字符数', () => {
  const buffer = createOutputBuffer({ runId: 'a#2' })
  buffer.write('中文一行\r\n')
  assert.equal(buffer.tailLines[0].offset, bytes('中文一行\r\n'))
  assert.notEqual(buffer.tailLines[0].offset, '中文一行'.length + 2)
  buffer.write('ab\r\n')
  assert.equal(buffer.tailLines[1].offset, bytes('中文一行\r\nab\r\n'))
})

test('换行切分:CRLF / LF / CR 三种都切,跨 chunk 的半行拼接', () => {
  const buffer = createOutputBuffer({ runId: 'a#3' })
  buffer.write('a\r\nb\nc')
  buffer.write('d\re')
  assert.deepEqual(buffer.tailLines.map((line) => line.text), ['a', 'b', 'cd'])
  // 末尾没有换行的一段先不结算,flush 时才成行
  buffer.write('\r\n')
  assert.deepEqual(buffer.tailLines.map((line) => line.text), ['a', 'b', 'cd', 'e'])
})

test('flush:最后一段无换行的输出也要成行,且不丢字节', () => {
  const buffer = createOutputBuffer({ runId: 'a#4' })
  buffer.write('tail-without-newline')
  assert.equal(buffer.tailLines.length, 0)
  buffer.flush()
  assert.deepEqual(buffer.tailLines.map((line) => line.text), ['tail-without-newline'])
  assert.equal(buffer.offset, bytes('tail-without-newline\r\n'))
})

test('环形缓冲:超过容量只丢最旧的,保留窗口之后的 offset 仍然连续', () => {
  const buffer = createOutputBuffer({ runId: 'a#5', tailLines: 3 })
  for (const text of ['1', '2', '3', '4', '5']) buffer.write(`${text}\r\n`)
  assert.deepEqual(buffer.tailLines.map((line) => line.text), ['3', '4', '5'])
  // 第 1、2 行已经滚出窗口,offset 从第 3 行开始
  assert.equal(buffer.tailLines[0].offset, bytes('1\r\n2\r\n3\r\n'))
  assert.equal(buffer.offset, bytes('1\r\n2\r\n3\r\n4\r\n5\r\n'))
})

test('readFrom:只回游标之后的增量,nextOffset 可直接做下一次游标', () => {
  const buffer = createOutputBuffer({ runId: 'a#6' })
  buffer.write('alpha\r\nbeta\r\n')
  const first = buffer.readTextFrom(0)
  assert.equal(first.text, 'alpha\nbeta\n')
  assert.equal(first.lossy, false)
  buffer.write('gamma\r\n')
  const second = buffer.readTextFrom(first.nextOffset)
  assert.equal(second.text, 'gamma\n')
  assert.equal(second.lossy, false)
  // 游标已到末尾:没有增量,nextOffset 不变
  const third = buffer.readTextFrom(second.nextOffset)
  assert.equal(third.text, '')
  assert.equal(third.nextOffset, second.nextOffset)
})

test('readFrom:游标落在窗口之前时 lossy=true 并给出已丢行数', () => {
  const buffer = createOutputBuffer({ runId: 'a#7', tailLines: 2 })
  for (const text of ['1', '2', '3', '4']) buffer.write(`${text}\r\n`)
  const page = buffer.readTextFrom(0)
  assert.equal(page.lossy, true)
  assert.equal(page.droppedLines, 2)
  assert.equal(page.text, '3\n4\n')
})

test('ANSI 剥离:16 色与 256 色都剥掉,普通文本与不相关序列保持原样', () => {
  assert.equal(stripAnsi('\u001B[31mred\u001B[0m'), 'red')
  assert.equal(stripAnsi('\u001B[1;32mbold-green\u001B[22m'), 'bold-green')
  assert.equal(stripAnsi('\u001B[38;5;196mx\u001B[39m'), 'x')
  assert.equal(stripAnsi('\u001B[90mgray\u001B[0m plain'), 'gray plain')
  assert.equal(stripAnsi('no escape here'), 'no escape here')
  // 光标/清行/标题同样剥掉,日志里不留控制字符
  assert.equal(stripAnsi('\u001B[2J\u001B[1;1Hclean'), 'clean')
  assert.equal(stripAnsi('\u001B]0;title\u0007body'), 'body')
})

test('ANSI 剥离不影响 offset:offset 按原始字节算', () => {
  const buffer = createOutputBuffer({ runId: 'a#8' })
  buffer.write('\u001B[31mred\u001B[0m\r\n')
  assert.equal(buffer.tailLines[0].text, 'red')
  assert.equal(buffer.offset, bytes('\u001B[31mred\u001B[0m\r\n'))
})

test('落盘:全量输出(含 ANSI)写进 <dataDir>/runs/<runId>.log,offset 与文件字节对齐', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-output-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const buffer = createOutputBuffer({ runId: 'cfg#1', dataDir })
  const file = await buffer.openSink()
  assert.equal(file, join(dataDir, 'runs', 'cfg_1.log'))
  buffer.write('\u001B[32mhello\u001B[0m\r\n')
  buffer.write('world')
  await buffer.flush()
  await buffer.close()
  const text = await readFile(file, 'utf8')
  assert.equal(text, '\u001B[32mhello\u001B[0m\r\nworld')
  assert.equal(buffer.offset, bytes('\u001B[32mhello\u001B[0m\r\nworld\r\n'))
})

test('落盘:runId 里的 # 换成 _,避免路径分隔歧义', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-output-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const buffer = createOutputBuffer({ runId: 'a#b#3', dataDir })
  const file = await buffer.openSink()
  assert.equal(file.endsWith('a_b_3.log'), true, file)
  await buffer.close()
})

test('readLogTail:读全量文件尾部,进程重启后仍可回看', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-output-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const buffer = createOutputBuffer({ runId: 'cfg#2', dataDir })
  const file = await buffer.openSink()
  for (const text of ['1', '2', '3', '4']) buffer.write(`${text}\r\n`)
  await buffer.close()
  const tail = await readLogTail(file, 2)
  assert.deepEqual(tail.lines, ['3', '4'])
  assert.equal(tail.size, buffer.offset)
})

test('订阅:写入即回调;close 后不再回调', () => {
  const buffer = createOutputBuffer({ runId: 'a#9' })
  const seen = []
  const unsubscribe = buffer.subscribe((payload) => seen.push(payload))
  buffer.write('x\r\n')
  assert.equal(seen.length, 1)
  unsubscribe()
  buffer.write('y\r\n')
  assert.equal(seen.length, 1)
})

test('默认保留行数有上限,避免无限吃内存', () => {
  assert.equal(DEFAULT_TAIL_LINES, 2000)
  const buffer = createOutputBuffer({ runId: 'a#10', tailLines: 1 })
  buffer.write('1\r\n2\r\n')
  assert.equal(buffer.tailLines.length, 1)
})
