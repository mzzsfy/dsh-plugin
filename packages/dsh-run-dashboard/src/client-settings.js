// 运行看板设置页(独立模块,不依赖也不 import client.js)。
//
// 为什么单独一份而不是塞进 client.js:
//   client.js 是悬浮球/展开卡片的单文件实现,正在被并行改写;
//   设置页只需要"入口按钮 + 一层模态卡片",边界干净,拆出来零冲突。
//
// 接入方式(由接线方一次性完成,本文件不改 client.js):
//   1. 样式:`ensureSettingsStyle(document)` 或把 SETTINGS_CSS 并进主样式(都必须带 data-plugin 标记);
//   2. 入口:在展开卡片底栏渲染 `SettingsEntryButton({ onOpen })`;
//   3. 面板:`SettingsPanel({ api, onClose })`,由 client.js 的 ModalShell 套在 `.rd-modal` 里
//      (继承 --rd-* 令牌);Esc / 遮罩 / 焦点困住由 ModalShell 统一负责,本模块只管内容与关闭回调;
//   4. 数据:`createSettingsApi({ base })`,`base` 缺省取当前 origin。
//
// 视觉:只用宿主 --dsw-alias-* 语义别名(L1 设置密度:14/22 正文、32 控件、radius-md 容器),
// 不写裸 hex、不给 var() 加 fallback。

export const SETTINGS_MODULE_ID = '@mzzsfy/dsh-run-dashboard'
export const SETTINGS_STYLE_ID = 'dsh-run-dashboard-settings-style'
export const SETTINGS_API_BASE = '/api/run-dashboard'

export const SETTINGS_TABS = Object.freeze([
  Object.freeze({ key: 'concurrency', label: '并发' }),
  Object.freeze({ key: 'runtimes', label: '运行库' }),
  Object.freeze({ key: 'data', label: '数据' }),
])

