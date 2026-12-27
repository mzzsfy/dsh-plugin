// SDK 字段表单的渲染层:按 SDK 类型定义生成控件,只画字段、把编辑手势回传。
// 字段类型:text / path / args / enum / switch。
// 可选项(optional)折叠在「添加运行选项」里,已有值自动展现;折叠不清值。
// 目标切换只改 targetId,字段结构、值与会话整体由父层 nextValues 保留,本层不读目标。

import { formatArguments, parseArguments } from './model/argument-line.js'

const ENUM_PROMPT = '请选择'
const ADD_OPTION_LABEL = '添加运行选项'
// 枚举字段草稿里的值可能来自已删除的选项:以禁用项呈现,值不丢,但只能重选现存选项
const STALE_ENUM_LABEL = '当前选项不可用，请重选'

// 单值字段的显示串:缺省、null、非字符串都按未填写展示
const textOf = (value) => (typeof value === 'string' ? value : '')

export function createSdkFields({ h, hooks, ArgumentsInput } = {}) {
  const useState = hooks?.useState

  // 布尔开关:结构按插件 client 规约
  // label.rd-switch > input[type="checkbox"] + .rd-switch__track > .rd-switch__thumb + .rd-switch__label
  function SwitchControl({ fieldId, label, value, disabled, onToggle }) {
    return h('label', { className: 'rd-editor__field rd-switch' }, [
      h('input', {
        key: 'control',
        type: 'checkbox',
        checked: value === true,
        disabled,
        'data-field': fieldId,
        'aria-label': label,
        onChange: (event) => onToggle(event.currentTarget.checked === true),
      }),
      h('span', { key: 'track', className: 'rd-switch__track' }, h('span', { key: 'thumb', className: 'rd-switch__thumb' })),
      h('span', { key: 'label', className: 'rd-switch__label' }, label),
    ])
  }
  // 枚举下拉:选项即字段声明的 options;选中值不在选项里时保留为禁用项
  function EnumControl({ field, value, disabled, onPick }) {
    const known = field.options.some((option) => option.value === value)
    const children = [h('option', { key: '__empty', value: '' }, ENUM_PROMPT)]
    for (const option of field.options) {
      children.push(h('option', { key: option.value, value: option.value }, option.name ?? option.value))
    }
    if (value !== '' && known === false) {
      children.push(h('option', { key: '__stale', value, disabled: true }, STALE_ENUM_LABEL))
    }
    return h('select', {
      className: 'rd-editor__select',
      value,
      disabled,
      'data-field': field.id,
      'aria-label': field.name,
      onChange: (event) => onPick(event.currentTarget.value),
    }, children)
  }

  // 单个字段的控件:非开关字段回传控件节点;onChange 只回传本字段新值
  function FieldControl({ field, value, disabled, textProps, onChange }) {
    if (field.type === 'switch') {
      return h(SwitchControl, {
        fieldId: field.id,
        label: field.name,
        value: value === true,
        disabled,
        onToggle: onChange,
      })
    }
    if (field.type === 'enum') {
      return h(EnumControl, {
        field,
        value: textOf(value),
        disabled,
        onPick: onChange,
      })
    }
    if (field.type === 'args') {
      return h(ArgsInput, {
        key: 'control',
        className: 'rd-editor__input',
        value,
        ...textProps,
        spellCheck: false,
        placeholder: field.placeholder ?? undefined,
        'data-field': field.id,
        'aria-label': field.name,
        onChange,
      })
    }
    // text / path 用同一种文本输入
    return h('input', {
      key: 'control',
      className: 'rd-editor__input',
      type: 'text',
      value: textOf(value),
      ...textProps,
      spellCheck: false,
      placeholder: field.placeholder ?? undefined,
      'data-field': field.id,
      'aria-label': field.name,
      onChange: (event) => onChange(event.currentTarget.value),
    })
  }

  function FieldRow({ field, value, disabled, textProps, onChange }) {
    if (field.type === 'switch') {
      return h(FieldControl, { field, value, disabled, onChange })
    }
    return h('label', { className: 'rd-editor__field' }, [
      h('span', { key: 'label', className: 'rd-editor__field-label' }, field.name),
      h(FieldControl, { key: 'control', field, value, disabled, textProps, onChange }),
    ])
  }
  // args 输入:受控文本,由 ArgumentsInput 保留输入中的原文;提交时解析成参数数组
  function ArgsInput({ value, onChange, ...props }) {
    const Control = ArgumentsInput ?? 'input'
    return h(Control, {
      ...props,
      value: formatArguments(Array.isArray(value) ? value : []),
      onChange: (event) => onChange(parseArguments(event.currentTarget.value)),
    })
  }

  return function SdkFields({ profile, values, onChange, disabled, textProps = { disabled } }) {
    const fields = Array.isArray(profile?.fields) ? profile.fields : []
    const current = values && typeof values === 'object' && !Array.isArray(values) ? values : {}
    const [visible, setVisible] = useState({})
    const children = []
    const hiddenOptional = []
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index]
      const optional = field.optional === true
      const hasValue = current[field.id] !== undefined && current[field.id] !== null
      const open = visible[field.id] === true
      if (optional && field.type !== 'switch' && hasValue === false && open === false) {
        hiddenOptional.push(field)
        continue
      }
      children.push(h(FieldRow, {
        key: field.id,
        field,
        value: current[field.id],
        disabled,
        textProps,
        onChange: (value) => onChange({ ...current, [field.id]: value }),
      }))
    }
    if (hiddenOptional.length > 0) {
      children.push(h('select', {
        key: 'add-optional',
        className: 'rd-editor__select',
        value: '',
        disabled,
        'aria-label': ADD_OPTION_LABEL,
        'data-role': 'sdk-add-optional',
        onChange: (event) => {
          const id = event.currentTarget.value
          if (id === '') return
          setVisible((previous) => ({ ...previous, [id]: true }))
        },
      }, [h('option', { key: '__add', value: '' }, ADD_OPTION_LABEL), ...hiddenOptional.map((field) => h('option', { key: field.id, value: field.id }, field.name))]))
    }
    return h('div', { className: 'rd-editor__sdk-fields', 'data-role': 'sdk-fields' }, children)
  }
}
