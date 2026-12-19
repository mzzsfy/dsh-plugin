// ACC-AGENT-31 / ACC-AGENT-47 / ACC-AGENT-52 的独立非 UI 测试。
// 依据 .work/run-dashboard-product-requirements.md 第 12 节(log 三组参数、log/invalid-argument
// 的判定顺序)与 .work/run-dashboard-acceptance/验收矩阵.md 三条「通过」备注里写明的缺口:
//   AGENT-31 缺「三组归组规则」断言(只带 runId 与 runSeq 属于打开、第 3 组接受 limitLines);
//   AGENT-47 缺「响应带 parameter 字段名」的回执;
//   AGENT-52 缺「limitLines=0 比全局记录损坏优先」的逐字段回执。
// 全部走 src/tool.mjs 的真实 defineTool execute(宿主 schema 先校验、再进 execute);
// 数据目录与日志文件都是 mkdtemp 临时目录,子进程不拉起,不碰真实宿主、容器与 UI。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

import { createTool } from '../src/tool.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'

const LINE_COUNT = 9
const LINES = Array.from({ length: LINE_COUNT }, (_, index) => `line-${index + 1}`)
const LOG_TEXT = `${LINES.join('\n')}\n`

const safeRm = async (dir) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

// 健康夹具:真实 service + 已落盘的 9 行日志 + 记录替换进 store,工具 execute 接真实业务层
async function makeLogFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agent-log87-'))
  const logFile = logPathIn(dir, 'w', 'c')
  await mkdir(dirname(logFile), { recursive: true })
  await writeFile(logFile, LOG_TEXT, 'utf8')
  const service = createService({
    dataDir: dir,
    spawnProcess: () => {
      throw new Error('本用例不拉进程')
    },
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
  })
  const initResult = await service.init()
  assert.equal(initResult.ok, true, `健康夹具 init 失败: ${JSON.stringify(initResult)}`)
  service.store.replace({
    runId: 'r-log',
    runSeq: 1,
    workspace: 'w',
    configId: 'c',
    cleared: true,
    state: 'exited',
    status: 'exited',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })
  const teardown = async () => {
    await service.shutdown()
    await delay(80)
    await safeRm(dir)
  }
  return { dir, service, tool, teardown }
}

// 损坏夹具:runs.json 在 service 读盘之前就是坏的,init 按真实路径进入损坏态
async function makeCorruptedFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agent-corrupt87-'))
  await mkdir(dir, { recursive: true })
  await writeFile(runsPathOf(dir), '{ not json', 'utf8')
  const service = createService({
    dataDir: dir,
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
  })
  const initResult = await service.init()
  assert.equal(initResult.ok, false, '损坏夹具的 init 必须报告运行记录损坏')
  assert.equal(initResult.reason, 'store/corrupted')
  const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })
  const teardown = async () => {
    await service.shutdown()
    await delay(80)
    await safeRm(dir)
  }
  return { dir, service, tool, teardown }
}

// 业务层计数桩:参数层拦截的请求不得出现在这里
const makeCountingTool = () => {
  const calls = []
  const tool = createTool({
    call: async (action, args) => {
      calls.push({ action, args })
      return { ok: true }
    },
  })
  return { tool, calls }
}

// 宿主真实调用顺序:先按 defineTool 编译出的 parameters 校验,再进 execute
const hostExecute = async (tool, args) => {
  const violations = validateJsonSchemaValue(tool.parameters, args, '')
  assert.deepEqual(violations, [], '宿主 schema 必须放行任意值,由第 0 步按域报')
  return tool.execute(args, {})
}

