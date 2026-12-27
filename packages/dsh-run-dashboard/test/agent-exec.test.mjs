// AI 工具契约:添加配置到启动的提示词说明,以及 runner_run.exec 的 data 槽位。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { CONFIG_TOOL_ACTIONS, DATA_PARAM, RUN_TOOL_ACTIONS, createActionTools } from '../src/tool.mjs'

const toolsOf = () => createActionTools({ call: async () => ({ ok: true }) })

test('工具描述:添加配置到启动的完整流程与一次性命令都有明确说明', () => {
  const [run, config] = toolsOf()
  for (const word of ['exec', 'runner_config', 'config.save', 'label', 'command', 'start', 'config.configId', 'runId', 'log']) {
    assert.match(run.description, new RegExp(word.replace('.', '\\.')), `runner_run 描述缺少 ${word}`)
  }
  for (const word of ['config.save', 'label', 'command', 'args', 'configId', 'runner_run', 'start', 'runId', 'log']) {
    assert.match(config.description, new RegExp(word.replace('.', '\\.')), `runner_config 描述缺少 ${word}`)
  }
  assert.match(run.parameters.properties[DATA_PARAM].description, /exec/)
  assert.match(config.parameters.properties[DATA_PARAM].description, /label/)
  assert.match(config.parameters.properties[DATA_PARAM].description, /command/)
})

test('描述与帮助:长期或常驻任务优先 runner_run,避开 shell 的 run_in_background 后台运行参数', async () => {
  const [run, config] = toolsOf()
  {
    const { description } = run
    assert.match(description, /长期或常驻/)
    assert.match(description, /runner_run/)
    assert.match(description, /shell 工具的 run_in_background 后台运行参数/)
    assert.doesNotMatch(description, /nohup|后台任务/)
    assert.match(description, /(一次性|执行一次)[\s\S]*exec|exec[\s\S]*(一次性|执行一次)/)
    assert.match(description, /config\.save[\s\S]*start[\s\S]*log/)
  }
  assert.doesNotMatch(config.description, /run_in_background|长期或常驻/)
  const [runHelp, configHelp, execHelp, startHelp, saveHelp] = await Promise.all([
    run.execute({ action: 'help' }, {}),
    config.execute({ action: 'help' }, {}),
    run.execute({ action: 'help', query: 'target=exec' }, {}),
    run.execute({ action: 'help', query: 'target=start' }, {}),
    config.execute({ action: 'help', query: 'target=config.save' }, {}),
  ])
  {
    const notes = runHelp.notes.join('\n')
    assert.match(notes, /长期或常驻[\s\S]*runner_run[\s\S]*shell 工具的 run_in_background 后台运行参数/)
    assert.doesNotMatch(notes, /nohup|后台任务/)
    assert.match(notes, /(一次性|执行一次)[\s\S]*exec/)
    assert.match(notes, /config\.save[\s\S]*start[\s\S]*log/)
  }
  assert.doesNotMatch(configHelp.notes.join('\n'), /run_in_background|长期或常驻/)
  assert.match(execHelp.actions[0].description, /仅用于一次性命令/)
  assert.match(execHelp.actions[0].description, /长期或常驻/)
  assert.match(execHelp.actions[0].description, /shell 工具的 run_in_background 后台运行参数/)
  assert.match(startHelp.actions[0].description, /长期或常驻/)
  assert.match(startHelp.actions[0].description, /shell 工具的 run_in_background 后台运行参数/)
  assert.match(startHelp.actions[0].description, /config\.save[\s\S]*log/)
  assert.doesNotMatch(saveHelp.actions[0].description, /run_in_background|长期或常驻/)
})

test('配置工具说明使用现行参数名，按 scan 返回的组名精确筛选', async () => {
  const [, tool] = toolsOf()
  assert.match(tool.description, /data/)
  assert.match(tool.description, /configId/)
  assert.match(tool.description, /runId/)
  const help = await tool.execute({ action: 'help' }, {})
  for (const text of [tool.description, help.notes.join('')]) {
    assert.match(text, /by-ai.*大小写.*复用/)
    assert.match(text, /scan 精确筛选/)
    assert.doesNotMatch(text, /configuration/)
  }
})

