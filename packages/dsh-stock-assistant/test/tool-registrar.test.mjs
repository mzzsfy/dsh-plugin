import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolRegistrar } from '../src/tool-registrar.mjs'

// 假 tools 服务: 记录注册与注销, 可注入"第几个 register 抛错"
function fakeTools({ failAt = null } = {}) {
  const calls = { registered: [], disposed: [] }
  let nth = 0
  return {
    calls,
    register(definition) {
      nth += 1
      if (failAt !== null && nth === failAt) throw new Error('宿主拒绝注册')
      calls.registered.push(definition.name)
      return () => { calls.disposed.push(definition.name) }
    },
  }
}
const defs = (...names) => names.map(name => ({ name }))

test('REG01 打开时注册全部工具, 关闭时全部注销', () => {
  const tools = fakeTools(), registrar = createToolRegistrar(defs('stock_profile', 'stock_market'), tools)
  assert.equal(registrar.sync(true), true)
  assert.deepEqual(tools.calls.registered, ['stock_profile', 'stock_market'])
  assert.equal(registrar.sync(true), true, '重复打开是幂等的')
  assert.deepEqual(tools.calls.registered, ['stock_profile', 'stock_market'], '不重复注册')
  assert.equal(registrar.sync(false), false)
  assert.deepEqual(tools.calls.disposed.sort(), ['stock_market', 'stock_profile'])
})

test('REG02 开→关→开 能反复来回', () => {
  const tools = fakeTools(), registrar = createToolRegistrar(defs('a', 'b'), tools)
  registrar.sync(false)
  assert.equal(tools.calls.registered.length, 0, '初始关闭不注册')
  registrar.sync(true)
  registrar.sync(false)
  registrar.sync(true)
  assert.deepEqual(tools.calls.registered, ['a', 'b', 'a', 'b'], '开两次就是两轮完整注册')
  // 只有中间那一次 sync(false) 真的注销了; 末尾再同步只能是幂等空操作
  assert.deepEqual(tools.calls.disposed.sort(), ['a', 'b'])
  assert.equal(registrar.count, 2, '最后一轮仍处于已注册')
})

// 中途抛错是最容易被忽略的路径: map 式一次性注册会把已成功的半套留成孤儿
test('REG03 注册中途抛错时已成功的工具被立刻注销, 不留孤儿', () => {
  const tools = fakeTools({ failAt: 2 }), registrar = createToolRegistrar(defs('a', 'b', 'c'), tools)
  const warnings = []
  const withWarn = createToolRegistrar(defs('a', 'b', 'c'), tools, message => warnings.push(message))
  assert.equal(withWarn.sync(true), false, '整轮失败, 不处于已注册状态')
  assert.deepEqual(tools.calls.registered, ['a'], '第一只注册过')
  assert.deepEqual(tools.calls.disposed, ['a'], '第一只必须被注销, 否则成为无人持有的孤儿')
  assert.equal(withWarn.count, 0)
  assert.match(warnings[0], /宿主拒绝注册/)
  assert.equal(registrar.count, 0)
})

test('REG04 注册失败后再次拨动仍能恢复', () => {
  // failAt 只对第一次的第二个注册生效: 模拟宿主瞬时故障
  let nth = 0
  const calls = { registered: [], disposed: [] }
  const tools = {
    calls,
    register(definition) {
      nth += 1
      if (nth === 2) throw new Error('宿主瞬时拒绝')
      calls.registered.push(definition.name)
      return () => { calls.disposed.push(definition.name) }
    },
  }
  const registrar = createToolRegistrar(defs('a', 'b'), tools)
  assert.equal(registrar.sync(true), false, '第一次失败')
  assert.deepEqual(calls.disposed, ['a'], '失败后回滚干净')
  assert.equal(registrar.sync(true), true, '再次拨动能成功注册')
  assert.deepEqual(calls.registered, ['a', 'a', 'b'])
  assert.equal(registrar.count, 2)
})

test('REG05 关闭再打开不会残留上一轮的注销器', () => {
  const tools = fakeTools(), registrar = createToolRegistrar(defs('a'), tools)
  registrar.sync(true); registrar.sync(false); registrar.sync(true); registrar.sync(false)
  assert.deepEqual(tools.calls.registered, ['a', 'a'])
  assert.deepEqual(tools.calls.disposed, ['a', 'a'])
  assert.equal(registrar.count, 0)
})
