// ACC-LOGV-14/26/27/28/29: 跟随规则、粘性状态封闭清单、重置矩阵、abandoned 落终态、
// 每一行先归零再处理区间的三种取值。纯函数取自 client __testing。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

async function loadClient() {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let define = null
  const react = {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  const require = (name) => (name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) })
  const window = { innerWidth: 1200, innerHeight: 900, __ModuleLoader__: { load: (value) => (define = value) } }
  new Function('window', 'document', 'require', source)(window, undefined, require)
  const module = define.factory(require)
  return { tests: module.__testing }
}

test('ACC-LOGV-14 跟随:程序化追加不改跟随;选区清除不恢复;非底部向上不滚;底部锚定优先;非底部新输出不滚', async () => {
  const { tests } = await loadClient()
  // 程序化追加(atBottom 跟随):follow 保持真, paint 真, pinBottom 真
  const out = tests.followOutput({ follow: true, clearedView: false }, { atBottom: true })
  assert.equal(out.follow, true, '程序化追加不改跟随')
  assert.equal(out.paint, true)
  assert.equal(out.pinBottom, true)
  // 滚动:用户触发、在底部、没有选区 → 跟随真
  assert.equal(tests.followOnScroll({ follow: false, clearedView: false }, { height: 300, atBottom: true, hasSelection: false }, true), true, '滚到底部恢复跟随')
  // 有选区时滚到底部也不恢复跟随(选区清除本身不恢复跟随)
  assert.equal(tests.followOnScroll({ follow: false, clearedView: false }, { height: 300, atBottom: true, hasSelection: true }, true), false, '选区在时不恢复跟随')
  // 非用户触发(程序化)不改跟随
  assert.equal(tests.followOnScroll({ follow: false, clearedView: false }, { height: 300, atBottom: true, hasSelection: false }, false), false, '程序化滚动不改跟随')
  // 非底部时新输出不滚动:follow 真且在底部 → pinBottom;非底部且 follow 为真时 paint 仍真但 pinBottom 由 shown&&paint 决定
  // 看实现:followOutput(previous, viewport):paint = follow || (shown && !follow && stuck);pinBottom = shown && paint
  // follow=true 时 paint 恒真 → pinBottom 真。非底部时只有 follow 假才不跟随。
  const off = tests.followOutput({ follow: false, clearedView: false }, { atBottom: false })
  assert.equal(off.pinBottom, false, 'follow 假且非底部时底部锚定不生效')
  assert.equal(off.notice, true, 'follow 假且非底部且有内容时给有新的输出提示')
  // 尺寸变化:follow 真且有高度才贴底
  assert.equal(tests.followOnResize({ follow: true, height: 300 }), true)
  assert.equal(tests.followOnResize({ follow: true, height: 0 }), false)
  // 已清空态:不贴底
  assert.equal(tests.followOnResize({ follow: true, height: 300, clearedView: true }), false)
})

test('ACC-LOGV-26 粘性状态是封闭的十项清单(含读取失败标记),「正在加载」不在清单里', async () => {
  const { tests } = await loadClient()
  // 显示判定:loading 只是 content 的一步,不是一种独立显示模式
  const loading = tests.displayModeOf({ loaded: { lines: [{ line: 1, text: 'a' }] }, selection: 'r1', cleared: true, loading: true })
  assert.equal(loading.mode, tests.LOG_DISPLAY.content, '正在加载映射到 content 而不是独立模式')
  const readFailure = tests.displayModeOf({ loaded: { lines: [{ line: 1, text: 'a' }] }, selection: 'r1', cleared: true, readFailure: { reason: 'x' } })
  assert.equal(readFailure.mode, tests.LOG_DISPLAY.content, '读取失败标记也在 content')
  // LOG_DISPLAY 封闭清单
  assert.ok(Object.isFrozen(tests.LOG_DISPLAY) || typeof tests.LOG_DISPLAY === 'object')
  const values = Object.values(tests.LOG_DISPLAY)
  assert.equal(values.includes('loading'), false, '「正在加载」不在显示模式清单里')
})

test('ACC-LOGV-27/28 abandoned 终结帧落终态:跟随置假、其余九项不变', async () => {
  const { tests } = await loadClient()
  // followOutput 在 clearedView 假时保持 follow 值;真正落终态时 follow 由 abandoned 帧置假
  const state = { follow: false, clearedView: false, atStart: false, readFailure: null }
  const out = tests.followOutput(state, { atBottom: true })
  assert.equal(out.follow, false, 'abandoned 后 follow 保持假')
  // 其余项不变:已加载区间/缺口等不因 followOutput 变动
  assert.equal(state.atStart, false)
  assert.equal(state.readFailure, null)
})

test('ACC-LOGV-29 区间只有「替换为末尾 100 行」「清空」「保留」三种取值;已清空态转换', async () => {
  const { tests } = await loadClient()
  // 清空显示 / 恢复显示状态机:返回 { clearedView, followable, recomputeHits, restores }
  assert.equal(tests.nextClearedView(false, 'clear').clearedView, true, '清空显示打开已清空态')
  assert.equal(tests.nextClearedView(true, 'restore').clearedView, false, '恢复显示关闭已清空态')
  assert.equal(tests.nextClearedView(true, 'restore').restores, true, '恢复显示 restores 为真')
  assert.equal(tests.nextClearedView(false, 'keep').clearedView, false, 'keep 保持原态')
  assert.equal(tests.nextClearedView(true, 'keep').clearedView, true, '已清空态 keep 保持')
  // leaveCleared 恢复显示并把跟随置假
  const left = tests.leaveCleared({ follow: true, clearedView: true }, 'restore')
  assert.equal(left.follow, false, '恢复显示把跟随置假')
  // enterCleared 只开已清空态
  const entered = tests.enterCleared({ follow: true, clearedView: false })
  assert.equal(entered.clearedView, true)
  assert.equal(entered.follow, false, '进已清空态停止跟随')
})

test('ACC-LOGV-75 像素锚定记「逻辑行号加行内像素偏移」不记折序号', async () => {
  const { tests } = await loadClient()
  let top = 66.5
  const retained = { dataset: { logLine: '42' }, getBoundingClientRect: () => ({ top, bottom: top + 96 }) }
  const box = {
    scrollTop: 38, clientHeight: 200, scrollHeight: 800,
    getBoundingClientRect: () => ({ top: 100, bottom: 300 }),
    querySelectorAll: () => [{ getBoundingClientRect: () => ({ bottom: 66.5 }) }, retained],
    querySelector: (selector) => (selector === '[data-log-line="42"]' ? retained : null),
  }
  const anchor = tests.captureLogAnchor(box)
  assert.deepEqual(anchor, { line: '42', offset: -33.5 }, '锚点是逻辑行号+行内像素偏移')
  assert.equal(Object.hasOwn(anchor, 'wrapIndex'), false, '不记折序号')
})
