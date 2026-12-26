import { setupCommonTools, createChangeNotifier } from '@mzzsfy/dsh-common-tools/host'
// dsh-turn-notify Host 半区:回合通知单源决策。观察 session/event,
// 命中分类即发 webhook、写入内存投影;webServer 路由供浏览器半区轮询投影与管理音效。
// 音效持久化在 ~/.dsh/dsh-turn-notify/sounds/,投影不落盘。

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

import { withRouteGate } from './route-gate.mjs'
import {
  APPROVAL_ASKED_KIND,
  AUDIO_EXTS,
  CATEGORIES,
  CATEGORY_ASK,
  CATEGORY_APPROVAL,
  MIN_TURN_DURATION_MS,
  HOST_FOCUS_TIMEOUT_MS,
  OPEN_TURN_STALE_MS,
  SUBAGENT_WAKE_WINDOW_MS,
  buildSummary,
  buildUnit,
  buildWebhookPayload,
  collectAssistantTail,
  collectSessionEvents,
  createProjection,
  initialSoundName,
  isSubagent,
  isSubagentWakeTurn,
  isValidImBotId,
  hostNotifyWanted,
  isBrowserPresent,
  mapEventToCategory,
  mimeOf,
  normalizeImTargets,
  pruneTimestamps,
  readRawBody,
  redactUrlUserinfo,
  resolvedConfig,
  sendWebhook,
  sendHostNotify,
  shouldNotify,
  storedSessionTitle,
  unitRoutes,
  uploadExt,
  UPLOAD_FILE_MAX_BYTES,
  validateConfigPatch,
  validateMappingId,
  validateSoundName,
  validateUpload,
  WEBHOOK_TIMEOUT_MS,
  publicConfig,
} from './core.mjs'

export const name = 'dsh-turn-notify'

// 推送总线:变更通知统一走公共依赖 common-tools(在场信号一并由其 onPresence 提供,
// 客户端长轮询已废除不留双路径);插件卸载时总线按在场消费方自动收尾
export const inject = ['webServer']

// spawn 实现缝:测试注入观测 stub,生产恒为 child_process.execFile(client 半区 __test 同先例)
export const __hostSpawn = { impl: execFile }

const NAMESPACE = 'turn-notify'
// 声音目录从宿主 home 派生(DSH_HOME 即 .dsh 根,rs-workflow 同构)
const SOUNDS_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-turn-notify', 'sounds')
const REQUEST_BODY_MAX_BYTES = 64 * 1024
// 浏览器在场认可窗口:WS 插件空间退订或连接出账后的宽限时长;
// 窗口内事件仍视为浏览器呈现,超窗即宿主补位(宁可重复不可漏)
export const CLIENT_PRESENCE_WINDOW_MS = 2 * 1000

// dsh-im 投递错误码到 HTTP 状态的映射,未收录错误按网关失败处理
const IM_ERROR_STATUS = { 'bad-request': 400, 'unknown-bot': 404, 'bot-not-connected': 503 }

const TURN_END_KIND = 'turn/end'
const TOOL_CALL_KIND = 'tool/call'
const ASK_TOOL_NAME = 'ask_user_question'
const SUBAGENT_TOOL_NAME = 'subagent'

// 活动子代理回合回收:子会话异常终止不发 turn/end 时按超时释放,防父会话永久静默;
// 代价是运行超过回收时限的超长子代理会失去等待静默保护
const ACTIVE_CHILD_STALE_MS = OPEN_TURN_STALE_MS

// 活动子代理注册表遍历判定:是否存在挂在指定父会话名下的未收尾子代理回合
const hasActiveChild = (map, parentSessionId) => {
  for (const entry of map.values()) {
    if (entry.parent === parentSessionId) return true
  }
  return false
}

// 注册即声明 GUI 设置表单,schema 默认值即生效默认值;webhookUrl 属凭据标 secret。
const SETTINGS_SCHEMA = z.object({
  webhookUrl: z.string().role('secret').default('').description('webhook 推送目标 URL,留空禁用'),
  minTurnDurationMs: z.number().default(MIN_TURN_DURATION_MS).description('最短回合时长(毫秒),回合结束类通知短于此不送达;AI 提问与审批请求即时送达'),
  rootsOnly: z.boolean().default(true).description('子代理会话不通知'),
  suppressSubagentWake: z.boolean().default(true).description('子代理相关回合不通知(仅任务完成类):后台委托未收尾的回合与收尾唤醒的回合'),
  hostNotify: z.boolean().default(false).description('宿主机桌面通知:通知触发时由宿主进程弹系统级通知(osascript/notify-send/PowerShell toast);浏览器优先,浏览器在场或仍在认可窗口内时由浏览器呈现宿主不重复弹,离场时宿主补位'),
  hostNotifyFallback: z.boolean().default(false).description('宿主通知回退:浏览器在场时由浏览器呈现,离场且超过认可窗口时宿主补位;与总开关判定一致,任一开启即生效'),
  folderRunningEnabled: z.boolean().default(true).description('工作区运行标记:侧边栏分组模式下,有运行中会话的文件夹组头显示运行点并给图标着色;作为总开关,关闭后组头标记与会话行运行点一并关闭,变更刷新页面生效'),
  folderRowRunningEnabled: z.boolean().default(true).description('会话行运行点:侧边栏分组模式下,Agent 回合已结束但后台任务仍在运行的会话在标题左侧显示同源运行点;Agent 回合运行中让位原生状态点。须工作区运行标记同时开启,变更刷新页面生效'),
  enabled: z.object(Object.fromEntries(CATEGORIES.map((key) => [key, z.boolean().default(true)]))).description('六类事件独立开关:完成/出错/被中断/等待审批/AI 提问/达到上限'),
  soundMapping: z.object(Object.fromEntries(CATEGORIES.map((key) => [key, z.string().default('')]))).description('每类事件的声音映射,空为内置默认,非空为内置音名或上传音效 id'),
  imTargets: z.array(z.object({ botId: z.string().default(''), targetId: z.string().default('') })).default([]).description('dsh-im 推送目标列表,空数组禁用 IM 通道'),
  imEnabled: z.boolean().default(true).description('IM 推送总开关:关闭后不向已配目标投递,目标绑定保留'),
  kindRoutes: z.dict(z.array(z.string())).default({}).description('事件→通道路由:分类到放行通道名单(sound/system/toast/blink/webhook/im/host),未配置的分类全通道放行'),
})

