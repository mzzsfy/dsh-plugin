// node isolated/dsh-web-auth/test/e2e/run.mjs --mode A|B|C [--host-dir .compat/.../dsh-host]
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import WebSocket from 'ws'
import { check, remaining, waitForNativeToken, withStation } from './station.mjs'

const IO_MS = 15 * 1000
const KNOWN_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'ENOENT', 'EPERM', 'EACCES', 'ERR_INVALID_ARG_TYPE', 'ERR_MODULE_NOT_FOUND'])
const RPC = 'pluginInventory/list'
const MUX = '/api/remote.mux'
const report = { started: new Date().toISOString(), platform: process.platform, node: process.version, results: [] }
let phase = 'arguments'
let progress = false

function stage(name) {
  phase = name
  if (progress) console.error(`[e2e] ${phase}`)
}

// 只记录显式挑选的状态，不保留请求体、响应内容、凭据、URL 或原始错误。
function record(observed, expected) {
  const verdict = expected === undefined ? 'observed' : expected ? 'pass' : 'fail'
  report.results.push({ case: phase, ...observed, verdict })
  check(verdict !== 'fail', phase)
}

function requireHost(station) {
  station.signal.throwIfAborted()
  check(station.owns(), 'host-not-owned')
}

async function http(station, path, { cookie, data, deadline = Infinity } = {}) {
  requireHost(station)
  const { base } = station
  const target = new URL(path, base)
  check(target.origin === base, 'unexpected-origin')
  const response = await fetch(target, {
    redirect: 'manual', method: data === undefined ? 'GET' : 'POST',
    headers: { origin: base, referer: `${base}/`, ...(cookie && { cookie }),
      ...(data !== undefined && { 'content-type': 'application/json' }) },
    body: JSON.stringify(data), signal: AbortSignal.any([station.signal,
      AbortSignal.timeout(Math.min(IO_MS, remaining(deadline, 'ready-timeout')))]),
  })
  const text = await response.text()
  let json
  if (response.headers.get('content-type')?.includes('application/json')) {
    try { json = JSON.parse(text) } catch { /* 非法 JSON 不能充当业务成功 */ }
  }
  const location = response.headers.get('location')
  const to = location && new URL(location, base)
  return {
    status: response.status, json,
    cookie: response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; '),
    boot: text.includes('__DSH_BOOT__'), login: to?.origin === base && to.pathname === '/login',
    noStore: response.headers.get('cache-control')?.includes('no-store') === true,
  }
}

function rpcEnvelope() {
  return { type: 'client-request', rpcId: randomUUID(), method: RPC, payload: { args: {} } }
}

function rpcOk(json, rpcId, plugin) {
  const entries = json?.result?.value?.entries
  return json?.type === 'server-response' && json.rpcId === rpcId && json.result?.ok === true &&
    Array.isArray(entries) && entries.length > 0 && (!plugin || entries.some(row =>
      row.fiberPhase === 'active' && (row.moduleName === plugin || row.moduleName?.startsWith(`${plugin}/`))))
}

async function mux(station, cookie, deadline = Infinity) {
  requireHost(station)
  const streamId = randomUUID()
  const timeout = Math.min(IO_MS, remaining(deadline, 'ready-timeout'))
  const socket = new WebSocket(`${station.base.replace('http:', 'ws:')}${MUX}`, {
    origin: station.base, headers: cookie ? { cookie } : {}, handshakeTimeout: timeout, followRedirects: false,
  })
  let timer, abort
  try {
    return await new Promise((resolve, reject) => {
      // 构造期间也可能越界，提前接住终止握手时的异步错误。
      socket.on('error', reject)
      abort = () => reject(station.signal.reason)
      station.signal.throwIfAborted()
      station.signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => reject(new Error('mux-timeout')), Math.min(timeout, remaining(deadline, 'ready-timeout')))
      socket.once('close', () => reject(new Error('mux-closed')))
      socket.once('unexpected-response', (_req, res) => {
        res.resume()
        resolve({ ws: res.statusCode, ready: false })
      })
      socket.once('open', () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } })))
      socket.once('message', data => {
        try {
          const frame = JSON.parse(data.toString())
          resolve({ ws: 101, ready: frame.type === 'item' && frame.streamId === streamId &&
            frame.value?.type === 'ready' && Boolean(frame.value.clientId) })
        } catch (error) { reject(error) }
      })
    })
  } finally {
    clearTimeout(timer)
    station.signal.removeEventListener('abort', abort)
    socket.terminate()
  }
}

async function observe(station, label, cookie, allowed) {
  stage(`${label}:page`)
  const page = await http(station, '/', { cookie })
  const deniedPage = [401, 403].includes(page.status) || (page.status >= 300 && page.status < 400 && page.login)
  record({ status: page.status, boot: page.boot, loginRedirect: page.login }, allowed === undefined ? undefined :
    allowed ? page.status === 200 && page.boot : deniedPage && !page.boot)
  stage(`${label}:rpc`)
  const data = rpcEnvelope()
  const rpc = await http(station, `/api/${RPC}`, { cookie, data })
  const business = rpcOk(rpc.json, data.rpcId, station.plugin)
  record({ status: rpc.status, business }, allowed === undefined ? undefined :
    allowed ? rpc.status === 200 && business : [401, 403].includes(rpc.status) && !business)
  if (station.mode === 'C' && (label === 'AUTH-03:first-active' || label === 'AUTH-05:anonymous')) {
    stage(`AUTH-16:${label}:fallback`)
    const index = await http(station, '/index.html', { cookie })
    record({ status: index.status, boot: index.boot }, allowed ? index.status === 200 && index.boot :
      [401, 403].includes(index.status) && !index.boot)
    if (allowed) {
      stage('AUTH-16:activated')
      const rows = rpc.json.result.value.entries
      const active = name => rows.some(row => row.moduleName === `@deepseek-ai/dsh-${name}` && row.fiberPhase === 'active')
      const remote = active('client-remote-connection')
      const deviceHub = active('device-hub')
      const token = active('host-authentication-token')
      const browse = active('host-directory-picker-browse')
      const auto = active('host-directory-picker-auto')
      const native = active('host-directory-picker-native')
      record({ remote, deviceHub, token, browse, auto, native }, !remote && deviceHub && token && browse && !auto && !native)
    }
  }
  stage(`${label}:ws`)
  const socket = await mux(station, cookie)
  record(socket, allowed === undefined ? undefined : allowed ? socket.ready : [401, 403].includes(socket.ws))
}

