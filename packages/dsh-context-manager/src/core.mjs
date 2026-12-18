// 纯逻辑层:历史输入提取/聚合、subagent 排除、fork 锚点与错误文案。
// 全部为无副作用纯函数,host 与测试共用。

// 历史输入回溯参数:host 聚合路由使用(client 单文件自包含不经此,展示侧另行内联)。
// 范围按 ←/→ 切换序排列:索引 0 为常用提示词(个人收藏),索引 1 为当前会话
// (浮层默认落点),→ 向更大范围,← 返回收藏
// 对齐 = 后台解压范围内会话产物与持久缓存合并;两次对齐最小间隔防持续解压。
// 解压是 CPU 操作:启动零解压(历史直接读磁盘缓存),全量对齐延迟 STARTUP_DELAY
// 再跑、只回溯最近 STARTUP_SCAN 个会话;超 MAX_ARTIFACT 的巨产物跳过——
// 上限防的是解压耗时与事件对象内存峰值失控,非阻塞主循环;跳过线按宿主版本
// 黑名单取值(见 isLegacyDecompressHost),对齐中连续解压占用超 SLICE 即让出 YIELD。
// 运行中会话(当前会话)提取结果只保留内存不落盘——产物持续变化,落盘指纹立即失效
// 扫描窗口按主会话计(subagent 已排除):放宽到与启动回溯一致——extracts 指纹
// 缓存使扩大窗口的持续成本仅限新会话的一次性解压,产物未变的会话零解压
export const HISTORY_SESSION_SCAN_LIMIT = 100
export const HISTORY_INPUT_LIMIT = 200
export const HISTORY_INPUT_MAX_CHARS = 20 * 1000
export const HISTORY_SCOPES = ['prompts', 'session', 'workspace', 'global']
export const HISTORY_PROMPTS_MAX = 100
// 提取器输出格式版本:升级即令全部 extracts 指纹缓存失效重解压(自愈补齐新格式条目);
// 已知边界——超 MAX_ARTIFACT 的巨产物会话对齐时直接跳过,其旧版条目不随升级补齐
export const HISTORY_EXTRACT_VERSION = 3
export const HISTORY_ALIGN_THROTTLE_MS = 30 * 1000
export const HISTORY_STARTUP_DELAY_MS = 30 * 1000
export const HISTORY_STARTUP_SCAN_LIMIT = 100
export const HISTORY_ALIGN_SLICE_MS = 200
export const HISTORY_ALIGN_YIELD_MS = 100
// 巨产物跳过线(压缩字节数):现役最大产物约 3.5MiB。新解压线 16MiB 留 4 倍余量,
// 超线产物解压后可达数百 MB(压缩比约 1:3.4,事件对象再放大),内存峰值失控;
// 旧解压线 8MiB 面向 0.1.1/0.1.2 黑名单宿主——其解压实现尚无周期让出,从严
export const HISTORY_ALIGN_MODERN_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
export const HISTORY_ALIGN_LEGACY_MAX_ARTIFACT_BYTES = 8 * 1024 * 1024
// 与官方 semver 语义对齐的宽松校验:黑名单判定只取主/次/修订号,prerelease 无关
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/
// 旧解压实现黑名单:仅 0.1.1 与 0.1.2 系列(含各 prerelease);0.1.5 实测
// readZstdPrefix 逐帧解压 + 周期让出。版本非法/缺失按黑名单保守回退旧线
export function isLegacyDecompressHost(version) {
  const match = SEMVER_PATTERN.exec(typeof version === 'string' ? version.trim() : '')
  if (!match) return true
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major === 0 && minor === 1 && (patch === 1 || patch === 2)
}
export function maxArtifactBytesForHost(version) {
  return isLegacyDecompressHost(version) ? HISTORY_ALIGN_LEGACY_MAX_ARTIFACT_BYTES : HISTORY_ALIGN_MODERN_MAX_ARTIFACT_BYTES
}
// 会话范围路由触发焦点对齐后就地等待的时限:首条数据可见预算(3s)内
// 留出解压+读盘份额,超时改走轮询流式补齐
export const HISTORY_FOCUS_WAIT_MS = 2 * 1000

/** 运行中判定:agent 注册表 status 为 running 即运行中。 */
export function isSessionRunning({ agents, sessionId }) {
  const entry = agents ? agents.get(sessionId) : undefined
  return Boolean(entry && entry.status === 'running')
}

