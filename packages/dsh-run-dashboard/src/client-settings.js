// 运行看板设置页:运行环境 / 运行配置 / 运行配置项 三个分区,是配置编辑的唯一入口。
//
// 为什么配置编辑整块搬到这里而不是留在 client.js:
//   悬浮球只承担"运行(启停)、查看(状态/日志)、新建任务",配置的增删改与运行环境属于低频操作,
//   塞进 360px 的悬浮卡片既挤又要点好几层。搬进宿主设置页后两边各司其职,本文件因此也承载
//   配置树 / 扫描勾选 / 表单 / 删除确认这套完整能力。
//
// 为什么本文件自带一份纯逻辑而不是从 client.js import:
//   client 半区是无模块系统的单文件 IIFE(宿主按 client.js 直接注入,没有模块图),
//   不能 import ESM;两边各留一份实现必然漂移,所以纯逻辑只留在这里一份,
//   client.js 通过 SETTINGS-BUILD 段逐字镜像本文件(由 test/client-wire.test.mjs 锁住)。
//
// 接入方式:
//   1. 样式:ensureSettingsStyle(document) 在插件 apply 时注入一次(必须带 data-plugin 标记);
//   2. 分区:插件把 SettingsPanel 注册进宿主设置页的 settings.section 插槽,分区标签由插槽条目给;
//   3. 数据:createSettingsApi({ base }),base 缺省取当前 origin;配置快照由调用方传入的
//      configs 单一实体(订阅 + refresh)持有,悬浮球的候选列表读同一份;
//   4. 实例列表:调用方传入 runs(宿主设置页与悬浮球是两个 React 根,不共享 state)。
//
// 视觉:只用宿主 --dsw-alias-* 语义别名(L1 设置密度:14/22 正文、32 控件、radius-md 容器),
// 不写裸 hex、不给 var() 加 fallback。

export const SETTINGS_MODULE_ID = '@mzzsfy/dsh-run-dashboard'
export const SETTINGS_STYLE_ID = 'dsh-run-dashboard-settings-style'
export const SETTINGS_API_BASE = '/api/run-dashboard'

export const SETTINGS_TABS = Object.freeze([
  Object.freeze({ key: 'environments', label: '运行环境' }),
  Object.freeze({ key: 'runtime', label: '运行配置' }),
  Object.freeze({ key: 'configs', label: '运行配置项' }),
  Object.freeze({ key: 'data', label: '数据' }),
])

