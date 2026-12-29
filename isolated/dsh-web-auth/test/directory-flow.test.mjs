import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const holes = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
]

function load({ advertised } = {}) {
  let registration
  const window = { __ModuleLoader__: { load: value => { registration = value } } }
  const sandbox = { window }
  if (advertised) sandbox.__DSH_DIRECTORY_PICKER_BACKEND__ = advertised
  vm.runInNewContext(source, sandbox)
  const plugin = registration.factory(() => ({ createElement() {}, Fragment: {}, useEffect() {}, useRef() {}, useState() {} }))
  const factories = [], slots = [], injected = []
  plugin.apply({ slots: {
    inject(name, setup) {
      injected.push(name)
      return setup()
    },
    registerFactory(meta, component) { factories.push({ meta, component }) },
    register(meta, component) { slots.push({ meta, component }) },
  } })
  return { factories, slots, injected }
}

test('AUTH-16 添加工作区统一转发到浏览器目录工厂，无本机选择器分支', () => {
  const { factories, slots, injected } = load()
  assert.equal(factories.length, 1)
  assert.equal(factories[0].meta.name, 'directory.browser')
  assert.equal(factories[0].meta.scope, 'root')
  assert.equal(factories[0].meta.inject().surface, 'directory.browser.web')
  const flow = slots.filter(item => holes.includes(item.meta.name))
  assert.deepEqual(flow.map(item => item.meta.name).sort(), holes.slice().sort())
  assert.deepEqual(injected.slice().sort(), ['settings.section', ...holes].sort())

  const owner = { open: true, busy: false, onPicked() {}, onCancel() {}, onError() {} }
  const assertOwner = actual => {
    assert.equal(actual.open, owner.open)
    assert.equal(actual.busy, owner.busy)
    for (const name of ['onPicked', 'onCancel', 'onError']) assert.equal(actual[name], owner[name])
    assert.deepEqual(Object.keys(actual).sort(), ['busy', 'onCancel', 'onError', 'onPicked', 'open'])
  }
  const render = []
  assert.equal(factories[0].component({ ...owner, surface: factories[0].meta.inject().surface, renderFactorySlot: (...args) => {
    render.push(args)
    return 'directory'
  } }), 'directory')
  assert.equal(render.length, 1)
  assert.equal(render[0][0], 'directory.browser.web')
  assertOwner(render[0][1])
  assert.equal(render[0][2].fallback, null)

  const calls = []
  assert.equal(flow[0].component({ ...owner, renderFactorySlot: (...args) => {
    calls.push(args)
    return 'outlet'
  } }), 'outlet')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'directory.browser')
  assertOwner(calls[0][1])
  assert.equal(calls[0][2].fallback, null)
})

test('宿主仍提供自动目录选择时让出目录流，设置面板仍正常注册', () => {
  const { factories, slots } = load({ advertised: { kind: 'native' } })
  assert.equal(factories.length, 0)
  assert.deepEqual(slots.map(item => item.meta.name), ['settings.section'])
})
