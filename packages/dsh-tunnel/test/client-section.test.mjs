// 设置分区注册面 BDD: 0.2.0 只保留 settings.section, 旧主面板/侧栏/插件卡/捆绑配置全部移除。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createClientHarness, tick } from './support/client-harness.mjs'

const clientSource = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('Given 插件激活 When 注册 Then 设置分区与底部状态条各一条, 旧四类入口为零', () => {
  const harness = createClientHarness()
  harness.activate()
  assert.equal(harness.sectionCount(), 1)
  assert.equal(harness.bottomCount(), 1)
  assert.equal(harness.panelCount(), 0)
  assert.equal(harness.panellistCount(), 0)
  assert.equal(harness.pluginCardCount(), 0)
  const entry = [...harness.state.buckets.get('settings.section')][0]
  assert.deepEqual(entry.options, { name: 'settings.section', id: 'tunnel', order: 47, label: '穿透隧道' })
})

test('Given 分区已注册 When 挂载 Then 并行拉取隧道(带探活)与状态, 不提前扫端口', async () => {
  const harness = createClientHarness()
  harness.activate()
  harness.renderSection()
  await tick()
  assert.ok(harness.requests.some((request) => request.url === '/api/tunnel/tunnels?probe=1'))
  assert.ok(harness.requests.some((request) => request.url === '/api/tunnel/status'))
  assert.equal(harness.requests.some((request) => request.url.startsWith('/api/tunnel/ports')), false, '端口列表默认折叠, 不应自动扫描')
  assert.equal(harness.requests.some((request) => request.url.startsWith('/api/tunnel/logs')), false, '请求日志默认折叠, 不应自动拉取')
})

test('Given 页面隐藏 When 总线推送 Then 不请求; 恢复可见后只补一次', async () => {
  const harness = createClientHarness()
  harness.activate()
  harness.renderSection()
  await tick()
  const before = harness.requests.length
  harness.hidePage()
  harness.publish()
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before)
  harness.showPage()
  await tick()
  assert.equal(harness.requests.length, before + 2, '恢复可见补一次列表+状态请求')
})

test('Given 页面可见 When 总线推送 Then 每次推送刷新一次', async () => {
  const harness = createClientHarness()
  harness.activate()
  harness.renderSection()
  await tick()
  const before = harness.requests.length
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before + 2)
})

test('Given 分区卸载 When 再推送 Then 不再请求', async () => {
  const harness = createClientHarness()
  harness.activate()
  harness.renderSection()
  await tick()
  const before = harness.requests.length
  harness.dispose()
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before)
})

test('Given 操作菜单 When 源码检查 Then 菜单走 body portal 并固定定位(不被设置面板滚动区裁剪)', () => {
  assert.match(clientSource, /tu-menu--floating/)
  assert.match(clientSource, /createPortal\(menu, document\.body\)/)
  assert.match(clientSource, /position:fixed;right:auto;top:auto;z-index:1200/)
  assert.match(clientSource, /\.tu-set,\.tu-bottom,\.tu-float,\.tu-menu\{/, '菜单 portal 到 body 后必须自带颜色 token, 否则背景透明')
  assert.doesNotMatch(clientSource, /disabled: mode === 'edit'/, '隧道名在编辑弹窗里必须可改')
})

test('Given 源码 When 检查 Then 不再包含旧注册面与 sidebarTab 协议', () => {
  assert.doesNotMatch(clientSource, /slots\.register\(\s*\{\s*name:\s*'main'/)
  assert.doesNotMatch(clientSource, /sidebar\.panellist/)
  assert.doesNotMatch(clientSource, /settings\.plugin\.item/)
  assert.doesNotMatch(clientSource, /plugins\.bundle\.config/)
  assert.doesNotMatch(clientSource, /betterSidebar/)
  assert.doesNotMatch(clientSource, /sidebarTab/)
  assert.match(clientSource, /name: 'settings\.section', id: SECTION_ID, order: SECTION_ORDER, label: SECTION_LABEL/)
})

function findByText(node, text) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByText(child, text)
      if (hit !== null) return hit
    }
    return null
  }
  if (typeof node.type === 'string' && (node.props?.children ?? []).includes(text)) return node
  return findByText(node.props?.children, text)
}

function walk(node, visit) {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  visit(node)
  walk(node.props?.children, visit)
}

function findNode(tree, predicate) {
  let hit = null
  walk(tree, (node) => { if (hit === null && predicate(node)) hit = node })
  return hit
}

