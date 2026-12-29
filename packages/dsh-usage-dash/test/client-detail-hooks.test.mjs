import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const ENDPOINTS = { sessionRecent: 'session-recent', sessionModels: 'session-models' }
const flush = () => new Promise((resolve) => setImmediate(resolve))

function extractFunction(name) {
  const source = CLIENT_BODY
  const start = source.indexOf(`    function ${name}(`)
  assert.ok(start >= 0, `找不到 ${name}`)
  let depth = 0
  let quote = ''
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = ''
      continue
    }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue }
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`无法闭合 ${name}`)
}

const SESSION_DETAIL_SOURCE = extractFunction('useSessionDetail')
const SESSION_MODELS_SOURCE = extractFunction('useSessionModelsDetail')
const sessionDetailQueryOf = (params) => {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && value !== '') query.set(key, value)
  }
  return query.toString()
}

const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
  && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))

function hookHarness(source, name) {
  const states = []
  const calls = []
  let pendingEffect = null
  let effectDeps = null
  let cleanup = null

  const requestGet = (url, options) => {
    const call = { url, signal: options?.signal, resolve: null }
    call.promise = new Promise((resolve) => { call.resolve = resolve })
    calls.push(call)
    return call.promise
  }

  return {
    calls,
    render(args) {
      let cursor = 0
      const useState = (init) => {
        const slot = cursor++
        if (!(slot in states)) states[slot] = typeof init === 'function' ? init() : init
        const set = (next) => {
          states[slot] = typeof next === 'function' ? next(states[slot]) : next
        }
        return [states[slot], set]
      }
      pendingEffect = null
      const useEffect = (fn, deps) => { pendingEffect = { fn, deps } }
      const hook = new Function(
        'useState', 'useEffect', 'sessionDetailQueryOf', 'requestGet', 'ENDPOINTS',
        `${source}\nreturn ${name}`,
      )(useState, useEffect, sessionDetailQueryOf, requestGet, ENDPOINTS)
      const result = hook(...args)
      if (pendingEffect && (!effectDeps || !sameDeps(effectDeps, pendingEffect.deps))) {
        cleanup?.()
        effectDeps = pendingEffect.deps
        cleanup = pendingEffect.fn()
      }
      return result
    },
    unmount() {
      cleanup?.()
      cleanup = null
    },
  }
}

const urlParams = (url) => new URL(`http://test/${url}`).searchParams
const callOf = (calls, id, root) => calls.find((call) => {
  const params = urlParams(call.url)
  return params.get('sessionId') === id && (root === undefined || params.get('rootSessionId') === root)
})

test('Given 打开会话明细 When 取数完成 Then 先 loading 后 ready,同参数不重复请求', async () => {
  const h = hookHarness(SESSION_DETAIL_SOURCE, 'useSessionDetail')
  const args = [ENDPOINTS.sessionRecent, { sessionId: 'A' }, '1']
  assert.equal(h.render(args).status, 'loading')
  assert.equal(h.calls.length, 1)
  assert.equal(urlParams(h.calls[0].url).get('sessionId'), 'A')
  h.calls[0].resolve({ ok: true, value: { rows: [{ turn: 0 }], open: null } })
  await flush()
  const ready = h.render(args)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.data.rows.length, 1)
  assert.equal(h.calls.length, 1)
})

test('Given 会话切换 When 旧请求迟到 Then 旧响应丢弃且旧请求被取消', async () => {
  const h = hookHarness(SESSION_DETAIL_SOURCE, 'useSessionDetail')
  const first = [ENDPOINTS.sessionRecent, { sessionId: 'A' }, '1']
  h.render(first)
  const oldCall = h.calls[0]
  const switched = h.render([ENDPOINTS.sessionRecent, { sessionId: 'B' }, '1'])
  assert.equal(switched.status, 'loading')
  assert.equal(switched.data, null)
  assert.equal(oldCall.signal.aborted, true)
  assert.equal(h.calls.length, 2)
  oldCall.resolve({ ok: true, value: { rows: [{ turn: 9 }], open: null } })
  await flush()
  assert.equal(h.render([ENDPOINTS.sessionRecent, { sessionId: 'B' }, '1']).data, null)
  h.calls[1].resolve({ ok: true, value: { rows: [{ turn: 2 }], open: null } })
  await flush()
  const ready = h.render([ENDPOINTS.sessionRecent, { sessionId: 'B' }, '1'])
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.data.rows.map((row) => row.turn), [2])
})

test('Given 摘要推进 When 重新取数 Then 保留旧数据显示 refreshing,失败则标记 error', async () => {
  const h = hookHarness(SESSION_DETAIL_SOURCE, 'useSessionDetail')
  const base = [ENDPOINTS.sessionRecent, { sessionId: 'A' }]
  h.render([...base, '1'])
  h.calls[0].resolve({ ok: true, value: { rows: [{ turn: 1 }], open: null } })
  await flush()
  h.render([...base, '2'])
  const second = h.render([...base, '2'])
  assert.equal(second.status, 'refreshing')
  assert.deepEqual(second.data.rows.map((row) => row.turn), [1])
  h.calls[1].resolve({ ok: false, message: '失败' })
  await flush()
  const failed = h.render([...base, '2'])
  assert.equal(failed.status, 'error')
  assert.equal(failed.error, '失败')
})

