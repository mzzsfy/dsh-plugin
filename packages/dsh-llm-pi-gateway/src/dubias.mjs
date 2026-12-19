// 随机整数挑战走宿主模型，评分只使用离线参考库。
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createIdentifyScheduler, interruptible, nextReasoningRetry } from './identify-run.mjs'

export const IDENTIFY_CHALLENGES = 3
export const IDENTIFY_MAX_TOKENS = 1024
export const IDENTIFY_REASONING_EFFORT = 'off'
export const IDENTIFY_TOP = 3
const MS_PER_SECOND = 1000
export const IDENTIFY_TIMEOUT_MS = 90 * MS_PER_SECOND
const HARD_TOKEN_LIMIT = IDENTIFY_MAX_TOKENS * 2
const ESTIMATED_CHARS_PER_TOKEN = 4
const REFRESH_TTL_SECONDS = 6 * 60 * 60
export const DUBIAS_CACHE = join(tmpdir(), 'dsh-llm-pi-gateway-lmfpd.bin')

const scheduler = createIdentifyScheduler()
let detectorPromise = null
let detectorForTest = null

function detector() {
  if (detectorPromise === null) {
    detectorPromise = import('lmfpd-sdk')
      .then(async sdk => ({ sdk, loaded: await sdk.loadDetector({ cache: DUBIAS_CACHE, ttl: REFRESH_TTL_SECONDS }) }))
      .catch(error => {
        detectorPromise = null
        throw error
      })
  }
  return detectorPromise
}

export function setDetectorForTest(value) {
  detectorForTest = value
}

export function detectorBuiltAt() {
  return detectorPromise === null ? null : detectorPromise.then(({ loaded }) => loaded.builtAt)
}

export async function refreshDetector() {
  detectorPromise = null
  if (existsSync(DUBIAS_CACHE)) rmSync(DUBIAS_CACHE, { force: true })
  const { loaded } = await detector()
  return { builtAt: loaded.builtAt }
}

// 一次模型运行只持有自己的挑战和思考等级。重试复用同一挑战，不增加样本。
export async function identifyModel(req, route, hooks = {}) {
  hooks.signal?.throwIfAborted()
  const { sdk, loaded, scheduler: dispatch = scheduler } = detectorForTest ?? await interruptible(detector(), hooks.signal)
  const challenges = sdk.generateChallenges(IDENTIFY_CHALLENGES)
  const lane = dispatch.go()
  let effort = req.reasoningEffort ?? IDENTIFY_REASONING_EFFORT
  const run = async () => {
    const results = await Promise.all(challenges.map(async (challenge, index) => {
    hooks.onChallenge?.(index, challenge.prompt, challenge.expected_count)
    let sentEffort
    const send = () => lane.run(() => {
      sentEffort = effort
      return ask(req, route, challenge.prompt, index, sentEffort, hooks)
    }, hooks.signal).catch(error => {
      if (hooks.signal?.aborted) return null
      throw error
    })
    let attempt = await send()
    if (!attempt) return null
    const retry = nextReasoningRetry(attempt.errorMessage)
    if (retry && !hooks.signal?.aborted && (sentEffort === 'off' || sentEffort === 'none')) {
      hooks.onRetry?.(index, { from: sentEffort, to: retry })
      effort = retry
      attempt = await send()
      if (!attempt) return null
    }
    const { text, ...metrics } = attempt
    const numbers = sdk.parseNumbers(text).length
    const note = { ...metrics, numbers, reason: numbers ? null : emptyReason(metrics) }
    hooks.onSample?.(index, note)
    return { ...note, id: challenge.id, expected_count: challenge.expected_count, text }
    }))
    const completed = results.filter(Boolean)
    const usable = completed.filter(item => item.numbers).map(({ text, expected_count }) => ({ text, expected_count }))
    const samples = completed.map(({ text, ...sample }) => ({ ...sample, textChars: text.length }))
    const fields = {
      builtAt: loaded.builtAt,
      ttftMs: averageOrNull(samples.map(sample => sample.ttftMs)),
      speed: averageOrNull(samples.map(sample => sample.speed)),
      samples,
    }
    if (usable.length === 0 || hooks.signal?.aborted) {
      const upstreamError = samples.find(sample => sample.errorMessage)?.errorMessage
      return { ...fields, decision: 'unscorable', error: upstreamError || '模型没有按挑战格式返回整数序列' }
    }
    const analysis = loaded.analyze(usable)
    return {
      ...fields,
      decision: analysis.decision,
      prediction: analysis.prediction,
      predictionName: analysis.prediction_name,
      familyName: analysis.family_prediction_name,
      probability: analysis.probability,
      usedOutputs: analysis.used_outputs,
      top: (analysis.results ?? []).slice(0, IDENTIFY_TOP).map(item => ({
        model: item.model,
        displayName: item.display_name,
        family: item.family,
        familyName: item.family_name,
        score: item.score,
        probability: item.probability,
      })),
      evidence: analysis.evidence,
    }
  }
  try { return await run() } finally { await lane.complete?.() }
}

export function tokensPerSecond(outputTokens, decodeMs) {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null
  if (!Number.isFinite(decodeMs) || decodeMs <= 0) return null
  return Number((outputTokens * MS_PER_SECOND / decodeMs).toFixed(2))
}

function averageOrNull(values) {
  const usable = values.filter(Number.isFinite)
  return usable.length ? usable.reduce((total, value) => total + value, 0) / usable.length : null
}

