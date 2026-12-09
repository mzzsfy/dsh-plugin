// host 半区行为:能力探测四态、干净禁用、健康路由过宿主闸门、卸载注销路由。
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.js'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const spawnTerminal = async () => ({})
const SUBPROCESS_READY = { subprocess: { spawnTerminal } }
const API_PREFIX = '/api/run-dashboard'

async function boot(context, options = {}) {
  const webServer = options.webServer ?? new FakeWebServer()
  const ctx = makeCtx(webServer, options)
  const port = await webServer.listen()
  return { webServer, ctx, port, apply: () => plugin.apply(ctx) }
}

test('导出形状: name 为完整 npm 名, inject 声明 webServer, apply 为函数', () => {
  assert.equal(plugin.name, '@mzzsfy/dsh-run-dashboard')
  assert.deepEqual(plugin.inject, ['webServer'])
  assert.equal(typeof plugin.apply, 'function')
})

test('干净禁用: webServer 缺 register 时打日志返回,不注册任何东西、不抛错', async (t) => {
  const warnings = []
  const restore = captureWarn(t, warnings)
  try {
    let registered = 0
    const ctx = makeCtx({}, { connection: undefined })
    ctx.webServer = { register: undefined, count: () => { registered += 1 } }
    assert.doesNotThrow(() => plugin.apply(ctx))
    assert.equal(ctx.effects.length, 0, '干净禁用时不得注册 effect')
    assert.equal(registered, 0)
    assert.match(warnings.join('\n'), /webServer\.register/)
  } finally {
    restore()
  }
})

test('能力探测四态: 服务缺失/缺导出/就绪,健康路由如实回报', async (t) => {
  const cases = [
    ['无 subprocess 服务', {}, { subprocessService: false, spawnTerminal: false }],
    ['服务在但缺 spawnTerminal', { subprocess: {} }, { subprocessService: true, spawnTerminal: false }],
    ['服务与导出就绪', SUBPROCESS_READY, { subprocessService: true, spawnTerminal: true }],
  ]
  for (const [label, services, expected] of cases) {
    const harness = await boot(null, { services })
    t.after(async () => {
      harness.ctx.disposeAll()
      await harness.webServer.close()
    })
    const warnings = []
    const restore = captureWarn(t, warnings)
    try {
      harness.apply()
      const response = await json(harness.port, `${API_PREFIX}/health`)
      assert.equal(response.status, 200, label)
      assert.deepEqual(response.body.capabilities, expected, label)
      assert.equal(response.body.enabled, expected.spawnTerminal, label)
      assert.equal(response.body.plugin, plugin.name)
      assert.equal(response.body.phase, 'execution')
    } finally {
      restore()
    }
    // 缺执行通道时干净禁用:只打一条告警,路由面仍保留只读探测。
    // 总线装配发生在健康面之外,common-tools 在测试夹具里没有 webServer.registerUpgrade,
    // 自己会降级为 noop 并各打一条告警,所以这里只断言"至少一条本包的执行通道告警"
    const execWarnings = warnings.filter((line) => /spawnTerminal/.test(line))
    assert.equal(execWarnings.length, expected.spawnTerminal ? 0 : 1, label)
  }
})

test('健康路由首行过宿主闸门: 拒绝时按状态码结束,业务面不执行', async (t) => {
  const harness = await boot(null, { connection: { requestRejection: () => 401 }, services: SUBPROCESS_READY })
  t.after(async () => {
    harness.ctx.disposeAll()
    await harness.webServer.close()
  })
  harness.apply()
  const response = await json(harness.port, `${API_PREFIX}/health`)
  assert.equal(response.status, 401)
  assert.equal(response.body, 'unauthorized')
})

test('未注册路径回 404 JSON,且不落到宿主 fallback', async (t) => {
  const harness = await boot(null, { services: SUBPROCESS_READY })
  t.after(async () => {
    harness.ctx.disposeAll()
    await harness.webServer.close()
  })
  harness.apply()
  const response = await json(harness.port, `${API_PREFIX}/nope`)
  assert.equal(response.status, 404)
  assert.equal(typeof response.body, 'object')
})

test('卸载: effect disposer 注销路由,前缀表清空', async (t) => {
  const harness = await boot(null, { services: SUBPROCESS_READY })
  t.after(async () => { await harness.webServer.close() })
  harness.apply()
  assert.equal(harness.webServer.prefixes.size, 1)
  // M9 起每个 apply 注册四条 effect: api / agent tools / agent prompt / execution teardown
  assert.equal(harness.ctx.effects.length, 4)
  assert.deepEqual(
    harness.ctx.effects.map((entry) => entry.label).sort(),
    ['dsh-run-dashboard agent prompt', 'dsh-run-dashboard agent tools', 'dsh-run-dashboard api', 'dsh-run-dashboard execution teardown'],
  )
  harness.ctx.disposeAll()
  assert.equal(harness.webServer.prefixes.size, 0)
  const response = await json(harness.port, `${API_PREFIX}/health`)
  assert.equal(response.status, 404)
})

test('数据目录: DSH_RUN_DASHBOARD_DATA_DIR 覆盖优先,缺省从 DSH_HOME 派生', () => {
  assert.equal(plugin.resolveDataDir({ DSH_RUN_DASHBOARD_DATA_DIR: 'C:/tmp/rd', DSH_HOME: 'C:/home' }), 'C:/tmp/rd')
  assert.equal(plugin.resolveDataDir({ DSH_RUN_DASHBOARD_DATA_DIR: '   ', DSH_HOME: 'C:/home' }), join('C:/home', 'dsh-run-dashboard'))
  assert.match(plugin.resolveDataDir({}), /dsh-run-dashboard$/)
})

test('健康路由响应带 dataDir 字段,反映 env 覆盖', async (t) => {
  const saved = process.env.DSH_RUN_DASHBOARD_DATA_DIR
  process.env.DSH_RUN_DASHBOARD_DATA_DIR = 'C:/tmp/dsh-run-dashboard-health'
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_RUN_DASHBOARD_DATA_DIR
    else process.env.DSH_RUN_DASHBOARD_DATA_DIR = saved
  })
  const harness = await boot(null, { services: SUBPROCESS_READY })
  t.after(async () => {
    harness.ctx.disposeAll()
    await harness.webServer.close()
  })
  harness.apply()
  const response = await json(harness.port, `${API_PREFIX}/health`)
  assert.equal(response.body.dataDir, 'C:/tmp/dsh-run-dashboard-health')
})

// 捕获 console.warn 以便断言"合法日志而非崩溃"
function captureWarn(t, sink) {
  const original = console.warn
  console.warn = (...args) => { sink.push(args.map(String).join(' ')) }
  return () => { console.warn = original }
}
