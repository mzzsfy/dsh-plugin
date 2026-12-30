// 运行记录管理器:内存里那一份运行记录,以及它到磁盘的落盘、回灌与状态迁移。
// 第 5 节与第 6 节的接缝:状态机在 state.mjs,记录结构在 record.mjs,这里只管
// 「谁改、改成什么、什么时候落盘、改完通知谁」。
//
// 落盘的两个硬规则:
//   1. 运行记录文件损坏期间不写盘——读出来都不可信,写回去只会把别人的记录覆盖掉;
//      但已经在队列里的记录照常往下走,内存里的那份才是这一轮的唯一真相。
//   2. 拉起主命令之后的落盘失败不回滚进程:记录继续往前推,只是盘上停在最后一次写成功的那一版;
//      每一次状态变化都再试一次,成功一次就追上。

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'

import {
  applyAbandon,
  applyCarrierDirty,
  applyClearPoint,
  applyHostInterrupt,
  applyPromotion,
  applyRecoveredLocalStop,
  applyTerminal,
  createRecord,
  isInterruptible,
  isUnconfirmedRecord,
  isRemovedByHostInterrupt,
  prepareReuse,
  recordSummary,
  recordToDisk,
  RECORD_FIELDS,
} from './record.mjs'
import { monotonicNow } from './clock.mjs'
import { exitCodeOf, isTerminal, terminalStateOf } from './state.mjs'
import { configConflict, readRuns, writeRuns } from './runs-store.mjs'

// 生成 runId:UUID v4,与 configId 无关
export const newRunId = () => randomUUID()

// 同一编号、工作区与配置由 mergeDisk 核验。日志轮换不改变启动身份。
function sameLocalExit(record, disk) {
  return record.state === 'stop-unconfirmed-live' && disk?.localExitConfirmed === true &&
    disk.startedAt === record.startedAt && !disk.containerLogType && !record.containerLogType
}

// 全库回灌和按编号恢复使用同一判定：已经可能拉起的记录必须有退出证据才能释放。
function restoredRecord(record) {
  if (record.targetType === 'local' && (record.mainLaunchPending || isInterruptible(record.state) || isUnconfirmedRecord(record))) {
    return applyRecoveredLocalStop(record)
  }
  if (record.mainLaunchPending || isInterruptible(record.state)) return applyHostInterrupt(record)
  return isRemovedByHostInterrupt(record.state) ? null : record
}

// 校正的「变了没有」按落盘字段判:两份记录先各自规整到落盘形态(RECORD_FIELDS 封闭,
// 内存里的 readyAt 等非落盘字段不参与),再逐字段比对。字段数不同视为不同,缺失按 undefined 处理
function diskEqual(a, b) {
  if (a === undefined || b === undefined) return false
  const left = recordToDisk(a)
  const right = recordToDisk(b)
  for (const key of RECORD_FIELDS) {
    if (left[key] !== right[key]) return false
  }
  return true
}

// 落盘重试:单次尝试的上界与退避步长。重试只发生在下一次状态变化之前,
// 不另开定时器——一个停住的记录不该在后台悄悄改盘
export const PERSIST_RETRY_SLICE_MS = 500

/**
 * 事件:
 *   'record' 记录新增或状态变化,载荷是新旧两份记录
 *   'removed' 记录消失,载荷是 runId 与原因
 */
