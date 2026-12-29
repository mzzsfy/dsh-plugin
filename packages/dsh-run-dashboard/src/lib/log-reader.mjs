// 日志文件的读取侧:行切分、三组读页(打开 / 向上翻页 / 向后跟随)。第 7 节行计数口径与第 12 节 log 接口的唯一出处。
//
// 口径(全部是整份文件内的绝对字节位置):
//   - 行以 \n 分隔,CRLF 的 \r 计入行内容与字节坐标;文件末尾没有换行符的非空片段也是最后一行;
//     空文件 0 行。行首字节 = 紧接上一行 \n 之后的那个字节,第 1 行的行首字节是 0。
//   - 无法解码的字节按字节各成一个替换字符(不合并);空洞 NUL 原样保留。
//   - 按字节截取的起点落在行中间时丢弃这半行、顺延到下一个真实行首;
//     起点之后没有下一个行首(落在最后一行中间)时例外:返回这一行的后半个片段。
//   - 区间右端一律截到 DSH 写入位置:写入位置之后的字节不读、不显示、不计入。
//   - 单页字节预算 256 KiB:本页 lines 的 UTF-8 总字节不超过它;
//     自己就超过预算的行截到预算内、切口回退到码点边界,单独占一页并给 truncated,本页到此为止。
//   - 打开日志恒从落盘文件末尾往回取行,不受保留窗口影响。
//   - 向上翻页按「请求区间与保留窗口起点的相对位置」分三档,分档先于「已到开头」判断。

import { isUtf8 } from 'node:buffer'
import { open } from 'node:fs/promises'

// 打开日志的默认行数
export const DEFAULT_LIMIT_LINES = 100
// 向上翻页的默认行数(面板一律显式传阶梯值)
export const DEFAULT_PAGE_LINES = 200
// 向后跟随的默认行数
export const DEFAULT_FOLLOW_LINES = 3200
// limitLines 的上限:超过按上限处理,不报错
export const MAX_LIMIT_LINES = 3200
// 单页字节预算
export const PAGE_BYTE_BUDGET = 256 * 1024

const LF = 0x0a
// UTF-8 里一个码点最多占几个字节,也是「回退到码点起点」时的最大步数
const MAX_CODE_POINT_BYTES = 4
// 顺序扫描的块大小
const SCAN_CHUNK = 64 * 1024

const REPLACEMENT = '�'
const REPLACEMENT_BYTES = Buffer.byteLength(REPLACEMENT)

/** 一个首字节按 RFC 3629 要求的完整序列长度;不是合法首字节时给 0。 */
export function expectedLengthOf(lead) {
  if (lead < 0x80) return 1
  if (lead >= 0xc2 && lead <= 0xdf) return 2
  if (lead >= 0xe0 && lead <= 0xef) return 3
  if (lead >= 0xf0 && lead <= 0xf4) return 4
  return 0
}

// 非法前缀只消耗自身，后面的字节独立重新判断。
function validWidth(bytes, at) {
  const size = expectedLengthOf(bytes[at])
  if (size <= 1) return size
  return at + size <= bytes.length && isUtf8(bytes.subarray(at, at + size)) ? size : 0
}

/**
 * 解码的单元表:text 是按 r24 口径解码出的文本,bytes 是前缀和数组(长度 = 字符数 + 1,
 * bytes[i] 是前 i 个字符一共吃掉的源字节数,bytes[chars] 就是源字节数)。
 * 当一个字符由多个源字节(或一轮坏字节出的多个替换字符)构成时,bytes 在同一个值上停几次,
 * 调用方据此把「第几个字符」映射回「行内字节偏移」。
 *
 * 口径:
 *   - 合法码点原样解出;
 *   - 非法字节各出一个替换字符,一个都不合并:一个非法的双字节序列出两个替换字符;
 *     一个坏字节后面紧跟合法码点开头时它只坏自己(不吞后面的合法字符);
 *   - 一段字节如果本身是「还没收全的合法前缀」,按它本该占几个字节出几个替换字符
 *     (字节 0xe2 0x82 0x0a 出两个替换字符加一个换行);
 *   - 内容开头的 BOM 不吞掉:它只是日志里的三个字节,不是文件编码标记。
 */
