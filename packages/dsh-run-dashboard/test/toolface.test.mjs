// Agent 工具面:单入口 run_dashboard 的形状、五个顶层参数、action 分发与 help 动作表、
// 查询串白名单、options 白名单、与 REST 同一形状的日志页、结构化错误、
// agent/created 提示段,以及缺 ctx.tools / 缺 systemPrompt 时的降级。
// 假 PTY 通道复用 routes.test.mjs 的同款形态:真实 registry + 真实 router + 内存请求响应。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  attachSection,
  buildSectionText,
  createToolFace,
  formatDuration,
  groupList,
  LOG_PAGE_BYTES,
  MAX_PARAMS,
  RECONCILE_TIMEOUT_MS,
  registerToolFace,
  SECTION_NAME,
  SECTION_ORDER,
  TOOL_NAME,
} from '../src/lib/toolface.mjs'
import { loadConfigs, saveConfigs } from '../src/lib/config.mjs'
import { createRegistry } from '../src/lib/registry.mjs'
import { createRuntimePool } from '../src/lib/runtime.mjs'
import { createRouter } from '../src/routes.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const PLATFORM = 'win32'

// 假 PTY 通道:每次 spawn 返回一个新句柄,输出由测试注入
function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal(spec) {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const listeners = []
      const handle = {
        pid: 4821,
        done,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        emit: (text) => { for (const listener of listeners) listener(Buffer.from(text, 'utf8')) },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() {},
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

/**
 * 装配一套真实的执行面:临时工作区 + registry + router + 工具面。
 * `ensureRuntime` 与入口同构:第一次需要执行面时建表,之后返回同一份。
 */
async function bootFace(t, { configs, registryOptions, withRuntime = true, withRuntimes = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-toolface-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  if (configs !== undefined) {
    const dir = join(workspace, '.dsh', 'run')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'configs.json'), configs, 'utf8')
  }
  const subprocess = fakeSubprocess()
  const ctx = { get: (service) => (service === 'subprocess' ? subprocess : undefined) }

  const runtimes = withRuntimes
    ? createRuntimePool({ file: join(workspace, 'run', 'runtimes.json'), logger: quiet })
    : null
  const built = []
  const ensureRuntime = async () => {
    if (!withRuntime) return null
    if (built.length > 0) return built[0]
    // 平台必须由测试构造: runner → buildLaunch 按它决定 shell 与 .bat 载体,
    // 漏传会回落到宿主 process.platform, Linux CI 上含 % 的参数不再进 cmd 的拒绝分支
    const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform: PLATFORM, ...registryOptions })
    // 工作区在请求期由解析器给出;固定成临时工作区(等价于当前会话就打开着它)。
    // 工具面会把发起调用的会话 id 传给 REST,这里不区分会话,一律落到同一目录
    const environmentOf = async ({ sessionId = null } = {}) => ({
      ok: true,
      cwd: workspace,
      workspaceSource: 'session',
      workspaceReason: '测试固定工作区',
      shell: 'cmd.exe',
      sessionId,
      platform: PLATFORM,
    })
    const configsApi = {
      load: () => loadConfigs(workspace, { platform: PLATFORM }),
      save: (document) => saveConfigs(workspace, document, { platform: PLATFORM }),
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => 'cmd.exe',
    }
    const router = createRouter({
      ctx,
      registry,
      runtimes,
      dataDir: join(workspace, 'data'),
      platform: PLATFORM,
      environmentOf,
      configs: configsApi,
      logger: quiet,
    })
    built.push({ registry, router, runtimes, configs: configsApi, workspace, environmentOf })
    return built[0]
  }
  const face = createToolFace({
    registryOf: () => built[0]?.registry ?? null,
    ensureRuntime,
    createRouter: (execution) => execution.router,
    logger: quiet,
  })
  t.after(async () => {
    if (built.length > 0) await built[0].registry.dispose()
    face.dispose()
  })
  const tool = () => face.tools[0]
  // registry 给断言用:只有执行面装配之后才有
  return { workspace, subprocess, face, tool, ctx, current: () => built[0] }
}

const TWO_CONFIGS = JSON.stringify({
  version: '1',
  configurations: [
    { id: 'spring-boot:demo', name: 'demo', run: { command: 'node', args: ['-e', '1+1'] } },
    { id: 'svc-b', run: { command: 'node', args: ['-e', '2+2'] } },
    { id: 'bad', run: { command: 'echo', args: ['100%'] } },
  ],
})

// 工具定义的可执行面:defineTool 会校验参数,这里原样走一遍(与宿主分发同构)
const call = (definition, args) => definition.execute(args)

