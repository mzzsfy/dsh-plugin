/**
 * 结案判定:纯函数层,不依赖宿主服务。
 *
 * 判定对象是一个 turn 的事件切片。结案凭据有两种:
 * - present:本回合成功交付文件;交付之后改到交付文件本身才算过期
 * - marker:末行独占 TASK_DONE 或 TASK_BLOCKED: ...
 *
 * 有文件写入时,成功结案需要 present。末条显式声明阻塞时停止自动恢复。
 */

export const DONE_MARKER = 'TASK_DONE'
export const BLOCKED_PREFIX = 'TASK_BLOCKED'

const BLOCKED_LINE = new RegExp(`^${BLOCKED_PREFIX}:\\s*\\S.*$`)

/** 宿主写文件的工具名;新增写入面时在此登记。 */
export const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/** 写文件工具里携带目标路径的参数字段。 */
const WRITE_PATH_FIELDS = ['file_path', 'path', 'target_file']

/** 交付路径归一:统一分隔符与结尾斜杠;Windows 语义大小写不敏感,盘符路径统一小写。 */
export function normalizePath(value) {
  if (typeof value !== 'string') return ''
  const unified = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(unified) ? unified.toLowerCase() : unified
}

/** 工具参数:宿主存字符串,个别来源存对象。 */
function parseArguments(call) {
  const raw = call?.data?.arguments
  if (typeof raw !== 'string') return raw !== null && typeof raw === 'object' ? raw : undefined
  try { return JSON.parse(raw) } catch { return undefined }
}

/** 补丁文本里的目标路径头。 */
function patchTargets(text) {
  if (typeof text !== 'string') return []
  const paths = []
  for (const line of text.split('\n')) {
    const match = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line.trim())
    if (match !== null) paths.push(match[1].trim())
  }
  return paths
}

/** 一次写入调用的目标路径;空数组表示参数不可解析。 */
export function writeTargets(call) {
  const args = parseArguments(call)
  if (args === undefined) return []
  if (call?.data?.name === 'apply_patch') {
    return [...patchTargets(args.patch), ...patchTargets(args.input), ...patchTargets(args.content)]
  }
  const paths = []
  for (const field of WRITE_PATH_FIELDS) {
    if (typeof args[field] === 'string') paths.push(args[field])
  }
  return paths
}

/** 交付过的文件路径集合。 */
function deliveredPaths(presents) {
  const paths = new Set()
  for (const event of presents) {
    for (const file of event?.data?.files ?? []) {
      const path = normalizePath(file?.path)
      if (path !== '') paths.add(path)
    }
  }
  return paths
}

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
  const slice = turnSlice(events, turn)
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const event = slice[index]
    if (event?.type !== 'assistant/message') continue
    return assistantText(event.data?.message)
  }
  return ''
}

/**
 * 回合前导段里的真人发起消息。
 *
 * 宿主把各类上下文(指令文件、工作目录、任务事件、定时唤醒等)作为
 * user/message 注入在真人消息之前,kind 由各生产者自定且持续增加,不能靠白名单。
 * 这里只看 turn/start 之后的第一段:跳过非 user 来源,遇到本插件自投递或
 * 模型、工具事件即结束。返回 undefined 表示本回合不是真人发起的。
 */
function leadingHumanMessage(events, turn, excludeIds) {
  for (const event of turnSlice(events, turn)) {
    if (event?.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      // 本插件补发的消息是回合发起者,但不是真人
      if (excludeIds?.has?.(event.data?.id) === true) return undefined
      return event
    }
    if (event?.type === 'assistant/message' || event?.type === 'tool/call' || event?.type === 'tool/result') {
      return undefined
    }
  }
  return undefined
}

/** 回合发起来源;跳过注入上下文后取第一条 user 来源消息(含本插件补发)。 */
export function turnInitiator(events, turn) {
  for (const event of turnSlice(events, turn)) {
    if (event?.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      return 'user'
    }
    if (event?.type === 'assistant/message' || event?.type === 'tool/call' || event?.type === 'tool/result') {
      return undefined
    }
  }
  return undefined
}

/** 回合由真人发起:第一条非注入消息是真人且不是本插件自投递。 */
export function humanInitiatedTurn(events, turn, excludeIds) {
  return leadingHumanMessage(events, turn, excludeIds) !== undefined
}

