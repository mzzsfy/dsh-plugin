// 工具定义守卫:用真实的 @deepseek-ai/dsh-tools 构建定义,确保形状被接受。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CONFIG_TOOL_NAME, TOOL_NAME, createTool, registerTool } from '../src/tool.mjs'
import { ACTIONS } from '../src/lib/toolface.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

const noopCall = async () => ({ ok: true })

test('工具定义:被 dsh-tools 接受', () => {
  const tool = createTool({ call: noopCall })
  assert.ok(tool !== null && typeof tool === 'object')
  assert.equal(tool.name, TOOL_NAME)
})

test('工具定义:默认折叠', () => {
  const tool = createTool({ call: noopCall })
  assert.equal(tool.deferLoading, true)
})

test('工具定义:参数表不收敛任何类型,校验全部落在第 0 步', () => {
  const tool = createTool({ call: noopCall })
  // defineTool 在 execute 之前按这张表跑校验,违规抛 ToolArgsError(INVALID_ARGS):
  // 带 required/enum/type 就会把 §12 要求的 internal 与各域 invalid 变成宿主错误码
  const schema = tool.parameters
  assert.equal(schema.required, undefined, '不下发 required')
  assert.equal(schema.additionalProperties, undefined, '根对象保持开放,不认识的参数名交给 execute')
  assert.ok('action' in schema.properties, 'action 必须出现在下发 schema 里')
  for (const [name, property] of Object.entries(schema.properties)) {
    // 宿主 DSL 的 json 节点编译后没有 type:任意 JSON 都放行
    assert.equal('type' in property, false, `${name} 不得声明类型`)
    assert.equal('oneOf' in property, false, `${name} 不得声明联合`)
    assert.equal('enum' in property, false, `${name} 不得收窄成 enum`)
    assert.equal(typeof property.description, 'string', `${name} 要有说明`)
    assert.ok(property.description.length > 0, `${name} 的说明不能为空`)
  }
  // 说明里必须写明真实类型与限制(类型不下发,说明就是模型唯一的依据)
  assert.match(schema.properties.action.description, /字符串/)
  assert.match(schema.properties.confirm.description, /布尔 true/)
  assert.match(schema.properties.force.description, /布尔/)
  assert.match(schema.properties.beforeLine.description, /整数.*至少 1/)
  assert.match(schema.properties.afterByte.description, /整数.*至少 0/)
  assert.match(schema.properties.runSeq.description, /整数.*至少 1/)
  assert.match(schema.properties.limitLines.description, /整数.*至少 1/)
  assert.match(schema.properties.expectedRevision.description, /非负整数/)
  assert.match(schema.properties.configuration.description, /对象/)
  // 宿主自己的校验确实放行任意值:这是「第 0 步才有机会报错」的前提
  for (const value of ['nope', 1, 1.5, null, true, { a: 1 }, [1], '']) {
    assert.deepEqual(validateJsonSchemaValue(schema, { action: value }, ''), [], `action=${JSON.stringify(value)} 必须放行`)
  }
  for (const args of [{ beforeLine: '3' }, { beforeLine: 1.5 }, { force: 'true' }, { confirm: 'yes' }, { expectedRevision: null }]) {
    assert.deepEqual(validateJsonSchemaValue(schema, args, ''), [], `${JSON.stringify(args)} 必须放行到 execute`)
  }
})

test('工具定义:description 列出全部动作', () => {
  const tool = createTool({ call: noopCall })
  for (const action of ACTIONS) {
    assert.ok(tool.description.includes(action), `description 缺动作 ${action}`)
  }
})

test('工具定义:help 直接返回动作表,不走业务调用', async () => {
  let called = false
  const tool = createTool({
    call: async () => {
      called = true
      return { ok: true }
    },
  })
  const result = await tool.execute({ action: 'help' }, {})
  assert.equal(called, false, 'help 不该转调到业务层')
  assert.ok(Array.isArray(result.actions))
})

test('工具定义:参数不合法时如实报错,不转调业务', async () => {
  let called = false
  const tool = createTool({
    call: async () => {
      called = true
      return { ok: true }
    },
  })
  const result = await tool.execute({ action: 'start' }, {})
  assert.equal(called, false)
  assert.equal(result.ok, false)
  assert.equal(result.parameter, 'configId')
  assert.equal(result.code, 'run/invalid')
})

test('工具定义:合法参数转调业务层', async () => {
  const seen = []
  const tool = createTool({
    call: async (action, args) => {
      seen.push({ action, args })
      return { ok: true, runs: [] }
    },
  })
  const result = await tool.execute({ action: 'list' }, {})
  assert.equal(seen.length, 1)
  assert.equal(seen[0].action, 'list')
  assert.equal(result.ok, true)
})

test('render:成功结果转成文本块', () => {
  const tool = createTool({ call: noopCall })
  const blocks = tool.output.render({ action: 'list' }, { ok: true, runs: [] })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes('"ok": true'))
})

test('render:失败结果把错误码放在最前', () => {
  const tool = createTool({ call: noopCall })
  const blocks = tool.output.render({ action: 'log' }, { ok: false, code: 'run/not-found' })
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.startsWith('失败: run/not-found'))
})

