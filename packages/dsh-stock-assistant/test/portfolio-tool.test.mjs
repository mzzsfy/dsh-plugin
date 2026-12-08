import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { memoryStorage } from './helpers.mjs'
import { exportPortfolio } from '../src/portfolio.mjs'

// 组合导入要真的落到同一条写队列: 版本号推进、自选合并、导入后能再导出
async function app(t) {
  const application = await createApplication({ storageDomain: memoryStorage(), now: () => 1700000000000, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), credentials: null, env: {} })
  t.after(() => application.close())
  return application
}
const file = { format: 'dsh-stock-assistant/portfolio', version: 1, exportedAt: 1700000000000, items: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519', officialName: '贵州茅台', alias: '茅台', pinned: true, marks: [], quantity: 100, tags: ['白酒'] }] }

test('PORT01 导入把条目合并进自选并推进版本', async t => {
  const application = await app(t)
  const before = application.snapshot().control.revision
  const result = await application.mergePortfolio(file)
  assert.equal(result.revision, before + 1, '导入是一次真实写入')
  const control = application.snapshot().control
  assert.deepEqual(control.watchlist.order, ['XSHG:equity:600519'])
  assert.equal(control.watchlist.items['XSHG:equity:600519'].alias, '茅台')
  assert.equal(control.watchlist.items['XSHG:equity:600519'].quantity, 100)
})

test('PORT02 导入后能再导出, 且导出不含凭据与来源', async t => {
  const application = await app(t)
  await application.mergePortfolio(file)
  const exported = exportPortfolio(application.snapshot().control)
  assert.equal(exported.items.length, 1)
  const text = JSON.stringify(exported)
  for (const leaked of ['providers', 'routes', 'credentialRef', 'endpoints', 'proxy']) assert.ok(!text.includes(leaked), `导出不应含 ${leaked}`)
})

// 回执要按真实差异: 重复导入同一份文件新增为 0, 说"导入了 N 条"是谎报
test('PORT04 重复导入同一份文件时回执如实说新增 0', async t => {
  const application = await app(t)
  const first = await application.mergePortfolio(file)
  assert.equal(first.receipt.added, 1)
  const second = await application.mergePortfolio(file)
  assert.equal(second.receipt.added, 0, '第二次没有新增, 不能按文件条数谎报 1 条')
  // 追加项一律不置顶, 所以第二次导入会把 pinned 改回文件里的值: 这是真实变更, 回执要如实计入更新
  assert.equal(second.receipt.updated, 1)
  assert.equal(second.receipt.unchanged, 0)
  const third = await application.mergePortfolio(file)
  assert.equal(third.receipt.updated, 0, '状态稳定后第三次不再有变更')
  assert.equal(third.receipt.unchanged, 1)
})

test('PORT03 文件格式不对时明确拒绝', async t => {
  const application = await app(t)
  await assert.rejects(() => application.mergePortfolio({ format: 'nope' }), /文件格式/)
})
