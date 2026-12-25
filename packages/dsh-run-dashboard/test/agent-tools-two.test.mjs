// 注入式 AI 工具:严格两个工具(运行程序 / 配置);两者均用 action + URL 参数格式的
// params 可变参数 + data 结构化载荷(配置工具),不再使用 url/目标地址语义。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  CONFIG_TOOL_NAME,
  CONFIG_TOOL_ACTIONS,
  DATA_PARAM,
  MAX_PARAMS,
  MAX_TOOLS,
  PARAMS_PARAM,
  RUN_TOOL_ACTIONS,
  TOOL_NAME,
  TOOL_NAMES,
  createActionTools,
  registerTool,
} from '../src/tool.mjs'
import { ACTIONS } from '../src/lib/toolface.mjs'

const noopCall = async () => ({ ok: true })
const toolsOf = () => createActionTools({ call: noopCall })
const flattenProps = (entries) => entries.flatMap(([name, prop]) => [name, ...flattenProps(Object.entries(prop.properties ?? {}))])

test('工具注入:严格两个工具,分别以 action + params + data 组织,参数不超过 7 且无 url 目标参数', () => {
  const tools = toolsOf()
  assert.equal(MAX_TOOLS, 2)
  assert.equal(MAX_PARAMS, 7)
  assert.equal(tools.length, MAX_TOOLS, '只能注入两个工具')
  assert.deepEqual(tools.map((tool) => tool.name), [...TOOL_NAMES])
  assert.equal(tools[0].name, TOOL_NAME)
  assert.equal(tools[1].name, CONFIG_TOOL_NAME)
  for (const tool of tools) {
    assert.equal(tool.deferLoading, true, '两个工具都默认折叠')
    const properties = tool.parameters.properties
    const names = Object.keys(properties)
    assert.ok(names.length <= MAX_PARAMS, `${tool.name} 顶层参数 ${names.length} 超过 ${MAX_PARAMS}`)
    assert.ok(flattenProps(Object.entries(properties)).length <= MAX_PARAMS, `${tool.name} 递归参数也不得超过 ${MAX_PARAMS}`)
    assert.deepEqual(tool.parameters.required, ['action'], `${tool.name} 只要求 action 必填`)
    assert.equal(properties.action.type, 'string')
    assert.equal(properties.action.enum.includes('help'), true)
    assert.ok(names.includes('action'))
    assert.ok(names.includes(PARAMS_PARAM), `${tool.name} 缺 URL 参数格式可变参数 params`)
    assert.equal(properties[PARAMS_PARAM].type, 'string')
    assert.match(properties[PARAMS_PARAM].description, /URL 参数格式|URLSearchParams/)
    assert.match(properties[PARAMS_PARAM].description, /key=value/)
    assert.equal('url' in properties, false, '不得再暴露 url 目标地址参数')
    const urlLike = names.filter((name) => /url|查询串|参数格式/i.test(`${name} ${properties[name].description ?? ''}`))
    assert.deepEqual(urlLike, [PARAMS_PARAM], `${tool.name} 只能有一个 URL 参数格式可变参数`)
    const assertNoJson = (entries) => {
      for (const [name, prop] of entries) {
        assert.notEqual(prop.type, 'json', `${tool.name}.${name} 不得再用无约束的 json 类型`)
        assertNoJson(Object.entries(prop.properties ?? {}))
      }
    }
    assertNoJson(Object.entries(properties))
  }
  const run = tools[0]
  const config = tools[1]
  assert.ok(Object.keys(run.parameters.properties).includes('configId'))
  assert.ok(Object.keys(run.parameters.properties).includes('runId'))
  assert.equal(Object.keys(run.parameters.properties).includes(DATA_PARAM), false, '运行工具没有结构化 data 载荷')
  assert.ok(Object.keys(config.parameters.properties).includes('configId'))
  assert.ok(Object.keys(config.parameters.properties).includes(DATA_PARAM))
  assert.equal(config.parameters.properties[DATA_PARAM].type, 'object')
  assert.equal(config.parameters.properties[DATA_PARAM].additionalProperties, true)
  assert.match(config.parameters.properties[DATA_PARAM].description, /config\.save|配置内容/)
  assert.equal('configuration' in config.parameters.properties, false, '配置内容统一用 data 承载')

  assert.ok(RUN_TOOL_ACTIONS.includes('start'))
  assert.ok(RUN_TOOL_ACTIONS.includes('stop'))
  assert.ok(RUN_TOOL_ACTIONS.includes('restart'))
  assert.ok(RUN_TOOL_ACTIONS.includes('log'))
  assert.ok(CONFIG_TOOL_ACTIONS.includes('config.save'))
  assert.ok(CONFIG_TOOL_ACTIONS.includes('config.delete'))
  assert.ok(CONFIG_TOOL_ACTIONS.includes('config.duplicate'))
  assert.ok(CONFIG_TOOL_ACTIONS.includes('sdks'))
  assert.ok(CONFIG_TOOL_ACTIONS.includes('environments'))
  assert.equal(RUN_TOOL_ACTIONS.some((action) => action.startsWith('config.')), false, '运行工具不混入配置动作')
  assert.equal(CONFIG_TOOL_ACTIONS.some((action) => ['start', 'stop', 'restart', 'log', 'run.clear', 'run.abandon'].includes(action)), false, '配置工具不混入程序启停与运行记录动作')
  const covered = new Set([...run.parameters.properties.action.enum, ...config.parameters.properties.action.enum])
  for (const action of ACTIONS) assert.ok(covered.has(action), `旧动作 ${action} 不能省略`)
  assert.match(run.description, /运行程序|运行/)
  assert.match(config.description, /配置/)
})

