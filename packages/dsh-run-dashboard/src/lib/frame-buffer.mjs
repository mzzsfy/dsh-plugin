// 保留窗口:一条记录某一代的输出在内存里保留的那一段字节,以及 DSH 写入位置。
// 第 7 节「保留窗口」「DSH 写入位置」「文件被外部截短/删除后重建」的唯一出处。
//
// 口径:
//   - 窗口只回答「向上翻页和向后跟随最多能取到多早的内容」与「帧通道从哪里开始续发」;
//     读取的数据来源一律是磁盘上的文件,不从这里取行。
//   - 按字节容量截短,切口回退到 UTF-8 码点边界:落在多字节字符中间时把这个字符整段移出窗口,
//     所以窗口实际占的字节数可能比上限小 1 到 3 个字节。windowStart.byte 按回退后的位置算。
//   - 写失败的空洞不占窗口:丢掉的字节从来没有成功写进文件,也没有对应的帧,
//     窗口里前后两段直接相接,所以窗口永远覆盖连续的字节区间;writtenPos 越过空洞。
//   - 记录还没过清空点时没有窗口(cleared 为假时整份文件都不属于这条记录)。
//     过清空点或文件里已经有内容之后,按文件现状重建一次,重建覆盖文件的全部内容。
//   - 窗口为空(起点等于终点)不等于「文件是空的」:宿主重启回灌后窗口同样是空的,
//     只要 runSeq 没变,旧游标仍按落盘文件解释,不会仅因重启而 lossy。

import { open } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { expectedLengthOf, readExact } from './log-reader.mjs'

// 默认容量:单实例日志内存上限的缺省值(16 MiB)
export const WINDOW_BYTES = 16 * 1024 * 1024
// 单帧最多装多少字节:续发时按它切段,切点回退到码点边界
export const FRAME_MAX_BYTES = 64 * 1024
// UTF-8 里一个码点最多占几个字节
const MAX_CODE_POINT_BYTES = 4
// 重建窗口时从文件末尾往回估算行首的块大小
const SCAN_CHUNK = 64 * 1024

// 小视图不能钉住整块底层内存。按比例缩拷，避免每淘汰几个字节就复制整块。
const compact = (bytes) => bytes.buffer.byteLength > Math.max(Buffer.poolSize, bytes.length * 2) ? Buffer.from(bytes) : bytes

// 把位置回退到码点起点:落在多字节字符中间时退到它的第一个字节,已经对齐则原样返回。
export function alignToCodePoint(buffer, position) {
  const cut = Math.min(Math.max(0, position), buffer.length)
  if (cut === buffer.length || (buffer[cut] & 0xc0) !== 0x80) return cut
  let at = cut
  while (at > 0 && cut - at < MAX_CODE_POINT_BYTES - 1 && (buffer[at] & 0xc0) === 0x80) at -= 1
  const end = at + expectedLengthOf(buffer[at])
  return end > cut && end <= buffer.length && isUtf8(buffer.subarray(at, end)) ? at : cut
}

// 只有切口确实在合法字符内时才舍弃半个字符，孤立续字节仍按原始日志保留。
function alignedStart(bytes, cut) {
  const start = alignToCodePoint(bytes, cut)
  return start === cut ? cut : start + expectedLengthOf(bytes[start])
}

// 只延后仍可能组成合法码点的尾部。过长编码、代理区和越界码点无需等下一块。
function completeEnd(bytes) {
  let at = bytes.length - 1
  while (at >= 0 && bytes.length - at < MAX_CODE_POINT_BYTES && (bytes[at] & 0xc0) === 0x80) at--
  if (at < 0 || at + expectedLengthOf(bytes[at]) <= bytes.length) return bytes.length
  const lead = bytes[at]
  const next = bytes[at + 1]
  if ((lead === 0xe0 && next < 0xa0) || (lead === 0xed && next > 0x9f) ||
      (lead === 0xf0 && next < 0x90) || (lead === 0xf4 && next > 0x8f)) return bytes.length
  return at
}

