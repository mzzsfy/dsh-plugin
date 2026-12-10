// 插件设置存储:全局并发上限与单配置实例上限落 `<dataDir>/settings.json`,跨项目共用。
//
// 三条约束:
//   1. 读回路径宽容。设置文件是用户资产,一个越界或手改坏掉的字段只让该字段回默认,
//      不让整份设置不可用;文件本身不是合法 JSON 时按"没有这份设置"处理,另存原文备查,
//      首次写入随即覆盖它——用户不必先手工删文件才能改设置。
//   2. 写路径严格。越界/非整数/未知键一律拒绝并给出字段名,不静默夹取:
//      用户填 64 就是想 64,悄悄改成 32 会让"我明明改了却没效果"成为无解事故。
//   3. 缺省值只有一份来源(queue.mjs / output.mjs 的常量),这里不复制字面量,避免两处漂移。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { DEFAULT_LOG_BUFFER_BYTES, MAX_LOG_BUFFER_BYTES, MIN_LOG_BUFFER_BYTES } from './output.mjs'
import { DEFAULT_INSTANCE_LIMIT, DEFAULT_MAX_CONCURRENT } from './queue.mjs'

export const SETTINGS_FILE_NAME = 'settings.json'
export const SETTINGS_VERSION = 1

// 上限区间:全局上限决定宿主同时背多少条真 PTY,单配置上限决定同一份产物被几份进程抢,
// 日志缓冲决定每条 run 常驻内存多少字节(容量在建实例时冻结,改值只影响之后新建的实例)
export const SETTINGS_LIMITS = Object.freeze({
  maxConcurrent: Object.freeze({ min: 1, max: 32, default: DEFAULT_MAX_CONCURRENT }),
  instanceLimit: Object.freeze({ min: 1, max: 16, default: DEFAULT_INSTANCE_LIMIT }),
  logBufferBytes: Object.freeze({ min: MIN_LOG_BUFFER_BYTES, max: MAX_LOG_BUFFER_BYTES, default: DEFAULT_LOG_BUFFER_BYTES }),
})
export const SETTINGS_KEYS = Object.freeze(Object.keys(SETTINGS_LIMITS))

export const DEFAULT_SETTINGS = Object.freeze(
  Object.fromEntries(SETTINGS_KEYS.map((key) => [key, SETTINGS_LIMITS[key].default])),
)

export const settingsPath = (dataDir) => join(dataDir, SETTINGS_FILE_NAME)

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// 越界判定与范围文案共用这一份,错误消息才与校验规则永远一致
const rangeError = (key, value) => {
  const { min, max } = SETTINGS_LIMITS[key]
  return {
    code: 'settings/range',
    message: `${key} 必须是 ${min}-${max} 的整数, 收到 ${JSON.stringify(value)}`,
    field: key,
  }
}

/**
 * 校验一整份设置补丁(部分更新):只认已知键,值必须是区间内的整数。
 * @returns `{ ok: true, value }` 或 `{ ok: false, error }`
 */
export function validateSettings(patch) {
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'settings/body', message: '设置必须是对象' } }
  }
  const value = {}
  for (const [key, raw] of Object.entries(patch)) {
    if (!SETTINGS_KEYS.includes(key)) {
      return { ok: false, error: { code: 'settings/unknown', message: `未知设置项 ${key}`, field: key } }
    }
    const { min, max } = SETTINGS_LIMITS[key]
    if (!Number.isInteger(raw) || raw < min || raw > max) return { ok: false, error: rangeError(key, raw) }
    value[key] = raw
  }
  return { ok: true, value }
}

/**
 * 只取文档里合法的字段(读回宽容),缺的与非法的一律不出现。
 * 与 normalizeSettings 的区别:这里不补默认,由调用方决定回退到哪一组默认值。
 */
