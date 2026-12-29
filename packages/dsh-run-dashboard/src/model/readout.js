// 服务端响应的容错解包。
//
// 后台还在改 /scan 与 /runs 的形状(w19),前端不能假定任何一个字段一定在:
//   - 身份缺字段时返回 null,由「没有工作区」那条规则接手,不猜路径、不拿路径冒充 ID;
//   - 全局运行记录损坏是独立错误,不并进配置损坏的各种 reason;
//   - 未知字段原样保留,diag 留出排查位置。

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const list = (value) => (Array.isArray(value) ? value : [])

// 运行记录损坏的唯一判定:ok=false 且 code 是 store/corrupted(store 必须为 runs 或未写)
export function storeCorruptedOf(body) {
  if (isObject(body) === false) return null
  if (body.ok !== false) return null
  if (body.code !== 'store/corrupted') return null
  const store = text(body.store) ?? 'runs'
  if (store !== 'runs') return null
  // 不带 path 也仍然是损坏:调用方据此保留上一次的区间,不能用空数组覆盖
  return text(body.path) ?? ''
}

/**
 * GET /runs 的解包。
 * 返回 { ok:true, runs, storePath } 或 { ok:false, corrupted:true, storePath };
 * 形状不认识时 ok:false、corrupted:false,由调用方保留已加载的列表。
 */
export function readRunsResponse(body, hint = {}) {
  const storePath = storeCorruptedOf(body)
  if (storePath !== null) {
    return { ok: false, corrupted: true, storePath, reason: 'store/corrupted', runs: null }
  }
  if (isObject(body) === false) return { ok: false, corrupted: false, reason: 'shape', storePath: null, runs: null }
  // 后端的业务失败也是 ok:false:这种响应的 runs 不可信,调用方必须保留已有区间
  if (body.ok !== true) return { ok: false, corrupted: false, reason: text(body.reason) ?? text(body.code) ?? 'unknown', storePath: null, runs: null }
  // 真正的成功响应必须带数组:带了别的形状说明契约变了,同样不覆盖
  const rows = body.runs ?? body.records
  if (Array.isArray(rows) === false) return { ok: false, corrupted: false, reason: 'shape', storePath: null, runs: null }
  const remote = new Set(Array.isArray(body.remoteLogRunIds) ? body.remoteLogRunIds : [])
  const runs = rows.filter(row => isObject(row) && text(row.runId) !== null)
  const dropped = Number.isSafeInteger(body.droppedCount) && body.droppedCount > 0 ? body.droppedCount : 0
  const preparing = preparingOf(body.preparing)
  return {
    ok: true,
    corrupted: false,
    storePath: null,
    workspaceId: text(hint.workspaceId),
    runs: runs.map(row => {
      const record = remote.has(row.runId) ? { ...row, remoteLog: true } : row
      // 持有者随对应行一起更新，重放帧释放名额时不再回退到过期的整表快照。
      return preparing?.runId === row.runId ? { ...record, preparing } : record
    }),
    droppedCount: dropped + (rows.length - runs.length),
    preparing,
  }
}

// 名额持有者的形状:取不到或形状不认识时 null(详情区第 7 项不占位)
function preparingOf(raw) {
  if (isObject(raw) === false) return null
  const runId = text(raw.runId)
  const configId = text(raw.configId)
  const phase = text(raw.phase)
  if (runId === null || configId === null || phase === null) return null
  const elapsedMs = Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0 ? raw.elapsedMs : 0
  return {
    runId,
    configId,
    workspace: text(raw.workspace),
    label: text(raw.label) ?? configId,
    phase,
    elapsedMs,
  }
}

/**
 * 工作区身份:{ id, path, title }。id 只认宿主给的 workspaceId;
 * 没有 id 的身份不是可用身份——面板的行归属要按 ID 判,不能拿路径顶替。
 * path 缺失时退回 title(序列化时同源),仍然缺失就是不可用身份。
 */
