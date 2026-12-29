import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { PricingStore } from '../src/pricing-store.js'
import { registerUsageRoutes } from '../src/routes.js'
import { CLIENT_SOURCE } from './client-eval.mjs'

const AUTOSAVE_MS = 500
const PRICING_TTL_MS = 5 * 60 * 1000
const flush = () => new Promise(resolve => setImmediate(resolve))
const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...(node.children ?? []).flatMap(nodes)]
const text = node => typeof node === 'string' ? node : Array.isArray(node) ? node.map(text).join('') : (node?.children ?? []).map(text).join('')
const rule = (amount = 1, model = '*/*', conditions = []) => ({ model, unit: 'perMillion', currency: '¥', price: { input: amount, output: 0, cacheRead: 0, cacheWrite: 0 }, conditions })
const zero = { model: '*/*', currency: '¥', conditions: [], price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
const price = (revision, amount = revision) => ({ revision, rules: [rule(amount, 'p/m')] })
const usage = { uncachedInputTokens: 1_000_000, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, routes: [{ provider: 'p', model: 'm' }] }
const weekdays = [{ kind: 'weekdays', days: [1] }]
const observedModels = [{ model: 'p/m' }, { model: 'q/other' }]

// 从设置槽挂载实际编辑器。网络和时钟受控，表单子组件使用各自的 Hook 状态。
function fixture({ observed = [], time = new Date(2026, 10, 24, 9, 0).getTime(), timeZone, catalog } = {}) {
  let current, factory, dictionaries, now = time
  const remoteListeners = new Map()
  const slots = new Map(), mounted = [], requests = [], gets = [], saves = [], timers = new Map()
  let lateState = 0
  const depsEqual = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const hooks = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    memo: fn => fn, Fragment: 'fragment', useId: () => 'fixture',
    useState(seed) {
      const owner = current, i = owner.cursor++
      if (!(i in owner.states)) owner.states[i] = typeof seed === 'function' ? seed() : seed
      return [owner.states[i], value => {
        if (!owner.alive) { lateState++; return }
        const next = typeof value === 'function' ? value(owner.states[i]) : value
        if (Object.is(next, owner.states[i])) return
        owner.states[i] = next
        owner.root.dirty = true
      }]
    },
    useRef(seed) { const i = current.cursor++; return current.refs[i] ??= { current: seed } },
    useMemo(fn, deps) {
      const i = current.cursor++, old = current.memos[i]
      if (!old || !depsEqual(old.deps, deps)) current.memos[i] = { value: fn(), deps }
      return current.memos[i].value
    },
    useEffect(fn, deps) {
      const owner = current, i = owner.cursor++, old = owner.effects[i]
      if (!old || !depsEqual(old.deps, deps)) owner.pending.push(() => {
        old?.cleanup?.(); owner.effects[i] = { deps, cleanup: fn() }
      })
    },
  }
  hooks.useCallback = (fn, deps) => hooks.useMemo(() => fn, deps)
  hooks.useLayoutEffect = hooks.useEffect
  const window = { __ModuleLoader__: { load: entry => { factory = entry.factory } }, addEventListener() {}, removeEventListener() {} }
  const document = { querySelector: () => ({}), querySelectorAll: () => [], documentElement: {}, body: {} }
  const schedule = (fn, ms = 0) => { const id = {}; timers.set(id, { fn, due: now + ms }); return id }
  const fetch = async (path, options = {}) => {
    requests.push({ path, ...options })
    if (path.endsWith('/pricing')) {
      const deferred = Promise.withResolvers(), list = options.method === 'POST' ? saves : gets
      list.push({ ...deferred, body: options.body && JSON.parse(options.body) })
      return deferred.promise
    }
    const value = path.endsWith('/status') ? { running: false } : { models: observed, daily: [], total: 0, requests: 0, from: '2026-10-01', to: '2026-10-28' }
    return { json: async () => ({ ok: true, value }) }
  }
  const Clock = class extends Date { static now() { return now } }
  new Function('window', 'document', 'fetch', 'localStorage', 'MutationObserver', 'setTimeout', 'clearTimeout', 'Date', CLIENT_SOURCE)(window, document, fetch, null, class { observe() {} disconnect() {} takeRecords() { return [] } }, schedule, id => timers.delete(id), Clock)
  factory(name => name === 'react' ? hooks : { createPortal: null }).apply({
    effect: fn => fn(), locale: { register(_ns, messages) { dictionaries = messages } }, get: () => undefined,
    slots: { inject: (_name, fn) => fn(), register: (entry, component) => slots.set(entry.name, component) },
    configForms: { get: () => ({ getSnapshot: () => ({ value: undefined }), subscribe: () => () => {}, mutate: async () => true }) },
    inject: (names, fn) => {
      if (catalog === undefined || !names.includes('remote.models')) return
      return fn({
        remote: {
          models: { catalog: async () => ({ ok: true, value: typeof catalog === 'function' ? await catalog() : catalog }) },
          $on: (event, listener) => {
            const listeners = remoteListeners.get(event) ?? new Set()
            listeners.add(listener)
            remoteListeners.set(event, listeners)
            return () => listeners.delete(listener)
          },
        },
      })
    },
  })
  const instance = (component, props, root) => ({ component, props, root, states: [], refs: [], memos: [], effects: [], pending: [], alive: true, dirty: true })
  const unmount = owner => {
    if (!owner.alive) return
    owner.alive = false
    owner.effects.forEach(effect => effect?.cleanup?.())
    owner.descendants?.forEach(unmount)
  }
  const evaluate = owner => {
    current = owner; owner.cursor = 0
    const result = owner.component(owner.props); current = null
    owner.pending.splice(0).forEach(fn => fn())
    return result
  }
  const render = owner => {
    owner.dirty = false
    const tree = evaluate(owner)
    if (!owner.descendants) { owner.tree = tree; return }
    const next = new Map()
    const expand = (node, path) => {
      if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${child?.props?.key ?? index}`))
      if (!node || typeof node !== 'object') return node
      if (typeof node.type !== 'function') return { ...node, children: expand(node.children, path) }
      const id = `${path}:${node.type.name}`
      const child = owner.descendants.get(id) ?? instance(node.type, {}, owner)
      child.props = { ...node.props, children: node.children }
      next.set(id, child)
      return expand(evaluate(child), id)
    }
    owner.tree = expand(tree, '')
    for (const [id, child] of owner.descendants) if (!next.has(id)) unmount(child)
    owner.descendants = next
  }
  const mount = (component, props = {}, deep = false) => {
    const owner = instance(component, props)
    owner.root = owner
    if (deep) owner.descendants = new Map()
    mounted.push(owner); render(owner); return owner
  }
  const settle = async () => {
    for (let i = 0; i < 12; i++) { await flush(); mounted.filter(owner => owner.alive && owner.dirty).forEach(render) }
  }
  const advance = async ms => {
    await settle()
    const end = now + ms
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
      if (!next) break
      const [id, timer] = next
      timers.delete(id); now = timer.due; timer.fn(); await settle()
    }
    now = end; await settle()
  }
  const panel = () => mount(slots.get('settings.section'))
  const editor = (locale) => {
    // 保留设置父组件真实的发布订阅，只渲染定价子树，不挂载无关图表。
    const settings = slots.get('settings.section')
    const t = locale && (key => dictionaries[locale][key] ?? key)
    const root = mount(() => {
      const section = byComponent({ tree: settings({ t }) }, 'PricingSection')
      return { ...section, props: { ...section.props, timeZone: timeZone ?? section.props.timeZone } }
    }, {}, true)
    const fold = [...root.descendants.values()].find(owner => owner.component?.name === 'SectionFold')
    assert.ok(fold, '定价折叠区应挂载')
    fold.props.onToggle(); render(root)
    return root
  }
  const stats = () => mount(slots.get('conversation.composer.dock'), { useProjection: () => usage })
  const chip = () => mount(slots.get('conversation.chat.assistant-actions'), { messageId: 'm1', useChat: select => select({ nodes: [{ kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'm1' } }, tokenUsage: usage } }] }) })
  const resolve = (item, value) => item.resolve({ json: async () => ({ ok: true, value: structuredClone(value) }) })
  const emit = async (event) => {
    for (const listener of remoteListeners.get(event) ?? []) listener()
    await settle()
  }
  return { panel, editor, stats, chip, settle, unmount, requests, gets, saves, resolve, mount, timers, advance, emit,
    get lateState() { return lateState }, cleanup: () => mounted.filter(o => o.alive).forEach(unmount) }
}

const withFixture = async (t, fn, options) => { const f = fixture(options); t.after(f.cleanup); await fn(f) }
const byComponent = (owner, name) => nodes(owner.tree).find(node => node.type?.name === name)
const byRole = (owner, role) => nodes(owner.tree).filter(node => node.props.role === role)
const ruleArticles = editor => nodes(editor.tree).filter(n => n.type === 'article')
const ruleName = article => text(nodes(article).find(n => n.props.className === 'ud-pricing-rule-model'))
const row = (editor, model) => ruleArticles(editor).find(article => ruleName(article) === model)
const listedModels = editor => ruleArticles(editor).map(ruleName).sort()
const modelRows = editor => nodes(editor.tree).filter(n => n.props['data-ud-price-model'])
const viewInput = (editor, type) => nodes(editor.tree).find(n => n.type === 'input' && n.props.type === type)
const searchInput = (editor, label) => {
  const input = nodes(editor.tree).find(n => n.type === 'input' && n.props.type === 'search' && n.props['aria-label'] === label)
  assert.ok(input, `应显示搜索框：${label}`)
  return input
}
const change = async (f, input, value) => {
  assert.ok(input, '预期输入框存在'); input.props.onChange({ target: { value } }); await f.settle()
}
const button = (owner, name) => nodes(owner.tree).find(n => n.type === 'button' && (text(n) === name || n.props['aria-label'] === name))
const click = async (f, element) => {
  assert.ok(element, '预期操作入口存在'); assert.ok(!element.props.disabled, '操作应可用')
  element.props.onClick(); await f.settle()
}
const press = (f, editor, name) => { const target = button(editor, name); assert.ok(target, `应显示按钮：${name}`); return click(f, target) }
const selectTab = async (f, editor, name) => {
  const tab = byRole(editor, 'tab').find(n => text(n) === name)
  assert.ok(tab, `应显示页签：${name}`)
  if (!tab.props['aria-selected']) await click(f, tab)
}
const expandFallback = async (f, editor) => {
  const fallback = () => row(editor, '*/*')
  const toggle = () => nodes(fallback()).find(n => n.type === 'button' && 'aria-expanded' in n.props)
  const assertActions = () => {
    const actions = nodes(fallback()).filter(n => n.type === 'button').map(n => n.props['aria-label'] ?? text(n))
    assert.ok(actions.some(name => /^编辑规则 #/.test(name)), '兜底应保留编辑入口')
    assert.ok(actions.includes('复制模型 */*'), '兜底应保留复制入口')
    assert.deepEqual(actions.filter(name => /删除/.test(name)), [], '兜底不给删除入口')
  }
  assertActions(); await click(f, toggle())
  assert.equal(toggle().props['aria-expanded'], true); assertActions()
  return fallback()
}
const openRow = async (f, editor, model) => {
  await selectTab(f, editor, '规则视图')
  const article = row(editor, model); assert.ok(article, `应列出价格：${model}`)
  const edit = nodes(article).find(n => n.type === 'button' && n.props['aria-label']?.startsWith('编辑规则 #'))
  await click(f, edit)
}
const field = (owner, label, index = 0) => {
  const suggest = nodes(owner.tree).filter(n => n.type?.name === 'PricingSuggestInput' && n.props.label === label)[index]
  if (suggest) return { props: {
    value: suggest.props.value, readOnly: suggest.props.readOnly,
    onChange: value => suggest.props.onChange(typeof value === 'string' ? value : value.target.value),
  } }
  const match = nodes(owner.tree).filter(n => n.type === 'label' && n.children.some(ch => text(ch) === label))[index]
  const input = nodes(match).find(n => n.type === 'input')
  assert.ok(input, `应有字段：${label}（第 ${index + 1} 个）`)
  return input
}
const set = async (f, editor, label, value, index) => {
  const input = field(editor, label, index)
  assert.ok(!input.props.disabled && !input.props.readOnly, `应可编辑：${label}`)
  input.props.onChange({ target: { value } }); await f.settle()
}
const list = async (f, rules = [], tab = '规则视图') => {
  const editor = f.editor()
  f.resolve(f.gets[0], { revision: 1, rules }); await f.settle()
  if (tab) await selectTab(f, editor, tab)
  return editor
}
const start = async (f, rules = [], model) => {
  const editor = await list(f, rules)
  if (model) await openRow(f, editor, model)
  else await press(f, editor, '新增规则')
  return editor
}
const startEdit = f => start(f, [rule(1, 'p/m')], 'p/m')
const acknowledge = async (f, index = 0, revision = index + 2) => {
  const request = f.saves[index]; assert.ok(request, `应收到第 ${index + 1} 次定价 POST`)
  f.resolve(request, { revision, rules: request.body.rules }); await f.settle(); return request.body.rules
}
const autosavedRules = async f => {
  await f.advance(AUTOSAVE_MS); return acknowledge(f)
}
const expectNoPost = async f => { await f.advance(AUTOSAVE_MS * 2); assert.equal(f.saves.length, 0) }
const confirm = async (f, editor, label) => {
  const before = f.saves.length
  await press(f, editor, label); await f.advance(AUTOSAVE_MS)
  assert.equal(f.saves.length, before, '首次点击仅进入确认态')
  const armed = nodes(editor.tree).find(n => n.type === 'button' && /确认/.test(n.props['aria-label'] ?? ''))
  await click(f, armed)
}
// 先核对同一次提交的末条兜底，再对其余规则保留各场景原有的完整断言。
const beforeZeroFallback = (rules, currency = '¥') => {
  assert.equal(rules.at(-1)?.model, '*/*', '定价 POST 应以全局兜底收尾')
  assert.equal(rules.filter(r => r.model === '*/*').length, 1, '不应重复补全局兜底')
  const fallback = rules.at(-1)
  assert.equal(fallback.currency, currency)
  assert.deepEqual(fallback.conditions, [])
  assert.deepEqual(fallback.price, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  return rules.slice(0, -1)
}
const savedInputs = f => f.saves.map(req => req.body.rules[0].price.input)
const changeProbePrice = async (f, editor, amount) => { await openRow(f, editor, 'p/m'); await set(f, editor, '输入', String(amount)) }

const selectedTab = editor => text(byRole(editor, 'tab').find(n => n.props['aria-selected']))
const clockButton = editor => nodes(editor.tree).find(n => n.type === 'button' && n.props['aria-controls']?.endsWith('-clock'))
const chooseMoment = async (f, editor, value) => {
  if (!clockButton(editor)?.props['aria-expanded']) await click(f, clockButton(editor))
  await change(f, viewInput(editor, 'datetime-local'), value)
}
const daytime = [{ kind: 'dailyWindow', from: '09:00', to: '18:00' }]
const night = '2026-11-24T20:00'

test('已观察到模型时默认显示模型视图，方向键与 Home/End 切换活动面板', t => withFixture(t, async f => {
  const editor = await list(f, [rule(5, 'p/m')], null)
  const tabs = () => byRole(editor, 'tab')
  assert.deepEqual(tabs().map(text), ['模型视图', '规则视图'])
  assert.deepEqual(tabs().map(tab => tab.props.tabIndex), [0, -1])
  assert.equal(selectedTab(editor), '模型视图')
  for (const [key, name] of [['ArrowRight', '规则视图'], ['Home', '模型视图'], ['End', '规则视图'], ['ArrowLeft', '模型视图']]) {
    const selected = tabs().find(tab => tab.props['aria-selected'])
    selected.props.onKeyDown({ key, preventDefault() {} }); await f.settle()
    const active = tabs().find(tab => tab.props.tabIndex === 0)
    assert.equal(selectedTab(editor), name); assert.equal(text(active), name)
    assert.ok(byRole(editor, 'tabpanel').some(panel => !panel.props.hidden && panel.props.id === active.props['aria-controls']))
  }
  const marker = nodes(modelRows(editor).find(n => n.props['data-ud-price-model'] === 'p/m')).find(n => n.props.className === 'ud-model-swatch')
  assert.equal(marker.props.style.background, 'var(--dsw-alias-state-business-primary)')
  await expectNoPost(f)
}, { observed: observedModels }))

test('无观察也无规则时仍在模型页显示空态，可直接配置首价并回原页', t => withFixture(t, async f => {
  const editor = await list(f, [], null)
  assert.equal(selectedTab(editor), '模型视图')
  assert.deepEqual(modelRows(editor), [])
  assert.match(text(editor.tree), /暂无已观察到的模型/)
  await press(f, editor, '配置定价'); await expectNoPost(f)
  await set(f, editor, '主表达式', 'p/new'); await set(f, editor, '输入', '3'); await set(f, editor, '输出', '0')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f)), [{ model: 'p/new', currency: '¥', conditions: [], price: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 } }])
  assert.equal(selectedTab(editor), '模型视图')
  assert.match(text(modelRows(editor).find(n => n.props['data-ud-price-model'] === 'p/new')), /#1 · 输入 ¥3/)
  await change(f, viewInput(editor, 'search'), 'q/unknown')
  assert.match(text(modelRows(editor).find(n => n.props['data-ud-price-model'] === 'q/unknown')), /默认.*#2 · 输入 ¥0 · 输出 ¥0/)
  await selectTab(f, editor, '规则视图')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/new'])
  assert.match(text(row(editor, '*/*')), /¥0 \/ ¥0/)
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 1)
}))

for (const observed of [[], observedModels]) {
  test(`${observed.length ? '有观察' : '无观察'}时补入已配置的精确型号，通配规则不冒充观察型号`, t => withFixture(t, async f => {
    const editor = await list(f, [rule(), rule(3, 'p/m'), rule(6, 'Alpha/sonnet-4.5')], null)
    const entries = nodes(editor.tree).filter(n => n.type === 'option').map(n => n.props.value).sort()
    assert.deepEqual(entries, observed.length ? ['Alpha/sonnet-4.5', 'p/m', 'q/other'] : ['Alpha/sonnet-4.5', 'p/m'])
    assert.equal(selectedTab(editor), '模型视图')
  }, { observed }))
}

test('模型视图按宿主当前模型目录同步：删除的型号隐藏，目录中尚无用量的型号可见', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(3, 'p/m'), rule(6, 'r/kept')], null)
  const entries = nodes(editor.tree).filter(n => n.type === 'option').map(n => n.props.value).sort()
  assert.deepEqual(entries, ['p/fresh', 'p/m', 'r/kept'])
  assert.equal(modelRows(editor).some(n => n.props['data-ud-price-model'] === 'q/other'), false)
  assert.ok(modelRows(editor).find(n => n.props['data-ud-price-model'] === 'p/fresh'))
}, {
  observed: observedModels,
  catalog: {
    groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }, { id: 'fresh', name: 'Fresh' }] }],
    failures: [],
  },
}))

test('模型目录中读取失败的提供方保留其已观察型号', t => withFixture(t, async f => {
  const editor = await list(f, [rule()], null)
  const entries = nodes(editor.tree).filter(n => n.type === 'option').map(n => n.props.value).sort()
  assert.deepEqual(entries, ['p/m', 'q/other'])
}, {
  observed: observedModels,
  catalog: {
    groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
    failures: [{ id: 'q', name: 'Q', message: '目录读取失败' }],
  },
}))

test('宿主模型目录不可用时模型视图回退到已观察型号', t => withFixture(t, async f => {
  const editor = await list(f, [rule()], null)
  const entries = nodes(editor.tree).filter(n => n.type === 'option').map(n => n.props.value).sort()
  assert.deepEqual(entries, ['p/m', 'q/other'])
}, {
  observed: observedModels,
  catalog: () => { throw new Error('目录不可用') },
}))

test('宿主模型目录更新事件后模型视图同步删除的型号', t => {
  let catalog = {
    groups: [
      { id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] },
      { id: 'q', name: 'Q', models: [{ id: 'other', name: 'Other' }] },
    ],
    failures: [],
  }
  return withFixture(t, async f => {
    const editor = await list(f, [rule()], null)
    const entries = () => nodes(editor.tree).filter(n => n.type === 'option').map(n => n.props.value).sort()
    assert.deepEqual(entries(), ['p/m', 'q/other'])
    catalog = { groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }], failures: [] }
    await f.emit('llm/models-updated')
    assert.deepEqual(entries(), ['p/m'])
  }, {
    observed: observedModels,
    catalog: () => catalog,
  })
})

test('按试算时点显示实际胜者，试探未知型号不污染观察列表', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(5, 'p/m', daytime)], null)
  const findModel = model => modelRows(editor).find(n => n.props['data-ud-price-model'] === model)
  const mark = () => nodes(findModel('p/m')).find(n => n.props.className === 'ud-model-swatch').props.style.background
  assert.match(text(findModel('p/m')), /#2 · 输入 ¥5/)
  const dayMark = mark()
  await chooseMoment(f, editor, night)
  assert.match(text(findModel('p/m')), /#1 · 输入 ¥1/)
  assert.equal(mark(), dayMark)
  await change(f, viewInput(editor, 'search'), 'unknown/model')
  assert.match(text(editor.tree), /未观察到的型号/)
  assert.match(text(findModel('unknown/model')), /默认.*#1 · 输入 ¥1/)
  assert.deepEqual(nodes(editor.tree).filter(n => n.type === 'option'), [])
  await change(f, viewInput(editor, 'search'), 'p/m')
  assert.deepEqual(modelRows(editor).map(n => n.props['data-ud-price-model']), ['p/m'])
  assert.match(text(editor.tree), /#1 \*\/\*/)
  await expectNoPost(f)
}, { observed: observedModels }))

test('宿主时区跨分钟更新此刻费率，指定快照后停钟', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(5, 'p/m', [{ kind: 'dailyWindow', from: '09:00', to: '09:00' }])], null)
  const current = () => text(modelRows(editor).find(n => n.props['data-ud-price-model'] === 'p/m'))
  await click(f, clockButton(editor))
  assert.equal(viewInput(editor, 'datetime-local').props.value, '2026-11-24T09:00')
  await f.advance(999); assert.match(current(), /#2 · 输入 ¥5/)
  await f.advance(1); assert.match(current(), /#1 · 输入 ¥1/)
  await chooseMoment(f, editor, '2026-11-24T09:00')
  assert.equal(f.timers.size, 0); await f.advance(60 * 1000)
  assert.match(current(), /#2 · 输入 ¥5/)
}, { observed: observedModels, timeZone: 'Asia/Shanghai', time: Date.parse('2026-11-24T01:00:59Z') }))

test('跨平台搜索限制首屏与候选数量，并可翻页访问余下的模型', t => withFixture(t, async f => {
  const editor = await list(f, [rule()], null)
  await change(f, viewInput(editor, 'search'), 'flash')
  const ids = () => modelRows(editor).map(n => n.props['data-ud-price-model'])
  assert.equal(ids().length, 60); assert.equal(nodes(editor.tree).filter(n => n.type === 'option').length, 40)
  assert.ok(!ids().some(model => model.startsWith('p3/')))
  await press(f, editor, '下一页型号')
  assert.ok(ids().includes('p0/flash-24')); assert.equal(ids().length, 45)
}, { observed: Array.from({ length: 100 }, (_, i) => ({ model: `p${Math.floor(i / 25)}/flash-${i % 25}` })) }))

test('通配规则被接管时可查看真实计费型号、展开候选树并跳回模型页', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(3, 'p/*'), rule(2, 'q/*'), rule(5, 'p/m')])
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/*', 'p/m', 'q/*', '*/*'])
  const global = { tree: row(editor, '*/*') }
  assert.equal(button(global, '计费 0'), undefined)
  await press(f, global, '被接管 2')
  const detail = () => ({ tree: nodes(editor.tree).find(n => n.type === 'dialog') })
  assert.match(text(detail().tree), /p\/m由 #4 计费/); assert.match(text(detail().tree), /q\/other由 #3 计费/)
  assert.doesNotMatch(text(detail().tree), /#4 p\/m/)
  await press(f, detail(), '看规则树'); assert.match(text(detail().tree), /#4 p\/m/)
  await press(f, detail(), '跳到模型')
  assert.equal(selectedTab(editor), '模型视图'); assert.equal(viewInput(editor, 'search').props.value, 'p/m')
  assert.match(text(editor.tree), /#4 p\/m/); await expectNoPost(f)
}, { observed: observedModels }))

test('折叠行在日间采用时段价、夜间采用默认价，详情标出同一个生效层', t => withFixture(t, async f => {
  const editor = await list(f, [rule(3, 'p/m'), rule(5, 'p/m', daytime)])
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
  const head = () => nodes(row(editor, 'p/m')).find(n => n.type === 'button' && 'aria-expanded' in n.props)
  const active = () => nodes(row(editor, 'p/m')).filter(n => n.props.className?.split(' ').includes('ud-pricing-layer-row') && text(n).includes('此刻生效')).map(text)
  assert.match(text(head()), /¥5 \/ ¥0/); assert.match(text(head()), /2 个价格层/)
  await click(f, head()); assert.equal(active().length, 1); assert.match(active()[0], /时段价.*每日时段 09:00–18:00/)
  assert.match(text(row(editor, 'p/m')), /默认价/)
  await chooseMoment(f, editor, night)
  assert.match(text(head()), /¥3 \/ ¥0/); assert.equal(active().length, 1); assert.match(active()[0], /默认价/)
  await expectNoPost(f)
}))

test('仅有日间价时夜间命中全局零价，折叠摘要、详情及模型树均不报日间价生效', t => withFixture(t, async f => {
  const editor = await list(f, [rule(7, 'p/m', daytime)])
  await chooseMoment(f, editor, night)
  const head = nodes(row(editor, 'p/m')).find(n => n.type === 'button' && 'aria-expanded' in n.props)
  assert.doesNotMatch(text(head), /¥7|¥0/)
  await click(f, head); assert.match(text(row(editor, 'p/m')), /每日时段 09:00–18:00/)
  assert.doesNotMatch(text(row(editor, 'p/m')), /此刻生效/)
  await selectTab(f, editor, '模型视图'); await change(f, viewInput(editor, 'search'), 'p/m')
  assert.match(text(modelRows(editor)[0]), /默认.*输入 ¥0 · 输出 ¥0/)
  await expectNoPost(f)
}))

test('复制模型的默认价和时段价进入统一表单，填新键后只追加副本', t => withFixture(t, async f => {
  const base = { ...rule(3, 'p/m'), price: { input: 3, output: 4, cacheRead: 0.5, cacheWrite: 0 } }
  const timed = { ...rule(5, 'p/m', weekdays), price: { input: 5, output: 6, cacheRead: 0, cacheWrite: 7 } }
  const editor = await list(f, [base, timed])
  await press(f, editor, '复制模型 p/m')
  assert.equal(field(editor, '主表达式').props.value, 'p/')
  assert.equal(Number(field(editor, '输入').props.value), 3); assert.equal(Number(field(editor, '输入', 1).props.value), 5)
  assert.equal(button(editor, '一').props['aria-pressed'], true)
  await expectNoPost(f); await set(f, editor, '主表达式', 'p/copy')
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await acknowledge(f))
  assert.deepEqual(posted, [base, timed, { ...base, model: 'p/copy' }, { ...timed, model: 'p/copy' }])
  assert.equal(selectedTab(editor), '规则视图')
}))

test('规则页改价完成后回原页，两页均保留先前的快照及模型查询', t => withFixture(t, async f => {
  const editor = await list(f, [rule(3, 'p/m'), rule(5, 'p/m', daytime)], null)
  await chooseMoment(f, editor, night); await change(f, viewInput(editor, 'search'), 'p/m')
  await openRow(f, editor, 'p/m'); await set(f, editor, '输入', '6')
  await press(f, editor, '完成'); const saved = await acknowledge(f)
  assert.deepEqual(beforeZeroFallback(saved).map(r => [r.price.input, r.conditions]), [[6, []], [5, daytime]])
  assert.equal(selectedTab(editor), '规则视图'); assert.match(text(row(editor, 'p/m')), /¥6 \/ ¥0/)
  await selectTab(f, editor, '模型视图'); assert.equal(viewInput(editor, 'search').props.value, 'p/m')
  assert.equal(viewInput(editor, 'datetime-local').props.value, night)
  assert.match(text(modelRows(editor)[0]), /#1 · 输入 ¥6/)
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 1)
}, { observed: observedModels }))

test('规则搜索按完整模型键忽略大小写和首尾空白，保留列表顺序、原编号与编辑层', t => withFixture(t, async f => {
  const target = 'Orion/Flash-Pro'
  const editor = await list(f, [rule(), rule(2, target), rule(3, 'Nova/Flash-Air'), rule(4, 'Orion/Flash-Air'), rule(5, target, daytime)])
  await change(f, searchInput(editor, '搜索规则'), '  ION/fLaSh-  ')
  const numbered = ruleArticles(editor).map(article => [ruleName(article), text(nodes(article).find(n => n.props.className === 'ud-pricing-rule-no'))])
  assert.deepEqual(numbered, [['Orion/Flash-Air', '#4'], [target, '#2']])
  assert.match(text(row(editor, target)), /2 个价格层/)
  await openRow(f, editor, target)
  assert.equal(field(editor, '主表达式').props.value, target)
  assert.deepEqual([0, 1].map(i => Number(field(editor, '输入', i).props.value)), [2, 5])
  assert.equal(field(editor, '从').props.value, '09:00')
  await press(f, editor, '取消')
  assert.equal(selectedTab(editor), '规则视图')
  assert.equal(searchInput(editor, '搜索规则').props.value.trim(), 'ION/fLaSh-')
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['Orion/Flash-Air', target])
  await expectNoPost(f)
}))

test('规则搜索按字面匹配星号，可单独查看全局兜底，清空空结果后恢复全部规则', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(2, 'p/m'), rule(3, 'p/*'), rule(4, '*/m')])
  const search = value => change(f, searchInput(editor, '搜索规则'), value)
  const names = () => ruleArticles(editor).map(ruleName)
  await search('*'); assert.deepEqual(names(), ['*/m', 'p/*', '*/*'])
  await search('*/*'); assert.deepEqual(names(), ['*/*'])
  await expandFallback(f, editor)
  await search('q/missing'); assert.deepEqual(names(), [])
  assert.match(text(editor.tree), /没有匹配的规则/)
  await search(''); assert.deepEqual(names(), ['*/m', 'p/*', 'p/m', '*/*'])
  assert.doesNotMatch(text(editor.tree), /没有匹配的规则/)
  await expectNoPost(f)
}))

test('规则搜索与模型搜索切换页签时各自保留输入和结果', t => withFixture(t, async f => {
  const editor = await list(f, [rule(2, 'p/*'), rule(3, 'p/m')], '模型视图')
  await change(f, searchInput(editor, '搜索平台或型号'), 'q/other')
  await selectTab(f, editor, '规则视图')
  assert.equal(searchInput(editor, '搜索规则').props.value, '')
  await change(f, searchInput(editor, '搜索规则'), '*')
  await selectTab(f, editor, '模型视图')
  assert.equal(searchInput(editor, '搜索平台或型号').props.value, 'q/other')
  assert.deepEqual(modelRows(editor).map(n => n.props['data-ud-price-model']), ['q/other'])
  await selectTab(f, editor, '规则视图')
  assert.equal(searchInput(editor, '搜索规则').props.value, '*')
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/*', '*/*'])
  await expectNoPost(f)
}, { observed: observedModels }))

test('规则视图每个已配置键占一行，保留原规则编号，普通通配和仅条件模型可编辑', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(2, 'p/*'), rule(3, 'a/b', weekdays), rule(4, 'p/*', weekdays), rule(5, '*/m')])
  assert.doesNotMatch(text(editor.tree), /精确规则|通配规则/)
  assert.deepEqual(ruleArticles(editor).map(article => [ruleName(article), text(nodes(article).find(n => n.props.className === 'ud-pricing-rule-no'))]),
    [['*/m', '#5'], ['a/b', '#3'], ['p/*', '#2'], ['*/*', '#1']])
  assert.deepEqual(byRole(editor, 'tab').map(text), ['模型视图', '规则视图'])
  assert.equal(byRole(editor, 'tab').find(n => n.props['aria-selected']).children.join(''), '规则视图')
  assert.equal(nodes(editor.tree).filter(n => n.type === 'button' && text(n) === '新增规则').length, 1)
  for (const model of ['a/b', 'p/*', '*/m']) {
    assert.ok(text(row(editor, model)).includes(model), `价格行应显示模型键 ${model}`)
    await openRow(f, editor, model)
    assert.deepEqual(byRole(editor, 'combobox').map(n => n.props.value), [model])
    assert.ok(button(editor, '完成')); await press(f, editor, '取消')
  }
  await expectNoPost(f)
}, { observed: observedModels }))

test('编辑表单底部只有取消与完成两个按键，不再出现第三个保存入口', t => withFixture(t, async f => {
  const editor = await list(f, [rule(1, 'p/m'), rule(4, 'q/other')])
  // 列表态:没有未保存改动时不给保存入口
  assert.equal(button(editor, '保存'), undefined)
  for (const open of [() => openRow(f, editor, 'p/m'), () => press(f, editor, '新增规则'), () => press(f, editor, '复制模型 p/m')]) {
    await open()
    const group = nodes(editor.tree).find(n => n.props.className === 'ud-pricing-actions' && nodes(n).some(m => text(m) === '取消'))
    assert.deepEqual(nodes(group).filter(n => n.type === 'button').map(text), ['取消', '完成'], '「完成」本身就是保存,不该有第三个按键')
    await press(f, editor, '取消')
  }
  await expectNoPost(f)
}))

for (const [locale, configure, modelLabel, syntax, limit, meaning] of [
  ['zh', '配置定价', '主表达式', /平台\s*\/\s*型号/, /每段.{0,8}(?:一|1)\s*个?\s*\*/, /匹配.{0,12}(?:多个|任意).*字符/],
  ['en', 'Configure pricing', 'Primary expression', /provider\s*\/\s*model/i, /(?:one|1)\s*\*\s*(?:per|in each) segment/i, /match\w*\s+(?:zero or more|multiple|any number of) characters/i],
]) {
  test(`${locale} 新增规则的模型输入框提示键格式、通配符限制、含义及示例`, t => withFixture(t, async f => {
    const editor = f.editor(locale)
    f.resolve(f.gets[0], { revision: 1, rules: [] }); await f.settle()
    await press(f, editor, configure)
    const input = field(editor, modelLabel)
    assert.equal(input.type, 'input')
    for (const pattern of [syntax, limit, meaning, /[\w-]+\/[\w-]*\*[\w-]*/]) assert.match(input.props.placeholder, pattern)
  }))
}

test('新安装只有观察记录时，打开新增规则表单双价及两项缓存均为零，取消不创建价格', t => withFixture(t, async f => {
  const editor = await list(f)
  assert.deepEqual(listedModels(editor), ['*/*'])
  await press(f, editor, '新增规则')
  assert.equal(byRole(editor, 'combobox').length, 1)
  assert.equal(field(editor, '主表达式').props.value, '')
  for (const label of ['输入', '输出', '缓存读', '缓存写']) assert.equal(field(editor, label).props.value, 0, `${label}的实际初值应为数字零`)
  await expectNoPost(f)
  const disclosures = nodes(editor.tree).filter(n => n.type === 'details')
  for (const label of ['缓存读', '缓存写']) {
    assert.ok(!disclosures.some(n => nodes(n).includes(field(editor, label))), `${label}不应放在折叠区中`)
  }
  assert.equal(button(editor, '+ 添加时段价'), undefined)
  await press(f, editor, '取消'); await expectNoPost(f)
  assert.deepEqual(listedModels(editor), ['*/*'])
}, { observed: observedModels }))

const startInitialFallback = async (f, rules = []) => {
  const editor = await start(f, rules, '*/*')
  assert.equal(button(editor, '删除模型价格'), undefined)
  assert.equal(field(editor, '输入').props.value, 0)
  await set(f, editor, '输入', '1.5'); await set(f, editor, '输出', '9')
  return editor
}

for (const initial of [[], [zero]]) {
  test(`COST-01c ${initial.length ? '已存零价' : '缺失默认层'}直接编辑 */*，点完成一次写入四项原价`, t => withFixture(t, async f => {
    const editor = await startInitialFallback(f, initial)
    const hint = text(editor.tree)
    await expectNoPost(f)
    await set(f, editor, '缓存读', '0'); await expectNoPost(f)
    await set(f, editor, '缓存写', '2.75'); await expectNoPost(f)
    await press(f, editor, '完成')
    const saved = await acknowledge(f)
    assert.deepEqual(saved, [{ model: '*/*', currency: '¥', conditions: [], price: { input: 1.5, output: 9, cacheRead: 0, cacheWrite: 2.75 } }])
    assert.match(hint, /全局兜底表达式固定/)
    assert.deepEqual(listedModels(editor), ['*/*'])
    const detail = await expandFallback(f, editor)
    assert.match(text(detail), /输入¥1\.5输出¥9缓存读¥0缓存写¥2\.75/)
    await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 1)
  }))
}

