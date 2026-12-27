import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_EXPAND_PROMPT,
  buildExpandInput,
  buildExpandSystemPrompt,
  consumeExpandStream,
  describeExpandModel,
  extractText,
  formatExpandContext,
  normalizeExpandStyle,
  resolveExpandModel,
  selectExpandContext,
} from '../src/prompt-expand.mjs'

const AUTO_SEND_TEST_DELAY_MS = 500
const AUTO_SEND_TEST_TICK_MS = 10
const AUTO_SEND_TEST_WAIT_MS = AUTO_SEND_TEST_DELAY_MS + 150

function userEvent(text, seq, source = 'user', content) {
  return {
    type: 'user/message',
    seq,
    data: {
      role: 'user',
      source: { kind: source },
      content: content ?? [{ type: 'text', text }],
    },
  }
}

function assistantEvent(text, seq, turn) {
  return {
    type: 'assistant/message',
    seq,
    data: {
      turn,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    },
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('上下文:仅从最新事件窗口取,条目按旧到新排列且不超过上限', () => {
  const events = Array.from({ length: 320 }, (_, index) => userEvent('消息' + index, index))
  const picked = selectExpandContext(events)
  assert.equal(picked.length, 10)
  assert.deepEqual(picked.map((item) => item.seq), [310, 311, 312, 313, 314, 315, 316, 317, 318, 319])
  const older = selectExpandContext(events, { itemLimit: 50 })
  assert.equal(older.length, 50)
  assert.equal(older[0].seq, 270, '窗口外(更旧)的事件不得进入上下文')
})

test('上下文:只认用户来源,空白与系统注入跳过', () => {
  const events = [
    userEvent('用户输入', 1),
    userEvent('重试占位', 2, 'retry'),
    userEvent('插件注入', 3, 'plugin'),
    userEvent('   ', 4),
    userEvent('', 5, 'user', [{ type: 'image', attachment: {} }]),
    userEvent('二段文本', 6, 'user', [{ type: 'text', text: '二段' }, { type: 'text', text: '文本' }]),
  ]
  const picked = selectExpandContext(events)
  assert.deepEqual(picked.map((item) => item.text), ['用户输入', '二段文本'])
  assert.deepEqual(picked.map((item) => item.role), ['user', 'user'])
})

test('上下文:每个回合只取最后一条助手消息,最后一条无文本不向前补', () => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent('问题一', 2),
    assistantEvent('中间步骤', 3, 1),
    assistantEvent('最终一', 4, 1),
    { type: 'turn/end', seq: 5, data: { turn: 1 } },
    { type: 'turn/start', seq: 6, data: { turn: 2 } },
    userEvent('问题二', 7),
    assistantEvent('被工具调用取代', 8, 2),
    assistantEvent('', 9, 2),
    { type: 'turn/end', seq: 10, data: { turn: 2 } },
    { type: 'turn/start', seq: 11, data: { turn: 3 } },
    userEvent('问题三', 12),
    assistantEvent('进行中回复', 13, 3),
  ]
  const picked = selectExpandContext(events)
  assert.deepEqual(picked.map((item) => item.role + ':' + item.text), [
    'user:问题一',
    'assistant:最终一',
    'user:问题二',
    'user:问题三',
    'assistant:进行中回复',
  ])
})

test('上下文:缺 turn 字段时按 turn/start 归组,工具事件不占用条目', () => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 7 } },
    userEvent('问题', 2),
    { type: 'tool/call', seq: 3, data: {} },
    { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: '不带 turn 的回复' }] } } },
  ]
  const picked = selectExpandContext(events, { itemLimit: 3 })
  assert.deepEqual(picked.map((item) => item.text), ['问题', '不带 turn 的回复'])
})

test('上下文:兼容历史记录信封形态', () => {
  const events = [
    { type: 'event', event: userEvent('信封消息', 1) },
    { type: 'event', event: assistantEvent('信封回复', 2, 1) },
  ]
  assert.deepEqual(selectExpandContext(events).map((item) => item.text), ['信封消息', '信封回复'])
})

test('格式化与请求体:无历史省略上下文块,角色前缀正确', () => {
  const items = [{ role: 'user', text: '你好' }, { role: 'assistant', text: '在' }]
  assert.equal(formatExpandContext(items), '用户：你好\n助手：在')
  assert.equal(formatExpandContext([]), '')
  const withContext = buildExpandInput('用户：你好', '帮我写一个脚本')
  assert.equal(withContext, '<上下文>\n用户：你好\n</上下文>\n\n<原文>\n帮我写一个脚本\n</原文>')
  const withoutContext = buildExpandInput('', '帮我写一个脚本')
  assert.equal(withoutContext, '<原文>\n帮我写一个脚本\n</原文>')
})

test('文本抽取:多文本块拼接,非文本块忽略', () => {
  assert.equal(extractText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(extractText(undefined), '')
})

test('模型解析:设置覆盖优先,其次活会话,再退到请求头事件', () => {
  const events = [
    { type: 'request/header', seq: 1, data: { header: { config: { provider: 'old', model: 'old-model' } } } },
    { type: 'request/header', seq: 2, data: { header: { config: { provider: 'latest', model: 'latest-model' } } } },
  ]
  const agents = new Map([['s1', { model: { current: () => ({ provider: 'live', model: 'live-model' }) } }]])
  assert.deepEqual(resolveExpandModel({
    settings: { expandProvider: 'custom', expandModel: 'custom-model' },
    agents, sessionId: 's1', events,
  }), { provider: 'custom', model: 'custom-model' })
  assert.deepEqual(resolveExpandModel({
    settings: { expandProvider: '', expandModel: '' },
    agents, sessionId: 's1', events,
  }), { provider: 'live', model: 'live-model' })
  assert.deepEqual(resolveExpandModel({
    settings: { expandProvider: '', expandModel: '' },
    agents: new Map(), sessionId: 's1', events,
  }), { provider: 'latest', model: 'latest-model' })
  assert.equal(resolveExpandModel({ agents: new Map(), sessionId: 's1', events: [] }), undefined)
})

test('模型描述:当前会话模型与扩写实际模型分开,历史回退不冒充当前模型', () => {
  const events = [
    { type: 'request/header', seq: 1, data: { header: { config: { provider: 'old', model: 'old-model' } } } },
    { type: 'request/header', seq: 2, data: { header: { config: { provider: 'latest', model: 'latest-model' } } } },
  ]
  const live = { provider: 'live', model: 'live-model' }
  const agents = new Map([['s1', { model: { current: () => live } }]])
  assert.deepEqual(describeExpandModel({
    settings: { expandProvider: '', expandModel: '' },
    agents, sessionId: 's1', events,
  }), { session: live, effective: live, source: 'session' })
  assert.deepEqual(describeExpandModel({
    settings: { expandProvider: 'custom', expandModel: 'custom-model' },
    agents, sessionId: 's1', events,
  }), { session: live, effective: { provider: 'custom', model: 'custom-model' }, source: 'override' })
  assert.deepEqual(describeExpandModel({
    settings: { expandProvider: 'custom', expandModel: 'custom-model' },
    agents: new Map(), sessionId: 's1', events: [],
  }), { session: null, effective: { provider: 'custom', model: 'custom-model' }, source: 'override' })
  assert.deepEqual(describeExpandModel({
    settings: { expandProvider: '', expandModel: '' },
    agents: new Map(), sessionId: 's1', events,
  }), { session: null, effective: { provider: 'latest', model: 'latest-model' }, source: 'history' })
  assert.deepEqual(describeExpandModel({
    settings: { expandProvider: '', expandModel: '' },
    agents: new Map(), sessionId: 's1', events: [],
  }), { session: null, effective: null, source: 'none' })
})

test('模型标识:提供方/模型名以单个斜杠拼接,模型名内斜杠原样保留', () => {
  assert.equal(formatModelRef({ provider: 'openai', model: 'gpt-4o' }), 'openai/gpt-4o')
  assert.equal(formatModelRef({ provider: 'openrouter', model: 'openai/gpt-4o' }), 'openrouter/openai/gpt-4o')
  assert.equal(formatModelRef({ provider: 'org', model: 'team/model/2024-08-06' }), 'org/team/model/2024-08-06')
  assert.equal(formatModelRef({ provider: 'openai', model: 'gpt-4o/' }), 'openai/gpt-4o/')
  assert.equal(formatModelRef({ provider: ' openai ', model: ' gpt-4o ' }), 'openai/gpt-4o')
  assert.equal(formatModelRef({ provider: 'openai', model: 'gpt-4o' }).includes(' / '), false, '标识内不得插入空格分隔符')
})

test('模型标识:不按斜杠猜测拆分,缺失任一侧时不展示残缺标识', () => {
  assert.equal(formatModelRef('openai/gpt-4o/2024-08-06'), '')
  assert.equal(formatModelRef({ provider: 'openai' }), '')
  assert.equal(formatModelRef({ model: 'openai/gpt-4o' }), '')
  assert.equal(formatModelRef({ provider: 'openai', model: '' }), '')
  assert.equal(formatModelRef({ provider: '', model: '' }), '')
  assert.equal(formatModelRef(null), '')
  assert.equal(formatModelRef(undefined), '')
})

test('扩写风格:简单保持原系统提示词,详细追加约束,旧档位与未知值回退简单', () => {
  assert.equal(normalizeExpandStyle('simple'), 'simple')
  assert.equal(normalizeExpandStyle('detailed'), 'detailed')
  assert.equal(normalizeExpandStyle('concise'), 'simple')
  assert.equal(normalizeExpandStyle('standard'), 'simple')
  assert.equal(normalizeExpandStyle('unknown'), 'simple')
  assert.equal(normalizeExpandStyle(undefined), 'simple')
  assert.equal(buildExpandSystemPrompt('基础提示词', 'simple'), '基础提示词')
  assert.equal(buildExpandSystemPrompt('基础提示词', 'unknown'), '基础提示词')
  const detailed = buildExpandSystemPrompt('基础提示词', 'detailed')
  assert.ok(detailed.startsWith('基础提示词\n\n'))
  assert.ok(detailed.includes('补充必要的背景'))
  assert.ok(detailed.includes('不得编造'))
})

function textChunks(text, index = 0) {
  return [
    { type: 'block-start', index, blockType: 'text' },
    { type: 'text-delta', index, text },
    { type: 'block-end', index, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

test('流式读取:增量回调文本,正常结束取最终文本,并忽略推理块', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '思考' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '思考' } },
    ...textChunks('最终文本', 1),
  ]
  const deltas = []
  assert.equal(await consumeExpandStream(chunks, (text) => deltas.push(text)), '最终文本')
  assert.deepEqual(deltas, ['最终文本'])
})

test('流式读取:截断、错误、无结束、空文本均失败', async () => {
  await assert.rejects(consumeExpandStream([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '写了一半' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '写了一半' } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]), /未正常完成/)
  await assert.rejects(consumeExpandStream([
    { type: 'finish', reason: { kind: 'error', failure: { message: '上游失败' } } },
  ]), /上游失败/)
  await assert.rejects(consumeExpandStream([
    { type: 'finish', reason: { kind: 'aborted', failure: { message: '已中止' } } },
  ]), /已中止/)
  await assert.rejects(consumeExpandStream([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '   ' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '   ' } },
  ]), /未正常结束/)
  await assert.rejects(consumeExpandStream([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]), /扩写结果为空/)
})

test('默认扩写提示词非空且只要求输出正文', () => {
  assert.equal(typeof DEFAULT_EXPAND_PROMPT, 'string')
  assert.ok(DEFAULT_EXPAND_PROMPT.length > 0)
  assert.ok(DEFAULT_EXPAND_PROMPT.includes('提示词'))
})

// 客户端控制器:从单文件 client.js 切片镜像后经 new Function 实例化
const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const CONTROLLER_START = CLIENT_SRC.indexOf('const EXPAND_REQUEST_TIMEOUT_MS = ')
const CONTROLLER_END = CLIENT_SRC.indexOf('function useExpandSnapshot(')
assert.ok(CONTROLLER_START >= 0 && CONTROLLER_END > CONTROLLER_START, 'client.js 扩写控制器切片定位失败')
const createMirrorController = new Function(
  'api', 'EXPAND_CONFIG_URL', 'EXPAND_URL', 'EXPAND_MODEL_URL', 'fetch',
  CLIENT_SRC.slice(CONTROLLER_START, CONTROLLER_END) + '; return createExpandController',
)
const MANAGER_START = CLIENT_SRC.indexOf('function createExpandManager(')
const MANAGER_END = CLIENT_SRC.indexOf('function useExpandSnapshot(')
assert.ok(MANAGER_START >= 0 && MANAGER_END > MANAGER_START, 'client.js 扩写管理器切片定位失败')
const createMirrorManagerRaw = new Function(
  'EXPAND_STATE_STORAGE_PREFIX', 'api', 'EXPAND_CONFIG_URL', 'EXPAND_AUTO_SEND_SHARED_KEY',
  CLIENT_SRC.slice(MANAGER_START, MANAGER_END) + '; return createExpandManager',
)
const createMirrorManager = (prefix, api, configUrl) =>
  createMirrorManagerRaw(prefix, api, configUrl, 'cxExpandAutoSendShared')
const SHORTCUT_START = CLIENT_SRC.indexOf('function isExpandShortcut(')
const SHORTCUT_END = CLIENT_SRC.indexOf('\n}', SHORTCUT_START)
assert.ok(SHORTCUT_START >= 0 && SHORTCUT_END > SHORTCUT_START, 'client.js 扩写快捷键切片定位失败')
const isExpandShortcut = new Function(CLIENT_SRC.slice(SHORTCUT_START, SHORTCUT_END + 2) + '; return isExpandShortcut')()
const SEND_SHORTCUT_START = CLIENT_SRC.indexOf('const EXPAND_SEND_SHORTCUT = ')
const SEND_SHORTCUT_FN_START = CLIENT_SRC.indexOf('function isExpandSendShortcut(')
const SEND_SHORTCUT_END = CLIENT_SRC.indexOf('\n}', SEND_SHORTCUT_FN_START)
assert.ok(SEND_SHORTCUT_START >= 0 && SEND_SHORTCUT_FN_START > SEND_SHORTCUT_START
  && SEND_SHORTCUT_END > SEND_SHORTCUT_FN_START, 'client.js 扩写发送快捷键切片定位失败')
const isExpandSendShortcut = new Function(
  CLIENT_SRC.slice(SEND_SHORTCUT_START, SEND_SHORTCUT_END + 2) + '; return isExpandSendShortcut',
)()
const MODEL_FORMAT_START = CLIENT_SRC.indexOf('function formatModelRef(')
const MODEL_FORMAT_END = CLIENT_SRC.indexOf('\n}', MODEL_FORMAT_START)
assert.ok(MODEL_FORMAT_START >= 0 && MODEL_FORMAT_END > MODEL_FORMAT_START, 'client.js 模型格式化函数切片定位失败')
const formatModelRef = new Function(CLIENT_SRC.slice(MODEL_FORMAT_START, MODEL_FORMAT_END + 2) + '; return formatModelRef')()

function errorResponse(message, status = 400) {
  return { ok: false, status, json: async () => ({ error: message }) }
}

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload }
}

function ndjsonResponse(parts) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return { ok: true, status: 200, body: stream }
}

function lineEvent(event) {
  return JSON.stringify(event) + '\n'
}

function makeModelFace() {
  const listeners = new Set()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    emit() {
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

const EXPAND_STYLE_STORAGE_KEY = 'cxExpandStyle'

function makeStyleStore(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) { values.set(key, String(value)) },
  }
}

