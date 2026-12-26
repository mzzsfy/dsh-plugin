// 列表区的会话状态(页面会话级,刷新即丢)与「行归属汇总」。
//
// 归属判据统一是「记录里的 workspace 等于已加载工作区的当前工作区路径」。

import { idleRowOf } from './format.js'
import { dockerServerFailureText } from '../client-docker-servers.js'
import { ANOMALY, blocksRow, configRowVisibility } from './visibility.js'
import { countsAsPendingConfirmation, countsAsRunning, isConfirmedTerminal } from '../lib/state.mjs'
import { onceRecord } from '../model/once.js'

export function createListState() {
  return {
    // 「显示全部隐藏配置」:只管当前已加载工作区,切到另一工作区时关闭
    showHidden: false,
    // 进程内一次性任务分组的本地折叠;不写入账本
    ephemeralCollapsed: new Set(),
    // 已加载工作区的用户分组折叠:只兜住「列表里出现的其他工作区」的分组,
    // 当前工作区的分组折叠走账本持久化(writeGroupCollapsed),这里只是视图态
    wsCollapsed: new Map(),
  }
}

// 列表区顶部同类提示的收纳阈值:超过 5 条收进「还有 N 条」
export const NOTICE_KEEP = 5

/**
 * 提示收纳:同类提示按 key 放进同一条,超过阈值时只显示最近 5 条,其余收进「还有 N 条」。
 * 展开状态按 key 记,重新读取时保留(它不属于提示内容)。
 * 返回 [{ key, items, shown, hiddenCount, expanded }]
 */
export function packNotices(list, { expanded = new Map() } = {}) {
  return (list ?? []).map((item) => {
    const isOpen = expanded.get(item.key) === true
    const shown = isOpen ? item.texts : item.texts.slice(-NOTICE_KEEP)
    return {
      key: item.key,
      items: shown,
      hiddenCount: item.texts.length - shown.length,
      expanded: isOpen,
    }
  })
}

// 选择:选中的是记录(runId 非空)还是配置(runId 为空、configId 非空)
export const selectionOf = (page) => ({ workspacePath: page.selectedWorkspacePath, runId: page.selectedRunId, configId: page.selectedConfigId })

/**
 * 选择消失表(r24 L503-L519),命中顺序固定:「记录被删」「配置被删」「其余」取第一条。
 *   workspacePath :选择属于哪个工作区(选择时记的那一个)
 *   runs          :该工作区此刻的运行记录
 *   configIds     :该工作区此刻的配置
 * 返回下一次的选择 { workspacePath, runId, configId } | null
 *   - 记录还在:选择不动
 *   - 记录被删/被清理而配置仍在:回落到该 configId(日志区显示「配置尚无记录」)
 *   - 记录被删而配置也删了,但这条配置名下还有别的未清理记录:切到那条(孤儿记录的 runId)
 *   - 配置被删而名下没有未清理记录:回到未选中
 *   - 表外情形一律不动
 */
export function nextSelection({ workspacePath, runId, configId, runs = [], configIds = new Set() }) {
  const records = runs ?? []
  if (runId !== null && runId !== undefined) {
    const still = records.find((record) => record.runId === runId)
    if (still !== undefined) return { workspacePath, runId, configId: recordConfigOf(still) }
    // 记录被删:配置仍在就回落到配置
    const sameConfig = configId === null || configId === undefined
      ? null
      : records.find((record) => record.configId === configId) ?? null
    if (configId !== null && configId !== undefined && configIds.has(configId)) {
      return { workspacePath, runId: null, configId }
    }
    // 记录与配置都没了,但这条配置名下还有别的未清理记录:选择切到那条孤儿记录
    if (sameConfig !== null) return { workspacePath, runId: sameConfig.runId, configId: recordConfigOf(sameConfig) }
    return null
  }
  if (configId === null || configId === undefined) return null
  // 配置行出现第一条记录后改选它，包括断线期间的启动和删除配置后留下的孤儿。
  const record = records.find((item) => item.configId === configId) ?? null
  if (record !== null) return { workspacePath, runId: record.runId, configId: recordConfigOf(record) }
  return configIds.has(configId) ? { workspacePath, runId: null, configId } : null
}

const recordConfigOf = (record) => (typeof record?.configId === 'string' ? record.configId : null)

// 一次行操作被拒:原因只记在发起对象上,同一条配置连续被拒时新的覆盖旧的
export function rejectOf({ configId, label, result }) {
  const code = typeof result?.code === 'string' ? result.code : 'internal'
  const reason = typeof result?.reason === 'string' && result.reason !== '' ? result.reason : null
  if (reason === 'invalid-remote-directory') return { configId, label, code, reason, text: '请填写远端绝对目录或项目内相对目录，不能使用本机盘符' }
  if (reason === 'project-unavailable') return { configId, label, code, reason, text: result.detail || '项目交付失败，请检查本地文件清单和远程环境。' }
  if (code === 'target/unavailable' && reason === 'placeholder' && typeof result.detail === 'string') {
    return { configId, label, code, reason, text: dockerServerFailureText({ reason: result.detail }) }
  }
  return { configId, label, code, reason, text: reason === null ? code : `${code}：${reason}` }
}

