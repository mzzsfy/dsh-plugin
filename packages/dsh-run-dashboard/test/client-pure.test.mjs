// Client 纯函数:几何钳制、徽章映射、会话判定、目标载荷。都不碰 DOM。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)

test('徽章:只数运行中,超过两位数显示 99+', async () => {
  const { tests } = await loadClient()
  assert.equal(tests.badgeTextOf(0), '0')
  assert.equal(tests.badgeTextOf(5), '5')
  assert.equal(tests.badgeTextOf(99), '99')
  assert.equal(tests.badgeTextOf(100), '99+')
})

test('球徽章:只数运行中,读取失败按零', async () => {
  const { tests } = await loadClient()
  assert.equal(
    tests.ballBadgeOf({ ok: true, runs: [{ state: 'running' }, { state: 'stopping' }, { state: 'running' }] }),
    2,
  )
  assert.equal(tests.ballBadgeOf({ ok: false, code: 'store/corrupted', store: 'runs' }), 0)
  assert.equal(tests.ballBadgeOf({ ok: true }), 0)
})

test('徽章:失败态仍是「已停止」,失败标记不是第五种徽章', async () => {
  const { tests } = await loadClient()
  for (const state of ['failed-exit', 'failed-build', 'failed-beforeRun', 'failed-spawn']) {
    assert.equal(tests.badgeTextOfRun(state), '已停止', `${state} 的徽章不对`)
    assert.equal(tests.badgeClassOfRun(state), 'rd-badge--stopped')
  }
  for (const state of ['stopped', 'exited']) {
    assert.equal(tests.badgeTextOfRun(state), '已停止', `${state} 的徽章不对`)
    assert.equal(tests.badgeClassOfRun(state), 'rd-badge--stopped rd-badge--normal-stop', `${state} 应使用正常停止灰色`)
  }
  for (const state of ['running', 'stopping']) {
    assert.match(tests.badgeTextOfRun(state), /^运行中/, `${state} 的徽章不对`)
  }
  assert.equal(tests.badgeTextOfRun('stopping'), '运行中（停止处理中）', '停止处理中挂辅助标记')
  assert.equal(tests.badgeTextOfRun('stop-unconfirmed-live'), '停止未确认')
  assert.equal(tests.badgeTextOfRun('stop-unconfirmed-cleanup'), '已停止（停止清理未确认）')
  assert.equal(tests.badgeClassOfRun('stop-unconfirmed-cleanup'), 'rd-badge--stopped', '停止清理未确认不套用正常停止灰色')
  for (const state of ['queued', 'building', 'starting', 'restarting']) {
    assert.equal(tests.badgeTextOfRun(state), '准备中', `${state} 的徽章不对`)
    assert.equal(tests.badgeClassOfRun(state), 'rd-badge--preparing')
  }
  // 失败标记不是第五种徽章:徽章文字不变,只有悬停那一句带原因
  assert.equal(tests.badgeTextOfRun('failed-exit'), '已停止')
  assert.equal(tests.failureTitleOf('failed-exit'), '异常退出')
  assert.equal(tests.failureTitleOf('running'), null)
})

test('几何:视口比最小尺寸还小时,面板取视口尺寸且不越界', async () => {
  const { tests } = await loadViewport(200, 150)
  const rect = tests.fitPanelRect({ left: -500, top: -500, width: 9999, height: 9999 })
  assert.equal(rect.width, 200, '宽度要收成视口宽')
  assert.equal(rect.height, 150, '高度要收成视口高')
  assert.equal(rect.left, 0)
  assert.equal(rect.top, 0)
})

test('几何:视口极窄时面板仍落在视口内', async () => {
  const { tests } = await loadViewport(20, 20)
  const rect = tests.fitPanelRect({ left: 999, top: 999, width: 460, height: 520 })
  assert.ok(rect.width <= 20, `宽度越界 ${rect.width}`)
  assert.ok(rect.height <= 20, `高度越界 ${rect.height}`)
  assert.ok(rect.left >= 0 && rect.left + rect.width <= 20, 'left 越界')
  assert.ok(rect.top >= 0 && rect.top + rect.height <= 20, 'top 越界')
})

test('几何:移动只挪位置,不改尺寸', async () => {
  const { tests } = await loadViewport(1200, 900)
  // 用户拖着面板往左上移动
  const moved = tests.clampPosition({ left: -40, top: -30, width: 400, height: 300 })
  assert.equal(moved.width, 400, '移动不能改宽度')
  assert.equal(moved.height, 300, '移动不能改高度')
  assert.equal(moved.left, 0)
  assert.equal(moved.top, 0)
})