// 按字节区间切帧:每帧不超过 limitBytes,切点回退到码点边界。返回 [{ startByte, endByte }]。
export function splitFrameRanges(startByte, endByte, buffer, { limitBytes = FRAME_MAX_BYTES } = {}) {
  const ranges = []
  let from = startByte
  while (from < endByte) {
    const limit = Math.min(endByte, from + limitBytes)
    let to = limit
    if (limit < endByte) {
      const aligned = alignToCodePoint(buffer, limit - startByte)
      to = startByte + aligned <= from ? limit : startByte + aligned
    }
    ranges.push({ startByte: from, endByte: to })
    from = to
  }
  return ranges
}

// 从文件里读回 [from, to) 这一段;超出文件长度的部分截掉。
// 给了 handle 就用它读并且不关:调用方保证读的是同一个文件
async function readSlice(file, from, to, given, identity = null, sampledSize) {
  const handle = given ?? (await open(file, 'r'))
  try {
    // 回灌时调用方已在同一读句柄上核准长度，不能在写队列外另采一个起点。
    const stat = sampledSize === undefined || identity !== null ? await handle.stat({ bigint: true }) : null
    if (identity !== null && `${stat.dev}:${stat.ino}` !== identity) return null
    const size = sampledSize ?? Number(stat.size)
    const start = Math.max(0, Math.min(from, size))
    const end = Math.max(start, Math.min(to, size))
    if (end <= start) return { buffer: Buffer.alloc(0), start, end }
    const { ok, buffer } = await readExact(handle, start, end)
    // 只有句柄长度能证明截短，短读或读取中断不能用来降低封存位置。
    if (!ok) {
      const size = Number((await handle.stat()).size)
      if (size > start + buffer.length) throw new Error('日志窗口读取不完整')
      return { buffer: buffer.subarray(0, Math.max(0, size - start)), start: Math.min(start, size), end: size }
    }
    return { buffer, start, end }
  } finally {
    if (given === undefined) await handle.close()
  }
}

// 从字节 from 往回找最近的 \n:找不到(文件开头之前)返回 0。
async function lineStartOfFile(file, from, given) {
  if (from <= 0) return 0
  const handle = given ?? (await open(file, 'r'))
  try {
    const chunk = Buffer.alloc(Math.min(from, SCAN_CHUNK))
    let cursor = from
    while (cursor > 0) {
      const size = Math.min(cursor, chunk.length)
      const at = cursor - size
      const { bytesRead } = await handle.read(chunk, 0, size, at)
      if (bytesRead <= 0) return 0
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(0x0a)
      if (newline >= 0) return at + newline + 1
      cursor = at
    }
    return 0
  } finally {
    if (given === undefined) await handle.close()
  }
}

/**
 * 一条记录某一代的保留窗口。
 *   file       这一代的日志文件路径
 *   capacity   字节容量
 *   writtenPos DSH 写入位置:窗口上界与「续发到哪里」都以它为准
 *   identity   文件标识(外部替换检测用),只做记录,不参与判定
 */
