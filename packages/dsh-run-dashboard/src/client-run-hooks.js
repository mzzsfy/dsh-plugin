// UI-03 启动前任务:有序三类操作(构建 / 引用另一运行配置 / 执行脚本)。
// 脚本仍是同一类,按形态二选一:脚本文本 {command} 或脚本文件 {file, interpreter, interpreterArgs, args}。
// 只画状态、把编辑回传为 onEdit({ hooks }),不写盘、不执行。
import { formatArguments, parseArguments } from './model/argument-line.js'
import { useDraftSort } from './client-draft-sort.js'

const HOOK_OPTIONS = Object.freeze([
  { id: 'build', label: '构建' },
  { id: 'reference', label: '引用另一运行配置' },
  { id: 'script', label: '执行脚本' },
])

const KIND_LABEL = Object.freeze({
  build: '构建',
  reference: '引用另一运行配置',
  script: '执行脚本',
})

const STYLE = `
.rd-hooks{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.rd-hooks__toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.rd-hooks__title{font-weight:500}
.rd-hooks__add-wrap{position:relative;display:inline-flex}
.rd-hooks__kind-menu{position:absolute;z-index:1;top:100%;left:0;display:flex;flex-direction:column;min-width:160px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3)}
.rd-hooks__kind-option{text-align:left;padding:6px 10px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;cursor:pointer}
.rd-hooks__kind-option:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.rd-hooks__kind-option:disabled{opacity:0.5;cursor:not-allowed}
.rd-hooks__list{display:flex;flex-direction:column}
.rd-hooks__list>.rd-sort-item{display:flex;align-items:center;min-width:0}
.rd-hooks__list>.rd-sort-item:not(:last-child){padding-bottom:2px}
.rd-hooks__row{display:flex;flex:1;min-width:0;align-items:center;gap:8px;min-height:32px;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;cursor:pointer;text-align:left}
.rd-hooks__row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rd-hooks__row--selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}
.rd-hooks__order{min-width:16px;color:var(--dsw-alias-label-tertiary)}
.rd-hooks__row-kind{color:var(--dsw-alias-label-secondary);white-space:nowrap}
.rd-hooks__row-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rd-hooks__empty{padding:24px 0;text-align:center;color:var(--dsw-alias-label-secondary)}
.rd-hooks__editor{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.rd-hooks__field{display:flex;flex-direction:column;gap:4px}
.rd-hooks__field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.rd-hooks__input,.rd-hooks__select,.rd-hooks__textarea{width:100%;box-sizing:border-box;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:inherit;font:inherit}
.rd-hooks__select:focus-visible,.rd-hooks__input:focus-visible,.rd-hooks__textarea:focus-visible,.rd-hooks__row:focus-visible,.rd-hooks__kind-option:focus-visible,.rd-hooks button:focus-visible,.rd-hooks__form-option input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-hooks__field-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.rd-hooks button:disabled{opacity:0.5;cursor:not-allowed}
.rd-hooks__form{margin:0;display:flex;flex-direction:row;gap:12px;padding:0 0 4px}
.rd-hooks__form-option{display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.rd-hooks__form-option input{margin:0}
`

const scriptFormOf = (item) => (typeof item.file === 'string' ? 'file' : 'text')
const stringListOf = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [])
// 文本脚本只写 {command};文件脚本只写文件四字段。
const scriptTextOf = (item) => ({ kind: 'script', command: typeof item.command === 'string' ? item.command : '' })
const scriptFileOf = (item) => ({
  kind: 'script',
  file: typeof item.file === 'string' ? item.file : '',
  interpreter: typeof item.interpreter === 'string' ? item.interpreter : '',
  interpreterArgs: stringListOf(item.interpreterArgs),
  args: stringListOf(item.args),
})

function isHook(value) {
  if (value === null || typeof value !== 'object') return false
  if (value.kind === 'build') return true
  if (value.kind === 'reference') return typeof value.configId === 'string'
  if (value.kind === 'script') return typeof value.command === 'string' || typeof value.file === 'string'
  return false
}

export function hooksOfDraft(draft) {
  return Array.isArray(draft?.hooks) ? draft.hooks.filter(isHook) : []
}

function hasBuild(list) {
  return list.some((item) => item.kind === 'build')
}

function configName(configs, configId) {
  const found = (configs ?? []).find((item) => item.configId === configId)
  return found?.label?.trim() || found?.name?.trim() || ''
}

