(() => {
// 设置页「穿透隧道」分区: 已开放列表 + 本机端口发现 + 创建/编辑弹窗。
// 无构建: createElement + 一次性样式注入; IIFE 书挡, 顶层零词法声明。

/* LOGIC-BEGIN */
const API_PREFIX = '/api/tunnel'
const SECTION_ID = 'tunnel'
const SECTION_LABEL = '穿透隧道'
const SECTION_ORDER = 47
const COPY_FLASH_MS = 1200
const MENU_GAP = 6
const MENU_MARGIN = 8
const REQUEST_TIMEOUT_MS = 15 * 1000
const PROBE_DEBOUNCE_MS = 350
const PORT_MIN = 1
const PORT_MAX = 65535
const PORT_LIMIT = 8
const PATH_PREFIX = '/p/'
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const NAME_HAS_LETTER_RE = /[a-z]/
const FULL_DOMAIN_MAX = 253
const DOMAIN_LABEL_MAX = 63
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const IDLE_STOP_MIN = 0
const IDLE_STOP_MAX = 24 * 60
const DEFAULT_IDLE_STOP_MINUTES = 10
const ENTRY_PATH = 'path'
const ENTRY_SUBDOMAIN = 'subdomain'
const ENTRY_LABELS = { path: '路径', subdomain: '子域名' }
const EMPTY_ROW = { name: '', targetHost: '', targetPort: '', entry: ENTRY_PATH }
// 目标主机留空即本机; 只判字符集与长度, 具体解析交给宿主侧的 net.connect
const TARGET_HOST_RE = /^[A-Za-z0-9._:%-]*$/
const TARGET_HOST_MAX = 253
const LOCAL_HOST_RE = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\])$/i
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i
// 底部状态条宿主槽是 single: 同优先级再注册会直接抛错, 必须与其它插件错开
const STATUSBAR_PRIORITY = 100
// 探测底栏占用要换个优先级: 同优先级注册连本插件自己都算冲突
const STATUS_BAR_PROBE_PRIORITY = STATUSBAR_PRIORITY + 1
const STATUSBAR_BOTTOM = 'bottom'
const STATUSBAR_FLOAT = 'float'
const STATUSBAR_POSITIONS = [STATUSBAR_BOTTOM, STATUSBAR_FLOAT]
const DEFAULT_STATUSBAR_POSITION = STATUSBAR_BOTTOM
// 悬浮位: 胶囊贴左下角, 窄屏铺成贴底条; 拖过的落点存 localStorage, 与服务器偏好分开
const FLOAT_POSITION_KEY = 'dsh-tunnel-statusbar-float'
const FLOAT_MARGIN = 8
const FLOAT_NARROW_MAX = 768
const FLOAT_ANCHOR_BOTTOM_LEFT = 'bottom-left'
const FLOAT_ANCHOR_BOTTOM = 'bottom'
const FLOAT_DRAG_THRESHOLD = 3

// 行内目标显示: 本机只显示端口, 远端带主机前缀
function targetTextOf(row) {
  const host = String(row?.targetHost ?? '')
  return (host === '' ? '' : host + ':') + row.targetPort
}

function accessUrlOf(row, location) {
  if (row.entry !== ENTRY_SUBDOMAIN) return location.origin + PATH_PREFIX + row.name + '/'
  const port = location.port === '' ? '' : ':' + location.port
  if (row.fullDomain === true) return fullDomainUrlOf(row.address ?? row.name)
  const base = LOCAL_HOST_RE.test(location.hostname) ? 'localhost' : location.hostname
  return location.protocol + '//' + row.name + '.' + base + port + '/'
}

function accessLocalOnly(row, location) {
  return row.entry === ENTRY_SUBDOMAIN && row.fullDomain !== true && LOCAL_HOST_RE.test(location.hostname)
}

function entryLabelOf(hostname) {
  const host = String(hostname ?? '').toLowerCase()
  const at = host.indexOf('.')
  return at === -1 ? '' : host.slice(0, at)
}

function isEntryLabelConflict(name, hostname) {
  const label = entryLabelOf(hostname)
  return label !== '' && name === label
}

function isEntryConflict(name, hostname, fullDomain) {
  if (fullDomain === true) {
    const parsed = parseFullDomainAddress(name)
    return parsed !== undefined && parsed.hostname === String(hostname ?? '').toLowerCase()
  }
  return isEntryLabelConflict(name, hostname)
}

function isValidFullDomain(value) {
  if (typeof value !== 'string' || value.length > FULL_DOMAIN_MAX) return false
  const labels = value.split('.')
  return labels.length >= 2
    && labels.every((label) => label.length > 0 && label.length <= DOMAIN_LABEL_MAX && DOMAIN_LABEL_RE.test(label))
    && NAME_HAS_LETTER_RE.test(labels[labels.length - 1])
}

function fullDomainUrlOf(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return /^https?:\/\//i.test(text) ? text : 'http://' + text
}

// 完整域名输入允许写成 http(s)://域名[:端口][/路径]; 路由只取 Host, 打开地址保留用户原文
function parseFullDomainAddress(value) {
  const address = typeof value === 'string' ? value.trim() : ''
  if (address === '' || /\s/.test(address) || address.startsWith('//')) return undefined
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address)?.[1]
  if (scheme !== undefined && !/^https?$/i.test(scheme)) return undefined
  const candidate = /^https?:\/\//i.test(address) ? address : 'http://' + address
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return undefined
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined
  const hostname = parsed.hostname.toLowerCase()
  if (!isValidFullDomain(hostname)) return undefined
  return { address, hostname }
}

function isValidFullDomainAddress(value) {
  return parseFullDomainAddress(value) !== undefined
}

function tunnelNameValid(name, fullDomain) {
  return fullDomain === true ? isValidFullDomainAddress(name) : NAME_RE.test(name) && NAME_HAS_LETTER_RE.test(name)
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOST_RE.test(String(hostname ?? ''))
}

// 本机访问优先子域名(应用零改造); 远程 IP 只能路径入口; 真域名优先子域名。
function defaultEntryFor(location) {
  const hostname = String(location?.hostname ?? '')
  if (isLoopbackHost(hostname)) return ENTRY_SUBDOMAIN
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith('[')) return ENTRY_PATH
  return ENTRY_SUBDOMAIN
}

function dialogInitialOf(row, portItem, location) {
  if (row !== undefined) {
    return { ...row, name: row.fullDomain === true ? (row.address ?? row.name) : row.name }
  }
  return { name: '', targetHost: '', targetPort: portItem?.port ?? '', entry: defaultEntryFor(location), fullDomain: false }
}

function entryHintOf(entry, location) {
  const hostname = String(location?.hostname ?? '')
  if (entry === ENTRY_SUBDOMAIN) {
    return isLoopbackHost(hostname)
      ? '仅本机可访问; 目标应用无需改 base, 手机/其他设备请改用路径入口'
      : '需 *.域名 泛解析; 目标应用按根路径运行, 无需改 base'
  }
  return isLoopbackHost(hostname)
    ? '同源 /p/<名>/ 子路径; 目标应用需支持 base, 否则可能白屏'
    : '手机/其他设备可访问; 目标应用需支持子路径 base, 否则可能白屏'
}

function relativeTime(now, iso) {
  if (typeof iso !== 'string' || iso === '') return '—'
  const value = new Date(iso).getTime()
  if (!Number.isFinite(value)) return '—'
  const seconds = Math.max(0, Math.floor((now - value) / 1000))
  if (seconds < 10) return '刚刚'
  if (seconds < 60) return seconds + ' 秒前'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' 分钟前'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' 小时前'
  return Math.floor(hours / 24) + ' 天前'
}

function statusOf(row) {
  if (row?.status !== undefined) return row.status
  if (row?.enabled === false) return 'disabled'
  if (row?.error !== undefined) return 'route_error'
  if (row?.health?.state === 'online') return 'online'
  if (row?.health?.state === 'offline') return 'offline'
  return 'unknown'
}

const STATUS_TEXT = {
  online: '在监听',
  offline: '目标未在监听',
  disabled: '已停用',
  route_error: '无法开放',
  unknown: '未检测',
}
const STATUS_TONE = { online: 'ok', offline: 'warn', disabled: 'dim', route_error: 'danger', unknown: 'dim' }
const statusTextOf = (status) => STATUS_TEXT[status] ?? STATUS_TEXT.unknown
const statusToneOf = (status) => STATUS_TONE[status] ?? STATUS_TONE.unknown

// 请求日志展示: 状态只分 ok/warn/danger 三档, 0 是客户端中断
const HTTP_OK_MIN = 100
const HTTP_CLIENT_ERROR_MIN = 400
const HTTP_SERVER_ERROR_MIN = 500
const MS_PER_SECOND = 1000
const STATUS_ABORTED = 0
const BYTES_PER_KB = 1024
const BYTES_PER_MB = BYTES_PER_KB * 1024
const REQUEST_LOG_FILE_HINT = 'dataDir/requests.log, 2MiB 轮转, 不含请求头'

// 仅错误的判定与 host 的 errors 档同构: 4xx/5xx 与客户端中断
function requestLogIsError(item) {
  const status = item?.status
  if (!Number.isInteger(status)) return false
  return status === STATUS_ABORTED || status >= HTTP_CLIENT_ERROR_MIN
}

function filterRequestLogs(items, query, options = {}) {
  const needle = String(query ?? '').trim().toLowerCase()
  const list = Array.isArray(items) ? items : []
  const matched = options.onlyErrors === true ? list.filter((item) => requestLogIsError(item)) : list
  if (needle === '') return matched
  return matched.filter((item) => [item?.tunnel, item?.method, item?.kind, item?.kind === 'ws' ? 'WS' : '', item?.path, item?.status, requestLogStatusText(item?.status), item?.error]
    .some((value) => String(value ?? '').toLowerCase().includes(needle)))
}

function requestLogToneOf(status) {
  if (status === STATUS_ABORTED || status >= HTTP_SERVER_ERROR_MIN) return 'danger'
  if (status >= HTTP_CLIENT_ERROR_MIN) return 'warn'
  if (status >= HTTP_OK_MIN && status < HTTP_CLIENT_ERROR_MIN) return 'ok'
  return ''
}

function requestLogStatusText(status) {
  return status === STATUS_ABORTED ? '中断' : String(status)
}

function requestLogMsText(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < MS_PER_SECOND) return Math.round(value) + 'ms'
  return (value / MS_PER_SECOND).toFixed(1) + 's'
}

function requestLogBytesText(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < BYTES_PER_KB) return Math.round(value) + 'B'
  if (value < BYTES_PER_MB) return (value / BYTES_PER_KB).toFixed(1) + 'KB'
  return (value / BYTES_PER_MB).toFixed(1) + 'MB'
}

// 头部按名称排序后逐条展示: 名称: 值
function requestLogHeaderRows(headers) {
  if (headers === null || typeof headers !== 'object') return []
  return Object.keys(headers)
    .filter((name) => headers[name] !== undefined && headers[name] !== null && String(headers[name]) !== '')
    .sort()
    .map((name) => ({ label: name, value: String(headers[name]) }))
}

// 详情字段与 host 条目语义一致: ms 到响应头, durationMs 到转发结束
function requestLogDetailRows(item) {
  const entry = item ?? {}
  const rows = [
    { label: '目标', value: (entry.targetHost ?? '') === '' ? (Number.isInteger(entry.targetPort) ? String(entry.targetPort) + ' (本机)' : '—') : String(entry.targetHost) + ':' + entry.targetPort },
    { label: '客户端', value: typeof entry.client === 'string' && entry.client !== '' ? entry.client : '—' },
    { label: '响应头耗时', value: requestLogMsText(entry.ms) },
    { label: '总耗时', value: requestLogMsText(entry.durationMs) },
    { label: '响应字节', value: requestLogBytesText(entry.bytes) },
  ]
  if (entry.error !== undefined) rows.push({ label: '错误', value: String(entry.error) })
  return rows
}

// 空态三档: 容量 0 关闭 / 有过滤条件无匹配 / 尚无请求
function requestLogEmptyText(capacity, filtering) {
  if (filtering === true) return '没有匹配的日志。'
  if (capacity === 0) return '请求日志已关闭(requestLogLimit=0)。'
  if (!Number.isInteger(capacity)) return '还没有请求经过隧道。'
  return '还没有请求经过隧道。日志最多保留 ' + capacity + ' 条。'
}

function requestLogFileOf(ui) {
  return ui?.requestLogFile === true
}

function requestLogTimeText(iso) {
  if (typeof iso !== 'string' || iso === '') return '—'
  const value = new Date(iso)
  return Number.isNaN(value.getTime()) ? '—' : value.toLocaleTimeString()
}

