// 通知纯逻辑层测试:规则合并 / 沿触发评估 / 投影 / 认领 / 校验。
// 场景以 Given-When-Then 注释锚定,与实现 src/notify.mjs 同步演进。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mergeAccountOverride,
  defaultNotifySettings,
  createNotifyState,
  normalizeNotifyState,
  evaluateAccount,
  normalizeImTargets,
  validateNotifyPatch,
  normalizeAccountNotify,
  createProjection,
  decideClaim,
  buildWebhookPayload,
  buildNotifyEvent,
  sendWebhook,
  resolvedNotifySettings,
  publicNotify,
  isValidImBotId,
  KIND_QUOTA,
  KIND_BALANCE,
  KIND_RESET,
  KIND_SLOPE_QUOTA,
  KIND_SLOPE_BALANCE,
  RESET_DRIFT_TOLERANCE_MS,
  SLOPE_WINDOW_MS,
} from '../src/notify.mjs'

test('规则合并: 账号覆盖键生效, 其余继承全局', () => {
  // Given 全局规则 quota 90 / balance 20 / resetNotice true
  const global = { ...defaultNotifySettings(), enabled: true }
  // When 账号仅覆盖 quotaThresholdPct 与 balanceThreshold
  const merged = mergeAccountOverride(global, { quotaThresholdPct: 50, balanceThreshold: 5, quotaSlope10mPct: 7 })
  // Then 合并结果覆盖键取账号值, 未覆盖字段继承全局
  assert.equal(merged.quotaThresholdPct, 50)
  assert.equal(merged.balanceThreshold, 5)
  assert.equal(merged.quotaSlope10mPct, 7)
  assert.equal(merged.quotaSlope1hPct, null)
  assert.equal(merged.balanceSlope10m, null)
  assert.equal(merged.balanceSlope1h, null)
  assert.equal(merged.resetNotice, true)
})

test('规则合并: 账号 notify 缺失时全部继承全局', () => {
  // Given 全局规则已启用
  const global = { ...defaultNotifySettings(), enabled: true, quotaThresholdPct: 80 }
  // When 账号无 notify 覆盖(缺失与空对象两种形态)
  // Then 两次合并结果均等于全局规则值
  const inherited = {
    quotaThresholdPct: 80,
    balanceThreshold: global.balanceThreshold,
    resetNotice: true,
    quotaSlope10mPct: null,
    quotaSlope1hPct: null,
    balanceSlope10m: null,
    balanceSlope1h: null,
  }
  assert.deepEqual(mergeAccountOverride(global, null), inherited)
  assert.deepEqual(mergeAccountOverride(global, {}), inherited)
})

// ---- 用量阈值沿触发 + 窗口重置 ----

const quotaReading = (utilization, resetsAt, label = '5小时') => ({
  kind: 'quota',
  windows: [{ label, utilization, resetsAt }],
})

const quotaAccount = (reading) => ({ id: 'acct-1', name: '账号A', last: { ok: true, reading } })

test('用量阈值: 首次上穿阈值产生一条 quota 事件并解除武装', () => {
  // Given 阈值 90, 账号首轮查询 utilization 85 建立基线
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  const first = evaluateAccount({ account: quotaAccount(quotaReading(85, 'T1')), rule, state, seq: 1, ts: 1000 })
  state = first.state
  assert.equal(first.events.length, 0)
  // When 第二轮查询 utilization 92 上穿阈值
  const second = evaluateAccount({ account: quotaAccount(quotaReading(92, 'T1')), rule, state, seq: 2, ts: 2000 })
  // Then 产生一条 quota 事件, 文本含账号名/窗口/读数/阈值, 新状态解除武装
  assert.equal(second.events.length, 1)
  const event = second.events[0]
  assert.equal(event.kind, KIND_QUOTA)
  assert.equal(event.accountId, 'acct-1')
  assert.equal(event.text, '[dsh] 账号A 5小时窗口用量达 92%(阈值 90%)')
  assert.equal(second.state.windows['5小时'].armed, false)
})

test('用量阈值: 已触发后持续超阈值不重复通知', () => {
  // Given 阈值 90 且已触发解除武装
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(92, 'T1')), rule, state, seq: 1, ts: 1000 }).state
  // When 再次查询 utilization 95 仍超阈值
  const next = evaluateAccount({ account: quotaAccount(quotaReading(95, 'T1')), rule, state, seq: 2, ts: 2000 })
  // Then 无新事件, 峰值随读数更新
  assert.equal(next.events.length, 0)
  assert.equal(next.state.windows['5小时'].peak, 95)
})

test('窗口重置: resetsAt 轮转产生 reset 事件报上一窗口峰值并重新武装', () => {
  // Given 阈值 90, 首轮 92 触发, 次轮 95 峰值更新
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(92, 'T1')), rule, state, seq: 1, ts: 1000 }).state
  state = evaluateAccount({ account: quotaAccount(quotaReading(95, 'T1')), rule, state, seq: 2, ts: 2000 }).state
  // When 第三轮查询 resetsAt 轮转到 T2, 新窗口 utilization 5
  const next = evaluateAccount({ account: quotaAccount(quotaReading(5, 'T2')), rule, state, seq: 3, ts: 3000 })
  // Then 产生一条 reset 事件报上一窗口峰值 95, 新窗口基线重建且重新武装
  assert.equal(next.events.length, 1)
  const event = next.events[0]
  assert.equal(event.kind, KIND_RESET)
  assert.equal(event.text, '[dsh] 账号A 5小时窗口已重置,上一窗口峰值用量 95%')
  assert.equal(next.state.windows['5小时'].armed, true)
  assert.equal(next.state.windows['5小时'].peak, 5)
  // When 新窗口再次上穿阈值
  const again = evaluateAccount({ account: quotaAccount(quotaReading(91, 'T2')), rule, state: next.state, seq: 4, ts: 4000 })
  // Then 再次产生 quota 事件(重置后 re-arm 生效)
  assert.equal(again.events.length, 1)
  assert.equal(again.events[0].kind, KIND_QUOTA)
})

test('窗口重置: 毫秒级服务端抖动视为同窗口不发事件且峰值保留', () => {
  // Given 阈值 90, 首轮 utilization 40 以 ISO 时刻建立基线
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(40, '2026-10-17T09:10:04.999Z')), rule, state, seq: 1, ts: 1000 }).state
  // When 次轮 resetsAt 仅漂移 1ms(智谱 TIME_LIMIT 实测抖动), utilization 回落
  const next = evaluateAccount({ account: quotaAccount(quotaReading(30, '2026-10-17T09:10:04.998Z')), rule, state, seq: 2, ts: 2000 })
  // Then 无事件, 峰值保留 40 不误报, 基线静默跟随新值
  assert.equal(next.events.length, 0)
  assert.equal(next.state.windows['5小时'].peak, 40)
  assert.equal(next.state.windows['5小时'].resetsAt, '2026-10-17T09:10:04.998Z')
})