for (const leave of ['取消', '卸载']) {
  test(`默认 */* 已可提交时${leave}，丢弃尚未点完成的草稿`, t => withFixture(t, async f => {
    const editor = await startInitialFallback(f)
    await expectNoPost(f)
    if (leave === '卸载') f.unmount(editor)
    else {
      await press(f, editor, '取消')
      assert.deepEqual(listedModels(editor), ['*/*'])
      await press(f, editor, '新增规则')
      assert.equal(field(editor, '主表达式').props.value, '')
      assert.equal(button(editor, '设置全局默认价'), undefined)
    }
    await expectNoPost(f)
  }))
}

test('空表自定 */* 点完成遇断网，保存重试原草稿成功后直接回到兜底规则', t => withFixture(t, async f => {
  const editor = await startInitialFallback(f)
  await set(f, editor, '缓存读', '4'); await set(f, editor, '缓存写', '2')
  await press(f, editor, '完成')
  assert.equal(f.saves.length, 1)
  f.saves[0].reject(new Error('断网')); await f.advance(AUTOSAVE_MS * 2)
  assert.equal(f.saves.length, 1, '等待用户重试期间不得再写')
  assert.match(byRole(editor, 'alert').map(text).join(' '), /断网|失败/)
  assert.ok(button(editor, '完成'), '失败后表单仍在')
  assert.equal(button(editor, '保存'), undefined, '表单里只有取消与完成,重试仍走完成')
  await press(f, editor, '完成')
  const saved = await acknowledge(f, 1)
  assert.deepEqual(saved, [{ model: '*/*', currency: '¥', conditions: [], price: { input: 1.5, output: 9, cacheRead: 4, cacheWrite: 2 } }])
  assert.deepEqual(f.saves[0].body.rules, saved)
  // 重试成功即收表单,直接回到兜底规则
  assert.deepEqual(listedModels(editor), ['*/*'])
  await expandFallback(f, editor)
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 2)
}))

