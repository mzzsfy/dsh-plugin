// 工具面: 两个工具, 按「是否绑定当前用户」划分, 顶层参数各不超过 6 个。
//   stock_profile —— 用户相关: 自选/持仓/显示偏好, 换个人问答案就不同
//   stock_market  —— 用户无关: 搜索/报价/K线/快讯, 任何人问答案都一样
// 部分条件参数走 URL 查询串(与 dsh-tunnel 的 tunnels 工具同构): query 一个参数承载多字段,
// 字段走白名单, 非法键直接报错而不是静默忽略 —— 静默忽略会让调用方以为过滤生效了。
// 工具只做参数归一与错误收口, 数据面一律经 application 的既有方法, 不新开上游路径 ——
// 模型看到的价格与面板看到的价格必须是同一次路由、同一套延迟口径。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MARKET_META, parseSecurityId } from './market-model.mjs'
import { KLINE_LIMIT_MIN, KLINE_LIMIT_MAX, KLINE_LIMIT_DEFAULT, MAX_QUANTITY } from './schemas.mjs'
import { summarizePositions } from './position.mjs'

export const MAX_TOOLS = 2
export const MAX_PARAMS = 6
export const TOOL_NAMES = ['stock_profile', 'stock_market']
// 一次调用能问的证券数上限: 再多就该让调用方自己分批, 否则单条工具结果会把上下文撑爆
const MAX_SECURITIES = 20
// K 线条数直接用查询 schema 的区间: 工具面自称的范围必须与应用层真实拦截一致
const MAX_KLINE_BARS = KLINE_LIMIT_MAX
const MIN_KLINE_BARS = KLINE_LIMIT_MIN
const DEFAULT_KLINE_BARS = KLINE_LIMIT_DEFAULT
const PERIODS = ['trend', '1d', '1w', '1M']
const SEARCH_LIMIT = 8
// 快讯一次最多回多少条: 再多会把上下文撑满, 且新条目几乎总在前几条
const MAX_NEWS = 20
const REFRESH_SECONDS = [15, 30, 60]
const COLOR_MODES = ['red-up', 'green-up']
const OUTPUT = { type: 'object', additionalProperties: true, properties: {} }
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) ?? 'null' }]
const failure = error => ({ error: { code: error?.code || 'INTERNAL', message: error?.message || String(error) } })
const bad = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' })
const unsupported = what => Object.assign(new Error(`${what}能力未接入`), { code: 'UNSUPPORTED' })
const assertSignal = exec => { if (exec?.signal?.aborted) throw Object.assign(new Error('请求已取消'), { code: 'CANCELLED' }) }

// 查询串解析: URLSearchParams 统一吃 & 分隔与百分号编码, 字段名走白名单。
// 白名单是必须的 —— 拼错字段名(peroid / limt)如果静默忽略, 调用方会以为过滤生效
function parseQuery(raw, allowed) {
  const text = String(raw ?? '').trim()
  if (!text) return {}
  const params = new URLSearchParams(text)
  const result = {}
  for (const key of params.keys()) {
    if (!allowed.includes(key)) throw bad(`查询串不支持字段 ${key}, 可用: ${allowed.join('/')}`)
    // 重复字段必须报错: URLSearchParams.get 只取首个, 静默丢掉后一个等于让调用方以为条件生效了
    if (Object.hasOwn(result, key)) throw bad(`查询串字段 ${key} 重复`)
    const value = params.get(key)
    if (value !== null && value !== '') result[key] = value
  }
  return result
}
const intField = (value, { name, min, max, fallback }) => {
  if (value === undefined) return fallback
  if (!/^-?\d+$/.test(value)) throw bad(`${name} 须为整数, 收到 ${value}`)
  const number = Number(value)
  if (number < min || number > max) throw bad(`${name} 须在 ${min}..${max} 之间, 收到 ${number}`)
  return number
}
const enumField = (value, { name, allowed, fallback }) => {
  if (value === undefined) return fallback
  if (!allowed.includes(value)) throw bad(`${name} 须为 ${allowed.join('/')}, 收到 ${value}`)
  return value
}

