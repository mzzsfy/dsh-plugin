// 两个工具共用的分组说明、日志参数约束和业务回执。
import { AI_GROUP } from './agent-tasks.mjs'

export const DEFAULT_GROUP_RULE = `默认归 ${AI_GROUP}：忽略大小写查找同名分组，存在则复用其实际拼写，否则补建。`
export const UPDATE_GROUP_RULE = '更新时只有省略 group 才保留原分组。'
export const CONFIG_GROUP_RULE = `新建省略 group 时及 config.duplicate 的副本${DEFAULT_GROUP_RULE}${UPDATE_GROUP_RULE}`

export const ARG_ERROR = Object.freeze({
  INTERNAL: 'internal',
  RUN_INVALID: 'run/invalid',
  CONFIG_INVALID: 'config/invalid',
  LOG_INVALID_ARGUMENT: 'log/invalid-argument',
})

// HTTP 与工具都按此顺序定位第一个数值错误，游标的代次和范围由日志服务核验。
export const LOG_MINIMUM = Object.freeze({ limitLines: 1, runSeq: 1, beforeLine: 1, afterByte: 0 })
export function validateLogArgs(args) {
  const invalid = (parameter, message) => ({ code: ARG_ERROR.LOG_INVALID_ARGUMENT, parameter, message })
  for (const key of Object.keys(args)) {
    if (key !== 'runId' && !Object.hasOwn(LOG_MINIMUM, key)) return { code: ARG_ERROR.INTERNAL, parameter: key, message: `不认识的参数名: ${key}` }
  }
  if (args.runId === undefined) return invalid('runId', '缺少必填参数 runId')
  for (const [key, min] of Object.entries(LOG_MINIMUM)) {
    if (args[key] === undefined) continue
    if (!Number.isSafeInteger(args[key])) return invalid(key, `${key} 必须是整数`)
    if (args[key] < min) return invalid(key, `${key} 不能小于 ${min}`)
  }
  if (args.beforeLine !== undefined && args.afterByte !== undefined) return invalid('beforeLine', 'beforeLine 与 afterByte 互斥')
  if (typeof args.runId !== 'string' || !args.runId.trim()) return invalid('runId', 'runId 必须是非空字符串')
  return null
}

export const okResult = data => ({ ok: true, ...data })

// 未提供的可选信息不写入回执，保留显式的 null、false 和零值。
export const errorResult = (code, extra = {}) => ({
  ok: false, code, ...Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)),
})
