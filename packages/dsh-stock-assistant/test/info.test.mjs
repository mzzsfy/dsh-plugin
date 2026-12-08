import test from 'node:test'
import assert from 'node:assert/strict'
import { eastmoney } from '../src/providers/eastmoney.mjs'

// 快讯是独立能力: 它与行情共用来源实例与预算, 但不共用标的身份, 也不参与任何行情路由的降级判断
const ctxOf = body => ({ fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body, clone: () => ({ text: async () => JSON.stringify(body) }), headers: new Map() }), now: () => 1700000000000, signal: new AbortController().signal, usSymbols: new Map() })

test('INFO01 适配器声明 info 能力', () => {
  assert.ok(eastmoney.descriptor.capabilities.includes('info'), '东财声明 info')
  assert.equal(typeof eastmoney.info, 'function')
  assert.ok(eastmoney.descriptor.endpointKeys.some(entry => entry.key === 'info'), '端点可被反代覆盖')
})

test('INFO02 快讯归一成时间/标题/摘要/链接', async () => {
  const body = { data: { fastNewsList: [
    { code: '20261208120001', showTime: '2026-12-08 12:00:01', title: '央行开展逆回购', digest: '规模1000亿元', url_unique: 'https://finance.eastmoney.com/a/1.html', titleColor: '1' },
    { code: '20261208115959', showTime: '2026-12-08 11:59:59', title: '沪深两市成交额突破', digest: '', url_unique: 'https://finance.eastmoney.com/a/2.html', titleColor: '0' },
  ] } }
  const result = await eastmoney.info({ providerInstanceId: 'em' }, ctxOf(body))
  assert.equal(result.items.length, 2)
  const [first] = result.items
  assert.equal(first.id, '20261208120001')
  assert.equal(first.title, '央行开展逆回购')
  assert.equal(first.digest, '规模1000亿元')
  assert.equal(first.url, 'https://finance.eastmoney.com/a/1.html')
  assert.equal(first.important, true, 'titleColor 非 0 视为重要')
  assert.equal(typeof first.at, 'number')
  assert.equal(result.items[1].important, false)
})

test('INFO03 增量只返回新条目', async () => {
  const body = { data: { fastNewsList: [
    { code: 'b', showTime: '2026-12-08 12:00:00', title: '新', digest: '', url_unique: 'u2' },
    { code: 'a', showTime: '2026-12-08 11:00:00', title: '旧', digest: '', url_unique: 'u1' },
  ] } }
  const file = await eastmoney.info({ providerInstanceId: 'em' }, ctxOf(body))
  const cutoff = file.items.find(item => item.id === 'a').at
  const incremental = await eastmoney.info({ providerInstanceId: 'em', since: cutoff }, ctxOf(body))
  assert.deepEqual(incremental.items.map(item => item.id), ['b'])
})

test('INFO04 结构异常显式报错而不是给空列表', async () => {
  await assert.rejects(() => eastmoney.info({ providerInstanceId: 'em' }, ctxOf({ data: null })), /快讯字段结构异常/)
  await assert.rejects(() => eastmoney.info({ providerInstanceId: 'em' }, ctxOf({ data: { fastNewsList: [1, 2] } })), /快讯字段结构异常/)
})
