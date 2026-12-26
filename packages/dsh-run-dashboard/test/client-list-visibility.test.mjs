// 列表区纯逻辑:可见性总表、其他工作区分组头、按钮表与右键菜单、临时显示、归零收纳。
//
// 这些函数决定「哪些行出现、每行给什么按钮与菜单项」,面板只负责把它们画出来,
// 所以这里按需求第 2 节与第 6 节的表格逐格断言,不碰 DOM。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  IDLE_PREFIX,
  badgeTextOfRun,
  failureTitleOf,
  idleRowOf,
  listText,
  otherWorkspaceCounts,
  otherWorkspaceNameOf,
  otherWorkspaceSuffixes,
  otherWorkspaceTitle,
  undoTextOf,
} from '../src/client-list/format.js'
import {
  ANOMALY,
  NOT_WRITABLE_STATES,
  blocksRow,
  configRowVisibility,
  isNotWritable,
  otherWorkspaceHeaderVisible,
  otherWorkspaceRowVisibility,
  splitZeroedGroups,
  temporaryVisibility,
  workspaceExpandedOf,
} from '../src/client-list/visibility.js'
import { buttonTableOf, grayReasonsOf, groupHeaderMenuOf, rowMenuOf } from '../src/client-list/menu.js'
import { createListState, listPlanOf, nextSelection, noteLoaded, packNotices, refreshZeroOrder, toggledMap } from '../src/client-list/state.js'

const config = (configId, patch = {}) => ({ configId, name: configId, order: 1000, group: null, hidden: false, ...patch })
const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({ runId, configId, workspace, state, runSeq: 1, ...patch })
const loadedA = { id: 'w-a', path: '/work/a', title: '工作区 A' }
const listOf = (patch = {}) => ({ ...createListState(), ...patch })
const menuById = (items) => new Map(items.map((item) => [item.id, item]))

// ---------- 行状态与文案 ----------

test('无记录配置的占位记录:runId 带前缀,状态是未运行,不冒充真 runId', () => {
  const row = idleRowOf(config('c1'))
  assert.equal(row.runId, `${IDLE_PREFIX}c1`)
  assert.equal(row.state, 'idle')
  assert.equal(row.cleared, false)
  assert.equal(String(row.runId).startsWith(IDLE_PREFIX), true)
})

test('徽章文字:未确认态与停止处理中带那句辅助标记', () => {
  assert.equal(badgeTextOfRun('running'), '运行中')
  assert.equal(badgeTextOfRun('stopping'), '运行中（停止处理中）')
  assert.equal(badgeTextOfRun('stop-unconfirmed-live'), '运行中（停止未确认）')
  assert.equal(badgeTextOfRun('stop-unconfirmed-cleanup'), '已停止（停止清理未确认）')
  assert.equal(badgeTextOfRun('queued'), '准备中')
  assert.equal(badgeTextOfRun('failed-exit'), '已停止')
  // 失败标记不是第五种徽章
  assert.equal(badgeTextOfRun('failed-exit').includes('失败'), false)
  assert.equal(failureTitleOf('failed-exit'), '异常退出')
  assert.equal(failureTitleOf('running'), null)
})

test('分组头标题四格:两个数都为 0 时只写名称', () => {
  assert.equal(otherWorkspaceTitle('服务', { running: 2, pending: 1 }), '服务，2 个运行中，1 个待确认')
  assert.equal(otherWorkspaceTitle('服务', { running: 2, pending: 0 }), '服务，2 个运行中')
  assert.equal(otherWorkspaceTitle('服务', { running: 0, pending: 1 }), '服务，1 个待确认')
  assert.equal(otherWorkspaceTitle('服务', { running: 0, pending: 0 }), '服务')
})

