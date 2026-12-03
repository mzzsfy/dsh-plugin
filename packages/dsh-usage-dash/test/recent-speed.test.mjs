// 最近输出速度的官方胶囊与弹窗增强测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

const { rewriteSpeedText, observeSpeedCapsule, observeStatDialog, keepSpeedRowLast } = core

test('Given 官方速度读数 When 改写 Then 只替换 tok/s 数值并保留轮步前缀', () => {
  assert.equal(rewriteSpeedText('3 轮 3 步 · 0.2 tok/s', '267 tok/s'), '3 轮 3 步 · 267 tok/s')
  assert.equal(rewriteSpeedText('1 轮 1 步 · 1000 tok/s', '250 tok/s'), '1 轮 1 步 · 250 tok/s')
})

test('Given 宿主切换到法俄语单位 When 改写 Then 仍能替换读数片段', () => {
  assert.equal(rewriteSpeedText('12.3 jetons/s', '267 tok/s'), '267 tok/s')
  assert.equal(rewriteSpeedText('12.3 ток/с', '267 tok/s'), '267 tok/s')
  assert.equal(rewriteSpeedText('3 轮 3 步 · 42 ток/с', '267 tok/s'), '3 轮 3 步 · 267 tok/s')
})

test('Given 文本没有速度读数或值为空 When 改写 Then 原样返回', () => {
  assert.equal(rewriteSpeedText('3 轮 3 步', '267 tok/s'), '3 轮 3 步')
  assert.equal(rewriteSpeedText('3 轮 3 步 · 0.2 tok/s', null), '3 轮 3 步 · 0.2 tok/s')
  assert.equal(rewriteSpeedText(null, '267 tok/s'), null)
})

test('Given 改写文本或目标带最近前缀 When 再次改写 Then 不重复叠加前缀', () => {
  assert.equal(rewriteSpeedText('最近267 tok/s', '最近267 tok/s'), '最近267 tok/s')
  assert.equal(rewriteSpeedText('3 轮 3 步·最近267 tok/s', '最近267 tok/s'), '3 轮 3 步·最近267 tok/s')
  // 数值前缀不能被误判为已应用:1250 仍需替换成 250
  assert.equal(rewriteSpeedText('1250 tok/s', '250 tok/s'), '250 tok/s')
})

test('Given 官方用时胶囊 When 接管读数 Then 文本与 aria-label 同步替换', () => {
  const fixture = capsuleFixture('3 轮 3 步 · 0.2 tok/s', '0.2 tok/s')
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, observerStub(), '267 tok/s')
  assert.equal(fixture.speedTextNode.nodeValue, '267 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 267 tok/s')
  stop()
})

test('Given 官方胶囊只有轮步读数 When 接管零样本速度 Then 扩展可见读数和 aria-label 并能还原', () => {
  const fixture = capsuleFixture('3 轮 3 步', null)
  const Stub = observerStub()
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, Stub, '最近速度 —')
  Stub.notify()
  assert.equal(fixture.prefixTextNode.nodeValue, '3 轮 3 步 · 最近速度 —')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 最近速度 —')
  stop()
  assert.equal(fixture.prefixTextNode.nodeValue, '3 轮 3 步')
  assert.equal(fixture.button._aria, '3 轮 3 步')
})

test('Given 只有轮步的官方胶囊 When 原生速度出现 Then 移除轮步旁旧占位且仍可还原', () => {
  const fixture = capsuleFixture('3 轮 3 步', null)
  const Stub = observerStub()
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, Stub, '最近速度 —')
  fixture.label.childNodes.push(fixture.separatorNode, fixture.speedTextNode)
  fixture.speedTextNode.nodeValue = '1250 tok/s'
  fixture.button._aria = '3 轮 3 步 · 1250 tok/s'
  Stub.last.callback([{ type: 'attributes', attributeName: 'aria-label', target: fixture.button }])
  assert.equal(fixture.prefixTextNode.nodeValue, '3 轮 3 步')
  assert.equal(fixture.speedTextNode.nodeValue, '最近速度 —')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 最近速度 —')
  stop()
  assert.equal(fixture.speedTextNode.nodeValue, '1250 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 1250 tok/s')
})

test('Given 观察器重复回调 When 读数已带最近前缀 Then 文本不继续叠加', () => {
  const fixture = capsuleFixture('3 轮 3 步·0.2 tok/s', '0.2 tok/s')
  const Stub = observerStub()
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, Stub, '最近267 tok/s')
  Stub.notify()
  Stub.notify()
  assert.equal(fixture.speedTextNode.nodeValue, '最近267 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步·最近267 tok/s')
  stop()
})

test('Given 替换读数带最近前缀 When 接管胶囊 Then 可见文本与 aria-label 都保留前缀', () => {
  const fixture = capsuleFixture('3 轮 3 步·0.2 tok/s', '0.2 tok/s')
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, observerStub(), '最近267 tok/s')
  assert.equal(fixture.speedTextNode.nodeValue, '最近267 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步·最近267 tok/s')
  stop()
})

test('Given 未开启替换 When 观察 Then 官方读数保持不变', () => {
  const fixture = capsuleFixture('3 轮 3 步 · 0.2 tok/s', '0.2 tok/s')
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, observerStub(), null)
  assert.equal(fixture.speedTextNode.nodeValue, '0.2 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 0.2 tok/s')
  stop()
})

test('Given 已接管读数 When 停止观察 Then 还原官方文本', () => {
  const fixture = capsuleFixture('3 轮 3 步 · 0.2 tok/s', '0.2 tok/s')
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, observerStub(), '267 tok/s')
  stop()
  assert.equal(fixture.speedTextNode.nodeValue, '0.2 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 0.2 tok/s')
})