export function decodeWithUnits(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const pieces = []
  const offsets = [0]
  let at = 0
  while (at < buffer.length) {
    const size = validWidth(buffer, at)
    pieces.push(size ? buffer.toString('utf8', at, at + size) : REPLACEMENT)
    at += size || 1
    offsets.push(at)
  }
  return { text: pieces.join(''), bytes: Uint32Array.from(offsets) }
}

/** 按字节解码,坏了就换成替换字符:口径与 decodeWithUnits 完全一致。 */
export function decodeBytes(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  return isUtf8(bytes) ? bytes.toString('utf8') : decodeInvalid(bytes, Infinity).text
}

// 坏字节各占一个源字节；只有和真正的 U+FFFD 混在一帧时才需要另标原字符的字符串下标。
export function frameText(bytes) {
  const text = decodeBytes(bytes)
  if (!text.includes(REPLACEMENT) || Buffer.byteLength(text) === bytes.length) return { text }
  const literalReplacements = []
  let offset = 0
  for (let i = 0; i < text.length;) {
    const width = validWidth(bytes, offset)
    if (width && text[i] === REPLACEMENT) literalReplacements.push(i)
    offset += width || 1
    i += width === 4 ? 2 : 1
  }
  return literalReplacements.length ? { text, literalReplacements } : { text }
}

// 深搜只需要文本及实际消耗的源字节，长行不建立逐字符偏移表。
export function decodeLine(bytes, budget = Infinity) {
  if (!isUtf8(bytes)) return decodeInvalid(bytes, budget)
  const shownBytes = alignToCodePoint(bytes, budget)
  return { text: bytes.toString('utf8', 0, shownBytes), shownBytes }
}

function decodeInvalid(bytes, budget) {
  const chunks = [], chars = []
  let at = 0
  while (at < bytes.length) {
    const size = validWidth(bytes, at)
    const cost = size || REPLACEMENT_BYTES
    if (cost > budget) break
    budget -= cost
    chars.push(size === 1 ? String.fromCharCode(bytes[at]) : size ? bytes.toString('utf8', at, at + size) : REPLACEMENT)
    at += size || 1
    if (chars.length >= SCAN_CHUNK) {
      chunks.push(chars.join(''))
      chars.length = 0
    }
  }
  chunks.push(chars.join(''))
  return { text: chunks.join(''), shownBytes: at }
}

/** 把位置回退到码点起点:落在多字节字符中间时退到它的第一个字节。 */
export function alignToCodePoint(buffer, position) {
  let at = Math.min(Math.max(0, position), buffer.length)
  let steps = 0
  while (at > 0 && at < buffer.length && (buffer[at] & 0xc0) === 0x80 && steps < MAX_CODE_POINT_BYTES) {
    at -= 1
    steps += 1
  }
  return at
}

/** 行内文本:去掉行尾的那一个 \n,\r 保留(CRLF 的 \r 与行中间的 \r 都算内容)。 */
export function lineTextOf(buffer, start, end) {
  const cut = end > start && buffer[end - 1] === LF ? end - 1 : end
  return decodeBytes(buffer.subarray(start, cut))
}

// 有效码点原样计费,坏字节逐个占用替换字符的文本长度。坐标始终用源字节。
function fitLine(bytes, budget) {
  if (isUtf8(bytes)) {
    const shownBytes = alignToCodePoint(bytes, budget)
    return { shownBytes, textSize: shownBytes }
  }
  let textSize = 0
  let shownBytes = 0
  while (shownBytes < bytes.length) {
    const size = validWidth(bytes, shownBytes)
    const cost = size || REPLACEMENT_BYTES
    if (textSize + cost > budget) break
    textSize += cost
    shownBytes += size || 1
  }
  return { shownBytes, textSize }
}

/**
 * 把一块已知起点的字节切行。baseByte 是这一块第一个字节的文件内位置,
 * dropPartialHead 为真时第一段是起点之前的半行,丢掉不算。
 */
export function splitLines(buffer, { baseByte = 0, baseLine = 1, dropPartialHead = false } = {}) {
  const lines = []
  let lineNo = baseLine
  let lineStart = 0
  if (dropPartialHead && baseByte > 0) {
    const newline = buffer.indexOf(LF)
    if (newline < 0) return { lines, nextLine: baseLine + 1 }
    lineStart = newline + 1
    lineNo = baseLine + 1
  }
  for (let i = lineStart; i < buffer.length; i += 1) {
    if (buffer[i] !== LF) continue
    lines.push({ line: lineNo, byteStart: baseByte + lineStart, byteEnd: baseByte + i + 1, text: lineTextOf(buffer, lineStart, i + 1) })
    lineNo += 1
    lineStart = i + 1
  }
  if (lineStart < buffer.length) {
    lines.push({ line: lineNo, byteStart: baseByte + lineStart, byteEnd: baseByte + buffer.length, text: lineTextOf(buffer, lineStart, buffer.length) })
    lineNo += 1
  }
  return { lines, nextLine: lineNo }
}

