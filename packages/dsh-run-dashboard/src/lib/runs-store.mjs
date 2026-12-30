// 全局运行记录文件 `runs.json` 的读写。第 5 节的唯一出处。
// 全部工作区共用一份,按工作区分组的记录聚合在里面。读取按 `runId` 整条替换合并。

import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { recordFromDisk, recordToDisk } from './record.mjs'
import { isContainerTargetType } from './targets.mjs'

export const RUNS_FILE = 'runs.json'
export const RUNS_VERSION = 1

export const runsPathOf = (dataDir) => join(dataDir, RUNS_FILE)

// 空的基础结构
export function emptyStore() {
  return { version: RUNS_VERSION, runs: [] }
}

// 读运行记录文件。
// 读全局运行记录(r24 L85)。返回形状与损坏口径都按那一格:
//   { ok:true, records, dropped, missing }   dropped 是「按这一格不显示行」的条数
//   { ok:false, reason:'store/corrupted' }   只有整份文件才算坏:JSON 不合法、顶层不是对象、
//                                            version 比认识的版本新、runs 不是数组、同一个 configId 有两条及以上
// 单条记录的字段坏了**不算整份损坏**:按 L85 的封闭清单逐条兜底,兜不住的那一格(比如 runId 不是字符串)
// 跳过这一条并计数,不连累其余记录
export async function readRuns(dataDir) {
  const file = runsPathOf(dataDir)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, records: [], dropped: 0, missing: true }
    return { ok: false, reason: 'store/corrupted', detail: String(error?.code ?? error) }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: 'store/corrupted', detail: String(error?.message ?? error) }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'store/corrupted', detail: '顶层必须是对象' }
  }
  // 比插件认识的新版本:读不懂就不猜,整份算坏
  if (Number.isInteger(raw.version) && raw.version > RUNS_VERSION) {
    return { ok: false, reason: 'store/corrupted', detail: `version ${raw.version} 比认识的 ${RUNS_VERSION} 新` }
  }
  if (!Array.isArray(raw.runs)) {
    return { ok: false, reason: 'store/corrupted', detail: 'runs 必须是数组' }
  }
  const records = []
  const dropped = []
  const seenRunIds = new Set()
  // 回执绑定启动身份，外部日志轮换不影响托管范围的退出事实。
  const exits = new Map()
  // 日志归属随启动冻结，不是当前配置的属性。内部索引不进入运行摘要。
  const containers = new Map()
  // 目标类型随启动冻结:宿主重启时仅本地直接运行的任务需要按丢失句柄收口。
  const targets = new Map()
  if (Array.isArray(raw.runTargets)) {
    for (const item of raw.runTargets) {
      if (typeof item?.runId === 'string' && typeof item?.type === 'string') targets.set(item.runId, item)
    }
  }
  if (Array.isArray(raw.containerLogs)) {
    for (const item of raw.containerLogs) {
      if (typeof item?.runId === 'string') containers.set(item.runId, item)
    }
  }
  if (Array.isArray(raw.localExits)) {
    for (const item of raw.localExits) {
      if (typeof item?.runId === 'string') exits.set(item.runId, item)
    }
  }
  for (const [index, item] of raw.runs.entries()) {
    const parsed = recordFromDisk(item)
    // 缺少可读身份的单行可单列诊断。编号重复时无法判断哪一条仍控制进程，不能自动覆盖。
    if (parsed.ok === false) {
      dropped.push({ index, reason: parsed.reason })
      continue
    }
    if (seenRunIds.has(parsed.record.runId)) {
      return {ok:false, reason:'store/corrupted', detail:'runId-duplicate'}
    }
    seenRunIds.add(parsed.record.runId)
    // 主命令已过最后一道落盘闸门，宿主退出时不能再按纯准备记录删除。
    if (item.mainLaunchPending === true && ['starting', 'restarting'].includes(item.state)) parsed.record.mainLaunchPending = true
    // 准备日志截断失败时主命令从中间开始；未切换时整份文件都不能用于主命令等待。
    if (item.environmentPending === true) parsed.record.environmentPending = true
    if (Number.isSafeInteger(item.mainStartByte) && item.mainStartByte > 0) parsed.record.mainStartByte = item.mainStartByte
    if (Number.isSafeInteger(item.logEndByte) && item.logEndByte >= 0) parsed.record.logEndByte = item.logEndByte
    const target = targets.get(parsed.record.runId)
    if (target?.runSeq === parsed.record.runSeq && target.startedAt === parsed.record.startedAt && target.type !== '') {
      parsed.record.targetType = target.type
    }
    const container = containers.get(parsed.record.runId)
    if (container?.runSeq === parsed.record.runSeq && container.startedAt === parsed.record.startedAt && isContainerTargetType(container.type)) {
      parsed.record.containerLogType = container.type
      parsed.record.containerLogInData = container.inData === true
    }
    const receipt = exits.get(parsed.record.runId)
    if (parsed.record.state === 'stop-unconfirmed-live' && parsed.record.startedAt && receipt?.startedAt === parsed.record.startedAt) {
      parsed.record.localExitConfirmed = true
    }
    records.push(parsed.record)
  }
  const conflict = configConflict(records)
  if (conflict) return conflict
  return { ok: true, records, dropped, droppedCount: dropped.length, missing: false }
}

