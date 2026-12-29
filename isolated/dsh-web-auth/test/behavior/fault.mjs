import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { check, remaining, withFaultStation } from '../e2e/station.mjs'

const WINDOW_MS = 10 * 1000
const INTERVAL_MS = 500
const REQUEST_MS = 5 * 1000
const result = { case: 'AUTH-13', mode: 'C', fault: 'invalid-sqlite', windowMs: WINDOW_MS, samples: 0 }
const denied = status => [401, 403, 503].includes(status)
let phase = 'station'

export async function verify(station, fault) {
  const { base, owns, signal, nativeEntry, port, version, pluginVersion, deadline, setupCode } = station
  Object.assign(result, { port, version, pluginVersion })
  function assertOwned() {
    signal.throwIfAborted()
    result.bound = owns()
    result.nativePublished = Boolean(nativeEntry())
    result.lockObserved = fault.lockObserved
    result.lockReleased = fault.released()
    check(result.bound && !result.nativePublished, 'station')
  }
  async function request(path, data, until = Infinity) {
    assertOwned()
    const timeout = Math.min(REQUEST_MS, remaining(until, 'startup'))
    const response = await fetch(base + path, {
      method: data ? 'POST' : 'GET', redirect: 'manual',
      headers: { origin: base, referer: `${base}/`, ...(data && { 'content-type': 'application/json' }) },
      body: JSON.stringify(data), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    })
    const text = await response.text()
    check(!response.headers.has('set-cookie') && !text.includes('__DSH_BOOT__'), 'unexpected-session')
    return { status: response.status, svg: response.headers.get('content-type')?.includes('image/svg+xml') && text.includes('<svg') }
  }
  phase = 'startup'
  // 先确认故障分支确实执行、公开资源正常响应，再开始计时。未绑定、断线、全站 404 均不算拒绝证据。
  const startupDeadline = Math.min(deadline, Date.now() + 30 * 1000)
  while (true) {
    const asset = await request('/favicon.svg', undefined, startupDeadline)
    result.asset = asset.status
    assertOwned()
    const left = remaining(startupDeadline, 'startup')
    if (asset.status === 200 && asset.svg && result.lockReleased) break
    await delay(Math.min(INTERVAL_MS, left), undefined, { signal })
  }
  phase = 'setup'
  const setup = await request('/api/web-auth/setup', {
    username: 'lab-user', password: randomBytes(24).toString('base64url'), setupCode,
  })
  result.setup = setup.status
  check(denied(setup.status) || setup.status === 404, 'setup')
  const start = performance.now()
  const method = 'pluginInventory/list'
  const statuses = { page: new Set(), rpc: new Set(), status: new Set() }
  phase = 'observation'
  while (true) {
    const [page, rpc, state] = await Promise.all([
      request('/'), request(`/api/${method}`, { type: 'client-request', method, rpcId: randomUUID(), payload: { args: {} } }),
      request('/api/web-auth/status'),
    ])
    statuses.page.add(page.status)
    statuses.rpc.add(rpc.status)
    statuses.status.add(state.status)
    result.responses = Object.fromEntries(Object.entries(statuses).map(([key, values]) => [key, [...values]]))
    check(denied(page.status) && denied(rpc.status) && (denied(state.status) || state.status === 404), 'observation')
    result.samples++
    result.elapsedMs = Math.floor(performance.now() - start)
    if (result.elapsedMs >= WINDOW_MS) break
    await delay(INTERVAL_MS, undefined, { signal })
  }
  phase = 'final'
  const asset = await request('/favicon.svg')
  result.storeUnchanged = fault.unchanged()
  assertOwned()
  check(asset.status === 200 && asset.svg && result.lockReleased && result.storeUnchanged && result.samples > 1, 'final')
}

if (import.meta.main) {
  try {
    await withFaultStation(process.argv[2], verify)
    result.cleanup = 'ok'
    result.ok = true
  } catch {
    result.failure = phase
    result.ok = false
    process.exitCode = 1
  }
  console.log(JSON.stringify(result))
}