// 证券身份是这个插件的核心概念。完整 id 直接用(第二段品种标签不参与校验); 纯代码只在"唯一命中一个市场"时才补全 ——
// 各市场的 codePattern 大量重叠(六位数字同时是沪深、四位数字同时是港股与日股、字母同时是美股与伦交所),
// 取首个匹配等于拿错误的市场上游去查, 有时还恰好返回另一只票的价格而无从察觉。
// 同一市场内的股票与场内基金共用代码空间, 所以这里不需要也不可能再按品种分化。
// 歧义必须交回调用方, 让它自己给完整 id 或先 search。
function securityOf(value) {
  const text = String(value ?? '').trim()
  if (!text) throw bad('证券不能为空')
  if (text.includes(':')) {
    const { exchange, code } = parseSecurityId(text)
    return { id: text, exchange, code }
  }
  const markets = Object.keys(MARKET_META).filter(market => MARKET_META[market].codePattern.test(text))
  if (!markets.length) throw bad(`“${text}”不像任何已知市场的代码，请用完整 id（如 XSHG:equity:${text}）或先 search`)
  if (markets.length > 1) {
    const candidates = markets.map(market => `${market}:${MARKET_META[market].instrument}:${text}`)
    throw bad(`“${text}”在多个市场都成立，请改用完整 id：${candidates.join(' / ')}`)
  }
  const [market] = markets
  return { id: `${market}:${MARKET_META[market].instrument}:${text}`, exchange: market, code: text }
}
// 证券入参可以是单串、串数组或省略: 三种写法的归一集中在这一处, 各动作只看到统一的一组证券
function targetOf(args) {
  const raw = args?.securities
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? [raw] : []
  return list.map(value => String(value).trim()).filter(Boolean)
}
const securitiesOf = args => targetOf(args).slice(0, MAX_SECURITIES).map(securityOf)
const singleOf = args => {
  const [only] = securitiesOf(args)
  if (!only) throw bad('需要 securities（单个证券 id）')
  return only
}
const securitiesParam = description => ({ oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description })
// 自选条目的对外形态: 只带模型判断持仓盈亏需要的东西, 不把整个控制记录倒进上下文
const itemView = item => ({ id: item.id, code: item.code, exchange: item.exchange, name: item.alias || item.officialName, alias: item.alias || null, pinned: item.pinned, tags: item.tags, quantity: item.quantity ?? null, cost: (item.marks || []).filter(mark => mark.kind === 'cost').map(mark => mark.price) })
const splitTags = text => String(text ?? '').trim() ? String(text).split(/[,，]/).map(tag => tag.trim()).filter(Boolean) : []

// 工具定义工厂: 动作表 → 一个 defineTool 结果; parameters 由动作表取并集, 同名字段合并枚举
function buildTool(name, description, actions, ports) {
  const names = Object.keys(actions)
  const parameters = names.reduce((acc, action) => {
    for (const [key, spec] of Object.entries(actions[action].params)) {
      if (!acc[key]) { acc[key] = { ...spec }; continue }
      if (spec.enum) acc[key].enum = [...new Set([...(acc[key].enum ?? []), ...spec.enum])]
    }
    return acc
  }, { action: { type: 'string', required: true, enum: names, description: '操作' } })
  return defineTool({
    name,
    // 默认折叠: 工具说明与参数列不常驻上下文, 需要时调 help
    deferLoading: true,
    description: [description, '不确定参数怎么填时先调 action=help。'].join('\n'),
    parameters,
    output: { schema: OUTPUT, render },
    async execute(args, exec) {
      const action = args?.action
      const entry = actions[action]
      if (!entry) return { action: action ?? null, ...failure(Object.assign(new Error(`action 只能是 ${names.join('/')}`), { code: 'INVALID_ACTION' })) }
      try {
        assertSignal(exec)
        const result = await entry.run(args, exec?.signal, ports)
        assertSignal(exec)
        return { action, ...result }
      } catch (error) { return { action, ...failure(error) } }
    },
  })
}
const helpAction = actions => ({
  description: '列出本工具动作的说明与参数列。',
  params: {},
  async run() {
    return { actions: Object.entries(actions).filter(([action]) => action !== 'help').map(([action, entry]) => ({ action, description: entry.description, parameters: Object.keys(entry.params) })) }
  },
})

