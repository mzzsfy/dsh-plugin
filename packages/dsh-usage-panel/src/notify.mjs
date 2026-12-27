// 通知纯逻辑层:规则合并 / 沿触发评估 / 投影 / 认领 / 配置校验。
// 无 IO 与 npm 依赖,host 半区与单测共用;时间经参数注入。

import { normalizeCurrency } from './currency.mjs'
import { POLL_INTERVAL_SEC } from './poller.mjs'

export const DEFAULT_QUOTA_THRESHOLD_PCT = 90
export const PROJECTION_CAPACITY = 20
export const PROJECTION_TTL_MS = 60 * 1000
export const CLAIM_LOCK_TTL_MS = 30 * 1000
export const WEBHOOK_TIMEOUT_MS = 10 * 1000
// 轮转判定容差:远小于最短真实窗口量级,远大于服务端毫秒级抖动;
// 容差内视为同窗口静默跟随
export const RESET_DRIFT_TOLERANCE_MS = 60 * 1000
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
// 斜率告警周期档位:每档独立阈值,按实际采样跨度折算到该周期
export const SLOPE_WINDOW_MS = { '10m': 10 * MINUTE_MS, '1h': HOUR_MS }
export const SLOPE_WINDOW_LABELS = { '10m': '10分钟', '1h': '1小时' }
export const SLOPE_WINDOW_KEYS = ['10m', '1h']
// 基线距目标时刻的容差:不超过一次轮询间隔,更旧的基线视为采样不足
export const SLOPE_BASELINE_TOLERANCE_MS = POLL_INTERVAL_SEC * 1000
const SLOPE_MAX_WINDOW_MS = Math.max(...SLOPE_WINDOW_KEYS.map((key) => SLOPE_WINDOW_MS[key]))
const SLOPE_SAMPLE_RETENTION_MS = SLOPE_MAX_WINDOW_MS + SLOPE_BASELINE_TOLERANCE_MS
// 常规采样点数的倍数兜底,防异常高频刷新把样本无限写入账号配置
const SLOPE_SAMPLE_CAP = Math.ceil(SLOPE_SAMPLE_RETENTION_MS / SLOPE_BASELINE_TOLERANCE_MS) * 4
const SLOPE_DISPLAY_DECIMALS = 2
const SLOPE_DISPLAY_FACTOR = 10 ** SLOPE_DISPLAY_DECIMALS
const QUOTA_SLOPE_FIELDS = { '10m': 'quotaSlope10mPct', '1h': 'quotaSlope1hPct' }
const BALANCE_SLOPE_FIELDS = { '10m': 'balanceSlope10m', '1h': 'balanceSlope1h' }
const SLOPE_CONFIG_FIELDS = [
  ...Object.values(QUOTA_SLOPE_FIELDS),
  ...Object.values(BALANCE_SLOPE_FIELDS),
]

// 读数转数值:null/undefined/空串/布尔视为缺失(NaN),避免 Number(null)/Number('') 变 0
function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : NaN
  }
  return NaN
}

export const KIND_QUOTA = 'quota'
export const KIND_BALANCE = 'balance'
export const KIND_RESET = 'reset'
export const KIND_SLOPE_QUOTA = 'quota-slope'
export const KIND_SLOPE_BALANCE = 'balance-slope'
// 全局通知默认值:默认关闭,阈值/斜率未配置即不评估。
export function defaultNotifySettings() {
  return {
    enabled: false,
    quotaThresholdPct: DEFAULT_QUOTA_THRESHOLD_PCT,
    balanceThreshold: null,
    quotaSlope10mPct: null,
    quotaSlope1hPct: null,
    balanceSlope10m: null,
    balanceSlope1h: null,
    resetNotice: true,
    toast: true,
    webhookUrl: '',
    imTargets: [],
  }
}