export function workspaceIdentityOf(raw) {
  if (isObject(raw) === false) return null
  const id = text(raw.workspaceId) ?? text(raw.id)
  if (id === null) return null
  const path = text(raw.path) ?? text(raw.root) ?? text(raw.title)
  if (path === null) return null
  return { id, path, title: text(raw.title) ?? path }
}

/**
 * GET /scan 的解包。
 *
 * 后端当前的 workspace 是**路径字符串**(routes.mjs 把它原样回给前端),工作区 ID 只出现在
 * 请求头 x-dsh-workspace-id 里。所以身份 = 请求时用的 ID + 响应里的路径,两者缺一不可:
 * 缺路径说明后端没认下这个工作区(ok:false),缺 ID 说明这次请求没带身份,都不是可用身份。
 *
 *   hint.workspaceId 这次请求带出去的 x-dsh-workspace-id
 *   hint.title       宿主给这个工作区的显示名(可选,缺了就用路径)
 */
export function readScanResponse(body, hint = {}) {
  const storePath = storeCorruptedOf(body)
  const empty = { workspace: null, identityMissing: true, configs: [], groups: [], runs: [], notes: [], unownedTasks: [] }
  if (storePath !== null) return { ok: false, corrupted: true, storePath, reason: 'store/corrupted', ...empty }
  if (isObject(body) === false) return { ok: false, corrupted: false, reason: 'shape', ...empty }
  if (body.ok !== true) {
    // 配置损坏与工作区不可访问是两种异常态:code 决定哪一档,原因与详情原样带出,身份仍然不可用
    const code = text(body.code)
    const corrupted = code === 'config/corrupted'
    return {
      ok: false,
      corrupted,
      reason: text(body.reason) ?? code ?? 'unknown',
      detail: text(body.detail) ?? null,
      settingsCorrupted: body.settingsCorrupted === true,
      // 复制入口只用后端带出的路径，不根据已加载的旧工作区猜测。
      paths: corrupted
        ? {
            workspace: text(body.workspace) ?? null,
            tasks: text(body.tasksPath) ?? null,
            supplement: text(body.supplementPath) ?? null,
          }
        : null,
      ...empty,
    }
  }
  const identity = identityFromScan(body, hint)
  return {
    ok: true,
    corrupted: false,
    reason: null,
    workspace: identity,
    identityMissing: identity === null,
    configs: list(body.configs).filter((config) => isObject(config) && text(config.configId) !== null),
    groups: list(body.groups).filter((group) => isObject(group) && text(group.name) !== null),
    runs: list(body.runs).filter((row) => isObject(row) && text(row.runId) !== null),
    // 对账提示与未归属任务:详情区第 5 项用(面板 /scan 带出,Agent scan 不带)
    notes: list(body.notes).filter((note) => isObject(note)),
    unownedTasks: list(body.unownedTasks).filter((item) => typeof item === 'string'),
    revision: body.revision ?? null,
    // `.vscode` 可读不可写:置灰态(不是损坏);缺省按可写
    writable: body.writable !== false,
    settingsCorrupted: body.settingsCorrupted === true,
  }
}

// 身份:响应里的 workspace 字符串就是路径,ID 来自这次请求的头
function identityFromScan(body, hint) {
  const raw = body.workspace
  if (isObject(raw) === true) return workspaceIdentityOf(raw)
  const path = text(raw)
  const id = text(hint.workspaceId)
  if (path === null || id === null) return null
  return { id, path, title: text(hint.title) ?? path }
}

/**
 * GET /runs 在全局记录损坏时的形状可能不带 path。损坏仍然是损坏:
 * 只要 code 是 store/corrupted 且 store 不是别的存储,就当全局记录损坏,
 * 调用方保留上一次的区间,绝不拿空数组覆盖。
 */

// 记录所属工作区的路径:面板的行归属按已加载工作区的路径判定
export function recordWorkspaceOf(record) {
  if (isObject(record) === false) return null
  return text(record.workspace)
}