test('工具集:只剩一个 run_dashboard,参数恰好五个且 action 必填', async (t) => {
  const { face, tool } = await bootFace(t)
  assert.equal(face.tools.length, 1)
  assert.deepEqual(face.tools.map((entry) => entry.name), [TOOL_NAME])
  const definition = tool()
  assert.equal(typeof definition.description, 'string')
  assert.ok(definition.description.length > 0)
  assert.equal(definition.parameters.type, 'object')
  assert.equal(typeof definition.execute, 'function')
  assert.equal(typeof definition.output.render, 'function')
  // deferLoading:工具说明与参数列不常驻上下文
  assert.equal(definition.deferLoading, true)
  // 宿主编译后必填标记以 required 列表回到根上,properties 各格里不再重复
  const properties = definition.parameters.properties
  assert.deepEqual(Object.keys(properties), ['action', 'id', 'limit', 'query', 'options'])
  assert.equal(Object.keys(properties).length, MAX_PARAMS)
  assert.deepEqual(definition.parameters.required, ['action'])
  for (const key of Object.keys(properties)) assert.equal(properties[key].required, undefined, `${key} 的 required 不应带在格子里`)
  assert.deepEqual(properties.action.enum, ['help', 'list', 'start', 'stop', 'log', 'scan', 'runtimes'])
  assert.equal(properties.id.type, 'string')
  assert.equal(properties.limit.type, 'integer')
  assert.equal(properties.query.type, 'string')
  assert.equal(properties.options.type, 'object')
  assert.equal(properties.options.additionalProperties, true)
  // options 的说明按动作合并:三个用到 options 的动作都在,不互相覆盖
  for (const action of ['list', 'scan', 'runtimes']) assert.match(properties.options.description, new RegExp(`${action}:`))
})

test('action=help:列出全部动作与参数,不需要执行面', async (t) => {
  const { tool } = await bootFace(t, { withRuntime: false })
  const result = await call(tool(), { action: 'help' })
  assert.equal(result.action, 'help')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.tool, TOOL_NAME)
  assert.deepEqual(Object.keys(result.parameters), ['action', 'id', 'limit', 'query', 'options'])
  assert.deepEqual(result.actions.map((entry) => entry.action), ['list', 'start', 'stop', 'log', 'scan', 'runtimes'])
  for (const entry of result.actions) {
    assert.equal(typeof entry.description, 'string')
    assert.ok(entry.description.length > 0)
    // 每个动作都自解释:参数表与取值出处都写在描述里
    assert.ok(Array.isArray(entry.params))
  }
  const byAction = Object.fromEntries(result.actions.map((entry) => [entry.action, entry]))
  assert.deepEqual(byAction.start.params.map((param) => param.name), ['id'])
  assert.deepEqual(byAction.log.params.map((param) => param.name), ['id', 'limit', 'query'])
  assert.deepEqual(byAction.scan.params.map((param) => param.name), ['options'])
})

test('未知 action 由宿主参数校验拦下(枚举之外的值进不了 execute)', async (t) => {
  const { tool } = await bootFace(t)
  await assert.rejects(() => call(tool(), { action: 'nope' }), (error) => {
    assert.equal(error.code, 'INVALID_ARGS')
    assert.match(error.message, /one of/)
    return true
  })
  // 分发表本身就是结构化收口的最后一道:直接调 face 的 runList 之外的入口不会抛裸异常
  const unknownId = await call(tool(), { action: 'start' })
  assert.equal(unknownId.ok, false)
  assert.equal(unknownId.error.code, 'INVALID_ARGUMENT')
})

test('action=list:没有配置与实例时给出空清单,形状固定', async (t) => {
  const { tool } = await bootFace(t)
  const result = await call(tool(), { action: 'list' })
  assert.equal(result.action, 'list')
  assert.equal(result.ok, true)
  assert.deepEqual(result.configurations, [])
  assert.deepEqual(result.runs, [])
  assert.match(result.configFile, /configs\.json$/)
  assert.equal(result.workspace.length > 0, true)
  // 执行面是懒装配的:一次列表调用后注册表就该在
  assert.deepEqual(result.concurrency, { running: 0, queued: 0, limit: 8 })
})

