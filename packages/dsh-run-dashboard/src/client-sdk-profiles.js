// SDK 类型定义表单(UI-04 · sdk-profiles.md):新增、修改、删除与字段选择类型编辑。
// 表单与校验共用 model/sdk-profile.js 的同一份定义,保存走独立的 /sdk-profiles 接口。
// 保留高级定义:表单不认得的字段、选项、属性原样回传。

import { parseArguments, formatArguments } from './model/argument-line.js'
import { validateSdkProfile } from './model/sdk-profile.js'

const SCHEMA_VERSION = 1
const FIELD_TYPES = Object.freeze([
  { value: 'text', label: '文本' },
  { value: 'path', label: '路径' },
  { value: 'args', label: '参数数组' },
  { value: 'enum', label: '枚举' },
  { value: 'switch', label: '开关' },
])
const STAGES = Object.freeze([
  { value: 'run', label: '运行' },
  { value: 'build', label: '构建' },
  { value: 'version', label: '版本检测' },
])
const OPTIONAL_TYPES = Object.freeze(['text', 'path', 'args', 'enum'])
const DEFAULT_FIELD = Object.freeze({ id: '', name: '', type: 'text', requiredFor: [], optional: false })
const COMMAND_STAGES = Object.freeze(['version', 'run', 'build'])
const COMMAND_LABELS = Object.freeze({ version: '版本检测', run: '运行', build: '编译' })
const OPTIONAL_COMMANDS = Object.freeze(['version', 'build'])
const SUCCESS_TEXT = '已保存'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const textOf = (value) => (typeof value === 'string' ? value : '')
const fieldKey = () => `__field_${Math.random().toString(36).slice(2)}`

// 命令参数数组按声明顺序:字符串保留为常量,字段引用与展开引用按字段类型回显
export function argsTextOf(args) {
  if (Array.isArray(args) === false) return ''
  return formatArguments(args.map((item) => {
    if (typeof item === 'string') return item
    if (isObject(item) && typeof item.field === 'string') return `{${item.field}}`
    if (isObject(item) && typeof item.spread === 'string') return `{...${item.spread}}`
    return ''
  }))
}
// 参数文本回解析:{id} 是单值引用,{...id} 是展开引用,其余按引号与空格切分
export function parseArgsText(text) {
  return parseArguments(String(text ?? '')).map((item) => {
    const spread = /^\{\.\.\.([A-Za-z0-9_-]+)\}$/.exec(item)
    if (spread !== null) return { spread: spread[1] }
    const field = /^\{([A-Za-z0-9_.-]+)\}$/.exec(item)
    if (field !== null) return { field: field[1] }
    return item
  })
}
// 声明片段(枚举选项、开关)只能是常量参数
export const fragmentArgsOf = (text) => parseArgsText(text).filter((item) => typeof item === 'string')
// 枚举选项的文本形态:每行「值|名称|参数」
const optionTextOf = (option) => {
  const label = textOf(option?.name) || textOf(option?.value)
  const args = Array.isArray(option?.args) ? option.args : []
  return args.length === 0 ? `${textOf(option?.value)}|${label}` : `${textOf(option?.value)}|${label}|${formatArguments(args)}`
}
const optionFromText = (text, previous) => {
  const parts = String(text ?? '').split('|')
  const value = (parts.shift() ?? '').trim()
  const name = (parts.shift() ?? '').trim()
  const argsText = parts.join('|')
  const next = { ...(clone(previous ?? {}) ?? {}), value }
  if (name === '') delete next.name
  else next.name = name
  if (argsText.trim() === '') delete next.args
  else next.args = fragmentArgsOf(argsText)
  return next
}
const parseOptions = (field) => {
  if (typeof field?.optionsText === 'string') {
    return field.optionsText.split('\n').map((line) => line.trim()).filter((line) => line !== '').map((line, index) => optionFromText(line, field.options?.[index]))
  }
  return Array.isArray(field?.options) ? field.options.map((option) => ({ ...option })) : []
}