/**
 * 行归属汇总(可见性总表)。已加载工作区为空时,全部记录都算其他工作区。
 *   loaded    :{ id, path, title } | null
 *   configs   :已加载工作区的配置
 *   runs      :全局运行记录(可能含坏记录)
 *   anomaly   :已加载工作区异常态
 *   list      :createListState() 的实例
 *   selected  :{ workspacePath, runId, configId } | null
 * 返回 { configRows, orphans, others, otherCounts, missingCount }:
 *   configRows :[{ kind, config, record, recordId, visible, temp, nameOfRecord, inGroup, renamed }]
 *   orphans    :[{ record, visible: true, nameOfRecord }]
 *   others     :[{ path, records: [{ record, temp }] }]，仅含可见的外区任务
 *   otherCounts:运行数与待确认数分开汇总，不计临时保留的选择
 *   missingCount:关键字段缺失或重复、不显示行的记录数
 */
export function listPlanOf({ loaded, configs = [], runs = [], anomaly = ANOMALY.NONE, list, selected = null }) {
  const workspacePath = loaded?.path ?? null
  const configIds = new Set((configs ?? []).map((config) => config.configId))
  const recordOfConfig = new Map()
  const orphanRecords = []
  const groups = new Map()
  const otherCounts = { running: 0, pending: 0 }
  const selectedRunId = selected?.runId ?? null
  const selectedConfigId = selected?.configId ?? null
  const selectedHit = (runId) => selectedRunId !== null && selectedRunId === runId
  const seenRunIds = new Set()
  let missingCount = 0
  for (const record of runs ?? []) {
    const runId = typeof record?.runId === 'string' && record.runId !== '' ? record.runId : null
    const configId = typeof record?.configId === 'string' && record.configId !== '' ? record.configId : null
    // 关键字段缺失或重复:不显示行,计入计数提示;runId 被直接调用时照常可用
    if (runId === null || configId === null || seenRunIds.has(runId)) {
      missingCount += 1
      continue
    }
    seenRunIds.add(runId)
    const owner = typeof record.workspace === 'string' && record.workspace !== '' ? record.workspace : null
    if (owner === null) {
      missingCount += 1
      continue
    }
    if (workspacePath !== null && owner === workspacePath) {
      if (configIds.has(configId) === false) {
        orphanRecords.push(record)
        continue
      }
      if (recordOfConfig.has(configId)) {
        // 同一配置出现两条记录:只留第一条,另一条计入缺失计数
        missingCount += 1
        continue
      }
      recordOfConfig.set(configId, record)
      continue
    }
    // 已选任务停止后，保留这一行及其日志，改选后再移除。
    const running = countsAsRunning(record.state)
    const pending = countsAsPendingConfirmation(record.state)
    const temp = !running && !pending
    if (temp && (selected?.workspacePath !== owner || !selectedHit(runId))) continue
    if (running) otherCounts.running += 1
    if (pending) otherCounts.pending += 1
    if (!groups.has(owner)) groups.set(owner, { path: owner, records: [] })
    groups.get(owner).records.push({ record, temp })
  }

  const configRows = (configs ?? []).map((config) => {
    const record = config.ephemeral === true ? onceRecord(config, workspacePath) : recordOfConfig.get(config.configId) ?? null
    const plan = configRowVisibility({ record, config, showHidden: list?.showHidden === true, anomaly })
    const blocked = blocksRow({ record, anomaly })
    const visible = plan.show === true && blocked === false
    // 临时显示第一、三种:选中的记录行此刻按总表不可见,或选择指着这条没有记录的隐藏配置
    const here = workspacePath !== null && selected?.workspacePath === workspacePath
    const selectedThis = here === true && (record !== null
      ? selectedHit(record.runId)
      : selectedRunId === null && selectedConfigId !== null && selectedConfigId === config.configId)
    const temp = visible === false && selectedThis === true
    return {
      kind: 'config',
      config,
      record,
      // 行上的显示名:配置显示名,缺省退回配置名或 configId;迁移失败时退回 configId
      label: plan.nameOfRecord === true
        ? String(config.configId)
        : (config.label ?? config.name ?? String(config.configId)),
      recordId: record?.runId ?? idleRowOf(config).runId,
      visible: visible === true || temp === true,
      temp,
      // 迁移失败时显示名退回 configId
      nameOfRecord: plan.nameOfRecord === true,
      inGroup: typeof config.group === 'string' && config.group.trim() !== '' ? config.group.trim() : null,
      collapsedAt: null,
    }
  })

  const orphans = orphanRecords.map((record) => ({ record, visible: true, nameOfRecord: false, temp: false }))

  return { configRows, orphans, others: [...groups.values()], otherCounts, missingCount }
}

/** 已删除配置的孤儿记录清理计划:只有已确认终态的记录能被清理,其余留给用户处理 */
export function orphanCleanupOf(orphans = []) {
  const clearableRunIds = []
  let blocked = 0
  for (const orphan of orphans) {
    const record = orphan?.record
    if (isConfirmedTerminal(record?.state) === true && typeof record?.runId === 'string') clearableRunIds.push(record.runId)
    else blocked += 1
  }
  return { clearableRunIds, blocked, total: clearableRunIds.length + blocked }
}
