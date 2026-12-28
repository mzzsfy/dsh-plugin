import test from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_SOURCE, CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const nodes = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flatMap(nodes)]
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
const OTHER = core.OTHER_MODEL
const slot = {
  day: '2026-10-28', total: 16000, byModel: { 'p/a': 1000, 'p/b': 9000, [OTHER]: 6000 },
  otherByModel: { 'p/c': 2000, 'p/d': 4000 }, cost: 12,
  byCostModel: { 'p/a': 2, 'p/b': 9, [OTHER]: 1 }, otherCostByModel: { 'p/c': 0.75, 'p/d': 0.25 },
  cacheHit: 3000, cacheMiss: 1000, speed: 12, ttft: 300,
}

function fixture({ money = false, costDisplay = true, currency = '¥', lang = 'zh', data = [slot] } = {}) {
  let factory, cursor = 0
  const states = [], refs = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x != null && x !== false) }),
    memo: fn => fn, useId: () => 'trend-test',
    useState(seed) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof seed === 'function' ? seed() : seed
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useRef(seed) { const i = cursor++; return refs[i] ??= { current: seed } },
    useEffect: fn => fn(), useLayoutEffect() {}, useMemo: fn => fn(), useCallback: fn => fn,
  }
  const window = { __ModuleLoader__: { load: entry => { factory = entry.factory } } }
  const document = {
    querySelector: () => ({}),
    createElement: () => ({ setAttribute() {}, set textContent(_value) {} }),
    head: { appendChild() {} },
  }
  const source = CLIENT_SOURCE.replace("inject: ['slots', 'locale', 'configForms'],", "__test: { TrendChart, TipBody }, inject: ['slots', 'locale', 'configForms'],")
  new Function('window', 'localStorage', 'document', 'ResizeObserver', source)(window, null, document, class { observe() {} })
  const mod = factory(name => name === 'react' ? React : {})
  const { TrendChart, TipBody } = mod.__test
  mod.apply({
    effect: fn => fn(),
    locale: { register() {} },
    slots: { inject() {}, register() {} },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ value: { statsLine: { costDisplay } } }),
        subscribe: () => () => {},
        mutate: async () => true,
      }),
    },
  })
  let tree
  const props = {
    title: 'trend', notes: [], slots: data, tipSlots: data, modelOrder: ['p/a', 'p/b', OTHER],
    visibleKeys: null, setVisibleKeys: keys => { props.visibleKeys = keys },
    colorFor: () => 'currentColor', labelFor: key => key, labelMinPitch: 60,
    legendModels: [], money, costCurrency: currency, t: core.createTranslator(lang === 'en' ? core.MESSAGES_EN : core.MESSAGES_ZH),
  }
  const render = () => {
    cursor = 0
    props.slots = props.money ? core.costSlotsOf(props.tipSlots) : props.tipSlots
    tree = TrendChart(props)
    return tree
  }
  const tipNode = () => nodes(tree).find(n => n.type?.name === 'TipBody')
  const tipBody = () => { const node = tipNode(); return node ? TipBody(node.props) : null }
  const tip = () => tipBody()
  const rows = () => nodes(tipBody())
    .filter(n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('ud-tip-item'))
    .map((item) => {
      const label = nodes(item).find(n => n.props?.className === 'ud-tip-label')
      const value = nodes(item).find(n => n.props?.className === 'ud-tip-value')
      return `${text(label)}: ${text(value)}`
    })
  const hover = (index = 0) => {
    const rect = { left: 10, top: 10, width: 20, height: 20 }
    nodes(tree).filter(n => n.props.className === 'ud-bar-hit')[index]
      .props.onMouseEnter({ currentTarget: { getBoundingClientRect: () => rect } })
    render()
  }
  const select = (key, ctrl = false) => {
    nodes(tree).find(n => n.type?.name === 'Legend').props.onItem(key, ctrl)
    render()
  }
  const rpmToggle = tree => {
    const legend = nodes(tree).find(n => n.type?.name === 'Legend')
    return nodes(legend.type(legend.props)).find(n => n.props.role === 'button' && text(n) === '平均 RPM')
  }
  const rpmToggleOf = () => rpmToggle(tree)
  const toggleRpm = (ctrl) => {
    const props = rpmToggleOf().props
    if (ctrl && props.onItem) props.onItem('avgRpm', true)
    else if (props.onClick) props.onClick({ ctrlKey: ctrl })
    else props.onKeyDown({ key: 'Enter', preventDefault() {} })
    render()
  }
  const selectRpm = () => toggleRpm(false)
  const selectRpmWithCtrl = () => toggleRpm(true)
  render()
  return { hover, select, rows, tree: () => tree, tip: () => text(tipBody()), selectRpm, selectRpmWithCtrl, update: changes => { Object.assign(props, changes); render() } }
}

