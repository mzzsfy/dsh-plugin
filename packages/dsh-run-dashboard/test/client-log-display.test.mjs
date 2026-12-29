// 日志区(文档第 7 节「日志区按状态显示」):显示判定、已清空态、复制口径、瞬时提示、跟随规则。
// 全部是纯逻辑,不碰 DOM;加载方式与 client-pure.test.mjs 相同。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)

const line = (no, text, byteStart = 0) => ({ line: no, text, byteStart })

// 一条记录的基础判定输入:选中一条已通过清空点、有内容、没有错误
const baseState = (patch = {}) => ({
  corrupted: false,
  selection: 'run-1',
  selectionKind: 'record',
  clearedView: false,
  cleared: true,
  state: 'running',
  loading: false,
  readFailure: null,
  loaded: true,
  ...patch,
})

test('显示形态:五个名字固定,不再出现「空状态」这个说法', async () => {
  const { tests } = await loadClient()
  assert.deepEqual(Object.values(tests.LOG_DISPLAY), ['未选中', '配置尚无记录', '尚无输出', '已清空', '日志内容'])
  assert.equal(JSON.stringify(tests.LOG_DISPLAY).includes('空状态'), false)
})

test('日志噪音:只隐藏 Node DEP0190 警告与其 trace 提示，正常输出保持原对象', async () => {
  const { tests } = await loadClient()
  assert.equal(typeof tests.visibleLogLinesOf, 'function', '需导出日志可见行过滤')
  const warning = '(node:11648) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities, as the arguments are not escaped, only concatenated.'
  const traceHint = '(Use `node --trace-deprecation ...` to show where the warning was created)'
  const lines = [
    { line: 1, text: warning },
    { line: 2, text: traceHint },
    { line: 3, text: '(node:11648) [DEP0191] DeprecationWarning: 另一种警告' },
    { line: 4, text: 'server started' },
  ]
  const visible = tests.visibleLogLinesOf(lines)
  assert.deepEqual(visible.map((line) => line.text), [lines[2].text, lines[3].text], '只滤掉指定警告及提示')
  assert.equal(visible[0], lines[2], '过滤不改写或复制保留行')
  assert.deepEqual(tests.visibleLogLinesOf([]), [], '空列表仍为空')
})

test('显示判定:五种形态互斥,每种输入只命中一个名字', async () => {
  const { tests } = await loadClient()
  const modes = new Set([
    tests.displayModeOf(baseState({ selection: null })).mode,
    tests.displayModeOf(baseState({ selectionKind: 'config' })).mode,
    tests.displayModeOf(baseState({ cleared: false, loaded: false })).mode,
    tests.displayModeOf(baseState({ cleared: false, state: 'stopped', loaded: false })).mode,
    tests.displayModeOf(baseState({ cleared: false, loaded: false, loading: true })).mode,
    tests.displayModeOf(baseState({ cleared: false, loaded: false, readFailure: 'log/unreadable' })).mode,
    tests.displayModeOf(baseState({ clearedView: true })).mode,
    tests.displayModeOf(baseState({ loaded: { lines: [] }, state: 'stopped' })).mode,
    tests.displayModeOf(baseState({ loaded: { lines: [line(1, 'a')] } })).mode,
  ])
  for (const mode of modes) assert.ok(Object.values(tests.LOG_DISPLAY).includes(mode), `${mode} 不是固定名字`)
  // 五种名字全部出现过一次以上,且没有第六种
  assert.deepEqual([...modes].sort(), [...Object.values(tests.LOG_DISPLAY)].sort())
})

