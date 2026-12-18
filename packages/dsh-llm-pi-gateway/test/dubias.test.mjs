// 模型识别(Dubias 参考库)测试:挑战生成、经 route 提问、评分结果整形。
// 用假的 sdk 与假 stream 隔离真实网络与计费。
import { test, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  identifyModel,
  tokensPerSecond,
  IDENTIFY_CHALLENGES,
  IDENTIFY_TOP,
  IDENTIFY_MAX_TOKENS,
  IDENTIFY_REASONING_EFFORT,
  errorMessageOf,
  setDetectorForTest,
} from '../src/dubias.mjs'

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
        expected_count: 300 + index,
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

// 计时夹钳:每条样本发问与取样时都读一次假时钟,串行完成,互不共享等待;
// 脚本与假时钟同进,结果精确可判
const timedStreamRoute = ({ script, usage, text = '1,2,3' }) => {
  let sequence = 0
  return {
    streamSimple: async () => {
      const steps = script[sequence]
      sequence += 1
      return (async function* () {
        for (const step of steps) {
          mock.timers.tick(step)
          if (step === steps[0]) yield { type: 'text-delta', text }
        }
        if (usage !== undefined) yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('首字延迟与平均吞吐:按输出片段与报告用量计算,结果卡带汇总均值', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { sdk } = fakeSdk()
  setDetectorForTest({ sdk, loaded: fakeLoaded() })
  const notes = []
  const route = timedStreamRoute({ script: [[100, 750], [200, 500], [300, 250]], usage: { outputTokens: 30 } })
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route, {
    onSample: (index, note) => notes.push(note),
  })
  // 假时钟串行推进,首字与结束时刻落在同一条时间轴上;每条样本的吞吐按自身耗时验算
  const ttfts = outcome.samples.map((sample) => sample.ttftMs)
  assert.ok(ttfts.every((value) => value > 0), '三条样本都有首字')
  assert.equal(outcome.ttftMs, ttfts.reduce((total, value) => total + value, 0) / IDENTIFY_CHALLENGES, '汇总取样本均值')
  for (const note of notes) {
    assert.equal(note.outputTokens, 30)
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
  const noUsage = await identifyModel({ provider: 'newapi', model: 'auto' }, timedStreamRoute({ script: [[0, 100, 500], [0, 100, 500], [0, 100, 500]] }))
  assert.ok(Number.isFinite(noUsage.ttftMs), '首字不依赖 usage')
  assert.equal(noUsage.speed, null)
  const zero = await identifyModel({ provider: 'newapi', model: 'auto' }, timedStreamRoute({ script: [[0, 100, 500], [0, 100, 500], [0, 100, 500]], usage: { outputTokens: 0 } }))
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
  const route = {
    streamSimple: async () => (async function* () {
      mock.timers.tick(100)
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const outcome = await identifyModel({ provider: 'newapi', model: 'auto' }, route)
  assert.equal(outcome.ttftMs, null)
  assert.equal(outcome.speed, null)
  assert.equal(outcome.samples[0].ttftMs, null)
  assert.equal(outcome.samples[0].speed, null)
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
