// 最近请求详情派生值:token 合计、速度、费用与窗口均值。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

const {
  requestTotalTokens,
  requestSpeedReading,
  createTranslator,
  MESSAGES_ZH,
  requestCostOf,
  summarizeRequests,
  requestTtftAverageSeconds,
  formatRequestRowModel,
  formatRequestCost,
} = core

const row = (extra = {}) => ({
  turn: 0,
  step: 0,
  startedAt: 1000,
  firstTokenTime: 3000,
  completedAt: 8000,
  ttftMs: 2000,
  decodeMs: 5000,
  streamSpanMs: 5000,
  streamOutputTokens: 40,
  streamSampleReason: null,
  elapsedMs: 7000,
  reportedOutputTokens: 40,
  attempts: 1,
  model: 'deepseek/deepseek-chat',
  usage: {
    uncachedInputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
  },
  ...extra,
})

const rules = [{
  model: 'deepseek/*',
  currency: '¥',
  price: { input: 2, output: 10, cacheRead: 1, cacheWrite: 3 },
  conditions: [],
}]

test('Given 四桶用量 When 求总 token Then 四项相加', () => {
  assert.equal(requestTotalTokens(row()), 165)
  assert.equal(requestTotalTokens(row({ usage: null })), null)
  assert.equal(requestTotalTokens(row({ usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } })), 0)
})

const t = createTranslator(MESSAGES_ZH)
const requestTableColumns = new Function(`return ${CLIENT_BODY.match(/const REQUEST_TABLE_COLUMNS = (\[[^\]]+\])/)?.[1]}`)()

function renderModal(view, rules = []) {
  const source = CLIENT_BODY.match(/^    function RequestDetailsModal\([\s\S]*?^    }/m)[0]
  const formatters = CLIENT_BODY.match(/^    const request(?:Cost|Duration|Token)Text = .+$/gm).join('\n')
  const h = (type, props, ...children) => typeof type === 'function'
    ? type({ ...props, children })
    : { type, props, children: children.flat(Infinity).filter(Boolean) }
  const noop = () => {}
  const modal = new Function(...Object.keys(core), 'h', 'useState', 'useEffect', 'useRef', 'HintText', 'Icon', 'ICONS', 'REQUEST_TABLE_COLUMNS', 'cx',
    `${formatters}\n${source}\nreturn RequestDetailsModal`)(...Object.values(core), h, (init) => [typeof init === 'function' ? init() : init, noop], noop, () => ({}),
    ({ tag, children, ...props }) => h(tag, props, ...children), () => null, {}, requestTableColumns, (...classes) => classes.filter(Boolean).join(' '))
  return modal({ view, rules, t })
}

const treeNodes = (tree) => typeof tree === 'object' && tree ? [tree, ...tree.children.flatMap(treeNodes)] : []
const textOf = (node) => typeof node === 'string' ? node : (node?.children ?? []).map(textOf).join('')

function renderSummary(rows) {
  return treeNodes(renderModal({ rows })).filter((node) => node.props?.className === 'ud-request-metric')
}

function requestTable(view, rules = []) {
  const table = treeNodes(renderModal(view, rules)).find((node) => node.props?.className === 'ud-request-table')
  const thead = table.children.find((node) => node.type === 'thead')
  const tbody = table.children.find((node) => node.type === 'tbody')
  const headers = thead.children[0].children.map(textOf)
  const rows = tbody.children
  const cellNode = (row, label) => row.children[headers.indexOf(label)]
  return { headers, rows, cellNode, cell: (row, label) => textOf(cellNode(row, label)) }
}

test('Given 带用量的已完成请求 When 渲染列表 Then 用时与命中率直接显示在各行', () => {
  const { headers, rows, cell } = requestTable({ rows: [row()] })
  assert.deepEqual(headers, ['#', '时间', '模型', '首字', '用时', '命中率', '速度', '输出', '总 Token', '预估'])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].children.length, headers.length)
  assert.equal(cell(rows[0], '首字'), '2秒')
  assert.equal(cell(rows[0], '用时'), '7秒')
  assert.equal(cell(rows[0], '命中率'), '16.0%')
})

test('Given 请求缺用量或时长 When 渲染列表 Then 用时与命中率显示占位', () => {
  const { rows, cell } = requestTable({ rows: [row({ usage: null, elapsedMs: null })] })
  assert.equal(cell(rows[0], '用时'), '—')
  assert.equal(cell(rows[0], '命中率'), '—')
})

