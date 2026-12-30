// 详情区十项纯函数:内容取哪几项、写什么、不成立的项不占位。
// DOM 层面的挂载位置在 client-detail.test.mjs。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  VSCODE_RUN_DIFF_TEXT,
  clearedShownText,
  detailLinesOf,
} from '../src/client-list/detail.js'

const lineOf = (lines, key) => lines.find((line) => line.key === key)?.text ?? null

test('详情区:配置行的第 1、5 项与 VS Code 差异说明', () => {
  const { lines } = detailLinesOf({
    config: { configId: 'c1', label: 'svc' },
    label: 'svc',
    workspace: '/w',
    configId: 'c1',
  })
  assert.equal(lineOf(lines, 'name'), 'svc · 工作区：/w')
  assert.equal(lineOf(lines, 'vscode-diff'), VSCODE_RUN_DIFF_TEXT)
  // 没有记录的配置行不显示徽章、失败、历史、日志路径
  for (const key of ['badge', 'failure', 'history', 'log-path']) {
    assert.equal(lineOf(lines, key), null, `配置行不该有 ${key}`)
  }
})

test('详情区:孤儿记录写「配置已删除」与 configId', () => {
  const { lines } = detailLinesOf({
    record: { runId: 'r1', configId: 'c9', workspace: '/w', state: 'exited', configId: 'c9' },
    config: null,
    label: '旧名（配置已删除）',
    workspace: '/w',
    configDeleted: true,
  })
  assert.match(lineOf(lines, 'deleted-config'), /配置已删除（c9）/)
  assert.equal(lineOf(lines, 'workspace'), null)
})

test('详情区:失败类终态写阶段与原因,全部已确认终态统一追加退出码行', () => {
  const failed = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'failed-exit', failureStage: '退出', failureDetail: '异常退出', exitCode: 3 },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  const text = lineOf(failed, 'failure')
  assert.match(text, /失败阶段：退出/)
  assert.match(text, /异常退出/)
  assert.doesNotMatch(text, /退出码/)
  assert.equal(lineOf(failed, 'exit-code'), '退出码 3')

  const noCode = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'failed-exit', failureStage: '退出', failureDetail: '用户放弃确认，退出未被确认', exitCode: null },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  assert.match(lineOf(noCode, 'failure'), /用户放弃确认/)
  assert.equal(lineOf(noCode, 'exit-code'), '退出码未知（-1）', '未能确认退出时说明未知，不推断为未启动')

  // 非失败终态不写失败原因,但统一追加退出码行
  const ok = detailLinesOf({
    record: { runId: 'r2', configId: 'c1', state: 'exited', exitCode: 0 },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  assert.equal(lineOf(ok, 'failure'), null)
  assert.equal(lineOf(ok, 'exit-code'), '退出码 0')
  // 活动态不提前显示退出码
  const running = detailLinesOf({
    record: { runId: 'r3', configId: 'c1', state: 'running' },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  assert.equal(lineOf(running, 'exit-code'), null)
})

test('详情区:宿主重启丢失本地任务显示已停止与退出码 -1', () => {
  const { lines } = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'stopped', exitCode: -1 },
    label: 'svc',
    config: { configId: 'c1' },
  })
  assert.equal(lineOf(lines, 'badge'), '已停止')
  assert.equal(lineOf(lines, 'failure'), null, '已停止不带失败阶段')
  assert.equal(lineOf(lines, 'exit-code'), '退出码未知（-1）', '退出码字段统一保留 -1')
})

for (const [stage, name] of [['build', '前置构建'], ['beforeRun', '启动前步骤']]) {
  test(`详情区:${name}失败时区分步骤退出码与未启动的主命令`, () => {
    const record = { state: `failed-${stage}`, failureStage: stage, failureDetail: '退出码 1', exitCode: -1 }
    const { lines } = detailLinesOf({ record })
    assert.match(lineOf(lines, 'failure'), new RegExp(`${name}退出码 1`))
    assert.equal(lineOf(lines, 'exit-code'), '主命令未启动，运行退出码未知（-1）')
    assert.equal(record.exitCode, -1, '原始记录仍用协议值')
  })
}

test('详情区:前置构建未报告步骤退出码，不给原始原因补造数字', () => {
  const { lines } = detailLinesOf({ record: { state: 'failed-build', failureStage: 'build', failureDetail: '编译失败' } })
  assert.equal(lineOf(lines, 'failure'), '失败阶段：build；编译失败')
  assert.equal(lineOf(lines, 'exit-code'), '主命令未启动，运行退出码未知（-1）')
})

test('详情区:历史提示有值才显示', () => {
  const withHistory = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'exited', history: '清理未确认，实例标识 I-1' },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  assert.equal(lineOf(withHistory, 'history'), '清理未确认，实例标识 I-1')
  const without = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'exited', history: null },
    label: 'svc',
    config: { configId: 'c1' },
  }).lines
  assert.equal(lineOf(without, 'history'), null)
})

