// 帧通道:面板与宿主之间的日志流。第 7 节「三种帧」「订阅与重连」「恢复帧」的唯一出处。
//
// 只有三种帧,都带 runId 与 runSeq:
//   状态帧 kind=state   载荷是该记录的展示摘要,字段集由 STATE_FRAME_FIELDS 封闭(含失败阶段/原因与退出码,
//                       不带 logPath、configLabel、group、order、history 与 interruptedFrom);
//                       恢复帧是状态帧的一种,额外带 droppedBytesNow/holeStartByte/holeEndByte 三键,
//                       三键只在恢复帧上出现
//   输出帧 kind=output  runId/runSeq/startByte/endByte/text,只追加、字节区间连续(写失败的空洞除外)
//   终结帧 kind=end     reason ∈ cleared|cancelled|interrupted|abandoned;前三种让记录消失、只发终结帧,
//                       abandoned 之后紧跟一帧落 failed-exit 的状态帧
//
// 传输方式固定为 SSE(GET /events?runId=&seq=&at=&clientId=),每帧一行 `data: <JSON>`,空行分隔:
//   - 订阅:seq 是面板当前显示代次,at 是已显示内容的末尾字节位置(即已加载区间的末尾)。
//     seq 与服务端当前代次不符、或 at 越过 DSH 写入位置,都按「位置为空」处理——不报错,
//     补发的起点是当前代保留窗口的起点。
//   - 重连:EventSource 自带重连,每次重连重新带 seq 与 at,服务端从那个位置续发;
//     期间错过的输出由断线恢复流程补读,不靠帧流补。
//   - 每帧后给一行 `id: <全局序号>`,浏览器重连时回传 Last-Event-ID;它只是旁证,
//     续发位置始终由 seq 与 at 决定。
//   - 不带 runId 的全局连接只订阅状态与终结，不补发日志；心跳用独立的 SSE 事件校准计数，
//     不进入记录帧序列，也不推进日志游标。
//   - 连接按前端标识 clientId 分组,断开即回收;同一标识订阅同一条记录的新连接顶掉旧连接。

import { randomUUID } from 'node:crypto'

import { recordForFrame } from './record.mjs'
import { FRAME_MAX_BYTES, alignToCodePoint, readWindowBytes, splitFrameRanges } from './frame-buffer.mjs'
import { createLogWindows } from './log-windows.mjs'
import { decodeBytes } from './log-reader.mjs'
import { isConfirmedTerminal } from './state.mjs'
import { countSnapshot, HEARTBEAT_INTERVAL_MS, RUN_COUNTS_EVENT } from '../shared/run-counts.js'

export { HEARTBEAT_INTERVAL_MS }
// 待发队列中单独给尾帧留出两帧 UTF-16 正文及其坐标的空间。
const PENDING_BYTES = 1024 * 1024
const RANGE_BYTES = 3 * Float64Array.BYTES_PER_ELEMENT
const TAIL_BYTES = 2 * (FRAME_MAX_BYTES * Uint16Array.BYTES_PER_ELEMENT + RANGE_BYTES)
// UTF-8 里一个码点最多占几个字节:续发起点回退码点边界时用它探长度
const MAX_CODE_POINT_BYTES = 4
const FRAME_PROBE = FRAME_MAX_BYTES + MAX_CODE_POINT_BYTES - 1

export const FRAME_KINDS = Object.freeze({ STATE: 'state', OUTPUT: 'output', END: 'end' })
export const END_REASONS = Object.freeze(['cleared', 'cancelled', 'interrupted', 'abandoned'])
// 会让记录消失的三种终结原因:这几种只发终结帧,不发状态帧
export const END_REASONS_WITHOUT_RECORD = Object.freeze(['cleared', 'cancelled', 'interrupted'])
// 恢复帧额外带的三键:它们只出现在恢复帧上
export const RECOVERY_KEYS = Object.freeze(['droppedBytesNow', 'holeStartByte', 'holeEndByte'])
// 状态帧的字段集:落盘字段减去 FRAME_OMIT_FIELDS(面板需要的失败详情随帧带出)
export const STATE_FRAME_FIELDS = Object.freeze(Object.keys(recordForFrame({})))

// 一帧的线上形态:一行 data,一行事件编号,空行结尾
// 位置参数:空串、非整数、负数一律当作「没有给」
const positionOf = (raw) => {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (text === '') return null
  const value = Number(text)
  return Number.isInteger(value) && value >= 0 ? value : null
}