test('Given 无完成行且有生成中请求 When 渲染列表 Then 首行显示实时用时与带估算标记的命中率', () => {
  const current = {
    turn: 9,
    step: 3,
    startTime: 7_500,
    firstTokenTime: null,
    model: 'deepseek/deepseek-chat',
    usage: { uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 5 },
  }
  const realNow = Date.now
  Date.now = () => 10_000
  const { headers, rows, cell, cellNode } = (() => {
    try {
      return requestTable({ rows: [], open: current })
    } finally {
      Date.now = realNow
    }
  })()
  assert.equal(headers.includes('状态'), false, '状态列对所有完成行恒为「完成」，应从列表移除')
  const live = rows.find((node) => String(node.props?.className).includes('ud-request-row--live'))
  assert.equal(live.children.length, headers.length)
  assert.equal(cell(live, '用时'), '2.5秒')
  assert.equal(cellNode(live, '用时').props.title, '2.5秒')
  assert.equal(cellNode(live, '用时').props['aria-label'], '生成中 2.5秒')
  assert.equal(cell(live, '命中率'), '~16.0%')
})

test('Given 空列表 When 渲染列表 Then 占位行跨满全部列', () => {
  const { headers, rows } = requestTable({ rows: [] })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].children[0].props.colSpan, headers.length)
})

test('最近请求的六张汇总卡分别提示统计口径，速度显示可信样本数', () => {
  const cards = renderSummary([row()])
  const expected = [
    ['平均用时', /开始到完成/], ['全程吞吐', /输出 token 总数除以全程用时总和/],
    ['首字', /首个输出/], ['速度', /首末输出的时间间隔.*输出量、接收时序和分布.*可信请求数 \/ 已完成请求数。不可信请求使用加权算法进行平均。$/],
    ['平均 Token', /四项/], ['平均预估', /已匹配定价/],
  ]
  assert.equal(cards.length, expected.length)
  for (const [index, [label, hint]] of expected.entries()) {
    assert.equal(cards[index].children[0].children[0], label)
    assert.match(cards[index].props.text, hint)
    assert.equal(cards[index].props.tipClassName, 'ud-request-metric-hint')
  }
  // 可信计数跟在标题「速度」后面同一行,读数行只留速度本身
  assert.equal(cards[3].children[0].children.length, 2)
  assert.equal(cards[3].children[0].children[1].children[0], '1/1可信')
  assert.equal(cards[3].children[0].children[1].props.className, 'ud-request-metric-detail')
  assert.equal(cards[3].children[1].children[0], '8 tok/s')
})

test('详情速度只给低可信估值添加星号与说明，缺数据时显示占位', () => {
  assert.deepEqual(requestSpeedReading(row(), t), { text: '8 tok/s', hint: null })
  assert.deepEqual(requestSpeedReading(row({ streamOutputTokens: null, reportedOutputTokens: null }), t), { text: '—', hint: null })
  assert.deepEqual(requestSpeedReading(row({ streamSpanMs: 0, elapsedMs: null }), t), { text: '—', hint: null })
  assert.equal(requestSpeedReading(row({ streamOutputTokens: 190, streamSpanMs: 500 }), t).text, '380 tok/s')
  const single = row({ streamSpanMs: 0, streamOutputTokens: null, elapsedMs: 2000, reportedOutputTokens: 200, streamSampleReason: 'concentrated' })
  assert.deepEqual(requestSpeedReading(single, t), {
    text: '100 tok/s', hint: '此速度仅供参考，偏差可能较大。原因：输出集中到达。 按请求全程用时估算。',
  })
})

test('可信 100 tok/s 与偏离超过五倍的集中流一起汇总，集中流乘以 0.1', () => {
  const burst = row({ streamSpanMs: 150, streamOutputTokens: 250, streamSampleReason: 'concentrated', usage: { outputTokens: 500 } })
  const normal = row({ streamSpanMs: 3000, streamOutputTokens: 300, usage: { outputTokens: 300 } })
  assert.equal(requestSpeedReading(burst, t).text, '1667 tok/s')
  assert.equal(requestSpeedReading(normal, t).text, '100 tok/s')
  assert.match(requestSpeedReading(burst, t).hint, /偏差可能较大.*输出集中到达/)
  const summary = summarizeRequests([normal, burst], [])
  assert.ok(Math.abs(summary.speed - 325 / 3.015) < 1e-9)
  assert.equal(summary.speedSampleCount, 1)
  assert.equal(summary.outputTokens, 400)
})

