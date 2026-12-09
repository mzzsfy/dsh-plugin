// 断线续传:bus 只保证"在线时收得到",断线期间的帧直接丢。
// 客户端重连后必须以本地最大字节游标走一次 REST `since` 补齐;补完之后再接 bus 增量。
// 本文件把这条链路从头到尾跑一遍:先在线收帧,再断线丢帧,再按游标补齐,最后校验
// "拼起来的文本 == 真实输出"且"没有一段字节被收两次"。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createBroadcaster, THROTTLE_MS } from '../src/lib/broadcast.mjs'
import { createRegistry } from '../src/lib/registry.mjs'
import { createRouter } from '../src/routes.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 假 PTY:测试直接往 handle 里写字节
function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal() {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const listeners = []
      const handle = {
        pid: 0,
        done,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        emit: (text) => { for (const listener of listeners) listener(Buffer.from(text, 'utf8')) },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() { resolveDone({ exitCode: 0, signal: null }) },
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

// 一个"客户端":按帧记账,支持断线(不再接收帧)与重连(走 REST 补齐)
function fakeClient(port) {
  const received = []
  const seenRanges = []
  let cursor = 0
  let online = true
  const append = (from, to, text) => {
    if (to <= from) return
    // 与本地游标重叠的部分按字节丢弃,保证字节区间首尾相接
    let body = text
    if (from < cursor) {
      const overlap = cursor - from
      let bytes = 0
      let index = 0
      for (const char of text) {
        const size = Buffer.byteLength(char, 'utf8')
        if (bytes + size > overlap) break
        bytes += size
        index += char.length
      }
      body = text.slice(index)
    }
    seenRanges.push({ from, to })
    received.push(body)
    cursor = Math.max(cursor, to)
  }
  return {
    get cursor() { return cursor },
    get text() { return received.join('') },
    ranges: seenRanges,
    disconnect() { online = false },
    reconnect() { online = true },
    onFrame(frame) {
      // 断线期间的帧直接丢,这是 bus 的真实行为(不给投递保证)
      if (!online || frame.kind !== 'log') return
      append(frame.from, frame.to, frame.text)
    },
    async catchUp(runId) {
      for (let guard = 0; guard < 64; guard += 1) {
        const page = await json(port, `${API}/runs/${encodeURIComponent(runId)}/log?since=${cursor}`)
        assert.equal(page.status, 200, JSON.stringify(page.body))
        if (page.body.text === '') break
        append(page.body.from, page.body.to, page.body.text)
        if (page.body.hasMore !== true) break
      }
      return cursor
    },
  }
}

// 起一套"注册表 + 广播器 + REST",把 bus 帧直接投给客户端
async function boot(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-resume-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const subprocess = fakeSubprocess()
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess } })
  const clients = []
  const publish = (frame) => { for (const client of clients) client.onFrame(frame) }
  const registry = createRegistry({ ctx, publish, logger: quiet, graceMs: 20, terminateTimeoutMs: 20 })
  const router = createRouter({
    ctx,
    registry,
    dataDir: join(workspace, 'data'),
    platform: 'win32',
    workspace,
    configs: {
      load: async () => ({ ok: true, value: { version: '1', configurations: [] } }),
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => 'cmd.exe',
    },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })
  return {
    workspace,
    port,
    registry,
    subprocess,
    addClient() {
      const client = fakeClient(port)
      clients.push(client)
      return client
    },
  }
}

const startRun = async (registry) => {
  const result = await registry.startRun({ config: { id: 'srv' }, spec: { command: 'node' }, cwd: '.', env: {} })
  assert.equal(result.error, undefined, JSON.stringify(result.error))
  return result.run.id
}

test('断线续传:断线期间的输出由 REST since 补齐,不重不漏', async (t) => {
  const harness = await boot(t)
  const client = harness.addClient()
  const id = await startRun(harness.registry)
  const handle = harness.subprocess.handles[0]

  // 在线阶段:收两帧
  handle.emit('online-1\r\n')
  await sleep(THROTTLE_MS * 1.5)
  handle.emit('online-2\r\n')
  await sleep(THROTTLE_MS * 1.5)
  const beforeDrop = client.cursor
  assert.ok(beforeDrop > 0, '在线阶段应当收到字节')
  assert.equal(client.text, 'online-1\r\nonline-2\r\n')

  // 断线:这期间的帧全部丢弃
  client.disconnect()
  handle.emit('offline-1\r\n')
  await sleep(THROTTLE_MS * 1.5)
  handle.emit('offline-2\r\n')
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(client.text, 'online-1\r\nonline-2\r\n', '断线期间不得有帧进来')

  // 重连:以本地最大字节走一次 REST 补齐
  client.reconnect()
  await client.catchUp(id)
  assert.equal(client.text, 'online-1\r\nonline-2\r\noffline-1\r\noffline-2\r\n')
  // 续传之后的新增量继续走 bus,与补齐的游标相接
  handle.emit('after-1\r\n')
  await sleep(THROTTLE_MS * 1.5)
  assert.equal(client.text, 'online-1\r\nonline-2\r\noffline-1\r\noffline-2\r\nafter-1\r\n')
})

