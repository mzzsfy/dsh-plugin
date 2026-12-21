// 工作区存储适配器:两个文件(`tasks.json` 与补充文件)的唯一读写入口。
// 第 3 节的读写事务、第 8 节 L698 的并发口径、第 2 节「一次读取」都在这里落地。
//
// 三个入口,语义各不相同,不许混用:
//   store.read(workspace)   面板与编辑器用:在**写锁内**读,所以看不到「tasks 已写、补充文件没写」的中间态;
//                           不探测未确认记录、不算双指纹、不泄露内部行字段
//   store.scan(workspace)   Agent 用:**不进锁**,两组读取各读两个文件,两边语义指纹都一致才采信,
//                           最多三次;与本进程事务 epoch 不符同样整组重来(第 8 节 L698)
//   store.write(workspace, fn)  唯一写入口:锁外 plan 只是无副作用的判断,进锁后重读,
//                           需要迁移就先迁移,再读一次,再交给 fn,最后按「投影事务先任务文件后补充文件」落盘
//
// 锁是**进程内**的:多个宿主进程各持自己的一把,不承诺跨进程互斥(第 13 节已知边界)。
// 跨进程的兜底是「两份全局文件与两个工作区文件都原子替换」+ scan 的双指纹。

import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { resolveProfileRun } from '../model/sdk-profile.js'
import { join, resolve } from 'node:path'

import { configsFingerprintOf, digestOfConfig, semanticKeyOfConfig, semanticKeyOfTask, taskFileFingerprintOf, taskLabelOf } from './config-task.mjs'
import {
  emptyLedger,
  readSupplement,
  retiredIdsOf,
  storageWritableOf,
  supplementPathOf,
  validateConfigId,
  vscodeDirProbe,
  writeSupplement,
  writeFailReasonOf,
} from './ledger.mjs'
import { legacyPathOf, migrateWorkspace, planMigration } from './migration.mjs'
import { labelCollision, reconcile, taskFieldConflictConfigIdsOf } from './reconcile.mjs'
import { resolveConfigTarget } from './targets.mjs'
import { sdkToolsAvailable } from './sdk-runtime.mjs'
import { TASKS_FILE, VSCODE_DIR, parseTasksText } from './jsonc.mjs'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

export const SCAN_ATTEMPTS = 3

// ---------- 进程内按工作区一把写锁 ----------

const locksByWorkspace = new Map()

// 锁键:同一个工作区的不同拼写落同一个键,不同工作区绝不合并。
// Windows 上路径大小写与分隔符不区分,折叠后才是「同一个工作区」;POSIX 上大小写是两个不同的目录,
// 只做 resolve 归一、保留大小写——全路径 toLowerCase 会让 /ws/App 与 /ws/app 共享锁与 seq。
const isWindows = process.platform === 'win32'
const lockKeyOf = (workspace) => {
  const normalized = resolve(String(workspace ?? '')).replace(/[\\/]+$/, '')
  return isWindows ? normalized.replace(/\\/g, '/').toLowerCase() : normalized
}

function lockOf(workspace) {
  const key = lockKeyOf(workspace)
  let state = locksByWorkspace.get(key)
  if (state === undefined) {
    state = { tail: Promise.resolve(), depth: 0, phase: 'idle', epoch: 0 }
    locksByWorkspace.set(key, state)
  }
  return state
}

