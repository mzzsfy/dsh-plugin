/**
 * 持续工作:AI 未声明结案就结束回合时,补一条用户消息把它拉回。
 *
 * 装配提示词、恢复引擎、冷启动扫描和界面接口。判定与调度分别住在 closure / engine / scan。
 */

import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, resolveConfig } from './config.mjs'
import { createEngine, ERROR_DELAYS_MS } from './engine.mjs'
import { probeConnectivity } from './offline.mjs'
import { recoveryJournal } from './recovery-journal.mjs'
import { attachReminder } from './reminder.mjs'
import { withRouteGate } from './route-gate.mjs'
import { scanStoredSessions, trace } from './scan.mjs'
import { NAMESPACE, panelDefaults, readSettings, writeSettings } from './settings.mjs'

export const name = 'keep-working'

/** cordis FiberState.ACTIVE;卸载后微任务可能才跑到,需按数值判定。 */
const FIBER_STATE_ACTIVE = 2

/** 缺 agents、systemPrompt 或 sessionQuery 时干净禁用:不注册任何服务与提示词。 */
export const inject = ['agents', 'systemPrompt', 'sessionQuery']

export const SECTION_NAME = 'keep-working:closure'

export const PROMPT_TEXT =
  `[keepWork]结束本回合必须二选一：
受阻 → 末行单独写 TASK_BLOCKED: 实际原因
已完成 → 正常总结，最后一行单独写 TASK_DONE`

/**
 * 结案段落排在宿主的文件引用建议之后:宿主那段写着"不要只为列出源文件调
 * present",结案规则与它无关,但要压在它之后才不会被宿主那句读成优先规则。
 */
export function buildSection(systemPrompt) {
  return {
    name: SECTION_NAME,
    order: systemPrompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES') + 1,
    text: PROMPT_TEXT,
  }
}

/** 冷启动等宿主服务就绪再扫,避免与 profile 装配抢时序。 */
const SCAN_DELAY_MS = 5_000
const RETRY_DELAYS_MS = [SCAN_DELAY_MS, 2 * SCAN_DELAY_MS]
const ARCHIVE_DELAYS_MS = [...RETRY_DELAYS_MS, 4 * SCAN_DELAY_MS, 8 * SCAN_DELAY_MS, 60_000]

/**
 * 交接状态按 DSH_HOME 分区。热重载会换模块，尚未落盘的撤销不能随旧模块丢失。
 * refs 记录仍持有该 home 共享表的 apply 代数;旧代最终清理不得清掉新代表。
 */
const streamsByHome = globalThis[Symbol.for('@mzzsfy/dsh-keep-working/recovery-streams')] ??= new Map()

function acquireStreams(home) {
  let streams = streamsByHome.get(home)
  if (streams === undefined) {
    streams = { pendingTakeovers: new Map(), inFlightResumes: new Map(), refs: 0 }
    streamsByHome.set(home, streams)
  }
  streams.refs += 1
  return streams
}

function clearStreams(home, streams) {
  streams.pendingTakeovers.clear()
  streams.inFlightResumes.clear()
  if (!streams.journalState?.changes.size && !streams.journalState?.cancelUnrestored &&
      streamsByHome.get(home) === streams) streamsByHome.delete(home)
}

/** 释放本代所有权;仅最终卸载且无其它代持有时清表。 */
function releaseStreams(home, streams, final) {
  if (streams.refs > 0) streams.refs -= 1
  if (final && streams.refs === 0) clearStreams(home, streams)
  return streams.refs
}

/** 测试观测:共享表引用数与待接管/在途条目。 */
export const __test = {
  streams: (home) => {
    const streams = streamsByHome.get(home)
    if (streams === undefined) return undefined
    return {
      refs: streams.refs,
      pending: streams.pendingTakeovers.size,
      inFlight: streams.inFlightResumes.size,
    }
  },
}

/** 待接管项只在 freshMs 窗口内有效,超过即视为上代遗留。 */
function pruneTakeovers(store, maxAgeMs, now = Date.now()) {
  const cutoff = now - maxAgeMs
  for (const [sessionId, entry] of store) {
    if ((entry?.at ?? 0) < cutoff) store.delete(sessionId)
  }
}

function sameConfig(left, right) {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every((key) => Object.is(left[key], right[key]))
}

