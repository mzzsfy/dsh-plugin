// 注入式 AI 工具:严格两个工具（runner_run / runner_config），顶层只保留通用槽位
// action / id / query / data（data 只用于 exec 与配置写负载），动作参数由 query 白名单或 data 负载承载。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  CONFIG_TOOL_NAME,
  CONFIG_TOOL_ACTIONS,
  DATA_PARAM,
  MAX_PARAMS,
  MAX_TOOLS,
  QUERY_PARAM,
  RUN_TOOL_ACTIONS,
  TOOL_NAME,
  TOOL_NAMES,
  createActionTools,
  registerTool,
} from '../src/tool.mjs'

const noopCall = async () => ({ ok: true })
const toolsOf = () => createActionTools({ call: noopCall })
const flattenProps = (entries) => entries.flatMap(([name, prop]) => [name, ...flattenProps(Object.entries(prop.properties ?? {}))])

test('工具注入:严格两个工具 runner_run / runner_config,顶层只保留通用槽位', () => {
  const tools = toolsOf()
  assert.equal(MAX_TOOLS, 2)
  assert.equal(MAX_PARAMS, 7)
  assert.equal(tools.length, MAX_TOOLS, '只能注入两个工具')
  assert.deepEqual(tools.map((tool) => tool.name), [...TOOL_NAMES])
  assert.deepEqual(TOOL_NAMES, ['runner_run', 'runner_config'])
  assert.equal(TOOL_NAME, 'runner_run')
  assert.equal(CONFIG_TOOL_NAME, 'runner_config')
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
    assert.equal(properties.id.type, 'string')
    assert.equal(properties[QUERY_PARAM].type, 'string')
    assert.match(properties[QUERY_PARAM].description, /URLSearchParams/)
    assert.match(properties[QUERY_PARAM].description, /key=value/)
    for (const removed of ['params', 'configId', 'runId', 'force', 'confirm', 'expectedRevision', 'label', 'target', 'options', 'configuration', 'url']) {
      assert.equal(removed in properties, false, `${tool.name} 不得暴露旧字段 ${removed}`)
    }
    for (const [name, prop] of Object.entries(properties)) {
      assert.notEqual(prop.type, 'json', `${tool.name}.${name} 不得使用无约束 json 类型`)
    }
  }
  const run = tools[0]
  const config = tools[1]
  assert.deepEqual(Object.keys(run.parameters.properties), ['action', 'id', QUERY_PARAM, DATA_PARAM])
  assert.deepEqual(Object.keys(config.parameters.properties), ['action', 'id', QUERY_PARAM, DATA_PARAM])
  assert.equal(run.parameters.properties[DATA_PARAM].type, 'object')
  assert.equal(run.parameters.properties[DATA_PARAM].additionalProperties, true)
  assert.match(run.parameters.properties[DATA_PARAM].description, /exec/)
  assert.match(run.parameters.properties[DATA_PARAM].description, /不保存配置/)
  assert.equal(config.parameters.properties[DATA_PARAM].type, 'object')
  assert.equal(config.parameters.properties[DATA_PARAM].additionalProperties, true)
  assert.match(config.parameters.properties[DATA_PARAM].description, /config\.save|配置内容/)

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
  assert.deepEqual(run.parameters.properties.action.enum, RUN_TOOL_ACTIONS)
  assert.deepEqual(config.parameters.properties.action.enum, CONFIG_TOOL_ACTIONS)
  assert.match(run.description, /运行/)
  assert.match(config.description, /配置/)
})