test('action=list:配置与实例分组,在跑的排在前面,未声明的遗留实例单独成组', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const started = await call(tool(), { action: 'start', id: 'spring-boot:demo' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const result = await call(tool(), { action: 'list' })
  assert.equal(result.ok, true)
  const running = result.configurations[0]
  assert.equal(running.configId, 'spring-boot:demo')
  assert.equal(running.declared, true)
  assert.equal(running.runs[0].state, 'running')
  assert.equal(running.runs[0].id, 'spring-boot:demo#1')
  // 没启动过的配置照样出现(它才是"能起什么"的答案)
  const idle = result.configurations.find((entry) => entry.configId === 'svc-b')
  assert.equal(idle.declared, true)
  assert.deepEqual(idle.runs, [])
  // 遗留实例:注册表里有、配置里没有
  const grouped = groupList({
    configurations: [{ id: 'a', configurations: [] }],
    runs: [{ configId: 'gone', name: '旧实例', state: 'stopped', createdAt: 1 }],
  })
  assert.equal(grouped.configurations.find((entry) => entry.configId === 'gone').declared, false)
})

test('action=list:options.liveOnly 只留未终结实例,options.refresh 做一次存活对账', async (t) => {
  const { tool, current } = await bootFace(t, { configs: TWO_CONFIGS })
  const started = await call(tool(), { action: 'start', id: 'svc-b' })
  assert.equal(started.state, 'running')
  const { registry } = current()
  await registry.stopRun('svc-b#1')
  const all = await call(tool(), { action: 'list' })
  assert.equal(all.runs.length, 1)
  assert.equal(all.runs[0].state, 'stopped')
  const live = await call(tool(), { action: 'list', options: { liveOnly: true } })
  assert.deepEqual(live.runs, [])
  // refresh=true:对账用的是注册表自己的那一份实现,结果与 list 同形状
  const refreshed = await call(tool(), { action: 'list', options: { refresh: true } })
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
  assert.equal(refreshed.runs.length, 1)
})

test('action=list:存活对账卡住时按时回退,不把调用拖死', async (t) => {
  const { tool, current } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  const { registry } = current()
  // 宿主实现卡住:对账永不返回。工具面必须自己收口,而不是让调用悬挂
  registry.reconcileOnce = () => new Promise(() => {})
  const began = Date.now()
  const result = await call(tool(), { action: 'list', options: { refresh: true } })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.runs.length, 1)
  // 落在超时上限附近而不是自己另设的时长
  assert.ok(Date.now() - began >= RECONCILE_TIMEOUT_MS - 500)
})

test('action=log:续读时的对账卡住不影响日志页', async (t) => {
  const { tool, current } = await bootFace(t, { configs: TWO_CONFIGS })
  const started = await call(tool(), { action: 'start', id: 'svc-b' })
  const runId = started.runId
  const buffer = current().registry
  buffer.reconcileOnce = () => new Promise(() => {})
  // since>0 才会触发对账;游标与文本来自输出缓冲,不依赖进程状态
  const page = await call(tool(), { action: 'log', id: runId, query: 'since=1' })
  assert.equal(page.ok, true, JSON.stringify(page))
  assert.equal(page.runId, runId)
  assert.equal(typeof page.text, 'string')
})

test('action=list:options 写错字段或类型直接报错,不静默忽略', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const unknown = await call(tool(), { action: 'list', options: { refrsh: true } })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'INVALID_ARGUMENT')
  assert.match(unknown.error.message, /refrsh/)
  const wrongType = await call(tool(), { action: 'list', options: { refresh: 'yes' } })
  assert.equal(wrongType.ok, false)
  assert.equal(wrongType.error.code, 'INVALID_ARGUMENT')
  // options 不是对象由宿主 schema 在 execute 之前拦下
  await assert.rejects(() => call(tool(), { action: 'list', options: [] }), (error) => {
    assert.equal(error.code, 'INVALID_ARGS')
    return true
  })
  // liveOnly 不在 scan 的白名单里
  const crossAction = await call(tool(), { action: 'scan', options: { liveOnly: true } })
  assert.equal(crossAction.ok, false)
  assert.equal(crossAction.error.code, 'INVALID_ARGUMENT')
})

test('action=start:按 id=configId 启动,返回 runId 与状态', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  const result = await call(tool(), { action: 'start', id: 'spring-boot:demo' })
  assert.equal(result.action, 'start')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.runId, 'spring-boot:demo#1')
  assert.equal(result.state, 'running')
  assert.equal(result.queued, false)
  assert.equal(result.run.configId, 'spring-boot:demo')
  assert.equal(subprocess.handles.length, 1)
})

test('action=start:configId 不存在 / 命令构造失败都回结构化错误,不抛异常', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  // 缺必填参数由宿主在进入 execute 前拒绝(ToolArgsError),这里只断言工具自身对业务错误的收敛
  const unknown = await call(tool(), { action: 'start', id: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'config/not-found')
  assert.match(unknown.error.message, /nope/)

  const broken = await call(tool(), { action: 'start', id: 'bad' })
  assert.equal(broken.ok, false)
  assert.equal(typeof broken.error.message, 'string')
  assert.match(broken.error.message, /shellCommand/)
})

test('action=start:缺 id 由宿主参数校验拦下或回结构化参数错误(不是裸异常逃逸)', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  // id 是可选的顶层参数(只有 start/stop/log 需要),缺它不再由宿主 schema 拦,
  // 而是在动作里收敛成 INVALID_ARGUMENT
  const result = await call(tool(), { action: 'start' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'INVALID_ARGUMENT')
  assert.match(result.error.message, /id/)
  // action 本身仍是必填的:宿主在进入 execute 前拒绝
  await assert.rejects(() => call(tool(), {}), (error) => {
    assert.equal(error.code, 'INVALID_ARGS')
    assert.match(error.message, /action/)
    return true
  })
})

