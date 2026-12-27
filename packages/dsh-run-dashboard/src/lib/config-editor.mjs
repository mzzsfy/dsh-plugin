// 配置编辑器的服务端:读取快照、外部修改检测、保存、复制、另存为、重建任务文件。
// 第 3 节(配置编辑与存储)与第 12 节 config.save / config.delete / config.duplicate 的落地点。
//
// 编辑器按配置和认领任务的语义复核，实际写盘交给工作区事务。

import { resolve } from 'node:path'

import { diffSnapshot, generateCopyName, isEditorBase, normalizeName, planOverwrite, resolveTaskLabel } from '../editor-util.js'
import { rebuildTasksFile, renameTaskLabels, rewriteTasks } from './config-projection.mjs'
import { digestOfConfig, flatConfigOf, sdkIdOf, semanticKeyOfConfig, taskCopyOf, taskLabelOf, taskOfConfig } from './config-task.mjs'
import { validateHooks } from '../model/run-hooks.js'
import { resolveSdkCommand, sdkCatalog, syncTargetError } from '../model/sdk-profile.js'
import { resolveTarget } from './targets.mjs'
import { serverIdOf } from './docker-servers.mjs'
import { environmentTargetsOf } from './settings.mjs'
import { digestOfTask, groupByName, normalizeConfig, readSupplement, retiredIdsOf, storageWritableOf, validateConfigId, withGroupMetadata } from './ledger.mjs'
import { defaultOrderFor } from './order.mjs'
import { annotateSuggestions, scanProject, SCAN_MAX_SUGGESTIONS } from './project-scan.mjs'
import { createWorkspaceStore, tasksPathOf } from './workspace.mjs'

export const ERR = Object.freeze({
  CONFIG_NOT_FOUND: 'config/not-found',
  CONFIG_CORRUPTED: 'config/corrupted',
  CONFIG_INVALID: 'config/invalid',
  CONFIG_CONFLICT: 'config/conflict',
  WORKSPACE_UNAVAILABLE: 'workspace/unavailable',
  STORE_CORRUPTED: 'store/corrupted',
  INTERNAL: 'internal',
})

// 单次导入 key 上限:与一次默认扫描最多产出的建议数一致
export const SCAN_IMPORT_MAX_KEYS = SCAN_MAX_SUGGESTIONS

// 同一工作区的导入整批串行;单项异常只影响本次,后续导入继续排队
const importQueueKeyOf = (workspace) => {
  const normalized = resolve(String(workspace ?? '')).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.replace(/\\/g, '/').toLowerCase() : normalized
}
const importQueues = new Map()
function queueImport(workspace, run) {
  const key = importQueueKeyOf(workspace)
  const previous = importQueues.get(key) ?? Promise.resolve()
  const current = previous.then(() => run())
  const settled = current.then(() => undefined, () => undefined)
  importQueues.set(key, settled)
  void settled.then(() => {
    if (importQueues.get(key) === settled) importQueues.delete(key)
  })
  return current
}

// 字段级校验的固定顺序(第 12 节):多个字段同时不合法时只报第一个
export const FIELD_ORDER = Object.freeze([
  'configId',
  'label',
  'command',
  'targetId',
  'sdkId',
  'order',
  'group',
  'hidden',
  'args',
  'options.cwd',
  'options.env',
  'build',
  'beforeRun',
  'envVars',
  'hooks',
])

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')

