import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { apply } from '../src/index.js'
import * as hostIndex from '../src/index.js'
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

async function pumpUntil(predicate, attempts = 2000) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('等待微任务条件超时')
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

function makeCtx({
  headers = [{ id: 's1', createdAt: 0 }], events = messageEvents(), settingsValue, llm, agentMap, sessionController,
  readSessionError = false,
} = {}) {
  const routes = new Map()
  const disposers = []
  let readSessionCalls = 0
  const settingsState = { value: settingsValue }
  const settings = { configure: () => () => {} }
  const configRef = { get: () => settingsState.value }
  const configEditor = {
    async edit(_entry, change) {
      settingsState.value = change({ ...(settingsState.value || {}) }, {})
    },
  }
  const webServer = {
    register: (route) => {
      routes.set(route.path, route.handler)
      return () => {}
    },
  }
  const sessionQuery = {
    observeSession: async () => {
      readSessionCalls += 1
      if (readSessionError) throw new Error('会话读取失败')
      return {
        persistedEventCount: events.length,
        cursor: events.length - 1,
        data: { readEvents: async (_offset, limit) => events.slice(0, limit) },
        [Symbol.dispose]() {},
      }
    },
    listSessions: async () => headers.map((header) => ({ header })),
    readSession: async () => {
      readSessionCalls += 1
      if (readSessionError) throw new Error('会话读取失败')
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
      if (name === 'configEditor') return configEditor
      if (name === 'llm') return llm
      if (name === 'agents') return agents
      if (name === 'webServer') return webServer
      if (name === 'sessionController') return sessionController
      return undefined
    },
    sessions: { get: () => undefined },
    sessionQuery,
    webServer,
    logger: { warn() {} },
    fiber: { entry: { options: {} } },
  }
  apply(ctx, configRef)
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
      enabled: true, buttonEnabled: true, autoSendEnabled: true, prompt: DEFAULT_EXPAND_PROMPT, provider: '', model: '',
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
      enabled: true, buttonEnabled: true, autoSendEnabled: true, prompt: '自定义系统提示词', provider: 'prov', model: 'model-x',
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
    assert.deepEqual(events.slice(1, -1), [{ type: 'delta', text: '扩写结果' }])
    const doneEvent = events.at(-1)
    assert.equal(doneEvent.type, 'done')
    assert.equal(doneEvent.text, '扩写结果')
    assert.equal(typeof doneEvent.finishedAt, 'number')
    assert.ok(doneEvent.finishedAt > 0, '完成事件必须带宿主完成时间')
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
    const secondEvents = second.events()
    const secondDone = secondEvents.at(-1)
    assert.equal(secondDone.type, 'done')
    assert.equal(secondDone.text, '第一段第二段')
    assert.equal(typeof secondDone.finishedAt, 'number')
    assert.deepEqual(secondEvents.slice(0, -1), [
      { type: 'start', jobId },
      { type: 'delta', text: '第一段' },
      { type: 'delta', text: '第二段' },
    ])
    assert.equal(prepareCalls, 1, '重连不得重复发起模型调用')
    const firstEvents = first.events()
    assert.equal(firstEvents.some((event) => event.type === 'done'), false, '已断开连接不再收到终态')

    const third = makeResponse()
    await handler(makeRequest('POST', { sessionId: 's1', original: '原文', jobId }), third)
    const thirdEvents = third.events()
    const thirdDone = thirdEvents.at(-1)
    assert.equal(thirdDone.type, 'done')
    assert.equal(thirdDone.text, '第一段第二段')
    assert.equal(thirdDone.finishedAt, secondDone.finishedAt, '重连返回的完成时间必须与终态一致')
    assert.deepEqual(thirdEvents.slice(0, -1), [
      { type: 'start', jobId },
      { type: 'delta', text: '第一段第二段' },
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

async function post(harness, route, body) {
  const response = makeResponse()
  await harness.routes.get('/api/context/' + route)(makeRequest('POST', body), response)
  return response
}

const deliveryDelay = hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS
const expansion = { sessionId: 's1', original: '原文', jobId: 'job-prepare-001', hostAutoSend: true }

test('EXP-01 关闭立即撤销已有任务，重启后不接受旧客户端授权，再开启不追发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  const settingsValue = { expandProvider: 'prov', expandModel: 'model', expandButtonEnabled: false }
  const create = config => makeCtx({
    settingsValue: config, llm: successLlm([]),
    sessionController: { prompt: async request => { sent.push(request); return { accepted: true } } },
  })
  const first = create(settingsValue)
  t.after(first.dispose)
  await post(first, 'expand', expansion)
  const off = await post(first, 'expand-config', { autoSendEnabled: false })
  assert.equal(off.status, 200)
  assert.equal(off.body.autoSendEnabled, false)
  assert.deepEqual(first.settingsState.value, { ...settingsValue, expandAutoSendEnabled: false })
  t.mock.timers.tick(deliveryDelay)
  assert.deepEqual(sent, [])
  const second = create(first.settingsState.value)
  t.after(second.dispose)
  await post(second, 'expand', expansion)
  const claim = await post(second, 'expand-auto-send/claim', expansion)
  assert.equal(claim.body.owner, 'none', '旧页面仍开启时不得认领')
  const on = await post(second, 'expand-config', { autoSendEnabled: true })
  assert.equal(on.body.autoSendEnabled, true)
  await post(second, 'expand', { ...expansion, jobId: 'next-job' })
  t.mock.timers.tick(deliveryDelay)
  assert.deepEqual(sent.map(item => item.requestId), ['context-expand-auto-send:next-job'])
})

test('EXP-01 保存失败也先取消本次；错误不冒充已保存', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' }, llm: successLlm([]),
    sessionController: { prompt: async request => { sent.push(request); return { accepted: true } } },
  })
  t.after(harness.dispose)
  await post(harness, 'expand', expansion)
  Object.freeze(harness.settingsState)
  const off = await post(harness, 'expand-config', { autoSendEnabled: false })
  assert.equal(off.status, 400)
  t.mock.timers.tick(deliveryDelay)
  assert.deepEqual(sent, [])
})

