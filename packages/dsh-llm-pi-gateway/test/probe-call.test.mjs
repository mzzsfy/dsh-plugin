// 探针入口解析测试:宿主 prepareCall 优先,回退 adapter.prepareCall/stream 与 null。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelInfoOf, resolveProbeCall } from '../src/probe-call.mjs'

function makeLlm(overrides = {}) {
  const calls = []
  const adapter = {
    prepareCall: async (provider, model) => ({
      stream: (options) => {
        calls.push({ via: 'adapter.prepareCall', provider, model, options })
        return 'adapter-prepared-stream'
      },
    }),
    stream: (options) => {
      calls.push({ via: 'adapter.stream', options })
      return 'adapter-stream'
    },
  }
  const llm = {
    adapters: new Map([['echo-openai', { provider: { id: 'echo-openai' }, adapter }]]),
    directory: new Map([['echo-openai', {
      provider: 'echo-openai', settingsNs: 'llm-pi-ai',
      models: [{ id: 'm1', api: 'openai-completions' }],
    }]]),
    prepareCall: async (input) => ({
      stream: (options) => {
        calls.push({ via: 'llm.prepareCall', input, options })
        return 'llm-prepared-stream'
      },
    }),
    ...overrides,
  }
  return { llm, adapter, calls }
}

test('modelInfoOf 取目录模型元信息,缺 route 返回 undefined', () => {
  const { llm } = makeLlm()
  assert.deepEqual(modelInfoOf(llm, 'echo-openai', 'm1'), { id: 'm1', api: 'openai-completions' })
  assert.equal(modelInfoOf(llm, 'echo-openai', 'missing'), undefined)
  assert.equal(modelInfoOf({}, 'echo-openai', 'm1'), undefined)
})

test('resolveProbeCall:宿主 prepareCall 优先', async () => {
  const { llm, calls } = makeLlm()
  const target = resolveProbeCall(llm, 'echo-openai', 'm1')
  assert.equal(target.api, 'openai-completions')
  const stream = await target.streamSimple({ provider: 'echo-openai', model: 'm1' })
  assert.equal(stream, 'llm-prepared-stream')
  assert.equal(calls[0].via, 'llm.prepareCall')
})

test('巡检在准备凭据期间被停止，准备完成不得补发上游请求', async () => {
  for (const via of ['host', 'adapter']) {
    let calls = 0
    const controller = new AbortController()
    const prepareCall = async () => {
      controller.abort()
      return { stream() { calls++ } }
    }
    const { llm, adapter } = makeLlm({ prepareCall: via === 'host' ? prepareCall : undefined })
    adapter.prepareCall = prepareCall
    const route = resolveProbeCall(llm, 'echo-openai', 'm1')
    await assert.rejects(route.streamSimple({ signal: controller.signal }), { name: 'AbortError' })
    assert.equal(calls, 0)
  }
})

test('resolveProbeCall:reasoningEffort 与 maxTokens 交给宿主 prepareCall', async () => {
  const { llm, calls } = makeLlm()
  const target = resolveProbeCall(llm, 'echo-openai', 'm1')
  await target.streamSimple({ provider: 'echo-openai', model: 'm1', maxTokens: 2048, reasoningEffort: 'off' })
  assert.equal(calls[0].input.maxTokens, 2048)
  assert.equal(calls[0].input.reasoningEffort, 'off')
})

test('resolveProbeCall:effort=off 时把模型的 off 映射改成 none,真正关闭思考', async () => {
  const calls = []
  const model = { id: 'm1', provider: 'p', reasoning: true, thinkingLevelMap: { off: null, high: 'high' } }
  const models = {
    getModel: (p, id) => (p === 'p' && id === 'm1' ? model : undefined),
    streamSimple: (m, context, options) => {
      calls.push({ model, context, options })
      return 'stream'
    },
  }
  const adapter = {
    current: () => ({ profiles: new Map(), models }),
    streamWithSnapshot: (options, snapshot) => {
      const resolved = snapshot.models.getModel(options.provider, options.model)
      calls.push({ via: 'streamWithSnapshot', off: resolved.thinkingLevelMap.off })
      return 'off-stream'
    },
  }
  const llm = {
    adapters: new Map([['p', { provider: { id: 'p' }, adapter }]]),
    directory: new Map(),
  }
  const stream = await resolveProbeCall(llm, 'p', 'm1').streamSimple({
    provider: 'p', model: 'm1', reasoningEffort: 'off',
  })
  assert.equal(stream, 'off-stream')
  assert.equal(calls[0].off, 'none')
  assert.equal(model.thinkingLevelMap.off, null, '原模型不被改动')
})

test('resolveProbeCall:effort=low 强制覆盖模型映射,不依赖目录声明', async () => {
  const calls = []
  // 模型目录声明不支持 low(thinkingLevelMap.low=null),且非思考模型
  const model = { id: 'm1', provider: 'p', reasoning: false, thinkingLevelMap: { low: null, high: 'high' } }
  const models = { getModel: (p, id) => (p === 'p' && id === 'm1' ? model : undefined) }
  const adapter = {
    current: () => ({ profiles: new Map(), models }),
    streamWithSnapshot: (options, snapshot) => {
      const resolved = snapshot.models.getModel(options.provider, options.model)
      calls.push({ via: 'streamWithSnapshot', low: resolved.thinkingLevelMap.low, reasoning: resolved.reasoning })
      return 'low-stream'
    },
  }
  const llm = {
    adapters: new Map([['p', { provider: { id: 'p' }, adapter }]]),
    directory: new Map(),
  }
  const stream = await resolveProbeCall(llm, 'p', 'm1').streamSimple({
    provider: 'p', model: 'm1', reasoningEffort: 'low',
  })
  assert.equal(stream, 'low-stream')
  assert.equal(calls[0].low, 'low')
  assert.equal(calls[0].reasoning, true)
  assert.equal(model.thinkingLevelMap.low, null, '原模型不被改动')
})

test('resolveProbeCall:无宿主 prepareCall 回退 adapter.prepareCall', async () => {
  const { llm, calls } = makeLlm({ prepareCall: undefined })
  const stream = await resolveProbeCall(llm, 'echo-openai', 'm1').streamSimple({ provider: 'echo-openai', model: 'm1' })
  assert.equal(stream, 'adapter-prepared-stream')
  assert.equal(calls[0].via, 'adapter.prepareCall')
})

test('resolveProbeCall:两者都缺回退 adapter.stream', async () => {
  const adapter = { stream: (options) => { calls.push(options); return 'raw' } }
  const calls = []
  const llm = {
    adapters: new Map([['p', { provider: { id: 'p' }, adapter }]]),
    directory: new Map([['p', { provider: 'p', settingsNs: 'llm-pi-ai', models: [] }]]),
  }
  const stream = await resolveProbeCall(llm, 'p', 'm').streamSimple({ provider: 'p', model: 'm' })
  assert.equal(stream, 'raw')
  assert.equal(calls[0].provider, 'p')
})

test('resolveProbeCall:未注册 provider 或 adapter 非对象返回 null', () => {
  assert.equal(resolveProbeCall(makeLlm().llm, 'unknown', 'm1'), null)
  const llm = { adapters: new Map([['p', { provider: { id: 'p' }, adapter: null }]]), directory: new Map() }
  assert.equal(resolveProbeCall(llm, 'p', 'm1'), null)
  assert.equal(resolveProbeCall({}, 'p', 'm1'), null)
})