export function createMarketTools(ports) {
  const tools = []
  // ── 工具一: 用户相关(自选/持仓/显示偏好, 有状态) ──
  if (ports.watchlist) {
    const watchlist = ports.watchlist
    const actions = {
      help: helpAction(null),
      list: {
        description: '查看自选列表(含别名/标签/持仓数量/成本价)。',
        params: {},
        async run() { const w = await watchlist.read(); return { items: w.order.map(id => itemView(w.items[id])).filter(Boolean) } },
      },
      // 自选的现价与涨跌: 问题绑定用户(看的是"我的"自选), 所以留在用户相关这一侧。
      // 不叫 quotes —— 行情侧已有 quotes(任意证券), 同名会让模型选错工具
      watch_quotes: {
        description: '我的自选的现价与涨跌, 用于判断持仓盈亏。securities 省略则查整个自选。',
        params: { securities: securitiesParam('省略则查整个自选') },
        async run(args) {
          if (!ports.quotes) throw unsupported('报价')
          const w = await watchlist.read()
          const securities = securitiesOf(args)
          const ids = securities.length ? securities.map(security => security.id) : w.order
          if (!ids.length) return { items: [] }
          const result = securities.length ? await ports.quotes(securities, undefined) : await watchlist.refresh(ids, undefined)
          const quoteOf = new Map((result?.quotes ?? []).map(quote => [quote.securityId, quote]))
          return { items: ids.map(id => w.items[id]).filter(Boolean).map(entry => ({ ...itemView(entry), quote: quoteOf.get(entry.id) ?? null })) }
        },
      },
      // 账户层盈亏: 直接把聚合结果交给模型, 而不是让它拿 list 的原始字段自己算 ——
      // 自己算的口径一定和面板不一致, 用户只会相信其中一个
      positions: {
        description: '按币种汇总持仓成本、市值与浮盈。缺现价或缺数量的条目单独计数, 不混进盈亏。',
        params: {},
        async run() {
          if (!ports.quotes) throw unsupported('报价')
          const w = await watchlist.read()
          // 只给有数量的条目取价: 没录数量的不构成持仓, 不必浪费一次报价
          const quoted = w.order.filter(id => Number.isFinite(w.items[id]?.quantity) && w.items[id].quantity > 0)
          const result = quoted.length ? await watchlist.refresh(quoted, undefined) : { quotes: [] }
          const quoteOf = new Map((result?.quotes ?? []).map(quote => [quote.securityId, quote]))
          // 整份自选都交给聚合: 没有数量的条目由它计入 noQuantity, 否则用户看不出"还有几只没算进来"
          const rows = w.order.map(id => {
            const item = w.items[id]
            return { id, currency: MARKET_META[item.exchange]?.currency, quantity: item.quantity, marks: item.marks, last: quoteOf.get(id)?.last ?? null }
          })
          return summarizePositions(rows)
        },
      },
      add: {
        description: `把证券加入自选; 只在用户明确要求时调用, 一次最多 ${MAX_SECURITIES} 只。`,
        params: { securities: securitiesParam('证券 id 或代码') },
        async run(args) {
          const listed = securitiesOf(args)
          if (!listed.length) throw bad('add 需要 securities（证券 id 或代码）')
          for (const security of listed) await watchlist.add(security.id)
          return { added: listed.map(security => security.id), count: (await watchlist.read()).order.length }
        },
      },
      remove: {
        description: '从自选移除一只证券。',
        params: { securities: securitiesParam('要移除的证券 id') },
        async run(args) { const target = singleOf(args); await watchlist.remove(target.id); return { removed: target.id } },
      },
      // 持仓数量与成本价都是"这只股票的一个数值属性": 共用一个数值位, 由 action 决定含义
      quantity: {
        description: '设置持仓数量; 传 0 清除。',
        params: { securities: securitiesParam('证券 id'), quantity: { type: 'integer', description: '持股数, 0 清除' } },
        async run(args) {
          const target = singleOf(args)
          const raw = args.quantity
          // 清除必须是显式的 0: 不带值、负数、小数都是误输入, 静默当清除会让持仓凭空消失。
          // 宿主 schema 会把非整数挡在 execute 之前, 这里的 0 判定是可读的兜底
          if (!Number.isInteger(raw) || raw < 0 || raw > MAX_QUANTITY) throw bad(`持仓数量须为 0..${MAX_QUANTITY} 的整数（0 表示清除），收到 ${raw ?? '空'}`)
          const quantity = raw > 0 ? raw : null
          await watchlist.setQuantity(target.id, quantity)
          return { id: target.id, quantity }
        },
      },
      // 成本价走 alias 的文本位而非 quantity 的整数位: 港股成本常带三位小数,
      // 整数位会把 15.5 直接拒在宿主参数校验层, 用户根本没机会录入
      cost: {
        description: '设置成本价(用于持仓盈亏), 支持小数如 "15.5"; 传 "0" 或空串清除。',
        params: { securities: securitiesParam('证券 id'), alias: { type: 'string', description: '成本价, 可用小数' } },
        async run(args) {
          const target = singleOf(args)
          const text = String(args.alias ?? '').trim()
          // 空串="没填", 但填了却解析不出数字是误输入, 不能静默当成清除
          if (!text) { await watchlist.setMarks(target.id, []); return { id: target.id, cost: [] } }
          if (!/^\d+(?:\.\d+)?$/.test(text)) throw bad(`成本价须为非负数字，收到 “${text}”`)
          const price = Number(text)
          const marks = price > 0 ? [{ id: 'cost', kind: 'cost', price }] : []
          await watchlist.setMarks(target.id, marks)
          return { id: target.id, cost: marks.map(mark => mark.price) }
        },
      },
      alias: {
        description: '设置自选别名; 传空串清除。',
        params: { securities: securitiesParam('证券 id'), alias: { type: 'string', description: '别名' } },
        async run(args) { const target = singleOf(args); const alias = String(args.alias ?? '').trim(); await watchlist.setAlias(target.id, alias); return { id: target.id, alias } },
      },
      pin: {
        description: '置顶一只自选; pinned=0 为取消置顶。',
        params: {
          securities: securitiesParam('证券 id'),
          // 别的动作的参数位都不带 query, 这里独占: 开关走查询串, 与 market 侧的条件查询同一套解析
          query: { type: 'string', description: 'pinned=0 取消置顶, 省略或 pinned=1 即置顶' },
        },
        async run(args) {
          const target = singleOf(args)
          const pinned = enumField(parseQuery(args.query, ['pinned']).pinned, { name: 'pinned', allowed: ['0', '1'], fallback: '1' }) === '1'
          await watchlist.setPinned(target.id, pinned)
          return { id: target.id, pinned }
        },
      },
      tags: {
        description: '整组替换一只自选的标签; alias 传逗号分隔的标签名, 空串清除。',
        params: { securities: securitiesParam('证券 id'), alias: { type: 'string', description: '逗号分隔标签' } },
        async run(args) { const target = singleOf(args); const tags = splitTags(args.alias); await watchlist.setTags(target.id, tags); return { id: target.id, tags } },
      },
      export: {
        description: '导出自选与持仓为 JSON(不含凭据与来源配置), 交给用户保存。',
        params: {},
        async run() { return { file: await watchlist.exportPortfolio() } },
      },
      import: {
        description: '导入自选: 把导出文件的 JSON 全文放进 content, 合并进当前自选。',
        params: { content: { type: 'string', description: '导出文件 JSON 全文' } },
        async run(args) {
          const text = String(args.content ?? '').trim()
          if (!text) throw bad('import 需要 content（导出文件 JSON 全文）')
          let file
          try { file = JSON.parse(text) } catch { throw bad('import 的 content 不是合法 JSON') }
          return await watchlist.importPortfolio(file)
        },
      },
      preferences: {
        description: `查看或修改显示偏好; query 走查询串, 支持 refreshSeconds(${REFRESH_SECONDS.join('/')}) 与 colorMode(${COLOR_MODES.join('/')}), 都省略即读取。`,
        params: { query: { type: 'string', description: '如 refreshSeconds=30&colorMode=green-up' } },
        async run(args) {
          const fields = parseQuery(args.query, ['refreshSeconds', 'colorMode'])
          // 档位是离散集合而不是连续区间: 直接按枚举判定, 不要先当整数再过一遍 includes
          const patch = {}
          if (fields.refreshSeconds !== undefined) patch.refreshSeconds = Number(enumField(fields.refreshSeconds, { name: 'refreshSeconds', allowed: REFRESH_SECONDS.map(String), fallback: String(REFRESH_SECONDS[0]) }))
          if (fields.colorMode !== undefined) patch.colorMode = enumField(fields.colorMode, { name: 'colorMode', allowed: COLOR_MODES, fallback: COLOR_MODES[0] })
          if (Object.keys(patch).length) await watchlist.setPreferences(patch)
          return { preferences: await watchlist.readPreferences() }
        },
      },
    }
    actions.help.run = helpAction(actions).run
    tools.push(buildTool('stock_profile', [
      `当前用户的股票档案, 按 action 分发: ${Object.keys(actions).join('/')}。`,
      '这里的东西都绑定用户本人(自选/持仓/显示偏好), 换个人问答案就不同。写操作只在用户明确要求时调用。',
    ].join('\n'), actions, ports))
  }
  // ── 工具二: 用户无关(纯公开行情面) ──
  const marketActions = {
    help: helpAction(null),
    search: {
      description: `按名称、代码或拼音首字母查证券, 返回候选(含完整 id); 最多 ${SEARCH_LIMIT} 条。`,
      params: { query: { type: 'string', description: '关键词: 名称/代码/拼音首字母' } },
      async run(args) {
        if (!ports.search) throw unsupported('搜索')
        const query = String(args.query ?? '').trim()
        if (!query) throw bad('search 需要 query（名称/代码/拼音首字母）')
        return { query, items: ((await ports.search(query)) ?? []).slice(0, SEARCH_LIMIT) }
      },
    },
    quotes: {
      description: `查现价。securities 为完整 id(如 XSHG:equity:600519) 或纯代码, 一次最多 ${MAX_SECURITIES} 只。`,
      params: { securities: securitiesParam('证券, 单串或数组') },
      async run(args, signal) {
        if (!ports.quotes) throw unsupported('报价')
        const securities = securitiesOf(args)
        if (!securities.length) throw bad('quotes 需要 securities（证券 id 或代码）')
        const result = await ports.quotes(securities, signal)
        return { requested: securities.map(security => security.id), quotes: result?.quotes ?? [] }
      },
    },
    // 行情的时间窗与粒度天然是多字段的: 统一走查询串, 不占 duration/period/limit 三个参数位
    kline: {
      description: '查 K 线与分时。securities 必填; query 走查询串, 支持 period(trend/1d/1w/1M, 默认 1d) 与 limit(条数, 默认 60 上限 300)。',
      params: {
        securities: securitiesParam('证券, 只取第一只'),
        query: { type: 'string', description: '如 period=1w&limit=120' },
      },
      async run(args, signal) {
        if (!ports.kline) throw unsupported('K线')
        const target = singleOf(args)
        const fields = parseQuery(args.query, ['period', 'limit'])
        const period = enumField(fields.period, { name: 'period', allowed: PERIODS, fallback: '1d' })
        const limit = intField(fields.limit, { name: 'limit', min: MIN_KLINE_BARS, max: MAX_KLINE_BARS, fallback: DEFAULT_KLINE_BARS })
        const result = await ports.kline({ securityId: target.id, period, limit }, signal)
        return { securityId: target.id, market: target.exchange, period, limit, source: result?.source ?? null, candles: result?.candles ?? [] }
      },
    },
    news: {
      description: `7×24 财经快讯, 与具体证券无关, 最多 ${MAX_NEWS} 条。query 支持 since(Unix 秒, 只需新条目时传上次最新一条的时间) 与 limit(条数上限)。`,
      params: { query: { type: 'string', description: '如 since=1700000000&limit=10' } },
      async run(args, signal) {
        if (!ports.news) throw unsupported('快讯')
        const fields = parseQuery(args.query, ['since', 'limit'])
        const since = intField(fields.since, { name: 'since', min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null })
        const limit = intField(fields.limit, { name: 'limit', min: 1, max: MAX_NEWS, fallback: MAX_NEWS })
        const result = await ports.news({ since }, signal)
        return { source: result?.source ?? null, since, items: (result?.items ?? []).slice(0, limit) }
      },
    },
  }
  marketActions.help.run = helpAction(marketActions).run
  if (ports.quotes || ports.kline || ports.search || ports.news) {
    tools.push(buildTool('stock_market', [
      `公开行情查询, 按 action 分发: ${Object.keys(marketActions).join('/')}。`,
      '这里的结果与用户无关(谁问都一样)。条件类参数放在 query, 用 URL 查询串写法, 例如 period=1w&limit=120。',
      `市场: ${Object.keys(MARKET_META).join('/')}。纯代码自动按代码格式定市场, 定不下来时请改用完整 id。`,
      '数据来自用户已配置的来源; 未配置时返回 { error: { code: "NO_ROUTE" } }, 应提示用户去股票面板设置里配来源, 不要重试。',
    ].join('\n'), marketActions, ports))
  }
  return tools
}