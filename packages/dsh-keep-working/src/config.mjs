/**
 * 配置解析:静态默认值 + 用户覆盖。
 *
 * 所有字段都有内置默认值,缺省即安全;数值一律 clamp 到可用区间,
 * 避免误配把恢复节奏压成高频循环。
 */

/** 所有继续恢复文案共用来源前缀,避免模型误认为真人指令。 */
export const RECOVERY_PREFIX = '[keepWork] '

export const DEFAULTS = Object.freeze({
  graceMs: 3_000,
  cooldownMs: 20_000,
  maxConsecutive: 3,
  backoffFactor: 2,
  backoffMaxMs: 5 * 60_000,
  scanOnBoot: true,
  scanLimit: 8,
  /** 启动扫描只看最近一小时被写过的会话,有目标和普通会话同一口径。 */
  freshMs: 60 * 60_000,
  resumeGoals: true,
  resumePausedGoals: true,
  /** 目标回合连败上限:连续这么多个回合零产出(报错、无首字、目标没起轮)就停下。 */
  maxGoalFailures: 3,
  resumeSilentTurns: true,
  pauseWhenOffline: true,
  offlineCheckMs: 15_000,
  enforceClosure: true,
  retryableErrorPatterns: '',
  paused: false,
  continueText: `${RECOVERY_PREFIX}继续。上一步结果未知,确认后继续。`,
  continueTextMaxTokens: `${RECOVERY_PREFIX}继续。上一轮被输出上限截断,分段接着输出。`,
  continueTextSilent: `${RECOVERY_PREFIX}继续。上一轮没有可见输出,直接说明结果或继续执行。`,
  continueTextInterrupted: `${RECOVERY_PREFIX}继续。上一步结果未知,确认后继续。`,
  restartText: `${RECOVERY_PREFIX}继续,dsh已重启`,
  /** 运行中注入提示词:默认关闭,长回合不打断模型自己的节奏。 */
  closureReminder: false,
  closureReminderTokens: 30_000,
  /** 起注水位:表面计量到此值后才开始累计增量,之前一律不注入。 */
  closureReminderFloorTokens: 60_000,
  /** 两次提醒之间至少要有的工具调用次数,防止大输入大输出把提醒挤成连发。 */
  closureReminderToolCalls: 20,
  closureText:
    '[keepWork] 必须结案方式二选一: 任务阻塞时，末行单独写 TASK_BLOCKED: 原因,任务完成时末行单独写 TASK_DONE',
})

const numberOr = (value, fallback) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

const booleanOr = (value, fallback) => (typeof value === 'boolean' ? value : fallback)

const textOr = (value, fallback) =>
  typeof value === 'string' && value.trim() !== '' ? value : fallback

/** 行 config 的 volatile 字段是 boxed ref,逐字段解箱后再解析。 */
function unwrap(entry) {
  if (entry === null || typeof entry !== 'object') return {}
  const out = {}
  for (const [key, field] of Object.entries(entry)) {
    const raw = typeof field?.get === 'function' ? field.get() : field
    out[key] = raw !== null && typeof raw === 'object' ? structuredClone(raw) : raw
  }
  return out
}