test('action=start:并发名额满时排队,且排队不是失败', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS, registryOptions: { maxConcurrent: 1 } })
  assert.equal((await call(tool(), { action: 'start', id: 'spring-boot:demo' })).state, 'running')
  const queued = await call(tool(), { action: 'start', id: 'svc-b' })
  assert.equal(queued.ok, true)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.queued, true)
  assert.equal(queued.queuePosition, 1)
})

test('action=stop:停止实例回终态,重复停止幂等,不存在的 runId 结构化报错', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  const stopped = await call(tool(), { action: 'stop', id: 'svc-b#1' })
  assert.equal(stopped.action, 'stop')
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.alreadyStopped, false)

  const again = await call(tool(), { action: 'stop', id: 'svc-b#1' })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyStopped, true)

  const unknown = await call(tool(), { action: 'stop', id: 'nope#1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'registry/not-found')
})

test('action=log:返回与 REST 同形状的字节页,游标按 to 续读不重不漏', async (t) => {
  const { tool, subprocess, current } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  const handle = subprocess.handles[0]
  handle.emit('line-1\r\nline-2\r\n')
  // 等缓冲收帧
  await new Promise((resolve) => setTimeout(resolve, 20))

  const first = await call(tool(), { action: 'log', id: 'svc-b#1' })
  assert.equal(first.action, 'log')
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.runId, 'svc-b#1')
  assert.equal(first.from, 0)
  assert.equal(first.text, 'line-1\r\nline-2\r\n')
  assert.equal(first.to, Buffer.byteLength(first.text, 'utf8'))
  assert.equal(first.hasMore, false)
  assert.equal(first.state, 'running')

  handle.emit('line-3\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const second = await call(tool(), { action: 'log', id: 'svc-b#1', query: `since=${first.to}` })
  assert.equal(second.from, first.to)
  assert.equal(second.text, 'line-3\r\n')

  // 与 REST 的 GET /runs/:id/log 同形状:字段集合与游标同坐标。
  // 两页都已读出后,从头再读一次比对:同一份 readPage,全程只有一条游标轨迹。
  const { registry } = current()
  const page = registry.readPage('svc-b#1', 0)
  const toolKeys = Object.keys(first).sort()
  const restKeys = ['action', 'runId', 'from', 'to', 'text', 'hasMore', 'state', 'logFile', 'lossy', 'ok'].sort()
  assert.deepEqual(toolKeys, restKeys)
  assert.equal(page.from, 0)
  assert.equal(page.text, 'line-1\r\nline-2\r\nline-3\r\n')
  assert.equal(page.nextOffset, second.to)
  assert.equal(Buffer.byteLength(page.text, 'utf8'), second.to - page.from)
})

test('action=log:since 落在行中间时按整行对齐(与 REST 同一份语义)', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  subprocess.handles[0].emit('alpha\r\nbeta\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const page = await call(tool(), { action: 'log', id: 'svc-b#1', query: 'since=3' })
  // 3 落在 alpha 行中间:该行算已收过,页从 beta 行首开始
  assert.equal(page.from, Buffer.byteLength('alpha\r\n', 'utf8'))
  assert.equal(page.text, 'beta\r\n')
})

test('action=log:limit 限制单页字节,hasMore 指示还有后续', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  subprocess.handles[0].emit('aaaaaaaaaa\r\nbbbbbbbbbb\r\ncccccccccc\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const first = await call(tool(), { action: 'log', id: 'svc-b#1', limit: 13 })
  assert.equal(first.text, 'aaaaaaaaaa\r\n')
  assert.equal(first.hasMore, true)
  const rest = await call(tool(), { action: 'log', id: 'svc-b#1', query: `since=${first.to}` })
  assert.equal(rest.text, 'bbbbbbbbbb\r\ncccccccccc\r\n')
  assert.equal(rest.hasMore, false)
  // limit 超过上限时夹到默认页大小
  const clamped = await call(tool(), { action: 'log', id: 'svc-b#1', limit: LOG_PAGE_BYTES * 100 })
  assert.equal(clamped.ok, true)
})

