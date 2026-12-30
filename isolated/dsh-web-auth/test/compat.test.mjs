import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import semver from 'semver'
import { selectAuthenticationService, watchFiberUnload } from '../src/compat.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const hostSupports = range => version => semver.satisfies(version, range, { includePrerelease: true })

const fake = services => ({
  get(name) {
    return services[name]
  },
})

test('AUTH-17 同时存在两种关联服务时使用 DSH 0.4 的冒号键', () => {
  const service = selectAuthenticationService(fake({
    'connection:authentication': {},
    'connection.authentication': {},
  }))
  assert.equal(service, 'connection:authentication')
})

test('AUTH-17 只有 DSH 0.3 的点号关联服务时回退', () => {
  const service = selectAuthenticationService(fake({ 'connection.authentication': {} }))
  assert.equal(service, 'connection.authentication')
})

test('AUTH-17 两代关联服务都不可用时返回空值', () => {
  assert.equal(selectAuthenticationService(fake({})), undefined)
})

test('AUTH-17 DSH 0.4 通过 Fiber 中止信号同步收尾', () => {
  const controller = new AbortController()
  let ended = 0
  watchFiberUnload({ fiber: { signal: controller.signal } }, () => true, () => { ended++ })
  assert.equal(ended, 0)
  controller.abort()
  assert.equal(ended, 1)
})

test('AUTH-17 DSH 0.3 无中止信号时按 Fiber 状态同步收尾', () => {
  let listener
  let active = true
  const fiber = {}
  const ctx = {
    fiber,
    get(key) {
      assert.equal(key, 'webAuthReady')
      return active ? {} : undefined
    },
    on(event, callback) {
      assert.equal(event, 'internal/status')
      listener = callback
      return () => {}
    },
  }
  let ended = 0
  watchFiberUnload(ctx, () => ctx.get('webAuthReady') !== undefined, () => { ended++ })
  listener({}, 2)
  assert.equal(ended, 0)
  listener(fiber, 2)
  assert.equal(ended, 0)
  active = false
  listener(fiber, 2)
  assert.equal(ended, 1)
})

test('AUTH-17 声明范围覆盖 DSH 0.3 与 0.4 的已发布预版本且不包含 0.5', () => {
  for (const range of [manifest.engines.dsh, manifest.peerDependencies['@deepseek-ai/dsh']]) {
    const supports = hostSupports(range)
    for (const version of ['0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1']) {
      assert.equal(supports(version), true, `${range} 应接受 ${version}`)
    }
    for (const version of ['0.3.0-alpha.1', '0.5.0-alpha.1']) {
      assert.equal(supports(version), false, `${range} 应拒绝 ${version}`)
    }
  }
})
