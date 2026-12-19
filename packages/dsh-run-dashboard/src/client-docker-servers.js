// Docker 服务器选择与别名管理(UI-05/06):只做表单与接口手势,不承载执行逻辑。
// 数据面:GET /docker-servers、POST /docker-servers、DELETE /docker-servers?serverId=。

const selectionOptions = (candidates, current) => {
  const list = []
  for (const value of [...candidates, current]) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text !== '' && list.includes(text) === false) list.push(text)
  }
  return list
}

export const DOCKER_TARGET_TYPE = 'docker'
export const DOCKER_WORK_DEFAULT = '/work'

export function dockerServersOf(reply) {
  if (reply?.ok !== true || Array.isArray(reply.servers) === false) return []
  return reply.servers.filter(item => item !== null && typeof item === 'object' && typeof item.serverId === 'string' && item.serverId.trim() !== '')
}

export function dockerServerOptions(servers, current) {
  const candidates = (Array.isArray(servers) ? servers : [])
    .filter(item => item !== null && typeof item === 'object' && typeof item.serverId === 'string')
    .map(item => item.serverId)
  return selectionOptions(candidates, current)
}

export function dockerServerLabelOf(server) {
  if (server === null || typeof server !== 'object') return ''
  const name = typeof server.name === 'string' && server.name.trim() !== '' ? server.name.trim() : server.serverId
  if (server.transport === 'ssh' && typeof server.sshHost === 'string' && server.sshHost.trim() !== '') return `${name} · SSH ${server.sshHost.trim()}`
  return name
}

export function dockerServerPayloadOf(draft) {
  const name = String(draft?.name ?? '').trim()
  const sshHost = String(draft?.sshHost ?? '').trim()
  return { name, transport: 'ssh', sshHost }
}

export function dockerServerValidationOf(draft) {
  const name = String(draft?.name ?? '').trim()
  const sshHost = String(draft?.sshHost ?? '').trim()
  if (name === '') return { ok: false, field: 'name', text: '请先填写服务器名称' }
  if (sshHost === '') return { ok: false, field: 'sshHost', text: '请先填写 SSH 连接别名' }
  return { ok: true }
}

export function dockerServerFailureText(reply) {
  const reason = typeof reply?.reason === 'string' ? reply.reason.trim() : ''
  const field = reply?.field
  if (field === 'name') return '服务器名称不合法'
  if (field === 'sshHost') return 'SSH 连接别名不合法'
  if (reason !== '') return reason
  return 'Docker 服务器操作失败，请重试'
}

export function dockerTargetPayloadOf(draft) {
  const payload = { type: DOCKER_TARGET_TYPE }
  for (const key of ['name', 'serverId', 'image', 'cwd', 'ports', 'volumes']) {
    const value = draft?.[key]
    if (Array.isArray(value)) {
      if (value.length > 0) payload[key] = value
      continue
    }
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text !== '') payload[key] = text
    else if (key === 'cwd') payload[key] = DOCKER_WORK_DEFAULT
  }
  if (payload.cwd === undefined) payload.cwd = DOCKER_WORK_DEFAULT
  return payload
}