test('几何:面板八向缩放从被拖动的一边改变位置与尺寸', async () => {
  const { tests } = await loadViewport(1280, 800)
  const origin = { left: 200, top: 150, width: 500, height: 300 }
  const viewport = { width: 1280, height: 800 }
  const cases = {
    se: [{ left: 200, top: 150, width: 530, height: 320 }, 30, 20],
    sw: [{ left: 170, top: 150, width: 530, height: 320 }, -30, 20],
    ne: [{ left: 200, top: 130, width: 530, height: 320 }, 30, -20],
    nw: [{ left: 170, top: 130, width: 530, height: 320 }, -30, -20],
    e: [{ left: 200, top: 150, width: 530, height: 300 }, 30, 20],
    s: [{ left: 200, top: 150, width: 500, height: 320 }, 30, 20],
    w: [{ left: 170, top: 150, width: 530, height: 300 }, -30, 20],
    n: [{ left: 200, top: 130, width: 500, height: 320 }, 30, -20],
  }
  for (const [direction, [expected, dx, dy]] of Object.entries(cases)) {
    assert.deepEqual(tests.resizePanelRect(origin, direction, dx, dy, viewport), expected, direction)
  }
})

test('几何:面板缩放约束在视口内且不小于最小尺寸', async () => {
  const { tests } = await loadViewport(1280, 800)
  const viewport = { width: 1280, height: 800 }
  const origin = { left: 200, top: 150, width: 500, height: 300 }
  assert.deepEqual(
    tests.resizePanelRect(origin, 'e', -10000, 0, viewport),
    { left: 200, top: 150, width: tests.PANEL_MIN_WIDTH, height: 300 },
  )
  assert.deepEqual(
    tests.resizePanelRect(origin, 'w', 10000, 0, viewport),
    { left: 700 - tests.PANEL_MIN_WIDTH, top: 150, width: tests.PANEL_MIN_WIDTH, height: 300 },
  )
  assert.deepEqual(
    tests.resizePanelRect(origin, 's', 0, -10000, viewport),
    { left: 200, top: 150, width: 500, height: tests.PANEL_MIN_HEIGHT },
  )
  assert.deepEqual(
    tests.resizePanelRect(origin, 'n', 0, 10000, viewport),
    { left: 200, top: 450 - tests.PANEL_MIN_HEIGHT, width: 500, height: tests.PANEL_MIN_HEIGHT },
  )
  assert.deepEqual(
    tests.resizePanelRect(origin, 'nw', -10000, -10000, viewport),
    { left: 0, top: 0, width: 700, height: 450 },
  )
  assert.deepEqual(
    tests.resizePanelRect({ left: 800, top: 500, width: 400, height: 300 }, 'se', 10000, 10000, viewport),
    { left: 800, top: 500, width: 480, height: 300 },
  )
  const tiny = await loadViewport(200, 150)
  const fitted = { left: 0, top: 0, width: 200, height: 150 }
  const tinyViewport = { width: 200, height: 150 }
  assert.deepEqual(tiny.tests.resizePanelRect(fitted, 'e', -100, 0, tinyViewport), fitted, '视口小于最小尺寸时保持视口尺寸')
  assert.deepEqual(tiny.tests.resizePanelRect(fitted, 'se', -100, -100, tinyViewport), fitted, '视口小于最小尺寸时四角也不缩小')
})

test('几何:小视口下的面板手势只更新本次改动的字段', async () => {
  const { tests } = await loadViewport(500, 800)
  const remembered = { left: 520, top: 280, width: 760, height: 520 }
  const origin = { left: 0, top: 280, width: 500, height: 520 }
  assert.deepEqual(
    tests.mergePanelGesture(remembered, origin, { left: 0, top: 260, width: 500, height: 520 }),
    { left: 520, top: 260, width: 760, height: 520 },
    '纵向移动保留宽度和横向位置',
  )
  assert.deepEqual(
    tests.mergePanelGesture(remembered, origin, { left: 30, top: 280, width: 500, height: 520 }),
    { left: 30, top: 280, width: 760, height: 520 },
    '横向移动保留高度和纵向位置',
  )
  assert.deepEqual(
    tests.mergePanelGesture(remembered, origin, { left: 0, top: 280, width: 400, height: 520 }),
    { left: 520, top: 280, width: 400, height: 520 },
    '只改宽度时保留位置',
  )
  assert.deepEqual(
    tests.mergePanelGesture(remembered, origin, { left: 0, top: 300, width: 500, height: 500 }),
    { left: 520, top: 300, width: 760, height: 500 },
    '纵向缩放保留宽度和横向位置',
  )
  assert.deepEqual(
    tests.mergePanelGesture(null, origin, { left: 0, top: 260, width: 500, height: 520 }),
    { left: 0, top: 260, width: 500, height: 520 },
    '没有记住值时以本次显示为基线',
  )
})

test('几何:L13 首次展开贴球上方、左侧或视口右下角', async () => {
  const { tests } = await loadViewport(820, 900)
  assert.deepEqual(tests.defaultPanelRect({ x: 760, y: 840 }), { left: 44, top: 320, width: 760, height: 520 })
  assert.deepEqual(tests.defaultPanelRect({ x: 760, y: 40 }), { left: 0, top: 380, width: 760, height: 520 })
  const narrow = await loadViewport(300, 200)
  assert.deepEqual(narrow.tests.defaultPanelRect({ x: 20, y: 20 }), { left: 0, top: 0, width: 300, height: 200 })
})

