// 已加载工作区的列表行可见性与临时显示。
//
// 已加载工作区只认传入的 loaded;它的异常态决定前置例外是否生效。

import { isConfirmedTerminal } from '../lib/state.mjs'

// 文件级损坏与迁移两档:总表对配置行与「配置存在的已确认终态记录」不给结论
const BLOCKING_REASONS = Object.freeze(['config-corrupted', 'migration-failed', 'migration-collision'])
// 迁移失败:这个工作区的全部记录行都显示、显示名退回 configId
const MIGRATION_REASONS = Object.freeze(['migration-failed', 'migration-collision'])

export const ANOMALY = Object.freeze({
  NONE: 'none',
  STORE_CORRUPTED: 'store-corrupted',
  CONFIG_CORRUPTED: 'config-corrupted',
  MIGRATION_FAILED: 'migration-failed',
  MIGRATION_COLLISION: 'migration-collision',
  TARGET_UNREACHABLE: 'target-unreachable',
  NOT_WRITABLE: 'not-writable',
})

// 「工作区不可写」是五种状态的合称:共用同一份置灰清单,各态的差别只在哪几项成立、悬停说哪一句
export const NOT_WRITABLE_STATES = Object.freeze([
  ANOMALY.CONFIG_CORRUPTED,
  ANOMALY.MIGRATION_FAILED,
  ANOMALY.MIGRATION_COLLISION,
  ANOMALY.TARGET_UNREACHABLE,
  ANOMALY.NOT_WRITABLE,
])

export const blocksConfigRows = (anomaly) => BLOCKING_REASONS.includes(anomaly)
export const isMigrationAnomaly = (anomaly) => MIGRATION_REASONS.includes(anomaly)
export const isNotWritable = (anomaly) => NOT_WRITABLE_STATES.includes(anomaly)

// 记录属于已加载工作区:判据是记录里的 workspace 等于已加载工作区的路径
export const ownsRecord = (record, loadedPath) =>
  typeof loadedPath === 'string' && loadedPath !== '' && record?.workspace === loadedPath

/**
 * 第 3 条:记录属于已加载工作区、配置存在。
 *   record     :这条配置当前那条记录;没有记录时传 null(配置行)
 *   config     :配置(判 hidden)
 *   showHidden :「显示全部隐藏配置」开关
 *   anomaly    :已加载工作区的异常态
 *   retained   :异常态下内存里最近一次成功读取留下的隐藏标记;读取时这条配置不在,退回未隐藏
 */
export function configRowVisibility({ record, config, showHidden = false, anomaly = ANOMALY.NONE, retained = null }) {
  const hidden = config === null || config === undefined ? retained?.hidden === true : config.hidden === true
  // 迁移失败:全部记录行都显示,显示名退回 configId
  if (isMigrationAnomaly(anomaly)) return { show: true, reason: 'migration', hidden, nameOfRecord: true }
  if (record === null || record === undefined) {
    if (hidden === false) return { show: true, reason: 'no-record', hidden, nameOfRecord: false }
    return showHidden
      ? { show: true, reason: 'no-record-shown-hidden', hidden, nameOfRecord: false }
      : { show: false, reason: 'hidden', hidden, nameOfRecord: false }
  }
  // 活动态与两种未确认态:始终显示,不看隐藏开关;隐藏标记仍在,行上以弱化样式标识
  if (isConfirmedTerminal(record.state) === false) return { show: true, reason: 'active', hidden, nameOfRecord: false }
  if (hidden === false) return { show: true, reason: 'terminal', hidden, nameOfRecord: false }
  return showHidden
    ? { show: true, reason: 'terminal-shown-hidden', hidden, nameOfRecord: false }
    : { show: false, reason: 'hidden-terminal', hidden, nameOfRecord: false }
}

/**
 * 第 0 条前置例外:已加载工作区处于文件级损坏时,配置行与配置存在的已确认终态记录行都按不显示;
 * 迁移失败改由迁移那一档接管(全部记录行显示),活动态、未确认态记录与孤儿记录仍按第 2、3 条显示。
 */
export function blocksRow({ record, anomaly }) {
  if (blocksConfigRows(anomaly) === false) return false
  if (isMigrationAnomaly(anomaly)) return false
  if (record === null || record === undefined) return true
  return isConfirmedTerminal(record.state) === true
}

/**
 * 临时显示:选择指着一条现存记录,而按总表此刻不该显示。
 *   inWorkspace   行不属于已加载工作区(路径不同)
 *   groupCollapsed行所在的用户分组此刻折叠
 * 返回 { temp, expandGroup }:
 *   expandGroup 已加载工作区的行所在分组折叠:显示上的展开,不改文件
 */
export function temporaryVisibility({ normalVisible, inWorkspace, groupCollapsed }) {
  if (normalVisible === true) return { temp: false, expandGroup: false }
  if (inWorkspace === true) return { temp: true, expandGroup: false }
  return { temp: true, expandGroup: groupCollapsed === true }
}
