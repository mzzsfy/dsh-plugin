// 模型指纹检测路由:被动快照 + 显式 POST 触发的识别(会真实调用上游并计费)。
// 路由复用宿主连接闸门,不新增认证层;写请求走宿主闸门 + 同源 + JSON 三重闸门。

import { errorMessageOf, isVerifiedIdentification } from './dubias.mjs'
import { z } from 'zod'
import { interruptible } from './identify-run.mjs'
import { DIRECTORY_TIMEOUT_MS, INTERVAL_UNAVAILABLE, VERIFY_FIRST } from './monitor.mjs'
import { monitorConfig } from './history.mjs'
import { withRouteGate } from './route-gate.mjs'
import {
  IM_ERROR_STATUS, buildTestPayload, defaultNotify, isValidImBotId, publicNotify,
  redactUrlUserinfo, sendImTargets, sendWebhook, validateNotifyPatch,
} from './notify.mjs'

const ROUTE_PREFIX = '/api/dsh-llm-pi-gateway/fingerprint'
const IDENTIFY_ROUTE = `${ROUTE_PREFIX}/identify`
const REFRESH_ROUTE = `${ROUTE_PREFIX}/refresh`
const HISTORY_ROUTE = `${ROUTE_PREFIX}/history`
const MONITOR_ROUTE = `${ROUTE_PREFIX}/monitor`
const NOTIFY_ROUTE = `${ROUTE_PREFIX}/notify`
const IM_TARGETS_ROUTE = `${ROUTE_PREFIX}/notify/im-targets`
const TEST_WEBHOOK_ROUTE = `${ROUTE_PREFIX}/notify/test-webhook`
const TEST_IM_ROUTE = `${ROUTE_PREFIX}/notify/test-im`
const MAX_STOPS = 200
const stopTarget = monitorConfig.pick({ provider: true, model: true }).strict()
const monitorRequest = z.union([
  monitorConfig.strict(),
  z.object({ stop: z.array(stopTarget).min(1).max(MAX_STOPS) }).strict(),
  stopTarget.extend({ action: z.literal('interval'), intervalMinutes: monitorConfig.shape.intervalMinutes.removeDefault() }),
])
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const SSE_CONTENT_TYPE = 'text/event-stream; charset=utf-8'
const MAX_BODY_BYTES = 16 * 1024
const HISTORY_FIELD_ERROR = '摘要须含 key'

// 历史路由的请求体:单个 summary 或 summaries 数组;缺 key 的条目不写
function historyTargets(body) {
  const list = Array.isArray(body.summaries) ? body.summaries : [body.summary ?? body]
  return list.filter((item) => item !== null && typeof item === 'object'
    && typeof item.key === 'string' && item.key.length > 0)
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
  res.end(JSON.stringify(payload))
}

