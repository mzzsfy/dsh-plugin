// 配置编辑器的面板内渲染:遮罩层里的一棵独立树。
//
// 分工(冻结):本文件只负责「把状态画出来、把手势接回状态」。
// 状态推导、保存/复制/取消、关闭计划全部复用 editor-page.js 与 client-editor.js,
// 这里不重复实现任何业务规则。类名沿用 client-editor.js 已经注入的那套样式。

import {
  BEFORE_RUN_HELP,
  BUILD_HELP,
  ENV_EDITOR_HELP,
  ENV_EDITOR_LABEL,
  FIELDS_OF_SECTION,
  NO_SELECTION_TEXT,
  SAVE_ACTION,
  fieldErrorOf,
  rowOf,
} from './editor-page.js'
import { BANNER_ACTION_LABELS, bannerOf, placeholderOf, systemTargetSuggestionsOf } from './client-editor.js'
import { formatArguments, parseArguments } from './model/argument-line.js'
import { createSdkFields } from './client-sdk-fields.js'
import { resolveSdkCommand } from './model/sdk-profile.js'
import { createRunHooks } from './client-run-hooks.js'

// 重新加载是丢弃草稿的出口:第一次点击只在横幅上弹确认,确认后才调 onReload(r24 L227)
const RELOAD_CONFIRM_TEXT = '确认重新加载？将丢弃未保存的修改'
// 有未保存改动时关闭编辑器要先确认(r24 L14):Esc 与右上角关闭走这一条,取消按钮不弹
const CLOSE_CONFIRM_TEXT = '放弃未保存的改动？'

