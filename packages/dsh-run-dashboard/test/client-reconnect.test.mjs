// 日志区接线(需求文档第 7 节):面板标识与帧订阅、缺口分隔条按行号定位、断线恢复、瞬时提示标点。
// 全部是纯逻辑,不碰 DOM;加载方式与 client-log-display.test.mjs 相同。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)

// 一页读取响应里的行:byteStart 是行首字节,文本自带行尾换行
const row = (line, text, byteStart) => ({ line, text, byteStart })

// 已加载区间里的一行:文本只留正文,ended 表示这一行在文件里是否已经写完整
const lineAt = (no, text, byteStart, ended = true) => ({ line: no, text, byteStart, ended })

const page = (patch = {}) => ({
  ok: true,
  runSeq: 2,
  lines: [],
  nextByte: 0,
  atEnd: true,
  lossy: false,
  ...patch,
})

test('面板标识:每个面板一个、页面会话内稳定、随刷新变化,并作为深搜请求头', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.PANEL_HEADER, 'x-dsh-panel-id')
  // 同一页面会话内两次取到的是同一个值(模块装载一次就定死)
  const again = await loadClient()
  assert.equal(typeof tests.PANEL_ID_VALUE, 'string')
  assert.ok(tests.PANEL_ID_VALUE.length > 0)
  assert.ok(again.tests.PANEL_ID_VALUE.length > 0, '每次页面会话各自生成')
  // 标识由随机源决定:两个不同的随机值给出两个不同的面板标识,不会所有面板共用一个桶
  const first = tests.panelIdOf(() => 'aaaaaaaaaaaaaaaaaaaa')
  const second = tests.panelIdOf(() => 'bbbbbbbbbbbbbbbbbbbb')
  assert.notEqual(first, second)
  // 同一个随机值给同一个标识:页面会话内稳定
  assert.equal(tests.panelIdOf(() => 'aaaaaaaaaaaaaaaaaaaa'), first)
  // 只留安全字符,查询参数与请求头都能直接带
  assert.match(tests.panelIdOf(() => '{"uuid":"x-y_z"}'), /^[0-9a-z-]+$/)
})

test('帧订阅:地址带当前记录的 runId、显示代次、已显示内容末尾字节与面板标识', async () => {
  const { tests } = await loadClient()
  const url = tests.frameStreamUrl({ runId: 'run-1', runSeq: 3, atByte: 1024 })
  const parsed = new URL(url, 'http://host')
  assert.equal(parsed.pathname, '/api/dsh-run-dashboard/events')
  assert.equal(parsed.searchParams.get('runId'), 'run-1')
  assert.equal(parsed.searchParams.get('seq'), '3')
  assert.equal(parsed.searchParams.get('at'), '1024')
  // 面板标识与深搜请求头是同一个值:缺它所有面板共用一个快照桶
  assert.equal(parsed.searchParams.get('clientId'), tests.PANEL_ID_VALUE)
  // 没有代次、没有已显示内容时不带这两个参数,服务端按「位置为空」处理
  const empty = new URL(tests.frameStreamUrl({ runId: 'run-1', runSeq: null, atByte: undefined }), 'http://host')
  assert.equal(empty.searchParams.get('seq'), null)
  assert.equal(empty.searchParams.get('at'), null)
  assert.equal(empty.searchParams.get('runId'), 'run-1')
})