export function pickValidSettings(document) {
  const picked = {}
  if (!isPlainObject(document)) return picked
  for (const key of SETTINGS_KEYS) {
    const raw = document[key]
    const { min, max } = SETTINGS_LIMITS[key]
    if (Number.isInteger(raw) && raw >= min && raw <= max) picked[key] = raw
  }
  return picked
}

/**
 * 从磁盘文档里取合法字段,不合法的字段跳过(读回宽容),缺的补默认。
 * @param document - 已解析的 JSON 值;非对象按空文档处理
 */
export function normalizeSettings(document) {
  return { ...DEFAULT_SETTINGS, ...pickValidSettings(document) }
}

/**
 * 建设置存储。
 * @param options - `{ dataDir, file, defaults, logger }`;file 显式给出时优先于 dataDir 派生。
 *   defaults 是文件缺失或字段非法时的回退值:调用方给了就盖过 queue.mjs 常量,
 *   这样 options / 环境相关的默认值只有调用方定义一份。
 */
export function createSettingsStore({ dataDir, file, defaults, logger = console } = {}) {
  const filePath = file ?? settingsPath(dataDir)
  // 调用方默认值同样要过一遍区间:传进来越界的默认值不该成为生效值
  const fallback = { ...DEFAULT_SETTINGS, ...pickValidSettings(defaults ?? DEFAULT_SETTINGS) }

  // 损坏文件另存一份原文:覆盖之前先留证据,用户能自己找回手写的内容
  async function quarantine(text) {
    const backup = `${filePath}.corrupt`
    try {
      await writeFile(backup, text, 'utf8')
      logger.warn?.(`[run-dashboard] 设置文件损坏, 原文已备份到 ${backup}`)
    } catch (error) {
      logger.warn?.(`[run-dashboard] 设置文件损坏且备份失败: ${String(error && error.message || error)}`)
    }
  }

  // 单次读的原始结果:{ settings, corrupt }
  async function read() {
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { settings: { ...fallback }, exists: false }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      await quarantine(text)
      return { settings: { ...fallback }, exists: true, corrupt: true }
    }
    // 合法字段按文件,缺失或非法字段回落到调用方给的默认值
    return { settings: { ...fallback, ...pickValidSettings(parsed) }, exists: true, corrupt: false }
  }

  return {
    file: filePath,
    /**
     * 读设置。文件缺失给默认值,损坏给默认值并标记 corrupt。
     * @returns `{ ok: true, value, file, exists, corrupt }` 或 `{ ok: false, error }`
     */
    async load() {
      try {
        const result = await read()
        return { ok: true, value: result.settings, file: filePath, exists: result.exists, corrupt: result.corrupt === true }
      } catch (error) {
        return { ok: false, error: { code: 'settings/read', message: `读取设置失败: ${String(error && error.message || error)}`, path: filePath } }
      }
    },
    /**
     * 部分更新设置:读出当前值(损坏/缺失按默认),叠上补丁,校验通过后整体落盘。
     * @returns `{ ok: true, value, file, saved }` 或 `{ ok: false, error }`
     */
    async update(patch) {
      const validated = validateSettings(patch)
      if (!validated.ok) return validated
      if (Object.keys(validated.value).length === 0) {
        return { ok: false, error: { code: 'settings/body', message: '没有要写入的设置项' } }
      }
      let current
      try {
        current = await read()
      } catch (error) {
        return { ok: false, error: { code: 'settings/read', message: `读取设置失败: ${String(error && error.message || error)}`, path: filePath } }
      }
      const next = { ...current.settings, ...validated.value }
      const document = { version: SETTINGS_VERSION, ...next }
      const temporary = `${filePath}.tmp`
      try {
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
        await rename(temporary, filePath)
      } catch (error) {
        return { ok: false, error: { code: 'settings/write', message: `写入设置失败: ${String(error && error.message || error)}`, path: filePath } }
      }
      return { ok: true, value: next, file: filePath, saved: Object.keys(validated.value) }
    },
  }
}