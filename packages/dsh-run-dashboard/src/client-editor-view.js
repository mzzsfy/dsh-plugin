// 配置编辑器的面板内渲染:遮罩层里的一棵独立树。
//
// 分工(冻结):本文件只负责「把状态画出来、把手势接回状态」。
// 状态推导、保存/复制/取消、关闭计划全部复用 editor-page.js 与 client-editor.js,
// 这里不重复实现任何业务规则。类名沿用 client-editor.js 已经注入的那套样式。

import {
  HOOKS_HELP,
  ENV_EDITOR_HELP,
  ENV_EDITOR_LABEL,
  FIELDS_OF_SECTION,
  NEW_DRAFT_KEY,
  NO_SELECTION_TEXT,
  SAVE_ACTION,
  environmentOf,
  fieldErrorOf,
  rowOf,
} from './editor-page.js'
import { BANNER_ACTION_LABELS, TEMPLATE_OVERRIDE_TEXT, bannerOf, placeholderOf, targetSuggestionsOf } from './client-editor.js'
import { formatArguments, parseArguments } from './model/argument-line.js'
import { createSdkFields } from './client-sdk-fields.js'
import { createProjectPlan, formatMappingBytes } from './client-project-plan.js'
import { isSyncProfile, profileForValues, resolveSdkCommand, syncTargetError } from './model/sdk-profile.js'
import { createRunHooks } from './client-run-hooks.js'
import { DEFAULT_READINESS_TIMEOUT_MS, MAX_READINESS_TIMEOUT_MS } from './model/readiness.js'
import { configSearchTextOf, createListSearch } from './model/list-search.js'
import {
  DEFAULT_SCAN_GROUP_OPTIONS,
  SCAN_GROUP_DIMENSION_FOLDER,
  SCAN_GROUP_DIMENSION_LABELS,
  SCAN_GROUP_DIMENSION_LANGUAGE,
  SCAN_GROUP_DIMENSIONS,
  scanAllSelectedKeys,
  scanCommandPreview,
  scanGroupSelection,
  scanGroupTree,
  scanLocationLabel,
  scanProgressText,
  scanSelectableKeys,
  scanStatusText,
  scanVisibleSelectableKeys,
} from './model/scan-view.js'

const SCAN_TREE_VISIBLE_DEPTH = 8

