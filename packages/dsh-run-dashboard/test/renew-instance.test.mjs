import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { createService } from '../src/lib/service.mjs'
import { readRuns, runsPathOf, writeRuns } from '../src/lib/runs-store.mjs'
import { createRecord, recordFromDisk } from '../src/lib/record.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

async function fixture(t, { persisted = false, broken = false, cleared = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rd-lifetime-'))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'ws')
  await Promise.all([mkdir(dataDir), mkdir(workspace)])
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const children = []
  const spawned = Promise.withResolvers()
  const configs = ['a','b'].map(configId => ({ configId, label: configId, command: 'node', args: ['--version'] }))
  const spawnProcess = () => {
    const exit = Promise.withResolvers()
    const child = {
      stdout: new PassThrough(), stderr: new PassThrough(), done: exit.promise,
      terminate() {}, waitForExit: async () => typeof cleared === 'function' ? cleared() : cleared,
      exit(exitCode = 0) { exit.resolve({ exitCode }) },
      close() { this.exit(); this.stdout.end(); this.stderr.end() },
    }
    children.push(child)
    spawned.resolve(child)
    return child
  }
  const service = createService({ dataDir, settingsStore, workspaceStore, spawnProcess,
    loadWorkspace: persisted ? ws => workspaceStore.read(ws) : async () => ({ ok: true, configs }),
    stopBlockBoundMs: 500 })
  const path = runsPathOf(dataDir)
  if (broken) await writeFile(path, 'broken')
  await service.init()
  const until = async predicate => {
    const signal = AbortSignal.timeout(3000)
    while (!predicate()) await once(service.events, 'record-changed', { signal })
  }
  t.after(async () => {
    for (const child of children) child.close()
    await service.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  return { service, workspace, path, children, configs, dataDir, until, spawned: spawned.promise,
    start: (configId = 'a') => service.start({ workspace, configId }),
    save: (ws, config) => service.saveConfig({ workspace: ws, configuration: config }) }
}

test('R-ID 重跑分配新记录；旧清理不得触碰新轮文件', async t => {
  const { service, start, children, until, dataDir } = await fixture(t)
  const first = await start()
  children[0].close()
  await until(() => service.recordOf(first.runId).state === 'exited')
  const second = await start()
  assert.notEqual(first.runId, second.runId)
  assert.equal(service.recordOf(first.runId), null)
  assert.equal((await service.stop({runId:first.runId})).ok, false)
  children[1].close()
  await until(() => service.recordOf(second.runId).state === 'exited')
  assert.equal((await service.clear(first.runId)).ok, false)
  assert.deepEqual((await readRuns(dataDir)).records.map(r => r.runId), [second.runId])
  assert.equal((await service.readLog({runId:second.runId})).ok, true)
})

test('R-ID 重启回执指定继任实例，退出前后各只有一条记录', async t => {
  const { start, service, children, until, workspace } = await fixture(t)
  const first = await start()
  const next = await service.runAction('restart',{runId:first.runId},{workspace})
  assert.equal(next.ok, true)
  assert.notEqual(next.runId, first.runId)
  assert.equal(next.previousRunId, first.runId)
  assert.equal(service.recordOf(first.runId).state, 'stopping')
  children[0].close()
  await until(() => service.recordOf(next.runId)?.state === 'running')
  assert.equal(children.length, 2)
  assert.deepEqual(service.store.all().map(r => r.runId), [next.runId])
  assert.equal((await service.stop({runId:first.runId})).ok, false)
})

test('R-STOP 命令退出后即使输出未排空也不得重启', async t => {
  const { start, service, children, configs } = await fixture(t)
  const first = await start()
  children[0].exit(24)
  await new Promise(resolve => setImmediate(resolve))
  configs[0].command = ''
  assert.equal((await service.restart(first.runId)).reason, 'run-changed', '先核验原进程，避免准备无效交付')
  assert.equal(children.length, 1)
})

test('R-STOP 日志外部轮换广播状态但不结束等待中的停止', async t => {
  const { start, service, children } = await fixture(t)
  const {runId} = await start()
  const log = service.logPathOf(service.recordOf(runId))
  await service.readLog({runId})
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  service.processes.stopGracefully = async () => { entered.resolve(); await release.promise; return {ok:true} }
  const stopping = service.stop({runId})
  await entered.promise
  const frames = []
  const off = service.frames.subscribe({deliver: frame => frames.push(frame)})
  try {
    await rename(log, log+'.old')
    await writeFile(log, 'new\n')
    const read = await service.readLog({runId})
    release.resolve()
    const pending = await Promise.race([stopping, new Promise(resolve => setImmediate(() => resolve('pending')))])
    assert.equal(pending, 'pending')
    assert.ok(frames.some(f => f.kind === 'state' && f.runSeq === read.runSeq))
  } finally {
    off(); release.resolve(); children[0].close(); await stopping
  }
})

test('R-ENV 主命令或构建目录无效，拒绝重启且不向旧进程发信', async t => {
  const {start,service,configs,workspace,children} = await fixture(t)
  const first = await start()
  const stop = t.mock.method(children[0], 'terminate')
  await writeFile(join(workspace, 'not-a-dir'), 'file')
  for (const item of [
    {options:{cwd:'${workspaceFolder}/missing'}},
    {hooks:[{kind:'build', command:'node',cwd:'not-a-dir'}]},
  ]) {
    const original = configs[0]
    configs[0] = {...original, ...item}
    const reply = await service.restart(first.runId)
    assert.equal(reply.reason, 'invalid-local-directory')
    assert.equal(service.recordOf(first.runId).state, 'running')
    assert.equal(stop.mock.callCount(), 0)
    configs[0] = original
  }
})

test('R-ID 旧日志请求排队期间发生重跑，不能读取新内容或重新建立旧窗口', {timeout:5000}, async t => {
  const {service,start,children,until} = await fixture(t)
  const first = await start()
  children[0].close()
  await until(() => service.recordOf(first.runId).state === 'exited')
  const release = Promise.withResolvers()
  const pending = service.logWindows.serialize(() => release.promise, service.logPathOf(service.recordOf(first.runId)))
  const read = service.readLog({runId:first.runId,runSeq:1,afterByte:0})
  const removed = once(service.events,'record-removed')
  const next = start()
  try { await removed } finally { release.resolve() }
  await pending
  assert.equal((await next).ok,true)
  assert.equal((await read).code,'run/not-found')
  assert.equal(service.logWindows.peek(first.runId),null)
})

test('R-RUN 出队与直接启动共同拒绝冲突的原生依赖，并继续排队', async t => {
  const { service, start, configs, children } = await fixture(t)
  service.queue.enqueue('hold'); service.queue.acquire()
  const first = await start()
  Object.assign(configs[0], {runnable:false, reason:'task-field-conflict'})
  assert.equal((await start()).reason, 'task-field-conflict')
  service.queue.release()
  await start('b')
  assert.equal(service.recordOf(first.runId).state,'failed-beforeRun')
  assert.equal(children.length, 1)
})

test('R-ID 不同工作区可创建同名配置，不能借其他区的未清理记录占位', async t => {
  const { workspace, save, start, configs, children, until, service } = await fixture(t, { persisted:true })
  assert.equal((await save(workspace, configs[0])).ok, true)
  const {runId} = await start()
  children[0].close()
  await until(() => service.recordOf(runId).state === 'exited')
  const other = join(workspace, 'other'); await mkdir(other)
  assert.equal((await save(other, configs[0])).ok, true)
})

test('R-REC 已清理记录不能在备份校正后复活', async t => {
  const { service, start, children, until, path, dataDir } = await fixture(t)
  const first = await start()
  children[0].close()
  await until(() => service.recordOf(first.runId).state === 'exited')
  await service.store.persist()
  const backup = await readFile(path)
  await service.clear(first.runId)
  await writeFile(path,'broken'); await service.store.persist()
  await writeFile(path, backup)
  await service.recoverIfReadable()
  assert.equal((await readRuns(dataDir)).records.length, 0)
  const next = await start()
  assert.equal(next.ok,true)
  assert.deepEqual((await readRuns(dataDir)).records.map(r=>r.runId), [next.runId])
})

test('R-REC 首次运行库损坏修复后必须按冷启动恢复容器归属', async t => {
  const { service, start, workspace, dataDir } = await fixture(t, {broken:true})
  const entry = createRecord({runId:'external', configId:'a', workspace, now:new Date().toISOString()})
  await writeRuns(dataDir, [{...entry, state:'stop-unconfirmed-cleanup', queued:false, containerLogType:'docker-remote', cleared:true}])
  await service.recoverIfReadable()
  assert.equal(service.recordOf('external').state, 'stop-unconfirmed-live')
  assert.equal((await start()).ok, false)
})

test('R-REC 读取损坏的运行记录拒绝无效配置标识', () => {
  assert.equal(recordFromDisk({runId:'r', workspace:'w', configId:'bad/name', state:'exited'}).ok, false)
})

test('R-REC 热修复只恢复新发现的容器记录，不动本宿主当前实例', async t => {
  const {service, start, workspace, path, dataDir} = await fixture(t)
  const running = await start('b')
  const row = createRecord({workspace, configId:'a',runId:'external'})
  await writeFile(path, 'broken')
  await service.store.persist()
  await writeRuns(dataDir, [{...row,state:'stop-unconfirmed-cleanup',queued:false,containerLogType:'docker-remote',cleared:true}])
  assert.equal((await service.recoverIfReadable()).ok,true)
  assert.equal(service.recordOf('external').state,'stop-unconfirmed-live')
  assert.equal(service.recordOf(running.runId).state, 'running')
  assert.equal((await start()).code, 'run/conflict')
})

test('R-RUN 准备日志打开失败也应结束事务并将名额交给下一个任务', async t => {
  const { service, start, configs, children } = await fixture(t)
  configs[0].hooks = [{kind:'script',command:'prepare'}]
  service.processes.openPrepareWriter = async () => { throw new Error('writer failed') }
  const first = await start()
  await start('b')
  assert.equal(service.recordOf(first.runId).state,'failed-beforeRun')
  assert.equal(service.queue.isIdle(), true)
  assert.equal(children.length,1)
})

test('R-RUN 前置进程退出范围未确认，保留可重试的记录并阻止重入', {timeout:5000}, async t => {
  const { service, start, configs, children, spawned } = await fixture(t, {cleared:false})
  configs[0].hooks = [{kind:'script',command:'prepare'}]
  const running = start()
  const child = await spawned
  child.close()
  const first = await running
  assert.equal(service.recordOf(first.runId).state,'stop-unconfirmed-live')
  assert.equal((await start()).code, 'run/conflict')
  assert.equal(children.length,1)
})

test('R-REC 外部记录与本宿主配置撞键时拒写，修复前不导入第二条', async t => {
  const { service, dataDir, path, workspace } = await fixture(t)
  const row = service.store.create({ configId: 'a', workspace })
  await writeRuns(dataDir, [{ ...row, runId: 'different', state: 'running' }])
  const original = await readFile(path)
  assert.equal((await service.store.persist()).reason, 'config-duplicate')
  assert.equal((await service.recoverIfReadable()).ok, false)
  assert.equal(service.store.isCorrupted(), true)
  assert.deepEqual(service.list().map(r=>r.runId), [row.runId])
  assert.deepEqual(await readFile(path), original)
  await writeRuns(dataDir, [])
  assert.equal((await service.recoverIfReadable()).ok, true)
  assert.equal((await readRuns(dataDir)).records[0].runId, row.runId)
})

test('R-REC 热修复读盘期间的内存删除不能被过期快照覆盖', async t => {
  const { service, dataDir, workspace } = await fixture(t)
  const row = service.store.create({configId:'a',workspace})
  await writeRuns(dataDir, [row])
  const pending = service.store.reload()
  service.store.remove(row.runId)
  assert.equal((await pending).ok, true)
  assert.equal(service.recordOf(row.runId), null)
})

test('R-REC 重复运行编号隐藏未确认进程时保持原文件，拒绝运行', async t => {
  const {service, workspace, dataDir, path, start} = await fixture(t,{broken:true})
  const row = createRecord({runId:'conflict',workspace,configId:'b'})
  await writeRuns(dataDir,[{...row,state:'exited'}, {...row,configId:'a',state:'stop-unconfirmed-live'}])
  const bytes = await readFile(path)
  assert.equal((await service.recoverIfReadable()).ok,false)
  assert.equal((await start()).code, 'store/corrupted')
  assert.deepEqual(await readFile(path), bytes)
})

test('R-REC 本机退出回执属于运行实例，不随日志代次失效', async t => {
  const { service, dataDir, workspace } = await fixture(t)
  const row = service.store.create({configId:'a',workspace})
  await writeRuns(dataDir,[{ ...row, state:'stop-unconfirmed-live', queued:false, runSeq:3,
    startedAt:new Date().toISOString(), localExitConfirmed:true }])
  const [record] = (await readRuns(dataDir)).records
  assert.equal(record.localExitConfirmed,true)
  service.store.replace({...record, runSeq:4})
  await service.listReport()
  assert.equal(service.recordOf(row.runId).state,'failed-exit', '中断的进程已退出，不能伪造正常停止')
})

test('R-STOP 已失败的范围观察可显式重试，未完成的观察不重复订阅', async t => {
  let probes = 0
  const {start, children, service} = await fixture(t, {cleared: () => {
    if (++probes === 1) throw new Error('暂时无法核实')
    return true
  }})
  const { runId } = await start()
  children[0].close()
  await new Promise(resolve => setImmediate(resolve))
  service.store.update(runId, {state:'stop-unconfirmed-live'})
  await service.stop({runId,force:true})
  await t.waitFor(() => assert.equal(probes, 2),{timeout:500})
  await t.waitFor(() => assert.equal(service.recordOf(runId).state, 'exited'))
})
