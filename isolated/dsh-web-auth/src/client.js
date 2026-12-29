window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-web-auth',
  factory(require) {
    const React = require('react')
    const { createElement: h, useEffect, useRef, useState } = React
    const NAV_ICON = { 'Web 认证': 'lock', 'dsh-web-auth': 'lock' }
    const CSS = `
      .dwa-section {
        --dwa-accent: var(--dsw-alias-brand-primary);
        --dwa-text: var(--dsw-alias-label-primary);
        --dwa-text-sub: var(--dsw-alias-label-secondary);
        --dwa-border: var(--dsw-alias-border-l2);
        --dwa-danger: var(--dsw-alias-state-error-primary);
        --dwa-focus: var(--dsw-alias-state-business-primary);
        max-width: 560px; color: var(--dwa-text); font-size: 14px; line-height: 22px; overflow-wrap: anywhere;
      }
      .dwa-section :where(h2,h3,p,fieldset) { margin: 0; padding: 0; border: 0; min-width: 0 }
      .dwa-section h2 { font-size: 18px; line-height: 24px; font-weight: 600 }
      .dwa-section h3 { font: inherit; font-weight: 600 }
      .dwa-section p { font-size: 13px; line-height: 20px; color: var(--dwa-text-sub); margin-top: 4px }
      .dwa-section [role=alert] { border-inline-start: 2px solid var(--dwa-danger); padding-inline-start: 8px; color: var(--dwa-text) }
      .dwa-card { margin-top: 16px; padding: 12px 16px; border: .5px solid var(--dwa-border); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1) }
      .dwa-row { padding: 10px 0; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px }
      .dwa-row + .dwa-row { border-top: .5px solid var(--dwa-border) }
      .dwa-section :where(input,button) { max-width: 100%; box-sizing: border-box; height: 32px; border-radius: var(--dsw-radius-sm); border: 1px solid var(--dsw-alias-border-l3); font: inherit; color: inherit }
      .dwa-section input { color: var(--dwa-text); padding: 0 8px; background: var(--dsw-alias-bg-layer-1) }
      .dwa-section input[type=number] { width: 88px }
      .dwa-section button { padding: 0 12px; background: transparent; cursor: pointer }
      .dwa-section button:hover { background: var(--dsw-alias-interactive-bg-hover) }
      .dwa-section button.dwa-primary { background: var(--dwa-accent); color: var(--dsw-alias-bg-base); border: 0 }
      .dwa-section button.dwa-primary:hover { background: var(--dsw-alias-button-primary-hover) }
      .dwa-section button.dwa-danger { color: var(--dwa-danger); border: 0 }
      .dwa-section button.dwa-danger:hover { background: var(--dsw-alias-interactive-bg-hover-danger) }
      .dwa-section button.dwa-confirm, .dwa-section button.dwa-confirm:hover { background: var(--dwa-danger); color: var(--dsw-alias-bg-base); border: 0 }
      .dwa-section summary { cursor: pointer; font-weight: 500; line-height: 24px }
      .dwa-section ul { list-style: none; padding: 0; margin: 0 }
      .dwa-device { min-width: 0; max-width: 100% }
      .dwa-device p { font-size: 12px; line-height: 18px }
      .dwa-device:hover { background: var(--dsw-alias-interactive-bg-hover) }
      .dwa-badge { border-radius: var(--dsw-radius-sm); font-size: 12px; padding: 2px 6px; color: var(--dwa-text-sub); background: var(--dsw-alias-bg-module-platform) }
      .dwa-hosts { max-height: 160px; overflow: auto; margin-top: 8px; font-family: var(--ds-font-family-code); font-size: 13px }
      .dwa-section :is(button,input,summary):focus-visible { outline: 2px solid var(--dwa-focus); outline-offset: 2px }
      .dwa-section :is(button,input):disabled { opacity: .5; cursor: not-allowed }
      .dwa-switch { display: inline-flex; align-items: center; gap: 12px; position: relative; cursor: pointer }
      .dwa-switch input[type="checkbox"] { position:absolute; width: 1px; height: 1px; clip-path: inset(50%); margin: 0; padding: 0; border: 0 }
      .dwa-switch__track { display: flex; align-items: center; flex: none; width: 34px; height: 19px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform) }
      .dwa-switch__thumb { width: 13px; height: 13px; border-radius: 50%; background: var(--dsw-alias-bg-base); transform: translateX(3px); outline: 1px solid var(--dwa-border) }
      .dwa-switch input[type="checkbox"]:checked + .dwa-switch__track { background: var(--dwa-accent) }
      .dwa-switch input[type="checkbox"]:checked + .dwa-switch__track .dwa-switch__thumb { transform: translateX(18px) }
      .dwa-switch input[type="checkbox"]:focus-visible + .dwa-switch__track { outline: 2px solid var(--dwa-focus); outline-offset: 2px }
      .dwa-switch input[type="checkbox"]:disabled + .dwa-switch__track { opacity: .5; cursor: not-allowed }
      @media (prefers-reduced-motion: no-preference) { .dwa-switch__thumb { transition: transform .15s ease } }
    `

    function isDevice(device) {
      const validDate = ms => Number.isInteger(ms) && Number.isFinite(new Date(ms).getTime())
      return typeof device?.id === 'string' && device.id && typeof device.label === 'string' &&
        validDate(device.createdAt) && validDate(device.expiresAt)
    }

    async function api(path, signal, body) {
      const options = { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal }
      if (body) {
        options.method = 'POST'
        options.referrerPolicy = 'strict-origin'
        options.headers = { 'Content-Type': 'application/json' }
        options.body = JSON.stringify(body)
      }
      const response = await fetch('/api/web-auth/' + path, options)
      if (!response.ok) throw new Error('请求失败', { cause: response.status })
      const data = await response.json()
      if (body) {
        if (data?.ok !== true) throw new Error()
      } else if (typeof data?.username !== 'string' || !data.currentId || !Array.isArray(data.sessions) || !data.sessions.every(isDevice) ||
        !Number.isInteger(data.sessionDays) || !Number.isInteger(data.maxHosts) || typeof data.autoTrust !== 'boolean' ||
        typeof data.trust?.active !== 'boolean' || !Array.isArray(data.trust.hosts)) throw new Error()
      return data
    }

    function switchToggle(enabled) {
      return h('label', { className: 'dwa-switch' }, '自动登记访问入口',
        h('input', { type: 'checkbox', name: 'autoTrust', role: 'switch', defaultChecked: enabled }),
        h('span', { className: 'dwa-switch__track', 'aria-hidden': true }, h('span', { className: 'dwa-switch__thumb' })))
    }

    function TrustStatus({ enabled, trust }) {
      const { active, reason, hosts } = trust
      const entries = h('div', { className: 'dwa-hosts' }, hosts.join('、'))
      if ((!enabled || !active) && hosts.length) {
        return h('div', { role: 'alert' }, h('p', null, `仍有 ${hosts.length} 个入口未撤回，请检查登记状态。${reason}`), entries)
      }
      if (!active) return h('p', null, enabled ? `未运行：${reason || '暂不可用'}` : '当前已关闭。')
      return h(React.Fragment, null,
        h('p', null, `正在运行，已登记 ${hosts.length} 个入口。`),
        hosts.length > 0 && h('details', null, h('summary', null, '查看已登记入口'), entries))
    }

    function Policy({ data, busy, run }) {
      const { trust } = data
      function save(event) {
        event.preventDefault()
        const fields = event.currentTarget.elements
        run('settings', {
          currentPassword: fields.currentPassword.value, sessionDays: fields.sessionDays.valueAsNumber,
          maxHosts: fields.maxHosts.valueAsNumber, autoTrust: fields.autoTrust.checked,
        })
        fields.currentPassword.value = ''
      }
      return h('form', { method: 'post', className: 'dwa-card', onSubmit: save },
        h('h3', null, '登录与访问'),
        h('fieldset', { disabled: busy },
          h('label', { className: 'dwa-row' }, '会话有效期（天）', h('input', { type: 'number', name: 'sessionDays', defaultValue: data.sessionDays, min: 1, max: 180, required: true })),
          h('div', { className: 'dwa-row' }, h('div', null, switchToggle(data.autoTrust),
            h('p', null, '仅在受控网络中启用。登记后仍需登录；请勿同时启用独立的自动信任插件。'),
            h(TrustStatus, { enabled: data.autoTrust, trust }))),
          h('label', { className: 'dwa-row' }, '登记上限', h('input', { type: 'number', name: 'maxHosts', min: 1, max: 4096, defaultValue: data.maxHosts, required: true })),
          h('div', { className: 'dwa-row' },
            h('input', { type: 'text', name: 'username', autoComplete: 'username', readOnly: true, hidden: true, value: data.username }),
            h('label', null, '当前密码 ', h('input', { type: 'password', name: 'currentPassword', autoComplete: 'current-password', required: true })),
            h('button', { type: 'submit', className: 'dwa-primary' }, '保存设置'))))
    }

    function Account({ data, run, busy }) {
      const [error, setError] = useState('')
      const minLength = 12
      const maxLength = 128
      const usernameLimit = 64
      const hint = `新密码需为 ${minLength} 至 ${maxLength} 个字符。`
      function update(event) {
        event.preventDefault()
        const fields = event.currentTarget.elements
        const username = fields.username.value.trim()
        const password = fields.password.value
        if (!username || [...username].length > usernameLimit || /[\p{Cc}\p{Cs}]/u.test(username)) {
          setError(`请输入不含控制字符的用户名，最长 ${usernameLimit} 个字符。`)
          fields.username.focus()
          return
        }
        const length = [...password].length
        if (length < minLength || length > maxLength || /\p{Cs}/u.test(password)) {
          setError(hint)
          fields.password.focus()
          return
        }
        setError('')
        run('account', { username, password, currentPassword: fields.currentPassword.value })
        fields.currentPassword.value = ''
        fields.password.value = ''
      }
      return h('details', { className: 'dwa-card' },
        h('summary', null, '修改用户名与密码'),
        h('p', null, `${hint}修改后所有设备将退出登录。`),
        h('form', { method: 'post', onSubmit: update },
          h('fieldset', { disabled: busy },
            h('label', { className: 'dwa-row' }, '用户名', h('input', { name: 'username', autoComplete: 'username', defaultValue: data.username, required: true })),
            h('label', { className: 'dwa-row' }, '当前密码', h('input', { type: 'password', name: 'currentPassword', autoComplete: 'current-password', required: true })),
            h('label', { className: 'dwa-row' }, '新密码', h('input', { type: 'password', name: 'password', autoComplete: 'new-password', required: true })),
            error && h('p', { role: 'alert' }, error),
            h('button', { type: 'submit' }, '修改并重新登录'))))
    }

    const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
    function time(ms) {
      return h('time', { dateTime: new Date(ms).toISOString() }, dateFormat.format(ms))
    }

    function Devices({ data, run, busy }) {
      const [confirm, setConfirm] = useState(null)
      const { sessions, currentId } = data
      const button = (label, onClick, className) => h('button', { type: 'button', disabled: busy, onClick, className }, label)
      return h('div', { className: 'dwa-card' },
        h('h3', null, '登录设备'),
        sessions.length === 0 && h('p', null, '暂无有效登录。'),
        h('ul', null, sessions.map(({ id, label, createdAt, expiresAt }) =>
          h('li', { className: 'dwa-row', key: id },
            h('div', { className: 'dwa-device' },
              label || '未知设备', ' ', id === currentId && h('span', { className: 'dwa-badge' }, '当前设备'),
              h('p', null, '登录于 ', time(createdAt)), h('p', null, '到期于 ', time(expiresAt))),
            id !== currentId && (confirm === id
              ? h(React.Fragment, null, button('确认撤销', () => { setConfirm(null); run('revoke', { id }) }, 'dwa-confirm'), button('取消', () => setConfirm(null)))
              : button('撤销', () => setConfirm(id), 'dwa-danger'))))),
        button('退出登录', () => run('logout', {})))
    }

    function Settings() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const pending = useRef(null)

      async function run(action, body) {
        if (pending.current) return
        const request = new AbortController()
        pending.current = request
        setBusy(true)
        setError('')
        setNotice('')
        let saved = false
        try {
          if (action) {
            await api(action, request.signal, body)
            if (request.signal.aborted) return
            if (action === 'account' || action === 'logout') {
              location.replace('/login')
              return
            }
            saved = true
          }
          const result = await api('settings', request.signal)
          if (request.signal.aborted) return
          setData(result)
          if (saved) setNotice(action === 'revoke' ? '已撤销该设备的登录。' : '设置已保存。')
        } catch (err) {
          if (request.signal.aborted) return
          if (saved || !action) {
            setData(null)
            setError(saved ? '操作已成功，但重新读取设置失败。' : '无法加载认证设置，请检查连接或重新登录。')
          } else {
            setError(err.cause === 401 ? '请检查当前密码，或重新登录后重试。' : err.cause === 429 ? '尝试次数过多，请稍后再试。' : '操作失败，请检查连接后重试。')
          }
        } finally {
          if (pending.current === request) {
            pending.current = null
            setBusy(false)
          }
        }
      }
      useEffect(() => {
        run()
        return () => {
          pending.current?.abort()
          pending.current = null
        }
      }, [])

      return h('section', { className: 'dwa-section' },
        React.createElement('style', { 'data-plugin': '@mzzsfy/dsh-web-auth' }, CSS),
        h('header', null, h('h2', null, 'Web 认证'), h('p', null, data ? `当前账号：${data.username}` : '管理账号、登录设备与访问入口。')),
        error && h('div', { className: 'dwa-row' }, h('p', { role: 'alert' }, error), !data && h('button', { type: 'button', onClick: () => run() }, '重试')),
        !error && (!data || busy || notice) && h('p', { role: 'status' }, !data ? '加载中…' : busy ? '正在处理…' : notice),
        data && h(Policy, { key: `${data.sessionDays}/${data.maxHosts}/${data.autoTrust}`, data, busy, run }),
        data && h(Account, { data, busy, run }),
        data && h(Devices, { data, busy, run }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
        else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
        else window.__navicIconQueue = [NAV_ICON]
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'web-auth', order: 42, label: 'Web 认证' }, Settings))
      },
    }
  },
})