test('低可信请求各按同模型可信均速计算权重，模型无可信样本时用窗口可信均速', () => {
  const sample = (model, tokens, ms, reason = null) => row({
    model, streamOutputTokens: tokens, streamSpanMs: ms, streamSampleReason: reason,
  })
  const rows = [
    sample('a/model', 90, 1000), sample('a/model', 310, 3000), sample('b/model', 2000, 2000),
    sample('a/model', 100, 1000, 'concentrated'), sample('b/model', 100, 1000, 'concentrated'),
    sample('c/model', 400, 1000, 'concentrated'),
  ]
  const expected = (2400 + 50 + 10 + 200) / (6 + 0.5 + 0.1 + 0.5)
  assert.ok(Math.abs(summarizeRequests(rows, []).speed - expected) < 1e-9)
  assert.ok(Math.abs(summarizeRequests([...rows].reverse(), []).speed - expected) < 1e-9)
  const speedCard = renderSummary(rows)[3]
  assert.equal(speedCard.children[1].children[0], '375 tok/s')
  assert.equal(speedCard.children[0].children[1].children[0], '3/6可信')
})

test('对数权重使均速接近舍入边界时，详情与底栏按同一投影顺序汇总', () => {
  const rows = [
    row({ streamOutputTokens: 16.8 - Number.EPSILON * 16, streamSpanMs: 1000 }),
    row({ streamOutputTokens: 483, streamSpanMs: 1000, streamSampleReason: 'concentrated' }),
    row({ streamOutputTokens: 3, streamSpanMs: 1000, streamSampleReason: 'small' }),
  ]
  const dockReading = core.requestSpeedText(core.summarizeRequestSpeed(rows).speed)
  assert.equal(renderSummary(rows)[3].children[1].children[0], dockReading)
})

for (const [ratio, weight] of [[1.25, 0.5], [1.5, 0.5], [Math.sqrt(1.5 * 5), 0.3], [5, 0.1], [8, 0.1]]) {
  test(`可信基准 100、偏离 ${ratio} 倍时，两侧低可信样本的权重均为 ${weight}`, () => {
    const normal = row({ streamSpanMs: 1000, streamOutputTokens: 100 })
    for (const multiplier of [ratio, 1 / ratio]) {
      const speed = 100 * multiplier
      const suspect = row({ streamSpanMs: 1000, streamOutputTokens: speed, streamSampleReason: 'concentrated' })
      const expected = (100 + speed * weight) / (1 + weight)
      assert.ok(Math.abs(summarizeRequests([normal, suspect], []).speed - expected) < 1e-9)
    }
  })
}

test('没有可信样本时按逐条速度中位数计算偏离，缺量不参与', () => {
  const burst = row({ streamSpanMs: 500, streamOutputTokens: 100, streamSampleReason: 'concentrated' })
  const single = row({ streamSpanMs: 0, streamOutputTokens: null, streamSampleReason: 'concentrated', elapsedMs: 2000, reportedOutputTokens: 200 })
  const missing = row({ streamOutputTokens: null, streamSampleReason: 'usage', reportedOutputTokens: null })
  const summary = summarizeRequests([burst, single, missing], [])
  assert.equal(summary.speed, 120)
  assert.equal(summary.speedSampleCount, 0)
  assert.equal(summary.speedFallbackCount, 2)
  assert.equal(summarizeRequests([missing], []).speed, null)
})

test('全程吞吐配对显式零输出和成功重试，缺量仅参与平均耗时', () => {
  const summary = summarizeRequests([
    row({ elapsedMs: 1000, reportedOutputTokens: 200, attempts: 2, streamOutputTokens: null }),
    row({ elapsedMs: 3000, reportedOutputTokens: 0 }),
    row({ elapsedMs: 2000, reportedOutputTokens: null }),
    row({ elapsedMs: null, reportedOutputTokens: 999 }),
  ], [])
  assert.equal(summary.throughput, 50)
  assert.equal(summary.averageElapsedMs, 2000)
})

test('Given 命中规则 When 求费用 Then 四桶分别计价且保留命中规则', () => {
  const cost = requestCostOf(row(), rules)
  assert.equal(cost.total, (100 * 2 + 40 * 10 + 20 * 1 + 5 * 3) / 1_000_000)
  assert.equal(cost.rule.model, 'deepseek/*')
  assert.equal(cost.rule.currency, '¥')
  assert.equal(requestCostOf(row({ model: null }), rules), null)
  assert.equal(requestCostOf(row(), null), null)
})