// 按字节解码走 log-reader 那一份:逐非法字节各一个替换字符、不吞开头的 BOM,
// 帧里的文本与 `log` 读到的行、深搜的匹配口径完全一致
const decodeText = (bytes) => decodeBytes(bytes)

export function createFrameHub({ logger = console, heartbeatMs = HEARTBEAT_INTERVAL_MS, recordOf, runsState, onConnectionClosed } = {}) {
  let frames = null
  const connections = new Set()
  let eventId = 0

  // false 表示这一帧已被接收，下一帧要等 drain。每个连接同时只挂一个等待。
  function writeRaw(connection, wire) {
    if (connection.closed) return
    try {
      const ready = connection.res.write(wire)
      if (connection.disconnected()) return closeConnection(connection)
      if (ready !== false || connection.closed) return
      const { promise, resolve } = Promise.withResolvers()
      const resume = () => {
        connection.res.off?.('drain', resume)
        connection.drain = null
        resolve()
        if (!connection.replaying) flush(connection)
      }
      connection.drain = { promise, resume }
      connection.res.once('drain', resume)
    } catch {
      closeConnection(connection)
    }
  }

  function send(connection, json) {
    eventId += 1
    writeRaw(connection, `data: ${json}\nid: ${eventId}\n\n`)
  }

  function currentWindow(connection, runSeq) {
    if (connection.closed || recordOf(connection.runId)?.runSeq !== runSeq) return null
    const window = frames.cursorOf(connection.runId)
    return window.runSeq() === runSeq ? window : null
  }

  // 短积压保留原始文本，超过预算的前缀仅记坐标。
  function queueOutput(connection, frame) {
    let range = connection.pending.at(-1)
    if (range?.runSeq !== frame.runSeq || range.endByte !== frame.startByte) {
      range = { runSeq: frame.runSeq, startByte: frame.startByte, endByte: frame.startByte, tail: [] }
      connection.pending.push(range)
      connection.pendingBytes += RANGE_BYTES
    }
    range.endByte = frame.endByte
    const last = range.tail.at(-1)
    if (last && frame.endByte - last.startByte <= FRAME_MAX_BYTES) {
      last.text += frame.text
      last.endByte = frame.endByte
      connection.tailBytes += frame.text.length * 2
    } else {
      range.tail.push({ ...frame })
      connection.tailBytes += frame.text.length * 2 + RANGE_BYTES
    }
    while (connection.tailBytes > TAIL_BYTES) {
      const oldest = connection.pending.find((item) => !item.frozen && item.tail?.length > 0)
      const removed = oldest.tail.shift()
      connection.tailBytes -= removed.text.length * 2 + RANGE_BYTES
    }
  }

  // 慢连接有待补发的前缀时仍需要共享字节。排空或断开后只留位置，重连按块读盘。
  function releaseIdle(runId) {
    if (!runId) return
    const record = recordOf(runId)
    if (!record?.ephemeral || record.state === 'running') return
    for (const connection of connections) {
      if (connection.runId === runId && connection.pending.length) return
    }
    frames.cursorOf(runId).releaseBuffer()
  }

  function flush(connection) {
    while (!connection.closed && !connection.drain && connection.pending.length > 0) {
      const item = connection.pending[0]
      if (typeof item === 'string') {
        connection.pending.shift()
        connection.pendingBytes -= Buffer.byteLength(item)
        send(connection, item)
        continue
      }
      // 前缀有共享窗口就按块补发，尾帧不依赖可能已经清空或换代的窗口。
      const prefixEnd = item.tail[0]?.startByte ?? item.endByte
      const window = item.startByte < prefixEnd && !item.frozen && currentWindow(connection, item.runSeq)
      if (window) {
        const from = Math.max(item.startByte, window.bufferStart())
        const bytes = window.slice(from, Math.min(prefixEnd, from + FRAME_PROBE))
        if (bytes.length > 0) {
          item.startByte = sendBytes(connection, item.runSeq, from, bytes)
          if (connection.closed) return
          continue
        }
      }
      if (item.tail.length > 0) {
        const frame = item.tail.shift()
        const size = frame.text.length * 2 + RANGE_BYTES
        if (item.frozen) connection.pendingBytes -= size
        else connection.tailBytes -= size
        item.startByte = frame.endByte
        send(connection, JSON.stringify(frame))
        if (connection.closed) return
        if (item.tail.length) continue
      }
      connection.pending.shift()
      connection.pendingBytes -= RANGE_BYTES
    }
    releaseIdle(connection.runId)
  }

  // 投递:先按记录筛,再按位置筛。状态帧与恢复帧不带位置
  function deliver(connection, frame) {
    if (connection.closed) return
    // 只认三种帧:别的载荷不是帧,直接丢掉
    if (frame === null || typeof frame !== 'object') return
    if (!Object.values(FRAME_KINDS).includes(frame.kind)) return
    // 没指定 runId 的连接只收全局状态与终结帧:面板靠它维护列表。
    // 日志输出只发给订阅了那一条记录的连接——用户闲置或收起日志时不该被输出帧推着走
    if (connection.runId === null) {
      if (frame.kind === FRAME_KINDS.OUTPUT) return
    } else if (connection.runId !== frame.runId) return
    if (frame.kind === FRAME_KINDS.OUTPUT) {
      if (frame.runSeq === connection.seq && frame.endByte <= connection.cursor) return
      connection.seq = frame.runSeq
      connection.cursor = frame.endByte
    }
    if (!connection.replaying && !connection.drain) return send(connection, JSON.stringify(frame))
    if (frame.kind === FRAME_KINDS.OUTPUT) {
      queueOutput(connection, frame)
    } else {
      // 恢复或终结后旧窗口已不可用。将现有尾部转入控制帧预算，不复制正文。
      if (connection.tailBytes && (frame.holeStartByte !== undefined || frame.kind === FRAME_KINDS.END)) {
        for (const item of connection.pending) if (item.tail) item.frozen = true
        connection.pendingBytes += connection.tailBytes
        connection.tailBytes = 0
      }
      const json = JSON.stringify(frame)
      connection.pending.push(json)
      connection.pendingBytes += Buffer.byteLength(json)
    }
    if (connection.pendingBytes > PENDING_BYTES - TAIL_BYTES) closeConnection(connection, true)
  }

  function closeConnection(connection, stalled = false) {
    if (connection.closed) return
    connection.closed = true
    connections.delete(connection)
    releaseIdle(connection.runId)
    connection.pending.length = 0
    connection.pendingBytes = 0
    connection.tailBytes = 0
    connection.drain?.resume()
    connection.detach()
    // 这条连接自己的响应总是要结束:不管同面板还有没有别的连接,
    // 不结束的话它就是一个收不到任何东西、也不释放句柄的死连接
    endResponse(connection, stalled)
    // 断开的是这条连接,不是这个面板:同一 clientId 还有别的连接活着时(切换日志订阅、
    // 短重连的中间态)不回收,所有权还归那些连接
    for (const other of connections) {
      if (other.clientId === connection.clientId && other.closed === false) return
    }
    // 真正断开:面板名下的深搜快照按同一个面板标识回收(第 1 节「页面会话在深搜模态框打开期间结束」)
    onConnectionClosed?.(connection.clientId)
  }

  function endResponse(connection, stalled) {
    if (connection.ended === true) return
    connection.ended = true
    try {
      if (stalled && typeof connection.res.destroy === 'function') connection.res.destroy()
      else connection.res.end()
    } catch {
      // 已经断开
    }
  }

  function replayStart(window, at, upper) {
    const lower = window.bufferStart()
    let from = at !== null && at <= upper ? Math.max(lower, at) : lower
    // 续发起点落在字符中间时退到字符起点,两段各自解码都不凭空多出替换符
    if (from > 0 && from < upper) {
      const base = Math.max(lower, from - MAX_CODE_POINT_BYTES + 1)
      const probe = window.slice(base, Math.min(upper, from + MAX_CODE_POINT_BYTES))
      from = base + alignToCodePoint(probe, from - base)
    }
    return from
  }

  function sendBytes(connection, runSeq, startByte, bytes) {
    const size = alignToCodePoint(bytes, FRAME_MAX_BYTES)
    const endByte = startByte + size
    const text = decodeText(bytes.subarray(0, size))
    send(connection, JSON.stringify({ kind: FRAME_KINDS.OUTPUT, runId: connection.runId, runSeq, startByte, endByte, text }))
    return endByte
  }

  // 窗口只在本次读取期间持有，不能让后续 drain 挂住旧代缓冲区。
  async function replayChunk(connection, runSeq, from, to) {
    const window = currentWindow(connection, runSeq)
    if (!window) return null
    const bytes = await readWindowBytes(window, from, to, recordOf(connection.runId)?.openReader)
    return currentWindow(connection, runSeq) === window ? bytes : null
  }

  async function replay(connection, readable) {
    if (connection.runId === null) return
    const record = recordOf(connection.runId)
    if (record === null) return
    // 第一次 await 前固定重放范围。实时帧排在它之后，不与重放共用推进中的游标。
    const upper = readable ? currentWindow(connection, record.runSeq)?.completePosition() : 0
    if (upper === undefined) return
    const seqMatches = connection.seq === null || connection.seq === record.runSeq
    const at = seqMatches ? connection.at : null
    const window = frames.cursorOf(connection.runId)
    let from = replayStart(window, at, upper)
    connection.seq = record.runSeq
    connection.cursor = upper
    if ((record.ephemeral || record.archived) && window.bufferStart() === upper && !window.isEmpty()) {
      const lower = window.replayStart()
      from = at !== null && at <= upper ? Math.max(lower, at) : lower
      if (from > lower && from < upper) {
        const base = Math.max(lower, from - MAX_CODE_POINT_BYTES + 1)
        const probe = await replayChunk(connection, record.runSeq, base, Math.min(upper, from + MAX_CODE_POINT_BYTES))
        if (!probe?.length) return
        from = base + alignToCodePoint(probe, from - base)
      }
    }
    if (connection.drain) await connection.drain.promise
    if (!currentWindow(connection, record.runSeq)) return
    // 先给状态帧:面板要先知道这条记录此刻的代次与 cleared,输出帧才有地方放
    send(connection, JSON.stringify(frames.stateFrameForRun(connection.runId, record)))
    while (!connection.closed && from < upper) {
      if (connection.drain) await connection.drain.promise
      // 只跨 drain 保留标量；被挤出窗口的前缀按块读盘。
      const to = Math.min(upper, from + FRAME_PROBE)
      const bytes = await replayChunk(connection, record.runSeq, from, to)
      const lower = currentWindow(connection, record.runSeq)?.bufferStart()
      if (bytes === null || lower === undefined) return
      if (bytes.length !== to - from) {
        if (lower <= from) return
        from = lower
        continue
      }
      from = sendBytes(connection, record.runSeq, from, bytes)
    }
  }

  const hub = {
    connections,

    // 帧源在服务层就位后接上;帧源本身不依赖连接表,这里只做对接。
    // 帧源广播的是帧本身,连接表在 hub 这一侧,所以订阅时把投递归到每个连接上
    attach(source) {
      frames = source
      source.subscribe({
        wantsOutput: (runId) => [...connections].some((connection) => connection.runId === runId),
        deliver: (frame) => {
          for (const connection of [...connections]) deliver(connection, frame)
          if (frame.kind === FRAME_KINDS.STATE) releaseIdle(frame.runId)
        },
      })
      return hub
    },

    frames: () => frames,
    releaseIdle,

    closeConnection,

    async subscribe({ req, res, url, fallbackClientId }) {
      if (frames === null) throw new Error('帧通道还没接上帧源')
      const disconnected = () => req?.aborted || res.destroyed || res.writableEnded
      if (disconnected()) return null
      const query = url.searchParams
      const clientId = (query.get('clientId') ?? '').trim() || fallbackClientId || randomUUID()
      const runId = (query.get('runId') ?? '').trim() || null
      const connection = {
        clientId,
        runId,
        seq: positionOf(query.get('seq')),
        at: positionOf(query.get('at')),
        cursor: 0,
        res,
        disconnected,
        closed: false,
        replaying: runId !== null,
        drain: null,
        pending: [],
        pendingBytes: 0,
        tailBytes: 0,
      }
      // SSE 的真关闭只认响应侧的 close 与 req 的 aborted。
      // 不能监听 req 的 close:正常 GET 的请求体消费完就会触发它(handler 里的 req.resume()),
      // 那时响应还在,监听它会把活着的连接当成断开、把面板提前回收
      const close = () => closeConnection(connection)
      connection.detach = () => {
        res.off?.('close', close)
        res.off?.('error', close)
        req?.off?.('aborted', close)
      }
      res?.once?.('close', close)
      res?.once?.('error', close)
      req?.once?.('aborted', close)
      try {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.flushHeaders?.()
        writeRaw(connection, ': open\n\n')
        if (connection.closed) return connection
        // 先按当前容量、文件归属和代次对账，再同步登记并圈定重放区间；对账期间的输出由重放覆盖。
        const record = runId === null ? null : recordOf(runId)
        const check = record && frames.prepareReplay(record)
        const readable = !check || (await check).clean
        if (connection.closed) return connection
        // 首写可用后才替换旧连接，先登记新连接避免面板被提前回收。
        connections.add(connection)
        for (const old of [...connections]) {
          if (old !== connection && old.clientId === clientId && old.runId === connection.runId) closeConnection(old)
        }
        await replay(connection, readable)
        connection.replaying = false
        flush(connection)
        return connection
      } catch (error) {
        closeConnection(connection)
        throw error
      }
    },
  }

  hub.heartbeat = setInterval(() => {
    let counts
    for (const connection of connections) {
      if (connection.closed || connection.drain || connection.replaying) continue
      if (connection.runId !== null || !runsState) {
        writeRaw(connection, ': ping\n\n')
        continue
      }
      counts ??= `event: ${RUN_COUNTS_EVENT}\ndata: ${JSON.stringify(countSnapshot(runsState()))}\n\n`
      writeRaw(connection, counts)
    }
  }, heartbeatMs)
  hub.heartbeat.unref?.()

  return hub
}