test('exec 帮助区分临时 runId 和持久记录，日志和清理示例传递正确参数', async () => {
  const call = async (action, { runId, confirm }) => ({ action, runId, confirm })
  const [run, config] = createActionTools({ call })
  const help = await run.execute({ action: 'help' }, {})
  const configHelp = await config.execute({ action: 'help' }, {})
  const row = action => help.actions.find(item => item.action === action)
  const splitDocs = [run.description, config.description, row('exec').description, help.notes.join(''), configHelp.notes.join('')]
  for (const text of splitDocs) {
    assert.match(text, /by-ai-once/)
    assert.match(text, /不保存配置.*不产生持久运行记录/)
    assert.match(text, /exec 成功返回临时 runId.*log.*结束.*run\.clear.*confirm=true/)
    assert.match(text, /临时 runId.*stop/)
    assert.match(text, /宿主重启.*临时任务.*日志文件/)
  }
  for (const text of splitDocs) assert.match(text, /临时 runId.*log.*id=runId.*run\.clear.*id=runId.*query=confirm=true/)
  assert.match(row('exec').description, /\brunId\b/)
  assert.match(row('stop').parameters.id.description, /exec.*临时 runId/)
  assert.match(row('list').description, /当前工作区.*未确认.*临时任务/)
  assert.match(row('restart').description, /previousRunId.*新 runId/)
  assert.match(run.description, /restart.*previousRunId.*新 runId/)
  assert.match(row('log').parameters.id.description, /exec.*临时 runId/)
  assert.match(row('run.clear').description, /结束.*confirm=true.*删除.*临时任务.*日志文件/)
  const runId = 'temporary-run'
  for (const action of ['log', 'stop', 'run.clear']) {
    const example = row(action).examples[0]
    const expected = { action, runId, confirm: action === 'run.clear' ? true : undefined }
    assert.deepEqual(await run.execute({ ...example, id: runId }, {}), expected)
  }
})

test('动作分工:exec 属于运行工具,配置工具不混入', () => {
  assert.equal(RUN_TOOL_ACTIONS.includes('exec'), true)
  assert.equal(CONFIG_TOOL_ACTIONS.includes('exec'), false)
})

test('help: config.save 列出必填字段与跨工具后续步骤', async () => {
  const [, config] = toolsOf()
  const help = await config.execute({ action: 'help', query: 'target=config.save' }, {})
  assert.equal(help.ok, true, JSON.stringify(help))
  const row = help.actions[0]
  assert.equal(row.action, 'config.save')
  assert.equal(row.parameters.data.required, true)
  assert.ok(Array.isArray(row.parameters.data.fields))
  const fields = new Map(row.parameters.data.fields.map((field) => [field.name, field]))
  for (const name of ['configId', 'label', 'command', 'args', 'options']) {
    assert.equal(fields.has(name), true, `config.save 帮助缺少字段 ${name}`)
  }
  assert.equal(fields.get('label').required, true)
  assert.equal(fields.get('command').required, true)
  assert.equal(fields.get('args').required, false)
  for (const field of row.parameters.data.fields) {
    assert.equal(typeof field.description, 'string')
    assert.ok(field.description.length > 0, field.name)
  }
  assert.match(row.description, /runner_run/)
  assert.match(row.description, /start/)
  assert.match(row.description, /runId/)
  assert.ok(help.notes.some((note) => note.includes('configId') && note.includes('start')))
  assert.equal(fields.has('beforeRun'), false)
  assert.equal(fields.has('build'), false)
  assert.match(fields.get('hooks').description, /command.*args.*cwd.*timeoutMs/)
  for (const explicit of [false, true]) assert.ok(row.examples.some(({ data }) => data.hooks?.some(hook => hook.kind === 'build' && Object.hasOwn(hook, 'command') === explicit)))
  assert.equal(fields.get('hooks').type, 'array')
  assert.equal(fields.has('envVars'), false)
  const duplicate = await config.execute({ action: 'help', query: 'target=config.duplicate' }, {})
  assert.equal(duplicate.ok, true, JSON.stringify(duplicate))
  assert.deepEqual(duplicate.actions[0].parameters.data.fields.map((field) => field.name), ['label'])
})