// 与宿主别名同值的局部令牌:值只引用别名,不写 fallback
export const SETTINGS_CSS = [
  ".rd-set{--rd-accent:var(--dsw-alias-brand-primary);--rd-accent-deep:var(--dsw-alias-button-primary-hover);--rd-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);--rd-card:var(--dsw-alias-bg-layer-1);--rd-card-border:var(--dsw-alias-border-l2);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;gap:16px;color:var(--rd-text);font-size:14px;line-height:22px}",
  ".rd-set *{box-sizing:border-box}",
  "/* 模态内容:外壳(遮罩 + 卡片 + 焦点困住)由 client.js 的 ModalShell 提供,",
  "   这里只负责卡片内部的骨架——头部、分区页签与滚动主体 */",
  ".rd-set{flex:1 1 auto;min-height:0}",
  ".rd-set__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px;border-bottom:.5px solid var(--rd-border)}",
  ".rd-set__title{display:grid;gap:2px;min-width:0}",
  ".rd-set__title h2{margin:0;font-size:18px;line-height:26px;font-weight:600}",
  ".rd-set__title p{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}",
  ".rd-set__close{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);font-size:16px;line-height:1}",
  ".rd-set__close:hover{background:var(--rd-hover);color:var(--rd-text)}",
  ".rd-set__body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px;display:grid;gap:16px;align-content:start}",
  ".rd-set__tabs{display:flex;gap:24px;border-bottom:.5px solid var(--rd-border)}",
  ".rd-set__tab{padding:8px 2px;border:0;border-bottom:2px solid transparent;background:none;color:var(--rd-text-sub);font:inherit;font-size:13px;line-height:20px;cursor:pointer}",
  ".rd-set__tab--on{color:var(--rd-text);border-bottom-color:var(--rd-accent);font-weight:600}",
  ".rd-set__card{background:var(--rd-card);border:.5px solid var(--rd-card-border);border-radius:var(--rd-radius-md);padding:10px 16px}",
  ".rd-set__card h3{margin:0 0 8px;font-size:14px;line-height:22px;font-weight:600}",
  ".rd-set__hint{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}",
  ".rd-set__hint--dim{color:var(--rd-text-dim)}",
  ".rd-set__row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:40px;padding:8px 0;border-top:.5px solid var(--rd-border)}",
  ".rd-set__row:first-of-type{border-top:0}",
  ".rd-set__row-text{display:grid;gap:2px;min-width:0}",
  ".rd-set__row-label{font-size:14px;line-height:22px}",
  ".rd-set__row-desc{font-size:12px;line-height:18px;color:var(--rd-text-dim)}",
  ".rd-set__field{display:inline-flex;align-items:center;gap:8px;flex:none}",
  ".rd-set__input{width:72px;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:14px;text-align:right}",
  ".rd-set__input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-set__unit{font-size:11px;line-height:16px;color:var(--rd-text-dim);white-space:nowrap}",
  ".rd-set__btn{height:32px;padding:0 12px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:transparent;color:var(--rd-text);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}",
  ".rd-set__btn:hover:not(:disabled){background:var(--rd-hover)}",
  ".rd-set__btn--primary{background:var(--rd-accent);border-color:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  ".rd-set__btn--primary:hover:not(:disabled){background:var(--rd-accent-deep)}",
  ".rd-set__btn--danger{color:var(--rd-danger)}",
  ".rd-set__btn--danger:hover:not(:disabled){background:var(--rd-hover-danger)}",
  ".rd-set__btn:disabled{opacity:.5;cursor:not-allowed}",
  ".rd-set__list{display:grid;gap:2px}",
  ".rd-set__item{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:36px;padding:6px 8px;border-radius:var(--rd-radius-sm)}",
  ".rd-set__item:hover{background:var(--rd-hover)}",
  ".rd-set__item--pick{cursor:pointer}",
  ".rd-set__item-main{display:grid;gap:2px;min-width:0}",
  ".rd-set__item-name{font-size:13px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".rd-set__path{font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;color:var(--rd-text-sub);word-break:break-all}",
  ".rd-set__badge{flex:none;display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:16px;color:var(--rd-text-sub);background:var(--rd-bg-muted)}",
  ".rd-set__badge--ok{color:var(--rd-ok);background:color-mix(in srgb,var(--rd-ok) 12%,transparent)}",
  ".rd-set__badge--warn{color:var(--rd-warn);background:color-mix(in srgb,var(--rd-warn) 12%,transparent)}",
  ".rd-set__badge--danger{color:var(--rd-danger);background:color-mix(in srgb,var(--rd-danger) 12%,transparent)}",
  "/* 多选行内的勾选用开关形态(track 胶囊 + thumb 圆点),原生 checkbox 保留但视觉隐藏 */",
  ".rd-set__switch{display:inline-flex;align-items:center;gap:8px;cursor:pointer}",
  ".rd-set__switch input[type=\"checkbox\"]{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);border:0}",
  ".rd-set__switch__track{position:relative;flex:none;width:34px;height:19px;border-radius:999px;background:var(--rd-bg-muted);transition:background .15s ease}",
  ".rd-set__switch__thumb{position:absolute;top:3px;left:3px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s ease}",
  ".rd-set__switch input[type=\"checkbox\"]:checked + .rd-set__switch__track{background:var(--rd-accent)}",
  ".rd-set__switch input[type=\"checkbox\"]:checked + .rd-set__switch__track > .rd-set__switch__thumb{transform:translateX(15px)}",
  ".rd-set__switch input[type=\"checkbox\"]:focus-visible + .rd-set__switch__track{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-set__switch input[type=\"checkbox\"]:disabled + .rd-set__switch__track{opacity:.5}",
  ".rd-set__switch:hover .rd-set__switch__track{box-shadow:0 0 0 3px var(--rd-bg-muted)}",
  ".rd-set__empty{padding:16px 0;text-align:center;font-size:14px;line-height:22px;color:var(--rd-text-sub)}",
  ".rd-set__error{margin:0;font-size:13px;line-height:20px;color:var(--rd-text)}",
  ".rd-set__error::before{content:'';display:inline-block;width:6px;height:6px;margin-right:8px;border-radius:50%;background:var(--rd-danger);vertical-align:middle}",
  ".rd-set__notice{margin:0;font-size:13px;line-height:20px;color:var(--rd-warn)}",
  ".rd-set__entry{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:28px;padding:0 8px;border:0;background:transparent;color:var(--rd-text-sub);font:inherit;font-size:12px;cursor:pointer}",
  ".rd-set__entry:hover{background:var(--rd-hover);color:var(--rd-text)}",
  "/* 入口挂在展开卡片的底栏里:与另外三个按钮同高,模态打开时保持按下的视觉 */",
  ".rd-float__foot .rd-set__entry{flex:none;width:auto;height:24px;padding:0 8px;border-radius:var(--rd-radius-sm);justify-content:center}",
  ".rd-float__foot .rd-set__entry:hover{background:var(--rd-hover)}",
  ".rd-float__foot .rd-set__entry[aria-expanded=\"true\"]{background:var(--rd-bg-muted);color:var(--rd-text)}",
  ".rd-set__health{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:8px 16px;border-bottom:.5px solid var(--rd-border);font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-set__health b{font-weight:600;color:var(--rd-text-sub)}",
].join(String.fromCharCode(10))