test('窗口重置: 超容差的 resetsAt 变化仍判定为轮转', () => {
  // Given 阈值 90, 首轮 92 建立基线
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(92, '2026-10-17T09:10:04.999Z')), rule, state, seq: 1, ts: 1000 }).state
  // When resetsAt 前移 1 小时(真实轮转)
  const next = evaluateAccount({ account: quotaAccount(quotaReading(5, '2026-10-17T10:10:04.999Z')), rule, state, seq: 2, ts: 2000 })
  // Then 产生 reset 事件报上一窗口峰值 92
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].kind, KIND_RESET)
  assert.equal(next.events[0].text, '[dsh] 账号A 5小时窗口已重置,上一窗口峰值用量 92%')
})

test('窗口重置: 漂移恰好容差内静默, 达到容差即轮转', () => {
  // Given 阈值 90, 基线 resetsAt 为固定时刻
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  const baseMs = Date.parse('2026-10-17T09:10:04.999Z')
  const isoOf = (ms) => new Date(ms).toISOString()
  const baselineState = evaluateAccount({ account: quotaAccount(quotaReading(40, isoOf(baseMs))), rule, state: createNotifyState(), seq: 1, ts: 1000 }).state
  // When 漂移为容差减 1ms(容差内)
  const inside = evaluateAccount({ account: quotaAccount(quotaReading(40, isoOf(baseMs + RESET_DRIFT_TOLERANCE_MS - 1))), rule, state: baselineState, seq: 2, ts: 2000 })
  // Then 无事件, 基线跟随
  assert.equal(inside.events.length, 0)
  assert.equal(inside.state.windows['5小时'].resetsAt, isoOf(baseMs + RESET_DRIFT_TOLERANCE_MS - 1))
  // When 漂移恰好等于容差(边界,严格小于判定不吸收,独立从原始基线评估)
  const boundary = evaluateAccount({ account: quotaAccount(quotaReading(40, isoOf(baseMs + RESET_DRIFT_TOLERANCE_MS))), rule, state: baselineState, seq: 3, ts: 3000 })
  // Then 判定轮转产生 reset 事件
  assert.equal(boundary.events.length, 1)
  assert.equal(boundary.events[0].kind, KIND_RESET)
})

test('窗口重置: resetNotice 关闭时不产生 reset 事件但仍重建基线并重新武装', () => {
  // Given 阈值 90 已触发, 重置通知关闭
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: false }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(92, 'T1')), rule, state, seq: 1, ts: 1000 }).state
  // When resetsAt 轮转
  const next = evaluateAccount({ account: quotaAccount(quotaReading(5, 'T2')), rule, state, seq: 2, ts: 2000 })
  // Then 无事件, 武装恢复, 峰值基线已重建
  assert.equal(next.events.length, 0)
  assert.equal(next.state.windows['5小时'].armed, true)
  assert.equal(next.state.windows['5小时'].peak, 5)
})

test('用量阈值: resetsAt 为 null 的窗口仅做阈值判断不做重置检测', () => {
  // Given 阈值 90, 读数无 resetsAt
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(50, null)), rule, state, seq: 1, ts: 1000 }).state
  // When utilization 上穿阈值
  const next = evaluateAccount({ account: quotaAccount(quotaReading(95, null)), rule, state, seq: 2, ts: 2000 })
  // Then 仅产生 quota 事件, 不因 resetsAt 缺失产生 reset 事件
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].kind, KIND_QUOTA)
})

test('用量阈值: 读数 utilization 缺失的窗口跳过评估不崩', () => {
  // Given 阈值 90, 窗口无 utilization(余额型读数或字段缺失)
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  const state = createNotifyState()
  const reading = { kind: 'quota', windows: [{ label: '5小时', utilization: null, resetsAt: 'T1' }] }
  // When 评估该账号
  const result = evaluateAccount({ account: quotaAccount(reading), rule, state, seq: 1, ts: 1000 })
  // Then 无事件无异常,峰值保持 null 而非 Number(null)=0
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].peak, null)
})

// P2-04:上游偶发缺 resetTime 不得丢轮转基线,否则该窗口此后永久解除武装
test('窗口重置: resetsAt 一时缺失保留旧基线,恢复后仍能识别新窗口并重新武装', () => {
  // Given 阈值 90,首轮 92 触发解除武装,基线 T1
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: quotaAccount(quotaReading(92, 'T1')), rule, state, seq: 1, ts: 1000 }).state
  // When 某轮上游缺 resetTime(null)
  const glitched = evaluateAccount({ account: quotaAccount(quotaReading(5, null)), rule, state, seq: 2, ts: 2000 })
  // Then 不误报重置、不覆盖旧基线、不改变武装状态
  assert.equal(glitched.events.length, 0)
  assert.equal(glitched.state.windows['5小时'].resetsAt, 'T1', '缺失读数不得覆盖已知基线')
  assert.equal(glitched.state.windows['5小时'].armed, false)
  // When resetTime 恢复且确实轮转到 T2
  const rotated = evaluateAccount({ account: quotaAccount(quotaReading(5, 'T2')), rule, state: glitched.state, seq: 3, ts: 3000 })
  // Then 识别轮转、报告上一窗口峰值并重新武装,配额通知不会永久失效
  assert.equal(rotated.events.length, 1)
  assert.equal(rotated.events[0].kind, KIND_RESET)
  assert.equal(rotated.events[0].text, '[dsh] 账号A 5小时窗口已重置,上一窗口峰值用量 92%')
  assert.equal(rotated.state.windows['5小时'].armed, true)
  assert.equal(rotated.state.windows['5小时'].resetsAt, 'T2')
})

test('窗口重置: 旧状态 resetsAt 为 null 而本次恢复值时按疑似轮转重新武装', () => {
  // Given 旧版本落库的窗口状态:resetsAt 已丢、已解除武装、峰值 88
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  const state = { windows: { '5小时': { resetsAt: null, peak: 88, armed: false } }, balanceArmed: {} }
  // When 本次读数带回 resetTime 且利用率回落
  const next = evaluateAccount({ account: quotaAccount(quotaReading(10, 'T1')), rule, state, seq: 1, ts: 1000 })
  // Then 按疑似轮转报告上一窗口峰值并重新武装,不继续永久静默
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].kind, KIND_RESET)
  assert.equal(next.events[0].text, '[dsh] 账号A 5小时窗口已重置,上一窗口峰值用量 88%')
  assert.equal(next.state.windows['5小时'].armed, true)
  assert.equal(next.state.windows['5小时'].peak, 10)
})