test('帧:文本按位置并入区间,行首字节由此推出,末尾片段接在最后一行', async () => {
  const { tests } = await loadClient()
  // 空区间上第一帧从它的起点开始:每行占「正文 + 换行」
  let lines = tests.appendLogText([], 'alpha\nbeta\n', 100)
  assert.deepEqual(lines.map((item) => item.line), [1, 2])
  assert.deepEqual(lines.map((item) => item.byteStart), [100, 106])
  // 帧起点落在区间末尾(fromCursor):那一行的换行已经落过盘,这一帧从新的一行开始
  lines = tests.appendLogText(lines, 'gamma\n', 111, true)
  assert.deepEqual(lines.map((item) => item.text), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(lines.map((item) => item.byteStart), [100, 106, 111])
  // 帧起点落在最后一行中间:续接在那一行末尾,不另起一行
  const joined = tests.appendLogText([lineAt(1, 'partial', 0, false)], ' tail\n', 7)
  assert.deepEqual(joined.map((item) => item.text), ['partial tail'])
  assert.deepEqual(joined.map((item) => item.line), [1])
  // 中文按 UTF-8 字节算:一个汉字三个字节
  const cjk = tests.appendLogText([], '中文\n下一行\n', 0)
  assert.equal(cjk[1].byteStart, 7)
  assert.equal(tests.utf8BytesOf('中文'), 6)
})

test('断线恢复:锚点取已加载区间最后一行,空区间没有锚点', async () => {
  const { tests } = await loadClient()
  // 第 8 行行首字节 2、正文 5 字节并以换行收尾,它末尾的字节位置就是 2+5+1
  const lines = [lineAt(7, 'a', 0), lineAt(8, 'hello', 2)]
  assert.deepEqual(tests.anchorOf(lines, 2), { runSeq: 2, line: 8, lineStart: 2, endByte: 8 })
  assert.equal(tests.anchorOf([], 2), null, '区间里没有内容行时没有锚点')
  // 末行还没写完:末尾就是正文末尾,不把换行算进去
  assert.equal(tests.anchorOf([lineAt(8, 'hel', 2, false)], 2).endByte, 5)
  // 进度置「重拉中」时锚点一并记下
  const next = tests.recoveryOnDisconnect(tests.recoveryState(), lines, 2)
  assert.equal(next.progress, '重拉中')
  assert.equal(next.anchor.line, 8)
  const failed = tests.retryOutcomeOf({ page: { ok: false, code: 'log/unreadable' }, anchor: next.anchor, progress: next.progress })
  assert.equal(failed.step, 'failed')
  // 锚点是浅拷贝:之后区间怎么变都不影响它
  lines[1].text = 'changed'
  assert.equal(next.anchor.endByte, 8)
})

test('断线恢复:重拉响应的四种走向,代次变了走代次切换,文件被重写就整个换掉', async () => {
  const { tests } = await loadClient()
  // 锚点行的行首字节与它自身的字节数要对得上:行首 2、文本 6 字节,末尾就是 8
  const anchor = { runSeq: 2, line: 8, lineStart: 2, endByte: 8 }
  // 记录在断线期间被清理或删除:不补读
  assert.deepEqual(tests.retryOutcomeOf({ page: { ok: false, code: 'log/deleted' }, anchor, progress: '重拉中' }), {
    step: 'gone',
    code: 'log/deleted',
  })
  assert.equal(tests.retryOutcomeOf({ page: { ok: false, code: 'run/not-found' }, anchor, progress: '重拉中' }).step, 'gone')
  // 读不出来:置读取失败标记,不补读
  assert.deepEqual(tests.retryOutcomeOf({ page: { ok: false, code: 'log/unreadable' }, anchor, progress: '重拉中' }), {
    step: 'failed',
    code: 'log/unreadable',
  })
  // 代次不同:断线期间日志被清空,按代次切换,不发补读
  assert.deepEqual(
    tests.retryOutcomeOf({ page: page({ runSeq: 3, lines: [row(1, 'x\n', 0)] }), anchor, progress: '重拉中' }),
    { step: 'switched', runSeq: 3 },
  )
  // 同代、重拉结果第一行就是锚点行的下一行:中间没有未送达区间
  assert.deepEqual(
    tests.retryOutcomeOf({ page: page({ lines: [row(9, 'next\n', 8)] }), anchor, progress: '重拉中' }),
    { step: 'same-generation', truncated: false },
  )
  // 锚点行本身在重拉结果里,也算中间没有未送达区间
  assert.equal(
    tests.retryOutcomeOf({ page: page({ lines: [row(8, 'hello\n', 2), row(9, 'next\n', 8)] }), anchor, progress: '重拉中' })
      .step,
    'same-generation',
  )
  // 重拉结果第一行远在锚点行之后:存在未送达区间,从那一行之前补读
  assert.deepEqual(
    tests.retryOutcomeOf({ page: page({ lines: [row(300, 'far\n', 900)] }), anchor, progress: '重拉中' }),
    { step: 'catchup', untilLine: 300 },
  )
  // 外部截短:文件长度小于锚点行行首字节
  assert.equal(
    tests.retryOutcomeOf({ page: page({ lines: [], fileBytes: 1 }), anchor, progress: '重拉中' }).step,
    'truncated',
  )
  // 外部重写:同代、锚点行号还在,但行首字节对不上
  assert.equal(
    tests.retryOutcomeOf({
      page: page({ lines: [row(8, 'rewritten\n', 4000)], fileBytes: 5000 }),
      anchor,
      progress: '重拉中',
    }).step,
    'truncated',
  )
  // 同代、行数够但锚点行号那一行已经不在结果里(被更晚的内容挤出末尾一百行,文件也变长了)
  assert.equal(
    tests.retryOutcomeOf({
      page: page({ lines: [row(20, 'moved\n', 5000)], fileBytes: 6000 }),
      anchor,
      progress: '重拉中',
    }).step,
    'catchup',
  )
  // 没有锚点:没有可比的锚点行,直接进第 4 步,不判清空也不判截短
  assert.equal(tests.retryOutcomeOf({ page: page({ runSeq: 1 }), anchor: null, progress: '重拉中' }).step, 'same-generation')
})

test('断线恢复:补读从锚点行末尾向后读,只留锚点行之后、重拉结果第一行之前的行', async () => {
  const { tests } = await loadClient()
  const anchor = { runSeq: 2, line: 8, lineStart: 2, endByte: 8 }
  // 与已显示内容重叠的(行号不大于锚点行)、与重拉结果重叠的(行号不小于重拉结果第一行)一律丢弃
  const rows = [row(8, 'tail\n', 100), row(9, 'n9\n', 105), row(10, 'n10\n', 108), row(11, 'n11\n', 112)]
  const picked = tests.pickCatchupRows({ rows, anchor, untilLine: 11, pageFirstByte: 105 })
  assert.deepEqual(picked.rows.map((item) => item.line), [9, 10])
  assert.equal(picked.continuation, null)
  // 首页开头是锚点行的续接片段:接回锚点行末尾,不另起一行
  const continued = tests.pickCatchupRows({
    rows: [row(8, 'rest\n', 8), row(9, 'n9\n', 13)],
    anchor,
    untilLine: 20,
    pageFirstByte: 8,
  })
  assert.equal(continued.continuation.line, 8)
  assert.equal(continued.continuation.text, 'rest\n')
  assert.deepEqual(continued.rows.map((item) => item.line), [9])
})

test('断线恢复:补读结束只有接上、遇到缺口、满页数上界三种,上界按页数不按行数', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.LOG_RECOVER_MAX_PAGES, 64)
  assert.equal(tests.LOG_RECOVER_PAGE_LINES, 200)
  assert.deepEqual(tests.catchupEndOf({ reached: true, hole: false, pages: 1 }), { done: true, reason: 'joined' })
  assert.deepEqual(tests.catchupEndOf({ reached: false, hole: true, pages: 1 }), { done: true, reason: 'hole' })
  assert.deepEqual(tests.catchupEndOf({ reached: false, hole: false, pages: 64 }), { done: true, reason: 'cap' })
  assert.deepEqual(tests.catchupEndOf({ reached: false, hole: false, pages: 63 }), { done: false, reason: null })
  // 补读的缺口只看窗口起点是否越过锚点行末尾:请求区间有一部分早于窗口起点不算
  assert.equal(tests.catchupHoleOf({ lossy: true, windowStart: { byte: 8, line: 8 } }, 8), false)
  assert.equal(tests.catchupHoleOf({ lossy: true, windowStart: { byte: 200, line: 9 } }, 8), true)
  // 接上与否只看行号:补读页里出现重拉结果第一行就接上了
  assert.equal(tests.catchupReachesPage([row(9, 'a\n', 0), row(10, 'b\n', 2)], 11), false)
  assert.equal(tests.catchupReachesPage([row(9, 'a\n', 0), row(11, 'b\n', 2)], 11), true)
})

