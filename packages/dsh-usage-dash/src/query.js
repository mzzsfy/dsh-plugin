import { MINUTE_BUCKET_SPAN_MINUTES, WORKSPACE_UNKNOWN, hourKey, minuteKey } from './store.js'
import { isSyntheticWorkspaceId } from './workspace-id.js'
import { costOf, matchPrice } from './pricing.js'

export const MAX_SLOTS = 2000

const PAD_WIDTH = 2
const PERCENT_SCALE = 100
const MS_PER_SECOND = 1000

const GRANULARITY_DAILY = 'D'
const GRANULARITY_HOURLY = 'H'
const GRANULARITY_MINUTE = 'M'

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const HOUR_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}$/
const MINUTE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/

// 桶键前缀宽度:D 段定位日桶,M 行截取父 H 桶
const DAY_KEY_WIDTH = 'YYYY-MM-DD'.length
const HOUR_KEY_WIDTH = 'YYYY-MM-DDTHH'.length

const pad = (value) => String(value).padStart(PAD_WIDTH, '0')
export const lastHourOfDay = (day) => `${day}T${pad(24 - 1)}`
const formatDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const formatHour = (date) => `${formatDate(date)}T${pad(date.getHours())}`
const formatMinute = (date) => `${formatHour(date)}:${pad(date.getMinutes())}`

const MS_PER_MINUTE = 60 * MS_PER_SECOND
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR

// pattern 锚定桶串外形,suffix 补全为本地时区可解析日期,format 回读校验分量合法性
const BUCKET_FORMS = {
  [GRANULARITY_DAILY]: { pattern: DAY_KEY_PATTERN, suffix: 'T00:00:00', format: formatDate, span: MS_PER_DAY },
  [GRANULARITY_HOURLY]: { pattern: HOUR_KEY_PATTERN, suffix: ':00:00', format: formatHour, span: MS_PER_HOUR, key: hourKey },
  [GRANULARITY_MINUTE]: { pattern: MINUTE_KEY_PATTERN, suffix: ':00', format: formatMinute, span: MINUTE_BUCKET_SPAN_MINUTES * MS_PER_MINUTE, key: minuteKey },
}

const parseBucketKey = (key, form) => {
  if (typeof key !== 'string' || !form.pattern.test(key)) return null
  const parsed = new Date(`${key}${form.suffix}`)
  return Number.isNaN(parsed.getTime()) || form.format(parsed) !== key ? null : parsed
}

// UTC 坐标只排本地日历键、校验跨度，不用它计算实际经过时间。
export function bucketWallMs(key, g) {
  const form = BUCKET_FORMS[g]
  if (typeof key !== 'string' || !form.pattern.test(key)) return NaN
  const wall = Date.parse(`${key}${form.suffix}Z`)
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, key.length) !== key) return NaN
  if (parseBucketKey(key, form)) return wall
  // 跳时可能只跳过桶的前半段，末分钟仍落在本桶才保留这个键。
  if (!form.key || wall % form.span !== 0) return NaN
  const last = new Date(wall + form.span - MS_PER_MINUTE).toISOString().slice(0, -1)
  return form.key(Date.parse(last)) === key ? wall : NaN
}

// 仅在时钟切换日按实际分钟归入存储桶；重复时段合并，整段不存在的桶不补零。
function transitionDaySpans(start, end, keyOf, nowMs) {
  const spans = new Map()
  for (let ts = start; ts < end; ts += MS_PER_MINUTE) {
    const key = keyOf(ts)
    const elapsed = Math.max(0, Math.min(MS_PER_MINUTE, nowMs - ts))
    spans.set(key, (spans.get(key) ?? 0) + elapsed)
  }
  return spans
}

function bucketSpans(g, from, to, nowMs) {
  const form = BUCKET_FORMS[g]
  const spans = new Map()
  const first = bucketWallMs(from, g), last = bucketWallMs(to, g)
  if (!Number.isFinite(first) || !Number.isFinite(last) || first > last || first % form.span !== 0) return spans
  for (let day = Math.floor(first / MS_PER_DAY) * MS_PER_DAY; day <= last; day += MS_PER_DAY) {
    const date = new Date(day)
    const start = new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()).getTime()
    const end = new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1).getTime()
    if (g === GRANULARITY_DAILY) {
      if (end > start) spans.set(date.toISOString().slice(0, DAY_KEY_WIDTH), Math.max(0, Math.min(nowMs, end) - start))
      continue
    }
    const special = end - start === MS_PER_DAY ? null : transitionDaySpans(start, end, form.key, nowMs)
    for (let wall = Math.max(first, day); wall <= last && wall < day + MS_PER_DAY; wall += form.span) {
      const key = new Date(wall).toISOString().slice(0, from.length)
      const elapsed = special ? special.get(key) : Math.max(0, Math.min(form.span, nowMs - (start + wall - day)))
      if (elapsed !== undefined) spans.set(key, elapsed)
    }
  }
  return spans
}

