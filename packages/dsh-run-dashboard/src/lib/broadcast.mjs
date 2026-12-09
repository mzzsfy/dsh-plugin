// bus 广播(M3-TRANSPORT 第 3、4 节):把注册表的日志增量与状态变更收敛成两类帧,
// 经 dsh-common-tools 的页级单连接推给浏览器。
//
// 三条必须遵守的规则,都不是优化而是协议约束:
//   1. 节流合并:bus 是页级单连接、全插件共享,日志高频帧会挤占 cron-board、usage-panel 的带宽。
//      每 run 每 THROTTLE_MS 最多一帧,窗口内累积合并成一个区间。
//   2. 单帧上限:超过 MAX_FRAME_BYTES 必须拆帧,否则 common-tools 侧一旦累计到 1MB 直接断连接。
//   3. 空闲不发:没有新字节、状态没有变化就不出帧,不做周期心跳(心跳由 common-tools 的 WS ping 承担)。
//
// 游标是绝对 UTF-8 字节偏移,与 output.mjs 的环形缓冲同一坐标系,所以 REST 的 `since` 补齐
// 与 bus 增量能无缝拼接:帧的 `to` 就是下一次 REST 的 `since`。
//
// 代价必须说清:节流窗口意味着最多一个窗口的延迟。window-started 不补发上一个窗口,
// 上一个窗口在下一轮 start-window 时并进来——每 run 的窗口是连续的,区间因此不会断。
export const THROTTLE_MS = 100
// 单帧文本上限(按 UTF-8 字节计)
export const MAX_FRAME_BYTES = 64 * 1024

/**
 * 把一段文本按 UTF-8 字节切成不超过 limit 的片段,切点落在 UTF-16 边界上。
 * 不按字节硬切:Surrogate pair 被劈开会产出半个字符,两端都变成替换符。
 * @returns `[{ text, bytes }]`
 */
export function splitByBytes(text, limit = MAX_FRAME_BYTES) {
  const source = String(text ?? '')
  if (source === '') return []
  if (!(limit > 0)) throw new RangeError('拆帧上限必须为正数')
  const pieces = []
  let current = ''
  let bytes = 0
  for (const char of source) {
    const size = Buffer.byteLength(char, 'utf8')
    // 单字符就超过上限(不会发生在合法 UTF-8 里):独占一帧,避免死循环
    if (bytes + size > limit && current !== '') {
      pieces.push({ text: current, bytes })
      current = ''
      bytes = 0
    }
    current += char
    bytes += size
  }
  if (current !== '') pieces.push({ text: current, bytes })
  return pieces
}

/**
 * 把一个区间切成若干帧。
 *
 * 游标分两层,不能混:
 *   区间终点 `to` 由读面给出(缓冲的字节坐标,每行按 CRLF 计),是权威值;
 *   帧的 `to` / 下一帧的 `from` 按切片实际字节数推进,保证首尾相接不重不漏。
 * 最后一帧的 `to` 直接取 `to`:区间读完了就是这个位置,不靠文本字节数去"算回"它。
 *
 * @param span - `{ runId, from, to, text, lossy? }`
 * @returns 帧数组;空文本返回空数组
 */
export function frameChunks({ kind = 'log', runId, from, to, text, lossy }, limit = MAX_FRAME_BYTES) {
  const pieces = splitByBytes(text, limit)
  const last = pieces.length - 1
  const frames = []
  let cursor = from
  for (const [index, piece] of pieces.entries()) {
    const next = index === last && Number.isFinite(to) ? to : cursor + piece.bytes
    frames.push({ kind, runId, from: cursor, to: next, text: piece.text, ...(lossy === true ? { lossy: true } : {}) })
    cursor = next
  }
  return frames
}

/**
 * 建广播器。
 * @param options - `{ publish, readLog, throttleMs, maxFrameBytes, logger }`
 *   publish(frame)        —— 投递一帧,抛错只告警(fail-open,投递与否不影响本地状态)
 *   readLog(runId, since) —— 从注册表读一页增量,返回 `{ text, nextOffset, lossy }`
 */
