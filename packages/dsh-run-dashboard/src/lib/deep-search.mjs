// 深搜:服务端四个调用(发起 / 翻页 / 上下文 / 释放)。第 7 节「深度搜索」与第 12 节
// log/search-rejected 的唯一落地点在这里,路由只做转发。
//
// 快照冻结三样东西:发起那一刻的 runSeq、文件长度 fileBytes、窗口内每一行的行首字节。
// 不复制文件内容:DSH 对日志只有追加与整体清空两种写法,之后按偏移读到的前缀不会变。
// fileBytes 取 min(物理文件长度, DSH 写入位置):写入位置之后的外部追加不是日志,
// 不进 totalBytes、不进命中、不进上下文。
//
// 三个彼此独立的限制,各按各的口径判,谁也不冒充谁:
//   1. 保留窗口(内存上限决定):窗口起点之前的行搜不到;窗口起点落在某行中间时这一行整行照样扫,
//      行号与行首字节仍是文件内的真实值(行号按整份文件里的换行符计)。
//   2. 单页字节预算(256 KiB):一行去掉行尾换行符之后超过预算,保留靠近行首的一段,
//      切口回退到码点边界。只有它能让 inTruncatedTail 为真。
//   3. DSH 写入位置:文件比它长时多出来的字节不属于这次搜索。
//
// 内存有界:快照只存行首偏移、每条命中的行下标与截短标记、命中行的摘要;
// 没有命中的行不存内容,不因日志写的字节多而拒绝简单的长行。
//
// 快照表保留失效条目的 key:失效只把条目标成 dead,键留着,翻页与上下文才分得开
// 「记录还在而快照没了」(log/invalid-cursor)与「记录没了」(run/not-found)。
//
// 每个调用的判定顺序固定,命中即停:
//   参数名与类型 → store/corrupted → 记录不存在 → 记录没通过清空点 →
//   请求内容不合法 → 快照不存在或失效 → 读文件失败

import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { alignToCodePoint } from './frame-buffer.mjs'

import {
  SUMMARY_CHARS,
  compilePattern,
  findHits,
  plainPointsBefore,
  stripAnsi,
  stripAnsiWithMap,
  summaryOf,
  utf8BytesOfText,
  utf8MarksOf,
} from '../search-match.mjs'

// 匹配口径(剥 ANSI、编译模式、枚举命中)住在 ../search-match.mjs:那一份不碰 node: 也不碰 Buffer,
// 浏览器与服务端共用同一份实现。这里按原来的测试面把它们再导出一次
export { SUMMARY_CHARS, compilePattern, findHits, stripAnsi, stripAnsiWithMap, summaryOf, utf8BytesOfText, utf8MarksOf }

// 可翻范围:扫描到第 1001 条即停止,最多翻到第 1000 条
export const TRUNCATED_AT = 1000
export const SEARCH_PAGE_SIZE = 100
// 上下文窗口:命中行前后各至多这么多行,固定值不是选项
export const CONTEXT_RADIUS = 20
// 同一面板最多持有的快照数
export const MAX_SNAPSHOTS_PER_PANEL = 4
// 单页字节预算:一行自己超过它就截短,见第 12 节「单页字节预算」
export const PAGE_BYTE_BUDGET = 256 * 1024
// 每条命中的内存估算:行下标与截短标记
const HIT_ESTIMATE = 8
// 摘要的估算开销:与字符数无关的部分,另按每个字符两字节算
const SUMMARY_OVERHEAD = 48
const SUMMARY_CHAR_ESTIMATE = 2
// 顺序扫描的块大小
const SCAN_CHUNK = 64 * 1024
// JS 正则必须拿到整行。暂存设独立上限，防止回溯行首越过保留窗口后无限增长。
export const MAX_MATCH_LINE_BYTES = 32 * 1024 * 1024
// 行首偏移槽的字节宽度。偏移按安全整数存(Float64),不套 Int32
const OFFSET_SLOT = Float64Array.BYTES_PER_ELEMENT
// 失效快照的偏移表:卸下大表之后留这一份,比空数组少一次分配
const EMPTY_OFFSETS = new Float64Array(0)
// 面板连接标识的缺省值:没有连接身份的面板共用这一个桶
export const DEFAULT_PANEL = ''

const LF = 0x0a
const CR = 0x0d
const REPLACEMENT = '\ufffd'
// UTF-8 里一个码点最多占几个字节
const MAX_CODE_POINT_BYTES = 4
const MIN_POSITIVE = 1
const REPLACEMENT_BYTES = Buffer.byteLength(REPLACEMENT)

// 读文件失败的对外原因(第 12 节 log/unreadable 的三种取值)
const UNREADABLE_REASONS = Object.freeze({ ENOENT: 'file-missing', EACCES: 'permission-denied', EPERM: 'permission-denied' })
const unreadableReasonOf = (error) => UNREADABLE_REASONS[error?.code] ?? 'file-missing'
const unreadable = (reason = 'file-missing') => failure('log/unreadable', { reason })

// 记录没了怎么报:用户清理过的给 log/deleted(日志随记录一起删了),
// 因排队取消、准备中断被删除的从来就没有可搜的内容,给 run/not-found
const goneResult = (runId, deleted) =>
  deleted === true ? failure('log/deleted', { runId }) : failure('run/not-found', { runId })

// 在途发起被判过期时怎么报:先判记录在不在,记录还在才按游标失效说(L660)
const staleResult = (record, lookup, deletedOf) => {
  const current = lookup(record.runId)
  if (current === null) return goneResult(record.runId, deletedOf(record.runId))
  return invalidCursor({ runSeq: current.runSeq })
}

// 失败结果自己是 { ok:false, ... }:展开顺序要保证 code 不被 extra 里的键盖掉
const failure = (code, extra = {}) => ({ ...extra, ok: false, code })
const invalidArgument = (parameter) => failure('log/invalid-argument', { parameter })

/**
 * 四步判定的第 0 步:参数名与类型。
 * 请求里出现不在表里的键时,深搜按 log/invalid-argument 报出那个键名(L660,不是 Agent 面的 internal)。
 */
const unknownKeyOf = (args, allowed) => {
  const extra = Object.keys(args ?? {}).find((key) => allowed.includes(key) === false)
  return extra ?? null
}

