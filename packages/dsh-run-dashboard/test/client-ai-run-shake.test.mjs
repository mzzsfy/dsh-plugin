import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { SESSION_A, WS_A, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const notice = { type: 'ai-task-run' }

async function fixture() {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => path === '/scan' ? scanOf(WS_A.path, [], [], []) : { ok: true, runs: [] },
  })
  // jsdom 不合成动画，记录浏览器实际收到的关键帧与取消请求。
  const animations = []
  plugin.dom.window.HTMLElement.prototype.animate = function (frames, options) {
    const animation = { element: this, frames, options, cancelled: false, cancel() { this.cancelled = true } }
    animations.push(animation)
    return animation
  }
  return { plugin, animations, ball: plugin.document.querySelector('.rd-ball') }
}

test('悬浮球：每条新任务提示都从头抖动并归位，保持原按钮和焦点，不额外拉取数据', async () => {
  const { plugin, animations, ball } = await fixture()
  const requests = plugin.calls.length
  ball.focus()
  await plugin.emitBus({ type: 'other' })
  assert.equal(animations.length, 0)
  await plugin.emitBus(notice)
  await plugin.emitBus(notice)
  assert.equal(animations.length, 2)
  assert.equal(animations[0].cancelled, true)
  const last = animations[1]
  assert.equal(last.element, ball)
  assert.equal(last.cancelled, false)
  assert.ok(last.options.duration > 0 && last.options.duration < 1000)
  assert.ok(last.frames.some(frame => frame.transform.includes('translateX(-')))
  assert.ok(last.frames.some(frame => /translateX\([1-9]/.test(frame.transform)))
  assert.equal(last.frames.at(-1).transform, 'none')
  assert.equal(plugin.document.activeElement, ball)
  assert.equal(plugin.calls.length, requests)
  const { busListenerCount } = plugin
  await plugin.dispose()
  assert.equal(busListenerCount(), 0)
  assert.equal(last.cancelled, true)
})

test('悬浮球：面板展开时中断动画，收起后不补播，下一条任务仍可提示', async () => {
  const { plugin, animations, ball } = await fixture()
  await plugin.emitBus(notice)
  await plugin.click(ball)
  assert.equal(animations[0]?.cancelled, true)
  await plugin.emitBus(notice)
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.equal(animations.length, 1)
  await plugin.emitBus(notice)
  assert.equal(animations.length, 2)
  assert.equal(animations[1].element, plugin.document.querySelector('.rd-ball'))
})

test('悬浮球：减少动态效果时不移动，切回正常模式后新任务恢复抖动', async () => {
  const { plugin, animations } = await fixture()
  plugin.dom.window.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)' })
  await plugin.emitBus(notice)
  assert.equal(animations.length, 0)
  plugin.dom.window.matchMedia = () => ({ matches: false })
  await plugin.emitBus(notice)
  assert.equal(animations.length, 1)
})
