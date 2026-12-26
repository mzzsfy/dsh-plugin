// 列表区的会话状态(页面会话级,刷新即丢)与「行归属汇总」。
//
// 这里只放纯数据与纯函数:开关、折叠标记、归零顺序、出现过的工作区都与 React 无关,
// 组件只负责按它们渲染。归属判据统一是「记录里的 workspace 等于已加载工作区的当前工作区路径」。

import { idleRowOf, otherWorkspaceCounts } from './format.js'
import { dockerServerFailureText } from '../client-docker-servers.js'
import { ANOMALY, blocksRow, configRowVisibility, otherWorkspaceRowVisibility } from './visibility.js'
import { isConfirmedTerminal } from '../lib/state.mjs'
import { onceRecord } from '../model/once.js'

export function createListState() {
  return {
    // 「显示全部隐藏配置」:只管当前已加载工作区,切到另一工作区时关闭
    showHidden: false,
    // 其他工作区的「显示已停止」,按工作区路径各自独立
    showStopped: new Map(),
    // 进程内一次性任务分组的本地折叠;不写入账本
    ephemeralCollapsed: new Set(),
    // 其他工作区分组头的「已收起」标记,按工作区路径记;初值是没有标记(展开)
    collapsed: new Map(),
    // 已加载工作区的用户分组折叠:只兜住「列表里出现的其他工作区」的分组,
    // 当前工作区的分组折叠走账本持久化(writeGroupCollapsed),这里只是视图态
    wsCollapsed: new Map(),
    // 归零分组头的出现顺序:路径数组,队首是最早归零的那个
    zeroOrder: [],
    // 出现过分组头的其他工作区:出现过之后归零不消失,页面会话结束才清
    seen: new Set(),
    // 本页面会话里当过已加载工作区的工作区路径
    wasLoaded: new Set(),
    // 「显示已停止」的分组头展开条(「还有 N 个工作区已全部停止」)是否展开
    zeroedBarOpen: false,
  }
}

// 一个工作区成为已加载工作区:它的折叠标记作废,分组头与「出现过」资格一并消失,
// 变回其他工作区时按「第一次出现」处理
export function noteLoaded(list, path) {
  if (typeof path !== 'string' || path === '') return list
  if (list.wasLoaded.has(path) === true && list.collapsed.has(path) === false) return list
  const wasLoaded = new Set(list.wasLoaded)
  wasLoaded.add(path)
  const collapsed = new Map(list.collapsed)
  collapsed.delete(path)
  const zeroOrder = list.zeroOrder.filter((item) => item !== path)
  const showStopped = new Map(list.showStopped)
  showStopped.delete(path)
  return { ...list, wasLoaded, collapsed, zeroOrder, showStopped }
}

// 归零集合的一次重算(集合每次变化都调用):
//   zeroed  :此刻运行数与待确认数都为 0 的工作区路径(与「显示已停止」开关无关)
//   present :此刻有分组头可显示的工作区路径
// 队首是最早归零的。新归零的排到队尾;脱离归零集合(又有运行中或待确认)的删掉,重新归零按新时刻排队
export function refreshZeroOrder(list, { zeroed, present }) {
  const zeroSet = new Set([...zeroed].filter((path) => present.has(path)))
  const kept = list.zeroOrder.filter((path) => zeroSet.has(path))
  const added = [...zeroSet].filter((path) => kept.includes(path) === false)
  return { ...list, zeroOrder: [...kept, ...added] }
}

// 页面会话里「出现过」的资格:分组头第一次出现就记一笔,归零之后不会因为集合变化丢失
export function noteSeen(seen, path) {
  if (seen.has(path)) return seen
  const next = new Set(seen)
  next.add(path)
  return next
}

// 布尔集合的切换(开关与折叠标记共用):返回新集合,不改原 Map
export function toggledMap(map, key) {
  const next = new Map(map)
  if (next.has(key)) next.delete(key)
  else next.set(key, true)
  return next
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
 * 返回 { configRows, orphans, others, missingCount }:
 *   configRows :[{ kind, config, record, recordId, visible, temp, nameOfRecord, inGroup, renamed }]
 *   orphans    :[{ record, visible: true, nameOfRecord }]
 *   others     :[{ path, records: [{ record, visible, temp }], counts }]
 *   missingCount:关键字段缺失或重复、不显示行的记录数
 */
export function listPlanOf({ loaded, configs = [], runs = [], anomaly = ANOMALY.NONE, list, selected = null }) {
  const workspacePath = loaded?.path ?? null
  const configIds = new Set((configs ?? []).map((config) => config.configId))
  const recordOfConfig = new Map()
  const orphanRecords = []
  const groups = new Map()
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
    if (groups.has(owner) === false) groups.set(owner, [])
    groups.get(owner).push(record)
  }

  const selectedRunId = selected?.runId ?? null
  const selectedConfigId = selected?.configId ?? null
  const selectedHit = (runId) => selectedRunId !== null && selectedRunId === runId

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

  const others = [...groups.entries()].map(([path, records]) => {
    const elsewhere = workspacePath === null || selected?.workspacePath !== workspacePath
    const rows = records.map((record) => {
      const plan = otherWorkspaceRowVisibility({ record, showStopped: list?.showStopped?.get(path) === true })
      const temp = plan.show === false && elsewhere === true && selectedHit(record.runId) === true
      return { record, visible: plan.show === true || temp === true, temp }
    })
    return {
      path,
      records: rows,
      // 两个数只数普通行:临时显示的行不计入
      counts: otherWorkspaceCounts(rows.filter((row) => row.temp === false).map((row) => row.record)),
      hasTemp: rows.some((row) => row.temp === true),
    }
  })
  return { configRows, orphans, others, missingCount }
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