test('显示判定:按固定顺序命中即停,-1 到 7 每一步都能单独命中', async () => {
  const { tests } = await loadClient()
  const at = (patch) => tests.displayModeOf(baseState(patch))

  // -1 全局运行记录损坏:压在最上面,加载标记与读取失败都不画,已清空态不叠加
  assert.deepEqual(at({ corrupted: true, selection: null }), { mode: '日志内容', missing: 'corrupted' })
  assert.deepEqual(at({ corrupted: true, clearedView: true, loading: true, readFailure: 'x' }), { mode: '日志内容', missing: 'corrupted' })
  // 0 未选中:选择为空优先于一切记录状态
  assert.deepEqual(at({ selection: null, selectionKind: 'config', clearedView: true }), { mode: '未选中', missing: 'selection' })
  // 1 配置尚无记录
  assert.deepEqual(at({ selectionKind: 'config', clearedView: true, loading: true }), { mode: '配置尚无记录', missing: 'record' })
  // 2 已清空:排在 cleared 判断之前,所以不会变成「尚无输出」或「0 行」
  assert.deepEqual(at({ clearedView: true, cleared: true, loaded: { lines: [] }, state: 'stopped', loading: true }), { mode: '已清空', missing: null })
  // 3 cleared 为假:显示「尚无输出」,磁盘上有旧文件也不显示
  assert.deepEqual(at({ cleared: false, loaded: { lines: [line(1, '旧')] }, loading: true }), { mode: '尚无输出', missing: 'cleared' })
  // 4 在途读取:只决定画不画加载标记,内容保留
  assert.deepEqual(at({ loading: true, loaded: { lines: [line(1, 'a')] } }), { mode: '日志内容', missing: 'loading' })
  // 5 最近一次读取失败
  assert.deepEqual(at({ readFailure: 'log/unreadable', loaded: { lines: [line(1, 'a')] } }), { mode: '日志内容', missing: 'readFailure' })
  // 6 区间为空:已确认终态「0 行」,其余「尚无输出」
  assert.deepEqual(at({ loaded: { lines: [] }, state: 'stopped' }), { mode: '日志内容', missing: 'zeroLines' })
  assert.deepEqual(at({ loaded: { lines: [] }, state: 'exited' }), { mode: '日志内容', missing: 'zeroLines' })
  assert.deepEqual(at({ loaded: { lines: [] }, state: 'running' }), { mode: '日志内容', missing: 'noOutput' })
  assert.deepEqual(at({ loaded: { lines: [] }, state: 'stop-unconfirmed-cleanup' }), { mode: '日志内容', missing: 'noOutput' })
  // 7 内容
  assert.deepEqual(at({ loaded: { lines: [line(1, 'a')] } }), { mode: '日志内容', missing: null })
})

test('显示判定:损坏档不算加载中、不算读取失败,也不叠加已清空态', async () => {
  const { tests } = await loadClient()
  const corrupted = tests.displayModeOf(baseState({ corrupted: true, loading: true, readFailure: 'log/unreadable', clearedView: true }))
  assert.equal(corrupted.missing, 'corrupted')
  // 搜不到第五种名字:加载中与读取失败都是「日志内容」的附属形态
  assert.equal(corrupted.mode, '日志内容')
  assert.equal(tests.loadingOf([{ kind: 'read', inFlight: true }]), true)
  assert.equal(tests.loadingOf([{ kind: 'backfill', inFlight: true }, { kind: 'repull', inFlight: true }]), false, '补读与重拉不算加载中')
})

test('日志动作与搜索条:只在「日志内容」与「已清空」两种形态下可用', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.logActionsVisibleOf('日志内容'), true)
  assert.equal(tests.logActionsVisibleOf('已清空'), true)
  for (const mode of ['未选中', '配置尚无记录', '尚无输出']) {
    assert.equal(tests.logActionsVisibleOf(mode), false, `${mode} 不该提供日志动作`)
  }
  // 已加载区间为空与读取失败同样属于「日志内容」,日志动作照常
  const empty = tests.displayModeOf(baseState({ loaded: { lines: [] }, state: 'stopped' }))
  assert.equal(tests.logActionsVisibleOf(empty.mode), true)
  const failed = tests.displayModeOf(baseState({ readFailure: 'log/unreadable' }))
  assert.equal(tests.logActionsVisibleOf(failed.mode), true)
})

