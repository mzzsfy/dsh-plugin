// 请求日志输出端 BDD: 控制台按级别输出、JSONL 落盘、轮转、写盘失败一次性告警。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRequestLogSinks, LOG_FILE_NAME, LOG_FILE_ROTATED_SUFFIX, REQUEST_LOG_FILE_MAX_BYTES } from '../src/request-log-sink.mjs'

const tempDirs = new Set()
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tunnel-sink-'))
  tempDirs.add(dir)
  return dir
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const entryOf = (patch = {}) => ({
  id: 1,
  at: '2026-12-06T10:00:00.000Z',
  tunnel: 'app',
  targetPort: 8090,
  client: '127.0.0.1',
  kind: 'http',
  method: 'GET',
  path: '/p/app/x',
  status: 200,
  ms: 3,
  durationMs: 12,
  bytes: 1024,
  ...patch,
})

function captureConsole() {
  const lines = { info: [], warn: [] }
  const originalInfo = console.info
  const originalWarn = console.warn
  console.info = (...args) => lines.info.push(args.join(' '))
  console.warn = (...args) => lines.warn.push(args.join(' '))
  return {
    lines,
    restore() {
      console.info = originalInfo
      console.warn = originalWarn
    },
  }
}

const sinksOf = (options = {}) => createRequestLogSinks({
  dataDir: options.dataDir ?? tempDir(),
  readConsole: () => options.console ?? 'off',
  readFile: () => options.file ?? false,
  warn: options.warn ?? (() => {}),
})

test('Given 控制台关闭 When 任何请求 Then 不输出', () => {
  const capture = captureConsole()
  try {
    const sinks = sinksOf({ console: 'off' })
    sinks.emit(entryOf())
    sinks.emit(entryOf({ status: 502, error: 'ECONNREFUSED' }))
    assert.deepEqual(capture.lines.info, [])
    assert.deepEqual(capture.lines.warn, [])
  } finally { capture.restore() }
})

test('Given error 档 When 普通请求与错误请求 Then 只输出错误/中断到 warn', () => {
  const capture = captureConsole()
  try {
    const sinks = sinksOf({ console: 'error' })
    sinks.emit(entryOf({ status: 200 }))
    sinks.emit(entryOf({ status: 502, error: 'ECONNREFUSED' }))
    sinks.emit(entryOf({ status: 0, error: '客户端断开' }))
    assert.deepEqual(capture.lines.info, [])
    assert.equal(capture.lines.warn.length, 2)
    assert.match(capture.lines.warn[0], /^502 GET app \/p\/app\/x 12ms 1024B client=127\.0\.0\.1 target=8090 error=ECONNREFUSED$/)
  } finally { capture.restore() }
})

test('Given all 档 When 普通请求 Then 输出 info 行且含耗时/字节/客户端', () => {
  const capture = captureConsole()
  try {
    const sinks = sinksOf({ console: 'all' })
    sinks.emit(entryOf())
    assert.equal(capture.lines.info.length, 1)
    assert.match(capture.lines.info[0], /^200 GET app \/p\/app\/x 12ms 1024B client=127\.0\.0\.1 target=8090$/)
  } finally { capture.restore() }
})

test('Given 非法控制台档位 When 输出 Then 回退默认 error 档', () => {
  const capture = captureConsole()
  try {
    const sinks = sinksOf({ console: 'bogus' })
    sinks.emit(entryOf())
    assert.deepEqual(capture.lines.info, [])
  } finally { capture.restore() }
})

test('Given 落盘开启 When 记录 Then 追加 JSONL 且不含请求头', () => {
  const dataDir = tempDir()
  const sinks = sinksOf({ file: true, dataDir })
  sinks.emit(entryOf({ reqHeaders: { host: 'entry.example' }, resHeaders: { 'content-type': 'text/html' } }))
  sinks.emit(entryOf({ id: 2, status: 404 }))
  const lines = readFileSync(join(dataDir, LOG_FILE_NAME), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0])
  assert.equal(first.tunnel, 'app')
  assert.equal(first.durationMs, 12)
  assert.equal('reqHeaders' in first, false)
  assert.equal('resHeaders' in first, false)
  assert.equal(JSON.parse(lines[1]).status, 404)
})

test('Given 落盘关闭 When 记录 Then 不创建文件', () => {
  const dataDir = tempDir()
  sinksOf({ file: false, dataDir }).emit(entryOf())
  assert.throws(() => statSync(join(dataDir, LOG_FILE_NAME)))
})

test('Given 文件达到上限 When 再写 Then 轮转一份且新文件从头写', () => {
  const dataDir = tempDir()
  const sinks = sinksOf({ file: true, dataDir })
  const filler = 'x'.repeat(350)
  // 单条约 500B, 写满 2MiB 需要 4000 条以上
  for (let index = 0; index < Math.ceil(REQUEST_LOG_FILE_MAX_BYTES / 400) + 10; index += 1) {
    sinks.emit(entryOf({ id: index + 1, path: '/' + filler }))
  }
  assert.ok(statSync(join(dataDir, LOG_FILE_NAME)).size <= REQUEST_LOG_FILE_MAX_BYTES)
  assert.ok(statSync(join(dataDir, LOG_FILE_NAME + LOG_FILE_ROTATED_SUFFIX)).size > 0)
})

test('Given 目录不可写 When 记录 Then 只告警一次且后续静默', () => {
  const dir = tempDir()
  const filePath = join(dir, 'not-a-dir')
  const warnings = []
  // dataDir 指向一个已存在的普通文件: mkdir 必然失败
  writeFileSync(filePath, 'x')
  const sinks = sinksOf({ file: true, dataDir: filePath, warn: (line) => warnings.push(line) })
  sinks.emit(entryOf())
  sinks.emit(entryOf({ id: 2 }))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /请求日志写盘失败/)
})

test('Given tag When 输出 Then 行首带插件前缀便于 grep', () => {
  const capture = captureConsole()
  try {
    const sinks = createRequestLogSinks({
      dataDir: tempDir(),
      readConsole: () => 'error',
      readFile: () => false,
      tag: 'dsh-tunnel: ',
    })
    sinks.emit(entryOf({ status: 502, error: 'ECONNREFUSED' }))
    assert.equal(capture.lines.warn.length, 1)
    assert.match(capture.lines.warn[0], /^dsh-tunnel: 502 GET app /)
  } finally { capture.restore() }
})

test('Given error 档 When 4xx Then 与 errors 档同构按失败输出 warn', () => {
  const capture = captureConsole()
  try {
    const sinks = createRequestLogSinks({ dataDir: tempDir(), readConsole: () => 'error', readFile: () => false })
    sinks.emit(entryOf({ status: 404 }))
    assert.equal(capture.lines.warn.length, 1)
    assert.equal(capture.lines.info.length, 0)
  } finally { capture.restore() }
})