// 串行化:同一个键上的任务严格按登记顺序执行。fn 抛错不传染给后面的任务
function withLock(workspace, fn) {
  const state = lockOf(workspace)
  const run = state.tail.then(async () => {
    state.depth += 1
    try {
      return await fn(state)
    } finally {
      state.depth -= 1
      if (state.depth === 0) state.phase = 'idle'
    }
  })
  // 链上只留「已结算」的 promise,失败不会让后续任务一起失败
  state.tail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

// ---------- 路径 ----------

export const vscodeDirOf = (workspace) => join(workspace, VSCODE_DIR)
export const tasksPathOf = (workspace) => join(vscodeDirOf(workspace), TASKS_FILE)

// ---------- 文件读取(单个文件) ----------

// 任务文件:不存在时给 { missing:true },解析不了按损坏如实报告
async function readTasksFile(workspace) {
  const dirProbe = await vscodeDirProbe(workspace)
  if (dirProbe.ok === false) return { ok: false, reason: 'storage-path-invalid', detail: dirProbe.detail }
  let text
  try {
    text = await readFile(tasksPathOf(workspace), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, missing: true, text: null, tasks: [] }
    return { ok: false, reason: 'storage-path-invalid', detail: String(error?.code ?? error) }
  }
  const parsed = parseTasksText(text)
  if (parsed.ok === false) return { ok: false, reason: parsed.reason, detail: parsed.message, rawText: text }
  if (!isPlainObject(parsed.value) || (parsed.value.tasks !== undefined && !Array.isArray(parsed.value.tasks))) {
    return { ok: false, reason: 'shape-invalid', detail: '顶层必须是对象,tasks 必须是数组', rawText: text }
  }
  return { ok: true, missing: false, text, tasks: Array.isArray(parsed.value.tasks) ? parsed.value.tasks : [] }
}

// 未被任何运行配置认领的任务标签:对账给出的 unattributed 是任务对象本身,按对象身份判定。
// tasks.json 里非 process 类型(用户自己写的任务)从未被认领,按书写顺序算进来;不去重
function unclaimedLabelsOf(tasks, reconciled) {
  const unowned = new Set(reconciled.unattributed ?? [])
  return tasks
    .filter((task) => typeof task?.label === 'string')
    .filter((task) => task.type !== DSH_TYPE || unowned.has(task))
    .map((task) => task.label)
}
const DSH_TYPE = 'process'

// ---------- 一次完整读取(锁内用) ----------

// 一条配置此刻能不能运行,以及不能时的原因(r24 L860 的顺序:设置损坏 > 命令为空 > 目标不可用)。
// 运行态冲突(run-active)由服务层按记录补,存储层不管记录
function availabilityOf(config, settings, settingsOk, fieldConflict = false) {
  if (settingsOk === false) return { runnable: false, reason: 'settings-corrupted' }
  if (typeof config?.command !== 'string' || config.command.trim() === '') return { runnable: false, reason: 'command-missing' }
  const resolved = resolveConfigTarget(settings, config)
  if (resolved.ok === false) return { runnable: false, reason: resolved.reason ?? 'target-deleted' }
  if (!sdkToolsAvailable(settings, config, resolved)) return { runnable: false, reason: 'sdk-unavailable' }
  // r24 L130:用户给 DSH 任务手工加了 DSH 字段(dependsOn),配置不可运行
  if (fieldConflict === true) return { runnable: false, reason: 'task-field-conflict' }
  const run = resolveProfileRun(config, settings)
  if (!run.ok) return { runnable: false, reason: run.reason }
  return { runnable: true, reason: null }
}

// 读补充文件 + 任务文件,按形状判定异常态。两个文件都读完之后再按固定顺序给结论
async function loadOnce(workspace) {
  const supplement = await readSupplement(workspace)
  const tasks = await readTasksFile(workspace)
  return { supplement, tasks }
}

// 由两个文件的解析结果拼出结论:文件级损坏 > 迁移失败 > 迁移撞名(第 3 节固定顺序)
function corruptedOf(supplement, tasks) {
  if (supplement.ok === false) return { reason: supplement.reason, detail: supplement.detail ?? null }
  if (tasks.ok === false) return { reason: tasks.reason, detail: tasks.detail ?? null }
  if (!tasks.missing) {
    const label = labelCollision(supplement.ledger?.configs ?? [], tasks.tasks)
    if (label !== null) return { reason: 'label-collision', detail: label }
  }
  return null
}

// 单路损坏时的快照:坏掉的那一路给空,另一路如实给出(Agent 面要照常拿到未归属任务与 legacy)
function partialSnapshotOf({ workspace, supplement, tasks, legacyExists }) {
  const tasksOk = tasks.ok !== false
  const ledger = supplement.ok === true ? (supplement.ledger ?? emptyLedger()) : null
  const reconciled = tasksOk ? reconcile({ configs: ledger?.configs ?? [], tasks: tasks.tasks }) : null
  return {
    workspace,
    // 账本本身读得出来时把它带上:任务文件缺失这种「可确认后重建」的状态,
    // 调用方(重建入口)需要账本原文才建得出任务,只有 workspace 不够
    ledger,
    revision: supplement.ok === true ? (supplement.revision ?? null) : null,
    tasksOk,
    tasksLabels: tasksOk ? tasks.tasks.map((task) => task?.label).filter((label) => typeof label === 'string') : [],
    unownedTasks: reconciled === null ? [] : unclaimedLabelsOf(tasks.tasks, reconciled),
    // 账本读不出来时没有可信的迁移记录:legacy 按「未迁移」如实说
    migration: ledger?.migration ?? null,
    legacyExists: legacyExists === true,
    needsRecord: ledger === null,
  }
}

// 第 3 节「读取时分两步」第一步:两个指纹都等于 txn 里的值 → 两个文件都没被外部动过,
// 直接采用,不做对账(也不产生未归属任务提示)。txn 缺失、任一指纹为空或不等都进对账。
export function digestsMatch({ ledger, tasks }) {
  const txn = ledger?.txn ?? null
  if (txn === null || typeof txn !== 'object') return false
  if (typeof txn.tasksDigest !== 'string' || typeof txn.configsDigest !== 'string') return false
  const taskList = Array.isArray(tasks) ? tasks : []
  return taskFileFingerprintOf(taskList) === txn.tasksDigest
    && configsFingerprintOf({ configs: ledger?.configs ?? [], groups: ledger?.groups ?? [] }) === txn.configsDigest
}

// 快照:平铺配置(对账后)、分组、未归属任务、revision、旧文件状态。
// 对外只给面板与 Agent 要的字段,内部行字段(extra/额外副本)不出这个函数
export function snapshotOf({ workspace, supplement, tasks, settings, notes, legacyExists = false }) {
  const ledger = supplement.ledger ?? emptyLedger()
  // 两个指纹都相等(第 3 节读取第一步):直接采用账本,不做对账
  const reconciled = digestsMatch({ ledger, tasks: tasks.tasks })
    ? { configs: ledger.configs.map((config) => ({ ...config })), notes: [], unattributed: [] }
    : reconcile({ configs: ledger.configs, tasks: tasks.tasks })
  const settingsOk = settings?.ok !== false
  const fieldConflicts = taskFieldConflictConfigIdsOf(ledger, tasks.tasks)
  const configs = reconciled.configs.map((config) => {
    // 可运行判定:设置可读、命令非空、目标能解析(r24 L860 的 reason 取值顺序)
    const availability = availabilityOf(config, settingsOk ? settings.settings : null, settingsOk, fieldConflicts.has(config.configId))
    const out = {
      configId: config.configId,
      label: config.label,
      taskLabel: taskLabelOf(config),
      command: config.command,
      args: [...(config.args ?? [])],
      options: { cwd: config.options?.cwd ?? null, env: { ...(config.options?.env ?? {}) } },
      targetId: config.sdkId ? settings.settings?.sdks?.find(item => item.sdkId === config.sdkId)?.targetId ?? null : config.targetId ?? null,
      group: config.group ?? null,
      order: config.order,
      hidden: config.hidden === true,
      build: config.build ?? null,
      beforeRun: [...(config.beforeRun ?? [])],
      ...(Array.isArray(config.hooks) ? { hooks: config.hooks.map(item => ({ ...item })) } : {}),
      ...(config.sdkId ? { sdkId: config.sdkId } : {}),
      ...(config.sdkProfileId ? { sdkProfileId: config.sdkProfileId, sdkValues: config.sdkValues ?? {} } : {}),
      runnable: availability.runnable,
      reason: availability.reason,
    }
    return out
  })
  return {
    workspace,
    revision: supplement.revision ?? null,
    configs,
    groups: (ledger.groups ?? []).map((group) => ({ ...group })),
    retiredIds: retiredIdsOf(ledger),
    unownedTasks: unclaimedLabelsOf(tasks.tasks, reconciled),
    notes: [...(reconciled.notes ?? []), ...(notes ?? [])],
    tasksText: tasks.text,
    tasks,
    ledger,
    settings,
    // 迁移状态的两种口径:完整记录(给 legacy 判定)与「已迁移」布尔
    migration: ledger.migration ?? null,
    migrated: isMigrated(ledger.migration),
    legacyExists: legacyExists === true,
    // 全局设置读不出来:目标无法解析,每条配置都不可运行(r24 L860 的 settings-corrupted)
    settingsCorrupted: settings?.ok === false,
    // 任务文件的解析结果:损坏时 Agent 面要照常给出未归属任务
    tasksOk: tasks.ok !== false,
    tasksLabels: tasks.ok === false ? [] : tasks.tasks.map((task) => task?.label).filter((label) => typeof label === 'string'),
  }
}

// 已迁移的唯一口径:记录存在、globalIds 为空、源指纹是字符串或 null(r24 L290「补一条 sourceFingerprint: null
// 的迁移记录并继续」,L292 明写这种记录的含义是「上次看的时候没有旧文件」,它不是未迁移)
export const isMigrated = (migration) =>
  isPlainObject(migration) &&
  (migration.sourceFingerprint === null || typeof migration.sourceFingerprint === 'string') &&
  Array.isArray(migration.globalIds) &&
  migration.globalIds.length === 0

// 旧文件是否存在:只做存在性判断,不读内容
async function legacyExists(workspace) {
  try {
    const info = await stat(legacyPathOf(workspace))
    return info.isFile()
  } catch {
    return false
  }
}

// 读到的旧文件内容与进程内上次提交过的 seq 比较:比上次小就是用户手改造成的倒退
export function createWorkspaceStore({
  dataDir,
  settings,
  settingsStore = null,
  orphanIds = () => [],
  runtimePoolPath = null,
  migrate = migrateWorkspace,
  readSettings = null,
  // 测试注入:在「任务文件已替换、补充文件还没写」的真实缝隙里插一段动作,生产不传
  afterTasksReplace = null,
} = {}) {
  // 进程内上一次提交过的 seq:seq 只能增长,倒退按 txn-regressed
  const lastSeq = new Map()
  const pendingRetirements = new Map()

  function deferRetirement(workspace, configId) {
    if (!workspace || !configId) return
    const key = lockKeyOf(workspace)
    if (!pendingRetirements.has(key)) pendingRetirements.set(key, new Set())
    pendingRetirements.get(key).add(configId)
  }

  // 全局设置的读:优先用注入的设置存储(与设置页、面板同一实例),其次用注入的读取函数
  const settingsOf = async () => {
    if (settingsStore !== null && typeof settingsStore.read === 'function') return await settingsStore.read()
    if (typeof settings === 'function') return await settings()
    if (typeof readSettings === 'function') return await readSettings()
    return { ok: true, settings: { targets: [], sdks: [] } }
  }

  // seq 倒退检测:相等不算倒退(另一进程可能刚到同一个值)
  function seqRegressedOf(workspace, revision) {
    const previous = lastSeq.get(lockKeyOf(workspace))
    return previous !== undefined && typeof revision === 'number' && revision < previous
  }

  function rememberSeq(workspace, revision) {
    if (typeof revision !== 'number') return
    const key = lockKeyOf(workspace)
    // 用户移除整个 txn 后从 1 重新起算；记录最后一次实际提交，不取历史最大值。
    lastSeq.set(key, revision)
  }

  // 「锁内一次完整读取」:形状、迁移状态、对账、seq 都判完,给调用方一个可信快照或一个明确异常
  async function loadLocked(workspace, { notes = [], flush = true } = {}) {
    const key = lockKeyOf(workspace)
    const pending = flush && pendingRetirements.get(key)
    const batch = pending ? [...pending] : []
    const loaded = await loadOnce(workspace)
    const corrupted = corruptedOf(loaded.supplement, loaded.tasks)
    if (corrupted !== null) {
      const partial = partialSnapshotOf({ workspace, supplement: loaded.supplement, tasks: loaded.tasks, legacyExists: await legacyExists(workspace) })
      return { ok: false, corrupted: true, reason: corrupted.reason, detail: corrupted.detail, ...partial, reason2: undefined }
    }
    const ledger = loaded.supplement.ledger ?? emptyLedger()
    // 账本非空而任务文件不存在:文件级损坏的一种(第 3 节「任务文件不存在」)。
    // 与别的损坏不同,这一种可以由用户确认后重建,所以把 workspace 与账本一并带出去:
    // 重建入口要按账本逐条建任务,除了这两样别的都不该给它
    if (loaded.tasks.missing === true && (ledger.configs ?? []).length > 0) {
      return {
        ok: false,
        corrupted: true,
        reason: 'tasks-file-missing',
        detail: tasksPathOf(workspace),
        workspace,
        ledger,
        tasksMissing: true,
        revision: loaded.supplement.revision ?? null,
        // commitLocked 与各入口都按 loaded.tasks 的形状读任务:缺失时如实给空集,
        // 而不是让它们各自去猜字段在不在
        tasks: { ok: true, missing: true, text: null, tasks: [] },
        tasksText: null,
      }
    }
    if (seqRegressedOf(workspace, loaded.supplement.revision)) {
      return { ok: false, corrupted: true, reason: 'txn-regressed', detail: 'txn.seq 比本进程上次提交的小' }
    }
    // 账本已有配置却缺迁移记录:这是「未迁移」,补记录是一次账本事务,由写入触发。
    // 读不改盘,只如实报这个状态,由调用方决定是否走写入
    const needsMigrationRecord = ledger.migration === null && (ledger.configs ?? []).length > 0
    const currentSettings = await settingsOf()
    const snapshot = snapshotOf({
      workspace,
      supplement: loaded.supplement,
      tasks: loaded.tasks,
      settings: currentSettings,
      notes,
      legacyExists: await legacyExists(workspace),
    })
    if (batch.length) {
      // 只处理本次读盘前已登记的编号，写入失败时保留队列。
      const directory = await stat(workspace).catch(() => null)
      if (!directory?.isDirectory()) return { ok: false, reason: 'directory-unreadable' }
      const reserved = new Set([...snapshot.retiredIds, ...ledger.configs.map(item => item.configId)])
      const additions = batch.filter(id => !reserved.has(id))
      if (additions.length) {
        const retiredIds = [...snapshot.retiredIds, ...additions]
        const next = { ...ledger, retiredIds }
        lockOf(workspace).epoch += 1
        const saved = await commitLocked({ workspace, loaded: snapshot, patch: { ledger: next } })
        if (!saved.ok) return saved
      }
      for (const id of batch) pending.delete(id)
      if (!pending.size) pendingRetirements.delete(key)
      if (additions.length) return await loadLocked(workspace, { notes, flush: false })
    }
    return { ok: true, ...snapshot, needsMigrationRecord }
  }

  // 锁外预检:只判断「这次访问是否需要迁移」,不写、不记、不缓存
  async function planAccess(workspace) {
    const supplement = await readSupplement(workspace)
    const exists = await legacyExists(workspace)
    if (supplement.ok === false) return { needsMigration: false, legacy: exists, migrated: false }
    const ledger = supplement.ledger ?? emptyLedger()
    const migrated = isMigrated(ledger.migration)
    if (migrated) return { needsMigration: false, legacy: exists, migrated: true }
    // 旧文件在,或账本非空且需要补迁移记录:两种都要走迁移判定
    const needsMigration = exists || (ledger.migration === null && (ledger.configs ?? []).length > 0)
    return { needsMigration, legacy: exists, migrated: false }
  }

  // 锁内迁移:三层判定里的执行层。失败时按迁移的原因如实报告,不吞
  async function migrateLocked(workspace) {
    const ledgerNow = await readSupplement(workspace)
    const result = await migrate({
      workspace,
      dataDir,
      // 全局设置的写入必须经同一个存储实例:设置页与迁移靠它共享同一把进程内写锁(r24 L698)
      settingsStore,
      runtimePoolPath,
      currentConfigs: ledgerNow.ok === true ? (ledgerNow.ledger.configs ?? []).map((item) => item.configId) : [],
      orphanIds: [...(orphanIds?.() ?? [])],
    })
    if (result.ok === false) {
      const reason = result.reason === 'migration-collision' ? 'migration-collision' : (result.reason ?? 'migration-failed')
      return { ok: false, corrupted: true, reason: mapMigrationReason(reason), detail: result.detail ?? null }
    }
    return { ok: true, result }
  }

  // 迁移失败的原因映射:文件本身的异常按文件级原因报;环境缺项(没有设置存储)单独报,不冒充迁移失败
  const mapMigrationReason = (reason) => {
    if (reason === 'migration-collision') return 'migration-collision'
    if (reason === 'storage-path-invalid') return 'storage-path-invalid'
    if (reason === 'settings-corrupted') return 'settings-corrupted'
    if (reason === 'settings-store-missing') return 'settings-store-missing'
    if (reason === 'syntax-error' || reason === 'shape-invalid' || reason === 'duplicate-entry') return reason
    return 'migration-failed'
  }

  // ---------- 写入的落盘与校验 ----------

  // 把任务文件恢复到事务前(r24 L194)。原样是「不存在」就恢复成不存在,不能留一个凭空冒出来的文件。
  // 恢复前重读:与**本次提交刚写进去的那份**不一致 → 说明期间被外部改过,不覆盖(kept-external);
  // 写失败 → failed。比对基准必须是刚写进去的那份,拿事务前的原文比会把「自己写的」当成外部改动
  async function restoreTasks(workspace, originalText, justWrittenText) {
    const path = tasksPathOf(workspace)
    let disk = null
    try {
      disk = await readFile(path, 'utf8')
    } catch {
      disk = null
    }
    if (disk !== justWrittenText) return 'kept-external'
    if (originalText === null) {
      // 事务前不存在:恢复成不存在。删不掉就是恢复失败,不能当成已恢复
      try {
        await rm(path, { force: true })
        return 'restored'
      } catch {
        return 'failed'
      }
    }
    const written = await writeTasksAtomic(workspace, originalText)
    return written.ok === true ? 'restored' : 'failed'
  }
  //   ① 按名字:tasks.json 里有叫 taskLabel 的任务 → 比它的 digest 是否等于副本;相符才放行
  //   ② 名字找不到才按 digest 找唯一一条内容相同的**未被任何配置指名的**任务(识别「用户改名了」)
  //   ③ 两条都不成立才拦
  // 例外(不拦):新建/复制/对账第 4 行重建 —— 账本里 taskLabel 还是空的,由本次写盘按新任务名写入
  // 写盘前校验 taskLabel 仍指向本配置名下的任务(r24 L193,面板与 Agent 共用)。判据按顺序取,不是并列:
  //   ① 按名字:tasks.json 里有叫 taskLabel 的任务 → 比它的 digest 是否等于副本;相符才放行
  //   ② 名字找不到才按 digest 找唯一一条内容相同的**未被任何配置指名的**任务(识别「用户改名了」)
  //   ③ 两条都不成立才拦
  // 例外只有三种(exempt),必须由调用方明确判出来,不能因为「这次重写了任务文件」就整笔放行:
  //   'created' 账本里原本没有这条配置;'duplicated' 本次是复制来源;'rebuilt' 已判旧任务缺失需重建
  // 旧归属校验:磁盘上这条配置的 taskLabel 此刻到底指向谁(r24 L193)。
  // 只回答「它原来指得准不准」,不要求它已经等于改后的内容 —— 改命令本来就会让内容变,
  // 拿改后的配置去比旧任务文件会把每一次合法修改都判成不匹配
  function legacyOwnershipOk({ before, allowed, tasks, configs }) {
    const wanted = taskLabelOf(before)
    if (wanted === '') return true
    const named = tasks.find(task => task?.label === wanted)
    if (!named) return false
    // 这个名字不能被别的配置也点名
    if ((configs ?? []).some((config) => config.configId !== before.configId && taskLabelOf(config) === wanted)) return false
    // 任务内容与本配置改动前、或改动后的语义之一相符即可:前者是没动任务字段,后者是同步改了
    const keyOfTask = semanticKeyOfTask(named)
    return allowed.some((key) => key === null || key === keyOfTask)
  }

  function checkTaskLabel({ before, after, tasks, configs, exempt = null }) {
    const wanted = taskLabelOf(after)
    if (exempt !== null) return { ok: true }
    // 保存前校验:只核对改后归属能否在任务文件里唯一落到内容相符的任务(r24 L163 第 4 行)
    if (taskLabelOf(before) !== wanted) {
      const next = tasks.filter((task) => typeof task?.label === 'string' && task.label.trim() === wanted)
      if (next.length !== 1) return { ok: false, reason: 'taskLabel-mismatch' }
      const mine = new Set([semanticKeyOfConfig(before), semanticKeyOfConfig(after)].filter((key) => key !== ''))
      return mine.has(semanticKeyOfTask(next[0])) ? { ok: true } : { ok: false, reason: 'taskLabel-mismatch' }
    }
    // 未改归属:只核对磁盘上原归属没有被外部改成别的任务
    const allowed = [semanticKeyOfConfig(before), semanticKeyOfConfig(after)]
    const named = tasks.filter((task) => typeof task?.label === 'string' && task.label.trim() === taskLabelOf(before))
    if (named.length === 0) {
      // 旧 taskLabel 名下没有任务:先按 r24 L163 第 2 行认领改名(唯一未指名的同内容任务),
      // 找不到这样的任务才按第 4 行重建缺失任务;两者都不是损坏
      const claimed = new Set((configs ?? []).flatMap(config => [taskLabelOf(config), config.label]))
      const byDigest = tasks.filter(task => {
        const label = typeof task?.label === 'string' ? task.label.trim() : ''
        if (!label || claimed.has(label)) return false
        claimed.add(label)
        return task.type === DSH_TYPE && allowed.includes(semanticKeyOfTask(task))
      })
      if (byDigest.length === 1) return { ok: true, adoptTaskLabel: String(byDigest[0].label).trim() }
      return { ok: true, rebuild: true }
    }
    return legacyOwnershipOk({ before, allowed, tasks, configs })
      ? { ok: true } : { ok: false, reason: 'taskLabel-mismatch' }
  }

  // 例外申报:调用方按 configId 给出 'created' | 'duplicated' | 'rebuilt',且必须与磁盘现状自洽 ——
  // 申报 'created' 的配置在磁盘上必须真的不存在,申报 'duplicated' 只对本次新增的 configId 成立。
  // 自洽性检查在这里做,免得调用方一句「我是新建」就绕过校验
  function exemptOf(exempt, config, beforeConfigs) {
    const declared = exempt?.[config.configId] ?? null
    if (declared === null) return null
    const existed = beforeConfigs.has(config.configId)
    if (declared === 'created') return existed ? null : 'created'
    if (declared === 'duplicated') return existed ? null : 'duplicated'
    if (declared === 'rebuilt') return 'rebuilt'
    if (declared === 'renamed' && typeof declared.label === 'string' && taskLabelOf(config) === declared.label) return 'renamed'
    if (declared?.kind === 'renamed' && typeof declared.label === 'string' && taskLabelOf(config) === declared.label) return 'renamed'
    return null
  }

  // 候选账本里两条配置指向同一个 taskLabel 名字
  function duplicateTaskLabelsOf(configs) {
    const seen = new Map()
    const collisions = []
    for (const config of configs ?? []) {
      const label = taskLabelOf(config)
      if (label === '') continue
      if (seen.has(label)) collisions.push({ label, configIds: [seen.get(label), config.configId] })
      else seen.set(label, config.configId)
    }
    return collisions
  }

  // 候选里每一条 taskLabel 必须能在**候选任务文件**里唯一落到内容相符的那一条上。
  // r24 的豁免只免除「旧归属」,不免除最终候选:新增/复制的配置同样要在落盘后指得准,
  // 否则两条配置指向同一条任务、或指向内容不同的任务,写盘时就分不清该改哪条。
  // 候选任务文件 = 本次写进去的那份(投影事务)或磁盘上那份(账本事务)
  function landedTaskLabelsOf(configs, tasksText, loaded) {
    // 只有投影事务才比对内容:任务文件跟着这次提交一起重写,配置与任务必然一致。
    // 账本事务不动任务文件,此刻任务里还是旧内容(改命令正是这种),拿它比会把每次改命令都判成损坏
    const rewrites = typeof tasksText === 'string'
    let candidateTasks = loaded.tasks.tasks
    if (rewrites === true) {
      const parsed = parseTasksText(tasksText)
      if (parsed.ok === false) return { ok: false, detail: 'candidate-tasks-unparseable' }
      candidateTasks = Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : []
    }
    for (const config of configs ?? []) {
      const label = taskLabelOf(config)
      if (label === '') continue
      const hit = candidateTasks.filter((task) => typeof task?.label === 'string' && task.label.trim() === label)
      // 候选里一条都没有:配置刚建、任务还没写,合法
      if (hit.length === 0) continue
      if ((rewrites || hit.length > 1) && semanticKeyOfTask(hit[0]) !== semanticKeyOfConfig(config)) {
        return { ok: false, detail: { label, reason: 'digest-mismatch' } }
      }
    }
    return { ok: true }
  }

  // 被删掉的配置也要查旧归属:它这一笔不再出现在候选里,可它对任务文件的指认仍然是别的配置的干扰源。
  // 判据是「删它之前,它的 taskLabel 是否还能唯一落到内容相符的任务上」(与在册时同一条规则)
  function deletedConfigsOf(beforeConfigs, configs) {
    const kept = new Set((configs ?? []).map((config) => config.configId))
    return [...beforeConfigs.values()].filter((config) => kept.has(config.configId) === false)
  }

  // 写盘失败:`.vscode` 不可写是置灰态(workspace/unavailable + storage-path-readonly + detail 不可写),
  // 其余仍按 storage-path-invalid 报
  function writeFailureOf(written) {
    const reason = written.reason ?? 'storage-path-invalid'
    return {
      ok: false,
      code: 'workspace/unavailable',
      reason,
      ...(reason === 'storage-path-readonly' ? { detail: '不可写' } : {}),
    }
  }

  // 提交:投影事务先写任务文件、再写补充文件;账本事务只写补充文件
  async function commitLocked({ workspace, patch, loaded }) {
    const { tasksText = null, expectedRevision, exempt = {} } = patch
    let ledger = patch.ledger ?? null
    if (expectedRevision !== undefined && expectedRevision !== null) {
      const disk = loaded.revision ?? null
      if (disk !== expectedRevision) return { ok: false, code: 'config/conflict' }
    }
    const beforeConfigs = new Map((loaded.ledger.configs ?? []).map((config) => [config.configId, config]))
    const checkedLedger = ledger === null ? null : { ...ledger, configs: [...(ledger.configs ?? [])] }
    for (const [index, config] of (checkedLedger?.configs ?? []).entries()) {
      const before = beforeConfigs.get(config.configId) ?? null
      // 旧归属只在磁盘上原本就有这条配置时才有意义:新增配置没有「旧 taskLabel」可比,
      // 它的归属交给下面按最终候选做的唯一性校验
      if (before === null) continue
      // 旧归属错指认:改名(改标签或改 taskLabel)时旧名下有任务且内容是本人的(或旧名下压根没有任务、走认领/重建)
      // 就按改名处理;旧名下那条是别人的任务才判 taskLabel-mismatch——由调用方用 exempt:'renamed-configId' 放行改名校验
      if (before !== null && exemptOf(exempt, config, beforeConfigs) === null && taskLabelOf(before) !== taskLabelOf(config)) {
        const oldWanted = taskLabelOf(before)
        const oldNamed = loaded.tasks.tasks.filter((task) => typeof task?.label === 'string' && task.label.trim() === oldWanted)
        const oldOwnershipOk = oldNamed.length === 0
          || legacyOwnershipOk({ before, allowed: [semanticKeyOfConfig(before), semanticKeyOfConfig(config)], tasks: oldNamed, configs: checkedLedger.configs })
        if (oldOwnershipOk === false) return { ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch', detail: { configId: config.configId, where: 'legacy' } }
        // 对账认领的新名只检查首条；后续同名任务属于用户，不参与归属判定。
        const wantedAfter = taskLabelOf(config)
        const nextNamed = loaded.tasks.tasks.find(task => task?.label === wantedAfter)
        const claimedRename = !oldNamed.length && loaded.notes?.some(note => note.type === 'renamed' && note.configId === config.configId && note.to === wantedAfter)
        const nextOk = !nextNamed || (semanticKeyOfTask(nextNamed) === semanticKeyOfConfig(before)
          ? claimedRename
          : semanticKeyOfTask(nextNamed) === semanticKeyOfConfig(config))
        if (nextOk === false) return { ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch', detail: { configId: config.configId, where: 'legacy' } }
        continue
      }
      const checked = checkTaskLabel({
        before,
        after: config,
        tasks: loaded.tasks.tasks,
        configs: checkedLedger.configs,
        exempt: exemptOf(exempt, config, beforeConfigs),
      })
      if (checked.ok === false) return { ok: false, code: 'config/corrupted', reason: checked.reason, detail: { configId: config.configId, where: 'legacy' } }
      // 用户把任务改名了:候选文件里先把 taskLabel 改成那个任务现在的名字(r24 L193 第二种情形)
      if (checked.adoptTaskLabel !== undefined) checkedLedger.configs[index] = { ...config, task: { ...(config.task ?? {}), taskLabel: checked.adoptTaskLabel } }
    }
    // 最终候选的唯一归属:两条配置的 taskLabel 指向同一个名字就是不合法,
    // 不论它们各自的 digest 对得上谁 —— 写盘只按名字定位,重名等于两条配置抢一条任务
    if (checkedLedger !== null) {
      const collisions = duplicateTaskLabelsOf(checkedLedger.configs)
      if (collisions.length > 0) return { ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch', detail: collisions }
      // 删除对象查旧归属:删掉一条配置不能靠「它不在候选里」把它的错指认一起抹掉
      const deleted = deletedConfigsOf(beforeConfigs, checkedLedger.configs)
      for (const config of deleted) {
        const checked = checkTaskLabel({ before: config, after: config, tasks: loaded.tasks.tasks, configs: loaded.ledger.configs ?? [] })
        if (checked.ok === false) return { ok: false, code: 'config/corrupted', reason: checked.reason, detail: { configId: config.configId, deleted: true } }
      }
      // 本次明确申报例外的配置(新建/复制/重建):它们的 taskLabel 由这次写盘按新任务名写入,
      // 候选唯一性只在「非例外」的配置之间判 —— 例外配置自己带来的新任务名不参与抢
      const regular = checkedLedger.configs.filter((config) => exemptOf(exempt, config, beforeConfigs) === null)
      const landed = landedTaskLabelsOf(regular, tasksText, loaded)
      if (landed.ok === false) return { ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch', detail: landed.detail }
    }
    if (ledger !== null) {
      const groups = checkedLedger.groups ?? []
      // txn 契约(r24 L140):{ seq, state:"committed", tasksDigest, configsDigest }。
      // state 保留给将来的多步事务,当前只会取 committed;configsDigest 不含它自己
      const txn = {
        seq: (loaded.revision ?? 0) + 1,
        state: 'committed',
        tasksDigest: taskFileFingerprintOf(loaded.tasks.tasks),
        configsDigest: configsFingerprintOf({ configs: checkedLedger.configs ?? [], groups }),
      }
      ledger = { ...checkedLedger, groups, txn }
    }
    // 投影事务:任务文件先落盘,再落补充文件(第 3 节「写盘的通用规则」)。
    // 事务开始前先把任务文件的原样记下来:恢复写回去的是**原始字节**,不是按内存账本重新生成
    // ——重新生成会把用户在 VS Code 里刚加的、还没被读取到的内容抹掉
    let tasksDigest = null
    const tasksBefore = loaded.tasksText ?? null
    let tasksWritten = false
    if (typeof tasksText === 'string') {
      // r24 L143:候选任务文件的语义指纹与磁盘上现有的相等就跳过这个文件的写入。
      // 账本事务(隐藏、排序、分组、改 targetId、改生命周期字段)本来不该重写任务文件;
      // 调用方算出的候选与磁盘语义相同时不写,就没有「写完一个、另一个还没写」的崩溃窗口
      const candidateFingerprint = fingerprintOfTasksText(tasksText)
      // 指纹相等还不够:version 补齐与 type 修回不在指纹口径里(见 needsProjectionNormalization)。
      // 候选与**磁盘**两侧都必须已经规范化完毕才允许跳过只查候选的话,
      // 「磁盘上 version 缺失 / type 被改、候选已修好」会因为任务指纹恰好相等而被判定无需写,
      // 结果是 L130 / L129 的规范化永远落不了盘。
      // 两侧认的 DSH 任务名不同:候选看这次提交后的配置,磁盘看磁盘上原账本
      const candidateLabels = managedTaskLabels(ledger ?? loaded.ledger)
      const diskLabels = managedTaskLabels(loaded.ledger)
      const projectionNormalized = needsProjectionNormalization(tasksText, candidateLabels) === false && needsProjectionNormalization(loaded.tasksText ?? '', diskLabels) === false
      if (candidateFingerprint !== null && projectionNormalized && (loaded.tasksText ?? null) !== null && candidateFingerprint === taskFileFingerprintOf(loaded.tasks.tasks)) {
        tasksDigest = candidateFingerprint
      } else {
        const written = await writeTasksAtomic(workspace, tasksText, afterTasksReplace)
        if (written.ok === false) return writeFailureOf(written)
        tasksWritten = true
        tasksDigest = candidateFingerprint ?? taskFileFingerprintOf([])
      }
    }
    if (ledger !== null) {
      const next = {
        ...ledger,
        txn: { ...ledger.txn, tasksDigest: tasksDigest ?? taskFileFingerprintOf(loaded.tasks.tasks) },
      }
      const written = await writeSupplement(workspace, next)
      if (written.ok === false) {
        // 补充文件写不进去:任务文件退回这次事务之前的样子,不留半件(r24 L194)。
        // 恢复前先重读:事务期间被外部改过就不覆盖,用户的改动留在盘上。
        // 恢复动作本身失败只把结果标成「磁盘暂不一致」,不谎报已恢复
        if (tasksWritten === true) {
          const restored = await restoreTasks(workspace, tasksBefore, tasksText)
          if (restored === 'kept-external') {
            return { ...writeFailureOf(written), keptExternal: true, inconsistent: true }
          }
          if (restored === 'failed') {
            return { ...writeFailureOf(written), restoreFailed: true, inconsistent: true }
          }
        }
        return writeFailureOf(written)
      }
      rememberSeq(workspace, next.txn.seq)
      return { ok: true, revision: next.txn.seq, configs: next.configs, groups: next.groups }
    }
    return { ok: true, revision: loaded.revision }
  }

  // 任务文件原子替换:先写同目录临时文件,再重命名
  // 写任务文件(原子替换)。afterReplace 是测试用的注入点:在「任务文件已换、补充文件还没写」
  // 这个真实缝隙里插一段外部改动,用来验证恢复语义;生产不传
  // 候选任务文本的语义指纹:解析不出来时给 null(那时不能拿它比,必须照常写)
  function fingerprintOfTasksText(text) {
    const parsed = parseTasksText(text)
    if (parsed.ok === false) return null
    return taskFileFingerprintOf(Array.isArray(parsed.value?.tasks) ? parsed.value.tasks : [])
  }

  // 任务文件里是否还有必须由写盘补上的投影规范化(r24 L130 顶层 version、L129 DSH 任务的 type)。
  // 这两项都不在 taskFileFingerprintOf 的口径里(指纹只取 tasks 数组,type 也不是声明字段),
  // 所以「指纹相等」不能推出「规范化已完成」——跳写判据必须额外问这一句,否则
  // 「version 缺失/不是字符串」「type 被改」会永远落不了盘:每次保存都判相等、每次都跳过。
  function needsProjectionNormalization(text, dshLabels) {
    const parsed = parseTasksText(text)
    // 解析不出来注定要写(上面指纹为 null 的分支),这里只关心「能解析但没规范化」
    if (parsed.ok === false) return true
    const value = parsed.value
    if (!isPlainObject(value)) return true
    // L130:字符串形态就是合法形态,原样保留;缺失或不是字符串才补齐成 "2.0.0"
    if (typeof value.version !== 'string') return true
    // L129 只管 DSH 自己的任务:用户手写的普通任务(比如 type 是 shell 的构建任务)
    // 不在 DSH 的管理范围内,它们的 type 是用户的选择,不算「欠规范化」。
    // 认哪条是 DSH 任务,与别处同一条身份规则:账本配置的 taskLabel 集合
    const tasks = Array.isArray(value.tasks) ? value.tasks : []
    const pending = new Set(dshLabels)
    return tasks.some(task => isPlainObject(task) && pending.delete(task.label) && task.type !== 'process')
  }

  // 磁盘账本里登记的 DSH 任务名:只有这些名字在任务文件里才归 DSH 管
  function managedTaskLabels(ledger) {
    const configs = Array.isArray(ledger?.configs) ? ledger.configs : []
    return new Set(configs.map((config) => taskLabelOf(config)).filter((label) => label !== ''))
  }

  async function writeTasksAtomic(workspace, text, afterReplace = null) {
    const file = tasksPathOf(workspace)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    let replaced = false
    try {
      await mkdir(vscodeDirOf(workspace), { recursive: true })
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, file)
      replaced = true
    } catch (error) {
      return { ok: false, reason: writeFailReasonOf(error), detail: String(error?.code ?? error) }
    } finally {
      if (replaced === false) await rm(tmp, { force: true }).catch(() => {})
    }
    // 注入点在替换成功之后、写账本之前:这里的动作属于「外部改动」,它的失败不是写盘失败
    if (afterReplace !== null) await afterReplace()
    return { ok: true }
  }

  // 采信的那一组读数直接投影成快照:不再读盘,不再开新窗口
  async function projectGroup(workspace, group) {
    const supplement = group.supplement.read
    const tasks = group.tasks.read
    const corrupted = corruptedOf(supplement, tasks)
    if (corrupted) return { ok: false, corrupted: true, ...corrupted, ...partialSnapshotOf({ workspace, supplement, tasks, legacyExists: await legacyExists(workspace) }) }
    const ledger = supplement.ledger ?? emptyLedger()
    if (tasks.missing === true && (ledger.configs ?? []).length > 0) {
      return { ok: false, corrupted: true, reason: 'tasks-file-missing', detail: tasksPathOf(workspace) }
    }
    if (seqRegressedOf(workspace, supplement.revision)) {
      return { ok: false, corrupted: true, reason: 'txn-regressed', detail: 'txn.seq 比本进程上次提交的小' }
    }
    const settingsNow = await settingsOf()
    const snapshot = snapshotOf({
      workspace,
      supplement: { ledger, revision: supplement.revision ?? null },
      tasks,
      settings: settingsNow,
      notes: [],
      legacyExists: await legacyExists(workspace),
    })
    return { ok: true, ...snapshot }
  }

  // ---------- 对外入口 ----------

  const store = {
    deferRetirement,
    // 面板与编辑器:锁内读取。首次读写访问即执行迁移(r24 L251:面板展开、打开配置编辑器、
    // Agent 的 scan/start、配置写入都算首次访问),锁外只看无副作用的 plan,锁内重检后动手
    async read(workspace) {
      return await withLock(workspace, async (state) => {
        const plan = await planAccess(workspace)
        if (plan.needsMigration) {
          // 迁移要写盘:同一个 epoch 里完成,并发的不进锁 scan 读到就整组重来
          state.phase = 'preflight'
          state.epoch += 1
          state.phase = 'migrating'
          const migrated = await migrateLocked(workspace)
          state.phase = 'idle'
          if (migrated.ok === false) return migrated
        }
        return await loadLocked(workspace)
      })
    },

    // Agent:不进锁。一组里两组读取的语义指纹都对上才采信,最多三次(第 8 节 L698)。
    // 采信之后直接用这一组的解析结果投影,不再复读:复读等于多开一个竞态窗口,也违反「严格两组」的读取契约
    async scan(workspace, { onGroupRead = null, onRead = null } = {}) {
      if (pendingRetirements.has(lockKeyOf(workspace))) {
        const flushed = await store.read(workspace)
        if (!flushed.ok) return flushed
      }
      const plan = await planAccess(workspace)
      if (plan.needsMigration) {
        // 需要迁移就得写盘:那只能进锁,否则两个 Agent 同时迁移会互相踩
        const migrated = await withLock(workspace, async () => migrateLocked(workspace))
        if (migrated.ok === false) return migrated
      }
      for (let attempt = 0; attempt < SCAN_ATTEMPTS; attempt += 1) {
        // 事务 epoch:本进程在这组读取期间(或读取结束时)有写在进行,任何读数都不作数。
        // 只看「读取期间的 epoch 变化」不够:写可能在第一个文件读完之后才开始
        const epochBefore = lockOf(workspace).epoch
        const group = await readGroup(workspace, onRead)
        const state = lockOf(workspace)
        onGroupRead?.(attempt + 1)
        if (state.depth > 0 || epochBefore !== state.epoch) continue
        // 先判这四次读数稳不稳定,再合成原因:解析失败也要有比较凭据(原字节或 errno),
        // 否则两个不同的坏文件指纹都是 null、看起来「相等」,首读损坏就被当成结论返回了
        if (group.supplement.fingerprint !== group.supplementAgain.fingerprint) continue
        if (group.tasks.fingerprint !== group.tasksAgain.fingerprint) continue
        // 四份读数稳定了,再看是不是文件本身异常
        if (group.supplement.read.ok === false || group.tasks.read.ok === false) {
          const bad = group.supplement.read.ok === false ? group.supplement.read : group.tasks.read
          const partial = partialSnapshotOf({
            workspace,
            supplement: group.supplement.read,
            tasks: group.tasks.read,
            legacyExists: await legacyExists(workspace),
          })
          return { ok: false, corrupted: true, reason: bad.reason, detail: bad.detail ?? null, ...partial }
        }
        return await projectGroup(workspace, group)
      }
      return { ok: false, code: 'internal', reason: 'workspace-busy' }
    },

    // 唯一写入口:锁外只做 plan,进锁后重读;fn 拿到锁内快照,返回 { ok, ledger?, tasksText?, expectedRevision? }
    async write(workspace, fn) {
      return await withLock(workspace, async (state) => {
        state.phase = 'preflight'
        state.epoch += 1
        try {
          const plan = await planAccess(workspace)
          if (plan.needsMigration) {
            state.phase = 'migrating'
            const migrated = await migrateLocked(workspace)
            if (migrated.ok === false) return migrated
          }
          state.phase = 'reading'
          const loaded = await loadLocked(workspace)
          if (loaded.ok === false) return loaded
          let patch
          try {
            patch = await fn(loaded)
          } catch (error) {
            return { ok: false, code: 'internal', reason: 'callback-failed', detail: String(error?.message ?? error) }
          }
          if (patch?.ok === false) return patch
          state.phase = 'committing'
          const committed = await commitLocked({ workspace, patch: patch ?? {}, loaded })
          return committed
        } finally {
          state.phase = 'idle'
        }
      })
    },

    // 原始取证:任务与账本各自能不能解析、迁移记录是什么、旧文件在不在
    async inspect(workspace) {
      const supplement = await readSupplement(workspace)
      const tasks = await readTasksFile(workspace)
      return {
        tasksOk: tasks.ok === true,
        tasksReason: tasks.ok === true ? null : tasks.reason,
        tasksLabels: tasks.ok === true ? tasks.tasks.map((task) => task?.label).filter((label) => typeof label === 'string') : [],
        ledgerOk: supplement.ok === true,
        ledgerReason: supplement.ok === true ? null : supplement.reason,
        migration: supplement.ok === true ? (supplement.ledger?.migration ?? null) : null,
        legacyExists: await legacyExists(workspace),
      }
    },

    // 进程内状态(只在排障与测试里用)
    inflight: (workspace) => {
      const state = lockOf(workspace)
      return { depth: state.depth, phase: state.phase, epoch: state.epoch }
    },

    // 编辑器专用事务入口:一把锁、一次迁移、一次读取,全部在锁内完成。
    // 回调拿到的是**已采信的快照**(不是重新打开文件的句柄),所以回调里绝不能再调 read/scan,
    // 那会在同一把锁上二次排队 = 自锁。
    //   fn({ snapshot, commit })  snapshot 是锁内读到的结果(含 ledger/tasks/revision/configs)
    //                            commit({ tasksText?, ledger?, expectedRevision? }) 走与 store.write 同一套落盘与校验
    async transact(workspace, fn) {
      return await withLock(workspace, async (state) => {
        state.phase = 'preflight'
        state.epoch += 1
        try {
          const plan = await planAccess(workspace)
          if (plan.needsMigration) {
            state.phase = 'migrating'
            const migrated = await migrateLocked(workspace)
            if (migrated.ok === false) return migrated
          }
          state.phase = 'reading'
          const loaded = await loadLocked(workspace)
          // 任务文件缺失是「可被用户确认后重建」的状态,不是读不出来:重建入口要拿账本才建得出任务。
          // 所以这一种交给调用方判,其余损坏原因照旧在门口返回
          if (loaded.ok === false && loaded.reason !== 'tasks-file-missing') return loaded
          const commit = async (patch) => {
            state.phase = 'committing'
            const committed = await commitLocked({ workspace, patch: patch ?? {}, loaded })
            return committed
          }
          let result
          try {
            result = await fn({ snapshot: loaded, commit })
          } catch (error) {
            return { ok: false, code: 'internal', reason: 'callback-failed', detail: String(error?.message ?? error) }
          }
          return result
        } finally {
          state.phase = 'idle'
        }
      })
    },

    // 只做迁移与读取、不提交的事务入口:检查与预览用(打开编辑器、重算基准、重建前确认)
    async inspectLocked(workspace, fn) {
      return await withLock(workspace, async (state) => {
        state.phase = 'preflight'
        state.epoch += 1
        try {
          const plan = await planAccess(workspace)
          if (plan.needsMigration) {
            state.phase = 'migrating'
            const migrated = await migrateLocked(workspace)
            if (migrated.ok === false) return migrated
          }
          state.phase = 'reading'
          const loaded = await loadLocked(workspace)
          if (loaded.ok === false) return loaded
          return await fn({ snapshot: loaded })
        } finally {
          state.phase = 'idle'
        }
      })
    },

    // 同一把锁借给专用模块:回调里**不许**再调 read/scan/transact(会二次排队)。
    // 需要读就用 inspectLocked/transact;这里只给「已经拿到数据、只想独占着写完」的场合
    withLock: (workspace, fn) =>
      withLock(workspace, async (state) => {
        state.epoch += 1
        return await fn(state)
      }),

    // 事务 epoch:Agent 的 scan 靠它判断「这组读数期间本进程有没有写过」
    epochOf: (workspace) => lockOf(workspace).epoch,

    // `.vscode` 此刻能不能写(只读探测,读取不创建目录):面板置灰态与编辑器共用
    writable: async (workspace) => await storageWritableOf(workspace),

    // 进程内记录的上一次提交 seq:与 store.write 共用同一份
    lastSeqOf: (workspace) => lastSeq.get(lockKeyOf(workspace)) ?? null,
    rememberSeq: (workspace, revision) => rememberSeq(workspace, revision),

    configIdValid: (id) => validateConfigId(id).ok,
    supplementPathOf,
    tasksPathOf,
    legacyPathOf,
  }

  return store
}

// ---------- scan 的「一组读取」 ----------

// 一组 = 读补充文件、读任务文件,再各读一次算指纹。四份读数前后逐一相等才算拿到一致快照。
// 观察者语义:每个读点只回调一次,且是在那次读取**完成之后**;回调返回 promise 会被 await,
// 用来在「读完这一份、还没读下一份」的缝隙里制造真实外部改动
async function readGroup(workspace, onRead) {
  const supplement = await readSupplementOnce(workspace, onRead)
  const tasks = await readTasksOnce(workspace, onRead)
  const supplementAgain = await readSupplementOnce(workspace, onRead)
  const tasksAgain = await readTasksOnce(workspace, onRead)
  return { supplement, tasks, supplementAgain, tasksAgain }
}

// 读失败时的比较凭据:用 errno 与原始字节构造,两次读到同一个坏文件才算稳定。
// 拿 null 当凭据会让两个完全不同的坏文件看起来「相等」,首读的损坏就被当成结论
const failureFingerprintOf = (read) => {
  const code = read?.detail ?? read?.reason ?? 'unknown'
  const bytes = typeof read?.rawText === 'string' ? `:${read.rawText.length}:${read.rawText.slice(0, 64)}` : ''
  return `fail:${code}:${read?.reason ?? ''}${bytes}`
}

async function readSupplementOnce(workspace, onRead) {
  const read = await readSupplement(workspace)
  const observed = onRead?.('supplement')
  if (observed !== undefined) await observed
  if (read.ok === false) return { fingerprint: failureFingerprintOf(read), read }
  return {
    fingerprint: configsFingerprintOf({ configs: read.ledger?.configs ?? [], groups: read.ledger?.groups ?? [] }),
    seq: read.revision ?? null,
    txn: read.ledger?.txn ?? null,
    read,
  }
}

async function readTasksOnce(workspace, onRead) {
  const read = await readTasksFile(workspace)
  const observed = onRead?.('tasks')
  if (observed !== undefined) await observed
  if (read.ok === false) return { fingerprint: failureFingerprintOf(read), read }
  return { fingerprint: taskFileFingerprintOf(read.tasks), read }
}