test('Given 金额视图 When 悬浮 Then 总计、模型与其他子项均按费用降序', () => {
  const f = fixture({ money: true }); f.hover()
  assert.deepEqual(f.rows().slice(0, 6), ['估算费用: ≈ ¥12.00', 'p/b: ≈ ¥9.00', 'p/a: ≈ ¥2.00', '其他: ≈ ¥1.00', 'p/c: ≈ ¥0.75', 'p/d: ≈ ¥0.25'])
  assert.doesNotMatch(f.tip(), /16,000|9,000|6,000/)
})

test('Given Token 视图 When 悬浮 Then 模型按 Token 降序且其他子项按 Token 降序紧随其他行', () => {
  const f = fixture(); f.hover()
  assert.deepEqual(f.rows().slice(0, 6), [
    '总用量: 16,000 tok', 'p/b: 9,000 tok', '其他: 6,000 tok', 'p/d: 4,000 tok', 'p/c: 2,000 tok', 'p/a: 1,000 tok',
  ])
})

test('Given 金额视图 When 其他聚合费用高于部分模型 Then 其他行按聚合金额排位且子项紧随', () => {
  const data = [{
    ...slot,
    byCostModel: { 'p/a': 1, 'p/b': 9, [OTHER]: 5 },
    otherCostByModel: { 'p/c': 4, 'p/d': 3 },
  }]
  const f = fixture({ money: true, data }); f.hover()
  assert.deepEqual(f.rows().slice(1, 6), [
    'p/b: ≈ ¥9.00', '其他: ≈ ¥5.00', 'p/c: ≈ ¥4.00', 'p/d: ≈ ¥3.00', 'p/a: ≈ ¥1.00',
  ])
})

test('Given 槽内部分模型未定价 When 金额视图悬浮 Then 缺金额模型排后且其他子项紧随其他行', () => {
  const data = [{
    ...slot,
    cost: 3,
    byCostModel: { 'p/a': 2, [OTHER]: 1 },
    otherCostByModel: { 'p/c': 0.75 },
  }]
  const f = fixture({ money: true, data }); f.hover()
  assert.deepEqual(f.rows().slice(0, 6), [
    '估算费用: ≈ ¥3.00', 'p/a: ≈ ¥2.00', '其他: ≈ ¥1.00', 'p/c: ≈ ¥0.75', 'p/d: —', 'p/b: —',
  ])
})

test('Given Token 视图 When 单选模型 Then 总计、费用、均价仅包含可见模型', () => {
  const f = fixture(); f.hover(); f.select('p/a')
  assert.deepEqual(f.rows(), ['所选用量: 1,000 tok', 'p/a: 1,000 tok', '费用: ≈ ¥2.00', '均价: ¥2,000.000/M'])
})

test('Given 金额视图 When Ctrl 多选包含其他 Then 合计不重复计其他子项', () => {
  const f = fixture({ money: true }); f.hover(); f.select('p/a'); f.select(OTHER, true)
  assert.equal(f.rows()[0], '所选估算费用: ≈ ¥3.00')
  assert.doesNotMatch(f.tip(), /p\/b:/)
  assert.ok(f.rows().includes('均价: ¥428.571/M'))
})

