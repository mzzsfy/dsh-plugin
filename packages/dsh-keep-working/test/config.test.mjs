// 配置归一化:面板可填任意正整数,时长没有上界等于把恢复实际关掉
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { cooldownFor, resolveConfig } from '../src/config.mjs'

test('离线检查间隔不能超过 Node 的定时器上限', () => {
  assert.equal(resolveConfig({ offlineCheckMs: 2 ** 31 }).offlineCheckMs, 2 ** 31 - 1)
})

test('零冷却在退避乘数溢出时仍为零', () => {
  assert.equal(cooldownFor(resolveConfig({ cooldownMs: 0, backoffFactor: 1e100 }), 5), 0)
})

test('时长字段超上界按上界截断', () => {
  const config = resolveConfig({
    graceMs: 999_999_999,
    cooldownMs: 999_999_999,
    backoffMaxMs: 999_999_999,
    freshMs: 999_999_999,
  })
  assert.equal(config.graceMs, 5 * 60 * 1000)
  assert.equal(config.cooldownMs, 60 * 60 * 1000)
  assert.equal(config.backoffMaxMs, 24 * 60 * 60 * 1000)
  assert.equal(config.freshMs, 7 * 24 * 60 * 60 * 1000)
})

test('非法时长回落默认而不是归零', () => {
  const config = resolveConfig({ graceMs: -1, freshMs: Number.NaN })
  assert.ok(config.graceMs >= 0)
  assert.ok(config.freshMs > 0)
})

test('增量提醒阈值默认 30k,零表示关闭,超上界截断', () => {
  assert.equal(resolveConfig({}).closureReminderTokens, 30_000)
  assert.equal(resolveConfig({ closureReminderTokens: 0 }).closureReminderTokens, 0)
  assert.equal(resolveConfig({ closureReminderTokens: 50_000 }).closureReminderTokens, 50_000)
  assert.equal(resolveConfig({ closureReminderTokens: 1e9 }).closureReminderTokens, 1_000_000)
  assert.equal(resolveConfig({ closureReminderTokens: -5 }).closureReminderTokens, 30_000)
})

test('运行中注入提示词默认关闭', () => {
  assert.equal(resolveConfig({}).closureReminder, false)
  assert.equal(resolveConfig({}, { closureReminder: true }).closureReminder, true)
  assert.equal(resolveConfig({ closureReminder: true }, {}).closureReminder, true)
})

test('起注水位默认 60k,零表示不设水位', () => {
  assert.equal(resolveConfig({}).closureReminderFloorTokens, 60_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 0 }).closureReminderFloorTokens, 0)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 1e9 }).closureReminderFloorTokens, 1_000_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: -5 }).closureReminderFloorTokens, 60_000)
})
