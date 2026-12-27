// 模型识别(Dubias 参考库)测试:挑战生成、经 route 提问、评分结果整形。
// 用假的 sdk 与假 stream 隔离真实网络与计费。
import { test, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import {
  identifyModel,
  tokensPerSecond,
  IDENTIFY_CHALLENGES,
  IDENTIFY_TOP,
  IDENTIFY_MAX_TOKENS,
  IDENTIFY_MAX_CHARS,
  IDENTIFY_REASONING_EFFORT,
  errorMessageOf,
  setDetectorForTest as injectDetector,
} from '../src/dubias.mjs'
import { createIdentifyScheduler } from '../src/identify-run.mjs'

// 非调度场景不等待墙钟，也不跨测试共享模型冷却期。
const setDetectorForTest = value => injectDetector(value && { scheduler: createIdentifyScheduler({ intervalMs: 0 }), ...value })

afterEach(() => {
  setDetectorForTest(null)
  mock.timers.reset()
})

const fakeSdk = (overrides = {}) => {
  const asked = []
  return {
    asked,
    sdk: {
      generateChallenges: (count) => Array.from({ length: count }, (_, index) => ({
        id: `probe-${index + 1}`,
        // 默认夹具回答只有三个数字,目标数同步取小,门槛不干扰调度与评分流程的断言。
        expected_count: 3,
        prompt: `challenge ${index + 1}`,
      })),
      parseNumbers: (text) => (text === '' ? [] : text.split(',').map(Number)),
      ...overrides.sdk,
    },
  }
}

const fakeRoute = (text) => ({
  streamSimple: async (options) => (async function* () {
    yield { type: 'text_delta', delta: text }
    yield { type: 'done', message: { stopReason: 'stop' } }
  })(),
})

const fakeLoaded = (overrides = {}) => ({
  builtAt: '2026-12-14T00:00:00.000Z',
  analyze: (outputs) => ({
    decision: 'scored',
    prediction: 'glm-5.3-flash',
    prediction_name: 'glm-5.3-flash',
    family_prediction_name: 'GLM',
    probability: 0.62,
    used_outputs: outputs.length,
    results: [
      { model: 'glm-5.3-flash', display_name: 'glm-5.3-flash', family: 'glm', family_name: 'GLM', score: 3.5, probability: 0.62 },
      { model: 'glm-5.3-flashx', display_name: 'glm-5.3-flashx', family: 'glm', family_name: 'GLM', score: 3.2, probability: 0.21 },
      { model: 'claude-opus-5', display_name: 'claude-opus-5', family: 'claude', family_name: 'Claude', score: 1.6, probability: 0.1 },
      { model: 'deepseek-v4', display_name: 'deepseek-v4', family: 'deepseek', family_name: 'DeepSeek', score: 1.0, probability: 0.07 },
    ],
    evidence: { label: 'Ranked', reason: 'Ranked 3 valid samples.' },
  }),
  ...overrides,
})
test('生成三条挑战并逐条提问,返回前三名候选与判定', async () => {
  const { sdk, asked } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = fakeRoute('1,2,3')
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(asked.length, 0, 'sdk 假实现不记录提问')
  assert.equal(outcome.decision, 'scored')
  assert.equal(outcome.predictionName, 'glm-5.3-flash')
  assert.equal(outcome.familyName, 'GLM')
  assert.equal(outcome.probability, 0.62)
  assert.equal(outcome.usedOutputs, 3)
  assert.equal(outcome.top.length, IDENTIFY_TOP)
  assert.equal(outcome.top[0].displayName, 'glm-5.3-flash')
  assert.equal(outcome.builtAt, '2026-12-14T00:00:00.000Z')
  assert.equal(outcome.samples.length, IDENTIFY_CHALLENGES)
  assert.equal(outcome.samples[0].numbers, 3, '样本只暴露数字个数')
  assert.equal(outcome.samples[0].stopReason, 'stop')
})

test('识别请求带推理关闭与受控输出预算', async () => {
  const seen = []
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async (options) => {
      seen.push(options)
      return (async function* () { yield { type: 'text_delta', delta: '1' } })()
    },
  }
  await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(seen.length, IDENTIFY_CHALLENGES)
  assert.equal(seen[0].temperature, 0)
  assert.equal(seen[0].maxTokens, IDENTIFY_MAX_TOKENS)
  assert.equal(seen[0].reasoningEffort, IDENTIFY_REASONING_EFFORT)
})

