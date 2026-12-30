// client 纯逻辑 BDD: 访问地址派生(域名/IP/localhost/路径前缀)与剪贴板降级;
// 常量与 host 半区同源, 防止两侧各写一份后漂移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(join(PKG_ROOT, 'src', 'client.js'), 'utf8')
const hostSource = readFileSync(join(PKG_ROOT, 'src', 'index.js'), 'utf8')
const idleSource = readFileSync(join(PKG_ROOT, 'src', 'idle-stop.mjs'), 'utf8')

function loadLogic(navigator) {
  const start = clientSource.indexOf('/* LOGIC-BEGIN */')
  const end = clientSource.indexOf('/* LOGIC-END */')
  assert.ok(start >= 0 && end > start, '缺少 LOGIC 标记')
  const code = clientSource.slice(start, end)
  return new Function('navigator', code + '\nreturn { accessUrlOf, accessLocalOnly, copyText, createRefreshGate, isPageVisible, entryLabelOf, isEntryLabelConflict, isEntryConflict, isValidFullDomain, isValidFullDomainAddress, fullDomainUrlOf, tunnelNameValid, defaultEntryFor, entryHintOf, dialogInitialOf, relativeTime, statusOf, statusTextOf, statusToneOf, statsTextOf, tunnelRowVM, portView, suggestName, tunnelBodyOf, targetTextOf, liveTunnels, openAgeText, statusBarSummary, statusBarRowVM, filterRequestLogs, requestLogToneOf, requestLogStatusText, requestLogMsText, requestLogTimeText, requestLogIsError, requestLogBytesText, requestLogHeaderRows, requestLogDetailRows, requestLogEmptyText, requestLogFileOf, REQUEST_LOG_FILE_HINT, idleStopMinutesOf, idlePolicyText, rowToggleLabel, rowTogglePatch, stopAllNotice, statusBarDefaultPosition, statusBarMountOf, statusBarPriorityOf, clampFloatPlacement, floatAnchorOf, resolveFloatPlacement, readFloatStored, writeFloatStored, FLOAT_POSITION_KEY, FLOAT_MARGIN, FLOAT_ANCHOR_BOTTOM_LEFT, FLOAT_ANCHOR_BOTTOM, STATUSBAR_PRIORITY, DEFAULT_STATUSBAR_POSITION, PATH_PREFIX, NAME_RE, NAME_HAS_LETTER_RE, DOMAIN_LABEL_RE, FULL_DOMAIN_MAX, DOMAIN_LABEL_MAX, ENTRY_PATH, ENTRY_SUBDOMAIN, PORT_MIN, PORT_MAX, STALE_OPEN_MS, IDLE_STOP_MIN, IDLE_STOP_MAX, DEFAULT_IDLE_STOP_MINUTES }')(navigator)
}

function constantOf(source, name) {
  const match = source.match(new RegExp('const ' + name + ' = ([^\\n]+)'))
  assert.ok(match, '缺少常量 ' + name)
  return match[1].trim().replace(/;$/, '')
}

test('常量同源: 路径前缀/名字规则/入口枚举/端口范围 host 与 client 完全一致', () => {
  const pairs = [['PATH_PREFIX', 'PATH_PREFIX'], ['NAME_RE', 'TUNNEL_NAME_RE'], ['NAME_HAS_LETTER_RE', 'NAME_HAS_LETTER_RE'],
    ['DOMAIN_LABEL_RE', 'DOMAIN_LABEL_RE'], ['FULL_DOMAIN_MAX', 'FULL_DOMAIN_MAX'], ['DOMAIN_LABEL_MAX', 'DOMAIN_LABEL_MAX'],
    ['ENTRY_PATH', 'ENTRY_PATH'], ['ENTRY_SUBDOMAIN', 'ENTRY_SUBDOMAIN'], ['PORT_MIN', 'PORT_MIN'], ['PORT_MAX', 'PORT_MAX']]
  for (const [clientName, hostName] of pairs) {
    assert.equal(constantOf(clientSource, clientName), constantOf(hostSource, hostName), clientName + ' 两侧不一致')
  }
})

test('常量同源: 空闲停用阈值与默认值 host 与 client 完全一致', () => {
  for (const name of ['IDLE_STOP_MIN', 'IDLE_STOP_MAX', 'DEFAULT_IDLE_STOP_MINUTES']) {
    assert.equal(constantOf(clientSource, name), constantOf(idleSource, name), name + ' 两侧不一致')
  }
})

test('空闲停用偏好: 非法或缺失回退默认, 0 表示关闭', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.DEFAULT_IDLE_STOP_MINUTES, 10)
  for (const ui of [undefined, null, {}, { idleStopMinutes: null }, { idleStopMinutes: '' }, { idleStopMinutes: false }, { idleStopMinutes: 'abc' }, { idleStopMinutes: -1 }, { idleStopMinutes: 1.5 }, { idleStopMinutes: logic.IDLE_STOP_MAX + 1 }]) {
    assert.equal(logic.idleStopMinutesOf(ui), logic.DEFAULT_IDLE_STOP_MINUTES, JSON.stringify(ui))
  }
  assert.equal(logic.idleStopMinutesOf({ idleStopMinutes: 0 }), 0)
  assert.equal(logic.idleStopMinutesOf({ idleStopMinutes: 30 }), 30)
})