for (const [key, label, value] of [['speed', '平均生成速度', '12 tok/s'], ['rate', '缓存命中率', '75.0%'], ['ttft', '首 token 延迟', '0.3秒']]) {
  test(`Given 仅选 ${key} 曲线 When 悬浮 Then 只有时段整体指标且不显示模型合计或费用`, () => {
    const f = fixture({ money: true }); f.hover(); f.select(key)
    assert.match(f.tip(), /时段整体指标/)
    assert.deepEqual(f.rows(), [`${label}: ${value}`])
  })
}

test('平均 RPM：只有各日请求次数时也有图例，选中后各日悬浮值独立于总次数', () => {
  const stats = { requests: 413281, timeZone: 'Asia/Shanghai', models: [{ model: 'p/a', tokens: 100 }], daily: [
    { ...slot, day: '2026-10-28', requests: 1440 }, { ...slot, day: '2026-10-29', requests: 4320 },
  ] }
  const data = core.groupStats(stats, new Date('2026-10-30T00:00:00Z')).daily
  const f = fixture({ data })
  const legend = nodes(f.tree()).find(n => n.type?.name === 'Legend')
  assert.match(text(legend.type(legend.props)), /首 token 延迟平均 RPM/)
  f.hover(0); assert.doesNotMatch(f.tip(), /平均 RPM/)
  f.selectRpm()
  f.hover(0); assert.ok(f.rows().includes('平均 RPM: 1'))
  f.hover(1); assert.ok(f.rows().includes('平均 RPM: 3'))
})

test('平均 RPM：小时和十分钟档按时段计算，当前截到宿主时钟，保留缺口和零值', () => {
  const now = new Date('2026-10-28T04:05:00Z')
  const zone = 'Asia/Shanghai'
  const points = (keys, coveredFrom) => core.groupPointSlots(keys.map(([day, requests]) => ({ ...slot, day, requests })),
    { timeZone: zone, coveredFrom }, now).daily.map(s => s.avgRpm)
  assert.deepEqual(points([['2026-10-28T11', 120], ['2026-10-28T12', 15], ['2026-10-28T13', 0]]), [2, 3, undefined])
  assert.deepEqual(points([['2026-10-28T11:30', 0], ['2026-10-28T11:40', 20], ['2026-10-28T11:50', 0], ['2026-10-28T12:00', 5]], '2026-10-28T11:40'), [undefined, 2, 0, 1])
  assert.deepEqual(points([['2026-10-28T11:30', 0]], ''), [undefined])
  const measured = [{ ...slot, requests: 30, avgRpm: 2 }, { ...slot, day: '2026-10-29', requests: 0 }]
  assert.deepEqual(core.groupStats({ models: [], daily: measured }).daily.map(s => s.avgRpm), [2, undefined])
})

test('平均 RPM：未预计算时按宿主时区计算重复小时中的已过分钟数和整天时长', () => {
  const timeZone = 'America/New_York'
  const now = new Date('2026-11-01T06:05Z')
  const minutes = core.groupPointSlots([{ ...slot, day: '2026-11-01T01:00', requests: 15 }], { timeZone }, now)
  assert.equal(minutes.daily[0].avgRpm, 1)
  const days = core.groupStats({ timeZone, models: [], daily: [{ ...slot, day: '2026-11-01', requests: 25 * 60 }] }, new Date('2026-11-02T05:00Z'))
  assert.equal(days.daily[0].avgRpm, 1)
  const skipped = core.groupPointSlots([{ ...slot, day: '2026-09-27T03:40', requests: 5 }], { timeZone: 'Pacific/Chatham' }, new Date('2026-09-27T00:00Z'))
  assert.equal(skipped.daily[0].avgRpm, 1)
})

