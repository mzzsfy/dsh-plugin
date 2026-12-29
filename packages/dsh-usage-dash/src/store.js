// 用量统计存储:usage_stats 域,单表 buckets,行键 <粒度>|<桶串>|<provider>|<model>。
// single 布局每次持久化写都全量重发布 unit 文档,故写入侧做合并(write-behind):
// record 同步累加进内存 pending,按周期 flush 批量落盘,同桶多样本折叠为一次
// update;flush 失败的行留在 pending 下轮重试,错误经 onFlushError 上抛。
// 游标读写与 flush 全部串行在同一条 promise 链上,防 lost update。store 实例
// 按 facility 弱关联缓存,防 HMR 热重载换 facility 后旧实例泄漏或撞单开守卫;
// 同名域被上一代遗留占用时降级(不关闭占用者),不争单开守卫。

import { z } from 'zod'

import { PROVIDER_UNSET, splitRequestSegments } from './pricing.js'
import { normalizeSessionId } from './session-id.js'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openUsageStorage, usageStoreRoot } from './usage-storage.js'
import { JOURNAL_FILE_NAME, MutationJournal } from './journal.js'

export const GRANULARITY_DAILY = 'D'
export const GRANULARITY_HOURLY = 'H'
export const GRANULARITY_MINUTE = 'M'

export const MODEL_TURNS = '(turns)'
export const MODEL_UNKNOWN = '(unknown)'
// 旧记录没有工作区归属:保留为独立分组,不冒充任一真实工作区
export const WORKSPACE_UNKNOWN = '(workspace-unknown)'

export const DEFAULT_MINUTE_RETENTION_DAYS = 7

// 分钟桶对齐粒度(分钟);小时/天桶不受影响
export const MINUTE_BUCKET_SPAN_MINUTES = 10
const MS_PER_MINUTE = 60 * 1000
const MINUTE_BUCKET_SPAN_MS = MINUTE_BUCKET_SPAN_MINUTES * MS_PER_MINUTE

// 保留上限:小时桶固定 30 天,分钟桶可配置但最大 7 天(与分钟视图选择上限一致)
export const HOUR_RETENTION_DAYS = 30
export const MINUTE_RETENTION_MAX_DAYS = 7

// 写合并周期:pending 样本最长延迟该时长落进本地分片文件;期间数据由写前日志承载,
// 进程退出不丢。周期只决定脏分片的重写频率
export const FLUSH_INTERVAL_MS = 20 * 1000

const DAY_MS = 24 * 60 * 60 * 1000
const PAD_WIDTH = 2
const DOMAIN_NAME = 'usage_stats'
const TABLE_BUCKETS = 'buckets'
const TABLE_SESSIONS = 'sessions'
const MINUTE_DOMAIN_NAME = `${DOMAIN_NAME}_minute`
const CURSOR_DOMAIN_NAME = `${DOMAIN_NAME}_sessions`
const MISSING_RECORD_PATTERN = /no record .* to update/
const MINUTE_KEY_PREFIX = `${GRANULARITY_MINUTE}|`
const HOUR_KEY_PREFIX = `${GRANULARITY_HOURLY}|`
const DAILY_KEY_PREFIX = `${GRANULARITY_DAILY}|`

// 保留值归一:非法回落默认,超出上限截到上限;0(禁用)合法保留
export function clampMinuteRetentionDays(days) {
  const raw = Number.isFinite(days) && days >= 0 ? days : DEFAULT_MINUTE_RETENTION_DAYS
  return Math.min(raw, MINUTE_RETENTION_MAX_DAYS)
}

// 桶串统一本地时区推导,同粒度内字典序即时间序。显式 timeZone(IANA)供跨时区
// 口径测试与服务端 status 对拍;缺省沿用宿主本地时区(Date 分量)。
const pad = (value) => String(value).padStart(PAD_WIDTH, '0')

const wallFormatters = new Map()
function wallPartsOf(ts, timeZone) {
  const date = new Date(ts)
  if (typeof timeZone !== 'string' || timeZone.length === 0) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    }
  }
  let formatter = wallFormatters.get(timeZone)
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    } catch {
      formatter = null
    }
    wallFormatters.set(timeZone, formatter)
  }
  if (formatter === null) return wallPartsOf(ts, undefined)
  const parts = {}
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute }
}

const formatDayParts = (parts) => `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`

export function dayKey(ts, timeZone) {
  return formatDayParts(wallPartsOf(ts, timeZone))
}

export function hourKey(ts, timeZone) {
  const parts = wallPartsOf(ts, timeZone)
  return `${formatDayParts(parts)}T${pad(parts.hour)}`
}

// 分钟桶起点按本地墙钟向下取整到桶边界,不跨时。偏移非整十分钟的时区
// (尼泊尔 +5:45 / 查塔姆 +12:45)里按 UTC 纪元取整会落到 :45 这类非桶分钟,
// 客户端与服务端必须用同一口径:localMs = ts - offset,取整后加回 offset
export function minuteBucketStart(ts, offsetMinutes = new Date(ts).getTimezoneOffset()) {
  const offsetMs = offsetMinutes * MS_PER_MINUTE
  return Math.floor((ts - offsetMs) / MINUTE_BUCKET_SPAN_MS) * MINUTE_BUCKET_SPAN_MS + offsetMs
}

