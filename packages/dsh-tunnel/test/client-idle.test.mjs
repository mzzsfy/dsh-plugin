// 设置页「空闲自动停用」卡片: 渲染契约(默认开启 10 分钟 / 关闭态)与保存写回。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createClientHarness, tick } from './support/client-harness.mjs'

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.props?.children, predicate, out)
  return out
}

const findInput = (tree, type) => findAll(tree, (node) => node.type === 'input' && node.props?.type === type)[0]
const findButton = (tree, label) => findAll(tree, (node) => node.type === 'button' && textOf(node).trim() === label).at(-1)

const liveRow = {
  name: 'live',
  entry: 'path',
  targetPort: 8090,
  enabled: true,
  active: true,
  status: 'online',
  createdAt: '2026-12-01T00:00:00.000Z',
  lastAccessAt: '2026-12-04T00:00:00.000Z',
  stats: { requests: 1, errors: 0, lastAccessAt: '2026-12-04T00:00:00.000Z', lastStatus: 200, lastError: null },
}

const sectionOf = (ui, rows = [liveRow]) => {
  const harness = createClientHarness({ ui, rows })
  harness.activate()
  return harness
}

test('Given 默认偏好 When 渲染设置分区 Then 空闲停用卡片默认开启 10 分钟', async () => {
  const harness = sectionOf()
  let tree = harness.renderSection()
  await tick()
  tree = harness.renderSection()
  const text = textOf(tree)
  assert.match(text, /空闲自动停用/)
  assert.match(text, /无请求时自动停用/)
  assert.match(text, /已开启/, '默认必须开启')
  assert.match(text, /HTTP.*握手.*帧.*不续期/)
  assert.match(text, /在途 HTTP.*暂缓.*断开.*WebSocket/)
  assert.match(text, /空闲 10 分钟自动停用/, '列表头要暴露当前策略')
  const checkbox = findInput(tree, 'checkbox')
  assert.equal(checkbox.props.checked, true)
  const minutes = findAll(tree, (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.equal(minutes.props.value, '10')
  assert.equal(minutes.props.disabled, false)
})

test('Given 修改分钟数 When 保存 Then POST /ui-settings 携带新阈值', async () => {
  const harness = sectionOf()
  harness.renderSection()
  await tick()
  const minutes = findAll(harness.renderSection(), (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.ok(minutes.props.onChange)
  minutes.props.onChange({ target: { value: '5' } })
  const save = findButton(harness.renderSection(), '保存')
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await tick()
  const saved = harness.requests.find((entry) => entry.url === '/api/tunnel/ui-settings' && entry.method === 'POST')
  assert.deepEqual(saved.body, { idleStopMinutes: 5 })
})

test('Given 关闭开关 When 保存 Then 写回 0 且输入框禁用', async () => {
  const harness = sectionOf()
  harness.renderSection()
  await tick()
  const checkbox = findInput(harness.renderSection(), 'checkbox')
  checkbox.props.onChange({ target: { checked: false } })
  const tree = harness.renderSection()
  const disabledMinutes = findAll(tree, (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.equal(disabledMinutes.props.disabled, true)
  assert.match(textOf(tree), /已开启.*未保存/, 'TUN-02 草稿不得冒充生效')
  assert.doesNotMatch(textOf(tree), /已关闭/)
  const save = findButton(tree, '保存')
  save.props.onClick()
  await tick()
  const saved = harness.requests.find((entry) => entry.url === '/api/tunnel/ui-settings' && entry.method === 'POST')
  assert.deepEqual(saved.body, { idleStopMinutes: 0 })
  assert.match(textOf(harness.renderSection()), /空闲停用已关闭/)
})

test('TUN-02 状态请求失败不展示默认值，重试恢复显式关闭', async () => {
  const options = { rows: [liveRow], ui: { idleStopMinutes: 0 }, statusFailure: '状态不可用' }
  const h = createClientHarness(options)
  h.activate()
  const idleSwitch = tree => findAll(tree, node => node.props?.['aria-label'] === '无请求时自动停用')[0]
  assert.equal(idleSwitch(h.renderSection()), undefined)
  await tick()
  const tree = h.renderSection()
  assert.match(textOf(tree), /状态不可用.*刷新/)
  assert.equal(idleSwitch(tree), undefined)
  assert.doesNotMatch(textOf(tree), /已开启|空闲 10 分钟自动停用/)
  options.statusFailure = undefined
  findButton(tree, '刷新').props.onClick()
  await tick()
  assert.equal(idleSwitch(h.renderSection()).props.checked, false)
})

test('TUN-02 保存被拒，草稿不覆盖已确认的停用策略', async () => {
  const h = createClientHarness({ ui: { idleStopMinutes: 0 }, saveFailure: '写入被拒' })
  h.activate()
  h.renderSection()
  await tick()
  findInput(h.renderSection(), 'checkbox').props.onChange({ target: { checked: true } })
  await findButton(h.renderSection(), '保存').props.onClick()
  const tree = h.renderSection()
  assert.match(textOf(tree), /已关闭.*未保存.*写入被拒/)
  assert.equal(findInput(tree, 'checkbox').props.checked, true)
})

test('TUN-05 空表仍展示删除未持久化的风险', async () => {
  const h = createClientHarness({ rows: [], persistenceWarning: '写盘失败，重启可能恢复旧表' })
  h.activate()
  h.renderSection()
  await tick()
  assert.match(textOf(h.renderSection()), /写盘失败.*重启/)
})

test('Given 服务端阈值变化 When 重渲染 Then 回填新值; 仅后台刷新不覆盖编辑中的数字', async () => {
  // 前置条件: 总线推送同步触发拉取(刷新门未加节流), 否则 publish 后需等待
  const harness = sectionOf({ idleStopMinutes: 10 })
  harness.renderSection()
  await tick()
  harness.renderSection()
  const before = findAll(harness.renderSection(), (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.equal(before.props.value, '10')

  // 编辑但未保存: 服务端值未变, 回填副作用不得重放
  before.props.onChange({ target: { value: '7' } })
  harness.publish()
  await tick()
  const editing = findAll(harness.renderSection(), (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.equal(editing.props.value, '7', '后台刷新不得冲掉编辑中的数字')

  // 服务端值变化: 回填开关与分钟数
  harness.setUi({ idleStopMinutes: 30 })
  harness.publish()
  await tick()
  harness.renderSection()
  const tree = harness.renderSection()
  const after = findAll(tree, (node) => node.props?.['aria-label'] === '空闲停用分钟数')[0]
  assert.equal(after.props.value, '30')
  assert.match(textOf(tree), /空闲 30 分钟自动停用/)
})

test('Given 自动停用行 When 渲染 Then 行内标注原因, 列表头显示关闭策略', async () => {
  const row = {
    name: 'gone',
    entry: 'path',
    targetPort: 8090,
    enabled: false,
    active: false,
    status: 'disabled',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastAccessAt: '2026-12-03T00:00:00.000Z',
    autoStoppedAt: '2026-12-03T00:10:00.000Z',
    stats: { requests: 3, errors: 0, lastAccessAt: '2026-12-03T00:00:00.000Z', lastStatus: 200, lastError: null },
  }
  const harness = sectionOf({ idleStopMinutes: 0 }, [row])
  let tree = harness.renderSection()
  await tick()
  tree = harness.renderSection()
  const text = textOf(tree)
  assert.match(text, /空闲自动停用/)
  assert.match(text, /空闲停用已关闭/)
  const badge = findAll(tree, (node) => node.props?.title?.startsWith('空闲自动停用于'))[0]
  assert.ok(badge, '自动停用行要标注原因')
})