function makeControllerHarness({
  fetchImpl, sessions, apiImpl, autoSendDelayMs, autoSendTickMs, styleStore, stateStore, loadModelCatalog,
  acquireInput, autoSendClaimImpl, autoSendCancelImpl, restoreDraftTimeoutMs,
} = {}) {
  const calls = []
  const requests = []
  const claimCalls = []
  const cancelCalls = []
  const writes = []
  const actions = []
  const inputActions = {
    setDraft: (text) => { writes.push(text); actions.push(['setDraft', text]) },
    submit: () => { actions.push(['submit']) },
  }
  const modelSelection = makeModelFace()
  const api = async (url, options) => {
    calls.push(url)
    if (typeof apiImpl === 'function') return apiImpl(url, options)
    if (url.startsWith('/api/context/expand-model')) {
      const ref = { provider: 'test-provider', model: 'test-model' }
      return { session: ref, effective: ref, source: 'session' }
    }
    return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
  }
  const defaultFetch = async (url, options) => {
    calls.push(url)
    const body = JSON.parse(options.body)
    if (body.original === '失败原文') return errorResponse('模型调用失败')
    if (body.original === '流错误') {
      return ndjsonResponse([
        lineEvent({ type: 'delta', text: '半截' }),
        lineEvent({ type: 'error', error: '上游中断' }),
      ])
    }
    return ndjsonResponse([
      lineEvent({ type: 'delta', text: '扩写' }),
      lineEvent({ type: 'delta', text: '结果' }),
      lineEvent({ type: 'done', text: '扩写结果' }),
    ])
  }
  const defaultSessions = {
    list: { getSnapshot: () => ({ byId: { s1: { displayTitle: '目标会话', origin: 'user' } } }) },
    binding: () => ({
      session: {
        getSnapshot: () => ({ subagent: null }),
        projections: { faceOf: (key) => (key === 'modelSelection' ? modelSelection : undefined) },
      },
    }),
  }
  const baseFetch = fetchImpl || defaultFetch
  const mirroredFetch = async (url, options) => {
    const body = options && typeof options.body === 'string' ? options.body : undefined
    requests.push({ url, body })
    if (url === '/api/context/expand-auto-send/claim') {
      calls.push(url)
      claimCalls.push(body ? JSON.parse(body) : {})
      return typeof autoSendClaimImpl === 'function'
        ? autoSendClaimImpl(url, options)
        : jsonResponse({ owner: 'client', state: 'client' })
    }
    if (url === '/api/context/expand-auto-send/cancel') {
      calls.push(url)
      cancelCalls.push(body ? JSON.parse(body) : {})
      return typeof autoSendCancelImpl === 'function'
        ? autoSendCancelImpl(url, options)
        : jsonResponse({ state: 'canceled' })
    }
    return baseFetch(url, options)
  }
  const controller = createMirrorController(
    api, '/api/context/expand-config', '/api/context/expand', '/api/context/expand-model',
    mirroredFetch,
  )({
    sessions: sessions || defaultSessions,
    requestTimeoutMs: 1000,
    modelUrl: '/api/context/expand-model',
    ...(autoSendDelayMs === undefined ? {} : { autoSendDelayMs }),
    ...(autoSendTickMs === undefined ? {} : { autoSendTickMs }),
    ...(restoreDraftTimeoutMs === undefined ? {} : { restoreDraftTimeoutMs }),
    ...(styleStore === undefined ? {} : { styleStore }),
    ...(stateStore === undefined ? {} : { stateStore }),
    ...(loadModelCatalog === undefined ? {} : { loadModelCatalog }),
    ...(acquireInput === undefined ? {} : { acquireInput }),
  })
  return {
    controller, inputActions, writes, actions, calls, requests, claimCalls, cancelCalls,
    sessions: defaultSessions, modelSelection,
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function expandToResult({
  fetchImpl,
  openOptions,
  autoSendDelayMs = AUTO_SEND_TEST_DELAY_MS,
  autoSendTickMs = AUTO_SEND_TEST_TICK_MS,
} = {}) {
  const harness = makeControllerHarness({ fetchImpl, autoSendDelayMs, autoSendTickMs })
  harness.controller.setConfig({ enabled: true })
  harness.controller.open('s1', {
    original: '原文', phase: 'plain', inputActions: harness.inputActions, ...openOptions,
  })
  harness.controller.expand()
  await waitFor(() => harness.controller.getSnapshot().phase === 'result')
  return harness
}

function makeLiveExpandHarness({ autoSendDelayMs, autoSendTickMs } = {}) {
  const harness = makeControllerHarness({ autoSendDelayMs, autoSendTickMs })
  const live = { draft: '原文', phase: 'plain' }
  const writes = []
  const actions = []
  let submitAttempts = 0
  const inputActions = {
    setDraft: (text) => {
      live.draft = text
      writes.push(text)
      actions.push(['setDraft', text])
    },
    submit: () => {
      submitAttempts += 1
      actions.push(['submit'])
      if (submitAttempts === 1) throw new Error('发送被拒绝')
    },
  }
  harness.controller.setConfig({ enabled: true })
  harness.controller.open('s1', {
    original: '原文', phase: 'plain', inputActions, readComposer: () => live,
  })
  return {
    controller: harness.controller,
    live,
    writes,
    actions,
    inputActions,
    getSubmitAttempts: () => submitAttempts,
  }
}

test('快捷键:Alt 加 :; 物理键命中,不区分 Shift,其他组合与输入法组合放行', () => {
  const press = (overrides) => ({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: ':', ...overrides })
  assert.equal(isExpandShortcut(press({ key: ':' })), true)
  assert.equal(isExpandShortcut(press({ key: ';' })), true)
  assert.equal(isExpandShortcut(press({ key: ':', shiftKey: true })), true)
  assert.equal(isExpandShortcut(press({ code: 'Semicolon', key: ';' })), true)
  assert.equal(isExpandShortcut(press({ code: 'Semicolon', key: ':' })), true)
  assert.equal(isExpandShortcut(press({ code: 'Semicolon', key: 'Process' })), true)
  assert.equal(isExpandShortcut(press({ code: 'Period', key: ';' })), false)
  assert.equal(isExpandShortcut(press({ altKey: false })), false)
  assert.equal(isExpandShortcut(press({ ctrlKey: true })), false)
  assert.equal(isExpandShortcut(press({ metaKey: true })), false)
  assert.equal(isExpandShortcut(press({ isComposing: true })), false)
  assert.equal(isExpandShortcut(press({ key: 'ArrowUp' })), false)
})

test('快捷键:Alt+Enter 只命中精确组合,其他 Enter 组合与输入法组合放行', () => {
  const press = (overrides) => ({
    altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: 'Enter', ...overrides,
  })
  assert.equal(isExpandSendShortcut(press({})), true)
  assert.equal(isExpandSendShortcut(press({ altKey: false })), false)
  assert.equal(isExpandSendShortcut(press({ ctrlKey: true })), false)
  assert.equal(isExpandSendShortcut(press({ metaKey: true })), false)
  assert.equal(isExpandSendShortcut(press({ shiftKey: true })), false)
  assert.equal(isExpandSendShortcut(press({ isComposing: true })), false)
  assert.equal(isExpandSendShortcut(press({ key: 'Escape' })), false)
  assert.equal(isExpandSendShortcut(null), false)
})

test('源码契约:扩写快捷键校验输入框焦点并挂文档捕获监听', () => {
  const start = CLIENT_SRC.indexOf('function ExpandButton(')
  const end = CLIENT_SRC.indexOf('function ExpandOverlay(')
  assert.ok(start >= 0 && end > start, 'client.js 扩写按钮切片定位失败')
  const body = CLIENT_SRC.slice(start, end)
  assert.ok(body.includes('isExpandShortcut(event)'))
  assert.ok(body.includes('const current = controller.getSnapshot()'))
  assert.ok(body.includes('current.open'))
  assert.ok(body.includes("typeof useInput === 'function'"))
  assert.ok(body.includes('controller.syncComposer('))
  assert.ok(body.includes('readComposer: () => composerRef.current'))
  assert.ok(body.includes('controller.focus()'))
  assert.ok(body.includes('isExpandFocusArea(active)'))
  assert.ok(body.includes('isComposerInputFocused(document.activeElement)'))
  assert.ok(body.includes("addEventListener('keydown', onKeyDown, true)"))
})

function controllableStream() {
  const encoder = new TextEncoder()
  let streamController
  const stream = new ReadableStream({
    start(controller) { streamController = controller },
  })
  return {
    response: { ok: true, status: 200, body: stream },
    pushRaw(text) { streamController.enqueue(encoder.encode(text)) },
    pushEvent(event) { streamController.enqueue(encoder.encode(lineEvent(event))) },
    close() { streamController.close() },
  }
}

test('控制器:打开时带入输入框草稿,流式完成后直接发送并关闭', async () => {
  const { controller, inputActions, writes, actions } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    assert.equal(controller.open('s1', { original: '输入框草稿', phase: 'plain', inputActions }), true)
    let snap = controller.getSnapshot()
    assert.equal(snap.original, '输入框草稿')
    assert.equal(snap.title, '目标会话')
    assert.equal(snap.phase, 'draft')
    assert.equal(snap.showResult, false)
    assert.equal(snap.focusReason, 'open')
    const openedFocusSeq = snap.focusSeq
    controller.expand()
    snap = controller.getSnapshot()
    assert.equal(snap.phase, 'expanding')
    assert.equal(snap.showResult, true)
    assert.equal(snap.focusTarget, 'result')
    assert.equal(snap.focusReason, 'start')
    assert.ok(snap.focusSeq > openedFocusSeq)
    await waitFor(() => controller.getSnapshot().phase === 'result')
    snap = controller.getSnapshot()
    assert.equal(snap.result, '扩写结果')
    assert.equal(snap.error, '')
    assert.equal(snap.resultStale, false)
    assert.equal(snap.focusReason, 'result')
    assert.equal(snap.autoSendRemainingMs, 10 * 1000)
    assert.equal(await controller.send(), true)
    assert.deepEqual(writes, ['扩写结果'])
    assert.deepEqual(actions, [['setDraft', '扩写结果'], ['submit']])
    assert.equal(controller.getSnapshot().open, false)
    assert.equal(controller.getSnapshot().phase, 'idle')
  } finally {
    controller.dispose()
  }
})

test('控制器:流式增量按行解析并实时更新,最终用 done 文本', async () => {
  const stream = controllableStream()
  const bodies = []
  const { controller, inputActions, writes } = makeControllerHarness({
    fetchImpl: async (url, options) => {
      if (url === '/api/context/expand') bodies.push(JSON.parse(options.body))
      return stream.response
    },
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    stream.pushRaw('{"type":"delta","text":"前')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(controller.getSnapshot().result, '')
    stream.pushRaw('半"}\n')
    await waitFor(() => controller.getSnapshot().result === '前半')
    assert.equal(controller.getSnapshot().phase, 'expanding')
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].sessionId, 's1')
    assert.equal(bodies[0].original, '原文')
    assert.equal(typeof bodies[0].jobId, 'string')
    assert.ok(bodies[0].jobId.length >= 8, '请求必须携带用于刷新后重连的任务 id')
    stream.pushEvent({ type: 'done', text: '最终文本' })
    stream.close()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    assert.equal(controller.getSnapshot().result, '最终文本')
    assert.equal(controller.getSnapshot().error, '')
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0, '成功完成后启动倒计时')
    assert.deepEqual(writes, [], '倒计时结束前不得提前发送')
    assert.equal(await controller.send(), true)
    assert.deepEqual(writes, ['最终文本'])
  } finally {
    controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:HTTP 与流内错误进入失败态,半截结果可编辑后发送', async () => {
  const { controller, inputActions, writes } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '失败原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.match(controller.getSnapshot().error, /模型调用失败/)
    assert.equal(controller.getSnapshot().result, '')
    assert.equal(controller.getSnapshot().open, true)
    assert.equal(await controller.send(), false)
    controller.close()

    controller.open('s1', { original: '流错误', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.equal(controller.getSnapshot().result, '半截')
    assert.match(controller.getSnapshot().error, /上游中断/)
    controller.editResult('手动修正')
    assert.equal(controller.getSnapshot().phase, 'result')
    assert.equal(controller.getSnapshot().resultStale, false)
    assert.equal(controller.send(), true)
    assert.deepEqual(writes, ['手动修正'])
  } finally {
    controller.dispose()
  }
})

test('控制器:流错误后修改原文保留半截结果并标记过期', async () => {
  const { controller, inputActions, writes } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '流错误', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.equal(controller.getSnapshot().result, '半截')
    controller.setOriginal('改过的原文')
    let snap = controller.getSnapshot()
    assert.equal(snap.phase, 'failed')
    assert.equal(snap.stopped, false)
    assert.equal(snap.result, '半截', '修改原文不得静默清空错误时保留的半截结果')
    assert.equal(snap.showResult, true)
    assert.equal(snap.resultStale, true)
    assert.equal(snap.error, '')
    assert.equal(await controller.send(), false)
    controller.editResult('手动修正')
    snap = controller.getSnapshot()
    assert.equal(snap.phase, 'result')
    assert.equal(snap.resultStale, false)
    assert.equal(controller.send(), true)
    assert.deepEqual(writes, ['手动修正'])
  } finally {
    controller.dispose()
  }
})

test('控制器:流未以 done 结束或行解析失败时保留半截并报错', async () => {
  const { controller, inputActions } = makeControllerHarness({
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body)
      if (body.original === '坏行') return ndjsonResponse(['not-json\n'])
      return ndjsonResponse([lineEvent({ type: 'delta', text: '半截' })])
    },
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.equal(controller.getSnapshot().result, '半截')
    assert.match(controller.getSnapshot().error, /未正常结束/)
    controller.close()

    controller.open('s1', { original: '坏行', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.equal(controller.getSnapshot().result, '')
    assert.match(controller.getSnapshot().error, /格式错误/)
  } finally {
    controller.dispose()
  }
})

test('控制器:输入框内容变化或输入框处理中时取消倒计时并拒绝发送,恢复一致后允许手动发送', async () => {
  const { controller, inputActions, writes } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.syncComposer('s1', { draft: '输入框改了', phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, true)
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0, '输入框变化后取消倒计时')
    assert.equal(controller.send(), false)
    controller.syncComposer('s1', { draft: '原文', phase: 'submitting' })
    assert.equal(controller.getSnapshot().composerChanged, false)
    assert.equal(controller.getSnapshot().composerPhase, 'submitting')
    assert.equal(controller.send(), false)
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0, '输入框处理中不得重新启动倒计时')
    controller.syncComposer('s1', { draft: '原文', phase: 'plain' })
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0, '恢复一致后倒计时不自动恢复')
    assert.equal(controller.send(), true)
    assert.deepEqual(writes, ['扩写结果'])
  } finally {
    controller.dispose()
  }
})

test('控制器:发送前重新读取输入框实时状态,拒绝竞态窗口写入', async () => {
  const { controller, inputActions, writes } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    const live = { draft: '原文', phase: 'plain' }
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions,
      readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    live.draft = '刚改的'
    assert.equal(controller.send(), false)
    assert.equal(controller.getSnapshot().composerChanged, true)
    live.draft = '原文'
    live.phase = 'submitting'
    assert.equal(controller.send(), false)
    assert.equal(controller.getSnapshot().composerPhase, 'submitting')
    live.phase = 'plain'
    assert.equal(controller.send(), true)
    assert.deepEqual(writes, ['扩写结果'])
  } finally {
    controller.dispose()
  }
})

test('控制器:原文修改后标记结果过期,重新生成使用新原文', async () => {
  const bodies = []
  const { controller, inputActions } = makeControllerHarness({
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body)
      bodies.push(body)
      const text = body.original === '改后的原文' ? '新结果' : '旧结果'
      return ndjsonResponse([
        lineEvent({ type: 'delta', text }),
        lineEvent({ type: 'done', text }),
      ])
    },
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    assert.equal(controller.getSnapshot().result, '旧结果')
    controller.setOriginal('改后的原文')
    assert.equal(controller.getSnapshot().resultStale, true)
    assert.equal(controller.getSnapshot().result, '旧结果')
    controller.expand()
    assert.equal(controller.getSnapshot().result, '')
    assert.equal(controller.getSnapshot().resultStale, false)
    await waitFor(() => controller.getSnapshot().phase === 'result')
    assert.equal(controller.getSnapshot().result, '新结果')
    assert.deepEqual(bodies.map((body) => body.original), ['原文', '改后的原文'])
  } finally {
    controller.dispose()
  }
})

