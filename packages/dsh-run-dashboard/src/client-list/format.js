// 列表区的文案与派生形态(需求第 2 节、第 6 节)。
//
// 这里只做「输入状态 → 显示什么」的纯转换,不碰 React、不发请求:
//   同名工作区的最短路径后缀、行上的徽章辅助标记、
//   无记录配置的占位记录形态、写盘失败的回滚提示。

import { auxiliaryMarkOf, badgeOf, hasFailureMark, isNormalStop } from '../lib/state.mjs'

// 无记录配置在列表里的占位记录前缀:它只用来做行键,不是真 runId(r24 L370)
export const IDLE_PREFIX = 'idle:'

export const isIdleRunId = (runId) => typeof runId === 'string' && runId.startsWith(IDLE_PREFIX)

// 孤儿行(配置已删除)的显示名:删除那一刻冻结的显示名,冻结不到时退回 configId
export const deletedConfigSuffix = '（配置已删除）'
export function orphanLabelOf(record) {
  const configId = typeof record?.configId === 'string' ? record.configId : ''
  const frozen = typeof record?.configLabel === 'string' && record.configLabel.trim() !== '' ? record.configLabel : null
  return `${frozen ?? configId}${deletedConfigSuffix}`
}

// 没有运行记录的配置行:按「未运行」那一行取值(r24 L393)
export function idleRowOf(config) {
  return {
    runId: `${IDLE_PREFIX}${config.configId}`,
    configId: config.configId,
    state: 'idle',
    runSeq: 0,
    cleared: false,
    queued: false,
    queuePosition: null,
    logWriteFailed: false,
    droppedBytes: 0,
  }
}

// r24 正文写了措辞的一律照抄;没写措辞的按同一句式补齐,集中在这一张表里改
export const listText = Object.freeze({
  showHidden: '显示全部隐藏配置',
  ephemeral: '临时',
  clearDeletedUnavailable: '已删除配置的记录尚未确认结束，暂无可清理记录',
  expand: '展开',
  collapse: '收起',
  menu: Object.freeze({
    run: '运行',
    restart: '重启',
    stop: '停止',
    forceStop: '强制停止',
    forceStopRetry: '强制停止（重试）',
    cancelQueue: '取消排队',
    interruptPrepare: '中断准备',
    cancelRestart: '取消重启',
    clear: '彻底清空日志',
    clearOnce: '清理日志',
    clearDeleted: '清理已删除配置',
    abandon: '放弃确认',
    retryCleanup: '重试清理',
    editConfig: '编辑配置',
    hide: '隐藏',
    removeEmptyGroup: '移除空分组',
    manageGroup: '移到分组',
    moveOutGroup: '移出分组',
    moveToNewGroup: '新建分组…',
    searchLog: '搜索日志',
    clearDisplay: '清空显示',
    restoreDisplay: '恢复显示',
    copyConfigId: '复制 configId',
    copyRunId: '复制 runId',
    copyPid: '复制 PID',
  }),
  newGroupPrompt: (label) => `为「${label}」新建分组`,
  newGroupName: '分组名',
  removeGroupConfirm: (name) => `移除空分组「${name}」？`,
  removeGroupUnavailable: '这个分组里还有配置，不能移除',
  clearConfirm: (label) => `彻底清空「${label}」的日志？`,
  clearOnceConfirm: (label) => `清理「${label}」的日志？`,
  clearOnceWarning: '临时任务和原始日志文件将同时删除，不可恢复。',
  // 第 3 节:清理同时删日志文件,二次确认要写明不可恢复;没通过过清空点的那一档多一句
  clearConfirmLogFile: '运行记录和原始日志文件将被删除，不可恢复。',
  clearConfirmPrevious: '该文件是上一轮运行留下的内容',
  clearDeletedConfirm: (count) => `清理当前工作区中 ${count} 条已删除配置的运行记录？`,
  clearDeletedTitle: (count) => `清理当前工作区中 ${count} 条已删除配置的记录和日志`,
  clearDeletedRemaining: (count) => `另有 ${count} 条已删除配置的记录尚未确认结束，不会被清理。`,
  clearDeletedBusy: '正在处理',
  clearDeletedSwitched: '工作区已切换，请重新选择要清理的已删除配置',
  clearDeletedStateChanged: '已删除配置的状态已变化，未执行清理，请重新选择要清理的记录',
  batchAbandon: '批量放弃',
  batchAbandonConfirm: (count) => `批量放弃停止未确认的任务（可选 ${count} 个）？`,
  batchAbandonNote: '只放弃勾选的任务；未勾选的任务不受影响。',
  batchAbandonWarning: '看板会将所选任务记为异常退出，不会终止原进程。请先核实进程状态，避免重复启动。',
  batchAbandonSwitched: '工作区已切换，请重新选择要批量放弃的任务',
  // 第 2 节:写盘失败时该次操作回滚,列表区显示「本次操作已撤销」和原因
  undo: (reason) => `本次操作已撤销：${reason}`,
})

