// 底部信息栏 append 条目纯函数层测试:官方 pill 数据后追加增强项 + usp 双开关状态
// Given/When/Then 场景内嵌于用例描述
// client.js 为经典 script bundle(禁 import/export),整文件 IIFE 书挡;经 client-eval 剥壳后整源求值,按顶层声明名收集
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

const {
  STATS_LINE_SETTINGS_NAMESPACE,
  MESSAGES_EN,
  MESSAGES_ZH,
  billedInputTokens,
  cacheHitPercentPrecise,
  formatTokensCompact,
  formatDuration,
  formatTokensPerSecond,
  buildSessionCostItem,
  createStatsLineState,
  createTranslator,
  recentGroupOnOf,
  recentGroupPatchOf,
} = core

const USAGE = { uncachedInputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 0, outputTokens: 500 }
// 展示项与输入区读数默认全开;替换官方读数与最近请求详情属额外注入,缺键按关
const DEFAULT_EXPECT = { cachePrecision: true, tokenDetail: true, costDisplay: true, recentSpeed: true, replaceSpeed: false, requestDetails: false, dock: true }
const PREFS_OFF = { cachePrecision: false, tokenDetail: false, costDisplay: false }
const PREFS_COST_ON = { cachePrecision: false, tokenDetail: false, costDisplay: true }
const zhT = createTranslator(MESSAGES_ZH)
const enT = createTranslator(MESSAGES_EN)