test('详情区:对账提示只取属于这条配置的,目标不可运行原因写出来', () => {
  const lines = detailLinesOf({
    config: { configId: 'c1', label: 'svc', runnable: false, reason: 'target-deleted' },
    label: 'svc',
    workspace: '/w',
    configId: 'c1',
    notes: [
      { type: 'type-fixed', configId: 'c1', label: 'svc' },
      { type: 'renamed', configId: 'c2', configIds: ['c2'], from: 'a', to: 'b' },
      { type: 'rebuilt', configId: 'c1', label: 'svc' },
    ],
  }).lines
  assert.match(lineOf(lines, 'note-type-fixed'), /任务 svc 的类型被改/)
  assert.equal(lineOf(lines, 'note-renamed'), null, '别的配置的提示不显示')
  assert.match(lineOf(lines, 'note-rebuilt'), /任务 svc 缺失，保存该配置可重建/)
  assert.equal(lineOf(lines, 'runnable-reason'), '目标已删除')
})

test('详情区:全局设置损坏时原因行同时显示来源路径', () => {
  const lines = detailLinesOf({
    config: { configId: 'c1', label: 'svc', runnable: false, reason: 'settings-corrupted' },
    label: 'svc', configId: 'c1', workspace: '/w',
    settingsPath: '/isolated/settings.json',
  }).lines
  assert.equal(lineOf(lines, 'runnable-reason'), '全局设置文件损坏；/isolated/settings.json')
})

test('详情区:命令在 VS Code 里被改或被清空的提示', () => {
  const changed = detailLinesOf({
    config: { configId: 'c1', label: 'svc' },
    label: 'svc',
    configId: 'c1',
    notes: [{ type: 'command-changed', configId: 'c1', label: 'svc', reason: 'command-changed', cleared: false }],
  }).lines
  assert.equal(lineOf(changed, 'note-command-changed'), '命令已在 VS Code 中被修改')
  const cleared = detailLinesOf({
    config: { configId: 'c1', label: 'svc', runnable: false, reason: 'command-missing' },
    label: 'svc',
    configId: 'c1',
    notes: [{ type: 'command-changed', configId: 'c1', label: 'svc', reason: 'command-changed', cleared: true }],
  }).lines
  assert.equal(lineOf(cleared, 'note-command-changed'), '命令已在 VS Code 中被清空')
  assert.match(lineOf(cleared, 'runnable-reason'), /启动命令为空/)
})

test('详情区:排队位置、准备步骤、日志写失败、已清空显示、原始日志入口与日志路径', () => {
  const lines = detailLinesOf({
    record: {
      runId: 'r1', configId: 'c1', state: 'building',
      queued: true, queuePosition: 2,
      logWriteFailed: true, logWriteFailedReason: 'ENOSPC',
      logPath: '/tmp/r1.log',
    },
    label: 'svc',
    config: { configId: 'c1' },
    clearedView: true,
    logOpen: { armed: true, pending: false, failure: { reason: 'EACCES' } },
  }).lines
  assert.equal(lineOf(lines, 'queue'), '排队中，排第 2 位')
  assert.match(lineOf(lines, 'prepare'), /正在执行准备步骤/)
  assert.match(lineOf(lines, 'log-write-failed'), /日志写入失败：ENOSPC/)
  assert.equal(lineOf(lines, 'cleared-view'), null, '清空提示只在日志区显示')
  assert.match(lineOf(lines, 'log-path'), /\/tmp\/r1\.log/)
  assert.match(lineOf(lines, 'log-path'), /再点一次打开/)
  assert.match(lineOf(lines, 'log-path'), /上一次打开失败：EACCES/)
})

test('详情区:被拒原因只显示当前选中对象自己的', () => {
  const mine = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'running' },
    label: 'svc',
    config: { configId: 'c1' },
    rejected: { configId: 'c1', text: 'run/conflict：已有活动态记录' },
  }).lines
  assert.equal(lineOf(mine, 'rejected'), 'run/conflict：已有活动态记录')
  const other = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'running' },
    label: 'svc',
    config: { configId: 'c1' },
    rejected: { configId: 'c2', text: 'run/conflict：已有活动态记录' },
  }).lines
  assert.equal(lineOf(other, 'rejected'), null)
})

test('详情区:排队时显示名额被谁占着;自己占着时显示步骤与已用时长', () => {
  const holder = {
    runId: 'r-holder', configId: 'c9', label: '构建服务', phase: 'build', elapsedMs: 125000,
  }
  const waiting = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'queued', queued: true, queuePosition: 2 },
    label: 'svc',
    config: { configId: 'c1' },
    preparing: holder,
  }).lines
  const holderText = lineOf(waiting, 'slot-holder')
  assert.match(holderText, /名额被「构建服务」的 build 占着/)
  assert.match(holderText, /已用 2 分 5 秒/)
  // 自己是持有者时:显示自己的步骤与已用时长,不写「名额被谁占着」
  const own = detailLinesOf({
    record: { runId: 'r-holder', configId: 'c1', state: 'building' },
    label: 'svc',
    config: { configId: 'c1' },
    preparing: holder,
  }).lines
  assert.equal(lineOf(own, 'slot-holder'), null)
  assert.match(lineOf(own, 'prepare'), /正在执行准备步骤/)
  assert.match(lineOf(own, 'prepare'), /已用 2 分 5 秒/)
  // 没人在准备时排队行只有位置
  const idle = detailLinesOf({
    record: { runId: 'r1', configId: 'c1', state: 'queued', queued: true, queuePosition: 1 },
    label: 'svc',
    config: { configId: 'c1' },
    preparing: null,
  }).lines
  assert.equal(lineOf(idle, 'slot-holder'), null)
  assert.equal(lineOf(idle, 'queue'), '排队中，排第 1 位')
})
