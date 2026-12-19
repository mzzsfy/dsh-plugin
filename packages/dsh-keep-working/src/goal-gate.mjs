/**
 * 目标接回闸门:连续失败与次数上限的唯一口径。
 *
 * 目标接回与重启扫描都不看结案标记,只看目标还在不在;没有闸门时,一条永久失败
 * (上下文超限之类)会让每一轮都失败、失败后再补一轮,直到把会话撑爆。这里只回答
 * 两件事:这次接回该不该发,以及这一轮过后还算不算在推进。
 */

/** 自上次目标接回以来的状态增量:仅存当前进程内存,重载后从零开始。 */
export function createGoalGate() {
  return { lastResumeAt: 0, failureStreak: 0 }
}

/**
 * 这次接回允许发出时返回 undefined,否则返回停手原因。
 *
 * 上限按"连续零产出"计:目标正常推进的回合(目标仍有进展)会清零,所以长任务不会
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

/** 失败回合没换来目标推进:算一次零产出。 */
export function markGoalFailure(gate) {
  gate.failureStreak += 1
}

/** 单条 attempt 是否含有可用输出:文本/工具/思考任何 chunk 都算;纯 finish 不算。 */
export function streamProduced(stream) {
  if (!Array.isArray(stream) || stream.length === 0) return false
  return stream.some((item) => {
    const chunk = item?.chunk ?? item
    if (chunk === undefined || chunk === null) return false
    if (chunk.type === 'finish' || chunk.type === 'usage') return false
    return true
  })
}

/** 单个 assistant/message 的内容块有没有模型输出:文本、工具调用、思考都算。 */
function messageProduced(message) {
  const content = message?.content
  if (!Array.isArray(content)) return false
  return content.some((block) => {
    if (block?.type === 'text') return typeof block.text === 'string' && block.text.trim() !== ''
    return block?.type === 'tool-call' || block?.type === 'reasoning' || block?.type === 'thinking'
  })
}

/**
 * 本轮有没有产出:末条 assistant 有文本,或任一 attempt 收到过模型 chunk,
 * 或回合里有任何 assistant/message / 模型发起的 tool/call 携带文本/工具/思考。
 *
 * 只有 usage 与 finish 的 attempt 且没有 assistant 输出的回合算零产出。
 */
export function producedEvidence({ tailText, attempts, messages }) {
  return (tailText ?? '').trim() !== ''
    || (attempts ?? []).some(streamProduced)
    || (messages ?? []).some(messageProduced)
}

/** 回合切片内 assistant/attempt 的流式尝试;宿主未记录时返回空数组。 */
export function attemptsIn(events) {
  const attempts = []
  for (const event of events ?? []) {
    if (event?.type === 'assistant/attempt') attempts.push(event.data?.stream)
  }
  return attempts
}

/**
 * 回合切片内的模型消息证据;宿主未记录时返回空数组。
 *
 * assistant/message 取消息本体;tool/call 是模型主动发起的工具调用,同样算模型
 * 输出,折算成带 tool-call 块的消息参与产出判定;tool/result 是工具执行产物,
 * 不代表模型有任何输出,不计入。
 */
export function messagesIn(events) {
  const messages = []
  for (const event of events ?? []) {
    if (event?.type === 'assistant/message') messages.push(event.data?.message)
    else if (event?.type === 'tool/call') messages.push({ content: [{ type: 'tool-call', name: event.data?.name }] })
  }
  return messages
}
