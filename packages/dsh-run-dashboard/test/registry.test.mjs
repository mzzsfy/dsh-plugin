// registry:状态机转换、实例 id、停止流程非 0 退出不算 failed、对账只在确定时动记录。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyOutcome, createRegistry, isTerminal, RUN_STATES, sliceLinesByBytes, TERMINAL_STATES } from '../src/lib/registry.mjs'
import { DEFAULT_LOG_BUFFER_BYTES } from '../src/lib/output.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const config = { id: 'demo', name: 'demo 服务' }

// 句柄替身:done 由测试驱动;输出流用 EventEmitter
function fakeHandle() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const listeners = []
  const calls = { signals: [], terminate: 0, foreground: 0 }
  const handle = {
    pid: 0,
    done,
    calls,
    output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
    emit: (text) => { for (const listener of listeners) listener(Buffer.from(text, 'utf8')) },
    async signalForeground(signal) {
      calls.signals.push(signal)
      return 0
    },
    async inspectForeground() {
      calls.foreground += 1
      return { processGroupId: 0, inputWaiting: false }
    },
    async terminate() { calls.terminate += 1 },
    settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
  }
  return handle
}

const fakeCtx = (handle) => ({
  get: (name) => (name === 'subprocess' ? { async spawnTerminal() { return handle } } : undefined),
})

const spec = { command: 'node', args: ['-v'] }
const settleSoon = () => new Promise((resolve) => setTimeout(resolve, 0))

async function startWith(registry, overrides = {}) {
  const result = await registry.startRun({ config, spec, cwd: 'C:/work', env: {}, ...overrides })
  assert.equal(result.error, undefined, JSON.stringify(result.error))
  return result.run
}

test('状态集与终态定义(building 编译态,build_failed 是终态)', () => {
  assert.deepEqual([...RUN_STATES], ['queued', 'building', 'starting', 'running', 'stopping', 'stopped', 'failed', 'build_failed'])
  assert.deepEqual([...TERMINAL_STATES], ['stopped', 'failed', 'build_failed'])
  assert.equal(isTerminal('stopped'), true)
  assert.equal(isTerminal('build_failed'), true)
  assert.equal(isTerminal('building'), false)
  assert.equal(isTerminal('running'), false)
})

test('classifyOutcome:停止流程介入 / 被信号带走 / 0 退出 → stopped,非 0 → failed', () => {
  assert.deepEqual(classifyOutcome({ exitCode: 1, signal: null }, true), { state: 'stopped', reason: 'requested' })
  assert.deepEqual(classifyOutcome({ exitCode: null, signal: 'SIGINT' }, false), { state: 'stopped', reason: 'signal' })
  assert.deepEqual(classifyOutcome({ exitCode: 0, signal: null }, false), { state: 'stopped', reason: 'exit' })
  assert.deepEqual(classifyOutcome({ exitCode: 2, signal: null }, false), { state: 'failed', reason: 'exit' })
  // 无退出码也无信号(宿主 teardown 强行收束):没有失败证据,不算 failed
  assert.deepEqual(classifyOutcome({ exitCode: null, signal: null }, false), { state: 'stopped', reason: 'exit' })
  assert.deepEqual(classifyOutcome(null, false), { state: 'stopped', reason: 'exit' })
})

test('实例 id 形如 <configId>#<seq>,序号按配置各自累加', async () => {
  // 同一配置要跑两个实例需要配置自己放开单配置上限(D15)
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), logger: quiet })
  const config2 = { id: 'demo', name: 'demo 服务', instanceLimit: 2 }
  assert.equal((await startWith(registry, { config: config2 })).id, 'demo#1')
  assert.equal((await startWith(registry, { config: config2 })).id, 'demo#2')
  const other = await registry.startRun({ config: { id: 'web' }, spec, cwd: 'C:/w', env: {} })
  assert.equal(other.run.id, 'web#1')
  await registry.dispose()
})

