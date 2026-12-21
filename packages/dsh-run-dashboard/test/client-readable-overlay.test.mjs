import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'
import domAssert from './helpers/dom-assert.mjs'

const sameNode = (actual, expected, message) => domAssert.equal(actual, expected, message)
const isTrue = (value, message) => assert.ok(value === true, message)

// 面板展开后，用真实按钮的读取链条观察设置损坏与工作区异常并列的状态。
async function open(routes) {
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: request => routes({ ...request, initial: false }),
  })
  await panel.refresh()
  const ball = panel.document.querySelector('.rd-ball')
  assert.ok(ball, '打开面板的悬浮球已挂载')
  await panel.click(ball)
  isTrue(panel.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '初始配置行已加载')
  return panel
}

function reload(panel) {
  const button = panel.document.querySelector('.rd-float-reload')
  assert.ok(button, '有工作区时可直接点击重新加载工作区')
  return panel.click(button)
}

test('全局设置损坏与文件级损坏并列：提示分开出现且修好设置后工作区异常仍在', async (t) => {
  let settings = { ok: true }
  let scan = () => scanOf('/work/a', [config('c1', 1000)], [], [])
  const panel = await open(({ path, initial }) => path === '/scan'
    ? initial ? scanOf('/work/a', [config('c1', 1000)], [], []) : scan()
    : path === '/settings' ? settings : path === '/runs' ? { ok: true, runs: [] } : { ok: true })
  t.after(() => panel.dispose())
  isTrue(panel.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '切换响应前配置行仍在')
  settings = {
    ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted',
    path: '/isolated/settings.json',
  }
  scan = () => ({ ok: false, code: 'config/corrupted', reason: 'syntax-error', detail: 'JSON 语法错误', workspace: '/work/a', tasksPath: '/work/a/.vscode/tasks.json', supplementPath: '/work/a/.dsh/run/configs.json', legacyPath: null })
  await panel.React.act(async () => {
    await reload(panel)
  })
  await panel.refresh()
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, 2, '确实完成了一次新的工作区读取')
  assert.equal(panel.pageSession.state.settingsCorrupted, true, '面板实际读取到全局设置损坏')
  assert.equal(panel.document.querySelector('[data-role="read-failure"]')?.getAttribute('data-kind'), 'config-corrupted', '工作区读取错误仍独立显示')
  const text = panel.document.querySelector('.rd-list-pane')?.textContent ?? ''
  assert.match(text, /全局设置文件损坏/, '设置错误与工作区错误在列表各自留一条')
  assert.ok(text.indexOf('全局设置文件损坏') > 0, '设置错误提示有实际可见节点')
  isTrue(panel.document.querySelector('.rd-row[data-config-id="c1"]') === null, '文件级损坏时按既有规则隐藏配置行')
  settings = { ok: true }
  await panel.React.act(async () => {
    await reload(panel)
  })
  assert.equal(panel.pageSession.state.settingsCorrupted, false, '修好设置即可经面板重新读取恢复')
  assert.ok(panel.document.querySelector('.rd-list-pane [data-notice-kind="anomaly"]')?.textContent.includes('文件语法错误'), '设置恢复不吞工作区错误')
  const repaired = panel.calls.filter(call => call.path === '/scan').length
  scan = () => scanOf('/work/a', [config('c1', 1000)], [], [])
  await panel.React.act(async () => { panel.document.querySelector('.rd-float-close')?.click() })
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, repaired, '收起面板不触发新的工作区读取')
  await panel.click(panel.document.querySelector('.rd-ball'))

  const completed = panel.calls.filter(call => call.path === '/scan').length
  await panel.React.act(async () => {
    await reload(panel)
  })
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, completed + 1, '重新加载按钮实际完成修复后的读取')
  assert.equal(panel.pageSession.state.loadFailure, null, '修好工作区后取消文件级读取错误')
  assert.equal(panel.pageSession.state.loaded?.path, '/work/a', '修好工作区后实际绑定读取结果')
  assert.equal(panel.document.body.textContent.trim().length > 0, true, '恢复后仍挂载可见的页面内容')
  assert.ok(panel.document.querySelector('.rd-row[data-config-id="c1"]'), '修好工作区后配置行恢复')
  assert.equal(panel.document.querySelector('[data-role="read-failure"]'), null, '恢复后读取失败提示收起')
})