test('几何:球默认吸在右侧边缘半隐，下边保留边距', async () => {
  for (const [width, height] of [[1200, 900], [1516, 1058], [800, 600]]) {
    const view = await loadViewport(width, height)
    const pos = view.tests.defaultBallPosition()
    assert.equal(pos.x, width - view.tests.BALL_SIZE / 2, `${width}x${height} 的右侧半隐位置不对`)
    assert.equal(pos.y, height - view.tests.BALL_SIZE - view.tests.VIEWPORT_MARGIN, `${width}x${height} 的下边缘边距不对`)
    assert.equal(pos.x + view.tests.BALL_SIZE / 2, width, '默认球心落在右边界，只露半圆')
  }
  // 视口还没有有效尺寸时取左上角，不产生更远的越界坐标
  const zero = await loadViewport(0, 0)
  assert.deepEqual(zero.tests.defaultBallPosition(), { x: 0, y: 0 })
  // 启动时的 0 尺寸之后布局才稳下来:按稳下来的视口重算,球吸在右侧半隐而不是停在左上
  const late = await loadViewport(0, 0)
  late.window.innerWidth = 1516
  late.window.innerHeight = 1058
  const settled = late.tests.defaultBallPosition()
  assert.equal(settled.x, 1516 - late.tests.BALL_SIZE / 2)
  assert.equal(settled.y, 1058 - late.tests.BALL_SIZE - late.tests.VIEWPORT_MARGIN)
})

// 拖动中的球盒：横向允许贴边半隐，纵向完整留在视口内，球心始终可见。
function assertVisible(ball, size, width, height, label) {
  const half = size / 2
  const minX = width < half ? 0 : -half
  const maxX = width < half ? 0 : width - half
  const centerX = ball.x + size / 2
  const centerY = ball.y + size / 2
  if (width < half) assert.equal(ball.x, 0, `${label}: 极窄视口应贴左边缘起点`)
  else assert.ok(centerX >= 0 && centerX <= width, `${label}: 球心 x=${centerX} 不在 [0,${width}]`)
  assert.ok(centerY >= 0 && centerY <= height, `${label}: 球心 y=${centerY} 不在 [0,${height}]`)
  assert.ok(ball.x >= minX, `${label}: 左边界越界`)
  assert.ok(ball.x <= maxX, `${label}: 右边界越界`)
  assert.ok(ball.y >= 0 && ball.y <= Math.max(0, height - size), `${label}: 纵向越界`)
}

test('几何:拖动中的球盒横向贴边最多半隐，纵向完整留在视口内', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const mid = 600
  const cases = [
    { name: '左边界', input: { x: -999, y: mid }, expect: { x: -size / 2, y: mid } },
    { name: '右边界', input: { x: width + 999, y: mid }, expect: { x: width - size / 2, y: mid } },
    { name: '上边界', input: { x: mid, y: -999 }, expect: { x: mid, y: 0 } },
    { name: '下边界', input: { x: mid, y: height + 999 }, expect: { x: mid, y: height - size } },
  ]
  for (const item of cases) {
    const ball = tests.clampBall(item.input)
    assert.deepEqual(ball, item.expect, item.name)
    assertVisible(ball, size, width, height, item.name)
  }
})

test('几何:拖动中角落两轴同时越出时横向保留半隐端点，纵向夹回视口', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const levels = [-size / 2, -1, 0, 1, 5, 9, width, height, width - size + 4, height - size + 9]
  for (const x of levels) {
    for (const y of levels) {
      const ball = tests.clampBall({ x, y })
      assertVisible(ball, size, width, height, `clampBall(${x},${y})`)
    }
  }
  assert.deepEqual(tests.clampBall({ x: -size / 2, y: height + 500 }), { x: -size / 2, y: height - size })
  assert.deepEqual(tests.clampBall({ x: -3, y: height + 500 }), { x: -3, y: height - size })
  assert.deepEqual(tests.clampBall({ x: width - size / 2, y: size / 2 }), { x: width - size / 2, y: size / 2 })
})

test('几何:完全在屏内的落点原样保留,拖动不做任何吸附', async () => {
  const { tests } = await loadViewport(1516, 1058)
  for (const pos of [{ x: 0, y: 0 }, { x: 16, y: 998 }, { x: 1456, y: 16 }, { x: 700, y: 400 }]) {
    assert.deepEqual(tests.clampBall(pos), pos, `贴着边也不该被挪走: ${JSON.stringify(pos)}`)
  }
})