test('params:URL 参数格式可变参数按 URLSearchParams 解析并做白名单、重复、编码与类型校验', async () => {
  const calls = []
  const make = () => createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  const [, config] = make()
  const run = make()[0]
  const exec = {}
  const lastArgs = () => calls.at(-1)[1]

  // 百分号编码与 + 解码;值中的 & / = 经编码后仍是单个值
  await run.execute({ action: 'start', params: 'configId=svc%20a' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'svc a' })
  await run.execute({ action: 'log', runId: 'r1', params: 'afterByte=0&limitLines=100&runSeq=2' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', afterByte: 0, limitLines: 100, runSeq: 2 })
  await run.execute({ action: 'start', params: '?configId=leading-question' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'leading-question' })
  await run.execute({ action: 'stop', runId: 'r1', params: 'force=true' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', force: true })
  await run.execute({ action: 'run.clear', runId: 'r1', params: 'confirm=true' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', confirm: true })

  // 顶层与 params 的同名字段只能二选一
  const duplicatedTop = await run.execute({ action: 'start', configId: 'top', params: 'configId=q' }, exec)
  assert.deepEqual([duplicatedTop.ok, duplicatedTop.code, duplicatedTop.parameter], [false, 'internal', 'configId'])
  const duplicatedQuery = await run.execute({ action: 'start', params: 'configId=a&configId=b' }, exec)
  assert.deepEqual([duplicatedQuery.ok, duplicatedQuery.code, duplicatedQuery.parameter], [false, 'internal', 'configId'])
  const unknown = await run.execute({ action: 'start', params: 'bogus=1' }, exec)
  assert.deepEqual([unknown.ok, unknown.code, unknown.parameter], [false, 'internal', 'bogus'])
  const malformed = await run.execute({ action: 'start', params: 'configId=%ZZ' }, exec)
  assert.equal(malformed.ok, false)
  assert.equal(malformed.parameter, PARAMS_PARAM)
  const malformedConfig = await config.execute({ action: 'scan', params: 'x=%ZZ' }, exec)
  assert.deepEqual([malformedConfig.ok, malformedConfig.code, malformedConfig.parameter], [false, 'config/invalid', PARAMS_PARAM])

  // 类型错误交给原有 validateArgs 的域与顺序:缺必填先于可选类型错误
  const intError = await run.execute({ action: 'log', runId: 'r1', params: 'limitLines=abc' }, exec)
  assert.deepEqual([intError.ok, intError.code, intError.parameter], [false, 'log/invalid-argument', 'limitLines'])
  const boolError = await run.execute({ action: 'stop', runId: 'r1', params: 'force=yes' }, exec)
  assert.deepEqual([boolError.ok, boolError.code, boolError.parameter], [false, 'run/invalid', 'force'])
  const missingFirst = await run.execute({ action: 'stop', params: 'force=yes' }, exec)
  assert.deepEqual([missingFirst.ok, missingFirst.code, missingFirst.parameter], [false, 'run/invalid', 'runId'])

  // 空 params 等价于不传;未知顶层参数仍按 internal 拒绝
  const before = calls.length
  await run.execute({ action: 'list', params: '' }, exec)
  assert.equal(calls.length, before + 1)
  assert.deepEqual(lastArgs(), {})
  const unknownTop = await run.execute({ action: 'list', runId: 'r1' }, exec)
  assert.deepEqual([unknownTop.ok, unknownTop.code, unknownTop.parameter], [false, 'internal', 'runId'])
  const oldOptions = await run.execute({ action: 'stop', runId: 'r1', options: { force: true } }, exec)
  assert.deepEqual([oldOptions.ok, oldOptions.code, oldOptions.parameter], [false, 'internal', 'options'])

  // 配置工具:params 承载 expectedRevision/label/configId;配置对象走 data
  await config.execute({ action: 'config.save', data: { label: 'svc' }, params: 'expectedRevision=3' }, exec)
  assert.deepEqual(lastArgs(), { configuration: { label: 'svc' }, expectedRevision: 3 })
  await config.execute({ action: 'config.delete', configId: 'c1', params: 'expectedRevision=4' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'c1', expectedRevision: 4 })
  await config.execute({ action: 'config.duplicate', params: 'configId=c1&label=copy%20one' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'c1', label: 'copy one' })
  const missingData = await config.execute({ action: 'config.save', params: 'expectedRevision=3' }, exec)
  assert.deepEqual([missingData.ok, missingData.code, missingData.parameter], [false, 'config/invalid', 'data'])
  const wrongDataAction = await config.execute({ action: 'config.delete', configId: 'c1', data: {} }, exec)
  assert.deepEqual([wrongDataAction.ok, wrongDataAction.code, wrongDataAction.parameter], [false, 'internal', 'data'])
  const badRevision = await config.execute({ action: 'config.save', data: {}, params: 'expectedRevision=abc' }, exec)
  assert.deepEqual([badRevision.ok, badRevision.code, badRevision.parameter], [false, 'config/invalid', 'expectedRevision'])
  assert.equal(calls.length, before + 4, '校验失败不能进入业务层')
})

test('运行程序工具:action 经 params 分发,options 旧入口移除,log 保持 Agent 投影', async () => {
  const calls = []
  const run = createActionTools({
    call: async (...args) => {
      calls.push(args)
      if (args[0] === 'log') {
        return {
          ok: true,
          runId: 'r1',
          runSeq: 2,
          cleared: false,
          totalLines: 2,
          totalBytes: 20,
          lines: [{ line: 1, text: 'alpha' }, { line: 2, text: 'beta' }],
          firstLine: 1,
          firstLineByte: 0,
          nextByte: 10,
          atEnd: true,
        }
      }
      return { ok: true, action: args[0] }
    },
  })[0]
  const exec = { signal: null }

  await run.execute({ action: 'start', configId: 'c1' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['start', { configId: 'c1' }])
  assert.equal(calls.at(-1).length, 3, '不再传目标地址对象')
  assert.equal(calls.at(-1)[2], exec)

  await run.execute({ action: 'restart', runId: 'r1' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['restart', { runId: 'r1' }])
  await run.execute({ action: 'scan' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['scan', {}])
  await run.execute({ action: 'sdks' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['sdks', {}])
  await run.execute({ action: 'environments' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['environments', {}])
  await run.execute({ action: 'run.clear', runId: 'r1', params: 'confirm=true' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['run.clear', { runId: 'r1', confirm: true }])
  await run.execute({ action: 'run.abandon', runId: 'r1', params: 'confirm=true' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['run.abandon', { runId: 'r1', confirm: true }])

  const logged = await run.execute({ action: 'log', params: 'runId=r1&afterByte=0&limitLines=100&runSeq=2' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['log', { runId: 'r1', afterByte: 0, limitLines: 100, runSeq: 2 }])
  assert.deepEqual(logged.lines, ['alpha', 'beta'], 'log 保持 Agent 行文本投影')
  assert.equal(logged.nextByte, 10)
  assert.equal(logged.truncated, undefined, '投影键集合不额外加字段')

  const help = await run.execute({ action: 'help' }, {})
  assert.ok(Array.isArray(help.actions))
  assert.ok(help.actions.every((row) => RUN_TOOL_ACTIONS.includes(row.name)))
  assert.ok(help.examples.some((example) => typeof example.args?.params === 'string' && example.args.params.includes('=')))
  assert.ok(help.parameters.includes(PARAMS_PARAM))
  assert.ok(!help.parameters.includes('url'))
})

test('运行程序工具:缺必填、未知动作与非法参数均不转调业务层', async () => {
  let calls = 0
  const run = createActionTools({ call: async () => { calls++; return { ok: true } } })[0]
  const missingStart = await run.execute({ action: 'start' }, {})
  assert.deepEqual([missingStart.ok, missingStart.code, missingStart.parameter], [false, 'run/invalid', 'configId'])
  const missingStop = await run.execute({ action: 'stop' }, {})
  assert.deepEqual([missingStop.ok, missingStop.code, missingStop.parameter], [false, 'run/invalid', 'runId'])
  const missingLog = await run.execute({ action: 'log', params: 'limitLines=0' }, {})
  assert.deepEqual([missingLog.ok, missingLog.code, missingLog.parameter], [false, 'log/invalid-argument', 'runId'])
  assert.equal(calls, 0, '校验失败不能进入业务层')
  await assert.rejects(() => run.execute({ action: 'config.save', data: {} }, {}), ToolArgsError, '配置动作不属于运行工具')
  await assert.rejects(() => run.execute({ action: 'drop' }, {}), ToolArgsError, '非法 action 由宿主枚举拒绝')
})

test('配置工具:仅配置动作分发,data 承载配置对象,params 承载可变标量参数', async () => {
  const calls = []
  const config = createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true, action: args[0] }
    },
  })[1]
  const exec = {}
  const last = () => calls.at(-1)

  await config.execute({ action: 'config.save', data: { label: 'svc' }, params: 'expectedRevision=3' }, exec)
  assert.deepEqual(last().slice(0, 2), ['config.save', { configuration: { label: 'svc' }, expectedRevision: 3 }])
  assert.equal(last().length, 3)
  await config.execute({ action: 'config.delete', configId: 'c1', params: 'expectedRevision=4' }, exec)
  assert.deepEqual(last().slice(0, 2), ['config.delete', { configId: 'c1', expectedRevision: 4 }])
  await config.execute({ action: 'config.duplicate', configId: 'c1', params: 'label=copy' }, exec)
  assert.deepEqual(last().slice(0, 2), ['config.duplicate', { configId: 'c1', label: 'copy' }])
  await config.execute({ action: 'scan' }, exec)
  assert.deepEqual(last().slice(0, 2), ['scan', {}])
  await config.execute({ action: 'sdks' }, exec)
  assert.deepEqual(last().slice(0, 2), ['sdks', {}])
  await config.execute({ action: 'environments' }, exec)
  assert.deepEqual(last().slice(0, 2), ['environments', {}])

  const count = calls.length
  const help = await config.execute({ action: 'help' }, exec)
  assert.equal(calls.length, count, 'help 不转调业务层')
  assert.ok(Array.isArray(help.actions))
  assert.ok(help.actions.every((row) => CONFIG_TOOL_ACTIONS.includes(row.name)))
  assert.ok(help.actions.some((row) => row.name === 'config.save'))
  assert.ok(help.examples.some((example) => example.action === 'config.save' && example.args?.data !== undefined))
  assert.ok(help.parameters.includes(DATA_PARAM))
  assert.ok(help.parameters.includes(PARAMS_PARAM))

  const missing = await config.execute({ action: 'config.save' }, exec)
  assert.deepEqual([missing.ok, missing.code, missing.parameter], [false, 'config/invalid', 'data'])
  const unknown = await config.execute({ action: 'scan', bogus: 1 }, exec)
  assert.deepEqual([unknown.ok, unknown.code, unknown.parameter], [false, 'internal', 'bogus'])
  const badParams = await config.execute({ action: 'scan', params: 'configId=c1' }, exec)
  assert.deepEqual([badParams.ok, badParams.code, badParams.parameter], [false, 'internal', 'configId'])
  assert.equal(calls.length, count, '校验失败不能进入业务层')
  await assert.rejects(() => config.execute({ action: 'start' }, {}), ToolArgsError, '运行动作不属于配置工具')
})

test('注册:使用 ctx.inject 只注册两个工具,注销时两者一起撤下', () => {
  const registered = new Map()
  let injectedDeps = null
  const ctx = {
    inject(deps, callback) {
      injectedDeps = deps
      callback({
        tools: {
          register(tool) {
            registered.set(tool.name, tool)
            return () => { registered.delete(tool.name) }
          },
        },
      })
    },
    get() {
      throw new Error('有 inject 时不得绕过注入直接取 tools')
    },
  }
  const dispose = registerTool(ctx, { call: noopCall })
  assert.deepEqual(injectedDeps, ['tools'])
  assert.deepEqual([...registered.keys()].sort(), [...TOOL_NAMES].sort())
  assert.equal(registered.size, 2)
  dispose()
  assert.equal(registered.size, 0)
  dispose()
  assert.equal(registered.size, 0, '注销必须幂等')
})

test('注册:第二个工具注册失败时回滚第一个,不留半套', () => {
  const registered = new Set()
  const ctx = {
    inject(_deps, callback) {
      callback({
        tools: {
          register(tool) {
            if (registered.size >= 1) throw new Error('宿主拒绝第二个工具')
            registered.add(tool.name)
            return () => { registered.delete(tool.name) }
          },
        },
      })
    },
  }
  assert.doesNotThrow(() => registerTool(ctx, { call: noopCall }))
  assert.equal(registered.size, 0, '第一个工具必须回滚')
})

test('注册:轻夹具缺 inject 时经 get 注册两个工具,缺 tools 时干净跳过', () => {
  const registered = new Map()
  const ctx = {
    get(key) {
      return key === 'tools'
        ? { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } }
        : undefined
    },
  }
  const dispose = registerTool(ctx, { call: noopCall })
  assert.deepEqual([...registered.keys()].sort(), [...TOOL_NAMES].sort())
  dispose()
  assert.equal(registered.size, 0)
  const empty = registerTool({ get: () => undefined }, { call: noopCall })
  assert.equal(typeof empty, 'function')
  assert.doesNotThrow(() => empty())
})
