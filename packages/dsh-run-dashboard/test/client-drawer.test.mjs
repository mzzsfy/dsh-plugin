// 单容器 / 模态改造后的日志与配置面板守卫:原来的"并排多窗"整套断言已随实现删除,
// 这里只留仍然成立的部分——日志正文与导出、搜索跳转、字号档、偏好容错,以及单容器结构守卫。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

// 求值 client.js 的两段 LOGIC(顶层常量段 + factory 内纯函数段),
// 末尾显式列出导出名:新增纯函数必须同步登记,漏登记即拿不到引用
const EXPORTS = [
  'LOG_FONT_STEPS', 'LOG_FONT_DEFAULT', 'LOG_LINES_LIMIT', 'EMPTY_PAIRS', 'FLOAT_MODES', 'VIEWS',
  'exportFileName', 'exportLogText', 'searchLog', 'stepHit', 'stepFontSize', 'fontSizeOf',
  'splitMatches', 'renderLog', 'normalizeFloatPref', 'floatModeOf', 'viewOf', 'resolveOpenRun', 'expandPlacement',
]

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

const L = loadLogic()

// ---- 导出 ----

test('exportFileName:不合法的字符换下划线,尾缀 .log', () => {
  assert.equal(L.exportFileName({ name: 'demo (Spring Boot)' }), 'demo_(Spring_Boot).log')
  assert.equal(L.exportFileName({ name: 'a/b:c*d?e"f<g>h|i' }), 'a_b_c_d_e_f_g_h_i.log')
  assert.equal(L.exportFileName({ name: '  .  ' }), 'run.log')
  assert.equal(L.exportFileName({ configId: 'svc-alpha' }), 'svc-alpha.log')
  assert.equal(L.exportFileName(null), 'run.log')
})

test('exportLogText:保留原始内容(不剥 ANSI),末尾补一个换行', () => {
  assert.equal(L.exportLogText('a\u001B[31mb'), 'a\u001B[31mb\n')
  assert.equal(L.exportLogText('a\n'), 'a\n')
  assert.equal(L.exportLogText(''), '')
  assert.equal(L.exportLogText(undefined), '')
})

// ---- 搜索 ----

const LINES = ['alpha ready', 'tick 1 ALPHA', 'beta tick', 'alpha and alpha again']

test('searchLog:大小写不敏感,同一行多处命中分别计数,给出行号表', () => {
  const found = L.searchLog(LINES, 'alpha')
  assert.equal(found.count, 4)
  assert.equal(found.firstLine, 0)
  assert.deepEqual(found.rows, [0, 1, 3])
  assert.deepEqual(L.searchLog(LINES, 'ALPHA').rows, [0, 1, 3], '查询大小写不影响结果')
})

test('searchLog:空查询与无命中', () => {
  assert.deepEqual(L.searchLog(LINES, ''), { count: 0, firstLine: -1, rows: [] })
  assert.deepEqual(L.searchLog(LINES, 'zzz'), { count: 0, firstLine: -1, rows: [] })
  assert.deepEqual(L.searchLog(null, 'a'), { count: 0, firstLine: -1, rows: [] })
})

test('stepHit:命中下标之间上下循环,头尾互通', () => {
  // 入参是"共几处命中"与"当前第几处"下标,不是行号
  assert.equal(L.stepHit(3, 0, 1), 1)
  assert.equal(L.stepHit(3, 1, 1), 2)
  assert.equal(L.stepHit(3, 2, 1), 0, '最后一处再往下回到第一处')
  assert.equal(L.stepHit(3, 0, -1), 2, '第一处再往上回到最后一处')
  // 越界值(命中表刚变短)先归位再走一步
  assert.equal(L.stepHit(3, 9, 1), 1, '越界向下:归到第一处再走一步')
  assert.equal(L.stepHit(3, -1, 1), 1)
  assert.equal(L.stepHit(3, -1, -1), 1, '越界向上:归到最后一处再走一步')
  assert.equal(L.stepHit(0, 0, 1), -1)
  assert.equal(L.stepHit(Number.NaN, 0, 1), -1)
})