test('启动后进入 running,状态流转只在合法边上有序推进', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  const run = await startWith(registry)
  assert.equal(run.state, 'running')
  assert.equal(registry.get('demo#1').state, 'running')
  assert.equal(typeof run.startedAt, 'number')
  handle.settle({ exitCode: 0, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  assert.equal(registry.get('demo#1').state, 'stopped')
  await registry.dispose()
})

test('进程非 0 退出且没人要求停止 → failed', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  handle.settle({ exitCode: 2, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  const run = registry.get('demo#1')
  assert.equal(run.state, 'failed')
  assert.equal(run.exitCode, 2)
  assert.equal(run.reason, 'exit')
  await registry.dispose()
})

test('停止流程介入后的非 0 退出码算 stopped,不算 failed', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  await startWith(registry)
  // SIGINT 之后 Ctrl-C 式的非 0 退出:停止已经在进行
  const stopping = registry.stopRun('demo#1')
  await settleSoon()
  handle.settle({ exitCode: 1, signal: null })
  const result = await stopping
  assert.equal(result.run.state, 'stopped')
  assert.equal(result.run.reason, 'requested')
  assert.equal(result.run.exitCode, 1)
  await registry.dispose()
})

test('停止阶梯走完仍不结算 → stopped + reason=killed,done 之后对账不会再改判 failed', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  await startWith(registry)
  const result = await registry.stopRun('demo#1', { graceMs: 20 })
  assert.equal(result.run.state, 'stopped')
  assert.equal(result.run.reason, 'killed')
  assert.deepEqual(handle.calls.signals, ['SIGINT'])
  // 迟到结算:已经是终态,不得被改判
  handle.settle({ exitCode: 9, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  assert.equal(registry.get('demo#1').state, 'stopped')
  await registry.dispose()
})

test('重复停止幂等:第二次直接返回 alreadyStopped', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  await startWith(registry)
  handle.settle({ exitCode: 0, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  const second = await registry.stopRun('demo#1')
  assert.equal(second.alreadyStopped, true)
  assert.equal(handle.calls.signals.length, 0)
  await registry.dispose()
})

test('停止排队中的实例:一步落 stopped 并给出 dequeued,不占队位', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, graceMs: 20, terminateTimeoutMs: 20, maxConcurrent: 1 })
  await startWith(registry)
  const second = await registry.startRun({ config: { id: 'other', name: 'other' }, spec, cwd: 'C:/work', env: {} })
  assert.equal(second.queued, true)
  assert.equal(second.run.state, 'queued')
  const result = await registry.stopRun(second.run.id)
  // 排队实例没有进程可收:停止请求要当场兑现,否则它会一直挂着队位
  assert.equal(result.dequeued, true)
  assert.equal(result.run.state, 'stopped')
  assert.equal(result.run.reason, 'requested')
  assert.equal(typeof result.run.endedAt, 'number')
  assert.equal(registry.get(second.run.id).state, 'stopped')
  await registry.dispose()
})

test('停止不存在的实例返回结构化错误', async () => {
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), logger: quiet })
  const result = await registry.stopRun('nope#1')
  assert.equal(result.error.code, 'registry/not-found')
  await registry.dispose()
})

test('单配置上限:同一配置超限直接拒绝(不再无限排队),放开 instanceLimit 后放行', async () => {
  // 单配置名额受 instanceLimit 约束,超出即拒绝:否则同一配置连点会堆出永远放不出去的队列
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), logger: quiet, maxConcurrent: 1 })
  await startWith(registry)
  const rejected = await registry.startRun({ config, spec, cwd: 'C:/w', env: {} })
  assert.equal(rejected.error.code, 'registry/limit')
  await registry.dispose()
})

test('全局并发上限:不同配置超限时进 queued,FIFO 出队', async () => {
  const handles = []
  const ctx = { get: () => ({ async spawnTerminal() { const handle = fakeHandle(); handles.push(handle); return handle } }) }
  const registry = createRegistry({ ctx, logger: quiet, maxConcurrent: 1 })
  const first = await registry.startRun({ config: { id: 'a' }, spec, cwd: 'C:/w', env: {} })
  assert.equal(first.run.state, 'running')
  const second = await registry.startRun({ config: { id: 'b' }, spec, cwd: 'C:/w', env: {} })
  assert.equal(second.queued, true)
  assert.equal(second.run.state, 'queued')
  assert.equal(handles.length, 1, '排队中的实例不启动进程')
  // 队头腾出名额后自动出队
  handles[0].settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(handles.length, 2, '名额空出后 queued 的实例自动启动')
  assert.equal(registry.get('b#1').state, 'running')
  await registry.dispose()
})

test('spawn 失败:落 failed 并带结构化错误,不留 running 记录', async () => {
  const ctx = { get: () => ({ async spawnTerminal() { throw new Error('conpty unavailable') } }) }
  const registry = createRegistry({ ctx, logger: quiet })
  const result = await registry.startRun({ config, spec, cwd: 'C:/w', env: {} })
  assert.equal(result.error.code, 'runner/spawn')
  const run = registry.get('demo#1')
  assert.equal(run.state, 'failed', JSON.stringify(run))
  assert.equal(run.reason, 'spawn')
  await registry.dispose()
})