test('清空/恢复动作:同一菜单项的两种文案,不可清空时置灰', async () => {
  const { tests } = await loadClient()
  assert.deepEqual(tests.clearDisplayOf('日志内容', false), { label: '清空显示', disabled: false })
  assert.deepEqual(tests.clearDisplayOf('已清空', true), { label: '恢复显示', disabled: false })
  // cleared 为假的记录没有可用的清空显示动作:它是「尚无输出」形态,日志动作本来就不提供
  assert.deepEqual(tests.clearDisplayOf('尚无输出', false), { label: '清空显示', disabled: true })
  assert.deepEqual(tests.clearDisplayOf('未选中', false), { label: '清空显示', disabled: true })
  assert.deepEqual(tests.clearDisplayOf('配置尚无记录', false), { label: '清空显示', disabled: true })
})

test('已清空态:清空与恢复往返,清空入口只在日志内容且未清空时打开', async () => {
  const { tests } = await loadClient()
  // 进入:停止跟随 + 命中清零而关键词保留
  const cleared = tests.enterCleared({ clearedView: false, follow: true, keyword: 'error', currentHit: 7 })
  assert.equal(cleared.clearedView, true)
  assert.equal(cleared.follow, false, '清空进入时停止跟随')
  assert.equal(cleared.currentHit, 0, '命中清零')
  assert.equal(cleared.keyword, 'error', '关键词保留')

  const restore = tests.nextClearedView(true, 'restore')
  assert.equal(restore.clearedView, false)
  assert.equal(restore.followable, false, '恢复显示后跟随置假')
  assert.equal(restore.recomputeHits, true, '恢复时重算命中')
  assert.equal(restore.restores, true)

  const shown = tests.nextClearedView(false, 'show')
  assert.equal(shown.clearedView, false, '已清空为假时清空入口打不开')

  const left = tests.leaveCleared({ clearedView: true, follow: false, keyword: 'k', currentHit: 3 }, 'restore')
  assert.equal(left.clearedView, false)
  assert.equal(left.currentHit, 0)
  assert.equal(left.viewBottom, true, '恢复显示后贴到新底部')
  assert.equal(left.keyword, 'k', '关键词是粘性项,恢复不动它')
})

test('已清空态:解除方式三种,代次切换与区间替换都回到正常显示', async () => {
  const { tests } = await loadClient()
  for (const action of ['restore', 'reset']) {
    const next = tests.nextClearedView(true, action)
    assert.equal(next.clearedView, false, `${action} 应当解除已清空态`)
    assert.equal(next.recomputeHits, true)
  }
  // 记录落终态、代次未变的断线恢复都不替换区间,不解除;未知动作一律不解除
  assert.equal(tests.nextClearedView(true, 'keep').clearedView, true)
  assert.equal(tests.nextClearedView(true, 'keep').recomputeHits, false, '不解除也不重算')
  // 已确认终态落定:界面仍是「已清空」的样子(判定第 2 步先命中)
  assert.equal(tests.displayModeOf(baseState({ clearedView: true, state: 'stopped', loaded: { lines: [] } })).mode, '已清空')
})

test('瞬时提示:同时最多一条,后到的替换先到的', async () => {
  const { tests } = await loadClient()
  const first = tests.pushTransient(null, 'cleared', tests.transientText.cleared())
  // 标点按文档用全角
  assert.equal(first.text, '日志已清空')
  const second = tests.pushTransient(first, 'ended', tests.transientText.ended())
  assert.deepEqual(second, { id: 'ended', text: '日志流已结束' })
  const third = tests.pushTransient(second, 'residue', tests.transientText.residue('inst-42'))
  assert.deepEqual(third, { id: 'residue', text: '目标内可能有残留进程，标识 inst-42' })
  assert.equal(tests.transientText.replaced(), '日志文件已被外部替换')
  // 四条文案各自固定
  assert.equal(tests.TRANSIENT_MS, 5 * 1000)
})