export function createRunStore({ dataDir, logPathOf, now = () => new Date().toISOString(), readyAt = monotonicNow }) {
  const emitter = new EventEmitter()
  /** @type {Map<string, object>} */
  let records = new Map()
  let loaded = false
  let corrupted = null
  // 损坏的具体原因(config-duplicate 与 store/corrupted 是两件事)与被丢掉的记录条数
  let corruptedDetail = null
  let droppedCount = 0
  let persistChain = Promise.resolve()
  // 已排入写链的落盘任务:调用方先时给出返回、后续再等真实落盘时用
  const persistPending = new Set()
  const writes = new AbortController()
  // 本进程删掉的 runId:合并时不许从磁盘复活
  const tombstones = new Set()
  // 盘上那一版与内存不一致:下一次状态变化时再试一次落盘
  let stale = false
  // 落盘结果:ok / corrupted(运行记录文件损坏,不写)/ failed(写不进去)
  let lastPersist = { ok: true }

  const emitRecord = (prev, next) => {
    if (next !== null && next !== undefined) tombstones.delete(next.runId)
    emitter.emit('record', prev, next)
  }

  // 落盘:读盘合并 → 整文件原子替换。串行化,否则后完成的会用旧快照覆盖新结果
  function mergeDisk(disk) {
    if (!disk.ok) return disk
    const rows = new Map()
    for (const row of disk.records) {
      if (tombstones.has(row.runId)) continue
      const local = records.get(row.runId)
      if (local && (local.configId !== row.configId || local.workspace !== row.workspace)) {
        return { ok: false, reason: 'store/corrupted', detail: 'runId-identity-conflict' }
      }
      rows.set(row.runId, row)
    }
    for (const [id, row] of records) {
      // 原宿主可能在上次读取后才确认退出；普通落盘不能用旧内存快照抹掉回执。
      rows.set(id, sameLocalExit(row, rows.get(id)) ? { ...row, localExitConfirmed: true } : row)
    }
    return configConflict(rows.values()) ?? { ok: true, rows }
  }

  async function persistOnce(firstClearId, restart) {
    const previous = persistChain
    let release
    persistChain = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      if (writes.signal.aborted) return { ok: false, reason: 'closed' }
      if (corrupted !== null) {
        stale = true
        return { ok: false, reason: 'store/corrupted' }
      }
      const disk = await readRuns(dataDir)
      const merged = mergeDisk(disk)
      if (!merged.ok) {
        // 读盘失败说明文件在这期间坏了:此后一律不写,直到重新 load 成功。
        // 原因原样留着:config-duplicate 与 store/corrupted 对用户是两句不同的话
        corrupted = merged.reason ?? 'store/corrupted'
        corruptedDetail = merged.detail ?? null
        stale = true
        return { ok: false, reason: corrupted, detail: corruptedDetail }
      }
      droppedCount = disk.droppedCount ?? 0
      const byId = merged.rows
      const pending = byId.get(firstClearId)
      if (pending) byId.set(firstClearId, { ...pending, cleared: true })
      // 重启意图先写盘，不能让退出回调在写入成功前看到它。
      if (restart) {
        const current = records.get(restart.runId)
        if (current?.state === 'running') {
          byId.set(current.runId, { ...current, ...restart.patch })
        }
      }
      const finalRecords = [...byId.values()]
      const result = await writeRuns(dataDir, finalRecords, writes.signal)
      if (result.ok === false) {
        stale = true
        return { ok: false, reason: 'internal', detail: result.detail }
      }
      // 首次截断后，只有落盘成功才向读取者发布 cleared。
      const current = records.get(firstClearId)
      if (pending && current && current.runSeq === pending.runSeq && !current.cleared) {
        const next = { ...current, cleared: true }
        records.set(firstClearId, next)
        emitRecord(current, next)
      }
      stale = false
      return { ok: true }
    } finally {
      release()
    }
  }

  return {
    on(event, listener) {
      emitter.on(event, listener)
      return () => emitter.off(event, listener)
    },

    // 从磁盘读入。返回 { ok, corrupted, reason, droppedCount }
    // reason 与 droppedCount 要一直带到对外快照:`config-duplicate` 与「丢了几条」是给用户看的,
    // 在内存层丢掉它们,上层就只能把损坏说成笼统的 store/corrupted、把丢行说成没有
    async load() {
      const result = await readRuns(dataDir)
      if (result.ok === false) {
        corrupted = result.reason ?? 'store/corrupted'
        corruptedDetail = result.detail ?? null
        loaded = false
        return { ok: false, corrupted, reason: corrupted, detail: corruptedDetail }
      }
      records = new Map(result.records.map((record) => [record.runId, record]))
      loaded = true
      corrupted = null
      corruptedDetail = null
      droppedCount = result.droppedCount ?? 0
      stale = false
      return { ok: true, corrupted: null, reason: null, droppedCount }
    },

    // 损坏恢复后的内存对磁盘校正(需求 r24 L82:面板重新加载那次的同一规则)。
    // 读盘与合并一次完成:读不出(整份仍损坏)按损坏态原样保留并返回 ok:false;
    // 成功则同一次清掉损坏标记,合并口径与 persistOnce 一致——
    // 本进程内存快照整条覆盖磁盘上同 runId,本进程删过的(tombstonedIds)从磁盘上抹掉,
    // 磁盘上本进程不认识的记录保留(另一个宿主进程写的)。
    // changed 带被内存覆盖或新追加的 runId:上层据此逐条补发状态帧(按内存追认,
    // 不是新发生的变化);erased 带被抹掉的 runId,同属追认,不发任何帧
    async reload() {
      const result = await readRuns(dataDir)
      const merged = mergeDisk(result)
      if (!merged.ok) {
        corrupted = merged.reason ?? 'store/corrupted'
        corruptedDetail = merged.detail ?? null
        loaded = false
        return { ok: false, reason: corrupted, detail: corruptedDetail, changed: [], erased: [] }
      }
      const owned = new Set(records.keys())
      const diskById = new Map(result.records.map((record) => [record.runId, record]))
      const changed = [...owned].filter(id => !diskById.has(id) || !diskEqual(diskById.get(id), records.get(id)))
      const erased = [...diskById.keys()].filter(id => !merged.rows.has(id))
      records = merged.rows
      loaded = true
      corrupted = null
      corruptedDetail = null
      droppedCount = result.droppedCount ?? 0
      stale = false
      return { ok: true, changed, erased, owned }
    },

    // 只接回指定记录。读盘期间可能已清理、重跑或有其他调用完成恢复，合并与选取之间不能让出执行权。
    async restoreOne({ workspace, runId, configId }) {
      const disk = await readRuns(dataDir)
      const merged = mergeDisk(disk)
      if (!merged.ok) return { ok: false, code: 'store/corrupted', store: 'runs' }
      const row = runId !== undefined ? merged.rows.get(runId)
        : [...merged.rows.values()].find(item => item.workspace === workspace && item.configId === configId)
      if (!row) return { ok: true, record: null }
      if (row.workspace !== workspace) return { ok: false, code: 'workspace/unavailable', reason: 'workspace-mismatch' }
      // 已损坏的整库只有先校验目标归属、再走原校正流程才能恢复写入。
      if (corrupted) return { ok: true, record: row, needsReload: true }
      const current = records.get(row.runId)
      if (current) return { ok: true, record: current, localExitConfirmed: row.localExitConfirmed === true }
      const record = restoredRecord(row)
      if (!record) return { ok: true, record: null }
      this.replace(record)
      return { ok: true, record, restored: true }
    },

    // 磁盘状态快照:损坏时带 reason(可能是 config-duplicate),正常时带被丢掉的条数
    runsState() {
      if (corrupted !== null) return { ok: false, reason: corrupted, detail: corruptedDetail }
      return { ok: true, runs: [...records.values()], droppedCount }
    },

    closeWrites() {
      writes.abort()
    },

    // 落盘。调用方按第一次尝试的结果决定成败;失败之后再调一次就是重试。
    // 拉起之前的事务用 persist 的返回决定事务成败,拉起之后的每一次状态变化也调它,
    // 失败一次成功一次就追上
    async persist(firstClearId, restart) {
      const run = persistOnce(firstClearId, restart).then((result) => {
        lastPersist = result
        return result
      })
      persistPending.add(run)
      try {
        return await run
      } finally {
        persistPending.delete(run)
      }
    },

    // 等已入队的落盘写完成,不另排队:不产生新写,也不掩盖漏写
    async drainPersist() {
      let pending = [...persistPending]
      while (pending.length > 0) {
        await Promise.all(pending)
        pending = [...persistPending]
      }
    },

    // 下一次状态变化时的补试:盘上还落后就再写一次,追上就停
    async retryIfStale() {
      if (stale === false) return { ok: true, skipped: true }
      return this.persist()
    },

    lastPersistResult: () => lastPersist,
    isStale: () => stale,

    markStale() {
      stale = true
    },

    isCorrupted: () => corrupted !== null,
    isLoaded: () => loaded,

    // 全部记录(按 runId 稳定顺序)
    all() {
      return [...records.values()].sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
    },

    byRunId(runId) {
      return records.get(runId) ?? null
    },

    // 按工作区查:configId 只在一个工作区里唯一(r24 L665)
    byConfigId(configId, workspace) {
      return [...records.values()].find((record) => record.configId === configId && record.workspace === workspace) ?? null
    },

    byWorkspace(workspace) {
      return this.all().filter((record) => record.workspace === workspace)
    },

    unconfirmed() {
      return this.all().filter((record) => record.state === 'stop-unconfirmed-live' || record.state === 'stop-unconfirmed-cleanup')
    },

    // 唤醒补探测的对象:running、stopping 与两种未确认态
    probeable() {
      return this.all().filter((record) => ['running', 'stopping', 'stop-unconfirmed-live', 'stop-unconfirmed-cleanup'].includes(record.state))
    },

    // list 与 scan 共用的摘要
    summaries() {
      return this.all().map((record) => recordSummary(record, { logPath: logPathOf(record) }))
    },

    // 新建一条排队中的记录
    create({ configId, workspace }) {
      const record = createRecord({ runId: newRunId(), configId, workspace, now: now(), readyAt: readyAt() })
      records.set(record.runId, record)
      emitRecord(null, record)
      return record
    },

    // 直接替换整条记录(内部用,调用方负责语义正确)
    replace(next) {
      const prev = records.get(next.runId) ?? null
      records.set(next.runId, next)
      emitRecord(prev, next)
      return next
    },

    // 更新记录的部分字段
    update(runId, patch) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const next = { ...prev, ...patch }
      if (isTerminal(next.state)) {
        next.exitCode = exitCodeOf(next.exitCode)
        next.restartTransaction = null
        next.stopDeadline = null
      }
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 清空点:runSeq 加一(或首次保持 1)、cleared 置真、写失败五个字段归零
    applyClearPoint(runId, deferFirstClear = false) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const next = applyClearPoint(prev, { now: now() })
      if (deferFirstClear && !prev.cleared) next.cleared = false
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 同一配置只保留一个槽位。继承清空点之前的日志归属，不复用控制身份。
    replaceInstance(runId, successor = newRunId()) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const next = { ...prepareReuse(prev, { readyAt: readyAt() }), runId: successor, localExitConfirmed: false }
      records.delete(runId)
      tombstones.add(runId)
      records.set(successor, next)
      emitRecord(prev, next)
      return next
    },

    // 落终态:按退出码与中断归属判定。这一代到此结束,写失败的五个字段随同一次落盘归零
    toTerminal(runId, { interrupted = false, stopAccepted = false, exitCode = undefined, failureMark = null }) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const code = exitCodeOf(exitCode)
      const state = terminalStateOf({ interrupted, stopAccepted, exitCode: code })
      const next = { ...applyTerminal(prev, { state, failureMark, exitCode: code }), interruptedFrom: null }
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 未确认记录按归属表推进到已确认终态(五种推进路径共用)
    promote(runId, facts) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      if (prev.state !== 'stop-unconfirmed-live' && prev.state !== 'stop-unconfirmed-cleanup') return prev
      const next = applyPromotion(prev, facts)
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 进程已退出但承载没清理完:live 推进到 cleanup,已是 cleanup 的保持原状
    toCarrierDirty(runId) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const next = applyCarrierDirty(prev)
      if (next === prev) return prev
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 放弃确认:一律 failed-exit 并带失败标记,不看归属表
    abandon(runId) {
      const prev = records.get(runId)
      if (prev === undefined) return null
      const next = applyAbandon(prev)
      records.set(runId, next)
      emitRecord(prev, next)
      return next
    },

    // 删除记录(取消排队、准备中断、清理)
    remove(runId, reason = 'cleared') {
      const prev = records.get(runId)
      if (prev === undefined) return null
      records.delete(runId)
      tombstones.add(runId)
      emitter.emit('removed', runId, reason, prev)
      return prev
    },

    // 宿主中断的回灌(第一步):本地直接运行落 stopped;其他准备中的记录删除,
    // running / stopping 落 live 并把中断前状态写进 interruptedFrom;未确认态不退化;
    // 已确认终态原样回灌。
    // 第二步(探测)在服务层做,中间态只存在于回灌流程内部,不发状态帧
    restoreAfterHostRestart(owned = new Set()) {
      const changes = []
      for (const [runId, record] of [...records]) {
        if (owned.has(runId)) continue
        const next = restoredRecord(record)
        if (!next) {
          this.remove(runId, 'host-interrupted')
          changes.push({ runId, action: 'removed', state: record.state })
          continue
        }
        if (next !== record) {
          records.set(runId, next)
          emitRecord(record, next)
          changes.push({ runId, action: 'to-live', state: record.state })
          continue
        }
        // 已处于两种未确认态的:不退化,原样保留;已确认终态:原样回灌
      }
      return changes
    },

    // 清空全部(卸载)
    clear() {
      records = new Map()
    },
  }
}