test('分组头两个数:运行数只数 running,待确认数数两种未确认态', () => {
  const records = [
    record('r1', 'c1', 'running', '/work/b'),
    record('r2', 'c2', 'stopping', '/work/b'),
    record('r3', 'c3', 'stop-unconfirmed-live', '/work/b'),
    record('r4', 'c4', 'stop-unconfirmed-cleanup', '/work/b'),
    record('r5', 'c5', 'queued', '/work/b'),
    record('r6', 'c6', 'stopped', '/work/b'),
  ]
  assert.deepEqual(otherWorkspaceCounts(records), { running: 1, pending: 2 })
  // 只有 stop-unconfirmed-cleanup 的工作区也有数
  assert.deepEqual(otherWorkspaceCounts([records[3]]), { running: 0, pending: 1 })
})

test('同名其他工作区附最短路径后缀;不重名的不附', () => {
  const items = [
    { path: 'a/projects/api/服务', name: '服务' },
    { path: 'b/clients/web/服务', name: '服务' },
    { path: '/uniq/other/部署', name: '部署' },
  ]
  const suffixes = otherWorkspaceSuffixes(items)
  // 去掉作为名称的最后一段后从末尾逐段加长:第一段就够区分
  assert.equal(suffixes.get('a/projects/api/服务'), 'api')
  assert.equal(suffixes.get('b/clients/web/服务'), 'web')
  assert.equal(suffixes.has('/uniq/other/部署'), false)
})

test('同名工作区末段也相同:继续往上取直到能区分', () => {
  const items = [
    { path: '/x/one/api', name: 'api' },
    { path: '/x/two/api', name: 'api' },
  ]
  const suffixes = otherWorkspaceSuffixes(items)
  assert.deepEqual([...suffixes.values()].sort(), ['one', 'two'])
})

test('其他工作区名字优先取宿主快照的 title,没有时退回路径末段', () => {
  assert.equal(otherWorkspaceNameOf({ title: '工作区 B', path: '/work/b' }), '工作区 B')
  assert.equal(otherWorkspaceNameOf({ path: '/work/b' }), 'b')
  assert.equal(otherWorkspaceNameOf({ path: 'C:\\work\\b' }), 'b')
})

test('写盘失败的回滚提示:按错误码取那一句', () => {
  assert.equal(undoTextOf({ code: 'config/externally-modified' }), '配置文件已被外部修改，请重新加载工作区')
  assert.equal(undoTextOf({ code: 'config/corrupted' }), '配置文件损坏')
  assert.equal(undoTextOf({ code: 'config/invalid', parameter: 'taskLabel' }), '补充文件里的 taskLabel 与任务文件对不上，请重新加载工作区后重试')
  assert.match(listText.undo('配置文件损坏'), /本次操作已撤销/)
})

// ---------- 可见性总表第 3 条 ----------

test('第 3 条:未运行的配置未隐藏时显示配置行,隐藏时只有开关打开才显示', () => {
  assert.equal(configRowVisibility({ record: null, config: config('c1') }).show, true)
  assert.equal(configRowVisibility({ record: null, config: config('c1', { hidden: true }) }).show, false)
  assert.equal(configRowVisibility({ record: null, config: config('c1', { hidden: true }), showHidden: true }).show, true)
})

test('第 3 条:活动态与未确认态始终显示,不看隐藏开关', () => {
  for (const state of ['queued', 'building', 'starting', 'restarting', 'running', 'stopping', 'stop-unconfirmed-live', 'stop-unconfirmed-cleanup']) {
    const plan = configRowVisibility({ record: record('r1', 'c1', state), config: config('c1', { hidden: true }), showHidden: false })
    assert.equal(plan.show, true, `${state} 必须显示`)
    assert.equal(plan.hidden, true, '隐藏标记仍在,行上以弱化样式标识')
  }
})

test('第 3 条:已确认终态按隐藏开关取值', () => {
  for (const state of ['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']) {
    assert.equal(configRowVisibility({ record: record('r1', 'c1', state), config: config('c1') }).show, true)
    assert.equal(configRowVisibility({ record: record('r1', 'c1', state), config: config('c1', { hidden: true }) }).show, false)
    assert.equal(configRowVisibility({ record: record('r1', 'c1', state), config: config('c1', { hidden: true }), showHidden: true }).show, true)
  }
})