// 账号可覆盖的字段:通道与总开关全局统一,账号仅覆盖规则本体。
const ACCOUNT_OVERRIDE_KEYS = [
  'quotaThresholdPct',
  'balanceThreshold',
  'quotaSlope10mPct',
  'quotaSlope1hPct',
  'balanceSlope10m',
  'balanceSlope1h',
  'resetNotice',
]

// 字段级合并:账号 notify 仅覆盖其设置的键,其余继承全局。
export function mergeAccountOverride(globalSettings, accountNotify) {
  const source = accountNotify !== null && typeof accountNotify === 'object' ? accountNotify : {}
  const merged = {}
  for (const key of ACCOUNT_OVERRIDE_KEYS) merged[key] = globalSettings[key]
  for (const key of ACCOUNT_OVERRIDE_KEYS) {
    if (source[key] !== undefined) merged[key] = source[key]
  }
  return merged
}

// 账号沿触发状态:窗口按 label 建基线,余额按币种独立武装;plain object 便于 JSON 持久化。
export function createNotifyState() {
  return { windows: {}, balanceArmed: {}, balanceSlope: {} }
}

function normalizeSlopeArmed(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const armed = {}
  for (const key of SLOPE_WINDOW_KEYS) armed[key] = source[key] !== false
  return armed
}

function normalizeSlopeSamples(raw) {
  if (!Array.isArray(raw)) return []
  const byTime = new Map()
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    if (typeof item.t !== 'number' || !Number.isFinite(item.t)) continue
    const value = finiteNumber(item.v)
    if (!Number.isFinite(value)) continue
    byTime.set(item.t, { t: item.t, v: value })
  }
  const samples = [...byTime.values()].sort((left, right) => left.t - right.t)
  return samples.length > SLOPE_SAMPLE_CAP ? samples.slice(samples.length - SLOPE_SAMPLE_CAP) : samples
}

function normalizeSlopeEntry(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return { armed: normalizeSlopeArmed(source.armed), samples: normalizeSlopeSamples(source.samples) }
}

// 沿触发状态读侧归一:形态异常回新状态,窗口条目仅保留白名单字段防脏数据扩散。
export function normalizeNotifyState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return createNotifyState()
  const state = createNotifyState()
  const armed = raw.balanceArmed
  if (armed !== null && typeof armed === 'object' && !Array.isArray(armed)) {
    for (const currency of Object.keys(armed)) {
      state.balanceArmed[normalizeCurrency(currency)] = armed[currency] !== false
    }
  }
  const windows = typeof raw.windows === 'object' && raw.windows !== null && !Array.isArray(raw.windows) ? raw.windows : {}
  for (const label of Object.keys(windows)) {
    const entry = windows[label]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    state.windows[label] = {
      resetsAt: typeof entry.resetsAt === 'string' ? entry.resetsAt : null,
      // peak=null 是"无峰值"语义,不得经 Number(null) 伪装成 0
      peak: entry.peak === null || entry.peak === undefined ? null : (Number.isFinite(finiteNumber(entry.peak)) ? finiteNumber(entry.peak) : null),
      armed: entry.armed !== false,
      slopeArmed: normalizeSlopeArmed(entry.slopeArmed),
      samples: normalizeSlopeSamples(entry.samples),
    }
  }
  const balanceSlope = raw.balanceSlope
  if (balanceSlope !== null && typeof balanceSlope === 'object' && !Array.isArray(balanceSlope)) {
    for (const currency of Object.keys(balanceSlope)) {
      state.balanceSlope[normalizeCurrency(currency)] = normalizeSlopeEntry(balanceSlope[currency])
    }
  }
  return state
}

const PERCENT_BASE = 100

// 窗口轮转判定:resetsAt 数值差超容差才算轮转;parse 失败无法证伪,保守按轮转。
// 容差内静默跟随,峰值与武装状态不重建。任一侧缺失不在此函数判定:
// 缺失读数不覆盖已知基线,旧基线为 null 而新值出现时按疑似轮转处理(见 evaluateQuota)。
function windowRotated(prevResetsAt, resetsAt) {
  const driftMs = Math.abs(Date.parse(resetsAt) - Date.parse(prevResetsAt))
  return !(Number.isFinite(driftMs) && driftMs < RESET_DRIFT_TOLERANCE_MS)
}