// 运行环境的种类顺序与文案。字段面必须与 src/lib/config.mjs 的 validateEnvironment 一一对应:
//   容器类(image/workdir/memory/volumes/ports/env + docker-remote 的 host + 容器名 / 停止即删)
//   wsl-bare(distro/user/cwd/env)
//   本地(只有命令,cwd / env 属于运行配置本身)
export const ENVIRONMENT_KINDS = Object.freeze(['local', 'wslc', 'wsl-bare', 'docker-local', 'docker-remote'])
export const KIND_META = Object.freeze({
  local: Object.freeze({
    label: '本机',
    hint: '在宿主上直接跑,命令与参数原样交给 PTY,路径就是宿主路径',
  }),
  wslc: Object.freeze({
    label: 'WSL 容器 (wslc)',
    hint: '经 wslc 起一个容器再执行,镜像与容器都在 WSL 会话里',
  }),
  'wsl-bare': Object.freeze({
    label: 'WSL 发行版 (裸机)',
    hint: 'wsl.exe 直接在发行版里执行,用发行版里已装好的工具链;没有镜像、挂载与内存概念',
  }),
  'docker-local': Object.freeze({
    label: '本机 Docker',
    hint: '用本机 docker CLI 起容器,命令与挂载都是本机语义',
  }),
  'docker-remote': Object.freeze({
    label: '远程 Docker (ssh)',
    hint: '经 ssh 在远端主机上执行 docker,本机只需要 ssh 客户端;挂载源是远端机器上的路径',
  }),
})
// 各 kind 自己的字段面:一个字段归谁由这张表唯一决定,界面与序列化都读它
export const KIND_FIELDS = Object.freeze({
  local: Object.freeze([]),
  wslc: Object.freeze(['image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
  'wsl-bare': Object.freeze(['distro', 'user', 'cwd', 'env']),
  'docker-local': Object.freeze(['image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
  'docker-remote': Object.freeze(['host', 'image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
})
export const DEFAULT_ENVIRONMENT_KIND = 'local'
// 缺省值与服务端归一化同值(normalizeEnvironment 的 DEFAULT_*):这里只是表单初值,不参与校验
export const DEFAULT_WORKDIR = '/src'
export const DEFAULT_MEMORY = '400m'
// 远端 docker 的 ssh 主机地址;与 config.mjs 的 SSH_HOST_ADDRESS 同形
export const SSH_HOST_PATTERN = /^(ssh:\/\/)?([A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*(:\d{1,5})?$/u

// 与宿主别名同值的局部令牌:值只引用别名,不写 fallback。
// 分区挂在宿主设置页里,不在浮层作用域内(浮层的 --rd-* 在那棵树外面到不了),
// 所以令牌必须在这一层根节点上重挂一份,分区内部的一切只读它
export const SETTINGS_CSS = [
  ".rd-set{--rd-accent:var(--dsw-alias-brand-primary);--rd-accent-deep:var(--dsw-alias-button-primary-hover);--rd-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);--rd-card:var(--dsw-alias-bg-layer-1);--rd-card-border:var(--dsw-alias-border-l2);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;gap:16px;color:var(--rd-text);font-size:14px;line-height:22px}",
  ".rd-set *{box-sizing:border-box}",
  "/* 分区根:标题由插槽条目给,这里只补一句分区说明与页签主体 */",
  ".rd-set__note{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}",
  ".rd-set__body{display:grid;gap:16px;align-content:start}",
  ".rd-set__tabs{display:flex;gap:24px;border-bottom:.5px solid var(--rd-border);overflow-x:auto}",
  ".rd-set__tab{padding:8px 2px;border:0;border-bottom:2px solid transparent;background:none;color:var(--rd-text-sub);font:inherit;font-size:13px;line-height:20px;cursor:pointer;white-space:nowrap}",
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
  ".rd-set__input{width:96px;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:14px;text-align:right}",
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
  ".rd-set__item-main{display:grid;gap:2px;min-width:0;flex:1;text-align:left}",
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
  ".rd-set__health{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:8px 0;border-bottom:.5px solid var(--rd-border);font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-set__health b{font-weight:600;color:var(--rd-text-sub)}",
  "/* 运行环境:kind 选择是一行分段控件,字段区按 kind 整体替换(不同 kind 的字段面不同,不并排铺开) */",
  ".rd-set__kinds{display:flex;flex-wrap:wrap;gap:4px}",
  ".rd-set__kinds .rd-set__btn{height:28px;padding:0 10px;font-size:12px}",
  ".rd-set__kinds .rd-set__btn[aria-pressed=\"true\"]{background:var(--rd-accent);border-color:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  "/* 运行配置项:配置树与表单在页面里同宽排布,行内操作按钮靠右 */",
  ".rd-set__group{display:grid;gap:2px}",
  ".rd-set__group-head{display:flex;align-items:center;gap:6px;min-height:30px;padding:0 8px;border-radius:var(--rd-radius-sm);background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:12px}",
  ".rd-set__group-head button{flex:1;min-width:0;text-align:left;font-size:12px}",
  ".rd-set__acts{display:flex;align-items:center;gap:2px;flex:none}",
  ".rd-set__search{display:flex;align-items:center;gap:6px;height:32px;padding:0 10px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg)}",
  ".rd-set__search input{flex:1;min-width:0;height:26px;border:0;outline:0;background:none;color:var(--rd-text);font:inherit;font-size:13px}",
  ".rd-set__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-set__form{display:grid;gap:10px}",
  ".rd-set__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}",
  ".rd-set__label{display:grid;gap:4px;min-width:0}",
  ".rd-set__label-text{font-size:12px;line-height:18px;color:var(--rd-text-sub)}",
  ".rd-set__label-hint{font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-set__control{width:100%;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:13px}",
  ".rd-set__control:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-set__control--mono{font-family:var(--ds-font-family-code)}",
  "textarea.rd-set__control{height:auto;min-height:60px;padding:6px 8px;resize:vertical;line-height:20px}",
  ".rd-set__pair{display:grid;grid-template-columns:minmax(0,140px) minmax(0,1fr) auto;gap:4px;align-items:center}",
  "/* 删除确认:实心红底,与取消按钮拉开差别 */",
  ".rd-set__confirm{display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:var(--rd-radius-sm);background:var(--rd-danger-wash);font-size:13px;line-height:20px}",
  ".rd-set__confirm-text{flex:1;min-width:0}",
  ".rd-set__confirm .rd-set__btn--danger{background:var(--rd-danger);border-color:var(--rd-danger);color:var(--dsw-alias-bg-base)}",
  ".rd-set__confirm .rd-set__btn--danger:hover:not(:disabled){background:var(--rd-danger);opacity:.9}",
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
 * 配置接口与「运行」面共用同一批 REST:配置在设置页改完,悬浮球读到的是同一份磁盘配置。
 * @param options - { base, fetchImpl };base 缺省 /api/run-dashboard
 */
export function createSettingsApi({ base = SETTINGS_API_BASE, fetchImpl } = {}) {
  const call = async (path, init = {}) => {
    const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
    if (doFetch === null) throw new Error('当前环境没有 fetch')
    const headers = { ...(init.headers ?? {}) }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const response = await doFetch(base + path, { credentials: 'same-origin', ...init, headers })
    const text = await response.text()
    let body = null
    try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
    if (!response.ok) {
      const error = new Error(body?.error?.message ?? "请求失败: " + response.status)
      error.status = response.status
      error.code = body?.error?.code ?? "http/" + response.status
      error.body = body
      throw error
    }
    return body
  }
  const idPath = (id) => "/configs/" + (encodeURIComponent(id))
  return {
    readHealth: () => call('/health'),
    readSettings: () => call('/settings'),
    writeSettings: (patch) => call('/settings', { method: 'POST', body: JSON.stringify(patch) }),
    readRuntimes: () => call('/runtimes'),
    detectRuntimes: () => call('/runtimes/detect?dryRun=1'),
    registerRuntime: (entry) => call('/runtimes', { method: 'POST', body: JSON.stringify(entry) }),
    removeRuntime: (kind, id) => call("/runtimes/" + (encodeURIComponent(kind)) + "/" + (encodeURIComponent(id)), {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    }),
    clearHistory: () => call('/runs/history', { method: 'POST', body: '{}' }),
    // ---- 配置项:读 / 新建 / 改 / 删 / 复制 / 扫描 / 批量落盘 ----
    readConfigs: () => call('/configs'),
    createConfig: (configuration) => call('/configs', { method: 'POST', body: JSON.stringify({ configuration }) }),
    updateConfig: (id, configuration) => call(idPath(id), { method: 'PATCH', body: JSON.stringify({ configuration }) }),
    // DELETE 同样要带 JSON 体:宿主闸门的写方法只接受 application/json
    deleteConfig: (id) => call(idPath(id), { method: 'DELETE', body: '{}' }),
    duplicateConfig: (id) => call(idPath(id), { method: 'POST', body: '{}' }),
    scan: () => call('/scan', { method: 'POST', body: '{}' }),
    saveSuggestions: (suggestions) => call('/configs', { method: 'POST', body: JSON.stringify({ suggestions }) }),
    // ---- 运行环境:工具链可用性、发行版清单、镜像清单、远端主机连通性 ----
    readEnvironments: () => call('/environments'),
    readImages: (bin, host = '') => call('/environments/images?bin=' + encodeURIComponent(bin) + (host === '' ? '' : '&host=' + encodeURIComponent(host))),
    testHosts: (hosts) => call('/environments/test', { method: 'POST', body: JSON.stringify({ hosts }) }),
  }
}

/**
 * 配置名单实体:一份快照 + 订阅 + 显式刷新。
 * 宿主设置页与悬浮窗是两个独立的 React 根,不共享 state,所以配置名单必须有一个
 * 放在两棵树外面的持有者——谁改了配置就 refresh 一次,两棵树的订阅方在同一次 emit 里拿到同一份值。
 * 不轮询:配置只在用户动作里变,变化的时刻就在本进程里,不需要按时间对齐。
 * 读失败不覆写快照(空名单会把用户已经看到的配置全部抹掉),只记错误并把失败抛给调用方。
 * @param options - { read }:read 返回 { configurations, path }
 */
export function createConfigsStore({ read } = {}) {
  const listeners = new Set()
  let snapshot = { configurations: [], path: '', status: 'idle', error: '' }
  let inflight = null
  const emit = () => { for (const listener of listeners) listener(snapshot) }
  const refresh = () => {
    if (inflight !== null) return inflight
    inflight = Promise.resolve()
      .then(() => read())
      .then((body) => {
        snapshot = {
          configurations: Array.isArray(body?.configurations) ? body.configurations : [],
          path: String(body?.path ?? ''),
          status: 'ok',
          error: '',
        }
        return snapshot
      })
      .catch((error) => {
        const message = String(error?.message ?? error)
        snapshot = { ...snapshot, status: 'error', error: message }
        emit()
        throw error
      })
      .finally(() => {
        inflight = null
        emit()
      })
    return inflight
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snapshot,
    refresh,
  }
}

// ---- 纯逻辑:设置项 ----

// 范围校验与宿主同源:不在前端另写一套上下限,直接读 /settings 的 limits。
// 越界的值原样提交(不夹取):服务端会以 settings/range 明确拒绝,静默改成边界值会让"我改了却没效果"无解
export function clampField(raw, limit) {
  const value = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(value)) return null
  return Math.min(limit.max, Math.max(limit.min, value))
}

// 字节数 → 人能读的尺寸:设置项按字节存,界面按 KiB/MiB 说
export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '-'
  const kibi = 1024
  const mebi = kibi * kibi
  if (value >= mebi) return (Math.round((value / mebi) * 10) / 10) + " MiB"
  if (value >= kibi) return (Math.round((value / kibi) * 10) / 10) + " KiB"
  return value + " B"
}

// 运行配置分区要编辑的字段:文案、单位与区间全部来自服务端 limits,前端不复制字面量
export function settingsFieldList(limits) {
  // 服务端读失败时 limits 可能整个缺席,也可能个别项是 null(实测保存失败会把整块换成错误体),
  // 两种情况都退回 1-1 的占位区间,让这一页仍然渲染得出来
  const of = (key) => limits?.[key] ?? { min: 1, max: 1, default: 1 }
  return [
    Object.freeze({
      key: 'maxConcurrent',
      label: '全局实例上限',
      unit: '个',
      hint: "同时运行的服务数上限, " + (of('maxConcurrent').min) + "-" + (of('maxConcurrent').max),
    }),
    Object.freeze({
      key: 'instanceLimit',
      label: '单配置实例上限',
      unit: '个',
      hint: "同一配置最多几份实例, " + (of('instanceLimit').min) + "-" + (of('instanceLimit').max) + ";配置自身可覆盖",
    }),
    Object.freeze({
      key: 'logBufferBytes',
      label: '单实例日志缓冲',
      unit: '字节',
      hint: "每条实例在内存里保留的日志字节数, " + (formatBytes(of('logBufferBytes').min)) + "-" + (formatBytes(of('logBufferBytes').max)) + ";"
        + '改值只对之后新建的实例生效,已运行的实例保持原容量(中途换缓冲会丢已有日志)',
    }),
  ]
}

// 设置补丁:按字段表取出可提交的键,缺项不提交(部分更新),非法数字在这里变成错误而不是 NaN
export function settingsPatchOf(draft, fields) {
  const patch = {}
  for (const field of fields) {
    const raw = String(draft?.[field.key] ?? '').trim()
    if (raw === '') continue
    const value = Number.parseInt(raw, 10)
    if (!Number.isInteger(value)) return { ok: false, error: field.label + "必须是整数" }
    patch[field.key] = value
  }
  return { ok: true, value: patch }
}

// ---- 纯逻辑:运行环境 ----

// 表单初值:kind 缺省的本地环境;字段按 kind 从零开始,不让上一个 kind 的残留字段带过去
export function blankEnvironmentDraft(kind = DEFAULT_ENVIRONMENT_KIND) {
  const fields = KIND_FIELDS[kind] ?? KIND_FIELDS[DEFAULT_ENVIRONMENT_KIND]
  const draft = { kind, image: '', workdir: DEFAULT_WORKDIR, memory: DEFAULT_MEMORY, host: '', distro: '', user: '', cwd: '', volumes: [], ports: [], env: [] }
  // 只留当前 kind 的字段面,其余一律清空:切 kind 时旧字段不该跟着落盘
  const keep = new Set(fields)
  return Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, key === 'kind' || keep.has(key) ? value : (Array.isArray(value) ? [] : '')]))
}

// 已存环境 → 表单草稿(编辑配置时回填)。kind 不在册的按本地处理,与服务端归一化同口径
export function environmentDraftOf(environment) {
  const kind = ENVIRONMENT_KINDS.includes(environment?.kind) ? environment.kind : DEFAULT_ENVIRONMENT_KIND
  const base = blankEnvironmentDraft(kind)
  if (environment === null || typeof environment !== 'object') return base
  return {
    ...base,
    image: str(environment.image),
    workdir: str(environment.workdir) || DEFAULT_WORKDIR,
    memory: str(environment.memory) || DEFAULT_MEMORY,
    host: str(environment.host),
    distro: str(environment.distro),
    user: str(environment.user),
    cwd: str(environment.cwd),
    volumes: (Array.isArray(environment.volumes) ? environment.volumes : []).map((volume) => ({
      host: str(volume?.host), container: str(volume?.container), readonly: volume?.readonly === true,
    })),
    ports: (Array.isArray(environment.ports) ? environment.ports : []).map((port) => ({
      host: port?.host === undefined || port?.host === null ? '' : String(port.host),
      container: port?.container === undefined || port?.container === null ? '' : String(port.container),
    })),
    env: Object.entries(environment.env ?? {}).map(([key, value]) => ({ key, value: String(value) })),
  }
}

const str = (value) => (typeof value === 'string' ? value : '')
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

// 切换 kind:保留两个 kind 共有的字段,其余清空
export function switchEnvironmentKind(draft, kind) {
  const next = blankEnvironmentDraft(kind)
  const keep = new Set(KIND_FIELDS[kind] ?? [])
  for (const key of Object.keys(next)) {
    if (key === 'kind') continue
    if (!keep.has(key) || draft?.[key] === undefined) continue
    next[key] = draft[key]
  }
  return next
}

// 表单草稿 → 提交给 REST 的 environment。空字段一律不写(让服务端默认值生效),
// 不可见的 kind 专属字段也不写:本地环境不接受任何容器字段,写了会被服务端整条拒绝
export function environmentFromDraft(draft) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : DEFAULT_ENVIRONMENT_KIND
  if (kind === DEFAULT_ENVIRONMENT_KIND) return { kind }
  const fields = new Set(KIND_FIELDS[kind])
  const entry = { kind }
  if (fields.has('host') && nonEmpty(draft?.host)) entry.host = draft.host.trim()
  if (fields.has('image') && nonEmpty(draft?.image)) entry.image = draft.image.trim()
  if (fields.has('workdir') && nonEmpty(draft?.workdir)) entry.workdir = draft.workdir.trim()
  if (fields.has('memory') && nonEmpty(draft?.memory)) entry.memory = draft.memory.trim()
  if (fields.has('distro') && nonEmpty(draft?.distro)) entry.distro = draft.distro.trim()
  if (fields.has('user') && nonEmpty(draft?.user)) entry.user = draft.user.trim()
  if (fields.has('cwd') && nonEmpty(draft?.cwd)) entry.cwd = draft.cwd.trim()
  if (fields.has('volumes')) {
    const volumes = (Array.isArray(draft?.volumes) ? draft.volumes : [])
      .filter((volume) => nonEmpty(volume?.host) || nonEmpty(volume?.container))
      .map((volume) => ({ host: str(volume.host).trim(), container: str(volume.container).trim(), ...(volume.readonly === true ? { readonly: true } : {}) }))
    if (volumes.length > 0) entry.volumes = volumes
  }
  if (fields.has('ports')) {
    const ports = (Array.isArray(draft?.ports) ? draft.ports : [])
      .filter((port) => String(port?.host ?? '').trim() !== '' || String(port?.container ?? '').trim() !== '')
      .map((port) => ({ host: Number.parseInt(String(port.host), 10), container: Number.parseInt(String(port.container), 10) }))
    if (ports.length > 0) entry.ports = ports
  }
  if (fields.has('env')) {
    const env = {}
    for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
      const key = str(pair?.key).trim()
      if (key === '') continue
      env[key] = str(pair?.value)
    }
    if (Object.keys(env).length > 0) entry.env = env
  }
  return entry
}

// 环境校验:只校验当前 kind 的字段面,与服务端 validateEnvironment 同口径(服务端仍是权威)
export function environmentErrorOf(draft) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : DEFAULT_ENVIRONMENT_KIND
  const fields = new Set(KIND_FIELDS[kind])
  const portOf = (value) => {
    const text = String(value ?? '').trim()
    return /^\d+$/u.test(text) && Number(text) > 0 && Number(text) <= 65535
  }
  if (fields.has('host')) {
    const host = str(draft?.host).trim()
    if (host === '') return '远程 Docker 必须填写 ssh 主机地址'
    if (!SSH_HOST_PATTERN.test(host)) return 'ssh 主机地址形如 user@server 或 ssh://user@server:端口'
  }
  if (fields.has('image') && !nonEmpty(draft?.image)) return (KIND_META[kind].label) + " 环境必须填写镜像"
  if (fields.has('workdir') && nonEmpty(draft?.workdir) && !/^\/[^/]/u.test(str(draft.workdir).trim())) return '容器工作目录必须是容器内绝对路径(如 /src)'
  if (fields.has('memory') && nonEmpty(draft?.memory) && /\s/u.test(str(draft.memory).trim())) return '内存限额不能含空白(如 400m / 2g)'
  if (fields.has('cwd') && nonEmpty(draft?.cwd)) {
    const cwd = str(draft.cwd).trim()
    if (/^[\\/]{2}/u.test(cwd)) return '发行版内路径不能是 UNC'
    if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/u.test(cwd)) return 'cwd 必须是发行版内绝对路径(/home/app)或 Windows 盘符路径(C:\\work)'
  }
  if (fields.has('volumes')) {
    for (const volume of Array.isArray(draft?.volumes) ? draft.volumes : []) {
      const host = str(volume?.host).trim()
      const container = str(volume?.container).trim()
      if (host === '' && container === '') continue
      if (host === '') return '挂载缺少宿主机路径'
      if (!/^\/[^/]/u.test(container)) return '挂载目标必须是容器内绝对路径'
    }
  }
  if (fields.has('ports')) {
    for (const port of Array.isArray(draft?.ports) ? draft.ports : []) {
      const host = String(port?.host ?? '').trim()
      const container = String(port?.container ?? '').trim()
      if (host === '' && container === '') continue
      if (!portOf(host) || !portOf(container)) return '端口取 1-65535 的整数'
    }
  }
  if (fields.has('env')) {
    for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
      const key = str(pair?.key).trim()
      const value = str(pair?.value)
      if (key === '' && value === '') continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return "环境变量名不合法: " + (key || '(空)')
    }
  }
  return ''
}

