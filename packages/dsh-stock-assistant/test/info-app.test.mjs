import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { memoryStorage } from './helpers.mjs'

// 快讯能力的接线: 用真适配器声明 + 假 upstream, 只验证"路由选中 → 执行器 → 归一"这一条链。
// 时间由测试推进: 执行器按额度组间隔(1 秒)排队, 冻结时钟会把第二次调用判成超额
const news = [
  { code: 'n2', showTime: '2026-12-08 12:00:00', title: '第二条', digest: '', url_unique: 'https://example.invalid/2', titleColor: '0' },
  { code: 'n1', showTime: '2026-12-08 11:00:00', title: '第一条', digest: '摘要', url_unique: 'https://example.invalid/1', titleColor: '1' },
]
async function app(fetch) {
  let clock = 1700000000000
  const application = await createApplication({ storageDomain: memoryStorage(), now: () => clock, fetch, credentials: null, env: {} })
  return { application, advance: ms => { clock += ms } }
}
const response = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body, clone: () => ({ text: async () => JSON.stringify(body) }), headers: new Map() })

test('INFO-APP01 默认配置下快讯路由选中东财并归一条目', async t => {
  const { application } = await app(async () => response({ data: { fastNewsList: news } }))
  t.after(() => application.close())
  const result = await application.info({})
  assert.equal(result.items.length, 2)
  assert.equal(result.items[0].id, 'n2')
  assert.equal(result.items[0].title, '第二条')
  assert.equal(result.source, 'em-default')
})

test('INFO-APP02 since 只返回更新条目', async t => {
  const { application, advance } = await app(async () => response({ data: { fastNewsList: news } }))
  t.after(() => application.close())
  const all = await application.info({})
  assert.equal(all.items.length, 2)
  advance(2000)
  assert.deepEqual((await application.info({ since: all.items[1].at })).items.map(item => item.id), ['n2'])
  advance(2000)
  assert.deepEqual((await application.info({ since: all.items[0].at })).items, [])
})

// 未配置时不能说"没有快讯": 空列表和配置缺失必须是两种结果
test('INFO-APP03 未配置快讯来源时明确报错', async t => {
  const storage = memoryStorage()
  const root = storage.maps.control.get('root')
  root.routes = root.routes.filter(route => route.capability !== 'info')
  root.routingRevision = 1
  let clock = 1700000000000
  const application = await createApplication({ storageDomain: storage, now: () => clock, fetch: async () => response({ data: { fastNewsList: [] } }), credentials: null, env: {} })
  t.after(() => application.close())
  await assert.rejects(() => application.info({}), /未配置快讯来源/)
})
