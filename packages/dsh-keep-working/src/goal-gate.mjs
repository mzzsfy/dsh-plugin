/**
 * 恢复闸门:所有会话连续零产出到顶即停止继续投递的唯一口径。
 *
 * 投递内容由普通对话与队列决定;active 目标仍影响恢复资格,
 * 目标相位另行决定发送成功后是否恢复暂停目标。
 */

/** 连续零产出状态:仅存当前进程内存,重载后从零开始。 */
export function createGoalGate() {
  return { failureStreak: 0 }
}

/**
 * 这次恢复允许发出时返回 undefined,否则返回停手原因。
 *
 * 上限按"连续零产出"计:有输出的回合会清零,所以长任务不会
 * 因为总量多而被挡。只有拿不到产出的回合才停。
 */
export function goalGateBlock(gate, config) {
  if (gate.failureStreak >= config.maxGoalFailures) return '连续零产出'
  return undefined
}

/** 目标确实推进了一轮:连续零产出清零。 */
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
