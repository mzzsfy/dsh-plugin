// 两个工具的宿主 execute 接真实服务；所用目录和子进程均为独立夹具。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createActionTools } from '../src/tool.mjs'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const LONG_RUN = 'process.stdout.write("hi\\n");setInterval(()=>{},1000)'
const nodeCmd = (code) => ({ command: process.execPath, args: ['-e', code] })
const TERMINAL_LIKE = ['queued', 'building', 'starting', 'restarting', 'stopping', 'running']

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

const waitFor = async (fn, timeoutMs = 8000, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

const isOk = value => value?.ok === true && !Object.hasOwn(value, 'code')

let labelSeq = 0
const uniqueLabel = (base) => `${base}-${(labelSeq += 1)}`

// 起一段夹具:两个工作区 + 临时数据目录 + 真实 service + 真实工具定义
async function makeFixture({ dataDir = null, workspaceReason = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agent-fix-'))
  const workspace = join(dir, 'ws')
  const otherWorkspace = join(dir, 'ws2')
  const data = dataDir ?? join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(otherWorkspace, '.vscode'), { recursive: true })
  await mkdir(data, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir: data })
  const store = createWorkspaceStore({ dataDir: data, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir: data,
    spawnProcess: (spec) => fake.spawn(spec),
    inspectEnvironment: async () => ({ stdout: '' }),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 400, forceMs: 3000 }),
  })
  const initResult = await service.init().catch((error) => ({ ok: false, reason: String(error?.message ?? error) }))
  const host = { workspace, workspaceReason }
  const [run, config] = createActionTools({
    call: async (action, args) =>
      service.runAction(action, args, {
        workspaceScoped: true,
        workspace: host.workspace,
        workspaceReason: host.workspaceReason,
      }),
  })
  // 真实 execute 路径:宿主先按 parameters 跑一遍 schema 校验,再把 args 交给 execute
  const invoke = args => (args.action.startsWith('config.') ? config : run).execute(args, {})
  const teardown = async () => {
    await service.shutdown()
    await delay(120)
    await safeRm(dir)
  }
  return { dir, workspace, otherWorkspace, dataDir: data, service, store, settingsStore, fake, run, config, inv: invoke, host, initResult, teardown }
}

const settleOf = (service, runId) => async () => {
  const state = service.recordOf(runId)?.state
  return state !== undefined && !TERMINAL_LIKE.includes(state) ? state : null
}