test('注册:宿主缺 tools 服务时干净跳过', () => {
  const dispose = registerTool({ get: () => undefined }, { call: noopCall })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

test('注册:注册成功返回注销函数', () => {
  const registered = []
  const ctx = {
    get: (key) =>
      key === 'tools'
        ? {
            register(definition) {
              registered.push(definition)
              return () => {
                registered.length = 0
              }
            },
          }
        : undefined,
  }
  const dispose = registerTool(ctx, { call: noopCall })
  assert.equal(registered.length, 2)
  assert.deepEqual(registered.map((tool) => tool.name), [TOOL_NAME, CONFIG_TOOL_NAME])
  dispose()
  assert.equal(registered.length, 0)
})

test('注册:register 抛错时不影响插件装载', () => {
  const ctx = {
    get: (key) =>
      key === 'tools'
        ? {
            register() {
              throw new Error('宿主拒绝')
            },
          }
        : undefined,
  }
  const dispose = registerTool(ctx, { call: noopCall })
  assert.equal(typeof dispose, 'function')
})

// ---- Agent 投影:行只给文本,浏览器形状不受影响 ----

test('Agent 投影:lines 换成 string[],其余成功键一个不省(含字节坐标)', async () => {
  const { projectAgentLog } = await import('../src/tool.mjs')
  const result = {
    ok: true,
    runId: 'r1',
    runSeq: 2,
    cleared: true,
    totalLines: 40,
    totalBytes: 900,
    lines: [
      { line: 38, byteStart: 820, text: 'a' },
      { line: 39, byteStart: 840, text: 'b' },
    ],
    firstLine: 38,
    firstLineByte: 820,
    nextByte: 880,
    atEnd: false,
    lossy: false,
    truncated: [{ byteOffset: 900, shownBytes: 10, totalBytes: 40 }],
    windowStart: { byte: 0, line: 1 },
  }
  const projected = projectAgentLog(result)
  assert.deepEqual(projected.lines, ['a', 'b'], 'lines 必须是 string[]')
  // 字节坐标全部保留:续读长行、判缺口、翻页都靠它们
  assert.equal(projected.firstLineByte, 820)
  assert.equal(projected.nextByte, 880)
  assert.deepEqual(projected.windowStart, { byte: 0, line: 1 })
  assert.deepEqual(projected.truncated, [{ byteOffset: 900, shownBytes: 10, totalBytes: 40 }])
  assert.equal(projected.firstLine, 38)
  assert.equal(projected.totalLines, 40)
  assert.equal(projected.totalBytes, 900)
  assert.equal(projected.runSeq, 2)
  assert.equal(projected.cleared, true)
  assert.equal(projected.atEnd, false)
  assert.equal(projected.lossy, false)
  // 键集合封闭:只有这些,不新增派生键
  assert.deepEqual(
    Object.keys(projected).sort(),
    ['atEnd', 'cleared', 'firstLine', 'firstLineByte', 'lines', 'lossy', 'nextByte', 'ok', 'runId', 'runSeq', 'totalBytes', 'totalLines', 'truncated', 'windowStart'].sort(),
  )
  // 原对象没有被改动:浏览器路径读的是同一份结果
  assert.equal(typeof result.lines[0], 'object', '投影不得就地改写')
  assert.equal(result.nextByte, 880)
})

test('Agent 投影:失败结果与无 lines 的结果原样返回', async () => {
  const { projectAgentLog } = await import('../src/tool.mjs')
  const failed = { ok: false, code: 'log/deleted', runSeq: 1 }
  assert.equal(projectAgentLog(failed), failed)
  const other = { ok: true, runs: [] }
  assert.equal(projectAgentLog(other), other)
})

// ---- log 分支:真实注册工具的真实调用 ----

const withLogService = async (fn) => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createService, logPathIn } = await import('../src/lib/service.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-log-'))
  try {
    // 日志路径由 service 按 workspace+configId 派生,不能自己编
    const logFile = logPathIn(dir, 'w', 'c1')
    const { mkdir } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    await mkdir(dirname(logFile), { recursive: true })
    let text = ''
    for (let i = 1; i <= 40; i += 1) text += `line${String(i).padStart(2, '0')}\n`
    await writeFile(logFile, text)
    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    })
    await service.init()
    // 直接放一条已过清空点的记录进 store,窗口按文件现状回灌
    const record = {
      runId: 'r-tool',
      runSeq: 1,
      workspace: 'w',
      configId: 'c1',
      cleared: true,
      state: 'exited',
      status: 'exited',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    service.store.replace(record)
    // 窗口按文件现状回灌:写入位置未知时按水线规则重建
    await service.runAction('log', { runId: 'r-tool', limitLines: 1 }, {})
    return await fn({ service, dir, logFile, totalBytes: Buffer.byteLength(text) })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- 真实入口:宿主 schema → execute ----
//
// 宿主 ToolRuntime 的调用顺序是:先按 defineTool 编译出的 parameters 跑一遍校验(违规抛
// ToolArgsError/INVALID_ARGS),再调 definition.execute。所以这一段的每个用例都走同一个
// hostCall:先按 tool.parameters 校验,再调 tool.execute——任何被宿主抢先拒绝的入参都会在这里
// 以 thrown 暴露出来,插件代码根本没有机会把错误码换成 §12 要求的那些。

const hostTool = ({ call } = {}) => {
  const callsDummy = []
  const tool = createTool({
    call:
      call ??
      (async (action, args) => {
        callsDummy.push({ action, args })
        return { ok: true, echo: action }
      }),
  })
  const hostCall = async (args) => {
    const violations = validateJsonSchemaValue(tool.parameters, args, '')
    if (violations.length > 0) {
      return { thrown: 'ToolArgsError', code: 'INVALID_ARGS', violations }
    }
    return { thrown: null, value: await tool.execute(args, {}) }
  }
  return { tool, hostCall, calls: callsDummy }
}

test('真实入口:未知动作名返回 internal,不被宿主 schema 拒绝', async () => {
  const { hostCall, calls } = hostTool()
  const result = await hostCall({ action: 'nope' })
  assert.equal(result.thrown, null, '宿主 schema 不得抢先拒绝未知动作名')
  assert.equal(result.value.ok, false)
  assert.equal(result.value.code, 'internal')
  assert.equal(result.value.parameter, 'action')
  assert.equal(typeof result.value.message, 'string')
  assert.equal(calls.length, 0, '未知动作名不得进入业务层')
})

test('真实入口:action 存在且未知字符串/错误类型都按 internal 返回', async () => {
  const { hostCall, calls } = hostTool()
  // 未知字符串动作
  const unknown = await hostCall({ action: 'nope' })
  assert.equal(unknown.thrown, null, '宿主 schema 不得拒绝未知动作名')
  assert.equal(unknown.value.code, 'internal')
  assert.equal(unknown.value.parameter, 'action')
  // 错误类型:数字、对象、null 都不能被宿主抢先拒绝
  for (const action of [1, { a: 1 }, null]) {
    const result = await hostCall({ action })
    assert.equal(result.thrown, null, `action=${JSON.stringify(action)} 不该被宿主拒绝`)
    assert.equal(result.value.ok, false, `action=${JSON.stringify(action)}`)
    assert.equal(result.value.code, 'internal', `action=${JSON.stringify(action)}`)
    assert.equal(result.value.parameter, 'action')
  }
  // 空串与缺失同样是 internal,不是某一域的 invalid
  for (const args of [{ action: '' }, {}]) {
    const result = await hostCall(args)
    assert.equal(result.thrown, null)
    assert.equal(result.value.code, 'internal', JSON.stringify(args))
  }
  assert.equal(calls.length, 0, '动作名不对就不得进业务层')
})

test('真实入口:未知参数名返回 internal,且先于缺必填报出', async () => {
  const { hostCall, calls } = hostTool()
  // start 同时缺 configId 又带了不认识的 乱写:第 0 步先认参数名
  const result = await hostCall({ action: 'start', 乱写: 1 })
  assert.equal(result.thrown, null)
  assert.equal(result.value.code, 'internal', '不认识的名字是 internal,不是 run/invalid')
  assert.equal(result.value.parameter, '乱写')
  assert.equal(calls.length, 0)

  const list = await hostCall({ action: 'list', foo: 1 })
  assert.equal(list.value.code, 'internal')
  const log = await hostCall({ action: 'log', runId: 'r1', sessionId: 's' })
  assert.equal(log.value.code, 'internal', 'log 的不认识参数名也不是 log/invalid-argument')
  assert.equal(log.value.parameter, 'sessionId')
  assert.equal(calls.length, 0)
})

test('真实入口:help 带未知参数也按 internal 拒绝,不提前返回动作表', async () => {
  const { hostCall } = hostTool()
  const rejected = await hostCall({ action: 'help', runId: 'x' })
  assert.equal(rejected.thrown, null)
  assert.equal(rejected.value.ok, false, '参数不对时不得返回 helpPayload')
  assert.equal(rejected.value.code, 'internal')
  assert.equal(rejected.value.parameter, 'runId')
  assert.equal('actions' in rejected.value, false)
  // 不带参数时照常给动作表(help 是唯一不走业务层的动作)
  const ok = await hostCall({ action: 'help' })
  assert.equal(ok.thrown, null)
  assert.ok(Array.isArray(ok.value.actions), 'help 直接返回动作表')
})

test('真实入口:必填缺失按动作所属的域报错', async () => {
  const { hostCall, calls } = hostTool()
  const cases = [
    ['start', {}, 'run/invalid', 'configId'],
    ['stop', {}, 'run/invalid', 'runId'],
    ['restart', {}, 'run/invalid', 'runId'],
    ['run.clear', {}, 'run/invalid', 'runId'],
    ['run.abandon', {}, 'run/invalid', 'runId'],
    ['config.save', {}, 'config/invalid', 'configuration'],
    ['config.delete', {}, 'config/invalid', 'configId'],
    ['config.duplicate', {}, 'config/invalid', 'configId'],
    ['log', {}, 'log/invalid-argument', 'runId'],
  ]
  for (const [action, args, code, parameter] of cases) {
    const result = await hostCall({ action, ...args })
    assert.equal(result.thrown, null, `${action} 不该被宿主拒绝`)
    assert.equal(result.value.ok, false, action)
    assert.equal(result.value.code, code, `${action} 的错误码`)
    assert.equal(result.value.parameter, parameter, `${action} 的参数名`)
  }
  assert.equal(calls.length, 0, '参数不对就不得进业务层')
})

test('真实入口:值的类型与下限错误全部进 execute 按域报', async () => {
  const { hostCall, calls } = hostTool()
  // 放宽成 json 的字段:错误类型必须由第 0 步按域报出
  const domainCases = [
    ['log', { runId: 5 }, 'log/invalid-argument', 'runId'],
    ['start', { configId: '' }, 'run/invalid', 'configId'],
    ['stop', { runId: '' }, 'run/invalid', 'runId'],
    ['config.delete', { configId: 7 }, 'config/invalid', 'configId'],
  ]
  for (const [action, args, code, parameter] of domainCases) {
    const result = await hostCall({ action, ...args })
    assert.equal(result.thrown, null, `${action} ${JSON.stringify(args)} 不该被宿主拒绝`)
    assert.equal(result.value.code, code, `${action} ${JSON.stringify(args)}`)
    assert.equal(result.value.parameter, parameter, `${action} ${JSON.stringify(args)}`)
  }
  // 整数参数的字符串形式与小数:§12 L793 明写「字符串形式的数字不接受」
  for (const [action, args, code, parameter] of [
    ['log', { runId: 'r', beforeLine: '3', runSeq: 1 }, 'log/invalid-argument', 'beforeLine'],
    ['config.save', { configuration: {}, expectedRevision: 1.5 }, 'config/invalid', 'expectedRevision'],
  ]) {
    const result = await hostCall({ action, ...args })
    assert.equal(result.thrown, null, `${action} ${JSON.stringify(args)} 不该被宿主拒绝`)
    assert.equal(result.value.code, code)
    assert.equal(result.value.parameter, parameter)
  }
  // 下限与空串落在第 0 步
  for (const [action, args, code, parameter] of [
    ['log', { runId: 'r', limitLines: 0 }, 'log/invalid-argument', 'limitLines'],
    ['log', { runId: 'r', afterByte: -1 }, 'log/invalid-argument', 'afterByte'],
    ['log', { runId: 'r', runSeq: 0 }, 'log/invalid-argument', 'runSeq'],
    ['log', { runId: 'r', beforeLine: 0 }, 'log/invalid-argument', 'beforeLine'],
  ]) {
    const result = await hostCall({ action, ...args })
    assert.equal(result.thrown, null, `${action} ${JSON.stringify(args)} 不该被宿主拒绝`)
    assert.equal(result.value.code, code, `${action} ${JSON.stringify(args)}`)
    assert.equal(result.value.parameter, parameter, `${action} ${JSON.stringify(args)}`)
  }
  // 对象参数:数组不是对象(§12 的 configuration 必须是对象)
  const arrayConfiguration = await hostCall({ action: 'config.save', configuration: [] })
  assert.equal(arrayConfiguration.thrown, null, 'json 节点不拦数组,由第 0 步判')
  assert.equal(arrayConfiguration.value.code, 'config/invalid')
  assert.equal(arrayConfiguration.value.parameter, 'configuration')
  // force 非布尔
  const forceString = await hostCall({ action: 'stop', runId: 'r', force: 'true' })
  assert.equal(forceString.thrown, null)
  assert.equal(forceString.value.code, 'run/invalid')
  assert.equal(forceString.value.parameter, 'force')
  assert.equal(calls.length, 0, '上面这些都不该进业务层')
})

test('真实入口:run.clear 的 confirm 不合法时交业务层报 confirm-required', async () => {
  // 业务层的真实答复(service.runAction 的 run.clear / run.abandon 分支)按原样模拟:
  // confirm 不是布尔 true 就返回 *-rejected(confirm-required),不看 runId 存不存在
  const seen = []
  const businessCall = async (action, args) => {
    seen.push(action)
    return args.confirm === true
      ? { ok: false, code: 'run/not-found' }
      : { ok: false, code: action === 'run.clear' ? 'run/clear-rejected' : 'run/abandon-rejected', reason: 'confirm-required' }
  }
  const { hostCall } = hostTool({ call: businessCall })

  for (const action of ['run.clear', 'run.abandon']) {
    const expected = action === 'run.clear' ? 'run/clear-rejected' : 'run/abandon-rejected'
    // 三种非 true:没传、传 false、传非布尔值——都不是第 0 步的事
    for (const args of [{ runId: 'r1' }, { runId: 'r1', confirm: false }, { runId: 'r1', confirm: 'yes' }, { runId: 'r1', confirm: 1 }]) {
      const before = seen.length
      const result = await hostCall({ action, ...args })
      assert.equal(result.thrown, null, `${action} ${JSON.stringify(args)} 不该被宿主拒绝`)
      assert.equal(result.value.code, expected, `${action} ${JSON.stringify(args)}`)
      assert.equal(result.value.reason, 'confirm-required')
      assert.equal(seen.length, before + 1, `${action} ${JSON.stringify(args)} 要真的进业务层`)
    }
  }
})

test('真实入口:run.clear 的 runId 缺失优先于 confirm 业务例外', async () => {
  const businessCall = async (action, args) =>
    args.confirm === true ? { ok: false, code: 'run/not-found' } : { ok: false, code: 'run/clear-rejected', reason: 'confirm-required' }
  const { hostCall, calls } = hostTool({ call: businessCall })
  // 两个都没传:按第 0 步先报 run/invalid(runId)
  const both = await hostCall({ action: 'run.clear' })
  assert.equal(both.value.code, 'run/invalid')
  assert.equal(both.value.parameter, 'runId')
  // 只缺 runId、confirm 是真:仍然是 run/invalid
  const noId = await hostCall({ action: 'run.clear', confirm: true })
  assert.equal(noId.value.code, 'run/invalid')
  assert.equal(noId.value.parameter, 'runId')
  // runId 是空串或错类型:同一域,不拿它去查记录
  const empty = await hostCall({ action: 'run.clear', runId: '', confirm: true })
  assert.equal(empty.value.code, 'run/invalid')
  const wrongType = await hostCall({ action: 'run.clear', runId: 7, confirm: true })
  assert.equal(wrongType.value.code, 'run/invalid')
  assert.equal(calls.length, 0, 'runId 不对就不得进业务层')
})

test('真实入口:统一校验顺序为 动作名 → 参数名 → 必填 → 可选', async () => {
  const { hostCall } = hostTool()
  // 未知动作名压过一切
  assert.equal((await hostCall({ action: 'nope', runId: 1 })).value.code, 'internal')
  // 参数名压过缺必填
  assert.equal((await hostCall({ action: 'log', bogus: 1 })).value.parameter, 'bogus')
  // 必填缺失压过可选错误
  const missingFirst = await hostCall({ action: 'log', limitLines: 0 })
  assert.equal(missingFirst.value.parameter, 'runId', '必填缺失先报')
  // 必填都对才看可选
  const optionalNext = await hostCall({ action: 'log', runId: 'r', limitLines: 0 })
  assert.equal(optionalNext.value.parameter, 'limitLines')
  // 一次缺几个按书写顺序报第一个
  assert.equal((await hostCall({ action: 'run.clear', confirm: true })).value.parameter, 'runId')
})

test('真实入口:boolean 与 integer 参数的类型错误也按域报,不被宿主抢先拒绝', async () => {
  const { hostCall, calls } = hostTool()
  // §12 L793 / L777:类型不是整数、force 不是布尔,都由第 0 步按域报出来;
  // 宿主不得抛 ToolArgsError——那会把域错误码换成 INVALID_ARGS
  const cases = [
    ['log', { runId: 'r', beforeLine: '3' }, 'log/invalid-argument', 'beforeLine'],
    ['log', { runId: 'r', afterByte: '0' }, 'log/invalid-argument', 'afterByte'],
    ['log', { runId: 'r', runSeq: '1' }, 'log/invalid-argument', 'runSeq'],
    ['log', { runId: 'r', limitLines: '10' }, 'log/invalid-argument', 'limitLines'],
    ['log', { runId: 'r', beforeLine: 1.5 }, 'log/invalid-argument', 'beforeLine'],
    ['stop', { runId: 'r', force: 'true' }, 'run/invalid', 'force'],
    ['stop', { runId: 'r', force: 1 }, 'run/invalid', 'force'],
    ['config.save', { configuration: {}, expectedRevision: 1.5 }, 'config/invalid', 'expectedRevision'],
    ['config.delete', { configId: 'c', expectedRevision: '3' }, 'config/invalid', 'expectedRevision'],
    ['config.duplicate', { configId: 'c', expectedRevision: null }, 'config/invalid', 'expectedRevision'],
  ]
  for (const [action, args, code, parameter] of cases) {
    const result = await hostCall({ action, ...args })
    assert.equal(result.thrown, null, `${action} ${JSON.stringify(args)} 不得被宿主拒绝`)
    assert.notEqual(result.code, 'INVALID_ARGS', `${action} ${JSON.stringify(args)} 不得是宿主错误码`)
    assert.equal(result.value.code, code, `${action} ${JSON.stringify(args)}`)
    assert.equal(result.value.parameter, parameter, `${action} ${JSON.stringify(args)}`)
  }
  assert.equal(calls.length, 0, '类型不对就不得进业务层')
})

test('真实入口:原型属性名按未知动作拒绝', async () => {
  const { hostCall, calls } = hostTool()
  for (const action of ['constructor', 'toString', '__proto__']) {
    const result = await hostCall({ action })
    assert.equal(result.thrown, null, action)
    assert.equal(result.value.code, 'internal', action)
    assert.equal(result.value.parameter, 'action', action)
  }
  assert.equal(calls.length, 0)
})

test('真实入口:log 参数错误按 §12 L793 的固定优先级一次只报一个', async () => {
  const { hostCall, calls } = hostTool()
  // 四个数值参数按 limitLines → runSeq → beforeLine → afterByte 取最先不合法的那个
  const cases = [
    [{ runId: 'r', limitLines: 0, runSeq: 0, beforeLine: 0, afterByte: -1 }, 'limitLines'],
    [{ runId: 'r', runSeq: 0, beforeLine: 0, afterByte: -1 }, 'runSeq'],
    [{ runId: 'r', beforeLine: 0, afterByte: -1 }, 'beforeLine'],
    [{ runId: 'r', afterByte: -1 }, 'afterByte'],
    [{ runId: 'r', beforeLine: '3', limitLines: 0 }, 'limitLines'],
    [{ runId: 42, beforeLine: 1, afterByte: 0 }, 'beforeLine'],
    [{ runId: null, limitLines: 0 }, 'limitLines'],
    [{ runId: null, beforeLine: 1, afterByte: 0 }, 'beforeLine'],
  ]
  for (const [args, parameter] of cases) {
    const result = await hostCall({ action: 'log', ...args })
    assert.equal(result.thrown, null, JSON.stringify(args))
    assert.equal(result.value.code, 'log/invalid-argument', JSON.stringify(args))
    assert.equal(result.value.parameter, parameter, JSON.stringify(args))
  }
  // 四个都合法才看组合错误:beforeLine 与 afterByte 同时出现报 beforeLine
  const combo = await hostCall({ action: 'log', runId: 'r', beforeLine: 5, afterByte: 10, runSeq: 1 })
  assert.equal(combo.value.code, 'log/invalid-argument')
  assert.equal(combo.value.parameter, 'beforeLine', '组合错误的优先级在数值之后')
  // runId 的类型错误排在四个数值参数之后
  const runIdLast = await hostCall({ action: 'log', runId: 5, limitLines: 0 })
  assert.equal(runIdLast.value.parameter, 'limitLines', '数值参数先于 runId 类型错误')
  const runIdOnly = await hostCall({ action: 'log', runId: 5 })
  assert.equal(runIdOnly.value.parameter, 'runId')
  assert.equal(runIdOnly.value.code, 'log/invalid-argument')
  // runId 整个缺失排在四个数值参数之前:没有它连记录都定位不了
  const runIdMissing = await hostCall({ action: 'log', limitLines: 0 })
  assert.equal(runIdMissing.value.parameter, 'runId')
  assert.equal(calls.length, 0, '参数不对就不得进业务层')
})

test('真实入口:参数错误先于记录不存在与工作区损坏(不抢先覆盖)', async () => {
  // 业务层若被调用,一律回 record-level 错误;参数层必须抢在它前面
  const { hostCall, calls } = hostTool({
    call: async () => ({ ok: false, code: 'run/not-found' }),
  })
  const missingRecord = await hostCall({ action: 'log', runId: 'nope', beforeLine: 0 })
  assert.equal(missingRecord.value.code, 'log/invalid-argument', '参数错误优先于 run/not-found')
  assert.equal(missingRecord.value.parameter, 'beforeLine')
  assert.equal(calls.length, 0)
  // start 缺 configId 时不拿空值去查配置
  const startNoId = await hostCall({ action: 'start' })
  assert.equal(startNoId.value.code, 'run/invalid')
  assert.equal(startNoId.value.parameter, 'configId')
  assert.equal(calls.length, 0)
})

test('真实入口:合法参数照常进入业务层(含 help)', async () => {
  const { hostCall, calls } = hostTool()
  const cases = [
    { action: 'list' },
    { action: 'scan' },
    { action: 'log', runId: 'r', limitLines: 100 },
    { action: 'stop', runId: 'r', force: true },
    { action: 'run.clear', runId: 'r', confirm: true },
    { action: 'config.save', configuration: {} },
    { action: 'config.delete', configId: 'c' },
    { action: 'config.duplicate', configId: 'c', label: '副本' },
    { action: 'run.abandon', runId: 'r' },
  ]
  for (const args of cases) {
    const result = await hostCall(args)
    assert.equal(result.thrown, null, JSON.stringify(args))
    assert.equal(result.value.ok, true, JSON.stringify(args))
  }
  assert.deepEqual(
    calls.map((item) => item.action),
    cases.map((item) => item.action),
    '合法请求一次不省地进业务层',
  )
  assert.equal(calls[2].args.limitLines, 100, '参数原样透传')
})

test('工具 log:未知参数被参数层拒绝,不转调业务', async () => {
  let called = 0
  const tool = createTool({
    call: async () => {
      called += 1
      return { ok: true }
    },
  })
  // pattern/sessionId 不是 log 的参数
  const withPattern = await tool.execute({ action: 'log', runId: 'r1', pattern: 'x' })
  assert.equal(withPattern.ok, false)
  assert.equal(withPattern.code, 'internal')
  assert.equal(called, 0, '不合法参数不得进入业务层')
  const withSession = await tool.execute({ action: 'log', runId: 'r1', sessionId: 's' })
  assert.equal(withSession.ok, false)
  assert.equal(called, 0)
})

test('工具 log:limitLines 超过 3200 也照收,不在这里拒绝', async () => {
  let seen = null
  const tool = createTool({
    call: async (action, args) => {
      seen = { action, args }
      return { ok: true, lines: [] }
    },
  })
  const result = await tool.execute({ action: 'log', runId: 'r1', limitLines: 5001, afterByte: 0 })
  assert.equal(result.ok, true, '5001 是合法整数,不该被参数层拒绝')
  assert.equal(seen.args.limitLines, 5001)
  assert.equal(seen.action, 'log')
})

test('工具 log:两个游标同时出现属第 0 步的组合错误,报 beforeLine', async () => {
  let called = 0
  const tool = createTool({
    call: async () => {
      called += 1
      return { ok: true }
    },
  })
  const result = await tool.execute({ action: 'log', runId: 'r1', afterByte: 10, beforeLine: 5 })
  assert.equal(called, 0, '组合错误不转调业务层')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'log/invalid-argument')
  assert.equal(result.parameter, 'beforeLine', '§12 L793:同时出现时报 beforeLine')
})

