import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'
import { recentSummaryOf, recentTtftSeconds, summarizeRecentSpeed } from '../src/recent-summary.js'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

const row = (extra = {}) => ({
  model: 'a/b',
  streamOutputTokens: 100,
  streamSpanMs: 1000,
  streamSampleReason: null,
  reportedOutputTokens: 100,
  elapsedMs: 2000,
  ttftMs: 1200,
  completedAt: 5000,
  ...extra,
})

const samples = [
  [row()],
  [row({ streamOutputTokens: 500, streamSpanMs: 2000 }), row({ streamOutputTokens: 300, streamSpanMs: 1000 })],
  [
    row({ model: 'a/b', streamOutputTokens: 300, streamSpanMs: 3000 }),
    row({ model: 'a/b', streamOutputTokens: 100, streamSpanMs: 150, streamSampleReason: 'concentrated', elapsedMs: 500, reportedOutputTokens: 200 }),
  ],
  [
    row({ model: 'x/y', streamOutputTokens: 100, streamSpanMs: 500, streamSampleReason: 'concentrated' }),
    row({ model: 'x/y', streamOutputTokens: 0, streamSpanMs: 0, streamSampleReason: 'concentrated', elapsedMs: 2000, reportedOutputTokens: 250 }),
  ],
  [row({ streamOutputTokens: null, streamSpanMs: null, elapsedMs: 2000, reportedOutputTokens: null })],
  [
    row({ model: 'm1', streamOutputTokens: 50, streamSpanMs: 100, ttftMs: 0 }),
    row({ model: 'm2', ttftMs: 300, streamOutputTokens: 70, streamSpanMs: 400 }),
    row({ model: 'm1', ttftMs: undefined }),
  ],
]

test('Given 多种样本窗口 When 计算轻量摘要 Then 速度与 TTFT 口径与 client 函数完全一致', () => {
  for (const rows of samples) {
    const host = recentSummaryOf({ rows, open: null })
    const clientSpeed = core.summarizeRequestSpeed(rows)?.speed ?? null
    assert.equal(host.speed, clientSpeed)
    assert.equal(host.ttftSeconds, core.requestTtftAverageSeconds(rows))
    assert.equal(host.count, rows.length)
    assert.equal(host.open, false)
  }
})

test('Given 最新完成时间 When 生成摘要 Then updatedAt 取末行完成时刻', () => {
  const rows = [row({ completedAt: 10 }), row({ completedAt: 30 })]
  assert.equal(recentSummaryOf({ rows, open: { turn: 1 } }).updatedAt, 30)
  assert.equal(recentSummaryOf({ rows: [{ completedAt: undefined }], open: null }).updatedAt, 0)
})

test('Given TTFT 超过十个样本 When 取平均 Then 只取最近十个合法值', () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({ ttftMs: index * 100 }))
  assert.equal(recentTtftSeconds(rows), core.requestTtftAverageSeconds(rows))
})