test('首次新增不可重建 */*，取消不写入，已有兜底保留', t => withFixture(t, async f => {
  const editor = await start(f)
  await set(f, editor, '主表达式', 'p/m'); await set(f, editor, '输入', '7'); await set(f, editor, '输出', '0')
  await f.advance(AUTOSAVE_MS - 1)
  await set(f, editor, '主表达式', '*/*')
  await press(f, editor, '完成')
  assert.equal(field(editor, '主表达式').props['aria-invalid'], true)
  await expectNoPost(f)
  await press(f, editor, '取消')
  assert.deepEqual(listedModels(editor), ['*/*'])
  await press(f, editor, '新增规则'); assert.equal(button(editor, '设置全局默认价'), undefined)
  await press(f, editor, '取消'); await expectNoPost(f)
}))

test('空表普通模型首写已发后改为自定 */*，标无效且不得追加全局写入', t => withFixture(t, async f => {
  const editor = await start(f)
  await set(f, editor, '主表达式', 'p/m'); await set(f, editor, '输入', '7'); await set(f, editor, '输出', '0')
  await press(f, editor, '完成')
  assert.equal(f.saves.length, 1)
  const first = f.saves[0].body.rules
  assert.deepEqual(first.filter(({ model }) => model !== '*/*').map(({ model, price }) => [model, price]), [
    ['p/m', { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 }],
  ])
  await acknowledge(f); await openRow(f, editor, 'p/m')
  await set(f, editor, '主表达式', '*/*')
  await f.advance(AUTOSAVE_MS * 2)
  assert.equal(f.saves.length, 1, '已落盘的普通首写不能借空表资格追加 */*')
  // 重名草稿:点完成才标错且不发请求
  button(editor, '完成').props.onClick(); await f.settle()
  assert.equal(field(editor, '主表达式').props['aria-invalid'], true, '已落盘后 */* 不再是空表首个草稿')
  await f.advance(AUTOSAVE_MS * 2); assert.equal(f.saves.length, 1, '重名草稿不写')
  await press(f, editor, '取消')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 1)
}))