// 沿触发评估:刷新读数越过逻辑点(阈值穿越/斜率越阈/窗口重置)时产出事件,返回新状态不改入参。
// 仅在 last.ok 时由 host 调用;reading 缺失按无读数处理。
export function evaluateAccount({ account, rule, state, seq, ts }) {
  const events = []
  const reading = account.last && account.last.reading ? account.last.reading : null
  const base = normalizeNotifyState(state)
  const next = createNotifyState()
  next.balanceArmed = { ...base.balanceArmed }
  next.balanceSlope = { ...base.balanceSlope }
  if (reading === null) return { events, state: next }
  if (reading.kind === 'quota') evaluateQuota({ account, rule, state: base, reading, events, next, ts })
  if (reading.kind === 'balance') evaluateBalance({ account, rule, state: base, reading, events, next, ts })
  return { events: events.map((event, index) => buildNotifyEvent(event, seq + index, ts)), state: next }
}

function slopeThresholdOf(rule, field) {
  if (rule === null || typeof rule !== 'object') return null
  const value = finiteNumber(rule[field])
  return Number.isFinite(value) && value > 0 ? value : null
}

function roundSlopeValue(value) {
  return Math.round(value * SLOPE_DISPLAY_FACTOR) / SLOPE_DISPLAY_FACTOR
}

// 追加样本:丢弃保留期外与不早于当前时刻的旧样本(同刻覆盖/时钟回拨),按时间排序并限长。
function appendSlopeSample(samples, ts, value) {
  const earliest = ts - SLOPE_SAMPLE_RETENTION_MS
  const next = samples.filter((sample) => sample.t >= earliest && sample.t < ts)
  next.push({ t: ts, v: value })
  next.sort((left, right) => left.t - right.t)
  return next.length > SLOPE_SAMPLE_CAP ? next.slice(next.length - SLOPE_SAMPLE_CAP) : next
}

// 周期变化量:取不晚于目标时刻的最近样本作基线,按实际采样跨度折算到周期;
// 基线距目标超过轮询容差或当前样本不在评估时刻返回 null(不评估)。
function slopeChangeOf(samples, ts, windowMs) {
  const target = ts - windowMs
  let baseline = null
  for (const sample of samples) {
    if (sample.t > target) break
    baseline = sample
  }
  if (baseline === null) return null
  if (target - baseline.t > SLOPE_BASELINE_TOLERANCE_MS) return null
  const current = samples[samples.length - 1]
  if (current === undefined || current.t !== ts) return null
  const span = ts - baseline.t
  if (!(span > 0)) return null
  return ((current.v - baseline.v) / span) * windowMs
}

function evaluateQuotaSlope({ account, label, rule, samples, ts, slopeArmed, events }) {
  for (const key of SLOPE_WINDOW_KEYS) {
    const threshold = slopeThresholdOf(rule, QUOTA_SLOPE_FIELDS[key])
    if (threshold === null) {
      slopeArmed[key] = true
      continue
    }
    const change = slopeChangeOf(samples, ts, SLOPE_WINDOW_MS[key])
    if (change === null) continue
    const value = roundSlopeValue(change)
    if (value > threshold) {
      if (!slopeArmed[key]) continue
      slopeArmed[key] = false
      const windowLabel = SLOPE_WINDOW_LABELS[key]
      events.push({
        kind: KIND_SLOPE_QUOTA,
        accountId: account.id,
        accountName: account.name,
        label,
        detail: { value, threshold, window: key },
        text: '[dsh] ' + account.name + ' ' + label + '窗口近' + windowLabel + '用量上升 ' + value + ' 个百分点(阈值 ' + threshold + ' 个百分点)',
      })
    } else {
      slopeArmed[key] = true
    }
  }
}

