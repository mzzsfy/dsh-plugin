import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { readRuns, runsPathOf, writeRuns } from '../src/lib/runs-store.mjs'

async function setup(t, { waitForExit = async () => true, broken = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-reuse-'))
  const configs = ['docs', 'api', 'web'].map(configId => ({
    configId, label: `开发 ${configId}`, command: 'npm', args: ['run', 'dev'],
    options: { cwd: `packages/${configId}`, env: { TOKEN: 'hidden-secret' } },
    group: 'apps', hidden: configId === 'api',
  }))
  const children = []
  const spawnProcess = () => {
    const done = Promise.withResolvers()
    const child = {
      stdout: new PassThrough(), stderr: new PassThrough(), done: done.promise, waitForExit,
      terminate: t.mock.fn(),
      close(exitCode = 0) { done.resolve({ exitCode }); this.stdout.end(); this.stderr.end() },
    }
    children.push(child)
    return child
  }
  if (broken) await writeFile(runsPathOf(workspace), 'broken')
  const service = createService({ dataDir: workspace, spawnProcess,
    loadWorkspace: async () => ({ ok: true, revision: 7, configs }), timings: { onceStopConfirmMs: 50 } })
  await service.init()
  t.after(async () => {
    for (const child of children) child.close()
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  const [run, config] = createActionTools({
    call: (action, args, context) => service.runAction(action, args, { workspace, workspaceScoped: true, ...context }),
  })
  return { service, workspace, configs, children, run, config }
}

test('R-REUSE 两工具都按多个关键词先匹配再分页，目录可区分同命令，隐藏配置也可复用', async t => {
  const { run, config, configs } = await setup(t)
  configs[1].hooks = [{ kind: 'script', command: 'prepare-api' }]
  for (const tool of [run, config]) {
    const page = await tool.execute({ action: 'scan', query: 'q=NPM+run+dev+PACKAGES%5Capi&group=apps&limit=1' }, {})
    assert.equal(page.ok, true, JSON.stringify(page))
    assert.deepEqual([page.part, page.revision, page.total, page.nextOffset], ['configs', 7, 1, null])
    const [row] = page.items
    assert.deepEqual([row.configId, row.cwd, row.hidden, row.nextAction], ['api', 'packages/api', true, 'start'])
    assert.equal(JSON.stringify(page).includes('hidden-secret'), false)
    const byHook = await tool.execute({ action: 'scan', query: 'part=configs&q=开发+prepare-api' }, {})
    assert.deepEqual(byHook.items.map(item => item.configId), ['api'])
    const secret = await tool.execute({ action: 'scan', query: 'part=configs&q=hidden-secret' }, {})
    assert.equal(secret.total, 0)
    assert.match(secret.hint, /去掉.*筛选/)
    const next = await tool.execute({ action: 'scan', query: 'q=npm&limit=1&offset=1' }, {})
    assert.deepEqual([next.total, next.nextOffset, next.items[0].configId], [3, 2, 'api'])
    assert.match(next.hint, /offset=2/)
  }
})

test('R-REUSE 现有记录优先跟进，未确认先恢复，配置不可用不建议重复创建', async t => {
  const { service, configs, run, workspace } = await setup(t)
  const row = service.store.create({ workspace, configId: 'api' })
  configs[2].command = ''
  const scan = () => run.execute({ action: 'scan', query: 'part=configs' }, {})
  const initial = await scan()
  assert.deepEqual(initial.items.map(item => item.nextAction), ['start', 'log', null])
  assert.equal(initial.items[1].runId, row.runId)
  assert.equal(initial.items[2].reason, 'command-missing')
  for (const state of ['stop-unconfirmed-live', 'stop-unconfirmed-cleanup']) {
    service.store.update(row.runId, { state })
    const item = (await scan()).items[1]
    assert.deepEqual([item.state, item.runId, item.nextAction], [state, row.runId, 'run.recover'])
  }
})

test('R-REUSE 空白或不适用的 q 查询不回退为全量查询', async () => {
  for (const tool of createActionTools({ call: () => assert.fail('不应访问工作区') })) {
    for (const query of ['q=+++', 'part=summary&q=web', 'part=suggestions&q=web', 'q=one&q=two']) {
      const result = await tool.execute({ action: 'scan', query }, {})
      assert.equal(result.parameter, 'q')
      assert.equal(result.ok, false)
      if (!query.includes('q=one')) assert.match(result.code, /^(run|config)\/invalid$/)
    }
  }
})

test('R-RECOVER 丢了运行编号按配置精确找回原实例；已有观察不重订阅，不终止，不拉起第二份', async t => {
  const waitForExit = t.mock.fn(async () => true)
  const { run, configs, children, workspace } = await setup(t, { waitForExit })
  configs[1].options.cwd = null
  const started = await run.execute({ action: 'start', id: 'api' }, {})
  assert.equal(started.ok, true, JSON.stringify(started))
  const reply = await run.execute({ action: 'run.recover', query: 'configId=api' }, {})
  assert.deepEqual([reply.ok, reply.outcome, reply.runId, reply.state, reply.configId, reply.runSeq],
    [true, 'tracked', started.runId, 'running', 'api', started.runSeq])
  assert.equal(children.length, 1)
  assert.equal(waitForExit.mock.callCount(), 1)
  assert.equal(children[0].terminate.mock.callCount(), 0)
  assert.equal((await run.execute({ action: 'run.recover', query: 'configId=ap' }, {})).code, 'run/not-found')
  const other = await run.execute({ action: 'run.recover', id: started.runId }, { workspace: join(workspace, 'other') })
  assert.equal(other.reason, 'workspace-mismatch')
  assert.equal((await run.execute({ action: 'run.recover', id: started.runId }, { workspace: null })).code, 'workspace/unavailable')
})

test('R-RECOVER 失败的宿主观察可在不重发停止信号的情况下恢复，退出与尾日志仍归原编号', async t => {
  let observations = 0
  const { run, service, workspace, configs, children } = await setup(t, { waitForExit: async () => ++observations > 1 })
  configs[1].options.cwd = null
  const { runId } = await run.execute({ action: 'start', id: 'api' }, {})
  children[0].stdout.write('last line\n')
  children[0].close(12)
  await new Promise(resolve => setImmediate(resolve))
  service.store.update(runId, { state: 'stop-unconfirmed-live' })
  const recover = () => run.execute({ action: 'run.recover', id: runId }, {})
  const replies = await Promise.all([recover(), recover()])
  for (const reply of replies) {
    assert.deepEqual([reply.ok, reply.runId, reply.state, reply.outcome, reply.exitCode], [true, runId, 'failed-exit', 'settled', 12])
  }
  assert.equal(observations, 2)
  assert.equal(children[0].terminate.mock.callCount(), 0)
  assert.equal((await readRuns(workspace)).records[0].state, 'failed-exit')
  assert.deepEqual((await run.execute({ action: 'log', id: runId }, {})).lines, ['last line'])
  assert.equal((await recover()).outcome, 'settled')
  const next = await run.execute({ action: 'start', id: 'api' }, {})
  assert.notEqual(next.runId, runId)
  assert.equal((await recover()).code, 'run/not-found')
  assert.equal(children[1].terminate.mock.callCount(), 0)
})

test('R-RECOVER 宿主失去原控制身份时不冒充已停止；恢复仅探测本条，退出证据不能跨实例', async t => {
  const { run, service, workspace, children } = await setup(t)
  const make = configId => {
    const row = service.store.create({ configId, workspace })
    return service.store.update(row.runId, { startedAt: new Date().toISOString(), state: 'stop-unconfirmed-live', queued: false, interruptedFrom: 'running' })
  }
  const record = make('api')
  const other = make('web')
  service.store.update(other.runId, { localExitConfirmed: true })
  const recover = () => run.execute({ action: 'run.recover', id: record.runId }, {})
  const unknown = await recover()
  assert.deepEqual([unknown.outcome, unknown.state, unknown.interruptedFrom], ['unconfirmed', 'stop-unconfirmed-live', 'running'])
  assert.match(unknown.hint, /核实/)
  assert.equal(service.recordOf(other.runId).state, 'stop-unconfirmed-live')
  assert.equal(children.length, 0)
  service.store.update(record.runId, { localExitConfirmed: true })
  const confirmed = await recover()
  assert.equal(confirmed.outcome, 'settled')
  assert.equal(confirmed.state, 'failed-exit')
  assert.equal(service.recordOf(other.runId).state, 'stop-unconfirmed-live')
  assert.equal(children.length, 0)
})

test('R-RECOVER 后补的本地记录按编号恢复直接收口并落盘', async t => {
  const { run, workspace } = await setup(t)
  await writeRuns(workspace, [{
    runId: 'local-on-disk', configId: 'api', workspace, targetType: 'local',
    state: 'running', runSeq: 2, startedAt: new Date(0).toISOString(),
  }])
  const recovered = await run.execute({ action: 'run.recover', id: 'local-on-disk' }, {})
  assert.deepEqual([recovered.ok, recovered.outcome, recovered.state, recovered.exitCode],
    [true, 'settled', 'stopped', -1])
  const disk = (await readRuns(workspace)).records[0]
  assert.deepEqual([disk.state, disk.exitCode, disk.failureMark], ['stopped', -1, null])
})

test('R-RECOVER 运行库损坏不改原文；外部修好后找回中断前记录，不按旧状态补跑', async t => {
  const { run, workspace, children } = await setup(t, { broken: true })
  const recover = () => run.execute({ action: 'run.recover', query: 'configId=api' }, {})
  assert.equal((await recover()).code, 'store/corrupted')
  assert.equal(await readFile(runsPathOf(workspace), 'utf8'), 'broken')
  await writeRuns(workspace, [{ runId: 'old', configId: 'api', workspace, state: 'running', runSeq: 3 }])
  const restored = await recover()
  assert.deepEqual([restored.runId, restored.runSeq, restored.interruptedFrom, restored.outcome], ['old', 3, 'running', 'unconfirmed'])
  assert.equal(children.length, 0)
})

test('R-RECOVER 损坏修复期间，其他工作区的请求不能触发原工作区回灌或改写', async t => {
  const { run, workspace, service } = await setup(t, { broken: true })
  await writeRuns(workspace, [{ runId: 'elsewhere', configId: 'api', workspace: join(workspace, 'other'), state: 'running' }])
  const before = await readFile(runsPathOf(workspace), 'utf8')
  const result = await run.execute({ action: 'run.recover', id: 'elsewhere' }, {})
  assert.equal(result.reason, 'workspace-mismatch')
  assert.equal(service.recordOf('elsewhere'), null)
  assert.equal(await readFile(runsPathOf(workspace), 'utf8'), before)
})

test('R-RECOVER 重订阅仍失败时不把卡住的 running 当作已恢复跟踪，下一次仍可收尾', async t => {
  let observations = 0
  const { run, configs, children } = await setup(t, { waitForExit: async () => ++observations > 2 })
  configs[1].options.cwd = null
  const { runId } = await run.execute({ action: 'start', id: 'api' }, {})
  children[0].close()
  await new Promise(resolve => setImmediate(resolve))
  const recover = () => run.execute({ action: 'run.recover', id: runId }, {})
  assert.equal((await recover()).outcome, 'unconfirmed')
  assert.equal((await recover()).state, 'exited')
  assert.equal(observations, 3)
  assert.equal(children[0].terminate.mock.callCount(), 0)
})

test('R-RECOVER 原宿主迟到的本机退出凭据只认同区同配置、同一启动，不接受换代回执', async t => {
  const { run, workspace, service } = await setup(t)
  const record = { runId: 'late', workspace, configId: 'api', state: 'stop-unconfirmed-live',
    startedAt: new Date(0).toISOString(), interruptedFrom: 'running' }
  service.store.replace(record)
  const recover = () => run.execute({ action: 'run.recover', id: record.runId }, {})
  await writeRuns(workspace, [{ ...record, startedAt: new Date(1).toISOString(), localExitConfirmed: true }])
  assert.equal((await recover()).outcome, 'unconfirmed')
  await writeRuns(workspace, [{ ...record, localExitConfirmed: true }])
  assert.equal((await recover()).outcome, 'settled')
  assert.equal((await readRuns(workspace)).records[0].state, 'failed-exit')
})

test('R-RECOVER 临时命令失联，找回后只重试已失败的观察，不重复终止或创建持久记录', async t => {
  let observations = 0
  const { run, service, children } = await setup(t, { waitForExit: async () => ++observations > 1 })
  const pending = run.execute({ action: 'exec', data: { command: 'node', timeoutMs: 20 } }, {})
  await t.waitFor(() => assert.equal(children.length, 1))
  children[0].close()
  const result = await pending
  assert.equal(result.reason, 'stop-unconfirmed')
  const recovery = await run.execute({ action: 'run.recover', id: result.runId }, {})
  assert.deepEqual([recovery.ephemeral, recovery.outcome, recovery.state], [true, 'settled', 'failed-exit'])
  assert.equal(children[0].terminate.mock.callCount(), 1)
  assert.equal(observations, 2)
  assert.deepEqual(service.store.all(), [])
  const page = await run.execute({ action: 'scan', query: 'q=node' }, {})
  assert.equal(page.items[0].nextAction, 'log')
})

test('R-RECOVER 恢复只接受一个明确目标，不接收确认、强停或任意数据', async () => {
  const [run] = createActionTools({ call: () => assert.fail('无合法目标不得执行') })
  for (const args of [{}, { id: ' ' }, { id: 'a', query: 'configId=b' }, { query: 'configId=' },
    { id: 'a', query: 'force=true' }, { id: 'a', query: 'confirm=true' }, { id: 'a', data: {} }]) {
    const reply = await run.execute({ action: 'run.recover', ...args }, {})
    assert.equal(reply.ok, false)
    assert.match(reply.message, /configId|target=run\.recover/)
  }
})

test('R-RECOVER 命令已退出但状态卡在运行中，恢复等待本轮正常退出回调，保留退出码', async t => {
  let observations = 0
  const { run, configs, children, service } = await setup(t, { waitForExit: async () => ++observations > 1 })
  configs[1].options.cwd = null
  const { runId } = await run.execute({ action: 'start', id: 'api' }, {})
  children[0].close(4)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.recordOf(runId).state, 'running')
  const result = await run.execute({ action: 'run.recover', id: runId }, {})
  assert.deepEqual([result.state, result.outcome, result.exitCode], ['failed-exit', 'settled', 4])
  assert.equal(children[0].terminate.mock.callCount(), 0)
})

test('R-RECOVER 仅磁盘存在时按工作区取回原记录，不导入相邻任务，不复活主动清理的记录', async t => {
  const { run, workspace, service, children } = await setup(t)
  const record = { workspace, configId: 'api', runId: 'stored', runSeq: 7, state: 'exited', exitCode: 0 }
  const other = { ...record, workspace: join(workspace, 'other'), runId: 'other', state: 'running' }
  const restoreBackup = () => writeRuns(workspace, [record, other])
  await restoreBackup()
  const recovered = await run.execute({ action: 'run.recover', query: 'configId=api' }, {})
  assert.deepEqual([recovered.runId, recovered.outcome, recovered.runSeq], ['stored', 'settled', 7])
  assert.equal(service.recordOf('other'), null)
  assert.equal((await run.execute({ action: 'run.recover', id: 'other' }, {})).reason, 'workspace-mismatch')
  assert.equal((await run.execute({ action: 'run.clear', id: 'stored', query: 'confirm=true' }, {})).ok, true)
  await restoreBackup()
  assert.equal((await run.execute({ action: 'run.recover', id: 'stored' }, {})).code, 'run/not-found')
  assert.equal(service.recordOf('stored'), null)
  assert.equal(children.length, 0)
})

test('R-RECOVER 从备份找回原运行态时不冒认控制权，也不把放弃管理当成确认退出', async t => {
  const { run, workspace, service } = await setup(t)
  await writeRuns(workspace, [{ workspace, configId: 'api', runId: 'lost', state: 'running' }])
  const request = { action: 'run.recover', id: 'lost' }
  const restored = await run.execute(request, {})
  assert.deepEqual([restored.state, restored.outcome, restored.interruptedFrom], ['stop-unconfirmed-live', 'unconfirmed', 'running'])
  assert.equal((await service.abandon('lost')).ok, true)
  const abandoned = await run.execute(request, {})
  assert.equal(abandoned.outcome, 'unconfirmed')
  assert.match(abandoned.hint, /放弃/)
  const [row] = (await run.execute({ action: 'scan', query: 'q=api' }, {})).items
  assert.equal(row.nextAction, null)
  assert.equal(row.reason, 'exit-unconfirmed')
})

test('R-REUSE 首屏先检索，默认帮助把复用、恢复、启动与新建分开，首个示例可直接查到配置', async t => {
  const { run, config } = await setup(t)
  for (const tool of [run, config]) {
    const help = await tool.execute({ action: 'help' }, {})
    const [lookup] = help.modes
    assert.deepEqual(lookup.steps.map(step => step.args.action), ['scan'])
    assert.match(tool.parameters.properties.query.description, /q=/)
    assert.match(tool.description, /优先复用.*scan.*run\.recover/)
    assert.ok(tool.description.indexOf('scan') < tool.description.indexOf('config.save'))
    const page = await tool.execute(lookup.steps[0].args, {})
    assert.equal(page.part, 'configs')
    assert.ok(page.items.some(row => row.configId === 'web'))
    const steps = help.modes.map(mode => mode.steps.map(step => step.args.action))
    const first = action => steps.findIndex(group => group.includes(action))
    assert.deepEqual(steps[first('log')], ['log'])
    assert.ok(first('run.recover') > 0 && first('run.recover') < first('start'))
    assert.ok(first('start') < first('config.save'))
    const text = tool.output.render({ action: 'help' }, help)[0].text
    assert.match(text, /nextAction/)
    assert.match(text, /去掉.*筛选/)
    const args = { action: 'help', query: 'target=scan' }
    const detail = tool.output.render(args, await tool.execute(args, {}))[0].text
    assert.match(detail, /q=.*cwd|cwd.*q=/s)
    assert.match(detail, /run\.recover/)
  }
  const args = { action: 'help', query: 'target=run.recover' }
  const text = run.output.render(args, await run.execute(args, {}))[0].text
  assert.match(text, /id（可选）.*二选一/)
  assert.match(text, /tracked.*settled.*unconfirmed/)
  assert.doesNotMatch(text, /"action":"(?:start|run.abandon|stop)"/)
})

test('R-REUSE 启动冲突与保存重名的实际工具输出指向原实例或复查，不提示换名绕过', async () => {
  for (const [args, response, expected] of [
    [{ action: 'start', id: 'app' }, { code: 'run/conflict', runId: 'r1', state: 'running' }, /log.*r1/],
    [{ action: 'start', id: 'app' }, { code: 'run/conflict', runId: 'r2', state: 'stop-unconfirmed-live' }, /run\.recover.*r2/],
    [{ action: 'config.save', data: { label: 'app', command: 'node' } }, { code: 'config/invalid', reason: 'label-taken' }, /scan.*part=configs/],
    [{ action: 'log', id: 'old' }, { code: 'run/not-found' }, /run\.recover.*configId/],
  ]) {
    const tools = createActionTools({ call: async () => ({ ok: false, ...response }) })
    const tool = args.action === 'config.save' ? tools[1] : tools[0]
    const result = await tool.execute(args, {})
    assert.deepEqual(result, { ok: false, ...response })
    const text = tool.output.render(args, result)[0].text
    assert.match(text, expected)
    assert.deepEqual(JSON.parse(text.slice(text.indexOf('{'))), result)
  }
})
