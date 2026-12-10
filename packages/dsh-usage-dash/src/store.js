// 用量统计存储:usage_stats 域,单表 buckets,行键 <粒度>|<桶串>|<provider>|<model>。
// single 布局每次持久化写都全量重发布 unit 文档,故写入侧做合并(write-behind):
// record 同步累加进内存 pending,按周期 flush 批量落盘,同桶多样本折叠为一次
// update;flush 失败的行留在 pending 下轮重试,错误经 onFlushError 上抛。
// 游标读写与 flush 全部串行在同一条 promise 链上,防 lost update。store 实例
// 按 facility 弱关联缓存,防 HMR 热重载换 facility 后旧实例泄漏或撞单开守卫;
// 同名域被上一代遗留占用时降级(不关闭占用者),不争单开守卫。

// descriptorOf 用于绕开域层直接读老库:宿主按 name 独占句柄,同名 v1 域开不出来
import { defineDomain, descriptorOf, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

import { PROVIDER_UNSET, splitRequestSegments } from './pricing.js'
import { normalizeSessionId } from './session-id.js'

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

// 保留上限:小时桶固定 15 天,分钟桶可配置但最大 7 天(与分钟视图选择上限一致)
export const HOUR_RETENTION_DAYS = 15
export const MINUTE_RETENTION_MAX_DAYS = 7

// 写合并周期:pending 样本最长延迟该时长落盘;统计可由会话重扫重建,容忍窗口内丢失。
// 单布局存储域每次持久化写都全量重发布 unit 文档,周期直接决定整份文档的重写次数,
// 而一次 flush 的真实内容只是脏行(数十 KB 级)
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

// 主域:per-record 布局,一次持久化只重写变化的行文档。只承载 D/H 行与会话索引;
// 分钟行与回扫游标各自落在续用现存文件的独立域。
// version 2 的用意:单文件老库也是 usage_stats v1,若沿用 v1 宿主会把老文件的行整份
// bootstrap 进主域目录——那些键含 | ( ) 等字符,读路径按路径安全集过滤后行会全部消失。
// 升版让宿主放弃自动搬运,由 adoptLegacyUnit 逐行清洗后落盘
export const usageStatsDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 2,
  layout: 'per-record',
  tables: {
    [TABLE_BUCKETS]: domainTable(usageRowSchema),
    [TABLE_SESSIONS]: domainTable(sessionRowSchema),
  },
  // 拆分前这两个版本标记与游标同住 global;现在游标域是唯一来源。声明保留只为让
  // 早期目录里的 global.json 仍能解析,不再写入
  global: {
    schema: z.object({
      subagentIndexVersion: z.number().default(0),
      sessionIdFormatVersion: z.number().default(0),
    }),
    initial: { subagentIndexVersion: 0, sessionIdFormatVersion: 0 },
  },
})

// 单文件老库(升级前唯一的存储):主域升版后宿主不再认它,只由 adoptLegacyUnit 读一次。
// 表结构与主域同构,故沿用同一套行 schema
export const usageLegacyDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_BUCKETS]: domainTable(usageRowSchema),
    [TABLE_SESSIONS]: domainTable(sessionRowSchema),
  },
  global: {
    schema: z.object({
      backfilledSessions: z.array(z.string()).default([]),
      liveFirstSeq: z.record(z.string(), z.number()).default({}),
      subagentIndexVersion: z.number().default(0),
      sessionIdFormatVersion: z.number().default(0),
    }),
    initial: { backfilledSessions: [], liveFirstSeq: {}, subagentIndexVersion: 0, sessionIdFormatVersion: 0 },
  },
})

// 分钟域:只承载 M 行。同样用 per-record 布局——single 布局下每分钟行一次 put 都要
// 整份重写该文件,一次 flush 脏几行 M 行仍会退化成整份写入,正是本次要消除的放大。
// version 2 与布局切换绑定:老库是 v1 single,若沿用 v1,宿主 bootstrap 会拿含 | 和 /
// 的原始键去建 per-record 目录(不校验路径安全),直接 ENOENT 崩掉;升版让 bootstrap
// 拒绝搬运,由 migrateLegacyUnit 显式转换
export const usageMinuteDomain = defineDomain({
  name: MINUTE_DOMAIN_NAME,
  version: 2,
  layout: 'per-record',
  tables: {
    [TABLE_BUCKETS]: domainTable(usageRowSchema),
  },
})

// 分钟域的老形态(升级前):single 布局 v1,只用于把存量 M 行搬到新布局
export const usageMinuteLegacyDomain = defineDomain({
  name: MINUTE_DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_BUCKETS]: domainTable(usageRowSchema),
  },
})