/**
 * 把 units(每项带块内 byteStart/byteEnd)装进单页预算。
 * 返回 { picked, currentTruncated },picked 每项带块内 byteStart、text、shownBytes 与可选 truncated。
 * 单行超预算时它独占这一页,切口回退到码点边界。
 */
export function packByBudget(buffer, units, { limitLines, limitBytes = PAGE_BYTE_BUDGET }) {
  const picked = []
  let used = 0
  for (const unit of units) {
    if (picked.length >= limitLines) break
    const lastByte = unit.byteEnd > unit.byteStart && buffer[unit.byteEnd - 1] === LF ? unit.byteEnd - 1 : unit.byteEnd
    const size = lastByte - unit.byteStart
    if (size > limitBytes) {
      // 切口回退到码点边界,量法同打开日志:从这一行的行首起不超过预算
      const shownBytes = alignToCodePoint(buffer, unit.byteStart + Math.min(limitBytes, size)) - unit.byteStart
      picked.push({
        line: unit.line,
        byteStart: unit.byteStart,
        text: decodeBytes(buffer.subarray(unit.byteStart, unit.byteStart + shownBytes)),
        shownBytes,
        currentTruncated: true,
        truncated: { byteOffset: unit.head ?? unit.byteStart, shownBytes, totalBytes: size },
      })
      break
    }
    if (used + size > limitBytes) break
    used += size
    picked.push({ line: unit.line, byteStart: unit.byteStart, text: lineTextOf(buffer, unit.byteStart, unit.byteEnd), shownBytes: size })
  }
  return { picked }
}

// ---- 文件句柄与底层读 ----

// 打不开日志的两种可读原因。errno 是要写给日志的机器码,对外只说这两句:
// 同一个文件在日志读取与深搜里必须报同一个名字,不能一处 ENOENT、一处 file-missing
const OPEN_FAILURE_DETAILS = Object.freeze({
  ENOENT: 'file-missing',
  ENOTDIR: 'file-missing',
  EACCES: 'permission-denied',
  EPERM: 'permission-denied',
})

export async function openLogFile(file) {
  try {
    return { ok: true, handle: await open(file, 'r') }
  } catch (error) {
    const code = error?.code
    return { ok: false, reason: 'log/unreadable', detail: OPEN_FAILURE_DETAILS[code] ?? 'file-missing' }
  }
}

export async function closeQuietly(handle) {
  try {
    await handle?.close?.()
  } catch {
    // 关闭失败不影响读取结果
  }
}

// 取一个可读句柄:调用方已经打开(`handle`)时直接用,**并且由调用方负责关闭**。
// 这是「同一次解析用同一个句柄读」的唯一入口——按路径重开会拿到另一个文件,
// 两次打开之间文件被换掉,读到的内容就与解析时算出的边界不是同一个文件
export async function acquireLog(file, handle) {
  if (handle !== undefined && handle !== null) return { ok: true, handle, owned: false }
  const opened = await openLogFile(file)
  return opened.ok === false ? opened : { ok: true, handle: opened.handle, owned: true }
}

// 读满 [start, end):读不满就是读不出来
export async function readExact(handle, start, end) {
  const length = Math.max(0, end - start)
  if (length === 0) return { ok: true, buffer: Buffer.alloc(0) }
  const buffer = Buffer.alloc(length)
  const filled = await readInto(handle, buffer, start, length)
  return { ok: filled === length, buffer: buffer.subarray(0, filled) }
}

async function readInto(handle, buffer, start, length) {
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return filled
}

/**
 * 末行的行首:从文件末尾往回找最近的 \n,**不数文件末尾那一个行尾换行符**
 * (末行已经用换行符终结时,它的行首在上一行之后,不在末尾)。
 */
export async function lastLineStartOf(handle, at) {
  if (!Number.isInteger(at) || at <= 0) return 0
  const probe = await readExact(handle, at - 1, at)
  if (probe.ok === false) return 0
  const ending = probe.buffer[0] === LF ? at - 1 : at
  if (ending <= 0) return 0
  const start = await lineStartOf(handle, ending)
  return start
}

