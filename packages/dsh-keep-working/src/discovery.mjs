import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDerivedSessionHeader } from './session-kind.mjs'

const SESSIONS_DIR = 'sessions'
const SESSION_GENERATION = /^session(?:\.v(\d+))?\.jsonl(?:\.[a-z0-9]+)?$/
const DISCOVERY_CONCURRENCY = 8
/** 瞬时占用类错误(Windows 杀软扫描、并发写入)的退避重试,总尝试次数为表长加一。 */
const IO_RETRY_DELAYS_MS = [10, 50]

const isAborted = (signal) => signal?.aborted === true

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function mapBounded(values, worker, signal, limit = DISCOVERY_CONCURRENCY) {
  if (isAborted(signal)) return undefined
  const results = new Array(values.length)
  let cursor = 0
  const run = async () => {
    while (true) {
      if (isAborted(signal)) return false
      const index = cursor
      cursor += 1
      if (index >= values.length) return true
      results[index] = await worker(values[index], index)
      if (isAborted(signal)) return false
    }
  }
  const workers = Array.from({ length: Math.min(limit, values.length) }, () => run())
  const completed = await Promise.all(workers)
  return completed.every(Boolean) && !isAborted(signal) ? results : undefined
}

async function retryIO(operation, signal) {
  for (let attempt = 0; ; attempt += 1) {
    if (isAborted(signal)) return { cancelled: true }
    try {
      return { value: await operation() }
    } catch (error) {
      if (isMissingSession(error)) return { error }
      if (attempt >= IO_RETRY_DELAYS_MS.length) return { error }
      await sleep(IO_RETRY_DELAYS_MS[attempt])
    }
  }
}

function findArtifactName(names) {
  let best
  let bestGeneration = -1
  for (const name of names) {
    const match = SESSION_GENERATION.exec(name)
    if (match === null) continue
    const generation = Number(match[1] ?? 0)
    if (generation <= bestGeneration) continue
    best = name
    bestGeneration = generation
  }
  return best
}

async function findArtifact(sessionDir, signal) {
  if (isAborted(signal)) return undefined
  const result = await retryIO(() => readdir(sessionDir), signal)
  if (result.cancelled) return undefined
  if (result.error) {
    return result.error?.code === 'ENOENT' ? undefined : { partial: true }
  }
  const names = result.value
  if (isAborted(signal)) return undefined
  const name = findArtifactName(names)
  return name === undefined ? undefined : { path: join(sessionDir, name), partial: false }
}

async function readWorkspaceEntries(root, workspace, signal) {
  if (isAborted(signal)) return undefined
  const workspacePath = join(root, workspace.name)
  const result = await retryIO(() => readdir(workspacePath, { withFileTypes: true }), signal)
  if (result.cancelled) return undefined
  if (result.error) return { entries: [], partial: true }
  return {
    entries: result.value.filter((entry) => entry.isDirectory()).map((entry) => ({
      workspacePath,
      id: entry.name,
    })),
    partial: false,
  }
}

/** 异步枚举宿主会话产物,不解析正文,并限制并发文件操作。 */
export async function listFreshByDirectory(config, nowTime, persistence, signal) {
  if (persistence !== undefined && typeof persistence.stat !== 'function') return undefined
  if (isAborted(signal)) return undefined
  const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), SESSIONS_DIR)
  const rootResult = await retryIO(() => readdir(root, { withFileTypes: true }), signal)
  if (rootResult.cancelled) return undefined
  if (rootResult.error !== undefined) {
    const error = rootResult.error
    if (error?.code === 'ENOENT') return { items: [], partial: false }
    return undefined
  }
  const workspaces = rootResult.value
  if (isAborted(signal)) return undefined
  const cutoff = nowTime - config.freshMs
  const workspaceEntries = workspaces.filter((workspace) => workspace.isDirectory())
  const candidates = []
  let partial = false
  // 与产物层共用并发上限:工作区数量随打开过的项目线性增长,串行 readdir 会拖慢冷启动发现
  const listed = await mapBounded(workspaceEntries, (workspace) => readWorkspaceEntries(root, workspace, signal), signal)
  if (listed === undefined) return undefined
  for (const scanned of listed) {
    partial ||= scanned.partial
    candidates.push(...scanned.entries)
  }
  const scanned = await mapBounded(candidates, async (candidate) => {
    const artifact = await findArtifact(join(candidate.workspacePath, candidate.id), signal)
    if (artifact === undefined || isAborted(signal)) return undefined
    if (artifact.partial) return { partial: true }
    const result = await retryIO(() => stat(artifact.path), signal)
    if (result.cancelled) return undefined
    if (result.error) return result.error?.code === 'ENOENT' ? undefined : { partial: true }
    const info = result.value
    if (isAborted(signal) || info.mtimeMs < cutoff) return undefined
    return { item: { id: candidate.id, path: artifact.path, mtimeMs: info.mtimeMs, sizeBytes: info.size }, partial: false }
  }, signal)
  if (scanned === undefined) return undefined
  const items = []
  for (const result of scanned) {
    if (result === undefined) continue
    partial ||= result.partial
    if (result.item !== undefined) items.push(result.item)
  }
  return { items, partial }
}