export function minuteKey(ts, timeZone) {
  const parts = wallPartsOf(ts, timeZone)
  const wallMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  const aligned = Math.floor(wallMs / MINUTE_BUCKET_SPAN_MS) * MINUTE_BUCKET_SPAN_MS
  const date = new Date(aligned)
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

// 最近若干分钟的完整桶键:按绝对时间逐桶回推,不用「起点键..终点键」的墙钟
// 区间——夏令时回拨时墙钟会倒退,字符串区间可能为空或纳入窗口外的桶
export function recentMinuteBuckets(nowMs, timeZone, windowMinutes) {
  const count = Math.ceil(windowMinutes / MINUTE_BUCKET_SPAN_MINUTES)
  const keys = []
  // 当前桶还在累计,计入会按整窗放大成系统性低估;从上一个桶起取完整桶
  for (let step = 1; step <= count; step += 1) {
    keys.push(minuteKey(nowMs - step * MINUTE_BUCKET_SPAN_MS, timeZone))
  }
  const unique = [...new Set(keys)].sort()
  return { keys: new Set(unique), from: unique[0], to: unique[unique.length - 1] }
}

// 同一样本依次落三粒度
export const GRANULARITIES = [
  [GRANULARITY_DAILY, dayKey],
  [GRANULARITY_HOURLY, hourKey],
  [GRANULARITY_MINUTE, minuteKey],
]

// 会话索引只落天/小时两档(row 存桶内去重会话 id):天档永久,小时档随桶保留期;
// 分钟视图由覆盖小时行近似(边界最多外扩一小时),不为会话数另建分钟行
const SESSION_GRANULARITIES = [
  [GRANULARITY_DAILY, dayKey],
  [GRANULARITY_HOURLY, hourKey],
]

// 会话索引保留资格与对应粒度桶同源
function sessionWithinRetention(g, bucket, nowMs) {
  if (g === GRANULARITY_DAILY) return true
  return bucket >= hourKey(nowMs - HOUR_RETENTION_DAYS * DAY_MS)
}

// 档保留资格(F14):样本桶 ≥ 该档 cutoff 即可写入。日档无上限恒写;
// 小时档固定留存;分钟档走可配置天数(0 = 分钟档关闭,一律不写)
function withinRetention(g, bucket, nowMs, minuteRetentionDays) {
  if (g === GRANULARITY_DAILY) return true
  if (g === GRANULARITY_HOURLY) return bucket >= hourKey(nowMs - HOUR_RETENTION_DAYS * DAY_MS)
  const retention = clampMinuteRetentionDays(minuteRetentionDays)
  if (retention === 0) return false
  return bucket >= minuteKey(nowMs - retention * DAY_MS)
}

// vendor 段推导与定价匹配同源:首个 / 前段,无 / 或首位斜杠归 default
export function providerOf(modelRef) {
  return splitRequestSegments(modelRef)[0]
}

export const usageRowSchema = z.object({
  bucket: z.string(),
  workspaceId: z.string().default(WORKSPACE_UNKNOWN),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  // 模型时长累计(毫秒)与 decode 口径速度分子:optional 兼容存量记录(域 open 逐记录 parse)
  durationMs: z.number().optional(),
  decodeTokens: z.number().optional(),
  // 首 token 延迟累计(毫秒)与样本步数:optional 兼容存量记录
  ttftMs: z.number().optional(),
  ttftSteps: z.number().optional(),
  requests: z.number(),
  turns: z.number(),
  lastSeen: z.number(),
})

// 会话索引行:bucket 为该桶的桶串;sessions 是主会话 id,subagents 是子 agent
// 派生会话 id。两列分列是口径要求:面板主计数只数主会话,子会话单独展示
export const sessionRowSchema = z.object({
  bucket: z.string(),
  workspaceId: z.string().default(WORKSPACE_UNKNOWN),
  sessions: z.array(z.string()),
  subagents: z.array(z.string()).default([]),
})

// 子会话索引版本:旧库没有子会话列,升版触发一次性补建(只扫派生会话)
export const SUBAGENT_INDEX_VERSION = 1
// 会话 id 形态迁移版本:历史索引行混入过裸 uuid,与宿主带前缀形态并存会重复计数
export const SESSION_ID_FORMAT_VERSION = 1

// 单文件老库全是 v1:本地存储启用前只有这一代布局,不需要兼容更高版本
const LEGACY_UNIT_VERSION = 1

// 行键一律编码后落盘:三个域都是 per-record 布局,键即文件名
export function rowKey(g, workspaceId, bucket, provider, model) {
  // 存储按天分文件,键不再做文件系统编码,直接用逻辑形态
  return `${g}|${workspaceId}|${bucket}|${provider}|${model}`
}

function sessionKey(g, workspaceId, bucket) {
  return `${g}|${workspaceId}|${bucket}`
}

const normalizeWorkspaceId = (value) => typeof value === 'string' && value !== '' ? value : WORKSPACE_UNKNOWN

// 旧版行键没有工作区段,第二段直接是桶串;新版第二段是工作区 id。
// 只认这种结构差异,避免把当前版本里正常的 (workspace-unknown) 行误判为旧数据。
// 旧版行键没有工作区段,第二位直接是桶串。新版桶行是 <g>|<workspace>|<bucket>|<provider>|<model>
// 共 5 段,会话索引行是 <g>|<workspace>|<bucket> 共 3 段;旧版对应 4 段与 2 段。
// 必须按段数判定:光看第二位像不像日期,会把工作区 id 本身以日期开头的行误判成旧数据,
// 而那会让面板常驻"数据过期,需重建"横幅并引导用户清库
const LEGACY_BUCKET_SEGMENT = /^\d{4}-\d{2}-\d{2}/
function isLegacyRowKey(key) {
  const segments = key.split('|')
  return (segments.length === 4 || segments.length === 2) && LEGACY_BUCKET_SEGMENT.test(segments[1])
}

function countLegacyRows(table) {
  if (!table) return 0
  let count = 0
  for (const key of table.keys()) if (isLegacyRowKey(decodePerRecordKey(key))) count += 1
  return count
}

// 主域表键是落盘形态(已编码),按语义判断前先还原成行键
const logicalKey = (key) => decodePerRecordKey(key)

// 行键 → 粒度:三档桶键以前缀区分
function bucketGranularityOf(key) {
  const logical = logicalKey(key)
  if (logical.startsWith(DAILY_KEY_PREFIX)) return GRANULARITY_DAILY
  if (logical.startsWith(HOUR_KEY_PREFIX)) return GRANULARITY_HOURLY
  return GRANULARITY_MINUTE
}

// per-record 布局把行键当路径段,宿主的合法字符集只有 [A-Za-z0-9_-](见 storage-json 的
// SAFE_KEY_RE),行键里的 | ( ) [ ] . @ : / 都写不进去。需要转义的键整体编码成
// `<前缀><hex>`,前缀只用安全字符。为了不与「本来就叫 __enc-... 的原样键」碰撞,
// 以该前缀开头的键同样走编码:编码结果的前缀后面必然紧跟 hex,而原样键走编码时
// 得到的是自身字节的 hex,两者不会有同一个落盘键
const PER_RECORD_SAFE_KEY = /^[A-Za-z0-9_-]+$/
const PER_RECORD_ENCODED_PREFIX = '__enc-'
const PER_RECORD_ENCODED_KEY = /^__enc-(?:[0-9a-f]{2})*$/
const needsEncoding = (key) => !PER_RECORD_SAFE_KEY.test(key) || key.startsWith(PER_RECORD_ENCODED_PREFIX)
export const encodePerRecordKey = (key) =>
  needsEncoding(key)
    ? PER_RECORD_ENCODED_PREFIX +
      [...new TextEncoder().encode(key)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    : key

// 已经编码过的键原样返回。备份域存的可能是任意历史形态(旧的原样键或已编码的落盘键),
// 写回时必须归一,但重复编码会把 hex 再编码一层,读回来就成了乱码
export const canonicalKey = (key) => (PER_RECORD_ENCODED_KEY.test(key) ? key : encodePerRecordKey(key))

// 落盘键 → 行键。只认「前缀 + 偶数字节十六进制」这一种形态;其余原样返回,
// 不把来源不明的键猜成某个行键(猜错会把两行的数据混成一行)
export function decodePerRecordKey(key) {
  if (!PER_RECORD_ENCODED_KEY.test(key)) return key
  const hex = key.slice(PER_RECORD_ENCODED_PREFIX.length)
  const bytes = new Uint8Array(hex.length / 2)
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  // fatal:非法 UTF-8 说明这不是本编码器的产物,原样返回而不是替换成 U+FFFD
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return key
  }
}

function emptyRow(bucket, workspaceId, provider, model, nowMs) {
  return {
    bucket,
    workspaceId,
    provider,
    model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    durationMs: 0,
    decodeTokens: 0,
    ttftMs: 0,
    ttftSteps: 0,
    requests: 0,
    turns: 0,
    lastSeen: nowMs,
  }
}

// 样本折叠为计数增量:turn/request 只计次,token 样本累加四类桶;
// decodeTokens 与 durationMs 同源配对构成速度,timing 缺失按零累计
function deltaOf(sample, nowMs) {
  const delta = emptyRow('', WORKSPACE_UNKNOWN, '', '', nowMs)
  delete delta.bucket
  delete delta.workspaceId
  delete delta.provider
  delete delta.model
  if (sample.turn) delta.turns = 1
  else if (sample.request) delta.requests = 1
  else {
    // 只带 timing 的样本没有 token 字段:不兜底会把 undefined 累进行,整行变 NaN
    delta.inputTokens = sample.inputTokens ?? 0
    delta.outputTokens = sample.outputTokens ?? 0
    delta.cacheReadTokens = sample.cacheReadTokens ?? 0
    delta.cacheWriteTokens = sample.cacheWriteTokens ?? 0
    delta.durationMs = sample.durationMs ?? 0
    delta.decodeTokens = sample.decodeTokens ?? 0
    delta.ttftMs = sample.ttftMs ?? 0
    delta.ttftSteps = sample.ttftMs !== undefined ? 1 : 0
  }
  return delta
}

// 增量累加:行与 pending 条目同构,恒等字段取 base,计数逐项相加,时刻取较新
function addDelta(base, delta) {
  return {
    ...base,
    inputTokens: base.inputTokens + delta.inputTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    cacheReadTokens: base.cacheReadTokens + delta.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
    // base 侧 ?? 0 容存量旧格式行(缺字段);delta 侧经 deltaOf 恒为数值
    durationMs: (base.durationMs ?? 0) + delta.durationMs,
    decodeTokens: (base.decodeTokens ?? 0) + delta.decodeTokens,
    ttftMs: (base.ttftMs ?? 0) + delta.ttftMs,
    ttftSteps: (base.ttftSteps ?? 0) + delta.ttftSteps,
    requests: base.requests + delta.requests,
    turns: base.turns + delta.turns,
    lastSeen: Math.max(base.lastSeen, delta.lastSeen),
  }
}

// 会话 id 集合并集:保持既有顺序,只追加新 id,重复记录幂等
function mergeSessionIds(existing, incoming) {
  const merged = new Set(existing ?? [])
  for (const id of incoming) merged.add(id)
  return [...merged]
}

function mergeSessionEntry(target, entry) {
  for (const id of entry.sessions) target.sessions.add(id)
  for (const id of entry.subagents) target.subagents.add(id)
}

function isMissingRecord(err) {
  return err instanceof Error && MISSING_RECORD_PATTERN.test(err.message)
}

// 迁移一次写几千行:按批记日志并改内存,批大小固定,避免单条日志过大
const LEGACY_WRITE_CONCURRENCY = 16
// 迁移推迟到宿主启动完成之后:启动阶段会话解压占满磁盘,抢 I/O 会拖慢整个 dsh

// 分钟域 single v1 → per-record v2。老文件里的键含 | / ( ),不能直接交给宿主 bootstrap
// (它按原始键建目录,不做路径安全检查,含 / 的键直接 ENOENT)。这里读出快照、按落盘键
// 写进新布局、再删掉老文件里的记录;老文件本身留在盘上不清,失败时下次启动重来即可

// 存储后端的 kv facet。BackendRegistry.get 强制要 backend 名,而 DomainFacility 把
// 自己的 config 设成 private,插件取不到它选的名字;因此按名逐个试,全都不在就如实降级
const STORAGE_BACKEND_NAMES = ['json', 'sqlite']
function resolveKvFacet(storage) {
  const registry = storage?.backend
  if (registry?.get === undefined) return undefined
  const candidates = [...(registry.names?.() ?? []), ...STORAGE_BACKEND_NAMES]
  for (const name of candidates) {
    try {
      const facet = registry.get(name)?.kv
      if (facet !== undefined) return facet
    } catch {
      // 该名字没注册:换下一个
    }
  }
  return undefined
}

// 单文件老库是本地存储启用前唯一的存储,也是唯一要搬的旧形态。
// 宿主按「unit name + 版本」开门,版本对不上会拒绝,所以直接解析文件:
// 文件格式由本插件写入,解析比开句柄更简单可靠,也不占用宿主的句柄
// 旧库所在的存储根:优先问后端本身(它记着自己的根),问不到再按插件数据目录推算
function legacyStoragesRoot(storageService) {
  const registry = storageService?.backend
  for (const name of [...(registry?.names?.() ?? []), ...STORAGE_BACKEND_NAMES]) {
    try {
      const root = registry?.get?.(name)?.root
      if (typeof root === 'string') return root
    } catch {
      // 该名字没注册:换下一个
    }
  }
  return join(dirname(usageStoreRoot()), 'storages')
}

function readLegacySingleFile(storageService, domainName) {
  const path = legacyStoragesRoot(storageService)
  if (typeof path !== 'string') return undefined
  const file = join(path, `${domainName}.json`)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 连 JSON 都不是:文件在但读不了,算损坏
    return { broken: true }
  }
}