const enumerateBucketKeys = (g) => (from, to) => [...bucketSpans(g, from, to, Infinity).keys()]
export const daysInRange = enumerateBucketKeys(GRANULARITY_DAILY)
export const hourKeysInRange = enumerateBucketKeys(GRANULARITY_HOURLY)
export const minuteKeysInRange = enumerateBucketKeys(GRANULARITY_MINUTE)

const emptySlot = (day) => ({
  day,
  total: 0,
  byModel: {},
  byProvider: {},
  requests: 0,
  turns: 0,
  cacheHit: 0,
  cacheMiss: 0,
})

const addRowToSlot = (slot, row, tokens) => {
  slot.total += tokens
  slot.requests += row.requests
  slot.turns += row.turns
  slot.cacheHit += row.cacheReadTokens
  slot.cacheMiss += row.inputTokens + row.cacheWriteTokens
}

const percentOf = (part, total) => (total === 0 ? 0 : (part / total) * PERCENT_SCALE)

const rowTokens = (row) => row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens

// 无注册目录的分组合成门槛:主会话数必须严格大于它才单独展示;
// 不足门槛的合成行并回未知,不能因为分组而把总量拆丢。
export const SYNTHETIC_WORKSPACE_MIN_SESSIONS = 3

const sessionCountsOf = (sessionRows) => {
  // 合成目录门槛只按主会话数判定:子代理会话不单独建组,也不抬高门槛
  const counts = new Map()
  for (const row of sessionRows) {
    if (row === null || typeof row !== 'object' || !Array.isArray(row.sessions)) continue
    const workspaceId = typeof row.workspaceId === 'string' && row.workspaceId !== '' ? row.workspaceId : WORKSPACE_UNKNOWN
    if (!counts.has(workspaceId)) counts.set(workspaceId, new Set())
    const sessions = counts.get(workspaceId)
    for (const id of row.sessions) sessions.add(id)
  }
  return new Map([...counts].map(([id, sessions]) => [id, sessions.size]))
}

const mergeWorkspaceGroup = (target, source) => {
  target.tokens += source.tokens
  target.requests += source.requests
  target.turns += source.turns
  for (const day of source.activeDays) target.activeDays.add(day)
  for (const [model, entry] of source.models) {
    const current = target.models.get(model)
    if (current === undefined) {
      target.models.set(model, {
        model: entry.model,
        tokens: entry.tokens,
        requests: entry.requests,
        turns: entry.turns,
        activeDays: new Set(entry.activeDays),
      })
      continue
    }
    current.tokens += entry.tokens
    current.requests += entry.requests
    current.turns += entry.turns
    for (const day of entry.activeDays) current.activeDays.add(day)
  }
}

const emptyWorkspaceGroup = (workspaceId) => ({
  workspaceId,
  tokens: 0,
  requests: 0,
  turns: 0,
  activeDays: new Set(),
  models: new Map(),
})

