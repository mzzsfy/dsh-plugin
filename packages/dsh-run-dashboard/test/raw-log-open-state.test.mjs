// 原始日志入口状态机(spec L663-676):
//   - 行内更多打开行菜单,菜单内首次点击 → 「再次点击打开日志」按钮,不打开文件;3 秒内第二次点击才尝试打开
//   - 计时从首次点击开始,3 秒边界按 < 3s 算有效、>= 3s 算过期
//   - 首次确认保留菜单;成功回初始状态;失败回初始状态并在菜单内保留失败原因与完整路径复制
//   - 清除时机:用户下次点击、切换实例、重新加载工作区、收起再展开、代次切换、记录被清理或删除
//   - 其余复位(超时、失焦、移出面板、打开模态框)只复位倒计时,不清失败原因
//   - 原详情区改为 .rd-row-feedback 仅异常提示,普通日志路径不显示
//
// 倒计时用注入时钟(performance.now 的桩)驱动,不真等 3 秒。
// 跑的是构建产物 lib/client.js,挂载走 helpers/panel-harness.mjs。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { loadReact } from './helpers/real-dom.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const LOG_PATH = '/data/logs/c1.log'
const LOG_URL = `/api/dsh-run-dashboard/runs/run-1/raw?workspaceId=${WS_A.workspaceId}`

const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  logPath: `/data/logs/${configId}.log`,
  ...patch,
})

// 假时钟:接管 window.performance.now,按注入的 ms 推进,不真等
const installClock = (plugin, start = 1000) => {
  let now = start
  const perf = plugin.dom.window.performance
  const original = perf.now.bind(perf)
  perf.now = () => now
  // 同步也给 globalThis.performance 换一份:client 从全局读 performance
  const originalGlobal = globalThis.performance.now.bind(globalThis.performance)
  globalThis.performance.now = () => now
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
    },
    restore: () => {
      perf.now = original
      globalThis.performance.now = originalGlobal
    },
  }
}

