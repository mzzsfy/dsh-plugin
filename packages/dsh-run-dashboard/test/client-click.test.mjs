// 点击归属守卫:浮球被侧滑窗压住时,"点球收起窗"只能用真实命中测试判定,
// 不能用球矩形的算数相交。这条是隔离宿主实测到的根因(退一步说,是同一类):
//   窗是 top:0/bottom:0/贴右的满高面板,球默认就停在右下角,两者必然相交;
//   旧实现只看 event.clientX/Y 是否落在球矩形里,而这张点击的 target 是 .rd-drawer 里的
//   日志体右下角 —— 于是"点日志末尾"被读成"点球",窗当场收掉。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

const EXPORTS = ['FLOAT_MARGIN', 'elementAtPoint', 'isTrueClickOn']

function loadLogic() {
  const segments = []
  let at = 0
  for (;;) {
    const begin = source.indexOf('/* LOGIC-BEGIN */', at)
    if (begin < 0) break
    const end = source.indexOf('/* LOGIC-END */', begin)
    assert.ok(end > begin, 'LOGIC-BEGIN 缺少配对的 LOGIC-END')
    segments.push(source.slice(begin, end))
    at = end
  }
  assert.ok(segments.length >= 2, 'client.js 应有顶层常量段与 factory 内纯函数段两段 LOGIC')
  return new Function(`${segments.join('\n')}\nreturn { ${EXPORTS.join(', ')} }`)()
}

// 最小元素桩:closest 只按类名判断,和被测实现的用法一一对应
const makeElement = (classes) => {
  const element = {
    className: classes,
    classes: new Set(classes.split(' ').filter(Boolean)),
    closest(selector) {
      const name = selector.replace(/^\./, '')
      return this.classes.has(name) ? this : null
    },
  }
  return element
}