function statsTextOf(stats, now) {
  if (stats === undefined || stats === null) return '本次运行暂无访问'
  const count = Number.isInteger(stats.requests) ? stats.requests : 0
  if (count === 0) return '本次运行暂无访问'
  const last = stats.lastAccessAt === null ? '' : ' · ' + relativeTime(now, stats.lastAccessAt)
  return '本次运行 ' + count + ' 次' + last
}

// 阈值缺失或非法按默认值展示: 与 host 半区的 fail-safe 一致
function idleStopMinutesOf(ui) {
  const value = ui?.idleStopMinutes
  return typeof value === 'number' && Number.isInteger(value) && value >= IDLE_STOP_MIN && value <= IDLE_STOP_MAX
    ? value
    : DEFAULT_IDLE_STOP_MINUTES
}

function idlePolicyText(ui) {
  const minutes = idleStopMinutesOf(ui)
  return minutes === IDLE_STOP_MIN ? '空闲停用已关闭' : '空闲 ' + minutes + ' 分钟自动停用'
}

function statusBarDefaultPosition(ui) {
  return STATUSBAR_POSITIONS.includes(ui?.statusBarPosition) ? ui.statusBarPosition : DEFAULT_STATUSBAR_POSITION
}

// 停靠位: 请求悬浮立即让位; 请求回底栏只在底栏空着时接纳, 否则继续悬浮,
// 避免抢占已占用的 single 槽(注册抛错会让状态条整块消失)
function statusBarMountOf(current, wanted, bottomFree) {
  if (wanted === STATUSBAR_FLOAT) return STATUSBAR_FLOAT
  return bottomFree() ? STATUSBAR_BOTTOM : current
}

function statusBarPriorityOf(mount) {
  // 底栏是独占槽, 用非默认优先级与其它插件错开, 免得互相抛出已注册
  return mount === STATUSBAR_FLOAT ? STATUSBAR_PRIORITY + 1 : STATUSBAR_PRIORITY
}

// 只有底栏态要错开优先级; 悬浮位是 list 槽, 同 id 才冲突, 用包名做 id 已经独立
function statusBarOptionsOf(mount) {
  // list 槽的条目 id 必须与挂载体一致, 否则卸载后渲染层会留一个死单元
  return mount === STATUSBAR_BOTTOM
    ? { name: 'shell.bottom', priority: STATUSBAR_PRIORITY }
    : { name: 'shell.overlay', id: SECTION_ID, order: SECTION_ORDER }
}

// 悬浮位: 胶囊默认贴左下角; 窄屏铺成贴底条。存下的是 left/top 绝对坐标, 视口变小后按视口收回
function clampFloatPlacement({ x, y, width, height, viewport, margin }) {
  const maxX = Math.max(margin, viewport.width - width - margin)
  const maxY = Math.max(margin, viewport.height - height - margin)
  return { x: Math.min(Math.max(margin, x), maxX), y: Math.min(Math.max(margin, y), maxY) }
}

function floatAnchorOf(viewport) {
  return viewport.width < FLOAT_NARROW_MAX ? FLOAT_ANCHOR_BOTTOM : FLOAT_ANCHOR_BOTTOM_LEFT
}

function anchorPointOf(anchor, viewport, width, height) {
  const bottom = viewport.height - height - FLOAT_MARGIN
  if (anchor === FLOAT_ANCHOR_BOTTOM) return { x: Math.round((viewport.width - width) / 2), y: bottom }
  return { x: FLOAT_MARGIN, y: bottom }
}

// 实际落点: 没存过或存储坏掉的情况一律回到锚点, 存过的坐标只做视口夹取
function resolveFloatPlacement({ stored, viewport, width, height }) {
  if (!viewport || width <= 0 || height <= 0) return null
  const source = stored ?? {}
  const fallback = anchorPointOf(floatAnchorOf(viewport), viewport, width, height)
  const x = Number.isFinite(source.x) ? source.x : fallback.x
  const y = Number.isFinite(source.y) ? source.y : fallback.y
  return clampFloatPlacement({ x, y, width, height, viewport, margin: FLOAT_MARGIN })
}

