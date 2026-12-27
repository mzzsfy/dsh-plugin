// 巡检变更的外部通知:webhook 与 dsh-im 的配置校验/归一/投递。
// 与 usage-panel / turn-notify 同一套语义:webhook 地址属 secret(响应不回显),
// IM 目标委托 dsh-im 服务投递;任何失败不抛出(fire-and-forget,不重试)。

export const NOTIFY_TIMEOUT_MS = 10 * 1000
export const IM_TARGETS_MAX = 16
const IM_BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const IM_TARGET_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/
const WEBHOOK_SCHEMES = ['http:', 'https:']
const WEBHOOK_URL_ERROR = 'webhookUrl 须为不含用户信息的 http(s) URL 或空串'
const IM_TARGET_ERROR = 'imTargets 项须为含 botId 与 targetId 的对象'
export const CHANGE_TITLE = '模型指纹匹配变更'
// 脚本/日志里不得出现换行或 NUL,统一压平成空格
const flattenText = (text) => String(text).replace(/[\r\n\0]/g, ' ')
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi

export function defaultNotify() {
  return { webhookUrl: '', imTargets: [] }
}

// 上游错误信息可能回显目标地址的 userinfo,离开本模块前遮住凭据
export function redactUrlUserinfo(text) {
  return String(text).replace(URL_USERINFO, '$1***@')
}

// 读侧宽松归一:字段形态异常回落默认值/过滤非法项,仅保留两字段。
export function normalizeImTargets(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const targets = []
  for (const item of raw) {
    if (targets.length >= IM_TARGETS_MAX) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    if (typeof item.botId !== 'string' || item.botId.length === 0) continue
    if (typeof item.targetId !== 'string' || item.targetId.length === 0) continue
    const key = item.botId + '/' + item.targetId
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({ botId: item.botId, targetId: item.targetId })
  }
  return targets
}

export function normalizeNotify(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    webhookUrl: typeof source.webhookUrl === 'string' ? source.webhookUrl.trim() : '',
    imTargets: normalizeImTargets(source.imTargets),
  }
}

export function isValidImBotId(value) {
  return typeof value === 'string' && IM_BOT_ID_PATTERN.test(value)
}

// 写侧严格校验:顶层键白名单,值不合法直接拒绝,不做静默剔除。
export function validateNotifyPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: '补丁须为对象' }
  const known = ['webhookUrl', 'imTargets']
  for (const key of Object.keys(patch)) {
    if (!known.includes(key)) return { ok: false, reason: '未知配置项: ' + key }
  }
  const next = {}
  if ('webhookUrl' in patch) {
    if (typeof patch.webhookUrl !== 'string') return { ok: false, reason: 'webhookUrl 须为字符串' }
    const trimmed = patch.webhookUrl.trim()
    if (trimmed.length > 0) {
      let parsed
      try { parsed = new URL(trimmed) } catch {
        return { ok: false, reason: WEBHOOK_URL_ERROR }
      }
      if (!WEBHOOK_SCHEMES.includes(parsed.protocol)) return { ok: false, reason: WEBHOOK_URL_ERROR }
      if (parsed.username.length > 0 || parsed.password.length > 0) return { ok: false, reason: WEBHOOK_URL_ERROR }
    }
    next.webhookUrl = trimmed
  }
  if ('imTargets' in patch) {
    const list = patch.imTargets
    if (!Array.isArray(list)) return { ok: false, reason: 'imTargets 须为数组' }
    if (list.length > IM_TARGETS_MAX) return { ok: false, reason: 'imTargets 超过上限' }
    const seen = new Set()
    const targets = []
    for (const item of list) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: IM_TARGET_ERROR }
      const keys = Object.keys(item)
      if (keys.length !== 2 || !keys.includes('botId') || !keys.includes('targetId')) return { ok: false, reason: IM_TARGET_ERROR }
      if (typeof item.botId !== 'string' || typeof item.targetId !== 'string') return { ok: false, reason: IM_TARGET_ERROR }
      if (!IM_BOT_ID_PATTERN.test(item.botId)) return { ok: false, reason: 'botId 格式非法' }
      if (!IM_TARGET_ID_PATTERN.test(item.targetId)) return { ok: false, reason: 'targetId 格式非法' }
      const key = item.botId + '/' + item.targetId
      if (seen.has(key)) return { ok: false, reason: 'imTargets 存在重复项' }
      seen.add(key)
      targets.push({ botId: item.botId, targetId: item.targetId })
    }
    next.imTargets = targets
  }
  return { ok: true, patch: next }
}