export function createFrameWindow({ file = '', runSeq = 1, capacity = WINDOW_BYTES, writtenPos = 0, identity = null, origin = 'watermark' }) {
  let seq = runSeq
  let capacityBytes = capacity
  let currentFile = file
  let fileIdentity = identity
  // 清空点和已确认的截短都可以给出有效的零位置，只有未回灌的窗口没有边界。
  let positionKnown = origin === 'fresh' || writtenPos > 0
  // 翻页从最老一行的行首开始；帧只重放实际保留的字节，切口可以在该行内部。
  let startByte = 0
  let endByte = 0
  let replayStart = 0
  let pending = null
  let chunks = []
  let buffered = 0
  let written = Math.max(0, writtenPos)
  let resetVersion = 0
  let lineNo = 1

  // 淘汰之前保留切口两侧的字节，以免切断合法字符。
  function evict() {
    let excess = buffered - capacityBytes
    if (excess <= 0) return
    const base = Math.max(0, excess - MAX_CODE_POINT_BYTES + 1)
    const cut = excess - base
    const probe = slice(endByte - buffered + base, endByte - capacityBytes + MAX_CODE_POINT_BYTES - 1)
    excess += alignedStart(probe, cut) - cut
    while (excess > 0 && chunks.length > 0) {
      const head = chunks[0]
      const discard = Math.min(excess, head.length)
      for (let i = 0; i < discard; i++) {
        if (head[i] !== 0x0a) continue
        lineNo++
        startByte = endByte - buffered + i + 1
      }
      if (discard === head.length) chunks.shift()
      else chunks[0] = compact(head.subarray(discard))
      buffered -= discard
      excess -= discard
    }
    replayStart = endByte - buffered
    if (buffered === 0) startByte = endByte
  }

  function clearTo(position) {
    resetVersion++
    positionKnown = true
    startByte = Math.max(0, position)
    endByte = startByte
    replayStart = startByte
    pending = null
    chunks = []
    buffered = 0
    written = Math.max(0, position)
    lineNo = 1
  }

  return {
    runSeq: () => seq,
    hasPosition: () => positionKnown,
    capacity: () => capacityBytes,
    file: () => currentFile,
    identity: () => fileIdentity,

    // 窗口覆盖的字节区间;空窗口时 startByte 等于 endByte(仍是当前位置,不是 0)
    range: () => ({ startByte, endByte }),

    // 终态释放缓存后仍须记得补盘的真实起点。
    replayStart: () => replayStart,
    bufferStart: () => endByte - buffered,
    completePosition: () => endByte - (pending?.length ?? 0),

    // 原字节已经写入，跨块尾部只影响可解码上界；保留副本避免钉住大块。
    completeOutput(buffer) {
      const bytes = pending ? Buffer.concat([pending, buffer]) : buffer
      const end = completeEnd(bytes)
      pending = end < bytes.length ? Buffer.from(bytes.subarray(end)) : null
      return bytes.subarray(0, end)
    },

    flushOutput() {
      const bytes = pending
      pending = null
      return bytes
    },

    releaseBuffer() {
      chunks = []
      buffered = 0
    },

    // 窗口起点所在行(1 基)。窗口为空时是 1
    line: () => lineNo,

    writtenPosition: () => written,

    isLossyAt: (byte) => byte < startByte,

    isEmpty: () => startByte >= endByte,

    setCapacity(next) {
      if (!Number.isInteger(next) || next <= 0) return
      capacityBytes = next
      evict()
    },

    setIdentity(next) {
      fileIdentity = next
    },

    setWritten(next) {
      positionKnown = true
      written = Math.max(0, next)
    },

    // 换代:runSeq 换掉,窗口清空到新位置(清空点是 0;文件身份变化是当前写入位置)
    reset({ runSeq: nextSeq, writtenPos: nextPos = 0, capacity: nextCapacity, file: nextFile } = {}) {
      if (Number.isInteger(nextSeq)) seq = nextSeq
      if (Number.isInteger(nextCapacity) && nextCapacity > 0) capacityBytes = nextCapacity
      if (typeof nextFile === 'string') currentFile = nextFile
      clearTo(nextPos)
    },

    // 窗口为空时按文件里已经有的内容重建:覆盖 [0, min(文件长度, 写入位置)),
    // 窗口起点就是第 1 行。宿主重启、外部截短、文件删除后重建都走这里
    async restore({ fileSize, handle: given } = {}) {
      const version = resetVersion
      const upper = fileSize === undefined ? written : Math.min(fileSize, written)
      if (upper <= 0) {
        clearTo(upper)
        lineNo = 1
        return { startByte, endByte, line: lineNo }
      }
      const lower = Math.max(0, upper - capacityBytes)
      const buffer = await readSlice(currentFile, Math.max(0, lower - MAX_CODE_POINT_BYTES + 1), upper, given, null, fileSize)
      const keep = alignedStart(buffer.buffer, Math.min(buffer.buffer.length, lower - buffer.start))
      const cut = buffer.start + keep
      const first = cut === buffer.end ? cut : await lineStartOfFile(currentFile, cut, given)
      const line = await lineNumberOfFile(currentFile, first, given)
      // 同代截短后可能已经写回原长度，旧前缀不能再与新内容拼接。
      if (version !== resetVersion) return { startByte, endByte, line: lineNo }
      // 文件回读期间仍可收到实时输出，保留已经追加的后缀。
      const suffix = endByte > upper ? slice(upper, endByte) : null
      if (suffix && (suffix.length < endByte - upper || buffer.end < upper)) return { startByte, endByte, line: lineNo }
      buffered = buffer.buffer.length - keep
      chunks = buffered === 0 ? [] : [compact(buffer.buffer.subarray(keep))]
      startByte = first
      replayStart = cut
      endByte = buffer.end
      lineNo = line
      if (suffix) {
        chunks.push(suffix)
        buffered += suffix.length
        endByte += suffix.length
        evict()
      }
      return { startByte, endByte, line: lineNo, shorter: buffer.end < upper }
    },

    // 追加一段成功写入的字节。byteStart 必须等于窗口末端:它是 DSH 顺序写出的下一段
    push(byteStart, buffer) {
      if (buffer.length === 0) return
      if (byteStart !== endByte) {
        // 对不上就丢弃整段并重建到这个位置:宁可少一段旧内容,也不留错位的窗口
        clearTo(byteStart)
      }
      chunks.push(compact(buffer))
      buffered += buffer.length
      endByte = byteStart + buffer.length
      positionKnown = true
      written = Math.max(written, endByte)
      evict()
    },

    // 写失败的空洞推进写入位置:文件里多出一段零字节、没有对应的帧,窗口从空洞之后重新起算
    advance(byteEnd) {
      let nextLine = lineNo
      for (const chunk of chunks) for (const byte of chunk) if (byte === 0x0a) nextLine++
      clearTo(Math.max(written, byteEnd))
      lineNo = nextLine
    },

    // 写失败进行中被外部截短:写入位置重置到新文件末尾,窗口一并跟过去
    resetPosition: clearTo,

    // 从内存窗口里取 [from, to) 的一段;窗口淘汰过的部分由调用方改读文件
    slice,
  }

  function slice(from, to) {
    const bufferStart = endByte - buffered
    const sliceStart = Math.max(from, bufferStart)
    const sliceEnd = Math.min(to, endByte)
    if (sliceEnd <= sliceStart) return Buffer.alloc(0)
    const result = Buffer.allocUnsafe(sliceEnd - sliceStart)
    let copied = 0
    let skip = sliceStart - bufferStart
    for (const chunk of chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length
        continue
      }
      copied += chunk.copy(result, copied, skip)
      skip = 0
      if (copied === result.length) break
    }
    return result.subarray(0, copied)
  }
}