function nodesOf(tree, predicate) {
  const hits = []
  walk(tree, (node) => { if (predicate(node)) hits.push(node) })
  return hits
}

function buttonOfText(tree, text) {
  return findNode(tree, (node) => node.type === 'button' && (node.props?.children ?? []).includes(text))
}

// 展开请求日志卡片并等待列表加载完成(列表响应先于筛选/设置行渲染)
async function renderedLogs(harness) {
  harness.activate()
  harness.renderSection()
  await tick()
  let tree = harness.renderSection()
  const expand = findNode(tree, (node) => node.props?.['aria-label'] === '展开请求日志')
  assert.ok(expand, '请求日志卡片必须可展开')
  expand.props.onClick()
  tree = harness.renderSection()
  await tick()
  return harness.renderSection()
}

test('Given 请求日志展开 When 渲染 Then 筛选行有仅错误与清空, 设置行有控制台三档/落盘/单一保存', async () => {
  const harness = createClientHarness()
  const tree = await renderedLogs(harness)
  const optionNodes = nodesOf(tree, (node) => node.type === 'option')
  assert.deepEqual(optionNodes.map((node) => node.props.value), ['off', 'error', 'all'])
  assert.deepEqual(optionNodes.map((node) => node.props.children.join('')), ['关闭', '仅错误', '全部'])
  const select = findNode(tree, (node) => node.type === 'select')
  assert.equal(select.props.value, 'error', 'ui 未给值时代码内默认为 error')
  assert.equal(findNode(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '仅错误').props.checked, false)
  assert.equal(findNode(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '落盘').props.checked, false)
  const settings = findNode(tree, (node) => node.props?.className === 'tu-card__settings')
  assert.ok(settings, '设置行独立于筛选行')
  assert.equal(nodesOf(settings, (node) => node.type === 'button' && (node.props?.children ?? []).includes('保存')).length, 1, '三项设置只共用一个保存按钮')
  assert.ok(buttonOfText(tree, '清空'), '必须有清空按钮')
  assert.ok(findByText(tree, '写入宿主终端, 错误与中断始终记录在 error 档'), '控制台说明要说明终端语义')
  assert.ok(findByText(tree, 'dataDir/requests.log, 2MiB 轮转, 不含请求头'), '落盘说明要说明文件形态')
})

test('Given 服务端已有输出设置 When 展开 Then 控制台与落盘按 ui 回填', async () => {
  const harness = createClientHarness({ ui: { requestLogConsole: 'all', requestLogFile: true } })
  const tree = await renderedLogs(harness)
  assert.equal(findNode(tree, (node) => node.type === 'select').props.value, 'all')
  assert.equal(findNode(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '落盘').props.checked, true)
})

test('Given 日志已展开 When 点击清空 Then POST /logs/clear 带 JSON 空体并重新加载列表', async () => {
  const harness = createClientHarness()
  const tree = await renderedLogs(harness)
  const before = harness.requests.filter((request) => request.url === '/api/tunnel/logs?limit=2000').length
  await buttonOfText(tree, '清空').props.onClick()
  await tick()
  await tick()
  const clears = harness.requests.filter((request) => request.url === '/api/tunnel/logs/clear')
  assert.equal(clears.length, 1)
  assert.equal(clears[0].method, 'POST')
  assert.deepEqual(clears[0].body, {}, '清空必须发 JSON {} 而不是空体')
  assert.equal(harness.requests.filter((request) => request.url === '/api/tunnel/logs?limit=2000').length, before + 1, '成功后重新加载')
})

test('Given 设置行 When 点击保存 Then 三项合并 POST /ui-settings 并重新加载', async () => {
  const harness = createClientHarness()
  const tree = await renderedLogs(harness)
  const before = harness.requests.filter((request) => request.url === '/api/tunnel/logs?limit=2000').length
  const settings = findNode(tree, (node) => node.props?.className === 'tu-card__settings')
  const saveButton = findNode(settings, (node) => node.type === 'button' && (node.props?.children ?? []).includes('保存'))
  assert.ok(saveButton, '设置行必须有保存按钮')
  await saveButton.props.onClick()
  await tick()
  await tick()
  const saves = harness.requests.filter((request) => request.url === '/api/tunnel/ui-settings')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].method, 'POST')
  assert.deepEqual(saves[0].body, { requestLogLimit: 500, requestLogConsole: 'error', requestLogFile: false }, '保留条数/控制台/落盘一次提交')
  assert.equal(harness.requests.filter((request) => request.url === '/api/tunnel/logs?limit=2000').length, before + 1, '成功后重新加载')
})

