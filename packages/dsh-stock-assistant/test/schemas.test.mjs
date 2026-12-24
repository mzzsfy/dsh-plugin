import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfiguration, initialControl, marketSchema, klineQuerySchema, capability, preferencesSchema, storedControlSchema, refreshSecuritiesSchema, DEFAULT_FLOAT_REFRESH_SECONDS } from '../src/schemas.mjs'
import { provider, route } from './helpers.mjs'
test('配置拒绝重复能力路由与不同变量外的密钥字段', () => {
  assert.throws(() => parseConfiguration({ providers: [provider()], routes: [route(), { ...route(), id: 'other' }] }))
  assert.throws(() => parseConfiguration({ providers: [{ ...provider(), token: 'secret' }], routes: [] }))
  assert.equal(parseConfiguration({ providers: [provider()], routes: [route()] }).routes.length, 1)
})
// D1: Given全新安装 When取初始控制状态 Then免凭据源全开、全部市场能力路由齐备,配置自身合法
test('初始控制状态内置免凭据默认实例与全市场能力路由', () => {
  const control = initialControl()
  const EQUITY = ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS', 'XJPX', 'XKRX', 'XLON']
  assert.equal(control.providers.length, 6, '四个股票免凭据源 + 币安 + LBank')
  assert.deepEqual(control.providers.map(p => p.adapterId).sort(), ['binance', 'eastmoney', 'lbank', 'sina', 'tencent', 'xueqiu'])
  for (const p of control.providers) { assert.equal(p.credentialRef, null, '默认实例不需要凭据'); assert.ok(p.budget.requestsPerMinute > 0) }
  // 板块只有新浪有沪深这一份数据: 两条市场路由, 其他市场没有板源因而不建路由
  assert.equal(control.routes.length, EQUITY.length * 5 + 8 + 1 + 2 + 5, '股票五能力 + 两个虚拟币市场各四能力 + 一条全局快讯 + 沪深各一条板块 + 其他市场五能力')
  const flowRoutes = control.routes.filter(route => route.capability === 'flow')
  assert.deepEqual(flowRoutes.map(r => r.market).sort(), ['XSHE', 'XSHG'], '板块只覆盖沪深')
  assert.deepEqual(flowRoutes.map(r => r.primaryInstanceId), ['sn-backup', 'sn-backup'])
  // 快讯是全局能力: 不绑市场, 一个实例一条, 主源是东财
  const infoRoutes = control.routes.filter(route => route.capability === 'info')
  assert.equal(infoRoutes.length, 1, '快讯只有一条全局路由')
  assert.equal(control.providers.find(p => p.id === infoRoutes[0].primaryInstanceId)?.adapterId, 'eastmoney')
  assert.equal(infoRoutes[0].failoverMode, 'off')
  for (const m of EQUITY) for (const capability of ['search', 'quotes', 'kline', 'trend', 'catalog']) {
    const r = control.routes.find(route => route.market === m && route.capability === capability)
    assert.ok(r, `${m} 缺 ${capability} 路由`)
    // 路由只按能力与市场分派: 同市场的股票与场内 ETF 共用一条, 不写品种
    assert.equal(r.instrument, undefined)
    const expected = capability === 'catalog' && (m === 'XSHG' || m === 'XSHE') ? 'sina' : 'eastmoney'
    assert.equal(control.providers.find(p => p.id === r.primaryInstanceId)?.adapterId, expected, `${m}/${capability} 主源`)
  }
  // 虚拟币市场没有搜索与日历, 其余能力各配到自己的免凭据源
  const cryptoSourceOf = { BINANCE: 'binance', LBANK: 'lbank' }
  for (const [market, adapterId] of Object.entries(cryptoSourceOf)) for (const capability of ['catalog', 'quotes', 'kline', 'trend']) {
    const r = control.routes.find(route => route.market === market && route.capability === capability)
    assert.ok(r, `${market} 缺 ${capability} 路由`)
    assert.equal(r.instrument, undefined)
    assert.equal(control.providers.find(p => p.id === r.primaryInstanceId)?.adapterId, adapterId, `${market}/${capability} 主源`)
  }
  assert.ok(!control.routes.some(route => ['BINANCE', 'LBANK'].includes(route.market) && (route.capability === 'search' || route.capability === 'calendar')))
  // 备用源只允许出现在报价与K线类能力,且只在备用源探针可验证的市场
  const BACKUP_MARKETS = ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS']
  const fallbacks = control.routes.filter(route => route.fallbackInstanceIds.length)
  const quoteBackups = fallbacks.filter(route => route.capability === 'quotes')
  const klineBackups = fallbacks.filter(route => route.capability === 'kline')
  assert.equal(quoteBackups.length, BACKUP_MARKETS.length, '报价备源覆盖沪深港美')
  assert.equal(klineBackups.length, 3, 'K线备源只覆盖沪深港(腾讯美股需先建立代码映射)')
  assert.ok(fallbacks.every(route => ['quotes', 'kline', 'trend'].includes(route.capability)), '目录与搜索不得配置备用源')
  assert.ok(fallbacks.every(route => route.failoverMode === 'network'))
  // 分时备源只到腾讯能给出分钟线的沪深港: 美股没有分钟线, 配了也只会打给恒拒绝的源
  const trendBackups = fallbacks.filter(route => route.capability === 'trend')
  assert.equal(trendBackups.length, 3, '分时备源只覆盖沪深港')
  assert.ok(trendBackups.every(route => route.fallbackInstanceIds[0] === 'tx-backup'), '分时备源为腾讯')
  assert.ok(trendBackups.every(route => ['XSHG', 'XSHE', 'XHKG'].includes(route.market)))
  const backupOf = m => control.providers.find(p => p.adapterId === (m === 'XNAS' || m === 'XNYS' ? 'xueqiu' : 'sina')).id
  assert.ok(quoteBackups.every(route => route.fallbackInstanceIds[0] === backupOf(route.market)), '沪深港备新浪、美股备雪球')
  assert.ok(quoteBackups.every(route => BACKUP_MARKETS.includes(route.market)))

  // 推荐配置(应用推荐配置写入的矩阵)必须带上其他市场, 且五项能力都指向声明了 OTHER 的东财
  const otherRoutes = control.routes.filter(route => route.market === 'OTHER')
  assert.deepEqual(otherRoutes.map(route => route.capability).sort(), ['catalog', 'kline', 'quotes', 'search', 'trend'], '其他市场五能力齐备')
  for (const route of otherRoutes) {
    assert.equal(control.providers.find(p => p.id === route.primaryInstanceId)?.adapterId, 'eastmoney', `OTHER/${route.capability} 主源为东财`)
    assert.equal(route.instrument, undefined, '路由按市场分派, 不写品种')
  }
  assert.ok(klineBackups.every(route => route.fallbackInstanceIds[0] === 'tx-backup'), 'K线备源为腾讯')
  assert.ok(klineBackups.every(route => ['XSHG', 'XSHE', 'XHKG'].includes(route.market)))
  assert.doesNotThrow(() => parseConfiguration({ providers: control.providers, routes: control.routes }))
})