test('splitMatches:命中处切成三段,空查询整行一段', () => {
  assert.deepEqual(L.splitMatches('tick ALPHA now', 'alpha'), [
    { hit: false, text: 'tick ' },
    { hit: true, text: 'ALPHA' },
    { hit: false, text: ' now' },
  ])
  assert.deepEqual(L.splitMatches('nothing', 'alpha'), [{ hit: false, text: 'nothing' }])
  assert.deepEqual(L.splitMatches('x', ''), [{ hit: false, text: 'x' }])
  assert.deepEqual(L.splitMatches(undefined, 'a'), [{ hit: false, text: '' }])
})

// ---- 字号 ----

test('fontSizeOf / stepFontSize:四档区间,越界夹取,坏输入落默认档', () => {
  assert.deepEqual(L.LOG_FONT_STEPS, [11, 12, 13, 14])
  assert.equal(L.fontSizeOf(0), 11)
  assert.equal(L.fontSizeOf(L.LOG_FONT_DEFAULT), 12)
  assert.equal(L.fontSizeOf(99), 14)
  assert.equal(L.fontSizeOf(Number.NaN), 12)
  assert.equal(L.stepFontSize(1, 1), 2)
  assert.equal(L.stepFontSize(1, -1), 0)
  assert.equal(L.stepFontSize(0, -1), 0, '最小档不再变小')
  assert.equal(L.stepFontSize(3, 1), 3, '最大档不再变大')
  assert.equal(L.stepFontSize(Number.NaN, 1), 2)
})

// ---- 偏好容错:形态 + 日志子视图看的实例 + 工具条偏好 ----

test('normalizeFloatPref:去重、只留一条顺序,工具条偏好原样保留', () => {
  const clean = L.normalizeFloatPref({
    order: ['a#1', 'a#1', 'b#1', ''],
    autoScroll: false,
    fontSize: 9,
    floatX: 0.5,
    floatY: 0.25,
  })
  assert.deepEqual(clean.order, ['a#1'], '展开态一次只看一条日志,只留第一项')
  assert.equal(clean.autoScroll, false)
  assert.equal(clean.fontSize, L.LOG_FONT_STEPS.length - 1, '字号越界夹到最大档')
  assert.deepEqual(clean.float, { x: 0.5, y: 0.25 })
})

test('normalizeFloatPref:null / 非对象给空集与默认值', () => {
  const empty = L.normalizeFloatPref(null)
  assert.deepEqual(empty.order, [])
  assert.equal(empty.autoScroll, true)
  assert.equal(empty.float, null)
  assert.equal(empty.fontSize, L.LOG_FONT_DEFAULT)
  assert.deepEqual(L.normalizeFloatPref('x').order, [])
})

test('floatModeOf / viewOf / resolveOpenRun:形态与视图都由数据派生,不另存布尔位', () => {
  assert.equal(L.floatModeOf(null), 'ball')
  assert.equal(L.floatModeOf({ mode: 'expanded' }), 'expanded')
  assert.equal(L.viewOf(null), 'runs')
  assert.equal(L.viewOf('a#1'), 'log')
  const runs = [
    { id: 'a#2', configId: 'a', createdAt: 200 },
    { id: 'a#1', configId: 'a', createdAt: 100 },
    { id: 'b#1', configId: 'b', createdAt: 100 },
  ]
  assert.deepEqual(L.resolveOpenRun('a#1', 'expanded', runs), { view: 'log', runId: 'a#1' })
  assert.deepEqual(L.resolveOpenRun('a#9', 'expanded', runs), { view: 'log', runId: 'a#2' }, '被重启代换时跟到同配置最新一代')
  assert.deepEqual(L.resolveOpenRun('gone#1', 'expanded', runs), { view: 'runs', runId: null })
  assert.deepEqual(L.resolveOpenRun('a#1', 'ball', runs), { view: 'runs', runId: null }, '球形态不看日志')
})

// ---- 源码守卫:单容器与模态 ----

