import test from 'node:test'
import assert from 'node:assert/strict'
import { openState } from '../src/state.mjs'
import { controlSchema } from '../src/schemas.mjs'
import { memoryStorage } from './helpers.mjs'
import { makeSecurity } from '../src/market-model.mjs'
const security = makeSecurity('XSHG', '600519', '贵州茅台')
const watch = (base, patch) => ({ ...base, watchlist: { order: [security.id], items: { [security.id]: { ...security, alias: '', pinned: false, marks: [], tags: [], ...patch } } } })

// 持仓数量是正交于价格标记的独立字段: 缺省为 null(未录入), 不与 marks 混用
test('POS01 未录入持仓数量的条目缺省为 null', async () => {
  const state = await openState(memoryStorage()), base = state.get()
  const parsed = controlSchema.parse(watch(base, {}))
  assert.equal(parsed.watchlist.items[security.id].quantity, null)
  await state.close()
})

// 数量必须是正整数: 0 与负数说明用户想表达"没有持仓", 该走清除而不是记一个不可用的数量
test('POS02 数量必须是正整数', async () => {
  const state = await openState(memoryStorage()), base = state.get()
  assert.equal(controlSchema.parse(watch(base, { quantity: 100 })).watchlist.items[security.id].quantity, 100)
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
    assert.throws(() => controlSchema.parse(watch(base, { quantity: bad })), `应拒绝数量 ${String(bad)}`)
  }
  await state.close()
})

// 上限防呆: 股数是整数股, 但超过 10 亿股的记录只可能是误输入或脏数据
test('POS03 数量有上界', async () => {
  const state = await openState(memoryStorage()), base = state.get()
  assert.throws(() => controlSchema.parse(watch(base, { quantity: 1_000_000_001 })), '超过上界应拒绝')
  assert.equal(controlSchema.parse(watch(base, { quantity: 1_000_000_000 })).watchlist.items[security.id].quantity, 1_000_000_000)
  await state.close()
})

// null 是显式清除: 与缺省同义, 但必须能通过校验, 否则用户无法把数量删掉
test('POS04 null 表示未录入, 可通过校验', async () => {
  const state = await openState(memoryStorage()), base = state.get()
  assert.equal(controlSchema.parse(watch(base, { quantity: null })).watchlist.items[security.id].quantity, null)
  await state.close()
})
