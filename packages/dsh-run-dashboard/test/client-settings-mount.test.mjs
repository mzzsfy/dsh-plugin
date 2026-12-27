// 设置区的真实挂载:设置分区经生产入口挂起(构建产物自注册、apply 注入、宿主插槽交出渲染函数),
// 测试把插槽里的组件真的挂到真实 DOM 上,操作走真实 DOM 与数据面。
//
// 覆盖四块:执行目标(建/删)、执行环境(探测展示/重新探测)、SDK(建/删/设默认)、
// 日志内存上限(读写与失败路径),以及各表单的就地错误与重试路径。
// 断言只看渲染出来的文本与发出去的请求,不碰内部实现。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSettingsStore, settingsPathOf } from '../src/lib/settings.mjs'
import { BUILTIN_SDK_PROFILES } from '../src/model/builtin-sdk-profiles.js'

import { targetDuplicateOf, targetPayloadOf, targetValidationOf, selectionOptions, sdkDraftOf, sdkTypeOptions, logMemoryParse, logMemoryFailureText, sdkTypeLabelOf, sdkEnvironmentLabelOf } from '../src/client-settings-view.js'
import { eventSourceStub, fakeFetch, observable, workspacesState } from './helpers/panel-harness.mjs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'
import { PACKAGE_ROOT } from '../scripts/build-client.mjs'

const DEFAULT_SETTINGS = () => ({ logMemoryLimitMiB: 16, min: 1, max: 256, default: 16 })

function settingsRoutes(state) {
  return ({ path, method, body, search }) => {
    if (path === '/sdk-profiles' && method === 'GET') return { ok: true, sdkProfiles: state.sdkProfiles }
    if (path === '/docker-servers' && method === 'GET') return { ok: true, servers: [
      { serverId: 'local', name: '本机 Docker', transport: 'local' },
      { serverId: 'engine-dev', name: '开发引擎', transport: 'ssh', sshHost: 'dev-engine' },
    ] }
    if (path === '/targets' && method === 'POST') {
      const { target: payload, base } = JSON.parse(String(body ?? '{}'))
      if (state.saveTargetSpy !== null) return state.saveTargetSpy(payload)
      const targetId = base?.targetId ?? `t-${state.targets.length + 1}`
      const target = payload.type === 'docker' && payload.serverId === 'local'
        ? { targetId, name: payload.name, type: 'docker-local', image: payload.image }
        : { ...payload, targetId }
      if (base) state.targets = state.targets.map(item => item.targetId === targetId ? target : item)
      else state.targets.push(target)
      state.writes.push({ path, method, payload })
      return { ok: true, targetIds: [targetId], targets: state.targets }
    }
    if (path === '/targets' && method === 'DELETE') {
      const targetId = new URLSearchParams(search ?? '').get('targetId')
      state.targets = state.targets.filter((item) => item.targetId !== targetId)
      state.writes.push({ path, method, targetId })
      return { ok: true }
    }
    if (path === '/targets') return { ok: true, hostPlatform: 'win32', targets: state.targets.map((item) => ({ ...item })) }
    if (path === '/sdks/test' && method === 'POST') return state.testSdk(JSON.parse(body))
    if (path === '/sdks/detect' && method === 'POST') return state.detect(JSON.parse(String(body ?? '{}')))
    if (path === '/sdks' && method === 'POST') {
      const sdk = JSON.parse(String(body ?? '{}')).sdk
      state.writes.push({ path, method, sdk })
      // 测试注入服务端拒绝:POST /sdks 改走 spy
      if (state.saveSdkSpy !== null) return state.saveSdkSpy(sdk)
      const index = state.sdks.findIndex((item) => item.id === sdk.sdkId)
      const row = { id: sdk.sdkId, type: sdk.type, label: sdk.name, bin: sdk.binDir, targetId: sdk.targetId ?? null, available: true, isDefault: sdk.isDefault === true }
      if (sdk.isDefault === true) for (const item of state.sdks) item.isDefault = false
      if (index >= 0) state.sdks[index] = { ...state.sdks[index], ...row }
      else state.sdks.push(row)
      return { ok: true }
    }
    if (path === '/sdks' && method === 'DELETE') {
      const params = new URLSearchParams(search ?? '')
      const sdkId = params.get('sdkId')
      // 只能列出已知引用，删除始终需要面板确认。
      const references = state.targets
        .filter((item) => item.type === 'local' && item.sdkId === sdkId)
        .map((item) => ({ targetId: item.targetId, name: item.name }))
      state.writes.push({ path, method, sdkId, force: params.get('force') === 'true' })
      if (params.get('force') !== 'true') return { ok: false, code: 'config/invalid', reason: 'sdk-in-use', references }
      state.sdks = state.sdks.filter((item) => item.id !== sdkId)
      return { ok: true, sdkId, references }
    }
    if (path === '/sdks') return { ok: true, items: state.sdks.map((item) => ({ ...item })) }
    // 单实例日志内存上限:GET 给容量 + 区间 + 默认,POST 只收这一个键
    if (path === '/settings' && method === 'POST') {
      const parsedBody = JSON.parse(String(body ?? '{}'))
      state.writes.push({ path, method, body: parsedBody })
      if (state.saveSpy !== null) return state.saveSpy(parsedBody)
      const value = parsedBody.logMemoryLimitMiB
      const min = state.settings.min
      const max = state.settings.max
      if (Number.isInteger(value) === false || value < min || value > max) {
        return { ok: false, code: 'settings/invalid', field: 'logMemoryLimitMiB', reason: 'out-of-range', min, max }
      }
      state.settings = { ...state.settings, logMemoryLimitMiB: value }
      return { ok: true, settings: { ...state.settings } }
    }
    if (path === '/settings') {
      if (state.settingsReply !== null) return state.settingsReply
      return { ok: true, settings: { ...state.settings } }
    }
    if (path === '/environments' && search === '?localOnly=true&section=wsl') return state.environments
    if (path === '/runs') return { ok: true, runs: [] }
    if (path === '/scan') return { ok: true, workspace: '/work/a', revision: 1, configs: [], groups: [], runs: [] }
    return { ok: true }
  }
}

