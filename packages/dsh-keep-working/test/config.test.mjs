// 运行配置容错读取,与面板写入时的严格校验分开。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULTS, RECOVERY_FIRST_DELAY_MS, RECOVERY_MAX_DELAY_MS, RECOVERY_PREFIX, recoveryDelay, resolveConfig,
} from '../src/config.mjs'
import { Config } from '../src/index.js'

test('宿主逐字段生成 volatile 引用,缺省值与运行配置一致', () => {
  const fields = Config({})
  assert.equal(Object.keys(fields).length, 15)
  for (const [key, field] of Object.entries(fields)) {
    assert.equal(field.get(), DEFAULTS[key], key)
    assert.equal(Config.dict[key].type, typeof DEFAULTS[key], key)
  }
  assert.deepEqual(resolveConfig(fields), DEFAULTS)
})

test('两层逐字段解箱,仅 undefined 让位,显式零值、false 和无效覆盖各自生效', () => {
  const base = Config({ scanLimit: 12, paused: false, resumeGoals: true, freshMs: 600_000 })
  const resolved = resolveConfig(base, {
    scanLimit: { get: () => undefined }, paused: { get: () => true },
    resumeGoals: { get: () => false }, freshMs: null,
  })
  assert.equal(resolved.scanLimit, 12)
  assert.equal(resolved.paused, true)
  assert.equal(resolved.resumeGoals, false)
  assert.equal(resolved.freshMs, DEFAULTS.freshMs)
})

test('读取旧配置忽略已删除字段,不合法值回落默认', () => {
  const config = resolveConfig({
    scanLimit: 0, offlineCheckMs: 0, maxGoalFailures: Infinity,
    graceMs: 10, restartText: '  重启  ', unknown: true,
  })
  assert.equal(config.scanLimit, 1)
  assert.equal(config.offlineCheckMs, 1_000)
  assert.equal(config.maxGoalFailures, 4)
  assert.equal(Object.hasOwn(config, 'graceMs'), false)
  assert.equal(Object.hasOwn(config, 'restartText'), false)
  assert.equal(Object.hasOwn(config, 'unknown'), false)
})

test('离线检查间隔不能超过 Node 的定时器上限', () => {
  assert.equal(resolveConfig({ offlineCheckMs: 2 ** 31 }).offlineCheckMs, 2 ** 31 - 1)
})

test('时长字段超上界按上界截断', () => {
  const config = resolveConfig({
    freshMs: 999_999_999,
  })
  assert.equal(config.freshMs, 7 * 24 * 60 * 60 * 1000)
})

test('非法时长回落默认而不是归零', () => {
  const config = resolveConfig({ offlineCheckMs: -1, freshMs: Number.NaN })
  assert.equal(config.offlineCheckMs, DEFAULTS.offlineCheckMs)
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

test('最大自动恢复次数是正整数,低于下限钳到 1', () => {
  assert.equal(resolveConfig({}).maxGoalFailures, 4)
  assert.equal(resolveConfig({ maxGoalFailures: 3 }).maxGoalFailures, 3)
  assert.equal(resolveConfig({ maxGoalFailures: 0 }).maxGoalFailures, 1)
  assert.equal(resolveConfig({ maxGoalFailures: 1.5 }).maxGoalFailures, 2)
  assert.equal(resolveConfig({}, { maxGoalFailures: 2 ** 53 }).maxGoalFailures, Number.MAX_SAFE_INTEGER)
})

test('所有默认恢复配置文案带来源前缀,避免误认为真人指令', () => {
  assert.equal(RECOVERY_PREFIX, '[keepWork] ')
  for (const key of ['continueText', 'closureText']) {
    assert.ok(DEFAULTS[key].startsWith(RECOVERY_PREFIX), `${key} 缺少来源前缀`)
  }
})

test('默认恢复文案的前缀在配置值生效时只出现一次', () => {
  const resolved = resolveConfig()
  for (const key of ['continueText', 'closureText']) {
    assert.equal(resolved[key], DEFAULTS[key])
    assert.equal(resolved[key].startsWith(`${RECOVERY_PREFIX}${RECOVERY_PREFIX}`), false, `${key} 不得重复拼接前缀`)
  }
})

test('用户自定义恢复文案保持原样,不被配置层强制补前缀', () => {
  const custom = {
    continueText: '自定义出错恢复',
    closureText: '自定义结案提醒',
  }
  const resolved = resolveConfig(custom, {})
  for (const [key, value] of Object.entries(custom)) {
    assert.equal(resolved[key], value, `${key} 应原样保留`)
  }
})

test('恢复等待逐次加长并封顶,不随配置变化', () => {
  assert.equal(recoveryDelay(0), RECOVERY_FIRST_DELAY_MS)
  assert.ok(recoveryDelay(1) > recoveryDelay(0))
  assert.ok(recoveryDelay(2) > recoveryDelay(1))
  assert.equal(recoveryDelay(4), RECOVERY_MAX_DELAY_MS)
  assert.equal(recoveryDelay(20), RECOVERY_MAX_DELAY_MS)
  assert.equal(Object.hasOwn(DEFAULTS, 'graceMs'), false)
  assert.equal(Object.hasOwn(DEFAULTS, 'cooldownMs'), false)
})

test('起注水位默认 60k,零表示不设水位', () => {
  assert.equal(resolveConfig({}).closureReminderFloorTokens, 60_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 0 }).closureReminderFloorTokens, 0)
  assert.equal(resolveConfig({ closureReminderFloorTokens: 1e9 }).closureReminderFloorTokens, 1_000_000)
  assert.equal(resolveConfig({ closureReminderFloorTokens: -5 }).closureReminderFloorTokens, 60_000)
})