test('平均 RPM：无模型用量和耗时的纯请求桶也可单独选择图例', () => {
  const now = new Date('2026-10-29T01:00Z'), timeZone = 'UTC'
  const groups = [
    core.groupStats({ timeZone, models: [], daily: [{ day: '2026-10-28', requests: 1440 }] }, now),
    core.groupPointSlots([{ day: '2026-10-28T12', requests: 60 }], { timeZone }, now),
    core.groupPointSlots([{ day: '2026-10-28T12:10', requests: 10 }], { timeZone }, now),
  ]
  for (const group of groups) {
    const f = fixture({ data: group.daily })
    f.update({ modelOrder: [] })
    const legend = nodes(f.tree()).find(n => n.type?.name === 'Legend')
    assert.match(text(legend.type(legend.props)), /平均 RPM$/)
    f.selectRpm()
    f.hover()
    assert.ok(f.rows().includes('平均 RPM: 1'))
  }
})

test('平均 RPM 可独立选中，金额视图保留读数，未覆盖的桶不连线，空闲显示零', () => {
  const data = [{ ...slot, avgRpm: 1.25 }, { ...slot, day: '2026-10-29' }, { ...slot, day: '2026-10-30', avgRpm: 0 }]
  const f = fixture({ money: true, data })
  assert.equal(f.rows().includes('平均 RPM: 1.25'), false)
  const legend = nodes(f.tree()).find(n => n.type?.name === 'Legend')
  assert.match(text(legend.type(legend.props)), /平均 RPM/)
  const toggle = nodes(legend.type(legend.props)).find(n => n.props.role === 'button' && text(n) === '平均 RPM')
  assert.equal(toggle.props.tabIndex, 0)
  assert.equal(toggle.props['aria-pressed'], false)
  f.selectRpm()
  f.hover()
  assert.deepEqual(f.rows(), ['平均 RPM: 1.25'])
  assert.equal(nodes(f.tree()).find(n => n.type === 'svg').props['aria-label'], '平均 RPM 趋势')
  assert.ok(nodes(f.tree()).some(n => n.type === 'text' && text(n) === 'RPM'))
  assert.doesNotMatch(nodes(f.tree()).find(n => n.type === 'path' && n.props.className?.includes('ud-trend--rpm')).props.d, /L/)
  assert.ok(nodes(f.tree()).some(n => n.type === 'circle'))
  f.hover(1)
  assert.equal(f.tip(), '')
  f.hover(2)
  assert.deepEqual(f.rows(), ['平均 RPM: 0'])
  const reset = fixture({ data: [{ ...slot, avgRpm: 1.25 }] })
  reset.hover(0)
  assert.equal(reset.rows().includes('平均 RPM: 1.25'), false)
  reset.selectRpm()
  reset.hover()
  assert.equal(reset.rows().at(-1), '平均 RPM: 1.25')
  reset.selectRpmWithCtrl()
  assert.match(reset.rows().at(-1), /平均 RPM/)
  reset.selectRpm()
  reset.hover(0)
  assert.equal(reset.rows().includes('平均 RPM: 1.25'), false)
  reset.selectRpmWithCtrl()
  reset.selectRpmWithCtrl()
  reset.selectRpm()
  reset.selectRpmWithCtrl()
  reset.selectRpmWithCtrl()
  reset.hover()
  assert.equal(reset.rows().at(-1), '平均 RPM: 1.25')
})

test('平均 RPM 曲线可与模型叠加并跟随英文文案', () => {
  const empty = fixture({ lang: 'en' })
  empty.hover()
  assert.equal(empty.rows().includes('Avg RPM:'), false)
  const f = fixture({ lang: 'en', data: [{ ...slot, avgRpm: 1.5 }, { ...slot, day: '2026-10-29', avgRpm: 2 }] })
  const rpmPath = () => nodes(f.tree()).find(n => n.type === 'path' && n.props.className?.includes('ud-trend--rpm'))
  assert.equal(rpmPath(), undefined)
  f.select('p/a'); f.hover()
  assert.equal(rpmPath(), undefined, '切换模型图表仍以已生效图例为准')
  assert.ok(!f.rows().some(row => row.startsWith('Avg RPM:')))
  assert.match(f.tip(), /p\/a/)
  const testRpm = fixture({ lang: 'en', data: [{ ...slot, avgRpm: 1.5 }, { ...slot, day: '2026-10-29', avgRpm: 2 }] })
  testRpm.select('avgRpm', true)
  testRpm.select('avgRpm')
  testRpm.select('avgRpm', true)
  testRpm.hover()
  assert.match(testRpm.rows().join(' | '), /Avg RPM: 1\.5/)
  assert.ok(nodes(testRpm.tree()).some(n => n.type === 'path' && n.props.className?.includes('ud-trend--rpm')))
})

