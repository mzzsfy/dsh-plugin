// 识别流前端行为:jsdom + 仓库真实 React 19 挂载 FingerprintModal,经 __testing 装载。
// Given 一个 provider 的模型列表, When 点击识别与推送 SSE, Then 每模型单独 POST、
// 批次登记互斥、重测替换该模型卡、runId 隔离旧流、终态解锁反显并有序写历史。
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
    TextDecoder: globalThis.TextDecoder,
  })
  return plugin.__testing
}

const sseBlock = (event, payload) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
const encoder = new TextEncoder()

// fetch 夹具:identify 每模型一条流,测试用 feeds 向指定流推事件;calls 记录全部请求。
function makeFetch({ calls, feeds, identifyStatus = 0 }) {
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options?.method ?? 'GET', body: options?.body })
    if (url.endsWith('/identify')) {
      if (identifyStatus !== 0) {
        return {
          ok: false, status: identifyStatus,
          text: async () => JSON.stringify({ error: `HTTP ${identifyStatus}` }),
        }
      }
      const { provider, model } = JSON.parse(options.body)
      const key = `${provider}/${model}`
      return {
        ok: true, status: 200,
        body: new ReadableStream({
          start(controller) {
            if (!feeds.has(key)) feeds.set(key, [])
            feeds.get(key).push(controller)
          },
        }),
      }
    }
    if (url.endsWith('/history')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ history: {} }) }
    }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        providers: [{ provider: 'echo-openai', models: [{ provider: 'echo-openai', id: 'm1' }, { provider: 'echo-openai', id: 'm2' }] }],
        builtAt: '2026-12-15', history: {},
      }),
    }
  }
  // which 缺省发最新一条流;传 0 发最旧一条(重测后的旧流)
  const send = (key, event, payload, which) => {
    const list = feeds.get(key) ?? []
    const controller = list[which ?? list.length - 1]
    controller?.enqueue(encoder.encode(sseBlock(event, payload)))
  }
  const close = (key, which) => {
    const list = feeds.get(key) ?? []
    list[which ?? list.length - 1]?.close()
  }
  return { fetchImpl, send, close }
}

async function mountModal(React, ReactDOMClient, dom, T, fetchImpl) {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(T.FingerprintModal, {
      provider: { provider: 'echo-openai', displayName: 'Echo' },
      onClose: () => {},
    }))
  })
  await settleOnce(React)
  return { container, root }
}

const rowOf = (container, model) => [...container.querySelectorAll('tbody tr')]
  .find((row) => row.querySelector('td:nth-child(2)')?.textContent === model)
const rowButton = (container, model) => rowOf(container, model)?.querySelector('td:last-child button')
const cards = (container) => [...container.querySelectorAll('section[aria-label="模型识别结果"]')]
const cardOf = (container, key) => cards(container).find((card) => card.textContent.includes(key))
const identifyCalls = (calls) => calls.filter((call) => call.url.endsWith('/identify'))
const historyCalls = (calls) => calls.filter((call) => call.url.endsWith('/history'))

async function teardown(React, root, feeds) {
  for (const list of feeds.values()) for (const controller of list) {
    try { controller.close() } catch { /* 已关闭 */ }
  }
  await settleOnce(React)
  await React.act(async () => { root.unmount() })
}

