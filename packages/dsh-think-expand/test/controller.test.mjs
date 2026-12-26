import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function fixture(mode = false, deferredClick = false) {
  const timers = new Map(), observers = [], frames = new Map()
  const storage = new Map([['dsh-think-expand:expandAll', mode ? 'on' : 'off']])
  let seq = 0, definition, panel
  const notify = (records = []) => observers.filter(o => o.live).forEach(o => o.callback(records))
  const rows = []
  // 过程组按钮桩:turn 号 + 展开态,点击即展开(宿主官方入口)
  const processes = []
  const addProcess = (turn, open = true) => {
    const proc = { turn, open, clicks: 0, isConnected: true, swallow: false,
      getAttribute: key => key === 'data-turn-process' ? turn : key === 'aria-expanded' ? String(proc.open) : null,
      click() { if (proc.swallow) { proc.clicks += 1; notify(); return } proc.open = true; proc.clicks += 1; notify() },
      closest: () => null }
    processes.push(proc); return proc
  }
  let session = 'session-a'
  const conversation = { getAttribute: () => session }
  const switchSession = () => { session = 'session-b'; notify() }
  const scroll = { isConnected: true, scrollHeight: 1000, scrollTop: 0, clientHeight: 100,
    closest: selector => selector === '[data-conversation-content]' ? conversation : null,
    querySelectorAll(selector) {
      if (selector === '[data-variant="think"]') return rows.filter(r => r.variant === 'think')
      if (selector === '[data-chat-node-key]') return rows.map(r => r.flow)
      if (selector === '[data-disclosure-row]') return rows.map(r => r.head)
      if (selector === '[data-turn-process]') return processes
      return []
    },
  }
  const listeners = new Map()
  scroll.addEventListener = (name, fn) => listeners.set(name, fn)
  scroll.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name) }
  const customCells = new Set()
  scroll.contains = el => customCells.has(el) || rows.some(row => row === el || row.flow === el || row.head === el)
  const viewports = [scroll]
  const document = {
    body: {}, head: { appendChild() {} },
    querySelectorAll: selector => selector === '[data-conversation-scroll]' ? viewports : [],
    createElement: () => ({ setAttribute() {}, remove() {} }),
  }
  const window = { localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    __ModuleLoader__: { load(module) { definition = module.factory(() => React) } },
  }
  const React = {
    useState: initial => [typeof initial === 'function' ? initial() : true, () => {}],
    useCallback: f => f,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  }
  class Observer {
    constructor(callback) { this.callback = callback; this.live = false; observers.push(this) }
    observe() { this.live = true }
    disconnect() { this.live = false }
  }
  const evaluate = () => new Function('window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', source)(
    window, document, Observer,
    f => { const id = ++seq; timers.set(id, f); return id }, id => timers.delete(id),
    f => { const id = ++seq; frames.set(id, f); return id }, id => frames.delete(id),
  )
  const mount = () => {
    const cleanups = []
    definition.apply({ effect: f => { const cleanup = f(); if (cleanup) cleanups.push(cleanup) }, slots: {
      inject: (_, f) => f(), register: (_, f) => { panel = f().type },
    } })
    return () => cleanups.reverse().forEach(f => f())
  }
  const runTimerBatch = () => {
    const batch = [...timers.values()]
    timers.clear()
    batch.forEach(callback => callback())
  }
  const runFrameBatch = () => {
    const batch = [...frames.values()]
    frames.clear()
    batch.forEach(callback => callback())
  }
  const flush = () => {
    for (let n = 0; timers.size && n < 30; n++) runTimerBatch()
    assert.equal(timers.size, 0, '控制器扫描应收敛')
  }
  const add = (variant, text, expanded = false, turn = '1') => {
    const row = { variant, text, state: 'running', open: expanded, clicks: 0, isConnected: true, turn }
    row.head = { hasAttribute: key => key === 'data-disclosure-row', getAttribute: key => key === 'aria-expanded' ? String(row.open) : key === 'data-expandable' ? 'true' : key === 'role' ? 'button' : null,
      closest: selector => selector === '[data-state]' ? row : selector === '[data-disclosure-row]' || selector === '[aria-expanded="true"]' && row.open ? row.head : null,
      click() {
        // 真实点击先经捕获阶段监听(插件在捕获阶段识别用户意图并清闩锁)
        listeners.get('click')?.({ target: row.head })
        if (row.swallow > 0) { row.swallow--; return }
        const commit = () => { row.open = !row.open; row.clicks++; notify() }
        if (deferredClick) timers.set(++seq, commit)
        else commit()
      } }
    row.closest = selector => selector === '[data-chat-node-key]' || selector === '[data-chat-turn]' ? row.flow : row.hiddenProcess && selector === '[hidden]' ? row.flow : null
    row.getAttribute = key => key === 'data-variant' ? variant : key === 'data-state' ? row.state : null
    row.querySelector = selector => {
      if (selector === '[data-disclosure-row]') return row.head
      if (selector.includes('_content_')) return { textContent: row.open ? '思考' : '思考 ' + text }
      if (selector.includes(variant === 'think' ? 'thinkBody' : 'bodyWrap')) return row.open ? { textContent: row.text } : null
      if (selector === '[data-variant="think"]') return null
      return null
    }
    row.flow = { getAttribute: key => key === 'data-chat-turn' ? row.turn : null, querySelector: selector => selector === '[data-variant="think"]' ? variant === 'think' ? row : null : row.querySelector(selector), closest: selector => selector === '[data-step-process]' ? row.group : selector === '[hidden]' && row.hiddenProcess ? row.flow : null }
    row.groupHead = {
      open: false, clicks: 0,
      getAttribute: key => key === 'aria-expanded' ? String(row.groupHead.open) : null,
      click() { row.groupHead.clicks++; row.groupHead.open = true; row.hiddenProcess = false; row.reveals = (row.reveals ?? 0) + 1; notify() },
    }
    row.group = { querySelector: () => row.groupHead }
    row.parentElement = row.flow
    row.hasAttribute = () => false
    row.flow.isConnected = true
    row.flow.parentElement = null
    row.flow.hasAttribute = key => (key === 'hidden' || key === 'data-step-process-body') && row.hiddenProcess
    row.flow.dispatchEvent = event => { row.dispatched = [...(row.dispatched ?? []), event.type]; throw new Error('插件不应派发合成事件: ' + event.type) }
    rows.push(row); notify(); return row
  }
  // 自定义 toolview 行:flow 为 tool-call,调用行带 data-chat-call-id,折叠控件为
  // role=button[aria-expanded](无官方 data-disclosure-row/data-expandable)。
  const addCustomTool = (text, expanded = false, turn = '1') => {
    const makeCall = (txt, initial) => {
      const call = { open: initial, clicks: 0, swallow: 0, text: txt, turn, nested: [] }
      const head = {
        isConnected: true,
        get textContent() { return txt },
        hasAttribute: key => key === 'role',
        getAttribute: key => key === 'aria-expanded' ? String(call.open) : key === 'role' ? 'button' : null,
        closest: selector => {
          if (selector === '[data-disclosure-row]') return null
          if (selector === '[data-chat-call-id]') return call.el
          if (selector === '[data-step-process]' || selector === '[hidden]') return null
          if (selector.includes('aria-expanded')) return head
          return null
        },
        click() {
          listeners.get('click')?.({ target: head })
          if (call.swallow > 0) { call.swallow--; notify(); return }
          call.open = !call.open
          call.clicks++
          notify()
        },
      }
      const descendants = () => call.nested.flatMap(item => [item, ...item.descendants()])
      call.descendants = descendants
      const el = {
        isConnected: true,
        parentElement: null,
        hasAttribute: key => key === 'data-chat-call-id',
        getAttribute: key => key === 'data-chat-turn' ? turn : null,
        get textContent() { return txt },
        querySelector: selector => {
          if (selector === '[class*="bodyWrap"]') return null
          if (selector === '[data-disclosure-row]' || selector === '[data-chat-node-key]' || selector === '[data-variant="think"]') return null
          return null
        },
        querySelectorAll: selector => {
          if (selector === '[data-disclosure-row]') return []
          if (selector === '[role="button"][aria-expanded], button[aria-expanded]') {
            return [head, ...descendants().map(item => item.head)]
          }
          return []
        },
        contains: target => target === el || descendants().some(item => item.el === target),
        closest: selector => {
          if (selector === '[data-chat-call-id]') return el
          if (selector === '[data-chat-turn]') return flow
          if (selector === '[data-step-process]' || selector === '[hidden]' || selector === '[data-variant="think"]') return null
          return null
        },
      }
      call.el = el
      call.head = head
      call.nest = (childText, childOpen = false) => {
        const child = makeCall(childText, childOpen)
        call.nested.push(child)
        allCalls.push(child)
        customCells.add(child.el)
        customCells.add(child.head)
        return child
      }
      customCells.add(el)
      customCells.add(head)
      return call
    }
    const allCalls = []
    const flow = {
      isConnected: true,
      parentElement: null,
      hasAttribute: () => false,
      getAttribute: key => key === 'data-chat-turn' ? turn : key === 'data-chat-flow-kind' ? 'tool-call' : null,
      querySelector: selector => selector === '[data-variant="think"]' || selector === '[data-disclosure-row]' ? null : null,
      querySelectorAll: selector => selector === '[data-chat-call-id]' ? allCalls.map(item => item.el) : [],
      closest: selector => selector === '[data-step-process]' || selector === '[hidden]' || selector === '[data-variant="think"]' ? null : null,
      dispatchEvent: () => { notify() },
    }
    const root = makeCall(text, expanded)
    allCalls.push(root)
    const row = { custom: true, variant: 'others', text, state: 'ok', isConnected: true, turn, flow, head: null }
    rows.push(row)
    notify()
    return { root, flow, row, allCalls }
  }
  const walk = node => !node || typeof node !== 'object' ? [] : [node, ...node.children.flat(Infinity).flatMap(walk)]
  const toggle = value => {
    const input = walk(panel()).find(n => n.type === 'input')
    assert.ok(input)
    input.props.onChange({ target: { checked: value } })
    flush()
  }
  evaluate()
  addProcess('1', true)
  const manualClick = row => row.head.click()
  const keyboardToggle = row => {
    listeners.get('keydown')?.({ target: row.head, type: 'keydown', key: 'Enter' })
    row.open = !row.open
    notify()
  }
  // 用户点击过程组标题:捕获阶段先派发真实点击形态(意图在宿主提交后定格)
  const clickProc = proc => listeners.get('click')?.({ target: { closest: selector => selector === '[data-turn-process]' || selector === '[aria-expanded="true"]' ? proc : null } })
  const manualFold = proc => { clickProc(proc); proc.open = false; notify() }
  const manualUnfold = proc => { clickProc(proc); proc.open = true; notify() }
  const settings = () => walk(panel())
  return { settings, add, addCustomTool, runTimerBatch, runFrameBatch, switchSession, viewports, conversation, addProcess, clickProc, manualFold, manualUnfold, flush, toggle, manualClick, keyboardToggle, notify, mount, evaluate, rows, processes, observers, timers, frames, scroll, storage, window }
}