test('空闲停用策略文案: 0 显示关闭, 其余按分钟', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.idlePolicyText({ idleStopMinutes: 0 }), '空闲停用已关闭')
  assert.equal(logic.idlePolicyText({ idleStopMinutes: 10 }), '空闲 10 分钟自动停用')
  assert.equal(logic.idlePolicyText(undefined), '空闲 10 分钟自动停用')
})

test('状态条停靠位: 偏好缺省或非法回退底栏, float 原样保留', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.DEFAULT_STATUSBAR_POSITION, 'bottom')
  for (const ui of [undefined, null, {}, { statusBarPosition: 'top' }, { statusBarPosition: 1 }]) {
    assert.equal(logic.statusBarDefaultPosition(ui), 'bottom', JSON.stringify(ui))
  }
  assert.equal(logic.statusBarDefaultPosition({ statusBarPosition: 'float' }), 'float')
})

test('状态条让位: 请求悬浮立即让位, 请求回底栏只在底栏空着时接纳', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.statusBarMountOf('bottom', 'float', () => true), 'float')
  assert.equal(logic.statusBarMountOf('bottom', 'float', () => false), 'float')
  assert.equal(logic.statusBarMountOf('float', 'bottom', () => false), 'float', '底栏仍被占用时必须继续悬浮')
  assert.equal(logic.statusBarMountOf('float', 'bottom', () => true), 'bottom')
  assert.equal(logic.statusBarMountOf('bottom', 'bottom', () => false), 'bottom', '自己占着的底栏不算被别人占用')
})

test('状态条优先级: 底栏与悬浮位错开 non-single 槽的默认 0, 避免与其它插件同竞争力', () => {
  const logic = loadLogic(undefined)
  assert.ok(logic.STATUSBAR_PRIORITY > 0, '默认 0 会让宿主报 single slot 已注册')
  assert.notEqual(logic.statusBarPriorityOf('float'), logic.statusBarPriorityOf('bottom'))
})

test('悬浮位夹取: 越界坐标收回视口内, 视口比元素还小时贴边', () => {
  const logic = loadLogic(undefined)
  const viewport = { width: 1000, height: 700 }
  assert.deepEqual(logic.clampFloatPlacement({ x: -50, y: 2000, width: 200, height: 30, viewport, margin: 8 }), { x: 8, y: 700 - 30 - 8 })
  assert.deepEqual(logic.clampFloatPlacement({ x: 5000, y: -5, width: 200, height: 30, viewport, margin: 8 }), { x: 1000 - 200 - 8, y: 8 })
  assert.deepEqual(logic.clampFloatPlacement({ x: 100, y: 100, width: 2000, height: 2000, viewport, margin: 8 }), { x: 8, y: 8 })
})

test('悬浮位锚点: 宽屏贴左下角, 窄屏贴底居中; 未存坐标用锚点, 存过坐标只做夹取', () => {
  const logic = loadLogic(undefined)
  const wide = { width: 1280, height: 800 }
  const narrow = { width: 600, height: 800 }
  assert.equal(logic.floatAnchorOf(wide), logic.FLOAT_ANCHOR_BOTTOM_LEFT)
  assert.equal(logic.floatAnchorOf(narrow), logic.FLOAT_ANCHOR_BOTTOM)
  assert.deepEqual(logic.resolveFloatPlacement({ stored: null, viewport: wide, width: 200, height: 30 }),
    { x: logic.FLOAT_MARGIN, y: 800 - 30 - logic.FLOAT_MARGIN })
  assert.deepEqual(logic.resolveFloatPlacement({ stored: null, viewport: narrow, width: 200, height: 30 }),
    { x: 200, y: 800 - 30 - logic.FLOAT_MARGIN })
  assert.deepEqual(logic.resolveFloatPlacement({ stored: { x: 400, y: 100 }, viewport: wide, width: 200, height: 30 }), { x: 400, y: 100 })
  assert.deepEqual(logic.resolveFloatPlacement({ stored: { x: 99999, y: 'x' }, viewport: wide, width: 200, height: 30 }),
    { x: 1280 - 200 - logic.FLOAT_MARGIN, y: 800 - 30 - logic.FLOAT_MARGIN })
  assert.equal(logic.resolveFloatPlacement({ stored: null, viewport: wide, width: 0, height: 0 }), null)
})

test('悬浮位存储读写: JSON 坏值与非对象视为未存过, 写失败不抛', () => {
  const logic = loadLogic(undefined)
  const store = new Map()
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value) } }
  assert.equal(logic.readFloatStored(storage), null)
  assert.equal(logic.writeFloatStored(storage, { x: 10, y: 20 }), true)
  assert.deepEqual(logic.readFloatStored(storage), { x: 10, y: 20 })
  store.set(logic.FLOAT_POSITION_KEY, '{bad json')
  assert.equal(logic.readFloatStored(storage), null)
  store.set(logic.FLOAT_POSITION_KEY, '"str"')
  assert.equal(logic.readFloatStored(storage), null)
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.equal(logic.readFloatStored(broken), null)
  assert.equal(logic.writeFloatStored(broken, { x: 1, y: 2 }), false)
})

test('路径模式地址: 同源 + /p/<名>/, 不受入口路径前缀影响', () => {
  const logic = loadLogic(undefined)
  assert.equal(
    logic.accessUrlOf({ name: 'app', entry: 'path' }, { origin: 'http://10.0.0.5:3080', hostname: '10.0.0.5', port: '3080', protocol: 'http:' }),
    'http://10.0.0.5:3080/p/app/',
  )
})