test('EXP-05 扩写只在缺来源时按旧字段判断子代理', async t => {
  const calls = []
  const harness = makeCtx({
    headers: [
      { id: 'main', origin: 'user', parentSession: 'root', delegationDepth: 1 },
      { id: 'fork', parentSession: 'root' },
      { id: 'child', parentSession: 'root', delegationDepth: 1 },
    ],
    settingsValue: { expandProvider: 'prov', expandModel: 'model' }, llm: successLlm(calls),
  })
  t.after(harness.dispose)
  for (const sessionId of ['fork', 'child', 'main']) {
    const result = await post(harness, 'expand', { sessionId, original: '原文' })
    if (sessionId === 'child') assert.match(result.body.error, /子会话/)
    else assert.equal(result.status, 200, sessionId)
  }
  assert.equal(calls.filter(call => call.purpose === 'prompt-expand').length, 2)
})

for (const action of ['停止', '仅撤销代发', '重接', '卸载']) {
  test('EXP-02 准备期间' + action + '，迟到的准备结果不得重复生成或越权提交', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ready = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const calls = []
    const sent = []
    const harness = makeCtx({
      settingsValue: { expandProvider: 'prov', expandModel: 'model' },
      llm: { async prepareCall(config) {
        entered.resolve()
        await ready.promise
        return successLlm(calls).prepareCall(config)
      } },
      sessionController: { prompt: async request => { sent.push(request); return { accepted: true } } },
    })
    t.after(harness.dispose)
    const first = post(harness, 'expand', expansion)
    await entered.promise
    let second
    if (action === '停止') await post(harness, 'expand-cancel', expansion)
    if (action === '仅撤销代发') await post(harness, 'expand-auto-send/cancel', expansion)
    if (action === '卸载') harness.dispose()
    if (action === '重接') {
      second = post(harness, 'expand', expansion)
      await new Promise(resolve => setImmediate(resolve))
    }
    ready.resolve()
    const result = (await first).events().at(-1)
    if (second) assert.deepEqual((await second).events().at(-1), result)
    t.mock.timers.tick(deliveryDelay)
    assert.equal(sent.length, action === '重接' ? 1 : 0)
    const stopped = action === '停止' || action === '卸载'
    assert.equal(calls.filter(call => call.purpose === 'prompt-expand').length, stopped ? 0 : 1)
    assert.equal(result.type, stopped ? 'stopped' : 'done')
  })
}