// 生产入口挂载:产物自注册、apply 注入假宿主,再从插槽里取出设置分区的渲染函数挂到真实 DOM。
// 与面板共享基座(panel-harness)同一套管线,差别只在挂的是插槽里的设置分区。
async function mountSettings(state) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const ReactDOM = loadReactDom()
  const { fetch, calls, gates } = fakeFetch(settingsRoutes(state))
  const sseUrls = []
  const sources = []
  const EventSourceStub = eventSourceStub(sseUrls, sources)

  const source = await readFile(join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8')
  let entry = null
  const windowStub = dom.window
  windowStub.__ModuleLoader__ = { load: (value) => { entry = value } }
  const roots = []
  const ReactDOMStub = {
    createRoot(container) {
      const root = ReactDOM.createRoot(container)
      roots.push(root)
      return root
    },
  }
  const hostRequire = (name) => (name === 'react' ? React : name === 'react-dom/client' ? ReactDOMStub : {})
  windowStub.EventSource = EventSourceStub
  windowStub.fetch = fetch
  const run = new Function('window', 'document', 'require', 'exports', 'module', 'fetch', 'EventSource', source)
  run(windowStub, dom.document, hostRequire, {}, {}, (...args) => windowStub.fetch(...args), EventSourceStub)
  if (entry === null) throw new Error('产物必须自注册')

  const cleanups = []
  const slots = { entries: [] }
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: observable({ byId: {}, ids: [], mainView: { sessionId: null } }) }
      : name === 'workspaces' ? { list: observable(workspacesState()) } : undefined),
    effect: (fn) => {
      const dispose = fn()
      cleanups.push(() => dispose?.())
    },
    slots: {
      inject: (name, provide) => {
        const produced = provide?.()
        if (produced !== null && typeof produced === 'object' && typeof produced.next === 'function') {
          produced.next()
          return () => produced.return?.()
        }
        return () => produced?.()
      },
      register: (spec, render) => {
        slots.entries.push({ spec, render })
        return () => {
          const index = slots.entries.findIndex((item) => item.render === render)
          if (index >= 0) slots.entries.splice(index, 1)
        }
      },
    },
  }
  const exports = entry.factory(hostRequire)
  // 生产挂载:apply 注入样式、建悬浮根、注册插槽。首次提交与 effect 异步读取都在 act 里结算
  await React.act(async () => {
    exports.apply(ctx)
    await settleOnce(React, 10)
  })
  const sectionEntry = slots.entries.find((item) => item.spec.name === 'settings.section')
  assert.ok(sectionEntry !== undefined, '插槽里必须有设置分区')

  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const sectionRoot = ReactDOM.createRoot(host)
  await React.act(async () => {
    sectionRoot.render(sectionEntry.render())
    await settleOnce(React, 10)
  })

  const refresh = () => settleOnce(React, 10)
  const WAIT_ATTEMPTS = 40
  let disposed = false
  return {
    react: React,
    dom,
    document: dom.document,
    calls,
    writes: () => state.writes,
    refresh,
    // 等某个状态成立:保存到真实存储再回读是异步的,完成时机随机器负载浮动,轮次固定不下来。
    // 谓词须命名:超时信息靠它区分是哪次等待
    async waitFor(predicate, { attempts = WAIT_ATTEMPTS } = {}) {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await refresh()
        if (predicate()) return
      }
      throw new Error(`等不到 ${predicate.name}`)
    },
    text: () => dom.document.body.textContent ?? '',
    button: (label) => [...dom.document.querySelectorAll('button')].find((node) => (node.textContent ?? '').trim() === label),
    // 按 data-settings 取元素:加了新区块之后「第几个 input」会漂,不能靠下标定位
    field: (name) => dom.document.querySelector(`[data-settings="${name}"]`),
    async type(node, value) {
      await React.act(async () => {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set
        setter?.call(node, value)
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      await settleOnce(React, 6)
      await refresh()
    },
    async select(node, value) {
      await React.act(async () => {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')?.set
        setter?.call(node, value)
        node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
      await refresh()
    },
    async click(node) {
      await React.act(async () => {
        node.click()
        await settleOnce(React, 10)
      })
      await refresh()
    },
    // 不按可见性筛选的点击:disabled 的按钮在 jsdom 里点击不发生任何事,测「点不动」时用它
    async clickRaw(node) {
      node.disabled = false
      await React.act(async () => {
        node.click()
        await settleOnce(React, 10)
      })
      await refresh()
    },
    // 打完字再点:两次手势各在自己的 act 里结算,不连成一个批
    async typeThenClick(input, value, button) {
      await this.type(input, value)
      await this.click(button)
    },
    async dispose() {
      if (disposed) return
      disposed = true
      await React.act(async () => {
        for (const cleanup of cleanups.splice(0)) cleanup()
        await settleOnce(React, 8)
        sectionRoot.unmount()
        for (const root of roots.splice(0)) root.unmount()
        await settleOnce(React, 6)
      })
      await settleOnce(React, 8)
      dom.restore()
      disableAct()
    },
  }
}

const baseState = () => ({
  targets: [],
  sdks: [],
  sdkProfiles: [],
  writes: [],
  saveSpy: null,
  saveTargetSpy: null,
  saveSdkSpy: null,
  // 本机 SDK 探测:默认没有候选,单个用例可注入
  detect: (payload) => ({ ok: true, items: payload?.type === 'java' ? [{ binDir: '/usr/lib/jvm/java-21/bin', version: 'openjdk 21' }] : [] }),
  settings: DEFAULT_SETTINGS(),
  settingsReply: null,
  environments: {
    wsl: { available: true, distros: ['Ubuntu-24.04', 'Debian'] },
    docker: { available: false, reason: '没有 docker' },
    remote: [{ targetId: 't-r', targetLabel: '远端机', available: true }],
  },
})

test('设置区:同名不拦截创建请求，服务端分配不同 ID 时新增一行', async (t) => {
  const state = baseState()
  state.targets = [{ targetId: 'existing', name: '同一名称', type: 'docker-local', image: 'node:22' }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  assert.equal(view.dom.document.querySelector('[data-target-id="existing"]') !== null, true, '已有目标行可定位')
  // 新建表单没有 ID,无法在提交前算出同 ID;只有把已有条目当作草稿编辑时才可能命中
  await view.select(view.field('target-serverId'), 'local')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.type(view.field('target-name'), '同一名称')
  await view.click(view.button('新建目标'))
  assert.equal(state.targets.length, 2, '假路由不计算 ID:只为核请求次数,生产去重由 settings.test.mjs 真实存储验证')
  assert.equal(view.document.querySelector('[data-settings="target-duplicate"]'), null, '新建表单无 ID 不显示同 ID 提示')
  assert.equal(view.calls.filter(call => call.method === 'POST' && call.path === '/targets').length, 1, '新建目标提交一次')
})

test('ACC-STORE-39 设置区按真实存储返回的 ID 高亮已有目标，名称相同而 ID 不同时保留两行', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dashboard-target-id-'))
  const store = createSettingsStore({ dataDir })
  const state = baseState()
  const initial = await store.upsertTargets([{ name: '开发环境', type: 'docker-local', image: 'node:22-alpine' }])
  const [id] = initial.targetIds
  state.targets = initial.targets
  const returned = []
  state.saveTargetSpy = async payload => {
    const saved = await store.upsertTargets([payload])
    returned.push(saved.targetIds[0])
    state.targets = saved.targets
    return saved
  }
  const view = await mountSettings(state)
  t.after(async () => {
    await view.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const selected = () => view.document.querySelector('[data-target-id][aria-current="true"]')
  const file = settingsPathOf(dataDir)
  const before = await readFile(file, 'utf8')
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.typeThenClick(view.field('target-name'), '仅改了名称', view.button('新建目标'))
  // 保存到真实存储再回读是异步的:等到保存回报落地再断言,不靠固定轮次
  await view.waitFor(function firstSaveReported() { return returned.length === 1 })
  assert.deepEqual(returned, [id])
  assert.equal(selected()?.getAttribute('data-target-id'), id)
  assert.match(view.field('target-form-error').textContent, /已存在相同的目标.*开发环境/)
  assert.equal(await readFile(file, 'utf8'), before, '复用不能改名或多写一条')
  await view.type(view.field('target-name'), '开发环境')
  assert.equal(selected(), null)
  assert.equal(view.field('target-form-error'), null)
  await view.click(view.field('target-tab-wsl'))
  assert.equal(view.field('target-distro').value, 'Ubuntu-24.04')
  await view.typeThenClick(view.field('target-name'), '开发环境', view.button('新建目标'))
  await view.waitFor(function secondSaveReported() { return returned.length === 2 })
  assert.equal(returned.length, 2)
  assert.notEqual(returned[1], id)
  assert.equal(selected(), null)
  // 二级 tab 一次只看一组:WSL 组只显示新行,切到容器组才看到容器行
  assert.deepEqual([...view.document.querySelectorAll('[data-target-id]')].map(row => row.dataset.targetId), [returned[1]])
  await view.click(view.field('target-tab-container'))
  assert.deepEqual([...view.document.querySelectorAll('[data-target-id]')].map(row => row.dataset.targetId), [returned[0]])
  await view.click(view.field('target-tab-wsl'))
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(disk.targets.map(item => item.targetId), returned)
  assert.deepEqual(disk.targets.map(item => item.name), ['开发环境', '开发环境'])
})

// ---------- 纯函数:载荷、必填、候选、文案 ----------

test('目标载荷:必填齐全原样收,运行路径不进目标', () => {
  // 运行路径在运行命令上指定,分给目标也不收
  assert.deepEqual(
    targetPayloadOf({ type: 'docker-remote', name: '  远端  ', sshHost: 'box', image: '  ', cwd: '/w', distro: '不该出现' }),
    { type: 'docker-remote', name: '远端', sshHost: 'box' },
  )
  // 新建目标不携带 SDK:local 不再有 sdkId 字段,草稿里的残留值不进载荷
  assert.deepEqual(targetPayloadOf({ type: 'local', name: '', sdkId: 's1', image: 'x' }), { type: 'local' })
  assert.deepEqual(targetPayloadOf({ type: 'docker-local', image: 'node:22-alpine', cwd: '' }), { type: 'docker-local', image: 'node:22-alpine' })
  assert.deepEqual(targetPayloadOf({ type: 'wslc', image: 'i', cwd: '   ' }), { type: 'wslc', image: 'i' })
  assert.deepEqual(targetPayloadOf({ type: 'wsl-bare', distro: 'Ubuntu' }), { type: 'wsl-bare', distro: 'Ubuntu' })
})

test('目标校验:必填缺失按字段报,不需要工作目录', () => {
  assert.deepEqual(targetValidationOf({ type: 'docker-local', image: '', cwd: '' }), {
    ok: false, field: 'image', text: '请先填写镜像,或切换到不需要它的目标类型',
  })
  assert.deepEqual(targetValidationOf({ type: 'wsl-bare', distro: 'Ubuntu', cwd: ' ' }), { ok: true })
  assert.deepEqual(targetValidationOf({ type: 'local', sdkId: '' }), { ok: true })
  assert.deepEqual(targetValidationOf({ type: 'docker-local', image: 'i', cwd: '' }), { ok: true })
})

test('目标校验:五种类型的必填清单与服务端 TARGET_REQUIRED 一致', () => {
  assert.deepEqual(targetValidationOf({ type: 'wslc', image: 'i', cwd: 'w' }), { ok: true })
  assert.deepEqual(targetValidationOf({ type: 'docker-remote', sshHost: 'h', image: 'i', cwd: 'w' }), { ok: true })
})

test('候选与文案:选择框保留当前值,SDK 编辑草稿带出条目值,类型候选去重且含 generic', () => {
  assert.deepEqual(selectionOptions(['a', 'b', 'a'], ' c '), ['a', 'b', 'c'])
  // 编辑条目带出 id/type/label/bin/targetId,缺类型回落 generic
  assert.deepEqual(sdkDraftOf({ id: 's', type: 'node', label: 'Node', bin: '/bin' }), { id: 's', type: 'node', label: 'Node', bin: '/bin', targetId: '' })
  assert.deepEqual(sdkDraftOf({ id: 's', label: 'Node', targetId: 'env-1' }), { id: 's', type: 'generic', label: 'Node', bin: '', targetId: 'env-1' })
  assert.deepEqual(sdkTypeOptions([{ type: 'node' }, { type: 'bun' }, { type: 'node' }], 'generic'), ['node', 'bun', 'generic'])
  assert.deepEqual(sdkTypeOptions([], 'generic', [{ id: 'builtin:node', builtin: true }, { id: 'custom-go', builtin: false }]), ['builtin:node', 'custom-go', 'generic'], '目录类型进入候选,值仍是目录 ID')
  assert.equal(sdkTypeLabelOf('generic', []), '通用 SDK', 'generic 有可读中文文案,不把原始值当名称')
  assert.equal(sdkTypeLabelOf('', []), '通用 SDK')
  assert.equal(sdkTypeLabelOf('builtin:node', [{ id: 'builtin:node', name: 'Node.js', builtin: true }]), 'Node.js', '内置类型取目录名称')
  assert.equal(sdkTypeLabelOf('custom-go', [{ id: 'custom-go', name: 'Go 工具链', builtin: false }]), 'Go 工具链', '自定义类型取目录名称')
  assert.equal(sdkTypeLabelOf('builtin:java', []), 'builtin:java', '目录没有该类型时保留类型标识,不塌成无区分度的占位')
})

test('日志内存:解析三档与失败文案映射', () => {
  assert.deepEqual(logMemoryParse('', { min: 1, max: 256 }), { ok: false, reason: 'empty', text: '请输入日志内存上限' })
  assert.deepEqual(logMemoryParse('2.5', { min: 1, max: 256 }).reason, 'not-integer')
  assert.deepEqual(logMemoryParse('0', { min: 1, max: 256 }).text, '不能小于 1 MiB')
  assert.deepEqual(logMemoryParse('300', { min: 1, max: 256 }).text, '不能大于 256 MiB')
  assert.deepEqual(logMemoryParse(' 42 ', { min: 1, max: 256 }), { ok: true, value: 42 })
  assert.equal(logMemoryFailureText({ code: 'settings/invalid', reason: 'out-of-range', min: 8, max: 128 }), '日志内存上限必须在 8 到 128 MiB 之间')
  assert.equal(logMemoryFailureText({ code: 'settings/invalid-argument' }), '日志内存上限不合法')
  assert.equal(logMemoryFailureText({ code: 'store/corrupted' }), '全局设置文件损坏')
  assert.equal(logMemoryFailureText({}), '保存失败')
})

// ---------- 挂载:目标、SDK、日志内存上限 ----------

test('设置区:新建目标按类型只提交该类型用得到的字段', async (t) => {
  const state = baseState()
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: true }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  await view.type(view.field('target-name'), '本机目标')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.click(view.button('新建目标'))
  const write = view.calls.find((call) => call.path === '/targets' && call.method === 'POST')
  assert.ok(write !== undefined, '发出新建请求')
  const payload = JSON.parse(String(write.body)).target
  assert.equal(payload.type, 'docker', '容器目标统一使用 Docker 类型')
  assert.equal(payload.serverId, 'local')
  assert.equal(payload.name, '本机目标')
  assert.deepEqual(Object.keys(payload).sort(), ['image', 'name', 'serverId', 'type'], '只关联服务器 ID，不复制连接信息;运行路径不在目标里')
})

test('目标去重:同 ID 视为已有，不同 ID 即使同参数也另列一条', () => {
  const existing = { targetId: 'existing', name: '同一名称', type: 'docker-local', image: 'node:24', cwd: '/work' }
  const exact = { type: 'docker-local', name: ' 同一名称 ', image: 'node:24', cwd: '' }
  assert.equal(targetDuplicateOf([existing], {...exact, targetId: 'existing'}), existing)
  assert.equal(targetDuplicateOf([existing], {...exact, image: 'node:22', targetId: 'other'}), null)
  assert.equal(targetDuplicateOf([existing], existing), existing, '设置页读到的完整目标可复用')
  assert.equal(targetDuplicateOf([{ ...existing, targetId: 'other' }], {'targetId':'existing',type:'docker-local'}), null, '不同 ID 为独立')
  assert.equal(targetDuplicateOf([existing], {...exact, name:'另一名称', targetId:'existing'}), existing, '同 ID 即便名称不同仍视为已有')
})

test('设置区:目标表单不再有工作目录字段', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  assert.equal(view.field('target-cwd'), null, '运行路径在运行命令上指定,目标表单不再有工作目录')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.click(view.button('新建目标'))
  const payload = JSON.parse(String(view.calls.find((call) => call.path === '/targets' && call.method === 'POST').body)).target
  assert.equal('cwd' in payload, false)
})

test('设置区:必填缺失不发请求,就地写明缺哪个字段', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  await view.click(view.button('新建目标'))
  const error = view.field('target-form-error')
  assert.ok(error !== null, '错误行就地挂在表单里')
  assert.match(error.textContent ?? '', /镜像/, '写明缺的字段')
  assert.equal(view.calls.filter((call) => call.path === '/targets' && call.method === 'POST').length, 0, '缺必填不发请求')
  // 补齐后再点:错误行清掉,请求发出
  await view.type(view.field('target-image'), 'node:22-alpine')
  assert.equal(view.field('target-form-error'), null, '草稿一改残缺提示就清')
  await view.click(view.button('新建目标'))
  assert.equal(view.calls.filter((call) => call.path === '/targets' && call.method === 'POST').length, 1, '补齐后能落')
})

test('ACC-TARGET-13 目标与 SDK 解耦:目标表单无 SDK 字段,删除默认 SDK 不影响新建目标', async t => {
  const state = baseState()
  state.sdks = ['other', 'preferred'].map(id => ({ id, label: id, type: 'node', bin: '/bin', available: true, isDefault: id === 'preferred' }))
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  assert.equal(view.field('target-sdkId'), null, '新建目标不再渲染 SDK 选择')
  await view.click(view.button('SDK'))
  await view.click(view.document.querySelector('[aria-label="删除 SDK preferred"]'))
  await view.click(view.field('sdk-delete-force'))
  assert.deepEqual(state.sdks.map(item => item.id), ['other'])
  await view.click(view.button('执行目标'))
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.click(view.button('新建目标'))
  assert.equal(state.targets.length, 1, '删除 SDK 后新建目标照常落库')
  const write = state.writes.filter((item) => item.path === '/targets' && item.method === 'POST').at(-1)
  assert.deepEqual(write.payload, { type: 'docker', serverId: 'local', image: 'node:22-alpine' }, '新建目标不携带 SDK')
})

test('设置区:SDK 实例选择所属运行环境,空为本机落 null,选中环境落环境 ID', async t => {
  const state = baseState()
  state.targets = [
    { targetId: 'env-wsl', name: 'WSL 构建', type: 'wsl-bare', distro: 'Ubuntu-24.04', cwd: '/work' },
    { targetId: 'env-docker', name: '容器集群', type: 'docker-local', image: 'jdk', cwd: '/work' },
    { targetId: '3f9a1c0d2e7b6a54', name: 'WSL 构建', type: 'wsl-bare', distro: 'Debian', cwd: '/work' },
    { targetId: '8b2d4e6f0a1c3d5e', name: '构建机', type: 'docker-remote', sshHost: 'dev-a', image: 'node:22-alpine', cwd: '/work' },
    { targetId: 'c7e2f4a6b8d0e1f3', name: '构建机', type: 'docker-remote', sshHost: 'dev-b', image: 'node:22-alpine', cwd: '/work' },
  ]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  const select = view.field('sdk-targetId')
  assert.ok(select !== null, 'SDK 表单有所属运行环境选择')
  assert.equal(select.value, '', '默认本机')
  const options = [...select.querySelectorAll('option')]
  assert.deepEqual(
    options.map((option) => option.value),
    ['', ...state.targets.map((item) => item.targetId)],
    '候选 value 恒为本机空串加全部环境 ID',
  )
  assert.deepEqual(options.map((option) => option.textContent), [
    '本机',
    'WSL 构建 · WSL 直连 · Ubuntu-24.04',
    '容器集群 · 运行容器 · Docker Desktop · jdk',
    'WSL 构建 · WSL 直连 · Debian',
    '构建机 · 运行容器 · SSH · dev-a · node:22-alpine',
    '构建机 · 运行容器 · SSH · dev-b · node:22-alpine',
  ], '选项显示名称、友好类型与区分参数,不把 ID 当名称')

  await view.type(view.field('sdk-bin'), '/usr/bin')
  await view.click(view.button('保存 SDK'))
  const created = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(created.body)).sdk.targetId, null, '默认本机落 null')

  await view.select(select, '3f9a1c0d2e7b6a54')
  assert.equal(select.value, '3f9a1c0d2e7b6a54', '显示名不改写 value:选中的仍是环境 ID')
  await view.type(view.field('sdk-bin'), '/usr/bin')
  await view.click(view.button('保存 SDK'))
  const bound = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(bound.body)).sdk.targetId, '3f9a1c0d2e7b6a54', '非空为环境 ID')

  await view.select(select, 'c7e2f4a6b8d0e1f3')
  await view.type(view.field('sdk-bin'), '/usr/local/bin')
  await view.click(view.button('保存 SDK'))
  const remote = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(remote.body)).sdk.targetId, 'c7e2f4a6b8d0e1f3', '同名 SSH 环境按选中项落 ID')
})