// 窗口评估顺序:重置检测(重建基线并 re-arm)-> 峰值更新 -> 阈值判断。
// 基线以旧状态为底合并:上游偶发少返回某窗口时保留其基线,重现不误判新窗口。
function evaluateQuota({ account, rule, state, reading, events, next, ts }) {
  // 阈值仅接受有限数值;显式 null 表示该账号关闭用量阈值检查
  const quotaThreshold = finiteNumber(rule.quotaThresholdPct)
  const thresholdEnabled = Number.isFinite(quotaThreshold)
  next.windows = { ...state.windows }
  for (const window of reading.windows || []) {
    const label = String(window.label || '')
    if (label.length === 0) continue
    // 缺失读数不得经 Number(null)/Number('') 伪装成 0:显式判空后转数值,非法值按无读数跳过
    const utilization = finiteNumber(window.utilization)
    const incomingResetsAt = typeof window.resetsAt === 'string' ? window.resetsAt : null
    const prev = state.windows[label] || null
    const prevResetsAt = prev !== null && typeof prev.resetsAt === 'string' ? prev.resetsAt : null
    // 上游偶发缺 resetTime 时保留已知基线,否则基线丢失后轮转判定永久失效(配额通知解除武装)
    const resetsAt = incomingResetsAt === null && prev !== null ? prevResetsAt : incomingResetsAt
    let armed = prev === null ? true : prev.armed !== false
    let peak = prev === null ? null : prev.peak
    let slopeArmed = prev === null ? normalizeSlopeArmed(undefined) : { ...prev.slopeArmed }
    let samples = prev === null ? [] : prev.samples.slice()
    // 窗口轮转:两侧都有值时比较数值漂移;旧基线缺失而本次恢复值时按疑似轮转重新武装
    const rotated = prev !== null && resetsAt !== null &&
      (prevResetsAt === null || (prevResetsAt !== resetsAt && windowRotated(prevResetsAt, resetsAt)))
    if (rotated) {
      if (rule.resetNotice !== false && prev.peak !== null) {
        events.push({
          kind: KIND_RESET,
          accountId: account.id,
          accountName: account.name,
          label,
          detail: { peak: prev.peak },
          text: '[dsh] ' + account.name + ' ' + label + '窗口已重置,上一窗口峰值用量 ' + Math.round(prev.peak) + '%',
        })
      }
      armed = true
      peak = null
      slopeArmed = normalizeSlopeArmed(undefined)
      samples = []
    }
    if (Number.isFinite(utilization)) {
      peak = peak === null ? utilization : Math.max(peak, utilization)
      if (thresholdEnabled && utilization >= quotaThreshold && armed) {
        armed = false
        events.push({
          kind: KIND_QUOTA,
          accountId: account.id,
          accountName: account.name,
          label,
          detail: { value: utilization, threshold: quotaThreshold },
          text: '[dsh] ' + account.name + ' ' + label + '窗口用量达 ' + Math.round(utilization) + '%(阈值 ' + quotaThreshold + '%)',
        })
      }
      samples = appendSlopeSample(samples, ts, utilization)
      evaluateQuotaSlope({ account, label, rule, samples, ts, slopeArmed, events })
    }
    next.windows[label] = { resetsAt, peak, armed, slopeArmed, samples }
  }
}

// 可用余额口径:remaining 优先,缺失(null/undefined 同视)回落 total
// (deepseek 无 remaining,total 即余额);null 不得经 Number() 伪装成 0。
function availableOf(entry) {
  const remaining = finiteNumber(entry.remaining)
  if (Number.isFinite(remaining)) return remaining
  const total = finiteNumber(entry.total)
  return Number.isFinite(total) ? total : null
}