// orders 载荷 → configId → order 的映射;形状不对或指向不存在的配置都返回 { ok:false, error }。
// 与 reorderConfigs 同一套判据:order 必须是安全整数,重复项按最后一个生效。
// orders 只指向现存配置:新建的那条不在此列,它的 order 由草稿与缺省规则决定
function ordersPlanOf(orders, configs) {
  if (Array.isArray(orders) === false) {
    return { ok: false, error: { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-orders', parameter: 'orders' } }
  }
  const wanted = new Map()
  for (const item of orders) {
    if (isPlainObject(item) === false || typeof item?.configId !== 'string' || Number.isSafeInteger(item?.order) === false) {
      return { ok: false, error: { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-orders', parameter: 'orders' } }
    }
    wanted.set(item.configId, item.order)
  }
  const missing = [...wanted.keys()].find((id) => configs.some((item) => item.configId === id) === false)
  if (missing !== undefined) {
    return { ok: false, error: { ok: false, code: ERR.CONFIG_NOT_FOUND, parameter: 'orders', configId: missing } }
  }
  return { ok: true, wanted }
}

// ---------- 配置视图 ----------

// 校验 taskLabel 用的名字:磁盘上这条配置原来的 taskLabel,新建时就是本次的 label
const existingTaskLabel = (committed, existing) => (existing === null ? committed.label : taskLabelOf(existing))

// 摘要与详情共用的配置视图
export function viewOf(config, notice = null) {
  if (isPlainObject(config.task) && config.command === undefined) config = flatConfigOf(config)
  return {
    configId: config.configId,
    label: config.label,
    command: config.command,
    args: Array.isArray(config.args) ? [...config.args] : [],
    options: {
      cwd: config.options?.cwd ?? null,
      env: { ...(config.options?.env ?? {}) },
    },
    targetId: config.targetId ?? null,
    ...(sdkIdOf(config) !== null ? { sdkId: sdkIdOf(config) } : {}),
    group: config.group ?? null,
    order: config.order ?? 0,
    hidden: config.hidden === true,
    ...(Array.isArray(config.hooks) ? { hooks: structuredClone(config.hooks) } : {}),
    ...(config.sdkProfileId ? { sdkProfileId: config.sdkProfileId, sdkValues: config.sdkValues ?? {} } : {}),
    reviewNotice: notice,
  }
}

/**
 * 工作区配置适配器。
 *   workspace()       当前请求解出的工作区绝对路径,没有时 null
 *   settings()        读全局设置 → { ok, settings } 或 { ok:false, reason }
 *   orphanIds(ws)     当前工作区未清理记录的 configId 集合
 */
export function createConfigEditor({ workspace, settings, orphanIds, onDeleted, store, projectMappings }) {
  store ??= createWorkspaceStore({ settings })

  // 原文只用于基准比对。写入以锁内已对账副本为准，单边改名随投影一并提交。
  function editorView(snapshot, writing) {
    const tasks = snapshot.tasks.tasks
    const disk = { ledger: snapshot.diskLedger ?? snapshot.ledger, tasks }
    const loaded = { ...snapshot, disk, tasks, tasksMissing: snapshot.tasks.missing }
    if (!writing || !snapshot.taskRenames?.length) return loaded
    const next = [...tasks]
    const names = new Map()
    for (const { index, task, renameTo } of snapshot.taskRenames) {
      next[index] = { ...task, label: renameTo }
      names.set(task.label, renameTo)
    }
    const configs = snapshot.ledger.configs.map(config => {
      const label = names.get(taskLabelOf(config))
      if (label !== config.label) return config
      return { ...config, taskLabel: label, task: { ...config.task, taskLabel: label } }
    })
    return { ...loaded, ledger: { ...loaded.ledger, configs }, tasks: next, tasksText: renameTaskLabels(snapshot.tasksText, snapshot.taskRenames) }
  }

  const managedTaskLabelsOf = configs => (configs ?? [])
    .map(config => taskLabelOf(config) ?? config?.label)
    .filter(label => typeof label === 'string' && label.trim() !== '')

  function editorResult(ws, result) {
    if (!result.corrupted) return result
    return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: result.reason, detail: result.detail ?? null, workspace: ws, tasksPath: tasksPathOf(ws) }
  }

  const withLock = async (ws, fn, rebuilding = false) => editorResult(ws, await store.transact(ws, ({ snapshot, commit }) => {
    if (!snapshot.ok && !rebuilding) return snapshot
    return fn(editorView(snapshot, true), commit)
  }))
  const withReadLock = async (ws, fn) => editorResult(ws, await store.inspectLocked(ws, ({ snapshot }) => fn(editorView(snapshot, false))))

  async function currentWorkspace() {
    const value = typeof workspace === 'function' ? await workspace() : workspace
    return typeof value === 'string' && value !== '' ? value : null
  }

  // 一次调用的工作区:调用方给的就用它,没给的走工厂级的那个
  async function workspaceOfCall(override) {
    if (typeof override === 'string' && override !== '') return override
    return currentWorkspace()
  }

  async function loadSettings() {
    const result = typeof settings === 'function' ? await settings() : { ok: true, settings: { targets: [], sdks: [] } }
    if (!result.ok) return result
    return { ...result, settings: { ...result.settings, sdkProfiles: sdkCatalog(result.settings.sdkProfiles) } }
  }

  function detailOf(configs, notes) {
    const noticeOf = (config) => {
      const notice = notes?.find((item) => item.configId === config.configId && item.type === 'command-changed')
      return notice ?? null
    }
    return configs.map((config) => {
      const view = viewOf(config, noticeOf(config))
      return { ...view, runnable: config.runnable, reason: config.reason, failureStage: config.runnable ? null : '拉起' }
    })
  }

  // ---------- 编辑器:打开 ----------

  async function openEditor({ workspace: requested } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withReadLock(ws, async (loaded) => await openLocked(ws, loaded))
  }

  async function openLocked(ws, loaded) {
    const settingsLoaded = await loadSettings()
    return {
      ok: true,
      workspace: ws,
      revision: loaded.revision,
      // 基准:两份文件的语义快照,保存时按它比对
      base: {
        ledger: loaded.disk.ledger,
        tasks: loaded.tasks,
        managedTaskLabels: managedTaskLabelsOf(loaded.configs),
      },
      sets: {
        version: loaded.ledger.version ?? null,
        groups: loaded.ledger.groups ?? [],
        retiredIds: loaded.ledger.retiredIds ?? [],
      },
      groups: loaded.ledger.groups ?? [],
      configs: detailOf(loaded.configs, loaded.notes),
      unownedTasks: loaded.unownedTasks,
      notes: loaded.notes,
      writable: await writableOf(ws),
      settingsCorrupted: settingsLoaded.ok === false,
      ...(settingsLoaded.settings?.sdkProfiles ? { sdkProfiles: settingsLoaded.settings.sdkProfiles } : {}),
      targets: settingsLoaded.ok === false
        ? []
        : await Promise.all(environmentTargetsOf(settingsLoaded.settings).map(async ({ targetId, id, name, type, distro, image, sshHost, serverId, cwd }) => {
            const server = serverId && settingsLoaded.settings.dockerServers?.find(item => serverIdOf(item) === serverId)
            const mapping = server && await projectMappings?.read(ws, resolveTarget(settingsLoaded.settings, targetId).target)
            return { targetId: targetId ?? id, name, type, distro, image, sshHost, ...(sshHost && cwd ? { cwd } : {}),
              ...(mapping ? { projectMapping: mapping.invalid ? { invalid: true } : { paths: mapping.paths } } : {}),
              endpoint: server?.username ? `${server.username}@${sshHost}:${server.port}` : undefined }
          })),
      sdks: settingsLoaded.ok === false
        ? []
        : (settingsLoaded.settings.sdks ?? []).map((sdk) => ({
            sdkId: sdk.sdkId ?? sdk.id ?? null,
            name: sdk.name ?? sdk.label ?? sdk.sdkId ?? sdk.id ?? null,
            type: sdk.type ?? null,
            binDir: sdk.binDir ?? null,
            targetId: sdk.targetId ?? null,
          })),
      tasksFileMissing: loaded.tasksMissing === true,
    }
  }

  async function writableOf(ws) {
    // 只读探测,不创建 .vscode、不写探针文件(读取时从不创建目录)
    return await storageWritableOf(ws)
  }

  // ---------- 编辑器:重读(冲突检测与覆盖的基准) ----------

  async function recheck({ base, workspace: requested } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    if (!isEditorBase(base)) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-base', parameter: 'base' }
    return await withReadLock(ws, async (loaded) => await recheckOf(ws, loaded, base))
  }

  async function recheckOf(ws, loaded, base) {
    const managedTaskLabels = managedTaskLabelsOf(loaded.configs)
    const diff = diffSnapshot(base, loaded.disk, managedTaskLabels)
    return {
      ok: true,
      workspace: ws,
      revision: loaded.revision,
      ledger: loaded.disk.ledger,
      tasksMissing: loaded.tasksMissing,
      configs: loaded.disk.ledger.configs.map((config) => viewOf(config)),
      reconciled: loaded.configs.map(config => viewOf(config)),
      notes: loaded.notes,
      unownedTasks: loaded.unownedTasks,
      tasks: loaded.tasks,
      managedTaskLabels,
      changed: diff.changed,
      diff,
      selectedSaved: diff.configs,
      writable: await writableOf(ws),
      settingsCorrupted: loaded.settingsCorrupted,
    }
  }

  // ---------- 校验 ----------

  // 在字段和操作对象之后检查版本，避免把无效请求误报成可重试的版本冲突。
  function revisionConflict(loaded, expectedRevision) {
    if (expectedRevision == null || (loaded.ledger.txn != null && loaded.revision === expectedRevision)) return null
    return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'revision-mismatch', revision: loaded.revision }
  }

  // 编辑器比较打开时的基准与锁内原始快照，不把本次对账产生的改名算成外部写入。
  function snapshotConflict(loaded, base) {
    if (base == null) return null
    if (!isEditorBase(base)) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-base', parameter: 'base' }
    }
    const diff = diffSnapshot(base, loaded.disk, managedTaskLabelsOf(loaded.configs))
    return diff.changed ? { ok: false, code: 'config/externally-modified', files: diff.files, diff } : null
  }

  // 字段级校验:按 FIELD_ORDER 取第一个不合法项;existing 是磁盘上那一条(没有则 null)
  function validateFields(configuration, existing) {
    const raw = isPlainObject(configuration) ? configuration : {}
    const options = isPlainObject(raw.options) ? raw.options : {}
    const commandWasEmpty = existing !== null && trimmed(existing?.command) === ''
    const errors = []
    if (raw.configId !== undefined && raw.configId !== null && typeof raw.configId !== 'string') {
      errors.push({ parameter: 'configId', reason: 'not-string' })
    } else if (existing !== null && typeof raw.configId === 'string' && raw.configId !== existing.configId) {
      // 配置 ID 创建后不可变:更新时带了别的 ID 不是改名的入口
      errors.push({ parameter: 'configId', reason: 'id-immutable' })
    }
    if (typeof raw.label !== 'string') errors.push({ parameter: 'label', reason: 'not-string' })
    else if (trimmed(raw.label) === '') errors.push({ parameter: 'label', reason: 'empty' })
    if (typeof raw.command !== 'string') errors.push({ parameter: 'command', reason: 'not-string' })
    // 任务文件已被外部清空时仍可修改元数据，不允许清空原本有命令的配置。
    else if (trimmed(raw.command) === '' && commandWasEmpty === false) errors.push({ parameter: 'command', reason: 'empty' })
    const targetId = raw.targetId ?? null
    if (targetId !== null && typeof targetId !== 'string') errors.push({ parameter: 'targetId', reason: 'not-string' })
    // sdkId 显式传非空串时必须是字符串;null 与省略是「未绑定」,合法
    if (raw.sdkId !== undefined && raw.sdkId !== null && typeof raw.sdkId !== 'string') {
      errors.push({ parameter: 'sdkId', reason: 'not-string' })
    }
    if (raw.order !== undefined && raw.order !== null && Number.isInteger(raw.order) === false) {
      errors.push({ parameter: 'order', reason: 'not-integer' })
    }
    if (raw.group !== undefined && raw.group !== null && typeof raw.group !== 'string') {
      errors.push({ parameter: 'group', reason: 'not-string' })
    }
    if (raw.hidden !== undefined && raw.hidden !== null && typeof raw.hidden !== 'boolean') {
      errors.push({ parameter: 'hidden', reason: 'not-boolean' })
    }
    if (raw.args !== undefined && raw.args !== null && (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== 'string'))) {
      errors.push({ parameter: 'args', reason: 'not-string-array' })
    }
    if (options.cwd !== undefined && options.cwd !== null && typeof options.cwd !== 'string') {
      errors.push({ parameter: 'options.cwd', reason: 'not-string' })
    }
    if (
      options.env !== undefined &&
      options.env !== null &&
      (!isPlainObject(options.env) || Object.values(options.env).some((value) => typeof value !== 'string'))
    ) {
      errors.push({ parameter: 'options.env', reason: 'not-string-map' })
    }
    for (const parameter of ['build', 'beforeRun', 'envVars']) {
      if (Object.hasOwn(raw, parameter)) errors.push({ parameter, reason: 'unsupported-field' })
    }
    if (raw.hooks !== undefined) {
      const hooksShape = validateHooks(raw.hooks)
      if (hooksShape.ok === false) errors.push({ parameter: 'hooks', reason: hooksShape.reason, field: hooksShape.field })
    }
    for (const parameter of FIELD_ORDER) {
      const hit = errors.find(item => item.parameter === parameter || item.parameter.startsWith(`${parameter}.`))
      if (hit !== undefined) return { ok: false, code: ERR.CONFIG_INVALID, ...hit }
    }
    return { ok: true }
  }

  // 撞名:与 tasks.json 里除本条配置任务以外的任何任务重名(不区分大小写、去首尾空白)。
  // 名字已有主:除了它自己以外,别的配置的 label(含 taskLabel)或任何任务都叫这个名字
  function labelTaken(label, { tasks, configs, self }) {
    const target = normalizeName(label)
    const selfTaskLabel = self === null || self === undefined ? null : taskLabelOf(self)
    for (const task of tasks ?? []) {
      if (normalizeName(task?.label) !== target) continue
      if (selfTaskLabel !== null && task?.label === selfTaskLabel) continue
      return typeof task?.label === 'string' ? task.label : label
    }
    for (const config of configs ?? []) {
      if (self !== null && self !== undefined && config.configId === self.configId) continue
      if (normalizeName(config.label) === target) return config.label
    }
    return null
  }

  // 写盘前校验 taskLabel:判据顺序在 editor-util.resolveTaskLabel 里(先名字,再 digest)
  function checkTaskLabel({ config, tasks, configs }) {
    if (trimmed(config.command) === '' && trimmed(config.taskLabel) === '') return { ok: true, taskLabel: config.label }
    const owned = configs.map((item) => taskLabelOf(item)).filter((item) => typeof item === 'string')
    return resolveTaskLabel({
      taskLabel: taskLabelOf(config),
      label: config.label,
      digest: digestOfConfig(config),
      tasks,
      ownedLabels: owned,
      digestOf: (task) => digestOfTask(task),
    })
  }

  // ---------- 保存 ----------

  // 更新时没写的字段保持原值(r24 L868):磁盘上顶层字段直接沿用;
  // 任务字段(command/args/options)在磁盘形状里住在 existing.task 里
  const UPDATE_TOP_FIELDS = Object.freeze(['label', 'targetId', 'group', 'order', 'hidden', 'hooks', 'sdkId', 'sdkProfileId', 'sdkValues'])
  function mergeUpdateDraft(existing, configuration) {
    const draft = { ...configuration }
    for (const key of UPDATE_TOP_FIELDS) {
      if (draft[key] === undefined && existing[key] !== undefined) draft[key] = existing[key]
    }
    const task = isPlainObject(existing.task) ? existing.task : {}
    if (draft.command === undefined && task.command !== undefined) draft.command = task.command
    if (draft.args === undefined && task.args !== undefined) draft.args = Array.isArray(task.args) ? [...task.args] : task.args
    // options 的 cwd / env 是两个独立字段,各自判断有没有写
    const options = isPlainObject(draft.options) ? { ...draft.options } : {}
    const prior = isPlainObject(task.options) ? task.options : {}
    if (options.cwd === undefined && prior.cwd !== undefined) options.cwd = prior.cwd
    if (options.env === undefined && prior.env !== undefined) options.env = { ...prior.env }
    if (Object.keys(options).length > 0) draft.options = options
    return draft
  }

  /**
   * 编辑器保存。参数:
   *   configuration   草稿(前端给的形态)
   *   mode            'create' | 'update' | 'save-as'
   *   base            编辑基准；显式覆盖时使用展示冲突前已复核的快照
   *   overwrite       仅覆盖已复核的当前配置
   *   expectedRevision 显式传了就必须等于磁盘上的 txn.seq
   */
  async function saveConfiguration({ configuration, mode = 'update', base, overwrite = false, expectedRevision, workspace: requested, missingConfigId, orders, ensureGroup = null }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withLock(ws, async (loaded, storeCommit) => {
      if (!isPlainObject(configuration)) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'shape', parameter: 'configuration' }

      // 普通保存对比打开时的基准；明确覆盖对比展示冲突时已复核的快照。
      const diskConfigs = loaded.ledger.configs
      if (!['create', 'update', 'save-as'].includes(mode)) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-mode', parameter: 'mode' }
      const rawId = configuration.configId
      const existing = typeof rawId === 'string' ? diskConfigs.find((item) => item.configId === rawId) ?? null : null
      // 更新时对象不见了(编辑期间被别处删除):config/not-found,不静默复活。
      // 这一判断先于外部修改比对:对象没了是打开期间的冲突,报成「外部修改」会把用户引到覆盖上。
      // 「新建」不判:它要的就是把这个 configId 再建一条(退役与占用的放行名单在后面按规则拦)
      if (mode === 'update' && existing === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found', configId: rawId ?? null }

      // orders(可选)与本次保存一次落盘:形状与指向都在写盘前判,任何一项不合法两个文件原字节不动
      const orderPlan = orders == null || mode === 'save-as' ? { ok: true, wanted: null } : ordersPlanOf(orders, diskConfigs)
      if (orderPlan.ok === false) return orderPlan.error

      if (overwrite && base == null) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-base', parameter: 'base' }
      // 另存不更新任何现存项，被删草稿的旧基准不能阻止分配新身份。
      const conflict = mode === 'save-as' && !overwrite ? null : snapshotConflict(loaded, base)
      if (conflict) return conflict
      // 另存为只换身份，草稿名称确实被占用时才生成副本名。
      let draft = configuration
      if (mode === 'save-as') {
        if (!validateConfigId(missingConfigId).ok) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'invalid-id', parameter: 'missingConfigId' }
        if (labelTaken(configuration.label, { tasks: loaded.tasks, configs: diskConfigs })) {
          const decided = generateCopyName(configuration.label, {
            taskLabels: loaded.tasks.map(task => task?.label).filter(item => typeof item === 'string'),
            configLabels: diskConfigs.map(item => item.label),
          })
          if (!decided.ok) return { ok: false, code: ERR.CONFIG_INVALID, reason: decided.reason, parameter: 'label' }
          draft = { ...configuration, label: decided.label }
        }
        loaded = { ...loaded, missingConfigId }
      }

      // 更新语义(r24 L868):没写的字段保持原值,不是清空;显式 null / 空数组 / 空串 / 空对象才是清掉。
      // 校验前先合:缺 label / command 的更新是「沿用磁盘上那条」,不是 not-string
      if (mode === 'update') {
        draft = mergeUpdateDraft(existing, draft)
      }

      const settingsLoaded = await loadSettings()
      // 实例只选择环境；只有显式指定的模板才能派生命令。
      const boundSdkId = sdkIdOf(draft)
      if (boundSdkId) draft = { ...draft, targetId: null }
      if (boundSdkId || draft.sdkProfileId != null) {
        if (!settingsLoaded.ok) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason }
        const instance = boundSdkId && settingsLoaded.settings.sdks?.find(item => sdkIdOf(item) === boundSdkId)
        if (boundSdkId && !instance) {
          // 省略更新沿用旧绑定:坏引用保留可修，显式触碰 sdkId 才拒绝。
          if (configuration.sdkId !== undefined) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-unavailable', parameter: 'sdkId' }
        } else if (draft.sdkProfileId != null) {
          if (instance && instance.type !== draft.sdkProfileId) {
            return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-instance-profile-conflict', parameter: 'sdkId' }
          }
          const profile = settingsLoaded.settings.sdkProfiles?.find(item => item.id === draft.sdkProfileId)
          if (!profile) return { ok: false, code: ERR.CONFIG_INVALID, parameter: 'sdkProfileId', reason: 'sdk-profile-not-found' }
          const targetId = instance?.targetId ?? draft.targetId
          if (targetId) {
            const reason = syncTargetError(profile, environmentTargetsOf(settingsLoaded.settings).find(item => item.targetId === targetId))
            if (reason) return { ok: false, code: ERR.CONFIG_INVALID, parameter: instance ? 'sdkId' : 'targetId', reason }
          }
          const resolved = resolveSdkCommand(profile, 'run', draft.sdkValues ?? {})
          if (!resolved.ok) return { ok: false, code: ERR.CONFIG_INVALID, parameter: `sdkValues.${resolved.field}`, reason: resolved.reason }
          if (Array.isArray(draft.hooks) && draft.hooks.some(item => item?.kind === 'build' && !Object.hasOwn(item, 'command'))) {
            const build = resolveSdkCommand(profile, 'build', draft.sdkValues ?? {})
            if (!build.ok) return { ok: false, code: ERR.CONFIG_INVALID, parameter: build.field === 'build' ? 'hooks' : `sdkValues.${build.field}`, reason: build.reason }
          }
          draft = { ...draft, command: resolved.command, args: resolved.args }
        }
      }
      // 字段合法性(顺序见 FIELD_ORDER)
      const fields = validateFields(draft, mode === 'update' ? existing : null)
      if (fields.ok === false) return fields

      const targetId = draft.targetId ?? null
      if (targetId !== null) {
        if (settingsLoaded.ok === false) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason }
        const targets = environmentTargetsOf(settingsLoaded.settings)
        if (targets.some((item) => (item.targetId ?? item.id) === targetId) === false) {
          return { ok: false, code: ERR.CONFIG_INVALID, reason: 'target-not-found', parameter: 'targetId' }
        }
      }

      const updating = mode === 'update'
      const configId = updating ? existing.configId : null
      const requestedId = mode === 'create' && typeof rawId === 'string' ? rawId : null
      return buildAndCommit({ loaded, configuration: draft, mode: updating ? 'update' : 'create', existing: updating ? existing : null, configId, requestedId, overwrite, expectedRevision, storeCommit, orders: orderPlan.wanted, ensureGroup })
    })
  }

  // 只做校验与内存构造,不写盘。单条保存与批量导入共用,批量导入在一个事务内连续调用它。
  function planCommittedConfiguration({ loaded, configuration, mode, existing, configId, requestedId, overwrite, expectedRevision, orders = null }) {
    const diskConfigs = loaded.ledger.configs
    const labelCheck = trimmed(configuration.label)
    // 新 id:调用方自带的要过放行名单,没带的由适配器按名字生成
    let nextId = configId
    if (nextId === null && typeof requestedId === 'string') {
      // 形状、保留名、退役集、孤儿记录、现存 ID 五条放行名单(第 12 节 configId 那一格)
      const shape = validateConfigId(requestedId)
      if (shape.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: shape.reason, parameter: 'configId' }
      if (retiredIdsOf(loaded.ledger).includes(requestedId)) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'retired-id', parameter: 'configId' }
      }
      if (new Set(orphanIds?.(loaded.workspace) ?? []).has(requestedId)) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'orphan-record-exists', parameter: 'configId' }
      }
      if (diskConfigs.some((item) => item.configId === requestedId)) {
        return { ok: false, code: ERR.CONFIG_INVALID, reason: 'duplicate-config-id', parameter: 'configId' }
      }
      nextId = requestedId
    } else if (nextId === null) {
      const generated = generateConfigId(labelCheck, {
        taken: new Set([
          ...diskConfigs.map((item) => item.configId),
          ...retiredIdsOf(loaded.ledger),
          ...(orphanIds?.(loaded.workspace) ?? []),
          loaded.missingConfigId,
        ]),
      })
      if (generated.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: generated.reason, parameter: 'configId' }
      nextId = generated.configId
    }

    // 撞名:本次提交的 label 与磁盘上现有的其它任务重名。
    // 写盘按名字定位任务块,任务文件里已有同名任务就等于会覆盖别人的任务,一律拒绝;
    // 账本里别的配置占了这个名字(哪怕它的任务此刻不在文件里,下一次写盘会写出来)也拒绝
    const taken = labelTaken(labelCheck, { tasks: loaded.tasks, configs: diskConfigs, self: existing })
    if (taken !== null) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'label-taken', parameter: 'label', label: taken }
    }
    const conflict = revisionConflict(loaded, expectedRevision)
    if (conflict) return conflict

    // 新配置默认排在末尾:order 缺省时取当前最后一个单元的键加大步长
    const order = Number.isInteger(configuration.order)
      ? configuration.order
      : existing !== null && Number.isInteger(existing.order)
        ? existing.order
        : defaultOrderFor({ configs: diskConfigs, groups: loaded.ledger.groups ?? [] }) ?? 0

    // 草稿只提供平铺字段；任务副本从这些字段生成，扩展键只信任本次锁内读取的原件。
    const committed = normalizeConfig({ ...configuration, task: undefined, taskLabel: labelCheck, configId: nextId, label: labelCheck, order })
    if (existing?.extra) committed.extra = existing.extra

    // 写盘前校验 taskLabel(只在更新时:新建/复制/另存为的 taskLabel 由本次写盘按新任务名写入)。
    // 覆盖是显式选择「按草稿写回」,任务文件对不上是被覆盖掉的内容,不再当作损坏拦下。
    // digest 按「候选账本里的那条任务」算,不按草稿算:任务文件此刻还是旧内容,
    // 拿改过命令的草稿去比,任何改命令的保存都会把自己判成损坏。
    // 它的用途只有一个——用户改过任务内容、且没改任务名时认出「还是那条任务」。
    let renameFrom = null
    if (mode === 'update' && overwrite !== true) {
      const probe = existingTaskLabel(committed, existing)
      const onDisk = (loaded.tasks ?? []).find((task) => task?.label === probe) ?? null
      // 按**磁盘上那条任务的内容**构造比对对象:这一格的问句是「补充文件里的 taskLabel 还指得准吗」,
      // 答案是拿旧内容去比旧任务。拿改后的命令去比,任何改命令的保存都会把自己判成对不上
      const probeCopy = onDisk === null ? null : taskCopyOf({ taskLabel: probe, command: onDisk.command, args: onDisk.args, options: onDisk.options })
      const checked = onDisk === null
        ? { ok: true }
        : checkTaskLabel({
          config: { configId: committed.configId, label: probe, task: probeCopy, taskLabel: probe },
          tasks: loaded.tasks,
          configs: diskConfigs,
        })
      if (checked.ok === false) {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'taskLabel-mismatch', detail: '补充文件里的 taskLabel 与任务文件对不上' }
      }
      // 用户在文件里改过任务名时，按认领到的名字定位原块。
      renameFrom = checked.by === 'digest' ? checked.taskLabel : null
    }

    // 候选账本:只替换它自己那一条,其余每条原样保留
    const nextConfigs = existing === null
      ? [...diskConfigs, committed]
      : diskConfigs.map((item) => (item.configId === existing.configId ? committed : item))
    // orders 命中的现存配置改 order(含本次更新的这条);新建的那条不在 orders 里,order 仍由草稿决定
    const finalConfigs = orders === null
      ? nextConfigs
      : nextConfigs.map((item) => (orders.has(item.configId) ? { ...item, order: orders.get(item.configId) } : item))
    const selfConfig = finalConfigs.find((item) => item.configId === committed.configId) ?? committed
    return { ok: true, committed, finalConfigs, selfConfig, renameFrom }
  }

  function groupPlan(ledger, ensureGroup) {
    const groups = ledger.groups ?? []
    if (typeof ensureGroup !== 'string') return { groups }
    const next = withGroupMetadata(groups, ensureGroup)
    return { groups: next, name: groupByName(next, ensureGroup).name }
  }

  async function buildAndCommit({ loaded, configuration, mode, existing, configId, requestedId, overwrite, expectedRevision, storeCommit, orders = null, ensureGroup = null }) {
    const group = groupPlan(loaded.ledger, existing === null ? ensureGroup : null)
    if (group.name !== undefined) configuration = { ...configuration, group: group.name }
    const planned = planCommittedConfiguration({ loaded, configuration, mode, existing, configId, requestedId, overwrite, expectedRevision, orders })
    if (planned.ok === false) return planned
    const { committed, finalConfigs, selfConfig, renameFrom } = planned

    // 候选任务文件:在磁盘上的用户任务之间按名字改写本条任务
    let tasksPlan
    if (overwrite === true) {
      tasksPlan = overwritePlan({ loaded, committed, existing })
    } else {
      tasksPlan = null
    }
    const rewritten = tasksPlan ?? rewritePlan({ loaded, committed, existing, renameFrom })
    if (rewritten.ok === false) return { ok: false, code: rewritten.code ?? ERR.INTERNAL, reason: rewritten.reason }

    const result = await storeCommit({
      tasksText: rewritten.text,
      ledger: { ...loaded.ledger, configs: finalConfigs, groups: group.groups },
      exempt: existing === null ? { [committed.configId]: 'created' } : null,
    })
    if (result.ok === false) return result
    return {
      ok: true,
      mode,
      config: viewOf(selfConfig),
      configId: committed.configId,
      revision: result.revision,
      discardedExternal: overwrite === true,
      notReplaced: rewritten.keepNames ?? [],
      appended: rewritten.appended ?? [],
    }
  }

  // 普通保存:按名字就地改写这一条任务;磁盘上没有就追加
  function rewritePlan({ loaded, committed, existing, renameFrom }) {
    if (loaded.tasksText === null || loaded.tasksText === undefined) {
      // 全新文件:从头生成,只含这一条
      return { ok: true, text: rebuildTasksFile([taskOfConfig(committed)]), appended: [committed.label] }
    }
    const projected = taskOfConfig(committed)
    // 老任务的工作区根占位符和未指定目录等价；只调整账本时保留原块。
    const original = existing && loaded.tasks.find(item => item.label === taskLabelOf(existing))
    if (original?.options?.cwd === '${workspaceFolder}' && projected.options.cwd === undefined && !existing.task?.options?.cwd) {
      projected.options.cwd = original.options.cwd
    }
    const sourceLabel = renameFrom ?? taskLabelOf(existing) ?? committed.label
    const newBlocks = new Map([[sourceLabel, projected]])
    // r24 L165 / L181-182:对账判出的「任务缺失、按副本重建」先记在内存里,
    // 在下一次成功保存时随保存一起写盘。别的配置缺的那条任务不属于这次保存的任务,
    // 但增量必须跟着落盘,否则它永远只是每次读取都重算一遍的结论,磁盘上的缺口一直补不上
    const pending = [{ label: committed.label, task: projected }, ...rebuildPendingsOf({ loaded, skip: new Set([committed.configId]) })]
    return rewriteTasks(loaded.tasksText, { newBlocks, pending, managed: new Set(loaded.ledger.configs.map(taskLabelOf)) })
  }

  // 批量新增的任务投影:所有新配置一次改写,并沿用单条保存补建缺失任务的口径。
  function batchTasksPlanOf({ loaded, committedList, finalConfigs }) {
    const blocks = committedList.map((config) => ({ label: config.label, task: taskOfConfig(config) }))
    if (loaded.tasksText === null || loaded.tasksText === undefined) {
      return { ok: true, text: rebuildTasksFile(committedList.map((config) => taskOfConfig(config))), appended: blocks.map((item) => item.label) }
    }
    return rewriteTasks(loaded.tasksText, {
      newBlocks: new Map(blocks.map((item) => [item.label, item.task])),
      remove: new Set(),
      pending: [
        ...blocks,
        ...rebuildPendingsOf({ loaded, skip: new Set(committedList.map((config) => config.configId)) }),
      ],
      managed: new Set(finalConfigs.map(taskLabelOf)),
    })
  }

  // 账本里「任务已缺失」的配置,按 r24 第 4 行判据:它的 taskLabel 名下的任务此刻不在 tasks.json 里。
  // skip 是本次写盘自己负责的那些 configId(正在保存的一条 / 正在删除的一条),
  // 它们由各自的 newBlocks、remove 处理,不在这里算「缺失」
  function missingTaskConfigs({ loaded, skip = new Set() }) {
    const present = new Set(
      (Array.isArray(loaded.tasks) ? loaded.tasks : [])
        .map((task) => (typeof task?.label === 'string' ? task.label.trim() : ''))
        .filter((label) => label !== ''),
    )
    const configs = Array.isArray(loaded.ledger?.configs) ? loaded.ledger.configs : []
    return configs.filter((config) => {
      if (skip.has(config.configId)) return false
      const label = taskLabelOf(config)
      return label !== '' && present.has(label) === false
    })
  }

  // 缺失任务的重建增量:r24 L165 要求它们随下一次成功保存一起落盘。
  // 删除、复制、普通保存三条写路径都从这里取,缺一条就会在磁盘上留下补不上的缺口
  function rebuildPendingsOf({ loaded, skip }) {
    return missingTaskConfigs({ loaded, skip }).map((config) => ({ label: taskLabelOf(config), task: taskOfConfig(config) }))
  }

  // 覆盖只写当前草稿，不按旧账本重新生成相邻任务。
  // 哪些名字算 DSH 任务、哪些名字已被用户任务占用,由 editor-util.planOverwrite 判定。
  function overwritePlan({ loaded, committed, existing = null }) {
    if (loaded.tasksMissing) return rewritePlan({ loaded, committed, existing })
    // 与原位写入一致：只有同名首条参与归属判定，后续用户任务既不替换也不阻止首条改名。
    const firstByLabel = new Map()
    for (const task of loaded.tasks) {
      if (typeof task?.label === 'string' && !firstByLabel.has(task.label)) firstByLabel.set(task.label, task)
    }
    const sourceLabel = taskLabelOf(existing) ?? committed.label
    const plan = planOverwrite({
      tasks: firstByLabel.values(),
      configs: loaded.disk.ledger.configs,
      // 草稿可能已有编辑器打开时从任务文件读到的新参数，按原任务名核对其内容。
      drafts: [{ ...committed, taskLabel: sourceLabel }],
      // 账本配置与草稿的任务在 task 副本里(走 digestOfConfig),磁盘任务块是平铺形态(走 digestOfTask)
      digestOf: (item) => (isPlainObject(item?.task) ? digestOfConfig(item) : digestOfTask(item)),
    })
    // 名字被用户任务占着的那些:即使落在 newBlocks 里也不替换
    const keepNames = new Set(plan.protectedLabels)
    // 无法确认原块归属时拒绝改名，不能保留旧块再追加丢失扩展的副本。
    if (keepNames.has(sourceLabel)) return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'taskLabel-mismatch' }
    const projected = taskOfConfig(committed)
    const newBlocks = new Map([[sourceLabel, projected]])
    const written = rewriteTasks(loaded.tasksText ?? '', {
      newBlocks,
      keepNames,
      managed: new Set(loaded.ledger.configs.map(taskLabelOf)),
      pending: [{ label: committed.label, task: projected }],
    })
    if (written.ok === false) return written
    return { ...written, keepNames: [...keepNames] }
  }

  // ---------- 复制 ----------

  async function duplicateConfiguration({ configId, label, expectedRevision, base, workspace: requested, group: groupOverride, ensureGroup = null }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withLock(ws, async (loaded, storeCommit) => {
      const source = loaded.ledger.configs.find((item) => item.configId === configId) ?? null
      if (source === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found' }
      const conflict = revisionConflict(loaded, expectedRevision) ?? snapshotConflict(loaded, base)
      if (conflict) return conflict

      if (label != null && typeof label !== 'string') return { ok: false, code: ERR.CONFIG_INVALID, reason: 'not-string', parameter: 'label' }

      // 撞名只按任务名与配置名决定的那个名字判:撞了就自动加序号,不把调用方点两下当成错误
      const decided = generateCopyName(
        typeof label === 'string' && trimmed(label) !== '' ? trimmed(label) : source.label,
        {
          taskLabels: loaded.tasks.map((task) => task?.label).filter((item) => typeof item === 'string'),
          configLabels: loaded.ledger.configs.map((item) => item.label),
        },
      )
      if (decided.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: decided.reason, parameter: 'label' }

      const id = generateConfigId(decided.label, {
        taken: new Set([
          ...loaded.ledger.configs.map((item) => item.configId),
          ...retiredIdsOf(loaded.ledger),
          ...(orphanIds?.(ws) ?? []),
        ]),
      })
      if (id.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: id.reason, parameter: 'configId' }

      // 副本排在原配置之后:hidden 不继承,其余字段(分组、lifecycle、targetId)继承。
      // task 副本要整块换成新任务名 —— 展开 ...source 会把它一起带过来,那样副本与原配置指着同一条任务
      const group = groupPlan(loaded.ledger, ensureGroup)
      const copy = normalizeConfig({
        ...source,
        ...(source.sdkId ? { targetId: null } : {}),
        task: { ...(source.task ?? {}), taskLabel: decided.label },
        group: group.name ?? (typeof groupOverride === 'string' ? groupOverride : source.group),
        configId: id.configId,
        label: decided.label,
        taskLabel: decided.label,
        hidden: false,
        order: orderAfter({ source, configs: loaded.ledger.configs, groups: loaded.ledger.groups ?? [] }),
      })
      const nextConfigs = insertAfter(loaded.ledger.configs, source.configId, copy)
      if (copy.order == null) {
        // 相邻整数间没有空位，给后继配置腾出一个位置。
        copy.order = source.order + 1
        const occupied = new Set(loaded.ledger.configs.map(item => item.order))
        let free = copy.order
        while (occupied.has(free) && Number.isSafeInteger(free)) free++
        if (!Number.isSafeInteger(free)) return { ok: false, code: ERR.INTERNAL, detail: '排序值超出范围' }
        for (let i = 0; i < nextConfigs.length; i++) {
          const item = nextConfigs[i]
          if (item !== copy && item.order >= copy.order && item.order < free) nextConfigs[i] = { ...item, order: item.order + 1 }
        }
      }
      const rewritten = loaded.tasksText === null || loaded.tasksText === undefined
        ? { ok: true, text: rebuildTasksFile([copy]), appended: [copy.label] }
        : rewriteTasks(loaded.tasksText, {
          managed: new Set(loaded.ledger.configs.map(taskLabelOf)),
          newBlocks: new Map(),
          // 副本之外,顺带把别的配置缺失的任务补回来(r24 L165)
          pending: [{ label: copy.label, task: taskOfConfig(copy) }, ...rebuildPendingsOf({ loaded, skip: new Set() })],
        })
      if (rewritten.ok === false) return { ok: false, code: rewritten.code ?? ERR.INTERNAL, reason: rewritten.reason }
      const result = await storeCommit({
        tasksText: rewritten.text,
        ledger: { ...loaded.ledger, configs: nextConfigs, groups: group.groups },
        exempt: { [copy.configId]: 'duplicated' },
        returnBase: base != null,
      })
      if (result.ok === false) return result
      const reply = { ok: true, config: viewOf(copy), configId: copy.configId, revision: result.revision, appended: rewritten.appended ?? [] }
      if (base != null) reply.base = result.base
      return reply
    })
  }

  // ---------- 删除 ----------

  async function deleteConfiguration({ configId, expectedRevision, base, workspace: requested }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withLock(ws, async (loaded, storeCommit) => {
      const target = loaded.ledger.configs.find((item) => item.configId === configId) ?? null
      if (target === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found' }
      const conflict = revisionConflict(loaded, expectedRevision) ?? snapshotConflict(loaded, base)
      if (conflict) return conflict
      const nextConfigs = loaded.ledger.configs.filter((item) => item.configId !== configId)
      const retired = new Set(retiredIdsOf(loaded.ledger))
      retired.add(configId)
      // 删的依据是 taskLabel 而不是 label:只删适配器自己写进去的那一条。
      // 同一次写盘顺带把别的配置缺失的任务补回来(r24 L165):删除本身也是「下一次保存」
      const rewritten = loaded.tasksText === null || loaded.tasksText === undefined
        ? { ok: true, text: null }
        : rewriteTasks(loaded.tasksText, {
          managed: new Set(nextConfigs.map(taskLabelOf)),
          newBlocks: new Map(),
          remove: new Set([taskLabelOf(target)]),
          pending: rebuildPendingsOf({ loaded, skip: new Set([target.configId]) }),
        })
      if (rewritten.ok === false) return { ok: false, code: rewritten.code ?? ERR.INTERNAL, reason: rewritten.reason }
      const result = await storeCommit({
        ledger: { ...loaded.ledger, configs: nextConfigs, retiredIds: [...retired] },
        tasksText: rewritten.text,
        returnBase: base !== undefined,
      })
      if (result.ok === false) return result
      await onDeleted?.(ws, target)
      // base 只在编辑器删除(带了基准)时返回:面板与 Agent 的删除响应保持原形状
      if (base === undefined) return { ok: true, configId, revision: result.revision }
      return { ok: true, configId, revision: result.revision, base: result.base }
    })
  }

  // ---------- tasks.json 缺失后的重建 ----------

  async function rebuildTasks({ confirm, workspace: requested }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    if (confirm !== true) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'confirm-required' }
    return withLock(ws, async (loaded, storeCommit) => {
      if (loaded.tasksMissing !== true) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'tasks-file-present' }
      const configs = loaded.ledger.configs
      // 按账本 configs 的书写顺序逐条写入,顶层补上 version
      const text = rebuildTasksFile(configs.map((config) => taskOfConfig(config)))
      const result = await storeCommit({ tasksText: text, ledger: loaded.ledger })
      if (result.ok === false) return result
      return { ok: true, revision: result.revision, rebuilt: configs.length, tasksPath: tasksPathOf(ws) }
    }, true)
  }

  // ---------- 工作区扫描与批量导入 ----------

  async function scanProjects({ workspace: requested, options } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    // 文件系统扫描不持锁,读取账本与标注单独进读锁
    const scanned = await scanProject(ws, options)
    if (scanned.ok !== true) return scanned
    return withReadLock(ws, async (loaded) => {
      return {
        ...scanned,
        suggestions: annotateSuggestions({
          suggestions: scanned.suggestions,
          configs: loaded.ledger.configs,
          tasks: loaded.tasks ?? [],
        }),
      }
    })
  }

  async function importScan({ workspace: requested, keys } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    if (Array.isArray(keys) === false || keys.length === 0 || keys.some((key) => typeof key !== 'string')) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'keys-required' }
    }
    if (keys.length > SCAN_IMPORT_MAX_KEYS) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'keys-limit-exceeded' }
    }
    // 同一个 key 只代表一条建议;重复键按首次出现去重,不计入 skipped
    const selectedKeys = [...new Set(keys)]
    return await queueImport(ws, () => runImportScan(ws, selectedKeys))
  }

  async function runImportScan(ws, selectedKeys) {
    // 重新扫描一次:只信任此刻工作区里仍存在的建议
    const scanned = await scanProject(ws)
    if (scanned.ok !== true) return scanned
    const byKey = new Map(scanned.suggestions.map((suggestion) => [suggestion.key, suggestion]))
    const selected = selectedKeys.map((key) => byKey.get(key) ?? null)
    if (selected.some((suggestion) => suggestion === null)) {
      return { ok: false, code: ERR.CONFIG_INVALID, reason: 'scan-selection-changed' }
    }
    // 读锁只取版本基线;所有选中项的构造、任务文件改写与提交都在下面同一个写事务内完成
    const snapshot = await withReadLock(ws, async (loaded) => {
      return { ok: true, revision: loaded.revision }
    })
    if (snapshot.ok === false) return snapshot
    return withLock(ws, async (loaded, storeCommit) => {
      const configs = loaded.ledger.configs ?? []
      const labels = [
        ...configs.map((config) => config.label),
        ...configs.map((config) => taskLabelOf(config)),
        ...configs.map((config) => config.task?.taskLabel),
        ...(loaded.tasks ?? []).map((task) => task?.label),
      ].filter((label) => typeof label === 'string' && label.trim() !== '')
      const state = {
        configs,
        semantics: new Set(configs.map((config) => semanticKeyOfConfig(config))),
        labels: new Set(labels.map((label) => normalizeName(label))),
        skipped: 0,
        planned: [],
      }
      let settingsChecked = false
      const failed = (result, label) => ({
        ok: false,
        code: result.code ?? ERR.INTERNAL,
        reason: result.reason,
        parameter: result.parameter,
        label,
        added: 0,
        skipped: state.skipped,
        configIds: [],
        ...(result.detail === undefined ? {} : { detail: result.detail }),
        ...(result.restoreFailed === true ? { restoreFailed: true } : {}),
        ...(result.inconsistent === true ? { inconsistent: true } : {}),
        ...(result.keptExternal === true ? { keptExternal: true } : {}),
      })
      for (const suggestion of selected) {
        const semantic = semanticKeyOfConfig(suggestion)
        if (state.semantics.has(semantic)) {
          state.skipped += 1
          continue
        }
        let label = suggestion.label
        if (state.labels.has(normalizeName(label))) {
          const decided = generateCopyName(label, { taskLabels: [...state.labels], configLabels: [] })
          if (decided.ok === false) {
            return failed({ code: ERR.CONFIG_INVALID, reason: decided.reason, parameter: 'label' }, label)
          }
          label = decided.label
        }
        if (settingsChecked === false) {
          await loadSettings()
          settingsChecked = true
        }
        const configuration = { label, command: suggestion.command, args: suggestion.args, options: suggestion.options }
        const fields = validateFields(configuration, null)
        if (fields.ok === false) return failed(fields, label)
        const planned = planCommittedConfiguration({
          loaded: { ...loaded, ledger: { ...loaded.ledger, configs: state.configs } },
          configuration,
          mode: 'create',
          existing: null,
          configId: null,
          requestedId: null,
          overwrite: false,
          // 第一次真正构造时沿用快照的版本校验;全部跳过时不做无意义的版本冲突
          expectedRevision: state.planned.length === 0 && typeof snapshot.revision === 'number' ? snapshot.revision : undefined,
          orders: null,
        })
        if (planned.ok === false) return failed(planned, label)
        state.configs = planned.finalConfigs
        state.planned.push({ committed: planned.committed, label })
        state.semantics.add(semantic)
        state.labels.add(normalizeName(label))
      }
      if (state.planned.length === 0) {
        return { ok: true, added: 0, skipped: state.skipped, configIds: [], revision: loaded.revision }
      }
      const diskSupplement = await readSupplement(ws)
      if (diskSupplement.ok === false) {
        return failed({
          code: diskSupplement.reason === 'storage-path-invalid' ? ERR.WORKSPACE_UNAVAILABLE : ERR.CONFIG_CORRUPTED,
          reason: diskSupplement.reason,
          detail: diskSupplement.detail,
        }, null)
      }
      if ((diskSupplement.revision ?? null) !== (loaded.revision ?? null)) {
        return failed({ code: ERR.CONFIG_CONFLICT, reason: 'revision-mismatch', revision: diskSupplement.revision }, null)
      }
      const committedList = state.planned.map((item) => item.committed)
      const tasksPlan = batchTasksPlanOf({ loaded, committedList, finalConfigs: state.configs })
      if (tasksPlan.ok === false) {
        return failed({ code: tasksPlan.code ?? ERR.INTERNAL, reason: tasksPlan.reason }, null)
      }
      const result = await storeCommit({
        tasksText: tasksPlan.text,
        ledger: { ...loaded.ledger, configs: state.configs },
        exempt: Object.fromEntries(committedList.map((config) => [config.configId, 'created'])),
      })
      if (result.ok === false) return failed(result, null)
      return {
        ok: true,
        added: committedList.length,
        skipped: state.skipped,
        configIds: committedList.map((config) => config.configId),
        revision: result.revision,
      }
    })
  }

  return {
    openEditor,
    recheck,
    saveConfiguration,
    duplicateConfiguration,
    deleteConfiguration,
    rebuildTasks,
    scanProjects,
    importScan,
  }
}