test('单模型识别:每模型单独 POST provider/model/stream,无 targets;result 到达即解锁反显并写历史,不等 done', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send, close } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => { rowButton(container, 'm1').click() })
    await settleOnce(React)
    const identify = identifyCalls(calls)
    assert.equal(identify.length, 1, '一次点击只发一条 identify POST')
    const body = JSON.parse(identify[0].body)
    assert.deepEqual(body, { provider: 'echo-openai', model: 'm1', stream: true, reasoningEffort: 'off' })
    assert.ok(!('targets' in body), '不再发送 targets 数组')
    const card = cardOf(container, 'echo-openai/m1')
    assert.ok(card, '登记后立刻出现该模型的卡')
    assert.match(card.textContent, /生成中/)
    assert.equal(rowButton(container, 'm1').disabled, true)
    assert.equal(container.querySelector('[role="dialog"]').getAttribute('aria-busy'), 'true')
    assert.equal(rowButton(container, 'm2').textContent, '识别', '其他模型不受影响')

    feeds.get('echo-openai/m1')[0].enqueue(encoder.encode('event:challenge\r\ndata:{"index":0,"prompt":"p1","expected":300}\r\n\r\n'))
    await settleOnce(React)
    assert.match(card.textContent, /目标 300 个数字/)
    send('echo-openai/m1', 'delta', { index: 0, text: '1,2,3' })
    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.8, top: [], samples: [] })
    await settleOnce(React)
    assert.match(cardOf(container, 'echo-openai/m1').textContent, /最像：glm-x/)
    assert.equal(rowButton(container, 'm1').textContent, '重新识别', 'result 到达即解锁')
    assert.equal(container.querySelector('[role="dialog"]').getAttribute('aria-busy'), 'false')
    assert.equal(rowButton(container, 'm1').disabled, false)
    assert.match(rowOf(container, 'm1').textContent, /glm-x \(80%\)/, '上次识别列反显结论')
    const history = historyCalls(calls)
    assert.equal(history.length, 1, 'result 即写历史,不等 done')
    const summary = JSON.parse(history[0].body).summaries[0]
    assert.equal(summary.key, 'echo-openai/m1')
    assert.equal(summary.failed, false)
    assert.equal(summary.verdict, 'glm-x (80%)')
    assert.equal(typeof summary.at, 'number')

    send('echo-openai/m1', 'done', { count: 1 })
    await settleOnce(React)
    assert.equal(historyCalls(calls).length, 1, 'done 到达且已有结果时不再写历史')
    assert.match(cardOf(container, 'echo-openai/m1').textContent, /最像：glm-x/, 'result 后的迟到事件不改卡')
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('在途清空选择后完成不重新选中；空样本进度不标为收到回答', async () => {
  enableAct()
  const React = loadReact(), dom = installDom(), calls = [], feeds = new Map()
  const { fetchImpl, send } = makeFetch({ calls, feeds })
  try {
    const { container, root } = await mountModal(React, loadReactDom(), dom, loadClient(React, fetchImpl), fetchImpl)
    await React.act(async () => { container.querySelector('input[aria-label^="全选"]').click() })
    await React.act(async () => { rowButton(container, 'm1').click() })
    send('echo-openai/m1', 'sample', { index: 0, numbers: 0, stopReason: 'error' })
    await settleOnce(React)
    assert.match(rowOf(container, 'm1').textContent, /已完成 1\/3 项测试/)
    await React.act(async () => { [...container.querySelectorAll('button')].find(b => b.textContent === '清空选择').click() })
    send('echo-openai/m1', 'result', { decision: 'unscorable', samples: [] })
    await settleOnce(React)
    assert.equal(container.querySelectorAll('input:checked').length, 0)
    assert.equal(identifyCalls(calls).length, 1)
    await teardown(React, root, feeds)
  } finally { dom.restore(); disableAct() }
})