for (const model of ['provider/group/model', 'p/*', '*/m']) {
  test(`新增 ${model} 经同一个模型字段保存，空缓存价继承输入，显式零保留`, t => withFixture(t, async f => {
    const editor = await start(f)
    await set(f, editor, '主表达式', model); await press(f, editor, '$')
    await set(f, editor, '输入', '2.5'); await set(f, editor, '缓存读', ''); await set(f, editor, '缓存写', '0')
    await expectNoPost(f)
    await press(f, editor, '完成')
    const userRules = beforeZeroFallback(await acknowledge(f), '$')
    assert.deepEqual(userRules, [{ model, currency: '$', conditions: [], price: { input: 2.5, output: 0, cacheRead: 2.5, cacheWrite: 0 } }])
    assert.equal(button(editor, '完成'), undefined, '完成后表单已关闭')
    await openRow(f, editor, model)
    assert.equal(Number(field(editor, '输入').props.value), 2.5)
  }))
}

test('COST-08 编辑普通模型时，多条非零的条件 */* 保持原价和顺序，被接管按型号计数', t => withFixture(t, async f => {
  const monday = { ...rule(8, '*/*', weekdays), price: { input: 8, output: 2, cacheRead: 0.5, cacheWrite: 3 } }
  const day = rule(4, '*/*', daytime)
  const editor = await start(f, [monday, rule(1, 'p/m'), day, rule(3, 'q/other')], 'p/m')
  await set(f, editor, '输入', '7')
  await press(f, editor, '完成')
  assert.deepEqual(await autosavedRules(f), [rule(7, 'p/m'), rule(3, 'q/other'), monday, day, zero])
  const numbered = ruleArticles(editor).map(article => [ruleName(article), text(nodes(article).find(n => n.props.className === 'ud-pricing-rule-no'))])
  assert.deepEqual(numbered, [['p/m', '#1'], ['q/other', '#2'], ['*/*', '#3']])
  await press(f, { tree: row(editor, '*/*') }, '被接管 2')
  const dialog = () => nodes(editor.tree).find(n => n.type === 'dialog')
  assert.match(text(dialog()), /p\/m由 #1 计费/); assert.match(text(dialog()), /q\/other由 #2 计费/)
  await press(f, { tree: dialog() }, '关闭')
  await press(f, { tree: row(editor, '*/*') }, '计费 1')
  assert.match(text(dialog()), /r\/unconfigured/)
}, { observed: [...observedModels, { model: 'r/unconfigured' }] }))

for (const hasDefault of [false, true]) {
  test(`旧表 */* ${hasDefault ? '含非零默认价' : '只有条件层'}时，各层可展开查看，留编辑与复制入口且不给删除`, t => withFixture(t, async f => {
    const editor = await list(f, [rule(8, '*/*', daytime), rule(2, 'p/m'), rule(4, '*/*', hasDefault ? [] : weekdays)])
    assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/m', '*/*'])
    const detail = await expandFallback(f, editor)
    assert.match(text(detail), /每日时段 09:00–18:00/)
    const layers = nodes(detail).filter(n => n.type === 'dl').map(text)
    assert.equal(layers.length, hasDefault ? 2 : 3)
    assert.ok(layers.some(layer => layer.includes('输入¥8'))); assert.ok(layers.some(layer => layer.includes('输入¥4')))
    await expectNoPost(f)
  }))
}

test('COST-01c 兜底默认层不可删，唯一可移除的是时段层；默认价改回原价不写', t => withFixture(t, async f => {
  const editor = await start(f, [rule(8, '*/*', daytime), rule(3)], '*/*')
  assert.equal(nodes(editor.tree).filter(n => n.props['aria-label'] === '删除这一层').length, 1)
  await set(f, editor, '输入', '4'); await set(f, editor, '输入', '3'); await press(f, editor, '完成')
  await expectNoPost(f)
  await openRow(f, editor, '*/*'); await press(f, editor, '删除这一层'); await press(f, editor, '完成')
  assert.deepEqual(await acknowledge(f), [rule(3)])
}))

test('COST-08 货币未指定时不显示 null 或凭空指定货币', t => withFixture(t, async f => {
  const editor = await list(f, [{ ...rule(2), currency: null }])
  assert.match(text(row(editor, '*/*')), /2 \/ 0/)
  assert.doesNotMatch(text(row(editor, '*/*')), /null|undefined|¥|\$/)
}))

test('规则视图可编辑 */*:表达式固定不可输入、改价完成保存、表里仍只有一条兜底并在末尾', t => withFixture(t, async f => {
  const editor = await list(f, [rule(2, 'p/m'), { ...rule(1, '*/*'), price: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } }])
  await openRow(f, editor, '*/*')
  const fixed = nodes(editor.tree).find(n => n.props.className === 'ud-pricing-fixed-model')
  assert.ok(fixed, '兜底以静态文本展示表达式')
  assert.match(text(fixed), /\*\/\*/)
  assert.match(text(fixed), /全局兜底表达式固定/)
  assert.equal(nodes(editor.tree).filter(n => n.type?.name === 'PricingSuggestInput' && n.props.label === '主表达式').length, 0, '兜底不渲染可输入的表达式框')
  assert.equal(button(editor, '删除模型价格'), undefined, '兜底不给删除入口')
  await set(f, editor, '输入', '6'); await set(f, editor, '输出', '8')
  await press(f, editor, '完成')
  const saved = await autosavedRules(f)
  assert.deepEqual(saved, [rule(2, 'p/m'), { ...rule(6, '*/*'), price: { input: 6, output: 8, cacheRead: 0, cacheWrite: 0 } }])
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/m', '*/*'])
  assert.match(text(row(editor, '*/*')), /¥6 \/ ¥8/)
  assert.match(text(row(editor, '*/*')), /默认/)
}))

test('表达式不允许重复:新建或改名撞到已配置键时不写入并就地报错', t => withFixture(t, async f => {
  const editor = await list(f, [rule(1, 'p/m'), rule(3, 'p/m', weekdays), rule(5, 'p/*')])
  const errorText = () => text(nodes(editor.tree).find(n => n.props.className === 'ud-field-error'))
  await press(f, editor, '新增规则')
  await set(f, editor, '输入', '4'); await set(f, editor, '输出', '0')
  await set(f, editor, '主表达式', 'p/m')
  // 未点完成前不提前报错,点了才标错,校验不通过留在表单且不发请求
  assert.ok(!field(editor, '主表达式').props['aria-invalid'], '未点完成不标错')
  button(editor, '完成').props.onClick(); await f.settle()
  assert.equal(field(editor, '主表达式').props['aria-invalid'], true)
  assert.match(errorText(), /不能重复/)
  assert.ok(field(editor, '主表达式'), '校验不通过时仍在表单里')
  await expectNoPost(f)
  await press(f, editor, '取消')
  await openRow(f, editor, 'p/m')
  await set(f, editor, '主表达式', 'p/*')
  button(editor, '完成').props.onClick(); await f.settle()
  assert.equal(field(editor, '主表达式').props['aria-invalid'], true)
  assert.match(errorText(), /不能重复/)
  await expectNoPost(f)
}))

test('复制 */* 兜底:带入四桶与条件、模型键留空待填，保存后兜底仍单条置底', t => withFixture(t, async f => {
  const timed = { ...rule(6, '*/*', weekdays), price: { input: 6, output: 2, cacheRead: 0.5, cacheWrite: 3 } }
  const editor = await list(f, [rule(2, 'p/m'), rule(1, '*/*'), timed])
  await press(f, editor, '复制模型 */*')
  const key = field(editor, '主表达式')
  assert.equal(key.props.value, '', '复制出的模型键留空待填')
  assert.ok(!key.props.readOnly, '复制出的目标键可填')
  assert.equal(Number(field(editor, '输入').props.value), 1)
  assert.equal(Number(field(editor, '输入', 1).props.value), 6, '条件层价格一并带入')
  await set(f, editor, '主表达式', 'q/copy')
  await press(f, editor, '完成')
  assert.deepEqual(await autosavedRules(f), [rule(2, 'p/m'), rule(1, 'q/copy'), { ...timed, model: 'q/copy' }, rule(1, '*/*'), timed])
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/m', 'q/copy', '*/*'])
}))

for (const revert of [false, true]) {
  test(`旧表 */* 夹在普通规则间，${revert ? '改价后改回原价不点保存' : '无改动完成'}不为置底而写入`, t => withFixture(t, async f => {
    const editor = await start(f, [rule(2, 'q/other'), rule(8, '*/*', weekdays), rule(1, 'p/m'), rule(4)], 'p/m')
    if (revert) {
      await set(f, editor, '输入', '3')
      assert.equal(f.saves.length, 0, '改值本身不写')
      await set(f, editor, '输入', '1')
    }
    await expectNoPost(f)
    if (revert) {
      assert.equal(f.saves.length, 0, '点完成前的空转也不写')
      await press(f, editor, '取消')
      assert.deepEqual(listedModels(editor), ['*/*', 'p/m', 'q/other'])
      assert.match(text(row(editor, 'p/m')), /¥1 \/ ¥0/)
    } else {
      await press(f, editor, '完成'); await expectNoPost(f)
      assert.ok(row(editor, 'p/m'))
    }
  }))
}

for (const copy of [false, true]) {
  test(`表尾已有两条全局层，${copy ? '复制' : '新建'}的普通价格仍写在它们之前`, t => withFixture(t, async f => {
    const source = rule(3, 'p/m'), base = rule(8), timed = rule(4, '*/*', weekdays)
    const editor = await list(f, [source, base, timed])
    if (copy) await press(f, editor, '复制模型 p/m')
    else {
      await press(f, editor, '新增规则'); await set(f, editor, '输入', '3'); await set(f, editor, '输出', '0')
    }
    await set(f, editor, '主表达式', 'q/new')
    const inserted = copy ? { ...source, model: 'q/new' } : {
      model: 'q/new', currency: '¥', conditions: [], price: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 },
    }
    // 改值本身不写:未点完成前一次 POST 都不该发
    await expectNoPost(f)
    await press(f, editor, '完成')
    assert.deepEqual(await autosavedRules(f), [source, inserted, base, timed])
  }))
}

for (const existing of [false, true]) {
  for (const action of ['新建', '改名', '复制']) {
    test(`${existing ? '已有' : '没有'} */* 时，${action}的目标键 */* 不能写入`, t => withFixture(t, async f => {
      const rules = [rule(1, 'p/m'), rule(3, 'p/m', weekdays)]
      if (existing) rules.push(rule(8, '*/*', daytime))
      const editor = await list(f, rules)
      if (action === '改名') await openRow(f, editor, 'p/m')
      else if (action === '复制') await press(f, editor, '复制模型 p/m')
      else {
        await press(f, editor, '新增规则'); await set(f, editor, '输入', '4'); await set(f, editor, '输出', '0')
      }
      await set(f, editor, '主表达式', '*/*'); await expectNoPost(f)
      const done = button(editor, '完成'); assert.ok(done)
      if (!done.props.disabled) await click(f, done)
      await expectNoPost(f)
      assert.ok(field(editor, '主表达式').props['aria-invalid'])
      await press(f, editor, '取消')
      assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
    }))
  }
}

for (const inFlight of [false, true]) {
  test(`补兜底的写入${inFlight ? '在飞时' : '确认后'}把同表单的模型改名为 */*，标为无效且不覆盖零价`, t => withFixture(t, async f => {
    const editor = await startEdit(f); await set(f, editor, '输入', '7')
    assert.equal(f.saves.length, 0, '改值本身不写')
    assert.equal(button(editor, '保存'), undefined, '编辑态没有工具栏保存')
    await press(f, editor, '完成')
    assert.deepEqual(beforeZeroFallback(f.saves[0].body.rules), [rule(7, 'p/m')])
    // 确认后分支先让写回落定并回到列表;在飞分支保持请求挂起
    if (!inFlight) { await acknowledge(f); await openRow(f, editor, 'p/m') }
    await set(f, editor, '主表达式', '*/*')
    assert.equal(f.saves.length, 1, '重名草稿不能覆盖已经提交的兜底')
    const done = button(editor, '完成'); assert.ok(done)
    // 在飞时按钮置灰;确认后完成可点,点了只标错不提交
    assert.equal(done.props.disabled, inFlight, inFlight ? '写入在飞时完成置灰' : '空闲时完成可点')
    if (!done.props.disabled) await click(f, done)
    assert.equal(f.saves.length, 1, '点完成也不能提交重名价格')
    assert.equal(field(editor, '主表达式').props['aria-invalid'], true, '重名草稿标为无效')
    await f.advance(AUTOSAVE_MS * 2)
    assert.equal(f.saves.length, 1, '等过了防抖窗口也不会补写')
    if (inFlight) {
      await acknowledge(f)
      await press(f, editor, '取消')
      assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
      assert.match(text(row(editor, 'p/m')), /¥7 \/ ¥0/, '确认的普通价未被悬空草稿覆盖')
    }
  }))
}
test('自动补的零价置底，展开查看后继续改普通价格不会重复补兜底', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '3'); await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f)), [rule(3, 'p/m')])
  // 完成写成功后回到列表,补出的零价留在表里
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['p/m', '*/*'])
  const detail = await expandFallback(f, editor)
  assert.match(text(detail), /输入¥0输出¥0缓存读¥0缓存写¥0/)
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 1)
  await openRow(f, editor, 'p/m'); await set(f, editor, '输入', '4')
  assert.equal(f.saves.length, 1, '改值本身不写')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f, 1)), [rule(4, 'p/m')])
  await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 2)
}))