test('几何:强制吸附按球心选择最近左右边缘，只露半圆', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const left = tests.snapBall({ x: 100, y: 300 })
  assert.deepEqual(left, { x: -size / 2, y: 300 }, '靠左拖动吸到左边缘')
  assert.equal(left.x + size / 2, 0, '球心落在左边界')
  const right = tests.snapBall({ x: 1200, y: 300 })
  assert.deepEqual(right, { x: width - size / 2, y: 300 }, '靠右拖动吸到右边缘')
  assert.equal(right.x + size / 2, width, '球心落在右边界')
  assert.deepEqual(tests.snapBall({ x: 1200, y: 300 }, null, 'left'), left, '已记住的侧边优先于球心距离')
  assert.deepEqual(tests.snapBall({ x: width / 2 - size / 2, y: 300 }), right, '球心正好居中时落在右侧')
})

test('几何:松手落点距左右边缘不超过阈值才吸附，否则保持自由落点', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const threshold = tests.BALL_SNAP_THRESHOLD
  assert.equal(threshold, 10)
  assert.deepEqual(
    tests.settleBall({ x: threshold, y: 300 }),
    { ball: { x: -size / 2, y: 300 }, side: 'left' },
    '距左边缘正好达到阈值仍吸附',
  )
  assert.deepEqual(
    tests.settleBall({ x: threshold + 1, y: 300 }),
    { ball: { x: threshold + 1, y: 300 }, side: null },
    '超过阈值保持自由落点',
  )
  const rightEdge = width - size - threshold
  assert.deepEqual(
    tests.settleBall({ x: rightEdge, y: 300 }),
    { ball: { x: width - size / 2, y: 300 }, side: 'right' },
    '距右边缘正好达到阈值仍吸附',
  )
  assert.deepEqual(
    tests.settleBall({ x: rightEdge - 1, y: 300 }),
    { ball: { x: rightEdge - 1, y: 300 }, side: null },
    '超过阈值保持自由落点',
  )
  assert.deepEqual(
    tests.settleBall({ x: width / 2, y: height + 50 }),
    { ball: { x: width / 2, y: height - size }, side: null },
    '自由落点纵向仍夹在视口内',
  )
  assert.equal(tests.settleBall({ x: -size / 2, y: 300 }).side, 'left', '半隐球仍贴左边缘')
})

test('几何:吸附保留纵向位置并夹在视口内，过窄视口不回退到更深的负坐标', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  assert.equal(tests.snapBall({ x: 100, y: -50 }).y, 0)
  assert.equal(tests.snapBall({ x: 100, y: height + 50 }).y, height - size)
  const tiny = await loadViewport(size / 2 - 1, 100)
  const snapped = tiny.tests.snapBall({ x: 0, y: 20 })
  assert.equal(snapped.x, 0, '宽度不足半圆时贴边起点不越过左边界')
  assert.ok(snapped.x + size / 2 >= 0, '极窄视口仍保留球的可拖拽部分')
  assert.equal(tiny.tests.clampBall({ x: 100, y: 20 }).x, 0, '拖动夹取在极窄视口同样落在左边缘起点')
  const zero = await loadViewport(0, 0)
  assert.deepEqual(zero.tests.snapBall({ x: 10, y: 10 }), { x: 0, y: 0 })
})

test('几何:视口缩放保持已选侧边，初始阶段回到默认右侧半隐', async () => {
  const width = 1516
  const height = 1058
  const { tests, window } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const placedRight = tests.snapBall({ x: 1000, y: 500 }, null, 'right')
  assert.deepEqual(tests.ballOnResize(tests.BALL_PHASE.PLACED, placedRight, 'right'), placedRight, '相同尺寸时不挪动')
  window.innerWidth = 900
  window.innerHeight = 600
  assert.deepEqual(
    tests.ballOnResize(tests.BALL_PHASE.PLACED, placedRight, 'right'),
    { x: 900 - size / 2, y: 500 },
    '缩容后仍吸右边缘',
  )
  const placedLeft = tests.snapBall({ x: 100, y: 1000 }, null, 'left')
  assert.deepEqual(
    tests.ballOnResize(tests.BALL_PHASE.PLACED, placedLeft, 'left'),
    { x: -size / 2, y: 600 - size },
    '缩容后仍吸左边缘并夹住纵向位置',
  )
  assert.deepEqual(
    tests.ballOnResize(tests.BALL_PHASE.INITIAL, { x: 0, y: 0 }, 'left'),
    { x: 900 - size / 2, y: 600 - size - tests.VIEWPORT_MARGIN },
    '初始阶段跟随布局回到默认右侧半隐',
  )
  window.innerWidth = 900
  window.innerHeight = 600
  assert.deepEqual(
    tests.ballOnResize(tests.BALL_PHASE.PLACED, { x: 950, y: 650 }, null),
    { x: 900 - size, y: 600 - size },
    '自由落点缩放时夹进可视区，不吸回边缘',
  )
})

