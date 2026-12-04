import { initialControl } from '../src/schemas.mjs'
import { MARKET_META } from '../src/market-model.mjs'
export function memoryStorage() {
  const maps = { control: new Map([['root', initialControl()]]), cache: new Map() }
  let closed = false, writes = 0, broken = false
  return {
    maps, get closed() { return closed }, get writes() { return writes }, set broken(value) { broken = value },
    async open() { return { table: name => { const table = maps[name] ??= new Map(); return ({ get: key => table.get(key), entries: () => table.entries(), async put(key, value) { if (broken) throw Error('disk'); table.set(key, structuredClone(value)); writes++ }, async delete(key) { if (broken) throw Error('disk'); const had = table.delete(key); if (had) writes++; return had }, async update(key, fn) { const next = fn(table.get(key)); if (broken) throw Error('disk'); table.set(key, structuredClone(next)); writes++; return next } }) }, async close() { closed = true } } },
  }
}
export const provider = (id = 'ts-one', adapterId = 'tushare') => ({ id, adapterId, enabled: true, credentialRef: 'DSH_STOCK_TUSHARE_TOKEN', quotaGroup: 'account-one', budget: { requestsPerMinute: 50, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits: { quotes: 50, catalog: 10, calendar: 10 } } })
export const route = (primaryInstanceId = 'ts-one', market = 'XSHG', capability = 'quotes') => ({ id: `${market.toLowerCase()}-${capability}`, capability, market, instrument: MARKET_META[market]?.instrument || 'equity', primaryInstanceId, fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
export const operation = (n = 1, expectedRevision = 0) => ({ operationId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, expectedRevision, action: 'test', payload: { n } })

export async function waitForCatalog(app, market, predicate) {
  for (let turn = 0; turn < 300; turn++) {
    const state = app.snapshot().catalogs.find(entry => entry.market === market && entry.capability === 'catalog')
    if (state && predicate(state)) return state
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`目录未到达预期状态: ${market}`)
}

export async function syncCatalog(app, market) {
  const results = await app.sync({ market, expectedRoutingRevision: app.snapshot().routingRevision })
  if (!results.some(entry => entry.capability === 'catalog' && entry.ok)) throw new Error(`目录任务未受理: ${market}`)
  return waitForCatalog(app, market, entry => entry.complete && !entry.syncing)
}