async function readLegacySnapshot(facet, storageService) {
  if (facet === undefined) return { state: 'none', detail: 'storage service has no kv facet' }
  const parsed = readLegacySingleFile(storageService, DOMAIN_NAME)
  if (parsed === undefined) return { state: 'none', detail: 'no legacy file' }
  if (parsed.broken) return { state: 'blocked', detail: '旧库文件存在但无法解析(内容损坏)' }
  // 本插件只写过 v1;认不出的版本不能当成全新安装,否则历史会被悄悄跳过
  const version = parsed?.unit?.version
  if (version !== undefined && version !== LEGACY_UNIT_VERSION) {
    return { state: 'blocked', detail: `旧库版本 ${version} 无法识别,拒绝把可能存在的历史当成空库` }
  }
  // 读出来就按目标域分好组:写回时直接扫列表,不必再逐键判粒度
  const main = []
  const minute = []
  for (const [key, row] of Object.entries(parsed?.tables?.[TABLE_BUCKETS] ?? {})) {
    if (key.startsWith(MINUTE_KEY_PREFIX)) minute.push([encodePerRecordKey(key), row])
    else main.push([encodePerRecordKey(key), row])
  }
  const sessions = Object.entries(parsed?.tables?.[TABLE_SESSIONS] ?? {}).map(([key, row]) => [encodePerRecordKey(key), row])
  const global = parsed?.global ?? {}
  return {
    state: 'read',
    buckets: { main, minute },
    sessions,
    global: {
      backfilledSessions: Array.isArray(global.backfilledSessions) ? global.backfilledSessions : [],
      liveFirstSeq: global.liveFirstSeq ?? {},
      subagentIndexVersion: global.subagentIndexVersion ?? 0,
      sessionIdFormatVersion: global.sessionIdFormatVersion ?? 0,
    },
  }
}

// 回扫游标:上一版把它单独放在 usage_stats_sessions 文件里。游标是唯一不幂等的数据,
// 丢了只会重扫,但代价是整库重读,必须一并搬过来
async function readCursorLegacySnapshot(facet, storageService) {
  if (facet === undefined) return { state: 'unavailable' }
  const parsed = readLegacySingleFile(storageService, CURSOR_DOMAIN_NAME)
  if (parsed === undefined) return { state: 'none' }
  if (parsed.broken) return { state: 'unreadable', detail: '游标文件无法解析' }
  const global = parsed?.global ?? {}
  if (!Array.isArray(global.backfilledSessions) || global.backfilledSessions.length === 0) return { state: 'none' }
  return {
    state: 'read',
    backfilledSessions: global.backfilledSessions,
    liveFirstSeq: global.liveFirstSeq ?? {},
    subagentIndexVersion: global.subagentIndexVersion ?? 0,
    sessionIdFormatVersion: global.sessionIdFormatVersion ?? 0,
  }
}

// 分钟域快照:与主库同代的单文件(usage_stats_minute.json),M 行曾被写在那里
async function readMinuteLegacySnapshot(facet, storageService) {
  if (facet === undefined) return { state: 'unavailable', main: [], minute: [] }
  const parsed = readLegacySingleFile(storageService, MINUTE_DOMAIN_NAME)
  if (parsed === undefined) return { state: 'none', main: [], minute: [] }
  if (parsed.broken) return { state: 'blocked', detail: '分钟库文件无法解析', main: [], minute: [] }
  const rows = Object.entries(parsed?.tables?.[TABLE_BUCKETS] ?? {}).map(([key, row]) => [encodePerRecordKey(key), row])
  return { state: 'read', main: [], minute: rows }
}

// 老库快照的总行数:迁移进度与结论都用它
function countSnapshotRows(snapshot) {
  return snapshot.buckets.main.length + snapshot.buckets.minute.length + snapshot.sessions.length
}


// 迁移成功后清空单文件老库:删掉行与游标、只留空骨架。
// 不清会让下次启动再判「有老库」,把空游标盖掉真实游标
function clearLegacySnapshot(storageService) {
  const path = legacyStoragesRoot(storageService)
  if (typeof path !== 'string') return true
  let cleared = true
  for (const name of [DOMAIN_NAME, MINUTE_DOMAIN_NAME, CURSOR_DOMAIN_NAME]) {
    const file = join(path, `${name}.json`)
    if (!existsSync(file)) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // 已损坏的文件不在这里处理:读不动就说明本轮迁移也没读过它
      continue
    }
    const global = parsed?.global ?? {}
    const emptied = {
      ...parsed,
      global: {
        ...global,
        backfilledSessions: [],
        liveFirstSeq: {},
      },
      tables: Object.fromEntries(Object.keys(parsed?.tables ?? {}).map((table) => [table, {}])),
    }
    try {
      writeFileSync(file, JSON.stringify(emptied))
    } catch {
      cleared = false
    }
  }
  return cleared
}

export class UsageStore {
  constructor(facility, options = {}) {
    this.now = options.now ?? Date.now
    this.retentionDays = options.retentionDays ?? (() => DEFAULT_MINUTE_RETENTION_DAYS)
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS
    // flush 行级失败上抛缝:采集器注入后接入扫描异常日志
    this.onFlushError = options.onFlushError
    // 迁移排期注入:测试用它同步控制起跑时刻,生产走默认延迟
    this.table = null
    this.sessionTable = null
    this.minuteTable = null
    this.domain = null
    this.storageService = options.storage
    this.rootOverride = options.root
    this.cursorDocument = undefined
    this.backupDocument = undefined
    this.openError = undefined
    // 游标 seen 与 liveFirstSeq 都空而已有行:启动时只标记,待本轮回扫成功读完
    // 任一会话后再清,防宿主全面拒读时每次启动清空历史;有实时边界则实时行由日志持有
    this.orphanResetPending = false
    // 旧版行键没有工作区段,按工作区过滤会整体漏掉;启动时记录,重建后归零
    this.legacyRows = 0
    this.lastPruneDay = ''
    this.markChain = Promise.resolve()
    // 分片/游标/备份的异步写盘统一串行,避免迁移或恢复与周期 flush 交叉覆盖
    this.flushChain = Promise.resolve()
    // 备份回退期间到达的样本等回退结束后再写入,避免清表窗口丢样本
    this.writeGate = undefined
    this.pending = new Map()
    // 本 boot 实时增量累积器:清表(孤儿清理/重建)会删掉本 boot 实时行,而回扫
    // 按 liveFirstSeq 跳过实时拥区间不再重放,只能由此整体重建;全程保留不清,
    // 任一步失败或清表期间新到的实时写入都留在累积器里,重试即可恢复
    this.bootLive = { buckets: new Map(), sessions: new Map() }
    // 会话索引 pending:<g>|<bucket> → { bucket, sessions:Set };seen 防同桶重复入队
    this.sessionPending = new Map()
    this.sessionSeen = new Set()
    this.flushTimer = undefined
    // 内存行已改、但分片落盘失败:待下轮只重试落盘,不重放增量
    this.storageDirty = false
    // 写前日志:进程崩溃后按日志重放未落盘变更,不再依赖宿主日志重建整库
    this.journal = undefined
    // 游标是否有未落盘变更,以及内存/磁盘各自覆盖到的日志序号
    this.cursorDirty = false
    this.cursorSeq = 0
    this.cursorSeqPersisted = 0
    // 回填会话暂存:会话完整读完后由 markSeenSessions 原子提交(数据 + 游标同一条日志)
    this.backfillBuffers = new Map()
    // ready 永远 resolve:打开失败转降级,操作按调用失败,逃逸拒绝会拖垮宿主
    // storage 是存储服务本身(非域层):只有一个用途——绕开域层的 name 独占去读老单文件库
    this.ready = this.initialize(facility, options.storage).catch((err) => {
      this.openError = err
    })
  }

  async initialize(facility, storage) {
    // 本存储按天分文件,当天只重写当天那个文件,历史文件只读。
    // 存量数据在宿主存储域里(旧版把行写在那里),启动时一次性搬进来:
    // 读旧域是单次读(毫秒级),写新存储是每天一次整份替换(一年 365 次 fsync)。
    // 搬迁放后台,ready 不等它,面板照常可用
    this.storage = await openUsageStorage(usageStoreRoot(this.rootOverride), this.now)
    this.table = this.storage.buckets
    this.sessionTable = this.storage.sessions
    this.minuteTable = this.storage.minute
    this.cursorDocument = this.storage.cursor
    this.backupDocument = this.storage.backup
    // 旧版本用 .live-dirty 标记触发整库重建;该机制已由写前日志取代,清掉遗留标记
    rmSync(join(this.storage.root, '.live-dirty'), { force: true })
    this.journal = new MutationJournal(join(this.storage.root, JOURNAL_FILE_NAME))
    this.replayJournal()
    this.legacySnapshot = await readLegacySnapshot(resolveKvFacet(storage), storage)
    const minuteLegacy = await readMinuteLegacySnapshot(resolveKvFacet(storage), storage)
    // 主域没读到但分钟域有数据:只补行,不覆盖已经读到的 global
    // (游标在迁移后会被清成空列表,这里若整体重置会把空游标当成新游标)
    if (this.legacySnapshot.state !== 'read' && minuteLegacy.state === 'read') {
      this.legacySnapshot = { state: 'read', buckets: { main: [], minute: [] }, sessions: [], global: {} }
    }
    if (this.legacySnapshot.state === 'read') this.legacySnapshot.minuteState = minuteLegacy.state
    // 行数据搬走后游标还单独住在旧域里:优先用游标域的,它才是最新的一份
    const cursorLegacy = await readCursorLegacySnapshot(resolveKvFacet(storage), storage)
    if (cursorLegacy.state === 'read') {
      if (this.legacySnapshot.state !== 'read') {
        this.legacySnapshot = { state: 'read', buckets: { main: [], minute: [] }, sessions: [], global: {} }
      }
      this.legacySnapshot.global = {
        backfilledSessions: cursorLegacy.backfilledSessions,
        liveFirstSeq: cursorLegacy.liveFirstSeq,
        subagentIndexVersion: cursorLegacy.subagentIndexVersion,
        sessionIdFormatVersion: cursorLegacy.sessionIdFormatVersion,
      }
    }
    if (this.legacySnapshot.state === 'read' && minuteLegacy.state === 'read') {
      // 主库与分钟库可能指向同一份旧文件(旧版曾把 M 行写在主库里),
      // 按行键去重,否则同一批 M 行会被搬两遍
      const known = new Set(this.legacySnapshot.buckets.minute.map(([key]) => key))
      for (const entry of minuteLegacy.minute) {
        if (known.has(entry[0])) continue
        known.add(entry[0])
        this.legacySnapshot.buckets.minute.push(entry)
      }
    }
    // 迁移过的旧目录仍然存在,只是内容被清空:此时不该再算「有老库」,
    // 否则每次启动都跑一遍空迁移,把空游标盖掉真实游标
    const legacyEmpty = this.legacySnapshot.state === 'read'
      && countSnapshotRows(this.legacySnapshot) === 0
      && (this.legacySnapshot.global.backfilledSessions ?? []).length === 0
    if (legacyEmpty) {
      this.legacySnapshot = { state: 'none', detail: '已迁移完成,旧库为空' }
      this.legacyRows = 0
    }
    this.legacyMigration = this.legacySnapshot.state === 'read'
      ? { state: 'pending-write', rows: countSnapshotRows(this.legacySnapshot), minute: minuteLegacy.state }
      : { ...this.legacySnapshot, minute: minuteLegacy.state }
    this.legacyRows = legacyEmpty ? 0 : countLegacyRows(this.table) + countLegacyRows(this.sessionTable)
    const cursor = this.readCursor()
    // 老库还没搬完时「行有、游标空」是半搬的正常形态,不能判成孤儿清掉
    const halfMigrated = ['pending', 'pending-write', 'blocked', 'failed'].includes(this.legacyMigration?.state)
    // liveFirstSeq 非空说明日志已恢复实时边界:实时区间由日志持有,不能再判成旧孤儿清掉
    this.orphanResetPending = !halfMigrated
      && (cursor?.backfilledSessions?.length ?? 0) === 0
      && Object.keys(cursor?.liveFirstSeq ?? {}).length === 0 && (
        !this.table.keys().next().done || !this.minuteTable?.keys().next().done
      )
    if (this.legacySnapshot?.state === 'read') this.migrationTask = this.scheduleLegacyMigration()
  }