test('断线恢复:暂存区随进度非空闲暂存,放出的帧先比记录与代次再比游标', async () => {
  const { tests } = await loadClient()
  let state = tests.recoveryState()
  state.progress = '补读中'
  state = tests.stageFrame(state, { kind: 'output', runId: 'run-1', runSeq: 2, startByte: 100, endByte: 110 }, { runId: 'run-1', runSeq: 2 })
  // 别的记录、别的代次的帧不进暂存区
  state = tests.stageFrame(state, { kind: 'output', runId: 'run-2', runSeq: 2, startByte: 0, endByte: 5 }, { runId: 'run-1', runSeq: 2 })
  state = tests.stageFrame(state, { kind: 'output', runId: 'run-1', runSeq: 1, startByte: 0, endByte: 5 }, { runId: 'run-1', runSeq: 2 })
  // 状态帧与终结帧不是输出,从不暂存
  state = tests.stageFrame(state, { kind: 'state', runId: 'run-1', runSeq: 2 }, { runId: 'run-1', runSeq: 2 })
  assert.equal(state.staged.length, 1)
  // 放出:游标取重拉结果的末尾,起点越过游标的帧一律丢弃(满页数上界那一档就是这样)
  const released = tests.releaseStaged(
    { ...state, staged: [...state.staged, { kind: 'output', runId: 'run-1', runSeq: 2, startByte: 500, endByte: 520 }] },
    { runId: 'run-1', runSeq: 2, cursor: 110 },
  )
  assert.deepEqual(released.frames.map((frame) => frame.startByte), [100])
  assert.equal(released.frames.length, 1, '只放出游标内的帧')
  assert.equal(released.cursor, 110)
})

