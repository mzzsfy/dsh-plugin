import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

function extractFunction(name) {
  const source = CLIENT_BODY
  const start = source.indexOf(`    function ${name}(`)
  assert.ok(start >= 0, `找不到 ${name}`)
  const bodyStart = source.indexOf('{', source.indexOf(') {', start))
  let depth = 0
  let quote = ''
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = ''
      continue
    }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue }
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`无法闭合 ${name}`)
}

const WITH_SESSIONS = extractFunction('CostBreakdownWithSessions')
const PLAIN = extractFunction('CostBreakdownPlain')
const BODY = extractFunction('CostBreakdownBody')
const hour = (model, at) => ({ time: at, model, uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 })
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })

function mountWithSessions({ hookState, sessionId = 'A', byId, projectionsBySession = {} }) {
  const hookCalls = []
  const modelCalls = []
  const state = { byId, projectionsBySession }
  const component = new Function(
    'h', 'useSessions', 'useMemo', 'parseSubagentSnapshot', 'subagentProjectionSnapshotOf', 'subagentViewDataOf', 'subagentHoursOf', 'useSessionModelsDetail', 'costPanelModelOf', 'CostBreakdownSections', 'CostBreakdownNote', 'browserTimeZone',
    `${WITH_SESSIONS}\nreturn CostBreakdownWithSessions`,
  )(
    h,
    (selector) => selector(state),
    (fn) => fn(),
    core.parseSubagentSnapshot,
    core.subagentProjectionSnapshotOf,
    core.subagentViewDataOf,
    core.subagentHoursOf,
    (...args) => { hookCalls.push(args); return hookState },
    (options) => { modelCalls.push(options); return { sections: true } },
    'sections',
    'note',
    () => 'UTC',
  )
  const tree = component({
    sessionId,
    usage: null,
    modelUsage: { models: [{ time: 1, model: 'live' }] },
    rules: [],
    t: (key) => key,
    useSessions: (selector) => selector(state),
  })
  return { tree, hookCalls, modelCalls }
}

const byIdFixture = {
  A: { id: 'A', displayTitle: 'Root' },
  B: { id: 'B', origin: 'subagent', parentId: 'A', displayTitle: 'B' },
  C: { id: 'C', origin: 'subagent', parentId: 'B', displayTitle: 'C' },
}

test('Given 费用面板展开 When 汇总取数完成 Then 当期与子代理都用路由取到的完整小时桶计价', () => {
  const rootHours = [hour('m-root', 10)]
  const bHours = [hour('m-b', 20)]
  const cHours = [hour('m-c', 30)]
  const view = mountWithSessions({
    byId: byIdFixture,
    hookState: { status: 'ready', hours: { A: rootHours, B: bHours, C: cHours }, failed: [], error: '' },
  })
  assert.equal(view.tree.type, 'sections')
  assert.equal(view.tree.props.subagentsAvailable, true)
  const hookArgs = view.hookCalls[0]
  assert.equal(hookArgs[0], 'A')
  assert.deepEqual(hookArgs[1], ['B', 'C'])
  const options = view.modelCalls[0]
  assert.deepEqual(options.modelUsage, { hours: rootHours })
  assert.deepEqual(options.subagentHours, [
    { ...bHours[0], sessionId: 'B' },
    { ...cHours[0], sessionId: 'C' },
  ])
  assert.equal(options.subagentMissing, 0)
})

test('Given 费用面板取数中或根失败 When 渲染 Then 显示加载/失败占位,不拿摘要冒充完整明细', () => {
  const loading = mountWithSessions({
    byId: byIdFixture,
    hookState: { status: 'loading', hours: {}, failed: [], error: '' },
  })
  assert.equal(loading.tree.type, 'note')
  assert.equal(loading.modelCalls.length, 0)
  const failed = mountWithSessions({
    byId: byIdFixture,
    hookState: { status: 'error', hours: {}, failed: ['A'], error: 'boom' },
  })
  assert.equal(failed.tree.type, 'note')
  assert.equal(failed.tree.props.text, 'detailLoadFailed')
  assert.equal(failed.modelCalls.length, 0)
})

test('Given 旧宿主无子代理数据面 When 展开费用面板 Then 仍按路由取当期完整小时桶', () => {
  const rootHours = [hour('m-root', 10)]
  const hookCalls = []
  const modelCalls = []
  const component = new Function(
    'h', 'useSessionModelsDetail', 'costPanelModelOf', 'CostBreakdownSections', 'CostBreakdownNote', 'browserTimeZone',
    `${PLAIN}\nreturn CostBreakdownPlain`,
  )(
    h,
    (...args) => { hookCalls.push(args); return { status: 'ready', hours: { A: rootHours }, failed: [], error: '' } },
    (options) => { modelCalls.push(options); return {} },
    'sections',
    'note',
    () => 'UTC',
  )
  const tree = component({ sessionId: 'A', usage: null, modelUsage: { models: [] }, rules: [], t: (key) => key })
  assert.equal(tree.type, 'sections')
  assert.equal(tree.props.subagentsAvailable, false)
  assert.deepEqual(hookCalls[0][1], [])
  assert.deepEqual(modelCalls[0].modelUsage, { hours: rootHours })
  assert.deepEqual(modelCalls[0].subagentHours, [])
})

test('Given 宿主提供 sessions When 费用面板分流 Then 走带子代理的分支,否则走无子代理分支', () => {
  const components = {}
  const dispatch = new Function(
    'h', 'CostBreakdownWithSessions', 'CostBreakdownPlain',
    `${BODY}\nreturn CostBreakdownBody`,
  )(
    (type, props) => ({ type, props }),
    function With() {},
    function Plain() {},
  )
  const props = { sessionId: 'A', usage: null, modelUsage: null, rules: [], t: () => '' }
  const withSessions = dispatch({ ...props, useSessions: () => {} })
  const plain = dispatch(props)
  assert.equal(withSessions.type.name, 'With')
  assert.equal(plain.type.name, 'Plain')
  assert.equal(Object.keys(components).length, 0)
})