// 面板可见配置:webhook 地址不回传明文,仅回显是否已配置。
export function publicNotify(config) {
  const resolved = normalizeNotify(config)
  return { webhookConfigured: resolved.webhookUrl.length > 0, imTargets: resolved.imTargets }
}

// IM 目标列表操作:client.js 镜像同形实现,parity 测试锁定不漂移。
export function imTargetKey(item) {
  return item.botId + '/' + item.targetId
}

export function toggleImTargetList(list, botId, targetId, checked) {
  const wanted = { botId, targetId }
  const rest = list.filter((item) => imTargetKey(item) !== imTargetKey(wanted))
  return checked ? rest.concat([wanted]) : rest
}

export function removeImTargetFromList(list, botId, targetId) {
  return list.filter((item) => imTargetKey(item) !== botId + '/' + targetId)
}

export function unregisterImBotList(list, botId) {
  return list.filter((item) => item.botId !== botId)
}

export function imBoundBotIds(list) {
  const botIds = []
  for (const item of list) {
    if (!botIds.includes(item.botId)) botIds.push(item.botId)
  }
  return botIds
}

// 变更文案:桌面通知 body 与外部推送共用,防两处文案漂移。
export function changeBody({ provider, model, from, to }) {
  const label = (item) => (from.name === to.name ? item.id : item.name)
  return flattenText(`${provider}/${model}：${label(from)} → ${label(to)}`)
}

export function buildChangePayload(change) {
  const plain = (match) => (match ? { id: match.id, name: match.name, probability: match.probability ?? null } : null)
  return {
    text: `${CHANGE_TITLE}：${changeBody(change)}`,
    event: 'change',
    provider: change.provider,
    model: change.model,
    at: change.at,
    from: plain(change.from),
    to: plain(change.to),
  }
}

export function buildTestPayload() {
  return { text: `${CHANGE_TITLE}：测试通知`, event: 'test' }
}

// webhook 直发:未配置跳过;返回真实结果供测试按钮呈现,真实通知忽略结果。
export async function sendWebhook({ url, payload, fetchImpl = fetch, signal, timeoutMs = NOTIFY_TIMEOUT_MS }) {
  if (typeof url !== 'string' || url.trim().length === 0) return { ok: false, detail: '未配置 webhook' }
  const endpoint = url.trim()
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: requestSignal,
    })
    return { ok: response.ok, detail: 'HTTP ' + response.status }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return { ok: false, detail: redactUrlUserinfo(message) }
  }
}

// dsh-im 投递错误码到 HTTP 状态的映射,未收录错误按网关失败处理。
export const IM_ERROR_STATUS = { 'bad-request': 400, 'unknown-bot': 404, 'bot-not-connected': 503 }

// 逐目标投递并真实结算,测试按钮与真实通知共用;dshIm 缺失由调用方判定。
export async function sendImTargets({ dshIm, targets, text, signal, timeoutMs = NOTIFY_TIMEOUT_MS }) {
  return Promise.all(targets.map(async ({ botId, targetId }) => {
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
      await dshIm.send(botId, targetId, text, { signal: requestSignal })
      return { botId, targetId, ok: true, detail: 'sent' }
    } catch (error) {
      return { botId, targetId, ok: false, detail: error && error.code ? error.code : 'delivery-failed' }
    }
  }))
}
