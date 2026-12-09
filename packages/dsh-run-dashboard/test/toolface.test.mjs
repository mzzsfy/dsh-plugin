// M9 Agent 工具面:四个工具的形状、参数校验、与 REST 同一形状的日志页、结构化错误、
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
  registerToolFace,
  SECTION_NAME,
  SECTION_ORDER,
  TOOL_NAMES,
} from '../src/lib/toolface.mjs'
import { loadConfigs, saveConfigs } from '../src/lib/config.mjs'
import { createRegistry } from '../src/lib/registry.mjs'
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
async function bootFace(t, { configs, registryOptions, withRuntime = true } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-toolface-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  if (configs !== undefined) {
    const dir = join(workspace, '.dsh', 'run')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'configs.json'), configs, 'utf8')
  }
  const subprocess = fakeSubprocess()
  const ctx = { get: (service) => (service === 'subprocess' ? subprocess : undefined) }

  const built = []
  const build = () => undefined
  const ensureRuntime = async () => {
    if (!withRuntime) return null
    if (built.length > 0) return built[0]
    // 平台必须由测试构造: runner → buildLaunch 按它决定 shell 与 .bat 载体,
    // 漏传会回落到宿主 process.platform, Linux CI 上含 % 的参数不再进 cmd 的拒绝分支
    const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform: PLATFORM, ...registryOptions })
    const configsApi = {
      load: () => loadConfigs(workspace, { platform: PLATFORM }),
      save: (document) => saveConfigs(workspace, document, { platform: PLATFORM }),
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => 'cmd.exe',
    }
    const router = createRouter({
      ctx,
      registry,
      runtimes: null,
      dataDir: join(workspace, 'data'),
      platform: PLATFORM,
      workspace,
      configs: configsApi,
      logger: quiet,
    })
    built.push({ registry, router, configs: configsApi, workspace })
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
  const tool = (name) => face.tools.find((entry) => entry.name === name)
  // registry 给断言用:只有执行面装配之后才有
  return { workspace, subprocess, face, tool, build, ctx, current: () => built[0] }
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

test('工具集:四个工具名与签名齐全,参数声明为对象字面量', async (t) => {
  const { face } = await bootFace(t)
  assert.deepEqual(face.tools.map((entry) => entry.name), TOOL_NAMES)
  for (const definition of face.tools) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 0, `${definition.name} 需要描述`)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')
  }
  // 必填参数逐个核对:模型拿到的 schema 里 configId / runId 都是必填
  const byName = Object.fromEntries(face.tools.map((entry) => [entry.name, entry]))
  assert.deepEqual(byName.run_start.parameters.required, ['configId'])
  assert.deepEqual(byName.run_stop.parameters.required, ['runId'])
  assert.deepEqual(byName.run_log.parameters.required, ['runId'])
  assert.equal(byName.run_start.parameters.properties.configId.type, 'string')
  assert.equal(byName.run_log.parameters.properties.since.type, 'number')
})

