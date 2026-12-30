/**
 * 结案判定:纯函数层,不依赖宿主服务。
 *
 * 判定对象是一个 turn 的事件切片。结案凭据只有末行标记:
 * TASK_DONE 表示完成,TASK_BLOCKED: ... 表示受阻。
 * 交付(present)不参与判定:改没改文件不改变结案口径。
 */

export const DONE_MARKER = 'TASK_DONE'
export const BLOCKED_PREFIX = 'TASK_BLOCKED'
export const REMINDER_SOURCE = 'keep-working:reminder'

const BLOCKED_LINE = new RegExp(`^${BLOCKED_PREFIX}:\\s*\\S.*$`)

/** 取 assistant 消息里的可见文本,工具块不计入。 */
export function assistantText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/** 本回合事件切片:从该 turn 的 turn/start 起,到同号 turn/end 止。 */
export function turnSlice(events, turn) {
  if (!Array.isArray(events) || turn === undefined) return []
  let start = -1
  let end = events.length
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event?.type === 'turn/start' && event.data?.turn === turn) start = index
    if (event?.type === 'turn/end' && event.data?.turn === turn) {
      end = index
      break
    }
  }
  // 窗口缺本回合 turn/start 时不能从 0 取:那会把上一回合的事件并进来。
  // 退到最近一个其它回合的 turn/end 之后;没有边界时才是整段都属于本回合。
  let from = start
  if (from === -1) {
    from = 0
    for (let index = 0; index < end; index += 1) {
      if (events[index]?.type === 'turn/end' && events[index].data?.turn !== turn) from = index + 1
    }
  }
  return events.slice(from, end)
}

/** 末行标记;严格匹配裸标记,括号、下划线、连字符等装饰都不算。 */
export function matchMarker(text) {
  if (typeof text !== 'string' || text === '') return null
  const last = (text.trimEnd().split('\n').at(-1) ?? '').trim()
  if (last === DONE_MARKER) return 'done'
  if (BLOCKED_LINE.test(last)) return 'blocked'
  return null
}

/** 正常完成且已有可见回答,只是末行缺结案标记:该提醒结案,不是异常续跑。 */
export function isMissingClosure(snapshot, reason) {
  const text = snapshot?.tailText
  return reason?.kind === 'completed' && typeof text === 'string' && text.trim() !== '' &&
    matchMarker(text) === null
}

/** 未结案恢复文案:正常完成缺结案标记发结案提醒,其余发继续消息。 */
export function recoveryText(config, snapshot, reason) {
  return isMissingClosure(snapshot, reason) ? config.closureText : config.continueText
}

/** 本回合最后一条带可见文本的 assistant 消息文本;纯工具调用步骤跳过。 */
export function lastAssistantText(events, turn) {
  const slice = turnSlice(events, turn)
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const event = slice[index]
    if (event?.type !== 'assistant/message') continue
    const text = assistantText(event.data?.message)
    if (text.trim() !== '') return text
  }
  return ''
}

/** 本回合最后一条 assistant 消息的可见文本;末步只有思考或工具调用时为空。 */
export function tailAssistantText(events, turn) {
  return tailTextIn(turnSlice(events, turn))
}

function tailTextIn(slice) {
  const last = slice.findLast((event) => event?.type === 'assistant/message')
  return assistantText(last?.data?.message)
}

/**
 * 回合前导段里的 user 来源，按需排除本插件自投递。
 *
 * 宿主把各类上下文(指令文件、工作目录、任务事件、定时唤醒等)作为
 * user/message 注入在真人消息之前,kind 由各生产者自定且持续增加,不能靠白名单。
 * 首条 user 消息决定发起者；模型或工具已开始后，真人插话不改变发起者。
 */
function initiatorIn(slice, excludeIds) {
  for (const event of slice) {
    if (event?.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      return excludeIds?.has?.(event.data?.id) === true ? undefined : 'user'
    }
    if (event?.type === 'assistant/message' || event?.type === 'tool/call' || event?.type === 'tool/result') {
      return undefined
    }
  }
  return undefined
}

