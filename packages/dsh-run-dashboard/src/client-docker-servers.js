// Docker 服务器选择与连接管理(UI-05/06):只做表单与接口手势,不承载执行逻辑。
// 数据面:GET /docker-servers、POST /docker-servers、POST /docker-servers/test、DELETE /docker-servers?serverId=。
// 密钥路径留空时由 OpenSSH 选用默认密钥。仅填写主机时沿用系统配置，不写入显式连接身份。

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

// 本机引擎不依赖 SSH 目录。下拉值沿用内建连接标识，类型用于探测和识别已保存的目标。
export const WINDOWS_ENGINES = Object.freeze([
  { serverId: 'wslc', type: 'wslc', label: 'WSLC' },
  { serverId: 'local', type: 'docker-local', label: 'Docker Desktop' },
  { serverId: 'docker-wsl', type: 'docker-wsl', label: 'WSL Docker' },
])

export const SSH_AUTH_PASSWORD = 'password'
export const SSH_AUTH_KEY = 'key'
export const SSH_AUTH_AGENT = 'agent'
export const SSH_AUTH_MODES = Object.freeze([SSH_AUTH_KEY, SSH_AUTH_PASSWORD, SSH_AUTH_AGENT])
export const SSH_AUTH_LABELS = Object.freeze({
  [SSH_AUTH_PASSWORD]: '密码',
  [SSH_AUTH_KEY]: '密钥',
  [SSH_AUTH_AGENT]: 'ssh-agent',
})

export const SSH_PORT_DEFAULT = 22
export const SSH_PORT_MIN = 1
export const SSH_PORT_MAX = 65535

// 指纹随连接身份失效:地址、端口、用户任一变化,已信任的指纹作废
const FINGERPRINT_IDENTITY_KEYS = Object.freeze(['sshHost', 'port', 'username'])
// 测试结论随连接要素失效:凭据或身份一变,旧的成功/失败状态不再成立
const TEST_INVALIDATING_KEYS = Object.freeze(['auth', 'sshHost', 'port', 'username', 'password', 'identityFile', 'certificateFile'])

const SSH_AUTH_HINTS = Object.freeze({
  [SSH_AUTH_PASSWORD]: '密码由 DSH 宿主凭据服务保管；首次连接先核对主机指纹；保存后留空可复用。',
  [SSH_AUTH_KEY]: '私钥和证书须位于 DSH 所在主机。加密私钥请先用 ssh-agent 解锁。',
  [SSH_AUTH_AGENT]: '凭据来自 DSH 所在主机的 ssh-agent，主机由系统 OpenSSH 按已知主机校验。',
})

export function sshAuthOf(server) {
  const auth = server?.auth
  return SSH_AUTH_MODES.includes(auth) ? auth : SSH_AUTH_KEY
}

// 仅主机名的连接与显式用户名的连接有不同的持久化 ID，编辑时不能互相转换。
function usesHostConfig(draft) {
  return sshAuthOf(draft) === SSH_AUTH_KEY && ['username', 'port', 'identityFile', 'certificateFile']
    .every(field => String(draft?.[field] ?? '').trim() === '')
}

// 端口草稿转载荷数字:空文本落默认端口,非整数或越界给 null
export function sshPortPayloadOf(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return SSH_PORT_DEFAULT
  const port = Number(raw)
  if (Number.isInteger(port) === false || port < SSH_PORT_MIN || port > SSH_PORT_MAX) return null
  return port
}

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

function serverDetails(server) {
  const name = String(server.name ?? '').trim() || server.serverId
  const host = server.transport === 'ssh' ? String(server.sshHost ?? '').trim() : ''
  const address = server.username ? `${String(server.username).trim()}@${host}:${Number(server.port) || SSH_PORT_DEFAULT}` : host
  return { name, detail: host ? `SSH ${address}` : '' }
}

export function dockerServerLabelOf(server) {
  if (server === null || typeof server !== 'object') return ''
  const { name, detail } = serverDetails(server)
  return detail ? `${name} · ${detail}` : name
}

