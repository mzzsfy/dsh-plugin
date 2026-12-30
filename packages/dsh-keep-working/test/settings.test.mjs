import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS, resolveConfig } from '../src/config.mjs'
import { NAMESPACE, PANEL_FIELDS, panelDefaults } from '../src/settings.mjs'

test('面板值覆盖 cordis 配置', () => {
  const resolved = resolveConfig({ maxGoalFailures: 2 }, { maxGoalFailures: 7 })
  assert.equal(resolved.maxGoalFailures, 7)
})

test('面板缺字段时回落 cordis 配置', () => {
  const resolved = resolveConfig({ maxGoalFailures: 2, freshMs: 5_000 }, { maxGoalFailures: 7 })
  assert.equal(resolved.maxGoalFailures, 7)
  assert.equal(resolved.freshMs, 5_000)
})

test('面板与 cordis 都缺时回落默认值', () => {
  const resolved = resolveConfig({}, {})
  assert.equal(resolved.maxGoalFailures, DEFAULTS.maxGoalFailures)
  assert.equal(resolved.closureText, DEFAULTS.closureText)
})

test('面板的布尔值 false 不被 cordis 值顶掉', () => {
  const resolved = resolveConfig({ scanOnBoot: true }, { scanOnBoot: false })
  assert.equal(resolved.scanOnBoot, false)
})

test('面板的 paused 生效', () => {
  const resolved = resolveConfig({}, { paused: true })
  assert.equal(resolved.paused, true)
})

test('面板未暴露的字段仍由 cordis 配置决定', () => {
  const resolved = resolveConfig({ closureReminderTokens: 40_000 }, { freshMs: 1_000 })
  assert.equal(resolved.closureReminderTokens, 40_000)
})

test('增量提醒的参数不进面板,只走 cordis 配置', () => {
  for (const key of ['closureReminderTokens', 'closureReminderFloorTokens', 'closureReminderToolCalls']) {
    assert.equal(PANEL_FIELDS.includes(key), false, `${key} 不应出现在面板字段里`)
  }
  const resolved = resolveConfig({ closureReminderFloorTokens: 80_000, closureReminderToolCalls: 5 }, {})
  assert.equal(resolved.closureReminderFloorTokens, 80_000)
  assert.equal(resolved.closureReminderToolCalls, 5)
})

test('设置命名空间稳定', () => {
  assert.equal(NAMESPACE, 'keep-working')
})

test('所有错误统一重试,没有永久错误开关', () => {
  assert.equal(resolveConfig({}, {}).classify, undefined)
  assert.equal(resolveConfig({ classify: true }, {}).classify, undefined)
})

test('已删除的异常分类开关不再生效', () => {
  for (const key of ['enforceClosure', 'resumeSilentTurns', 'graceMs', 'cooldownMs', 'maxConsecutive', 'backoffFactor', 'backoffMaxMs']) {
    assert.equal(Object.hasOwn(DEFAULTS, key), false, `${key} 不应再存在`)
    assert.equal(Object.hasOwn(resolveConfig({ [key]: true }, {}), key), false, `${key} 不应再被解析`)
  }
})

test('面板只开放一个目标开关和指定扫描参数,恢复默认也只覆盖可写字段', () => {
  const writable = [
    'paused', 'maxGoalFailures',
    'scanOnBoot', 'scanLimit', 'freshMs', 'resumePausedGoals', 'pauseWhenOffline',
    'continueText',
    'closureReminder', 'closureText',
  ].sort()
  assert.deepEqual([...PANEL_FIELDS].sort(), writable)
  const defaults = panelDefaults()
  assert.deepEqual(Object.keys(defaults).sort(), writable)
  assert.equal(defaults.resumePausedGoals, true)
  assert.equal(defaults.scanLimit, 8)
  assert.equal(defaults.freshMs, 60 * 60_000)
})

test('运行中注入提示词默认关闭,不随旧 profile 隐式打开', () => {
  assert.equal(DEFAULTS.closureReminder, false)
  assert.equal(panelDefaults().closureReminder, false)
  assert.equal(resolveConfig({}, {}).closureReminder, false)
  assert.equal(resolveConfig({}, { closureReminder: true }).closureReminder, true)
})

test('面板默认值来自 DEFAULTS', () => {
  assert.equal(panelDefaults().maxGoalFailures, DEFAULTS.maxGoalFailures)
  assert.equal(panelDefaults().continueText, DEFAULTS.continueText)
})

test('所有恢复共用两项文案,已删的按原因分类文案不再生效', () => {
  const resolved = resolveConfig({}, { continueText: '[keepWork] 继续,自定义' })
  assert.equal(resolved.continueText, '[keepWork] 继续,自定义')
  for (const key of ['restartText', 'continueTextInterrupted', 'continueTextSilent', 'continueTextMaxTokens']) {
    assert.equal(Object.hasOwn(resolved, key), false, key)
  }
})

test('恢复文案留空时回落默认而不是发空消息', () => {
  for (const key of ['continueText', 'closureText']) {
    const resolved = resolveConfig({}, { [key]: '   ' })
    assert.equal(resolved[key], DEFAULTS[key])
  }
})
