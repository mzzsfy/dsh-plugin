// 从项目添加运行配置的纯逻辑:只做分组、文案与默认勾选,不依赖 DOM 或 Node。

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
const WORKSPACE_FOLDER_TOKEN = '${workspaceFolder}'
export const SCAN_GROUP_DIMENSION_LANGUAGE = 'language'
export const SCAN_GROUP_DIMENSION_FOLDER = 'folder'
export const SCAN_GROUP_DIMENSIONS = Object.freeze([
  SCAN_GROUP_DIMENSION_LANGUAGE,
  SCAN_GROUP_DIMENSION_FOLDER,
])
export const SCAN_GROUP_DIMENSION_LABELS = Object.freeze({
  [SCAN_GROUP_DIMENSION_LANGUAGE]: '语言类型',
  [SCAN_GROUP_DIMENSION_FOLDER]: '文件夹',
})
export const DEFAULT_SCAN_GROUP_OPTIONS = Object.freeze({
  [SCAN_GROUP_DIMENSION_LANGUAGE]: true,
  [SCAN_GROUP_DIMENSION_FOLDER]: true,
})

const IMPORT_FAILURE_TEXTS = Object.freeze({
  'scan-selection-changed': '识别结果已变化，请重新识别',
  'label-taken': '配置名冲突，请重新识别',
  'keys-required': '没有可添加的运行方式，请重新选择',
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
  internal: '识别过程出错，请重试',
  network: '网络请求失败，请检查连接后重试',
})

function suggestionsOf(result) {
  if (!Array.isArray(result?.suggestions)) return []
  return result.suggestions.filter(item => item !== null && typeof item === 'object')
}

function kindLabelOf(kind) {
  return Object.hasOwn(SCAN_KIND_LABELS, kind) ? SCAN_KIND_LABELS[kind] : kind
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

function searchableTextOf(suggestion, workspace) {
  const kind = typeof suggestion?.kind === 'string' && suggestion.kind !== '' ? suggestion.kind : 'unknown'
  const label = suggestion?.label ?? suggestion?.key ?? ''
  const command = typeof suggestion?.command === 'string' ? suggestion.command : ''
  const args = Array.isArray(suggestion?.args) ? suggestion.args : []
  const source = suggestion?.source ?? ''
  const location = scanLocationLabel(workspace, suggestion?.options?.cwd)
  const cwd = typeof suggestion?.options?.cwd === 'string' ? suggestion.options.cwd : ''
  return [label, command, ...args, source, location, cwd, kindLabelOf(kind), kind, scanCommandPreview(suggestion)]
    .filter(value => value !== null && value !== undefined && value !== '')
    .map(value => String(value))
    .join(' ')
    .toLowerCase()
}

function normalizedFilter(query) {
  return typeof query === 'string' ? query.trim().toLowerCase() : ''
}

function filteredSuggestionsOf(result, query) {
  const suggestions = suggestionsOf(result)
  const needle = normalizedFilter(query)
  if (needle === '') return suggestions
  return suggestions.filter(suggestion => searchableTextOf(suggestion, result?.workspace).includes(needle))
}

function languageGroupOf(suggestion) {
  const raw = typeof suggestion?.kind === 'string' ? suggestion.kind.trim() : ''
  const kind = raw === '' || raw === 'unknown' ? 'unknown' : raw
  return {
    key: `language:${kind}`,
    kind,
    label: kind === 'unknown' ? '其他' : kindLabelOf(kind),
  }
}

function groupSuggestionsByLanguage(suggestions) {
  const byKind = new Map()
  for (const suggestion of suggestions) {
    const group = languageGroupOf(suggestion)
    const entry = byKind.get(group.kind)
    if (entry === undefined) byKind.set(group.kind, { ...group, suggestions: [suggestion] })
    else entry.suggestions.push(suggestion)
  }
  const groups = []
  for (const kind of KIND_ORDER) {
    const group = byKind.get(kind)
    if (group !== undefined) groups.push(group)
  }
  for (const [kind, group] of byKind) {
    if (KIND_ORDER.includes(kind) || kind === 'unknown') continue
    groups.push(group)
  }
  const unknown = byKind.get('unknown')
  if (unknown !== undefined) groups.push(unknown)
  const usedLabels = new Set()
  return groups.map(group => {
    let label = group.label
    if (usedLabels.has(label)) {
      const suffix = group.kind === 'unknown' ? '未识别' : group.kind
      label = `${group.label}（${suffix}）`
      let index = 2
      while (usedLabels.has(label)) {
        label = `${group.label}（${suffix} ${index}）`
        index += 1
      }
    }
    usedLabels.add(label)
    return label === group.label ? group : { ...group, label }
  })
}

function scanPathOf(value) {
  const text = value.trim()
  const windows = text.includes('\\') || /^[A-Za-z]:/.test(text)
  const normalized = text.replaceAll('\\', '/')
  const drive = /^[A-Za-z]:/.exec(normalized)
  const prefix = drive === null ? '' : drive[0]
  const rest = prefix === '' ? normalized : normalized.slice(prefix.length)
  const absolute = rest.startsWith('/')
  const segments = []
  let escaped = false
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
      else if (!absolute && prefix === '') {
        segments.push(segment)
        escaped = true
      }
      continue
    }
    segments.push(segment)
  }
  const joined = segments.join('/')
  let path
  if (prefix !== '') path = `${prefix}/${joined}`
  else if (absolute) path = joined === '' ? '/' : `/${joined}`
  else path = joined === '' ? '.' : joined
  return { path, prefix, absolute: absolute || prefix !== '', escaped, windows }
}