test('断线续传:补齐两次(重复请求同一 since)不会把同一段字节记两次', async (t) => {
  const harness = await boot(t)
  const client = harness.addClient()
  const id = await startRun(harness.registry)
  const handle = harness.subprocess.handles[0]
  handle.emit('one\r\n')
  await sleep(THROTTLE_MS * 1.5)
  client.disconnect()
  handle.emit('two\r\n')
  await sleep(THROTTLE_MS * 1.5)
  client.reconnect()
  await client.catchUp(id)
  const first = client.text
  // 再补一次:游标已在末尾,REST 给空文本,不产生重复
  await client.catchUp(id)
  assert.equal(client.text, first)
  assert.equal(client.text, 'one\r\ntwo\r\n')
  // 所有收到的区间两两不重叠
  // 帧坐标是缓冲坐标:每行按 CRLF 计字节
  assert.deepEqual(client.ranges, [{ from: 0, to: 5 }, { from: 5, to: 10 }])
})

test('重连补齐的 from 与本地游标严丝合缝(帧坐标即 REST 坐标)', async (t) => {
  const harness = await boot(t)
  const client = harness.addClient()
  const id = await startRun(harness.registry)
  const handle = harness.subprocess.handles[0]
  handle.emit('alpha\r\n')
  await sleep(THROTTLE_MS * 1.5)
  const cursor = client.cursor
  client.disconnect()
  handle.emit('beta\r\n')
  await sleep(THROTTLE_MS * 1.5)
  const page = await json(harness.port, `${API}/runs/${encodeURIComponent(id)}/log?since=${cursor}`)
  assert.equal(page.body.from, cursor, 'REST 补给的 from 就是客户端报的 since')
  assert.equal(page.body.text, 'beta\r\n')
})

test('新客户端从 0 补齐:拿到的是本实例的完整输出,与 bus 重放一致', async (t) => {
  const harness = await boot(t)
  await startRun(harness.registry)
  const handle = harness.subprocess.handles[0]
  handle.emit('first\r\n')
  await sleep(THROTTLE_MS * 1.5)
  // 后加入的客户端:断线期间没有它的帧,只能靠 REST
  const late = harness.addClient()
  late.disconnect()
  handle.emit('second\r\n')
  await sleep(THROTTLE_MS * 1.5)
  late.reconnect()
  const page = await json(harness.port, `${API}/runs/${encodeURIComponent(harness.registry.list()[0].id)}/log?since=0`)
  assert.equal(page.body.text, 'first\r\nsecond\r\n')
  assert.equal(page.body.from, 0)
})

test('广播器与 REST 同一坐标:最后一帧的 to 就是 REST 继续的位置', async (t) => {
  const frames = []
  const lines = []
  let offset = 0
  const readLog = (_runId, fromByte = 0) => {
    const retained = lines.filter((line) => line.offset > fromByte)
    // 协议文本保留缓冲原样:换行按 CRLF 计,游标跨度才与文本字节数相等
    const text = retained.map((line) => `${line.text}\r\n`).join('')
    const to = lines.length > 0 && lines[lines.length - 1].offset > fromByte ? lines[lines.length - 1].offset : fromByte
    return { text, nextOffset: to, lossy: false }
  }
  const broadcaster = createBroadcaster({ publish: (frame) => frames.push(frame), readLog, logger: quiet })
  broadcaster.attach('r#1')
  lines.push({ offset: 6, text: 'hello' })
  offset = 6
  broadcaster.onLog({ id: 'r#1', logOffset: offset })
  await sleep(THROTTLE_MS * 1.5)
  const log = frames.find((frame) => frame.kind === 'log')
  assert.equal(log.text, 'hello\r\n')
  assert.equal(log.to, 6)
  // 客户端把 6 当 since 请求:REST 从 6 接着给下一段
  lines.push({ offset: 12, text: 'world' })
  const next = readLog('r#1', log.to)
  assert.equal(next.text, 'world\r\n')
  assert.ok(next.nextOffset > log.to)
})