test('运行工具:query 按动作白名单解析，id 映射到目标，只读动作输出有界参数', async () => {
  const calls = []
  const run = createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })[0]
  const exec = {}
  const lastArgs = () => calls.at(-1)[1]

  await run.execute({ action: 'start', id: 'my service' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'my service' })
  await run.execute({ action: 'stop', id: 'r1', query: 'force=true' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', force: true })
  await run.execute({ action: 'restart', id: 'r1' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1' })
  await run.execute({ action: 'run.clear', id: 'r1', query: 'confirm=true' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', confirm: true })
  await run.execute({ action: 'run.abandon', id: 'r1', query: 'confirm=true' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', confirm: true })

  await run.execute({ action: 'log', id: 'r1', query: 'afterByte=0&limitLines=100&runSeq=2' }, exec)
  assert.deepEqual(lastArgs(), { runId: 'r1', afterByte: 0, limitLines: 100, runSeq: 2 })

  await run.execute({ action: 'list' }, exec)
  assert.deepEqual(lastArgs(), { limit: 20, offset: 0 })
  await run.execute({ action: 'list', query: 'state=running&configId=c1&lang=go&limit=5&offset=10' }, exec)
  assert.deepEqual(lastArgs(), { state: 'running', configId: 'c1', lang: 'go', limit: 5, offset: 10 })

  await run.execute({ action: 'scan', query: 'part=configs&group=web&lang=go&limit=5&offset=10' }, exec)
  assert.deepEqual(lastArgs(), { part: 'configs', limit: 5, offset: 10, group: 'web', lang: 'go' })
  await run.execute({ action: 'scan', query: 'part=suggestions&lang=go&limit=5' }, exec)
  assert.deepEqual(lastArgs(), { part: 'suggestions', limit: 5, offset: 0, lang: 'go' })
  await run.execute({ action: 'scan' }, exec)
  assert.deepEqual(lastArgs(), { part: 'summary' })

  await run.execute({ action: 'sdks' }, exec)
  assert.deepEqual(lastArgs(), { limit: 20, offset: 0 })
  await run.execute({ action: 'sdks', query: 'type=node&source=manual&available=true&limit=5&offset=10' }, exec)
  assert.deepEqual(lastArgs(), { type: 'node', source: 'manual', available: true, limit: 5, offset: 10 })

  await run.execute({ action: 'environments' }, exec)
  assert.deepEqual(lastArgs(), { section: 'summary' })
  await run.execute({ action: 'environments', query: 'section=remote&limit=5&offset=10' }, exec)
  assert.deepEqual(lastArgs(), { section: 'remote', limit: 5, offset: 10 })
  await run.execute({ action: 'environments', query: 'section=wsl' }, exec)
  assert.deepEqual(lastArgs(), { section: 'wsl' })
})

test('运行工具:query 的未知字段、重复字段、非法格式与取值全部先于业务层拒绝', async () => {
  let calls = 0
  const run = createActionTools({ call: async () => { calls++; return { ok: true } } })[0]
  const exec = {}
  const reject = async (args, expected) => {
    const result = await run.execute(args, exec)
    assert.deepEqual([result.ok, result.code, result.parameter], [false, ...expected], JSON.stringify(args))
  }

  await reject({ action: 'start', params: 'id=svc' }, ['internal', 'params'])
  await reject({ action: 'start', configId: 'svc' }, ['internal', 'configId'])
  await reject({ action: 'stop', id: 'r1', force: true }, ['internal', 'force'])
  await reject({ action: 'list', query: 'bogus=1' }, ['internal', 'bogus'])
  for (const key of ['constructor', '__proto__', 'toString']) await reject({ action: 'list', query: `${key}=1` }, ['internal', key])
  await reject({ action: 'start', id: '  ' }, ['run/invalid', 'id'])
  await reject({ action: 'run.abandon', id: 'r', query: 'confirm=yes' }, ['run/invalid', 'confirm'])
  await reject({ action: 'list', query: 'limit=1&limit=2' }, ['internal', 'limit'])
  await reject({ action: 'list', query: 'state=%ZZ' }, ['run/invalid', QUERY_PARAM])
  await reject({ action: 'list', query: 'state=bogus' }, ['run/invalid', 'state'])
  await reject({ action: 'list', query: 'lang=go lang' }, ['run/invalid', 'lang'])
  await reject({ action: 'list', query: 'limit=0' }, ['run/invalid', 'limit'])
  await reject({ action: 'list', query: 'limit=101' }, ['run/invalid', 'limit'])
  await reject({ action: 'list', query: 'offset=-1' }, ['run/invalid', 'offset'])
  await reject({ action: 'log', id: 'r1', query: 'limitLines=abc' }, ['log/invalid-argument', 'limitLines'])
  await reject({ action: 'stop', id: 'r1', query: 'force=yes' }, ['run/invalid', 'force'])
  await reject({ action: 'scan', query: 'part=bogus' }, ['run/invalid', 'part'])
  await reject({ action: 'scan', query: 'part=configs&lang=go&lang=node' }, ['internal', 'lang'])
  await reject({ action: 'scan', query: 'part=summary&lang=go' }, ['run/invalid', 'lang'])
  await reject({ action: 'scan', query: 'part=groups&group=web' }, ['run/invalid', 'group'])
  await reject({ action: 'scan', query: 'part=suggestions&group=web' }, ['run/invalid', 'group'])
  await reject({ action: 'scan', query: 'part=groups&offset=999999999999999999999' }, ['run/invalid', 'offset'])
  await reject({ action: 'sdks', query: 'available=yes' }, ['run/invalid', 'available'])
  await reject({ action: 'sdks', query: 'limit=-1' }, ['run/invalid', 'limit'])
  await reject({ action: 'environments', query: 'section=bogus' }, ['run/invalid', 'section'])
  await reject({ action: 'environments', query: 'section=summary&limit=5' }, ['run/invalid', 'limit'])
  await reject({ action: 'environments', query: 'section=remote&limit=5&limit=6' }, ['internal', 'limit'])
  await reject({ action: 'environments', query: 'section=remote&offset=abc' }, ['run/invalid', 'offset'])
  await reject({ action: 'help', query: 'target=bogus' }, ['run/invalid', 'target'])
  await reject({ action: 'help', query: 'limit=5' }, ['internal', 'limit'])
  await reject({ action: 'help', id: 'start' }, ['internal', 'id'])
  await reject({ action: 'start' }, ['run/invalid', 'id'])
  await reject({ action: 'stop' }, ['run/invalid', 'id'])
  await reject({ action: 'stop', query: 'force=yes' }, ['run/invalid', 'id'])
  await reject({ action: 'log', query: 'limitLines=0' }, ['log/invalid-argument', 'id'])
  await reject({ action: 'start', id: '' }, ['run/invalid', 'id'])
  await reject({ action: 'restart', id: 'r1', query: 'limit=1' }, ['internal', 'limit'])
  await reject({ action: 'scan', data: {} }, ['internal', DATA_PARAM])
  assert.equal(calls, 0, '校验失败不能进入业务层')
  await assert.rejects(() => run.execute({ action: 'start', id: 7 }, exec), ToolArgsError)
  await assert.rejects(() => run.execute({ action: 'config.save', data: {}, id: 'c1' }, exec), ToolArgsError)
})

test('运行工具:log 输出保持 Agent 行文本投影', async () => {
  const run = createActionTools({
    call: async () => ({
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
    }),
  })[0]
  const logged = await run.execute({ action: 'log', id: 'r1', query: 'runSeq=2' }, {})
  assert.deepEqual(logged.lines, ['alpha', 'beta'])
  assert.equal(logged.nextByte, 10)
  assert.equal(Object.hasOwn(logged, 'truncated'), false)
})

test('注入提示：给出模式选择和按需查帮助的入口，不复述动作枚举', () => {
  const [run, config] = toolsOf()
  for (const tool of [run, config]) {
    assert.match(tool.description, /help.*target=/)
    assert.ok(!tool.description.includes(tool.parameters.properties.action.enum.join(' / ')))
    assert.match(tool.description, /当前会话工作区/)
  }
  assert.match(run.description, /已有.*scan.*part=configs.*start/)
  assert.match(run.description, /exec.*exitCode.*timedOut/)
  assert.match(config.description, /data\.configId/)
})

test('帮助：默认按模式给跨工具示例和动作索引，指定动作或 all 才展开字段', async () => {
  for (const tool of toolsOf()) {
    const render = async query => {
      const args = { action: 'help', ...(query ? { query } : {}) }
      const help = await tool.execute(args, {})
      return tool.output.render(args, help)[0].text
    }
    const overview = await render()
    const full = await render('target=all')
    for (const query of ['?', '&&', '   ']) assert.ok(await render(query) === overview, query)
    assert.match(overview, /使用模式/)
    assert.match(overview, /target=all/)
    assert.match(overview, /nextOffset.*offset/)
    assert.match(overview, /run-active.*runId/)
    assert.match(overview, /runner_config \{"action":"config.save".*\nrunner_run \{"action":"start","id":"<configId>"\}\nrunner_run \{"action":"log"/)
    assert.ok(overview.length < full.length, '总览不能展开完整参考')
    for (const action of tool.parameters.properties.action.enum) {
      assert.ok(overview.includes(action), action)
      const detail = await render(`target=${action}`)
      assert.ok(detail.includes(`"action":"${action}"`), action)
      assert.ok(full.includes(`"action":"${action}"`), action)
    }
    const detail = await render('target=scan')
    assert.match(detail, /suggestions.*lang/s)
    assert.doesNotMatch(detail, /cleanupFailures|run_in_background|timeoutMs|expectedRevision/)
  }
})

test('帮助：使用模式中的每一步和所有动作示例都能通过相应工具的实际校验', async () => {
  const tools = createActionTools({ call: async action => ({ ok: true, action }) })
  for (const tool of tools) {
    const help = await tool.execute({ action: 'help' }, {})
    assert.ok(help.modes?.length >= 3, tool.name)
    for (const { steps } of help.modes) {
      for (const { tool: name, args } of steps) {
        const receiver = tools.find(t => t.name === name)
        assert.ok(receiver, name)
        const result = await receiver.execute(args, {})
        assert.equal(result.action, args.action, JSON.stringify(result))
      }
    }
    for (const row of help.actions) for (const example of row.examples) {
      assert.equal(example.action, row.action)
      const result = await tool.execute(example, {})
      assert.equal(result.ok, true, JSON.stringify(result))
    }
  }
})

test('参数错误：给出对应 ID 来源、字段位置或正确工具，不进入业务层', async () => {
  const [run, config] = createActionTools({ call: () => assert.fail('错误调用不能执行') })
  for (const [tool, args, message] of [
    [run, { action: 'start' }, /scan.*part=configs.*configId/],
    [run, { action: 'log', runId: 'r1' }, /id.*list.*runId/],
    [config, { action: 'config.plan' }, /scan.*part=configs.*configId/],
    [config, { action: 'config.save', id: 'c1' }, /data\.configId/],
    [run, { action: 'help', query: ' target=config.save ' }, /runner_config.*target=config\.save/],
    [config, { action: 'help', query: ' target=log ' }, /runner_run.*target=log/],
    [run, { action: 'log', id: 'r1', query: 'limit=50' }, /target=log/],
  ]) {
    const error = await tool.execute(args, {})
    assert.equal(error.ok, false)
    assert.match(error.message, message)
  }
  for (const tool of [run, config]) {
    const result = await tool.execute({ action: 'help', query: 'target=scan&target=help' }, {})
    assert.equal(result.ok, false)
    assert.match(result.message, /重复/)
    assert.doesNotMatch(result.message, /runner_run|runner_config/)
  }
})

test('定向帮助：SDK 绑定、日志翻页、放弃管理均说明实际返回字段和边界', async () => {
  const [run, config] = toolsOf()
  for (const [tool, target, expected] of [
    [config, 'sdks', /items\[\]\.id.*data\.sdkId/],
    [config, 'config.delete', /删除.*已确认结束.*日志.*不停止.*进程/],
    [config, 'config.save', /绑定 sdkId.*实例.*targetId.*不生效/],
    [run, 'log', /nextByte.*afterByte.*firstLine.*beforeLine/],
    [run, 'run.abandon', /stop-unconfirmed-live.*进程可能仍在运行/],
    [config, 'config.save', /<syncConfigId>.*reference|reference.*<syncConfigId>/s],
  ]) {
    const args = { action: 'help', query: `target=${target}` }
    const text = tool.output.render(args, await tool.execute(args, {}))[0].text
    assert.match(text, expected)
  }
})

test('运行工具:help 携带 action 完整说明，target 选择单动作或 all', async () => {
  let calls = 0
  const run = createActionTools({ call: async () => { calls++; return { ok: true } } })[0]
  const all = await run.execute({ action: 'help' }, {})
  assert.equal(all.ok, true)
  assert.equal(all.tool, TOOL_NAME)
  assert.equal(all.target, 'all')
  assert.equal(calls, 0, 'help 不转调业务层')
  assert.deepEqual(all.actions.map((row) => row.action), [...RUN_TOOL_ACTIONS])
  for (const row of all.actions) {
    assert.equal(typeof row.description, 'string')
    assert.ok(row.description.length > 0, `${row.action} 必须有描述`)
    assert.equal(row.parameters.action.required, true)
    assert.equal(typeof row.parameters.query, 'object')
    assert.ok(Array.isArray(row.parameters.query.fields))
    assert.ok(Array.isArray(row.examples))
    assert.ok(row.examples.length > 0, `${row.action} 必须有示例`)
    assert.ok(Array.isArray(row.errors))
  }
  const list = all.actions.find((row) => row.action === 'list')
  assert.deepEqual(list.parameters.query.fields.map((field) => field.name), ['state', 'configId', 'lang', 'limit', 'offset'])
  assert.equal(list.parameters.id, null)
  const start = all.actions.find((row) => row.action === 'start')
  assert.equal(start.parameters.id.required, true)
  assert.equal(start.parameters.query.fields.length, 0)

  const one = await run.execute({ action: 'help', query: 'target=start' }, {})
  assert.equal(one.target, 'start')
  assert.deepEqual(one.actions.map((row) => row.action), ['start'])
  const explicitAll = await run.execute({ action: 'help', query: 'target=all' }, {})
  assert.equal(explicitAll.actions.length, RUN_TOOL_ACTIONS.length)
  assert.equal(calls, 0)
})

test('配置工具:data 承载写负载，id 映射配置目标，query 承载版本与只读筛选', async () => {
  const calls = []
  const config = createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })[1]
  const exec = {}
  const lastArgs = () => calls.at(-1)[1]

  await config.execute({ action: 'config.save', data: { configId: 'c1', label: 'svc' }, query: 'expectedRevision=3' }, exec)
  assert.deepEqual(lastArgs(), { configuration: { configId: 'c1', label: 'svc' }, expectedRevision: 3 })
  await config.execute({ action: 'config.delete', id: 'c1', query: 'expectedRevision=4' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'c1', expectedRevision: 4 })
  await config.execute({ action: 'config.duplicate', id: 'c1', data: { label: 'copy one' }, query: 'expectedRevision=2' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'c1', label: 'copy one', expectedRevision: 2 })
  await config.execute({ action: 'config.duplicate', id: 'c1' }, exec)
  assert.deepEqual(lastArgs(), { configId: 'c1' })

  await config.execute({ action: 'scan', query: 'part=configs&lang=go&limit=5' }, exec)
  assert.deepEqual(lastArgs(), { part: 'configs', limit: 5, offset: 0, lang: 'go' })
  await config.execute({ action: 'sdks', query: 'available=false&limit=5' }, exec)
  assert.deepEqual(lastArgs(), { available: false, limit: 5, offset: 0 })
  await config.execute({ action: 'environments', query: 'section=docker' }, exec)
  assert.deepEqual(lastArgs(), { section: 'docker' })
})

test('配置工具:非法 query、data 与目标字段先于业务层拒绝', async () => {
  let calls = 0
  const config = createActionTools({ call: async () => { calls++; return { ok: true } } })[1]
  const exec = {}
  const reject = async (args, expected) => {
    const result = await config.execute(args, exec)
    assert.deepEqual([result.ok, result.code, result.parameter], [false, ...expected], JSON.stringify(args))
  }

  await reject({ action: 'config.save' }, ['config/invalid', DATA_PARAM])
  for (const key of ['build', 'beforeRun']) {
    await reject({ action: 'config.save', data: { [key]: null, hooks: [] } }, ['config/invalid', `data.${key}`])
  }
  await reject({ action: 'config.save', data: {}, query: 'expectedRevision=abc' }, ['config/invalid', 'expectedRevision'])
  await reject({ action: 'config.save', data: { label: 'x' }, configId: 'c1' }, ['internal', 'configId'])
  await reject({ action: 'config.save', data: { label: 'x' }, params: 'expectedRevision=1' }, ['internal', 'params'])
  await reject({ action: 'config.save', data: { label: 'x' }, query: 'bogus=1' }, ['internal', 'bogus'])
  await reject({ action: 'config.save', data: { label: 'x' }, query: 'expectedRevision=1&expectedRevision=2' }, ['internal', 'expectedRevision'])
  await reject({ action: 'config.save', data: { label: 'x' }, query: 'expectedRevision=%ZZ' }, ['config/invalid', QUERY_PARAM])
  await reject({ action: 'config.save', data: { label: 'x' }, query: 'expectedRevision=-1' }, ['config/invalid', 'expectedRevision'])
  await reject({ action: 'config.delete', id: 'c1', data: {} }, ['internal', DATA_PARAM])
  await reject({ action: 'config.delete' }, ['config/invalid', 'id'])
  await reject({ action: 'config.duplicate', id: 'c1', data: { label: '' } }, ['config/invalid', 'data.label'])
  await reject({ action: 'config.duplicate', id: 'c1', data: { label: 7 } }, ['config/invalid', 'data.label'])
  await reject({ action: 'config.duplicate', id: 'c1', data: { name: 'copy' } }, ['config/invalid', 'data.name'])
  await reject({ action: 'config.delete', id: 'c1', query: 'label=copy' }, ['internal', 'label'])
  await reject({ action: 'scan', query: 'part=summary&lang=go' }, ['config/invalid', 'lang'])
  await reject({ action: 'sdks', query: 'available=1' }, ['config/invalid', 'available'])
  await reject({ action: 'environments', query: 'section=wsl&limit=5' }, ['config/invalid', 'limit'])
  await reject({ action: 'help', query: 'target=bogus' }, ['config/invalid', 'target'])
  await reject({ action: 'help', id: 'config.save' }, ['internal', 'id'])
  assert.equal(calls, 0, '校验失败不能进入业务层')
  await assert.rejects(() => config.execute({ action: 'config.save', data: null }, exec), ToolArgsError)
  await assert.rejects(() => config.execute({ action: 'start' }, {}), ToolArgsError, '运行动作不属于配置工具')
})

test('配置工具:help 返回配置动作详细说明且 data 槽位按动作给出', async () => {
  const config = createActionTools({ call: noopCall })[1]
  const all = await config.execute({ action: 'help' }, {})
  assert.equal(all.target, 'all')
  assert.deepEqual(all.actions.map((row) => row.action), [...CONFIG_TOOL_ACTIONS])
  const save = all.actions.find((row) => row.action === 'config.save')
  assert.equal(save.parameters.data.required, true)
  assert.equal(save.parameters.id, null)
  assert.deepEqual(save.parameters.query.fields.map((field) => field.name), ['expectedRevision'])
  const duplicate = all.actions.find((row) => row.action === 'config.duplicate')
  assert.equal(duplicate.parameters.id.required, true)
  assert.equal(duplicate.parameters.data.required, false)
  const one = await config.execute({ action: 'help', query: 'target=config.save' }, {})
  assert.deepEqual(one.actions.map((row) => row.action), ['config.save'])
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