/** byte 所在行的行首:向前找最近的 \n;byte 为 0 或恰在行首时就是它自己。 */
export async function lineStartOf(handle, byte) {
  if (!Number.isInteger(byte) || byte <= 0) return 0
  const chunk = Buffer.alloc(Math.min(byte, SCAN_CHUNK))
  let cursor = byte
  while (cursor > 0) {
    const size = Math.min(cursor, chunk.length)
    const from = cursor - size
    if (await readInto(handle, chunk, from, size) !== size) return 0
    const newline = chunk.lastIndexOf(LF, size - 1)
    if (newline >= 0) return from + newline + 1
    cursor = from
  }
  return 0
}

/** [from, to) 里出现过的 \n 个数;行号 = 从 0 数起的这个数 + 1。 */
export async function countNewlines(handle, from, to) {
  const end = to === undefined ? Number.MAX_SAFE_INTEGER : to
  const chunk = Buffer.alloc(SCAN_CHUNK)
  let offset = from ?? 0
  let count = 0
  while (offset < end) {
    const want = Math.min(chunk.length, end - offset)
    const read = await handle.read(chunk, 0, want, offset)
    if (read.bytesRead <= 0) break
    for (let i = 0; i < read.bytesRead; i += 1) if (chunk[i] === LF) count += 1
    offset += read.bytesRead
  }
  return count
}

// 行内容到 LF 或写入上界为止;提前读不到字节不能当作没有 LF。
async function lineEndOf(handle, from, to) {
  const chunk = Buffer.alloc(SCAN_CHUNK)
  let offset = from
  while (offset < to) {
    const want = Math.min(chunk.length, to - offset)
    const read = await handle.read(chunk, 0, want, offset)
    if (read.bytesRead <= 0) return null
    const found = chunk.subarray(0, read.bytesRead).indexOf(LF)
    if (found >= 0) return offset + found
    offset += read.bytesRead
  }
  return to
}

/**
 * 当前代文件的总行数与总字节数。行数按第 7 节口径:空文件 0 行,末尾没有换行的片段也是一行。
 * total = min(文件长度, DSH 写入位置)。
 */
export async function measureLog(handle, total) {
  if (total <= 0) return { totalLines: 0, totalBytes: 0 }
  const newlines = await countNewlines(handle, 0, total)
  const probe = await readExact(handle, total - 1, total)
  const endsWithNewline = probe.ok === true && probe.buffer.length === 1 && probe.buffer[0] === LF
  return { totalLines: endsWithNewline ? newlines : newlines + 1, totalBytes: total }
}

/** 无句柄的行号换算:byte 所在行的 1 基行号。读不出来返回 null。 */
export async function lineNumberOfByte(file, byte) {
  if (!Number.isInteger(byte) || byte <= 0) return 1
  const opened = await openLogFile(file)
  if (opened.ok === false) return null
  try {
    return (await countNewlines(opened.handle, 0, byte)) + 1
  } finally {
    await closeQuietly(opened.handle)
  }
}

const unreadable = (detail) => ({ ok: false, reason: 'log/unreadable', detail: detail ?? 'file-missing' })

// 源字节数不超过解码后的文本字节数,另留每行一个 LF 和切口处的完整码点。
const pageSpan = (limitBytes, limitLines) => limitBytes + limitLines + MAX_CODE_POINT_BYTES