function openStream(res, key, signal) {
  res.writeHead(200, {
    'content-type': SSE_CONTENT_TYPE,
    connection: 'keep-alive',
    'cache-control': 'no-cache',
  })
  const send = (event, data) => {
    if (signal.aborted || res.destroyed || res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify({ ...data, key })}\n\n`)
  }
  send('start')
  return {
    hooks: {
      onChallenge: (index, prompt, expected) => send('challenge', { index, prompt, expected }),
      onRequest: (index, request) => send('request', { index, ...request }),
      onRetry: (index, detail) => send('retry', { index, ...detail }),
      onDelta: (index, text) => send('delta', { index, text }),
      onReasoning: (index, text) => send('reasoning', { index, text }),
      onSample: (index, note) => send('sample', { index, ...note }),
    },
    finish(result) {
      send('result', { ...result, finishedAt: Date.now() })
      send('done')
      res.end()
    },
  }
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * 注册指纹路由(仅宿主 web 传输存在时生效)。
 * @param {object} ctx cordis 上下文
 * @param {{fingerprint: object, providersFor: Function, resolveCall: Function, identify?: Function, refresh?: Function, builtAt?: Function, history?: object, monitor?: object, monitorRoute?: Function, active?: Set<string>}} deps
 * @returns {() => void} 注销器
 */
export function registerFingerprintRoutes(ctx, { fingerprint, providersFor, resolveCall, identify, refresh, builtAt, history, monitor, monitorRoute, active = new Set() }) {
  const server = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  if (server === undefined || typeof server.register !== 'function') return () => {}
  const lifetime = new AbortController()
  const opening = new Map()
  const enabling = new Set()
  // active 还包含后台采样；只有手测会暂时撤销资格。
  const identifying = new Set()
  const snapshot = () => ({
    monitors: monitor.snapshot(), verified: monitor.verified(),
    ...(identifying.size && { identifying: [...identifying] }),
  })
  const readNotify = () => (typeof history?.notify === 'function' ? history.notify() : defaultNotify())
  const imAvailable = () => typeof ctx?.get === 'function' && ctx.get('dshIm') !== undefined
  const notifySnapshot = () => ({ notify: publicNotify(readNotify()), imAvailable: imAvailable() })
  async function configure(command, res) {
    const { provider, model, enabled } = command
    const key = `${provider}/${model}`
    if (lifetime.signal.aborted) return sendJson(res, 503, { error: '巡检服务已关闭' })
    if (command.action === 'interval') {
      try { await monitor.configure(command) } catch (error) {
        if (error?.message === INTERVAL_UNAVAILABLE) return sendJson(res, 409, { error: INTERVAL_UNAVAILABLE })
        return sendJson(res, 503, { error: '无法保存巡检间隔，请检查宿主存储后重试' })
      }
    } else if (!enabled) {
      const targets = command.stop ?? [{ provider, model }]
      // 先使查目录中的旧开启失效，再一次性入队，不能在批量停用中途穿插旧命令。
      const results = await Promise.allSettled(targets.map(target => {
        opening.get(`${target.provider}/${target.model}`)?.abort()
        return monitor.configure({ ...target, enabled: false })
      }))
      if (results.some(result => result.status === 'rejected')) {
        return sendJson(res, 503, { error: '有巡检未能停止，请刷新检查宿主存储和运行状态' })
      }
    } else {
      if (enabling.has(key)) return sendJson(res, 409, { error: '正在保存巡检设置，请勿重复开启' })
      if (!monitor.canEnable(key)) return sendJson(res, 409, { error: VERIFY_FIRST })
      opening.get(key)?.abort()
      const controller = new AbortController()
      opening.set(key, controller)
      const signal = AbortSignal.any([lifetime.signal, controller.signal, AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)])
      try {
        // 恢复已有任务沿用原路由，当前目录缺失或读取失败不阻止恢复；仅首次开启查目录。
        if (!monitor.hasTask?.(provider, model)) {
          const route = await interruptible(monitorRoute(provider, model), signal)
          signal.throwIfAborted()
          if (res.destroyed) return
          if (!route) return sendJson(res, 404, { error: '未找到可巡检的官方模型路由' })
        }
        // 查目录时复测可抢先；提交开启后不再允许同一路由的复测插队。
        enabling.add(key)
        try { await monitor.configure(command) } finally { enabling.delete(key) }
      } catch (error) {
        if (error?.message === VERIFY_FIRST) return sendJson(res, 409, { error: VERIFY_FIRST })
        if (controller.signal.aborted) return sendJson(res, 409, { error: '巡检操作已被较新的设置取代' })
        return sendJson(res, 503, { error: '无法开启巡检，请检查模型目录与宿主存储后重试' })
      } finally {
        if (opening.get(key) === controller) opening.delete(key)
      }
    }
    return sendJson(res, 200, snapshot())
  }
  const dispatch = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === ROUTE_PREFIX && (req.method === 'GET' || req.method === 'HEAD')) {
      const providers = await providersFor()
      const version = typeof builtAt === 'function' ? await Promise.resolve(builtAt()).catch(() => null) : null
      sendJson(res, 200, {
        routes: fingerprint.snapshot(),
        providers,
        builtAt: version,
        history: history?.snapshot?.() ?? {},
      })
      return
    }
    if (url.pathname === MONITOR_ROUTE && (req.method === 'GET' || req.method === 'POST')) {
      if (!monitor) return sendJson(res, 503, { error: '巡检服务不可用' })
      if (req.method === 'POST') {
        const parsed = monitorRequest.safeParse(await readJsonBody(req, MAX_STOPS * 1024).catch(() => null))
        if (!parsed.success) return sendJson(res, 400, { error: '请检查模型、巡检开关、间隔和思考等级；供应商标识不能含斜杠' })
        return configure(parsed.data, res)
      }
      return sendJson(res, 200, snapshot())
    }
    if (url.pathname === HISTORY_ROUTE && req.method === 'GET') {
      sendJson(res, 200, { history: history?.snapshot?.() ?? {} })
      return
    }
    if (url.pathname === HISTORY_ROUTE && req.method === 'POST') {
      if (typeof history?.putSummaries !== 'function') {
        sendJson(res, 501, { error: '指纹历史持久化未启用' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const targets = historyTargets(body)
        if (targets.length === 0) {
          sendJson(res, 400, { error: HISTORY_FIELD_ERROR })
          return
        }
        await history.putSummaries(targets)
        sendJson(res, 200, { history: history.snapshot() })
        return
      } catch (error) {
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    if (url.pathname === NOTIFY_ROUTE && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        sendJson(res, 200, notifySnapshot())
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        return
      }
      const check = validateNotifyPatch(body)
      if (!check.ok) {
        sendJson(res, 400, { error: check.reason })
        return
      }
      if (typeof history?.patchNotify !== 'function') {
        sendJson(res, 503, { error: '通知配置存储不可用' })
        return
      }
      try {
        await history.patchNotify(check.patch)
      } catch {
        sendJson(res, 503, { error: '无法保存通知配置，请检查宿主存储' })
        return
      }
      sendJson(res, 200, notifySnapshot())
      return
    }
    if (url.pathname === IM_TARGETS_ROUTE) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const dshIm = ctx.get('dshIm')
      if (dshIm === undefined) {
        sendJson(res, 503, { error: 'dsh-im 未安装' })
        return
      }
      const botId = url.searchParams.get('botId') ?? ''
      if (!isValidImBotId(botId)) {
        sendJson(res, 400, { error: 'botId 缺失或非法' })
        return
      }
      try {
        const targets = await dshIm.listTargets(botId)
        sendJson(res, 200, {
          targets: (Array.isArray(targets) ? targets : []).map(({ targetId, name, kind }) => ({ targetId, name, kind })),
        })
      } catch (error) {
        const code = error && error.code ? error.code : 'delivery-failed'
        sendJson(res, IM_ERROR_STATUS[code] ?? 502, { error: code })
      }
      return
    }
    if (url.pathname === TEST_WEBHOOK_ROUTE) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const result = await sendWebhook({
        url: readNotify().webhookUrl, payload: buildTestPayload(), signal: lifetime.signal,
      })
      sendJson(res, 200, { ...result, detail: redactUrlUserinfo(result.detail) })
      return
    }
    if (url.pathname === TEST_IM_ROUTE) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const dshIm = ctx.get('dshIm')
      if (dshIm === undefined) {
        sendJson(res, 200, { ok: false, detail: 'dsh-im 未安装' })
        return
      }
      const targets = readNotify().imTargets
      if (targets.length === 0) {
        sendJson(res, 200, { ok: false, detail: '未配置投递目标' })
        return
      }
      const results = await sendImTargets({
        dshIm, targets, text: buildTestPayload().text, signal: lifetime.signal,
      })
      sendJson(res, 200, { ok: results.every(item => item.ok), results })
      return
    }
    if (url.pathname === IDENTIFY_ROUTE && req.method === 'POST') {
      try {
        if (typeof identify !== 'function') {
          sendJson(res, 501, { error: '模型识别未启用' })
          return
        }
        const body = await readJsonBody(req)
        if (res.destroyed) return
        if (lifetime.signal.aborted) return sendJson(res, 503, { error: '识别服务已关闭' })
        const { provider, model, reasoningEffort } = body ?? {}
        if (!stopTarget.safeParse({ provider, model }).success || body.targets !== undefined) {
          return sendJson(res, 400, { error: '每次识别须指定一个 provider 和 model' })
        }
        const key = `${provider}/${model}`
        if (enabling.has(key)) return sendJson(res, 409, { error: '正在开启巡检，请稍后再识别' })
        if (active.has(key)) return sendJson(res, 409, { error: '该模型正在识别' })
        const target = resolveCall(provider, model)
        if (!target) return sendJson(res, 404, { error: `未找到可识别的官方 route: ${key}` })
        const item = { provider, model, reasoningEffort }
        const controller = new AbortController()
        const signal = AbortSignal.any([controller.signal, lifetime.signal])
        const abort = () => { if (!res.writableEnded) controller.abort() }
        active.add(key)
        opening.get(key)?.abort()
        res.once?.('close', abort)
        try {
          identifying.add(key)
          monitor?.refresh()
          // 先撤销旧资格，避免复测期间重启后凭旧结果恢复计费。
          try { if (monitor) await monitor.verify(item, false) }
          catch { return sendJson(res, 503, { error: '无法更新上次验证，请检查宿主存储后重新识别，本次未发送请求' }) }
          if (signal.aborted || res.destroyed) return res.end()
          const stream = body.stream === true ? openStream(res, key, signal) : null
          let result, seed
          try {
            result = await identify(item, target, { signal, ...stream?.hooks, onWindow: value => { seed = value } })
          } catch (error) {
            result = { error: errorMessageOf(error instanceof Error ? error.message : String(error)) }
          }
          const eligible = !signal.aborted && !res.destroyed && monitor && isVerifiedIdentification(result)
          const verified = eligible ? await monitor.verify(item, true, signal, seed) : false
          if (controller.signal.aborted || res.destroyed) return
          if (signal.aborted) return res.end()
          const outcome = { ...item, ...result, verified }
          if (eligible && !verified) outcome.verificationError = '巡检资格未保存，请检查宿主存储'
          else if (!verified && result.decision === 'scored') outcome.verificationError = monitor
            ? '本轮样本或排名不完整，未取得巡检资格' : '巡检服务未连接'
          if (stream) return stream.finish(outcome)
          return sendJson(res, 200, { results: [outcome] })
        } finally {
          active.delete(key)
          identifying.delete(key)
          res.removeListener?.('close', abort)
          if (!lifetime.signal.aborted) monitor?.refresh()
        }
      } catch (error) {
        if (res.destroyed) return
        if (res.headersSent) return res.end()
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    if (url.pathname === REFRESH_ROUTE && req.method === 'POST') {
      try {
        if (typeof refresh !== 'function') {
          sendJson(res, 501, { error: '模型识别未启用' })
          return
        }
        const outcome = await refresh()
        sendJson(res, 200, outcome)
        return
      } catch (error) {
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    sendJson(res, 404, { error: 'not found' })
  }
  const disposers = []
  function disposeRoutes() {
    lifetime.abort()
    for (const dispose of disposers.splice(0)) if (typeof dispose === 'function') dispose()
  }
  try {
    for (const path of [ROUTE_PREFIX, IDENTIFY_ROUTE, REFRESH_ROUTE, HISTORY_ROUTE, MONITOR_ROUTE,
      NOTIFY_ROUTE, IM_TARGETS_ROUTE, TEST_WEBHOOK_ROUTE, TEST_IM_ROUTE]) {
      disposers.push(server.register({ kind: 'exact', path, handler: withRouteGate(ctx, dispatch) }))
    }
    return disposeRoutes
  } catch (error) {
    disposeRoutes()
    throw error
  }
}
