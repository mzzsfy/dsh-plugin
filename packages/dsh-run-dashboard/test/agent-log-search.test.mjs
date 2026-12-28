import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createActionTools } from '../src/tool.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createAgentLogSearch, MAX_SEARCH_UNITS } from '../src/lib/agent-log-search.mjs'
import { createDeepSearch, TRUNCATED_AT, CONTEXT_RADIUS, MAX_SNAPSHOTS_PER_PANEL } from '../src/lib/deep-search.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

async function fixture(t, text, windowBytes) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-agent-search-'))
  const workspace = join(dataDir, 'workspace')
  const fake = createFakeSubprocess()
  const panel = createDeepSearch({ lookup: id => service.recordOf(id), corrupted: () => false,
    limitBytes: () => 1024 * 1024, windowOfResolved: (...args) => service.windowOfResolved(...args) })
  const service = createService({ dataDir, windowBytes, deepSearch: panel, spawnProcess: spec => fake.spawn(spec) })
  t.after(async () => {
    try { await service.shutdown() } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await mkdir(workspace)
  await service.init()
  const add = async (runId, value) => {
    const path = logPathIn(dataDir, workspace, runId)
    await mkdir(dirname(path), { recursive: true })
    if (value !== undefined) await writeFile(path, value)
    service.store.replace({ runId, runSeq: 3, workspace, configId: runId, cleared: true, state: 'exited' })
    return path
  }
  const path = await add('r', text)
  const [run] = createActionTools({ call: (action, args, context) => service.runAction(action, args,
    { workspace, workspaceScoped: true, sessionId: 'a', ...context }) })
  const search = (query, id = 'r', context = {}) => run.execute({ action: 'log.search', id,
    query: typeof query === 'string' ? query : new URLSearchParams(query).toString() }, context)
  return { run, service, search, panel, workspace, path, add, fake }
}

test('R-SEARCH 按原编号搜到尾页之外的内容；忽略颜色、按出现位置计数，保留中文码点列和行首字节', async t => {
  const { search, run, fake } = await fixture(t, '头\r\n😀\x1b[31mERR\x1b[0mor error\r\nerrors\nA+B&x=y\n' + '普通输出\n'.repeat(150))
  assert.equal((await run.execute({ action: 'log', id: 'r' }, {})).lines.includes('errors'), false)
  const result = await search('q=error&wholeWord=true')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual([result.runId, result.runSeq, result.totalMatches, result.nextQuery], ['r', 3, 2, null])
  assert.deepEqual(result.items.map(({ index, line, byte, column }) => [index, line, byte, column]), [[1, 2, 5, 2], [2, 2, 5, 8]])
  assert.equal(result.items[0].summary, '😀ERRor error')
  assert.equal((await search('q=error&caseSensitive=true&wholeWord=true')).totalMatches, 1)
  assert.equal((await search('q=A%2BB%26x%3Dy')).items[0].line, 4)
  const none = await search('q=missing')
  assert.deepEqual([none.totalMatches, none.items, none.snapshotId, none.nextQuery], [0, [], null, null])
  assert.equal(fake.spawned.length, 0)
})

test('R-SEARCH 按快照续页，查看命中上下文，追加不漂移，释放不清日志', async t => {
  const { search, path, run, service } = await fixture(t, Array.from({ length: 127 }, (_, n) => `entry-${n + 1}\n`).join(''))
  const first = await search('q=entry&limit=7')
  assert.equal(first.items.length, 7)
  assert.equal(first.totalMatches, 127)
  await appendFile(path, 'entry-new\n')
  const second = await search(first.nextQuery)
  assert.deepEqual(second.items.map(row => row.index), [8, 9, 10, 11, 12, 13, 14])
  const crossing = await search({ snapshotId: first.snapshotId, offset: 98, limit: 6 })
  assert.deepEqual(crossing.items.map(row => row.line), [99, 100, 101, 102, 103, 104])
  const detail = await search({ snapshotId: first.snapshotId, matchIndex: 127, context: 2 })
  assert.equal(detail.matchLine, 127)
  assert.equal(detail.firstLine, 125)
  assert.deepEqual(detail.lines, ['entry-125', 'entry-126', 'entry-127'])
  assert.equal((await search({ snapshotId: first.snapshotId, release: true })).ok, true)
  assert.equal((await search(first.nextQuery)).code, 'log/invalid-cursor')
  assert.ok(service.recordOf('r'))
  assert.equal((await run.execute({ action: 'log', id: 'r' }, {})).ok, true)
})

test('R-SEARCH 未换行的末尾继续追加，旧快照的上下文内容和截断信息不变', async t => {
  const { path, search, service } = await fixture(t, 'partial')
  const { snapshotId } = await search('q=partial')
  const query = { snapshotId, matchIndex: 1 }
  const before = await search(query)
  const extra = Buffer.from('-next\n')
  await appendFile(path, extra)
  service.logWindows.peek('r').push('partial'.length, extra)
  assert.deepEqual((await search(query)), before)
  assert.equal((await search('q=partial-next')).totalMatches, 1)
})

test('R-SEARCH 快照与原任务、工作区和会话绑定；面板与不同会话的同一日志检索互不顶替', async t => {
  const { panel, search, add, workspace } = await fixture(t, 'private-source\n')
  await add('other', 'public\n')
  const panelArgs = { panelId: 'a', runId: 'r', pattern: 'private', caseSensitive: false, regex: false, wholeWord: false }
  const fromPanel = await panel.start(panelArgs)
  const first = await search('q=private')
  const detail = { snapshotId: first.snapshotId, matchIndex: 1 }
  for (const ctx of [{ workspace: null }, { workspace: dirname(workspace) }]) {
    for (const query of ['q=private', detail, { snapshotId: first.snapshotId, release: true }]) {
      const denied = await search(query, 'r', ctx)
      assert.equal(denied.code, 'workspace/unavailable')
      assert.doesNotMatch(JSON.stringify(denied), /private-source/)
    }
  }
  assert.equal((await search(detail, 'other')).code, 'log/invalid-cursor')
  assert.equal((await search(detail, 'r', { sessionId: 'b' })).code, 'log/invalid-cursor')
  assert.equal((await search({ snapshotId: first.snapshotId, release: true }, 'r', { sessionId: 'b' })).code, 'log/invalid-cursor')
  assert.equal((await search({ ...detail, snapshotId: fromPanel.snapshotId })).code, 'log/invalid-cursor')
  assert.equal((await search('q=source', 'r', { sessionId: 'b' })).totalMatches, 1)
  assert.deepEqual((await search(detail)).lines, ['private-source'])
  assert.equal((await panel.page({ panelId: 'a', snapshotId: fromPanel.snapshotId, page: 1 })).ok, true)
})

test('R-SEARCH 窗口首行从真实行首匹配，不查之前的行；同长度改写、换代、清理后旧快照不可读', async t => {
  const prefix = 'x'.repeat(5000) + '\n起点' + '😀'.repeat(1000)
  const { search, service, path } = await fixture(t, prefix + '故障尾部\n', 3800)
  assert.equal((await search('q=起点')).items[0].column, 1)
  const first = await search('q=故障')
  assert.equal(first.windowStart, 2)
  assert.equal(first.items[0].column, 1003)
  assert.equal(first.items[0].inTruncatedTail, true)
  assert.match(first.items[0].summary, /故障尾部/)
  const near = await search({ snapshotId: first.snapshotId, matchIndex: 1, context: 0 })
  assert.deepEqual(near.match, first.items[0])
  assert.equal(near.truncated[0].lineIndex, 0)
  assert.doesNotMatch(near.lines[0], /\ufffd/)
  assert.equal((await search('q=xxxxx')).totalMatches, 0)
  assert.equal((await search({ snapshotId: first.snapshotId, offset: 0 })).code, 'log/invalid-cursor')
  const same = await search('q=故障')
  await writeFile(path, prefix + '不同内容\n')
  assert.equal((await search({ snapshotId: same.snapshotId, matchIndex: 1 })).code, 'log/invalid-cursor')
  const fresh = await search('q=不同')
  service.store.update('r', { runSeq: 4 })
  assert.equal((await search({ snapshotId: fresh.snapshotId, offset: 0 })).code, 'log/invalid-cursor')
  await service.clear('r')
  assert.equal((await search('q=故障')).code, 'log/deleted')
  assert.equal((await search('q=x', 'absent')).code, 'run/not-found')
})

test('R-SEARCH 会话不再访问时快照总量有界，淘汰最久未使用项；仅在归属正确时读快照', async t => {
  const { search } = await fixture(t, 'ready\n')
  const by = (sessionId, query) => search(query, 'r', { sessionId: String(sessionId) })
  const cursors = []
  for (let i = 0; i < MAX_SNAPSHOTS_PER_PANEL; i++) {
    const { snapshotId } = await by(i, 'q=ready')
    cursors.push({ snapshotId, offset: 0 })
  }
  assert.equal((await by(0, cursors[0])).ok, true)
  assert.equal((await by('empty', 'q=absent')).totalMatches, 0)
  assert.equal((await by(1, cursors[1])).ok, true)
  assert.equal((await by(0, cursors[0])).ok, true)
  for (let i = 2; i < cursors.length; i++) assert.equal((await by(i, cursors[i])).ok, true)
  assert.equal((await by('next', 'q=ready')).totalMatches, 1)
  assert.equal((await by(1, cursors[1])).code, 'log/invalid-cursor')
  assert.equal((await by(0, cursors[0])).ok, true)
})

test('R-SEARCH 超过命中上限明确截断，不伪造精确总数或循环续页', async t => {
  const { search } = await fixture(t, 'abc\n'.repeat(TRUNCATED_AT + 1))
  const first = await search('q=abc')
  assert.equal(first.totalMatches, null)
  assert.equal(first.truncatedAt, TRUNCATED_AT)
  const last = await search({ snapshotId: first.snapshotId, offset: TRUNCATED_AT - 1 })
  assert.equal(last.nextQuery, null)
  assert.equal(last.items[0].index, TRUNCATED_AT)
  assert.match(last.hint, /精确|缩小/)
})

test('R-SEARCH 通过真实工具读取一次性日志，未清空、文件缺失和零命中分开处理', async t => {
  const { run, search, service, workspace } = await fixture(t)
  assert.equal((await search('q=bad')).code, 'log/unreadable')
  service.store.update('r', { cleared: false })
  assert.equal((await search('q=bad')).reason, 'not-cleared')
  const once = await run.execute({ action: 'exec', data: { command: process.execPath, args: ['-e', 'console.log("once-result")'] } }, {})
  const result = await search('q=once-result', once.runId)
  assert.equal(result.totalMatches, 1, JSON.stringify(result))
  const healthy = service.store.isCorrupted
  service.store.isCorrupted = () => true
  try {
    assert.equal((await search('q=bad')).code, 'store/corrupted')
    assert.equal((await search({ snapshotId: result.snapshotId, matchIndex: 1 }, once.runId)).matchLine, 1)
  } finally { service.store.isCorrupted = healthy }
  assert.equal((await search('q=once-result', once.runId, { workspace: dirname(workspace) })).reason, 'workspace-mismatch')
  assert.equal((await run.execute({ action: 'run.clear', id: once.runId, query: 'confirm=true' }, {})).ok, true)
  assert.equal((await search({ snapshotId: result.snapshotId, matchIndex: 1 }, once.runId)).code, 'log/deleted')
})

test('R-SEARCH 续页只读一次冻结前缀，不重复统计全文件行数；普通 log 仍报告总行数', async t => {
  const { run, search, service } = await fixture(t)
  const { runId } = await run.execute({ action: 'exec', data: { command: process.execPath,
    args: ['-e', 'for(let n=0;n<100;n++) console.log("item",n)'] } }, {})
  const first = await search('q=item&limit=1', runId)
  assert.equal(first.totalMatches, 100)
  let bytes = 0
  const record = service.recordOf(runId)
  const openReader = record.openReader
  record.openReader = async () => {
    const opened = await openReader()
    const read = opened.handle.read.bind(opened.handle)
    opened.handle.read = async (...args) => {
      const result = await read(...args)
      bytes += result.bytesRead
      return result
    }
    return opened
  }
  assert.equal((await search(first.nextQuery, runId)).items[0].index, 2)
  assert.equal(bytes, first.fileBytes)
  bytes = 0
  const detail = await search({ snapshotId: first.snapshotId, matchIndex: 51, context: 1 }, runId)
  assert.deepEqual(detail.lines, ['item 49', 'item 50', 'item 51'])
  assert.equal(bytes, first.fileBytes)
  assert.equal((await run.execute({ action: 'log', id: runId }, {})).totalLines, 100)
})

// 模拟同一文件在某一次异步读取时才被改写或释放，不依赖系统调度时序。
function mutableLog(text, windowStartByte = 0) {
  const bytes = Buffer.from(text)
  const record = { runId: 'r', runSeq: 1, cleared: true }
  const handle = {
    stat: async () => ({ size: bytes.length }),
    async read(target, offset, length, position) {
      await handle.beforeRead?.(length)
      const bytesRead = bytes.copy(target, offset, position, position + length)
      handle.afterRead?.()
      return { bytesRead }
    },
  }
  const engine = createAgentLogSearch({ lookup: () => record, limitBytes: () => 1024 * 1024,
    windowOfResolved: (_, consume) => consume({ handle, resolved: { clean: true, runSeq: 1, windowStartByte, writtenPos: bytes.length } }) })
  const search = fields => engine.search({ runId: 'r', limit: 1, ...fields }, { workspace: 'ws', sessionId: 'session' })
  return { search, handle, bytes }
}

test('R-SEARCH 首行之前的换行被原位改写，旧页不能继续给出错误的绝对行号和列号', async () => {
  const { search, bytes } = mutableLog('x\nmatch\n', 2)
  const original = await search({ q: 'match' })
  assert.equal(original.items[0].line, 2)
  bytes.write('xxmatch\n')
  assert.equal((await search({ snapshotId: original.snapshotId, offset: 0 })).code, 'log/invalid-cursor')
  assert.equal((await search({ q: 'match' })).items[0].column, 3)
})

test('R-SEARCH 建表途中首行边界消失或新增，不能把过时行首与新内容组合为有效快照', async () => {
  for (const [from, to] of [['x\n', 'xx'], ['xx', 'x\n']]) {
    const { search, handle, bytes } = mutableLog(from + 'match\n', 2)
    handle.afterRead = () => { delete handle.afterRead; bytes.write(to) }
    const result = await search({ q: 'match' })
    assert.equal(result.code, 'log/invalid-cursor', JSON.stringify(result))
    const fresh = await search({ q: 'match' })
    const { line, byte, column } = fresh.items[0]
    assert.deepEqual([line, byte, column], to === 'xx' ? [1, 0, 3] : [2, 2, 1])
  }
})

test('R-SEARCH 上下文刚复制就被写回原文，也不能返回未校验过的行', async () => {
  const { search, handle, bytes } = mutableLog('match\n')
  const { snapshotId } = await search({ q: 'match' })
  bytes.write('other')
  handle.afterRead = () => { delete handle.afterRead; bytes.write('match') }
  const result = await search({ snapshotId, matchIndex: 1 })
  assert.equal(result.code, 'log/invalid-cursor', JSON.stringify(result))
  assert.equal(Object.hasOwn(result, 'lines'), false)
})

for (const cause of ['改写', '释放']) {
  test(`R-SEARCH 读取上下文期间${cause}，不交付矛盾内容或误报文件丢失`, async () => {
    const { search, handle, bytes } = mutableLog('match\nnext\n')
    const { snapshotId } = await search({ q: 'match' })
    handle.beforeRead = async () => {
      delete handle.beforeRead
      if (cause === '改写') bytes.write('other')
      else await search({ snapshotId, release: true })
    }
    const result = await search({ snapshotId, matchIndex: 1 })
    assert.equal(result.code, 'log/invalid-cursor', JSON.stringify(result))
    assert.equal(Object.hasOwn(result, 'lines'), false)
  })
}

test('R-SEARCH 仅运行工具提供单一内容搜索入口，拒绝空词、混用模式、越界和自行指定归属', async () => {
  const [run, config] = createActionTools({ call: () => assert.fail('非法请求不得进入业务层') })
  assert.equal(config.parameters.properties.action.enum.includes('log.search'), false)
  const unknown = { q: 'q=a&q=b', regex: 'q=a&regex=true', panelId: 'q=a&panelId=x', workspace: 'q=a&workspace=x',
    afterByte: 'q=a&afterByte=1', path: 'q=a&path=x' }
  for (const [parameter, query] of Object.entries(unknown)) {
    const result = await run.execute({ action: 'log.search', id: 'r', query })
    assert.deepEqual([result.ok, result.code, result.parameter], [false, 'internal', parameter], query)
  }
  const invalid = {
    q: ['', 'q=+', 'q=a&snapshotId=x', `q=${'a'.repeat(MAX_SEARCH_UNITS + 1)}`, 'q=a%0Ab'],
    offset: ['q=a&offset=1', 'snapshotId=x&offset=1&release=true'], limit: ['q=a&limit=0', 'snapshotId=x&matchIndex=1&limit=1'],
    caseSensitive: ['q=a&caseSensitive=1', 'snapshotId=x&caseSensitive=true'], wholeWord: ['q=a&wholeWord=no'],
    matchIndex: ['q=a&matchIndex=1', 'snapshotId=x&matchIndex=0'], release: ['snapshotId=x&release=false'],
    context: ['q=a&context=1', `snapshotId=x&matchIndex=2&context=${CONTEXT_RADIUS + 1}`],
  }
  for (const [parameter, queries] of Object.entries(invalid)) {
    for (const query of queries) {
      const result = await run.execute({ action: 'log.search', id: 'r', query })
      assert.deepEqual([result.ok, result.code, result.parameter], [false, 'log/invalid-argument', parameter], query)
    }
  }
  const args = { action: 'help', query: 'target=log.search' }
  const help = await run.execute(args)
  assert.equal(help.actions[0].parameters.query.required, true)
  const overview = await run.execute({ action: 'help' })
  assert.deepEqual(overview.actions.filter(row => row.parameters.query.required).map(row => row.action), ['log.search'])
  const text = run.output.render(args, help)[0].text
  assert.match(text, /query（必填）.*q.*snapshotId/)
  assert.match(text, /nextQuery/)
  assert.match(text, /snapshotId=.*matchIndex=/)
  assert.match(text, /保留窗口/)
})