// 余额评估:每个币种独立累计可用额并沿触发,币种顺序不影响事件与武装状态。
function evaluateBalance({ account, rule, state, reading, events, next, ts }) {
  const threshold = rule.balanceThreshold === null || rule.balanceThreshold === undefined
    ? null
    : finiteNumber(rule.balanceThreshold)
  const amounts = new Map()
  for (const entry of Array.isArray(reading.entries) ? reading.entries : []) {
    if (!entry) continue
    const available = availableOf(entry)
    if (available === null) continue
    const currency = normalizeCurrency(entry.currency)
    amounts.set(currency, (amounts.get(currency) || 0) + available)
  }
  for (const [currency, available] of [...amounts.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (Number.isFinite(threshold)) {
      const wasArmed = state.balanceArmed[currency] !== false
      let armed = wasArmed
      if (armed && available <= threshold) {
        armed = false
        events.push({
          kind: KIND_BALANCE,
          accountId: account.id,
          accountName: account.name,
          label: null,
          detail: { value: available, threshold, currency },
          text: '[dsh] ' + account.name + ' 余额 ' + available + ' ' + currency + ',低于阈值 ' + threshold + ' ' + currency,
        })
      } else if (available > threshold) {
        armed = true
      }
      next.balanceArmed[currency] = armed
    }
    const previous = state.balanceSlope[currency] || { armed: normalizeSlopeArmed(undefined), samples: [] }
    const slopeArmed = { ...previous.armed }
    const samples = appendSlopeSample(previous.samples, ts, available)
    for (const key of SLOPE_WINDOW_KEYS) {
      const slopeThreshold = slopeThresholdOf(rule, BALANCE_SLOPE_FIELDS[key])
      if (slopeThreshold === null) {
        slopeArmed[key] = true
        continue
      }
      const change = slopeChangeOf(samples, ts, SLOPE_WINDOW_MS[key])
      if (change === null) continue
      const drop = roundSlopeValue(-change)
      if (drop > slopeThreshold) {
        if (!slopeArmed[key]) continue
        slopeArmed[key] = false
        const windowLabel = SLOPE_WINDOW_LABELS[key]
        events.push({
          kind: KIND_SLOPE_BALANCE,
          accountId: account.id,
          accountName: account.name,
          label: null,
          detail: { value: drop, threshold: slopeThreshold, currency, window: key },
          text: '[dsh] ' + account.name + ' 余额近' + windowLabel + '下降 ' + drop + ' ' + currency + '(阈值 ' + slopeThreshold + ' ' + currency + ')',
        })
      } else {
        slopeArmed[key] = true
      }
    }
    next.balanceSlope[currency] = { armed: slopeArmed, samples }
  }
}

// 事件构造唯一入口:评估产出与测试事件共用,防事件形态平行漂移。
export function buildNotifyEvent(event, seq, ts) {
  return { ...event, id: 'un-' + ts.toString(36) + '-' + String(seq) + '-' + event.kind, ts }
}

// ---- IM 目标与配置校验 ----

// ID 规格与 dsh-im delivery-service 的 BOT_ID/TARGET_ID 一致,写侧拦截防落库后投递静默失败。
const IM_TARGETS_MAX = 16
const IM_BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const IM_TARGET_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/

// imTargets 读侧归一化:非数组回空,剔除形态非法项,仅保留两字段。
export function normalizeImTargets(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item)
      && typeof item.botId === 'string' && item.botId.length > 0
      && typeof item.targetId === 'string' && item.targetId.length > 0)
    .map(({ botId, targetId }) => ({ botId, targetId }))
}

// 目标列表操作:与 client.js LOGIC 段同形,parity 测试锁定不漂移。
// botId/targetId 字符集均不含 '/',拼接键无歧义;与 dsh-im delivery-service 共用 ID 规格。
export function imTargetKey(item) {
  return item.botId + '/' + item.targetId
}

// 勾选幂等:同一 botId+targetId 只保留一份;勾选追加到尾部,取消即移除。
export function toggleImTargetList(list, botId, targetId, checked) {
  const wanted = { botId, targetId }
  const rest = list.filter((item) => imTargetKey(item) !== imTargetKey(wanted))
  return checked ? rest.concat([wanted]) : rest
}