test('AGENT-31 归组:只带 runId 属打开组;单独出现的 runSeq 仍属打开组且取值被忽略', async () => {
  const fx = await makeLogFixture()
  try {
    const open = await fx.tool.execute({ action: 'log', runId: 'r-log' }, {})
    assert.equal(open.ok, true, JSON.stringify(open))
    assert.deepEqual(open.lines, LINES)
    assert.equal(open.atEnd, true)
    assert.equal(open.runSeq, 1)
    // 带当前 runSeq:仍是打开组,内容与不带完全一致
    const withSeq = await fx.tool.execute({ action: 'log', runId: 'r-log', runSeq: 1 }, {})
    assert.equal(withSeq.ok, true)
    assert.deepEqual(withSeq.lines, open.lines)
    assert.equal(withSeq.nextByte, open.nextByte)
    // 带错误 runSeq:打开组的 runSeq 取值被忽略,不返回 log/invalid-cursor
    const wrongSeq = await fx.tool.execute({ action: 'log', runId: 'r-log', runSeq: 999 }, {})
    assert.equal(wrongSeq.ok, true, `打开组必须忽略单独 runSeq 的取值: ${JSON.stringify(wrongSeq)}`)
    assert.deepEqual(wrongSeq.lines, open.lines)
  } finally {
    await fx.teardown()
  }
})

test('AGENT-31 归组:第 2 组 beforeLine+runSeq 向上翻页;第 3 组 afterByte+runSeq 接受 limitLines', async () => {
  const fx = await makeLogFixture()
  try {
    const up = await fx.tool.execute({ action: 'log', runId: 'r-log', beforeLine: LINE_COUNT, runSeq: 1, limitLines: 3 }, {})
    assert.equal(up.ok, true, JSON.stringify(up))
    assert.deepEqual(up.lines, ['line-6', 'line-7', 'line-8'], 'beforeLine 不含,页以它结尾')
    assert.equal(up.firstLine, 6)
    const follow = await fx.tool.execute({ action: 'log', runId: 'r-log', afterByte: 0, runSeq: 1, limitLines: 2 }, {})
    assert.equal(follow.ok, true, JSON.stringify(follow))
    assert.deepEqual(follow.lines, ['line-1', 'line-2'], '第 3 组接受 limitLines')
    // 第 2、3 组不传 runSeq:log/invalid-cursor 并带当前 runSeq
    for (const args of [{ beforeLine: 5 }, { afterByte: 0 }]) {
      const cursor = await fx.tool.execute({ action: 'log', runId: 'r-log', ...args }, {})
      assert.equal(cursor.ok, false, JSON.stringify(args))
      assert.equal(cursor.code, 'log/invalid-cursor', JSON.stringify(args))
      assert.equal(cursor.runSeq, 1, 'invalid-cursor 必须带当前 runSeq')
    }
    // 同样的错误 runSeq 在第 2、3 组被判代次过期:与打开组忽略取值形成对照
    for (const args of [{ beforeLine: 5, runSeq: 999 }, { afterByte: 0, runSeq: 999 }]) {
      const stale = await fx.tool.execute({ action: 'log', runId: 'r-log', ...args }, {})
      assert.equal(stale.ok, false, JSON.stringify(args))
      assert.equal(stale.code, 'log/invalid-cursor', JSON.stringify(args))
      assert.equal(stale.runSeq, 1, JSON.stringify(args))
    }
    // limitLines 超过 3200 不报错,按 3200 处理:参数层照收
    const beyond = await fx.tool.execute({ action: 'log', runId: 'r-log', limitLines: 4000 }, {})
    assert.equal(beyond.ok, true, 'limitLines 超上限不得报错')
  } finally {
    await fx.teardown()
  }
})

test('AGENT-31 类型与下限:log 四个数值参数逐个在第 0 步按域报,不进业务层', async () => {
  const { tool, calls } = makeCountingTool()
  const cases = [
    [{ runId: 'r', limitLines: 0 }, 'limitLines'],
    [{ runId: 'r', limitLines: '10' }, 'limitLines'],
    [{ runId: 'r', limitLines: 1.5 }, 'limitLines'],
    [{ runId: 'r', runSeq: 0 }, 'runSeq'],
    [{ runId: 'r', runSeq: '1' }, 'runSeq'],
    [{ runId: 'r', beforeLine: 0 }, 'beforeLine'],
    [{ runId: 'r', beforeLine: 2.5 }, 'beforeLine'],
    [{ runId: 'r', afterByte: -1 }, 'afterByte'],
    [{ runId: 'r', afterByte: '0' }, 'afterByte'],
  ]
  for (const [args, parameter] of cases) {
    const result = await hostExecute(tool, { action: 'log', ...args })
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.equal(result.code, 'log/invalid-argument', JSON.stringify(args))
    assert.equal(result.parameter, parameter, JSON.stringify(args))
  }
  assert.equal(calls.length, 0, '参数错误不得进入业务层')
})