test('设置区:SDK 行按「环境 · 类型 · bin路径」显示,默认本机,环境已删时明确提示', async t => {
  const state = baseState()
  state.targets = [{ targetId: 'env-wsl', name: 'WSL 构建', type: 'wsl-bare', distro: 'Ubuntu-24.04', cwd: '/work' }]
  state.sdkProfiles = [
    { id: 'builtin:node', name: 'Node.js', builtin: true },
    { id: 'custom-go', name: 'Go 工具链', builtin: false },
  ]
  state.sdks = [
    { id: 'sdk-local', type: 'generic', label: '通用本机', bin: '/opt/node/bin', available: true, isDefault: false },
    { id: 'sdk-bound', type: 'builtin:node', label: 'Node 环境', bin: '/opt/node/bin', available: true, isDefault: false, targetId: 'env-wsl' },
    { id: 'sdk-custom', type: 'custom-go', label: 'Go 环境', bin: '/opt/go/bin', available: true, isDefault: false, targetId: 'env-wsl' },
    { id: 'sdk-orphan', type: 'builtin:java', label: 'Java 失联', bin: '/opt/jdk/bin', available: true, isDefault: false, targetId: 'env-gone' },
  ]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  const rowName = (ariaLabel) => {
    const item = view.document.querySelector(`button[aria-label="${ariaLabel}"]`)?.closest('.rd-settings-item')
    return item?.querySelector('.rd-settings-name')?.textContent ?? ''
  }
  assert.equal(rowName('删除 SDK 通用本机'), '本机 · 通用 SDK · /opt/node/bin', '无环境默认本机,generic 显示通用文案')
  assert.equal(rowName('删除 SDK Node 环境'), 'WSL 构建 · WSL 直连 · Ubuntu-24.04 · Node.js · /opt/node/bin', '环境名 + 发行版 + 目录友好类型')
  assert.equal(rowName('删除 SDK Go 环境'), 'WSL 构建 · WSL 直连 · Ubuntu-24.04 · Go 工具链 · /opt/go/bin', '自定义类型用目录名称')
  assert.equal(rowName('删除 SDK Java 失联'), '环境已删除（原 ID：env-gone） · builtin:java · /opt/jdk/bin', '环境已删明确提示,未知类型保留原类型标识')
})