// 样式注入:按 id 幂等复用,并始终补 data-plugin(宿主 rebuilt 时按标记整批清理)
export function ensureSettingsStyle(documentLike) {
  const doc = documentLike ?? (typeof document === 'undefined' ? null : document)
  if (doc === null) return
  // 复用路径先读属性 schema 再补标记:属性可能被别处整批清掉,
  // 只在属性存在时才刷新值,才能保证"旧代残留"补得回来
  const existing = doc.getElementById(SETTINGS_STYLE_ID) ?? null
  if (existing !== null) {
    if (existing.textContent !== SETTINGS_CSS) existing.textContent = SETTINGS_CSS
    existing.setAttribute('data-plugin', SETTINGS_MODULE_ID)
    return
  }
  // 新建路径的两步分开写:真实 DOM 里改 id 会同步 attributes,替身节点不会,
  // 所以标记必须在 append 之前显式打上,别依赖 id 赋值顺带生效
  const style = doc.createElement('style')
  style.setAttribute('data-plugin', SETTINGS_MODULE_ID)
  style.id = SETTINGS_STYLE_ID
  style.textContent = SETTINGS_CSS
  doc.head.appendChild(style)
}

/**
 * 设置 REST 客户端。所有请求带 cookie(宿主会话),写请求补 JSON content-type——
 * 宿主薄闸门对写方法要求 JSON,漏了就是 400。
 * @param options - `{ base, fetchImpl }`;base 缺省 `/api/run-dashboard`
 */
