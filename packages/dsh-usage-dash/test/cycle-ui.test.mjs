// 计费周期配置行:三种口径的字段可见性与窗口回显,以及「改值不落盘、点保存才写」。
// 整源求值取 CycleConfig,useState 桩按声明顺序回放配置、窗口、校验与草稿。
import test from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_SOURCE, CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const t = core.createTranslator(core.MESSAGES_ZH)
const INJECT_HOOK = "      inject: ['slots', 'locale', 'configForms'],"
const CYCLE_SLOTS = ['config', 'range', 'failure', 'fieldError', 'draft', 'saving']
const textOf = (node) => (typeof node === 'string' ? node : (node?.children ?? []).map(textOf).join(''))

function renderCycle({ config, range = null, failure = '' }) {
  let factory
  const queue = [[config, () => {}], [range, () => {}], [failure, () => {}], ['', () => {}], [{}, () => {}]]
  let call = 0
  const React = {
    createElement: (type, props, ...children) => ({
      type, props: props ?? {}, children: children.flat(Infinity).filter((x) => x != null && x !== false),
    }),
    memo: (fn) => fn,
    useState: () => (call < queue.length ? queue[call++] : [null, () => {}]),
    useRef: (initial) => ({ current: initial }),
    useEffect() {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn(),
  }
  const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
  const source = CLIENT_SOURCE.replace(INJECT_HOOK, `      __test: { CycleConfig },\n${INJECT_HOOK}`)
  new Function('window', 'localStorage', source)(window, { getItem: () => null, setItem() {} })
  const { CycleConfig } = factory((name) => (name === 'react' ? React : {})).__test
  return CycleConfig({ t })
}

const byType = (node, type) => walkOf(node).filter((item) => item.type === type)
const walkOf = (node, found = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) { node.forEach((child) => walkOf(child, found)); return found }
  found.push(node)
  walkOf(node.children, found)
  return found
}
const inputsOf = (node, found = []) => {
  if (node === null || node === undefined) return found
  if (node.type === 'input' || node.type === 'select') found.push(node)
  for (const child of node.children ?? []) inputsOf(child, found)
  return found
}

test('Given 配置未加载 When 渲染 When Then 整行不出现', () => {
  assert.equal(renderCycle({ config: null }), null)
})

test('Given 自然月 When 渲染 Then 只有模式下拉,没有账单日与天数输入', () => {
  const node = renderCycle({ config: { kind: 'calendar', startDay: 1, days: 30 } })
  const inputs = inputsOf(node)
  assert.equal(inputs.length, 1, '自然月不该露出账单日或天数输入')
  assert.equal(inputs[0].type, 'select')
  assert.equal(inputs[0].props.value, 'calendar')
})

test('Given 每月账单日 When 渲染 Then 出现账单日输入且回显当前值', () => {
  const node = renderCycle({ config: { kind: 'monthly', startDay: 15, days: 30 } })
  const inputs = inputsOf(node)
  const number = inputs.find((input) => input.props?.type === 'number')
  assert.ok(number, '缺账单日输入')
  assert.equal(String(number.props.value), '15')
  assert.equal(number.props.min, 1)
  assert.equal(number.props.max, 31)
})

test('Given 滚动天数 When 渲染 Then 出现天数输入且回显当前值', () => {
  const node = renderCycle({ config: { kind: 'rolling', startDay: 1, days: 45 } })
  const number = inputsOf(node).find((input) => input.props?.type === 'number')
  assert.ok(number, '缺天数输入')
  assert.equal(String(number.props.value), '45')
  assert.equal(number.props.max, 366)
})

test('Given 有窗口 When 渲染 Then 起止日期可读', () => {
  const node = renderCycle({
    config: { kind: 'monthly', startDay: 15, days: 30 },
    range: { from: '2026-10-15', to: '2026-11-16' },
  })
  assert.match(textOf(node), /2026-10-15 ~ 2026-11-16/)
})

test('Given 保存失败 When 渲染 Then 错误文案出现', () => {
  const node = renderCycle({ config: { kind: 'calendar', startDay: 1, days: 30 }, failure: '计费周期保存失败' })
  assert.match(textOf(node), /计费周期保存失败/)
})