test('第 0 条前置例外:文件级损坏时配置行与配置存在的已确认终态记录不显示,活动态仍显示', () => {
  const anomaly = ANOMALY.CONFIG_CORRUPTED
  assert.equal(blocksRow({ record: null, anomaly }), true)
  assert.equal(blocksRow({ record: record('r1', 'c1', 'stopped'), anomaly }), true)
  assert.equal(blocksRow({ record: record('r1', 'c1', 'running'), anomaly }), false)
  assert.equal(blocksRow({ record: record('r1', 'c1', 'stop-unconfirmed-live'), anomaly }), false)
  // 普通状态与目标不可访问都不触发例外
  assert.equal(blocksRow({ record: record('r1', 'c1', 'stopped'), anomaly: ANOMALY.NONE }), false)
  assert.equal(blocksRow({ record: null, anomaly: ANOMALY.TARGET_UNREACHABLE }), false)
})

test('第 0 条:迁移失败时全部记录行显示且显示名退回 configId', () => {
  const plan = configRowVisibility({ record: record('r1', 'c1', 'stopped'), config: config('c1', { hidden: true }), anomaly: ANOMALY.MIGRATION_FAILED })
  assert.equal(plan.show, true)
  assert.equal(plan.nameOfRecord, true)
  assert.equal(blocksRow({ record: record('r1', 'c1', 'stopped'), anomaly: ANOMALY.MIGRATION_FAILED }), false)
})

test('第 4 条:其他工作区 running 与两种未确认态始终显示,其余看「显示已停止」', () => {
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'running', '/work/b') }).show, true)
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'stop-unconfirmed-live', '/work/b') }).show, true)
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'stop-unconfirmed-cleanup', '/work/b') }).show, true)
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'queued', '/work/b') }).show, false)
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'stopped', '/work/b') }).show, false)
  assert.equal(otherWorkspaceRowVisibility({ record: record('r1', 'c1', 'stopped', '/work/b'), showStopped: true }).show, true)
})

// ---------- 归属汇总 ----------

test('归属:记录按工作区路径分派,孤儿记录落在已加载工作区之外的记录数组里', () => {
  const plan = listPlanOf({
    loaded: loadedA,
    configs: [config('c1'), config('c2')],
    runs: [record('r1', 'c1', 'running'), record('r9', 'c9', 'stopped'), record('r2', 'c2', 'running', '/work/b')],
    list: listOf(),
  })
  assert.deepEqual(plan.configRows.map((row) => row.config.configId), ['c1', 'c2'])
  assert.equal(plan.configRows[0].record.runId, 'r1')
  assert.equal(plan.configRows[1].record, null, 'c2 没有记录,行是配置行')
  assert.deepEqual(plan.orphans.map((row) => row.record.runId), ['r9'])
  assert.deepEqual(plan.others.map((group) => group.path), ['/work/b'])
  assert.equal(plan.missingCount, 0)
})

test('归属:工作区字段缺失的记录不显示行,计入缺失计数', () => {
  const plan = listPlanOf({
    loaded: loadedA,
    configs: [config('c1')],
    runs: [record('r1', 'c1', 'running'), { runId: 'r2', configId: 'c2', state: 'running' }, { configId: 'c3', state: 'running' }],
    list: listOf(),
  })
  assert.equal(plan.missingCount, 2)
  assert.equal(plan.others.length, 0)
})

test('归属:已加载工作区为空时全部记录都属于其他工作区', () => {
  const plan = listPlanOf({
    loaded: null,
    configs: [],
    runs: [record('r1', 'c1', 'running', '/work/a'), record('r2', 'c2', 'stopped', '/work/b')],
    list: listOf(),
  })
  assert.equal(plan.configRows.length, 0)
  assert.deepEqual(plan.others.map((group) => group.path).sort(), ['/work/a', '/work/b'])
})