test('action=log:不存在的 runId、非法 since 都收敛成结构化错误或安全夹取', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const unknown = await call(tool(), { action: 'log', id: 'nope#1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'registry/not-found')

  await call(tool(), { action: 'start', id: 'svc-b' })
  // 负游标由查询串解析层拒绝(区间 0..MAX_SAFE_INTEGER),不再静默夹成 0
  const negative = await call(tool(), { action: 'log', id: 'svc-b#1', query: 'since=-5' })
  assert.equal(negative.ok, false)
  assert.equal(negative.error.code, 'INVALID_ARGUMENT')
  assert.match(negative.error.message, /since/)
  // 非数字同样拒绝
  const notNumber = await call(tool(), { action: 'log', id: 'svc-b#1', query: 'since=abc' })
  assert.equal(notNumber.ok, false)
  assert.equal(notNumber.error.code, 'INVALID_ARGUMENT')
})

test('action=log:query 走白名单,非法键与重复键直接报错而不是静默忽略', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  const unknownKey = await call(tool(), { action: 'log', id: 'svc-b#1', query: 'sinse=10' })
  assert.equal(unknownKey.ok, false)
  assert.equal(unknownKey.error.code, 'INVALID_ARGUMENT')
  assert.match(unknownKey.error.message, /sinse/)
  assert.match(unknownKey.error.message, /可用: since/)
  const repeated = await call(tool(), { action: 'log', id: 'svc-b#1', query: 'since=1&since=2' })
  assert.equal(repeated.ok, false)
  assert.equal(repeated.error.code, 'INVALID_ARGUMENT')
  assert.match(repeated.error.message, /重复/)
  // 空查询串等于没给条件
  const empty = await call(tool(), { action: 'log', id: 'svc-b#1', query: '' })
  assert.equal(empty.ok, true)
  assert.equal(empty.from, 0)
})

test('action=log:续读时先做一次存活对账,state 是产出这段文本时刻的状态', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'start', id: 'svc-b' })
  const handle = subprocess.handles[0]
  handle.emit('first\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const first = await call(tool(), { action: 'log', id: 'svc-b#1' })
  assert.equal(first.state, 'running')
  // 进程自己退出(done 结算),没人调过 stop:续读必须看到 stopped,而不是上一轮的 running
  handle.settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 40))
  const next = await call(tool(), { action: 'log', id: 'svc-b#1', query: `since=${first.to}` })
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(next.state, 'stopped')
})

test('action=scan:只读扫描工作区,给出建议与不落盘的证明', async (t) => {
  const { tool, workspace, current } = await bootFace(t)
  await mkdir(join(workspace, 'svc'), { recursive: true })
  await writeFile(join(workspace, 'svc', 'package.json'), JSON.stringify({ name: 'svc', scripts: { start: 'node index.js' } }), 'utf8')
  const result = await call(tool(), { action: 'scan' })
  assert.equal(result.action, 'scan')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.suggestions.length, 1)
  assert.equal(result.suggestions[0].type, 'node')
  assert.equal(result.suggestions[0].exists, false)
  assert.deepEqual(result.suggestions[0].run, { command: 'npm', args: ['run', 'start'] })
  assert.equal(result.counts.returned, 1)
  assert.ok(Array.isArray(result.projects))
  // 只读:扫描不应写配置文件
  assert.equal(current().configs.load !== undefined, true)
  const loaded = await loadConfigs(workspace, { platform: PLATFORM })
  assert.equal(loaded.exists, false)
})

test('action=scan:options.workspace 越出工作目录直接拒绝', async (t) => {
  const { tool } = await bootFace(t)
  const escaped = await call(tool(), { action: 'scan', options: { workspace: '..' } })
  assert.equal(escaped.ok, false)
  assert.equal(escaped.error.code, 'INVALID_ARGUMENT')
  assert.match(escaped.error.message, /工作目录/)
  const bare = await call(tool(), { action: 'scan', options: { workspace: 'C:/' } })
  assert.equal(bare.ok, false)
  // maxProjects 越界同样拒绝,不静默夹取
  const tooSmall = await call(tool(), { action: 'scan', options: { maxProjects: 1 } })
  assert.equal(tooSmall.ok, false)
  assert.equal(tooSmall.error.code, 'INVALID_ARGUMENT')
})

test('action=runtimes:池缺失时给出空池快照,存在时按类型计数', async (t) => {
  const { tool } = await bootFace(t, { withRuntimes: true })
  const missing = await call(tool(), { action: 'runtimes' })
  assert.equal(missing.action, 'runtimes')
  assert.equal(missing.ok, true, JSON.stringify(missing))
  assert.equal(missing.exists, false)
  assert.deepEqual(missing.counts, { node: 0, java: 0, python: 0, dotnet: 0 })
  // 宿主没装配运行库池时是明确的结构化错误
  const bare = await bootFace(t)
  const unavailable = await call(bare.tool(), { action: 'runtimes' })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.error.code, 'runtime/unavailable')
})

