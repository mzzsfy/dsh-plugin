// 底部状态条 BDD: 宿主 shell.bottom 槽常驻提示已开放隧道,
// 只在有启用隧道时占位; 数据走与设置分区同一 REST, 由总线推送 + 可见性门控刷新。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createClientHarness, tick } from './support/client-harness.mjs'

const clientSource = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

// 落点偏好是一次 GET /status 之后的异步决定: 等到它落地(底栏被撤下)再断言
async function settle(harness) {
  for (let round = 0; round < 5; round += 1) await tick()
}

test('Given 插件激活 When 注册 Then 底部状态条与设置分区各一条, 旧入口为零', () => {
  const harness = createClientHarness()
  harness.activate()
  assert.equal(harness.bottomCount(), 1)
  assert.equal(harness.sectionCount(), 1)
  assert.equal(harness.panelCount(), 0)
  assert.equal(harness.panellistCount(), 0)
})

test('Given 状态条挂载 When 首次加载 Then 只拉隧道列表(不探活), 不扫描端口', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] })
  harness.activate()
  harness.renderBottom()
  await tick()
  assert.ok(harness.requests.some((request) => request.url === '/api/tunnel/tunnels'))
  assert.equal(harness.requests.some((request) => request.url.includes('probe=')), false, '状态条不得触发逐隧道探活')
  assert.equal(harness.requests.some((request) => request.url.startsWith('/api/tunnel/ports')), false, '状态条不得扫描端口')
})

test('Given 页面隐藏 When 总线推送 Then 不请求; 恢复可见后只补一次', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] })
  harness.activate()
  harness.renderBottom()
  await tick()
  const before = harness.requests.length
  harness.hidePage()
  harness.publish()
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before)
  harness.showPage()
  await tick()
  assert.equal(harness.requests.length, before + 1, '恢复可见只补一次列表请求')
})

test('Given 总线推送 When 页面可见 Then 每次推送刷新一次', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] })
  harness.activate()
  harness.renderBottom()
  await tick()
  const before = harness.requests.length
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before + 1)
})

test('Given 插件卸载 When 总线推送 Then 不再请求', async () => {
  const harness = createClientHarness({ rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }] })
  harness.activate()
  harness.renderBottom()
  await tick()
  const before = harness.requests.length
  harness.dispose()
  harness.publish()
  await tick()
  assert.equal(harness.requests.length, before)
})

test('Given 状态条实现 When 检查源码 Then 不引入周期轮询, 样式带包前缀与标记', () => {
  assert.equal(/setInterval\(/.test(clientSource), false, '状态条不得以短轮询刷新')
  assert.equal(/name: 'shell\.bottom'/.test(clientSource), true)
  assert.equal(/tu-bottom/.test(clientSource), true)
  assert.equal(/tu-bottom__list|tu-bottom__item/.test(clientSource), false, '底部状态条固定单行, 不展开列表')
  assert.equal(/tu-bottom__open/.test(clientSource), true, '单行整体可点击打开详情')
  assert.equal(/'POST', '\/stop'/.test(clientSource), true, '状态条提供一键停止全部')
  assert.doesNotMatch(clientSource, /全部关闭/, '停止不是删除, 不得使用关闭语义文案')
})

function findByClass(node, className) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByClass(child, className)
      if (hit !== null) return hit
    }
    return null
  }
  if (String(node.props?.className ?? '').split(/\s+/).includes(className)) return node
  return findByClass(node.props?.children, className)
}

async function renderedBottom(harness) {
  harness.activate()
  harness.renderBottom()
  await tick()
  return harness.renderBottom()
}

test('Given 两条隧道运行中 When 点击底部停止 Then 调 POST /api/tunnel/stop 并提示停止条数, 不删除条目', async () => {
  const harness = createClientHarness({
    rows: [
      { name: 'app', targetPort: 8090, entry: 'path', enabled: true, createdAt: '2026-11-17T11:00:00.000Z' },
      { name: 'web', targetPort: 8091, entry: 'subdomain', enabled: true, createdAt: '2026-11-17T11:30:00.000Z' },
    ],
    stopResult: { stopped: 2, total: 2 },
  })
  const tree = await renderedBottom(harness)
  const stop = findByClass(tree, 'tu-bottom__stop')
  assert.ok(stop, '底部条必须提供停止按钮')
  assert.equal(stop.props.disabled, false)
  await stop.props.onClick()
  const posted = harness.requests.find((request) => request.url === '/api/tunnel/stop')
  assert.equal(posted?.method, 'POST')
  assert.equal(harness.requests.some((request) => request.method === 'DELETE'), false, '停止不是删除')
  assert.equal(harness.state.toasts.length, 1)
  assert.match(harness.state.toasts[0].text, /2 条/)
  assert.equal(harness.state.toasts[0].kind, 'ok')
  // 服务端停用后总线推送: 空态不再占位
  harness.state.rows = harness.state.rows.map((row) => ({ ...row, enabled: false }))
  harness.publish()
  await tick()
  assert.equal(harness.renderBottom(), null, '全部停用后底部条必须消失')
})

