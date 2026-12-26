// 模型列表搜索的真实组件行为:jsdom + 仓库真实 React 19 挂载 client 内的
// FingerprintBody(经 __testing 暴露),驱动搜索框过滤、全选只作用于可见行、
// 选中跨过滤保留、无匹配提示。真组件真 React:过滤在组件里跑,断言看渲染出的 DOM。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function loadClient(React, fetchImpl) {
  let plugin
  const window = { __ModuleLoader__: { load: (entry) => { plugin = entry.factory((name) => (name === 'react' ? React : null)) } } }
  vm.runInNewContext(source, {
    window,
    console,
    React,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    AbortSignal,
    fetch: fetchImpl ?? (() => { throw new Error('unexpected fetch') }),
    setTimeout, clearTimeout, setInterval, clearInterval,
  })
  return plugin.__testing
}

const MODELS = [
  { provider: 'echo-openai', id: 'deepseek-v3' },
  { provider: 'echo-openai', id: 'DeepSeek-R1' },
  { provider: 'echo-openai', id: 'claude-opus' },
  { provider: 'echo-openai', id: 'gpt-4o' },
]

test('多段模型名解析:provider/model 键只在第一个斜杠切分', async () => {
  enableAct()
  const React = loadReact()
  const dom = installDom()
  try {
    const T = loadClient(React)
    // vm 里的对象原型属于另一 realm:摊平后比较
    const flat = (key) => ({ ...T.parseModelKey(key) })
    assert.deepEqual(flat('newapi/deepseek/deepseek-r1'), { provider: 'newapi', model: 'deepseek/deepseek-r1' })
    assert.deepEqual(flat('openrouter/anthropic/claude-opus'), { provider: 'openrouter', model: 'anthropic/claude-opus' })
    assert.deepEqual(flat('echo-openai/deepseek-v3'), { provider: 'echo-openai', model: 'deepseek-v3' })
    assert.deepEqual(flat('noslash'), { provider: 'noslash', model: '' })
  } finally {
    dom.restore()
    disableAct()
  }
})

test('多段模型名的行「识别」:提交目标仍带完整模型名', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const calls = []
    const fetchImpl = async (url, options) => {
      calls.push({ url, method: options?.method ?? 'GET', body: options?.body })
      if (url.endsWith('/fingerprint')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({
          providers: [{ provider: 'newapi', models: [{ provider: 'newapi', id: 'deepseek/deepseek-r1' }, { provider: 'newapi', id: 'deepseek-v3' }] }],
          history: {}, builtAt: null,
        }) }
      }
      if (url.endsWith('/identify')) {
        return {
          ok: true, status: 200, body: new ReadableStream({ start(controller) { controller.close() } }),
        }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ history: {} }) }
    }
    const T = loadClient(React, fetchImpl)
    const container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    const root = ReactDOMClient.createRoot(container)
    await React.act(async () => {
      root.render(React.createElement(T.FingerprintModal, {
        provider: { provider: 'newapi', displayName: 'NewAPI' },
        onClose: () => {},
      }))
    })
    await settleOnce(React)
    const rows = [...container.querySelectorAll('tbody tr')]
    assert.equal(rows.length, 2)
    assert.equal(rows[0].querySelector('td:nth-child(2)').textContent, 'deepseek/deepseek-r1')
    const button = rows[0].querySelector('td:last-child button')
    assert.equal(button.textContent, '识别')
    await React.act(async () => { button.click() })
    await settleOnce(React)
    const identifyCall = calls.find((call) => call.url.endsWith('/identify'))
    assert.ok(identifyCall, '点击识别后提交识别请求')
    const requestBody = JSON.parse(identifyCall.body)
    assert.deepEqual({ provider: requestBody.provider, model: requestBody.model }, {
      provider: 'newapi', model: 'deepseek/deepseek-r1',
    }, '多段模型名完整传给后端')
    assert.equal(requestBody.stream, true)
    assert.ok(!('targets' in requestBody), '每模型单独 POST,不再发送 targets')
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})

const reactPropsOf = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps'))]

function makeState(overrides = {}) {
  return {
    busy: false, providers: [{ provider: 'echo-openai', models: MODELS.map((model) => ({ ...model })) }],
    builtAt: '2026-12-15', updating: false, reasoningEffort: 'off', runs: [], history: {},
    selected: new Set(), error: null, notice: null, ...overrides,
  }
}

