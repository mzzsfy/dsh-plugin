// Dubias(lmfpd-sdk) 模型识别:生成「随机整数选择」挑战,经宿主真实路由提问,
// 把回答交给离线参考库评分,得到参考库内最像的模型排名。
// 评分是参考库内的封闭集合排序,不是模型身份证明;挑战需真实计费。

import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/** 参考库评分要求三条回答(严格模式),因此每轮生成三条挑战。 */
export const IDENTIFY_CHALLENGES = 3
/** 每条挑战的输出预算:参考库要求的整数序列加上余量;不宜再高,三条一轮会真实计费。 */
export const IDENTIFY_MAX_TOKENS = 1024
/** 挑战输出不含语义,温度取 0 让采样稳定可复现。 */
const IDENTIFY_TEMPERATURE = 0
/** 关闭思考:挑战只要整数序列,思考预算会吞掉输出导致空样本。 */
export const IDENTIFY_REASONING_EFFORT = 'off'
/** 模型返回的整数序列最少要有 1 个才算有效回答(是否达标由 SDK 自行判定)。 */
const MIN_NUMBERS = 1
/** 结果展示的候选数。 */
export const IDENTIFY_TOP = 3
/** 参考库缓存多久后台检查一次更新(秒)。 */
const REFRESH_TTL_SECONDS = 6 * 60 * 60

/** 参考库检测参数的固定缓存路径;刷新参考库时删掉它再加载。 */
export const DUBIAS_CACHE = join(tmpdir(), 'dsh-llm-pi-gateway-lmfpd.bin')

let detectorPromise = null

/** 懒加载评分器(首次约下载 3.6MB 参考数据,之后走本地缓存);失败后允许重试。 */
function detector(force) {
  if (force) detectorPromise = null
  if (detectorPromise === null) {
    detectorPromise = import('lmfpd-sdk')
      .then((sdk) => sdk.loadDetector({ cache: DUBIAS_CACHE, ttl: REFRESH_TTL_SECONDS })
        .then((loaded) => ({ sdk, loaded })))
      .catch((error) => {
        detectorPromise = null
        throw error
      })
  }
  return detectorPromise
}

/** 测试注入用的评分器加载入口;生产走 detector() 的懒加载单例。 */
let detectorForTest = null

/** 单测注入一个假的 sdk(detect + 评分器);传 null 恢复真实加载。 */
export function setDetectorForTest(value) {
  detectorForTest = value
}

/** 当前参考库的构建时间;未加载返回 null。 */
export function detectorBuiltAt() {
  return detectorPromise === null ? null : detectorPromise.then(({ loaded }) => loaded.builtAt)
}

/** 强制更新参考库:删掉缓存文件后重建评分器,返回新的构建时间。 */
export async function refreshDetector() {
  detectorPromise = null
  if (existsSync(DUBIAS_CACHE)) rmSync(DUBIAS_CACHE, { force: true })
  const { loaded } = await detector(true)
  return { builtAt: loaded.builtAt }
}

/**
 * 跑一轮模型识别:生成挑战 → 经宿主 route 并行向模型提问 → 离线评分。
 * 每条挑战独立回调:onChallenge(index, prompt, expectedCount) 在发问前,
 * onDelta(index, text) 在流式片段到达时,onSample(index, note) 在尝试结束时。
 * @param {{provider: string, model: string}} req
 * @param {{streamSimple: (options: object) => Promise<AsyncIterable<unknown>>}} route
 * @param {{onChallenge?: (index: number, prompt: string, expected: number) => void,
 *   onDelta?: (index: number, text: string) => void,
 *   onSample?: (index: number, note: object) => void}} [hooks]
 * @returns {Promise<object>} 评分结果(decision/prediction/top 候选与证据)
 */
