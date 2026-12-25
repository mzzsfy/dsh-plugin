import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { apply } from '../src/index.js'
import { DEFAULT_EXPAND_PROMPT } from '../src/prompt-expand.mjs'

const cacheDir = mkdtempSync(path.join(tmpdir(), 'cx-expand-'))
process.env.DSH_HISTORY_CACHE_DIR = cacheDir
test.after(() => { rmSync(cacheDir, { recursive: true, force: true }) })

async function waitUntil(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeResponse() {
  const state = {
    status: undefined, body: undefined, headers: {}, headersSent: false, writableEnded: false,
    destroyed: false, chunks: [],
  }
  state.writeHead = (status, headers) => {
    state.status = status
    state.headers = headers || {}
    state.headersSent = true
  }
  state.flushHeaders = () => {}
  state.write = (chunk) => {
    state.chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }
  state.end = (text) => {
    if (typeof text === 'string' && text !== '') {
      if (state.chunks.length === 0) {
        try {
          state.body = JSON.parse(text)
        } catch {
          state.chunks.push(text)
        }
      } else {
        state.chunks.push(text)
      }
    }
    state.writableEnded = true
  }
  state.once = () => {}
  state.off = () => {}
  state.text = () => state.chunks.join('')
  state.events = () => state.text()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
  return state
}

function makeRequest(method, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = '/'
  req.headers = { 'content-type': 'application/json' }
  req.complete = true
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  }
  return req
}

function messageEvents() {
  return [
    {
      type: 'user/message', seq: 1,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '上一轮问题' }] },
    },
    {
      type: 'assistant/message', seq: 2,
      data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '上一轮回答' }] } },
    },
  ]
}