// ---- Step 1.1: kline 能力 + 八市场枚举 + 备源守卫放宽 + endpoints + klineQuerySchema ----

test('capability 枚举含 kline 且 klineQuerySchema 校验与默认值', () => {
  assert.ok(capability.options.includes('kline'))
  const ok = klineQuerySchema.parse({ securityId: 'XSHG:equity:600519', period: '1d' })
  assert.equal(ok.limit, 250)
  assert.equal(klineQuerySchema.parse({ securityId: 'XHKG:equity:00700', period: 'trend', limit: 20 }).limit, 20)
  for (const bad of [{ securityId: 'XSHG:equity:600519', period: '5m' }, { securityId: 'XSHG:equity:600519', period: '1d', limit: 19 }, { securityId: 'XSHG:equity:600519', period: '1d', limit: 1001 }, { period: '1d' }]) {
    assert.throws(() => klineQuerySchema.parse(bad))
  }
})

test('marketSchema 全市场且 routeSchema 引用同源', () => {
  const markets = ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS', 'XJPX', 'XKRX', 'XLON', 'BINANCE', 'LBANK', 'OTHER']
  assert.deepEqual(marketSchema.options, markets)
  for (const m of markets) assert.doesNotThrow(() => parseConfiguration({ providers: [provider()], routes: [{ ...route('ts-one', m, 'quotes'), primaryInstanceId: 'ts-one' }] }))
  assert.throws(() => parseConfiguration({ providers: [provider()], routes: [route('ts-one', 'XAMEX', 'quotes')] }))
  // 路由不按品种分叉: 快照里残留任意品种标签都能读入, 同一市场也不能出现第二条同能力路由
  assert.doesNotThrow(() => parseConfiguration({ providers: [provider()], routes: [{ ...route('ts-one', 'XSHG', 'quotes'), instrument: 'crypto' }] }))
  assert.throws(() => parseConfiguration({ providers: [provider()], routes: [route('ts-one', 'XSHG', 'quotes'), { ...route('ts-one', 'XSHG', 'quotes'), id: 'xshg-quotes-2' }] }), e => e.code === 'DUPLICATE_ROUTE')
})