// 按"把哪些元素藏起来"决定命中结果,模拟 elementFromPoint 的层叠行为
function withDocument(stub) {
  const previous = globalThis.document
  globalThis.document = stub
  return () => {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

test('elementAtPoint:没有 document / 没有命中测试 / 坐标非法时给 null,不抛错', () => {
  const L = loadLogic()
  const restore = withDocument(undefined)
  try {
    assert.equal(L.elementAtPoint(10, 10), null, '无 document 时不得抛错')
  } finally {
    restore()
  }
  const restoreEmpty = withDocument({})
  try {
    assert.equal(L.elementAtPoint(10, 10), null, '无 elementFromPoint 的宿主给 null')
  } finally {
    restoreEmpty()
  }
  const restoreFull = withDocument({ elementFromPoint: () => makeElement('rd-drawer__log') })
  try {
    assert.equal(L.elementAtPoint(Number.NaN, 10), null, '非法坐标不进命中测试')
    assert.equal(L.elementAtPoint(10, undefined), null)
  } finally {
    restoreFull()
  }
})

test('elementAtPoint:跳过指定元素做命中测试,并把它的可见性原样还原', () => {
  const L = loadLogic()
  // 真实层叠:球在下面、窗在上面。先把球藏起来再问"这个点上是哪一层"
  const ball = makeElement('rd-ball')
  ball.style = { visibility: '' }
  const drawer = makeElement('rd-drawer__log')
  const seen = []
  const restore = withDocument({
    elementFromPoint: (x, y) => {
      seen.push({ x, y, ballVisibility: ball.style.visibility })
      return ball.style.visibility === 'hidden' ? drawer : ball
    },
  })
  try {
    // 不跳过:命中就是球本身
    assert.equal(L.elementAtPoint(1410, 870), ball)
    // 跳过:球先被藏起来,命中的是它上面那一层
    assert.equal(L.elementAtPoint(1410, 870, ball), drawer)
    // 两次调用:第一次不跳过(球没被藏)、第二次跳过(整段命中测试里球是隐藏的)
    assert.deepEqual(seen.map((entry) => entry.ballVisibility), ['', 'hidden'])
    assert.equal(ball.style.visibility, '', '命中测试结束后必须把球的内联可见性还原')
    // 第三次:还原之后球又能被正常命中,说明还原真的生效而不是碰巧
    assert.equal(L.elementAtPoint(1410, 870), ball)
    assert.deepEqual(seen.map((entry) => entry.ballVisibility), ['', 'hidden', ''])
    // 原本就有内联值的元素:还原成原值而不是空串
    ball.style.visibility = 'visible'
    L.elementAtPoint(1, 1, ball)
    assert.equal(ball.style.visibility, 'visible', '还原必须回到测试前的内联值')
  } finally {
    restore()
  }
})

test('elementAtPoint:命中测试里抛错也要还原被跳过元素的可见性', () => {
  const L = loadLogic()
  const ball = makeElement('rd-ball')
  ball.style = { visibility: '' }
  const restore = withDocument({
    elementFromPoint: () => { throw new Error('宿主元素已被卸载') },
  })
  try {
    assert.throws(() => L.elementAtPoint(1, 1, ball), /卸载/, '命中测试自身的异常原样抛出')
    assert.equal(ball.style.visibility, '', '异常路径同样要还原')
  } finally {
    restore()
  }
})

test('isTrueClickOn:命中球本身或球的子节点才算点球,其它一律不算', () => {
  const L = loadLogic()
  const ball = makeElement('rd-ball')
  // 球的子节点:closest('.rd-ball') 回到球
  const mark = { closest: (selector) => (selector === '.rd-ball' ? ball : null) }
  assert.equal(L.isTrueClickOn(ball, ball), true, '命中球本身')
  assert.equal(L.isTrueClickOn(mark, ball), true, '命中球面上的字形 span 也算点球')
  // 相邻的另一颗球不算:closest 给出的不是这一颗
  const otherBall = makeElement('rd-ball')
  assert.equal(L.isTrueClickOn(otherBall, ball), false)
  // 窗内元素一律不算:即使坐标落在球矩形里,这一下点的是窗
  assert.equal(L.isTrueClickOn(makeElement('rd-drawer__log'), ball), false)
  assert.equal(L.isTrueClickOn(makeElement('rd-drawer__bar'), ball), false)
  // 宿主浮层遮罩不算
  assert.equal(L.isTrueClickOn(makeElement('_mask_abc'), ball), false)
  // 空值:没有命中结果或没有球时不得判成"点球"
  assert.equal(L.isTrueClickOn(null, ball), false)
  assert.equal(L.isTrueClickOn(ball, null), false)
  assert.equal(L.isTrueClickOn(undefined, ball), false)
})

// ---- 源码守卫:缺陷形态不得回归 ----

test('client.js 点球收窗改由命中测试判定,不再用球矩形的算数相交', () => {
  const start = source.indexOf('球在展开卡片下被压住')
  assert.ok(start > 0, '找不到"球被窗压住"的捕获监听')
  const listenerStart = source.indexOf('const listener = (event) => {', start)
  const listenerEnd = source.indexOf('root.addEventListener', listenerStart)
  assert.ok(listenerStart > 0 && listenerEnd > listenerStart, '找不到监听器体')
  const body = source.slice(listenerStart, listenerEnd)
  // 必须先用命中测试判断"这一下真的是球"
  assert.match(body, /isTrueClickOn\(elementAtPoint\(event\.clientX, event\.clientY, ballElement\), ballElement\)/, '点球判定必须走 elementAtPoint + isTrueClickOn')
  // 回归防线:老实现是手搓四个比较的矩形相交,坐标落在球里就当成点球
  assert.doesNotMatch(body, /getBoundingClientRect\(\)/, '点球判定不得再用球矩形做坐标相交')
  assert.doesNotMatch(body, /event\.clientX >= hit\.left/, '点球判定不得再用四点比较')
  // 形态切换仍然保留
  assert.match(body, /setMode\(FLOAT_MODES\[0\]\)/, '确认是点球后仍要收回球形态')
})

test('client.js 面板 scrim 的关闭判定不得在形状不全的环境里退化成一律关闭', () => {
  const start = source.indexOf("'data-scrim': '1'")
  assert.ok(start > 0, '找不到面板 scrim')
  const end = source.indexOf("className: 'rd-modal__card'", start)
  assert.ok(end > start, '找不到 scrim 与卡片的分界')
  // 注释里解释了为什么不用 composedPath,判"有没有这段代码"前先把注释剥掉
  const body = source.slice(start, end).replace(/\/\/[^\n]*/g, '')
  // 必须用命中测试确认这一点"真的是 scrim"
  assert.match(body, /elementAtPoint\(event\.clientX, event\.clientY\) !== event\.currentTarget\)\s*return/, 'scrim 必须用命中测试判定')
  // 回归防线:composedPath 缺失时会掉进"直接关面板"的分支
  assert.doesNotMatch(body, /composedPath/, '关闭判定不得依赖 composedPath 的可用性')
  // 卡片自己吞掉指针事件,点卡片内的输入框不会冒到 scrim 上
  assert.match(source, /onPointerDown: \(event\) => event\.stopPropagation\(\)/, '卡片必须吞掉指针事件')
})
