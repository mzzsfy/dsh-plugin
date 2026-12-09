/**
 * 持续工作:AI 未声明结案就结束回合时,补一条用户消息把它拉回。
 *
 * 装配层只做四件事:注入提示词规则、挂上恢复引擎、冷启动扫描存储会话、
 * 暴露设置面板。判定与调度分别住在 closure / engine / scan。
 */

import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, resolveConfig } from './config.mjs'
import { createEngine } from './engine.mjs'
import { probeConnectivity } from './offline.mjs'
import { recoveryJournal } from './recovery-journal.mjs'
import { attachReminder } from './reminder.mjs'
import { withRouteGate } from './route-gate.mjs'
import { scanSettled, scanStoredSessions, trace, SCAN_RETRY_MIN_MS, nextScanRetryMs } from './scan.mjs'
import { NAMESPACE, PANEL_FIELDS, panelDefaults, readSettings, writeSettings } from './settings.mjs'

export const name = 'keep-working'

/** cordis FiberState.ACTIVE;卸载后微任务可能才跑到,需按数值判定。 */
const FIBER_STATE_ACTIVE = 2

/** 缺 agents、systemPrompt 或 sessionQuery 时干净禁用:不注册任何服务与提示词。 */
export const inject = ['agents', 'systemPrompt', 'sessionQuery']

export const SECTION_NAME = 'keep-working:closure'

export const PROMPT_TEXT =
  `[keepWork]任务未完成且能继续，必须继续。
结束本回合必须三选一：
受阻 → 末行单独写 TASK_BLOCKED: 实际原因
已完成，本回合改过文件（含源文件）→ 必须用 present 成功交付，再总结。再改已交付文件，必须重新 present。
已完成，本回合未改文件 → 正常回答，最后一行单独写 TASK_DONE
present 的时机以本段为准，不受"不要只为列出源文件调用 present"约束。`

/**
 * 结案段落必须排在宿主的文件引用建议之后:那段写着"不要只为列出源文件调
 * present",结案规则压在它后面才不会被读成例外。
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

/** 面板请求体上限,防止畸形请求撑爆内存。 */
const BODY_LIMIT_BYTES = 64 * 1024