test('临时显示:选中的其他工作区已停止记录不看「显示已停止」也出现,且不计入分组头两个数', () => {
  const plan = listPlanOf({
    loaded: { id: 'w-b', path: '/work/b', title: '工作区 B' },
    configs: [],
    runs: [record('r1', 'c1', 'stopped', '/work/a'), record('r2', 'c2', 'stopped', '/work/a')],
    list: listOf(),
    selected: { workspacePath: '/work/a', runId: 'r1', configId: 'c1' },
  })
  const group = plan.others.find((item) => item.path === '/work/a')
  const row = group.records.find((item) => item.record.runId === 'r1')
  assert.equal(row.temp, true, '选中的那条临时显示')
  assert.equal(group.records.find((item) => item.record.runId === 'r2').visible, false, '没选中的那条照常收起')
  assert.deepEqual(group.counts, { running: 0, pending: 0 }, '临时显示的行不计入两个数')
  assert.equal(otherWorkspaceTitle('工作区 A', group.counts), '工作区 A', '两个数都为 0 时标题不带数字')
})

test('临时显示:选中的隐藏配置的已确认终态记录在开关关闭时出现', () => {
  const plan = listPlanOf({
    loaded: loadedA,
    configs: [config('c1', { hidden: true })],
    runs: [record('r1', 'c1', 'stopped')],
    list: listOf({ showHidden: false }),
    selected: { workspacePath: '/work/a', runId: 'r1', configId: 'c1' },
  })
  assert.equal(plan.configRows[0].visible, true)
  assert.equal(plan.configRows[0].temp, true)
})

test('临时显示:选择指着没有记录的隐藏配置时临时显示它的配置行', () => {
  const plan = listPlanOf({
    loaded: loadedA,
    configs: [config('c1', { hidden: true })],
    runs: [],
    list: listOf({ showHidden: false }),
    selected: { workspacePath: '/work/a', runId: null, configId: 'c1' },
  })
  assert.equal(plan.configRows[0].visible, true)
  assert.equal(plan.configRows[0].temp, true)
})

test('临时显示:开关打开后同一行成为普通行,不再临时显示', () => {
  const plan = listPlanOf({
    loaded: loadedA,
    configs: [config('c1', { hidden: true })],
    runs: [record('r1', 'c1', 'stopped')],
    list: listOf({ showHidden: true }),
    selected: { workspacePath: '/work/a', runId: 'r1', configId: 'c1' },
  })
  assert.equal(plan.configRows[0].visible, true)
  assert.equal(plan.configRows[0].temp, false)
})

test('临时显示:临时可见性只对不可见的行成立,分组折叠时要求显示上的展开', () => {
  assert.deepEqual(temporaryVisibility({ normalVisible: true, groupCollapsed: true }), { temp: false, expandGroup: false })
  assert.deepEqual(temporaryVisibility({ normalVisible: false, groupCollapsed: true }), { temp: true, expandGroup: true })
  assert.deepEqual(temporaryVisibility({ normalVisible: false, groupCollapsed: false }), { temp: true, expandGroup: false })
})

// ---------- 分组头 ----------

test('分组头出现条件:数大于 0、开关打开、变回其他工作区且还有记录、选择指向它', () => {
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 1, pending: 0 } }), true)
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 } }), false)
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 }, showStopped: true }), true)
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 }, reverted: true }), true)
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 }, temp: true }), true)
  // 出现过之后归零不消失
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 }, seen: true }), true)
  assert.equal(otherWorkspaceHeaderVisible({ counts: { running: 0, pending: 0 }, seen: false }), false)
})

test('分组头展开当且仅当没有已收起标记;选择带来的临时展开不改标记', () => {
  assert.equal(workspaceExpandedOf({ collapsed: false }), true)
  assert.equal(workspaceExpandedOf({ collapsed: true }), false)
  assert.equal(workspaceExpandedOf({ collapsed: true, temp: true }), true)
})

test('折叠标记只由用户点击写入:初值没有标记,切换一次有标记,再切一次回来', () => {
  let list = createListState()
  assert.equal(list.collapsed.has('/work/b'), false)
  list = { ...list, collapsed: toggledMap(list.collapsed, '/work/b') }
  assert.equal(list.collapsed.get('/work/b'), true)
  list = { ...list, collapsed: toggledMap(list.collapsed, '/work/b') }
  assert.equal(list.collapsed.has('/work/b'), false)
})

