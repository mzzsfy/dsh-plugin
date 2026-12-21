// 会话模型与分组归约的行为测试。
//
// 这两层是面板的全部判定来源(目标/已加载工作区、一次读取、行归属、分组排序),
// 所以测的是"给定响应和事件,状态与顺序应当变成什么",不是某个字段长什么样。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  NO_WORKSPACE_NOTICE,
  READ_STEPS,
  applyReadResult,
  beginReload,
  createSessionState,
  hostSwitchNotice,
  loadedRows,
  planTargetRead,
} from '../src/model/session.js'
import { applyRunFrame, readRunsResponse, readScanResponse, storeCorruptedOf, workspaceIdentityOf } from '../src/model/readout.js'
import { reduceSequence, visibleConfigRows } from '../src/model/list.js'
import { endNoticeOf } from '../src/client-list/end-notice.js'

// 身份:后端 /scan 的 workspace 是路径字符串,ID 来自 x-dsh-workspace-id;
// 前端只认这个二元组,所以夹具按 workspaceIdentityOf 的产物形状给
const ws = (id, path) => workspaceIdentityOf({ workspaceId: id, path })
const scanOk = (workspace, extra = {}) => ({ ok: true, corrupted: false, reason: null, workspace, configs: [], groups: [], ...extra })
const record = (runId, workspace, patch = {}) => ({ runId, workspace, state: 'running', ...patch })

test('读取:一次读取固定三步,顺序是 工作区 → 装载 → 校正', () => {
  assert.deepEqual([...READ_STEPS], ['workspace', 'load', 'correct'])
})

test('读取:宿主没有有效工作区时只提示,不读、不对账、不重置', () => {
  const state = { ...createSessionState(), loaded: ws('w1', '/a') }
  assert.equal(planTargetRead({ target: null, loaded: state.loaded }).action, 'keep')
  // 从未装载过工作区:跳过读取,列表保持空
  assert.equal(planTargetRead({ target: null, loaded: null }).action, 'skip')
  assert.equal(planTargetRead({ target: ws('w2', '/b'), loaded: state.loaded }).action, 'read')
})

test('读取:成功的读取把目标与已加载工作区一起换成这一次读到的那个', () => {
  const state = { ...createSessionState(), loaded: ws('w1', '/a'), target: ws('w2', '/b') }
  const next = applyReadResult(state, {
    target: ws('w2', '/b'),
    scan: scanOk(ws('w2', '/b'), { configs: [{ configId: 'c1' }], groups: [{ name: 'g1', configIds: ['c1'] }] }),
    runs: { ok: true, corrupted: false, runs: [record('r1', '/b')] },
  })
  assert.equal(next.loaded.id, 'w2')
  assert.equal(next.target.id, 'w2')
  assert.equal(next.configs.length, 1)
  assert.equal(next.loadState, 'ok')
  assert.equal(next.staleError, null)
})

test('读取:.vscode 不可写由成功读取的 writable 维护,下一次可写的成功读取清除', () => {
  const state = { ...createSessionState(), loaded: ws('w1', '/a'), target: ws('w1', '/a') }
  const locked = applyReadResult(state, {
    target: ws('w1', '/a'),
    scan: scanOk(ws('w1', '/a'), { writable: false }),
    runs: { ok: true, corrupted: false, runs: [] },
  })
  assert.equal(locked.notWritable, true)
  assert.equal(locked.loadState, 'ok', '不可写不是损坏态')
  // 缺省 writable 按可写;可写的一次成功读取把置灰态清掉
  const unlocked = applyReadResult(locked, {
    target: ws('w1', '/a'),
    scan: scanOk(ws('w1', '/a')),
    runs: { ok: true, corrupted: false, runs: [] },
  })
  assert.equal(unlocked.notWritable, false)
  // 读取失败不清除上一次可写/不可写的结论(下一次成功的读取才作数)
  const failed = applyReadResult(locked, {
    target: ws('w1', '/a'),
    scan: { ok: false, corrupted: true, reason: 'syntax-error', detail: null, workspace: null, configs: [], groups: [] },
    runs: { ok: true, corrupted: false, runs: [] },
  })
  assert.equal(failed.notWritable, true)
})