// 字段面:当前 kind 在这一格界面上要渲染哪些字段。kind 切换后字段跟着变,靠的就是这一张表
export function environmentFieldSpec(kind, { distros = [] } = {}) {
  const fields = new Set(KIND_FIELDS[kind] ?? [])
  return [
    { key: 'host', label: 'ssh 主机', placeholder: 'user@host:22', shown: fields.has('host'), hint: 'ssh 目标;远端 docker 命令经它执行' },
    { key: 'image', label: '镜像', placeholder: 'node:22-alpine', shown: fields.has('image'), hint: '容器镜像,必须是本地或可拉取的完整名' },
    { key: 'workdir', label: '容器工作目录', placeholder: DEFAULT_WORKDIR, shown: fields.has('workdir'), hint: '容器内绝对路径;未声明挂载时工作区挂到这里' },
    { key: 'memory', label: '内存限额', placeholder: DEFAULT_MEMORY, shown: fields.has('memory'), hint: 'docker 的 --memory,如 400m / 2g' },
    { key: 'distro', label: '发行版', placeholder: 'Ubuntu', shown: fields.has('distro'), hint: 'wsl -l -q 里的名字;留空用默认发行版', options: distros },
    { key: 'user', label: '发行版用户', placeholder: 'root', shown: fields.has('user'), hint: '留空用发行版默认用户' },
    { key: 'cwd', label: '发行版内 cwd', placeholder: '/home/app', shown: fields.has('cwd'), hint: '留空用发行版默认目录;可写 Windows 盘符路径' },
  ].filter((field) => field.shown)
}

// 容器字段分组:挂载 / 端口 / 环境变量三项只在容器类 kind 出现
export function environmentLists(kind) {
  const fields = new Set(KIND_FIELDS[kind] ?? [])
  return { volumes: fields.has('volumes'), ports: fields.has('ports'), env: fields.has('env') }
}

// 工具可用性 → 徽标:每一行说明"这个 kind 现在能不能跑",缺失时给出装什么
export function toolRows(tools) {
  const rows = []
  const one = (key, label, hint) => rows.push({ key, label, ok: tools?.[key] === true, hint: tools?.[key] === true ? '' : hint })
  one('wslc', 'wslc', '未找到 wslc:安装 WSL 后再试')
  one('wsl', 'wsl.exe', '未找到 wsl.exe:运行 wsl --install 安装 WSL')
  one('docker', 'docker CLI', '未找到 docker:本机 Docker 环境需要它')
  one('ssh', 'ssh', '未找到 ssh:远程 docker 环境需要 OpenSSH 客户端')
  const distros = Array.isArray(tools?.distros) ? tools.distros : []
  rows.push({ key: 'distros', label: '发行版', ok: distros.length > 0, hint: distros.length > 0 ? distros.join(' / ') : '一个发行版都没装' })
  return rows
}

// ---- 纯逻辑:运行库池 ----