test('工作区成为已加载工作区:它的折叠标记作废,归零资格一并清掉', () => {
  let list = listOf({ collapsed: new Map([['/work/b', true]]), zeroOrder: ['/work/b'] })
  list = noteLoaded(list, '/work/b')
  assert.equal(list.collapsed.has('/work/b'), false)
  assert.equal(list.zeroOrder.includes('/work/b'), false)
  assert.equal(list.wasLoaded.has('/work/b'), true, '变回其他工作区时按「还有未清理记录」出现')
})

test('归零收纳:只留最近归零的三个,更早的收进「还有 N 个工作区已全部停止」', () => {
  const zeroOrder = ['/w1', '/w2', '/w3', '/w4', '/w5']
  const split = splitZeroedGroups({ zeroOrder })
  assert.deepEqual(split.keep, ['/w5', '/w4', '/w3'])
  assert.deepEqual(split.collapsed, ['/w2', '/w1'])
  assert.equal(split.hiddenCount, 2)
  assert.equal(listText.stoppedGroups(split.hiddenCount), '还有 2 个工作区已全部停止')
})

test('归零集合每次变化都重算:新归零的进列表,脱离归零的删掉,重新归零排到队尾', () => {
  let list = listOf({ zeroOrder: ['/w1', '/w2', '/w3'] })
  // /w1 又开始运行:脱离归零集合
  list = refreshZeroOrder(list, { zeroed: new Set(['/w2', '/w3']), present: new Set(['/w1', '/w2', '/w3']) })
  assert.deepEqual(list.zeroOrder, ['/w2', '/w3'])
  // /w1 重新归零:按新的归零时刻排到队尾
  list = refreshZeroOrder(list, { zeroed: new Set(['/w1', '/w2', '/w3']), present: new Set(['/w1', '/w2', '/w3']) })
  assert.deepEqual(list.zeroOrder, ['/w2', '/w3', '/w1'])
  assert.deepEqual(splitZeroedGroups({ zeroOrder: list.zeroOrder }).keep, ['/w1', '/w3', '/w2'])
})

// ---------- 按钮表 ----------

const buttons = (state, patch = {}) => menuById(buttonTableOf({ state, gray: grayReasonsOf({}), ...patch }))

test('按钮表:未运行只有「运行」可用,重启与停止置灰', () => {
  const table = buttons('idle')
  assert.equal(table.get('run').enabled, true)
  assert.equal(table.get('restart').enabled, false)
  assert.equal(table.get('stop').enabled, false)
  assert.equal(table.get('run').text, '运行')
})

test('按钮表:运行中「运行」置灰,重启与停止可用;停止处理中停止是强制停止', () => {
  const running = buttons('running')
  assert.deepEqual([running.get('run').enabled, running.get('restart').enabled, running.get('stop').enabled], [false, true, true])
  const stopping = buttons('stopping')
  assert.deepEqual([stopping.get('run').enabled, stopping.get('restart').enabled, stopping.get('stop').enabled], [false, false, true])
  assert.equal(stopping.get('stop').text, '强制停止')
  assert.equal(buttons('stopping', { stopForce: true }).get('stop').text, '强制停止（重试）')
})

test('按钮表:准备中只有停止可用,文案按状态取', () => {
  assert.equal(buttons('queued').get('stop').text, '取消排队')
  assert.equal(buttons('building').get('stop').text, '中断准备')
  assert.equal(buttons('starting').get('stop').text, '中断准备')
  assert.equal(buttons('restarting').get('stop').text, '取消重启')
  assert.equal(buttons('restarting').get('stop').enabled, true)
  assert.deepEqual(buttons('queued').get('run').enabled, false)
})

