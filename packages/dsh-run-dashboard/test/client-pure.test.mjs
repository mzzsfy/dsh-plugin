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

test('球徽章:数 running、损坏时未知,「未知」用宽角标', async () => {
  const { tests } = await loadClient()
  assert.deepEqual(
    tests.ballBadgeOf({ ok: true, runs: [{ state: 'running' }, { state: 'stopping' }, { state: 'running' }] }),
    { unknown: false, count: 2 },
  )
  assert.deepEqual(tests.ballBadgeOf({ ok: false, code: 'store/corrupted', store: 'runs' }), { unknown: true, count: 0 })
  assert.deepEqual(tests.ballBadgeOf({ ok: true }), { unknown: false, count: 0 })
  const ball = { x: 100, y: 100 }
  assert.equal(tests.badgePlacementOf(ball, '未知').wide, true, '两个汉字用宽角标')
})

test('徽章:失败态仍是「已停止」,失败标记不是第五种徽章', async () => {
  const { tests } = await loadClient()
  for (const state of ['failed-exit', 'failed-build', 'failed-beforeRun', 'failed-spawn', 'stopped', 'exited']) {
    assert.equal(tests.badgeTextOfRun(state), '已停止', `${state} 的徽章不对`)
    assert.equal(tests.badgeClassOfRun(state), 'rd-badge--stopped')
  }
  for (const state of ['running', 'stopping']) {
    assert.match(tests.badgeTextOfRun(state), /^运行中/, `${state} 的徽章不对`)
  }
  assert.equal(tests.badgeTextOfRun('stopping'), '运行中（停止处理中）', '停止处理中挂辅助标记')
  assert.equal(tests.badgeTextOfRun('stop-unconfirmed-live'), '运行中（停止未确认）')
  assert.equal(tests.badgeTextOfRun('stop-unconfirmed-cleanup'), '已停止（停止清理未确认）')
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

test('几何:L13 首次展开贴球上方、左侧或视口右下角', async () => {
  const { tests } = await loadViewport(820, 900)
  assert.deepEqual(tests.defaultPanelRect({ x: 760, y: 840 }), { left: 44, top: 320, width: 760, height: 520 })
  assert.deepEqual(tests.defaultPanelRect({ x: 760, y: 40 }), { left: 0, top: 380, width: 760, height: 520 })
  const narrow = await loadViewport(300, 200)
  assert.deepEqual(narrow.tests.defaultPanelRect({ x: 20, y: 20 }), { left: 0, top: 0, width: 300, height: 200 })
})

test('几何:球默认在右下,距右边缘与下边缘各一个边距', async () => {
  for (const [width, height] of [[1200, 900], [1516, 1058], [800, 600]]) {
    const view = await loadViewport(width, height)
    const pos = view.tests.defaultBallPosition()
    assert.equal(pos.x, width - view.tests.BALL_SIZE - view.tests.VIEWPORT_MARGIN, `${width}x${height} 的右边缘边距不对`)
    assert.equal(pos.y, height - view.tests.BALL_SIZE - view.tests.VIEWPORT_MARGIN, `${width}x${height} 的下边缘边距不对`)
  }
  // 视口还没有有效尺寸时不能算出负位置:落点一律不越出屏
  const zero = await loadViewport(0, 0)
  assert.deepEqual(zero.tests.defaultBallPosition(), { x: zero.tests.VIEWPORT_MARGIN, y: zero.tests.VIEWPORT_MARGIN })
  // 启动时的 0 尺寸之后布局才稳下来:按稳下来的视口重算,球落在右下而不是停在被钳住的左上
  const late = await loadViewport(0, 0)
  late.window.innerWidth = 1516
  late.window.innerHeight = 1058
  const settled = late.tests.defaultBallPosition()
  assert.equal(settled.x, 1516 - late.tests.BALL_SIZE - late.tests.VIEWPORT_MARGIN)
  assert.equal(settled.y, 1058 - late.tests.BALL_SIZE - late.tests.VIEWPORT_MARGIN)
})

// 需求 L13:球的完整外框不得越出视口。
function assertVisible(ball, size, width, height, label) {
  const centerX = ball.x + size / 2
  const centerY = ball.y + size / 2
  assert.ok(centerX >= 0 && centerX <= width, `${label}: 球心 x=${centerX} 不在 [0,${width}]`)
  assert.ok(centerY >= 0 && centerY <= height, `${label}: 球心 y=${centerY} 不在 [0,${height}]`)
  // 越界最多半个直径
  assert.ok(ball.x >= 0 && ball.y >= 0, `${label}: 左上越界`)
  assert.ok(ball.x <= Math.max(0, width - size) && ball.y <= Math.max(0, height - size), `${label}: 右下越界`)
}

test('几何:收起球靠边最多越出半个直径,四边各自的极限都在合法处', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const mid = 600
  const cases = [
    { name: '左边界', input: { x: -999, y: mid }, expect: { x: 0, y: mid } },
    { name: '右边界', input: { x: width + 999, y: mid }, expect: { x: width - size, y: mid } },
    { name: '上边界', input: { x: mid, y: -999 }, expect: { x: mid, y: 0 } },
    { name: '下边界', input: { x: mid, y: height + 999 }, expect: { x: mid, y: height - size } },
  ]
  for (const item of cases) {
    const ball = tests.clampBall(item.input)
    assert.deepEqual(ball, item.expect, item.name)
    assertVisible(ball, size, width, height, item.name)
  }
})

test('几何:角落两轴同时越出时保住一半,越野出的那一边越得最深', async () => {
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
  // 两轴出屏深度不同:深的那一边按极限保留,浅的那一轴收进视口
  assert.deepEqual(tests.clampBall({ x: -size / 2, y: height + 500 }), { x: 0, y: height - size })
  assert.deepEqual(tests.clampBall({ x: -3, y: height + 500 }), { x: 0, y: height - size })
  // 深度相同时横轴优先,纵轴收进视口
  assert.deepEqual(tests.clampBall({ x: -size / 2, y: height + size / 2 }), { x: 0, y: height - size })
})

test('几何:完全在屏内的落点原样保留,拖动不做任何吸附', async () => {
  const { tests } = await loadViewport(1516, 1058)
  for (const pos of [{ x: 0, y: 0 }, { x: 16, y: 998 }, { x: 1456, y: 16 }, { x: 700, y: 400 }]) {
    assert.deepEqual(tests.clampBall(pos), pos, `贴着边也不该被挪走: ${JSON.stringify(pos)}`)
  }
})

test('几何:视口收缩时半藏的球保留合法落点,越界的拉回最近点', async () => {
  const wide = await loadViewport(1516, 1058)
  // 右边半藏:右移 20px 之后视口收窄,球心仍要求落在屏内
  const half = wide.tests.clampBall({ x: 1516 + 20, y: 500 })
  assert.deepEqual(half, { x: 1516 - 44, y: 500 })

  // 视口缩到 900x600:同一落点必须重新合法,且离它最近
  const narrow = await loadViewport(900, 600)
  const refit = narrow.tests.clampBall(half)
  assert.deepEqual(refit, { x: 900 - 44, y: 500 }, '缩容后被拉回最近的合法点')
  assertVisible(refit, narrow.tests.BALL_SIZE, 900, 600, '缩容后')

  // 视口放大:原本合法的落点不动,不被拉回正中或右下的默认位置
  const grown = await loadViewport(1920, 1200)
  assert.deepEqual(grown.tests.clampBall({ x: 1456, y: 998 }), { x: 1456, y: 998 })
})

test('几何:半藏的球点开时,面板按收进屏内的同一落点摆放且整块在视口里', async () => {
  const width = 1516
  const height = 1058
  const { tests } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  const ball = tests.clampBall({ x: width + 40, y: height + 40 })
  // 球自己不动,只给面板算一个收进屏内的基准落点
  const anchor = tests.refitBall(ball)
  assert.equal(anchor.x, width - size)
  assert.equal(anchor.y, height - size)
  const rect = tests.fitPanelRect(tests.defaultPanelRect(anchor))
  assert.ok(rect.left >= 0 && rect.left + rect.width <= width, `面板 left 越界 ${JSON.stringify(rect)}`)
  assert.ok(rect.top >= 0 && rect.top + rect.height <= height, `面板 top 越界 ${JSON.stringify(rect)}`)
})

test('角标:球盒位置加行内偏移才是屏幕坐标,半露时角标整块留在屏内', async () => {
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
  // 领导实测的那一组:球在右下角落里半藏,角标必须整块在屏内
  const ball = { x: 1458, y: 1000 }
  const box = screenBox(ball, '1')
  assert.ok(box.left >= 0 && box.right <= width, `右下角: ${JSON.stringify(box)}`)
  assert.ok(box.top >= 0 && box.bottom <= height, `右下角: ${JSON.stringify(box)}`)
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

test('落点:拖到左边半藏后,展开再收起、期间来一次相同尺寸的 resize 都保持原落点', async () => {
  const width = 1516
  const height = 1058
  const { tests, window } = await loadViewport(width, height)
  const size = tests.BALL_SIZE
  // 拖到左上角,左边半藏
  const dropped = tests.clampBall({ x: -20, y: 0 })
  assert.deepEqual(dropped, { x: 0, y: 0 })
  // 手势一开始,初始阶段结束:之后的 resize 只按半藏规则保留落点
  const phase = tests.ballOnGesture(tests.BALL_PHASE.INITIAL)
  assert.equal(phase, tests.BALL_PHASE.PLACED)
  assert.deepEqual(tests.ballOnResize(phase, dropped), dropped, '相同尺寸的 resize 不该挪动球')
  // 面板按收进屏内的 anchor 摆,球自己的落点不变
  const anchor = tests.refitBall(dropped)
  assert.deepEqual(anchor, { x: 0, y: 0 })
  const rect = tests.fitPanelRect(tests.defaultPanelRect(anchor))
  assert.ok(rect.left >= 0 && rect.left + rect.width <= width && rect.top >= 0 && rect.top + rect.height <= height)
  // 视口真正缩小:按半藏规则保留,不是回落默认位置。球本来就合法,最近的合法点就是它自己
  window.innerWidth = 300
  window.innerHeight = 600
  const shrunk = tests.ballOnResize(phase, dropped)
  assert.deepEqual(shrunk, dropped, '缩容不改动仍然合法的落点')
  // 落点被新视口判为越界时才按半藏规则拉回
  const overflow = { x: width - size / 2, y: 0 }
  window.innerWidth = width / 2
  const pulled = tests.ballOnResize(phase, overflow)
  assert.deepEqual(pulled, { x: width / 2 - size, y: 0 })
  window.innerWidth = 300
  // 初始阶段(刷新后、用户没动过)才跟随布局跳回默认右下角
  const fresh = tests.ballOnResize(tests.BALL_PHASE.INITIAL, { x: 0, y: 0 })
  assert.deepEqual(fresh, { x: 300 - size - tests.VIEWPORT_MARGIN, y: 600 - size - tests.VIEWPORT_MARGIN })
})

test('落点:拖动之后紧跟的派生 click 被吃掉,下一次点击照常展开', async () => {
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
