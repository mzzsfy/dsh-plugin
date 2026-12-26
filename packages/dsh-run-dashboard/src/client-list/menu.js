// 行的按钮表(需求第 6 节 L368-L397)与右键菜单模型(L397-L420)。
//
// 按钮取值只按记录状态决定,对所有工作区的行一视同仁;两条独立规则在它之上再置灰:
//   1. 记录属于其他工作区:「运行」「重启」置灰,悬停「该记录属于其他工作区」
//      (与工作区级原因同时成立时先说工作区级的那个);
//   2. 工作区不可写(五种状态共用一份清单):需要读写配置文件的操作置灰。
// 临时显示的行只是位置与样式不同,按钮与同一状态的普通行逐格相同。

import { listText } from './format.js'
import { ANOMALY, isNotWritable } from './visibility.js'

// 五种「工作区不可写」状态与全局运行记录损坏时的悬停句(L72-L80,L82):按细分原因取那一句
// 全局运行记录损坏只有「新建配置」这一项走它自己那一句,其余项仍按「运行记录文件损坏」
const REASON_TITLE = Object.freeze({
  [ANOMALY.STORE_CORRUPTED]: '运行记录文件损坏',
  [ANOMALY.CONFIG_CORRUPTED]: '配置文件损坏',
  [ANOMALY.MIGRATION_FAILED]: '配置尚未迁移完成',
  [ANOMALY.MIGRATION_COLLISION]: '配置尚未迁移完成',
  [ANOMALY.NOT_WRITABLE]: '.vscode 目录不可写',
  [ANOMALY.TARGET_UNREACHABLE]: '工作区目录不可访问',
})

// 文件级损坏的悬停按细分原因取那一句(L72)
export const configCorruptedTitle = (reason) => {
  if (reason === 'order-invalid') return '配置顺序字段不合法'
  if (reason === 'label-collision') return '任务文件里有同名任务'
  return '配置文件损坏'
}

// 已加载工作区此刻的异常态:按 L73 的优先级由高到低取第一个成立的
export function anomalyOf({ storeCorrupted = false, loadFailure = null, targetUnreachable = false, notWritable = false } = {}) {
  if (storeCorrupted === true) return ANOMALY.STORE_CORRUPTED
  if (loadFailure === 'migration-failed') return ANOMALY.MIGRATION_FAILED
  if (loadFailure === 'migration-collision') return ANOMALY.MIGRATION_COLLISION
  // 目标不可访问态自带一个 loadFailure(workspace/unavailable),它不是文件级损坏:
  // 读的失败原因里带 workspace/ 前缀的一律归到工作区级那两档
  const fileFailure = loadFailure !== null && loadFailure !== undefined
    && (targetUnreachable !== true || (String(loadFailure).startsWith('workspace/') === false))
  if (fileFailure === true) return ANOMALY.CONFIG_CORRUPTED
  if (targetUnreachable === true) return ANOMALY.TARGET_UNREACHABLE
  if (notWritable === true) return ANOMALY.NOT_WRITABLE
  return ANOMALY.NONE
}

/**
 * 置灰原因表。悬停只说一句,按 L73 的顺序取第一条成立的:
 *   目标不可访问 > 文件级损坏 / 迁移失败 / 迁移撞名 > `.vscode` 不可写 > 记录属于其他工作区
 * 返回:
 *   record     记录级操作(任何异常态都可用,恒为 null)
 *   run        运行与重启(工作区级原因或属于其他工作区时置灰;`.vscode` 不可写不置灰)
 *   plan       隐藏、排序、分组、移除空分组、复制、删除配置、保存(五种状态全置灰)
 *   editConfig 配置编辑器入口:`.vscode` 不可写时可用,其余损坏态置灰
 *   newConfig  新建入口:同上,`.vscode` 不可写时可用;全局运行记录损坏时悬停是
 *              「运行记录文件损坏，修复后重新加载再新建」(L82)
 */
export const STORE_CORRUPTED_NEW_CONFIG_TITLE = '运行记录文件损坏，修复后重新加载再新建'