// 读侧归一交由 core 的 resolvedConfig:字段类型异常回退默认值,与写路径校验宽松度一致
const readSettings = (ctx, config) => {
  const settings = ctx.get('settings')
  // 双形读(maintain 同构):legacy settings 命名空间 get;0.1.7+ apply 入参
  // config 整节解包。方法面守卫兼防:服务在但缺 get 时回落默认配置,防路由 handler 抛错
  return resolvedConfig(settings && typeof settings.get === 'function' ? settings.get(NAMESPACE) : unwrapVolatile(config))
}

// volatile ref 动态解包(get 协议):0.1.7 下 apply 入参 config 为整节单 ref;
// legacy 宿主 config 为普通对象原样透传
function unwrapVolatile(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

// 0.1.7 宿主以静态 Config 导出生成设置节表单(maintain 同构)。根级 volatile
// 包装:整节 live 表单,节写经 loader 原地热更;旧宿主 schemastery 无 volatile
// 方法,特性检测原样返回
export const Config = typeof SETTINGS_SCHEMA.volatile === 'function' ? SETTINGS_SCHEMA.volatile() : SETTINGS_SCHEMA

// 0.1.7 写路径:configEditor.edit 落 profile 条目(fiber.entry,与命名空间解耦)。
// 嵌套补丁(enabled.{category}/soundMapping.{category})须深合并:浅展开会把未提交
// 的兄弟分类键抹成 undefined;null 值原样落盘(清除语义,读侧 resolvedConfig 过滤)
async function persistPatch(ctx, patch) {
  const settings = ctx.get('settings')
  // legacy 方法面以 register 为准(0.1.7 的 settings.update 名义在场但按命名
  // 空间找条目必败,不可作判据)
  if (typeof settings?.register === 'function' && typeof settings?.update === 'function') {
    await settings.update(NAMESPACE, patch)
    return
  }
  const editor = ctx.get('configEditor')
  const entry = ctx.fiber?.entry
  if (!editor || typeof editor.edit !== 'function' || !entry) throw new Error('settings 服务不可用')
  await editor.edit(entry, (current) => deepMerge(current, patch))
}

function deepMerge(under, over) {
  const out = { ...under }
  for (const key of Object.keys(over)) {
    const next = over[key]
    const underValue = out[key]
    const bothPlain = (next !== null && typeof next === 'object' && !Array.isArray(next))
      && (underValue !== null && typeof underValue === 'object' && !Array.isArray(underValue))
    out[key] = bothPlain ? deepMerge(underValue, next) : next
  }
  return out
}

function sendJson(res, status, payload, headers) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(payload))
}

// 错误归一:fs 类错误(code 形如 EXXX)属服务端故障回 500,请求体与校验类错误回 400;
// fs 错误原文携带主机绝对路径,仅回错误码不回 message,防向面板访客泄漏目录结构
const FS_ERROR_CODE = /^E[A-Z]+$/
function sendError(res, error) {
  const code = error && error.code
  const isFsError = typeof code === 'string' && FS_ERROR_CODE.test(code)
  const message = isFsError ? '服务端文件操作失败: ' + code : (error && error.message ? error.message : String(error))
  // 协议层错误自带 statusCode(如读体超限 413),必须原样透出,不得折成 400;
  // 明显超限的请求体不再排空,响应标注 Connection: close 由宿主关闭连接
  const status = Number.isInteger(error && error.statusCode) ? error.statusCode : (isFsError ? 500 : 400)
  sendJson(res, status, { error: message }, error && error.closeConnection ? { connection: 'close' } : undefined)
}

