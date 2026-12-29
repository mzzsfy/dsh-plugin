// 日志保留窗口登记:每条记录当前代的窗口、上一代的死窗口,以及读写两侧共用的「一次读取的前置解析」。
// 第 7 节「保留窗口」「DSH 写入位置」「文件被外部截短/删除后重建」的唯一出处。
//
// 口径:
//   - 一条记录同一时刻只有一条活窗口。换代(清空点、文件身份变化、删除后重建)时旧窗口转成
//     「死窗口」:它只服务那一代遗留的游标(放弃确认之后旧进程继续写的那些字节就是这一类),
//     新读取与帧通道只认活窗口。死窗口最多留 WINDOW_DEAD_SLOTS 个,超出丢最早的。
//   - 记录还没过清空点时没有窗口:整份文件都不属于这条记录,读取按空文件返回。
//   - 读取只用「发起那一刻文件里的字节」:解析时记下文件长度,按它完成本次读取。
//   - 同一文件变短时重建读窗口，仍存活的写入器在自己的写队列中对齐新末尾。
//   - 文件身份(dev+ino)变化与同身份的截短是两条不同的路(L859):
//       身份变 → 换代:旧窗口转死,新窗口按当前文件从第 1 行重建,写入位置回到文件长度;
//       同身份截短 → 不换代:活窗口清空并按当前整个文件从第 1 行重建(写入位置收到新长度),
//                    写失败进行中的那一档保留既有的重置与统计口径。
//     一次解析只判一次身份；疑似截短时还要复核长度。新代只认重建后的边界，不混入旧代字节。

import { createFrameWindow, WINDOW_BYTES } from './frame-buffer.mjs'
import { closeQuietly, measureLog, openLogFile } from './log-reader.mjs'
import { isConfirmedTerminal } from './state.mjs'

// 上一代窗口最多留几个
export const WINDOW_DEAD_SLOTS = 1

// 文件身份:同身份的截短与身份变化要分开处理,所以身份必须是可比较的。
// 文件索引可能超过安全整数范围，保留原始精度。
export const identityOf = ({ dev, ino }) => {
  // Windows 的高位文件编号可能按有符号整数读出；只有零值表示未知。
  if (!dev || !ino) return null
  return `${dev}:${ino}`
}

// 已确认终态:文件再变也不属于这条记录的活跃写入,不参与身份换代
const isSettled = (record) => isConfirmedTerminal(record.state) === true

/**
 *   capacityOf () => 字节容量(每次取用都问一次,设置改了下一次读取就生效)
 *   pathOf     (record) => 这一代日志文件的路径
 *   onShrink   (runId, { fileSize, wasFailing }) => void 写失败进行中被截短时的通知
 *   onReplace  (runId, { oldSeq, newSeq, fileSize, identity, reason }) => void
 *              文件换代(身份变化 / 同身份截短后重建)的内部通知,供诊断与深搜失效使用
 */