test('help: runner_run.exec 说明 data 字段、运行方式与返回语义', async () => {
  const [run] = toolsOf()
  const help = await run.execute({ action: 'help', query: 'target=exec' }, {})
  assert.equal(help.ok, true, JSON.stringify(help))
  const row = help.actions[0]
  assert.equal(row.action, 'exec')
  assert.equal(row.parameters.id, null)
  assert.deepEqual(row.parameters.query.fields, [])
  assert.equal(row.parameters.data.required, true)
  assert.ok(Array.isArray(row.parameters.data.fields))
  assert.deepEqual(row.parameters.data.fields.map((field) => field.name), ['command', 'args', 'options', 'timeoutMs'])
  const fields = new Map(row.parameters.data.fields.map((field) => [field.name, field]))
  assert.equal(fields.get('command').required, true)
  for (const name of ['args', 'options', 'timeoutMs']) assert.equal(fields.get(name).required, false)
  assert.match(row.description, /本机/)
  assert.match(row.description, /不保存配置/)
  assert.match(row.description, /运行记录/)
  assert.match(row.description, /stop-unconfirmed/)
  assert.match(fields.get('options').description, /不构成文件系统沙箱/)
  assert.ok(row.examples.some((example) => example.action === 'exec' && typeof example.data?.command === 'string'))
  assert.ok(row.errors.includes('run/invalid'))
  assert.ok(help.notes.some((note) => note.includes('runner_config') && note.includes('config.save')))
})

test('运行工具: exec 的 data 映射为 configuration,其他动作拒绝 data', async () => {
  const calls = []
  const [run] = createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  const data = { command: 'node', args: ['-e', '0'] }
  const execContext = {}
  const result = await run.execute({ action: 'exec', data }, execContext)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(calls.at(-1)[0], 'exec')
  assert.deepEqual(calls.at(-1)[1], { configuration: data })
  assert.equal(calls.at(-1)[2], execContext)
  const before = calls.length
  const reject = async (args, code, parameter) => {
    const rejected = await run.execute(args, {})
    assert.equal(rejected.ok, false, JSON.stringify(args))
    assert.equal(rejected.code, code, JSON.stringify(args))
    assert.equal(rejected.parameter, parameter, JSON.stringify(args))
  }
  await reject({ action: 'exec' }, 'run/invalid', DATA_PARAM)
  await reject({ action: 'start', id: 'x', data: {} }, 'internal', DATA_PARAM)
  await reject({ action: 'exec', id: 'x', data }, 'internal', 'id')
  await reject({ action: 'exec', data, query: 'bogus=1' }, 'internal', 'bogus')
  assert.equal(calls.length, before, '被拒绝的请求不进入业务层')
  await assert.rejects(() => run.execute({ action: 'exec', data: null }, {}), ToolArgsError)
  await assert.rejects(() => run.execute({ action: 'exec', data: [] }, {}), ToolArgsError)
})

test('动作参数表: exec 必填 data 对象，不接受平铺配置', async () => {
  const [run] = toolsOf()
  assert.equal((await run.execute({ action: 'exec', data: { command: 'node' } })).ok, true)
  const missing = await run.execute({ action: 'exec' })
  assert.equal(missing.code, 'run/invalid')
  assert.equal(missing.parameter, 'data')
  const wrong = await run.execute({ action: 'exec', configuration: { command: 'node' } })
  assert.equal(wrong.code, 'internal')
  assert.equal(wrong.parameter, 'configuration')
})