// 打开与上翻都从右边界倒着选行。只在候选行跨过左边界时再分块找行首、读前缀。
async function tailPageFrom(handle, at, { limitLines, limitBytes, lastLine, floor = 0 }) {
  const start = Math.max(floor, at - pageSpan(limitBytes, limitLines))
  const read = await readExact(handle, start, at)
  if (!read.ok) return unreadable('read-failed')
  const { buffer } = read
  const lines = []
  const truncated = []
  let used = 0
  let end = buffer.length
  let nextByte = at
  while (end > 0 && lines.length < limitLines) {
    const contentEnd = buffer[end - 1] === LF ? end - 1 : end
    const head = contentEnd === 0 ? 0 : buffer.lastIndexOf(LF, contentEnd - 1) + 1
    let byteStart = start + head
    let content = buffer.subarray(head, contentEnd)
    if (head === 0 && start > floor) {
      // 这个方向上,跨过整页的行一定放不进剩余额度。
      if (lines.length > 0) break
      byteStart = await lineStartOf(handle, start)
      const prefix = await readExact(handle, byteStart, Math.min(start + contentEnd, byteStart + limitBytes + MAX_CODE_POINT_BYTES))
      if (!prefix.ok) return unreadable('read-failed')
      content = prefix.buffer
    }
    const totalBytes = start + contentEnd - byteStart
    const { shownBytes, textSize } = fitLine(content, limitBytes)
    const line = lastLine - lines.length
    if (shownBytes < totalBytes) {
      // 前翻按本页首行续读，不能让更早的超长行挤掉已选的短行。
      if (lines.length > 0) break
      truncated.push({ byteOffset: byteStart, shownBytes, totalBytes })
      nextByte = byteStart + shownBytes
    } else if (used + textSize > limitBytes) break
    const row = { line, byteStart, text: decodeBytes(content.subarray(0, shownBytes)) }
    // 坏字节解码后变长，面板无法从文本长度反推这段是否带换行。
    if (textSize !== shownBytes) row.ended = shownBytes === totalBytes && contentEnd < end
    lines.push(row)
    if (truncated.length) break
    used += textSize
    end = head
  }
  lines.reverse()
  return { ok: true, lines, truncated, firstLine: lines[0]?.line, firstLineByte: lines[0]?.byteStart, nextByte }
}

// 从行首或末行的续读切口往后取。满页时不为后续换行建行对象。
async function headPageFrom(handle, fromAbs, at, { limitLines, limitBytes, fragmentEnd, firstLine }) {
  const end = Math.min(at, fromAbs + pageSpan(limitBytes, limitLines))
  const read = await readExact(handle, fromAbs, end)
  if (read.ok === false) return unreadable('read-failed')
  const buffer = read.buffer
  const lines = []
  const truncated = []
  let used = 0
  let cursor = 0
  while (cursor < buffer.length && lines.length < limitLines) {
    const newline = buffer.indexOf(LF, cursor)
    const content = buffer.subarray(cursor, newline < 0 ? buffer.length : newline)
    const { shownBytes, textSize } = fitLine(content, limitBytes - used)
    if (shownBytes < content.length && lines.length > 0) break
    const byteStart = fromAbs + cursor
    const row = { line: firstLine + lines.length, byteStart, text: decodeBytes(content.subarray(0, shownBytes)) }
    if (textSize !== shownBytes) row.ended = shownBytes === content.length && newline >= 0
    lines.push(row)
    if (shownBytes < content.length) {
      // 行尾在缓冲区之外时只查位置,不装入其余字节。
      const lineEnd = newline >= 0 ? fromAbs + newline : fragmentEnd ?? await lineEndOf(handle, end, at)
      if (lineEnd === null) return unreadable('read-failed')
      const totalBytes = lineEnd - byteStart
      truncated.push({ byteOffset: byteStart, shownBytes, totalBytes })
      cursor += shownBytes
      break
    }
    used += textSize
    cursor = newline < 0 ? buffer.length : newline + 1
  }
  return { ok: true, lines, truncated, firstLine, firstLineByte: fromAbs, nextByte: fromAbs + cursor }
}

// 请求不带上次的截短标记。从行首按同一预算还原切口，不能用原始字节取模：
// 多字节字符和坏字节都可能让每段实际前进的源字节数不同。
async function isPageCut(handle, from, end, limitBytes) {
  if (from >= end || from * 3 + MAX_CODE_POINT_BYTES <= limitBytes) return false
  let cursor = await lineStartOf(handle, from)
  while (cursor < from) {
    const read = await readExact(handle, cursor, Math.min(end, cursor + limitBytes + MAX_CODE_POINT_BYTES))
    if (!read.ok) return false
    const { shownBytes } = fitLine(read.buffer, limitBytes)
    if (shownBytes === 0) return false
    cursor += shownBytes
  }
  return cursor === from
}

