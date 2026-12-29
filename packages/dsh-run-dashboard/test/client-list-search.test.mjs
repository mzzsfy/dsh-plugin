// 运行看板主列表搜索:本地过滤配置行与分组,保留选中和折叠状态。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  SESSION_B,
  config,
  loadPlugin,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const GROUP_FRONT = { name: '前端', collapsed: true, lastOrder: 1000, createdSeq: 1 }
const GROUP_BACK = { name: '后端', collapsed: false, lastOrder: 2000, createdSeq: 2 }
const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  ...patch,
})

const makeRoutes = () => ({ path }) => {
  if (path === '/scan') {
    return {
      ok: true,
      workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
      revision: 1,
      configs: [
        config('c-front', 1000, {
          name: '前端开发服务', label: '前端开发服务', command: 'npm', args: ['run', 'web'],
          group: '前端', options: { cwd: 'apps/web' },
        }),
        config('c-api', 2000, {
          name: 'API 服务', label: 'API 服务', command: 'node', args: ['server.js'],
          group: '后端', options: { cwd: 'apps/api' },
        }),
        config('c-hidden', 3000, { name: '隐藏工具', label: '隐藏工具', command: 'go', hidden: true }),
      ],
      groups: [GROUP_FRONT, GROUP_BACK],
      targets: [],
      sdks: [],
      writable: true,
    }
  }
  if (path === '/runs') {
    return {
      ok: true,
      runs: [
        record('r-front', 'c-front', 'stopped'),
        record('r-api', 'c-api', 'failed-exit', {
          configLabel: 'API 服务',
          failureStage: '退出',
          failureDetail: '进程已退出，退出码不可得',
          exitCode: 7,
        }),
      ],
    }
  }
  return { ok: true }
}

const openPanel = async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes(),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

const search = (plugin, value) => plugin.typeInto(plugin.document.querySelector('[data-role="list-search-input"]'), value)
const rowLabels = (plugin) => [...plugin.document.querySelectorAll('.rd-list .rd-row')]
  .map((node) => node.querySelector('.rd-row__label')?.textContent)

test('主列表搜索:按名称、参数、目录、分组和失败状态过滤,只显示原本可见的行', async (t) => {
  const plugin = await openPanel(t)
  const callsBefore = plugin.calls.length
  const input = plugin.document.querySelector('[data-role="list-search-input"]')
  assert.ok(input, '有配置时显示搜索框')
  assert.deepEqual(rowLabels(plugin), ['API 服务'], '折叠分组里的行与隐藏配置初始不显示')

  for (const query of ['API 服务', 'server.js', 'apps/api', '后端', '失败', '退出码 7']) {
    await search(plugin, query)
    assert.deepEqual(rowLabels(plugin), ['API 服务'], `查询应只命中 API 服务: ${query}`)
    assert.equal(
      plugin.document.querySelector('[data-role="list-search-count"]')?.textContent,
      '匹配 1 / 2 项',
    )
  }

  await search(plugin, 'npm run web')
  assert.deepEqual(rowLabels(plugin), ['前端开发服务'], '折叠分组中的匹配行临时展开')
  assert.equal(plugin.document.querySelector('.rd-group__caret')?.textContent, '▾')

  await search(plugin, '隐藏工具')
  assert.deepEqual(rowLabels(plugin), [], '隐藏配置不因搜索显示')
  assert.match(plugin.document.querySelector('[data-role="list-search-empty"]')?.textContent ?? '', /没有匹配的运行配置/)

  await plugin.click(plugin.document.querySelector('[data-role="list-search-reset"]'))
  assert.equal(plugin.document.querySelector('[data-role="list-search-input"]').value, '')
  assert.deepEqual(rowLabels(plugin), ['API 服务'], '清空搜索后恢复原来折叠状态')
  assert.equal(plugin.document.querySelector('[data-role="list-search-count"]'), null)
  assert.equal(plugin.calls.length, callsBefore, '本地筛选不发起请求')

  await search(plugin, '运行中')
  assert.deepEqual(rowLabels(plugin), [], '前端记录此时为已停止')
  await plugin.emitFrame({
    kind: 'state',
    runId: 'r-front',
    runSeq: 2,
    configId: 'c-front',
    workspace: '/work/a',
    state: 'running',
  })
  assert.equal(plugin.pageSession.listQuery, '运行中', '状态帧不改变查询词')
  assert.deepEqual(rowLabels(plugin), ['前端开发服务'], '状态帧进入检索字段后命中折叠分组并临时展开')
})

