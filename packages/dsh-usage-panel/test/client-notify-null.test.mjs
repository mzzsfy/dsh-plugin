// 账号通知覆盖回显回归:显式 null 与字段未发送一样显示空串。
// 通过真实 client.js 模块与组件行为验证,不依赖源码正则。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SOURCE = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

let activeRuntime = null

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity) }
  },
  useState(initial) { return activeRuntime.useState(initial) },
  useRef(initial) { return activeRuntime.useRef(initial) },
  useEffect(effect) { return activeRuntime.useEffect(effect) },
  useMemo(factory) { return activeRuntime.useMemo(factory) },
}

function createHooksRuntime(root) {
  const slots = []
  let cursor = 0
  let tree = null
  let dirty = false
  const pendingEffects = []
  const runtime = {
    useState(initial) {
      const index = cursor
      cursor += 1
      if (slots[index] === undefined) {
        slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = slots[index]
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) {
          slot.value = value
          dirty = true
        }
      }]
    },
    useRef(initial) {
      const index = cursor
      cursor += 1
      if (slots[index] === undefined) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect) {
      const index = cursor
      cursor += 1
      if (slots[index] === undefined) {
        slots[index] = { ran: true }
        pendingEffects.push(effect)
      }
    },
    useMemo(factory) {
      cursor += 1
      return factory()
    },
    get tree() { return tree },
    render() {
      cursor = 0
      dirty = false
      const previous = activeRuntime
      activeRuntime = runtime
      try {
        tree = root.type(root.props)
      } finally {
        activeRuntime = previous
      }
      const effects = pendingEffects.splice(0)
      for (const effect of effects) effect()
    },
    async flush() {
      for (let round = 0; round < 20; round += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        if (!dirty) return
        runtime.render()
      }
      throw new Error('渲染未稳定')
    },
  }
  return runtime
}

function walk(element, visit) {
  if (element === null || element === undefined || typeof element !== 'object') return
  if (Array.isArray(element)) {
    for (const child of element) walk(child, visit)
    return
  }
  visit(element)
  walk(element.children, visit)
}

function findElement(tree, predicate) {
  let found = null
  walk(tree, (element) => {
    if (found === null && predicate(element)) found = element
  })
  return found
}

function textOf(element) {
  if (element === null || element === undefined) return ''
  if (typeof element === 'string' || typeof element === 'number') return String(element)
  if (Array.isArray(element)) return element.map(textOf).join('')
  return (element.children || []).map(textOf).join('')
}

function inputByLabel(tree, labelText) {
  let input = null
  walk(tree, (element) => {
    if (input !== null || element.type !== 'div') return
    const children = Array.isArray(element.children) ? element.children : []
    const labelled = children.some((child) => child && child.type === 'label' && textOf(child) === labelText)
    if (!labelled) return
    input = children.find((child) => child && child.type === 'input') || null
  })
  return input
}

async function mountAccountForm(account) {
  let definition = null
  const windowStub = {
    __ModuleLoader__: { load: (value) => { definition = value } },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const fetchStub = async (path) => {
    const bodies = {
      '/api/usage-panel/accounts': { accounts: [account], revision: 1 },
      '/api/usage-panel/history': { sequences: {} },
      '/api/usage-panel/settings': { pollArmed: true },
    }
    const body = bodies[path] || {}
    return { ok: true, status: 200, json: async () => body }
  }
  new Function('window', 'fetch', CLIENT_SOURCE)(windowStub, fetchStub)
  assert.ok(definition !== null, 'client.js 未调用 __ModuleLoader__.load')
  const requireStub = (name) => {
    if (name === 'react') return ReactStub
    if (name === '@mzzsfy/dsh-common-tools/client') {
      return {
        toast: { show() {} },
        Tooltip: () => null,
        setupCommonTools: () => ({ subscribe: () => () => {} }),
        createSnapshotRefresh: (task) => ({ refresh: task, dispose() {} }),
      }
    }
    throw new Error('未知模块依赖:' + name)
  }
  const plugin = definition.factory(requireStub)
  let registered = null
  plugin.apply({
    effect() {},
    slots: {
      inject(_name, callback) { callback() },
      register(_options, component) { registered = component },
    },
  })
  assert.equal(typeof registered, 'function', '面板组件未注册')
  const appRuntime = createHooksRuntime(registered())
  appRuntime.render()
  await appRuntime.flush()
  const card = findElement(appRuntime.tree, (element) => typeof element.type === 'function' && element.type.name === 'AccountCard')
  assert.ok(card !== null, '未找到账号卡片')
  card.props.onEdit()
  await appRuntime.flush()
  const form = findElement(appRuntime.tree, (element) => typeof element.type === 'function' && element.type.name === 'AccountForm')
  assert.ok(form !== null, '未找到账号表单')
  const formRuntime = createHooksRuntime(form)
  formRuntime.render()
  await formRuntime.flush()
  return formRuntime.tree
}

const accountWithNotify = (notify) => ({
  id: 'acct-1',
  name: '账号A',
  type: 'deepseek',
  baseUrl: '',
  apiKey: '',
  hasKey: true,
  custom: {},
  notify,
  last: { ok: true, reading: null, queriedAt: 1 },
})

test('账号表单回显: notify.quotaThresholdPct 为 null 与未发送均显示空串, 数值照常显示', async () => {
  // Given 账号覆盖显式 null(该账号关闭用量阈值)
  const nullTree = await mountAccountForm(accountWithNotify({ quotaThresholdPct: null }))
  const nullInput = inputByLabel(nullTree, '用量阈值(%)')
  assert.ok(nullInput !== null, '未找到用量阈值输入框')
  assert.equal(nullInput.props.value, '', '显式 null 不得回显字符串 "null"')
  // Given 字段未发送
  const missingTree = await mountAccountForm(accountWithNotify({}))
  const missingInput = inputByLabel(missingTree, '用量阈值(%)')
  assert.ok(missingInput !== null)
  assert.equal(missingInput.props.value, '')
  // Given 合法数值
  const numericTree = await mountAccountForm(accountWithNotify({ quotaThresholdPct: 80 }))
  const numericInput = inputByLabel(numericTree, '用量阈值(%)')
  assert.ok(numericInput !== null)
  assert.equal(numericInput.props.value, '80')
})