test('工具 log:lines 只含字符串,成功键一个不省', async () => {
  await withLogService(async ({ service }) => {
    const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })
    const result = await tool.execute({ action: 'log', runId: 'r-tool', limitLines: 10 })
    assert.equal(result.ok, true)
    assert.ok(Array.isArray(result.lines))
    for (const line of result.lines) assert.equal(typeof line, 'string', 'lines 必须是 string[]')
    // 成功键封闭且齐全
    for (const key of ['runId', 'runSeq', 'cleared', 'totalLines', 'totalBytes', 'lines', 'firstLine', 'firstLineByte', 'nextByte', 'atEnd', 'lossy', 'truncated', 'windowStart']) {
      assert.ok(key in result, `缺少成功键 ${key}`)
    }
    assert.equal('truncatedLines' in result, false, '不得新增派生键')
    assert.equal(typeof result.firstLineByte, 'number')
    assert.equal(typeof result.nextByte, 'number')
  })
})

test('工具 log 与 HTTP:同一份结果,Agent 侧是 string[],HTTP 侧保持行对象', async () => {
  await withLogService(async ({ service }) => {
    const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })
    const agent = await tool.execute({ action: 'log', runId: 'r-tool', limitLines: 5 })
    // HTTP 路由直接拿 service 结果,不经过工具层
    const http = await service.runAction('log', { runId: 'r-tool', limitLines: 5 }, {})
    assert.equal(agent.ok, true)
    assert.equal(http.ok, true)
    assert.equal(typeof agent.lines[0], 'string', 'Agent 侧是文本')
    assert.equal(typeof http.lines[0], 'object', 'HTTP 侧仍是行对象')
    assert.equal(typeof http.lines[0].line, 'number', 'HTTP 侧的坐标没被改动')
    assert.equal(typeof http.lines[0].byteStart, 'number')
    assert.deepEqual(
      agent.lines,
      http.lines.map((row) => row.text),
      '两侧的行文本一致,只是形状不同',
    )
    assert.equal(agent.nextByte, http.nextByte, '字节游标不变')
    assert.equal(agent.firstLineByte, http.firstLineByte)
  })
})

