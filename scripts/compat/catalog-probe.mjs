// 模型目录探针的路径协商与判定:宿主 0.2.3-alpha.4 起把 session/modelCatalog
// RPC 改名为 models/catalog,旧路径 404。探针两条都打、新路径优先,命中即停;
// 页面 eval 源码由本模块单点构造(路径表、截断长度在这里),解析判定也在这里,
// run.mjs 与单测同源引用。不按版本号硬编码:未来再改名只改 CATALOG_PATHS。

// 探测顺序:新路径在前,旧路径回退
export const CATALOG_PATHS = ['models/catalog', 'session/modelCatalog']

// 注册判定依据的 provider(routableProviders 含它才算 provider 注册成功)
export const EXPECTED_PROVIDER = 'echo-openai'

// 响应体取证长度:失败时保留前 N 字符,够定位 404/错误体又不污染 result.json
export const SAMPLE_LIMIT = 200

function tryJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// 页面内探针源码:按 CATALOG_PATHS 顺序调用宿主 RPC,命中(返回 routableProviders
// 数组)即停。页面只采集 attempts,判定在 resolveCatalog 完成;fetch 桩可直接驱动
// 本字符串(单测),不经浏览器也能锁住三支行为。
export function catalogProbeEval({ paths = CATALOG_PATHS, sampleLimit = SAMPLE_LIMIT } = {}) {
  return `(async () => {
    const call = async (endpoint) => {
      const resp = await fetch('/api/' + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'diag-' + endpoint.replace('/', '-'), method: endpoint, path: '/api/' + endpoint, payload: { args: {} } }),
      })
      const text = await resp.text()
      let body = null
      try { body = JSON.parse(text) } catch { body = null }
      return { status: resp.status, rpcOk: typeof body?.result?.ok === 'boolean' ? body.result.ok : null, value: body?.result?.value, text }
    }
    const attempts = []
    for (const endpoint of ${JSON.stringify(paths)}) {
      const res = await call(endpoint)
      const value = res.value
      attempts.push({
        path: endpoint,
        status: res.status,
        rpcOk: res.rpcOk,
        routableProviders: Array.isArray(value?.routableProviders) ? value.routableProviders : null,
        failures: value?.failures ?? value?.modelErrors ?? null,
        // 非值形态(404 文本 / 错误体)按原文取证,成功形态取 value 序列化
        sample: (value === undefined || value === null ? res.text : JSON.stringify(value)).slice(0, ${sampleLimit}),
      })
      if (Array.isArray(value?.routableProviders)) break
    }
    const providers = await call('llm/listProviders')
    return JSON.stringify({ attempts, llmProviders: Array.isArray(providers.value) ? providers.value.map((p) => p?.id) : null })
  })()`
}

function normalizeAttempt(attempt) {
  return {
    path: typeof attempt?.path === 'string' ? attempt.path : '(未知路径)',
    status: Number.isInteger(attempt?.status) ? attempt.status : null,
    rpcOk: typeof attempt?.rpcOk === 'boolean' ? attempt.rpcOk : null,
    routableProviders: Array.isArray(attempt?.routableProviders) ? attempt.routableProviders : null,
    failures: attempt?.failures ?? null,
    sample: typeof attempt?.sample === 'string' ? attempt.sample.slice(0, SAMPLE_LIMIT) : '',
  }
}

// 解析 diag-catalog 步的 value(页面内 eval 产出的 JSON 字符串或已解析对象)。
// 命中 = 该路径返回 routableProviders 数组(空数组也是有效响应,只是没有可路由 provider);
// 两条都无有效响应 → path=null、registered=false,attempts 保留状态码与响应体前 N 字符。
export function resolveCatalog(stepValue) {
  const shape = typeof stepValue === 'string' ? tryJson(stepValue) : (stepValue ?? null)
  const rawAttempts = Array.isArray(shape?.attempts) ? shape.attempts : []
  const attempts = rawAttempts.map(normalizeAttempt)
  const hit = attempts.find((attempt) => attempt.routableProviders !== null) ?? null
  return {
    path: hit?.path ?? null,
    routableProviders: hit?.routableProviders ?? [],
    registered: (hit?.routableProviders ?? []).includes(EXPECTED_PROVIDER),
    attempts,
  }
}