function keyedTool(f, custom, { turn = '1', flowKey = 'flow', callId, text = '同文' } = {}) {
  const item = custom ? f.addCustomTool(text, false, turn) : f.add('others', text, false, turn)
  const flowAttr = item.flow.getAttribute
  item.flow.getAttribute = key => key === 'data-chat-node-key' ? flowKey : key === 'data-chat-call-id' && !custom ? callId ?? null : flowAttr(key)
  if (!custom) return item
  const callAttr = item.root.el.getAttribute
  item.root.el.getAttribute = key => key === 'data-chat-call-id' ? callId ?? null : callAttr(key)
  return item.root
}

for (const custom of [false, true]) {
  const kind = custom ? '自定义工具' : '普通工具'
  test(`THINK-04 ${kind}已手动收起，宿主重建默认展开不代表用户重新打开`, () => {
    const f = fixture(true)
    const first = keyedTool(f, custom, { callId: 'call' })
    f.mount(); f.flush()
    f.manualClick(first); f.flush()
    f.rows.splice(0, 1)
    const rebuilt = keyedTool(f, custom, { callId: 'call' })
    rebuilt.open = true
    f.notify(); f.flush()
    assert.deepEqual([rebuilt.open, rebuilt.clicks], [false, 1])
    f.manualClick(rebuilt); f.flush()
    assert.deepEqual([rebuilt.open, rebuilt.clicks], [true, 2])
    const newer = keyedTool(f, custom, { callId: 'other' })
    f.flush()
    assert.deepEqual([rebuilt.open, newer.open], [true, true])
  })

  test(`THINK-04 ${kind}未手动收起，宿主重建默认收起仍跟随最新一行`, () => {
    const f = fixture(true)
    const first = keyedTool(f, custom, { callId: 'call' })
    f.mount(); f.flush()
    assert.equal(first.open, true)
    f.rows.splice(0, 1)
    const rebuilt = keyedTool(f, custom, { callId: 'call' })
    f.flush()
    assert.deepEqual([rebuilt.open, rebuilt.clicks], [true, 1])
    const newer = keyedTool(f, custom, { callId: 'other' })
    f.flush()
    assert.deepEqual([rebuilt.open, newer.open], [false, true])
  })

  test(`THINK-04 ${kind}同回合换节点保留手动收起，用户仍可重开`, () => {
    const f = fixture(true)
    const first = keyedTool(f, custom, { callId: 'call' })
    f.mount(); f.flush()
    assert.equal(first.open, true)
    f.manualClick(first); f.flush()
    f.rows.splice(0, 1)
    const rebuilt = keyedTool(f, custom, { callId: 'call', text: '结果已更新' })
    f.flush()
    assert.equal(rebuilt.open, false)
    f.manualClick(rebuilt); f.flush()
    assert.equal(rebuilt.open, true)
    const newest = keyedTool(f, custom, { callId: 'other' })
    f.flush()
    assert.deepEqual([rebuilt.open, newest.open], [true, true])
  })

  test(`THINK-04 ${kind}不同调用、回合、会话或无可靠键，不按同文误挡`, () => {
    for (const next of [{ callId: 'other' }, { turn: '2' }, { switch: true }, { callId: '', flowKey: '' }]) {
      const f = fixture(true)
      const first = keyedTool(f, custom, { callId: 'call' })
      f.mount(); f.flush()
      f.manualClick(first); f.flush()
      f.rows.splice(0, 1)
      if (next.switch) f.switchSession()
      const rebuilt = keyedTool(f, custom, { callId: 'call', ...next })
      f.flush()
      assert.equal(rebuilt.open, true, JSON.stringify(next))
    }
  })
}