/**
 * 从会话事件流提取人类输入:user/message(来源为用户本人,文本块按行拼接)与
 * command/run(斜杠命令,重组为 /name+args;args 是命令名后 verbatim rawInput,
 * 含分隔空白,recordInput: false 的命令无 args 产出裸命令名)。
 * 图片/文件附件块与文本块一起成条:用户带附件请求(纯图/纯文件/图文混合)也是
 * 历史输入;无附件也无文本的空白消息仍跳过。工具结果回填与插件注入不产出。
 * @param events - readSession 返回的原始事件数组
 * @returns 条目 { text, at, attachmentCount },时间取事件时间;无附件不携带附件数
 */
export function extractUserInputs(events) {
  const entries = []
  for (const event of events || []) {
    if (!event) continue
    if (event.type === 'command/run') {
      const data = event.data
      if (!data || !data.source || data.source.kind !== 'user' || typeof data.name !== 'string' || data.name === '') continue
      entries.push({ text: '/' + data.name + (typeof data.args === 'string' ? data.args : ''), at: event.time })
      continue
    }
    if (event.type !== 'user/message') continue
    const message = event.data
    if (!message || !message.source || message.source.kind !== 'user') continue
    const content = message.content || []
    const text = content
      .filter((block) => block && block.type === 'text' && block.text !== '')
      .map((block) => block.text)
      .join('\n')
    const attachmentCount = content
      .filter((block) => block && (block.type === 'image' || block.type === 'file'))
      .length
    if (text.trim() === '' && attachmentCount === 0) continue
    entries.push({ text, at: event.time, ...(attachmentCount > 0 ? { attachmentCount } : {}) })
  }
  return entries
}

/** 历史输入聚合:精确文本去重保留最新时间,时间倒序,截 limit 条,单条截 maxChars 字符。
 * 条目可携带 sid(来源会话)用于 session 范围过滤,聚合时原样保留。
 * 首条保护:被 limit 挤出时,每个来源会话在去重后集合中的最早条目仍保留——
 * 会话开场提示词是最有复用价值也最旧的一批,时间倒序截断总会先挤掉它们;
 * 保护在去重后集合上计算,文本已被更新的会话复用时不再按旧会话重复追加。
 * 保护对输入里出现的每个 sid 无条件生效,故调用方必须先把已删除会话与子会话的
 * 条目从输入里剔除(host 半区批量对齐按会话清单做),否则已删除会话的开场提示词
 * 永远挤不掉。 */
function historyEntryKey(entry) {
  return entry.text === '' && entry.attachmentCount > 0
    ? '\u0000' + entry.attachmentCount + '\u0000' + entry.at
    : entry.text
}

export function aggregateInputs(entries, { limit, maxChars }) {
  const latestByText = new Map()
  for (const entry of entries || []) {
    // 纯附件条目 text 为空,按附件数+时间区分,避免不同图片/文件请求被合并成一条
    const key = historyEntryKey(entry)
    const known = latestByText.get(key)
    if (known === undefined || entry.at > known.at) latestByText.set(key, entry)
  }
  const earliestBySid = new Map()
  for (const entry of latestByText.values()) {
    if (entry.sid === undefined) continue
    const known = earliestBySid.get(entry.sid)
    if (known === undefined || entry.at < known.at) earliestBySid.set(entry.sid, entry)
  }
  const kept = [...latestByText.values()].sort((left, right) => right.at - left.at).slice(0, limit)
  const keptTexts = new Set(kept.map((entry) => historyEntryKey(entry)))
  for (const first of earliestBySid.values()) {
    if (!keptTexts.has(historyEntryKey(first))) kept.push(first)
  }
  return kept
    .sort((left, right) => right.at - left.at)
    .map((entry) => ({
      text: entry.text.slice(0, maxChars),
      at: entry.at,
      ...(entry.sid !== undefined ? { sid: entry.sid } : {}),
      ...(entry.attachmentCount > 0 ? { attachmentCount: entry.attachmentCount } : {}),
    }))
}

/**
 * 历史浮层搜索:查询词去首尾空白后按不区分大小写子串匹配条目文本,
 * 空查询原样返回全量。client.js 有镜像实现(单文件自包含无法跨文件 require),
 * 修改需两处同步。
 */
export function filterHistoryInputs(entries, query) {
  const list = Array.isArray(entries) ? entries : []
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return list
  return list.filter((entry) => {
    const text = String((entry && entry.text) ?? '')
    if (text.toLowerCase().includes(needle)) return true
    return entry && entry.attachmentCount > 0 && needle === '附件'
  })
}

// ── 常用提示词:自定义顺序(拖动排序的持久化与投影) ──