// 工作区对比:按行所属工作区聚合,同时保留模型拆分供界面按模型筛选;
// 零 token 的 turn 行仍计入请求/轮次,不把工作区用量误报成零。合成目录
// 只有主会话数过门槛才保留,否则并回未知分组,保证总数不变。
function aggregateWorkspaces(rows, workspaceSessionCounts) {
  const groups = new Map()
  for (const row of rows) {
    const workspaceId = typeof row.workspaceId === 'string' && row.workspaceId !== '' ? row.workspaceId : WORKSPACE_UNKNOWN
    const tokens = rowTokens(row)
    let group = groups.get(workspaceId)
    if (!group) {
      group = emptyWorkspaceGroup(workspaceId)
      groups.set(workspaceId, group)
    }
    group.tokens += tokens
    group.requests += row.requests
    group.turns += row.turns
    if (tokens > 0) {
      group.activeDays.add(row.bucket.slice(0, DAY_KEY_WIDTH))
      let model = group.models.get(row.model)
      if (!model) {
        model = { model: row.model, tokens: 0, requests: 0, turns: 0, activeDays: new Set() }
        group.models.set(row.model, model)
      }
      model.tokens += tokens
      model.requests += row.requests
      model.turns += row.turns
      model.activeDays.add(row.bucket.slice(0, DAY_KEY_WIDTH))
    }
  }
  for (const [workspaceId, group] of groups) {
    if (!isSyntheticWorkspaceId(workspaceId)) continue
    if ((workspaceSessionCounts?.get(workspaceId) ?? 0) > SYNTHETIC_WORKSPACE_MIN_SESSIONS) continue
    let unknown = groups.get(WORKSPACE_UNKNOWN)
    if (unknown === undefined) {
      unknown = emptyWorkspaceGroup(WORKSPACE_UNKNOWN)
      groups.set(WORKSPACE_UNKNOWN, unknown)
    }
    mergeWorkspaceGroup(unknown, group)
    groups.delete(workspaceId)
  }
  return [...groups.values()]
    .map((group) => ({
      workspaceId: group.workspaceId,
      tokens: group.tokens,
      requests: group.requests,
      turns: group.turns,
      activeDays: group.activeDays.size,
      models: [...group.models.values()]
        .map(({ activeDays: days, ...model }) => ({ ...model, activeDays: days.size }))
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.workspaceId.localeCompare(b.workspaceId))
}

// 会话索引行并集:同会话跨桶只计一次;采集侧按主/子分列写入,这里各列独立去重。
// 主会话计数只认 sessions 列,子代理会话只认 subagents 列,两列不混算
function countSessions(sessionRows) {
  const sessions = new Set()
  const subagents = new Set()
  for (const row of sessionRows) {
    if (row === null || typeof row !== 'object') continue
    if (Array.isArray(row.sessions)) for (const id of row.sessions) sessions.add(id)
    if (Array.isArray(row.subagents)) for (const id of row.subagents) subagents.add(id)
  }
  return { sessions: sessions.size, subagents: subagents.size }
}

// 速度配对分子:decode 口径取 decodeTokens;存量旧格式行(带时长无 decodeTokens)
// 回落 outputTokens,聚合随新数据自然收敛
const speedTokensOf = (row) => (row.durationMs ? row.decodeTokens ?? row.outputTokens : 0)

export function aggregateRange(rows, g, from, to, sessionRows = [], workspaceSessionCounts, { nowMs = Date.now(), coveredFrom = from } = {}) {
  const spans = bucketSpans(g, from, to, nowMs)
  const slots = Array.from(spans.keys(), emptySlot)
  const slotByKey = new Map(slots.map((slot) => [slot.day, slot]))
  const modelTotals = new Map()
  const providerTotals = new Map()
  // 活跃天 = 有 token 产出的自然日(桶键按日去重,跨粒度统一口径)
  const activeDays = new Set()
  // 档级配对:桶串 → 速度对 {decodeTokens, durationMs} 与首字对 {ttftMs, ttftSteps},
  const slotSpeeds = new Map()
  const slotTtfts = new Map()
  // 工作区对比与主聚合共用同一份可归属行,残行不会只进一边
  const workspaceRows = []
  for (const row of rows) {
    const slot = slotByKey.get(row.bucket)
    // 桶串未落在枚举序列(如改粒度前的历史残行)不可归属,跳过防崩
    if (!slot) continue
    workspaceRows.push(row)
    const tokens = rowTokens(row)
    addRowToSlot(slot, row, tokens)
    // 纯 timing 行(零 token 桶 + decode 配对)不参与归属,但仍进配对聚合
    if (tokens > 0) {
      activeDays.add(row.bucket.slice(0, DAY_KEY_WIDTH))
      slot.byModel[row.model] = (slot.byModel[row.model] ?? 0) + tokens
      slot.byProvider[row.provider] = (slot.byProvider[row.provider] ?? 0) + tokens
    }
    if (row.durationMs) {
      const pair = slotSpeeds.get(row.bucket) ?? { decodeTokens: 0, durationMs: 0 }
      pair.decodeTokens += speedTokensOf(row)
      pair.durationMs += row.durationMs
      slotSpeeds.set(row.bucket, pair)
    }
    if (row.ttftSteps > 0) {
      const pair = slotTtfts.get(row.bucket) ?? { ttftMs: 0, ttftSteps: 0 }
      pair.ttftMs += row.ttftMs ?? 0
      pair.ttftSteps += row.ttftSteps
      slotTtfts.set(row.bucket, pair)
    }
    const modelTotal = modelTotals.get(row.model)
    if (modelTotal) {
      modelTotal.tokens += tokens
      modelTotal.inputTokens += row.inputTokens
      modelTotal.outputTokens += row.outputTokens
      modelTotal.cacheReadTokens += row.cacheReadTokens
      modelTotal.cacheWriteTokens += row.cacheWriteTokens
      modelTotal.speedDurationMs += row.durationMs ?? 0
      modelTotal.speedOutputTokens += speedTokensOf(row)
      modelTotal.ttftMs += row.ttftMs ?? 0
      modelTotal.ttftSteps += row.ttftSteps ?? 0
    } else {
      modelTotals.set(row.model, {
        provider: row.provider,
        tokens,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        speedDurationMs: row.durationMs ?? 0,
        speedOutputTokens: speedTokensOf(row),
        ttftMs: row.ttftMs ?? 0,
        ttftSteps: row.ttftSteps ?? 0,
      })
    }
    providerTotals.set(row.provider, (providerTotals.get(row.provider) ?? 0) + tokens)
  }
  for (const slot of slots) {
    const speedPair = slotSpeeds.get(slot.day)
    if (speedPair && speedPair.durationMs > 0) slot.speed = speedPair.decodeTokens / (speedPair.durationMs / MS_PER_SECOND)
    const ttftPair = slotTtfts.get(slot.day)
    if (ttftPair && ttftPair.ttftSteps > 0) slot.ttft = ttftPair.ttftMs / ttftPair.ttftSteps
    if (!coveredFrom || slot.day < coveredFrom) continue
    const span = spans.get(slot.day)
    if (span <= 0) continue
    slot.avgRpm = slot.requests / (span / MS_PER_MINUTE)
  }
  const totals = { tokens: 0, requests: 0, turns: 0, cacheHit: 0, cacheMiss: 0 }
  for (const slot of slots) {
    totals.tokens += slot.total
    totals.requests += slot.requests
    totals.turns += slot.turns
    totals.cacheHit += slot.cacheHit
    totals.cacheMiss += slot.cacheMiss
  }
  // speed = decode 配对口径(decodeTokens ÷ 时长秒);ttft = 首 token 延迟
  // 加权平均(毫秒);仅配对数据存在的条目挂字段,无数据条目不挂
  // 纯 timing 行可能产生 0-token 条目,列表保持只含 token 行(存量契约)
  const models = [...modelTotals.entries()]
    .filter(([, agg]) => agg.tokens > 0)
    .map(([model, agg]) => ({
      model,
      provider: agg.provider,
      tokens: agg.tokens,
      inputTokens: agg.inputTokens,
      outputTokens: agg.outputTokens,
      cacheReadTokens: agg.cacheReadTokens,
      cacheWriteTokens: agg.cacheWriteTokens,
      percent: percentOf(agg.tokens, totals.tokens),
      ...(agg.speedDurationMs > 0 ? { speed: agg.speedOutputTokens / (agg.speedDurationMs / MS_PER_SECOND) } : {}),
      ...(agg.ttftSteps > 0 ? { ttft: agg.ttftMs / agg.ttftSteps } : {}),
    }))
    .sort((a, b) => b.tokens - a.tokens)
  const providers = [...providerTotals.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([provider, tokens]) => ({ provider, tokens, percent: percentOf(tokens, totals.tokens) }))
    .sort((a, b) => b.tokens - a.tokens)
  const truncated = slots.length > MAX_SLOTS
  const daily = truncated ? slots.slice(-MAX_SLOTS) : slots
  const top = models[0]
  const counted = countSessions(sessionRows)
  const result = {
    from,
    to,
    tokens: totals.tokens,
    requests: totals.requests,
    turns: totals.turns,
    cacheHit: totals.cacheHit,
    cacheMiss: totals.cacheMiss,
    activeDays: activeDays.size,
    sessions: counted.sessions,
    subagentSessions: counted.subagents,
    topModel: top?.model ?? '',
    topProvider: top?.provider ?? '',
    daily,
    models,
    providers,
    byWorkspace: aggregateWorkspaces(workspaceRows, workspaceSessionCounts ?? sessionCountsOf(sessionRows)),
  }
  if (truncated) result.truncated = true
  return result
}

// 聚合计价的桶定位:D 折叠到日槽,H/M 即本桶;计价一律取行所属 H 桶起点
const COST_SLOT_KEYS = {
  [GRANULARITY_DAILY]: (bucket) => bucket.slice(0, DAY_KEY_WIDTH),
  [GRANULARITY_HOURLY]: (bucket) => bucket,
  [GRANULARITY_MINUTE]: (bucket) => bucket,
}

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const dailyUsageKey = (row, day) => JSON.stringify([day, row.workspaceId ?? WORKSPACE_UNKNOWN, row.provider, row.model])

// 小时保留期可能截断半天。先按实际小时计费，日桶仅对同组四桶未覆盖的余额计费。
export function forEachDailyCostRow(hourRows, dailyRows, visit) {
  const covered = new Map()
  for (const row of hourRows) {
    if (rowTokens(row) === 0) continue
    const date = parseBucketKey(row.bucket, BUCKET_FORMS[GRANULARITY_HOURLY])
    if (!date) continue
    const day = row.bucket.slice(0, DAY_KEY_WIDTH)
    const key = dailyUsageKey(row, day)
    const totals = covered.get(key) ?? {}
    for (const field of TOKEN_FIELDS) totals[field] = (totals[field] ?? 0) + (row[field] ?? 0)
    covered.set(key, totals)
    visit(row, date, day)
  }
  for (const row of dailyRows) {
    const date = parseBucketKey(row.bucket, BUCKET_FORMS[GRANULARITY_DAILY])
    if (!date || rowTokens(row) === 0) continue
    const totals = covered.get(dailyUsageKey(row, row.bucket))
    const rest = totals ? { ...row } : row
    if (totals) {
      for (const field of TOKEN_FIELDS) {
        const tokens = row[field] ?? 0
        const overlap = Math.min(tokens, totals[field])
        rest[field] = tokens - overlap
        totals[field] -= overlap
      }
    }
    if (rowTokens(rest) > 0) visit(rest, date, row.bucket)
  }
}

// 聚合计价:以可见槽为唯一口径,cost 行按 H 桶起点匹配价格后累加;
// 档级逐模型拆分,costByModel 供金额柱状图按模型堆叠。
// 日档的历史日可能只剩日桶行(H 桶仅保留 HOUR_RETENTION_DAYS),这些日按日桶起点计价兜底。
export function attachCosts(result, costRows, granularity, rules, fallbackRows = []) {
  // 未配置规则不是零价:不挂 cost/unpriced,避免汇总卡把「未计价」显示成 ¥0.00
  if (!Array.isArray(rules) || rules.length === 0) return result
  const slotKeyOf = COST_SLOT_KEYS[granularity]
  const slotOfDay = new Map(result.daily.map((slot) => [slot.day, slot]))
  const slotCosts = new Map()
  const slotCostsByModel = new Map()
  // 只记录真正命中价格的模型:未命中规则保持无 cost 字段,与无规则路径同形,
  // 避免客户端把「未定价」渲染成确定的 ¥0.00
  const modelCosts = new Map()
  const unpricedHours = new Set()
  const recordCost = (row, date) => {
    const slot = slotOfDay.get(slotKeyOf(row.bucket))
    if (!slot || rowTokens(row) === 0) return
    const price = matchPrice(rules, row.model, date)
    if (!price) {
      unpricedHours.add(granularity === GRANULARITY_MINUTE ? row.bucket.slice(0, HOUR_KEY_WIDTH) : row.bucket)
      return
    }
    const cost = costOf(price, row)
    slotCosts.set(slot.day, (slotCosts.get(slot.day) ?? 0) + cost)
    let perModel = slotCostsByModel.get(slot.day)
    if (perModel === undefined) {
      perModel = new Map()
      slotCostsByModel.set(slot.day, perModel)
    }
    perModel.set(row.model, (perModel.get(row.model) ?? 0) + cost)
    modelCosts.set(row.model, (modelCosts.get(row.model) ?? 0) + cost)
  }
  if (granularity === GRANULARITY_DAILY) {
    forEachDailyCostRow(costRows, fallbackRows, recordCost)
  } else {
    for (const row of costRows) {
      const date = parseBucketKey(row.bucket.slice(0, HOUR_KEY_WIDTH), BUCKET_FORMS[GRANULARITY_HOURLY])
      if (date) recordCost(row, date)
    }
  }
  const daily = result.daily.map((slot) => {
    const slotCost = slotCosts.get(slot.day)
    if (slotCost === undefined) return slot
    return { ...slot, cost: slotCost, costByModel: Object.fromEntries(slotCostsByModel.get(slot.day) ?? []) }
  })
  const pricedSlots = daily.filter((slot) => slot.cost !== undefined)
  const cost = pricedSlots.reduce((sum, slot) => sum + slot.cost, 0)
  const models = result.models.map((entry) => {
    const modelCost = modelCosts.get(entry.model)
    return modelCost === undefined ? entry : { ...entry, cost: modelCost }
  })
  return { ...result, daily, models, ...(pricedSlots.length > 0 ? { cost } : {}), unpriced: unpricedHours.size }
}