/** 面板请求体上限,防止畸形请求撑爆内存。 */
const BODY_LIMIT_BYTES = 64 * 1024

export const Config = z.object(Object.fromEntries(
  Object.entries(DEFAULTS).map(([key, value]) => [key, z[typeof value]().default(value).volatile()]),
))

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  const declared = Number(req.headers?.['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > BODY_LIMIT_BYTES) {
    req.pause?.()
    throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT_BYTES) {
      req.pause?.()
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? {} : JSON.parse(text)
}

function sendRouteError(res, error, fallbackStatus = 400) {
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : fallbackStatus
  sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
}

export async function apply(ctx, config) {
  let createUserMessage
  try {
    ;({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
  } catch (error) {
    ctx.logger.warn(
      `[keep-working] 消息构造器不可用,插件停用: ${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }

  if (typeof createUserMessage !== 'function') {
    ctx.logger.warn('[keep-working] 消息构造器不可用,插件停用')
    return
  }
  if (typeof ctx.get('sessionQuery')?.observeSession !== 'function') {
    ctx.logger.warn('[keep-working] sessionQuery.observeSession 不可用,插件停用')
    return
  }

  let runtime
  let scanEnabled = false
  // 显式请求重开一轮(启动 / 重新开启扫描 / 主动重建),与设置更新区分开
  let scanFresh = true
  let engine
  let appliedConfig
  const currentConfig = () => resolveConfig(config, readSettings(ctx))
  let section
  // 跨代交接:旧代 resume 在途时被设置重建打断,已物化 agent 的恢复消息由新代补投
  // 同一会话只允许一个在途 resume,防新代扫描重复物化
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const streams = acquireStreams(home)
  const pendingTakeovers = streams.pendingTakeovers
  const inFlightResumes = streams.inFlightResumes
  let streamsReleased = false
  let setupComplete = false
  const releaseOwnership = (final) => {
    if (!streamsReleased) {
      streamsReleased = true
      return releaseStreams(home, streams, final)
    }
    if (final && streams.refs === 0) clearStreams(home, streams)
    return streams.refs
  }

  const stopScan = (handoffAllowed) => {
    const state = runtime
    if (state === undefined) return
    runtime = undefined
    state.handoffAllowed = handoffAllowed
    state.cancelled = true
    state.abort.abort()
    state.seen.clear()
    if (state.scanTimer !== undefined) clearTimeout(state.scanTimer)
  }

  const stopRuntime = (final) => {
    const remaining = releaseOwnership(final)
    stopScan(!final || remaining > 0)
    if (streams.stopScan === stopScan) streams.stopScan = undefined
    const activeEngine = engine
    const removeSection = section
    engine = undefined
    section = undefined
    try {
      activeEngine?.dispose(!final || remaining > 0)
      if (streams.engine === activeEngine) streams.engine = undefined
    } finally {
      removeSection?.()
    }
  }

  // scanFresh 为真时重开一轮;否则只换掉未结束的扫描
  const refreshScan = (resolved) => {
    const enabled = resolved.scanOnBoot && !resolved.paused
    const shouldScan = enabled && (scanFresh || !scanEnabled || runtime !== undefined)
    scanFresh = false
    scanEnabled = enabled
    stopScan(true)
    if (!shouldScan) return
    pruneTakeovers(pendingTakeovers, resolved.freshMs)
    const state = {
      scanTimer: undefined,
      cancelled: false,
      abort: new AbortController(),
      seen: new Set(),
      progress: {},
      handoffAllowed: false,
    }
    runtime = state
    let discoveryFailures = 0
    let archiveWaits = 0
    let scanned = 0
    let resumed = 0
    const schedule = (delay) => {
      if (runtime !== state || state.cancelled || state.scanTimer !== undefined) return
      state.scanTimer = setTimeout(runScan, delay)
      state.scanTimer.unref?.()
    }
    const runScan = async () => {
      state.scanTimer = undefined
      const scanEngine = engine
      const isActive = () => scanEngine !== undefined && streams.engine === scanEngine && runtime === state && !state.cancelled
      let scanResult
      if (!isActive()) return
      try {
        scanResult = await scanStoredSessions({
          ctx,
          config: resolved,
          createUserMessage,
          seen: state.seen,
          pendingTakeovers,
          inFlightResumes,
          takeover: (entry) => {
            // 最终卸载后没有后继者,迟到的物化结果不得再写回交接表
            if (state.handoffAllowed === false) return false
            pendingTakeovers.set(entry.sessionId, { ...entry, at: Date.now() })
            return true
          },
          signal: state.abort.signal,
          isActive,
          isRealtimeRecovering: (id, events) => scanEngine.ownsRecovery(id, events),
          isRetryStopped: scanEngine.isRetryStopped,
          recoverFromScan: (id, events, messageId, submit) => isActive()
            ? scanEngine.recoverFromScan(id, events, messageId, submit)
            : 'pending',
          scanProgress: state.progress,
        })
      } catch (error) {
        if (!isActive()) return
        trace(`扫描异常 ${error instanceof Error ? error.message : String(error)}`)
        try { ctx.logger?.warn?.(`[keep-working] 启动扫描失败: ${error instanceof Error ? error.message : String(error)}`) } catch {}
        scanResult = { retryDiscovery: true, incompleteReason: '扫描异常', remaining: state.progress.queue?.size ?? 0 }
      }
      if (!isActive()) return
      scanned += scanResult.scanned ?? 0
      resumed += scanResult.resumed ?? 0
      let delay
      if (scanResult.nextBatch) delay = 0
      else if (scanResult.retry) delay = SCAN_DELAY_MS
      else if (scanResult.waitForArchives) delay = ARCHIVE_DELAYS_MS[archiveWaits++]
      else if (scanResult.retryDiscovery) delay = RETRY_DELAYS_MS[discoveryFailures++]
      const continuing = delay !== undefined || scanResult.waitForResumes
      const status = scanResult.complete ? '收工' : continuing ? '续批' : '未完成'
      trace(`扫描${status}(source=${scanResult.source ?? 'none'}, listed=${scanResult.listed ?? 0}, scanned=${scanned}, resumed=${resumed}, remaining=${scanResult.remaining}, handoffs=${scanResult.handoffs ?? 0}, reason=${scanResult.incompleteReason ?? '完成'})`)
      if (delay !== undefined) return schedule(delay)
      if (scanResult.waitForResumes) {
        // 等宿主物化落地(含拒绝)再排下一批,不轮询、不阻塞本轮,也给旧代留下登记交接项的时间。
        const wake = () => schedule(0)
        if (inFlightResumes.size) Promise.race(inFlightResumes.values()).then(wake, wake)
        else wake()
        return
      }
      runtime = undefined
    }
    schedule(SCAN_DELAY_MS)
  }

  try {
    // 文件热替换先从 registry 删除模块；正常停用先销毁 fiber。清理 effect 时已无法区分。
    let replacing = false
    ctx.on('internal/plugin', fiber => {
      if (fiber === ctx.fiber && fiber.uid === null && fiber.runtime) {
        replacing = ctx.registry.has(fiber.runtime.callback) === false
      }
    }, { global: true })
    ctx.effect(() => () => stopRuntime(!setupComplete || (ctx.fiber?.uid === null && !replacing)), 'keep-working lifecycle')
    const resolved = currentConfig()
    appliedConfig = resolved
    const promptApi = ctx.get('systemPrompt')
    if (typeof promptApi?.section === 'function' && typeof promptApi?.getSectionOrder === 'function') {
      section = promptApi.section(buildSection(promptApi))
    } else {
      ctx.logger?.warn?.('[keep-working] 宿主缺少 prompt 段落接口,仅恢复不注入结案规则')
    }
    const journal = recoveryJournal(home, (message) => {
      try { ctx.logger?.warn?.(`[keep-working] ${message}`) } catch {}
    })
    streams.journalState ??= { changes: new Map(), cancelUnrestored: false }
    engine = createEngine({ ctx, config: resolved, createUserMessage, probe: probeConnectivity, journal, journalState: streams.journalState })
    streams.stopScan?.(true)
    streams.stopScan = stopScan
    streams.engine?.dispose(true)
    streams.engine = engine
    engine.attach()
    ctx.effect(
      () => attachReminder({
        ctx,
        createUserMessage,
        readConfig: () => config,
        readOverrides: () => readSettings(ctx),
      }),
      'keep-working reminder',
    )
    refreshScan(resolved)
  } catch (error) {
    try {
      stopRuntime(true)
    } catch {
      // 清理异常不能顶掉原始启动失败
    }
    throw error
  }

  let rebuildQueued = false
  const scheduleRebuild = () => {
    if (rebuildQueued) return
    rebuildQueued = true
    // 事件由设置服务在 update 内部同步发出,直接重建会在服务栈里重入 describe
    queueMicrotask(() => {
      rebuildQueued = false
      if (ctx.fiber?.state !== FIBER_STATE_ACTIVE) return
      try {
        const resolved = currentConfig()
        if (sameConfig(appliedConfig, resolved)) return
        appliedConfig = resolved
        engine.updateConfig(resolved)
        refreshScan(resolved)
      } catch (error) {
        // 渲染期异常不能冒成未捕获异常拖垮宿主,保留告警并停下自动恢复
        ctx.logger?.warn?.(`[keep-working] 设置变更后重建失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }
  ctx.effect(() => {
    const offVolatile = ctx.on('loader/volatile-update', scheduleRebuild)
    return () => offVolatile?.()
  }, 'keep-working volatile reload')

  ctx.inject(['settings'], (settingsCtx) => {
    // 面板字段由本插件自绘,关掉宿主按 schema 自动生成的表单
    settingsCtx.effect(
      () => settingsCtx.settings?.configure?.({ auto: false }, ctx.fiber),
      'keep-working settings presentation',
    )
    // 设置写入后 cordis Config 的 volatile 字段随之更新,重建运行期以采用新值
    // 部分宿主版本只发 settings 事件而不发 volatile-update,两条路都接,微任务合批
    settingsCtx.effect(() => {
      const offSettings = settingsCtx.on('settings/document-updated', (namespace) => {
        if (namespace === NAMESPACE) scheduleRebuild()
      })
      return () => offSettings?.()
    }, 'keep-working settings reload')
  })

  ctx.inject(['webServer'], (serverCtx) => {
    serverCtx.effect(() => serverCtx.webServer.register({
      kind: 'exact',
      path: '/api/keep-working/retry',
      handler: withRouteGate(ctx, async (req, res) => {
        res.setHeader('cache-control', 'no-store')
        const read = req.method === 'GET'
        if (!read && req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        let sessionId, seq
        try {
          if (read) sessionId = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams.get('sessionId')
          else ({ sessionId, seq } = (await readJsonBody(req)) ?? {})
        } catch (error) {
          return sendRouteError(res, error)
        }
        if (typeof sessionId !== 'string' || !sessionId.trim() || (!read && (!Number.isSafeInteger(seq) || seq < 0))) {
          return sendJson(res, 400, { ok: false, error: '会话或报错序号无效' })
        }
        if (!engine || streams.engine !== engine) return sendJson(res, 503, { ok: false, error: '自动继续暂不可用' })
        if (read) return sendJson(res, 200, { ok: true, retry: engine.pendingRetry(sessionId) })
        sendJson(res, 200, { ok: true, stopped: engine.stopRetry(sessionId, seq) })
      }),
    }), 'keep-working retry route')
    serverCtx.effect(
      () =>
        serverCtx.webServer.register({
          kind: 'exact',
          path: '/api/keep-working/config',
          handler: withRouteGate(ctx, async (req, res) => {
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, value: currentConfig(), defaults: panelDefaults(), retryDelaysMs: ERROR_DELAYS_MS })
              return
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            let patch
            try {
              patch = await readJsonBody(req)
            } catch (error) {
              sendRouteError(res, error)
              return
            }
            if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
              sendJson(res, 400, { ok: false, error: '请求体必须是对象' })
              return
            }
            try {
              if (!(await writeSettings(ctx, patch))) {
                sendJson(res, 503, { ok: false, error: '设置服务不可用' })
                return
              }
            } catch (error) {
              // 宿主拒绝写入:修订冲突可重试,条目缺失说明插件没被当成可配置项
              sendRouteError(res, error, error?.code === 'SETTINGS_CONFLICT' ? 409 : 400)
              return
            }
            sendJson(res, 200, { ok: true, value: currentConfig() })
          }),
        }),
      'keep-working config route',
    )
  })

  setupComplete = true
}
