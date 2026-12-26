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
import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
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
 *   logPathOf(record)   这一代的日志文件路径
 *   limitBytes()        当前的单实例日志内存上限(字节),只约束快照的行首偏移表
 *   windowOf(record)    保留窗口 { startByte, writtenPos };startByte 是窗口里最老的那个字节,
 *                       writtenPos 是 DSH 写入位置。startByte 不小于 writtenPos 即窗口为空。
 *                       startByte 之前的字节已被淘汰,写入位置之后的字节不是日志。
 *                       拿不到窗口(返回 null)时按「整个文件都在窗口里、写入位置等于文件长度」处理。
 *   windowOfResolved(record)  同一个窗口,但取值内部先把保留窗口 resolve 到稳定状态再返回。
 *                       形状与 windowOf 逐字段相同,能给出「升容量之后第一次搜索」的准确范围。
 *                       给了它就优先用它:窗口在 resolve 之后一次取定,正好符合快照冻结的语义。
 *   deletedOf(runId)    这条记录是不是被用户清理掉的
 */
export function createDeepSearch({
  lookup,
  corrupted: isCorrupted,
  logPathOf,
  limitBytes,
  windowOf,
  windowOfResolved,
  deletedOf = () => false,
  paths = { runsPathOf: () => null },
}) {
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

  // 腾名额:同面板已满 4 个时淘汰最久未使用的那个
  const reserveSlot = (panel) => {
    for (;;) {
      const holding = liveOf(panel).sort((left, right) => left.usedAt - right.usedAt)
      if (holding.length < MAX_SNAPSHOTS_PER_PANEL) return
      bury(holding[0])
    }
  }

  // 这一代日志的上界:物理长度与 DSH 写入位置里小的那个,之后的外部追加不算日志。
  // 窗口优先取 resolve 过的那个:升容量之后第一次搜索也能拿到补齐之后的起点
  async function measure(handle, record) {
    let size
    try {
      size = (await handle.stat()).size
    } catch (error) {
      return { ok: false, reason: unreadableReasonOf(error) }
    }
    const window = (windowOfResolved === undefined ? windowOf?.(record) : await windowOfResolved(record)) ?? null
    const writtenPos = window === null ? size : nonNegative(window.writtenPos)
    // 窗口为空(startByte 不小于写入位置)时没有可搜的行,起点收到上界上
    const startByte = window === null ? 0 : Math.min(nonNegative(window.startByte), writtenPos)
    return { ok: true, fileBytes: Math.min(size, writtenPos), startByte }
  }

  /**
   * 一次读取的全部字节都在同一个句柄上取。
   *
   * 生产适配器 windowOfResolved(record, consume) 在串行区内、文件关闭前调用回调,
   * 回调拿到 { handle, resolved }:handle 只在回调期间有效,resolved 带这一代的
   * runSeq / replaced / oldRunSeq。于是「观察窗口」与「按坐标读字节」落在同一个文件上。
   *
   * run(handle, resolved) 里可以做任意多次读,但不能再把 handle 传出去。
   * 没有 consume 形态时退回旧路:自己 open,窗口取 windowOf。
   */
  async function withHandle(record, run) {
    if (typeof windowOfResolved === 'function') {
      let handedOff = false
      const result = await windowOfResolved(record, async ({ handle, resolved }) => {
        handedOff = true
        return run(handle ?? null, resolved ?? null)
      })
      // 适配器确实按新形态接了回调:用它给的句柄与边界
      if (handedOff === true) return result
      // 没接回调有两种情形,必须分清:
      //  · resolve 自己失败(文件不在、打不开):它已经把结构化结果返回了。
      //    这里同样按「句柄拿不到 + resolved.clean 为假」交给 run,由它报 log/unreadable ——
      //    绝不自己按路径再 open 一次,否则同一件事会报成两种结果
      //  · 适配器是旧形态、根本不认回调:才退回自己 open
      if (isResolveOutcome(result) === true) return await run(null, result)
    }
    return run(null, null)
  }

  // resolve 的返回值是否为「结构化结论」:它一定带 clean 与 runSeq
  const isResolveOutcome = (value) =>
    value !== null && typeof value === 'object' && 'clean' in value && 'runSeq' in value

  // resolved 或两字段窗口折算成上界与起点
  const boundsOf = (source) => ({
    writtenPos: source === null || source === undefined ? null : nonNegative(source.writtenPos ?? source.total),
    startByte: source === null || source === undefined ? 0 : nonNegative(source.windowStartByte ?? source.startByte),
  })

  async function openLog(record) {
    let handle
    try {
      handle = await open(logPathOf(record), 'r')
    } catch (error) {
      return { ok: false, reason: unreadableReasonOf(error) }
    }
    const measured = await measure(handle, record)
    if (measured.ok === false) {
      await closeQuietly(handle)
      return measured
    }
    const identity = await identityOf(handle)
    return { ok: true, handle, fileBytes: measured.fileBytes, startByte: measured.startByte, identity, owned: true }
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

  const closeQuietly = async (handle) => {
    try {
      await handle.close()
    } catch {
      // 关闭失败不影响结果
    }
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

  /** 行号:from 到 to 之间按步长分段数换行符,读不出来返回 null。 */
  async function countNewlines(handle, from, to) {
    let cursor = from
    let lines = 0
    while (cursor < to) {
      const size = Math.min(SCAN_CHUNK, to - cursor)
      const chunk = await readChunk(handle, cursor, size)
      if (chunk === null) return null
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] === LF) lines += MIN_POSITIVE
      }
      cursor += size
    }
    return lines
  }

  // 按快照里的偏移读取上下文。
  // 行尾换行符与它前面的全部回车符都不是内容。
  // totalBytes 是这一行正文原本的字节数(不含行尾换行符):只在窗口里读到它的一部分时,
  // 用「整行正文 − 窗口起点之前的字节数」还原,所以窗口截短也能报出原始截短而不是「给出的等于给出的」。
  async function sectionOf(handle, entry, index) {
    const originalStart = entry.offsets[index]
    const start = Math.max(originalStart, entry.windowStart)
    const skipped = start - originalStart
    const next = index + MIN_POSITIVE < entry.offsetCount ? entry.offsets[index + MIN_POSITIVE] : null
    // 这一行在上界之内有没有真正的行尾:有就是完整的一行,行内字节止于那个换行符。
    // 下一行行首也可能落在上界之内而这一行本身在上界之后才结束——那样这一段里就没有换行符,
    // 仍然按「没读完」处理,不能拿窗口给的这一段当整行。
    // 上界本身不进读范围:越界的那个字节不是日志,读它会把下一行错当成这一行的一部分
    const limit = next === null ? entry.windowEnd : Math.min(next - MIN_POSITIVE, entry.windowEnd)
    const span = Math.max(0, limit - start)
    const prefix = Math.min(span, PAGE_BYTE_BUDGET + MAX_CODE_POINT_BYTES)
    const chunk = await readChunk(handle, start, prefix)
    if (chunk === null) return unreadable()
    if (span > prefix) {
      // 只解码预算前缀。切点附近的 CR 未必是行尾，分块量到真正的内容末尾。
      const visible = await lineLengthOf(handle, start, limit)
      if (visible === null) return unreadable()
      const totalBytes = next === null ? await lineLengthOf(handle, originalStart) : skipped + visible
      if (totalBytes === null) return unreadable()
      return { ok: true, bytes: chunk.subarray(0, visible), totalBytes }
    }
    const newline = chunk.indexOf(LF)
    if (newline >= 0) {
      const bytes = contentOf(chunk.subarray(0, newline))
      return { ok: true, bytes, totalBytes: skipped + bytes.length }
    }
    // 上界之内没见到换行符:要么这一行没写完,要么整行的行尾在上界之外。
    // 整行的原文还在文件里,按原始行首量到它真正的行尾,才能报出原始截短。
    // 这一行若正好在上界处结束(上界就在行尾之后),它就是完整的,不算被截短
    const bytes = contentOf(chunk)
    const lineBytes = next === null ? await lineLengthOf(handle, originalStart) : skipped + bytes.length
    return { ok: true, bytes, totalBytes: lineBytes ?? skipped + bytes.length }
  }

  // 分块量长，连续多个回车跨块时也不算入行尾正文。
  async function lineLengthOf(handle, start, limit) {
    let cursor = start
    const size = limit ?? (await handle.stat()).size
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
   * 有同句柄适配器时,整个扫描都在 resolve 的回调里跑,句柄不逸出:
   * 这样「按窗口算出的边界」与「按坐标读到的字节」必然属于同一个文件。
   */
  async function buildSnapshot(record, { panel, limit, matcher }) {
    return withHandle(record, async (handle, resolved) => {
      // 适配器判出这一代已经被替换:旧坐标属于旧文件,不能拿来读新文件
      if (resolved !== null && resolved.replaced === true) {
        return { ok: false, code: 'log/invalid-cursor', runSeq: resolved.runSeq, oldRunSeq: resolved.oldRunSeq }
      }
      if (resolved !== null && resolved.clean === false) {
        return unreadable(resolved.detail ?? 'file-missing')
      }
      let owned = false
      let opened
      if (handle === null) {
        // 没有同句柄适配器:自己开
        opened = await openLog(record)
        if (opened.ok === false) return unreadable(opened.reason)
        owned = true
      } else {
        const size = await sizeOf(handle)
        if (size === null) return unreadable()
        const bounds = boundsOf(resolved)
        const writtenPos = bounds.writtenPos ?? size
        opened = {
          ok: true,
          handle,
          fileBytes: Math.min(size, writtenPos),
          startByte: Math.min(bounds.startByte, Math.min(size, writtenPos)),
          identity: await identityOf(handle),
        }
      }
      try {
        // 窗口为空(起点不小于上界):窗口里没有任何行,不读内容、不建表,直接给零命中
        if (opened.startByte >= opened.fileBytes) {
          return { ok: true, entry: emptyEntry(record, { panel, fileBytes: opened.fileBytes, limit, identity: opened.identity }) }
        }
        const active = opened.handle
        // 窗口起点(可能落在行中间)的真实行首:窗口起点之前开始的这一行整行仍要扫。
        // 起点恰在行首(少数情况:窗口起点被退到了行首)时不需要这一行
        const baseByte = opened.startByte === 0 ? 0 : await lineStartOf(active, opened.startByte)
        if (baseByte === null) return unreadable()
        const preceding = baseByte === 0 ? 0 : await countNewlines(active, 0, baseByte)
        if (preceding === null) return unreadable()
        const entry = emptyEntry(record, { panel, fileBytes: opened.fileBytes, limit, identity: opened.identity })
        Object.assign(entry, {
          // 同句柄适配器给的 runSeq 才是这一次读取真正所属的代次
          runSeq: resolved === null ? record.runSeq : resolved.runSeq,
          windowStart: opened.startByte,
          baseByte,
          // 窗口起点之前那些行的行数:行号 = 表内下标 + preceding + 1
          preceding,
        })
        const scanned = await scanLines(active, entry, matcher)
        if (scanned.ok === false) return scanned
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
      } finally {
        // 只有自己开的才自己关;同句柄适配器负责关闭
        if (owned === true) await closeQuietly(opened.handle)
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
  async function scanLines(handle, entry, matcher) {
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
      let start = 0
      while (start < chunk.length) {
        if (atLineStart && !recordOffset(entry, from + start)) return searchRejected('snapshot-limit')
        const newline = chunk.indexOf(LF, start)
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
    return { ok: true, truncated: offsetsOnly }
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
    entry.summaries.set(index, summaryOf(raw))
    const kept = budgetEndOf(bytes, skipped, raw, text)
    for (const hit of hits) {
      entry.hits.push({ line: index, inTruncatedTail: hit.end > kept })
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

  const pageOf = (entry, pageIndex) => {
    const from = (pageIndex - MIN_POSITIVE) * SEARCH_PAGE_SIZE
    // 可翻范围止于 TRUNCATED_AT:停下时的第 1001 条只用来告诉调用方「还有更多」,不出现在结果里
    const items = entry.hits.slice(from, from + SEARCH_PAGE_SIZE).filter((hit, offset) => from + offset < TRUNCATED_AT)
    return {
      pageIndex,
      pageSize: SEARCH_PAGE_SIZE,
      items: items.map((hit, offset) => ({
        index: from + offset + MIN_POSITIVE,
        // 行号是整份文件里的 1 基绝对行号。表内下标从 0 起、行号从 1 起,
        // 窗口起点落在行中间时这一行是窗口之前那些行之后的第一行,不再额外加一
        line: hit.line + entry.preceding + MIN_POSITIVE,
        // byte 是命中所在行的行首字节位置:同一行里的多处命中给同一个值
        byte: entry.offsets[hit.line],
        summary: entry.summaries.get(hit.line),
        inTruncatedTail: hit.inTruncatedTail,
      })),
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
    // 腾名额放在读文件之前:名额不够时淘汰最久未使用的那个,而不是先付一次建快照的代价
    reserveSlot(panel)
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
   * use(handle, entry) 在同一个句柄上做这次调用的全部读取,返回值原样交给调用方:
   * 有同句柄适配器时它跑在 resolve 的回调里,句柄不逸出,也就不会被并发释放提前关掉。
   */
  async function resolveSnapshot(snapshotId, panelId, use) {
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
      // 适配器判出这一代已被替换:旧坐标属于旧文件
      if (resolved !== null && resolved.replaced === true) return invalidCursor({ runSeq: resolved.runSeq, oldRunSeq: resolved.oldRunSeq })
      if (resolved !== null && resolved.clean === false) return unreadable(resolved.detail ?? 'file-missing')
      if (resolved !== null && resolved.runSeq !== entry.runSeq) {
        retire(entry)
        return invalidCursor({ runSeq: resolved.runSeq })
      }
      let owned = false
      if (handle === null) {
        try {
          handle = await open(logPathOf(entry.record), 'r')
        } catch (error) {
          return unreadable(unreadableReasonOf(error))
        }
        owned = true
      }
      try {
        // 拿到句柄之后,快照可能已经被并发释放/顶掉。用句柄前把活状态复查一次
        if (entries.get(snapshotId) !== entry || entry.state !== 'live') {
          return invalidCursor({ runSeq: lookup(entry.runId)?.runSeq ?? record.runSeq })
        }
        const size = await sizeOf(handle)
        if (size === null) return unreadable()
        const bounds = resolved === null ? null : boundsOf(resolved)
        // 上界取适配器给的那个;没有就按当前物理长度
        const fileBytes = bounds === null || bounds.writtenPos === null ? size : Math.min(size, bounds.writtenPos)
        const identity = await identityOf(handle)
        // 同长度 rename 轮转:同路径上已是另一个文件,dev/ino 一对就露馅,不能拿旧坐标读它
        if (sameFile(identity, entry.identity) === false || fileBytes < entry.fileBytes) {
          retire(entry)
          return invalidCursor({ runSeq: record.runSeq })
        }
        // 全部读取都在这一层里完成:同句柄适配器返回之后句柄就关了
        return await use(handle, entry)
      } finally {
        // 只有自己开的才自己关;同句柄适配器负责关闭
        if (owned === true) await closeQuietly(handle)
      }
    })
  }
  /**
   * 翻页。page 不是正整数归 log/invalid-argument,超出可翻范围才是 bad-page。
   * 只读快照里的命中表与行首偏移,不读文件内容。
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
    return resolveSnapshot(snapshotId, panelId, async (handle, current) => {
      current.usedAt = nextUse()
      return { ok: true, page: pageOf(current, pageIndex) }
    })
  }

  /**
   * 上下文:命中行前后各至多 20 行,取自快照的行首偏移,按发起那一刻的字节读。
   * truncated 的元素比 log 的三字段多一个 lineIndex(该行在 lines 里的下标)。
   *
   * 判序同 page:参数 → 全局损坏/记录/未清空点 → 越界 → 快照失效 → 读文件。
   */
  async function context(args) {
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
    // 读完与句柄同一段生命周期:读取整个放进 use,同句柄适配器在 use 返回后才关文件
    return resolveSnapshot(snapshotId, panelId, async (handle, entry) => {
      entry.usedAt = nextUse()
      const hit = entry.hits[matchIndex - MIN_POSITIVE]
      const loaded = await readContext(handle, entry, hit.line)
      if (loaded.ok === false) return loaded
      return {
        ok: true,
        runSeq: entry.runSeq,
        matchIndex,
        lines: loaded.lines,
        matchLine: loaded.matchLine,
        truncated: loaded.truncated,
        // 只描述命中行:它在单页预算截掉的尾部里为真,那一刻 truncated 必有 lineIndex 等于 matchLine
        inTruncatedTail: hit.inTruncatedTail,
      }
    })
  }

  /**
   * 取命中行前后各至多 20 行。行尾一律取发起那一刻的位置(下一个换行符或上界),
   * 所以发起之后追加的字节不会被读进来。文件头尾以快照里实际存在的行为准。
   */
  async function readContext(handle, entry, hitIndex) {
    const first = Math.max(0, hitIndex - CONTEXT_RADIUS)
    // 表尾那一行没收尾时表里也有它的行首;表本身就是全部可读行
    const last = Math.min(entry.offsetCount - MIN_POSITIVE, hitIndex + CONTEXT_RADIUS)
    const lines = []
    const truncated = []
    for (let index = first; index <= last; index += 1) {
      const section = await sectionOf(handle, entry, index)
      if (section.ok === false) return section
      const totalBytes = section.totalBytes
      const { text: shown, shownBytes } = decodeLine(section.bytes, PAGE_BYTE_BUDGET)
      // 截短的两种来源各自成立:单页预算(给出的比整行原文少)与保留窗口(整行不在窗口里开始,或没写完)。
      // 只要不是整行原样给出就必须报截短,不能拿「给出的字节数等于给出的字节数」自证完整
      const short = shownBytes < totalBytes
      if (short) truncated.push({ lineIndex: lines.length, byteOffset: entry.offsets[index], shownBytes, totalBytes })
      lines.push(shown)
    }
    return { ok: true, lines, truncated, matchLine: hitIndex - first }
  }

  // 释放:不读日志文件,所以不会返回 log/unreadable;快照不存在也当成功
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
const budgetEndOf = (bytes, skipped, raw, text) => {
  if (bytes.length === raw.length && raw === text && isUtf8(bytes)) return skipped + PAGE_BYTE_BUDGET
  const { shownBytes } = decodeLine(bytes.subarray(skipped), PAGE_BYTE_BUDGET)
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