test('设置区:编辑已删环境的 SDK 仍带出原 ID,改回本机时落 null', async t => {
  const state = baseState()
  state.sdks = [{ id: 'sdk-bound', type: 'java', label: 'JDK 环境', bin: '/opt/jdk/bin', available: true, isDefault: false, targetId: 'env-gone' }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  const select = view.field('sdk-targetId')
  assert.equal(select.value, '', '空草稿默认本机')
  await view.click(view.document.querySelector('[aria-label="编辑 SDK JDK 环境"]'))
  assert.equal(select.value, 'env-gone', '编辑已删环境的条目带出原始环境 ID')
  assert.equal(select.querySelector('option[value="env-gone"]').textContent, '环境已删除（原 ID：env-gone）', '已删环境的选项明确标明缺失,不退成本机')
  await view.type(view.field('sdk-bin'), '/opt/jdk/bin')
  await view.click(view.button('保存 SDK'))
  assert.match(view.field('sdk-form-error').textContent ?? '', /所选运行环境不存在/, '已删环境不发请求就地拦下')
  assert.equal(view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').length, 0, '环境无效不发保存请求')
  await view.select(select, '')
  assert.equal(select.value, '', '用户显式改选本机才清空')
  await view.click(view.button('保存 SDK'))
  const saved = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  assert.equal(JSON.parse(String(saved.body)).sdk.targetId, null, '改回本机落 null')
})

test('设置区:编辑已有 SDK 带出所属环境与 bin,保存后环境选择保留供连续录入', async t => {
  const state = baseState()
  state.targets = [{ targetId: 'env-wsl', name: 'WSL 构建', type: 'wsl-bare', distro: 'Ubuntu-24.04', cwd: '/work' }]
  state.sdks = [{ id: 'sdk-bound', type: 'java', label: 'JDK 环境', bin: '/opt/jdk/bin', available: true, isDefault: false, targetId: 'env-wsl' }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  await view.click(view.document.querySelector('[aria-label="编辑 SDK JDK 环境"]'))
  assert.equal(view.field('sdk-targetId').value, 'env-wsl', '编辑条目带出所属环境')
  assert.equal(view.field('sdk-bin').value, '/opt/jdk/bin', '编辑条目带出原 bin')
  await view.click(view.button('保存 SDK'))
  assert.equal(view.field('sdk-targetId').value, 'env-wsl', '保存成功后环境选择保留')
  await view.click(view.field('target-tab-container'))
  await view.click(view.button('新建目标'))
})

test('设置区:删除目标与删除 SDK 各自打对路由', async (t) => {
  const state = baseState()
  state.targets = [{ targetId: 't-1', name: '已有目标', type: 'wsl-bare', distro: 'Ubuntu-24.04' }]
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('执行目标'))
  await view.click(view.field('target-tab-wsl'))
  await view.click(view.document.querySelector('button[data-target-id="t-1"]'))
  await view.click(view.field('target-remove'))
  assert.equal(view.calls.some(call => call.method === 'DELETE'), false)
  await view.click(view.field('target-cancel-remove'))
  assert.equal(view.calls.some(call => call.method === 'DELETE'), false)
  await view.click(view.field('target-remove'))
  await view.click(view.field('target-confirm-remove'))
  const targetRemove = view.calls.find((call) => call.path === '/targets' && call.method === 'DELETE')
  assert.ok(targetRemove !== undefined, '删的是目标')
  assert.match(targetRemove.search, /targetId=t-1/)

  await view.click(view.button('SDK'))
  const sdkRemove = view.document.querySelector('button[aria-label="删除 SDK Node"]')
  await view.click(sdkRemove)
  const sdkCall = view.calls.find((call) => call.path === '/sdks' && call.method === 'DELETE')
  assert.ok(sdkCall !== undefined, '删的是 SDK')
  assert.match(sdkCall.search, /sdkId=sdk-1/)
  assert.doesNotMatch(sdkCall.search, /force=true/)
  const dialog = view.field('sdk-delete-confirm')
  assert.ok(dialog && !dialog.closest('[hidden]'), '无已知引用，也必须在关闭编辑器时显示确认框')
  assert.match(dialog.textContent, /未打开的工作区/)
  assert.match(dialog.textContent, /Node/)
  assert.equal(dialog.querySelector('ul'), null)
  assert.equal(state.sdks.length, 1)
  await view.click(view.field('sdk-delete-force'))
  assert.equal(state.sdks.length, 0)
  assert.deepEqual(state.writes.filter(item => item.path === '/sdks').map(item => item.force), [false, true])
})

test('设置区:删除被引用 SDK 先列出引用并等确认,确认后带 force 删且不改绑', async (t) => {
  const state = baseState()
  state.targets = [
    { targetId: 't-1', name: '绑 Node 的目标', type: 'local', sdkId: 'sdk-1' },
    { targetId: 't-2', name: '另一个引用', type: 'local', sdkId: 'sdk-1' },
    { targetId: 't-3', name: '容器目标', type: 'wslc', image: 'node:24', cwd: '/work' },
  ]
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  await view.click(view.document.querySelector('button[aria-label="删除 SDK Node"]'))
  const confirmBox = view.document.querySelector('[data-settings="sdk-delete-confirm"]')
  assert.ok(confirmBox !== null, '被引用时弹二次确认')
  assert.equal(confirmBox.closest('[hidden]'), null)
  assert.match(confirmBox.textContent, /未打开的工作区/)
  assert.match(confirmBox.textContent, /绑 Node 的目标/, '确认框列出引用目标名')
  assert.match(confirmBox.textContent, /另一个引用/, '多个引用全部列出')
  assert.doesNotMatch(confirmBox.textContent, /容器目标/, '不引用它的目标不出现在列表')
  assert.equal(state.sdks.length, 1, '确认前条目还在')
  assert.equal(view.calls.filter(call => call.path === '/sdks' && call.method === 'DELETE').length, 1, '确认前只打了一次不带 force 的删除')

  await view.click(view.document.querySelector('[data-settings="sdk-delete-force"]'))
  assert.equal(state.sdks.length, 0, '确认后删除')
  const forced = view.calls.filter(call => call.path === '/sdks' && call.method === 'DELETE').at(-1)
  assert.match(forced.search, /force=true/, '确认后的删除带 force')
  assert.equal(state.targets.find(item => item.targetId === 't-1')?.sdkId, 'sdk-1', '目标绑定原样保留,不自动改绑')
  assert.equal(view.document.querySelector('[data-settings="sdk-delete-confirm"]'), null, '确认框关闭')
})

test('设置区:被引用 SDK 的二次确认可取消,取消不发 force', async (t) => {
  const state = baseState()
  state.targets = [{ targetId: 't-1', name: '绑 Node 的目标', type: 'local', sdkId: 'sdk-1' }]
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  await view.click(view.document.querySelector('button[aria-label="删除 SDK Node"]'))
  assert.ok(view.document.querySelector('[data-settings="sdk-delete-confirm"]') !== null)
  const cancel = [...view.document.querySelectorAll('[data-settings="sdk-delete-confirm"] button')].find(node => node.textContent === '取消')
  await view.click(cancel)
  assert.equal(view.document.querySelector('[data-settings="sdk-delete-confirm"]'), null, '取消后确认框关闭')
  assert.equal(state.sdks.length, 1, '取消不删除')
  assert.equal(view.calls.filter(call => call.path === '/sdks' && call.method === 'DELETE' && /force=true/.test(call.search)).length, 0, '取消不发 force')
})

test('设置区:新建 SDK 与设为默认都走 /sdks', async (t) => {
  const state = baseState()
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  const makeDefault = view.document.querySelector('button[aria-label="将 Node 设为默认"]')
  assert.ok(makeDefault !== null, '设默认按钮带无障碍名')
  await view.click(makeDefault)
  const promoted = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  assert.ok(promoted !== undefined, '设默认走保存')
  assert.equal(JSON.parse(String(promoted.body)).sdk.isDefault, true, '带 isDefault')

  // SDK 表单字段按 data-settings 取,不依赖整块里的下标
  const sdkTypeSelect = view.field('sdk-type')
  const sdkLabelInput = view.field('sdk-label')
  const sdkBinInput = view.field('sdk-bin')
  assert.ok(sdkTypeSelect !== null && sdkLabelInput !== null && sdkBinInput !== null, 'SDK 表单字段齐')
  assert.equal(view.field('sdk-id'), null, 'SDK 表单不再提供条目 ID 输入')
  await view.type(sdkLabelInput, '本地 Node')
  await view.type(sdkBinInput, '/usr/bin')
  await view.click(view.button('保存 SDK'))
  const created = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  const sdk = JSON.parse(String(created.body)).sdk
  assert.match(sdk.sdkId, /^sdk-.+/)
  assert.equal(sdk.name, '本地 Node')
  assert.equal(sdk.binDir, '/usr/bin')
})

test('设置区:SDK 表单缺 bin 就地拦,服务端拒绝把 reason 译成带出口的文案', async (t) => {
  const state = baseState()
  // 服务端拒绝注入:POST /sdks 回 config/invalid + reason,其余照常
  let rejectSdkPost = false
  state.saveSdkSpy = (sdk) => {
    if (rejectSdkPost === true) return { ok: false, code: 'config/invalid', reason: 'sdk-not-found' }
    state.sdks.push({ id: sdk.sdkId, type: sdk.type, label: sdk.name, bin: sdk.binDir, available: true, isDefault: sdk.isDefault === true })
    return { ok: true }
  }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  await view.click(view.button('保存 SDK'))
  assert.match(view.field('sdk-form-error').textContent ?? '', /bin 目录/, '优先说明缺少目录')
  await view.type(view.field('sdk-label'), '本地工具')
  assert.equal(view.field('sdk-form-error'), null, '草稿一改残缺提示就清')
  await view.click(view.button('保存 SDK'))
  assert.match(view.field('sdk-form-error').textContent ?? '', /bin 目录/, '缺 bin 就地写明')
  assert.equal(view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').length, 0, '就地拦截的不发请求')
  // 填齐后服务端回 sdk-not-found:文案带「重新加载」出口
  rejectSdkPost = true
  await view.type(view.field('sdk-bin'), '/usr/bin')
  await view.click(view.button('保存 SDK'))
  assert.match(view.field('sdk-form-error').textContent ?? '', /重新加载/, '服务端拒绝文案带出口')
})

test('新建 SDK 无需手填内部 ID；编辑时保留标识且不另建条目', async t => {
  const state = { ...baseState(), sdkProfiles: BUILTIN_SDK_PROFILES, sdks: [] }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  assert.equal(view.field('sdk-id'), null, '新建表单没有条目 ID 输入')
  assert.equal([...view.document.querySelectorAll('summary')].some((node) => node.textContent === '高级选项'), false, '表单没有高级选项入口')
  await view.select(view.field('sdk-type'), 'node')
  await view.type(view.field('sdk-bin'), '/opt/node/bin')
  await view.click(view.button('保存 SDK'))
  assert.equal(state.sdks.length, 1)
  const id = state.sdks[0].id
  assert.match(id, /^sdk-.+/)
  assert.equal(state.sdks[0].label, 'Node.js')
  await view.click(view.document.querySelector('[aria-label="编辑 SDK Node.js"]'))
  assert.equal(view.field('sdk-id'), null, '编辑表单也没有条目 ID 输入')
  await view.type(view.field('sdk-label'), '开发工具')
  await view.type(view.field('sdk-bin'), '/opt/other/bin')
  await view.click(view.button('保存 SDK'))
  assert.deepEqual(state.sdks.map(row => [row.id, row.label, row.bin]), [[id, '开发工具', '/opt/other/bin']])
})

test('设置区:目标保存被服务端拒绝时保留草稿,修复后能重试', async (t) => {
  const state = baseState()
  state.sdks = [{ id: 'sdk-1', type: 'node', label: 'Node', bin: '/opt/node/bin', available: true, isDefault: true }]
  // 第一笔 POST 回 target-required,之后放行
  let rejectTargetPost = true
  state.saveTargetSpy = (payload) => {
    if (rejectTargetPost === true) return { ok: false, code: 'config/invalid', reason: 'target-required' }
    return { ok: true, target: { targetId: 't-1', ...payload } }
  }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  await view.select(view.field('target-serverId'), 'local')
  await view.click(view.button('新建目标'))
  const error = view.field('target-form-error')
  assert.ok(error !== null, '失败挂就地错误行')
  assert.match(error.textContent ?? '', /镜像/, '缺镜像就地写明')
  await view.type(view.field('target-image'), 'node:22-alpine')
  assert.equal(view.field('target-form-error'), null, '草稿修改清掉服务端失败提示')
  rejectTargetPost = false
  await view.click(view.button('新建目标'))
  assert.equal(view.calls.filter((call) => call.path === '/targets' && call.method === 'POST').length, 1, '修复后重试成功')
})

test('设置区:没有新建类型下拉，类型随分组 tab，本机是隐含默认', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  assert.equal(view.field('target-type'), null, '类型由分组 tab 决定，表单不再有类型下拉')
  assert.equal(view.field('target-serverId'), null, '远程服务器组是连接管理，没有新建目标表单')
  await view.click(view.field('target-tab-container'))
  const serverOptions = [...view.field('target-serverId').querySelectorAll('option')].map(option => option.value)
  assert.ok(serverOptions.includes('local'), '容器组可选本机 Docker')
})

test('设置区:容器类目标的占位提示与提交字段跟随类型联动', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  await view.click(view.field('target-tab-container'))
  assert.equal(view.document.querySelectorAll('[data-settings="target-name"]').length, 1, '名称只出现在通用行，不重复为 name')
  assert.equal(view.field('target-sshHost'), null, '连接参数只在服务器管理中编辑')
  assert.equal(view.field('target-image').placeholder, '如 node:22-alpine', '镜像给示例')
  await view.select(view.field('target-serverId'), 'engine-dev')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.click(view.button('新建目标'))
  const write = view.calls.filter((call) => call.path === '/targets' && call.method === 'POST').at(-1)
  const payload = JSON.parse(String(write.body)).target
  assert.deepEqual(payload, { type: 'docker', serverId: 'engine-dev', image: 'node:22-alpine' })
})

test('SDK 只在明确点击后检测指定实例，编辑保留环境变量和默认属性，保存清除旧结果', async t => {
  const state = baseState()
  const probes = []
  state.sdkProfiles = BUILTIN_SDK_PROFILES
  state.sdks = [{ id: 'node-linux', label: '脚本服务', bin: '/opt/node/bin', type: 'node', available: true, isDefault: true, env: { MODE: 'test' }, source: 'manual' }]
  state.testSdk = args => { probes.push(args); return { ok: true, version: 'v24.0.0' } }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  assert.deepEqual(probes, [])
  const probe = view.document.querySelector('[aria-label="检测 脚本服务 版本"]')
  assert.equal(probe.closest('li').querySelector('.rd-sdk-instance-name').textContent, '脚本服务')
  await view.click(probe)
  assert.deepEqual(probes, [{ sdkId: 'node-linux' }])
  assert.equal(view.field('sdk-version').textContent, 'v24.0.0')
  await view.click(view.document.querySelector('[aria-label="编辑 SDK 脚本服务"]'))
  assert.equal(view.field('sdk-id'), null, '不显示内部标识输入')
  assert.equal(view.field('sdk-label').value, '脚本服务', '编辑带出原显示名称')
  await view.type(view.field('sdk-bin'), '/opt/new/bin')
  await view.click(view.button('保存 SDK'))
  assert.deepEqual(state.writes.at(-1).sdk, { sdkId: 'node-linux', name: '脚本服务', binDir: '/opt/new/bin', targetId: null, type: 'node', env: { MODE: 'test' }, source: 'manual', isDefault: true })
  assert.equal(view.field('sdk-version'), null)
})

test('设置区:新建 SDK 的类型来自真实候选,默认 generic 且手选不被覆盖', async (t) => {
  const view = await mountSettings({ ...baseState(), sdkProfiles: BUILTIN_SDK_PROFILES })
  await view.click(view.button('SDK'))
  const typeSelect = view.field('sdk-type')
  assert.equal(typeSelect.tagName, 'SELECT', 'SDK 类型是下拉选择')
  const choices = [...typeSelect.options].map(option => option.value)
  assert.equal(choices.length, BUILTIN_SDK_PROFILES.length + 1)
  assert.equal(typeSelect.value, 'generic')
  assert.equal(typeSelect.selectedOptions[0].textContent, '通用 SDK')
  for (const profile of BUILTIN_SDK_PROFILES) {
    assert.equal(typeSelect.querySelector(`option[value="${profile.id}"]`)?.textContent, profile.name)
  }
  await view.type(view.field('sdk-bin'), '/opt/custom/bin')
  await view.click(view.button('保存 SDK'))
  const created = view.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1)
  const sdk = JSON.parse(String(created.body)).sdk
  assert.match(sdk.sdkId, /^sdk-.+/)
  assert.equal(sdk.type, 'generic', '默认 generic')
  // 双实例同 document 会互相污染:第一段先卸干净,再挂第二段
  await view.dispose()

  const next = baseState()
  next.sdks = [{ id: 'sdk-x', type: 'bun', label: 'Bun', bin: '/opt/bun/bin', available: true, isDefault: false }]
  const view2 = await mountSettings(next)
  t.after(() => view2.dispose())
  await view2.click(view2.button('SDK'))
  const select = view2.field('sdk-type')
  assert.ok([...select.querySelectorAll('option')].some((option) => option.value === 'bun'), '已有类型成为候选')
  assert.equal(select.value, 'generic', '已有候选不覆盖新建默认')
  await view2.select(select, 'bun')
  assert.equal(view2.field('sdk-bin').value, '', '新建条目尚未填写 bin')
  await view2.type(view2.field('sdk-bin'), '/hand/bin')
  await view2.select(select, 'bun')
  assert.equal(view2.field('sdk-bin').value, '/hand/bin', '手改 bin 不被自动覆盖')
  await view2.click(view2.button('保存 SDK'))
  const payload = JSON.parse(String(view2.calls.filter((call) => call.path === '/sdks' && call.method === 'POST').at(-1).body)).sdk
  assert.match(payload.sdkId, /^sdk-.+/)
  assert.equal(payload.type, 'bun', '保留手选类型')
  assert.equal(payload.binDir, '/hand/bin', '保留手改 bin')
})