test('扩写自动发送:页面未认领时宿主在倒计时后提交结果并补齐引用文本', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-send-0001'
  const promptCalls = []
  const sessionController = {
    prompt: async (request, signal) => {
      promptCalls.push({ request, signal })
      return { accepted: true }
    },
  }
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController,
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true, references: ['@a.ts'],
    }), res)
    assert.ok(res.events().some((event) => event.type === 'done'))
    assert.equal(promptCalls.length, 0, '扩写完成前不得提前提交')

    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await pumpUntil(() => promptCalls.length === 1)
    const { request, signal } = promptCalls[0]
    assert.ok(signal instanceof AbortSignal)
    assert.deepEqual(request, {
      requestId: 'context-expand-auto-send:' + jobId,
      sessionId: 's1',
      mode: 'queue',
      content: [{ type: 'text', text: '扩写结果\n@a.ts' }],
    })

    const claim = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/claim')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      claim,
    )
    assert.equal(claim.status, 200)
    assert.equal(claim.body.owner, 'host')
    assert.equal(claim.body.state, 'sent')
    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(promptCalls.length, 1, '宿主只允许提交一次')
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:客户端到期认领后宿主取消自己的提交', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-claim-001'
  const promptCalls = []
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController: {
      prompt: async (request) => {
        promptCalls.push(request)
        return { accepted: true }
      },
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), res)

    const claim = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/claim')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      claim,
    )
    assert.equal(claim.status, 200)
    assert.equal(claim.body.owner, 'client')
    assert.equal(claim.body.state, 'client')

    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(promptCalls.length, 0, '客户端认领后宿主不得再提交')
  } finally {
    harness.dispose()
  }
})

test('EXP-07 提交已开始时中止不等于撤销成功，历史尚未可见也不能再次认领', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-cancel-sending-001'
  let promptSignal = null
  let promptAborted = false
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController: {
      prompt: (_request, signal) => new Promise((_resolve, reject) => {
        promptSignal = signal
        signal.addEventListener('abort', () => {
          promptAborted = true
          reject(new Error('aborted'))
        }, { once: true })
      }),
    },
  })
  try {
    const expand = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await expand(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), res)
    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await pumpUntil(() => promptSignal !== null)

    const cancel = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/cancel')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      cancel,
    )
    assert.equal(cancel.status, 200)
    assert.equal(promptAborted, true, '取消必须中止等待中的宿主提交')
    assert.equal(cancel.body.state, 'unknown')
    for (const mode of [{ peek: true }, { manual: true, clientId: 'first-page' }, {}]) {
      const claim = await post(harness, 'expand-auto-send/claim', { jobId, sessionId: 's1', ...mode })
      assert.deepEqual(claim.body, { owner: 'none', state: 'unknown' })
    }
  } finally {
    harness.dispose()
  }
})

for (const mode of ['倒计时中', '已取消', '关闭偏好']) {
  test('EXP-09 ' + mode + '只给同页独占手发与重试资格，另一页和宿主不能提交', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const sent = []
    const harness = makeCtx({
      settingsValue: { expandProvider: 'prov', expandModel: 'model', expandAutoSendEnabled: mode !== '关闭偏好' },
      llm: successLlm([]), sessionController: { prompt: async request => { sent.push(request); return { accepted: true } } },
    })
    t.after(harness.dispose)
    await post(harness, 'expand', { ...expansion, hostAutoSend: mode !== '关闭偏好' })
    if (mode === '已取消') await post(harness, 'expand-auto-send/cancel', expansion)
    const claim = (clientId, manual = true) => post(harness, 'expand-auto-send/claim', { ...expansion, clientId, manual })
    const pages = ['first-page', 'second-page']
    const replies = await Promise.all(pages.map(page => claim(page)))
    const winners = pages.filter((_, index) => replies[index].body.owner === 'client')
    assert.equal(winners.length, 1)
    assert.equal((await claim(winners[0])).body.owner, 'client', '原页同步失败可重试')
    assert.equal((await claim('third-page', false)).body.owner, 'none')
    t.mock.timers.tick(deliveryDelay)
    assert.deepEqual(sent, [])
  })
}

test('EXP-09 宿主任务丢失且未找到代发记录不代表其他页面没提交', async t => {
  const harness = makeCtx({})
  t.after(harness.dispose)
  for (const manual of [true, false]) {
    const reply = await post(harness, 'expand-auto-send/claim', { ...expansion, manual, clientId: 'first-page' })
    assert.equal(reply.body.owner, 'none')
  }
})

