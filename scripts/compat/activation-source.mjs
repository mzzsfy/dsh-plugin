// activation 观测源:按优先级读取"插件是否全 live"与"manifest 依赖 findings"。
// 宿主 0.3.0-alpha.1 起拒绝装载 dshmarket(peer 版本跨度),/dsh-market/installed 恒 404,
// 故补一个宿主自带的只读源 pluginInventory/list(Loader 投影,两版本都可调用)。
//
// findings 口径(2026-12-12 拍板):dsh-market 的 diagnostics 是唯一含 findings 的面,
// 宿主清单面不产出 findings。因此插件清单源声明 findingsAvailable=false,findingsCount=-1,
// 判定只判 liveAll;dsh-market 面照旧给真值并保持 findingsCount===0 硬门槛。
import { randomUUID } from 'node:crypto'
import { probeActivation } from './activation-probe.mjs'

const FETCH_TIMEOUT_MS = 10 * 1000
// 响应体取证长度:失败时保留前 N 字够定位路由/协议问题,又不把整份清单塞进 result.json
const BODY_SAMPLE_CHARS = 200
const LIVE_PHASE = 'active'
// findings 不可得的哨兵值:不可得 ≠ 零发现,不得写成 0
export const FINDINGS_UNAVAILABLE = -1

// 源清单,顺序即优先级。dsh-market 在前保持 0.2 的既有结论可复现;
// hasFindings 是源的静态属性(该面是否产出 manifest 依赖 findings),不是版本判定。
export const ACTIVATION_SOURCE_TABLE = [
  { name: 'dsh-market', hasFindings: true },
  { name: 'plugin-inventory', hasFindings: false },
]
export const ACTIVATION_SOURCES = ACTIVATION_SOURCE_TABLE.map((source) => source.name)

const sourceAttempt = (source, ok, detail) => ({ source, ok, ...detail })

// dshmarket 路由:/dsh-market/installed 给出 activation 与 diagnostics。
// pollMs/maxAttempts 用于让"路由缺席"在有限轮内判定不可用,而不是按稳态轮询耗尽
async function readDshMarket({ base, token, cookie, bundleNames, workDir, poll, timeoutMs }) {
  const seen = await probeActivation({ base, token, cookie, bundleNames, workDir, timeoutMs, ...poll })
  return {
    // 路由缺席(404)与"路由在但没给出证据"都是不可用,降级到下一个源
    hit: seen.status === 200 && Array.isArray(seen.apiShape) && seen.apiShape.includes('activation'),
    result: {
      liveAll: seen.liveAll,
      notLive: seen.notLive,
      live: seen.live,
      findingsAvailable: seen.findingsAvailable,
      findingsCount: seen.findingsCount,
      findingsSample: seen.findingsSample,
      auth: seen.auth,
      status: seen.status,
      bodySample: seen.bodySample,
    },
  }
}