// ---------- r24 L682/L695/L737:单实例日志内存上限 ----------

test('设置区:选 SDK 类型后自动探测本机安装,候选进 datalist 并自动填第一个 bin,手改不被覆盖', async (t) => {
  const state = baseState()
  state.sdkProfiles = BUILTIN_SDK_PROFILES
  state.detect = (payload) => ({ ok: true, items: payload.type === 'java'
    ? [{ binDir: '/usr/lib/jvm/java-21/bin', version: 'openjdk 21' }, { binDir: '/usr/lib/jvm/java-17/bin', version: 'openjdk 17' }]
    : [] })
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.button('SDK'))
  const typeSelect = view.field('sdk-type')
  const binInput = view.field('sdk-bin')
  assert.equal(binInput.getAttribute('list'), 'rd-sdk-bin-candidates', 'bin 输入框挂探测候选 datalist')
  const calls = () => view.calls.filter((call) => call.path === '/sdks/detect')
  assert.equal(calls().length, 0, '默认 generic 不探测')
  await view.select(typeSelect, 'java')
  assert.equal(calls().length, 1, '选类型后探测一次')
  assert.equal(JSON.parse(String(calls()[0].body)).type, 'java')
  const list = view.document.querySelector('#rd-sdk-bin-candidates')
  const values = [...list.querySelectorAll('option')].map((option) => option.getAttribute('value'))
  assert.deepEqual(values, ['/usr/lib/jvm/java-21/bin', '/usr/lib/jvm/java-17/bin'], '探测到的本机安装进候选')
  assert.equal(binInput.value, '/usr/lib/jvm/java-21/bin', '自动填第一个候选')
  await view.type(binInput, '/hand/bin')
  await view.select(typeSelect, 'node')
  await view.select(typeSelect, 'java')
  assert.equal(binInput.value, '/hand/bin', '手改 bin 不被探测覆盖')
})