test('Given 弹窗卸载 When 取数未回 Then 取消请求且不再更新', async () => {
  const h = hookHarness(SESSION_DETAIL_SOURCE, 'useSessionDetail')
  const args = [ENDPOINTS.sessionRecent, { sessionId: 'A' }, '1']
  h.render(args)
  const call = h.calls[0]
  h.unmount()
  assert.equal(call.signal.aborted, true)
  call.resolve({ ok: true, value: { rows: [{ turn: 1 }], open: null } })
  await flush()
  h.unmount()
  assert.equal(h.render(args).status, 'loading')
})

test('Given 费用面板打开 When 取当期与子代理小时 Then 逐个按会话请求并汇总 hours', async () => {
  const h = hookHarness(SESSION_MODELS_SOURCE, 'useSessionModelsDetail')
  const args = ['A', ['B', 'C'], 'rev-1']
  assert.equal(h.render(args).status, 'loading')
  assert.deepEqual(h.calls.map((call) => urlParams(call.url).get('sessionId')).sort(), ['A', 'B', 'C'])
  for (const call of h.calls) {
    const id = urlParams(call.url).get('sessionId')
    assert.equal(urlParams(call.url).get('rootSessionId'), 'A')
    call.resolve({ ok: true, value: { hours: [{ model: `m-${id}`, time: 1 }] } })
  }
  await flush()
  const ready = h.render(args)
  assert.equal(ready.status, 'ready')
  assert.deepEqual(Object.keys(ready.hours).sort(), ['A', 'B', 'C'])
  assert.equal(ready.hours.B[0].model, 'm-B')
  assert.deepEqual(ready.failed, [])
})

test('Given 汇总取数连续推进 When 第二次请求中 Then 保留旧 hours 且失败子会话单独标记', async () => {
  const h = hookHarness(SESSION_MODELS_SOURCE, 'useSessionModelsDetail')
  const base = ['A', ['B']]
  h.render([...base, 'rev-1'])
  h.calls[0].resolve({ ok: true, value: { hours: [{ model: 'm-A', time: 1 }] } })
  h.calls[1].resolve({ ok: true, value: { hours: [{ model: 'm-B', time: 1 }] } })
  await flush()
  h.render([...base, 'rev-2'])
  const refreshing = h.render([...base, 'rev-2'])
  assert.equal(refreshing.status, 'refreshing')
  assert.equal(refreshing.hours.A[0].model, 'm-A')
  const second = h.calls.slice(2)
  second.find((call) => urlParams(call.url).get('sessionId') === 'A')
    .resolve({ ok: true, value: { hours: [{ model: 'm-A2', time: 2 }] } })
  second.find((call) => urlParams(call.url).get('sessionId') === 'B')
    .resolve({ ok: false, message: 'sub failed' })
  await flush()
  const ready = h.render([...base, 'rev-2'])
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.failed, ['B'])
  assert.equal(ready.hours.A[0].model, 'm-A2')
})

test('Given 根会话取数失败 When 完成 Then 面板进入 error,子会话失败不阻挡根数据', async () => {
  const rootFail = hookHarness(SESSION_MODELS_SOURCE, 'useSessionModelsDetail')
  rootFail.render(['A', ['B'], 'rev-1'])
  callOf(rootFail.calls, 'A').resolve({ ok: false, message: 'root failed' })
  callOf(rootFail.calls, 'B').resolve({ ok: true, value: { hours: [] } })
  await flush()
  const failed = rootFail.render(['A', ['B'], 'rev-1'])
  assert.equal(failed.status, 'error')
  assert.equal(failed.error, 'root failed')

  const subFail = hookHarness(SESSION_MODELS_SOURCE, 'useSessionModelsDetail')
  subFail.render(['A', ['B'], 'rev-1'])
  callOf(subFail.calls, 'A').resolve({ ok: true, value: { hours: [{ model: 'm-A' }] } })
  callOf(subFail.calls, 'B').resolve({ ok: false, message: 'sub' })
  await flush()
  const ready = subFail.render(['A', ['B'], 'rev-1'])
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.failed, ['B'])
})

test('Given 费用面板切会话 When 旧汇总迟到 Then 旧响应丢弃且旧请求取消', async () => {
  const h = hookHarness(SESSION_MODELS_SOURCE, 'useSessionModelsDetail')
  h.render(['A', ['B'], 'rev-1'])
  const oldCalls = [...h.calls]
  const switched = h.render(['X', ['Y'], 'rev-1'])
  assert.equal(switched.status, 'loading')
  assert.deepEqual(switched.hours, {})
  assert.ok(oldCalls.every((call) => call.signal.aborted))
  for (const call of oldCalls) call.resolve({ ok: true, value: { hours: [{ model: 'old' }] } })
  await flush()
  const still = h.render(['X', ['Y'], 'rev-1'])
  assert.equal(still.status, 'loading')
  assert.deepEqual(still.hours, {})
})
