// 走宿主编译后的两份工具定义；日志场景使用临时文件和真实服务。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { CONFIG_TOOL_NAME, TOOL_NAME, createActionTools, registerTool, projectAgentLog } from '../src/tool.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createLogWriter } from '../src/lib/log-writer.mjs'
import { PAGE_BYTE_BUDGET } from '../src/lib/log-reader.mjs'

const noopCall = async () => ({ ok: true })
const noDispatch = () => createActionTools({ call: () => assert.fail('不合法参数和帮助不得进入业务层') })

for (const tool of noDispatch()) {
  test(`${tool.name} 宿主定义：默认折叠，四个通用槽位有类型和说明，帮助包含所有动作`, async () => {
    assert.equal(tool.deferLoading, true)
    assert.deepEqual(tool.parameters.required, ['action'])
    assert.deepEqual(Object.keys(tool.parameters.properties), ['action', 'id', 'query', 'data'])
    for (const [key, property] of Object.entries(tool.parameters.properties)) {
      assert.equal(property.type, key === 'data' ? 'object' : 'string')
      assert.match(property.description, /\S/)
    }
    const help = await tool.execute({ action: 'help' })
    assert.deepEqual(help.actions.map(row => row.action), tool.parameters.properties.action.enum)
    assert.match(tool.output.render({ action: 'help' }, help)[0].text, /使用模式/)
    const invalid = await tool.execute({ action: 'help', runId: 'x' })
    assert.deepEqual([invalid.code, invalid.parameter, 'actions' in invalid], ['internal', 'runId', false])
  })

  test(`${tool.name} 宿主拒绝缺失、未知和原型属性动作，不允许错误的顶层类型`, async () => {
    const invalid = [
      {}, ...['nope', '', 'constructor', 'toString', '__proto__', 1, 1.5, null, true, {}, []].map(action => ({ action })),
      { action: 'help', query: 2 }, { action: 'help', id: false }, { action: 'help', data: [] },
      { action: tool.name === TOOL_NAME ? 'config.save' : 'exec' },
    ]
    for (const args of invalid) {
      assert.ok(validateJsonSchemaValue(tool.parameters, args, '').length, JSON.stringify(args))
      await assert.rejects(() => tool.execute(args, {}), ToolArgsError, JSON.stringify(args))
    }
  })

  test(`${tool.name} 渲染成功结果为文本，失败结果以错误码开头且携带完整对象`, () => {
    for (const result of [{ ok: true, runs: [] }, { ok: false, code: 'run/not-found' }]) {
      const blocks = tool.output.render({ action: 'list' }, result)
      assert.equal(blocks.length, 1)
      const [{ text, type }] = blocks
      assert.equal(type, 'text')
      if (!result.ok) assert.ok(text.startsWith('失败: run/not-found'))
      assert.deepEqual(JSON.parse(text.slice(text.indexOf('{'))), result)
    }
  })
}

test('注册：宿主缺服务或拒绝注册时干净跳过，注册成功后两个工具一起注销', () => {
  for (const tools of [undefined, { register() { throw new Error('宿主拒绝') } }]) {
    const dispose = registerTool({ get: () => tools }, { call: noopCall })
    assert.equal(typeof dispose, 'function')
    assert.doesNotThrow(() => dispose())
  }
  const definitions = new Set()
  const tools = { register(definition) { definitions.add(definition.name); return () => definitions.delete(definition.name) } }
  const dispose = registerTool({ get: key => key === 'tools' ? tools : undefined }, { call: noopCall })
  assert.deepEqual([...definitions], [TOOL_NAME, CONFIG_TOOL_NAME])
  dispose()
  dispose()
  assert.equal(definitions.size, 0)
})

test('合法请求按工具和动作映射一次，原执行上下文不丢失，日志超页上限仍透传服务', async () => {
  const calls = []
  const [run, config] = createActionTools({ call: async (action, args, exec) => { calls.push({ action, args, exec }); return { ok: true } } })
  const session = { agent: {} }
  const cases = [
    [run, { action: 'list' }], [run, { action: 'scan' }],
    [run, { action: 'log', id: 'r', query: 'afterByte=0&limitLines=5001' }, { runId: 'r', afterByte: 0, limitLines: 5001 }],
    [run, { action: 'stop', id: 'r', query: 'force=true' }, { runId: 'r', force: true }],
    [run, { action: 'run.clear', id: 'r', query: 'confirm=true' }, { runId: 'r', confirm: true }],
    [run, { action: 'run.abandon', id: 'r' }, { runId: 'r' }],
    [config, { action: 'config.save', data: {} }, { configuration: {} }],
    [config, { action: 'config.delete', id: 'c', query: 'expectedRevision=0' }, { configId: 'c', expectedRevision: 0 }],
    [config, { action: 'config.duplicate', id: 'c', data: { label: '副本' } }, { configId: 'c', label: '副本' }],
  ]
  for (const [tool, request, expected] of cases) {
    assert.equal((await tool.execute(request, session)).ok, true)
    const call = calls.pop()
    assert.equal(call.action, request.action)
    assert.equal(call.exec, session)
    if (expected) assert.deepEqual(call.args, expected)
    assert.equal(calls.length, 0)
  }
})