test('持久化:坏 JSON 与字段缺失回退为空，吸附落点按视口重算、自由落点夹进可视区', async () => {
  const key = 'dsh-run-dashboard:ball-position'
  const store = (raw) => ({ getItem: (name) => (name === key ? raw : null) })
  const { tests } = await loadViewport(1516, 1058)
  assert.equal(tests.BALL_STORAGE_KEY, key)
  assert.equal(tests.readBallPlacement(store(null)), null, '未存过不恢复')
  for (const raw of [
    '{bad json',
    'null',
    '"text"',
    '[]',
    JSON.stringify({ x: 10, y: 20 }),
    JSON.stringify({ x: 10, y: 20, side: 'top' }),
    JSON.stringify({ x: 10, y: null, side: 'left' }),
    JSON.stringify({ x: '10', y: 20, side: 'left' }),
    JSON.stringify({ x: null, y: 20, side: 'left' }),
    JSON.stringify({ x: 10, y: '20', side: 'left' }),
  ]) {
    assert.equal(tests.readBallPlacement(store(raw)), null, `坏存储 ${raw} 必须忽略`)
  }
  const valid = JSON.stringify({ x: 100, y: 300, side: 'left' })
  assert.deepEqual(tests.readBallPlacement(store(valid)), { x: 100, y: 300, side: 'left' })
  assert.deepEqual(
    tests.restoreBallPlacement(store(valid), { width: 1516, height: 1058 }),
    { ball: { x: -tests.BALL_SIZE / 2, y: 300 }, side: 'left' },
    '恢复时按当前视口吸回记住的一侧并夹取纵向位置',
  )
  assert.deepEqual(
    tests.restoreBallPlacement(store(JSON.stringify({ x: 0, y: 20, side: 'left' })), { width: 10, height: 100 }),
    { ball: { x: 0, y: 20 }, side: 'left' },
    '极窄视口下明确记住的侧边不丢失',
  )
  assert.deepEqual(
    tests.restoreBallPlacement(store(valid), { width: 400, height: 100 }),
    { ball: { x: -tests.BALL_SIZE / 2, y: 100 - tests.BALL_SIZE }, side: 'left' },
    '旧纵向坐标超出当前视口时夹回可视范围',
  )
  const free = JSON.stringify({ x: 700, y: 400, side: null })
  assert.deepEqual(tests.readBallPlacement(store(free)), { x: 700, y: 400, side: null }, '自由落点用空侧边存储')
  assert.deepEqual(
    tests.restoreBallPlacement(store(free), { width: 1516, height: 1058 }),
    { ball: { x: 700, y: 400 }, side: null },
    '恢复自由落点时不强行吸附',
  )
  assert.deepEqual(
    tests.restoreBallPlacement(store(free), { width: 500, height: 300 }),
    { ball: { x: 500 - tests.BALL_SIZE, y: 300 - tests.BALL_SIZE }, side: null },
    '自由落点恢复时按当前视口夹进可视区',
  )
})

test('持久化:存储不可用或抛错时读写静默失败', async () => {
  const { tests } = await loadViewport(1200, 900)
  const unavailable = { get localStorage() { throw new Error('denied') } }
  assert.equal(tests.ballStorageOf(unavailable), null)
  assert.equal(tests.ballStorageOf({}), null)
  assert.equal(tests.readBallPlacement({ getItem() { throw new Error('denied') } }), null)
  assert.equal(tests.readBallPlacement(null), null)
  const written = []
  assert.equal(tests.writeBallPlacement({ setItem: (key, value) => written.push([key, value]) }, { x: -22, y: 300 }, 'left'), true)
  assert.deepEqual(written, [[tests.BALL_STORAGE_KEY, JSON.stringify({ x: -22, y: 300, side: 'left' })]])
  assert.equal(tests.writeBallPlacement({ setItem() { throw new Error('quota') } }, { x: -22, y: 300 }, 'left'), false)
  assert.equal(tests.writeBallPlacement(null, { x: -22, y: 300 }, 'left'), false)
})

test('持久化:自动换行坏值回默认开启，读写失败静默', async () => {
  const { tests } = await loadViewport(1200, 900)
  const key = 'dsh-run-dashboard:log-wrap'
  assert.equal(tests.LOG_WRAP_STORAGE_KEY, key)
  const store = (raw) => ({ getItem: (name) => (name === key ? raw : null) })
  for (const raw of [null, '{bad json', '"false"', '0', 'null', '[]']) {
    assert.equal(tests.readLogWrap(store(raw)), true, `坏存储 ${raw} 回默认开启`)
  }
  assert.equal(tests.readLogWrap(store('false')), false, '关闭偏好可读回')
  assert.equal(tests.readLogWrap(store('true')), true, '开启偏好可读回')
  assert.equal(tests.readLogWrap({ getItem() { throw new Error('denied') } }), true, '读取抛错回默认')
  assert.equal(tests.readLogWrap(null), true, '存储不可用回默认')
  const written = []
  assert.equal(tests.writeLogWrap({ setItem: (name, value) => written.push([name, value]) }, false), true)
  assert.deepEqual(written, [[key, 'false']], '关闭写入 JSON 布尔')
  assert.equal(tests.writeLogWrap({ setItem() { throw new Error('quota') } }, false), false, '写入抛错静默失败')
  assert.equal(tests.writeLogWrap(null, false), false, '存储不可用写入失败')
})