export function removeImTargetFromList(list, botId, targetId) {
  return list.filter((item) => imTargetKey(item) !== botId + '/' + targetId)
}

// 取消注册:移除该 bot 全部目标。
export function unregisterImBotList(list, botId) {
  return list.filter((item) => item.botId !== botId)
}

// 已绑 bot:按首次绑定顺序去重。
export function imBoundBotIds(list) {
  const botIds = []
  for (const item of list) {
    if (!botIds.includes(item.botId)) botIds.push(item.botId)
  }
  return botIds
}

const WEBHOOK_SCHEMES = ['https:', 'http:']
const REDACTED = '[已隐藏]'

// 非空 userinfo 视为凭据(https://token:@host 的 token 在用户名位),按两段各自收集
function urlUserInfoSecrets(value) {
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = new URL(value)
    const secrets = []
    for (const part of [parsed.username, parsed.password]) {
      if (part.length === 0) continue
      secrets.push(part)
      try {
        const decoded = decodeURIComponent(part)
        if (decoded !== part) secrets.push(decoded)
      } catch {
        // 百分号编码非法时只保留原形态
      }
    }
    return secrets
  } catch {
    // 存量配置可能有不可解析的地址:按文本形态兜底收集 userinfo 段
    const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#\s@]+)@/.exec(value)
    if (match === null) return []
    const secrets = [match[1]]
    for (const part of match[1].split(':')) {
      if (part.length === 0) continue
      secrets.push(part)
      try {
        const decoded = decodeURIComponent(part)
        if (decoded !== part) secrets.push(decoded)
      } catch {
        // 百分号编码非法时只保留原形态
      }
    }
    return secrets
  }
}

// 上游错误信息可能原样带回目标地址:进 detail 前遮住 userinfo 凭据
function redactUserInfo(text, url) {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text
  for (const secret of urlUserInfoSecrets(url)) out = out.split(secret).join(REDACTED)
  return out
}

function isValidWebhookUrl(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0) return true
  try {
    const parsed = new URL(trimmed)
    if (WEBHOOK_SCHEMES.indexOf(parsed.protocol) < 0) return false
    // userinfo 会随投递地址进错误明细与日志,且不属于 webhook 的正常形态:直接拒绝
    return parsed.username.length === 0 && parsed.password.length === 0
  } catch {
    return false
  }
}

