import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

import { createRecord } from '../src/lib/record.mjs'
import { emptyStore, runsPathOf } from '../src/lib/runs-store.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createActionTools } from '../src/tool.mjs'

const runId = 'log-contract'

async function fixture(t, { corrupted = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-agent-log-contract-'))
  const workspace = join(dataDir, 'workspace')
  const service = createService({ dataDir, spawnProcess: () => assert.fail('日志读取不应启动进程') })
  t.after(async () => {
    try {
      await service.shutdown()
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  await mkdir(workspace)
  const runsFile = runsPathOf(dataDir)
  if (corrupted) await writeFile(runsFile, '{')
  const init = await service.init()
  assert.equal(init.ok, !corrupted)
  if (corrupted) assert.equal(init.reason, 'store/corrupted')

  const record = createRecord({ runId, configId: 'demo', workspace })
  const file = logPathIn(dataDir, workspace, record.configId)
  await mkdir(dirname(file), { recursive: true })
  const seed = (runSeq) => service.store.replace({
    ...record, runSeq, cleared: true, state: 'exited', queued: false, startedAt: '2026-01-01T00:00:00.000Z',
  })
  const [tool] = createActionTools({ call: (action, args, exec) => service.runAction(action, args, exec) })
  const call = (args) => {
    assert.deepEqual(validateJsonSchemaValue(tool.parameters, args, ''), [])
    return tool.execute(args, { workspace, workspaceScoped: true })
  }
  const log = args => call({ action: 'log', id: runId, query: new URLSearchParams(args).toString() })
  return { service, record, runsFile, file, seed, call, log }
}

function expectError(result, code, fields = {}) {
  const detail = JSON.stringify(result)
  assert.equal(result.ok, false, detail)
  assert.equal(result.code, code, detail)
  for (const [key, value] of Object.entries(fields)) assert.equal(result[key], value, detail)
}

test('ACC-AGENT-31 ACC-AGENT-32 同一行号与字节在新代仍有效：旧游标被拒，重开与跟随的十二字段按原始字节返回', async (t) => {
  const { seed, file, log } = await fixture(t)
  // 三行各占 5、5、4 字节；坏字节替换为 U+FFFD 后不能按显示文本重新计数。
  await writeFile(file, Buffer.concat([Buffer.from('头\r\nN\0'), Buffer.from([0xff]), Buffer.from('\r\n尾x')]))
  seed(2)
  for (const cursor of [{ beforeLine: 2 }, { afterByte: 5 }]) {
    expectError(await log({ ...cursor, runSeq: 1 }), 'log/invalid-cursor', { runSeq: 2 })
  }

  const page = {
    ok: true, runId, runSeq: 2, cleared: true, totalLines: 3, totalBytes: 14,
    lines: ['N\0\uFFFD\r', '尾x'], firstLine: 2, firstLineByte: 5, nextByte: 14,
    atEnd: true, lossy: false, truncated: [], windowStart: null,
  }
  const opened = await log({ runSeq: 1, limitLines: 2 })
  assert.deepEqual(opened, page)
  const previous = await log({ runSeq: opened.runSeq, beforeLine: opened.firstLine })
  assert.equal(previous.ok, true)
  assert.deepEqual(previous.lines, ['头\r'])
  const first = await log({ runSeq: opened.runSeq, afterByte: opened.firstLineByte, limitLines: 1 })
  assert.deepEqual(first, { ...page, lines: ['N\0\uFFFD\r'], nextByte: 10, atEnd: false })
  const last = await log({ runSeq: first.runSeq, afterByte: first.nextByte })
  assert.deepEqual(last, { ...page, lines: ['尾x'], firstLine: 3, firstLineByte: 10 })
  const eof = await log({ runSeq: last.runSeq, afterByte: last.nextByte })
  assert.deepEqual(eof, { ...page, lines: [], firstLine: 4, firstLineByte: 14 })
})

test('ACC-AGENT-31 打开与跟随超过行数上限时分别保留末页和首页，游标仍能取完剩余行', async (t) => {
  const { seed, file, log } = await fixture(t)
  const maxLines = 3200
  const rows = Array.from({ length: maxLines + 1 }, (_, index) => `row-${index}`)
  await writeFile(file, rows.join('\n'))
  seed(2)
  const opened = await log({ limitLines: rows.length })
  assert.deepEqual(opened.lines, rows.slice(1))
  assert.equal(opened.firstLine, 2)
  assert.equal(opened.atEnd, true)
  const first = await log({ runSeq: opened.runSeq, afterByte: 0, limitLines: rows.length })
  assert.deepEqual(first.lines, rows.slice(0, maxLines))
  assert.equal(first.atEnd, false)
  const last = await log({ runSeq: first.runSeq, afterByte: first.nextByte })
  assert.deepEqual(last.lines, [`row-${maxLines}`])
  assert.equal(last.atEnd, true)
  assert.equal(last.nextByte, opened.totalBytes)
})

test('ACC-AGENT-32 ACC-AGENT-47 ACC-AGENT-52 全局记录损坏叠加多个错误时，缺失先报，数值按固定顺序，组合晚于数值', async (t) => {
  const { call, runsFile } = await fixture(t, { corrupted: true })
  const invalid = 'afterByte=-1&beforeLine=0&runSeq=0&limitLines=0'
  const cases = [
    [{ query: invalid }, 'id'],
    [{ id: runId, query: invalid }, 'limitLines'],
    [{ id: runId, query: 'afterByte=-1&beforeLine=0&runSeq=0' }, 'runSeq'],
    [{ id: runId, query: 'afterByte=-1&beforeLine=0&runSeq=1' }, 'beforeLine'],
    [{ id: runId, query: 'afterByte=-1&beforeLine=1&runSeq=1' }, 'afterByte'],
    [{ id: runId, query: 'afterByte=0&beforeLine=1&runSeq=1' }, 'beforeLine'],
    [{ id: '', query: 'afterByte=0&runSeq=1' }, 'id'],
  ]
  for (const [args, parameter] of cases) {
    expectError(await call({ action: 'log', ...args }), 'log/invalid-argument', { parameter })
  }
  for (const args of [{}, { id: ' ' }, { id: '' }]) {
    expectError(await call({ action: 'stop', ...args }), 'run/invalid', { parameter: 'id' })
  }
  expectError(await call({ action: 'stop', id: runId }), 'store/corrupted', { store: 'runs', path: runsFile })
  expectError(await call({ action: 'log', id: runId, query: 'afterByte=0&runSeq=1' }), 'store/corrupted', { store: 'runs', path: runsFile })
})

test('ACC-AGENT-22 同一越界请求依次解除损坏、记录缺失和代次冲突，未清空只豁免范围、不豁免可读性', async (t) => {
  const { service, record, runsFile, file, seed, call, log } = await fixture(t, { corrupted: true })
  const cursor = { afterByte: 9, runSeq: 2 }
  expectError(await log({ ...cursor, limitLines: 0 }), 'log/invalid-argument', { parameter: 'limitLines' })
  expectError(await log(cursor), 'store/corrupted', { store: 'runs', path: runsFile })
  await writeFile(runsFile, JSON.stringify(emptyStore()))
  const listed = await call({ action: 'list' })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.runs, [])
  expectError(await log(cursor), 'run/not-found')

  service.store.replace({ ...record, queuePosition: 1 })
  expectError(await log(cursor), 'log/invalid-cursor', { runSeq: 1 })
  const current = { ...cursor, runSeq: 1 }
  expectError(await log(current), 'log/unreadable', { reason: 'file-missing' })
  await writeFile(file, 'old\n')
  assert.deepEqual(await log(current), {
    ok: true, runId, runSeq: 1, cleared: false, totalLines: 0, totalBytes: 0,
    lines: [], firstLine: 1, firstLineByte: 0, nextByte: 0,
    atEnd: true, lossy: false, truncated: [], windowStart: null,
  })
  await writeFile(file, 'new\n')
  seed(1)
  expectError(await log(current), 'log/invalid-cursor', { runSeq: 1 })
  const valid = { ...current, afterByte: 0 }
  assert.deepEqual((await log(valid)).lines, ['new'])
  await rm(file)
  expectError(await log(valid), 'log/unreadable', { reason: 'file-missing' })
  assert.equal((await call({ action: 'run.clear', id: runId, query: 'confirm=true' })).ok, true)
  expectError(await log(cursor), 'log/deleted')
})