function closeConfirmNode(h, { onConfirm, onCancel }) {
  return h('div', {
    key: 'close-confirm',
    className: 'rd-editor__banner rd-editor__banner--confirm',
    'data-banner-confirm': 'close',
  }, [
    h('span', { key: 'text', className: 'rd-editor__banner-text' }, CLOSE_CONFIRM_TEXT),
    h('button', {
      key: 'confirm',
      type: 'button',
      className: 'rd-button rd-editor__banner-action rd-editor-close-confirm',
      'data-action': 'confirm-close',
      onClick: onConfirm,
    }, '放弃'),
    h('button', {
      key: 'cancel',
      type: 'button',
      className: 'rd-button rd-editor__banner-action rd-editor-close-cancel',
      'data-action': 'cancel-close',
      onClick: onCancel,
    }, '取消'),
  ])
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

// 分区标题:键与 FIELDS_OF_SECTION 一致,顺序即渲染顺序
const SECTION_TITLES = Object.freeze([
  ['task', '任务'],
  ['list', '列表'],
  ['lifecycle', '启动前'],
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
  'build.command': '构建命令',
  'build.args': '构建参数',
  'build.cwd': '构建目录',
  'build.timeoutMs': '构建超时(毫秒)',
  beforeRun: '运行前执行',
})

const HELP_OF_FIELD = Object.freeze({
  build: BUILD_HELP,
  beforeRun: BEFORE_RUN_HELP,
})

const MULTILINE = new Set(['beforeRun'])

// build 是单个对象,四个子字段各自可编辑;分组标题由视图自己补,不占 FIELDS_OF_SECTION
const BUILD_FIELDS = Object.freeze(['build.command', 'build.args', 'build.cwd', 'build.timeoutMs'])

// 前置命令按行原样保留:空串在服务端是合法的一项,过滤或弹出都等于悄悄改了用户写的东西。
// split 出来的就是用户此刻看到的行,末尾空串同样是用户的行,一律不动。
// 只有整段为空文本时才当作「清空」——与其它字段的清空约定一致
const keptLines = (text) => {
  const raw = String(text)
  return raw === '' ? [] : raw.split('\n')
}

// 草稿上的显示值:数组摊成文本,可空的 order 用空串表示未定
function textValueOf(draft, key) {
  if (key === 'args') return formatArguments(draft.args ?? [])
  if (key === 'options.env') return (draft.envLines ?? []).map(({ key, value }) => key === '' && value === '' ? '' : value === undefined ? key : `${key}=${value}`).join('\n')
  if (key === 'beforeRun') return (draft.beforeRun ?? []).join('\n')
  if (key === 'build.command') return draft.build?.command ?? ''
  if (key === 'build.args') return formatArguments(draft.build?.args ?? [])
  if (key === 'build.cwd') return draft.build?.cwd ?? ''
  if (key === 'build.timeoutMs') return draft.build?.timeoutMs === undefined || draft.build?.timeoutMs === null ? '' : String(draft.build.timeoutMs)
  if (key === 'options.cwd') return draft.cwd ?? ''
  if (key === 'order') return draft.order === null || draft.order === undefined ? '' : String(draft.order)
  return String(draft[key] ?? '')
}

// build 的一个子字段变更:在现有对象上叠加,其余子字段原样保留。
// 清空某个子字段等于删掉它——空串不是合法值,留着会让校验判它不合法
function buildPatchOf(draft, sub, value) {
  const next = { ...(draft.build ?? {}) }
  if (value === '') delete next[sub]
  else next[sub] = value
  return { build: Object.keys(next).length === 0 ? null : next }
}

// 手势 -> 草稿补丁:编辑器内的编辑一律不写盘
function patchOf(field, input, draft) {
  if (field === 'args') return { args: parseArguments(input) }
  if (field === 'beforeRun') return { beforeRun: keptLines(input) }
  if (field === 'options.env') return { envLines: keptLines(input).map(line => {
    const at = line.indexOf('=')
    return at < 0 ? { key: line } : { key: line.slice(0, at), value: line.slice(at + 1) }
  }) }
  if (field === 'hidden') return { hidden: input === true }
  if (field === 'order') {
    const value = String(input).trim()
    return { order: value === '' ? null : Number(value) }
  }
  if (field === 'options.cwd') return { cwd: String(input) }
  if (field === 'build.command') return buildPatchOf(draft, 'command', String(input))
  if (field === 'build.args') return buildPatchOf(draft, 'args', input === '' ? '' : parseArguments(input))
  if (field === 'build.cwd') return buildPatchOf(draft, 'cwd', String(input))
  if (field === 'build.timeoutMs') {
    const value = String(input).trim()
    return buildPatchOf(draft, 'timeoutMs', value === '' ? '' : Number(value))
  }
  return { [field]: String(input) }
}

// 目标字段:select 严格限选现存目标,任意手填直接被控件挡掉。
// 草稿里的旧 targetId 已不在现存集合(目标被删、迁移占位)时,它以禁用选项呈现——
// 值仍显示,但只有重选现存目标才能保存,合法性再由保存校验(target-not-found)兜底
function sdkInstanceEnvironmentOf(instance, state) {
  const targetId = instance?.targetId ?? ''
  const target = state.targets?.find(item => item.targetId === targetId)
  return targetId === '' ? '本机' : (target?.name ?? target?.type ?? targetId)
}

function sdkEnvironmentLabel(instance, state) {
  const suffix = [sdkInstanceEnvironmentOf(instance, state), instance?.binDir].filter(Boolean).join(' · ')
  return `${instance?.name ?? instance?.sdkId ?? ''}${suffix ? `（${suffix}）` : ''}`
}

function createEnvironmentField(h, hooks) {
  return function EnvironmentField({ draft, disabled, onEdit, fieldError }) {
    const [bulk, setBulk] = hooks.useState(false)
    const rows = draft.envLines ?? []
    const blank = { key: '', value: '' }
    const visible = rows.length ? rows : [blank]
    const multiline = rows.some(row => /[\r\n]/.test(row.value ?? ''))
    const invalid = fieldError?.parameter === 'options.env'
    const update = (index, patch) => onEdit({ envLines: visible.map((row, i) => i === index ? { ...row, ...patch } : row) })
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
          disabled: multiline, title: multiline ? '值中包含换行，请逐项编辑' : undefined,
          onClick: () => setBulk(!bulk) }, bulk ? '逐项编辑' : '批量编辑')),
      bulk ? h('textarea', { className: 'rd-editor__textarea', rows: 3, 'data-field': 'options.env',
        'aria-label': '批量编辑环境变量', value: textValueOf(draft, 'options.env'), disabled, spellCheck: false,
        placeholder: placeholderOf('options.env'), onChange: event => onEdit(patchOf('options.env', event.currentTarget.value, draft)) })
        : h('div', { className: 'rd-editor__env-rows' },
          ...visible.map((row, index) => h('div', { key: index, className: 'rd-editor__env-row' },
            h('input', { className: 'rd-editor__input', 'data-env-key': index, 'aria-label': `变量名 ${index + 1}`, placeholder: '变量名',
              value: row.key, disabled, spellCheck: false, autoComplete: 'off', onChange: event => update(index, { key: event.currentTarget.value }) }),
            h('span', { 'aria-hidden': true }, '='),
            h('input', { className: 'rd-editor__input', 'data-env-value': index, 'aria-label': `变量值 ${index + 1}`, placeholder: '值',
              value: row.value ?? '', disabled, spellCheck: false, autoComplete: 'off', onChange: event => update(index, { value: event.currentTarget.value }) }),
            h('button', { className: 'rd-icon-button', type: 'button', 'data-env-action': 'remove', disabled: disabled || !rows.length,
              title: '移除变量', 'aria-label': `移除变量 ${index + 1}`, onClick: () => onEdit({ envLines: rows.filter((_, i) => i !== index) }) }, hooks.toolIcon?.('remove') ?? '−'))),
          h('button', { className: 'rd-editor__env-add', type: 'button', disabled, 'data-env-action': 'add', onClick: add }, hooks.toolIcon?.('add') ?? '+', '添加变量')),
      invalid ? h('span', { className: 'rd-editor__field-error' }, fieldError.text) : null,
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