test('TUN-05 运行期停止但未持久化，底栏提示重启风险', async () => {
  const h = createClientHarness({
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
    stopResult: { stopped: 1, total: 1, persistenceWarning: '写盘失败，重启可能重新开放' },
  })
  await findByClass(await renderedBottom(h), 'tu-bottom__stop').props.onClick()
  assert.match(h.state.toasts[0].text, /已停止.*写盘失败.*重启/)
  assert.notEqual(h.state.toasts[0].kind, 'ok')
})

test('Given 停止全部失败 When 点击底部停止 Then 提示错误且按钮回到可重试', async () => {
  const harness = createClientHarness({
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
    stopFailure: '系统繁忙',
  })
  const tree = await renderedBottom(harness)
  await findByClass(tree, 'tu-bottom__stop').props.onClick()
  assert.equal(harness.state.toasts.length, 1)
  assert.equal(harness.state.toasts[0].kind, 'error')
  assert.match(harness.state.toasts[0].text, /系统繁忙/)
  const again = findByClass(harness.renderBottom(), 'tu-bottom__stop')
  assert.equal(again.props.disabled, false, '失败后必须允许重试')
})

test('Given 偏好为悬浮 When 激活 Then 只挂悬浮层, 底栏不注册(给其它插件让位)', async () => {
  const harness = createClientHarness({ ui: { statusBarPosition: 'float' } })
  harness.activate()
  await settle(harness)
  assert.equal(harness.bottomCount(), 0, '悬浮态不得占用 single 底栏槽')
  assert.equal(harness.overlayCount(), 1)
  assert.equal(harness.sectionCount(), 1)
})

test('Given 偏好为悬浮 When 底栏被其它插件占用 Then 激活不抛错且保持悬浮', async () => {
  const harness = createClientHarness({
    ui: { statusBarPosition: 'float' },
    bottomOccupied: true,
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
  })
  harness.activate()
  await settle(harness)
  assert.equal(harness.bottomCount(), 0)
  assert.equal(harness.overlayCount(), 1)
  // 首帧还没量到尺寸: 观察器挂上后才出可见胶囊, 与真机首帧一致
  harness.renderFloat()
  await settle(harness)
  const tree = harness.renderFloat()
  assert.ok(findByClass(tree, 'tu-float__main'), '悬浮胶囊必须可点开详情')
  assert.ok(findByClass(tree, 'tu-float__stop'), '悬浮胶囊必须保留停止全部')
})

test('Given 悬浮已让位 When 偏好改回底栏且底栏空出 Then 下一次总线下发即退回底栏', async () => {
  const harness = createClientHarness({
    ui: { statusBarPosition: 'float' },
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
  })
  harness.activate()
  await settle(harness)
  assert.equal(harness.overlayCount(), 1)
  harness.setUi({ statusBarPosition: 'bottom' })
  harness.publish()
  await settle(harness)
  assert.equal(harness.bottomCount(), 1, '底栏空着时必须让回')
  assert.equal(harness.overlayCount(), 0, '同一时刻只挂一处')
})

test('Given 悬浮已让位 When 偏好改回底栏但底栏仍被占用 Then 继续悬浮不抛错', async () => {
  const harness = createClientHarness({
    ui: { statusBarPosition: 'float' },
    rows: [{ name: 'app', targetPort: 8090, entry: 'path', enabled: true }],
  })
  harness.activate()
  await settle(harness)
  harness.occupyBottom()
  harness.setUi({ statusBarPosition: 'bottom' })
  harness.publish()
  await settle(harness)
  assert.equal(harness.bottomCount(), 0)
  assert.equal(harness.overlayCount(), 1, '底栏被占用时退回底栏会顶掉别人, 必须继续悬浮')
})

test('Given 悬浮态 When 总线下发 Then 只读 /status 判占用, 不重复拉隧道列表', async () => {
  const harness = createClientHarness({ ui: { statusBarPosition: 'float' } })
  harness.activate()
  await settle(harness)
  const before = harness.requests.length
  harness.publish()
  await settle(harness)
  const fresh = harness.requests.slice(before)
  assert.equal(fresh.filter((request) => request.url === '/api/tunnel/status').length, 1)
  assert.equal(fresh.some((request) => request.url === '/api/tunnel/tunnels'), false, '切换判定不得额外拉列表')
})

test('Given 底栏态 When 激活 Then 只读一次停靠偏好, 不订阅总线', async () => {
  const plain = createClientHarness({})
  plain.activate()
  await settle(plain)
  assert.deepEqual(plain.requests.map((request) => request.url), ['/api/tunnel/status'], '底栏态只读一次偏好')
  assert.equal(plain.state.subscriptions.size, 0, '底栏态不订阅总线, 请求节奏与改动前一致')
  assert.equal(plain.bottomCount(), 1)
})

test('Given 悬浮胶囊 When 源码检查 Then 挂 shell.overlay 且与底栏错开优先级', () => {
  assert.match(clientSource, /name: 'shell\.overlay', id: SECTION_ID/)
  assert.match(clientSource, /statusBarPriorityOf\(mount\)/)
  assert.doesNotMatch(clientSource, /\{ name: 'shell\.bottom' \}/, '底栏注册必须带非默认优先级, 否则与其它插件同竞争力')
  assert.match(clientSource, /tu-float/, '悬浮位样式必须带包前缀')
  assert.match(clientSource, /pointer-events:auto/, '宿主悬浮层默认穿透, 胶囊必须自己领回指针事件')
})
