import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEFAULTS as CONFIG } from '../src/config.mjs'
import { panelDefaults } from '../src/settings.mjs'

// 脱离浏览器执行 client 半区:React 以最小桩替代,验证组件树结构与数据绑定
const loads = []
globalThis.window = { __ModuleLoader__: { load: (def) => loads.push(def) } }
globalThis.document = {
  createElement: () => ({ textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v }, remove() {} }),
  head: { appendChild() {} },
}

new Function(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'))()

const PANEL_DEFAULTS = panelDefaults()
const GOAL_LABEL = '开轮时恢复目标'

/** 收集树中的文本与控件类型,便于断言面板内容。 */
function walk(node, out = { texts: [], inputs: [], textareas: [], switches: 0, groups: [] }) {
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
  if (type === 'details') out.groups.push(node)
  if (type === 'label' && props?.className === 'kw-switch') out.switches += 1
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

async function openPanel(t, { value = CONFIG, defaults = PANEL_DEFAULTS, retryDelaysMs, saved, firstFailure } = {}) {
  const posts = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method !== 'POST') return Response.json({ ok: true, value, defaults, retryDelaysMs })
    const patch = JSON.parse(options.body)
    posts.push(patch)
    if (posts.length === 1 && firstFailure) return firstFailure
    return Response.json({ ok: true, value: saved ?? { ...value, ...patch } })
  })
  const panel = createPanel(null)
  t.after(panel.mount())
  await setImmediate()
  const input = (label) => walk(panel.render()).inputs.find((props) => props['aria-label'] === label)
  return {
    ...panel, posts, input,
    change(label, value) {
      const field = input(label)
      assert.ok(field, `未找到控件：${label}`)
      field.onChange({ target: field.type === 'checkbox' ? { checked: value } : { value } })
    },
    async save() { button(panel.render(), '保存').onClick(); await setImmediate() },
  }
}

for (const [resumeGoals, resumePausedGoals, checked] of [
  [true, true, true], [true, false, false], [false, true, false], [false, false, false],
]) {
  test(`目标开关 ${resumeGoals}/${resumePausedGoals} 显示为 ${checked}，只改文案不写目标`, async (t) => {
    const panel = await openPanel(t, { value: { ...CONFIG, resumeGoals, resumePausedGoals } })
    assert.equal(panel.input(GOAL_LABEL)?.checked, checked)
    walk(panel.render()).textareas[0].onChange({ target: { value: '仅改文案' } })
    await panel.save()
    assert.deepEqual(panel.posts, [{ continueText: '仅改文案' }])
  })
}

test('目标开关切回原状态不写入，再开启只提交合并键', async (t) => {
  const panel = await openPanel(t, { value: { ...CONFIG, resumeGoals: false }, saved: CONFIG })
  panel.change(GOAL_LABEL, true)
  assert.equal(panel.input(GOAL_LABEL).checked, true)
  panel.change(GOAL_LABEL, false)
  await panel.save()
  assert.deepEqual(panel.posts, [])
  panel.change(GOAL_LABEL, true)
  await panel.save()
  assert.deepEqual(panel.posts, [{ resumePausedGoals: true }])
  assert.equal(panel.input(GOAL_LABEL).checked, true)
})

test('关闭目标只提交合并键，保存回包仍按两项投影表单和基线', async (t) => {
  const panel = await openPanel(t, { saved: { ...CONFIG, resumeGoals: false } })
  panel.change(GOAL_LABEL, false)
  await panel.save()
  assert.equal(panel.input(GOAL_LABEL).checked, false)
  panel.change('启用自动继续', false)
  await panel.save()
  assert.deepEqual(panel.posts, [{ resumePausedGoals: false }, { paused: true }])
})

test('只提交 defaults 允许的修改，不回写其他配置', async (t) => {
  const panel = await openPanel(t, { defaults: { paused: false } })
  panel.change('启用自动继续', false)
  panel.change('恢复空回合', false)
  await panel.save()
  assert.deepEqual(panel.posts, [{ paused: true }])
})

test('恢复默认先填表，手动保存全量面板字段，此后恢复差量提交', async (t) => {
  const panel = await openPanel(t, { value: { ...CONFIG, resumeGoals: false, freshMs: 0 }, saved: CONFIG })
  button(panel.render(), '恢复默认').onClick()
  assert.equal(panel.input(GOAL_LABEL).checked, true)
  assert.deepEqual(panel.posts, [])
  await panel.save()
  assert.equal(Object.keys(panel.posts[0]).length, 19)
  assert.equal(Object.hasOwn(panel.posts[0], 'resumeGoals'), false)
  assert.deepEqual(panel.posts, [PANEL_DEFAULTS])
  await panel.save()
  assert.equal(panel.posts.length, 1)
})