// 向后跟随:从 afterByte 起往后取一页。第 12 节第 3 组,判定见下面的注释。
export async function readAfterByte(file, { afterByte, limitLines = DEFAULT_FOLLOW_LINES, at, knownLines, windowStart = 0, limitBytes = PAGE_BYTE_BUDGET, handle: given } = {}) {
  const opened = await acquireLog(file, given)
  if (opened.ok === false) return unreadable(opened.detail)
  const { handle, owned } = opened
  try {
    const lossy = afterByte < windowStart
    const from = lossy ? Math.max(0, windowStart) : Math.max(0, afterByte)
    const gap = lossy ? { byte: from, line: await lineNumberOfByteAt(handle, from, at, knownLines) } : null
    // 起点恰在文件末尾或末尾之后:空页。firstLine 取末行行号加一,空文件取 1
    if (from >= at) {
      const totalLines = knownLines ?? (await measureLog(handle, at)).totalLines
      return { ok: true, lines: [], firstLine: totalLines + 1, firstLineByte: at, nextByte: at, atEnd: true, lossy, truncated: [], windowStart: gap }
    }
    // 普通半行顺延到下一行首;后面没有真实行首时直接从切口续读。
    let start = from
    let fragmentEnd = null
    if (!(await isLineStart(handle, from))) {
      const end = await lineEndOf(handle, from, at)
      if (end === null) return unreadable('read-failed')
      if (end + 1 < at && (lossy || !(await isPageCut(handle, from, end, limitBytes)))) start = end + 1
      else fragmentEnd = end
    }
    // 有缺口时已知窗口起点行，至多顺延一行。
    const firstLine = gap ? gap.line + Number(start !== from) : await lineNumberOfByteAt(handle, start, at, knownLines)
    const page = await headPageFrom(handle, start, at, { limitLines: Math.min(limitLines, MAX_LIMIT_LINES), limitBytes, fragmentEnd, firstLine })
    if (page.ok === false) return page
    return { ...page, atEnd: page.nextByte >= at, lossy, windowStart: gap }
  } finally {
    if (owned === true) await closeQuietly(handle)
  }
}

/**
 * 打开日志:从落盘文件末尾往回取 limitLines 行,从末行起往文件开头方向逐行装入单页预算。
 * 恒读磁盘、不受保留窗口影响。行数不足 limitLines 是正常的(atEnd 仍为真,只是更早没有行了);
 * 末尾那一行自己被预算截短时 atEnd 为假,带 afterByte 续读能把这一行读完。
 */
export async function readTailPage(file, { limitLines = DEFAULT_LIMIT_LINES, at, knownLines, limitBytes = PAGE_BYTE_BUDGET, handle: given } = {}) {
  const opened = await acquireLog(file, given)
  if (opened.ok === false) return unreadable(opened.detail)
  const { handle, owned } = opened
  try {
    const totalLines = knownLines ?? (await measureLog(handle, at)).totalLines
    if (at === 0) {
      return { ok: true, lines: [], firstLine: 1, firstLineByte: 0, nextByte: 0, atEnd: true, lossy: false, truncated: [], windowStart: null, totalLines: 0, totalBytes: 0 }
    }
    const page = await tailPageFrom(handle, at, { limitLines: Math.min(limitLines, MAX_LIMIT_LINES), limitBytes, lastLine: totalLines })
    if (page.ok === false) return page
    const empty = page.lines.length === 0
    return {
      ok: true,
      lines: page.lines,
      firstLine: empty ? totalLines : page.firstLine,
      firstLineByte: empty ? at : page.firstLineByte,
      nextByte: empty ? at : page.nextByte,
      atEnd: empty === false && page.nextByte >= at,
      lossy: false,
      truncated: page.truncated,
      windowStart: null,
      totalLines,
      totalBytes: at,
    }
  } finally {
    if (owned === true) await closeQuietly(handle)
  }
}

// 第 n 行的行首字节。at 取「第 end 行行首」或文件末尾;文件末尾那一个行尾换行符不算一行。
async function lineStartAt(handle, at, n, totalLines) {
  if (n <= 1) return 0
  const anchor = await lastLineStartOf(handle, at)
  if (totalLines <= n) return anchor
  let remaining = totalLines - n + 1
  const chunk = Buffer.alloc(SCAN_CHUNK)
  let offset = anchor
  while (offset > 0) {
    const size = Math.min(offset, chunk.length)
    const from = offset - size
    if (await readInto(handle, chunk, from, size) !== size) return 0
    for (let index = size - 1; index >= 0; index -= 1) {
      if (chunk[index] !== LF) continue
      remaining -= 1
      if (remaining === 0) return from + index + 1
    }
    offset = from
  }
  return 0
}

// byte 处是不是某个行的行首(byte 为 0 或前一个字节是 \n)
async function isLineStart(handle, byte) {
  if (byte <= 0) return true
  const read = await readExact(handle, byte - 1, byte)
  if (read.ok === false || read.buffer.length === 0) return false
  return read.buffer[0] === LF
}