test('run_list:没有配置与实例时给出空清单,形状固定', async (t) => {
  const { tool } = await bootFace(t)
  const result = await call(tool('run_list'), {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.configurations, [])
  assert.deepEqual(result.runs, [])
  assert.match(result.configFile, /configs\.json$/)
  assert.equal(result.workspace.length > 0, true)
  // 执行面是懒装配的:一次列表调用后注册表就该在
  assert.deepEqual(result.concurrency, { running: 0, queued: 0, limit: 8 })
})

test('run_list:配置与实例分组,在跑的排在前面,未声明的遗留实例单独成组', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const started = await call(tool('run_start'), { configId: 'spring-boot:demo' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const result = await call(tool('run_list'), {})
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

test('run_list:liveOnly 只留未终结实例', async (t) => {
  const { tool, current } = await bootFace(t, { configs: TWO_CONFIGS })
  const started = await call(tool('run_start'), { configId: 'svc-b' })
  assert.equal(started.state, 'running')
  const { registry } = current()
  await registry.stopRun('svc-b#1')
  const all = await call(tool('run_list'), {})
  assert.equal(all.runs.length, 1)
  assert.equal(all.runs[0].state, 'stopped')
  const live = await call(tool('run_list'), { liveOnly: true })
  assert.deepEqual(live.runs, [])
})

test('run_start:按 configId 启动,返回 runId 与状态', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  const result = await call(tool('run_start'), { configId: 'spring-boot:demo' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.runId, 'spring-boot:demo#1')
  assert.equal(result.state, 'running')
  assert.equal(result.queued, false)
  assert.equal(result.run.configId, 'spring-boot:demo')
  assert.equal(subprocess.handles.length, 1)
})

test('run_start:configId 不存在 / 命令构造失败都回结构化错误,不抛异常', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  // 缺必填参数由宿主在进入 execute 前拒绝(ToolArgsError),这里只断言工具自身对业务错误的收敛
  const unknown = await call(tool('run_start'), { configId: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'config/not-found')
  assert.match(unknown.error.message, /nope/)

  const bad = await call(tool('run_start'), { configId: 'bad' })
  assert.equal(bad.ok, false)
  assert.equal(typeof bad.error.message, 'string')
  assert.match(bad.error.message, /shellCommand/)
})

test('run_start:缺必填 configId 由宿主参数校验拦下(不是裸异常逃逸)', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  await assert.rejects(() => call(tool('run_start'), {}), (error) => {
    assert.equal(error.code, 'INVALID_ARGS')
    assert.match(error.message, /configId/)
    return true
  })
})

test('run_start:并发名额满时排队,且排队不是失败', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS, registryOptions: { maxConcurrent: 1 } })
  assert.equal((await call(tool('run_start'), { configId: 'spring-boot:demo' })).state, 'running')
  const queued = await call(tool('run_start'), { configId: 'svc-b' })
  assert.equal(queued.ok, true)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.queued, true)
  assert.equal(queued.queuePosition, 1)
})

test('run_stop:停止实例回终态,重复停止幂等,不存在的 runId 结构化报错', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool('run_start'), { configId: 'svc-b' })
  const stopped = await call(tool('run_stop'), { runId: 'svc-b#1' })
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.alreadyStopped, false)

  const again = await call(tool('run_stop'), { runId: 'svc-b#1' })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyStopped, true)

  const unknown = await call(tool('run_stop'), { runId: 'nope#1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'registry/not-found')
})

test('run_log:返回与 REST 同形状的字节页,游标按 to 续读不重不漏', async (t) => {
  const { tool, subprocess, current } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool('run_start'), { configId: 'svc-b' })
  const handle = subprocess.handles[0]
  handle.emit('line-1\r\nline-2\r\n')
  // 等缓冲收帧
  await new Promise((resolve) => setTimeout(resolve, 20))

  const first = await call(tool('run_log'), { runId: 'svc-b#1' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.runId, 'svc-b#1')
  assert.equal(first.from, 0)
  assert.equal(first.text, 'line-1\r\nline-2\r\n')
  assert.equal(first.to, Buffer.byteLength(first.text, 'utf8'))
  assert.equal(first.hasMore, false)
  assert.equal(first.state, 'running')

  handle.emit('line-3\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const second = await call(tool('run_log'), { runId: 'svc-b#1', since: first.to })
  assert.equal(second.from, first.to)
  assert.equal(second.text, 'line-3\r\n')

  // 与 REST 的 GET /runs/:id/log 同形状:字段集合与游标同坐标。
  // 两页都已读出后,从头再读一次比对:同一份 readPage,全程只有一条游标轨迹。
  const { registry } = current()
  const page = registry.readPage('svc-b#1', 0)
  const toolKeys = Object.keys(first).sort()
  const restKeys = ['runId', 'from', 'to', 'text', 'hasMore', 'state', 'logFile', 'lossy', 'ok'].sort()
  assert.deepEqual(toolKeys, restKeys)
  assert.equal(page.from, 0)
  assert.equal(page.text, 'line-1\r\nline-2\r\nline-3\r\n')
  assert.equal(page.nextOffset, second.to)
  assert.equal(Buffer.byteLength(page.text, 'utf8'), second.to - page.from)
})

test('run_log:since 落在行中间时按整行对齐(与 REST 同一份语义)', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool('run_start'), { configId: 'svc-b' })
  subprocess.handles[0].emit('alpha\r\nbeta\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const page = await call(tool('run_log'), { runId: 'svc-b#1', since: 3 })
  // 3 落在 alpha 行中间:该行算已收过,页从 beta 行首开始
  assert.equal(page.from, Buffer.byteLength('alpha\r\n', 'utf8'))
  assert.equal(page.text, 'beta\r\n')
})