/** 回合发起来源;跳过注入上下文后取第一条 user 来源消息(含本插件补发)。 */
export function turnInitiator(events, turn) {
  return initiatorIn(turnSlice(events, turn))
}

/** 回合由真人发起:第一条非注入消息是真人且不是本插件自投递。 */
export function humanInitiatedTurn(events, turn, excludeIds) {
  return initiatorIn(turnSlice(events, turn), excludeIds) === 'user'
}

function isTruncated(event) {
  if (event?.type !== 'assistant/message') return false
  const finish = event.data?.stream?.findLast?.(item => item?.chunk?.type === 'finish')
  return finish?.chunk.reason?.kind === 'max-tokens'
}

/** 只认实际入队的停轮通知。pre-step 直接合并的增量提醒不消耗本轮续步机会。 */
function isStopNotice(event, turn) {
  return event?.type === 'agent/inbox/spliced' && event.data?.target === 'next-step' &&
    event.data.inserted?.some(({ source }) => source?.kind === REMINDER_SOURCE && source.form === 'notice' && source.stopTurn === turn)
}

/** 同一次同步判定共用一个回合切片；重读会话后重新提取。 */
export function turnSnapshot(events, turn) {
  const slice = turnSlice(events, turn)
  const last = slice.findLastIndex(event => event?.type === 'assistant/message')
  const notice = slice.findLastIndex(event => isStopNotice(event, turn))
  const truncated = isTruncated(slice[last])
  return {
    slice, tailText: assistantText(slice[last]?.data?.message), initiator: initiatorIn(slice),
    steered: notice !== -1, truncated, noticeIndex: notice,
    // 先前截断已经续过，不再为它向同一回合追加通知。
    handledTruncation: notice > last || (!truncated && (notice !== -1 || slice.some(isTruncated))),
  }
}

/** 只看尚无后续 assistant 消息接收的末批工具结果。 */
export function hasUnconsumedToolResult({ slice }, callId) {
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const event = slice[index]
    if (event?.type === 'assistant/message') break
    if (event?.type === 'tool/result' && (callId === undefined || event.data?.message?.toolCallId === callId)) return true
  }
  return false
}

export function handledAtStop(snapshot, kind) {
  // 宿主保留早先的截断，可能直接在工具执行后停轮，结果还没交给模型。
  return (kind === 'completed' && snapshot.steered) ||
    (kind === 'max-tokens' && snapshot.handledTruncation && !hasUnconsumedToolResult(snapshot))
}

/**
 * 回合内是否出现过真人消息(不限于发起者)。
 *
 * 非真人发起的回合也可能收到真人插话，不能只看发起者。
 */
export function humanJoinedTurn(events, turn, excludeIds) {
  for (const event of turnSlice(events, turn)) {
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    if (excludeIds?.has?.(event.data?.id) === true) continue
    return true
  }
  return false
}

/**
 * 回合是否显式声明结案。
 *
 * 只认最后一条 assistant 消息的末行标记:早先 step 写过标记、之后又继续调用工具,
 * 说明模型自己也没把它当终点。失败类终态(报错、截断、宿主拒绝)的回合是被打断的,
 * 只有模型最后写下的 TASK_DONE / TASK_BLOCKED 才算声明。
 */
export function declaredClosure(events, turn) {
  const text = tailAssistantText(events, turn)
  return text.trim() !== '' && matchMarker(text) !== null
}

/**
 * 结案判定;reason 供日志与提醒文案选择。
 *
 * 末行标记是唯一凭据。末条只有思考或工具调用、没有可见文本时按空回合处理,
 * 由调用方决定是否补发。
 */
export function closureVerdict(events, turn) {
  const marker = matchMarker(tailAssistantText(events, turn))
  if (marker !== null) return { closed: true, reason: 'marker' }
  return { closed: false, reason: 'no-signal' }
}