test('改价在飞时禁删，写入确认后删除普通模型只留下已落盘的兜底', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '7')
  await press(f, editor, '完成')
  assert.ok(button(editor, '删除模型价格').props.disabled, '旧请求未确认前不得删除')
  assert.equal(f.saves.length, 1)
  assert.deepEqual(beforeZeroFallback(await acknowledge(f)), [rule(7, 'p/m')])
  // 写入确认后表单已关闭:重新打开该行时旧写入早已确认,删除是新的有意动作,由「完成」发一次
  assert.equal(button(editor, '删除模型价格'), undefined, '写成功后回到列表,列表上没有删除入口')
  await openRow(f, editor, 'p/m')
  const form = () => nodes(editor.tree).find(n => n.type === 'fieldset' && n.props.className?.includes('ud-model-form'))
  assert.ok(form(), '重新打开停在表单里')
  assert.ok(!button(editor, '删除模型价格').props.disabled, '旧写入已确认,删除可用')
  await confirm(f, editor, '删除模型价格')
  assert.equal(f.saves.length, 1, '删除只改草稿,不发请求')
  // 删除刀收起表单:回到列表后由工具栏「保存」写一次
  assert.deepEqual(listedModels(editor), ['*/*'], '删除后回到列表')
  await press(f, editor, '保存')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f, 1)), [])
  assert.deepEqual(listedModels(editor), ['*/*']); await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 2)
}))

for (const persisted of [false, true]) {
  test(`首次改价${persisted ? '已落盘但丢失回包' : '未落盘'}时禁删，取消重读后删除只保留真实存量`, t => withFixture(t, async f => {
    const editor = await startEdit(f); await set(f, editor, '输入', '7')
    await press(f, editor, '完成')
    const attempted = f.saves[0].body.rules
    assert.deepEqual(beforeZeroFallback(attempted), [rule(7, 'p/m')])
    f.saves[0].reject(new Error('连接中断')); await f.settle()
    assert.ok(button(editor, '删除模型价格').props.disabled, '读回或成功重试前不能把草稿当成已落盘价格')
    assert.ok(!button(editor, '完成').props.disabled)
    await set(f, editor, '输入', '')
    assert.equal(f.saves.length, 1, '改值本身不写')
    assert.ok(button(editor, '删除模型价格').props.disabled, '修改草稿不代表先前写入结果已知')
    await press(f, editor, '取消'); await f.advance(AUTOSAVE_MS)
    assert.equal(f.saves.length, 1); assert.equal(f.gets.length, 2)
    const staleActions = nodes(editor.tree).filter(n => n.type === 'button' && (text(n) === '删除模型价格' || /删除模型价格|编辑规则 #/.test(n.props['aria-label'] ?? '')))
    assert.ok(staleActions.every(n => n.props.disabled), '重读返回前不能从旧规则表编辑或删除')
    f.resolve(f.gets[1], persisted ? { revision: 2, rules: attempted } : { revision: 1, rules: [rule(1, 'p/m')] })
    await f.settle(); assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
    await openRow(f, editor, 'p/m'); await confirm(f, editor, '删除模型价格')
    assert.equal(f.saves.length, 1, '删除只改草稿,不发请求')
    // 删除刀收起表单:回到列表后由工具栏「保存」写一次
    assert.deepEqual(listedModels(editor), ['*/*'], '删除后回到列表')
    await press(f, editor, '保存')
    assert.deepEqual(await acknowledge(f, 1), [zero])
    assert.deepEqual(listedModels(editor), ['*/*'])
    await f.advance(AUTOSAVE_MS); assert.equal(f.saves.length, 2)
  }))
}

test('新建首个普通模型只填模型键，点完成才写入四桶零价', t => withFixture(t, async f => {
  const editor = await start(f)
  await set(f, editor, '主表达式', 'p/free')
  await expectNoPost(f)
  await press(f, editor, '完成')
  assert.equal(f.saves.length, 1)
  assert.deepEqual(beforeZeroFallback(f.saves[0].body.rules), [{ model: 'p/free', currency: '¥', conditions: [], price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }])
  assert.ok(button(editor, '完成'), '写入在飞时表单仍在')
  await acknowledge(f)
  // 写回已无改动:表单随写回收起,不再写第二次
  assert.equal(button(editor, '完成'), undefined, '写回后表单已关闭')
  await f.advance(AUTOSAVE_MS)
  assert.equal(f.saves.length, 1, '已无改动时不再写')
}))

for (const missing of ['主表达式', '输入', '输出']) {
  test(`新建时显式清空${missing}会阻止自动保存`, t => withFixture(t, async f => {
    const editor = await start(f)
    await set(f, editor, '主表达式', 'p/m'); await set(f, editor, missing, '')
    await expectNoPost(f)
    assert.equal(field(editor, missing).props.value, '')
  }))
}

test('有同名旧时段价时，新建不能覆盖它；取消后直接点击该行编辑原时段', t => withFixture(t, async f => {
  const editor = await start(f, [rule(2, 'a/b', weekdays)])
  await set(f, editor, '主表达式', 'a/b'); await set(f, editor, '输入', '8'); await set(f, editor, '输出', '9')
  await expectNoPost(f)
  await press(f, editor, '取消'); await openRow(f, editor, 'a/b')
  assert.equal(Number(field(editor, '输入').props.value), 2)
  assert.equal(button(editor, '一').props['aria-pressed'], true)
  await set(f, editor, '输入', '4')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await autosavedRules(f)).map(r => [r.model, r.conditions, r.price.input]), [['a/b', weekdays, 4]])
}))

test('旧模型的日期范围倒置时，编辑另一模型会指出应修复的键', t => withFixture(t, async f => {
  const invalid = rule(2, 'legacy/broken', [{ kind: 'dateRange', from: '2026-06-30', to: '2026-06-01' }])
  const editor = await start(f, [invalid, rule(1, 'p/m')], 'p/m')
  await set(f, editor, '输入', '4')
  await press(f, editor, '完成'); await expectNoPost(f)
  assert.match(byRole(editor, 'alert').map(text).join(' '), /legacy\/broken/)
  await press(f, editor, '取消'); await openRow(f, editor, 'legacy/broken')
  await set(f, editor, '从', '2026-06-01')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await autosavedRules(f)).map(r => [r.model, r.price.input, r.conditions]), [
    ['legacy/broken', 2, [{ kind: 'dateRange', from: '2026-06-01', to: '2026-06-01' }]], ['p/m', 1, []],
  ])
}))

test('多层通配同表单允许改名并改时段，其他模型和默认缓存保真', t => withFixture(t, async f => {
  const base = { ...rule(2, 'p/*'), price: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0.75 } }
  const monthly = [{ kind: 'monthDays', from: 1, to: 31 }]
  const editor = await start(f, [base, rule(9, 'q/other'), rule(4, 'p/*', monthly)], 'p/*')
  await set(f, editor, '主表达式', 'q/other'); await expectNoPost(f)
  await set(f, editor, '主表达式', 'p/new-*'); await set(f, editor, '输入', '8', 1); await set(f, editor, '从', '26')
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await autosavedRules(f))
  assert.deepEqual(posted.map(r => [r.model, r.price, r.conditions]), [
    ['p/new-*', { input: 2, output: 3, cacheRead: 0, cacheWrite: 0.75 }, []],
    ['q/other', { input: 9, output: 0, cacheRead: 0, cacheWrite: 0 }, []],
    ['p/new-*', { input: 8, output: 0, cacheRead: 0, cacheWrite: 0 }, [{ kind: 'monthDays', from: 26, to: 31 }]],
  ])
}))

test('新增时段价须由用户触发；从普通价复制四桶并仅修改指定窗口', t => withFixture(t, async f => {
  const editor = await start(f, [rule(3, 'p/m')], 'p/m')
  assert.equal(nodes(editor.tree).filter(n => n.type === 'select' && n.props.value === 'dailyWindow').length, 0)
  await expectNoPost(f); await press(f, editor, '+ 添加时段价')
  for (const label of ['缓存读', '缓存写']) {
    const timedInput = field(editor, label, 1)
    assert.ok(!nodes(editor.tree).some(n => n.type === 'details' && nodes(n).includes(timedInput)))
  }
  await set(f, editor, '从', '08:30'); await set(f, editor, '至', '09:30'); await set(f, editor, '输出', '7', 1)
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await autosavedRules(f))
  assert.deepEqual(posted.map(r => [r.model, r.price, r.conditions]), [
    ['p/m', { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 }, []],
    ['p/m', { input: 3, output: 7, cacheRead: 0, cacheWrite: 0 }, [{ kind: 'dailyWindow', from: '08:30', to: '09:30' }]],
  ])
}))

test('只有工作日价时显式添加默认价，零价层和原工作日价共同保存', t => withFixture(t, async f => {
  const timed = rule(3, 'p/*', weekdays)
  const editor = await start(f, [timed], 'p/*')
  await expectNoPost(f)
  await press(f, editor, '+ 添加默认价')
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await autosavedRules(f))
  assert.deepEqual(posted, [timed, { model: 'p/*', currency: '¥', conditions: [], price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }])
}))

test('一个时段有两个条件时可删除其一，最后的条件受保护', t => withFixture(t, async f => {
  const window = { kind: 'dailyWindow', from: '08:30', to: '09:30' }
  const editor = await start(f, [rule(3, 'p/m', [...weekdays, window])], 'p/m')
  await press(f, editor, '删除条件')
  const remove = button(editor, '删除条件')
  assert.ok(remove?.props.disabled)
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await autosavedRules(f))
  assert.deepEqual(posted.map(r => [r.model, r.conditions, r.price.input]), [['p/m', [window], 3]])
}))

test('两条分时价删除其一，另一层的条件和价格原样保存', t => withFixture(t, async f => {
  const tuesday = [{ kind: 'weekdays', days: [2] }]
  const editor = await start(f, [rule(2, 'p/m', weekdays), rule(3, 'p/m', tuesday)], 'p/m')
  await press(f, editor, '删除这一层')
  assert.equal(button(editor, '二').props['aria-pressed'], true)
  await press(f, editor, '完成')
  const posted = beforeZeroFallback(await autosavedRules(f))
  assert.deepEqual(posted.map(r => [r.model, r.conditions, r.price.input]), [['p/m', tuesday, 3]])
}))