// 全局通知配置写侧校验:顶层键白名单,值域内即归一通过。
export function validateNotifyPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: '补丁须为对象' }
  const known = ['enabled', 'quotaThresholdPct', 'balanceThreshold', ...SLOPE_CONFIG_FIELDS, 'resetNotice', 'toast', 'webhookUrl', 'imTargets']
  for (const key of Object.keys(patch)) {
    if (known.indexOf(key) < 0) return { ok: false, reason: '未知配置项: ' + key }
  }
  const next = {}
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, reason: 'enabled 须为布尔' }
    next.enabled = patch.enabled
  }
  if ('quotaThresholdPct' in patch) {
    const pct = patch.quotaThresholdPct
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0 || pct > PERCENT_BASE) return { ok: false, reason: 'quotaThresholdPct 须为 (0,100] 内数值' }
    next.quotaThresholdPct = pct
  }
  if ('balanceThreshold' in patch) {
    const value = patch.balanceThreshold
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) return { ok: false, reason: 'balanceThreshold 须为非负数值或 null' }
    next.balanceThreshold = value
  }
  for (const key of SLOPE_CONFIG_FIELDS) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      return { ok: false, reason: key + ' 须为正数或 null' }
    }
    next[key] = value
  }
  if ('resetNotice' in patch) {
    if (typeof patch.resetNotice !== 'boolean') return { ok: false, reason: 'resetNotice 须为布尔' }
    next.resetNotice = patch.resetNotice
  }
  if ('toast' in patch) {
    if (typeof patch.toast !== 'boolean') return { ok: false, reason: 'toast 须为布尔' }
    next.toast = patch.toast
  }
  if ('webhookUrl' in patch) {
    if (!isValidWebhookUrl(patch.webhookUrl)) return { ok: false, reason: 'webhookUrl 须为不含用户信息的 http(s) URL 或空串' }
    next.webhookUrl = String(patch.webhookUrl).trim()
  }
  if ('imTargets' in patch) {
    const list = patch.imTargets
    if (!Array.isArray(list)) return { ok: false, reason: 'imTargets 须为数组' }
    if (list.length > IM_TARGETS_MAX) return { ok: false, reason: 'imTargets 超过上限' }
    const seen = new Set()
    const targets = []
    for (const item of list) {
      const normalized = normalizeImTargets([item])[0]
      if (normalized === undefined) return { ok: false, reason: 'imTargets 项须为含 botId 与 targetId 的对象' }
      // 字符集规格与 dsh-im delivery-service 一致:落库前拦截,防投递静默失败
      if (!IM_BOT_ID_PATTERN.test(normalized.botId)) return { ok: false, reason: 'botId 格式非法' }
      if (!IM_TARGET_ID_PATTERN.test(normalized.targetId)) return { ok: false, reason: 'targetId 格式非法' }
      const key = normalized.botId + '/' + normalized.targetId
      if (seen.has(key)) return { ok: false, reason: 'imTargets 存在重复项' }
      seen.add(key)
      targets.push(normalized)
    }
    next.imTargets = targets
  }
  return { ok: true, patch: next }
}

// 账号 notify 覆盖归一:仅保留三字段中值域合法的键,值域与全局校验一致。
export function normalizeAccountNotify(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const result = {}
  if ('quotaThresholdPct' in source) {
    const pct = source.quotaThresholdPct
    if (pct === null || (typeof pct === 'number' && Number.isFinite(pct) && pct > 0 && pct <= PERCENT_BASE)) result.quotaThresholdPct = pct
  }
  if ('balanceThreshold' in source) {
    const value = source.balanceThreshold
    if (value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)) result.balanceThreshold = value
  }
  for (const key of SLOPE_CONFIG_FIELDS) {
    if (!(key in source)) continue
    const value = source[key]
    if (value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0)) result[key] = value
  }
  if ('resetNotice' in source && typeof source.resetNotice === 'boolean') result.resetNotice = source.resetNotice
  return result
}

// ---- 投影 / 认领 / webhook(turn-notify 同构语义) ----

// 通知投影:环形容量 + 读取时过期清理;now 注入便于测试。
// 读侧恒为全量快照,变更通知由公共 WS 总线承担(长轮询已废除,不保留挂起通道)。
export function createProjection({ capacity = PROJECTION_CAPACITY, ttlMs = PROJECTION_TTL_MS, now = Date.now }) {
  const ring = []
  let version = 0
  return {
    push(unit) {
      const current = now()
      while (ring.length > 0 && current - ring[0].ts > ttlMs) ring.shift()
      ring.push(unit)
      while (ring.length > capacity) ring.shift()
      version += 1
    },
    version: () => version,
    list() {
      const current = now()
      while (ring.length > 0 && current - ring[0].ts > ttlMs) ring.shift()
      return ring.slice()
    },
  }
}

// 认领决策(读阶段):done 标记终态只补已读;有效他锁跳过;过期锁接管;无锁认领。
// 值非法视为无锁接管;锁归属自己视为继续(重试补完成标记)。
export function decideClaim({ stored, done, now, windowId, lockTtlMs = CLAIM_LOCK_TTL_MS }) {
  if (done !== null && done !== undefined) return 'done'
  if (stored === null || stored === undefined) return 'claim'
  let lock = null
  try {
    lock = JSON.parse(stored)
  } catch {
    lock = null
  }
  if (lock === null || typeof lock !== 'object' || typeof lock.at !== 'number' || typeof lock.wid !== 'string') return 'takeover'
  if (now - lock.at >= lockTtlMs) return 'takeover'
  return lock.wid === windowId ? 'claim' : 'skip'
}