test('批次登记互斥:一次点击登记全部所选,勾选与按钮禁用;单流失败只失败该行', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send, close } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    // 进入列表后才启动；批次按钮与行按钮需在同一帧读取同一份运行状态。
    await React.act(async () => {
      rowOf(container, 'm1').querySelector('input[type="checkbox"]').click()
      rowOf(container, 'm2').querySelector('input[type="checkbox"]').click()
    })
    await React.act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent.startsWith('识别所选')).click()
    })
    await settleOnce(React)
    const identify = identifyCalls(calls)
    assert.equal(identify.length, 2, '一次点击同步登记两条独立 POST')
    const bodies = identify.map((call) => JSON.parse(call.body))
    assert.deepEqual(bodies, [
      { provider: 'echo-openai', model: 'm1', stream: true, reasoningEffort: 'off' },
      { provider: 'echo-openai', model: 'm2', stream: true, reasoningEffort: 'off' },
    ])
    assert.equal(rowButton(container, 'm1').textContent, '识别中…')
    assert.equal(rowButton(container, 'm1').disabled, true)
    assert.equal(rowButton(container, 'm1').textContent, '识别中…', '顶部启动也同步更新行按钮')
    assert.equal(rowButton(container, 'm2').textContent, '识别中…')
    assert.equal(rowButton(container, 'm2').disabled, true)
    assert.equal(rowOf(container, 'm1').querySelector('input[type="checkbox"]').disabled, true, '检查中行勾选禁用')
    const batchButton = [...container.querySelectorAll('button')].find((button) => button.textContent.startsWith('识别所选'))
    assert.equal(batchButton.textContent, '识别所选（0）')
    assert.equal(batchButton.disabled, true, '全部检查中时批次按钮禁用')
    assert.equal(container.querySelector('input[aria-label^="全选 echo-openai"]').disabled, true, '可选项为空时全选禁用')

    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.5, top: [], samples: [] })
    send('echo-openai/m2', 'challenge', { index: 0, prompt: 'p2', expected: 300 })
    await settleOnce(React)
    const all = container.querySelector('input[aria-label^="全选 echo-openai"]')
    assert.equal(all.disabled, false)
    await React.act(async () => { all.click() })
    assert.equal(rowOf(container, 'm1').querySelector('input[type="checkbox"]').checked, false)
    assert.equal(rowOf(container, 'm2').querySelector('input[type="checkbox"]').checked, true, '取消全选不动仍在识别的行')
    await React.act(async () => { all.click() })
    assert.equal(batchButton.textContent, '识别所选（1）', '再次全选只计入空闲行')
    const m2Feed = feeds.get('echo-openai/m2').at(-1)
    m2Feed.error(new Error('boom'))
    await settleOnce(React)
    assert.match(cardOf(container, 'echo-openai/m1').textContent, /最像：glm-x/)
    assert.equal(rowButton(container, 'm1').disabled, false)
    assert.match(cardOf(container, 'echo-openai/m2').textContent, /失败原因：boom/, '断流只失败该行')
    assert.doesNotMatch(cardOf(container, 'echo-openai/m2').textContent, /生成中|只能给出排名/)
    assert.match(rowOf(container, 'm2').textContent, /失败：boom/)
    assert.equal(rowButton(container, 'm2').disabled, false, '失败行同样解锁')
    const verdicts = historyCalls(calls).map((call) => JSON.parse(call.body).summaries[0])
    assert.deepEqual(verdicts.map((item) => [item.key, item.failed]).sort(), [
      ['echo-openai/m1', false], ['echo-openai/m2', true],
    ], '成功与失败各写一条历史')
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('活动批次重测替换该模型卡:旧卡消失、新卡登记,其他模型卡保留;旧流事件被 runId 隔离', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send, close } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => {
      rowOf(container, 'm1').querySelector('input[type="checkbox"]').click()
      rowOf(container, 'm2').querySelector('input[type="checkbox"]').click()
    })
    await React.act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent.startsWith('识别所选')).click()
    })
    await settleOnce(React)
    send('echo-openai/m2', 'challenge', { index: 0, prompt: 'p2', expected: 300 })
    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.5, top: [], samples: [] })
    await settleOnce(React)
    assert.equal(cards(container).length, 2)

    // 批次仍活动(m2 检查中),重测 m1:只替换 m1 的卡
    await React.act(async () => { rowButton(container, 'm1').click() })
    await settleOnce(React)
    assert.equal(identifyCalls(calls).length, 3, '重测再发一条 m1 的独立 POST')
    assert.equal(cards(container).length, 2, '批次活动时不清其他旧卡')
    const fresh = cardOf(container, 'echo-openai/m1')
    assert.match(fresh.textContent, /生成中/, 'm1 卡被替换为新卡')
    assert.equal(rowButton(container, 'm1').textContent, '识别中…')
    assert.match(cardOf(container, 'echo-openai/m2').textContent, /挑战 #1/, 'm2 卡保留')

    // 旧 m1 流的迟到事件:runId 不匹配,不落新卡
    send('echo-openai/m1', 'delta', { index: 0, text: '旧流泄漏' }, 0)
    await settleOnce(React)
    assert.ok(!fresh.textContent.includes('旧流泄漏'), '旧流事件命中不到重测后的卡')
    send('echo-openai/m1', 'delta', { index: 0, text: '新流内容' })
    await settleOnce(React)
    assert.match(fresh.textContent, /新流内容/, '新流事件正常落卡')
    close('echo-openai/m1', 0)
    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-y', probability: 0.9, top: [], samples: [] })
    await settleOnce(React)
    assert.match(cardOf(container, 'echo-openai/m1').textContent, /最像：glm-y/)
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('全部终态后下次点击才清旧卡:done 无结果仅该行失败;批次清空后点击只留新卡', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send, close } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => {
      rowOf(container, 'm1').querySelector('input[type="checkbox"]').click()
      rowOf(container, 'm2').querySelector('input[type="checkbox"]').click()
    })
    await React.act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent.startsWith('识别所选')).click()
    })
    await settleOnce(React)
    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.5, top: [], samples: [] })
    send('echo-openai/m2', 'done', { count: 1 })
    await settleOnce(React)
    assert.equal(cards(container).length, 2, '两行都终态后旧卡保留到下次点击')
    assert.match(cardOf(container, 'echo-openai/m2').textContent, /失败原因：识别流提前结束/, 'done 无结果立即失败该行,不等 EOF')
    assert.equal(rowButton(container, 'm2').disabled, false)
    // done 已终态:读取器应已取消,再 close 流会因已取消而抛错
    let cancelError = null
    try { close('echo-openai/m2') } catch (error) { cancelError = error }
    assert.ok(cancelError !== null, 'done 后读取器已释放,流已取消')

    await React.act(async () => { rowButton(container, 'm1').click() })
    await settleOnce(React)
    const remaining = cards(container)
    assert.equal(remaining.length, 1, '全部终态后下次点击清掉全部旧卡,只留新卡')
    assert.ok(remaining[0].textContent.includes('echo-openai/m1'))
    assert.match(remaining[0].textContent, /生成中/)
    assert.equal(rowButton(container, 'm2').textContent, '重新识别', '未参与的模型行不受影响')
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('跨弹窗保留:识别中重开弹窗仍显示检查中;终态卡与历史保留', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const first = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => { rowButton(first.container, 'm1').click() })
    await settleOnce(React)
    await React.act(async () => { first.root.unmount() })
    // 流保持打开:请求跨弹窗存活
    const second = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    assert.equal(rowButton(second.container, 'm1').textContent, '识别中…', '重开后仍显示检查中')
    assert.equal(rowButton(second.container, 'm1').disabled, true)
    assert.equal(cards(second.container).length, 1, '活动卡跨弹窗保留')
    send('echo-openai/m1', 'result', { key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.5, top: [], samples: [] })
    await settleOnce(React)
    assert.match(cardOf(second.container, 'echo-openai/m1').textContent, /最像：glm-x/)
    assert.equal(rowButton(second.container, 'm1').disabled, false)
    assert.equal(historyCalls(calls).length, 1, '跨弹窗写入历史照常')
    await teardown(React, second.root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('HTTP 错误:仅该行失败并写失败历史,不产生卡内容', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl } = makeFetch({ calls, feeds, identifyStatus: 502 })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => { rowButton(container, 'm1').click() })
    await settleOnce(React)
    assert.match(cardOf(container, 'echo-openai/m1').textContent, /失败原因：HTTP 502/)
    assert.doesNotMatch(cardOf(container, 'echo-openai/m1').textContent, /生成中|只能给出排名|参考库没有给出排名/)
    assert.equal(rowButton(container, 'm1').disabled, false)
    const verdict = JSON.parse(historyCalls(calls)[0].body).summaries[0]
    assert.deepEqual([verdict.key, verdict.failed, verdict.verdict], ['echo-openai/m1', true, '失败：HTTP 502'])
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})

