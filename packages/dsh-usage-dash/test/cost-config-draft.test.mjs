// 护栏卡与计费周期卡:未点保存不得写宿主。两个组件真实挂载,useState 按取值顺序寻址,
// fetch 用桩接住写请求,断言「改动后无写请求」与「点保存才写一次」。
import test from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_SOURCE } from './client-eval.mjs'

const INJECT_HOOK = "      inject: ['slots', 'locale', 'configForms'],"
const flush = () => new Promise((resolve) => setImmediate(resolve))
const textOf = (node) => (typeof node === 'string'
  ? node
  : Array.isArray(node) ? node.map(textOf).join('') : (node?.children ?? []).map(textOf).join(''))
const walk = (node, found = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) { node.forEach((child) => walk(child, found)); return found }
  found.push(node)
  walk(node.children, found)
  return found
}
const byName = (node, name) => walk(node).filter((n) => n.type?.name === name)
// 折叠外壳是函数组件,展开后再按组件名就地渲染其 body
const expandFolds = (node) => (Array.isArray(node)
  ? node.map(expandFolds)
  : node && typeof node === 'object'
    ? { ...node, children: node.type?.name === 'SectionFold'
        ? [...(node.children ?? []), node.type({ ...node.props, children: [] })]
        : expandFolds(node.children) }
    : node)
// 按字段标签找控件;表单字段用 <label> 包住控件,组件外的 label 不带控件时按键位标签兜底
const labeled = (node, label) => {
  const field = walk(node).find((n) => n.type === 'label'
    && textOf(n).includes(label) && walk(n).some((c) => c.type === 'input' || c.type === 'select'))
  if (field) return walk(field).find((c) => c.type === 'input' || c.type === 'select')
  return walk(node).find((n) => (n.type === 'input' || n.type === 'select') && n.props['aria-label'] === label)
}
const buttonText = (node, label) => walk(node).find((n) => n.type === 'button' && textOf(n) === label)
const finance = {
  config: { warnRatio: 0.8, daily: { limit: 10, action: 'warn' }, monthly: { limit: 100, action: 'block' }, degradeModel: 'p/small', notify: true },
  status: { budgets: [] },
}
const cyclePayload = { config: { kind: 'monthly', startDay: 15, days: 30 }, window: { from: '2026-10-15', to: '2026-11-16' } }

function fixture({ budget = () => finance, toast = { show() {} } } = {}) {
  const posts = [], effects = []
  // current[hookIndex] 回放本轮渲染取到的值;取多一个就会错位,由用例里的状态断言兜底
  let component, current = [], hookIndex = 0
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((x) => x != null && x !== false) }),
    memo: (fn) => fn,
    Fragment: 'fragment',
    useId: () => 'fixture',
    useState(seed) {
      const store = current[hookIndex] ??= { value: seed }
      hookIndex += 1
      if (!store.set) store.set = (next) => { store.value = typeof next === 'function' ? next(store.value) : next }
      return [store.value, store.set]
    },
    useRef: (seed) => ({ current: seed }),
    useEffect: (fn) => { effects.push(fn) },
    useLayoutEffect: (fn) => { effects.push(fn) },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn(),
  }
  const document = {
    querySelector: () => ({}), querySelectorAll: () => [], documentElement: {}, body: {},
    visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  }
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    posts.push({ path: String(url), method, body: init.body ? JSON.parse(init.body) : null })
    if (String(url).endsWith('/budget') && method === 'GET') return { json: async () => ({ ok: true, value: await budget() }) }
    if (String(url).endsWith('/features')) return { json: async () => ({ ok: true, value: { features: { guard: true } } }) }
    if (String(url).endsWith('/cycle') && method === 'GET') return { json: async () => ({ ok: true, value: cyclePayload }) }
    return { json: async () => ({ ok: true, value: {} }) }
  }
  const window = { __ModuleLoader__: { load: (entry) => { component = entry.factory } }, setInterval() {}, clearInterval() {} }
  const source = CLIENT_SOURCE.replace(INJECT_HOOK, `      __test: { GuardSection, CycleConfig, HudSummaryBody, hudRefresh },\n${INJECT_HOOK}`)
  new Function('window', 'document', 'localStorage', 'fetch', source)(window, document, { getItem: () => null, setItem() {} }, fetch)
  const plugin = component((name) => (name === 'react' ? React : { toast }))
  plugin.apply({
    effect: (fn) => { fn() }, locale: { register() {}, bind: () => key => key }, get: () => undefined,
    slots: { inject: (_name, fn) => fn(), register: () => {} },
    // 哨兵阈值走宿主设置投影:取不到表单时组件退回接口读数
    configForms: { get: () => ({ getSnapshot: () => ({ value: undefined }), subscribe: () => () => {}, mutate: async () => true }) },
  })
  const { __test } = plugin
  function runEffect(fn) {
    hookIndex = 0
    fn?.()
    hookIndex = 0
  }
  const mount = (name, props = { t: (key) => key }) => {
    current = []
    const render = () => {
      hookIndex = 0
      const tree = __test[name](props)
      effects.splice(0).forEach(runEffect)
      return tree
    }
    // 首次读盘与写入回包都在微任务里,settle 后重绘
    const settle = async () => { for (let i = 0; i < 8; i += 1) await flush(); return render() }
    return { render, settle }
  }
  return { mount, posts, document, refresh: () => __test.hudRefresh({ force: true }) }
}

