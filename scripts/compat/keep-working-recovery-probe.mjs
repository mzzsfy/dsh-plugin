// 在 9296–9310 随机探测可绑定的空闲端口，每次冷启动独占工位：
// node scripts/compat/run.mjs --version <版本> --work-root .compat/<工位> --port <空闲端口> --refuse-port-owner --keep --seed-gateway --only dsh-keep-working --skip-externals
// node scripts/compat/keep-working-recovery-probe.mjs --work-dir .compat/<工位>/<版本> [--user-stop]
// node scripts/compat/keep-stop.mjs --work-root .compat/<工位> <版本>
// node scripts/compat/prune.mjs --work-root .compat/<工位>
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { mintSessionCookie } from './activation-probe.mjs'
import { COMPAT_ROOT } from './lib.mjs'
import { collectHostPlan, collectSimulatorPlan, listNodeProcesses, listPortOwners } from './simulator-cleanup.mjs'

const RPC_TIMEOUT_MS = 10 * 1000
const SCENARIO_TIMEOUT_MS = 15 * 1000
const POLL_MS = 250
const GRACE_MS = 1000
const QUIET_MS = GRACE_MS + 2 * 1000
const ROUTE = { provider: 'echo-openai', model: 'echo-model' }
const CONFIG_PATH = '/api/keep-working/config'
const { values } = parseArgs({ options: { 'work-dir': { type: 'string' }, 'user-stop': { type: 'boolean' } } })
assert.ok(values['work-dir'], '需要 --work-dir .compat/<工位>/<版本>')