test('识别请求的思考等级可按请求覆盖,缺省仍为关闭', async () => {
  const seen = []
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async (options) => {
      seen.push(options)
      return (async function* () { yield { type: 'text_delta', delta: '1' } })()
    },
  }
  await identifyModel({ provider: 'newapi', model: 'auto', reasoningEffort: 'low' }, route)
  assert.equal(seen.length, IDENTIFY_CHALLENGES)
  assert.equal(seen[0].reasoningEffort, 'low')
})

test('输出预算与字符兜底上限按约定取值', () => {
  const KILO = 1024
  const CHARS_PER_MAX_TOKEN = 2.5
  assert.equal(IDENTIFY_MAX_TOKENS, 2 * KILO, 'maxTokens 提到两倍千,容纳整条整数挑战')
  assert.equal(IDENTIFY_MAX_CHARS, IDENTIFY_MAX_TOKENS * CHARS_PER_MAX_TOKEN, '字符兜底 = maxTokens 的 2.5 倍')
})

test('回答数字不足目标三分之二时不计有效样本,并说明原因', async () => {
  const NUMBERS = 199
  const seen = []
  const { sdk } = fakeSdk({ sdk: {
    generateChallenges: (count) => Array.from({ length: count }, (_, index) => ({ id: `probe-${index}`, expected_count: 300, prompt: 'p' })),
    parseNumbers: (text) => text.split(',').filter(Boolean),
  } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async (options) => (async function* () {
      yield { type: 'text-delta', text: Array.from({ length: NUMBERS }, (_, i) => i).join(',') }
      yield { type: 'finish', reason: { kind: 'length' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'p', model: 'truncated' }, route, {
    onSample: (index, note) => seen.push(note),
  })
  assert.equal(outcome.decision, 'unscorable', '199/300 不足三分之二,三条都不该进评分')
  assert.deepEqual(outcome.samples.map(sample => sample.complete), [false, false, false])
  assert.equal(outcome.usedOutputs, undefined)
  assert.equal(seen[0].numbers, NUMBERS, '数字个数如实暴露')
  assert.match(seen[0].reason, /不足.*三分之二/, '原因点明数字不足')
  assert.match(seen[0].reason, /上游用尽.*token/, '上游 length 截断要标明来源')
})

test('回答数字达到目标三分之二时正常计有效样本', async () => {
  const NUMBERS = 200
  const { sdk } = fakeSdk({ sdk: {
    generateChallenges: (count) => Array.from({ length: count }, (_, index) => ({ id: `probe-${index}`, expected_count: 300, prompt: 'p' })),
    parseNumbers: (text) => text.split(',').filter(Boolean),
  } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'text-delta', text: Array.from({ length: NUMBERS }, (_, i) => i).join(',') }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'p', model: 'enough' }, route)
  assert.equal(outcome.decision, 'scored', '恰为三分之二即有效')
  assert.deepEqual(outcome.samples.map(sample => sample.complete), [true, true, true])
  assert.equal(outcome.usedOutputs, 3)
})

test('字符兜底:思考与回答合计达到上限即主动停止并中止上游', async () => {
  const signals = []
  let pulled = 0
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async (options) => {
      signals.push(options.signal)
      return (async function* () {
        for (;;) {
          pulled += 1
          yield pulled % 2 ? { type: 'reasoning-delta', text: 'x'.repeat(2560) } : { type: 'text_delta', delta: 'x'.repeat(2560) }
        }
      })()
    },
  }
  const notes = []
  const outcome = await identifyModel({ provider: 'p', model: 'm' }, route, {
    onSample: (index, note) => notes.push(note),
  })
  assert.equal(IDENTIFY_MAX_CHARS, 5120)
  assert.equal(outcome.samples[0].stopReason, 'max-tokens')
  assert.equal(outcome.samples[0].stopSource, 'budget', '来源标为客户端兜底,区别于上游截断')
  assert.match(notes[0].reason, /思考与回答达到 5120 字符上限/, '原因写明字符上限')
  assert.equal(pulled, 6, '每片 2560 字符,思考+回答两片即达 5120,三条共六片')
  assert.ok(signals.every((signal) => signal.aborted))
})

test('字符兜底不计入上游 usage,usage 超限也不提前停止', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'usage', usage: { outputTokens: 9999 } }
      yield { type: 'text-delta', text: '1,2,3' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'p', model: 'usage-only' }, route)
  assert.equal(outcome.samples[0].stopReason, 'stop', '字符未达上限,usage 再大也不停')
  assert.equal(outcome.samples[0].stopSource, 'upstream')
})

