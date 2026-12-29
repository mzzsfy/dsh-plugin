// 请求日志输出端 BDD: 自有 JSONL 落盘、轮转、写盘失败一次性告警; 不写宿主控制台。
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

const sinksOf = (options = {}) => createRequestLogSinks({
  dataDir: options.dataDir ?? tempDir(),
  readFile: () => options.file ?? false,
  warn: options.warn ?? (() => {}),
})

test('Given 错误请求 When 输出 Then 不写宿主控制台', () => {
  const info = []
  const warn = []
  const originalInfo = console.info
  const originalWarn = console.warn
  console.info = (...args) => info.push(args.join(' '))
  console.warn = (...args) => warn.push(args.join(' '))
  try {
    const sinks = sinksOf()
    sinks.emit(entryOf({ status: 200 }))
    sinks.emit(entryOf({ status: 502, error: 'ECONNREFUSED' }))
    sinks.emit(entryOf({ status: 404 }))
  } finally {
    console.info = originalInfo
    console.warn = originalWarn
  }
  assert.deepEqual(info, [])
  assert.deepEqual(warn, [])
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
