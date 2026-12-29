import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buttonByAria, loadPlugin, sessionsState, SESSION_A, workspacesState, WS_A } from './helpers/panel-harness.mjs'
import { loadReactDom } from './helpers/real-dom.mjs'
import { BUILTIN_SDK_PROFILES } from '../src/model/builtin-sdk-profiles.js'

async function settings(t, settingsReply = { ok: true, settings: {} }) {
  let root
  t.after(async () => { if (root) await panel.React.act(async () => root.unmount()) })
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes({ path, body }) {
      if (path === '/settings') return settingsReply
      if (path === '/targets') return { ok: true, targets: [{ targetId: 'remote', type: 'ssh', name: '远端', sshHost: 'demo' }] }
      if (path === '/sdk-profiles') return { ok: true, sdkProfiles: BUILTIN_SDK_PROFILES }
      if (path === '/sdks') return { ok: true, items: [{ id: 'sdk1', type: 'java', label: 'JDK', bin: '/remote/bin', targetId: 'remote', available: true }] }
      if (path === '/sdks/detect') return { ok: true, items: [{ binDir: `/local/${JSON.parse(body).type}/bin` }] }
      if (path === '/sdks/test') return { ok: true, version: '21' }
      return { ok: true, runs: [], servers: [] }
    },
  })
  const { document, React } = panel
  root = loadReactDom().createRoot(document.body.appendChild(document.createElement('div')))
  await React.act(async () => root.render(panel.slots.entries.find(item => item.spec.name === 'settings.section').render()))
  await panel.refresh()
  const field = id => document.querySelector(`[data-settings="${id}"]`)
  const select = async (id, value) => {
    const element = field(id)
    await React.act(async () => {
      element.value = value
      assert.equal(element.value, value)
      element.dispatchEvent(new panel.dom.window.Event('change', { bubbles: true }))
    })
    await panel.refresh()
  }
  return { panel, field, select }
}

test('已有远端 SDK：编辑、切换类型不探测本机或执行命令，点击检测版本才发送测试', async t => {
  const { panel, field, select } = await settings(t)
  await panel.click(buttonByAria(panel.document, '编辑 SDK JDK'))
  assert.equal(field('sdk-bin').value, '/remote/bin')
  await select('sdk-type', 'node')
  assert.equal(field('sdk-bin').value, '')
  const probes = () => panel.calls.filter(call => call.path.startsWith('/sdks/')).map(call => call.path)
  assert.deepEqual(probes(), [])
  await panel.click(buttonByAria(panel.document, '检测 JDK 版本'))
  assert.deepEqual(probes(), ['/sdks/test'])
  assert.equal(field('sdk-version').textContent, '21')
})

test('本机安装发现只回填当前类型，换环境时清掉旧目录和候选', async t => {
  const { panel, field, select } = await settings(t)
  await panel.click(field('sdk-new'))
  await select('sdk-type', 'java')
  assert.equal(field('sdk-bin').value, '/local/java/bin')
  await select('sdk-type', 'node')
  assert.equal(field('sdk-bin').value, '/local/node/bin')
  await select('sdk-targetId', 'remote')
  assert.equal(field('sdk-bin').value, '')
  assert.equal(field('sdk-detect'), null)
  assert.equal(panel.document.querySelector('#rd-sdk-bin-candidates option'), null)
})

test('本机发现未返回时已切换远端，迟到目录不得填入远端', async t => {
  const { panel, field, select } = await settings(t)
  await panel.click(field('sdk-new'))
  const release = panel.hold('/sdks/detect')
  await select('sdk-type', 'java')
  await select('sdk-targetId', 'remote')
  await panel.React.act(async () => release())
  await panel.refresh()
  assert.equal(field('sdk-bin').value, '')
  assert.equal(field('sdk-detect'), null)
})

test('设置损坏时复制路径：没有剪贴板提示失败，恢复权限后可以重试', async t => {
  const { panel, field } = await settings(t, { ok: false, code: 'store/corrupted', store: 'settings', path: '/tmp/settings.json' })
  await panel.click(field('settings-copy-path'))
  assert.match(panel.document.body.textContent, /复制失败/)
  const written = []
  Object.defineProperty(panel.dom.window.navigator, 'clipboard', { value: { writeText: async path => written.push(path) } })
  await panel.click(field('settings-copy-path'))
  assert.deepEqual(written, ['/tmp/settings.json'])
  assert.match(panel.document.body.textContent, /已复制/)
})