export function createSettingsApi({ base = SETTINGS_API_BASE, fetchImpl } = {}) {
  const call = async (path, init = {}) => {
    const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
    if (doFetch === null) throw new Error('当前环境没有 fetch')
    const headers = { ...(init.headers ?? {}) }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const response = await doFetch(`${base}${path}`, { credentials: 'same-origin', ...init, headers })
    const text = await response.text()
    let body = null
    try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
    if (!response.ok) {
      const error = new Error(body?.error?.message ?? `请求失败: ${response.status}`)
      error.status = response.status
      error.code = body?.error?.code ?? `http/${response.status}`
      error.body = body
      throw error
    }
    return body
  }
  return {
    readSettings: () => call('/settings'),
    writeSettings: (patch) => call('/settings', { method: 'POST', body: JSON.stringify(patch) }),
    readRuntimes: () => call('/runtimes'),
    detectRuntimes: () => call('/runtimes/detect?dryRun=1'),
    registerRuntime: (entry) => call('/runtimes', { method: 'POST', body: JSON.stringify(entry) }),
    removeRuntime: (kind, id) => call(`/runtimes/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    }),
    clearHistory: () => call('/runs/history', { method: 'POST', body: '{}' }),
  }
}

// 范围校验与宿主同源:不在前端另写一套上下限,直接读 /settings 的 limits
export function clampField(raw, limit) {
  const value = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(value)) return null
  return Math.min(limit.max, Math.max(limit.min, value))
}

// 探测结果按类型分组:面板上每一类一段,pending 勾选默认全选(用户点"登记"才落盘)
export function groupDetected(detected) {
  const kinds = ['node', 'java', 'python', 'dotnet']
  return kinds.map((kind) => ({
    kind,
    entries: (Array.isArray(detected?.[kind]) ? detected[kind] : []).map((entry) => ({
      kind,
      // 探测结果没有 id:登记时按 kind + 版本主号生成,与宿主 mergeDetected 的命名口径一致
      id: `${kind}${String(entry.version ?? 'unknown').split('.')[0]}`,
      label: `${kind} ${entry.version ?? 'unknown'}`,
      path: entry.path,
      version: entry.version ?? null,
    })),
  })).filter((group) => group.entries.length > 0)
}

// 检测结果里已经登记过的条目:按路径比对(宿主也按路径判重)
export function filterUnregistered(groups, pool) {
  const known = new Set()
  for (const kind of Object.keys(pool ?? {})) {
    for (const entry of pool[kind] ?? []) known.add(String(entry.path).toLowerCase())
  }
  return groups
    .map((group) => ({ ...group, entries: group.entries.filter((entry) => !known.has(String(entry.path).toLowerCase())) }))
    .filter((group) => group.entries.length > 0)
}

// 运行历史条数:面板上只展示终态与前缀,这里给出可直接渲染的摘要
export function summarizeRuns(runs) {
  const list = Array.isArray(runs) ? runs : []
  const terminal = list.filter((run) => ['stopped', 'failed', 'build_failed'].includes(run?.state))
  return { total: list.length, terminal: terminal.length, live: list.length - terminal.length }
}

// ---- 组件(React 由调用方注入,本文件不自带 React) ----

/**
 * 快速浮层底部的设置入口。
 * @param props - `{ h, React, onOpen, active }`;h 是 createElement 包装(缺省用 React.createElement)
 */
export function SettingsEntryButton({ h, React, onOpen, active = false } = {}) {
  const create = h ?? ((type, props, ...children) => React.createElement(type, props, ...children))
  return create('button', {
    type: 'button',
    className: 'rd-set__entry',
    'aria-haspopup': 'dialog',
    'aria-expanded': active ? 'true' : 'false',
    title: '并发上限、运行库池与数据目录',
    onClick: onOpen,
  }, create('span', { 'aria-hidden': 'true' }, '⚙'), create('span', null, '设置'))
}

/**
 * 设置面板的内容:由调用方的 ModalShell 套进遮罩与 dialog 卡片里,
 * 因此这里既不带遮罩也不带 aria-modal(那一层由外壳承担)。
 * @param props - `{ h, React, api, onClose }`;api 缺省 createSettingsApi()
 */
export function SettingsPanel({ h, React, api, onClose } = {}) {
  const create = h ?? ((type, props, ...children) => React.createElement(type, props, ...children))
  const client = api ?? createSettingsApi()
  const [tab, setTab] = React.useState('concurrency')
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [settings, setSettings] = React.useState(null)
  const [draft, setDraft] = React.useState({ maxConcurrent: '', instanceLimit: '' })
  const [saving, setSaving] = React.useState(false)
  const [pool, setPool] = React.useState(null)
  const [detected, setDetected] = React.useState([])
  const [picked, setPicked] = React.useState({})
  const [busy, setBusy] = React.useState('')
  const [runs, setRuns] = React.useState(summarizeRuns([]))

  const load = React.useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [settingsBody, poolBody] = await Promise.all([client.readSettings(), client.readRuntimes().catch(() => null)])
      setSettings(settingsBody)
      setDraft({
        maxConcurrent: String(settingsBody?.settings?.maxConcurrent ?? ''),
        instanceLimit: String(settingsBody?.settings?.instanceLimit ?? ''),
      })
      if (poolBody !== null) setPool(poolBody?.pool ?? {})
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setLoading(false)
    }
  }, [client])

  React.useEffect(() => { void load() }, [load])

  const save = async () => {
    if (settings === null) return
    const limits = settings.limits
    const next = {
      maxConcurrent: clampField(draft.maxConcurrent, limits.maxConcurrent),
      instanceLimit: clampField(draft.instanceLimit, limits.instanceLimit),
    }
    if (next.maxConcurrent === null || next.instanceLimit === null) {
      setError('两个上限都必须是数字')
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const body = await client.writeSettings(next)
      setSettings((prev) => ({ ...prev, ...body, settings: body.settings }))
      setDraft({ maxConcurrent: String(body.settings.maxConcurrent), instanceLimit: String(body.settings.instanceLimit) })
      setNotice(body.applied === true ? '已保存并生效' : (body.appliedError?.message ?? '已保存,重启宿主后生效'))
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setSaving(false)
    }
  }

  const detect = async () => {
    setBusy('detect')
    setError('')
    try {
      const body = await client.detectRuntimes()
      const groups = filterUnregistered(groupDetected(body?.detected), pool ?? {})
      setDetected(groups)
      const initial = {}
      for (const group of groups) for (const entry of group.entries) initial[`${entry.kind}/${entry.path}`] = true
      setPicked(initial)
      if (groups.length === 0) setNotice('本机没有探测到新的运行时')
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const registerPicked = async () => {
    setBusy('register')
    setError('')
    try {
      const chosen = detected.flatMap((group) => group.entries.filter((entry) => picked[`${entry.kind}/${entry.path}`] === true))
      for (const entry of chosen) {
        await client.registerRuntime({ kind: entry.kind, id: entry.id, path: entry.path, version: entry.version })
      }
      setDetected([])
      setPicked({})
      const body = await client.readRuntimes()
      setPool(body?.pool ?? {})
      setNotice(`已登记 ${chosen.length} 条`)
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const remove = async (kind, id) => {
    setBusy(`remove:${kind}/${id}`)
    setError('')
    try {
      const body = await client.removeRuntime(kind, id)
      setPool(body?.pool ?? {})
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const clearHistory = async () => {
    setBusy('history')
    setError('')
    try {
      const body = await client.clearHistory()
      setNotice(`已清空 ${body?.cleared?.length ?? 0} 条历史记录`)
      setRuns(summarizeRuns([]))
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const tabBar = create('div', { className: 'rd-set__tabs', role: 'tablist', 'aria-label': '设置分区' },
    ...SETTINGS_TABS.map((item) => create('button', {
      key: item.key,
      type: 'button',
      role: 'tab',
      'aria-selected': tab === item.key ? 'true' : 'false',
      className: `rd-set__tab${tab === item.key ? ' rd-set__tab--on' : ''}`,
      onClick: () => setTab(item.key),
    }, item.label)))

  const fieldOf = (label, description, key, limit) => create('div', { className: 'rd-set__row' },
    create('div', { className: 'rd-set__row-text' },
      create('span', { className: 'rd-set__row-label' }, label),
      create('span', { className: 'rd-set__row-desc' }, description)),
    create('div', { className: 'rd-set__field' },
      create('input', {
        className: 'rd-set__input',
        type: 'number',
        min: limit.min,
        max: limit.max,
        value: draft[key],
        'aria-label': label,
        onChange: (event) => {
          const value = event.target.value
          setDraft((prev) => ({ ...prev, [key]: value }))
        },
      }),
      create('span', { className: 'rd-set__unit' }, '个')))

  const concurrencyPane = settings === null ? null : create(React.Fragment, null,
    create('div', { className: 'rd-set__card' },
      create('h3', null, '并发上限'),
      fieldOf('全局实例上限', `同时运行的服务数上限, ${settings.limits.maxConcurrent.min}-${settings.limits.maxConcurrent.max}`, 'maxConcurrent', settings.limits.maxConcurrent),
      fieldOf('单配置实例上限', `同一配置最多几份实例, ${settings.limits.instanceLimit.min}-${settings.limits.instanceLimit.max};配置自身可覆盖`, 'instanceLimit', settings.limits.instanceLimit)),
    create('div', { className: 'rd-set__row' },
      create('div', { className: 'rd-set__row-text' },
        create('span', { className: 'rd-set__row-label' }, settings.applied === true ? '当前生效值' : '尚未生效'),
        create('span', { className: 'rd-set__row-desc' }, `运行中: ${settings.active.maxConcurrent} / 已保存: ${settings.settings.maxConcurrent}`)),
      create('button', {
        type: 'button',
        className: 'rd-set__btn rd-set__btn--primary',
        disabled: saving,
        onClick: () => { void save() },
      }, saving ? '保存中…' : '保存')))

  const runtimeRows = (kind) => {
    const entries = Array.isArray(pool?.[kind]) ? pool[kind] : []
    if (entries.length === 0) return create('p', { className: 'rd-set__hint rd-set__hint--dim' }, '未登记')
    return create('div', { className: 'rd-set__list' }, ...entries.map((entry) => create('div', { key: `${kind}/${entry.id}`, className: 'rd-set__item' },
      create('div', { className: 'rd-set__item-main' },
        create('span', { className: 'rd-set__item-name' }, `${entry.label ?? entry.id}${entry.version === null || entry.version === undefined ? '' : ` · ${entry.version}`}`),
        create('span', { className: 'rd-set__path' }, entry.path)),
      create('button', {
        type: 'button',
        className: 'rd-set__btn rd-set__btn--danger',
        disabled: busy !== '',
        title: '从运行库池注销',
        'aria-label': `注销 ${entry.id}`,
        onClick: () => void remove(kind, entry.id),
      }, '注销'))))
  }

  const detectBlock = detected.length === 0 ? null : create('div', { className: 'rd-set__card' },
    create('h3', null, '探测到的运行库'),
    create('p', { className: 'rd-set__hint' }, '勾选后登记进运行库池,同一路径已登记的不再列出'),
    create('div', { className: 'rd-set__list' }, ...detected.flatMap((group) => group.entries.map((entry) => {
      const key = `${entry.kind}/${entry.path}`
      return create('label', { key, className: 'rd-set__item' },
        create('div', { className: 'rd-set__item-main' },
          create('span', { className: 'rd-set__item-name' }, `${entry.kind} ${entry.version ?? ''}`),
          create('span', { className: 'rd-set__path' }, entry.path)),
        create('span', { className: 'rd-set__switch' },
          create('input', {
            type: 'checkbox',
            checked: picked[key] === true,
            'aria-label': `登记 ${entry.path}`,
            onChange: (event) => {
              const checked = event.target.checked
              setPicked((prev) => ({ ...prev, [key]: checked }))
            },
          }),
          create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' },
            create('span', { className: 'rd-set__switch__thumb' }))))
    }))),
    create('div', { className: 'rd-set__row' }, create('span', null, ''),
      create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', disabled: busy !== '', onClick: () => void registerPicked() }, '登记所选')))

  const runtimesPane = create(React.Fragment, null,
    create('div', { className: 'rd-set__card' },
      create('h3', null, '运行库池'),
      create('p', { className: 'rd-set__hint' }, '按 id 解析,解析不到就拒绝启动,不会回落 PATH'),
      ...['node', 'java', 'python', 'dotnet'].map((kind) => create('div', { key: kind, className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, kind),
          runtimeRows(kind)),
        create('span', { className: 'rd-set__badge' }, String((pool?.[kind] ?? []).length))))),
    create('div', { className: 'rd-set__card' },
      create('h3', null, '探测本机'),
      create('p', { className: 'rd-set__hint' }, '只读探测,不落盘;勾选后再登记'),
      create('div', { className: 'rd-set__row' }, create('span', null, ''),
        create('button', { type: 'button', className: 'rd-set__btn', disabled: busy !== '', onClick: () => void detect() }, busy === 'detect' ? '探测中…' : '探测本机'))),
    detectBlock)

  const dataPane = settings === null ? null : create(React.Fragment, null,
    create('div', { className: 'rd-set__card' },
      create('h3', null, '数据目录'),
      create('p', { className: 'rd-set__path' }, settings.file.replace(/[\\/][^\\/]+$/u, '')),
      create('p', { className: 'rd-set__hint' }, '缺省在宿主 home 下,可用环境变量 DSH_RUN_DASHBOARD_DATA_DIR 覆盖;设置文件与运行日志都落在这里')),
    create('div', { className: 'rd-set__card' },
      create('h3', null, '运行历史'),
      create('div', { className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, `${runs.total} 条记录`),
          create('span', { className: 'rd-set__row-desc' }, `已结束 ${runs.terminal} · 在跑或排队 ${runs.live};清空只摘已结束的,落盘日志保留`)),
        create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', disabled: busy !== '', onClick: () => void clearHistory() }, busy === 'history' ? '清空中…' : '清空历史'))))

  const paneOf = { concurrency: concurrencyPane, runtimes: runtimesPane, data: dataPane }[tab]

  return create('div', { className: 'rd-set', 'data-slot': 'run-dashboard-settings' },
    create('div', { className: 'rd-set__head' },
      create('div', { className: 'rd-set__title' },
        create('h2', null, '设置'),
        create('p', null, '并发上限、运行库池与数据目录;改动即刻保存')),
      create('button', {
        type: 'button',
        className: 'rd-set__close',
        'data-action': 'close-settings',
        'aria-label': '关闭设置',
        onClick: () => { if (typeof onClose === 'function') onClose() },
      }, '✕')),
    create('div', { className: 'rd-set__body' },
      tabBar,
      loading ? create('p', { className: 'rd-set__hint' }, '加载中…') : null,
      error === '' ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-settings-error': '1' }, error),
      notice === '' ? null : create('p', { className: 'rd-set__notice', role: 'status', 'data-settings-notice': '1' }, notice),
      loading ? null : paneOf))
}