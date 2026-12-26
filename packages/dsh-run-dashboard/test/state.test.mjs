import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ALL_STATES,
  BADGES,
  auxiliaryMarkOf,
  badgeOf,
  countsAsPendingConfirmation,
  countsAsRunning,
  hasFailureMark,
  isActiveOrUnconfirmed,
  isConfirmedTerminal,
  isKnownState,
  isPreparing,
  isTerminal,
  isUnconfirmed,
  leavesConfirmedTerminal,
  terminalStateOf,
} from '../src/lib/state.mjs'

test('状态机:十四种内部状态,八非终态六终态', () => {
  assert.equal(ALL_STATES.length, 14)
  assert.equal(ALL_STATES.filter(isTerminal).length, 6)
  assert.equal(ALL_STATES.filter((s) => !isTerminal(s)).length, 8)
})

test('状态机:十四种状态全部映射到三个徽章,没有一个映射到失败', () => {
  for (const state of ALL_STATES) {
    const badge = badgeOf(state)
    assert.ok([BADGES.PREPARING, BADGES.RUNNING, BADGES.STOPPED].includes(badge), `${state} 徽章非法`)
  }
  assert.equal(badgeOf('stopping'), BADGES.RUNNING)
  assert.equal(badgeOf('stop-unconfirmed-live'), BADGES.RUNNING)
  assert.equal(badgeOf('stop-unconfirmed-cleanup'), BADGES.STOPPED)
  for (const state of ['failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']) {
    assert.equal(badgeOf(state), BADGES.STOPPED, `${state} 该是已停止徽章`)
  }
})

test('状态机:辅助标记只三种状态有', () => {
  assert.equal(auxiliaryMarkOf('stopping'), '停止处理中')
  assert.equal(auxiliaryMarkOf('stop-unconfirmed-live'), '停止未确认')
  assert.equal(auxiliaryMarkOf('stop-unconfirmed-cleanup'), '停止清理未确认')
  assert.equal(auxiliaryMarkOf('running'), null)
  assert.equal(auxiliaryMarkOf('exited'), null)
})

test('状态机:准备中只有四分状态,未确认态两种', () => {
  assert.deepEqual(
    ALL_STATES.filter(isPreparing),
    ['queued', 'building', 'starting', 'restarting'],
  )
  assert.deepEqual(ALL_STATES.filter(isUnconfirmed), ['stop-unconfirmed-live', 'stop-unconfirmed-cleanup'])
})

test('状态机:悬浮球只数 running,不数停止中与 live', () => {
  assert.equal(countsAsRunning('running'), true)
  assert.equal(countsAsRunning('stopping'), false)
  assert.equal(countsAsRunning('stop-unconfirmed-live'), false)
  assert.equal(countsAsRunning('queued'), false)
})

test('状态机:待确认数只数两种未确认态', () => {
  assert.equal(countsAsPendingConfirmation('stop-unconfirmed-live'), true)
  assert.equal(countsAsPendingConfirmation('stop-unconfirmed-cleanup'), true)
  assert.equal(countsAsPendingConfirmation('stopping'), false)
})

test('状态机:失败标记只在四个 failed-* 终态', () => {
  for (const state of ALL_STATES) {
    const expected = ['failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit'].includes(state)
    assert.equal(hasFailureMark(state), expected, state)
  }
})

test('状态机:终态归属以退出码 0 为正常，非 0 与未知均异常', () => {
  // 1 宿主中断最高:即便用户也停过、退出码为 0,也落 failed-exit
  assert.equal(terminalStateOf({ interrupted: true, userStopRequested: true, exitCode: 0 }), 'failed-exit')
  // 2 退出码非 0 异常:用户主动停止也不例外
  assert.equal(terminalStateOf({ userStopRequested: true, exitCode: 1 }), 'failed-exit')
  assert.equal(terminalStateOf({ exitCode: 2 }), 'failed-exit')
  // 未知退出码归一为 UNKNOWN_EXIT_CODE,同样按异常退出
  assert.equal(terminalStateOf({ exitCode: null }), 'failed-exit')
  assert.equal(terminalStateOf({ userStopRequested: true }), 'failed-exit')
  // 3 退出码为 0 的用户主动停止
  assert.equal(terminalStateOf({ userStopRequested: true, exitCode: 0 }), 'stopped')
  // 4 退出码为 0 的进程退出
  assert.equal(terminalStateOf({ exitCode: 0 }), 'exited')
})

test('状态机:活动态或未确认态 = 非终态全体', () => {
  for (const state of ALL_STATES) {
    assert.equal(isActiveOrUnconfirmed(state), !isTerminal(state), state)
  }
})

test('状态机:离开已确认终态的时刻', () => {
  assert.equal(leavesConfirmedTerminal('exited', 'queued'), true)
  assert.equal(leavesConfirmedTerminal('stopped', 'building'), true)
  assert.equal(leavesConfirmedTerminal('exited', 'stop-unconfirmed-cleanup'), true)
  assert.equal(leavesConfirmedTerminal('running', 'stopped'), false)
  assert.equal(leavesConfirmedTerminal(undefined, 'stopped'), false)
})

test('状态机:未知状态名不认', () => {
  assert.equal(isKnownState('running'), true)
  assert.equal(isKnownState('失败'), false)
  assert.equal(isKnownState(null), false)
  assert.equal(isConfirmedTerminal('stop-unconfirmed-cleanup'), false)
})