test('持久化:面板位置尺寸坏值忽略，读写失败静默', async () => {
  const { tests } = await loadViewport(1200, 900)
  const key = 'dsh-run-dashboard:panel-rect'
  assert.equal(tests.PANEL_RECT_STORAGE_KEY, key)
  const store = (raw) => ({ getItem: (name) => (name === key ? raw : null) })
  const rect = { left: 12, top: 34, width: 560, height: 420 }
  assert.deepEqual(
    tests.readPanelRect(store(JSON.stringify({ ...rect, extra: 1 }))),
    rect,
    '只读位置与尺寸字段',
  )
  for (const raw of [
    null,
    '{bad json',
    'null',
    '[]',
    '{}',
    JSON.stringify({ ...rect, width: 0 }),
    JSON.stringify({ ...rect, left: null }),
    JSON.stringify({ ...rect, width: '560' }),
  ]) {
    assert.equal(tests.readPanelRect(store(raw)), null, `坏存储 ${raw} 忽略`)
  }
  assert.equal(tests.readPanelRect({ getItem() { throw new Error('denied') } }), null, '读取抛错忽略')
  assert.equal(tests.readPanelRect(null), null, '存储不可用忽略')
  const written = []
  assert.equal(
    tests.writePanelRect({ setItem: (name, value) => written.push([name, value]) }, { ...rect, extra: 1 }),
    true,
  )
  assert.deepEqual(written, [[key, JSON.stringify(rect)]], '只写位置与尺寸字段')
  assert.equal(tests.writePanelRect({ setItem() { throw new Error('quota') } }, rect), false, '写入抛错静默失败')
  assert.equal(tests.writePanelRect(null, rect), false, '存储不可用写入失败')
})

test('几何:半隐球点开时,面板按收进屏内的同一落点摆放且整块在视口里', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const ball = tests.snapBall({ x: width, y: height }, null, 'right')
  // 球自己保持半隐,只给面板算一个收进屏内的基准落点
  const anchor = tests.refitBall(ball)
  assert.equal(anchor.x, width - size)
  assert.equal(anchor.y, height - size)
  const rect = tests.fitPanelRect(tests.defaultPanelRect(anchor))
  assert.ok(rect.left >= 0 && rect.left + rect.width <= width, `面板 left 越界 ${JSON.stringify(rect)}`)
  assert.ok(rect.top >= 0 && rect.top + rect.height <= height, `面板 top 越界 ${JSON.stringify(rect)}`)
})

test('角标:球盒位置加行内偏移才是屏幕坐标,半隐时角标整块留在屏内', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const border = tests.BALL_BORDER
  // 角标是绝对定位子元素,包含块是球的边框盒:屏幕坐标 = 球位置 + 边框 + 行内偏移
  const screenBox = (ball, text) => {
    const place = tests.badgePlacementOf(ball, text)
    const offset = { left: place.left - ball.x - border, top: place.top - ball.y - border }
    const badgeWidth = text.length > 2 ? tests.BADGE_WIDE_WIDTH : tests.BADGE_WIDTH
    const left = ball.x + border + offset.left
    const top = ball.y + border + offset.top
    return { left, top, right: left + badgeWidth, bottom: top + tests.BADGE_HEIGHT, place }
  }
  // 没有任何收边时的原始摆法,即 CSS 四角类的等价位置
  const untrimmed = (ball, text) => {
    const place = tests.badgePlacementOf(ball, text)
    const right = place.corner.endsWith('right')
    const bottom = place.corner.startsWith('bottom')
    const badgeWidth = text.length > 2 ? tests.BADGE_WIDE_WIDTH : tests.BADGE_WIDTH
    return {
      left: right === true ? ball.x + size - tests.BADGE_INSET - badgeWidth : ball.x + tests.BADGE_INSET,
      top: bottom === true ? ball.y + size - tests.BADGE_INSET - tests.BADGE_HEIGHT : ball.y + tests.BADGE_INSET,
      width: badgeWidth,
    }
  }
  const spread = []
  for (const text of ['1', '99', '99+']) {
    for (let x = -size / 2; x <= width - size / 2; x += 3) {
      for (let y = -size / 2; y <= height - size / 2; y += 7) {
        const ball = tests.clampBall({ x, y })
        const box = screenBox(ball, text)
        assert.ok(box.left >= 0 && box.right <= width, `${text} (${x},${y}): 角标横向越界 ${JSON.stringify(box)}`)
        assert.ok(box.top >= 0 && box.bottom <= height, `${text} (${x},${y}): 角标纵向越界 ${JSON.stringify(box)}`)
        // 角标落在球面内侧(CSS 摆法)与屏内之间,越出球身的部分一律收进屏幕
        const raw = untrimmed(ball, text)
        assert.equal(box.left, Math.min(Math.max(raw.left, 0), width - raw.width), '行内偏移要和收进屏内的位置一致')
        assert.equal(box.top, Math.min(Math.max(raw.top, 0), height - tests.BADGE_HEIGHT), '行内偏移的纵向收边不对')
        spread.push(box.place.corner)
      }
    }
  }
  assert.ok(new Set(spread).size >= 4, '遍历应当覆盖到四个角')
  // 右下与左下两处半隐角落，角标都必须整块在屏内
  for (const side of ['right', 'left']) {
    const ball = tests.snapBall({ x: side === 'right' ? width : 0, y: height }, null, side)
    const box = screenBox(ball, '1')
    assert.ok(box.left >= 0 && box.right <= width, `${side} 半隐角落横向越界: ${JSON.stringify(box)}`)
    assert.ok(box.top >= 0 && box.bottom <= height, `${side} 半隐角落纵向越界: ${JSON.stringify(box)}`)
  }
})