// 探测结果按类型分组:面板上每一类一段,pending 勾选默认全选(用户点"登记"才落盘)
export function groupDetected(detected) {
  const kinds = ['node', 'java', 'python', 'dotnet']
  return kinds.map((kind) => ({
    kind,
    entries: (Array.isArray(detected?.[kind]) ? detected[kind] : []).map((entry) => ({
      kind,
      // 探测结果没有 id:登记时按 kind + 版本主号生成,与宿主 mergeDetected 的命名口径一致
      id: kind + (String(entry.version ?? 'unknown').split('.')[0]),
      label: kind + " " + (entry.version ?? 'unknown'),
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

// 运行库池的扁平列表:[{ key, kind, id, label }]。池按类型分桶,这里展开供配置表单的下拉用
export function runtimeOptionsOf(pool) {
  if (pool === null || typeof pool !== 'object') return []
  const options = []
  for (const [kind, entries] of Object.entries(pool)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry === 'string') {
        options.push({ key: kind + "/" + entry, kind, id: entry, label: entry + " (" + kind + ")" })
        continue
      }
      const id = String(entry?.id ?? entry?.name ?? '')
      if (id === '') continue
      const label = String(entry?.label ?? entry?.displayName ?? entry?.version ?? id)
      options.push({ key: kind + "/" + id, kind, id, label: label + " (" + kind + ")" })
    }
  }
  return options
}

// 运行历史条数:面板上只展示终态与前缀,这里给出可直接渲染的摘要
export function summarizeRuns(runs) {
  const list = Array.isArray(runs) ? runs : []
  const terminal = list.filter((run) => ['stopped', 'failed', 'build_failed'].includes(run?.state))
  return { total: list.length, terminal: terminal.length, live: list.length - terminal.length }
}

// ---- 纯逻辑:配置项(原悬浮球侧的配置管理,整块迁到这里) ----

// 工程类型 → 中文名。扫描建议、配置树分组、编辑表单共用这一张表
export const KIND_ORDER = Object.freeze(['node', 'java', 'python', 'go', 'cargo', 'dotnet'])
export const KIND_LABEL = Object.freeze({
  node: 'Node.js', java: 'Java', python: 'Python', go: 'Go', cargo: 'Rust / Cargo', dotnet: '.NET', shell: 'Shell', other: '其他',
})
// 命令摘要一行最多多少个字符:再长就截断,完整命令留给编辑表单
export const COMMAND_SUMMARY_LIMIT = 72
// 删除确认的二次确认形态:真正的删除按钮只有在"确认删除"后被点亮
export const DELETE_CONFIRM_TEXT = '确认删除'

// 工程类型 → 中文名。扫描建议、配置树分组、编辑表单共用这一张表
export function kindLabelOf(kind) {
  return KIND_LABEL[kind] ?? (typeof kind === 'string' && kind !== '' ? kind : '其他')
}

// 树分组的排序键:六类工程按固定顺序,自定义类型按名字排在后面,未分类垫底
export function kindOrderOf(kind) {
  const at = KIND_ORDER.indexOf(kind)
  if (at >= 0) return at
  return typeof kind === 'string' && kind !== '' ? KIND_ORDER.length + 1 : KIND_ORDER.length
}

// 命令摘要:结构化命令拼成一行;整行 shellCommand 原样。超长按字符截断并加省略号
export function commandSummaryOf(run, limit = COMMAND_SUMMARY_LIMIT) {
  if (run === null || typeof run !== 'object') return ''
  const raw = typeof run.shellCommand === 'string' && run.shellCommand !== ''
    ? run.shellCommand
    : [run.command ?? '', ...(Array.isArray(run.args) ? run.args : [])].join(' ').trim()
  if (raw.length <= limit) return raw
  return (raw.slice(0, limit - 1)) + "…"
}

// 扫描结果按类型分组:顺序固定(node/java/python/go/cargo/dotnet 在前),
// 组内保留扫描器给出的顺序。空组不出现在结果里
export function groupSuggestions(suggestions) {
  const groups = new Map()
  for (const item of Array.isArray(suggestions) ? suggestions : []) {
    const kind = typeof item?.kind === 'string' && item.kind !== '' ? item.kind : ''
    const list = groups.get(kind) ?? []
    list.push(item)
    groups.set(kind, list)
  }
  return [...groups.entries()]
    .map(([kind, items]) => ({ kind, label: kindLabelOf(kind), items }))
    // 同一位次的类型按类型名排:六类工程的位次互不相同,所以固定顺序不被打破
    .sort((left, right) => kindOrderOf(left.kind) - kindOrderOf(right.kind) || left.kind.localeCompare(right.kind))
}

// 勾选登记表的键:同一条建议在面板里唯一可认的身份是 id(id 冲突的重复建议由扫描器去重)
export const scanKeyOf = (suggestion) => String(suggestion?.id ?? '')
// 面板打开时的初始勾选:一律不勾(默认全不勾是硬要求),已存在的同名项也不勾
export const initialScanSelection = () => new Set()
// 一条建议能不能勾:已存在(同名配置已落盘)的不可勾,面板里标为已存在
export const isSelectable = (suggestion) => suggestion?.exists !== true && suggestion?.id !== undefined && suggestion?.id !== null

// 勾选 → 可提交的建议列表。保持扫描器给出的顺序,过滤掉不可勾项
export function selectedSuggestions(suggestions, selection) {
  const chosen = selection instanceof Set ? selection : new Set(selection ?? [])
  return (Array.isArray(suggestions) ? suggestions : []).filter((item) => chosen.has(scanKeyOf(item)) && isSelectable(item))
}

// 勾选切换:不可勾项点了也不改(避免界面上没反应的沉默),返回新的集合
export function toggleScanSelection(selection, suggestion) {
  const next = new Set(selection instanceof Set ? selection : [])
  const key = scanKeyOf(suggestion)
  if (!isSelectable(suggestion) || key === '') return next
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

// 扫描面板的状态行:统计勾选数与被扫描挡住的部分。截断是限定条件,必须说出来
export function scanSummaryText({ suggestions, selection, truncated, workspace }) {
  const list = Array.isArray(suggestions) ? suggestions : []
  const chosen = selection instanceof Set ? selection.size : 0
  const parts = ["扫描到 " + list.length + " 条建议", "已选 " + chosen]
  if (list.some((item) => item?.exists === true)) parts.push("已存在 " + (list.filter((item) => item.exists === true).length))
  const text = parts.join(' · ')
  return truncated ? text + " · 结果被截断, 建议缩小扫描范围" : text
}

// 配置树:按所属分组折叠,组内按分组排序键与名字排序。
// 分组优先用配置显式声明的 group,没声明时退回 type,都没有的进未分组
export function groupConfigurations(configurations) {
  const groups = new Map()
  for (const entry of Array.isArray(configurations) ? configurations : []) {
    const group = typeof entry?.group === 'string' && entry.group !== ''
      ? entry.group
      : typeof entry?.type === 'string' && entry.type !== ''
        ? entry.type
        : ''
    const list = groups.get(group) ?? []
    list.push(entry)
    groups.set(group, list)
  }
  return [...groups.entries()]
    .map(([group, items]) => ({
      group,
      label: group === '' ? '未分组' : kindLabelOf(group),
      order: group === '' ? KIND_ORDER.length + 2 : kindOrderOf(group),
      items: items.slice().sort((left, right) => String(left.name ?? left.id).localeCompare(String(right.name ?? right.id))),
    }))
    .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label))
}

// 搜索过滤:名称、id、命令摘要三处任一命中即保留(大小写不敏感)。
// 过滤后组内为空的整组消失,不留空壳
export function filterConfigTree(tree, query) {
  const needle = String(query ?? '').trim().toLowerCase()
  const groups = Array.isArray(tree) ? tree : []
  if (needle === '') return groups
  const hit = (entry) => [entry?.name, entry?.id, commandSummaryOf(entry?.run, COMMAND_SUMMARY_LIMIT * 2)]
    .some((field) => String(field ?? '').toLowerCase().includes(needle))
  return groups
    .map((group) => ({ ...group, items: group.items.filter(hit) }))
    .filter((group) => group.items.length > 0)
}

// 折叠状态:默认按分组名记住是否展开,未记录的一律展开(新配置不该躲在折叠里)
export const isGroupOpen = (open, group) => open?.[group] !== false

// 在折叠状态上翻转一组,返回新对象(不修改入参)。未记录视为展开,翻转即关闭
export function toggleGroupOpen(open, group) {
  const next = { ...(open ?? {}) }
  next[group] = !isGroupOpen(open, group)
  return next
}

// 命令形态:整行优先(两种形态互斥),否则读结构化 command + args
export function runFormOf(run) {
  if (typeof run?.shellCommand === 'string' && run.shellCommand !== '') return { mode: 'shell', shellCommand: run.shellCommand, command: '', args: [] }
  return {
    mode: 'command',
    shellCommand: '',
    command: typeof run?.command === 'string' ? run.command : '',
    args: Array.isArray(run?.args) ? run.args.map((arg) => String(arg)) : [],
  }
}

// 空白表单(IDEA 新建配置的初值):名称空、整行命令形态、cwd 走 ${workspace} 投影、常驻服务、本地环境
export function blankConfigurationDraft() {
  return {
    id: '',
    name: '',
    type: '',
    group: '',
    mode: 'shell',
    command: '',
    args: [],
    shellCommand: '',
    cwd: '${workspace}',
    env: [],
    runtime: '',
    readyPattern: '',
    isService: true,
    instanceLimit: '1',
    environment: blankEnvironmentDraft(),
    buildEnabled: false,
    build: { mode: 'command', command: '', args: [], shellCommand: '', cwd: '', timeoutMs: '', outputs: [] },
    beforeRun: [],
  }
}

// 配置 → 表单草稿。env 从对象转成有序键值对数组(编辑时顺序稳定),build 缺省关开关
export function draftOfConfiguration(entry) {
  const base = blankConfigurationDraft()
  if (entry === null || typeof entry !== 'object') return base
  const form = runFormOf(entry.run)
  const build = entry.build ?? null
  const buildForm = build === null ? runFormOf(null) : runFormOf(build)
  return {
    ...base,
    id: String(entry.id ?? ''),
    name: String(entry.name ?? ''),
    type: String(entry.type ?? ''),
    group: String(entry.group ?? ''),
    mode: form.mode,
    command: form.command,
    args: form.args,
    shellCommand: form.shellCommand,
    cwd: typeof entry.cwd === 'string' && entry.cwd !== '' ? entry.cwd : '${workspace}',
    env: Object.entries(entry.env ?? {}).map(([key, value]) => ({ key, value: String(value) })),
    runtime: typeof entry.runtime === 'string' ? entry.runtime : '',
    readyPattern: typeof entry.readyPattern === 'string' ? entry.readyPattern : '',
    isService: entry.isService !== false,
    instanceLimit: String(entry.instanceLimit ?? 1),
    environment: environmentDraftOf(entry.environment),
    buildEnabled: build !== null,
    build: {
      mode: buildForm.mode,
      command: buildForm.command,
      args: buildForm.args,
      shellCommand: buildForm.shellCommand,
      cwd: typeof build?.cwd === 'string' ? build.cwd : '',
      timeoutMs: build?.timeoutMs === undefined || build?.timeoutMs === null ? '' : String(build.timeoutMs),
      outputs: Array.isArray(build?.outputs) ? build.outputs.map((item) => String(item)) : [],
    },
    beforeRun: (Array.isArray(entry.beforeRun) ? entry.beforeRun : []).map((task) => ({
      name: String(task?.name ?? ''),
      mode: typeof task?.shellCommand === 'string' && task.shellCommand !== '' ? 'shell' : 'command',
      command: String(task?.command ?? ''),
      args: Array.isArray(task?.args) ? task.args.map((arg) => String(arg)) : [],
      shellCommand: String(task?.shellCommand ?? ''),
      cwd: String(task?.cwd ?? ''),
      timeoutMs: task?.timeoutMs === undefined || task?.timeoutMs === null ? '' : String(task.timeoutMs),
      continueOnError: task?.continueOnError === true,
    })),
  }
}

// 表单草稿 → 提交给 REST 的配置对象。空字段一律不写(让服务端默认值生效):
//   - 两种命令形态互斥,按 mode 只写一种;
//   - env 空键丢弃(用户点新增环境变量后留空是常态),键重复时后写的赢;
//   - instanceLimit 必须能解析成正整数,否则不写;
//   - build 开关关闭时不写 build;beforeRun 为空数组时不写;
//   - environment 按 kind 只写该 kind 的字段面
export function configurationFromDraft(draft) {
  const entry = { id: String(draft?.id ?? '').trim() }
  const name = String(draft?.name ?? '').trim()
  if (name !== '') entry.name = name
  const type = String(draft?.type ?? '').trim()
  if (type !== '') entry.type = type
  const group = String(draft?.group ?? '').trim()
  if (group !== '') entry.group = group
  const form = draft?.mode === 'shell'
    ? { shellCommand: String(draft?.shellCommand ?? '') }
    : { command: String(draft?.command ?? ''), args: arrayOfLines(draft?.args, { trim: false }) }
  if (form.shellCommand !== undefined) entry.run = { shellCommand: form.shellCommand }
  else entry.run = { command: form.command, args: form.args }
  const cwd = String(draft?.cwd ?? '').trim()
  if (cwd !== '') entry.cwd = cwd
  const env = {}
  for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
    const key = String(pair?.key ?? '').trim()
    if (key === '') continue
    env[key] = String(pair?.value ?? '')
  }
  if (Object.keys(env).length > 0) entry.env = env
  const runtime = String(draft?.runtime ?? '').trim()
  if (runtime !== '') entry.runtime = runtime
  const readyPattern = String(draft?.readyPattern ?? '').trim()
  if (readyPattern !== '') entry.readyPattern = readyPattern
  entry.isService = draft?.isService !== false
  const limit = Number.parseInt(String(draft?.instanceLimit ?? ''), 10)
  if (Number.isInteger(limit) && limit > 0) entry.instanceLimit = limit
  // 本地环境只写 kind:服务端对 local 不接受任何容器字段与 wsl-bare 字段
  entry.environment = environmentFromDraft(draft?.environment ?? blankEnvironmentDraft())
  if (draft?.buildEnabled === true) {
    const buildDraft = draft.build ?? {}
    const build = buildDraft.mode === 'shell'
      ? { shellCommand: String(buildDraft.shellCommand ?? '') }
      : { command: String(buildDraft.command ?? ''), args: arrayOfLines(buildDraft.args, { trim: false }) }
    const buildCwd = String(buildDraft.cwd ?? '').trim()
    if (buildCwd !== '') build.cwd = buildCwd
    const timeout = Number.parseInt(String(buildDraft.timeoutMs ?? ''), 10)
    if (Number.isInteger(timeout) && timeout > 0) build.timeoutMs = timeout
    const outputs = arrayOfLines(buildDraft.outputs)
    if (outputs.length > 0) build.outputs = outputs
    entry.build = build
  }
  const beforeRun = (Array.isArray(draft?.beforeRun) ? draft.beforeRun : []).map((task) => {
    const one = task?.mode === 'shell'
      ? { shellCommand: String(task?.shellCommand ?? '') }
      : { command: String(task?.command ?? ''), args: arrayOfLines(task?.args, { trim: false }) }
    const taskName = String(task?.name ?? '').trim()
    if (taskName !== '') one.name = taskName
    const taskCwd = String(task?.cwd ?? '').trim()
    if (taskCwd !== '') one.cwd = taskCwd
    const timeout = Number.parseInt(String(task?.timeoutMs ?? ''), 10)
    if (Number.isInteger(timeout) && timeout > 0) one.timeoutMs = timeout
    one.continueOnError = task?.continueOnError === true
    return one
  })
  if (beforeRun.length > 0) entry.beforeRun = beforeRun
  return entry
}

// 多行文本 → 数组:每行一项,默认去空白与空行;args 保留空白(参数里的空格有意义,但首尾不算)
export function arrayOfLines(value, { trim = true } = {}) {
  const source = Array.isArray(value) ? value : String(value ?? '').split('\n')
  return source
    .map((item) => (trim ? String(item).trim() : String(item)))
    .filter((item) => (trim ? item !== '' : item.trim() !== ''))
}

// 表单校验:返回第一条错误文案,空串表示可提交。规则与服务端一致,但更早、更具体地说出来。
// 服务端仍是唯一权威(保存时再校验一次),这里只为了避免点保存才报错的那一次往返
export function draftErrorOf(draft) {
  const id = String(draft?.id ?? '').trim()
  if (id === '') return '请填写 id'
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id)) return 'id 只允许字母数字开头, 可含 . _ : -'
  if (draft?.mode === 'shell') {
    if (String(draft?.shellCommand ?? '').trim() === '') return '请填写命令(整行)'
  } else if (String(draft?.command ?? '').trim() === '') {
    return '请填写命令'
  }
  if (draft?.buildEnabled === true) {
    const build = draft.build ?? {}
    if (build.mode === 'shell' ? String(build.shellCommand ?? '').trim() === '' : String(build.command ?? '').trim() === '') {
      return '已开启编译段, 请填写编译命令'
    }
  }
  const env = Array.isArray(draft?.env) ? draft.env : []
  for (const pair of env) {
    const key = String(pair?.key ?? '').trim()
    const value = String(pair?.value ?? '')
    if (key === '' && value === '') continue
    if (key === '') return '环境变量缺少名称'
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return "环境变量名不合法: " + key
  }
  const limit = String(draft?.instanceLimit ?? '').trim()
  if (limit !== '' && !(/^\d+$/u.test(limit) && Number(limit) > 0)) return '实例上限必须是正整数'
  const ready = String(draft?.readyPattern ?? '').trim()
  if (ready !== '') {
    try {
      new RegExp(ready)
    } catch {
      return '就绪正则不是合法表达式'
    }
  }
  for (const [index, task] of (Array.isArray(draft?.beforeRun) ? draft.beforeRun : []).entries()) {
    const filled = task?.mode === 'shell' ? String(task?.shellCommand ?? '').trim() !== '' : String(task?.command ?? '').trim() !== ''
    if (!filled) return "第 " + (index + 1) + " 条启动前任务缺少命令"
  }
  return environmentErrorOf(draft?.environment ?? blankEnvironmentDraft())
}

// 复制一条配置:换一个不与现有 id 冲突的新 id 与显示名,其余字段逐字保留
export function duplicateDraftOf(configurations, entry) {
  const known = new Set((Array.isArray(configurations) ? configurations : []).map((item) => item?.id))
  const stem = String(entry?.id ?? 'config').replace(/-copy\d*$/u, '')
  let id = stem + "-copy"
  for (let n = 2; known.has(id); n += 1) id = stem + "-copy" + n
  const copyOrder = id === stem + "-copy" ? '' : " " + (id.slice(stem.length + 5))
  const draft = draftOfConfiguration(entry)
  return { ...draft, id, name: (entry?.name ?? entry?.id ?? id) + " (副本" + copyOrder + ")" }
}

// 保存后的提示文案:新建、改名、编辑三种结果的措辞分开,用户从提示就能确认动作生效
export function savedTextOf(draft, previousId) {
  const verb = previousId === null || previousId === undefined ? '已新建配置' : previousId === draft?.id ? '已保存配置' : '已改名并保存'
  return verb + ": " + (draft?.name || draft?.id)
}

// ---- 组件(React 由调用方注入,本文件不自带 React) ----

// 开关控件:label > input[type=checkbox] + track > thumb,原生 checkbox 视觉隐藏
function Switch({ create, checked, onChange, label, disabled, field }) {
  return create('label', { className: 'rd-set__switch' },
    create('input', {
      type: 'checkbox',
      checked: checked === true,
      disabled: disabled === true,
      'data-field': field,
      'aria-label': label,
      onChange: (event) => onChange(event.target.checked),
    }),
    create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' })),
    create('span', null, label))
}

// 单行输入:label 作为可见标签,data-field 供自动化定位
function FieldInput({ create, label, value, onChange, placeholder, field, hint, mono, type }) {
  return create('label', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, label),
    create('input', {
      className: "rd-set__control" + (mono === true ? ' rd-set__control--mono' : ''),
      type: type ?? 'text',
      value: value ?? '',
      placeholder: placeholder ?? '',
      'data-field': field,
      'aria-label': label,
      onChange: (event) => onChange(event.target.value),
    }),
    hint === undefined ? null : create('span', { className: 'rd-set__label-hint' }, hint))
}