test('读取:scan 响应里的 writable 原样解包,缺省按可写', () => {
  assert.equal(readScanResponse({ ok: true, workspace: '/a', configs: [], groups: [], writable: false }, { workspaceId: 'w1' }).writable, false)
  assert.equal(readScanResponse({ ok: true, workspace: '/a', configs: [], groups: [] }, { workspaceId: 'w1' }).writable, true)
})

test('读取:读取失败保留已加载工作区与列表,只挂读取失败提示', () => {
  const loaded = ws('w1', '/a')
  const state = {
    ...createSessionState(),
    loaded,
    target: loaded,
    configs: [{ configId: 'c1' }],
    runs: [record('r1', '/a')],
    runsLoaded: true,
  }
  const next = applyReadResult(state, {
    target: ws('w2', '/b'),
    scan: { ok: false, corrupted: false, reason: 'workspace/unavailable', workspace: null, configs: [], groups: [] },
    runs: { ok: false, corrupted: false, reason: 'shape' },
  })
  assert.equal(next.loaded.path, '/a', '已加载工作区不动')
  assert.equal(next.configs.length, 1, '配置保留')
  assert.equal(next.runs.length, 1, '记录保留')
  assert.equal(next.staleError, 'workspace/unavailable')
  assert.equal(next.targetUnreachable, true)
})

test('读取:全局记录损坏是独立错误,不清空列表也不当成配置损坏', () => {
  const corrupt = { ok: false, code: 'store/corrupted', path: '/data/runs.json' }
  const runs = readRunsResponse(corrupt)
  assert.equal(runs.corrupted, true)
  assert.equal(runs.storePath, '/data/runs.json')
  const state = { ...createSessionState(), loaded: ws('w1', '/a'), runs: [record('r1', '/a')], runsLoaded: true }
  const next = applyReadResult(state, { target: ws('w1', '/a'), scan: scanOk(ws('w1', '/a')), runs })
  assert.equal(next.storeCorrupted, true)
  assert.equal(next.runs.length, 1, '记录损坏不清空已显示的列表')
  assert.equal(next.loadState, 'ok', '配置那一路没有损坏')
  // 别的 store 的损坏不归运行记录管
  assert.equal(storeCorruptedOf({ ok: false, code: 'store/corrupted', store: 'configs' }), null)
})

test('记录:一般失败与畸形数组都不覆盖已有区间,只有真成功才换列表', () => {
  // 网络失败被折叠成 ok:false 的响应体:不能当成「成功但没有记录」
  const network = readRunsResponse({ ok: false, code: 'network', reason: 'fetch failed' })
  assert.equal(network.ok, false)
  assert.equal(network.runs, null, '失败时不给空数组')
  assert.equal(network.corrupted, false)
  assert.equal(readRunsResponse({ ok: false, code: 'workspace/unavailable' }).ok, false)
  // 成功但 runs 不是数组:契约变了,同样不覆盖
  assert.equal(readRunsResponse({ ok: true, runs: null }).ok, false)
  assert.equal(readRunsResponse({ ok: true }).ok, false)
  assert.equal(readRunsResponse([]).ok, false)
  // 真成功才换列表;畸形行丢掉,不影响其余行
  const ok = readRunsResponse({ ok: true, runs: [{ runId: 'r1', workspace: '/a' }, { nope: 1 }] })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.runs.map((row) => row.runId), ['r1'])
})

test('记录:损坏但没带 path 也仍然是损坏,不当成失败以外的别的东西', () => {
  const corrupt = readRunsResponse({ ok: false, code: 'store/corrupted' })
  assert.equal(corrupt.corrupted, true)
  assert.equal(corrupt.runs, null)
  assert.equal(corrupt.storePath, '')
})

test('设置读取损坏及恢复：路径随独立设置状态更新并被清除', () => {
  const failed = applyReadResult(createSessionState(), {
    target: null, runs: null,
    scan: { ok: false, settingsCorrupted: true, settingsPath: '/isolated/settings.json' },
  })
  assert.equal(failed.settingsCorrupted, true)
  assert.equal(failed.settingsPath, '/isolated/settings.json')
  const repaired = applyReadResult(failed, {
    target: null, runs: null,
    scan: { ok: false, settingsCorrupted: false },
  })
  assert.equal(repaired.settingsCorrupted, false)
  assert.equal(repaired.settingsPath, null)
})

