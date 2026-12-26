// BDD 场景测试:同一套场景同时验证 src/logic.mjs 与 src/client.js 内嵌逻辑段(parity,
// 含逐函数源码文本对比防双写漂移)。new Function 体前置 "use strict" 对齐 ESM 语义。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import * as logic from '../src/logic.mjs'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// 从 client.js 提取标记段,构造同接口的纯逻辑实现。
function clientLogic() {
  const source = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
  const begin = source.indexOf('/* LOGIC-BEGIN */')
  const end = source.indexOf('/* LOGIC-END */')
  assert.ok(begin >= 0 && end > begin, 'client.js 缺少逻辑标记段')
  const section = source.slice(begin + '/* LOGIC-BEGIN */'.length, end)
  const factory = new Function(
    '"use strict";'
      + section
      + '; return { STATE_RUNNING, STATE_OK, createRegistry, plan, planFinal, hasForeignExpandedRow, registerCurrent, capMap, capSet, needsReattach, SEEN_MAP_CAP, EXPANDED_CAP, prefixOf, matchMark, findSeenKey, isCurrent, isTakeoverRow, putSeen, findRow, createToolsRegistry, planTools };',
  )
  return factory()
}

const row = (state, bodyText, expanded = false, headable = true, plugged = false, uid = undefined) =>
  ({ uid, headable, state, bodyText, expanded, plugged })
const RUNNING = 'running'
const OK = 'ok'

const expandOf = (result, index) =>
  result.actions.filter((a) => a.index === index && a.kind === 'expand').length
const collapseOf = (result, index) =>
  result.actions.filter((a) => a.index === index && a.kind === 'collapse').length