function isMissingSession(error) {
  return error?.code === 'ENOENT' || error?.name === 'SessionNotFoundError' ||
    /not found|no such session/i.test(error instanceof Error ? error.message : '')
}

async function resolveCandidateId(persistence, directoryName, signal, cachedHeaders) {
  if (isAborted(signal)) return undefined
  const cachedHeader = cachedHeaders?.get(directoryName)
  if (cachedHeader !== undefined) return { id: directoryName, snapshot: { header: cachedHeader } }
  if (persistence === undefined || typeof persistence.stat !== 'function') return undefined
  const guessed = `session-${directoryName}`
  const first = await retryIO(() => persistence.stat?.(directoryName, { signal }), signal)
  if (first.cancelled) return undefined
  const snapshot = first.value
  if (first.error !== undefined && !isMissingSession(first.error)) return { failed: true }
  if (isAborted(signal)) return undefined
  if (snapshot?.header !== undefined &&
      (snapshot.header.id === undefined || snapshot.header.id === directoryName)) {
    return { id: directoryName, snapshot }
  }
  const second = await retryIO(() => persistence.stat?.(guessed, { signal }), signal)
  if (second.cancelled) return undefined
  if (second.error !== undefined) return isMissingSession(second.error) ? undefined : { failed: true }
  const retried = second.value
  if (isAborted(signal)) return undefined
  if (retried?.header?.id === guessed) return { id: guessed, snapshot: retried }
  return undefined
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compareCandidateWork(left, right, mode) {
  const leftValue = finiteNonNegative(left[mode])
  const rightValue = finiteNonNegative(right[mode])
  if (leftValue !== undefined && rightValue !== undefined && leftValue !== rightValue) return leftValue - rightValue
  if (leftValue !== undefined && rightValue === undefined) return -1
  if (leftValue === undefined && rightValue !== undefined) return 1
  return (right.mtimeMs ?? 0) - (left.mtimeMs ?? 0) || String(left.id).localeCompare(String(right.id))
}

function normalizeCandidate({ id, presetId, mtimeMs, eventCount, sizeBytes, priority = 2 }) {
  return {
    id,
    presetId,
    mtimeMs,
    priority,
    ...(eventCount === undefined ? {} : { eventCount }),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  }
}

function candidatePriority(ctx, header) {
  let sessionData
  try { sessionData = ctx.get('sessionData') } catch { return 2 }
  if (typeof sessionData?.getStatesFromCache !== 'function') return 2
  try {
    const cached = sessionData.getStatesFromCache(header, ['inbox', 'sessionAutoResumeTurn', 'turnBoundary'])
    const states = cached?.states
    // 未开步的已领取消息只在投影状态中保留，不在 wire 队列里。仅用于排序，不据此投递。
    const { queues, claim } = states?.inbox ?? {}
    const inputs = [queues?.['next-turn'], queues?.['next-step'], claim?.pending, claim?.interrupted]
    if (inputs.some((list) => Array.isArray(list) && list.some((message) => message?.source?.kind === 'user'))) return 0
    const latestTurn = states?.sessionAutoResumeTurn?.latestTurn
    const openTurnStartSeq = states?.turnBoundary?.openTurnStartSeq
    const hasOpenBoundary = Number.isSafeInteger(openTurnStartSeq) && openTurnStartSeq >= 0
    return latestTurn === 'open' || latestTurn === 'interrupted' || hasOpenBoundary ? 1 : 2
  } catch {
    return 2
  }
}

function sortCandidates(items) {
  const hasAllEventCounts = items.every((item) => finiteNonNegative(item.eventCount) !== undefined)
  const hasAllSizes = items.every((item) => finiteNonNegative(item.sizeBytes) !== undefined)
  const mode = hasAllEventCounts ? 'eventCount' : hasAllSizes ? 'sizeBytes' : undefined
  items.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority
    if (mode !== undefined) return compareCandidateWork(left, right, mode)
    const leftGroup = finiteNonNegative(left.eventCount) !== undefined ? 0 :
      finiteNonNegative(left.sizeBytes) !== undefined ? 1 : 2
    const rightGroup = finiteNonNegative(right.eventCount) !== undefined ? 0 :
      finiteNonNegative(right.sizeBytes) !== undefined ? 1 : 2
    return leftGroup - rightGroup || compareCandidateWork(left, right, leftGroup === 0 ? 'eventCount' : 'sizeBytes')
  })
}

