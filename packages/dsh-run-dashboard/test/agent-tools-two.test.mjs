// 注入式 AI 工具:严格两个工具(运行程序 / 配置),两者按 action 分发、顶层参数不超过 7 个,
// 并各带一个可选 url 目标地址参数;注册走 ctx.inject(['tools'])，失败时整体回滚。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  CONFIG_TOOL_NAME,
  CONFIG_TOOL_ACTIONS,
  MAX_PARAMS,
  MAX_TOOLS,
  RUN_TOOL_ACTIONS,
  TOOL_NAME,
  TOOL_NAMES,
  URL_PARAM,
  createActionTools,
  parseTargetUrl,
  registerTool,
} from '../src/tool.mjs'
import { ACTIONS } from '../src/lib/toolface.mjs'

const noopCall = async () => ({ ok: true })
const toolsOf = () => createActionTools({ call: noopCall })

test('工具注入:严格两个工具,分属运行程序与配置,顶层参数不超过 7 个且各含唯一 url 参数', () => {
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
    const flatten = (entries) => entries.flatMap(([name, prop]) => [name, ...flatten(Object.entries(prop.properties ?? {}))])
    assert.ok(flatten(Object.entries(properties)).length <= MAX_PARAMS, `${tool.name} 嵌套参数也不得突破上限`)
    assert.deepEqual(tool.parameters.required, ['action'], `${tool.name} 只要求 action 必填`)
    assert.equal(properties.action.type, 'string')
    assert.equal(properties.action.enum.includes('help'), true)
    assert.ok(names.includes(URL_PARAM), `${tool.name} 缺 url 参数`)
    assert.equal(properties[URL_PARAM].type, 'string')
    assert.match(properties[URL_PARAM].description, /URL|目标地址/, `${tool.name} 的 url 说明要体现 URL 语义`)
    const urlLike = names.filter((name) => /url|目标地址|目标网址/i.test(`${name} ${properties[name].description ?? ''}`))
    assert.deepEqual(urlLike, [URL_PARAM], `${tool.name} 只能有一个类 url 参数`)
  }
  const run = tools[0]
  const config = tools[1]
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

test('url 校验:接受 file/http/https/绝对路径目标,拒绝空串、相对地址与非法 URL', () => {
  const fileUrl = pathToFileURL(resolve('workspace-target')).href
  const fileTarget = parseTargetUrl(fileUrl)
  assert.equal(fileTarget.ok, true)
  assert.equal(fileTarget.workspacePath, resolve('workspace-target'), 'file URL 要还原成工作区目录')
  const pathTarget = parseTargetUrl(resolve('workspace-target'))
  assert.equal(pathTarget.ok, true)
  assert.equal(pathTarget.workspacePath, resolve('workspace-target'), '绝对路径作为本地目标地址')
  assert.deepEqual(parseTargetUrl('https://example.com/run'), { ok: true, url: 'https://example.com/run', workspacePath: null })
  assert.equal(parseTargetUrl('ssh://user@host/path').ok, true)
  assert.equal(parseTargetUrl('ftp://example.com/file').ok, true, '任意带主机的目标 URL 可按 URL 语义接受')
  for (const invalid of [undefined, null, 1, '', '   ', 'not a url', 'relative/path', 'mailto:a@b', 'javascript://example.com/x', 'data:text/plain,hi', 'http://']) {
    assert.equal(parseTargetUrl(invalid).ok, false, `${JSON.stringify(invalid)} 必须按非法 url 拒绝`)
  }
  assert.equal(typeof parseTargetUrl('bad').message, 'string', '拒绝要带可读原因')
})

test('运行程序工具:action 分发,动作开关收进 options,url 目标地址原样传递', async () => {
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

  const started = await run.execute({ action: 'start', configId: 'c1', url: 'https://example.com/run' }, exec)
  assert.equal(started.ok, true)
  assert.equal(calls.at(-1)[0], 'start')
  assert.deepEqual(calls.at(-1)[1], { configId: 'c1' })
  assert.equal(calls.at(-1)[2], exec)
  assert.deepEqual(calls.at(-1)[3], { url: 'https://example.com/run', workspacePath: null })

  const fileUrl = pathToFileURL(resolve('target-workspace')).href
  await run.execute({ action: 'list', url: fileUrl }, exec)
  assert.equal(calls.at(-1)[0], 'list')
  assert.deepEqual(calls.at(-1)[1], {})
  assert.equal(calls.at(-1)[3].url, fileUrl)
  assert.equal(calls.at(-1)[3].workspacePath, resolve('target-workspace'))

  await run.execute({ action: 'stop', runId: 'r1', options: { force: true } }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['stop', { runId: 'r1', force: true }])

  await run.execute({ action: 'restart', runId: 'r1' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['restart', { runId: 'r1' }])

  const logged = await run.execute({
    action: 'log',
    runId: 'r1',
    options: { afterByte: 0, limitLines: 100, runSeq: 2 },
  }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['log', { runId: 'r1', afterByte: 0, limitLines: 100, runSeq: 2 }])
  assert.deepEqual(logged.lines, ['alpha', 'beta'], 'log 保持 Agent 行文本投影')
  assert.equal(logged.nextByte, 10)
  assert.equal(logged.truncated, undefined, '投影键集合不额外加字段')

  await run.execute({ action: 'scan' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['scan', {}])
  await run.execute({ action: 'sdks' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['sdks', {}])
  await run.execute({ action: 'environments' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['environments', {}])
  await run.execute({ action: 'run.clear', runId: 'r1', options: { confirm: true } }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['run.clear', { runId: 'r1', confirm: true }])
  await run.execute({ action: 'run.abandon', runId: 'r1', options: { confirm: true } }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['run.abandon', { runId: 'r1', confirm: true }])

  // 兼容直接字段写法:旧字段仍会被归一进业务层参数,但不出现在工具参数表
  await run.execute({ action: 'log', runId: 'r1', limitLines: 5 }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['log', { runId: 'r1', limitLines: 5 }])
})

test('运行程序工具:参数与 url 校验失败不转调业务层', async () => {
  let calls = 0
  const run = createActionTools({ call: async () => { calls++; return { ok: true } } })[0]
  const badUrl = await run.execute({ action: 'list', url: 'not a url' }, {})
  assert.deepEqual([badUrl.ok, badUrl.code, badUrl.parameter], [false, 'run/invalid', 'url'])
  const missing = await run.execute({ action: 'start' }, {})
  assert.deepEqual([missing.ok, missing.code, missing.parameter], [false, 'run/invalid', 'configId'])
  const missingRun = await run.execute({ action: 'stop' }, {})
  assert.deepEqual([missingRun.ok, missingRun.code, missingRun.parameter], [false, 'run/invalid', 'runId'])
  const unknownParam = await run.execute({ action: 'list', runId: 'r1' }, {})
  assert.deepEqual([unknownParam.ok, unknownParam.code, unknownParam.parameter], [false, 'internal', 'runId'])
  const unknownOption = await run.execute({ action: 'list', options: { force: true } }, {})
  assert.equal(unknownOption.ok, false)
  assert.equal(unknownOption.code, 'internal')
  const badOptionType = await run.execute({ action: 'log', runId: 'r1', options: null }, {})
  assert.deepEqual([badOptionType.ok, badOptionType.code, badOptionType.parameter], [false, 'log/invalid-argument', 'options'])
  await assert.rejects(() => run.execute({ action: 'config.save', configuration: {} }, {}), ToolArgsError, '配置动作不属于运行工具')
  assert.equal(calls, 0, '校验失败不能进入业务层')
  await assert.rejects(() => run.execute({ action: 'drop' }, {}), ToolArgsError, '未知 action 由宿主 schema 与执行层一致拒绝')
})

test('配置工具:仅在配置动作上分发,保留乐观锁与配置对象,url 语义同样生效', async () => {
  const calls = []
  const config = createActionTools({
    call: async (...args) => {
      calls.push(args)
      return { ok: true, action: args[0] }
    },
  })[1]
  const exec = {}
  const url = 'https://example.com/config'

  await config.execute({ action: 'config.save', configuration: { name: 'svc' }, expectedRevision: 3, url }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['config.save', { configuration: { name: 'svc' }, expectedRevision: 3 }])
  assert.equal(calls.at(-1)[3].url, url)

  await config.execute({ action: 'config.delete', configId: 'c1', expectedRevision: 4 }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['config.delete', { configId: 'c1', expectedRevision: 4 }])

  await config.execute({ action: 'config.duplicate', configId: 'c1', label: 'copy' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['config.duplicate', { configId: 'c1', label: 'copy' }])

  await config.execute({ action: 'sdks' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['sdks', {}])
  await config.execute({ action: 'environments' }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['environments', {}])

  await config.execute({ action: 'scan', url: pathToFileURL(resolve('cfg-workspace')).href }, exec)
  assert.deepEqual(calls.at(-1).slice(0, 2), ['scan', {}])
  assert.equal(calls.at(-1)[3].workspacePath, resolve('cfg-workspace'))

  const count = calls.length
  const help = await config.execute({ action: 'help' }, exec)
  assert.equal(calls.length, count, 'help 不转调业务层')
  assert.ok(Array.isArray(help.actions))
  assert.ok(help.actions.every((row) => CONFIG_TOOL_ACTIONS.includes(row.name)))
  assert.ok(help.actions.some((row) => row.name === 'config.save'))
  assert.ok(help.examples.some((example) => example.args?.url?.startsWith('file://')), 'help 示例要体现 url 语义')

  const badUrl = await config.execute({ action: 'scan', url: 'relative/path' }, exec)
  assert.deepEqual([badUrl.ok, badUrl.code, badUrl.parameter], [false, 'config/invalid', 'url'])
  const missing = await config.execute({ action: 'config.save' }, exec)
  assert.deepEqual([missing.ok, missing.code, missing.parameter], [false, 'config/invalid', 'configuration'])
  const unknown = await config.execute({ action: 'scan', bogus: 1 }, exec)
  assert.deepEqual([unknown.ok, unknown.code, unknown.parameter], [false, 'internal', 'bogus'])
  assert.equal(calls.length, count, '校验失败不能进入业务层')
  await assert.rejects(() => config.execute({ action: 'start' }, {}), ToolArgsError, '运行动作不属于配置工具')
})

test('注册:使用 ctx.inject 只注册两个工具,注销时两者一起撤下', () => {
  const registered = new Map()
  let callbackDisposer = null
  let injectedDeps = null
  const ctx = {
    inject(deps, callback) {
      injectedDeps = deps
      callbackDisposer = callback({
        tools: {
          register(tool) {
            registered.set(tool.name, tool)
            return () => { registered.delete(tool.name) }
          },
        },
      })
      return callbackDisposer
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