function emptyReason(sample) {
  if (sample.stopSource === 'budget') return `输出达到 ${HARD_TOKEN_LIMIT} token 预算，已主动停止`
  if (sample.stopReason === 'max-tokens' || sample.stopReason === 'length') {
    return `思考用尽 ${IDENTIFY_MAX_TOKENS} token 预算，未产出整数`
  }
  if (sample.stopReason === 'timeout') return `超过 ${IDENTIFY_TIMEOUT_MS / MS_PER_SECOND} 秒未完成，已停止`
  if (sample.stopReason === 'aborted' || sample.stopReason === 'abort') return '生成被中断'
  if (sample.stopReason === 'error') return sample.errorMessage ? `上游返回错误：${sample.errorMessage}` : '上游返回错误'
  return '模型没有返回整数序列'
}

// 宿主会在增量之后附带整块全文，按块只补未展示的后缀。
function fragment(event, lengths) {
  const end = event.type === 'block-end'
  const type = end ? event.block?.type : event.type
  let thought
  switch (type) {
    case 'text': case 'text-delta': case 'text_delta': thought = false; break
    case 'reasoning': case 'reasoning-delta': case 'reasoning_delta': case 'think': thought = true; break
    default: return null
  }
  const value = end ? event.block.text : event.text ?? event.delta
  if (typeof value !== 'string') return null
  const key = `${thought}:${event.index ?? 0}`
  const seen = lengths.get(key) ?? 0
  if (end) lengths.delete(key)
  else lengths.set(key, seen + value.length)
  return { thought, value: end ? value.slice(seen) : value }
}

// 每次实际请求独占计时器、预算和上游取消信号。
async function ask(req, route, prompt, index, effort, hooks) {
  const controller = new AbortController()
  const signal = hooks.signal ? AbortSignal.any([hooks.signal, controller.signal]) : controller.signal
  const startedAt = Date.now()
  const options = {
    provider: req.provider, model: req.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: startedAt }],
    sessionId: `llm-fp-identify-${randomUUID()}`,
    maxTokens: IDENTIFY_MAX_TOKENS, temperature: 0, reasoningEffort: effort, signal,
  }
  hooks.onRequest?.(index, {
    provider: req.provider, model: req.model, maxTokens: options.maxTokens,
    temperature: options.temperature, reasoningEffort: effort, messages: [{ role: 'user', text: prompt }],
  })
  const lengths = new Map()
  let text = ''
  let reasoningChars = 0
  let ttftMs = null
  let stopReason = ''
  let stopSource = 'upstream'
  let errorMessage = ''
  let reported = null
  let units = 0
  let unitsAtReport = 0
  const tokensSoFar = () => (reported ?? 0) + (units - unitsAtReport) / ESTIMATED_CHARS_PER_TOKEN
  let iterator
  const timer = setTimeout(() => controller.abort(), IDENTIFY_TIMEOUT_MS)
  try {
    signal.throwIfAborted()
    const stream = await interruptible(route.streamSimple(options), signal)
    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      signal.throwIfAborted()
      const { value: event, done } = await interruptible(iterator.next(), signal)
      if (done) break
      const usage = event.usage ?? event.message?.usage
      const count = usage?.outputTokens ?? usage?.output
      if (Number.isFinite(count) && count >= 0) {
        reported = count
        unitsAtReport = units
      }
      if (event.type === 'finish' || event.type === 'done' || event.type === 'error') {
        stopReason = event.type === 'error' ? 'error' : event.reason?.kind ?? event.message?.stopReason ?? 'stop'
        errorMessage = errorTextOf(event.reason?.failure ?? event.error)
        break
      }
      const part = fragment(event, lengths)
      if (part?.value) {
        if (part.thought) {
          reasoningChars += part.value.length
          hooks.onReasoning?.(index, part.value)
        } else {
          ttftMs ??= Math.max(0, Date.now() - startedAt)
          text += part.value
          hooks.onDelta?.(index, part.value)
        }
        units += [...part.value].length
      }
      // 用量是累计快照，只为快照之后的新片段补估算。
      if (tokensSoFar() >= HARD_TOKEN_LIMIT) {
        stopReason = 'max-tokens'
        stopSource = 'budget'
        controller.abort()
        break
      }
    }
  } catch (error) {
    stopReason = hooks.signal?.aborted ? 'aborted' : signal.aborted ? 'timeout' : 'error'
    if (stopReason === 'error') errorMessage = errorTextOf(error)
  } finally {
    clearTimeout(timer)
    // 上游可能仍卡在 next，不能等待 return 才释放本次运行。
    try { iterator?.return?.()?.catch?.(() => {}) } catch { /* 清理失败不覆盖识别结果 */ }
  }
  const elapsedMs = Math.max(0, Date.now() - startedAt)
  const outputTokens = Math.ceil(tokensSoFar())
  return {
    text, stopReason, stopSource, reasoningChars, errorMessage, ttftMs, elapsedMs, outputTokens,
    outputTokensEstimated: reported === null || units > unitsAtReport,
    speed: ttftMs === null ? null : tokensPerSecond(outputTokens, elapsedMs - ttftMs),
  }
}

export function errorMessageOf(text) {
  if (typeof text !== 'string') return ''
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return text
  try {
    const body = JSON.parse(text.slice(start, end + 1))
    const message = body?.message ?? body?.error?.message
    if (typeof message === 'string' && message.length > 0) return message
  } catch { /* 非 JSON 错误原样展示 */ }
  return text
}

function errorTextOf(error) {
  return errorMessageOf(typeof error === 'string' ? error : error?.errorMessage ?? error?.message)
}
