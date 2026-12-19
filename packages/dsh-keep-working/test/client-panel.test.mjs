import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// 脱离浏览器执行 client 半区:React 以最小桩替代,验证组件树结构与数据绑定
const loads = []
globalThis.window = { __ModuleLoader__: { load: (def) => loads.push(def) } }
globalThis.document = {
  createElement: () => ({ textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v }, remove() {} }),
  head: { appendChild() {} },
}

new Function(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'))()

const CONFIG = {
  paused: false,
  graceMs: 3000,
  cooldownMs: 20000,
  maxConsecutive: 3,
  maxGoalFailures: 3,
  scanOnBoot: true,
  resumeSilentTurns: true,
  pauseWhenOffline: true,
  continueText: '[keepWork] 继续。上一步结果未知,确认后继续。',
  continueTextInterrupted: '[keepWork] 继续。上一步结果未知,确认后继续。',
  restartText: '[keepWork] 继续,dsh已重启',
  continueTextSilent: '[keepWork] 继续。上一轮没有可见输出,直接说明结果或继续执行。',
  continueTextMaxTokens: '[keepWork] 继续。上一轮被输出上限截断,分段接着输出。',
  closureText: '未检测到结案信号',
}

/** 收集树中的文本与控件类型,便于断言面板内容。 */
function walk(node, out = { texts: [], inputs: [], textareas: [], switches: 0 }) {
  if (node === null || node === undefined || typeof node === 'string') {
    if (typeof node === 'string') out.texts.push(node)
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out)
    return out
  }
  const { type, props, children } = node
  if (type === 'input') out.inputs.push(props)
  if (type === 'textarea') out.textareas.push(props)
  if (typeof props?.className === 'string' && props.className.includes('kw-switch')) out.switches += 1
  for (const child of children ?? []) walk(child, out)
  return out
}

function createPanel(config = CONFIG) {
  const slots = [config]
  let cursor = 0
  let effect
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) {
      const index = cursor++
      return (slots[index] ??= { current: initial })
    },
    useEffect: (fn) => { effect = fn },
    useCallback: (fn) => fn,
  }
  const { KeepWorkingPanel } = loads[0].factory((name) => {
    if (name === 'react') return React
    throw new Error(`未声明依赖 ${name}`)
  }).__test
  return {
    render() { cursor = 0; return KeepWorkingPanel() },
    mount() { this.render(); return effect() },
  }
}
const loadPanel = (config = CONFIG) => createPanel(config).render

function button(node, label) {
  if (node == null || typeof node !== 'object') return undefined
  if (node.type === 'button' && node.children.includes(label)) return node.props
  return (node.children ?? []).map((child) => button(child, label)).find(Boolean)
}

test('保存只提交修改字段并阻止重复请求', async (t) => {
  const posts = []
  let respond
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options?.method !== 'POST') return Response.json({ ok: true, value: CONFIG, defaults: CONFIG })
    posts.push([url, JSON.parse(options.body)])
    return new Promise((resolve) => { respond = resolve })
  })
  const panel = createPanel(null)
  panel.mount()
  await setImmediate()
  walk(panel.render()).textareas[0].onChange({ target: { value: '续跑' } })
  const save = button(panel.render(), '保存').onClick
  save()
  save()
  try {
    assert.deepEqual(posts, [['api/keep-working/config', { continueText: '续跑' }]])
    assert.equal(button(panel.render(), '恢复默认')?.disabled, true)
  } finally {
    respond?.(Response.json({ ok: true, value: { ...CONFIG, continueText: '续跑', paused: true } }))
  }
})

test('恢复默认时提交打开面板以来未变化的默认项', async (t) => {
  const posts = []
  const defaults = { paused: false, graceMs: 3000 }
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options?.method !== 'POST') return Response.json({ ok: true, value: { ...CONFIG, graceMs: 9000 }, defaults })
    posts.push(JSON.parse(options.body))
    return Response.json({ ok: true, value: CONFIG })
  })
  const panel = createPanel(null)
  panel.mount()
  await setImmediate()
  button(panel.render(), '恢复默认').onClick()
  button(panel.render(), '保存').onClick()
  await setImmediate()
  assert.deepEqual(posts, [defaults])
})

test('响应体迟迟不结束时超时并提供重试', async (t) => {
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => ({
    ok: true,
    json: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  }))
  const panel = createPanel(null)
  panel.mount()
  await setImmediate()
  timeout.abort()
  await setImmediate()
  const tree = panel.render()
  assert.match(walk(tree).texts.join(' '), /请求超时/)
  assert.equal(typeof button(tree, '重试')?.onClick, 'function')
})

test('读取 HTTP 错误后显示重试而非一直加载', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('服务器错误', { status: 503 }))
  const panel = createPanel(null)
  panel.mount()
  await setImmediate()
  assert.equal(typeof button(panel.render(), '重试')?.onClick, 'function')
})

test('等待时间保留亚秒值并可清空重输零', () => {
  const panel = createPanel({ ...CONFIG, graceMs: 500 })
  const input = () => walk(panel.render()).inputs.find((props) => props['aria-label'] === '等待时间')
  assert.equal(Number(input().value), 0.5)
  input().onChange({ target: { value: '' } })
  assert.equal(input().value, '')
  input().onChange({ target: { value: '0' } })
  assert.equal(Number(input().value), 0)
})

test('面板渲染出四个分组', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  for (const title of ['总开关', '节奏', '恢复项', '补发文案']) {
    assert.ok(tree.texts.includes(title), `缺少分组 ${title}`)
  }
})

test('布尔项为开关形态', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  assert.ok(tree.switches >= 5, `开关数量不足: ${tree.switches}`)
})

test('结案强制开关可见', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  assert.ok(tree.texts.includes('强制结案标记'), '缺少结案强制开关')
  const checkbox = tree.inputs.find((props) => props['aria-label'] === '强制结案标记')
  assert.equal(checkbox?.checked, true, 'CONFIG 未显式关闭时默认展示为开启')
  const off = walk(loadPanel({ ...CONFIG, enforceClosure: false })())
  assert.equal(off.inputs.find((props) => props['aria-label'] === '强制结案标记')?.checked, false, '关闭后必须显示为关')
})

test('运行中注入提示词开关默认关闭', () => {
  const tree = walk(loadPanel()())
  const checkbox = tree.inputs.find((props) => props['aria-label'] === '运行中注入提示词')
  assert.ok(checkbox, '缺少运行中注入提示词开关')
  assert.equal(checkbox.checked, false, '未配置该字段时默认展示为关')
  const on = walk(loadPanel({ ...CONFIG, closureReminder: true })())
  assert.equal(on.inputs.find((props) => props['aria-label'] === '运行中注入提示词')?.checked, true, '开启后必须显示为开')
})

test('数值项按秒换算展示', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  const numbers = tree.inputs.filter((props) => props.type === 'number')
  const values = numbers.map((props) => props.value)
  assert.ok(values.includes(CONFIG.graceMs / 1000), '等待时间应按秒显示')
  assert.ok(values.includes(CONFIG.cooldownMs / 1000), '冷却时间应按秒显示')
  assert.ok(values.includes(CONFIG.maxConsecutive), '最大次数应原样显示')
  assert.ok(values.includes(CONFIG.maxGoalFailures), '最大连续失败次数应原样显示')
})

test('文案项全部渲染', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  const texts = tree.textareas
  assert.equal(texts.length, 6)
  assert.ok(texts.some((props) => props.value === CONFIG.closureText))
  assert.ok(texts.some((props) => props.value === CONFIG.restartText), '重启恢复文案必须是独立一项')
})