test('瞬时提示:页面在后台待过 5 秒的那条不再补显示', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.pendingTransientOf([], 1000, 0), null)
  const queued = [tests.pushTransient(null, 'ended', 'x')]
  assert.equal(tests.pendingTransientOf(queued, 1000, 900).text, 'x', '未满 5 秒照常显示')
  assert.equal(tests.pendingTransientOf(queued, 6000, 900), null, '按真实时间已过 5 秒')
})

test('跟随与新输出:三种情形互斥,已清空态不提示', async () => {
  const { tests } = await loadClient()
  // 一:跟随为真,追加后贴底,不提示
  assert.deepEqual(tests.followOutput({ follow: true, clearedView: false }, { atBottom: false }), {
    follow: true,
    paint: true,
    pinBottom: true,
    notice: false,
  })
  // 二:跟随为假且不在底部,不滚动并提示
  assert.deepEqual(tests.followOutput({ follow: false, clearedView: false }, { atBottom: false }), {
    follow: false,
    paint: false,
    pinBottom: false,
    notice: true,
  })
  // 三:跟随为假而恰在底部,保持在底部,不提示
  assert.deepEqual(tests.followOutput({ follow: false, clearedView: false }, { atBottom: true }), {
    follow: false,
    paint: true,
    pinBottom: true,
    notice: false,
  })
  // 已清空态:不显示内容,谈不上跟不跟随,也不提示
  for (const follow of [true, false]) {
    const plan = tests.followOutput({ follow, clearedView: true }, { atBottom: false })
    assert.equal(plan.notice, false)
    assert.equal(plan.follow, follow, '已清空态不改变跟随状态')
  }
  // 跟随为假而恰在底部仍是「跟随为假」:新输出贴底但跟随不恢复
  assert.equal(tests.followOutput({ follow: false, clearedView: false }, { atBottom: true }).follow, false)
})

test('跟随:只有浏览器标记为用户触发的滚动才改,容器高度为 0 时不动', async () => {
  const { tests } = await loadClient()
  const atBottom = { height: 600, atBottom: true, hasSelection: false }
  const scrolledUp = { height: 600, atBottom: false, hasSelection: false }
  assert.equal(tests.followOnScroll({ follow: true }, scrolledUp, true), false, '用户上滚离开底部即退出')
  assert.equal(tests.followOnScroll({ follow: false }, atBottom, true), true, '用户滚到底恢复')
  assert.equal(tests.followOnScroll({ follow: false }, atBottom, false), false, '程序化追加不改跟随状态')
  assert.equal(tests.followOnScroll({ follow: true }, scrolledUp, false), true, '面板尺寸变化导致的滚动不算用户触发')
  assert.equal(tests.followOnScroll({ follow: false }, { ...atBottom, hasSelection: true }, true), false, '有非空选区不恢复')
  assert.equal(tests.followOnScroll({ follow: true }, { height: 0, atBottom: false, hasSelection: false }, true), true, '容器高度 0 不改变跟随')
  assert.equal(tests.followOnScroll({ follow: false }, { height: 0, atBottom: true, hasSelection: false }, true), false, '容器高度 0 不改变跟随')
  // 已清空态下无论怎么滚都不恢复跟随
  assert.equal(tests.followOnScroll({ follow: false, clearedView: true }, atBottom, true), false)
  assert.equal(tests.followOnScroll({ follow: true, clearedView: true }, scrolledUp, true), true)
})

test('跟随:尺寸变化那一刻跟随为真时程序化贴底一次', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.followOnResize({ follow: true, height: 300 }), true, '视口变矮而跟随为真:变化那一刻贴底')
  assert.equal(tests.followOnResize({ follow: true, height: 0 }), false, '容器高度为 0 时不贴底')
  assert.equal(tests.followOnResize({ follow: false, height: 300 }), false, '跟随为假时不抢视口')
  assert.equal(tests.followOnResize({ follow: true, height: 300, clearedView: true }), false, '已清空态不贴底')
})