// ---- 余额阈值沿触发 ----

const balanceReading = (remaining, currency = 'USD') => ({
  kind: 'balance',
  entries: [{ currency, total: remaining + 100, remaining }],
})

const balanceAccount = (reading) => ({ id: 'acct-2', name: '账号B', last: { ok: true, reading } })

test('余额阈值: 下穿阈值产生一条 balance 事件并解除武装', () => {
  // Given 阈值 20, 首轮余额 50
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: balanceAccount(balanceReading(50)), rule, state, seq: 1, ts: 1000 }).state
  // When 余额降到 12.5
  const next = evaluateAccount({ account: balanceAccount(balanceReading(12.5)), rule, state, seq: 2, ts: 2000 })
  // Then 产生一条 balance 事件, 文本含币种与数值
  assert.equal(next.events.length, 1)
  const event = next.events[0]
  assert.equal(event.kind, KIND_BALANCE)
  assert.equal(event.text, '[dsh] 账号B 余额 12.5 USD,低于阈值 20 USD')
  assert.equal(next.state.balanceArmed.USD, false)
})

test('余额阈值: 持续低于阈值不重复通知, 回升后再次下穿才重新触发', () => {
  // Given 阈值 20 且已触发
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({ account: balanceAccount(balanceReading(12.5)), rule, state, seq: 1, ts: 1000 }).state
  // When 余额仍低于阈值
  let next = evaluateAccount({ account: balanceAccount(balanceReading(10)), rule, state, seq: 2, ts: 2000 })
  // Then 无新事件
  assert.equal(next.events.length, 0)
  // When 充值回升到阈值上方
  next = evaluateAccount({ account: balanceAccount(balanceReading(50)), rule, state: next.state, seq: 3, ts: 3000 })
  assert.equal(next.events.length, 0)
  assert.equal(next.state.balanceArmed.USD, true)
  // When 再次下穿
  next = evaluateAccount({ account: balanceAccount(balanceReading(5)), rule, state: next.state, seq: 4, ts: 4000 })
  // Then 重新产生事件
  assert.equal(next.events.length, 1)
})

test('余额阈值: 阈值未配置(null)时不评估不触发', () => {
  // Given 阈值 null, 余额极低
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  const state = createNotifyState()
  // When 评估余额 1
  const result = evaluateAccount({ account: balanceAccount(balanceReading(1)), rule, state, seq: 1, ts: 1000 })
  // Then 无事件, 武装保持
  assert.equal(result.events.length, 0)
  assert.deepEqual(result.state.balanceArmed, {})
})

test('余额阈值: 无 remaining 的余额读数回落 total 口径(deepseek 形态)', () => {
  // Given 阈值 20, entry 仅有 total(deepseek 余额形态)
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  const state = createNotifyState()
  const reading = { kind: 'balance', entries: [{ currency: 'CNY', total: 10 }] }
  // When 评估
  const result = evaluateAccount({ account: balanceAccount(reading), rule, state, seq: 1, ts: 1000 })
  // Then 以 total 口径触发, 币种 CNY
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].text, '[dsh] 账号B 余额 10 CNY,低于阈值 20 CNY')
})

test('余额阈值: remaining 为 null 回落 total 口径(openrouter/newapi 形态)', () => {
  // Given 阈值 20, entry remaining=null total=10(total_usage 缺失时解析产物)
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  let state = createNotifyState()
  const reading = { kind: 'balance', entries: [{ currency: 'USD', total: 10, remaining: null }] }
  // When 评估
  const result = evaluateAccount({ account: balanceAccount(reading), rule, state, seq: 1, ts: 1000 })
  // Then 以 total 口径触发, 不因 Number(null)=0 误报且不断武装
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].text, '[dsh] 账号B 余额 10 USD,低于阈值 20 USD')
  assert.equal(result.state.balanceArmed.USD, false)
  // When total 回升到阈值上方
  state = result.state
  const recover = evaluateAccount({
    account: balanceAccount({ kind: 'balance', entries: [{ currency: 'USD', total: 100, remaining: null }] }),
    rule, state, seq: 2, ts: 2000,
  })
  // Then 重新武装, 再次下穿才重发(null 口径 armed 周期闭环)
  assert.equal(recover.events.length, 0)
  assert.equal(recover.state.balanceArmed.USD, true)
})

test('余额阈值: remaining=null total 充足时回落口径不触发', () => {
  // Given 阈值 20, remaining=null total=100
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  const state = createNotifyState()
  const reading = { kind: 'balance', entries: [{ currency: 'USD', total: 100, remaining: null }] }
  // When 评估
  const result = evaluateAccount({ account: balanceAccount(reading), rule, state, seq: 1, ts: 1000 })
  // Then 回落口径 100 不低于阈值, 无事件且武装保持
  assert.equal(result.events.length, 0)
  assert.equal(result.state.balanceArmed.USD, true)
})

test('余额阈值: 多币种顺序变化不改变事件与武装状态', () => {
  const rule = { quotaThresholdPct: 90, balanceThreshold: 20, resetNotice: true }
  const cny = { currency: 'CNY', remaining: 100 }
  const usd = { currency: 'USD', remaining: 5 }
  const first = evaluateAccount({
    account: balanceAccount({ kind: 'balance', entries: [usd, cny] }),
    rule, state: createNotifyState(), seq: 1, ts: 1000,
  })
  // Then 仅低于阈值的 USD 触发,CNY 不因顺序受影响
  assert.equal(first.events.length, 1)
  assert.equal(first.events[0].detail.currency, 'USD')
  assert.deepEqual(first.state.balanceArmed, { CNY: true, USD: false })
  // When 上游交换币种顺序再次返回
  const second = evaluateAccount({
    account: balanceAccount({ kind: 'balance', entries: [cny, usd] }),
    rule, state: first.state, seq: 2, ts: 2000,
  })
  // Then 不重复通知,保持独立武装状态
  assert.equal(second.events.length, 0)
  assert.deepEqual(second.state.balanceArmed, { CNY: true, USD: false })
  // When CNY 也下穿阈值
  const third = evaluateAccount({
    account: balanceAccount({ kind: 'balance', entries: [{ currency: 'CNY', remaining: 10 }, usd] }),
    rule, state: second.state, seq: 3, ts: 3000,
  })
  assert.equal(third.events.length, 1)
  assert.equal(third.events[0].detail.currency, 'CNY')
  assert.deepEqual(third.state.balanceArmed, { CNY: false, USD: false })
})

// ---- imTargets 归一 + 配置校验 ----

