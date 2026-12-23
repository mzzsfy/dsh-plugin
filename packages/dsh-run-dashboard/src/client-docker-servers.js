// Docker 服务器选择与连接管理(UI-05/06):只做表单与接口手势,不承载执行逻辑。
// 数据面:GET /docker-servers、POST /docker-servers、POST /docker-servers/test、DELETE /docker-servers?serverId=。
// SSH 认证:default 沿用连接别名(载荷与既有格式一致);password 走口令并要求先测试再信任主机指纹;
// key/agent 交由 DSH 所在主机的系统 OpenSSH 按已知主机严格校验,不采集口令与指纹。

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

export const SSH_AUTH_DEFAULT = 'default'
export const SSH_AUTH_PASSWORD = 'password'
export const SSH_AUTH_KEY = 'key'
export const SSH_AUTH_AGENT = 'agent'
export const SSH_AUTH_MODES = Object.freeze([SSH_AUTH_DEFAULT, SSH_AUTH_PASSWORD, SSH_AUTH_KEY, SSH_AUTH_AGENT])
export const SSH_AUTH_LABELS = Object.freeze({
  [SSH_AUTH_DEFAULT]: '连接别名',
  [SSH_AUTH_PASSWORD]: '密码',
  [SSH_AUTH_KEY]: '私钥文件',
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
  [SSH_AUTH_DEFAULT]: '使用 SSH 连接别名。如需更换主机，请新增服务器。',
  [SSH_AUTH_PASSWORD]: '密码由 DSH 宿主凭据服务保管；首次连接先核对主机指纹；保存后留空可复用。',
  [SSH_AUTH_KEY]: '私钥与证书填 DSH 所在主机上的文件路径；加密私钥请先经 ssh-agent 解锁；主机由系统 OpenSSH 按已知主机校验。',
  [SSH_AUTH_AGENT]: '凭据来自 DSH 所在主机的 ssh-agent，主机由系统 OpenSSH 按已知主机校验。',
})

// 认证方式归一:缺省与未知值都落到连接别名
export function sshAuthOf(server) {
  const auth = server?.auth
  return SSH_AUTH_MODES.includes(auth) ? auth : SSH_AUTH_DEFAULT
}

const isExplicitAuth = (auth) => auth !== SSH_AUTH_DEFAULT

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

export function dockerServerLabelOf(server) {
  if (server === null || typeof server !== 'object') return ''
  const name = typeof server.name === 'string' && server.name.trim() !== '' ? server.name.trim() : server.serverId
  if (server.transport === 'ssh' && typeof server.sshHost === 'string' && server.sshHost.trim() !== '') {
    const host = server.sshHost.trim()
    if (isExplicitAuth(sshAuthOf(server))) return `${name} · SSH ${String(server.username ?? '').trim()}@${host}:${Number(server.port) || SSH_PORT_DEFAULT}`
    return `${name} · SSH ${host}`
  }
  return name
}

// 服务器行转表单草稿:口令永不回填,只留 passwordConfigured 提示可留空复用
export function dockerServerDraftOf(server) {
  const row = server !== null && typeof server === 'object' ? server : {}
  return {
    name: typeof row.name === 'string' ? row.name : '',
    auth: sshAuthOf(row),
    sshHost: typeof row.sshHost === 'string' ? row.sshHost : '',
    port: typeof row.port === 'number' ? String(row.port) : String(SSH_PORT_DEFAULT),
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
  if (isExplicitAuth(auth) === false) return { name, transport: 'ssh', sshHost }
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
  if (sshHost === '') return { ok: false, field: 'sshHost', text: isExplicitAuth(auth) ? '请先填写主机名或 IP' : '请先填写 SSH 连接别名' }
  if (isExplicitAuth(auth) === false) return { ok: true }
  if (String(draft?.username ?? '').trim() === '') return { ok: false, field: 'username', text: '请先填写用户名' }
  if (sshPortPayloadOf(draft?.port) === null) return { ok: false, field: 'port', text: `端口必须是 ${SSH_PORT_MIN} 到 ${SSH_PORT_MAX} 的整数` }
  if (auth === SSH_AUTH_PASSWORD) {
    const password = draft?.password
    if ((typeof password !== 'string' || password === '') && draft?.passwordConfigured !== true) return { ok: false, field: 'password', text: '请先填写密码' }
    if (requireTrustedFingerprint === true && String(draft?.hostFingerprint ?? '').trim() === '') return { ok: false, field: 'hostFingerprint', text: '请先测试连接并信任主机指纹' }
    return { ok: true }
  }
  if (auth === SSH_AUTH_KEY && String(draft?.identityFile ?? '').trim() === '') return { ok: false, field: 'identityFile', text: '请先填写私钥路径' }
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
  'server-in-use': 'Docker 服务器仍被目标引用，暂不能删除',
})