function scanGroupGlyphNode(h, folder) {
  const paths = folder
    ? [['folder', 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6c.4 0 .78.16 1.06.44L8.2 4.5h4.3A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z']]
    : [
        ['left', 'M5.25 5 2.5 8l2.75 3'],
        ['right', 'M10.75 5l2.75 3-2.75 3'],
        ['slash', 'M9 3.5 7 12.5'],
    ]
  return h('svg', {
    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, paths.map(([key, d]) => h('path', { key, d })))
}

// 重新加载是丢弃草稿的出口:第一次点击只在横幅上弹确认,确认后才调 onReload(r24 L227)
const RELOAD_CONFIRM_TEXT = '确认重新加载？将丢弃未保存的修改'
const CLOSE_CONFIRM_TEXT = '放弃未保存的改动？'
const ENV_MANAGE_HINT = '如有改动，请先保存当前配置并关闭编辑器。要管理环境和 SDK，请在设置页打开「运行看板」，选择「执行目标」或「SDK」。'

function closeConfirmNode(h, { onConfirm, onCancel }) {
  return h('div', { key: 'close-confirm', className: 'rd-editor__shade' },
    h('div', { className: 'rd-editor__delete', role: 'alertdialog', 'aria-modal': true,
      'aria-labelledby': 'rd-editor-close-title', 'data-banner-confirm': 'close' },
      h('strong', { id: 'rd-editor-close-title' }, CLOSE_CONFIRM_TEXT),
      h('div', { className: 'rd-confirm__actions' },
        h('button', { type: 'button', className: 'rd-button rd-editor-close-cancel',
          'data-action': 'cancel-close', onClick: onCancel }, '继续编辑'),
        h('button', { type: 'button', className: 'rd-button rd-editor-close-confirm',
          'data-action': 'confirm-close', onClick: onConfirm }, '放弃并关闭'))))
}

function reloadConfirmNode(h, { onConfirm, onCancel }) {
  return h('div', {
    key: 'reload-confirm',
    className: 'rd-editor__banner rd-editor__banner--confirm',
    'data-banner-confirm': 'reload',
    role: 'alert',
  }, [
    h('span', { key: 'text', className: 'rd-editor__banner-text' }, RELOAD_CONFIRM_TEXT),
    h('button', {
      key: 'confirm',
      type: 'button',
      className: 'rd-button rd-editor__banner-action rd-editor-reload-confirm',
      'data-action': 'confirm-reload',
      onClick: onConfirm,
    }, '确认重新加载'),
    h('button', {
      key: 'cancel',
      type: 'button',
      className: 'rd-button rd-editor__banner-action rd-editor-reload-cancel',
      'data-action': 'cancel-reload',
      onClick: onCancel,
    }, '取消'),
  ])
}

function scanDisabledReason({ dirty, readOnly, busy, scanBusy }) {
  if (readOnly === true) return '当前不可写'
  if (dirty === true) return '先保存或取消当前修改再自动识别'
  if (busy === true) return '正在保存或处理当前修改，请稍候'
  if (scanBusy === true) return '正在处理识别结果，请稍候'
  return null
}

function importSuccessNode(h, { count, busy, onDone }) {
  return h('div', {
    key: 'import-success',
    className: 'rd-editor__banner rd-editor__banner--success',
    'data-banner': 'import-success',
    role: 'status',
    tabIndex: -1,
  }, [
    h('span', { key: 'text', className: 'rd-editor__banner-text' },
      `已添加 ${count} 个运行配置，并已自动保存。关闭此窗口后，在运行看板中选中配置，点击运行按钮即可启动。`),
    h('button', {
      key: 'done', type: 'button', className: 'rd-button rd-editor__banner-action rd-editor-import-done',
      'data-action': 'import-done', disabled: busy === true, onClick: onDone,
    }, '完成'),
  ])
}

function scanPanelNode(h, {
  scan,
  groupOptions,
  collapsedKeys,
  onManual,
  onRescan,
  onClose,
  onToggle,
  onToggleAll,
  onFilter,
  onImport,
  onToggleGroup,
  onGroupOption,
  onSelectGroup,
}) {
  const result = scan.result ?? null
  const selected = new Set(scan.selected ?? [])
  const rawFilter = typeof scan.filter === 'string' ? scan.filter : ''
  const filterActive = rawFilter.trim() !== ''
  const options = {
    [SCAN_GROUP_DIMENSION_LANGUAGE]: groupOptions?.[SCAN_GROUP_DIMENSION_LANGUAGE] !== false,
    [SCAN_GROUP_DIMENSION_FOLDER]: groupOptions?.[SCAN_GROUP_DIMENSION_FOLDER] !== false,
  }
  const tree = scanGroupTree(result, { query: rawFilter, ...options })
  const groups = tree.nodes
  const visibleSuggestions = tree.suggestions
  const collapsed = new Set(Array.isArray(collapsedKeys) ? collapsedKeys : [])
  const hasCollapsedItems = (() => {
    const walk = nodes => nodes.some(node => (collapsed.has(node.key) && node.count > 0) || walk(node.children))
    return walk(groups)
  })()
  const visibleCount = visibleSuggestions.length
  const selectable = new Set(scanSelectableKeys(result))
  const visibleSelectable = new Set(scanVisibleSelectableKeys(result, rawFilter))
  const selectedCount = [...selected].filter(key => selectable.has(key)).length
  const visibleSelectedCount = [...selected].filter(key => visibleSelectable.has(key)).length
  const hiddenSelectedCount = Math.max(0, selectedCount - visibleSelectedCount)
  const allSelected = scanAllSelectedKeys([...visibleSelectable], selected)
  const busy = scan.busy === true
  const loading = scan.loading === true
  const renderSuggestion = (suggestion, index) => {
    const key = typeof suggestion.key === 'string' ? suggestion.key : ''
    const existing = suggestion.existing === true
    const occupied = suggestion.reason === 'label-taken'
    const label = suggestion.label ?? suggestion.key ?? ''
    const cwd = suggestion.options?.cwd
    const source = suggestion.source
    const location = scanLocationLabel(result?.workspace, cwd)
    const main = h('span', { key: 'main', className: 'rd-editor__scan-main' }, [
      h('span', { key: 'head', className: 'rd-editor__scan-head' }, [
        h('span', { key: 'label', className: 'rd-editor__scan-label', title: existing ? suggestion.existingLabel ?? undefined : undefined }, label),
        existing || occupied ? h('span', { key: 'badge', className: 'rd-editor__scan-badge' }, occupied ? '副本名称已用尽' : '已在看板中') : null,
      ]),
      h('span', { key: 'command-row', className: 'rd-editor__scan-command-row' }, [
        h('span', { key: 'prefix', className: 'rd-editor__scan-command-prefix' }, '运行命令'),
        h('code', { key: 'command', className: 'rd-editor__scan-command', 'data-role': 'scan-command' }, scanCommandPreview(suggestion)),
      ]),
      h('span', { key: 'meta', className: 'rd-editor__scan-meta' }, [
        h('span', { key: 'location' }, `位置：${location}`),
        source ? h('span', { key: 'source' }, `来源：${source}`) : null,
      ]),
    ])
    if (existing || occupied) {
      return h('div', {
        key: `item-${key || index}`,
        className: 'rd-editor__scan-item rd-editor__scan-item--existing',
        'data-role': 'scan-item',
        'data-scan-key': key,
      }, [
        h('span', {
          key: 'check-space',
          className: 'rd-editor__scan-item-check rd-editor__scan-item-check--space',
          'aria-hidden': 'true',
        }),
        main,
      ])
    }
    return h('label', {
      key: `item-${key || index}`,
      className: 'rd-editor__scan-item',
      'data-role': 'scan-item',
      'data-scan-key': key,
    }, [
      h('span', { key: 'check', className: 'rd-editor__scan-item-check' }, [
        h('input', {
          key: 'control',
          type: 'checkbox',
          className: 'rd-editor__scan-item-checkbox',
          checked: selected.has(key),
          disabled: busy || key === '',
          'data-scan-checkbox': key,
          onChange: event => {
            if (busy || key === '') return
            onToggle?.(key, event.currentTarget.checked)
          },
        }),
        h('span', { key: 'box', className: 'rd-editor__scan-item-box', 'aria-hidden': 'true' }),
      ]),
      main,
    ])
  }
  let nextGroupId = 0
  const renderGroup = (node, depth = 0, parentType = null) => {
    const groupCollapsed = collapsed.has(node.key)
    const groupBodyId = `rd-scan-group-body-${nextGroupId}`
    nextGroupId += 1
    const selection = scanGroupSelection(node, selected)
    const metaParts = []
    if (node.count > selection.selectableCount) {
      metaParts.push(selection.selectableCount > 0 ? `可添加 ${selection.selectableCount}` : '无可添加')
    }
    const partialSelection = selection.selectedCount > 0 && !selection.allSelected
    if (partialSelection) metaParts.push(`已选 ${selection.selectedCount}/${selection.selectableCount}`)
    const metaText = metaParts.join(' · ')
    const toggleAriaParts = [
      `${node.fullLabel}，共 ${node.count} 项`,
      selection.selectableCount > 0 ? `可添加 ${selection.selectableCount}` : '无可添加',
    ]
    if (selection.selectedCount > 0) toggleAriaParts.push(`已选 ${selection.selectedCount}/${selection.selectableCount}`)
    const checkboxAriaParts = [`选择 ${node.fullLabel}，可添加 ${selection.selectableCount} 项`]
    if (selection.selectedCount > 0) checkboxAriaParts.push(`已选 ${selection.selectedCount} 项`)
    const groupProps = {
      key: `group-${node.key}`,
      className: 'rd-editor__scan-group',
      'data-role': 'scan-group',
      'data-group-key': node.key,
      'data-group-type': node.type,
      'data-group-depth': depth,
    }
    if (node.type === SCAN_GROUP_DIMENSION_LANGUAGE) groupProps['data-kind'] = node.kind
    else groupProps['data-folder-kind'] = node.folderKind
    const checkboxIndeterminate = selection.someSelected && !selection.allSelected
    const folderRoot = node.type === SCAN_GROUP_DIMENSION_FOLDER && (parentType === null || parentType === SCAN_GROUP_DIMENSION_LANGUAGE)
    const glyph = node.type === SCAN_GROUP_DIMENSION_LANGUAGE || folderRoot
      ? h('span', { key: 'glyph', className: 'rd-editor__scan-group-glyph', 'aria-hidden': 'true' },
        scanGroupGlyphNode(h, node.type === SCAN_GROUP_DIMENSION_FOLDER))
      : h('span', { key: 'glyph', className: 'rd-editor__scan-group-glyph rd-editor__scan-group-glyph--space', 'aria-hidden': 'true' })
    const bodyChildren = []
    if (!groupCollapsed) {
      for (const [index, suggestion] of node.suggestions.entries()) bodyChildren.push(renderSuggestion(suggestion, index))
      if (node.children.length > 0) {
        bodyChildren.push(h('div', {
          key: 'children',
          className: `rd-editor__scan-group-children${depth >= SCAN_TREE_VISIBLE_DEPTH ? ' rd-editor__scan-group-children--capped' : ''}`,
        }, node.children.map(child => renderGroup(child, depth + 1, node.type))))
      }
    }
    return h('div', groupProps, [
      h('div', { key: 'head', className: 'rd-editor__scan-group-head' }, [
        selection.selectableCount > 0 ? h('label', {
          key: 'select',
          className: 'rd-editor__scan-group-select',
          'data-role': 'scan-group-select',
          'data-group-key': node.key,
        }, [
          h('input', {
            key: 'control',
            type: 'checkbox',
            className: 'rd-editor__scan-group-checkbox',
            checked: selection.allSelected,
            disabled: loading || busy,
            'aria-label': checkboxAriaParts.join('，'),
            'data-role': 'scan-group-checkbox',
            'data-group-key': node.key,
            ref: element => {
              if (element !== null) element.indeterminate = checkboxIndeterminate
            },
            onChange: () => {
              if (loading || busy) return
              onSelectGroup?.(node.selectableKeys, !selection.allSelected)
            },
          }),
          h('span', { key: 'box', className: 'rd-editor__scan-group-box', 'aria-hidden': 'true' }),
        ]) : h('span', {
          key: 'select-space',
          className: 'rd-editor__scan-group-select rd-editor__scan-group-select--space',
          'aria-hidden': 'true',
        }),
        h('button', {
          key: 'toggle',
          type: 'button',
          className: 'rd-editor__scan-group-toggle',
          'data-role': 'scan-group-toggle',
          'data-group-key': node.key,
          'aria-expanded': groupCollapsed ? 'false' : 'true',
          'aria-controls': groupBodyId,
          'aria-label': toggleAriaParts.join('，'),
          title: node.fullLabel,
          onClick: () => onToggleGroup?.(node.key),
        }, [
          h('span', { key: 'arrow', className: 'rd-editor__scan-group-arrow', 'aria-hidden': 'true' }),
          glyph,
          h('span', { key: 'label', className: 'rd-editor__scan-group-label' }, [
            h('span', { key: 'name', className: 'rd-editor__scan-group-name' }, node.label),
            metaText === '' ? null : h('span', {
              key: 'meta',
              className: 'rd-editor__scan-group-meta',
              'data-role': 'scan-group-meta',
            }, metaText),
          ]),
          h('span', {
            key: 'count',
            className: 'rd-editor__scan-group-count',
            'data-role': 'scan-group-count',
            'data-count': node.count,
          }, `${node.count} 项`),
        ]),
      ]),
      h('div', {
        key: 'items',
        id: groupBodyId,
        className: 'rd-editor__scan-group-items',
        hidden: groupCollapsed ? true : undefined,
      }, bodyChildren.length > 0 ? bodyChildren : null),
    ])
  }
  const suggestionNodes = groups.length > 0
    ? groups.map(node => renderGroup(node))
    : visibleSuggestions.map((suggestion, index) => renderSuggestion(suggestion, index))
  const hasResultItems = (result?.suggestions?.length ?? 0) > 0
  const empty = loading !== true && result !== null && visibleSuggestions.length === 0
  const noCandidates = empty && !hasResultItems
  const rescan = h('button', {
    key: 'rescan', type: 'button', className: 'rd-button', 'data-role': 'scan-rescan',
    disabled: busy || loading, onClick: () => onRescan?.(),
  }, '重新识别')
  const error = scan.error ? h('div', { key: 'error', className: 'rd-editor__scan-error', role: 'alert', 'data-role': 'scan-error' }, scan.error) : null
  const notice = scan.notice ? h('div', { key: 'notice', className: 'rd-editor__scan-notice', role: 'status', 'data-role': 'scan-notice' }, scan.notice) : null
  return h('div', {
    key: 'scan',
    tabIndex: -1,
    className: 'rd-editor__scan',
    role: 'dialog',
    'aria-modal': true,
    'aria-label': '自动识别项目',
    'data-role': 'editor-scan',
  }, [
    h('div', { key: 'head', className: 'rd-editor__detail-head' },
      h('span', { key: 'title', className: 'rd-editor__detail-title' }, '自动识别项目'),
      noCandidates ? h('button', { type: 'button', className: 'rd-icon-button', 'data-role': 'scan-close',
        'aria-label': '关闭自动识别', disabled: busy, onClick: onClose }, '×') : null),
    h('div', { key: 'body', className: 'rd-editor__scan-body' }, noCandidates ? [
      error, notice,
      h('div', { key: 'empty', className: 'rd-editor__scan-empty', 'data-role': 'scan-empty' }, [
        h('span', { key: 'status', role: 'status', 'data-role': 'scan-status' }, scanStatusText(result, 0)),
        h('button', { key: 'manual', type: 'button', className: 'rd-button rd-button-primary',
          'data-role': 'scan-manual', disabled: busy, onClick: onManual }, '手动新建'),
        rescan,
      ]),
    ] : [
      h('span', { key: 'subtitle', className: 'rd-editor__scan-subtitle', 'data-role': 'scan-subtitle' },
        '自动识别当前项目里可运行的脚本和启动入口。选中后添加，就能在运行看板里启动；只读取项目文件，不会修改源码。'),
      h('span', { key: 'status', className: 'rd-editor__scan-status', 'data-role': 'scan-status', role: 'status' },
        loading
          ? '正在识别项目里可运行的内容…'
          : scan.error && result === null ? '识别未完成，请查看下方原因' : scanStatusText(result, selectedCount, { filterActive, visibleCount, hiddenSelectedCount })),
      loading && scan.progress
        ? h('span', { key: 'progress', className: 'rd-editor__scan-progress', 'data-role': 'scan-progress' },
          scanProgressText(scan.progress))
        : null,
      h('div', { key: 'search', className: 'rd-editor__scan-search' }, [
        h('input', {
          key: 'filter', type: 'search', className: 'rd-input rd-editor__scan-filter',
          value: rawFilter, disabled: loading || busy,
          placeholder: '搜索脚本名称、命令或目录', 'aria-label': '搜索脚本名称、命令或目录',
          'data-role': 'scan-filter',
          onChange: event => onFilter?.(event.currentTarget.value),
        }),
        rescan,
      ]),
      h('div', { key: 'toolbar', className: 'rd-editor__scan-toolbar' }, [
        h('button', {
          key: 'toggle-all', type: 'button', className: 'rd-button', 'data-role': 'scan-toggle-all',
          title: filterActive ? '全选仅作用于当前显示项' : '全选作用于全部可新增项',
          disabled: loading || busy || visibleSelectable.size === 0,
          onClick: () => onToggleAll?.(!allSelected),
        }, allSelected ? '取消全选' : '全选'),
        h('div', {
          key: 'group-options',
          className: 'rd-editor__scan-group-options',
          role: 'group',
          'aria-label': '分组方式',
          'data-role': 'scan-group-options',
        }, SCAN_GROUP_DIMENSIONS.map(dimension => h('label', {
          key: dimension,
          className: 'rd-switch rd-editor__scan-group-option',
          'data-role': 'scan-group-option',
          'data-dimension': dimension,
        }, [
          h('input', {
            key: 'control',
            type: 'checkbox',
            checked: options[dimension],
            'aria-label': SCAN_GROUP_DIMENSION_LABELS[dimension],
            'data-role': 'scan-group-switch',
            'data-dimension': dimension,
            onChange: event => onGroupOption?.(dimension, event.currentTarget.checked),
          }),
          h('span', { key: 'track', className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
          h('span', {
            key: 'label',
            className: 'rd-editor__scan-group-option-label',
            'data-role': 'scan-group-option-label',
          }, SCAN_GROUP_DIMENSION_LABELS[dimension]),
        ]))),
      ]),
      filterActive || hasCollapsedItems ? h('div', { key: 'hints', className: 'rd-editor__scan-hints', 'data-role': 'scan-hints' }, [
        filterActive ? h('span', {
          key: 'scope', className: 'rd-editor__scan-filter-scope', 'data-role': 'scan-filter-scope',
        }, '全选只作用于当前显示项') : null,
        hasCollapsedItems ? h('span', {
          key: 'collapsed-scope', className: 'rd-editor__scan-collapse-scope', 'data-role': 'scan-collapse-scope',
        }, '全选包含已折叠项') : null,
      ]) : null,
      error, notice,
      ...suggestionNodes,
      empty ? h('div', { key: 'empty', className: 'rd-editor__scan-empty', 'data-role': 'scan-empty' },
        '没有符合条件的运行方式。清空搜索查看全部。') : null,
    ]),
    noCandidates ? null : h('div', { key: 'foot', className: 'rd-editor__scan-foot' }, [
      h('span', { key: 'hint', className: 'rd-editor__scan-foot-hint', 'data-role': 'scan-foot-hint' },
        '添加后可在运行看板中直接启动；缺少运行环境时可在配置里调整'),
      h('div', { key: 'actions', className: 'rd-editor__scan-foot-actions' }, [
        h('button', {
          key: 'close', type: 'button', className: 'rd-button', 'data-role': 'scan-close',
          disabled: busy, onClick: () => onClose?.(),
        }, '暂不添加'),
        h('button', {
          key: 'import', type: 'button', className: 'rd-button rd-button-primary', 'data-role': 'scan-import',
          disabled: busy || loading || selectedCount === 0, onClick: () => onImport?.(),
        }, selectedCount > 0 ? `添加 ${selectedCount} 个运行配置` : '添加运行配置'),
      ]),
    ]),
  ])
}

// 分区标题:键与 FIELDS_OF_SECTION 一致,顺序即渲染顺序
const SECTION_TITLES = Object.freeze([
  ['task', '任务'],
  ['list', '列表'],
  ['lifecycle', '启动前'],
  ['readiness', '就绪检测（可选）'],
])

const FIELD_LABELS = Object.freeze({
  label: '名称',
  command: '命令',
  args: '参数',
  'options.cwd': '工作目录',
  'options.env': ENV_EDITOR_LABEL,
  targetId: '运行环境',
  group: '分组',
  order: '顺序',
  hidden: '隐藏',
})

// 草稿上的显示值:数组摊成文本,可空的 order 用空串表示未定
function textValueOf(draft, key) {
  if (key === 'args') return formatArguments(draft.args ?? [])
  if (key === 'options.env') return (draft.envLines ?? []).map(({ key, value }) => value === undefined ? key : `${key}=${value}`).join('\n')
  if (key === 'options.cwd') return draft.cwd ?? ''
  if (key === 'order') return draft.order === null || draft.order === undefined ? '' : String(draft.order)
  return String(draft[key] ?? '')
}

// 手势 -> 草稿补丁:编辑器内的编辑一律不写盘
function patchOf(field, input) {
  if (field === 'args') return { args: parseArguments(input) }
  if (field === 'options.env') return { envText: input }
  if (field === 'hidden') return { hidden: input === true }
  if (field === 'order') {
    const value = String(input).trim()
    return { order: value === '' ? null : Number(value) }
  }
  if (field === 'options.cwd') return { cwd: String(input) }
  return { [field]: String(input) }
}

// 目标字段:select 严格限选现存目标,任意手填直接被控件挡掉。
// 草稿里的 targetId 已不在现存集合时,它以禁用选项呈现——
// 值仍显示,但只有重选现存目标才能保存,合法性再由保存校验(target-not-found)兜底
function sdkInstanceEnvironmentOf(instance, state) {
  const targetId = instance?.targetId ?? ''
  if (targetId === '') return '本机'
  return targetSuggestionsOf(state).find(item => item.value === targetId)?.label ?? '环境已删除'
}

function sdkEnvironmentLabel(instance, state) {
  const type = state.sdkProfiles?.find(item => item.id === instance.type)?.name
  const suffix = [type, sdkInstanceEnvironmentOf(instance, state), instance?.binDir].filter(Boolean).join(' · ')
  return `${instance?.name ?? instance?.sdkId ?? ''}${suffix ? `（${suffix}）` : ''}`
}

function createEnvironmentField(h, hooks) {
  return function EnvironmentField({ draft, disabled, textProps, onEdit, fieldError }) {
    const [bulk, setBulk] = hooks.useState(false)
    const rows = draft.envLines ?? []
    const blank = { key: '' }
    const visible = rows.length ? rows : [blank]
    const { errors, bulkHint } = environmentOf(rows)
    const serverError = fieldError?.parameter === 'options.env' && !errors.size ? fieldError.text : null
    const summary = bulk && errors.size ? [...errors.values()].join('\n') : serverError
    const invalid = errors.size > 0 || serverError !== null
    const envInvalid = { 'aria-invalid': true, 'aria-describedby': 'rd-env-error' }
    const update = (index, patch) => onEdit({ envLines: visible.map((row, i) => {
      if (i !== index) return row
      const next = { ...row, ...patch }
      if (!next.key && !next.value) return blank
      return { key: next.key, value: next.value ?? '' }
    }) })
    const add = event => {
      const root = event.currentTarget.closest('.rd-editor__env')
      const last = visible.at(-1)
      const append = Boolean(last.key || last.value)
      if (append) onEdit({ envLines: [...visible, blank] })
      const index = append ? visible.length : visible.length - 1
      globalThis.queueMicrotask(() => root?.querySelector(`[data-env-key="${index}"]`)?.focus())
    }
    return h('div', { className: `rd-editor__field rd-editor__env${invalid ? ' rd-editor__field--invalid' : ''}`, role: 'group', 'aria-label': ENV_EDITOR_LABEL },
      h('div', { className: 'rd-editor__env-head' },
        h('span', { className: 'rd-editor__field-label' }, ENV_EDITOR_LABEL),
        h('button', { type: 'button', 'data-env-action': 'mode', className: 'rd-editor__env-mode',
          disabled: Boolean(bulkHint), title: bulkHint,
          onClick: () => setBulk(!bulk) }, bulk ? '逐项编辑' : '批量编辑')),
      bulk ? h('textarea', { className: 'rd-editor__textarea', rows: 3, 'data-field': 'options.env',
        ...(invalid && envInvalid), 'data-error-line': errors.keys().next().value,
        'aria-label': '批量编辑环境变量', value: textValueOf(draft, 'options.env'), ...textProps, spellCheck: false,
        placeholder: placeholderOf('options.env'), onChange: event => onEdit(patchOf('options.env', event.currentTarget.value)) })
        : h('div', { className: 'rd-editor__env-rows' },
          ...visible.map((row, index) => h('div', { key: index, className: 'rd-editor__env-row' },
            h('input', { className: 'rd-editor__input', 'data-env-key': index, 'aria-label': `变量名 ${index + 1}`, placeholder: '变量名',
              ...(errors.has(index) && { 'aria-invalid': true, 'aria-describedby': `rd-env-error-${index}` }),
              ...(serverError && index === 0 && envInvalid),
              value: row.key, ...textProps, spellCheck: false, autoComplete: 'off', onChange: event => update(index, { key: event.currentTarget.value }) }),
            h('span', { 'aria-hidden': true }, '='),
            h('input', { className: 'rd-editor__input', 'data-env-value': index, 'aria-label': `变量值 ${index + 1}`, placeholder: '值',
              value: row.value ?? '', ...textProps, spellCheck: false, autoComplete: 'off', onChange: event => update(index, { value: event.currentTarget.value }) }),
            h('button', { className: 'rd-icon-button', type: 'button', 'data-env-action': 'remove', disabled: disabled || !rows.length,
              title: '移除变量', 'aria-label': `移除变量 ${index + 1}`, onClick: () => onEdit({ envLines: rows.filter((_, i) => i !== index) }) }, hooks.toolIcon?.('remove') ?? '−'),
            errors.has(index) ? h('span', { id: `rd-env-error-${index}`, className: 'rd-editor__field-error', role: 'alert' }, errors.get(index)) : null)),
          h('button', { className: 'rd-editor__env-add', type: 'button', disabled, 'data-env-action': 'add', onClick: add }, hooks.toolIcon?.('add') ?? '+', '添加变量')),
      summary ? h('span', { id: envInvalid['aria-describedby'], className: 'rd-editor__field-error', role: 'alert' }, summary) : null,
      h('span', { className: 'rd-editor__field-help' }, bulk ? '每行一个 KEY=VALUE，只按第一个等号拆分。' : ENV_EDITOR_HELP))
  }
}

function createArgumentsInput(h, hooks) {
  return function ArgumentsInput({ value, onChange, ...props }) {
    // 保留输入中的尾随空格和未闭合引号，不在每次按键后重排文本。
    const [editing, setEditing] = hooks.useState(null)
    return h('input', { ...props, spellCheck: false,
      value: editing?.formatted === value ? editing.text : value,
      onChange: event => {
        const text = event.currentTarget.value
        setEditing({ text, formatted: formatArguments(parseArguments(text)) })
        onChange(event)
      },
      onBlur: () => setEditing(null),
    })
  }
}

const MAX_MAPPING_FILES = 128

function parseMappingPaths(text) {
  const paths = []
  for (const raw of String(text).split(/\r?\n/)) {
    const path = raw
    if (!path.trim()) continue
    if (path !== path.trim() || path.startsWith('/') || path.includes('\\') || path.includes(':') || path.split('/').includes('..')) {
      return { ok: false, detail: '只能填写相对文件路径，不能使用绝对路径或上级目录。' }
    }
    paths.push(path)
    if (paths.length > MAX_MAPPING_FILES) return { ok: false, detail: `最多填写 ${MAX_MAPPING_FILES} 个文件。` }
  }
  if (paths.length === 0) return { ok: false, detail: '请至少填写一个相对文件路径，每行一个。' }
  return { ok: true, paths }
}

function createProjectMappingPanel(h, hooks) {
  return function ProjectMappingPanel({ target, cwd = '', stepCwds, onChange, onRefreshCatalog }) {
    const useState = hooks.useState
    const { targetId, type, projectMapping } = target
    const paths = projectMapping?.paths ?? []
    const enabled = paths.length > 0
    const place = type === 'ssh' ? '主机' : '容器'
    const baseText = `没有配置方案时，默认使用${place}内已有文件${cwd ? `：${cwd}` : ''}。本地修改不会自动上传。`
    const [open, setOpen] = useState(false)
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState('')
    const [preview, setPreview] = useState(null)
    const [busy, setBusy] = useState(null)
    const [error, setError] = useState(null)
    if (typeof onChange !== 'function') {
      return h('span', { className: 'rd-editor__field-help', 'data-role': 'remote-source' }, baseText)
    }

    async function request(action, fields) {
      setBusy(action)
      setError(null)
      try {
        const result = await onChange({ targetId, cwd, action, ...(action !== 'disable' && stepCwds.length && { stepCwds }), ...fields })
        if (!result || result.ok !== true) {
          setError(result?.detail?.trim() || '操作没有成功，请重试。')
          return
        }
        if (action === 'preview') {
          setPreview({ paths: [...result.paths], bytes: result.bytes, destination: result.destination, revision: result.revision })
          return
        }
        setPreview(null)
        setEditing(false)
        setDraft('')
        try {
          await onRefreshCatalog?.()
        } catch {
          setError('清单已保存，但环境列表未能更新，请重新打开编辑器。')
        }
      } catch {
        setError('操作没有成功，请重试。')
      } finally {
        setBusy(null)
      }
    }

    function startEdit() {
      setOpen(true)
      setEditing(true)
      setDraft(paths.join('\n'))
      setPreview(null)
      setError(null)
    }

    const running = busy !== null
    return h('details', {
      className: 'rd-editor__section',
      'data-role': 'remote-source',
      'data-section': 'project-mapping',
      role: 'group',
      'aria-label': '环境级手动上传',
      open,
      onToggle: event => setOpen(event.currentTarget.open),
    }, [
      h('summary', { key: 'summary', className: 'rd-editor__section-title', 'data-role': 'project-mapping-toggle', 'aria-expanded': open },
        '环境级手动上传 · ', enabled ? `已启用 ${paths.length} 个文件` : projectMapping?.invalid ? '请重新确认' : `使用${place}已有文件`),
      h('span', { key: 'base', className: 'rd-editor__field-help' },
        enabled ? '已启用上传：使用独立副本。' : projectMapping?.invalid ? '上传已暂停，请重新确认文件或关闭上传。' : baseText),
      open ? h('div', { key: 'body', className: 'rd-editor__field' }, [
        h('span', { key: 'effect', className: 'rd-editor__field-help' },
          '配置方案优先。手动清单仅用于本工作区内使用该环境且没有单独方案的配置。每次启动仅上传一次到新副本，不覆盖已有项目。清单修改立即生效，不随草稿撤销。'),
        h('label', { key: 'label', className: 'rd-editor__field-label', htmlFor: 'rd-project-mapping-paths' }, '项目文件（相对路径，每行一个）'),
        h('textarea', {
          key: 'paths',
          id: 'rd-project-mapping-paths',
          className: 'rd-editor__textarea',
          'data-role': 'project-mapping-paths',
          rows: 4,
          value: editing ? draft : paths.join('\n'),
          disabled: running || !editing,
          spellCheck: false,
          onChange: event => {
            setDraft(event.currentTarget.value)
            setPreview(null)
            setError(null)
          },
        }),
        h('span', { key: 'limits', className: 'rd-editor__field-help' },
          `最多 ${MAX_MAPPING_FILES} 个文件，总大小不超过 8 MiB。`),
        editing ? h('div', { key: 'edit-actions', className: 'rd-editor__env-head' }, [
          h('button', { key: 'preview-action', type: 'button', className: 'rd-button', 'data-role': 'project-mapping-preview-action', disabled: running, onClick: () => {
            const parsed = parseMappingPaths(draft)
            setPreview(null)
            setError(parsed.ok ? null : parsed.detail)
            if (parsed.ok) void request('preview', { paths: parsed.paths })
          } }, '预览'),
          h('button', { key: 'cancel', type: 'button', className: 'rd-editor__env-mode', 'data-role': 'project-mapping-cancel', disabled: running, onClick: () => { setEditing(false); setDraft(''); setPreview(null); setError(null) } }, '取消'),
        ]) : h('div', { key: 'actions', className: 'rd-editor__env-head' }, [
          enabled
            ? h('button', { key: 'edit', type: 'button', className: 'rd-button', 'data-role': 'project-mapping-edit', disabled: running, onClick: startEdit }, '修改')
            : h('button', { key: 'enable', type: 'button', className: 'rd-button', 'data-role': 'project-mapping-enable', disabled: running, onClick: startEdit }, '启用上传'),
          enabled || projectMapping?.invalid
            ? h('button', { key: 'disable', type: 'button', className: 'rd-editor__env-mode', 'data-role': 'project-mapping-disable', disabled: running, onClick: () => void request('disable') }, '关闭上传')
            : null,
        ]),
        preview ? h('div', { key: 'preview', className: 'rd-editor__field', 'data-role': 'project-mapping-preview' }, [
          h('span', { key: 'summary', className: 'rd-editor__field-help' },
            `${preview.paths.length} 个文件，共 ${formatMappingBytes(preview.bytes)}，至${preview.destination}。`),
          h('button', { key: 'confirm', type: 'button', className: 'rd-button', 'data-role': 'project-mapping-confirm', disabled: running, onClick: () => {
            void request('confirm', { paths: preview.paths, revision: preview.revision })
          } }, '确认启用'),
        ]) : null,
        busy ? h('span', { key: 'busy', className: 'rd-editor__field-help', 'data-role': 'project-mapping-busy' }, '正在处理…') : null,
        error ? h('span', { key: 'error', className: 'rd-editor__field-error', role: 'alert', 'data-role': 'project-mapping-error' }, error) : null,
      ]) : null,
    ])
  }
}

const invalidProps = { 'aria-invalid': true, 'aria-describedby': 'rd-editor-field-error' }
const errorMessage = (h, text) => h('span', { key: 'field-error', id: invalidProps['aria-describedby'], className: 'rd-editor__field-error', role: 'alert' }, text)

const readinessFields = {
  log: { key: 'text', label: '日志关键字', hint: '宿主在运行日志中查找这段文字。' },
  tcp: { key: 'port', label: 'TCP 端口', hint: '宿主连接 127.0.0.1 上的端口，不直接探测容器或远程机器。' },
  http: { key: 'url', label: 'HTTP 地址', hint: '宿主只请求本机 http:// 地址，不支持凭据、查询参数或片段。' },
}

function readinessControls(h, { value, disabled, textProps, onEdit, fieldError }) {
  const kind = value?.kind ?? ''
  const spec = readinessFields[kind]
  const changeKind = event => {
    const next = event.currentTarget.value
    const readiness = next ? { kind: next, [readinessFields[next].key]: '' } : null
    if (readiness && value?.timeoutMs != null) readiness.timeoutMs = value.timeoutMs
    onEdit({ readiness })
  }
  const input = (key, label, attributes = {}) => {
    const path = `readiness.${key}`
    const invalid = fieldError?.parameter === path
    const common = { 'data-field': path, value: value?.[key] ?? '', ...(invalid && invalidProps) }
    const onChange = event => {
      const raw = event.currentTarget.value
      const next = { ...value, [key]: attributes.type === 'number' && raw !== '' ? Number(raw) : raw }
      if (key === 'timeoutMs' && raw === '') delete next.timeoutMs
      onEdit({ readiness: next })
    }
    return h('label', { key, className: `rd-editor__field${invalid ? ' rd-editor__field--invalid' : ''}` },
      h('span', { className: 'rd-editor__field-label' }, label),
      key === 'kind'
        ? h('select', { ...common, className: 'rd-editor__select', disabled, onChange: changeKind },
          h('option', { value: '' }, '不检测'),
          ...Object.entries(readinessFields).map(([id, item]) => h('option', { key: id, value: id }, item.label)))
        : h('input', { ...common, ...textProps, className: 'rd-editor__input', ...attributes, onChange }),
      invalid ? errorMessage(h, fieldError.text) : null)
  }
  const controls = [input('kind', '检测方式')]
  if (spec) controls.push(
    h('span', { key: 'hint', className: 'rd-editor__field-help' }, spec.hint),
    input(spec.key, spec.label, kind === 'tcp' ? { type: 'number', min: 1, max: 65535 } : {}),
    input('timeoutMs', '超时（毫秒）', { type: 'number', min: 1, max: MAX_READINESS_TIMEOUT_MS, placeholder: `默认 ${DEFAULT_READINESS_TIMEOUT_MS}` }),
  )
  return controls
}

function createFieldNode(h, ArgumentsInput) {
  return function Field({ draft, field, disabled, textProps, onEdit, fieldError, placeholder = null, suggestions = [] }) {
    const onChange = event => onEdit(patchOf(field, event.currentTarget.value))
    const label = FIELD_LABELS[field]
  if (field === 'hidden') {
    return h('label', { className: 'rd-editor__field rd-switch' }, [
      h('input', {
        key: 'control',
        type: 'checkbox',
        checked: draft.hidden === true,
        disabled,
        'data-field': field,
        onChange: (event) => onEdit(patchOf(field, event.currentTarget.checked)),
      }),
      h('span', { key: 'track', className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
      h('span', { key: 'field-label', className: 'rd-editor__field-label' }, label),
    ])
  }
  const value = textValueOf(draft, field)
  if (field === 'sdkId') {
    return null
  }
  // 数字字段用 number 输入;其余单行用 text
  const numeric = field === 'order'
  const control = field === 'targetId'
    ? targetControlOf(h, { field, value, disabled, onChange, placeholder, suggestions })
    : h(field === 'args' ? ArgumentsInput : 'input', {
          key: 'control',
          className: 'rd-editor__input',
          type: numeric ? 'number' : 'text',
          value,
          ...textProps,
          placeholder: placeholder ?? undefined,
          'data-field': field,
          onChange,
        })
  const children = [
    h('span', { key: 'field-label', className: 'rd-editor__field-label' }, label),
    control,
  ]
  // 字段级错误落在同一个字段上:标红并写明原因
  const invalid = fieldError !== null && fieldError.parameter === field
  if (invalid) children.push(h('span', { key: 'error', className: 'rd-editor__field-error' }, fieldError.text))
  return h('label', {
    className: invalid ? 'rd-editor__field rd-editor__field--invalid' : 'rd-editor__field',
  }, children)
  }
}

/**
 * 横幅:一次只画一条,文案与出口由 bannerOf 给。
 * 出口按动作名映射:重新加载 / 覆盖 / 另存为新配置 / 换一条草稿。
 * 没注入的回调一律把按钮置灰并写明原因,不让点击悄悄无事发生。
 */
function bannerNodeOf(h, { banner, busy, disabled, selectedId, onSave, onReload, onOverwrite, onReselect, onSwapReload }) {
  const severity = banner.kind === 'conflict' ? 'warn' : 'error'
  const children = [
    h('span', { key: 'text', className: 'rd-editor__banner-text', 'data-banner': 'text' }, banner.text),
  ]
  // 走 reload 出口时换成「先弹确认」:确认之前不触达 onReload。
  // 未注入 onReload 时没有确认可言,按未接线置灰
  const reload = typeof onReload === 'function' ? (onSwapReload ?? onReload) : onReload
  for (const action of banner.actions) {
    children.push(actionButtonOf(h, { action, busy, disabled, selectedId, onSave, onReload: reload, onOverwrite, onReselect }))
  }
  return h('div', {
    key: 'banner',
    className: `rd-editor__banner rd-editor__banner--${severity}`,
    'data-banner': banner.kind,
    role: 'alert',
  }, children)
}

function actionButtonOf(h, { action, busy, disabled, selectedId, onSave, onReload, onOverwrite, onReselect }) {
  const label = BANNER_ACTION_LABELS[action] ?? action
  const handler = {
    reload: () => onReload?.(),
    overwrite: () => onOverwrite?.(),
    // 另存为新配置走保存的第三种动作:与底栏那个入口调的是同一个 onSave
    'save-as': () => onSave(SAVE_ACTION.SAVE_AS),
    reselect: () => onReselect?.(),
  }[action] ?? (() => {})
  const wired = {
    reload: typeof onReload === 'function',
    overwrite: typeof onOverwrite === 'function',
    'save-as': typeof onSave === 'function',
    reselect: typeof onReselect === 'function',
  }[action] ?? false
  // 取消选中之后没有草稿可另存:按钮留着但不可点
  const blocked = action === 'save-as' && selectedId === null
  const waiting = busy === true || disabled === true
  return h('button', {
    key: `action-${action}`,
    type: 'button',
    className: `rd-button rd-editor__banner-action rd-editor__banner-action--${action}`,
    'data-action': action,
    disabled: wired === false || blocked || waiting,
    title: wired === false ? '这个动作还没有接通' : undefined,
    // 包一层:未注入时按 wired 分派,不让点击抛错
    onClick: () => {
      if (wired === true) handler()
    },
  }, label)
}

/**
 * 编辑器视图组件。手势全部回给调用方,组件自己不保存状态:
 *   onEdit(configId, patch)  改草稿
 *   onSelect(configId)       切草稿
 *   onSave(action, nextId)   保存；指定目标时成功后切换，否则关闭
 *   onCancel()               取消
 *   onDuplicate(configId)    复制
 *   onClose()                关闭遮罩
 *   onReload()               横幅「重新加载」:丢弃草稿、从磁盘重载(由 client.js 注入)
 *   onOverwrite()            横幅「覆盖」:以草稿为准覆盖保存(由 client.js 注入)
 *   onReselect()             横幅「换一条草稿」
 * 这几个横幅动作没注入时按钮置灰并写明原因:编辑器不因缺接线而崩,也不假装点了有效。
 * 「另存为新配置」只在保存失败的通知横幅上出现,底栏不再重复放一个入口。
 */
export function createEditorView(h, hooks = {}) {
  const ArgumentsInput = createArgumentsInput(h, hooks)
  const Field = createFieldNode(h, ArgumentsInput)
  const SdkFields = createSdkFields({ h, hooks, ArgumentsInput })
  const EnvironmentField = createEnvironmentField(h, hooks)
  const ProjectMappingPanel = createProjectMappingPanel(h, hooks)
  const ProjectPlan = createProjectPlan(h, hooks)
  const RunHooks = createRunHooks({ h, hooks, toolIcon: hooks.toolIcon })
  // 顶层不校验 hooks:裸装载(factory 没给真实 React)时不该在这里就炸
  return function EditorView({ state, busy, onEdit, onSelect, onReorder, onSave, onCancel, onDuplicate, onCreate, onDelete, onClose, onReload, onOverwrite, onReselect, onProjectMapping, onRefreshCatalog, scan, onScanOpen, onScanRescan, onScanClose, onScanToggle, onScanToggleAll, onScanGroupToggle, onScanFilter, onScanImport }) {
    const useState = hooks.useState
    if (typeof useState !== 'function') throw new Error('EditorView 需要注入 useState')
    const useEffect = hooks.useEffect
    const activeScan = scan ?? null
    const scanOpen = activeScan !== null
    const scanBusy = activeScan?.busy === true
    const importSuccessCount = Number.isInteger(state.importSuccess) && state.importSuccess > 0 ? state.importSuccess : 0
    const banner = bannerOf(state)
    const selectedId = state.selectedId
    const [reloadConfirm, setReloadConfirm] = useState(false)
    const [closeConfirm, setCloseConfirm] = useState(null)
    const [menuOpen, setMenuOpen] = useState(null)
    const [changeType, setChangeType] = useState(null)
    const [envHint, setEnvHint] = useState(null)
    const [deletion, setDeletion] = useState(null)
    const [leave, setLeave] = useState(null)
    const [configFilter, setConfigFilter] = useState('')
    const [scanGroupOptions, setScanGroupOptions] = useState({ ...DEFAULT_SCAN_GROUP_OPTIONS })
    const [scanCollapsed, setScanCollapsed] = useState([])
    const [scanFilterCollapsed, setScanFilterCollapsed] = useState([])
    const activeScanFilter = typeof activeScan?.filter === 'string' ? activeScan.filter : ''
    useEffect?.(() => {
      setScanFilterCollapsed(prev => Array.isArray(prev) && prev.length > 0 ? [] : prev)
    }, [activeScanFilter])
    useEffect?.(() => {
      if (scanOpen) return
      setScanCollapsed(prev => Array.isArray(prev) && prev.length > 0 ? [] : prev)
      setScanFilterCollapsed(prev => Array.isArray(prev) && prev.length > 0 ? [] : prev)
    }, [scanOpen])
    const dialog = hooks.useRef?.(null)
    useEffect?.(() => {
      const root = dialog?.current
      if (state.saveError?.kind === 'field') {
        const invalid = root?.querySelector('[aria-invalid="true"]') ?? root?.querySelector('.rd-editor__field--invalid input')
        invalid?.focus()
        if (invalid?.dataset.errorLine !== undefined) {
          const index = Number(invalid.dataset.errorLine)
          const lines = invalid.value.split('\n')
          const start = lines.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0)
          invalid.setSelectionRange(start, start + lines[index].length)
        }
        const message = invalid?.ownerDocument.getElementById(invalid.getAttribute('aria-describedby'))
        ;(message ?? root?.querySelector('.rd-editor__field-error[role="alert"]'))?.scrollIntoView?.({ block: 'nearest' })
        return
      }
      if (!state.saveError) return
      const pane = root?.querySelector('.rd-editor__right')
      if (pane) pane.scrollTop = 0
    }, [state.saveError])
    useEffect?.(() => { setChangeType(null); setEnvHint(null) }, [selectedId])
    const focusMore = () => dialog?.current?.querySelector(menuOpen === 'detail' ? '[data-role="editor-more"]' : '[data-role="editor-list-more"]')?.focus()
    const focusSelected = () => {
      const root = dialog?.current
      const row = root?.querySelector('.rd-editor__row--selected .rd-editor__row-label')
      const target = row?.getClientRects().length ? row : root?.querySelector('.rd-editor__switch') ?? root?.querySelector('[data-role="editor-list-more"]')
      target?.focus()
    }
    const restoreListFocus = hooks.useRef?.(false)
    const leaveTrigger = hooks.useRef?.(null)
    const requestClose = (event, exit = onClose) => {
      if (busy || closeConfirm) return
      if (!state.dirty) return exit?.()
      setMenuOpen(null)
      setReloadConfirm(false)
      if (leaveTrigger) leaveTrigger.current = event?.currentTarget ?? dialog?.current?.ownerDocument.activeElement
      setCloseConfirm({ exit })
    }
    const dismissDelete = () => {
      if (restoreListFocus) restoreListFocus.current = true
      setDeletion(null)
    }
    useEffect?.(() => {
      const root = dialog?.current
      if (!root) return undefined
      const origin = root.ownerDocument.activeElement
      const initial = root.querySelector('[data-field="command"]:enabled, .rd-editor__field :enabled')
      ;(initial ?? root).focus({ preventScroll: true })
      return () => { if (origin?.isConnected) origin.focus?.({ preventScroll: true }) }
    }, [])
    useEffect?.(() => {
      const root = dialog?.current
      if (closeConfirm) {
        root?.querySelector('.rd-editor-close-cancel')?.focus()
        return
      }
      if (leave) {
        root?.querySelector('[data-role="editor-leave-cancel"]')?.focus()
        return
      }
      if (leaveTrigger?.current && !busy) {
        const trigger = leaveTrigger.current
        leaveTrigger.current = null
        if (!root?.querySelector('[aria-invalid="true"]:focus, .rd-editor__field--invalid :focus')) {
          if (trigger.isConnected) trigger.focus()
          else focusSelected()
        }
      }
      if (!deletion && restoreListFocus?.current) {
        restoreListFocus.current = false
        focusSelected()
      }
      if (menuOpen) root?.querySelector('.rd-editor__more-menu button:enabled')?.focus({ preventScroll: true })
      if (deletion) root?.querySelector('[data-role="editor-delete-cancel"]')?.focus()
      if (reloadConfirm) root?.querySelector('.rd-editor-reload-cancel')?.focus()
    }, [menuOpen, closeConfirm, reloadConfirm, deletion, leave, busy])
    useEffect?.(() => {
      if (selectedId === NEW_DRAFT_KEY) dialog?.current?.querySelector('[data-field="command"]')?.focus()
    }, [selectedId])
    const scanManual = hooks.useRef?.(false)
    useEffect?.(() => {
      if (!scanOpen) return undefined
      const panel = dialog?.current?.querySelector('.rd-editor__scan')
      if (panel && !panel.contains(panel.ownerDocument.activeElement)) panel.focus({ preventScroll: true })
      return () => {
        const manual = scanManual?.current
        if (scanManual) scanManual.current = false
        dialog?.current?.querySelector(manual ? '[data-field="command"]' : '[data-editor-action="scan"]')?.focus({ preventScroll: !manual })
      }
    }, [scanOpen])
    useEffect?.(() => {
      if (importSuccessCount <= 0 || banner !== null || state.dirty === true) return undefined
      const node = dialog?.current?.querySelector('[data-banner="import-success"]')
      if (node && !node.contains(node.ownerDocument.activeElement)) node.focus({ preventScroll: true })
      return undefined
    }, [importSuccessCount, banner])
    // Esc 归编辑器:有未保存改动先弹确认,没有就直接关(r24 L14)
    useEffect?.(() => {
      const doc = globalThis.document
      if (!doc?.addEventListener) return undefined
      const onKey = (event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
        const root = scanOpen ? dialog?.current?.querySelector('.rd-editor__scan') : deletion || leave || closeConfirm ? dialog?.current?.querySelector('[role="alertdialog"]') : dialog?.current
        if (event.key === 'Tab' && root) {
          const tabbable = [...root.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled, summary')]
            .filter(node => node.getClientRects().length && !node.closest('[hidden]'))
          const first = tabbable[0] ?? root
          const last = tabbable.at(-1) ?? root
          if (!root.contains(doc.activeElement) || doc.activeElement === (event.shiftKey ? first : last) || doc.activeElement === root) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
          }
          return
        }
        if (event.key !== 'Escape') return
        if (leave || closeConfirm) {
          event.preventDefault()
          event.stopPropagation()
          setLeave(null)
          setCloseConfirm(null)
          return
        }
        if (event.target?.getAttribute?.('data-role') === 'editor-config-filter') {
          event.preventDefault()
          event.stopPropagation()
          if (configFilter !== '') setConfigFilter('')
          else event.target.blur?.()
          return
        }
        if (scanOpen) {
          event.preventDefault()
          event.stopPropagation()
          const active = doc.activeElement
          if (active?.matches?.('[data-role="scan-filter"]') && typeof active.value === 'string' && active.value !== '') {
            onScanFilter?.('')
            return
          }
          if (!scanBusy) onScanClose?.()
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (deletion) { if (!busy) dismissDelete(); return }
        if (changeType && changeType.id === selectedId) { setChangeType(null); return }
        if (menuOpen) { setMenuOpen(null); focusMore(); return }
        if (reloadConfirm) {
          setReloadConfirm(false)
          root?.querySelector('.rd-editor-close')?.focus()
          return
        }
        requestClose()
      }
      doc.addEventListener('keydown', onKey, true)
      return () => doc.removeEventListener('keydown', onKey, true)
    }, [state.dirty, onClose, menuOpen, closeConfirm, reloadConfirm, busy, deletion, leave, changeType, selectedId, configFilter, scanOpen, scanBusy, onScanClose, onScanFilter])
    const draft = selectedId === null ? undefined : state.drafts.get(selectedId)
    const disabled = busy === true || state.readOnly === true
    // 写入结果未知时不再写盘，但要能用键盘选取草稿。
    const recovering = state.readOnly && ['duplicate', 'inconsistent'].includes(state.saveError?.kind)
    const textProps = recovering ? { readOnly: true } : { disabled }
    const readOnlyHint = state.saveError?.kind === 'inconsistent' ? '请核对任务与配置并重新加载'
      : recovering ? '请重新打开编辑器核对复制结果' : '.vscode 目录不可写'
    const rows = [...state.drafts.entries()].map(([id, value]) => {
      const row = rowOf(value)
      return { id, row: { ...row, label: row.label?.trim() || value.command?.trim() || (value.configId == null ? '新建配置' : '未命名配置') } }
    })
    const configSearch = createListSearch(configFilter)
    const visibleRows = configSearch.active
      ? rows.filter(({ id, row }) => configSearch.matches(`${row.label}\n${configSearchTextOf(state.drafts.get(id))}`))
      : rows
    const applyEditTo = (patch) => { setChangeType(null); onEdit(selectedId, patch) }
    const profiles = state.sdkProfiles ?? []
    const sdks = (state.sdks ?? []).filter(item => typeof item?.sdkId === 'string' && item.sdkId !== '')
    const profile = profileForValues(profiles.find(item => item.id === draft?.sdkProfileId), draft?.sdkValues)
    const sdkInstance = sdks.find(item => item.sdkId === draft?.sdkId)
    const updateTemplate = (definition, sdkValues) => {
      const result = resolveSdkCommand(definition, 'run', sdkValues)
      applyEditTo({ sdkProfileId: definition.id, sdkValues, command: result.ok ? result.command : '', args: result.ok ? result.args : [] })
    }
    const requestChange = (name, patch) => {
      if (Object.keys(draft?.sdkValues ?? {}).length || draft?.command?.trim() || draft?.args?.length) {
        setChangeType({ id: selectedId, name, patch })
      } else applyEditTo(patch)
    }
    const changeProfile = id => {
      const next = profiles.find(item => item.id === id)
      const clean = { sdkId: sdkInstance ? null : draft.sdkId ?? null, targetId: sdkInstance ? sdkInstance.targetId ?? null : draft.targetId, sdkProfileId: next?.id ?? null, sdkValues: {} }
      const run = next && resolveSdkCommand(next, 'run', {})
      requestChange(next?.name ?? '通用命令', { ...clean, command: run?.ok ? run.command : '', args: run?.ok ? run.args : [] })
    }
    // 选择运行环境不改变配置类型或命令。
    const selectSdkInstance = (sdkId) => {
      if (sdkId.startsWith('__system:') || !sdkId) {
        applyEditTo({ sdkId: null, targetId: sdkId.slice('__system:'.length) || null })
        return
      }
      const instance = sdks.find(item => item.sdkId === sdkId)
      if (instance === undefined) return
      applyEditTo({ sdkId, targetId: instance.targetId ?? null })
    }
    const target = state.targets?.find(item => item.targetId === (sdkInstance ? sdkInstance.targetId : draft?.targetId))

    // 分区:标题与字段同在一层,全部带由分区与字段拼出的唯一 key
    const fieldError = fieldErrorOf(state.saveError)
    // 目标字段的文案与建议随编辑器状态走:损坏时建议为空,占位/已删目标给重选文案
    const sectionNodes = SECTION_TITLES.map(([section, title]) => {
      const folded = section !== 'task'
      const children = folded ? [h('summary', { key: `section-title-${section}`, className: 'rd-editor__section-title' }, title)] : []
      const fields = section === 'task' ? ['label', 'sdkId', 'command', 'args', 'options.cwd', 'options.env']
        : FIELDS_OF_SECTION[section]
      for (const field of fields) {
        if (field === 'readiness') {
          children.push(...readinessControls(h, { value: draft?.readiness, disabled, textProps, fieldError, onEdit: applyEditTo }))
          continue
        }
        if (field === 'sdkId') {
          const runtimeError = ['targetId', 'sdkId'].includes(fieldError?.parameter)
          const profileError = fieldError?.parameter === 'sdkProfileId'
          const systemTargets = targetSuggestionsOf(state)
          const sdkKnown = sdkInstance && (!sdkInstance.targetId || systemTargets.some(item => item.value === sdkInstance.targetId))
          if (profiles.length || draft?.sdkProfileId || profileError) {
            children.push(h('label', { key: 'profile', className: 'rd-editor__field' },
              h('span', { className: 'rd-editor__field-label' }, '配置类型'),
              h('select', { className: 'rd-editor__select', 'data-field': 'sdkProfileId', disabled, value: draft?.sdkProfileId ?? '',
                ...(profileError && invalidProps),
                onChange: event => changeProfile(event.currentTarget.value) },
              h('option', { value: '' }, '通用命令'),
              draft?.sdkProfileId && !profile ? h('option', { disabled: true, value: draft.sdkProfileId }, `类型不可用：${draft.sdkProfileId}`) : null,
              ...profiles.map(item => h('option', { key: item.id, value: item.id }, item.name))),
              profileError ? errorMessage(h, fieldError.text) : null))
          }
          if (changeType && changeType.id === selectedId) children.push(h('div', { key: 'confirm-type', className: 'rd-field-row', role: 'alert' },
            h('span', null, `切换为「${changeType.name}」会清空原命令、参数和类型字段。`),
            h('button', { type: 'button', className: 'rd-button', 'data-role': 'type-cancel', onClick: () => setChangeType(null) }, '保留原配置'),
            h('button', { type: 'button', className: 'rd-button', 'data-role': 'type-confirm', disabled, onClick: () => { applyEditTo(changeType.patch); setChangeType(null) } }, '切换类型')))
          children.push(h('div', { key: 'instance', className: 'rd-editor__field' },
            h('div', { className: 'rd-editor__env-head' },
              h('label', { className: 'rd-editor__field-label', htmlFor: 'rd-editor-runtime' }, '运行于'),
              h('button', { type: 'button', className: 'rd-editor__env-mode',
                'data-role': 'manage-environments', onClick: () => setEnvHint({ selectedId }) }, '如何管理环境和 SDK')),
            // 两级:一级是运行环境(本机/各目标机器),二级是该环境下的 SDK;也可只选环境用它默认的工具链
            h('select', { id: 'rd-editor-runtime', className: 'rd-editor__select', 'data-field': 'sdkId', disabled: disabled || state.settingsCorrupted,
              ...(runtimeError && invalidProps),
              value: draft?.sdkId ? draft.sdkId : draft?.targetId ? `__system:${draft.targetId}` : '',
              onChange: event => selectSdkInstance(event.currentTarget.value) },
            state.settingsCorrupted ? null : h('optgroup', { key: 'env-local', label: '本机' }, [
              h('option', { key: 'local-default', value: '' }, '本机默认环境'),
              ...sdks.filter(item => !item.targetId).map(item => h('option', { key: item.sdkId, value: item.sdkId }, sdkEnvironmentLabel(item, state))),
            ]),
            // 原生下拉收起后不显示分组名，选项自身也要能辨认目标。
            ...systemTargets.map(item => h('optgroup', { key: `env:${item.value}`, label: item.label }, [
              h('option', { key: `__system:${item.value}`, value: `__system:${item.value}` }, `${item.label} · 默认工具链`),
              ...sdks.filter(sdk => sdk.targetId === item.value).map(sdk => h('option', { key: sdk.sdkId, value: sdk.sdkId }, sdkEnvironmentLabel(sdk, state))),
            ])),
            draft?.sdkId && !sdkKnown ? h('option', { key: '__stale', disabled: true, value: draft.sdkId }, `实例不可用：${draft.sdkId}（保留待修复）`) : null,
            draft?.targetId && !draft?.sdkId && !systemTargets.some(item => item.value === draft.targetId)
              ? h('option', { key: '__stale-target', value: `__system:${draft.targetId}`, disabled: true }, '目标已不可用，请重选') : null),
            runtimeError ? errorMessage(h, fieldError.text) : null,
            envHint !== null && envHint.selectedId === selectedId ? h('span', { key: 'env-hint', className: 'rd-editor__field-help', 'data-role': 'manage-environments-hint', role: 'status' }, ENV_MANAGE_HINT) : null))
          if (draft && typeof onProjectMapping === 'function') {
            const unavailable = state.settingsCorrupted || (draft.sdkId ? !sdkKnown : draft.targetId && !target)
            const blocked = !draft.configId || state.dirty || state.draftDirty ? '请先保存当前运行配置。'
              : unavailable ? '请重新选择可用的运行环境和 SDK。'
              : disabled ? '当前配置不可编辑。' : null
            children.push(h(ProjectPlan, {
              key: JSON.stringify([state.workspace?.id, selectedId, target?.targetId, state.revision, blocked]),
              config: draft, target, blocked, onChange: onProjectMapping,
            }))
          }
          if (target?.type === 'ssh' || target?.type === 'docker-remote') {
            const stepCwds = (draft?.hooks ?? []).map(step => step.cwd).filter(Boolean)
            children.push(h(ProjectMappingPanel, { key: `project:${selectedId}:${target.targetId}`, target, cwd: draft?.cwd ?? '', stepCwds, onChange: onProjectMapping, onRefreshCatalog }))
          }
          if (draft?.sdkId && !sdkKnown) {
            children.push(h('span', { key: 'sdk-instance-error', className: 'rd-editor__field-error' },
              `实例不可用：${draft.sdkId}，请重新选择或解除绑定`))
          } else if (draft?.sdkId && sdkInstance && sdkInstance.type && draft.sdkProfileId && sdkInstance.type !== draft.sdkProfileId) {
            children.push(h('span', { key: 'sdk-instance-warning', className: 'rd-editor__field-help' },
              `实例类型 ${sdkInstance.type} 与模板 ${draft.sdkProfileId} 不一致`))
          }
          if (profile) {
            const resolved = resolveSdkCommand(profile, 'run', draft.sdkValues)
            if (isSyncProfile(profile)) {
              const error = syncTargetError(profile, target)
              children.push(h('span', { key: 'sync-help', className: error ? 'rd-editor__field-error' : 'rd-editor__field-help' },
                error ?? '在本机使用系统 SSH 同步，不读取看板密码。保存后可在远程配置的「启动前」引用。请核对源目录和排除项，不自动应用 Git 忽略规则。'))
            }
            children.push(h(SdkFields, { key: `sdk:${selectedId}:${profile.id}`, profile, values: draft.sdkValues, disabled, textProps,
              onChange: values => updateTemplate(profile, values) }))
            if (!resolved.ok) children.push(h('span', { key: 'sdk-error', className: 'rd-editor__field-error' },
              `${profile.fields?.find(item => item.id === resolved.field)?.name ?? resolved.field}：${resolved.reason}`))
          }
        }
        if (draft?.sdkProfileId && (field === 'command' || field === 'args')) continue
        if (field === 'sdkId') continue
        if (field === 'options.env') {
          children.push(h(EnvironmentField, { key: `env:${selectedId}`, draft: draft ?? {}, disabled, textProps, fieldError, onEdit: applyEditTo }))
          continue
        }
        if (field === 'hooks') {
          children.push(h('span', { key: 'hooks-help', className: 'rd-editor__field-help' }, HOOKS_HELP))
          if (fieldError?.parameter === 'hooks') children.push(h('span', { key: 'hooks-error', className: 'rd-editor__field-error', role: 'alert' }, fieldError.text))
          children.push(h(RunHooks, {
            key: `hooks:${selectedId}`,
            draft: draft ?? {},
            configs: [...state.drafts.values()].map(item => ({
              configId: item.configId,
              label: item.label,
              name: item.label,
              targetId: item.targetId,
            })),
            profile,
            disabled,
            textProps,
            onEdit: applyEditTo,
          }))
          continue
        }
        children.push(h(Field, {
          key: `field-${section}:${field}`,
          draft: draft ?? {},
          field,
          disabled,
          textProps,
          fieldError,
          placeholder: field === 'options.cwd' && target && target.type !== 'local' ? `${target.name ?? target.type} 内的目录，如 /app`
              : placeholderOf(field, state),
          suggestions: [],
          onEdit: applyEditTo,
        }))
      }
      const invalid = fieldError != null && fields.some(key => fieldError.parameter === key || fieldError.parameter?.startsWith(`${key}.`))
      return h(folded ? 'details' : 'div', { key: `section-${section}`, className: 'rd-editor__section', 'data-section': section, ...(folded && invalid && { open: true }) }, children)
    })

    const icon = name => hooks.toolIcon?.(name)
    const persisted = draft?.configId != null
    const selectedLabel = rows.find(item => item.id === selectedId)?.row.label ?? ''
    const saveAction = state.mode === 'create' ? SAVE_ACTION.CREATE : SAVE_ACTION.UPDATE
    const switchTo = id => {
      if (id === NEW_DRAFT_KEY) onCreate?.()
      else onSelect(id)
    }
    const requestSwitch = (id, trigger) => {
      if (busy || leave) return false
      if (id === selectedId && id !== NEW_DRAFT_KEY) return true
      setReloadConfirm(false)
      if (state.draftDirty) {
        setMenuOpen(null)
        if (leaveTrigger) leaveTrigger.current = trigger ?? dialog?.current?.querySelector('[data-editor-action="new"]')
        setLeave({ id, label: id === NEW_DRAFT_KEY ? '新建配置' : rows.find(item => item.id === id)?.row.label })
        return false
      }
      switchTo(id)
      return true
    }
    const create = () => requestSwitch(NEW_DRAFT_KEY)
    const remove = () => setDeletion({ id: selectedId, name: state.configs?.find(item => item.configId === selectedId)?.label || selectedLabel, persisted })
    const copy = () => onDuplicate(selectedId)
    const scanReason = scanDisabledReason({ dirty: state.dirty === true, readOnly: state.readOnly === true, busy: busy === true, scanBusy })
    const listActions = [
      { id: 'new', label: '新建配置', glyph: 'add', run: create },
      { id: 'delete', label: persisted ? '删除配置' : '丢弃草稿', glyph: 'remove', blocked: !draft, run: remove },
      { id: 'copy', label: '复制配置', glyph: 'copy', blocked: !persisted, run: copy },
      { id: 'scan', label: '自动识别项目', glyph: 'search', blocked: scanReason !== null, hint: scanReason ?? '自动识别项目', run: () => onScanOpen?.() },
    ]
    const menu = (side, actions) => menuOpen !== side ? null : h('div', {
      key: 'menu', className: 'rd-editor__more-menu', role: 'menu', 'aria-label': side === 'list' ? '运行配置选项' : '配置操作',
      onKeyDown: event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const options = [...event.currentTarget.querySelectorAll('button:enabled')]
        const step = event.key === 'ArrowDown' ? 1 : -1
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (options.indexOf(event.target) + options.length + step) % options.length
        options[index]?.focus()
      },
      onBlur: event => {
        if (!event.currentTarget.contains(event.relatedTarget) && !event.relatedTarget?.closest?.('.rd-editor__more')) setMenuOpen(null)
      },
    }, actions.map(action => h('button', {
      key: action.id, type: 'button', role: 'menuitem', 'data-action': action.id,
      disabled: disabled || action.blocked, title: action.hint,
      onClick: () => { setMenuOpen(null); focusMore(); action.run() },
    }, action.glyph ? icon(action.glyph) : null, action.label)))
    const more = (side, label) => h('button', {
      key: 'more', type: 'button', className: 'rd-icon-button rd-editor__more',
      'data-role': side === 'list' ? 'editor-list-more' : 'editor-more',
      'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': menuOpen === side,
      title: label, disabled, onClick: () => setMenuOpen(menuOpen === side ? null : side),
    }, icon('more') ?? '⋯')
    const leftChildren = [
      h('div', { key: 'head', className: 'rd-editor__head' }, [
        rows.length > 1 ? h('select', {
          key: 'switch', className: 'rd-editor__switch', value: selectedId ?? '', 'aria-label': '切换配置', disabled: busy,
          onChange: event => {
            setConfigFilter('')
            requestSwitch(event.currentTarget.value, event.currentTarget)
          },
        }, rows.map(({ id, row }) => h('option', { key: id, value: id }, row.label || '未命名配置'))) : null,
        h('span', { key: 'title', className: 'rd-editor__title', title: state.workspace?.path ?? '' }, '运行配置'),
        ...listActions.map(action => h('button', {
          key: action.id, className: 'rd-icon-button', type: 'button', 'data-editor-action': action.id,
          title: action.hint ?? (state.readOnly ? readOnlyHint : action.label), 'aria-label': action.label, disabled: disabled || action.blocked,
          onClick: action.run,
        }, icon(action.glyph))),
        more('list', '更多选项'),
        menu('list', [listActions[0], listActions[2], {
          id: 'visibility', label: draft?.hidden ? '取消隐藏' : '在看板中隐藏', glyph: draft?.hidden ? 'visible' : 'hidden', blocked: !draft,
          hint: '保存配置后生效', run: () => applyEditTo({ hidden: !draft.hidden }),
        }, { ...listActions[1], glyph: 'trash' }, listActions[3]]),
      ]),
    ]
    if (rows.length > 1) {
      leftChildren.push(h('div', {
        key: 'config-search',
        className: 'rd-editor__config-search',
        'data-role': 'editor-config-search',
        role: 'search',
      }, [
        h('input', {
          key: 'input',
          type: 'search',
          className: 'rd-editor__input rd-editor__config-search-input',
          value: configFilter,
          placeholder: '搜索配置名称、命令或目录',
          'aria-label': '搜索运行配置',
          'data-role': 'editor-config-filter',
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => setConfigFilter(event.currentTarget.value),
        }),
        configFilter === ''
          ? null
          : h('button', {
            key: 'clear',
            type: 'button',
            className: 'rd-editor__config-search-clear',
            'data-role': 'editor-config-filter-clear',
            title: '清除搜索',
            'aria-label': '清除搜索',
            onClick: () => setConfigFilter(''),
          }, icon('close')),
      ]))
    }
    if (state.configs.length === 0) {
      leftChildren.push(h('div', { key: 'scan-entry', className: 'rd-editor__scan-entry' }, [
        h('button', {
          key: 'button', type: 'button', className: 'rd-button rd-editor__scan-entry-button',
          'data-role': 'editor-scan-entry',
          disabled: disabled || scanReason !== null,
          title: scanReason ?? '自动识别项目',
          onClick: () => onScanOpen?.(),
        }, icon('search'), '自动识别项目'),
        scanReason !== null ? h('span', {
          key: 'reason', className: 'rd-editor__scan-entry-reason', 'data-role': 'editor-scan-entry-reason',
        }, scanReason) : null,
      ]))
    }
    if (configSearch.active && visibleRows.length === 0) {
      leftChildren.push(h('div', {
        key: 'config-search-empty',
        className: 'rd-editor__config-search-empty',
        'data-role': 'editor-config-search-empty',
      }, [
        h('div', { key: 'text' }, '没有匹配的运行配置'),
        h('button', {
          key: 'clear',
          type: 'button',
          className: 'rd-button',
          'data-role': 'editor-config-filter-reset',
          onClick: () => setConfigFilter(''),
        }, '清除搜索'),
      ]))
    }
    for (const { id, row } of visibleRows) {
      leftChildren.push(h(
        'div',
        {
          key: `row-${id}`,
          role: 'listitem',
          draggable: configSearch.active === false && !disabled && state.drafts.get(id).configId != null,
          onContextMenu: event => {
            event.preventDefault()
            if (disabled) return
            if (selectedId !== id && !requestSwitch(id, event.currentTarget.querySelector('button'))) return
            setMenuOpen('list')
          },
          onDragStart: event => {
            if (configSearch.active) {
              event.preventDefault()
              return
            }
            event.dataTransfer.setData('application/x-rd-editor-row', id)
          },
          onDragOver: event => {
            if (!configSearch.active && !disabled && state.drafts.get(id).configId != null) event.preventDefault()
          },
          onDrop: event => {
            event.preventDefault()
            if (disabled || configSearch.active) return
            const source = event.dataTransfer.getData('application/x-rd-editor-row')
            const rect = event.currentTarget.getBoundingClientRect()
            onReorder?.(source, id, event.clientY >= rect.top + rect.height / 2)
          },
          className: ['rd-editor__row', id === selectedId && 'rd-editor__row--selected', row.hidden && 'rd-editor__row--hidden'].filter(Boolean).join(' '),
        },
        h('span', { key: 'handle', className: 'rd-editor__drag-handle', 'aria-hidden': 'true', title: '拖动排序' }),
        h('button', {
          key: 'label', type: 'button', className: 'rd-editor__row-label',
          'aria-pressed': id === selectedId ? 'true' : 'false', title: row.hidden ? `${row.label}（已隐藏）` : row.label,
          disabled: busy,
          onClick: event => { if (selectedId !== id) requestSwitch(id, event.currentTarget) },
        }, row.label),
        row.hidden ? h('span', { className: 'rd-editor__hidden', title: '已隐藏' }, icon('hidden')) : null,
      ))
    }

    const rightChildren = []
    if (state.cleanupNotice) rightChildren.push(h('div', {
      key: 'cleanup', className: 'rd-editor__banner', role: 'alert',
    }, state.cleanupNotice))
    // 保存结果与外部修改都落在这一条横幅上:一次只有一条,文案与出口由 bannerOf 给
    if (banner !== null) {
      // 重新加载要二次确认:第一次点击只弹确认,确认之后才调 onReload
      rightChildren.push(bannerNodeOf(h, {
        banner,
        busy,
        disabled: disabled && banner.kind !== 'inconsistent',
        selectedId,
        onSave,
        onReload,
        onOverwrite,
        onReselect,
        onSwapReload: () => setReloadConfirm(true),
      }))
    }
    if (importSuccessCount > 0 && banner === null && state.dirty !== true) {
      rightChildren.push(importSuccessNode(h, {
        count: importSuccessCount,
        busy,
        onDone: requestClose,
      }))
    }
    if (reloadConfirm === true) {
      rightChildren.push(reloadConfirmNode(h, {
        onConfirm: () => {
          setReloadConfirm(false)
          onReload?.()
        },
        onCancel: () => setReloadConfirm(false),
      }))
    }
    if (draft === undefined) {
      rightChildren.push(h('div', { key: 'empty', className: 'rd-empty' }, NO_SELECTION_TEXT))
    } else {
      rightChildren.unshift(h('div', { key: 'detail-head', className: 'rd-editor__detail-head' }, [
        h('span', { key: 'title', className: 'rd-editor__detail-title' }, draft.label?.trim() || (state.mode === 'create' ? '新建配置' : '编辑配置')),
        more('detail', '更多操作'),
        h('button', {
          key: 'close',
          type: 'button',
          className: 'rd-icon-button rd-editor-close',
          'aria-label': '关闭编辑器',
          disabled: busy === true,
          onClick: requestClose,
        }, icon('close') ?? '×'),
        menu('detail', [
          { id: 'save', label: '保存', glyph: 'save', run: () => onSave(saveAction) },
          ...(persisted ? [listActions[2]] : []),
        ]),
      ]))
      if (draft.sdkProfileId && state.configs.find(item => item.configId === selectedId)?.templateOverride) {
        rightChildren.push(h('div', { key: 'template-override', className: 'rd-editor__banner', role: 'status' }, TEMPLATE_OVERRIDE_TEXT))
      }
      if (fieldError) {
        const parameter = fieldError.parameter
        const visible = ['sdkId', 'targetId', 'sdkProfileId', 'hooks', 'label', 'options.cwd', 'options.env', 'group', 'order']
        if (!draft.sdkProfileId) visible.push('command', 'args')
        const spec = readinessFields[draft.readiness?.kind]
        visible.push('readiness.kind')
        if (spec) visible.push(`readiness.${spec.key}`, 'readiness.timeoutMs')
        if (!visible.includes(parameter)) {
          const label = profile?.fields?.find(item => `sdkValues.${item.id}` === parameter)?.name ?? parameter
          rightChildren.push(errorMessage(h, label ? `${label}：${fieldError.text}` : fieldError.text))
        }
      }
      rightChildren.push(...sectionNodes)
    }
    rightChildren.push(h('div', { key: 'foot', className: 'rd-editor__foot', hidden: Boolean(closeConfirm) }, [
      h('button', {
        key: 'save',
        type: 'button',
        className: 'rd-button rd-button-primary rd-editor-save',
        disabled: disabled || draft === undefined,
        onClick: () => onSave(saveAction),
      }, busy === true ? '保存中' : '保存'),
      h('button', {
        key: 'cancel',
        type: 'button',
        className: 'rd-button rd-editor-cancel',
        disabled: busy === true,
        onClick: event => requestClose(event, onCancel),
      }, '取消'),
      state.mode === 'create' ? null : h('button', {
        key: 'duplicate',
        type: 'button',
        className: 'rd-button rd-editor-duplicate',
        disabled: disabled || selectedId === null,
        onClick: () => onDuplicate(selectedId),
      }, '复制'),
    ]))

    const scanFilterActive = activeScanFilter.trim() !== ''
    const activeScanGroupOptions = {
      [SCAN_GROUP_DIMENSION_LANGUAGE]: scanGroupOptions?.[SCAN_GROUP_DIMENSION_LANGUAGE] !== false,
      [SCAN_GROUP_DIMENSION_FOLDER]: scanGroupOptions?.[SCAN_GROUP_DIMENSION_FOLDER] !== false,
    }
    const activeCollapsedKeys = scanFilterActive
      ? (Array.isArray(scanFilterCollapsed) ? scanFilterCollapsed : [])
      : (Array.isArray(scanCollapsed) ? scanCollapsed : [])
    const changeScanGroupOption = (dimension, enabled) => {
      if (!SCAN_GROUP_DIMENSIONS.includes(dimension)) return
      const value = enabled === true
      setScanGroupOptions(prev => {
        const current = prev ?? {}
        if (current[dimension] === value) return prev
        return { ...current, [dimension]: value }
      })
    }
    const toggleScanGroup = key => {
      if (typeof key !== 'string' || key === '' || activeScan === null) return
      if (scanFilterActive) {
        setScanFilterCollapsed(prev => {
          const current = Array.isArray(prev) ? prev : []
          return current.includes(key) ? current.filter(item => item !== key) : [...current, key]
        })
        return
      }
      setScanCollapsed(prev => {
        const current = Array.isArray(prev) ? prev : []
        return current.includes(key) ? current.filter(item => item !== key) : [...current, key]
      })
    }

    const scanNode = activeScan
      ? scanPanelNode(h, {
        scan: activeScan,
        groupOptions: activeScanGroupOptions,
        collapsedKeys: activeCollapsedKeys,
        onManual: () => {
          if (scanManual) scanManual.current = true
          onScanClose?.()
          create()
        },
        onRescan: onScanRescan,
        onClose: onScanClose,
        onToggle: onScanToggle,
        onToggleAll: onScanToggleAll,
        onFilter: onScanFilter,
        onImport: onScanImport,
        onToggleGroup: toggleScanGroup,
        onGroupOption: changeScanGroupOption,
        onSelectGroup: onScanGroupToggle,
      })
      : null
    const inert = deletion || leave || closeConfirm || scanNode ? true : undefined
    return h('div', { key: 'dialog', ref: dialog, tabIndex: -1, className: 'rd-editor', role: 'dialog', 'aria-modal': true, 'aria-label': '配置编辑器' }, [
      h('div', { key: 'left', inert, className: 'rd-editor__left' }, leftChildren),
      h('div', { key: 'right', inert, className: 'rd-editor__right' }, rightChildren),
      closeConfirm ? closeConfirmNode(h, { onConfirm: closeConfirm.exit, onCancel: () => setCloseConfirm(null) }) : null,
      leave ? h('div', { key: 'leave', className: 'rd-editor__shade' },
        h('div', { className: 'rd-editor__delete rd-editor__leave', role: 'alertdialog', 'aria-modal': true, 'aria-labelledby': 'rd-leave-title', 'aria-describedby': 'rd-leave-note' },
          h('strong', { id: 'rd-leave-title' }, `「${selectedLabel}」有未保存的改动`),
          h('div', { id: 'rd-leave-note' }, `切换到「${leave.label}」前，是否保存当前配置？`),
          h('div', { className: 'rd-confirm__actions' },
            h('button', { type: 'button', className: 'rd-button rd-button-primary', disabled,
              onClick: () => { setLeave(null); onSave(saveAction, leave.id) } }, '保存并切换'),
            h('button', { type: 'button', className: 'rd-button rd-editor__discard', disabled: busy,
              onClick: () => { setLeave(null); switchTo(leave.id) } }, '放弃并切换'),
            h('button', { type: 'button', className: 'rd-button', 'data-role': 'editor-leave-cancel',
              onClick: () => setLeave(null) }, '取消')))) : null,
      deletion ? h('div', { key: 'delete', className: 'rd-editor__shade' },
        h('div', { className: 'rd-editor__delete', role: 'alertdialog', 'aria-modal': true, 'aria-labelledby': 'rd-delete-title', 'aria-describedby': 'rd-delete-note' },
          h('strong', { id: 'rd-delete-title' }, `${deletion.persisted ? '删除配置' : '丢弃草稿'}「${deletion.name}」？`),
          h('div', { id: 'rd-delete-note' }, deletion.persisted ? '确认后立即删除配置、关联任务和已结束的运行记录；仍活动的任务会保留，不会停止正在运行的实例。此操作无法撤销。' : '尚未保存的内容将丢失，不会删除已有配置。'),
          deletion.error ? h('div', { role: 'alert', className: 'rd-editor__field-error' }, deletion.error) : null,
          h('div', { className: 'rd-confirm__actions' },
            h('button', { type: 'button', className: 'rd-button', 'data-role': 'editor-delete-confirm', disabled: busy,
              onClick: async () => {
                const error = await onDelete(deletion.id)
                if (error) setDeletion({ ...deletion, error })
                else dismissDelete()
              },
            }, deletion.persisted ? '删除配置' : '丢弃草稿'),
            h('button', { type: 'button', className: 'rd-button', 'data-role': 'editor-delete-cancel', disabled: busy, onClick: dismissDelete }, '取消')))) : null,
      scanNode,
    ])
  }
}