function assertInside(root, target) {
  const child = relative(root, target)
  assert.ok(child && !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`), '路径越出隔离工位')
}

const compatRoot = await realpath(COMPAT_ROOT)
assert.equal(compatRoot, COMPAT_ROOT, '.compat 不能重定向到其他目录')
const workDir = await realpath(values['work-dir'])
assertInside(compatRoot, workDir)
const read = async (...path) => {
  const file = await realpath(join(workDir, ...path))
  assertInside(workDir, file)
  return readFile(file, 'utf8')
}
const live = JSON.parse(await read('live.json'))
assert.ok(Number.isInteger(live.port) && live.port >= 9296 && live.port <= 9310, '不在 AI 隔离宿主端口范围')
assert.ok(Number.isInteger(live.simulatorPort) && live.simulatorPort > 0 && live.simulatorPort <= 65535 &&
  live.simulatorPort !== 3080 && live.simulatorPort !== live.port, '隔离模拟器端口非法')
assert.ok(typeof live.token === 'string' && live.token.length > 0, '缺隔离宿主令牌')
for (const pid of [live.pid, live.simulatorPid]) {
  assert.ok(Number.isInteger(pid) && pid > 0, 'live.json 缺本次宿主或模拟器进程')
}
// 交接记录、启动时间、工位路径和当前监听属主必须对应同一组进程。
const processes = listNodeProcesses()
const workProcesses = (pid, witness) => () => processes.filter(process =>
  process.pid === pid && process.commandLine.replaceAll('\\', '/').toLowerCase().includes(witness.replaceAll('\\', '/').toLowerCase()))
const bin = join(workDir, 'dsh-host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const log = join(workDir, 'llm-echo.jsonl')
const hostPlan = collectHostPlan(live, { listProcesses: workProcesses(live.pid, bin) })
const echoPlan = collectSimulatorPlan(live, { listProcesses: workProcesses(live.simulatorPid, log) })
assert.ok(hostPlan.targets.length === 1 && listPortOwners(live.port).includes(live.pid), '宿主交接记录与工位监听不匹配')
assert.ok(echoPlan.targets.length === 1 && listPortOwners(live.simulatorPort).includes(live.simulatorPid), 'echo 交接记录与工位监听不匹配')
const host = `http://127.0.0.1:${live.port}`
const echo = `http://127.0.0.1:${live.simulatorPort}`
// 显式验路由，不能仅靠模型名推断它不会访问真实上游。
const hostManifest = 'dsh-host/node_modules/@deepseek-ai/dsh/package.json'
const { version } = JSON.parse(await read(hostManifest))
const { parse } = createRequire(join(workDir, hostManifest))('yaml')
const patch = parse(await read('home', 'profiles', 'web', 'cordis.patch.yml'))
const providers = patch.find(row => row.id === 'llm-pi-ai')?.config?.providers
assert.equal(providers?.[ROUTE.provider]?.api, 'openai-completions')
assert.ok(providers[ROUTE.provider].models.some(({ id }) => id === ROUTE.model), '缺主对话 echo 模型')
assert.ok(Object.values(providers).every(({ baseURL }) => baseURL === echo), '工位 LLM 上游未统一指向本次 echo')

const runId = randomUUID()
// 每次冷启动只允许一个探针认领，避免配置与 echo FIFO 被并发覆盖。
assert.ok(Number.isFinite(live.hostStartedAt), '缺宿主启动时间')
await writeFile(join(workDir, `keep-working-recovery-${live.hostStartedAt}.claim`), runId, { flag: 'wx' })
const evidence = { version, hostPort: live.port, echoPort: live.simulatorPort, runId, quietMs: QUIET_MS, ok: false }
const evidenceName = `keep-working-recovery-${runId}.json`
const headers = { cookie: await mintSessionCookie(host, live.token), origin: host }
assert.ok(headers.cookie, '未取得隔离宿主 cookie')

async function json(base, path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    headers: { ...(base === host ? headers : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal(response.status, base === echo && method === 'POST' ? 201 : 200, `${method} ${path}：${response.status}`)
  return response.json()
}

async function rpc(method, request) {
  const path = `/api/${method}`
  const { result } = await json(host, path, {
    method: 'POST', body: { type: 'client-request', rpcId: randomUUID(), method, path, payload: { args: { request } } },
  })
  assert.equal(result?.ok, true, `${method}：${JSON.stringify(result?.error)}`)
  return result.value
}

const echoRequests = async (after) => (await json(echo, `/control/requests?after=${after}`)).requests
const textOf = (content) => typeof content === 'string' ? content :
  content?.filter(block => block.type === 'text').map(block => block.text).join('') ?? ''
const userTexts = (request) => request.messages.filter(({ role }) => role === 'user').map(({ content }) => textOf(content))
const turns = (events) => events.filter(({ type }) => type === 'turn/end')

async function sessionEvents(sessionId) {
  const page = await rpc('session/events', { address: { kind: 'session', sessionId }, maxMessages: 40 })
  assert.equal(page.hasMore, false, '探针会话事件超出取证窗口')
  return { cursor: page.cursor, events: page.records.map(({ event }) => event) }
}

async function waitFor(label, sample) {
  const deadline = Date.now() + SCENARIO_TIMEOUT_MS
  do {
    const result = await sample()
    if (result) return result
    await sleep(POLL_MS)
  } while (Date.now() < deadline)
  assert.fail(`${label}超时`)
}

async function startScenario(name, replies) {
  const { sessionId } = await rpc('session/create', { cwd: workDir })
  // 人工标题避免宿主标题生成抢走 echo FIFO 夹具。
  await rpc('session/rename', { sessionId, title: `${name} ${runId}` })
  const { selected } = await rpc('session/selectModel', { sessionId, ...ROUTE })
  assert.equal(selected.provider, ROUTE.provider)
  assert.equal(selected.model, ROUTE.model)
  const state = await json(echo, '/control/state')
  assert.equal(state.pendingCount, 0, '独占工位的 echo 队列应为空')
  assert.equal(state.defaultReply, null, '独占工位的 echo 不应有默认回复')
  const marker = `${name}:${runId}`
  const requestId = randomUUID()
  const scenario = evidence[name] = { sessionId, requestId, marker, echoCursor: state.lastRequestId ?? 0 }
  await json(echo, '/control/replies', { method: 'POST', body: { replies } })
  const { accepted } = await rpc('session/prompt', {
    sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: marker }],
  })
  assert.equal(accepted, true)
  return scenario
}

function evidenceEvent(event) {
  const { seq, type, data } = event
  switch (type) {
    case 'turn/start': return { seq, type, turn: data.turn }
    case 'turn/end': return { seq, type, turn: data.turn, reason: data.reason }
    case 'user/message': return data.source?.kind === 'user' ? { seq, type, source: data.source, content: data.content } : null
    case 'assistant/message': return { seq, type, text: textOf(data.message?.content) }
    default: return null
  }
}

async function sample(scenario) {
  const { cursor, events } = await sessionEvents(scenario.sessionId)
  scenario.cursor = cursor
  scenario.events = events.map(evidenceEvent).filter(Boolean)
  scenario.requests = (await echoRequests(scenario.echoCursor)).map(({ id, path, protocol, model, messages, reply }) => ({
    id, path, protocol, model, users: userTexts({ messages }), reply,
  }))
  return scenario
}

async function assertQuiet(scenario, expectedTurns, expectedRequests) {
  const stableCursor = scenario.cursor
  await sleep(QUIET_MS)
  const { events, requests, sessionId, cursor } = await sample(scenario)
  const state = scenario.finalState = await rpc('session/state', { sessionId })
  assert.equal(state.cursor, cursor, '读取会话事件与状态期间发生了变化')
  assert.equal(turns(events).length, expectedTurns, '停止后出现额外结束回合')
  assert.equal(events.filter(({ type }) => type === 'turn/start').length, expectedTurns, '停止后出现额外新回合')
  assert.equal(cursor, stableCursor, '静默期间仍写入会话事件')
  assert.equal(state.running, false, '会话还在运行')
  assert.deepEqual(state.queue, [], '会话队列不可读或还有未消费输入')
  const echoState = scenario.finalEcho = await json(echo, '/control/state')
  assert.equal(requests.length, expectedRequests, '停止后 echo 收到额外请求')
  assert.equal(echoState.lastRequestId, requests.at(-1)?.id, '静默末尾 echo 仍收到请求')
  assert.equal(echoState.pendingCount, 0, 'echo 夹具未消费完')
}

async function recovery(continueText) {
  // 非 SDK 自动重试的 HTTP 状态，验证未知错误由 keep-working 开新回合恢复。
  const failure = { status: 418, error: { code: 'openai_error', type: 'openai_error', message: `opaque provider failure ${runId}` } }
  const reply = { text: `恢复成功 ${runId}\nTASK_DONE` }
  const scenario = await startScenario('recovery', [failure, reply])
  await waitFor('原会话自动恢复并结案', async () => {
    const { events, requests, marker } = await sample(scenario)
    const ends = turns(events)
    if (requests.length > 0) {
      assert.ok(requests[0].users.includes(marker), '错误回复被非首轮对话抢走')
      assert.deepEqual(requests[0].reply, failure)
    }
    if (ends.length === 0) return false
    const reason = ends[0].reason
    assert.equal(reason.kind, 'error', '错误未成为宿主回合失败（可能被上游重试吞掉）')
    assert.ok(['PI_AI_ERROR', failure.error.code].includes(reason.error?.code), '宿主未按未识别的上游错误报告')
    assert.ok(reason.error.message?.includes(failure.error.message), '回合失败未保留注入错误')
    if (requests.length >= 2) assert.ok(requests[1].users.includes(continueText), '第二请求不是插件纯文本续发')
    return ends.length >= 2
  })
  const { events, requests, requestId, marker } = scenario
  assert.equal(requests.length, 2, '应只有初始请求和插件恢复请求')
  assert.ok(requests.every(request => request.protocol === 'openai' && request.model === ROUTE.model), '发生模型误路由')
  assert.ok(requests[1].users.includes(marker), '恢复请求缺原会话用户消息')
  assert.deepEqual(requests[1].reply, reply)
  const [failed, completed] = turns(events)
  const user = events.find(({ type, source }) => type === 'user/message' && source.rpcId === requestId)
  assert.ok(user && user.seq < failed.seq && textOf(user.content) === marker, '初始输入没有写入指定会话')
  const followups = events.filter(({ type, seq }) => type === 'user/message' && seq > failed.seq)
  assert.equal(followups.length, 1, '同会话应只收到一次自动继续')
  const [followup] = followups
  const started = events.find(({ type, turn }) => type === 'turn/start' && turn === completed.turn)
  assert.ok(started && failed.seq < started.seq && started.seq < followup.seq, '续发没有开启同一会话的新回合')
  assert.equal(followup.source.rpcId, undefined, '续发不能来自客户端 prompt')
  assert.deepEqual(followup.content, [{ type: 'text', text: continueText }])
  assert.equal(completed.reason.kind, 'completed')
  const assistant = events.find(({ type, seq }) => type === 'assistant/message' && seq > followup.seq && seq < completed.seq)
  assert.equal(assistant?.text, reply.text, '纯文本结案未写回原会话')
  await assertQuiet(scenario, 2, 2)
  console.log(`[keep-working] recovery PASS session=${scenario.sessionId} requests=${requests.map(({ id }) => id).join(',')} reason=${failed.reason.error.code}`)
}

async function userStop() {
  const scenario = await startScenario('user-stop', [{
    text: 'streaming long enough for the client to stop', stream: { chunkSize: 1, intervalMs: GRACE_MS },
  }])
  await waitFor('待停止请求到达 echo', async () => {
    const [first] = await echoRequests(scenario.echoCursor)
    if (!first) return false
    assert.ok(userTexts(first).includes(scenario.marker), '慢回复被其他请求抢走')
    return first.stream
  })
  assert.equal((await rpc('session/cancel', { sessionId: scenario.sessionId })).accepted, true)
  await waitFor('宿主记录真人停止', async () => turns((await sample(scenario)).events).length > 0)
  const [ended] = turns(scenario.events)
  assert.equal(ended.reason.kind, 'aborted')
  assert.equal(ended.reason.reason?.kind, 'user')
  await assertQuiet(scenario, 1, 1)
  console.log(`[keep-working] user-stop PASS session=${scenario.sessionId}`)
}

try {
  const continueText = `继续。恢复探针 ${runId}`
  // 关闭冷却，使错误的第三轮必定落在静默观测窗内。
  const options = { continueText, classify: true, enforceClosure: true, graceMs: GRACE_MS, cooldownMs: 0, pauseWhenOffline: false }
  const updated = await json(host, CONFIG_PATH, { method: 'POST', body: options })
  assert.equal(updated.ok, true, '未能配置隔离 keep-working')
  const { value } = await json(host, CONFIG_PATH)
  for (const [key, expected] of Object.entries(options)) assert.equal(value[key], expected, `配置未生效：${key}`)
  assert.equal(value.paused, false, 'keep-working 已暂停')
  evidence.config = options
  await recovery(continueText)
  if (values['user-stop']) await userStop()
  evidence.ok = true
} catch (error) {
  evidence.error = error.message
  throw error
} finally {
  await writeFile(join(workDir, evidenceName), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
  console.log(`证据：${relative(process.cwd(), join(workDir, evidenceName))}`)
}