const logMemoryInput = (view) => view.document.querySelector('[data-settings="log-memory-input"]')
const logMemorySave = (view) => view.document.querySelector('[data-settings="log-memory-save"]')
const logMemoryBlock = (view) => view.document.querySelector('[data-settings="log-memory"]')

test('设置区:三个标签只显示当前页,键盘循环切换并保留草稿', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  const tabs = [...view.document.querySelectorAll('[role="tablist"][aria-label="运行看板设置"] [role="tab"]')]
  assert.deepEqual(
    tabs.map((tab) => tab.textContent),
    ['SDK', '执行目标', '其他设置'],
  )
  assert.deepEqual(
    tabs.map((tab) => tab.id),
    ['rd-tab-sdks', 'rd-tab-targets', 'rd-tab-other'],
  )
  const check = (index) => {
    const visible = [...view.document.querySelectorAll('.rd-settings > [role="tabpanel"]:not([hidden])')]
    assert.equal(visible.length, 1)
    assert.equal(visible[0].id, tabs[index].getAttribute('aria-controls'))
    assert.equal(visible[0].getAttribute('aria-labelledby'), tabs[index].id)
    assert.deepEqual(tabs.filter((tab) => tab.tabIndex === 0 && tab.getAttribute('aria-selected') === 'true'), [tabs[index]])
  }
  check(0)
  const readCalls = view.calls.length
  await view.click(tabs[1])
  check(1)
  await view.click(view.field('target-tab-container'))
  await view.type(view.field('target-name'), '本地调试')
  assert.equal(view.field('target-name').value, '本地调试', '设置页输入框接受文字')
  await view.click(tabs[2])
  check(2)
  assert.equal(view.field('sdk-templates').closest('[role="tabpanel"]').id, tabs[2].getAttribute('aria-controls'), '命令模板位于其他设置面板')
  assert.equal(logMemoryBlock(view).closest('[role="tabpanel"]').id, tabs[2].getAttribute('aria-controls'), '日志内存区块位于其他设置面板')
  await view.type(logMemoryInput(view), '42')
  for (const [from, key, to] of [[2, 'End', 2], [2, 'ArrowRight', 0], [0, 'ArrowLeft', 2], [2, 'Home', 0]]) {
    await view.react.act(async () => tabs[from].dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
    check(to)
    assert.equal(view.document.activeElement, tabs[to])
  }
  await view.click(tabs[1])
  await view.click(view.field('target-tab-container'))
  assert.equal(view.field('target-name').value, '本地调试')
  await view.click(tabs[2])
  assert.equal(logMemoryInput(view).value, '42')
  assert.equal(view.calls.length, readCalls, '未进入类型页时切换不发数据请求')
})

