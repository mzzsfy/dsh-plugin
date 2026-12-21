// 读取失败提示与恢复入口的纯函数(需求第 2 节 L68/L74/L80,第 3 节 L240 的动作表)。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MIGRATION_HINT,
  READ_FAILURE_TITLE,
  TARGET_UNREACHABLE_HINT,
  TARGET_UNREACHABLE_TITLE,
  readFailureOf,
} from '../src/client-list/read-failure.js'

test('读取失败提示:文件级损坏给标题、细分原因与三个固定动作', () => {
  const failure = readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'syntax-error', detail: 'Unexpected token } in JSON at position 12' })
  assert.equal(failure.kind, 'config-corrupted')
  assert.equal(failure.title, READ_FAILURE_TITLE)
  assert.equal(failure.reasonText, '文件语法错误')
  assert.equal(failure.hint, null)
  assert.deepEqual(failure.actions.map((action) => action.label), ['重新解析并重试', '打开两个文件供手动修复', '列出出错的位置和原因'])
  assert.equal(failure.detail, 'Unexpected token } in JSON at position 12')
})

test('读取失败提示:细分原因按 reason 取那一句;未知 reason 不给原因句', () => {
  for (const [reason, text] of [
    ['shape-invalid', '结构不合法'],
    ['order-invalid', '配置顺序字段不合法'],
    ['label-collision', '任务文件里有同名任务'],
    ['version-too-new', '文件版本过新'],
    ['txn-regressed', '事务序号倒退'],
    ['duplicate-entry', '数组里有重复元素'],
    ['storage-path-invalid', '.vscode 位置不能当目录来读'],
  ]) {
    assert.equal(readFailureOf({ anomaly: 'config-corrupted', loadFailure: reason }).reasonText, text, reason)
  }
  assert.equal(readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'unknown-reason' }).reasonText, null)
})

test('读取失败提示:任务文件缺失时第二个动作是重建任务文件,第三个是打开所在目录', () => {
  const failure = readFailureOf({ anomaly: 'config-corrupted', loadFailure: 'tasks-file-missing' })
  assert.deepEqual(failure.actions.map((action) => [action.id, action.label]), [
    ['retry', '重新解析并重试'],
    ['rebuild-tasks', '重建任务文件'],
    ['open-dir', '打开所在目录'],
  ])
})

test('读取失败提示:迁移失败给迁移的文案与指引,动作换成重新执行迁移', () => {
  const failure = readFailureOf({ anomaly: 'migration-failed', loadFailure: 'migration-failed', detail: '旧文件解析不了' })
  assert.equal(failure.kind, 'migration')
  assert.equal(failure.hint, MIGRATION_HINT)
  assert.equal(failure.reasonText, '旧配置迁移失败')
  assert.deepEqual(failure.actions.map((action) => action.label), ['重新执行迁移', '打开两个文件', '列出解析错误'])
  assert.equal(readFailureOf({ anomaly: 'migration-collision', loadFailure: 'migration-collision' }).kind, 'migration')
})

test('读取失败提示:目标不可访问只有提示与指引,不带三个动作', () => {
  const failure = readFailureOf({ anomaly: 'target-unreachable' })
  assert.equal(failure.kind, 'target-unreachable')
  assert.equal(failure.title, TARGET_UNREACHABLE_TITLE)
  assert.equal(failure.hint, TARGET_UNREACHABLE_HINT)
  assert.deepEqual(failure.actions, [])
})

test('读取失败提示:正常态、.vscode 不可写、全局运行记录损坏都不走这一条', () => {
  assert.equal(readFailureOf({ anomaly: 'none' }), null)
  assert.equal(readFailureOf({ anomaly: 'not-writable' }), null)
  assert.equal(readFailureOf({ anomaly: 'store-corrupted' }), null)
})