test('角标:一位数与两位数同宽,99+ 用一个更宽的盒', async () => {
  const { tests } = await loadViewport(1516, 1058)
  assert.equal(tests.BADGE_WIDTH, 18)
  assert.equal(tests.BADGE_HEIGHT, 18)
  assert.ok(tests.BADGE_WIDE_WIDTH > tests.BADGE_WIDTH, '99+ 要比两位数宽')
  assert.ok(tests.BADGE_WIDE_WIDTH <= 24, `99+ 的盒不该超过手指宽度的一半: ${tests.BADGE_WIDE_WIDTH}`)
  const ball = tests.clampBall({ x: 1458, y: 1000 })
  assert.equal(tests.badgePlacementOf(ball, '1').wide, false)
  assert.equal(tests.badgePlacementOf(ball, '99').wide, false)
  assert.equal(tests.badgePlacementOf(ball, '99+').wide, true)
})

test('落点:吸附左侧后的同尺寸 resize 保持侧边，面板锚点收进屏内', async () => {
  const width = 1516
  const height = 1058
  const { tests, window } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  // 拖到左上角后吸附左侧
  const dropped = tests.snapBall({ x: -20, y: 0 })
  assert.deepEqual(dropped, { x: -size / 2, y: 0 })
  // 手势一开始,初始阶段结束:之后的 resize 保持已选侧边
  const phase = tests.ballOnGesture(tests.BALL_PHASE.INITIAL)
  assert.equal(phase, tests.BALL_PHASE.PLACED)
  assert.deepEqual(tests.ballOnResize(phase, dropped, 'left'), dropped, '相同尺寸的 resize 不该挪动球')
  // 面板按收进屏内的 anchor 摆,球自己的落点不变
  const anchor = tests.refitBall(dropped)
  assert.deepEqual(anchor, { x: 0, y: 0 })
  const rect = tests.fitPanelRect(tests.defaultPanelRect(anchor))
  assert.ok(rect.left >= 0 && rect.left + rect.width <= width && rect.top >= 0 && rect.top + rect.height <= height)
  // 视口真正缩小:仍贴左侧,不是回落默认位置
  window.innerWidth = 300
  window.innerHeight = 600
  const shrunk = tests.ballOnResize(phase, dropped, 'left')
  assert.deepEqual(shrunk, { x: -size / 2, y: 0 }, '缩容后仍贴左边缘')
  // 初始阶段(刷新后、用户没动过)才跟随布局跳回默认右侧半隐
  const fresh = tests.ballOnResize(tests.BALL_PHASE.INITIAL, { x: 0, y: 0 }, 'left')
  assert.deepEqual(fresh, { x: 300 - size / 2, y: 600 - size - tests.VIEWPORT_MARGIN })
})

test('落点:派生 click 抑制窗短于 1 秒，手势阶段只前进不后退', async () => {
  const { tests } = await loadViewport(1516, 1058)
  assert.equal(tests.DRAG_CLICK_MS, 250)
  assert.ok(tests.DRAG_CLICK_MS > 0 && tests.DRAG_CLICK_MS < 1000)
  assert.notEqual(tests.BALL_PHASE.INITIAL, tests.BALL_PHASE.PLACED)
  // 手势阶段只前进不回退
  assert.equal(tests.ballOnGesture(tests.BALL_PHASE.PLACED), tests.BALL_PHASE.PLACED)
})