// 键值对编辑(环境变量 / 容器端口 / 挂载):每行若干格 + 删除,末尾一个添加入口
function PairEditor({ create, pairs, onChange, label, field, columns, blank, addText }) {
  const update = (index, patch) => {
    const next = pairs.slice()
    next[index] = { ...next[index], ...patch }
    onChange(next)
  }
  return create('div', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, label),
    pairs.length === 0
      ? create('span', { className: 'rd-set__label-hint' }, '暂无, 按需添加')
      : pairs.map((pair, index) => create('div', { key: index, className: 'rd-set__pair', 'data-pair': String(index) },
        ...columns.map((column) => create('input', {
          key: column.key,
          className: 'rd-set__control rd-set__control--mono',
          value: pair?.[column.key] ?? '',
          placeholder: column.placeholder,
          'data-field': field + "-" + column.key + "-" + index,
          'aria-label': label + " " + column.label + " " + (index + 1),
          onChange: (event) => update(index, { [column.key]: event.target.value }),
        })),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--danger',
          'data-action': field + "-remove",
          'aria-label': "删除" + label + " " + (index + 1),
          onClick: () => onChange(pairs.filter((_, at) => at !== index)),
        }, '删'))),
    create('div', null, create('button', {
      type: 'button',
      className: 'rd-set__btn',
      'data-action': field + "-add",
      onClick: () => onChange([...pairs, blank()]),
    }, addText)))
}

// 命令形态:结构化(命令 + 参数)与整行命令互斥,mode 决定写哪一边
function CommandFields({ create, draft, onChange, prefix, allowShell = true }) {
  const seg = (mode, label) => create('button', {
    type: 'button',
    className: "rd-set__btn" + (draft.mode === mode ? ' rd-set__btn--primary' : ''),
    'data-action': prefix + "-mode-" + mode,
    'aria-pressed': draft.mode === mode ? 'true' : 'false',
    onClick: () => onChange({ mode }),
  }, label)
  return create('div', { className: 'rd-set__form' },
    allowShell === true
      ? create('div', { className: 'rd-set__kinds' }, seg('command', '命令 + 参数'), seg('shell', '整行命令'))
      : null,
    draft.mode === 'shell'
      ? create('label', { className: 'rd-set__label' },
        create('span', { className: 'rd-set__label-text' }, '命令(整行)'),
        create('textarea', {
          className: 'rd-set__control rd-set__control--mono',
          value: draft.shellCommand ?? '',
          placeholder: '例: npm run dev -- --port 3000',
          'data-field': prefix + "-shell",
          'aria-label': '命令(整行)',
          onChange: (event) => onChange({ shellCommand: event.target.value }),
        }))
      : create('div', { className: 'rd-set__form' },
        create(FieldInput, {
          create,
          label: '命令',
          value: draft.command ?? '',
          placeholder: '例: npm / java / ./gradlew',
          field: prefix + "-command",
          mono: true,
          onChange: (command) => onChange({ command }),
        }),
        create('label', { className: 'rd-set__label' },
          create('span', { className: 'rd-set__label-text' }, '参数(每行一个)'),
          create('textarea', {
            className: 'rd-set__control rd-set__control--mono',
            value: (draft.args ?? []).join(String.fromCharCode(10)),
            placeholder: "run" + (String.fromCharCode(10)) + "dev",
            'data-field': prefix + "-args",
            'aria-label': '参数(每行一个)',
            onChange: (event) => onChange({ args: arrayOfLines(event.target.value, { trim: false }) }),
          }))))
}

// 启动前任务:串行执行,可声明失败是否继续
function BeforeRunEditor({ create, tasks, onChange }) {
  const update = (index, patch) => {
    const next = tasks.slice()
    next[index] = { ...next[index], ...patch }
    onChange(next)
  }
  return create('div', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, '启动前任务(按顺序执行, 在编译之前)'),
    tasks.length === 0 ? create('span', { className: 'rd-set__label-hint' }, '暂无。需要先跑迁移/生成代码时再添加') : null,
    tasks.map((task, index) => create('div', { key: index, className: 'rd-set__group', 'data-before-task': String(index) },
      create('div', { className: 'rd-set__row' },
        create('span', { className: 'rd-set__row-label' }, "任务 " + (index + 1)),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--danger',
          'data-action': 'before-remove',
          'aria-label': "删除任务 " + (index + 1),
          onClick: () => onChange(tasks.filter((_, at) => at !== index)),
        }, '删除')),
      create(FieldInput, {
        create,
        label: '任务名(可选)',
        value: task.name ?? '',
        field: "before-name-" + index,
        onChange: (name) => update(index, { name }),
      }),
      create(CommandFields, {
        create,
        draft: { mode: task.mode ?? 'command', command: task.command ?? '', args: task.args ?? [], shellCommand: task.shellCommand ?? '' },
        prefix: "before-" + index,
        onChange: (patch) => update(index, patch),
      }),
      create('div', { className: 'rd-set__grid' },
        create(FieldInput, {
          create,
          label: '工作目录',
          value: task.cwd ?? '',
          placeholder: '留空跟随配置 cwd',
          field: "before-cwd-" + index,
          mono: true,
          onChange: (cwd) => update(index, { cwd }),
        }),
        create(FieldInput, {
          create,
          label: '超时(ms)',
          value: task.timeoutMs ?? '',
          placeholder: '120000',
          field: "before-timeout-" + index,
          type: 'number',
          onChange: (timeoutMs) => update(index, { timeoutMs }),
        })),
      create(Switch, {
        create,
        checked: task.continueOnError === true,
        label: '失败也继续启动',
        field: "before-continue-" + index,
        onChange: (checked) => update(index, { continueOnError: checked }),
      }))),
    create('div', null, create('button', {
      type: 'button',
      className: 'rd-set__btn',
      'data-action': 'before-add',
      onClick: () => onChange([...tasks, { name: '', mode: 'command', command: '', args: [], shellCommand: '', cwd: '', timeoutMs: '', continueOnError: false }]),
    }, '+ 添加启动前任务')))
}

// 运行环境表单:kind 一行选,字段区只渲染当前 kind 的字段面。切换 kind 由调用方处理(字段整体换)
function EnvironmentEditor({ create, draft, onChange, distros }) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : DEFAULT_ENVIRONMENT_KIND
  const spec = environmentFieldSpec(kind, { distros })
  const lists = environmentLists(kind)
  const setEnv = (patch) => onChange({ ...draft, ...patch })
  return create('div', { className: 'rd-set__form', 'data-section': 'environment' },
    create('div', { className: 'rd-set__kinds', role: 'group', 'aria-label': '运行环境种类' },
      ...ENVIRONMENT_KINDS.map((item) => create('button', {
        key: item,
        type: 'button',
        className: 'rd-set__btn',
        'data-action': "env-kind-" + item,
        'aria-pressed': kind === item ? 'true' : 'false',
        onClick: () => onChange(switchEnvironmentKind(draft, item)),
      }, KIND_META[item].label))),
    create('p', { className: 'rd-set__hint', 'data-env-hint': kind }, KIND_META[kind].hint),
    spec.length === 0 ? null : create('div', { className: 'rd-set__grid' }, ...spec.map((field) => (
      field.options === undefined || field.options.length === 0
        ? create(FieldInput, {
          key: field.key,
          create,
          label: field.label,
          value: draft?.[field.key] ?? '',
          placeholder: field.placeholder,
          field: "env-" + field.key,
          hint: field.hint,
          mono: true,
          onChange: (value) => setEnv({ [field.key]: value }),
        })
        : create('label', { key: field.key, className: 'rd-set__label' },
          create('span', { className: 'rd-set__label-text' }, field.label),
          create('select', {
            className: 'rd-set__control',
            value: draft?.[field.key] ?? '',
            'data-field': "env-" + field.key,
            'aria-label': field.label,
            onChange: (event) => setEnv({ [field.key]: event.target.value }),
          },
          create('option', { value: '' }, '(默认发行版)'),
          ...field.options.map((option) => create('option', { key: option, value: option }, option))),
          create('span', { className: 'rd-set__label-hint' }, field.hint))))),
    lists.volumes
      ? create(PairEditor, {
        create,
        pairs: draft?.volumes ?? [],
        label: '挂载(宿主机 → 容器)',
        field: 'env-volumes',
        addText: '+ 添加挂载',
        blank: () => ({ host: '', container: '', readonly: false }),
        columns: [{ key: 'host', label: '宿主机路径', placeholder: '${workspace}' }, { key: 'container', label: '容器路径', placeholder: '/src' }],
        onChange: (volumes) => setEnv({ volumes }),
      })
      : null,
    lists.ports
      ? create(PairEditor, {
        create,
        pairs: draft?.ports ?? [],
        label: '端口(宿主 → 容器)',
        field: 'env-ports',
        addText: '+ 添加端口',
        blank: () => ({ host: '', container: '' }),
        columns: [{ key: 'host', label: '宿主端口', placeholder: '3000' }, { key: 'container', label: '容器端口', placeholder: '3000' }],
        onChange: (ports) => setEnv({ ports }),
      })
      : null,
    lists.env
      ? create(PairEditor, {
        create,
        pairs: draft?.env ?? [],
        label: '容器环境变量',
        field: 'env-env',
        addText: '+ 添加环境变量',
        blank: () => ({ key: '', value: '' }),
        columns: [{ key: 'key', label: '名称', placeholder: 'NODE_ENV' }, { key: 'value', label: '值', placeholder: 'production' }],
        onChange: (env) => setEnv({ env }),
      })
      : null)
}

