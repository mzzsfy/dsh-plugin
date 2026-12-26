// 运行配置列表的本地搜索:只把输入规范化成关键词并匹配展示字段,不发请求、不改模型。
// 配置只索引用户可辨认的项目信息,不索引环境变量值,避免敏感值经搜索侧漏。

import {
  FAILED_STATES,
  NON_TERMINAL_STATES,
  auxiliaryMarkOf,
  badgeOf,
  exitCodeOf,
  isKnownState,
  isTerminal,
} from '../lib/state.mjs'

const IDLE_STATE = 'idle'
const IDLE_SEARCH_WORDS = '空闲 未运行 尚无记录'
const FAILED_SEARCH_WORDS = '失败 运行失败'

const textOf = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '')

const appendValue = (parts, value) => {
  if (Array.isArray(value)) {
    for (const item of value) appendValue(parts, item)
  } else if (typeof value === 'string' || typeof value === 'number') {
    const text = textOf(value).trim()
    if (text !== '') parts.push(text)
  }
}

const normalizedText = (parts) => parts.join('\n').toLowerCase().replaceAll('\\', '/')

export function stateSearchTextOf(state) {
  const value = typeof state === 'string' && state !== '' ? state : IDLE_STATE
  if (value === IDLE_STATE) return `${IDLE_STATE} ${IDLE_SEARCH_WORDS}`
  if (isKnownState(value) === false) return value
  const parts = [value, badgeOf(value), auxiliaryMarkOf(value)]
  if (value === 'queued') parts.push('排队')
  if (FAILED_STATES.includes(value)) parts.push(FAILED_SEARCH_WORDS)
  if (value === 'stopped') parts.push('已停止 停止')
  if (NON_TERMINAL_STATES.includes(value)) parts.push('活动')
  return parts.filter((part) => part !== null).join(' ')
}

export function configSearchTextOf(config) {
  const parts = []
  if (config === null || typeof config !== 'object') return ''
  appendValue(parts, [
    config.label,
    config.name,
    config.configId,
    config.command,
    config.args,
    config.options?.cwd,
    config.cwd,
    config.group,
    config.sdkProfileId,
    config.targetId,
  ])
  for (const step of [config.build, ...(Array.isArray(config.beforeRun) ? config.beforeRun : [])]) {
    if (step === null || typeof step !== 'object') {
      appendValue(parts, step)
      continue
    }
    appendValue(parts, [step.command, step.args, step.cwd])
  }
  if (Array.isArray(config.hooks)) {
    for (const hook of config.hooks) {
      if (hook === null || typeof hook !== 'object') continue
      appendValue(parts, [
        hook.kind,
        hook.configId,
        hook.command,
        hook.file,
        hook.interpreter,
        hook.interpreterArgs,
        hook.args,
      ])
    }
  }
  return normalizedText(parts)
}

export function recordSearchTextOf(record) {
  if (record === null || typeof record !== 'object') return ''
  const parts = []
  const exit =
    isTerminal(record.state) === true
      ? `退出码 ${exitCodeOf(record.exitCode)}`
      : Number.isInteger(record.exitCode)
        ? `退出码 ${record.exitCode}`
        : null
  appendValue(parts, [
    record.runId,
    record.configId,
    record.configLabel,
    record.group,
    record.workspace,
    record.failureStage,
    record.failureDetail,
    exit,
  ])
  parts.push(stateSearchTextOf(record.state))
  return normalizedText(parts)
}

export function listSearchTokens(query) {
  if (typeof query !== 'string') return []
  return query
    .toLowerCase()
    .replaceAll('\\', '/')
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '')
}

export function createListSearch(query) {
  const tokens = listSearchTokens(query)
  const active = tokens.length > 0
  const matches = (searchText) => {
    if (active === false) return true
    const haystack = typeof searchText === 'string' ? searchText.toLowerCase().replaceAll('\\', '/') : ''
    return tokens.every((token) => haystack.includes(token))
  }
  return { active, matches }
}

export function listSearchMatches(searchText, query) {
  return createListSearch(query).matches(searchText)
}