test('终态可见性：隐藏配置消失给提示，展示隐藏或普通配置不给', () => {
  const before = record('r-loop', '/a', { state: 'running' })
  const after = record('r-loop', '/a', { state: 'stopped' })
  const config = { configId: 'c-not-loaded', label: '隐藏任务', hidden: true }
  assert.ok(endNoticeOf({ before, after, config, loadedPath: '/a' })?.runId === 'r-loop', '隐藏配置落终态时按实际隐藏标记提示')
  assert.equal(endNoticeOf({ before, after, config, loadedPath: '/a', showHidden: true }), null, '已打开隐藏行时不提示消失')
  const ordinary = { ...config, hidden: false }
  assert.equal(endNoticeOf({ before, after, config: ordinary, loadedPath: '/a' }), null, '普通配置落终态仍可见')
})

test('记录:失败并入会话状态时保留上一次的区间', () => {
  const state = { ...createSessionState(), loaded: ws('w1', '/a'), runs: [record('r1', '/a')], runsLoaded: true }
  const next = applyReadResult(state, { target: ws('w1', '/a'), scan: scanOk(ws('w1', '/a')), runs: readRunsResponse({ ok: false, code: 'network' }) })
  assert.deepEqual(next.runs.map((row) => row.runId), ['r1'], '失败不清空')
  const corrupted = applyReadResult(state, { target: ws('w1', '/a'), scan: scanOk(ws('w1', '/a')), runs: readRunsResponse({ ok: false, code: 'store/corrupted' }) })
  assert.deepEqual(corrupted.runs.map((row) => row.runId), ['r1'], '损坏也不清空')
  assert.equal(corrupted.storeCorrupted, true)
})

