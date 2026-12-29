// 独立页面先于宿主 UI 启动，不读取宿主主题、资源或登录凭据。
export function loginPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="strict-origin">
  <title>Web 认证 · DeepSeek Harness</title>
  <style>
    :root {
      color-scheme: light dark;
      --surface: Canvas;
      --ink: CanvasText;
      --quiet: color-mix(in srgb, CanvasText 70%, Canvas);
      --line: color-mix(in srgb, CanvasText 32%, Canvas);
      --wash: color-mix(in srgb, CanvasText 4%, Canvas);
      font: 14px/22px system-ui, sans-serif;
      background: var(--wash); color: var(--ink);
    }
    * { box-sizing: border-box }
    body { min-height: 100vh; min-height: 100dvh; margin: 0; padding: 24px 16px; display: grid; place-items: center }
    main { width: min(100%, 380px); min-width: 0; padding: 24px; background: var(--surface); border-radius: 16px; border: 1px solid color-mix(in srgb, CanvasText 12%, Canvas) }
    header { display: flex; gap: 8px; align-items: center; font-weight: 600 }
    h1 { margin: 24px 0 0; font-size: 20px; line-height: 28px }
    p { margin: 8px 0 0; color: var(--quiet); font-size: 13px; overflow-wrap: anywhere }
    label { display: block; margin: 16px 0 6px; font-weight: 500 }
    input, button { display: block; width: 100%; min-width: 0; min-height: 44px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; font: inherit; background: var(--surface); color: inherit }
    input { font-size: 16px }
    button { margin-top: 24px; font-weight: 600; background: var(--ink); color: var(--surface); cursor: pointer }
    button:hover { background: var(--quiet) }
    button:disabled { opacity: .5; cursor: not-allowed }
    :focus-visible { outline: 2px solid Highlight; outline-offset: 2px }
    [role=alert]:not(:empty) { margin-top: 16px; padding-inline-start: 12px; border-inline-start: 2px solid currentColor; color: var(--ink) }
    [hidden] { display: none }
  </style>
</head>
<body>
  <main>
    <header>
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M7 10V7a5 5 0 0 1 10 0v3M5 10h14a1 1 0 0 1 1 1v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a1 1 0 0 1 1-1ZM9 14l2 2-2 2m5 0h2"/>
      </svg>
      DeepSeek Harness
    </header>
    <h1>Web 认证</h1>
    <p id="hint" role="status"></p>
    <noscript>请启用 JavaScript 后刷新页面。</noscript>
    <form method="post" hidden>
      <label for="username">用户名</label>
      <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required>
      <label for="password">密码</label>
      <input type="password" id="password" name="password" autocomplete="current-password" required>
      <div id="setup" hidden>
        <label for="setupCode">一次性初始化码</label>
        <input id="setupCode" type="password" name="setupCode" autocomplete="one-time-code" aria-describedby="source" required disabled>
        <p id="source">请向运行此实例的本机操作员获取初始化码。</p>
      </div>
      <button type="submit">登录</button>
    </form>
    <p role="alert" id="message"></p>
    <button type="button" id="retry" hidden>重试</button>
  </main>
  <script>(${startLogin.toString().replaceAll('\r\n', '\n')})()</script>
</body>
</html>`
}

function startLogin() {
  const form = document.querySelector('form')
  const { username, password, setupCode } = form.elements
  const submit = form.querySelector('button')
  const retry = document.getElementById('retry')
  const hint = document.getElementById('hint')
  const message = document.getElementById('message')
  const title = document.querySelector('h1')
  const common = { cache: 'no-store', mode: 'same-origin', redirect: 'error' }
  const minLength = 12
  const maxLength = 128
  const usernameLimit = 64
  const passwordHint = `密码需为 ${minLength} 至 ${maxLength} 个字符。`
  let initializing

  async function load() {
    retry.hidden = true
    message.textContent = ''
    hint.textContent = '正在检查账号状态…'
    try {
      const response = await fetch('/api/web-auth/status', common)
      const state = await response.json()
      if (!response.ok || typeof state?.initialized !== 'boolean') throw new Error()
      initializing = !state.initialized
      title.textContent = initializing ? '创建管理员账号' : '登录'
      hint.textContent = initializing ? passwordHint : ''
      document.getElementById('setup').hidden = !initializing
      setupCode.disabled = !initializing
      password.autocomplete = initializing ? 'new-password' : 'current-password'
      submit.textContent = initializing ? '创建并登录' : '登录'
      form.hidden = false
      username.focus()
    } catch {
      hint.textContent = ''
      message.textContent = '无法读取账号状态，请稍后重试。'
      retry.hidden = false
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (form.hidden || submit.disabled) return
    const name = username.value.trim()
    if (!name || [...name].length > usernameLimit || /[\p{Cc}\p{Cs}]/u.test(name)) {
      message.textContent = `请输入不含控制字符的用户名，最长 ${usernameLimit} 个字符。`
      username.focus()
      return
    }
    const length = [...password.value].length
    if (length < minLength || length > maxLength || /\p{Cs}/u.test(password.value)) {
      message.textContent = passwordHint
      password.focus()
      return
    }
    if (initializing && !setupCode.value.trim()) {
      message.textContent = '请输入一次性初始化码。'
      setupCode.focus()
      return
    }
    const body = { username: name, password: password.value }
    if (initializing) body.setupCode = setupCode.value.trim()
    message.textContent = ''
    submit.disabled = true
    submit.textContent = '正在验证…'
    try {
      const response = await fetch(initializing ? '/api/web-auth/setup' : '/api/web-auth/login', {
        ...common, method: 'POST', referrerPolicy: 'strict-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      if (response.ok && (await response.json())?.ok === true) {
        location.replace('/')
        return
      }
      if (response.status === 409 && initializing) {
        form.hidden = true
        retry.hidden = false
        message.textContent = '当前无法创建账号，请点击“重试”重新获取账号状态。'
        retry.focus()
      } else if (response.status === 429) {
        message.textContent = '尝试次数过多，请稍后再试。'
      } else if (response.status === 503) {
        message.textContent = '认证服务暂不可用，请稍后再试。'
      } else {
        message.textContent = initializing ? '无法创建账号，请检查初始化码和账号信息。' : '登录失败，请检查用户名和密码。'
      }
    } catch {
      message.textContent = '未收到有效响应，请检查连接后重试。'
    } finally {
      password.value = ''
      setupCode.value = ''
      submit.textContent = initializing ? '创建并登录' : '登录'
      submit.disabled = false
    }
  })
  retry.addEventListener('click', load)
  load()
}