test('被字符兜底截断但数字已达门槛的样本:仍可评分,但必须标出截断', async () => {
  const { sdk } = fakeSdk({ sdk: {
    generateChallenges: (count) => Array.from({ length: count }, (_, index) => ({ id: `probe-${index}`, expected_count: 300, prompt: 'p' })),
    parseNumbers: (text) => text.split(',').filter(Boolean),
  } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  // 思考占去 4100 字符,回答约 1089 字符,合计超 5120 后由兜底掐停
  const route = {
    streamSimple: async ({ signal }) => (async function* () {
      yield { type: 'reasoning-delta', text: 'y'.repeat(4100) }
      const body = Array.from({ length: 300 }, (_, i) => i).join(',')
      for (let i = 0; i < body.length && !signal.aborted; i += 40) yield { type: 'text-delta', text: body.slice(i, i + 40) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const notes = []
  const outcome = await identifyModel({ provider: 'p', model: 'truncated-but-enough' }, route, {
    onSample: (index, note) => notes.push(note),
  })
  assert.equal(notes[0].stopSource, 'budget', '由客户端兜底掐停')
  assert.ok(notes[0].numbers >= 200, '数字仍达三分之二门槛')
  assert.equal(notes[0].truncated, true, '截断必须作为独立信号暴露,不得静默')
  assert.match(notes[0].reason, /5120 字符上限.*按残缺样本计入/, '原因写明截断且仍计入')
  assert.equal(outcome.decision, 'scored', '数字够数仍参与评分')
  assert.equal(outcome.samples[0].truncated, true, '结果样本同样带截断标记')
})

test('上游错误事件的消息作为失败原因回显', async () => {
  const notes = []
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const upstream = 'gpt-6.2-sol does not support reasoning effort "none"; use low, medium, high, xhigh or max'
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'error', reason: 'error', error: { errorMessage: upstream } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'zjy', model: 'gpt-6.2-sol' }, route, {
    onSample: (index, note) => notes.push({ index, ...note }),
  })
  assert.match(notes[0].reason, /reasoning effort "none"/)
  assert.equal(outcome.error, upstream)
})

test('宿主 finish 事件里的失败消息也回显', async () => {
  const notes = []
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const upstream = 'gpt-6.2-sol does not support reasoning effort "none"'
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: upstream, code: 'PI_AI_ERROR' } } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'zjy', model: 'gpt-6.2-sol' }, route, {
    onSample: (index, note) => notes.push({ index, ...note }),
  })
  assert.match(notes[0].reason, /does not support reasoning effort/)
  assert.equal(outcome.error, upstream)
})

test('上游错误消息从 JSON 响应体里取 message', () => {
  const raw = '400: {"message":"gpt-6.2-sol does not support reasoning effort \\"none\\"","type":"invalid_request_error"}'
  assert.equal(errorMessageOf(raw), 'gpt-6.2-sol does not support reasoning effort "none"')
  assert.equal(errorMessageOf('普通错误'), '普通错误')
  assert.equal(errorMessageOf('400: {"type":"invalid_request_error"}'), '400: {"type":"invalid_request_error"}')
})

test('回答不含整数时返回 unscorable 并说明原因', async () => {
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, fakeRoute('没有数字'))
  assert.equal(outcome.decision, 'unscorable')
  assert.match(outcome.error, /整数序列/)
  assert.equal(outcome.top, undefined)
})

test('空样本带失败原因与耗时', async () => {
  const notes = []
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'done', message: { stopReason: 'max-tokens' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route, {
    onSample: (index, note) => notes.push({ index, ...note }),
  })
  assert.ok(notes.length > 0)
  assert.match(notes[0].reason, /token 预算/)
  assert.equal(typeof notes[0].elapsedMs, 'number')
  assert.equal(outcome.samples[0].reason !== null, true)
})