test('控制器:关闭中止在途请求并丢弃迟到结果', async () => {
  const stream = controllableStream()
  let signal
  let cancelCalls = 0
  const { controller, inputActions, cancelCalls: hostCancelCalls } = makeControllerHarness({
    fetchImpl: async (url, options) => {
      if (url === '/api/context/expand-cancel') {
        cancelCalls += 1
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      signal = options.signal
      return stream.response
    },
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    assert.ok(signal)
    const jobId = controller.getSnapshot().jobId
    controller.close()
    assert.equal(signal.aborted, true)
    assert.equal(cancelCalls, 1, '关闭必须通知宿主中止任务')
    assert.deepEqual(hostCancelCalls, [{ jobId, sessionId: 's1' }], '关闭运行中任务也必须取消宿主兜底自动发送')
    assert.equal(controller.getSnapshot().phase, 'idle')
    stream.pushEvent({ type: 'done', text: '迟到结果' })
    stream.close()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(controller.getSnapshot().open, false)
    assert.equal(controller.getSnapshot().result, '')
    assert.equal(controller.getSnapshot().phase, 'idle')
  } finally {
    controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:打开拒绝无输入动作或提交能力、忙碌输入框与子会话,同会话再次打开只聚焦', () => {
  const { controller, inputActions } = makeControllerHarness()
  try {
    controller.open('s1', { original: 'x', phase: 'plain', inputActions })
    assert.equal(controller.getSnapshot().open, false, '未启用时不打开')
    controller.setConfig({ enabled: true })
    assert.equal(controller.open('s1', { original: 'x', phase: 'plain' }), false)
    assert.equal(controller.open('s1', { original: 'x', phase: 'submitting', inputActions }), false)
    assert.equal(controller.open('s1', { original: 'x', phase: 'plain', inputActions: {} }), false)
    assert.equal(controller.open('s1', {
      original: 'x', phase: 'plain', inputActions: { setDraft() {} },
    }), false, '缺少宿主提交能力时不打开')
    assert.equal(controller.open('s1', { original: '原文', phase: 'plain', inputActions }), true)
    const openedFocusSeq = controller.getSnapshot().focusSeq
    assert.equal(controller.open('s1', { original: '别的草稿', phase: 'plain', inputActions }), true)
    assert.equal(controller.getSnapshot().original, '原文')
    assert.ok(controller.getSnapshot().focusSeq > openedFocusSeq)
  } finally {
    controller.dispose()
  }

  const subagentSessions = {
    list: { getSnapshot: () => ({ byId: { sub: { displayTitle: '子会话', origin: 'subagent' } } }) },
    binding: () => undefined,
  }
  const subagentHarness = makeControllerHarness({ sessions: subagentSessions })
  try {
    subagentHarness.controller.setConfig({ enabled: true })
    assert.equal(subagentHarness.controller.open('sub', {
      original: 'x', phase: 'plain', inputActions: subagentHarness.inputActions,
    }), false)
  } finally {
    subagentHarness.controller.dispose()
  }
})

test('控制器:配置只拉取一次,关闭后重新打开仍保留配置', async () => {
  const { controller, inputActions, calls } = makeControllerHarness()
  try {
    controller.ensureConfig()
    controller.ensureConfig()
    await waitFor(() => controller.getSnapshot().enabled === true)
    assert.equal(controller.getSnapshot().buttonEnabled, true, '配置缺少图标开关时按默认显示')
    assert.equal(controller.getSnapshot().prompt, '自定义提示词', '配置读取必须同时加载扩写提示词')
    controller.open('s1', { original: 'x', phase: 'plain', inputActions })
    controller.close()
    controller.open('s1', { original: 'y', phase: 'plain', inputActions })
    assert.equal(controller.getSnapshot().open, true)
    assert.equal(calls.filter((url) => url === '/api/context/expand-config').length, 1)
  } finally {
    controller.dispose()
  }
})

test('控制器:读取关闭的图标开关,仍允许打开扩写', async () => {
  const { controller, inputActions } = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      return { enabled: true, buttonEnabled: false, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  try {
    controller.ensureConfig()
    await waitFor(() => controller.getSnapshot().enabled === true)
    assert.equal(controller.getSnapshot().buttonEnabled, false, '配置显式关闭图标开关必须保留')
    assert.equal(controller.open('s1', {
      original: '输入框草稿', phase: 'plain', inputActions,
    }), true, '关闭图标开关不得阻止 Alt+: 打开扩写')
  } finally {
    controller.dispose()
  }
})

test('控制器:配置读取加载扩写提示词,保存只提交 prompt 并同步回包', async () => {
  const savedBodies = []
  const { controller, inputActions, calls } = makeControllerHarness({
    apiImpl: async (url, options) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options && options.method === 'POST') {
        const body = JSON.parse(options.body)
        savedBodies.push(body)
        return {
          enabled: true, buttonEnabled: true, prompt: body.prompt + '(服务端归一)',
          provider: 'override-provider', model: 'override-model',
        }
      }
      return {
        enabled: true, buttonEnabled: true, prompt: '系统提示词',
        provider: 'override-provider', model: 'override-model',
      }
    },
  })
  try {
    controller.ensureConfig()
    await waitFor(() => controller.getSnapshot().enabled === true)
    assert.equal(controller.getSnapshot().prompt, '系统提示词')
    assert.equal(controller.open('s1', {
      original: '原文', phase: 'plain', inputActions,
    }), true)
    assert.equal(controller.setPrompt('新的提示词'), true)
    const result = await controller.savePrompt()
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(savedBodies, [{ prompt: '新的提示词' }], '保存提示词只提交 prompt')
    assert.equal(controller.getSnapshot().prompt, '新的提示词(服务端归一)', '保存成功后同步服务端回包')
    assert.equal(controller.getSnapshot().promptSaving, false)
    assert.equal(calls.filter((url) => url === '/api/context/expand-config').length, 2,
      '提示词读取与保存各一次,不额外拉取配置')
  } finally {
    controller.dispose()
  }
})

test('控制器:提示词保存失败保留草稿并恢复可保存', async () => {
  const { controller, inputActions } = makeControllerHarness({
    apiImpl: async (url, options) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options && options.method === 'POST') {
        throw new Error('写入失败')
      }
      return { enabled: true, buttonEnabled: true, prompt: '原提示词', provider: '', model: '' }
    },
  })
  try {
    controller.setConfig({ enabled: true, prompt: '原提示词' })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.setPrompt('修改后的提示词')
    const result = await controller.savePrompt()
    assert.deepEqual(result, { ok: false, error: '写入失败' })
    assert.equal(controller.getSnapshot().prompt, '修改后的提示词', '失败后保留草稿')
    assert.equal(controller.getSnapshot().promptSaving, false, '失败后恢复可保存')
    assert.equal(controller.setPrompt('再次修改'), true)
    assert.equal(controller.getSnapshot().prompt, '再次修改')
  } finally {
    controller.dispose()
  }
})

test('控制器:关闭重开保留未保存提示词草稿且不新增配置读取', async () => {
  const { controller, inputActions, calls } = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      return { enabled: true, buttonEnabled: true, prompt: '已保存提示词', provider: '', model: '' }
    },
  })
  try {
    controller.ensureConfig()
    await waitFor(() => controller.getSnapshot().enabled === true)
    assert.equal(controller.getSnapshot().prompt, '已保存提示词')
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    assert.equal(controller.setPrompt('未保存草稿'), true)
    controller.close()
    assert.equal(controller.getSnapshot().open, false)
    assert.equal(controller.open('s1', { original: '原文', phase: 'plain', inputActions }), true)
    assert.equal(controller.getSnapshot().prompt, '未保存草稿', '关闭重开必须保留未保存提示词草稿')
    assert.equal(calls.filter((url) => url === '/api/context/expand-config').length, 1,
      '关闭重开不得重新拉取扩写配置')
  } finally {
    controller.dispose()
  }
})

test('控制器:提示词保存中禁用编辑与重复保存,关闭与生成中拒绝保存', async () => {
  const gate = deferred()
  const postBodies = []
  let expandCalls = 0
  const { controller, inputActions } = makeControllerHarness({
    fetchImpl: (url, options) => {
      if (url !== '/api/context/expand') return new Promise(() => {})
      expandCalls += 1
      return new Promise((resolve, reject) => {
        const signal = options && options.signal
        if (signal && signal.aborted) {
          reject(new Error('已中止'))
          return
        }
        if (signal) signal.addEventListener('abort', () => reject(new Error('已中止')), { once: true })
      })
    },
    apiImpl: async (url, options) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options && options.method === 'POST') {
        postBodies.push(JSON.parse(options.body))
        return gate.promise
      }
      return { enabled: true, buttonEnabled: true, prompt: '原提示词', provider: '', model: '' }
    },
  })
  try {
    controller.setConfig({ enabled: true, buttonEnabled: true, prompt: '原提示词' })
    assert.equal(controller.setPrompt('关闭态草稿'), false, '关闭态不得编辑提示词')
    assert.equal(controller.cancelPrompt(), false, '关闭态不得取消提示词')
    assert.equal(controller.getSnapshot().prompt, '原提示词')
    assert.deepEqual(await controller.savePrompt(), { ok: false, error: '当前无法保存扩写提示词' },
      '关闭态不得保存提示词')
    assert.equal(controller.getSnapshot().promptSaving, false)
    assert.equal(postBodies.length, 0)

    assert.equal(controller.open('s1', { original: '原文', phase: 'plain', inputActions }), true)
    controller.expand()
    assert.equal(controller.getSnapshot().phase, 'expanding')
    assert.equal(controller.setPrompt('生成中草稿'), false, '生成中不得编辑提示词')
    assert.equal(controller.cancelPrompt(), false, '生成中不得取消提示词')
    assert.equal(controller.getSnapshot().prompt, '原提示词')
    assert.deepEqual(await controller.savePrompt(), { ok: false, error: '当前无法保存扩写提示词' },
      '生成中不得保存提示词')
    assert.equal(controller.getSnapshot().promptSaving, false)
    assert.equal(expandCalls, 1)
    controller.cancel()
    await waitFor(() => controller.getSnapshot().phase === 'failed')

    assert.equal(controller.setPrompt('保存中的提示词'), true)
    const saving = controller.savePrompt()
    assert.equal(controller.getSnapshot().promptSaving, true, '保存请求挂起时必须发布保存中状态')
    assert.equal(controller.setPrompt('保存中草稿'), false, '保存中不得编辑提示词')
    assert.equal(controller.cancelPrompt(), false, '保存中不得取消提示词')
    assert.equal(controller.getSnapshot().prompt, '保存中的提示词')
    assert.deepEqual(await controller.savePrompt(), { ok: false, error: '当前无法保存扩写提示词' },
      '保存中不得重复提交')
    assert.deepEqual(postBodies, [{ prompt: '保存中的提示词' }], '保存中不得发出第二个 POST')
    gate.resolve({ enabled: true, buttonEnabled: true, prompt: '保存中的提示词(服务端归一)' })
    assert.deepEqual(await saving, { ok: true })
    assert.equal(controller.getSnapshot().promptSaving, false)
    assert.equal(controller.getSnapshot().prompt, '保存中的提示词(服务端归一)')
    assert.equal(controller.setPrompt('保存后可编辑'), true)
    assert.equal(controller.cancelPrompt(), true, '保存完成后必须可取消回已保存值')
    assert.equal(controller.getSnapshot().prompt, '保存中的提示词(服务端归一)',
      '取消必须回到最近一次保存成功的提示词')
  } finally {
    gate.resolve({})
    controller.dispose()
  }
})

test('控制器:取消提示词恢复最近已保存值,保存失败后取消仍回到旧已保存值', async () => {
  let failSave = false
  const postBodies = []
  const { controller, inputActions, calls } = makeControllerHarness({
    apiImpl: async (url, options) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options && options.method === 'POST') {
        const body = JSON.parse(options.body)
        postBodies.push(body)
        if (failSave) throw new Error('写入失败')
        return {
          enabled: true, buttonEnabled: true, prompt: body.prompt + '(服务端归一)',
          provider: '', model: '',
        }
      }
      return { enabled: true, buttonEnabled: true, prompt: '初始提示词', provider: '', model: '' }
    },
  })
  try {
    controller.setConfig({ enabled: true, buttonEnabled: true, prompt: '初始提示词' })
    assert.equal(controller.getSnapshot().savedPrompt, '初始提示词')
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    assert.equal(controller.setPrompt('未保存草稿'), true)
    assert.equal(controller.cancelPrompt(), true)
    assert.equal(controller.getSnapshot().prompt, '初始提示词')
    assert.equal(postBodies.length, 0, '取消不得发起保存请求')

    assert.equal(controller.setPrompt('新的提示词'), true)
    assert.deepEqual(await controller.savePrompt(), { ok: true })
    assert.equal(controller.getSnapshot().prompt, '新的提示词(服务端归一)')
    assert.equal(controller.getSnapshot().savedPrompt, '新的提示词(服务端归一)')

    failSave = true
    assert.equal(controller.setPrompt('保存失败草稿'), true)
    assert.deepEqual(await controller.savePrompt(), { ok: false, error: '写入失败' })
    assert.equal(controller.getSnapshot().prompt, '保存失败草稿', '保存失败必须保留草稿')
    assert.equal(controller.cancelPrompt(), true)
    assert.equal(controller.getSnapshot().prompt, '新的提示词(服务端归一)',
      '保存失败后取消必须回到上一次成功保存值')
    assert.deepEqual(postBodies, [{ prompt: '新的提示词' }, { prompt: '保存失败草稿' }],
      '只有保存动作提交提示词')
    assert.equal(calls.filter((url) => url === '/api/context/expand-config').length, 2)
  } finally {
    controller.dispose()
  }
})

test('控制器:模型信息按会话拉取,模型切换投影触发刷新,关闭后停止订阅', async () => {
  let current = { provider: 'provider-a', model: 'model-a' }
  const harness = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) {
        return { session: current, effective: current, source: 'session' }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions, calls, modelSelection } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    assert.equal(controller.getSnapshot().model.status, 'loading')
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.deepEqual(controller.getSnapshot().model.session, current)
    assert.equal(controller.getSnapshot().model.source, 'session')

    current = { provider: 'provider-b', model: 'model-b' }
    modelSelection.emit()
    assert.equal(controller.getSnapshot().model.status, 'loading')
    assert.equal(controller.getSnapshot().model.session, null, '刷新期间不得保留旧模型')
    await waitFor(() => controller.getSnapshot().model.session?.model === 'model-b')

    const modelCalls = calls.filter((url) => url.startsWith('/api/context/expand-model')).length
    controller.close()
    modelSelection.emit()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(calls.filter((url) => url.startsWith('/api/context/expand-model')).length, modelCalls)
    assert.equal(controller.getSnapshot().model.status, 'unavailable')
    assert.equal(controller.getSnapshot().model.session, null)
  } finally {
    controller.dispose()
  }
})

test('控制器:模型信息读取失败时进入不可用占位,清除旧值', async () => {
  const harness = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) throw new Error('模型信息不可用')
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    await waitFor(() => harness.controller.getSnapshot().model.status === 'unavailable')
    assert.equal(harness.controller.getSnapshot().model.session, null)
    assert.equal(harness.controller.getSnapshot().model.effective, null)
    assert.equal(harness.controller.getSnapshot().model.source, 'none')
    assert.deepEqual(harness.controller.getSnapshot().modelChoice, { provider: '', model: '' },
      '模型信息失败后仍需留下可操作的选择值')
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:模型信息为 none 时仍可保存目录模型', async () => {
  let override = null
  const configPosts = []
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return override
          ? { session: null, effective: override, source: 'override' }
          : { session: null, effective: null, source: 'none' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        const body = JSON.parse(options.body)
        configPosts.push(body)
        override = body.provider !== '' && body.model !== ''
          ? { provider: body.provider, model: body.model }
          : null
        return { enabled: true, prompt: '自定义提示词', provider: body.provider, model: body.model }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'unavailable')
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' },
      '无会话模型且无覆盖时必须允许选择新的扩写模型')

    const saved = await controller.setModel('provider-b', 'model-b')
    assert.equal(saved, true)
    assert.deepEqual(configPosts, [{ provider: 'provider-b', model: 'model-b' }])
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    const snap = controller.getSnapshot()
    assert.deepEqual(snap.modelChoice, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(snap.model.effective, { provider: 'provider-b', model: 'model-b' })
  } finally {
    controller.dispose()
  }
})

test('控制器:模型信息读取失败后仍可选择并刷新为覆盖来源', async () => {
  let failInfo = true
  let override = null
  const configPosts = []
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        if (failInfo) throw new Error('模型信息读取失败')
        return override
          ? { session: null, effective: override, source: 'override' }
          : { session: null, effective: null, source: 'none' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        const body = JSON.parse(options.body)
        configPosts.push(body)
        override = body.provider !== '' && body.model !== ''
          ? { provider: body.provider, model: body.model }
          : null
        failInfo = false
        return { enabled: true, prompt: '自定义提示词', provider: body.provider, model: body.model }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'unavailable')
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' })

    const saved = await controller.setModel('provider-b', 'model-b')
    assert.equal(saved, true)
    assert.deepEqual(configPosts, [{ provider: 'provider-b', model: 'model-b' }])
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    const snap = controller.getSnapshot()
    assert.deepEqual(snap.modelChoice, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(snap.model.effective, { provider: 'provider-b', model: 'model-b' })
  } finally {
    controller.dispose()
  }
})

test('控制器:含斜杠模型与模型刷新不改变倒计时、发送与焦点请求', async () => {
  let current = { provider: 'openrouter', model: 'openai/gpt-4o/2024-08-06' }
  const harness = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) {
        return { session: current, effective: current, source: 'session' }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
    autoSendDelayMs: 5000,
    autoSendTickMs: 10,
  })
  const { controller, inputActions, actions, modelSelection } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.deepEqual(controller.getSnapshot().model.session, current)
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0)
    const focusSeq = controller.getSnapshot().focusSeq
    const remaining = controller.getSnapshot().autoSendRemainingMs
    current = { provider: 'provider-b', model: 'model-b/preview' }
    modelSelection.emit()
    await waitFor(() => controller.getSnapshot().model.session?.provider === 'provider-b')
    const snap = controller.getSnapshot()
    assert.equal(snap.focusSeq, focusSeq, '模型刷新不得改变焦点请求')
    assert.ok(snap.autoSendRemainingMs > 0 && snap.autoSendRemainingMs <= remaining, '模型刷新不得取消或重启倒计时')
    assert.deepEqual(actions, [], '模型刷新不得触发发送')
    assert.equal(snap.open, true)
  } finally {
    controller.dispose()
  }
})