export function dockerServerFailureText(reply) {
  const field = reply?.field
  if (field === 'name') return '服务器名称不合法'
  if (field === 'sshHost') return 'SSH 连接别名不合法'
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

// Docker 服务器管理器:由设置页在表单「管理」按钮下挂载;只有 SSR 的客户端与接口由外部注入。
export function createDockerServers({ h, hooks, request, toolIcon }) {
  const { useState, useCallback } = hooks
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
    const [servers, setServers] = useState(initial)
    const [selected, setSelected] = useState(
      initial.some(item => item.serverId === selectedId) ? selectedId : (initial[0]?.serverId ?? ''),
    )
    const [draft, setDraft] = useState(() => dockerServerDraftOf(initial.find(item => item.serverId === selected)))
    const [testState, setTestState] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    // 外部连接列表晚于组件挂载到达时同步进来
    hooks.useEffect(() => { setServers(initial) }, [initialServers])
    // 「作为运行目标」:仅 SSH 连接显示,连接本身就是运行环境(勾选控制是否可在任务中直选)
    const [asEnvironment, setAsEnvironment] = useState(() => direct === true && initial.find(item => item.serverId === selected)?.asEnvironment === true)
    const builtin = direct === false && selected === 'local'
    // 连接身份(认证方式、地址、端口、用户)在选中已有服务器后只读
    const locked = builtin || selected !== ''

    const pick = (serverId) => {
      const found = servers.find(item => item.serverId === serverId)
      setSelected(serverId)
      setDraft(dockerServerDraftOf(found))
      setAsEnvironment(direct === true && found?.asEnvironment === true)
      setTestState(null)
      setError(null)
      onChanged?.(servers, serverId)
    }

    const add = () => {
      setSelected('')
      setDraft(dockerServerDraftOf(null))
      setAsEnvironment(false)
      setTestState(null)
      setError(null)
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
      setDraft(dockerServerDraftOf(null))
      setTestState(null)
      setError(null)
      onChanged?.(list, '')
    }), [request, selected, submit, onChanged])

    const listed = direct === true ? servers.filter(item => item.transport !== 'local') : servers
    const rows = listed.length === 0 ? h('div', { key: 'empty', className: 'rd-empty', 'data-settings': 'docker-servers-empty' }, direct === true ? '还没有 SSH 连接' : '还没有 Docker 服务器') : h('ul', { key: 'rows', className: 'rd-settings-list', 'data-settings': 'docker-servers-list' },
      listed.map(item => h('li', { key: item.serverId, className: 'rd-settings-item', 'data-docker-server-id': item.serverId }, [
        h('button', {
          key: 'pick', type: 'button', className: 'rd-settings-name',
          'data-settings': `docker-server-${item.serverId}`,
          'aria-current': selected === item.serverId ? 'true' : undefined,
          onClick: () => pick(item.serverId),
        }, dockerServerLabelOf(item)),
      ])))

    const explicitAuth = isExplicitAuth(draft.auth)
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
      field('sshHost', draft.auth === SSH_AUTH_DEFAULT ? 'SSH 连接别名' : '主机名或 IP', draft.sshHost, value => edit({ sshHost: value }), {
        placeholder: draft.auth === SSH_AUTH_DEFAULT ? '如 dev-server' : '如 192.168.1.10',
        disabled: locked || busy,
        dataSettings: 'docker-server-ssh-host',
      }),
    ]
    if (builtin === false && explicitAuth) {
      connectFields.push(
        field('port', '端口', draft.port, value => edit({ port: value }), { placeholder: `默认 ${SSH_PORT_DEFAULT}`, inputMode: 'numeric', disabled: locked || busy, dataSettings: 'docker-server-port' }),
        field('username', '用户名', draft.username, value => edit({ username: value }), { disabled: locked || busy, dataSettings: 'docker-server-username' }),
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
    if (draft.auth === SSH_AUTH_KEY) {
      connectFields.push(
        field('identityFile', '私钥路径', draft.identityFile, value => edit({ identityFile: value }), { placeholder: 'DSH 所在主机路径，如 /home/user/.ssh/id_ed25519', disabled: busy, dataSettings: 'docker-server-identity-file' }),
        field('certificateFile', '证书路径(可选)', draft.certificateFile, value => edit({ certificateFile: value }), { placeholder: '如 /home/user/.ssh/id_ed25519-cert.pub', disabled: busy, dataSettings: 'docker-server-certificate-file' }),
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

    return h('div', { className: 'rd-settings-management', 'data-settings': 'docker-servers' }, [
      h('section', { key: 'list', className: 'rd-settings-column' }, [
        h('div', { key: 'head', className: 'rd-field-row' }, [
          h('h3', { key: 'title', className: 'rd-settings-title' }, direct === true ? 'SSH 连接' : 'Docker 服务器'),
          h('button', { key: 'new', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'docker-server-new', onClick: add }, toolIcon?.('add') ?? '+', '新增'),
        ]),
        rows,
      ]),
      h('section', { key: 'form', className: 'rd-settings-column' }, [
        h('h3', { key: 'title', className: 'rd-settings-title' }, '连接'),
        field('name', '名称', draft.name, value => edit({ name: value }), { placeholder: '如 研发引擎', disabled: builtin || busy, dataSettings: 'docker-server-name' }),
        authSelect,
        ...connectFields,
        // 连接即运行环境:勾选后可在任务/配置里直接选它,不勾只能作为 Docker 环境的承载连接
        direct === true
          ? h('label', { key: 'as-environment', className: 'rd-field', title: '勾选后可在任务里直接选这个 SSH 连接作为运行环境；不勾只能选基于它的 Docker 环境' }, [
              h('input', {
                key: 'check',
                type: 'checkbox',
                checked: asEnvironment,
                disabled: busy,
                'data-settings': 'docker-server-as-environment',
                onChange: (event) => setAsEnvironment(event.target.checked),
              }),
              h('span', { key: 'text' }, '作为运行目标'),
            ])
          : null,
        h('div', { key: 'note', className: 'rd-settings-hint' }, builtin ? '本机连接由系统提供，不能编辑或删除。' : SSH_AUTH_HINTS[draft.auth]),
        testStatus,
        error === null ? null : h('div', { key: 'error', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-server-error' }, error),
        h('div', { key: 'actions', className: 'rd-field-row' }, [
          h('button', { key: 'test', type: 'button', className: 'rd-button', disabled: busy || builtin, 'data-settings': 'docker-server-test', onClick: () => void testConnection() }, toolIcon?.('reload'), '测试连接'),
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