test('已到开头:只在为真时出现,与缺口分隔条可同时出现', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.startNoticeOf({ atStart: true, lossy: true }), true)
  assert.equal(tests.startNoticeOf({ atStart: true, lossy: false }), true)
  assert.equal(tests.startNoticeOf({ atStart: false, lossy: true }), false)
  // 「已到开头」只由读取结果写入:向后跟随的页不会把它置真
  assert.equal(tests.atStartOf({ atStart: true }), true)
  assert.equal(tests.atStartOf({ atEnd: true, lossy: false }), false)
})

test('帧:先比代次,旧代丢弃、新代换代、相等才进第二层', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.seqOrderOf(3, 2), 'switch')
  assert.equal(tests.seqOrderOf(1, 2), 'stale')
  assert.equal(tests.seqOrderOf(2, 2), 'same')
  assert.equal(tests.seqOrderOf(undefined, 2), 'ignore')
  assert.equal(tests.seqOrderOf(2, null), 'ignore', '代次为空时帧不写入显示代次')
  // 三种帧的 kind 由面板侧约定,恢复帧是状态帧的一种
  assert.equal(tests.frameSourceOf({ kind: 'state', runId: 'r', runSeq: 1 }), 'state')
  assert.equal(tests.frameSourceOf({ kind: 'output', runId: 'r', runSeq: 1, startByte: 0, endByte: 3, text: 'a\nb' }), 'output')
  assert.equal(tests.frameSourceOf({ kind: 'end', runId: 'r', runSeq: 1, reason: 'ended' }), 'end')
  assert.equal(tests.frameSourceOf({ kind: 'other' }), null)
})

test('ACC-AGENT-24 换行边界的缺口提示显示本次丢失量', async () => {
  const { tests } = await loadClient()
  const holes = tests.registerHole([], { holeStartByte: 10, holeEndByte: 17, droppedBytes: 85, droppedBytesNow: 7 })
  const bars = tests.holeBarsOf(holes, [{ line: 1, byteStart: 0, text: '123456789' }])
  assert.equal(bars[0].afterLine, 1)
  assert.equal(bars[0].text, '7 字节的输出因写入失败被丢弃')
})

test('ACC-LOGV-49/63/75 首可见折行按逻辑行号与行内像素偏移恢复', async () => {
  const { tests } = await loadClient()
  let top = 66.5
  const retained = { dataset: { logLine: '42' }, getBoundingClientRect: () => ({ top, bottom: top + 96 }) }
  const box = { scrollTop: 38, clientHeight: 200, scrollHeight: 800,
    getBoundingClientRect: () => ({ top: 100, bottom: 300 }),
    querySelectorAll: () => [{ getBoundingClientRect: () => ({ bottom: 66.5 }) }, retained],
    querySelector: selector => selector === '[data-log-line="42"]' ? retained : null }
  const anchor = tests.captureLogAnchor(box)
  assert.deepEqual(anchor, { line: '42', offset: -33.5 })
  top += 117.25
  tests.restoreLogAnchor(box, anchor)
  assert.equal(box.scrollTop, 155.25)
  assert.deepEqual({ line: anchor.line, offset: anchor.offset }, { line: '42', offset: -33.5 }, '保留同一行与行内偏移，不依赖折行序号')
  box.scrollTop = 600
  const bottom = tests.captureLogAnchor(box)
  box.scrollHeight += 160
  tests.restoreLogAnchor(box, bottom)
  assert.equal(box.scrollTop, 960)
})