// 交互:改值不落盘、点保存才写、失败时草稿留在界面
function renderInteractive({ config, range = null, fail = false }) {
  const posts = []
  const react = makeReact()
  react.seeds = [null]
  react.onEffect = () => { react.state.config = { ...config } }
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null
    posts.push({ path: String(url), method: init?.method ?? 'GET', body })
    if (fail) return { json: async () => ({ ok: false, error: { code: 'unavailable', message: 'nope' } }) }
    return {
      json: async () => ({ ok: true, value: { config: body?.cycle ?? config, window: { from: '2026-10-15', to: '2026-11-16' } } }),
    }
  }
  const { CycleConfig } = loadCycle(react)
  const render = () => { react.cursor = 0; return CycleConfig({ t }) }
  // 首轮:无配置触发读盘,effect 把注入的配置写回状态槽
  render()
  react.onEffect = null
  react.seeds = [react.state.config, [range]]
  return {
    get node() {
      react.seeds = [react.state.config, react.state.range]
      return render()
    },
    posts, get state() { return react.state },
  }
}

function loadCycle(react) {
  let factory
  const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
  const source = CLIENT_SOURCE.replace(INJECT_HOOK, `      __test: { CycleConfig },
${INJECT_HOOK}`)
  new Function('window', 'localStorage', source)(window, { getItem: () => null, setItem() {} })
  return factory((name) => (name === 'react' ? react : {})).__test
}

// 状态槽按 CycleConfig 的 useState 声明顺序回放,effect 只允许在首次渲染时执行一次
function makeReact() {
  const React = {
    createElement: (type, props, ...children) => ({
      type, props: props ?? {}, children: children.flat(Infinity).filter((x) => x != null && x !== false),
    }),
    memo: (fn) => fn,
    useState: (initial) => {
      const index = React.cursor++
      const seed = React.seeds[index]
      // 种子就是该槽当轮应回放的值;只有 null（配置待读）才保留上一轮的值让 effect 去填
      if (seed !== undefined && seed !== null) React.state[CYCLE_SLOTS[index]] = Array.isArray(seed) ? seed : typeof seed === 'function' ? seed() : seed
      const key = CYCLE_SLOTS[index]
      React.state[key] ??= initial
      return [React.state[key], (next) => {
        React.state[key] = typeof next === 'function' ? next(React.state[key]) : next
      }]
    },
    useRef: (initial) => ({ current: initial }),
    useEffect: (fn) => { React.onEffect?.() },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn(),
  }
  React.cursor = 0
  React.seeds = []
  React.state = {}
  React.onEffect = null
  return React
}

const saveButton = (node) => {
  const button = byType(node, 'button').find((item) => textOf(item) === t('cycleSave'))
  assert.ok(button, '缺保存按钮')
  return button
}
const edit = (node, value) => {
  const input = inputsOf(node).find((item) => item.props?.type === 'number')
  assert.ok(input, '缺账单日输入')
  input.props.onChange({ target: { value } })
}

test('Given 合法账单日 When 点保存 Then 提交并带回调整后的窗口', async () => {
  const f = renderInteractive({ config: { kind: 'monthly', startDay: 15, days: 30 } })
  edit(f.node, '20')
  assert.equal(f.posts.filter((item) => item.method === 'POST').length, 0, '改值本身不得写配置')
  saveButton(f.node).props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const writes = f.posts.filter((item) => item.method === 'POST' && item.path.endsWith('/cycle'))
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].body.cycle, { kind: 'monthly', startDay: 20, days: 30 })
  assert.equal(f.state.range.from, '2026-10-15')
})

test('Given 输入值与已存一致 When 失焦 Then 不发请求', () => {
  const f = renderInteractive({ config: { kind: 'monthly', startDay: 15, days: 30 } })
  const input = inputsOf(f.node).find((item) => item.props?.type === 'number')
  assert.ok(input, '缺账单日输入')
  input.props.onBlur({ target: { value: '15' } })
  assert.equal(f.posts.filter((item) => item.method === 'POST').length, 0, '未改动不该写配置')
  assert.equal(f.state.failure, '')
})

test('Given 保存失败 When 点保存 Then 草稿保留、已存值不变并提示', async () => {
  const f = renderInteractive({ config: { kind: 'monthly', startDay: 15, days: 30 }, fail: true })
  edit(f.node, '20')
  assert.equal(f.state.draft.startDay, '20')
  saveButton(f.node).props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(f.state.config.startDay, 15, '失败后不能停在未落盘的 20')
  assert.equal(f.state.draft.startDay, '20', '草稿留在界面上供重试')
  assert.notEqual(f.state.failure, '')
})

test('Given 非法值 When 失焦 Then 草稿保留用户输入而不是跳回旧值', () => {
  const f = renderInteractive({ config: { kind: 'monthly', startDay: 15, days: 30 } })
  const input = inputsOf(f.node).find((item) => item.props?.type === 'number')
  assert.ok(input, '缺账单日输入')
  input.props.onBlur({ target: { value: '0' } })
  assert.equal(f.state.draft.startDay, '0')
  assert.match(f.state.fieldError, /\d+-\d+/)
})
