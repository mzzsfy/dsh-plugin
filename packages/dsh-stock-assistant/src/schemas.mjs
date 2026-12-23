import { z } from 'zod'
import { fail } from './market-model.mjs'
import { MARKET_META, INSTRUMENTS, priceScaleAllowed, parseSecurityId, instrumentOfId } from './market-model.mjs'
const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
// 用户标在图上并参与盈亏计算的价格点位。kind 决定它在盈亏里扮演什么角色:
// cost 是持仓成本, target 是打算卖出的价
export const markSchema = z.strictObject({ id: z.string().min(1).max(40), price: z.number().positive(), kind: z.enum(['cost', 'target']) })
export const marksSchema = z.array(markSchema).max(12).default([]).superRefine((list, ctx) => {
  if (new Set(list.map(mark => mark.id)).size !== list.length) ctx.addIssue({ code: 'custom', message: '价格标记 id 重复' })
  if (new Set(list.map(mark => `${mark.kind}:${mark.price}`)).size !== list.length) ctx.addIssue({ code: 'custom', message: '同类型的价格不能重复' })
})
const rate = z.number().int().positive().max(100000)
// 每票可同时归属的分组上限: 标签是视图视角, 超过这个数量就该换一种组织方式
export const MAX_TAGS = 8
// 一条路由最多挂几个备用源: 再多就不是主备而是轮询列表
export const MAX_FALLBACKS = 3
// 标签名即分组身份: 允许 1-12 字, 不允许首尾空白与控制字符(它们会让同名标签在界面上看起来一样)。
// C0/C1/DEL 之外还挡零宽与双向控制符: 它们不占宽度却能让两个不同的标签在 chips 与 tab 上完全同形
const TAG_CHARS_SOURCE = '\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e'
const TAG_CHARS = new RegExp(`[${TAG_CHARS_SOURCE}]`), TAG_CHARS_ALL = new RegExp(`[${TAG_CHARS_SOURCE}]`, 'g')
// 旧版校验只挡 C0, 存量 group 里可能存在零宽/双向字符: 迁移必须先剥掉再判定, 否则一条旧记录会让插件整体不激活
export const stripTagChars = value => value.replace(TAG_CHARS_ALL, '')
export const tagName = z.string().refine(s => {
  const trimmed = s.trim()
  return trimmed !== '' && trimmed === s && [...trimmed].length <= 12 && !TAG_CHARS.test(trimmed)
}, '标签名需为 1-12 字, 不含首尾空白与控制字符')
// 分时与 K 线是两种上游: 分时(trends2)只有部分来源支持, 日/周/月走另一套端点。
// 合成一个能力会让"K 线来源选腾讯"静默把分时打死, 所以拆成独立能力各自路由。
export const CAPABILITIES = ['quotes', 'catalog', 'search', 'calendar', 'kline', 'trend', 'info', 'flow']
// 市场级能力: 每条路由绑定一个市场。info(7×24 快讯)没有市场身份, 路由的市场字段只作占位,
// 条目不携带证券、也不参与任何行情降级判断, 所以它只允许每个来源一条
// flow(板块)有市场身份: 板块归属某个交易所, 但只有沪深有来源, 其他市场没有路由
export const MARKET_CAPABILITIES = ['quotes', 'catalog', 'search', 'calendar', 'kline', 'trend', 'flow']
export const capability = z.enum(CAPABILITIES)
export const marketSchema = z.enum(Object.keys(MARKET_META))
const credentialRef = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
// 代理 URL 与反代端点都只允许主机路径; 账号密码必须走宿主凭据, 否则会随配置进快照与持久化
const noUserinfo = value => {
  const url = new URL(value)
  return !url.username && !url.password
}
const httpUrl = z.string().url().refine(v => v.startsWith('http://') || v.startsWith('https://'), '仅支持 http(s) URL')
const proxyUrl = httpUrl.refine(noUserinfo, '代理 URL 不能包含账号密码，请写入代理凭据')
const endpointUrl = httpUrl.refine(noUserinfo, '端点 URL 不能包含账号密码，请改用代理凭据')
export const providerSchema = z.strictObject({
  id, adapterId: id, enabled: z.boolean(), credentialRef: credentialRef.nullable(), proxyCredentialRef: credentialRef.nullable().optional(), quotaGroup: id,
  budget: z.strictObject({ requestsPerMinute: rate.nullable(), dailyRequestLimit: rate.nullable(), billingUnit: z.enum(['request', 'symbol']), symbolCreditsPerMinute: rate.nullable(), capabilityLimits: z.partialRecord(capability, rate) }),
  endpoints: z.record(z.string(), endpointUrl).optional(),
  // 上游出口代理(反代/正向代理统一走 URL): http(s)://host:port; 账号密码由 proxyCredentialRef 指向宿主凭据
  proxy: proxyUrl.optional(),
}).refine(p => p.credentialRef !== null || p.budget.requestsPerMinute !== null, '免凭据来源必须声明保守预算')
export const routeSchema = z.strictObject({
  id, capability, market: marketSchema, instrument: z.enum(INSTRUMENTS).optional(), primaryInstanceId: id,
  fallbackInstanceIds: z.array(id).max(MAX_FALLBACKS), failoverMode: z.enum(['off', 'network']), maxDelaySeconds: z.number().nonnegative().nullable(), acceptUnknownDelay: z.boolean(),
}).superRefine((route, ctx) => {
  // 路由只按能力与市场分派: 同一市场的股票与场内基金走同一条, instrument 只是该市场的默认标签, 不参与校验
  // 环里出现重复成员或主源自己: 三轮失败后"换源"其实没换, 只会白换代次丢掉在飞数据
  const ring = [route.primaryInstanceId, ...route.fallbackInstanceIds]
  if (new Set(ring).size !== ring.length) ctx.addIssue({ code: 'custom', path: ['fallbackInstanceIds'], message: '备用源不能重复，也不能与主源相同' })
})
// GET query 唯一入口: limit 为字符串形态需 coerce
const INSTRUMENT_GROUP = INSTRUMENTS.join('|')
// K 线条数的唯一事实源: 工具面与查询 schema 都引这里, 否则两边区间不一致时
// 工具自称的可用范围是假的, 真实拦截发生在应用层
export const KLINE_LIMIT_MIN = 20
export const KLINE_LIMIT_MAX = 1000
export const KLINE_LIMIT_DEFAULT = 250
export const klineQuerySchema = z.strictObject({
  securityId: z.string().regex(new RegExp(`^[A-Z]+:(?:${INSTRUMENT_GROUP}):[\\w.-]{1,24}$`)),
  period: z.enum(['trend', '1d', '1w', '1M']),
  limit: z.coerce.number().int().min(KLINE_LIMIT_MIN).max(KLINE_LIMIT_MAX).default(KLINE_LIMIT_DEFAULT),
  // 日、周、月 K 线可强制跳过缓存；分时仍遵守共享刷新窗口。
  force: z.enum(['0', '1']).optional(),
})
// 手动刷新的证券参数: 自选 id 字符串或客户端持有的完整身份(浏览/搜索 peek)。形状在这里定死,
// 应用层不再手写类型判断 —— 旧实现遇到 null 元素直接 TypeError 变成 500, 坏市场枚举也照发上游。
const refreshSecuritySchema = z.union([
  z.string().max(64).refine(value => {
    try { parseSecurityId(value); return true } catch { return false }
  }, '证券标识无效'),
  z.object({ id: z.string().min(1).max(64), exchange: marketSchema, code: z.string().min(1).max(24), officialName: z.string().min(1).max(100).optional(), priceScale: z.number().int().min(0).max(12).optional() })
    // 身份只由交易所与代码确定: 品种标签不参与校验, 代码形状不合才是错
    .superRefine((value, ctx) => {
      const meta = MARKET_META[value.exchange]
      if (value.id !== `${value.exchange}:${instrumentOfId(value.id)}:${value.code}`) ctx.addIssue({ code: 'custom', message: '证券身份不一致' })
      if (!meta?.codePattern.test(value.code)) ctx.addIssue({ code: 'custom', message: '证券代码与市场不符' })
      // 逐对精度由调用方带来: 缺省时按市场默认值, 越界一律拒绝
      if (value.priceScale !== undefined && !priceScaleAllowed(meta, value.priceScale)) ctx.addIssue({ code: 'custom', message: '价格精度与市场不符' })
    }),
])
export const refreshSecuritiesSchema = z.array(refreshSecuritySchema).max(100)
// 路由上限: 八市场 × 市场级能力 + 快讯这类全局能力各一条, 全开也要装得下
const MAX_ROUTES = Object.keys(MARKET_META).length * MARKET_CAPABILITIES.length + CAPABILITIES.length
const configSchema = z.strictObject({ providers: z.array(providerSchema).max(8), routes: z.array(routeSchema).max(MAX_ROUTES) })
// 悬浮盯盘刷新间隔独立于列表: 窗口只要快慢, 与列表的 15/30/60 不共享档位
export const FLOAT_REFRESH_SECONDS = [3, 5, 10, 15, 30]
export const DEFAULT_FLOAT_REFRESH_SECONDS = 10
// 悬浮窗字号档位: 只给有限的几档而不是任意数字, 免得拖到 0.2 倍或 5 倍后界面整个散架
export const FLOAT_FONT_SCALES = [0.85, 1, 1.15, 1.3, 1.5, 1.75]
// 默认 1 倍: 存量配置缺这个字段时观感与升级前一致
export const DEFAULT_FLOAT_FONT_SCALE = 1
// 异动提醒灵敏度: 0.1…1 步进 0.1, 0.1 端最保守、1 端最灵敏, 默认 0.5; 与判定器里的刻度同源, 这里只负责存储形态
// 下限不取 0: 拖到最左归零看着像关掉灵敏度, 判定器其实仍在工作
export const JUMP_SENSITIVITY_MIN = 0.1
export const JUMP_SENSITIVITY_MAX = 1
export const JUMP_SENSITIVITY_STEP = 0.1
export const DEFAULT_JUMP_SENSITIVITY = 0.5
const sensitivityLiterals = (value, min, max, step) => value >= min && value <= max && Math.abs(value / step - Math.round(value / step)) < step / 10
export const jumpSensitivitySchema = z.number().refine(value => sensitivityLiterals(value, JUMP_SENSITIVITY_MIN, JUMP_SENSITIVITY_MAX, JUMP_SENSITIVITY_STEP)).default(DEFAULT_JUMP_SENSITIVITY)
// 工具开关默认关闭: 缺字段一律按关闭处理, 不给模型塞一个用不上的工具
export const DEFAULT_TOOL_ENABLED = false
// 请求日志默认关: 它只为排障存在(判定限速是打太密还是网络差), 平时既占快照体积,
// 也把用户在用什么源、请求多密写进快照; 需要时在设置里显式打开
export const DEFAULT_REQUEST_LOG = false
export const preferencesSchema = z.strictObject({ refreshSeconds: z.union([z.literal(15), z.literal(30), z.literal(60)]), colorMode: z.enum(['red-up', 'green-up']), floatRefreshSeconds: z.union(FLOAT_REFRESH_SECONDS.map(n => z.literal(n))).default(DEFAULT_FLOAT_REFRESH_SECONDS), toolEnabled: z.boolean().default(DEFAULT_TOOL_ENABLED), requestLog: z.boolean().default(DEFAULT_REQUEST_LOG), floatFontScale: z.union(FLOAT_FONT_SCALES.map(n => z.literal(n))).default(DEFAULT_FLOAT_FONT_SCALE), jumpSensitivity: jumpSensitivitySchema })
// 持仓数量的存储上界: 只要大得不像真实持仓就行, 真正约束来自正整数与整型
export const MAX_QUANTITY = 1_000_000_000
export const quantitySchema = z.number().int().positive().max(MAX_QUANTITY).nullable().default(null)
// 上游请求的兜底节拍: 取列表与浮窗两处设置里更快的那个, 再留 10% 余量。
// 留余量是因为定时器唤醒有抖动: 按整周期卡会在下一拍判定时差几毫秒, 反而把拍子推成两倍。
export const TICK_SAFETY_RATIO = 0.9
export const tickPeriodMs = preferences => TICK_SAFETY_RATIO * 1000 * Math.min(preferences.refreshSeconds, preferences.floatRefreshSeconds)
export const securitySchema = z.object({ id: z.string(), exchange: marketSchema, code: z.string(), officialName: z.string().min(1).max(100), instrument: z.enum(INSTRUMENTS), currency: z.string(), timezone: z.string(), priceScale: z.number().int(), listingStatus: z.string() }).superRefine((s, ctx) => {
  const meta = MARKET_META[s.exchange]
  if (!meta || !meta.codePattern.test(s.code) || s.id !== `${s.exchange}:${instrumentOfId(s.id)}:${s.code}`) { ctx.addIssue({ code: 'custom', message: '证券身份不一致' }); return }
  if (s.currency !== meta.currency || s.timezone !== meta.timezone) ctx.addIssue({ code: 'custom', message: '证券市场元数据与该市场不符' })
  // 精度按交易对下发(虚拟币 0~8 位), 股票市场仍是固定精度
  if (!priceScaleAllowed(meta, s.priceScale)) ctx.addIssue({ code: 'custom', message: '价格精度与市场不符' })
})
const capabilityCap = (budget, capability) => Math.min(budget.requestsPerMinute ?? Infinity, budget.capabilityLimits[capability] ?? Infinity)
const sameBudget = (a, b) => a.requestsPerMinute === b.requestsPerMinute && a.dailyRequestLimit === b.dailyRequestLimit &&
  a.billingUnit === b.billingUnit && (a.billingUnit !== 'symbol' || a.symbolCreditsPerMinute === b.symbolCreditsPerMinute) &&
  CAPABILITIES.every(capability => capabilityCap(a, capability) === capabilityCap(b, capability))