// 服务器行转表单草稿:口令永不回填,只留 passwordConfigured 提示可留空复用
export function dockerServerDraftOf(server) {
  const row = server !== null && typeof server === 'object' ? server : {}
  return {
    name: typeof row.name === 'string' ? row.name : '',
    auth: sshAuthOf(row),
    sshHost: typeof row.sshHost === 'string' ? row.sshHost : '',
    port: typeof row.port === 'number' ? String(row.port) : '',
    username: typeof row.username === 'string' ? row.username : '',
    password: '',
    passwordConfigured: row.passwordConfigured === true,
    identityFile: typeof row.identityFile === 'string' ? row.identityFile : '',
    certificateFile: typeof row.certificateFile === 'string' ? row.certificateFile : '',
    hostFingerprint: typeof row.hostFingerprint === 'string' ? row.hostFingerprint : '',
  }
}

export function dockerServerPayloadOf(draft) {
  const name = String(draft?.name ?? '').trim()
  const sshHost = String(draft?.sshHost ?? '').trim()
  const auth = sshAuthOf(draft)
  if (usesHostConfig(draft)) return { name, transport: 'ssh', sshHost }
  const server = { name, transport: 'ssh', sshHost, auth, username: String(draft?.username ?? '').trim(), port: sshPortPayloadOf(draft?.port) ?? SSH_PORT_DEFAULT }
  if (auth === SSH_AUTH_PASSWORD) {
    const password = draft?.password
    if (typeof password === 'string' && password !== '') server.password = password
    const fingerprint = String(draft?.hostFingerprint ?? '').trim()
    if (fingerprint !== '') server.hostFingerprint = fingerprint
    return server
  }
  if (auth !== SSH_AUTH_KEY) return server
  const identityFile = String(draft?.identityFile ?? '').trim()
  if (identityFile !== '') server.identityFile = identityFile
  const certificateFile = String(draft?.certificateFile ?? '').trim()
  if (certificateFile !== '') server.certificateFile = certificateFile
  return server
}

export function dockerServerValidationOf(draft, { requireTrustedFingerprint = true } = {}) {
  const name = String(draft?.name ?? '').trim()
  if (name === '') return { ok: false, field: 'name', text: '请先填写服务器名称' }
  const auth = sshAuthOf(draft)
  const sshHost = String(draft?.sshHost ?? '').trim()
  if (sshHost === '') return { ok: false, field: 'sshHost', text: '请先填写主机名或 IP' }
  if (usesHostConfig(draft)) return { ok: true }
  if (sshPortPayloadOf(draft?.port) === null) return { ok: false, field: 'port', text: `端口必须是 ${SSH_PORT_MIN} 到 ${SSH_PORT_MAX} 的整数` }
  if (String(draft?.username ?? '').trim() === '') return { ok: false, field: 'username', text: '请先填写用户名' }
  if (auth === SSH_AUTH_PASSWORD) {
    const password = draft?.password
    if ((typeof password !== 'string' || password === '') && draft?.passwordConfigured !== true) return { ok: false, field: 'password', text: '请先填写密码' }
    if (requireTrustedFingerprint === true && String(draft?.hostFingerprint ?? '').trim() === '') return { ok: false, field: 'hostFingerprint', text: '请先测试连接并信任主机指纹' }
    return { ok: true }
  }
  if (auth === SSH_AUTH_KEY && String(draft.certificateFile ?? '').trim() && !String(draft.identityFile ?? '').trim()) return { ok: false, field: 'identityFile', text: '使用证书时请填写配套的私钥路径' }
  return { ok: true }
}