function createFieldNode(h, ArgumentsInput) {
  return function Field({ draft, field, disabled, onEdit, fieldError, placeholder = null, suggestions = [] }) {
    const onChange = event => onEdit(patchOf(field, event.currentTarget.value, draft))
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
  const numeric = field === 'order' || field === 'build.timeoutMs'
  const control = field === 'targetId'
    ? targetControlOf(h, { field, value, disabled, onChange, placeholder, suggestions })
    : MULTILINE.has(field)
      ? h('textarea', { key: 'control', className: 'rd-editor__textarea', rows: 3, value, disabled, 'data-field': field, onChange, placeholder: placeholder ?? undefined })
      : h(field === 'args' || field === 'build.args' ? ArgumentsInput : 'input', {
          key: 'control',
          className: 'rd-editor__input',
          type: numeric ? 'number' : 'text',
          value,
          disabled,
          placeholder: placeholder ?? undefined,
          'data-field': field,
          onChange,
        })
  const help = HELP_OF_FIELD[field]
  const children = [
    h('span', { key: 'field-label', className: 'rd-editor__field-label' }, label),
    control,
  ]
  if (help !== undefined) children.push(h('span', { key: 'help', className: 'rd-editor__field-help' }, help))
  // 字段级错误落在同一个字段上:标红并写明原因
  const invalid = fieldError !== null && fieldError.parameter === (field.startsWith('build.') ? 'build' : field)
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
    role: 'status',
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
 *   onSave(action)           保存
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
  const RunHooks = createRunHooks({ h, hooks: { useState: hooks.useState }, toolIcon: hooks.toolIcon })
  // 顶层不校验 hooks:裸装载(factory 没给真实 React)时不该在这里就炸
  return function EditorView({ state, busy, onEdit, onSelect, onReorder, onSave, onCancel, onDuplicate, onCreate, onDelete, onClose, onReload, onOverwrite, onReselect }) {
    const useState = hooks.useState
    if (typeof useState !== 'function') throw new Error('EditorView 需要注入 useState')
    const useEffect = hooks.useEffect
    const selectedId = state.selectedId
    const [reloadConfirm, setReloadConfirm] = useState(false)
    const [closeConfirm, setCloseConfirm] = useState(false)
    const [menuOpen, setMenuOpen] = useState(null)
    const [deletion, setDeletion] = useState(null)
    const dialog = hooks.useRef?.(null)
    const focusMore = () => dialog?.current?.querySelector(menuOpen === 'detail' ? '[data-role="editor-more"]' : '[data-role="editor-list-more"]')?.focus()
    const focusSelected = () => {
      const root = dialog?.current
      const row = root?.querySelector('.rd-editor__row--selected .rd-editor__row-label')
      const target = row?.getClientRects().length ? row : root?.querySelector('.rd-editor__switch') ?? root?.querySelector('[data-role="editor-list-more"]')
      target?.focus()
    }
    const restoreListFocus = hooks.useRef?.(false)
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
      if (!deletion && restoreListFocus?.current) {
        restoreListFocus.current = false
        focusSelected()
      }
      if (menuOpen) root?.querySelector('.rd-editor__more-menu button:enabled')?.focus({ preventScroll: true })
      if (deletion) root?.querySelector('[data-role="editor-delete-cancel"]')?.focus()
      if (closeConfirm || reloadConfirm) root?.querySelector('.rd-editor-close-cancel, .rd-editor-reload-cancel')?.focus()
    }, [menuOpen, closeConfirm, reloadConfirm, deletion])
    // Esc 归编辑器:有未保存改动先弹确认,没有就直接关(r24 L14)
    useEffect?.(() => {
      const doc = globalThis.document
      if (!doc?.addEventListener) return undefined
      const onKey = (event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
        const root = deletion ? dialog?.current?.querySelector('.rd-editor__delete') : dialog?.current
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
        event.preventDefault()
        event.stopPropagation()
        if (deletion) { if (!busy) dismissDelete(); return }
        if (menuOpen) { setMenuOpen(null); focusMore(); return }
        if (closeConfirm || reloadConfirm) {
          setCloseConfirm(false)
          setReloadConfirm(false)
          root?.querySelector('.rd-editor-close')?.focus()
          return
        }
        if (busy) return
        if (state.dirty === true) setCloseConfirm(true)
        else onClose?.()
      }
      doc.addEventListener('keydown', onKey, true)
      return () => doc.removeEventListener('keydown', onKey, true)
    }, [state.dirty, onClose, menuOpen, closeConfirm, reloadConfirm, busy, deletion])
    const draft = selectedId === null ? undefined : state.drafts.get(selectedId)
    const disabled = busy === true || state.readOnly === true
    const rows = [...state.drafts.entries()].map(([id, value]) => {
      const row = rowOf(value)
      return { id, row: { ...row, label: row.label?.trim() || value.command?.trim() || (value.configId == null ? '新建配置' : '未命名配置') } }
    })
    const applyEditTo = (patch) => onEdit(selectedId, patch)
    const profiles = state.sdkProfiles ?? []
    const sdks = (state.sdks ?? []).filter(item => typeof item?.sdkId === 'string' && item.sdkId !== '')
    const profile = profiles.find(item => item.id === draft?.sdkProfileId)
    const sdkInstance = sdks.find(item => item.sdkId === draft?.sdkId)
    const updateTemplate = (definition, sdkValues) => {
      const result = resolveSdkCommand(definition, 'run', sdkValues)
      applyEditTo({ sdkProfileId: definition.id, sdkValues, command: result.ok ? result.command : '', args: result.ok ? result.args : [] })
    }
    // 选中 SDK 实例：自动派生 profileId；同类型版本切换保留值，通用实例允许手填命令。
    const selectSdkInstance = (sdkId) => {
      if (sdkId.startsWith('__system:')) {
        applyEditTo({ sdkId: null, sdkProfileId: null, sdkValues: {}, targetId: sdkId.slice('__system:'.length) })
        return
      }
      if (sdkId === '') {
        // 解除实例绑定：模板一并解除，回到普通命令；显式 null 才能让服务端解除旧引用
        applyEditTo({ sdkId: null, sdkProfileId: null, sdkValues: {} })
        return
      }
      const instance = sdks.find(item => item.sdkId === sdkId)
      if (instance === undefined) return
      const nextProfileId = typeof instance.type === 'string' && instance.type !== '' ? instance.type : null
      const nextProfile = nextProfileId === null ? undefined : profiles.find(item => item.id === nextProfileId)
      const nextProfileIdValue = nextProfile?.id ?? nextProfileId
      const sameProfile = (draft?.sdkProfileId ?? null) === nextProfileIdValue
      // 同类型版本切换保留 sdkValues；跨类型或从无模板到有模板时值从空开始
      const sdkValues = sameProfile ? { ...(draft?.sdkValues ?? {}) } : {}
      if (nextProfile === undefined) {
        // 通用实例没有可用模板：保留实例引用，模板显式清空，命令由用户手填。
        // 切换实例本身就是草稿修改，标 dirty 才能让关闭确认生效。
        applyEditTo({ sdkId, sdkProfileId: null, sdkValues: {} })
        return
      }
      const result = resolveSdkCommand(nextProfile, 'run', sdkValues)
      applyEditTo({
        sdkId: instance.sdkId,
        sdkProfileId: nextProfile.id,
        sdkValues,
        command: result.ok ? result.command : '',
        args: result.ok ? result.args : [],
      })
    }
    const target = state.targets?.find(item => item.targetId === draft?.targetId)
    const lifecycleProfile = profile && profile.build ? profile : null

    // 分区:标题与字段同在一层,全部带由分区与字段拼出的唯一 key
    const fieldError = fieldErrorOf(state.saveError)
    // 目标字段的文案与建议随编辑器状态走:损坏时建议为空,占位/已删目标给重选文案
    const sectionNodes = SECTION_TITLES.map(([section, title]) => {
      const folded = section === 'list' || section === 'lifecycle'
      const children = folded ? [h('summary', { key: `section-title-${section}`, className: 'rd-editor__section-title' }, title)] : []
      const fields = section === 'task' ? ['label', 'command', 'args', 'sdkId', 'options.cwd', 'options.env']
        : section === 'lifecycle' ? ['build'] : FIELDS_OF_SECTION[section]
      for (const field of fields) {
        if (field === 'sdkId') {
          const sdkKnown = draft?.sdkId ? sdks.some(item => item.sdkId === draft.sdkId) : false
          const systemTargets = systemTargetSuggestionsOf(state)
          children.push(h('label', { key: 'instance', className: 'rd-editor__field' },
            h('span', { className: 'rd-editor__field-label' }, 'SDK'),
            h('select', { className: 'rd-editor__select', 'data-field': 'sdkId', disabled,
              value: draft?.sdkId ? draft.sdkId : draft?.targetId ? `__system:${draft.targetId}` : '',
              onChange: event => selectSdkInstance(event.currentTarget.value) },
            ...sdks.map(item => h('option', { key: item.sdkId, value: item.sdkId }, sdkEnvironmentLabel(item, state))),
            draft?.sdkId && !sdkKnown ? h('option', { key: '__stale', disabled: true, value: draft.sdkId }, `实例不可用：${draft.sdkId}（保留待修复）`) : null,
            ...systemTargets.map(item => h('option', { key: `__system:${item.value}`, value: `__system:${item.value}` }, item.label)),
            draft?.targetId && !draft?.sdkId && !systemTargets.some(item => item.value === draft.targetId)
              ? h('option', { key: '__stale-target', value: `__system:${draft.targetId}`, disabled: true }, '目标已不可用，请重选') : null)))
          if (draft?.sdkId && !sdkKnown) {
            children.push(h('span', { key: 'sdk-instance-error', className: 'rd-editor__field-error' },
              `实例不可用：${draft.sdkId}，请重新选择或解除绑定`))
          } else if (draft?.sdkId && sdkInstance && sdkInstance.type && draft.sdkProfileId && sdkInstance.type !== draft.sdkProfileId) {
            children.push(h('span', { key: 'sdk-instance-warning', className: 'rd-editor__field-help' },
              `实例类型 ${sdkInstance.type} 与模板 ${draft.sdkProfileId} 不一致`))
          } else if (sdkInstance && sdkInstance.type && draft?.sdkProfileId) {
            children.push(h('span', { key: 'sdk-instance-derived', className: 'rd-editor__field-help' },
              `模板自动取实例类型：${profile?.name ?? draft.sdkProfileId}`))
          }
          // 模板下拉：有 SDK 实例时类型由实例的 type 自动派生，不要求重复选类型；
          // 无实例目录时保留旧的纯模板选项。解除实例时模板显式清空，避免残留旧绑定。
          if (!draft?.sdkId && (profiles.length || draft?.sdkProfileId) && sdks.length === 0) {
            children.push(h('label', { key: 'profile', className: 'rd-editor__field' },
              h('span', { className: 'rd-editor__field-label' }, '配置类型'),
              h('select', { className: 'rd-editor__select', 'data-field': 'sdkProfileId', disabled, value: draft?.sdkProfileId ?? '',
                onChange: event => {
                  const next = profiles.find(item => item.id === event.currentTarget.value)
                  if (next) updateTemplate(next, {})
                  else applyEditTo({ sdkProfileId: null, sdkValues: {} })
                } },
              h('option', { value: '' }, '通用命令'),
              draft?.sdkProfileId && !profile ? h('option', { disabled: true, value: draft.sdkProfileId }, `类型不可用：${draft.sdkProfileId}`) : null,
              ...profiles.map(item => h('option', { key: item.id, value: item.id }, item.name)))))
          }
          if (profile) {
            const resolved = resolveSdkCommand(profile, 'run', draft.sdkValues)
            children.push(h(SdkFields, { key: `sdk:${selectedId}:${profile.id}`, profile, values: draft.sdkValues, disabled,
              onChange: values => updateTemplate(profile, values) }))
            if (!resolved.ok) children.push(h('span', { key: 'sdk-error', className: 'rd-editor__field-error' },
              `${profile.fields?.find(item => item.id === resolved.field)?.name ?? resolved.field}：${resolved.reason}`))
          }
        }
        if (draft?.sdkProfileId && (field === 'command' || field === 'args')) continue
        if (field === 'sdkId') continue
        if (field === 'options.env') {
          children.push(h(EnvironmentField, { key: `env:${selectedId}`, draft: draft ?? {}, disabled, fieldError, onEdit: applyEditTo }))
          continue
        }
        // 启动前任务统一交给 RunHooks；旧 build/beforeRun 保留可编辑，但不重复铺入口。
        if (field === 'build') {
          const buildEditor = draft?.build || !profile ? h('div', { key: 'manual-build', className: 'rd-editor__legacy-build' },
            h('span', { key: 'help', className: 'rd-editor__field-help' }, BUILD_HELP),
            ...BUILD_FIELDS.map(sub => h(Field, {
              key: `field-${section}:${sub}`,
              draft: draft ?? {},
              field: sub,
              disabled,
              fieldError,
              placeholder: placeholderOf(sub),
              onEdit: applyEditTo,
            }))) : null
          children.push(h(RunHooks, {
            key: `hooks:${selectedId}`,
            draft: draft ?? {},
            configs: [...state.drafts.values()].map(item => ({
              configId: item.configId,
              label: item.label,
              name: item.label,
              targetId: item.targetId,
            })),
            profile: lifecycleProfile,
            disabled,
            buildEditor,
            onEdit: applyEditTo,
          }))
          continue
        }
        children.push(h(Field, {
          key: `field-${section}:${field}`,
          draft: draft ?? {},
          field,
          disabled,
          fieldError,
          placeholder: field === 'options.cwd' && target && target.type !== 'local' ? `${target.name ?? target.type} 内的目录，如 /app`
              : placeholderOf(field),
          suggestions: [],
          onEdit: applyEditTo,
        }))
      }
      const invalid = fieldError != null && children.some(child => child?.props?.field === fieldError.parameter
        || BUILD_FIELDS.includes(child?.props?.field) && fieldError.parameter === 'build')
      return h(folded ? 'details' : 'div', { key: `section-${section}`, className: 'rd-editor__section', 'data-section': section, ...(folded && invalid && { open: true }) }, children)
    })

    const icon = name => hooks.toolIcon?.(name)
    const persisted = draft?.configId != null
    const selectedLabel = rows.find(item => item.id === selectedId)?.row.label ?? ''
    const create = () => {
      onCreate?.()
      dialog?.current?.querySelector('[data-field="command"]')?.focus()
    }
    const remove = () => setDeletion({ id: selectedId, name: state.configs?.find(item => item.configId === selectedId)?.label || selectedLabel, persisted })
    const copy = () => onDuplicate(selectedId)
    const listActions = [
      { id: 'new', label: '新建配置', glyph: 'add', run: create },
      { id: 'delete', label: persisted ? '删除配置' : '丢弃草稿', glyph: 'remove', blocked: !draft, run: remove },
      { id: 'copy', label: '复制配置', glyph: 'copy', blocked: !persisted, run: copy },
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
          key: 'switch', className: 'rd-editor__switch', value: selectedId ?? '', 'aria-label': '切换配置',
          onChange: event => onSelect(event.currentTarget.value),
        }, rows.map(({ id, row }) => h('option', { key: id, value: id }, row.label || '未命名配置'))) : null,
        h('span', { key: 'title', className: 'rd-editor__title', title: state.workspace?.path ?? '' }, '运行配置'),
        ...listActions.map(action => h('button', {
          key: action.id, className: 'rd-icon-button', type: 'button', 'data-editor-action': action.id,
          title: state.readOnly ? '.vscode 目录不可写' : action.label, 'aria-label': action.label, disabled: disabled || action.blocked,
          onClick: action.run,
        }, icon(action.glyph))),
        more('list', '更多选项'),
        menu('list', [listActions[0], listActions[2], {
          id: 'visibility', label: draft?.hidden ? '取消隐藏' : '在看板中隐藏', glyph: draft?.hidden ? 'visible' : 'hidden', blocked: !draft,
          hint: '保存配置后生效', run: () => applyEditTo({ hidden: !draft.hidden }),
        }, { ...listActions[1], glyph: 'trash' }]),
      ]),
    ]
    for (const { id, row } of rows) {
      leftChildren.push(h(
        'div',
        {
          key: `row-${id}`,
          role: 'listitem',
          draggable: !disabled && state.drafts.get(id).configId != null,
          onContextMenu: event => {
            event.preventDefault()
            if (disabled) return
            if (selectedId !== id) onSelect(id)
            setMenuOpen('list')
          },
          onDragStart: event => event.dataTransfer.setData('application/x-rd-editor-row', id),
          onDragOver: event => {
            if (!disabled && state.drafts.get(id).configId != null) event.preventDefault()
          },
          onDrop: event => {
            event.preventDefault()
            if (disabled) return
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
          onClick: () => onSelect(id),
        }, row.label),
        row.hidden ? h('span', { className: 'rd-editor__hidden', title: '已隐藏' }, icon('hidden')) : null,
      ))
    }

    const rightChildren = []
    // 保存结果与外部修改都落在这一条横幅上:一次只有一条,文案与出口由 bannerOf 给
    const banner = bannerOf(state)
    if (banner !== null) {
      // 重新加载要二次确认:第一次点击只弹确认,确认之后才调 onReload
      rightChildren.push(bannerNodeOf(h, {
        banner,
        busy,
        disabled,
        selectedId,
        onSave,
        onReload,
        onOverwrite,
        onReselect,
        onSwapReload: () => setReloadConfirm(true),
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
    if (closeConfirm === true) {
      rightChildren.push(closeConfirmNode(h, {
        onConfirm: () => {
          setCloseConfirm(false)
          onClose?.()
        },
        onCancel: () => setCloseConfirm(false),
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
          onClick: () => (state.dirty === true ? setCloseConfirm(true) : onClose?.()),
        }, icon('close') ?? '×'),
        menu('detail', [
          { id: 'save', label: '保存', glyph: 'save', run: () => onSave(state.mode === 'create' ? SAVE_ACTION.CREATE : SAVE_ACTION.UPDATE) },
          ...(persisted ? [listActions[2]] : []),
        ]),
      ]))
      rightChildren.push(...sectionNodes)
    }
    rightChildren.push(h('div', { key: 'foot', className: 'rd-editor__foot' }, [
      h('button', {
        key: 'save',
        type: 'button',
        className: 'rd-button rd-button-primary rd-editor-save',
        disabled: disabled || draft === undefined,
        onClick: () => onSave(state.mode === 'create' ? SAVE_ACTION.CREATE : SAVE_ACTION.UPDATE),
      }, busy === true ? '保存中' : '保存'),
      h('button', {
        key: 'cancel',
        type: 'button',
        className: 'rd-button rd-editor-cancel',
        disabled: busy === true,
        onClick: onCancel,
      }, '取消'),
      state.mode === 'create' ? null : h('button', {
        key: 'duplicate',
        type: 'button',
        className: 'rd-button rd-editor-duplicate',
        disabled: disabled || selectedId === null,
        onClick: () => onDuplicate(selectedId),
      }, '复制'),
    ]))

    return h('div', { key: 'dialog', ref: dialog, tabIndex: -1, className: 'rd-editor', role: 'dialog', 'aria-modal': true, 'aria-label': '配置编辑器' }, [
      h('div', { key: 'left', inert: deletion ? true : undefined, className: 'rd-editor__left' }, leftChildren),
      h('div', { key: 'right', inert: deletion ? true : undefined, className: 'rd-editor__right' }, rightChildren),
      deletion ? h('div', { key: 'delete', className: 'rd-editor__shade' },
        h('div', { className: 'rd-editor__delete', role: 'alertdialog', 'aria-modal': true, 'aria-labelledby': 'rd-delete-title', 'aria-describedby': 'rd-delete-note' },
          h('strong', { id: 'rd-delete-title' }, `${deletion.persisted ? '删除配置' : '丢弃草稿'}「${deletion.name}」？`),
          h('div', { id: 'rd-delete-note' }, deletion.persisted ? '确认后立即删除配置和关联任务，不会停止正在运行的实例。此操作无法撤销。' : '尚未保存的内容将丢失，不会删除已有配置。'),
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
    ])
  }
}