test('Given 日志行 When 点击 Then 按 id 懒加载详情, 同条再点收起, 换条只保留一条', async () => {
  const harness = createClientHarness()
  harness.state.logItems = [
    { id: 7, at: '2026-12-06T06:00:00.000Z', tunnel: 'app', targetPort: 8090, client: '127.0.0.1', kind: 'http', method: 'GET', path: '/first', status: 200, ms: 3, durationMs: 5, bytes: 10, reqHeaders: { host: 'app.localhost' }, resHeaders: { 'content-type': 'text/plain' } },
    { id: 6, at: '2026-12-06T05:59:00.000Z', tunnel: 'app', targetPort: 8090, client: '127.0.0.1', kind: 'http', method: 'GET', path: '/second', status: 404, ms: 2, durationMs: 4, bytes: 9 },
  ]
  let tree = await renderedLogs(harness)
  const rows = nodesOf(tree, (node) => node.props?.className === 'tu-log__toggle')
  assert.equal(rows.length, 2)
  rows[0].props.onClick()
  await tick()
  await tick()
  tree = harness.renderSection()
  assert.ok(harness.requests.some((request) => request.url === '/api/tunnel/logs/7'), '展开才请求单条详情')
  assert.ok(findByText(tree, '8090 (本机)'), '详情展示目标(本机时标出)')
  assert.ok(findByText(tree, 'app.localhost'), '详情展示请求头')
  assert.equal(nodesOf(tree, (node) => node.props?.className === 'tu-log__detail').length, 1, '同一时刻只展开一条')
  nodesOf(tree, (node) => node.props?.className === 'tu-log__toggle')[0].props.onClick()
  await tick()
  tree = harness.renderSection()
  assert.equal(nodesOf(tree, (node) => node.props?.className === 'tu-log__detail').length, 0, '再次点击同一条收起')
  assert.equal(harness.requests.filter((request) => request.url === '/api/tunnel/logs/7').length, 1, '收起不重复请求')
  nodesOf(tree, (node) => node.props?.className === 'tu-log__toggle')[1].props.onClick()
  await tick()
  await tick()
  assert.ok(harness.requests.some((request) => request.url === '/api/tunnel/logs/6'), '切到另一条再按 id 加载')
})

test('Given 日志行 When 检查源码 Then 行按钮带 aria-expanded, 迟到响应按 openIdRef 丢弃且不轮询', () => {
  assert.match(clientSource, /request\('GET', '\/logs\/' \+ encodeURIComponent\(String\(id\)\)\)/)
  assert.match(clientSource, /'aria-expanded': expanded/)
  assert.match(clientSource, /openIdRef\.current !== id/, '换条后丢弃迟到响应')
  assert.match(clientSource, /expanded: openId === item\.id/, '同一时刻只有展开中的那一条渲染详情')
  assert.doesNotMatch(clientSource, /setInterval\(/, '不新增轮询')
  assert.match(clientSource, /requestLogMsText\(item\.durationMs\)/, '列表行展示总耗时')
})

test('Given 375px 视口 When 检查样式 Then 筛选行可换行且详情长值可断行', () => {
  assert.match(clientSource, /\.tu-card__filter\{[^}]*flex-wrap:wrap/)
  assert.match(clientSource, /\.tu-card__settings\{[^}]*flex-wrap:wrap/)
  assert.match(clientSource, /\.tu-log__field-value\{[^}]*overflow-wrap:anywhere/)
  assert.match(clientSource, /\.tu-log__header\{[^}]*overflow-wrap:anywhere/)
  assert.match(clientSource, /\.tu-input--select\{[^}]*height:28px/)
})

async function renderedSection(harness) {
  harness.activate()
  harness.renderSection()
  await tick()
  return harness.renderSection()
}

test('Given 已开放隧道行 When 点击行内停用 Then 直接 PATCH enabled=false, 不必打开更多菜单', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] })
  const tree = await renderedSection(harness)
  const toggle = findByText(tree, '停用')
  assert.ok(toggle, '行内必须有快捷停用按钮')
  assert.equal(String(toggle.props.className).includes('tu-menu__item'), false, '快捷停启不得藏在 ⋯ 菜单里')
  await toggle.props.onClick()
  const patch = harness.requests.find((request) => request.method === 'PATCH')
  assert.equal(patch?.url, '/api/tunnel/tunnels/app')
  assert.deepEqual(patch.body, { enabled: false })
})