/**
 * 帧源:三种帧的广播入口,也是保留窗口的使用者。
 *   records         () => 服务层的记录存储(提供 byRunId)
 *   capacityOf      () => 保留窗口字节容量(单实例日志内存上限)
 *   windows         保留窗口登记(log-windows.mjs);不给时自己建一份
 *   logger          帧投递失败时记一笔,不让一条坏连接打断别的连接
 */
export function createFrameSource({ records, archiveOf, capacityOf = () => undefined, windows: providedWindows, logger = console } = {}) {
  const subscribers = new Set()
  const windows =
    providedWindows ??
    createLogWindows({
      capacityOf: () => capacityOf(),
      pathOf: () => '',
    })
  // 记录查询:窗口按记录算文件路径与代次,记录不在时按 runId 建一条占位
  const recordOf = (runId) => records?.()?.byRunId?.(runId) ?? null
  // 终结帧之后的这一代不再有输出帧:runId → 已结束的代次集合
  const ended = new Map()

  const windowOf = (runId) => {
    const record = records?.()?.byRunId?.(runId) ?? null
    if (record !== null) return windows.of(record)
    // 记录已经不在(终结帧之后):窗口按 runId 留一条,不再按记录重算文件
    let orphan = windows.peek(runId)
    if (orphan === null) orphan = windows.of({ runId, runSeq: 1, workspace: '', configId: '' })
    return orphan
  }

  function broadcast(frame) {
    for (const subscriber of [...subscribers]) {
      try {
        subscriber.deliver(frame)
      } catch (error) {
        logger?.warn?.(`[run-dashboard] 帧投递失败: ${String(error?.message ?? error)}`)
      }
    }
  }

  // 记录摘要 → 状态帧载荷:字段集由 STATE_FRAME_FIELDS 封闭,不夹带 logPath/revision/interruptedFrom。
  // badge 与 failureMark 是派生字段(记录上没有),必须按 state 现算,否则帧里永远是 null
  function statePayload(record) {
    const derived = recordForFrame(record)
    const out = {}
    for (const field of STATE_FRAME_FIELDS) out[field] = derived[field] ?? null
    // 只广播归档身份；日志路径和详情仍须从运行快照读取。
    const prior = archiveOf?.(record)
    if (prior) out.archiveRunId = prior.runId
    const ready = record.readiness
    if (ready && ready.runSeq === record.runSeq) {
      out.readiness = { kind: ready.kind, status: ready.status, runSeq: ready.runSeq }
    }
    return out
  }

  function publishBytes(runId, runSeq, startByte, bytes) {
    if (!bytes?.length || ![...subscribers].some(subscriber => subscriber.wantsOutput?.(runId) !== false)) return
    for (const range of splitFrameRanges(startByte, startByte + bytes.length, bytes)) {
      const text = decodeText(bytes.subarray(range.startByte - startByte, range.endByte - startByte))
      broadcast({ kind: FRAME_KINDS.OUTPUT, runId, runSeq, ...range, text })
    }
  }

  function flushOutput(runId, runSeq) {
    const window = windows.peek(runId)
    if (!window || window.runSeq() !== runSeq) return
    const start = window.completePosition()
    publishBytes(runId, runSeq, start, window.flushOutput())
  }

  const source = {
    records: () => records?.() ?? null,

    cursorOf: windowOf,
    flushOutput,
    prepareReplay(record) {
      if (providedWindows) return windows.resolve(record, undefined, { countLines: false })
      const window = windows.of(record)
      const wanted = capacityOf()
      if (wanted < window.capacity()) window.setCapacity(wanted)
    },

    stateFrameOf(runId, record) {
      return { kind: FRAME_KINDS.STATE, runId, runSeq: record.runSeq, ...statePayload(record) }
    },

    // 订阅补发的状态帧:只对「选中的那一条记录」补发,所以 runId 取订阅参数,不用记录上的
    stateFrameForRun(runId, record) {
      return { kind: FRAME_KINDS.STATE, runId, runSeq: record.runSeq, ...statePayload(record) }
    },

    // 状态帧:记录状态变化时发
    state(record) {
      if (isConfirmedTerminal(record.state)) flushOutput(record.runId, record.runSeq)
      broadcast(source.stateFrameOf(record.runId, record))
    },

    // 恢复帧:写失败恢复那一刻发的那一帧,三键只在这里出现
    recovery(record, hole) {
      const frame = source.stateFrameOf(record.runId, record)
      for (const key of RECOVERY_KEYS) {
        if (hole?.[key] !== undefined) frame[key] = hole[key]
      }
      broadcast(frame)
    },

    // 终结帧:只结束这一代的输出帧流,状态帧不受它约束
    end(runId, runSeq, reason, extra = {}) {
      if (!END_REASONS.includes(reason)) throw new Error(`未知终结原因: ${reason}`)
      flushOutput(runId, runSeq)
      const set = ended.get(runId) ?? new Set()
      set.add(runSeq)
      ended.set(runId, set)
      broadcast({ kind: FRAME_KINDS.END, runId, runSeq, reason, ...extra })
    },

    isEnded: (runId, runSeq) => ended.get(runId)?.has(runSeq) === true,

    // 输出帧:成功写进文件的一段字节。字节区间与窗口连续,面板据此续发与掐头。
    // 这一代已经发过终结帧就不再发输出帧:那条记录已经不在了
    output(runId, runSeq, { startByte, buffer, identity }) {
      if (source.isEnded(runId, runSeq)) return
      const record = recordOf(runId)
      let window = windowOf(runId)
      if (runSeq < window.runSeq()) return
      if (window.runSeq() !== runSeq) {
        window = windows.renew(record ?? { runId, runSeq, workspace: '', configId: '' }, { runSeq, writtenPos: startByte })
      }
      if (identity != null) {
        if (window.identity() === null) window.setIdentity(identity)
        else if (window.identity() !== identity) return
      }
      // 窗口只装连续字节:位置对不上(外部截短)时按新位置重建
      if (startByte !== window.range().endByte) window.resetPosition(startByte)
      const from = window.completePosition()
      window.push(startByte, buffer)
      publishBytes(runId, runSeq, from, window.completeOutput(buffer))
    },

    // 外部替换(文件身份变化):窗口登记已经由 log-windows 重建好,这里只把旧的终结记录清掉,
    // 让这一条记录的续发按新代的位置继续。不再调 renew——那会把刚重建好的窗口又清一次
    noteReplace(runId) {
      ended.delete(runId)
    },

    // 文件身份变化:代次加一,窗口作废。新窗口从当前写入位置起算,旧窗口转死
    rebase(runId, runSeq, file, writtenPos = 0) {
      const record = recordOf(runId) ?? { runId, runSeq, workspace: '', configId: '' }
      windows.renew(record, { runSeq, writtenPos, file })
      ended.delete(runId)
    },

    // 清空点:新一代从 0 起算,窗口清空
    clearPoint(runId, runSeq, file) {
      const record = recordOf(runId) ?? { runId, runSeq, workspace: '', configId: '' }
      windows.renew(record, { runSeq, writtenPos: 0, file, origin: 'fresh' })
      ended.delete(runId)
    },

    setFile(runId, file) {
      windows.peek(runId)?.setFile(file)
    },

    // 写失败的空洞推进写入位置:空洞里的字节没有帧,窗口从空洞之后重新起算
    advance(runId, byteEnd) {
      const record = recordOf(runId)
      const window = record !== null ? windows.of(record) : windows.peek(runId)
      if (window) flushOutput(runId, window.runSeq())
      window?.advance(byteEnd)
    },

    // 记录再次被受理运行:上一轮留下的终结标记作废,帧流恢复
    resume(runId) {
      ended.delete(runId)
    },

    // 记录消失:窗口与终结标记一起丢掉
    forget(runId) {
      windows.forget(runId)
      ended.delete(runId)
    },

    subscribe(subscriber) {
      subscribers.add(subscriber)
      return () => subscribers.delete(subscriber)
    },

    subscriberCount: () => subscribers.size,
  }
  return source
}