/** 某个工作区里的运行记录。/scan 与 /runs 的记录都带 workspace 路径,按它筛 */
export const recordsInWorkspace = (runs, workspacePath) =>
  workspacePath === null ? [] : (runs ?? []).filter((record) => recordWorkspaceOf(record) === workspacePath)

/**
 * 全局订阅帧并入运行记录。
 *   状态帧:同一 runId 的记录整条换成帧里的字段;列表里没有就新增
 *   终结帧:该记录的这一代结束了。不带记录的原因(cleared/cancelled/interrupted)直接删除;
 *          其余原因保留记录,由后续状态帧更新终态
 * 帧里的 runId 不是字符串、runSeq 不是正整数时整帧丢弃:它不是这条订阅能认的帧
 */
export function applyRunFrame(runs, frame) {
  if (isObject(frame) === false) return runs
  const runId = text(frame.runId)
  if (runId === null) return runs
  const runSeq = Number.isInteger(frame.runSeq) && frame.runSeq > 0 ? frame.runSeq : null
  if (runSeq === null) return runs
  if (frame.kind === 'state') {
    // 记录只留订阅该给的字段:kind 是传输层的事,不进记录
    const record = { ...frame, runId, runSeq }
    delete record.kind
    if ('preparing' in record) {
      const holder = preparingOf(record.preparing)
      record.preparing = holder?.runId === runId ? holder : null
    }
    const index = runs.findIndex((row) => row.runId === runId)
    // 先拒绝旧代，避免迟到的占位帧把新持有者挤掉。
    if (Number.isInteger(runs[index]?.runSeq) && runs[index].runSeq > runSeq) return runs
    // 名额互斥；即使上一项释放的帧在断线窗口丢失，也不能并列两个持有者。
    const next = record.preparing
      ? runs.map(row => row.preparing && row.runId !== runId ? { ...row, preparing: null } : row)
      : [...runs]
    // 状态帧不携带持有机与日志路径，只有同一代能沿用上次 /runs 的结论。
    if (index === -1) {
      // 新实例的日志代次可从头计数；只替换同一工作区的同一配置，不继承旧实例字段。
      const remaining = record.workspace && record.configId
        ? next.filter(row => row.workspace !== record.workspace || row.configId !== record.configId)
        : next
      return [...remaining, { ...record, logOriginUnknown: true }]
    }
    const prior = runs[index]
    // 失败详情只属于当次失败；换代或状态变化先清旧值，再由本次状态帧里的失败详情覆盖。
    const changed = prior.runSeq !== runSeq || (record.state !== undefined && prior.state !== record.state)
    const details = changed ? { failureStage: null, failureDetail: null, exitCode: null } : null
    if (changed && prior.preparing && !record.preparing) record.preparing = null
    next[index] = prior.runSeq === runSeq
      ? { ...prior, ...details, ...record }
      : { ...prior, ...details, ...record, remoteLog: false, logPath: null, logOriginUnknown: true }
    return next
  }
  if (frame.kind === 'end') {
    const index = runs.findIndex((row) => row.runId === runId)
    if (index === -1) {
      if (frame.reason !== 'cleared') return runs
      const owner = runs.find(row => row.archiveRunId === runId || (row.previous?.runId === runId && row.previous.runSeq === runSeq))
      if (!owner) return runs
      return runs.map(row => row === owner ? { ...row, previous: null, archiveRunId: null } : row)
    }
    // 终结帧只对同代次有效:别的代次的终结不该动这一代
    if (Number.isInteger(runs[index].runSeq) && runs[index].runSeq !== runSeq) return runs
    const reason = text(frame.reason) ?? ''
    const recordGone = reason === 'cleared' || reason === 'cancelled' || reason === 'interrupted'
    if (recordGone === false) return runs
    return runs.filter((row) => row.runId !== runId)
  }
  return runs
}