test('子域名地址: 域名入口按 <名>.<域名>[:端口] 派生', () => {
  const logic = loadLogic(undefined)
  assert.equal(
    logic.accessUrlOf({ name: 'app', entry: 'subdomain' }, { protocol: 'https:', hostname: 'dsh.example.com', port: '', origin: 'https://dsh.example.com' }),
    'https://app.dsh.example.com/',
  )
  assert.equal(
    logic.accessUrlOf({ name: 'app', entry: 'subdomain' }, { protocol: 'http:', hostname: 'dsh.example.com', port: '3080', origin: 'http://dsh.example.com:3080' }),
    'http://app.dsh.example.com:3080/',
  )
})

test('子域名地址: IP/localhost 入口退回 <名>.localhost 并标注仅本机', () => {
  const logic = loadLogic(undefined)
  for (const hostname of ['10.0.0.5', '127.0.0.1', 'localhost', '[::1]']) {
    const location = { protocol: 'http:', hostname, port: '3080', origin: 'http://' + hostname + ':3080' }
    assert.equal(logic.accessUrlOf({ name: 'app', entry: 'subdomain' }, location), 'http://app.localhost:3080/', hostname)
    assert.equal(logic.accessLocalOnly({ entry: 'subdomain' }, location), true, hostname)
  }
  const domain = { protocol: 'http:', hostname: 'dsh.example.com', port: '3080', origin: 'http://dsh.example.com:3080' }
  assert.equal(logic.accessLocalOnly({ entry: 'subdomain' }, domain), false)
  assert.equal(logic.accessLocalOnly({ entry: 'path' }, domain), false)
})

test('完整域名地址: 快捷打开按用户填写值, 不补端口; 带协议时原样使用', () => {
  const logic = loadLogic(undefined)
  const local = { protocol: 'http:', hostname: '127.0.0.1', port: '3080', origin: 'http://127.0.0.1:3080' }
  assert.equal(
    logic.accessUrlOf({ name: 'app.example.com', entry: 'subdomain', fullDomain: true }, local),
    'http://app.example.com',
  )
  const page = { protocol: 'https:', hostname: 'dsh.example.com', port: '', origin: 'https://dsh.example.com' }
  assert.equal(
    logic.accessUrlOf({ name: 'app.example.com', entry: 'subdomain', fullDomain: true }, page),
    'http://app.example.com',
  )
  assert.equal(
    logic.accessUrlOf({ name: 'app.example.com', entry: 'subdomain', fullDomain: true, address: 'https://app.example.com:8443/console?x=1' }, local),
    'https://app.example.com:8443/console?x=1',
  )
  assert.equal(logic.accessLocalOnly({ entry: 'subdomain', fullDomain: true }, local), false)
})

