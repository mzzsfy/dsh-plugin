// ACC-WS-95:全局运行记录损坏时「新建配置」的悬停文案(需求第 2 节 L82)。
//
// 新建只写配置文件,但新配置的记录要写进读不出来的运行记录,所以置灰的新建入口单独一句悬停;
// 其余入口(运行、重启、计划类操作、配置编辑器入口)仍按通用那一句,不被顺便改掉。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { STORE_CORRUPTED_NEW_CONFIG_TITLE, buttonTableOf, grayReasonsOf, rowMenuOf } from '../src/client-list/menu.js'
import { ANOMALY } from '../src/client-list/visibility.js'

const NEW_CONFIG_TITLE = '运行记录文件损坏，修复后重新加载再新建'

test('ACC-WS-95:全局运行记录损坏时新建入口的悬停是修复后重新加载再新建', () => {
  assert.equal(STORE_CORRUPTED_NEW_CONFIG_TITLE, NEW_CONFIG_TITLE)
  const gray = grayReasonsOf({ anomaly: ANOMALY.STORE_CORRUPTED })
  assert.equal(gray.newConfig, NEW_CONFIG_TITLE)
})

test('ACC-WS-95:全局运行记录损坏不改其余入口的悬停', () => {
  const gray = grayReasonsOf({ anomaly: ANOMALY.STORE_CORRUPTED })
  assert.equal(gray.record, null)
  assert.equal(gray.run, '运行记录文件损坏')
  assert.equal(gray.restart, '运行记录文件损坏')
  assert.equal(gray.editConfig, '运行记录文件损坏')
  // 记录损坏不是「工作区不可写」的五种之一:计划类操作不在同一张置灰清单里
  assert.equal(gray.plan, null)

  // 按钮表的运行、重启仍取通用那一句
  const buttons = new Map(buttonTableOf({ state: 'idle', gray }).map((item) => [item.id, item]))
  assert.equal(buttons.get('run').enabled, false)
  assert.equal(buttons.get('run').title, '运行记录文件损坏')
  assert.equal(buttons.get('restart').title, '运行记录文件损坏')

  // 编辑入口沿用顶部置灰原因，不在行菜单中提供新建
  const items = new Map(rowMenuOf({ kind: 'config', state: 'idle', anomaly: ANOMALY.STORE_CORRUPTED }).map((item) => [item.id, item]))
  assert.equal(items.get('editConfig').enabled, false)
  assert.equal(items.get('editConfig').title, '运行记录文件损坏')
  assert.equal(items.has('newConfig'), false)
})

test('ACC-WS-95:其它异常态的新建悬停不变,`.vscode` 不可写时新建可用', () => {
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.CONFIG_CORRUPTED }).newConfig, '配置文件损坏')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.MIGRATION_FAILED }).newConfig, '配置尚未迁移完成')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.MIGRATION_COLLISION }).newConfig, '配置尚未迁移完成')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.TARGET_UNREACHABLE }).newConfig, '工作区目录不可访问')
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.NOT_WRITABLE }).newConfig, null)
  assert.equal(grayReasonsOf({ anomaly: ANOMALY.NONE }).newConfig, null)
})