// 写盘类操作的失败原因 → 回滚提示里那一句(r24 L50)
const UNDO_REASON_TEXT = Object.freeze({
  network: '网络连接失败，请重新加载工作区确认结果',
  'config/externally-modified': '配置文件已被外部修改，请重新加载工作区',
  'config/corrupted': '配置文件损坏',
  'config/conflict': '配置文件已被外部修改，请重新加载工作区',
  'workspace/unavailable': '工作区目录不可访问',
})

export function undoTextOf(result) {
  const code = typeof result?.code === 'string' ? result.code : null
  if ((code === 'config/invalid' && result?.parameter === 'taskLabel') || result?.reason === 'taskLabel-mismatch') {
    return '补充文件里的 taskLabel 与任务文件对不上，请重新加载工作区后重试'
  }
  const known = code === null ? null : UNDO_REASON_TEXT[code] ?? null
  if (known !== null) return known
  const reason = typeof result?.reason === 'string' && result.reason !== '' ? result.reason : null
  return reason ?? '配置文件写入失败'
}

export function cleanupFailureReason(result) {
  let reason = null
  if (result?.code === 'network') reason = '网络连接失败，请重新加载工作区确认结果'
  else if (result?.code === 'http') reason = `服务端返回 HTTP ${result.status}`
  else if (result?.code === 'store/corrupted') reason = '运行记录文件损坏'
  else if (result?.code === 'config/corrupted') reason = '配置读取损坏'
  else if (result?.code === 'state/read-failed') reason = '工作区状态读取失败，请重新加载后再试'
  else if (result?.reason === 'log-remove-failed') reason = '原始日志文件删除失败'
  else if (result?.reason === 'write-failed') reason = '运行记录文件写入失败'
  else if (result?.reason === 'not-clearable') reason = '记录状态已变化，不能清理'
  else if (typeof result?.reason === 'string' && result.reason !== '') reason = result.reason
  else if (typeof result?.code === 'string' && result.code !== '') reason = result.code
  return reason ?? '未知原因'
}

// 批量清理的失败提示:说明已清理多少条,以及一条可理解的失败原因
export function clearDeletedFailureText({ cleared = 0, failed = 0, result = null }) {
  const reason = cleanupFailureReason(result)
  return cleared > 0
    ? `已清理 ${cleared} 条已删除配置的记录，${failed} 条清理失败（${reason}）。`
    : `清理已删除配置失败：${failed} 条未清理（${reason}）。`
}

export function abandonFailureReason(result) {
  if (result?.code === 'network') return '网络连接失败，请重新加载工作区确认结果'
  if (result?.code === 'http') return `服务端返回 HTTP ${result.status}`
  if (result?.code === 'store/corrupted') return '运行记录文件损坏'
  if (result?.code === 'run/not-found') return '任务记录已不存在'
  if (result?.reason === 'not-unconfirmed-live') return '任务状态已变化，不能再放弃'
  if (result?.reason === 'abandon-in-progress') return '该任务已有放弃操作正在进行'
  if (result?.reason === 'log-unreadable') return '原始日志文件不可用'
  if (typeof result?.reason === 'string' && result.reason !== '') return result.reason
  if (typeof result?.code === 'string' && result.code !== '') return result.code
  return '未知原因'
}

export function batchAbandonResultText({ abandoned = 0, failed = 0, result = null }) {
  const reason = abandonFailureReason(result)
  if (failed === 0) return `已放弃 ${abandoned} 个任务的停止确认。`
  if (abandoned > 0) return `已放弃 ${abandoned} 个任务，${failed} 个失败（${reason}）。`
  return `批量放弃失败：${failed} 个任务未处理（${reason}）。`
}

