// 完整域名开关的弹窗行为: 只在子域名入口出现, 开启后名称按完整域名校验并随提交体发送。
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

const findButton = (tree, label) => findAll(tree, (node) => node.type === 'button' && textOf(node).trim() === label).at(-1)
const findCheckbox = (tree, label) => findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props?.['aria-label'] === label)[0]
const findById = (tree, id) => findAll(tree, (node) => node.props?.id === id)[0]

async function openCreateDialog(harness) {
  harness.activate()
  let tree = harness.renderSection()
  await tick()
  tree = harness.renderSection()
  findButton(tree, '手动添加').props.onClick()
  return harness.renderSection()
}

test('Given 本机设置页 When 打开创建弹窗 Then 子域名入口显示完整域名开关, 默认关闭', async () => {
  const harness = createClientHarness()
  const tree = await openCreateDialog(harness)
  const toggle = findCheckbox(tree, '完整域名')
  assert.ok(toggle, '子域名弹窗必须提供完整域名开关')
  assert.equal(toggle.props.checked, false)
})

test('Given 完整域名开关开启 When 提交完整域名 Then 请求体携带 fullDomain 与完整域名名称', async () => {
  const harness = createClientHarness()
  let tree = await openCreateDialog(harness)
  findCheckbox(tree, '完整域名').props.onChange({ target: { checked: true } })
  tree = harness.renderSection()
  const toggle = findCheckbox(tree, '完整域名')
  assert.equal(toggle.props.checked, true)
  const nameInput = findById(tree, 'tu-tunnel-name')
  assert.equal(textOf(findAll(tree, (node) => node.props?.htmlFor === 'tu-tunnel-name')[0]).trim(), '完整域名')
  assert.match(nameInput.props.placeholder, /app\.example\.com/)
  nameInput.props.onChange({ target: { value: 'https://app.example.com:8443/console' } })
  const portInput = findById(tree, 'tu-tunnel-port')
  portInput.props.onChange({ target: { value: '8090' } })
  tree = harness.renderSection()
  const submit = findButton(tree, '创建')
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await tick()
  const created = harness.requests.find((entry) => entry.url === '/api/tunnel/tunnels' && entry.method === 'POST')
  assert.deepEqual(created.body, {
    targetHost: '',
    targetPort: 8090,
    entry: 'subdomain',
    name: 'https://app.example.com:8443/console',
    fullDomain: true,
  })
})

test('Given 路径入口 When 打开创建弹窗 Then 不显示完整域名开关', async () => {
  const harness = createClientHarness()
  let tree = await openCreateDialog(harness)
  findButton(tree, '路径 /p/<名>').props.onClick()
  tree = harness.renderSection()
  assert.equal(findCheckbox(tree, '完整域名'), undefined)
})

test('Given 完整域名开关开启 When 隧道名仍是标签 Then 提交按钮禁用', async () => {
  const harness = createClientHarness()
  let tree = await openCreateDialog(harness)
  findCheckbox(tree, '完整域名').props.onChange({ target: { checked: true } })
  tree = harness.renderSection()
  findById(tree, 'tu-tunnel-name').props.onChange({ target: { value: 'app' } })
  findById(tree, 'tu-tunnel-port').props.onChange({ target: { value: '8090' } })
  tree = harness.renderSection()
  assert.equal(findButton(tree, '创建').props.disabled, true)
})
