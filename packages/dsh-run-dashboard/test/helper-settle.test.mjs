import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installDom, loadReact, loadReactDom, settleOnce, waitFor } from './helpers/real-dom.mjs'

// 锁定 settleOnce 的两条结算契约,它们决定了夹具能否省掉末尾的定时器拍(结论:不能)
const WAIT_ROUNDS = 10

test('settleOnce_有在途线程池IO_返回时已完成', async () => {
  const dom = installDom()
  const React = loadReact()
  try {
    const dir = await mkdtemp(join(tmpdir(), 'settle-io-'))
    const file = join(dir, 'payload.txt')
    await writeFile(file, 'x')
    let finished = false
    try {
      const pending = readFile(file, 'utf8').then(() => { finished = true })
      await settleOnce(React, WAIT_ROUNDS)
      assert.equal(finished, true, 'settleOnce 返回前在途文件读取必须完成')
      await pending
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } finally {
    dom.restore()
  }
})

test('settleOnce_浏览器式异步任务_已派发并渲染', async () => {
  const dom = installDom()
  const React = loadReact()
  const ReactDOMClient = loadReactDom()
  try {
    // 受控 details 与生产编辑器同构:用户点击后由浏览器异步派发 toggle,React 在 onToggle 里才展开内容。
    // 这类任务走 timer 队列而非线程池,只有让出定时器拍才会执行
    const container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    const root = ReactDOMClient.createRoot(container)
    let toggled = 0
    const ControlledDetails = () => {
      const [open, setOpen] = React.useState(false)
      return React.createElement('details', { open, onToggle: (event) => { toggled += 1; setOpen(event.currentTarget.open) } },
        React.createElement('summary', null, '展开'),
        open ? React.createElement('p', { 'data-rendered': '' }, '内容') : null)
    }
    await React.act(async () => { root.render(React.createElement(ControlledDetails)) })
    await settleOnce(React, WAIT_ROUNDS)
    await React.act(async () => { container.querySelector('summary').click() })
    await settleOnce(React, WAIT_ROUNDS)
    assert.ok(toggled > 0, 'settleOnce 返回前 toggle 必须已派发')
    assert.ok(container.querySelector('[data-rendered]') !== null, 'settleOnce 返回前展开内容必须已渲染')
    await React.act(async () => { root.unmount() })
  } finally {
    dom.restore()
  }
})

test('waitFor_真实定时任务_条件成立才返回且超时报告原因', async () => {
  let ready = false
  setTimeout(() => { ready = true }, 20)
  await waitFor(async () => {}, () => ready, '真实定时任务未完成')
  await assert.rejects(
    waitFor(async () => {}, () => false, '等待超时', { timeoutMs: 20 }),
    { message: '等待超时' },
  )
})