// 通知事件字段到 webhook 结构化字段的一比一映射(text 随行)。
export function buildWebhookPayload(unit) {
  return {
    text: unit.text,
    event: unit.id,
    kind: unit.kind,
    account: unit.accountName,
    accountId: unit.accountId,
    label: unit.label,
    detail: unit.detail,
    ts: unit.ts,
  }
}

// webhook 直发:未配置跳过;任何失败不抛出(fire-and-forget,不重试)。
// 返回真实投递结果供测试按钮呈现,真实通知路径以 void 忽略。
export async function sendWebhook({ url, payload, fetchImpl = fetch, signal }) {
  if (typeof url !== 'string' || url.trim().length === 0) return { ok: false, detail: '未配置 webhook' }
  try {
    const timeoutSignal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
    const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    const response = await fetchImpl(url.trim(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: requestSignal,
    })
    return { ok: response.ok, detail: 'HTTP ' + response.status }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return { ok: false, detail: redactUserInfo(message, url) }
  }
}

// settings 读数归一:字段类型异常回退默认值,读侧宽松与写侧校验宽松度一致。
export function resolvedNotifySettings(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const fallback = defaultNotifySettings()
  const bool = (value, fallbackValue) => (typeof value === 'boolean' ? value : fallbackValue)
  const pct = finiteNumber(source.quotaThresholdPct)
  const balance = source.balanceThreshold === null || source.balanceThreshold === undefined
    ? null
    : finiteNumber(source.balanceThreshold)
  const slopeThreshold = (key) => {
    if (source[key] === null || source[key] === undefined) return null
    const value = finiteNumber(source[key])
    return Number.isFinite(value) && value > 0 ? value : null
  }
  return {
    enabled: bool(source.enabled, fallback.enabled),
    quotaThresholdPct: Number.isFinite(pct) && pct > 0 && pct <= PERCENT_BASE ? pct : fallback.quotaThresholdPct,
    balanceThreshold: Number.isFinite(balance) && balance >= 0 ? balance : null,
    quotaSlope10mPct: slopeThreshold('quotaSlope10mPct'),
    quotaSlope1hPct: slopeThreshold('quotaSlope1hPct'),
    balanceSlope10m: slopeThreshold('balanceSlope10m'),
    balanceSlope1h: slopeThreshold('balanceSlope1h'),
    resetNotice: bool(source.resetNotice, fallback.resetNotice),
    toast: bool(source.toast, fallback.toast),
    webhookUrl: typeof source.webhookUrl === 'string' ? source.webhookUrl : '',
    imTargets: normalizeImTargets(source.imTargets),
  }
}

// 面板可见配置:webhookUrl 属 secret,响应只回显是否已配置,不把目标地址交给浏览器;
// 修改需重新输入完整地址,清除走显式空串写入
export function publicNotify(resolved) {
  return {
    enabled: resolved.enabled,
    quotaThresholdPct: resolved.quotaThresholdPct,
    balanceThreshold: resolved.balanceThreshold,
    quotaSlope10mPct: resolved.quotaSlope10mPct,
    quotaSlope1hPct: resolved.quotaSlope1hPct,
    balanceSlope10m: resolved.balanceSlope10m,
    balanceSlope1h: resolved.balanceSlope1h,
    resetNotice: resolved.resetNotice,
    toast: resolved.toast,
    imTargets: resolved.imTargets,
    webhookConfigured: typeof resolved.webhookUrl === 'string' && resolved.webhookUrl.trim().length > 0,
  }
}

// botId 写侧校验:与 dsh-im delivery-service 的 BOT_ID 规格一致。
export function isValidImBotId(value) {
  return typeof value === 'string' && IM_BOT_ID_PATTERN.test(value)
}