test('imTargets 归一: 剔除形态非法项, 仅保留两字段', () => {
  // Given 混合合法与非法形态的列表
  const raw = [
    { botId: 'wx_a', targetId: 'owner' },
    { botId: 'wx_b' },
    'junk',
    null,
    { botId: 'wx_c', targetId: 'owner', extra: 1 },
  ]
  // When 归一化
  // Then 仅完整两字段项保留且多余字段被剥离
  assert.deepEqual(normalizeImTargets(raw), [{ botId: 'wx_a', targetId: 'owner' }, { botId: 'wx_c', targetId: 'owner' }])
})

test('imTargets 归一: 非数组回空数组', () => {
  // Given 非数组输入
  // Then 归一化结果为空数组
  assert.deepEqual(normalizeImTargets(null), [])
  assert.deepEqual(normalizeImTargets('x'), [])
})

test('notify 配置补丁校验: 白名单外字段拒绝', () => {
  // Given 含未知键的补丁
  // Then 校验失败并给出原因
  const result = validateNotifyPatch({ unknownKey: 1 })
  assert.equal(result.ok, false)
})

test('notify 配置补丁校验: 合法补丁归一通过', () => {
  // Given 合法字段与值域内的补丁
  const result = validateNotifyPatch({
    enabled: true,
    quotaThresholdPct: 80,
    balanceThreshold: 5,
    resetNotice: false,
    toast: true,
    webhookUrl: 'https://hooks.example.com/a',
    imTargets: [{ botId: 'wx_a', targetId: 'owner' }],
  })
  // Then 校验通过且补丁仅含白名单键
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(result.patch).sort(), ['balanceThreshold', 'enabled', 'imTargets', 'quotaThresholdPct', 'resetNotice', 'toast', 'webhookUrl'])
})

test('notify 配置补丁校验: 阈值与 URL 值域拦截', () => {
  // Given 阈值越界与非法 URL 两个补丁
  // Then 分别拒绝
  assert.equal(validateNotifyPatch({ quotaThresholdPct: 0 }).ok, false)
  assert.equal(validateNotifyPatch({ quotaThresholdPct: 101 }).ok, false)
  assert.equal(validateNotifyPatch({ balanceThreshold: -1 }).ok, false)
  assert.equal(validateNotifyPatch({ webhookUrl: 'ftp://x' }).ok, false)
})

test('账号 notify 覆盖归一: 仅保留三字段且值域合法', () => {
  // Given 混合字段与非法值的账号覆盖对象
  const raw = { quotaThresholdPct: 70, balanceThreshold: 5, enabled: true, resetNotice: 'yes', junk: 1 }
  // When 归一化
  const result = normalizeAccountNotify(raw)
  // Then 仅保留值域合法的覆盖键, 非法值与未知键剔除
  assert.deepEqual(result, { quotaThresholdPct: 70, balanceThreshold: 5 })
})

// ---- 投影 / 认领 / webhook payload(turn-notify 同构语义) ----

test('投影: 环形容量截断与 TTL 过期', () => {
  // Given 容量 2 / TTL 100 / 注入时钟
  let now = 1000
  const projection = createProjection({ capacity: 2, ttlMs: 100, now: () => now })
  // When 依次推入 3 条且时间推进超过 TTL
  projection.push({ id: 'a', ts: 1000 })
  projection.push({ id: 'b', ts: 1100 })
  projection.push({ id: 'c', ts: 1350 })
  now = 1400
  // Then 列表只含未过期条目, 超容量最旧者先出
  assert.deepEqual(projection.list().map((unit) => unit.id), ['c'])
})

test('投影: push 递增版本,快照返回全量(无挂起通道)', () => {
  // Given 空投影
  const projection = createProjection({})
  assert.equal(projection.version(), 0)
  // When push 两条(时间戳用当前时刻,避免读侧 TTL 清理)
  const now = Date.now()
  projection.push({ id: 'a', ts: now })
  projection.push({ id: 'b', ts: now })
  // Then 版本单调递增且列表为全量
  assert.equal(projection.version(), 2)
  assert.deepEqual(projection.list().map((unit) => unit.id), ['a', 'b'])
})

test('认领决策: 无锁认领 / 有效他锁跳过 / 过期锁接管 / done 终态', () => {
  // Given 锁参数窗口 w1 与 w2
  // Then 四种存储形态各自命中对应决策
  assert.equal(decideClaim({ stored: null, done: null, now: 1000, windowId: 'w1' }), 'claim')
  assert.equal(decideClaim({ stored: JSON.stringify({ wid: 'w2', at: 990 }), done: null, now: 1000, windowId: 'w1' }), 'skip')
  assert.equal(decideClaim({ stored: JSON.stringify({ wid: 'w2', at: 0 }), done: null, now: 31 * 1000, windowId: 'w1' }), 'takeover')
  assert.equal(decideClaim({ stored: null, done: 1, now: 1000, windowId: 'w1' }), 'done')
})

test('webhook payload: 事件单元字段一比一映射且 text 随行', () => {
  // Given 一个 quota 事件单元
  const unit = {
    id: 'un-x-1-quota',
    kind: KIND_QUOTA,
    accountId: 'acct-1',
    accountName: '账号A',
    label: '5小时',
    detail: { value: 92, threshold: 90 },
    text: '[dsh] 账号A 5小时窗口用量达 92%(阈值 90%)',
    ts: 1234,
  }
  // When 构建 webhook payload
  const payload = buildWebhookPayload(unit)
  // Then text 与结构化字段一一对应, 不含凭据
  assert.equal(payload.text, unit.text)
  assert.equal(payload.event, unit.id)
  assert.equal(payload.kind, unit.kind)
  assert.equal(payload.account, unit.accountName)
  assert.equal(payload.accountId, unit.accountId)
  assert.equal(payload.label, unit.label)
  assert.deepEqual(payload.detail, unit.detail)
  assert.equal(payload.ts, unit.ts)
})

// ---- webhook 直发 / 读侧归一 / 凭据脱敏 ----

test('sendWebhook: 未配置时如实返回失败且不发起请求', async () => {
  // Given 空 URL
  let called = false
  // When 直发
  const result = await sendWebhook({ url: '', payload: { text: 'x' }, fetchImpl: async () => { called = true; return { ok: true } } })
  // Then 返回失败且未发起请求
  assert.equal(result.ok, false)
  assert.equal(called, false)
})

test('sendWebhook: HTTP 失败不抛出, 错误随结果返回(fire-and-forget 语义)', async () => {
  // Given 会抛错的 fetch 桩
  const result = await sendWebhook({ url: 'https://hooks.example.com/a', payload: {}, fetchImpl: async () => { throw new Error('unreachable') } })
  // Then 结果标记失败并携带原因, 无异常逃逸
  assert.equal(result.ok, false)
  assert.match(result.detail, /unreachable/)
})

