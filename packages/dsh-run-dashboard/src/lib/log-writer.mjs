// 日志文件的写入侧。第 7 节「日志写入」的唯一出处。
//
// 关键概念:
//   DSH 写入位置  —— DSH 自己这一代写过的最后一个字节之后那个文件内绝对偏移。
//                    写失败恢复后继续写时它越过空洞;进程退出那一刻定死;之后外部追加不计入。
//   空洞          —— 写失败期间丢弃的输出在文件里的位置:物理形态是零字节,
//                    由 holeStartByte(写失败前最后一个成功写入字节的结束位置)
//                    与 holeEndByte(恢复后第一个成功写入字节的起点)描述。

import { randomUUID } from 'node:crypto'
import { open, mkdir, stat, lstat, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname } from 'node:path'
import { identityOf } from './log-windows.mjs'

// 先验证路径，再用未截断的句柄核对身份；不能把同名链接指向的文件当成日志清空。
export async function checkLogTarget(file) {
  const path = await lstat(file, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (path && (!path.isFile() || path.nlink !== 1n)) throw new Error('日志路径必须是独立的普通文件')
  return path
}

async function openLogTarget(file) {
  const path = await checkLogTarget(file)
  if (!path) return open(file, 'wx+', 0o600)
  const handle = await open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.nlink !== 1n || path.dev !== info.dev || path.ino !== info.ino) throw new Error('日志文件已被替换')
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

// 写失败原因按 errno 归类;归不出来的统一 write-error。
// ENOENT/ENOTDIR 也归 directory-unwritable:它们在这里的含义是「目录建不出来」或
// 「路径上有一级不是目录」,与权限无关,但对用户而言都是「日志目录不可用」。
const REASON_BY_CODE = Object.freeze({
  ENOSPC: 'disk-full',
  EDQUOT: 'quota-exceeded',
  EACCES: 'directory-unwritable',
  EPERM: 'directory-unwritable',
  EROFS: 'directory-unwritable',
  ENOENT: 'directory-unwritable',
  ENOTDIR: 'directory-unwritable',
  EEXIST: 'directory-unwritable',
  EISDIR: 'directory-unwritable',
  EBADF: 'directory-unwritable',
})

export const LOG_WRITE_FAILED_REASONS = Object.freeze([...new Set(Object.values(REASON_BY_CODE)), 'write-error', 'read-only', 'file-gone', 'target-unreachable'])

export function reasonOfError(error) {
  const code = error?.code
  if (typeof code === 'string' && code in REASON_BY_CODE) return REASON_BY_CODE[code]
  return 'write-error'
}

/**
 * 一次启动共用一个写入器。准备输出排空后，主命令沿用句柄并重置位置。
 *
 * 状态:
 *   writtenPos   当前 DSH 写入位置(文件内绝对字节)
 *   droppedBytes 这一代累计丢弃的字节数
 *   failedCount  写失败发生的次数
 *   holeStart    写失败开始时写入位置快照,null 表示没有空洞
 */
export function createLogWriter({ file, onFailure, onDropped, onRecovery, onReplace, onTruncate, writeImpl }) {
  let handle = null
  let writtenPos = 0
  let droppedBytes = 0
  let failedCount = 0
  // 这一次写失败期间丢弃的字节数:恢复帧上的 droppedBytesNow 取它,恢复时归零
  let droppedNow = 0
  let holeStart = null
  let failed = false
  let failedReason = null
  let failedDetail = null
  let closed = false
  let truncateGeneration = 0
  // 打开那一刻的文件身份,以及是否已经为「文件被换掉」通知过一次
  let openedIdentity = null
  let replacedNotified = false
  // writeImpl 只给测试注入可控失败用;生产路径走句柄
  const doWrite = writeImpl ?? (async (target, buffer, position) => target.write(buffer, 0, buffer.length, position))

  const state = () => ({
    writtenPos,
    droppedBytes,
    logWriteFailed: failed,
    logWriteFailedReason: failed ? failedReason : null,
    logWriteFailedReasonDetail: failed ? failedDetail : null,
    logWriteFailedCount: failedCount,
    holeStart,
    droppedBytesNow: droppedNow,
  })

  async function ensureHandle() {
    if (handle !== null) return handle
    await mkdir(dirname(file), { recursive: true })
    // 追加模式会忽略指定偏移，恢复时必须能跨过丢失区间。
    handle = await openLogTarget(file)
    return handle
  }

  // 打开并定位到末尾:新建记录时文件可能不存在
  async function openAtEnd() {
    const target = await ensureHandle()
    const opened = await target.stat({ bigint: true })
    openedIdentity = identityOf(opened)
    writtenPos = Number(opened.size)
    return writtenPos
  }

  // 直接启动 SDK 没有外壳回执。先保留可回放的匿名文件，既不缓存整段日志，
  // 也不把前置输出长期留在目录下；主进程有输出或正常退出时立即释放。
  let preparation = null
  async function preservePreparation() {
    const path = `${file}.${randomUUID()}.preparing`
    const snapshot = await open(path, 'wx+', 0o600)
    try {
      await unlink(path)
      await snapshot.writeFile(handle.createReadStream({ start: 0, end: writtenPos - 1, autoClose: false }))
      preparation = snapshot
    } catch (error) {
      await snapshot.close()
      throw error
    }
  }

  async function finishStartup(restore) {
    const snapshot = preparation
    preparation = null
    if (!snapshot) return
    try {
      if (restore && !closed && !replacedNotified && writtenPos === 0) {
        for await (const bytes of snapshot.createReadStream({ start: 0, autoClose: false })) await restore(bytes)
      }
    } finally { await snapshot.close() }
  }

  // 清空:截断到 0,写入位置归零,空洞清掉(新一代从 0 开始数)。
  // 用句柄自身的 ftruncate,不用路径级的截断:Windows 上以 a+ 打开的文件按路径截断会 EPERM。
  async function truncate({ recoverable = false } = {}) {
    // 两路回执可能合流到一边，另一边先到的拉取输出也必须写完再截断。
    await writeChain
    let target = handle
    if (target === null) {
      await mkdir(dirname(file), { recursive: true })
      target = await openLogTarget(file)
      try { await target.truncate(0) } finally { await target.close() }
      resetCounters()
      return true
    }
    // 已打开的文件可能被外部轮转。失败时保留旧位置继续追加，不按路径重开截断。
    if (recoverable && writtenPos > 0) await preservePreparation()
    await target.truncate(0)
    resetCounters()
    return true
  }

  function resetCounters() {
    writtenPos = 0
    droppedBytes = 0
    droppedNow = 0
    failedCount = 0
    holeStart = null
    failed = false
    failedReason = null
    failedDetail = null
  }

  // 只报告真正写入的区间。即使后续写失败，已写的前缀仍属于这一代。
  // 失败时不抛出:日志写不进去不该让进程停下来(第 13 节)。
  // 调用方不等上一次写完就发下一段,所以这里串行化:写入位置由前一次的结果决定。
  let writeChain = Promise.resolve()
  function write(chunk) {
    const task = writeChain.then(() => writeOnce(chunk))
    writeChain = task.catch(() => {})
    return task
  }

  async function writeOnce(chunk) {
    if (closed) return { ok: false, dropped: 0 }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    if (buffer.length === 0) return { ok: true, byteStart: writtenPos, byteEnd: writtenPos }
    let byteStart, accepted = 0, recovery
    try {
      const target = await ensureHandle()
      // 写端先发现:核对**路径现在指向的文件**还是不是句柄当初打开的那一个。
      // 拿句柄自己 stat 是没用的——它永远指向打开时的那个 inode,外部换掉文件也看不出来。
      // 句柄身份在打开时记下,这里按路径重新取一次身份来比
      if (replacedNotified === false) {
        if (openedIdentity === null) {
          const opened = await target.stat({ bigint: true }).catch(() => null)
          if (opened !== null) openedIdentity = identityOf(opened)
        } else {
          const onPath = await stat(file, { bigint: true }).catch(() => null)
          // 路径上已经没有文件:也算被换掉(删除),让上层按缺失处理
          const nowIdentity = onPath === null ? 'missing' : identityOf(onPath)
          if (nowIdentity !== null && nowIdentity !== openedIdentity) {
            replacedNotified = true
            onReplace?.({ oldIdentity: openedIdentity, newIdentity: nowIdentity, writtenPos })
          } else if (onPath && onPath.size < writtenPos) {
            // 读取之前也可能先来输出，按写队列当下看到的文件尾对齐。
            resetPosition(Number(onPath.size))
            truncateGeneration++
            await onTruncate?.(writtenPos, target)
          }
        }
      }
      byteStart = writtenPos + droppedNow
      while (accepted < buffer.length) {
        const remaining = accepted ? buffer.subarray(accepted) : buffer
        const { bytesWritten } = await doWrite(target, remaining, byteStart + accepted)
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remaining.length) {
          throw new Error('日志写入未返回有效字节数')
        }
        accepted += bytesWritten
        writtenPos = byteStart + accepted
        // 首个成功字节结束上次失败期。剩余部分如再失败，必须另记新洞。
        if (failed) {
          const hole = { holeStartByte: holeStart, holeEndByte: byteStart, droppedBytesNow: droppedNow }
          failed = false
          failedReason = null
          failedDetail = null
          holeStart = null
          droppedNow = 0
          recovery = { hole, status: state() }
          onRecovery?.(hole, recovery.status)
        }
      }
      return { ok: true, byteStart, byteEnd: writtenPos, ...(recovery && { recovery }) }
    } catch (error) {
      const reason = reasonOfError(error)
      const dropped = buffer.length - accepted
      droppedBytes += dropped
      droppedNow += dropped
      if (!failed) {
        // 第一次失败:记下空洞起点,计数加一
        failed = true
        failedReason = reason
        failedDetail = String(error?.message ?? error)
        holeStart = writtenPos
        failedCount += 1
        onFailure?.({ reason, detail: failedDetail }, state())
      } else if (reason !== failedReason) {
        failedReason = reason
        failedDetail = String(error?.message ?? error)
        onFailure?.({ reason, detail: failedDetail }, state())
      } else onDropped?.(state())
      return { ok: false, dropped, ...(accepted && { byteStart, byteEnd: writtenPos }), ...(recovery && { recovery }) }
    }
  }

  // 进程退出:写入位置定死,之后的追加不计入。
  // 已经排进队列的写入必须放完——子进程退出时输出可能还在管道里,直接关门会吞掉尾巴。
  let frozen = null
  function freeze() {
    if (frozen === null) {
      frozen = writeChain.catch(() => {}).then(() => {
        closed = true
      })
    }
    return frozen
  }

  async function close() {
    // 先把排队的写入放完,否则关句柄会把尾巴截掉
    try {
      await writeChain
    } catch {
      // 写入失败已经在 writeOnce 里记过账
    }
    closed = true
    await finishStartup()
    if (handle !== null) {
      const current = handle
      handle = null
      try {
        await current.close()
      } catch {
        // 关闭失败不影响记录
      }
    }
  }

  // 外部追加/截断的检测:读文件长度与写入位置比较
  async function currentFileSize() {
    try {
      const target = await ensureHandle()
      const stat = await target.stat()
      return stat.size
    } catch {
      return null
    }
  }

  // 写失败进行中被外部截短:写入位置重置到新文件末尾,「上一次成功写入」一并重置到那里,
  // 之后恢复帧的 holeStartByte 取重置后的位置、droppedBytesNow 只数重置之后丢的字节。
  // 这一代累计的 droppedBytes 与失败次数不归零,它们描述的是整代。
  function resetPosition(position) {
    writtenPos = Math.max(0, position)
    holeStart = failed ? writtenPos : holeStart
    droppedNow = 0
    return writtenPos
  }

  // 复核与窗口重建占同一个队列位置。若排在前面的输出已处理截短，不重复回退。
  function syncPosition({ identity, fileSize, generation = truncateGeneration, applyShrink }) {
    const task = writeChain.then(async () => {
      if (!handle || closed || replacedNotified || openedIdentity !== identity) return false
      const current = await handle.stat().catch(() => null)
      if (generation !== truncateGeneration) return true
      if (current && fileSize < writtenPos) {
        const prior = writtenPos
        const boundary = Math.min(fileSize, current.size)
        if (current.size < prior) resetPosition(boundary)
        await applyShrink(boundary, failed, current.size >= prior)
      }
      return true
    })
    writeChain = task.catch(() => {})
    return task
  }

  return {
    file,
    openAtEnd,
    identity: () => openedIdentity,
    // 这个句柄背后的文件已经被换掉:之后的写入落在没人读的旧文件上,不该再推进当前代
    stale: () => replacedNotified === true,
    truncate,
    finishStartup,
    write,
    syncPosition,
    truncateGeneration: () => truncateGeneration,
    resetPosition,
    freeze,
    close,
    state,
    currentFileSize,
    // 只读快照:UI 与 Agent 读的 totalBytes 按 min(文件长度, 写入位置) 算
    writtenPosition: () => writtenPos,
    isFrozen: () => closed,
  }
}