// 游标域:续用现存 single 布局文件,承载回扫游标与实时边界。与行数据分文件,
// 游标写入不再牵动整份行数据
export const usageCursorDomain = defineDomain({
  name: CURSOR_DOMAIN_NAME,
  version: 1,
  tables: {},
  global: {
    // 版本标记必须声明:zod 会剥掉未声明字段,漏了就会导致每次启动都重复补建
    schema: z.object({
      backfilledSessions: z.array(z.string()),
      liveFirstSeq: z.record(z.string(), z.number()).optional(),
      subagentIndexVersion: z.number().default(0),
      sessionIdFormatVersion: z.number().default(0),
    }),
    initial: { backfilledSessions: [], liveFirstSeq: {}, subagentIndexVersion: 0, sessionIdFormatVersion: 0 },
  },
})

// 重建回退备份域:与主域同构表,global 多记 takenAt(快照时刻)。
// 独立域而非主域内备份表——reset 清主域数据,同域备份会陪葬
// 备份域:snapshot 整份放在 global 里一次写入。single 布局逐行 put 是整份重发布,
// 5763 行就是 5763 次 2.7MB 全量写(实测约 4 分钟),与本次要消除的放大同构
export const usageBackupDomain = defineDomain({
  name: `${DOMAIN_NAME}_backup`,
  version: 2,
  tables: {},
  global: {
    schema: z.object({
      backfilledSessions: z.array(z.string()),
      liveFirstSeq: z.record(z.string(), z.number()).optional(),
      subagentIndexVersion: z.number().default(0),
      sessionIdFormatVersion: z.number().default(0),
      takenAt: z.number().optional(),
      // 行按域分组保存,键是落盘形态
      rows: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
      sessionRows: z.record(z.string(), z.unknown()).optional(),
    }),
    initial: {
      backfilledSessions: [],
      liveFirstSeq: {},
      subagentIndexVersion: 0,
      sessionIdFormatVersion: 0,
      takenAt: undefined,
      rows: undefined,
      sessionRows: undefined,
    },
  },
})

// 行键一律编码后落盘:三个域都是 per-record 布局,键即文件名
export function rowKey(g, workspaceId, bucket, provider, model) {
  return encodePerRecordKey(`${g}|${workspaceId}|${bucket}|${provider}|${model}`)
}