test('扩写自动发送:历史读取异常时认领与只读查询都不把任务交还客户端', async () => {
  const harness = makeCtx({ readSessionError: true })
  try {
    for (const payload of [
      { jobId: 'job-unknown-read-001', sessionId: 's1' },
      { jobId: 'job-unknown-read-001', sessionId: 's1', peek: true },
    ]) {
      const res = makeResponse()
      await harness.routes.get('/api/context/expand-auto-send/claim')(
        makeRequest('POST', payload),
        res,
      )
      assert.equal(res.status, 200)
      assert.deepEqual(res.body, { owner: 'none', state: 'unknown' })
    }
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:只读查询不认领,宿主倒计时后仍提交一次', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-peek-001'
  const promptCalls = []
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController: {
      prompt: async (request) => {
        promptCalls.push(request)
        return { accepted: true }
      },
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), res)

    const peek = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/claim')(
      makeRequest('POST', { jobId, sessionId: 's1', peek: true }),
      peek,
    )
    assert.equal(peek.status, 200)
    assert.deepEqual(peek.body, { owner: 'host', state: 'pending' })

    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await pumpUntil(() => promptCalls.length === 1)
    assert.equal(promptCalls.length, 1, '只读查询不得取消宿主待发送')
    assert.equal(promptCalls[0].requestId, 'context-expand-auto-send:' + jobId)
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:客户端取消后宿主到期不提交', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-cancel-01'
  const promptCalls = []
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController: {
      prompt: async (request) => {
        promptCalls.push(request)
        return { accepted: true }
      },
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), res)

    const cancel = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/cancel')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      cancel,
    )
    assert.equal(cancel.status, 200)
    assert.equal(cancel.body.state, 'canceled')

    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(promptCalls.length, 0, '取消后宿主不得提交')
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:任务未允许宿主代发时到期不提交并把发送权交还客户端', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-denied-01'
  const promptCalls = []
  const harness = makeCtx({
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    llm: successLlm([]),
    sessionController: {
      prompt: async (request) => {
        promptCalls.push(request)
        return { accepted: true }
      },
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId,
    }), res)

    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(promptCalls.length, 0, '未允许时宿主不得代发')

    const claim = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/claim')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      claim,
    )
    assert.equal(claim.status, 200)
    assert.equal(claim.body.owner, 'client')
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:宿主任务已过期但会话记录存在请求标识时认领为已提交', async () => {
  const jobId = 'job-auto-history-01'
  const events = [
    ...messageEvents(),
    {
      type: 'user/message',
      seq: 3,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: 'context-expand-auto-send:' + jobId },
        content: [{ type: 'text', text: '扩写结果' }],
      },
    },
  ]
  const harness = makeCtx({
    events,
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const claim = makeResponse()
    await harness.routes.get('/api/context/expand-auto-send/claim')(
      makeRequest('POST', { jobId, sessionId: 's1' }),
      claim,
    )
    assert.equal(claim.status, 200)
    assert.equal(claim.body.owner, 'host')
    assert.equal(claim.body.state, 'sent')
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:任务记录已过期且结果已提交时重连不再重新生成', async () => {
  const jobId = 'job-auto-expired-1'
  const modelCalls = []
  const events = [
    ...messageEvents(),
    {
      type: 'user/message',
      seq: 3,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: 'context-expand-auto-send:' + jobId },
        content: [{ type: 'text', text: '扩写结果' }],
      },
    },
  ]
  const harness = makeCtx({
    events,
    llm: successLlm(modelCalls),
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    const res = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), res)
    assert.deepEqual(res.events(), [{ type: 'auto-sent' }])
    assert.equal(modelCalls.length, 0, '已自动发送的任务不得重新调用模型')
  } finally {
    harness.dispose()
  }
})

test('扩写自动发送:宿主已提交时重连只返回已发送信号且不重建任务', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobId = 'job-auto-reopen-01'
  const modelCalls = []
  const promptCalls = []
  const harness = makeCtx({
    llm: successLlm(modelCalls),
    settingsValue: { expandProvider: 'prov', expandModel: 'model' },
    sessionController: {
      prompt: async (request) => {
        promptCalls.push(request)
        return { accepted: true }
      },
    },
  })
  try {
    const handler = harness.routes.get('/api/context/expand')
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId, hostAutoSend: true,
    }), makeResponse())
    const modelCallCount = modelCalls.length
    t.mock.timers.tick(hostIndex.EXPAND_AUTO_SEND_DELAY_MS + hostIndex.EXPAND_AUTO_SEND_GRACE_MS)
    await pumpUntil(() => promptCalls.length === 1)

    const reconnect = makeResponse()
    await handler(makeRequest('POST', {
      sessionId: 's1', original: '原文', jobId,
    }), reconnect)
    assert.deepEqual(reconnect.events(), [{ type: 'auto-sent' }])
    assert.equal(modelCalls.length, modelCallCount, '重连不得重新调用模型')
  } finally {
    harness.dispose()
  }
})