test('Given 有其他付费槽和零费用模型 When 在金额视图选择零费用模型 Then 保留零费用读数', () => {
  const data = [{ ...slot, byCostModel: { ...slot.byCostModel, 'p/a': 0 }, cost: 10 }]
  const f = fixture({ money: true, data }); f.hover(); f.select('p/a')
  assert.deepEqual(f.rows(), ['所选估算费用: ≈ ¥0.00', 'p/a: ≈ ¥0.00'])
})

test('Given 当前槽中选中模型没有用量 When 悬浮 Then 不展示隐藏模型总计或空提示', () => {
  const f = fixture({ data: [{ ...slot, byModel: { ...slot.byModel, 'p/a': 0 } }] }); f.hover(); f.select('p/a')
  assert.equal(f.tip(), '')
})

test('Given 辅助费用偏好关闭 When 切换金额视图 Then 主金额读数仍展示并响应货币变化', () => {
  const f = fixture({ costDisplay: false }); f.hover(); f.select('p/a')
  assert.deepEqual(f.rows(), ['所选用量: 1,000 tok', 'p/a: 1,000 tok'])
  f.update({ money: true, costCurrency: '$' })
  assert.deepEqual(f.rows(), ['所选估算费用: ≈ $2.00', 'p/a: ≈ $2.00', '均价: $2,000.000/M'])
})

test('Given 悬浮时间桶 When 切换到不含该桶的窗口 Then 清除提示而不复用数组下标', () => {
  const f = fixture(); f.hover()
  f.update({ tipSlots: [{ ...slot, day: '2026-10-27' }] })
  assert.equal(f.tip(), '')
})

test('Given 悬浮时间桶 When 窗口前插时间桶 Then 提示仍绑定原时间桶', () => {
  const f = fixture(); f.hover()
  f.update({ tipSlots: [{ ...slot, day: '2026-10-27' }, slot] })
  assert.match(f.tip(), /^2026-10-28/)
})

test('Given 英文金额视图 When 单选模型 Then 使用英文费用标签及当前货币', () => {
  const f = fixture({ money: true, lang: 'en', currency: '$' }); f.hover(); f.select('p/a')
  assert.equal(f.rows()[0], 'Selected estimated cost: ≈ $2.00')
})

for (const [key, label, value] of [['speed', '平均生成速度', '0 tok/s'], ['ttft', '首 token 延迟', '0秒']]) {
  test(`Given 只有 timing 的时间桶 When 仅选 ${key} Then 零值指标仍显示提示`, () => {
    const timing = { ...slot, total: 0, byModel: {}, cost: 0, byCostModel: {}, cacheHit: 0, cacheMiss: 0, speed: 0, ttft: 0 }
    const f = fixture({ data: [timing] }); f.select(key); f.hover()
    assert.deepEqual(f.rows(), [`${label}: ${value}`])
  })
}

for (const key of ['speed', 'ttft', 'rate']) {
  test(`Given 所选 ${key} 在当前桶没有数据 When 悬浮 Then 不显示空指标提示`, () => {
    const emptyMetrics = { ...slot, day: '2026-10-27', speed: undefined, ttft: undefined, cacheHit: 0, cacheMiss: 0 }
    const f = fixture({ data: [emptyMetrics, slot] }); f.select(key); f.hover()
    assert.equal(f.tip(), '')
  })
}

test('Given 单选旧模型 When 新窗口不含该模型 Then 恢复默认可见模型且能继续单选', () => {
  const f = fixture(); f.select('p/a'); f.hover()
  f.update({ tipSlots: [{ ...slot, total: 100, byModel: { 'p/z': 100 }, cost: 1, byCostModel: { 'p/z': 1 } }], modelOrder: ['p/z'] })
  assert.ok(f.rows().includes('p/z: 100 tok'))
  assert.equal(f.rows()[0], '总用量: 100 tok')
  f.select('p/z')
  assert.ok(f.rows().includes('p/z: 100 tok'))
})