// 读取与合并写入共用同一唯一性检查。两份单独有效的快照，合并后也可能冲突。
export function configConflict(records) {
  const byConfig = new Map()
  for (const record of records) {
    const configId = typeof record.configId === 'string' && record.configId !== '' ? record.configId : null
    if (configId === null) continue
    const key = `${String(record.workspace ?? '')}\u0000${configId}`
    byConfig.set(key, (byConfig.get(key) ?? 0) + 1)
  }
  const conflicting = [...byConfig.entries()].filter(([, count]) => count > 1).map(([key]) => key.split('\u0000')[1])
  if (conflicting.length > 0) {
    return { ok: false, reason: 'config-duplicate', detail: conflicting }
  }
  return null
}

// 原子写:先写临时文件再重命名,任何时刻磁盘上是完整旧内容或完整新内容。
export async function writeRuns(dataDir, records, signal) {
  const file = runsPathOf(dataDir)
  await mkdir(dirname(file), { recursive: true })
  const runs = records.map(record => ({
    ...recordToDisk(record),
    ...(record.mainLaunchPending && ['starting', 'restarting'].includes(record.state) && { mainLaunchPending: true }),
    ...(record.environmentPending && { environmentPending: true }),
    ...(record.mainStartByte > 0 && { mainStartByte: record.mainStartByte }),
    ...(record.logEndByte != null && { logEndByte: record.logEndByte }),
  }))
  const payload = { version: RUNS_VERSION, runs }
  const runTargets = records.filter(record => typeof record.targetType === 'string' && record.targetType !== '' && record.startedAt)
  if (runTargets.length) payload.runTargets = runTargets.map(({ runId, runSeq, startedAt, targetType: type }) => ({
    runId, runSeq, startedAt, type,
  }))
  const containerLogs = records.filter(record => record.containerLogType)
  if (containerLogs.length) payload.containerLogs = containerLogs.map(({ runId, runSeq, startedAt, containerLogType: type, containerLogInData }) => ({
    runId, runSeq, startedAt, type, ...(containerLogInData ? { inData: true } : {}),
  }))
  const localExits = records.filter(record => record.state === 'stop-unconfirmed-live' &&
    record.startedAt && record.localExitConfirmed === true)
  if (localExits.length) payload.localExits = localExits.map(({ runId, startedAt }) => ({ runId, startedAt }))
  const text = `${JSON.stringify(payload, null, 2)}\n`
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, 'utf8')
    // 释放写权限时，旧实例可能正在写自己的临时文件。切换正式文件前再检查一次。
    signal?.throwIfAborted()
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    if (signal?.aborted) return { ok: false, reason: 'closed' }
    return { ok: false, reason: 'store/corrupted', detail: String(error?.code ?? error) }
  }
  return { ok: true }
}

// 按 runId 整条替换合并:磁盘上现有的记录与内存里的记录按 runId 合并,
// 磁盘上被外部删掉的不复活(内存里没有的才从磁盘补),内存里有的以内存为准。
// 这是「多个宿主进程同时打开同一个工作区」时避免互相覆盖的写法(见第 13 节已知边界)。
export function mergeRecords({ diskRecords, memoryRecords }) {
  const byId = new Map()
  for (const record of diskRecords) byId.set(record.runId, record)
  for (const record of memoryRecords) byId.set(record.runId, record)
  return [...byId.values()]
}