test('校验顺序：未知字段先于必填，必填先于数值，数值先于组合，全部先于记录查找', async () => {
  const [run, config] = noDispatch()
  for (const [tool, request, code, parameter] of [
    [run, { action: 'start', bogus: 1 }, 'internal', 'bogus'],
    [run, { action: 'list', foo: 1 }, 'internal', 'foo'],
    [run, { action: 'log', id: 'r', pattern: 'x' }, 'internal', 'pattern'],
    [run, { action: 'log', id: 'r', sessionId: 's' }, 'internal', 'sessionId'],
    [run, { action: 'log', query: 'limitLines=0' }, 'log/invalid-argument', 'id'],
    [run, { action: 'run.clear', query: 'confirm=true' }, 'run/invalid', 'id'],
    [run, { action: 'stop', id: 'r', query: 'force=1' }, 'run/invalid', 'force'],
    [config, { action: 'config.save', data: {}, query: 'expectedRevision=1.5' }, 'config/invalid', 'expectedRevision'],
    [config, { action: 'config.delete', id: 'c', query: 'expectedRevision=-1' }, 'config/invalid', 'expectedRevision'],
    [config, { action: 'config.duplicate', id: 'c', query: 'expectedRevision=null' }, 'config/invalid', 'expectedRevision'],
  ]) {
    const result = await tool.execute(request)
    assert.deepEqual([result.ok, result.code, result.parameter], [false, code, parameter], JSON.stringify(request))
    assert.match(result.message, /\S/)
  }
  for (const [query, parameter] of [
    ['afterByte=-1&beforeLine=0&runSeq=0&limitLines=0', 'limitLines'],
    ['afterByte=-1&beforeLine=0&runSeq=0', 'runSeq'], ['afterByte=-1&beforeLine=0', 'beforeLine'],
    ['afterByte=-1&beforeLine=1', 'afterByte'], ['afterByte=0&beforeLine=1&runSeq=1', 'beforeLine'],
    ['beforeLine=1.5', 'beforeLine'], ['runSeq=bad', 'runSeq'], ['limitLines=1e3', 'limitLines'], ['afterByte=NaN', 'afterByte'],
  ]) {
    const result = await run.execute({ action: 'log', id: 'missing', query })
    assert.deepEqual([result.code, result.parameter], ['log/invalid-argument', parameter], query)
  }
})

test('日志投影：只替换行文本，不修改源对象、坐标、截断与损失信息，失败及非日志结果不变', () => {
  const source = {
    ok: true, runId: 'r1', runSeq: 2, cleared: true, totalLines: 40, totalBytes: 900,
    lines: [{ line: 38, byteStart: 820, text: 'a' }, { line: 39, byteStart: 840, text: 'b' }],
    firstLine: 38, firstLineByte: 820, nextByte: 880, atEnd: false, lossy: false,
    truncated: [{ byteOffset: 900, shownBytes: 10, totalBytes: 40 }], windowStart: { byte: 0, line: 1 },
  }
  const before = structuredClone(source)
  assert.deepEqual(projectAgentLog(source), { ...before, lines: ['a', 'b'] })
  assert.deepEqual(source, before)
  for (const other of [{ ok: false, code: 'log/deleted' }, { ok: true, runs: [] }]) assert.equal(projectAgentLog(other), other)
})