export function createRunHooks({ h, hooks, toolIcon }) {
  const styleNode = () => h('style', {
    key: 'style',
    'data-plugin': '@mzzsfy/dsh-run-dashboard',
    dangerouslySetInnerHTML: { __html: STYLE },
  })
  const icon = (name, fallback) => toolIcon?.(name) ?? fallback
  // 参数输入保留输入原文(含尾随空格与未闭合引号),失焦后再按规范格式回显。
  // 定义在 createRunHooks 闭包里,组件类型稳定,不会按键重挂导致失焦。
  function ArgumentsField({ field: fieldName, label: fieldLabel, value, textProps, serialize }) {
    const [editing, setEditing] = hooks.useState(null)
    const formatted = formatArguments(value)
    const text = editing !== null && editing.formatted === formatted ? editing.text : formatted
    return h('label', { className: 'rd-hooks__field' },
      h('span', { className: 'rd-hooks__field-label' }, fieldLabel),
      h('input', {
        type: 'text',
        className: 'rd-hooks__input',
        'data-hook-field': fieldName,
        value: text,
        ...textProps,
        spellCheck: false,
        placeholder: '空格分隔，双引号分组',
        onChange: (event) => {
          const next = event.currentTarget.value
          setEditing({ text: next, formatted: formatArguments(parseArguments(next)) })
          serialize(parseArguments(next))
        },
        onBlur: () => setEditing(null),
      }))
  }
  return function RunHooks({ draft, configs, profile, onEdit, disabled, textProps = { disabled } }) {
    const list = hooksOfDraft(draft)
    const [selected, setSelected] = hooks.useState(null)
    const [editing, setEditing] = hooks.useState(null)
    const [kindMenu, setKindMenu] = hooks.useState(false)
    const selectedIndex = selected !== null && selected < list.length ? selected : null
    const editIndex = editing !== null && editing < list.length ? editing : null
    const emit = (next) => onEdit?.({ hooks: next })
    const selfId = draft?.configId
    const buildDisabledReason = hasBuild(list) ? '已包含构建步骤' : undefined

    const add = (kind) => {
      setKindMenu(false)
      let item
      if (kind === 'build') {
        if (buildDisabledReason !== undefined) return
        item = profile?.build ? { kind: 'build' } : { kind: 'build', command: '' }
      } else if (kind === 'reference') {
        item = { kind: 'reference', configId: '' }
      } else {
        item = { kind: 'script', command: '' }
      }
      setSelected(list.length)
      setEditing(list.length)
      emit([...list, item])
    }
    const replace = (index, item) => {
      const next = list.map((entry, i) => (i === index ? item : entry))
      emit(next)
    }
    const remove = (index) => {
      setSelected(null)
      setEditing((prev) => (prev === null ? null : prev === index ? null : prev > index ? prev - 1 : prev))
      emit(list.filter((_, i) => i !== index))
    }
    const reorder = (next, from, to) => {
      // 选中项和编辑项可以不同，且脚本内容允许重复，按位置而不是名称跟踪。
      const follow = index => {
        if (index === null) return null
        if (index === from) return to
        if (from < index && index <= to) return index - 1
        if (to <= index && index < from) return index + 1
        return index
      }
      setSelected(follow)
      setEditing(follow)
      emit(next)
    }
    const grip = useDraftSort({ h, hooks, draft, items: list, disabled, onSort: reorder })

    const optionDisabled = {
      build: buildDisabledReason !== undefined,
      reference: false,
      script: false,
    }

    const kindItems = HOOK_OPTIONS.map((option) => h('button', {
      key: option.id,
      type: 'button',
      role: 'menuitem',
      className: 'rd-hooks__kind-option',
      'data-hook-kind': option.id,
      disabled: disabled || optionDisabled[option.id],
      title: option.id === 'build' ? buildDisabledReason : undefined,
      onClick: () => add(option.id),
    }, option.label))

    const addMenu = kindMenu ? h('div', {
      key: 'kind-menu',
      className: 'rd-hooks__kind-menu',
      role: 'menu',
      'aria-label': '启动前任务类型',
      onMouseDown: (event) => event.preventDefault(),
      onBlur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setKindMenu(false)
      },
    }, kindItems) : null

    const referenceOptions = (currentItem) => {
      const entries = (configs ?? []).filter((item) => item.configId !== selfId)
      const options = [h('option', { key: '__empty', value: '' }, '请选择配置'), ...entries.map((item) =>
        h('option', { key: item.configId, value: item.configId }, item.label?.trim() || item.name?.trim() || item.configId))]
      // 保留缺失引用:值仍显示,不让下拉悄悄清空它
      if (currentItem.configId !== '' && !entries.some((item) => item.configId === currentItem.configId)) {
        const missingName = configName(configs, currentItem.configId)
        options.push(h('option', { key: '__missing', value: currentItem.configId, disabled: true }, `${missingName || '配置已缺失'}（${currentItem.configId}）`))
      }
      return options
    }

    const fileOf = (item) => (typeof item.file === 'string' ? item.file : '')
    const scriptLabel = (item) => {
      if (scriptFormOf(item) === 'file') {
        const file = fileOf(item).trim()
        return file === '' ? '执行脚本' : file
      }
      const command = typeof item.command === 'string' ? item.command : ''
      return command.trim() === '' ? '执行脚本' : command
    }

    const rowLabel = (item) => {
      if (item.kind === 'build') return Object.hasOwn(item, 'command') ? item.command || '请填写构建命令' : 'SDK 模板'
      if (item.kind === 'script') return scriptLabel(item)
      if (item.configId === '') return '引用另一运行配置'
      const missingName = configName(configs, item.configId)
      return missingName || `配置已缺失（${item.configId}）`
    }

    const rows = list.length === 0
      ? [h('div', { key: 'empty', className: 'rd-hooks__empty' }, '启动前没有要运行的任务')]
      : list.map((item, index) => h('div', { key: `row-${index}`, role: 'listitem', className: 'rd-sort-item' },
        grip(index, rowLabel(item)),
        h('button', {
          type: 'button',
          className: index === selectedIndex ? 'rd-hooks__row rd-hooks__row--selected' : 'rd-hooks__row',
          'data-hook-row': index,
          'data-hook-kind': item.kind,
          'aria-pressed': index === selectedIndex ? 'true' : 'false',
          onClick: () => {
            setSelected(index)
            if (textProps.readOnly) setEditing(index)
          },
        },
        h('span', { key: 'order', className: 'rd-hooks__order' }, String(index + 1)),
        h('span', { key: 'kind', className: 'rd-hooks__row-kind' }, KIND_LABEL[item.kind]),
        h('span', { key: 'label', className: 'rd-hooks__row-label' }, rowLabel(item)),
      )))

    let editor = null
    const item = editIndex === null ? null : list[editIndex]
    if (item?.kind === 'build') {
      const custom = Object.hasOwn(item, 'command')
      const update = (field, value) => {
        const next = { ...item }
        if (value === '' && field !== 'command') delete next[field]
        else next[field] = value
        replace(editIndex, next)
      }
      const input = (field, label, placeholder, type = 'text') => h('label', { key: field, className: 'rd-hooks__field' },
        h('span', { className: 'rd-hooks__field-label' }, label),
        h('input', {
          ...textProps, className: 'rd-hooks__input', type, placeholder, 'data-hook-field': field,
          value: item[field] ?? '', ...(type === 'number' && { min: 1, step: 1 }),
          onChange: event => {
            const value = event.currentTarget.value
            update(field, value && type === 'number' ? Number(value) : value)
          },
        }))
      editor = h('div', { key: 'edi:b', className: 'rd-hooks__editor', 'data-hook-editor': 'build' },
        profile?.build || !custom ? h('div', { key: 'mode', className: 'rd-hooks__form', role: 'radiogroup', 'aria-label': '构建方式' },
          [['template', 'SDK 模板'], ['custom', '自定义命令']].map(([value, text]) => h('label', { key: value, className: 'rd-hooks__form-option' },
            h('input', { type: 'radio', name: 'rd-hooks-build-form', value, 'data-hook-field': 'buildForm', checked: custom === (value === 'custom'),
              disabled: disabled || (value === 'template' && !profile?.build),
              onChange: () => replace(editIndex, value === 'custom' ? { kind: 'build', command: '' } : { kind: 'build' }),
            }), text))) : null,
        custom ? input('command', '构建命令', '如 npm') : h('span', { className: 'rd-hooks__note' }, profile?.build ? '使用当前 SDK 的编译命令' : '当前模板不支持构建，请改用自定义命令或删除此步骤。'),
        custom && h(ArgumentsField, { field: 'args', label: '构建参数', value: item.args ?? [], textProps, serialize: args => update('args', args.length ? args : '') }),
        custom && input('cwd', '构建目录', '留空跟随运行目录'),
        custom && input('timeoutMs', '构建超时（毫秒）', '正整数毫秒，留空用默认值', 'number'))
    } else if (item?.kind === 'reference') {
      editor = h('div', { key: 'edi:r', className: 'rd-hooks__editor', 'data-hook-editor': 'reference' },
        h('label', { key: 'label', className: 'rd-hooks__field' },
          h('span', { className: 'rd-hooks__field-label' }, '配置'),
          h('select', {
            className: 'rd-hooks__select',
            'data-hook-field': 'configId',
            value: item.configId,
            disabled,
            onChange: (event) => replace(editIndex, { kind: 'reference', configId: event.currentTarget.value }),
          }, referenceOptions(item))))
    } else if (item?.kind === 'script') {
      const form = scriptFormOf(item)
      const file = typeof item.file === 'string' ? item.file : ''
      const interpreter = typeof item.interpreter === 'string' ? item.interpreter : ''
      const interpreterArgs = stringListOf(item.interpreterArgs)
      const args = stringListOf(item.args)
      const textOf = (value) => (typeof value === 'string' ? value : '')
      const formOption = (value, label) => h('label', { key: `form-${value}`, className: 'rd-hooks__form-option' },
        h('input', {
          type: 'radio',
          name: 'rd-hooks-script-form',
          value,
          checked: form === value,
          'data-hook-field': 'scriptForm',
          disabled,
          onChange: () => {
            if (form === value) return
            // 切到文件形态才补齐文件四字段;切回文本仍只保留 {command}
            replace(editIndex, value === 'file' ? scriptFileOf(item) : scriptTextOf(item))
          },
        }),
        label)
      const fileFields = {
        kind: 'script', file, interpreter, interpreterArgs, args,
      }
      const filePatch = (fields) => replace(editIndex, { ...fileFields, ...fields })
      editor = h('div', { key: 'edi:s', className: 'rd-hooks__editor', 'data-hook-editor': 'script' },
        h('div', { key: 'form', className: 'rd-hooks__form', role: 'radiogroup', 'aria-label': '脚本形式' }, [
          formOption('text', '脚本文本'),
          formOption('file', '脚本文件'),
        ]),
        form === 'file'
          ? [
              h('label', { key: 'file', className: 'rd-hooks__field' },
                h('span', { className: 'rd-hooks__field-label' }, '脚本文件'),
                h('input', {
                  type: 'text',
                  className: 'rd-hooks__input',
                  'data-hook-field': 'file',
                  value: file,
                  ...textProps,
                  spellCheck: false,
                  placeholder: '脚本文件路径',
                  onChange: (event) => filePatch({ file: event.currentTarget.value }),
                })),
              h('label', { key: 'interpreter', className: 'rd-hooks__field' },
                h('span', { className: 'rd-hooks__field-label' }, '解释器'),
                h('input', {
                  type: 'text',
                  className: 'rd-hooks__input',
                  'data-hook-field': 'interpreter',
                  value: interpreter,
                  ...textProps,
                  spellCheck: false,
                  placeholder: '必填:解释器路径',
                  onChange: (event) => filePatch({ interpreter: event.currentTarget.value }),
                }),
                interpreter.trim() === ''
                  ? h('span', { className: 'rd-hooks__field-error', 'data-hook-error': 'interpreter' }, '解释器路径必填')
                  : null),
              h(ArgumentsField, { key: 'interpreterArgs', field: 'interpreterArgs', label: '解释器参数', value: interpreterArgs, textProps, serialize: (next) => filePatch({ interpreterArgs: next }) }),
              h(ArgumentsField, { key: 'args', field: 'args', label: '脚本参数', value: args, textProps, serialize: (next) => filePatch({ args: next }) }),
            ]
          : h('label', { key: 'label', className: 'rd-hooks__field' },
              h('span', { className: 'rd-hooks__field-label' }, '脚本文本'),
              h('textarea', {
                className: 'rd-hooks__textarea',
                rows: 3,
                'data-hook-field': 'command',
                value: textOf(item.command),
                ...textProps,
                spellCheck: false,
                placeholder: '在当前运行目标中执行的脚本',
                onChange: (event) => replace(editIndex, { ...scriptTextOf(item), command: event.currentTarget.value }),
              })))
    }

    const toolbar = h('div', { key: 'toolbar', className: 'rd-hooks__toolbar' }, [
      h('span', { key: 'title', className: 'rd-hooks__title' }, '启动前'),
      h('span', { key: 'add-wrap', className: 'rd-hooks__add-wrap' },
        h('button', {
          key: 'add',
          type: 'button',
          className: 'rd-button rd-hooks__add',
          'data-hook-action': 'add',
          'aria-haspopup': 'menu',
          'aria-expanded': kindMenu,
          'aria-label': '添加启动前任务',
          disabled: disabled || HOOK_OPTIONS.every((option) => optionDisabled[option.id]),
          onClick: () => setKindMenu(!kindMenu),
        }, '添加'),
        addMenu),
        h('button', {
          key: 'edit',
          type: 'button',
          className: 'rd-button rd-hooks__edit',
          'data-hook-action': 'edit',
          disabled: disabled || selectedIndex === null,
          onClick: () => { if (selectedIndex !== null) setEditing(selectedIndex) },
        }, '编辑'),
      h('button', {
        key: 'remove',
        type: 'button',
        className: 'rd-button rd-hooks__remove',
        'data-hook-action': 'remove',
        disabled: disabled || selectedIndex === null,
        onClick: () => { if (selectedIndex !== null) remove(selectedIndex) },
      }, '删除'),
    ])

    const parts = [toolbar, h('div', { key: 'list', className: 'rd-hooks__list', role: 'list' }, rows)]
    if (editor !== null) parts.push(editor)

    return h('div', { key: 'run-hooks', className: 'rd-hooks', 'data-run-hooks': '' }, [styleNode(), ...parts])
  }
}