test('记录:名额持有者解包成形状,不认识的给 null 并并入会话状态', () => {
  const ok = readRunsResponse({
    ok: true,
    runs: [],
    preparing: { runId: 'r-holder', configId: 'c9', workspace: '/b', label: '构建服务', phase: 'build', elapsedMs: 4200 },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.preparing, { runId: 'r-holder', configId: 'c9', workspace: '/b', label: '构建服务', phase: 'build', elapsedMs: 4200 })
  // 缺字段 / 不是对象:不占位
  assert.equal(readRunsResponse({ ok: true, runs: [], preparing: { runId: 'r1' } }).preparing, null)
  assert.equal(readRunsResponse({ ok: true, runs: [], preparing: 'x' }).preparing, null)
  assert.equal(readRunsResponse({ ok: true, runs: [], preparing: null }).preparing, null)
  // elapsedMs 不认识时归 0,label 缺时退回 configId
  const bare = readRunsResponse({ ok: true, runs: [], preparing: { runId: 'r1', configId: 'c1', phase: 'build' } })
  assert.equal(bare.preparing.label, 'c1')
  assert.equal(bare.preparing.elapsedMs, 0)
  // 并入会话状态
  const state = { ...createSessionState(), loaded: ws('w1', '/a'), runs: [record('r1', '/a')], runsLoaded: true }
  const next = applyReadResult(state, { target: ws('w1', '/a'), scan: scanOk(ws('w1', '/a')), runs: ok })
  assert.deepEqual(next.preparing, ok.preparing)
  const gone = applyReadResult(state, { target: ws('w1', '/a'), scan: scanOk(ws('w1', '/a')), runs: readRunsResponse({ ok: true, runs: [] }) })
  assert.equal(gone.preparing, null, '没人在准备时清掉')
})

test('身份:只认宿主给的 workspaceId,缺 ID 的身份不可用,不拿路径冒充', () => {
  assert.equal(workspaceIdentityOf({ path: '/a' }), null)
  assert.equal(workspaceIdentityOf({ workspaceId: 'w1', path: '/a' }).id, 'w1')
  // 缺 path 时退回 title,仍然算可用身份
  assert.equal(workspaceIdentityOf({ workspaceId: 'w1', title: '/a' }).path, '/a')
  const scan = readScanResponse({ ok: true, configs: [], groups: [] })
  assert.equal(scan.workspace, null)
  assert.equal(scan.identityMissing, true)
})

test('归属:行归属按已加载工作区的路径判定,目标切走不影响当前列表', () => {
  const loaded = ws('w1', '/a')
  const state = {
    ...createSessionState(),
    loaded,
    target: ws('w2', '/b'),
    configs: [{ configId: 'c1', workspace: '/a' }, { configId: 'c2', workspace: '/b' }],
    runs: [record('r1', '/a'), record('r2', '/b')],
  }
  const rows = loadedRows(state)
  assert.deepEqual(rows.configs.map((config) => config.configId), ['c1'])
  assert.deepEqual(rows.runs.map((item) => item.runId), ['r1'])
})

test('宿主切换:只提示不切换,重新加载后才生效', () => {
  const state = { ...createSessionState(), loaded: ws('w1', '/a') }
  const notice = hostSwitchNotice({ state, hostWorkspace: ws('w2', '/b') })
  assert.equal(typeof notice, 'string')
  assert.equal(hostSwitchNotice({ state, hostWorkspace: ws('w1', '/a') }), null)
  // 没有有效工作区时不给这一条:换成 applyReadResult 写的「没有工作区」提示
  assert.equal(hostSwitchNotice({ state, hostWorkspace: null }), null)
  const reloading = beginReload(state, ws('w2', '/b'))
  assert.equal(reloading.loaded.path, '/a', '重新加载开始时已加载工作区仍是旧的')
  assert.equal(reloading.notice, null)
})

// r24 L33:已有目标后宿主切到没有工作区的会话,点「重新加载工作区」或收起再展开,
// 三步全部跳过、只显示「宿主当前会话没有工作区」,列表内容一个字段都不动。
test('读取:宿主切到没有工作区的会话后重新加载,只写提示、不动列表', () => {
  const loaded = ws('w1', '/a')
  const state = {
    ...createSessionState(),
    loaded,
    target: loaded,
    configs: [{ configId: 'c1' }, { configId: 'c2' }],
    groups: [{ name: 'g1', configIds: ['c1'] }],
    revision: 7,
    runs: [record('r1', '/a'), record('r2', '/a', { state: 'stopped' })],
    runsLoaded: true,
    loadState: 'ok',
  }
  // 第 1 步拿到 no-workspace,第 2 步没有任何读取结果
  assert.equal(planTargetRead({ target: null, loaded: state.loaded }).action, 'keep')
  const next = applyReadResult(state, { target: null, scan: null, runs: null })
  assert.equal(next.notice, NO_WORKSPACE_NOTICE)
  assert.equal(next.notice, '宿主当前会话没有工作区', '文案按 r24 原文')
  assert.deepEqual(next.configs, state.configs, '列表内容原样保留')
  assert.deepEqual(next.groups, state.groups, '分组原样保留')
  assert.deepEqual(next.runs, state.runs, '运行记录原样保留')
  assert.equal(next.loaded.id, 'w1', '已加载工作区不变,不接受空工作区覆盖')
  assert.equal(next.target.id, 'w1', '目标工作区也不变')
  assert.equal(next.revision, 7)
  assert.equal(next.storeCorrupted, false)
})

test('读取:首次展开就没有工作区时跳读,同样给出这一句提示', () => {
  const state = createSessionState()
  assert.equal(planTargetRead({ target: null, loaded: null }).action, 'skip')
  const next = applyReadResult(state, { target: null, scan: null, runs: null })
  assert.equal(next.notice, NO_WORKSPACE_NOTICE)
  assert.equal(next.loaded, null, '仍然没有已加载工作区')
  assert.deepEqual(next.configs, [])
})

// 需求矩阵 ACC-WS-38 / L77:宿主切到无工作区不改变目标不可访问状态;
// 屏上的列表与已加载工作区原样不动,提示与异常态提示各占一行(L31)
test('读取:切换无工作区(scan 为 null)时,已加载工作区下 targetUnreachable 保持为真,列表与已加载工作区不动;从未加载过时不置真', () => {
  const loaded = ws('w1', '/a')
  const state = {
    ...createSessionState(),
    loaded,
    target: loaded,
    configs: [{ configId: 'c1' }, { configId: 'c2' }],
    groups: [{ name: 'g1', configIds: ['c1'] }],
    revision: 7,
    targetUnreachable: true,
    loadFailure: 'workspace/unavailable',
  }
  const kept = applyReadResult(state, { target: null, scan: null, runs: null })
  assert.equal(kept.targetUnreachable, true, '需求 L77:标记保持,不被无工作区清除')
  assert.equal(kept.loaded.id, 'w1', '已加载工作区不变')
  assert.deepEqual(kept.configs, state.configs, '列表原样不动')
  assert.deepEqual(kept.groups, state.groups)
  assert.equal(kept.revision, 7)
  assert.equal(kept.notice, NO_WORKSPACE_NOTICE, '提示照常写进提示区')
  // 从未加载过:标记无处着落,不置真也不保留
  const fresh = applyReadResult({ ...createSessionState(), targetUnreachable: true }, { target: null, scan: null, runs: null })
  assert.equal(fresh.loaded, null)
  assert.equal(fresh.targetUnreachable, false)
  assert.equal(fresh.notice, NO_WORKSPACE_NOTICE)
})

// 需求 L77:宿主给出的没有有效工作区时,已加载工作区不变、目标不可访问标记保持、列表原样不动;
// 「没有工作区」这句提示按 L31 属操作反馈类,与不可访问的异常态提示各占一行,所以两者并存
test('读取:没有工作区的提示不叠加读取失败提示,但保持目标不可访问标记', () => {
  const loaded = ws('w1', '/a')
  const failed = {
    ...createSessionState(),
    loaded,
    configs: [{ configId: 'c1' }],
    staleError: 'workspace/unavailable',
    targetUnreachable: true,
  }
  const noWorkspace = applyReadResult(failed, { target: null, scan: null, runs: null })
  assert.equal(noWorkspace.notice, NO_WORKSPACE_NOTICE)
  assert.equal(noWorkspace.staleError, null, '没有工作区不是读取失败,不叠加读取失败提示')
  assert.equal(noWorkspace.targetUnreachable, true, '需求 L77:标记保持,不是清除')
  assert.deepEqual(noWorkspace.configs, failed.configs, '列表照旧')

  // 下一次读取成功才清除标记与提示
  const recovered = applyReadResult(noWorkspace, {
    target: loaded,
    scan: scanOk(loaded, { configs: [{ configId: 'c1' }, { configId: 'c2' }] }),
    runs: { ok: true, corrupted: false, runs: [] },
  })
  assert.equal(recovered.notice, null, '读取成功之后提示清掉')
  assert.equal(recovered.targetUnreachable, false, '下一次成功的读取清除标记')
  assert.equal(recovered.configs.length, 2)
})

test('序列:未分组配置与分组按键混排,组的键取全部现存成员最小 order', () => {
  const configs = [
    { configId: 'c1', order: 2000, group: '组一' },
    { configId: 'c2', order: 1000, group: null },
    { configId: 'c3', order: 3000, group: '组一' },
    { configId: 'c4', order: 1500, group: '组二' },
  ]
  const groups = [
    { name: '组一', createdSeq: 1 },
    { name: '组二', createdSeq: 2 },
  ]
  const units = reduceSequence({ configs, groups })
  // 未分组 c2(1000) → 组二(1500) → 组一(成员最小 2000)
  assert.deepEqual(units.map((unit) => (unit.kind === 'config' ? unit.configId : unit.group)), ['c2', '组二', '组一'])
})

test('序列:零成员分组的键是它自己的 lastOrder,从未有过成员的排最前', () => {
  const configs = [{ configId: 'c1', order: 2000, group: null }]
  const groups = [
    { name: '空组有位置', lastOrder: 1000, createdSeq: 2 },
    { name: '从未有成员', lastOrder: null, createdSeq: 3 },
    { name: '另一个新组', lastOrder: null, createdSeq: 1 },
  ]
  const units = reduceSequence({ configs, groups })
  assert.deepEqual(
    units.map((unit) => (unit.kind === 'config' ? unit.configId : unit.group)),
    // 从未有过成员的两个排最前,按创建先后;然后是 lastOrder=1000 的空组;最后是键 2000 的配置
    ['另一个新组', '从未有成员', '空组有位置', 'c1'],
  )
})

test('序列:键相同时配置在前,同类之间按字典序,组内也按 configId 兜底', () => {
  const configs = [
    { configId: 'b', order: 1000, group: null },
    { configId: 'a', order: 1000, group: null },
    { configId: 'z', order: 1000, group: '同键组一' },
    { configId: 'y', order: 1000, group: '同键组一' },
  ]
  const groups = [
    { name: '同键组二', lastOrder: null, createdSeq: 1 },
    { name: '同键组一', createdSeq: 2 },
  ]
  const units = reduceSequence({ configs, groups })
  assert.equal(units[0].group, '同键组二', '从未有过成员的组排最前')
  assert.deepEqual(units.slice(1).map((unit) => (unit.kind === 'config' ? unit.configId : unit.group)), ['a', 'b', '同键组一'])
  // 组内 order 相同按 configId 字典序
  assert.deepEqual(units.at(-1).members.map((config) => config.configId), ['y', 'z'])
})

test('序列:隐藏配置的 order 照常参与计算,孤儿行不进序列', () => {
  const configs = [
    { configId: 'hidden-min', order: 500, group: '组一', hidden: true },
    { configId: 'c2', order: 1000, group: null },
  ]
  const groups = [{ name: '组一', createdSeq: 1 }]
  const units = reduceSequence({ configs, groups })
  // 组的键是 500,比未分组的 1000 还小:隐藏不影响排序
  assert.deepEqual(units.map((unit) => (unit.kind === 'config' ? unit.configId : unit.group)), ['组一', 'c2'])
  // 归零分组头的那条孤儿记录不属于任何单元:传进来的 configs 里没有它,序列里也不会凭空出现
  assert.equal(units.some((unit) => unit.kind === 'config' && unit.configId === 'orphan'), false)
})

test('序列:折叠的分组不展开成员行,展开才出现', () => {
  const configs = [
    { configId: 'c1', order: 1000, group: '组一' },
    { configId: 'c2', order: 2000, group: '组一' },
  ]
  const open = reduceSequence({ configs, groups: [{ name: '组一', collapsed: false }] })
  assert.deepEqual(visibleConfigRows(open).map((row) => row.configId), ['c1', 'c2'])
  const closed = reduceSequence({ configs, groups: [{ name: '组一', collapsed: true }] })
  assert.deepEqual(visibleConfigRows(closed).map((row) => row.configId), [])
})

test('序列:同一批数据无论输入顺序怎么变,排出来都一样', () => {
  const configs = [
    { configId: 'a', order: 1000, group: null },
    { configId: 'b', order: 1000, group: null },
    { configId: 'c', order: 3000, group: 'g' },
  ]
  const groups = [{ name: 'g', createdSeq: 1 }]
  const first = reduceSequence({ configs, groups })
  const second = reduceSequence({ configs: [...configs].reverse(), groups })
  assert.deepEqual(second, first)
})

test('全局订阅:状态帧新增记录,同代次更新并入,旧代次晚到帧丢弃', () => {
  const frame = (runId, runSeq, patch = {}) => ({ kind: 'state', runId, runSeq, configId: 'c1', state: 'running', ...patch })
  const added = applyRunFrame([], frame('r1', 1))
  assert.equal(added.length, 1, '新记录入列')
  assert.equal(added[0].kind, undefined, 'kind 是传输层字段,不进记录')

  const updated = applyRunFrame(added, frame('r1', 1, { state: 'exited' }))
  assert.equal(updated[0].state, 'exited', '同代次按帧更新')
  assert.equal(updated[0].configId, 'c1', '未提到的字段保留')

  const newer = applyRunFrame(updated, frame('r1', 2, { state: 'running' }))
  const stale = applyRunFrame(newer, frame('r1', 1, { state: 'exited' }))
  assert.equal(stale[0].runSeq, 2, '旧代次晚到帧不改记录')
  assert.equal(stale[0].state, 'running')
})

test('全局订阅:终结帧按原因删除或保留记录', () => {
  const runs = [{ runId: 'r1', runSeq: 1, state: 'running' }]
  for (const reason of ['cleared', 'cancelled', 'interrupted']) {
    assert.deepEqual(applyRunFrame(runs, { kind: 'end', runId: 'r1', runSeq: 1, reason }), [], `${reason} 删记录`)
  }
  for (const reason of ['failed-exit', 'abandoned']) {
    assert.equal(applyRunFrame(runs, { kind: 'end', runId: 'r1', runSeq: 1, reason }).length, 1, `${reason} 保留记录`)
  }
  assert.equal(applyRunFrame(runs, { kind: 'end', runId: 'r1', runSeq: 2, reason: 'cleared' }).length, 1, '别的代次终结帧不动这一代')
})

test('全局订阅:身份不合法的帧整帧丢弃', () => {
  const runs = [{ runId: 'r1', runSeq: 1, state: 'running' }]
  assert.deepEqual(applyRunFrame(runs, null), runs)
  assert.deepEqual(applyRunFrame(runs, 'text'), runs)
  assert.deepEqual(applyRunFrame(runs, { kind: 'state', runSeq: 1, state: 'exited' }), runs, '没有 runId')
  assert.deepEqual(applyRunFrame(runs, { kind: 'state', runId: 'r1', runSeq: 0, state: 'exited' }), runs, 'runSeq 不是正整数')
  assert.deepEqual(applyRunFrame(runs, { kind: 'state', runId: 'r1', runSeq: 1.5, state: 'exited' }), runs, 'runSeq 非整数')
  assert.deepEqual(applyRunFrame(runs, { kind: 'output', runId: 'r1', runSeq: 1 }), runs, '未知帧种不动列表')
})

test('读取:配置损坏与工作区不可访问分开,code 决定哪一档,详情与路径原样带出', () => {
  const corrupt = readScanResponse({
    ok: false,
    code: 'config/corrupted',
    reason: 'syntax-error',
    detail: 'Unexpected token } in JSON at position 12',
    workspace: '/a',
    tasksPath: '/a/.vscode/tasks.json',
    supplementPath: '/a/.vscode/dsh-tasks.json',
    legacyPath: '/a/.dsh/run/configs.json',
  })
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.corrupted, true, 'config/corrupted 是配置损坏那一档')
  assert.equal(corrupt.reason, 'syntax-error')
  assert.equal(corrupt.detail, 'Unexpected token } in JSON at position 12')
  assert.deepEqual(corrupt.paths, {
    workspace: '/a',
    tasks: '/a/.vscode/tasks.json',
    supplement: '/a/.vscode/dsh-tasks.json',
    legacy: '/a/.dsh/run/configs.json',
  })
  const unavailable = readScanResponse({ ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' })
  assert.equal(unavailable.corrupted, false, '工作区不可访问不是配置损坏')
  assert.equal(unavailable.reason, 'directory-unreadable')
})

test('读取:配置损坏进文件级损坏那一档而不是目标不可访问', () => {
  const loaded = ws('w1', '/a')
  const state = { ...createSessionState(), loaded, target: loaded, configs: [{ configId: 'c1' }], runsLoaded: true }
  const next = applyReadResult(state, {
    target: loaded,
    scan: readScanResponse({ ok: false, code: 'config/corrupted', reason: 'syntax-error', detail: '坏在第 3 行', workspace: '/a', tasksPath: '/a/.vscode/tasks.json' }),
    runs: { ok: true, corrupted: false, runs: [] },
  })
  assert.equal(next.targetUnreachable, false, '不当成目标不可访问')
  assert.equal(next.loadState, 'config-corrupted')
  assert.equal(next.loadFailure, 'syntax-error')
  assert.equal(next.loadDetail, '坏在第 3 行')
  assert.equal(next.loadPaths?.tasks, '/a/.vscode/tasks.json')
  assert.equal(next.loaded.path, '/a', '已加载工作区不动')
  assert.equal(next.configs.length, 1, '列表保留')
})