test('角标:绿色底与压暗同色系文字在两主题下都过 4.5:1', async () => {
  const { tests } = await loadViewport(1516, 1058)
  const mix = Number.parseFloat(tests.BADGE_TEXT_MIX) / 100
  // 宿主两主题的成功色都是 #22c55e,深色系文字 = 18% 成功色 + 82% 黑
  const success = [0x22, 0xc5, 0x5e]
  const luminance = (rgb) => {
    const channel = (value) => {
      const s = value / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
  }
  const text = success.map((value) => Math.round(value * mix))
  const ratio = (luminance(success) + 0.05) / (luminance(text) + 0.05)
  assert.ok(ratio >= 4.5, `角标文字对比度 ${ratio.toFixed(2)} 低于 4.5`)
  // 反过来:白色文字只有约 2.3:1,这正是不能用它的理由
  const white = (luminance(success) + 0.05) / (luminance([255, 255, 255]) + 0.05)
  assert.ok(white < 3, `白字对比度 ${white.toFixed(2)} 不该被当成可读`)
})

test('会话:取 mainView 引用大于零的会话', async () => {
  const { tests } = await loadClient()
  const state = {
    byId: {
      a: { id: 'a', retainedBy: { mainView: 0 } },
      b: { id: 'b', retainedBy: { mainView: 2 } },
      c: { id: 'c', retainedBy: { mainView: 1 } },
    },
  }
  assert.equal(tests.mainSessionIdOf(state), 'b')
  assert.equal(tests.mainSessionIdOf({ byId: {} }), null)
  assert.equal(tests.mainSessionIdOf(undefined), null)
})

test('目标载荷:只带该类型用得到的字段,空值不进载荷', async () => {
  const { tests } = await loadClient()
  const remote = tests.targetPayloadOf({
    type: 'docker-remote',
    name: '  远端  ',
    sshHost: 'box',
    image: '  ',
    cwd: '/w',
    distro: '不该出现',
  })
  // 运行路径不在目标里:草稿里的 cwd 不进载荷
  assert.deepEqual(remote, { type: 'docker-remote', name: '远端', sshHost: 'box' })
  // 环境不再反向引用安装实例
  const local = tests.targetPayloadOf({ type: 'local', name: '', sdkId: 's1', image: 'x' })
  assert.deepEqual(local, { type: 'local' })
})

test('日志行:去掉行尾的换行与它前面的全部 \\r', async () => {
  const { tests } = await loadClient()
  // 服务端给的是带行尾换行符的原文,CRLF 要整个去掉
  assert.equal(tests.stripTrailingCr('hello\r\n'), 'hello')
  assert.equal(tests.stripTrailingCr('hello\n'), 'hello')
  assert.equal(tests.stripTrailingCr('a\r\r\n'), 'a', '结尾连续多个 \\r 全部去掉')
  assert.equal(tests.stripTrailingCr('plain'), 'plain', '没有换行符也不出错')
  assert.equal(tests.stripTrailingCr('中间\r有回车'), '中间\r有回车', '行中的 \\r 不是行尾,要保留')
  assert.equal(tests.stripTrailingCr('tail\r'), 'tail')
  assert.equal(tests.stripTrailingCr(undefined), '')
})

test('日志行:同一行重复到达只留一条,超出上限丢最早的', async () => {
  const { tests } = await loadClient()
  const a = { line: 1, byteStart: 0, text: 'a' }
  const b = { line: 2, byteStart: 2, text: 'b' }
  const c = { line: 3, byteStart: 4, text: 'c' }

  // 轮询两次拿到同一批:不能重复显示
  assert.deepEqual(tests.mergeLogLines([a, b], [a, b]), [a, b])
  assert.deepEqual(tests.mergeLogLines([a, b], [c]), [a, b, c])
  // 上限从尾部留
  assert.deepEqual(tests.mergeLogLines([a, b, c], [], 2).map((l) => l.text), ['b', 'c'])
  assert.deepEqual(tests.mergeLogLines([a], [b, c], 2).map((l) => l.text), ['b', 'c'])
})

test('向上加载阶梯:逐级翻倍,到顶停在最后一档', async () => {
  const { tests } = await loadClient()
  assert.deepEqual(tests.LOG_STEPS, [200, 400, 800, 1600, 3200])
  assert.equal(tests.nextStep(200), 400)
  assert.equal(tests.nextStep(400), 800)
  assert.equal(tests.nextStep(800), 1600)
  assert.equal(tests.nextStep(1600), 3200)
  assert.equal(tests.nextStep(3200), 3200, '到顶后不再进位')
  // 非法档位回到第一档,不能推进到 undefined
  assert.equal(tests.nextStep(0), 200)
  assert.equal(tests.nextStep(undefined), 200)
})

test('目标字段表:五种类型都有定义', async () => {
  const { tests } = await loadClient()
  for (const type of ['local', 'wsl-bare', 'wslc', 'docker-local', 'docker-remote']) {
    assert.ok(Array.isArray(tests.TARGET_FIELDS[type]), `${type} 缺字段表`)
    for (const key of tests.TARGET_FIELDS[type]) {
      assert.equal(typeof tests.TARGET_FIELD_LABELS[key], 'string', `${key} 缺标签`)
    }
  }
})

// 默认视口加载
async function loadClient() {
  return loadViewport(1200, 900)
}

async function loadViewport(width, height) {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let define = null
  const react = {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  const require = (name) =>
    name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) }
  const window = {
    innerWidth: width,
    innerHeight: height,
    __ModuleLoader__: { load: (value) => (define = value) },
  }
  const run = new Function('window', 'document', 'require', source)
  run(window, undefined, require)
  assert.ok(define !== null, '模块必须自注册')
  const module = define.factory(require)
  return { tests: module.__testing, window }
}
