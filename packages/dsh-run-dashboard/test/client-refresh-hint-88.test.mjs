import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { SESSION_A, WS_A, WS_B, buttonByAria, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

test('会话切走不显示文字，仅刷新图标缓转，切回停转，重新加载成功后使用新工作区', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan' && plugin.calls.filter(call => call.path === '/scan').length === 1) return scanOf('/work/a', [config('a', 1000)], [], [])
      if (path === '/scan') { const b = plugin.calls.filter(call => call.path === '/scan').at(-1).headers['x-dsh-workspace-id'] === WS_B.workspaceId; return scanOf(b ? '/work/b' : '/work/a', [config(b ? 'b' : 'a', 1000)], [], []) }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const doc = plugin.document
  const spin = () => plugin.document.querySelector('[data-role="reload"]').dataset.refreshHint
  assert.equal(spin(), 'false', JSON.stringify(plugin.ctxTarget))
  const before = plugin.calls.length
  await plugin.setSessions(sessionsState(WS_B.sessionIds[0]))
  await plugin.refresh()
  assert.ok(plugin.pageSession.hostWorkspace, JSON.stringify(plugin.ctxTarget))
  assert.equal(spin(), 'true')
  const icon = doc.querySelector('[data-role="reload"] svg')
  assert.equal(icon.classList.contains('rd-refresh-glyph'), true, '刷新图标单独标记旋转元素')
  assert.equal(icon.getAttribute('viewBox'), '0 0 16 16')
  assert.equal(icon.querySelector('path').getAttribute('d'),
    'M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33M14 2v3.33h-3.33',
    '刷新箭头按 viewBox 中心绘制，避免绕偏心轴晃动')
  const rules = [...doc.styleSheets].flatMap(sheet => [...sheet.cssRules])
  const motion = rules.find(rule => rule.selectorText && rule.style.animation && icon.matches(rule.selectorText))
  assert.ok(motion !== undefined, '待刷新时刷新图标命中动画规则')
  assert.match(motion.selectorText, /\.rd-float-reload\[data-refresh-hint="true"\] \.rd-refresh-glyph/, '动画只绑定刷新图标')
  assert.match(motion.style.animation, /\blinear\b.*\binfinite\b/, '待刷新时匀速连续转动')
  const glyph = rules.find(rule => rule.selectorText === '.rd-float-reload .rd-refresh-glyph')
  assert.ok(glyph !== undefined, '刷新图标有独立旋转轴规则')
  assert.equal(glyph.style.getPropertyValue('transform-box'), 'view-box', '旋转按图标坐标系定位')
  assert.equal(glyph.style.getPropertyValue('transform-origin'), 'center', '旋转轴在图标中心')
  const frames = rules.find(rule => rule.name === 'rd-refresh-attention')
  assert.deepEqual([...frames.cssRules].map(frame => frame.style.transform), ['rotate(0turn)', 'rotate(1turn)'], '整圈顺转，不在半圈处反向')
  const reduced = rules.find(rule => rule.media?.mediaText?.includes('prefers-reduced-motion')
    && [...rule.cssRules].some(child => child.selectorText === '.rd-float-reload[data-refresh-hint="true"] .rd-refresh-glyph'
      && child.style.animation === 'none'
      && child.style.color === 'var(--rd-accent)'))
  assert.ok(reduced !== undefined, '减少动态效果时停转并改用主题强调色提示')
  assert.equal(doc.querySelector('[data-role="reload"]').disabled, false)
  assert.equal(doc.querySelector('[data-role="reload"]').matches(':hover'), false)
  assert.doesNotMatch(doc.querySelector('.rd-list-pane').textContent, /宿主当前会话已切换|重新加载工作区后生效/)
  assert.equal(doc.querySelector('.rd-list-pane .rd-notice'), null, '新提示只留在刷新图标')
  assert.equal(plugin.calls.length, before, '切换会话不自作主张读取')
  assert.equal(doc.querySelector('.rd-workspace__title').textContent, '工作区 A')
  assert.equal(plugin.pageSession.state.configs[0].configId, 'a')
  await plugin.setSessions(sessionsState(SESSION_A))
  await plugin.refresh()
  assert.equal(spin(), 'false', '重回原会话停止')
  await plugin.setSessions(sessionsState(WS_B.sessionIds[0]))
  await plugin.refresh()
  assert.equal(spin(), 'true')
  const release = plugin.hold('/scan')
  await plugin.click(buttonByAria(plugin.document, '重新加载工作区'))
  assert.equal(plugin.document.querySelector('[data-role="reload"]').dataset.refreshHint, 'true')
  release()
  await plugin.refresh()
  const { workspaceId } = plugin.pageSession.hostWorkspace
  await plugin.refresh()
  assert.equal(workspaceId, WS_B.workspaceId)
  assert.equal(plugin.document.querySelector('.rd-workspace__title').textContent, '工作区 B')
  assert.equal(plugin.pageSession.state.configs[0].configId, 'b')
  assert.equal(plugin.document.querySelector('[data-role="reload"]').dataset.refreshHint, 'false')
})