const BADGE_WORD = Object.freeze({ 准备中: '准备中', 运行中: '运行中', 已停止: '已停止' })

// 徽章配色:三种徽章各自的点色名(配色由面板的样式表给)
const BADGE_CLASS_OF = Object.freeze({
  准备中: 'rd-badge--preparing',
  运行中: 'rd-badge--running',
  已停止: 'rd-badge--stopped',
})

// 正常停止沿用已停止徽章,额外标记为灰色实心点;失败与停止清理未确认保持异常色。
const NORMAL_STOP_BADGE_CLASS = 'rd-badge--normal-stop'

export function badgeClassOfRun(state) {
  let badge = null
  try {
    badge = badgeOf(state)
  } catch {
    return ''
  }
  const base = BADGE_CLASS_OF[badge] ?? ''
  return base !== '' && isNormalStop(state) === true ? `${base} ${NORMAL_STOP_BADGE_CLASS}` : base
}

// 行上的徽章文字:徽章名,未确认态与停止处理中带上那句辅助标记(r24 L524)。
// 状态认不出时返回 null(显示判定另有兜底)
export function badgeTextOfRun(state) {
  if (state === 'stop-unconfirmed-live') return auxiliaryMarkOf(state)
  let badge = null
  try {
    badge = badgeOf(state)
  } catch {
    return null
  }
  const word = BADGE_WORD[badge] ?? null
  if (word === null) return null
  const aux = auxiliaryMarkOf(state)
  return aux === null ? word : `${word}（${aux}）`
}

// 失败标记旁那一句:只在四种 failed-* 上出现,与详情里的失败原因同一句的来源
const FAILURE_TEXT = Object.freeze({
  'failed-build': '准备命令失败',
  'failed-beforeRun': '运行前检查或准备命令失败',
  'failed-spawn': '主命令没能被拉起',
  'failed-exit': '异常退出',
})

export const failureTitleOf = (state) =>
  state !== undefined && state !== null && hasFailureMark(state) ? FAILURE_TEXT[state] ?? '运行失败' : null

// 路径分段:两种分隔符都算,盘符与空段在规整时去掉
export function pathSegments(path) {
  if (typeof path !== 'string' || path.trim() === '') return []
  return path
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && /^[A-Za-z]:$/.test(segment) === false)
}

// 同名其他工作区的最短路径后缀(r24 L86):去掉作为名称的最后一段,从路径末尾逐段加长,
// 取到各路径能区分开为止。返回 路径 → 后缀;不重名的工作区不在结果里
export function otherWorkspaceSuffixes(workspaces) {
  const groups = new Map()
  for (const workspace of workspaces ?? []) {
    const name = workspace?.name ?? ''
    if (groups.has(name) === false) groups.set(name, [])
    groups.get(name).push(workspace)
  }
  const out = new Map()
  for (const items of groups.values()) {
    if (items.length < 2) continue
    // 后缀只描述「在哪」:把作为名称的最后一段切掉
    const remainders = items.map((item) => pathSegments(item.path).slice(0, -1))
    const depth = Math.max(0, ...remainders.map((segments) => segments.length))
    for (let take = 1; take <= depth; take += 1) {
      const suffixes = remainders.map((segments) => segments.slice(Math.max(0, segments.length - take)).join('/'))
      if (new Set(suffixes).size === remainders.length) {
        items.forEach((item, index) => out.set(item.path, suffixes[index] || item.path))
        break
      }
    }
    // 仅盘符不同、或同一父目录内使用相同别名，父目录后缀无法消歧。
    if (!out.has(items[0].path)) {
      for (const item of items) out.set(item.path, item.path)
    }
  }
  return out
}

// 其他工作区在列表底部的名字:优先宿主快照里的 title;快照里没有这个工作区(会话已关闭)时
// 退回路径末段,路径也没有时用完整路径(r24 L87)
export function otherWorkspaceNameOf(workspace) {
  const title = typeof workspace?.title === 'string' && workspace.title.trim() !== '' ? workspace.title.trim() : null
  if (title !== null) return title
  const segments = pathSegments(workspace?.path)
  return segments.length === 0 ? String(workspace?.path ?? '') : segments[segments.length - 1]
}