test('设置区:日志内存上限区块读出当前容量与区间,输入框里就是当前值', async (t) => {
  const state = baseState()
  state.settings = { logMemoryLimitMiB: 32, min: 1, max: 256, default: 16 }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  assert.ok(view.calls.some((call) => call.path === '/settings' && call.method === 'GET'), '进入设置区就读一次容量')
  const block = logMemoryBlock(view)
  assert.ok(block !== null, '区块真的渲染出来')
  assert.ok((block.textContent ?? '').includes('日志内存上限'), '区块标题')
  assert.ok((block.textContent ?? '').includes('1 到 256 MiB'), '区间写在区块里')
  assert.ok((block.textContent ?? '').includes('默认 16 MiB'), '默认值写在区块里')
  assert.equal(logMemoryInput(view).value, '32', '输入框里是当前容量')
  assert.equal(logMemoryInput(view).getAttribute('type'), 'number', '数值输入')
  assert.equal(logMemoryInput(view).disabled, false)
})

test('设置区:保存容量只打 POST /settings,载荷只有 logMemoryLimitMiB,成功后给出结果提示', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  await view.type(logMemoryInput(view), '64')
  await view.click(logMemorySave(view))
  const writes = view.calls.filter((call) => call.path === '/settings' && call.method === 'POST')
  assert.equal(writes.length, 1, '一次保存只打一次')
  assert.deepEqual(JSON.parse(String(writes[0].body)), { logMemoryLimitMiB: 64 }, '载荷只有这一个键')
  const saved = view.document.querySelector('[data-settings="log-memory-saved"]')
  assert.ok(saved !== null, '保存成功后给出提示')
  assert.match(saved.textContent ?? '', /已保存/)
  assert.match(saved.textContent ?? '', /64 MiB/, '提示写明新容量')
  assert.equal(logMemoryInput(view).value, '64', '输入框回到服务端给的值')
})

test('设置区:越界与非整数的容量不发请求,就地写明原因', async (t) => {
  const view = await mountSettings(baseState())
  t.after(() => view.dispose())
  const input = logMemoryInput(view)
  await view.type(input, '0')
  await view.click(logMemorySave(view))
  assert.equal(view.document.querySelector('[data-settings="log-memory-error"]').textContent, '不能小于 1 MiB')
  await view.type(input, '257')
  await view.click(logMemorySave(view))
  assert.equal(view.document.querySelector('[data-settings="log-memory-error"]').textContent, '不能大于 256 MiB')
  await view.type(input, '2.5')
  await view.click(logMemorySave(view))
  assert.equal(view.document.querySelector('[data-settings="log-memory-error"]').textContent, '必须是整数(MiB)')
  await view.type(input, '')
  await view.click(logMemorySave(view))
  assert.equal(view.document.querySelector('[data-settings="log-memory-error"]').textContent, '请输入日志内存上限')
  assert.equal(view.calls.filter((call) => call.path === '/settings' && call.method === 'POST').length, 0, '一个非法值都没有发出去')
})

test('设置区:服务端按 settings/invalid 拒绝时把 reason 写成区间文案,不改输入框', async (t) => {
  const state = baseState()
  // 服务端说越界但本地区间是旧的:回包必须比本地校验优先
  state.saveSpy = () => ({ ok: false, code: 'settings/invalid', field: 'logMemoryLimitMiB', reason: 'out-of-range', min: 8, max: 128 })
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.type(logMemoryInput(view), '200')
  await view.click(logMemorySave(view))
  const error = view.document.querySelector('[data-settings="log-memory-error"]')
  assert.ok(error !== null, '失败要挂出来')
  assert.equal(error.textContent, '日志内存上限必须在 8 到 128 MiB 之间')
  assert.equal(view.document.querySelector('[data-settings="log-memory-saved"]'), null, '失败不冒充成功')
  assert.equal(logMemoryInput(view).value, '200', '输入框保留用户输入,不让用户重打')
})