// 配置表单:字段与配置 schema 一一对应,校验错误就地显示在底栏上方
function ConfigForm({ create, draft, onChange, onCancel, onSave, mode, error, busy, runtimeOptions, distros }) {
  const set = (patch) => onChange({ ...draft, ...patch })
  return create('div', { className: 'rd-set__form', 'data-section': 'form' },
    create('div', { className: 'rd-set__grid' },
      create(FieldInput, { create, label: '名称', value: draft.name, placeholder: '显示名', field: 'cfg-name', onChange: (name) => set({ name }) }),
      create(FieldInput, { create, label: 'id', value: draft.id, placeholder: 'run-demo', field: 'cfg-id', mono: true, onChange: (id) => set({ id }) }),
      create(FieldInput, { create, label: '类型', value: draft.type, placeholder: 'node / java / go…', field: 'cfg-type', onChange: (type) => set({ type }) }),
      create(FieldInput, { create, label: '分组', value: draft.group, placeholder: '缺省按类型分组', field: 'cfg-group', onChange: (group) => set({ group }) })),
    create(CommandFields, { create, draft, prefix: 'cfg', onChange: (patch) => set(patch) }),
    create(FieldInput, {
      create,
      label: '工作目录(cwd)',
      value: draft.cwd,
      placeholder: '${workspace}',
      field: 'cfg-cwd',
      mono: true,
      hint: '支持 ${workspace} / ${userHome} 变量, 留空视为 ${workspace}',
      onChange: (cwd) => set({ cwd }),
    }),
    create(PairEditor, {
      create,
      pairs: draft.env ?? [],
      label: '环境变量',
      field: 'cfg-env',
      addText: '+ 添加',
      blank: () => ({ key: '', value: '' }),
      columns: [{ key: 'key', label: '名称', placeholder: 'NAME' }, { key: 'value', label: '值', placeholder: 'value' }],
      onChange: (env) => set({ env }),
    }),
    create('div', { className: 'rd-set__grid' },
      create('label', { className: 'rd-set__label' },
        create('span', { className: 'rd-set__label-text' }, '运行库'),
        create('select', {
          className: 'rd-set__control',
          value: draft.runtime ?? '',
          'data-field': 'cfg-runtime',
          'aria-label': '运行库',
          onChange: (event) => set({ runtime: event.target.value }),
        },
        create('option', { value: '' }, '(不指定, 用系统 PATH)'),
        ...(runtimeOptions ?? []).map((option) => create('option', { key: option.key, value: option.id }, option.label)))),
      create(FieldInput, {
        create,
        label: '就绪正则',
        value: draft.readyPattern,
        placeholder: '例: Listening on',
        field: 'cfg-ready',
        mono: true,
        onChange: (readyPattern) => set({ readyPattern }),
      }),
      create(FieldInput, {
        create,
        label: '实例上限',
        value: draft.instanceLimit ?? '',
        placeholder: '1',
        field: 'cfg-limit',
        type: 'number',
        onChange: (instanceLimit) => set({ instanceLimit }),
      })),
    create('div', { className: 'rd-set__row' },
      create(Switch, { create, checked: draft.isService === true, label: '常驻服务', field: 'cfg-service', onChange: (checked) => set({ isService: checked }) }),
      create(Switch, { create, checked: draft.buildEnabled === true, label: '先编译再运行', field: 'cfg-build-on', onChange: (checked) => set({ buildEnabled: checked }) })),
    // 运行环境:在配置里就地声明,字段按 kind 变
    create('div', { className: 'rd-set__card' },
      create('h3', null, '运行环境'),
      create('p', { className: 'rd-set__hint' }, '这条配置在哪跑;缺省本机。容器类的挂载、端口与内存只对该容器生效'),
      create(EnvironmentEditor, {
        create,
        draft: draft.environment ?? blankEnvironmentDraft(),
        distros,
        onChange: (environment) => set({ environment }),
      })),
    draft.buildEnabled === true
      ? create('div', { className: 'rd-set__card', 'data-section': 'build' },
        create('h3', null, '编译段'),
        create(CommandFields, {
          create,
          draft: draft.build ?? { mode: 'command', command: '', args: [], shellCommand: '' },
          prefix: 'cfg-build',
          onChange: (patch) => set({ build: { ...(draft.build ?? {}), ...patch } }),
        }),
        create('div', { className: 'rd-set__grid' },
          create(FieldInput, {
            create,
            label: '编译目录',
            value: draft.build?.cwd ?? '',
            placeholder: '留空跟随 cwd',
            field: 'cfg-build-cwd',
            mono: true,
            onChange: (cwd) => set({ build: { ...draft.build, cwd } }),
          }),
          create(FieldInput, {
            create,
            label: '编译超时(ms)',
            value: draft.build?.timeoutMs ?? '',
            placeholder: '600000',
            field: 'cfg-build-timeout',
            type: 'number',
            onChange: (timeoutMs) => set({ build: { ...draft.build, timeoutMs } }),
          })),
        create(FieldInput, {
          create,
          label: '产物(每行一个, 相对编译目录)',
          value: (draft.build?.outputs ?? []).join(String.fromCharCode(10)),
          placeholder: 'target/classes',
          field: 'cfg-build-outputs',
          mono: true,
          onChange: (outputs) => set({ build: { ...draft.build, outputs: arrayOfLines(outputs) } }),
        }))
      : null,
    create(BeforeRunEditor, { create, tasks: draft.beforeRun ?? [], onChange: (beforeRun) => set({ beforeRun }) }),
    error === '' || error === undefined ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-form-error': '1' }, error),
    create('div', { className: 'rd-set__row' },
      create('span', { className: 'rd-set__row-desc' }, mode === 'edit' ? "编辑 " + draft.id : '新建配置'),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'form-cancel', onClick: onCancel }, '取消'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'form-save',
          disabled: busy === true,
          onClick: onSave,
        }, busy === true ? '保存中…' : (mode === 'edit' ? '保存' : '创建')))))
}

// 删除确认:两步。点删除先进入确认态,再点才真删;取消不改数据
function DeleteConfirm({ create, entry, onCancel, onConfirm, busy }) {
  return create('div', { className: 'rd-set__confirm', 'data-section': 'delete-confirm' },
    create('span', { className: 'rd-set__confirm-text' }, "删除配置「" + (entry?.name ?? entry?.id) + "」? 这一步不可撤销"),
    create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'delete-cancel', disabled: busy === true, onClick: onCancel }, '取消'),
    create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', 'data-action': 'delete-confirm', disabled: busy === true, onClick: onConfirm }, DELETE_CONFIRM_TEXT))
}

// 配置树:按分组折叠,组内每条"名称 + 命令摘要"与编辑 / 复制 / 删除。启动不在这里做(那是悬浮球的职责)
function ConfigTree({ create, tree, open, query, onQuery, onToggleGroup, onEdit, onDuplicate, onDelete, onNew, onScan, busy }) {
  return create('div', { className: 'rd-set__form', 'data-section': 'configs' },
    create('div', { className: 'rd-set__row' },
      create('label', { className: 'rd-set__search' },
        create('span', { 'aria-hidden': 'true' }, '⌕'),
        create('input', {
          type: 'search',
          value: query ?? '',
          placeholder: '搜索配置名 / id / 命令',
          'data-field': 'config-search',
          'aria-label': '搜索配置',
          onChange: (event) => onQuery(event.target.value),
        })),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', 'data-action': 'new-config', disabled: busy === true, onClick: onNew }, '+ 新建配置'),
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan', disabled: busy === true, onClick: onScan }, '⟳ 扫描'))),
    tree.length === 0
      ? create('div', { className: 'rd-set__empty' }, (query ?? '') === '' ? '还没有运行配置, 点「扫描」自动生成或手动新建' : '没有匹配的配置')
      : tree.map((group) => {
        const opened = isGroupOpen(open, group.group)
        return create('div', { key: group.group || '~', className: 'rd-set__group', 'data-group': group.group || '' },
          create('div', { className: 'rd-set__group-head' },
            create('button', {
              type: 'button',
              'data-group-toggle': group.group || '',
              'aria-expanded': opened ? 'true' : 'false',
              onClick: () => onToggleGroup(group.group),
            }, (opened ? '▾' : '▸') + " " + group.label),
            create('span', { className: 'rd-set__badge' }, String(group.items.length))),
          opened
            ? group.items.map((entry) => create('div', { key: entry.id, className: 'rd-set__item', 'data-config': entry.id },
              create('div', { className: 'rd-set__item-main' },
                create('span', { className: 'rd-set__item-name' }, entry.name ?? entry.id),
                create('span', { className: 'rd-set__path' }, (commandSummaryOf(entry.run) || '(未声明命令)') + " · " + (KIND_META[entry.environment?.kind]?.label ?? KIND_META[DEFAULT_ENVIRONMENT_KIND].label))),
              create('div', { className: 'rd-set__acts' },
                create('button', { type: 'button', className: 'rd-set__btn', 'aria-label': "编辑 " + entry.id, title: '编辑', 'data-action': 'edit-config', onClick: () => onEdit(entry) }, '编辑'),
                create('button', { type: 'button', className: 'rd-set__btn', 'aria-label': "复制 " + entry.id, title: '复制', 'data-action': 'duplicate-config', onClick: () => onDuplicate(entry) }, '复制'),
                create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', 'aria-label': "删除 " + entry.id, title: '删除', 'data-action': 'delete-config', onClick: () => onDelete(entry) }, '删除'))))
            : null)
      }))
}

// 扫描结果:按类型分组,默认全不勾,已存在的显示"已存在"且开关禁用
function ScanPanel({ create, scan, selection, onToggle, onClose, onSave, onRescan, busy, error }) {
  const groups = groupSuggestions(scan.suggestions)
  const chosen = selectedSuggestions(scan.suggestions, selection)
  return create('div', { className: 'rd-set__form', 'data-section': 'scan' },
    create('p', { className: 'rd-set__hint', 'data-scan-summary': '1' }, scanSummaryText({ suggestions: scan.suggestions, selection, truncated: scan.truncated })),
    scan.workspace === '' ? null : create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "扫描范围: " + scan.workspace),
    scan.suggestions.length === 0
      ? create('div', { className: 'rd-set__empty' }, '这个工作区里没有找到可运行的工程(需要 package.json / pom.xml / go.mod / Cargo.toml / *.csproj 等清单)')
      : groups.map((group) => create('div', { key: group.kind || '~', className: 'rd-set__group', 'data-scan-group': group.kind || '' },
        create('div', { className: 'rd-set__group-head' }, create('span', null, group.label + " · " + group.items.length)),
        ...group.items.map((item) => create('div', {
          key: scanKeyOf(item),
          className: 'rd-set__item',
          'data-scan-item': scanKeyOf(item),
          'data-exists': item.exists === true ? '1' : '0',
        },
        create('label', { className: 'rd-set__switch' },
          create('input', {
            type: 'checkbox',
            checked: selection.has(scanKeyOf(item)) && isSelectable(item),
            disabled: !isSelectable(item),
            'data-field': 'scan-check',
            'aria-label': "选择 " + (item.name ?? item.id),
            onChange: () => onToggle(item),
          }),
          create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' }))),
        create('div', { className: 'rd-set__item-main' },
          create('span', { className: 'rd-set__item-name' }, item.name ?? item.id),
          create('span', { className: 'rd-set__path' }, "命令: " + (commandSummaryOf(item.run, COMMAND_SUMMARY_LIMIT * 2) || '-')),
          create('span', { className: 'rd-set__path' }, "目录: " + (item.cwd ?? '-'))),
        item.exists === true ? create('span', { className: 'rd-set__badge' }, '已存在') : null)))),
    error === '' || error === undefined ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-scan-error': '1' }, error),
    create('div', { className: 'rd-set__row' },
      create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan-close', onClick: onClose }, '关闭'),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan-again', onClick: onRescan, disabled: busy === true }, '⟳ 重新扫描'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'scan-save',
          disabled: busy === true || chosen.length === 0,
          onClick: onSave,
        }, busy === true ? '保存中…' : "保存选中的 " + chosen.length + " 条"))))
}