test('THINK-04 无调用标识的普通行按节点键保留键盘收起，同文新节点仍跟随', () => {
  const f = fixture(true)
  const first = keyedTool(f, false)
  f.mount(); f.flush()
  f.keyboardToggle(first); f.flush()
  f.rows.splice(0, 1)
  const rebuilt = keyedTool(f, false)
  f.flush()
  assert.equal(rebuilt.open, false)
  const other = keyedTool(f, false, { flowKey: 'other' })
  f.flush()
  assert.equal(other.open, true)
})

test('THINK-04 同会话仅容器重挂，换节点后仍尊重上次手动收起', () => {
  const f = fixture(true)
  const first = keyedTool(f, true, { callId: 'call' })
  f.mount(); f.flush()
  f.manualClick(first); f.flush()
  detachContainer(f); f.flush()
  f.rows.splice(0, 1)
  const rebuilt = keyedTool(f, true, { callId: 'call' })
  f.viewports.push({ ...f.scroll, isConnected: true }); f.notify(); f.flush()
  assert.equal(rebuilt.open, false)
})

test('THINK-01 旧偏好继续生效，开关名称对应最新工具，不展开全部行', () => {
  const f = fixture(true)
  const first = f.add('others', '较早')
  const last = f.add('others', '较晚')
  f.mount()
  f.flush()
  const input = f.settings().find(n => n.type === 'input')
  assert.equal(input.props.checked, true)
  assert.equal(input.props['aria-label'], '跟随最新工具行')
  assert.ok(f.settings().some(n => n.children.includes('跟随最新工具行')))
  assert.deepEqual([first.open, last.open], [false, true])
  f.toggle(false)
  assert.equal(last.open, false)
  assert.equal(f.storage.get('dsh-think-expand:expandAll'), 'off')
})

test('THINK-03 存储失败后重开面板按本页实际模式显示，恢复写入再持久化', () => {
  const f = fixture()
  f.mount()
  const storage = f.window.localStorage
  const save = storage.setItem
  storage.setItem = () => { throw Error('disabled') }
  f.toggle(true)
  const row = f.add('others', '最新工具')
  f.flush()
  assert.equal(row.open, true)
  assert.equal(f.settings().find(n => n.type === 'input').props.checked, true)
  assert.ok(f.settings().some(n => n.props.role === 'status'))
  storage.setItem = save
  f.toggle(false)
  assert.equal(f.settings().some(n => n.props.role === 'status'), false)
  assert.equal(f.storage.get('dsh-think-expand:expandAll'), 'off')
})

test('Given 子 agent 侧栏的滚动节点排在主视图之前 When 扫描 Then 仅主视图展开', () => {
  const f = fixture()
  const sidebar = fixture()
  sidebar.scroll.closest = selector => selector === '[data-sidebar-chat]' ? {} : null
  f.viewports.unshift(sidebar.scroll)
  const main = f.add('think', '主视图正文')
  const child = sidebar.add('think', '侧栏正文')
  f.mount(); f.flush()
  assert.deepEqual([main.open, child.open], [true, false])
})

test('Given 前一会话手动收起回合 When 同一滚动节点切换会话 Then 新会话不继承收起意图', () => {
  const f = fixture()
  f.mount(); f.flush()
  const process = f.processes[0]
  f.manualFold(process); f.flush()
  f.switchSession()
  const think = f.add('think', '新会话思考')
  think.hiddenProcess = true
  f.flush()
  assert.deepEqual([process.open, think.open], [true, true])
})

test('Given 首扫后开始连续流式更新 When 等待中的扫描遇到更多 DOM 通知 Then 既定扫描仍会展开思考', () => {
  const f = fixture()
  f.mount(); f.flush()
  const think = f.add('think', '流式思考')
  const [scheduled] = f.timers.keys()
  for (let index = 0; index < 5; index++) f.notify()
  const scan = f.timers.get(scheduled)
  f.timers.delete(scheduled)
  scan?.()
  assert.equal(think.open, true)
})

test('Given 工具点击连续被吞 When 下一条思考到达 Then 思考无需等待工具重试结束', () => {
  const f = fixture(true)
  const tool = f.add('others', '未就绪的工具')
  tool.swallow = 10
  f.mount()
  f.runTimerBatch()
  const think = f.add('think', '新思考')
  f.runTimerBatch()
  assert.equal(think.open, true)
  assert.equal(tool.open, false)
})

test('Given 自动展开尚待确认 When 用户手动打开同行 Then 新思考保留该手动展开', () => {
  const f = fixture()
  const first = f.add('think', '旧思考')
  first.swallow = 1
  f.mount(); f.runTimerBatch()
  f.manualClick(first); f.flush()
  first.state = 'ok'
  const next = f.add('think', '新思考')
  f.flush()
  assert.deepEqual([first.open, next.open], [true, true])
})

test('Given 工具展开已发出但尚未提交 When 关闭工具开关 Then 晚到的展开被撤回', () => {
  const f = fixture(true, true)
  const tool = f.add('others', '工具')
  f.mount(); f.runTimerBatch()
  assert.equal(tool.open, false)
  f.toggle(false)
  assert.equal(tool.open, false)
})

test('Given 旧工具的收起待确认 When 关闭工具开关 Then 两条插件工具都收起', () => {
  const f = fixture(true)
  const first = f.add('others', '旧工具')
  f.mount(); f.flush()
  first.swallow = 1
  const next = f.add('others', '新工具')
  f.runTimerBatch()
  assert.deepEqual([first.open, next.open], [true, true])
  f.toggle(false)
  assert.deepEqual([first.open, next.open], [false, false])
})

test('Given 工具展开尚未提交 When 关闭并重新打开工具开关 Then 工具仍可自动展开', () => {
  const f = fixture(true)
  const tool = f.add('others', '工具')
  tool.swallow = 1
  f.mount(); f.runTimerBatch()
  f.toggle(false)
  assert.equal(tool.open, false)
  f.toggle(true)
  assert.equal(tool.open, true)
})

for (const variant of ['think', 'others']) test(`Given ${variant} 点击用完重试 When 宿主完成同行 Then 再尝试展开`, () => {
  const f = fixture(variant === 'others')
  const row = f.add(variant, '尚未就绪')
  row.swallow = Number.POSITIVE_INFINITY
  f.mount(); f.flush()
  assert.equal(row.open, false)
  row.swallow = 0
  row.state = 'ok'
  f.notify(); f.flush()
  assert.equal(row.open, true)
})

