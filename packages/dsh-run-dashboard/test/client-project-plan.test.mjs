import { after, test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { createEditorView } from '../src/client-editor-view.js'
import { NEW_DRAFT_KEY, openedState } from '../src/editor-page.js'
import { editDraft, switchDraft } from '../src/client-editor.js'

enableAct()
const dom = installDom()
const React = loadReact()
const { createRoot } = loadReactDom()
const Editor = createEditorView(React.createElement, React)
after(() => { dom.restore(); disableAct() })

function editor(type, config = {}) {
  const targetId = type ? `t-${type}` : null
  const state = openedState({
    workspace: { id: 'work' }, revision: 1, writable: true,
    targets: type ? [{ type, targetId, name: '测试目标' }] : [],
    configs: ['a', 'b'].map(configId => ({ configId, label: configId, targetId, command: 'node', args: ['app.js'], ...config })),
  })
  return switchDraft({ ...state, hostPlatform: 'win32' }, 'a')
}

async function mount(t, initial, respond = () => ({ ok: true, plan: null })) {
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = createRoot(host)
  t.after(async () => { await React.act(() => root.unmount()); host.remove() })
  const requests = []
  const onProjectMapping = async body => { requests.push(body); return respond(body) }
  const render = state => React.act(async () => root.render(React.createElement(Editor, { state, onProjectMapping })))
  const el = name => host.querySelector(`[data-role="project-plan-${name}"]`)
  const click = async name => {
    const node = el(name)
    assert.ok(node, `找不到方案控件：${name}`)
    await React.act(async () => node.click())
    await settleOnce(React)
  }
  const fill = async (name, value) => {
    const node = el(name)
    assert.ok(node, `找不到方案字段：${name}`)
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
      node.dispatchEvent(new dom.window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })
  }
  await render(initial)
  return { host, requests, render, el, click, fill }
}

const directPlan = {
  mode: 'auto', strategy: 'direct', root: 'service', inputRoot: '', extras: [], exclude: [],
  initOverride: false,
  init: { policy: 'auto', command: 'npm ci', watch: ['package.json', 'package-lock.json'] },
  destination: 'ssh:test:/srv/app', revision: 'first-preview', bytes: 4096,
  paths: ['service/app.js', 'service/package.json', 'service/package-lock.json'],
}

const previewResponse = plan => ({ action }) => ({ ok: true, plan: action === 'read' ? null : plan })

test('本机配置：进入编辑器不获取方案，展开时只读当前配置，收起不请求', async t => {
  const view = await mount(t, editor())
  assert.deepEqual(view.requests, [])
  assert.ok(view.el('toggle'), '应有运行文件与初始化折叠入口')
  assert.match(view.el('toggle').textContent, /运行文件与初始化/)
  await view.click('toggle')
  assert.deepEqual(view.requests, [{ action: 'read', configId: 'a', targetId: null }])
  await view.click('toggle')
  assert.equal(view.requests.length, 1)
})

test('新建和未保存编辑不请求、不沿用旧配置的权限；保存后须重新展开', async t => {
  const state = editor('ssh')
  const view = await mount(t, switchDraft(state, NEW_DRAFT_KEY))
  await view.click('toggle')
  assert.match(view.el('toggle').parentElement.textContent, /请先保存/)
  await view.render(editDraft(state, 'a', { command: 'other' }))
  await view.click('toggle')
  assert.match(view.el('toggle').parentElement.textContent, /请先保存/)
  assert.equal(view.el('preview'), null)
  await view.render(state)
  assert.deepEqual(view.requests, [])
  await view.click('toggle')
  assert.deepEqual(view.requests, [{ action: 'read', configId: 'a', targetId: 't-ssh' }])
})

test('运行于远端 SDK 时使用实例目标；实例丢失不能回退成本机方案', async t => {
  const state = editor('docker-remote', { targetId: null, sdkId: 'node-sdk' })
  const view = await mount(t, state)
  await view.click('toggle')
  assert.deepEqual(view.requests, [])
  await view.render({ ...state, sdks: [{ sdkId: 'node-sdk', targetId: 't-docker-remote', type: 'node' }] })
  await view.click('toggle')
  assert.deepEqual(view.requests, [{ action: 'read', configId: 'a', targetId: 't-docker-remote' }])
})