test('kline 路由允许备源而 catalog 仍拒绝', () => {
  const base = { providers: [provider(), provider('ts-two', 'tushare')], routes: [] }
  const klineRoute = { ...route('ts-one', 'XHKG', 'kline'), id: 'xhkg-kline', fallbackInstanceIds: ['ts-two'], failoverMode: 'network' }
  assert.doesNotThrow(() => parseConfiguration({ ...base, routes: [klineRoute] }))
  const catalogRoute = { ...route('ts-one', 'XSHG', 'catalog'), id: 'xshg-catalog', fallbackInstanceIds: ['ts-two'], failoverMode: 'network' }
  assert.throws(() => parseConfiguration({ ...base, routes: [catalogRoute] }))
})

test('endpoints 覆盖块校验合法 URL 且可省略', () => {
  const withEndpoints = { ...provider(), endpoints: { kline: 'https://example.com/kline?symbol={symbol}&period={period}&limit={limit}' } }
  assert.doesNotThrow(() => parseConfiguration({ providers: [withEndpoints], routes: [] }))
  const bad = { ...provider(), endpoints: { kline: 'not-a-url' } }
  assert.throws(() => parseConfiguration({ providers: [bad], routes: [] }))
  assert.throws(() => parseConfiguration({ providers: [{ ...provider(), endpoints: { kline: 42 } }], routes: [] }))
})

test('proxy 仅接受 http(s) URL 且拒绝 userinfo(账号密码走 proxyCredentialRef)', () => {
  assert.doesNotThrow(() => parseConfiguration({ providers: [provider()], routes: [] }))
  assert.doesNotThrow(() => parseConfiguration({ providers: [{ ...provider(), proxy: 'http://127.0.0.1:7890' }], routes: [] }))
  assert.doesNotThrow(() => parseConfiguration({ providers: [{ ...provider(), proxy: 'https://proxy.corp:8443', proxyCredentialRef: 'DSH_STOCK_PROXY' }], routes: [] }))
  // userinfo 会把账号密码带进快照与持久化, 必须在 schema 层拒绝
  assert.throws(() => parseConfiguration({ providers: [{ ...provider(), proxy: 'https://user:pass@proxy.corp:8443' }], routes: [] }))
  assert.throws(() => parseConfiguration({ providers: [{ ...provider(), proxy: 'socks5://127.0.0.1:1080' }], routes: [] }))
  assert.throws(() => parseConfiguration({ providers: [{ ...provider(), proxy: 'not-a-url' }], routes: [] }))
})