// 费用组装配输入:精确规则在前、全通配规则兜底,通配仅全天时段(00:00~23:59 双闭)生效
const COST_RULES = [
  { model: 'p/m', currency: '¥', price: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 }, conditions: [] },
  {
    model: '*/*', currency: '', price: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
    conditions: [{ kind: 'dailyWindow', from: '00:00', to: '23:59' }],
  },
]
const COST_USAGE = { uncachedInputTokens: 500000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
const COST_NOW = new Date(2026, 2, 15, 10, 0)

// 宿主 settings 投影桩:value 为 configForms.get(namespace).getSnapshot().value 形态
function fakeForm(initial, { accept = true } = {}) {
  let value = initial === undefined ? undefined : { statsLine: { ...DEFAULT_EXPECT, ...initial } }
  const listeners = new Set()
  const calls = []
  return {
    getSnapshot: () => ({ status: 'ready', value }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate: async (ops) => {
      calls.push(structuredClone(ops))
      if (!accept) return false
      for (const op of ops) value = { ...value, statsLine: { ...value?.statsLine, [op.path[1]]: op.value } }
      for (const listener of listeners) listener()
      return true
    },
    calls,
    setValue(next, { notify = true } = {}) {
      value = next === undefined ? undefined : { statsLine: { ...next } }
      if (notify) for (const listener of listeners) listener()
    },
  }
}

test('stats 词典关键值逐字节,en 族逐字节', () => {
  assert.equal(STATS_LINE_SETTINGS_NAMESPACE, 'usage-dash')
  assert.equal(MESSAGES_ZH['stats.tokens'], '输入 {input} tok · 输出 {output} tok')
  assert.equal(MESSAGES_ZH.cachePrecision, '精确缓存命中率')
  assert.equal(MESSAGES_ZH.cachePrecisionDesc, '将官方用量胶囊及弹窗中的命中率显示为两位小数。')
  assert.equal(MESSAGES_ZH.recentSpeed, '最近输出速度')
  assert.equal(MESSAGES_ZH.recentSpeedDesc, '在「用时与速度」中显示最近 {n} 条已完成请求的平均输出速度。')
  assert.equal(MESSAGES_ZH.recentTtft, '最近首 token 平均')
  assert.equal(MESSAGES_EN.recentTtft, 'Recent average TTFT')
  assert.equal(MESSAGES_ZH.requestDetails, '最近请求详情')
  assert.equal(MESSAGES_ZH.replaceSpeed, '替换默认速度')
  assert.equal(MESSAGES_ZH.replaceSpeedReading, '最近{speed}')
  assert.equal(MESSAGES_EN.recentSpeed, 'Recent output speed')
  assert.equal(MESSAGES_EN.recentSpeedDesc, 'Show the average output speed of the latest {n} completed requests in Time and speed.')
  assert.equal(MESSAGES_EN.replaceSpeed, 'Replace default speed')
  assert.equal(MESSAGES_EN.replaceSpeedReading, 'Recent {speed}')
  assert.equal(MESSAGES_ZH.tokenDetail, '会话 Token 明细')
  assert.equal(MESSAGES_ZH.tokenDetailDesc, '在官方 Token 用量弹窗末尾追加含缓存输入合计；存在缓存写入时追加未命中合计。')
  assert.equal(MESSAGES_ZH['stats.cost'], '费用 ≈ {cost}')
  assert.equal(MESSAGES_ZH.costDisplay, '费用显示')
  assert.equal(MESSAGES_ZH.dockEnable, '输入区常驻全局用量摘要')
  assert.equal(MESSAGES_EN.dockEnable, 'Persistent global usage summary in composer')
  assert.equal(MESSAGES_EN['stats.cost'], 'Cost ≈ {cost}')
  assert.equal(MESSAGES_EN.costDisplay, 'Cost display')
  assert.equal(MESSAGES_ZH['duration.compactSeconds'], '{seconds}秒')
  assert.equal(MESSAGES_ZH['duration.compactMinutes'], '{minutes}分{seconds}秒')
  assert.equal(MESSAGES_EN['duration.compactSeconds'], '{seconds}s')
  assert.equal(MESSAGES_EN['duration.compactMinutes'], '{minutes}m{seconds}s')
})

test('最近请求总开关:任一子项开启即显示开启,关闭时连带清掉替换项', () => {
  assert.equal(recentGroupOnOf({ recentSpeed: false, requestDetails: false }), false)
  assert.equal(recentGroupOnOf({ recentSpeed: true, requestDetails: false }), true)
  assert.equal(recentGroupOnOf({ recentSpeed: false, requestDetails: true }), true)
  assert.deepEqual(recentGroupPatchOf(false), { recentSpeed: false, replaceSpeed: false, requestDetails: false })
  assert.deepEqual(recentGroupPatchOf(true), { recentSpeed: true, requestDetails: true })
})

test('billedInputTokens 为三个互斥 prompt 桶之和', () => {
  assert.equal(billedInputTokens(USAGE), 5000)
  assert.equal(billedInputTokens({ uncachedInputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 300, outputTokens: 0 }), 600)
})

test('cacheHitPercentPrecise 恒两位小数且 99.99 封顶', () => {
  assert.equal(cacheHitPercentPrecise({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }), null)
  assert.equal(cacheHitPercentPrecise({ uncachedInputTokens: 0, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 10 }), '100.00')
  assert.equal(cacheHitPercentPrecise(USAGE), '80.00')
  assert.equal(cacheHitPercentPrecise({ uncachedInputTokens: 4, cacheReadTokens: 999996, cacheWriteTokens: 0, outputTokens: 1 }), '99.99')
})

test('formatTokensCompact 统一三位整数加两位小数', () => {
  assert.equal(formatTokensCompact(517), '517')
  assert.equal(formatTokensCompact(12200), '12.20K')
  assert.equal(formatTokensCompact(517000), '517.00K')
  assert.equal(formatTokensCompact(1200000), '1.20M')
  assert.equal(formatTokensCompact(0), '0')
})

test('formatDuration 60 秒内一位小数,以上折分秒', () => {
  assert.equal(formatDuration(45200, zhT), '45.2秒')
  assert.equal(formatDuration(162000, zhT), '2分42秒')
  assert.equal(formatDuration(0, zhT), '0秒')
})

test('formatTokensPerSecond 钳负值且阈值上下分别取整', () => {
  assert.equal(formatTokensPerSecond(-5), '0')
  assert.equal(formatTokensPerSecond(9.96), '10')
  assert.equal(formatTokensPerSecond(150), '150')
  assert.equal(formatTokensPerSecond(3.24), '3.2')
})

test('createStatsLineState 展示项与输入区读数默认开、替换与请求详情默认关,宿主投影非法值回落默认', () => {
  assert.deepEqual(createStatsLineState(null).get(), DEFAULT_EXPECT)
  assert.deepEqual(createStatsLineState(fakeForm(undefined)).get(), DEFAULT_EXPECT)
  const junk = fakeForm({ cachePrecision: 'yes', tokenDetail: 1, replaceSpeed: 'yes', requestDetails: 'yes', dock: 'yes' })
  assert.deepEqual(createStatsLineState(junk).get(), DEFAULT_EXPECT)
  const dockOff = fakeForm({ dock: false })
  assert.deepEqual(createStatsLineState(dockOff).get(), { ...DEFAULT_EXPECT, dock: false })
  const partialOff = fakeForm({ cachePrecision: false, tokenDetail: true })
  assert.deepEqual(createStatsLineState(partialOff).get(), { ...DEFAULT_EXPECT, cachePrecision: false })
  const speedOff = fakeForm({ recentSpeed: false })
  assert.deepEqual(createStatsLineState(speedOff).get(), { ...DEFAULT_EXPECT, recentSpeed: false })
  const replaceOn = fakeForm({ replaceSpeed: true })
  assert.deepEqual(createStatsLineState(replaceOn).get(), { ...DEFAULT_EXPECT, replaceSpeed: true })
  const detailsOn = fakeForm({ requestDetails: true })
  assert.deepEqual(createStatsLineState(detailsOn).get(), { ...DEFAULT_EXPECT, requestDetails: true })
})

test('createStatsLineState set 乐观生效、按 statsLine 路径写宿主并通知订阅者', async () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  const seen = []
  state.subscribe(() => seen.push(state.get()))
  state.set({ cachePrecision: false })
  assert.deepEqual(state.get(), { ...DEFAULT_EXPECT, cachePrecision: false })
  await Promise.resolve()
  assert.deepEqual(form.calls, [[{ op: 'set', path: ['statsLine', 'cachePrecision'], value: false }]])
  assert.deepEqual(form.getSnapshot().value.statsLine, { ...DEFAULT_EXPECT, cachePrecision: false })
  assert.equal(seen.length, 1)
})

test('createStatsLineState 一次多字段变更合并为单个 mutate', async () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  state.set({ recentSpeed: false, replaceSpeed: false })
  await Promise.resolve()
  assert.deepEqual(form.calls, [[
    { op: 'set', path: ['statsLine', 'recentSpeed'], value: false },
    { op: 'set', path: ['statsLine', 'replaceSpeed'], value: false },
  ]])
})