test('环境手动上传与配置优先级可区分，展开手动入口不读取配置方案', async t => {
  const view = await mount(t, editor('ssh'))
  const toggle = view.host.querySelector('[data-role="project-mapping-toggle"]')
  assert.match(toggle.textContent, /环境.*手动上传/)
  await React.act(async () => toggle.click())
  await settleOnce(React)
  assert.deepEqual(view.requests, [])
  assert.match(toggle.parentElement.textContent, /配置方案优先/)
  assert.ok(view.host.querySelector('[data-role="project-mapping-enable"]'))
})

test('P2 跨机 Node 预览列出全部文件和建议；确认只重放原始输入及返回的版本', async t => {
  const view = await mount(t, editor('ssh'), previewResponse(directPlan))
  await view.click('toggle')
  assert.equal(view.el('confirm'), null)
  assert.deepEqual([...view.el('mode').options].map(option => option.value), ['auto', 'direct'])
  await view.click('preview')
  const input = { configId: 'a', targetId: 't-ssh', mode: 'auto', root: '', extras: [], exclude: [] }
  assert.deepEqual(view.requests.slice(1), [{ ...input, action: 'preview' }])
  assert.equal(view.el('policy').value, 'auto')
  assert.equal(view.el('command').value, 'npm ci')
  assert.equal(view.el('watch').value, 'package.json\npackage-lock.json')
  const result = view.el('result')
  assert.match(result.textContent, /直接运行/)
  assert.match(result.textContent, /项目根.*service/)
  assert.match(result.textContent, /ssh:test:\/srv\/app/)
  assert.match(result.textContent, /3 个文件.*4\.0 KiB/)
  assert.deepEqual([...result.querySelectorAll('li')].map(node => node.textContent), directPlan.paths)
  assert.match(result.textContent, /启动时.*上传/)
  await view.click('confirm')
  assert.deepEqual(view.requests.slice(2), [{ ...input, action: 'confirm', revision: 'first-preview' }])
  assert.equal(view.el('confirm'), null)
  assert.match(view.el('toggle').textContent, /已启用/)
})

test('P1 远程 Go 用本机构建，额外资源与待生成产物分列，只有再次预览才能确认更改', async t => {
  const local = { ...directPlan, strategy: 'local', artifact: 'bin/server', paths: ['service/assets/message.txt'],
    init: { policy: 'off', command: '', watch: [] }, bytes: 20 }
  const view = await mount(t, editor('ssh', { command: 'go', args: ['run', '.'] }), previewResponse(local))
  await view.click('toggle')
  assert.deepEqual([...view.el('mode').options].map(option => option.value), ['auto', 'local'])
  await view.fill('mode', 'local')
  await view.fill('root', 'service')
  await view.fill('extras', 'service/assets/message.txt\n')
  await view.fill('exclude', 'example/**\n\ntmp/**')
  assert.equal(view.requests.length, 1)
  await view.click('preview')
  assert.deepEqual(view.requests.at(-1), {
    action: 'preview', configId: 'a', targetId: 't-ssh', mode: 'local', root: 'service',
    extras: ['service/assets/message.txt'], exclude: ['example/**', 'tmp/**'],
  })
  const text = view.el('result').textContent
  assert.match(text, /本机构建/)
  assert.match(text, /bin\/server.*启动时.*生成/)
  assert.match(text, /资源.*1 个文件.*20 字节/)
  assert.doesNotMatch(text, /在目标构建|目标编译/)
  await view.fill('extras', 'service/assets/second.txt')
  assert.equal(view.el('confirm'), null)
  assert.equal(view.el('result'), null)
})

test('P1 远程 Docker 识别 Go 模板；同一命令的其他模板不误给本机构建', async t => {
  const view = await mount(t, editor('docker-remote', { sdkProfileId: 'go', command: '' }))
  await view.click('toggle')
  assert.ok(view.el('mode').querySelector('option[value="local"]'))
  await view.render({ ...editor('docker-remote', { sdkProfileId: 'generic', command: 'go' }), revision: 2 })
  await view.click('toggle')
  assert.equal(view.el('mode').querySelector('option[value="local"]'), null)
})

