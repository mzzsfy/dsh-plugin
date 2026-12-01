import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/catalog.mjs'
import { openState } from '../src/state.mjs'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { sina } from '../src/providers/sina.mjs'
import { memoryStorage } from './helpers.mjs'

for (const [adapter, size] of [[eastmoney, 100], [sina, 80]]) {
  test(`${adapter.descriptor.adapterId} 中间页看似足量但丢弃了身份时保留原目录，重试同页后完整发布`, async t => {
    const state = await openState(memoryStorage())
    const isSina = adapter === sina
    const pages = [], requests = []
    let phase = 'seed', middleReads = 0, total = 1
    const fetch = async raw => {
      const url = new URL(raw)
      if (url.pathname.endsWith('.getHQNodeStockCount')) return Response.json(String(total))
      const page = Number(url.searchParams.get(isSina ? 'page' : 'pn'))
      pages.push(page)
      const offset = (page - 1) * size
      const rows = Array.from({ length: Math.min(total - offset, size) }, (_, i) => {
        const code = String(phase === 'seed' ? 688999 : 600000 + offset + i)
        return isSina ? { code, symbol: `sh${code}`, name: '证券' } : { f12: code, f13: 1, f14: '证券' }
      })
      if (phase === 'gap' && page === 2) {
        if (isSina && ++middleReads === 1) return Response.json([{ code: '699999', symbol: 'sh699999', name: '重试后丢失' }])
        if (!isSina) rows.push({ f12: '000001', f13: 0, f14: '混入深市' })
      }
      return Response.json(isSina ? rows : { rc: 0, data: { total, diff: rows } })
    }
    const market = 'XSHG', instance = { id: 'fixture', adapterId: adapter.descriptor.adapterId }
    const catalog = createCatalog({ state, isPaged: () => adapter.descriptor.pagedCatalog, now: () => 1000,
      router: { select: () => ({ instance }) },
      executor: { run(provider, capability, request, { signal }) {
        requests.push([request.cursor, request.total])
        return adapter[capability]({ ...request, providerInstanceId: provider.id }, { signal, fetch, now: () => 1000, pauseForNextPage: async () => {} })
      } },
      timers: { setTimeout: setImmediate, clearTimeout: clearImmediate },
    })
    t.after(async () => { await catalog.dispose(); await state.close() })
    const sync = () => catalog.sync(market, ['catalog']).then(([result]) => result)
    assert.equal((await sync()).ok, true)
    phase = 'gap'; total = 2 * size + 1
    const failed = await sync()
    assert.equal(failed.error?.code, 'INCOMPLETE_CATALOG')
    assert.deepEqual((await catalog.browse({ market })).items.map(s => s.code), ['688999'])
    assert.deepEqual(requests, [[0, undefined], [0, undefined], [1, total]])

    phase = 'repaired'
    const resumedAt = pages.length
    const finished = await sync()
    assert.equal(finished.ok, true)
    assert.equal(finished.count, total)
    assert.deepEqual(pages.slice(resumedAt), [2, 3])
    assert.deepEqual(requests.slice(3), [[1, total], [2, total]])
    assert.equal(catalog.resolve(`XSHG:equity:${600000 + total - 1}`)?.code, String(600000 + total - 1))
    assert.equal(catalog.resolve('XSHG:equity:688999'), null)
  })
}