test('没有文件损坏，全局设置损坏不改变普通与隐藏配置行、显示开关、选择和修复', async (t) => {
  let settings = { ok: true }
  let includeHidden = false
  const panel = await open(({ path, initial }) => path === '/scan'
    ? scanOf('/work/a', [
      config('c1', 1000), config('c2', 2000),
      { ...config('hidden', 3000), hidden: true },
      ...(includeHidden ? [{ ...config('later', 4000), hidden: true }] : []),
    ], [], [])
    : path === '/runs' ? { ok: true, runs: [] } : path === '/settings' ? settings : { ok: true })
  t.after(() => panel.dispose())
  const row = id => panel.document.querySelector(`.rd-row[data-config-id="${id}"]`)
  assert.ok(row('c1') && row('c2') && row('hidden') === null, '先有正常与隐藏两类配置')
  await panel.click(row('c1'))
  assert.equal(panel.document.querySelector('.rd-row--selected')?.getAttribute('data-config-id'), 'c1', '设置变化前选中 c1')
  settings = { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' }
  await panel.React.act(async () => { await reload(panel) })
  assert.equal(panel.pageSession.state.settingsCorrupted, true, '正常文件读取到设置错误')
  assert.equal(panel.document.querySelector('.rd-row--selected')?.getAttribute('data-config-id'), 'c1', '设置检查不改变正常选择')
  assert.equal(panel.pageSession.state.loadFailure, null, '设置错误不变成文件读取失败')
  assert.equal(panel.document.querySelector('[data-role="read-failure"]'), null, '不显示文件级失败提示')
  assert.ok(row('c1') && row('c2') && row('hidden') === null, '设置错误不改变普通与隐藏配置行')
  const notice = panel.document.querySelector('.rd-list-pane [data-notice-kind="anomaly"]')
  assert.match(notice?.textContent ?? '', /全局设置文件损坏/)
  includeHidden = true
  await panel.React.act(async () => { await reload(panel) })
  await panel.click(panel.document.querySelector('[data-role="show-hidden"]'))
  assert.ok(row('later'), '设置错误时可以通过显示隐藏配置得到新行')
  await panel.click(row('c1'))
  assert.equal(panel.document.querySelector('.rd-row--selected')?.getAttribute('data-config-id'), 'c1', '设置错误时仍可选择配置')
  includeHidden = false
  settings = { ok: true }
  const settingsReads = panel.calls.filter(call => call.path === '/settings' && call.method === 'GET').length
  const scans = panel.calls.filter(call => call.path === '/scan').length
  await panel.React.act(async () => { await reload(panel) })
  assert.equal(panel.calls.filter(call => call.path === '/settings' && call.method === 'GET').length, settingsReads + 1, '面板用真实重新读取恢复设置状态')
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, scans + 1, '修复设置也通过面板重新读取工作区')
  assert.equal(panel.pageSession.state.settingsCorrupted, false, '修复设置恢复独立状态')
  assert.equal(panel.document.querySelector('.rd-list-pane [data-notice-kind="anomaly"]'), null, '无其它异常时设置错误提示消失')
  assert.ok(row('c1') && !row('later'), '设置修复不重置列表显示的隐藏开关')
  assert.equal(panel.document.querySelector('.rd-row--selected')?.getAttribute('data-config-id'), 'c1', '设置修复不摇动已选中的配置')
  assert.match(panel.document.querySelector('.rd-float-title')?.textContent ?? '', /工作区 A/, '面板工作区标题不因设置异常消失')
})

test('没有前序异常时重新读取目标不可访问，目录恢复后配置行可达', async (t) => {
  let gone = false
  const scan = () => gone
    ? { ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' }
    : scanOf('/work/a', [config('c1', 1000)], [], [])
  const panel = await open(({ path, initial }) => path === '/scan'
    ? initial ? scanOf('/work/a', [config('c1', 1000)], [], []) : scan()
    : path === '/runs' ? { ok: true, runs: [] } : { ok: true })
  t.after(() => panel.dispose())
  isTrue(panel.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '先有可正常读取的工作区')
  assert.equal(panel.pageSession.state.loaded?.path, '/work/a', '首读已绑定目标')
  const before = panel.calls.length
  gone = true
  await panel.React.act(async () => {
    await reload(panel)
  })
  assert.equal([...new Set(panel.calls.slice(before).filter(call => call.method === 'GET').map(call => call.path))].every(path => ['/scan', '/runs', '/settings'].includes(path)), true, '目标读取及之后只访问读取接口，不写文件')
  assert.equal(panel.calls.filter(call => call.path === '/scan').length, 2, '确实完成了一次新的工作区读取')
  assert.equal(panel.pageSession.state.targetUnreachable, true, '不可访问状态已进入')
  const notice = [...panel.document.querySelectorAll('[data-notice-kind="anomaly"]')]
    .find(node => node.textContent.includes('工作区目录不可访问'))
  assert.ok(notice, '本次实际读取呈现目标不可访问')
  gone = false
  await reload(panel)
  isTrue(panel.document.querySelector('.rd-row[data-config-id="c1"]') !== null, '目标恢复时工作区读取不再被拒绝')
  assert.equal(panel.pageSession.state.targetUnreachable, false, '目标目录恢复后不可访问状态取消')
})
