/**
 * 目标接回闸门:连续失败与次数上限的唯一口径。
 *
 * 目标轮与重启扫描都不看结案标记,只看目标还在不在;没有闸门时,一条永久失败
 * (上下文超限之类)会让每一轮都失败、失败后再补一轮,直到把会话撑爆。这里只回答
 * 两件事:这次接回该不该发,以及这一轮过后还算不算在推进。
 */

/** 自上次发目标轮以来的状态增量:宿主重载后从目标记录重建。 */
export function createGoalGate() {
  return { lastResumeAt: 0, failureStreak: 0 }
}

/**
 * 这次接回允许发出时返回 undefined,否则返回停手原因。
 *
 * 上限按"连续零产出"计:目标轮正常结算(目标仍有进展)会清零,所以长任务不会
 * 因为总量多而被挡。目标是长期任务,没有任何计数上限——只有拿不到产出的重试才停。
 */
export function goalGateBlock(gate, config) {
  if (gate.failureStreak >= config.maxGoalFailures) return '连续零产出'
  return undefined
}

/** 记一次已投递的目标接回。 */
export function markGoalResume(gate, at) {
  gate.lastResumeAt = at
}

/** 目标确实推进了一轮:连续失败清零。 */
export function markGoalProgress(gate) {
  gate.failureStreak = 0
}

/** 失败回合没换来目标轮:算一次零产出。 */
export function markGoalFailure(gate) {
  gate.failureStreak += 1
}

/**
 * 本轮有没有产出:末条 assistant 非空即算模型说完了话。
 *
 * 只有思考或工具调用、流式响应一个 chunk 都没收到,都算零产出;报错回合由调用方
 * 直接按失败处理。
 */
export function producedEvidence({ tailText, attempts }) {
  return (tailText ?? '').trim() !== '' || attempts > 0
}

/** 回合切片内 assistant/attempt 事件数;宿主未记录时返回 0。 */
export function attemptsIn(events) {
  let count = 0
  for (const event of events ?? []) if (event?.type === 'assistant/attempt') count += 1
  return count
}