// 命令段的草稿形态:可执行文件 + 参数文本;模型里的可执行文件引用按「{id}」显示
const commandOfDraft = (draft) => {
  if (!isObject(draft)) return { executable: '', args: '' }
  const executable = typeof draft.executable === 'string'
    ? draft.executable
    : isObject(draft.executable) && typeof draft.executable.field === 'string'
      ? `{${draft.executable.field}}`
      : ''
  return { executable, args: argsTextOf(draft.args) }
}
const executableOfText = (text) => {
  const raw = String(text ?? '').trim()
  const field = /^\{([A-Za-z0-9_.-]+)\}$/.exec(raw)
  return field === null ? raw : { field: field[1] }
}
const fieldDraftOf = (field) => {
  const source = isObject(field) ? field : {}
  const type = FIELD_TYPES.some((item) => item.value === source.type) ? source.type : 'text'
  const draft = {
    id: textOf(source.id),
    name: textOf(source.name),
    type,
    requiredFor: Array.isArray(source.requiredFor) ? [...source.requiredFor] : [],
    optional: source.optional === true,
    key: fieldKey(),
    source: clone(source) ?? {},
  }
  if (type === 'enum') {
    draft.options = Array.isArray(source.options) ? source.options.map((option) => ({ ...clone(option) })) : []
    draft.optionsText = draft.options.map(optionTextOf).join('\n')
  }
  if (type === 'switch') draft.args = typeof source.args === 'string' ? source.args : argsTextOf(source.args)
  if (source.placeholder !== undefined) draft.placeholder = source.placeholder
  return draft
}

// 把任意已保存定义转成表单草稿:保留原型不丢,只把可编辑属性摊开
export function draftFromProfile(profile) {
  const source = isObject(profile) ? profile : {}
  return {
    base: clone(source) ?? {},
    name: textOf(source.name),
    id: textOf(source.id),
    version: commandOfDraft(source.version),
    run: commandOfDraft(source.run),
    build: commandOfDraft(source.build),
    fields: Array.isArray(source.fields) ? source.fields.map(fieldDraftOf) : [],
    source: clone(source) ?? {},
  }
}
export const emptyDraft = () => draftFromProfile({ schemaVersion: SCHEMA_VERSION, name: '', run: { executable: '', args: [] }, fields: [] })

const fieldOfDraft = (field) => {
  const source = clone(field?.source) ?? {}
  const next = {
    ...source,
    id: field?.id ?? '',
    name: field?.name ?? '',
    type: field?.type ?? 'text',
    requiredFor: Array.isArray(field?.requiredFor) ? [...field.requiredFor] : [],
  }
  if (next.requiredFor.length === 0 && source.requiredFor === undefined) delete next.requiredFor
  if (field?.optional === true) next.optional = true
  else delete next.optional
  if (next.type === 'enum') {
    const options = parseOptions(field)
    if (options.length > 0 || source.options === undefined) next.options = options
  }
  if (next.type === 'switch') {
    if (typeof field?.args === 'string' && (field.args !== '' || source.args === undefined)) next.args = fragmentArgsOf(field.args)
  }
  if (field?.placeholder !== undefined) next.placeholder = field.placeholder
  return next
}
// 草稿回定义:先克隆原始定义保留未知属性,再覆盖表单负责编辑的属性
export function profileOfDraft(draft) {
  const base = clone(draft?.base) ?? {}
  const source = clone(draft?.source) ?? {}
  const next = { ...source, ...base, schemaVersion: base.schemaVersion ?? SCHEMA_VERSION }
  delete next.builtin
  next.name = String(draft?.name ?? '').trim()
  next.id = String(draft?.id ?? '').trim()
  for (const stage of COMMAND_STAGES) {
    const command = draft?.[stage] ?? { executable: '', args: '' }
    const empty = textOf(command.executable).trim() === '' && textOf(command.args).trim() === ''
    if (OPTIONAL_COMMANDS.includes(stage) && empty) {
      delete next[stage]
      continue
    }
    next[stage] = {
      ...(isObject(base[stage]) ? clone(base[stage]) : {}),
      executable: executableOfText(command.executable),
      args: parseArgsText(command.args ?? ''),
    }
  }
  next.fields = (draft?.fields ?? []).map(fieldOfDraft)
  return next
}

