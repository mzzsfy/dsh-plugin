// registry 实例迁移与历史清空:
//   adopt/handoff 必须在不停 PTY、不丢日志游标的前提下换注册表(并发上限换值靠它);
//   clearHistory 只摘终态记录,在跑与排队的一个都不许动。
// 夹具用假 PTY:进程生命周期全由测试控制,断言的是注册表内部记录与名额的真实状态。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRegistry } from '../src/lib/registry.mjs'
import { makeCtx } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }

function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal(spec) {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const listeners = []
      const handle = {
        pid: 0,
        done,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        output: { on: (event, listener) => { if (event === 'data') listeners.push(listener) } },
        emit: (text) => { for (const listener of listeners) listener(Buffer.from(text, 'utf8')) },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() {},
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

const CONFIG = (id) => ({ id, run: { command: 'node', args: ['-v'] } })
const SPEC = { command: 'node', args: ['-v'] }

async function makeRegistry(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-adopt-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const subprocess = fakeSubprocess()
  const ctx = makeCtx({}, { services: { subprocess } })
  const registry = createRegistry({
    ctx,
    dataDir: join(workspace, 'data'),
    platform: 'win32',
    shell: 'cmd.exe',
    logger: quiet,
    graceMs: 20,
    terminateTimeoutMs: 20,
    ...options,
  })
  t.after(() => registry.dispose())
  return { registry, subprocess, workspace }
}

const start = (registry, id) => registry.startRun({ config: CONFIG(id), spec: SPEC, cwd: process.cwd(), env: {} })

test('handoff/adopt:在跑实例换注册表后不停进程,日志游标继续可读', async (t) => {
  const first = await makeRegistry(t, { maxConcurrent: 8, instanceLimit: 2 })
  const started = await start(first.registry, 'svc')
  assert.equal(started.run.state, 'running')
  const runId = started.run.id
  first.subprocess.handles[0].emit('hello\r\n')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const before = first.registry.readPage(runId, 0)
  assert.match(before.text, /hello/u)

  const second = await makeRegistry(t, { maxConcurrent: 4, instanceLimit: 1 })
  const handles = first.registry.handoff({ to: second.registry })
  assert.equal(handles.length, 1)
  const adopted = second.registry.adopt(handles)
  assert.deepEqual(adopted.adopted, [runId])
  assert.deepEqual(adopted.rejected, [])

  // 进程没被停:句柄没收到终止信号,新注册表里状态仍是 running
  const run = second.registry.get(runId)
  assert.equal(run.state, 'running')
  assert.equal(first.subprocess.handles.length, 1, '迁移不得重新 spawn')
  // 游标续接:从旧游标之后继续读得到新输出
  const since = before.nextOffset
  first.subprocess.handles[0].emit('world\r\n')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const page = second.registry.readPage(runId, since)
  assert.match(page.text, /world/u)
  // 旧注册表把读页转发给新主人,断线补齐不会因为迁移而 404
  assert.match(first.registry.readPage(runId, since).text, /world/u)
  assert.equal(first.registry.get(runId).state, 'running')
})

test('adopt:接管后退出结算落在新注册表,旧注册表不重复结算', async (t) => {
  const first = await makeRegistry(t, { instanceLimit: 2 })
  const started = await start(first.registry, 'svc')
  const runId = started.run.id

  const second = await makeRegistry(t, { instanceLimit: 1 })
  second.registry.adopt(first.registry.handoff({ to: second.registry }))

  first.subprocess.handles[0].settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(second.registry.get(runId).state, 'stopped', '新注册表收到结算')
  assert.equal(first.registry.get(runId).state, 'stopped', '转发读到的也是终态')
  // 名额在新表里释放:再起同配置可以拿到第二个实例
  const again = await start(second.registry, 'svc')
  assert.equal(again.run.state, 'running')
  assert.equal(second.subprocess.handles.length, 1)
})

test('adopt:并发上限收紧后超出单配置名额的记录被拒收,不静默丢弃', async (t) => {
  // 同一配置要拿到两条在跑,单配置上限必须 ≥2;第二条是否在跑取决于全局名额
  const first = await makeRegistry(t, { maxConcurrent: 4, instanceLimit: 2 })
  const a = await start(first.registry, 'svc')
  const b = await start(first.registry, 'svc')
  assert.notEqual(a.run.id, b.run.id)
  assert.equal(a.run.state, 'running')
  assert.equal(b.run.state, 'running')

  // 新表单配置上限 1:两条在跑实例只能接住一条
  const second = await makeRegistry(t, { maxConcurrent: 4, instanceLimit: 1 })
  const handles = first.registry.handoff({ to: second.registry })
  const adopted = second.registry.adopt(handles)
  assert.equal(adopted.adopted.length, 1)
  assert.equal(adopted.rejected.length, 1)
  // 退回的句柄仍带着记录本身,调用方据此决定停它或保留旧表
  assert.equal(adopted.rejected[0].record.state, 'running')
})

test('adopt:终态记录不占名额,可以整体迁入以保住历史列表', async (t) => {
  const first = await makeRegistry(t, { instanceLimit: 1 })
  const started = await start(first.registry, 'svc')
  first.subprocess.handles[0].settle({ exitCode: 1, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(first.registry.get(started.run.id).state, 'failed')

  const second = await makeRegistry(t, { instanceLimit: 1 })
  const adopted = second.registry.adopt(first.registry.handoff({ all: true }))
  assert.deepEqual(adopted.adopted, [started.run.id])
  // 历史迁进来但仍可以在同配置上起新实例(终态不占名额)
  const again = await start(second.registry, 'svc')
  assert.equal(again.run.state, 'running')
})

test('clearHistory:只摘终态记录,在跑与排队的不动,落盘日志保留', async (t) => {
  // 全局 1 + 单配置 2:同配置第一条在跑,第二条排队(全局名额已满)
  const { registry, subprocess } = await makeRegistry(t, { maxConcurrent: 1, instanceLimit: 2 })
  const running = await start(registry, 'svc')
  const queued = await start(registry, 'svc')
  assert.equal(running.run.state, 'running')
  assert.equal(queued.queued, true)

  // 制造一条终态记录:换成单配置上限 1 的表,让同配置的第二条被拒(不进表),
  // 再用全局名额满的排队实例撤队——撤队后的终态依赖既有转换表,这里改用直接结算的路径:
  // 让在跑那条退出,它落 stopped,成为唯一可清的终态记录
  subprocess.handles[0].settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(registry.get(running.run.id).state, 'stopped')

  const result = registry.clearHistory()
  assert.deepEqual(result.cleared, [running.run.id])
  assert.equal(result.kept, 1, '排队那条必须保留')
  assert.equal(registry.get(running.run.id), undefined)
  // 名额空出后排队的实例会出队启动——它自始至终没被清空逻辑碰过
  assert.equal(registry.get(queued.run.id).state, 'running')
  assert.equal(registry.list().length, 1)
})

test('clearHistory:落盘日志不随历史清空一起删', async (t) => {
  const { registry, subprocess } = await makeRegistry(t, { maxConcurrent: 4, instanceLimit: 2 })
  const started = await start(registry, 'svc')
  subprocess.handles[0].emit('payload\r\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  subprocess.handles[0].settle({ exitCode: 0, signal: null })
  await new Promise((resolve) => setTimeout(resolve, 40))
  const logFile = registry.get(started.run.id).logFile
  assert.ok(logFile !== null && logFile !== undefined)
  registry.clearHistory()
  assert.equal(registry.get(started.run.id), undefined)
  // 文件仍在:清空历史是"看不见了",不是"删掉了"
  const { readFile } = await import('node:fs/promises')
  assert.match(await readFile(logFile, 'utf8'), /payload/u)
})

test('clearHistory:没有终态记录时是空操作', async (t) => {
  const { registry } = await makeRegistry(t)
  const running = await start(registry, 'a')
  const result = registry.clearHistory()
  assert.deepEqual(result.cleared, [])
  assert.equal(result.kept, 1)
  assert.equal(registry.get(running.run.id).state, 'running')
})

test('既有语义未变:没有迁移时 stop/get/readPage 行为与原来一致', async (t) => {
  const { registry } = await makeRegistry(t)
  const started = await start(registry, 'svc')
  const runId = started.run.id
  assert.equal(registry.get('nope'), undefined)
  assert.equal(registry.readPage('nope', 0), undefined)
  assert.equal((await registry.stopRun('nope')).error.code, 'registry/not-found')
  const stopped = await registry.stopRun(runId)
  assert.equal(stopped.run.state, 'stopped')
  assert.equal((await registry.stopRun(runId)).alreadyStopped, true)
})