test('按钮表:两种未确认态各自的出口', () => {
  const live = buttons('stop-unconfirmed-live')
  // 停止未确认态的停止按钮就是「强制停止」这一格,不是「停止」
  assert.equal(live.get('stop').text, '强制停止')
  assert.equal(live.get('stop').enabled, true)
  assert.equal(live.get('run').enabled, false)
  assert.equal(live.get('restart').enabled, false)
  const cleanup = buttons('stop-unconfirmed-cleanup')
  assert.equal(cleanup.get('run').enabled, true)
  assert.equal(cleanup.get('restart').enabled, false)
  assert.equal(cleanup.get('stop').enabled, false)
})

test('按钮表:已确认终态「运行」可用,重启与停止置灰', () => {
  for (const state of ['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']) {
    const table = buttons(state)
    assert.equal(table.get('run').enabled, true, `${state} 的「运行」`)
    assert.equal(table.get('restart').enabled, false)
    assert.equal(table.get('stop').enabled, false)
  }
})

test('按钮表:其他工作区的行「运行」「重启」置灰,停止按按钮表,悬停写明原因', () => {
  // 运行中:停止按钮按按钮表可用,不受工作区归属影响
  const table = menuById(buttonTableOf({ state: 'running', gray: grayReasonsOf({ belongsOther: true }) }))
  assert.equal(table.get('run').enabled, false)
  assert.equal(table.get('restart').enabled, false)
  assert.equal(table.get('run').title, '该记录属于其他工作区')
  assert.equal(table.get('stop').enabled, true)
})

test('按钮表:目标不可访问时悬停先说工作区级的那个', () => {
  const gray = grayReasonsOf({ anomaly: ANOMALY.TARGET_UNREACHABLE, belongsOther: true })
  assert.equal(gray.run, '工作区目录不可访问')
  assert.equal(gray.plan, '工作区目录不可访问')
})

// ---------- 置灰清单 ----------

test('置灰清单:五种状态共用一份,`.vscode` 不可写只少运行、重启、新建、编辑器四项', () => {
  const full = grayReasonsOf({ anomaly: ANOMALY.TARGET_UNREACHABLE })
  assert.equal(full.run, '工作区目录不可访问')
  assert.equal(full.plan, '工作区目录不可访问')
  assert.equal(full.editConfig, '工作区目录不可访问')
  assert.equal(full.newConfig, '工作区目录不可访问')

  const readonly = grayReasonsOf({ anomaly: ANOMALY.NOT_WRITABLE })
  assert.equal(readonly.run, null, '运行与重启不写配置文件,照常可用')
  assert.equal(readonly.newConfig, null, '新建入口照常可点')
  assert.equal(readonly.editConfig, null, '编辑器打得开')
  assert.equal(readonly.plan, '.vscode 目录不可写')
  assert.equal(isNotWritable(ANOMALY.NOT_WRITABLE), true)
  assert.equal(NOT_WRITABLE_STATES.length, 5)
})

test('置灰清单:文件级损坏的悬停按细分原因取那一句', () => {
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.CONFIG_CORRUPTED }).plan, '配置文件损坏')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.MIGRATION_FAILED }).plan, '配置尚未迁移完成')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.MIGRATION_COLLISION }).plan, '配置尚未迁移完成')
})

// ---------- 右键菜单 ----------

test('右键菜单:只留运行、列表整理和标识，不带配置编辑操作', () => {
  const items = rowMenuOf({ kind: 'record', state: 'running', inGroup: true })
  assert.deepEqual(items.map(item => `${item.group}:${item.id}`), [
    'run:run', 'run:restart', 'run:stop',
    'config:manageGroup', 'config:hide',
    'ids:copyConfigId', 'ids:copyRunId',
  ])
})

