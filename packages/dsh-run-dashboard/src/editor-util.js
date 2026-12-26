// 配置编辑器的纯函数。第 3 节的落地点之一:这里不碰 DOM、不碰 fs,node 里可直接测。
//
// 内容分五组:
//   1. 副本名:按「tasks.json 全部任务名 ∪ 账本全部 label」的并集判唯一
//   2. 外部修改的语义比对(闭环四类豁免)与忽略顺序的语义指纹
//   3. taskLabel 写盘前校验的判据顺序(先按名字,名字找不到才按 digest)
//   4. 连续冲突计数
//   5. 覆盖的基准合并(哪些任务是 DSH 的、哪些名字已被用户任务占用)
//
// 服务端(src/lib/config-editor.mjs)与前端(editor-page.js、client-editor.js)都从这里取口径,
// 保证「面板看到的冲突」与「服务端拦下的冲突」是同一个判断。

// ---------- 通用 ----------

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// 名字比较口径:去首尾空白、不区分大小写(全半角不折叠)
export const normalizeName = (name) => (typeof name === 'string' ? name.trim().toLowerCase() : '')

export const textsEqual = (a, b) => normalizeName(a) === normalizeName(b)

// ---------- 1. 副本名 ----------

// 「原名 副本」系列最多试这么多个;仍重名返回 config/invalid(label-taken)
export const COPY_NAME_LIMIT = 100
export const COPY_SUFFIX = '副本'

// 第 n 个候选:1 →「原名 副本」,2 →「原名 副本 2」
export function copyNameCandidate(label, serial) {
  const base = typeof label === 'string' ? label.trim() : ''
  return serial <= 1 ? `${base} ${COPY_SUFFIX}` : `${base} ${COPY_SUFFIX} ${serial}`
}

/**
 * 生成同文件内唯一的副本名。
 * 唯一性按「tasks.json 里的全部任务名 ∪ 账本里全部配置的 label」这个并集来判。
 * 返回 { ok:true, label } 或 { ok:false, reason:'label-taken' }。
 */
export function generateCopyName(label, { taskLabels, configLabels }) {
  const taken = new Set()
  for (const item of taskLabels ?? []) taken.add(normalizeName(item))
  for (const item of configLabels ?? []) taken.add(normalizeName(item))
  for (let serial = 1; serial <= COPY_NAME_LIMIT; serial += 1) {
    const candidate = copyNameCandidate(label, serial)
    if (taken.has(normalizeName(candidate)) === false) return { ok: true, label: candidate }
  }
  return { ok: false, reason: 'label-taken' }
}

// ---------- 2. 语义比对 ----------

export const isEditorBase = base => Array.isArray(base?.ledger?.configs) && Array.isArray(base?.tasks)

const sortedEntries = (value) => {
  if (!isPlainObject(value)) return []
  return Object.keys(value)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => [key, value[key]])
}

// tasks.json 里一条任务的语义:只计入声明的五个字段(options 内的键序不计)
// 注意这里用 env 的键序不敏感形态:语义指纹只忽略两种顺序,env 键序是其中一种。
export function taskSemantics(task) {
  if (!isPlainObject(task)) return null
  const options = isPlainObject(task.options) ? task.options : {}
  return {
    label: typeof task.label === 'string' ? task.label : null,
    command: typeof task.command === 'string' ? task.command : null,
    args: Array.isArray(task.args) ? task.args.map((item) => String(item)) : [],
    // cwd 省略与空串视为相同
    cwd: typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : null,
    env: sortedEntries(options.env),
  }
}

// 任务语义(不含 label):digest 的输入域不含 label,「改名」与「改内容」才分得开
export function taskSemanticsWithoutLabel(task) {
  const semantics = taskSemantics(task)
  if (semantics === null) return null
  return { command: semantics.command, args: semantics.args, cwd: semantics.cwd, env: semantics.env }
}

const sameTask = (a, b) => JSON.stringify(taskSemantics(a)) === JSON.stringify(taskSemantics(b))