/**
 * 向上翻页:取第 beforeLine 行之前的 limitLines 行(beforeLine 是游标,页尾不含它)。
 * 判定见第 12 节第 2 组与 D-451:
 *   - 整页都早于窗口起点:空页 + lossy + atEnd;
 *   - 页首退到窗口起点行(或更早):这一页是本方向最后一次有内容可给,atEnd 为真;
 *   - 本页没装满、且更早没有可读的行:atEnd 为真;
 *   - 本页有行被单页字节预算截短:atEnd 为假,要续读这一行。
 * 其余情况 atEnd 为假,调用方按本页首行行号继续往前翻。
 */
export async function readBeforeLinePage(file, { beforeLine, limitLines = DEFAULT_PAGE_LINES, at, knownLines, windowStart = 0, windowLine = 1, limitBytes = PAGE_BYTE_BUDGET, handle: given } = {}) {
  if (limitLines < 1) return unreadable('bad-limit')
  const lossyOf = (on) => (on && windowStart > 0 ? { byte: windowStart, line: windowLine } : null)
  if (beforeLine <= 1) {
    // 第 1 行之前没有内容:空页。窗口起点在文件开头之后时同时是缺口
    const lossy = windowStart > 0
    return {
      ok: true,
      lines: [],
      firstLine: lossy ? windowLine : 1,
      firstLineByte: lossy ? windowStart : 0,
      nextByte: lossy ? windowStart : 0,
      atEnd: true,
      lossy,
      truncated: [],
      windowStart: lossyOf(true),
    }
  }
  if (at === 0) {
    // 空文件:没有行可给,请求行号大于总行数的那一档由调用方按游标范围判
    return { ok: true, lines: [], firstLine: windowStart > 0 ? windowLine : beforeLine, firstLineByte: 0, nextByte: 0, atEnd: true, lossy: false, truncated: [], windowStart: null }
  }
  const opened = await acquireLog(file, given)
  if (opened.ok === false) return unreadable(opened.detail)
  const { handle, owned } = opened
  try {
    // 块尾是第 beforeLine 行的行首:本页取它之前最多 limitLines 行。
    // 游标指向「末行之后」或更远时块尾就是文件末尾;越界那部分不产生额外行
    const totalLinesHere = knownLines ?? (await measureLog(handle, at)).totalLines
    const endStart = beforeLine > totalLinesHere ? at : await lineStartAt(handle, at, beforeLine, totalLinesHere)
    if (windowStart > 0 && endStart <= windowStart) {
      // 整页都早于窗口起点:空页 + 缺口
      return { ok: true, lines: [], firstLine: windowLine, firstLineByte: windowStart, nextByte: windowStart, atEnd: true, lossy: true, truncated: [], windowStart: lossyOf(true) }
    }
    // 窗口起点那一行的行首:窗口起点行是文件第 1 行时就是 0
    const floor = windowStart > 0 ? await lineStartAt(handle, at, windowLine, totalLinesHere) : 0
    const pageLines = Math.min(limitLines, MAX_LIMIT_LINES)
    const page = await tailPageFrom(handle, endStart, {
      limitLines: pageLines, limitBytes, lastLine: Math.min(beforeLine - 1, totalLinesHere), floor,
    })
    if (!page.ok) return page
    // 判到头看实际入选行。窗口头部的截短行按 D-451 收束,真实文件首行仍可再取空页。
    const atFloor = page.firstLineByte === floor
    const lossy = windowStart > 0 && atFloor
    const atEnd = atFloor && (lossy || page.truncated.length === 0)
    const nextByte = atFloor && page.lines.length < pageLines ? page.nextByte : page.firstLineByte
    return { ...page, nextByte, atEnd, lossy, windowStart: lossyOf(lossy) }
  } finally {
    if (owned === true) await closeQuietly(handle)
  }
}

async function lineNumberOfByteAt(handle, byte, at, knownLines) {
  if (byte <= 0) return 1
  // 已量过同一写入上界时从较近的一端数。末字节即使是 LF，也只终结末行，不另起一行。
  if (knownLines != null && byte > at - byte) {
    if (byte >= at) return knownLines + Number(await isLineStart(handle, at))
    return knownLines - await countNewlines(handle, byte, at - 1)
  }
  return (await countNewlines(handle, 0, byte)) + 1
}