test('TUN-05 停用成功但未写盘时，回读失败也不丢失告警，成功回读才更新', async () => {
  const options = { rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] }
  const harness = createClientHarness(options)
  const tree = await renderedSection(harness)
  options.persistenceWarning = '测试写盘失败'
  options.listFailure = '列表回读失败'
  await findByText(tree, '停用').props.onClick()
  await tick()
  assert.match(JSON.stringify(harness.renderSection()), /测试写盘失败/)
  options.persistenceWarning = undefined
  options.listFailure = undefined
  harness.publish()
  await tick()
  assert.doesNotMatch(JSON.stringify(harness.renderSection()), /测试写盘失败/)
})

test('TUN-07 变更前的旧刷新不能清除新告警，单次补拉失败后仍显示写盘风险', async () => {
  const options = {
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
    // 模拟公共刷新器：在途时只记一次待补拉，不并行发第二组请求。
    createSnapshotRefresh(load) {
      let running = false, pending = false
      return {
        async refresh() {
          if (running) { pending = true; return }
          running = true
          do { pending = false; await load() } while (pending)
          running = false
        },
        dispose() { pending = false },
      }
    },
  }
  const harness = createClientHarness(options)
  const listCount = () => harness.requests.filter(r => r.url === '/api/tunnel/tunnels?probe=1').length
  const screen = () => JSON.stringify(harness.renderSection())
  await renderedSection(harness)
  const old = Promise.withResolvers(), retry = Promise.withResolvers()
  options.statusBarrier = old.promise
  harness.setUi({ idleStopMinutes: 37 })
  harness.publish()
  await tick()
  options.persistenceWarning = '未写盘，重启可能重新开放'
  options.listFailure = '列表回读失败'
  options.statusBarrier = retry.promise
  harness.setUi({ idleStopMinutes: 12 })
  await findByText(harness.renderSection(), '停用').props.onClick()
  harness.publish()
  assert.equal(listCount(), 2)
  const afterWrite = screen()
  old.resolve()
  await tick()
  const afterOldRead = screen()
  retry.resolve()
  await tick()
  const afterRetry = screen()
  assert.equal(listCount(), 3, '补拉只有一次')
  assert.deepEqual([afterWrite, afterOldRead, afterRetry].map(frame => frame.includes('未写盘，重启可能重新开放')), [true, true, true])
  assert.doesNotMatch(afterOldRead, /已开启 · 37 分钟/)
  assert.match(afterRetry, /列表回读失败/)
  assert.match(afterRetry, /已开启 · 12 分钟/)
  options.statusBarrier = options.persistenceWarning = options.listFailure = undefined
  harness.publish()
  await tick()
  assert.doesNotMatch(screen(), /未写盘|列表回读失败/)
})

test('Given 已停用隧道行 When 点击行内启用 Then 直接 PATCH enabled=true', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: false }] })
  const tree = await renderedSection(harness)
  const toggle = findByText(tree, '启用')
  assert.ok(toggle, '已停用行必须给出一键恢复入口')
  assert.equal(String(toggle.props.className).includes('tu-menu__item'), false)
  await toggle.props.onClick()
  const patch = harness.requests.find((request) => request.method === 'PATCH')
  assert.deepEqual(patch.body, { enabled: true })
})

test('Given 行内已有快捷停启 When 检查源码 Then ⋯ 菜单不再重复同一动作', () => {
  assert.doesNotMatch(clientSource, /onClick: \(\) => \{ onToggle\(row\); closeMenu\(\) \}/, '停启只有一个入口')
})

test('Given 本机服务折叠 When 点击卡头标题区 Then 整行热区展开并扫描端口', async () => {
  const harness = createClientHarness()
  const tree = await renderedSection(harness)
  const toggle = findNode(tree, (node) => node.props?.['aria-label'] === '展开本机服务')
  assert.ok(toggle, '本机服务卡片必须可展开')
  assert.equal(toggle.props.className, 'tu-card__toggle', '展开热区是卡头条本身, 不是小三角按钮')
  const texts = []
  walk(toggle, (node) => { if (typeof node.props?.children?.[0] === 'string') texts.push(node.props.children[0]) })
  assert.ok(texts.includes('本机服务'), '标题必须落在热区按钮内')
  assert.ok(texts.includes('展开后扫描'), '元信息必须落在热区按钮内')
  toggle.props.onClick()
  await tick()
  const expandedTree = harness.renderSection()
  await tick()
  assert.ok(harness.requests.some((request) => request.url.startsWith('/api/tunnel/ports')), '点击后按需扫描端口')
  const collapse = findNode(expandedTree, (node) => node.props?.['aria-label'] === '收起本机服务')
  assert.equal(collapse.props['aria-expanded'], true)
  collapse.props.onClick()
  await tick()
  assert.ok(findNode(harness.renderSection(), (node) => node.props?.['aria-label'] === '展开本机服务'), '再点卡头收起')
})