test('Given 官方重渲染覆盖了读数 When 停止观察 Then 不还原已被官方接管的文本', () => {
  const fixture = capsuleFixture('3 轮 3 步 · 0.2 tok/s', '0.2 tok/s')
  const stop = observeSpeedCapsule(fixture.anchor, fixture.document, observerStub(), '267 tok/s')
  fixture.speedTextNode.nodeValue = '0.5 tok/s'
  fixture.button._aria = '3 轮 3 步 · 0.5 tok/s'
  stop()
  assert.equal(fixture.speedTextNode.nodeValue, '0.5 tok/s')
  assert.equal(fixture.button._aria, '3 轮 3 步 · 0.5 tok/s')
})

// dock 最小 DOM 桩:锚点 -> dock -> activity 胶囊 -> button -> label(前缀文本/分隔/速度文本)
function capsuleFixture(ariaLabel, labelText) {
  const prefixTextNode = { nodeType: 3, nodeValue: '3 轮 3 步' }
  const separatorNode = { nodeType: 3, nodeValue: '·' }
  const speedTextNode = { nodeType: 3, nodeValue: labelText }
  const label = { nodeType: 1, childNodes: labelText === null ? [prefixTextNode] : [prefixTextNode, separatorNode, speedTextNode] }
  const button = {
    _aria: ariaLabel,
    getAttribute: (name) => (name === 'aria-label' ? button._aria : null),
    setAttribute: (name, value) => { if (name === 'aria-label') button._aria = value },
    childNodes: [label],
  }
  const pill = { querySelector: (selector) => (selector === 'button' ? button : null), childNodes: [button] }
  const dock = { querySelector: (selector) => (selector === '[data-composer-stat="activity"]' ? pill : null) }
  const anchor = { closest: (selector) => (selector === '[data-slot="conversation.composer.dock"]' ? dock : null) }
  return { anchor, document: { body: {}, contains: () => true }, button, label, speedTextNode, prefixTextNode, separatorNode }
}

function observerStub() {
  class Observer {
    static last = null
    static instances = []
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      Observer.instances.push(this)
      Observer.last = this
    }
    observe() {}
    takeRecords() { return [] }
    disconnect() { this.disconnected = true }
  }
  Observer.notify = () => Observer.instances.at(-1)?.callback([])
  return Observer
}

test('Given 胶囊展开与关闭 When 观察 Then 只在弹窗唯一且展开时交付目标', () => {
  const fx = statDialogFixture()
  const seen = []
  const Stub = observerStub()
  const stop = observeStatDialog(fx.anchor, fx.document, Stub, (target) => seen.push(target), 'activity', '[data-session-stats-details]')
  assert.deepEqual(seen, [fx.dialog])
  fx.close()
  Stub.notify()
  assert.deepEqual(seen, [fx.dialog, null])
  fx.open()
  Stub.notify()
  assert.deepEqual(seen, [fx.dialog, null, fx.dialog])
  fx.duplicate()
  Stub.notify()
  assert.deepEqual(seen, [fx.dialog, null, fx.dialog, null])
  fx.close()
  stop()
  assert.equal(Stub.last?.disconnected, true)
})

test('Given 官方在读数行之后追加了新行 When 归位 Then 读数行搬回明细末尾', () => {
  const list = speedListFixture()
  const dt = list.append('dt', true)
  const dd = list.append('dd', true)
  const officialDt = list.append('dt', false)
  const officialDd = list.append('dd', false)
  assert.equal(keepSpeedRowLast(list.root), true)
  assert.deepEqual(list.order(), [officialDt, officialDd, dt, dd])
  assert.equal(keepSpeedRowLast(list.root), false)
  assert.equal(keepSpeedRowLast(null), false)
})

// 用时弹窗桩:胶囊展开状态与弹窗数量可切换,notify 由测试手动驱动观察器回调
function statDialogFixture() {
  const dialog = { id: 'dialog-1' }
  const state = { expanded: true, dialogs: [dialog] }
  const button = { getAttribute: (name) => (name === 'aria-expanded' ? String(state.expanded) : null) }
  const pill = { querySelector: (selector) => (selector === 'button' ? button : null) }
  const dock = { querySelector: (selector) => (selector === '[data-composer-stat="activity"]' ? pill : null) }
  const anchor = { closest: (selector) => (selector === '[data-slot="conversation.composer.dock"]' ? dock : null) }
  const document = { body: {}, querySelectorAll: () => state.dialogs, contains: () => true }
  return {
    anchor,
    document,
    dialog,
    open: () => { state.expanded = true; state.dialogs = [dialog] },
    close: () => { state.expanded = false; state.dialogs = [] },
    duplicate: () => { state.expanded = true; state.dialogs = [dialog, { id: 'dialog-2' }] },
  }
}

// 明细桩:按 dt/dd 顺序维护子节点,支持最后节点判定与 append 归位
function speedListFixture() {
  const children = []
  const root = {
    children,
    get lastElementChild() { return children[children.length - 1] ?? null },
    querySelector(selector) {
      const tag = selector.startsWith('dt') ? 'dt' : 'dd'
      return children.find((node) => node.tag === tag && node.marked) ?? null
    },
    append(...nodes) {
      for (const node of nodes) {
        const from = children.indexOf(node)
        if (from >= 0) children.splice(from, 1)
        children.push(node)
      }
    },
  }
  const append = (tag, marked) => {
    const node = { tag, marked, get nextElementSibling() { const index = children.indexOf(node); return children[index + 1] ?? null } }
    children.push(node)
    return node
  }
  return { root, append, order: () => [...children] }
}