function sessionKey(g, workspaceId, bucket) {
  return encodePerRecordKey(`${g}|${workspaceId}|${bucket}`)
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
    delta.inputTokens = sample.inputTokens
    delta.outputTokens = sample.outputTokens
    delta.cacheReadTokens = sample.cacheReadTokens
    delta.cacheWriteTokens = sample.cacheWriteTokens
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

// 迁移一次写几千个小文档:并发度固定,避免压垮文件系统队列,又不必逐条等 fsync
const LEGACY_WRITE_CONCURRENCY = 16

// 单文件老库 usage_stats v1 升级。必须绕开域层:宿主 DomainFacility 与 JSON 后端都按
// unit name 独占句柄,主域一以 usage_stats 打开,同名 v1 老库就既读不到也清不掉。
// 因此整段迁移在打开任何域之前完成,序列是:开老库读快照 → 关 → 直接以新 layout
// 打开同名 unit 写入 → 关 → 重开老库清空 → 关。任一时刻只有一个句柄存活。
// 目标 unit 用与主域完全一致的 descriptor 打开,后续域层读到的就是同一份文件。
// 整段包一层 catch:迁移任何一步出问题都只能降级成"没迁移",绝不能把整个 store 拖垮
async function migrateLegacyUnit(storage) {
  try {
    const facet = resolveKvFacet(storage)
    if (facet === undefined) return { state: 'unavailable', detail: 'storage service has no kv facet' }
    // 分钟域从 single 换成 per-record 是一次布局迁移,与主域老库互不相干,各自独立成败
    const minute = await migrateMinuteLayout(facet)
    const snapshot = await readLegacySnapshot(facet)
    if (snapshot.state !== 'read') return { ...snapshot, minute }
    const groups = { daily: [], hourly: [], minute: [], sessions: [] }
    for (const [key, row] of Object.entries(snapshot.tables[TABLE_BUCKETS] ?? {})) {
      if (key.startsWith(MINUTE_KEY_PREFIX)) groups.minute.push([key, row])
      else if (key.startsWith(HOUR_KEY_PREFIX)) groups.hourly.push([encodePerRecordKey(key), row])
      else groups.daily.push([encodePerRecordKey(key), row])
    }
    for (const [key, row] of Object.entries(snapshot.tables[TABLE_SESSIONS] ?? {})) {
      groups.sessions.push([encodePerRecordKey(key), row])
    }
    // 分钟行走自己的域
    groups.minute = groups.minute.map(([key, row]) => [encodePerRecordKey(key), row])
    const written = await writeLegacyTargets(facet, groups, snapshot.global)
    if (!written) return { state: 'pending', detail: 'target units could not be written' }
    const cleared = await clearLegacySnapshot(facet)
    const rows = groups.daily.length + groups.hourly.length + groups.minute.length + groups.sessions.length
    return cleared
      ? { state: 'migrated', rows, minute }
      : { state: 'migrated-unswept', rows, minute, detail: 'legacy unit could not be cleared; it is re-read on next start' }
  } catch (err) {
    // 迁移不是主采集的一部分:任何意外都只降级成本次不迁移,老库原样留在盘上
    return { state: 'failed', detail: err instanceof Error ? err.message : String(err) }
  }
}

// 分钟域 single v1 → per-record v2。老文件里的键含 | / ( ),不能直接交给宿主 bootstrap
// (它按原始键建目录,不做路径安全检查,含 / 的键直接 ENOENT)。这里读出快照、按落盘键
// 写进新布局、再删掉老文件里的记录;老文件本身留在盘上不清,失败时下次启动重来即可
async function migrateMinuteLayout(facet) {
  let legacy
  try {
    legacy = await facet.open(descriptorOf(usageMinuteLegacyDomain))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const missing = err?.code === 'ENOENT' || /ENOENT|no such file/i.test(detail)
    return { state: missing ? 'none' : 'blocked', detail }
  }
  let rows
  try {
    rows = Object.entries((await legacy.loadAll())?.tables?.[TABLE_BUCKETS] ?? {})
  } finally {
    await legacy.close()
  }
  if (rows.length === 0) return { state: 'none' }
  const target = await facet.open(descriptorOf(usageMinuteDomain))
  try {
    for (let start = 0; start < rows.length; start += LEGACY_WRITE_CONCURRENCY) {
      const chunk = rows.slice(start, start + LEGACY_WRITE_CONCURRENCY)
      await Promise.all(chunk.map(([key, row]) => target.putRecord(TABLE_BUCKETS, encodePerRecordKey(key), row)))
    }
  } finally {
    await target.close()
  }
  // 搬到新布局后才清老文件:中途失败老文件仍是完整数据源
  let sweep
  try {
    sweep = await facet.open(descriptorOf(usageMinuteLegacyDomain))
  } catch {
    return { state: 'written-unswept', rows: rows.length }
  }
  try {
    await sweep.deleteRecords(TABLE_BUCKETS, rows.map(([key]) => key))
  } catch {
    return { state: 'written-unswept', rows: rows.length }
  } finally {
    await sweep.close()
  }
  return { state: 'migrated', rows: rows.length }
}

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

// 单文件老库读快照。宿主按 unit name 独占句柄,迁移期间只能用 kv facet 直接开
async function readLegacySnapshot(facet) {
  let unit
  try {
    unit = await facet.open(descriptorOf(usageLegacyDomain))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    // 全新安装与已迁移完都表现为"没有老库",那是常态;但文件还在却打不开
    // (版本不符、内容损坏、句柄被占)是数据风险,必须与常态区分开上报
    const missing = err?.code === 'ENOENT' || /ENOENT|no such file/i.test(detail)
    return { state: missing ? 'none' : 'blocked', detail }
  }
  try {
    const snapshot = await unit.loadAll()
    return { state: 'read', tables: snapshot?.tables ?? {}, global: snapshot?.global }
  } catch (err) {
    return { state: 'unreadable', detail: err instanceof Error ? err.message : String(err) }
  } finally {
    await unit.close()
  }
}

// 直接按新 layout 写目标 unit:主域、分钟域、会话索引、游标域逐个开关
async function writeLegacyTargets(facet, groups, global) {
  const targets = [
    [usageStatsDomain, TABLE_BUCKETS, [...groups.daily, ...groups.hourly]],
    [usageStatsDomain, TABLE_SESSIONS, groups.sessions],
    [usageMinuteDomain, TABLE_BUCKETS, groups.minute],
  ]
  try {
    // 游标先写:它是"这批行有主"的凭据。写行中途失败时游标已在,启动后不会被判成
    // 无主孤儿行而清掉;游标本身丢得起(可用回扫重建),行丢不起
    const cursor = await facet.open(descriptorOf(usageCursorDomain))
    try {
      await cursor.setGlobal({
        backfilledSessions: Array.isArray(global?.backfilledSessions) ? global.backfilledSessions : [],
        liveFirstSeq: global?.liveFirstSeq ?? {},
        subagentIndexVersion: global?.subagentIndexVersion ?? 0,
        sessionIdFormatVersion: global?.sessionIdFormatVersion ?? 0,
      })
    } finally {
      await cursor.close()
    }
    for (const [spec, table, entries] of targets) {
      if (entries.length === 0) continue
      const unit = await facet.open(descriptorOf(spec))
      try {
        for (let start = 0; start < entries.length; start += LEGACY_WRITE_CONCURRENCY) {
          const chunk = entries.slice(start, start + LEGACY_WRITE_CONCURRENCY)
          await Promise.all(chunk.map(([key, row]) => unit.putRecord(table, key, row)))
        }
      } finally {
        await unit.close()
      }
    }
    return true
  } catch {
    return false
  }
}

async function clearLegacySnapshot(facet) {
  let unit
  try {
    unit = await facet.open(descriptorOf(usageLegacyDomain))
  } catch {
    return false
  }
  try {
    const snapshot = await unit.loadAll()
    const bucketKeys = Object.keys(snapshot?.tables?.[TABLE_BUCKETS] ?? {})
    const sessionKeys = Object.keys(snapshot?.tables?.[TABLE_SESSIONS] ?? {})
    if (bucketKeys.length > 0) await unit.deleteRecords(TABLE_BUCKETS, bucketKeys)
    if (sessionKeys.length > 0) await unit.deleteRecords(TABLE_SESSIONS, sessionKeys)
    return true
  } catch {
    return false
  } finally {
    await unit.close()
  }
}

export class UsageStore {
  constructor(facility, options = {}) {
    this.now = options.now ?? Date.now
    this.retentionDays = options.retentionDays ?? (() => DEFAULT_MINUTE_RETENTION_DAYS)
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS
    // flush 行级失败上抛缝:采集器注入后接入扫描异常日志
    this.onFlushError = options.onFlushError
    this.table = null
    this.sessionTable = null
    this.minuteTable = null
    this.domain = null
    this.cursorDomain = undefined
    this.backupDomain = undefined
    this.openError = undefined
    // 游标空而已有行:启动时只标记,待本轮回扫成功读完任一会话后再清,
    // 防宿主全面拒读时每次启动清空历史(清库不再假定回扫必然可重建)
    this.orphanResetPending = false
    // 旧版行键没有工作区段,按工作区过滤会整体漏掉;启动时记录,重建后归零
    this.legacyRows = 0
    this.lastPruneDay = ''
    this.markChain = Promise.resolve()
    this.pending = new Map()
    // 本 boot 实时增量累积器:清表(孤儿清理/重建)会删掉本 boot 实时行,而回扫
    // 按 liveFirstSeq 跳过实时拥区间不再重放,只能由此整体重建;全程保留不清,
    // 任一步失败或清表期间新到的实时写入都留在累积器里,重试即可恢复
    this.bootLive = { buckets: new Map(), sessions: new Map() }
    // 清表事务进行中:此窗口内的写入必须同时进累积器,否则会被事务末尾的重建覆盖
    this.wipeInFlight = false
    // 会话索引 pending:<g>|<bucket> → { bucket, sessions:Set };seen 防同桶重复入队
    this.sessionPending = new Map()
    this.sessionSeen = new Set()
    this.flushTimer = undefined
    // ready 永远 resolve:打开失败转降级,操作按调用失败,逃逸拒绝会拖垮宿主
    // storage 是存储服务本身(非域层):只有一个用途——绕开域层的 name 独占去读老单文件库
    this.ready = this.initialize(facility, options.storage).catch((err) => {
      this.openError = err
    })
  }

  async initialize(facility, storage) {
    // 老库迁移必须在打开任何域之前完成:宿主与 JSON 后端都按 unit name 独占,
    // 任意时刻只有一个 usage_stats 句柄存活,域一开就再也读不到/清不掉老库
    this.legacyMigration = await migrateLegacyUnit(storage)
    // 占用不等于无主:开域失败只降级,不关闭其他实例仍在写入的句柄。
    const domain = await facility.open(usageStatsDomain)
    this.domain = domain
    this.table = domain.table(TABLE_BUCKETS)
    this.sessionTable = domain.table(TABLE_SESSIONS)
    // 分钟域承载现存文件的 M 行:打开失败只禁用分钟桶,不影响 D/H 与会话索引
    this.minuteTable = await facility.open(usageMinuteDomain).then((minute) => minute.table(TABLE_BUCKETS)).catch(() => undefined)
    // 游标域续用现存文件的游标;打开失败按无游标(全量重扫)降级,数据可重建
    this.cursorDomain = await facility.open(usageCursorDomain).catch(() => undefined)
    this.legacyRows = countLegacyRows(this.table) + countLegacyRows(this.sessionTable)
    // 游标空而已有行:无法区分半写坏态,标记待清理;由采集器确认回扫能读出
    // 至少一个会话后调用 clearOrphanRows,避免宿主全面拒读时反复清空历史。
    // 游标域不可用时无从确认,不清(清库是破坏性动作,不能建在猜测上)。
    // 老库明确没搬完时也不清:那时"行有、游标空"正是半搬的正常形态,清掉等于抹掉刚搬进来的历史
    const cursor = this.readCursor()
    const halfMigrated = ['pending', 'blocked', 'failed'].includes(this.legacyMigration?.state)
    this.orphanResetPending = !halfMigrated && this.cursorDomain !== undefined
      && (cursor?.backfilledSessions?.length ?? 0) === 0 && (
        !this.table.keys().next().done || !this.minuteTable?.keys().next().done
      )
    // 备份域打开失败仅禁用回退能力,不拖垮主采集(openError 只覆盖主域)
    this.backupDomain = await facility.open(usageBackupDomain).catch(() => undefined)
  }

  get degradation() {
    return this.openError
  }

  async readyPromise() {
    await this.ready
  }

  readCursor() {
    return this.cursorDomain?.global?.get()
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

  // 同步合并进 pending,不等待持久化;崩溃丢失窗口 = flush 周期。
  // 入队按档保留资格过滤(F14):超出该档留存期的样本不写入——
  // 写后即被 prune 删除是纯 IO 浪费;回扫历史导入经同一通道自动受控。
  // options.live 标记实时路径写入:额外累积进本 boot 累积器,供清表后整体重建
  async record(sample, options = {}) {
    await this.ready
    this.requireTable()
    const nowMs = this.now()
    const model = sample.turn ? MODEL_TURNS : sample.model ? sample.model : MODEL_UNKNOWN
    const provider = sample.turn ? PROVIDER_UNSET : providerOf(model)
    const workspaceId = normalizeWorkspaceId(options.workspaceId)
    const delta = deltaOf(sample, nowMs)
    for (const [g, bucketOf] of GRANULARITIES) {
      // 分钟域不可用时分钟档入队只会每轮 flush 失败、滑出留存期后被静默丢弃,
      // 不如入队时就跳过:丢掉的行数与实时视图本来就一致
      if (g === GRANULARITY_MINUTE && this.minuteTable === undefined) continue
      if (!withinRetention(g, bucketOf(sample.time), nowMs, this.retentionDays())) continue
      const bucket = bucketOf(sample.time)
      const entry = { ...delta, workspaceId, bucket, provider, model }
      const key = rowKey(g, workspaceId, bucket, provider, model)
      const existing = this.pending.get(key)
      this.pending.set(key, existing ? addDelta(existing, entry) : entry)
      // 清表事务进行中到达的写入同样要进累积器:事务末尾按累积器覆盖 pending,
      // 不记进来的行会被覆盖掉。实时样本本就该记,回扫样本只在这个窗口特殊对待
      if (options.live === true || this.wipeInFlight) this.accumulateBootLive(key, entry)
    }
    this.scheduleFlush()
  }

  accumulateBootLive(key, entry) {
    const existing = this.bootLive.buckets.get(key)
    this.bootLive.buckets.set(key, existing ? addDelta(existing, entry) : entry)
  }

  // 表已清空后按累积器整体重建本 boot 行:累积器是同键本 boot 全量实时增量,
  // 清表期间新到的实时写入已并入其中,故按 key 覆盖 pending 而非累加(否则双计);
  // 去重内存按「表内现存行」重建,已随表删除的键允许回扫重新入队。
  // 不清累积器:重建后再清表仍能恢复,失败重试也不会丢
  rebuildFromBootLive() {
    for (const [key, delta] of this.bootLive.buckets) this.pending.set(key, { ...delta })
    this.sessionSeen.clear()
    for (const [key, entry] of this.bootLive.sessions) {
      this.sessionPending.set(key, { bucket: entry.bucket, workspaceId: entry.workspaceId, sessions: new Set(entry.sessions), subagents: new Set(entry.subagents) })
      // 去重内存的键与 recordSession 同源(未编码的逻辑键),否则重建后去重整体失效
      const logical = logicalKey(key)
      for (const id of entry.sessions) this.sessionSeen.add(`${logical}|${id}`)
      for (const id of entry.subagents) this.sessionSeen.add(`${logical}|${id}`)
    }
  }

  // 会话索引:桶内去重的会话 id,主会话与子 agent 派生会话分列。重复记录由
  // 内存 seen 短路,跨 boot 由行内 set 合并兜底;小时档超保留期只落天档。
  // options.live 同 record;options.subagent 决定写入哪一列
  async recordSession(sessionId, time, options = {}) {
    const normalized = normalizeSessionId(sessionId)
    if (typeof normalized !== 'string' || normalized === '' || !Number.isFinite(time)) return
    await this.ready
    this.requireSessionTable()
    const nowMs = this.now()
    const workspaceId = normalizeWorkspaceId(options.workspaceId)
    const column = options.subagent === true ? 'subagents' : 'sessions'
    let added = false
    for (const [g, bucketOf] of SESSION_GRANULARITIES) {
      const bucket = bucketOf(time)
      if (!sessionWithinRetention(g, bucket, nowMs)) continue
      const seenKey = `${g}|${workspaceId}|${bucket}|${normalized}`
      if (this.sessionSeen.has(seenKey)) continue
      this.sessionSeen.add(seenKey)
      added = true
      const key = sessionKey(g, workspaceId, bucket)
      const existing = this.sessionPending.get(key)
      if (existing !== undefined) existing[column].add(normalized)
      else {
        const entry = { bucket, workspaceId, sessions: new Set(), subagents: new Set() }
        entry[column].add(normalized)
        this.sessionPending.set(key, entry)
      }
      // 清表事务进行中到达的会话同样要进累积器,否则会被事务末尾的重建覆盖掉
      if (options.live === true || this.wipeInFlight) {
        let live = this.bootLive.sessions.get(key)
        if (live === undefined) {
          live = { bucket, workspaceId, sessions: new Set(), subagents: new Set() }
          this.bootLive.sessions.set(key, live)
        }
        live[column].add(normalized)
      }
    }
    if (added) this.scheduleFlush()
  }

  scheduleFlush() {
    if (this.flushTimer !== undefined) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushNow()
    }, this.flushIntervalMs)
  }

  // pending 批量落盘:每脏行一次原子读改写,失败的行并回 pending 下轮重试,
  // 错误聚合后经 onFlushError 上抛;与游标写同链串行
  flushNow() {
    const run = this.markChain.then(async () => {
      await this.ready
      if (this.pending.size === 0 && this.sessionPending.size === 0) return
      try {
        await this.flushBatch()
      } catch (err) {
        this.onFlushError?.(err)
      }
    })
    this.markChain = run.then(() => {}, () => {})
    return run
  }

  async flushBatch() {
    await this.pruneOncePerDay()
    await this.flushBuckets()
    await this.flushSessions()
  }

  async flushBuckets() {
    this.requireTable()
    const batch = this.pending
    this.pending = new Map()
    const outcomes = await Promise.allSettled([...batch].map(([key, delta]) => this.applyDelta(key, delta)))
    const failures = outcomes.flatMap((outcome, index) => {
      if (outcome.status !== 'rejected') return []
      const key = [...batch.keys()][index]
      const [entryKey, entry] = [key, batch.get(key)]
      // 重排前复核保留资格(F14):失败重试期间样本可能已滑出留存期,不再重排
      const logical = logicalKey(key)
      const g = logical.startsWith(DAILY_KEY_PREFIX) ? GRANULARITY_DAILY : logical.startsWith(HOUR_KEY_PREFIX) ? GRANULARITY_HOURLY : GRANULARITY_MINUTE
      if (!withinRetention(g, entry.bucket, this.now(), this.retentionDays())) return []
      const existing = this.pending.get(entryKey)
      this.pending.set(entryKey, existing ? addDelta(existing, entry) : entry)
      return [outcome.reason]
    })
    if (failures.length > 0) throw new AggregateError(failures, 'usage store flush failed')
  }

  async flushSessions() {
    if (this.sessionPending.size === 0) return
    const table = this.requireSessionTable()
    const batch = this.sessionPending
    this.sessionPending = new Map()
    const entries = [...batch]
    const outcomes = await Promise.allSettled(entries.map(([key, entry]) => this.applySessionEntry(table, key, entry)))
    const failures = []
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status !== 'rejected') continue
      const [key, entry] = entries[index]
      // 重排前复核保留资格:重试窗口内小时桶可能已滑出留存期
      const g = logicalKey(key).startsWith(DAILY_KEY_PREFIX) ? GRANULARITY_DAILY : GRANULARITY_HOURLY
      if (!sessionWithinRetention(g, entry.bucket, this.now())) continue
      const existing = this.sessionPending.get(key)
      if (existing !== undefined) mergeSessionEntry(existing, entry)
      else this.sessionPending.set(key, entry)
      failures.push(outcome.reason)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'usage store session flush failed')
  }

  async applySessionEntry(table, key, entry) {
    const apply = (current) => ({
      bucket: entry.bucket,
      workspaceId: entry.workspaceId,
      sessions: mergeSessionIds(current?.sessions, entry.sessions),
      subagents: mergeSessionIds(current?.subagents, entry.subagents),
    })
    try {
      await table.update(key, apply)
    } catch (err) {
      if (!isMissingRecord(err)) throw err
      await table.put(key, { bucket: entry.bucket, workspaceId: entry.workspaceId, sessions: [], subagents: [] })
      await table.update(key, apply)
    }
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

  // 分钟域的条目按表分组批量落盘:同域连续写,避免一次 flush 内反复切换
  async applyDelta(key, delta) {
    const table = this.requireTableFor(key)
    const apply = (current) => addDelta(current ?? emptyRow(delta.bucket, delta.workspaceId, delta.provider, delta.model, delta.lastSeen), delta)
    // 先看内存表:新行(分钟档每 10 分钟换一批键)占多数,走 update 会先因缺键报错
    // 再 put 再 update,是两次 fsync。内存表在启动时已 loadAll 全量,查表即准
    if (table.get(key) === undefined) {
      await table.put(key, apply(undefined))
      return
    }
    try {
      await table.update(key, apply)
    } catch (err) {
      if (!isMissingRecord(err)) throw err
      // 内存视图过期(并发删行等)才会走到这里:补写一次即可,不再 update 第二遍
      await table.put(key, apply(undefined))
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
    if (stray.length > 0) await this.table.deleteMany(stray)
    const table = this.minuteTable
    if (table === undefined) return
    await table.deleteMany([...table.keys()].filter((key) => expired(table.get(key))))
  }

  // 小时桶保留固定 15 天,无配置项;会话索引小时行同窗口清理
  async pruneHours() {
    await this.ready
    const table = this.requireTable()
    const cutoff = hourKey(this.now() - HOUR_RETENTION_DAYS * DAY_MS)
    for (const [key, existing] of table.entries()) {
      if (!logicalKey(key).startsWith(HOUR_KEY_PREFIX)) continue
      if (existing.bucket < cutoff) await table.delete(key)
    }
    const sessions = this.requireSessionTable()
    for (const [key, existing] of sessions.entries()) {
      if (!logicalKey(key).startsWith(HOUR_KEY_PREFIX)) continue
      if (existing.bucket < cutoff) await sessions.delete(key)
    }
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
      const seen = new Set(cursor.backfilledSessions ?? [])
      let added = false
      for (const id of incoming) {
        if (seen.has(id)) continue
        seen.add(id)
        added = true
      }
      // 没有新 id 时不写:单布局存储的每次写入都重发布整份文档,空写一次等于
      // 把上万条游标连同全部行重写一遍
      if (!added) return
      await this.writeGlobal([...seen], cursor.liveFirstSeq ?? {}, cursor.subagentIndexVersion ?? 0, cursor.sessionIdFormatVersion ?? 0)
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
    for (const key of [...table.keys()]) {
      const row = table.get(key)
      if (row === undefined) continue
      const sessions = [...new Set((row.sessions ?? []).map(normalizeSessionId))]
      const subagents = [...new Set((row.subagents ?? []).map(normalizeSessionId))]
      const sameSessions = sessions.length === (row.sessions ?? []).length
      const sameSubagents = subagents.length === (row.subagents ?? []).length
      if (sameSessions && sameSubagents) continue
      await table.update(key, (current) => ({ ...current, sessions, subagents }))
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

  // 清空两张表(保留游标):孤儿行清理与重建共用。分钟行在独立文件,必须一并清空,
  // 否则清理/重建后旧分钟行残留。
  // 清表前后之间到达的写入必须同时进累积器(事务末尾按累积器覆盖 pending),
  // 故整个清表窗口置 wipeInFlight;窗口覆盖到调用方的重建 flush 结束由调用方负责
  async wipeTables() {
    this.wipeInFlight = true
    const table = this.requireTable()
    await table.deleteMany([...table.keys()])
    const sessions = this.requireSessionTable()
    await sessions.deleteMany([...sessions.keys()])
    if (this.minuteTable !== undefined) {
      await this.minuteTable.deleteMany([...this.minuteTable.keys()])
    }
  }

  // 清理启动时发现的半写孤儿行:仅当本轮回扫已成功读完至少一个会话才调用。
  // 清理与游标写同链串行,保留 liveFirstSeq 边界。
  // 清表会连本 boot 实时行一起删掉,而回扫对实时拥区间跳过重放:清完按累积器
  // 整体重建;累积器不清,writeGlobal/落盘任一步失败后重试仍能恢复
  async clearOrphanRows() {
    if (!this.orphanResetPending) return false
    await this.enqueueGlobalWrite(async () => {
      await this.flushBatch()
      await this.wipeTables()
      this.legacyRows = 0
      const cursor = this.readCursor() ?? {}
      // 清表连带删掉子会话索引:版本归零,由后续回扫重建后再标记
      await this.writeGlobal([], cursor.liveFirstSeq ?? {}, 0, 0)
      this.rebuildFromBootLive()
      await this.flushBatch()
      this.wipeInFlight = false
    })
    this.orphanResetPending = false
    return true
  }

  reset(boundaries) {
    return this.enqueueGlobalWrite(async () => {
      await this.flushBatch()
      // 清空前快照到备份域:重建丢数据(规则缺陷/中断/口径变化)可整体回退;
      // 备份域不可用时跳过(仅失去回退点,backupInfo 透明展示),重建不被卡死
      await this.snapshotToBackup()
      await this.wipeTables()
      this.legacyRows = 0
      const liveFirstSeq = {}
      if (boundaries) for (const [id, seq] of boundaries) liveFirstSeq[id] = seq
      await this.writeGlobal([], liveFirstSeq, 0, 0)
      // 重建只重放 [0,watermark),实时拥区间由累积器整体回填;累积器不清,
      // 快照/清表/落盘任一步失败后重试仍能恢复
      this.rebuildFromBootLive()
      await this.flushBatch()
      this.wipeInFlight = false
      this.orphanResetPending = false
    })
  }

  // 当前全量(表行 + 会话索引 + 游标 + 时刻)写入备份域,覆盖旧备份:恢复点恒为最近一次清空/恢复前。
  // 整份放进一次 global 写:single 布局逐行 put 是整份重发布,行数与写量成平方关系。
  // 备份域不可用时跳过(重建不被卡死,仅失去回退点,backupInfo 透明展示)
  async snapshotToBackup() {
    if (this.backupDomain === undefined) return
    const cursor = this.readCursor() ?? {}
    const rows = {}
    const push = (key, row) => {
      const grain = logicalKey(key).split('|', 1)[0]
      ;(rows[grain] ??= {})[key] = row
    }
    for (const [key, row] of this.requireTable().entries()) push(key, row)
    // 行按粒度分布在主域与分钟域两个文件:备份统一存一处,任一域漏备份都会让回退丢数据
    if (this.minuteTable !== undefined) for (const [key, row] of this.minuteTable.entries()) push(key, row)
    await this.backupDomain.global.set({
      backfilledSessions: cursor.backfilledSessions ?? [],
      liveFirstSeq: cursor.liveFirstSeq ?? {},
      subagentIndexVersion: cursor.subagentIndexVersion ?? 0,
      sessionIdFormatVersion: cursor.sessionIdFormatVersion ?? 0,
      takenAt: this.now(),
      rows,
      sessionRows: Object.fromEntries(this.requireSessionTable().entries()),
    })
  }

  // 备份写回主域;当前态先入备份(恢复动作自身可回退),故必须先取备份内容
  // 再覆盖备份域;返回快照时刻与回写行数
  async restoreFromBackup() {
    return this.enqueueGlobalWrite(async () => {
      if (this.backupDomain === undefined) throw new Error('usage backup domain unavailable')
      // 资格必须在队列内复核:调用时刻与真正执行时刻之间,排在链上的 reset 可能已经
      // 用"刚重建后的空状态"覆盖了快照,那时回退等于把用户退到空库
      if (!this.backupInfo().available) throw new Error('usage backup snapshot unavailable')
      await this.flushBatch()
      // 接下来要清空三个域再写回;此窗口内的实时样本必须同时进累积器,否则会被清掉
      this.wipeInFlight = true
      // 备份里的键来自任意历史版本(未编码原样键或已编码落盘键),写回前一律归一:
      // 原样键含 | / 会被 assertSafeKey 拒绝,而那时主域已被清空
      const saved = this.backupDomain.global.get()
      const savedRows = Object.entries(saved?.rows ?? {}).flatMap(([, bucket]) => Object.entries(bucket))
      const savedMinute = savedRows.filter(([key]) => logicalKey(key).startsWith(MINUTE_KEY_PREFIX))
      const savedMain = savedRows.filter(([key]) => !logicalKey(key).startsWith(MINUTE_KEY_PREFIX))
      const savedSessions = Object.entries(saved?.sessionRows ?? {})
      await this.snapshotToBackup()
      const table = this.requireTable()
      await table.deleteMany([...table.keys()])
      for (const [key, row] of savedMain) await table.put(canonicalKey(key), row)
      if (this.minuteTable !== undefined) {
        await this.minuteTable.deleteMany([...this.minuteTable.keys()])
        for (const [key, row] of savedMinute) await this.minuteTable.put(canonicalKey(key), row)
      }
      const sessions = this.requireSessionTable()
      await sessions.deleteMany([...sessions.keys()])
      for (const [key, row] of savedSessions) await sessions.put(canonicalKey(key), row)
      this.legacyRows = countLegacyRows(table) + countLegacyRows(sessions)
      this.sessionPending = new Map()
      this.sessionSeen.clear()
      // 回退后表内容为快照时刻状态。累积器里此刻只有清表窗口内新到达的样本
      // (其余实时行已随快照写回),保留它们,否则这段窗口的采集永久丢失
      this.bootLive = { buckets: new Map(this.bootLive.buckets), sessions: new Map(this.bootLive.sessions) }
      // 恢复只写主域与游标域,不能再动备份域:takenAt 是回退点,被清掉等于丢失回退能力
      await this.cursorDomain?.global.set({
        backfilledSessions: saved?.backfilledSessions ?? [],
        liveFirstSeq: saved?.liveFirstSeq ?? {},
        subagentIndexVersion: saved?.subagentIndexVersion ?? 0,
        sessionIdFormatVersion: saved?.sessionIdFormatVersion ?? 0,
      })
      this.orphanResetPending = false
      this.wipeInFlight = false
      return { takenAt: saved?.takenAt, rows: savedMain.length + savedMinute.length }
    })
  }

  // 备份元信息:available=false 表示无回退点(从未重建/备份域不可用)
  backupInfo() {
    if (this.backupDomain === undefined) return { available: false }
    const saved = this.backupDomain.global.get()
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
    await this.cursorDomain?.global.set({
      backfilledSessions,
      liveFirstSeq,
      subagentIndexVersion,
      sessionIdFormatVersion,
    })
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
