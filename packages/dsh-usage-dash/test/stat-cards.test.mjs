// 汇总卡「会话数量」:数值取会话索引去重计数(stats.sessions),不再用回合数代理;
// 旧响应缺字段时回落 0。整源求值取 StatCards,React 以最小桩件驱动。
import test from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_SOURCE, CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const nodes = (node) => (!node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flatMap(nodes)])
const text = (node) => (typeof node === 'string' ? node : (node?.children ?? []).map(text).join(''))

function renderCards(stats, costCurrency = '') {
  let factory
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((x) => x != null && x !== false) }),
    memo: (fn) => fn,
    useId: () => 'cards-test',
    useState: (seed) => [typeof seed === 'function' ? seed() : seed, () => {}],
    useRef: () => ({ current: null }),
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
  const source = CLIENT_SOURCE.replace("inject: ['slots', 'locale', 'configForms'],", "__test: { StatCards }, inject: ['slots', 'locale', 'configForms'],")
  new Function('window', 'localStorage', source)(window, { getItem: () => null, setItem() {} })
  const { StatCards } = factory((name) => (name === 'react' ? React : {})).__test
  return StatCards({ stats, costCurrency, t: core.createTranslator(core.MESSAGES_ZH) })
}

const cardByLabel = (tree, label) => nodes(tree).find((node) => node.props?.label === label)

const BASE_STATS = {
  tokens: 16000,
  sessions: 7,
  turns: 130,
  requests: 42,
  cacheHit: 1000,
  cacheMiss: 3000,
  activeDays: 3,
  topModel: 'p/m',
}

test('Given 有会话索引计数 When 渲染汇总卡 Then 会话数量展示真实会话数而非回合数', () => {
  const cards = renderCards(BASE_STATS)
  const sessions = cardByLabel(cards, core.MESSAGES_ZH.sessions)
  assert.ok(sessions, '存在会话数量卡片')
  assert.match(text(sessions), /7/)
  assert.doesNotMatch(text(sessions), /130/)
})

test('请求卡只保留总次数，不显示整窗 RPM、占位或速率提示', () => {
  for (const avgRpm of [undefined, 1.375]) {
    const card = cardByLabel(renderCards({ ...BASE_STATS, requests: 413281, avgRpm }), '请求数量')
    assert.equal(text(card), '413281')
    assert.equal(card.props.hint, undefined)
  }
})

test('Given 旧响应缺 sessions 字段 When 渲染 Then 回落 0 且不报错', () => {
  const { sessions: _omit, ...legacy } = BASE_STATS
  const card = cardByLabel(renderCards(legacy), core.MESSAGES_ZH.sessions)
  assert.match(text(card), /0/)
})

test('Given 卡片渲染 When 统计卡片集合 Then 仍为 6 张且会话卡带口径提示', () => {
  const cards = renderCards(BASE_STATS)
  const labels = nodes(cards).filter((node) => node.type?.name === 'Card')
  assert.equal(labels.length, 6)
  const sessions = cardByLabel(cards, core.MESSAGES_ZH.sessions)
  assert.equal(sessions.props.hint, core.MESSAGES_ZH.sessionsHint)
})

test('Given 中英文文案 When 读取会话卡提示 Then 两侧均已定义且说明排除子智能体', () => {
  assert.equal(typeof core.MESSAGES_ZH.sessionsHint, 'string')
  assert.equal(typeof core.MESSAGES_EN.sessionsHint, 'string')
  assert.match(core.MESSAGES_ZH.sessionsHint, /子智能体|子会话/)
  assert.match(core.MESSAGES_EN.sessionsHint, /subagent/i)
})

test('Given 子会话索引就绪且有子代理会话 When 渲染 Then 会话卡数值行带子代理计数', () => {
  const card = cardByLabel(renderCards({ ...BASE_STATS, subagentIndexed: true, subagentSessions: 12 }), core.MESSAGES_ZH.sessions)
  const row = card.children[0]
  assert.equal(row.props.className, 'ud-card-value-row', '计数与主数值同一行,不挤卡片头部标题')
  assert.match(text(row), /7/)
  assert.match(text(row), /12 子智能体/)
})

test('Given 索引未就绪或没有子代理会话 When 渲染 Then 不显示子代理计数', () => {
  const notIndexed = cardByLabel(renderCards({ ...BASE_STATS, subagentSessions: 12 }), core.MESSAGES_ZH.sessions)
  assert.doesNotMatch(text(notIndexed), /子智能体/)
  const zero = cardByLabel(renderCards({ ...BASE_STATS, subagentIndexed: true, subagentSessions: 0 }), core.MESSAGES_ZH.sessions)
  assert.doesNotMatch(text(zero), /子智能体/)
})

test('Given 中英文案 When 读取子代理计数键 Then 两侧均已定义', () => {
  assert.equal(typeof core.MESSAGES_ZH.subagentCount, 'string')
  assert.equal(typeof core.MESSAGES_EN.subagentCount, 'string')
})

test('Given 已配置定价 When 渲染 Then Tokens 卡数值行右侧带每百万 token 单价小字', () => {
  const card = cardByLabel(renderCards({ ...BASE_STATS, tokens: 2_000_000, cost: 4 }, '¥'), core.MESSAGES_ZH.tokens)
  const row = card.children[0]
  assert.equal(row.props.className, 'ud-card-value-row', '单价与主数值同一行')
  assert.match(text(row), /2\.00M/, '主数值仍是缩写 token 数')
  assert.match(text(row), /¥2\.000\/M/, '单价 = 费用 / (token / 1M),写法同模型均价')
  const side = row.children.at(-1)
  assert.equal(side.props.className, 'ud-card-side ud-card-side--tip', '与子智能体侧注同形态小字')
  assert.equal(side.props.text, core.MESSAGES_ZH.unitPriceHint, '口径走自绘悬浮提示')
})

test('Given 单价不足一元 When 渲染 Then 保留三位小数不补零', () => {
  const card = cardByLabel(renderCards({ ...BASE_STATS, tokens: 43_000_000_000, cost: 2709 }, '¥'), core.MESSAGES_ZH.tokens)
  assert.match(text(card.children[0]), /¥0\.063\/M/)
})

test('Given 多币种规则 When 渲染 Then 单价沿用全局货币符号', () => {
  const card = cardByLabel(renderCards({ ...BASE_STATS, tokens: 1_000_000, cost: 1.5 }, '$'), core.MESSAGES_ZH.tokens)
  assert.match(text(card.children[0]), /\$1\.500\/M/)
})

test('Given 未配置定价或零用量 When 渲染 Then 不渲染单价小字', () => {
  const unpriced = cardByLabel(renderCards(BASE_STATS), core.MESSAGES_ZH.tokens)
  assert.doesNotMatch(text(unpriced), /\/M$/)
  const zeroTokens = cardByLabel(renderCards({ ...BASE_STATS, tokens: 0, cost: 0 }, '¥'), core.MESSAGES_ZH.tokens)
  assert.doesNotMatch(text(zeroTokens), /\/M$/)
})

test('Given 中英文案 When 读取单价口径键 Then 两侧均已定义', () => {
  assert.equal(typeof core.MESSAGES_ZH.unitPriceHint, 'string')
  assert.equal(typeof core.MESSAGES_EN.unitPriceHint, 'string')
})
