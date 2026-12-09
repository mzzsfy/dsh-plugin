// 并发闸门:全局上限、单配置上限、FIFO 出队、排队不占全局名额。
// 闸门是纯内存结构,不碰进程,所以这里全部是同步断言。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createConcurrencyGate,
  DEFAULT_INSTANCE_LIMIT,
  DEFAULT_MAX_CONCURRENT,
  instanceLimitOf,
} from '../src/lib/queue.mjs'

test('默认值:全局 8、单配置 1(DESIGN D15)', () => {
  assert.equal(DEFAULT_MAX_CONCURRENT, 8)
  assert.equal(DEFAULT_INSTANCE_LIMIT, 1)
  const gate = createConcurrencyGate()
  assert.equal(gate.maxConcurrent, 8)
  assert.equal(gate.instanceLimit, 1)
})

test('instanceLimitOf:配置优先,缺省回落实例上限,非法值按缺省处理', () => {
  assert.equal(instanceLimitOf({ instanceLimit: 3 }), 3)
  assert.equal(instanceLimitOf({}), 1)
  assert.equal(instanceLimitOf({ instanceLimit: 0 }), 1)
  assert.equal(instanceLimitOf({ instanceLimit: 2.5 }), 1)
  assert.equal(instanceLimitOf({ instanceLimit: '3' }), 1)
  assert.equal(instanceLimitOf({}, 4), 4)
})

test('全局上限:前两个放行,第三个进队并给出位置', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 2 })
  assert.deepEqual(gate.acquire({ id: 'a#1', configId: 'a' }), { granted: true })
  assert.deepEqual(gate.acquire({ id: 'b#1', configId: 'b' }), { granted: true })
  assert.deepEqual(gate.acquire({ id: 'c#1', configId: 'c' }), { granted: false, position: 1 })
  assert.deepEqual(gate.acquire({ id: 'd#1', configId: 'd' }), { granted: false, position: 2 })
  assert.deepEqual(gate.stats(), { running: 2, queued: 2, limit: 2 })
})

test('单配置上限:同一配置超限直接拒绝,连排队都不给', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 8 })
  assert.deepEqual(gate.acquire({ id: 'a#1', configId: 'a' }), { granted: true })
  assert.deepEqual(gate.acquire({ id: 'a#2', configId: 'a' }), { granted: false, saturated: true })
  // 配置自己放开上限:第二个被放行
  assert.deepEqual(gate.acquire({ id: 'a#2', configId: 'a', limit: 2 }), { granted: true })
  assert.deepEqual(gate.acquire({ id: 'a#3', configId: 'a', limit: 2 }), { granted: false, saturated: true })
})

test('FIFO:释放一个名额只放行队头,不跳队', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 2 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  gate.acquire({ id: 'c#1', configId: 'c' })
  gate.acquire({ id: 'd#1', configId: 'd' })
  assert.deepEqual(gate.queued(), ['c#1', 'd#1'])
  assert.deepEqual(gate.release('a#1'), ['c#1'])
  assert.deepEqual(gate.queued(), ['d#1'])
  assert.deepEqual(gate.release('b#1'), ['d#1'])
  assert.deepEqual(gate.queued(), [])
  assert.deepEqual(gate.stats(), { running: 2, queued: 0, limit: 2 })
})

test('排队中的实例不占全局名额:全满时排队,空出一个槽即出队', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  assert.equal(gate.stats().running, 1, '排队不占全局名额')
  assert.deepEqual(gate.release('a#1'), ['b#1'])
  assert.equal(gate.stats().running, 1)
})

test('单配置上限:排队中的实例也占着自己配置的名额', () => {
  // 不占的话,同一配置在排队期间能被连点十次,出队时全都放出去
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  assert.deepEqual(gate.acquire({ id: 'b#2', configId: 'b' }), { granted: false, saturated: true })
  gate.release('a#1')
  // 放行后仍占着:再点一次同一配置还是被拒
  assert.deepEqual(gate.acquire({ id: 'b#2', configId: 'b' }), { granted: false, saturated: true })
})

test('排队中撤单:从队列里摘掉并释放名额,不影响其他排队者', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  gate.acquire({ id: 'c#1', configId: 'c' })
  assert.deepEqual(gate.queued(), ['b#1', 'c#1'])
  assert.deepEqual(gate.release('b#1'), [], '撤单不腾全局名额,队列也不动')
  assert.deepEqual(gate.queued(), ['c#1'])
  assert.deepEqual(gate.release('a#1'), ['c#1'])
})

test('释放未登记的名额是空操作', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  assert.deepEqual(gate.release('nope#1'), [])
  assert.deepEqual(gate.stats(), { running: 0, queued: 0, limit: 1 })
})

test('关闭:清空队列并不再放行', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  assert.deepEqual(gate.close(), ['b#1'])
  assert.equal(gate.closed, true)
  assert.deepEqual(gate.acquire({ id: 'c#1', configId: 'c' }), { granted: false, closed: true })
  assert.deepEqual(gate.queued(), [])
})

test('position 给出队内序号,不在队列里为 0', () => {
  const gate = createConcurrencyGate({ maxConcurrent: 1 })
  gate.acquire({ id: 'a#1', configId: 'a' })
  gate.acquire({ id: 'b#1', configId: 'b' })
  gate.acquire({ id: 'c#1', configId: 'c' })
  assert.equal(gate.position('b#1'), 1)
  assert.equal(gate.position('c#1'), 2)
  assert.equal(gate.position('a#1'), 0)
})

test('最大值校验:非法上限回落默认值', () => {
  assert.equal(createConcurrencyGate({ maxConcurrent: 0 }).maxConcurrent, DEFAULT_MAX_CONCURRENT)
  assert.equal(createConcurrencyGate({ maxConcurrent: -3 }).maxConcurrent, DEFAULT_MAX_CONCURRENT)
  assert.equal(createConcurrencyGate({ instanceLimit: 0 }).instanceLimit, DEFAULT_INSTANCE_LIMIT)
})