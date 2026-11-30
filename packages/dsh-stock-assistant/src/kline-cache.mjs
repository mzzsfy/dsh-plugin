const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const TTL_BY_PERIOD = { '1d': HOUR, '1w': DAY, '1M': DAY }
const DEFAULT_LIMIT = 250
// 查询范围与路由代次共同构成缓存键，旧代条目不能命中或覆盖新代。
const keyOf = ({ providerInstanceId, market, period, code, limit = DEFAULT_LIMIT, serverEpoch, routingRevision, routeEpoch }) => `kline:${serverEpoch}:${routingRevision}:${routeEpoch}:${providerInstanceId}:${market}:${period}:${code}:${limit}`

export function createKlineCache({ cacheTable, now }) {
  async function get(keyParts) {
    const key = keyOf(keyParts)
    const raw = cacheTable.get(key)
    if (!raw || raw.kind !== 'kline') return null
    const ttl = TTL_BY_PERIOD[keyParts.period]
    if (!raw.payload || !Number.isFinite(raw.fetchedAt) || now() - raw.fetchedAt >= ttl) {
      await cacheTable.delete(key).catch(() => {})
      return null
    }
    return raw
  }
  async function put(keyParts, payload) {
    if (!TTL_BY_PERIOD[keyParts.period]) return
    const value = { kind: 'kline', source: keyParts.providerInstanceId, fetchedAt: now(), payload }
    await cacheTable.put(keyOf(keyParts), value).catch(() => {})
  }
  return { get, put }
}