test('run_log:limit 限制单页字节,hasMore 指示还有后续', async (t) => {
  const { tool, subprocess } = await bootFace(t, { configs: TWO_CONFIGS })
  await call(tool('run_start'), { configId: 'svc-b' })
  subprocess.handles[0].emit('aaaaaaaaaa\r\nbbbbbbbbbb\r\ncccccccccc\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const first = await call(tool('run_log'), { runId: 'svc-b#1', limit: 13 })
  assert.equal(first.text, 'aaaaaaaaaa\r\n')
  assert.equal(first.hasMore, true)
  const rest = await call(tool('run_log'), { runId: 'svc-b#1', since: first.to })
  assert.equal(rest.text, 'bbbbbbbbbb\r\ncccccccccc\r\n')
  assert.equal(rest.hasMore, false)
  // limit 超过上限时夹到默认页大小
  const clamped = await call(tool('run_log'), { runId: 'svc-b#1', limit: LOG_PAGE_BYTES * 100 })
  assert.equal(clamped.ok, true)
})

test('run_log:不存在的 runId、非法 since 都收敛成结构化错误或安全夹取', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const unknown = await call(tool('run_log'), { runId: 'nope#1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'registry/not-found')

  await call(tool('run_start'), { configId: 'svc-b' })
  const negative = await call(tool('run_log'), { runId: 'svc-b#1', since: -5 })
  assert.equal(negative.ok, true)
  assert.equal(negative.from, 0)
})

test('执行面未装配时:读面回结构化错误而不是抛异常', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS, withRuntime: false })
  for (const [name, args] of [
    ['run_list', {}],
    ['run_start', { configId: 'svc-b' }],
    ['run_stop', { runId: 'svc-b#1' }],
    ['run_log', { runId: 'svc-b#1' }],
  ]) {
    const result = await call(tool(name), args)
    assert.equal(result.ok, false, `${name} 应失败`)
    assert.equal(result.error.code, 'runner/channel', `${name} 应回执行面缺失`)
    assert.equal(typeof result.error.message, 'string')
  }
})

test('render:输出统一是 JSON 文本块', async (t) => {
  const { tool } = await bootFace(t, { configs: TWO_CONFIGS })
  const result = await call(tool('run_list'), {})
  const blocks = tool('run_list').output.render({}, result)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.equal(JSON.parse(blocks[0].text).ok, true)
})

test('registerToolFace:注册四个工具并返回注销函数', async () => {
  const registered = new Map()
  const ctx = { get: (name) => (name === 'tools' ? { register: (definition) => {
    registered.set(definition.name, definition)
    return () => registered.delete(definition.name)
  } } : undefined) }
  const face = { tools: [], dispose() {} }
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  face.tools = TOOL_NAMES.map((name) => defineTool({
    name,
    description: `${name} 测试`,
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() { return { ok: true } },
  }))
  const dispose = registerToolFace(ctx, face)
  assert.deepEqual([...registered.keys()].sort(), [...TOOL_NAMES].sort())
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
      if (definition.name === 'run_stop') throw new Error('同名工具冲突')
      left.add(definition.name)
      return () => left.delete(definition.name)
    } }) }
    const dispose = registerToolFace(ctx, { tools: [{ name: 'run_list' }, { name: 'run_stop' }] })
    assert.equal(left.size, 0, '已注册的工具必须回滚')
    assert.doesNotThrow(() => dispose())
    assert.match(warnings.join('\n'), /工具注册失败/)
  } finally {
    restore()
  }
})

test('提示段:有实例时给状态/时长与工具映射,无实例时只给做法', () => {
  const empty = buildSectionText([], { configFile: 'C:/ws/.dsh/run/configs.json', concurrency: { running: 0, queued: 0, limit: 8 } })
  assert.match(empty, /运行看板/)
  assert.match(empty, /configs\.json/)
  assert.match(empty, /当前没有实例/)
  assert.match(empty, /run_list/)
  assert.match(empty, /run_start/)
  assert.match(empty, /run_stop/)
  assert.match(empty, /run_log/)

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
  assert.match(sections[0].text, /运行看板/)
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

test('apply 接线:tools 与 systemPrompt 就绪时注册四个工具并挂 agent/created', async (t) => {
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
  assert.deepEqual([...registered.keys()].sort(), [...TOOL_NAMES].sort())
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
