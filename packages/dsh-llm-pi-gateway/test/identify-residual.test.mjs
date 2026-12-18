// 「识别」点击后的结果区清理:上一轮识别的结果卡不得残留。
// 真实 React + jsdom 挂载 FingerprintModal:识别 m1 产出结果卡,再识别 m2(或重试 m1),
// 点击识别那一刻旧结果卡必须消失,只显示本次目标的挑战框;新结果到达后再显示新结果。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { disableAct, enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const encoder = new TextEncoder()
const sse = (events) => new ReadableStream({
  start(controller) {
    for (const [event, data] of events) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    controller.close()
  },
})

function loadClient(React, fetchImpl) {
  let plugin
  const window = { __ModuleLoader__: { load: (entry) => { plugin = entry.factory((name) => (name === 'react' ? React : null)) } } }
  vm.runInNewContext(source, {
    window,
    console,
    React,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    fetch: fetchImpl,
    setTimeout, clearTimeout, setInterval, clearInterval, TextDecoder, TextEncoder,
  })
  return plugin.__testing
}

const MODELS = [{ provider: 'echo-openai', id: 'm1' }, { provider: 'echo-openai', id: 'm2' }]

function makeStub({ holdAfter = Infinity } = {}) {
  const requests = []
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/fingerprint')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ providers: [{ provider: 'echo-openai', models: MODELS }], history: {}, builtAt: null }) }
    }
    if (url.endsWith('/history')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ history: {} }) }
    }
    const target = JSON.parse(options.body).targets[0]
    const key = `${target.provider}/${target.model}`
    requests.push(key)
    if (requests.length > holdAfter) {
      // 挂起不结束:让新一轮停留在「进行中」,便于断言旧结果已被清掉
      return { ok: true, status: 200, body: new ReadableStream({ start(controller) { controller.enqueue(encoder.encode('')) } }) }
    }
    return { ok: true, status: 200, body: sse([
      ['start', { key }],
      ['challenge', { key, index: 0, prompt: `prompt-for-${target.model}`, expected: '10' }],
      ['result', { key, decision: 'scored', predictionName: `result-for-${target.model}`, top: [] }],
      ['done', {}],
    ]) }
  }
  return { fetchImpl, requests }
}

async function mountModal(React, ReactDOMClient, dom, fetchImpl) {
  const T = loadClient(React, fetchImpl)
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(T.FingerprintModal, { provider: { provider: 'echo-openai', displayName: 'Echo' }, onClose: () => {} }))
  })
  await settleOnce(React)
  const rowButtons = () => [...container.querySelectorAll('tbody tr')].map((row) => row.querySelector('td:last-child button'))
  return { container, root, rowButtons }
}

test('识别另一个模型:点击识别后上一模型的旧结果卡不再残留', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const { fetchImpl } = makeStub()
    const { container, root, rowButtons } = await mountModal(React, ReactDOMClient, dom, fetchImpl)
    await React.act(async () => { rowButtons()[0].click() })
    await settleOnce(React)
    assert.match(container.textContent, /result-for-m1/)
    assert.equal(container.querySelectorAll('section[aria-label="模型识别结果"]').length, 1)

    await React.act(async () => { rowButtons()[1].click() })
    await settleOnce(React)
    const cards = [...container.querySelectorAll('section[aria-label="模型识别结果"]')]
    assert.equal(cards.length, 1, '结果区只保留本次目标的卡片')
    assert.ok(!container.textContent.includes('result-for-m1'), '上一模型的结果不残留')
    assert.ok(!container.textContent.includes('prompt-for-m1'), '上一模型的挑战提示词不残留')
    assert.match(container.textContent, /result-for-m2/)
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})

test('同一模型重试识别:点击识别后旧结果与新挑战状态不残留', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const { fetchImpl } = makeStub({ holdAfter: 1 })
    const { container, root, rowButtons } = await mountModal(React, ReactDOMClient, dom, fetchImpl)
    await React.act(async () => { rowButtons()[0].click() })
    await settleOnce(React)
    assert.match(container.textContent, /result-for-m1/)

    await React.act(async () => { rowButtons()[0].click() })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await React.act(async () => {})
    const cards = [...container.querySelectorAll('section[aria-label="模型识别结果"]')]
    assert.equal(cards.length, 1)
    // 同一模型的新一轮若复用旧组件实例,旧的结果/提示词会串台:新一轮应该只有展开的待生成挑战框
    assert.ok(cards[0].textContent.includes('生成中…'), '新一轮挑战框展开显示新的生成状态')
    assert.ok(!cards[0].textContent.includes('prompt-for-m1'), '旧提示词不残留')
    assert.ok(!cards[0].textContent.includes('最像：result-for-m1'), '旧结果不残留')
    assert.ok(!container.textContent.includes('result-for-m1'), '整个结果区不残留旧识别结论')
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})