function defineScenarios(prefix, L) {
  const { createRegistry, plan, planFinal, hasForeignExpandedRow, registerCurrent, STATE_RUNNING, STATE_OK, capMap, needsReattach, SEEN_MAP_CAP, createToolsRegistry, planTools, putSeen } = L

  test(prefix + '流式思考自动展开', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(OK, '旧的'), row(RUNNING, '新思考')])
    assert.equal(expandOf(result, 1), 1)
    assert.equal(reg.current.seen, '新思考')
    assert.equal(reg.current.uid, undefined)
  })

  test(prefix + '正文未挂载时仅展开不登记,挂载后补登记', () => {
    const reg = createRegistry()
    const first = plan(reg, [row(RUNNING, '')])
    assert.equal(expandOf(first, 0), 1)
    assert.equal(reg.current, null)
    assert.equal(reg.marks.size, 0)
    const second = plan(reg, [row(RUNNING, '正文', true, true, true)])
    assert.equal(second.actions.length, 0)
    assert.equal(reg.current.seen, '正文')
    const done = plan(reg, [row(OK, '正文', true, true, true)])
    assert.equal(done.actions.length, 0)
    const next = plan(reg, [row(OK, '正文', true, true, true), row(RUNNING, '下一条')])
    assert.equal(collapseOf(next, 0), 1)
    assert.equal(expandOf(next, 1), 1)
  })

  test(prefix + '空正文行不误判手动与已读', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, '')])
    const result = plan(reg, [row(RUNNING, '', true, true, true)])
    assert.equal(reg.manual.size, 0)
    assert.equal(reg.read.size, 0)
  })

  test(prefix + '新思考出现收起上一条', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, 'A')])
    const result = plan(reg, [row(OK, 'A', true, true, true), row(RUNNING, 'B')])
    assert.equal(collapseOf(result, 0), 1)
    assert.equal(expandOf(result, 1), 1)
  })

  test(prefix + '流式追加不重复展开同一行', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, 'A')])
    const result = plan(reg, [row(RUNNING, 'A 追加了正文', true, true, true)])
    assert.equal(result.actions.length, 0)
    // 标记保留展开时的已见文本,后续快照按前缀匹配识别为同一行
    assert.ok(reg.current.seen.length > 0 && 'A 追加了正文'.startsWith(reg.current.seen))
  })

  test(prefix + '用户手动展开后插件不干预', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, 'A')])
    // 用户手动展开行 B:已展开、无插件标记、非当前行
    const result = plan(reg, [row(OK, 'A', true), row(OK, 'B', true)])
    assert.equal(collapseOf(result, 0), 1)
    assert.equal(expandOf(result, 1), 0)
    // 此后永不干预 B
    const again = plan(reg, [row(OK, 'A'), row(OK, 'B')])
    assert.equal(again.actions.length, 0)
    const next = plan(reg, [row(OK, 'B'), row(RUNNING, 'C')])
    assert.equal(expandOf(next, 1), 1)
    assert.equal(collapseOf(next, 0), 0)
  })

  test(prefix + '用户手动收起视为已读', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, 'A')])
    // 手动收起当前行(捕获阶段已清闩锁;流式仍在追加,前缀匹配命中已读标记)
    plan(reg, [row(RUNNING, 'A 收起前正文', false, true, false)])
    const again = plan(reg, [row(RUNNING, 'A 收起前正文 继续追加', false, true, false)])
    assert.equal(again.actions.length, 0)
    // 下一条新思考行出现即恢复自动展开
    const next = plan(reg, [row(OK, 'A 收起前正文 继续追加', false, true, false), row(RUNNING, 'B')])
    assert.equal(expandOf(next, 1), 1)
  })

  test(prefix + '闩锁仍在而收起视为宿主重置,末行重展开', () => {
    const reg = createRegistry()
    plan(reg, [row(OK, 'A')])
    // 宿主重置折叠:行收起但闩锁未清(用户未操作)
    const reset = plan(reg, [row(OK, 'A', false, true, true)])
    assert.equal(expandOf(reset, 0), 1)
    assert.equal(reg.read.size, 0)
    // 用户收起(闩锁已清)才登记已读
    plan(reg, [row(OK, 'A', true, true, true)])
    const manual = plan(reg, [row(OK, 'A', false, true, false)])
    assert.equal(manual.actions.length, 0)
    assert.equal(reg.read.size, 1)
  })

  test(prefix + '插件展开记录仍在但 current 缺失:闩锁收起不得登记已读', () => {
    const reg = createRegistry()
    reg.expanded.add(5)
    // 目标行曾由插件展开(expanded 记录),但 current 已丢失;宿主重置 aria 收起
    // 且闩锁仍在,应重展开而不是按已读永久压制
    const result = plan(reg, [row(OK, 'A', false, true, true, 5)])
    assert.equal(expandOf(result, 0), 1)
    assert.equal(reg.read.size, 0)
  })

  test(prefix + '流式结束保留展开', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, 'A')])
    const result = plan(reg, [row(OK, 'A', true, true, true)])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '历史会话常规扫描仅开最后一条(running 缺失时的尾部兜底)', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B')])
    assert.equal(expandOf(result, 0), 0)
    assert.equal(expandOf(result, 1), 1)
    assert.equal(result.actions.length, 1)
  })

  test(prefix + '尾部兜底:已读命中不开最后一条', () => {
    const reg = createRegistry()
    putSeen(reg.read, undefined, 'B')
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B')])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '尾部兜底:手动命中不开最后一条', () => {
    const reg = createRegistry()
    putSeen(reg.manual, undefined, 'B')
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B')])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '尾部兜底:开最后一条后登记 current,幂等无动作', () => {
    const reg = createRegistry()
    plan(reg, [row(OK, 'A'), row(OK, 'B')])
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B', true, true, true)])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '尾部兜底:新回合行出现收起旧 current 开新行', () => {
    const reg = createRegistry()
    plan(reg, [row(OK, 'A'), row(OK, 'B')])
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B', true, true, true), row(OK, 'C')])
    assert.equal(collapseOf(result, 1), 1)
    assert.equal(expandOf(result, 2), 1)
  })

  test(prefix + '尾部兜底:正文未挂载的末行仍作为目标(宿主收起态不渲染正文)', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(OK, '')])
    assert.equal(expandOf(result, 0), 1)
    assert.equal(reg.current, null)
  })

  test(prefix + '尾部兜底:新回合行正文未挂载时仍接管收起旧行', () => {
    const reg = createRegistry()
    plan(reg, [row(OK, 'A'), row(OK, 'B')])
    const result = plan(reg, [row(OK, 'A'), row(OK, 'B', true, true, true), row(OK, '')])
    assert.equal(collapseOf(result, 1), 1)
    assert.equal(expandOf(result, 2), 1)
  })

  test(prefix + '尾部兜底:存在手动展开行时收起插件行且不开目标(手动意图优先)', () => {
    const reg = createRegistry()
    plan(reg, [row(OK, 'A'), row(OK, 'B')])
    const result = plan(reg, [row(OK, 'A', true, true, false, 7), row(OK, 'B', true, true, true)])
    const expands = expandOf(result, 0) + expandOf(result, 1)
    assert.equal(expands, 0)
    assert.equal(collapseOf(result, 1), 1)
  })

  test(prefix + '尾部兜底:识别失败行不作目标', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(OK, 'B', false, false)])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '登记行被识别为插件展开,流式接管时收起', () => {
    // 模拟控制层 planFinal 展开后的登记形态(registerCurrent 播种)
    const reg = createRegistry()
    registerCurrent(reg, undefined, 'A')
    const result = plan(reg, [row(OK, 'A', true, true, true), row(RUNNING, 'B')])
    assert.equal(collapseOf(result, 0), 1)
    assert.equal(expandOf(result, 1), 1)
  })

  test(prefix + '登记行未登记 current 时不会被误判手动', () => {
    const reg = createRegistry()
    registerCurrent(reg, undefined, 'A')
    reg.current = null
    const result = plan(reg, [row(OK, 'A', true, true, true), row(OK, 'B')])
    assert.equal(result.actions.filter((a) => a.index === 0).length, 0)
    assert.equal(reg.manual.size, 0)
  })

  test(prefix + 'running 行用户手动展开被识别,后续不干预', () => {
    const reg = createRegistry()
    // 用户在插件处理前手动展开 running 行:已展开、无 plugged 标记、非当前行
    const result = plan(reg, [row(RUNNING, '流式正文', true)])
    assert.equal(result.actions.length, 0)
    assert.equal(reg.manual.size, 1)
    // 该行转 ok、新行出现后不被收起
    const next = plan(reg, [row(OK, '流式正文', true), row(RUNNING, 'C')])
    assert.equal(expandOf(next, 1), 1)
    assert.equal(collapseOf(next, 0), 0)
  })

  test(prefix + '插件展开未登记的行不误判手动', () => {
    const reg = createRegistry()
    // 插件展开动作已打 plugged 标,正文挂载前 current 尚未登记
    const result = plan(reg, [row(RUNNING, '正文', true, true, true)])
    assert.equal(result.actions.length, 0)
    assert.equal(reg.manual.size, 0)
    assert.equal(reg.current.seen, '正文')
    // 新行出现时照常接管收起
    const next = plan(reg, [row(OK, '正文', true, true, true), row(RUNNING, 'B')])
    assert.equal(collapseOf(next, 0), 1)
    assert.equal(expandOf(next, 1), 1)
  })

  test(prefix + 'uid 命中:同开头历史行不劫持 current 定位', () => {
    const reg = createRegistry()
    // 插件展开流式行 uid=7,登记早期快照「好的，让我」
    plan(reg, [row(OK, '好的，让我历史行完整内容', true, true, true, 3), row(RUNNING, '好的，让我', false, true, false, 7)])
    assert.equal(reg.current.uid, 7)
    // 新行 uid=9 出现:current(uid=7)定位必须命中自身而非同开头的历史行 uid=3
    const result = plan(reg, [
      row(OK, '好的，让我历史行完整内容', true, true, true, 3),
      row(OK, '好的，让我', true, true, true, 7),
      row(RUNNING, '新的思考', false, true, false, 9),
    ])
    assert.equal(collapseOf(result, 1), 1, '收起的是 uid=7 而非同开头的历史行 uid=3')
    assert.equal(collapseOf(result, 0), 0)
    assert.equal(expandOf(result, 2), 1)
  })

  test(prefix + 'uid 已读标记不拦同开头新行', () => {
    const reg = createRegistry()
    // 插件展开 uid=3 后用户收起 → 已读
    plan(reg, [row(RUNNING, '好的，让我', false, true, false, 3)])
    plan(reg, [row(RUNNING, '好的，让我', false, true, false, 3)])
    assert.equal(reg.read.size, 1)
    // 新回合行 uid=9 同开头:不因旧标记被拦
    const next = plan(reg, [row(RUNNING, '好的，让我重新分析', false, true, false, 9)])
    assert.equal(expandOf(next, 0), 1)
  })

  test(prefix + 'RC2-3 running 行用户收起不被强制重展开', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, '流式思考', false, true, false, 5)])
    plan(reg, [row(RUNNING, '流式思考', true, true, false, 5)])
    // 用户收起:宽松已读落盘,插件不再重展开
    const collapsed = plan(reg, [row(RUNNING, '流式思考', false, true, false, 5)])
    assert.equal(expandOf(collapsed, 0), 0)
    assert.equal(reg.read.size, 1)
    const again = plan(reg, [row(RUNNING, '流式思考补充内容', false, true, false, 5)])
    assert.equal(again.actions.length, 0)
  })

  test(prefix + '同元素收起后再手动展开:识别为新手动意图,不再强制收起', () => {
    const reg = createRegistry()
    // 插件展开流式行 uid=5 并登记
    plan(reg, [row(RUNNING, '思考正文', false, true, false, 5)])
    assert.equal(reg.expanded.has(5), true)
    // 用户手动收起 → 已读落盘
    plan(reg, [row(RUNNING, '思考正文', false, true, false, 5)])
    assert.equal(reg.read.size, 1)
    // 用户再次手动展开同一行:不得因已读标记被强制收起
    const reexpand = plan(reg, [row(RUNNING, '思考正文', true, true, false, 5)])
    assert.equal(collapseOf(reexpand, 0), 0)
    assert.equal(expandOf(reexpand, 0), 0)
    assert.equal(reg.manual.size, 1, '重展开应登记为手动意图')
    assert.equal(reg.read.size, 0, '已读命中键应被清除')
    // 此后插件不干预该行
    const later = plan(reg, [row(OK, '思考正文', true, true, false, 5), row(RUNNING, '下一条')])
    assert.equal(collapseOf(later, 0), 0)
    assert.equal(expandOf(later, 1), 1)
  })

  test(prefix + 'RC2-2 回合收尾重建行:宽松已读保持收起意图', () => {
    const reg = createRegistry()
    plan(reg, [row(RUNNING, '思考内容', false, true, false, 2)])
    plan(reg, [row(RUNNING, '思考内容', true, true, false, 2)])
    // 下一回合开始,旧行元素丢失(uid 失配):宽松已读落盘
    plan(reg, [row(RUNNING, '新行', false, true, false, 9)])
    assert.equal(reg.read.size, 1)
    // 回合收尾宿主重建行(新 uid,展开态):已读兜底命中 → 收起,不登记手动
    const rebuilt = plan(reg, [row(OK, '思考内容更完整后的全文', true, true, false, 12)])
    assert.equal(collapseOf(rebuilt, 0), 1)
    assert.equal(reg.manual.size, 0)
  })

  test(prefix + 'suppressManual 首扫不把既存展开行登记为手动', () => {
    const reg = createRegistry()
    // 容器重挂后首扫:已展开无 plugged 行视为中性
    const result = plan(reg, [row(OK, '既存展开行', true)], { suppressManual: true })
    assert.equal(result.actions.length, 0)
    assert.equal(reg.manual.size, 0)
    // 常规扫描才识别手动意图:登记 manual 后无 running 无 current,不产生干预动作
    const normal = plan(reg, [row(OK, '既存展开行', true)])
    assert.equal(reg.manual.size, 1)
    assert.equal(normal.actions.length, 0)
  })

  test(prefix + '手动行与新末行并存:插件不收回手动行,新目标仍展开', () => {
    const reg = createRegistry()
    // 用户先手动展开较旧行:识别为 manual,插件不干预
    const manual = plan(reg, [row(OK, '旧行', true, true, false, 3)])
    assert.equal(manual.actions.length, 0)
    assert.equal(reg.manual.size, 1)
    // 新末行出现:插件展开新行,手动行保持展开(两行并存,手动行不计入单条约束)
    const next = plan(reg, [row(OK, '旧行', true, true, false, 3), row(RUNNING, '新行', false, true, false, 4)])
    assert.equal(collapseOf(next, 0), 0)
    assert.equal(expandOf(next, 1), 1)
  })

  test(prefix + '首扫守卫:非末条展开行阻止末行自动展开', () => {
    const rows = [row(OK, '旧行', true), row(OK, '末行')]
    assert.equal(hasForeignExpandedRow(rows, (item) => item.headable), true)
    assert.equal(hasForeignExpandedRow([row(OK, '末行', true)], (item) => item.headable), false)
    assert.equal(hasForeignExpandedRow([], (item) => item.headable), false)
    const result = planFinal(rows)
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '打开会话展开最后一条', () => {
    const result = planFinal([row(OK, 'A'), row(OK, 'B')])
    assert.equal(expandOf(result, 1), 1)
    assert.equal(expandOf(result, 0), 0)
  })

  test(prefix + '打开会话已展开则无动作', () => {
    const result = planFinal([row(OK, 'A'), row(OK, 'B', true)])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '打开会话遇手动展开行不干预', () => {
    const result = planFinal([row(OK, 'A', true), row(OK, 'B')])
    assert.equal(result.actions.length, 0)
    assert.equal(expandOf(result, 1), 0)
  })

  test(prefix + '打开会话存在运行行时让位流式', () => {
    const result = planFinal([row(OK, 'A'), row(RUNNING, 'B')])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '最后一条识别失败时展开最后可识别行', () => {
    const result = planFinal([row(OK, 'A'), row(OK, 'X', false, false)])
    assert.equal(expandOf(result, 0), 1)
  })

  test(prefix + '行集为空不干预', () => {
    const result = planFinal([])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '正文未挂载照常展开', () => {
    const result = planFinal([row(OK, ''), row(OK, '')])
    assert.equal(expandOf(result, 1), 1)
  })

  test(prefix + '批量 running:仅思考模式降级不干预', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(RUNNING, 'A'), row(RUNNING, 'B')])
    assert.equal(result.actions.length, 0)
  })

  // ---- 工具机(planTools):与思考机独立的第二状态机(展开全部消息模式) ----

  const toolRow = (expanded = false, expandable = true, plugged = false, uid = undefined, bodyText = '内容') =>
    ({ uid, expandable, expanded, plugged, bodyText })

  test(prefix + 'THINK-04 首扫和常规扫描只收回手动收起的重建行，不阻塞新目标', () => {
    for (const suppressManual of [false, true]) {
      const reg = createToolsRegistry()
      const rebuilt = { ...toolRow(true, true, false, 5, ''), manuallyCollapsed: true }
      const next = toolRow(false, true, false, 6)
      const result = planTools(reg, [rebuilt, next], { suppressManual })
      assert.deepEqual(result.actions, [{ index: 0, kind: 'collapse' }, { index: 1, kind: 'expand' }])
      assert.equal(reg.current.uid, 6)
      assert.equal(reg.manual.size, 0)
    }
  })

  test(prefix + 'THINK-02 重建已读行收回准确目标，常规扫描仍可展开新行', () => {
    const reg = createToolsRegistry()
    putSeen(reg.read, undefined, '已读')
    const result = planTools(reg, [toolRow(false, false), toolRow(true, true, false, 8, '已读工具'), toolRow(false, true, false, 9)])
    assert.deepEqual(result.actions, [{ index: 1, kind: 'collapse' }, { index: 2, kind: 'expand' }])
  })

  test(prefix + 'THINK-02 同文的两条已读行保留各自意图，不挡住第三条工具', () => {
    const reg = createToolsRegistry()
    putSeen(reg.read, 1, '内容')
    putSeen(reg.read, 2, '内容')
    for (const uid of [1, 2]) assert.deepEqual(planTools(reg, [toolRow(false, true, false, uid)]).actions, [])
    assert.equal(expandOf(planTools(reg, [toolRow(false, true, false, 3)]), 0), 1)
  })

  test(prefix + '工具机:最后一个可展开行产生展开动作', () => {
    const reg = createToolsRegistry()
    const result = planTools(reg, [toolRow(), toolRow(true), toolRow()])
    assert.equal(expandOf(result, 2), 1)
    assert.equal(result.actions.length, 1)
  })

  test(prefix + '工具机:插件展开行被收起视为已读不再展开', () => {
    const reg = createToolsRegistry()
    // 首扫展开目标行(current 登记)
    planTools(reg, [toolRow(false, true, false, 7)])
    // 用户收起(闩锁已在捕获阶段清除,行仍可展开)
    const after = planTools(reg, [toolRow(false, true, false, 7)])
    assert.equal(after.actions.length, 0)
    assert.equal(reg.read.size, 1)
    // 已读行不再展开
    const again = planTools(reg, [toolRow(false, true, false, 7)])
    assert.equal(again.actions.length, 0)
  })

  test(prefix + '工具机:闩锁仍在而收起视为宿主重置,末行重展开', () => {
    const reg = createToolsRegistry()
    planTools(reg, [toolRow(false, true, false, 7)])
    const reset = planTools(reg, [toolRow(false, true, true, 7)])
    assert.equal(expandOf(reset, 0), 1)
    assert.equal(reg.read.size, 0)
  })

  test(prefix + '工具机:手动展开行为 manual,插件接管不收', () => {
    const reg = createToolsRegistry()
    // 前置:插件已展开过行5(current 在场),手动识别激活
    planTools(reg, [toolRow(false, true, false, 5)])
    const result = planTools(reg, [
      toolRow(true, true, false, 3),
      toolRow(false, true, true, 5),
    ])
    assert.equal(reg.manual.size, 1)
    assert.equal(collapseOf(result, 0), 0)
  })

  test(prefix + '工具机:插件展开行收起后再手动重开视为新手动意图', () => {
    const reg = createToolsRegistry()
    const first = planTools(reg, [toolRow(false, true, false, 5)])
    assert.equal(expandOf(first, 0), 1)
    // 宿主收尾重置/用户收起后已读落盘
    const collapsed = planTools(reg, [toolRow(false, true, false, 5)])
    assert.equal(collapsed.actions.filter((a) => a.kind === 'expand').length, 0)
    // 同元素由用户再次手动展开:清除已读并登记 manual,而非被插件收编
    const reopened = planTools(reg, [toolRow(true, true, false, 5)])
    assert.equal(reg.manual.size, 1)
    assert.equal(collapseOf(reopened, 0), 0)
    assert.equal(expandOf(reopened, 0), 0)
    // 新目标出现时不得收起该手动行
    const next = planTools(reg, [toolRow(true, true, false, 5), toolRow(false, true, false, 6)])
    assert.equal(collapseOf(next, 0), 0)
    assert.equal(expandOf(next, 1), 1)
  })

  test(prefix + '工具机:current 缺失时手动展开行仍先登记 manual,不被目标收编', () => {
    const reg = createToolsRegistry()
    const result = planTools(reg, [
      toolRow(true, true, false, 3),
      toolRow(false, true, false, 4),
    ])
    assert.equal(reg.manual.size, 1, '手动行不依赖 current 是否在场')
    assert.equal(collapseOf(result, 0), 0, '手动行不得被收编收起')
    assert.equal(expandOf(result, 1), 1)
  })

  test(prefix + '工具机:插件展开旧行被新目标行接管收起', () => {
    const reg = createToolsRegistry()
    const first = planTools(reg, [toolRow(false, true, false, 1)])
    assert.equal(expandOf(first, 0), 1)
    // 插件展开落定(闩锁),新目标行出现
    const second = planTools(reg, [toolRow(true, true, true, 1), toolRow(false, true, false, 2)])
    assert.equal(collapseOf(second, 0), 1)
    assert.equal(expandOf(second, 1), 1)
  })

  test(prefix + '工具机:不可展开行(如 preparing)跳过,目标取上一可展开行', () => {
    const reg = createToolsRegistry()
    const result = planTools(reg, [toolRow(), toolRow(false, false)])
    assert.equal(expandOf(result, 0), 1)
  })

  test(prefix + '工具机:无可展开行不干预', () => {
    const reg = createToolsRegistry()
    const result = planTools(reg, [toolRow(false, false), toolRow(false, false)])
    assert.equal(result.actions.length, 0)
  })

  test(prefix + '工具机:目标行展开后宿主改写正文,uid 身份仍命中,不误判手动不误收', () => {
    // Given 工具行已由插件展开并登记 current(正文为登记时快照)
    const reg = createToolsRegistry()
    planTools(reg, [toolRow(false, true, false, 7, 'A'.repeat(31))])
    assert.notEqual(reg.current, null)
    // When 宿主改写正文为等长无关文本(非前缀关系)且行保持展开
    const rewritten = planTools(reg, [toolRow(true, true, true, 7, 'B'.repeat(36))])
    // Then 无任何动作:不误判手动、不接管收起自己、current 保持
    assert.equal(rewritten.actions.length, 0)
    assert.equal(reg.manual.size, 0)
    assert.notEqual(reg.current, null)
  })

  test(prefix + '工具机:正文改写后的收起仍走已读登记(uid 兜底)', () => {
    const reg = createToolsRegistry()
    planTools(reg, [toolRow(false, true, false, 7, 'A'.repeat(31))])
    // When 宿主改写正文后行被收起
    const result = planTools(reg, [toolRow(false, true, false, 7, 'B'.repeat(36))])
    // Then 不重展开,已读落盘(uid 限定),current 释放
    assert.equal(result.actions.filter((a) => a.kind === 'expand').length, 0)
    assert.notEqual(reg.read.size, 0)
    assert.equal(reg.current, null)
  })

  test(prefix + '工具机:suppressManual 首扫既存展开行视为中性且不登记 current', () => {
    const reg = createToolsRegistry()
    const result = planTools(reg, [toolRow(true, true, false, 9)], { suppressManual: true })
    assert.equal(result.actions.length, 0)
    assert.equal(reg.manual.size, 0)
    assert.equal(reg.current, null, '首扫既存展开行不得登记为插件 current')
    assert.equal(reg.marks.size, 0)
    assert.equal(reg.expanded.size, 0)
  })

  test(prefix + '工具机:与思考机状态互不串扰(独立 registry)', () => {
    const thinkReg = createRegistry()
    const toolReg = createToolsRegistry()
    plan(thinkReg, [row(RUNNING, '思考A')])
    planTools(toolReg, [toolRow(false, true, false, 5)])
    assert.notEqual(thinkReg.current, null)
    assert.notEqual(toolReg.current, null)
    assert.equal(thinkReg.current.uid, undefined)
    assert.equal(toolReg.current.uid, 5)
  })

  test(prefix + '识别失败不干预', () => {
    const reg = createRegistry()
    const result = plan(reg, [row(RUNNING, 'A', false, false)])
    assert.equal(result.actions.length, 0)
    assert.equal(reg.current, null)
  })

  test(prefix + '状态字面量与官方一致', () => {
    assert.equal(STATE_RUNNING, 'running')
    assert.equal(STATE_OK, 'ok')
  })

  test(prefix + '重挂判定:节点缺失或不一致即重挂', () => {
    const el = { id: 'a' }
    assert.equal(needsReattach(null, el), true)
    assert.equal(needsReattach({ id: 'old' }, el), true)
    assert.equal(needsReattach(el, el), false)
  })

  test(prefix + '已见 Map 超容量按插入序裁剪最旧条目', () => {
    const map = new Map()
    const total = SEEN_MAP_CAP + 5
    for (let index = 0; index < total; index += 1) map.set('k' + index, index)
    capMap(map)
    assert.equal(map.size, SEEN_MAP_CAP)
    assert.equal(map.has('k0'), false)
    assert.equal(map.has('k4'), false)
    assert.equal(map.has('k5'), true)
    assert.equal(map.has('k' + (total - 1)), true)
  })

  test(prefix + 'putSeen 经 plan 增长有界', () => {
    const reg = createRegistry()
    for (let index = 0; index < SEEN_MAP_CAP + 10; index += 1) {
      // 每轮出现一条新的已展开无标记行 → manual 集合每轮新增一条
      plan(reg, [row(OK, '旧' + index, true), row(RUNNING, '流' + index)])
    }
    assert.ok(reg.manual.size > 0)
    assert.ok(reg.manual.size <= SEEN_MAP_CAP)
  })
}