test('Given 等待展开重试 When 用户收起该回合 Then 不再重试行头', () => {
  const f = fixture()
  const think = f.add('think', '思考')
  think.swallow = 1
  f.mount(); f.runTimerBatch()
  f.manualFold(f.processes[0]); f.flush()
  assert.equal(think.open, false)
  assert.equal(think.clicks, 0)
})

test('Given 双机同批展开 When 思考首个点击被吞 Then 两行都能展开', () => {
  const f = fixture(true)
  const think = f.add('think', '新思考')
  think.swallow = 1
  const tool = f.add('others', '新工具')
  f.mount(); f.flush()
  assert.deepEqual([think.open, tool.open], [true, true])
})

test('Given 同类行交接 When 旧行首次收起被吞 Then 旧行收起并且新行展开', () => {
  const f = fixture()
  const old = f.add('think', '旧思考')
  f.mount(); f.flush()
  old.state = 'ok'
  old.swallow = 1
  const next = f.add('think', '新思考')
  f.flush()
  assert.deepEqual([old.open, next.open], [false, true])
})

test('Given 用户收起更新的过程组 When 开启工具且新回合只有工具 Then 不回退展开旧思考', () => {
  const f = fixture()
  f.mount(); f.flush()
  const proc = f.addProcess('2', true)
  f.manualFold(proc); f.flush()
  const old = f.add('think', '旧思考', false, '1')
  old.state = 'ok'
  const tool = f.add('others', '新回合的工具', false, '3')
  f.toggle(true)
  assert.deepEqual([old.open, tool.open], [false, true])
})

test('Given 思考后出现工具 When 开启工具机 Then 思考与工具各自保持展开', () => {
  const f = fixture(true)
  const think = f.add('think', '独立思考正文')
  f.mount(); f.flush()
  const tool = f.add('others', '工具输出')
  f.flush()
  assert.equal(think.open, true, '工具不能接管思考行')
  assert.equal(tool.open, true)
})

test('Given 思考已读 When 双向实时切换工具开关 Then 思考不被重开', () => {
  const f = fixture()
  const think = f.add('think', '独立思考正文')
  f.mount(); f.flush()
  think.head.click(); f.flush()
  assert.equal(think.open, false)
  f.toggle(true)
  assert.equal(think.open, false, '开启工具不清空思考已读')
  f.toggle(false)
  assert.equal(think.open, false)
})

for (const variant of ['think', 'others']) {
  test(`Given 插件展开 ${variant} When 用户按键收起 Then 后续更新不重开`, () => {
    const f = fixture(variant === 'others')
    const row = f.add(variant, '正文')
    f.mount(); f.flush()
    assert.equal(row.open, true)
    f.keyboardToggle(row)
    row.text += ' 后续内容'
    f.notify(); f.flush()
    assert.equal(row.open, false)
  })
}

test('Given 插件展开思考 When 用户收起且正文继续追加 Then 本行不重开', () => {
  const f = fixture()
  const think = f.add('think', '第一段思考')
  f.mount(); f.flush()
  think.head.click(); f.flush()
  think.text += ' 后续追加'
  f.notify(); f.flush()
  assert.equal(think.open, false)
})

test('Given 各有插件展开行 When 新思考出现 Then 只接管旧思考并保留工具', () => {
  const f = fixture(true)
  const think = f.add('think', '旧思考')
  const tool = f.add('others', '工具正文')
  f.mount(); f.flush()
  think.state = 'ok'
  const next = f.add('think', '新思考')
  f.flush()
  assert.deepEqual([think.open, tool.open, next.open], [false, true, true])
})

test('Given 插件工具展开 When 同容器反复切换 Then 关闭收起工具且开启恢复工具', () => {
  const f = fixture(true)
  const think = f.add('think', '思考正文')
  const tool = f.add('others', '工具正文')
  f.mount(); f.flush()
  const thinkClicks = think.clicks
  for (let n = 0; n < 3; n++) {
    f.toggle(false)
    assert.deepEqual([think.open, tool.open], [true, false])
    f.toggle(true)
    assert.deepEqual([think.open, tool.open], [true, true])
  }
  assert.equal(think.clicks, thinkClicks, '切换不点击思考行')
})

test('Given 工具手动收起再重开 When 关闭工具机 Then 手动工具保持展开', () => {
  const f = fixture(true)
  const tool = f.add('others', '工具正文')
  f.mount(); f.flush()
  tool.head.click(); f.flush()
  tool.head.click(); f.flush()
  f.toggle(false)
  assert.equal(tool.open, true)
})

test('Given 已读思考且工具尚未出现 When 新工具触发首次初始化 Then 思考不被补开', () => {
  const f = fixture(true)
  const think = f.add('think', '思考正文')
  f.mount(); f.flush()
  think.state = 'ok'
  think.head.click(); f.flush()
  const tool = f.add('others', '新工具')
  f.flush()
  assert.deepEqual([think.open, tool.open], [false, true])
})

test('Given 最新思考由插件展开 When 宿主完成时隐藏过程并重置折叠 Then 恢复正文可见', () => {
  const f = fixture()
  const think = f.add('think', '末段思考')
  f.mount(); f.flush()
  think.state = 'ok'; think.hiddenProcess = true; think.open = false
  f.notify(); f.flush()
  assert.equal(think.groupHead.clicks, 1, '只经宿主步骤组头展开过程')
  assert.equal(think.hiddenProcess, false)
  assert.equal(think.open, true)
  assert.deepEqual(think.dispatched ?? [], [], '不派发 beforematch 等阅读手势事件')
})

test('Given 宿主完成态新增 hidden When 下一帧前回调 Then 同任务展开过程组与插件末行', () => {
  const f = fixture()
  const think = f.add('think', '末段思考')
  f.mount(); f.flush()
  const proc = f.processes[0]
  think.state = 'ok'; think.open = false; think.hiddenProcess = true; proc.open = false
  f.notify([{ type: 'attributes', attributeName: 'hidden', oldValue: null, target: think.flow }])
  f.runFrameBatch()
  assert.equal(proc.clicks, 1, '先展开最新回合过程组')
  assert.equal(think.groupHead.clicks, 1, '同时展开步骤组')
  assert.equal(think.open, true, '同一任务内展开插件末行')
  assert.deepEqual(think.dispatched ?? [], [], '不派发合成事件')
  const afterEarly = { proc: proc.clicks, group: think.groupHead.clicks, row: think.clicks }
  f.flush()
  assert.deepEqual({ proc: proc.clicks, group: think.groupHead.clicks, row: think.clicks }, afterEarly, '后续扫描不重复点击')
})

