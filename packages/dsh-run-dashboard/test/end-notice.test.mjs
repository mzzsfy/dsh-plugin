// 结束提示的纯函数:判据、顺序、收纳与重新读取时的丢弃(需求第 2 节「结束提示」)。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ANOMALY } from '../src/client-list/visibility.js'
import {
  END_NOTICE_KEEP,
  dropEndNotice,
  endNoticeOf,
  endNoticeTextOf,
  endResultOf,
  packEndNotices,
  pruneEndNotices,
  recordEndNotice,
} from '../src/client-list/end-notice.js'

const record = (state, patch = {}) => ({
  runId: 'r1',
  configId: 'c1',
  workspace: '/w',
  state,
  runSeq: 1,
  ...patch,
})

const hidden = { configId: 'c1', label: '构建服务', hidden: true }
const plain = { configId: 'c1', label: '构建服务', hidden: false }

test('结束提示判据:隐藏 + 开关关闭 + 进入已确认终态,给;其余情况不给', () => {
  const giving = endNoticeOf({
    before: record('running'),
    after: record('exited'),
    config: hidden,
    showHidden: false,
    loadedPath: '/w',
  })
  assert.deepEqual(giving, {
    runId: 'r1',
    configId: 'c1',
    label: '构建服务',
    result: 'exited',
    text: '「构建服务」已正常结束',
  })
  // 开关打开:落终态之后行仍然可见,不给
  assert.equal(endNoticeOf({ before: record('running'), after: record('exited'), config: hidden, showHidden: true, loadedPath: '/w' }), null)
  // 没隐藏:落终态之后行仍显示,不给
  assert.equal(endNoticeOf({ before: record('running'), after: record('exited'), config: plain, loadedPath: '/w' }), null)
  // 未确认态 → 已确认终态算「之前可见」
  assert.equal(endNoticeOf({ before: record('stop-unconfirmed-live'), after: record('stopped'), config: hidden, loadedPath: '/w' })?.result, 'stopped')
  // 已经是终态 → 终态:没有「可见变成不可见」的跨越
  assert.equal(endNoticeOf({ before: record('exited'), after: record('exited'), config: hidden, loadedPath: '/w' }), null)
  // 终结不是已确认终态:不给
  assert.equal(endNoticeOf({ before: record('running'), after: record('build'), config: hidden, loadedPath: '/w' }), null)
  // 不属于已加载工作区:不给
  assert.equal(endNoticeOf({ before: record('running', { workspace: '/x' }), after: record('exited', { workspace: '/x' }), config: hidden, loadedPath: '/w' }), null)
  // 从没在面板里见过这条记录(之前不可见):不给
  assert.equal(endNoticeOf({ before: null, after: record('exited'), config: hidden, loadedPath: '/w' }), null)
})

test('结束提示:四种异常态期间不给;目标不可访问照常给', () => {
  for (const anomaly of [ANOMALY.STORE_CORRUPTED, ANOMALY.CONFIG_CORRUPTED, ANOMALY.MIGRATION_FAILED, ANOMALY.MIGRATION_COLLISION]) {
    assert.equal(endNoticeOf({ before: record('running'), after: record('exited'), config: hidden, loadedPath: '/w', anomaly }), null, anomaly)
  }
  assert.ok(endNoticeOf({ before: record('running'), after: record('exited'), config: hidden, loadedPath: '/w', anomaly: ANOMALY.TARGET_UNREACHABLE }) !== null, '目标不可访问照常给')
})

test('结束提示的结果文案:正常结束、失败、已停止', () => {
  assert.equal(endResultOf('exited'), 'exited')
  assert.equal(endResultOf('stopped'), 'stopped')
  for (const state of ['failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']) {
    assert.equal(endResultOf(state), 'failed')
  }
  assert.equal(endNoticeTextOf('服务', 'failed-exit'), '「服务」已失败')
  assert.equal(endNoticeTextOf('服务', 'stopped'), '「服务」已停止')
})

test('结束提示:新提示在最前,同一 runId 不重复;丢弃按 runId', () => {
  const first = { runId: 'r1', text: 'a' }
  const second = { runId: 'r2', text: 'b' }
  let list = recordEndNotice([], first)
  list = recordEndNotice(list, second)
  assert.deepEqual(list.map((item) => item.runId), ['r2', 'r1'], '最新在前')
  list = recordEndNotice(list, { ...second, text: 'b2' })
  assert.deepEqual(list.map((item) => item.runId), ['r2', 'r1'], '同 runId 不重复')
  assert.deepEqual(dropEndNotice(list, 'r2').map((item) => item.runId), ['r1'])
})

test('结束提示:折叠时显示最新三条,其余收进「还有 N 条已结束」;展开时全部显示', () => {
  const list = ['r1', 'r2', 'r3', 'r4', 'r5'].map((runId) => ({ runId, text: runId }))
  const packed = packEndNotices(list)
  assert.equal(END_NOTICE_KEEP, 3)
  assert.deepEqual(packed.shown.map((item) => item.runId), ['r1', 'r2', 'r3'], '最新三条')
  assert.equal(packed.hiddenCount, 2)
  assert.equal(packed.moreText, '还有 2 条已结束')
  assert.equal(packed.lessText, '收起')
  const opened = packEndNotices(list, { expanded: true })
  assert.deepEqual(opened.shown.map((item) => item.runId), ['r1', 'r2', 'r3', 'r4', 'r5'])
  assert.equal(opened.hiddenCount, 0)
  assert.equal(packEndNotices(list.slice(0, 3)).hiddenCount, 0, '三条以内没有收纳条')
})

test('重新读取:只保留仍成立(记录仍在已确认终态且属于已加载工作区)的提示,不补发', () => {
  const notices = [{ runId: 'r1' }, { runId: 'r2' }, { runId: 'r3' }, { runId: 'r4' }]
  const kept = pruneEndNotices(notices, {
    runs: [
      { runId: 'r1', workspace: '/w', state: 'exited' },
      { runId: 'r2', workspace: '/w', state: 'running' },
      { runId: 'r3', workspace: '/x', state: 'exited' },
      { runId: 'r5', workspace: '/w', state: 'exited' },
    ],
    loadedPath: '/w',
  })
  assert.deepEqual(kept.map((item) => item.runId), ['r1'], 'r2 不在终态、r3 不属已加载工作区、r4 已清理、r5 不补发')
})