// 终验缺陷 3:目标地址的 userinfo 会随上游错误信息进 detail,测试投递把明细回给面板
test('sendWebhook: 错误明细里的目标地址 userinfo 不进 detail', async () => {
  const user = 'hook-user-' + 'secret'
  const pass = 'hook-pass-' + 'secret'
  const url = 'https://' + user + ':' + pass + '@hooks.example.com/a'
  const result = await sendWebhook({ url, payload: {}, fetchImpl: async () => { throw new Error('connect failed: ' + url) } })
  assert.equal(result.ok, false)
  assert.equal(result.detail.includes(user), false, '用户名位凭据不得进 detail')
  assert.equal(result.detail.includes(pass), false, '密码位凭据不得进 detail')
  assert.equal(result.detail.includes('[已隐藏]'), true)
  // 存量不可解析地址同样按文本形态兜底脱敏
  const legacy = 'https://' + user + ':' + pass + '@'
  const legacyResult = await sendWebhook({ url: legacy, payload: {}, fetchImpl: async () => { throw new Error('invalid target ' + legacy) } })
  assert.equal(legacyResult.detail.includes(user), false, '不可解析地址的用户名位凭据同样要遮住')
  assert.equal(legacyResult.detail.includes(pass), false, '不可解析地址的密码位凭据同样要遮住')
})

test('webhookUrl 校验: 拒绝带 userinfo 的地址, 合法地址照常通过', () => {
  const url = 'https://' + 'hook-user-' + 'secret' + ':' + 'hook-pass-' + 'secret' + '@hooks.example.com/a'
  const rejected = validateNotifyPatch({ webhookUrl: url })
  assert.equal(rejected.ok, false)
  assert.match(rejected.reason, /不含用户信息/)
  assert.equal(validateNotifyPatch({ webhookUrl: 'https://hooks.example.com/a' }).ok, true)
  assert.equal(validateNotifyPatch({ webhookUrl: '' }).ok, true)
})

test('读侧归一: 残缺配置回退默认值', () => {
  // Given 字段类型异常的 settings 读数
  const resolved = resolvedNotifySettings({ enabled: 'yes', quotaThresholdPct: -5, balanceThreshold: 'x', imTargets: 'bad', webhookUrl: 42 })
  // Then 各字段回默认形态
  assert.equal(resolved.enabled, false)
  assert.equal(resolved.quotaThresholdPct, 90)
  assert.equal(resolved.balanceThreshold, null)
  assert.deepEqual(resolved.imTargets, [])
  assert.equal(resolved.webhookUrl, '')
})

test('面板回显: publicNotify 只回显 webhook 已配置标记,不回传目标地址', () => {
  // Given 已配置 webhook 的归一配置
  const resolved = resolvedNotifySettings({ webhookUrl: 'https://hooks.example.com/private' })
  // When 转面板可见形态
  const view = publicNotify(resolved)
  // Then 地址不出现, 仅凭布尔标记表达已配置
  assert.equal(view.webhookConfigured, true)
  assert.equal('webhookUrl' in view, false)
  assert.equal(JSON.stringify(view).includes('hooks.example.com'), false)
  assert.equal(view.toast, true)
  // 未配置时标记为 false
  assert.equal(publicNotify(resolvedNotifySettings({})).webhookConfigured, false)
})

test('botId 校验: 合法字符集与长度', () => {
  // Given dsh-im 规格内的 botId 与非法形态
  // Then 分别判定
  assert.equal(isValidImBotId('wx_abc-1'), true)
  assert.equal(isValidImBotId(''), false)
  assert.equal(isValidImBotId('bad/slash'), false)
})

// ---- 审查修复回归:状态归一 / 写侧拦截 / 基线保留 / 事件构造 ----

test('notifyState 归一: peak=null 保持 null 不伪装成 0', () => {
  // Given 持久化层里 peak 为 null(该窗口从未有有效利用率)的账号状态
  const state = normalizeNotifyState({ windows: { '5小时': { resetsAt: 'T1', peak: null, armed: false } }, balanceArmed: true })
  // Then peak 保持 null, 重置检测不会误发"峰值 0%"通知
  assert.equal(state.windows['5小时'].peak, null)
  assert.equal(state.windows['5小时'].armed, false)
  assert.deepEqual(state.balanceArmed, {}, '旧布尔武装态不复用,按新币种维度重新武装')
  assert.deepEqual(
    normalizeNotifyState({ balanceArmed: { usd: false, CNY: true } }).balanceArmed,
    { USD: false, CNY: true },
  )
})

test('notifyState 归一: 非法形态回新状态', () => {
  // Given 非对象与坏窗口条目
  assert.deepEqual(normalizeNotifyState('junk'), createNotifyState())
  const state = normalizeNotifyState({ windows: { bad: null, '7天': 'junk' } })
  assert.deepEqual(state.windows, {})
})

test('notify 配置补丁校验: imTargets 项按 dsh-im ID 规格拦截', () => {
  // Given 含空格与非法字符的 botId/targetId
  assert.equal(validateNotifyPatch({ imTargets: [{ botId: 'wx a', targetId: 'owner' }] }).ok, false)
  assert.equal(validateNotifyPatch({ imTargets: [{ botId: 'wx_a', targetId: 'own er' }] }).ok, false)
  assert.equal(validateNotifyPatch({ imTargets: [{ botId: 'wx/a', targetId: 'owner' }] }).ok, false)
  // 合法项通过
  assert.equal(validateNotifyPatch({ imTargets: [{ botId: 'wx_a', targetId: 'owner' }] }).ok, true)
})

test('用量阈值: 上游缺失某窗口时不丢弃该窗口基线', () => {
  // Given 两个窗口均已建基线且 5 小时窗已触发解除武装
  const rule = { quotaThresholdPct: 90, balanceThreshold: null, resetNotice: true }
  let state = createNotifyState()
  state = evaluateAccount({
    account: { id: 'a', name: 'A', last: { ok: true, reading: { kind: 'quota', windows: [
      { label: '5小时', utilization: 95, resetsAt: 'T1' },
      { label: '7天', utilization: 40, resetsAt: 'L1' },
    ] } } },
    rule, state, seq: 1, ts: 1000,
  }).state
  // When 下一轮读数只返回 7 天窗(上游抖动)
  const next = evaluateAccount({
    account: { id: 'a', name: 'A', last: { ok: true, reading: { kind: 'quota', windows: [
      { label: '7天', utilization: 45, resetsAt: 'L1' },
    ] } } },
    rule, state, seq: 2, ts: 2000,
  })
  // Then 5 小时窗基线原样保留, 重现时不会误判新窗口重发通知
  assert.equal(next.state.windows['5小时'].resetsAt, 'T1')
  assert.equal(next.state.windows['5小时'].armed, false)
  assert.equal(next.state.windows['5小时'].peak, 95)
})