export function grayReasonsOf({ anomaly = ANOMALY.NONE, belongsOther = false } = {}) {
  const reason = REASON_TITLE[anomaly] ?? null
  // `.vscode` 不可写不算损坏态:读取与列表照常,只有需要写配置文件的操作置灰
  const hardFailure = anomaly !== ANOMALY.NONE && anomaly !== ANOMALY.NOT_WRITABLE
  const otherTitle = belongsOther ? '该记录属于其他工作区' : null
  // 新建只写配置文件,但新配置的记录要写进读不出来的运行记录,所以单独一句(L82)
  const newConfigTitle = hardFailure === false
    ? null
    : anomaly === ANOMALY.STORE_CORRUPTED
      ? STORE_CORRUPTED_NEW_CONFIG_TITLE
      : reason
  return {
    record: null,
    run: hardFailure ? reason : otherTitle,
    restart: hardFailure ? reason : otherTitle,
    plan: isNotWritable(anomaly) ? reason : null,
    editConfig: hardFailure ? reason : null,
    newConfig: newConfigTitle,
  }
}

const TERMINAL = new Set(['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit'])
const PREPARING = new Set(['queued', 'building', 'starting', 'restarting'])

// 日志页的动作菜单与行菜单分开:它只控制当前日志视图,不改变选择与运行记录。
export function logMenuOf({ searchable = false, clearLabel = listText.menu.clearDisplay, clearDisabled = true } = {}) {
  return [
    { id: 'searchLog', text: listText.menu.searchLog, enabled: searchable === true },
    { id: 'clearDisplay', text: clearLabel, enabled: clearDisabled === false },
  ]
}
const STOPPABLE = new Set(['queued', 'building', 'starting', 'running', 'stopping', 'restarting', 'stop-unconfirmed-live'])

/**
 * 按钮表(L393)。不可用的按钮置灰而不是移除,所以每格总有三个按钮。
  * 可用按钮提示动作名，置灰按钮提示原因。
 *   state     :'idle' 表示没有记录(配置行按「未运行」那一行取值)
 *   stopForce :已经升级过一次强制停止
 *   cancelRestart:重启的停止段(记录处于 stopping 且 restartTransaction 为 stopping)
 */
export function buttonTableOf({ state, gray, stopForce = false, cancelRestart = false }) {
  const owned = state !== 'idle'
  const runEnabled = owned === false || TERMINAL.has(state) === true || state === 'stop-unconfirmed-cleanup'
  const restartEnabled = state === 'running'
  const stopEnabled = owned === true && STOPPABLE.has(state) === true
  const stopText = cancelRestart === true
    ? listText.menu.cancelRestart
    : state === 'queued'
      ? listText.menu.cancelQueue
      : state === 'building' || state === 'starting'
        ? listText.menu.interruptPrepare
        : state === 'restarting'
          ? (stopForce === true ? listText.menu.forceStopRetry : listText.menu.cancelRestart)
          : state === 'stopping'
            ? (stopForce === true ? listText.menu.forceStopRetry : listText.menu.forceStop)
            // 停止未确认:停止按钮这一格是「强制停止」(升级过一次之后是「强制停止（重试）」)
            : state === 'stop-unconfirmed-live'
              ? (stopForce === true ? listText.menu.forceStopRetry : listText.menu.forceStop)
              : listText.menu.stop
  const runGray = gray?.run ?? null
  // 「运行」那一格本身就不可用时给状态原因;可点但被独立规则置灰时,悬停只说那句独立原因
  const stateRunTitle = '已有活动态记录，不能再运行'
  return [
    {
      id: 'run',
      text: listText.menu.run,
      enabled: runEnabled === true && runGray === null,
      title: runGray !== null ? runGray : runEnabled === false ? stateRunTitle : listText.menu.run,
    },
    {
      id: 'restart',
      text: listText.menu.restart,
      enabled: restartEnabled === true && runGray === null,
      title: runGray !== null ? runGray : owned === false ? '没有记录可重启' : restartEnabled === false ? '只有运行中可重启' : listText.menu.restart,
    },
    {
      id: 'stop',
      text: stopText,
      // 停止是记录级操作:只看按钮表,「属于其他工作区」只置灰运行与重启
      enabled: stopEnabled === true,
      title: runGray !== null ? runGray : stopEnabled === false ? '当前状态没有可停止的实例' : stopText,
    },
  ]
}