test('Given 思考与工具末行都由插件展开 When 宿主同时隐藏 Then 同任务展开两机末行', () => {
  const f = fixture(true)
  const think = f.add('think', '末段思考')
  const tool = f.add('others', '末段工具')
  f.mount(); f.flush()
  const proc = f.processes[0]
  think.state = 'ok'; tool.state = 'ok'
  think.open = false; tool.open = false
  think.hiddenProcess = true; tool.hiddenProcess = true
  proc.open = false
  f.notify([{ type: 'attributes', attributeName: 'hidden', oldValue: null, target: think.flow }])
  f.runFrameBatch()
  assert.equal(proc.clicks, 1, '展开最新过程组')
  assert.equal(think.open, true, '展开思考末行')
  assert.equal(tool.open, true, '展开工具末行')
  assert.deepEqual(think.dispatched ?? [], [])
  assert.deepEqual(tool.dispatched ?? [], [])
})

test('Given 用户手动收起过程组 When 宿主随后隐藏内容 Then 下一帧不抢先展开', () => {
  const f = fixture()
  const think = f.add('think', '末段思考')
  f.mount(); f.flush()
  const proc = f.processes[0]
  think.state = 'ok'
  f.manualFold(proc)
  think.open = false; think.hiddenProcess = true
  f.notify([{ type: 'attributes', attributeName: 'hidden', oldValue: null, target: think.flow }])
  f.runFrameBatch()
  assert.equal(proc.clicks, 0, '用户收起的回合不自动展开')
  assert.equal(think.groupHead.clicks, 0, '步骤组不自动展开')
  assert.equal(think.hiddenProcess, true)
  f.flush()
  assert.equal(think.open, false, '后续扫描仍尊重用户收起')
})

test('Given 组头点击尚未提交显隐 When 恢复扫描 Then 同任务点行头且后续不重复点击', () => {
  const f = fixture()
  const think = f.add('think', '末段思考')
  f.mount(); f.flush()
  think.state = 'ok'; think.open = false
  const clicksBefore = think.clicks
  think.groupHead.click = () => { think.groupHead.clicks += 1; think.groupHead.open = true; f.notify() }
  think.hiddenProcess = true
  f.notify(); f.runTimerBatch()
  assert.ok(think.groupHead.clicks >= 1, '经宿主步骤组头请求展开')
  assert.equal(think.clicks, clicksBefore + 1, '同任务内点一次行头,不等待下次扫描')
  assert.deepEqual(think.dispatched ?? [], [], '不派发合成事件')
  const groupClicks = think.groupHead.clicks
  const rowClicks = think.clicks
  think.hiddenProcess = false
  f.notify(); f.flush()
  assert.equal(think.open, true, '祖先显示后下一拍展开行头')
  assert.equal(think.groupHead.clicks, groupClicks, '恢复后不重复点步骤组')
  assert.equal(think.clicks, rowClicks, '恢复后不重复点行头')
})

for (const deferredClick of [false, true]) for (const variant of ['think', 'others']) {
  test(`Given ${variant}完成后${deferredClick ? '异步' : '同步'}恢复 When 新同类行出现 Then 收起仍由插件负责的旧行`, () => {
    const f = fixture(variant === 'others', deferredClick)
    const old = f.add(variant, '上一回合正文')
    f.mount(); f.flush()
    old.state = 'ok'; old.hiddenProcess = true; old.open = false
    f.notify(); f.flush()
    assert.equal(old.open, true)
    const next = f.add(variant, '新回合正文')
    f.flush()
    assert.equal(old.open, false, '恢复后不能把插件所有权误判为手动展开')
    assert.equal(next.open, true)
  })
}

for (const variant of ['think', 'others']) {
  test(`Given 首扫展开的${variant}行正文未挂载 When 新同类行出现 Then 旧行收起`, () => {
    const f = fixture(variant === 'others', true)
    const old = f.add(variant, '旧正文')
    f.mount(); f.flush()
    old.state = 'ok'
    const next = f.add(variant, '新正文')
    f.notify(); f.flush()
    assert.equal(old.open, false, '正文未挂载期间展开的旧行也要被新行接管')
    assert.equal(next.open, true)
  })

  test(`Given 首扫时已有更早展开的${variant}行 When 首帧扫描 Then 不展开末行`, () => {
    const f = fixture(variant === 'others')
    const old = f.add(variant, '既存展开行', true)
    old.state = 'ok'
    const last = f.add(variant, '末行')
    last.state = 'ok'
    f.mount(); f.flush()
    assert.equal(old.open, true, '既存展开行保持')
    assert.equal(last.open, false, '首扫沿用逻辑层 hasForeignExpandedRow 守卫')
    assert.equal(last.clicks, 0, '不得点击末行')
  })
}

test('Given 首扫后出现非末条外来展开行 When 常规扫描 Then 不展开末行', () => {
  const f = fixture()
  f.mount(); f.flush()
  const foreign = f.add('think', '外来展开行', true)
  foreign.state = 'ok'
  const last = f.add('think', '末行')
  last.state = 'ok'
  f.notify(); f.flush()
  assert.equal(foreign.open, true, '外来展开行保持')
  assert.equal(last.open, false, '常规扫描沿用 hasForeignExpandedRow 守卫')
  assert.equal(last.clicks, 0, '不得点击末行')
})

test('Given 首扫后出现非末条外来展开工具行 When 常规扫描 Then 不展开末工具行', () => {
  const f = fixture(true)
  f.mount(); f.flush()
  const foreign = f.add('others', '外来工具行', true)
  foreign.state = 'ok'
  const last = f.add('others', '末工具行')
  last.state = 'ok'
  f.notify(); f.flush()
  assert.equal(foreign.open, true, '外来工具行保持')
  assert.equal(last.open, false, '工具机常规扫描同样守卫')
  assert.equal(last.clicks, 0, '不得点击末工具行')
})

for (const variant of ['think', 'others']) test(`Given 首扫后用户手动展开旧${variant}行 When 新行出现 Then 手动行与新末行并存`, () => {
  const f = fixture(variant === 'others')
  f.mount(); f.flush()
  const old = f.add(variant, '旧行')
  if (variant === 'think') old.state = 'ok'
  f.flush()
  const last = f.add(variant, '上一个末行')
  if (variant === 'think') last.state = 'ok'
  f.flush()
  assert.deepEqual([old.open, last.open], [false, true], '前置:旧行已被插件交接收起')
  f.manualClick(old); f.flush()
  assert.equal(old.open, true, '用户手动展开旧行')
  const next = f.add(variant, '新末行')
  f.flush()
  assert.deepEqual([old.open, last.open, next.open], [true, false, true],
    '手动展开意图先于守卫成立,不得因未登记 manual 而卡死后续自动展开')
})

for (const variant of ['think', 'others']) test(`Given 旧${variant}行收起点击耗尽重试仍展开 When 新行出现 Then 仍能自动展开新行`, () => {
  const f = fixture(variant === 'others')
  f.mount(); f.flush()
  const old = f.add(variant, '旧行')
  if (variant === 'think') old.state = 'ok'
  f.flush()
  old.swallow = Number.POSITIVE_INFINITY
  const middle = f.add(variant, '中间行')
  if (variant === 'think') middle.state = 'ok'
  f.flush()
  assert.equal(old.open, true, '前置:旧行收起点击被宿主吞掉')
  assert.equal(middle.open, true, '新目标已展开')
  old.swallow = 0
  const next = f.add(variant, '新行')
  f.flush()
  assert.equal(next.open, true, '插件曾展开的行残留在场不得卡住自动展开')
})

