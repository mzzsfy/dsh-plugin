// 账本对投影:七行判定树。第 5 节「对账」的唯一出处。
//
// 账本(补充文件)不直接决定名字与顺序,每次读取都用对账把「用户可能在 VS Code 里对 tasks.json
// 做的改动」认回来。对账产出的是「增量」,不是直接写盘:调用方先攒在内存里,下一次成功保存时随
// 保存一起写盘(见第 3 节「对账改动的落盘」)。
//
// 判定顺序固定:第 5 行(互换名称)先于第 6 行全局求值,分成两遍;
// 第一遍只找第 5 行的配对,第二遍对其余 config 按书写顺序走第 2、3、4、6、7 行。

import { semanticKeyOfConfig, semanticKeyOfTask, taskCopyOf, taskLabelOf } from './config-task.mjs'

// 任务与配置「内容一致」的比对:任务文件 cwd 恒写 ${workspaceFolder},账本副本的缺省 cwd 是 null,
// 两者按同一把尺子归一(workspace.mjs 的 taskLabel 校验、对账、迁移用的是同一组语义键)
const sameContent = (task, config) => semanticKeyOfTask(task) === semanticKeyOfConfig(config)

// 先于命令采纳:同名任务里只有首条被拿来做归属校验。
// 需求第 5 节对账表的三种撞名情形:账本两条配置同名 / 任务文件里同名的首条与副本对不上 /
// 同名的首条对不上且另有同名任务对得上。两个都是用户任务的同名不算撞名。
export function labelCollision(configs, tasks) {
  const owners = new Map()
  for (const config of configs) {
    if (owners.has(config.label)) return config.label
    owners.set(config.label, config)
  }
  const byLabel = new Map()
  for (const task of tasks) {
    const label = task?.label
    if (!owners.has(label)) continue
    if (!byLabel.has(label)) byLabel.set(label, [])
    byLabel.get(label).push(task)
  }
  for (const [label, named] of byLabel) {
    if (named.length < 2) continue
    if (!sameContent(named[0], owners.get(label))) return label
  }
  return null
}

function adoptName(config, label) {
  config.label = label
  config.taskLabel = label
  if (config.task) config.task = { ...config.task, taskLabel: label }
}

// 对账产出的备注/提示类型
export const NOTE = Object.freeze({
  RENAMED: 'renamed',
  REBUILT: 'rebuilt',
  SWAPPED: 'swapped',
  AMBIGUOUS_SWAP: 'ambiguous-swap',
  TYPE_FIXED: 'type-fixed',
  UNATTRIBUTED: 'unattributed',
  COMMAND_CHANGED: 'command-changed',
})