test('ACC-AGENT-25 恢复后的剩余字节包含写失败空洞', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createService, logPathIn } = await import('../src/lib/service.mjs')
  const { createLogWriter } = await import('../src/lib/log-writer.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'agent-gap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = createService({ dataDir: dir, loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }) })
  await service.init()
  const writer = createLogWriter({ file: logPathIn(dir, 'w', 'c'), writeImpl: async (handle, buf, pos) => {
    if (buf.toString() === '丢失') throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return handle.write(buf, 0, buf.length, pos)
  } })
  try {
    await writer.write('a\n')
    await writer.write('丢失')
    await writer.write('b\n')
  } finally { await writer.close() }
  const { droppedBytes } = writer.state()
  assert.equal(droppedBytes, 6)
  service.store.replace({ runId: 'gap', runSeq: 1, configId: 'c', workspace: 'w', state: 'exited', status: 'exited', cleared: true, droppedBytes })
  const tool = createTool({ call: (...args) => service.runAction(...args) })
  const req = { action: 'log', runId: 'gap', runSeq: 1, limitLines: 1 }
  const first = await tool.execute({ ...req, afterByte: 0 })
  assert.equal(first.nextByte, 2)
  assert.equal(first.totalBytes - first.nextByte, droppedBytes + 2)
  const last = await tool.execute({ ...req, afterByte: first.nextByte })
  assert.equal(last.nextByte, first.totalBytes)
  assert.equal(last.atEnd, true)
})