test('取消后切换另一模型与添加表单，各自恢复确认数据或空草稿', t => withFixture(t, async f => {
  const editor = await start(f, [rule(4, 'p/m'), rule(3, 'q/*', weekdays)], 'p/m')
  await set(f, editor, '输入', '44'); await press(f, editor, '+ 添加时段价')
  await press(f, editor, '取消'); await openRow(f, editor, 'q/*')
  assert.deepEqual(byRole(editor, 'combobox').map(n => n.props.value), ['q/*'])
  assert.equal(Number(field(editor, '输入').props.value), 3); assert.equal(button(editor, '一').props['aria-pressed'], true)
  await press(f, editor, '完成'); await press(f, editor, '新增规则')
  assert.deepEqual(byRole(editor, 'combobox').map(n => n.props.value), [''])
  assert.equal(field(editor, '输入').props.value, 0); assert.equal(button(editor, '一'), undefined)
  await press(f, editor, '取消'); await openRow(f, editor, 'p/m')
  assert.equal(Number(field(editor, '输入').props.value), 4); assert.equal(button(editor, '一'), undefined)
  await expectNoPost(f)
}))

for (const navigate of [false, true]) {
  test(`模型候选键盘${navigate ? '选中后回车采用建议' : '直接回车保留手输键'}`, t => withFixture(t, async f => {
    const editor = await start(f)
    await set(f, editor, '主表达式', 'p/m')
    const key = async value => { field(editor, '主表达式').props.onKeyDown({ key: value, preventDefault() {}, stopPropagation() {} }); await f.settle() }
    assert.deepEqual(byRole(editor, 'option').map(text), ['a/p/m'])
    if (navigate) await key('ArrowDown')
    await key('Enter'); assert.equal(field(editor, '主表达式').props.value, navigate ? 'a/p/m' : 'p/m')
  }, { observed: [{ model: 'a/p/m' }] }))
}

test('改值期间一秒内不发请求，点完成才发一次且只发最新值', t => withFixture(t, async f => {
  const editor = await startEdit(f)
  await set(f, editor, '输入', '5'); await f.advance(AUTOSAVE_MS - 1)
  await set(f, editor, '输入', '51'); await f.advance(AUTOSAVE_MS - 1)
  assert.equal(f.saves.length, 0, '没点完成不写'); await f.advance(1)
  assert.equal(f.saves.length, 0, '等过一秒也不补写')
  await press(f, editor, '完成')
  assert.deepEqual(savedInputs(f), [51], '只发最终值')
  assert.ok(button(editor, '完成'), '写入在飞时表单仍在')
  await acknowledge(f)
  assert.equal(button(editor, '完成'), undefined, '写成功后已回到列表')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
  await openRow(f, editor, 'p/m')
  assert.equal(Number(field(editor, '输入').props.value), 51)
}))

test('完成会立即提交并返回列表，重新打开无改动再完成不会 POST', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '6'); await press(f, editor, '完成')
  assert.deepEqual(savedInputs(f), [6])
  assert.ok(button(editor, '完成'), '写入在飞时表单仍在'); await acknowledge(f)
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '写成功后回到列表')
  await openRow(f, editor, 'p/m')
  assert.equal(Number(field(editor, '输入').props.value), 6); await press(f, editor, '完成'); await f.advance(AUTOSAVE_MS)
  assert.ok(row(editor, 'p/m')); assert.equal(f.saves.length, 1)
}))

test('首次保存后重新打开再改输入价，两项显式清空的缓存价保留首次落盘值', t => withFixture(t, async f => {
  const editor = await start(f); await set(f, editor, '主表达式', 'p/*'); await set(f, editor, '输入', '2'); await set(f, editor, '输出', '8')
  await set(f, editor, '缓存读', ''); await set(f, editor, '缓存写', '')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await autosavedRules(f)).map(r => r.price), [{ input: 2, output: 8, cacheRead: 2, cacheWrite: 2 }])
  await openRow(f, editor, 'p/*')
  await set(f, editor, '输入', '3')
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f, 1)).map(r => [r.model, r.price]), [['p/*', { input: 3, output: 8, cacheRead: 2, cacheWrite: 2 }]])
  await f.advance(AUTOSAVE_MS)
  assert.equal(f.saves.length, 2, '第二次完成写一次,之后不再写')
}))

test('完成触发的 POST 在飞时表单仍打开不发二次请求，回包后关闭回到列表', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '2')
  assert.equal(f.saves.length, 0, '改值本身不写')
  await press(f, editor, '完成')
  assert.deepEqual(savedInputs(f), [2])
  // 在飞期间不 resolve 就先观察:表单仍在、按钮置灰、不再发请求
  assert.ok(button(editor, '完成'), '写入在飞时表单仍打开')
  assert.ok(button(editor, '完成').props.disabled, '在飞期间完成置灰')
  assert.equal(f.saves.length, 1, '在飞时不追加新请求')
  await acknowledge(f); await f.advance(AUTOSAVE_MS)
  assert.ok(!button(editor, '完成'), '写成功后关闭表单')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '回到列表')
  assert.match(text(row(editor, 'p/m')), /¥2 \/ ¥0/)
  assert.equal(f.saves.length, 1, '不再补写')
}))

test('一个请求在飞时继续编辑，只串行追加最新值且回包不覆盖表单', t => withFixture(t, async f => {
  const editor = await startEdit(f)
  await set(f, editor, '输入', '2')
  assert.equal(f.saves.length, 0, '改值本身不写')
  await press(f, editor, '完成')
  // 在飞期间提交按钮置灰,提交只发一次
  assert.ok(button(editor, '完成').props.disabled, '在飞期间不能再用完成')
  await set(f, editor, '输入', '7'); await set(f, editor, '输入', '9')
  assert.deepEqual(savedInputs(f), [2], '在飞时不追加新请求')
  await acknowledge(f)
  // 在飞时改过草稿:回包不覆盖在途新输入,也不能收表单
  assert.equal(Number(field(editor, '输入').props.value), 9, '回包不覆盖在途新输入')
  assert.ok(row(editor, '*/*') === undefined && button(editor, '完成'), '在途改动未保存,表单仍在')
  assert.deepEqual(savedInputs(f), [2], '回包不额外补写')
  // 草稿里还留着 9 未保存,再点一次完成才写第二次并回到列表
  await press(f, editor, '完成')
  assert.deepEqual(savedInputs(f), [2, 9])
  await acknowledge(f, 1)
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '写成功后回到列表'); assert.equal(f.saves.length, 2)
}))

test('完成写一次回到列表后再取消下一轮编辑，仅丢弃该轮草稿', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '3')
  await press(f, editor, '完成')
  const first = beforeZeroFallback(await acknowledge(f))
  assert.deepEqual(first.map(r => r.price.input), [3])
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '完成写成功后回到列表')
  await openRow(f, editor, 'p/m'); await set(f, editor, '输入', '7'); await press(f, editor, '取消')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '取消回到列表')
  await openRow(f, editor, 'p/m')
  assert.equal(Number(field(editor, '输入').props.value), 3, '取消丢弃未保存的 7')
  assert.equal(f.saves.length, 1)
}))

test('切页不丢未保存草稿，只有取消才丢弃', t => withFixture(t, async f => {
  const editor = await list(f, [rule(1, 'p/m'), rule(4, 'q/other')])
  await openRow(f, editor, 'q/other'); await set(f, editor, '输入', '9')
  assert.equal(f.saves.length, 0, '改值本身不写')
  // 切到模型页再切回:编辑器始终挂载,草稿跟着回来
  await selectTab(f, editor, '模型视图'); await selectTab(f, editor, '规则视图')
  assert.equal(Number(field(editor, '输入').props.value), 9, '切页不丢草稿')
  assert.equal(f.saves.length, 0, '切页不写盘')
  await press(f, editor, '取消'); await openRow(f, editor, 'q/other')
  assert.equal(Number(field(editor, '输入').props.value), 4, '取消才丢弃草稿')
}))

for (const next of ['', '1']) {
  test(`保存前${next === '' ? '清空必填项' : '恢复确认值'}不留待发写入`, t => withFixture(t, async f => {
    const editor = await startEdit(f); await set(f, editor, '输入', '7')
    await set(f, editor, '输入', next); await expectNoPost(f)
    assert.equal(String(field(editor, '输入').props.value), next)
  }))
}

test('改价后改回原价再卸载，旧表无兜底也不触发补写', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '7')
  assert.equal(f.saves.length, 0)
  await set(f, editor, '输入', '1'); f.unmount(editor); await expectNoPost(f)
  assert.equal(f.lateState, 0)
}))

test('请求在飞时改回原价再卸载，只留下已发出的那次写入且不写卸载状态', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '7'); await press(f, editor, '完成')
  assert.deepEqual(savedInputs(f), [7])
  await set(f, editor, '输入', '1'); f.unmount(editor)
  await f.advance(AUTOSAVE_MS * 2); assert.deepEqual(savedInputs(f), [7])
  assert.deepEqual(beforeZeroFallback(await acknowledge(f)), [rule(7, 'p/m')])
  await f.advance(AUTOSAVE_MS * 2); assert.deepEqual(savedInputs(f), [7]); assert.equal(f.lateState, 0)
}))

for (const persisted of [false, true]) {
  test(`在飞时撤回到原价，首写${persisted ? '丢回包' : '未落盘'}先读回再决定是否补偿`, t => withFixture(t, async f => {
    const editor = await startEdit(f); await set(f, editor, '输入', '7'); await press(f, editor, '完成')
    const attempted = f.saves[0].body.rules
    assert.deepEqual(beforeZeroFallback(attempted), [rule(7, 'p/m')])
    await set(f, editor, '输入', '1'); await f.advance(AUTOSAVE_MS)
    assert.equal(f.gets.length, 1, '首个 POST 结束前读到的旧值不能用来决定是否补偿')
    // 写入结果未知:既不自动补写,也不自作主张读回,草稿照留
    f.saves[0].reject(new Error('连接中断')); await f.advance(AUTOSAVE_MS * 2)
    assert.equal(f.saves.length, 1, '落盘结果未知时不得抢先补写')
    assert.equal(f.gets.length, 1, '失败后未再动草稿时不额外读回')
    assert.equal(Number(field(editor, '输入').props.value), 1, '失败不把草稿退回成已落盘值')
    assert.match(text(editor.tree), /断网|连接中断|失败/)
    // 真实点击前先把「输入」改回确认值 1,确保撤回态才是当前草稿
    await set(f, editor, '输入', '1'); await f.advance(AUTOSAVE_MS * 2)
    assert.equal(f.saves.length, 1, '撤回只是草稿,不写')
    assert.equal(f.gets.length, 1, '撤回也不触发自动读回')
    // 用户点完成:结果未知时须先以新的定价 GET 核对上次写入,而不是直接关表单
    await press(f, editor, '完成')
    assert.equal(f.gets.length, 2, '须以新的定价 GET 核对上次写入结果')
    assert.equal(f.saves.length, 1, '核对未回前不得写')
    f.resolve(f.gets[1], persisted ? { revision: 2, rules: attempted } : { revision: 1, rules: [rule(1, 'p/m')] })
    await f.settle(); await f.advance(AUTOSAVE_MS * 2)
    assert.deepEqual(savedInputs(f)[0], 7)
    // 首写未落盘时服务端始终没有 7；服务端已落盘时须把撤回值 1 写回
    if (persisted) assert.deepEqual(beforeZeroFallback(await acknowledge(f, 1)), [rule(1, 'p/m')])
    await f.advance(AUTOSAVE_MS * 2)
    assert.deepEqual(savedInputs(f), persisted ? [7, 1] : [7])
    assert.deepEqual(listedModels(editor), ['*/*', 'p/m'])
    assert.match(text(row(editor, 'p/m')), /¥1 \/ ¥0/)
  }))
}

test('写入结果未知后改新价，点完成按当前草稿写一次且不读回', t => withFixture(t, async f => {
  const editor = await startEdit(f)
  await set(f, editor, '输入', '7'); await press(f, editor, '完成')
  const attempted = f.saves[0].body.rules
  await set(f, editor, '输入', '1'); f.saves[0].reject(new Error('断网')); await f.advance(AUTOSAVE_MS * 2)
  assert.equal(f.gets.length, 1, '写入结果未知不改动草稿前不读回')
  // 读回结果未知时,改动只是草稿,不得自行补写
  await set(f, editor, '输入', '9')
  await f.advance(AUTOSAVE_MS * 2); assert.equal(f.saves.length, 1, '改动只是草稿,不得自行补写')
  // 草稿已不是撤回态:再点完成按当前草稿写一次,不必为核对旧表而多跑一次 GET
  await press(f, editor, '完成')
  assert.deepEqual(beforeZeroFallback(f.saves[1].body.rules), [rule(9, 'p/m')], '按当前草稿 9 提交')
  assert.equal(f.gets.length, 1, '改新价时不额外读回')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f, 1)), [rule(9, 'p/m')])
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '写成功后回到列表')
  // 第二轮:删除该模型价格后回到列表,再用工具栏「保存」写一次且兜底保留
  await openRow(f, editor, 'p/m'); await confirm(f, editor, '删除模型价格')
  assert.deepEqual(listedModels(editor), ['*/*'], '删除后回到列表')
  await press(f, editor, '保存')
  assert.deepEqual(beforeZeroFallback(await acknowledge(f, 2)), [])
  assert.deepEqual(listedModels(editor), ['*/*'], '写成功后仍是只剩兜底')
  await f.advance(AUTOSAVE_MS * 2)
  assert.equal(f.saves.length, 3, '每轮只写一次,之后不再写')
  assert.deepEqual(f.saves[0].body.rules, attempted)
}))

