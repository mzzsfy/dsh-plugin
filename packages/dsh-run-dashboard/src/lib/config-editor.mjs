// 配置编辑器的服务端:读取快照、外部修改检测、保存、复制、另存为、重建任务文件。
// 第 3 节(配置编辑与存储)与第 12 节 config.save / config.delete / config.duplicate 的落地点。
//
// 指纹口径:补充文件除 txn 之外的全部语义内容 + tasks.json 的全部任务。
// 语义对象的定义在 editor-util.js(前端也用同一份),这里只给哈希编码。
// 编码自由度属于第 13 节留下的实现细节;「语义相等 ⇔ 指纹相等」必须成立。

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { diffSnapshot, generateCopyName, ledgerSemantics, normalizeName, planOverwrite, resolveTaskLabel, taskSemantics } from '../editor-util.js'
import { rebuildTasksFile, renameTaskLabels, rewriteTasks } from './config-projection.mjs'
import { DSH_TASK_TYPE, configsFingerprintOf, digestOfConfig, flatConfigOf, sdkIdOf, semanticKeyOfConfig, taskCopyOf, taskOfConfig } from './config-task.mjs'
import { validateHooks } from '../model/run-hooks.js'
import { resolveSdkCommand, sdkCatalog } from '../model/sdk-profile.js'
import { resolveConfigTarget, resolveTarget } from './targets.mjs'
import { sdkToolsAvailable } from './sdk-runtime.mjs'
import { serverIdOf } from './docker-servers.mjs'
import { environmentTargetsOf } from './settings.mjs'
import { digestOfTask, emptyLedger, groupByName, normalizeConfig, readSupplement, retiredIdsOf, storageWritableOf, SUPPLEMENT_VERSION, validateConfigId, withGroupMetadata, writeSupplement, WRITE_PERMISSION_CODES } from './ledger.mjs'
import { defaultOrderFor } from './order.mjs'
import { validateBuildShape } from './prepare.mjs'
import { TASKS_FILE, VSCODE_DIR, parseTasksText } from './jsonc.mjs'
import { annotateSuggestions, scanProject, SCAN_MAX_SUGGESTIONS } from './project-scan.mjs'
import { reconcile, taskFieldConflictConfigIdsOf } from './reconcile.mjs'
import { taskTextOf } from './tasks-writer.mjs'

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
  'hooks',
])

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')
const configIdOf = (config) => config?.configId ?? null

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

// ---------- 指纹 ----------

export const fingerprintOf = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')

// tasks.json 的语义指纹:只忽略任务数组的书写顺序
export const tasksFingerprintOf = (tasks) =>
  fingerprintOf(
    (tasks ?? [])
      .map((task) => JSON.stringify(taskSemantics(task)))
      .filter((text) => text !== 'null')
      .sort(),
  )

// 编辑器和工作区事务共用账本指纹，避免同一组步骤被重复计算。
export { configsFingerprintOf }

// 整份语义快照的指纹(外部修改检测用它,等价于前端同一套语义对象的编码)
export const snapshotFingerprintOf = ({ ledger, tasks }) =>
  fingerprintOf({ ledger: ledgerSemantics(ledger), tasks: (tasks ?? []).map((task) => taskSemantics(task)).map((task) => JSON.stringify(task)).sort() })

// ---------- 路径 ----------

export const vscodeDirOf = (workspace) => join(workspace, VSCODE_DIR)
export const tasksPathOf = (workspace) => join(vscodeDirOf(workspace), TASKS_FILE)
export const supplementPathOf = (workspace) => join(vscodeDirOf(workspace), 'dsh-tasks.json')

// ---------- 配置视图 ----------

// 补写 taskLabel:缺失、不是字符串、空串或纯空白都按「等于 label」处理(第 3 节唯一的旧文件读取规则)
export const taskLabelOf = (config) =>
  typeof config?.taskLabel === 'string' && config.taskLabel.trim() !== '' ? config.taskLabel.trim() : config?.label ?? null

// 校验 taskLabel 用的名字:磁盘上这条配置原来的 taskLabel,新建时就是本次的 label
const existingTaskLabel = (committed, existing) => (existing === null ? committed.label : taskLabelOf(existing))

export { taskOfConfig, digestOfConfig }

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
    build: config.build ?? null,
    beforeRun: Array.isArray(config.beforeRun) ? [...config.beforeRun] : [],
    ...(Array.isArray(config.hooks) ? { hooks: config.hooks.map((item) => (isPlainObject(item) ? { ...item } : item)) } : {}),
    ...(config.sdkProfileId ? { sdkProfileId: config.sdkProfileId, sdkValues: config.sdkValues ?? {} } : {}),
    reviewNotice: notice,
  }
}

/**
 * 工作区配置适配器。
 *   workspace()       当前请求解出的工作区绝对路径,没有时 null
 *   settings()        读全局设置 → { ok, settings } 或 { ok:false, reason }
 *   orphanIds()       现存未清理记录的 configId 集合
 *   reconcileFor      对账函数(账本与投影 → 对账后的账本 + 提示)
 */
