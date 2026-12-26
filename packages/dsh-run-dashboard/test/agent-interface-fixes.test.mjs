// §12 Agent 接口缺陷回归:9 条都必须走「真实注册工具 execute」这条路径。
//
// 与 test/integration.test.mjs 的区别:那里直调 service.runAction,绕过了
// src/tool.mjs 的 createTool 与 defineTool(摘 ok 状态位、宿主 schema 校验)。
// 这里用真实 @deepseek-ai/dsh-tools 的 tool.execute(args, exec),call 接到真实
// createService 与真实 node 子进程;数据目录与工作区都是 mkdtemp 临时目录,不碰 ~/.dsh。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createTool } from '../src/tool.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { ACTIONS, SPEC } from '../src/lib/toolface.mjs'

// §12 L757-772 表格里的 15 个动作名(顺序即表格顺序)
const TABLE_ACTIONS = Object.freeze([
  'help',
  'list',
  'start',
  'exec',
  'stop',
  'restart',
  'log',
  'scan',
  'sdks',
  'environments',
  'config.save',
  'config.delete',
  'config.duplicate',
  'run.clear',
  'run.abandon',
])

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

// defineTool 摘掉 ok 状态位:成功结果没有 ok 键,失败结果带 code。
// 真实工具 execute 路径下「成功」也可能带 code?_ 不:成功结果没有 code 字段
const isOk = (value) => value !== null && typeof value === 'object' && value.ok !== false && typeof value.code !== 'string'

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
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 400, forceMs: 3000 }),
  })
  const initResult = await service.init().catch((error) => ({ ok: false, reason: String(error?.message ?? error) }))
  const host = { workspace, workspaceReason }
  const tool = createTool({
    call: async (action, args) =>
      service.runAction(action, args, {
        workspace: host.workspace,
        workspaceReason: host.workspaceReason,
      }),
  })
  // 真实 execute 路径:宿主先按 parameters 跑一遍 schema 校验,再把 args 交给 execute
  const invoke = async (args) => await tool.execute(args, {})
  const teardown = async () => {
    await service.shutdown()
    await delay(120)
    await safeRm(dir)
  }
  return { dir, workspace, otherWorkspace, dataDir: data, service, store, settingsStore, fake, tool, inv: invoke, host, initResult, teardown }
}

const settleOf = (service, runId) => async () => {
  const state = service.recordOf(runId)?.state
  return state !== undefined && !TERMINAL_LIKE.includes(state) ? state : null
}

// ---- 缺陷 1:help 与表格一致(15 个动作,表外动作一律不提供) ----