test('断网保留当前草稿，停留不循环重试，再点完成重试仅写一次', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '5'); await press(f, editor, '完成')
  f.saves[0].reject(new Error('断网')); await f.advance(AUTOSAVE_MS * 4)
  assert.equal(f.saves.length, 1); assert.equal(Number(field(editor, '输入').props.value), 5); assert.match(text(editor.tree), /断网|失败/)
  assert.ok(button(editor, '完成'), '失败后表单仍在')
  assert.equal(button(editor, '保存'), undefined, '编辑态没有工具栏保存')
  await press(f, editor, '完成'); assert.deepEqual(savedInputs(f), [5, 5]); await acknowledge(f, 1)
  assert.equal(f.gets.length, 1, '明确重试新价格不必读回旧表')
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '重试成功回到列表')
  await f.advance(AUTOSAVE_MS)
  assert.equal(f.saves.length, 2)
}))

test('丢失写入响应后取消时重读，重读失败不展示旧价，恢复后使用服务端实价', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '7'); await press(f, editor, '完成')
  const stored = f.saves[0].body.rules; f.saves[0].reject(new Error('回包丢失')); await f.settle()
  assert.ok(button(editor, '完成'), '回包丢失后表单仍在')
  // 取消即离开草稿:结果未知时必须重读,不能拿旧缓存冒充服务端实价
  await press(f, editor, '取消')
  assert.equal(f.gets.length, 2); f.gets[1].reject(new Error('断网')); await f.settle(); assert.equal(row(editor, 'p/m'), undefined)
  await press(f, editor, '重新加载定价'); f.resolve(f.gets[2], { revision: 2, rules: stored }); await f.settle(); await openRow(f, editor, 'p/m')
  assert.equal(Number(field(editor, '输入').props.value), 7); assert.equal(f.saves.length, 1)
}))

test('删除多层模型须确认，只移除本键价格，剩余普通组在所有全局层之前', t => withFixture(t, async f => {
  const editor = await start(f, [rule(8), rule(3, 'p/m'), rule(5, '*/*', daytime), rule(2, 'q/other'), rule(4, 'p/m', weekdays)], 'p/m')
  await confirm(f, editor, '删除模型价格')
  await press(f, editor, '保存')
  assert.deepEqual(await autosavedRules(f), [rule(2, 'q/other'), rule(8), rule(5, '*/*', daytime)])
  assert.deepEqual(ruleArticles(editor).map(ruleName), ['q/other', '*/*'])
}))

test('设置页的定价与显示分区默认折叠，分区分别展开', t => withFixture(t, async f => {
  const panel = f.panel()
  for (const component of ['StatsLineOptions', 'PricingSection']) {
    const section = byComponent(panel, component); const owner = f.mount(section.type, section.props)
    const fold = byComponent(owner, 'SectionFold'); const view = f.mount(fold.type, { ...fold.props, children: fold.children })
    assert.equal(view.tree.children[0].props['aria-expanded'], false); assert.equal(view.tree.children[1].props.hidden, true)
    if (component === 'StatsLineOptions') { assert.match(text(owner.tree), /显示补全/); assert.match(text(owner.tree), /最近请求/) }
    await click(f, view.tree.children[0]); assert.equal(byComponent(owner, 'SectionFold').props.open, true)
  }
}))

test('仅常规通配和分时通配时，折叠标题显示规则总数', t => withFixture(t, async f => {
  const panel = f.panel()
  f.resolve(f.gets[0], { revision: 1, rules: [rule(), rule(3, 'p/*'), rule(4, 'p/*', weekdays)] })
  await f.settle()
  const section = byComponent(panel, 'PricingSection')
  const holder = f.mount(section.type, section.props)
  const fold = byComponent(holder, 'SectionFold')
  const header = f.mount(fold.type, { ...fold.props, children: fold.children }).tree.children[0]
  assert.match(text(header), /3 条规则/)
  assert.doesNotMatch(text(header), /未配置/)
}))

test('有效定价表保留新增入口，两种视图均不提供停用或清空入口', t => withFixture(t, async f => {
  const editor = await list(f, [rule(), rule(2, 'a/b', weekdays)])
  assert.ok(button(editor, '新增规则'))
  for (const tab of ['规则视图', '模型视图']) {
    await selectTab(f, editor, tab)
    assert.equal(button(editor, '停用定价'), undefined); assert.equal(button(editor, '重置为零价'), undefined)
  }
  await expectNoPost(f)
}))

test('COST-10 旧全局价缺币种，真实 GET 后编辑其他模型并经 POST 保存，重开仍可读回', t => withFixture(t, async f => {
  const legacy = { model: '*/*', price: { input: 7, output: 3, cacheRead: 0, cacheWrite: 2 } }
  const original = rule(1, 'p/m')
  let record = { rules: [original, legacy], revision: 4 }
  const table = { get: () => record, put: async (_, next) => { record = structuredClone(next) } }
  const facility = { open: async () => ({ table: () => table }) }
  let store = new PricingStore(facility)
  const routes = new Map()
  registerUsageRoutes({ effect: fn => fn(), webServer: { register: route => { routes.set(route.path, route) } } }, {
    pricing: { active: true, ready: () => store.readyPromise(), rules: () => store.rules(), revision: () => store.revision(),
      get invalid() { return store.invalid }, replace: rules => store.replace(rules) },
  })
  const request = async (item = {}) => {
    const url = '/api/usage-dash/pricing'
    const req = Object.assign(Readable.from(item.body ? [JSON.stringify(item.body)] : []), {
      url, method: item.body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
    })
    const res = { writeHead() {}, end(body) { this.json = JSON.parse(body) } }
    await routes.get(url).handler(req, res)
    assert.equal(res.statusCode, 200, JSON.stringify(res.json))
    item.resolve?.({ json: async () => res.json })
    await f.settle()
    return res.json.value
  }
  const editor = f.editor()
  assert.deepEqual((await request(f.gets[0])).rules, [original, legacy])
  await openRow(f, editor, 'p/m'); await press(f, editor, '完成'); await expectNoPost(f)
  await changeProbePrice(f, editor, 5); await press(f, editor, '完成')
  assert.equal(f.saves.length, 1)
  await request(f.saves[0])
  assert.equal(button(editor, '完成'), undefined)
  store = new PricingStore(facility)
  assert.deepEqual(await request(), { revision: 5, rules: [rule(5, 'p/m'), { ...legacy, currency: null, conditions: [] }] })
}))

test('COST-11a 过期后读到坏表，撤下共享价格和新旧编辑入口，确认重置才能再次编辑', t => withFixture(t, async f => {
  const stats = f.stats(), chip = f.chip(), old = await startEdit(f)
  await set(f, old, '输入', '9')
  const staleDone = button(old, '完成')
  assert.match(text(stats.tree), /¥1\.00/); assert.match(text(chip.tree), /¥1\.00/)
  await f.advance(PRICING_TTL_MS + 1)
  const editor = f.editor()
  assert.equal(f.gets.length, 2)
  f.resolve(f.gets[1], { revision: 1, invalid: true }); await f.settle()
  assert.doesNotMatch(text(stats.tree) + text(chip.tree), /¥1\.00/)
  for (const form of [old, editor]) {
    assert.ok(button(form, '重新加载定价')); assert.ok(button(form, '重置为零价'))
    assert.equal(button(form, '完成'), undefined); assert.equal(button(form, '新增规则'), undefined)
    assert.deepEqual(listedModels(form), [])
  }
  await click(f, staleDone); await expectNoPost(f)
  await confirm(f, editor, '重置为零价')
  assert.deepEqual(f.saves.map(item => item.body), [{ rules: [] }])
  f.resolve(f.saves[0], { revision: 2, rules: [zero] }); await f.settle()
  assert.match(text(stats.tree), /¥0\.00/)
  for (const form of [old, editor]) {
    await selectTab(f, form, '规则视图')
    assert.deepEqual(listedModels(form), ['*/*'])
    assert.equal(button(form, '重置为零价'), undefined)
  }
  assert.equal(f.gets.length, 2)
}))

test('COST-11a 写入回包丢失后读回坏表，旧价也应从共享消费者撤下', t => withFixture(t, async f => {
  const stats = f.stats(), editor = await startEdit(f)
  await set(f, editor, '输入', '9'); await press(f, editor, '完成')
  f.saves[0].reject(new Error('断网')); await f.settle()
  await press(f, editor, '取消')
  f.resolve(f.gets[1], { revision: 2, invalid: true }); await f.settle()
  assert.doesNotMatch(text(stats.tree), /¥1\.00/)
  assert.ok(button(editor, '重置为零价'))
  assert.equal(f.saves.length, 1)
}))

test('COST-11b 过期后请求失败仍可沿用已知价，但不得提供重置', t => withFixture(t, async f => {
  const stats = f.stats(); f.resolve(f.gets[0], price(1)); await f.advance(PRICING_TTL_MS + 1)
  const editor = f.editor()
  f.gets[1].reject(new Error('断网')); await f.settle()
  assert.match(text(stats.tree), /¥1\.00/)
  assert.equal(button(editor, '重置为零价'), undefined)
  assert.equal(f.saves.length, 0)
}))

test('COST-11c 坏表之后才收到旧保存回包，不恢复旧编辑入口', t => withFixture(t, async f => {
  const stats = f.stats(), editor = await startEdit(f)
  await set(f, editor, '输入', '3'); await press(f, editor, '完成')
  await f.advance(PRICING_TTL_MS + 1); f.panel()
  f.resolve(f.gets[1], { revision: 3, invalid: true }); await f.settle()
  assert.ok(button(editor, '重置为零价'))
  await acknowledge(f, 0, 2)
  assert.doesNotMatch(text(stats.tree), /¥3\.00/)
  assert.ok(button(editor, '重置为零价'))
  assert.equal(f.saves.length, 1)
}))

test('COST-11c 迟到的过期坏表 GET 不覆盖已确认的较新价格', t => withFixture(t, async f => {
  const stats = f.stats(), editor = await startEdit(f)
  await f.advance(PRICING_TTL_MS + 1); f.panel()
  await set(f, editor, '输入', '3'); await press(f, editor, '完成'); await acknowledge(f)
  f.resolve(f.gets[1], { revision: 1, invalid: true }); await f.settle()
  assert.match(text(stats.tree), /¥3\.00/)
  assert.equal(button(editor, '重置为零价'), undefined)
}))

test('读取失败只允许重试，实际读到畸形数据才允许显式重置', t => withFixture(t, async f => {
  const editor = f.editor()
  f.gets[0].reject(new Error('断网')); await f.settle()
  assert.equal(button(editor, '重置为零价'), undefined)
  await press(f, editor, '重新加载定价')
  f.resolve(f.gets[1], { revision: 1, invalid: true }); await f.settle()
  await confirm(f, editor, '重置为零价')
  assert.deepEqual(f.saves.map(request => request.body.rules), [[]])
  await acknowledge(f)
  assert.equal(f.gets.length, 2)
  assert.ok(button(editor, '配置定价'))
  await selectTab(f, editor, '规则视图'); assert.ok(button(editor, '新增规则'))
  assert.deepEqual(listedModels(editor), ['*/*'])
}))

test('重置写入失败保留不可用态并提供重新加载', t => withFixture(t, async f => {
  const editor = f.editor()
  f.resolve(f.gets[0], { revision: 1, rules: [{ model: 'legacy/m' }] }); await f.settle()
  await confirm(f, editor, '重置为零价')
  f.saves[0].reject(new Error('断网')); await f.settle()
  assert.match(text(editor.tree), /断网/)
  assert.ok(button(editor, '重新加载定价'))
  assert.equal(button(editor, '新增规则'), undefined)
}))

for (const retry of [true, false]) {
  test(`列表改币种遇断网，${retry ? '重试' : '丢弃'}后编辑基于服务端确认的币种`, t => withFixture(t, async f => {
    const rules = [rule(), rule(3, 'p/*'), rule(5, '*/*', weekdays)]
    const editor = await list(f, rules)
    await press(f, editor, '$')
    // 换币种只是列表草稿:改完不写,直到点「保存」
    await f.advance(AUTOSAVE_MS * 2); assert.equal(f.saves.length, 0)
    await press(f, editor, '保存')
    assert.deepEqual(f.saves[0].body.rules, [rules[1], rules[0], rules[2]].map(r => ({ ...r, currency: '$' })))
    f.saves[0].reject(new Error('断网')); await f.advance(AUTOSAVE_MS * 2)
    assert.equal(f.saves.length, 1)
    assert.match(text(editor.tree), /失败/)
    if (retry) {
      await press(f, editor, '保存'); assert.deepEqual(f.saves[1].body, f.saves[0].body); await acknowledge(f, 1)
    } else {
      await press(f, editor, '丢弃本次未保存的规则')
      f.resolve(f.gets[1], { revision: 1, rules }); await f.settle()
    }
    await openRow(f, editor, 'p/*'); await set(f, editor, '输入', '4')
    await press(f, editor, '完成')
    const symbol = retry ? '$' : '¥'
    assert.deepEqual(f.saves.at(-1).body.rules.map(r => [r.model, r.currency, r.price.input]), [['p/*', symbol, 4], ['*/*', symbol, 1], ['*/*', symbol, 5]])
  }))
}