// 四个动作各自接受的键:表外的键按 log/invalid-argument 报出键名
const START_KEYS = Object.freeze(['runId', 'pattern', 'caseSensitive', 'wholeWord', 'regex', 'panelId'])
const PAGE_KEYS = Object.freeze(['snapshotId', 'page', 'panelId'])
const CONTEXT_KEYS = Object.freeze(['snapshotId', 'matchIndex', 'panelId'])
const RELEASE_KEYS = Object.freeze(['snapshotId', 'panelId'])
const searchRejected = (reason) => failure('log/search-rejected', { reason })
const corrupted = () => failure('store/corrupted', { store: 'runs' })
const invalidCursor = (extra = {}) => failure('log/invalid-cursor', extra)

const isPositiveInteger = (value) => Number.isInteger(value) && value >= MIN_POSITIVE
const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0
const nonNegative = (value) => (isNonNegativeInteger(value) ? value : 0)

/** 字节偏移对到字符边界:落在多字节字符中间时顺延到它之后。 */
export function alignByteToChar(text, byte) {
  if (byte <= 0) return 0
  let offset = 0
  for (const char of text) {
    if (offset >= byte) return offset
    offset += Buffer.byteLength(char, 'utf8')
  }
  return offset
}

export { alignToCodePoint }

// ---- 解码:逐非法字节一个替换字符,原字节数与解码后的预算分开计 ----

// 首字节按 RFC 3629 要求的完整序列长度;不是合法首字节时给 0
const expectedLengthOf = (lead) => {
  if (lead < 0x80) return 1
  if (lead >= 0xc2 && lead <= 0xdf) return 2
  if (lead >= 0xe0 && lead <= 0xef) return 3
  if (lead >= 0xf0 && lead <= 0xf4) return 4
  return 0
}

// 不完整的合法前缀:替换符个数取它按 RFC 3629 能开始的最短序列长度减一
const REPLACEMENTS_BY_VALID_LEAD = Object.freeze({ 0xe0: 2, 0xed: 2, 0xf0: 3, 0xf4: 3 })

// 上下文只解码能显示的前缀;合法 UTF-8 的原字节数就是显示字节数,无需逐字符映射。
function decodeLine(buffer, budget = Infinity) {
  if (isUtf8(buffer)) {
    const shownBytes = alignToCodePoint(buffer, budget)
    return { text: buffer.toString('utf8', 0, shownBytes), shownBytes }
  }
  const chunks = []
  const chars = []
  let used = 0
  let at = 0
  while (at < buffer.length) {
    if (chars.length >= SCAN_CHUNK) {
      chunks.push(chars.join(''))
      chars.length = 0
    }
    const lead = buffer[at]
    const size = expectedLengthOf(lead)
    if (size === 1 || (size > 0 && at + size <= buffer.length && isUtf8(buffer.subarray(at, at + size)))) {
      if (used + size > budget) break
      chars.push(size === 1 ? String.fromCharCode(lead) : buffer.toString('utf8', at, at + size))
      at += size
      used += size
      continue
    }
    // 沿用末尾不完整前缀的替换规则,每个保留的替换字符消耗一个源字节。
    const rest = buffer.length - at
    const run = rest < size ? Math.min(REPLACEMENTS_BY_VALID_LEAD[lead] ?? 1, rest) : 1
    const kept = Math.min(run, Math.floor((budget - used) / REPLACEMENT_BYTES))
    chars.push(REPLACEMENT.repeat(kept))
    at += kept
    used += kept * REPLACEMENT_BYTES
    if (kept < run) break
  }
  chunks.push(chars.join(''))
  return { text: chunks.join(''), shownBytes: at }
}

/**
 * 深搜服务。依赖:
 *   lookup(runId)       返回运行记录,没有就是 null
 *   corrupted()         全局运行记录是否损坏
 *   limitBytes()        当前的单实例日志内存上限(字节),只约束快照的行首偏移表
 *   windowOfResolved(record, consume)  在窗口解析的串行区内交付 { handle, resolved }，回调结束后关闭。
 *   deletedOf(runId)    这条记录是不是被用户清理掉的
 */