/**
 * 补充文件里除 txn 之外的全部语义内容。迁移整段按「存在」计入:
 * 段内任何键的变化都是豁免 (4),所以不比较具体键。
 */
export function ledgerSemantics(ledger) {
  const raw = isPlainObject(ledger) ? ledger : {}
  const configs = Array.isArray(raw.configs) ? raw.configs : []
  return {
    version: raw.version ?? null,
    migration: isPlainObject(raw.migration) ? 'present' : null,
    groups: Array.isArray(raw.groups)
      ? raw.groups.map((group) => ({
          name: isPlainObject(group) ? group.name : null,
          collapsed: isPlainObject(group) ? group.collapsed : null,
          lastOrder: isPlainObject(group) ? (group.lastOrder ?? null) : null,
          createdSeq: isPlainObject(group) ? (group.createdSeq ?? null) : null,
        }))
      : [],
    retiredIds: Array.isArray(raw.retiredIds) ? [...raw.retiredIds] : [],
    configs: configs.map((config) => {
      const item = isPlainObject(config) ? config : {}
      const task = isPlainObject(item.task) ? item.task : {}
      const taskOptions = isPlainObject(task.options) ? task.options : {}
      const configSemantics = {
        configId: item.configId ?? null,
        ...(typeof item.sdkId === 'string' && item.sdkId !== '' ? { sdkId: item.sdkId } : {}),
        ...(item.sdkProfileId ? {
          sdkProfileId: item.sdkProfileId,
          sdkValues: Object.entries(item.sdkValues ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
        } : {}),
        label: typeof item.label === 'string' ? item.label.trim() : (item.label ?? null),
        taskLabel:
          typeof item.taskLabel === 'string' && item.taskLabel.trim() !== ''
            ? item.taskLabel.trim()
            : typeof item.label === 'string'
              ? item.label.trim()
              : null,
        task: {
          command: typeof task.command === 'string' ? task.command.trim() : (task.command ?? null),
          args: Array.isArray(task.args) ? task.args.map((value) => String(value)) : [],
          cwd: typeof taskOptions.cwd === 'string' && taskOptions.cwd !== '' ? taskOptions.cwd : null,
          env: sortedEntries(taskOptions.env),
        },
        targetId: item.targetId ?? null,
        group: typeof item.group === 'string' && item.group !== '' ? item.group : null,
        order: item.order ?? null,
        hidden: item.hidden === true,
        build: isPlainObject(item.build) ? item.build : null,
        beforeRun: Array.isArray(item.beforeRun) ? [...item.beforeRun] : [],
      }
      if (Array.isArray(item.hooks)) configSemantics.hooks = item.hooks.map((hook) => isPlainObject(hook) ? { ...hook } : hook)
      return configSemantics
    }),
  }
}

/**
 * 外部修改的差异:按语义比对,不按字节比对。
 * base 是基准(编辑器打开那一刻),current 是刚刚锁内重读到的那一份。
 * 返回 { changed, files, appended, tasks, configs } —— changed 为假表示没有外部修改。
 */
export function diffSnapshot(base, current) {
  const before = { ledger: ledgerSemantics(base?.ledger), tasks: (base?.tasks ?? []).map(taskSemantics) }
  const after = { ledger: ledgerSemantics(current?.ledger), tasks: (current?.tasks ?? []).map(taskSemantics) }

  const ledgerChanged = JSON.stringify(before.ledger) !== JSON.stringify(after.ledger)
  // 任务数组的书写顺序不计:任务靠 label 对应,不靠位置
  const sortTasks = (list) => list.map((task) => JSON.stringify(task)).sort()
  const tasksChanged = JSON.stringify(sortTasks(before.tasks)) !== JSON.stringify(sortTasks(after.tasks))

  // 用户新增或修改自己的任务(面板路径的一处豁免):DSH 任务被改、或补充文件被改,才是冲突
  const dshNames = new Set()
  for (const config of after.ledger.configs) if (config.taskLabel !== null) dshNames.add(normalizeName(config.taskLabel))
  for (const config of before.ledger.configs) if (config.taskLabel !== null) dshNames.add(normalizeName(config.taskLabel))
  const dshTasks = (list) => sortTasks(list.filter((task) => dshNames.has(normalizeName(task?.label))))
  const dshChanged = JSON.stringify(dshTasks(before.tasks)) !== JSON.stringify(dshTasks(after.tasks))

  const files = []
  if (ledgerChanged) files.push('dsh-tasks.json')
  if (tasksChanged) files.push('tasks.json')

  const changedConfigs = []
  const byId = new Map(after.ledger.configs.map((config) => [config.configId, config]))
  for (const config of before.ledger.configs) {
    const now = byId.get(config.configId) ?? null
    if (JSON.stringify(config) !== JSON.stringify(now)) changedConfigs.push(config.configId)
  }
  for (const config of after.ledger.configs) {
    if (before.ledger.configs.some((item) => item.configId === config.configId) === false) {
      changedConfigs.push(config.configId)
    }
  }

  const userTasksChanged = tasksChanged && dshChanged === false
  return {
    changed: ledgerChanged || dshChanged,
    userTasksChanged,
    files,
    ledgerChanged,
    // 显示用:按字节比对看到的差异(调用方据此提示「磁盘变了、但只是用户任务」)
    tasksTextChanged: tasksChanged,
    tasksChanged: dshChanged,
    dshTasksChanged: dshChanged,
    configs: changedConfigs,
  }
}

// ---------- 3. taskLabel 校验 ----------

/**
 * 写盘前校验 taskLabel 仍指向本配置名下的任务。判据按顺序取,不是两条并列:
 *   第一种:先按名字——tasks.json 里有叫 taskLabel 这条名字的任务,就认它,再比 digest 是否等于副本。
 *   第二种:名字找不到时才按 digest 找唯一一条内容相同的未归属任务,且它没有被别的配置指名。
 * 只有第一种放行本次写盘(写盘本身只按 taskLabel 这个名字定位)。
 * 返回 { ok:true, taskLabel } 或 { ok:false, reason }。
 */
export function resolveTaskLabel({ taskLabel, label, digest, findDigest, tasks, ownedLabels, digestOf }) {
  void label
  const list = Array.isArray(tasks) ? tasks : []
  // 同一名字多条时只看书写顺序最靠前的那一条
  const named = list.find((task) => task?.label === taskLabel && task !== undefined && task !== null) ?? null
  if (named !== null) {
    if (digestOf(named) === digest) return { ok: true, taskLabel, by: 'name' }
    return { ok: false, reason: 'taskLabel-mismatch', by: 'name' }
  }
  const wanted = typeof findDigest === 'function' ? findDigest() : digest
  const owned = new Set([...(ownedLabels ?? [])].filter((item) => item !== taskLabel))
  const candidates = list.filter((task) => {
    if (digestOf(task) !== wanted) return false
    if (owned.has(task?.label)) return false
    if (typeof task?.label !== 'string' || task.label.trim() === '') return false
    return true
  })
  if (candidates.length !== 1) return { ok: false, reason: 'taskLabel-mismatch', by: 'digest' }
  return { ok: true, taskLabel: candidates[0].label, by: 'digest' }
}

// ---------- 4. 连续冲突计数 ----------

// 连续两次冲突之后只允许重新加载
export const CONFLICT_LIMIT = 2

export const emptyConflictState = () => ({ rounds: 0 })

// 用户每选择一次覆盖算一轮
export function registerConflict(state) {
  return { rounds: (state?.rounds ?? 0) + 1 }
}

// 成功保存、选择重新加载、或因撞名被拦下的那次覆盖(没有写盘、也没有新的外部修改要放弃)
export const resetConflicts = () => emptyConflictState()

// 只允许重新加载:覆盖按钮置灰
export const reloadOnly = (state) => (state?.rounds ?? 0) >= CONFLICT_LIMIT

// ---------- 5. 覆盖的基准合并 ----------

/**
 * 基准那一刻哪些名字是 DSH 任务:基准账本的 taskLabel 集合,
 * 再加上草稿里每条配置改名前的旧 label 与旧 taskLabel(改名连带改了它)。
 */
export function dshNamesOf({ configs, drafts }) {
  const names = new Set()
  for (const config of configs ?? []) {
    if (typeof config?.taskLabel === 'string' && config.taskLabel.trim() !== '') names.add(config.taskLabel)
    else if (typeof config?.label === 'string') names.add(config.label)
  }
  for (const draft of drafts ?? []) {
    if (typeof draft?.label === 'string' && draft.label.trim() !== '') names.add(draft.label)
    if (typeof draft?.taskLabel === 'string' && draft.taskLabel.trim() !== '') names.add(draft.taskLabel)
  }
  return names
}

/**
 * 覆盖时哪些磁盘任务不替换:
 *   1. 名字不在上面的集合里 → 是用户任务,原样保留
 *   2. 名字在集合里,但磁盘上那个任务的内容既不等于基准账本对应配置的 task 副本、也不等于草稿里
 *      对应配置改名前的内容 → 这个名字现在被一个用户任务占着,不替换
 * 返回 { replace: [任务], keep: [任务], protectedLabels: [名字] }
 */
export function planOverwrite({ tasks, configs, drafts, digestOf }) {
  const names = dshNamesOf({ configs, drafts })
  const byLabel = new Map()
  for (const config of configs ?? []) {
    const name = typeof config?.taskLabel === 'string' && config.taskLabel.trim() !== '' ? config.taskLabel : config?.label
    if (typeof name === 'string') byLabel.set(name, config)
  }
  const draftByLabel = new Map()
  for (const draft of drafts ?? []) {
    for (const name of [draft?.label, draft?.taskLabel]) {
      if (typeof name === 'string' && name.trim() !== '') draftByLabel.set(name, draft)
    }
  }
  const used = new Set()
  const replace = []
  const keep = []
  const protectedLabels = []
  // 本次写回的草稿本身永远算「认得出来」:用户就是按它写回,不能被自己的草稿挡成占用
  const draftLabels = new Set((drafts ?? []).map((draft) => draft?.label).filter((name) => typeof name === 'string'))
  for (const task of tasks ?? []) {
    const name = task?.label
    if (typeof name !== 'string' || names.has(name) === false) {
      keep.push(task)
      continue
    }
    const config = byLabel.get(name)
    const draft = draftByLabel.get(name)
    const taskDigest = digestOf(task)
    const sameAsBase = config !== undefined && digestOf(config) === taskDigest
    const sameAsDraft = draft !== undefined && digestOf(draft) === taskDigest
    if (sameAsBase || sameAsDraft || draftLabels.has(name)) {
      replace.push(task)
      used.add(name)
      continue
    }
    keep.push(task)
    protectedLabels.push(name)
  }
  return { replace, keep, protectedLabels, dshNames: [...names], draftLabels: [...draftLabels] }
}

// 草稿转成与任务副本同形的对象,供 digestOf 使用
/**
 * 覆盖随之带来的两种后果的文案:丢弃期间的外部改动 + 恢复被删除的任务数量。
 * 文本固定,数量为 0 时省略「恢复 N 个被删除的任务」那半句。
 */
export function overwriteNotice({ restoredCount, syntaxError }) {
  if (syntaxError === true) {
    return '磁盘文件当前有语法错误,覆盖将丢弃打开编辑器之后对它的全部外部改动,包括期间新增的用户任务'
  }
  const base = '覆盖将丢弃打开编辑器之后对 DSH 任务和运行配置的全部外部改动'
  const restored = restoredCount > 0 ? `,恢复 ${restoredCount} 个被删除的任务` : ''
  return `${base}${restored},包括 Agent 的保存`
}

// 外部保存的对象正是编辑器选中的那条时,横幅多一句
export const SELECTED_CONFLICT_HINT = '你在编辑器里还有未保存的改动,重新加载会丢掉它,覆盖会丢掉刚才那一次保存'