test('缺陷1:两个工具分别列出封闭动作、参数和示例，工具外管理动作被拒', async () => {
  const fx = await makeFixture()
  try {
    for (const [tool, expected] of [
      [fx.run, ['help', 'scan', 'list', 'run.recover', 'run.inspect', 'wait', 'start', 'log', 'log.search', 'stop', 'restart', 'exec', 'sdks', 'environments', 'run.clear', 'run.abandon']],
      [fx.config, ['help', 'scan', 'sdks', 'environments', 'config.get', 'config.check', 'config.save', 'config.delete', 'config.duplicate', 'config.plan', 'config.reinit']],
    ]) {
      const help = await tool.execute({ action: 'help' })
      assert.deepEqual(help.actions.map(item => item.action), expected)
      assert.deepEqual(tool.parameters.properties.action.enum, expected)
      for (const row of help.actions) {
        assert.match(row.description, /\S/)
        assert.equal(row.parameters.action.required, true)
        assert.ok(Array.isArray(row.parameters.query.fields))
        assert.ok(Array.isArray(row.errors))
        assert.ok(row.examples.length)
      }
      for (const action of ['target.list', 'target.save', 'target.delete', 'sdk.save', 'sdk.delete', 'settings.get', 'settings.save']) {
        await assert.rejects(() => tool.execute({ action }), ToolArgsError)
      }
    }
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 2:跨工作区守卫 ----

test('缺陷2:跨工作区 configId 的 start 返回 config/not-found,不新建记录', async () => {
  const fx = await makeFixture()
  try {
    // 同名不同区:ws2 里也有一个 svc-a,ws 里没有 svc-a。当前会话在 ws 时拿 svc-a 启动
    // 必须看不到 ws2 里那个,返回 config/not-found,不向调用方透露别的工作区里有没有这个 ID(§12 L755)
    const other = await fx.service.saveConfig({ workspace: fx.otherWorkspace, configuration: { configId: 'svc-a', label: uniqueLabel('同名'), ...nodeCmd('1') } })
    assert.equal(other.ok, true, JSON.stringify(other))
    const before = (await fx.inv({ action: 'list' })).runs.length
    const started = await fx.inv({ action: 'start', id: 'svc-a' })
    assert.ok(!isOk(started), JSON.stringify(started))
    assert.equal(started.code, 'config/not-found', JSON.stringify(started))
    const after = (await fx.inv({ action: 'list' })).runs.length
    assert.equal(after, before, '被拒绝的请求不产生记录')
    assert.equal(fx.service.store.byConfigId('svc-a'), null, '不得为别的工作区的配置建记录')
  } finally {
    await fx.teardown()
  }
})

test('缺陷2:跨工作区 configId 的 config.delete / config.duplicate 同样 config/not-found', async () => {
  const fx = await makeFixture()
  try {
    const other = await fx.service.saveConfig({ workspace: fx.otherWorkspace, configuration: { configId: 'only-ws2', label: uniqueLabel('别区'), ...nodeCmd('1') } })
    assert.equal(other.ok, true, JSON.stringify(other))
    for (const [action, args] of [
      ['config.delete', { id: 'only-ws2' }],
      ['config.duplicate', { id: 'only-ws2' }],
    ]) {
      const value = await fx.inv({ action, ...args })
      assert.equal(value.code, 'config/not-found', `${action}: ${JSON.stringify(value)}`)
    }
  } finally {
    await fx.teardown()
  }
})

test('缺陷2:不属于当前工作区的 runId 调 restart 返回 workspace/unavailable(workspace-mismatch)', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'xws-svc', label: uniqueLabel('跨区'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'xws-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    const recordWorkspace = fx.service.recordOf(runId).workspace
    fx.host.workspace = fx.otherWorkspace
    const restarted = await fx.inv({ action: 'restart', id: runId })
    fx.host.workspace = fx.workspace
    assert.equal(restarted.code, 'workspace/unavailable', JSON.stringify(restarted))
    assert.equal(restarted.reason, 'workspace-mismatch', JSON.stringify(restarted))
    // 记录没被搬到 ws2,状态也没动
    const record = fx.service.recordOf(runId)
    assert.equal(record.workspace, recordWorkspace, '记录工作区不得被改动')
    assert.equal(record.state, 'running', `记录状态不得被改动: ${record.state}`)
    assert.equal(record.restartTransaction, null)
    await fx.inv({ action: 'stop', id: runId })
  } finally {
    await fx.teardown()
  }
})

test('缺陷2:别的工作区同名配置的记录不挡本工作区 start,两条记录不判 config-duplicate', async () => {
  const fx = await makeFixture()
  try {
    // ws 与 ws2 各有一条同 configId 的配置(两份账本互不经见),ws 先跑过一条记录
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'same-id', label: uniqueLabel('同区'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const other = await fx.service.saveConfig({ workspace: fx.otherWorkspace, configuration: { configId: 'same-id', label: uniqueLabel('别区'), ...nodeCmd(LONG_RUN) } })
    assert.equal(other.ok, true, JSON.stringify(other))
    const started = await fx.inv({ action: 'start', id: 'same-id' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    // 切到 ws2 再 start 同 configId:configId 只在一个工作区里唯一(r24 L665),别区记录不参与本区准入
    fx.host.workspace = fx.otherWorkspace
    const second = await fx.inv({ action: 'start', id: 'same-id' })
    fx.host.workspace = fx.workspace
    assert.ok(isOk(second), JSON.stringify(second))
    assert.notEqual(second.runId, runId, '两个工作区各有自己的记录')
    const listed = await fx.inv({ action: 'list' })
    assert.ok(isOk(listed), `store 不得损坏: ${JSON.stringify(listed)}`)
    const runs = listed.runs.filter((item) => item.configId === 'same-id')
    assert.deepEqual(runs.map(row => row.runId), [runId])
    assert.equal(runs[0].workspace, fx.workspace)
    assert.equal((await fx.inv({ action: 'stop', id: second.runId })).reason, 'workspace-mismatch')
    await fx.inv({ action: 'stop', id: runId })
    fx.host.workspace = fx.otherWorkspace
    assert.deepEqual((await fx.inv({ action: 'list' })).runs.map(row => row.runId), [second.runId])
    await fx.inv({ action: 'stop', id: second.runId })
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 3:workspace/unavailable 必须带 reason ----

test('缺陷3:无工作区时工作区动作的 workspace/unavailable 带 reason=no-workspace', async () => {
  const fx = await makeFixture({ workspace: null, workspaceReason: 'no-workspace' })
  try {
    fx.host.workspace = null
    fx.host.workspaceReason = 'no-workspace'
    const cases = [
      ['scan', {}],
      ['start', { id: 'x' }],
      ['restart', { id: 'r-x' }],
      ['config.save', { data: { label: 'x', command: 'x' } }],
      ['config.delete', { id: 'x' }],
      ['config.duplicate', { id: 'x' }],
    ]
    for (const [action, args] of cases) {
      const value = await fx.inv({ action, ...args })
      assert.equal(value.code, 'workspace/unavailable', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.reason, 'no-workspace', `${action}: reason 必须取封闭四值之一`)
    }
  } finally {
    await fx.teardown()
  }
})

test('缺陷3:目录不可访问时 workspace/unavailable 带 reason=directory-unreadable', async () => {
  const fx = await makeFixture({ workspace: null, workspaceReason: 'directory-unreadable' })
  try {
    fx.host.workspace = null
    fx.host.workspaceReason = 'directory-unreadable'
    const scan = await fx.inv({ action: 'scan' })
    assert.equal(scan.code, 'workspace/unavailable', JSON.stringify(scan))
    assert.equal(scan.reason, 'directory-unreadable')
    const start = await fx.inv({ action: 'start', id: 'x' })
    assert.equal(start.code, 'workspace/unavailable', JSON.stringify(start))
    assert.equal(start.reason, 'directory-unreadable')
  } finally {
    await fx.teardown()
  }
})

test('缺陷3:装配方没给 workspaceReason 时退回 no-workspace,不出现 undefined', async () => {
  const fx = await makeFixture()
  try {
    fx.host.workspace = null
    fx.host.workspaceReason = null
    const value = await fx.inv({ action: 'scan' })
    assert.equal(value.code, 'workspace/unavailable', JSON.stringify(value))
    assert.equal(value.reason, 'no-workspace', JSON.stringify(value))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 4:无工作区时 restart 的错误码优先级 ----

test('缺陷4:无工作区时 restart 与同级工作区动作一致,报 workspace/unavailable 而不是 run/not-found', async () => {
  const fx = await makeFixture()
  try {
    fx.host.workspace = null
    fx.host.workspaceReason = 'no-workspace'
    for (const [action, args] of [
      ['restart', { id: 'no-such-run' }],
      ['scan', {}],
      ['start', { id: 'x' }],
      ['list', {}],
    ]) {
      const value = await fx.inv({ action, ...args })
      assert.equal(value.code, 'workspace/unavailable', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.reason, 'no-workspace', action)
    }
    for (const action of ['help', 'sdks', 'environments']) assert.ok(isOk(await fx.inv({ action })))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 5:start 返回的 state 只能是受理那一刻的 queued/building/starting ----

test('缺陷5:秒退配置 start 返回 state ∈ {queued,building,starting},不是终态', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'quick-exit', label: uniqueLabel('秒退'), ...nodeCmd('process.exit(0)') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'quick-exit' })
    assert.ok(isOk(started), JSON.stringify(started))
    assert.ok(['queued', 'building', 'starting'].includes(started.state), `受理返回的 state=${started.state}`)
    assert.equal(started.queued !== undefined, true, 'queued 字段不得省略')
    assert.ok(Number.isInteger(started.runSeq) && started.runSeq >= 1)
    // 返回值与「受理那一刻」的记录一致:之后记录可以继续推进到终态,不回头改这次响应
    const runId = started.runId
    assert.ok(await waitFor(settleOf(fx.service, runId)), '进程应在超时内落终态')
    const listed = (await fx.inv({ action: 'list' })).runs.find((item) => item.runId === runId)
    assert.ok(listed !== undefined, '记录仍在')
    assert.ok(['exited', 'stopped', 'failed-exit', 'failed-beforeRun', 'failed-build', 'failed-spawn'].includes(listed.state), listed.state)
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 6:stop 对调用前确为 running 的记录返回 outcome=stopped ----

test('缺陷6:running 记录优雅停止返回 outcome=stopped、reason=null，终态一致', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'stop-svc', label: uniqueLabel('停止服务'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'stop-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'stop-svc')
    assert.ok(await waitFor(async () => (await readFile(logFile, 'utf8').catch(() => '')).length > 0), '日志应有输出')
    const before = fx.service.recordOf(runId)?.state
    assert.equal(before, 'running', '调用前记录必须确为 running')
    const value = await fx.inv({ action: 'stop', id: runId })
    assert.ok(isOk(value), JSON.stringify(value))
    assert.equal(value.outcome, 'stopped', `§12 L810: ${JSON.stringify(value)}`)
    assert.equal(value.reason, null, JSON.stringify(value))
    assert.equal(value.state, 'stopped', JSON.stringify(value))
    assert.equal(fx.service.recordOf(runId).failureMark, null)
    assert.equal(value.runId, runId)
  } finally {
    await fx.teardown()
  }
})

test('缺陷6:force 强制停止 running 记录返回停止结果，保留终止退出码', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'force-svc', label: uniqueLabel('强停'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'force-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    // 主命令真的产出输出之后再发停止,否则进程可能还在起跑阶段就被强停
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'force-svc')
    assert.ok(await waitFor(async () => (await readFile(logFile, 'utf8').catch(() => '')).length > 0), '日志应有输出')
    const before = fx.service.recordOf(runId)?.state
    assert.equal(before, 'running', '调用前记录必须确为 running')
    const value = await fx.inv({ action: 'stop', id: runId, query: 'force=true' })
    assert.ok(isOk(value), JSON.stringify(value))
    assert.equal(value.outcome, 'stopped', JSON.stringify(value))
    assert.equal(value.reason, null, JSON.stringify(value))
    assert.equal(value.state, 'stopped', JSON.stringify(value))
    const row = fx.service.recordOf(runId)
    assert.ok(Number.isInteger(row.exitCode) && row.exitCode !== 0)
    assert.equal(row.failureMark, null)
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 7:config/invalid 业务层必须带 parameter ----

test('缺陷7:业务层 config/invalid 带 parameter(empty label → label)', async () => {
  const fx = await makeFixture()
  try {
    const value = await fx.inv({ action: 'config.save', data: { configId: 'bad', label: '', command: process.execPath } })
    assert.ok(!isOk(value), JSON.stringify(value))
    assert.equal(value.code, 'config/invalid', JSON.stringify(value))
    assert.equal(value.reason, 'empty', JSON.stringify(value))
    assert.equal(value.parameter, 'label', JSON.stringify(value))
    assert.equal('revision' in value, false, '没有 revision 时不得带这个键')
  } finally {
    await fx.teardown()
  }
})

test('缺陷7:业务层 config/invalid 的其余字段也带 parameter(command / hooks)', async () => {
  const fx = await makeFixture()
  try {
    const missingCommand = await fx.inv({ action: 'config.save', data: { configId: 'bad2', label: uniqueLabel('缺命令') } })
    assert.equal(missingCommand.code, 'config/invalid', JSON.stringify(missingCommand))
    assert.equal(missingCommand.reason, 'not-string', JSON.stringify(missingCommand))
    assert.equal(missingCommand.parameter, 'command', JSON.stringify(missingCommand))
    const badBuild = await fx.inv({
      action: 'config.save',
      data: { configId: 'bad3', label: uniqueLabel('坏构建'), ...nodeCmd('1'), hooks: [{ kind: 'build', command: '' }] },
    })
    assert.equal(badBuild.code, 'config/invalid', JSON.stringify(badBuild))
    assert.equal(badBuild.reason, 'empty', JSON.stringify(badBuild))
    assert.equal(badBuild.field, 'hooks[0].command')
    assert.equal(badBuild.parameter, 'hooks', JSON.stringify(badBuild))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 8:tasks.json 损坏时 config.save 的 code 不得丢 ----

test('缺陷8:tasks.json 语法错误时 config.save 返回 config/corrupted + 文件路径', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', data: { configId: 'c1', label: uniqueLabel('C1'), ...nodeCmd('1') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    await writeFile(join(fx.workspace, '.vscode', 'tasks.json'), '{ broken')
    const value = await fx.inv({ action: 'config.save', data: { configId: 'c2', label: uniqueLabel('C2'), ...nodeCmd('1') } })
    assert.ok(!isOk(value), JSON.stringify(value))
    assert.equal(value.code, 'config/corrupted', JSON.stringify(value))
    assert.equal(value.reason, 'syntax-error', JSON.stringify(value))
    assert.equal(typeof value.detail, 'string', '文件级损坏带发生问题的位置')
    // 同一现场 start 也按 config/corrupted 拒绝,不建记录
    const started = await fx.inv({ action: 'start', id: 'c1' })
    assert.equal(started.code, 'config/corrupted', JSON.stringify(started))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 9:runs.json 损坏时 stop / run.clear / run.abandon 报 store/corrupted ----

test('缺陷9:runs.json 损坏时 stop/run.clear/run.abandon 返回 store/corrupted(store=runs)', async () => {
  const seed = await makeFixture()
  let broken = null
  try {
    const saved = await seed.inv({ action: 'config.save', data: { configId: 'seed-cfg', label: uniqueLabel('种子'), ...nodeCmd('process.exit(0)') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await seed.inv({ action: 'start', id: 'seed-cfg' })
    assert.ok(isOk(started), JSON.stringify(started))
    assert.ok(await waitFor(settleOf(seed.service, started.runId)), '种子记录应落终态')
    const dataDir = seed.dataDir
    const seedRunId = started.runId
    await seed.service.shutdown()
    await delay(200)
    const text = await readFile(join(dataDir, 'runs.json'), 'utf8')
    assert.ok(text.includes(seedRunId), '磁盘上应有种子记录')
    await writeFile(join(dataDir, 'runs.json'), '{ not json', 'utf8')
    broken = await makeFixture({ dataDir })
    for (const [action, args] of [
      ['stop', { id: seedRunId }],
      ['run.clear', { id: seedRunId, query: 'confirm=true' }],
      ['run.abandon', { id: seedRunId, query: 'confirm=true' }],
    ]) {
      const value = await broken.inv({ action, ...args })
      assert.ok(!isOk(value), `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.code, 'store/corrupted', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.store, 'runs', `${action}: ${JSON.stringify(value)}`)
    }
    // 参数不合法仍然按第 0 步先报:损坏不抢在参数校验前面(§12 L777)
    const invalid = await broken.inv({ action: 'stop' })
    assert.equal(invalid.code, 'run/invalid', JSON.stringify(invalid))
    assert.equal(invalid.parameter, 'id')
    // 封闭清单里的动作照常
    for (const action of ['help', 'sdks', 'environments']) {
      const value = await broken.inv({ action })
      assert.ok(isOk(value), `${action}: ${JSON.stringify(value).slice(0, 200)}`)
    }
  } finally {
    await broken?.teardown()
    await seed.teardown()
  }
})

// ---- 缺陷 10:configId 保留设备名(config.save 自带 configId 的放行名单) ----

test('缺陷10:自带 Windows 保留设备名 configId 返回 config/invalid reason=reserved-name', async () => {
  const fx = await makeFixture()
  try {
    for (const reserved of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt9', 'con.txt']) {
      const value = await fx.inv({
        action: 'config.save',
        data: { configId: reserved, label: uniqueLabel('保留名'), ...nodeCmd(LONG_RUN) },
      })
      assert.ok(!isOk(value), `configId=${reserved} 必须被拒: ${JSON.stringify(value)}`)
      assert.equal(value.code, 'config/invalid', JSON.stringify(value))
      assert.equal(value.parameter, 'configId', JSON.stringify(value))
      assert.ok(['reserved-name', 'shape'].includes(value.reason), `configId=${reserved}: ${JSON.stringify(value)}`)
      if (reserved !== 'con.txt') assert.equal(value.reason, 'reserved-name', `${reserved}: ${JSON.stringify(value)}`)
    }
    // 非保留名的正常 ID 仍然可用
    const ok = await fx.inv({
      action: 'config.save',
      data: { configId: 'normal-id', label: uniqueLabel('正常'), ...nodeCmd(LONG_RUN) },
    })
    assert.ok(isOk(ok), JSON.stringify(ok))
    assert.equal(ok.config.configId, 'normal-id')
  } finally {
    await fx.teardown()
  }
})
