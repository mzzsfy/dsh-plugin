import test from 'node:test'
import assert from 'node:assert/strict'
import { initialControl, preferencesSchema, controlSchema } from '../src/schemas.mjs'

// tool 默认不进模型工具清单: 绝大多数用户不需要模型代管自选, 多一个工具会挤占每次对话的上下文
test('PREF01 工具开关默认关闭', () => {
  const control = initialControl()
  assert.equal(control.preferences.toolEnabled, false, '默认不注入')
  assert.equal(controlSchema.safeParse(control).success, true)
})

test('PREF02 存量记录缺工具开关时读入补默认关闭', () => {
  const control = initialControl()
  delete control.preferences.toolEnabled
  const parsed = controlSchema.parse(control)
  assert.equal(parsed.preferences.toolEnabled, false, '缺字段按关闭处理, 不能默认打开')
})

test('PREF03 工具开关可写开与关', () => {
  assert.equal(preferencesSchema.partial().parse({ toolEnabled: true }).toolEnabled, true)
  assert.equal(preferencesSchema.partial().parse({ toolEnabled: false }).toolEnabled, false)
  assert.equal(preferencesSchema.partial().safeParse({ toolEnabled: 'yes' }).success, false, '只接受布尔')
})
