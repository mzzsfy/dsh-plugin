import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSettingsSection } from '../src/client-settings-view.js'
import { createRouter } from '../src/routes.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore, settingsPathOf } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom } from './helpers/real-dom.mjs'

async function mountSdkSettings(t, service, { failRead = () => false } = {}) {
  const dom = installDom()
  enableAct()
  const React = loadReact()
  const root = loadReactDom().createRoot(dom.document.body)
  t.after(() => {
    React.act(() => root.unmount())
    disableAct()
    dom.restore()
  })

  // 仅替换网络传输，表单原文交给生产路由；等写入及其触发的列表刷新全部完成。
  const router = createRouter({ getService: () => service })
  const pending = []
  const submitted = []
  const request = (url, { method = 'GET', body } = {}) => {
    if (url === '/sdks' && method === 'GET' && failRead()) return Promise.reject(new Error('无法刷新 SDK'))
    if (url === '/sdks' && method === 'POST') submitted.push(JSON.parse(body).sdk)
    const req = Object.assign(body ? [Buffer.from(body)] : [], { url, method })
    let reply
    const result = router.handle(req, { writeHead() {}, end(text) { reply = JSON.parse(text) } }).then(() => reply)
    pending.push(result)
    return result
  }
  const interact = async action => {
    React.act(action)
    await React.act(async () => {
      while (pending.length) await Promise.all(pending.splice(0))
    })
  }
  const Section = createSettingsSection({ h: React.createElement, hooks: React, request, toolIcon: () => null })
  await interact(() => root.render(React.createElement(Section)))
  const button = text => [...dom.document.querySelectorAll('button')].find(node => node.textContent === text)
  const field = name => dom.document.querySelector(`[data-settings="sdk-${name}"]`)
  const click = node => interact(() => node.click())
  const type = (name, value) => interact(() => {
    const input = field(name)
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  await click(button('SDK'))
  return {
    document: dom.document,
    click,
    field,
    button,
    type,
    async add(name, binDir) {
      await type('label', name)
      await type('bin', binDir)
      assert.equal(field('id'), null, '常规新增不再提供条目 ID 输入')
      const index = submitted.length
      await click(button('保存 SDK'))
      assert.equal(submitted.length, index + 1, field('form-error')?.textContent)
      const { sdkId } = submitted[index]
      assert.match(sdkId, /\S/)
      return sdkId
    },
    makeDefault: name => click(dom.document.querySelector(`button[aria-label="将 ${name} 设为默认"]`)),
    async remove(name, targetName) {
      await click(dom.document.querySelector(`button[aria-label="删除 SDK ${name}"]`))
      const dialog = field('delete-confirm')
      assert.ok(dialog && !dialog.closest('[hidden]'))
      assert.match(dialog.textContent, /未打开的工作区/)
      assert.deepEqual([...dialog.querySelectorAll('li')].map(node => node.textContent), targetName ? [targetName] : [])
      await click(field('delete-force'))
    },
  }
}

async function sdkFixture(t, options) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-sdk-stale-'))
  const settingsStore = createSettingsStore({ dataDir })
  const service = createService({ dataDir, settingsStore, spawnProcess: () => assert.fail('设置不得执行程序') })
  t.after(async () => {
    await service.shutdown()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  await settingsStore.upsertSdks([{ sdkId: 'one', name: '甲', binDir: dataDir }, { sdkId: 'two', name: '乙', binDir: dataDir }])
  const view = await mountSdkSettings(t, service, options)
  const disk = async () => JSON.parse(await readFile(settingsPathOf(dataDir), 'utf8')).sdks
  return { view, settingsStore, disk }
}

test('闭环 18：删除后刷新失败，不再显示被删 SDK，剩余旧行在重读前不可写', async t => {
  let failed = false
  const { view, disk } = await sdkFixture(t, { failRead: () => failed })
  failed = true
  await view.remove('甲')
  const star = name => view.document.querySelector(`button[aria-label="将 ${name} 设为默认"]`)
  assert.ok(!star('甲'), '删除成功后不再显示甲')
  assert.equal(star('乙').disabled, true)
  assert.match(view.document.body.textContent, /无法刷新 SDK/)
  assert.deepEqual((await disk()).map(item => item.sdkId), ['two'])
  failed = false
  await view.click(view.document.querySelector('[data-settings="settings-reload"]'))
  assert.equal(star('乙').disabled, false)
  await view.makeDefault('乙')
  assert.deepEqual((await disk()).map(item => [item.sdkId, item.isDefault]), [['two', true]])
})

test('闭环 18：另一窗口已删除，设默认收到冲突，不复活 SDK，并给出反馈', async t => {
  const { view, settingsStore, disk } = await sdkFixture(t)
  await settingsStore.removeSdk('one')
  await view.makeDefault('甲')
  assert.deepEqual((await disk()).map(item => item.sdkId), ['two'])
  assert.ok(!view.document.querySelector('button[aria-label="将 甲 设为默认"]'))
  assert.match(view.document.querySelector('[role="alert"]')?.textContent ?? '', /已删除|已变更/)
})

test('闭环 18：编辑草稿在无关重读后仍用打开时基准，不能覆盖其他窗口变更', async t => {
  const { view, settingsStore, disk } = await sdkFixture(t)
  await view.click(view.document.querySelector('button[aria-label="编辑 SDK 甲"]'))
  await view.type('label', '我的修改')
  const [original] = await disk()
  await settingsStore.upsertSdks([{ ...original, name: '其他窗口' }])
  await view.makeDefault('乙')
  await view.click(view.button('保存 SDK'))
  assert.equal((await disk())[0].name, '其他窗口')
  assert.equal(view.field('label').value, '我的修改')
  assert.match(view.field('form-error')?.textContent ?? '', /已变更/)
})

test('ACC-TARGET-12：设置页删除后手动新增同名同路径 SDK，自动发新 ID，配置与本机目标的原绑定仍失效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-identity-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'workspace')
  const binDir = join(dir, 'bin')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: ws => workspaceStore.read(ws),
    inspectEnvironment: async () => ({ stdout: '' }),
    spawnProcess: () => assert.fail('失效绑定不得拉起进程'),
  })
  t.after(async () => {
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(binDir)
  assert.equal((await service.init()).ok, true)
  const view = await mountSdkSettings(t, service)
  const settings = async () => JSON.parse(await readFile(settingsPathOf(dataDir), 'utf8'))
  const name = '本机工具链'
  const targetName = '构建环境'
  const checkOnlySdk = async id => {
    const { sdks } = await settings()
    assert.deepEqual(sdks.map(item => item.sdkId), [id])
    assert.equal(sdks[0].name, name)
    assert.equal(sdks[0].binDir, binDir)
    assert.equal(sdks[0].type, 'generic')
  }
  const oldId = await view.add(name, binDir)
  await checkOnlySdk(oldId)
  await view.makeDefault(name)
  const target = await service.runAction('target.save', { target: { type: 'local', name: targetName, sdkId: oldId } }, {})
  assert.equal(target.ok, true, JSON.stringify(target))
  const [targetId] = target.targetIds
  const bindings = [{ configId: 'direct', sdkId: oldId }, { configId: 'via-local', targetId }]
  for (const binding of bindings) {
    const configuration = { ...binding, label: binding.configId, command: process.execPath, args: ['--version'] }
    const saved = await service.runAction('config.save', { configuration }, { workspace })
    assert.equal(saved.ok, true, JSON.stringify(saved))
  }
  const checkBindings = async reason => {
    const snapshot = await workspaceStore.read(workspace)
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot))
    for (const binding of bindings) {
      const config = snapshot.configs.find(item => item.configId === binding.configId)
      assert.ok(config, `应保留配置 ${binding.configId}`)
      assert.equal(config.sdkId, binding.sdkId)
      assert.equal(config.targetId, binding.targetId ?? null)
      assert.equal(config.runnable, reason === null)
      assert.equal(config.reason, reason)
    }
  }
  await checkBindings(null)
  assert.equal((await settings()).sdks.find(item => item.sdkId === oldId).isDefault, true)

  await view.remove(name, targetName)
  const deleted = await settings()
  assert.deepEqual(deleted.sdks, [])
  await checkBindings('sdk-unavailable')

  const newId = await view.add(name, binDir)
  assert.notEqual(newId, oldId, '普通新增不得复用已退役 ID')
  await checkOnlySdk(newId)
  await checkBindings('sdk-unavailable')
  // 新条目可用且成为默认项也不能接管旧引用。
  await view.makeDefault(name)
  const recreated = await settings()
  assert.deepEqual(recreated.sdks.map(item => item.sdkId), [newId])
  assert.equal(recreated.sdks[0].isDefault, true)
  assert.equal(recreated.targets.find(item => item.targetId === targetId).sdkId, oldId)
  const { items } = await service.runAction('sdks', {}, {})
  assert.equal(items[0].id, newId)
  assert.equal(items[0].available, true)
  await checkBindings('sdk-unavailable')
  for (const { configId } of bindings) {
    const result = await service.runAction('start', { configId }, { workspace })
    assert.deepEqual(result, { ok: false, code: 'target/unavailable', reason: 'sdk-unavailable' })
  }
  assert.deepEqual((await service.runAction('list', {}, {})).runs, [])
  await view.remove(name)
  assert.deepEqual((await settings()).sdks, [])
})