test('P4/P5 本机、WSL 和本地容器共享项目，不声称清单隔离，不提供上传选项', async t => {
  const shared = { ...directPlan, strategy: 'shared', paths: [], bytes: 0, destination: '/work' }
  const view = await mount(t, editor(), previewResponse(shared))
  for (const type of [null, 'wsl-bare', 'wslc', 'docker-local', 'docker-wsl']) {
    await view.render(editor(type, { sdkProfileId: 'go' }))
    await view.click('toggle')
    assert.equal(view.el('extras'), null)
    assert.equal(view.el('exclude'), null)
    assert.equal(view.el('mode').querySelector('option[value="local"]'), null)
    await view.click('preview')
    assert.deepEqual(view.requests.at(-1), { action: 'preview', configId: 'a', targetId: type ? `t-${type}` : null,
      mode: 'auto', root: '', extras: [], exclude: [] })
    const result = view.el('result').textContent
    assert.match(result, /共享.*全部内容/)
    assert.match(result, /\/work/)
    assert.doesNotMatch(result, /0 个文件|仅上传/)
  }
})

test('P3 Python 修改初始化建议须重新预览；拒绝越过项目根的监听路径', async t => {
  const suggestion = { ...directPlan, init: { policy: 'auto', command: 'pip install -r requirements.txt', watch: ['requirements.txt'] } }
  const view = await mount(t, editor('ssh', { command: 'python', args: ['app.py'] }), body => {
    if (body.action === 'read') return { ok: true, plan: null }
    return { ok: true, plan: body.init ? { ...suggestion, init: body.init, initOverride: true, revision: 'edited' } : suggestion }
  })
  await view.click('toggle')
  await view.click('preview')
  assert.equal(view.el('command').value, suggestion.init.command)
  assert.deepEqual([...view.el('policy').options].map(option => option.value), ['auto', 'always', 'manual', 'off'])
  await view.fill('policy', 'always')
  assert.equal(view.el('confirm'), null)
  await view.fill('command', 'python setup.py')
  await view.fill('watch', '../other-project/setup.py')
  await view.click('preview')
  assert.equal(view.requests.length, 2)
  assert.match(view.el('error').textContent, /项目根/)
  await view.fill('watch', 'setup.py\nrequirements.txt')
  await view.click('preview')
  const init = { policy: 'always', command: 'python setup.py', watch: ['setup.py', 'requirements.txt'] }
  assert.deepEqual(view.requests.at(-1).init, init)
  await view.click('confirm')
  assert.deepEqual(view.requests.at(-1), { action: 'confirm', configId: 'a', targetId: 't-ssh', mode: 'auto', root: '',
    extras: [], exclude: [], revision: 'edited', init })
})

test('P7 已启用手动初始化：下次强制初始化与关闭只作用于保存的配置', async t => {
  const manual = { ...directPlan, mode: 'direct', initOverride: true, init: { ...directPlan.init, policy: 'manual' } }
  const view = await mount(t, editor('ssh'), ({ action }) => ({ ok: true,
    plan: action === 'disable' ? null : { ...manual, force: action === 'reinit' } }))
  await view.click('toggle')
  assert.equal(view.el('mode').value, 'direct')
  assert.equal(view.el('policy').value, 'manual')
  assert.match(view.el('result').textContent, /ssh:test/)
  assert.equal(view.el('confirm'), null)
  await view.click('reinit')
  assert.deepEqual(view.requests.at(-1), { action: 'reinit', configId: 'a', targetId: 't-ssh' })
  assert.match(view.el('toggle').parentElement.textContent, /下次启动.*重新初始化/)
  assert.ok(!view.el('reinit') || view.el('reinit').disabled)
  await view.click('disable')
  assert.deepEqual(view.requests.at(-1), { action: 'disable', configId: 'a', targetId: 't-ssh' })
  assert.equal(view.el('disable'), null)
  assert.equal(view.el('result'), null)
  assert.equal(view.el('mode').value, 'auto')
})

