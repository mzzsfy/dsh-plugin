// 账本的 taskLabel 是唯一定位键。摘要只用于比较原名下的内容，不推断归属。
import { semanticKeyOfConfig, semanticKeyOfTask, taskCopyOf, taskLabelOf } from './config-task.mjs'
import { sdkProfileOf } from '../model/sdk-profile.js'

const sameContent = (task, config) => semanticKeyOfTask(task) === semanticKeyOfConfig(config)

// 仅允许修回看板自身能生成的投影；平台命令、依赖和自定义执行选项不在摘要中。
function foreignTask(task, config) {
  if (!isUserTask(task)) return false
  return !sameContent(task, config)
    || Object.keys(task).some(key => !['label', 'type', 'command', 'args', 'options'].includes(key))
    || Object.keys(task.options ?? {}).some(key => key !== 'cwd' && key !== 'env')
}

// 原名下单改类型仍能修复；换成其他内容的用户任务，或多条都符合副本时，不能写入。
export function taskOwnershipConflict(config, named) {
  if (!named?.length) return false
  if (foreignTask(named[0], config)) return true
  return named.some((task, index) => index > 0 && sameContent(task, config))
}

// 同名时仅首条可写；首条与副本不符就无法安全定位。
export function labelCollision(configs, tasks) {
  const labels = new Set()
  const owners = new Map()
  for (const config of configs) {
    if (labels.has(config.label)) return config.label
    labels.add(config.label)
    owners.set(taskLabelOf(config), config)
  }
  const first = new Map()
  for (const task of tasks) {
    const label = task?.label
    if (!owners.has(label)) continue
    if (!first.has(label)) first.set(label, task)
    else if (!sameContent(first.get(label), owners.get(label))) return label
  }
  return null
}

export const NOTE = Object.freeze({
  RENAMED: 'renamed',
  REBUILT: 'rebuilt',
  TYPE_FIXED: 'type-fixed',
  UNATTRIBUTED: 'unattributed',
  COMMAND_CHANGED: 'command-changed',
})

// 双指纹命中时不再采纳命令，原名缺失和同名手写任务仍须按现状辨认。
export function reconcile({ configs, tasks, committed = false, settings = {} }) {
  const taskList = tasks.map((task, index) => ({ task, index, claimed: false }))
  const byLabel = Map.groupBy(taskList, entry => entry.task?.label)
  const names = new Set(configs.map(config => config.label))
  const notes = []
  const result = configs.map(config => {
    const original = taskLabelOf(config)
    const named = byLabel.get(original)
    const entry = named?.[0]
    if (!entry || entry.claimed) {
      notes.push({ type: NOTE.REBUILT, configId: config.configId, label: original })
      return config
    }
    if (foreignTask(entry.task, config)) return config
    entry.claimed = true
    if (original !== config.label) {
      // 有歧义时不随邻项保存自动改名。
      if (!byLabel.has(config.label) && !names.has(original) && sameContent(entry.task, config)
        && !taskOwnershipConflict(config, named.map(item => item.task))) {
        entry.renameTo = config.label
        notes.push({ type: NOTE.RENAMED, configId: config.configId, from: original, to: config.label })
      }
      return config
    }
    if (committed || sameContent(entry.task, config)) return config
    const copy = taskCopyOf({ ...entry.task, taskLabel: original })
    // 工程参数和任务投影一一对应。外改为不属于该语言的工具时保留新值，由枚举校验阻止误运行。
    const project = Object.hasOwn(config.sdkValues ?? {}, 'projectTool') && sdkProfileOf(settings, config.sdkProfileId)?.builtin
    notes.push({ type: NOTE.COMMAND_CHANGED, configId: config.configId, label: original, reason: 'command-changed', cleared: copy.command === '' })
    return {
      ...config, task: copy, command: copy.command, args: [...(copy.args ?? [])],
      ...(project && { sdkValues: { projectTool: copy.command, projectArgs: [...(copy.args ?? [])] } }),
      options: { cwd: copy.options?.cwd ?? null, env: { ...(copy.options?.env ?? {}) } },
    }
  })
  const unattributed = taskList.filter(entry => !entry.claimed && !isUserTask(entry.task)).map(entry => entry.task)
  return { configs: result, changed: notes.length > 0, notes, unattributed, taskList }
}

export const isUserTask = (task) => task?.type !== 'process'

// 任务文件重复声明账本管理的字段时，该配置不可运行。
export const DSH_FIELD_CONFLICT_KEYS = Object.freeze(['dependsOn'])

export function taskFieldConflictKeysOf(task) {
  if (isUserTask(task)) return []
  return DSH_FIELD_CONFLICT_KEYS.filter((key) => Object.hasOwn(task ?? {}, key))
}

export function hasTaskFieldConflict(task) {
  return taskFieldConflictKeysOf(task).length > 0
}

export function taskFieldConflictConfigIdsOf(ledger, tasks) {
  const conflicted = new Set()
  if (!Array.isArray(tasks)) return conflicted
  for (const config of ledger?.configs ?? []) {
    const label = taskLabelOf(config)
    const task = tasks.find((item) => item?.label === label) ?? null
    if (task !== null && hasTaskFieldConflict(task)) conflicted.add(config.configId)
  }
  return conflicted
}

// ---------- retiredIds ----------

// 计算退役集合:上一次读取到的 configId 里,这一次不在账本中的那些。
// 返回要追加到 retiredIds 的新 ID 列表(保持稳定顺序)。
export function retireDisappeared({ previousIds, currentIds, retiredIds }) {
  const current = new Set(currentIds)
  const retired = new Set(retiredIds)
  const appended = []
  for (const id of previousIds) {
    if (current.has(id)) continue
    if (retired.has(id)) continue
    retired.add(id)
    appended.push(id)
  }
  return appended
}

// 同一次写盘固定:先追加退役 ID、再生成新 configId。
// 这个函数只表达顺序,真正的生成由调用方做。
export function applyRetirements(ledger, appended) {
  if (appended.length === 0) return ledger
  return { ...ledger, retiredIds: [...ledger.retiredIds, ...appended] }
}