test('createStatsLineState subscribe 退订后不再通知且释放宿主订阅', () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  let count = 0
  const unsubscribe = state.subscribe(() => { count += 1 })
  state.set({ cachePrecision: false })
  unsubscribe()
  state.set({ tokenDetail: false })
  assert.equal(count, 1)
  form.setValue({ ...DEFAULT_EXPECT, tokenDetail: false })
  assert.equal(count, 1)
})

test('createStatsLineState 订阅宿主投影变化', () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  let notified = 0
  state.subscribe(() => { notified += 1 })
  form.setValue({ ...DEFAULT_EXPECT, replaceSpeed: true })
  assert.equal(notified, 1)
  assert.deepEqual(state.get(), { ...DEFAULT_EXPECT, replaceSpeed: true })
})

test('createStatsLineState 晚挂载订阅者立即拿到当前宿主投影', () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  state.subscribe(() => {})
  form.setValue({ ...DEFAULT_EXPECT, replaceSpeed: true })
  let seen = null
  state.subscribe(() => { seen = state.get() })
  assert.deepEqual(seen, { ...DEFAULT_EXPECT, replaceSpeed: true })
})

test('createStatsLineState reload 吸收外部写入', () => {
  const form = fakeForm({})
  const state = createStatsLineState(form)
  let notified = 0
  state.subscribe(() => { notified += 1 })
  form.setValue({ ...DEFAULT_EXPECT, cachePrecision: false }, { notify: false })
  state.reload()
  assert.deepEqual(state.get(), { ...DEFAULT_EXPECT, cachePrecision: false })
  assert.equal(notified, 1)
})

