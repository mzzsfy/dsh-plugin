// cx-switch 开关样式守卫 BDD:状态选择器回退为裸 input 会静默隐藏 label 内其他 input,
// 属无报错的 UI 损坏,故对源文本做静态断言锁死结构
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')

test('switch 隐藏规则以 input[type="checkbox"] 精确匹配', () => {
  assert.match(source, /\.cx-switch input\[type="checkbox"\] \{ position:absolute/)
})

test('switch 状态选择器禁止裸 input 锚定(防误伤 label 内其他 input)', () => {
  const bare = source.match(/\.cx-switch input:(?!\[type)[a-z-]+/g)
  assert.equal(bare, null, `裸 input 状态选择器: ${bare}`)
})

test('checkbox 仅允许出现在共享 switchControl 内,禁止裸 checkbox 直出', () => {
  const occurrences = [...source.matchAll(/type: 'checkbox'/g)].map((match) => match.index)
  assert.equal(occurrences.length, 1, `checkbox 字面量出现 ${occurrences.length} 次`)
  const factoryStart = source.indexOf('function switchControl(')
  assert.ok(factoryStart >= 0, '缺 switchControl 工厂')
  const factoryEnd = source.indexOf('cx-switch__label', factoryStart)
  assert.ok(occurrences[0] > factoryStart && occurrences[0] < factoryEnd, 'checkbox 字面量不在 switchControl 工厂内')
})

test('switchControl 产出顺序为 input 在前 track 在后', () => {
  const factory = source.slice(source.indexOf('function switchControl('))
  assert.ok(factory.indexOf("h('input'") < factory.indexOf('cx-switch__track'), '工厂内 input 必须先于 track')
})
