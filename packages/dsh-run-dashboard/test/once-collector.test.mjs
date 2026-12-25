import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createOutputCollector } from '../src/lib/once.mjs'

test('createOutputCollector: 超过上限保留末尾并统计总字节数', () => {
  const collector = createOutputCollector(8)
  collector.add(Buffer.from('abc'))
  assert.equal(collector.text(), 'abc')
  assert.equal(collector.truncated, false)
  assert.equal(collector.totalBytes, 3)
  collector.add(Buffer.from('def'))
  assert.equal(collector.text(), 'abcdef')
  assert.equal(collector.truncated, false)
  assert.equal(collector.totalBytes, 6)
  collector.add(Buffer.from('ghij'))
  assert.equal(collector.truncated, true)
  assert.equal(collector.text(), 'cdefghij')
  assert.equal(collector.totalBytes, 10)
  collector.add(Buffer.from(''))
  assert.equal(collector.truncated, true)
  assert.equal(collector.totalBytes, 10)
  collector.add(Buffer.from('0123456789'))
  assert.equal(collector.truncated, true)
  assert.equal(collector.text(), '23456789')
  assert.equal(collector.totalBytes, 20)
})

test('createOutputCollector: 单块超过上限时只保留末尾', () => {
  const collector = createOutputCollector(4)
  collector.add(Buffer.from('abcdefghij'))
  assert.equal(collector.truncated, true)
  assert.equal(collector.text(), 'ghij')
  assert.equal(collector.totalBytes, 10)
  collector.add(Buffer.from([0x78, 0x79]))
  assert.equal(collector.text(), 'ijxy')
  assert.equal(collector.totalBytes, 12)
})