test('createStatsLineState 宿主拒绝写入即回滚宿主快照,不残留乐观值', async () => {
  const form = fakeForm({}, { accept: false })
  const state = createStatsLineState(form)
  state.set({ replaceSpeed: true })
  assert.equal(state.get().replaceSpeed, true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(state.get().replaceSpeed, false)
})

test('client 偏好持久化契约:走 configForms,不读 localStorage', () => {
  assert.ok(CLIENT_BODY.includes("inject: ['slots', 'locale', 'configForms']"), '注入 configForms 服务')
  assert.ok(CLIENT_BODY.includes('ctx.configForms.get(STATS_LINE_SETTINGS_NAMESPACE)'), '从宿主 settings 投影构造偏好状态')
  assert.ok(!CLIENT_BODY.includes('localStorage.getItem') && !CLIENT_BODY.includes('localStorage.setItem'), '不再读写浏览器 localStorage')
  assert.ok(!CLIENT_BODY.includes('addEventListener(\'storage\''), '不再监听 storage 事件')
})

// —— S14 费用组(buildSessionCostItem) ——

const costTextOf = (usage, rules, prefs, t, now) => buildSessionCostItem(usage, null, rules, prefs, t, now)?.text ?? null

test('buildSessionCostItem 开关关恒为 null', () => {
  assert.equal(buildSessionCostItem(COST_USAGE, null, COST_RULES, PREFS_OFF, zhT, COST_NOW), null)
})

test('buildSessionCostItem routes 缺席不猜全局价,显示占位符', () => {
  // 无 routes 时不拿 '*/*' 冒充会话精确价;底栏改由宿主小时/模型投影计价
  assert.equal(costTextOf(COST_USAGE, COST_RULES, PREFS_COST_ON, zhT, COST_NOW), '—')
  assert.equal(costTextOf(COST_USAGE, COST_RULES, PREFS_COST_ON, enT, COST_NOW), '—')
})

test('buildSessionCostItem routes 按 provider/model 两段键命中精确规则', () => {
  const routed = { ...COST_USAGE, routes: [{ provider: 'p', model: 'm' }] }
  const wildcardFirst = [COST_RULES[1], COST_RULES[0]]
  // 500000 × 2 / 每百万 = 1,精确规则货币 ¥
  assert.equal(costTextOf(routed, wildcardFirst, PREFS_COST_ON, zhT, COST_NOW), '费用 ≈ ¥1.00')
})

test('buildSessionCostItem 时间条件按传入时刻评估:窗口外均不生效', () => {
  // 双闭下 00:00~00:00 单点仅命中零点整,COST_NOW 10:00 不命中;08:00~09:00 与固定时刻不交
  const singlePoint = [{ ...COST_RULES[1], conditions: [{ kind: 'dailyWindow', from: '00:00', to: '00:00' }] }]
  const daytime = [{ ...COST_RULES[1], conditions: [{ kind: 'dailyWindow', from: '08:00', to: '09:00' }] }]
  assert.equal(costTextOf(COST_USAGE, singlePoint, PREFS_COST_ON, zhT, COST_NOW), '—')
  assert.equal(costTextOf(COST_USAGE, daytime, PREFS_COST_ON, zhT, COST_NOW), '—')
})

test('buildSessionCostItem 价格未加载或规则为空均为 null,规则已载无命中为占位符', () => {
  assert.equal(buildSessionCostItem(COST_USAGE, null, null, PREFS_COST_ON, zhT, COST_NOW), null)
  // 规则为空视为未配置:不显示占位符,避免加载期闪一条横线
  assert.equal(buildSessionCostItem(COST_USAGE, null, [], PREFS_COST_ON, zhT, COST_NOW), null)
  assert.equal(costTextOf(COST_USAGE, [{ model: 'other/x', currency: '¥', price: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, conditions: [] }], PREFS_COST_ON, zhT, COST_NOW), '—')
})

test('buildSessionCostItem usage 缺席为 null', () => {
  assert.equal(buildSessionCostItem(undefined, null, COST_RULES, PREFS_COST_ON, zhT, COST_NOW), null)
})

test('dock 注册 append 契约:order 排官方 pill(activity 0/usage 1)之后,条目只消费投影与窗口节点', () => {
  assert.ok(CLIENT_BODY.includes("id: 'stats', order: 2, priority: STATS_SLOT_PRIORITY"))
  assert.ok(CLIENT_BODY.includes('StatsLineAppended({ useProjection, useSessions, sessionId, t = defaultT })'))
  // 子代理小时投影不在列表行 summary 里,展开面板经 sessions 服务按会话拉取(与官方子代理面板同一取数面)
  assert.ok(CLIENT_BODY.includes("ctx.get('sessions')"))
  assert.ok(CLIENT_BODY.includes('subagentHoursOf(byId, sessionId, projections)'))
  assert.ok(!CLIENT_BODY.includes('/api/usage-dash/subagent'))
  // 最近速度读自家会话投影,不消费官方 sessionStats,也不自建 HTTP 端点
  assert.ok(CLIENT_BODY.includes("RECENT_REQUESTS_PROJECTION = 'usageDashRecentRequests'"))
  assert.ok(!CLIENT_BODY.includes('usageDashRecentSpeed'))
  assert.ok(!CLIENT_BODY.includes('/api/usage-dash/recent-speed'))
  assert.ok(!CLIENT_BODY.includes("useProjection('sessionStats')"))
  assert.ok(!CLIENT_BODY.includes('deriveStats'))
})

test('dock append 条目布局契约:镜像官方胶囊形制,官方 pill 满宽不受挤压,空间不足时增强条目先让位', () => {
  // 失效方式:回退为整行 width:100% 或去掉让位收缩/截断,官方胶囊被压缩或被溢出文本遮挡(独立环境实测 147→96px)
  const rule = CLIENT_BODY.match(/\.ud-statsline-root\{[^}]*\}/)?.[0]
  assert.ok(rule, '存在 .ud-statsline-root 规则')
  assert.ok(!/(^|[^-a-z])width:100%/.test(rule), '不再整行占满,dock 内为并列条目')
  assert.ok(!rule.includes('--dsh-composer-side-clearance'), '不再沿用整行侧边距')
  assert.ok(rule.includes('flex:0 999 auto'), '高收缩因子锁定,空间不足时先收缩自身,挤压亏损不由官方 pill 承担')
  assert.ok(rule.includes('padding:0;'), '条目自身不留内边距,内边距归胶囊按钮')
  assert.ok(rule.includes('min-width:0'), '允许收缩到零')
  assert.ok(rule.includes('overflow:hidden') && rule.includes('white-space:nowrap'), '收缩残态截断在位,溢出不遮挡官方 pill')
  // 官方 pill 形制:同字号标尺、同圆角、同内边距,hover 与展开态落官方互动底色
  assert.ok(rule.includes('font-size:calc(var(--dsh-content-font-size-secondary) - 1px)'), '字号对齐官方 pill')
  const pill = CLIENT_BODY.match(/\.ud-cost-trigger\{[^}]*\}/)?.[0]
  assert.ok(pill, '存在 .ud-cost-trigger 规则')
  assert.ok(pill.includes('padding:1px 8px'), '内边距对齐官方 pill')
  assert.ok(pill.includes('border-radius:var(--dsw-radius-sm)'), '圆角对齐官方 pill')
  assert.ok(pill.includes('text-overflow:ellipsis'), '胶囊内文本可截断')
  assert.ok(pill.includes('cursor:pointer'), '悬停手型')
  const hover = CLIENT_BODY.match(/\.ud-cost-trigger:hover\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(hover.includes('background:var(--dsw-alias-interactive-bg-hover)'), 'hover 底色与官方 pill 一致')
  const expanded = CLIENT_BODY.match(/\.ud-cost-trigger\[aria-expanded="true"\]\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(expanded.includes('background:var(--dsw-alias-interactive-bg-hover)'), '展开态底色与官方 pill 一致')
  // 运行时不再读 dock 间距:补偿并入样式固定内缩,避免悬停时出现运行时抖动
  assert.ok(!CLIENT_BODY.includes('--ud-dock-gap'), '不再经内联变量补偿 dock 间距')
})