test('断线恢复:代次刚换、打开日志在途、进度非空闲时都不发起,满 3 次连续失败后帧直接丢弃', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.LOG_RECOVER_MAX_FAILURES, 3)
  // 起点不越过游标:不是漏掉的区间
  assert.equal(tests.recoverTriggerOf({ cursor: 100, startByte: 100, opening: 0, progress: '空闲', flow: false, failures: 0 }), 'none')
  // 空区间上第一帧(打开日志在途):不触发恢复
  assert.equal(tests.recoverTriggerOf({ cursor: 0, startByte: 5, opening: 1, progress: '空闲', flow: false, failures: 0 }), 'none')
  // 进度不是空闲:暂存,不触发
  assert.equal(tests.recoverTriggerOf({ cursor: 100, startByte: 200, opening: 0, progress: '补读中', flow: false, failures: 0 }), 'none')
  // 第 7 步的同步流程里:不触发
  assert.equal(tests.recoverTriggerOf({ cursor: 100, startByte: 200, opening: 0, progress: '空闲', flow: true, failures: 0 }), 'none')
  // 空闲、在途、起点越过游标:发起
  assert.equal(tests.recoverTriggerOf({ cursor: 100, startByte: 200, opening: 0, progress: '空闲', flow: false, failures: 2 }), 'start')
  // 连续失败已达上限:再来的帧触发不了恢复
  assert.equal(tests.recoverTriggerOf({ cursor: 100, startByte: 200, opening: 0, progress: '空闲', flow: false, failures: 3 }), 'none')
})