test('被字符兜底截断但计入评分的样本:挑战框与样本行都标出残缺', async () => {
  enableAct()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  const dom = installDom()
  const calls = []
  const feeds = new Map()
  const { fetchImpl, send } = makeFetch({ calls, feeds })
  try {
    const T = loadClient(React, fetchImpl)
    const { container, root } = await mountModal(React, ReactDOMClient, dom, T, fetchImpl)
    await React.act(async () => { rowButton(container, 'm1').click() })
    await settleOnce(React)
    send('echo-openai/m1', 'sample', {
      index: 0, numbers: 222, stopReason: 'max-tokens', truncated: true,
      reason: '思考与回答达到 5120 字符上限，已主动停止；数字已达门槛，按残缺样本计入',
    })
    send('echo-openai/m1', 'result', {
      key: 'echo-openai/m1', decision: 'scored', predictionName: 'glm-x', probability: 0.5, top: [],
      samples: [{ numbers: 222, stopReason: 'max-tokens', truncated: true }],
    })
    await settleOnce(React)
    const card = cardOf(container, 'echo-openai/m1').textContent
    assert.match(card, /222 个数字\(残缺\)/, '挑战框标出残缺')
    assert.match(card, /#1 222 个数字\(残缺\)/, '样本行标出残缺而非仅显示截断')
    assert.match(card, /最像：glm-x/, '数字达门槛仍正常评分')
    await teardown(React, root, feeds)
  } finally {
    dom.restore()
    disableAct()
  }
})
