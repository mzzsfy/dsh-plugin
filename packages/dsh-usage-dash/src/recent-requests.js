// 最近请求投影:官方统计弹窗详情所需的逐 step 原始指标。
// 常驻 wire 只发底栏与注入行需要的摘要,完整行经按需路由读取。
// state 为纯 JSON,rescan 可从事件流重建。

import { z } from 'zod'

import { assistantStreamFirstTokenTime, refOf } from './collector.js'
import { recentSummaryOf } from './recent-summary.js'

export const RECENT_REQUESTS_STEPS = 10
const MIN_STREAM_OUTPUT_TOKENS = 16
const STREAM_SEGMENTS = 4
const MIN_POPULATED_SEGMENTS = 3
const PERCENT = 100
const MIN_SEGMENT_CONTENT_PERCENT = 5
const MAX_SEGMENT_CONTENT_PERCENT = 80

const PACKED_OUTPUT_FIELDS = new Map([
  ['text-chunks', 'texts'], ['reasoning-chunks', 'texts'], ['tool-call-chunks', 'args'],
])
const RAW_OUTPUT_FIELDS = new Map([
  ['text-delta', 'text'], ['reasoning-delta', 'text'], ['tool-call-delta', 'argumentsDelta'],
])

const bucketSchema = z.object({
  uncachedInputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheWriteTokens: z.number().nonnegative(),
}).strict()

const openSchema = z.object({
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  startTime: z.number().nonnegative(),
  firstTokenTime: z.number().nonnegative().nullable(),
  failedAttempts: z.number().int().nonnegative(),
  retryStarts: z.number().int().nonnegative(),
  model: z.string().nullable(),
  usage: bucketSchema.nullable(),
}).strict()
// 内置压缩重试只留下失败 attempt，普通重试还会发启动标记。
const attemptCount = (open) => 1 + Math.max(open.failedAttempts, open.retryStarts)

const rowSchema = z.object({
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  startedAt: z.number().nonnegative(),
  firstTokenTime: z.number().nonnegative().nullable(),
  completedAt: z.number().nonnegative(),
  ttftMs: z.number().nonnegative().nullable(),
  decodeMs: z.number().nonnegative().nullable(),
  elapsedMs: z.number().positive().nullable(),
  reportedOutputTokens: z.number().nonnegative().nullable(),
  streamSpanMs: z.number().nonnegative().nullable(),
  streamOutputTokens: z.number().positive().nullable(),
  streamSampleReason: z.enum(['retry', 'usage', 'small', 'timing', 'concentrated']).nullable(),
  attempts: z.number().int().nonnegative(),
  model: z.string().nullable(),
  usage: bucketSchema.nullable(),
}).strict()

const stateSchema = z.object({
  route: z.string().nullable(),
  open: openSchema.nullable(),
  rows: z.array(rowSchema),
}).strict()

const wireSchema = z.object({
  count: z.number().int().nonnegative(),
  open: z.boolean(),
  speed: z.number().nonnegative().nullable(),
  ttftSeconds: z.number().nonnegative().nullable(),
  updatedAt: z.number().nonnegative(),
}).strict()

const sameBuckets = (left, right) => left === right
  || (left !== null && right !== null && Object.keys(left).every((key) => left[key] === right[key]))

const sameStep = (open, event) => open !== null
  && open.turn === event.data?.turn
  && open.step === event.data?.step

const bucketsOf = (usage) => {
  if (typeof usage !== 'object' || usage === null) return null
  const value = (key) => (typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0
    ? usage[key]
    : 0)
  return {
    uncachedInputTokens: value('inputTokens'),
    outputTokens: value('outputTokens'),
    cacheReadTokens: value('cacheReadTokens'),
    cacheWriteTokens: value('cacheWriteTokens'),
  }
}