test('AGENT-47 缺失/空串/类型错误的响应都带 parameter 字段名,按域报且不落到 run/not-found', async () => {
  const { tool, calls } = makeCountingTool()
  const cases = [
    ['stop', {}, 'run/invalid', 'runId'],
    ['stop', { runId: '' }, 'run/invalid', 'runId'],
    ['restart', {}, 'run/invalid', 'runId'],
    ['restart', { runId: 42 }, 'run/invalid', 'runId'],
    ['run.clear', { runId: '' }, 'run/invalid', 'runId'],
    ['run.abandon', {}, 'run/invalid', 'runId'],
    ['start', {}, 'run/invalid', 'configId'],
    ['start', { configId: '' }, 'run/invalid', 'configId'],
    ['config.save', {}, 'config/invalid', 'configuration'],
    ['config.save', { configuration: [] }, 'config/invalid', 'configuration'],
    ['config.delete', {}, 'config/invalid', 'configId'],
    ['config.duplicate', {}, 'config/invalid', 'configId'],
    ['log', {}, 'log/invalid-argument', 'runId'],
    ['log', { runId: '' }, 'log/invalid-argument', 'runId'],
    ['log', { runId: 42, limitLines: 0 }, 'log/invalid-argument', 'limitLines'],
  ]
  for (const [action, args, code, parameter] of cases) {
    const value = await hostExecute(tool, { action, ...args })
    assert.equal(value.ok, false, `${action} ${JSON.stringify(args)}`)
    assert.equal(value.code, code, `${action} ${JSON.stringify(args)}`)
    assert.equal(typeof value.parameter, 'string', `响应必须带 parameter 字段名: ${JSON.stringify(value)}`)
    assert.equal(value.parameter, parameter, `${action} ${JSON.stringify(args)}`)
    assert.notEqual(value.code, 'run/not-found', `参数错误不得冒充记录不存在: ${action}`)
  }
  assert.equal(calls.length, 0, '参数错误就不得进业务层')
})

test('AGENT-52 limitLines=0 比全局运行记录损坏优先:第 0 步报 log/invalid-argument 而不是 store/corrupted', async () => {
  const fx = await makeCorruptedFixture()
  try {
    const invalid = await fx.tool.execute({ action: 'log', runId: 'r-any', limitLines: 0 }, {})
    assert.equal(invalid.ok, false, JSON.stringify(invalid))
    assert.equal(invalid.code, 'log/invalid-argument', `第 0 步必须先于损坏判定: ${JSON.stringify(invalid)}`)
    assert.equal(invalid.parameter, 'limitLines', `逐字段回执: ${JSON.stringify(invalid)}`)
    // 对照:参数合法时同一损坏态如实报 store/corrupted——上面的优先级才成立
    const corrupted = await fx.tool.execute({ action: 'log', runId: 'r-any' }, {})
    assert.equal(corrupted.ok, false, JSON.stringify(corrupted))
    assert.equal(corrupted.code, 'store/corrupted', JSON.stringify(corrupted))
    assert.equal(corrupted.store, 'runs', JSON.stringify(corrupted))
    assert.equal(corrupted.path, runsPathOf(fx.dir), '损坏错误带文件路径')
  } finally {
    await fx.teardown()
  }
})

test('AGENT-52 对照:健康存储下 limitLines=0 同样报 log/invalid-argument,结论与存储状态无关', async () => {
  const fx = await makeLogFixture()
  try {
    const invalid = await fx.tool.execute({ action: 'log', runId: 'r-log', limitLines: 0 }, {})
    assert.equal(invalid.ok, false, JSON.stringify(invalid))
    assert.equal(invalid.code, 'log/invalid-argument', JSON.stringify(invalid))
    assert.equal(invalid.parameter, 'limitLines', JSON.stringify(invalid))
  } finally {
    await fx.teardown()
  }
})
