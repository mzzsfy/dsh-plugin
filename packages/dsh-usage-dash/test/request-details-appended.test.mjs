import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const APPENDED_SOURCE = CLIENT_BODY.match(/const RequestDetailsAppended = React\.memo\(([\s\S]*?)\n    \}\)/)?.[1] + '\n}'
const DIALOG_SOURCE = CLIENT_BODY.match(/^    function RequestDetailsDialog\([\s\S]*?^    \}/m)[0]
const RECENT_PROJECTION = 'usageDashRecentRequests'

function renderAppended({ summary, enabled = true, sessionId = 'A' }) {
  let open = false
  let detailsFetches = 0
  const extrasSeen = []
  const prefs = { requestDetails: enabled }
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const effects = []
  const effectStates = []
  let cursor = 0
  let stateCursor = 0
  const component = new Function(
    'React', 'h', 'useProjection', 'useState', 'useEffect', 'useRef', 'statsLineState', 'usePricing', 'useRecentRequestsDialog', 'observeRequestDetailsExtras', 'createPortal', 'RequestDetailsDialog', 'RECENT_REQUESTS_PROJECTION', 'document', 'MutationObserver', 'defaultT',
    `${APPENDED_SOURCE}\nreturn RequestDetailsAppended`,
  )(
    { memo: (fn) => fn, Fragment: 'fragment' },
    h,
    (key) => {
      assert.equal(key, RECENT_PROJECTION)
      return summary
    },
    (init) => {
      const slot = stateCursor++
      if (slot === 0) return [prefs, () => {}]
      return [open, (next) => { open = typeof next === 'function' ? next(open) : next }]
    },
    (fn, deps) => {
      const slot = cursor++
      const previous = effectStates[slot]
      if (!previous || !deps || previous.deps.length !== deps.length || previous.deps.some((value, index) => !Object.is(value, deps[index]))) {
        previous?.cleanup?.()
        effectStates[slot] = { deps, cleanup: fn() }
      }
    },
    (init) => ({ current: init }),
    { get: () => prefs, subscribe: () => () => {} },
    () => ({ rules: [] }),
    (featureEnabled) => (featureEnabled ? { id: 'target' } : null),
    (target, doc, Observer, config) => {
      detailsFetches += 1
      extrasSeen.push(config)
      return () => {}
    },
    (content) => ({ type: 'portal', props: {}, children: [content] }),
    'dialog',
    RECENT_PROJECTION,
    {},
    class {},
    (key) => key,
  )
  const render = () => {
    stateCursor = 0
    cursor = 0
    const tree = component({
      useProjection: () => summary,
      sessionId,
      t: (key) => key,
    })
    return tree
  }
  return {
    render,
    extras: () => extrasSeen,
    fetches: () => detailsFetches,
    setOpen: (value) => { open = value },
  }
}

const nodes = (tree) => (tree && typeof tree === 'object'
  ? [tree, ...(tree.children ?? []).flatMap(nodes)]
  : [])

test('Given 详情入口存在且摘要带 TTFT When 弹窗关闭 Then 只注入摘要值,不挂载取数弹窗', () => {
  const view = renderAppended({
    summary: { count: 2, open: false, speed: 120, ttftSeconds: 1.25, updatedAt: 9 },
  })
  const tree = view.render()
  assert.equal(view.extras()[0].ttftValue, 1.25)
  assert.equal(view.extras()[0].enabled, true)
  assert.equal(nodes(tree).filter((node) => node.type === 'dialog').length, 0)
  assert.doesNotMatch(APPENDED_SOURCE, /recentRequests\?\.rows|view\?\.rows/)
  assert.equal(DIALOG_SOURCE.includes('useSessionDetail'), true)
})

test('Given 摘要已有数据 When 点击详情入口 Then 才挂载 Dialog 并按当前会话取详情', () => {
  const view = renderAppended({ summary: { count: 2, open: true, speed: 120, ttftSeconds: 1.25, updatedAt: 9 }, sessionId: 'sess-live' })
  view.render()
  assert.equal(nodes(view.render()).filter((node) => node.type === 'dialog').length, 0)
  view.extras()[0].onOpen()
  const tree = view.render()
  const dialog = nodes(tree).find((node) => node.type === 'dialog')
  assert.ok(dialog)
  assert.equal(dialog.props.sessionId, 'sess-live')
  assert.equal(dialog.props.summary.ttftSeconds, 1.25)
})

test('Given 详情开关关闭 When 渲染 Then 不观察入口也不挂载明细', () => {
  const view = renderAppended({ summary: { count: 2 }, enabled: false })
  const tree = view.render()
  assert.equal(tree, null)
  assert.equal(view.extras().length, 0)
})

function renderDialog({ hookState, summary }) {
  const calls = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const Modal = (props) => ({ type: 'modal', props })
  const component = new Function(
    'useSessionDetail', 'RequestDetailsModal', 'h', 'ENDPOINTS',
    `${DIALOG_SOURCE}\nreturn RequestDetailsDialog`,
  )(
    (...args) => { calls.push(args); return hookState },
    Modal,
    h,
    { sessionRecent: 'session-recent' },
  )
  const tree = component({ sessionId: 'A', summary, rules: [], t: (key) => key, onClose: () => {} })
  return { tree, calls }
}

test('Given 取数中/失败/完成 When 渲染详情 Then 透传 loading 与 error,仅完成时展示完整行', () => {
  const summary = { count: 3, open: false, updatedAt: 7 }
  const loading = renderDialog({ hookState: { status: 'loading', data: null, error: '' }, summary })
  assert.equal(loading.tree.props.loading, true)
  assert.equal(loading.tree.props.error, '')
  assert.deepEqual(loading.calls[0][0], 'session-recent')
  assert.deepEqual(loading.calls[0][1], { sessionId: 'A' })
  assert.equal(loading.calls[0][2], '3:false:7')

  const failed = renderDialog({ hookState: { status: 'error', data: null, error: '失败' }, summary })
  assert.equal(failed.tree.props.loading, false)
  assert.equal(failed.tree.props.error, '失败')

  const data = { rows: [{ turn: 1 }], open: null }
  const ready = renderDialog({ hookState: { status: 'ready', data, error: '' }, summary })
  assert.equal(ready.tree.props.view, data)
  assert.equal(ready.tree.props.loading, false)
})