test('buildNotifyEvent: 评估产出与测试事件共用同一构造', () => {
  // Given 同一业务字段
  const base = { kind: KIND_QUOTA, accountId: 'a', accountName: 'A', label: '5小时', detail: {}, text: 't' }
  // Then 构造结果带统一 id 形态与 ts
  const event = buildNotifyEvent(base, 3, 1234)
  assert.equal(event.id, 'un-' + (1234).toString(36) + '-3-quota')
  assert.equal(event.ts, 1234)
  assert.equal(event.text, 't')
})

// ---- 斜率告警(用量/余额按变化速率沿触发) ----

const MINUTE_MS = 60 * 1000
const slopeRule = (overrides = {}) => ({
  quotaThresholdPct: 90,
  balanceThreshold: null,
  resetNotice: true,
  quotaSlope10mPct: null,
  quotaSlope1hPct: null,
  balanceSlope10m: null,
  balanceSlope1h: null,
  ...overrides,
})

const evaluateQuotaAt = ({ rule, state, ts, utilization, resetsAt = 'T1', label = '5小时', seq = 1 }) =>
  evaluateAccount({ account: quotaAccount(quotaReading(utilization, resetsAt, label)), rule, state, seq, ts })

const evaluateBalanceAt = ({ rule, state, ts, entries, seq = 1 }) =>
  evaluateAccount({
    account: { id: 'acct-2', name: '账号B', last: { ok: true, reading: { kind: 'balance', entries } } },
    rule,
    state,
    seq,
    ts,
  })

test('斜率告警: 用量10分钟升幅超过阈值触发一次并解除该档武装', () => {
  const rule = slopeRule({ quotaSlope10mPct: 10 })
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 10 })
  assert.equal(result.events.length, 0)
  // 首个 10 分钟升 5 个百分点,未超过阈值
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + SLOPE_WINDOW_MS['10m'], utilization: 15 })
  assert.equal(result.events.length, 0)
  // 再一个 10 分钟升 11 个百分点
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 2 * SLOPE_WINDOW_MS['10m'], utilization: 26 })
  assert.equal(result.events.length, 1)
  const event = result.events[0]
  assert.equal(event.kind, KIND_SLOPE_QUOTA)
  assert.equal(event.accountId, 'acct-1')
  assert.equal(event.label, '5小时')
  assert.deepEqual(event.detail, { value: 11, threshold: 10, window: '10m' })
  assert.equal(event.text, '[dsh] 账号A 5小时窗口近10分钟用量上升 11 个百分点(阈值 10 个百分点)')
  assert.equal(result.state.windows['5小时'].slopeArmed['10m'], false)
  assert.equal(result.state.windows['5小时'].slopeArmed['1h'], true)
})

test('斜率告警: 用量1小时升幅超过阈值触发, 此前样本不足不触发不改变武装', () => {
  const rule = slopeRule({ quotaSlope1hPct: 30 })
  const t0 = 1_000_000
  let state = createNotifyState()
  for (let index = 0; index <= 6; index += 1) {
    const result = evaluateQuotaAt({
      rule,
      state,
      ts: t0 + index * SLOPE_WINDOW_MS['10m'],
      utilization: 10 + index * 6,
      seq: index + 1,
    })
    state = result.state
    if (index < 6) {
      assert.equal(result.events.length, 0, '不足 1 小时样本不触发')
      assert.equal(state.windows['5小时'].slopeArmed['1h'], true)
      continue
    }
    assert.equal(result.events.length, 1)
    const event = result.events[0]
    assert.equal(event.kind, KIND_SLOPE_QUOTA)
    assert.deepEqual(event.detail, { value: 36, threshold: 30, window: '1h' })
    assert.equal(event.text, '[dsh] 账号A 5小时窗口近1小时用量上升 36 个百分点(阈值 30 个百分点)')
    assert.equal(state.windows['5小时'].slopeArmed['1h'], false)
  }
})

test('斜率告警: 按实际采样跨度归一到周期, 基线超过容差不评估', () => {
  const rule = slopeRule({ quotaSlope10mPct: 10 })
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 0 })
  // 跨度 20 分钟升 15 个百分点,折算 10 分钟为 7.5,不触发
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 2 * SLOPE_WINDOW_MS['10m'], utilization: 15 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].slopeArmed['10m'], true)
  // 基线距目标时刻超过一次轮询容差:即便总涨幅很大也不评估
  let stale = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 0 })
  stale = evaluateQuotaAt({ rule, state: stale.state, ts: t0 + 3 * SLOPE_WINDOW_MS['10m'], utilization: 50 })
  assert.equal(stale.events.length, 0)
  assert.equal(stale.state.windows['5小时'].slopeArmed['10m'], true)
})

test('斜率告警: 余额10分钟降幅超过阈值触发并解除该币种该档武装', () => {
  const rule = slopeRule({ balanceSlope10m: 10 })
  const t0 = 1_000_000
  let result = evaluateBalanceAt({
    rule,
    state: createNotifyState(),
    ts: t0,
    entries: [{ currency: 'USD', remaining: 100 }],
  })
  assert.equal(result.events.length, 0)
  result = evaluateBalanceAt({
    rule,
    state: result.state,
    ts: t0 + SLOPE_WINDOW_MS['10m'],
    entries: [{ currency: 'USD', remaining: 88 }],
  })
  assert.equal(result.events.length, 1)
  const event = result.events[0]
  assert.equal(event.kind, KIND_SLOPE_BALANCE)
  assert.equal(event.label, null)
  assert.deepEqual(event.detail, { value: 12, threshold: 10, currency: 'USD', window: '10m' })
  assert.equal(event.text, '[dsh] 账号B 余额近10分钟下降 12 USD(阈值 10 USD)')
  assert.equal(result.state.balanceSlope.USD.armed['10m'], false)
  assert.equal(result.state.balanceSlope.USD.armed['1h'], true)
  assert.deepEqual(result.state.balanceArmed, {}, '未配置余额阈值时不写余额武装态')
})

test('斜率告警: 多币种余额独立评估, 仅超阈币种触发', () => {
  const rule = slopeRule({ balanceSlope10m: 10 })
  const t0 = 1_000_000
  let result = evaluateBalanceAt({
    rule,
    state: createNotifyState(),
    ts: t0,
    entries: [{ currency: 'USD', remaining: 100 }, { currency: 'CNY', remaining: 100 }],
  })
  result = evaluateBalanceAt({
    rule,
    state: result.state,
    ts: t0 + SLOPE_WINDOW_MS['10m'],
    entries: [{ currency: 'CNY', remaining: 92 }, { currency: 'USD', remaining: 85 }],
  })
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].detail.currency, 'USD')
  assert.equal(result.state.balanceSlope.USD.armed['10m'], false)
  assert.equal(result.state.balanceSlope.CNY.armed['10m'], true)
})

