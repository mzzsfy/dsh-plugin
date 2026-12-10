// host 半区行为:能力探测四态、干净禁用、健康路由过宿主闸门、卸载注销路由。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.js'
import { SETTINGS_FILE_NAME } from '../src/lib/settings.mjs'
import { DEFAULT_LOG_BUFFER_BYTES } from '../src/lib/output.mjs'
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

// 起一个真插件实例,执行面按需装配:首次访问 /settings 或 /runs 就会建注册表
async function bootWithSettings(t, { settingsText, options = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-host-settings-'))
  const home = await mkdtemp(join(tmpdir(), 'rd-host-home-'))
  if (settingsText !== undefined) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, SETTINGS_FILE_NAME), settingsText, 'utf8')
  }
  const harness = await boot(null, { services: SUBPROCESS_READY })
  // boot 的 apply 不带插件 options,这里直接调 plugin.apply 才能把 dataDir 注进去
  plugin.apply(harness.ctx, { dataDir: dir, runtimeFile: join(home, 'runtimes.json'), ...options })
  // 防漏断言:dataDir 必须落在临时目录,插件若漏用 options 就会写进生产 ~/.dsh
  const health = await json(harness.port, `${API_PREFIX}/health`)
  if (health.body.dataDir !== dir) throw new Error(`dataDir 未生效, 落到 ${health.body.dataDir}, 拒绝在生产目录跑测试`)
  // 清理按注册顺序执行:先关宿主再删目录,反了就是"目录没了宿主还在"
  t.after(async () => {
    harness.ctx.disposeAll()
    await harness.webServer.close()
    await rm(dir, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  })
  return { port: harness.port, dataDir: dir, home }
}

test('设置: 宿主装配注册表时读 settings.json 的并发上限', async (t) => {
  const { port, dataDir } = await bootWithSettings(t, { settingsText: JSON.stringify({ version: 1, maxConcurrent: 5, instanceLimit: 3 }) })
  // 先触发执行面装配(读取在装配前完成)
  const runs = await json(port, `${API_PREFIX}/runs`)
  // 隔离断言:dataDir 必须还是临时目录,漏传 options 会落到生产 ~/.dsh
  const health = await json(port, `${API_PREFIX}/health`)
  assert.equal(health.body.dataDir, dataDir)
  assert.equal(runs.body.concurrency.limit, 5)
  const settings = await json(port, `${API_PREFIX}/settings`)
  assert.deepEqual(settings.body.settings, { maxConcurrent: 5, instanceLimit: 3, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.deepEqual(settings.body.active, { maxConcurrent: 5, instanceLimit: 3 })
  assert.equal(settings.body.applied, true)
})

test('设置: 没有 settings.json 时按默认值装配,options 覆盖默认', async (t) => {
  const fallback = await bootWithSettings(t)
  const first = await json(fallback.port, `${API_PREFIX}/settings`)
  assert.deepEqual(first.body.settings, { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })

  const overridden = await bootWithSettings(t, { options: { maxConcurrent: 11, instanceLimit: 2 } })
  const second = await json(overridden.port, `${API_PREFIX}/settings`)
  assert.deepEqual(second.body.settings, { maxConcurrent: 11, instanceLimit: 2, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  const runs = await json(overridden.port, `${API_PREFIX}/runs`)
  assert.equal(runs.body.concurrency.limit, 11)
})

test('设置: 写设置落盘到数据目录,文件内容可被下次装配读到', async (t) => {
  const { port, dataDir } = await bootWithSettings(t)
  const written = await json(port, `${API_PREFIX}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxConcurrent: 6 }),
  })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  const document = JSON.parse(await readFile(join(dataDir, SETTINGS_FILE_NAME), 'utf8'))
  assert.equal(document.maxConcurrent, 6)
  assert.equal(document.instanceLimit, 1)
  // 运行期当场换表:落盘值与生效值一致
  assert.equal(written.body.applied, true)
})

test('设置: 执行面未装配时健康路由也按磁盘设置回报上限', async (t) => {
  // 只访问 /health 不建注册表:上限仍必须与装配后闸门拿到的一致,不能是硬编码默认值
  const { port } = await bootWithSettings(t, { settingsText: JSON.stringify({ maxConcurrent: 5, instanceLimit: 2 }) })
  const health = await json(port, `${API_PREFIX}/health`)
  assert.equal(health.body.concurrency.limit, 5)
  assert.equal(health.body.concurrency.running, 0)
  // 访问健康面不得建执行面:runs 仍为空且没有实例
  assert.deepEqual(health.body.runs, [])
})

test('设置: 写并发上限当场换表,上限立刻生效且不需要重启', async (t) => {
  const { port } = await bootWithSettings(t)
  const before = await json(port, `${API_PREFIX}/settings`)
  assert.equal(before.body.active.maxConcurrent, 8)
  // 装配执行面(建表用的是 8)
  await json(port, `${API_PREFIX}/runs`)
  const written = await json(port, `${API_PREFIX}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxConcurrent: 3 }),
  })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.equal(written.body.applied, true, JSON.stringify(written.body))
  const after = await json(port, `${API_PREFIX}/settings`)
  assert.equal(after.body.active.maxConcurrent, 3)
  const runs = await json(port, `${API_PREFIX}/runs`)
  assert.equal(runs.body.concurrency.limit, 3, '新闸门已接管')
})

test('设置: 损坏文件不让装配失败,按默认值起', async (t) => {
  const { port } = await bootWithSettings(t, { settingsText: '{"maxConcurrent":' })
  const settings = await json(port, `${API_PREFIX}/settings`)
  assert.equal(settings.status, 200)
  assert.equal(settings.body.corrupt, true)
  assert.deepEqual(settings.body.settings, { maxConcurrent: 8, instanceLimit: 1, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  const runs = await json(port, `${API_PREFIX}/runs`)
  assert.equal(runs.body.concurrency.limit, 8)
})

test('设置: 日志缓冲容量从设置读到注册表,写设置当场对新实例生效', async (t) => {
  // 装配期:文件里的容量必须真的到注册表(不是只回报不生效)
  const { port, dataDir } = await bootWithSettings(t, {
    settingsText: JSON.stringify({ version: 1, maxConcurrent: 4, instanceLimit: 2, logBufferBytes: 32 * 1024 }),
  })
  await json(port, `${API_PREFIX}/runs`)
  const before = await json(port, `${API_PREFIX}/settings`)
  assert.equal(before.body.settings.logBufferBytes, 32 * 1024)

  // 写新容量:换表不需要重开进程,新值必须落进下一个建起来的注册表
  const written = await json(port, `${API_PREFIX}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ logBufferBytes: 512 * 1024 }),
  })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.equal(written.body.settings.logBufferBytes, 512 * 1024)
  assert.equal(written.body.applied, true)
  // 容量只影响新建实例,不该把并发上限一起重建掉
  const after = await json(port, `${API_PREFIX}/settings`)
  assert.equal(after.body.settings.maxConcurrent, 4)
  assert.equal(after.body.active.maxConcurrent, 4)
  const document = JSON.parse(await readFile(join(dataDir, SETTINGS_FILE_NAME), 'utf8'))
  assert.equal(document.logBufferBytes, 512 * 1024)
})