export const Config = z
  .object({
    graceMs: z.number().default(DEFAULTS.graceMs).volatile(),
    cooldownMs: z.number().default(DEFAULTS.cooldownMs).volatile(),
    maxConsecutive: z.number().default(DEFAULTS.maxConsecutive).volatile(),
    backoffFactor: z.number().default(DEFAULTS.backoffFactor).volatile(),
    backoffMaxMs: z.number().default(DEFAULTS.backoffMaxMs).volatile(),
    scanOnBoot: z.boolean().default(DEFAULTS.scanOnBoot).volatile(),
    scanLimit: z.number().default(DEFAULTS.scanLimit).volatile(),
    freshMs: z.number().default(DEFAULTS.freshMs).volatile(),
    resumeGoals: z.boolean().default(DEFAULTS.resumeGoals).volatile(),
    resumePausedGoals: z.boolean().default(DEFAULTS.resumePausedGoals).volatile(),
    resumeSilentTurns: z.boolean().default(DEFAULTS.resumeSilentTurns).volatile(),
    pauseWhenOffline: z.boolean().default(DEFAULTS.pauseWhenOffline).volatile(),
    offlineCheckMs: z.number().default(DEFAULTS.offlineCheckMs).volatile(),
    classify: z.boolean().default(DEFAULTS.classify).volatile(),
    enforceClosure: z.boolean().default(DEFAULTS.enforceClosure).volatile(),
    retryableErrorPatterns: z.string().default(DEFAULTS.retryableErrorPatterns).volatile(),
    paused: z.boolean().default(DEFAULTS.paused).volatile(),
    continueText: z.string().default(DEFAULTS.continueText).volatile(),
    continueTextMaxTokens: z.string().default(DEFAULTS.continueTextMaxTokens).volatile(),
    continueTextSilent: z.string().default(DEFAULTS.continueTextSilent).volatile(),
    continueTextInterrupted: z.string().default(DEFAULTS.continueTextInterrupted).volatile(),
    restartText: z.string().default(DEFAULTS.restartText).volatile(),
    closureReminderTokens: z.number().default(DEFAULTS.closureReminderTokens).volatile(),
    closureReminderFloorTokens: z.number().default(DEFAULTS.closureReminderFloorTokens).volatile(),
    closureReminderToolCalls: z.number().default(DEFAULTS.closureReminderToolCalls).volatile(),
    closureText: z.string().default(DEFAULTS.closureText).volatile(),
  })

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
  let engine
  // 增量提醒每步读一次阈值;设置热更新时由 scheduleRebuild 换掉这一份
  let activeConfig = resolveConfig(config, readSettings(ctx))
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
    const activeEngine = engine
    const removeSection = section
    engine = undefined
    section = undefined
    try {
      activeEngine?.dispose()
      if (streams.engine === activeEngine) streams.engine = undefined
    } finally {
      removeSection?.()
    }
  }

  const refreshScan = (resolved) => {
    const enabled = resolved.scanOnBoot && !resolved.paused
    // 普通设置更新只换掉未结束的扫描；显式恢复扫描后开启新一轮。
    const shouldScan = enabled && (!scanEnabled || runtime !== undefined)
    scanEnabled = enabled
    stopScan(true)
    if (!shouldScan) return
    pruneTakeovers(pendingTakeovers, resolved.freshMs)
    const state = {
      scanTimer: undefined,
      cancelled: false,
      abort: new AbortController(),
      seen: new Set(),
      handoffAllowed: false,
    }
    runtime = state

    const scanDeadline = Date.now() + resolved.freshMs
    let scanRetryMs = SCAN_RETRY_MIN_MS
    let scanFailureWarned = false
    const runScan = async () => {
      const scanEngine = engine
      const isActive = () => scanEngine !== undefined && streams.engine === scanEngine && runtime === state && !state.cancelled
      if (!isActive()) return
      try {
        const result = await scanStoredSessions({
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
          canDiscover: () => Date.now() <= scanDeadline,
          isRealtimeRecovering: (id, events) => scanEngine.ownsRecovery(id, events),
          recoverFromScan: (id, events, messageId, submit) => isActive()
            ? scanEngine.recoverFromScan(id, events, messageId, submit)
            : 'pending',
        })
        if (streams.engine !== engine || runtime !== state || state.cancelled) return
        if (result.cancelled !== true && scanSettled(result) && pendingTakeovers.size === 0 && inFlightResumes.size === 0) {
          runtime = undefined
          trace(`扫描收工(source=${result.source ?? 'none'}, listed=${result.listed})`)
          return
        }
      } catch (error) {
        trace(`扫描异常 ${error instanceof Error ? error.message : String(error)}`)
        // 重试间隔是秒级,按轮告警会刷屏;同一轮重试窗口里只报第一次
        if (!scanFailureWarned) {
          scanFailureWarned = true
          try { ctx.logger?.warn?.(`[keep-working] 启动扫描失败: ${error instanceof Error ? error.message : String(error)}`) } catch {}
        }
      }
      if (streams.engine !== engine || runtime !== state || state.cancelled) return
      // freshMs 只是总窗口;重试间隔独立指数退避,最后一次也不越过窗口。
      // 待接管投递失败同样走这条节奏:失败项会留在表中,按 0ms 立即重扫会变成无限自旋。
      const remaining = scanDeadline - Date.now()
      if (remaining <= 0) {
        // 窗口耗尽仍未投出:放弃本批待接管,下一窗口不得凭过期项补投
        pendingTakeovers.clear()
        runtime = undefined
        return
      }
      state.scanTimer = setTimeout(runScan, Math.min(scanRetryMs, remaining))
      state.scanTimer.unref?.()
      scanRetryMs = nextScanRetryMs(scanRetryMs)
    }
    state.scanTimer = setTimeout(runScan, SCAN_DELAY_MS)
    state.scanTimer.unref?.()
  }

  try {
    // Cordis 重启和最终卸载都在 UNLOADING 清理，只有最终卸载会事先清空 uid。
    ctx.effect(() => () => stopRuntime(!setupComplete || ctx.fiber?.uid === null), 'keep-working lifecycle')
    const resolved = activeConfig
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
    streams.engine?.dispose()
    streams.engine = engine
    engine.attach()
    ctx.effect(
      () => attachReminder({ ctx, createUserMessage, readConfig: () => activeConfig }),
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
        activeConfig = resolveConfig(config, readSettings(ctx))
        engine.updateConfig(resolveConfig(config, readSettings(ctx)))
        refreshScan(activeConfig)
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
    serverCtx.effect(
      () =>
        serverCtx.webServer.register({
          kind: 'exact',
          path: '/api/keep-working/config',
          handler: withRouteGate(ctx, async (req, res) => {
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, value: resolveConfig(config, readSettings(ctx)), defaults: panelDefaults() })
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
            const allowed = new Set(PANEL_FIELDS)
            const clean = Object.fromEntries(
              Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined),
            )
            try {
              if (!(await writeSettings(ctx, clean))) {
                sendJson(res, 503, { ok: false, error: '设置服务不可用' })
                return
              }
            } catch (error) {
              // 宿主拒绝写入:修订冲突可重试,条目缺失说明插件没被当成可配置项
              const message = error instanceof Error ? error.message : String(error)
              const status = Number.isInteger(error?.statusCode)
                ? error.statusCode
                : error?.code === 'SETTINGS_CONFLICT' ? 409 : 400
              sendJson(res, status, { ok: false, error: message })
              return
            }
            sendJson(res, 200, { ok: true, value: resolveConfig(config, readSettings(ctx)) })
          }),
        }),
      'keep-working config route',
    )
  })

  setupComplete = true
}