export async function ready(station) {
  stage('ready')
  const { deadline } = station
  const path = { A: '/api/auth/status', B: '/', C: '/api/web-auth/status' }[station.mode]
  while (true) {
    try {
      const response = await http(station, path, { deadline })
      const ok = station.mode === 'B' ? [401, 403].includes(response.status) : response.status === 200 &&
        (station.mode === 'A' ? response.json?.registered === false : response.json?.initialized === false)
      // 监听与页面就绪早于 Gateway；未注册的升级入口会被宿主直接断开，不能把断流算作拒绝。
      if (ok) {
        const socket = await mux(station, undefined, deadline)
        requireHost(station)
        remaining(deadline, 'ready-timeout')
        check([401, 403].includes(socket.ws), 'unexpected-anonymous-mux')
        return response.json
      }
    } catch (error) {
      if (!['ECONNRESET', 'UND_ERR_SOCKET', 'ECONNREFUSED'].includes(error.cause?.code ?? error.code)) throw error
    }
    await delay(Math.min(250, remaining(deadline, 'ready-timeout')), undefined, { signal: station.signal })
  }
}

async function native(station) {
  stage('AUTH-07:native-publication')
  const token = await waitForNativeToken(station)
  for (const [kind, path, expected] of [['native-browser', '/', 303], ['native-api-answer', '/connect', 302]]) {
    stage(`AUTH-07:${kind}:exchange`)
    // $events 只能由显式参与交互的 API 客户端打开。
    const query = new URLSearchParams({ token })
    if (path === '/connect') query.set('interactions', 'answer')
    const res = await http(station, `${path}?${query}`)
    record({ status: res.status, issued: Boolean(res.cookie) }, res.status === expected && Boolean(res.cookie))
    await observe(station, `AUTH-07:${kind}`, res.cookie, station.mode === 'B')
  }
}

async function probe(station) {
  const { mode, version, plugin, pluginVersion, port } = station
  Object.assign(report, { mode, version, plugin, pluginVersion, port })
  const state = await ready(station)
  stage('AUTH-04:login')
  const login = await http(station, '/login')
  record({ status: login.status, noStore: login.noStore }, mode === 'B' ? undefined : login.status === 200 && (mode !== 'C' || login.noStore))
  if (mode === 'B') {
    await observe(station, 'AUTH-05:anonymous', '', false)
    await native(station)
    return
  }
  const credentials = { username: 'lab-user', password: randomBytes(24).toString('base64url') }
  if (mode === 'A') {
    stage('AUTH-08:default-loopback')
    record({ trusted: state.trusted === true, session: state.session === true }, state.trusted === true && state.session === false)
    await observe(station, 'AUTH-08:default-loopback', '', undefined)
    stage('AUTH-01:register')
    const setup = await http(station, '/api/auth/register', { data: credentials })
    record({ status: setup.status }, setup.json?.ok === true && setup.status === 200 && Boolean(setup.cookie))
    stage('AUTH-08:require-loopback-login')
    const policy = await http(station, '/api/auth/policy', { cookie: setup.cookie, data: { requireLoopbackLogin: true } })
    record({ status: policy.status }, policy.status === 200 && policy.json?.requireLoopbackLogin === true)
  } else {
    const { setupCandidate } = await import('./password.mjs')
    await setupCandidate(station, credentials, tools)
    await (await import('../behavior/sessions.mjs')).verifySessions(station, credentials, tools)
  }
  await observe(station, 'AUTH-05:anonymous', '', false)
  await native(station)
  const { passwordBrowser } = await import('./password.mjs')
  await passwordBrowser(station, credentials, tools)
}

const tools = { http, observe, record, requireHost, rpcEnvelope, rpcOk, RPC, MUX, IO_MS,
  stage, browser: version => { report.browser = version } }

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      mode: { type: 'string' }, 'host-dir': { type: 'string' }, progress: { type: 'boolean' },
    } })
    progress = values.progress
    stage('station')
    await withStation({ mode: values.mode, hostDir: values['host-dir'] }, probe)
    report.cleanup = 'ok'
    report.ok = true
  } catch (error) {
    report.ok = false
    report.failure = phase
    report.cause = error.fixture ?? (error?.name === 'TimeoutError' ? 'timeout' : 'check-or-fixture')
    const code = error.cause?.code ?? error.code
    if (KNOWN_CODES.has(code)) report.code = code
    if (['TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'AbortError'].includes(error.name)) report.error = error.name
    const source = error.stack?.match(/(?:run|station|password)\.mjs:\d+:\d+/)?.[0]
    if (source) report.source = source
    if (error.startup) report.startup = error.startup
    process.exitCode = 1
  }
  report.counts = { pass: 0, fail: 0, observed: 0 }
  for (const { verdict } of report.results) report.counts[verdict]++
  console.log(JSON.stringify(report, null, 2))
}