test('Given 用户手动展开旧行 When 新思考行出现 Then 手动行与新末行并存', () => {
  const f = fixture()
  const old = f.add('think', '旧思考', true)
  old.state = 'ok'
  f.mount(); f.flush()
  const next = f.add('think', '新思考')
  f.flush()
  assert.equal(old.open, true, '手动行不被收回')
  assert.equal(next.open, true, '新末行仍自动展开')
})

test('Given 用户主动收起末思考 When 随后宿主隐藏过程 Then 不重新展开', () => {
  const f = fixture()
  const think = f.add('think', '已读末段思考')
  f.mount(); f.flush()
  f.manualClick(think)
  think.state = 'ok'; think.hiddenProcess = true
  f.notify(); f.flush()
  assert.equal(think.hiddenProcess, true)
  assert.equal(think.open, false)
})

test('Given 旧回合过程组展开待确认 When 更新的过程组出现 Then 不重试旧过程组', () => {
  const f = fixture()
  const old = f.addProcess('2', false)
  old.swallow = true
  f.mount(); f.runTimerBatch()
  const latest = f.addProcess('3', false)
  old.swallow = false
  f.flush()
  assert.deepEqual([old.open, latest.open], [false, true])
})

test('Given 最新回合过程组折叠 When 首扫 Then 展开过程组一次', () => {
  const f = fixture()
  const proc = f.addProcess('2', false)
  f.add('think', '新回合思考', false, '2')
  f.mount(); f.flush()
  assert.equal(proc.clicks, 1)
  assert.equal(proc.open, true)
  f.notify(); f.flush()
  assert.equal(proc.clicks, 1, '展开后不重复点击')
})

test('Given 过程组点击被宿主吞掉 When 后续扫描 Then 不永久放弃并重试展开', () => {
  const f = fixture()
  const proc = f.addProcess('2', false)
  proc.swallow = true
  f.add('think', '新回合思考', false, '2')
  f.mount(); f.flush()
  assert.equal(proc.open, false, '持续吞点击期间保持收起')
  proc.swallow = false
  f.notify(); f.flush()
  assert.equal(proc.open, true, '宿主恢复后仍应重试并展开')
  assert.ok(proc.clicks >= 2, '至少重试点击一次')
})

test('Given 用户手动收起最新回合过程组 When 后续扫描 Then 不再自动展开', () => {
  const f = fixture()
  const proc = f.addProcess('2', true)
  f.add('think', '新回合思考', false, '2')
  f.mount(); f.flush()
  f.manualFold(proc)
  f.notify(); f.flush()
  assert.equal(proc.clicks, 0)
  assert.equal(proc.open, false)
})

test('Given 用户收起最新回合过程组 When 再次展开 Then 插件恢复自动展开末思考行', () => {
  const f = fixture()
  const proc = f.addProcess('1', true)
  const think = f.add('think', '末段思考')
  f.mount(); f.flush()
  assert.equal(think.open, true)
  const clicksAfterExpand = think.clicks
  f.manualFold(proc)
  f.flush()
  // 宿主隐藏过程组内容时子折叠一并归为收起
  think.open = false
  think.hiddenProcess = true
  f.notify(); f.flush()
  assert.equal(think.open, false, '过程组收起期间不重开行')
  assert.equal(proc.clicks, 0, '用户收起后不自动展开过程组')
  assert.equal(think.clicks, clicksAfterExpand, '收起期间不点击行')
  f.manualUnfold(proc)
  f.flush()
  assert.equal(think.open, true, '重新展开过程组后恢复自动展开')
})

test('Given 全部消息模式用户收起过程组后再次展开 Then 工具机恢复展开末工具行', () => {
  const f = fixture(true)
  const proc = f.addProcess('1', true)
  const tool = f.add('others', '末段工具正文')
  f.mount(); f.flush()
  assert.equal(tool.open, true)
  const clicksAfterExpand = tool.clicks
  f.manualFold(proc)
  f.flush()
  tool.open = false
  tool.hiddenProcess = true
  f.notify(); f.flush()
  assert.equal(tool.clicks, clicksAfterExpand, '收起期间不点击工具行')
  f.manualUnfold(proc)
  f.flush()
  assert.equal(tool.open, true, '重新展开过程组后恢复自动展开工具行')
})

test('Given 插件已展开最新回合过程组 When 宿主再次收起 Then 插件重新展开', () => {
  const f = fixture()
  const proc = f.addProcess('1', false)
  f.add('think', '新回合思考')
  f.mount(); f.flush()
  assert.equal(proc.clicks, 1, '首扫展开过程组')
  // 宿主回合完成时折叠过程组:展开记录已随 open 态清空,应可再次展开
  proc.open = false
  f.notify(); f.flush()
  assert.equal(proc.clicks, 2, '宿主折叠后再次自动展开')
})

test('Given 上一回合过程组已收起 When 新回合流式行出现 Then 仍自动展开新行', () => {
  const f = fixture()
  const proc = f.addProcess('1', true)
  const old = f.add('think', '旧回合思考')
  f.mount(); f.flush()
  f.manualFold(proc)
  f.flush()
  // 宿主隐藏过程组内容:旧行折叠头归为收起并带 hidden 祖先
  old.state = 'ok'
  old.open = false
  old.hiddenProcess = true
  f.notify(); f.flush()
  assert.equal(old.open, false)
  // 新回合进行中:该回合没有过程组按钮,流式思考行已可见
  const next = f.add('think', '新回合思考', false, '2')
  f.flush()
  assert.equal(next.open, true, '旧回合收起不应阻塞新回合自动展开')
  assert.equal(next.clicks, 1)
})

test('Given 全部消息模式上一回合过程组已收起 When 新回合只出现工具行 Then 工具机仍展开新行', () => {
  const f = fixture(true)
  const proc = f.addProcess('1', true)
  const old = f.add('others', '旧回合工具正文')
  f.mount(); f.flush()
  assert.equal(old.open, true)
  f.manualFold(proc)
  f.flush()
  old.state = 'ok'
  old.open = false
  old.hiddenProcess = true
  f.notify(); f.flush()
  // 新回合进行中:没有过程组按钮,只出现工具行
  const next = f.add('others', '新回合工具正文', false, '2')
  f.flush()
  assert.equal(next.open, true, '旧回合收起不应阻塞新回合工具行')
  assert.equal(proc.open, false, '旧回合过程组保持收起')
  assert.equal(old.open, false, '旧回合工具行不被重开')
})

test('Given 全部消息模式用户收起回合过程组 When 新回合思考行出现 Then 旧工具行不重开', () => {
  const f = fixture(true)
  const proc = f.addProcess('1', true)
  const tool = f.add('others', '工具正文')
  f.mount(); f.flush()
  assert.equal(tool.open, true)
  f.manualFold(proc)
  f.flush()
  tool.open = false
  tool.hiddenProcess = true
  f.notify(); f.flush()
  const next = f.add('think', '新回合思考', false, '2')
  f.flush()
  assert.equal(next.open, true)
  assert.equal(tool.open, false, '用户收起的回合工具行不重开')
  assert.equal(proc.open, false)
})