/**
 * 宿主设置页的「运行看板」分区。根节点就是分区本身,不带遮罩、不带 dialog 语义,
 * 分区标签由插槽条目给,这里只补分区内部骨架。
 *
 * 数据只有一份:配置快照由调用方传入的 configs 实体持有(悬浮球挑配置读同一份),
 * 分区只负责改,改完调 configs.refresh() 让两棵树一起刷到新值。
 *
 * @param props - { h, React, api, configs, runs }
 *   - api:缺省 createSettingsApi()
 *   - configs:配置名单实体 { subscribe, getSnapshot, refresh },缺省本分区自建一份
 *   - runs:实例列表(本分区的宿主数据源按需轮询,不依赖悬浮球是否挂着)
 */
export function SettingsPanel(props = {}) {
  // 分区由工厂里的实现本体直接渲染。不绕 useContext:分区跑在宿主设置页的 React 根里,
  // 那份 React 可能不是本模块注入的同一个副本,跨副本读 Context 会读到 null 并直接崩
  return SettingsPanelImpl(props)
}

// 分区的实现本体:组件体里的 SET_* 名字太多,逐个列进 props 不现实
export function SettingsPanelImpl({ h, React, api, configs, runs } = {}) {
  const create = h
  const client = React.useMemo(() => api ?? createSettingsApi(), [api])
  // 配置名单:调用方给了共享实体就用它,没给就自建——两条路读的是同一批 REST,写入后都 refresh
  const store = React.useMemo(() => configs ?? createConfigsStore({
    read: () => createSettingsApi({ base: SETTINGS_API_BASE }).readConfigs(),
  }), [configs])
  const storeState = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const configsRef = React.useRef(configs)
  // 实例列表快照:父组件每拍给一份新数组,这里只留最新一份给历史摘要用
  const runsRef = React.useRef(Array.isArray(runs) ? runs : [])
  runsRef.current = Array.isArray(runs) ? runs : []
  const [tab, setTab] = React.useState(SETTINGS_TABS[0].key)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [health, setHealth] = React.useState(null)
  const [settings, setSettings] = React.useState(null)
  // 设置项草稿与配置表单草稿是两件事:前者是数字字符串,后者是一整份配置。共用一个 state 会让关表单把设置项一起清空
  const [settingsDraft, setSettingsDraft] = React.useState({})
  const [saving, setSaving] = React.useState(false)
  const [pool, setPool] = React.useState(null)
  const [detected, setDetected] = React.useState([])
  const [picked, setPicked] = React.useState({})
  const [busy, setBusy] = React.useState('')
  const [environments, setEnvironments] = React.useState(null)
  // 配置项:面板内三态(tree / scan / form)+ 编辑对象与删除确认
  const [configPath, setConfigPath] = React.useState('')
  const [view, setView] = React.useState('tree')
  const [query, setQuery] = React.useState('')
  const [openGroups, setOpenGroups] = React.useState({})
  const [draft, setDraft] = React.useState(null)
  const [editingId, setEditingId] = React.useState(null)
  const [draftError, setDraftError] = React.useState('')
  const [pendingDelete, setPendingDelete] = React.useState(null)
  const [scan, setScan] = React.useState(null)
  const [selection, setSelection] = React.useState(() => initialScanSelection())
  const panelRef = React.useRef({})
  panelRef.current = { view, draft, editingId, scan, selection, pendingDelete }

  // 配置快照:共享实体的最新一帧 + 这份快照上出现的配置文件路径。
  // 路径随名单一起落地:它挂在 configs 之外的 REST 字段上,由同一拍写入
  const configsList = storeState.configurations
  React.useEffect(() => {
    if (storeState.path !== '') setConfigPath(storeState.path)
  }, [storeState.path])

  // 保存 / 复制 / 删除之后统一走这里:刷共享实体,悬浮球的候选列表下一拍就是同一份磁盘配置
  const loadConfigs = React.useCallback(async () => {
    await store.refresh()
    return store.getSnapshot()
  }, [store])

  const load = React.useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [healthBody, settingsBody, poolBody, envBody] = await Promise.all([
        client.readHealth().catch(() => null),
        client.readSettings(),
        client.readRuntimes().catch(() => null),
        client.readEnvironments().catch(() => null),
      ])
      if (healthBody !== null) setHealth(healthBody)
      setSettings(settingsBody)
      setSettingsDraft(Object.fromEntries(settingsFieldList(settingsBody?.limits).map((field) => [
        field.key,
        String(settingsBody?.settings?.[field.key] ?? ''),
      ])))
      if (poolBody !== null) setPool(poolBody?.pool ?? {})
      if (envBody !== null) setEnvironments(envBody)
      await loadConfigs().catch((cause) => setError(cause?.message ?? String(cause)))
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setLoading(false)
    }
  }, [client, loadConfigs])

  React.useEffect(() => { void load() }, [load])
  // 每次进入分区都重拉配置名单:另一个标签页或别的入口改过配置,分区的首次快照不能是旧的
  React.useEffect(() => {
    if (configsRef.current === undefined || configsRef.current === null) return undefined
    void configsRef.current.refresh().catch(() => {})
    return undefined
  }, [])

  const saveSettings = async () => {
    if (settings === null) return
    const patch = settingsPatchOf(settingsDraft, settingsFieldList(settings.limits))
    if (!patch.ok) {
      setError(patch.error)
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const body = await client.writeSettings(patch.value)
      // 只取认得的字段:整块展开会把 active / limits / settings 一起抹成 undefined,
      // 下一帧读 active.maxConcurrent 就把整块 overlay 掀掉
      setSettings((prev) => ({
        ...prev,
        settings: body.settings ?? prev?.settings,
        defaults: body.defaults ?? prev?.defaults,
        active: body.active ?? prev?.active,
        applied: body.applied ?? prev?.applied,
        limits: body.limits ?? prev?.limits,
        file: body.file ?? prev?.file,
      }))
      setSettingsDraft(Object.fromEntries(settingsFieldList((body.limits ?? settings?.limits)).map((field) => [field.key, String((body.settings ?? settings?.settings)?.[field.key] ?? '')])))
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
      for (const group of groups) for (const entry of group.entries) initial[entry.kind + "/" + entry.path] = true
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
      const chosen = detected.flatMap((group) => group.entries.filter((entry) => picked[entry.kind + "/" + entry.path] === true))
      for (const entry of chosen) {
        await client.registerRuntime({ kind: entry.kind, id: entry.id, path: entry.path, version: entry.version })
      }
      setDetected([])
      setPicked({})
      const body = await client.readRuntimes()
      setPool(body?.pool ?? {})
      setNotice("已登记 " + chosen.length + " 条")
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const removeRuntime = async (kind, id) => {
    setBusy("remove:" + kind + "/" + id)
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
      setNotice("已清空 " + (body?.cleared?.length ?? 0) + " 条历史记录")
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  // ---- 配置项:新建 / 编辑 / 保存 / 复制 / 删除 / 扫描 ----
  const openCreate = () => {
    const next = blankConfigurationDraft()
    setView('form')
    setEditingId(null)
    setDraftError('')
    setError('')
    setPendingDelete(null)
    panelRef.current = { ...panelRef.current, view: 'form', draft: next, editingId: null }
  }
  const openEdit = (entry) => {
    const next = draftOfConfiguration(entry)
    setView('form')
    setEditingId(entry.id)
    setDraft(next)
    setDraftError('')
    setError('')
    setPendingDelete(null)
    panelRef.current = { ...panelRef.current, view: 'form', draft: next, editingId: entry.id }
  }
  const updateDraft = (next) => {
    setDraft(next)
    setDraftError(draftErrorOf(next))
    panelRef.current = { ...panelRef.current, draft: next }
  }
  const closeForm = () => {
    setView('tree')
    setDraft(null)
    setEditingId(null)
    setDraftError('')
    panelRef.current = { ...panelRef.current, view: 'tree', draft: null, editingId: null }
  }
  const saveDraft = async () => {
    const current = panelRef.current
    const form = current.draft
    if (form === null || form === undefined) return
    const invalid = draftErrorOf(form)
    if (invalid !== '') {
      setDraftError(invalid)
      return
    }
    const entry = configurationFromDraft(form)
    const previousId = current.editingId
    setBusy('save')
    setDraftError('')
    setError('')
    try {
      if (previousId === null || previousId === undefined) await client.createConfig(entry)
      else await client.updateConfig(previousId, entry)
      await loadConfigs()
      setNotice(savedTextOf(form, previousId))
      closeForm()
    } catch (cause) {
      setDraftError("保存失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const duplicate = async (entry) => {
    setBusy('duplicate')
    setError('')
    try {
      const body = await client.duplicateConfig(entry.id)
      await loadConfigs()
      setNotice("已复制为 " + (body?.configuration?.id ?? ''))
    } catch (cause) {
      setError("复制失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const confirmDelete = async () => {
    const target = panelRef.current.pendingDelete
    if (target === null || target === undefined) return
    setBusy('delete')
    setError('')
    try {
      await client.deleteConfig(target.id)
      await loadConfigs()
      setNotice("已删除 " + (target.name ?? target.id))
      setPendingDelete(null)
      panelRef.current = { ...panelRef.current, pendingDelete: null }
    } catch (cause) {
      setError("删除失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const runScan = async () => {
    setBusy('scan')
    setError('')
    try {
      const body = await client.scan()
      setScan({
        suggestions: Array.isArray(body?.suggestions) ? body.suggestions : [],
        truncated: body?.truncated === true,
        workspace: body?.workspace ?? '',
      })
      setSelection(initialScanSelection())
      setView('scan')
      panelRef.current = { ...panelRef.current, view: 'scan' }
    } catch (cause) {
      setScan({ suggestions: [], truncated: false, workspace: '' })
      setView('scan')
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }
  const saveScan = async () => {
    const chosen = selectedSuggestions(panelRef.current.scan?.suggestions ?? [], panelRef.current.selection)
    if (chosen.length === 0) return
    setBusy('save-scan')
    setError('')
    try {
      const body = await client.saveSuggestions(chosen)
      const added = Array.isArray(body?.added) ? body.added : []
      const skipped = Array.isArray(body?.skipped) ? body.skipped : []
      setNotice('已保存 ' + added.length + ' 条配置' + (skipped.length > 0 ? ', 跳过 ' + skipped.length + ' 条已存在的' : ''))
      await loadConfigs()
      setView('tree')
      setScan(null)
      setSelection(initialScanSelection())
    } catch (cause) {
      setError("保存失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }

  const tabBar = create('div', { className: 'rd-set__tabs', role: 'tablist', 'aria-label': '设置分区' },
    ...SETTINGS_TABS.map((item) => create('button', {
      key: item.key,
      type: 'button',
      role: 'tab',
      'data-tab': item.key,
      'aria-selected': tab === item.key ? 'true' : 'false',
      className: "rd-set__tab" + (tab === item.key ? ' rd-set__tab--on' : ''),
      onClick: () => setTab(item.key),
    }, item.label)))

  // 分区一:运行环境(工具链可用性 + 五种 kind 的字段面说明 + 远端主机连通性)
  const runtimesAll = runtimeOptionsOf(pool ?? {})
  const environmentsPane = create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'env-kinds' },
      create('h3', null, '运行环境'),
      create('p', { className: 'rd-set__hint' }, '每条运行配置在「运行配置项」里选一种环境;同一种环境在不同配置里的镜像与挂载可以不同,这里给出每种环境要填哪些字段'),
      ...ENVIRONMENT_KINDS.map((kind) => create('div', { key: kind, className: 'rd-set__row', 'data-env-kind': kind },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, KIND_META[kind].label),
          create('span', { className: 'rd-set__row-desc' }, KIND_META[kind].hint),
          create('span', { className: 'rd-set__row-desc' }, KIND_FIELDS[kind].length === 0 ? '字段: 只用配置自己的命令' : "字段: " + (KIND_FIELDS[kind].join(' / ')))))),
    create('div', { className: 'rd-set__card', 'data-section': 'env-tools' },
      create('h3', null, '工具链'),
      create('p', { className: 'rd-set__hint' }, '本机探测结果;缺失的工具只影响对应的环境,不影响本机环境'),
      ...toolRows(environments?.tools ?? {}).map((row) => create('div', { key: row.key, className: 'rd-set__row', 'data-tool': row.key },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, row.label),
          row.ok ? null : create('span', { className: 'rd-set__row-desc' }, row.hint)),
        create('span', { className: "rd-set__badge " + (row.ok ? 'rd-set__badge--ok' : 'rd-set__badge--warn') }, row.ok ? '可用' : '缺失'))),
      create('div', { className: 'rd-set__row' },
        create('span', { className: 'rd-set__row-desc' }, '探测只读,不改任何配置'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn',
          'data-action': 'env-refresh',
          disabled: loading,
          onClick: () => {
            void client.readEnvironments()
              .then((body) => setEnvironments(body))
              .catch((cause) => setError(cause?.message ?? String(cause)))
          },
        }, '重新探测')))))

  // 分区二:运行配置(全局并发、单配置上限、日志缓冲)+ 运行库池
  const runtimeRows = (kind) => {
    const entries = Array.isArray(pool?.[kind]) ? pool[kind] : []
    if (entries.length === 0) return create('p', { className: 'rd-set__hint rd-set__hint--dim' }, '未登记')
    return create('div', { className: 'rd-set__list' }, ...entries.map((entry) => create('div', { key: kind + "/" + entry.id, className: 'rd-set__item', 'data-runtime': kind + "/" + entry.id },
      create('div', { className: 'rd-set__item-main' },
        create('span', { className: 'rd-set__item-name' }, (entry.label ?? entry.id) + (entry.version === null || entry.version === undefined ? '' : ' · ' + entry.version)),
        create('span', { className: 'rd-set__path' }, entry.path)),
      create('button', {
        type: 'button',
        className: 'rd-set__btn rd-set__btn--danger',
        disabled: busy !== '',
        title: '从运行库池注销',
        'aria-label': "注销 " + entry.id,
        onClick: () => void removeRuntime(kind, entry.id),
      }, '注销'))))
  }
  const detectBlock = detected.length === 0 ? null : create('div', { className: 'rd-set__card', 'data-block': 'detected' },
    create('h3', null, '探测到的运行库'),
    create('p', { className: 'rd-set__hint' }, '勾选后登记进运行库池,同一路径已登记的不再列出'),
    create('div', { className: 'rd-set__list' }, ...detected.flatMap((group) => group.entries.map((entry) => {
      const key = entry.kind + "/" + entry.path
      return create('label', { key, className: 'rd-set__item', 'data-detected': key },
        create('div', { className: 'rd-set__item-main' },
          create('span', { className: 'rd-set__item-name' }, entry.kind + " " + (entry.version ?? '')),
          create('span', { className: 'rd-set__path' }, entry.path)),
        create('span', { className: 'rd-set__switch' },
          create('input', {
            type: 'checkbox',
            checked: picked[key] === true,
            'aria-label': "登记 " + entry.path,
            onChange: (event) => {
              const checked = event.target.checked
              setPicked((prev) => ({ ...prev, [key]: checked }))
            },
          }),
          create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' }))))
    }))),
    create('div', { className: 'rd-set__row' }, create('span', null, ''),
      create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', disabled: busy !== '', onClick: () => void registerPicked() }, '登记所选')))

  // 数据缺省一律给空对象:设置在读失败时是 null,这里再按"有没有值"分支判断会漏掉字段映射那一步
  const settingsView = settings ?? {}
  const limitOf = (key) => settingsView.limits?.[key] ?? { min: 1, max: 1, default: 1 }
  const savedOf = (key) => settingsView.settings?.[key] ?? ''
  const activeOf = (key) => settingsView.active?.[key] ?? ''
  const draftOf = (key) => settingsDraft?.[key] ?? ''
  const runtimePane = settings === null ? create('p', { className: 'rd-set__hint' }, '设置读取失败,运行配置这一页暂时没有可改的项') : create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'settings' },
      create('h3', null, '运行配置'),
      ...settingsFieldList(settingsView.limits).map((field) => create('div', { key: field.key, className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, field.label),
          create('span', { className: 'rd-set__row-desc' }, field.hint)),
        create('div', { className: 'rd-set__field' },
          create('input', {
            className: 'rd-set__input',
            type: 'number',
            min: limitOf(field.key).min,
            max: limitOf(field.key).max,
            value: draftOf(field.key),
            'data-field': field.key,
            'aria-label': field.label,
            onChange: (event) => {
              const value = event.target.value
              setSettingsDraft((prev) => ({ ...prev, [field.key]: value }))
            },
          }),
          create('span', { className: 'rd-set__unit' }, field.unit === '字节' ? formatBytes(draftOf(field.key)) : field.unit)))),
      create('div', { className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label', 'data-applied': settingsView.applied === true ? '1' : '0' }, settingsView.applied === true ? '当前生效值' : '尚未生效'),
          create('span', { className: 'rd-set__row-desc' }, "运行中: " + activeOf('maxConcurrent') + " / 已保存: " + savedOf('maxConcurrent'))),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'settings-save',
          disabled: saving,
          onClick: () => { void saveSettings() },
        }, saving ? '保存中…' : '保存'))),
    create('div', { className: 'rd-set__card', 'data-section': 'runtimes' },
      create('h3', null, '运行库池'),
      create('p', { className: 'rd-set__hint' }, '按 id 解析,解析不到就拒绝启动,不会回落 PATH'),
      ...['node', 'java', 'python', 'dotnet'].map((kind) => create('div', { key: kind, className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, kind),
          runtimeRows(kind)),
        create('span', { className: 'rd-set__badge' }, String((pool?.[kind] ?? []).length)))),
      create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "已登记 " + runtimesAll.length + " 条"),
      create('div', { className: 'rd-set__row' }, create('span', null, ''),
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'settings-detect', disabled: busy !== '', onClick: () => void detect() }, busy === 'detect' ? '探测中…' : '探测本机'))),
    detectBlock)

  // 分区三:运行配置项(配置树 / 扫描 / 表单 / 删除确认)
  const distros = Array.isArray(environments?.distros) ? environments.distros : []
  const tree = filterConfigTree(groupConfigurations(configsList), query)
  const configsPane = create(React.Fragment, null,
    view === 'form'
      ? create('div', { className: 'rd-set__card' },
        create('h3', null, editingId === null ? '新建运行配置' : "编辑配置 — " + editingId),
        create(ConfigForm, {
          create,
          draft: draft ?? blankConfigurationDraft(),
          mode: editingId === null ? 'create' : 'edit',
          error: draftError,
          busy: busy === 'save',
          runtimeOptions: runtimesAll,
          distros,
          onChange: updateDraft,
          onCancel: closeForm,
          onSave: () => { void saveDraft() },
        }))
      : view === 'scan'
        ? create('div', { className: 'rd-set__card' },
          create('h3', null, '扫描结果 — 勾选后保存'),
          create(ScanPanel, {
            create,
            scan: scan ?? { suggestions: [], truncated: false, workspace: '' },
            selection,
            busy: busy === 'save-scan',
            error: '',
            onToggle: (item) => setSelection((current) => toggleScanSelection(current, item)),
            onClose: () => setView('tree'),
            onRescan: () => { void runScan() },
            onSave: () => { void saveScan() },
          }))
        : create('div', { className: 'rd-set__card' },
          create(ConfigTree, {
            create,
            tree,
            open: openGroups,
            query,
            busy: busy !== '',
            onQuery: setQuery,
            onToggleGroup: (group) => setOpenGroups((current) => toggleGroupOpen(current, group)),
            onEdit: openEdit,
            onDuplicate: (entry) => { void duplicate(entry) },
            onDelete: (entry) => {
              setPendingDelete(entry)
              panelRef.current = { ...panelRef.current, pendingDelete: entry }
            },
            onNew: openCreate,
            onScan: () => { void runScan() },
          }),
          pendingDelete === null ? null : create(DeleteConfirm, {
            create,
            entry: pendingDelete,
            busy: busy === 'delete',
            onCancel: () => {
              setPendingDelete(null)
              panelRef.current = { ...panelRef.current, pendingDelete: null }
            },
            onConfirm: () => { void confirmDelete() },
          }),
          configPath === '' ? null : create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "配置文件: " + configPath)))

  // 分区四:数据目录、运行历史、健康信息
  const history = summarizeRuns(runsRef.current)
  const dataPane = create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'data' },
      create('h3', null, '数据目录'),
      create('p', { className: 'rd-set__path' }, String(settingsView.file ?? '').replace(/[\\/][^\\/]*$/u, '')),
      create('p', { className: 'rd-set__hint' }, '缺省在宿主 home 下,可用环境变量 DSH_RUN_DASHBOARD_DATA_DIR 覆盖;设置文件与运行日志都落在这里')),
    create('div', { className: 'rd-set__card', 'data-section': 'history' },
      create('h3', null, '运行历史'),
      create('div', { className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, history.total + " 条记录"),
          create('span', { className: 'rd-set__row-desc' }, "已结束 " + history.terminal + " · 在跑或排队 " + history.live + ";清空只摘已结束的,落盘日志保留")),
        create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', disabled: busy !== '', onClick: () => void clearHistory() }, busy === 'history' ? '清空中…' : '清空历史'))))

  const paneOf = { environments: environmentsPane, runtime: runtimePane, configs: configsPane, data: dataPane }[tab]
  const healthText = health === null ? null : [
    health.platform === undefined ? null : ['平台', health.platform],
    health.workspace === undefined ? null : ['工作区', health.workspace],
    health.dataDir === undefined ? null : ['数据', health.dataDir],
  ].filter(Boolean)

  return create('div', { className: 'rd-set', 'data-slot': 'run-dashboard-settings' },
    // 分区标题由插槽条目给,这里只留一句说明:哪些事在这里改,哪些事归悬浮球
    create('p', { className: 'rd-set__note' }, '运行环境、运行配置与配置项都在这里改;悬浮球只管运行与查看'),
    healthText === null ? null : create('p', { className: 'rd-set__health', 'data-health': '1' },
      ...healthText.flatMap(([label, value]) => [create('span', { key: label }, create('b', null, label + " "), String(value))])),
    create('div', { className: 'rd-set__body' },
      tabBar,
      loading ? create('p', { className: 'rd-set__hint' }, '加载中…') : null,
      error === '' ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-settings-error': '1' }, error),
      notice === '' ? null : create('p', { className: 'rd-set__notice', role: 'status', 'data-settings-notice': '1' }, notice),
      loading ? null : paneOf))
}