// Docker 服务器管理器:由设置页在表单「管理」按钮下挂载;只有 SSR 的客户端与接口由外部注入。
export function createDockerServers({ h, hooks, request, toolIcon }) {
  const { useState, useCallback } = hooks
  const field = (key, label, value, onChange, options = {}) => h('label', { key, className: 'rd-field', title: options.title ?? '' }, [
    h('span', { key: 'label', className: 'rd-field-label' }, label),
    h('input', {
      key: 'input',
      className: 'rd-input',
      value,
      placeholder: options.placeholder ?? '',
      disabled: options.disabled ?? false,
      'data-settings': options.dataSettings,
      onChange: (event) => onChange(event.target.value),
    }),
  ])
  const ownServersOf = (reply) => (Array.isArray(reply?.servers) ? dockerServersOf(reply) : null)
  return function DockerServersManager({ servers: initialServers = [], selectedId = '', onClose, onChanged }) {
    const initial = Array.isArray(initialServers) ? initialServers : []
    const [servers, setServers] = useState(initial)
    const [selected, setSelected] = useState(
      initial.some(item => item.serverId === selectedId) ? selectedId : (initial[0]?.serverId ?? ''),
    )
    const [draft, setDraft] = useState(() => {
      const found = initial.find(item => item.serverId === selected)
      return { name: found?.name ?? '', sshHost: found?.sshHost ?? '' }
    })
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    const builtin = selected === 'local'

    const pick = (serverId) => {
      const found = servers.find(item => item.serverId === serverId)
      setSelected(serverId)
      setDraft({ name: found?.name ?? '', sshHost: found?.sshHost ?? '' })
      setError(null)
      onChanged?.(servers, serverId)
    }

    const add = () => {
      setSelected('')
      setDraft({ name: '', sshHost: '' })
      setError(null)
    }

    const submit = useCallback(async (run) => {
      setBusy(true)
      try { await run() } catch (caught) { setError(String(caught?.message ?? caught)) } finally { setBusy(false) }
    }, [])

    const save = useCallback(() => submit(async () => {
      const valid = dockerServerValidationOf(draft)
      if (valid.ok !== true) { setError(valid.text); return }
      const server = dockerServerPayloadOf(draft)
      const saved = await request('/docker-servers', { method: 'POST', body: JSON.stringify({ server }) })
      if (saved?.ok !== true) { setError(dockerServerFailureText(saved)); return }
      const list = ownServersOf(saved)
      if (list === null) {
        setError('服务器列表未返回，请重新打开管理器加载')
        return
      }
      setServers(list)
      const savedId = typeof saved.serverId === 'string' && saved.serverId !== '' ? saved.serverId : (selected || list[0]?.serverId || '')
      const found = list.find(item => item.serverId === savedId)
      setSelected(savedId)
      setDraft({ name: found?.name ?? server.name, sshHost: found?.sshHost ?? server.sshHost })
      setError(null)
      onChanged?.(list, savedId)
    }), [request, draft, selected, submit, onChanged])

    const remove = useCallback(() => submit(async () => {
      if (selected === '') return
      const reply = await request(`/docker-servers?serverId=${encodeURIComponent(selected)}`, { method: 'DELETE' })
      if (reply?.ok !== true) { setError(dockerServerFailureText(reply)); return }
      const list = ownServersOf(reply)
      if (list === null) {
        setError('服务器列表未返回，请重新打开管理器加载')
        return
      }
      setServers(list)
      setSelected('')
      setDraft({ name: '', sshHost: '' })
      setError(null)
      onChanged?.(list, '')
    }), [request, selected, submit, onChanged])

    const rows = servers.length === 0 ? h('div', { key: 'empty', className: 'rd-empty', 'data-settings': 'docker-servers-empty' }, '还没有 Docker 服务器') : h('ul', { key: 'rows', className: 'rd-settings-list', 'data-settings': 'docker-servers-list' },
      servers.map(item => h('li', { key: item.serverId, className: 'rd-settings-item', 'data-docker-server-id': item.serverId }, [
        h('button', {
          key: 'pick', type: 'button', className: 'rd-settings-name',
          'data-settings': `docker-server-${item.serverId}`,
          'aria-current': selected === item.serverId ? 'true' : undefined,
          onClick: () => pick(item.serverId),
        }, dockerServerLabelOf(item)),
      ])))
    return h('div', { className: 'rd-settings-management', 'data-settings': 'docker-servers' }, [
      h('section', { key: 'list', className: 'rd-settings-column' }, [
        h('div', { key: 'head', className: 'rd-field-row' }, [
          h('h3', { key: 'title', className: 'rd-settings-title' }, 'Docker 服务器'),
          h('button', { key: 'new', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'docker-server-new', onClick: add }, toolIcon?.('add') ?? '+', '新增'),
        ]),
        rows,
      ]),
      h('section', { key: 'form', className: 'rd-settings-column' }, [
        h('h3', { key: 'title', className: 'rd-settings-title' }, '连接'),
        field('name', '名称', draft.name, value => { setDraft(previous => ({ ...previous, name: value })); setError(null) }, { placeholder: '如 研发引擎', disabled: builtin || busy, dataSettings: 'docker-server-name' }),
        builtin ? null : field('sshHost', 'SSH 连接别名', draft.sshHost, value => { setDraft(previous => ({ ...previous, sshHost: value })); setError(null) }, { placeholder: '如 dev-server', disabled: busy || selected !== '', dataSettings: 'docker-server-ssh-host' }),
        h('div', { key: 'note', className: 'rd-settings-hint' }, builtin ? '本机连接由系统提供，不能编辑或删除。' : '使用 SSH 连接别名。如需更换主机，请新增服务器。'),
        error === null ? null : h('div', { key: 'error', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-server-error' }, error),
        h('div', { key: 'actions', className: 'rd-field-row' }, [
          h('button', { key: 'save', type: 'button', className: 'rd-button rd-button-primary', disabled: busy || builtin, 'data-settings': 'docker-server-save', onClick: () => void save() }, toolIcon?.('save'), '保存'),
          h('button', { key: 'remove', type: 'button', className: 'rd-button rd-delete', disabled: busy || builtin || selected === '', 'data-settings': 'docker-server-remove', onClick: () => {
            if (selected !== '') void remove()
          } }, toolIcon?.('trash') ?? '删除', '删除服务器'),
          h('button', { key: 'cancel', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'docker-server-close', onClick: () => onClose?.() }, '取消'),
        ]),
      ]),
    ])
  }
}