function successLlm(calls) {
  return {
    prepareCall: async (config) => {
      calls.push(config)
      return {
        config: { ...config },
        stream: (options) => (async function* chunks() {
          calls.push(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '扩写结果' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '扩写结果' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
}

function makeCtx({ headers = [{ id: 's1', createdAt: 0 }], events = messageEvents(), settingsValue, llm, agentMap } = {}) {
  const routes = new Map()
  const disposers = []
  let readSessionCalls = 0
  const settingsState = { value: settingsValue }
  const settings = {
    get: () => settingsState.value,
    register: () => ({ resolved: undefined }),
    update: async (_namespace, patch) => {
      settingsState.value = { ...(settingsState.value || {}), ...patch }
    },
  }
  const webServer = {
    register: (route) => {
      routes.set(route.path, route.handler)
      return () => {}
    },
  }
  const sessionQuery = {
    listSessions: async () => headers.map((header) => ({ header })),
    readSession: async () => {
      readSessionCalls += 1
      return { events }
    },
  }
  const agents = agentMap || new Map()
  const ctx = {
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    inject: () => {},
    get: (name) => {
      if (name === 'settings') return settings
      if (name === 'llm') return llm
      if (name === 'agents') return agents
      if (name === 'webServer') return webServer
      return undefined
    },
    sessions: { get: () => undefined },
    sessionQuery,
    webServer,
    logger: { warn() {} },
    fiber: { entry: { options: {} } },
  }
  apply(ctx, undefined)
  return {
    routes,
    settingsState,
    getReadSessionCalls: () => readSessionCalls,
    dispose: () => {
      for (const disposer of disposers) {
        try { disposer() } catch { /* 逐项清理 */ }
      }
    },
  }
}

test('扩写配置路由:未保存时默认开启,已有显式关闭保持关闭', async () => {
  const fresh = makeCtx()
  try {
    const handler = fresh.routes.get('/api/context/expand-config')
    const config = makeResponse()
    await handler(makeRequest('GET'), config)
    assert.equal(config.status, 200)
    assert.equal(config.body.enabled, true, '未配置扩写开关时必须默认开启')
    assert.equal(config.body.buttonEnabled, true, '未配置扩写图标开关时必须默认开启')
  } finally {
    fresh.dispose()
  }

  const migrated = makeCtx({ settingsValue: { historyEnabled: false } })
  try {
    const handler = migrated.routes.get('/api/context/expand-config')
    const config = makeResponse()
    await handler(makeRequest('GET'), config)
    assert.equal(config.body.enabled, true, '已有设置缺少扩写字段时按默认开启')
    assert.equal(config.body.buttonEnabled, true, '已有设置缺少图标字段时按默认开启')
  } finally {
    migrated.dispose()
  }

  const disabled = makeCtx({ settingsValue: { expandEnabled: false } })
  try {
    const handler = disabled.routes.get('/api/context/expand-config')
    const config = makeResponse()
    await handler(makeRequest('GET'), config)
    assert.equal(config.body.enabled, false, '已显式关闭的扩写开关不得被默认值覆盖')
    assert.equal(config.body.buttonEnabled, true, '扩写总开关关闭时图标开关仍保持独立默认开启')
  } finally {
    disabled.dispose()
  }

  const iconDisabled = makeCtx({ settingsValue: { expandButtonEnabled: false } })
  try {
    const handler = iconDisabled.routes.get('/api/context/expand-config')
    const config = makeResponse()
    await handler(makeRequest('GET'), config)
    assert.equal(config.body.enabled, true, '显式关闭图标开关不得关闭扩写总开关')
    assert.equal(config.body.buttonEnabled, false, '已显式关闭的图标开关不得被默认值覆盖')
  } finally {
    iconDisabled.dispose()
  }
})

test('扩写配置路由:设置页可关闭并持久化,重新开启生效', async () => {
  const harness = makeCtx()
  try {
    const handler = harness.routes.get('/api/context/expand-config')
    const off = makeResponse()
    await handler(makeRequest('POST', { enabled: false }), off)
    assert.equal(off.status, 200)
    assert.equal(off.body.enabled, false)
    assert.equal(harness.settingsState.value.expandEnabled, false)

    const readBack = makeResponse()
    await handler(makeRequest('GET'), readBack)
    assert.equal(readBack.body.enabled, false)

    const on = makeResponse()
    await handler(makeRequest('POST', { enabled: true }), on)
    assert.equal(on.body.enabled, true)
    assert.equal(harness.settingsState.value.expandEnabled, true)
  } finally {
    harness.dispose()
  }
})

test('扩写配置路由:图标开关可独立关闭并持久化,不影响总开关与扩写配置', async () => {
  const harness = makeCtx({
    settingsValue: {
      expandPrompt: '原提示词', expandProvider: 'provider-a', expandModel: 'model-a',
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand-config')
    const off = makeResponse()
    await handler(makeRequest('POST', { buttonEnabled: false }), off)
    assert.equal(off.status, 200)
    assert.equal(off.body.buttonEnabled, false)
    assert.equal(off.body.enabled, true, '关闭图标开关不得一并关闭扩写总开关')
    assert.equal(off.body.prompt, '原提示词', '关闭图标开关不得改动扩写提示词')
    assert.equal(off.body.provider, 'provider-a', '关闭图标开关不得改动扩写模型 provider')
    assert.equal(off.body.model, 'model-a', '关闭图标开关不得改动扩写模型 id')
    assert.equal(harness.settingsState.value.expandButtonEnabled, false)
    assert.equal(harness.settingsState.value.expandEnabled, undefined, '关闭图标开关只写图标配置')

    const readBack = makeResponse()
    await handler(makeRequest('GET'), readBack)
    assert.equal(readBack.body.buttonEnabled, false)
    assert.equal(readBack.body.enabled, true)
    assert.equal(readBack.body.prompt, '原提示词')
    assert.equal(readBack.body.provider, 'provider-a')
    assert.equal(readBack.body.model, 'model-a')

    const on = makeResponse()
    await handler(makeRequest('POST', { buttonEnabled: true }), on)
    assert.equal(on.body.buttonEnabled, true)
    assert.equal(on.body.prompt, '原提示词')
    assert.equal(on.body.provider, 'provider-a')
    assert.equal(on.body.model, 'model-a')
    assert.equal(harness.settingsState.value.expandButtonEnabled, true)
    assert.equal(harness.settingsState.value.expandEnabled, undefined, '恢复图标开关不写总开关')
  } finally {
    harness.dispose()
  }
})

test('扩写配置路由:只保存提示词不清空既有模型覆盖', async () => {
  const harness = makeCtx({
    settingsValue: {
      expandPrompt: '原提示词', expandProvider: 'provider-a', expandModel: 'model-a',
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand-config')
    const saved = makeResponse()
    await handler(makeRequest('POST', { prompt: '新提示词' }), saved)
    assert.equal(saved.status, 200)
    assert.equal(saved.body.prompt, '新提示词')
    assert.equal(saved.body.provider, 'provider-a', '只保存提示词不得清空模型 provider')
    assert.equal(saved.body.model, 'model-a', '只保存提示词不得清空模型 id')
    assert.equal(harness.settingsState.value.expandPrompt, '新提示词')

    const readBack = makeResponse()
    await handler(makeRequest('GET'), readBack)
    assert.equal(readBack.body.prompt, '新提示词')
    assert.equal(readBack.body.provider, 'provider-a')
    assert.equal(readBack.body.model, 'model-a')
  } finally {
    harness.dispose()
  }
})

test('扩写配置路由:buttonEnabled 只接受布尔值,非法值请求不保存', async () => {
  const harness = makeCtx()
  try {
    const handler = harness.routes.get('/api/context/expand-config')
    const invalid = makeResponse()
    await handler(makeRequest('POST', { buttonEnabled: 'false' }), invalid)
    assert.equal(invalid.status, 400, '只含非布尔图标开关的请求必须拒绝')
    assert.equal(harness.settingsState.value?.expandButtonEnabled, undefined, '非法图标开关值不得落盘')

    const mixed = makeResponse()
    await handler(makeRequest('POST', { buttonEnabled: 'false', prompt: '合法提示词' }), mixed)
    assert.equal(mixed.status, 200)
    assert.equal(mixed.body.buttonEnabled, true, '混传时非布尔图标开关值必须被忽略')
    assert.equal(mixed.body.prompt, '合法提示词')
    assert.equal(harness.settingsState.value.expandButtonEnabled, undefined)
    assert.equal(harness.settingsState.value.expandPrompt, '合法提示词')
  } finally {
    harness.dispose()
  }
})

test('扩写配置路由:默认开启,开关/提示词/模型可写', async () => {
  const harness = makeCtx()
  try {
    const handler = harness.routes.get('/api/context/expand-config')
    const config = makeResponse()
    await handler(makeRequest('GET'), config)
    assert.equal(config.status, 200)
    assert.deepEqual(config.body, {
      enabled: true, buttonEnabled: true, prompt: DEFAULT_EXPAND_PROMPT, provider: '', model: '',
    })

    const updated = makeResponse()
    await handler(makeRequest('POST', {
      enabled: true,
      prompt: '自定义系统提示词',
      provider: 'prov',
      model: 'model-x',
    }), updated)
    assert.equal(updated.status, 200)
    assert.deepEqual(updated.body, {
      enabled: true, buttonEnabled: true, prompt: '自定义系统提示词', provider: 'prov', model: 'model-x',
    })
    assert.equal(harness.settingsState.value.expandEnabled, true)
    assert.equal(harness.settingsState.value.expandPrompt, '自定义系统提示词')
  } finally {
    harness.dispose()
  }
})

test('扩写路由:读会话历史组上下文并调用准备好的模型流', async () => {
  const calls = []
  const harness = makeCtx({
    llm: successLlm(calls),
    settingsValue: { expandEnabled: true, expandPrompt: '系统提示词', expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '帮我写脚本' }), res)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8')
    assert.equal(res.headers['cache-control'], 'no-cache, no-transform')
    const events = res.events()
    assert.equal(events[0].type, 'start')
    assert.equal(typeof events[0].jobId, 'string')
    assert.deepEqual(events.slice(1), [
      { type: 'delta', text: '扩写结果' },
      { type: 'done', text: '扩写结果' },
    ])
    assert.equal(res.body, undefined)
    assert.deepEqual(calls[0], { provider: 'prov', model: 'model' })
    const options = calls[1]
    assert.equal(options.system, '系统提示词')
    assert.equal(options.purpose, 'prompt-expand')
    const input = options.messages[0].content[0].text
    assert.ok(input.includes('<上下文>\n用户：上一轮问题'))
    assert.ok(input.includes('助手：上一轮回答\n</上下文>'))
    assert.ok(input.includes('<原文>\n帮我写脚本\n</原文>'))
  } finally {
    harness.dispose()
  }
})

test('扩写路由:无法确定模型时回错误,空原文不回落到模型', async () => {
  const calls = []
  const harness = makeCtx({ llm: successLlm(calls), settingsValue: { expandEnabled: true } })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文' }), res)
    assert.equal(res.status, 400)
    assert.match(res.body.error, /无法确定扩写模型,请在扩写悬浮窗选择模型/)
    assert.equal(calls.length, 0)

    const empty = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '   ' }), empty)
    assert.equal(empty.status, 400)
    assert.match(empty.body.error, /请输入原文/)
  } finally {
    harness.dispose()
  }
})

test('扩写路由:拒绝子会话与不存在的会话', async () => {
  const calls = []
  const harness = makeCtx({
    headers: [
      { id: 's1', createdAt: 0 },
      { id: 'child', createdAt: 0, origin: 'subagent', parentSession: 's1', delegationDepth: 1 },
    ],
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm(calls),
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const child = makeResponse()
    await handler(makeRequest('POST', { sessionId: 'child', original: '原文' }), child)
    assert.equal(child.status, 400)
    assert.match(child.body.error, /子会话不支持扩写/)

    const missing = makeResponse()
    await handler(makeRequest('POST', { sessionId: 'missing', original: '原文' }), missing)
    assert.equal(missing.status, 400)
    assert.match(missing.body.error, /会话不存在/)
    assert.equal(calls.length, 0)
  } finally {
    harness.dispose()
  }
})

test('扩写路由:模型流失败时以错误事件结束,不再发 done', async () => {
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: {
      prepareCall: async (config) => ({
        config: { ...config },
        stream: () => (async function* chunks() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '半截' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '半截' } }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        })(),
      }),
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文' }), res)
    assert.equal(res.status, 200)
    const events = res.events().filter((event) => event.type !== 'start')
    assert.deepEqual(events[0], { type: 'delta', text: '半截' })
    assert.equal(events[1].type, 'error')
    assert.match(events[1].error, /未正常完成/)
    assert.equal(events.some((event) => event.type === 'done'), false)
  } finally {
    harness.dispose()
  }
})

test('扩写路由:详细风格追加约束,简单与已移除风格保持原提示词', async () => {
  const calls = []
  const harness = makeCtx({
    llm: successLlm(calls),
    settingsValue: { expandEnabled: true, expandPrompt: '系统提示词', expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const detailed = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文', style: 'detailed' }), detailed)
    assert.equal(detailed.status, 200)
    assert.ok(calls[1].system.startsWith('系统提示词\n\n'))
    assert.ok(calls[1].system.includes('补充必要的背景'))

    const simple = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文', style: 'simple' }), simple)
    assert.equal(calls[3].system, '系统提示词')

    const legacy = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文', style: 'concise' }), legacy)
    assert.equal(calls[5].system, '系统提示词')
  } finally {
    harness.dispose()
  }
})

test('扩写任务:连接断开不中止,按 jobId 重连接管并收齐结果', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let prepareCalls = 0
  const jobId = 'job-reattach-0001'
  const llm = {
    prepareCall: async (config) => {
      prepareCalls += 1
      return {
        config: { ...config },
        stream: (options) => (async function* chunks() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '第一段' }
          await gate
          if (options.signal?.aborted) throw new Error('已取消')
          yield { type: 'text-delta', index: 0, text: '第二段' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '第一段第二段' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
  const harness = makeCtx({
    llm,
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const first = makeResponse()
    const firstPending = handler(makeRequest('POST', { sessionId: 's1', original: '原文', jobId }), first)
    await waitUntil(() => first.events().some((event) => event.type === 'delta'))
    first.destroyed = true

    const second = makeResponse()
    const secondPending = handler(makeRequest('POST', { sessionId: 's1', original: '原文', jobId }), second)
    await waitUntil(() => second.events().some((event) => event.type === 'delta'))
    assert.deepEqual(second.events(), [
      { type: 'start', jobId },
      { type: 'delta', text: '第一段' },
    ], '断开期间已生成的部分必须作为快照补发')
    release()
    await Promise.all([firstPending, secondPending])
    assert.deepEqual(second.events(), [
      { type: 'start', jobId },
      { type: 'delta', text: '第一段' },
      { type: 'delta', text: '第二段' },
      { type: 'done', text: '第一段第二段' },
    ])
    assert.equal(prepareCalls, 1, '重连不得重复发起模型调用')
    const firstEvents = first.events()
    assert.equal(firstEvents.some((event) => event.type === 'done'), false, '已断开连接不再收到终态')

    const third = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文', jobId }), third)
    assert.deepEqual(third.events(), [
      { type: 'start', jobId },
      { type: 'delta', text: '第一段第二段' },
      { type: 'done', text: '第一段第二段' },
    ], '已完成任务在保留期内重连应直接取回终态')
    assert.equal(prepareCalls, 1, '取回已完成任务不得重新调用模型')

    const wrongSession = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's2', original: '原文', jobId }), wrongSession)
    assert.equal(wrongSession.status, 400)
    assert.match(wrongSession.body.error, /扩写任务不存在/)
  } finally {
    release()
    harness.dispose()
  }
})

test('扩写任务:取消请求中止模型调用并结束为 stopped,保留已生成文本', async () => {
  const jobId = 'job-cancel-0001'
  let abortSignal = null
  const llm = {
    prepareCall: async (config) => ({
      config: { ...config },
      stream: (options) => (async function* chunks() {
        abortSignal = options.signal
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '半截' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '半截' } }
        await new Promise((resolve, reject) => {
          if (options.signal.aborted) {
            reject(new Error('已中止'))
            return
          }
          options.signal.addEventListener('abort', () => reject(new Error('已中止')), { once: true })
        })
      })(),
    }),
  }
  const harness = makeCtx({
    llm,
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    const pending = handler(makeRequest('POST', { sessionId: 's1', original: '原文', jobId }), res)
    await waitUntil(() => res.events().some((event) => event.type === 'delta'))
    const cancel = harness.routes.get('/api/context/expand-cancel')
    const cancelRes = makeResponse()
    await cancel(makeRequest('POST', { jobId }), cancelRes)
    assert.equal(cancelRes.status, 200)
    assert.equal(cancelRes.body.ok, true)
    await pending
    assert.equal(abortSignal.aborted, true, '取消必须中止上游模型信号')
    assert.deepEqual(res.events().slice(-1), [{ type: 'stopped', text: '半截' }])
  } finally {
    harness.dispose()
  }
})

test('扩写模型信息:返回当前会话与扩写实际模型及来源,活会话不读历史', async () => {
  const live = { provider: 'live', model: 'live-model' }
  const harness = makeCtx({
    agentMap: new Map([['s1', { model: { current: () => live } }]]),
    settingsValue: { expandProvider: '', expandModel: '' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand-model')
    const request = makeRequest('GET')
    request.url = '/api/context/expand-model?sessionId=s1'
    const res = makeResponse()
    await handler(request, res)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { session: live, effective: live, source: 'session' })
    assert.equal(harness.getReadSessionCalls(), 0)

    const overrideHarness = makeCtx({
      agentMap: new Map([['s1', { model: { current: () => live } }]]),
      settingsValue: { expandProvider: 'custom', expandModel: 'custom-model' },
    })
    try {
      const overrideRequest = makeRequest('GET')
      overrideRequest.url = '/api/context/expand-model?sessionId=s1'
      const overrideRes = makeResponse()
      await overrideHarness.routes.get('/api/context/expand-model')(overrideRequest, overrideRes)
      assert.equal(overrideRes.status, 200)
      assert.deepEqual(overrideRes.body, {
        session: live,
        effective: { provider: 'custom', model: 'custom-model' },
        source: 'override',
      })
      assert.equal(overrideHarness.getReadSessionCalls(), 0)
    } finally {
      overrideHarness.dispose()
    }
  } finally {
    harness.dispose()
  }
})

test('扩写模型信息:无活会话时回退最近请求,且当前会话模型保持 null', async () => {
  const events = [
    ...messageEvents(),
    { type: 'request/header', seq: 3, data: { header: { config: { provider: 'old', model: 'old-model' } } } },
    { type: 'request/header', seq: 4, data: { header: { config: { provider: 'latest', model: 'latest-model' } } } },
  ]
  const harness = makeCtx({ events, settingsValue: { expandProvider: '', expandModel: '' } })
  try {
    const request = makeRequest('GET')
    request.url = '/api/context/expand-model?sessionId=s1'
    const res = makeResponse()
    await harness.routes.get('/api/context/expand-model')(request, res)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, {
      session: null,
      effective: { provider: 'latest', model: 'latest-model' },
      source: 'history',
    })
    assert.equal(harness.getReadSessionCalls(), 1)
  } finally {
    harness.dispose()
  }
})

test('扩写模型信息:无活会话时设置覆盖不读历史', async () => {
  const harness = makeCtx({ settingsValue: { expandProvider: 'custom', expandModel: 'custom-model' } })
  try {
    const request = makeRequest('GET')
    request.url = '/api/context/expand-model?sessionId=s1'
    const res = makeResponse()
    await harness.routes.get('/api/context/expand-model')(request, res)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, {
      session: null,
      effective: { provider: 'custom', model: 'custom-model' },
      source: 'override',
    })
    assert.equal(harness.getReadSessionCalls(), 0)
  } finally {
    harness.dispose()
  }
})

test('扩写模型信息:拒绝非 GET、子会话与不存在的会话', async () => {
  const harness = makeCtx({
    headers: [
      { id: 's1', createdAt: 0 },
      { id: 'child', createdAt: 0, origin: 'subagent', parentSession: 's1', delegationDepth: 1 },
    ],
    settingsValue: { expandProvider: '', expandModel: '' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand-model')
    const post = makeResponse()
    const postRequest = makeRequest('POST', {})
    postRequest.url = '/api/context/expand-model'
    await handler(postRequest, post)
    assert.equal(post.status, 405)

    const child = makeResponse()
    const childRequest = makeRequest('GET')
    childRequest.url = '/api/context/expand-model?sessionId=child'
    await handler(childRequest, child)
    assert.equal(child.status, 400)
    assert.match(child.body.error, /子会话不支持扩写/)

    const missing = makeResponse()
    const missingRequest = makeRequest('GET')
    missingRequest.url = '/api/context/expand-model?sessionId=missing'
    await handler(missingRequest, missing)
    assert.equal(missing.status, 400)
    assert.match(missing.body.error, /会话不存在/)

    const empty = makeResponse()
    const emptyRequest = makeRequest('GET')
    emptyRequest.url = '/api/context/expand-model'
    await handler(emptyRequest, empty)
    assert.equal(empty.status, 400)
    assert.match(empty.body.error, /sessionId 不能为空/)
  } finally {
    harness.dispose()
  }
})