test('输出挂接:handle 的 data 事件进环形缓冲,readPage 按游标给增量', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  handle.emit('line one\r\n')
  handle.emit('line two\r\n')
  const page = registry.readPage('demo#1', 0)
  // 协议文本是缓冲原样输出(保留 CRLF),这样帧跨度和文本字节数严格相等
  assert.equal(page.text, 'line one\r\nline two\r\n')
  assert.equal(page.state, 'running')
  const next = registry.readPage('demo#1', page.nextOffset)
  assert.equal(next.text, '')
  await registry.dispose()
})

test('结算前先把最后一段输出读走:末段不会丢', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  handle.emit('partial tail without newline')
  handle.settle({ exitCode: 0, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  const page = registry.readPage('demo#1', 0)
  // 末段没有换行也要补一行出来,行尾按缓冲口径记 CRLF
  assert.equal(page.text, 'partial tail without newline\r\n')
  await registry.dispose()
})

test('日志缓冲容量从构造参数注入,缺省是 256 KiB', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  assert.equal(registry.get('demo#1').logOffset, 0)
  // 容量不在协议里,只能按窗口实测:写到 300 KiB 之后,窗口里驻留的正文必须停在容量附近
  const line = `${'x'.repeat(1023)}\r\n`
  const total = 300
  for (let index = 0; index < total; index += 1) handle.emit(line)
  const page = registry.readPage('demo#1', 0)
  assert.equal(page.lossy, true, '超出容量的旧行必须被丢弃')
  // page.from 是页首行的行首,窗口起点 = 总字节 - 页正文字节数
  const windowStart = registry.get('demo#1').logOffset - Buffer.byteLength(page.text, 'utf8')
  assert.ok(windowStart > 0, '必须真丢过一段最旧输出')
  assert.equal(page.from, windowStart, '页起点必须就是窗口起点')
  const windowBytes = Buffer.byteLength(page.text, 'utf8')
  assert.ok(windowBytes <= DEFAULT_LOG_BUFFER_BYTES, `驻留 ${windowBytes} 超过容量 ${DEFAULT_LOG_BUFFER_BYTES}`)
  // 丢掉的不超过一行:窗口应紧贴容量线
  const perLine = Buffer.byteLength(line, 'utf8')
  assert.ok(DEFAULT_LOG_BUFFER_BYTES - windowBytes < perLine, `驻留 ${windowBytes} 距容量 ${DEFAULT_LOG_BUFFER_BYTES} 超过一行 ${perLine}`)
  // 总写入量必须显著超过容量,否则这条用例没有意义
  assert.ok(registry.get('demo#1').logOffset > DEFAULT_LOG_BUFFER_BYTES, '写入量必须超过容量本身')
  await registry.dispose()
})

test('日志缓冲容量:注入更小的容量立即生效,每个实例一份独立窗口', async () => {
  const handle = fakeHandle()
  // 容量只装 4 行
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, logBufferBytes: 16 })
  await startWith(registry)
  for (const text of ['l1', 'l2', 'l3', 'l4', 'l5']) handle.emit(`${text}\r\n`)
  const page = registry.readPage('demo#1', 0)
  // 窗口里只剩最近 4 行,dropped 一行的字节对不上游标:lossy 必须为真
  assert.equal(page.lossy, true)
  assert.equal(page.text, 'l2\r\nl3\r\nl4\r\nl5\r\n')
  // 续读不会错位:从 nextOffset 再读没有内容
  assert.equal(registry.readPage('demo#1', page.nextOffset).text, '')
  await registry.dispose()
})

test('日志缓冲容量:since 落在被丢区间时从窗口首行续读,不重复也不漏', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, logBufferBytes: 16 })
  await startWith(registry)
  for (const text of ['l1', 'l2', 'l3', 'l4', 'l5']) handle.emit(`${text}\r\n`)
  // 客户端游标停在 l3 之后:窗口里仍有 l4、l5
  const firstPage = registry.readPage('demo#1', 0)
  assert.equal(firstPage.from, Buffer.byteLength('l1\r\n', 'utf8'))
  const cursor = Buffer.byteLength('l1\r\nl2\r\nl3\r\n', 'utf8')
  const tail = registry.readPage('demo#1', cursor)
  assert.equal(tail.text, 'l4\r\nl5\r\n')
  assert.equal(tail.lossy, false, '游标仍在窗口内,不算断档')
  assert.equal(tail.nextOffset, registry.get('demo#1').logOffset)
  await registry.dispose()
})