// 文件里 byte 所在行的行号:从文件头数 \n
async function lineNumberOfFile(file, byte, given) {
  if (byte <= 0) return 1
  const handle = given ?? (await open(file, 'r'))
  try {
    const chunk = Buffer.alloc(SCAN_CHUNK)
    let offset = 0
    let count = 0
    while (offset < byte) {
      const want = Math.min(chunk.length, byte - offset)
      const { bytesRead } = await handle.read(chunk, 0, want, offset)
      if (bytesRead <= 0) break
      for (let i = 0; i < bytesRead; i += 1) if (chunk[i] === 0x0a) count += 1
      offset += bytesRead
    }
    return count + 1
  } finally {
    if (given === undefined) await handle.close()
  }
}

/**
 * 读回 [from, to) 的字节:优先取内存窗口,窗口里没有的部分(被淘汰或被重建清了)读文件。
 * 只返回从 from 开始的连续字节，不能用内存后缀冒充缺失的文件前缀。
 */
export async function readWindowBytes(window, from, to, openReader) {
  if (to <= from) return Buffer.alloc(0)
  const middle = to > window.range().endByte ? to : Math.min(to, Math.max(from, window.bufferStart()))
  const inMemory = window.slice(middle, to)
  if (middle === from) return inMemory
  const identity = window.identity()
  if (identity === null && !openReader) return Buffer.alloc(0)
  const runSeq = window.runSeq()
  // 临时文件的归属还包括创建时间，不能仅凭文件索引按路径重开。
  const opened = await openReader?.()
  if (opened?.ok === false) return Buffer.alloc(0)
  const disk = await readSlice(window.file(), from, middle, opened?.handle, identity)
    .catch(() => null).finally(() => opened?.handle.close())
  if (disk === null || window.runSeq() !== runSeq || window.identity() !== identity) return Buffer.alloc(0)
  if (disk.end !== middle || inMemory.length === 0) return disk.buffer
  return Buffer.concat([disk.buffer, inMemory])
}

export const __internal = { readSlice, lineStartOfFile }