/** 时长上界:超出即视为误填,按上界截断而不是让恢复实际停摆。 */
const MAX_GRACE_MS = 5 * 60 * 1000
const MAX_COOLDOWN_MS = 60 * 60 * 1000
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000
const MAX_FRESH_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TIMEOUT_MS = 2 ** 31 - 1
/** 增量提醒阈值的上界:再大就等于永不提醒,配置写错时按上界收敛。 */
const MAX_REMINDER_TOKENS = 1_000_000
/** 工具调用次数上界只防误填,不参与常态节奏。 */
const MAX_REMINDER_TOOL_CALLS = 10_000

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** 覆盖解析;未知字段忽略,非法值回落默认。 */
export function resolveConfig(input = {}, overrides = undefined) {
  const panel = unwrap(overrides ?? {})
  const value = { ...unwrap(input), ...Object.fromEntries(Object.entries(panel).filter(([, v]) => v !== undefined)) }
  return {
    graceMs: clamp(numberOr(value.graceMs, DEFAULTS.graceMs), 0, MAX_GRACE_MS),
    cooldownMs: clamp(numberOr(value.cooldownMs, DEFAULTS.cooldownMs), 0, MAX_COOLDOWN_MS),
    maxConsecutive: Math.max(1, numberOr(value.maxConsecutive, DEFAULTS.maxConsecutive)),
    backoffFactor: Math.max(1, numberOr(value.backoffFactor, DEFAULTS.backoffFactor)),
    backoffMaxMs: clamp(numberOr(value.backoffMaxMs, DEFAULTS.backoffMaxMs), 0, MAX_BACKOFF_MS),
    scanOnBoot: booleanOr(value.scanOnBoot, DEFAULTS.scanOnBoot),
    scanLimit: Math.max(1, numberOr(value.scanLimit, DEFAULTS.scanLimit)),
    freshMs: clamp(numberOr(value.freshMs, DEFAULTS.freshMs), 0, MAX_FRESH_MS),
    resumeGoals: booleanOr(value.resumeGoals, DEFAULTS.resumeGoals),
    resumePausedGoals: booleanOr(value.resumePausedGoals, DEFAULTS.resumePausedGoals),
    maxGoalFailures: Math.max(1, numberOr(value.maxGoalFailures, DEFAULTS.maxGoalFailures)),
    resumeSilentTurns: booleanOr(value.resumeSilentTurns, DEFAULTS.resumeSilentTurns),
    pauseWhenOffline: booleanOr(value.pauseWhenOffline, DEFAULTS.pauseWhenOffline),
    offlineCheckMs: clamp(numberOr(value.offlineCheckMs, DEFAULTS.offlineCheckMs), 1_000, MAX_TIMEOUT_MS),
    enforceClosure: booleanOr(value.enforceClosure, DEFAULTS.enforceClosure),
    retryableErrorPatterns:
      typeof value.retryableErrorPatterns === 'string'
        ? value.retryableErrorPatterns.trim()
        : DEFAULTS.retryableErrorPatterns,
    paused: booleanOr(value.paused, DEFAULTS.paused),
    continueText: textOr(value.continueText, DEFAULTS.continueText),
    continueTextMaxTokens: textOr(value.continueTextMaxTokens, DEFAULTS.continueTextMaxTokens),
    continueTextSilent: textOr(value.continueTextSilent, DEFAULTS.continueTextSilent),
    continueTextInterrupted: textOr(value.continueTextInterrupted, DEFAULTS.continueTextInterrupted),
    restartText: textOr(value.restartText, DEFAULTS.restartText),
    closureReminder: booleanOr(value.closureReminder, DEFAULTS.closureReminder),
    closureReminderTokens: clamp(numberOr(value.closureReminderTokens, DEFAULTS.closureReminderTokens), 0, MAX_REMINDER_TOKENS),
    closureReminderFloorTokens: clamp(
      numberOr(value.closureReminderFloorTokens, DEFAULTS.closureReminderFloorTokens),
      0,
      MAX_REMINDER_TOKENS,
    ),
    closureReminderToolCalls: clamp(
      numberOr(value.closureReminderToolCalls, DEFAULTS.closureReminderToolCalls),
      0,
      MAX_REMINDER_TOOL_CALLS,
    ),
    closureText: textOr(value.closureText, DEFAULTS.closureText),
  }
}

/** 模板占位符替换;缺失值替换为空串。 */
export function fillTemplate(template, context = {}) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) =>
    context[key] === undefined || context[key] === null ? '' : String(context[key]),
  )
}

/** 连续失败后的冷却:基础冷却 × 退避因子^n,封顶。 */
export function cooldownFor(config, consecutive) {
  if (config.cooldownMs === 0) return 0
  const factor = config.backoffFactor ** Math.max(0, consecutive - 1)
  return Math.min(config.cooldownMs * factor, config.backoffMaxMs)
}