test('空样本不重问:每条挑战只发一次', async () => {
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  let calls = 0
  const route = {
    streamSimple: async () => (async function* () {
      calls += 1
      yield { type: 'text_delta', delta: '没有数字' }
    })(),
  }
  await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(calls, IDENTIFY_CHALLENGES)
})

test('无有效样本时不评分', async () => {
  const seen = []
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({
    sdk,
    loaded: fakeLoaded({
      analyze: (outputs) => {
        seen.push(outputs.length)
        return { decision: 'unscorable', results: [] }
      },
    }),
  })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'text_delta', delta: '没有数字' }
    })(),
  }
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(outcome.decision, 'unscorable')
  assert.equal(seen.length, 0, '无有效样本时不评分')
})

// 流内推进首字与解码耗时，流外单独推进下一次发出时间。
const timedStreamRoute = ({ script, usage, text = '1,2,3' }) => {
  let sequence = 0
  const steps = script
  return {
    streamSimple: async () => {
      const step = steps[sequence % steps.length]
      sequence += 1
      return (async function* () {
        mock.timers.tick(step.ttft)
        yield { type: 'text-delta', text }
        mock.timers.tick(step.decode)
        if (usage !== undefined) yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('首字延迟与平均吞吐:按输出片段与报告用量计算,结果卡带汇总均值', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const notes = []
  const route = timedStreamRoute({ script: [{ ttft: 100, decode: 750 }, { ttft: 200, decode: 500 }, { ttft: 300, decode: 250 }], usage: { outputTokens: 30 } })
  const pending = identifyModel({ provider: 'newapi', model: 'auto' }, route, {
    onSample: (index, note) => notes.push(note),
  })
  await setImmediate()
  mock.timers.tick(150)
  await setImmediate()
  mock.timers.tick(300)
  const outcome = await pending
  // 假时钟随每条挑战推进,首字与结束时刻落在同一条时间轴上;每条样本的吞吐按自身耗时验算
  const ttfts = outcome.samples.map((sample) => sample.ttftMs)
  assert.deepEqual(ttfts, [100, 200, 300], '三条样本各自的未跟踪起点与首字间隔')
  assert.ok(ttfts.every((value) => value > 0), '三条样本都有首字')
  assert.equal(outcome.ttftMs, ttfts.reduce((total, value) => total + value, 0) / IDENTIFY_CHALLENGES, '汇总取样本均值')
  for (const note of notes) {
    assert.equal(note.outputTokens, 30)
    assert.equal(note.outputTokensEstimated, false, '真实用量不做估算标记')
    assert.equal(note.speed, tokensPerSecond(note.outputTokens, note.elapsedMs - note.ttftMs))
    assert.ok(note.elapsedMs > note.ttftMs, '总耗时大于首字等待')
  }
  assert.equal(outcome.speed, notes.reduce((total, note) => total + note.speed, 0) / IDENTIFY_CHALLENGES, '吞吐汇总取样本均值')
  assert.equal(outcome.samples[0].ttftMs, ttfts[0])
  assert.equal('firstTokenAt' in outcome.samples[0], false, '结果样本不带绝对时刻')
})

test('没有 usage 或输出数为 0 时不伪造吞吐', async () => {
  mock.timers.enable({ apis: ['Date'], now: 2_000_000 })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const noUsage = await identifyModel({ provider: 'newapi', model: 'auto' }, timedStreamRoute({ script: [{ ttft: 0, decode: 100 }, { ttft: 0, decode: 100 }, { ttft: 0, decode: 100 }] }))
  assert.ok(Number.isFinite(noUsage.ttftMs), '首字不依赖 usage')
  assert.ok(noUsage.samples[0].outputTokensEstimated, '缺少真实用量时明确标记估算值')
  assert.ok(noUsage.samples[0].outputTokens > 0, '估算值来自已消费输出字符')
  assert.ok(noUsage.speed > 0, '有解码耗时时按估算 token 计算吞吐')
  const zero = await identifyModel({ provider: 'newapi', model: 'auto' }, timedStreamRoute({ script: [{ ttft: 0, decode: 100 }, { ttft: 0, decode: 100 }, { ttft: 0, decode: 100 }], usage: { outputTokens: 0 } }))
  assert.equal(zero.samples[0].outputTokens, 0)
  assert.equal(zero.speed, null)
})

test('单块响应首字与结束同毫秒时吞吐未知、首字为 0', async () => {
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  // 冻结时钟:发问、首字与流末同落一个毫秒,输出阶段耗时为 0 时吞吐必须未知
  mock.timers.enable({ apis: ['Date'], now: 3_000_000 })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'text-delta', text: '1,2,3' }
      yield { type: 'usage', usage: { outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(outcome.ttftMs, 0)
  assert.equal(outcome.speed, null)
  assert.equal(outcome.samples[0].ttftMs, 0)
  assert.equal(outcome.samples[0].speed, null)
})

test('整条流没有输出片段时首字为 null 且不参与均值', async () => {
  mock.timers.enable({ apis: ['Date'], now: 3_000_000 })
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  let calls = 0
  const route = {
    streamSimple: async () => {
      calls += 1
      return (async function* () {
        mock.timers.tick(100)
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(calls, IDENTIFY_CHALLENGES)
  assert.deepEqual(outcome.samples.map((sample) => sample.ttftMs), [null, null, null])
  assert.equal(outcome.ttftMs, null)
  assert.equal(outcome.speed, null)
})

test('tokensPerSecond 边界:非正 token、零或负耗时、非有限值返回 null', () => {
  assert.equal(tokensPerSecond(30, 750), 40)
  assert.equal(tokensPerSecond(1, 3), 333.33)
  assert.equal(tokensPerSecond(0, 750), null)
  assert.equal(tokensPerSecond(30, 0), null)
  assert.equal(tokensPerSecond(30, -1), null)
  assert.equal(tokensPerSecond(Number.NaN, 750), null)
  assert.equal(tokensPerSecond(30, undefined), null)
})

test('首条挂起仍在第 1、2 秒发出后两条，全部完成才按挑战顺序评分', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { sdk } = fakeSdk()
  const first = Promise.withResolvers()
  const starts = []
  const finished = []
  const scored = []
  setDetectorForTest({ sdk, scheduler: createIdentifyScheduler(), loaded: fakeLoaded({ analyze(outputs) {
    scored.push(outputs.map(o => o.text))
    return { decision: 'scored' }
  } }) })
  const run = identifyModel({ provider: 'p', model: 'slow' }, {
    async streamSimple() {
      const n = starts.push(Date.now())
      if (n === 1) await first.promise
      return fakeRoute('1,2,3').streamSimple()
    },
  }, { onSample: index => finished.push(index) })
  await setImmediate()
  assert.deepEqual(starts, [0])
  for (const ms of [999, 1, 1000]) {
    mock.timers.tick(ms)
    await setImmediate()
  }
  assert.deepEqual(starts, [0, 1000, 2000])
  assert.deepEqual(finished, [1, 2])
  assert.deepEqual(scored, [])
  first.resolve()
  await run
  assert.deepEqual(scored, [['1,2,3', '1,2,3', '1,2,3']], '三条挑战全部完成后按顺序一起评分')
})

test('思考等级被拒绝时自动重试 low,并复用到同轮后续挑战', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const seen = []
  const retries = []
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const route = {
    streamSimple: async (options) => {
      seen.push(options.reasoningEffort)
      if (options.reasoningEffort === 'off') {
        return (async function* () {
          yield { type: 'error', error: { errorMessage: 'gpt-6.2-sol does not support reasoning effort "none"; use low, medium, high, xhigh or max' } }
        })()
      }
      return (async function* () {
        yield { type: 'text_delta', delta: '1,2,3' }
      })()
    },
  }
  const pending = identifyModel({ provider: 'zjy', model: 'gpt-6.2-sol' }, route, {
    onRetry: (index, detail) => retries.push({ index, ...detail }),
  })
  await setImmediate()
  for (let i = 0; i < 3; i++) {
    mock.timers.tick(1000)
    await setImmediate()
  }
  const outcome = await pending
  assert.equal(outcome.decision, 'scored')
  assert.deepEqual(seen, ['off', 'low', 'low', 'low'], '仅第一条挑战重试,后续直接复用 low')
  assert.equal(retries.length, 1)
  assert.deepEqual({ from: retries[0].from, to: retries[0].to }, { from: 'off', to: 'low' })
})

test('两个在途请求先后拒绝 none，各自重试，未发出的挑战直接使用 low', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const gate = Promise.withResolvers()
  const starts = []
  const run = identifyModel({ provider: 'p', model: 'late-error' }, {
    async *streamSimple(options) {
      const effort = options.reasoningEffort
      starts.push([Date.now(), effort])
      if (effort === 'off') {
        await gate.promise
        yield { type: 'error', error: 'does not support reasoning effort "none"' }
      } else yield { type: 'text-delta', text: '1,2,3' }
    },
  })
  await setImmediate()
  mock.timers.tick(1000)
  await setImmediate()
  gate.resolve()
  await setImmediate()
  for (let i = 0; i < 3; i++) {
    mock.timers.tick(1000)
    await setImmediate()
  }
  assert.deepEqual(starts, [[0, 'off'], [1000, 'off'], [2000, 'low'], [3000, 'low'], [4000, 'low']])
  assert.equal((await run).usedOutputs, 3)
})

test('同模型按发出时刻间隔 1s,重试也受约束,模型间独立', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const starts = []
  const route = {
    streamSimple: async (options) => {
      starts.push({ at: Date.now(), model: options.model, effort: options.reasoningEffort, session: options.sessionId })
      if (options.reasoningEffort === 'off') {
        return (async function* () {
          yield { type: 'error', error: { errorMessage: 'model does not support reasoning effort "none"' } }
        })()
      }
      return (async function* () {
        yield { type: 'text-delta', text: '1,2,3' }
      })()
    },
  }
  const retryModel = identifyModel({ provider: 'p', model: 'retry-clock' }, route)
  const otherModel = identifyModel({ provider: 'p', model: 'independent-clock' }, route)
  let settled = 0
  const both = Promise.all([retryModel, otherModel]).then(() => { settled = 1 })
  // 假时钟:tick 到两条识别都完成
  for (let attempt = 0; settled === 0 && attempt < 20; attempt += 1) {
    mock.timers.tick(1000)
    await setImmediate()
  }
  await both
  assert.equal(new Set(starts.map(s => s.session)).size, starts.length)
  const retryStarts = starts.filter((entry) => entry.model === 'retry-clock')
  assert.equal(retryStarts.length, IDENTIFY_CHALLENGES + 1, `三条挑战各一次,首条多一次重试, ${JSON.stringify(retryStarts)}`)
  assert.ok(retryStarts.every((entry, index) => index === 0 || entry.at - retryStarts[index - 1].at >= 1000), `同模型各次启动间隔 >= 1s, ${JSON.stringify(retryStarts)}`)
  assert.ok(starts.some((entry) => entry.model === 'independent-clock' && entry.at === starts[0].at), `其他模型不受同模型队列阻塞, ${JSON.stringify(starts)}`)
})

test('同一模型的两次识别各自计时，重试不会推迟下一轮首条', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const run = starts => identifyModel({ provider: 'p', model: 'retry' }, {
    async *streamSimple(options) {
      starts.push([Date.now(), options.reasoningEffort])
      if (options.reasoningEffort === 'off') {
        yield { type: 'error', error: 'Invalid reasoning_effort: "none". Supported values: low, medium, high' }
      } else yield { type: 'text-delta', text: '1,2' }
    },
  })
  for (const base of [0, 3000]) {
    const starts = []
    const pending = run(starts)
    await setImmediate()
    assert.deepEqual(starts, [[base, 'off']])
    for (let i = 1; i <= 3; i++) {
      mock.timers.tick(1000)
      await setImmediate()
      assert.deepEqual(starts[i], [base + i * 1000, 'low'])
    }
    assert.equal((await pending).samples.length, 3)
    assert.equal(starts.length, 4)
  }
})

test('等待中的悬挂请求在每次 90s 超时后中止并结束识别', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20_000 })
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  let requestSignal
  const route = {
    streamSimple: async (options) => {
      requestSignal = options.signal
      return new Promise(() => {})
    },
  }
  let finished = false
  const identification = identifyModel({ provider: 'p', model: 'hung-route' }, route).finally(() => { finished = true })
  await setImmediate()
  let ticks = 0
  while (!finished && ticks < 10) {
    mock.timers.tick(90_000)
    await setImmediate()
    ticks += 1
  }
  assert.equal(requestSignal.aborted, true)
  assert.equal((await identification).samples[0].stopReason, 'timeout')
})

test('断连 signal 中止悬挂响应并阻止后续挑战发出', async () => {
  const { sdk } = fakeSdk({ sdk: { parseNumbers: () => [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const controller = new AbortController()
  let calls = 0
  let requestSignal
  const route = {
    streamSimple: async (options) => {
      calls += 1
      requestSignal = options.signal
      return new Promise(() => {})
    },
  }
  const identification = identifyModel({ provider: 'p', model: 'disconnect' }, route, { signal: controller.signal })
  await setImmediate()
  controller.abort(new Error('client disconnected'))
  const outcome = await identification
  assert.equal(requestSignal.aborted, true)
  assert.equal(calls, 1)
  assert.equal(outcome.samples.every((sample) => sample.stopReason === 'aborted'), true)
})

test('已取消的识别不发出任何上游请求', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  await assert.rejects(identifyModel({ provider: 'p', model: 'disconnect' }, {
    streamSimple() { calls += 1 },
  }, { signal: controller.signal }))
  assert.equal(calls, 0)
})

test('断连 signal 中止悬挂流,已经产出的挑战保留为中断样本', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded(), scheduler: createIdentifyScheduler() })
  const controller = new AbortController()
  let calls = 0
  const route = {
    streamSimple: async () => {
      calls += 1
      return (async function* () {
        yield { type: 'text-delta', text: '1' }
        await new Promise(() => {})
      })()
    },
  }
  const identification = identifyModel({ provider: 'p', model: 'disconnect-stream' }, route, { signal: controller.signal })
  await setImmediate()
  controller.abort()
  const outcome = await identification
  assert.equal(calls, 1)
  assert.equal(outcome.samples[0].stopReason, 'aborted')
  assert.equal(outcome.samples[0].numbers, 1)
  assert.equal(outcome.samples.every((sample) => sample.stopReason === 'aborted'), true)
})

test('delta 与同内容 block-end 只计一次输出', async () => {
  const { sdk } = fakeSdk({ sdk: { parseNumbers: (text) => text === '1234' ? [1, 2, 3, 4] : [] } })
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const outcome = await identifyModel({ provider: 'p', model: 'block-end-dedup' }, {
    streamSimple: async () => (async function* () {
      yield { type: 'text-delta', index: 0, text: '1234' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '1234' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  })
  assert.equal(outcome.samples[0].textChars, 4)
  assert.equal(outcome.samples[0].numbers, 4)
  assert.equal(outcome.samples[0].outputTokens, 1)
  assert.equal(outcome.samples[0].outputTokensEstimated, true)
})

test('实时用量只用于展示 token 数,不参与停止判断', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const signals = []
  const outcome = await identifyModel({ provider: 'p', model: 'budget' }, {
    async *streamSimple({ signal }) {
      signals.push(signal)
      yield { type: 'usage', usage: { outputTokens: 2048 } }
      yield { type: 'text-delta', text: '1,2,3' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  // 快照 2048 之后又来 5 字符,补估 5/4=1.25 向上取整得 2050。
  assert.deepEqual(outcome.samples.map(s => s.outputTokens), [2050, 2050, 2050], '上报用量加快照后估算尾部')
  assert.ok(outcome.samples.every(s => s.outputTokensEstimated), '有快照后尾部,标记为含估算')
  assert.ok(signals.every(signal => !signal.aborted), '字符未达上限,usage 超限也不中止')
  assert.equal(outcome.decision, 'scored')
})

test('用量快照之后继续输出时，吞吐包含未上报的估算尾部', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const outcome = await identifyModel({ provider: 'p', model: 'tail' }, {
    async *streamSimple() {
      yield { type: 'usage', usage: { outputTokens: 10 } }
      yield { type: 'text-delta', text: '12345678' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  assert.equal(outcome.samples[0].outputTokens, 12)
  assert.equal(outcome.samples[0].outputTokensEstimated, true)
})

test('真实用量存在时优先使用并标注非估算', async () => {
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const route = {
    streamSimple: async () => (async function* () {
      yield { type: 'text-delta', text: '1,2,3' }
      yield { type: 'usage', usage: { outputTokens: 42 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'p', model: 'usage' }, route)
  assert.equal(outcome.samples[0].outputTokens, 42)
  assert.equal(outcome.samples[0].outputTokensEstimated, false)
})