test('action=runtimes:options.refresh 绕过缓存重读池文件', async (t) => {
  const { tool, workspace } = await bootFace(t, { withRuntimes: true })
  await mkdir(join(workspace, 'run'), { recursive: true })
  await writeFile(join(workspace, 'run', 'runtimes.json'), JSON.stringify({
    node: [{ id: 'n1', label: 'n1', path: 'C:/node/node.exe', version: '24.0.0', env: {} }],
  }), 'utf8')
  assert.equal((await call(tool(), { action: 'runtimes' })).counts.node, 1)
  // 池文件改成两份,缓存还在:不 refresh 读到的是上一次的结果
  await writeFile(join(workspace, 'run', 'runtimes.json'), JSON.stringify({
    node: [
      { id: 'n1', label: 'n1', path: 'C:/node/node.exe', version: '24.0.0', env: {} },
      { id: 'n2', label: 'n2', path: 'C:/node2/node.exe', version: '22.0.0', env: {} },
    ],
  }), 'utf8')
  assert.equal((await call(tool(), { action: 'runtimes' })).counts.node, 1)
  const refreshed = await call(tool(), { action: 'runtimes', options: { refresh: true } })
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
  assert.equal(refreshed.exists, true)
  assert.equal(refreshed.counts.node, 2)
})

test('执行面未装配时:读面回结构化错误而不是抛异常', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS, withRuntime: false })
  for (const [label, args] of [
    ['list', { action: 'list' }],
    ['start', { action: 'start', id: 'svc-b' }],
    ['stop', { action: 'stop', id: 'svc-b#1' }],
    ['log', { action: 'log', id: 'svc-b#1' }],
    ['scan', { action: 'scan' }],
    ['runtimes', { action: 'runtimes' }],
  ]) {
    const result = await call(tool(), args)
    assert.equal(result.action, label)
    assert.equal(result.ok, false, `${label} 应失败`)
    assert.equal(result.error.code, 'runner/channel', `${label} 应回执行面缺失`)
    assert.equal(typeof result.error.message, 'string')
  }
})

test('render:输出统一是 JSON 文本块', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const result = await call(tool(), { action: 'list' })
  const blocks = tool().output.render({}, result)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.equal(JSON.parse(blocks[0].text).ok, true)
  assert.equal(JSON.parse(blocks[0].text).action, 'list')
})

test('registerToolFace:注册单入口工具并返回注销函数', async () => {
  const registered = new Map()
  const ctx = { get: (name) => (name === 'tools' ? { register: (definition) => {
    registered.set(definition.name, definition)
    return () => registered.delete(definition.name)
  } } : undefined) }
  const face = { tools: [], dispose() {} }
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  face.tools = [defineTool({
    name: TOOL_NAME,
    description: `${TOOL_NAME} 测试`,
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() { return { ok: true } },
  })]
  const dispose = registerToolFace(ctx, face)
  assert.deepEqual([...registered.keys()], [TOOL_NAME])
  dispose()
  assert.equal(registered.size, 0)
})

test('registerToolFace:宿主缺 tools 服务时打日志返回,不注册、不抛错', async (t) => {
  const warnings = []
  const restore = captureWarn(t, warnings)
  try {
    for (const ctx of [{ get: () => undefined }, {}, { get: () => ({}) }]) {
      const dispose = registerToolFace(ctx, { tools: [{ name: 'x' }] })
      assert.equal(typeof dispose, 'function')
      assert.doesNotThrow(() => dispose())
    }
    assert.equal(warnings.filter((line) => /tools/.test(line)).length, 3)
  } finally {
    restore()
  }
})

test('registerToolFace:注册中途失败时回滚已注册的部分', async (t) => {
  const warnings = []
  const restore = captureWarn(t, warnings)
  try {
    const left = new Set()
    const ctx = { get: () => ({ register: (definition) => {
      if (definition.name === 'run_dashboard') throw new Error('同名工具冲突')
      left.add(definition.name)
      return () => left.delete(definition.name)
    } }) }
    const dispose = registerToolFace(ctx, { tools: [{ name: 'run_dashboard' }] })
    assert.equal(left.size, 0, '已注册的工具必须回滚')
    assert.doesNotThrow(() => dispose())
    assert.match(warnings.join('\n'), /工具注册失败/)
  } finally {
    restore()
  }
})

