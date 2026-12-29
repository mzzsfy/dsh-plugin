// 插件自有事件日志: 隧道表损坏、写盘失败、激活失败等系统事件只写 dataDir,
// 不写宿主控制台。按大小轮转一份, 写盘失败静默(不能反过来依赖宿主日志)。

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const EVENT_LOG_FILE_NAME = 'events.log'
export const EVENT_LOG_ROTATED_SUFFIX = '.1'
export const EVENT_LOG_FILE_MAX_BYTES = 2 * 1024 * 1024

export function createEventLog({ dataDir }) {
  const path = join(dataDir, EVENT_LOG_FILE_NAME)
  const rotated = path + EVENT_LOG_ROTATED_SUFFIX
  const sizeOf = () => {
    try {
      return statSync(path).size
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return 0
    }
  }
  return {
    warn(message) {
      try {
        mkdirSync(dataDir, { recursive: true })
        const line = JSON.stringify({ at: new Date().toISOString(), message: String(message) }) + '\n'
        if (sizeOf() + Buffer.byteLength(line) > EVENT_LOG_FILE_MAX_BYTES) {
          rmSync(rotated, { force: true })
          try {
            renameSync(path, rotated)
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
        }
        appendFileSync(path, line)
      } catch {
        // 瞬时写盘故障不永久停写, 后续事件仍尝试落盘
      }
    },
  }
}