// 保存失败:服务端 {ok:false,field,reason} 原样定位,兼容内部 code 形态
export function failureText(reply) {
  const reason = textOf(reply?.reason)
  if (reason === 'store/corrupted' || reason === 'settings-corrupted' || textOf(reply?.code) === 'store/corrupted') {
    return '全局设置文件损坏,请修复设置文件后重试'
  }
  return reason === '' ? '保存失败,请重试' : reason
}

export function createSdkProfiles({ h, hooks, request, toolIcon }) {
  const { useState, useEffect, useCallback, useRef } = hooks
  return function SdkProfilesSection({ onProfiles, initialProfiles = null } = {}) {
    // 损坏修复重挂时带恢复读取的 sdkProfiles 投影进场:有初值就跳过首读
    const [profiles, setProfiles] = useState(() => (Array.isArray(initialProfiles) ? initialProfiles : []))
    const [loaded, setLoaded] = useState(() => Array.isArray(initialProfiles))
    useEffect(() => {
      if (loaded) onProfiles?.(profiles)
    }, [profiles, loaded, onProfiles])
    const [loadError, setLoadError] = useState(null)
    const [busy, setBusy] = useState(false)
    const [selectedId, setSelectedId] = useState(null)
    const [draft, setDraft] = useState(null)
    const [editorOpen, setEditorOpen] = useState(false)
    const [focusTick, setFocusTick] = useState(0)
    const editorRef = useRef(null)
    const openerRef = useRef(null)
    const [error, setError] = useState(null)
    const [status, setStatus] = useState(null)
    const [pendingDelete, setPendingDelete] = useState(null)
    const [fieldErrorKey, setFieldErrorKey] = useState(null)
    const [enumEditKey, setEnumEditKey] = useState(null)

    const load = useCallback(async () => {
      try {
        const reply = await request('/sdk-profiles')
        if (reply?.ok !== true) { setLoadError(failureText(reply)); return }
        if (Array.isArray(reply.sdkProfiles) === false) { setLoadError('读取 SDK 类型失败'); return }
        setProfiles(reply.sdkProfiles)
        // 重读时同 ID 的定义若没改就保留当前草稿,改过才用服务端新值替换
        setDraft((previous) => {
          if (previous === null || previous.id.trim() === '') return previous
          const found = reply.sdkProfiles.find((item) => item.id === previous.id.trim())
          if (found === undefined) return previous
          const saved = draftFromProfile(found)
          return same(profileOfDraft(previous), profileOfDraft(saved)) ? saved : previous
        })
        setSelectedId((previous) => (previous !== null && reply.sdkProfiles.some((item) => item.id === previous) ? previous : null))
        setLoadError(null)
        setLoaded(true)
      } catch (caught) {
        setLoadError(String(caught?.message ?? caught))
      }
    }, [request])
    useEffect(() => {
      if (!loaded) void load()
    }, [load, loaded])

    const editDraft = (patch) => {
      setDraft((previous) => (previous === null ? previous : { ...previous, ...patch }))
      setError(null)
      setStatus(null)
      setFieldErrorKey(null)
    }
    const resetTransient = () => {
      setError(null)
      setStatus(null)
      setFieldErrorKey(null)
    }
    const select = (profile, opener = globalThis.document?.activeElement ?? null) => {
      openerRef.current = opener
      setSelectedId(profile.id)
      setDraft(draftFromProfile(profile))
      setFocusTick((previous) => previous + 1)
      setEditorOpen(true)
      resetTransient()
    }
    const addProfile = (opener = globalThis.document?.activeElement ?? null) => {
      openerRef.current = opener
      setSelectedId(null)
      setDraft(emptyDraft())
      setFocusTick((previous) => previous + 1)
      setEditorOpen(true)
      resetTransient()
    }
    const copyProfile = () => {
      if (draft === null) return
      const copy = draftFromProfile(profileOfDraft(draft))
      copy.id = `${nextCopyId(draft.id, profiles)}`
      copy.name = `${draft.name || draft.id} 副本`
      setSelectedId(null)
      setDraft(copy)
      setFocusTick((previous) => previous + 1)
      setEditorOpen(true)
      resetTransient()
    }
    const closeEditor = () => {
      setSelectedId(null)
      setDraft(null)
      setEditorOpen(false)
      resetTransient()
    }
    const save = async () => {
      if (draft === null || busy) return
      const profile = profileOfDraft(draft)
      const validation = validateSdkProfile(profile)
      if (validation.ok === false) {
        setError(validation.reason)
        setFieldErrorKey(validation.field)
        setStatus(null)
        return
      }
      setBusy(true)
      try {
        const reply = await request('/sdk-profiles', { method: 'POST', body: JSON.stringify({ profile }) })
        if (reply?.ok !== true) {
          setError(failureText(reply))
          setFieldErrorKey(reply?.field ?? null)
          setStatus(null)
          return
        }
        const list = Array.isArray(reply.sdkProfiles) ? reply.sdkProfiles : profiles
        if (Array.isArray(reply.sdkProfiles)) setProfiles(reply.sdkProfiles)
        const saved = list.find((item) => item.id === profile.id)
        if (saved !== undefined) {
          setSelectedId(saved.id)
          setDraft(draftFromProfile(saved))
        }
        setError(null)
        setStatus(SUCCESS_TEXT)
      } catch (caught) {
        setError(String(caught?.message ?? caught))
        setStatus(null)
      } finally {
        setBusy(false)
      }
    }
    const remove = async () => {
      if (pendingDelete === null || busy) return
      setBusy(true)
      try {
        const reply = await request(`/sdk-profiles?profileId=${encodeURIComponent(pendingDelete.id)}`, { method: 'DELETE' })
        if (reply?.ok !== true) { setError(failureText(reply)); return }
        const list = Array.isArray(reply.sdkProfiles) ? reply.sdkProfiles : profiles.filter((item) => item.id !== pendingDelete.id)
        if (Array.isArray(reply.sdkProfiles)) setProfiles(reply.sdkProfiles)
        setPendingDelete(null)
        if (selectedId === pendingDelete.id) {
          openerRef.current = null
          setSelectedId(null)
          setDraft(null)
          setEditorOpen(false)
        }
        setError(null)
        setStatus(SUCCESS_TEXT)
      } catch (caught) {
        setError(String(caught?.message ?? caught))
      } finally {
        setBusy(false)
      }
    }

    const textField = (value, onChange, label, key, dataSettings, placeholder = '') => h('label', { key, className: 'rd-field' }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('input', { key: 'input', className: 'rd-input', value, placeholder, 'data-settings': dataSettings, onChange: (event) => onChange(event.target.value) }),
    ])
    const selectField = (value, onChange, label, key, options, dataSettings) => h('label', { key, className: 'rd-field' }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('select', { key: 'select', className: 'rd-input', value, 'data-settings': dataSettings, onChange: (event) => onChange(event.target.value) },
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
    ])
    const switchField = (checked, onChange, label, key, dataSettings) => h('label', { key, className: 'rd-field rd-switch' }, [
      h('input', { key: 'control', type: 'checkbox', checked: checked === true, 'data-settings': dataSettings, onChange: (event) => onChange(event.target.checked === true) }),
      h('span', { key: 'track', className: 'rd-switch__track' }, h('span', { key: 'thumb', className: 'rd-switch__thumb' })),
      h('span', { key: 'label', className: 'rd-switch__label' }, label),
    ])
    const commandRow = (stage) => h('div', { key: `cmd-${stage}`, className: 'rd-field-row', 'data-settings': `sdk-command-${stage}` }, [
      textField(draft[stage].executable, (value) => editDraft({ [stage]: { ...draft[stage], executable: value } }), `${COMMAND_LABELS[stage]}命令`, `${stage}-executable`, `sdk-${stage}-executable`, '命令名或 {字段}'),
      textField(draft[stage].args, (value) => editDraft({ [stage]: { ...draft[stage], args: value } }), '参数', `${stage}-args`, `sdk-${stage}-args`, '参数以空格分隔'),
    ])
    const updateField = (index, patch) => {
      const fields = draft.fields.map((field, at) => (at === index ? { ...field, ...patch } : field))
      editDraft({ fields })
    }
    const moveField = (index, delta) => {
      const target = index + delta
      if (target < 0 || target >= draft.fields.length) return
      const fields = [...draft.fields]
      ;[fields[index], fields[target]] = [fields[target], fields[index]]
      editDraft({ fields })
    }
    const fieldRow = (field, index) => {
      const required = field.requiredFor ?? []
      const detail = []
      if (OPTIONAL_TYPES.includes(field.type)) {
        detail.push(h('div', { key: 'stages', className: 'rd-field-row', 'data-settings': `sdk-field-${index}-stages` },
          STAGES.map((stage) => switchField(required.includes(stage.value), (checked) => updateField(index, {
            requiredFor: checked ? [...required, stage.value] : required.filter((item) => item !== stage.value),
          }), stage.label, `${field.key}-req-${stage.value}`, `sdk-field-${index}-required-${stage.value}`))))
      }
      if (field.type === 'enum' && enumEditKey !== field.key) {
        detail.push(h('button', { key: 'edit', type: 'button', className: 'rd-button', 'data-settings': `sdk-field-${index}-options-edit`, onClick: () => setEnumEditKey(field.key) }, `编辑选项（${parseOptions(field).length}）`))
      }
      if (field.type === 'enum' && enumEditKey === field.key) {
        detail.push(h('label', { key: 'options-edit', className: 'rd-field', 'data-settings': `sdk-field-${index}-options-editor` }, [
          h('span', { key: 'label', className: 'rd-field-label' }, '选项（每行「值|名称|参数」）'),
          h('textarea', { key: 'input', className: 'rd-input', rows: 4, value: field.optionsText ?? '', onChange: (event) => {
            const text = event.target.value
            const previous = parseOptions(field)
            const options = text.split('\n').map((line, at) => optionFromText(line, previous[at] ?? {}))
            updateField(index, { optionsText: text, options })
          } }),
          h('button', { key: 'done', type: 'button', className: 'rd-button', 'data-settings': `sdk-field-${index}-options-done`, onClick: () => setEnumEditKey(null) }, '完成'),
        ]))
      }
      if (field.type === 'switch') {
        detail.push(textField(field.args ?? '', (value) => updateField(index, { args: value }), '开关参数片段', `${field.key}-args`, `sdk-field-${index}-args`, '开启时输出的参数'))
      }
      const tools = h('div', { key: 'tools', className: 'rd-field-row' }, [
        h('button', { key: 'remove-field', type: 'button', className: 'rd-button', 'data-settings': `sdk-field-${index}-remove`, onClick: () => editDraft({ fields: draft.fields.filter((_, at) => at !== index) }) }, '删除字段'),
        h('button', { key: 'up', type: 'button', className: 'rd-button', disabled: index === 0, 'data-settings': `sdk-field-${index}-up`, onClick: () => moveField(index, -1) }, '上移'),
        h('button', { key: 'down', type: 'button', className: 'rd-button', disabled: index === draft.fields.length - 1, 'data-settings': `sdk-field-${index}-down`, onClick: () => moveField(index, 1) }, '下移'),
      ])
      return h('div', { key: field.key, className: 'rd-sdk-field', 'data-sdk-field-key': field.key }, [
        h('div', { key: 'row', className: 'rd-field-row' }, [
          textField(field.id, (value) => updateField(index, { id: value }), '字段名', `${field.key}-id`, `sdk-field-${index}-id`, '稳定 ID'),
          textField(field.name, (value) => updateField(index, { name: value }), '显示名称', `${field.key}-name`, `sdk-field-${index}-name`),
          selectField(field.type, (value) => updateField(index, { type: value, optionsText: '', options: [], args: '' }), '控件', `${field.key}-type`, FIELD_TYPES, `sdk-field-${index}-type`),
          switchField(field.optional === true, (value) => updateField(index, { optional: value }), '可选', `${field.key}-optional`, `sdk-field-${index}-optional`),
        ]),
        ...detail,
        tools,
      ])
    }

    const builtin = profiles.some(item => item.id === selectedId && item.builtin)
    const listRows = profiles.length === 0
      ? h('div', { key: 'empty', className: 'rd-empty', 'data-settings': 'sdk-profiles-empty' }, loaded ? '还没有 SDK 类型定义' : '加载中…')
      : h('ul', { key: 'rows', className: 'rd-settings-list', 'data-settings': 'sdk-profiles-list' }, profiles.map((profile) => h('li', { key: profile.id, className: 'rd-settings-item', 'data-profile-id': profile.id, 'aria-current': profile.id === selectedId ? 'true' : undefined }, [
        h('button', {
          key: 'pick', type: 'button', className: 'rd-settings-name rd-sdk-profile-pick',
          'aria-current': profile.id === selectedId ? 'true' : undefined,
          'aria-expanded': editorOpen && selectedId === profile.id ? 'true' : 'false',
          'aria-controls': 'rd-sdk-profile-editor',
          'data-settings': `sdk-profile-${profile.id}`, onClick: (event) => select(profile, event.currentTarget),
        }, `${profile.name || profile.id} · ${profile.builtin ? '内置' : profile.id}`),
        profile.builtin ? null : h('button', { key: 'delete', type: 'button', className: 'rd-button rd-icon-button rd-delete', title: `删除 SDK 类型 ${profile.name || profile.id}`, 'aria-label': `删除 SDK 类型 ${profile.name || profile.id}`, disabled: busy, 'data-settings': `sdk-profile-delete-${profile.id}`, onClick: () => setPendingDelete(profile) }, toolIcon?.('trash') ?? '删除'),
      ])))
    const confirm = pendingDelete === null ? null : h('div', { key: 'confirm', className: 'rd-confirm', role: 'alertdialog', 'aria-label': '删除 SDK 类型', 'data-settings': 'sdk-profile-delete-confirm' }, [
      h('div', { key: 'text', className: 'rd-confirm__text' }, `确认删除 SDK 类型「${pendingDelete.name || pendingDelete.id}」？已保存的运行配置会保留，之后仍可修复。`),
      h('div', { key: 'actions', className: 'rd-confirm__actions' }, [
        h('button', { key: 'delete', type: 'button', className: 'rd-button rd-button-primary', disabled: busy, 'data-settings': 'sdk-profile-delete-confirm-button', onClick: () => void remove() }, '确认删除'),
        h('button', { key: 'cancel', type: 'button', className: 'rd-button', disabled: busy, onClick: () => setPendingDelete(null) }, '取消'),
      ]),
    ])
    const editorActions = draft === null ? null : h('div', { key: 'actions', className: 'rd-field-row rd-settings-editor__actions' }, [
      h('button', { key: 'copy', type: 'button', className: 'rd-button', disabled: busy || loaded === false, 'data-settings': 'sdk-profile-copy', onClick: copyProfile }, '复制'),
      h('button', { key: 'delete', type: 'button', className: 'rd-button rd-delete', disabled: busy || builtin || selectedId === null || loaded === false, 'data-settings': 'sdk-profile-delete', onClick: () => {
        const profile = profiles.find((item) => item.id === selectedId)
        if (profile !== undefined) setPendingDelete(profile)
      } }, '删除类型'),
      h('button', { key: 'cancel', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'sdk-profile-cancel', onClick: closeEditor }, '取消'),
      builtin ? null : h('button', { key: 'save', type: 'button', className: 'rd-button rd-button-primary', disabled: busy, 'data-settings': 'sdk-profile-save', onClick: () => void save() }, toolIcon?.('save') ?? '保存', '保存类型'),
    ])
    const form = draft === null ? h('div', { key: 'form-empty', className: 'rd-empty' }, '选择类型查看命令，或复制后自定义') : h('div', { key: 'form-wrap', className: 'rd-sdk-profile-form' }, [
      h('fieldset', { key: 'form', className: 'rd-new-target', disabled: builtin, 'data-settings': 'sdk-profile-form' }, [
        builtin ? h('div', { key: 'readonly', className: 'rd-settings-hint' }, '内置模板只读，点击「复制」可自定义。') : null,
        h('div', { key: 'head', className: 'rd-field-row' }, [
          textField(draft.name, (value) => editDraft({ name: value }), '名称', 'name', 'sdk-profile-name', '如 Go'),
          textField(draft.id, (value) => editDraft({ id: value }), '稳定 ID', 'id', 'sdk-profile-id', '如 go'),
        ]),
        commandRow('version'),
        commandRow('run'),
        commandRow('build'),
        h('div', { key: 'fields', className: 'rd-sdk-fields', 'data-settings': 'sdk-profile-fields' }, [
          ...draft.fields.map((field, index) => fieldRow(field, index)),
          h('button', { key: 'add-field', type: 'button', className: 'rd-button', 'data-settings': 'sdk-field-add', onClick: () => editDraft({ fields: [...draft.fields, { ...clone(DEFAULT_FIELD), key: fieldKey(), source: {}, requiredFor: [] }] }) }, '添加字段'),
        ]),
        error === null ? null : h('div', { key: 'error', className: 'rd-warn', role: 'alert', 'data-settings': 'sdk-profile-error', title: fieldErrorKey ?? '' }, error),
        status === null ? null : h('div', { key: 'status', className: 'rd-settings-hint', role: 'status', 'data-settings': 'sdk-profile-status' }, status),
      ]),
      editorActions,
    ])
    const editorVisible = editorOpen && draft !== null
    const editorTitle = builtin ? '查看内置类型' : selectedId === null ? '新建类型' : '编辑类型'
    useEffect(() => {
      if (!editorVisible) {
        const opener = openerRef.current
        openerRef.current = null
        if (opener?.isConnected) opener.focus()
        return
      }
      const editor = editorRef.current
      if (editor === null) return
      const disabled = editor.querySelector('fieldset[disabled]') !== null
      const first = disabled ? null : editor.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
      const title = editor.querySelector('.rd-settings-editor__title')
      ;(first ?? title ?? editor).focus()
    }, [editorVisible, focusTick])
    return h('div', { className: 'rd-sdk-profiles', 'data-settings': 'sdk-profiles' }, [
      h('div', { key: 'intro', className: 'rd-settings-hint' }, '类型定义决定新建运行配置时可选的语言与表单字段；修改会立即用于之后的新建与编辑。'),
      loadError === null ? null : h('div', { key: 'load-error', className: 'rd-warn', role: 'alert', 'data-settings': 'sdk-profile-load-error' }, loadError),
      h('div', { key: 'management', className: 'rd-settings-management' }, [
        h('section', { key: 'list', className: 'rd-settings-column rd-settings-card', 'data-settings': 'sdk-profiles-section' }, [
          h('div', { key: 'head', className: 'rd-settings-section-head' }, [
            h('div', { key: 'heading', className: 'rd-settings-heading' }, [
              h('h3', { key: 'title', className: 'rd-settings-title' }, '已有类型'),
              h('span', { key: 'count', className: 'rd-settings-count' }, `${profiles.length} 项`),
            ]),
            h('button', { key: 'add', type: 'button', className: editorVisible ? 'rd-button' : 'rd-button rd-button-primary', disabled: busy || loaded === false, 'data-settings': 'sdk-profile-add', 'aria-expanded': editorVisible ? 'true' : 'false', 'aria-controls': 'rd-sdk-profile-editor', onClick: (event) => addProfile(event.currentTarget) }, toolIcon?.('add') ?? '+', '新增类型'),
          ]),
          listRows,
          confirm,
        ]),
        h('section', { key: 'form', id: 'rd-sdk-profile-editor', ref: editorRef, tabIndex: -1, className: 'rd-settings-column rd-settings-editor', 'data-settings': 'sdk-profile-editor', hidden: editorVisible === false, 'aria-label': editorTitle }, [
          h('div', { key: 'head', className: 'rd-settings-editor__head' }, [
            h('h3', { key: 'title', tabIndex: -1, className: 'rd-settings-editor__title' }, editorTitle),
            h('button', { key: 'cancel', type: 'button', className: 'rd-icon-button', title: '关闭类型编辑', 'aria-label': '关闭类型编辑', disabled: busy, 'data-settings': 'sdk-profile-editor-close', onClick: closeEditor }, toolIcon?.('close') ?? '关闭'),
          ]),
          form,
        ]),
      ]),
    ])
  }
}

// 复制出的稳定 ID:原 ID 已被占用时依次加序号,不覆盖现有定义
const nextCopyId = (id, profiles) => {
  const base = `${id}-copy`
  if (profiles.some((item) => item.id === base) === false) return base
  let index = 2
  while (profiles.some((item) => item.id === `${base}-${index}`)) index += 1
  return `${base}-${index}`
}