export function createDeepSearch({
  lookup,
  corrupted: isCorrupted,
  limitBytes,
  windowOfResolved,
  deletedOf = () => false,
  agent = null,
}) {
  const lineBytes = agent?.lineBytes ?? PAGE_BYTE_BUDGET
  /** @type {Map<string, object>} snapshotId → 条目,条目带 state: 'live' | 'dead' */
  const entries = new Map()
  // 被名额挤掉的快照:记下它属于哪条记录,后来的翻页才分得清「记录还在、快照没了」与「记录没了」
  /** @type {Map<string, { runId: string, runSeq: number }>} */
  const evicted = new Map()
  // 发起代号:面板 + 记录 → 最近一次的号与所属记录。在途的那次回来时号已被顶掉就丢弃自己的产物
  /** @type {Map<string, { runId: string, seq: number }>} */
  const tickets = new Map()
  // 使用序:「使用」只指发起、翻页、上下文三种调用,淘汰时取最小的那个
  let useClock = 0

  const panelKeyOf = (panelId) => (typeof panelId === 'string' ? panelId : DEFAULT_PANEL)
  // 发起代号的键:面板与记录之间用一个不会出现在 runId 里的分隔符
  const ticketKeyOf = (panel, runId) => `${panel}\u0000${runId}`
  const liveOf = (panel) => [...entries.values()].filter((entry) => entry.state === 'live' && entry.panel === panel)
  const nextUse = () => {
    useClock += MIN_POSITIVE
    return useClock
  }

  // 内部标记「这个快照已经不可用」;对外一律是 log/invalid-cursor 带当前 runSeq,不另造 reason。
  // 失效快照进同一个有界历史表，不能让反复重搜永久保留旧记录。
  const retire = (entry, keepBounds = true) => {
    if (!entries.delete(entry.snapshotId)) return
    const gone = { runId: entry.runId, runSeq: entry.runSeq }
    if (keepBounds) {
      gone.playable = Math.min(entry.hits.length, TRUNCATED_AT)
      gone.panel = entry.panel
    }
    evicted.set(entry.snapshotId, gone)
    while (evicted.size > MAX_SNAPSHOTS_PER_PANEL ** 2) evicted.delete(evicted.keys().next().value)
    entry.state = 'dead'
    entry.offsets = EMPTY_OFFSETS
    entry.offsetCount = 0
    entry.offsetsBytes = 0
    entry.hits = []
    entry.summaries = new Map()
  }

  // 可翻的命中条数:失效(已冻结)与存活(现算)两种情形统一取这个。
  // 墓碑不是快照(它只记身份),没有可翻的东西
  const playableOf = (entry) => entry.playable ?? Math.min(entry.hits?.length ?? 0, TRUNCATED_AT)

  // 某条记录的快照失效。给了面板就只动这个面板名下的:名额与持有都按面板算,另一个面板手里的照常可用。
  // 不给面板时是「这条记录全部失效」(代次切换、日志被清空、记录被清理、调用方换选中对象)。
  // 同时把在途发起的代号顶掉:那次回来时发现自己已经过期,不会把快照复活
  const invalidateRun = (runId, panelId) => {
    const key = panelId === undefined ? undefined : panelKeyOf(panelId)
    let count = 0
    for (const entry of entries.values()) {
      if (entry.runId !== runId || entry.state !== 'live') continue
      if (key !== undefined && entry.panel !== key) continue
      retire(entry)
      count += 1
    }
    // 在途发起的票据一并作废:那次回来时手里那张票已经不在这张表上,按引用比对就过期了
    for (const [ticketKey, issued] of [...tickets.entries()]) {
      if (key !== undefined && ticketKey !== ticketKeyOf(key, runId)) continue
      if (issued.runId !== runId) continue
      tickets.delete(ticketKey)
    }
    return count
  }

  // 留一条坟:之后拿这个 snapshotId 来调用时知道「记录还在、快照没了」,报失效游标而不是记录不存在
  const bury = (entry) => retire(entry, false)

  // 面板连接断开:回收它名下的全部快照,让频繁刷新不会提前撞上名额上限。
  // 在途发起的代号一并作废:旧连接关掉之后才回来的那次发起不会复活任何东西
  const releasePanel = (panelId) => {
    const key = panelKeyOf(panelId)
    // 按分隔符切出面板那一半再比:面板名可能是另一个面板名的前缀,不能用前缀匹配
    for (const ticketKey of [...tickets.keys()]) {
      if (ticketKey.slice(0, ticketKey.indexOf('\u0000')) === key) tickets.delete(ticketKey)
    }
    let count = 0
    for (const entry of [...entries.values()]) {
      if (entry.panel !== key || entry.state !== 'live') continue
      bury(entry)
      count += 1
    }
    return count
  }

  // 面板各自持有名额；无断连事件的调用方共用同一组名额。
  const reserveSlot = (panel) => {
    const holding = agent ? [...entries.values()] : liveOf(panel)
    if (holding.length >= MAX_SNAPSHOTS_PER_PANEL) bury(holding.sort((a, b) => a.usedAt - b.usedAt)[0])
  }

  // 只信窗口服务在身份核验后交付的句柄。没交付时保留它的失败原因，不按路径重开。
  async function withHandle(record, run) {
    let handedOff = false
    const result = await windowOfResolved(record, async ({ handle, resolved }) => {
      handedOff = true
      if (resolved?.replaced) return invalidCursor({ runSeq: resolved.runSeq, oldRunSeq: resolved.oldRunSeq })
      if (!handle || resolved?.clean !== true) return unreadable(resolved?.detail)
      const size = await sizeOf(handle)
      if (size === null) return unreadable()
      const fileBytes = Math.min(size, nonNegative(resolved.writtenPos))
      return run(handle, {
        runSeq: resolved.runSeq,
        fileBytes,
        // 面板报告文件中原行长度，工具只看已写区间。两者都不计入随后追加的字节。
        lengthBound: agent ? fileBytes : size,
        startByte: Math.min(nonNegative(resolved.windowStartByte), fileBytes),
        identity: await identityOf(handle),
      })
    })
    if (handedOff || result?.ok === false) return result
    if (result?.cleared === false) return searchRejected('not-cleared')
    return unreadable(result?.detail)
  }

  // 文件身份:同一个 inode 就是同一个文件。dev/ino 在 Windows 上也由 libuv 给出
  const identityOf = async (handle) => {
    try {
      const info = await handle.stat({ bigint: true })
      return { dev: info.dev, ino: info.ino }
    } catch {
      return null
    }
  }

  // 两个身份是否指向同一个文件。任一侧拿不到身份时不做判断,交给后面的长度校验
  const sameFile = (left, right) => {
    if (left === null || right === null || left === undefined || right === undefined) return true
    return left.dev === right.dev && left.ino === right.ino
  }

  // 读一个字节区间。读不满就是读不出来:上界之内的字节必须都在
  async function readExact(handle, start, end) {
    const length = Math.max(0, end - start)
    if (length === 0) return { ok: true, buffer: Buffer.alloc(0) }
    const buffer = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    return { ok: filled === length, buffer: buffer.subarray(0, filled) }
  }

  // 按 offset 读一块;读不满返回 null
  async function readChunk(handle, offset, length) {
    const read = await readExact(handle, offset, offset + length)
    return read.ok ? read.buffer : null
  }

  // 校验包含行号依据的整个冻结前缀。上下文只从参与校验的块截取，不能另读一次文件。
  async function verifyContent(handle, entry, sections) {
    const hash = createHash('sha256')
    let cursor = 0
    let index = 0
    while (cursor < entry.windowEnd) {
      const chunk = await readChunk(handle, cursor, Math.min(SCAN_CHUNK, entry.windowEnd - cursor))
      if (entry.state !== 'live') return staleResult(entry.record, lookup, deletedOf)
      if (chunk === null) return unreadable()
      hash.update(chunk)
      while (index < sections.length && sections[index].originalStart < cursor + chunk.length) {
        const section = sections[index]
        collectSection(section, chunk, cursor)
        if (section.end > cursor + chunk.length) break
        index++
      }
      cursor += chunk.length
    }
    if (hash.digest('hex') !== entry.contentHash) {
      retire(entry)
      return invalidCursor({ runSeq: entry.runSeq })
    }
    return null
  }

  /** byte 所在行的行首:向前找最近的换行符。byte 为 0 时就是它自己。 */
  async function lineStartOf(handle, byte) {
    if (!Number.isInteger(byte) || byte <= 0) return 0
    let cursor = byte
    while (cursor > 0) {
      const size = Math.min(cursor, SCAN_CHUNK)
      const from = cursor - size
      const chunk = await readChunk(handle, from, size)
      if (chunk === null) return null
      const newline = chunk.lastIndexOf(LF)
      if (newline >= 0) return from + newline + MIN_POSITIVE
      cursor = from
    }
    return 0
  }

  /** 按块统计窗口之前的换行，并把已读前缀计入快照摘要。 */
  async function readPrefix(handle, to, hash, runSeq) {
    let cursor = 0
    let lines = 0
    while (cursor < to) {
      const size = Math.min(SCAN_CHUNK, to - cursor)
      const chunk = await readChunk(handle, cursor, size)
      if (chunk === null) return unreadable()
      // 反向定位后可能被原位改写；计数时必须仍在真实行首结束。
      if (cursor + size === to && chunk.at(-1) !== LF) return invalidCursor({ runSeq })
      hash.update(chunk)
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] === LF) lines += MIN_POSITIVE
      }
      cursor += size
    }
    return { ok: true, preceding: lines }
  }

  // 每行只暂存可显示前缀和切口附近的码点；正文长度按真实行首计，包含窗口裁掉的部分。
  function contextSections(entry, first, last) {
    const sections = []
    for (let index = first; index <= last; index++) {
      const originalStart = entry.offsets[index]
      const start = Math.max(originalStart, entry.windowStart)
      const end = entry.offsets[index + 1] ?? entry.windowEnd
      sections.push({ originalStart, start, end, bodyEnd: originalStart,
        bytes: Buffer.alloc(Math.min(end - start, lineBytes + MAX_CODE_POINT_BYTES)) })
    }
    return sections
  }

  function collectSection(section, chunk, cursor) {
    const from = Math.max(0, section.originalStart - cursor)
    const to = Math.min(chunk.length, section.end - cursor)
    const body = contentOf(chunk.subarray(from, chunk[to - 1] === LF ? to - 1 : to))
    // 连续回车可能跨块；只有后面出现正文，之前的回车才算行内字符。
    if (body.length) section.bodyEnd = cursor + from + body.length
    const visible = Math.max(section.start, cursor)
    if (visible < cursor + to && visible - section.start < section.bytes.length) {
      chunk.copy(section.bytes, visible - section.start, visible - cursor, to)
    }
  }

  // 分块量长，连续多个回车跨块时也不算入行尾正文。
  async function lineLengthOf(handle, start, size) {
    let cursor = start
    let bodyEnd = start
    while (cursor < size) {
      const chunk = await readChunk(handle, cursor, Math.min(SCAN_CHUNK, size - cursor))
      if (chunk === null) return null
      const newline = chunk.indexOf(LF)
      const body = contentOf(newline < 0 ? chunk : chunk.subarray(0, newline))
      if (body.length > 0) bodyEnd = cursor + body.length
      if (newline >= 0) break
      cursor += chunk.length
    }
    return bodyEnd - start
  }

  /**
   * 建快照并扫一遍:窗口与上界在拿到句柄那一刻定死,此后文件再长也不读。
   *
   * 整个扫描都在 resolve 的回调里跑,句柄不逸出:
   * 这样「按窗口算出的边界」与「按坐标读到的字节」必然属于同一个文件。
   */
  async function buildSnapshot(record, { panel, limit, matcher }) {
    return withHandle(record, async (handle, opened) => {
      try {
        const entry = emptyEntry(record, { panel, fileBytes: opened.fileBytes, limit, identity: opened.identity })
        entry.runSeq = opened.runSeq
        // 窗口为空(起点不小于上界):窗口里没有任何行,不读内容、不建表,直接给零命中
        if (opened.startByte >= opened.fileBytes) return { ok: true, entry }
        // 窗口起点(可能落在行中间)的真实行首:窗口起点之前开始的这一行整行仍要扫。
        // 起点恰在行首(少数情况:窗口起点被退到了行首)时不需要这一行
        const baseByte = opened.startByte === 0 ? 0 : await lineStartOf(handle, opened.startByte)
        if (baseByte === null) return unreadable()
        const hash = createHash('sha256')
        const prefix = await readPrefix(handle, baseByte, hash, entry.runSeq)
        if (!prefix.ok) return prefix
        Object.assign(entry, {
          windowStart: opened.startByte,
          baseByte,
          // 窗口起点之前那些行的行数:行号 = 表内下标 + preceding + 1
          preceding: prefix.preceding,
        })
        const scanned = await scanLines(handle, entry, matcher, hash)
        if (scanned.ok === false) return scanned
        // 面板还报告写入边界截去的末行长度；只冻结长度，不将界外内容交给匹配或上下文。
        if (entry.hits.length && !scanned.endsWithLF && entry.windowEnd < opened.lengthBound) {
          const tail = await lineLengthOf(handle, entry.windowEnd, opened.lengthBound)
          if (tail === null) return unreadable()
          if (tail > 0) entry.lastBodyEnd = entry.windowEnd + tail
        }
        entry.offsets = entry.offsets.slice(0, entry.offsetCount)
        entry.truncated = scanned.truncated
        // 常驻的只有行首表、命中与摘要;行的字节只是扫描时的临时占用,不按日志字节数拒绝
        const estimated =
          entry.offsets.length * OFFSET_SLOT +
          entry.hits.length * HIT_ESTIMATE +
          [...entry.summaries.values()].reduce((total, summary) => total + SUMMARY_OVERHEAD + summary.length * SUMMARY_CHAR_ESTIMATE, 0)
        if (estimated > limit) return searchRejected('snapshot-limit')
        return { ok: true, entry }
      } catch (error) {
        return unreadable(unreadableReasonOf(error))
      }
    })
  }

  // 句柄的物理长度;读不到给 null
  const sizeOf = async (handle) => {
    try {
      return (await handle.stat()).size
    } catch {
      return null
    }
  }

  /**
   * 快照的常驻形态。窗口为空时直接用这一份:没有行首表、没有命中,也就没有要读的内容。
   * limit 留在条目上:建表过程中按它判扩容峰值,而不是建完再说。
   */
  const emptyEntry = (record, { panel, fileBytes, limit, identity }) => ({
    state: 'live',
    snapshotId: randomUUID(),
    panel,
    runId: record.runId,
    record,
    runSeq: record.runSeq,
    fileBytes,
    // 发起那一刻这个文件是谁:同长度 rename 轮转后同路径会换成另一个文件,
    // 按名字重新打开拿到的可能已经不是它,靠这个身份比对挡住
    identity,
    windowEnd: fileBytes,
    windowStart: fileBytes,
    baseByte: fileBytes,
    preceding: 0,
    limit,
    // 行首偏移表:扫到哪一行就填到哪一行,表内下标即行序。偏移用 Float64,字节偏移是安全整数
    offsets: new Float64Array(MIN_POSITIVE),
    offsetCount: 0,
    hits: [],
    summaries: new Map(),
    truncated: false,
    usedAt: nextUse(),
  })

  /**
   * 扫窗口里的每一行,命中记进快照,数到第 TRUNCATED_AT + 1 条为止。
   * 逐行读文件是每行一次异步读,太慢:按块把字节读进来就地切行,行内字节与逐行读完全一致。
   * 行首偏移表在切行的同时填:表内下标即行序。
   */
  async function scanLines(handle, entry, matcher, contentHash) {
    // 窗口起点落在行中间时,表里第一格是这一行在窗口起点之前的行首;起点恰在行首时它才是第一行
    entry.offsetCount = 0
    let from = entry.baseByte
    // 跨块只留分片，收齐一行再合并；不逐块复制已有前缀。
    const parts = []
    let lineSize = 0
    let atLineStart = true
    // 命中的扫描停下之后,剩下只补行首:上下文要按发起那一刻的整个窗口来取
    let offsetsOnly = false
    while (from < entry.windowEnd) {
      const want = Math.min(SCAN_CHUNK, entry.windowEnd - from)
      const chunk = await readChunk(handle, from, want)
      if (chunk === null) return unreadable()
      contentHash.update(chunk)
      let start = 0
      while (start < chunk.length) {
        if (atLineStart && !recordOffset(entry, from + start)) return searchRejected('snapshot-limit')
        const newline = chunk.indexOf(LF, start)
        // 定位后新增的换行会把已淘汰的行误纳入窗口。
        if (newline >= 0 && from + newline < entry.windowStart) return invalidCursor({ runSeq: entry.runSeq })
        const end = newline < 0 ? chunk.length : newline
        atLineStart = newline >= 0
        if (!offsetsOnly) {
          const part = chunk.subarray(start, end)
          lineSize += part.length
          if (lineSize > MAX_MATCH_LINE_BYTES) return searchRejected('snapshot-limit')
          if (!atLineStart && from + end < entry.windowEnd) {
            parts.push(part)
          } else {
            const bytes = parts.length === 0 ? part : Buffer.concat([...parts, part], lineSize)
            parts.length = 0
            lineSize = 0
            offsetsOnly = scanOne(entry, entry.offsetCount - MIN_POSITIVE, contentOf(bytes), matcher)
          }
        }
        start = end + MIN_POSITIVE
      }
      from += chunk.length
    }
    entry.contentHash = contentHash.digest('hex')
    return { ok: true, truncated: offsetsOnly, endsWithLF: atLineStart }
  }

  // 页面只返回行首字节，不需要行内字节表。截短判定只需把码点下标与可见前缀比较。
  function scanOne(entry, index, bytes, matcher) {
    // 首行的上下文从保留窗口开始，但匹配从真实行首开始。两者共用同一个合法切点。
    const first = entry.offsets[index]
    const skipped = alignToCodePoint(bytes, Math.max(0, entry.windowStart - first))
    if (index === 0) entry.windowStart = first + skipped
    const { text: raw } = decodeLine(bytes)
    const text = stripAnsi(raw)
    if (text.length === 0) return false
    const want = TRUNCATED_AT + MIN_POSITIVE - entry.hits.length
    const hits = findHits(text, matcher, undefined, want)
    if (hits.length === 0) return false
    // 面板按行展示摘要；工具需要区分同一长行中的多个位置。
    if (agent) agent.summarizeHits(text, hits, entry.summaries, entry.hits.length)
    else entry.summaries.set(index, summaryOf(raw))
    const kept = budgetEndOf(bytes, skipped, raw, text, lineBytes)
    for (const hit of hits) {
      entry.hits.push({ line: index, inTruncatedTail: hit.end > kept, ...(agent && { column: hit.start + 1 }) })
    }
    return hits.length === want
  }

  // 行首偏移表按实际行数增量建:每登记一格先算「扩容到这一格之后的峰值占用」,
  // 超了就给 snapshot-limit。不能按日志字节数预判——一行 5 MiB 只占一格。
  // 偏移用 Float64 存:JavaScript 的字节偏移是安全整数,不套 Int32
  function recordOffset(entry, offset) {
    const needed = entry.offsetCount + MIN_POSITIVE
    // 扩容峰值 = 旧表 + 新表同时在场那一瞬;两倍扩容,只在这一格跨过容量时计一次
    if (needed > entry.offsets.length) {
      const grown = Math.max(entry.offsets.length * 2, needed)
      const peak = (entry.offsets.length + grown) * OFFSET_SLOT + entry.hits.length * HIT_ESTIMATE
      if (peak > entry.limit) return false
      const next = new Float64Array(grown)
      next.set(entry.offsets.subarray(0, entry.offsetCount))
      entry.offsets = next
    }
    entry.offsets[entry.offsetCount] = offset
    entry.offsetCount = needed
    return true
  }

  const itemsOf = (entry, from, limit) => entry.hits.slice(from, Math.min(from + limit, TRUNCATED_AT)).map((hit, offset) => ({
    index: from + offset + MIN_POSITIVE,
    line: hit.line + entry.preceding + MIN_POSITIVE,
    byte: entry.offsets[hit.line],
    ...(agent && { column: hit.column }),
    summary: entry.summaries.get(agent ? from + offset : hit.line),
    inTruncatedTail: hit.inTruncatedTail,
  }))

  const pageOf = (entry, pageIndex) => {
    const from = (pageIndex - MIN_POSITIVE) * SEARCH_PAGE_SIZE
    return {
      pageIndex,
      pageSize: SEARCH_PAGE_SIZE,
      items: itemsOf(entry, from, SEARCH_PAGE_SIZE),
      // 「下一页」有没有东西:可翻范围固定为第 1 到第 1000 条(L648),
      // 所以第 10 页之后一律置灰,哪怕扫描时已经数到了第 1001 条
      hasNext: pageIndex * SEARCH_PAGE_SIZE < playableOf(entry),
    }
  }

  /**
   * 发起。成功返回 snapshotId、runSeq、fileBytes、totalMatches、truncatedAt、page;
   * 零命中同样是成功:snapshotId 为 null,第 1 页为空结构,回显四个入参。
   */
  async function start(args) {
    const extra = unknownKeyOf(args, START_KEYS)
    if (extra !== null) return invalidArgument(extra)
    const { runId, pattern, caseSensitive, wholeWord, regex, panelId } = args
    // 第 0 步:参数名与类型。缺省的布尔项不替调用方猜
    if (typeof runId !== 'string') return invalidArgument('runId')
    if (typeof pattern !== 'string') return invalidArgument('pattern')
    if (typeof caseSensitive !== 'boolean') return invalidArgument('caseSensitive')
    if (typeof wholeWord !== 'boolean') return invalidArgument('wholeWord')
    if (typeof regex !== 'boolean') return invalidArgument('regex')
    if (isCorrupted()) return corrupted()
    const record = lookup(runId)
    // 记录已被用户清理:日志随记录一起删了,按 log/deleted 报,而不是当成从未存在过
    if (record === null) {
      if (deletedOf(runId) === true) return failure('log/deleted', { runId })
      // 因排队取消、准备中断被删除的从来就没有可搜的内容,按记录不存在报
      return failure('run/not-found', { runId })
    }
    if (record.cleared !== true) return searchRejected('not-cleared')
    // 请求内容不合法:模式先判,快照内存后判
    const compiled = compilePattern({ pattern, caseSensitive, wholeWord, regex })
    if (compiled.ok === false) return searchRejected('bad-pattern')

    const panel = panelKeyOf(panelId)
    // 同一面板对同一记录再次发起:先释放它原来的快照
    invalidateRun(runId, panel)
    // 共用名额只在发布时回收，避免零命中或失败时挤掉其他会话的快照。
    if (!agent) reserveSlot(panel)
    // 发起票据:同一面板同一记录并发发起时只有最新的那次生效。
    // 票据是唯一对象身份,不是可复用的序号:释放、换代、记录删除之后同面板重搜会拿到一张新票据,
    // 旧任务回来时按引用比对必然不等,不会因为号被重置成同一个值而误认(ABA)
    const ticketKey = ticketKeyOf(panel, runId)
    const ticket = { runId }
    tickets.set(ticketKey, ticket)

    let built
    let currentTicket
    try {
      built = await buildSnapshot(record, { panel, limit: limitBytes(), matcher: compiled })
    } finally {
      currentTicket = tickets.get(ticketKey) === ticket
      if (currentTicket) tickets.delete(ticketKey)
    }
    if (built.ok === false) return built
    const { entry } = built
    // 收下之前再确认一次自己还是最新的那一次发起:在途期间又发起过、或这条记录换了一代,这次产物一律不收。
    // 过期时先按 L660 判记录在不在:记录没了就报没了(清理 log/deleted、取消 run/not-found),
    // 记录还在才报游标失效。上一次发起建出的快照在这一刻一并卸下,保证同一面板同一记录只留一个活快照
    if (!currentTicket) return staleResult(record, lookup, deletedOf)
    const current = lookup(runId)
    if (current === null) return goneResult(runId, deletedOf(runId))
    if (current.runSeq !== record.runSeq) return invalidCursor({ runSeq: current.runSeq })
    invalidateRun(runId, panel)
    if (entry.hits.length === 0) {
      // 零命中不建快照:没有可翻页的东西,不必占名额
      return {
        ok: true,
        snapshotId: null,
        runSeq: entry.runSeq,
        fileBytes: entry.fileBytes,
        windowStart: entry.preceding + 1,
        totalMatches: 0,
        truncatedAt: TRUNCATED_AT,
        pattern,
        caseSensitive,
        wholeWord,
        regex,
        page: pageOf(entry, MIN_POSITIVE),
      }
    }
    // 建表可能与同面板其他记录并发，发布前再同步核对一次名额。
    reserveSlot(panel)
    entries.set(entry.snapshotId, entry)
    return {
      ok: true,
      snapshotId: entry.snapshotId,
      runSeq: entry.runSeq,
      fileBytes: entry.fileBytes,
      windowStart: entry.preceding + 1,
      totalMatches: entry.truncated ? null : entry.hits.length,
      truncatedAt: TRUNCATED_AT,
      page: pageOf(entry, MIN_POSITIVE),
    }
  }

  /**
   * 翻页与上下文共用的前置判定(第 0 步之后的部分):
   * store/corrupted → 记录不存在 → 没过清空点 → 快照不存在或已失效 → 读文件失败。
   * 返回 { ok:true, entry, handle } 或失败。
   */
  /**
   * 只查 L660 里排在越界之前的那几步:全局损坏 → 记录存在 → 未清空点 → 快照自身状态 → 归属。
   * 同步返回,不读文件;通过就给出快照,交由调用方判越界,再走 resolveSnapshot 认失效。
   */
  function probeSnapshot(snapshotId, panelId) {
    if (isCorrupted()) return corrupted()
    const entry = entries.get(snapshotId)
    if (entry === undefined) {
      const gone = evicted.get(snapshotId)
      // 从没登记过的 token 与已被卸下的 token 一样,都是「游标失效」而不是「记录没了」(L657–660)。
      // 这类调用连记录都没问到,给不出 runSeq
      if (gone === undefined) return invalidCursor({})
      // 墓碑只留身份:记录层过关就算「快照已失效」,没有可翻的东西
      const probed = probeRecord(gone.runId)
      if (probed.ok === false) return probed
      const current = lookup(gone.runId).runSeq
      if (gone.playable !== undefined && gone.runSeq === current && gone.panel === panelKeyOf(panelId)) {
        return { ok: true, entry: gone }
      }
      return { ok: true, entry: null, stale: current }
    }
    const record = lookup(entry.runId)
    const probed = probeRecord(entry.runId)
    if (probed.ok === false) return probed
    // 代次切换:记录还在但已经换了一代,这一代的快照不可能是它的。既然已判定不再可用就立刻卸下大表
    if (record.runSeq !== entry.runSeq) {
      retire(entry)
      return { ok: true, entry, stale: record.runSeq }
    }
    // 归属属于身份层,与 start/release 同一套:别的面板(含缺省桶)手里的快照不认
    if (entry.panel !== panelKeyOf(panelId)) return invalidCursor({ runSeq: record.runSeq })
    return { ok: true, entry }
  }

  // 记录这一层:没了报没了(清理/取消分两种),没通过清空点报 not-cleared
  function probeRecord(runId) {
    const record = lookup(runId)
    if (record === null) return goneResult(runId, deletedOf(runId))
    if (record.cleared !== true) return searchRejected('not-cleared')
    return { ok: true }
  }
  /**
   * 认快照并读它。
   *
   * 在同一窗口句柄上核验全部字节，按需截取上下文。核验后同步投影，不再读取文件。
   */
  async function resolveSnapshot(snapshotId, panelId, use, range) {
    if (isCorrupted()) return corrupted()
    const entry = entries.get(snapshotId)
    if (entry === undefined) {
      const gone = evicted.get(snapshotId)
      // 从没登记过的 token 是游标失效,不是记录没了
      if (gone === undefined) return invalidCursor({})
      const probed = probeRecord(gone.runId)
      if (probed.ok === false) return probed
      // 记录还在、快照没了:失效游标让调用方重新发起,不当成记录不存在
      return invalidCursor({ runSeq: lookup(gone.runId).runSeq })
    }
    const record = lookup(entry.runId)
    const probed = probeRecord(entry.runId)
    if (probed.ok === false) {
      // 记录没了也没有可回收的东西了
      if (record === null) retire(entry)
      return probed
    }
    if (entry.state !== 'live') return invalidCursor({ runSeq: record.runSeq })
    if (record.runSeq !== entry.runSeq) {
      // 代次切换:该记录的全部快照同时失效
      invalidateRun(entry.runId)
      return invalidCursor({ runSeq: record.runSeq })
    }
    // 归属校验与 start/release 同一套:面板标识一律过 panelKeyOf,缺省归默认桶。
    // 别的面板(含缺省桶)手里的快照不认,不能让无面板调用读到 p1 的快照
    if (entry.panel !== panelKeyOf(panelId)) return invalidCursor({ runSeq: record.runSeq })
    // 前缀这几步是同步的,到这里才第一次 await。此后再有人释放/顶掉这个快照,下面在回调里复查
    return withHandle(entry.record, async (handle, resolved) => {
      if (resolved.runSeq !== entry.runSeq) {
        retire(entry)
        return invalidCursor({ runSeq: resolved.runSeq })
      }
      try {
        // 拿到句柄之后,快照可能已经被并发释放/顶掉。用句柄前把活状态复查一次
        if (entries.get(snapshotId) !== entry || entry.state !== 'live') {
          return invalidCursor({ runSeq: lookup(entry.runId)?.runSeq ?? record.runSeq })
        }
        const { fileBytes, identity } = resolved
        // 同长度 rename 轮转:同路径上已是另一个文件,dev/ino 一对就露馅,不能拿旧坐标读它
        if (sameFile(identity, entry.identity) === false || fileBytes < entry.fileBytes) {
          retire(entry)
          return invalidCursor({ runSeq: record.runSeq })
        }
        const sections = range ? contextSections(entry, range.first, range.last) : []
        const failure = await verifyContent(handle, entry, sections)
        if (failure) return failure
        if (entries.get(snapshotId) !== entry) return staleResult(record, lookup, deletedOf)
        entry.usedAt = nextUse()
        return use(entry, sections)
      } catch (error) {
        if (entries.get(snapshotId) !== entry) return staleResult(record, lookup, deletedOf)
        return unreadable(unreadableReasonOf(error))
      }
    })
  }
  /**
   * 翻页。page 不是正整数归 log/invalid-argument,超出可翻范围才是 bad-page。
   * 校验文件后只使用已有的命中表与行首偏移，不重新匹配。
   *
   * 判序按 L660:参数 → 全局损坏/记录/未清空点 → 越界 → 快照失效 → 读文件。
   * 所以先要一个只查到「前置条件都通过」的阶段,再用页号判越界,最后才认失效。
   */
  async function page(args) {
    const extra = unknownKeyOf(args, PAGE_KEYS)
    if (extra !== null) return invalidArgument(extra)
    const { snapshotId, page: pageIndex, panelId } = args
    if (snapshotId === null || typeof snapshotId !== 'string') return invalidArgument('snapshotId')
    if (!isPositiveInteger(pageIndex)) return invalidArgument('page')
    const probed = probeSnapshot(snapshotId, panelId)
    if (probed.ok === false) return probed
    const { entry } = probed
    // 墓碑没有可翻的东西,记录层一过关就是失效,不存在越界问题
    if (entry === null || probed.stale !== undefined) {
      if (pageIndex > TRUNCATED_AT / SEARCH_PAGE_SIZE) return searchRejected('bad-page')
      return invalidCursor({ runSeq: probed.stale })
    }
    // 可翻范围固定为第 1 到第 1000 条(L648)。页码越界与命中数越界都在这一步
    if (pageIndex > TRUNCATED_AT / SEARCH_PAGE_SIZE) return searchRejected('bad-page')
    if ((pageIndex - MIN_POSITIVE) * SEARCH_PAGE_SIZE >= playableOf(entry)) return searchRejected('bad-page')
    // 翻页的字节来自快照,但「文件还在、还是同一个文件、没被截短」仍要成立:
    // 否则翻到的行坐标已经指向不存在的内容。这一层与开上下文同一套
    return resolveSnapshot(snapshotId, panelId, current => ({ ok: true, page: pageOf(current, pageIndex) }))
  }

  /**
   * 上下文:命中行前后各至多 20 行,取自快照的行首偏移,按发起那一刻的字节读。
   * truncated 的元素比 log 的三字段多一个 lineIndex(该行在 lines 里的下标)。
   *
   * 判序同 page:参数 → 全局损坏/记录/未清空点 → 越界 → 快照失效 → 读文件。
   */
  async function context(args, { radius = CONTEXT_RADIUS } = {}) {
    const extra = unknownKeyOf(args, CONTEXT_KEYS)
    if (extra !== null) return invalidArgument(extra)
    const { snapshotId, matchIndex, panelId } = args
    if (snapshotId === null || typeof snapshotId !== 'string') return invalidArgument('snapshotId')
    if (!isPositiveInteger(matchIndex)) return invalidArgument('matchIndex')
    const probed = probeSnapshot(snapshotId, panelId)
    if (probed.ok === false) return probed
    const { entry } = probed
    // 墓碑没有可开上下文的东西,记录层一过关就是失效
    if (entry === null || probed.stale !== undefined) {
      if (matchIndex > TRUNCATED_AT) return searchRejected('bad-match-index')
      return invalidCursor({ runSeq: probed.stale })
    }
    // 命中序号只有前 1000 条可开上下文(L648)。序号越界与命中数越界都在这一步
    if (matchIndex > TRUNCATED_AT) return searchRejected('bad-match-index')
    if (matchIndex > playableOf(entry)) return searchRejected('bad-match-index')
    // 被回收的条目只保留越界判定需要的命中数，不能再访问命中表。
    if (entry.state !== 'live') return invalidCursor({ runSeq: entry.runSeq })
    const hit = entry.hits[matchIndex - MIN_POSITIVE]
    const first = Math.max(0, hit.line - radius)
    const last = Math.min(entry.offsetCount - MIN_POSITIVE, hit.line + radius)
    return resolveSnapshot(snapshotId, panelId, (current, sections) => {
      const lines = []
      const truncated = []
      for (const { originalStart, start, end, bodyEnd, bytes } of sections) {
        const visible = bytes.subarray(0, Math.max(0, bodyEnd - start))
        const { text, shownBytes } = decodeLine(visible, lineBytes)
        const fullEnd = end === current.windowEnd ? current.lastBodyEnd ?? bodyEnd : bodyEnd
        const totalBytes = fullEnd - originalStart
        if (shownBytes < totalBytes) truncated.push({ lineIndex: lines.length, byteOffset: originalStart, shownBytes, totalBytes })
        lines.push(text)
      }
      return {
        ok: true,
        runSeq: current.runSeq,
        matchIndex,
        ...(agent && { match: itemsOf(current, matchIndex - 1, 1)[0] }),
        lines,
        matchLine: hit.line - first,
        truncated,
        // 只描述命中行:它在单页预算截掉的尾部里为真,那一刻 truncated 必有 lineIndex 等于 matchLine
        inTruncatedTail: hit.inTruncatedTail,
      }
    }, { first, last })
  }

  // 释放:不读日志文件,所以不会返回 log/unreadable;快照不存在也当成功。
  // 面板一律标准化到与 start/page/context 相同的默认桶(L662:跨面板各自持有、互不释放)。
  // 缺省头也归默认桶,所以缺头的调用释放不掉一个显式面板名下的快照——对它来说那快照等于不存在,照样幂等成功
  async function release(args) {
    const extra = unknownKeyOf(args, RELEASE_KEYS)
    if (extra !== null) return invalidArgument(extra)
    const { snapshotId, panelId } = args
    if (snapshotId === null || typeof snapshotId !== 'string') return invalidArgument('snapshotId')
    if (isCorrupted()) return corrupted()
    const entry = entries.get(snapshotId)
    if (entry !== undefined && entry.panel === panelKeyOf(panelId)) {
      bury(entry)
    }
    return { ok: true }
  }

  // 某一代的输出仍在写时对着这条记录报一次:代次一变,该记录的全部快照同时失效
  const noteRunSeq = (runId, runSeq) => {
    for (const entry of entries.values()) {
      if (entry.runId !== runId || entry.state !== 'live' || entry.runSeq === runSeq) continue
      retire(entry)
    }
  }

  return {
    start,
    page,
    context,
    release,
    // 工具按偏移取任意一段，跨面板页边界也只核验一次文件。
    range: ({ snapshotId, panelId, offset, limit }) => resolveSnapshot(snapshotId, panelId, entry => {
      return { ok: true, runSeq: entry.runSeq, fileBytes: entry.fileBytes, windowStart: entry.preceding + 1,
        totalMatches: entry.truncated ? null : entry.hits.length, items: itemsOf(entry, offset, limit) }
    }),
    owns: (snapshotId, runId, panelId) => {
      const entry = entries.get(snapshotId)
      return entry !== undefined && entry.runId === runId && entry.panel === panelKeyOf(panelId)
    },
    noteRunSeq,
    invalidateRun,
    releasePanel,
    runIdOf: snapshotId => (entries.get(snapshotId) ?? evicted.get(snapshotId))?.runId,
    // 诊断与测试:活快照数
    liveCount: () => [...entries.values()].filter((entry) => entry.state === 'live').length,
    liveCountOf: (panelId) => liveOf(panelKeyOf(panelId)).length,
    // 诊断与测试:活快照还占着多少字节(行首表 + 命中 + 摘要)。失效即归零
    retainedBytes: () =>
      [...entries.values()]
        .filter((entry) => entry.state === 'live')
        .reduce(
          (total, entry) =>
            total +
            entry.offsets.length * OFFSET_SLOT +
            entry.hits.length * HIT_ESTIMATE +
            [...entry.summaries.values()].reduce((sum, summary) => sum + SUMMARY_OVERHEAD + summary.length * SUMMARY_CHAR_ESTIMATE, 0),
          0,
        ),
  }
}

// 页预算按窗口内原文计；命中按从行首剥去 ANSI 后的码点计。只换算一个切口。
const budgetEndOf = (bytes, skipped, raw, text, lineBytes) => {
  if (bytes.length === raw.length && raw === text && isUtf8(bytes)) return skipped + lineBytes
  const { shownBytes } = decodeLine(bytes.subarray(skipped), lineBytes)
  const cut = skipped + shownBytes
  if (cut === bytes.length) return Infinity
  return plainPointsBefore(raw, decodeLine(bytes.subarray(0, cut)).text.length)
}

// 行内容去掉结尾的全部回车符(行中间的回车符原样保留):按渲染那一刻算,没写完的行先去掉它此刻的尾部
const contentOf = (bytes) => {
  let end = bytes.length
  while (end > 0 && bytes[end - 1] === CR) end -= 1
  return bytes.subarray(0, end)
}