test('右键菜单:终态记录可彻底清空日志和移到分组，但不能改配置内容', () => {
  const items = menuById(rowMenuOf({ kind: 'record', state: 'stopped', anomaly: ANOMALY.NONE }))
  assert.equal(items.get('run').enabled, true)
  assert.equal(items.get('restart').enabled, false)
  assert.equal(items.get('clear').enabled, true)
  assert.equal(items.get('clear').text, '彻底清空日志')
  assert.equal(items.has('viewLog'), false)
  assert.equal(items.has('editConfig'), false)
  assert.equal(items.has('duplicate'), false)
  assert.equal(items.get('hide').enabled, true)
  assert.equal(items.has('deleteConfig'), false)
  assert.equal(items.get('copyConfigId').enabled, true)
  assert.equal(items.get('copyRunId').enabled, true)
  assert.equal(items.has('openLogDir'), false)
  assert.equal(items.get('manageGroup').enabled, true)
  // 取消隐藏不在面板上
  assert.equal(items.has('unhide'), false)
})

test('右键菜单:配置行没有「重启」可点、没有「清理」、没有「查看日志」与 runId', () => {
  const items = menuById(rowMenuOf({ kind: 'config', state: 'idle', anomaly: ANOMALY.NONE }))
  assert.equal(items.get('run').enabled, true, '隐藏不影响运行')
  assert.equal(items.get('restart').enabled, false)
  assert.equal(items.has('clear'), false, '没有记录时清理项不出现')
  assert.equal(items.has('viewLog'), false)
  assert.equal(items.has('copyRunId'), false)
  assert.equal(items.get('copyConfigId').enabled, true)
  assert.equal(items.has('openLogDir'), false)
})

test('右键菜单:进程内一次性任务只保留复制配置 id，不提供任何写盘或运行操作', () => {
  const items = rowMenuOf({ kind: 'config', state: 'idle', ephemeral: true })
  assert.deepEqual(items.map(item => `${item.group}:${item.id}`), ['ids:copyConfigId'])
})

test('右键菜单:隐藏配置的行(开关开着)「隐藏」不出现', () => {
  const items = menuById(rowMenuOf({ kind: 'record', state: 'running', hidden: true, anomaly: ANOMALY.NONE }))
  assert.equal(items.has('hide'), false)
  assert.equal(items.get('run').enabled, false, '运行中按按钮表')
  assert.equal(items.get('restart').enabled, true)
})

test('右键菜单:孤儿行没有配置级项,只有运行/重启可点并返回配置已删除、记录级项照常', () => {
  const items = menuById(rowMenuOf({ kind: 'orphan', state: 'stopped', anomaly: ANOMALY.NONE }))
  assert.equal(items.get('run').enabled, true)
  assert.equal(items.get('restart').enabled, false)
  assert.equal(items.get('clear').enabled, true)
  assert.equal(items.has('viewLog'), false)
  for (const id of ['editConfig', 'duplicate', 'hide', 'manageGroup', 'deleteConfig', 'copyConfigId']) assert.equal(items.has(id), false, `孤儿行没有 ${id}`)
  assert.equal(items.has('copyRunId'), true)
})

test('右键菜单:孤儿行在目标不可访问态下「运行」置灰,记录级操作照常可用', () => {
  const items = menuById(rowMenuOf({ kind: 'orphan', state: 'stopped', anomaly: ANOMALY.TARGET_UNREACHABLE }))
  assert.equal(items.get('run').enabled, false)
  assert.equal(items.get('run').title, '工作区目录不可访问')
  // 目标不可访问不影响已确认终态的记录清理。
  assert.equal(items.get('clear').enabled, true, '清理是记录级操作,不写工作区配置文件')
  assert.equal(items.has('viewLog'), false)
})

test('右键菜单:其他工作区的行只有记录级项与两个复制标识', () => {
  const items = menuById(rowMenuOf({ kind: 'other', state: 'stopped', belongsOther: true, anomaly: ANOMALY.NONE }))
  assert.equal(items.get('run').enabled, false)
  assert.equal(items.get('restart').enabled, false)
  assert.equal(items.get('clear').enabled, true, '记录级操作按按钮表取值')
  for (const id of ['editConfig', 'duplicate', 'hide', 'deleteConfig']) assert.equal(items.has(id), false)
  assert.equal(items.get('copyConfigId').enabled, true)
})