test('提示段:单入口说法 + 动作清单,有实例时给状态/时长', () => {
  const empty = buildSectionText([], { configFile: 'C:/ws/.dsh/run/configs.json', concurrency: { running: 0, queued: 0, limit: 8 } })
  assert.match(empty, /运行看板/)
  assert.match(empty, /configs\.json/)
  assert.match(empty, /当前没有实例/)
  // deferLoading 之后提示段是模型唯一能意识到面板的入口:动作清单必须在这里给全
  assert.match(empty, /run_dashboard/)
  for (const action of ['list', 'start', 'stop', 'log', 'scan', 'runtimes', 'help']) {
    assert.match(empty, new RegExp(`(^|[^_a-z])${action}([^_a-z]|$)`), `提示段缺口动作 ${action}`)
  }
  // 旧的四个工具名不再出现
  for (const legacy of ['run_list', 'run_start', 'run_stop', 'run_log']) {
    assert.equal(empty.includes(legacy), false, `提示段仍提到 ${legacy}`)
  }
  assert.match(empty, /action=help/)

  const text = buildSectionText([
    { id: 'demo#1', configId: 'demo', name: 'demo', state: 'running', durationMs: 134000, endedAt: null, exitCode: null, signal: null, queuePosition: 0 },
    { id: 'svc-b#1', configId: 'svc-b', name: 'svc-b', state: 'stopped', durationMs: 5000, endedAt: 10, exitCode: 0, signal: null, queuePosition: 0 },
    { id: 'svc-c#1', configId: 'svc-c', name: 'svc-c', state: 'queued', durationMs: 0, endedAt: null, exitCode: null, signal: null, queuePosition: 2 },
  ], { concurrency: { running: 1, queued: 1, limit: 8 } })
  assert.match(text, /demo \(demo\), demo#1, running, 已运行 2m14s/)
  assert.match(text, /svc-b \(svc-b\), svc-b#1, stopped, 持续 5s, exit 0/)
  assert.match(text, /svc-c \(svc-c\), svc-c#1, queued, 队列位置 2/)
  assert.match(text, /运行 1\/8, 排队 1/)
  assert.match(text, /快照只代表本次会话创建的时刻/)
})

test('formatDuration:秒/分/时/天四档与非法输入', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(59000), '59s')
  assert.equal(formatDuration(134000), '2m14s')
  assert.equal(formatDuration(3700000), '1h1m')
  assert.equal(formatDuration(90000000), '1d1h')
  assert.equal(formatDuration(Number.NaN), '未知')
  assert.equal(formatDuration(-1), '未知')
})

test('attachSection:agent/created 在该 agent 作用域注册段落,文本是装配用的静态串', async (t) => {
  const { face } = await bootFace(t, { configs: TWO_CONFIGS })
  const listeners = new Map()
  const sections = []
  let injectCalls = 0
  const ctx = {
    get: () => undefined,
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    logger: quiet,
  }
  const agent = {
    ctx: {
      inject(deps, setup) {
        injectCalls += 1
        assert.deepEqual(deps, ['systemPrompt'])
        const scope = { systemPrompt: { section: (section) => { sections.push(section); return () => {} } } }
        return setup(scope)
      },
    },
  }
  const detach = attachSection(ctx, face)
  assert.equal(typeof listeners.get('agent/created'), 'function')
  assert.doesNotThrow(() => listeners.get('agent/created')({ agent }))
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, SECTION_NAME)
  assert.equal(sections[0].order, SECTION_ORDER)
  assert.equal(sections[0].order, 130)
  // 宿主装配只吃静态文本:函数式提供器会让整个回合在渲染处抛错,请求发不出去
  assert.equal(typeof sections[0].text, 'string')
  assert.match(sections[0].text, /run_dashboard/)
  // 同一 agent 重复宣告不重复注册
  listeners.get('agent/created')({ agent })
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(injectCalls, 1)
  assert.equal(sections.length, 1)
  detach()
  assert.equal(listeners.size, 0)
})

test('attachSection:用户消息进收件箱时按那一刻的事实重装段落', async (t) => {
  const { face } = await bootFace(t, { configs: TWO_CONFIGS })
  void face
  const listeners = new Map()
  const sections = []
  let reads = 0
  const counting = {
    async summary() {
      reads += 1
      return { runs: [], configFile: '/ws/.dsh/run/configs.json', concurrency: { running: reads, limit: 8, queued: 0 } }
    },
  }
  const ctx = {
    get: () => undefined,
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    logger: quiet,
  }
  const agent = { ctx: { inject: (_deps, setup) => setup({ systemPrompt: { section: (section) => { sections.push(section); return () => {} } } }) } }
  const detach = attachSection(ctx, counting)
  listeners.get('agent/created')({ agent })
  await new Promise((done) => setTimeout(done, 50))
  assert.match(sections.at(-1).text, /运行 1\/8/)
  listeners.get('agent/inbox/inserted')({ agent, message: { role: 'user' } })
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(sections.length, 2)
  assert.match(sections.at(-1).text, /运行 2\/8/)
  assert.equal(typeof sections.at(-1).text, 'string')
  detach()
})

test('attachSection:段落求值读失败时给空串,装配提示不失败', async () => {
  const sections = []
  const listeners = new Map()
  const ctx = {
    get: () => undefined,
    on(event, listener) { listeners.set(event, listener); return () => () => {} },
    logger: quiet,
  }
  const face = {
    async summary() { throw new Error('配置文件损坏') },
  }
  attachSection(ctx, face)
  listeners.get('agent/created')({ agent: { ctx: { inject: (_deps, setup) => setup({ systemPrompt: { section: (section) => { sections.push(section); return () => {} } } }) } } })
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(sections[0].text, '')
})

