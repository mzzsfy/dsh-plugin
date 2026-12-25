// 账号列表排序纯逻辑契约(LOGIC 段求值):拖动前后插入、键盘逐位移动、无效操作不产生新序。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function clientLogic() {
  const begin = source.indexOf('/* LOGIC-BEGIN */')
  const end = source.indexOf('/* LOGIC-END */')
  assert.ok(begin >= 0 && end > begin, 'client.js 缺少逻辑标记段')
  const section = source.slice(begin + '/* LOGIC-BEGIN */'.length, end)
  return new Function(
    section + '; return { reorderAccounts, moveAccountBy };',
  )()
}

const logic = clientLogic()
const accounts = () => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]
const idsOf = (list) => list.map((item) => item.id)

test('拖动排序: 拖到目标下半区插到其后', () => {
  // Given 顺序 A、B、C
  // When A 放到 B 之后
  const next = logic.reorderAccounts(accounts(), 'a', 'b', true)
  // Then 顺序 B、A、C
  assert.deepEqual(idsOf(next), ['b', 'a', 'c'])
})

test('拖动排序: 拖到目标上半区插到其前, 向上向下均成立', () => {
  // Given 顺序 A、B、C
  // When C 放到 A 之前, A 放到 C 之后
  assert.deepEqual(idsOf(logic.reorderAccounts(accounts(), 'c', 'a', false)), ['c', 'a', 'b'])
  assert.deepEqual(idsOf(logic.reorderAccounts(accounts(), 'a', 'c', true)), ['b', 'c', 'a'])
})

test('拖动排序: 不修改输入数组, 保留对象引用', () => {
  // Given 顺序 A、B、C
  const list = accounts()
  const before = list.slice()
  // When 重排
  const next = logic.reorderAccounts(list, 'a', 'b', true)
  // Then 输入不变, 新数组复用原对象
  assert.deepEqual(idsOf(list), idsOf(before))
  assert.notEqual(next, list)
  assert.equal(next[1], list[0])
})

test('拖动排序: 拖回原位或目标不变时返回 null', () => {
  // Given 顺序 A、B、C
  // When 放在自身、A 放到 B 之前(仍为原位)、不存在的来源/目标
  assert.equal(logic.reorderAccounts(accounts(), 'a', 'a', true), null)
  assert.equal(logic.reorderAccounts(accounts(), 'a', 'b', false), null)
  assert.equal(logic.reorderAccounts(accounts(), 'x', 'b', true), null)
  assert.equal(logic.reorderAccounts(accounts(), 'a', 'x', true), null)
  // Then 非法输入同样返回 null
  assert.equal(logic.reorderAccounts(null, 'a', 'b', true), null)
})

test('键盘移动: 与相邻位交换, 首尾越界返回 null', () => {
  // Given 顺序 A、B、C
  // When A 下移一位、C 上移一位
  assert.deepEqual(idsOf(logic.moveAccountBy(accounts(), 'a', 1)), ['b', 'a', 'c'])
  assert.deepEqual(idsOf(logic.moveAccountBy(accounts(), 'c', -1)), ['a', 'c', 'b'])
  // Then 首位上移、末位下移、无效 id 与非法偏移均不产生新序
  assert.equal(logic.moveAccountBy(accounts(), 'a', -1), null)
  assert.equal(logic.moveAccountBy(accounts(), 'c', 1), null)
  assert.equal(logic.moveAccountBy(accounts(), 'x', 1), null)
  assert.equal(logic.moveAccountBy(accounts(), 'a', 0), null)
})