test('对账:前台仍有进程时不动记录(宁可多转一轮)', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  const result = await registry.reconcileOnce()
  assert.deepEqual(result, { checked: 1, settled: 0 })
  assert.equal(registry.get('demo#1').state, 'running')
  await registry.dispose()
})

test('对账:inspectForeground 抛错当"不知道",不把在跑的服务判死', async () => {
  const handle = fakeHandle()
  handle.inspectForeground = async () => { throw new Error('snapshot failed') }
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  const result = await registry.reconcileOnce()
  assert.deepEqual(result, { checked: 1, settled: 0 })
  assert.equal(registry.get('demo#1').state, 'running')
  await registry.dispose()
})

test('对账:done 已结算 → 按退出码落终态', async () => {
  // 退出结算本身会落终态;这里验证对账对"已结算但状态还停在 running"的记录同样能收口
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  handle.settle({ exitCode: 0, signal: null })
  await settleSoon()
  const settled = registry.get('demo#1')
  assert.equal(settled.state, 'stopped')
  assert.equal(settled.exitCode, 0)
  // 已是终态:对账不再计数,也不会改判
  const result = await registry.reconcileOnce()
  assert.deepEqual(result, { checked: 0, settled: 0 })
  assert.equal(registry.get('demo#1').state, 'stopped')
  await registry.dispose()
})

test('对账:前台已无进程且无退出码 → 记 stopped(没有失败证据)', async () => {
  const handle = fakeHandle()
  handle.inspectForeground = async () => undefined
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet })
  await startWith(registry)
  await registry.reconcileOnce()
  assert.equal(registry.get('demo#1').state, 'stopped')
  await registry.dispose()
})

test('对账定时器 unref,不拖住宿主退出;dispose 清掉', async () => {
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), logger: quiet, reconcileMs: 50 })
  const timer = registry.startReconciler()
  assert.equal(typeof timer.hasRef === 'function' ? timer.hasRef() : false, false)
  assert.equal(registry.startReconciler(), timer, '重复调用复用同一个定时器')
  await registry.dispose()
})

test('list 按创建顺序返回快照,不含句柄', async () => {
  const handles = []
  const ctx = { get: () => ({ async spawnTerminal() { const handle = fakeHandle(); handles.push(handle); return handle } }) }
  const registry = createRegistry({ ctx, logger: quiet })
  const config2 = { id: 'demo', name: 'demo 服务', instanceLimit: 2 }
  await startWith(registry, { config: config2 })
  await startWith(registry, { config: config2 })
  const list = registry.list()
  assert.deepEqual(list.map((run) => run.id), ['demo#1', 'demo#2'])
  assert.equal(list[0].handle, undefined)
  assert.equal(typeof list[0].logOffset, 'number')
  await registry.dispose()
})

test('订阅:状态变更与日志增量都推送', async () => {
  const handle = fakeHandle()
  const registry = createRegistry({ ctx: fakeCtx(handle), logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  const events = []
  registry.subscribe((event) => events.push(event))
  await startWith(registry)
  handle.emit('hello\r\n')
  handle.settle({ exitCode: 0, signal: null })
  await settleSoon()
  await registry.reconcileOnce()
  assert.ok(events.some((event) => event.kinds.includes('state') && event.record.state === 'running'))
  assert.ok(events.some((event) => event.kinds.includes('log')))
  assert.ok(events.some((event) => event.record.state === 'stopped'))
  await registry.dispose()
})

test('历史裁剪:终态记录超过上限时丢最旧的,落盘文件不受影响', async () => {
  const handles = []
  const ctx = { get: () => ({ async spawnTerminal() { const handle = fakeHandle(); handles.push(handle); return handle } }) }
  const registry = createRegistry({ ctx, logger: quiet, historyLimit: 1 })
  const config2 = { id: 'demo', name: 'demo 服务', instanceLimit: 2 }
  await startWith(registry, { config: config2 })
  await startWith(registry, { config: config2 })
  await registry.reconcileOnce()
  // 两条都结算后裁到只剩 1 条
  for (const handle of handles) handle.settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 10))
  await registry.reconcileOnce()
  registry.pruneHistory()
  assert.equal(registry.list().length, 1)
  await registry.dispose()
})

test('dispose 之后拒绝新任务', async () => {
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), logger: quiet })
  await registry.dispose()
  const result = await registry.startRun({ config, spec, cwd: 'C:/w', env: {} })
  assert.equal(result.error.code, 'registry/closed')
})