async function mountBody(React, ReactDOMClient, dom, handlers = {}) {
  const T = loadClient(React)
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const state = makeState()
  await React.act(async () => {
    root.render(React.createElement(T.FingerprintBody, {
      state,
      providerId: 'echo-openai',
      onIdentify: handlers.onIdentify ?? (() => {}),
      onToggle: handlers.onToggle ?? (() => {}),
      onToggleAll: handlers.onToggleAll ?? (() => {}),
      onRefresh: () => {},
      onUpdateLibrary: () => {},
      onReasoningEffortChange: () => {},
    }))
  })
  await settleOnce(React)
  const rows = () => [...container.querySelectorAll('tbody tr')]
  const search = () => container.querySelector('input[type="search"]')
  const type = async (value) => {
    await React.act(async () => { reactPropsOf(search()).onChange({ target: { value } }) })
    await settleOnce(React)
  }
  return { container, root, rows, search, type }
}

test('搜索框过滤模型:不截断,输入 deepseek 只剩两个匹配并显示 n/总数', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const { container, root, rows, type } = await mountBody(React, ReactDOMClient, dom)
    assert.equal(rows().length, MODELS.length, '未过滤时全部模型可见,不截断')
    assert.match(container.textContent, /共 4 个模型/)

    await type('deepseek')
    assert.equal(rows().length, 2, 'deepseek 命中两行(大小写不敏感)')
    assert.match(container.textContent, /2\/4 个模型/)
    assert.ok([...rows()].every((row) => /deepseek/i.test(row.textContent)))
    assert.equal(rows()[0].querySelector('input[type="checkbox"]').checked, false)

    await type('zzz-none')
    assert.equal(rows().length, 0)
    assert.match(container.textContent, /没有匹配「zzz-none」的模型/)

    await type('  CLAUDE ')
    assert.equal(rows().length, 1, '去首尾空白 + 大小写不敏感')
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})

test('过滤后全选只作用于可见行,选中状态跨过滤保留', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const T = loadClient(React)
    const toggledAll = []
    const container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    const root = ReactDOMClient.createRoot(container)
    // 受控外壳:与 FingerprintModal 同构,selected 由状态持有,验证跨过滤保留
    function Shell() {
      const [selected, setSelected] = React.useState(new Set())
      const state = makeState()
      return React.createElement(T.FingerprintBody, {
        state: { ...state, selected },
        providerId: 'echo-openai',
        onIdentify: () => {},
        onToggle: (key) => setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        }),
        onToggleAll: (keys, checked) => {
          toggledAll.push({ keys, checked })
          setSelected((prev) => {
            const next = new Set(prev)
            for (const key of keys) {
              if (checked) next.add(key)
              else next.delete(key)
            }
            return next
          })
        },
        onRefresh: () => '',
        onUpdateLibrary: () => {},
        onReasoningEffortChange: () => {},
      })
    }
    await React.act(async () => { root.render(React.createElement(Shell)) })
    await settleOnce(React)
    const rows = () => [...container.querySelectorAll('tbody tr')]
    const search = () => container.querySelector('input[type="search"]')
    const type = async (value) => {
      await React.act(async () => { reactPropsOf(search()).onChange({ target: { value } }) })
      await settleOnce(React)
    }
    const headBox = container.querySelector('thead input[type="checkbox"]')
    await React.act(async () => { reactPropsOf(headBox).onChange({ target: { checked: true } }) })
    await settleOnce(React)
    assert.deepEqual(toggledAll.at(-1), {
      keys: MODELS.map((model) => `echo-openai/${model.id}`),
      checked: true,
    }, '全选未过滤时覆盖全部模型')

    await type('deepseek')
    const visibleKeys = rows().map((row) => row.querySelector('td:nth-child(2)').textContent)
    assert.deepEqual(visibleKeys, ['deepseek-v3', 'DeepSeek-R1'])
    const filteredHeadBox = container.querySelector('thead input[type="checkbox"]')
    assert.equal(filteredHeadBox.checked, true, '过滤后可见行均已选中')
    await React.act(async () => { reactPropsOf(filteredHeadBox).onChange({ target: { checked: true } }) })
    await settleOnce(React)
    assert.deepEqual(toggledAll.at(-1), {
      keys: ['echo-openai/deepseek-v3', 'echo-openai/DeepSeek-R1'],
      checked: false,
    }, '过滤后全选只提交可见的两行(取消勾选)')
    // 清空搜索:先前勾选(现在只剩 2 个被取消)之外的行不受影响,验证选中按 key 保留
    await type('')
    assert.equal(rows().length, MODELS.length)
    const checks = rows().map((row) => row.querySelector('input[type="checkbox"]').checked)
    assert.deepEqual(checks, [false, false, true, true], '过滤外的选中状态保留,只影响可见行')
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})