defineScenarios('[logic.mjs] ', logic)
defineScenarios('[client.js] ', clientLogic())

test('client.js 语法可被 node 解析', () => {
  execFileSync(process.execPath, ['--check', join(PKG_ROOT, 'src', 'client.js')])
})

test('client.js 引用的属性与选择器常量均已声明', () => {
  const source = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
  const declared = new Set(
    [...source.matchAll(/\bconst\s+((?:ATTR|SELECTOR)_[A-Z0-9_]+)\s*=/g)].map((match) => match[1]),
  )
  for (const name of new Set([...source.matchAll(/\b(?:ATTR|SELECTOR)_[A-Z0-9_]+\b/g)].map((match) => match[0]))) {
    assert.ok(declared.has(name), '未声明的属性/选择器常量: ' + name)
  }
})

test('client.js 逻辑段导出与 logic.mjs 完全一致(漏登记即失败)', () => {
  const client = clientLogic()
  const clientKeys = Object.keys(client).sort()
  for (const key of Object.keys(logic).sort()) {
    assert.ok(clientKeys.includes(key), '逻辑段漏登记导出: ' + key)
  }
})

// logic.mjs 内部函数不经 ESM 导出,经源码剥 export 求值取同一批函数体做对比
function logicInternals() {
  const source = readFileSync(join(PKG_ROOT, 'src', 'logic.mjs'), 'utf8')
  const stripped = source.replace(/^export /gm, '')
  const factory = new Function(
    '"use strict";'
      + stripped
      + '; return { prefixOf, matchMark, findSeenKey, isCurrent, isTakeoverRow, putSeen, findRow };',
  )
  return factory()
}

test('LOGIC 段与 logic.mjs 逐函数源码一致(归一化注释与空白,含内部助手)', () => {
  const client = clientLogic()
  const internals = logicInternals()
  const normalize = (source) => source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, '')
  for (const name of ['plan', 'planFinal', 'hasForeignExpandedRow', 'createRegistry', 'capMap', 'capSet', 'needsReattach', 'registerCurrent', 'createToolsRegistry', 'planTools']) {
    assert.equal(
      normalize(client[name].toString()),
      normalize(logic[name].toString()),
      'LOGIC 段与 logic.mjs 漂移: ' + name,
    )
  }
  for (const name of ['prefixOf', 'matchMark', 'findSeenKey', 'isCurrent', 'isTakeoverRow', 'putSeen', 'findRow']) {
    assert.equal(
      normalize(client[name].toString()),
      normalize(internals[name].toString()),
      'LOGIC 段内部助手与 logic.mjs 漂移: ' + name,
    )
  }
  for (const name of ['STATE_RUNNING', 'STATE_OK', 'SEEN_MAP_CAP', 'EXPANDED_CAP']) {
    assert.equal(client[name], logic[name], '常量漂移: ' + name)
  }
})