function locationDescriptor(workspace, cwd) {
  if (cwd === null) return { kind: 'root' }
  if (typeof cwd !== 'string') return { kind: 'unknown' }
  const raw = cwd.trim()
  if (raw === '' || raw === WORKSPACE_FOLDER_TOKEN) return { kind: 'root' }
  const root = typeof workspace === 'string' && workspace.trim() !== '' ? scanPathOf(workspace) : null
  if (raw.startsWith(`${WORKSPACE_FOLDER_TOKEN}/`) || raw.startsWith(`${WORKSPACE_FOLDER_TOKEN}\\`)) {
    const relative = scanPathOf(raw.slice(WORKSPACE_FOLDER_TOKEN.length + 1).replace(/^[\\/]+/, ''))
    if (relative.absolute || relative.prefix !== '' || relative.escaped) return { kind: 'unknown' }
    const windows = root?.windows === true || relative.windows
    return relative.path === '.' ? { kind: 'root' } : { kind: 'relative', path: relative.path, windows }
  }
  const resolved = scanPathOf(raw)
  if (root !== null) {
    const windows = root.windows || resolved.windows
    const rootKey = windows ? root.path.toLowerCase() : root.path
    const resolvedKey = windows ? resolved.path.toLowerCase() : resolved.path
    if (rootKey === resolvedKey) return { kind: 'root' }
    const rootPrefix = root.path.endsWith('/') ? root.path : `${root.path}/`
    const rootPrefixKey = windows ? rootPrefix.toLowerCase() : rootPrefix
    if (resolvedKey.startsWith(rootPrefixKey)) {
      const relativePath = resolved.path.slice(rootPrefix.length)
      return relativePath === '' ? { kind: 'root' } : { kind: 'relative', path: relativePath, windows }
    }
  }
  if (resolved.absolute) return { kind: 'external', path: resolved.path, windows: root?.windows === true || resolved.windows }
  if (resolved.escaped) return { kind: 'unknown' }
  return resolved.path === '.'
    ? { kind: 'root' }
    : { kind: 'relative', path: resolved.path, windows: root?.windows === true || resolved.windows }
}

function compareDirectoryPath(left, right) {
  const leftParts = left.split(/[\\/]+/)
  const rightParts = right.split(/[\\/]+/)
  const length = Math.min(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index += 1) {
    if (leftParts[index] === rightParts[index]) continue
    return leftParts[index] < rightParts[index] ? -1 : 1
  }
  return leftParts.length - rightParts.length
}