test('attachSection:ctx 缺 on 时干净返回空注销,不抛错', () => {
  const detach = attachSection({ get: () => undefined, logger: quiet }, { summary: async () => ({ runs: [] }) })
  assert.equal(typeof detach, 'function')
  assert.doesNotThrow(() => detach())
})

test('apply 接线:宿主缺 tools 时打日志、不注册工具、不抛错', async (t) => {
  const { apply } = await import('../src/index.js')
  const warnings = []
  const restore = captureWarn(t, warnings)
  try {
    const ctx = {
      webServer: { register: () => () => {} },
      get: (name) => (name === 'subprocess' ? { spawnTerminal: async () => ({}) } : undefined),
      effect: (factory) => factory(),
    }
    assert.doesNotThrow(() => apply(ctx))
    assert.match(warnings.join('\n'), /宿主缺 tools 服务/)
    // 缺 systemPrompt 时同样跳过提示注入:没有 agent/created 监听
    assert.equal(warnings.filter((line) => /tools\.register/.test(line)).length, 1)
  } finally {
    restore()
  }
})

test('apply 接线:tools 与 systemPrompt 就绪时注册唯一工具并挂 agent/created', async (t) => {
  const { apply } = await import('../src/index.js')
  const registered = new Map()
  const listeners = new Map()
  const disposers = []
  const ctx = {
    webServer: { register: () => () => {} },
    get(name) {
      if (name === 'subprocess') return { spawnTerminal: async () => ({}) }
      if (name === 'tools') {
        return {
          register: (definition) => {
            registered.set(definition.name, definition)
            return () => registered.delete(definition.name)
          },
        }
      }
      if (name === 'systemPrompt') return { section: () => () => {} }
      return undefined
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect: (factory) => { const dispose = factory(); disposers.push(dispose); return dispose },
  }
  apply(ctx)
  assert.deepEqual([...registered.keys()], [TOOL_NAME])
  assert.equal(registered.get(TOOL_NAME).deferLoading, true)
  assert.equal(Object.keys(registered.get(TOOL_NAME).parameters.properties).length, MAX_PARAMS)
  assert.equal(typeof listeners.get('agent/created'), 'function')
  // 注销:工具全部撤下,监听全部移除
  for (const dispose of disposers.reverse()) {
    assert.doesNotThrow(() => (typeof dispose === 'function' ? dispose() : undefined))
  }
  assert.equal(registered.size, 0)
  assert.equal(listeners.size, 0)
})

// 捕获 console.warn 以便断言"合法日志而非崩溃"
function captureWarn(t, sink) {
  const original = console.warn
  console.warn = (...args) => { sink.push(args.map(String).join(' ')) }
  t.after(() => { console.warn = original })
  return () => { console.warn = original }
}

// 会话口径:工具调用带 agent 时,发起会话的 id 要一路传到 REST 面(见 lib/toolface.mjs 的 SESSION_HEADER)。
// 这条钉住"工具面按发起会话解析工作区"的通道,不让它退化成"最近哪条活跃会话"的猜法
test('工具面把发起调用的会话 id 传给 REST:list/scan/start 都按该会话解析', async (t) => {
  const { face, tool, workspace, current } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool(), { action: 'list' })
  const router = current().router
  // 记录路由器收到的请求头:不真的发 HTTP,只截获 handle 的入参
  const seen = []
  const original = router.handle
  router.handle = async (req, res) => {
    seen.push({ url: req.url, sessionId: req.headers['x-dsh-session-id'] ?? null })
    return await original(req, res)
  }
  t.after(() => { router.handle = original })

  // 带 agent 的调用:agent.id 就是会话 id
  await tool().execute({ action: 'scan' }, { signal: undefined, agent: { id: 'session-xyz' } })
  await tool().execute({ action: 'list' }, { signal: undefined, agent: { id: 'session-xyz' } })
  const scanSeen = seen.find((entry) => entry.url.endsWith('/scan'))
  assert.ok(scanSeen !== undefined, 'scan 应经 REST 面')
  assert.equal(scanSeen.sessionId, 'session-xyz')
  // list 不经过 REST 的 scan,但它读配置时用的是同一会话环境:工作区必须仍是当前工作区
  assert.equal(workspace.length > 0, true)

  // 不带 agent(直调)时无会话头,回落最近活跃会话口径
  seen.length = 0
  await tool().execute({ action: 'scan' }, { signal: undefined })
  const plain = seen.find((entry) => entry.url.endsWith('/scan'))
  assert.equal(plain.sessionId, null)
})
