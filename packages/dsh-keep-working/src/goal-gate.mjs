/**
 * 恢复闸门:所有会话连续零产出到顶即停止继续投递的唯一口径。
 *
 * 有输入排队时不投递；active 目标仍影响恢复资格,
 * 目标恢复只由新回合首步处理，不消费补发额度。
 */

export function createGoalGate(recoveries = 0) {
  return { recoveries: Number.isSafeInteger(recoveries) && recoveries > 0 ? recoveries : 0 }
}

/** 只比较已经受理的恢复次数，首个请求和等待中的决定不占额度。 */
export function goalGateBlock(gate, config) {
  if (gate.recoveries >= config.maxGoalFailures) return '连续零产出'
  return undefined
}

export function markRecovery(gate) {
  gate.recoveries += 1
}

const nonBlank = value => typeof value === 'string' && value.trim() !== ''

function blockProduced(block) {
  switch (block?.type) {
    case 'text':
    case 'reasoning':
    case 'thinking':
      return nonBlank(block.text)
    case 'tool-call':
      return nonBlank(block.name) || nonBlank(block.arguments)
    default:
      return false
  }
}

/** 同时读取宿主的压缩片段和原始块；开块、调用 ID 等协议字段不是模型产出。 */
export function streamProduced(stream) {
  return Array.isArray(stream) && stream.some((item) => {
    const chunk = item?.chunk ?? item
    switch (chunk?.type) {
      case 'text-chunks':
      case 'reasoning-chunks':
        return Array.isArray(chunk.texts) && chunk.texts.some(nonBlank)
      case 'tool-call-chunks':
        return nonBlank(chunk.name) || (Array.isArray(chunk.args) && chunk.args.some(nonBlank))
      case 'text-delta':
      case 'reasoning-delta':
        return nonBlank(chunk.text)
      case 'tool-call-delta':
        return nonBlank(chunk.name) || nonBlank(chunk.argumentsDelta)
      case 'block-end':
        return blockProduced(chunk.block)
      default:
        return blockProduced(chunk)
    }
  })
}

function messageProduced(message) {
  return Array.isArray(message?.content) && message.content.some(blockProduced)
}

/** 结案只看末条，产出还看整轮尝试、思考和工具调用。 */
export function producedEvidence({ tailText, attempts, messages }) {
  return nonBlank(tailText)
    || (attempts ?? []).some(streamProduced)
    || (messages ?? []).some(messageProduced)
}

/** 工具参数被截断时，宿主会从最终消息剔除不完整的调用，原流仍是产出证据。 */
export function attemptsIn(events) {
  const attempts = []
  for (const event of events ?? []) {
    if (event?.type === 'assistant/attempt' || event?.type === 'assistant/message') attempts.push(event.data?.stream)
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
    else if (event?.type === 'tool/call') messages.push({ content: [{ type: 'tool-call', name: event.data?.name, arguments: event.data?.arguments }] })
  }
  return messages
}
