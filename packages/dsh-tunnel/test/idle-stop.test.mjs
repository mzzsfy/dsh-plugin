// 空闲自动停用纯逻辑: 阈值换算 / 候选判定 / 调度器生命周期, 不依赖宿主面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'

import {
  createIdleStop, DEFAULT_IDLE_STOP_MINUTES, idleMsOf, idleStopCandidates, idleStopLimitMs,
  IDLE_STOP_MAX, IDLE_SWEEP_MS, MS_PER_MINUTE,
} from '../src/idle-stop.mjs'

const NOW = Date.parse('2026-12-04T00:00:00.000Z')
const at = (minutesAgo) => new Date(NOW - minutesAgo * MS_PER_MINUTE).toISOString()
const rowOf = (overrides = {}) => ({ name: 'a', enabled: true, inflight: 0, lastAccessAt: at(0), ...overrides })

test('阈值换算: 0/越界/非整数关闭, 合法值按分钟折算', () => {
  assert.equal(idleStopLimitMs(DEFAULT_IDLE_STOP_MINUTES), DEFAULT_IDLE_STOP_MINUTES * MS_PER_MINUTE)
  for (const value of [0, -1, IDLE_STOP_MAX + 1, 1.5, Number.NaN, 'abc', undefined]) {
    assert.equal(idleStopLimitMs(value), 0, String(value))
  }
})

test('空闲判定: 缺失/损坏时间戳按刚访问处理, 不误停', () => {
  assert.equal(idleMsOf({}, NOW), 0)
  assert.equal(idleMsOf({ lastAccessAt: 'not-a-date' }, NOW), 0)
  assert.equal(idleMsOf({ lastAccessAt: at(3) }, NOW), 3 * MS_PER_MINUTE)
})

test('候选判定: 到期才停; 停用行与在途 HTTP 请求跳过', () => {
  const limitMs = idleStopLimitMs(DEFAULT_IDLE_STOP_MINUTES)
  const rows = [
    rowOf({ name: 'fresh', lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES - 1) }),
    rowOf({ name: 'due', lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES) }),
    rowOf({ name: 'busy', lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 5), inflight: 1 }),
    rowOf({ name: 'off', enabled: false, lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 5) }),
    rowOf({ name: 'unknown', lastAccessAt: undefined }),
  ]
  const victims = idleStopCandidates(rows, { nowMs: NOW, limitMs })
  assert.deepEqual(victims.map((row) => row.name), ['due'])
  assert.deepEqual(idleStopCandidates(rows, { nowMs: NOW, limitMs: 0 }), [])
})

test('调度器: 按配置阈值停用, 阈值改动即时生效', () => {
  let minutes = DEFAULT_IDLE_STOP_MINUTES
  const rows = [rowOf({ lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 1) })]
  const stopped = []
  const reaper = createIdleStop({ readMinutes: () => minutes, readRows: () => rows, onIdle: (row) => stopped.push(row.name), now: () => NOW, sweepMs: 60 * 1000 })
  try {
    reaper.sweep()
    assert.deepEqual(stopped, ['a'])
    stopped.length = 0
    minutes = 0
    reaper.sweep()
    assert.deepEqual(stopped, [], '0 关闭时不扫描')
    minutes = DEFAULT_IDLE_STOP_MINUTES
    reaper.sweep()
    assert.deepEqual(stopped, ['a'])
  } finally {
    reaper.dispose()
  }
})

test('调度器: 单行停用失败不阻断其它行与后续扫描', () => {
  const rows = [
    rowOf({ name: 'boom', lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 1) }),
    rowOf({ name: 'ok', lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 1) }),
  ]
  const stopped = []
  const reaper = createIdleStop({
    readMinutes: () => DEFAULT_IDLE_STOP_MINUTES,
    readRows: () => rows,
    onIdle: (row) => {
      if (row.name === 'boom') throw new Error('boom')
      stopped.push(row.name)
    },
    now: () => NOW,
    sweepMs: 60 * 1000,
  })
  try {
    reaper.sweep()
    assert.deepEqual(stopped, ['ok'])
    reaper.sweep()
    assert.deepEqual(stopped, ['ok', 'ok'], '失败后扫描器仍在工作')
  } finally {
    reaper.dispose()
  }
})

test('调度器: 定时器按粒度扫描, dispose 后不再触发', () => {
  mock.timers.enable({ apis: ['setInterval'], now: NOW })
  const rows = [rowOf({ lastAccessAt: at(DEFAULT_IDLE_STOP_MINUTES + 1) })]
  let count = 0
  const reaper = createIdleStop({ readMinutes: () => DEFAULT_IDLE_STOP_MINUTES, readRows: () => rows, onIdle: () => { count += 1 }, now: () => NOW })
  try {
    mock.timers.tick(IDLE_SWEEP_MS / 2)
    assert.equal(count, 0, '未到扫描粒度不触发')
    mock.timers.tick(IDLE_SWEEP_MS / 2)
    assert.equal(count, 1)
    reaper.dispose()
    mock.timers.tick(10 * 60 * 1000)
    assert.equal(count, 1, 'dispose 后定时器必须停止')
  } finally {
    reaper.dispose()
    mock.timers.reset()
  }
})