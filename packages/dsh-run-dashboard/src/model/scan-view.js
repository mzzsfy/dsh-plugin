// 扫描工作区结果的纯逻辑:只做分组、文案与默认勾选,不依赖 DOM 或 Node。

import { formatArguments } from './argument-line.js'

export const SCAN_KIND_LABELS = Object.freeze({
  node: 'Node.js',
  deno: 'Deno',
  python: 'Python',
  go: 'Go',
  rust: 'Rust',
  java: 'Java / Kotlin（Spring Boot）',
  dotnet: '.NET',
  php: 'PHP',
  ruby: 'Ruby',
  elixir: 'Elixir',
  scala: 'Scala',
  dart: 'Dart / Flutter',
  swift: 'Swift',
})

const KIND_ORDER = Object.freeze(Object.keys(SCAN_KIND_LABELS))

const IMPORT_FAILURE_TEXTS = Object.freeze({
  'scan-selection-changed': '扫描结果已变化，请重新扫描',
  'label-taken': '配置名冲突，请重新扫描',
  'keys-required': '没有可导入的建议，请重新选择',
  'config/conflict': '配置已被其他修改，请重新打开编辑器后再试',
  'config/externally-modified': '配置已被其他修改，请重新打开编辑器后再试',
  'config/stale-revision': '配置已被其他修改，请重新打开编辑器后再试',
  'config/not-found': '配置已不存在，请重新打开编辑器后再试',
})

const SCAN_FAILURE_REASON_TEXTS = Object.freeze({
  'no-workspace': '工作区不可用，请重新打开工作区后再试',
  'tasks-file-missing': '任务文件缺失，请修复后重试',
})

const SCAN_FAILURE_TEXTS = Object.freeze({
  'workspace/unavailable': '工作区不可用，请确认工作区目录存在且可读',
  'store/corrupted': '运行记录文件损坏，请修复后重新加载',
  'config/corrupted': '配置文件损坏，请修复后重试',
  'config/invalid': '配置数据无效，请重试',
  network: '网络请求失败，请检查连接后重试',
})

function suggestionsOf(result) {
  if (!Array.isArray(result?.suggestions)) return []
  return result.suggestions.filter(item => item !== null && typeof item === 'object')
}

function keyOf(suggestion) {
  return typeof suggestion?.key === 'string' && suggestion.key !== '' ? suggestion.key : null
}

