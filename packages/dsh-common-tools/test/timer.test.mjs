import { test } from 'node:test'
import assert from 'node:assert/strict'
import { injectTimer, TIMER_SERVICES } from '../src/timer.js'

function createHost() {
  const registrations = new Map()
  const services = new Map()
  const activeRecords = new Map()
  const effects = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    inject(deps, fn) {
      const name = deps[0]
      if (!registrations.has(name)) registrations.set(name, [])
      registrations.get(name).push(fn)
      if (services.has(name)) activate(name, fn)
    },
  }

  function activate(name, fn) {
    const record = { cleanup: fn(services.get(name)) }
    if (!activeRecords.has(name)) activeRecords.set(name, new Map())
    activeRecords.get(name).set(fn, record)
  }

  function remove(name) {
    const records = activeRecords.get(name)
    services.delete(name)
    activeRecords.delete(name)
    for (const record of [...records?.values() ?? []].reverse()) {
      if (typeof record.cleanup === 'function') record.cleanup()
    }
  }

  return {
    ctx,
    provide(name, service) {
      if (services.has(name)) remove(name)
      services.set(name, service)
      for (const fn of registrations.get(name) ?? []) activate(name, fn)
    },
    remove,
    disposePlugin() {
      for (const dispose of effects.splice(0).reverse()) {
        if (typeof dispose === 'function') dispose()
      }
      for (const name of [...services.keys()]) remove(name)
    },
  }
}

function timerService(interval = () => () => {}) {
  return { interval }
}

test('timer:新宿主 std:timer 就绪即武装,卸载后释放', () => {
  const host = createHost()
  const arms = []
  const releases = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
    return () => releases.push(timerCtx)
  })
  assert.equal(TIMER_SERVICES[0], 'std:timer')
  assert.equal(controller.running, false)
  host.provide('std:timer', timerService())
  assert.equal(controller.running, true)
  assert.equal(controller.service, 'std:timer')
  assert.equal(arms.length, 1)
  host.remove('std:timer')
  assert.equal(controller.running, false)
  assert.equal(releases.length, 1)
})

test('timer:旧宿主 timer 就绪即武装', () => {
  const host = createHost()
  const arms = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
  })
  host.provide('timer', timerService())
  assert.equal(controller.running, true)
  assert.equal(controller.service, 'timer')
  assert.equal(arms.length, 1)
})

test('timer:两代服务同时存在只武装一次,当前服务卸载后切到另一服务', () => {
  const host = createHost()
  const arms = []
  const releases = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
    return () => releases.push(timerCtx)
  })
  const std = timerService()
  const legacy = timerService()
  host.provide('std:timer', std)
  host.provide('timer', legacy)
  assert.equal(arms.length, 1)
  assert.equal(arms[0], std)
  assert.equal(controller.service, 'std:timer')
  host.remove('std:timer')
  assert.deepEqual(releases, [std])
  assert.equal(controller.running, true)
  assert.equal(controller.service, 'timer')
  assert.deepEqual(arms, [std, legacy])
  host.remove('timer')
  assert.equal(controller.running, false)
  assert.deepEqual(releases, [std, legacy])
})

test('timer:当前服务健康时不抢切,卸载后恢复到另一代服务', () => {
  const host = createHost()
  const arms = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
  })
  const legacy = timerService()
  const std = timerService()
  host.provide('timer', legacy)
  host.provide('std:timer', std)
  assert.deepEqual(arms, [legacy])
  host.remove('timer')
  assert.equal(controller.running, true)
  assert.deepEqual(arms, [legacy, std])
  assert.equal(controller.service, 'std:timer')
})

test('timer:延迟就绪与服务重建后仍能武装', () => {
  const host = createHost()
  const arms = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
  })
  assert.equal(controller.running, false)
  const first = timerService()
  host.provide('std:timer', first)
  assert.deepEqual(arms, [first])
  const second = timerService()
  host.provide('std:timer', second)
  assert.deepEqual(arms, [first, second])
  assert.equal(controller.running, true)
  assert.equal(controller.service, 'std:timer')
})

test('timer:插件卸载时释放当前任务且不会向另一服务重挂', () => {
  const host = createHost()
  const arms = []
  const releases = []
  injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
    return () => releases.push(timerCtx)
  })
  const std = timerService()
  const legacy = timerService()
  host.provide('std:timer', std)
  host.provide('timer', legacy)
  host.disposePlugin()
  assert.deepEqual(arms, [std])
  assert.deepEqual(releases, [std])
})

test('timer:服务方法面不可用则跳过,不误报武装', () => {
  const host = createHost()
  const arms = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
  })
  host.provide('std:timer', {})
  assert.equal(controller.running, false)
  host.provide('timer', timerService())
  assert.equal(controller.running, true)
  assert.equal(arms.length, 1)
})

test('timer:武装异常时告警、回调并尝试另一服务', (t) => {
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args))
  const host = createHost()
  const errors = []
  const arms = []
  const controller = injectTimer(host.ctx, (timerCtx) => {
    arms.push(timerCtx)
    if (timerCtx === std) throw new Error('std failed')
  }, {
    onError: (error, name) => errors.push([name, error.message]),
  })
  const std = timerService()
  host.provide('std:timer', std)
  host.provide('timer', timerService())
  // 新服务就绪会重新对账:故障的 std:timer 仍优先重试一次,失败后再落到 timer
  assert.equal(arms.length, 3)
  assert.equal(arms[0], std)
  assert.equal(arms[2] === std, false)
  assert.equal(controller.running, true)
  assert.equal(controller.service, 'timer')
  assert.deepEqual(errors, [['std:timer', 'std failed'], ['std:timer', 'std failed']])
  assert.equal(warnings.length > 0, true)
})

test('timer:释放函数抛错不向外泄漏', (t) => {
  t.mock.method(console, 'warn', () => {})
  const host = createHost()
  const errors = []
  const controller = injectTimer(host.ctx, () => () => { throw new Error('dispose failed') }, {
    onError: (error) => errors.push(error.message),
  })
  host.provide('std:timer', timerService())
  host.remove('std:timer')
  assert.equal(controller.running, false)
  assert.deepEqual(errors, ['dispose failed'])
})