test('Given 单选速度 When 新窗口没有速度 Then 恢复可用模型', () => {
  const f = fixture(); f.select('speed'); f.hover()
  f.update({ tipSlots: [{ ...slot, speed: undefined }] })
  assert.ok(f.rows().includes('p/a: 1,000 tok'))
  assert.doesNotMatch(f.tip(), /平均生成速度:/)
})

test('Given 小时桶悬浮 When 切到分钟桶 Then 旧提示清除且新提示显示分钟桶数据', () => {
  const f = fixture({ data: [{ ...slot, day: '2026-10-28T12' }] }); f.hover()
  f.update({ tipSlots: [{ ...slot, day: '2026-10-28T12:10' }] })
  assert.equal(f.tip(), '')
  f.hover()
  assert.match(f.tip(), /^2026-10-28T12:10/)
})

test('Given 单选模型在新窗口全部失效 When 返回原窗口 Then 保持默认显示而不复活旧单选', () => {
  const f = fixture(); f.select('p/a'); f.hover()
  f.update({ tipSlots: [{ ...slot, total: 100, byModel: { 'p/z': 100 }, cost: 1, byCostModel: { 'p/z': 1 } }], modelOrder: ['p/z'] })
  f.update({ tipSlots: [slot], modelOrder: ['p/a', 'p/b', OTHER] })
  assert.equal(f.rows()[0], '总用量: 16,000 tok')
  assert.ok(f.rows().includes('p/b: 9,000 tok'))
})

test('Given 多选中部分模型在新窗口失效 When 返回原窗口 Then 只保留未失效的选择', () => {
  const f = fixture(); f.select('p/a'); f.select('p/b', true); f.hover()
  f.update({ tipSlots: [{ ...slot, total: 1000, byModel: { 'p/a': 1000 }, cost: 2, byCostModel: { 'p/a': 2 } }], modelOrder: ['p/a'] })
  f.update({ tipSlots: [slot], modelOrder: ['p/a', 'p/b', OTHER] })
  assert.equal(f.rows()[0], '所选用量: 1,000 tok')
  assert.doesNotMatch(f.tip(), /p\/b:/)
})

test('Given 未配置费用 When 悬浮 Token 视图 Then 只展示用量及有效曲线', () => {
  const { cost, byCostModel, otherCostByModel, ...unpriced } = slot
  const f = fixture({ data: [unpriced] }); f.select('p/a'); f.hover()
  assert.deepEqual(f.rows(), ['所选用量: 1,000 tok', 'p/a: 1,000 tok'])
})

test('Given 未定价槽 When 金额视图悬浮 Then 费用显示占位而不冒充 ¥0.00', () => {
  const { cost, byCostModel, otherCostByModel, ...unpriced } = slot
  const f = fixture({ money: true, data: [unpriced] }); f.hover()
  assert.deepEqual(f.rows().slice(0, 2), ['估算费用: —', 'p/a: —'])
  assert.doesNotMatch(f.tip(), /¥0\.00/)
})

test('Given 槽内部分模型未定价 When 金额视图悬浮 Then 已定价给金额、未定价给占位', () => {
  const data = [{
    ...slot,
    cost: 3,
    byCostModel: { 'p/a': 2, [OTHER]: 1 },
    otherCostByModel: { 'p/c': 0.75 },
  }]
  const f = fixture({ money: true, data }); f.hover()
  const rows = f.rows()
  assert.equal(rows[0], '估算费用: ≈ ¥3.00')
  assert.ok(rows.includes('p/b: —'))
  assert.ok(rows.includes('p/c: ≈ ¥0.75'))
  assert.ok(rows.includes('p/d: —'))
  assert.doesNotMatch(f.tip(), /p\/b: ≈ ¥0\.00|p\/d: ≈ ¥0\.00/)
})
