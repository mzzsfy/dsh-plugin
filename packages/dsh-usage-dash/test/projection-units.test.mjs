import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  createProjectionUnits,
  PROJECTION_ERROR_DISABLED,
  PROJECTION_ERROR_UNAVAILABLE,
} from '../src/projection-units.js'

const flush = () => new Promise((resolve) => setImmediate(resolve))

function makeHandle(key, read) {
  return {
    key,
    stateOf: (session) => read(session),
    dispose: async () => {},
  }
}

function makeHarness({ needs = { model: true, recent: true }, stateOf = () => ({ value: 1 }) } = {}) {
  const registrations = []
  const disposed = []
  const gates = []
  const projections = {
    register(definition) {
      const gate = gates.shift()
      if (gate) {
        const pending = gate.promise.then(() => {
          const handle = makeHandle(definition.key, stateOf)
          const dispose = handle.dispose
          handle.dispose = async () => { disposed.push(definition.key); await dispose() }
          registrations.push(handle)
          return handle
        })
        return pending
      }
      const handle = makeHandle(definition.key, stateOf)
      handle.dispose = async () => { disposed.push(definition.key) }
      registrations.push(handle)
      return Promise.resolve(handle)
    },
  }
  const config = { value: { statsLine: {} }, get() { return this.value } }
  const current = { ...needs }
  const ctx = {
    sessions: { get: () => undefined },
    sessionQuery: null,
  }
  const warnings = []
  const units = createProjectionUnits({
    ctx,
    projections,
    config,
    definitions: {
      model: { key: 'model' },
      recent: { key: 'recent' },
    },
    needsOf: () => current,
    logger: { warn: (message) => warnings.push(message) },
  })
  const deferRegistration = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    gates.push({ promise, resolve })
    return resolve
  }
  return { units, projections, config, current, ctx, registrations, disposed, warnings, deferRegistration }
}

test('Given 偏好要求两个投影 When sync Then 只注册一次,关闭后注销且不再注册', async () => {
  const h = makeHarness()
  h.units.sync()
  await flush()
  assert.deepEqual(h.registrations.map((handle) => handle.key).sort(), ['model', 'recent'])
  h.units.sync()
  await flush()
  assert.equal(h.registrations.length, 2)
  h.current.model = false
  h.current.recent = false
  h.units.sync()
  await flush()
  assert.deepEqual(h.disposed.sort(), ['model', 'recent'])
  h.units.sync()
  await flush()
  assert.equal(h.registrations.length, 2)
})

test('Given 投影已关闭 When 读取 Then 拒绝并标记 disabled', async () => {
  const h = makeHarness({ needs: { model: false, recent: false } })
  h.units.sync()
  await assert.rejects(h.units.read('model', 's1'), (error) => error.code === PROJECTION_ERROR_DISABLED)
  assert.equal(h.registrations.length, 0)
})

test('Given live 会话 When 读取 Then 用已注册 handle.stateOf 且不碰持久层', async () => {
  const h = makeHarness({ stateOf: () => ({ hours: {} }) })
  let observeCalls = 0
  h.ctx.sessions.get = (id) => (id === 'live' ? { header: { id: 'live' } } : undefined)
  h.ctx.sessionQuery = { observeSession: async () => { observeCalls += 1 } }
  h.units.sync()
  await flush()
  assert.deepEqual(await h.units.read('model', 'live'), { hours: {} })
  assert.equal(observeCalls, 0)
})

test('Given 冷会话 When 读取 Then 用 sessionQuery 观测并释放租约', async () => {
  const h = makeHarness()
  let disposed = 0
  let options = null
  h.ctx.sessionQuery = {
    async observeSession(id, opts) {
      options = { id, ...opts }
      return {
        data: { getState: (key) => ({ value: { key, cold: true }, meta: {}, error: null }) },
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  h.units.sync()
  await flush()
  assert.deepEqual(await h.units.read('model', 'cold'), { key: 'model', cold: true })
  assert.equal(disposed, 1)
  assert.deepEqual(options, { id: 'cold', signal: undefined, projectionMode: 'none' })
})

test('Given 冷会话折叠失败 When 读取 Then 收口为 unavailable 不泄露内部错误', async () => {
  const h = makeHarness()
  let disposed = 0
  h.ctx.sessionQuery = {
    async observeSession() {
      return {
        data: { getState: () => ({ value: undefined, meta: { error: new Error('fold boom') }, error: new Error('fold boom') }) },
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  h.units.sync()
  await flush()
  await assert.rejects(h.units.read('model', 'cold'), (error) => error.code === PROJECTION_ERROR_UNAVAILABLE)
  assert.equal(disposed, 1)
})

test('Given 观测层报会话不存在 When 读取 Then 保留原始错误码供路由映射', async () => {
  const h = makeHarness()
  h.ctx.sessionQuery = {
    async observeSession() {
      const error = new Error('missing')
      error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
      throw error
    },
  }
  h.units.sync()
  await flush()
  await assert.rejects(h.units.read('model', 'missing'), (error) => error.code === 'SESSION_QUERY_SESSION_NOT_FOUND')
})

test('Given 注册异步且偏好快速开关 When 旧注册迟到 Then 释放旧句柄并保留最新句柄', async () => {
  const h = makeHarness({ needs: { model: false, recent: false } })
  const resolveFirst = h.deferRegistration()
  const resolveSecond = h.deferRegistration()
  h.current.model = true
  h.units.sync()
  h.current.model = false
  h.units.sync()
  h.current.model = true
  h.units.sync()
  resolveSecond()
  await flush()
  assert.equal(h.registrations.length, 1)
  assert.deepEqual(h.disposed, [])
  await flush()
  resolveFirst()
  await flush()
  assert.deepEqual(h.disposed, ['model'])
  assert.equal(h.registrations.length, 2)
  h.ctx.sessions.get = () => ({ header: {} })
  assert.deepEqual(await h.units.read('model', 'live'), { value: 1 })
})

test('Given 注册失败 When 读取 Then 报 unavailable 并记录告警', async () => {
  const h = makeHarness()
  h.projections.register = () => Promise.reject(new Error('register boom'))
  h.units.sync()
  await flush()
  await assert.rejects(h.units.read('model', 'live'), (error) => error.code === PROJECTION_ERROR_UNAVAILABLE)
  assert.ok(h.warnings.some((line) => line.includes('register boom')))
})

test('Given dispose When 再次 sync/read Then 不再注册且拒绝读取', async () => {
  const h = makeHarness()
  h.units.sync()
  await flush()
  h.units.dispose()
  await flush()
  assert.deepEqual(h.disposed.sort(), ['model', 'recent'])
  h.units.sync()
  await flush()
  assert.equal(h.registrations.length, 2)
  await assert.rejects(h.units.read('model', 'live'), (error) => error.code === PROJECTION_ERROR_DISABLED)
})