const observedBudget = (state, config = {}) => ({
  active: true,
  config: { ...finance.config, enabled: true, ...config },
  status: state == null ? null : { enabled: true, action: 'warn', budgets: [{ scope: 'daily', state }] },
})

for (const [action, state, installed] of [['block', 'exceeded', false], ['degrade', 'exceeded', true], ['warn', 'exceeded', true], ['warn', 'warn', true]]) {
  test(`COST-12 摘要区分预算状态 ${state} 和建议 ${action}；安装状态 ${installed}`, async () => {
    const value = observedBudget('warn')
    value.guard = { installed, action: installed ? action : 'none', blockedAt: null, degrade: null }
    value.status.action = action
    value.status.budgets.push({ scope: 'monthly', state, action, spent: state === 'exceeded' ? 101 : 90, limit: 100 })
    const f = fixture({ budget: () => value })
    const summary = f.mount('HudSummaryBody', {})
    summary.render()
    const tree = await summary.settle()
    const shown = textOf(tree)
    assert.match(shown, /预算/)
    assert.doesNotMatch(shown, /已拦截|已降级|已熔断/)
    if (state === 'exceeded') {
      assert.match(shown, /已超限/)
      assert.doesNotMatch(shown, /接近限额|预警/)
    } else assert.match(shown, /接近限额|预警/)
    assert.equal(shown.includes('拦截服务不可用'), !installed)
  })
}

test('COST-07 设置页和 HUD 共享超限提示：预警、未知、重读、隐藏和关闭不会重复通知', async () => {
  let payload = observedBudget('warn')
  const notifications = []
  const f = fixture({ budget: () => payload, toast: { show: (...args) => notifications.push(args) } })
  await openedGuard(f)
  assert.equal(notifications.length, 0)
  f.document.visibilityState = 'hidden'
  payload = observedBudget('exceeded')
  await f.refresh()
  f.document.visibilityState = 'visible'
  for (const config of [{ enabled: false }, { notify: false }]) {
    payload = observedBudget('exceeded', config)
    await f.refresh()
  }
  assert.equal(notifications.length, 0)
  for (const state of ['exceeded', 'exceeded', null, 'exceeded']) {
    payload = observedBudget(state)
    await f.refresh()
  }
  await openedGuard(f)
  assert.deepEqual(notifications, [['guardOverLimit', { kind: 'warn' }]])
  payload = observedBudget('ok')
  await f.refresh()
  payload = observedBudget('exceeded')
  await f.refresh()
  assert.equal(notifications.length, 2)
  assert.equal(writes(f.posts).length, 0)
})

test('COST-02/07 预算读数变为不可用不再显示正常，缺少页内提示能力要展示说明', async () => {
  let payload = observedBudget('ok')
  const f = fixture({ budget: () => payload, toast: null })
  const { guard, tree } = await openedGuard(f)
  assert.match(textOf(tree), /guardNotifyUnavailable/)
  payload = observedBudget(null)
  await f.refresh()
  guard.render()
  const latest = expandFolds(await guard.settle())
  assert.match(textOf(latest), /guardNoStatus/)
  assert.doesNotMatch(textOf(latest), /guardStateOk|guardStateWarn/)
})

const writes = (posts) => posts.filter((p) => p.method === 'POST')
const budgetWrites = (posts) => writes(posts).filter((p) => p.path.endsWith('/budget'))
const cycleWrites = (posts) => writes(posts).filter((p) => p.path.endsWith('/cycle'))

async function openedGuard(f) {
  const guard = f.mount('GuardSection')
  guard.render()
  await guard.settle()
  guard.render()
  byName(guard.render(), 'SectionFold')[0].props.onToggle()
  await guard.settle()
  const tree = expandFolds(guard.render())
  assert.ok(labeled(tree, 'guardDailyLimit'), '护栏卡应展开并显示日额度')
  return { guard, tree }
}