// K2: 反代端点与代理同规 —— 端点 URL 里的 userinfo 同样会进快照/持久化, 复用同一条 no-userinfo refine
test('K2 endpoints 拒绝 userinfo, 与代理 URL 同一条守卫', () => {
  const endpoint = value => ({ ...provider(), endpoints: { kline: value } })
  assert.doesNotThrow(() => parseConfiguration({ providers: [endpoint('https://mirror.example.com/kline')], routes: [] }))
  assert.throws(() => parseConfiguration({ providers: [endpoint('https://user:pass@mirror.example.com/kline')], routes: [] }), /端点 URL 不能包含账号密码/)
  assert.throws(() => parseConfiguration({ providers: [endpoint('https://user@mirror.example.com/kline')], routes: [] }), /端点 URL 不能包含账号密码/)
  assert.throws(() => parseConfiguration({ providers: [endpoint('ftp://mirror.example.com/kline')], routes: [] }))
})

// K8: zod 细节不能只落成一句"字段或格式无效", 用户需要知道哪个字段错在哪
test('K8 parseConfiguration 错误透出首个问题路径与全部 issue', () => {
  const bad = { providers: [{ ...provider(), budget: { ...provider().budget, requestsPerMinute: -1 } }], routes: [] }
  try {
    parseConfiguration(bad)
    assert.fail('应拒绝非法预算')
  } catch (error) {
    assert.equal(error.code, 'INVALID_CONFIGURATION')
    assert.match(error.message, /providers\.0\.budget\.requestsPerMinute/, 'message 带字段路径')
    assert.ok(Array.isArray(error.details) && error.details.length >= 1, 'details 带全部 issue')
    assert.equal(error.details[0].path, 'providers.0.budget.requestsPerMinute')
  }
})

// 只有控制记录与请求日志进存储: 前者是用户配置, 后者要跨重启存活供排障; 派生数据全放内存
test('存储声明控制表与请求日志表, 派生数据不进存储', async () => {
  const { domainSpec } = await import('../src/schemas.mjs')
  assert.equal(domainSpec.layout, 'single')
  assert.deepEqual(Object.keys(domainSpec.tables), ['control', 'request_log'])
  // 加表必须升版本并声明兼容旧版, 否则存量文件会被判为版本不符而打不开
  assert.equal(domainSpec.version, 2)
  assert.deepEqual(domainSpec.compatibleVersions, [1])
  assert.equal(domainSpec.invalidRecords, undefined, 'single 布局没有坏记录跳过能力, 别写无效声明')
})

// 悬浮盯盘刷新间隔是独立偏好: 只接受 3~30 秒档位, 旧记录缺字段时补默认
test('悬浮盯盘刷新间隔只接受 3~30 秒档位', () => {
  const base = { refreshSeconds: 15, colorMode: 'red-up' }
  for (const n of [3, 5, 10, 15, 30]) assert.equal(preferencesSchema.safeParse({ ...base, floatRefreshSeconds: n }).success, true, `${n} 秒可用`)
  for (const n of [0, 1, 7, 60, 120, 3.5]) assert.equal(preferencesSchema.safeParse({ ...base, floatRefreshSeconds: n }).success, false, `${n} 秒应拒绝`)
  assert.equal(preferencesSchema.parse(base).floatRefreshSeconds, DEFAULT_FLOAT_REFRESH_SECONDS, '旧记录缺字段时补默认')
  assert.equal(initialControl().preferences.floatRefreshSeconds, DEFAULT_FLOAT_REFRESH_SECONDS, '初始控制带默认值')
})

// 旧控制记录没有这个字段: 读入即补默认, 不需要迁移版本
test('旧控制记录缺悬浮档位时读入补默认', () => {
  const legacy = initialControl()
  delete legacy.preferences.floatRefreshSeconds
  assert.equal(storedControlSchema.parse(legacy).preferences.floatRefreshSeconds, DEFAULT_FLOAT_REFRESH_SECONDS)
  const kept = { ...legacy, preferences: { ...legacy.preferences, floatRefreshSeconds: 5 } }
  assert.equal(storedControlSchema.parse(kept).preferences.floatRefreshSeconds, 5, '已有值不被默认盖掉')
})