test('缺陷1:help 只列 §12 表格的 15 个动作,表外动作被拒', async () => {
  const fx = await makeFixture()
  try {
    const help = await fx.inv({ action: 'help' })
    assert.deepEqual(
      help.actions.map((item) => item.name),
      TABLE_ACTIONS,
      'help 的动作清单必须与 §12 L757-772 表格逐项一致',
    )
    assert.deepEqual(
      [...ACTIONS].sort(),
      [...TABLE_ACTIONS].sort(),
      '动作封闭清单不得比表格宽',
    )
    for (const item of help.actions) {
      const spec = SPEC[item.name]
      assert.deepEqual(item.required, spec.required.map((entry) => entry.name), item.name)
      assert.deepEqual(item.optional, [...spec.optional, ...spec.runtime].map((entry) => entry.name), item.name)
      assert.equal(typeof item.category, 'string', item.name)
      assert.equal(typeof item.success, 'string', item.name)
      assert.ok(Array.isArray(item.errors), item.name)
    }
    // 表外动作:第 0 步按 internal 拒绝,不落到业务层
    for (const action of ['target.list', 'target.save', 'target.delete', 'sdk.save', 'sdk.delete', 'settings.get', 'settings.save']) {
      const value = await fx.inv({ action })
      assert.equal(value.code, 'internal', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.parameter, 'action', action)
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
    const started = await fx.inv({ action: 'start', configId: 'svc-a' })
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
      ['config.delete', { configId: 'only-ws2' }],
      ['config.duplicate', { configId: 'only-ws2' }],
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
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'xws-svc', label: uniqueLabel('跨区'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', configId: 'xws-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    const recordWorkspace = fx.service.recordOf(runId).workspace
    fx.host.workspace = fx.otherWorkspace
    const restarted = await fx.inv({ action: 'restart', runId })
    fx.host.workspace = fx.workspace
    assert.equal(restarted.code, 'workspace/unavailable', JSON.stringify(restarted))
    assert.equal(restarted.reason, 'workspace-mismatch', JSON.stringify(restarted))
    // 记录没被搬到 ws2,状态也没动
    const record = fx.service.recordOf(runId)
    assert.equal(record.workspace, recordWorkspace, '记录工作区不得被改动')
    assert.equal(record.state, 'running', `记录状态不得被改动: ${record.state}`)
    assert.equal(record.restartTransaction, null)
    await fx.inv({ action: 'stop', runId })
  } finally {
    await fx.teardown()
  }
})

test('缺陷2:别的工作区同名配置的记录不挡本工作区 start,两条记录不判 config-duplicate', async () => {
  const fx = await makeFixture()
  try {
    // ws 与 ws2 各有一条同 configId 的配置(两份账本互不经见),ws 先跑过一条记录
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'same-id', label: uniqueLabel('同区'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const other = await fx.service.saveConfig({ workspace: fx.otherWorkspace, configuration: { configId: 'same-id', label: uniqueLabel('别区'), ...nodeCmd(LONG_RUN) } })
    assert.equal(other.ok, true, JSON.stringify(other))
    const started = await fx.inv({ action: 'start', configId: 'same-id' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    // 切到 ws2 再 start 同 configId:configId 只在一个工作区里唯一(r24 L665),别区记录不参与本区准入
    fx.host.workspace = fx.otherWorkspace
    const second = await fx.inv({ action: 'start', configId: 'same-id' })
    fx.host.workspace = fx.workspace
    assert.ok(isOk(second), JSON.stringify(second))
    assert.notEqual(second.runId, runId, '两个工作区各有自己的记录')
    const listed = await fx.inv({ action: 'list' })
    assert.ok(isOk(listed), `store 不得损坏: ${JSON.stringify(listed)}`)
    const runs = listed.runs.filter((item) => item.configId === 'same-id')
    assert.equal(runs.length, 2)
    assert.notEqual(runs[0].workspace, runs[1].workspace)
    await fx.inv({ action: 'stop', runId })
    await fx.inv({ action: 'stop', runId: second.runId })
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
      ['start', { configId: 'x' }],
      ['restart', { runId: 'r-x' }],
      ['config.save', { configuration: { label: 'x', command: 'x' } }],
      ['config.delete', { configId: 'x' }],
      ['config.duplicate', { configId: 'x' }],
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
    const start = await fx.inv({ action: 'start', configId: 'x' })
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
      ['restart', { runId: 'no-such-run' }],
      ['scan', {}],
      ['start', { configId: 'x' }],
    ]) {
      const value = await fx.inv({ action, ...args })
      assert.equal(value.code, 'workspace/unavailable', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.reason, 'no-workspace', action)
    }
    // 全局动作不要求工作区,照常可用
    const list = await fx.inv({ action: 'list' })
    assert.ok(isOk(list), JSON.stringify(list))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 5:start 返回的 state 只能是受理那一刻的 queued/building/starting ----

test('缺陷5:秒退配置 start 返回 state ∈ {queued,building,starting},不是终态', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'quick-exit', label: uniqueLabel('秒退'), ...nodeCmd('process.exit(0)') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', configId: 'quick-exit' })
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
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'stop-svc', label: uniqueLabel('停止服务'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', configId: 'stop-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'stop-svc')
    assert.ok(await waitFor(async () => (await readFile(logFile, 'utf8').catch(() => '')).length > 0), '日志应有输出')
    const before = fx.service.recordOf(runId)?.state
    assert.equal(before, 'running', '调用前记录必须确为 running')
    const value = await fx.inv({ action: 'stop', runId })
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
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'force-svc', label: uniqueLabel('强停'), ...nodeCmd(LONG_RUN) } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', configId: 'force-svc' })
    assert.ok(isOk(started), JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(async () => fx.service.recordOf(runId)?.state === 'running'), '记录应进入 running')
    // 主命令真的产出输出之后再发停止,否则进程可能还在起跑阶段就被强停
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'force-svc')
    assert.ok(await waitFor(async () => (await readFile(logFile, 'utf8').catch(() => '')).length > 0), '日志应有输出')
    const before = fx.service.recordOf(runId)?.state
    assert.equal(before, 'running', '调用前记录必须确为 running')
    const value = await fx.inv({ action: 'stop', runId, force: true })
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
    const value = await fx.inv({ action: 'config.save', configuration: { configId: 'bad', label: '', command: process.execPath } })
    assert.ok(!isOk(value), JSON.stringify(value))
    assert.equal(value.code, 'config/invalid', JSON.stringify(value))
    assert.equal(value.reason, 'empty', JSON.stringify(value))
    assert.equal(value.parameter, 'label', JSON.stringify(value))
    assert.equal('revision' in value, false, '没有 revision 时不得带这个键')
  } finally {
    await fx.teardown()
  }
})

test('缺陷7:业务层 config/invalid 的其余字段也带 parameter(command / build)', async () => {
  const fx = await makeFixture()
  try {
    const missingCommand = await fx.inv({ action: 'config.save', configuration: { configId: 'bad2', label: uniqueLabel('缺命令') } })
    assert.equal(missingCommand.code, 'config/invalid', JSON.stringify(missingCommand))
    assert.equal(missingCommand.reason, 'not-string', JSON.stringify(missingCommand))
    assert.equal(missingCommand.parameter, 'command', JSON.stringify(missingCommand))
    const badBuild = await fx.inv({
      action: 'config.save',
      configuration: { configId: 'bad3', label: uniqueLabel('坏build'), ...nodeCmd('1'), build: { command: '' } },
    })
    assert.equal(badBuild.code, 'config/invalid', JSON.stringify(badBuild))
    assert.equal(badBuild.reason, 'invalid', JSON.stringify(badBuild))
    assert.equal(badBuild.parameter, 'build.command', JSON.stringify(badBuild))
  } finally {
    await fx.teardown()
  }
})

// ---- 缺陷 8:tasks.json 损坏时 config.save 的 code 不得丢 ----

test('缺陷8:tasks.json 语法错误时 config.save 返回 config/corrupted + 文件路径', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({ action: 'config.save', configuration: { configId: 'c1', label: uniqueLabel('C1'), ...nodeCmd('1') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    await writeFile(join(fx.workspace, '.vscode', 'tasks.json'), '{ broken')
    const value = await fx.inv({ action: 'config.save', configuration: { configId: 'c2', label: uniqueLabel('C2'), ...nodeCmd('1') } })
    assert.ok(!isOk(value), JSON.stringify(value))
    assert.equal(value.code, 'config/corrupted', JSON.stringify(value))
    assert.equal(value.reason, 'syntax-error', JSON.stringify(value))
    assert.equal(typeof value.detail, 'string', '文件级损坏带发生问题的位置')
    // 同一现场 start 也按 config/corrupted 拒绝,不建记录
    const started = await fx.inv({ action: 'start', configId: 'c1' })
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
    const saved = await seed.inv({ action: 'config.save', configuration: { configId: 'seed-cfg', label: uniqueLabel('种子'), ...nodeCmd('process.exit(0)') } })
    assert.ok(isOk(saved), JSON.stringify(saved))
    const started = await seed.inv({ action: 'start', configId: 'seed-cfg' })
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
      ['stop', { runId: seedRunId }],
      ['run.clear', { runId: seedRunId, confirm: true }],
      ['run.abandon', { runId: seedRunId, confirm: true }],
    ]) {
      const value = await broken.inv({ action, ...args })
      assert.ok(!isOk(value), `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.code, 'store/corrupted', `${action}: ${JSON.stringify(value)}`)
      assert.equal(value.store, 'runs', `${action}: ${JSON.stringify(value)}`)
    }
    // 参数不合法仍然按第 0 步先报:损坏不抢在参数校验前面(§12 L777)
    const invalid = await broken.inv({ action: 'stop' })
    assert.equal(invalid.code, 'run/invalid', JSON.stringify(invalid))
    assert.equal(invalid.parameter, 'runId')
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
        configuration: { configId: reserved, label: uniqueLabel('保留名'), ...nodeCmd(LONG_RUN) },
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
      configuration: { configId: 'normal-id', label: uniqueLabel('正常'), ...nodeCmd(LONG_RUN) },
    })
    assert.ok(isOk(ok), JSON.stringify(ok))
    assert.equal(ok.config.configId, 'normal-id')
  } finally {
    await fx.teardown()
  }
})