test('Given 请求只命中拓展表达式 When 求费用 Then 返回同一规则对象', () => {
  const extended = { ...rules[0], model: 'other/*', extraModels: ['deepseek/*'] }
  assert.equal(requestCostOf(row(), [extended]).rule, extended)
})

test('请求跨越分时边界时，按开始时刻选择实际费率，分别保留免费与未定价', () => {
  const peak = { model: 'p/abcd', currency: '¥', conditions: [{ kind: 'dailyWindow', from: '09:00', to: '09:59' }],
    price: { input: 0, output: 2, cacheRead: 3, cacheWrite: 4 } }
  const first = { ...peak, model: 'p/a*cd', conditions: [], price: { ...peak.price, input: 7 } }
  const tied = { ...first, model: 'p/ab*d', price: { ...first.price, input: 8 } }
  const prices = [first, tied, peak]
  const at = (hour, minute) => new Date(2026, 10, 24, hour, minute).getTime()
  const request = row({ model: 'p/abcd', startedAt: at(9, 59), completedAt: at(10, 0),
    usage: { uncachedInputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 } })
  const inside = requestCostOf(request, prices)
  assert.equal(inside.rule, peak)
  assert.equal(inside.total, 9)
  const outside = requestCostOf({ ...request, startedAt: at(10, 0) }, prices)
  assert.equal(outside.rule, first)
  assert.equal(outside.total, 16)
  assert.equal(requestCostOf({ ...request, usage: { uncachedInputTokens: 1_000_000 } }, prices).total, 0)
  assert.equal(requestCostOf({ ...request, model: 'q/abcd' }, prices), null)
})

test('Given 两条请求 When 汇总 Then 首字用均值、速度用加权、费用只统计已定价行', () => {
  const summary = summarizeRequests([
    row({ ttftMs: 1000, streamSpanMs: 2000, streamOutputTokens: 90, usage: { uncachedInputTokens: 0, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
    row({ step: 1, ttftMs: 3000, streamSpanMs: 6000, streamOutputTokens: 180, usage: { uncachedInputTokens: 0, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
    row({ step: 2, model: null, ttftMs: null, streamSpanMs: null, streamOutputTokens: null, reportedOutputTokens: null, usage: { uncachedInputTokens: 0, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
  ], rules)
  assert.equal(summary.count, 3)
  assert.equal(summary.ttftMs, 2000)
  assert.equal(summary.speed, 270 / 8)
  assert.equal(summary.totalTokens, (100 + 200 + 900) / 3)
  assert.equal(summary.pricedCount, 2)
  assert.equal(summary.unpricedCount, 1)
  assert.equal(summary.cost, ((100 * 10 + 200 * 10) / 1_000_000) / 2)
})

test('Given 微观费用 When 格式化 Then 小于一分的金额保留足够有效位', () => {
  assert.equal(formatRequestCost(0.000003, '¥'), '≈¥0.000003')
  assert.equal(formatRequestCost(0.005, '¥'), '≈¥0.0050')
  assert.equal(formatRequestCost(1.2, '¥'), '≈¥1.20')
  assert.equal(formatRequestCost(0.01, '¥', true), '≥¥0.01')
  assert.equal(formatRequestCost(null, '¥'), '—')
})

test('Given 12 条带首字请求 When 取最近 10 次平均 Then 只平均最后 10 条并保留一位小数', () => {
  const rows = Array.from({ length: 12 }, (_, index) => row({ step: index, ttftMs: (index + 1) * 1000 }))
  // 最后 10 条为 3~12 秒,算术平均 7.5 秒
  assert.equal(requestTtftAverageSeconds(rows), 7.5)
  assert.equal(requestTtftAverageSeconds([row({ ttftMs: 1200 }), row({ ttftMs: null }), row({ ttftMs: 3450 })]), 2.3)
  assert.equal(requestTtftAverageSeconds([]), null)
  assert.equal(requestTtftAverageSeconds([row({ ttftMs: null })]), null)
})

test('Given 模型引用 When 展示短名 Then 去掉 provider 前缀', () => {
  assert.equal(formatRequestRowModel('deepseek/deepseek-chat'), 'deepseek-chat')
  assert.equal(formatRequestRowModel('solo'), 'solo')
  assert.equal(formatRequestRowModel(null), '—')
})