test('设置区:全局设置损坏时区块置灰并悬停写明原因,点保存不发请求', async (t) => {
  const state = baseState()
  state.settingsReply = { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted' }
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  const block = logMemoryBlock(view)
  const corrupted = block.querySelector('[data-settings="corrupted"]')
  assert.ok(corrupted !== null, '损坏要写在区块里')
  assert.equal(corrupted.textContent, '全局设置文件损坏')
  assert.equal(corrupted.getAttribute('title'), '全局设置文件损坏')
  assert.equal(logMemoryInput(view).disabled, true, '输入框置灰')
  assert.equal(logMemorySave(view).disabled, true, '保存置灰')
  assert.equal(logMemorySave(view).getAttribute('title'), '全局设置文件损坏', '悬停写明原因')
  // 绕过 disabled 直接派发点击:处理函数自己也要挡住,不能只靠控件属性
  await view.clickRaw(logMemorySave(view))
  assert.equal(view.calls.filter((call) => call.path === '/settings' && call.method === 'POST').length, 0, '置灰的按钮点了不发请求')
})

test('设置页层次:列表默认只呈现摘要,新建与编辑按需展开编辑区', async (t) => {
  const state = baseState()
  state.targets = [{ targetId: 't-existing', name: '已有容器', type: 'docker-local', image: 'node:22' }]
  state.sdks = [{ id: 'sdk-node', type: 'node', label: 'Node 工具链', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())

  const sdkEditor = () => view.field('sdk-editor')
  assert.ok(sdkEditor() !== null, 'SDK 页渲染统一编辑区容器')
  assert.equal(sdkEditor().hidden, true, '没有操作时编辑区收起')
  assert.equal(view.field('sdk-new').getAttribute('aria-expanded'), 'false', '新建按钮声明收起态')
  assert.equal(view.field('sdk-new').getAttribute('aria-controls'), 'rd-sdk-editor', '新建按钮关联编辑区')
  const sdkCalls = view.calls.length
  await view.click(view.field('sdk-new'))
  assert.equal(sdkEditor().hidden, false, '点击新建后原地展开编辑区')
  assert.equal(view.field('sdk-new').getAttribute('aria-expanded'), 'true')
  assert.equal(view.field('sdk-label').value, '', '新建表单不带入旧条目标签')
  assert.equal(view.document.activeElement, view.field('sdk-label'), '展开后焦点进入首个字段')
  await view.click(view.field('sdk-cancel'))
  assert.equal(sdkEditor().hidden, true, '取消收起编辑区')
  assert.equal(view.field('sdk-new').getAttribute('aria-expanded'), 'false')
  assert.equal(view.document.activeElement, view.field('sdk-new'), '收起后焦点回到触发按钮')
  await view.click(view.document.querySelector('button[aria-label="编辑 SDK Node 工具链"]'))
  assert.equal(sdkEditor().hidden, false, '编辑已有条目也在原地展开')
  assert.equal(view.field('sdk-label').value, 'Node 工具链', '展开时带出原条目')
  assert.equal(view.field('sdk-bin').value, '/opt/node/bin')
  assert.equal(view.document.activeElement, view.field('sdk-label'))
  await view.click(view.field('sdk-cancel'))
  assert.equal(sdkEditor().hidden, true)
  assert.equal(view.document.activeElement, view.document.querySelector('button[aria-label="编辑 SDK Node 工具链"]'), '收起后焦点回到该行编辑按钮')
  assert.equal(view.calls.filter(call => (call.path === '/sdks' || call.path === '/targets') && (call.method === 'POST' || call.method === 'DELETE')).length, 0, '展开和取消不发起写请求')
  assert.equal(view.calls.length >= sdkCalls, true)

  await view.click(view.button('执行目标'))
  await view.click(view.field('target-tab-container'))
  const targetEditor = () => view.field('target-editor')
  assert.ok(targetEditor() !== null, '执行目标页渲染统一编辑区容器')
  assert.equal(targetEditor().hidden, true, '进入分组建模时不自动展示新建表单')
  assert.equal(view.field('target-new').getAttribute('aria-expanded'), 'false')
  await view.click(view.field('target-new'))
  assert.equal(targetEditor().hidden, false, '点击新建运行环境后展开表单')
  assert.equal(view.field('target-new').getAttribute('aria-expanded'), 'true')
  assert.equal(view.document.activeElement, view.field('target-name'), '目标表单展开后焦点进入名称')
  await view.click(view.field('target-cancel'))
  assert.equal(targetEditor().hidden, true, '取消后回到只读列表')
  assert.equal(view.field('target-new').getAttribute('aria-expanded'), 'false')
  assert.equal(view.document.activeElement, view.field('target-new'))
})

test('设置页层次:保存后保留展开结果与反馈,关闭编辑区不丢已保存条目', async (t) => {
  const state = baseState()
  state.sdks = [{ id: 'sdk-node', type: 'node', label: 'Node 工具链', bin: '/opt/node/bin', available: true, isDefault: false }]
  const view = await mountSettings(state)
  t.after(() => view.dispose())
  await view.click(view.document.querySelector('button[aria-label="编辑 SDK Node 工具链"]'))
  await view.type(view.field('sdk-bin'), '/usr/local/node/bin')
  await view.click(view.button('保存 SDK'))
  assert.equal(view.field('sdk-editor').hidden, false, '保存成功仍留在编辑区便于确认结果')
  assert.equal(state.sdks[0].bin, '/usr/local/node/bin')
  assert.equal(view.field('sdk-label').value, '', '保存后清空表单,准备录入下一条')
  assert.equal(view.field('sdk-bin').value, '')
  view.field('sdk-new').focus()
  await view.click(view.field('sdk-new'))
  assert.equal(view.field('sdk-editor').hidden, false)
  assert.equal(view.document.activeElement, view.field('sdk-label'), '编辑区已展开时再次新建也聚焦表单')
  await view.click(view.field('sdk-cancel'))
  assert.equal(view.field('sdk-editor').hidden, true, '确认后关闭编辑区')
  assert.equal(view.document.activeElement, view.field('sdk-new'), '编辑区已展开时新建，取消后回到新建按钮')
  assert.match(view.document.querySelector('[aria-label="编辑 SDK Node 工具链"]').closest('.rd-settings-item').textContent, /\/usr\/local\/node\/bin/, '列表摘要更新为已保存值')

  await view.click(view.button('执行目标'))
  await view.click(view.field('target-tab-container'))
  await view.click(view.field('target-new'))
  await view.select(view.field('target-serverId'), 'local')
  await view.type(view.field('target-image'), 'node:22-alpine')
  await view.type(view.field('target-name'), '新容器')
  await view.click(view.button('新建目标'))
  assert.equal(view.field('target-editor').hidden, false, '保存目标后留在编辑区')
  assert.match(view.document.querySelector('[data-target-id]').textContent, /新容器/)
  assert.equal(view.field('target-name').value, '新容器', '保存后继续编辑刚创建的目标')
  assert.equal(view.field('target-image').value, 'node:22-alpine')
  assert.equal(view.field('target-new').getAttribute('aria-expanded'), 'false')
  assert.equal(view.document.querySelector('[data-target-id]').getAttribute('aria-expanded'), 'true')
  const [created] = state.targets
  await view.type(view.field('target-image'), 'node:24')
  await view.click(view.button('保存目标'))
  assert.deepEqual(state.targets, [{ ...created, image: 'node:24' }])
  assert.match(view.document.querySelector('[data-target-id]').textContent, /node:24/)
  await view.click(view.field('target-cancel'))
  assert.equal(view.field('target-editor').hidden, true)
  await view.click(view.field('target-new'))
  view.field('target-new').focus()
  await view.click(view.field('target-new'))
  assert.equal(view.document.activeElement, view.field('target-name'), '目标编辑区已展开时再次新建也聚焦名称')
})
