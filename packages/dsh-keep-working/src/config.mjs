/** 所有继续恢复文案共用来源前缀,避免模型误认为真人指令。 */
export const RECOVERY_PREFIX = '[keepWork] '

/** 恢复判定只分两类:未结案的回合按次数递增等待后补一条继续消息,其余一律不补。 */
export const RECOVERY_FIRST_DELAY_MS = 1_000
export const RECOVERY_BACKOFF_FACTOR = 4
export const RECOVERY_MAX_DELAY_MS = 3 * 60_000

/** 已受理 recoveries 次恢复后,下一次等待 min(首个间隔 × 倍率^recoveries, 上限)。 */
export function recoveryDelay(recoveries) {
  return Math.min(RECOVERY_MAX_DELAY_MS, RECOVERY_FIRST_DELAY_MS * RECOVERY_BACKOFF_FACTOR ** Math.max(0, recoveries))
}

const HOUR_MS = 60 * 60_000
const MAX_REMINDER_TOKENS = 1_000_000
const CONTINUE_TEXT = `${RECOVERY_PREFIX}继续。上一步结果未知,确认后继续。`

/** 默认值决定字段类型。数值缺省下界为零,面板写入权限须显式声明。 */
const fields = {
  scanOnBoot: { default: true, panel: true },
  scanLimit: { default: 8, min: 1, integer: true, panel: true },
  freshMs: { default: HOUR_MS, max: 7 * 24 * HOUR_MS, panel: true },
  resumeGoals: { default: true },
  resumePausedGoals: { default: true, panel: true },
  /** 连续的未结案回合最多自动恢复多少次;首次请求不计。 */
  maxGoalFailures: { default: 4, min: 1, max: Number.MAX_SAFE_INTEGER, integer: true, panel: true },
  pauseWhenOffline: { default: true, panel: true },
  offlineCheckMs: { default: 15_000, min: 1_000, max: 2 ** 31 - 1 },
  paused: { default: false, panel: true },
  continueText: { default: CONTINUE_TEXT, panel: true },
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
      const bounded = Math.min(field.max ?? Infinity, Math.max(field.min ?? 0, value))
      resolved[key] = key === 'maxGoalFailures' ? Math.ceil(bounded) : bounded
    } else if (typeof value === 'string') {
      if (value.trim()) resolved[key] = value
    } else {
      resolved[key] = value
    }
  }
  return resolved
}
