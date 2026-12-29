// 用量统计数据路由:exact 端点共用守卫/校验/信封管线,粒度由路径分派。
// 跨源与 content-type 由共享 withRouteGate 统一把关(大小写不敏感同源、媒体类型按
// essence 精确比较),pricing / budget / cycle / features 四个端点放宽方法策略(GET 读 /
// POST 写),POST 同样要求 JSON。
// 协议契约以本文件实现与 test/routes.test.mjs 为准:成功 {ok:true,value},
// UsageError 回其 status 与 message(code 恒 usage_api_error),未匹配 not_found,
// 其余一切 500 固定文案不回显内部文本;网关拒绝回共享 {error} 信封。

import { z } from 'zod'

import { withRouteGate } from './route-gate.mjs'
import { MAX_SLOTS, SYNTHETIC_WORKSPACE_MIN_SESSIONS, aggregateRange, attachCosts, bucketWallMs, lastHourOfDay } from './query.js'
import { CYCLE_DEFAULT, cycleWindowOf } from './cycle.js'
import { buildBudgetStatus, buildSummary } from './summary.js'
import { pricingRulesSchema } from './pricing-store.js'
import { FEATURE_KEYS, normalizeFeatures } from './features.js'
import {
  GRANULARITY_DAILY,
  GRANULARITY_HOURLY,
  GRANULARITY_MINUTE,
  HOUR_RETENTION_DAYS,
  WORKSPACE_UNKNOWN,
  MINUTE_BUCKET_SPAN_MINUTES,
  clampMinuteRetentionDays,
  dayKey,
  hourKey,
  minuteKey,
  SUBAGENT_INDEX_VERSION,
} from './store.js'
import { isSyntheticWorkspaceId, syntheticWorkspacePath, syntheticWorkspaceTitle } from './workspace-id.js'
import { isDerivedSessionHeader } from './session-kind.js'
import { modelHoursOf } from './session-models.js'

const ROUTE_PREFIX = '/api/usage-dash'
const MS_PER_DAY = 24 * 60 * 60 * 1000
const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_MINUTE = 60 * 1000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
export const MAX_RANGE_SPAN_DAYS = 720
// 跨度硬上限按粒度:H 与小时保留期同源;M 取 MAX_SLOTS 可枚举上限(13 天,
// 保留期外查询仍由 coveredFrom/coveredTo 标注,不因配置调小而拒绝)。
// 按桶键数校验,不物化桶序列,超限即 400(单请求不可拖垮宿主堆)
const MINUTE_SLOTS_PER_DAY = HOURS_PER_DAY * (MINUTES_PER_HOUR / MINUTE_BUCKET_SPAN_MINUTES)
export const MAX_HOUR_SPAN_DAYS = HOUR_RETENTION_DAYS
export const MAX_MINUTE_SPAN_DAYS = Math.floor(MAX_SLOTS / MINUTE_SLOTS_PER_DAY)
// 桶串闭区间含两端桶:N 天跨度 = N*24 小时差 + 端点槽
export const MAX_HOUR_SLOTS = MAX_HOUR_SPAN_DAYS * HOURS_PER_DAY + 1
const MAX_MINUTE_SLOTS = MAX_MINUTE_SPAN_DAYS * MINUTE_SLOTS_PER_DAY
const MAX_JSON_BODY_BYTES = 64 * 1024

const HTTP_STATUS_OK = 200
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_UNAVAILABLE = 503
const HTTP_STATUS_INTERNAL_ERROR = 500