// 进入对账的输入:
//   configs  账本里的配置(已归一)
//   tasks    tasks.json 里的全部任务(含用户任务),每项是普通对象
// 返回 { configs, notes, unattributed, ... } —— configs 是对账后的账本形态
export function reconcile({ configs, tasks, retire }) {
  const taskList = tasks.map((task, index) => ({ task, index, claimed: false }))
  const byLabel = new Map()
  for (const entry of taskList) {
    const label = typeof entry.task?.label === 'string' ? entry.task.label : null
    if (label === null) continue
    if (!byLabel.has(label)) byLabel.set(label, [])
    byLabel.get(label).push(entry)
  }

  const notes = []
  // 用 configId 作为工作键,结果按原书写顺序输出
  const working = configs.map((config) => ({
    config: { ...config },
    changed: false,
    matchedTaskEntry: null,
  }))

  // ---- 第一遍:只找第 5 行(互换名称)的配对 ----
  // 第 5 行:两条 config 的 digest 严格双相等(甲的任务内容等于乙的副本,乙的任务内容也等于甲的副本)
  const pendingSwap = new Set(working.map((_, index) => index))
  for (const left of [...pendingSwap]) {
    if (!pendingSwap.has(left)) continue
    const a = working[left]
    for (const right of [...pendingSwap]) {
      if (right === left || !pendingSwap.has(right)) continue
      const b = working[right]
      if (!isStrictSwap({ a: a.config, b: b.config, byLabel, taskList })) continue
      // 配成一对:当场互换 label 并标记已配对
      const aLabel = a.config.label
      const bLabel = b.config.label
      adoptName(a.config, bLabel)
      adoptName(b.config, aLabel)
      a.changed = true
      b.changed = true
      markClaimed(byLabel, taskList, bLabel)
      markClaimed(byLabel, taskList, aLabel)
      pendingSwap.delete(left)
      pendingSwap.delete(right)
      notes.push({ type: NOTE.SWAPPED, configIds: [a.config.configId, b.config.configId], labels: [aLabel, bLabel] })
      break
    }
  }

  // ---- 第二遍:其余 config 按书写顺序走第 2、3、4、6、7 行 ----
  for (const item of working) {
    if (item.changed) continue
    const config = item.config
    const labelEntry = firstUnclaimed(byLabel, taskList, config.label)
    const originalLabel = taskLabelOf(config)
    // 只改了账本名称时，保留原任务块的位置，供下次保存时只替换名称。
    if (!byLabel.has(config.label) && originalLabel !== config.label && !configs.some(other => other.label === originalLabel)) {
      const original = firstUnclaimed(byLabel, taskList, originalLabel)
      if (original && sameContent(original.task, config)) {
        original.claimed = true
        original.renameTo = config.label
        adoptName(config, config.label)
        item.changed = true
        notes.push({ type: NOTE.RENAMED, configId: config.configId, from: originalLabel, to: config.label })
        continue
      }
    }

    // 第 2 行:它 label 名下的任务存在,digest 等于副本,且它的 taskLabel 指向的也是这条任务
    if (labelEntry !== null) {
      const digestMatch = sameContent(labelEntry.task, config)
      const taskLabelPoints = config.taskLabel === null || config.taskLabel === config.label
      if (digestMatch && taskLabelPoints) {
        labelEntry.claimed = true
        item.matchedTaskEntry = labelEntry
        config.taskLabel = config.label
        continue
      }
      // 名字在、内容不同,但 taskLabel 也指向同一名字:内容被改了,第 6 行处理
      if (config.taskLabel !== null && config.taskLabel === config.label && !digestMatch) {
        labelEntry.claimed = true
        item.matchedTaskEntry = labelEntry
        adoptProjection({ config, task: labelEntry.task, item, notes })
        continue
      }
    }

    // 第 3 行:前半格——它的 label 名下的任务存在且 digest 匹配,但 taskLabel 指向的那条任务此刻不在
    if (labelEntry !== null) {
      const digestMatch = sameContent(labelEntry.task, config)
      const taskLabelEntry = firstUnclaimed(byLabel, taskList, config.taskLabel)
      if (digestMatch && config.taskLabel !== null && config.taskLabel !== config.label && taskLabelEntry === null) {
        labelEntry.claimed = true
        item.matchedTaskEntry = labelEntry
        config.taskLabel = config.label
        item.changed = true
        continue
      }
    }

    // 旧名空出且只有一条未归属任务与副本相等，才认领新名称。
    if (!byLabel.has(config.label) && !byLabel.has(originalLabel)) {
      const candidates = unclaimedTasksWithoutDshOwner(byLabel, taskList, configs).filter(entry => sameContent(entry.task, config))
      if (candidates.length === 1) {
        const picked = candidates[0]
        picked.claimed = true
        item.matchedTaskEntry = picked
        adoptName(config, picked.task.label)
        item.changed = true
        notes.push({ type: NOTE.RENAMED, configId: config.configId, from: originalLabel, to: picked.task.label })
        continue
      }
      if (candidates.length > 1) {
        notes.push({ type: NOTE.AMBIGUOUS_SWAP, configId: config.configId, labels: candidates.map(c => c.task.label) })
      }
    }

    // 第 6 行:内容被改(名字还在、taskLabel 指向这个名字):把投影里任务的内容采纳为配置的 task 副本
    // (r24 L167:沿用 configId,副本更新为投影里的内容;命令为空时照常采纳,配置因此不可运行)
    if (labelEntry !== null) {
      labelEntry.claimed = true
      item.matchedTaskEntry = labelEntry
      config.taskLabel = config.label
      if (sameContent(labelEntry.task, config) === false) adoptProjection({ config, task: labelEntry.task, item, notes })
      continue
    }

    // 第 7 行:名字不在,也没有可认领的:按账本重建任务
    pinByDigest(byLabel, taskList, config)
    item.changed = true
    notes.push({ type: NOTE.REBUILT, configId: config.configId, label: config.label })
  }

  // 未被任何 config 认领的任务:用户自己的任务,或 DSH 任务被删后的残留
  const unattributed = taskList
    .filter((entry) => entry.claimed === false)
    .filter((entry) => !isUserTask(entry.task))
    .map((entry) => entry.task)

  return {
    configs: working.map((item) => item.config),
    changed: working.some((item) => item.changed),
    notes,
    unattributed,
    taskList,
  }
}