// 路由样板收敛:方法守卫与业务异常归一在此;宿主闸门、跨源同源与写请求 JSON
// content-type 一律由共享 withRouteGate 承担,handler 只留业务体
const route = (method, handler) => async (req, res) => {
  if (req.method !== method) {
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  try {
    await handler(req, res)
  } catch (error) {
    sendError(res, error)
  }
}

const soundId = (content) => 'snd-' + createHash('sha256').update(content).digest('hex').slice(0, 16)
const soundPath = (id, ext) => join(SOUNDS_DIR, id + '.' + ext)

// 展示名索引:文件名恒为内容哈希 id,重命名只改展示名,索引与音效同目录同生命周期
const SOUND_INDEX_NAME = 'index.json'
const soundIndexPath = join(SOUNDS_DIR, SOUND_INDEX_NAME)

// 索引读取:缺失或损坏一律回空对象(丢名不丢音),仅保留非空字符串值的键
async function readSoundIndex() {
  try {
    const parsed = JSON.parse(await readFile(soundIndexPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const index = {}
    for (const key of Object.keys(parsed)) {
      if (typeof parsed[key] === 'string' && parsed[key].length > 0) index[key] = parsed[key]
    }
    return index
  } catch {
    return {}
  }
}

// 索引写入:先写同目录临时文件再 rename 原子替换。直接写目标时崩溃/并发会留下
// 半截 JSON,读取侧只能回空对象,全部自定义展示名静默丢失;临时名带进程与随机段,
// 跨实例并发写不互抢临时文件。调用方保证处于互斥段
const writeSoundIndex = async (index) => {
  const tempPath = soundIndexPath + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tempPath, JSON.stringify(index))
    await rename(tempPath, soundIndexPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config) {
  // 宿主闸门:插件 exact 路由先于宿主 /api prefix 命中,须自行回问认证
  const gatedRoute = (method, handler) => withRouteGate(ctx, route(method, handler))
  const tools = setupCommonTools(ctx)
  const changes = createChangeNotifier(() => tools.publish())
  ctx.effect(() => () => changes.dispose(), '通知变更合并')
  const projection = createProjection({})
  // 打开回合:按会话 id 记回合序号与起始时间,回合结束即清;序号严格递增,
  // 供子代理注册归属判定,同毫秒内多回合不受时钟精度歧义影响
  const openTurns = new Map()
  let turnSeq = 0
  // 子代理会话结束时刻,按父会话 id 记录,用于识别子代理回执唤醒的回合
  const childDoneAt = new Map()
  // 被子代理回执唤醒的回合,回合结束即清
  const wakeTurns = new Set()
  // 活动子代理回合:子会话开跑注册、收尾注销,按子会话 id 记父会话与注册时父回合序号
  const childActive = new Map()
  // 回合级委托计数:本回合内 subagent 工具调用次数,回合结束即清
  const turnDelegation = new Map()
  // 回合级子代理收尾计数:本回合注册的子代理在父回合开启期间收尾(前台委托完成),回合结束即清;
  // 计数对比豁免混合委托回合(前台已完成不抵扣未收尾的后台委托)
  const turnChildSettled = new Map()
  // 事件读序:标题提取需要事件流,按会话累积 user/message 文本;标题封账后不再累积
  const sessionEvents = new Map()
  const titledSessions = new Set()
  // 回合尾部统计在结束时无条件清账,通知仅使用捕获的快照。
  const assistantTails = new Map()
  // 会话头索引:根会话归结需要多级 parentSession 链;事件流与 live 会话服务是来源
  const sessionHeaders = new Map()
  // 根会话缓存:祖先可能在孙代理发事件前被 disposed;首次观察即缓存根 id,
  // 父头缺失时据此归结,禁止把中间子代理 id 当根(归档过滤与客户端归属同源)
  const sessionRoots = new Map()
  // 浏览器在场信号:本插件空间的 WS 订阅连接计数,用于宿主通知去重。
  // 连接生命周期即在场,断连 close 即时出账;出账后经认可窗口收敛,窗口内事件
  // 仍视为浏览器呈现,超窗宿主补位(宁可重复不可漏)
  let inFlightBrowserPolls = 0
  let lastBrowserSeenAt = 0
  let presenceCount = 0
  const disposePresence = tools.onPresence((count) => {
    // 长连接期间只有连接与断开两次回调:断开也必须刷新认可窗口起点,
    // 否则上次活动停在连接时刻,断连瞬间即被误判离线
    if (count > 0 || presenceCount > 0) lastBrowserSeenAt = Date.now()
    presenceCount = count
    inFlightBrowserPolls = count
  })
  let seq = 0
  // 音效库写互斥:展示名索引读改写与落盘非原子,串行化防并发交错
  let soundWriteQueue = Promise.resolve()
  const serializedSoundWrite = (fn) => {
    const next = soundWriteQueue.then(fn, fn)
    soundWriteQueue = next.then(() => {}, () => {})
    return next
  }

  // dshIm 在场判定:可选依赖运行期探测,各路由统一由此取语义
  const imReady = () => ctx.get('dshIm') !== undefined

  // 会话头读取:事件流优先,live 会话服务兜底;未知返回 undefined(按未知处理)
  const headerOf = (sessionId) => {
    const known = sessionHeaders.get(sessionId)
    if (known !== undefined) return known
    try {
      const live = ctx.get('sessions')?.get?.(sessionId)
      if (live !== undefined && live !== null && live.header !== undefined) {
        sessionHeaders.set(sessionId, live.header)
        return live.header
      }
    } catch { /* 会话服务缺失或未就绪:按未知处理 */ }
    return undefined
  }

  // 根会话归结:子代理沿 parentSession 上溯;首次观察缓存根 id,祖先头已被 disposed
  // 删除时用缓存补齐。父头缺失且无缓存则返回 null(未知),不得把中间 id 当根。
  function rootSessionIdOf(session) {
    const startId = String(session.id ?? '')
    const cached = sessionRoots.get(startId)
    if (cached !== undefined) return cached
    let current = startId
    let header = session.header || {}
    const seen = new Set()
    const path = []
    while (isSubagent(header)) {
      const parent = typeof header.parentSession === 'string' ? header.parentSession : null
      if (parent === null || seen.has(current)) return null
      seen.add(current)
      path.push(current)
      const parentRoot = sessionRoots.get(parent)
      if (parentRoot !== undefined) {
        for (const id of path) sessionRoots.set(id, parentRoot)
        return parentRoot
      }
      current = parent
      const parentHeader = headerOf(current)
      if (parentHeader === undefined) return null
      header = parentHeader
    }
    for (const id of path) sessionRoots.set(id, current)
    sessionRoots.set(startId, current)
    return current
  }

  // 事件到达即刷新该会话根缓存:父链可能补全或变更,不能沿用旧的自身缓存
  function rememberSessionRoot(sessionId, header) {
    sessionRoots.delete(sessionId)
    return rootSessionIdOf({ id: sessionId, header })
  }

  // 权威归档集合:宿主 workspaceRegistry 是唯一真源;服务缺失/未就绪按未知返回 null,
  // 不把未知当空集参与判定(方向性 fail-open:宁多发不可漏,过滤只依据权威集合)
  function archivedSessionIds() {
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined || registry === null) return null
      const ids = registry.archivedSessionIds
      return Array.isArray(ids) ? new Set(ids.map(String)) : null
    } catch {
      return null
    }
  }

  // 测试事件构造:test-webhook 与 test-im 共用同一形态,防两处样例走样;
  // sessionId 恒 null:测试点火通知不绑定会话,点击只唤醒不跳转
  const buildTestUnit = () => {
    seq += 1
    return buildUnit({
      id: 'test-' + Date.now().toString(36) + '-' + String(seq),
      category: CATEGORY_APPROVAL,
      status: CATEGORY_ASK,
      sessionId: null,
      sessionTitle: '测试事件',
      workspace: '',
      durationMs: null,
      ts: Date.now(),
    })
  }

  // durationMs 与 wakeTurn / awaitingChildren 由调用方在清理状态前读取后传入,防先删后读
  function notifyUnit({ category, kind, reasonKind, session, durationMs = null, wakeTurn = false, awaitingChildren = false, tail = assistantTails.get(String(session.id ?? '')) ?? null }) {
    // 归档会话不进入通知链路:归属判断落根会话(子代理通知随根会话归档)
    // 根 id 同时随 unit 下发,客户端高亮/提醒无需依赖本地快照是否收录全部子会话
    const rootSessionId = rootSessionIdOf(session)
    const archived = archivedSessionIds()
    if (archived !== null && rootSessionId !== null && archived.has(rootSessionId)) return
    const settings = readSettings(ctx, config)
    const header = session.header || {}
    const sessionId = String(session.id ?? '')
    if (!shouldNotify({ category, kind, durationMs, settings, header, wakeTurn, awaitingChildren })) return
    seq += 1
    const summary = buildSummary({
      durationMs,
      tokens: tail === null ? null : tail.tokens,
      prefix: tail === null ? null : tail.prefix,
    })
    const routes = unitRoutes(settings.kindRoutes, category)
    const unit = buildUnit({
      id: 'n-' + Date.now().toString(36) + '-' + String(seq) + '-' + String(category),
      category,
      status: reasonKind ?? category,
      sessionId,
      sessionTitle: sessionDisplayTitle(session, sessionId),
      workspace: typeof header.cwd === 'string' ? header.cwd : '',
      durationMs,
      tokens: tail === null ? null : tail.tokens,
      summary,
      ts: Date.now(),
    })
    unit.rootSessionId = rootSessionId
    unit.routes = routes
    projection.push(unit)
    changes.refresh()
    if (routes === null || routes.indexOf('webhook') >= 0) {
      void sendWebhook({ url: settings.webhookUrl, payload: buildWebhookPayload(unit) })
    }
    if (routes === null || routes.indexOf('im') >= 0) deliverIm(unit, settings)
    if (routes === null || routes.indexOf('host') >= 0) deliverHostNotify(unit, settings)
  }

  // 宿主桌面通知:浏览器优先,浏览器在场由浏览器呈现,宿主让位(正常路径
  // 零重复);离场(无本插件 WS 订阅且超认可窗口)由宿主补位;fire-and-forget,
  // spawn 失败不影响其余通道
  function deliverHostNotify(unit, settings) {
    const wanted = hostNotifyWanted({
      hostNotify: settings.hostNotify,
      hostNotifyFallback: settings.hostNotifyFallback,
      browserPresent: isBrowserPresent({
        inFlightPolls: inFlightBrowserPolls,
        lastSeenAt: lastBrowserSeenAt,
        now: Date.now(),
        windowMs: CLIENT_PRESENCE_WINDOW_MS,
      }),
    })
    if (!wanted) return
    void sendHostNotify({ title: unit.text, body: unit.summary ?? '', platform: process.platform, execFileImpl: __hostSpawn.impl })
  }

  // 会话显示标题:优先 session-title 服务(与侧边栏行标题同一投影,客户端文本匹配高亮
  // 才成立),服务缺失或会话无事件日志时回落首条消息文本
  function sessionDisplayTitle(session, sessionId) {
    const service = ctx.get('sessionTitle')
    if (service !== undefined) {
      try {
        const snapshot = service.get(session)
        if (snapshot !== undefined && snapshot !== null && typeof snapshot.title === 'string' && snapshot.title.length > 0) return snapshot.title
      } catch { /* 伪会话(如审批 waterfall)无事件日志,走回落 */ }
    }
    return storedSessionTitle(sessionEvents, sessionId)
  }

  // IM 投递:多目标逐发,fire-and-forget 不重试,失败即弃,与 webhook 同语义;
  // dshIm 经运行期可选读取,未装 dsh-im 的 profile 本插件照常工作;
  // 调用推迟到微任务使同步异常同样被吞;超时与 test-im 同值,防平台挂起堆积
  function deliverIm(unit, settings) {
    const dshIm = ctx.get('dshIm')
    if (dshIm === undefined) return
    // 总开关关闭:目标绑定保留,仅不投递
    if (settings.imEnabled === false) return
    for (const { botId, targetId } of normalizeImTargets(settings.imTargets)) {
      void Promise.resolve().then(() => dshIm.send(botId, targetId, unit.text, { signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) })).catch(() => {})
    }
  }

  // 权威事件流:turn/start 记时,turn/end 与 ask_user_question tool/call 命中分类
  ctx.on('session/event', (session, event) => {
    const sessionId = String(session.id ?? '')
    const now = Date.now()
    const header = session.header || {}
    sessionHeaders.set(sessionId, header)
    rememberSessionRoot(sessionId, header)
    const parentSession = typeof header.parentSession === 'string' ? header.parentSession : null
    // 异常时序残留的惰性回收:超唤醒窗口的子代理回执、超上限的回合起始与活动子代理顺带清扫;
    // 本回合的 start 先捕获,防 prune 误删当前超长回合的起始记录
    const currentTurnStart = openTurns.get(sessionId)
    pruneTimestamps(childDoneAt, now, SUBAGENT_WAKE_WINDOW_MS)
    for (const [turnId, turn] of openTurns) {
      if (now - turn.at > OPEN_TURN_STALE_MS) {
        openTurns.delete(turnId)
        assistantTails.delete(turnId)
      }
    }
    for (const [childId, entry] of childActive) {
      if (now - entry.at > ACTIVE_CHILD_STALE_MS) childActive.delete(childId)
    }
    // turn/end 清理状态前捕获的决策输入,仅回分类通知消费
    let endedTurn = null
    if (event.type === 'user/message') {
      collectSessionEvents(sessionEvents, titledSessions, sessionId, event)
      return
    }
    if (event.type === 'assistant/message') {
      collectAssistantTail(assistantTails, sessionId, event.data)
      return
    }
    if (event.type === 'turn/start') {
      // 回合级账本不跨回合,即时提问只读当前快照。
      assistantTails.delete(sessionId)
      turnDelegation.delete(sessionId)
      turnChildSettled.delete(sessionId)
      // 子代理结束后窗口内父会话开新回合 = 回执唤醒回合;标记即消费,仅首个回合生效。
      // 依赖运行时契约:子代理 turn/end 先于父会话唤醒 turn/start 到达。
      const done = childDoneAt.get(sessionId)
      if (done !== undefined) {
        childDoneAt.delete(sessionId)
        if (isSubagentWakeTurn({ childDoneAt: done, turnStartMs: now })) wakeTurns.add(sessionId)
      }
      // 子代理会话开跑:注册到父会话名下并记注册时父回合序号,供其收尾的归属判定;
      // 父回合已结束(后台委托挂起)则序号为空,收尾不归属任何开启回合
      if (isSubagent(header) && parentSession !== null) {
        childActive.set(sessionId, { parent: parentSession, at: now, turnSeq: openTurns.get(parentSession)?.seq })
      }
      openTurns.set(sessionId, { seq: ++turnSeq, at: now })
      return
    }
    if (event.type === TURN_END_KIND) {
      // 等待子代理判定:有未收尾子代理,或委托计数超出本回合内收尾计数
      // (覆盖子代理 turn/start 晚于主回合结束的启动竞态与启动失败),仅压 completed 分类
      const awaitingChildren = hasActiveChild(childActive, sessionId)
        || (turnDelegation.get(sessionId) ?? 0) > (turnChildSettled.get(sessionId) ?? 0)
      // 先读后清:通知决策需要回合时长(相对 start 的差值)与唤醒标记;
      // 无 start 记录(如观察器中途装载)时长置 null,碎轮过滤跳过
      endedTurn = {
        tail: assistantTails.get(sessionId) ?? null,
        durationMs: currentTurnStart === undefined ? null : now - currentTurnStart.at,
        wakeTurn: wakeTurns.has(sessionId),
        awaitingChildren,
      }
      assistantTails.delete(sessionId)
      turnDelegation.delete(sessionId)
      turnChildSettled.delete(sessionId)
      // 子代理会话收尾:记录到父会话名下,供其唤醒回合判定;注销活动注册;
      // 注册序号等于父回合当前序号(本回合发起的委托)才计入回合收尾,
      // 跨回合陈旧子代理的收尾不抵扣本回合未收尾的委托
      if (isSubagent(header) && parentSession !== null) {
        childDoneAt.set(parentSession, now)
        const registeredTurnSeq = childActive.get(sessionId)?.turnSeq
        childActive.delete(sessionId)
        if (registeredTurnSeq !== undefined && openTurns.get(parentSession)?.seq === registeredTurnSeq) {
          turnChildSettled.set(parentSession, (turnChildSettled.get(parentSession) ?? 0) + 1)
        }
      }
      openTurns.delete(sessionId)
      wakeTurns.delete(sessionId)
      // 父会话收尾即不再有唤醒判定意义
      childDoneAt.delete(sessionId)
    }
    if (event.type === TOOL_CALL_KIND) {
      if (event.data && event.data.name === SUBAGENT_TOOL_NAME) turnDelegation.set(sessionId, (turnDelegation.get(sessionId) ?? 0) + 1)
      if (!event.data || event.data.name !== ASK_TOOL_NAME) return
    }
    const category = mapEventToCategory(event.type, event.data)
    if (category === null) return
    const reasonKind = event.type === TURN_END_KIND && event.data.reason ? event.data.reason.kind : null
    // 即时送达类事件(tool/call 提问、approval/asked 审批)用自身 kind,
    // 不落入 turn/end 的碎轮时长过滤;其余归类沿用 turn/end。
    const kind = category === CATEGORY_ASK
      ? TOOL_CALL_KIND
      : category === CATEGORY_APPROVAL && event.type === APPROVAL_ASKED_KIND
        ? APPROVAL_ASKED_KIND
        : TURN_END_KIND
    notifyUnit({ category, kind, reasonKind, session, ...(endedTurn ?? {}) })
  })

  // 会话销毁:该会话的全部观察账本释放,防异常终止残留;子代理注册同时解链。
  // 被销毁会话自身若是子代理,须先取其父注册条目再删:异常终止不发 turn/end,
  // 父回合的未收尾委托若不结算会让父 completed 被压到超时回收。
  ctx.on('session/disposed', (session) => {
    const sessionId = String(session.id ?? '')
    const childEntry = childActive.get(sessionId)
    childActive.delete(sessionId)
    if (childEntry !== undefined && childEntry.turnSeq !== undefined && openTurns.get(childEntry.parent)?.seq === childEntry.turnSeq) {
      turnChildSettled.set(childEntry.parent, (turnChildSettled.get(childEntry.parent) ?? 0) + 1)
    }
    sessionEvents.delete(sessionId)
    titledSessions.delete(sessionId)
    assistantTails.delete(sessionId)
    openTurns.delete(sessionId)
    turnDelegation.delete(sessionId)
    turnChildSettled.delete(sessionId)
    wakeTurns.delete(sessionId)
    childDoneAt.delete(sessionId)
    sessionHeaders.delete(sessionId)
    for (const [childId, entry] of childActive) {
      if (entry.parent === sessionId) childActive.delete(childId)
    }
  })

  // 插件卸载:全部观察账本随插件代际释放
  ctx.effect(() => () => {
    sessionEvents.clear()
    titledSessions.clear()
    assistantTails.clear()
    openTurns.clear()
    turnDelegation.clear()
    turnChildSettled.clear()
    wakeTurns.clear()
    childDoneAt.clear()
    childActive.clear()
    sessionHeaders.clear()
    sessionRoots.clear()
  }, 'turn-notify session state')

  ctx.inject(['settings'], (settingsCtx) => {
    // 方法面守卫:settings 服务缺 register 面(0.1.7 已移除)即走新形态分支;
    // 0.1.7 关闭原生自动设置页,设置面由本包自带分区承担(maintain 同构)
    if (typeof settingsCtx.settings.register !== 'function') {
      if (typeof settingsCtx.settings?.configure === 'function') {
        settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
      }
      return
    }
    settingsCtx.settings.register(NAMESPACE, SETTINGS_SCHEMA)
  })

  const listSounds = async () => {
    await mkdir(SOUNDS_DIR, { recursive: true })
    const names = await readdir(SOUNDS_DIR)
    const index = await readSoundIndex()
    return names
      // 扩展名白名单:索引文件与任何非音频杂项一律不入列
      .filter((name) => AUDIO_EXTS.indexOf(uploadExt(name)) >= 0)
      .map((name) => {
        const dot = name.indexOf('.')
        const id = name.slice(0, dot)
        return { id, ext: name.slice(dot + 1), name: index[id] ?? null }
      })
  }

  // 投影快照:即时返回全量(变更通知走总线,不再长轮询挂起);客户端以响应
  // version 观测,丢失恢复靠订阅 onReset 全量对账
  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/projection',
      handler: gatedRoute('GET', async (req, res) => {
        const settings = readSettings(ctx, config)
        sendJson(res, 200, { units: projection.list(), soundMapping: settings.soundMapping, version: projection.version() })
      }),
    })
    return () => {
      disposeRoute()
      disposePresence()
      projection.dispose()
    }
  }, 'turn-notify projection route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/sounds',
      handler: gatedRoute('GET', async (req, res) => {
        sendJson(res, 200, { sounds: await listSounds(), builtin: true })
      }),
    }), 'turn-notify sounds route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/upload',
      handler: gatedRoute('POST', async (req, res) => {
        const url = new URL(req.url, 'http://localhost')
        const filename = url.searchParams.get('name') || ''
        // 互斥段外仅读请求体;配额统计到落盘整段串行,防并发上传各自按旧总量绕过上限
        const body = await readRawBody(req, UPLOAD_FILE_MAX_BYTES, { res })
        const id = soundId(body)
        await serializedSoundWrite(async () => {
          const sounds = await listSounds()
          const displayName = initialSoundName(filename)
          // 内容寻址幂等:同内容已存在(任意扩展名)直接返回既有 id,不产生双文件;
          // 先于配额校验放行——不新增字节,扩展名差异不改变存储事实
          // 既有条目缺展示名(历史未记名)时用本次上传文件名补写,已有展示名不覆盖
          if (sounds.some((item) => item.id === id)) {
            if (displayName !== null) {
              const index = await readSoundIndex()
              if (index[id] === undefined) {
                index[id] = displayName
                await writeSoundIndex(index)
              }
            }
            sendJson(res, 200, { ok: true, id })
            return
          }
          let totalBytes = 0
          for (const sound of sounds) {
            try { totalBytes += (await stat(join(SOUNDS_DIR, sound.id + '.' + sound.ext))).size } catch { /* 与删除并发竞态按零计 */ }
          }
          const verdict = validateUpload({ filename, size: body.length, totalBytes })
          if (!verdict.ok) {
            sendJson(res, 400, { error: verdict.reason })
            return
          }
          await mkdir(SOUNDS_DIR, { recursive: true })
          await writeFile(soundPath(id, verdict.ext), body)
          if (displayName !== null) {
            const index = await readSoundIndex()
            index[id] = displayName
            await writeSoundIndex(index)
          }
          sendJson(res, 200, { ok: true, id })
        })
      }),
    }), 'turn-notify upload route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/sound',
      handler: withRouteGate(ctx, async (req, res) => {
        try {
          await dispatchSound(req, res)
        } catch (error) {
          sendError(res, error)
        }
      }),
    }), 'turn-notify sound route')

  // sound 路由三方法分发:GET 读取 / PUT 重命名 / DELETE 删除;写方法守卫由 withRouteGate 统一承担
  async function dispatchSound(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const id = url.searchParams.get('id') || ''
    if (req.method === 'GET') {
      const sounds = await listSounds()
      const sound = sounds.find((item) => item.id === id)
      if (!sound) {
        sendJson(res, 404, { error: '音效不存在' })
        return
      }
      const content = await readFile(join(SOUNDS_DIR, id + '.' + sound.ext))
      res.writeHead(200, { 'content-type': mimeOf(sound.ext) })
      res.end(content)
      return
    }
    // 重命名:文件名恒为内容哈希 id,改名只写展示名索引,映射引用的 id 不随之变化
    if (req.method === 'PUT') {
      const body = JSON.parse((await readRawBody(req, REQUEST_BODY_MAX_BYTES, { res })).toString('utf8'))
      const renameId = body && typeof body.id === 'string' ? body.id : ''
      // 互斥段覆盖索引读到写回,防并发重命名互相覆盖
      await serializedSoundWrite(async () => {
        const sound = (await listSounds()).find((item) => item.id === renameId)
        if (!sound) {
          sendJson(res, 404, { error: '音效不存在' })
          return
        }
        const verdict = validateSoundName(body && typeof body.name === 'string' ? body.name : '')
        if (!verdict.ok) {
          sendJson(res, 400, { error: verdict.reason })
          return
        }
        // 索引当前值已等于目标名:幂等提前返回
        if (sound.name === verdict.name) {
          sendJson(res, 200, { ok: true, id: renameId, name: verdict.name })
          return
        }
        const index = await readSoundIndex()
        index[renameId] = verdict.name
        await writeSoundIndex(index)
        sendJson(res, 200, { ok: true, id: renameId, name: verdict.name })
      })
      return
    }
    if (req.method !== 'DELETE') {
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }
    // 与 PUT 同互斥:文件删除与索引条目清理同段完成,防并发读改写交错
    await serializedSoundWrite(async () => {
      const sound = (await listSounds()).find((item) => item.id === id)
      if (!sound) {
        sendJson(res, 404, { error: '音效不存在' })
        return
      }
      await unlink(join(SOUNDS_DIR, id + '.' + sound.ext))
      // 展示名条目随文件一并清理,防索引滞留死条目
      const index = await readSoundIndex()
      if (Object.prototype.hasOwnProperty.call(index, id)) {
        delete index[id]
        await writeSoundIndex(index)
      }
      // 被引用即回落:深合并语义下引用置 null 清除,resolveSound 兜底回内置默认
      if (ctx.get('settings')) {
        const current = readSettings(ctx, config)
        const patch = {}
        for (const key of Object.keys(current.soundMapping)) {
          if (current.soundMapping[key] === id) patch[key] = null
        }
        if (Object.keys(patch).length > 0) {
          await persistPatch(ctx, { soundMapping: patch })
          projection.bump()
          changes.refresh()
        }
      }
      sendJson(res, 200, { ok: true })
    })
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/mapping',
      handler: gatedRoute('POST', async (req, res) => {
        const body = JSON.parse((await readRawBody(req, REQUEST_BODY_MAX_BYTES, { res })).toString('utf8'))
        const category = body && typeof body.category === 'string' ? body.category : ''
        const id = body && typeof body.id === 'string' ? body.id : ''
        if (CATEGORIES.indexOf(category) < 0) {
          sendJson(res, 400, { error: '未知分类: ' + category })
          return
        }
        const settings = ctx.get('settings')
        if (!settings) {
          sendJson(res, 500, { error: 'settings 服务不可用' })
          return
        }
        // 校验到写回整段入互斥域:防与 DELETE 清引用并发时把已删音效的 id 写回映射;
        // 深合并无法删键,清除以 null 表达,读侧 resolvedConfig 过滤
        await serializedSoundWrite(async () => {
          if (!validateMappingId(id, (await listSounds()).map((sound) => sound.id))) {
            sendJson(res, 400, { error: '未知音效: ' + id })
            return
          }
          await persistPatch(ctx, { soundMapping: { [category]: id.length === 0 ? null : id } })
          projection.bump()
          changes.refresh()
          sendJson(res, 200, { ok: true, soundMapping: readSettings(ctx, config).soundMapping })
        })
      }),
    }), 'turn-notify mapping route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/config',
      // GET/POST 双方法,不经单方法 route() 包装;POST 的同源与 JSON 门由 withRouteGate 承担
      handler: withRouteGate(ctx, async (req, res) => {
        // imAvailable 不进 core 纯函数,config 响应处合流;实时判定,无装载时序假设
        if (req.method === 'GET') {
          sendJson(res, 200, { ...publicConfig(readSettings(ctx, config)), imAvailable: imReady() })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          const verdict = validateConfigPatch(JSON.parse((await readRawBody(req, REQUEST_BODY_MAX_BYTES, { res })).toString('utf8')))
          if (!verdict.ok) {
            sendJson(res, 400, { error: verdict.reason })
            return
          }
          await persistPatch(ctx, verdict.patch)
          projection.bump()
          changes.refresh()
          sendJson(res, 200, { ...publicConfig(readSettings(ctx, config)), imAvailable: imReady() })
        } catch (error) {
          sendError(res, error)
        }
      }),
    }), 'turn-notify config route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/test-webhook',
      handler: gatedRoute('POST', async (req, res) => {
        // 等待投递完成,真实结果随响应返回,测试按钮不再谎报;
        // 错误详情可能回显 webhook URL 的 userinfo,响应前再兜底脱敏一次
        const endpoint = readSettings(ctx, config).webhookUrl
        const result = await sendWebhook({ url: endpoint, payload: buildWebhookPayload(buildTestUnit()) })
        sendJson(res, 200, { ...result, detail: redactUrlUserinfo(result.detail, endpoint.trim()) })
      }),
    }), 'turn-notify test-webhook route')

  // 只唤起本机 macOS 桌面 App;会话导航由已点击通知的 renderer 按 ID 完成。
  // 固定协议与参数,不接受请求体中的命令/路径,也不导航到浏览器的 HTTP 地址;
  // 宿主闸门、跨源同源与 JSON content-type 由共享 withRouteGate 统一承担。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/focus-desktop',
      handler: gatedRoute('POST', async (req, res) => {
        if (process.platform !== 'darwin') {
          sendJson(res, 409, { ok: false, detail: '仅支持 macOS 桌面版' })
          return
        }
        const result = await new Promise((resolve) => {
          __hostSpawn.impl('/usr/bin/open', ['-b', 'com.deepseek.dsh', 'dsh://open'], { timeout: HOST_FOCUS_TIMEOUT_MS }, (error) => {
            resolve(error ? { ok: false, detail: '无法唤起 DSH 桌面版' } : { ok: true })
          })
        })
        sendJson(res, 200, result)
      }),
    }), 'turn-notify focus-desktop route')

  // 宿主通知测试点火互斥:spawn 代价高于既有端点(powershell/osascript 秒级),
  // 单在途防连点堆积
  let hostTestInFlight = false
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/test-host',
      // 等待 spawn 结束,真实结果随响应返回,测试按钮不谎报
      handler: gatedRoute('POST', async (req, res) => {
        if (hostTestInFlight) {
          sendJson(res, 429, { error: '宿主通知测试进行中,请稍候' })
          return
        }
        hostTestInFlight = true
        try {
          const unit = buildTestUnit()
          sendJson(res, 200, await sendHostNotify({ title: unit.text, body: unit.summary ?? '', platform: process.platform, execFileImpl: __hostSpawn.impl }))
        } finally {
          hostTestInFlight = false
        }
      }),
    }), 'turn-notify test-host route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/im-targets',
      handler: gatedRoute('GET', async (req, res) => {
        const dshIm = ctx.get('dshIm')
        if (dshIm === undefined) {
          sendJson(res, 503, { error: 'dsh-im 未安装' })
          return
        }
        const botId = new URL(req.url, 'http://localhost').searchParams.get('botId') || ''
        if (!isValidImBotId(botId)) {
          sendJson(res, 400, { error: 'botId 缺失或非法' })
          return
        }
        try {
          const targets = await dshIm.listTargets(botId)
          // route 为平台原生路由 ID,选择目标无需知道,不出主机
          sendJson(res, 200, { targets: targets.map(({ targetId, name, kind }) => ({ targetId, name, kind })) })
        } catch (error) {
          const code = error && error.code ? error.code : 'delivery-failed'
          sendJson(res, IM_ERROR_STATUS[code] ?? 502, { error: code })
        }
      }),
    }), 'turn-notify im-targets route')

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/turn-notify/test-im',
      handler: gatedRoute('POST', async (req, res) => {
        const dshIm = ctx.get('dshIm')
        if (dshIm === undefined) {
          sendJson(res, 200, { ok: false, detail: 'dsh-im 未安装' })
          return
        }
        const targets = normalizeImTargets(readSettings(ctx, config).imTargets)
        if (targets.length === 0) {
          sendJson(res, 200, { ok: false, detail: '未配置投递目标' })
          return
        }
        // 点火测试与开关无关:显式验证通道连通,不受投递总开关压制
        // 逐目标结算,真实结果随响应返回,与 test-webhook 的不谎报原则一致
        const results = await Promise.all(targets.map(async ({ botId, targetId }) => {
          try {
            await dshIm.send(botId, targetId, buildTestUnit().text, { signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) })
            return { botId, targetId, ok: true, detail: 'sent' }
          } catch (error) {
            return { botId, targetId, ok: false, detail: error && error.code ? error.code : 'delivery-failed' }
          }
        }))
        sendJson(res, 200, { ok: results.every((item) => item.ok), results })
      }),
    }), 'turn-notify test-im route')
}