const ERROR_PREFIX = 'usage stats: '
const MESSAGE_BACKFILL_RUNNING = `${ERROR_PREFIX}backfill already running`
const MESSAGE_BACKUP_UNAVAILABLE = `${ERROR_PREFIX}backup snapshot unavailable`
const MESSAGE_FULL_RESCAN_REQUIRED = `${ERROR_PREFIX}full rescan required`
const MESSAGE_METHOD_NOT_ALLOWED = `${ERROR_PREFIX}method not allowed`
const MESSAGE_RANGE_REQUIRED = `${ERROR_PREFIX}from and to are required`
const MESSAGE_INVALID_PRICING = `${ERROR_PREFIX}invalid pricing rules`
const MESSAGE_INVALID_FEATURES = `${ERROR_PREFIX}invalid feature switches`
const MESSAGE_FEATURES_UNAVAILABLE = `${ERROR_PREFIX}feature switches unavailable`
const MESSAGE_INVALID_CYCLE = `${ERROR_PREFIX}invalid billing cycle`
const MESSAGE_CYCLE_UNAVAILABLE = `${ERROR_PREFIX}billing cycle unavailable`
const MESSAGE_PRICING_UNAVAILABLE = `${ERROR_PREFIX}pricing unavailable`
const MESSAGE_BUDGET_UNAVAILABLE = `${ERROR_PREFIX}budget settings unavailable`
const MESSAGE_INVALID_BUDGET = `${ERROR_PREFIX}invalid budget settings`
const MESSAGE_INVALID_JSON = 'invalid json body'
const MESSAGE_INTERNAL_ERROR = 'internal error'
const MESSAGE_SESSION_REQUIRED = `${ERROR_PREFIX}sessionId is required`
const MESSAGE_SESSION_NOT_FOUND = `${ERROR_PREFIX}session not found`
const MESSAGE_SESSION_FORBIDDEN = `${ERROR_PREFIX}session out of lineage`
const MESSAGE_DETAIL_UNAVAILABLE = `${ERROR_PREFIX}session detail unavailable`

const CODE_USAGE_API_ERROR = 'usage_api_error'
const CODE_NOT_FOUND = 'not_found'
const CODE_SESSION_REQUIRED = 'usage_session_required'
const CODE_SESSION_NOT_FOUND = 'usage_session_not_found'
const CODE_SESSION_FORBIDDEN = 'usage_session_forbidden'
const CODE_DETAIL_UNAVAILABLE = 'usage_detail_unavailable'

const MAX_SESSION_ID_LENGTH = 512
const MAX_LINEAGE_DEPTH = 64
const PROJECTION_KEY_MODEL_USAGE = 'usageDashModelUsage'
const PROJECTION_KEY_RECENT_REQUESTS = 'usageDashRecentRequests'

