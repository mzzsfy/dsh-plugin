// 列表区顶部四类提示(需求第 2 节 L31):从上到下固定 异常态 → 计数 → 对账 → 操作反馈。
// 只做取舍与顺序,渲染与收纳在面板里;同类每一条各占一行,同类内按文本去重。

import { RECONCILE_NOTE_TEXT } from './detail.js'

export const NOTICE_AREA_ORDER = Object.freeze(['anomaly', 'count', 'reconcile', 'feedback'])

// 同类内按文本去重,只留第一次出现的
function uniqueItems(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    if (item === null || item === undefined) continue
    const text = typeof item === 'string' ? item : item.text
    if (typeof text !== 'string' || text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(typeof item === 'string' ? { text, role: null } : { text, role: item.role ?? null })
  }
  return out
}

/**
 * 四类提示。输入都取自面板现有的值:
 *   state         :页面状态(storeCorrupted / staleError / targetUnreachable / notice / notes / unownedTasks)
 *   switchNotice  :宿主会话切换提示 | null
 *   missingCount  :关键字段缺失或重复的记录数
 *   feedback      :操作反馈类(页面会话级,{ text, kind, configId } | string)
 * 返回 [{ key, items:[{ text, role }] }],按 NOTICE_AREA_ORDER 顺序,空类不出现。
 * 全局运行记录损坏时只有那一条错误,其余提示一律不显示。
 */
export function noticeAreasOf({ state, switchNotice = null, missingCount = 0, feedback = [], readFailure = null }) {
  if (state.storeCorrupted === true) {
    // 全局运行记录损坏时列表区只渲染那条错误块(标题、路径、打开所在目录、复制路径),
    // 顶部提示区不再重复;其余提示与计数都不显示(L82)
    return []
  }
  const anomaly = []
  if (readFailure !== null && readFailure !== undefined) {
    anomaly.push(readFailure.reasonText === null || readFailure.reasonText === undefined
      ? readFailure.title
      : `${readFailure.title}：${readFailure.reasonText}`)
  }
  if (state.settingsCorrupted === true && state.storeCorrupted !== true) {
    anomaly.push('全局设置文件损坏')
  }
  // `.vscode` 不可写不是损坏:只在没有更严重的异常(文件级损坏/迁移失败/目标不可访问)时才显示这一句
  if (state.notWritable === true && (readFailure === null || readFailure === undefined) && state.targetUnreachable !== true) {
    anomaly.push(`.vscode 目录不可写，修复后重新加载工作区`)
  }

  const count = []
  if (missingCount > 0) count.push({ text: `有 ${missingCount} 条记录的关键字段缺失或重复，未显示`, role: 'missing-count' })
  const unownedCount = (state.unownedTasks ?? []).length
  if (unownedCount > 0) count.push({ text: `tasks.json 中有 ${unownedCount} 个不属于任何运行配置的任务`, role: 'unowned-tasks' })

  const reconcile = []
  for (const note of state.notes ?? []) {
    const text = RECONCILE_NOTE_TEXT[note?.type ?? '']?.(note) ?? null
    if (text !== null) reconcile.push(text)
  }

  const feedbackList = []
  if (typeof state.notice === 'string' && state.notice !== '') feedbackList.push(state.notice)
  if (switchNotice !== null && switchNotice !== undefined) feedbackList.push(switchNotice)
  for (const item of feedback ?? []) {
    const text = typeof item === 'string' ? item : item?.text ?? null
    if (text !== null) feedbackList.push(text)
  }

  const areas = [
    { key: 'anomaly', items: uniqueItems(anomaly) },
    { key: 'count', items: uniqueItems(count) },
    { key: 'reconcile', items: uniqueItems(reconcile) },
    { key: 'feedback', items: uniqueItems(feedbackList) },
  ]
  return areas.filter((area) => area.items.length > 0)
}
