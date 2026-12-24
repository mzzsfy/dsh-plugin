// 提示词扩写的宿主纯逻辑:上下文抽取、模型路由解析与流式结果读取。

export const EXPAND_CONTEXT_EVENT_LIMIT = 300
export const EXPAND_CONTEXT_ITEM_LIMIT = 10

export const DEFAULT_EXPAND_PROMPT = [
  '你是一个提示词扩写助手。',
  '请把 <原文> 扩写成一段完整、清晰、可直接执行的提示词:保留原文的目标、约束、禁止事项和语气,使用原文的语言,不编造原文没有的事实或数据;如提供 <上下文>,可结合它补全必要的背景、执行步骤和验收标准,但不要复述聊天记录。',
  '只输出扩写后的提示词正文,不要解释,不要加代码围栏,不要称呼用户。',
].join('\n')

const EXPAND_STYLE_DIRECTIVES = {
  standard: '',
  concise: '在保留原文目标、约束、禁止事项和关键事实的前提下,减少重复与次要修饰,让提示词更精炼但可直接执行。',
  detailed: '在保留原文目标、约束、禁止事项和关键事实的前提下,补充必要的背景、步骤、边界与验收标准,让提示词更完整、可直接执行;不得编造原文没有的事实或数据。',
}

export function normalizeExpandStyle(style) {
  return typeof style === 'string' && Object.prototype.hasOwnProperty.call(EXPAND_STYLE_DIRECTIVES, style)
    ? style
    : 'standard'
}

export function buildExpandSystemPrompt(basePrompt, style) {
  const base = typeof basePrompt === 'string' ? basePrompt : ''
  const directive = EXPAND_STYLE_DIRECTIVES[normalizeExpandStyle(style)]
  return directive === '' ? base : base + '\n\n' + directive
}

// 事件条目兼容裸事件与历史记录信封两种形态
function eventOf(entry) {
  if (entry && entry.type === 'event' && entry.event) return entry.event
  return entry
}

function intTurn(value) {
  return Number.isInteger(value) ? value : undefined
}

export function extractText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function isUserSource(data) {
  const kind = data && data.source && data.source.kind
  return kind === 'user'
}

// 从最新若干事件倒序取最多若干条上下文:用户输入与每回合最后一条助手消息的文本
export function selectExpandContext(events, options = {}) {
  const eventLimit = options.eventLimit ?? EXPAND_CONTEXT_EVENT_LIMIT
  const itemLimit = options.itemLimit ?? EXPAND_CONTEXT_ITEM_LIMIT
  const list = (Array.isArray(events) ? events : [])
    .map(eventOf)
    .filter((event) => event && typeof event.type === 'string')
  const slice = list.slice(-eventLimit)

  // 先确定每个回合最后一条助手消息,再倒序扫描
  const lastAssistantByTurn = new Map()
  const turnOfEvent = new Map()
  let currentTurn
  for (let index = 0; index < slice.length; index += 1) {
    const event = slice[index]
    if (event.type === 'turn/start') {
      const turn = intTurn(event.data && event.data.turn)
      if (turn !== undefined) currentTurn = turn
    } else if (event.type === 'turn/end') {
      const turn = intTurn(event.data && event.data.turn)
      if (turn !== undefined) currentTurn = turn
    }
    const explicit = event.data ? intTurn(event.data.turn) : undefined
    const turn = explicit ?? currentTurn ?? `idx:${index}`
    turnOfEvent.set(index, turn)
    if (event.type === 'assistant/message') lastAssistantByTurn.set(turn, index)
  }

  const picked = []
  for (let index = slice.length - 1; index >= 0 && picked.length < itemLimit; index -= 1) {
    const event = slice[index]
    if (event.type === 'user/message') {
      if (!isUserSource(event.data)) continue
      const text = extractText(event.data && event.data.content).trim()
      if (text === '') continue
      picked.push({ role: 'user', text, seq: event.seq })
      continue
    }
    if (event.type === 'assistant/message') {
      const turn = turnOfEvent.get(index)
      if (lastAssistantByTurn.get(turn) !== index) continue
      const message = event.data && event.data.message
      const text = extractText(message && message.content).trim()
      if (text === '') continue
      picked.push({ role: 'assistant', text, seq: event.seq })
    }
  }
  picked.reverse()
  return picked
}

export function formatExpandContext(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  return items.map((item) => (item.role === 'assistant' ? '助手：' : '用户：') + item.text).join('\n')
}

export function buildExpandInput(contextText, original) {
  const parts = []
  if (typeof contextText === 'string' && contextText.trim() !== '') {
    parts.push(`<上下文>\n${contextText}\n</上下文>`)
  }
  parts.push(`<原文>\n${original}\n</原文>`)
  return parts.join('\n\n')
}

function readModelRef(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return undefined
  const provider = value.provider.trim()
  const model = value.model.trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

function configuredExpandModel(settings) {
  const provider = typeof settings?.expandProvider === 'string' ? settings.expandProvider.trim() : ''
  const model = typeof settings?.expandModel === 'string' ? settings.expandModel.trim() : ''
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

function agentExpandModel({ agents, sessionId } = {}) {
  let agent
  try {
    agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  } catch {
    agent = undefined
  }
  const current = agent && typeof agent.model?.current === 'function' ? agent.model.current() : undefined
  return readModelRef(current)
}

function recentRequestModel(events) {
  const list = (Array.isArray(events) ? events : []).map(eventOf)
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (!event || event.type !== 'request/header') continue
    const config = event.data && event.data.header && event.data.header.config
    const ref = readModelRef(config)
    if (ref !== undefined) return ref
  }
  return undefined
}

// 模型信息:session 只表示当前会话的可信模型,effective 才是扩写实际会使用的模型
export function describeExpandModel({ settings, agents, sessionId, events } = {}) {
  const override = configuredExpandModel(settings)
  const session = agentExpandModel({ agents, sessionId }) || null
  const history = override === undefined ? recentRequestModel(events) : undefined
  const effective = override || session || history || null
  const source = override !== undefined
    ? 'override'
    : session !== null
      ? 'session'
      : history !== undefined
        ? 'history'
        : 'none'
  return { session, effective, source }
}

export function resolveExpandModel({ settings, agents, sessionId, events } = {}) {
  const override = configuredExpandModel(settings)
  if (override !== undefined) return override
  return agentExpandModel({ agents, sessionId }) || recentRequestModel(events)
}

// 消费一次扩写流:文本增量即时回调,结束后只接受正常结束且含非空文本的结果
export async function consumeExpandStream(chunks, onText) {
  const { BlockAssembler } = await import('@deepseek-ai/dsh-llm')
  const assembler = new BlockAssembler()
  let finish
  for await (const chunk of chunks) {
    assembler.push(chunk)
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
      if (typeof onText === 'function') onText(chunk.text)
    }
    if (chunk && chunk.type === 'finish') finish = chunk.reason
  }
  if (!finish) throw new Error('模型响应未正常结束')
  if (finish.kind !== 'stop') {
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      const failure = finish.failure
      const message = failure && typeof failure.message === 'string' && failure.message !== ''
        ? failure.message
        : finish.kind === 'aborted' ? '扩写已中止' : '模型调用失败'
      throw new Error(message)
    }
    throw new Error('模型响应未正常完成')
  }
  const blocks = assembler.blocks()
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()
  if (text === '') throw new Error('扩写结果为空')
  return text
}