test('控制器:打开时读取宿主模型目录并把已保存覆盖映射为选择值', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  const override = { provider: 'provider-a', model: 'model-a' }
  let catalogCalls = 0
  const harness = makeControllerHarness({
    apiImpl: async (url) => {
      if (url.startsWith('/api/context/expand-model')) {
        return { session: sessionModel, effective: override, source: 'override' }
      }
      return { enabled: true, prompt: '自定义提示词', provider: override.provider, model: override.model }
    },
    loadModelCatalog: async () => {
      catalogCalls += 1
      return {
        default: sessionModel,
        routableProviders: ['provider-a', 'provider-b'],
        groups: [
          {
            id: 'provider-a',
            name: 'Provider A',
            models: [
              { id: 'model-a', name: 'Model A', description: 'A' },
              { id: 'model-a2', name: 'Model A2' },
            ],
          },
          { id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] },
        ],
        failures: [],
      }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    assert.equal(controller.getSnapshot().modelCatalog.status, 'loading')
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    await waitFor(() => controller.getSnapshot().modelCatalog.status === 'ready')
    const snap = controller.getSnapshot()
    assert.equal(catalogCalls, 1)
    assert.deepEqual(snap.modelChoice, override)
    assert.deepEqual(snap.model.session, sessionModel)
    assert.equal(snap.model.source, 'override')
    assert.deepEqual(snap.modelCatalog.groups.map((group) => group.id), ['provider-a', 'provider-b'])
    assert.deepEqual(snap.modelCatalog.groups[0].models.map((model) => model.id), ['model-a', 'model-a2'])
    assert.equal(snap.modelCatalog.groups[0].models[0].name, 'Model A')
  } finally {
    controller.dispose()
  }
})

test('控制器:选择目录模型后经 expand-config 持久化并更新模型来源', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  let override = null
  const configPosts = []
  let expandCalls = 0
  const harness = makeControllerHarness({
    fetchImpl: async () => {
      expandCalls += 1
      throw new Error('切换模型不得触发生成')
    },
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return override
          ? { session: sessionModel, effective: override, source: 'override' }
          : { session: sessionModel, effective: sessionModel, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        const body = JSON.parse(options.body)
        configPosts.push(body)
        override = body.provider !== '' && body.model !== ''
          ? { provider: body.provider, model: body.model }
          : null
        return { enabled: true, prompt: '自定义提示词', provider: body.provider, model: body.model }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
    loadModelCatalog: async () => ({
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    }),
  })
  const { controller, inputActions, writes, actions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.equal(controller.getSnapshot().model.source, 'session')
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' })

    const saved = await controller.setModel('provider-b', 'model-b')
    assert.equal(saved, true)
    assert.deepEqual(configPosts, [{ provider: 'provider-b', model: 'model-b' }])
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    const snap = controller.getSnapshot()
    assert.deepEqual(snap.model.effective, { provider: 'provider-b', model: 'model-b' })
    assert.deepEqual(snap.modelChoice, { provider: 'provider-b', model: 'model-b' })
    assert.equal(snap.modelSaving, false)
    assert.equal(snap.phase, 'draft')
    assert.equal(snap.autoSendRemainingMs, 0)
    assert.equal(expandCalls, 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(actions, [])
  } finally {
    controller.dispose()
  }
})

test('控制器:清空扩写模型覆盖后回到跟随会话', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  let override = { provider: 'provider-a', model: 'model-a' }
  const configPosts = []
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return override
          ? { session: sessionModel, effective: override, source: 'override' }
          : { session: sessionModel, effective: sessionModel, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        const body = JSON.parse(options.body)
        configPosts.push(body)
        override = body.provider !== '' && body.model !== ''
          ? { provider: body.provider, model: body.model }
          : null
        return { enabled: true, prompt: '自定义提示词', provider: body.provider, model: body.model }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    const initialOverride = { provider: 'provider-a', model: 'model-a' }
    assert.deepEqual(controller.getSnapshot().modelChoice, initialOverride)

    const saved = await controller.setModel('', '')
    assert.equal(saved, true)
    assert.deepEqual(configPosts, [{ provider: '', model: '' }])
    await waitFor(() => controller.getSnapshot().model.source === 'session')
    const snap = controller.getSnapshot()
    assert.deepEqual(snap.model.effective, sessionModel)
    assert.deepEqual(snap.modelChoice, { provider: '', model: '' })
  } finally {
    controller.dispose()
  }
})

test('控制器:模型选择保存失败时回滚到原选择', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  const initialOverride = { provider: 'provider-a', model: 'model-a' }
  const configPosts = []
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return { session: sessionModel, effective: initialOverride, source: 'override' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        configPosts.push(JSON.parse(options.body))
        throw new Error('保存失败')
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    assert.deepEqual(controller.getSnapshot().modelChoice, initialOverride)

    const saved = await controller.setModel('provider-b', 'model-b')
    assert.equal(saved, false)
    assert.deepEqual(configPosts, [{ provider: 'provider-b', model: 'model-b' }])
    const snap = controller.getSnapshot()
    assert.deepEqual(snap.modelChoice, initialOverride)
    assert.equal(snap.modelSaving, false)
    assert.equal(snap.model.source, 'override')
  } finally {
    controller.dispose()
  }
})

test('控制器:保存进行中拒绝并发切换模型', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  const target = { provider: 'provider-b', model: 'model-b' }
  const gate = deferred()
  let override = null
  let posts = 0
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return override
          ? { session: sessionModel, effective: override, source: 'override' }
          : { session: sessionModel, effective: sessionModel, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        posts += 1
        const body = JSON.parse(options.body)
        await gate.promise
        override = body.provider !== '' && body.model !== ''
          ? { provider: body.provider, model: body.model }
          : null
        return { enabled: true, prompt: '自定义提示词', provider: body.provider, model: body.model }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')

    const pending = controller.setModel(target.provider, target.model)
    assert.equal(controller.getSnapshot().modelSaving, true)
    assert.deepEqual(controller.getSnapshot().modelChoice, target)
    const concurrent = await controller.setModel('provider-c', 'model-c')
    assert.equal(concurrent, false)
    assert.equal(posts, 1)

    gate.resolve()
    assert.equal(await pending, true)
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    const snap = controller.getSnapshot()
    assert.equal(snap.modelSaving, false)
    assert.deepEqual(snap.modelChoice, target)
  } finally {
    controller.dispose()
  }
})

test('控制器:不完整模型标识不发起保存', async () => {
  let posts = 0
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        const ref = { provider: 'test-provider', model: 'test-model' }
        return { session: ref, effective: ref, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        posts += 1
        return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    const follow = { provider: '', model: '' }
    assert.deepEqual(controller.getSnapshot().modelChoice, follow)

    assert.equal(await controller.setModel('provider-b', ''), false)
    assert.equal(posts, 0)
    assert.deepEqual(controller.getSnapshot().modelChoice, follow)
  } finally {
    controller.dispose()
  }
})

test('控制器:扩写生成中拒绝切换模型', async () => {
  const stream = controllableStream()
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  let posts = 0
  const harness = makeControllerHarness({
    fetchImpl: async () => stream.response,
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        return { session: sessionModel, effective: sessionModel, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        posts += 1
        return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    controller.expand()
    assert.equal(controller.getSnapshot().phase, 'expanding')

    assert.equal(await controller.setModel('provider-b', 'model-b'), false)
    assert.equal(posts, 0)
    assert.equal(controller.getSnapshot().modelSaving, false)
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' })
    stream.close()
  } finally {
    controller.dispose()
  }
})

test('控制器:宿主无模型目录服务时打开与扩写仍可用', async () => {
  const harness = makeControllerHarness()
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.equal(controller.getSnapshot().modelCatalog.status, 'unavailable')
    assert.deepEqual(controller.getSnapshot().modelCatalog.groups, [])
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' })

    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    assert.equal(controller.getSnapshot().result, '扩写结果')
  } finally {
    controller.dispose()
  }
})

test('控制器:模型目录加载器返回空时降级为不可用', async () => {
  const harness = makeControllerHarness({
    loadModelCatalog: () => null,
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    await waitFor(() => controller.getSnapshot().modelCatalog.status === 'unavailable')
    const snap = controller.getSnapshot()
    assert.equal(snap.open, true)
    assert.deepEqual(snap.modelCatalog.groups, [])
    assert.deepEqual(snap.modelChoice, { provider: '', model: '' })
  } finally {
    controller.dispose()
  }
})

test('控制器:模型目录加载失败时进入错误态且不阻塞打开', async () => {
  const harness = makeControllerHarness({
    loadModelCatalog: async () => { throw new Error('目录读取失败') },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    await waitFor(() => controller.getSnapshot().modelCatalog.status === 'error')
    const snap = controller.getSnapshot()
    assert.equal(snap.open, true)
    assert.equal(snap.modelCatalog.error, '目录读取失败')
    assert.deepEqual(snap.modelCatalog.groups, [])
    assert.deepEqual(snap.modelChoice, { provider: '', model: '' })
  } finally {
    controller.dispose()
  }
})

test('控制器:关闭后忽略迟到的模型目录响应', async () => {
  const gate = deferred()
  const harness = makeControllerHarness({
    loadModelCatalog: () => gate.promise,
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.equal(controller.getSnapshot().modelCatalog.status, 'loading')
    controller.close()
    gate.resolve({
      groups: [{ id: 'provider-b', name: 'Provider B', models: [{ id: 'model-b', name: 'Model B' }] }],
    })
    await new Promise((resolve) => setImmediate(resolve))
    const snap = controller.getSnapshot()
    assert.equal(snap.open, false)
    assert.notEqual(snap.modelCatalog.status, 'ready')
    assert.deepEqual(snap.modelCatalog.groups, [])
  } finally {
    controller.dispose()
  }
})

test('控制器:重开会话后忽略旧会话保存失败的回滚', async () => {
  const sessionModel = { provider: 'session-provider', model: 'session-model' }
  const initialOverride = { provider: 'provider-a', model: 'model-a' }
  const gate = deferred()
  const harness = makeControllerHarness({
    apiImpl: async (url, options = {}) => {
      if (url.startsWith('/api/context/expand-model')) {
        const requestedSession = new URL(url, 'http://localhost').searchParams.get('sessionId')
        return requestedSession === 's1'
          ? { session: sessionModel, effective: initialOverride, source: 'override' }
          : { session: sessionModel, effective: sessionModel, source: 'session' }
      }
      if (url === '/api/context/expand-config' && options.method === 'POST') {
        await gate.promise
        throw new Error('保存失败')
      }
      return { enabled: true, prompt: '自定义提示词', provider: '', model: '' }
    },
  })
  const { controller, inputActions } = harness
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.source === 'override')
    assert.deepEqual(controller.getSnapshot().modelChoice, initialOverride)

    const pending = controller.setModel('provider-b', 'model-b')
    controller.close()
    controller.open('s2', { original: '原文', phase: 'plain', inputActions })
    await waitFor(() => controller.getSnapshot().model.status === 'ready')
    assert.deepEqual(controller.getSnapshot().modelChoice, { provider: '', model: '' })

    gate.reject(new Error('保存失败'))
    assert.equal(await pending, false)
    await new Promise((resolve) => setImmediate(resolve))
    const snap = controller.getSnapshot()
    assert.equal(snap.sessionId, 's2')
    assert.deepEqual(snap.modelChoice, { provider: '', model: '' })
    assert.equal(snap.modelSaving, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:停止生成保留半截结果,修改原文不清空结果,编辑结果后才允许发送', async () => {
  const stream = controllableStream()
  const { controller, inputActions, writes, actions } = makeControllerHarness({
    fetchImpl: async () => stream.response,
    autoSendDelayMs: AUTO_SEND_TEST_DELAY_MS,
    autoSendTickMs: AUTO_SEND_TEST_TICK_MS,
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    stream.pushEvent({ type: 'delta', text: '半截' })
    await waitFor(() => controller.getSnapshot().result === '半截')
    const focusSeq = controller.getSnapshot().focusSeq
    assert.equal(controller.cancel(), true)
    let snap = controller.getSnapshot()
    assert.equal(snap.phase, 'failed')
    assert.equal(snap.stopped, true)
    assert.equal(snap.result, '半截')
    assert.equal(snap.error, '')
    assert.equal(snap.open, true)
    assert.equal(snap.autoSendRemainingMs, 0)
    assert.equal(snap.focusSeq, focusSeq, '停止生成不主动抢焦点')
    assert.equal(controller.send(), false)
    assert.deepEqual(writes, [])
    stream.pushEvent({ type: 'done', text: '迟到结果' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(controller.getSnapshot().result, '半截')
    assert.equal(controller.getSnapshot().phase, 'failed')
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(actions, [])
    assert.deepEqual(writes, [], '停止生成后等待超过倒计时长度也不得自动提交')
    controller.setOriginal('改过的原文')
    snap = controller.getSnapshot()
    assert.equal(snap.phase, 'failed')
    assert.equal(snap.stopped, true)
    assert.equal(snap.result, '半截', '修改原文不得静默清空停止时保留的结果')
    assert.equal(snap.showResult, true)
    assert.equal(snap.resultStale, true)
    assert.equal(snap.error, '')
    assert.equal(controller.send(), false, '停止态结果未编辑时不得发送')
    controller.editResult('整理后的结果')
    snap = controller.getSnapshot()
    assert.equal(snap.stopped, false)
    assert.equal(snap.phase, 'result')
    assert.equal(controller.send(), true)
    assert.deepEqual(writes, ['整理后的结果'])
  } finally {
    controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:停止且尚无结果时修改原文回到草稿', async () => {
  const stream = controllableStream()
  const { controller, inputActions } = makeControllerHarness({
    fetchImpl: async () => stream.response,
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    assert.equal(controller.cancel(), true)
    assert.equal(controller.getSnapshot().result, '')
    controller.setOriginal('新原文')
    const snap = controller.getSnapshot()
    assert.equal(snap.phase, 'draft')
    assert.equal(snap.stopped, false)
    assert.equal(snap.showResult, false)
    assert.equal(snap.result, '')
    assert.equal(snap.resultStale, false)
  } finally {
    controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:生成风格随请求发送,简单不改变既有请求体,生成中忽略切换', async () => {
  const stream = controllableStream()
  const bodies = []
  const { controller, inputActions } = makeControllerHarness({
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body))
      return stream.response
    },
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    assert.equal(controller.getSnapshot().style, 'simple')
    controller.setStyle('detailed')
    assert.equal(controller.getSnapshot().style, 'detailed')
    controller.expand()
    await waitFor(() => bodies.length === 1)
    assert.equal(bodies[0].style, 'detailed')
    controller.setStyle('simple')
    assert.equal(controller.getSnapshot().style, 'detailed', '生成中不得改变在途请求风格')
    controller.close()

    const second = controllableStream()
    const secondBodies = []
    const secondHarness = makeControllerHarness({
      fetchImpl: async (url, options) => {
        secondBodies.push(JSON.parse(options.body))
        return second.response
      },
    })
    try {
      secondHarness.controller.setConfig({ enabled: true })
      secondHarness.controller.open('s1', {
        original: '原文', phase: 'plain', inputActions: secondHarness.inputActions,
      })
      secondHarness.controller.expand()
      await waitFor(() => secondBodies.length === 1)
      assert.equal(secondBodies[0].style, undefined, '简单风格保持旧请求体')
    } finally {
      secondHarness.controller.dispose()
      try { second.close() } catch { /* 已关闭 */ }
    }
  } finally {
    controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:扩写风格写入本地存储,关闭重开及重建后恢复,详细随请求发送', async () => {
  const store = makeStyleStore()
  const stream = controllableStream()
  const bodies = []
  const harness = makeControllerHarness({
    styleStore: store,
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body))
      return stream.response
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    assert.equal(harness.controller.getSnapshot().style, 'simple')
    harness.controller.setStyle('detailed')
    assert.equal(harness.controller.getSnapshot().style, 'detailed')
    assert.equal(store.getItem(EXPAND_STYLE_STORAGE_KEY), 'detailed')
    harness.controller.close()
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    assert.equal(harness.controller.getSnapshot().style, 'detailed', '关闭重开后保留上次选择')
    harness.controller.expand()
    await waitFor(() => bodies.length === 1)
    assert.equal(bodies[0].style, 'detailed', '恢复的详细档随生成请求发送')
  } finally {
    harness.controller.dispose()
    try { stream.close() } catch { /* 已关闭 */ }
  }

  const secondStream = controllableStream()
  const secondBodies = []
  const secondHarness = makeControllerHarness({
    styleStore: store,
    fetchImpl: async (url, options) => {
      secondBodies.push(JSON.parse(options.body))
      return secondStream.response
    },
  })
  try {
    assert.equal(secondHarness.controller.getSnapshot().style, 'detailed', '重建控制器后恢复上次选择')
    secondHarness.controller.setConfig({ enabled: true })
    secondHarness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: secondHarness.inputActions,
    })
    secondHarness.controller.setStyle('simple')
    assert.equal(secondHarness.controller.getSnapshot().style, 'simple')
    assert.equal(store.getItem(EXPAND_STYLE_STORAGE_KEY), 'simple')
    secondHarness.controller.expand()
    await waitFor(() => secondBodies.length === 1)
    assert.equal(secondBodies[0].style, undefined, '简单档沿用默认请求体')
  } finally {
    secondHarness.controller.dispose()
    try { secondStream.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:旧档位与无效存储值自动回退简单并写回,已移除档位不能写入', async () => {
  for (const legacy of ['concise', 'standard', 'unknown', '']) {
    const store = makeStyleStore({ [EXPAND_STYLE_STORAGE_KEY]: legacy })
    const harness = makeControllerHarness({ styleStore: store })
    try {
      assert.equal(harness.controller.getSnapshot().style, 'simple', `旧值 ${legacy} 必须回退默认`)
      assert.equal(store.getItem(EXPAND_STYLE_STORAGE_KEY), 'simple', `旧值 ${legacy} 必须写回默认`)
    } finally {
      harness.controller.dispose()
    }
  }

  const detailedStore = makeStyleStore({ [EXPAND_STYLE_STORAGE_KEY]: 'detailed' })
  const detailedHarness = makeControllerHarness({ styleStore: detailedStore })
  try {
    assert.equal(detailedHarness.controller.getSnapshot().style, 'detailed')
    assert.equal(detailedStore.getItem(EXPAND_STYLE_STORAGE_KEY), 'detailed')
    detailedHarness.controller.setConfig({ enabled: true })
    detailedHarness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: detailedHarness.inputActions,
    })
    detailedHarness.controller.setStyle('concise')
    assert.equal(detailedHarness.controller.getSnapshot().style, 'simple')
    assert.equal(detailedStore.getItem(EXPAND_STYLE_STORAGE_KEY), 'simple')
  } finally {
    detailedHarness.controller.dispose()
  }
})

test('控制器:风格存储读写异常不阻断打开、切换与扩写', async () => {
  const writeAttempts = []
  const store = {
    getItem() { return 'concise' },
    setItem(key, value) {
      writeAttempts.push([key, value])
      throw new Error('存储空间不可用')
    },
  }
  const harness = makeControllerHarness({ styleStore: store })
  try {
    assert.equal(harness.controller.getSnapshot().style, 'simple')
    assert.deepEqual(writeAttempts, [[EXPAND_STYLE_STORAGE_KEY, 'simple']], '旧值回写失败不得抛出')
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.setStyle('detailed')
    assert.equal(harness.controller.getSnapshot().style, 'detailed')
    harness.controller.setStyle('simple')
    assert.equal(harness.controller.getSnapshot().style, 'simple')
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    assert.equal(harness.controller.getSnapshot().phase, 'result')
  } finally {
    harness.controller.dispose()
  }

  const unreadable = makeControllerHarness({
    styleStore: {
      getItem() { throw new Error('存储读取失败') },
      setItem() { throw new Error('存储写入失败') },
    },
  })
  try {
    assert.equal(unreadable.controller.getSnapshot().style, 'simple')
    unreadable.controller.setConfig({ enabled: true })
    unreadable.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: unreadable.inputActions,
    })
    unreadable.controller.setStyle('detailed')
    assert.equal(unreadable.controller.getSnapshot().style, 'detailed')
  } finally {
    unreadable.controller.dispose()
  }
})

test('控制器:写入输入框异常时不提交并保留悬浮窗', async () => {
  const { controller, inputActions, writes, actions } = makeControllerHarness()
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    inputActions.setDraft = () => { throw new Error('写入失败') }
    assert.equal(await controller.send(), false)
    assert.equal(controller.getSnapshot().open, true)
    assert.match(controller.getSnapshot().error, /写入输入框异常/)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    controller.dispose()
  }
})

test('控制器:发送调用同步抛错时保留悬浮窗并可重试发送', async () => {
  const { controller, inputActions, writes } = makeControllerHarness()
  let submitAttempts = 0
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    inputActions.submit = () => {
      submitAttempts += 1
      throw new Error('发送被拒绝')
    }
    assert.equal(await controller.send(), false)
    assert.equal(submitAttempts, 1)
    assert.equal(controller.getSnapshot().open, true)
    assert.match(controller.getSnapshot().error, /发送调用异常/)
    assert.match(controller.getSnapshot().error, /可重试发送/)
    assert.doesNotMatch(controller.getSnapshot().error, /结果已写入输入框/)
    assert.deepEqual(writes, ['扩写结果'])
  } finally {
    controller.dispose()
  }
})

test('控制器:提交同步失败后结果写入不算外部改稿,可重试发送', async () => {
  const { controller, live, writes, actions, getSubmitAttempts } = makeLiveExpandHarness()
  try {
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    assert.equal(controller.send(), false)
    assert.equal(getSubmitAttempts(), 1)
    assert.equal(live.draft, '扩写结果')
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '结果写入输入框不得被误判为外部改稿')
    assert.equal(controller.send(), true, '宿主可发送时必须可以重试')
    assert.equal(getSubmitAttempts(), 2)
    assert.equal(controller.getSnapshot().open, false)
    assert.deepEqual(writes, ['扩写结果', '扩写结果'])
    assert.deepEqual(actions, [
      ['setDraft', '扩写结果'], ['submit'], ['setDraft', '扩写结果'], ['submit'],
    ])
  } finally {
    controller.dispose()
  }
})

test('控制器:宿主未接受写入导致提交失败时不把发送锁死,恢复后可重试', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '原文', phase: 'plain' }
  let acceptWrite = false
  let writeCalls = 0
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    writeCalls += 1
    if (!acceptWrite) return
    live.draft = text
  }
  inputActions.submit = () => {
    submitCalls += 1
    if (submitCalls === 1) throw new Error('发送被拒绝')
  }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    assert.equal(controller.send(), false)
    assert.equal(live.draft, '原文', '本次宿主未接受写稿')
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '未落盘的写入不得被当成外部改稿')
    acceptWrite = true
    assert.equal(controller.send(), true, '宿主恢复写稿能力后发送按钮必须能重试')
    assert.equal(writeCalls, 2)
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:未回显失败后外部编辑再改回原稿,发送保护解除且可重试', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '原文', phase: 'plain' }
  let acceptWrite = false
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    if (acceptWrite) live.draft = text
  }
  inputActions.submit = () => {
    submitCalls += 1
    if (submitCalls === 1) throw new Error('发送被拒绝')
  }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    assert.equal(controller.send(), false)
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    live.draft = '用户改'
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, true, '外部编辑必须拦截发送')
    assert.equal(controller.send(), false)
    assert.equal(submitCalls, 1, '外部编辑期间不得提交')
    live.draft = '原文'
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '改回打开时基线后应解除拦截')
    acceptWrite = true
    assert.equal(controller.send(), true, '恢复基线后必须可重试发送')
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:未回显失败后外部编辑,迟到的规范化回显仍对齐自身写入', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '原文', phase: 'plain' }
  let acceptWrite = false
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    if (acceptWrite) live.draft = text.replace(/\uFFFC/gu, '')
  }
  inputActions.submit = () => {
    submitCalls += 1
    if (submitCalls === 1) throw new Error('发送被拒绝')
  }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    controller.editResult('完整结果\uFFFC')
    assert.equal(controller.send(), false)
    live.draft = '用户改'
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, true)
    live.draft = '完整结果'
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '迟到回显仍是自身写入')
    acceptWrite = true
    assert.equal(controller.send(), true)
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:空输入框生成结果后写入被忽略,失败恢复仍可重试', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '', phase: 'plain' }
  let acceptWrite = false
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    if (acceptWrite) live.draft = text
  }
  inputActions.submit = () => {
    submitCalls += 1
    if (submitCalls === 1) throw new Error('发送被拒绝')
  }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.editResult('完整结果')
    assert.equal(controller.send(), false)
    assert.equal(live.draft, '', '本次宿主未接受写稿')
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false)
    acceptWrite = true
    assert.equal(controller.send(), true)
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:宿主规范化写入文本后提交失败不误判为外部改稿,仍可重试', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '原文', phase: 'plain' }
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    live.draft = text.replace(/\uFFFC/gu, '')
  }
  inputActions.submit = () => {
    submitCalls += 1
    if (submitCalls === 1) throw new Error('发送被拒绝')
  }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    controller.editResult('完整结果\uFFFC')
    assert.equal(controller.send(), false)
    assert.equal(live.draft, '完整结果', '宿主落盘时清洗了占位字符')
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '规范化后的写入仍是自身写入')
    assert.equal(controller.send(), true, '规范化写稿后必须能重试发送')
    assert.equal(submitCalls, 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:宿主写入后发现抛错时以实际草稿对齐并可重试', async () => {
  const { controller, inputActions } = makeControllerHarness()
  const live = { draft: '原文', phase: 'plain' }
  let submitCalls = 0
  inputActions.setDraft = (text) => {
    live.draft = text
    throw new Error('保存草稿失败')
  }
  inputActions.submit = () => { submitCalls += 1 }
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', {
      original: '原文', phase: 'plain', inputActions, readComposer: () => live,
    })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    assert.equal(controller.send(), false)
    assert.equal(live.draft, '扩写结果', '宿主写入已生效但随后抛错')
    assert.equal(submitCalls, 0, '写入抛错后不得提交')
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false, '已落盘的实际草稿不得误判为外部改稿')
    inputActions.setDraft = (text) => { live.draft = text }
    assert.equal(controller.send(), true, '恢复写入能力后必须能重试发送')
    assert.equal(submitCalls, 1)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:发送失败后可重试,但外部修改输入框仍拦截发送', async () => {
  const { controller, live, getSubmitAttempts } = makeLiveExpandHarness()
  try {
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'result')
    controller.cancelAutoSend()
    assert.equal(controller.send(), false)
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().composerChanged, false)
    live.draft = '用户继续编辑'
    assert.equal(controller.send(), false)
    assert.equal(controller.getSnapshot().composerChanged, true, '外部改稿必须恢复发送保护')
    assert.equal(getSubmitAttempts(), 1)
  } finally {
    controller.dispose()
  }
})

