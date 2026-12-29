import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

// 子代理明细打开时才挂载,仍需经服务对象调用 refreshProjections:
// 解构调用会丢 this.manager,宿主直接抛 TypeError 把整个槽打掉
const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const SOURCE = CLIENT_BODY.match(/function SubagentUsageModalLive\(\{[\s\S]*?\n    \}\n/)[0]

const byIdFixture = {
  A: { id: 'A', displayTitle: 'Root' },
  B: { id: 'B', origin: 'subagent', parentId: 'A', displayTitle: '调研', projectionValues: { tokenUsage: {} } },
  C: { id: 'C', origin: 'subagent', parentId: 'B' },
}

function mount({ byId = byIdFixture, projections = {}, service = null, clientCtx = null }) {
  const state = { byId, projectionsBySession: projections }
  const useSessions = (selector) => selector(state)
  const effects = []
  const h = (type, props) => ({ type, props })
  const component = new Function(
    'useMemo', 'useEffect', 'h', 'sessionsClient', 'clientCtx', 'subagentProjectionSnapshotOf', 'parseSubagentSnapshot', 'subagentViewDataOf', 'subagentDetailOf', 'aggregateCurrencyOf', 'SubagentUsageModal',
    `return (${SOURCE})`,
  )(
    (fn) => fn(),
    (fn) => effects.push(fn),
    h,
    service,
    clientCtx,
    core.subagentProjectionSnapshotOf,
    core.parseSubagentSnapshot,
    core.subagentViewDataOf,
    core.subagentDetailOf,
    core.aggregateCurrencyOf,
    (props) => ({ type: 'modal', props }),
  )
  const render = () => {
    const tree = component({ sessionId: 'A', rules: [], t: (key) => key, onClose: () => {}, useSessions })
    effects.splice(0).forEach((fn) => fn())
    return tree
  }
  return { render }
}

const recordingService = () => {
  const calls = []
  const service = {
    calls,
    refreshProjections(id) {
      // 方法依赖 this:解构调用时这里会是 undefined
      if (this !== service) throw new TypeError("Cannot read properties of undefined (reading 'manager')")
      calls.push(id)
      return Promise.resolve()
    },
  }
  return service
}

test('Given 子代理明细打开 When 首帧渲染 Then 每个后代子代理各刷新一次且经服务对象调用', () => {
  const service = recordingService()
  mount({ service }).render()
  assert.deepEqual(service.calls, ['B', 'C'])
})

test('Given 无子代理 When 渲染 Then 不发起刷新', () => {
  const service = recordingService()
  mount({ service, byId: { A: { id: 'A' } } }).render()
  assert.deepEqual(service.calls, [])
})

test('Given 宿主服务同步抛错 When 渲染 Then 面板照常渲染不去崩槽', () => {
  const service = { refreshProjections() { throw new TypeError('boom') } }
  const tree = mount({ service }).render()
  assert.equal(typeof tree.type, 'function')
})

test('Given 无 sessions 服务 When 渲染 Then 不调用也不抛错', () => {
  const tree = mount({ service: null }).render()
  assert.equal(typeof tree.type, 'function')
})

test('Given apply 时服务尚缺 When 首帧渲染 Then 经容器回填后仍发起刷新', () => {
  const service = recordingService()
  const clientCtx = { get: (name) => (name === 'sessions' ? service : undefined) }
  mount({ service: null, clientCtx }).render()
  assert.deepEqual(service.calls, ['B', 'C'])
})