async function logFixture(t, { text, windowBytes, droppedBytes = 0 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-tool-log-'))
  const workspace = join(dataDir, 'workspace')
  const path = logPathIn(dataDir, workspace, 'c')
  const service = createService({ dataDir, windowBytes, spawnProcess: () => assert.fail('本用例不拉进程') })
  t.after(async () => {
    try { await service.shutdown() } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await mkdir(workspace)
  await mkdir(dirname(path), { recursive: true })
  if (text !== undefined) await writeFile(path, text)
  await service.init()
  service.store.replace({ runId: 'r', runSeq: 3, workspace, configId: 'c', cleared: true, state: 'exited', status: 'exited', droppedBytes })
  const [run] = createActionTools({ call: (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true }) })
  const log = fields => run.execute({ action: 'log', id: 'r', query: new URLSearchParams(fields).toString() })
  return { service, log, path, run }
}

test('清理与放弃：只将布尔 false 和未确认交给真实业务层，不合法值先于记录查找拒绝', async t => {
  const { run } = await logFixture(t)
  for (const action of ['run.clear', 'run.abandon']) {
    for (const query of ['', 'confirm=false']) {
      const reply = await run.execute({ action, id: 'missing', query })
      assert.equal(reply.code, action === 'run.clear' ? 'run/clear-rejected' : 'run/abandon-rejected')
      assert.equal(reply.reason, 'confirm-required')
    }
    for (const query of ['confirm=yes', 'confirm=1']) assert.equal((await run.execute({ action, id: 'r', query })).parameter, 'confirm')
  }
})

test('工具与服务：成功键齐全，Agent 侧是 string[]，HTTP 所用行对象的坐标不变', async t => {
  const { service, log } = await logFixture(t, { text: Array.from({ length: 40 }, (_, i) => `line${i + 1}\n`).join('') })
  const page = await log({ limitLines: 5 })
  const raw = await service.readLog({ runId: 'r', limitLines: 5 })
  assert.deepEqual(Object.keys(page).sort(), ['atEnd', 'cleared', 'firstLine', 'firstLineByte', 'lines', 'lossy', 'nextByte', 'ok', 'runId', 'runSeq', 'totalBytes', 'totalLines', 'truncated', 'windowStart'].sort())
  assert.deepEqual(page.lines, ['line36', 'line37', 'line38', 'line39', 'line40'])
  assert.equal(typeof raw.lines[0].line, 'number')
  assert.equal(typeof raw.lines[0].byteStart, 'number')
  assert.deepEqual(page, { ...raw, lines: raw.lines.map(row => row.text) })
})

test('ACC-AGENT-25 恢复后的剩余字节包含写失败空洞', async t => {
  const { log, path } = await logFixture(t, { droppedBytes: 6 })
  const writer = createLogWriter({ file: path, writeImpl: async (handle, buf, pos) => {
    if (buf.toString() === '丢失') throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return handle.write(buf, 0, buf.length, pos)
  } })
  try {
    await writer.write('a\n')
    await writer.write('丢失')
    await writer.write('b\n')
  } finally { await writer.close() }
  assert.equal(writer.state().droppedBytes, 6)
  const first = await log({ runSeq: 3, limitLines: 1, afterByte: 0 })
  assert.equal(first.nextByte, 2)
  assert.equal(first.totalBytes - first.nextByte, 8)
  const last = await log({ runSeq: 3, limitLines: 1, afterByte: first.nextByte })
  assert.equal(last.nextByte, first.totalBytes)
  assert.equal(last.atEnd, true)
})

test('工具 log：长行被截短后按 nextByte 续读，窗口边界向上翻页无重复', async t => {
  const huge = 'z'.repeat(PAGE_BYTE_BUDGET + 1000)
  const text = `${huge}\nafter\n${huge}`
  const { log } = await logFixture(t, { text, windowBytes: huge.length + 2 })
  const first = await log({ limitLines: 1 })
  assert.equal(first.ok, true)
  assert.equal(first.truncated.length, 1)
  assert.equal(typeof first.lines[0], 'string')
  assert.ok(Buffer.byteLength(first.lines[0], 'utf8') <= PAGE_BYTE_BUDGET)
  const cut = first.truncated[0]
  assert.equal(cut.totalBytes, huge.length)
  assert.equal(cut.byteOffset, Buffer.byteLength(`${huge}\nafter\n`))
  assert.equal(first.atEnd, false)
  const { runSeq } = first
  const second = await log({ afterByte: first.nextByte, runSeq, limitLines: 10 })
  assert.equal(second.runSeq, runSeq)
  assert.equal(second.lines.length, 1)
  assert.ok(second.lines[0].length > 900)
  assert.equal(second.nextByte, Buffer.byteLength(text))
  assert.equal(second.atEnd, true)
  assert.equal(second.firstLineByte, first.nextByte)
  assert.deepEqual(second.truncated, [])
  assert.equal(PAGE_BYTE_BUDGET, 256 * 1024)
  const edge = await log({ runSeq, beforeLine: first.firstLine })
  assert.ok(edge.windowStart)
  const start = await log({ runSeq, afterByte: edge.windowStart.byte })
  assert.equal(start.firstLineByte, edge.windowStart.byte)
  assert.equal(start.atEnd, false)
  assert.deepEqual(start.lines, ['after'])
  assert.deepEqual(start.truncated, [])
  assert.equal(start.nextByte, cut.byteOffset)
  const next = await log({ runSeq, afterByte: start.nextByte })
  assert.equal(next.lines.length, 1)
  assert.deepEqual(next.truncated, [cut])
  assert.equal(next.nextByte, first.nextByte)
  for (let n = 0; n < 2; n++) {
    const prior = await log({ runSeq, beforeLine: edge.windowStart.line })
    assert.equal(prior.atEnd, true)
    assert.deepEqual(prior.lines, [])
  }
})

test('工具 log：末行是短行时先给短末行，不越过它去读超长行', async t => {
  const { log } = await logFixture(t, { text: `${'z'.repeat(PAGE_BYTE_BUDGET + 1000)}\nafter\n` })
  const page = await log({ limitLines: 10 })
  assert.deepEqual(page.lines, ['after'])
  assert.deepEqual(page.truncated, [])
  assert.equal(page.atEnd, true)
})