test('P6 远端旧方案已失效：切到共享目录后不可重试或暗中复用跨机参数', async t => {
  const stale = { ...directPlan, stale: true, mode: 'local', strategy: 'local', artifact: 'bin/server',
    extras: ['service/conf.json'], exclude: ['tmp/**'] }
  const view = await mount(t, editor('docker-wsl'), body => body.action === 'read' ? { ok: true, plan: stale }
    : { ok: true, plan: { ...directPlan, strategy: 'shared', destination: '/work' } })
  await view.click('toggle')
  assert.match(view.el('toggle').parentElement.textContent, /配置或文件范围已变化，需重新预览确认/)
  assert.equal(view.el('reinit'), null)
  assert.equal(view.el('confirm'), null)
  assert.equal(view.el('extras'), null)
  assert.equal(view.el('result'), null)
  await view.click('preview')
  assert.equal(view.requests.at(-1).mode, 'auto')
  assert.deepEqual(view.requests.at(-1).extras, [])
  assert.deepEqual(view.requests.at(-1).exclude, [])
  assert.match(view.el('result').textContent, /共享.*\/work/)
})

test('读取失败只允许重读；初始化结果未知时不重放写操作', async t => {
  let first = true
  const view = await mount(t, editor('ssh'), ({ action }) => {
    if (first) { first = false; return { ok: false, detail: '目标不可用' } }
    if (action === 'reinit') throw new Error('connection lost')
    return { ok: true, plan: directPlan }
  })
  await view.click('toggle')
  assert.equal(view.el('preview'), null)
  assert.match(view.el('error').textContent, /目标不可用/)
  await view.click('retry')
  await view.click('reinit')
  assert.match(view.el('error').textContent, /结果未知/)
  assert.equal(view.el('reinit'), null)
  await view.click('retry')
  assert.deepEqual(view.requests.map(body => body.action), ['read', 'read', 'reinit', 'read'])
})

test('P6 确认失败不能复用预览，保留输入；预览缺失版本不能授权', async t => {
  let previews = 0
  const view = await mount(t, editor('ssh'), ({ action }) => {
    if (action === 'read') return { ok: true, plan: null }
    if (action === 'confirm') return { ok: false, detail: '运行文件范围已变化' }
    return { ok: true, plan: ++previews === 1 ? directPlan : { ...directPlan, revision: '' } }
  })
  await view.click('toggle')
  await view.fill('extras', 'service/config.json')
  await view.click('preview')
  await view.click('confirm')
  assert.match(view.el('error').textContent, /运行文件范围已变化/)
  assert.equal(view.el('extras').value, 'service/config.json')
  assert.equal(view.el('confirm'), null)
  await view.click('preview')
  assert.equal(view.el('confirm'), null)
  assert.ok(view.el('error'))
  assert.deepEqual(view.requests.map(body => body.action), ['read', 'preview', 'confirm', 'preview'])
})

test('P6 预览在途双击只发一次；切换配置、未保存编辑均使旧响应不可确认', async t => {
  const state = editor('ssh')
  const pending = Promise.withResolvers()
  const view = await mount(t, state, body => body.action === 'preview' && body.configId === 'a'
    ? pending.promise : previewResponse(directPlan)(body))
  await view.click('toggle')
  await React.act(async () => { view.el('preview').click(); view.el('preview').click() })
  assert.equal(view.requests.length, 2)
  assert.equal(view.el('extras').disabled, true)
  assert.match(view.el('toggle').parentElement.textContent, /预览中/)
  const other = switchDraft(state, 'b')
  await view.render(other)
  await view.click('toggle')
  await React.act(async () => pending.resolve({ ok: true, plan: directPlan }))
  assert.equal(view.el('confirm'), null)
  assert.equal(view.requests.at(-1).configId, 'b')
  await view.click('preview')
  assert.ok(view.el('confirm'))
  await view.render(editDraft(other, 'b', { cwd: 'changed' }))
  assert.equal(view.el('confirm'), null)
  await view.render(other)
  await view.click('toggle')
  assert.equal(view.el('confirm'), null)
})