/**
 * 右键菜单模型(L397-L418)。六种行取值,项与置灰都按表定死:
 *   kind   :'record' 已加载工作区的记录行(含隐藏配置的行) | 'config' 配置行 | 'orphan' 孤儿行 | 'other' 其他工作区的行
 *   temp   :临时显示的行——记录级项迁移自同一状态的普通行,配置级项一个都不出现
 *   hidden :配置带隐藏标记
 * 返回 [{ id, text, enabled, title, confirm, level, group }];group 是分组键,
 * 视图按它画分隔线(IDEA 菜单按操作类别分组)
 */
export function rowMenuOf({ kind, state, hidden = false, anomaly = ANOMALY.NONE, belongsOther = false, temp = false, cancelRestart = false, ephemeral = false, clearing = false }) {
  const gray = grayReasonsOf({ anomaly, belongsOther })
  const owned = state !== 'idle'
  const terminal = TERMINAL.has(state) === true
  const items = []
  const push = (id, text, enabled, title = null, level = 'record', confirm = null, group = 'start') =>
    items.push({ id, text, enabled, title: enabled === true ? null : title, level, confirm, group })

  if (ephemeral) {
    if (terminal) push('clear', listText.menu.clearOnce, !clearing, listText.clearDeletedBusy, 'record', 'clear', 'run')
    push('copyConfigId', listText.menu.copyConfigId, true, null, 'record', null, 'ids')
    return items
  }

  // 选中行即显示日志，原始文件入口由视图根据本轮日志归属渲染。
  for (const entry of buttonTableOf({ state, gray, cancelRestart })) {
    push(entry.id, entry.text, entry.enabled, entry.title, 'record', null, 'run')
  }
  if (terminal === true) push('clear', listText.menu.clear, true, null, 'record', 'clear', 'run')
  if (state === 'stop-unconfirmed-live') push('abandon', listText.menu.abandon, true, null, 'record', null, 'run')
  if (state === 'stop-unconfirmed-cleanup') push('retryCleanup', listText.menu.retryCleanup, true, null, 'record', null, 'run')

  const configLevel = temp === false && kind !== 'orphan' && kind !== 'other'
  if (configLevel === true) {
    const plan = gray.plan
    push('editConfig', listText.menu.editConfig, gray.editConfig === null, gray.editConfig, 'config', null, 'config')
    push('manageGroup', listText.menu.manageGroup, plan === null, plan, 'config', null, 'config')
    if (hidden === false) push('hide', listText.menu.hide, plan === null, plan, 'config', null, 'config')
  }
  if (kind !== 'orphan') push('copyConfigId', listText.menu.copyConfigId, true, null, 'record', null, 'ids')
  if (owned === true) push('copyRunId', listText.menu.copyRunId, true, null, 'record', null, 'ids')
  return items
}

// 分组头的右键菜单只有一项(L420):有成员时置灰。members 只数现存配置,孤儿行不算成员
export function groupHeaderMenuOf({ members = 0, writableGray = null }) {
  const empty = members === 0
  // 置灰原因:先看能不能移除(有成员),再看工作区是否可写
  const title = empty === false ? '分组里还有配置' : writableGray
  return [
    {
      id: 'removeEmptyGroup',
      text: listText.menu.removeEmptyGroup,
      enabled: empty === true && title === null,
      title,
      level: 'config',
      confirm: 'removeEmptyGroup',
      group: 'group',
    },
  ]
}

// 记录级操作在发起前把选择切到这一行,配置级操作不改变选择(L397、L89)
export const RECORD_LEVEL_IDS = Object.freeze(['run', 'restart', 'stop', 'clear', 'abandon', 'retryCleanup'])
export const isRecordLevel = (id) => RECORD_LEVEL_IDS.includes(id)