test('帧:空洞登记的规则封闭', async () => {
  const { tests } = await loadClient()
  const recovery = { kind: 'state', runId: 'r', runSeq: 1, holeStartByte: 10, holeEndByte: 20, droppedBytesNow: 10 }
  const registered = tests.registerHole([], recovery)
  assert.deepEqual(registered, [{ startByte: 10, endByte: 20, droppedBytesNow: 10 }])
  assert.deepEqual(tests.holeBarsOf(registered, []), [])
  // droppedBytesNow 为 0 不登记
  assert.deepEqual(tests.registerHole([], { ...recovery, droppedBytesNow: 0 }), [])
  // 右端点相同的合并成一条
  assert.deepEqual(tests.registerHole(registered, { ...recovery, holeStartByte: 12 }), [{ startByte: 12, endByte: 20, droppedBytesNow: 10 }])
  // 最多留最近 10 条
  let holes = []
  for (let i = 1; i <= 12; i += 1) holes = tests.registerHole(holes, { holeStartByte: i * 10, holeEndByte: i * 10 + 5, droppedBytesNow: 5 })
  assert.equal(holes.length, 10)
  assert.equal(holes[9].endByte, 125)
  // 命中一次就消耗掉那条登记
  const hit = tests.matchHole([{ startByte: 0, endByte: 20 }, { startByte: 20, endByte: 40 }], 20)
  assert.equal(hit.hit, true)
  assert.deepEqual(hit.holes, [{ startByte: 20, endByte: 40 }], '被命中的那条消耗掉,别的登记留下')
  assert.equal(tests.matchHole(hit.holes, 20).hit, false, '同一条登记不会被命中两次')
})

test('P2-01 重叠帧按 UTF-8 字节截取，切点落在字符中间时退至码点起点', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.codeUnitSafeCut('中文日志', 6), '日志')
  assert.equal(tests.codeUnitSafeCut('中文日志', 0), '中文日志')
  assert.equal(tests.codeUnitSafeCut('中文日志', 12), '')
  assert.equal(tests.codeUnitSafeCut('中\u{1F680}文', 7), '文')
  assert.equal(tests.codeUnitSafeCut('中\u{1F680}文', 5), '\u{1F680}文')
})

test('帧:输出文本按行并入区间,末尾不足一行的片段留在最后一行', async () => {
  const { tests } = await loadClient()
  let lines = tests.appendLogText([], 'one\ntwo')
  assert.deepEqual(lines.map((item) => item.text), ['one', 'two'])
  // 末尾那一行还没写完:后续帧接在它后面,不另起一行
  lines = tests.appendLogText(lines, ' continued')
  assert.deepEqual(lines.map((item) => item.text), ['one', 'two continued'])
  // 写完这一行并再开一行,新行从下一行号起
  lines = tests.appendLogText(lines, '\nthree\n')
  assert.deepEqual(lines.map((item) => item.text), ['one', 'two continued', 'three'])
  assert.deepEqual(lines.map((item) => item.line), [1, 2, 3])
  // 空串不成行,也不会凭空多出一行
  assert.deepEqual(tests.appendLogText(lines, '').map((item) => item.text), ['one', 'two continued', 'three'])
  // 末行已换行收尾后再续接:另起下一行,不把新输出粘到旧行上
  const afterEnded = tests.appendLogText([{ line: 1, text: 'hello from rd', byteStart: 0, ended: true }], 'second\n', 14)
  assert.deepEqual(afterEnded.map((item) => item.text), ['hello from rd', 'second'])
  assert.deepEqual(afterEnded.map((item) => item.line), [1, 2])
  assert.equal(afterEnded[1].byteStart, 14)
  // 前一行已结束，新增空行不展示，但要保留原始行号和字节偏移。
  const leadNewline = tests.appendLogText([{ line: 1, text: 'a', byteStart: 0, ended: true }], '\nb\n', 2)
  assert.deepEqual(tests.visibleLogLinesOf(leadNewline).map(item => [item.line, item.text, item.byteStart]), [[1, 'a', 0], [3, 'b', 3]])
})

// 与 client-pure.test.mjs 同构的装载:桩 window/document/require,拿 __testing
async function loadClient() {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let define = null
  const react = {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  const require = (name) =>
    name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) }
  const window = {
    innerWidth: 1200,
    innerHeight: 900,
    __ModuleLoader__: { load: (value) => (define = value) },
  }
  const run = new Function('window', 'document', 'require', source)
  run(window, undefined, require)
  assert.ok(define !== null, '模块必须自注册')
  const module = define.factory(require)
  return { tests: module.__testing }
}