export function parseConfiguration(value) {
  const result = configSchema.safeParse(value)
  if (!result.success) {
    // 把 zod 的首个问题路径带进 message: 设置页只能显示 message, 只说"字段或格式无效"用户无处下手
    const [first] = result.error.issues, path = first.path.length ? first.path.join('.') : '根'
    fail('INVALID_CONFIGURATION', `数据源配置字段或格式无效：${path} ${first.message}`, 422, { details: result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message, code: issue.code })) })
  }
  const config = result.data, seen = new Set(), providerIds = new Set(), groupBudgets = new Map()
  for (const p of config.providers) {
    if (providerIds.has(p.id)) fail('DUPLICATE_PROVIDER', '数据源实例名称重复', 422)
    providerIds.add(p.id)
    if (p.budget.billingUnit === 'symbol' && p.budget.symbolCreditsPerMinute === null) fail('INVALID_BUDGET', '按证券计费必须提供证券额度', 422)
    const same = config.providers.filter(other => other.adapterId === p.adapterId && other.credentialRef === p.credentialRef)
    if (same.some(other => other.quotaGroup !== p.quotaGroup)) fail('INVALID_BUDGET', '同账号引用必须共享额度组', 422)
    const group = groupBudgets.get(p.quotaGroup)
    if (group && !sameBudget(group, p.budget)) fail('INVALID_BUDGET', `共享额度组 ${p.quotaGroup} 的实例必须使用一致的预算`, 422)
    groupBudgets.set(p.quotaGroup, p.budget)
  }
  const routeIds = new Set(), infoRoutes = new Set()
  for (const r of config.routes) {
    const key = `${r.capability}:${r.market}`
    if (seen.has(key) || routeIds.has(r.id)) fail('DUPLICATE_ROUTE', '数据能力路由重复', 422)
    seen.add(key); routeIds.add(r.id)
    const targets = [r.primaryInstanceId, ...r.fallbackInstanceIds]
    if (new Set(targets).size !== targets.length || targets.some(target => !config.providers.some(p => p.id === target && p.enabled))) fail('INVALID_ROUTE', '路由引用了不存在或禁用的数据源', 422)
    if (!['quotes', 'kline', 'trend'].includes(r.capability) && (r.failoverMode !== 'off' || r.fallbackInstanceIds.length)) fail('INVALID_ROUTE', '只有报价与K线类能力支持备用源', 422)
    if (r.failoverMode !== 'off' && !r.fallbackInstanceIds.length) fail('INVALID_ROUTE', '自动切换需要备用报价源', 422)
    // 快讯是全局能力: 一个实例只能占一条, 市场字段不参与语义, 多条只会让"取哪一条"变成隐式约定
    if (r.capability === 'info' && infoRoutes.has(r.primaryInstanceId)) fail('DUPLICATE_ROUTE', '同一数据源的快讯路由只能配置一条', 422)
    if (r.capability === 'info') infoRoutes.add(r.primaryInstanceId)
  }
  return config
}
// 分时路由的迁移版本: 存量库只补一次(补缺失路由 + 给单源分时登记备源), 用户随后删掉分时路由不该在下次启动被复活
export const TREND_ROUTE_MIGRATION = 2
// 有板块来源的市场: 新浪只覆盖沪深, 其余市场没有免凭据来源, 不为它们造路由
export const FLOW_MARKET_LIST = ['XSHG', 'XSHE']
export const FLOW_ROUTE_MIGRATION = 3
// 其他市场(OTHER)上线前固化下来的配置里没有它的路由: 与板块迁移同一套做法, 按适配器声明补齐
export const OTHER_ROUTE_MIGRATION = 4
export const controlSchema = z.object({ revision: z.number().int().nonnegative(), routingRevision: z.number().int().nonnegative(), routeMigration: z.number().int().nonnegative().default(0), watchlist: z.object({ order: z.array(z.string()).max(100), items: z.record(z.string(), securitySchema.safeExtend({ alias: z.string(), pinned: z.boolean(), marks: marksSchema, quantity: quantitySchema, tags: z.array(tagName).max(MAX_TAGS).refine(list => new Set(list).size === list.length, '标签不能重复').default([]) })) }), preferences: preferencesSchema, providers: z.array(providerSchema), routes: z.array(routeSchema), operations: z.array(z.object({ id: z.uuid(), hash: z.string(), at: z.number(), result: z.object({ revision: z.number() }).passthrough(), action: z.string() })).max(256) }).superRefine((control, ctx) => {
  const w = control.watchlist
  if (new Set(w.order).size !== w.order.length || w.order.length !== Object.keys(w.items).length || w.order.some(id => w.items[id]?.id !== id)) ctx.addIssue({ code: 'custom', message: '自选序列与证券不一致' })
  let unpinned = false
  for (const id of w.order) { if (!w.items[id]?.pinned) unpinned = true; else if (unpinned) ctx.addIssue({ code: 'custom', message: '置顶序列混乱' }) }
  try { parseConfiguration({ providers: control.providers, routes: control.routes }) } catch { ctx.addIssue({ code: 'custom', message: '来源配置不一致' }) }
})
// 存量记录归一: 数据源实例的凭据字段曾叫 credentialEnv(本来也只存引用名), 更名 credentialRef 后
// 旧记录要能在数据域打开时通过校验并就地改成新字段 —— 这次校验发生在 storageDomain.open,
// 早于插件应用层的任何迁移代码, 迁移写在这一层之外等于永远跑不到。
// 新旧字段并存时以新字段为准; 非对象条目原样交给 schema 去拒绝, 不在这里抛
// 无变化时返回原引用: 上层据此判断"这次读入是否改写了记录", 只有真改了才回写文件。
const stripUserinfo = value => {
  if (typeof value !== 'string') return value
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return value
    url.username = ''; url.password = ''
    return url.toString()
  } catch { return value }
}
const normalizeEndpointMap = endpoints => {
  if (!endpoints || typeof endpoints !== 'object' || Array.isArray(endpoints)) return endpoints
  let changed = false
  const next = Object.fromEntries(Object.entries(endpoints).map(([key, value]) => {
    const stripped = stripUserinfo(value)
    if (stripped !== value) changed = true
    return [key, stripped]
  }))
  return changed ? next : endpoints
}
const normalizeProvider = provider => {
  if (!provider || typeof provider !== 'object') return provider
  let next = provider, changed = false
  if ('credentialEnv' in next) {
    const { credentialEnv, ...rest } = next
    next = { ...rest, credentialRef: 'credentialRef' in rest ? rest.credentialRef : credentialEnv ?? null }
    changed = true
  }
  // 旧记录可能把账号密码写在代理 URL 与反代端点的 userinfo 里: 读入即剥离, 防止快照继续回显;
  // 值无法安全迁移(宿主凭据写入是异步的), 用户需按 README 重新录入代理凭据。
  const proxy = stripUserinfo(next.proxy)
  if (proxy !== next.proxy) { next = { ...next, proxy }; changed = true }
  const endpoints = normalizeEndpointMap(next.endpoints)
  if (endpoints !== next.endpoints) { next = { ...next, endpoints }; changed = true }
  return changed ? next : provider
}
const normalizeCredentialField = root => {
  if (!root || typeof root !== 'object' || !Array.isArray(root.providers)) return root
  if (!root.providers.some(p => p && typeof p === 'object' && ('credentialEnv' in p || typeof p.proxy === 'string' || p.endpoints))) return root
  let changed = false
  const providers = root.providers.map(p => { const next = normalizeProvider(p); if (next !== p) changed = true; return next })
  return changed ? { ...root, providers } : root
}
// 幂等台账曾经存过一份完整的配置副本(含代理/端点明文): 现在只留幂等键与结果,
// 读入时把存量条目里的 payload 丢掉。丢弃必须发生在归一化里, 否则明文会留在盘上直到下一次无关写入。
const normalizeOperations = root => {
  if (!Array.isArray(root?.operations)) return root
  let changed = false
  const operations = root.operations.map(operation => {
    if (!operation || typeof operation !== 'object' || !('payload' in operation)) return operation
    changed = true
    const { payload, ...rest } = operation
    return rest
  })
  return changed ? { ...root, operations } : root
}
// 分组从单值 group 改为多标签 tags。与凭据改名同理, 归一必须在数据域 schema 上做,
// 否则存量记录通不过 storageDomain.open 的校验, 插件整体起不来。非字符串 group 也搬进 tags,
// 交给 tagName 校验报错, 不静默丢弃。
// 空分组说明用户没手工组织过: 按市场回填默认标签, 否则升级后所有存量票都落进未分组。
// 旧写路径会 trim, 但手工或外部写入可能带空白; 不 trim 会让一条旧记录直接锁死整个插件。
// tags 已存在时无论形态都原样保留: 让 schema 报错, 而不是用 group 静默覆盖用户标签。
const normalizeWatchlistTags = root => {
  const items = root?.watchlist?.items
  if (!items || typeof items !== 'object' || Array.isArray(items)) return root
  if (!Object.values(items).some(item => item && typeof item === 'object' && 'group' in item)) return root
  const next = Object.fromEntries(Object.entries(items).map(([id, item]) => {
    if (!item || typeof item !== 'object' || !('group' in item)) return [id, item]
    const { group, ...rest } = item
    if ('tags' in rest) return [id, rest]
    const marketTag = MARKET_META[rest.exchange]?.tag
    if (typeof group !== 'string') return [id, { ...rest, tags: [group] }]
    const text = stripTagChars(group).trim()
    return [id, { ...rest, tags: text ? [text] : marketTag ? [marketTag] : [] }]
  }))
  return { ...root, watchlist: { ...root.watchlist, items: next } }
}
// 打开数据域时 schema 会就地归一旧记录; 归一发生在校验层, 应用层拿到的已是新值, 无法再判断
// "文件里是不是还有旧字段/明文"。这里记一个成功归一计数: openState 在打开前后取差, 差值非零即回写,
// 用户不必先做一次无关写操作才把明文从磁盘清掉。
let normalizationCount = 0
export const storedNormalizationCount = () => normalizationCount
// 存量可能用一组账本声明多套限额。只归一原本合法的实例，每项取组内已声明的最小额度。
const normalizeGroupBudgets = root => {
  if (!Array.isArray(root?.providers)) return root
  const replacements = new Map()
  for (const group of Object.values(Object.groupBy(root.providers, p => p?.quotaGroup))) {
    if (group.length < 2 || !group.every(p => providerSchema.safeParse(p).success && (p.budget.billingUnit !== 'symbol' || p.budget.symbolCreditsPerMinute !== null))) continue
    const budgets = group.map(p => p.budget)
    if (budgets.every(b => sameBudget(b, budgets[0]))) continue
    const lowest = (values, key) => values.reduce((min, b) => Math.min(min, b[key] ?? Infinity), Infinity)
    const rpm = lowest(budgets, 'requestsPerMinute'), daily = lowest(budgets, 'dailyRequestLimit')
    const symbolBudgets = budgets.filter(b => b.billingUnit === 'symbol')
    const capabilityLimits = {}
    for (const capability of CAPABILITIES) {
      const cap = Math.min(...budgets.map(b => capabilityCap(b, capability)))
      if (cap < rpm) capabilityLimits[capability] = cap
    }
    replacements.set(group[0].quotaGroup, { requestsPerMinute: Number.isFinite(rpm) ? rpm : null, dailyRequestLimit: Number.isFinite(daily) ? daily : null,
      billingUnit: symbolBudgets.length ? 'symbol' : 'request', symbolCreditsPerMinute: symbolBudgets.length ? lowest(symbolBudgets, 'symbolCreditsPerMinute') : null, capabilityLimits })
  }
  if (!replacements.size) return root
  return { ...root, providers: root.providers.map(p => replacements.has(p?.quotaGroup) ? { ...p, budget: replacements.get(p.quotaGroup) } : p) }
}
const normalizeStoredControl = root => {
  const next = normalizeGroupBudgets(normalizeOperations(normalizeWatchlistTags(normalizeCredentialField(root))))
  if (next !== root) normalizationCount++
  return next
}
export const storedControlSchema = z.preprocess(normalizeStoredControl, controlSchema)
// 存储只有一条记录: 自选与路由。K 线/目录/日历都是可重建的派生数据, 只放内存 ——
// 把它们塞进同一个文件曾把文件撑到 3.3 MB, 每次改自选都要整体重写, 写坏一次全没。
// 旧文件同名同版本, 打开时只取声明过的 control 表, 缓存表被忽略, 下次写入自然缩到十几 KB。
// 请求日志单独一张表: 它只为排障存在, 与用户配置无关, 不该混进控制记录被一起校验和回写。
// version 2 加表, compatibleVersions 让 version 1 的旧文件照常读入
const requestLogEntrySchema = z.object({ at: z.number(), label: z.string(), status: z.string(), ms: z.number(), perMinute: z.number().int().nonnegative().optional(), gapBefore: z.number().nonnegative().optional(), message: z.string().nullable().optional(), probe: z.boolean().optional() })
// 每实例一条: 值是该实例最近的请求, 数组本身有长度上限, 落盘不会无限增长
export const requestLogSchema = z.array(requestLogEntrySchema).max(20)
export const domainSpec = { name: 'stock_assistant', version: 2, compatibleVersions: [1], layout: 'single', tables: { control: { valueSchema: storedControlSchema }, request_log: { valueSchema: requestLogSchema } } }
// 推荐配置由免凭据公开源组成，沪深目录走新浪，其他股票能力以东财为主，虚拟币由币安承接。
export const defaultConfig = () => {
  const budget = (requestsPerMinute, capabilityLimits = {}) => ({ requestsPerMinute, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits })
  const providers = [
    // 分时子额度按浮窗最快档(3 秒一拍)留量: 20 拍/分还要叠加详情页分时, 顶格会把自己限流
    { id: 'em-default', adapterId: 'eastmoney', enabled: true, credentialRef: null, quotaGroup: 'free-quote', budget: budget(60, { kline: 30, trend: 30 }) },
    { id: 'sn-backup', adapterId: 'sina', enabled: true, credentialRef: null, quotaGroup: 'free-list', budget: budget(120, { catalog: 60 }) },
    { id: 'tx-backup', adapterId: 'tencent', enabled: true, credentialRef: null, quotaGroup: 'free-backup', budget: budget(60, { kline: 20 }) },
    { id: 'xq-backup', adapterId: 'xueqiu', enabled: true, credentialRef: null, quotaGroup: 'free-xq', budget: budget(60) },
    // 币安目录一次同步要逐批取交易对信息, 子额度按单次同步的上限留量
    { id: 'bn-spot', adapterId: 'binance', enabled: true, credentialRef: null, quotaGroup: 'free-binance', budget: budget(60, { catalog: 20, kline: 30, trend: 30 }) },
    // LBank 报价按并发单对取, 目录一次全量
    { id: 'lb-spot', adapterId: 'lbank', enabled: true, credentialRef: null, quotaGroup: 'free-lbank', budget: budget(60, { catalog: 20, kline: 30, trend: 30 }) },
  ]
  // 备用源只在探针可验证的组合上声明: 腾讯美股K线需先由搜索建立代码映射, 探针期必然不可用
  const klineBackup = new Set(['XSHG', 'XSHE', 'XHKG'])
  // 分时备源与K线同一组市场: 腾讯供得出沪深港分时, 美股没有分钟线
  const trendBackup = klineBackup
  const sinaCatalogMarkets = new Set(['XSHG', 'XSHE'])
  // 报价备源按市场派: 沪深港走新浪(免cookie、单位已是股), 美股走雪球(时间戳是UTC毫秒, 与东财同口径)
  const quoteBackupOf = market => (market === 'XNAS' || market === 'XNYS' ? 'xq-backup' : ['XSHG', 'XSHE', 'XHKG'].includes(market) ? 'sn-backup' : null)
  // 路由只按能力与市场分派, 不写 instrument: 该市场的股票与场内基金共用同一条路由
  const route = (market, capability, primary, fallback = null) => ({ id: `${market.toLowerCase()}-${capability}`, capability, market, primaryInstanceId: primary, fallbackInstanceIds: fallback ? [fallback] : [], failoverMode: fallback ? 'network' : 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
  const equityMarkets = Object.keys(MARKET_META).filter(market => MARKET_META[market].instrument === 'equity')
  const cryptoMarkets = Object.keys(MARKET_META).filter(market => MARKET_META[market].instrument === 'crypto')
  // 复合市场(汇率与贵金属)只有东财一个免凭据来源: 目录/搜索/报价/K线/分时全部指到同一实例
  const compositeMarkets = Object.keys(MARKET_META).filter(market => MARKET_META[market].composite)
  const routes = [
    ...equityMarkets.flatMap(market => [
      route(market, 'catalog', sinaCatalogMarkets.has(market) ? 'sn-backup' : 'em-default'),
      route(market, 'search', 'em-default'),
      route(market, 'quotes', 'em-default', quoteBackupOf(market)),
      route(market, 'kline', 'em-default', klineBackup.has(market) ? 'tx-backup' : null),
      // 分时主源东财全市场可用, 备源只到腾讯能给出分钟线的沪深港
      route(market, 'trend', 'em-default', trendBackup.has(market) ? 'tx-backup' : null),
      // 板块只有新浪有沪深这一份数据, 因此只有沪深建路由; 港股/美股没有路由,
      // 云图对它们明说"该市场暂无板块数据"而不是画一张空图
      ...(sinaCatalogMarkets.has(market) ? [route(market, 'flow', 'sn-backup')] : []),
    ]),
    // 虚拟币没有远程联想搜索, 搜索走本地目录; 目录/报价/K线/分时按市场配到各自的免凭据源
    ...cryptoMarkets.flatMap(market => ['catalog', 'quotes', 'kline', 'trend'].map(capability => route(market, capability, market === 'BINANCE' ? 'bn-spot' : 'lb-spot'))),
    ...compositeMarkets.flatMap(market => ['catalog', 'search', 'quotes', 'kline', 'trend'].map(capability => route(market, capability, 'em-default'))),
    // 快讯是全局能力, 不绑市场: market/instrument 只作占位(取沪深), 语义上由 capability 决定
    route('XSHG', 'info', 'em-default'),
  ]
  // 快讯路由的 id 与市场级路由命名同构, 但去掉市场前缀 —— 同一个池子里没有"沪市快讯"这种东西
  for (const entry of routes) if (entry.capability === 'info') entry.id = 'info-global'
  return { providers, routes }
}
export const initialControl = () => ({ revision: 0, routingRevision: 0, routeMigration: OTHER_ROUTE_MIGRATION, watchlist: { order: [], items: {} }, preferences: { refreshSeconds: 15, colorMode: 'red-up', floatRefreshSeconds: DEFAULT_FLOAT_REFRESH_SECONDS, toolEnabled: DEFAULT_TOOL_ENABLED, requestLog: DEFAULT_REQUEST_LOG, floatFontScale: DEFAULT_FLOAT_FONT_SCALE, jumpSensitivity: DEFAULT_JUMP_SENSITIVITY }, ...defaultConfig(), operations: [] })
