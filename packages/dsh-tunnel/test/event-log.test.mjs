// 事件日志 BDD: 告警落插件自有文件、按大小轮转、写盘失败不外溢宿主控制台。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventLog, EVENT_LOG_FILE_NAME, EVENT_LOG_ROTATED_SUFFIX, EVENT_LOG_FILE_MAX_BYTES } from '../src/event-log.mjs'

const tempDirs = new Set()
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tunnel-event-'))
  tempDirs.add(dir)
  return dir
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test('Given 告警 When 记录 Then 追加 JSONL 且带时间与消息', () => {
  const dataDir = tempDir()
  createEventLog({ dataDir }).warn('隧道表损坏, 按空表处理')
  const rows = readFileSync(join(dataDir, EVENT_LOG_FILE_NAME), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].message, '隧道表损坏, 按空表处理')
  assert.ok(!Number.isNaN(Date.parse(rows[0].at)))
})

test('Given 文件达到上限 When 再记录 Then 轮转一份且新文件从头写', () => {
  const dataDir = tempDir()
  const path = join(dataDir, EVENT_LOG_FILE_NAME)
  writeFileSync(path, 'x'.repeat(EVENT_LOG_FILE_MAX_BYTES))
  createEventLog({ dataDir }).warn('轮转后事件')
  assert.equal(statSync(path + EVENT_LOG_ROTATED_SUFFIX).size, EVENT_LOG_FILE_MAX_BYTES)
  const rows = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((row) => row.message), ['轮转后事件'])
})

test('Given 目录不可写 When 记录 Then 不外溢宿主控制台且不抛错', () => {
  const dir = tempDir()
  const filePath = join(dir, 'not-a-dir')
  writeFileSync(filePath, 'x')
  const output = []
  const originalWarn = console.warn
  const originalError = console.error
  console.warn = (...args) => output.push(args.join(' '))
  console.error = (...args) => output.push(args.join(' '))
  try {
    assert.doesNotThrow(() => createEventLog({ dataDir: filePath }).warn('写不进去'))
  } finally {
    console.warn = originalWarn
    console.error = originalError
  }
  assert.deepEqual(output, [])
})

test('Given 写盘失败恢复 When 再记录 Then 后续事件照常落盘', () => {
  const dir = tempDir()
  const dataDir = join(dir, 'data')
  writeFileSync(dataDir, 'x')
  const log = createEventLog({ dataDir })
  log.warn('失败时事件')
  rmSync(dataDir, { force: true })
  log.warn('恢复后事件')
  const rows = readFileSync(join(dataDir, EVENT_LOG_FILE_NAME), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((row) => row.message), ['恢复后事件'])
})

test('Given 已成功写过再删数据目录 When 再记录 Then 自动重建目录并落盘', () => {
  const dataDir = join(tempDir(), 'data')
  const log = createEventLog({ dataDir })
  log.warn('首次事件')
  rmSync(dataDir, { recursive: true, force: true })
  log.warn('目录重建后事件')
  const rows = readFileSync(join(dataDir, EVENT_LOG_FILE_NAME), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((row) => row.message), ['目录重建后事件'])
})
