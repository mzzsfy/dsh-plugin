// 列表区顶部四类提示的纯函数(需求第 2 节 L31):顺序、分类、去重、损坏时只留一条。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NOTICE_AREA_ORDER, noticeAreasOf } from '../src/client-list/notices.js'
import { readFailureOf } from '../src/client-list/read-failure.js'

const baseState = (patch = {}) => ({
  storeCorrupted: false,
  staleError: null,
  targetUnreachable: false,
  notice: null,
  notes: [],
  unownedTasks: [],
  ...patch,
})

test('四类提示按 异常态 → 计数 → 对账 → 操作反馈 的顺序给', () => {
  const areas = noticeAreasOf({
    state: baseState({
      unownedTasks: ['用户任务'],
      notes: [{ type: 'renamed', configId: 'c1', from: 'a', to: 'b' }],
    }),
    switchNotice: '宿主当前会话已切换，重新加载工作区后生效',
    missingCount: 2,
    feedback: ['本次操作已撤销：写盘失败'],
    readFailure: readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'syntax-error', detail: null }),
  })
  assert.deepEqual(areas.map((area) => area.key), ['anomaly', 'count', 'reconcile', 'feedback'])
  assert.deepEqual(areas.map((area) => area.key), NOTICE_AREA_ORDER)
  assert.equal(areas[0].items[0].text, '读取工作区失败：文件语法错误')
  assert.deepEqual(areas[1].items.map((item) => item.role), ['missing-count', 'unowned-tasks'])
  assert.match(areas[2].items[0].text, /任务 a 已改名为 b/)
  assert.deepEqual(areas[3].items.map((item) => item.text), [
    '宿主当前会话已切换，重新加载工作区后生效',
    '本次操作已撤销：写盘失败',
  ])
})

test('没有内容的类不出现;同类内按文本去重', () => {
  const areas = noticeAreasOf({
    state: baseState(),
    readFailure: readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'syntax-error' }),
  })
  assert.deepEqual(areas.map((area) => area.key), ['anomaly'])
  const withFeedback = noticeAreasOf({ state: baseState(), feedback: ['一样', '别的', '一样'] })
  assert.deepEqual(withFeedback[0].items.map((item) => item.text), ['一样', '别的'])
})

test('全局运行记录损坏时顶部提示区不出现任何提示(列表区只渲染那条错误块:标题、路径、打开所在目录、复制路径),其余提示一律不显示', () => {
  const areas = noticeAreasOf({
    state: baseState({ storeCorrupted: true, staleError: 'x', targetUnreachable: true, unownedTasks: ['a'], notes: [{ type: 'rebuilt', configId: 'c1', label: 'L' }] }),
    switchNotice: '宿主当前会话已切换，重新加载工作区后生效',
    missingCount: 3,
    feedback: ['本次操作已撤销：x'],
  })
  assert.deepEqual(areas, [], '顶部四类提示一条都不显示,错误块由列表区渲染(L82)')
})

test('宿主当前会话没有工作区的提示属于操作反馈类;目标不可访问属于异常态', () => {
  const areas = noticeAreasOf({
    state: baseState({ notice: '宿主当前会话没有工作区' }),
    readFailure: readFailureOf({ anomaly: 'target-unreachable' }),
  })
  assert.deepEqual(areas.map((area) => area.key), ['anomaly', 'feedback'])
  assert.equal(areas[0].items[0].text, '工作区目录不可访问')
  assert.equal(areas[1].items[0].text, '宿主当前会话没有工作区')
})

test('`.vscode` 不可写:没有更严重异常时顶部给一条提示,与损坏或目标不可访问叠加时不显示', () => {
  const areas = noticeAreasOf({ state: baseState({ notWritable: true }) })
  assert.deepEqual(areas.map((area) => area.key), ['anomaly'])
  assert.equal(areas[0].items[0].text, '.vscode 目录不可写，修复后重新加载工作区')
  const withCorrupted = noticeAreasOf({
    state: baseState({ notWritable: true }),
    readFailure: readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'syntax-error' }),
  })
  assert.equal(withCorrupted[0].items.some((item) => item.text.includes('不可写')), false)
  const withUnreachable = noticeAreasOf({
    state: baseState({ notWritable: true, targetUnreachable: true }),
    readFailure: readFailureOf({ anomaly: 'target-unreachable' }),
  })
  assert.equal(withUnreachable[0].items.some((item) => item.text.includes('不可写')), false)
})

test('同时成立的工作区、目标与设置异常分别显示并按优先级排列', () => {
  const base = baseState({ settingsCorrupted: true, targetUnreachable: true })
  const areas = noticeAreasOf({
    state: base,
    readFailure: readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'syntax-error' }),
  })
  assert.deepEqual(areas[0].items.map(item => item.text), ['读取工作区失败：文件语法错误', '全局设置文件损坏'])
  const target = noticeAreasOf({ state: base, readFailure: readFailureOf({ anomaly: 'target-unreachable' }) })
  assert.deepEqual(target[0].items.map(item => item.text), ['工作区目录不可访问', '全局设置文件损坏'])
})
