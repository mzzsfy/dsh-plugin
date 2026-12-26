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
    AbortSignal,
    fetch: fetchImpl,
    setTimeout, clearTimeout, setInterval, clearInterval, TextDecoder, TextEncoder,
  })
  return plugin.__testing
}

const MODELS = [{ provider: 'echo-openai', id: 'm1' }]

function makeStub({ result = {}, sample = {} } = {}) {
  const fetchImpl = async (url) => {
    if (url.endsWith('/fingerprint')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ providers: [{ provider: 'echo-openai', models: MODELS }], history: {}, builtAt: null }) }
    }
    if (url.endsWith('/history')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ history: {} }) }
    }
    const key = 'echo-openai/m1'
    return {
      ok: true, status: 200, body: sse([
        ['start', { key }],
        ['challenge', { key, index: 0, prompt: 'prompt-m1', expected: '10' }],
        ['delta', { key, index: 0, text: '1,2,3' }],
        ['sample', { key, index: 0, numbers: 3, stopReason: 'stop', elapsedMs: 850, ...sample }],
        ['result', { key, decision: 'scored', predictionName: 'glm-5.3-flash', top: [], ...result }],
        ['done', {}],
      ]),
    }
  }
  return { fetchImpl }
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
  const identifyButton = () => [...container.querySelectorAll('tbody tr')][0].querySelector('td:last-child button')
  return { container, root, identifyButton }
}

test('结果卡展示首字延迟与平均吞吐,挑战框也带首字与吞吐', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const { fetchImpl } = makeStub({
      sample: { ttftMs: 100, speed: 40, outputTokens: 30 },
      result: { ttftMs: 120, speed: 38.5 },
    })
    const { container, root, identifyButton } = await mountModal(React, ReactDOMClient, dom, fetchImpl)
    await React.act(async () => { identifyButton().click() })
    await settleOnce(React)
    assert.match(container.textContent, /首字延迟 120ms/)
    assert.match(container.textContent, /平均吞吐 38\.5 tok\/s/)
    assert.match(container.textContent, /首字 100ms/)
    assert.match(container.textContent, /吞吐 40 tok\/s/)
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})

test('服务端缺首字或吞吐时显示占位符,不编造 0', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  try {
    const { fetchImpl } = makeStub({
      sample: { ttftMs: null, speed: null },
      result: { ttftMs: null, speed: null },
    })
    const { container, root, identifyButton } = await mountModal(React, ReactDOMClient, dom, fetchImpl)
    await React.act(async () => { identifyButton().click() })
    await settleOnce(React)
    assert.match(container.textContent, /首字延迟 —/)
    assert.match(container.textContent, /平均吞吐 —/)
    assert.doesNotMatch(container.textContent, /吞吐 0 tok\/s/)
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
    disableAct()
  }
})