/**
 * 回合内是否出现过真人消息(不限于发起者)。
 *
 * 只看发起者会漏掉:插件插队的「继续」排在回合最前面,真人随后在同一回合补的
 * 指令在后面,连续计数因此不清零,提前撞上上限后彻底沉默。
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

const isFileWrite = (event) => event?.type === 'tool/call' && FILE_WRITE_TOOLS.has(event.data?.name)

/** 只读子命令:编辑器工具的 view 不改文件,不该逼出交付。 */
function isReadOnlyCall(call) {
  if (call?.data?.name !== 'str_replace_editor') return false
  try {
    return JSON.parse(call.data?.arguments ?? '{}')?.command === 'view'
  } catch {
    return false
  }
}

/**
 * 本回合真正改动过文件的调用。
 *
 * 失败的写(沙箱拒绝、审批驳回、参数错误)没有产生改动,按结果消息自带的 callId
 * 精确剔除;没有 callId 的旧日志退化为不剔除,宁可多要求一次 present。
 */
function effectiveWrites(slice) {
  const failed = new Set()
  for (const event of slice) {
    if (event?.type !== 'tool/result' || event.data?.message?.isError !== true) continue
    const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
    if (callId !== undefined) failed.add(callId)
  }
  return slice.filter((event) => {
    if (isReadOnlyCall(event)) return false
    if (event?.type === 'tool/ptc-dispatch') {
      return event.data?.isError === false && FILE_WRITE_TOOLS.has(event.data.name)
    }
    return isFileWrite(event) && !failed.has(event.data?.callId)
  })
}

/**
 * 回合是否显式声明结案。
 *
 * 只认最后一条 assistant 消息的末行标记:present 是"这一步交付过文件",不是
 * "任务走完了";早先 step 写过标记、之后又继续调用工具,说明模型自己也没把它
 * 当终点。失败类终态(报错、截断、宿主拒绝)的回合是被打断的,交付物不能证明
 * 过程完整,只有模型最后写下的 TASK_DONE / TASK_BLOCKED 才算声明。
 */
export function declaredClosure(events, turn) {
  const text = tailAssistantText(events, turn)
  return text.trim() !== '' && matchMarker(text) !== null
}

/**
 * 交付过期:present 之后改到被交付的文件本身。
 *
 * 参数不可解析时按过期处理,宁可多要求一次交付;交付之外的补充编辑
 * (计划文件、另一份文档)不算过期。
 */
function presentStale(presents, afterPresent) {
  if (afterPresent.length === 0) return false
  const delivered = deliveredPaths(presents)
  // 交付清单缺失(旧日志)时无法判断改的是不是交付物,按过期处理
  if (delivered.size === 0) return true
  return afterPresent.some((event) => {
    const targets = writeTargets(event)
    if (targets.length === 0) return true
    return targets.some((target) => delivered.has(normalizePath(target)))
  })
}

/**
 * 结案判定;reason 供日志与提醒文案选择。
 *
 * enforce=false 时不再要求写文件后必须 present,只有标记或 present 才算结案凭据,
 * 供“关闭结案强制”后按普通回合处理。
 */
export function closureVerdict(events, turn, { enforce = true } = {}) {
  const slice = turnSlice(events, turn)
  const writes = effectiveWrites(slice)
  const presents = slice.filter(
    (event) => event?.type === 'deliverables/presented' && event.data?.turn === turn,
  )
  const lastPresent = presents.at(-1)
  const afterPresent = lastPresent === undefined ? [] : writes.filter((event) => event.seq > lastPresent.seq)
  if (lastPresent !== undefined && !presentStale(presents, afterPresent)) {
    // 交付之后的补充编辑:交待过就算收尾,没交代按空回合处理
    if (afterPresent.length === 0 || tailAssistantText(slice, turn).trim() !== '') {
      return { closed: true, reason: 'present' }
    }
    return { closed: false, reason: 'no-signal' }
  }
  const marker = matchMarker(tailAssistantText(slice, turn))
  if (marker === 'blocked') return { closed: true, reason: 'marker' }
  if (enforce && writes.length > 0) return { closed: false, reason: 'file-write-requires-present' }
  if (marker === 'done') return { closed: true, reason: 'marker' }
  return { closed: false, reason: 'no-signal' }
}