function readFloatStored(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(FLOAT_POSITION_KEY) ?? 'null')
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeFloatStored(storage, value) {
  try {
    storage.setItem(FLOAT_POSITION_KEY, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

// 视口取布局视口: innerWidth 含经典滚动条, 而 fixed 定位的 left/top 以布局视口为准
function viewportOf(document) {
  const root = document?.documentElement
  const width = root?.clientWidth || window.innerWidth
  const height = root?.clientHeight || window.innerHeight
  return width > 0 && height > 0 ? { width, height } : null
}

function tunnelRowVM(row, location, now) {
  const status = statusOf(row)
  return {
    url: accessUrlOf(row, location),
    status,
    statusText: statusTextOf(status),
    statusTone: statusToneOf(status),
    statsText: statsTextOf(row.stats, now),
    localOnly: accessLocalOnly(row, location),
  }
}

// 端口视图: 默认只显示候选, 搜索端口/进程/绑定地址, 容器转发器排到最后。
function portView(items, options = {}) {
  const query = String(options.query ?? '').trim().toLowerCase()
  const showAll = options.showAll === true
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : PORT_LIMIT
  const matches = (item) => {
    if (!showAll && item.dev !== true) return false
    if (query === '') return true
    return String(item.port).includes(query)
      || String(item.process ?? '').toLowerCase().includes(query)
      || String(item.bind ?? '').toLowerCase().includes(query)
  }
  const rank = (item) => {
    const process = String(item.process ?? '').toLowerCase()
    if (/wslrelay|docker|vmmem/.test(process)) return 2
    return item.dev === true ? 0 : 1
  }
  const sorted = (Array.isArray(items) ? items : []).filter(matches)
    .sort((left, right) => rank(left) - rank(right) || left.port - right.port)
  return { visible: sorted.slice(0, limit), rest: sorted.slice(limit), total: sorted.length }
}

function tunnelBodyOf(mode, draft, name) {
  const body = { targetHost: String(draft.targetHost ?? '').trim(), targetPort: Number(draft.targetPort), entry: draft.entry }
  if (name !== '') body.name = name
  if (draft.entry === ENTRY_SUBDOMAIN) body.fullDomain = draft.fullDomain === true
  return body
}

function suggestName(port, processName) {
  const base = String(processName ?? '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const safe = NAME_HAS_LETTER_RE.test(base) ? base : 'app'
  const suffix = '-' + port
  const clipped = safe.slice(0, 32 - suffix.length).replace(/-+$/g, '') || 'app'
  return clipped + suffix
}

function formatCreatedAtFull(iso) {
  if (typeof iso !== 'string' || iso === '') return ''
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleString()
}

function copyViaSelection(document, text) {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  document.body.removeChild(area)
  return copied
}

async function copyText(text, document) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch { /* 降级到选区复制 */ }
  }
  return copyViaSelection(document, text)
}

function createRefreshGate(readVisible, run) {
  let pending = false
  return {
    request() {
      if (!readVisible()) {
        pending = true
        return false
      }
      run()
      return true
    },
    flush() {
      if (pending && readVisible()) {
        pending = false
        run()
        return true
      }
      return false
    },
    get pending() { return pending },
  }
}

function isPageVisible(document) {
  return document === undefined || document.visibilityState !== 'hidden'
}

// 底部状态条: 停用隧道不算开放; 开放时长按分钟/小时/天收敛, 超阈值标提醒。
const STALE_OPEN_MS = 24 * 60 * 60 * 1000
const STALE_OPEN_HOURS = STALE_OPEN_MS / (60 * 60 * 1000)
const AGE_JUST_OPENED = '不到 1 分钟'

function liveTunnels(rows) {
  // enabled 是用户意图, active 是运行期路由是否真正注册; 恢复失败的行不算开放。
  return (Array.isArray(rows) ? rows : []).filter((row) => row !== null && typeof row === 'object' && row.enabled !== false && row.active !== false)
}

function openAgeOf(now, iso) {
  if (typeof iso !== 'string' || iso === '') return -1
  const value = new Date(iso).getTime()
  return Number.isFinite(value) ? Math.max(0, now - value) : -1
}

function openAgeText(now, iso) {
  const age = openAgeOf(now, iso)
  if (age < 0) return ''
  if (age < 60 * 1000) return AGE_JUST_OPENED
  const minutes = Math.floor(age / (60 * 1000))
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' 小时'
  return Math.floor(hours / 24) + ' 天'
}

function openAgePhrase(ageText) {
  if (ageText === '') return ''
  if (ageText === AGE_JUST_OPENED) return '已开放' + AGE_JUST_OPENED
  return '已开放 ' + ageText
}

function statusBarSummary(rows, now) {
  const list = liveTunnels(rows)
  if (list.length === 0) return null
  // 单条给细节, 多条只报数量: 单行不承载列表。
  if (list.length === 1) {
    const row = list[0]
    const ageText = openAgeText(now, row.createdAt)
    return {
      count: 1,
      headline: '隧道开放中',
      detail: row.name + (ageText === '' ? '' : ' · ' + openAgePhrase(ageText)),
      stale: openAgeOf(now, row.createdAt) >= STALE_OPEN_MS,
    }
  }
  const stale = list.some((row) => openAgeOf(now, row.createdAt) >= STALE_OPEN_MS)
  return {
    count: list.length,
    headline: '隧道 ' + list.length + ' 条运行中',
    detail: stale ? '有隧道开放超过 ' + STALE_OPEN_HOURS + ' 小时' : '',
    stale,
  }
}

function statusBarRowVM(row, now, location) {
  const ageText = openAgeText(now, row.createdAt)
  return {
    url: accessUrlOf(row, location),
    openText: openAgePhrase(ageText),
    stale: openAgeOf(now, row.createdAt) >= STALE_OPEN_MS,
  }
}

// 行内快捷停启: 标签即下一步动作, 补丁表达目标状态
function rowToggleLabel(row) {
  return row?.enabled === false ? '启用' : '停用'
}

function rowTogglePatch(row) {
  return { enabled: row?.enabled === false }
}

// 停止全部只改启用状态: 条目、目标端口与统计都保留, 提示里说明这一点
function stopAllNotice(stopped) {
  const count = Number.isInteger(stopped) ? stopped : 0
  return count > 0
    ? { text: '已停止 ' + count + ' 条隧道, 条目保留', kind: 'ok' }
    : { text: '没有运行中的隧道', kind: 'info' }
}
/* LOGIC-END */

/* SBUILD-BEGIN */
const STYLE_ID = 'dsh-tunnel-style'
const CLOCK_TICK_MS = 60 * 1000
const LOG_PAGE_LIMIT = 50
const LOG_QUERY_LIMIT = 2000
const LOG_LIMIT_MIN = 0
const LOG_LIMIT_MAX = 2000
const CSS = `
/* 菜单 portal 到 body, 脱离设置分区与状态条, 必须自带 token */
.tu-set,.tu-bottom,.tu-float,.tu-menu{
  --tu-bg:var(--dsw-alias-bg-base);
  --tu-bg-sub:var(--dsw-alias-bg-layer-2);
  --tu-text:var(--dsw-alias-label-primary);
  --tu-text-sub:var(--dsw-alias-label-secondary);
  --tu-text-dim:var(--dsw-alias-label-tertiary);
  --tu-border:var(--dsw-alias-border-l4);
  --tu-border-2:var(--dsw-alias-border-l2);
  --tu-hover:var(--dsw-alias-bg-hover);
  --tu-ok:var(--dsw-alias-state-success-primary);
  --tu-warn:var(--dsw-alias-state-warn-primary);
  --tu-danger:var(--dsw-alias-state-error-primary);
  --tu-business:var(--dsw-alias-state-business-primary);
  --tu-radius:8px;
  --tu-space-1:4px;
  --tu-space-2:8px;
  --tu-space-3:12px;
  --tu-space-4:16px;
  --tu-space-5:24px;
}
.tu-set{max-width:560px;display:flex;flex-direction:column;gap:var(--tu-space-4);font-size:14px;line-height:22px;color:var(--tu-text);container-type:inline-size;container-name:tu-set}
.tu-set--embedded{max-width:none}

.tu-set-head{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--tu-space-3)}
.tu-set-head__title{margin:0;font-size:18px;line-height:26px;font-weight:600}
.tu-set-head__desc{margin:var(--tu-space-1) 0 0;color:var(--tu-text-sub);font-size:13px;line-height:20px}
.tu-set-head__actions{display:flex;align-items:center;gap:var(--tu-space-2);flex:0 0 auto}
.tu-card{background:var(--tu-bg-sub);border:.5px solid var(--tu-border);border-radius:var(--tu-radius);overflow:visible}
.tu-card__head{display:flex;align-items:center;gap:var(--tu-space-2);min-height:44px;padding:0 var(--tu-space-4);border-bottom:.5px solid var(--tu-border)}
/* 可展开卡头: 整行即热区, 右侧操作区独立成兄节点避免误触折叠 */
.tu-card__head--toggle{padding:0 var(--tu-space-2) 0 0}
.tu-card__toggle{display:flex;align-items:center;gap:var(--tu-space-2);flex:1 1 auto;min-width:0;align-self:stretch;padding:0 var(--tu-space-3);border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.tu-card__toggle:hover{background:var(--tu-hover)}
.tu-card__toggle:focus-visible{outline:2px solid var(--tu-business);outline-offset:-2px}
.tu-card__chev{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:0 0 auto;color:var(--tu-text-sub);font-size:11px;line-height:14px;pointer-events:none}
.tu-card__head--toggle .tu-card__actions{padding-right:var(--tu-space-2)}
.tu-card__title{margin:0;font-size:14px;font-weight:600;white-space:nowrap}
.tu-card__meta{margin-left:auto;color:var(--tu-text-dim);font-size:12px;white-space:nowrap}
@media (max-width:520px){.tu-card__head{flex-wrap:wrap}.tu-card__meta{white-space:normal}}
.tu-card__actions{display:flex;align-items:center;gap:var(--tu-space-2)}
.tu-list{display:flex;flex-direction:column}
.tu-row{padding:var(--tu-space-3) var(--tu-space-4);border-bottom:.5px solid var(--tu-border);position:relative}
.tu-row:last-child{border-bottom:0}
.tu-row:hover{background:var(--tu-hover)}
.tu-row__head{display:flex;align-items:center;gap:var(--tu-space-2);min-width:0}
.tu-row__name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tu-row__port{color:var(--tu-text-dim);font-variant-numeric:tabular-nums;font-size:12px;white-space:nowrap}
.tu-row__actions{margin-left:auto;display:flex;align-items:center;gap:var(--tu-space-1);flex:0 0 auto}
.tu-row__url{display:block;margin-top:var(--tu-space-1);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:18px;color:var(--tu-business);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tu-row__url:hover{text-decoration:underline}
.tu-row__url--disabled{color:var(--tu-text-dim);cursor:not-allowed}
.tu-row__url--disabled:hover{text-decoration:none}
.tu-row__meta{display:flex;align-items:center;gap:var(--tu-space-1);margin-top:2px;color:var(--tu-text-dim);font-size:12px;line-height:18px;flex-wrap:wrap}
.tu-row__error{margin-top:2px;color:var(--tu-danger);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.tu-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--tu-text-dim)}
.tu-dot--ok{background:var(--tu-ok)}
.tu-dot--warn{background:var(--tu-warn)}
.tu-dot--danger{background:var(--tu-danger)}
.tu-badge{display:inline-flex;align-items:center;padding:0 6px;border-radius:4px;background:var(--tu-bg);border:.5px solid var(--tu-border-2);color:var(--tu-text-sub);font-size:11px;line-height:18px;white-space:nowrap}
.tu-badge--ok{color:var(--tu-ok);border-color:color-mix(in srgb, var(--tu-ok) 35%, transparent)}
.tu-badge--warn{color:var(--tu-warn);border-color:color-mix(in srgb, var(--tu-warn) 35%, transparent)}
.tu-badge--danger{color:var(--tu-danger);border-color:color-mix(in srgb, var(--tu-danger) 35%, transparent)}
.tu-button{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 10px;border:.5px solid var(--tu-border-2);border-radius:6px;background:var(--tu-bg);color:var(--tu-text);font:inherit;font-size:12px;cursor:pointer;text-decoration:none;white-space:nowrap}
.tu-button:hover{background:var(--tu-hover)}
.tu-button:focus-visible,.tu-icon-btn:focus-visible,.tu-switch input[type="checkbox"]:focus-visible + .tu-switch__track{outline:2px solid var(--tu-business);outline-offset:1px}
.tu-button--primary{background:var(--tu-business);border-color:var(--tu-business);color:#fff}
.tu-button--primary:hover{filter:brightness(.95);background:var(--tu-business)}
.tu-button--sm{height:28px;padding:0 8px}
.tu-button--ghost{border-color:transparent;background:transparent;color:var(--tu-text-sub)}
.tu-button--ghost:hover{background:var(--tu-hover);color:var(--tu-text)}
.tu-button--danger{color:var(--tu-danger);border-color:color-mix(in srgb, var(--tu-danger) 35%, transparent)}
.tu-button--danger:hover{background:color-mix(in srgb, var(--tu-danger) 10%, transparent)}
.tu-button:disabled{opacity:.45;cursor:not-allowed}
.tu-icon-btn{width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--tu-text-sub);font:inherit;font-size:18px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.tu-icon-btn:hover{background:var(--tu-hover);color:var(--tu-text)}
.tu-menu{position:absolute;right:var(--tu-space-4);top:40px;z-index:5;min-width:150px;padding:var(--tu-space-1);background:var(--tu-bg);border:.5px solid var(--tu-border-2);border-radius:6px;box-shadow:var(--dsw-shadow-lv3,0 8px 24px rgba(0,0,0,.12))}
.tu-menu--floating{position:fixed;right:auto;top:auto;z-index:1200}
.tu-menu__item{display:block;width:100%;padding:7px 10px;border:0;border-radius:4px;background:transparent;color:var(--tu-text);font:inherit;font-size:13px;text-align:left;cursor:pointer;white-space:nowrap}
.tu-menu__item:hover{background:var(--tu-hover)}
.tu-menu__item--danger{color:var(--tu-danger)}
.tu-menu__item--armed{background:var(--tu-danger);color:#fff}
.tu-menu__item--armed:hover{background:var(--tu-danger);color:#fff}
.tu-empty{padding:var(--tu-space-5) var(--tu-space-4);color:var(--tu-text-dim);font-size:13px;text-align:center}
.tu-empty__actions{margin-top:var(--tu-space-3)}
.tu-notice{display:flex;gap:var(--tu-space-2);padding:10px 12px;border-left:2px solid var(--tu-warn);background:color-mix(in srgb, var(--tu-warn) 8%, transparent);color:var(--tu-text);font-size:13px;line-height:20px;border-radius:4px}
.tu-notice--danger{border-left-color:var(--tu-danger);background:color-mix(in srgb, var(--tu-danger) 8%, transparent)}
.tu-notice--muted{border-left-color:var(--tu-border-2);background:var(--tu-bg-sub);color:var(--tu-text-sub)}
.tu-port{display:flex;align-items:center;gap:var(--tu-space-2);padding:9px var(--tu-space-4);border-bottom:.5px solid var(--tu-border);min-width:0}
.tu-port:last-child{border-bottom:0}
.tu-port__port{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;font-variant-numeric:tabular-nums;color:var(--tu-text);min-width:52px}
.tu-port__proc{color:var(--tu-text-sub);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:150px}
.tu-port__bind{color:var(--tu-text-dim);font-size:12px;white-space:nowrap}
.tu-port__actions{margin-left:auto;display:flex;align-items:center;gap:var(--tu-space-1)}
.tu-log{padding:8px var(--tu-space-4);border-bottom:.5px solid var(--tu-border)}
.tu-log:last-child{border-bottom:0}
.tu-log:hover{background:var(--tu-hover)}
.tu-log--open,.tu-log--open:hover{background:color-mix(in srgb, var(--tu-business) 8%, transparent)}
.tu-log__toggle{display:block;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.tu-log__toggle:focus-visible{outline:2px solid var(--tu-business);outline-offset:-2px}
.tu-log__main{display:flex;align-items:center;gap:var(--tu-space-2);min-width:0;font-size:12px;line-height:18px}
.tu-log__time{color:var(--tu-text-dim);font-variant-numeric:tabular-nums;white-space:nowrap;flex:0 0 auto}
.tu-log__req{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}
.tu-log__method{font-weight:600;white-space:nowrap;flex:0 0 auto}
.tu-log__path{font-family:var(--ds-font-family-code);color:var(--tu-text-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.tu-log__ms{color:var(--tu-text-dim);font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right;flex:0 0 auto;min-width:44px}
.tu-log__chev{color:var(--tu-text-dim);font-size:12px;line-height:18px;flex:0 0 auto}
.tu-log__error{display:block;margin-top:2px;color:var(--tu-text-sub);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.tu-log__detail{display:flex;flex-direction:column;gap:2px;margin-top:6px;padding-top:8px;border-top:.5px solid var(--tu-border);font-size:12px;line-height:18px}
.tu-log__field{display:flex;gap:var(--tu-space-2);min-width:0}
.tu-log__field-label{color:var(--tu-text-dim);flex:0 0 auto}
.tu-log__field-value{color:var(--tu-text-sub);min-width:0;overflow-wrap:anywhere}
.tu-log__headers{display:flex;flex-direction:column;gap:2px;margin-top:4px;min-width:0}
.tu-log__headers-title{color:var(--tu-text-dim)}
.tu-log__header{color:var(--tu-text-sub);min-width:0;overflow-wrap:anywhere}
.tu-log__header-name{color:var(--tu-text-dim)}
.tu-log__capacity{display:flex;align-items:center;gap:4px;margin-left:auto;color:var(--tu-text-sub);font-size:12px;white-space:nowrap}
.tu-input--num{width:68px;padding:0 6px;font-variant-numeric:tabular-nums}
.tu-card__filter{display:flex;align-items:center;flex-wrap:wrap;gap:var(--tu-space-2);padding:var(--tu-space-2) var(--tu-space-4);border-bottom:.5px solid var(--tu-border)}
.tu-card__settings{display:flex;align-items:center;flex-wrap:wrap;gap:var(--tu-space-2);padding:var(--tu-space-2) var(--tu-space-4);border-bottom:.5px solid var(--tu-border)}
.tu-card__settings .tu-log__capacity{margin-left:0}
.tu-card__settings .tu-hint{flex:1 1 100%}
.tu-log__setting{display:inline-flex;align-items:center;gap:6px;color:var(--tu-text-sub);font-size:12px;white-space:nowrap}
.tu-input{height:30px;min-width:0;padding:0 8px;border:.5px solid var(--tu-border-2);border-radius:6px;background:var(--tu-bg);color:var(--tu-text);font:inherit;font-size:13px;box-sizing:border-box}
.tu-input:focus{outline:2px solid var(--tu-business);outline-offset:1px}
.tu-input--search{flex:1}
.tu-input--select{height:28px;padding:0 4px;font-size:12px;cursor:pointer}
@media (max-width:520px){.tu-card__filter .tu-input--search{flex:1 1 100%}.tu-log__capacity{margin-left:0}}
.tu-card__more{padding:var(--tu-space-2) var(--tu-space-4);border-top:.5px solid var(--tu-border);text-align:center}
.tu-switch{display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;color:var(--tu-text-sub);font-size:12px}
.tu-switch input[type="checkbox"]{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.tu-switch__track{width:28px;height:16px;border-radius:8px;background:var(--tu-border-2);position:relative;transition:background .15s}
.tu-switch__thumb{position:absolute;left:2px;top:2px;width:12px;height:12px;border-radius:50%;background:#fff;transition:transform .15s}
.tu-switch input[type="checkbox"]:checked + .tu-switch__track{background:var(--tu-business)}
.tu-switch input[type="checkbox"]:checked + .tu-switch__track .tu-switch__thumb{transform:translateX(12px)}
.tu-switch input[type="checkbox"]:disabled + .tu-switch__track{opacity:.45}
.tu-switch:not(:has(input[type="checkbox"]:disabled)):hover .tu-switch__track{filter:brightness(.96)}
.tu-grid{display:grid;grid-template-columns:1fr 1fr;gap:var(--tu-space-3)}
.tu-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.tu-field--wide{grid-column:1 / -1}
.tu-field__label{font-size:13px;color:var(--tu-text)}
.tu-hint{color:var(--tu-text-dim);font-size:12px;line-height:18px}
.tu-error{color:var(--tu-danger);font-size:12px;line-height:18px}
.tu-ok{color:var(--tu-ok);font-size:12px;line-height:18px}
.tu-pill-group{display:flex;gap:var(--tu-space-2);flex-wrap:wrap}
.tu-pill{height:30px;padding:0 10px;border:.5px solid var(--tu-border-2);border-radius:6px;background:var(--tu-bg);color:var(--tu-text-sub);font:inherit;font-size:12px;cursor:pointer}
.tu-pill--active{border-color:var(--tu-business);background:color-mix(in srgb, var(--tu-business) 10%, transparent);color:var(--tu-text)}
/* 与宿主模态层同级(1100), 高于设置面板(1000); 同层按 DOM 顺序, 状态条弹窗需在宿主遮罩之上 */
.tu-modal{position:fixed;inset:0;z-index:1100;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.28);padding:var(--tu-space-4)}
.tu-modal__box{width:min(440px,100%);max-height:90vh;overflow:auto;background:var(--tu-bg);border:.5px solid var(--tu-border-2);border-radius:var(--tu-radius);box-shadow:0 16px 48px rgba(0,0,0,.2)}
/* 宽于设置分区, 容纳列表行 */
.tu-modal__box--wide{width:min(760px,100%)}
.tu-modal__head{display:flex;align-items:center;justify-content:space-between;padding:var(--tu-space-3) var(--tu-space-4);border-bottom:.5px solid var(--tu-border)}
.tu-modal__title{margin:0;font-size:15px;font-weight:600}
.tu-modal__body{padding:var(--tu-space-4);display:flex;flex-direction:column;gap:var(--tu-space-3)}
.tu-modal__foot{display:flex;justify-content:flex-end;gap:var(--tu-space-2);padding:var(--tu-space-3) var(--tu-space-4);border-top:.5px solid var(--tu-border)}
.tu-skeleton{padding:var(--tu-space-4)}
.tu-skeleton__line{height:12px;margin-bottom:10px;border-radius:4px;background:var(--tu-border)}
.tu-skeleton__line:nth-child(2){width:70%}
.tu-skeleton__line:nth-child(3){width:45%}
@container tu-set (max-width:520px){
  .tu-grid{grid-template-columns:1fr}
  .tu-row__head{flex-wrap:wrap}
  .tu-row__actions{margin-left:0;width:100%;justify-content:flex-end}
  .tu-port__proc{max-width:90px}
  .tu-card--logs .tu-card__filter .tu-input--search{flex:1 1 100%}
  .tu-card--logs .tu-card__settings .tu-hint{flex:1 1 100%}
}
@container tu-set (max-width:380px){
  .tu-card__head--toggle{flex-wrap:wrap;row-gap:6px;padding-bottom:var(--tu-space-1)}
  .tu-card__head--toggle .tu-card__toggle{flex:1 1 100%;min-height:44px;padding:0 var(--tu-space-3)}
  .tu-card__head--toggle .tu-card__actions{margin-left:auto;width:auto}
}
/* 悬浮位: 宿主 shell.overlay 是透明穿透悬浮层, 指针事件由胶囊自己领回 */
.tu-float{position:fixed;z-index:15;display:flex;flex-direction:column;align-items:flex-start;pointer-events:auto;touch-action:none;color:var(--tu-text);font-size:12px;line-height:18px}
.tu-float__pill{display:flex;align-items:center;gap:var(--tu-space-2);height:30px;max-width:min(360px,calc(100vw - 2 * var(--tu-space-4)));padding:0 var(--tu-space-2) 0 var(--tu-space-3);border:.5px solid var(--tu-border-2);border-radius:999px;background:var(--tu-bg);box-shadow:var(--dsw-shadow-lv3,0 8px 24px rgba(0,0,0,.12));cursor:grab}
.tu-float__pill:active{cursor:grabbing}
.tu-float__main{display:flex;align-items:center;gap:var(--tu-space-2);min-width:0;height:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.tu-float__main:focus-visible{outline:2px solid var(--tu-business);outline-offset:2px;border-radius:999px}
.tu-float__stop{flex:0 0 auto;height:22px;padding:0 8px;border:.5px solid var(--tu-border-2);border-radius:999px;background:transparent;color:var(--tu-text-sub);font:inherit;font-size:11px;cursor:pointer}
.tu-float__stop:hover{color:var(--tu-danger);border-color:color-mix(in srgb, var(--tu-danger) 35%, transparent)}
.tu-float__stop:disabled{opacity:.6;cursor:default}
/* 窄屏与宿主壳的贴底条同构: 铺满底部, 不遮挡中间的输入区 */
@media (max-width:768px){
  .tu-float{left:0 !important;right:0;top:auto !important;bottom:0;width:100%;align-items:stretch}
  .tu-float__pill{height:34px;max-width:none;border-radius:0;border-width:.5px 0 0;padding:0 var(--tu-space-3);cursor:default}
}

.tu-bottom{background:var(--tu-bg);border-top:.5px solid var(--tu-border-2);color:var(--tu-text);font-size:12px;line-height:18px}
.tu-bottom__row{display:flex;align-items:center;gap:var(--tu-space-2);padding-right:var(--tu-space-2)}
.tu-bottom__open{display:flex;align-items:center;gap:var(--tu-space-2);flex:1 1 auto;min-width:0;height:28px;padding:0 var(--tu-space-3);border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.tu-bottom__open:hover{background:var(--tu-hover)}
.tu-bottom__open:focus-visible{outline:2px solid var(--tu-business);outline-offset:-2px}
.tu-bottom__icon{width:16px;height:16px;flex:0 0 auto;color:var(--tu-text-sub)}
.tu-bottom__head{font-weight:600;white-space:nowrap}
.tu-bottom__detail{color:var(--tu-text-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.tu-bottom__detail--stale{color:var(--tu-warn)}
.tu-bottom__spacer{flex:1 1 auto}
.tu-bottom__more{display:inline-flex;align-items:center;gap:var(--tu-space-1);color:var(--tu-text-sub);white-space:nowrap;flex:0 0 auto}
.tu-bottom__stop{flex:0 0 auto}
`
/* SBUILD-END */

// 空模块兜底:react 缺席即整面板禁用(宿主必有 react, 防御性)
function noopFactory() {
  return { inject: [], apply() {} }
}

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({ id: '@mzzsfy/dsh-tunnel', factory })

  const NAV_ICON = { '穿透隧道': 'globe', 'dsh-tunnel': 'globe' }
  if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
  else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
  else window.__navicIconQueue = [NAV_ICON]

  function factory(require) {
    let React = null
    try {
      React = require('react')
    } catch (error) {
      console.error('[dsh-tunnel] 宿主 React 模块加载失败', error)
      return noopFactory()
    }
    const tools = require('@mzzsfy/dsh-common-tools/client')
    const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React
    const h = (type, props, ...children) => React.createElement(type, props || null, ...children)
    // 宿主模块表不保证提供 react-dom 主入口: 缺失时菜单退回原地渲染(仍可用, 但可能被滚动容器裁剪)
    let createPortal = null
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = null
    }

    function ensureStyle(document) {
      let style = document.getElementById(STYLE_ID)
      if (style !== null) {
        if (style.textContent !== CSS) style.textContent = CSS
        style.setAttribute('data-plugin', '@mzzsfy/dsh-tunnel')
        return
      }
      style = document.createElement('style')
      style.id = STYLE_ID
      style.setAttribute('data-plugin', '@mzzsfy/dsh-tunnel')
      style.textContent = CSS
      document.head.appendChild(style)
    }

    async function request(method, endpoint, body) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const init = { method, headers: {}, signal: controller.signal }
        if (method !== 'GET' && method !== 'HEAD') {
          init.headers['content-type'] = 'application/json'
          if (body !== undefined) init.body = JSON.stringify(body)
        }
        const response = await fetch(API_PREFIX + endpoint, init)
        let data = null
        try { data = await response.json() } catch { data = null }
        if (!response.ok) return { ok: false, error: data?.error ?? '请求失败(' + response.status + ')' }
        return { ok: true, data: data ?? {} }
      } catch (error) {
        return { ok: false, error: error?.name === 'AbortError' ? '请求超时' : '网络请求失败' }
      } finally {
        clearTimeout(timer)
      }
    }

    function switchToggle(props) {
      return h('label', { className: 'tu-switch' },
        h('input', { type: 'checkbox', checked: props.checked, disabled: props.disabled, onChange: props.onChange, 'aria-label': props.label }),
        h('span', { className: 'tu-switch__track' }, h('span', { className: 'tu-switch__thumb' })),
        props.label ? h('span', null, props.label) : null)
    }

    function Modal({ title, onClose, children, wide = false }) {
      const boxRef = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        const previous = document.activeElement
        const box = boxRef.current
        // 嵌套弹窗只让最上层响应 Esc/Tab: 后挂载的 box 在 DOM 末尾。
        const topmost = () => {
          if (box === null) return false
          const boxes = document.querySelectorAll('.tu-modal__box')
          return boxes.length <= 1 || boxes[boxes.length - 1] === box
        }
        const focusable = () => Array.from(box?.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])
        const preferred = box?.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
        if (preferred) preferred.focus()
        else focusable()[0]?.focus()
        const onKey = (event) => {
          if (!topmost()) return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopImmediatePropagation()
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab' || box === null) return
          const items = focusable()
          if (items.length === 0) return
          const first = items[0]
          const last = items[items.length - 1]
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          previous?.focus?.()
        }
      }, [])
      return h('div', { className: 'tu-modal', onMouseDown: (event) => { if (event.target === event.currentTarget) closeRef.current() } },
        h('div', { ref: boxRef, className: 'tu-modal__box' + (wide ? ' tu-modal__box--wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1 },
          h('div', { className: 'tu-modal__head' },
            h('h3', { className: 'tu-modal__title' }, title),
            h('button', { type: 'button', className: 'tu-icon-btn', 'aria-label': '关闭', onClick: () => closeRef.current() }, '×')),
          children))
    }

    function PillGroup({ options, value, onChange }) {
      return h('div', { className: 'tu-pill-group', role: 'radiogroup' },
        options.map((option) => h('button', {
          key: option.value,
          type: 'button',
          role: 'radio',
          'aria-checked': value === option.value,
          className: 'tu-pill' + (value === option.value ? ' tu-pill--active' : ''),
          onClick: () => onChange(option.value),
        }, option.label)))
    }

    function useTunnelData(bus) {
      const [rows, setRows] = useState(null)
      const [ui, setUi] = useState(null)
      const [lanOrigin, setLanOrigin] = useState('')
      const [error, setError] = useState('')
      const [persistenceWarning, setPersistenceWarning] = useState('')
      const [probing, setProbing] = useState(false)
      const aliveRef = useRef(true)
      const gateRef = useRef(null)
      const startedRef = useRef(false)
      const changeVersion = useRef(0)
      const load = useCallback(async () => {
        const version = changeVersion.current
        setProbing(true)
        const [listOutcome, statusOutcome] = await Promise.all([
          request('GET', '/tunnels?probe=1'),
          request('GET', '/status'),
        ])
        if (!aliveRef.current || version !== changeVersion.current) return
        setProbing(false)
        const errors = []
        if (listOutcome.ok && Array.isArray(listOutcome.data.items)) {
          setRows(listOutcome.data.items)
          setPersistenceWarning(listOutcome.data.persistenceWarning || '')
        } else errors.push(listOutcome.error || '隧道列表读取失败')
        if (statusOutcome.ok && statusOutcome.data.ui) {
          if (typeof statusOutcome.data.lanOrigin === 'string') setLanOrigin(statusOutcome.data.lanOrigin)
          setUi(statusOutcome.data.ui)
        } else errors.push(`设置读取失败：${statusOutcome.error || '无有效状态'}。请刷新重试，已有显示仅为上次读取结果。`)
        setError(errors.join(' '))
      }, [])
      const reload = useCallback(() => gateRef.current?.request(), [])
      const acceptChange = (result) => {
        // 写入前启动的快照不能覆盖新告警；继续由公共刷新器合并补拉。
        changeVersion.current += 1
        setPersistenceWarning(result.persistenceWarning || '')
        reload()
      }
      useEffect(() => {
        aliveRef.current = true
        startedRef.current = false
        const snapshot = tools.createSnapshotRefresh(load)
        const gate = createRefreshGate(() => isPageVisible(document), snapshot.refresh)
        gateRef.current = gate
        const unsubscribe = bus.subscribe(() => gate.request(), {
          onReset: () => { startedRef.current = true; gate.request() },
        })
        const onVisibility = () => gate.flush()
        document.addEventListener('visibilitychange', onVisibility)
        if (!startedRef.current) gate.request()
        return () => {
          aliveRef.current = false
          unsubscribe()
          document.removeEventListener('visibilitychange', onVisibility)
          snapshot.dispose?.()
          gateRef.current = null
        }
      }, [bus, load])
      return { rows, ui, lanOrigin, error, probing, reload, persistenceWarning, acceptChange }
    }

    function SetHead({ onAdd, embedded }) {
      return h('header', { className: 'tu-set-head' },
        h('div', null,
          embedded ? null : h('h2', { className: 'tu-set-head__title' }, SECTION_LABEL),
          h('p', { className: 'tu-set-head__desc' }, embedded ? '管理已开放隧道、本机端口与访问地址。' : '把本机正在跑的服务临时变成一条链接, 给浏览器、手机或其他设备用。')),
        h('div', { className: 'tu-set-head__actions' },
          h('button', { type: 'button', className: 'tu-button tu-button--primary', onClick: onAdd }, '手动添加')))
    }

    function Notice({ tone = 'warn', children }) {
      return h('div', { className: 'tu-notice' + (tone === 'danger' ? ' tu-notice--danger' : tone === 'muted' ? ' tu-notice--muted' : ''), role: tone === 'danger' ? 'alert' : undefined }, children)
    }

    function copyWithFlash(text, onDone) {
      copyText(text, document).then((ok) => {
        if (ok) onDone?.('已复制')
      })
    }

    function TunnelRow({ row, now, lanOrigin, onEdit, onToggle, onRemove }) {
      const [menuOpen, setMenuOpen] = useState(false)
      const [menuAnchor, setMenuAnchor] = useState(null)
      const [menuPos, setMenuPos] = useState(null)
      const [armed, setArmed] = useState(false)
      const [flash, setFlash] = useState('')
      const rootRef = useRef(null)
      const menuRef = useRef(null)
      useEffect(() => {
        if (!menuOpen) return undefined
        const close = (event) => {
          const target = event.target
          if (rootRef.current !== null && rootRef.current.contains?.(target)) return
          if (menuRef.current !== null && menuRef.current.contains?.(target)) return
          setMenuOpen(false)
          setArmed(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') { setMenuOpen(false); setArmed(false) } }
        // 菜单是浮层快照: 滚动/缩放后锚点失效, 直接收起而不是跟随
        const onViewport = () => { setMenuOpen(false); setArmed(false) }
        document.addEventListener('mousedown', close)
        document.addEventListener('keydown', onKey)
        window.addEventListener('scroll', onViewport, true)
        window.addEventListener('resize', onViewport)
        return () => {
          document.removeEventListener('mousedown', close)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('scroll', onViewport, true)
          window.removeEventListener('resize', onViewport)
        }
      }, [menuOpen])
      // 菜单按触发按钮实测高度摆位: 下方放不下就翻到上方, 两侧都放不下取下方并夹进视口
      const vm = tunnelRowVM(row, window.location, now)
      const url = vm.url
      const urlDisabled = row.enabled === false || vm.status === 'route_error'
      const tone = vm.statusTone
      const lanUrl = row.entry === ENTRY_PATH && lanOrigin !== '' && isLoopbackHost(window.location.hostname)
        ? lanOrigin + PATH_PREFIX + row.name + '/'
        : ''
      const copy = (text) => copyWithFlash(text, (text) => {
        setFlash(text)
        setTimeout(() => setFlash(''), COPY_FLASH_MS)
      })
      const closeMenu = () => { setMenuOpen(false); setArmed(false) }
      const floating = createPortal !== null
      // 菜单项数随局域网地址存在与否变化, 高度须在每次打开/项数变化后重测
      useLayoutEffect(() => {
        if (!floating || !menuOpen || menuAnchor === null || menuRef.current === null) return
        const height = menuRef.current.offsetHeight
        const below = menuAnchor.bottom + MENU_GAP
        const above = menuAnchor.top - MENU_GAP - height
        const fitsBelow = below + height + MENU_MARGIN <= window.innerHeight
        const top = fitsBelow || above < MENU_MARGIN ? below : above
        setMenuPos({ right: menuAnchor.right, top: Math.max(MENU_MARGIN, top) })
      }, [floating, menuOpen, menuAnchor, armed, lanUrl])
      const toggleMenu = (event) => {
        if (menuOpen) { closeMenu(); return }
        const rect = event.currentTarget.getBoundingClientRect()
        setMenuAnchor({
          right: Math.max(MENU_MARGIN, window.innerWidth - rect.right),
          top: rect.top,
          bottom: rect.bottom,
        })
        setMenuPos(null)
        setMenuOpen(true)
      }
      const menu = menuOpen ? h('div', {
        ref: menuRef,
        className: 'tu-menu' + (floating ? ' tu-menu--floating' : ''),
        role: 'menu',
        style: floating
          ? (menuPos === null ? { visibility: 'hidden' } : { right: menuPos.right, top: menuPos.top })
          : undefined,
      },
        h('button', { type: 'button', className: 'tu-menu__item', role: 'menuitem', onClick: () => { copy(url); closeMenu() } }, '复制地址'),
        lanUrl !== '' ? h('button', { type: 'button', className: 'tu-menu__item', role: 'menuitem', onClick: () => { copy(lanUrl); closeMenu() } }, '复制局域网地址') : null,
        h('button', { type: 'button', className: 'tu-menu__item', role: 'menuitem', onClick: () => { onEdit(row); closeMenu() } }, '编辑'),
        h('button', {
          type: 'button',
          className: 'tu-menu__item tu-menu__item--danger' + (armed ? ' tu-menu__item--armed' : ''),
          role: 'menuitem',
          onClick: () => { if (!armed) { setArmed(true); return } onRemove(row); closeMenu() },
        }, armed ? '确认删除' : '删除')) : null
      return h('div', { className: 'tu-row', ref: rootRef },
        h('div', { className: 'tu-row__head' },
          h('span', { className: 'tu-dot tu-dot--' + tone, 'aria-hidden': 'true' }),
          h('span', { className: 'tu-row__name', title: row.name }, row.name),
          h('span', { className: 'tu-badge' }, ENTRY_LABELS[row.entry] ?? row.entry),
          h('span', { className: 'tu-row__port' }, targetTextOf(row)),
          h('div', { className: 'tu-row__actions' },
            urlDisabled
              ? h('button', { type: 'button', className: 'tu-button tu-button--sm', disabled: true, title: vm.statusText }, '打开')
              : h('a', { className: 'tu-button tu-button--sm tu-button--primary', href: url, target: '_blank', rel: 'noreferrer' }, '打开'),
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', onClick: () => copy(url) }, flash || '复制'),
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', onClick: () => onToggle(row) }, rowToggleLabel(row)),
            h('button', { type: 'button', className: 'tu-icon-btn', 'aria-haspopup': 'menu', 'aria-expanded': menuOpen, 'aria-label': '更多操作', onClick: toggleMenu }, '⋯'),
            // 浮层菜单必须挂在 body: 设置面板内容区是 overflow:auto, 原地绝对定位会被裁剪/遮挡
            menu !== null && createPortal !== null && typeof document !== 'undefined' && document.body
              ? createPortal(menu, document.body)
              : menu)),
        urlDisabled
          ? h('span', { className: 'tu-row__url tu-row__url--disabled', title: url }, url)
          : h('a', { className: 'tu-row__url', href: url, target: '_blank', rel: 'noreferrer', title: url }, url),
        h('div', { className: 'tu-row__meta' },
          h('span', null, vm.statusText),
          h('span', null, '·'),
          h('span', null, vm.statsText),
          row.autoStoppedAt === undefined
            ? null
            : h('span', { className: 'tu-badge tu-badge--warn', title: '空闲自动停用于 ' + formatCreatedAtFull(row.autoStoppedAt) }, '空闲自动停用'),
          vm.localOnly ? h('span', { className: 'tu-badge' }, '仅本机') : null),
        row.error !== undefined ? h('div', { className: 'tu-row__error', role: 'alert' }, row.error) : null)
    }

    function EmptyTunnel({ onAdd }) {
      return h('div', { className: 'tu-empty' },
        h('div', null, '还没有开放任何端口。从下方本机服务选择一个, 或手动添加。'),
        h('div', { className: 'tu-empty__actions' },
          h('button', { type: 'button', className: 'tu-button', onClick: onAdd }, '手动添加隧道')))
    }

    function TunnelCard({ rows, now, lanOrigin, ui, error, probing, reload, onAdd, onEdit, onToggle, onRemove }) {
      const list = rows ?? []
      const online = list.filter((row) => statusOf(row) === 'online').length
      const meta = rows === null ? (error ? '未取得列表' : '读取中…')
        : list.length + ' 条' + (list.length > 0 ? ' · ' + online + ' 个在监听' + (ui ? ' · ' + idlePolicyText(ui) : '') : '')
      return h('section', { className: 'tu-card', 'aria-label': '已开放隧道' },
        h('div', { className: 'tu-card__head' },
          h('h3', { className: 'tu-card__title' }, '已开放隧道'),
          h('span', { className: 'tu-card__meta' }, meta),
          h('div', { className: 'tu-card__actions' },
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', disabled: probing, onClick: reload }, probing ? '检测中…' : '刷新'))),
        error !== '' ? h('div', { style: { padding: '12px 16px 0' } }, h(Notice, { tone: 'danger' }, error)) : null,
        rows === null ? error ? null : h('div', { className: 'tu-skeleton' },
          h('div', { className: 'tu-skeleton__line' }),
          h('div', { className: 'tu-skeleton__line' }),
          h('div', { className: 'tu-skeleton__line' }))
          : list.length === 0 ? h(EmptyTunnel, { onAdd })
            : h('div', { className: 'tu-list' }, list.map((row) => h(TunnelRow, {
              key: row.name,
              row,
              now,
              lanOrigin,
              onEdit,
              onToggle,
              onRemove,
            }))))
    }

    // 空闲自动停用偏好: 全局开关 + 分钟数, 与请求日志容量同款内联保存
    function IdleCard({ ui, reload }) {
      const saved = idleStopMinutesOf(ui)
      const [enabled, setEnabled] = useState(saved > IDLE_STOP_MIN)
      const [draft, setDraft] = useState(String(saved > IDLE_STOP_MIN ? saved : DEFAULT_IDLE_STOP_MINUTES))
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      const aliveRef = useRef(true)
      useEffect(() => () => { aliveRef.current = false }, [])
      // 只在服务端值变化时回填, 避免后台刷新冲掉正在编辑的数字
      useEffect(() => {
        setEnabled(saved > IDLE_STOP_MIN)
        setDraft(String(saved > IDLE_STOP_MIN ? saved : DEFAULT_IDLE_STOP_MINUTES))
      }, [saved])
      const minutes = Number(draft)
      const valid = Number.isInteger(minutes) && minutes > IDLE_STOP_MIN && minutes <= IDLE_STOP_MAX
      const dirty = (enabled ? minutes : IDLE_STOP_MIN) !== saved || (enabled && !valid)
      const save = async () => {
        if (enabled && !valid) {
          setError('分钟数须为 1..' + IDLE_STOP_MAX + ' 整数')
          return
        }
        setSaving(true)
        setError('')
        const outcome = await request('POST', '/ui-settings', { idleStopMinutes: enabled ? minutes : IDLE_STOP_MIN })
        if (!aliveRef.current) return
        setSaving(false)
        if (!outcome.ok || outcome.data?.ok === false) {
          setError(outcome.data?.error ?? outcome.error ?? '保存失败')
          return
        }
        reload()
      }
      return h('section', { className: 'tu-card', 'aria-label': '空闲自动停用' },
        h('div', { className: 'tu-card__head' },
          h('h3', { className: 'tu-card__title' }, '空闲自动停用'),
          h('span', { className: 'tu-card__meta' }, (saved > IDLE_STOP_MIN ? `已开启 · ${saved} 分钟` : '已关闭') + (dirty ? ' · 未保存' : '')),
          h('div', { className: 'tu-card__actions' },
            h('button', { type: 'button', className: 'tu-button tu-button--sm', disabled: saving || !dirty || (enabled && !valid), onClick: save }, saving ? '保存中…' : '保存'))),
        h('div', { className: 'tu-card__filter' },
          h(switchToggle, { checked: enabled, disabled: saving, label: '无请求时自动停用', onChange: (event) => setEnabled(event.target.checked) }),
          h('label', { className: 'tu-log__capacity' },
            h('span', null, '超过'),
            h('input', {
              type: 'number',
              min: 1,
              max: IDLE_STOP_MAX,
              step: 1,
              className: 'tu-input tu-input--num',
              'aria-label': '空闲停用分钟数',
              disabled: saving || !enabled,
              value: draft,
              onChange: (event) => setDraft(event.target.value),
            }),
            h('span', null, '分钟')),
          h('span', { className: 'tu-hint' }, '开启后，HTTP 请求开始和 WebSocket 握手重新计时，后续帧不续期。在途 HTTP 暂缓停用；到期扫描停用时断开 WebSocket，保留配置。')),
        error === '' ? null : h('div', { style: { padding: '0 16px 8px' } }, h(Notice, { tone: 'danger' }, error)))
    }

    function PortRow({ item, onOpen }) {
      return h('div', { className: 'tu-port' },
        h('span', { className: 'tu-port__port' }, ':' + item.port),
        h('span', { className: 'tu-port__proc', title: item.process ?? '' }, item.process ?? '未知进程'),
        h('span', { className: 'tu-port__bind' }, item.bind ?? ''),
        h('div', { className: 'tu-port__actions' },
          item.tunnelNames?.length > 0
            ? h('span', { className: 'tu-badge tu-badge--ok', title: item.tunnelNames.join(', ') }, '已开放')
            : h('button', { type: 'button', className: 'tu-button tu-button--sm', onClick: () => onOpen(item) }, '开放')))
    }

    function PortsCard({ onOpen, refreshKey }) {
      const [expanded, setExpanded] = useState(false)
      const [ports, setPorts] = useState(null)
      const [supported, setSupported] = useState(true)
      const [reason, setReason] = useState('')
      const [scannedAt, setScannedAt] = useState('')
      const [query, setQuery] = useState('')
      const [showAll, setShowAll] = useState(false)
      const [limit, setLimit] = useState(PORT_LIMIT)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const aliveRef = useRef(true)
      const loadSeqRef = useRef(0)
      useEffect(() => () => { aliveRef.current = false }, [])
      const load = useCallback(async (refresh = false) => {
        const seq = ++loadSeqRef.current
        setBusy(true)
        const outcome = await request('GET', '/ports?all=' + (showAll ? '1' : '0') + (refresh ? '&refresh=1' : ''))
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        setBusy(false)
        if (!outcome.ok) { setError(outcome.error); return }
        setError('')
        setSupported(outcome.data.supported !== false)
        setReason(outcome.data.reason ?? '')
        setScannedAt(outcome.data.scannedAt ?? '')
        setPorts(Array.isArray(outcome.data.items) ? outcome.data.items : [])
      }, [showAll])
      useEffect(() => { if (expanded) load() }, [expanded, load]) // 展开与范围变化都按当前筛选重扫
      useEffect(() => { if (expanded && ports !== null) load(true) }, [refreshKey]) // 隧道增删改后同步“已开放”标记
      const view = portView(ports ?? [], { query, showAll, limit })
      return h('section', { className: 'tu-card tu-card--ports', 'aria-label': '本机服务' },
        h('div', { className: 'tu-card__head tu-card__head--toggle' },
          h('button', {
            type: 'button',
            className: 'tu-card__toggle',
            'aria-expanded': expanded,
            'aria-label': expanded ? '收起本机服务' : '展开本机服务',
            onClick: () => setExpanded(!expanded),
          },
            h('span', { className: 'tu-card__chev', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
            h('h3', { className: 'tu-card__title' }, '本机服务'),
            h('span', { className: 'tu-card__meta' }, ports === null ? '展开后扫描' : view.total + ' 个端口')),
          h('div', { className: 'tu-card__actions' },
            h(switchToggle, { checked: showAll, onChange: (event) => setShowAll(event.target.checked), label: '显示全部' }),
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', disabled: busy, onClick: () => load(true) }, busy ? '扫描中…' : '重新扫描'))),
        expanded ? h('div', null,
          error !== '' ? h('div', { style: { padding: '8px 16px' } }, h(Notice, { tone: 'danger' }, error)) : null,
          supported === false ? h('div', { style: { padding: '8px 16px' } }, h(Notice, { tone: 'muted' }, reason || '当前平台无法自动发现, 请手动添加。')) : null,
          h('div', { className: 'tu-card__filter' },
            h('input', { type: 'search', className: 'tu-input tu-input--search', placeholder: '过滤端口 / 进程 / 地址', 'aria-label': '过滤端口', value: query, onChange: (event) => setQuery(event.target.value) }),
            h('span', { className: 'tu-card__meta' }, scannedAt === '' ? '' : '扫描于 ' + new Date(scannedAt).toLocaleTimeString())),
          ports === null ? h('div', { className: 'tu-skeleton' }, h('div', { className: 'tu-skeleton__line' }), h('div', { className: 'tu-skeleton__line' }))
            : view.visible.length === 0 ? h('div', { className: 'tu-empty' }, '没有匹配的端口。')
              : h('div', { className: 'tu-list' }, view.visible.map((item) => h(PortRow, { key: item.port, item, onOpen }))),
          view.rest.length > 0 ? h('div', { className: 'tu-card__more' },
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', onClick: () => setLimit(50) }, '展开其余 ' + view.rest.length + ' 个')) : null)
          : null)
    }

    // 详情只在展开后按 id 取: 列表不带请求/响应头
    function LogDetail({ state }) {
      if (state === null || state.loading === true) {
        return h('div', { className: 'tu-log__detail' }, h('span', { className: 'tu-hint' }, '正在加载详情…'))
      }
      if (state.error !== '') {
        return h('div', { className: 'tu-log__detail' }, h('span', { className: 'tu-hint', role: 'alert' }, '详情加载失败: ' + state.error))
      }
      const item = state.item ?? {}
      const reqHeaders = requestLogHeaderRows(item.reqHeaders)
      const resHeaders = requestLogHeaderRows(item.resHeaders)
      const headerBlock = (title, rows, prefix) => h('div', { className: 'tu-log__headers' },
        h('div', { className: 'tu-log__headers-title' }, title),
        rows.length === 0
          ? h('div', { className: 'tu-log__header' }, '未记录')
          : rows.map((row) => h('div', { className: 'tu-log__header', key: prefix + row.label },
            h('span', { className: 'tu-log__header-name' }, row.label + ': '),
            row.value)))
      return h('div', { className: 'tu-log__detail' },
        requestLogDetailRows(item).map((row) => h('div', { className: 'tu-log__field', key: row.label },
          h('span', { className: 'tu-log__field-label' }, row.label),
          h('span', { className: 'tu-log__field-value' }, row.value))),
        headerBlock('请求头', reqHeaders, 'req-'),
        headerBlock('响应头', resHeaders, 'res-'))
    }

    function LogRow({ item, expanded, detail, onToggle }) {
      const tone = requestLogToneOf(item.status)
      const statusBadge = 'tu-badge' + (tone === '' ? '' : ' tu-badge--' + tone)
      const kind = item.kind === 'ws' ? 'WS' : item.method
      return h('div', { className: 'tu-log' + (expanded ? ' tu-log--open' : '') },
        h('button', {
          type: 'button',
          className: 'tu-log__toggle',
          'aria-expanded': expanded,
          'aria-label': (expanded ? '收起' : '展开') + '请求详情',
          onClick: () => onToggle(item),
        },
          h('span', { className: 'tu-log__main' },
            h('span', { className: 'tu-log__time', title: item.at }, requestLogTimeText(item.at)),
            h('span', { className: 'tu-badge', title: item.tunnel }, item.tunnel),
            h('span', { className: 'tu-log__req' },
              h('span', { className: 'tu-log__method' }, kind),
              h('span', { className: 'tu-log__path', title: item.path }, item.path)),
            h('span', { className: statusBadge, title: item.error ?? requestLogStatusText(item.status) }, requestLogStatusText(item.status)),
            h('span', { className: 'tu-log__ms', title: '总耗时 · 响应头 ' + requestLogMsText(item.ms) }, requestLogMsText(item.durationMs)),
            h('span', { className: 'tu-log__chev', 'aria-hidden': 'true' }, expanded ? '▾' : '▸')),
          item.error === undefined ? null : h('span', { className: 'tu-log__error', title: item.error }, item.error)),
        expanded ? h(LogDetail, { state: detail }) : null)
    }

    function LogsCard({ ui }) {
      const [expanded, setExpanded] = useState(false)
      const [items, setItems] = useState(null)
      const [capacity, setCapacity] = useState(null)
      const [query, setQuery] = useState('')
      const [onlyErrors, setOnlyErrors] = useState(false)
      const [limit, setLimit] = useState(LOG_PAGE_LIMIT)
      const [draftCapacity, setDraftCapacity] = useState('')
      const [fileEnabled, setFileEnabled] = useState(() => requestLogFileOf(ui))
      const [openId, setOpenId] = useState(null)
      const [detail, setDetail] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [saving, setSaving] = useState(false)
      const [clearing, setClearing] = useState(false)
      const aliveRef = useRef(true)
      const seqRef = useRef(0)
      const openIdRef = useRef(null)
      useEffect(() => () => { aliveRef.current = false }, [])
      // 只在服务端值变化时回填, 避免后台刷新冲掉正在编辑的设置
      const savedFile = requestLogFileOf(ui)
      useEffect(() => {
        setFileEnabled(savedFile)
      }, [savedFile])
      const collapseDetail = () => {
        openIdRef.current = null
        setOpenId(null)
        setDetail(null)
      }
      const load = useCallback(async () => {
        const seq = ++seqRef.current
        setBusy(true)
        const outcome = await request('GET', '/logs?limit=' + LOG_QUERY_LIMIT)
        if (!aliveRef.current || seq !== seqRef.current) return
        setBusy(false)
        if (!outcome.ok) { setError(outcome.error); return }
        setError('')
        const nextCapacity = Number.isInteger(outcome.data.limit) ? outcome.data.limit : 0
        setItems(Array.isArray(outcome.data.items) ? outcome.data.items : [])
        setCapacity(nextCapacity)
        setDraftCapacity(String(nextCapacity))
        // 列表重新加载后旧详情可能与新行不再对应, 展开态一并收起
        collapseDetail()
      }, [])
      useEffect(() => { if (expanded) load() }, [expanded, load])
      // 同一时刻只展开一条: 再点同一条收起, 换条则丢弃上一条的迟到响应
      const toggleDetail = async (item) => {
        if (openIdRef.current === item.id) {
          collapseDetail()
          return
        }
        const id = item.id
        openIdRef.current = id
        setOpenId(id)
        setDetail({ id, loading: true, error: '', item: null })
        const outcome = await request('GET', '/logs/' + encodeURIComponent(String(id)))
        if (!aliveRef.current || openIdRef.current !== id) return
        if (!outcome.ok) {
          setDetail({ id, loading: false, error: outcome.error, item: null })
          return
        }
        const detailItem = outcome.data?.item
        if (detailItem === undefined || detailItem === null) {
          setDetail({ id, loading: false, error: '日志不存在', item: null })
          return
        }
        setDetail({ id, loading: false, error: '', item: detailItem })
      }
      const filtered = filterRequestLogs(items ?? [], query, { onlyErrors })
      const visible = filtered.slice(0, limit)
      const rest = filtered.slice(limit)
      const capacityDraft = Number(draftCapacity)
      const capacityValid = draftCapacity !== '' && Number.isInteger(capacityDraft) && capacityDraft >= LOG_LIMIT_MIN && capacityDraft <= LOG_LIMIT_MAX
      const filtering = query.trim() !== '' || onlyErrors
      // 保留条数 / 落盘 两项合并提交, 成功后按服务端 ui 回填并重载
      const saveSettings = async () => {
        if (!capacityValid) {
          setError('保留条数须为 ' + LOG_LIMIT_MIN + '..' + LOG_LIMIT_MAX + ' 整数')
          return
        }
        setSaving(true)
        setError('')
        const outcome = await request('POST', '/ui-settings', {
          requestLogLimit: capacityDraft,
          requestLogFile: fileEnabled,
        })
        if (!aliveRef.current) return
        setSaving(false)
        if (!outcome.ok || outcome.data?.ok === false) {
          setError(outcome.data?.error ?? outcome.error ?? '保存失败')
          return
        }
        const nextUi = outcome.data?.ui ?? {}
        setFileEnabled(requestLogFileOf(nextUi))
        if (Number.isInteger(nextUi.requestLogLimit)) {
          setCapacity(nextUi.requestLogLimit)
          setDraftCapacity(String(nextUi.requestLogLimit))
        }
        await load()
      }
      const clearLogs = async () => {
        setClearing(true)
        setError('')
        const outcome = await request('POST', '/logs/clear', {})
        if (!aliveRef.current) return
        setClearing(false)
        if (!outcome.ok || outcome.data?.ok === false) {
          setError(outcome.data?.error ?? outcome.error ?? '清空失败')
          return
        }
        collapseDetail()
        await load()
      }
      const meta = capacity === null ? '展开后加载' : capacity === 0 ? '已关闭' : items === null ? '展开后加载' : filtered.length + ' 条 / 上限 ' + capacity
      const emptyText = requestLogEmptyText(capacity, filtering)
      return h('section', { className: 'tu-card tu-card--logs', 'aria-label': '请求日志' },
        h('div', { className: 'tu-card__head tu-card__head--toggle' },
          h('button', {
            type: 'button',
            className: 'tu-card__toggle',
            'aria-expanded': expanded,
            'aria-label': expanded ? '收起请求日志' : '展开请求日志',
            onClick: () => setExpanded(!expanded),
          },
            h('span', { className: 'tu-card__chev', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
            h('h3', { className: 'tu-card__title' }, '请求日志'),
            h('span', { className: 'tu-card__meta' }, meta)),
          h('div', { className: 'tu-card__actions' },
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', disabled: busy, onClick: load }, busy ? '加载中…' : '刷新'))),
        error !== '' ? h('div', { style: { padding: '8px 16px' } }, h(Notice, { tone: 'danger' }, error)) : null,
        expanded ? h('div', null,
          h('div', { className: 'tu-card__filter' },
            h('input', {
              type: 'search',
              className: 'tu-input tu-input--search',
              placeholder: '过滤隧道 / 路径 / 状态',
              'aria-label': '过滤请求日志',
              value: query,
              onChange: (event) => { setQuery(event.target.value); setLimit(LOG_PAGE_LIMIT) },
            }),
            h(switchToggle, {
              checked: onlyErrors,
              label: '仅错误',
              onChange: (event) => { setOnlyErrors(event.target.checked); setLimit(LOG_PAGE_LIMIT) },
            }),
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--danger', disabled: clearing, onClick: clearLogs }, clearing ? '清空中…' : '清空'),
            h('span', { className: 'tu-card__meta' }, capacity === 0 ? '日志已关闭' : '仅保留本次运行记录')),
          h('div', { className: 'tu-card__settings' },
            h('label', { className: 'tu-log__capacity' },
              h('span', null, '保留'),
              h('input', {
                type: 'number',
                min: LOG_LIMIT_MIN,
                max: LOG_LIMIT_MAX,
                step: 1,
                className: 'tu-input tu-input--num',
                'aria-label': '请求日志保留条数',
                value: draftCapacity,
                onChange: (event) => setDraftCapacity(event.target.value),
              }),
              h('span', null, '条')),
            h(switchToggle, { checked: fileEnabled, label: '落盘', onChange: (event) => setFileEnabled(event.target.checked) }),
            h('button', {
              type: 'button',
              className: 'tu-button tu-button--sm',
              disabled: saving || !capacityValid,
              onClick: saveSettings,
            }, saving ? '保存中…' : '保存'),
            h('span', { className: 'tu-hint' }, REQUEST_LOG_FILE_HINT)),
          items === null
            ? h('div', { className: 'tu-skeleton' }, h('div', { className: 'tu-skeleton__line' }), h('div', { className: 'tu-skeleton__line' }), h('div', { className: 'tu-skeleton__line' }))
            : visible.length === 0
              ? h('div', { className: 'tu-empty' }, emptyText)
              : h('div', { className: 'tu-list' }, visible.map((item, index) => h(LogRow, {
                key: item.id ?? index,
                item,
                expanded: openId === item.id,
                detail: openId === item.id ? detail : null,
                onToggle: toggleDetail,
              }))),
          rest.length > 0 ? h('div', { className: 'tu-card__more' },
            h('button', { type: 'button', className: 'tu-button tu-button--sm tu-button--ghost', onClick: () => setLimit(LOG_QUERY_LIMIT) }, '展开其余 ' + rest.length + ' 条')) : null)
          : null)
    }

    function TunnelDialog({ mode, row, portItem, onClose, onSaved }) {
      const initial = dialogInitialOf(row, portItem, window.location)
      const [draft, setDraft] = useState(initial)
      const [nameTouched, setNameTouched] = useState(mode === 'edit')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [probe, setProbe] = useState(null)
      const selectedProcess = portItem?.process ?? null
      const patch = (part) => setDraft((prev) => ({ ...prev, ...part }))
      useEffect(() => {
        if (mode !== 'create' || nameTouched) return
        const port = Number(draft.targetPort)
        if (!Number.isInteger(port)) return
        setDraft((prev) => ({ ...prev, name: suggestName(port, selectedProcess) }))
      }, [draft.targetPort, mode, nameTouched, selectedProcess])
      const targetHost = String(draft.targetHost ?? '').trim()
      // 目标不是本机时端口表无从参考: 不探活, 提示改为对端
      const remote = targetHost !== ''
      useEffect(() => {
        const port = Number(draft.targetPort)
        if (!Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX) { setProbe(null); return undefined }
        let alive = true
        const query = '/probe?port=' + port + (remote ? '&host=' + encodeURIComponent(targetHost) : '')
        const timer = setTimeout(async () => {
          const outcome = await request('GET', query)
          if (!alive || !outcome.ok) return
          setProbe(outcome.data)
        }, PROBE_DEBOUNCE_MS)
        return () => { alive = false; clearTimeout(timer) }
      }, [draft.targetPort, targetHost, remote])
      const trimmedName = draft.name.trim()
      const fullDomainMode = draft.entry === ENTRY_SUBDOMAIN && draft.fullDomain === true
      const nameValid = tunnelNameValid(trimmedName, fullDomainMode)
      // 创建允许留空(自动命名), 改名必须给出合法名
      const nameOk = mode === 'edit' ? nameValid : (fullDomainMode ? nameValid : trimmedName === '' || nameValid)
      const portValue = Number(draft.targetPort)
      const portOk = Number.isInteger(portValue) && portValue >= PORT_MIN && portValue <= PORT_MAX
      const hostOk = TARGET_HOST_RE.test(targetHost) && targetHost.length <= TARGET_HOST_MAX
      const entryConflict = draft.entry === ENTRY_SUBDOMAIN && trimmedName !== '' && isEntryConflict(trimmedName, window.location.hostname, fullDomainMode)
      const submit = async () => {
        setBusy(true)
        setError('')
        const body = tunnelBodyOf(mode, draft, trimmedName)
        const outcome = mode === 'create'
          ? await request('POST', '/tunnels', body)
          : await request('PATCH', '/tunnels/' + encodeURIComponent(row.name), body)
        setBusy(false)
        if (!outcome.ok) { setError(outcome.error); return }
        onSaved(outcome.data)
      }
      return h(Modal, { title: mode === 'create' ? '添加隧道' : '编辑隧道', onClose },
        h('div', { className: 'tu-modal__body' },
          h('div', { className: 'tu-field' },
            h('label', { className: 'tu-field__label', htmlFor: 'tu-tunnel-host' }, '目标主机'),
            h('input', { id: 'tu-tunnel-host', type: 'text', className: 'tu-input', value: draft.targetHost ?? '', placeholder: '留空即本机', onChange: (event) => patch({ targetHost: event.target.value }) }),
            remote
              ? h('span', { className: 'tu-hint' }, '对端设备的 ' + targetHost + ', 由本进程主动连过去; 对端需在该网卡上监听并放行此端口')
              : h('span', { className: 'tu-hint' }, '留空即本机; 填内网 IP 或主机名可映射其它设备上的服务')),
          h('div', { className: 'tu-field' },
            h('label', { className: 'tu-field__label', htmlFor: 'tu-tunnel-port' }, '目标端口'),
            h('input', { id: 'tu-tunnel-port', type: 'number', className: 'tu-input', value: draft.targetPort, placeholder: PORT_MIN + '..' + PORT_MAX, onChange: (event) => patch({ targetPort: event.target.value }) }),
            probe === null ? h('span', { className: 'tu-hint' }, remote ? '对端服务端口' : '本机应用监听端口') : h('span', { className: probe.listening ? 'tu-ok' : 'tu-hint' }, probe.listening ? '端口在监听' : '端口未在监听, 可稍后启动; 远端不可达时访问回 502')),
          h('div', { className: 'tu-field' },
            h('label', { className: 'tu-field__label', htmlFor: 'tu-tunnel-name' }, fullDomainMode ? '完整域名' : '隧道名'),
            h('input', {
              id: 'tu-tunnel-name',
              type: 'text',
              className: 'tu-input',
              value: draft.name,
              placeholder: fullDomainMode ? 'app.example.com 或 https://app.example.com' : '留空自动生成 app-<端口>',
              onChange: (event) => { setNameTouched(true); patch({ name: event.target.value }) },
            }),
            h('span', { className: 'tu-hint' }, fullDomainMode
              ? '填完整域名或 http(s):// 完整地址; 只匹配其中的 Host, 快捷打开按填写值'
              : (mode === 'edit' ? '名称即访问地址, 改动后旧地址失效' : '小写字母/数字/连字符, 留空自动生成'))),
          h('div', { className: 'tu-field tu-field--wide' },
            h('span', { className: 'tu-field__label' }, '入口形态'),
            h(PillGroup, {
              options: [
                { label: '路径 /p/<名>', value: ENTRY_PATH },
                { label: fullDomainMode ? '子域名' : '子域名 <名>.*', value: ENTRY_SUBDOMAIN },
              ],
              value: draft.entry,
              onChange: (entry) => patch({ entry }),
            }),
            draft.entry === ENTRY_SUBDOMAIN
              ? h(switchToggle, {
                checked: draft.fullDomain === true,
                label: '完整域名',
                onChange: (event) => patch({ fullDomain: event.target.checked }),
              })
              : null,
            h('span', { className: 'tu-hint' }, fullDomainMode
              ? '只转发完整匹配该 Host 的请求, 其它 Host 回落宿主'
              : entryHintOf(draft.entry, window.location))),
          mode === 'edit' ? h('span', { className: 'tu-hint' }, '修改目标端口或入口会短暂断开当前连接; 入口变化会改变访问地址。') : null,
          error !== '' ? h('div', { className: 'tu-error', role: 'alert' }, error) : null,
          entryConflict
            ? h('div', { className: 'tu-error' }, fullDomainMode
              ? '完整域名与当前访问地址冲突(' + window.location.hostname + '): 保存后该地址会进入隧道而不是设置页; 换一个域名, 或改用其它地址打开设置页后再建'
              : '隧道名与当前访问地址首标签冲突(' + entryLabelOf(window.location.hostname) + '): 保存后该地址会进入隧道而不是设置页; 换名, 或改用其它地址打开设置页后再建')
            : null),
        h('div', { className: 'tu-modal__foot' },
          h('button', { type: 'button', className: 'tu-button', onClick: onClose }, '取消'),
          h('button', { type: 'button', className: 'tu-button tu-button--primary', disabled: busy || !nameOk || !portOk || !hostOk || entryConflict, onClick: submit }, busy ? '提交中…' : (mode === 'create' ? '创建' : '保存'))))
    }

    // 底部状态条数据: 与设置分区同一 REST, 只跟随总线与可见性刷新, 不周期轮询。
    function useTunnelFeed(bus) {
      const [rows, setRows] = useState(null)
      const aliveRef = useRef(true)
      const startedRef = useRef(false)
      const load = useCallback(async () => {
        const outcome = await request('GET', '/tunnels')
        if (!aliveRef.current || !outcome.ok) return
        setRows(outcome.data.items)
      }, [])
      useEffect(() => {
        aliveRef.current = true
        startedRef.current = false
        const snapshot = tools.createSnapshotRefresh(load)
        const gate = createRefreshGate(() => isPageVisible(document), snapshot.refresh)
        const unsubscribe = bus.subscribe(() => gate.request(), {
          onReset: () => { startedRef.current = true; gate.request() },
        })
        const onVisibility = () => gate.flush()
        document.addEventListener('visibilitychange', onVisibility)
        if (!startedRef.current) gate.request()
        return () => {
          aliveRef.current = false
          unsubscribe()
          document.removeEventListener('visibilitychange', onVisibility)
          snapshot.dispose?.()
        }
      }, [bus, load])
      return { rows }
    }

    // 悬浮位落点: 首次渲染就用存储的坐标(不可见)避免闪跳, 量到尺寸后再显示。
    // 拖动与滚动同为"用户放置", 松手写回 localStorage; 视口变小由 resolveFloatPlacement 收回。
    function useDockPlacement(enabled) {
      const ref = useRef(null)
      const storageRef = useRef(null)
      const storageOf = () => {
        if (storageRef.current === null) {
          try { storageRef.current = window.localStorage } catch { storageRef.current = undefined }
        }
        return storageRef.current
      }
      const [box, setBox] = useState({ width: 0, height: 0 })
      const [stored, setStored] = useState(() => readFloatStored(storageOf() ?? { getItem: () => null }))
      const [viewport, setViewport] = useState(() => viewportOf(document))
      const dragRef = useRef(null)
      useEffect(() => {
        if (!enabled) return undefined
        const onViewport = () => setViewport(viewportOf(document))
        onViewport()
        window.addEventListener('resize', onViewport)
        const element = ref.current
        // 首帧 ref 指向的节点可能还没参与布局: 量不到尺寸时挂到下一帧再量(单帧一次, 不是轮询),
        // 仍量不到就停在不可见预置位, 由 ResizeObserver 在真正上屏时补上
        const measure = () => {
          if (!element) return false
          const width = element.offsetWidth
          const height = element.offsetHeight
          if (width <= 0 || height <= 0) return false
          setBox({ width, height })
          return true
        }
        const observer = typeof ResizeObserver === 'function' && element ? new ResizeObserver(measure) : null
        observer?.observe(element)
        measure()
        return () => {
          window.removeEventListener('resize', onViewport)
          observer?.disconnect()
        }
      }, [enabled])
      const placed = enabled ? resolveFloatPlacement({ stored, viewport, width: box.width, height: box.height }) : null
      const measured = box.width > 0 && box.height > 0
      // 首帧节点可能还没参与布局: 补一次零延迟测量, 量到即上屏, 量不到就留在不可见预置位
      useEffect(() => {
        if (!enabled || measured) return undefined
        const attempt = () => {
          const node = ref.current
          if (!node) return
          if (node.offsetWidth <= 0 || node.offsetHeight <= 0) return
          setBox({ width: node.offsetWidth, height: node.offsetHeight })
        }
        const timer = setTimeout(attempt, 0)
        const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(attempt) : null
        return () => {
          clearTimeout(timer)
          if (frame !== null) cancelAnimationFrame(frame)
        }
      }, [enabled, measured])
      const style = placed === null
        ? { left: (viewport?.width ?? 0) / 2, top: (viewport?.height ?? 0) / 2, visibility: 'hidden' }
        : { left: placed.x, top: placed.y, visibility: measured ? undefined : 'hidden' }
      const save = (next) => {
        const storage = storageOf()
        if (storage !== undefined) writeFloatStored(storage, next)
        setStored(next)
      }
      const block = enabled ? {
        // 宿主悬浮层是点击穿透的: 它的 pointer 事件会被吞掉, 而鼠标事件照常派发到元素自己身上,
        // 所以拖动只认 mousedown/mousemove/mouseup; 触屏由 CSS touch-action:none 直接滚动接管
        onMouseDown: (event) => {
          if (event.button !== 0) return
          // 胶囊内的按钮不发起拖动: 按在按钮上是要点, 不是要挪
          if (event.target?.closest?.('button')) return
          if (placed === null) return
          dragRef.current = { x: event.clientX, y: event.clientY, left: placed.x, top: placed.y, dragged: false }
        },
        onMouseMove: (event) => {
          const drag = dragRef.current
          if (drag === null) return
          const dx = event.clientX - drag.x
          const dy = event.clientY - drag.y
          if (!drag.dragged && Math.hypot(dx, dy) < FLOAT_DRAG_THRESHOLD) return
          drag.dragged = true
          setStored(clampFloatPlacement({ x: drag.left + dx, y: drag.top + dy, width: box.width, height: box.height, viewport, margin: FLOAT_MARGIN }))
        },
        onMouseUp: (event) => {
          const drag = dragRef.current
          dragRef.current = null
          if (drag === null || !drag.dragged) return
          // 松手才落盘, 拖动过程中只改内存
          save(clampFloatPlacement({ x: drag.left + (event.clientX - drag.x), y: drag.top + (event.clientY - drag.y), width: box.width, height: box.height, viewport, margin: FLOAT_MARGIN }))
        },
        onMouseLeave: () => {
          const drag = dragRef.current
          dragRef.current = null
          if (drag === null || !drag.dragged) return
          save(clampFloatPlacement({ x: placed?.x ?? 0, y: placed?.y ?? 0, width: box.width, height: box.height, viewport, margin: FLOAT_MARGIN }))
        },
      } : {}
      return { ref, style, block }
    }

    function TunnelStatusBar({ bus, mount }) {
      const { rows } = useTunnelFeed(bus)
      const [open, setOpen] = useState(false)
      const [stopping, setStopping] = useState(false)
      const [now, setNow] = useState(() => Date.now())
      const summary = statusBarSummary(rows, now)
      const hasSummary = summary !== null
      // 停止全部 = 批量停用: 条目保留, 可在设置分区逐条重新启用
      const stopAll = async () => {
        setStopping(true)
        const outcome = await request('POST', '/stop', {})
        setStopping(false)
        if (!outcome.ok) {
          tools.toast?.show(outcome.error, { kind: 'error' })
          return
        }
        const notice = stopAllNotice(Number(outcome.data?.stopped))
        if (outcome.data?.persistenceWarning) {
          tools.toast?.show(`${notice.text}。${outcome.data.persistenceWarning}`, { kind: 'error' })
          return
        }
        tools.toast?.show(notice.text, { kind: notice.kind })
      }
      // 只驱动本地时长重算, 不发请求; 页面恢复可见时立即校准。
      useEffect(() => {
        if (!hasSummary) return undefined
        let timer = null
        const tick = () => {
          setNow(Date.now())
          timer = setTimeout(tick, CLOCK_TICK_MS)
        }
        timer = setTimeout(tick, CLOCK_TICK_MS)
        const onVisibility = () => { if (isPageVisible(document)) setNow(Date.now()) }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [hasSummary])
      const float = mount === STATUSBAR_FLOAT
      // 拖动只在悬浮位生效: 底栏由宿主分配高度, 不让用户挪走
      const placement = useDockPlacement(float)
      const dialog = open ? h(Modal, { title: SECTION_LABEL, wide: true, onClose: () => setOpen(false) },
        h('div', { className: 'tu-modal__body' }, h(TunnelSettingsApp, { bus, embedded: true }))) : null
      // 底栏由宿主分配高度, 空态必须返回 null 才不占位; 悬浮层自带定位, 空态要收干净只留还开着的弹窗
      if (summary === null) return float ? (open ? dialog : null) : null
      const location = window.location
      const icon = h('svg', { className: 'tu-bottom__icon', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.3 }),
        h('path', { d: 'M1.7 8h12.6M8 1.7c1.8 1.8 2.7 3.9 2.7 6.3S9.8 12.5 8 14.3C6.2 12.5 5.3 10.4 5.3 8S6.2 3.5 8 1.7z' }))
      // 单行展示: 悬停 title 给全部地址与时长, 点击打开内嵌管理弹窗。
      const title = summary === null ? '' : liveTunnels(rows).map((row) => {
        const vm = statusBarRowVM(row, now, location)
        return row.name + '  ' + vm.url + (vm.openText === '' ? '' : '  ' + vm.openText)
      }).join('\n')
      const stopButton = summary === null ? null : h('button', {
        type: 'button',
        className: float ? 'tu-float__stop' : 'tu-button tu-button--sm tu-button--ghost tu-bottom__stop',
        disabled: stopping,
        title: '停止全部隧道并保留条目; 正在使用的连接会断开',
        onClick: stopAll,
      }, stopping ? '停止中…' : '停止')
      const openButton = summary === null ? null : h('button', {
        type: 'button',
        className: float ? 'tu-float__main' : 'tu-bottom__open',
        title: title === '' ? undefined : title,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        onClick: () => setOpen(true),
      },
      icon,
      h('span', { className: 'tu-bottom__head' }, summary.headline),
      summary.detail === '' ? null : h('span', { className: 'tu-bottom__detail' + (summary.stale ? ' tu-bottom__detail--stale' : '') }, summary.detail),
      float ? null : h('span', { className: 'tu-bottom__spacer' }),
      float ? null : h('span', { className: 'tu-bottom__more' }, '详情', h('span', { 'aria-hidden': 'true' }, '›')))
      if (float) {
        // 悬浮位: 宿主悬浮层之外没有可挤压的空间, 收起成一颗胶囊; 悬停给全部地址, 点击展开管理弹窗
        return h('div', {
          ref: placement.ref,
          className: 'tu-float',
          style: placement.style,
          ...placement.block,
        },
        h('div', { className: 'tu-float__pill' },
          openButton,
          stopButton),
        dialog)
      }
      return h('div', { className: 'tu-bottom' },
        h('div', { className: 'tu-bottom__row' }, openButton, stopButton),
        dialog)
    }

    function TunnelSettingsApp({ bus, embedded = false }) {
      const data = useTunnelData(bus)
      const [dialog, setDialog] = useState(null)
      const [portsVersion, setPortsVersion] = useState(0)
      const [actionError, setActionError] = useState('')
      const now = Date.now()
      const afterChange = (result) => {
        data.acceptChange(result)
        setActionError('')
        setPortsVersion((value) => value + 1)
      }
      const update = async (row, patch) => {
        const outcome = await request('PATCH', '/tunnels/' + encodeURIComponent(row.name), patch)
        if (outcome.ok) afterChange(outcome.data)
        else setActionError(outcome.error)
      }
      const remove = async (row) => {
        const outcome = await request('DELETE', '/tunnels/' + encodeURIComponent(row.name))
        if (outcome.ok) afterChange(outcome.data)
        else setActionError(outcome.error)
      }
      return h('section', { className: 'tu-set' + (embedded ? ' tu-set--embedded' : '') },
        h(SetHead, { onAdd: () => setDialog({ mode: 'create' }), embedded }),
        h(TunnelCard, {
          rows: data.rows,
          now,
          lanOrigin: data.lanOrigin,
          ui: data.ui,
          error: [data.persistenceWarning, data.error, actionError].filter(Boolean).join(' '),
          probing: data.probing,
          reload: data.reload,
          onAdd: () => setDialog({ mode: 'create' }),
          onEdit: (row) => setDialog({ mode: 'edit', row }),
          onToggle: (row) => update(row, rowTogglePatch(row)),
          onRemove: remove,
        }),
        data.ui && h(IdleCard, { ui: data.ui, reload: data.reload }),
        h(PortsCard, { onOpen: (item) => setDialog({ mode: 'create', portItem: item }), refreshKey: portsVersion }),
        data.ui && h(LogsCard, { ui: data.ui }),
        dialog === null ? null : h(TunnelDialog, {
          mode: dialog.mode,
          row: dialog.row,
          portItem: dialog.portItem,
          onClose: () => setDialog(null),
          onSaved: (result) => { setDialog(null); afterChange(result) },
        }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const bus = tools.setupCommonTools(ctx)
        // 落点状态机: 底栏(shell.bottom, 独占)与悬浮层(shell.overlay, 可叠加)二选一。
        // 要让位时立即撤下底栏注册; 想回底栏时先在底栏试注册, 被其它插件占着就继续悬浮,
        // 否则 single 槽注册失败会顶掉别人, 成功也会把别人的底栏挤没。
        const dock = { wanted: DEFAULT_STATUSBAR_POSITION, mount: STATUSBAR_BOTTOM, snapshotted: false, pref: null, slot: null }
        const renderOf = (mount) => () => h(TunnelStatusBar, { bus, mount })
        // 同一时刻只保留一处注册: 先撤旧的再注新的。底栏被其它插件占着时改挂悬浮层,
        // 宿主 single 槽同优先级再注册会抛错, 兜底避免状态条整块消失
        const mountSlot = (mount) => {
          dock.slot?.()
          dock.slot = null
          const attempt = (kind) => {
            const declare = statusBarOptionsOf(kind)
            // 旧宿主无此槽则不注册(干净禁用); 回调在槽声明消失时自动回收
            const dispose = ctx.slots.inject(declare.name, () => ctx.slots.register(declare, renderOf(kind)))
            dock.mount = kind
            return dispose
          }
          try {
            dock.slot = attempt(mount)
          } catch {
            dock.slot = mount === STATUSBAR_BOTTOM ? attempt(STATUSBAR_FLOAT) : null
          }
        }
        const bottomFree = () => {
          // 探针必须带不同优先级: 宿主按优先级判冲突, 同优先级会把本插件自己的注册当成占用
          let probe = null
          try {
            probe = ctx.slots.register({ name: 'shell.bottom', priority: STATUS_BAR_PROBE_PRIORITY }, () => null)
            return true
          } catch {
            return false
          } finally {
            probe?.()
          }
        }
        // 快照只拦「仍停在悬浮位的周期读数」; 总线推送代表服务端偏好已变, 必须立刻以新值为准
        const readPref = (fromBus) => request('GET', '/status').then((response) => {
          if (!response.ok) return
          if (dock.snapshotted && dock.wanted === STATUSBAR_FLOAT && !fromBus) return
          dock.snapshotted = true
          dock.wanted = statusBarDefaultPosition(response.data?.ui)
          sync()
        }).catch(() => {})
        const syncPref = () => {
          if (dock.wanted !== STATUSBAR_FLOAT) {
            dock.pref?.()
            dock.pref = null
            return
          }
          dock.pref ??= bus.subscribe(() => readPref(true), { onReset: () => readPref(true) })
        }
        const sync = () => {
          const next = statusBarMountOf(dock.mount, dock.wanted, bottomFree)
          if (next !== dock.mount) mountSlot(next)
          syncPref()
        }
        ensureStyle(document)
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: SECTION_ID, order: SECTION_ORDER, label: SECTION_LABEL },
          () => h(TunnelSettingsApp, { bus }),
        ))
        mountSlot(STATUSBAR_BOTTOM)
        // 起读一次停靠偏好: 偏好为悬浮时这一次读就完成让位
        readPref(false)
      },
    }
  }
}
})()