test('斜率告警: 余额速率回落后重新武装, 再次快速下降重新触发', () => {
  const rule = slopeRule({ balanceSlope10m: 10 })
  const t0 = 1_000_000
  let result = evaluateBalanceAt({ rule, state: createNotifyState(), ts: t0, entries: [{ currency: 'USD', remaining: 100 }] })
  result = evaluateBalanceAt({ rule, state: result.state, ts: t0 + 10 * MINUTE_MS, entries: [{ currency: 'USD', remaining: 80 }] })
  assert.equal(result.events.length, 1)
  // 余额不变 → 下降速率 0 → 重新武装
  result = evaluateBalanceAt({ rule, state: result.state, ts: t0 + 20 * MINUTE_MS, entries: [{ currency: 'USD', remaining: 80 }] })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.balanceSlope.USD.armed['10m'], true)
  // 充值回升不触发, 武装保持
  result = evaluateBalanceAt({ rule, state: result.state, ts: t0 + 30 * MINUTE_MS, entries: [{ currency: 'USD', remaining: 150 }] })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.balanceSlope.USD.armed['10m'], true)
  // 再次 10 分钟降 20 → 重新触发
  result = evaluateBalanceAt({ rule, state: result.state, ts: t0 + 40 * MINUTE_MS, entries: [{ currency: 'USD', remaining: 130 }] })
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].detail.value, 20)
})

test('斜率告警: 余额无 remaining 时回落 total 口径', () => {
  const rule = slopeRule({ balanceSlope10m: 15 })
  const t0 = 1_000_000
  let result = evaluateBalanceAt({ rule, state: createNotifyState(), ts: t0, entries: [{ currency: 'CNY', total: 100 }] })
  result = evaluateBalanceAt({
    rule,
    state: result.state,
    ts: t0 + SLOPE_WINDOW_MS['10m'],
    entries: [{ currency: 'CNY', total: 80 }],
  })
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].text, '[dsh] 账号B 余额近10分钟下降 20 CNY(阈值 15 CNY)')
})

test('斜率告警: 持续超速不重复, 回落到阈值及以下重新武装', () => {
  const rule = slopeRule({ quotaSlope10mPct: 10 })
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 0 })
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 10 * MINUTE_MS, utilization: 20 })
  assert.equal(result.events.length, 1)
  // 后续 10 分钟仍涨 20 个百分点 → 持续超速不重复
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 20 * MINUTE_MS, utilization: 40 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].slopeArmed['10m'], false)
  // 涨幅回落到恰好阈值 → 重新武装且不触发
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 30 * MINUTE_MS, utilization: 50 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].slopeArmed['10m'], true)
  // 再次超过阈值 → 重新触发
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 40 * MINUTE_MS, utilization: 65 })
  assert.equal(result.events.length, 1)
})

test('斜率告警: 采样跨度不足时不触发, 武装保持', () => {
  const rule = slopeRule({ quotaSlope10mPct: 10, quotaSlope1hPct: 10 })
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 0 })
  assert.equal(result.events.length, 0)
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 5 * MINUTE_MS, utilization: 80 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].slopeArmed['10m'], true)
  assert.equal(result.state.windows['5小时'].slopeArmed['1h'], true)
})

test('斜率告警: 窗口轮转清空样本, 不跨窗口累计用量斜率', () => {
  const rule = slopeRule({ quotaSlope1hPct: 30, resetNotice: false })
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 10, resetsAt: 'T1', seq: 1 })
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 40 * MINUTE_MS, utilization: 0, resetsAt: 'T2', seq: 2 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].samples.length, 1, '轮转清空旧窗口样本')
  // 新窗口 30 分钟后升到 70:仍无 1 小时基线
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 70 * MINUTE_MS, utilization: 70, resetsAt: 'T2', seq: 3 })
  assert.equal(result.events.length, 0)
  // 新窗口满 1 小时且升幅 80 → 触发
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 100 * MINUTE_MS, utilization: 80, resetsAt: 'T2', seq: 4 })
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].kind, KIND_SLOPE_QUOTA)
  assert.equal(result.events[0].detail.window, '1h')
})

test('斜率告警: 未配置斜率阈值时不产生事件但样本照常记录', () => {
  const rule = slopeRule()
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 10 })
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 10 * MINUTE_MS, utilization: 80 })
  assert.equal(result.events.length, 0)
  assert.equal(result.state.windows['5小时'].samples.length, 2)
  assert.deepEqual(result.state.windows['5小时'].slopeArmed, { '10m': true, '1h': true })
})

test('notifyState 归一: 旧状态无斜率字段时按武装与空样本补齐', () => {
  const state = normalizeNotifyState({
    windows: { '5小时': { resetsAt: 'T1', peak: 50, armed: true } },
    balanceArmed: { USD: true },
  })
  assert.deepEqual(state.windows['5小时'].slopeArmed, { '10m': true, '1h': true })
  assert.deepEqual(state.windows['5小时'].samples, [])
  assert.deepEqual(state.balanceSlope, {})
})

test('notifyState 归一: 斜率样本按时间排序去重、非法项剔除、币种归一', () => {
  const state = normalizeNotifyState({
    windows: {
      '5小时': {
        resetsAt: 'T1',
        peak: 50,
        armed: true,
        slopeArmed: { '10m': false, '1h': 0 },
        samples: [
          { t: 2000, v: 2 },
          { t: 1000, v: 1 },
          { t: 1000, v: 3 },
          { t: '3000', v: 4 },
          { t: 4000, v: null },
          { t: 5000, v: 'x' },
          null,
        ],
      },
    },
    balanceSlope: {
      usd: { armed: { '10m': false }, samples: [{ t: 1000, v: 50 }, { t: 500, v: 'bad' }] },
    },
  })
  assert.deepEqual(state.windows['5小时'].slopeArmed, { '10m': false, '1h': true })
  assert.deepEqual(state.windows['5小时'].samples, [{ t: 1000, v: 3 }, { t: 2000, v: 2 }])
  assert.deepEqual(state.balanceSlope.USD.armed, { '10m': false, '1h': true })
  assert.deepEqual(state.balanceSlope.USD.samples, [{ t: 1000, v: 50 }])
})

test('斜率告警: 样本保留期外的旧点被修剪, 只留最近周期样本', () => {
  const rule = slopeRule()
  const t0 = 1_000_000
  let result = evaluateQuotaAt({ rule, state: createNotifyState(), ts: t0, utilization: 10 })
  result = evaluateQuotaAt({ rule, state: result.state, ts: t0 + 80 * MINUTE_MS, utilization: 80 })
  assert.equal(result.state.windows['5小时'].samples.length, 1)
  assert.equal(result.state.windows['5小时'].samples[0].t, t0 + 80 * MINUTE_MS)
})