// 失败文案一律译成人话:内部 reason 不回显,未知原因给统一出口
const SSH_FAILURE_TEXT = Object.freeze({
  'host-key-changed': '主机指纹与已信任的不一致，连接已被拒绝。若确认服务器重装过，请删除该服务器后重新添加并核对新指纹',
  'ssh-auth-failed': 'SSH 认证失败，请检查用户名、密码或密钥',
  'ssh-unreachable': '无法连到主机，请检查地址、端口与网络',
  'docker-missing': '远程主机上没有可用的 Docker，请先安装并启动 Docker',
  'credentials-unavailable': '宿主凭据服务不可用或没有已保存的密码，请重新填写密码后再测试',
  'invalid-password': '密码不合法',
  'host-key-unknown': '系统 OpenSSH 尚未信任该主机，请先在 DSH 所在主机手动 ssh 登录一次并确认指纹',
  'identity-file-unreadable': '私钥文件不可读，请确认它是 DSH 所在主机上的有效路径且当前用户有读取权限',
  'certificate-file-unreadable': '证书文件不可读，请确认它是 DSH 所在主机上的有效路径且当前用户有读取权限',
  'ssh-agent-unavailable': 'ssh-agent 不可用，请先在 DSH 所在主机启动 ssh-agent 并用 ssh-add 加入密钥',
  'ssh-execution-unavailable': 'SSH 已连接，请检查远端项目目录和权限。直连运行需要 Linux、Python 3.8 以上和可写的 /tmp',
  'invalid-ssh-host': '主机地址不合法',
  'invalid-port': '端口不合法',
  'invalid-username': '用户名不合法',
  'invalid-identity-file': '私钥路径不合法',
  'invalid-certificate-file': '证书路径不合法',
  'server-not-found': '所选 Docker 服务器不存在，请重新选择',
  'server-in-use': 'Docker 服务器仍被目标引用或有任务正在使用，请先解除引用并停止相关任务',
})

export function dockerServerFailureText(reply) {
  const field = reply?.field
  if (field === 'name') return '服务器名称不合法'
  if (field === 'sshHost') return '主机名或 IP 不合法'
  if (field === 'username') return '用户名不合法'
  if (field === 'identityFile') return '请填写有效的私钥路径'
  if (field === 'certificateFile') return '请填写有效的证书路径'
  const reason = typeof reply?.reason === 'string' ? reply.reason.trim() : ''
  return SSH_FAILURE_TEXT[reason] ?? 'Docker 服务器操作失败，请重试'
}

export function dockerTargetPayloadOf(draft) {
  const payload = { type: DOCKER_TARGET_TYPE }
  for (const key of ['name', 'serverId', 'image', 'ports', 'volumes']) {
    const value = draft?.[key]
    if (Array.isArray(value)) {
      if (value.length > 0) payload[key] = value
      continue
    }
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text !== '') payload[key] = text
  }
  return payload
}

// 执行目标的三个页签共用整行入口，删除只在编辑区内确认。
export function environmentRow(h, { name, detail, icon, editorId, expanded, current = expanded, ...button }) {
  return h('button', {
    ...button, type: 'button', className: 'rd-server-row',
    'aria-current': current ? 'true' : undefined, 'aria-expanded': expanded, 'aria-controls': editorId,
  }, icon, h('span', { className: 'rd-server-name' }, name),
  detail && h('span', { className: 'rd-settings-tag' }, detail))
}

export function confirmEnvironmentRemoval(h, { prefix, kind, name, cancel, confirm }) {
  const dismiss = event => {
    const editor = event.currentTarget.closest('.rd-settings-editor')
    cancel()
    globalThis.queueMicrotask(() => editor?.querySelector(`[data-settings="${prefix}-remove"]`)?.focus())
  }
  return h('div', {
    key: 'confirm', className: 'rd-server-actions rd-server-confirm', role: 'alertdialog', 'aria-label': `删除${kind} ${name}`,
    onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(event) } },
  },
  h('span', null, `确认删除${kind}「${name}」？`),
  h('button', { type: 'button', className: 'rd-button', autoFocus: true, 'data-settings': `${prefix}-cancel-remove`, onClick: dismiss }, '取消'),
  h('button', { type: 'button', className: 'rd-button', 'data-settings': `${prefix}-confirm-remove`, onClick: confirm }, '确认删除'))
}