export function createConfigEditor({ workspace, settings, orphanIds, onDeleted, reconcileFor = reconcile, store = null, projectMappings }) {  // 进程内按工作区一把写入锁:面板、编辑器、Agent 对同一工作区的写入串行。
  // 注入 store 时用 store 的那一把(第 8 节 L698 只有一把锁、一个 txn epoch);
  // 没注入时退回本模块自己的,仅为不接 store 的单元测试保留
  const locks = new Map()
  const ownLock = (key, fn) => {
    const tail = locks.get(key) ?? Promise.resolve()
    let release = () => {}
    const gate = new Promise((resolve) => {
      release = resolve
    })
    locks.set(
      key,
      tail.then(() => gate),
    )
    return tail.then(async () => {
      try {
        return await fn()
      } finally {
        release()
      }
    })
  }
  // 统一入口:注入 store 时用它的锁内事务(同一把锁、同一份 epoch、首次访问即迁移)。
  // 回调拿到的是锁内已采信的快照,绝不能再调 store.read/scan —— 那会在同一把锁上二次排队(自锁)。
  // 没注入 store 时退回本模块旧锁并自己读盘,仅为不接 store 的纯单测保留
  // 锁内快照 → fn 可用的形态。seenOf 已把「任务文件缺失」认成带 tasksMissing 的可用快照,
  // 因为那是**可由用户确认后重建**的状态而不是读不出来:重建入口正是处理它的那条路,
  // 需要账本才建得出任务。拒绝与否留给各入口按 loaded.tasksMissing 自己判
  const loadedOf = (loaded) => {
    if (loaded === null || loaded === undefined) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'storage-path-invalid', detail: null }
    if (loaded.ok === true) return loaded
    return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
  }

  // 锁内计算保存副本；冲突检测和失败回滚始终以实际读到的两份文件为准。
  function writeView(loaded) {
    if (!loaded.ok || loaded.tasksMissing || loaded.syntaxError || !loaded.ledger.configs.length) return loaded
    const result = reconcileFor({ configs: loaded.ledger.configs, tasks: loaded.tasks })
    const names = new Set(result.notes.filter(note => note.type === 'renamed').map(note => note.configId))
    if (!names.size) return loaded
    const configs = loaded.ledger.configs.map((config, index) => names.has(config.configId) ? result.configs[index] : config)
    const tasksText = renameTaskLabels(loaded.tasksText, result.taskList)
    const tasks = result.taskList.map(({ task, renameTo }) => renameTo ? { ...task, label: renameTo } : task)
    return { ...loaded, disk: loaded, ledger: { ...loaded.ledger, configs }, tasks, tasksText }
  }

  const withLock = (key, fn) => {
    if (store === null) {
      return ownLock(key, async () => {
        const loaded = await readSemantics(key)
        if (loaded.ok === false && loaded.reason !== 'tasks-file-missing') return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
        return await fn(writeView(loaded), null)
      })
    }
    return store.transact(key, async ({ snapshot, commit }) => {
      const loaded = loadedOf(seenOf(snapshot))
      if (loaded.ok === false) return loaded
      return await fn(writeView(loaded), commit)
    })
  }

  // 只检查不提交的入口(打开编辑器、重算基准、重建前确认)。
  // 没注入 store 时退回旧锁并自己读盘,仅为不接 store 的纯单测保留
  const withReadLock = (key, fn) => {
    if (store === null) {
      return ownLock(key, async () => {
        const loaded = await readSemantics(key)
        if (loaded.ok === false && loaded.reason !== 'tasks-file-missing') return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
        return await fn(loaded)
      })
    }
    return store.inspectLocked(key, async ({ snapshot }) => {
      const loaded = loadedOf(seenOf(snapshot))
      if (loaded.ok === false) return loaded
      return await fn(loaded)
    })
  }

  // 锁内快照 → 编辑器要的「文件原文 + 账本 + 任务」形态。
  // 任务文件的语法/结构判定仍按原文重算一次:快照里给的是解析后的任务,编辑器要报位置
  function seenOf(snapshot) {
    if (snapshot === null || snapshot === undefined) return { ok: false, reason: 'storage-path-invalid', detail: 'no-snapshot' }
    // 错误快照(任务文件缺失)也带 workspace,但整段读出来时它是外层传进来的,这里补一个兜底:
    // 缺了它 tasksPathOf 会拿到 undefined,重建入口就连路径都算不出来
    const ws = snapshot.workspace ?? null
    const tasksText = snapshot.tasksText ?? null
    // 错误快照不带 tasks 段,任务文件缺失由 reason 表达;
    // 这一种要放行给重建入口,所以在这里就认成「缺失」而不是「解析失败」
    const tasksMissing = snapshot.tasks?.missing === true || snapshot.tasksMissing === true || snapshot.reason === 'tasks-file-missing'
    let tasks = []
    let syntaxError = null
    if (tasksMissing === false) {
      const parsed = parseTasksText(tasksText ?? '')
      if (parsed.ok === false) syntaxError = { reason: parsed.reason, message: parsed.message, position: parsed.position ?? null }
      else if (!isPlainObject(parsed.value)) syntaxError = { reason: 'shape-invalid', message: 'tasks.json 顶层必须是对象', position: null }
      else if (parsed.value.tasks !== undefined && !Array.isArray(parsed.value.tasks)) {
        syntaxError = { reason: 'shape-invalid', message: 'tasks 必须是数组', position: null }
      } else tasks = Array.isArray(parsed.value.tasks) ? parsed.value.tasks : []
    }
    return {
      ok: true,
      workspace: ws,
      tasksPath: ws === null ? null : tasksPathOf(ws),
      tasksText,
      tasksMissing,
      ledger: snapshot.ledger ?? emptyLedger(),
      revision: snapshot.revision ?? null,
      tasks,
      syntaxError,
      supplementMissing: false,
    }
  }

  // 每个工作区「上一次提交的 seq」:只用于同进程内的倒退判定
  const lastSeq = new Map()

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

  // ---------- 读取 ----------

  // 原始读取:两个文件的原文 + 账本(已过形状校验)。
  // 注入 store 时这条路径不再自己读盘也不自己迁移:调用方必须已经持有锁内快照(见 withLock/withReadLock)
  async function readRaw(ws) {
    const tasksPath = tasksPathOf(ws)
    let tasksText = null
    let tasksMissing = false
    try {
      tasksText = await readFile(tasksPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, corrupted: true, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
      }
      tasksMissing = true
    }
    const supplement = await readSupplement(ws)
    if (supplement.ok === false) return { ok: false, corrupted: true, reason: supplement.reason, detail: supplement.detail }
    return {
      ok: true,
      workspace: ws,
      tasksPath,
      tasksText,
      tasksMissing,
      ledger: supplement.ledger ?? emptyLedger(),
      revision: supplement.revision ?? null,
      supplementMissing: supplement.missing === true,
    }
  }

  // 语义快照:账本原文 + tasks.json 的任务(能解析时)或者语法错误
  async function readSemantics(ws) {
    const raw = await readRaw(ws)
    if (raw.ok === false) return raw
    let tasks = []
    let syntaxError = null
    if (raw.tasksMissing === false) {
      const parsed = parseTasksText(raw.tasksText)
      if (parsed.ok === false) syntaxError = { reason: parsed.reason, message: parsed.message, position: parsed.position ?? null }
      else if (!isPlainObject(parsed.value)) syntaxError = { reason: 'shape-invalid', message: 'tasks.json 顶层必须是对象', position: null }
      else if (parsed.value.tasks !== undefined && !Array.isArray(parsed.value.tasks)) {
        syntaxError = { reason: 'shape-invalid', message: 'tasks 必须是数组', position: null }
      } else tasks = Array.isArray(parsed.value.tasks) ? parsed.value.tasks : []
    }
    return { ...raw, tasks, syntaxError }
  }

  // 对账:纯函数,谁触发都得到同一个结果
  function reconciledOf(configs, tasks) {
    const result = reconcileFor({ configs, tasks })
    // 未归属任务:任务文件里认领不到的一律算,用户任务(非 process)也在内;
    // 按任务计数不去重,保持文件里的书写顺序
    const residual = new Set(result.unattributed ?? [])
    const unowned = tasks
      .filter((task) => typeof task?.label === 'string')
      .filter((task) => task.type !== 'process' || residual.has(task))
      .map((task) => task.label)
    return { configs: result.configs, notes: result.notes ?? [], unowned }
  }

  // ---------- 可用性 ----------

  function runnableOf(settingsLoaded, config, fieldConflict = false) {
    if (settingsLoaded.ok === false) return { runnable: false, reason: 'settings-corrupted' }
    if (trimmed(config.command) === '') return { runnable: false, reason: 'command-missing' }
    // 保存/运行两侧同一套契约:resolveConfigTarget(含配置级实例绑定 sdkId 的解析)
    const resolved = resolveConfigTarget(settingsLoaded.settings ?? { targets: [], sdks: [] }, { ...config, targetId: config.targetId ?? null })
    if (resolved.ok === false) return { runnable: false, reason: resolved.reason }
    if (!sdkToolsAvailable(settingsLoaded.settings, config, resolved)) return { runnable: false, reason: 'sdk-unavailable' }
    // r24 L130:DSH 任务里出现 DSH 字段(dependsOn)视为重复声明,配置不可运行
    if (fieldConflict === true) return { runnable: false, reason: 'task-field-conflict' }
    return { runnable: true, reason: null }
  }

  function detailOf(configs, settingsLoaded, notes, fieldConflicts = null) {
    const noticeOf = (config) => {
      const notice = notes?.find((item) => item.configId === config.configId && item.type === 'command-changed')
      return notice ?? null
    }
    return configs.map((config) => {
      const view = viewOf(config, noticeOf(config))
      const runnable = runnableOf(settingsLoaded, config, fieldConflicts?.has(config.configId) === true)
      return { ...view, runnable: runnable.runnable, reason: runnable.reason, failureStage: runnable.runnable ? null : '拉起' }
    })
  }

  // ---------- 编辑器:打开 ----------

  async function openEditor({ workspace: requested } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    // 打开编辑器是首次访问的一种(r24 L251):迁移与读取都在这一把锁内完成
    return withReadLock(ws, async (loaded) => await openLocked(ws, loaded))
  }

  async function openLocked(ws, loaded) {
    const broken = brokenStateOf(ws, loaded)
    if (broken !== null) return broken
    const settingsLoaded = await loadSettings()
    const recon = reconciledOf(loaded.ledger.configs, loaded.tasks)
    return {
      ok: true,
      workspace: ws,
      revision: loaded.revision,
      // 基准:两份文件的语义快照,保存时按它比对
      base: {
        ledger: loaded.ledger,
        tasks: loaded.tasks,
      },
      sets: {
        version: loaded.ledger.version ?? null,
        groups: loaded.ledger.groups ?? [],
        retiredIds: loaded.ledger.retiredIds ?? [],
      },
      groups: loaded.ledger.groups ?? [],
      configs: detailOf(recon.configs, settingsLoaded, recon.notes, taskFieldConflictConfigIdsOf(loaded.ledger, loaded.tasks)),
      unownedTasks: recon.unowned,
      notes: recon.notes,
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

  // 账本与任务文件的错误态:各入口共用同一套判定与响应形状
  function brokenStateOf(ws, loaded) {
    if (loaded.ok === false) {
      return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null, workspace: ws }
    }
    if (loaded.syntaxError !== null) {
      return {
        ok: false,
        code: ERR.CONFIG_CORRUPTED,
        reason: loaded.syntaxError.reason,
        detail: loaded.syntaxError.message,
        position: loaded.syntaxError.position,
        tasksPath: tasksPathOf(ws),
        workspace: ws,
      }
    }
    // 账本非空而任务文件不存在:任务文件缺失(文件级损坏的一种),要用户确认后才重建
    if (loaded.tasksMissing === true && loaded.ledger.configs.length > 0) {
      return {
        ok: false,
        code: ERR.CONFIG_CORRUPTED,
        reason: 'tasks-file-missing',
        detail: `任务文件不存在: ${tasksPathOf(ws)}`,
        tasksPath: tasksPathOf(ws),
        workspace: ws,
      }
    }
    return null
  }

  async function writableOf(ws) {
    // 只读探测,不创建 .vscode、不写探针文件(读取时从不创建目录)
    return await storageWritableOf(ws)
  }

  // ---------- 编辑器:重读(冲突检测与覆盖的基准) ----------

  async function recheck({ base, workspace: requested } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return await withReadLock(ws, async (loaded) => await recheckOf(ws, loaded, base))
  }

  async function recheckOf(ws, loaded, base) {
    const diff = base === undefined || base === null ? { changed: false } : diffSnapshot(base, { ledger: loaded.ledger, tasks: loaded.tasks })
    const settingsLoaded = await loadSettings()
    const recon = reconciledOf(loaded.ledger.configs, loaded.tasks)
    return {
      ok: true,
      workspace: ws,
      revision: loaded.revision,
      syntaxError: loaded.syntaxError,
      tasksMissing: loaded.tasksMissing,
      configs: loaded.ledger.configs.map((config) => viewOf(config)),
      reconciled: recon.configs.map((config) => viewOf(config)),
      notes: recon.notes,
      unownedTasks: recon.unowned,
      tasks: loaded.tasks,
      changed: diff.changed,
      diff,
      selectedSaved: diff.configs,
      writable: await writableOf(ws),
      settingsCorrupted: settingsLoaded.ok === false,
    }
  }

  // ---------- 写入 ----------

  // 一次提交:先写 tasks.json(投影),再写补充文件(账本);补充文件失败时,只有任务文件仍是本次写入的内容才恢复原字节
  async function commit({ ws, tasksText, ledgerNext, expectTasksText, storeCommit = null, exempt = null, returnBase = false }) {
    // 注入 store 时:排序、回滚、txn 计算全部交给适配器那一份(唯一写事务),
    // 编辑器不再维护第二套。期望字节不符的冲突判定在适配器之外先做,这里保留
    if (storeCommit !== null) {
      if (expectTasksText !== undefined) {
        let disk = null
        try {
          disk = await readFile(tasksPathOf(ws), 'utf8')
        } catch {
          disk = null
        }
        if (disk !== expectTasksText) return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'tasks-changed' }
      }
      const committed = await storeCommit({ tasksText: typeof tasksText === 'string' ? tasksText : undefined, ledger: ledgerNext, returnBase, ...(exempt === null ? {} : { exempt }) })
      if (committed.ok === false) {
        return {
          ok: false,
          code: committed.code === 'config/conflict' ? ERR.CONFIG_CONFLICT : (committed.code ?? ERR.INTERNAL),
          reason: committed.reason ?? 'save-failed',
          ...(committed.detail === undefined ? {} : { detail: committed.detail }),
          ...(committed.restoreFailed === true ? { restoreFailed: true } : {}),
          ...(committed.inconsistent === true ? { inconsistent: true } : {}),
          ...(committed.keptExternal === true ? { keptExternal: true } : {}),
        }
      }
      return { ok: true, revision: committed.revision ?? null, base: committed.base }
    }
    const tasksPath = tasksPathOf(ws)
    let writtenTasks = false
    let tasksBefore = null
    if (typeof tasksText === 'string') {
      // 恢复与写入都要先确认磁盘没在这之间被改过
      let disk = null
      try {
        disk = await readFile(tasksPath, 'utf8')
      } catch {
        disk = null
      }
      if (expectTasksText !== undefined && disk !== expectTasksText) return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'tasks-changed' }
      // r24 L143:候选与磁盘语义相等、且必要的投影规范化(version / type)已经完成时不写这个文件。
      // 与 store 那条路径同一套判据(workspace.mjs 的 commitLocked),两条路径不能给出不同结论。
      // 跳过的只是任务文件;补充文件照常写,所以下面不提前返回
      const skippable = sameProjection(disk, tasksText, managedTaskLabelsOf(ledgerNext))
      if (skippable === false) {
        try {
          await mkdir(vscodeDirOf(ws), { recursive: true })
          const tmp = `${tasksPath}.${process.pid}.${Date.now()}.tmp`
          await writeFile(tmp, tasksText, 'utf8')
          await rename(tmp, tasksPath)
          writtenTasks = true
          tasksBefore = disk
        } catch (error) {
          if (WRITE_PERMISSION_CODES.has(error?.code)) {
            return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'storage-path-readonly', detail: '不可写' }
          }
          return { ok: false, code: ERR.INTERNAL, reason: String(error?.code ?? error) }
        }
      }
    }
    const written = await writeSupplement(ws, ledgerNext)
    if (written.ok === false) {
      let keptExternal = false
      let restoreFailed = false
      if (writtenTasks === true && expectTasksText !== undefined) {
        let current = null
        try {
          current = await readFile(tasksPath, 'utf8')
        } catch {
          current = null
        }
        if (current !== tasksText) {
          // 任务文件在提交期间被外部改过:保留外部改动,不能拿原始字节覆盖它
          keptExternal = true
        } else {
          try {
            if (tasksBefore === null) {
              await rm(tasksPath, { force: true })
            } else {
              const tmp = `${tasksPath}.${process.pid}.${Date.now()}.restore`
              await writeFile(tmp, tasksBefore, 'utf8')
              await rename(tmp, tasksPath)
            }
          } catch {
            // 恢复失败:磁盘停在「投影是新的、账本是旧的」,下一次读取按对账收敛
            restoreFailed = true
          }
        }
      }
      const writeFailure = written.reason === 'storage-path-readonly'
        ? { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'storage-path-readonly', detail: '不可写' }
        : { ok: false, code: ERR.INTERNAL, reason: written.reason ?? 'save-failed' }
      if (keptExternal === true) return { ...writeFailure, keptExternal: true, inconsistent: true }
      if (restoreFailed === true) return { ...writeFailure, restoreFailed: true, inconsistent: true }
      return writeFailure
    }
    const result = { ok: true, revision: ledgerNext.txn?.seq ?? null }
    if (returnBase) result.base = baseNextOf({ ledger: ledgerNext, tasksText: writtenTasks ? tasksText : expectTasksText })
    return result
  }

  // 构造补充文件:configs/groups/retiredIds 换成新的,txn 取本次提交写入之后的内容
  function ledgerNextOf({ ledger, configs, groups, retiredIds, seq, tasksText }) {
    let tasksDigest = null
    let nextTasks = null
    if (typeof tasksText === 'string') {
      const parsed = parseTasksText(tasksText)
      if (parsed.ok === true && Array.isArray(parsed.value?.tasks)) nextTasks = parsed.value.tasks
    }
    if (nextTasks !== null) tasksDigest = tasksFingerprintOf(nextTasks)
    return {
      version: SUPPLEMENT_VERSION,
      txn: {
        seq,
        state: 'committed',
        tasksDigest,
        configsDigest: configsFingerprintOf({ configs, groups }),
      },
      migration: ledger.migration ?? null,
      groups,
      retiredIds,
      configs,
    }
  }

  async function nextSeqOf(ws, diskSeq) {
    const previous = lastSeq.get(ws)
    if (previous !== undefined && typeof diskSeq === 'number' && diskSeq < previous) return { ok: false, reason: 'txn-regressed' }
    return { ok: true, seq: (diskSeq ?? 0) + 1 }
  }

  async function rememberSeq(ws, revision) {
    if (typeof revision === 'number') lastSeq.set(ws, revision)
  }

  // ---------- 校验 ----------

  // r24 L143 的跳写判据(与 workspace.mjs 的 commitLocked 同源)。
  // 跳写的本意是「这次保存只动账本,任务文件不必重写」,所以只在**磁盘上已经没有待做的规范化**时成立:
  //   · 候选还欠规范化(非字符串 version、或存在非 process 的 DSH 任务)→ 必须写
  //   · 磁盘还欠规范化(同类问题)→ 也必须写,否则 L130 的 version 补齐与 L129 的 type 修回
  //     会因为「任务指纹恰好相等」被永久跳过
  // 这两项都不在任务指纹口径里(taskSemantics 只取 label/command/args/cwd/env/未声明字段),所以单看指纹不够
  function sameProjection(diskText, candidateText, managed) {
    if (typeof diskText !== 'string') return false
    const disk = parseTasksText(diskText)
    const candidate = parseTasksText(candidateText)
    if (disk.ok === false || candidate.ok === false) return false
    if (needsNormalization(candidate, managed) === true) return false
    if (needsNormalization(disk, managed) === true) return false
    const tasksOf = (parsed) => (Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : [])
    return tasksFingerprintOf(tasksOf(candidate)) === tasksFingerprintOf(tasksOf(disk))
  }

  // 账本里登记的 DSH 任务名(与 workspace.mjs 的 managedTaskLabels 同一口径)
  function managedTaskLabelsOf(ledger) {
    const configs = Array.isArray(ledger?.configs) ? ledger.configs : []
    return new Set(configs.map((config) => taskLabelOf(config)).filter((label) => label !== ''))
  }

  // 这份任务文件是否还欠必需的投影规范化(r24 L130 顶层 version、L129 DSH 任务的 type)。
  // managed 是「归 DSH 管的任务名」:只有账本里登记过的名字才算 DSH 任务,
  // 用户自己写的同名以外任务(比如 type 是 shell 的构建任务)不在管理范围内,type 不许当欠规范化
  function needsNormalization(parsed, managed) {
    if (parsed.ok !== true) return true
    if (typeof parsed.value?.version !== 'string') return true
    const tasks = Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : []
    return tasks.some((task) => isPlainObject(task) && managed.has(typeof task.label === 'string' ? task.label.trim() : '') && task.type !== DSH_TASK_TYPE)
  }

  // 在字段和操作对象之后检查版本，避免把无效请求误报成可重试的版本冲突。
  function revisionConflict(loaded, expectedRevision) {
    if (expectedRevision == null || (loaded.ledger.txn != null && loaded.revision === expectedRevision)) return null
    return { ok: false, code: ERR.CONFIG_CONFLICT, reason: 'revision-mismatch', revision: loaded.revision }
  }

  // 编辑器比较打开时的基准与锁内原始快照，不把本次对账产生的改名算成外部写入。
  function snapshotConflict(loaded, base) {
    if (base == null) return null
    const diff = diffSnapshot(base, loaded.disk ?? loaded)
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
    // 迁移降级来的空命令配置:草稿与磁盘一致就原样写回,只有清空一条原本有命令的配置才拒绝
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
    const build = validateBuildShape(raw.build)
    if (!build.ok) errors.push({ parameter: build.field, reason: 'invalid' })
    else if (raw.build?.timeoutMs === null) errors.push({ parameter: 'build.timeoutMs', reason: 'invalid' })
    else if (raw.build && Object.keys(raw.build).some(key => !['command', 'args', 'cwd', 'timeoutMs'].includes(key))) {
      errors.push({ parameter: 'build', reason: 'invalid' })
    }
    if (
      raw.beforeRun !== undefined &&
      raw.beforeRun !== null &&
      (!Array.isArray(raw.beforeRun) || raw.beforeRun.some((item) => typeof item !== 'string'))
    ) {
      errors.push({ parameter: 'beforeRun', reason: 'not-string-array' })
    }
    // 启动前任务按模型层契约判(UI-03);显式 null 与「没写」同义,交给缺省沿用规则
    if (raw.hooks !== undefined && raw.hooks !== null) {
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
  const UPDATE_TOP_FIELDS = Object.freeze(['label', 'targetId', 'group', 'order', 'hidden', 'build', 'beforeRun', 'hooks', 'envVars', 'sdkId', 'sdkProfileId', 'sdkValues'])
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
   *   mode            'create' | 'update' | 'save-as' | 'duplicate'
   *   base            打开那一刻的语义快照(覆盖时为「最后一次选择覆盖那一刻」的快照)
   *   recheckBase     是否是覆盖(以 base 为磁盘现状,不再与打开时刻比对)
   *   tasksText       覆盖时的候选任务文件文本
   *   expectedRevision 显式传了就必须等于磁盘上的 txn.seq
   */
  async function saveConfiguration({ configuration, mode = 'update', base, overwrite = false, expectedRevision, workspace: requested, missingConfigId, orders, ensureGroup = null }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withLock(ws, async (loaded, storeCommit) => {
      if (loaded.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
      // 语法错误:只有覆盖分支能继续,其余一律按损坏拒绝
      if (loaded.syntaxError !== null && overwrite !== true) {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.syntaxError.reason, detail: loaded.syntaxError.message }
      }
      if (loaded.tasksMissing === true && loaded.ledger.configs.length > 0) {
        return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'tasks-file-missing' }
      }

      // 外部修改:编辑器打开那一刻的基准 vs 现在。覆盖时以上一次选择覆盖那一刻为基准
      const diskConfigs = loaded.ledger.configs
      const rawId = isPlainObject(configuration) ? configuration.configId : undefined
      const existing = typeof rawId === 'string' ? diskConfigs.find((item) => item.configId === rawId) ?? null : null
      // 更新时对象不见了(编辑期间被别处删除):config/not-found,不静默复活。
      // 这一判断先于外部修改比对:对象没了是打开期间的冲突,报成「外部修改」会把用户引到覆盖上。
      // 「新建」不判:它要的就是把这个 configId 再建一条(退役与占用的放行名单在后面按规则拦)
      if (mode === 'update' && existing === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found', configId: rawId ?? null }

      // orders(可选)与本次保存一次落盘:形状与指向都在写盘前判,任何一项不合法两个文件原字节不动
      const orderPlan = orders === undefined || orders === null ? { ok: true, wanted: null } : ordersPlanOf(orders, diskConfigs)
      if (orderPlan.ok === false) return orderPlan.error

      const conflict = overwrite === true ? null : snapshotConflict(loaded, base)
      if (conflict) return conflict
      // 另存为:草稿接着要新建,但 label 不沿用草稿的(沿用就一定与原配置重名)
      let draft = configuration
      if (mode === 'save-as') {
        const baseName = existing?.label ?? (typeof missingConfigId === 'string' ? missingConfigId : '') ?? ''
        const decided = generateCopyName(baseName, {
          taskLabels: loaded.tasks.map((task) => task?.label).filter((item) => typeof item === 'string'),
          configLabels: loaded.ledger.configs.map((item) => item.label),
        })
        if (decided.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: decided.reason, parameter: 'label' }
        draft = { ...configuration, label: decided.label, group: null, hidden: false, order: undefined }
      }

      // 更新语义(r24 L868):没写的字段保持原值,不是清空;显式 null / 空数组 / 空串 / 空对象才是清掉。
      // 校验前先合:缺 label / command 的更新是「沿用磁盘上那条」,不是 not-string
      const draftProfileExplicit = isPlainObject(configuration) && configuration.sdkProfileId != null
      const rawSdkId = isPlainObject(configuration) ? configuration.sdkId : undefined
      if (mode === 'update' && existing !== null && isPlainObject(draft)) {
        draft = mergeUpdateDraft(existing, draft)
      }

      const settingsLoaded = await loadSettings()
      // SDK 实例绑定先于 command 校验:显式 sdkId(去空白后非空)命中 settings.sdks 时,
      // 按 sdk.type 对应 profile.id 自动派生 sdkProfileId 与命令;通用实例(type 无模板)不派生,
      // 允许手填命令;实例缺失按 sdk-unavailable 拒,不回退、保留坏引用可修。
      // 更新时省略 = 沿用磁盘值;显式 null / 空串 = 解除绑定,连带清掉派生的模板
      const priorSdkId = existing === null ? null : sdkIdOf(existing)
      const sdkId = sdkIdOf(draft)
      const touched = rawSdkId !== undefined
      if (mode === 'update' && touched === false && priorSdkId !== null) {
        draft = { ...draft, sdkId: priorSdkId }
      }
      if (draft.sdkId !== undefined && draft.sdkId !== null && draft.sdkId !== '' && sdkId === null) {
        draft = { ...draft, sdkId: null }
      }
      const boundSdkId = sdkIdOf(draft)
      if (boundSdkId) draft = { ...draft, targetId: null }
      // 换绑或显式解绑且模板不是本次草稿显式给的:视为上一轮的派生残留,清掉指针后按新实例重新派生;
      // 值表不在这里清——同类型切换沿用,跨类型由新模板按必填校验给结构化错误
      if (draftProfileExplicit === false && boundSdkId !== priorSdkId) {
        draft = { ...draft, sdkProfileId: null }
      }
      if (draft.sdkProfileId == null && boundSdkId !== null) {
        if (settingsLoaded.ok === false) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason }
        // 省略更新沿用旧绑定:实例此刻指不到条目时保留坏引用可修,把可用性交给 runnableOf;
        // 只有本次显式触碰 sdkId 才要求实例命中,不回退也不静默解除
        const instance = settingsLoaded.settings.sdks?.find(item => sdkIdOf(item) === boundSdkId)
        if (instance) {
          const profile = settingsLoaded.settings.sdkProfiles?.find(item => item.id === instance.type)
          if (profile) draft = { ...draft, sdkProfileId: profile.id, sdkValues: isPlainObject(draft.sdkValues) ? draft.sdkValues : {} }
        } else if (touched === true) {
          return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-unavailable', parameter: 'sdkId' }
        }
      }
      if (draft?.sdkProfileId != null) {
        if (!settingsLoaded.ok) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason }
        const instance = boundSdkId && settingsLoaded.settings.sdks?.find(item => sdkIdOf(item) === boundSdkId)
        if (boundSdkId && !instance) {
          // 省略更新沿用旧绑定:坏引用保留可修，显式触碰 sdkId 才拒绝。
          if (touched) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-unavailable', parameter: 'sdkId' }
        } else if (instance && instance.type !== draft.sdkProfileId) {
          return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-instance-profile-conflict', parameter: 'sdkId' }
        } else {
          const profile = settingsLoaded.settings.sdkProfiles?.find(item => item.id === draft.sdkProfileId)
          if (!profile) return { ok: false, code: ERR.CONFIG_INVALID, parameter: 'sdkProfileId', reason: 'sdk-profile-not-found' }
          const resolved = resolveSdkCommand(profile, 'run', draft.sdkValues ?? {})
          if (!resolved.ok) return { ok: false, code: ERR.CONFIG_INVALID, parameter: `sdkValues.${resolved.field}`, reason: resolved.reason }
          if (!draft.build && Array.isArray(draft.hooks) && draft.hooks.some(item => item?.kind === 'build')) {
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

      // 更新已有配置(工具面 saveConfig 与面板都传 configId,没传 mode 时按这条判):
      // 草稿的 configId 在台账里就是更新,不在就是新建,除非调用方显式说了 mode
      const explicit = mode === 'create' || mode === 'update' || mode === 'save-as' || mode === 'duplicate'
      const updating = explicit ? mode === 'update' : typeof rawId === 'string' ? existing !== null : false
      const configId = updating ? existing.configId : null
      // 新建时调用方可以自带 configId(适配器要按退役集与孤儿记录判它能不能用);
      // 「没有这条记录」的新建也照此处理,只有另存为与复制一律由适配器生成
      const requestedId = (mode === 'create' || explicit === false) && typeof rawId === 'string' ? rawId : null
      return buildAndCommit({ ws, loaded, settingsLoaded, configuration: draft, mode: updating ? 'update' : 'create', existing: updating ? existing : null, configId, requestedId, overwrite, expectedRevision, storeCommit, orders: orderPlan.wanted, ensureGroup })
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
      if (new Set(orphanIds?.() ?? []).has(requestedId)) {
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
          ...(orphanIds?.() ?? []),
        ]),
      })
      if (generated.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: generated.reason, parameter: 'configId' }
      nextId = generated.configId
    }

    // 撞名:本次提交的 label 与磁盘上现有的其它任务重名。
    // 写盘按名字定位任务块,任务文件里已有同名任务就等于会覆盖别人的任务,一律拒绝;
    // 账本里别的配置占了这个名字(哪怕它的任务此刻不在文件里,下一次写盘会写出来)也拒绝
    let taken = labelTaken(labelCheck, { tasks: loaded.tasks, configs: diskConfigs, self: existing })
    if (taken === null) {
      const sibling = diskConfigs.find(
        (item) => (existing === null || item.configId !== existing.configId) && normalizeName(item.label) === normalizeName(labelCheck),
      )
      if (sibling !== undefined) taken = sibling.label
    }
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

    // r24 落盘形态:任务字段只在 configs[].task 副本里,顶层不摊平。
    // 顶层那些字段只是本次构造用的入参,写盘前由 normalizeConfig 收成磁盘形状
    const taskCopy = {
      taskLabel: mode === 'update' && existing !== null ? taskLabelOf(existing) : labelCheck,
      command: configuration.command,
      args: Array.isArray(configuration.args) ? [...configuration.args] : [],
      options: {
        cwd: configuration.options?.cwd ?? null,
        // 键值编辑器给的是普通对象:存进账本之前按对象收一遍,空环境取值靠它
        env: isPlainObject(configuration.options?.env) ? { ...configuration.options.env } : {},
      },
    }
    const committed = normalizeConfig({
      configId: nextId,
      label: labelCheck,
      command: configuration.command,
      args: configuration.args ?? [],
      options: {
        cwd: configuration.options?.cwd ?? null,
        env: isPlainObject(configuration.options?.env) ? { ...configuration.options.env } : {},
      },
      task: taskCopy,
      targetId: configuration.targetId ?? null,
      group: configuration.group ?? null,
      order,
      hidden: configuration.hidden === true,
      build: configuration.build ?? null,
      beforeRun: configuration.beforeRun ?? [],
      ...(Array.isArray(configuration.hooks) ? { hooks: configuration.hooks.map((item) => (isPlainObject(item) ? { ...item } : item)) } : {}),
      taskLabel: mode === 'update' && existing !== null ? taskLabelOf(existing) : labelCheck,
      envVars: configuration.envVars ?? {},
      sdkId: sdkIdOf(configuration),
      ...(configuration.sdkProfileId ? { sdkProfileId: configuration.sdkProfileId, sdkValues: configuration.sdkValues ?? {} } : {}),
    })
    // 保存是「让磁盘上这条任务变成现在这样」:任务名跟着 label 走。
    // 但校验用的 taskLabel 必须是磁盘上的旧名字(见下面 writeLabel),先校验再改名
    committed.taskLabel = labelCheck
    committed.task.taskLabel = labelCheck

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

  async function buildAndCommit({ ws, loaded, settingsLoaded, configuration, mode, existing, configId, requestedId, overwrite, expectedRevision, storeCommit = null, orders = null, ensureGroup = null }) {
    const group = groupPlan(loaded.ledger, existing === null ? ensureGroup : null)
    if (group.name !== undefined) configuration = { ...configuration, group: group.name }
    const planned = planCommittedConfiguration({ loaded, configuration, mode, existing, configId, requestedId, overwrite, expectedRevision, orders })
    if (planned.ok === false) return planned
    const { committed, finalConfigs, selfConfig, renameFrom } = planned

    const seq = await nextSeqOf(ws, loaded.revision)
    if (seq.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'txn-regressed' }

    // 候选任务文件:在磁盘上的用户任务之间按名字改写本条任务
    let tasksPlan
    if (overwrite === true) {
      tasksPlan = overwritePlan({ loaded, committed, existing })
    } else {
      tasksPlan = null
    }
    const rewritten = tasksPlan ?? rewritePlan({ loaded, committed, existing, renameFrom })
    if (rewritten.ok === false) return { ok: false, code: rewritten.code ?? ERR.INTERNAL, reason: rewritten.reason }

    const ledgerNext = ledgerNextOf({
      ledger: loaded.ledger,
      configs: finalConfigs,
      groups: group.groups,
      retiredIds: retiredIdsOf(loaded.ledger),
      seq: seq.seq,
      tasksText: rewritten.text,
    })
    // 新建是 r24 L193 的例外之一:账本里原本没有它,归属由这次写盘按新任务名写入
    const result = await commit({
      ws,
      tasksText: rewritten.text,
      ledgerNext,
      expectTasksText: (loaded.disk ?? loaded).tasksText,
      storeCommit,
      exempt: existing === null ? { [committed.configId]: 'created' } : null,
    })
    if (result.ok === false) return result
    await rememberSeq(ws, result.revision)
    return {
      ok: true,
      mode,
      config: viewOf(selfConfig),
      configId: committed.configId,
      revision: result.revision,
      discardedExternal: overwrite === true,
      notReplaced: rewritten.keepNames ?? [],
      restored: rewritten.restored ?? [],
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
    // 任务文件读不出来(有语法错误、或根本没有这个文件):按账本重建,
    // 只把这一次要写回的配置放进去,其余 DSH 任务与用户任务都不在这份新文件里
    if (loaded.tasksText === null || loaded.tasksText === undefined) {
      const text = rebuildTasksFile([taskOfConfig(committed)])
      return { ok: true, text, appended: [committed.label], keepNames: [], restored: [], rebuilt: true }
    }
    const parsed = parseTasksText(loaded.tasksText)
    if (parsed.ok === false) {
      const text = rebuildTasksFile([taskOfConfig(committed)])
      return { ok: true, text, appended: [committed.label], keepNames: [], restored: [], rebuilt: true }
    }
    // 与原位写入一致：只有同名首条参与归属判定，后续用户任务既不替换也不阻止首条改名。
    const firstByLabel = new Map()
    for (const task of loaded.tasks) {
      if (typeof task?.label === 'string' && !firstByLabel.has(task.label)) firstByLabel.set(task.label, task)
    }
    const sourceLabel = taskLabelOf(existing) ?? committed.label
    const plan = planOverwrite({
      tasks: firstByLabel.values(),
      configs: loaded.ledger.configs,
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
    const restored = loaded.ledger.configs.filter(config => !firstByLabel.has(taskLabelOf(config)))
    const written = rewriteTasks(loaded.tasksText ?? '', {
      newBlocks,
      keepNames,
      managed: new Set(loaded.ledger.configs.map(taskLabelOf)),
      pending: [{ label: committed.label, task: projected }],
    })
    if (written.ok === false) return written
    return { ...written, keepNames: [...keepNames], restored: restored.map((config) => config.label) }
  }

  // ---------- 复制 ----------

  async function duplicateConfiguration({ configId, label, expectedRevision, base, workspace: requested, group: groupOverride, ensureGroup = null }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    return withLock(ws, async (loaded, storeCommit) => {
      if (loaded.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
      if (loaded.syntaxError !== null) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.syntaxError.reason }
      if (loaded.tasksMissing === true && loaded.ledger.configs.length > 0) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'tasks-file-missing' }
      const source = loaded.ledger.configs.find((item) => item.configId === configId) ?? null
      if (source === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found' }
      const conflict = revisionConflict(loaded, expectedRevision) ?? snapshotConflict(loaded, base)
      if (conflict) return conflict

      // dirty 复制:显式给对象草稿且 sdkId 与磁盘不同(含新绑定或显式解绑)时走保存侧同一套实例解析;
      // 没给草稿(干净复制)一律原样沿用
      const draftSdk = isPlainObject(label) ? label : null
      const dirty = draftSdk !== null && sdkIdOf(draftSdk) !== sdkIdOf(source)
      // A 面的命令字段住 task 副本,取命令与参数都从副本拿
      const sourceCommand = source.task?.command ?? ''
      const sourceArgs = Array.isArray(source.task?.args) ? [...source.task.args] : []
      let dirtySdk = null
      if (dirty) {
        const draftId = sdkIdOf(draftSdk)
        const settingsLoaded = await loadSettings()
        if (settingsLoaded.ok === false) return { ok: false, code: ERR.STORE_CORRUPTED, store: 'settings', reason: settingsLoaded.reason }
        if (draftId === null) {
          dirtySdk = { sdkId: null, sdkProfileId: null, sdkValues: null, command: sourceCommand, args: sourceArgs }
        } else {
          const instance = (settingsLoaded.settings?.sdks ?? []).find((item) => sdkIdOf(item) === draftId)
          if (instance === undefined) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'sdk-unavailable', parameter: 'sdkId' }
          const profile = (settingsLoaded.settings.sdkProfiles ?? []).find((item) => item.id === instance.type)
          if (profile !== undefined) {
            // 草稿没给值表时按「同类型切换沿用」:换绑目标的模板与源配置的模板同一条才沿用源值
            const values = isPlainObject(draftSdk.sdkValues)
              ? draftSdk.sdkValues
              : (profile.id === source.sdkProfileId && isPlainObject(source.sdkValues) ? { ...source.sdkValues } : {})
            const resolved = resolveSdkCommand(profile, 'run', values)
            if (!resolved.ok) return { ok: false, code: ERR.CONFIG_INVALID, parameter: `sdkValues.${resolved.field}`, reason: resolved.reason }
            dirtySdk = { sdkId: draftId, command: resolved.command, args: resolved.args, sdkProfileId: profile.id, sdkValues: values }
          } else {
            // 通用实例没有模板:模板显式清空,命令手填沿用
            dirtySdk = { sdkId: draftId, command: sourceCommand, args: sourceArgs, sdkProfileId: null, sdkValues: null }
          }
        }
      }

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
          ...(orphanIds?.() ?? []),
        ]),
      })
      if (id.ok === false) return { ok: false, code: ERR.CONFIG_INVALID, reason: id.reason, parameter: 'configId' }

      // 副本排在原配置之后:hidden 不继承,其余字段(分组、lifecycle、targetId)继承。
      // task 副本要整块换成新任务名 —— 展开 ...source 会把它一起带过来,那样副本与原配置指着同一条任务
      const group = groupPlan(loaded.ledger, ensureGroup)
      const copy = normalizeConfig({
        ...source,
        ...((dirtySdk ?? source).sdkId ? { targetId: null } : {}),
        ...(dirtySdk === null && Array.isArray(source.hooks) ? { hooks: source.hooks.map((item) => (isPlainObject(item) ? { ...item } : item)) } : {}),
        task: { ...(source.task ?? {}), taskLabel: decided.label },
        // dirty 复制的派生命令落在 task 副本里:normalizeConfig 只从副本收任务字段
        ...(dirtySdk !== null ? { ...dirtySdk, task: { ...(source.task ?? {}), taskLabel: decided.label, command: dirtySdk.command, args: Array.isArray(dirtySdk.args) ? [...dirtySdk.args] : [] } } : {}),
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
      const seq = await nextSeqOf(ws, loaded.revision)
      if (seq.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'txn-regressed' }
      const rewritten = loaded.tasksText === null || loaded.tasksText === undefined
        ? { ok: true, text: rebuildTasksFile([copy]), appended: [copy.label] }
        : rewriteTasks(loaded.tasksText, {
          managed: new Set(loaded.ledger.configs.map(taskLabelOf)),
          newBlocks: new Map(),
          // 副本之外,顺带把别的配置缺失的任务补回来(r24 L165)
          pending: [{ label: copy.label, task: taskOfConfig(copy) }, ...rebuildPendingsOf({ loaded, skip: new Set() })],
        })
      if (rewritten.ok === false) return { ok: false, code: rewritten.code ?? ERR.INTERNAL, reason: rewritten.reason }
      const ledgerNext = ledgerNextOf({
        ledger: loaded.ledger,
        configs: nextConfigs,
        groups: group.groups,
        retiredIds: retiredIdsOf(loaded.ledger),
        seq: seq.seq,
        tasksText: rewritten.text,
      })
      // 复制是 r24 L193 点名的例外:副本的 taskLabel 由本次写盘按新任务名写入
      const result = await commit({
        ws,
        tasksText: rewritten.text,
        ledgerNext,
        expectTasksText: (loaded.disk ?? loaded).tasksText,
        storeCommit,
        exempt: { [copy.configId]: 'duplicated' },
        returnBase: base != null,
      })
      if (result.ok === false) return result
      await rememberSeq(ws, result.revision)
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
      if (loaded.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
      if (loaded.syntaxError !== null) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.syntaxError.reason }
      const target = loaded.ledger.configs.find((item) => item.configId === configId) ?? null
      if (target === null) return { ok: false, code: ERR.CONFIG_NOT_FOUND, reason: 'config-not-found' }
      const conflict = revisionConflict(loaded, expectedRevision) ?? snapshotConflict(loaded, base)
      if (conflict) return conflict
      const seq = await nextSeqOf(ws, loaded.revision)
      if (seq.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'txn-regressed' }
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
      const ledgerNext = ledgerNextOf({
        ledger: loaded.ledger,
        configs: nextConfigs,
        groups: loaded.ledger.groups ?? [],
        retiredIds: [...retired],
        seq: seq.seq,
        tasksText: rewritten.text ?? loaded.tasksText,
      })
      const result = await commit({ ws, tasksText: rewritten.text ?? null, ledgerNext, expectTasksText: (loaded.disk ?? loaded).tasksText, storeCommit, returnBase: base !== undefined })
      if (result.ok === false) return result
      await rememberSeq(ws, result.revision)
      await onDeleted?.(ws, target)
      // base 只在编辑器删除(带了基准)时返回:面板与 Agent 的删除响应保持原形状
      if (base === undefined) return { ok: true, configId, revision: result.revision }
      return { ok: true, configId, revision: result.revision, base: result.base }
    })
  }

  // 复制或删除后编辑器保持打开。基准取本次事务的结果，不另行读盘吸收之后的外部修改。
  // 与 diffSnapshot 同一套语义口径(它只看语义,书写自由度不算差异);
  // 文本给不出来时按空任务数组计——删除本身没写任务文件的那条路就是它
  function baseNextOf({ ledger, tasksText }) {
    const parsed = typeof tasksText === 'string' ? parseTasksText(tasksText) : null
    const tasks = parsed !== null && parsed.ok === true && Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : []
    return { ledger, tasks }
  }

  // ---------- tasks.json 缺失后的重建 ----------

  async function rebuildTasks({ confirm, workspace: requested }) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    if (confirm !== true) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'confirm-required' }
    return withLock(ws, async (loaded, storeCommit) => {
      if (loaded.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: loaded.reason, detail: loaded.detail ?? null }
      if (loaded.tasksMissing !== true) return { ok: false, code: ERR.CONFIG_INVALID, reason: 'tasks-file-present' }
      const configs = loaded.ledger.configs
      // 按账本 configs 的书写顺序逐条写入,顶层补上 version
      const text = rebuildTasksFile(configs.map((config) => taskOfConfig(config)))
      const seq = await nextSeqOf(ws, loaded.revision)
      if (seq.ok === false) return { ok: false, code: ERR.CONFIG_CORRUPTED, reason: 'txn-regressed' }
      const ledgerNext = ledgerNextOf({
        ledger: loaded.ledger,
        configs,
        groups: loaded.ledger.groups ?? [],
        retiredIds: retiredIdsOf(loaded.ledger),
        seq: seq.seq,
        tasksText: text,
      })
      const result = await commit({ ws, tasksText: text, ledgerNext, expectTasksText: loaded.tasksText, storeCommit })
      if (result.ok === false) return result
      await rememberSeq(ws, result.revision)
      return { ok: true, revision: result.revision, rebuilt: configs.length, tasksPath: tasksPathOf(ws) }
    })
  }

  // ---------- 工作区扫描与批量导入 ----------

  async function scanProjects({ workspace: requested, options } = {}) {
    const ws = await workspaceOfCall(requested)
    if (ws === null) return { ok: false, code: ERR.WORKSPACE_UNAVAILABLE, reason: 'no-workspace' }
    // 文件系统扫描不持锁,读取账本与标注单独进读锁
    const scanned = await scanProject(ws, options)
    if (scanned.ok !== true) return scanned
    return withReadLock(ws, async (loaded) => {
      const broken = brokenStateOf(ws, loaded)
      if (broken !== null) return broken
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
      const broken = brokenStateOf(ws, loaded)
      if (broken !== null) return broken
      return { ok: true, revision: loaded.revision }
    })
    if (snapshot.ok === false) return snapshot
    return withLock(ws, async (loaded, storeCommit) => {
      const broken = brokenStateOf(ws, loaded)
      if (broken !== null) return broken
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
      const seq = await nextSeqOf(ws, loaded.revision)
      if (seq.ok === false) return failed({ code: ERR.CONFIG_CORRUPTED, reason: seq.reason }, null)
      const committedList = state.planned.map((item) => item.committed)
      const tasksPlan = batchTasksPlanOf({ loaded, committedList, finalConfigs: state.configs })
      if (tasksPlan.ok === false) {
        return failed({ code: tasksPlan.code ?? ERR.INTERNAL, reason: tasksPlan.reason }, null)
      }
      const ledgerNext = ledgerNextOf({
        ledger: loaded.ledger,
        configs: state.configs,
        groups: loaded.ledger.groups ?? [],
        retiredIds: retiredIdsOf(loaded.ledger),
        seq: seq.seq,
        tasksText: tasksPlan.text,
      })
      const result = await commit({
        ws,
        tasksText: tasksPlan.text,
        ledgerNext,
        expectTasksText: (loaded.disk ?? loaded).tasksText,
        storeCommit,
        exempt: Object.fromEntries(committedList.map((config) => [config.configId, 'created'])),
      })
      if (result.ok === false) return failed(result, null)
      await rememberSeq(ws, result.revision)
      return {
        ok: true,
        added: committedList.length,
        skipped: state.skipped,
        configIds: committedList.map((config) => config.configId),
        revision: result.revision,
      }
    })
  }

  void taskTextOf

  return {
    openEditor,
    recheck,
    saveConfiguration,
    duplicateConfiguration,
    deleteConfiguration,
    rebuildTasks,
    scanProjects,
    importScan,
    // 测试与 Agent 面共用的纯函数
    validateFields,
    labelTaken,
    checkTaskLabel,
    vscodeDirOf,
    tasksPathOf,
  }
}

// ---------- 编号与排序 ----------

const CONFIG_ID_MAX = 64
const CONFIG_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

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
    if (CONFIG_ID_RE.test(candidate) === false) continue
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