test('恢复默认后编辑并保存失败，保留全量提示和草稿，重试成功后只提交新修改', async (t) => {
  const panel = await openPanel(t, {
    value: { ...CONFIG, paused: true },
    firstFailure: Response.json({ error: '修订冲突' }, { status: 409 }),
  })
  const fullReset = /保存会更新全部面板设置，包括折叠项/
  const text = () => walk(panel.render()).texts.join(' ')
  button(panel.render(), '恢复默认').onClick()
  panel.change('扫描成功上限', '12')
  assert.match(text(), fullReset)
  await panel.save()
  assert.match(text(), /保存失败.*修订冲突/)
  assert.match(text(), fullReset)
  assert.equal(panel.input('扫描成功上限').value, '12')
  assert.equal(panel.render().props.disabled, false)
  assert.equal(button(panel.render(), '保存').disabled, false)
  await panel.save()
  const reset = { ...PANEL_DEFAULTS, scanLimit: 12 }
  assert.deepEqual(panel.posts, [reset, reset])
  assert.doesNotMatch(text(), fullReset)
  panel.change('恢复空回合', false)
  await panel.save()
  assert.deepEqual(panel.posts[2], { resumeSilentTurns: false })
})

test('保存只提交修改字段并阻止重复请求', async (t) => {
  const posts = []
  let respond
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options?.method !== 'POST') return Response.json({ ok: true, value: CONFIG, defaults: PANEL_DEFAULTS })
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
  const defaults = { paused: false, graceMs: 3000 }
  const panel = await openPanel(t, { value: { ...CONFIG, graceMs: 9000 }, defaults })
  button(panel.render(), '恢复默认').onClick()
  await panel.save()
  assert.deepEqual(panel.posts, [defaults])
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

test('发现时间窗按分钟、其余时长按秒编辑，支持小数和零', async (t) => {
  const panel = await openPanel(t, { value: { ...CONFIG, freshMs: 90_000 } })
  assert.equal(panel.input('发现时间窗')?.value, 1.5)
  panel.change('发现时间窗', '2.25')
  panel.change('等待时间', '0')
  panel.change('连续补发后的冷却', '0.1255')
  panel.change('扫描成功上限', '11')
  await panel.save()
  assert.deepEqual(panel.posts, [{ freshMs: 135_000, graceMs: 0, cooldownMs: 125.5, scanLimit: 11 }])
})

test('秒与分钟不能整除时，未动或改回显示值不回写时长', async (t) => {
  const value = { ...CONFIG, graceMs: 1001, cooldownMs: 1001.25, freshMs: 59_999.75 }
  const panel = await openPanel(t, { value })
  panel.change('等待时间', '1.001')
  panel.change('快速补发次数', '7')
  await panel.save()
  assert.deepEqual(panel.posts, [{ maxConsecutive: 7 }])
})

test('时长上界和正安全整数上界可保存', async (t) => {
  const panel = await openPanel(t)
  panel.change('等待时间', '300')
  panel.change('连续补发后的冷却', '3600')
  panel.change('发现时间窗', '10080')
  panel.change('扫描成功上限', String(Number.MAX_SAFE_INTEGER))
  await panel.save()
  assert.deepEqual(panel.posts, [{
    graceMs: 300_000, cooldownMs: 3_600_000, freshMs: 604_800_000, scanLimit: Number.MAX_SAFE_INTEGER,
  }])
})

for (const [label, invalid, reason] of [
  ['等待时间', ['', '300.001', '-0.1'], /300.*秒/],
  ['连续补发后的冷却', [' ', '3600.01', 'Infinity'], /3600.*秒/],
  ['发现时间窗', ['-1', '10080.01', 'abc'], /10080.*分钟/],
  ['扫描成功上限', ['0', '1.5', '9007199254740992'], /请填写正整数/],
  ['快速补发次数', ['-1', '1.5', '9007199254740992'], /请填写正整数/],
  ['最大自动恢复次数', ['0', '1.5', '9007199254740992'], /请填写正整数/],
]) {
  test(`${label}非法时指出字段和范围，阻止整个提交，改正后可保存`, async (t) => {
    const panel = await openPanel(t)
    panel.change('启用自动继续', false)
    for (const raw of invalid) {
      panel.change(label, raw)
      await panel.save()
      assert.deepEqual(panel.posts, [], `不应提交 ${raw}`)
      assert.equal(panel.input(label)['aria-invalid'], true)
      const { texts } = walk(panel.render())
      assert.ok(texts.some((text) => text.includes(label) && reason.test(text)), raw)
      assert.ok(!texts.some((text) => text.includes(String(Number.MAX_SAFE_INTEGER))))
    }
    panel.change(label, '1')
    await panel.save()
    assert.equal(panel.posts.length, 1)
    assert.equal(panel.posts[0].paused, true)
  })
}

test('常用开关置顶，另三组默认折叠且原生标题下所有字段可达', () => {
  const panel = loadPanel()()
  const { groups, texts } = walk(panel)
  assert.ok(texts.includes('常用开关'))
  assert.equal(groups.length, 3)
  const controls = (node) => {
    const { inputs, textareas } = walk(node)
    return [...inputs, ...textareas].map((props) => props['aria-label'])
  }
  assert.deepEqual(controls(panel.children.slice(0, panel.children.indexOf(groups[0]))), [
    '启用自动继续', GOAL_LABEL, '恢复空回合', '强制结案标记', '运行中注入提示词', '断网时暂停',
  ])
  const labels = groups.map((group) => {
    assert.ok(!group.props.open)
    const summary = group.children[0]
    assert.equal(summary.type, 'summary')
    return [walk(summary).texts.join(''), controls(group)]
  })
  assert.deepEqual(labels, [
    ['重试节奏', ['等待时间', '连续补发后的冷却', '快速补发次数', '最大自动恢复次数']],
    ['启动扫描', ['重启后接着跑', '扫描成功上限', '发现时间窗']],
    ['补发文案', ['出错后', '中断后', 'dsh 重启后', '空回合', '输出截断', '未结案提醒']],
  ])
  assert.ok(walk(groups[1]).texts.includes('分钟'))
  assert.ok(walk(groups[2]).texts.includes('有消息排队时不补发。两条队列都为空时，才按原因使用以下文案。'))
})

test('布尔项为开关形态', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  assert.equal(tree.switches, 7)
  assert.equal(tree.inputs.filter((props) => props.type === 'checkbox').length, tree.switches)
})

