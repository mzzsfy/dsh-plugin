import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { test } from 'node:test'
import { CLIENT_SOURCE } from './client-eval.mjs'

const hook = "      inject: ['slots', 'locale', 'configForms'],"
let factory
new Function('window', CLIENT_SOURCE.replace(hook, `      createPricingAutosave,\n${hook}`))({
  __ModuleLoader__: { load(entry) { factory = entry.factory } },
})
const create = factory(() => ({ memo: fn => fn })).createPricingAutosave
const delay = 500

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const writes = [], statuses = []
  const queue = create({ delay, onStatus: (...args) => statuses.push(args), write(entry) {
    const gate = Promise.withResolvers()
    writes.push({ entry, ...gate })
    return gate.promise
  } })
  queue.setBaseline('A')
  return { ...queue, writes, statuses, tick: ms => t.mock.timers.tick(ms),
    edit: key => queue.schedule(key === null ? null : { key, rules: [key] }), keys: () => writes.map(w => w.entry.key) }
}

test('基线不重写；连续输入只在最后一次防抖窗口结束时写最新快照', async t => {
  const q = fixture(t)
  q.edit('A'); q.tick(delay)
  assert.deepEqual(q.keys(), [])
  assert.equal(await q.flush(), true)
  q.edit('B'); q.tick(delay - 1); q.edit('C'); q.tick(delay - 1)
  assert.deepEqual(q.keys(), [])
  assert.equal(q.statuses.at(-1)[0], 'pending')
  q.tick(1)
  assert.deepEqual(q.writes.map(w => w.entry.rules), [['C']])
  assert.equal(q.statuses.at(-1)[0], 'saving')
  q.writes[0].resolve(); await turn()
  assert.equal(q.statuses.at(-1)[0], 'saved')
  q.edit('C'); q.tick(delay)
  assert.deepEqual(q.keys(), ['C'])
})

test('在飞 B 时退回基线 A，先等 B 落盘再恢复 A，不误报已保存', async t => {
  const q = fixture(t)
  q.edit('B'); q.tick(delay); q.edit('C'); q.edit('A'); q.tick(delay)
  assert.deepEqual(q.keys(), ['B'])
  let settled = false
  const flushed = q.flush().then(ok => { settled = true; return ok })
  q.writes[0].resolve(); await turn()
  assert.deepEqual(q.keys(), ['B', 'A'])
  assert.equal(settled, false)
  assert.ok(!q.statuses.some(([s]) => s === 'saved'))
  q.writes[1].resolve()
  assert.equal(await flushed, true)
  assert.equal(q.statuses.at(-1)[0], 'saved')
})

for (const first of ['在飞回包', '防抖到期']) {
  test(`${first}先发生时，后续改价须等两个条件都满足才自动写入`, async t => {
    const q = fixture(t)
    q.edit('B'); q.tick(delay); q.edit('C'); q.tick(delay - 1)
    if (first === '在飞回包') { q.writes[0].resolve(); await turn() }
    else q.tick(1)
    assert.deepEqual(q.keys(), ['B'])
    if (first === '在飞回包') q.tick(1)
    else { q.writes[0].resolve(); await turn() }
    assert.deepEqual(q.keys(), ['B', 'C'])
    q.writes[1].resolve(); await turn()
    assert.equal(q.statuses.at(-1)[0], 'saved')
  })
}

test('在飞 B 时先改 C 再改回 B，flush 复用已发请求', async t => {
  const q = fixture(t)
  q.edit('B'); const first = q.flush()
  q.edit('C'); q.edit('B'); const second = q.flush(); q.tick(delay)
  assert.deepEqual(q.keys(), ['B'])
  q.writes[0].resolve()
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.deepEqual(q.keys(), ['B'])
})

test('无效草稿取消等待、屏蔽在途回包；cancel 后重新干净', async t => {
  const q = fixture(t)
  q.edit('B'); const first = q.flush(); q.edit('C'); q.edit(null); q.tick(delay)
  q.writes[0].resolve()
  assert.equal(await first, false)
  assert.equal(await q.flush(), false)
  assert.ok(!q.statuses.some(([s]) => s === 'saved'))
  q.edit('C'); q.cancel(); q.tick(delay)
  assert.equal(await q.flush(), true)
  assert.deepEqual(q.keys(), ['B'])
})

test('写失败不循环，并发 flush 均返回失败；再次显式 flush 只重试一次', async t => {
  const q = fixture(t)
  q.edit('B'); const first = q.flush(), second = q.flush()
  q.writes[0].reject(new Error('offline'))
  assert.deepEqual(await Promise.all([first, second]), [false, false])
  assert.deepEqual(q.statuses.at(-1), ['error', 'offline'])
  q.tick(delay); assert.deepEqual(q.keys(), ['B'])
  const retry = q.flush(); q.writes[1].resolve()
  assert.equal(await retry, true)
  assert.deepEqual(q.keys(), ['B', 'B'])
})

test('服务端写入 B 后回包丢失，改回 A 必须实际写回才能完成', async t => {
  const q = fixture(t)
  q.edit('B'); const first = q.flush()
  q.writes[0].reject(new Error('response lost'))
  assert.equal(await first, false)
  q.edit('A'); const restore = q.flush()
  assert.deepEqual(q.keys(), ['B', 'A'])
  assert.equal(q.statuses.at(-1)[0], 'saving')
  q.writes[1].resolve()
  assert.equal(await restore, true)
})

test('卸载时静默排空最后一项，旧写失败不阻断新键，新写失败不重试', async t => {
  const q = fixture(t)
  q.edit('B'); q.tick(delay); q.edit('C')
  const before = [...q.statuses]
  q.dispose(); q.edit('D')
  assert.deepEqual(q.keys(), ['B'])
  q.writes[0].reject(new Error('old')); await turn()
  assert.deepEqual(q.keys(), ['B', 'C'])
  q.writes[1].reject(new Error('new')); await turn()
  q.dispose(); q.tick(delay); await turn()
  assert.deepEqual(q.keys(), ['B', 'C'])
  assert.deepEqual(q.statuses, before)
})
