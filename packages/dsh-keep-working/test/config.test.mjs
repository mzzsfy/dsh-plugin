// 配置归一化:面板可填任意正整数,时长没有上界等于把恢复实际关掉
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS, RECOVERY_PREFIX, cooldownFor, resolveConfig } from '../src/config.mjs'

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

test('最大连续失败次数是正整数,低于下限钳到 1', () => {
  assert.equal(resolveConfig({}).maxGoalFailures, 3)
  assert.equal(resolveConfig({ maxGoalFailures: 5 }).maxGoalFailures, 5)
  assert.equal(resolveConfig({ maxGoalFailures: 0 }).maxGoalFailures, 1)
})

test('所有默认恢复配置文案带来源前缀,避免误认为真人指令', () => {
  assert.equal(RECOVERY_PREFIX, '[keepWork] ')
  for (const key of ['continueText', 'continueTextMaxTokens', 'continueTextSilent', 'continueTextInterrupted', 'restartText', 'closureText']) {
    assert.ok(DEFAULTS[key].startsWith(RECOVERY_PREFIX), `${key} 缺少来源前缀`)
  }
})

test('默认恢复文案的前缀在配置值生效时只出现一次', () => {
  const resolved = resolveConfig()
  for (const key of ['continueText', 'continueTextMaxTokens', 'continueTextSilent', 'continueTextInterrupted', 'restartText', 'closureText']) {
    assert.equal(resolved[key], DEFAULTS[key])
    assert.equal(resolved[key].startsWith(`${RECOVERY_PREFIX}${RECOVERY_PREFIX}`), false, `${key} 不得重复拼接前缀`)
  }
})

test('用户自定义恢复文案保持原样,不被配置层强制补前缀', () => {
  const custom = {
    continueText: '自定义出错恢复',
    continueTextMaxTokens: '自定义截断恢复',
    continueTextSilent: '自定义空回合恢复',
    continueTextInterrupted: '自定义中断恢复',
    restartText: '自定义重启恢复',
    closureText: '自定义结案提醒',
  }
  const resolved = resolveConfig(custom, {})
  for (const [key, value] of Object.entries(custom)) {
    assert.equal(resolved[key], value, `${key} 应原样保留`)
  }
})

test('起注水位默认 60k,零表示不设水位', () => {
  assert.equal(resolveConfig({}).closureReminderFloorTokens, 60_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 0 }).closureReminderFloorTokens, 0)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 1e9 }).closureReminderFloorTokens, 1_000_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: -5 }).closureReminderFloorTokens, 60_000)
})