// 与官方 usageOf 同构:message 自带 usage 优先,否则取流内最后一个 usage chunk
const usageOf = (event) => {
  if (event.type === 'assistant/chunk') {
    return event.data?.chunk?.type === 'usage' ? event.data.chunk.usage : undefined
  }
  if (event.data?.usage !== undefined) return event.data.usage
  const records = event.data?.stream
  if (!Array.isArray(records)) return undefined
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

const appendRow = (rows, row) => {
  const index = rows.findIndex((item) => item.turn === row.turn && item.step === row.step)
  const next = index >= 0 ? rows.map((item, at) => (at === index ? row : item)) : [...rows, row]
  return next.length > RECENT_REQUESTS_STEPS ? next.slice(next.length - RECENT_REQUESTS_STEPS) : next
}

const durationOf = (left, right) => (Number.isFinite(left) && Number.isFinite(right) && right >= left
  ? right - left
  : null)

const timeWithin = (time, start, end) => Number.isFinite(time) && time >= start && time <= end ? time : null

// 只保留每个接收时刻的内容量，避免展开完整分块。
function outputVolumesOf(stream, startedAt, completedAt) {
  if (!Array.isArray(stream)) return null
  const volumes = new Map()
  let last = startedAt
  const observe = (fragment, time) => {
    if (!Number.isSafeInteger(time) || time < last || time > completedAt || typeof fragment !== 'string') return false
    last = time
    if (fragment.length > 0) volumes.set(time, (volumes.get(time) ?? 0) + fragment.length)
    return true
  }
  for (const record of stream) {
    if (record?.type === 'chunk') {
      const field = RAW_OUTPUT_FIELDS.get(record.chunk?.type)
      if (field && !observe(record.chunk[field], record.time)) return null
      continue
    }
    const field = PACKED_OUTPUT_FIELDS.get(record?.type)
    if (!field) continue
    const fragments = record[field]
    const gaps = record.dt
    if (!Array.isArray(fragments) || !Array.isArray(gaps) || gaps.length !== fragments.length - 1) return null
    let time = record.time0
    for (const [index, fragment] of fragments.entries()) {
      if (index > 0) {
        const gap = gaps[index - 1]
        if (!Number.isSafeInteger(gap) || gap < 0) return null
        time += gap
      }
      if (!observe(fragment, time)) return null
    }
  }
  return volumes
}

function streamSampleOf(stream, startedAt, completedAt, outputTokens, attempts) {
  const volumes = outputVolumesOf(stream, startedAt, completedAt)
  const first = volumes?.keys().next().value
  let last = first
  let total = 0
  for (const [time, volume] of volumes ?? []) {
    last = time
    total += volume
  }
  const streamSpanMs = first === undefined ? null : last - first
  const streamOutputTokens = streamSpanMs > 0 && outputTokens > 0
    ? outputTokens * ((total - volumes.get(first)) / total)
    : null
  const sample = (streamSampleReason) => ({ streamSpanMs, streamOutputTokens, streamSampleReason })
  if (attempts !== 1) return sample('retry')
  if (outputTokens === null) return sample('usage')
  if (outputTokens < MIN_STREAM_OUTPUT_TOKENS) return sample('small')
  if (streamSpanMs === null) return sample('timing')
  if (streamSpanMs === 0) return sample('concentrated')

  const segments = Array(STREAM_SEGMENTS).fill(0)
  for (const [time, volume] of volumes) {
    const segment = Math.min(STREAM_SEGMENTS - 1, Math.floor((time - first) * STREAM_SEGMENTS / streamSpanMs))
    segments[segment] += volume
  }
  const populated = segments.filter((volume) => volume * PERCENT >= MIN_SEGMENT_CONTENT_PERCENT * total).length
  if (populated < MIN_POPULATED_SEGMENTS || Math.max(...segments) * PERCENT > MAX_SEGMENT_CONTENT_PERCENT * total) {
    return sample('concentrated')
  }
  return sample(null)
}

const applyRecentRequestsEvent = (state, event) => {
  if (event.type === 'request/context') {
    const route = refOf(event.data) ?? state.route
    return route === state.route ? state : { ...state, route }
  }
  if (event.type === 'step/start') {
    const turn = event.data?.turn
    const step = event.data?.step
    if (!Number.isInteger(turn) || !Number.isInteger(step) || !Number.isFinite(event.time)) return state
    return {
      ...state,
      open: {
        turn,
        step,
        startTime: event.time,
        firstTokenTime: null,
        failedAttempts: 0,
        retryStarts: 0,
        model: state.route,
        usage: null,
      },
    }
  }
  if (event.type === 'llm/retry-started') {
    if (!sameStep(state.open, event)) return state
    return { ...state, open: { ...state.open, retryStarts: state.open.retryStarts + 1 } }
  }
  if (event.type === 'assistant/attempt') {
    if (!sameStep(state.open, event)) return state
    const firstTokenTime = state.open.firstTokenTime
      ?? timeWithin(assistantStreamFirstTokenTime(event.data?.stream), state.open.startTime, event.time)
    return { ...state, open: { ...state.open, firstTokenTime, failedAttempts: state.open.failedAttempts + 1 } }
  }
  if (event.type === 'assistant/chunk') {
    if (!sameStep(state.open, event)) return state
    const usage = bucketsOf(usageOf(event))
    return usage === null || sameBuckets(state.open.usage, usage)
      ? state
      : { ...state, open: { ...state.open, usage } }
  }
  if (event.type === 'step/end' || (event.type === 'assistant/message' && event.data?.interrupted === true)) {
    return sameStep(state.open, event) ? { ...state, open: null } : state
  }
  if (event.type === 'assistant/message') {
    const turn = event.data?.turn
    const step = event.data?.step
    if (!Number.isInteger(turn) || !Number.isInteger(step) || !Number.isFinite(event.time)) return state
    const open = sameStep(state.open, event) ? state.open : null
    const previous = state.rows.find((item) => item.turn === turn && item.step === step) ?? null
    if (open === null && previous === null) return state
    const startedAt = open?.startTime ?? previous?.startedAt
    const first = timeWithin(open?.firstTokenTime ?? previous?.firstTokenTime, startedAt, event.time)
      ?? timeWithin(assistantStreamFirstTokenTime(event.data?.stream), startedAt, event.time)
    const rawUsage = usageOf(event)
    const usage = bucketsOf(rawUsage)
    const rawOutputTokens = rawUsage?.outputTokens
    const reportedOutputTokens = Number.isFinite(rawOutputTokens) && rawOutputTokens >= 0 ? rawOutputTokens : null
    const model = refOf(event.data?.message?.source) ?? open?.model ?? previous?.model ?? state.route
    const attempts = open ? attemptCount(open) : previous.attempts
    const elapsedMs = durationOf(startedAt, event.time) || null
    const streamSample = streamSampleOf(event.data.stream, startedAt, event.time, reportedOutputTokens, attempts)
    const row = {
      turn,
      step,
      startedAt,
      firstTokenTime: first,
      completedAt: event.time,
      ttftMs: first === null ? null : durationOf(startedAt, first),
      decodeMs: first === null ? null : durationOf(first, event.time),
      elapsedMs,
      reportedOutputTokens,
      ...streamSample,
      attempts,
      model,
      usage,
    }
    if (open === null && JSON.stringify(row) === JSON.stringify(previous)) return state
    return { ...state, open: null, rows: appendRow(state.rows, row) }
  }
  return state
}

let lastWireKey = ''
let lastWireValue = null
// wire 视图按内容复用引用,状态变化但摘要不变时不制造新帧。
const stableWire = (value) => {
  const key = JSON.stringify(value)
  if (key === lastWireKey) return lastWireValue
  lastWireKey = key
  lastWireValue = value
  return value
}

export const recentRequestsProjectionDefinition = {
  key: 'usageDashRecentRequests',
  stateVersion: 5,
  stateSchema,
  init: () => ({ route: null, open: null, rows: [] }),
  apply: applyRecentRequestsEvent,
  wire: {
    viewSchema: wireSchema,
    view: (state) => stableWire(recentSummaryOf(state)),
    summary: false,
  },
}

export const __test = { bucketsOf, usageOf, appendRow, durationOf }