test('控制器:成功生成后倒计时到期先写入再提交并关闭', async () => {
  const { controller, writes, actions } = await expandToResult()
  try {
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0, '成功后启动倒计时')
    assert.deepEqual(writes, [])
    await waitFor(() => writes.length === 1)
    assert.deepEqual(actions, [['setDraft', '扩写结果'], ['submit']])
    assert.equal(controller.getSnapshot().open, false)
    assert.equal(controller.getSnapshot().phase, 'idle')
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    assert.equal(controller.getSnapshot().focusReason, 'sent')
    assert.equal(controller.getSnapshot().focusTarget, 'composer')
  } finally {
    controller.dispose()
  }
})

test('控制器:自动发送时发送调用同步抛错保留悬浮窗且不重试', async () => {
  const { controller, inputActions, actions, writes } = await expandToResult()
  let submitAttempts = 0
  try {
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0, '成功后启动倒计时')
    inputActions.submit = () => {
      submitAttempts += 1
      throw new Error('发送被拒绝')
    }
    await waitFor(() => submitAttempts === 1)
    const snap = controller.getSnapshot()
    assert.equal(snap.open, true)
    assert.equal(snap.phase, 'result')
    assert.match(snap.error, /发送调用异常/)
    assert.match(snap.error, /可重试发送/)
    assert.equal(snap.autoSendRemainingMs, 0)
    assert.deepEqual(actions, [['setDraft', '扩写结果']])
    assert.deepEqual(writes, ['扩写结果'])
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.equal(submitAttempts, 1)
    assert.equal(controller.getSnapshot().open, true)
  } finally {
    controller.dispose()
  }
})

test('控制器:自动发送失败后不自动重试,结果写入不算外部改稿且可手动重试', async () => {
  const { controller, live, getSubmitAttempts } = makeLiveExpandHarness({
    autoSendDelayMs: AUTO_SEND_TEST_DELAY_MS,
    autoSendTickMs: AUTO_SEND_TEST_TICK_MS,
  })
  try {
    controller.expand()
    await waitFor(() => getSubmitAttempts() === 1)
    controller.syncComposer('s1', { draft: live.draft, phase: 'plain' })
    assert.equal(controller.getSnapshot().open, true)
    assert.equal(controller.getSnapshot().composerChanged, false, '自动发送写入结果不得被误判为外部改稿')
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.equal(getSubmitAttempts(), 1, '自动发送失败后不得自动重试')
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    assert.equal(controller.send(), true, '自动发送失败后必须允许手动重试')
    assert.equal(getSubmitAttempts(), 2)
    assert.equal(controller.getSnapshot().open, false)
  } finally {
    controller.dispose()
  }
})

test('控制器:倒计时期间点修改取消自动发送并聚焦结果', async () => {
  const { controller, writes, actions } = await expandToResult()
  try {
    const before = controller.getSnapshot()
    assert.ok(before.autoSendRemainingMs > 0)
    assert.equal(controller.cancelAutoSend(), true)
    const snap = controller.getSnapshot()
    assert.equal(snap.autoSendRemainingMs, 0)
    assert.equal(snap.focusTarget, 'result')
    assert.equal(snap.focusReason, 'manual')
    assert.ok(snap.focusSeq > before.focusSeq)
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
    assert.equal(controller.send(), true)
    assert.deepEqual(actions, [['setDraft', '扩写结果'], ['submit']])
  } finally {
    controller.dispose()
  }
})

test('控制器:倒计时逐次读取输入框实时状态,草稿变化时取消且不发送', async () => {
  const live = { draft: '原文', phase: 'plain' }
  const { controller, writes, actions } = await expandToResult({
    openOptions: { readComposer: () => live },
  })
  try {
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0)
    live.draft = '实时改动'
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.equal(controller.getSnapshot().composerChanged, true)
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    controller.dispose()
  }
})

test('控制器:倒计时期间编辑结果会取消自动发送', async () => {
  const { controller, writes, actions } = await expandToResult()
  try {
    controller.editResult('手动修正')
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    controller.dispose()
  }
})

test('控制器:倒计时期间修改原文取消自动发送并保留过期结果,仍可手动发送', async () => {
  const { controller, writes, actions } = await expandToResult()
  try {
    controller.setOriginal('改过的原文')
    assert.equal(controller.getSnapshot().resultStale, true)
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
    assert.equal(controller.send(), true)
    assert.deepEqual(actions, [['setDraft', '扩写结果'], ['submit']])
  } finally {
    controller.dispose()
  }
})

test('控制器:失败结果不启动倒计时', async () => {
  const { controller, inputActions, writes, actions } = makeControllerHarness({
    autoSendDelayMs: AUTO_SEND_TEST_DELAY_MS,
    autoSendTickMs: AUTO_SEND_TEST_TICK_MS,
  })
  try {
    controller.setConfig({ enabled: true })
    controller.open('s1', { original: '失败原文', phase: 'plain', inputActions })
    controller.expand()
    await waitFor(() => controller.getSnapshot().phase === 'failed')
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    controller.dispose()
  }
})

test('控制器:关闭悬浮窗会清除倒计时', async () => {
  const { controller, writes, actions } = await expandToResult()
  try {
    controller.close()
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    controller.dispose()
  }
})

test('控制器:倒计时期间重新生成取消旧倒计时', async () => {
  const second = controllableStream()
  let requests = 0
  const { controller, writes, actions } = await expandToResult({
    fetchImpl: async () => {
      requests += 1
      if (requests === 1) {
        return ndjsonResponse([
          lineEvent({ type: 'delta', text: '首轮' }),
          lineEvent({ type: 'done', text: '首轮结果' }),
        ])
      }
      return second.response
    },
  })
  try {
    assert.ok(controller.getSnapshot().autoSendRemainingMs > 0)
    controller.expand()
    assert.equal(requests, 2)
    assert.equal(controller.getSnapshot().autoSendRemainingMs, 0)
    await sleep(AUTO_SEND_TEST_WAIT_MS)
    assert.deepEqual(writes, [])
    assert.equal(actions.some(([kind]) => kind === 'submit'), false)
    controller.cancel()
    try { second.close() } catch { /* 已关闭 */ }
    await sleep(20)
  } finally {
    controller.dispose()
    try { second.close() } catch { /* 已关闭 */ }
  }
})

test('控制器:dispose 清除倒计时', async () => {
  const { controller, writes, actions } = await expandToResult()
  controller.dispose()
  await sleep(AUTO_SEND_TEST_WAIT_MS)
  assert.deepEqual(writes, [])
  assert.equal(actions.some(([kind]) => kind === 'submit'), false)
})

test('源码契约:悬浮窗支持 Esc 关闭、流式渲染、直接发送与倒计时取消', () => {
  const start = CLIENT_SRC.indexOf('function ExpandOverlay(')
  const end = CLIENT_SRC.indexOf('// 启停开关行工厂')
  assert.ok(start >= 0 && end > start, 'client.js 扩写悬浮窗切片定位失败')
  const body = CLIENT_SRC.slice(start, end)
  assert.ok(body.includes("event.key !== 'Escape'"))
  assert.ok(body.includes('focusComposerInput()'))
  assert.ok(body.includes('controller.send()'))
  assert.ok(body.includes('controller.cancelAutoSend()'))
  assert.ok(body.includes('autoSendRemainingMs'))
  assert.ok(!body.includes('替换输入框'))
  assert.ok(body.includes('修改'))
  assert.ok(body.includes('snap.result'))
  assert.ok(body.includes("isExpandFocusArea(document.activeElement)"))
  assert.ok(body.includes('isEditableElement(active)'))
  assert.ok(body.includes("snap.focusReason === 'result'"))
  assert.ok(body.includes("active.closest('.cx-expand')"))
  assert.ok(body.includes('自动发送'))
})