function readWorkspaceSessionHeaders(ctx) {
  let registry
  try { registry = ctx.get('workspaceRegistry') } catch { return undefined }
  if (typeof registry?.list !== 'function') return undefined
  try {
    const index = new Map()
    for (const workspace of registry.list() ?? []) {
      const headers = workspace?.getSessionHeaders?.()
      if (!Array.isArray(headers)) continue
      for (const header of headers) {
        if (typeof header?.id === 'string' && header.id !== '') index.set(header.id, header)
      }
    }
    return index
  } catch {
    return undefined
  }
}

async function statArtifact(path, signal) {
  if (typeof path !== 'string' || path === '') return undefined
  const { value } = await retryIO(() => stat(path), signal)
  return value?.isFile() && Number.isFinite(value.mtimeMs) ? value : undefined
}

/** 按目录新鲜度筛选头部,仅查询少量候选且限制 stat 并发。 */
export async function listFreshSessions(ctx, config, nowTime, scanDirectory = listFreshByDirectory, signal, trace = () => {}) {
  if (isAborted(signal)) return undefined
  const persistence = ctx.get('sessionPersistence')
  const byDirectory = await scanDirectory(config, nowTime, persistence, signal)
  if (isAborted(signal)) return undefined
  if (byDirectory !== undefined) {
    // 工作区头部索引参与候选身份(id 与 presetId 取自头部)与子会话甄别,命中即跳过 stat;
    // sessionData 投影缓存只参与排序,不据此投递
    const cachedHeaders = readWorkspaceSessionHeaders(ctx)
    if (persistence === undefined && (!cachedHeaders?.size || byDirectory.items.some(({ id }) => !cachedHeaders.has(id)))) {
      return undefined
    }
    try { trace(`目录扫出 ${byDirectory.items.length} 个近期会话`) } catch {}
    let statFailed = false
    const resolved = await mapBounded(byDirectory.items, async (item) => {
      const candidate = await resolveCandidateId(persistence, item.id, signal, cachedHeaders)
      if (candidate?.failed === true) {
        statFailed = true
        try { trace(`读取会话头失败 ${item.id}`) } catch {}
        return undefined
      }
      const header = candidate?.snapshot?.header
      if (header === undefined || isDerivedSessionHeader(header)) return undefined
      const eventCount = finiteNonNegative(candidate.snapshot?.eventCount)
      const sizeBytes = finiteNonNegative(candidate.snapshot?.sizeBytes) ?? finiteNonNegative(item.sizeBytes)
      return normalizeCandidate({
        id: candidate.id,
        presetId: header.agentPreset,
        mtimeMs: item.mtimeMs,
        eventCount,
        sizeBytes,
        priority: candidatePriority(ctx, header),
      })
    }, signal)
    if (resolved === undefined) return undefined
    const items = resolved.filter((item) => item !== undefined)
    sortCandidates(items)
    return { items, source: byDirectory.partial || statFailed ? 'partial' : 'directory' }
  }

  if (persistence === undefined || typeof persistence.list !== 'function') return undefined
  const listed = await retryIO(() => persistence.list({ signal }), signal)
  if (listed.cancelled || listed.error !== undefined) return undefined
  const snapshots = listed.value
  if (isAborted(signal) || !Array.isArray(snapshots)) return undefined
  try { trace(`持久层快照 ${snapshots.length} 个`) } catch {}
  const cutoff = nowTime - config.freshMs
  let unknownTimes = 0
  const fresh = await mapBounded(snapshots, async (snapshot) => {
    const header = snapshot?.header
    if (typeof header?.id !== 'string' || header.id === '' || isDerivedSessionHeader(header)) return undefined
    let info = await statArtifact(snapshot.location?.path, signal)
    if (info === undefined && typeof persistence.stat === 'function') {
      // 列举和读取之间产物可能换代或刚落盘，只复查同一会话。
      const refreshed = (await retryIO(() => persistence.stat(header.id, { signal }), signal)).value
      if (refreshed?.header?.id === header.id) {
        if (isDerivedSessionHeader(refreshed.header)) return undefined
        info = await statArtifact(refreshed.location?.path, signal)
      }
    }
    if (isAborted(signal)) return undefined
    if (info === undefined) {
      // 创建时间不代表最后活动。由扫描队列在归档检查后按尾态判窗，不另做一次冷读。
      unknownTimes += 1
      if (typeof ctx.get('sessionQuery')?.observeSession !== 'function') return undefined
    } else if (info.mtimeMs < cutoff) return undefined
    return normalizeCandidate({
      id: header.id,
      presetId: header.agentPreset,
      mtimeMs: info?.mtimeMs,
      eventCount: finiteNonNegative(snapshot.eventCount),
      sizeBytes: info?.size ?? finiteNonNegative(snapshot.sizeBytes),
      priority: candidatePriority(ctx, header),
    })
  }, signal)
  if (fresh === undefined) return undefined
  if (unknownTimes) {
    try { trace(`持久层无法确认产物时间 ${unknownTimes} 个`) } catch {}
  }
  const items = fresh.filter((item) => item !== undefined)
  sortCandidates(items)
  return { items, source: unknownTimes ? 'partial' : 'persistence' }
}