test('完整域名校验: 至少两段、每段与总长受限、仅小写域名标签', () => {
  const logic = loadLogic(undefined)
  for (const name of ['app.example.com', 'a.b', 'my-app.example.com', 'a'.repeat(63) + '.example.com']) {
    assert.equal(logic.isValidFullDomain(name), true, name)
  }
  for (const name of ['app', 'localhost', 'App.example.com', '-app.example.com', 'app-.example.com', 'app..example.com', 'app.example.com.', 'a'.repeat(64) + '.example.com', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}`, '127.0.0.1', '192.168.1.5', '10.0.0.1', '123.456']) {
    assert.equal(logic.isValidFullDomain(name), false, name)
  }
  assert.equal(logic.tunnelNameValid('app', false), true)
  assert.equal(logic.tunnelNameValid('app.example.com', false), false)
  assert.equal(logic.tunnelNameValid('app.example.com', true), true)
  assert.equal(logic.tunnelNameValid('app', true), false)
})

test('完整地址校验与快捷地址: 允许 http(s)://、端口、路径, 拒绝 IP 与非 http 协议', () => {
  const logic = loadLogic(undefined)
  for (const value of ['https://app.example.com', 'https://app.example.com/', 'http://app.example.com:8443/console?x=1', 'app.example.com/path', 'App.Example.com']) {
    assert.equal(logic.isValidFullDomainAddress(value), true, value)
  }
  for (const value of ['app', '127.0.0.1', 'https://127.0.0.1', 'ftp://app.example.com', 'https://app.example.com:99999', 'app.example.com:abc', 'https://']) {
    assert.equal(logic.isValidFullDomainAddress(value), false, value)
  }
  assert.equal(logic.fullDomainUrlOf('app.example.com'), 'http://app.example.com')
  assert.equal(logic.fullDomainUrlOf('https://app.example.com'), 'https://app.example.com')
  assert.equal(logic.fullDomainUrlOf('https://app.example.com:8443/x'), 'https://app.example.com:8443/x')
})

test('完整域名入口冲突: 只有隧道名等于当前 Host 才算冲突', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.isEntryConflict('app.example.com', 'app.example.com', true), true)
  assert.equal(logic.isEntryConflict('app.example.com', 'App.Example.com', true), true)
  assert.equal(logic.isEntryConflict('app.example.com', 'entry.example.com', true), false)
  assert.equal(logic.isEntryConflict('https://app.example.com/path', 'app.example.com', true), true)
  assert.equal(logic.isEntryConflict('https://app.example.com', 'entry.example.com', true), false)
  assert.equal(logic.isEntryConflict('app.example.com', 'app.example.com', false), false, '标签模式按首标签比较')
  assert.equal(logic.isEntryConflict('app', 'app.example.com', false), true)
})

test('编辑回填: 完整域名行回填用户原始地址, 其它行回填隧道名', () => {
  const logic = loadLogic(undefined)
  const location = { hostname: 'dsh.example.com', port: '', protocol: 'https:', origin: 'https://dsh.example.com' }
  const full = logic.dialogInitialOf({ name: 'app.example.com', entry: 'subdomain', fullDomain: true, address: 'https://app.example.com/x' }, undefined, location)
  assert.equal(full.name, 'https://app.example.com/x')
  assert.equal(full.targetPort, undefined)
  const label = logic.dialogInitialOf({ name: 'app', entry: 'subdomain' }, undefined, location)
  assert.equal(label.name, 'app')
  const created = logic.dialogInitialOf(undefined, { port: 8090 }, location)
  assert.equal(created.name, '')
  assert.equal(created.targetPort, 8090)
  assert.equal(created.fullDomain, false)
})

/* 入口域首标签冲突(P2-44): 子域名隧道名等于入口域首标签会把整个 GUI 劫持到隧道目标。
   服务端以宿主信任面为准;client 侧用 location.hostname 先拦一次,提交按钮同步禁用。 */
test('入口域首标签: 取 hostname 首段, 无点主机名不产生标签', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.entryLabelOf('dsh.example.com'), 'dsh')
  assert.equal(logic.entryLabelOf('gui.a.example.com'), 'gui', '多级域名同样取首标签(与 host 侧 firstLabelOf 同构)')
  assert.equal(logic.entryLabelOf('DSH.Example.com'), 'dsh', '大小写归一')
  assert.equal(logic.entryLabelOf('localhost'), '', '裸 localhost 没有子域名入口')
  assert.equal(logic.entryLabelOf(undefined), '')
  assert.equal(logic.entryLabelOf('127.0.0.1'), '127', '与 host 同构: 纯数字名已被字母规则排除')
})

test('入口域首标签冲突判定: 只有同名才算冲突', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.isEntryLabelConflict('dsh', 'dsh.example.com'), true)
  assert.equal(logic.isEntryLabelConflict('app', 'dsh.example.com'), false)
  assert.equal(logic.isEntryLabelConflict('app2', 'app.example.com'), false, '前缀相同不算')
  assert.equal(logic.isEntryLabelConflict('dsh', 'localhost'), false)
  assert.equal(logic.isEntryLabelConflict('', 'dsh.example.com'), false)
})

test('弹窗入口默认值: 本机访问优先子域名, 远程 IP 选路径', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.defaultEntryFor({ hostname: '127.0.0.1', port: '3080', protocol: 'http:', origin: 'http://127.0.0.1:3080' }), logic.ENTRY_SUBDOMAIN)
  assert.equal(logic.defaultEntryFor({ hostname: 'localhost', port: '3080', protocol: 'http:', origin: 'http://localhost:3080' }), logic.ENTRY_SUBDOMAIN)
  assert.equal(logic.defaultEntryFor({ hostname: '10.0.0.5', port: '3080', protocol: 'http:', origin: 'http://10.0.0.5:3080' }), logic.ENTRY_PATH)
  assert.equal(logic.defaultEntryFor({ hostname: 'dsh.example.com', port: '', protocol: 'https:', origin: 'https://dsh.example.com' }), logic.ENTRY_SUBDOMAIN)
  assert.match(logic.entryHintOf(logic.ENTRY_SUBDOMAIN, { hostname: '127.0.0.1' }), /仅本机/)
  assert.match(logic.entryHintOf(logic.ENTRY_PATH, { hostname: '10.0.0.5' }), /手机/)
})

test('弹窗名称建议: 进程名转 slug 并用端口做后缀, 无字母进程回退 app', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.suggestName(8090, 'collectord.exe'), 'collectord-8090')
  assert.equal(logic.suggestName(3000, 'My App'), 'my-app-3000')
  assert.equal(logic.suggestName(5173, '12345'), 'app-5173')
  const long = logic.suggestName(65535, 'a'.repeat(80))
  assert.ok(long.length <= 32)
  assert.match(long, new RegExp('^[a-z0-9-]+-' + 65535 + '$'))
})

test('提交体: 创建与编辑都带名称(编辑可改名)与目标主机', () => {
  const logic = loadLogic(undefined)
  const draft = { name: 'app', targetHost: '', targetPort: '8090', entry: 'path' }
  assert.deepEqual(logic.tunnelBodyOf('create', draft, 'app'), { targetHost: '', targetPort: 8090, entry: 'path', name: 'app' })
  assert.deepEqual(logic.tunnelBodyOf('create', draft, ''), { targetHost: '', targetPort: 8090, entry: 'path' })
  assert.deepEqual(logic.tunnelBodyOf('edit', draft, 'app'), { targetHost: '', targetPort: 8090, entry: 'path', name: 'app' })
  const remote = { name: 'app', targetHost: '  192.168.1.20  ', targetPort: '8080', entry: 'path' }
  assert.equal(logic.tunnelBodyOf('create', remote, 'app').targetHost, '192.168.1.20', '主机两侧空白要清掉')
  const full = { name: 'app.example.com', targetHost: '', targetPort: '8090', entry: 'subdomain', fullDomain: true }
  assert.deepEqual(logic.tunnelBodyOf('create', full, 'app.example.com'), {
    targetHost: '',
    targetPort: 8090,
    entry: 'subdomain',
    name: 'app.example.com',
    fullDomain: true,
  })
  assert.equal(logic.tunnelBodyOf('edit', { ...full, fullDomain: false }, 'app.example.com').fullDomain, false, '关闭开关也要回传')
  assert.equal('fullDomain' in logic.tunnelBodyOf('create', { ...draft, fullDomain: true }, 'app'), false, '路径入口不携带完整域名开关')
})

test('行内目标: 本机只显示端口, 远端带主机前缀', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.targetTextOf({ targetHost: '', targetPort: 8090 }), '8090')
  assert.equal(logic.targetTextOf({ targetPort: 8090 }), '8090', '旧行没有主机字段按本机处理')
  assert.equal(logic.targetTextOf({ targetHost: '192.168.1.20', targetPort: 8080 }), '192.168.1.20:8080')
  assert.equal(logic.targetTextOf({ targetHost: '::1', targetPort: 80 }), '::1:80')
})

test('日志详情: 目标一栏区分本机与远端', () => {
  const logic = loadLogic(undefined)
  const local = logic.requestLogDetailRows({ targetHost: '', targetPort: 8090 })
  assert.deepEqual(local[0], { label: '目标', value: '8090 (本机)' })
  const remote = logic.requestLogDetailRows({ targetHost: '10.0.0.5', targetPort: 22 })
  assert.deepEqual(remote[0], { label: '目标', value: '10.0.0.5:22' })
})

test('状态模型: 停用优先于路由错误, 路由错误优先于健康探测', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.statusOf({ enabled: false, error: 'x', health: { state: 'online' } }), 'disabled')
  assert.equal(logic.statusOf({ enabled: true, error: 'x', health: { state: 'online' } }), 'route_error')
  assert.equal(logic.statusOf({ enabled: true, health: { state: 'online' } }), 'online')
  assert.equal(logic.statusOf({ enabled: true, health: { state: 'offline' } }), 'offline')
  assert.equal(logic.statusOf({ enabled: true }), 'unknown')
  assert.equal(logic.statusTextOf('online'), '在监听')
  assert.equal(logic.statusToneOf('route_error'), 'danger')
})

test('运行期统计: 零访问与有访问显示不同文案, 最近访问用相对时间', () => {
  const logic = loadLogic(undefined)
  const now = Date.parse('2026-11-15T10:10:00.000Z')
  assert.equal(logic.statsTextOf(undefined, now), '本次运行暂无访问')
  assert.equal(logic.statsTextOf({ requests: 0, lastAccessAt: null }, now), '本次运行暂无访问')
  assert.match(logic.statsTextOf({ requests: 12, lastAccessAt: '2026-11-15T10:09:30.000Z' }, now), /12 次 · 30 秒前/)
})

test('端口视图: 默认过滤非候选, 搜索进程与端口, 容器转发器排后, 超量折叠', () => {
  const logic = loadLogic(undefined)
  const items = [
    { port: 3000, process: 'node.exe', dev: true, bind: '127.0.0.1' },
    { port: 8090, process: 'collectord.exe', dev: true, bind: '0.0.0.0' },
    { port: 8080, process: 'wslrelay.exe', dev: true, bind: '0.0.0.0' },
    { port: 445, process: 'System', dev: false, bind: '0.0.0.0' },
  ]
  const normal = logic.portView(items, { limit: 2 })
  assert.deepEqual(normal.visible.map((item) => item.port), [3000, 8090])
  assert.equal(normal.rest.length, 1)
  assert.equal(normal.total, 3)
  assert.deepEqual(logic.portView(items, { query: 'collect' }).visible.map((item) => item.port), [8090])
  assert.deepEqual(logic.portView(items, { query: '3000' }).visible.map((item) => item.port), [3000])
  assert.deepEqual(logic.portView(items, { showAll: true }).visible.map((item) => item.port), [3000, 8090, 445, 8080])
})

test('行视图模型: 地址/状态/统计一次派生, 供列表与菜单共用', () => {
  const logic = loadLogic(undefined)
  const location = { protocol: 'http:', hostname: '127.0.0.1', port: '3080', origin: 'http://127.0.0.1:3080' }
  const vm = logic.tunnelRowVM({ name: 'app', entry: 'path', targetPort: 3000, status: 'online', stats: { requests: 2, lastAccessAt: null } }, location, Date.now())
  assert.equal(vm.url, 'http://127.0.0.1:3080/p/app/')
  assert.equal(vm.status, 'online')
  assert.equal(vm.statusText, '在监听')
  assert.equal(vm.statsText, '本次运行 2 次')
  assert.equal(vm.localOnly, false)
})

function fakeDocument(execResult) {
  const appended = []
  return {
    appended,
    createElement: () => ({ style: {}, setAttribute() {}, select() {}, value: '' }),
    body: { appendChild: (node) => appended.push(node), removeChild: () => {} },
    execCommand: () => execResult,
  }
}

test('剪贴板: 非安全上下文无 navigator.clipboard 时降级 execCommand', async () => {
  const logic = loadLogic({})
  const document = fakeDocument(true)
  assert.equal(await logic.copyText('http://app.localhost/', document), true)
  assert.equal(document.appended.length, 1, '必须真正走选区复制路径')
})

test('剪贴板: writeText 失败时同样降级, 全失败返回 false', async () => {
  const document = fakeDocument(true)
  const logic = loadLogic({ clipboard: { writeText: async () => { throw new Error('denied') } } })
  assert.equal(await logic.copyText('x', document), true)
  const failing = fakeDocument(false)
  assert.equal(await logic.copyText('x', failing), false)
})

test('刷新闸门: 可见时立即执行, 隐藏时只记脏并在恢复后补一次', () => {
  const logic = loadLogic(undefined)
  let visible = true
  let runs = 0
  const gate = logic.createRefreshGate(() => visible, () => { runs += 1 })

  gate.request()
  assert.equal(runs, 1, '可见时直接执行')
  assert.equal(gate.pending, false)

  visible = false
  gate.request()
  gate.request()
  assert.equal(runs, 1, '隐藏期间不得执行')
  assert.equal(gate.pending, true)

  gate.flush()
  assert.equal(runs, 1, '仍隐藏时 flush 不动')

  visible = true
  assert.equal(gate.flush(), true)
  assert.equal(runs, 2, '恢复可见补一次')
  assert.equal(gate.pending, false)
  assert.equal(gate.flush(), false, '无脏标记时 flush 幂等')
  assert.equal(runs, 2)
})

// 底部状态条: 停用隧道不算开放; 摘要取最久的一条, 超过阈值标提醒。
test('状态条: 只统计已启用且运行期激活的隧道', () => {
  const logic = loadLogic(undefined)
  const rows = [
    { name: 'app', enabled: true },
    { name: 'off', enabled: false },
    { name: 'legacy' },
    { name: 'api', enabled: true, status: 'route_error', active: false },
  ]
  assert.deepEqual(logic.liveTunnels(rows).map((row) => row.name), ['app', 'legacy'])
  assert.deepEqual(logic.liveTunnels(undefined), [])
})

test('状态条: 开放时长文案按 秒/分钟/小时/天 收敛, 非法时间返回空', () => {
  const logic = loadLogic(undefined)
  const now = Date.parse('2026-11-17T12:00:00.000Z')
  const ago = (ms) => new Date(now - ms).toISOString()
  assert.equal(logic.openAgeText(now, ago(30 * 1000)), '不到 1 分钟')
  assert.equal(logic.openAgeText(now, ago(12 * 60 * 1000)), '12 分钟')
  assert.equal(logic.openAgeText(now, ago(3 * 60 * 60 * 1000)), '3 小时')
  assert.equal(logic.openAgeText(now, ago(25 * 60 * 60 * 1000)), '1 天')
  assert.equal(logic.openAgeText(now, ''), '')
  assert.equal(logic.openAgeText(now, 'not-a-date'), '')
})

test('状态条: 单条给名称与时长, 多条只报数量; 超过 24 小时标记 stale', () => {
  const logic = loadLogic(undefined)
  const now = Date.parse('2026-11-17T12:00:00.000Z')
  const at = (ms) => new Date(now - ms).toISOString()
  const single = logic.statusBarSummary([{ name: 'app', enabled: true, createdAt: at(12 * 60 * 1000) }], now)
  assert.equal(single.count, 1)
  assert.equal(single.headline, '隧道开放中')
  assert.equal(single.detail, 'app · 已开放 12 分钟')
  assert.equal(single.stale, false)
  const fresh = logic.statusBarSummary([{ name: 'app', enabled: true, createdAt: at(30 * 1000) }], now)
  assert.equal(fresh.detail, 'app · 已开放不到 1 分钟', '短时长不出现「已开放 不到」的空格断句')
  const many = [
    { name: 'app', enabled: true, createdAt: at(12 * 60 * 1000) },
    { name: 'api', enabled: true, createdAt: at(25 * 60 * 60 * 1000) },
  ]
  const summary = logic.statusBarSummary(many, now)
  assert.equal(summary.count, 2)
  assert.equal(summary.headline, '隧道 2 条运行中')
  assert.equal(summary.detail, '有隧道开放超过 24 小时', '多条只报数量, 但超时仍需提醒')
  assert.equal(summary.stale, true)
  assert.equal(logic.statusBarSummary([{ name: 'off', enabled: false }], now), null)
  assert.equal(logic.statusBarSummary([], now), null)
})

test('状态条: 行视图给出地址与超时标记', () => {
  const logic = loadLogic(undefined)
  const now = Date.parse('2026-11-17T12:00:00.000Z')
  const location = { protocol: 'http:', hostname: '127.0.0.1', port: '3080', origin: 'http://127.0.0.1:3080' }
  const fresh = logic.statusBarRowVM({ name: 'app', entry: 'path', createdAt: new Date(now - 60 * 1000).toISOString() }, now, location)
  assert.equal(fresh.url, 'http://127.0.0.1:3080/p/app/')
  assert.equal(fresh.openText, '已开放 1 分钟')
  assert.equal(fresh.stale, false)
  const justNow = logic.statusBarRowVM({ name: 'app', entry: 'path', createdAt: new Date(now - 30 * 1000).toISOString() }, now, location)
  assert.equal(justNow.openText, '已开放不到 1 分钟')
  const stale = logic.statusBarRowVM({ name: 'api', entry: 'path', createdAt: new Date(now - 25 * 60 * 60 * 1000).toISOString() }, now, location)
  assert.equal(stale.stale, true)
  assert.equal(stale.openText, '已开放 1 天')
})

test('页面可见性判定: 仅 hidden 视为不可见', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.isPageVisible({ visibilityState: 'visible' }), true)
  assert.equal(logic.isPageVisible({ visibilityState: 'hidden' }), false)
  assert.equal(logic.isPageVisible(undefined), true, '无 document 环境按可见处理')
})

test('请求日志: 过滤按隧道/方法/路径/状态/错误匹配, 空查询原样返回', () => {
  const logic = loadLogic(undefined)
  const items = [
    { tunnel: 'app', method: 'GET', path: '/p/app/a?x=1', status: 200 },
    { tunnel: 'web', method: 'POST', path: '/p/web/b', status: 502, error: 'ECONNREFUSED' },
    { tunnel: 'jup', method: 'GET', kind: 'ws', path: '/api/kernels/abc/channels', status: 101 },
    { tunnel: 'abort', method: 'GET', kind: 'http', path: '/p/abort/x', status: 0 },
  ]
  assert.equal(logic.filterRequestLogs(items, ''), items)
  assert.deepEqual(logic.filterRequestLogs(items, 'APP').map((item) => item.tunnel), ['app'])
  assert.deepEqual(logic.filterRequestLogs(items, 'post').map((item) => item.tunnel), ['web'])
  assert.deepEqual(logic.filterRequestLogs(items, 'kernels').map((item) => item.tunnel), ['jup'])
  assert.deepEqual(logic.filterRequestLogs(items, '502').map((item) => item.tunnel), ['web'])
  assert.deepEqual(logic.filterRequestLogs(items, 'econnrefused').map((item) => item.tunnel), ['web'])
  assert.deepEqual(logic.filterRequestLogs(items, 'WS').map((item) => item.tunnel), ['jup'])
  assert.deepEqual(logic.filterRequestLogs(items, '中断').map((item) => item.tunnel), ['abort'])
  assert.deepEqual(logic.filterRequestLogs(items, 'missing'), [])
  assert.deepEqual(logic.filterRequestLogs(undefined, 'app'), [])
})

test('请求日志: 状态色只有 ok/warn/danger 三档, 0 视为中断', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogToneOf(101), 'ok')
  assert.equal(logic.requestLogToneOf(200), 'ok')
  assert.equal(logic.requestLogToneOf(302), 'ok')
  assert.equal(logic.requestLogToneOf(404), 'warn')
  assert.equal(logic.requestLogToneOf(500), 'danger')
  assert.equal(logic.requestLogToneOf(504), 'danger')
  assert.equal(logic.requestLogToneOf(0), 'danger')
  assert.equal(logic.requestLogStatusText(0), '中断')
  assert.equal(logic.requestLogStatusText(101), '101')
})

test('请求日志: 耗时按毫秒/秒收敛, 非法值给占位', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogMsText(0), '0ms')
  assert.equal(logic.requestLogMsText(12), '12ms')
  assert.equal(logic.requestLogMsText(999), '999ms')
  assert.equal(logic.requestLogMsText(1000), '1.0s')
  assert.equal(logic.requestLogMsText(1543), '1.5s')
  assert.equal(logic.requestLogMsText(-1), '—')
  assert.equal(logic.requestLogMsText('abc'), '—')
})

test('请求日志: 时间文本对非法输入给占位', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogTimeText(''), '—')
  assert.equal(logic.requestLogTimeText(undefined), '—')
  assert.equal(logic.requestLogTimeText('not-a-date'), '—')
  assert.notEqual(logic.requestLogTimeText('2026-11-23T10:00:00.000Z'), '—')
})

// 仅错误档与 host 的 errors 过滤同构: 4xx/5xx 与客户端中断(0), 可与搜索组合
test('请求日志: 仅错误判定覆盖 4xx/5xx 与中断, 非整数状态不算错误', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogIsError({ status: 200 }), false)
  assert.equal(logic.requestLogIsError({ status: 302 }), false)
  assert.equal(logic.requestLogIsError({ status: 404 }), true)
  assert.equal(logic.requestLogIsError({ status: 500 }), true)
  assert.equal(logic.requestLogIsError({ status: 0 }), true)
  assert.equal(logic.requestLogIsError({}), false)
  assert.equal(logic.requestLogIsError(null), false)
  assert.equal(logic.requestLogIsError({ status: '500' }), false, '状态是数值契约, 字符串不猜测')
})

test('请求日志: 仅错误开关与搜索框组合过滤, 关闭时保持原数组', () => {
  const logic = loadLogic(undefined)
  const items = [
    { tunnel: 'app', method: 'GET', path: '/p/app/a', status: 200 },
    { tunnel: 'web', method: 'POST', path: '/p/web/b', status: 502, error: 'ECONNREFUSED' },
    { tunnel: 'jup', method: 'GET', kind: 'ws', path: '/api/kernels/abc/channels', status: 101 },
    { tunnel: 'abort', method: 'GET', path: '/p/abort/x', status: 0 },
  ]
  assert.equal(logic.filterRequestLogs(items, '', { onlyErrors: false }), items)
  assert.equal(logic.filterRequestLogs(items, ''), items, '缺省 options 与旧签名等价')
  assert.deepEqual(logic.filterRequestLogs(items, '', { onlyErrors: true }).map((item) => item.tunnel), ['web', 'abort'])
  assert.deepEqual(logic.filterRequestLogs(items, 'web', { onlyErrors: true }).map((item) => item.tunnel), ['web'])
  assert.deepEqual(logic.filterRequestLogs(items, 'app', { onlyErrors: true }), [])
  assert.deepEqual(logic.filterRequestLogs(items, '502', { onlyErrors: true }).map((item) => item.tunnel), ['web'])
})

test('请求日志: 字节按 B/KB/MB 收敛, 非法值给占位', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogBytesText(0), '0B')
  assert.equal(logic.requestLogBytesText(512), '512B')
  assert.equal(logic.requestLogBytesText(2048), '2.0KB')
  assert.equal(logic.requestLogBytesText(1536), '1.5KB')
  assert.equal(logic.requestLogBytesText(3 * 1024 * 1024), '3.0MB')
  assert.equal(logic.requestLogBytesText(-1), '—')
  assert.equal(logic.requestLogBytesText(undefined), '—')
})

test('请求日志: 详情字段顺序固定, 含错误行且缺失值给占位', () => {
  const logic = loadLogic(undefined)
  assert.deepEqual(logic.requestLogDetailRows({ targetPort: 8090, client: '127.0.0.1', ms: 12, durationMs: 1543, bytes: 2048 }), [
    { label: '目标', value: '8090 (本机)' },
    { label: '客户端', value: '127.0.0.1' },
    { label: '响应头耗时', value: '12ms' },
    { label: '总耗时', value: '1.5s' },
    { label: '响应字节', value: '2.0KB' },
  ])
  assert.deepEqual(logic.requestLogDetailRows({ targetPort: 8090, client: '', ms: 0, durationMs: 0, bytes: 0, error: 'ECONNREFUSED' }).at(-1), { label: '错误', value: 'ECONNREFUSED' })
  assert.deepEqual(logic.requestLogDetailRows({}), [
    { label: '目标', value: '—' },
    { label: '客户端', value: '—' },
    { label: '响应头耗时', value: '—' },
    { label: '总耗时', value: '—' },
    { label: '响应字节', value: '—' },
  ], '列表条目没有 durationMs 时显示占位而不是 0')
  assert.equal(logic.requestLogDetailRows(undefined).length, 5)
})

test('请求日志: 头部按名称排序逐条给出 名称: 值, 空表与空白值跳过', () => {
  const logic = loadLogic(undefined)
  assert.deepEqual(logic.requestLogHeaderRows({ host: 'dsh.example.com', 'content-type': 'text/html', 'x-empty': '' }), [
    { label: 'content-type', value: 'text/html' },
    { label: 'host', value: 'dsh.example.com' },
  ])
  assert.deepEqual(logic.requestLogHeaderRows(undefined), [])
  assert.deepEqual(logic.requestLogHeaderRows({}), [])
  assert.deepEqual(logic.requestLogHeaderRows('nope'), [], '非对象按空表处理')
})

test('请求日志: 空态区分容量关闭 / 尚无请求 / 无匹配', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.requestLogEmptyText(0, false), '请求日志已关闭(requestLogLimit=0)。')
  assert.equal(logic.requestLogEmptyText(500, false), '还没有请求经过隧道。日志最多保留 500 条。')
  assert.equal(logic.requestLogEmptyText(null, false), '还没有请求经过隧道。')
  assert.equal(logic.requestLogEmptyText(500, true), '没有匹配的日志。')
  assert.equal(logic.requestLogEmptyText(0, true), '没有匹配的日志。', '有过滤条件时优先报无匹配')
})

test('请求日志落盘设置: 取值带回退默认', () => {
  const logic = loadLogic(undefined)
  for (const ui of [undefined, null, {}, { requestLogFile: 'true' }, { requestLogFile: 1 }]) {
    assert.equal(logic.requestLogFileOf(ui), false, JSON.stringify(ui))
  }
  assert.equal(logic.requestLogFileOf({ requestLogFile: true }), true)
})

test('请求日志: 设置说明文案只描述自有落盘形态', () => {
  const logic = loadLogic(undefined)
  assert.match(logic.REQUEST_LOG_FILE_HINT, /dataDir\/requests\.log, 2MiB 轮转, 不含请求头/)
})

test('行内快捷停启: 标签给下一步动作, 补丁只写目标启用状态', () => {
  const logic = loadLogic(undefined)
  assert.equal(logic.rowToggleLabel({ enabled: true }), '停用')
  assert.equal(logic.rowToggleLabel({ enabled: false }), '启用')
  assert.equal(logic.rowToggleLabel({}), '停用', '缺省(旧行)视为启用')
  assert.deepEqual(logic.rowTogglePatch({ enabled: true }), { enabled: false })
  assert.deepEqual(logic.rowTogglePatch({ enabled: false }), { enabled: true })
  assert.deepEqual(logic.rowTogglePatch({}), { enabled: false })
})

test('停止全部提示: 只报实际停下的条数, 并说明条目保留', () => {
  const logic = loadLogic(undefined)
  assert.deepEqual(logic.stopAllNotice(2), { text: '已停止 2 条隧道, 条目保留', kind: 'ok' })
  assert.deepEqual(logic.stopAllNotice(0), { text: '没有运行中的隧道', kind: 'info' })
  assert.deepEqual(logic.stopAllNotice(NaN), { text: '没有运行中的隧道', kind: 'info' })
})