// Docker 服务器管理器:由设置页在表单「管理」按钮下挂载;只有 SSR 的客户端与接口由外部注入。
export function createDockerServers({ h, hooks, request, toolIcon }) {
  const { useState, useCallback, useRef } = hooks
  const field = (key, label, value, onChange, options = {}) => h('label', { key, className: 'rd-field', title: options.title ?? '' }, [
    h('span', { key: 'label', className: 'rd-field-label' }, label),
    h('input', {
      key: 'input',
      className: 'rd-input',
      value,
      type: options.inputType,
      inputMode: options.inputMode,
      placeholder: options.placeholder ?? '',
      disabled: options.disabled ?? false,
      'data-settings': options.dataSettings,
      onChange: (event) => onChange(event.target.value),
    }),
  ])
  const ownServersOf = (reply) => (Array.isArray(reply?.servers) ? dockerServersOf(reply) : null)
  return function DockerServersManager({ servers: initialServers = [], selectedId = '', direct = false, onClose, onChanged, onSaved }) {
    const initial = Array.isArray(initialServers) ? initialServers : []
    const visible = (items) => direct ? items.filter(item => item.transport === 'ssh') : items
    const choices = visible(initial)
    const [servers, setServers] = useState(initial)
    const [selected, setSelected] = useState(
      choices.some(item => item.serverId === selectedId) ? selectedId : (choices[0]?.serverId ?? ''),
    )
    const [draft, setDraft] = useState(() => dockerServerDraftOf(initial.find(item => item.serverId === selected)))
    const [editorOpen, setEditorOpen] = useState(false)
    const [focusTick, setFocusTick] = useState(0)
    const editorRef = useRef(null)
    const openerRef = useRef(null)
    const [testState, setTestState] = useState(null)
    const [confirmRemove, setConfirmRemove] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    // 外部连接列表晚于组件挂载到达时同步进来
    hooks.useEffect(() => { setServers(initial) }, [initialServers])
    hooks.useEffect(() => {
      if (editorOpen) {
        const editor = editorRef.current
        if (editor === null) return
        const first = editor.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
        const title = editor.querySelector('.rd-settings-editor__title')
        ;(first ?? title ?? editor).focus()
        return
      }
      const opener = openerRef.current
      openerRef.current = null
      if (opener?.isConnected) opener.focus()
    }, [editorOpen, focusTick])
    // 「作为运行目标」:仅 SSH 连接显示,连接本身就是运行环境(勾选控制是否可在任务中直选)
    const [asEnvironment, setAsEnvironment] = useState(() => direct === true && initial.find(item => item.serverId === selected)?.asEnvironment === true)
    const builtin = direct === false && selected === 'local'
    // 连接身份(认证方式、地址、端口、用户)在选中已有服务器后只读
    const locked = builtin || selected !== ''

    const reset = (serverId) => {
      const found = servers.find(item => item.serverId === serverId)
      setConfirmRemove(false)
      setSelected(serverId)
      setDraft(dockerServerDraftOf(found))
      setAsEnvironment(direct === true && found?.asEnvironment === true)
      setTestState(null)
      setError(null)
    }

    const pick = (serverId, opener = globalThis.document?.activeElement ?? null) => {
      openerRef.current = opener
      reset(serverId)
      setFocusTick((previous) => previous + 1)
      setEditorOpen(true)
      if (!direct) onChanged?.(servers, serverId)
    }
    const openNew = (opener = globalThis.document?.activeElement ?? null) => {
      openerRef.current = opener
      reset('')
      setFocusTick((previous) => previous + 1)
      setEditorOpen(true)
    }
    const closeEditor = () => {
      setConfirmRemove(false)
      setTestState(null)
      setError(null)
      if (direct) reset(selected !== '' ? selected : (visible(servers)[0]?.serverId ?? ''))
      setEditorOpen(false)
    }

    const submit = useCallback(async (run) => {
      setBusy(true)
      try {
        await run()
      } catch {
        setError('操作失败，请检查网络或 DSH 服务后重试')
      } finally {
        setBusy(false)
      }
    }, [])

    const edit = useCallback((patch) => {
      setConfirmRemove(false)
      setDraft(previous => {
        const identityChanged = FINGERPRINT_IDENTITY_KEYS.some(key => patch[key] !== undefined && patch[key] !== previous[key])
        const next = { ...previous, ...patch }
        if (identityChanged) next.hostFingerprint = ''
        return next
      })
      if (TEST_INVALIDATING_KEYS.some(key => patch[key] !== undefined)) setTestState(null)
      setError(null)
    }, [])

    const switchAuth = useCallback((value) => {
      // 切认证方式清掉另一模式的凭据与指纹,避免残留字段混进载荷
      edit({ auth: value, password: '', identityFile: '', certificateFile: '', hostFingerprint: '' })
    }, [edit])

    const testConnection = useCallback(() => submit(async () => {
      const valid = dockerServerValidationOf(draft, { requireTrustedFingerprint: false })
      if (valid.ok !== true) { setError(valid.text); return }
      const reply = await request('/docker-servers/test', {
        method: 'POST',
        body: JSON.stringify(direct === true ? { server: dockerServerPayloadOf(draft), direct: true } : { server: dockerServerPayloadOf(draft) }),
      })
      if (reply?.ok === true) {
        setTestState({ stage: 'ok', version: direct === true ? '' : String(reply.version ?? '') })
        return
      }
      if (reply?.reason === 'host-key-changed') setDraft(previous => ({ ...previous, hostFingerprint: '' }))
      setTestState(reply?.reason === 'host-key-untrusted'
        ? { stage: 'untrusted', fingerprint: String(reply.hostFingerprint ?? '') }
        : { stage: 'failed', text: dockerServerFailureText(reply) })
    }), [request, draft, direct, submit])

    const trustFingerprint = useCallback(() => {
      const fingerprint = testState?.stage === 'untrusted' ? testState.fingerprint : ''
      if (fingerprint === '') return
      setDraft(previous => ({ ...previous, hostFingerprint: fingerprint }))
      setTestState({ stage: 'trusted', fingerprint })
    }, [testState])

    const save = useCallback(() => submit(async () => {
      const valid = dockerServerValidationOf(draft)
      if (valid.ok !== true) { setError(valid.text); return }
      const server = dockerServerPayloadOf(draft)
      const saved = await request('/docker-servers', { method: 'POST', body: JSON.stringify(direct === true ? { server, asEnvironment } : { server }) })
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
      if (found === undefined) {
        // 保存成功但列表缺该行:保留输入字段,口令与指纹不回填
        setDraft(dockerServerDraftOf({
          ...server,
          password: '',
          passwordConfigured: draft.passwordConfigured === true || server.password !== undefined,
          hostFingerprint: '',
        }))
        setTestState(null)
      } else {
        setDraft(dockerServerDraftOf(found))
        setError(null)
      }
      onChanged?.(list, savedId)
      onSaved?.(savedId)
    }), [request, draft, selected, submit, onChanged, onSaved, asEnvironment, direct])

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
      setAsEnvironment(false)
      setDraft(dockerServerDraftOf(null))
      setTestState(null)
      setError(null)
      openerRef.current = null
      setEditorOpen(false)
      onChanged?.(list, '')
    }), [request, selected, submit, onChanged])

    const listed = visible(servers)
    const rows = listed.length === 0 ? h('div', { key: 'empty', className: 'rd-empty', 'data-settings': 'docker-servers-empty' }, direct ? '还没有 SSH 连接' : '还没有 Docker 服务器') : h('ul', { key: 'rows', className: 'rd-settings-list rd-server-list', 'data-settings': 'docker-servers-list' },
      listed.map(item => h('li', { key: item.serverId, 'data-docker-server-id': item.serverId },
        environmentRow(h, {
          ...serverDetails(item), icon: toolIcon?.('console'), disabled: busy,
          'data-settings': `docker-server-${item.serverId}`,
          expanded: editorOpen && selected === item.serverId, editorId: 'rd-docker-server-editor',
          onClick: event => pick(item.serverId, event.currentTarget),
        }))))

    const systemHost = locked && !builtin && usesHostConfig(draft)
    const savedName = listed.find(item => item.serverId === selected)?.name
    const authSelect = builtin ? null : h('label', { key: 'auth', className: 'rd-field' }, [
      h('span', { key: 'label', className: 'rd-field-label' }, '认证方式'),
      h('select', {
        key: 'select',
        className: 'rd-input',
        value: draft.auth,
        disabled: locked || busy,
        'data-settings': 'docker-server-auth',
        onChange: (event) => switchAuth(event.target.value),
      }, SSH_AUTH_MODES.map(mode => h('option', { key: mode, value: mode }, SSH_AUTH_LABELS[mode]))),
    ])
    const connectFields = builtin ? [] : [
      field('sshHost', '主机名或 IP', draft.sshHost, value => edit({ sshHost: value }), {
        placeholder: '如 build.example.com',
        disabled: locked || busy,
        dataSettings: 'docker-server-ssh-host',
      }),
    ]
    if (!builtin && !systemHost) {
      connectFields.push(
        field('port', '端口', draft.port, value => edit({ port: value }), { placeholder: usesHostConfig(draft) ? '使用 SSH 配置' : `默认 ${SSH_PORT_DEFAULT}`, inputMode: 'numeric', disabled: locked || busy, dataSettings: 'docker-server-port' }),
        field('username', '用户名', draft.username, value => edit({ username: value }), { placeholder: usesHostConfig(draft) ? '留空使用 SSH 配置' : '登录用户名', disabled: locked || busy, dataSettings: 'docker-server-username' }),
      )
    }
    if (draft.auth === SSH_AUTH_PASSWORD) {
      connectFields.push(field('password', '密码', draft.password, value => edit({ password: value }), {
        inputType: 'password',
        placeholder: draft.passwordConfigured ? '留空复用已保存的密码' : '',
        disabled: busy,
        dataSettings: 'docker-server-password',
      }))
    }
    if (!builtin && !systemHost && draft.auth === SSH_AUTH_KEY) {
      connectFields.push(
        field('identityFile', '私钥路径（可选）', draft.identityFile, value => edit({ identityFile: value }), { placeholder: '留空使用默认密钥', disabled: busy, dataSettings: 'docker-server-identity-file' }),
        field('certificateFile', '证书路径（可选）', draft.certificateFile, value => edit({ certificateFile: value }), { placeholder: '如 ~/.ssh/id_ed25519-cert.pub', disabled: busy, dataSettings: 'docker-server-certificate-file' }),
      )
    }

    const testStatus = testState === null ? null : testState.stage === 'ok'
      ? h('div', { key: 'test-ok', className: 'rd-settings-hint', 'data-settings': 'docker-server-test-ok' }, direct === true ? 'SSH 已连接' : `连接成功 · Docker ${testState.version}`)
      : testState.stage === 'untrusted'
        ? h('div', { key: 'test-untrusted', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-server-untrusted' }, [
            h('div', { key: 'text' }, '首次连接，请核对主机指纹与服务器端一致后再信任：'),
            h('div', { key: 'fingerprint', className: 'rd-settings-tag', 'data-settings': 'docker-server-fingerprint' }, testState.fingerprint),
            h('button', { key: 'trust', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'docker-server-trust', onClick: trustFingerprint }, '信任指纹'),
          ])
        : testState.stage === 'trusted'
          ? h('div', { key: 'test-trusted', className: 'rd-settings-hint', 'data-settings': 'docker-server-trusted' }, `已信任指纹 ${testState.fingerprint}，请再次「测试连接」确认后保存`)
          : h('div', { key: 'test-failed', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-server-test-error' }, testState.text)

    const editorTitle = builtin ? '本机连接' : selected !== '' ? '编辑连接' : '新建连接'
    return h('div', { className: 'rd-settings-management', 'data-settings': 'docker-servers' }, [
      h('section', { key: 'list', className: 'rd-settings-column rd-settings-card' }, [
        h('div', { key: 'head', className: 'rd-settings-section-head' }, [
          h('div', { key: 'heading', className: 'rd-settings-heading' }, [
            h('h3', { key: 'title', tabIndex: -1, className: 'rd-settings-title' }, direct === true ? 'SSH 连接' : 'Docker 服务器'),
            h('span', { key: 'count', className: 'rd-settings-count' }, `${listed.length} 项`),
          ]),
          h('div', { key: 'actions', className: 'rd-settings-toolbar' }, [
            direct === false ? h('button', {
              key: 'close-manager', type: 'button', className: 'rd-button', disabled: busy,
              'data-settings': 'docker-manager-close', onClick: () => onClose?.(),
            }, '关闭') : null,
            h('button', {
              key: 'new', type: 'button', className: editorOpen ? 'rd-button' : 'rd-button rd-button-primary',
              disabled: busy, 'data-settings': 'docker-server-new',
              'aria-expanded': editorOpen && selected === '', 'aria-controls': 'rd-docker-server-editor',
              onClick: (event) => openNew(event.currentTarget),
            }, toolIcon?.('add') ?? '+', direct === true ? '新增连接' : '新增服务器'),
          ]),
        ]),
        rows,
      ]),
      h('section', {
        key: 'form', id: 'rd-docker-server-editor', ref: editorRef, tabIndex: -1,
        className: 'rd-settings-column rd-settings-editor',
        'data-settings': 'docker-server-editor', 'aria-label': editorTitle, hidden: editorOpen === false,
      }, [
        h('div', { key: 'head', className: 'rd-settings-editor__head' }, [
          h('h3', { key: 'title', tabIndex: -1, className: 'rd-settings-editor__title' }, editorTitle),
          h('button', {
            key: 'close', type: 'button', className: 'rd-icon-button', title: '关闭连接编辑',
            'aria-label': '关闭连接编辑', disabled: busy, 'data-settings': 'docker-server-editor-close',
            'aria-controls': 'rd-docker-server-editor', onClick: closeEditor,
          }, toolIcon?.('close') ?? '关闭'),
        ]),
        h('div', { key: 'fields', className: 'rd-server-fields', 'data-auth': draft.auth }, [
          field('name', '名称', draft.name, value => edit({ name: value }), { placeholder: '如 研发引擎', disabled: builtin || busy, dataSettings: 'docker-server-name' }),
          authSelect,
          ...connectFields,
        ]),
        h('div', { key: 'note', className: 'rd-settings-hint' }, builtin ? '本机连接由系统提供，不能编辑或删除。' : systemHost ? '使用系统 SSH 配置和默认密钥。' : SSH_AUTH_HINTS[draft.auth]),
        // 连接即运行环境:勾选后可在任务/配置里直接选它,不勾只能作为 Docker 环境的承载连接
        direct === true
          ? h('label', { key: 'as-environment', className: 'rd-switch rd-server-switch', title: '开启后可在任务中直接选择该连接，关闭时只能用于 Docker 环境' }, [
              h('input', {
                key: 'check',
                type: 'checkbox',
                role: 'switch',
                checked: asEnvironment,
                disabled: busy,
                'data-settings': 'docker-server-as-environment',
                onChange: (event) => { setConfirmRemove(false); setAsEnvironment(event.target.checked) },
              }),
              h('span', { key: 'track', className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
              h('span', { key: 'text', className: 'rd-switch__label' }, '作为运行目标'),
            ])
          : null,
        testStatus,
        error === null ? null : h('div', { key: 'error', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-server-error' }, error),
        confirmRemove ? confirmEnvironmentRemoval(h, {
          prefix: 'docker-server', kind: '连接', name: savedName,
          cancel: () => setConfirmRemove(false), confirm: () => { setConfirmRemove(false); void remove() },
        })
        : h('div', { key: 'actions', className: 'rd-server-actions' }, [
          h('button', { key: 'remove', type: 'button', className: 'rd-button rd-delete', hidden: !savedName || builtin, disabled: busy || builtin || !savedName, 'data-settings': 'docker-server-remove', onClick: () => setConfirmRemove(true) }, toolIcon?.('trash'), '删除'),
          h('button', { key: 'test', type: 'button', className: 'rd-button', disabled: busy || builtin, 'data-settings': 'docker-server-test', onClick: () => void testConnection() }, '测试连接'),
          h('button', { key: 'cancel', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'docker-server-close', onClick: closeEditor }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'rd-button rd-button-primary', disabled: busy || builtin, 'data-settings': 'docker-server-save', onClick: () => void save() }, '保存'),
        ]),
      ]),
    ])
  }
}