test('Given 过程组点击被宿主吞掉 When settle Then 不登记收起意图', () => {
  const f = fixture()
  const proc = f.addProcess('1', true)
  proc.swallow = true
  f.add('think', '思考')
  f.mount(); f.flush()
  const clicksAfterMount = proc.clicks
  // 点击被吞:捕获阶段记账后宿主未提交,settle 应回滚,不留下 manual
  f.clickProc(proc)
  proc.click()
  f.flush()
  assert.equal(proc.open, true)
  // 宿主之后自动折叠过程组:未被标记 manual,应重新展开
  proc.swallow = false
  proc.open = false
  f.notify(); f.flush()
  assert.equal(proc.open, true, '吞掉的点击不应阻止自动展开')
  assert.ok(proc.clicks > clicksAfterMount + 1)
})

test('Given 全部消息模式旧回合思考行随过程组收起 When 新回合只出现工具行 Then 旧思考行不重开', () => {
  const f = fixture(true)
  const proc = f.addProcess('1', true)
  const oldThink = f.add('think', '旧回合思考')
  const oldTool = f.add('others', '旧回合工具正文')
  f.mount(); f.flush()
  assert.equal(oldThink.open, true)
  f.manualFold(proc)
  f.flush()
  oldThink.state = 'ok'
  oldThink.open = false
  oldThink.hiddenProcess = true
  oldTool.open = false
  oldTool.hiddenProcess = true
  f.notify(); f.flush()
  const next = f.add('others', '新回合工具正文', false, '2')
  f.flush()
  assert.equal(next.open, true, '新回合工具行自动展开')
  assert.equal(oldThink.open, false, '旧回合思考行不重开')
  assert.equal(oldTool.open, false, '旧回合工具行不重开')
})

test('Given 旧回合思考行收起未读 When 最新回合过程组手动收起后新回合出现 Then 旧行不重开', () => {
  const f = fixture()
  const old = f.add('think', '旧回合思考')
  const latest = f.add('think', '最新回合思考', false, '2')
  old.state = 'ok'
  old.open = false
  f.mount(); f.flush()
  const proc2 = f.addProcess('2', true)
  f.manualFold(proc2)
  f.flush()
  latest.state = 'ok'
  latest.open = false
  latest.hiddenProcess = true
  f.notify(); f.flush()
  const next = f.add('think', '新回合思考', false, '3')
  f.flush()
  assert.equal(next.open, true)
  assert.equal(old.open, false, '旧回合行不被回退展开')
  assert.equal(latest.open, false, '手动回合保持收起')
})

test('Given 旧回合工具行收起未读 When 最新回合过程组手动收起后新回合出现 Then 旧工具行不重开', () => {
  const f = fixture(true)
  const oldTool = f.add('others', '旧回合工具正文')
  const latestTool = f.add('others', '最新回合工具正文', false, '2')
  oldTool.state = 'ok'
  oldTool.open = false
  f.mount(); f.flush()
  const proc2 = f.addProcess('2', true)
  f.manualFold(proc2)
  f.flush()
  latestTool.state = 'ok'
  latestTool.open = false
  latestTool.hiddenProcess = true
  f.notify(); f.flush()
  const next = f.add('think', '新回合思考', false, '3')
  f.flush()
  assert.equal(next.open, true)
  assert.equal(oldTool.open, false, '旧工具行不被回退展开')
  assert.equal(latestTool.open, false, '手动回合工具行保持收起')
})

test('Given 最新回合过程组收起且只剩更旧可见行 When 扫描 Then 不展开旧行', () => {
  const f = fixture()
  const old = f.add('think', '旧回合思考')
  f.mount(); f.flush()
  old.open = false
  const proc2 = f.addProcess('2', false)
  f.manualFold(proc2)
  f.flush()
  assert.equal(old.open, false, '更旧的可展开行不越过收起意图')
})

test('Given 进行中回合的过程组按钮收起 When 同期思考行可见 Then 仍展开该行', () => {
  const f = fixture()
  const proc = f.addProcess('1', false)
  proc.swallow = true
  const think = f.add('think', '流式思考')
  f.mount(); f.flush()
  assert.equal(think.open, true, '可见的同期行不受收起按钮影响')
})

test('Given 旧回合插件行被隐藏 When 新回合已出现 Then 不恢复旧回合末行', () => {
  const f = fixture()
  const old = f.add('think', '旧回合思考')
  f.mount(); f.flush()
  assert.equal(old.open, true)
  old.state = 'ok'; old.hiddenProcess = true; old.open = false
  f.addProcess('2', true)
  const next = f.add('think', '新回合思考', false, '2')
  f.notify(); f.flush()
  assert.equal(old.reveals ?? 0, 0, '旧回合 current 不恢复')
  assert.equal(old.open, false)
  assert.equal(next.open, true)
})

test('Given 用户刚收起工具 When 不等防抖立即关闭再开启 Then 已读工具不重开', () => {
  const f = fixture(true)
  const tool = f.add('others', '工具正文')
  f.mount(); f.flush()
  tool.head.click()
  f.toggle(false)
  f.toggle(true)
  assert.equal(tool.open, false)
})

test('Given 关闭期间手动打开工具 When 开启并出现新工具 Then 手动工具不被收回', () => {
  const f = fixture()
  const manual = f.add('others', '手动工具')
  f.mount(); f.flush()
  manual.head.click(); f.flush()
  f.toggle(true)
  f.add('others', '新工具'); f.flush()
  assert.equal(manual.open, true)
})

test('Given 首扫已排队 When 禁用并投递旧观察器与计时回调 Then 无点击且重启仅一套控制器', () => {
  const f = fixture()
  const think = f.add('think', '思考正文')
  const dispose = f.mount()
  const callbacks = [...f.timers.values(), ...f.observers.map(o => o.callback)]
  dispose()
  callbacks.forEach(fn => fn())
  f.flush()
  assert.equal(think.clicks, 0)
  assert.equal(f.observers.filter(o => o.live).length, 0)
  f.mount(); f.flush()
  assert.equal(think.clicks, 1)
  assert.equal(f.observers.filter(o => o.live).length, 2)
})

test('Given 插件展开改变内容高度 When 扫描 Then 不写滚动位置(滚动归宿主跟随)', () => {
  const f = fixture()
  f.scroll.scrollTop = 300
  f.add('think', '思考正文')
  f.mount()
  f.flush()
  f.scroll.scrollHeight += 100
  assert.equal(f.scroll.scrollTop, 300, '插件只点折叠头,不打断宿主原生跟随动画')
  assert.equal(f.frames.size, 0, '不再为回补置底排队帧')
})

test('Given 宿主重置最新思考行的展开态 When 扫描 Then 插件闩锁仍重展开', () => {
  const f = fixture()
  const think = f.add('think', '正文')
  f.mount(); f.flush()
  assert.equal(think.open, true)
  // 模拟宿主 aria 被重置:没有用户 click,也没有隐藏祖先
  think.open = false
  f.notify(); f.flush()
  assert.equal(think.open, true, '宿主重置不是用户已读,不得永久压制')
})