// 宿主 Loader 清单 RPC:连接层信封 { type:'client-request', rpcId, method, payload:{ args } }
// 两版本共用同一载体(dsh-client-connection 的 /api 共享通道 + dsh-api-gateway 分发)
async function callInventoryRpc({ base, cookie, timeoutMs }) {
  const endpoint = 'pluginInventory/list'
  const body = { type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: {} } }
  try {
    const res = await fetch(`${base}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: base, referer: `${base}/` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    // 拒绝状态已确定，错误页断流也不能变成可重试的网络失败。
    const text = res.status === 200 ? await res.text() : await res.text().catch(() => '')
    return { status: res.status, text }
  } catch (error) {
    return { status: 0, text: '', error: error.cause?.code ?? error.name }
  }
}

function parseInventory(text) {
  try {
    const body = JSON.parse(text)
    if (body?.result?.ok !== true) return null
    const entries = body.result.value?.entries
    return Array.isArray(entries) ? entries : null
  } catch {
    return null
  }
}

// 文件兜底不适用:profile 的 package.json 只声明"本想装载"的 bundles,含宿主基座与
// dshmarket;按文件面判 live 会把"环境拒绝装载"错记成"插件未 live"。失败原因归 boot.log。

async function readPluginInventory({ base, cookie, bundleNames, timeoutMs }) {
  // 只读清单仅在未取得 HTTP 响应时重试一次，业务失败与明确的 HTTP 错误不重试。
  let res = await callInventoryRpc({ base, cookie, timeoutMs })
  if (res.status === 0) res = await callInventoryRpc({ base, cookie, timeoutMs })
  if (res.error) return { hit: false, result: { status: 0, error: res.error } }
  const entries = res.status === 200 ? parseInventory(res.text) : null
  if (entries === null) return { hit: false, result: { status: res.status, bodySample: res.text.slice(0, BODY_SAMPLE_CHARS) } }

  // 同一条目子路径(如 @mzzsfy/dsh-shell-select/web)同样证明该包在跑
  const livePackages = new Set()
  const failed = []
  for (const entry of entries) {
    if (entry?.fiberPhase !== LIVE_PHASE) continue
    const name = String(entry.moduleName ?? '')
    const owner = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]
    livePackages.add(owner)
  }
  for (const entry of entries) {
    if (entry?.fiberPhase === 'failed') failed.push({ moduleName: entry.moduleName, diagnostic: String(entry.diagnostic ?? '').slice(0, BODY_SAMPLE_CHARS) })
  }
  // 期望集只取调用方给出的 bundle:profile 声明里的宿主基座与被拒装载的 dshmarket
  // 不是被测对象,纳入会把"环境拒绝"错记成"插件未 live"
  const live = bundleNames.filter((name) => livePackages.has(name))
  const notLive = bundleNames.filter((name) => !livePackages.has(name))
  return {
    hit: true,
    result: {
      liveAll: notLive.length === 0,
      notLive,
      live,
      // Loader 清单是"是否在跑"的投影,不含 manifest 依赖检查结果
      findingsAvailable: false,
      findingsCount: FINDINGS_UNAVAILABLE,
      findingsSample: [],
      failedEntries: failed,
      entriesCount: entries.length,
      status: res.status,
    },
  }
}

const SOURCE_READERS = {
  'dsh-market': readDshMarket,
  'plugin-inventory': readPluginInventory,
}

/**
 * 按优先级读取 activation 终态。首个给出证据的源胜出,source 记录实际使用的源;
 * findingsAvailable 标明该源是否产出 findings。全部失败时返回 liveAll=false /
 * findingsAvailable=false / findingsCount=-1 并附 attempts,不抛错、不静默通过。
 * @param {{base:string, token?:string, cookie?:string, bundleNames:string[], workDir:string,
 *   sources?:string[], timeoutMs?:number,
 *   pollMs?:number, maxAttempts?:number}} input
 * @returns {Promise<{liveAll:boolean, findingsAvailable:boolean, findingsCount:number,
 *   live:string[], notLive:string[], source:string|null, attempts:Array<object>}>}
 */
export async function readActivation({
  base, token = '', cookie = '', bundleNames, workDir,
  sources = ACTIVATION_SOURCES, timeoutMs = FETCH_TIMEOUT_MS,
  pollMs, maxAttempts,
}) {
  const poll = { ...pollMs === undefined ? {} : { pollMs }, ...maxAttempts === undefined ? {} : { maxAttempts } }
  const attempts = []
  for (const source of sources) {
    const reader = SOURCE_READERS[source]
    if (reader === undefined) {
      attempts.push(sourceAttempt(source, false, { reason: 'unknown-source' }))
      continue
    }
    let outcome
    try {
      outcome = await reader({ base, token, cookie, bundleNames, workDir, timeoutMs, poll })
    } catch (error) {
      attempts.push(sourceAttempt(source, false, { reason: 'threw', message: String(error?.message ?? error) }))
      continue
    }
    if (outcome.hit !== true) {
      const { status = 0, bodySample = '', error } = outcome.result ?? {}
      attempts.push(sourceAttempt(source, false, { reason: 'no-evidence', status, bodySample, ...(error && { error }) }))
      continue
    }
    attempts.push(sourceAttempt(source, true, { status: outcome.result.status ?? 0 }))
    return { ...outcome.result, source, attempts }
  }
  return {
    liveAll: false,
    notLive: [...bundleNames],
    live: [],
    findingsAvailable: false,
    findingsCount: FINDINGS_UNAVAILABLE,
    findingsSample: [],
    source: null,
    attempts,
  }
}

/**
 * L3 单包观测面:与 run.mjs 共用同一 readActivation 源链(dsh-market → 宿主清单),
 * 期望集只含被测包、轮询只一轮(单包机检在浏览器侧已等页面稳定)。findings 口径与
 * 判定分支由源声明决定,不在 l3 侧另立一套;全源失败返回 source=null + attempts。
 * @param {{base:string, token?:string, cookie?:string, pkg:string, workDir:string}} input
 */
export async function readL3Activation({ base, token = '', cookie = '', pkg, workDir }) {
  return readActivation({
    base,
    token,
    cookie,
    bundleNames: [pkg],
    workDir,
    pollMs: 0,
    maxAttempts: 1,
  })
}