export function createLogWindows({ capacityOf = () => WINDOW_BYTES, pathOf, currentRecord, syncWriter, onShrink = () => {}, onReplace = () => {}, onSettledRead } = {}) {
  /** @type {Map<string, object>} runId → 活窗口 */
  const live = new Map()
  /** @type {Map<string, object[]>} runId → 死窗口,顺序旧 → 新 */
  const dead = new Map()
  const chains = new Map()

  const capacity = () => {
    const value = capacityOf()
    return Number.isInteger(value) && value > 0 ? value : WINDOW_BYTES
  }

  const spawn = (record, { runSeq, writtenPos = 0, file, origin = 'watermark', identity = null }) =>
    createFrameWindow({ file: file ?? pathOf(record), capacity: capacity(), runSeq, writtenPos, origin, identity })

  // 这一代窗口重建:清空保留内容,按当前文件的现有字节从第 1 行重新开始。
  // 读取上界固定为本次 stat 得到的文件长度,内容从**这一次解析已打开的句柄**读,
  // 不再按路径重开——两次打开之间文件可能又被轮转,重建的边界就来自另一个文件
  const rebaseTo = async (window, fileSize, handle, { writtenPos = fileSize } = {}) => {
    window.reset({ runSeq: window.runSeq(), writtenPos: 0, capacity: capacity() })
    window.setWritten(writtenPos)
    if (fileSize > 0) await window.restore({ fileSize, handle })
  }

  function bury(runId) {
    const current = live.get(runId)
    if (current === undefined) return null
    live.delete(runId)
    const list = dead.get(runId) ?? []
    list.push(current)
    while (list.length > WINDOW_DEAD_SLOTS) list.shift()
    dead.set(runId, list)
    return current
  }

  const windows = {
    // 活窗口;没有时按记录自己的代次建一条空窗口(文件路径取记录当下的那一刻)
    of(record) {
      const current = live.get(record.runId)
      if (current !== undefined) return current
      const created = spawn(record, { runSeq: record.runSeq, file: pathOf(record) })
      live.set(record.runId, created)
      return created
    },

    peek: (runId) => live.get(runId) ?? null,

    // 写队列已串行，不再进入读取锁；读取侧可能正在等待该写队列核准截短位置。
    rebuildPrefix(runId, fileSize, handle) {
      const window = live.get(runId)
      if (window && window.writtenPosition() > fileSize) return rebaseTo(window, fileSize, handle)
    },

    // 终态封存时，明确的空日志与尚未从磁盘恢复的窗口不同。
    endOf(record) {
      const window = live.get(record.runId)
      if (window?.runSeq() !== record.runSeq) return record.logEndByte
      return window.originFresh || window.writtenPosition() > 0 ? window.writtenPosition() : record.logEndByte
    },

    deadOf(runId) {
      const list = dead.get(runId)
      return list === undefined || list.length === 0 ? null : list[list.length - 1]
    },

    // 换代:旧窗口转死,新窗口从 writtenPos 起算。清空点用 0,文件身份变化用当前写入位置
    renew(record, { runSeq, writtenPos = 0, file, origin = 'watermark' } = {}) {
      bury(record.runId)
      const next = spawn(record, { runSeq, writtenPos, file, origin })
      live.set(record.runId, next)
      return next
    },

    advance(record, byteEnd) {
      windows.of(record).advance(byteEnd)
    },

    forget(runId) {
      live.delete(runId)
      dead.delete(runId)
    },

    /**
     * 一次读取的前置解析。
     *
     * 传了 consume 时,本次解析与 consume 共用同一个句柄:consume({ handle, resolved }) 在
     * 串行区内、文件关闭前被调用,读到的字节与 resolved 的边界必然属于同一个文件。
     * 不传时行为不变(返回解析结果,句柄在函数内关闭)。
     * 串行是必须的:解析里有换代这种读-改-写,两个并发调用各看到一次「身份变了」就会连加两代。
     */
    resolve(record, consume, { countLines = true } = {}) {
      const file = pathOf(record)
      return windows.serialize(() => {
        // 排队期间可能已重跑或换路径，不能在旧路径的锁内读另一个文件。
        const current = currentRecord ? currentRecord(record.runId) : record
        if (!current) return { clean: false, reason: 'run/not-found', detail: 'file-missing' }
        if (pathOf(current) !== file) return { clean: false, reason: 'log/unreadable', detail: 'file-missing' }
        return resolveOnce(current, consume, countLines, file)
      }, file)
    },

    // 换号仍可能共用同一文件，仅该文件的读取与截断互斥。
    serialize(operation, file) {
      const task = (chains.get(file) ?? Promise.resolve()).then(operation)
      const release = () => { if (chains.get(file) === tail) chains.delete(file) }
      const tail = task.then(release, release)
      chains.set(file, tail)
      return task
    },

    size: () => live.size,
  }

  async function resolveOnce(record, consume, countLines, file) {
    {
      // 临时窗口只在命令拉起时创建；排队期间可能已经手动清理。
      const window = record.ephemeral ? windows.peek(record.runId) : windows.of(record)
      const runSeq = window?.runSeq() ?? record.runSeq
      if (!window) return { clean: false, reason: 'log/unreadable', detail: 'file-missing', file, cleared: true, runSeq }
      const opened = record.ephemeral || record.archived ? await record.openReader() : await openLogFile(file)
      // 句柄还在的时候把读取交给调用方:它拿到的字节与这里算出的边界来自同一个文件。
      // 只在打开成功时才会走到这里(打不开/未过清空点都在下面直接返回),所以 handle 恒为真实句柄
      const handOff = async (resolved) => (typeof consume === 'function' ? consume({ handle: opened.handle, resolved }) : resolved)
      const notCleared = (detail) => ({ clean: true, file, total: 0, totalLines: 0, cleared: false, runSeq, windowStartByte: 0, windowStartLine: 1, writtenPos: 0, ...(detail === undefined ? {} : { readable: detail }) })
      if (record.cleared !== true) {
        // 还没过清空点:本接口一律按空文件返回,但这一代日志的可读性照判(文件在、读得动)
        await closeQuietly(opened.handle)
        return notCleared(opened.ok === false ? opened.detail : undefined)
      }
      if (opened.ok === false) {
        return { clean: false, reason: 'log/unreadable', detail: opened.detail, file, cleared: true, runSeq }
      }
      try {
        // 写端若在读取期间处理过截短，由它重建窗口；这份旧 stat 不再回退新内容。
        const writerGeneration = syncWriter?.(record.runId, { generation: true })
        const { dev, ino, size } = await opened.handle.stat({ bigint: true })
        const stat = { dev, ino, size: Number(size) }
        // 身份只判一次:这一次解析里所有判断都用同一份 stat。
        // 已确认终态的记录不参与身份判定——它已经没有活跃写入,文件再怎么变都不换代
        const identity = identityOf(stat)
        const knownIdentity = window.identity()
        // 两边都有身份才比;取不到身份(0/0)时按未知处理,退回长度口径。
        // 已确认终态的记录不再换代:它没有活跃写入,文件怎么变都不算新的一代
        const identityChanged = identity !== null && knownIdentity !== null && knownIdentity !== identity && !record.archived && !isSettled(record)
        if (identityChanged) {
          // 这是另一个文件了(删除后重建、外部替换):旧窗口整代转死,新窗口换一个代次,
          // 按当前文件从第 1 行重建。旧代遗留的游标由死窗口接待
          const oldSeq = window.runSeq()
          const nextSeq = oldSeq + 1
          bury(record.runId)
          const next = spawn(record, { runSeq: nextSeq, writtenPos: 0, file, identity })
          live.set(record.runId, next)
          await rebaseTo(next, stat.size, opened.handle)
          const total = Math.min(stat.size, next.writtenPosition())
          const totalLines = countLines ? (await measureLog(opened.handle, total)).totalLines : undefined
          // 换代通知要等落地:调用方紧接着就会按新代去建快照或重订阅
          await onReplace(record.runId, { oldSeq, newSeq: nextSeq, fileSize: stat.size, identity, reason: 'identity' })
          return await handOff({
            clean: true,
            file,
            total,
            totalLines,
            cleared: true,
            // 新代次成组返回:这一页的坐标、窗口起点与 runSeq 必须都属于同一代,
            // 拿旧代次配新窗口的边界,调用方会带着它去建快照
            runSeq: nextSeq,
            replaced: true,
            oldRunSeq: oldSeq,
            windowStartByte: next.isEmpty() ? next.writtenPosition() : Math.min(next.range().startByte, total),
            windowStartLine: next.line(),
            writtenPos: next.writtenPosition(),
          })
        }
        if (knownIdentity === null && identity !== null) window.setIdentity(identity)
        // 终态记录遇到身份变化:不换代,但把身份登记到当前文件,免得每轮都比较
        if (identityChanged === false && identity !== null && knownIdentity !== null && knownIdentity !== identity) window.setIdentity(identity)
        // 写入位置未知有两种来源,必须分开处理:
        //   - 刚过清空点(窗口 originFresh):文件长度就是 0,之后外部追加的字节不属于 DSH
        //   - 宿主重启回灌时优先按封存边界，缺少边界才按物理长度重建。
        // 这一步必须在容量重算之前:否则新代刚清空时会把外部追加的字节当成已落盘内容
        if (window.writtenPosition() === 0) {
          if (window.originFresh === true) {
            window.setWritten(0)
          } else {
            const bound = Math.min(record.logEndByte ?? stat.size, stat.size)
            window.setWritten(bound)
            await window.restore({ fileSize: bound, handle: opened.handle })
          }
        }
        // 容量可能被设置页改过:每次解析都按当前上限重算窗口。
        // 调小立刻裁,调大从文件回读补齐;上界取这一代真正的写入位置,不拿文件长度顶替
        const wanted = capacity()
        if (window.capacity() !== wanted) {
          window.setCapacity(wanted)
          const bound = Math.min(stat.size, window.writtenPosition())
          // 这一代写入位置仍是 0(刚清空、还没写过)时窗口必须保持为空,不能回灌外部追加的字节
          if (bound > 0) await window.restore({ fileSize: bound, handle: opened.handle })
        }
        let shrink = null
        if (stat.size < window.writtenPosition()) {
          const applyShrink = (fileSize, failing, force = false) => {
            if (!force && fileSize >= window.writtenPosition()) return
            if (!failing) return rebaseTo(window, fileSize, opened.handle, force ? { writtenPos: window.writtenPosition() } : undefined)
            window.resetPosition(fileSize)
            shrink = { fileSize, wasFailing: true }
          }
          const active = !isSettled(record)
          const synced = active && await syncWriter?.(record.runId, { identity, fileSize: stat.size, generation: writerGeneration, applyShrink })
          if (!synced) {
            // 读取期间写入器也可能刚退出。本页仍按初始快照封顶，不用旧长度重置共享窗口。
            const size = active && syncWriter ? (await opened.handle.stat()).size : stat.size
            await applyShrink(size, active && record.logWriteFailed === true)
          }
        }
        // 同一页的行号、字节与窗口起点必须在统计行数之前一起固定。活跃的半字等补齐再读。
        const writtenPos = window.writtenPosition()
        const total = Math.min(stat.size, writtenPos, window.completePosition())
        const windowStartByte = window.isEmpty() ? total : Math.min(window.range().startByte, total)
        const windowStartLine = window.line()
        const totalLines = countLines ? (await measureLog(opened.handle, total)).totalLines : undefined
        if (shrink !== null) onShrink(record.runId, shrink)
        return await handOff({
          clean: true,
          file,
          total,
          totalLines,
          cleared: true,
          runSeq,
          replaced: false,
          windowStartByte,
          windowStartLine,
          writtenPos,
        })
      } finally {
        if (record.ephemeral && isSettled(record)) onSettledRead?.(record.runId)
        await closeQuietly(opened.handle)
      }
    }
  }

  return windows
}