// ---------- 编号与排序 ----------

const CONFIG_ID_MAX = 64

// 由名字派生一个合法的 configId,撞上放行名单就加序号
export function generateConfigId(label, { taken }) {
  const base =
    String(label ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, CONFIG_ID_MAX - 8) || 'config'
  for (let serial = 0; serial < 10000; serial += 1) {
    const suffix = serial === 0 ? '' : `-${serial + 1}`
    const candidate = `${base.slice(0, CONFIG_ID_MAX - suffix.length)}${suffix}`
    if (!validateConfigId(candidate).ok) continue
    if (taken.has(candidate)) continue
    return { ok: true, configId: candidate }
  }
  return { ok: false, reason: 'config-id-exhausted' }
}

// 副本的 order:落在「原配置与它在同一分组内的紧邻后继之间」;原配置是该分组最后一个成员时取其后
function orderAfter({ source, configs, groups }) {
  const siblings = configs
    .filter((item) => (item.group ?? null) === (source.group ?? null) && item.configId !== source.configId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const next = siblings.find((item) => (item.order ?? 0) > (source.order ?? 0))
  if (next === undefined) return (source.order ?? 0) + 1
  const gap = next.order - source.order
  if (gap <= 1) return null
  void groups
  return source.order + Math.floor(gap / 2)
}

function insertAfter(configs, afterConfigId, copy) {
  const out = []
  for (const config of configs) {
    out.push(config)
    if (config.configId === afterConfigId) out.push(copy)
  }
  return out
}