test('源码契约:Alt+Enter 发送复用发送按钮入口并监听输入区', () => {
  const start = CLIENT_SRC.indexOf('function ExpandOverlay(')
  const end = CLIENT_SRC.indexOf('// 启停开关行工厂')
  assert.ok(start >= 0 && end > start, 'client.js 扩写悬浮窗切片定位失败')
  const body = CLIENT_SRC.slice(start, end)
  assert.ok(body.includes('isExpandSendShortcut(event)'))
  assert.ok(body.includes("addEventListener('keydown', onSendShortcut, true)"))
  const handlerStart = body.indexOf('function onSendShortcut(event)')
  const handlerEnd = body.indexOf("document.addEventListener('keydown', onSendShortcut, true)", handlerStart)
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'Alt+Enter 处理器切片定位失败')
  const handler = body.slice(handlerStart, handlerEnd)
  assert.ok(handler.includes('sendWithFocus()'))
  assert.ok(!handler.includes('controller.send('))
})

test('源码契约:风格行只提供档位选择,不显示下次生成生效', () => {
  const start = CLIENT_SRC.indexOf('const styleRow =')
  const end = CLIENT_SRC.indexOf('const modelTitle =', start)
  assert.ok(start >= 0 && end > start, 'client.js 风格行切片定位失败')
  const row = CLIENT_SRC.slice(start, end)
  assert.ok(row.includes('EXPAND_STYLE_OPTIONS.map'))
  assert.ok(!row.includes('下次生成生效'))
})

test('源码契约:扩写按钮与悬浮窗根带 --cx-* token 作用域', () => {
  const line = CLIENT_SRC.split('\n').find((item) => item.includes('.cx-hist, .cx-clone-overlay, .cx-card,'))
  assert.ok(line, '未找到 token 定义选择器')
  assert.ok(line.includes('.cx-expand'))
  assert.ok(line.includes('.cx-expand-btn'))
  const used = [...CLIENT_SRC.matchAll(/var\(--(cx-[a-z0-9-]+)/g)].map((match) => match[1])
  const defined = new Set([...CLIENT_SRC.matchAll(/--(cx-[a-z0-9-]+)\s*:/g)].map((match) => match[1]))
  assert.deepEqual([...new Set(used)].filter((token) => !defined.has(token)), [], '引用的 cx token 必须有定义')
})

test('源码契约:扩写按钮左右收紧且为无边框纯图标按钮,悬浮与按下才显底色', () => {
  const start = CLIENT_SRC.indexOf("'.cx-expand-btn { appearance:none")
  const end = CLIENT_SRC.indexOf("'.cx-expand { position:fixed", start)
  assert.ok(start >= 0 && end > start, 'client.js 扩写按钮样式切片定位失败')
  const css = CLIENT_SRC.slice(start, end)
  assert.ok(css.includes('width:32px'), '图标按钮宽度必须与输入区动作控件一致')
  assert.ok(css.includes('height:32px'), '图标按钮高度必须与输入区动作控件一致')
  assert.ok(css.includes('margin:0 -8px'), '图标按钮必须收紧横向留白,视觉间距与宿主工具排一致')
  assert.ok(css.includes('border-radius:999px'), '图标按钮必须与宿主圆形动作控件同形')
  assert.ok(css.includes('padding:0'), '纯图标按钮不得为文字预留内边距')
  assert.ok(css.includes('border:0'), '入口不得带突兀边框')
  assert.ok(css.includes('background:transparent'), '入口默认不得有独立底色')
  assert.ok(css.includes('color:var(--cx-text-sub)'), '图标默认必须为次级文字色')
  assert.ok(css.includes(':hover:not(:disabled)'), '必须提供 hover 状态')
  assert.ok(css.includes('background:var(--cx-hover)'), 'hover 必须显示底色')
  assert.ok(css.includes(':active:not(:disabled)'), '必须提供 active 状态')
  assert.ok(css.includes('background:var(--cx-bg-muted)'), 'active 必须显示按下底色')
  assert.ok(css.includes(':focus-visible'), '必须提供 focus-visible 状态')
  assert.ok(!css.includes('cx-expand-btn__label'), '按钮不得有文字标签样式')
  assert.ok(!css.includes('@container'), '纯图标按钮不依赖容器查询隐藏文字')
})

test('源码契约:扩写设置说明指向输入框工具排历史按钮旁入口', () => {
  assert.ok(CLIENT_SRC.includes('输入框工具排历史按钮旁的扩写图标按钮'))
  assert.ok(!CLIENT_SRC.includes('输入区右侧动作排的扩写图标按钮'))
  assert.ok(!CLIENT_SRC.includes('工具栏「扩写」按钮'))
})

test('源码契约:扩写可见入口由左侧会话桥注入历史按钮旁', () => {
  assert.ok(CLIENT_SRC.includes("id: 'context-manager-expand-entry'"), '缺少扩写左侧会话桥注册')
  assert.ok(CLIENT_SRC.includes("data-cx-expand-trigger"), '缺少扩写工具排注入标记')
  assert.ok(CLIENT_SRC.includes('HISTORY_BTN_FLAG'), '工具排注入必须围绕历史按钮定位')
  assert.ok(!CLIENT_SRC.includes('conversation.input.right'), '右侧动作排不得再注册扩写入口')
})

test('源码契约:扩写恢复等待会话目录与输入面就绪后补接', () => {
  const watcher = CLIENT_SRC.indexOf('context-manager expand restore watcher')
  assert.ok(watcher > 0, '必须监听会话目录就绪')
  const nearby = CLIENT_SRC.slice(watcher - 1000, watcher + 1200)
  assert.match(nearby, /snapshot\.phase !== 'ready'/)
  assert.match(nearby, /reattachAll\(\)/)
  assert.match(nearby, /ctx\.inject\(\['conversation'\]/)
})

test('源码契约:模型行为单行省略且不挤压相邻布局', () => {
  const start = CLIENT_SRC.indexOf("'.cx-expand__model {")
  const end = CLIENT_SRC.indexOf("'.cx-expand__close {", start)
  assert.ok(start >= 0 && end > start, 'client.js 模型行样式切片定位失败')
  const css = CLIENT_SRC.slice(start, end)
  assert.ok(css.includes('display:block'), '模型行必须使用块级单行省略容器')
  assert.ok(css.includes('white-space:nowrap'), '模型行不得折行')
  assert.ok(css.includes('overflow:hidden'), '超出模型行宽度的内容必须被截断')
  assert.ok(css.includes('text-overflow:ellipsis'), '截断必须显示省略号')
  assert.ok(css.includes('min-width:0'), '模型行必须能在头部弹性项内收缩')
  assert.ok(css.includes('max-width:100%'), '模型行不得撑破容器')
  assert.ok(css.includes('.cx-expand__model > span + span { margin-left:6px; }'), '模型标识与标签必须保留固定间距')
  assert.ok(!css.includes('flex-wrap:wrap'), '模型行不得使用可折行布局')
  assert.ok(!css.includes('overflow-wrap:anywhere'), '模型标识不得按字符断行')
  assert.ok(
    CLIENT_SRC.includes("'.cx-expand__heading { display:flex; flex-direction:column; gap:2px; min-width:0; }'"),
    '头部弹性标题必须保留可收缩约束,模型行不得撑破头部',
  )
  assert.ok(
    CLIENT_SRC.includes("'.cx-expand__close { appearance:none; flex:none;"),
    '关闭按钮必须保持不参与压缩',
  )
})

function makeMemoryStateStore() {
  const values = new Map()
  return {
    get length() { return values.size },
    key(index) { return Array.from(values.keys())[index] ?? null },
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) { values.set(key, String(value)) },
    removeItem(key) { values.delete(key) },
    dump() { return new Map(values) },
  }
}

for (const conflict of [{ draft: '历史回填' }, { phase: 'submitting' }, { occurrences: [] }]) {
  test('EXP-03 生成前已冲突，不给宿主离页代发权限：' + Object.keys(conflict)[0], async t => {
    const h = makeControllerHarness()
    t.after(h.controller.dispose)
    const live = { draft: '原文', phase: 'plain', attachmentIds: [], occurrences: [{ ref: 'a', clipboardText: '@a' }] }
    h.controller.setConfig({ enabled: true })
    h.controller.open('s1', { input: { ...h.inputActions, state: { getSnapshot: () => live } } })
    Object.assign(live, conflict)
    h.controller.expand()
    await waitFor(() => h.controller.getSnapshot().phase === 'result')
    assert.equal(JSON.parse(h.requests.find(r => r.url === '/api/context/expand').body).hostAutoSend, false)
    assert.equal(h.controller.send(), false)
    assert.deepEqual(h.writes, [])
  })
}

test('EXP-03 流式生成中引用改变再恢复，取消本次并保留手发', async t => {
  const h = makeControllerHarness()
  t.after(h.controller.dispose)
  const live = { draft: '原文', phase: 'plain', attachmentIds: [], occurrences: [{ ref: 'a', clipboardText: '@a' }] }
  h.controller.setConfig({ enabled: true })
  h.controller.open('s1', { input: { ...h.inputActions, state: { getSnapshot: () => live } } })
  h.controller.expand()
  h.controller.syncComposer('s1', { ...live, occurrences: [{ ref: 'b', clipboardText: '@a' }] })
  h.controller.syncComposer('s1', live)
  await waitFor(() => h.controller.getSnapshot().phase === 'result')
  assert.equal(h.cancelCalls.length, 1)
  assert.equal(h.controller.getSnapshot().autoSendPending, false)
  assert.equal(h.controller.send(), true)
  assert.equal(h.writes[0].references[0].ref, 'a')
})

test('EXP-03 宿主回执迟到清理时，不得清除文本相同但引用已替换的草稿', async t => {
  const claim = deferred()
  const h = makeControllerHarness({ autoSendDelayMs: 1, autoSendClaimImpl: () => claim.promise })
  t.after(h.controller.dispose)
  const live = { draft: '原文', phase: 'plain', attachmentIds: [], occurrences: [{ ref: 'a', clipboardText: '@a' }] }
  h.controller.setConfig({ enabled: true })
  h.controller.open('s1', { input: { ...h.inputActions, state: { getSnapshot: () => live } } })
  h.controller.expand()
  await waitFor(() => h.claimCalls.length === 1)
  live.occurrences = [{ ref: 'new', clipboardText: '@a' }]
  claim.resolve(jsonResponse({ owner: 'host', state: 'sent' }))
  await waitFor(() => !h.controller.getSnapshot().open)
  assert.deepEqual(h.writes, [])
})

test('控制器:发送扩写结果保留引用芯片与原附件', async () => {
  const harness = makeControllerHarness({ autoSendDelayMs: 100000, autoSendTickMs: 1000 })
  const live = {
    draft: '请分析 @a.ts',
    phase: 'plain',
    attachmentIds: ['att-1'],
    occurrences: [{
      source: 'workspace', ref: 'a.ts', label: 'a.ts', clipboardText: '@a.ts',
      offset: 4, length: 5, occurrenceId: 1,
    }],
  }
  const writes = []
  let submits = 0
  const semanticInput = {
    state: { getSnapshot: () => live },
    setDraft(value) {
      writes.push(value)
      if (typeof value === 'string') {
        live.draft = value
        live.occurrences = []
      } else {
        live.draft = value.text
        live.occurrences = value.references
      }
    },
    submit() { submits += 1 },
  }
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.open('s1', { original: live.draft, input: semanticInput }), true)
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    harness.controller.cancelAutoSend()
    assert.equal(await harness.controller.send(), true)
    assert.equal(writes.length, 1, '写入输入框应一次完成')
    const finalDraft = writes[0]
    assert.equal(typeof finalDraft, 'object', '有引用芯片时必须按语义草稿写入')
    assert.equal(finalDraft.text, '扩写结果\n@a.ts', '模型结果未包含引用时补在末尾')
    assert.equal(finalDraft.references.length, 1)
    assert.equal(finalDraft.references[0].offset, 5)
    assert.equal(finalDraft.references[0].length, 5)
    assert.equal(finalDraft.references[0].source, 'workspace')
    assert.equal(finalDraft.references[0].clipboardText, '@a.ts')
    assert.deepEqual(live.attachmentIds, ['att-1'], '既有附件不得被扩写结果替换掉')
    assert.equal(submits, 1)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:刷新后按任务 id 重新接入后台扩写并取回结果', async () => {
  const store = makeMemoryStateStore()
  const gate = deferred()
  const firstFetch = async (url, options) => {
    const jobId = JSON.parse(options.body).jobId
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(lineEvent({ type: 'start', jobId })))
        controller.enqueue(encoder.encode(lineEvent({ type: 'delta', text: '半截' })))
        await gate.promise
        controller.enqueue(encoder.encode(lineEvent({ type: 'done', text: '完整结果' })))
        controller.close()
      },
    })
    return { ok: true, status: 200, body: stream }
  }
  const first = makeControllerHarness({
    fetchImpl: firstFetch, stateStore: store, autoSendDelayMs: 100000, autoSendTickMs: 1000,
  })
  let second = null
  try {
    first.controller.setConfig({ enabled: true })
    first.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: first.inputActions,
    })
    first.controller.expand()
    await waitFor(() => first.controller.getSnapshot().result === '半截')
    const persisted = JSON.parse(store.getItem('cxExpandState.v1.s1'))
    assert.equal(persisted.phase, 'expanding')
    const jobId = persisted.jobId
    assert.ok(typeof jobId === 'string' && jobId.length >= 8)
    first.controller.dispose()

    const bodies = []
    second = makeControllerHarness({
      stateStore: store,
      autoSendDelayMs: 100000,
      autoSendTickMs: 1000,
      fetchImpl: async (url, options) => {
        if (url === '/api/context/expand') {
          bodies.push(JSON.parse(options.body))
          return ndjsonResponse([
            lineEvent({ type: 'start', jobId }),
            lineEvent({ type: 'delta', text: '完整结果' }),
            lineEvent({ type: 'done', text: '完整结果' }),
          ])
        }
        return { ok: true, status: 200, json: async () => ({ enabled: true }) }
      },
    })
    assert.equal(second.controller.restore('s1', persisted), true)
    await waitFor(() => second.controller.getSnapshot().phase === 'result')
    assert.equal(bodies.length, 1, '恢复后应重新接入后台任务')
    assert.equal(bodies[0].jobId, jobId, '重新接入必须沿用原任务 id')
    assert.equal(bodies[0].original, '原文')
    assert.equal(second.controller.getSnapshot().result, '完整结果')
    assert.equal(second.controller.getSnapshot().open, true)
  } finally {
    gate.resolve()
    first.controller.dispose()
    second?.controller.dispose()
  }
})