test('Given 请求日志折叠 When 点击卡头标题区 Then 整行热区展开并加载列表, 刷新按钮不误折叠', async () => {
  const harness = createClientHarness()
  harness.activate()
  harness.renderSection()
  await tick()
  let tree = harness.renderSection()
  const toggle = findNode(tree, (node) => node.props?.['aria-label'] === '展开请求日志')
  assert.ok(toggle, '请求日志卡片必须可展开')
  assert.equal(toggle.props.className, 'tu-card__toggle', '展开热区是卡头条本身, 不是小三角按钮')
  const texts = []
  walk(toggle, (node) => { if (typeof node.props?.children?.[0] === 'string') texts.push(node.props.children[0]) })
  assert.ok(texts.includes('请求日志'), '标题必须落在热区按钮内')
  assert.ok(texts.includes('展开后加载'), '元信息必须落在热区按钮内')
  assert.equal(nodesOf(toggle.props.children, (node) => typeof node?.type === 'string' && node.type === 'button').length, 0, '热区内禁止再嵌按钮')
  toggle.props.onClick()
  await tick()
  tree = harness.renderSection()
  await tick()
  assert.ok(harness.requests.some((request) => request.url.startsWith('/api/tunnel/logs?limit=')), '展开后按需加载列表')
  const head = findNode(tree, (node) => String(node.props?.className ?? '').includes('tu-card__head--toggle') && String(node.props?.className ?? '').includes('tu-card__head '))
  const actions = findNode(head, (node) => node.props?.className === 'tu-card__actions')
  const refresh = findNode(actions, (node) => node.type === 'button')
  assert.ok(refresh, '刷新按钮独立于热区')
  const before = harness.requests.length
  await refresh.props.onClick()
  await tick()
  await tick()
  assert.ok(harness.requests.length > before, '刷新直接重载, 不改折叠态')
  assert.ok(findNode(harness.renderSection(), (node) => node.props?.['aria-label'] === '收起请求日志'), '仍处于展开态')
})

test('Given 可展开卡头 When 检查源码 Then 本机服务与请求日志同构, 窄屏规则按修饰类通用', () => {
  assert.equal((clientSource.match(/className: 'tu-card__head tu-card__head--toggle'/g) ?? []).length, 2, '两张可展开卡同构')
  assert.equal((clientSource.match(/className: 'tu-card__toggle'/g) ?? []).length, 2)
  assert.doesNotMatch(clientSource, /className: 'tu-button tu-button--ghost tu-button--sm',\s*'aria-expanded'/, '不再使用小按钮承载展开')
  assert.match(clientSource, /@container tu-set \(max-width:380px\)\{[^@]*\.tu-card__head--toggle \.tu-card__toggle\{[^}]*min-height:44px/, '窄屏热区保持触控高度')
})

test('Given 本机服务卡头 When 检查 DOM 与样式 Then 操作区独立于热区且三角不单独成按钮', async () => {
  const harness = createClientHarness()
  const tree = await renderedSection(harness)
  const toggle = findNode(tree, (node) => node.props?.className === 'tu-card__toggle')
  assert.ok(toggle, '卡头热区按钮存在')
  assert.equal(nodesOf(toggle.props.children, (node) => typeof node?.type === 'string' && node.type === 'button').length, 0, '热区内禁止再嵌按钮, 避免点开关误折叠')
  const head = findNode(tree, (node) => String(node.props?.className ?? '').includes('tu-card__head--toggle'))
  assert.ok(head, '可展开卡头带修饰类, 不污染无展开的卡片')
  assert.match(clientSource, /\.tu-card__toggle\{[^}]*flex:1 1 auto/, '热区撑满剩余宽度')
  assert.match(clientSource, /\.tu-card__toggle\{[^}]*align-self:stretch/, '热区纵向铺满卡头')
  assert.match(clientSource, /\.tu-card__chev\{[^}]*pointer-events:none/, '三角不拦截点击, 交由整行按钮处理')
})