test('主列表搜索:清空恢复当前选中项与分组折叠,不改变选择', async (t) => {
  const plugin = await openPanel(t)
  const apiRow = [...plugin.document.querySelectorAll('.rd-list .rd-row')]
    .find((node) => node.getAttribute('data-config-id') === 'c-api')
  await plugin.click(apiRow)
  assert.equal(plugin.pageSession.selectedConfigId, 'c-api')
  assert.ok(apiRow.classList.contains('rd-row--selected'))

  await search(plugin, 'npm')
  assert.deepEqual(rowLabels(plugin), ['前端开发服务'])
  assert.equal(plugin.pageSession.selectedConfigId, 'c-api', '被过滤掉的选择不丢')
  assert.equal(plugin.document.querySelector('[data-role="list-search-count"]')?.textContent, '匹配 1 / 2 项')

  const source = () => plugin.document.querySelector('.rd-float-bar [data-role="log-source"]')
  assert.match(source()?.textContent ?? '', /API 服务.*筛选/)
  await plugin.click(source())
  assert.equal(source(), null)
  assert.equal(plugin.document.querySelector('[data-role="list-search-input"]').value, '')
  assert.equal(plugin.pageSession.selectedConfigId, 'c-api')
  const restored = [...plugin.document.querySelectorAll('.rd-list .rd-row')]
    .find((node) => node.getAttribute('data-config-id') === 'c-api')
  assert.ok(restored.classList.contains('rd-row--selected'))
  assert.deepEqual(rowLabels(plugin), ['API 服务'], '前端分组保持折叠')

  await search(plugin, 'npm')
  const dragRow = plugin.document.querySelector('.rd-list .rd-row')
  await plugin.React.act(async () => {
    const event = new plugin.dom.window.MouseEvent('pointerdown', {
      bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 10,
    })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    dragRow.dispatchEvent(event)
  })
  await plugin.refresh()
  assert.equal(plugin.pageSession.rowDrag, null, '搜索期间不能开始拖动排序')
  await plugin.click(plugin.document.querySelector('[data-role="list-search-clear"]'))
  assert.equal(source(), null, '搜索框清除按钮同样移除来源提示')
  assert.ok(plugin.document.querySelector('[data-config-id="c-api"].rd-row--selected'))
})

test('异常筛选暂时隐藏日志来源，顶栏标明原选择并能恢复先前搜索和焦点', async t => {
  const plugin = await openPanel(t)
  const q = s => plugin.document.querySelector(s)
  await search(plugin, 'npm')
  await plugin.click(q('.rd-list .rd-row'))
  await plugin.click(q('.rd-more summary'))
  await plugin.click(q('[data-role="only-issues"]'))
  await plugin.click(q('.rd-more summary'))
  assert.deepEqual(rowLabels(plugin), ['API 服务'])
  const source = q('[data-role="log-source"]')
  assert.match(source?.textContent ?? '', /前端开发服务.*不在异常列表/)
  source.focus()
  await plugin.click(source)
  assert.equal(plugin.pageSession.selectedRunId, 'r-front')
  assert.equal(q('[data-role="list-search-input"]').value, 'npm')
  assert.equal(q('[data-role="log-source"]'), null)
  assert.ok(q('.rd-float-panel').contains(plugin.document.activeElement), '关闭筛选后焦点留在面板内')
})