/**
 * 按给定文本顺序重排收藏条目(数组顺序即用户自定义顺序的权威)。
 * 未提及条目按原相对序保留在尾部——另一窗口新增而本端未知的条目不得被顺序提交丢掉;
 * 文本列表中的未知文本忽略,重复文本只认首个位置,故同顺序重放幂等。
 * @param items - prompts.json 归一化后的条目 { text, at }
 * @param texts - 用户拖动后的文本顺序
 */
export function reorderPrompts(items, texts) {
  const list = Array.isArray(items) ? items : []
  const order = Array.isArray(texts) ? texts : []
  const ranked = []
  const placed = new Set()
  const seen = new Set()
  for (const text of order) {
    if (typeof text !== 'string' || seen.has(text)) continue
    seen.add(text)
    const index = list.findIndex((item) => item && item.text === text)
    if (index < 0) continue
    placed.add(index)
    ranked.push(list[index])
  }
  // 未提及与非首次出现的重复条目按原相对序保尾,不因顺序提交丢条目
  return ranked.concat(list.filter((item, index) => !placed.has(index)))
}

/**
 * 收藏范围投影:保持文件顺序(自定义顺序即权威,不按收藏时间重排),
 * 单条截 maxChars 字符,超出上限裁尾部。
 */
export function promptsToInputs(items, { maxChars }) {
  const list = Array.isArray(items) ? items : []
  return list
    .filter((item) => item && typeof item.text === 'string' && item.text !== '')
    .slice(0, HISTORY_PROMPTS_MAX)
    .map((item) => ({ text: item.text.slice(0, maxChars), at: item.at }))
}

/**
 * 收藏超限裁剪:保留收藏时间最新的 max 条,超出部分一次删净(手改/旧文件可能超出很多)。
 * 顺序是用户自定义的,保留条目原序不变;at 相同时删更靠后的——unshift 插入使尾部才是更早的收藏。
 */
export function trimPrompts(items, max) {
  const list = Array.isArray(items) ? items : []
  if (list.length <= max) return list
  const dropped = new Set(
    list
      .map((item, index) => ({ index, at: item && typeof item.at === 'number' ? item.at : 0 }))
      .sort((a, b) => (a.at - b.at) || (b.index - a.index))
      .slice(0, list.length - max)
      .map((entry) => entry.index),
  )
  return list.filter((item, index) => !dropped.has(index))
}

/**
 * 重命名收藏条目:原位替换文本,位置与收藏时间不变(顺序是用户自定义的,重命名不得置顶)。
 * to 为空即删除该条;目标文本已被其它条目占用时合并到既有条目,不留重复文本。
 * @returns {{ items, result: 'renamed'|'removed'|'merged'|'missing'|'unchanged' }}
 */
export function renamePromptItem(items, from, to) {
  const list = Array.isArray(items) ? items : []
  const index = list.findIndex((item) => item && item.text === from)
  if (index < 0) return { items: list, result: 'missing' }
  if (to === from) return { items: list, result: 'unchanged' }
  if (to === '') {
    const removed = list.slice()
    removed.splice(index, 1)
    return { items: removed, result: 'removed' }
  }
  const taken = list.findIndex((item, at) => at !== index && item && item.text === to)
  if (taken >= 0) {
    const merged = list.slice()
    merged.splice(index, 1)
    return { items: merged, result: 'merged' }
  }
  const renamed = list.slice()
  renamed[index] = { text: to, at: list[index].at }
  return { items: renamed, result: 'renamed' }
}

// ── 对话 fork:锚点解析与错误文案(client 注入层消费的纯函数) ──

/**
 * fork 错误文案映射:宿主 RemoteError code → 用户可读中文。
 * @param code - SessionForkError 携带的 rpcError code,未知 code 原样透出
 */
export function forkFailureText(code) {
  if (code === 'session/fork-unavailable') return '该轮尚未完成,不可分叉'
  if (code === 'session/workspace-attach-failed') return '分叉成功,但挂载到工作区失败'
  return '分叉失败: ' + String(code ?? '未知错误')
}

/**
 * 从一条 user/message 事件提取重试文本:仅来源为用户本人,文本块按行拼接;
 * 空白或无文本块(纯图片等)返回 null——无法回填重试的轮不提供分叉按钮。
 * client.js 有镜像实现(单文件自包含无法跨文件 require),修改需两处同步。
 * @param data - user/message 事件 data(UserMessage 形状)
 */
export function forkRetryText(data) {
  const message = data && typeof data === 'object' ? data : {}
  if (!message.source || message.source.kind !== 'user') return null
  const text = (Array.isArray(message.content) ? message.content : [])
    .filter((block) => block && block.type === 'text' && block.text !== '')
    .map((block) => block.text)
    .join('\n')
  return text.trim() === '' ? null : text
}