export async function identifyModel(req, route, hooks = {}) {
  const { sdk, loaded } = detectorForTest ?? await detector(false)
  const challenges = sdk.generateChallenges(IDENTIFY_CHALLENGES)
  const samples = await Promise.all(challenges.map(async (challenge, index) => {
    hooks.onChallenge?.(index, challenge.prompt, challenge.expected_count)
    const startedAt = Date.now()
    const attempt = await askOnce(req, route, challenge, sdk, index, hooks)
    const elapsedMs = Date.now() - startedAt
    const empty = attempt.numbers.length < MIN_NUMBERS
    hooks.onSample?.(index, {
      numbers: attempt.numbers.length,
      stopReason: attempt.stopReason,
      elapsedMs,
      reasoningChars: attempt.reasoningChars,
      reason: empty ? emptyReason(attempt) : null,
    })
    return { ...attempt, id: challenge.id, expected_count: challenge.expected_count, elapsedMs }
  }))
  const usable = samples
    .filter((sample) => sample.numbers.length >= MIN_NUMBERS)
    .map((sample) => ({ text: sample.text, expected_count: sample.expected_count }))
  const fields = {
    builtAt: loaded.builtAt,
    samples: samples.map(({ text, ...rest }) => ({
      ...rest,
      numbers: rest.numbers.length,
      textChars: text.length,
      reason: rest.numbers.length >= MIN_NUMBERS ? null : emptyReason(rest),
    })),
  }
  if (usable.length === 0) {
    const upstreamError = samples.find((sample) => sample.errorMessage)?.errorMessage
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
    top: (analysis.results ?? []).slice(0, IDENTIFY_TOP).map((item) => ({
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

/**
 * 空样本的失败原因:把「预算耗尽/中断/没有数字」说清楚,界面直接展示。
 */
function emptyReason(sample) {
  if (sample.stopReason === 'max-tokens' || sample.stopReason === 'length') {
    return `思考用尽 ${IDENTIFY_MAX_TOKENS} token 预算，未产出整数`
  }
  if (sample.stopReason === 'aborted' || sample.stopReason === 'abort') {
    return '生成被中断'
  }
  if (sample.stopReason === 'error') {
    return sample.errorMessage ? `上游返回错误：${sample.errorMessage}` : '上游返回错误'
  }
  return '模型没有返回整数序列'
}

/** 发一次挑战并解析数字。 */
async function askOnce(req, route, challenge, sdk, index, hooks) {
  const { text, stopReason, reasoningChars, errorMessage } = await ask(req, route, challenge.prompt, index, hooks)
  return { text, stopReason, reasoningChars, errorMessage, numbers: sdk.parseNumbers(text) }
}

/** 经宿主 route 发一条挑战提示,返回拼接后的回答文本与结束原因。 */
async function ask(req, route, prompt, index, hooks) {
  const options = {
    provider: req.provider,
    model: req.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }],
    sessionId: `llm-fp-identify-${Date.now().toString(36)}-${index}`,
    maxTokens: IDENTIFY_MAX_TOKENS,
    temperature: IDENTIFY_TEMPERATURE,
    reasoningEffort: req.reasoningEffort ?? IDENTIFY_REASONING_EFFORT,
  }
  hooks.onRequest?.(index, {
    provider: options.provider,
    model: options.model,
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    reasoningEffort: options.reasoningEffort,
    messages: options.messages.map((message) => ({
      role: message.role,
      text: message.content.map((part) => part.text ?? '').join(''),
    })),
  })
  const stream = await route.streamSimple(options)
  let text = ''
  let stopReason = ''
  let reasoningChars = 0
  let errorMessage = ''
  for await (const event of stream) {
    const delta = textOf(event)
    if (delta.length > 0) {
      text += delta
      hooks.onDelta?.(index, delta)
    }
    const thought = reasoningOf(event)
    if (thought.length > 0) {
      reasoningChars += thought.length
      hooks.onReasoning?.(index, thought)
    }
    if (event?.type === 'done' && typeof event.message?.stopReason === 'string') stopReason = event.message.stopReason
    if (event?.type === 'finish') {
      if (typeof event.reason?.kind === 'string') stopReason = event.reason.kind
      const failure = event.reason?.failure?.message
      if (typeof failure === 'string' && failure.length > 0) errorMessage = errorMessageOf(failure)
    }
    if (event?.type === 'error') {
      stopReason = 'error'
      errorMessage = errorTextOf(event.error)
    }
  }
  return { text, stopReason, reasoningChars, errorMessage }
}

/** 上游错误常把响应体塞进消息(如 `400: {"message":...}`);有 message 字段就只取它。 */
export function errorMessageOf(text) {
  if (typeof text !== 'string') return ''
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return text
  try {
    const body = JSON.parse(text.slice(start, end + 1))
    if (typeof body?.message === 'string' && body.message.length > 0) return body.message
  } catch {
    // 不是 JSON 就原样返回
  }
  return text
}

/** 从错误事件里取可读消息,界面直接展示给用户。 */
function errorTextOf(error) {
  if (typeof error === 'string') return errorMessageOf(error)
  if (typeof error?.errorMessage === 'string') return errorMessageOf(error.errorMessage)
  if (typeof error?.message === 'string') return errorMessageOf(error.message)
  return ''
}

/** 从协议事件里取流式文本片段(兼容 pi-ai 与 dsh-llm 两套事件)。 */
function textOf(event) {
  if (event?.type === 'text_delta' && typeof event.delta === 'string') return event.delta
  if (event?.type === 'text-delta' && typeof event.text === 'string') return event.text
  if (event?.type === 'block-end' && event.block?.type === 'text' && typeof event.block.text === 'string') return event.block.text
  return ''
}

/** 从协议事件里取思考片段:有内容说明该请求确实在思考,与 effort=off 的预期不符。 */
function reasoningOf(event) {
  if (event?.type === 'reasoning_delta' && typeof event.delta === 'string') return event.delta
  if (event?.type === 'reasoning-delta' && typeof event.text === 'string') return event.text
  if (event?.type === 'block-end' && event.block?.type === 'reasoning' && typeof event.block.text === 'string') return event.block.text
  if (event?.type === 'think' && typeof event.text === 'string') return event.text
  return ''
}