const rowOf = (plugin, runId) => plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`)
const menuOf = (plugin) => plugin.document.querySelector('[data-role="row-menu"]')
const logButtonOf = (plugin) => menuOf(plugin)?.querySelector('[data-role="open-log-file"]') ?? null
const feedbackOf = (plugin, runId) => plugin.document.querySelector(`.rd-log .rd-log-tail[data-for="${runId}"]`)
const openMenu = async (plugin, runId) => {
  await plugin.click(rowOf(plugin, runId).querySelector('[data-role="row-more"]'))
  assert.ok(menuOf(plugin) !== null, '行内更多按钮打开行菜单')
}
const clickLogInMenu = async (plugin) => {
  // 两击之间只推进模拟时钟，避免整包负载下的真实计时器提前复位。
  loadReact().act(() => { logButtonOf(plugin).click() })
}

// 一行的夹具:一个配置、一个记录、一条日志读取
const mount = async ({ runs = [record('run-1', 'c1', 'stopped')], extra = null } = {}) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method, body }) => {
      if (extra !== null) {
        const answer = extra({ path, method, body })
        if (answer !== undefined) return answer
      }
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new' }
      if (path === '/runs') return { ok: true, runs }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

const spyOpen = (plugin, impl = () => ({})) => {
  const opened = []
  plugin.dom.window.open = (...args) => {
    opened.push(args)
    return impl(...args)
  }
  return opened
}

const spyClipboard = (plugin) => {
  const written = []
  Object.defineProperty(plugin.dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => written.push(text) },
  })
  return written
}

test('RAW-04:行内更多打开菜单,菜单内首次点击只变成「再次点击打开日志」且保留菜单;3 秒内第二次点击才打开', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  const opened = spyOpen(plugin)
  await openMenu(plugin, 'run-1')
  assert.ok(logButtonOf(plugin) !== null, '有记录的行菜单里有原始日志入口')
  assert.equal(logButtonOf(plugin).getAttribute('title'), `打开原始日志文件:${LOG_PATH}`, '悬停写明功能与保存路径')
  assert.equal(logButtonOf(plugin).textContent, '打开原始日志文件', '初始是打开日志项')
  assert.equal(feedbackOf(plugin, 'run-1'), null, '普通日志路径不显示行内异常提示')

  await clickLogInMenu(plugin)
  assert.ok(menuOf(plugin) !== null, '首次点击保留菜单')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'armed', '首次点击进入再次确认')
  assert.equal(logButtonOf(plugin).textContent, '再次点击打开日志', '首次点击变成按钮')
  assert.deepEqual(opened, [], '首次点击不打开文件')

  clock.advance(2999)
  await clickLogInMenu(plugin)
  assert.deepEqual(opened, [[LOG_URL, '_blank']], '3 秒内第二次点击才尝试打开')
  assert.equal(menuOf(plugin)?.querySelector('[data-open-state="armed"]') ?? null, null, '打开成功回到初始状态')
})

test('RAW-04:3 秒边界按 >= 3s 算过期:过期后点一次只重新起计时,不打开', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  const opened = spyOpen(plugin)
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  clock.advance(3000)
  await clickLogInMenu(plugin)
  assert.deepEqual(opened, [], '恰好 3 秒时不算第二次点击')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'armed', '过期那一次点击只重新起计时')

  clock.advance(2999)
  await clickLogInMenu(plugin)
  assert.deepEqual(opened, [[LOG_URL, '_blank']], '重新计时后 3 秒内第二次点击才打开')
})

test('RAW-04:失败保留原因与完整路径复制在菜单内;失焦、移出、模态框只复位倒计时不清原因;下一次点击清原因', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  const opened = spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  const written = spyClipboard(plugin)
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.deepEqual(opened, [[LOG_URL, '_blank']], '第二击确实尝试打开且只调用一次')
  assert.ok(menuOf(plugin) !== null, '失败后保留菜单')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '失败也回到初始状态')
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '菜单内保留失败原因')
  assert.equal(menuOf(plugin).querySelector('[data-role="copy-log-path"]') !== null, true, '菜单内保留完整路径复制')
  assert.equal(feedbackOf(plugin, 'run-1'), null, '失败提示只在菜单中,不放进行内异常区')

  // 失焦:复位只复位倒计时,失败原因还在
  plugin.document.querySelector('.rd-panel')?.dispatchEvent(new plugin.dom.window.Event('focusout', { bubbles: true }))
  await plugin.refresh()
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '失焦复位倒计时不清失败原因')

  // 移出面板:同样只复位倒计时
  plugin.document.querySelector('.rd-panel')?.dispatchEvent(new plugin.dom.window.Event('mouseout', { bubbles: true }))
  await plugin.refresh()
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '移出面板不清失败原因')

  // 关闭菜单再重新打开:失败原因还在
  plugin.document.querySelector('.rd-workspace__title').dispatchEvent(new plugin.dom.window.MouseEvent('mousedown', { bubbles: true }))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="row-menu"]'), null, '点别处关菜单')
  await openMenu(plugin, 'run-1')
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '重新打开菜单不清失败原因')
  // 右键菜单也只复位倒计时,不清失败原因
  await plugin.contextMenu(rowOf(plugin, 'run-1'))
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '右键菜单不清失败原因')
  // 再次点行内更多(close 后再开):只复位倒计时,不清失败原因
  plugin.document.querySelector('.rd-workspace__title').dispatchEvent(new plugin.dom.window.MouseEvent('mousedown', { bubbles: true }))
  await plugin.refresh()
  await openMenu(plugin, 'run-1')
  assert.ok(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') !== null, '行内更多不清失败原因')

  // 失败原因旁的复制按钮复制完整路径
  await plugin.click(menuOf(plugin).querySelector('[data-role="copy-log-path"]'))
  assert.deepEqual(written, [LOG_PATH], '失败原因旁的复制按钮复制完整路径')

  // 用户下一次点击:旧失败原因清掉,倒计时重新开始
  await clickLogInMenu(plugin)
  assert.equal(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]') ?? null, null, '用户下一次点击清掉失败原因')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'armed', '下一次点击重新起计时')
})

test('RAW-04:超时(3 秒无人点)自动复位倒计时', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  await openMenu(plugin, 'run-1')

  // 起计时,3 秒无人点:过期后任何一次重渲都回初始状态(不靠真等 3 秒)
  await clickLogInMenu(plugin)
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'armed')
  clock.advance(3001)
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  await openMenu(plugin, 'run-1')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '超时自动回到初始状态')
  assert.equal(plugin.pageSession?.logOpen?.armedAt, null, '超时复位了倒计时起点')

  // 3 秒内没有第二次点击,不会打开
  const opened = spyOpen(plugin)
  await clickLogInMenu(plugin)
  clock.advance(3001)
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  await openMenu(plugin, 'run-1')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '超时后回到初始状态')
  assert.deepEqual(opened, [], '超时后不会触发打开')
})

test('RAW-04:切换实例清除倒计时与失败原因', async (t) => {
  const plugin = await mount({ runs: [record('run-1', 'c1', 'stopped'), record('run-2', 'c2', 'stopped')] })
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/, '失败原因在')

  // 失败后菜单保留着;切到另一条记录(关菜单,点另一行):旧记录的失败原因与倒计时一起清掉
  plugin.document.querySelector('.rd-workspace__title').dispatchEvent(new plugin.dom.window.MouseEvent('mousedown', { bubbles: true }))
  await plugin.refresh()
  await plugin.click(rowOf(plugin, 'run-2'))
  assert.equal(plugin.document.querySelector('[data-role="open-log-failure"]'), null, '切换实例后失败原因清掉')
  await openMenu(plugin, 'run-2')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '新实例是初始状态')
})

test('RAW-04:重新加载工作区清除失败原因', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/)

  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="open-log-failure"]'), null, '重新加载工作区后失败原因清掉')
})

test('RAW-04:收起再展开清除失败原因并复位倒计时', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/)

  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.document.querySelector('[data-role="open-log-failure"]'), null, '收起再展开后失败原因清掉')
  await openMenu(plugin, 'run-1')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '收起再展开后回到初始状态')
  assert.equal(menuOf(plugin).querySelector('[data-role="open-log-failure"]'), null, '收起再展开后菜单不显示失败原因')
})

test('RAW-04:代次切换清除失败原因(上一代的失败不挂在下一代旁边)', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  spyOpen(plugin, () => {
    throw new Error('host cannot open')
  })
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/)

  // 代次切换:重新读取拿回新一代的 runSeq(同一个 runId 换位)
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="open-log-failure"]'), null, '代次切换后失败原因清掉')
})

test('RAW-04:没有 window.open 时如实降级,只保留完整路径复制', async (t) => {
  const plugin = await mount()
  const clock = installClock(plugin)
  t.after(() => {
    clock.restore()
    return plugin.dispose()
  })
  // 宿主没有打开能力
  Object.defineProperty(plugin.dom.window, 'open', { configurable: true, writable: true, value: undefined })
  const written = spyClipboard(plugin)
  await openMenu(plugin, 'run-1')

  await clickLogInMenu(plugin)
  await clickLogInMenu(plugin)
  assert.ok(menuOf(plugin) !== null, '没有打开能力时保留菜单')
  assert.equal(logButtonOf(plugin).getAttribute('data-open-state'), 'idle', '打开失败回到初始状态')
  assert.match(menuOf(plugin)?.querySelector('[data-role="open-log-failure"]')?.textContent ?? '', /打不开|宿主没有打开文件的能力/, '说明打不开的原因')
  const copy = menuOf(plugin).querySelector('[data-role="copy-log-path"]')
  assert.ok(copy !== null, '只提供完整路径复制')
  await plugin.click(copy)
  assert.deepEqual(written, [LOG_PATH], '复制的是完整路径')
})
