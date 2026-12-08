import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizePositions } from '../src/position.mjs'

const row = (over = {}) => ({ currency: 'CNY', quantity: 100, cost: 10, last: 11, ...over })

// 单只浮盈 = (现价 - 成本) * 数量; 成本取已录入的最低价成本标记
test('SUM01 单只持仓的市值与浮盈', () => {
  const summary = summarizePositions([row()])
  const cny = summary.byCurrency.CNY
  assert.equal(cny.cost, 1000)
  assert.equal(cny.marketValue, 1100)
  assert.equal(cny.profit, 100)
  assert.equal(cny.profitPct, 0.1)
  assert.equal(cny.counted, 1)
  assert.equal(cny.missing, 0)
})

// 汇总按证券币种分组: 港币与人民币不换算, 各自成一个账户
test('SUM02 跨币种不合并', () => {
  const summary = summarizePositions([row(), row({ currency: 'HKD', cost: 20, last: 18, quantity: 50 })])
  assert.deepEqual(Object.keys(summary.byCurrency).sort(), ['CNY', 'HKD'])
  assert.equal(summary.byCurrency.CNY.profit, 100)
  assert.equal(summary.byCurrency.HKD.profit, -100)
})

// 缺价(停牌/来源不供)的持仓不计入市值与浮盈, 但要单独计数, 界面才能说明"有 N 只没算进来"
test('SUM03 缺价不进聚合但计数', () => {
  const summary = summarizePositions([row(), row({ last: null }), row({ quantity: null }), row({ cost: null })])
  const cny = summary.byCurrency.CNY
  assert.equal(cny.counted, 1)
  assert.equal(cny.missing, 2)
  assert.equal(cny.profit, 100)
  assert.equal(cny.marketValue, 1100)
})

// 没有任何持仓时聚合为空对象而不是一批 0 —— 界面据此整条不显示。
// 有数量但缺价(停牌/来源不供)的票要留下 CNY 条目并计 missing, 那正是用户需要被告知的"算不出来"
test('SUM04 无持仓不产生币种条目, 缺价仍留条目', () => {
  assert.deepEqual(summarizePositions([]).byCurrency, {})
  assert.deepEqual(summarizePositions([row({ quantity: null })]).byCurrency, {})
  assert.deepEqual(summarizePositions([row({ cost: null })]).byCurrency.CNY, { cost: 0, marketValue: 0, profit: 0, profitPct: null, counted: 0, missing: 1 })
})

// 成本为 0 的持仓(如送股/建仓价为 0)不能当缺失: 它是真实的 0 成本, 浮盈等于全部市值
test('SUM05 零成本是合法持仓', () => {
  const cny = summarizePositions([row({ cost: 0 })]).byCurrency.CNY
  assert.equal(cny.counted, 1)
  assert.equal(cny.cost, 0)
  assert.equal(cny.profit, 1100)
  // 成本为 0 时百分比无意义, 必须是 null 而不是 Infinity
  assert.equal(cny.profitPct, null)
})

// 浮点误差: 三位小数的成本 × 数量会累积成 1e-13 量级, 聚合要按分位收口
test('SUM06 金额按分位收口', () => {
  const { CNY: cny } = summarizePositions([row({ cost: 10.1, quantity: 3, last: 10.3 }), row({ cost: 0.1, quantity: 3, last: 0.2 })]).byCurrency
  assert.equal(cny.cost, 30.6)
  assert.equal(cny.marketValue, 31.5)
  assert.equal(cny.profit, 0.9)
})
