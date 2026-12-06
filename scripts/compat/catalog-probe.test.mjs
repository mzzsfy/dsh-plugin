// diag-catalog 双路径:页面探针源码经 fetch 桩端到端跑三支行为(新路径命中 /
// 旧路径回退 / 双失败),外加判定层的取证截断与缺 provider 形态。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CATALOG_PATHS, EXPECTED_PROVIDER, SAMPLE_LIMIT, catalogProbeEval, resolveCatalog } from './catalog-probe.mjs'

const CATALOG_FIXTURE = {
  default: { provider: 'echo-openai', model: 'echo-model' },
  routableProviders: ['echo-openai', 'echo-anthropic'],
  groups: [{ id: 'echo-openai', models: [{ id: 'echo-model' }] }],
  failures: [],
}

// 宿主 RPC 桩:按 method 返回响应,并记录实际调用顺序
function stubFetch(routes) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = JSON.parse(init.body).method
    calls.push(method)
    const route = routes[method] ?? { status: 404, body: 'not found' }
    return { status: route.status, text: async () => (typeof route.body === 'string' ? route.body : JSON.stringify(route.body)) }
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

async function runProbeEval(routes) {
  const stub = stubFetch(routes)
  try {
    const raw = await new Function(`return ${catalogProbeEval()}`)()
    return { stepValue: JSON.parse(raw), calls: stub.calls }
  } finally {
    stub.restore()
  }
}

const okCatalog = (value = CATALOG_FIXTURE) => ({ status: 200, body: { type: 'client-response', result: { ok: true, value } } })
const notFound = { status: 404, body: 'not found' }

test('常量:新路径在前,预期 provider 与取证上限固定', () => {
  assert.deepEqual(CATALOG_PATHS, ['models/catalog', 'session/modelCatalog'])
  assert.equal(EXPECTED_PROVIDER, 'echo-openai')
  assert.equal(SAMPLE_LIMIT, 200)
})

test('alpha.4 形态:新路径 200 命中即停,只产生一条 attempt,判定为新路径', async () => {
  const { stepValue, calls } = await runProbeEval({
    'models/catalog': okCatalog(),
    'session/modelCatalog': okCatalog(),
    'llm/listProviders': { status: 200, body: { result: { ok: true, value: [{ id: 'echo-openai' }] } } },
  })
  assert.deepEqual(calls, ['models/catalog', 'llm/listProviders'])
  assert.deepEqual(stepValue.attempts.map((a) => [a.path, a.status, a.routableProviders]), [
    ['models/catalog', 200, ['echo-openai', 'echo-anthropic']],
  ])
  assert.deepEqual(stepValue.llmProviders, ['echo-openai'])
  const resolved = resolveCatalog(stepValue)
  assert.equal(resolved.path, 'models/catalog')
  assert.equal(resolved.registered, true)
})

test('rc.5 形态:新路径 404 后回退旧路径,判定为旧路径且注册成立', async () => {
  const { stepValue, calls } = await runProbeEval({
    'models/catalog': notFound,
    'session/modelCatalog': okCatalog(),
  })
  assert.deepEqual(calls, ['models/catalog', 'session/modelCatalog', 'llm/listProviders'])
  assert.deepEqual(stepValue.attempts.map((a) => [a.path, a.status]), [
    ['models/catalog', 404],
    ['session/modelCatalog', 200],
  ])
  assert.equal(stepValue.attempts[0].sample, 'not found')
  const resolved = resolveCatalog(stepValue)
  assert.equal(resolved.path, 'session/modelCatalog')
  assert.equal(resolved.registered, true)
})

test('双路径失败:两条状态码与响应体取样都在,providerRegistered 为 false', async () => {
  const { stepValue } = await runProbeEval({
    'models/catalog': notFound,
    'session/modelCatalog': { status: 404, body: '会'.repeat(400) },
  })
  assert.deepEqual(stepValue.attempts.map((a) => [a.path, a.status]), [
    ['models/catalog', 404],
    ['session/modelCatalog', 404],
  ])
  assert.equal(stepValue.attempts[1].sample, '会'.repeat(SAMPLE_LIMIT))
  const resolved = resolveCatalog(stepValue)
  assert.equal(resolved.path, null)
  assert.equal(resolved.registered, false)
})

test('HTTP 200 但 result.ok=false:不算命中,按错误体取证并继续回退', async () => {
  const { stepValue } = await runProbeEval({
    'models/catalog': { status: 200, body: { type: 'client-response', result: { ok: false, error: { code: 'not-found' } } } },
    'session/modelCatalog': okCatalog(),
  })
  assert.deepEqual(stepValue.attempts.map((a) => [a.path, a.status, a.rpcOk]), [
    ['models/catalog', 200, false],
    ['session/modelCatalog', 200, true],
  ])
  assert.equal(resolveCatalog(stepValue).path, 'session/modelCatalog')
})

test('命中但缺预期 provider:path 有值而 registered 为 false(不伪装成失败路径)', async () => {
  const { stepValue } = await runProbeEval({
    'models/catalog': okCatalog({ routableProviders: ['echo-anthropic'], failures: [] }),
  })
  const resolved = resolveCatalog(stepValue)
  assert.equal(resolved.path, 'models/catalog')
  assert.equal(resolved.registered, false)
})

test('空目录形态:数组为空即有效命中,registered 为 false', async () => {
  const { stepValue } = await runProbeEval({ 'models/catalog': okCatalog({ routableProviders: [] }) })
  const resolved = resolveCatalog(stepValue)
  assert.equal(resolved.path, 'models/catalog')
  assert.equal(resolved.registered, false)
})

test('provider 列表非数组时不抛错,attempts 仍完整', async () => {
  const { stepValue } = await runProbeEval({
    'models/catalog': okCatalog(),
    'llm/listProviders': { status: 200, body: { result: { ok: true, value: { ids: ['echo-openai'] } } } },
  })
  assert.equal(stepValue.llmProviders, null)
  assert.equal(resolveCatalog(stepValue).registered, true)
})

test('步值缺失或损坏:无命中、无异常', () => {
  for (const value of [undefined, '', '{not-json', '{}', { attempts: 'x' }]) {
    const resolved = resolveCatalog(value)
    assert.equal(resolved.path, null)
    assert.equal(resolved.registered, false)
    assert.deepEqual(resolved.attempts, [])
  }
})