test('P1 首次并行挂载多个消费者只发一个定价 GET', t => withFixture(t, async f => {
  f.stats(); f.stats(); f.panel(); f.editor(); assert.equal(f.gets.length, 1)
}))

test('P2/P4 编辑器确认后底栏与气泡费用更新，面板区间各刷新一次', t => withFixture(t, async f => {
  const stats = f.stats(), chip = f.chip(), editor = f.editor(); f.resolve(f.gets[0], price(1)); await f.settle()
  assert.match(text(stats.tree), /¥1\.00/); assert.match(text(chip.tree), /¥1\.00/)
  const count = () => f.requests.filter(r => r.path.endsWith('/range')).length, before = count()
  await changeProbePrice(f, editor, 2); await press(f, editor, '完成'); await autosavedRules(f)
  assert.match(text(stats.tree), /¥2\.00/); assert.match(text(chip.tree), /¥2\.00/); assert.equal(count(), before + 2)
}))

test('P3/P8 初始化与相同 revision 的 TTL 刷新不重复请求区间', t => withFixture(t, async f => {
  f.panel(); f.resolve(f.gets[0], price(1)); await f.settle()
  assert.equal(f.requests.filter(r => r.path.endsWith('/range')).length, 2)
  await f.advance(PRICING_TTL_MS + 1); f.panel(); f.resolve(f.gets.at(-1), price(1)); await f.settle()
  assert.equal(f.requests.filter(r => r.path.endsWith('/range')).length, 4)
}))

test('P6/P9 定价 POST 成功后迟到的 GET 不使价格回退', t => withFixture(t, async f => {
  const editor = await list(f, price(1).rules)
  const before = f.gets.length
  await f.advance(PRICING_TTL_MS + 1)
  const stats = f.stats(), old = f.gets[before]
  assert.equal(f.gets.length, before + 1)
  await changeProbePrice(f, editor, 3); await press(f, editor, '完成'); await acknowledge(f, 0, 3)
  assert.deepEqual(listedModels(editor), ['*/*', 'p/m'], '写成功后回到列表')
  f.resolve(old, price(2)); await f.settle(); assert.match(text(stats.tree), /¥3\.00/)
  const remount = f.stats(); await f.settle(); assert.match(text(remount.tree), /¥3\.00/)
}))

test('P7 另一消费者仍在 TTL 取价时写入成功，面板仍按新价格刷新', t => withFixture(t, async f => {
  const editor = await list(f, price(1).rules); await f.advance(PRICING_TTL_MS + 1); f.panel()
  const before = f.requests.filter(r => r.path.endsWith('/range')).length
  await changeProbePrice(f, editor, 2); await press(f, editor, '完成'); await autosavedRules(f)
  assert.equal(f.requests.filter(r => r.path.endsWith('/range')).length, before + 4)
}))

for (const inFlight of [false, true]) {
  test(`P10 ${inFlight ? '请求在飞' : '保存前'}卸载编辑器，最后一次修改仍广播且不写卸载状态`, t => withFixture(t, async f => {
    const stats = f.stats(), editor = await list(f, price(1).rules); await changeProbePrice(f, editor, 2)
    // 只在点完成时写入:同一次卸载前的改动随卸载丢弃,不产生任何 POST
    if (inFlight) await press(f, editor, '完成')
    assert.equal(f.saves.length, Number(inFlight)); f.unmount(editor); await f.advance(AUTOSAVE_MS * 2)
    assert.deepEqual(savedInputs(f), inFlight ? [2] : []); assert.equal(f.lateState, 0); assert.equal(f.timers.size, 0)
    if (inFlight) { await acknowledge(f); assert.match(text(stats.tree), /¥2\.00/) }
    else assert.match(text(stats.tree), /¥1\.00/)
  }))
}

test('同窗重开必须等旧表单已发出的写入确认，才可编辑', t => withFixture(t, async f => {
  const editor = await startEdit(f); await set(f, editor, '输入', '2'); await press(f, editor, '完成')
  const attempted = f.saves[0].body.rules
  await set(f, editor, '输入', '3'); f.unmount(editor)
  const intermediate = f.editor(); await f.settle(); assert.ok(!row(intermediate, 'p/m')); f.unmount(intermediate)
  const next = f.editor(); await f.settle(); await acknowledge(f); assert.deepEqual(savedInputs(f), [2]); assert.ok(!row(next, 'p/m'))
  await openRow(f, next, 'p/m')
  // 新表单读到的是最后一次已确认的服务端价,不是旧表单卸载时丢弃的草稿
  assert.equal(f.saves.at(-1).body.rules[0].price.input, 2, '写入内容来自点完成时的草稿')
  await set(f, next, '输入', '4'); await f.advance(AUTOSAVE_MS * 2); assert.equal(f.saves.length, 1)
  // 旧表单的写入已在关窗时按权威重读收尾,新表单随后按自己的草稿提交一次
  await press(f, next, '完成')
  // 两表单串行:每表一次,后一次写的是新表单的草稿,而不是重发旧表单丢弃的 3
  assert.deepEqual(savedInputs(f), [2, 4])
  assert.deepEqual(await acknowledge(f, 1), attempted.map(rule => rule.model === '*/*' ? rule : { ...rule, price: { ...rule.price, input: 4 } }))
}))

test('P11 另一表单的发布事件不覆盖本表单草稿', t => withFixture(t, async f => {
  const a = f.editor(), b = f.editor(); f.resolve(f.gets[0], price(1)); await f.settle()
  await changeProbePrice(f, b, 7); await changeProbePrice(f, a, 2); await press(f, a, '完成'); await acknowledge(f)
  assert.equal(field(b, '输入').props.value, '7')
}))

for (const [tab, endpoint] of [['小时', 'hours'], ['分钟', 'minutes']]) {
  test(`P5 保存定价后${tab}视图刷新一次`, t => withFixture(t, async f => {
    const panel = f.panel(), editor = await list(f, price(1).rules); await press(f, panel, tab)
    const count = () => f.requests.filter(r => r.path.endsWith('/' + endpoint)).length
    assert.equal(count(), 1)
    await changeProbePrice(f, editor, 2); await press(f, editor, '完成'); await autosavedRules(f); assert.equal(count(), 2)
  }))
}

test('P10-GET 卸载后迟到的 GET 不再写消费者状态', t => withFixture(t, async f => {
  const stats = f.stats(), editor = f.editor(); f.unmount(stats); f.unmount(editor)
  f.resolve(f.gets[0], price(2)); await f.settle(); assert.equal(f.lateState, 0)
}))

test('P12 初次取价失败后新消费者可以重试', t => withFixture(t, async f => {
  f.stats(); f.gets[0].reject(new Error('断网')); await f.settle()
  const stats = f.stats(); assert.equal(f.gets.length, 2); f.resolve(f.gets[1], price(2)); await f.settle(); assert.match(text(stats.tree), /¥2\.00/)
}))

test('新增规则可带多个拓展表达式,保存时仍是同一规则的数组而不展开成多条', t => withFixture(t, async f => {
  const editor = await start(f)
  await set(f, editor, '主表达式', 'p/gpt-*')
  await press(f, editor, '+ 添加表达式')
  await press(f, editor, '+ 添加表达式')
  await set(f, editor, '拓展表达式', 'q/*', 0)
  await set(f, editor, '拓展表达式', '*/claude-*', 1)
  await set(f, editor, '输入', '3')
  await press(f, editor, '完成')
  const saved = await acknowledge(f)
  assert.deepEqual(saved[0], {
    model: 'p/gpt-*', extraModels: ['q/*', '*/claude-*'], currency: '¥',
    price: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 }, conditions: [],
  })
  assert.equal(saved.length, 2)
  assert.deepEqual(listedModels(editor).sort(), ['*/*', 'p/gpt-* + q/* + */claude-*'].sort())
}))

test('拓展表达式校验:格式、跨规则重复、全局兜底与规则内重复均在点完成后标错且不写入', t => withFixture(t, async f => {
  const editor = await start(f, [rule(1, 'p/m')])
  await set(f, editor, '主表达式', 'q/new')
  await press(f, editor, '+ 添加表达式')
  await set(f, editor, '拓展表达式', 'bad')
  assert.ok(!field(editor, '拓展表达式').props['aria-invalid'], '未点完成不提前标错')
  await press(f, editor, '完成')
  assert.equal(field(editor, '拓展表达式').props['aria-invalid'], true)
  assert.equal(f.saves.length, 0)
  for (const value of ['p/m', '*/*']) {
    await set(f, editor, '拓展表达式', value)
    await press(f, editor, '完成')
    assert.equal(field(editor, '拓展表达式').props['aria-invalid'], true, `${value} 应被拒绝`)
    assert.equal(f.saves.length, 0)
  }
  await set(f, editor, '拓展表达式', 'q/*')
  await press(f, editor, '+ 添加表达式')
  await set(f, editor, '拓展表达式', 'q/*', 1)
  await press(f, editor, '完成')
  assert.equal(field(editor, '拓展表达式', 1).props['aria-invalid'], true)
  assert.equal(f.saves.length, 0)
}))

test('同一规则的拓展表达式由各价格层共享,新增时段层沿用当前表达式组', t => withFixture(t, async f => {
  const editor = await start(f, [rule(1, 'p/m')], 'p/m')
  await press(f, editor, '+ 添加时段价')
  await press(f, editor, '+ 添加表达式')
  await set(f, editor, '拓展表达式', 'q/*', 0)
  await press(f, editor, '完成')
  const saved = await acknowledge(f)
  const layers = saved.filter((item) => item.model === 'p/m')
  assert.equal(layers.length, 2)
  for (const layer of layers) assert.deepEqual(layer.extraModels, ['q/*'])
}))

test('已有拓展表达式的规则在编辑表单回显,规则视图按整组显示、可搜索、复制时清空', t => withFixture(t, async f => {
  const existing = { ...rule(1, 'p/m'), extraModels: ['q/x'] }
  const editor = await start(f, [existing], 'p/m + q/x')
  assert.equal(field(editor, '主表达式').props.value, 'p/m')
  assert.equal(field(editor, '拓展表达式').props.value, 'q/x')
  await set(f, editor, '拓展表达式', 'q/y')
  await press(f, editor, '完成')
  const saved = await acknowledge(f)
  assert.deepEqual(saved[0].extraModels, ['q/y'])
  await change(f, searchInput(editor, '搜索规则'), 'q/y')
  assert.deepEqual(listedModels(editor), ['p/m + q/y'])
  await press(f, editor, '复制模型 p/m + q/y')
  assert.equal(field(editor, '主表达式').props.value, 'p/')
  assert.equal(nodes(editor.tree).filter(n => n.type?.name === 'PricingSuggestInput' && n.props.label === '拓展表达式').length, 0)
}))

test('定价 GET 的拓展表达式元素非字符串时转入不可用态而不崩溃', t => withFixture(t, async f => {
  const editor = f.editor()
  f.resolve(f.gets[0], { revision: 1, rules: [{ ...rule(1, 'p/m'), extraModels: [1] }] })
  await f.settle()
  assert.match(text(editor.tree), /定价规则不可用/)
  assert.equal(row(editor, 'p/m'), undefined)
}))

test('存量多层规则带拓展表达式时整组编辑并保存所有层,复制时各层都清空拓展表达式', t => withFixture(t, async f => {
  const layers = [
    { ...rule(1, 'p/m'), extraModels: ['q/x'] },
    { ...rule(2, 'p/m', weekdays), extraModels: ['q/x'] },
  ]
  const editor = await start(f, layers, 'p/m + q/x')
  await set(f, editor, '拓展表达式', 'r/y')
  await press(f, editor, '完成')
  const saved = await acknowledge(f)
  const edited = saved.filter((item) => item.model === 'p/m')
  assert.equal(edited.length, 2)
  for (const layer of edited) assert.deepEqual(layer.extraModels, ['r/y'])
  assert.ok(edited.some((layer) => layer.conditions.length === 1), '时段层条件保留')
  await press(f, editor, '复制模型 p/m + r/y')
  assert.equal(field(editor, '主表达式').props.value, 'p/')
  assert.equal(nodes(editor.tree).filter(n => n.type?.name === 'PricingSuggestInput' && n.props.label === '拓展表达式').length, 0)
}))

test('模型视图列入拓展表达式中的精确型号,通配表达式不列为型号', t => withFixture(t, async f => {
  const editor = await list(f, [{ ...rule(1, 'a/*'), extraModels: ['x/y', 'z/*'] }], null)
  const models = modelRows(editor).map((node) => node.props['data-ud-price-model'])
  assert.ok(models.includes('x/y'))
  assert.ok(!models.includes('z/*'))
  assert.match(text(modelRows(editor).find((node) => node.props['data-ud-price-model'] === 'x/y')), /#1 · 输入 ¥1/)
}))