test('notify 配置补丁校验: 斜率阈值仅接受正数或 null', () => {
  for (const key of ['quotaSlope10mPct', 'quotaSlope1hPct', 'balanceSlope10m', 'balanceSlope1h']) {
    assert.equal(validateNotifyPatch({ [key]: 5 }).ok, true, key + ' 正数通过')
    assert.equal(validateNotifyPatch({ [key]: null }).ok, true, key + ' null 通过')
    assert.equal(validateNotifyPatch({ [key]: 0 }).ok, false, key + ' 0 拒绝')
    assert.equal(validateNotifyPatch({ [key]: -1 }).ok, false, key + ' 负数拒绝')
    assert.equal(validateNotifyPatch({ [key]: '5' }).ok, false, key + ' 非数拒绝')
    assert.equal(validateNotifyPatch({ [key]: Infinity }).ok, false, key + ' 非有限数拒绝')
  }
  assert.equal(validateNotifyPatch({ quotaSlope10mPct: 5 }).patch.quotaSlope10mPct, 5)
})

test('读侧归一/面板回显: 斜率字段非法回 null, 合法保留', () => {
  const resolved = resolvedNotifySettings({
    quotaSlope10mPct: 5,
    quotaSlope1hPct: 0,
    balanceSlope10m: 'x',
    balanceSlope1h: 12.5,
  })
  assert.equal(resolved.quotaSlope10mPct, 5)
  assert.equal(resolved.quotaSlope1hPct, null)
  assert.equal(resolved.balanceSlope10m, null)
  assert.equal(resolved.balanceSlope1h, 12.5)
  const view = publicNotify(resolved)
  assert.equal(view.quotaSlope10mPct, 5)
  assert.equal(view.quotaSlope1hPct, null)
  assert.equal(view.balanceSlope10m, null)
  assert.equal(view.balanceSlope1h, 12.5)
  assert.equal(publicNotify(resolvedNotifySettings({})).quotaSlope10mPct, null)
})

test('账号 notify 覆盖归一: 斜率字段合法保留、非法剔除', () => {
  const result = normalizeAccountNotify({
    quotaSlope10mPct: 5,
    quotaSlope1hPct: 0,
    balanceSlope10m: null,
    balanceSlope1h: 'x',
    junk: 1,
  })
  assert.deepEqual(result, { quotaSlope10mPct: 5, balanceSlope10m: null })
})

test('账号 notify 覆盖归一: quotaThresholdPct 显式 null 保留、非法值剔除', () => {
  // Given 账号显式关闭用量阈值检查(null)与若干非法值
  assert.deepEqual(normalizeAccountNotify({ quotaThresholdPct: null }), { quotaThresholdPct: null })
  // When/Then 非法值仍不落库
  for (const bad of [0, -1, 101, Number.NaN, Infinity, '80', true, {}]) {
    assert.deepEqual(normalizeAccountNotify({ quotaThresholdPct: bad }), {}, '非法值须剔除:' + String(bad))
  }
})

test('规则合并: 账号显式 null 覆盖全局数值, 未覆盖字段继承全局', () => {
  // Given 全局六项阈值均为数值
  const global = {
    ...defaultNotifySettings(),
    quotaThresholdPct: 80,
    balanceThreshold: 20,
    quotaSlope10mPct: 5,
    quotaSlope1hPct: 6,
    balanceSlope10m: 7,
    balanceSlope1h: 8,
    resetNotice: true,
  }
  // When 账号对六项均显式发送 null
  const merged = mergeAccountOverride(global, {
    quotaThresholdPct: null,
    balanceThreshold: null,
    quotaSlope10mPct: null,
    quotaSlope1hPct: null,
    balanceSlope10m: null,
    balanceSlope1h: null,
  })
  // Then 账号 null 覆盖全局数值(该账号显式关闭该项)
  assert.equal(merged.quotaThresholdPct, null)
  assert.equal(merged.balanceThreshold, null)
  assert.equal(merged.quotaSlope10mPct, null)
  assert.equal(merged.quotaSlope1hPct, null)
  assert.equal(merged.balanceSlope10m, null)
  assert.equal(merged.balanceSlope1h, null)
  assert.equal(merged.resetNotice, true, '未覆盖字段继承全局')
  // When 账号仅覆盖 quotaThresholdPct 为 null
  const partial = mergeAccountOverride(global, { quotaThresholdPct: null })
  // Then 其余字段仍继承全局数值
  assert.equal(partial.quotaThresholdPct, null)
  assert.equal(partial.balanceThreshold, 20)
  assert.equal(partial.quotaSlope10mPct, 5)
  assert.equal(partial.quotaSlope1hPct, 6)
  assert.equal(partial.balanceSlope10m, 7)
  assert.equal(partial.balanceSlope1h, 8)
})

test('用量阈值: quotaThresholdPct 非有限数值时跳过阈值告警, 峰值/样本/斜率照常', () => {
  // Given 用量阈值关闭(null/NaN/Infinity/undefined), 10 分钟用量斜率阈值 10
  for (const quotaThresholdPct of [null, Number.NaN, Infinity, undefined]) {
    const rule = {
      quotaThresholdPct,
      balanceThreshold: null,
      resetNotice: true,
      quotaSlope10mPct: 10,
      quotaSlope1hPct: null,
      balanceSlope10m: null,
      balanceSlope1h: null,
    }
    const t0 = 1_000_000
    // When 首轮 50% 建基线, 10 分钟后升到 99%(上穿常规阈值且超斜率阈值)
    const first = evaluateAccount({
      account: quotaAccount(quotaReading(50, 'T1')),
      rule,
      state: createNotifyState(),
      seq: 1,
      ts: t0,
    })
    assert.equal(first.events.length, 0)
    const next = evaluateAccount({
      account: quotaAccount(quotaReading(99, 'T1')),
      rule,
      state: first.state,
      seq: 2,
      ts: t0 + SLOPE_WINDOW_MS['10m'],
    })
    // Then 不产生 quota 告警; 峰值/样本照常更新, 斜率告警仍按阈值触发
    assert.equal(next.events.some((event) => event.kind === KIND_QUOTA), false, '阈值未启用不得告警:' + String(quotaThresholdPct))
    assert.equal(next.events.length, 1, '仅斜率事件')
    assert.equal(next.events[0].kind, KIND_SLOPE_QUOTA)
    assert.equal(next.events[0].detail.value, 49)
    assert.equal(next.state.windows['5小时'].peak, 99)
    assert.equal(next.state.windows['5小时'].samples.length, 2)
    assert.equal(next.state.windows['5小时'].armed, true, '阈值未启用不解除武装')
    assert.equal(next.state.windows['5小时'].slopeArmed['10m'], false)
  }
})