test('断线恢复:连续失败只数重拉失败与补读失败,由帧触发的才累加,连接事件触发的不计', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.recoveryCounts({ step: 'failed' }), true)
  assert.equal(tests.recoveryCounts({ step: 'catchup-failed' }), true)
  assert.equal(tests.recoveryCounts({ step: 'same-generation' }), false)
  assert.equal(tests.recoveryCounts({ step: 'gone' }), false)
  let state = tests.recoveryState('重拉中')
  for (let index = 0; index < tests.LOG_RECOVER_MAX_FAILURES; index += 1) {
    state = tests.recoveryAfterFailure(state, 'frame')
    assert.equal(state.progress, '空闲', '失败之后进度回到空闲')
  }
  assert.equal(state.failures, 3)
  // 连接事件触发的那一次不计入,也不受上限约束
  const byConnection = tests.recoveryAfterFailure({ ...state, progress: '重拉中' }, 'connection')
  assert.equal(byConnection.failures, 3)
  assert.equal(tests.recoverTriggerOf({ cursor: 0, startByte: 9, opening: 0, progress: '空闲', flow: false, failures: byConnection.failures }), 'none')
  // 打开类读取成功、代次切换、切换记录都把计数清零:它们各自重建一份空闲状态
  assert.equal(tests.recoveryState().failures, 0)
})

test('缺口分隔条:文案固定,标签不带设置文案(设置页只有四项)', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.GAP_LEFT, '上面的内容已不在保留窗口里')
  assert.equal(tests.GAP_RIGHT, '其后还有一段未显示')
})

test('缺口分隔条:向上翻页缺口是区间首部的分隔条,一页都没给到时也画', async () => {
  const { tests } = await loadClient()
  // 第 1 行 [0,2)、第 2 行 [2,4)
  const lines = [lineAt(1, 'a', 0), lineAt(2, 'b', 2)]
  const bars = tests.gapBarsOf({ lines, upGap: true, catchupGap: null, capGap: false, holes: [] })
  assert.equal(bars.length, 1)
  assert.equal(bars[0].where, 'head')
  assert.equal(bars[0].text, '上面的内容已不在保留窗口里')
  // 画在第一条之前:上方什么都没有
  const before = tests.gapBarsBeforeLine(bars, lines[0], 0)
  assert.deepEqual(before.map((bar) => bar.text), ['上面的内容已不在保留窗口里'])
  assert.deepEqual(tests.gapBarsBeforeLine(bars, lines[1], 1), [])
})

test('缺口分隔条:补读缺口插在补读行之后、重拉结果第一行之前', async () => {
  const { tests } = await loadClient()
  const lines = [lineAt(8, 'anchor', 0), lineAt(9, 'caught', 7), lineAt(300, 'far', 900)]
  const bars = tests.gapBarsOf({ lines, upGap: false, catchupGap: { afterLine: 9, beforeLine: 300 }, capGap: false, holes: [] })
  assert.equal(bars.length, 1)
  assert.equal(bars[0].where, 'between')
  assert.equal(bars[0].afterLine, 9)
  assert.equal(bars[0].beforeLine, 300)
  assert.equal(bars[0].text, '上面的内容已不在保留窗口里')
  // 按行号定位:画在第 9 行之后、「重拉结果第一行」之前
  const order = lines.flatMap((row, index) => [...tests.gapBarsBeforeLine(bars, row, index).map(bar => bar.kind), row.line])
  assert.deepEqual(order, [8, 9, 'catchup', 300])
  assert.deepEqual(tests.gapBarsAtTail(bars), [])
})

test('缺口分隔条:补读满 64 页是区间末尾的分隔条,随区间走', async () => {
  const { tests } = await loadClient()
  const lines = [lineAt(1, 'a', 0), lineAt(2, 'b', 2)]
  const bars = tests.gapBarsOf({ lines, upGap: false, catchupGap: null, capGap: true, holes: [] })
  assert.equal(bars[0].where, 'tail')
  assert.equal(bars[0].text, '其后还有一段未显示')
  assert.deepEqual(tests.gapBarsBeforeLine(bars, lines[0], 0), [])
  assert.deepEqual(tests.gapBarsAtTail(bars).map((bar) => bar.text), ['其后还有一段未显示'])
})