test('结案强制开关可见', () => {
  const Panel = loadPanel({ ...CONFIG, enforceClosure: undefined })
  const tree = walk(Panel())
  assert.ok(tree.texts.includes('强制结案标记'), '缺少结案强制开关')
  const checkbox = tree.inputs.find((props) => props['aria-label'] === '强制结案标记')
  assert.equal(checkbox?.checked, true, 'CONFIG 未显式关闭时默认展示为开启')
  const off = walk(loadPanel({ ...CONFIG, enforceClosure: false })())
  assert.equal(off.inputs.find((props) => props['aria-label'] === '强制结案标记')?.checked, false, '关闭后必须显示为关')
})

test('运行中注入提示词开关默认关闭', () => {
  const tree = walk(loadPanel({ ...CONFIG, closureReminder: undefined })())
  const checkbox = tree.inputs.find((props) => props['aria-label'] === '运行中注入提示词')
  assert.ok(checkbox, '缺少运行中注入提示词开关')
  assert.equal(checkbox.checked, false, '未配置该字段时默认展示为关')
  const on = walk(loadPanel({ ...CONFIG, closureReminder: true })())
  assert.equal(on.inputs.find((props) => props['aria-label'] === '运行中注入提示词')?.checked, true, '开启后必须显示为开')
})

test('重试节奏区分普通补发与报错等待，恢复次数不含首次请求且按原值保存', async (t) => {
  const panel = await openPanel(t, {
    value: { ...CONFIG, maxGoalFailures: 3 }, defaults: { ...PANEL_DEFAULTS, maxGoalFailures: 6 },
    retryDelaysMs: [2000, 7000, 27500],
  })
  const text = walk(walk(panel.render()).groups[0]).texts.join(' ')
  assert.match(text, /报错.*2、7、27\.5.*不受.*冷却.*不继续/)
  assert.match(text, /默认.*6 次/)
  assert.doesNotMatch(text, /1、4、16、64|180 秒|默认.*4 次/)
  assert.match(text, /未结案.*中断/)
  assert.doesNotMatch(text, /首次报错后的等待时间/)
  assert.match(text, /首次请求不计/)
  assert.equal(panel.input('最大自动恢复次数').value, 3)
  panel.change('连续补发后的冷却', '7')
  await panel.save()
  assert.deepEqual(panel.posts, [{ cooldownMs: 7000 }])
  panel.change('最大自动恢复次数', '1')
  await panel.save()
  assert.deepEqual(panel.posts.at(-1), { maxGoalFailures: 1 })
  button(panel.render(), '恢复默认').onClick()
  assert.equal(panel.input('最大自动恢复次数').value, 6)
  assert.equal(panel.input('等待时间').value, 3)
  assert.equal(panel.input('连续补发后的冷却').value, 20)
})

test('数值项按秒换算展示', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  const numbers = tree.inputs.filter((props) => props.type === 'number')
  const values = numbers.map((props) => props.value)
  assert.ok(values.includes(CONFIG.graceMs / 1000), '等待时间应按秒显示')
  assert.ok(values.includes(CONFIG.cooldownMs / 1000), '冷却时间应按秒显示')
  assert.ok(values.includes(CONFIG.maxConsecutive), '最大次数应原样显示')
  assert.ok(values.includes(CONFIG.maxGoalFailures), '最大自动恢复次数应原样显示')
})

test('文案项全部渲染', () => {
  const Panel = loadPanel()
  const tree = walk(Panel())
  const texts = tree.textareas
  assert.equal(texts.length, 6)
  assert.ok(texts.some((props) => props.value === CONFIG.closureText))
  assert.ok(texts.some((props) => props.value === CONFIG.restartText), '重启恢复文案必须是独立一项')
})
