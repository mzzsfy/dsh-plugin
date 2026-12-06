// 请求日志输出端: 控制台(按级别)与 JSONL 落盘(按大小轮转)。
// 落盘只写排障字段, 不写请求/响应头, 降低长期留存的隐私面。

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const REQUEST_LOG_CONSOLE_OFF = 'off'
export const REQUEST_LOG_CONSOLE_ERROR = 'error'
export const REQUEST_LOG_CONSOLE_ALL = 'all'
export const REQUEST_LOG_CONSOLE_MODES = [REQUEST_LOG_CONSOLE_OFF, REQUEST_LOG_CONSOLE_ERROR, REQUEST_LOG_CONSOLE_ALL]
export const DEFAULT_REQUEST_LOG_CONSOLE = REQUEST_LOG_CONSOLE_ERROR
export const LOG_FILE_NAME = 'requests.log'
export const LOG_FILE_ROTATED_SUFFIX = '.1'
export const REQUEST_LOG_FILE_MAX_BYTES = 2 * 1024 * 1024
const LOG_FILE_FIELDS = ['id', 'at', 'tunnel', 'targetPort', 'client', 'kind', 'method', 'path', 'status', 'ms', 'durationMs', 'bytes', 'error']
const HTTP_CLIENT_ERROR_MIN = 400
const STATUS_ABORTED = 0

const isConsoleMode = (value) => REQUEST_LOG_CONSOLE_MODES.includes(value)

function fileFieldsOf(entry) {
  const row = {}
  for (const key of LOG_FILE_FIELDS) {
    if (entry[key] !== undefined) row[key] = entry[key]
  }
  return row
}

// 一次性告警: 磁盘不可写时不逐条刷屏, 本次运行停用文件输出; 设置重开时重新尝试
function createFileSink({ dataDir, warn }) {
  const path = join(dataDir, LOG_FILE_NAME)
  const rotated = path + LOG_FILE_ROTATED_SUFFIX
  let size = null
  let failed = false
  let dirReady = false
  const fail = (error) => {
    failed = true
    dirReady = false
    warn(`请求日志写盘失败, 本次运行不再写盘: ${error.message}`)
  }
  const ensureSize = () => {
    if (size !== null) return size
    try {
      size = statSync(path).size
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      size = 0
    }
    return size
  }
  return {
    reset() {
      if (failed) {
        failed = false
        size = null
      }
    },
    write(entry) {
      if (failed) return
      try {
        if (!dirReady) {
          mkdirSync(dataDir, { recursive: true })
          dirReady = true
        }
        const line = JSON.stringify(fileFieldsOf(entry)) + '\n'
        const length = Buffer.byteLength(line)
        if (ensureSize() + length > REQUEST_LOG_FILE_MAX_BYTES) {
          rmSync(rotated, { force: true })
          try {
            renameSync(path, rotated)
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
          size = 0
        }
        appendFileSync(path, line)
        size += length
      } catch (error) {
        fail(error)
      }
    },
  }
}

// 与状态档位 errors 同构: 4xx/5xx 与客户端中断都算失败
const isErrorEntry = (entry) => entry.status === STATUS_ABORTED || entry.status >= HTTP_CLIENT_ERROR_MIN || entry.error !== undefined

function consoleLineOf(entry) {
  const parts = [
    `${entry.status}`,
    entry.kind === 'ws' ? 'WS' : entry.method,
    entry.tunnel,
    entry.path,
    `${entry.durationMs}ms`,
  ]
  if (entry.bytes > 0) parts.push(`${entry.bytes}B`)
  parts.push(`client=${entry.client || '-'}`)
  parts.push(`target=${entry.targetPort}`)
  if (entry.error !== undefined) parts.push(`error=${entry.error}`)
  return parts.join(' ')
}

export function createRequestLogSinks({ dataDir, readConsole, readFile, warn = () => {}, tag = '' }) {
  const file = createFileSink({ dataDir, warn })
  // 只在从关闭切到开启时重试写盘: 失败后本次开启期间不再逐条尝试
  let fileEnabled = false
  return {
    emit(entry) {
      if (entry === undefined) return
      const consoleMode = readConsole()
      const mode = isConsoleMode(consoleMode) ? consoleMode : DEFAULT_REQUEST_LOG_CONSOLE
      if (mode === REQUEST_LOG_CONSOLE_ALL || (mode === REQUEST_LOG_CONSOLE_ERROR && isErrorEntry(entry))) {
        const line = tag + consoleLineOf(entry)
        if (isErrorEntry(entry)) console.warn(line)
        else console.info(line)
      }
      const enabled = readFile() === true
      if (enabled && !fileEnabled) file.reset()
      fileEnabled = enabled
      if (enabled) file.write(entry)
    },
  }
}