// 手动刷新的对象形态必须走与字符串形态同一条代码校验: 否则 makeSecurity 抛普通 Error, 路由层折叠成 500
test('刷新证券的对象形态拒绝与市场不符的代码', () => {
  assert.equal(refreshSecuritiesSchema.safeParse([{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }]).success, true)
  assert.equal(refreshSecuritiesSchema.safeParse([{ id: 'XSHG:equity:abc', exchange: 'XSHG', code: 'abc' }]).success, false, '沪深代码只能是数字')
  assert.equal(refreshSecuritiesSchema.safeParse([{ id: 'XNAS:equity:aapl', exchange: 'XNAS', code: 'aapl' }]).success, false, '美股代码大写')
  assert.equal(refreshSecuritiesSchema.safeParse([{ id: 'XSHG:equity:600519', exchange: 'XNAS', code: '600519' }]).success, false, '身份与市场不一致')
})

// 悬浮窗字号要能调: 默认值不能动, 否则老用户升级后字号突变
test('悬浮窗字号有偏好字段, 默认沿用现状', async () => {
  const { preferencesSchema, DEFAULT_FLOAT_FONT_SCALE, FLOAT_FONT_SCALES } = await import('../src/schemas.mjs')
  assert.ok(FLOAT_FONT_SCALES.includes(DEFAULT_FLOAT_FONT_SCALE), '默认值在可选档位里')
  assert.equal(DEFAULT_FLOAT_FONT_SCALE, 1, '默认就是 1 倍, 升级不改变观感')
  // 缺字段时归一成默认值, 存量配置读得进来
  const parsed = preferencesSchema.parse({ refreshSeconds: 15, colorMode: 'red-up' })
  assert.equal(parsed.floatFontScale, DEFAULT_FLOAT_FONT_SCALE)
  // 非法档位必须拒, 不能写进配置后渲染成更大或更小
  assert.throws(() => preferencesSchema.parse({ refreshSeconds: 15, colorMode: 'red-up', floatFontScale: 7 }))
})

// 异动提醒灵敏度: 存进控制记录才能跨设备同步, 缺字段的老配置要能原样读进来
test('异动提醒灵敏度有偏好字段, 默认基准档', async () => {
  const { preferencesSchema, DEFAULT_JUMP_SENSITIVITY, JUMP_SENSITIVITY_MIN, JUMP_SENSITIVITY_MAX } = await import('../src/schemas.mjs')
  assert.ok(DEFAULT_JUMP_SENSITIVITY >= JUMP_SENSITIVITY_MIN && DEFAULT_JUMP_SENSITIVITY <= JUMP_SENSITIVITY_MAX, '默认值在刻度内')
  // 默认落在刻度中点: 0 端最保守、1 端最灵敏, 中点对应基准实测的调参, 升级不改变提醒频率
  assert.deepEqual([DEFAULT_JUMP_SENSITIVITY, JUMP_SENSITIVITY_MIN, JUMP_SENSITIVITY_MAX], [0.5, 0.1, 1])
  assert.equal(preferencesSchema.parse({ refreshSeconds: 15, colorMode: 'red-up' }).jumpSensitivity, DEFAULT_JUMP_SENSITIVITY, '缺字段归一成默认')
  for (const value of [0.1, 0.3, 0.5, 0.7, 1]) assert.equal(preferencesSchema.parse({ refreshSeconds: 15, colorMode: 'red-up', jumpSensitivity: value }).jumpSensitivity, value)
  // 半步、越界与非数字都要拒: 存进来的必须是滑块真能停住的档位
  for (const value of [0, -0.1, 1.2, 0.35, Number.NaN]) assert.throws(() => preferencesSchema.parse({ refreshSeconds: 15, colorMode: 'red-up', jumpSensitivity: value }), `${value} 必须拒`)
})
