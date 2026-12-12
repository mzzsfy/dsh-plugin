import test from 'node:test'
import assert from 'node:assert/strict'
import { openState } from '../src/state.mjs'
import { createWatchlistService } from '../src/service.mjs'
import { exportPortfolio, importPortfolio } from '../src/portfolio.mjs'
import { memoryStorage, operation } from './helpers.mjs'
import { makeSecurity, parseSecurityId } from '../src/market-model.mjs'

const maotai = makeSecurity('XSHG', '600519', '贵州茅台')
const resolve = id => { try { const { exchange, code } = parseSecurityId(id); return makeSecurity(exchange, code, code) } catch { return null } }

// 端到端: 写队列里落一次导入, 再从中导出, 业务数据必须原样回来
test('IO-APP01 导入落库后可原样导出', async () => {
  const state = await openState(memoryStorage()), service = createWatchlistService(state, resolve)
  await service.execute({ ...operation(1, 0), action: 'add', payload: { securityId: maotai.id } })
  await service.execute({ ...operation(2, state.get().revision), action: 'quantity', payload: { securityId: maotai.id, quantity: 300 } })
  await service.execute({ ...operation(3, state.get().revision), action: 'alias', payload: { securityId: maotai.id, alias: '茅台' } })
  const file = exportPortfolio(state.get(), { exportedAt: 100 })
  assert.equal(file.items[0].alias, '茅台')
  assert.equal(file.items[0].quantity, 300)
  // 把导出的文件重新导入空库, 得到同一个业务视图
  const fresh = await openState(memoryStorage())
  const merged = importPortfolio(fresh.get(), file)
  assert.equal(merged.watchlist.items[maotai.id].alias, '茅台')
  assert.equal(merged.watchlist.items[maotai.id].quantity, 300)
  await state.close(); await fresh.close()
})

// 导出的东西必须能过控制记录的 schema: 否则导出的是"能读不能存"的垃圾
test('IO-APP02 导出物再导入后通过控制记录校验', async () => {
  const state = await openState(memoryStorage()), service = createWatchlistService(state, resolve)
  await service.execute({ ...operation(1, 0), action: 'add', payload: { securityId: maotai.id } })
  const file = exportPortfolio(state.get())
  const merged = importPortfolio(state.get(), file)
  const result = await state.mutate({ ...operation(2, state.get().revision), action: 'portfolio-import', payload: { hash: 'x' } }, () => ({ ...merged, revision: state.get().revision }))
  assert.equal(result.unchanged, true, '同内容导入不该产生写入')
  await state.close()
})