test('收起后重新展开时丢弃上次预览的迟到结果', async t => {
  const pending = Promise.withResolvers()
  const view = await mount(t, editor('ssh'), body => body.action === 'preview' ? pending.promise : { ok: true, plan: null })
  await view.click('toggle')
  await view.click('preview')
  await view.click('toggle')
  await view.click('toggle')
  await React.act(async () => pending.resolve({ ok: true, plan: directPlan }))
  assert.deepEqual(view.requests.map(body => body.action), ['read', 'preview', 'read'])
  assert.equal(view.el('confirm'), null)
})

test('确认前完整展示初始化命令；关闭方案前提示将回到环境级清单', async t => {
  const state = editor('ssh')
  state.targets[0].projectMapping = { paths: ['index.js'] }
  const command = 'npm ci\nnpm run assets'
  const view = await mount(t, state, previewResponse({ ...directPlan, init: { ...directPlan.init, command } }))
  await view.click('toggle')
  await view.click('preview')
  assert.equal(view.el('command').value, command)
  assert.ok(view.el('result').textContent.includes(command))
  await view.click('confirm')
  assert.match(view.el('toggle').parentElement.textContent, /关闭后.*环境级手动上传/)
})

test('P6 响应中过期、缺少跨机目标或文件范围时不能确认；禁用初始化不能请求重试', async t => {
  const off = { ...directPlan, init: { policy: 'off', command: '', watch: [] } }
  let plan = off
  const view = await mount(t, editor('ssh'), () => ({ ok: true, plan }))
  await view.click('toggle')
  assert.equal(view.el('reinit'), null)
  for (const invalid of [{ destination: '' }, { paths: [] }, { stale: true }, { strategy: 'shared' }, { paths: [null] }]) {
    plan = { ...off, ...invalid }
    await view.click('preview')
    assert.equal(view.el('confirm'), null)
    assert.ok(view.el('error'))
  }
})

test('损坏方案允许用户主动关闭；普通读取失败不可关闭', async t => {
  let corrupt = false
  const view = await mount(t, editor('ssh'), body => body.action === 'disable'
    ? { ok: true, plan: null } : { ok: false, reason: corrupt ? 'project-corrupt' : 'project-unavailable', detail: '方案读取失败' })
  await view.click('toggle')
  assert.equal(view.el('disable'), null)
  corrupt = true
  await view.click('retry')
  await view.click('disable')
  assert.deepEqual(view.requests.map(body => body.action), ['read', 'read', 'disable'])
  assert.equal(view.el('disable'), null)
  assert.ok(view.el('preview'))
})

test('自动定位到工作区根的独立脚本：预览、确认、重开后再预览均不扩大为显式项目根', async t => {
  let saved = false
  const plan = { ...directPlan, root: '.', inputRoot: '', paths: ['app.js'] }
  const view = await mount(t, editor('ssh'), ({ action }) => {
    if (action === 'confirm') saved = true
    return { ok: true, plan: action === 'read' && !saved ? null : plan }
  })
  await view.click('toggle')
  await view.click('preview')
  await view.click('preview')
  await view.click('confirm')
  await view.click('toggle')
  await view.click('toggle')
  assert.equal(view.el('root').value, '')
  await view.click('preview')
  assert.deepEqual(view.requests.filter(body => body.action !== 'read').map(body => body.root), ['', '', '', ''])
})

test('P7 已确认的显式目录和策略在编辑中保留，取消只恢复表单，不写入或请求初始化', async t => {
  const explicit = { ...directPlan, inputRoot: './service', extras: ['docs/help.txt'], exclude: ['test/**'] }
  const view = await mount(t, editor('ssh'), () => ({ ok: true, plan: explicit }))
  await view.click('toggle')
  await view.fill('root', 'other')
  assert.equal(view.el('reinit'), null)
  assert.equal(view.el('disable'), null)
  assert.match(view.el('toggle').parentElement.textContent, /修改尚未生效/)
  await view.click('cancel')
  assert.equal(view.el('root').value, './service')
  assert.equal(view.el('extras').value, 'docs/help.txt')
  assert.equal(view.el('exclude').value, 'test/**')
  assert.ok(view.el('reinit'))
  assert.equal(view.requests.length, 1)
})