test('主列表搜索:Esc 先清空搜索再失焦,不收起面板', async (t) => {
  const plugin = await openPanel(t)
  const input = plugin.document.querySelector('[data-role="list-search-input"]')
  await search(plugin, 'API')
  input.focus()

  const composing = new plugin.dom.window.KeyboardEvent('keydown', {
    key: 'Escape', isComposing: true, bubbles: true, cancelable: true,
  })
  await plugin.React.act(async () => input.dispatchEvent(composing))
  await plugin.refresh()
  assert.equal(plugin.pageSession.listQuery, 'API', '输入法组合期间的 Esc 不当作清空搜索')
  assert.ok(plugin.document.querySelector('.rd-float-panel'))

  const first = await plugin.keyDown(input, 'Escape')
  assert.equal(first.defaultPrevented, true)
  assert.equal(input.value, '')
  assert.equal(plugin.pageSession.listQuery, '')
  assert.ok(plugin.document.querySelector('.rd-float-panel'), '第一次 Esc 不收起面板')

  const second = await plugin.keyDown(input, 'Escape')
  assert.equal(second.defaultPrevented, true)
  assert.ok(plugin.document.querySelector('.rd-float-panel'), '搜索框空值时 Esc 也只失焦')
  assert.notEqual(plugin.document.activeElement, input)
})

test('主列表搜索:切换工作区后清空查询,新工作区列表不被旧词过滤', async (t) => {
  let target = '/work/a'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return target === '/work/a'
          ? {
            ok: true,
            workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
            revision: 1,
            configs: [config('c-a', 1000, { name: 'A 配置', label: 'A 配置' })],
            groups: [], targets: [], sdks: [], writable: true,
          }
          : {
            ok: true,
            workspace: { id: WS_B.workspaceId, path: '/work/b', title: '工作区 B' },
            revision: 1,
            configs: [config('c-b', 1000, { name: 'B 配置', label: 'B 配置' })],
            groups: [], targets: [], sdks: [], writable: true,
          }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await search(plugin, 'A 配置')
  assert.equal(plugin.pageSession.listQuery, 'A 配置')
  assert.deepEqual(rowLabels(plugin), ['A 配置'])

  target = '/work/b'
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/b')
  assert.equal(plugin.pageSession.listQuery, '')
  assert.equal(plugin.document.querySelector('[data-role="list-search-input"]').value, '')
  assert.deepEqual(rowLabels(plugin), ['B 配置'])
})

test('主列表搜索:配置全部删除后仅剩孤儿记录,搜索条保留且旧查询可清除', async (t) => {
  let configs = [config('c-a', 1000, { name: '专属配置', label: '专属配置' })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return {
          ok: true,
          workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
          revision: 1,
          configs,
          groups: [], targets: [], sdks: [], writable: true,
        }
      }
      if (path === '/runs') {
        return {
          ok: true,
          runs: [record('r-orphan', 'deleted-config', 'failed-exit', {
            configLabel: '已删配置',
            failureStage: '退出',
            failureDetail: '进程已退出，退出码不可得',
            exitCode: 2,
          })],
        }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await search(plugin, '专属')
  assert.deepEqual(rowLabels(plugin), ['专属配置'])

  configs = []
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.equal(plugin.pageSession.listQuery, '专属', '同一工作区重载保留查询词')
  assert.ok(plugin.document.querySelector('[data-role="list-search"]'), '仅剩孤儿记录时仍显示搜索框')
  assert.equal(plugin.document.querySelector('[data-role="list-search-input"]').value, '专属')
  assert.deepEqual(rowLabels(plugin), [])
  assert.match(plugin.document.querySelector('[data-role="list-search-empty"]')?.textContent ?? '', /没有匹配的运行配置/)
  assert.equal(plugin.document.querySelector('[data-role="empty-guide"]'), null, '搜索无结果时不与无配置引导叠加')

  await plugin.click(plugin.document.querySelector('[data-role="list-search-reset"]'))
  assert.equal(plugin.pageSession.listQuery, '')
  assert.equal(plugin.document.querySelectorAll('.rd-list .rd-row[data-kind="orphan"]').length, 1)
  assert.ok(plugin.document.querySelector('[data-role="empty-guide"]'), '清除查询后恢复无配置引导')
})