test('右键菜单:临时显示的行没有任何配置级项', () => {
  const items = menuById(rowMenuOf({ kind: 'record', state: 'stopped', temp: true, anomaly: ANOMALY.NONE }))
  for (const id of ['editConfig', 'duplicate', 'hide', 'manageGroup', 'deleteConfig']) {
    assert.equal(items.has(id), false, `临时行没有 ${id}`)
  }
  assert.equal(items.get('run').enabled, true, '隐藏配置的已确认终态记录在临时行上「运行」可用')
  assert.equal(items.get('clear').enabled, true)
  assert.equal(items.has('viewLog'), false)
})

test('右键菜单:五种不可写状态下配置级项一律置灰且悬停写明原因', () => {
  for (const anomaly of NOT_WRITABLE_STATES) {
    const items = menuById(rowMenuOf({ kind: 'record', state: 'stopped', anomaly }))
    for (const id of ['hide', 'manageGroup']) {
      assert.equal(items.get(id).enabled, false, `${anomaly} 下 ${id} 必须置灰`)
      assert.ok(items.get(id).title)
    }
    for (const id of ['editConfig', 'duplicate', 'deleteConfig']) assert.equal(items.has(id), false)
  }
})

test('分组头右键只有「移除空分组」,有成员时置灰', () => {
  const empty = groupHeaderMenuOf({ members: 0 })
  assert.deepEqual(empty.map((item) => item.id), ['removeEmptyGroup'])
  assert.equal(empty[0].enabled, true)
  assert.equal(groupHeaderMenuOf({ members: 2 })[0].enabled, false)
  assert.equal(listText.menu.removeEmptyGroup, '移除空分组')
})

// ---------- 选择消失表 ----------

test('选择消失表:记录还在,选择不动;配置被删没记录时回到未选中', () => {
  const runs = [record('r1', 'c1', 'stopped')]
  const keep = nextSelection({ workspacePath: '/work/a', runId: 'r1', configId: 'c1', runs, configIds: new Set(['c1']) })
  assert.deepEqual(keep, { workspacePath: '/work/a', runId: 'r1', configId: 'c1' })
  const gone = nextSelection({ workspacePath: '/work/a', runId: 'r1', configId: 'c1', runs: [], configIds: new Set() })
  assert.equal(gone, null)
})

test('选择消失表:记录被清理而配置仍在,回落到配置;孤儿记录被清理后配置也删了回未选中', () => {
  const fallback = nextSelection({ workspacePath: '/work/a', runId: 'r1', configId: 'c1', runs: [], configIds: new Set(['c1']) })
  assert.deepEqual(fallback, { workspacePath: '/work/a', runId: null, configId: 'c1' })
  const orphan = nextSelection({ workspacePath: '/work/a', runId: 'r1', configId: 'c1', runs: [record('r2', 'c1', 'stopped')], configIds: new Set() })
  assert.deepEqual(orphan, { workspacePath: '/work/a', runId: 'r2', configId: 'c1' }, '同 configId 还有未清理记录时切到那条')
})

test('选择消失表:选中的配置被删除,名下有未清理记录切过去,没有回未选中', () => {
  const cut = nextSelection({ workspacePath: '/work/a', runId: null, configId: 'c1', runs: [record('r1', 'c1', 'stopped')], configIds: new Set() })
  assert.deepEqual(cut, { workspacePath: '/work/a', runId: 'r1', configId: 'c1' })
  const none = nextSelection({ workspacePath: '/work/a', runId: null, configId: 'c1', runs: [], configIds: new Set() })
  assert.equal(none, null)
})

test('提示收纳:超过 5 条只留最近 5 条,展开后全给', () => {
  const texts = Array.from({ length: 7 }, (_, i) => `提示 ${i}`)
  const packed = packNotices([{ key: 'notice', texts }])
  assert.equal(packed[0].items.length, 5)
  assert.equal(packed[0].hiddenCount, 2)
  const opened = packNotices([{ key: 'notice', texts }], { expanded: new Map([['notice', true]]) })
  assert.equal(opened[0].items.length, 7)
  assert.equal(opened[0].hiddenCount, 0)
})