function isStrictSwap({ a, b, byLabel, taskList }) {
  if (a.label === b.label) return false
  // 两条配置的内容本身必须不同(「这两个 digest 互不相等」):内容相同的两条互换名称无法区分,不当成互换
  if (semanticKeyOfConfig(a) === semanticKeyOfConfig(b)) return false
  const aEntry = firstUnclaimed(byLabel, taskList, a.label)
  const bEntry = firstUnclaimed(byLabel, taskList, b.label)
  if (aEntry === null || bEntry === null) return false
  // 甲的任务内容等于乙的副本,乙的任务内容也等于甲的副本
  return sameContent(aEntry.task, b) && sameContent(bEntry.task, a)
}

// 第 6 行:把投影里任务的内容采纳为配置的 task 副本(命令为空照常采纳,配置因此不可运行)
function adoptProjection({ config, task, item, notes }) {
  const copy = taskCopyOf({ taskLabel: config.label, command: task?.command, args: task?.args, options: task?.options })
  config.task = copy
  config.command = copy.command
  config.args = Array.isArray(copy.args) ? [...copy.args] : []
  config.options = {
    cwd: typeof copy.options?.cwd === 'string' ? copy.options.cwd : null,
    env: { ...(copy.options?.env ?? {}) },
  }
  item.changed = true
  notes.push({ type: NOTE.COMMAND_CHANGED, configId: config.configId, label: config.label, reason: 'command-changed', cleared: copy.command === '' })
}

function markClaimed(byLabel, taskList, label) {
  const entry = firstUnclaimed(byLabel, taskList, label)
  if (entry !== null) entry.claimed = true
}

function firstUnclaimed(byLabel, taskList, label) {
  if (label === null || label === undefined) return null
  const entries = byLabel.get(label)
  if (entries === undefined) return null
  return entries.find((entry) => entry.claimed === false) ?? null
}

// 未被认领、且不属于任何 config 的 taskLabel 指向的任务
function unclaimedTasksWithoutDshOwner(byLabel, taskList, configs) {
  const owned = new Set()
  for (const config of configs) {
    owned.add(taskLabelOf(config))
    owned.add(config.label)
  }
  return taskList.filter((entry) => {
    if (entry.claimed) return false
    if (isUserTask(entry.task)) return false
    const label = entry.task?.label
    if (typeof label !== 'string' || !label.trim() || owned.has(label)) return false
    // 投影只会改写同名首条；后续任务即使内容相同也没有可安全写回的定位键。
    return byLabel.get(label)?.[0] === entry
  })
}

// 任务是否属于 DSH(有 type: "process" 且来自补充文件的映射)
export const isUserTask = (task) => task?.type !== 'process'

// r24 L130「同一 DSH 字段重复」:DSH 任务里手工加了 DSH 自己管理的字段(dependsOn 等)。
// 这些字段 DSH 运行时以补充文件为唯一出处,tasks.json 里出现即为重复声明——
// 所属配置不可运行(scan.reason=task-field-conflict),下一次保存时移除它们。
export const DSH_FIELD_CONFLICT_KEYS = Object.freeze(['dependsOn'])

// 一条任务里有哪些 DSH 字段冲突(只对 DSH 自己的任务判定,用户任务不管)
export function taskFieldConflictKeysOf(task) {
  if (isUserTask(task)) return []
  return DSH_FIELD_CONFLICT_KEYS.filter((key) => Object.hasOwn(task ?? {}, key))
}

export function hasTaskFieldConflict(task) {
  return taskFieldConflictKeysOf(task).length > 0
}

// 账本配置名下的 DSH 任务里是否出现冲突字段:按 taskLabel 找任务(唯一名字定位键)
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

function pinByDigest(byLabel, taskList, config) {
  const entry = firstUnclaimed(byLabel, taskList, config.label)
  if (entry !== null) entry.claimed = true
  config.taskLabel = config.label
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
