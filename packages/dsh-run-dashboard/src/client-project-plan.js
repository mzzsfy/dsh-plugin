const MODES = { auto: '自动', direct: '项目文件直接运行' }
const GO_MODES = { auto: MODES.auto, local: '在本机构建' }
const STRATEGIES = { local: '在本机构建后交付', direct: MODES.direct, shared: '共享项目目录' }
const POLICIES = { auto: '自动', always: '每次启动', manual: '手动', off: '禁用' }
const POLICY_HELP = {
  auto: '监听文件、命令、环境变化或依赖缺失时重新初始化。',
  always: '每次启动前执行初始化命令。',
  manual: '仅在请求重新初始化后的下一次启动执行。',
  off: '启动时不执行初始化命令。',
}
const PROGRESS = { read: '读取中…', preview: '预览中…', confirm: '确认中…', reinit: '正在安排初始化…', disable: '正在关闭…' }
const lines = text => text.split(/\r?\n/).filter(line => line.trim())
const initFields = init => ({ ...init, watch: init.watch.join('\n') })

export function formatMappingBytes(bytes) {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function formOf(plan, modes, remote) {
  return {
    // 自动识别的根不是用户授权遍历的显式根。
    mode: Object.hasOwn(modes, plan?.mode) ? plan.mode : 'auto', root: plan?.inputRoot ?? '',
    extras: remote && plan ? plan.extras.join('\n') : '', exclude: remote && plan ? plan.exclude.join('\n') : '',
    initOverride: !plan?.stale && plan?.initOverride === true,
    init: plan && !plan.stale ? initFields(plan.init) : null,
  }
}

function validResponse(action, plan, remote) {
  if (plan === null) return action === 'read' || action === 'disable'
  const text = value => typeof value === 'string' && value.trim() !== ''
  if (!text(plan?.revision) || !text(plan.destination) || typeof plan.root !== 'string') return false
  if (!Object.hasOwn(STRATEGIES, plan.strategy) || !Object.hasOwn(POLICIES, plan.init?.policy)) return false
  if (!Array.isArray(plan.paths) || !plan.paths.every(text) || !Number.isFinite(plan.bytes) || typeof plan.init.command !== 'string') return false
  if (plan.stale) return action === 'read'
  if (!remote) return plan.strategy === 'shared'
  return plan.strategy === 'local' ? text(plan.artifact) : plan.strategy === 'direct' && plan.paths.length > 0
}

function inputOf({ mode, root, extras, exclude, init, initOverride }) {
  const input = { mode, root, extras: lines(extras), exclude: lines(exclude) }
  if (initOverride) input.init = { ...init, watch: lines(init.watch) }
  return input
}

function resultNode(h, plan, pending) {
  const shared = plan.strategy === 'shared'
  const local = plan.strategy === 'local'
  return h('div', { className: 'rd-editor__field', 'data-role': 'project-plan-result' },
    h('strong', null, `${pending ? '预览' : '当前方案'}：${STRATEGIES[plan.strategy]}`),
    h('span', null, `项目根：${plan.root || '.'}`),
    h('span', null, `目标：${plan.destination}`),
    h('span', null, `初始化：${POLICIES[plan.init.policy]}`),
    plan.init.policy !== 'off' ? h('code', { className: 'rd-editor__scan-command' }, plan.init.command) : null,
    shared ? h('span', { className: 'rd-editor__field-help' }, '目标可见共享目录内的全部内容，不按文件清单隔离。')
      : h('div', { className: 'rd-editor__field' },
        local ? h('span', null, `产物：${plan.artifact}（尚未生成，启动时在本机生成）`) : null,
        h('span', { className: 'rd-editor__field-help' },
          `${pending ? '确认后，' : ''}启动时仅上传${local ? '产物和下列资源' : '以下文件'}到独立副本。新增文件需重新确认。`),
        h('span', null, `${local ? '外置资源：' : ''}${plan.paths.length} 个文件，共 ${formatMappingBytes(plan.bytes)}`),
        plan.paths.length ? h('ul', { className: 'rd-editor__scan-command', style: { maxHeight: '12em', overflow: 'auto', margin: 0 } },
          plan.paths.map(path => h('li', { key: path }, path))) : null))
}

// 运行方案独立于配置草稿；只由用户展开或操作时读取、写入。
export function createProjectPlan(h, hooks) {
  return function ProjectPlan({ config, target, blocked, onChange }) {
    const { configId, sdkProfileId, command, args } = config
    const remote = target?.type === 'ssh' || target?.type === 'docker-remote'
    const go = sdkProfileId ? sdkProfileId === 'go' : command === 'go' && args[0] === 'run' && args[1] === '.'
    const modes = remote && go ? GO_MODES : MODES
    const [open, setOpen] = hooks.useState(false)
    const [plan, setPlan] = hooks.useState(null)
    const [form, setForm] = hooks.useState(null)
    const [preview, setPreview] = hooks.useState(null)
    const [busy, setBusy] = hooks.useState(null)
    const [error, setError] = hooks.useState(null)
    const [editing, setEditing] = hooks.useState(false)
    const pending = hooks.useRef(null)

    async function request(action, input) {
      if (blocked || pending.current) return
      if (input?.init?.watch.some(path => path.startsWith('/') || path.includes('\\') || path.includes(':') || path.split('/').includes('..'))) {
        setError({ text: '监听文件必须相对项目根，不能使用绝对路径或上级目录。' })
        return
      }
      const body = { action, configId, targetId: target?.targetId ?? null, ...input }
      pending.current = body
      setError(null)
      setBusy(action)
      setPreview(null)
      if (action === 'read') {
        setForm(null)
        setPlan(null)
      }
      try {
        const result = await onChange(body)
        if (pending.current !== body) return
        if (result?.ok === false) {
          setError({ text: result.detail || result.message || '操作失败，请重试。', corrupt: result.reason === 'project-corrupt' })
          return
        }
        if (result?.ok !== true || !validResponse(action, result.plan, remote)) throw new Error('方案响应不完整')
        const next = formOf(result.plan, modes, remote)
        if (action === 'preview') {
          // 建议回填不改变本次授权输入；确认必须重放预览时的原始字段。
          setForm({ ...form, init: next.init, initOverride: next.initOverride })
          setPreview({ plan: result.plan, input })
          setEditing(true)
        } else {
          setPlan(result.plan)
          setForm(next)
          setEditing(false)
        }
      } catch {
        if (pending.current !== body) return
        if (action === 'preview') setError({ text: '无法获取完整方案，请重新预览。' })
        else {
          setPlan(null)
          setForm(null)
          setError({ text: action === 'read' ? '无法读取方案，请重试。' : '操作结果未知，请重新读取方案后核对。' })
        }
      } finally {
        if (pending.current === body) {
          pending.current = null
          setBusy(null)
        }
      }
    }

    function edit(patch) {
      setForm({ ...form, ...patch })
      setPreview(null)
      setEditing(true)
      setError(null)
    }

    function field(name, label, options, multiline = false) {
      const isInit = Object.hasOwn(form.init ?? {}, name)
      const props = {
        className: `rd-editor__${options ? 'select' : multiline ? 'textarea' : 'input'}`,
        'data-role': `project-plan-${name}`, value: isInit ? form.init[name] : form[name], disabled: !!busy,
        onChange: event => {
          const value = event.currentTarget.value
          if (isInit) edit({ init: { ...form.init, [name]: value }, initOverride: true })
          else edit({ [name]: value, init: form.initOverride ? form.init : null })
        },
      }
      return h('label', { className: 'rd-editor__field' },
        h('span', { className: 'rd-editor__field-label' }, label),
        options ? h('select', props, Object.entries(options).map(([value, text]) => h('option', { key: value, value }, text)))
          : h(multiline ? 'textarea' : 'input', { ...props, spellCheck: false }))
    }

    const action = (name, label, run) => h('button', {
      type: 'button', className: 'rd-button', 'data-role': `project-plan-${name}`, disabled: !!busy,
      onClick: run ?? (() => void request(name)),
    }, label)
    const status = plan?.stale ? '需重新确认' : editing ? '修改尚未生效' : plan ? '已启用' : ''
    const current = plan && !plan.stale && !editing
    const result = preview?.plan ?? (current ? plan : null)
    return h('details', {
      className: 'rd-editor__section', 'data-section': 'project-plan', open,
      onToggle: event => {
        setOpen(event.currentTarget.open)
        if (event.currentTarget.open) void request('read')
        // 收起后读响应作废，写请求继续单飞，避免重开时重复提交。
        else if (['read', 'preview'].includes(pending.current?.action)) {
          pending.current = null
          setBusy(null)
        }
      },
    },
    h('summary', { className: 'rd-editor__section-title', 'data-role': 'project-plan-toggle' },
      `运行文件与初始化${status ? ` · ${status}` : ''}`),
    open && blocked ? h('span', { className: 'rd-editor__field-help' }, blocked) : null,
    open && form ? h('div', { className: 'rd-editor__field' },
      h('span', { className: 'rd-editor__field-help' }, remote ? '仅用于当前配置，优先于环境级手动上传。' : '仅用于当前配置，共享项目目录，不上传文件。'),
      plan?.stale ? h('span', { role: 'alert' }, '配置或文件范围已变化，需重新预览确认。') : null,
      current && plan.force ? h('span', { role: 'status' }, '下次启动将重新初始化。') : null,
      field('mode', '运行方式', modes),
      field('root', '项目根（相对工作区，留空自动识别）'),
      remote ? field('extras', '补充文件（相对工作区，每行一个）', null, true) : null,
      remote ? field('exclude', '项目内排除规则（每行一条）', null, true) : null,
      plan?.stale && plan.initOverride && !form.init ? h('div', { className: 'rd-editor__field' },
        h('span', { className: 'rd-editor__field-help' }, `原自定义设置（${POLICIES[plan.init.policy]}）未沿用，默认重新获取建议。`),
        h('code', { className: 'rd-editor__scan-command' }, plan.init.command),
        h('div', { className: 'rd-field-row' }, action('reuse-init', '沿用原初始化设置',
          () => edit({ init: initFields(plan.init), initOverride: true })))) : null,
      form.init ? h('div', { className: 'rd-editor__field' },
        h('div', { className: 'rd-editor__env-head' },
          h('span', { className: 'rd-editor__field-help' }, form.initOverride ? '自定义初始化' : '模板建议'),
          form.initOverride ? action('reset-init', '恢复初始化建议', () => edit({ init: null, initOverride: false })) : null),
        field('policy', '初始化策略', POLICIES),
        h('span', { className: 'rd-editor__field-help' }, POLICY_HELP[form.init.policy]),
        field('command', '初始化命令（在项目根执行）', null, true),
        field('watch', '监听文件（相对项目根，每行一个）', null, true))
        : h('span', { className: 'rd-editor__field-help' }, '预览后可调整初始化建议。预览不会上传文件或执行命令。'),
      plan && !editing && target?.projectMapping?.paths?.length ? h('span', { className: 'rd-editor__field-help' },
        '关闭后，当前配置将改用环境级手动上传清单。') : null,
      h('div', { className: 'rd-field-row' },
        action('preview', '预览方案', () => void request('preview', inputOf(form))),
        current && !plan.force && plan.init.policy !== 'off' ? action('reinit', '下次启动重新初始化') : null,
        plan && !editing ? action('disable', '关闭本配置方案') : null,
        plan && editing ? action('cancel', '取消修改', () => {
          setForm(formOf(plan, modes, remote)); setEditing(false); setPreview(null); setError(null)
        }) : null),
      result ? resultNode(h, result, !!preview) : null,
      preview ? h('div', { className: 'rd-field-row' }, action('confirm', '确认启用',
        () => void request('confirm', { ...preview.input, revision: preview.plan.revision }))) : null) : null,
    open && busy ? h('span', { role: 'status', className: 'rd-editor__field-help' }, PROGRESS[busy]) : null,
    open && error ? h('div', { role: 'alert', className: 'rd-field-row', 'data-role': 'project-plan-error' }, error.text,
      !form ? action('retry', '重新读取', () => void request('read')) : null,
      !form && error.corrupt ? action('disable', '关闭损坏的配置方案') : null) : null)
  }
}