test('控制器:页面卸载导致的在途请求失败不得清掉后台任务身份', async () => {
  const store = makeMemoryStateStore()
  const fakeWindow = new EventTarget()
  const previousWindow = globalThis.window
  globalThis.window = fakeWindow
  let rejectFetch
  const pending = new Promise((resolve, reject) => { rejectFetch = reject })
  const first = makeControllerHarness({
    fetchImpl: () => pending,
    stateStore: store,
    styleStore: makeStyleStore(),
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
  })
  let second = null
  try {
    first.controller.setConfig({ enabled: true })
    first.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: first.inputActions,
    })
    first.controller.expand()
    const before = first.controller.getSnapshot()
    assert.equal(before.phase, 'expanding')
    assert.ok(before.jobId.length >= 8)
    fakeWindow.dispatchEvent(new Event('beforeunload'))
    rejectFetch(new TypeError('Failed to fetch'))
    await sleep(0)
    assert.equal(first.controller.getSnapshot().phase, 'expanding', '卸载中断不得把任务记为失败')
    assert.equal(first.controller.getSnapshot().jobId, before.jobId, '卸载中断不得清掉任务 id')
    const persisted = JSON.parse(store.getItem('cxExpandState.v1.s1'))
    assert.equal(persisted.phase, 'expanding')
    assert.equal(persisted.jobId, before.jobId)
    first.controller.dispose()

    const bodies = []
    second = makeControllerHarness({
      stateStore: store,
      styleStore: makeStyleStore(),
      autoSendDelayMs: 100000,
      autoSendTickMs: 1000,
      fetchImpl: async (url, options) => {
        if (url === '/api/context/expand') {
          bodies.push(JSON.parse(options.body))
          return ndjsonResponse([
            lineEvent({ type: 'start', jobId: before.jobId }),
            lineEvent({ type: 'delta', text: '恢复结果' }),
            lineEvent({ type: 'done', text: '恢复结果' }),
          ])
        }
        return { ok: true, status: 200, json: async () => ({ enabled: true }) }
      },
    })
    assert.equal(second.controller.restore('s1', persisted), true)
    await waitFor(() => second.controller.getSnapshot().phase === 'result')
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].jobId, before.jobId)
    assert.equal(second.controller.getSnapshot().result, '恢复结果')
  } finally {
    first.controller.dispose()
    second?.controller.dispose()
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('控制器:无引用芯片时语义输入写回纯文本', async () => {
  const harness = makeControllerHarness({ autoSendDelayMs: 100000, autoSendTickMs: 1000 })
  const live = { draft: '原文', phase: 'plain', attachmentIds: [], occurrences: [] }
  const writes = []
  const semanticInput = {
    state: { getSnapshot: () => live },
    setDraft(value) {
      writes.push(value)
      live.draft = typeof value === 'string' ? value : value.text
    },
    submit() {},
  }
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', { original: live.draft, input: semanticInput })
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    harness.controller.cancelAutoSend()
    assert.equal(harness.controller.send(), true)
    assert.equal(writes[0], '扩写结果', '无引用时保持宿主原有的纯文本写入')
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:后台语义输入发送期间保留会话引用直到提交结算', async () => {
  let released = 0
  const listeners = new Set()
  let phase = 'plain'
  let draft = '原文'
  const semanticInput = {
    state: {
      getSnapshot: () => ({ draft, phase, attachmentIds: [] }),
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    setDraft(value) {
      draft = typeof value === 'string' ? value : value.text
    },
    submit() {
      phase = 'sending'
      for (const listener of [...listeners]) listener()
    },
  }
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
    acquireInput: () => ({
      input: semanticInput,
      release: () => { released += 1 },
    }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.open('s1', { original: '原文', phase: 'plain' }), true)
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    harness.controller.cancelAutoSend()
    assert.equal(harness.controller.send(), true)
    assert.equal(draft, '扩写结果')
    assert.equal(released, 0, '提交尚未结算时不得释放会话引用')
    phase = 'plain'
    draft = ''
    for (const listener of [...listeners]) listener()
    assert.equal(released, 1, '提交结算后必须释放会话引用')
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:恢复结果等待输入面草稿水合并延续自动发送', async () => {
  let released = 0
  let submitted = 0
  let writtenDraft = ''
  const listeners = new Set()
  let liveSnapshot = { draft: '', phase: 'plain', attachmentIds: [] }
  const semanticInput = {
    state: {
      getSnapshot: () => liveSnapshot,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    setDraft(value) {
      writtenDraft = typeof value === 'string' ? value : value.text
    },
    submit() {
      submitted += 1
    },
  }
  const harness = makeControllerHarness({
    autoSendDelayMs: 10,
    autoSendTickMs: 1,
    acquireInput: () => ({
      input: semanticInput,
      release: () => { released += 1 },
    }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.restore('s1', {
      version: 1,
      open: true,
      sessionId: 's1',
      phase: 'result',
      original: '原文',
      result: '扩写结果',
      baseDraft: '原文',
      autoSendPending: true,
      autoSendDueAt: Date.now() - 1000,
    }), true)
    assert.equal(harness.controller.getSnapshot().autoSendPending, true)
    assert.equal(submitted, 0, '草稿未水合时不得取消自动发送或提交')
    liveSnapshot = { draft: '原文', phase: 'plain', attachmentIds: [] }
    for (const listener of [...listeners]) listener()
    await waitFor(() => submitted === 1)
    assert.equal(writtenDraft, '扩写结果')
    await waitFor(() => released === 1)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:草稿水合超时后发现宿主已发送则清理且不重复提交', async () => {
  let released = 0
  let submitted = 0
  const liveSnapshot = { draft: '', phase: 'plain', attachmentIds: [] }
  const semanticInput = {
    state: { getSnapshot: () => liveSnapshot },
    setDraft() {},
    submit() { submitted += 1 },
  }
  const harness = makeControllerHarness({
    acquireInput: () => ({
      input: semanticInput,
      release: () => { released += 1 },
    }),
    autoSendClaimImpl: async (url, options) => {
      const body = JSON.parse(options.body)
      if (body.peek === true) return jsonResponse({ owner: 'host', state: 'sent' })
      return jsonResponse({ owner: 'client', state: 'client' })
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.restore('s1', {
      version: 1,
      open: true,
      sessionId: 's1',
      phase: 'result',
      original: '原文',
      result: '扩写结果',
      baseDraft: '原文',
      jobId: 'job-peek-sent',
      autoSendPending: true,
      autoSendDueAt: Date.now() - 1000,
    }), true)
    await waitFor(() => harness.controller.getSnapshot().open === false, 7000)
    assert.equal(submitted, 0, '宿主已发送后不得再提交')
    assert.deepEqual(harness.writes, [])
    assert.equal(harness.claimCalls.length, 1)
    assert.equal(harness.claimCalls[0].peek, true)
    assert.equal(harness.controller.getSnapshot().autoSendPending, false)
    await waitFor(() => released === 1)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:宿主已发送后晚水合回来的原草稿仍会被清空', async () => {
  let released = 0
  let submitted = 0
  const writes = []
  const listeners = new Set()
  let liveSnapshot = { draft: '', phase: 'plain', attachmentIds: [] }
  const semanticInput = {
    state: {
      getSnapshot: () => liveSnapshot,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    setDraft(value) {
      writes.push(typeof value === 'string' ? value : value.text)
    },
    submit() { submitted += 1 },
  }
  const harness = makeControllerHarness({
    restoreDraftTimeoutMs: 30,
    acquireInput: () => ({
      input: semanticInput,
      release: () => { released += 1 },
    }),
    autoSendClaimImpl: async (url, options) => {
      const body = JSON.parse(options.body)
      if (body.peek === true) return jsonResponse({ owner: 'host', state: 'sent' })
      return jsonResponse({ owner: 'client', state: 'client' })
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.restore('s1', {
      version: 1,
      open: true,
      sessionId: 's1',
      phase: 'result',
      original: '原文',
      result: '扩写结果',
      baseDraft: '原文',
      jobId: 'job-late-hydrate',
      autoSendPending: true,
      autoSendDueAt: Date.now() - 1000,
    }), true)
    await waitFor(() => harness.controller.getSnapshot().open === false, 1000)
    await waitFor(() => released === 1)
    assert.equal(submitted, 0, '宿主已发送后不得再提交')
    writes.length = 0
    liveSnapshot = { ...liveSnapshot, draft: '原文' }
    for (const listener of [...listeners]) listener()
    await waitFor(() => writes.length > 0, 1000)
    assert.equal(writes.at(-1), '', '晚水合出的原草稿必须再次清空')
  } finally {
    harness.controller.dispose()
  }
})

test('扩写管理器:每会话独立控制器,切换只改变可见会话并保留后台状态', () => {
  const created = new Map()
  const createController = (sessionId) => {
    const listeners = new Set()
    let state = { sessionId, open: false, phase: 'idle', closed: 0, disposed: false }
    const notify = () => {
      for (const listener of [...listeners]) listener()
    }
    const controller = {
      getSnapshot: () => state,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      setConfig() {},
      open(id) {
        state = { ...state, sessionId: id, open: true, phase: 'expanding' }
        notify()
        return true
      },
      close() {
        state = { ...state, open: false, closed: state.closed + 1, phase: 'idle' }
        notify()
      },
      dispose() { state = { ...state, disposed: true } },
    }
    created.set(sessionId, controller)
    return controller
  }
  const manager = createMirrorManager('cxExpandState.v1.')({
    createController, storage: makeMemoryStateStore(),
  })
  try {
    assert.equal(manager.open('s1', {}), true)
    assert.equal(manager.getSnapshot().sessionId, 's1')
    assert.equal(manager.getSnapshot().open, true)
    manager.setActiveSession('s2')
    assert.equal(manager.getSnapshot().open, false, '当前会话 s2 未打开悬浮窗')
    assert.equal(created.get('s1').getSnapshot().open, true, 's1 后台任务必须保持打开态')
    assert.equal(created.get('s1').getSnapshot().closed, 0, '切会话不得关闭 s1 控制器')
    manager.setActiveSession('s1')
    assert.equal(manager.getSnapshot().open, true, '切回 s1 恢复原先状态')
    manager.clearActiveSession('s2')
    assert.equal(manager.getSnapshot().sessionId, 's1', '非当前会话的卸载清理不得清空当前会话')
    manager.clearActiveSession('s1')
    assert.equal(manager.getSnapshot().open, false)
  } finally {
    manager.dispose()
    assert.equal(created.get('s1').getSnapshot().disposed, true, '管理器销毁必须释放所有会话控制器')
  }
})

test('EXP-01 管理器关闭取消前后台任务，迟到认领和重新开启均不追发，只有新任务恢复', async t => {
  const pending = deferred()
  const writes = []
  const clients = new Map()
  const manager = createMirrorManager('cxExpandState.v1.', async (_url, options) => {
    const patch = JSON.parse(options.body)
    writes.push(patch)
    return patch
  }, '/api/context/expand-config')({
    storage: makeMemoryStateStore(),
    createController(id) {
      const h = makeControllerHarness({
        autoSendDelayMs: id === 's1' ? 1 : 10000,
        autoSendClaimImpl: () => pending.promise,
      })
      clients.set(id, h)
      return h.controller
    },
  })
  t.after(manager.dispose)
  manager.setConfig({ enabled: true })
  for (const id of ['s1', 's2']) {
    manager.forSession(id)
    manager.open(id, { original: '原文', inputActions: clients.get(id).inputActions })
    manager.expand()
  }
  const first = clients.get('s1')
  const second = clients.get('s2')
  await waitFor(() => first.claimCalls.length === 1 && manager.getSnapshot().phase === 'result')
  assert.equal(manager.getSnapshot().autoSendEnabled, true)
  const saving = manager.setAutoSendEnabled(false)
  assert.equal(manager.getSnapshot().autoSendPending, false)
  assert.equal(first.controller.getSnapshot().autoSendPending, false)
  await saving
  assert.equal(second.cancelCalls.length, 1)
  assert.equal(first.cancelCalls.length, 1)
  assert.equal(manager.forSession('next').getSnapshot().autoSendEnabled, false)
  await manager.setAutoSendEnabled(true)
  pending.resolve(jsonResponse({ owner: 'client', state: 'client' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(first.actions, [])
  assert.equal(manager.getSnapshot().autoSendPending, false)
  assert.deepEqual(writes, [{ autoSendEnabled: false }, { autoSendEnabled: true }])
  manager.expand()
  await waitFor(() => manager.getSnapshot().phase === 'result')
  assert.equal(manager.getSnapshot().autoSendPending, true)
})

test('EXP-01 恢复逾期结果须等待配置，关闭时取消，保留手发', async t => {
  const config = deferred()
  const h = makeControllerHarness({ apiImpl: url => url.endsWith('expand-config') ? config.promise : {} })
  t.after(h.controller.dispose)
  h.controller.restore('s1', { open: true, phase: 'result', result: '旧结果', jobId: 'job-expired',
    autoSendPending: true, autoSendDueAt: Date.now() - 1 })
  h.controller.attachComposer('s1', { inputActions: h.inputActions })
  await sleep(5)
  assert.equal(h.claimCalls.length, 0)
  assert.equal(h.controller.send(), false)
  assert.equal(h.claimCalls.length, 0)
  config.resolve({ enabled: true, autoSendEnabled: false })
  await waitFor(() => h.controller.getSnapshot().enabled)
  assert.equal(h.controller.getSnapshot().autoSendPending, false)
  assert.equal(h.cancelCalls.length, 1)
  assert.deepEqual(h.actions, [])
  assert.equal(h.controller.send(), true)
  assert.deepEqual(h.writes, ['旧结果'])
})

test('EXP-01 关闭后新生成、流中关闭后重接都不授权；再开不复活原任务', async t => {
  const gate = deferred()
  const store = makeMemoryStateStore()
  const h = makeControllerHarness({ stateStore: store, fetchImpl: () => gate.promise })
  t.after(h.controller.dispose)
  h.controller.setConfig({ enabled: true })
  h.controller.open('s1', { original: '原文', inputActions: h.inputActions })
  h.controller.expand()
  h.controller.setConfig({ enabled: true, autoSendEnabled: false })
  assert.equal(h.cancelCalls.length, 1)
  const persisted = JSON.parse(store.getItem('cxExpandState.v1.s1'))
  gate.resolve(ndjsonResponse([lineEvent({ type: 'done', text: '结果' })]))
  await waitFor(() => h.controller.getSnapshot().phase === 'result')
  assert.equal(h.controller.getSnapshot().autoSendPending, false)
  const next = makeControllerHarness()
  t.after(next.controller.dispose)
  next.controller.setConfig({ enabled: true, autoSendEnabled: true })
  next.controller.restore('s1', persisted)
  next.controller.attachComposer('s1', { inputActions: next.inputActions })
  await waitFor(() => next.controller.getSnapshot().phase === 'result')
  assert.equal(next.controller.getSnapshot().autoSendPending, false)
  next.controller.setConfig({ enabled: true, autoSendEnabled: false })
  next.controller.expand()
  await waitFor(() => next.controller.getSnapshot().phase === 'result')
  const requests = next.requests.filter(r => r.url === '/api/context/expand')
  assert.deepEqual(requests.map(r => JSON.parse(r.body).hostAutoSend), [false, false])
  assert.equal(next.controller.getSnapshot().autoSendPending, false)
})

test('EXP-01 倒计时已到，撤销结果返回前不能再手发，已发只清理', async t => {
  const cancel = deferred()
  const claim = deferred()
  const h = makeControllerHarness({ autoSendDelayMs: 1, autoSendCancelImpl: () => cancel.promise,
    autoSendClaimImpl: () => claim.promise })
  t.after(h.controller.dispose)
  h.controller.setConfig({ enabled: true })
  h.controller.open('s1', { original: '原文', inputActions: h.inputActions })
  h.controller.expand()
  await waitFor(() => h.claimCalls.length === 1)
  h.controller.setConfig({ enabled: true, autoSendEnabled: false })
  assert.equal(h.controller.send(), false)
  cancel.resolve(jsonResponse({ state: 'sent' }))
  claim.resolve(jsonResponse({ owner: 'host', state: 'sent' }))
  await waitFor(() => !h.controller.getSnapshot().open)
  assert.deepEqual(h.actions, [])
})

function makeExpandPage(t, storage, options = {}) {
  const h = makeControllerHarness({ ...options, stateStore: storage })
  const manager = createMirrorManager('cxExpandState.v1.', async (_url, request) => JSON.parse(request.body), '/api/context/expand-config')({
    storage, createController: id => id ? h.controller : makeControllerHarness().controller,
  })
  t.after(manager.dispose)
  manager.setConfig({ enabled: true })
  manager.open('s1', { original: '原文', inputActions: h.inputActions })
  return { ...h, manager }
}

for (const reopen of [false, true]) {
  test('EXP-06 同源另一页关闭' + (reopen ? '再开启' : '') + '，未收到通知也不能按迟到授权发送', async t => {
    const store = makeMemoryStateStore()
    const gate = deferred()
    const a = makeExpandPage(t, store, { autoSendDelayMs: 1, autoSendClaimImpl: () => gate.promise })
    const b = makeExpandPage(t, store)
    a.manager.expand()
    await waitFor(() => a.claimCalls.length > 0)
    await b.manager.setAutoSendEnabled(false)
    if (reopen) await b.manager.setAutoSendEnabled(true)
    gate.resolve(jsonResponse({ owner: 'client', state: 'client' }))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(a.actions, [])
    const snap = a.manager.getSnapshot()
    assert.equal(snap.open, true)
    assert.equal(snap.result, '扩写结果')
    assert.equal(snap.autoSendEnabled, reopen)
    assert.equal(snap.autoSendPending, false)
  })
}

test('EXP-07 逾期撤销未回包时刷新，恢复先核实；旧页面回执不能清新页状态', async t => {
  const store = makeMemoryStateStore()
  const oldCancel = deferred()
  const a = makeControllerHarness({ stateStore: store, autoSendDelayMs: 1, autoSendClaimImpl: () => deferred().promise,
    autoSendCancelImpl: () => oldCancel.promise })
  a.controller.setConfig({ enabled: true })
  a.controller.open('s1', { original: '原文', inputActions: a.inputActions })
  a.controller.expand()
  await waitFor(() => a.claimCalls.length > 0)
  a.controller.cancelAutoSend()
  a.controller.dispose()
  const nextCancel = deferred()
  const b = makeControllerHarness({ stateStore: store, autoSendCancelImpl: () => nextCancel.promise })
  t.after(b.controller.dispose)
  b.controller.setConfig({ enabled: true })
  const key = 'cxExpandState.v1.s1'
  b.controller.restore('s1', JSON.parse(store.getItem(key)))
  b.controller.attachComposer('s1', { inputActions: b.inputActions })
  assert.equal(await b.controller.send(), false)
  assert.deepEqual(b.actions, [])
  assert.equal(b.cancelCalls.length, 1)
  oldCancel.resolve(jsonResponse({ state: 'sent' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(store.getItem(key), '旧控制器已销毁，不删除恢复后的草稿')
  nextCancel.resolve(jsonResponse({ state: 'sent' }))
  await waitFor(() => !b.controller.getSnapshot().open)
  assert.deepEqual(b.actions, [])
})

for (const source of ['认领', '撤销']) {
  test('EXP-08 ' + source + '迟到的已发回执只对应旧稿，保留新编辑和提示', async t => {
    const gate = deferred()
    const h = makeControllerHarness({ autoSendDelayMs: 1, autoSendClaimImpl: () => gate.promise,
      autoSendCancelImpl: () => source === '撤销' ? gate.promise : jsonResponse({ state: 'canceled' }) })
    t.after(h.controller.dispose)
    h.controller.setConfig({ enabled: true })
    h.controller.open('s1', { original: '原文', inputActions: h.inputActions })
    h.controller.expand()
    await waitFor(() => h.claimCalls.length > 0)
    if (source === '认领') h.controller.editResult('新结果')
    else h.controller.setOriginal('新原文')
    gate.resolve(jsonResponse(source === '认领' ? { owner: 'host', state: 'sent' } : { state: 'sent' }))
    await new Promise(resolve => setImmediate(resolve))
    const snap = h.controller.getSnapshot()
    assert.equal(snap.open, true)
    assert.equal(source === '认领' ? snap.result : snap.original, source === '认领' ? '新结果' : '新原文')
    assert.match(snap.error, /旧稿已发送/)
    assert.equal(await h.controller.send(), false)
    assert.deepEqual(h.actions, [])
    h.controller.expand()
    await waitFor(() => h.controller.getSnapshot().phase === 'result')
    assert.equal(h.controller.getSnapshot().error, '')
  })
}

for (const outcome of ['已发', '未决', '网络异常', '已改稿', '附件变化', '引用变化', '允许']) {
  test('EXP-09 倒计时期间手发等待认领并复核：' + outcome, async t => {
    const gate = deferred()
    const h = makeControllerHarness({ autoSendClaimImpl: () => gate.promise })
    t.after(h.controller.dispose)
    const live = { draft: '原文', phase: 'plain', attachmentIds: [], occurrences: [] }
    h.controller.setConfig({ enabled: true })
    h.controller.open('s1', { inputActions: h.inputActions, readComposer: () => live })
    h.controller.expand()
    await waitFor(() => h.controller.getSnapshot().phase === 'result')
    const sending = h.controller.send()
    assert.deepEqual(h.actions, [], '认领前不得写入')
    assert.equal(h.claimCalls.length, 1)
    assert.equal(h.claimCalls[0].manual, true)
    assert.ok(h.claimCalls[0].clientId)
    assert.equal(await h.controller.send(), false, '同页并发手发不可重入')
    if (outcome === '已改稿') h.controller.editResult('新内容')
    if (outcome === '附件变化') live.attachmentIds = ['new-file']
    if (outcome === '引用变化') live.occurrences = [{ ref: 'new', clipboardText: '@new' }]
    if (outcome === '网络异常') gate.reject(new Error('网络异常'))
    else if (outcome === '已发') gate.resolve(jsonResponse({ owner: 'host', state: 'sent' }))
    else if (outcome === '未决') gate.resolve(jsonResponse({ owner: 'host', state: 'sending' }))
    else gate.resolve(jsonResponse({ owner: 'client', state: 'client' }))
    await sending
    assert.deepEqual(h.actions, outcome === '允许' ? [['setDraft', '扩写结果'], ['submit']]
      : outcome === '已发' ? [['setDraft', '']] : [])
    if (outcome === '未决' || outcome === '网络异常') assert.match(h.controller.getSnapshot().error, /确认/)
  })
}

test('EXP-01 保存和撤销失败分别提示，不能自动重开或声称撤销成功', async t => {
  const h = makeControllerHarness({ autoSendTickMs: 1, autoSendCancelImpl: () => errorResponse('断线') })
  const manager = createMirrorManager('cxExpandState.v1.', async () => { throw new Error('网络错误') }, '/api/context/expand-config')({
    storage: makeMemoryStateStore(), createController: id => id ? h.controller : makeControllerHarness().controller,
  })
  t.after(manager.dispose)
  manager.setConfig({ enabled: true })
  manager.open('s1', { original: '原文', inputActions: h.inputActions })
  manager.expand()
  await waitFor(() => manager.getSnapshot().phase === 'result')
  await manager.setAutoSendEnabled(false)
  await waitFor(() => h.cancelCalls.length === 3)
  assert.equal(manager.getSnapshot().autoSendEnabled, false)
  assert.match(manager.getSnapshot().autoSendSaveError, /未保存/)
  assert.match(manager.getSnapshot().autoSendCancelError, /未确认/)
  assert.deepEqual(h.actions, [])
})

test('控制器:自动发送截止时间随状态持久化,恢复后按原剩余时间继续', async () => {
  const store = makeMemoryStateStore()
  const first = makeControllerHarness({
    stateStore: store, autoSendDelayMs: 100000, autoSendTickMs: 1000,
  })
  let second = null
  try {
    first.controller.setConfig({ enabled: true })
    first.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: first.inputActions,
    })
    first.controller.expand()
    await waitFor(() => first.controller.getSnapshot().phase === 'result')
    first.controller.dispose()
    const persisted = JSON.parse(store.getItem('cxExpandState.v1.s1'))
    assert.ok(persisted.autoSendDueAt > Date.now(), '自动发送截止时间必须写入持久化状态')
    persisted.autoSendDueAt = Date.now() + 60000

    second = makeControllerHarness({
      stateStore: store, autoSendDelayMs: 100000, autoSendTickMs: 1000,
    })
    assert.equal(second.controller.restore('s1', persisted), true)
    assert.equal(second.controller.getSnapshot().autoSendPending, true)
    assert.equal(second.controller.getSnapshot().autoSendRemainingMs, 0, '输入面未接入时暂不启动计时')
    assert.equal(second.controller.attachComposer('s1', { inputActions: second.inputActions }), true)
    await waitFor(() => second.controller.getSnapshot().enabled)
    const remaining = second.controller.getSnapshot().autoSendRemainingMs
    assert.ok(remaining > 50000 && remaining <= 60000, '恢复后必须沿用原剩余时间而非重新计时')
    second.controller.cancelAutoSend()
    assert.deepEqual(second.writes, [])
  } finally {
    first.controller.dispose()
    second?.controller.dispose()
  }
})

test('控制器:恢复时自动发送已到期,输入面接入后立即发送', async () => {
  const store = makeMemoryStateStore()
  const first = makeControllerHarness({
    stateStore: store, autoSendDelayMs: 100000, autoSendTickMs: 1000,
  })
  let second = null
  try {
    first.controller.setConfig({ enabled: true })
    first.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: first.inputActions,
    })
    first.controller.expand()
    await waitFor(() => first.controller.getSnapshot().phase === 'result')
    first.controller.dispose()
    const persisted = JSON.parse(store.getItem('cxExpandState.v1.s1'))
    persisted.autoSendDueAt = Date.now() - 1

    second = makeControllerHarness({
      stateStore: store, autoSendDelayMs: 100000, autoSendTickMs: 1000,
    })
    assert.equal(second.controller.restore('s1', persisted), true)
    assert.equal(second.controller.attachComposer('s1', { inputActions: second.inputActions }), true)
    await waitFor(() => second.actions.some(([kind]) => kind === 'submit'))
    assert.deepEqual(second.writes, ['扩写结果'])
    assert.equal(store.getItem('cxExpandState.v1.s1'), null)
  } finally {
    first.controller.dispose()
    second?.controller.dispose()
  }
})

test('扩写管理器:输入面就绪后为所有后台打开会话补接输入', () => {
  const store = makeMemoryStateStore()
  store.setItem('cxExpandState.v1.s1', JSON.stringify({ open: true, phase: 'result', autoSendPending: true }))
  store.setItem('cxExpandState.v1.s2', JSON.stringify({ open: true, phase: 'expanding' }))
  const attached = []
  const createController = (sessionId) => {
    let state = { sessionId, open: false, phase: 'idle' }
    return {
      getSnapshot: () => state,
      subscribe: () => () => {},
      setConfig() {},
      restore(id) {
        state = { ...state, sessionId: id, open: true, phase: 'result' }
        return true
      },
      attachComposer(id) {
        attached.push(id)
        return true
      },
      dispose() {},
    }
  }
  const manager = createMirrorManager('cxExpandState.v1.')({ createController, storage: store })
  try {
    manager.reattachAll()
    assert.deepEqual(attached.sort(), ['s1', 's2'], '后台会话也必须补接输入,不能依赖当前可见会话')
    assert.equal(manager.getSnapshot().sessionId, '', '补接输入不得改变当前会话')
  } finally {
    manager.dispose()
  }
})

test('控制器:自动发送到期先向宿主认领,宿主交还后正常发送', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 30,
    autoSendTickMs: 5,
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length === 1)
    await waitFor(() => harness.writes.length === 1)

    const expandBody = JSON.parse(harness.requests.find((item) => item.url === '/api/context/expand').body)
    assert.equal(expandBody.hostAutoSend, true, '无附件时允许宿主在页面关闭后兜底发送')
    assert.equal(harness.claimCalls[0].sessionId, 's1')
    assert.equal(typeof harness.claimCalls[0].jobId, 'string')
    assert.ok(harness.claimCalls[0].jobId.length > 0)
    assert.deepEqual(harness.actions, [['setDraft', '扩写结果'], ['submit']])
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:完成事件迟到时按宿主完成时间提前认领', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 1000,
    autoSendTickMs: 5,
    autoSendClaimImpl: async () => jsonResponse({ owner: 'host', state: 'sent' }),
    fetchImpl: async (url) => {
      if (url !== '/api/context/expand') return jsonResponse({})
      return ndjsonResponse([
        lineEvent({ type: 'start', jobId: 'job-late-done-001' }),
        lineEvent({ type: 'done', text: '扩写结果', finishedAt: Date.now() - 1500 }),
      ])
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length === 1, 300)
    await waitFor(() => harness.controller.getSnapshot().open === false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:宿主已自动发送后到期不重复提交并清理草稿', async () => {
  const live = { draft: '原文', phase: 'plain', attachmentIds: [] }
  const writes = []
  let submitted = 0
  const semanticInput = {
    state: { getSnapshot: () => live },
    setDraft(value) {
      const text = typeof value === 'string' ? value : value.text
      writes.push(text)
      live.draft = text
    },
    submit() {
      submitted += 1
    },
  }
  const harness = makeControllerHarness({
    autoSendDelayMs: 30,
    autoSendTickMs: 5,
    acquireInput: () => ({ input: semanticInput, release: () => {} }),
    autoSendClaimImpl: async () => jsonResponse({ owner: 'host', state: 'sent' }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.open('s1', { original: '原文', phase: 'plain' }), true)
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length === 1)
    await waitFor(() => harness.controller.getSnapshot().open === false)
    assert.equal(submitted, 0, '宿主已发送后客户端不得重复提交')
    assert.deepEqual(writes, [''], '宿主已发送后清理输入框中的原文草稿')
    assert.equal(harness.controller.getSnapshot().autoSendPending, false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:用户取消自动发送时通知宿主取消待发送结果', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    const jobId = harness.controller.getSnapshot().jobId
    assert.equal(typeof jobId, 'string')
    assert.ok(jobId.length > 0, '结果态保留任务标识以协调宿主')
    assert.equal(harness.controller.cancelAutoSend(), true)
    await waitFor(() => harness.cancelCalls.length === 1)
    assert.deepEqual(harness.cancelCalls[0], { sessionId: 's1', jobId })
    assert.equal(harness.controller.getSnapshot().autoSendPending, false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:取消通知失败会重试直到宿主确认', async () => {
  let attempts = 0
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 5,
    autoSendCancelImpl: async () => {
      attempts += 1
      if (attempts === 1) return errorResponse('宿主忙', 503)
      return jsonResponse({ ok: true, state: 'canceled' })
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    const jobId = harness.controller.getSnapshot().jobId
    assert.equal(harness.controller.cancelAutoSend(), true)
    await waitFor(() => harness.cancelCalls.length === 2, 1000)
    assert.deepEqual(harness.cancelCalls, [{ jobId, sessionId: 's1' }, { jobId, sessionId: 's1' }])
    assert.equal(harness.controller.getSnapshot().autoSendPending, false)
    assert.equal(harness.actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:宿主认领暂时失败时不本地重复提交,重试收到已发送后清理', async () => {
  let attempts = 0
  const harness = makeControllerHarness({
    autoSendDelayMs: 10,
    autoSendTickMs: 5,
    autoSendClaimImpl: async () => {
      attempts += 1
      if (attempts === 1) return errorResponse('宿主暂时不可用', 500)
      return jsonResponse({ owner: 'host', state: 'sent' })
    },
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length >= 2, 1500)
    await waitFor(() => harness.controller.getSnapshot().open === false)
    assert.deepEqual(harness.writes, [], '认领失败时不得抢先在本地提交')
    assert.equal(harness.actions.some(([kind]) => kind === 'submit'), false)
    assert.equal(harness.controller.getSnapshot().autoSendPending, false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:认领路由不存在按失败处理,不误用本地发送', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 10,
    autoSendTickMs: 5,
    autoSendClaimImpl: async () => errorResponse('Not Found', 404),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length >= 1, 1500)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(harness.writes, [])
    assert.equal(harness.actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:认领返回未知归属时停止自动发送并提示核对', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 10,
    autoSendTickMs: 5,
    autoSendClaimImpl: async () => jsonResponse({ owner: 'none', state: 'unknown' }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '原文', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.claimCalls.length === 1, 1500)
    await waitFor(() => harness.controller.getSnapshot().autoSendPending === false)
    assert.deepEqual(harness.writes, [])
    assert.equal(harness.actions.some(([kind]) => kind === 'submit'), false)
    assert.match(harness.controller.getSnapshot().error, /无法确认宿主自动发送状态/)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:自动发送过期未认领时手动发送先确认宿主,宿主已发则不重复', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
    autoSendClaimImpl: async () => jsonResponse({ owner: 'host', state: 'sent' }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.restore('s1', {
      version: 1,
      open: true,
      sessionId: 's1',
      phase: 'result',
      original: '原文',
      result: '扩写结果',
      baseDraft: '原文',
      jobId: 'job-manual-overdue',
      autoSendPending: true,
      autoSendDueAt: Date.now() - 1,
    }), true)
    assert.equal(harness.controller.attachComposer('s1', { inputActions: harness.inputActions }), true)
    assert.equal(await harness.controller.send(), true)
    await waitFor(() => harness.controller.getSnapshot().open === false, 1000)
    await waitFor(() => harness.claimCalls.length === 1, 1000)
    assert.equal(harness.claimCalls[0].jobId, 'job-manual-overdue')
    assert.deepEqual(harness.writes, [], '宿主已发送时手动发送不得再次写入提交')
    assert.equal(harness.actions.some(([kind]) => kind === 'submit'), false)
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:流错误后通知宿主取消自动发送,避免旧任务迟到代发', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
  })
  try {
    harness.controller.setConfig({ enabled: true })
    harness.controller.open('s1', {
      original: '流错误', phase: 'plain', inputActions: harness.inputActions,
    })
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'failed')
    const expandBody = JSON.parse(harness.requests.find((item) => item.url === '/api/context/expand').body)
    await waitFor(() => harness.cancelCalls.length === 1)
    assert.deepEqual(harness.cancelCalls[0], { jobId: expandBody.jobId, sessionId: 's1' })
    assert.equal(harness.controller.getSnapshot().jobId, '')
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:恢复扩写中收到宿主已自动发送后清理状态', async () => {
  const writes = []
  let submitted = 0
  const live = { draft: '原文', phase: 'plain', attachmentIds: [] }
  const semanticInput = {
    state: { getSnapshot: () => live },
    setDraft(value) {
      const text = typeof value === 'string' ? value : value.text
      writes.push(text)
      live.draft = text
    },
    submit() {
      submitted += 1
    },
  }
  const harness = makeControllerHarness({
    fetchImpl: async (url) => {
      if (url === '/api/context/expand') {
        return ndjsonResponse([lineEvent({ type: 'auto-sent' })])
      }
      throw new Error('unexpected fetch ' + url)
    },
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
    acquireInput: () => ({ input: semanticInput, release: () => {} }),
  })
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.restore('s1', {
      version: 1,
      open: true,
      phase: 'expanding',
      original: '原文',
      baseDraft: '原文',
      jobId: 'job-auto-sent-restore',
    }), true)
    await waitFor(() => harness.controller.getSnapshot().open === false)
    assert.equal(submitted, 0)
    assert.deepEqual(writes, [''])
  } finally {
    harness.controller.dispose()
  }
})

test('控制器:带附件的扩写请求不允许宿主代发并携带引用文本', async () => {
  const harness = makeControllerHarness({
    autoSendDelayMs: 100000,
    autoSendTickMs: 1000,
  })
  const live = {
    draft: '原文 @a.ts',
    phase: 'plain',
    attachmentIds: ['attachment-1'],
    occurrences: [{ clipboardText: '@a.ts', source: 'file', ref: 'a.ts', label: 'a.ts' }],
  }
  try {
    harness.controller.setConfig({ enabled: true })
    assert.equal(harness.controller.open('s1', {
      original: live.draft,
      phase: 'plain',
      inputActions: harness.inputActions,
      readComposer: () => live,
    }), true)
    harness.controller.expand()
    await waitFor(() => harness.controller.getSnapshot().phase === 'result')
    const body = JSON.parse(harness.requests.find((item) => item.url === '/api/context/expand').body)
    assert.equal(body.hostAutoSend, false, '浏览器附件无法交给宿主代发')
    assert.deepEqual(body.references, ['@a.ts'])
  } finally {
    harness.controller.dispose()
  }
})