const METHOD_GET = 'GET'
const METHOD_POST = 'POST'
const QUERY_SEPARATOR = /[?#]/
const EMPTY_BUCKET = ''

// 开关全量提交:缺键即视为非法,避免半套开关被当成"其余关闭"静默落盘
const featuresSchema = z.object(
  Object.fromEntries(FEATURE_KEYS.map((key) => [key, z.boolean()])),
).strict()

class UsageError extends Error {
  constructor(status, message, code = CODE_USAGE_API_ERROR) {
    super(message)
    this.status = status
    this.code = code
  }
}

const usageError = (status, message, code) => new UsageError(status, message, code)

function writeJson(res, value, status = HTTP_STATUS_OK) {
  res.statusCode = status
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function writeError(ctx, res, err) {
  if (err instanceof UsageError) {
    writeJson(res, { ok: false, error: { code: err.code, message: err.message } }, err.status)
    return
  }
  ctx.logger?.warn?.(`usage-dash: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  writeJson(res, { ok: false, error: { code: CODE_USAGE_API_ERROR, message: MESSAGE_INTERNAL_ERROR } }, HTTP_STATUS_INTERNAL_ERROR)
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
    if (total > maxBytes) throw usageError(HTTP_STATUS_PAYLOAD_TOO_LARGE, `request body exceeds ${maxBytes} bytes`)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return undefined
  const text = Buffer
    .concat(chunks.map((chunk) => (typeof chunk === 'string' ? Buffer.from(chunk) : chunk)))
    .toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_JSON)
  }
}

// 同源与 content-type 由共享 withRouteGate 负责(大小写不敏感、媒体类型精确比较),
// 本文件只保留各端点的方法策略:标准端点 POST-only,pricing GET 读 POST 写
function rejectWrongMethod(req) {
  if ((req.method ?? METHOD_GET) !== METHOD_POST) {
    throw usageError(HTTP_STATUS_METHOD_NOT_ALLOWED, MESSAGE_METHOD_NOT_ALLOWED)
  }
}

// 读写端点放宽:GET 读 POST 写均放行,其余方法照拒
function rejectWritableMethod(req) {
  const method = req.method ?? METHOD_GET
  if (method !== METHOD_GET && method !== METHOD_POST) {
    throw usageError(HTTP_STATUS_METHOD_NOT_ALLOWED, MESSAGE_METHOD_NOT_ALLOWED)
  }
}

// 只读端点(摘要、哨兵):参数在查询串,GET-only
function rejectReadMethod(req) {
  if ((req.method ?? METHOD_GET) !== METHOD_GET) {
    throw usageError(HTTP_STATUS_METHOD_NOT_ALLOWED, MESSAGE_METHOD_NOT_ALLOWED)
  }
}

function requireBucketRange(body, granularity, keyLabel) {
  const from = body?.from
  const to = body?.to
  if (typeof from !== 'string' || typeof to !== 'string') {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_RANGE_REQUIRED)
  }
  const first = bucketWallMs(from, granularity), last = bucketWallMs(to, granularity)
  if (!Number.isFinite(first) || !Number.isFinite(last)) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, `${ERROR_PREFIX}invalid ${keyLabel}`)
  }
  if (last < first) throw usageError(HTTP_STATUS_BAD_REQUEST, `${ERROR_PREFIX}to must not precede from`)
  return { from, to, first, last }
}

// 桶键数上界:按步长算术求键数,不枚举桶串;超限在聚合前拒绝
function requireSlotCount(first, last, stepMs, maxSlots, maxDays) {
  const slots = (last - first) / stepMs + 1
  if (slots > maxSlots) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, `${ERROR_PREFIX}span exceeds ${maxDays} days`)
  }
}

// 会话索引窗口策略:天/小时视图按同粒度行取并集;分钟视图没有会话行,
// 把窗口截到覆盖小时按小时行近似(边界最多外扩一小时)
const HOUR_KEY_WIDTH = 'YYYY-MM-DDTHH'.length
const readRows = (store, g, from, to, workspaceId) =>
  workspaceId ? store.rangeRows(g, from, to, workspaceId) : store.rangeRows(g, from, to)
const readSessionRows = (store, g, from, to, workspaceId) =>
  workspaceId ? store.sessionRangeRows(g, from, to, workspaceId) : store.sessionRangeRows(g, from, to)
const SESSION_WINDOW_QUERIES = {
  [GRANULARITY_DAILY]: (store, from, to, workspaceId) => readSessionRows(store, GRANULARITY_DAILY, from, to, workspaceId),
  [GRANULARITY_HOURLY]: (store, from, to, workspaceId) => readSessionRows(store, GRANULARITY_HOURLY, from, to, workspaceId),
  [GRANULARITY_MINUTE]: (store, from, to, workspaceId) =>
    readSessionRows(store, GRANULARITY_HOURLY, from.slice(0, HOUR_KEY_WIDTH), to.slice(0, HOUR_KEY_WIDTH), workspaceId),
}

const workspaceOfBody = (body) =>
  typeof body?.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined

// 聚合 + 定价注入:pricing 激活才挂 cost/unpriced,缺省响应形状与现状一致;
// D 端点费用优先按同窗口 H 行折叠,H 行已过保留期的历史日回落到日桶行计价
async function aggregateWithPricing(deps, granularity, from, to, workspaceId) {
  const sessionRows = await SESSION_WINDOW_QUERIES[granularity](deps.store, from, to, workspaceId)
  const workspaceSessionCounts = await deps.store.sessionWorkspaceCounts?.()
  const rows = await readRows(deps.store, granularity, from, to, workspaceId)
  const nowMs = deps.now()
  let coveredFrom = from
  if (granularity === GRANULARITY_HOURLY) {
    const first = hourKey(nowMs - HOUR_RETENTION_DAYS * MS_PER_DAY)
    if (first > from) coveredFrom = first
  } else if (granularity === GRANULARITY_MINUTE) {
    const retention = clampMinuteRetentionDays(deps.retentionDays())
    const first = minuteKey(nowMs - retention * MS_PER_DAY)
    coveredFrom = retention === 0 ? EMPTY_BUCKET : first > from ? first : from
  }
  let value = aggregateRange(rows, granularity, from, to, sessionRows, workspaceSessionCounts, { nowMs, coveredFrom })
  if (granularity === GRANULARITY_MINUTE && coveredFrom !== from) {
    Object.assign(value, { coveredFrom, coveredTo: coveredFrom ? to : EMPTY_BUCKET })
  }
  const pricing = deps.pricing
  if (pricing?.active) {
    const costRows = granularity === GRANULARITY_DAILY
      ? await readRows(deps.store, GRANULARITY_HOURLY, from, lastHourOfDay(to), workspaceId)
      : rows
    const fallbackRows = granularity === GRANULARITY_DAILY ? rows : []
    value = attachCosts(value, costRows, granularity, pricing.rules(), fallbackRows)
  }
  return value
}

// 子会话索引补建完成前不展示子代理计数:未索引时读到的 0 不是真相
const subagentIndexedOf = (deps) => (deps.store.subagentIndexVersion?.() ?? 0) >= SUBAGENT_INDEX_VERSION

async function respondAggregate(deps, res, granularity, from, to, workspaceId) {
  const value = await aggregateWithPricing(deps, granularity, from, to, workspaceId)
  // 聚合响应对齐的宿主日历随值下发,客户端可据此校正范围时区
  writeJson(res, { ok: true, value: { ...value, subagentIndexed: subagentIndexedOf(deps), timeZone: deps.timeZone } })
}

const rangeHandler = (deps) => async (req, res) => {
  const body = await readJsonBody(req)
  const { from, to, first, last } = requireBucketRange(body, GRANULARITY_DAILY, 'day key')
  requireSlotCount(first, last, MS_PER_DAY, MAX_RANGE_SPAN_DAYS, MAX_RANGE_SPAN_DAYS)
  await respondAggregate(deps, res, GRANULARITY_DAILY, from, to, workspaceOfBody(body))
}

const hoursHandler = (deps) => async (req, res) => {
  const body = await readJsonBody(req)
  const { from, to, first, last } = requireBucketRange(body, GRANULARITY_HOURLY, 'hour key')
  requireSlotCount(first, last, MS_PER_HOUR, MAX_HOUR_SLOTS, MAX_HOUR_SPAN_DAYS)
  await respondAggregate(deps, res, GRANULARITY_HOURLY, from, to, workspaceOfBody(body))
}

// 分钟保留窗口(天)换算为起点桶串:起点晚于请求 from 即窗口外已清理,
// 标注实际可用范围;禁用(0)时恒无数据,covered 标注空串。
// retentionDays 经 clamp 归一(非法回落默认,超上限截断),与 store.pruneMinutes 同源
const minuteHandler = (deps) => async (req, res) => {
  const body = await readJsonBody(req)
  const { from, to, first, last } = requireBucketRange(body, GRANULARITY_MINUTE, 'minute key')
  const stepMs = MS_PER_MINUTE * MINUTE_BUCKET_SPAN_MINUTES
  if (first % stepMs !== 0) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, `${ERROR_PREFIX}minute key must align to ${MINUTE_BUCKET_SPAN_MINUTES} minutes`)
  }
  requireSlotCount(first, last, stepMs, MAX_MINUTE_SLOTS, MAX_MINUTE_SPAN_DAYS)
  await respondAggregate(deps, res, GRANULARITY_MINUTE, from, to, workspaceOfBody(body))
}

// 定价域未就绪时区分不可用与正常空表。
const pricingHandler = (deps) => async (req, res) => {
  const pricing = deps.pricing
  if (!pricing?.active) throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_PRICING_UNAVAILABLE)
  if ((req.method ?? METHOD_GET) === METHOD_GET) {
    const value = pricing.invalid ? { revision: pricing.revision(), invalid: true } : { revision: pricing.revision(), rules: pricing.rules() }
    writeJson(res, { ok: true, value })
    return
  }
  const parsed = pricingRulesSchema.safeParse((await readJsonBody(req))?.rules)
  if (!parsed.success) throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_PRICING)
  const rules = await pricing.replace(parsed.data)
  writeJson(res, { ok: true, value: { revision: pricing.revision(), rules } })
}

const workspacesHandler = (deps) => async (req, res) => {
  const known = deps.workspaces?.() ?? []
  const knownIds = new Set(known.map((workspace) => workspace.id))
  const counts = await deps.store.sessionWorkspaceCounts?.() ?? new Map()
  const synthetic = [...counts]
    .filter(([id, count]) => isSyntheticWorkspaceId(id) && count > SYNTHETIC_WORKSPACE_MIN_SESSIONS && !knownIds.has(id))
    .map(([id, count]) => ({
      id,
      title: syntheticWorkspaceTitle(id),
      path: syntheticWorkspacePath(id),
      sessionCount: count,
      synthetic: true,
    }))
  const storedIds = await deps.store.workspaceIds?.() ?? []
  const deleted = storedIds
    .filter((id) => id !== WORKSPACE_UNKNOWN && !isSyntheticWorkspaceId(id) && !knownIds.has(id))
    .map((id) => ({ id, title: '', path: '', sessionCount: counts.get(id) ?? 0, deleted: true }))
  writeJson(res, { ok: true, value: { workspaces: [...known, ...synthetic, ...deleted] } })
}

const concurrencyHandler = (deps) => (_req, res) => {
  writeJson(res, { ok: true, value: deps.concurrency() })
}

const statusHandler = (deps) => async (req, res) => {
  await deps.store.readyPromise?.()
  const data = deps.store.dataStatus?.() ?? {}
  writeJson(res, {
    ok: true,
    value: {
      ...deps.collector.status(),
      backup: deps.store.backupInfo(),
      legacyRows: data.legacyRows ?? 0,
      needsRebuild: (data.legacyRows ?? 0) > 0,
      needsFullRescan: deps.store.orphanResetPending === true,
      // 老单文件库的迁移结论:迁移失败时面板行数是空的,不给出口就无从判断
      legacyMigration: data.legacyMigration,
      // 桶键按宿主本地日历聚合;面板必须用同一 IANA 时区生成 from/to,
      // 否则宿主 UTC、浏览器 +8 时日/小时/热力图日界整体平移
      timeZone: deps.timeZone,
    },
  })
}

// 扫描冲突谓词:409 只拒 boot 期扫描;reset 自身引发的重扫同样 running 为真,
// 经 rebuilding 放行。reset 与 restore 互斥动作共用同一谓词,避免守卫口径漂移
const scanConflicts = (collector) => collector.running && !collector.rebuilding

const resetHandler = (deps) => async (req, res) => {
  if (scanConflicts(deps.collector)) {
    throw usageError(HTTP_STATUS_CONFLICT, MESSAGE_BACKFILL_RUNNING)
  }
  await deps.collector.resetAndRescan()
  writeJson(res, { ok: true, value: deps.collector.status() })
}

// 手动增量回扫:只补扫宿主尚未进游标的会话;游标丢失时不能增量(会重复计数),
// 必须由用户显式走强制全量重扫
const rescanHandler = (deps) => async (req, res) => {
  if (deps.collector.running || deps.collector.rebuilding) {
    throw usageError(HTTP_STATUS_CONFLICT, MESSAGE_BACKFILL_RUNNING)
  }
  if (deps.store.orphanResetPending === true) {
    throw usageError(HTTP_STATUS_CONFLICT, MESSAGE_FULL_RESCAN_REQUIRED)
  }
  await deps.collector.rescan()
  writeJson(res, { ok: true, value: deps.collector.status() })
}

// 回退到最近一次重建(或恢复)前的快照;扫描冲突判定与 reset 同源。
// 无快照时回退会把全表与游标清空(等于静默清库),先按 backupInfo 拒绝
const restoreHandler = (deps) => async (req, res) => {
  if (scanConflicts(deps.collector)) {
    throw usageError(HTTP_STATUS_CONFLICT, MESSAGE_BACKFILL_RUNNING)
  }
  if (deps.store.backupInfo().available !== true) {
    throw usageError(HTTP_STATUS_CONFLICT, MESSAGE_BACKUP_UNAVAILABLE)
  }
  const result = await deps.store.restoreFromBackup()
  writeJson(res, { ok: true, value: result })
}

const STANDARD_GUARDS = [rejectWrongMethod]
const WRITABLE_GUARDS = [rejectWritableMethod]
const READ_GUARDS = [rejectReadMethod]

// —— 按需会话明细:完整最近请求行与模型小时桶不进常驻 wire ——

function requireSessionParam(raw, label = 'sessionId') {
  if (typeof raw !== 'string') throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_SESSION_REQUIRED, CODE_SESSION_REQUIRED)
  const value = raw.trim()
  if (value === '' || value.length > MAX_SESSION_ID_LENGTH) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_SESSION_REQUIRED, CODE_SESSION_REQUIRED)
  }
  return value
}

async function readSessionHeader(deps, sessionId, signal) {
  if (typeof deps.sessionHeaderOf !== 'function') {
    throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_DETAIL_UNAVAILABLE, CODE_DETAIL_UNAVAILABLE)
  }
  return deps.sessionHeaderOf(sessionId, signal)
}

// 目标会话须存在;跨会话读取只允许当前会话的派生子代理后代(origin/parentSession 口径)
async function requireSessionOwnership(deps, targetId, rootId, signal) {
  const targetHeader = await readSessionHeader(deps, targetId, signal)
  if (!targetHeader) throw usageError(HTTP_STATUS_NOT_FOUND, MESSAGE_SESSION_NOT_FOUND, CODE_SESSION_NOT_FOUND)
  if (targetId === rootId) return targetHeader
  const rootHeader = await readSessionHeader(deps, rootId, signal)
  if (!rootHeader) throw usageError(HTTP_STATUS_NOT_FOUND, MESSAGE_SESSION_NOT_FOUND, CODE_SESSION_NOT_FOUND)
  let currentId = targetId
  let currentHeader = targetHeader
  const visited = new Set([targetId])
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    if (currentId === rootId) return targetHeader
    if (!isDerivedSessionHeader(currentHeader)) {
      throw usageError(HTTP_STATUS_FORBIDDEN, MESSAGE_SESSION_FORBIDDEN, CODE_SESSION_FORBIDDEN)
    }
    const parentId = typeof currentHeader.parentSession === 'string' ? currentHeader.parentSession.trim() : ''
    if (parentId === '' || visited.has(parentId)) {
      throw usageError(HTTP_STATUS_FORBIDDEN, MESSAGE_SESSION_FORBIDDEN, CODE_SESSION_FORBIDDEN)
    }
    visited.add(parentId)
    const parentHeader = await readSessionHeader(deps, parentId, signal)
    if (!parentHeader || parentHeader.id !== parentId) {
      throw usageError(HTTP_STATUS_FORBIDDEN, MESSAGE_SESSION_FORBIDDEN, CODE_SESSION_FORBIDDEN)
    }
    currentId = parentId
    currentHeader = parentHeader
  }
  throw usageError(HTTP_STATUS_FORBIDDEN, MESSAGE_SESSION_FORBIDDEN, CODE_SESSION_FORBIDDEN)
}

async function readProjectionState(deps, key, sessionId, signal) {
  if (typeof deps.projectionDetail !== 'function') {
    throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_DETAIL_UNAVAILABLE, CODE_DETAIL_UNAVAILABLE)
  }
  try {
    return await deps.projectionDetail(key, sessionId, signal)
  } catch (error) {
    const code = error?.code
    if (code === 'usage_projection_disabled' || code === 'usage_projection_unavailable'
      || code === 'SESSION_QUERY_PERSISTENCE_FAILED' || code === 'SESSION_QUERY_ABORTED') {
      throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_DETAIL_UNAVAILABLE, CODE_DETAIL_UNAVAILABLE)
    }
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
      throw usageError(HTTP_STATUS_NOT_FOUND, MESSAGE_SESSION_NOT_FOUND, CODE_SESSION_NOT_FOUND)
    }
    throw error
  }
}

const sessionDetailHandler = (deps, { key, map, requireRoot }) => async (req, res) => {
  const params = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams
  const sessionId = requireSessionParam(params.get('sessionId'))
  const rawRoot = params.get('rootSessionId')
  if (requireRoot && (rawRoot === null || rawRoot.trim() === '')) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_SESSION_REQUIRED, CODE_SESSION_REQUIRED)
  }
  const rootId = rawRoot === null || rawRoot.trim() === ''
    ? sessionId
    : requireSessionParam(rawRoot, 'rootSessionId')
  const signal = req.signal
  await requireSessionOwnership(deps, sessionId, rootId, signal)
  const state = await readProjectionState(deps, key, sessionId, signal)
  writeJson(res, { ok: true, value: map(state) })
}

const sessionRecentHandler = (deps) => sessionDetailHandler(deps, {
  key: PROJECTION_KEY_RECENT_REQUESTS,
  requireRoot: false,
  map: (state) => ({
    open: state?.open ?? null,
    rows: Array.isArray(state?.rows) ? state.rows : [],
  }),
})

const sessionModelsHandler = (deps) => sessionDetailHandler(deps, {
  key: PROJECTION_KEY_MODEL_USAGE,
  requireRoot: true,
  map: (state) => ({ hours: modelHoursOf({ hours: state?.hours ?? {} }) }),
})

// —— 成本控制端点:摘要、预算(读 + 写)、异常哨兵 ——

const INACTIVE_BUDGET = {
  active: false,
  config: () => null,
  replace: async () => {
    throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_BUDGET_UNAVAILABLE)
  },
}

const INACTIVE_FEATURES = {
  active: false,
  current: () => normalizeFeatures({}),
  replace: async () => {
    throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_FEATURES_UNAVAILABLE)
  },
}

const INACTIVE_CYCLE = {
  active: false,
  config: () => ({ ...CYCLE_DEFAULT }),
  replace: async () => {
    throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_CYCLE_UNAVAILABLE)
  },
}

const summaryHandler = (deps) => async (req, res) => {
  const summary = await buildSummary(deps)
  writeJson(res, { ok: true, value: { ...summary, concurrency: deps.concurrency?.() } })
}

// 模块开关:GET 回当前开关与可用性,POST 整体替换(客户端提交全量键)
const featuresHandler = (deps) => async (req, res) => {
  const features = deps.features ?? INACTIVE_FEATURES
  if ((req.method ?? METHOD_GET) === METHOD_GET) {
    writeJson(res, { ok: true, value: { active: features.active === true, features: features.current?.() ?? null } })
    return
  }
  if (features.active !== true) throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_FEATURES_UNAVAILABLE)
  const parsed = featuresSchema.safeParse((await readJsonBody(req))?.features)
  if (!parsed.success) throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_FEATURES)
  const beforeSentinel = features.current?.()?.sentinel === true
  const saved = await features.replace(parsed.data)
  // 重算条件取并集:请求意图变了(充分条件,不依赖回读时序)或结论与实际开关不一致(兜住交错写入)。
  const want = features.current?.()?.sentinel === true
  if (beforeSentinel !== (parsed.data.sentinel === true) || (deps.sentinel?.status?.()?.config?.enabled === true) !== want) {
    await deps.sentinel?.refresh?.()
  }
  writeJson(res, { ok: true, value: { active: features.active === true, features: saved } })
}

const budgetHandler = (deps) => async (req, res) => {
  const budget = deps.budget ?? INACTIVE_BUDGET
  if ((req.method ?? METHOD_GET) === METHOD_GET) {
    writeJson(res, {
      ok: true,
      value: {
        active: budget.active === true,
        config: budget.config(),
        status: await buildBudgetStatus(deps),
        // 熔断态来自进程内拦截器,不落存储:读数缓存与阻断时刻只有 Guard 知道
        guard: deps.guard?.() ?? null,
      },
    })
    return
  }
  if (budget.active !== true) throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_BUDGET_UNAVAILABLE)
  const body = await readJsonBody(req)
  // 缺 budget 键时不能当成「清空」:会把整节预算重置成默认值
  if (body === null || typeof body !== 'object' || !('budget' in body)) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_BUDGET)
  }
  // budget 为 null 表示清空,其余非对象或数组一律拒绝
  if (body.budget !== null && (typeof body.budget !== 'object' || Array.isArray(body.budget))) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_BUDGET)
  }
  const config = await budget.replace(body.budget)
  writeJson(res, { ok: true, value: { config } })
}

const sentinelHandler = (deps) => async (req, res) => {
  writeJson(res, { ok: true, value: deps.sentinel?.status?.() ?? { events: [], baseline: null } })
}

const sentinelAckHandler = (deps) => async (req, res) => {
  const ids = (await readJsonBody(req))?.ids ?? []
  writeJson(res, { ok: true, value: deps.sentinel?.ack?.(ids) ?? { acked: 0 } })
}

// 计费周期:GET 回当前窗口与配置,POST 整体替换(套餐口径由用户填)
const cycleHandler = (deps) => async (req, res) => {
  const cycle = deps.cycle ?? INACTIVE_CYCLE
  if ((req.method ?? METHOD_GET) === METHOD_GET) {
    const config = cycle.config()
    const nowMs = deps.now()
    writeJson(res, {
      ok: true,
      value: { active: cycle.active === true, config, window: cycleWindowOf(config, nowMs, deps.timeZone) },
    })
    return
  }
  if (cycle.active !== true) throw usageError(HTTP_STATUS_UNAVAILABLE, MESSAGE_CYCLE_UNAVAILABLE)
  const body = await readJsonBody(req)
  // 缺 cycle 键时不能当成「重置」:会把用户填的套餐口径清掉
  if (body === null || typeof body !== 'object' || !('cycle' in body)) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_CYCLE)
  }
  if (body.cycle !== null && (typeof body.cycle !== 'object' || Array.isArray(body.cycle))) {
    throw usageError(HTTP_STATUS_BAD_REQUEST, MESSAGE_INVALID_CYCLE)
  }
  const config = await cycle.replace(body.cycle)
  writeJson(res, { ok: true, value: { config, window: cycleWindowOf(config, deps.now(), deps.timeZone) } })
}

const COST_ENDPOINTS = [
  { path: `${ROUTE_PREFIX}/summary`, mount: summaryHandler, guards: READ_GUARDS },
  { path: `${ROUTE_PREFIX}/budget`, mount: budgetHandler, guards: WRITABLE_GUARDS },
  { path: `${ROUTE_PREFIX}/cycle`, mount: cycleHandler, guards: WRITABLE_GUARDS },
  { path: `${ROUTE_PREFIX}/sentinel`, mount: sentinelHandler, guards: READ_GUARDS },
  { path: `${ROUTE_PREFIX}/sentinel/ack`, mount: sentinelAckHandler },
  { path: `${ROUTE_PREFIX}/features`, mount: featuresHandler, guards: WRITABLE_GUARDS },
]

const ENDPOINTS = [
  { path: `${ROUTE_PREFIX}/range`, mount: rangeHandler },
  { path: `${ROUTE_PREFIX}/hours`, mount: hoursHandler },
  { path: `${ROUTE_PREFIX}/minutes`, mount: minuteHandler },
  { path: `${ROUTE_PREFIX}/workspaces`, mount: workspacesHandler, guards: READ_GUARDS },
  { path: `${ROUTE_PREFIX}/status`, mount: statusHandler },
  { path: `${ROUTE_PREFIX}/concurrency`, mount: concurrencyHandler, guards: READ_GUARDS },
  { path: `${ROUTE_PREFIX}/rescan`, mount: rescanHandler },
  { path: `${ROUTE_PREFIX}/reset`, mount: resetHandler },
  { path: `${ROUTE_PREFIX}/restore`, mount: restoreHandler },
  { path: `${ROUTE_PREFIX}/pricing`, mount: pricingHandler, guards: WRITABLE_GUARDS },
  { path: `${ROUTE_PREFIX}/session-recent`, mount: sessionRecentHandler, guards: READ_GUARDS },
  { path: `${ROUTE_PREFIX}/session-models`, mount: sessionModelsHandler, guards: READ_GUARDS },
  ...COST_ENDPOINTS,
]

const routePathOf = (req) => (req.url ?? '').split(QUERY_SEPARATOR, 1)[0]

export const HOST_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

export function registerUsageRoutes(
  ctx,
  { store, collector, retentionDays, now = Date.now, pricing, budget, cycle, sentinel, features, guard, concurrency, workspaces, projectionDetail, sessionHeaderOf, timeZone = HOST_TIME_ZONE },
) {
  const deps = {
    store, collector, retentionDays, now, pricing, budget, cycle, sentinel, features, guard, concurrency, workspaces,
    projectionDetail, sessionHeaderOf, timeZone,
    // 摘要与预算只需要配置只读面,门面对象留给 /cycle 自己用(isActive/replace)
    cycleConfig: () => cycle?.config?.() ?? CYCLE_DEFAULT,
  }
  const handlers = new Map(ENDPOINTS.map((endpoint) => [endpoint.path, {
    handler: endpoint.mount(deps),
    guards: endpoint.guards ?? STANDARD_GUARDS,
  }]))
  // exact 注册下宿主只会命中自有路径,此处仍按路径精确等值分派,未匹配即 404
  const dispatch = async (req, res) => {
    try {
      // 定价域在 apply 之后才打开完成:首请求先等就绪,免把已配规则当未定价
      await pricing?.ready?.()
      const path = routePathOf(req)
      const matched = handlers.get(path)
      if (!matched) throw usageError(HTTP_STATUS_NOT_FOUND, `unknown endpoint ${path}`, CODE_NOT_FOUND)
      for (const guard of matched.guards) guard(req)
      await matched.handler(req, res)
    } catch (err) {
      writeError(ctx, res, err)
    }
  }
  const disposers = ENDPOINTS.map(({ path }) =>
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path, handler: withRouteGate(ctx, dispatch) }),
      `usage-dash: route ${path}`,
    ))
  return () => disposers.forEach((dispose) => dispose?.())
}