test('client.js 同一时刻只有一个浮动体:球与卡片 XOR 渲染', () => {
  // Given 一个浮动根
  assert.match(source, /const floating = mode === FLOAT_MODES\[0\]/, '形态分流只有球与展开两支')
  // Then 两者互斥:渲染树里球与卡片各出现一次,不存在并排集合
  assert.equal(source.split("className: 'rd-float rd-float--card'").length - 1, 1, '展开卡片只渲染一处')
  assert.equal(source.split("className: 'rd-float rd-float--ball rd-float--' + tone").length - 1, 1, '球只渲染一处')
  assert.doesNotMatch(source, /rd-drawers?\b/, '旧的并排窗容器必须彻底移除')
  // 根节点只有一个:overlay 里依次是浮动体、模态、提示条
  assert.match(source, /return h\('div', \{ className: 'rd-overlay', 'data-slot': OVERLAY_SLOT, ref: rootRef \},\s*\n\s*floating,/, 'overlay 只挂一个浮动体')
})

test('client.js 日志子视图是展开态的一部分,不是新窗口', () => {
  // Given 服务列表点一行
  assert.match(source, /const openLog = \(runId\) => \{[\s\S]{0,200}setOpenId\(runId\)/, '点行只换视图')
  // Then 视图由 openId 派生,列表与日志二选一渲染
  assert.match(source, /view === 'log' && openRun !== null/, '没选中实例就回列表')
  assert.match(source, /h\(FloatHeader, \{/, '头部两种视图共用')
  // 实例切换器只换正文
  assert.match(source, /const selectLog = \(runId\) => \{[\s\S]{0,200}setOpenId\(runId\)/, '切换实例只换 id')
  assert.match(source, /'data-run-tab': entry\.id/, '切换器按实例给 data 标记')
})

test('client.js 模态外壳已移除:设置页是宿主设置页的独立分区', () => {
  // Given 设置页已在宿主设置页里(settings.section),悬浮窗只剩球与卡片
  assert.doesNotMatch(source, /function ModalShell\(/, '模态外壳必须删干净')
  assert.doesNotMatch(source, /FOCUSABLE_QUERY/, '焦点困住是模态外壳的配套,必须一起删')
  assert.doesNotMatch(source, /'aria-modal': 'true'/, '悬浮窗里不再有 aria-modal 的对话框')
  // Then 浮动体仍然是普通浮层而不是模态
  assert.match(source, /'aria-modal': 'false'/, '展开卡片是普通浮层,不是模态')
  // 分区由插槽注入,与悬浮层的 overlay 并列,各走一个 effect
  assert.match(source, /mountSettingsSection\(ctx\), 'run-dashboard settings section'/, '分区注册是独立 effect')
})


test('client.js 设置开关与模态作用域全部删除:悬浮窗不再派生任何模态', () => {
  // 配置编辑整块搬去宿主设置页后,悬浮窗里没有"开哪一层"这回事
  assert.doesNotMatch(source, /settingsOpen/, '设置开关必须删干净')
  assert.doesNotMatch(source, /const modal/, '模态渲染出口必须删干净')
  assert.doesNotMatch(source, /modalScope/, '两层模态的选择器必须删干净')
  assert.doesNotMatch(source, /panel\.open/, '配置面板的状态必须删干净')
  // 分区条目带 order 与标签,order 排在 maintain(45)与 session-manager(46)之后
  assert.match(source, /const SETTINGS_SECTION_ORDER = 47/, '分区顺序 47')
  assert.match(source, /const SETTINGS_SECTION_LABEL = '运行看板'/, '分区标签')
})


test('client.js 日志缓存不得在拼接链上 trim:行尾换行是下一帧的边界', () => {
  // renderLog 是增量拼接的基底,尾部空白被吃掉后下一帧会把行粘在一起(实测丢失换行)
  const body = source.slice(source.indexOf('function renderLog('), source.indexOf('// 展示用正文'))
  assert.doesNotMatch(body, /trimEnd\(\)/, 'renderLog 不得 trimEnd:换行属于拼接边界')
  assert.match(source, /const trimLogTail = /, '收尾留白必须有独立的一步')
  // 展示面统一走 linesOf(它内部 trimLogTail),不再直接读 logs
  assert.match(source, /const text = trimLogTail\(logs\.get\(runId\) \?\? ''\)/, '行拆分必须收掉尾部空白')
  assert.doesNotMatch(source, /text: logs\.get\(run\.id\) \?\? ''/, '渲染正文不得直读未收尾的缓存')
})

test('client.js 工具条八项齐全:停止/重启/清空/导出/搜索上下/自动滚动/字号', () => {
  for (const label of ['停止', '重启', '清空', '导出', '上一处命中', '下一处命中', '字号变小', '字号变大']) {
    assert.ok(source.includes(`label: '${label}'`), `工具条缺少 ${label}`)
  }
  // 自动滚动必须是带包前缀的开关结构:label.rd-switch > input[type=checkbox] + track > thumb
  assert.match(source, /className: 'rd-switch' \},\s*\n\s*h\('input', \{ type: 'checkbox', checked: autoScroll/)
  assert.match(source, /rd-switch__track' \}, h\('span', \{ className: 'rd-switch__thumb' \}\)\)/)
  assert.ok(/\.rd-switch input\[type=\\"checkbox\\"\]/.test(source), '开关状态选择器必须以 input[type="checkbox"] 锚定')
})

test('client.js 偏好只存形态与子视图,球位另存 localStorage', () => {
  assert.doesNotMatch(source, /openRunId/, '单窗的 openRunId 必须彻底移除')
  assert.match(source, /JSON\.stringify\(\{ mode, order: openId === null \? \[\] : \[openId\], autoScroll, fontSize \}\)/, '偏好只存形态与子视图')
  assert.match(source, /sessionStorage\.setItem\(FLOAT_PREF_KEY/, '形态偏好存 sessionStorage')
  assert.match(source, /localStorage\.setItem\(PLACEMENT_KEY/, '球位存 localStorage')
})

test('client.js 重启前必须等旧实例落终态,否则再启会被服务端判为非法', () => {
  // 实测暴露过:stop 发完立刻 POST start,服务端返回 400("旧实例还活着")
  assert.match(source, /async function waitRunSettled\(runId\)/, '要有一个"等落终态"的等待')
  assert.match(source, /if \(ALIVE_STATES\.includes\(run\.state\)\) \{\s*\n\s*await toggleRun\(run\)\s*\n\s*const confirmed = await waitRunSettled\(run\.id\)/, 'restart 先停再等终态')
  assert.match(source, /if \(!confirmed\) return/, '等不到终态就不启,不硬发一次注定失败的请求')
  // 轮询口径:用运行侧状态集合判断,不是硬编码状态名
  assert.match(source, /!ALIVE_STATES\.includes\(found\.state\)/)
})

test('client.js 新增样式同样只用宿主槽位,无裸色值与 var() fallback', () => {
  const css = source.slice(source.indexOf('const CSS = ['), source.indexOf('/* SBUILD-END */'))
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '禁止裸 hex')
  assert.doesNotMatch(css, /\brgba?\(/, '禁止裸 rgb')
  assert.doesNotMatch(css, /var\([^)]*,[^)]*\)/, 'var() 内禁止字面 fallback')
  assert.ok(css.includes('.rd-notice'), '提示条样式必须在注入的样式表里')
  // 样式以 JSON 字符串数组存放,属性选择器里的引号在源码里是转义过的
  assert.ok(/\.rd-log__body \[data-rd-current=\\"1\\"\]\{[^}]*var\(--rd-accent\)/.test(css), '当前命中必须用包内 token 高亮')
})

test('client.js 搜索与跳转、导出与清空的入口都接在同一处', () => {
  assert.match(source, /onKeyDown:[\s\S]{0,200}onHit\(event\.shiftKey \? -1 : 1\)/, 'Enter / Shift+Enter 跳转')
  assert.match(source, /const exportOne = async \(run\) => \{[\s\S]{0,220}downloadLog\(/, '导出走下载')
  assert.match(source, /const clearOne = \(run\) => \{/, '清空走单实例处理')
  assert.match(source, /EMPTY_PAIRS\.clear/, '清空空态要给提示')
  assert.match(source, /EMPTY_PAIRS\.export/, '导出空态要给提示')
})