function selectableKeysOfSuggestions(suggestions) {
  const keys = []
  const seen = new Set()
  for (const suggestion of suggestions) {
    const key = keyOf(suggestion)
    if (key === null || suggestion.existing === true || suggestion.reason === 'label-taken' || seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

function mergeSelectableKeys(keyGroups) {
  const keys = []
  const seen = new Set()
  for (const group of keyGroups) {
    for (const key of group) {
      if (seen.has(key)) continue
      seen.add(key)
      keys.push(key)
    }
  }
  return keys
}

function nodeKeyOf(prefix, identity) {
  return prefix === '' ? identity : `${prefix}/${identity}`
}

function folderNodeOf({ keyPrefix, identity, folderKind, label, fullLabel, path, suggestions, children }) {
  return {
    key: nodeKeyOf(keyPrefix, identity),
    type: 'folder',
    folderKind,
    label,
    fullLabel,
    path,
    suggestions,
    children,
    count: suggestions.length + children.reduce((total, child) => total + child.count, 0),
    selectableKeys: mergeSelectableKeys([
      selectableKeysOfSuggestions(suggestions),
      ...children.map(child => child.selectableKeys),
    ]),
  }
}

function buildRelativeFolderNode(entry, keyPrefix) {
  const children = [...entry.children.values()]
    .sort((left, right) => compareDirectoryPath(left.canonicalPath, right.canonicalPath))
    .map(child => buildRelativeFolderNode(child, keyPrefix))
  const displayPath = entry.displaySegments.join('/')
  return folderNodeOf({
    keyPrefix,
    identity: `folder:relative:${entry.canonicalPath}`,
    folderKind: 'relative',
    label: entry.displaySegment,
    fullLabel: `子目录 ${displayPath}`,
    path: displayPath,
    suggestions: entry.direct,
    children,
  })
}

function buildFolderForest(suggestions, workspace, keyPrefix) {
  const internalRoot = { displaySegments: [], direct: [], children: new Map(), canonicalPath: '' }
  const externalByKey = new Map()
  const otherSuggestions = []
  let hasInternal = false
  for (const suggestion of suggestions) {
    const descriptor = locationDescriptor(workspace, suggestion?.options?.cwd)
    if (descriptor.kind === 'root') {
      hasInternal = true
      internalRoot.direct.push(suggestion)
      continue
    }
    if (descriptor.kind === 'relative') {
      hasInternal = true
      let cursor = internalRoot
      let canonicalPath = ''
      for (const segment of descriptor.path.split('/')) {
        const canonicalSegment = descriptor.windows === true ? segment.toLowerCase() : segment
        canonicalPath = canonicalPath === '' ? canonicalSegment : `${canonicalPath}/${canonicalSegment}`
        let next = cursor.children.get(canonicalSegment)
        if (next === undefined) {
          next = {
            displaySegment: segment,
            displaySegments: [...cursor.displaySegments, segment],
            direct: [],
            children: new Map(),
            canonicalPath,
          }
          cursor.children.set(canonicalSegment, next)
        }
        cursor = next
      }
      cursor.direct.push(suggestion)
      continue
    }
    if (descriptor.kind === 'external') {
      const canonical = descriptor.windows === true ? descriptor.path.toLowerCase() : descriptor.path
      let entry = externalByKey.get(canonical)
      if (entry === undefined) {
        entry = { path: descriptor.path, canonical, direct: [] }
        externalByKey.set(canonical, entry)
      }
      entry.direct.push(suggestion)
      continue
    }
    otherSuggestions.push(suggestion)
  }
  const nodes = []
  if (hasInternal) {
    const children = [...internalRoot.children.values()]
      .sort((left, right) => compareDirectoryPath(left.canonicalPath, right.canonicalPath))
      .map(child => buildRelativeFolderNode(child, keyPrefix))
    nodes.push(folderNodeOf({
      keyPrefix,
      identity: 'folder:root',
      folderKind: 'root',
      label: '项目根目录',
      fullLabel: '项目根目录',
      path: '',
      suggestions: internalRoot.direct,
      children,
    }))
  }
  const externalNodes = [...externalByKey.values()]
    .sort((left, right) => compareDirectoryPath(left.canonical, right.canonical))
    .map(entry => folderNodeOf({
      keyPrefix,
      identity: `folder:external:${entry.canonical}`,
      folderKind: 'external',
      label: `外部目录 ${entry.path}`,
      fullLabel: `外部目录 ${entry.path}`,
      path: entry.path,
      suggestions: entry.direct,
      children: [],
    }))
  nodes.push(...externalNodes)
  if (otherSuggestions.length > 0) {
    nodes.push(folderNodeOf({
      keyPrefix,
      identity: 'folder:other',
      folderKind: 'other',
      label: '其他',
      fullLabel: '其他',
      path: '',
      suggestions: otherSuggestions,
      children: [],
    }))
  }
  return nodes
}

export function scanGroupTree(result, options = {}) {
  const suggestions = filteredSuggestionsOf(result, options?.query ?? '')
  const useLanguage = options?.language !== false
  const useFolder = options?.folder !== false
  if (!useLanguage && !useFolder) return { suggestions, nodes: [] }
  if (!useLanguage) {
    return { suggestions, nodes: buildFolderForest(suggestions, result?.workspace, '') }
  }
  const nodes = groupSuggestionsByLanguage(suggestions).map(group => {
    if (!useFolder) {
      return {
        key: group.key,
        type: 'language',
        kind: group.kind,
        label: group.label,
        fullLabel: group.label,
        suggestions: group.suggestions,
        children: [],
        count: group.suggestions.length,
        selectableKeys: selectableKeysOfSuggestions(group.suggestions),
      }
    }
    const children = buildFolderForest(group.suggestions, result?.workspace, group.key)
    return {
      key: group.key,
      type: 'language',
      kind: group.kind,
      label: group.label,
      fullLabel: group.label,
      suggestions: [],
      children,
      count: children.reduce((total, child) => total + child.count, 0),
      selectableKeys: mergeSelectableKeys(children.map(child => child.selectableKeys)),
    }
  })
  return { suggestions, nodes }
}

export function scanGroupSelection(node, selected) {
  const keys = Array.isArray(node?.selectableKeys) ? node.selectableKeys : []
  const chosen = selected instanceof Set
    ? selected
    : new Set(Array.isArray(selected) ? selected : [])
  let selectedCount = 0
  for (const key of keys) {
    if (chosen.has(key)) selectedCount += 1
  }
  return {
    selectableCount: keys.length,
    selectedCount,
    allSelected: keys.length > 0 && selectedCount === keys.length,
    someSelected: selectedCount > 0,
  }
}

function diagnosticCount(value) {
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' && value > 0 ? Math.floor(value) : 0
}

export function scanSelectableKeys(result) {
  return selectableKeysOfSuggestions(suggestionsOf(result))
}

export function scanVisibleSelectableKeys(result, query) {
  return scanSelectableKeys({ suggestions: filteredSuggestionsOf(result, query) })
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

export function scanAllSelectedKeys(keys, selected) {
  if (keys.length === 0) return false
  const chosen = selected instanceof Set ? selected : new Set(Array.isArray(selected) ? selected : [])
  return keys.every(key => chosen.has(key))
}

export function scanAllSelected(result, selected) {
  return scanAllSelectedKeys(scanSelectableKeys(result), selected)
}

export function scanStatusText(result, selectedCount, { filterActive = false, visibleCount = null, hiddenSelectedCount = 0 } = {}) {
  const suggestions = suggestionsOf(result)
  const addable = scanSelectableKeys(result).length
  const existing = suggestions.filter(item => item.existing === true).length
  const occupied = suggestions.filter(item => item.reason === 'label-taken').length
  const selected = Number.isFinite(selectedCount) && selectedCount > 0 ? Math.floor(selectedCount) : 0
  let text
  if (suggestions.length === 0) {
    text = '没有识别到可运行的脚本或启动入口'
  } else if (addable === 0) {
    text = existing === suggestions.length ? '这些运行方式都已在运行看板中' : '没有可添加的运行方式'
  } else {
    text = `找到 ${addable} 个可添加的运行方式 · 已选 ${selected} 个`
    if (hiddenSelectedCount > 0) text += ` · 另有 ${Math.floor(hiddenSelectedCount)} 个已选项未显示`
    if (existing > 0) text += ` · ${existing} 个已在看板中`
  }
  if (occupied > 0) text += ` · ${occupied} 个名称已被占用，请调整重名任务后重新识别`
  if (result?.truncated === true) text += ' · 结果被截断，已省略部分工程'
  const diagnostics = result?.diagnostics ?? null
  if (diagnosticCount(diagnostics?.unreadableDirs) + diagnosticCount(diagnostics?.unreadableManifests) > 0) {
    text += ' · 部分目录或清单无法读取'
  }
  if (diagnosticCount(diagnostics?.oversizedManifests) > 0) text += ' · 部分清单超出大小上限'
  const incompleteEntryProbes = diagnosticCount(diagnostics?.incompleteEntryProbes)
  if (incompleteEntryProbes > 0) text += ' · 部分工程的入口探测未完成'
  if (filterActive && Number.isFinite(visibleCount) && visibleCount >= 0) text += ` · 当前显示 ${Math.floor(visibleCount)} 个`
  return text
}

export function scanLocationLabel(workspace, cwd) {
  const descriptor = locationDescriptor(workspace, cwd)
  if (descriptor.kind === 'unknown') return '未分类'
  if (descriptor.kind === 'root') return '项目根目录'
  if (descriptor.kind === 'relative') return `子目录 ${descriptor.path}`
  return descriptor.path
}

function progressCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function progressDirLabel(dir) {
  if (typeof dir !== 'string') return '项目根目录'
  const normalized = dir.trim().replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (normalized === '' || normalized === '.') return '项目根目录'
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(normalized)) return '项目根目录'
  return `子目录 ${normalized}`
}

export function scanProgressText(progress) {
  const location = progressDirLabel(progress?.dir)
  const scannedDirs = progressCount(progress?.scannedDirs)
  const discovered = progressCount(progress?.discovered)
  const elapsedSeconds = Math.floor(progressCount(progress?.elapsedMs) / 1000)
  return `正在查看：${location} · 已查看 ${scannedDirs} 个目录 · 已发现 ${discovered} 个运行方式 · 已用时 ${elapsedSeconds} 秒`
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
  const reason = scanFailureReason(result)
  return reason === null ? '识别失败，请重试' : `识别失败：${reason}`
}

function scanFailureReason(result) {
  const mapped = mappedFailureText(result, [SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS, IMPORT_FAILURE_TEXTS])
  if (mapped !== null) return mapped
  const values = failureValues(result, true)
  return values.length === 0 ? null : values.join(' / ')
}

export function scanRetryFailureText(result) {
  return `重新识别失败，仍显示上次结果：${scanFailureReason(result) ?? '请重试'}`
}

export function scanImportFailureText(result) {
  const mapped = mappedFailureText(result, [IMPORT_FAILURE_TEXTS, SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS])
  const values = failureValues(result)
  const added = typeof result?.added === 'number' && result.added > 0 ? Math.floor(result.added) : 0
  const cause = mapped ?? (values.length === 0 ? null : values.join(' / '))
  const text = added > 0
    ? `添加失败：已添加 ${added} 条，剩余配置未写入：${cause ?? '请重试'}`
    : (cause === null ? '添加失败，请重试' : `添加失败：${cause}`)
  const notes = []
  if (result?.restoreFailed === true || result?.inconsistent === true) {
    notes.push('文件可能未完全恢复，请重新打开编辑器核对/重新加载')
  }
  if (result?.keptExternal === true) notes.push('检测到外部修改，已保留外部内容')
  return notes.length === 0 ? text : `${text}。${notes.join('；')}`
}