test('工具 log:长行被截短后按 nextByte 续读,字节与代次都对', async () => {
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { createService, logPathIn } = await import('../src/lib/service.mjs')
  const { PAGE_BYTE_BUDGET } = await import('../src/lib/log-reader.mjs')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-long-'))
  try {
    const logFile = logPathIn(dir, 'w', 'c2')
    await mkdir(dirname(logFile), { recursive: true })
    // 末行就是超长行:tail 方向先给这一行,被预算截短后接着续读
    const huge = 'z'.repeat(PAGE_BYTE_BUDGET + 1000)
    await writeFile(logFile, `${huge}\nafter\n${huge}`)

    const service = createService({
      windowBytes: huge.length + 2,
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    })
    await service.init()
    service.store.replace({
      runId: 'r-long',
      runSeq: 3,
      workspace: 'w',
      configId: 'c2',
      cleared: true,
      state: 'exited',
      status: 'exited',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })

    const first = await tool.execute({ action: 'log', runId: 'r-long', limitLines: 1 })
    assert.equal(first.ok, true)
    assert.equal(first.truncated.length, 1, '末行超预算,独占一页并被截短')
    assert.equal(typeof first.lines[0], 'string', 'Agent 侧仍是文本')
    assert.ok(Buffer.byteLength(first.lines[0], 'utf8') <= PAGE_BYTE_BUDGET, '文本不超预算')
    const cut = first.truncated[0]
    assert.equal(cut.totalBytes, huge.length, 'totalBytes 是整行的源字节数')
    // 超长行是文件末行,它的行首在前面那一行之后
    assert.equal(cut.byteOffset, Buffer.byteLength(`${huge}
after
`), '这一行从超长行行首开始')
    assert.equal(first.atEnd, false, '本页含截短行时 atEnd 为假')

    // 用 nextByte + 同一代次续读:拿到这条超长行的后半段
    const second = await tool.execute({ action: 'log', runId: 'r-long', afterByte: first.nextByte, runSeq: first.runSeq, limitLines: 10 })
    assert.equal(second.ok, true, '续读游标合法')
    assert.equal(second.runSeq, first.runSeq, '代次不变')
    assert.ok(second.nextByte >= first.nextByte, '游标只往前走')
    assert.equal(second.lines.length, 1, '续读的仍是同一行,前半段被丢弃不重复给')
    assert.ok(second.lines[0].length > 900, '这一段是剩下的内容')
    assert.equal(second.nextByte, Buffer.byteLength(`${huge}\nafter\n${huge}`), '续读走到底:nextByte 到文件末尾')
    assert.equal(second.atEnd, true, '续读到文件末尾')
    assert.equal(second.firstLineByte, first.nextByte)
    assert.deepEqual(second.truncated, [])
    assert.equal(PAGE_BYTE_BUDGET, 256 * 1024)
    const edge = await tool.execute({ action: 'log', runId: 'r-long', runSeq: first.runSeq, beforeLine: first.firstLine })
    assert.equal(edge.ok, true)
    assert.ok(edge.windowStart, JSON.stringify({ ok: edge.ok, firstLine: edge.firstLine, code: edge.code }))
    const start = await tool.execute({ action: 'log', runId: 'r-long', runSeq: first.runSeq, afterByte: edge.windowStart.byte })
    assert.equal(start.firstLineByte, edge.windowStart.byte)
    assert.equal(start.atEnd, false)
    // 窗口回退到 after 的行首，超长的下一行必须独占另一页。
    assert.deepEqual(start.lines, ['after'])
    assert.deepEqual(start.truncated, [])
    assert.equal(start.nextByte, cut.byteOffset)
    const next = await tool.execute({ action: 'log', runId: 'r-long', runSeq: first.runSeq, afterByte: start.nextByte })
    assert.equal(next.ok, true)
    assert.equal(next.lines.length, 1)
    assert.deepEqual(next.truncated, [cut])
    assert.equal(next.nextByte, first.nextByte)
    for (let n = 0; n < 2; n++) {
      const prior = await tool.execute({ action: 'log', runId: 'r-long', runSeq: first.runSeq, beforeLine: edge.windowStart.line })
      assert.equal(prior.ok, true)
      assert.equal(prior.atEnd, true)
      assert.deepEqual(prior.lines, [])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工具 log:末行是短行时先给短末行,不越过它去读超长行', async () => {
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { createService, logPathIn } = await import('../src/lib/service.mjs')
  const { PAGE_BYTE_BUDGET } = await import('../src/lib/log-reader.mjs')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-tail-'))
  try {
    const logFile = logPathIn(dir, 'w', 'c3')
    await mkdir(dirname(logFile), { recursive: true })
    const huge = 'z'.repeat(PAGE_BYTE_BUDGET + 1000)
    // 超长行在前面,末行是短行
    await writeFile(logFile, `${huge}\nafter\n`)

    const service = createService({
      dataDir: dir,
      spawnProcess: () => {
        throw new Error('本用例不拉进程')
      },
      loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    })
    await service.init()
    service.store.replace({
      runId: 'r-tail',
      runSeq: 1,
      workspace: 'w',
      configId: 'c3',
      cleared: true,
      state: 'exited',
      status: 'exited',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const tool = createTool({ call: (action, args, exec) => service.runAction(action, args, exec) })

    const page = await tool.execute({ action: 'log', runId: 'r-tail', limitLines: 10 })
    assert.equal(page.ok, true)
    assert.equal(page.lines[page.lines.length - 1], 'after', '末行原样给出')
    assert.equal(page.truncated.length, 0, '短末行没有被截短')
    assert.equal(page.atEnd, true, '已经到底')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