  // 游标整值归一:游标文件缺失/字段不全都按空游标处理
  cursorState() {
    const current = this.readCursor() ?? {}
    return {
      backfilledSessions: Array.isArray(current.backfilledSessions) ? current.backfilledSessions : [],
      liveFirstSeq: current.liveFirstSeq ?? {},
      subagentIndexVersion: current.subagentIndexVersion ?? 0,
      sessionIdFormatVersion: current.sessionIdFormatVersion ?? 0,
    }
  }

  // 游标写入内存并记下覆盖到的日志序号;真正落盘由 flushCursor 完成
  putCursor(next, seq) {
    let failure
    try {
      this.cursorDocument.put(next)
    } catch (error) {
      // 游标写入钩子失败也要让内存与日志一致:崩溃后日志重放会把这份游标补回来
      failure = error
      this.cursorDocument.value = next
    }
    this.cursorDirty = true
    this.cursorSeq = Math.max(this.cursorSeq, seq ?? this.journal.lastSeq)
    if (failure !== undefined) throw failure
  }

  enqueueFlush(run) {
    const next = this.flushChain.then(run, run)
    this.flushChain = next.then(() => {}, () => {})
    return next
  }

  async #flushCursorNow() {
    if (!this.cursorDirty) return
    const writing = this.cursorSeq
    await this.cursorDocument.flush()
    this.cursorSeqPersisted = Math.max(this.cursorSeqPersisted, writing)
    this.cursorDirty = this.cursorSeq > this.cursorSeqPersisted
  }

  flushCursor() {
    return this.enqueueFlush(() => this.#flushCursorNow())
  }

  // 启动时重放写前日志:桶行绝对写、会话集合合并、游标按日志恢复
  replayJournal() {
    const entries = this.journal.load()
    if (entries.length === 0) return
    for (const entry of entries) {
      this.applyJournalOps(entry.ops)
      if (entry.cursor !== undefined) this.putCursor({ ...entry.cursor }, entry.seq)
      if (entry.live !== undefined) {
        const cursor = this.cursorState()
        const liveFirstSeq = { ...cursor.liveFirstSeq }
        const seq = entry.live.seq
        if (liveFirstSeq[entry.live.sid] === undefined || seq < liveFirstSeq[entry.live.sid]) liveFirstSeq[entry.live.sid] = seq
        this.putCursor({ ...cursor, liveFirstSeq }, entry.seq)
      }
      if (entry.seen !== undefined) {
        const cursor = this.cursorState()
        const seen = new Set(cursor.backfilledSessions)
        for (const id of entry.seen) seen.add(normalizeSessionId(id))
        this.putCursor({ ...cursor, backfilledSessions: [...seen] }, entry.seq)
      }
    }
    this.cursorDirty = true
    this.scheduleFlush()
  }

  // 把一条日志的操作应用到内存表(不追加日志、不经过 pending)
  applyJournalOps(ops) {
    for (const op of ops ?? []) {
      const table = op.t === 'm' ? this.minuteTable : op.t === 's' ? this.sessionTable : this.table
      if (table === undefined) continue
      if (op.del === true) {
        table.delete(op.k)
        continue
      }
      if (op.put !== undefined) {
        table.put(op.k, op.put)
        continue
      }
      if (Array.isArray(op.add)) {
        const current = table.get(op.k)
        const row = current ?? { bucket: op.bucket, workspaceId: op.workspaceId, sessions: [], subagents: [] }
        const column = op.col === 'subagents' ? 'subagents' : 'sessions'
        const merged = new Set(row[column] ?? [])
        for (const id of op.add) merged.add(id)
        table.put(op.k, { ...row, sessions: row.sessions ?? [], subagents: row.subagents ?? [], [column]: [...merged] })
      }
    }
  }

  appendJournal(entry) {
    return this.journal.append(entry)
  }

  // 迁移不能跟启动抢磁盘:宿主启动期在解压会话、灌历史,迁移是几千行带 fsync 的写。
  // 由 startMigration() 显式放行(接线方在宿主就绪并空闲后调用),面板在迁移期间
  // 照常可用——读的是新布局,这里只是推迟写入
  scheduleLegacyMigration() {
    return new Promise((resolve) => {
      this.migrationStart = () => { this.flushLegacySnapshot().then(resolve, resolve) }
    })
  }

  // 放行迁移。未挂旧库时立即返回,不改变状态
  async startMigration() {
    // 排期钩子在 ready 完成时才会装上:先等它,否则提前调用会等一个永远不会来的放行
    await this.ready
    const start = this.migrationStart
    if (start === undefined) return this.migrationPromise()
    this.migrationStart = undefined
    start()
    return this.migrationPromise()
  }

  // 把启动时读到的老库快照写进新布局,写完再清老库。整个流程在后台:
  // 每行一次 fsync,几千行要几分钟,不能挡住 ready。写与清都以落盘键 upsert,
  // 中途中断后下次启动重读老库重来,不会重复计数
  async flushLegacySnapshot() {
    const snapshot = this.legacySnapshot
    const total = countSnapshotRows(snapshot)
    try {
      let done = 0
      const write = async (table, entries) => {
        // 旧库的行键是 per-record 编码键(为文件系统安全编码),新存储按逻辑键存:
        // 不还原会写出两套键形态,同一份数据在表里出现两次
        const rows = entries.map(([key, row]) => [decodePerRecordKey(key), row])
        const tableId = table === this.table ? 'b' : table === this.minuteTable ? 'm' : 's'
        // 分批写:每批先记写前日志再改内存,崩溃后按日志幂等恢复
        for (let i = 0; i < rows.length; i += LEGACY_WRITE_CONCURRENCY) {
          const batch = rows.slice(i, i + LEGACY_WRITE_CONCURRENCY)
          this.appendJournal({ ops: batch.map(([key, row]) => ({ t: tableId, k: key, put: row })) })
          for (const [key, row] of batch) table.put(key, row)
          done += batch.length
          this.legacyMigration = { state: 'pending-write', rows: total, done }
        }
      }
      await write(this.table, snapshot.buckets.main)
      await write(this.requireSessionTable(), snapshot.sessions)
      if (this.minuteTable !== undefined) await write(this.minuteTable, snapshot.buckets.minute)
      const cursor = snapshot.global
      await this.writeGlobal(cursor.backfilledSessions ?? [], cursor.liveFirstSeq ?? {}, cursor.subagentIndexVersion ?? 0, cursor.sessionIdFormatVersion ?? 0)
      // 先落盘再清旧域:中途失败下次启动重读旧域重来,行按键覆盖不重复计数
      await this.flushAll()
      const cleared = clearLegacySnapshot(this.storageService)
      this.legacyMigration = cleared
        ? { state: 'migrated', rows: total, minute: snapshot.minuteState }
        : { state: 'migrated-unswept', rows: total, minute: snapshot.minuteState, detail: 'legacy unit could not be cleared; it is re-read on next start' }
    } catch (err) {
      // 不清老库:下次启动重读重来,已写入的行按落盘键覆盖,幂等
      this.legacyMigration = { state: 'failed', rows: total, detail: err instanceof Error ? err.message : String(err) }
    }
  }

  get degradation() {
    return this.openError
  }

  async readyPromise() {
    await this.ready
  }

  // 等后台老库迁移跑完。面板不必等它(迁移期间照常可读),但升级用例、
  // 以及需要在迁移结论上做判断的调用方要等
  async migrationPromise() {
    await this.ready
    await this.migrationTask
    return this.legacyMigration
  }

  readCursor() {
    return this.cursorDocument?.get()
  }

  degradedError() {
    const detail = this.openError instanceof Error ? this.openError.message : String(this.openError)
    return new Error(`usage store degraded (domain unavailable: ${detail})`)
  }

  requireTable() {
    if (this.openError !== undefined) throw this.degradedError()
    return this.table
  }

  requireSessionTable() {
    if (this.openError !== undefined) throw this.degradedError()
    return this.sessionTable
  }

  requireCursor() {
    if (this.openError !== undefined) throw this.degradedError()
    return this.readCursor() ?? {}
  }

  // 样本先写写前日志,再合并进 pending。日志是崩溃恢复的依据,不再依赖宿主日志整库重建。
  // 入队按档保留资格过滤(F14):超出该档留存期的样本不写入。
  // options.live 标记实时路径写入:额外累积进本 boot 累积器,供清表后整体回填;
  // options.liveSession/liveSeq 标明样本来自哪个会话的哪个事件,崩溃后据此恢复回扫边界。
  // options.backfillSession 标记回填路径:样本暂存在会话缓冲区,由 markSeenSessions 原子提交。
  async record(sample, options = {}) {
    await this.ready
    if (this.writeGate !== undefined) await this.writeGate
    this.requireTable()
    const nowMs = this.now()
    const model = sample.turn ? MODEL_TURNS : sample.model ? sample.model : MODEL_UNKNOWN
    const provider = sample.turn ? PROVIDER_UNSET : providerOf(model)
    const workspaceId = normalizeWorkspaceId(options.workspaceId)
    const delta = deltaOf(sample, nowMs)
    const targets = []
    for (const [g, bucketOf] of GRANULARITIES) {
      // 分钟域不可用时分钟档入队只会每轮 flush 失败、滑出留存期后被静默丢弃,
      // 不如入队时就跳过:丢掉的行数与实时视图本来就一致
      if (g === GRANULARITY_MINUTE && this.minuteTable === undefined) continue
      const bucket = bucketOf(sample.time)
      if (!withinRetention(g, bucket, nowMs, this.retentionDays())) continue
      targets.push({ g, bucket, key: rowKey(g, workspaceId, bucket, provider, model), entry: { ...delta, workspaceId, bucket, provider, model } })
    }
    if (targets.length === 0) return
    if (options.backfillSession !== undefined) {
      const buffer = this.#backfillBuffer(options.backfillSession)
      for (const { key, entry } of targets) {
        const existing = buffer.buckets.get(key)
        buffer.buckets.set(key, existing ? addDelta(existing, entry) : entry)
      }
      return
    }
    const plans = []
    const ops = []
    for (const { g, bucket, key, entry } of targets) {
      const existing = this.pending.get(key)
      const nextPending = existing ? addDelta(existing, entry) : entry
      const table = g === GRANULARITY_MINUTE ? this.minuteTable : this.table
      const base = table.get(key) ?? emptyRow(bucket, workspaceId, provider, model, nowMs)
      plans.push({ key, nextPending, entry })
      ops.push({ t: g === GRANULARITY_MINUTE ? 'm' : 'b', k: key, put: addDelta(base, nextPending) })
    }
    const origin = this.#liveOrigin(options)
    this.appendJournal(this.#withLiveOrigin({ ops }, origin))
    for (const { key, nextPending, entry } of plans) {
      this.pending.set(key, nextPending)
      if (options.live === true) this.accumulateBootLive(key, entry)
    }
    this.#noteLiveOrigin(origin)
    this.scheduleFlush()
  }

  accumulateBootLive(key, entry) {
    const existing = this.bootLive.buckets.get(key)
    this.bootLive.buckets.set(key, existing ? addDelta(existing, entry) : entry)
  }

  #backfillBuffer(sessionId) {
    const id = normalizeSessionId(sessionId)
    let buffer = this.backfillBuffers.get(id)
    if (buffer === undefined) {
      buffer = { buckets: new Map(), sessions: new Map() }
      this.backfillBuffers.set(id, buffer)
    }
    return buffer
  }

  // 回填会话失败/中止时丢弃暂存,下次重扫从零开始
  discardBackfillSession(sessionId) {
    this.backfillBuffers.delete(normalizeSessionId(sessionId))
  }

  // 只有边界实际下降才让条目带游标效果,否则没有游标变更的实时条目也能随数据落盘轮转
  #liveOrigin(options) {
    if (options.live !== true || typeof options.liveSession !== 'string' || options.liveSession === '') return undefined
    const sid = normalizeSessionId(options.liveSession)
    const seq = typeof options.liveSeq === 'number' ? options.liveSeq : -1
    const current = this.cursorState().liveFirstSeq?.[sid]
    if (current !== undefined && current <= seq) return undefined
    return { sid, seq }
  }

  #withLiveOrigin(entry, origin) {
    if (origin !== undefined) entry.live = origin
    return entry
  }

  // 实时来源的会话序号并入游标:回扫只重放该序号之前的历史,实时段由日志承载
  #noteLiveOrigin(origin) {
    if (origin === undefined) return
    const cursor = this.cursorState()
    this.putCursor({ ...cursor, liveFirstSeq: { ...cursor.liveFirstSeq, [origin.sid]: origin.seq } }, this.journal.lastSeq)
  }

  // 会话索引:桶内去重的会话 id,主会话与子 agent 派生会话分列。重复记录由
  // 内存 seen 短路,跨 boot 由行内 set 合并兜底;小时档超保留期只落天档。
  // options.live 同 record;options.subagent 决定写入哪一列;
  // options.backfillSession 标记回填暂存,由 markSeenSessions 原子提交
  async recordSession(sessionId, time, options = {}) {
    const normalized = normalizeSessionId(sessionId)
    if (typeof normalized !== 'string' || normalized === '' || !Number.isFinite(time)) return
    await this.ready
    if (this.writeGate !== undefined) await this.writeGate
    this.requireSessionTable()
    const nowMs = this.now()
    const workspaceId = normalizeWorkspaceId(options.workspaceId)
    const column = options.subagent === true ? 'subagents' : 'sessions'
    const targets = []
    for (const [g, bucketOf] of SESSION_GRANULARITIES) {
      const bucket = bucketOf(time)
      if (!sessionWithinRetention(g, bucket, nowMs)) continue
      targets.push({ g, bucket, key: sessionKey(g, workspaceId, bucket), seenKey: `${g}|${workspaceId}|${bucket}|${normalized}` })
    }
    if (targets.length === 0) return
    if (options.backfillSession !== undefined) {
      const buffer = this.#backfillBuffer(options.backfillSession)
      for (const { key, bucket } of targets) {
        let entry = buffer.sessions.get(key)
        if (entry === undefined) {
          entry = { bucket, workspaceId, sessions: new Set(), subagents: new Set() }
          buffer.sessions.set(key, entry)
        }
        entry[column].add(normalized)
      }
      return
    }
    const plans = targets.filter(({ seenKey }) => !this.sessionSeen.has(seenKey))
    if (plans.length === 0) return
    const ops = plans.map(({ key, bucket }) => ({ t: 's', k: key, bucket, workspaceId, col: column, add: [normalized] }))
    const origin = this.#liveOrigin(options)
    this.appendJournal(this.#withLiveOrigin({ ops }, origin))
    for (const { bucket, key, seenKey } of plans) {
      this.sessionSeen.add(seenKey)
      const existing = this.sessionPending.get(key)
      if (existing !== undefined) existing[column].add(normalized)
      else {
        const entry = { bucket, workspaceId, sessions: new Set(), subagents: new Set() }
        entry[column].add(normalized)
        this.sessionPending.set(key, entry)
      }
      if (options.live === true) {
        let live = this.bootLive.sessions.get(key)
        if (live === undefined) {
          live = { bucket, workspaceId, sessions: new Set(), subagents: new Set() }
          this.bootLive.sessions.set(key, live)
        }
        live[column].add(normalized)
      }
    }
    this.#noteLiveOrigin(origin)
    this.scheduleFlush()
  }

  scheduleFlush() {
    if (this.flushTimer !== undefined) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushNow()
    }, this.flushIntervalMs)
  }

  hasUnsavedWork() {
    return this.pending.size > 0
      || this.sessionPending.size > 0
      || this.storageDirty
      || this.cursorDirty
      || (this.journal !== undefined && this.journal.entries.length > 0)
      || (this.storage !== undefined && (
        this.storage.buckets.dirty.size > 0
        || this.storage.minute.dirty.size > 0
        || this.storage.sessions.dirty.size > 0
      ))
  }

  // pending 批量落盘:每脏行一次原子读改写,失败的行并回 pending 下轮重试;
  // 数据与游标都落盘后才轮转写前日志;与游标写同链串行
  flushNow() {
    const run = this.markChain.then(async () => {
      await this.ready
      if (!this.hasUnsavedWork()) return
      try {
        await this.flushBatch()
      } catch (err) {
        this.onFlushError?.(err)
        // applyDelta 失败已重排回 pending;分片落盘失败则保留脏标记,两者都需下轮重试
        // 打开失败降级时没有可重试的表,不排无限重试
        if (this.table !== undefined) this.scheduleFlush()
      }
    })
    this.markChain = run.then(() => {}, () => {})
    return run
  }

  async #flushBatchNow() {
    await this.pruneOncePerDay()
    const seqAtFlush = this.journal?.lastSeq ?? 0
    await this.flushBuckets()
    await this.flushSessions()
    this.storageDirty = false
    await this.#flushCursorNow()
    this.journal?.rotate(seqAtFlush, this.cursorSeqPersisted)
  }

  flushBatch() {
    return this.enqueueFlush(() => this.#flushBatchNow())
  }

  async flushBuckets() {
    this.requireTable()
    const batch = this.pending
    this.pending = new Map()
    const failures = []
    for (const [key, entry] of batch) {
      // 重排前复核保留资格(F14):失败重试期间样本可能已滑出留存期,不再重排
      const g = bucketGranularityOf(key)
      try {
        this.applyDeltaSync(key, entry)
      } catch (err) {
        if (withinRetention(g, entry.bucket, this.now(), this.retentionDays())) {
          const existing = this.pending.get(key)
          this.pending.set(key, existing ? addDelta(existing, entry) : entry)
        }
        failures.push(err)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'usage store flush failed')
    // applyDelta 只改内存分片;真正落盘在每个脏分片一次整份替换
    try {
      await this.storage.buckets.flush()
      await this.storage.minute.flush()
    } catch (err) {
      this.storageDirty = true
      throw err
    }
  }

  async flushSessions() {
    if (this.sessionPending.size === 0 && !this.storageDirty && this.storage.sessions.dirty.size === 0) return
    const table = this.requireSessionTable()
    const batch = this.sessionPending
    this.sessionPending = new Map()
    const failures = []
    for (const [key, entry] of batch) {
      // 重排前复核保留资格:重试窗口内小时桶可能已滑出留存期
      const g = logicalKey(key).startsWith(DAILY_KEY_PREFIX) ? GRANULARITY_DAILY : GRANULARITY_HOURLY
      try {
        this.applySessionEntrySync(table, key, entry)
      } catch (err) {
        if (sessionWithinRetention(g, entry.bucket, this.now())) {
          const existing = this.sessionPending.get(key)
          if (existing !== undefined) mergeSessionEntry(existing, entry)
          else this.sessionPending.set(key, entry)
        }
        failures.push(err)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'usage store session flush failed')
    try {
      await this.storage.sessions.flush()
    } catch (err) {
      this.storageDirty = true
      throw err
    }
  }

  applySessionEntrySync(table, key, entry) {
    const apply = (current) => ({
      bucket: entry.bucket,
      workspaceId: entry.workspaceId,
      sessions: mergeSessionIds(current?.sessions, entry.sessions),
      subagents: mergeSessionIds(current?.subagents, entry.subagents),
    })
    if (table.get(key) === undefined) {
      table.put(key, apply(undefined))
      return
    }
    table.update(key, apply)
  }

  // 分钟行落在独立域:按键前缀分派,主域只留 D/H
  tableFor(key) {
    return logicalKey(key).startsWith(MINUTE_KEY_PREFIX) ? this.minuteTable : this.table
  }
  requireTableFor(key) {
    const table = this.tableFor(key)
    if (table === undefined) throw new Error(`usage store: no table for '${key}' (minute domain unavailable)`)
    return table
  }

  // 把一条 pending 增量并入内存表(同步,flush 期间不会被并发 record 穿插)
  applyDeltaSync(key, delta) {
    const table = this.requireTableFor(key)
    const apply = (current) => addDelta(current ?? emptyRow(delta.bucket, delta.workspaceId, delta.provider, delta.model, delta.lastSeen), delta)
    // 先看内存表:新行(分钟档每 10 分钟换一批键)占多数,走 update 会先因缺键报错
    // 再 put 再 update,是两次 fsync。内存表在启动时已 loadAll 全量,查表即准
    if (table.get(key) === undefined) {
      table.put(key, apply(undefined))
      return
    }
    try {
      table.update(key, apply)
    } catch (err) {
      if (!isMissingRecord(err)) throw err
      // 内存视图过期(并发删行等)才会走到这里:补写一次即可,不再 update 第二遍
      table.put(key, apply(undefined))
    }
  }

  async pruneOncePerDay() {
    const today = dayKey(this.now())
    if (today === this.lastPruneDay) return
    try {
      await this.pruneMinutes()
      await this.pruneHours()
      // 只有清理成功才记账:失败时留空的 lastPruneDay,下一次 flush 重试而不是漏一整天
      this.lastPruneDay = today
    } catch {
      // 清理失败不阻断写入
    }
  }

  // days = 0 表示禁用分钟桶:全量清理而非按窗口保留
  async pruneMinutes(days = this.retentionDays()) {
    await this.ready
    const retention = clampMinuteRetentionDays(days)
    const cutoff = retention === 0 ? null : minuteKey(this.now() - retention * DAY_MS)
    const expired = (existing) => existing !== undefined && (cutoff === null || existing.bucket < cutoff)
    // 分钟内行现在只落分钟域;但拆分前的版本把 M 行也写在主域,那些遗留行
    // 不在 minuteTable 里,只清分钟域会让它们永久驻留
    const stray = this.table === undefined
      ? []
      : [...this.table.keys()].filter((key) => logicalKey(key).startsWith(MINUTE_KEY_PREFIX) && expired(this.table.get(key)))
    const table = this.minuteTable
    const expiredMinutes = table === undefined ? [] : [...table.keys()].filter((key) => expired(table.get(key)))
    const ops = [
      ...stray.map((key) => ({ t: 'b', k: key, del: true })),
      ...expiredMinutes.map((key) => ({ t: 'm', k: key, del: true })),
    ]
    if (ops.length === 0) return
    this.appendJournal({ ops })
    if (stray.length > 0) this.table.deleteMany(stray)
    if (expiredMinutes.length > 0) table.deleteMany(expiredMinutes)
    this.scheduleFlush()
  }

  // 小时桶保留期固定,无配置项;会话索引小时行同窗口清理
  async pruneHours() {
    await this.ready
    const table = this.requireTable()
    const cutoff = hourKey(this.now() - HOUR_RETENTION_DAYS * DAY_MS)
    // 先收集再删:entries() 是生成器,边遍历边删会跳过后续元素
    const expiredBuckets = [...table.entries()]
      .filter(([key, existing]) => key.startsWith(HOUR_KEY_PREFIX) && existing.bucket < cutoff)
      .map(([key]) => key)
    const sessions = this.requireSessionTable()
    const expiredSessions = [...sessions.entries()]
      .filter(([key, existing]) => key.startsWith(HOUR_KEY_PREFIX) && existing.bucket < cutoff)
      .map(([key]) => key)
    const ops = [
      ...expiredBuckets.map((key) => ({ t: 'b', k: key, del: true })),
      ...expiredSessions.map((key) => ({ t: 's', k: key, del: true })),
    ]
    if (ops.length === 0) return
    this.appendJournal({ ops })
    if (expiredBuckets.length > 0) table.deleteMany(expiredBuckets)
    if (expiredSessions.length > 0) sessions.deleteMany(expiredSessions)
    this.scheduleFlush()
  }

  async rangeRows(g, from, to, workspaceId) {
    await this.flushNow()
    await this.ready
    const table = g === GRANULARITY_MINUTE ? this.minuteTable : this.requireTable()
    if (table === undefined) return []
    const prefix = `${g}|`
    const matched = []
    for (const [key, existing] of table.entries()) {
      if (!logicalKey(key).startsWith(prefix)) continue
      if (workspaceId && existing.workspaceId !== workspaceId) continue
      if (existing.bucket >= from && existing.bucket <= to) matched.push(existing)
    }
    return matched
  }

  // 会话索引窗口行:与 rangeRows 同构,读前先落 pending 保证读己之写
  async sessionRangeRows(g, from, to, workspaceId) {
    await this.flushNow()
    await this.ready
    const table = this.requireSessionTable()
    const prefix = `${g}|`
    const matched = []
    for (const [key, existing] of table.entries()) {
      if (!logicalKey(key).startsWith(prefix)) continue
      if (workspaceId && existing.workspaceId !== workspaceId) continue
      if (existing.bucket >= from && existing.bucket <= to) matched.push(existing)
    }
    return matched
  }

  // 主会话数按工作区分组:索引只写真实会话,合成目录门槛用它而不是 token 行数
  async sessionWorkspaceCounts() {
    await this.flushNow()
    await this.ready
    const counts = new Map()
    if (this.sessionTable === undefined) return counts
    for (const [, row] of this.sessionTable.entries()) {
      const workspaceId = typeof row.workspaceId === 'string' && row.workspaceId !== '' ? row.workspaceId : WORKSPACE_UNKNOWN
      const sessions = counts.get(workspaceId)
      if (sessions === undefined) counts.set(workspaceId, new Set(row.sessions ?? []))
      else for (const id of row.sessions ?? []) sessions.add(id)
    }
    return new Map([...counts].map(([workspaceId, sessions]) => [workspaceId, sessions.size]))
  }

  // 已删除工作区只剩历史行/索引,列表端点用它把缺失 id 一并交付
  async workspaceIds() {
    await this.flushNow()
    await this.ready
    const ids = new Set()
    for (const [, row] of this.requireTable().entries()) {
      if (typeof row.workspaceId === 'string' && row.workspaceId !== '') ids.add(row.workspaceId)
    }
    if (this.sessionTable !== undefined) {
      for (const [, row] of this.sessionTable.entries()) {
        if (typeof row.workspaceId === 'string' && row.workspaceId !== '') ids.add(row.workspaceId)
      }
    }
    return [...ids]
  }

  // 补扫判定:有历史用量但无会话索引 = 旧版本数据,需要一次性补建索引
  hasSessionRows() {
    return this.sessionTable !== undefined && this.sessionTable.size > 0
  }

  dataStatus() {
    return { legacyRows: this.legacyRows, legacyMigration: this.legacyMigration }
  }

  hasBucketRows() {
    return (this.table !== undefined && this.table.size > 0) || (this.minuteTable !== undefined && this.minuteTable.size > 0)
  }

  async seenSessions() {
    await this.ready
    return new Set(this.readCursor()?.backfilledSessions ?? [])
  }

  async liveSequences() {
    await this.ready
    return new Map(Object.entries(this.readCursor()?.liveFirstSeq ?? {}))
  }

  markSeenSessions(ids) {
    return this.enqueueGlobalWrite(async () => {
      const cursor = this.requireCursor()
      // 游标与回扫目标必须同一 id 形态,否则永远不相交,每轮 boot 全量重扫
      const incoming = [...new Set([...ids].map(normalizeSessionId))]
      const ops = []
      const bucketPlan = new Map()
      const sessionPlan = new Map()
      // 回填样本按会话暂存,这里与会话 seen 标记写进同一条日志:崩溃后要么都生效,要么都回扫
      for (const id of incoming) {
        const buffer = this.backfillBuffers.get(id)
        if (buffer === undefined) continue
        this.backfillBuffers.delete(id)
        for (const [key, entry] of buffer.buckets) {
          const existing = bucketPlan.get(key) ?? this.pending.get(key)
          const nextPending = existing ? addDelta(existing, entry) : entry
          bucketPlan.set(key, nextPending)
          const table = this.requireTableFor(key)
          const base = table.get(key) ?? emptyRow(entry.bucket, entry.workspaceId, entry.provider, entry.model, entry.lastSeen)
          ops.push({ t: logicalKey(key).startsWith(MINUTE_KEY_PREFIX) ? 'm' : 'b', k: key, put: addDelta(base, nextPending) })
        }
        for (const [key, entry] of buffer.sessions) {
          const tableRow = this.requireSessionTable().get(key)
          const pendingEntry = sessionPlan.get(key) ?? this.sessionPending.get(key)
          const sessions = new Set([...(tableRow?.sessions ?? []), ...(pendingEntry?.sessions ?? []), ...entry.sessions])
          const subagents = new Set([...(tableRow?.subagents ?? []), ...(pendingEntry?.subagents ?? []), ...entry.subagents])
          const planned = { bucket: entry.bucket, workspaceId: entry.workspaceId, sessions, subagents }
          sessionPlan.set(key, planned)
          ops.push({ t: 's', k: key, put: { bucket: entry.bucket, workspaceId: entry.workspaceId, sessions: [...sessions], subagents: [...subagents] } })
        }
      }
      const seen = new Set(cursor.backfilledSessions ?? [])
      const added = []
      for (const id of incoming) {
        if (seen.has(id)) continue
        seen.add(id)
        added.push(id)
      }
      // 没有新 id 且无回填数据时不写,避免空写日志与游标
      if (added.length === 0 && ops.length === 0) return
      const seq = this.appendJournal({ ops, ...(added.length > 0 ? { seen: added } : {}) })
      for (const [key, nextPending] of bucketPlan) this.pending.set(key, nextPending)
      for (const [key, planned] of sessionPlan) {
        const entry = { bucket: planned.bucket, workspaceId: planned.workspaceId, sessions: planned.sessions, subagents: planned.subagents }
        const existing = this.sessionPending.get(key)
        if (existing !== undefined) mergeSessionEntry(existing, entry)
        else this.sessionPending.set(key, entry)
      }
      if (added.length > 0) {
        this.putCursor({ ...this.cursorState(), backfilledSessions: [...seen] }, seq)
        // 游标立即落盘:它是唯一不可从日志重建的加速状态;失败时日志保留,启动重放补齐
        await this.flushCursor()
      }
      this.scheduleFlush()
    })
  }

  // 子会话索引就绪版本:补建完成前面板不展示子代理计数,避免把未索引显示成 0
  subagentIndexVersion() {
    return this.readCursor()?.subagentIndexVersion ?? 0
  }

  // 一次性把索引列、游标与实时边界的会话 id 归一到带前缀形态;混合形态会让
  // 同一会话计两次、游标永不命中目标集(每轮 boot 全量重扫)
  async migrateSessionIdFormat() {
    await this.ready
    if ((this.readCursor()?.sessionIdFormatVersion ?? 0) >= SESSION_ID_FORMAT_VERSION) return false
    const table = this.requireSessionTable()
    const ops = []
    const updates = []
    for (const key of [...table.keys()]) {
      const row = table.get(key)
      if (row === undefined) continue
      // pending 里的新增尚未并入表:绝对写要与日志后续重放一致,先把它们并进来
      const pendingEntry = this.sessionPending.get(key)
      const sessions = [...new Set([...(row.sessions ?? []), ...(pendingEntry?.sessions ?? [])].map(normalizeSessionId))]
      const subagents = [...new Set([...(row.subagents ?? []), ...(pendingEntry?.subagents ?? [])].map(normalizeSessionId))]
      const sameSessions = sessions.length === (row.sessions ?? []).length
      const sameSubagents = subagents.length === (row.subagents ?? []).length
      if (sameSessions && sameSubagents) continue
      const next = { ...row, sessions, subagents }
      ops.push({ t: 's', k: key, put: next })
      updates.push([key, next])
    }
    if (ops.length > 0) {
      this.appendJournal({ ops })
      for (const [key, row] of updates) table.put(key, row)
      this.scheduleFlush()
    }
    await this.enqueueGlobalWrite(async () => {
      const cursor = this.readCursor() ?? {}
      const seen = [...new Set((cursor.backfilledSessions ?? []).map(normalizeSessionId))]
      const live = {}
      for (const [id, seq] of Object.entries(cursor.liveFirstSeq ?? {})) {
        const key = normalizeSessionId(id)
        if (live[key] === undefined || seq < live[key]) live[key] = seq
      }
      await this.writeGlobal(seen, live, cursor.subagentIndexVersion ?? 0, SESSION_ID_FORMAT_VERSION)
    })
    return true
  }

  markSubagentIndexed(version = SUBAGENT_INDEX_VERSION) {
    return this.enqueueGlobalWrite(async () => {
      const cursor = this.requireCursor()
      if ((cursor.subagentIndexVersion ?? 0) === version) return
      await this.writeGlobal(cursor.backfilledSessions ?? [], cursor.liveFirstSeq ?? {}, version, cursor.sessionIdFormatVersion ?? 0)
    })
  }

  markLiveSequences(entries) {
    return this.enqueueGlobalWrite(async () => {
      const cursor = this.requireCursor()
      const merged = { ...(cursor.liveFirstSeq ?? {}) }
      let changed = false
      for (const [id, seq] of entries) {
        const key = normalizeSessionId(id)
        if (merged[key] === undefined || seq < merged[key]) {
          merged[key] = seq
          changed = true
        }
      }
      if (!changed) return
      await this.writeGlobal(cursor.backfilledSessions ?? [], merged, cursor.subagentIndexVersion ?? 0, cursor.sessionIdFormatVersion ?? 0)
    })
  }

  // 清表事务的操作列表:主表、会话表与分钟表全删(分钟行在独立文件,必须一并清空)
  wipeOps() {
    const ops = []
    const planned = new Set()
    const push = (t, k) => {
      const id = `${t}|${k}`
      if (planned.has(id)) return
      planned.add(id)
      ops.push({ t, k, del: true })
    }
    for (const key of this.requireTable().keys()) push('b', key)
    for (const key of this.pending.keys()) push(logicalKey(key).startsWith(MINUTE_KEY_PREFIX) ? 'm' : 'b', key)
    for (const key of this.requireSessionTable().keys()) push('s', key)
    for (const key of this.sessionPending.keys()) push('s', key)
    if (this.minuteTable !== undefined) {
      for (const key of this.minuteTable.keys()) push('m', key)
    }
    return ops
  }

  // 实时累积器 → 绝对行事务:清表后写回,重复重放结果不变
  #liveOps(bucketEntries, sessionEntries) {
    const ops = []
    for (const [key, entry] of bucketEntries) {
      const isMinute = logicalKey(key).startsWith(MINUTE_KEY_PREFIX)
      const table = isMinute ? this.minuteTable : this.table
      if (table === undefined) continue
      const base = emptyRow(entry.bucket, entry.workspaceId, entry.provider, entry.model, entry.lastSeen)
      ops.push({ t: isMinute ? 'm' : 'b', k: key, put: addDelta(base, entry) })
    }
    for (const [key, entry] of sessionEntries) {
      ops.push({
        t: 's',
        k: key,
        put: { bucket: entry.bucket, workspaceId: entry.workspaceId, sessions: [...entry.sessions], subagents: [...entry.subagents] },
      })
    }
    return ops
  }

  bootLiveOps() {
    return this.#liveOps(this.bootLive.buckets, this.bootLive.sessions)
  }

  // 清表事务:清表与游标重置写进同一条日志并同步应用到内存;事务之前的 pending
  // 已由调用方落盘(实时增量同时留在累积器里),这里清空后由事务内绝对行覆盖
  settleWipe(ops, cursorNext) {
    const seq = this.appendJournal({ ops, cursor: cursorNext })
    this.pending = new Map()
    this.sessionPending = new Map()
    this.applyJournalOps(ops)
    this.putCursor({ ...cursorNext }, seq)
    this.sessionSeen.clear()
    for (const [key, entry] of this.bootLive.sessions) {
      const logical = logicalKey(key)
      for (const id of entry.sessions) this.sessionSeen.add(`${logical}|${id}`)
      for (const id of entry.subagents) this.sessionSeen.add(`${logical}|${id}`)
    }
    this.legacyRows = 0
  }

  // 清理启动时发现的半写孤儿行:仅当本轮回扫已成功读完至少一个会话才调用。
  // 清理与游标写同链串行,保留 liveFirstSeq 边界。
  // 清表会连本 boot 实时行一起删掉,而回扫对实时拥区间跳过重放:清完按累积器
  // 整体重建;累积器不清,writeGlobal/落盘任一步失败后重试仍能恢复
  async clearOrphanRows() {
    if (!this.orphanResetPending) return false
    await this.enqueueGlobalWrite(() => this.enqueueFlush(async () => {
      await this.#flushBatchNow()
      const cursor = this.cursorState()
      // 清表连带删掉子会话索引:版本归零,由后续回扫重建后再标记
      const ops = [...this.wipeOps(), ...this.bootLiveOps()]
      this.settleWipe(ops, { ...cursor, backfilledSessions: [], subagentIndexVersion: 0, sessionIdFormatVersion: 0 })
      await this.#flushBatchNow()
    }))
    this.orphanResetPending = false
    return true
  }

  reset(boundaries) {
    return this.enqueueGlobalWrite(() => this.enqueueFlush(async () => {
      await this.#flushBatchNow()
      // 清空前快照到备份域:重建丢数据(规则缺陷/中断/口径变化)可整体回退;
      // 备份快照先落盘,写不进去就不清表(保住现态,不拿无恢复点的清空冒险)
      await this.snapshotToBackup()
      const liveFirstSeq = {}
      if (boundaries) for (const [id, seq] of boundaries) liveFirstSeq[id] = seq
      // 重建只重放 [0,watermark),实时拥区间由累积器整体回填;累积器不清,
      // 快照/清表/落盘任一步失败后重试仍能恢复
      const ops = [...this.wipeOps(), ...this.bootLiveOps()]
      this.settleWipe(ops, { backfilledSessions: [], liveFirstSeq, subagentIndexVersion: 0, sessionIdFormatVersion: 0 })
      await this.#flushBatchNow()
      this.orphanResetPending = false
    }))
  }

  // 当前全量(表行 + 会话索引 + 游标 + 时刻)写入备份域,覆盖旧备份:恢复点恒为最近一次清空/恢复前。
  // 整份放进一次 global 写:single 布局逐行 put 是整份重发布,行数与写量成平方关系。
  // 备份域未挂载时跳过;写入或落盘失败则抛错,由调用方中止清表
  async snapshotToBackup() {
    if (this.backupDocument === undefined) return
    const cursor = this.readCursor() ?? {}
    const rows = {}
    const push = (key, row) => {
      const grain = logicalKey(key).split('|', 1)[0]
      ;(rows[grain] ??= {})[key] = row
    }
    for (const [key, row] of this.requireTable().entries()) push(key, row)
    // 行按粒度分布在主域与分钟域两个文件:备份统一存一处,任一域漏备份都会让回退丢数据
    if (this.minuteTable !== undefined) for (const [key, row] of this.minuteTable.entries()) push(key, row)
    this.backupDocument.put({
      backfilledSessions: cursor.backfilledSessions ?? [],
      liveFirstSeq: cursor.liveFirstSeq ?? {},
      subagentIndexVersion: cursor.subagentIndexVersion ?? 0,
      sessionIdFormatVersion: cursor.sessionIdFormatVersion ?? 0,
      takenAt: this.now(),
      rows,
      sessionRows: Object.fromEntries(this.requireSessionTable().entries()),
    })
    // 恢复点必须先落盘:清表后重启若备份还在内存里,回退点就丢了
    await this.backupDocument.flush()
  }

  // 备份写回主域;当前态先入备份(恢复动作自身可回退),故必须先取备份内容
  // 再覆盖备份域;返回快照时刻与回写行数
  async restoreFromBackup() {
    return this.enqueueGlobalWrite(() => {
      let releaseGate
      this.writeGate = new Promise((resolve) => { releaseGate = resolve })
      return this.enqueueFlush(async () => {
        try {
      if (this.backupDocument === undefined) throw new Error('usage backup unavailable')
      // 资格必须在队列内复核:调用时刻与真正执行时刻之间,排在链上的 reset 可能已经
      // 用"刚重建后的空状态"覆盖了快照,那时回退等于把用户退到空库
      if (!this.backupInfo().available) throw new Error('usage backup snapshot unavailable')
      await this.#flushBatchNow()
      // 备份里的键来自任意历史版本(未编码原样键或已编码落盘键),写回前一律归一:
      // 原样键含 | / 会被 assertSafeKey 拒绝,而那时主域已被清空
      const saved = this.backupDocument.get()
      const savedRows = Object.entries(saved?.rows ?? {}).flatMap(([, bucket]) => Object.entries(bucket))
      const savedMinute = savedRows.filter(([key]) => logicalKey(key).startsWith(MINUTE_KEY_PREFIX))
      const savedMain = savedRows.filter(([key]) => !logicalKey(key).startsWith(MINUTE_KEY_PREFIX))
      const savedSessions = Object.entries(saved?.sessionRows ?? {})
      await this.snapshotToBackup()
      const ops = [...this.wipeOps()]
      for (const [key, row] of savedMain) ops.push({ t: 'b', k: logicalKey(key), put: row })
      for (const [key, row] of savedMinute) ops.push({ t: 'm', k: logicalKey(key), put: row })
      for (const [key, row] of savedSessions) ops.push({ t: 's', k: logicalKey(key), put: row })
      const cursorNext = {
        backfilledSessions: saved?.backfilledSessions ?? [],
        liveFirstSeq: saved?.liveFirstSeq ?? {},
        subagentIndexVersion: saved?.subagentIndexVersion ?? 0,
        sessionIdFormatVersion: saved?.sessionIdFormatVersion ?? 0,
      }
      this.appendJournal({ ops, cursor: cursorNext })
      this.pending = new Map()
      this.sessionPending = new Map()
      this.applyJournalOps(ops)
      this.putCursor(cursorNext)
      this.legacyRows = countLegacyRows(this.requireTable()) + countLegacyRows(this.requireSessionTable())
      this.sessionSeen.clear()
      // 恢复只写主域与游标域,不能再动备份域:takenAt 是回退点,被清掉等于丢失回退能力
      this.orphanResetPending = false
      await this.#flushBatchNow()
      return { takenAt: saved?.takenAt, rows: savedMain.length + savedMinute.length }
        } finally {
          this.writeGate = undefined
          releaseGate()
        }
      })
    })
  }

  // 备份元信息:available=false 表示无回退点(从未重建/备份域不可用)
  backupInfo() {
    if (this.backupDocument === undefined) return { available: false }
    const saved = this.backupDocument.get()
    const rows = Object.values(saved?.rows ?? {}).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0)
    const sessionRows = Object.keys(saved?.sessionRows ?? {}).length
    return {
      // 时刻与数据必须一起在:只有 takenAt 没有行的是写了一半的快照,回退等于清空
      available: typeof saved?.takenAt === 'number' && Number.isFinite(saved.takenAt) && rows + sessionRows > 0,
      takenAt: saved?.takenAt,
      rows,
      sessions: saved?.backfilledSessions?.length ?? 0,
    }
  }

  // global 只有整值覆写:全部游标写挂同一链,读改写不再交错;write 返回值透传
  enqueueGlobalWrite(write) {
    const pending = this.markChain.then(async () => {
      await this.ready
      return write()
    })
    this.markChain = pending.then(() => {}, () => {})
    return pending
  }

  // 游标与版本标记同源,只有游标域是权威来源。主域不再存副本:那份副本既无读者,
  // 又会在两域之一写失败时留下自相矛盾的状态。游标域不可用只失去「不再重扫」的
  // 加速,不影响行数据,故不抛
  async writeGlobal(backfilledSessions, liveFirstSeq, subagentIndexVersion, sessionIdFormatVersion) {
    if (typeof subagentIndexVersion !== 'number') {
      throw new Error('usage store writeGlobal: subagentIndexVersion is required')
    }
    if (typeof sessionIdFormatVersion !== 'number') {
      throw new Error('usage store writeGlobal: sessionIdFormatVersion is required')
    }
    // 游标是多个异步写入方共用的整值文档:这里按并集/最小值/版本最大值合并,
    // 避免旧快照迁移或迟到的写入覆盖当前实时边界与会话进度
    const current = this.cursorState()
    const seen = new Set((current.backfilledSessions ?? []).map(normalizeSessionId))
    for (const id of backfilledSessions ?? []) seen.add(normalizeSessionId(id))
    const live = { ...current.liveFirstSeq }
    for (const [id, seq] of Object.entries(liveFirstSeq ?? {})) {
      if (typeof seq !== 'number' || !Number.isFinite(seq)) continue
      const key = normalizeSessionId(id)
      if (live[key] === undefined || seq < live[key]) live[key] = seq
    }
    this.putCursor({
      backfilledSessions: [...seen],
      liveFirstSeq: live,
      subagentIndexVersion: Math.max(current.subagentIndexVersion ?? 0, subagentIndexVersion),
      sessionIdFormatVersion: Math.max(current.sessionIdFormatVersion ?? 0, sessionIdFormatVersion),
    })
    // 游标立即落盘:带游标效果的日志条目在其持久化前不会被轮转,启动重放可补齐
    await this.flushCursor()
  }

  /** 把所有分片的脏数据与游标、备份写盘,并轮转已落盘的日志。 */
  async #flushAllNow() {
    const seqAtFlush = this.journal?.lastSeq ?? 0
    await this.flushBuckets()
    await this.flushSessions()
    this.storageDirty = false
    await this.#flushCursorNow()
    this.journal?.rotate(seqAtFlush, this.cursorSeqPersisted)
    await this.storage.backup.flush()
  }

  flushAll() {
    return this.enqueueFlush(() => this.#flushAllNow())
  }
}

const SHARED_STORE_KEY = '__dshUsageDashStores'

// 单例按 facility 关联:插件热重载会换 facility 再 apply,全局单 key 缓存会把
// 绑定旧域的实例泄漏给新一代,或将新一代 open 撞 reserved 固化为永久降级;
// 未降级实例同 facility 复用,降级/异 facility 一律重建
// 可作弱键的 facility 才可缓存:服务缺席桩(非对象)退化为不缓存,每次新建
export function sharedStore(facility, options = {}) {
  const cacheable = (typeof facility === 'object' && facility !== null) || typeof facility === 'function'
  const existing = cacheable ? globalThis[SHARED_STORE_KEY]?.get?.(facility) : undefined
  if (existing && existing.degradation === undefined) return existing
  const store = new UsageStore(facility, options)
  if (cacheable) (globalThis[SHARED_STORE_KEY] ??= new WeakMap()).set(facility, store)
  return store
}

export function __resetSharedStoreForTests() {
  delete globalThis[SHARED_STORE_KEY]
}