export function defaultSelectedKeys(result) {
  const keys = []
  const seen = new Set()
  for (const suggestion of suggestionsOf(result)) {
    const key = keyOf(suggestion)
    if (key === null || suggestion.existing === true || suggestion.selected === false) continue
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

export function scanCommandPreview(suggestion) {
  const command = typeof suggestion?.command === 'string' ? suggestion.command : ''
  const args = Array.isArray(suggestion?.args) ? suggestion.args.map(String) : []
  const commandText = command === '' ? '' : formatArguments([command])
  const argsText = formatArguments(args)
  return [commandText, argsText].filter(text => text !== '').join(' ')
}

function searchableTextOf(suggestion) {
  const kind = typeof suggestion?.kind === 'string' && suggestion.kind !== '' ? suggestion.kind : 'unknown'
  const label = suggestion?.label ?? suggestion?.key ?? ''
  const command = typeof suggestion?.command === 'string' ? suggestion.command : ''
  const args = Array.isArray(suggestion?.args) ? suggestion.args : []
  const source = suggestion?.source ?? ''
  return [label, command, ...args, source, SCAN_KIND_LABELS[kind] ?? kind, kind, scanCommandPreview(suggestion)]
    .filter(value => value !== null && value !== undefined && value !== '')
    .map(value => String(value))
    .join(' ')
    .toLowerCase()
}

function normalizedFilter(query) {
  return typeof query === 'string' ? query.trim().toLowerCase() : ''
}

export function scanFilterGroups(result, query) {
  const groups = scanGroups(result)
  const needle = normalizedFilter(query)
  if (needle === '') return groups
  const filtered = []
  for (const group of groups) {
    const suggestions = group.suggestions.filter(suggestion => searchableTextOf(suggestion).includes(needle))
    if (suggestions.length > 0) filtered.push({ ...group, suggestions })
  }
  return filtered
}

export function scanGroups(result) {
  const byKind = new Map()
  for (const suggestion of suggestionsOf(result)) {
    const kind = typeof suggestion.kind === 'string' && suggestion.kind !== '' ? suggestion.kind : 'unknown'
    const items = byKind.get(kind)
    if (items === undefined) byKind.set(kind, [suggestion])
    else items.push(suggestion)
  }
  const groups = []
  for (const kind of KIND_ORDER) {
    const suggestions = byKind.get(kind)
    if (suggestions !== undefined) groups.push({ kind, label: SCAN_KIND_LABELS[kind], suggestions })
  }
  for (const [kind, suggestions] of byKind) {
    if (KIND_ORDER.includes(kind)) continue
    groups.push({ kind, label: SCAN_KIND_LABELS[kind] ?? kind, suggestions })
  }
  return groups
}

function diagnosticCount(value) {
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' && value > 0 ? Math.floor(value) : 0
}

export function scanSelectableKeys(result) {
  const keys = []
  const seen = new Set()
  for (const suggestion of suggestionsOf(result)) {
    const key = keyOf(suggestion)
    if (key === null || suggestion.existing === true || seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

export function selectedKeysAfterRescan(previousResult, previousSelected, nextResult) {
  const previousKeys = new Set(scanSelectableKeys(previousResult))
  const previousChosen = previousSelected instanceof Set
    ? previousSelected
    : new Set(Array.isArray(previousSelected) ? previousSelected : [])
  const defaults = new Set(defaultSelectedKeys(nextResult))
  return scanSelectableKeys(nextResult).filter(key => (
    previousKeys.has(key) ? previousChosen.has(key) : defaults.has(key)
  ))
}

export function scanAllSelected(result, selected) {
  const keys = scanSelectableKeys(result)
  if (keys.length === 0) return false
  const chosen = selected instanceof Set ? selected : new Set(Array.isArray(selected) ? selected : [])
  return keys.every(key => chosen.has(key))
}

export function scanStatusText(result, selectedCount, matchCount = null) {
  const suggestions = suggestionsOf(result)
  const total = suggestions.length
  const existing = suggestions.filter(item => item.existing === true).length
  const selected = Number.isFinite(selectedCount) && selectedCount > 0 ? Math.floor(selectedCount) : 0
  let text = `扫描到 ${total} 条建议 · 已存在 ${existing} 条 · 已选 ${selected} 条`
  if (result?.truncated === true) text += ' · 结果被截断，已省略部分工程'
  const diagnostics = result?.diagnostics ?? null
  if (diagnosticCount(diagnostics?.unreadableDirs) + diagnosticCount(diagnostics?.unreadableManifests) > 0) {
    text += ' · 部分目录或清单无法读取'
  }
  if (diagnosticCount(diagnostics?.oversizedManifests) > 0) text += ' · 部分清单超出大小上限'
  if (Number.isFinite(matchCount) && matchCount >= 0) text += ` · 匹配 ${Math.floor(matchCount)} 条`
  return text
}

function failureValues(result, reasonFirst = false) {
  const values = []
  const source = reasonFirst ? [result?.reason, result?.code] : [result?.code, result?.reason]
  for (const item of source) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text !== '' && !values.includes(text)) values.push(text)
  }
  return values
}

function mappedFailureText(result, tables) {
  const values = failureValues(result, true)
  for (const table of tables) {
    for (const value of values) {
      if (Object.hasOwn(table, value)) return table[value]
    }
  }
  return null
}

export function scanFailureText(result) {
  const mapped = mappedFailureText(result, [SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS, IMPORT_FAILURE_TEXTS])
  if (mapped !== null) return `扫描失败：${mapped}`
  const values = failureValues(result, true)
  return values.length === 0 ? '扫描失败，请重试' : `扫描失败：${values.join(' / ')}`
}

export function scanImportFailureText(result) {
  const mapped = mappedFailureText(result, [IMPORT_FAILURE_TEXTS, SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS])
  const values = failureValues(result)
  const base = mapped ?? (values.length === 0 ? '导入失败，请重试' : `导入失败：${values.join(' / ')}`)
  const added = typeof result?.added === 'number' && result.added > 0 ? Math.floor(result.added) : 0
  const text = added > 0 ? `已添加 ${added} 条，剩余配置未写入：${base}` : base
  const notes = []
  if (result?.restoreFailed === true || result?.inconsistent === true) {
    notes.push('文件可能未完全恢复，请重新打开编辑器核对/重新加载')
  }
  if (result?.keptExternal === true) notes.push('检测到外部修改，已保留外部内容')
  return notes.length === 0 ? text : `${text}。${notes.join('；')}`
}