test('Given 护栏卡已加载 When 改动额度、告警比例与通知 Then 不发任何写请求', async () => {
  const f = fixture()
  const { guard, tree } = await openedGuard(f)
  labeled(tree, 'guardDailyLimit').props.onChange({ target: { value: '25' } })
  labeled(expandFolds(guard.render()), 'guardWarnRatio').props.onChange({ target: { value: '50' } })
  byName(expandFolds(guard.render()), 'StatsLineOptionRow').find((n) => n.props.labelKey === 'guardNotify').props.onToggle(false)
  await guard.settle()
  assert.equal(writes(f.posts).length, 0, '未点保存不得写盘')
})

test('Given 护栏卡草稿已改 When 点保存 Then 只写一次当前草稿', async () => {
  const f = fixture()
  const { guard, tree } = await openedGuard(f)
  labeled(tree, 'guardDailyLimit').props.onChange({ target: { value: '25' } })
  // 每个回调都取自当前这棵树的 props:复用上一轮渲染的回调会写回旧草稿
  labeled(expandFolds(guard.render()), 'guardWarnRatio').props.onChange({ target: { value: '50' } })
  const after = expandFolds(guard.render())
  assert.equal(String(labeled(after, 'guardDailyLimit').props.value), '25')
  assert.equal(String(labeled(after, 'guardWarnRatio').props.value), '50')
  assert.equal(writes(f.posts).length, 0)
  const save = buttonText(after, 'guardSave')
  assert.ok(save, '应有保存按钮')
  assert.notEqual(save.props.disabled, true)
  save.props.onClick()
  await guard.settle()
  const sent = budgetWrites(f.posts)
  assert.equal(sent.length, 1, '点保存只发一次 POST')
  assert.deepEqual(sent[0].body.budget.daily, { limit: 25, action: 'warn' })
  assert.equal(sent[0].body.budget.warnRatio, 0.5)
})

test('Given 护栏卡无改动 When 点保存 Then 不发写请求', async () => {
  const f = fixture()
  const { guard } = await openedGuard(f)
  const tree = expandFolds(guard.render())
  const save = buttonText(tree, 'guardSave')
  assert.equal(save.props.disabled, true, '无未保存改动时保存应置灰')
  await guard.settle()
  assert.equal(budgetWrites(f.posts).length, 0)
})

async function mountedCycle(f) {
  const cycle = f.mount('CycleConfig')
  cycle.render()
  const tree = await cycle.settle()
  assert.ok(labeled(tree, 'cycleStartDay'), '应出现账单日输入')
  return { cycle, tree }
}

test('Given 计费周期卡 When 改账单日并让输入框失焦 Then 不发写请求', async () => {
  const f = fixture()
  const { cycle, tree } = await mountedCycle(f)
  const day = labeled(tree, 'cycleStartDay')
  day.props.onChange({ target: { value: '20' } })
  day.props.onBlur({ target: { value: '20' } })
  await cycle.settle()
  assert.equal(cycleWrites(f.posts).length, 0, '未点保存不得写周期配置')
})

test('Given 计费周期草稿 When 点保存 Then 写一次并回显窗口', async () => {
  const f = fixture()
  const { cycle, tree } = await mountedCycle(f)
  labeled(tree, 'cycleStartDay').props.onChange({ target: { value: '20' } })
  const save = buttonText(cycle.render(), 'cycleSave')
  assert.ok(save, '应有保存按钮')
  assert.notEqual(save.props.disabled, true)
  save.props.onClick()
  const after = await cycle.settle()
  const sent = cycleWrites(f.posts)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].body.cycle, { kind: 'monthly', startDay: 20, days: 30 })
  assert.equal(String(labeled(after, 'cycleStartDay').props.value), '20')
})

test('Given 计费周期已改草稿 When 点取消 Then 回到已落盘值且不写', async () => {
  const f = fixture()
  const { cycle, tree } = await mountedCycle(f)
  labeled(tree, 'cycleStartDay').props.onChange({ target: { value: '20' } })
  buttonText(cycle.render(), 'cycleDiscard').props.onClick()
  const after = await cycle.settle()
  assert.equal(String(labeled(after, 'cycleStartDay').props.value), '15')
  assert.equal(cycleWrites(f.posts).length, 0)
})

// 两个组件都在文件内声明,不依赖注入钩子里的 __test 暴露面:缺失即用例失败
test('Given 组件源 When 取到 GuardSection 与 CycleConfig Then 均为固定函数声明', () => {
  for (const name of ['GuardSection', 'CycleConfig']) {
    assert.match(CLIENT_SOURCE, new RegExp(`function ${name}\\(`), `${name} 应为函数声明`)
  }
})
