// 工作目录解析:配置落盘与项目扫描跟随"当前 DSH 会话打开的工作区",不跟随进程启动目录。
//
// 事实来源(宿主 0.2.2-rc.5 类型与实现):
//   - 会话的 cwd 在创建期写进不可变的 SessionHeader.cwd(dsh-session/src/types.ts),
//     API 网关建会话时取所选工作区的路径(dsh-api-session-controller/src/commands.ts),
//     因此 header.cwd 就是"这个会话打开的工作区"。
//   - 当前会话 id:工具面从 ToolExecutionInput.agent.id 拿到(dsh-tools/src/contracts.ts),
//     再经内部请求头 x-dsh-session-id 传给 REST 面。REST 拿不到发起方会话时不猜:
//     多会话并存时"最近活跃"那条会顶替发起方的真实工作区,把 A 的配置写进 B 的目录。
//
// 解析链(逐级回落,任何一级拿到即止):
//   1. options.workspace —— 调用方显式指定(测试与多工位隔离);
//   2. env DSH_RUN_DASHBOARD_WORKSPACE —— 部署侧显式钉住;
//   3. 当前会话的 SessionHeader.cwd —— 主路径;
//   4. process.cwd() —— 兜底,必须告警说明落点与原因。
//
// workspaceRegistry.list()[0] 不是工作区真相(它是注册表顺序),已删除该路径。
import { env as processEnv } from 'node:process'

export const WORKSPACE_ENV = 'DSH_RUN_DASHBOARD_WORKSPACE'
export const WORKSPACE_SOURCES = Object.freeze({
  option: 'option',
  env: 'env',
  session: 'session',
  cwd: 'cwd',
})

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

// 会话语料是异步且要遍历持久层,不能每个请求都全量列。
// 缓存只在"同一调用方 + 同一会话口径"下成立,且带短寿命与失效钩子;
// 绝不像旧实现那样算一次就永久固定。
export const SESSION_CACHE_MS = 30 * 1000

/**
 * 建一个带失效条件的工作区解析器:缓存 `listSessions()` 的挑选结果,
 * 命中条件 = key 相同且未过期。任何一级失败都向下回落,不抛。
 * @param ctx - 宿主上下文;允许为 null(纯测试)
 * @param options - `{ option, env, cwd, logger, ttlMs, now }`
 */
export function createWorkspaceResolver(ctx, {
  option = null,
  env = processEnv,
  cwd = process.cwd(),
  logger = console,
  ttlMs = SESSION_CACHE_MS,
  now = () => Date.now(),
} = {}) {
  // key 含调用方身份:不同会话各自缓存,REST 面(None)与工具面(session:xxx)不互相污染
  let cached = null

  const resolve = async ({ sessionId = null } = {}) => {
    const asked = textOf(option)
    if (asked !== null) return { workspace: asked, source: WORKSPACE_SOURCES.option, reason: '插件配置显式指定', sessionId }
    const fromEnv = textOf(env?.[WORKSPACE_ENV])
    if (fromEnv !== null) return { workspace: fromEnv, source: WORKSPACE_SOURCES.env, reason: `${WORKSPACE_ENV} 显式指定`, sessionId }

    const key = sessionId ?? 'any'
    const stamp = now()
    if (cached !== null && cached.key === key && stamp - cached.at < ttlMs) return { ...cached.value }
    // 命中窗口外一律重算:会话可能已切换,工作区随会话变
    // 各级失败原因收在 notes 里,由兜底合成一条告警,不逐级刷屏
    const notes = []
    const fromSession = await sessionWorkspaceOf(ctx, sessionId, notes)
    let value
    if (fromSession !== null) {
      value = fromSession
    } else {
      // 兜底必须说清落点与原因
      const reason = notes.length === 0 ? '宿主未提供会话语料' : notes.join('; ')
      logger?.warn?.(`[run-dashboard] 取不到当前会话工作区(${reason}), 回落到进程启动目录 ${cwd}:配置与扫描都会落在这里, 请在插件配置 workspace 或 env ${WORKSPACE_ENV} 显式指定工程目录`)
      value = { workspace: cwd, source: WORKSPACE_SOURCES.cwd, reason }
    }
    cached = { key, at: stamp, value }
    return { ...value, sessionId }
  }

  return {
    resolve,
    // 会话切换/新会话时显式失效,不等 TTL
    invalidate() { cached = null },
  }
}

/**
 * 从会话语料里取工作区路径。失败原因追加进 notes(由调用方合成一条告警)。
 * @returns `{ workspace, source, reason }` 或 null(交给下一级兜底)
 */
async function sessionWorkspaceOf(ctx, sessionId, notes) {
  const get = typeof ctx?.get === 'function' ? (name) => ctx.get(name) : () => undefined
  let records
  try {
    const query = get('sessionQuery')
    if (typeof query?.listSessions !== 'function') {
      notes.push('宿主缺 sessionQuery.listSessions')
      return null
    }
    records = await query.listSessions()
  } catch (error) {
    notes.push(`读取会话列表失败 ${String(error && error.message || error)}`)
    return null
  }
  if (!Array.isArray(records) || records.length === 0) {
    notes.push('宿主没有可用会话记录')
    return null
  }

  // 有明确会话 id 就精确匹配;工具面走这条,不存在"猜最近一条"的歧义
  if (sessionId !== null) {
    const exact = records.find((record) => record?.header?.id === sessionId)
    if (exact === undefined) {
      notes.push(`会话 ${sessionId} 不在会话语料里`)
      return null
    }
    const path = textOf(exact.header?.cwd)
    if (path === null) {
      notes.push(`会话 ${sessionId} 没有记录 cwd(旧会话或异常创建)`)
      return null
    }
    return { workspace: path, source: WORKSPACE_SOURCES.session, reason: `当前会话 ${sessionId} 的 SessionHeader.cwd` }
  }

  // 没有发起方会话:不猜"最近哪条活跃会话"。多会话并存时它会顶替发起方的真实工作区,
  // 把 A 的配置写进 B 的目录(本机实测)。宁可回落并告警,也不静默用错目录
  const live = records.filter((record) => record?.live === true && textOf(record?.header?.cwd) !== null)
  if (live.length === 0) {
    notes.push('没有带 cwd 的活跃会话')
    return null
  }
  // 把候选会话标出来,排障时能直接看出"差一点就写错到哪"
  notes.push(`请求未指明发起会话, 当前带 cwd 的活跃会话: ${live.slice(0, 4).map((record) => `${record.header.id}=${textOf(record.header.cwd)}`).join(', ')}`)
  return null
}

/**
 * 一次性解析(测试与低频入口用)。长期存活的调用方应持有 createWorkspaceResolver。
 */
export async function resolveWorkspace(ctx, options = {}) {
  const resolver = createWorkspaceResolver(ctx, options)
  return await resolver.resolve(options)
}