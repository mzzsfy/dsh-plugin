// 读取失败提示与恢复入口(需求第 2 节 L68/L74/L80,第 3 节 L240-L250,第 5 节 L269)。
//
// 三个固定的恢复动作按细分原因取显示名;目标不可访问不带三个动作,只有那一句指引。
// 这里只算文案与按钮表,不碰 DOM、不发请求。

import { ANOMALY } from './visibility.js'

export const READ_FAILURE_TITLE = '读取工作区失败'
export const TARGET_UNREACHABLE_TITLE = '工作区目录不可访问'
export const TARGET_UNREACHABLE_HINT = '目录恢复可访问后，执行重新加载工作区即可恢复'
export const MIGRATION_HINT = '修复旧配置文件后执行重新加载工作区将自动重试迁移'

// 细分原因 → 那一句原因(L240 表格按 reason 取显示名)
const REASON_TEXT = Object.freeze({
  'syntax-error': '文件语法错误',
  'shape-invalid': '结构不合法',
  'order-invalid': '配置顺序字段不合法',
  'label-collision': '任务文件里有同名任务',
  'version-too-new': '文件版本过新',
  'txn-regressed': '事务序号倒退',
  'duplicate-entry': '数组里有重复元素',
  'tasks-file-missing': '任务文件缺失',
  'storage-path-invalid': '.vscode 位置不能当目录来读',
  'migration-failed': '旧配置迁移失败',
  'migration-collision': '迁移产物撞名',
})

const FILE_ACTIONS = Object.freeze([
  Object.freeze({ id: 'retry', label: '重新解析并重试' }),
  Object.freeze({ id: 'open-files', label: '打开两个文件供手动修复' }),
  Object.freeze({ id: 'list-detail', label: '列出出错的位置和原因' }),
])
const TASKS_MISSING_ACTIONS = Object.freeze([
  Object.freeze({ id: 'retry', label: '重新解析并重试' }),
  Object.freeze({ id: 'rebuild-tasks', label: '重建任务文件' }),
  Object.freeze({ id: 'open-dir', label: '打开所在目录' }),
])
const MIGRATION_ACTIONS = Object.freeze([
  Object.freeze({ id: 'retry', label: '重新执行迁移' }),
  Object.freeze({ id: 'open-files', label: '打开两个文件' }),
  Object.freeze({ id: 'list-detail', label: '列出解析错误' }),
])

/**
 * 读取失败提示:只在异常态成立时给。
 *   anomaly   :当前的异常态(anomalyOf 的结果)
 *   loadFailure:细分原因(reason)
 *   detail    :后端带出的出错详情 | null
 * 返回 { kind, title, reasonText, hint, actions, detail } | null
 * 目标不可访问态只有提示与指引,不带三个动作(L74)。
 */
export function readFailureOf({ anomaly = ANOMALY.NONE, loadFailure = null, detail = null } = {}) {
  if (anomaly === ANOMALY.TARGET_UNREACHABLE) {
    return {
      kind: 'target-unreachable',
      title: TARGET_UNREACHABLE_TITLE,
      reasonText: null,
      hint: TARGET_UNREACHABLE_HINT,
      actions: [],
      detail: null,
    }
  }
  if (anomaly !== ANOMALY.CONFIG_CORRUPTED && anomaly !== ANOMALY.MIGRATION_FAILED && anomaly !== ANOMALY.MIGRATION_COLLISION) {
    return null
  }
  const reason = typeof loadFailure === 'string' ? loadFailure : null
  const reasonText = reason === null ? null : (REASON_TEXT[reason] ?? null)
  const text = typeof detail === 'string' && detail !== '' ? detail : null
  if (anomaly === ANOMALY.MIGRATION_FAILED || anomaly === ANOMALY.MIGRATION_COLLISION) {
    return {
      kind: 'migration',
      title: READ_FAILURE_TITLE,
      reasonText,
      hint: MIGRATION_HINT,
      actions: MIGRATION_ACTIONS,
      detail: text,
    }
  }
  const actions = anomaly === ANOMALY.CONFIG_CORRUPTED && reason === 'tasks-file-missing' ? TASKS_MISSING_ACTIONS : FILE_ACTIONS
  return {
    kind: 'config-corrupted',
    title: READ_FAILURE_TITLE,
    reasonText,
    hint: null,
    actions,
    detail: text,
  }
}