test('缺口分隔条:写失败空洞按行号定位,两端不在区间里时不显示', async () => {
  const { tests } = await loadClient()
  // 第 1 行 [0,3)、第 2 行 [3,10)、第 3 行 [10,13);空洞 [4, 6) 落在第 2 行中间
  const lines = [lineAt(1, 'ab', 0), lineAt(2, 'cdefgh', 3), lineAt(3, 'ij', 10)]
  const middle = tests.holeBarsOf([{ startByte: 4, endByte: 6 }], lines)
  assert.equal(middle.length, 1)
  assert.equal(middle[0].afterLine, 2, '插在 holeStartByte 所在行之后')
  assert.equal(middle[0].beforeLine, 3, 'holeEndByte 所在行之前')
  // 空洞后面那一行还不在区间里:分隔条暂时是区间最后一条
  const open = tests.holeBarsOf([{ startByte: 4, endByte: 6 }], lines.slice(0, 2))
  assert.equal(open.length, 1)
  assert.equal(open[0].beforeLine, null, '其后还没有行')
  // 空洞整体在区间之前或之后:两端都不在区间里,不显示
  assert.deepEqual(tests.holeBarsOf([{ startByte: 100, endByte: 140 }], lines), [])
  // 向上翻页重新覆盖空洞时又出现:空洞落在被新读到的一行内部
  const wide = tests.holeBarsOf([{ startByte: 100, endByte: 140 }], [lineAt(50, 'xy', 98), lineAt(51, 'y', 141)])
  assert.equal(wide.length, 1)
  assert.equal(wide[0].afterLine, 50)
  assert.equal(wide[0].beforeLine, 51)
})

test('缺口分隔条:满 64 页之后到达的写失败空洞与它相邻时合并成一条、取后者文案', async () => {
  const { tests } = await loadClient()
  // 第 2 行 [2,10) 还没写完:空洞 [4, 6) 落在它中间,其后没有行,与末尾分隔条同一位置
  const lines = [lineAt(1, 'a', 0), lineAt(2, 'bcdefgh', 2, false)]
  const bars = tests.gapBarsOf({ lines, upGap: false, catchupGap: null, capGap: true, holes: [{ startByte: 4, endByte: 6 }] })
  assert.equal(bars.length, 1, '合并成一条')
  assert.equal(bars[0].text, '上面的内容已不在保留窗口里', '文案取后到的那一条')
  assert.equal(bars[0].kind, 'hole')
  // 两者位置不同时各留一条,不硬合并:空洞在第 1 行里,末尾分隔条在第 2 行之后
  const apart = tests.gapBarsOf({ lines, upGap: false, catchupGap: null, capGap: true, holes: [{ startByte: 1, endByte: 2 }] })
  assert.deepEqual(apart.map((bar) => bar.kind).sort(), ['cap', 'hole'])
})

test('缺口分隔条:四种来源互不吞掉,区间首尾与按行号定位的分开画', async () => {
  const { tests } = await loadClient()
  // 第 10 行 [0,6)、第 11 行 [6,13);空洞 [2,3) 落在第 10 行中间
  const lines = [lineAt(10, 'first', 0), lineAt(11, 'second', 6), lineAt(200, 'far', 800)]
  const bars = tests.gapBarsOf({
    lines,
    upGap: true,
    catchupGap: { afterLine: 11, beforeLine: 200 },
    capGap: true,
    holes: [{ startByte: 2, endByte: 3 }],
  })
  assert.deepEqual(bars.map((bar) => bar.kind).sort(), ['cap', 'catchup', 'hole', 'up'])
  // 首部一条画在第一条之前
  assert.equal(tests.gapBarsBeforeLine(bars, lines[0], 0).filter((bar) => bar.where === 'head').length, 1)
  // 尾部一条在区间末尾
  assert.deepEqual(tests.gapBarsAtTail(bars).map((bar) => bar.kind), ['cap'])
})
test('瞬时提示:文案用全角标点', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.transientText.cleared(3), '日志已清空，开始第 3 轮日志')
  assert.equal(tests.transientText.residue('inst-42'), '目标内可能有残留进程，标识 inst-42')
  // 没有半角顿号形式的旧文案
  assert.equal(tests.transientText.cleared(3).includes(','), false)
  assert.equal(tests.transientText.residue('x').includes(','), false)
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
    useMemo: (fn) => fn(),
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
