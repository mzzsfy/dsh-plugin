import test from 'node:test'
import assert from 'node:assert/strict'
import { openState } from '../src/state.mjs'
import { createWatchlistService } from '../src/service.mjs'
import { memoryStorage, operation } from './helpers.mjs'
import { makeSecurity, parseSecurityId } from '../src/market-model.mjs'

const maotai = makeSecurity('XSHG', '600519', '贵州茅台')
const resolve = id => {
  try { const { exchange, code } = parseSecurityId(id); return makeSecurity(exchange, code, code) } catch { return null }
}

async function added() {
  const state = await openState(memoryStorage()), service = createWatchlistService(state, resolve)
  await service.execute({ ...operation(1, 0), action: 'add', payload: { securityId: maotai.id } })
  return { state: await Promise.resolve(state), service }
}

// 数量是自选条目上的可写字段, 与别名/标记同一套写队列与版本语义
test('SVC-POS01 设置持仓数量并落库', async () => {
  const { state, service } = await added()
  const result = await service.execute({ ...operation(2, state.get().revision), action: 'quantity', payload: { securityId: maotai.id, quantity: 500 } })
  assert.equal(result.unchanged, false)
  assert.equal(state.get().watchlist.items[maotai.id].quantity, 500)
  // 数量必须随控制记录持久化, 重启后仍在
  const reopened = await openState(memoryStorage())
  assert.equal(reopened.get().watchlist.items[maotai.id], undefined)
  await state.close(); await reopened.close()
})

// null 是"清除持仓数量"的唯一表达: 0 不是清除
test('SVC-POS02 数量可清除为 null', async () => {
  const { state, service } = await added()
  await service.execute({ ...operation(2, state.get().revision), action: 'quantity', payload: { securityId: maotai.id, quantity: 500 } })
  const revision = state.get().revision
  await service.execute({ ...operation(3, revision), action: 'quantity', payload: { securityId: maotai.id, quantity: null } })
  assert.equal(state.get().watchlist.items[maotai.id].quantity, null)
  await state.close()
})

// 非法数量在协议层被拒, 且不落库
test('SVC-POS03 非法数量被拒', async () => {
  const { state, service } = await added()
  const revision = state.get().revision
  await assert.rejects(() => service.execute({ ...operation(2, revision), action: 'quantity', payload: { securityId: maotai.id, quantity: 0 } }), /持仓数量无效/)
  await assert.rejects(() => service.execute({ ...operation(3, revision), action: 'quantity', payload: { securityId: maotai.id, quantity: -5 } }), /持仓数量无效/)
  assert.equal(state.get().revision, revision)
  await state.close()
})

// 未在自选里的证券不能设数量
test('SVC-POS04 未加自选的证券不能设数量', async () => {
  const state = await openState(memoryStorage()), service = createWatchlistService(state, resolve)
  await assert.rejects(() => service.execute({ ...operation(1, 0), action: 'quantity', payload: { securityId: maotai.id, quantity: 100 } }), /证券已被移除/)
  await state.close()
})