test('Given 流式回合无过程组按钮 When 宿主重置展开态 Then 插件闩锁重展开', () => {
  const f = fixture()
  f.processes.length = 0
  const think = f.add('think', '正文')
  f.mount(); f.flush()
  assert.equal(think.open, true)
  think.open = false
  f.notify(); f.flush()
  assert.equal(think.open, true, '无过程组不等于回合切换,宿主重置须恢复')
})

test('Given 上回合有过程组而当前回合流式无按钮 When 宿主重置展开态 Then 仍重展开', () => {
  const f = fixture()
  const old = f.add('think', '旧回合', false, '1')
  f.mount(); f.flush()
  old.state = 'ok'
  f.notify(); f.flush()
  const current = f.add('think', '流式新回合', false, '2')
  f.flush()
  f.notify(); f.flush()
  assert.equal(current.open, true)
  current.open = false
  f.notify(); f.flush()
  assert.equal(current.open, true, '回合号比最新过程组更大,属于进行中回合,重置须恢复')
})

test('Given 自定义 toolview 无官方 data-disclosure-row When 全部消息模式首扫 Then 仍可展开', () => {
  const f = fixture(true)
  const tool = f.addCustomTool('Shell 工具正文')
  f.mount(); f.flush()
  assert.equal(tool.root.open, true, 'role=button[aria-expanded] 也是可展开行')
  assert.equal(tool.root.clicks, 1)
})

test('Given 内置工具行展开后出现自定义 toolview When 扫描 Then 内置行收起且自定义行展开', () => {
  const f = fixture(true)
  const builtin = f.add('others', '内置工具正文')
  f.mount(); f.flush()
  const custom = f.addCustomTool('Shell 工具正文')
  f.flush()
  assert.equal(builtin.open, false, '工具机至多一条插件展开行')
  assert.equal(custom.root.open, true, '自定义 toolview 纳入工具机目标')
})

test('Given 自定义工具展开后出现嵌套子调用 When 扫描 Then 子调用行展开且外层保持展开', () => {
  const f = fixture(true)
  const outer = f.addCustomTool('外层调用')
  f.mount(); f.flush()
  assert.equal(outer.root.open, true)
  const child = outer.root.nest('嵌套子调用')
  f.notify(); f.flush()
  assert.equal(outer.root.open, true, '收起祖先会卸载子调用并来回切换,祖先须保留展开')
  assert.equal(child.open, true, '嵌套子调用的折叠控件也被识别为目标')
})

test('Given 嵌套子调用保持展开 When 其外出现更新的工具行 Then 旧父行与旧子行收起', () => {
  const f = fixture(true)
  const outer = f.addCustomTool('外层调用')
  f.mount(); f.flush()
  const child = outer.root.nest('嵌套子调用')
  f.notify(); f.flush()
  const next = f.addCustomTool('新的外层调用')
  f.flush()
  assert.deepEqual([outer.root.open, child.open, next.root.open], [false, false, true])
})

test('Given 自定义工具行由插件展开 When 用户点击其折叠控件收起 Then 不再重开', () => {
  const f = fixture(true)
  const tool = f.addCustomTool('Shell 工具正文')
  f.mount(); f.flush()
  assert.equal(tool.root.open, true)
  tool.root.head.click()
  f.flush()
  assert.equal(tool.root.open, false, '用户收起自定义行后插件不再强制展开')
  f.notify(); f.flush()
  assert.equal(tool.root.open, false)
})

// 宿主切到无滚动容器视图(如插件市场详情卡):页面只剩 body 哨兵在场
const detachContainer = f => { f.viewports.length = 0; f.notify() }
const reattachContainer = f => { f.viewports.push(f.scroll); f.notify() }

test('Given 滚动容器从页面消失 When 哨兵回调与容器内变更连续投递 Then 不抛错且无扫描计时残留', () => {
  const f = fixture()
  f.add('think', '思考正文')
  f.mount(); f.flush()
  detachContainer(f)
  assert.doesNotThrow(() => f.notify(), '容器缺失时哨兵回调不得进入扫描')
  assert.doesNotThrow(() => f.flush(), '容器缺失期间不得排队扫描计时')
})

test('Given 滚动容器从页面消失 When 容器重建前再投递哨兵 And 用户切换工具开关 Then 均不抛错', () => {
  const f = fixture()
  f.add('think', '思考正文')
  f.mount(); f.flush()
  detachContainer(f)
  assert.doesNotThrow(() => { f.notify(); f.toggle(true); f.flush() })
})

test('Given 滚动容器缺失 And 旧计时回调迟到 When 投递 Then 不用失效容器扫描', () => {
  const f = fixture()
  const think = f.add('think', '思考正文')
  f.mount()
  const pending = [...f.timers.values()]
  detachContainer(f)
  assert.doesNotThrow(() => pending.forEach(fn => fn()))
  assert.equal(think.clicks, 0, '容器缺失后不得用失效容器决策')
})

test('Given 滚动容器从页面消失再回来 When 哨兵投递 Then 重新挂载并由首扫展开末思考行', () => {
  const f = fixture()
  const think = f.add('think', '首屏思考')
  f.mount(); f.flush()
  assert.equal(think.open, true)
  detachContainer(f)
  f.flush()
  detachContainer(f)
  // 回来后宿主重建滚动节点(新节点、同会话):首扫须在新节点上重新执行
  const rebuilt = { ...f.scroll,
    closest: selector => selector === '[data-conversation-content]' ? f.conversation : null }
  f.viewports.push(rebuilt)
  f.notify(); f.flush()
  assert.equal(f.observers.filter(o => o.live).length, 2, '容器观察器与 body 哨兵各一套')
  assert.equal(f.rows.at(-1).open, true, '重建容器上的首扫展开末思考行')
})

test('Given 滚动容器缺失 And 会话中途切换 When 容器回来 Then 未挂载期间的操作不落到新会话', () => {
  const f = fixture()
  const old = f.add('think', '旧会话思考')
  f.mount(); f.flush()
  assert.equal(old.open, true)
  detachContainer(f)
  f.flush()
  // 缺失期间用户切换会话:任何遗留首扫/扫描计时都不得在新会话容器上复用旧闩锁
  f.switchSession()
  f.viewports.push(f.scroll)
  f.notify(); f.flush()
  assert.equal(f.timers.size, 0, '跨缺失窗口的计时须收敛')
  assert.equal(old.clicks, 1, '旧会话行不再被点击')
})

test('Given 手动工具行与新工具行并存 When 扫描 Then 新行照常自动展开', () => {
  const f = fixture(true)
  const a = f.add('others', '工具A')
  f.mount(); f.flush()
  const b = f.add('others', '工具B')
  f.flush()
  a.head.click(); f.flush()
  assert.equal(a.open, true, '手动展开')
  assert.equal(b.open, false, '插件行让位')
  const c = f.add('others', '工具C')
  f.flush()
  assert.equal(c.open, true, '手动行不得阻断新末行')
  assert.equal(a.open, true, '手动行保持')
})