test('宿主重启后序号从磁盘续接,不覆盖上一次会话的日志', async (t) => {
  // 上一次会话留下的日志:demo 已用到 3,web 到 1
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-seq-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await mkdir(join(dataDir, 'runs'), { recursive: true })
  for (const name of ['demo_1.log', 'demo_3.log', 'web_1.log', 'unrelated.log', 'notes.txt']) {
    await writeFile(join(dataDir, 'runs', name), 'previous session\n', 'utf8')
  }
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), dataDir, logger: quiet })
  const first = await registry.startRun({ config, spec, cwd: 'C:/w', env: {} })
  assert.equal(first.run.id, 'demo#4')
  const web = await registry.startRun({ config: { id: 'web' }, spec, cwd: 'C:/w', env: {} })
  assert.equal(web.run.id, 'web#2')
  await registry.dispose()

  // 新日志不继承旧内容:缓冲从 0 起,旧文件的字节不算这一次的输出
  const page = registry.readPage('demo#4', 0)
  assert.equal(page.nextOffset, 0)
})

test('没有 runs 目录时序号从 1 起', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-seq-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const registry = createRegistry({ ctx: fakeCtx(fakeHandle()), dataDir, logger: quiet })
  const first = await registry.startRun({ config, spec, cwd: 'C:/w', env: {} })
  assert.equal(first.run.id, 'demo#1')
  await registry.dispose()
})

// 协议不变式:一页文本的 UTF-8 字节数必须等于这一页的游标跨度。
// 只要这条成立,客户端把 to 当本地游标、把重叠区按字节裁掉就不会重也不会漏。
test('字节页:只发完整行,文本字节数恒等于游标跨度', () => {
  const lines = []
  let offset = 0
  for (const text of ['hello', 'world', '中文']) {
    offset += Buffer.byteLength(text + '\r\n', 'utf8')
    lines.push({ offset, text, raw: text })
  }
  const whole = sliceLinesByBytes(lines, 0, Infinity)
  assert.equal(whole.text, 'hello\r\nworld\r\n中文\r\n')
  assert.equal(whole.to, offset)
  assert.equal(Buffer.byteLength(whole.text, 'utf8'), whole.to)

  // since 落在第一行中间:整行已收过一部分,只能从下一整行开始,不吐半行
  const mid = sliceLinesByBytes(lines, 3, Infinity)
  assert.equal(mid.text, 'world\r\n中文\r\n')
  assert.ok(mid.to > 3)
  // 行对齐后这一页从 world 的行首开始,跨度与文本字节数一致
  assert.equal(Buffer.byteLength(mid.text, 'utf8'), mid.to - Buffer.byteLength('hello\r\n', 'utf8'))

  // 游标已在末尾:空页,游标不动
  const done = sliceLinesByBytes(lines, offset, Infinity)
  assert.deepEqual(done, { text: '', to: offset, hasMore: false })
})

test('字节页:文本按原始字节给(含 ANSI),游标跨度与文本字节数严格相等', () => {
  const raw = '[31mred[0m'
  const offset = Buffer.byteLength(raw + '\r\n', 'utf8')
  const lines = [{ offset, text: 'red', raw }]
  const page = sliceLinesByBytes(lines, 0, Infinity)
  // 给的是原始字节,不是剥离后的 "red":游标正是按原始字节累进的
  assert.equal(page.text, raw + '\r\n')
  assert.equal(page.to - 0, Buffer.byteLength(page.text, 'utf8'))
  assert.ok(page.to > Buffer.byteLength('red\r\n', 'utf8'), '控制序列也算在跨度里')
})

test('字节页:超过单页上限时收页,hasMore 表示还有内容', () => {
  const lines = []
  let offset = 0
  for (const text of ['aaa', 'bbb', 'ccc']) {
    offset += Buffer.byteLength(text + '\r\n', 'utf8')
    lines.push({ offset, text, raw: text })
  }
  const first = sliceLinesByBytes(lines, 0, 5)
  assert.equal(first.text, 'aaa\r\n')
  assert.equal(first.hasMore, true)
  const second = sliceLinesByBytes(lines, first.to, 5)
  assert.equal(second.text, 'bbb\r\n')
  assert.equal(second.hasMore, true)
  const third = sliceLinesByBytes(lines, second.to, 5)
  assert.equal(third.text, 'ccc\r\n')
  assert.equal(third.hasMore, false)
  // 三页首尾相接,拼起来就是完整输出
  assert.equal(first.text + second.text + third.text, 'aaa\r\nbbb\r\nccc\r\n')
})