export function createBroadcaster({
  publish = () => {},
  readLog,
  throttleMs = THROTTLE_MS,
  maxFrameBytes = MAX_FRAME_BYTES,
  logger = console,
} = {}) {
  if (typeof readLog !== 'function') throw new TypeError('广播器需要 readLog')
  // 每个 run 一份投递态:游标是"已投递到的绝对字节位置",与 REST 的 since 同一坐标
  const runs = new Map()
  let closed = false

  const runtimeOf = (runId) => {
    let runtime = runs.get(runId)
    if (runtime === undefined) {
      runtime = { runId, cursor: 0, frameCursor: 0, window: null, dirty: false, pendingState: undefined, stateWindow: null, lastState: undefined }
      runs.set(runId, runtime)
    }
    return runtime
  }

  const emit = (frame) => {
    try {
      publish(frame)
    } catch (error) {
      logger.warn?.(`[run-dashboard] bus 投递失败: ${String(error && error.message || error)}`)
    }
  }

  // 读一页并投递,游标推进到这一页的末尾。
  // 投递失败不回退游标:客户端重连带本地游标走 REST 补齐,重复推同一区间比丢区间安全。
  // 读面没东西可发(文本为空、游标没动)时返回 false,调用方据此决定还要不要排下一个窗口。
  //
  // 坐标只有一个:读面给的缓冲坐标。帧的 to 直接用读面的 to,客户端拿它当本地游标后
  // 重连时传给 REST,两边同一个数就是同一个位置;文本只是这个区间的渲染结果。
  function push(runtime, since) {
    const page = readLog(runtime.runId, since)
    if (page === undefined) return false
    const nextOffset = Number.isFinite(page.nextOffset) ? page.nextOffset : since
    if (page.text === '' || nextOffset <= since) return false
    // 拆帧时中间帧按切片字节推进,最后一帧的 to 落在读面给的区间终点上
    const frames = frameChunks({ kind: 'log', runId: runtime.runId, from: since, to: nextOffset, text: page.text, lossy: page.lossy }, maxFrameBytes)
    for (const frame of frames) emit(frame)
    runtime.cursor = nextOffset
    runtime.frameCursor = frames[frames.length - 1].to
    return true
  }

  // 窗口到期:把窗口内累积的字节一次性合成一个区间。
  // 只推一次:读面每次给出的都是"since 之后的全部已闭合行",一页推完就没有下一页;
  // 再排一个窗口只会让同一批内容被重复读一遍,而游标已经推进,结果是什么都不发。
  // 有新的日志事件进来时才重新开窗。
  function flush(runtime) {
    runtime.window = null
    if (closed || !runtime.dirty) return
    runtime.dirty = false
    push(runtime, runtime.cursor)
  }

  // 窗口起点由第一个待发事件决定,窗口内只标记 dirty。
  // 句柄不 unref:生产侧由调用方卸载时 close(),测试侧靠它保证窗口真的会到点。
  function schedule(runtime) {
    runtime.dirty = true
    if (runtime.window !== null) return
    runtime.window = setTimeout(() => flush(runtime), throttleMs)
  }

  return {
    /**
     * 日志事件入口({ record })。排窗口但不记游标:
     * 事件可能先于行闭合到达(缓冲游标还停在上一行末尾),也可能带的是已被上一窗口推过的旧游标,
     * 所以"要不要发、发到哪里"一律留给窗口到期时用 readLog 现取的 nextOffset 决定。
     * 空闲期没有日志事件,自然也不会开窗。
     */
    onLog(record) {
      if (closed || record === undefined) return
      schedule(runtimeOf(record.id))
    },
    /**
     * 状态帧也走节流:窗口内只发最后一次状态,中间态对 UI 没有意义。
     * exitCode 只在确实拿到码时才带,免得把 null 当成一种结果。
     */
    onState(record) {
      if (closed || record === undefined) return
      const runtime = runtimeOf(record.id)
      runtime.pendingState = record
      if (runtime.stateWindow !== null) return
      runtime.stateWindow = setTimeout(() => {
        runtime.stateWindow = null
        const pending = runtime.pendingState
        runtime.pendingState = undefined
        if (closed || pending === undefined) return
        if (pending.state === runtime.lastState) return
        runtime.lastState = pending.state
        const frame = { kind: 'state', runId: runtime.runId, state: pending.state }
        if (Number.isFinite(pending.exitCode)) frame.exitCode = pending.exitCode
        emit(frame)
      }, throttleMs)
    },
    // 新实例:首次推送从 0 起,拿到的是本实例的完整输出。
    // 挂上时缓冲里可能已经有输出,所以先排一个窗口,把"挂上之前攒下的"补齐
    attach(runId) {
      const runtime = runtimeOf(runId)
      runtime.cursor = 0
      runtime.frameCursor = 0
      schedule(runtime)
      return runtime
    },
    detach(runId) {
      const runtime = runs.get(runId)
      if (runtime === undefined) return
      if (runtime.window !== null) clearTimeout(runtime.window)
      if (runtime.stateWindow !== null) clearTimeout(runtime.stateWindow)
      runs.delete(runId)
    },
    // 立刻排空全部窗口(关闭路径与测试用)
    flushAll() {
      for (const runtime of runs.values()) flush(runtime)
    },
    cursorOf(runId) {
      return runs.get(runId)?.frameCursor ?? 0
    },
    close() {
      closed = true
      for (const runtime of runs.values()) {
        if (runtime.window !== null) clearTimeout(runtime.window)
        if (runtime.stateWindow !== null) clearTimeout(runtime.stateWindow)
      }
      runs.clear()
    },
  }
}