test('P2 读取和预览得到的模板建议不会在调目录、增减文件或确认时固化', async t => {
  const view = await mount(t, editor('ssh'), body => {
    const install = { policy: 'auto', command: 'npm install', watch: ['package.json'] }
    return { ok: true, plan: body.root ? { ...directPlan, root: body.root, inputRoot: body.root, init: install } : directPlan }
  })
  await view.click('toggle')
  assert.equal(view.el('command').value, 'npm ci')
  await view.fill('root', 'other')
  await view.click('preview')
  assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
  assert.equal(view.el('command').value, 'npm install')
  for (const [field, text] of [['extras', 'other/scope.json'], ['exclude', 'docs/**']]) {
    await view.fill(field, text)
    assert.equal(view.el('command'), null, '范围变化后过期建议不能误用')
    await view.click('preview')
    assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
  }
  await view.click('confirm')
  assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
})

test('P7 原自定义设置可在文件范围变更时保留；恢复建议不写入，需预览并确认', async t => {
  const custom = { policy: 'manual', command: 'npm run prepare', watch: ['package.json'] }
  const view = await mount(t, editor('ssh'), body => ({ ok: true, plan: body.action === 'read' || body.init
    ? { ...directPlan, init: custom, initOverride: true } : directPlan }))
  await view.click('toggle')
  await view.fill('extras', 'service/assets.txt')
  await view.click('preview')
  assert.deepEqual(view.requests.at(-1).init, custom)
  assert.equal(view.el('reset-init')?.textContent, '恢复初始化建议')
  await view.click('reset-init')
  assert.equal(view.requests.length, 2)
  assert.equal(view.el('confirm'), null)
  assert.equal(view.el('command'), null)
  await view.click('preview')
  assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
  assert.deepEqual(view.requests.at(-1).extras, ['service/assets.txt'])
  assert.equal(view.el('command').value, 'npm ci')
  await view.click('confirm')
  assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
})

test('P7 主动编辑初始化策略后，预览及后续仅修改文件时都保留自定义设置', async t => {
  const view = await mount(t, editor('ssh'), body => ({ ok: true, plan: body.init
    ? { ...directPlan, init: body.init, initOverride: true } : directPlan }))
  await view.click('toggle')
  await view.fill('policy', 'off')
  assert.ok(view.el('reset-init'))
  await view.click('preview')
  await view.fill('exclude', 'examples/**')
  await view.click('preview')
  await view.click('confirm')
  assert.deepEqual(view.requests.slice(1).map(body => body.init?.policy), ['off', 'off', 'off'])
})

test('P6 失效模板不回填旧建议，失效自定义命令也不会随重新预览静默启用', async t => {
  const stale = { ...directPlan, stale: true, init: { policy: 'always', command: 'npm run old', watch: [] } }
  const view = await mount(t, editor('ssh'), body => body.action === 'read'
    ? { ok: true, plan: { ...stale, initOverride: body.configId === 'b' } } : { ok: true, plan: directPlan })
  for (const id of ['a', 'b']) {
    await view.render(switchDraft(editor('ssh'), id))
    await view.click('toggle')
    assert.equal(view.el('command'), null)
    assert.equal(!!view.el('reuse-init'), id === 'b')
    await view.click('preview')
    assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
    assert.equal(view.el('command').value, 'npm ci')
    assert.doesNotMatch(view.el('result').textContent, /npm run old/)
    await view.click('confirm')
    assert.equal(Object.hasOwn(view.requests.at(-1), 'init'), false)
  }
})

test('P6 显式沿用失效自定义设置时先展示旧命令，仍须再次预览才可确认', async t => {
  const init = { policy: 'manual', command: 'npm run old\nnpm run build', watch: ['package.json'] }
  const view = await mount(t, editor('ssh'), body => ({ ok: true,
    plan: { ...directPlan, stale: body.action === 'read', init, initOverride: true } }))
  await view.click('toggle')
  assert.ok(view.el('toggle').parentElement.textContent.includes(init.command))
  await view.click('reuse-init')
  assert.equal(view.requests.length, 1)
  assert.equal(view.el('command').value, init.command)
  assert.equal(view.el('confirm'), null)
  await view.click('preview')
  assert.deepEqual(view.requests.at(-1).init, init)
  await view.click('confirm')
  assert.deepEqual(view.requests.at(-1).init, init)
})
