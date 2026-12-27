/** 所有继续恢复文案共用来源前缀,避免模型误认为真人指令。 */
export const RECOVERY_PREFIX = '[keepWork] '

const HOUR_MS = 60 * 60_000
const MAX_REMINDER_TOKENS = 1_000_000
const CONTINUE_TEXT = `${RECOVERY_PREFIX}继续。上一步结果未知,确认后继续。`

/** 默认值决定字段类型。数值缺省下界为零,面板写入权限须显式声明。 */
const fields = {
  graceMs: { default: 3_000, max: 5 * 60_000, panel: true },
  cooldownMs: { default: 20_000, max: HOUR_MS, panel: true },
  maxConsecutive: { default: 3, min: 1, integer: true, panel: true },
  backoffFactor: { default: 2, min: 1 },
  backoffMaxMs: { default: 5 * 60_000, max: 24 * HOUR_MS },
  scanOnBoot: { default: true, panel: true },
  scanLimit: { default: 8, min: 1, integer: true, panel: true },
  freshMs: { default: HOUR_MS, max: 7 * 24 * HOUR_MS, panel: true },
  resumeGoals: { default: true },
  resumePausedGoals: { default: true, panel: true },
  /** 限制连续自动恢复次数，不计首次请求。 */
  maxGoalFailures: { default: 4, min: 1, max: Number.MAX_SAFE_INTEGER, integer: true, panel: true },
  resumeSilentTurns: { default: true, panel: true },
  pauseWhenOffline: { default: true, panel: true },
  offlineCheckMs: { default: 15_000, min: 1_000, max: 2 ** 31 - 1 },
  enforceClosure: { default: true, panel: true },
  retryableErrorPatterns: { default: '' },
  paused: { default: false, panel: true },
  continueText: { default: CONTINUE_TEXT, panel: true },
  continueTextMaxTokens: { default: `${RECOVERY_PREFIX}继续。上一轮被输出上限截断,分段接着输出。`, panel: true },
  continueTextSilent: { default: `${RECOVERY_PREFIX}继续。上一轮没有可见输出,直接说明结果或继续执行。`, panel: true },
  continueTextInterrupted: { default: CONTINUE_TEXT, panel: true },
  restartText: { default: `${RECOVERY_PREFIX}继续,dsh已重启`, panel: true },
  closureReminder: { default: false, panel: true },
  closureReminderTokens: { default: 30_000, max: MAX_REMINDER_TOKENS },
  closureReminderFloorTokens: { default: 60_000, max: MAX_REMINDER_TOKENS },
  closureReminderToolCalls: { default: 20, max: 10_000 },
  closureText: {
    default: `${RECOVERY_PREFIX}必须结案方式二选一: 任务阻塞时，末行单独写 TASK_BLOCKED: 原因,任务完成时末行单独写 TASK_DONE`,
    panel: true,
  },
}

const entries = Object.entries(fields)
export const DEFAULTS = Object.freeze(Object.fromEntries(entries.map(([key, field]) => [key, field.default])))
export const PANEL_FIELDS = Object.freeze(Object.keys(fields).filter((key) => fields[key].panel))

/** 面板只展示一个目标开关,未编辑时保留两个配置键各自的值。 */
export function panelPatch(input) {
  const patch = {}
  for (const key of PANEL_FIELDS) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    const field = fields[key]
    if (typeof value !== typeof field.default) throw new TypeError(`${key} 类型错误`)
    if (typeof value === 'number') {
      const { min = 0, max = Infinity, integer } = field
      if (integer && !Number.isSafeInteger(value)) throw new RangeError(`${key} 必须为安全整数`)
      if (!Number.isFinite(value) || value < min || value > max) throw new RangeError(`${key} 超出允许范围`)
    }
    patch[key] = value
  }
  if (Object.hasOwn(patch, 'resumePausedGoals')) patch.resumeGoals = patch.resumePausedGoals
  return patch
}

/** 行 config 的 volatile 字段是 boxed ref,逐字段解箱后再解析。 */
function unwrap(entry) {
  if (entry === null || typeof entry !== 'object') return {}
  const out = {}
  for (const [key, field] of Object.entries(entry)) {
    const raw = typeof field?.get === 'function' ? field.get() : field
    if (raw !== undefined) out[key] = raw
  }
  return out
}

/** 读取时容错:负值回落默认,非负值按范围截断。 */
export function resolveConfig(input, overrides) {
  const values = { ...unwrap(input), ...unwrap(overrides) }
  const resolved = { ...DEFAULTS }
  for (const [key, field] of entries) {
    const value = values[key]
    if (typeof value !== typeof field.default) continue
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) continue
      // 旧条目可能写入小数，恢复上限按实际允许的整次投递数下发。
      const bounded = Math.min(field.max ?? Infinity, Math.max(field.min ?? 0, value))
      resolved[key] = key === 'maxGoalFailures' ? Math.ceil(bounded) : bounded
    } else if (typeof value === 'string') {
      if (value.trim()) resolved[key] = key === 'retryableErrorPatterns' ? value.trim() : value
    } else {
      resolved[key] = value
    }
  }
  return resolved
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
