import test from 'node:test'
import assert from 'node:assert/strict'
import { exportPortfolio, importPortfolio, PORTFOLIO_FORMAT, PORTFOLIO_VERSION } from '../src/portfolio.mjs'
import { makeSecurity } from '../src/market-model.mjs'

const maotai = makeSecurity('XSHG', '600519', '贵州茅台')
const tencent = makeSecurity('XHKG', '00700', '腾讯控股')
const item = (security, over = {}) => ({ ...security, alias: '', pinned: false, marks: [], quantity: null, tags: [], ...over })
const control = (items = []) => ({ revision: 7, routingRevision: 3, watchlist: { order: items.map(i => i.id), items: Object.fromEntries(items.map(i => [i.id, i])) } })

// 导出只带业务数据: 凭据引用、数据源实例、路由配置一律不出现, 否则分享出来的文件里带着别人的来源配置
test('IO01 导出形状与不含配置', () => {
  const file = exportPortfolio(control([item(maotai, { alias: '茅台', quantity: 100, marks: [{ id: 'c1', price: 1500, kind: 'cost' }], tags: ['白酒'] })]), { exportedAt: 1700000000000 })
  assert.equal(file.format, PORTFOLIO_FORMAT)
  assert.equal(file.version, PORTFOLIO_VERSION)
  assert.equal(file.exportedAt, 1700000000000)
  assert.equal(file.items.length, 1)
  const [row] = file.items
  assert.equal(row.id, maotai.id)
  assert.equal(row.alias, '茅台')
  assert.equal(row.quantity, 100)
  assert.deepEqual(row.tags, ['白酒'])
  assert.deepEqual(row.marks, [{ id: 'c1', price: 1500, kind: 'cost' }])
  const text = JSON.stringify(file)
  for (const forbidden of ['credentialRef', 'providers', 'routes', 'operations', 'proxy', 'endpoints']) assert.ok(!text.includes(forbidden), `导出不该出现 ${forbidden}`)
})

// 导入是合并而不是替换: 本地已有同 id 只更新可编辑字段, 本地其它自选一条不动
test('IO02 导入合并更新已有条目', () => {
  const local = control([item(maotai), item(tencent)])
  const file = { format: PORTFOLIO_FORMAT, version: 1, exportedAt: 1, items: [{ id: maotai.id, exchange: maotai.exchange, code: maotai.code, officialName: maotai.officialName, alias: '茅台', quantity: 200, tags: ['白酒'], marks: [], pinned: true }] }
  const next = importPortfolio(local, file)
  assert.equal(next.watchlist.items[maotai.id].alias, '茅台')
  assert.equal(next.watchlist.items[maotai.id].quantity, 200)
  assert.equal(next.watchlist.items[maotai.id].pinned, true)
  assert.equal(next.watchlist.items[tencent.id].alias, '')
  assert.deepEqual(next.watchlist.order.slice().sort(), [maotai.id, tencent.id].sort())
})

// 导入文件里的证券可能本地没有: 带完整市场元数据就追加, 追加项排在末尾且不置顶
test('IO03 导入追加新条目', () => {
  const local = control([item(maotai)])
  const file = { format: PORTFOLIO_FORMAT, version: 1, exportedAt: 1, items: [{ ...item(tencent, { pinned: true, alias: '腾讯' }), quantity: 50 }] }
  const next = importPortfolio(local, file)
  assert.equal(next.watchlist.items[tencent.id].alias, '腾讯')
  assert.equal(next.watchlist.items[tencent.id].quantity, 50)
  assert.equal(next.watchlist.items[tencent.id].pinned, false, '追加项不抢占置顶区')
  assert.equal(next.watchlist.order.at(-1), tencent.id)
})

test('IO03b 导入新条目的虚拟币精度按展示档收敛,不把交易精度上限当展示位', () => {
  const local = control([item(maotai)])
  const itemOf = (exchange, code, name) => {
    const security = makeSecurity(exchange, code, name)
    return { id: security.id, exchange, code, officialName: name, alias: '', pinned: false, marks: [], quantity: null, tags: [] }
  }
  const file = { format: PORTFOLIO_FORMAT, version: 1, exportedAt: 1, items: [itemOf('BINANCE', 'BTCUSDT', 'BTC'), itemOf('LBANK', 'ETHUSDT', 'ETH')] }
  const next = importPortfolio(local, file)
  assert.equal(next.watchlist.items['BINANCE:crypto:BTCUSDT'].priceScale, 6, 'BINANCE 8 位交易精度收成 6 位展示位')
  assert.equal(next.watchlist.items['LBANK:crypto:ETHUSDT'].priceScale, 2, 'LBANK 缺省展示位 2 位')
})

// 版式不认识就整体拒绝: 用错的文件覆盖自选是最坏的失败方式
test('IO04 拒绝不认识的格式与版本', () => {
  const local = control([item(maotai)])
  assert.throws(() => importPortfolio(local, { format: 'other', version: 1, items: [] }), /文件格式/)
  assert.throws(() => importPortfolio(local, { format: PORTFOLIO_FORMAT, version: 99, items: [] }), /版本/)
  assert.throws(() => importPortfolio(local, { format: PORTFOLIO_FORMAT, version: 1, items: [{ id: 'BAD' }] }), /证券/)
  assert.throws(() => importPortfolio(local, null), /文件格式/)
})

// 合并后超过 100 只按既有上限报错, 不允许导入悄悄拉高上限
test('IO05 合并不突破自选上限', () => {
  const many = Array.from({ length: 100 }, (_, i) => item(makeSecurity('XSHG', String(600000 + i).padStart(6, '0'), `S${i}`)))
  const local = control(many)
  const extra = item(makeSecurity('XSHE', '000001', '平安银行'))
  assert.throws(() => importPortfolio(local, { format: PORTFOLIO_FORMAT, version: 1, exportedAt: 1, items: [extra] }), /超过 100/) 
})

// 导入不改动入参: 纯函数, 调用方拿到新对象才是可测的
test('IO06 导入不修改入参', () => {
  const local = control([item(maotai)])
  const snapshot = JSON.stringify(local)
  importPortfolio(local, { format: PORTFOLIO_FORMAT, version: 1, exportedAt: 1, items: [{ id: maotai.id, exchange: maotai.exchange, code: maotai.code, officialName: maotai.officialName, alias: 'x', quantity: 1, tags: [], marks: [], pinned: false }] })
  assert.equal(JSON.stringify(local), snapshot)
})
