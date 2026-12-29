// 模型指纹检测的识别历史持久化:上次识别摘要按 provider/model 存在宿主
// storageDomain 的 llm_pi_gateway_fingerprint 域里(落盘在 $DSH_HOME/storages),
// 跨重启保留;前端每行只读该结果,不再写浏览器 localStorage。
// 存储从宿主存储域读取,不自己写文件;facility 缺失时降级空表(不阻塞装饰器)。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { IM_TARGETS_MAX, defaultNotify, normalizeNotify, validateNotifyPatch } from './notify.mjs'

/** 手动摘要和巡检状态分表，均以 `<provider>/<model>` 为键。 */
export const DOMAIN_NAME = 'llm_pi_gateway_fingerprint'
export const TABLE_NAME = 'summaries'
export const CHANGE_LIMIT = 100
const MONITORS = 'monitors'
export const NOTIFY_TABLE = 'notify'
export const NOTIFY_KEY = 'config'
const id = z.string().min(1).refine(value => value.trim() === value && !value.includes('\0'))
export const MIN_INTERVAL_SECONDS = 10
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_DAY = 24 * 60 * SECONDS_PER_MINUTE
export const MAX_INTERVAL_SECONDS = SECONDS_PER_DAY
export const DEFAULT_INTERVAL_SECONDS = SECONDS_PER_MINUTE
export const monitorConfig = z.object({
  provider: id.refine(value => !value.includes('/')),
  model: id,
  enabled: z.boolean(),
  intervalSeconds: z.number().int().min(MIN_INTERVAL_SECONDS).max(MAX_INTERVAL_SECONDS).default(DEFAULT_INTERVAL_SECONDS),
  reasoningEffort: z.enum(['off', 'low']).default('off'),
})
const match = z.object({ id: z.string().min(1), name: z.string(), probability: z.number().min(0).max(1).nullable() })
const metric = z.number().finite().nonnegative().nullable().optional()
// 只验证过的路由不是停用项；旧巡检行缺少资格时不得恢复调度。
const verification = monitorConfig.pick({ provider: true, model: true }).extend({ verified: z.boolean() }).strict()
const monitorSchema = monitorConfig.extend({
  verified: z.boolean().optional(),
  match: match.nullable(),
  matchedAt: metric, ttftMs: metric, speed: metric,
  changes: z.array(z.object({ at: z.number(), from: match, to: match })).max(CHANGE_LIMIT),
}).or(verification)

// 摘要只含展示所需字段,不存挑战全文;at 可空(老记录/异常路径)
const summarySchema = z.object({
  key: z.string(),
  failed: z.boolean(),
  verdict: z.string(),
  at: z.number().nullable(),
  match: match.nullable().optional(), matchedAt: metric, ttftMs: metric, speed: metric,
})

// 外部推送配置:webhook 地址与 dsh-im 目标列表,全局单行。
const notifySchema = z.object({
  webhookUrl: z.string(),
  imTargets: z.array(z.object({ botId: z.string(), targetId: z.string() })).max(IM_TARGETS_MAX),
})

/** 历史记录域声明:名字只用小写字母数字下划线,版本 1。 */
export const historyDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_NAME]: domainTable(summarySchema),
    [MONITORS]: domainTable(monitorSchema),
    [NOTIFY_TABLE]: domainTable(notifySchema),
  },
})

// 单条摘要形状:与前端 summaryOf 输出同构,按 provider 分组返回
function normalizeSummary(value) {
  if (value === null || typeof value !== 'object') return null
  const key = typeof value.key === 'string' ? value.key : ''
  if (key.length === 0) return null
  const failed = value.failed === true
  const verdict = typeof value.verdict === 'string' ? value.verdict : ''
  const at = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : null
  return summarySchema.parse({ ...value, key, failed, verdict, at })
}

/** 路由键 `<provider>/<model>` 的 provider 部分(第一个斜杠前)。 */
const providerOf = (rowKey) => {
  const slash = rowKey.indexOf('/')
  return slash === -1 ? rowKey : rowKey.slice(0, slash)
}

/**
 * 打开历史域并返回读写句柄;facility 缺失时返回空实现(内存写、读空)。
 * @param {object} [facility] ctx.storageDomain
 */
export function createHistoryStore(facility) {
  const open = typeof facility?.open === 'function'
    ? Promise.resolve(facility.open(historyDomain)).catch((error) => {
      // 域打开失败不拖垮装饰器;路由按空表服务,写入告警后丢弃
      console.warn(`llm-pi-gateway: 指纹历史域打开失败,降级不持久化: ${error instanceof Error ? error.message : String(error)}`)
      return null
    })
    : Promise.resolve(null)
  let table = null
  let domainHandle = null
  const ready = open.then((domain) => {
    if (domain !== null) {
      domainHandle = domain
      table = domain.table(TABLE_NAME)
    }
  })

  /** 摘要按 provider 分组:返回 { [provider]: { [key]: summary } }。 */
  const snapshot = () => {
    const grouped = {}
    if (table === null) return grouped
    for (const [key, value] of table.entries()) {
      const summary = normalizeSummary(value)
      if (summary === null) continue
      const provider = providerOf(key)
      if (!Object.hasOwn(grouped, provider)) Object.defineProperty(grouped, provider, { value: {}, enumerable: true })
      grouped[provider][key] = summary
    }
    return grouped
  }

  // 上次尝试可失败；跨站对比仍应使用原匹配及原时间，而非本轮错误时间。
  let pending = Promise.resolve()
  function save(row) {
    // 宿主只串行化 put，必须把合并所依赖的 get 也放进同一队列。
    const write = pending.then(async () => {
      const last = table.get(row.key)
      const prior = last?.matchedAt ?? last?.at
      if (last?.match && !row.failed && row.match && prior > row.at) return last
      const value = last?.match && row.failed ? {
        ...row, match: last.match, matchedAt: prior,
        ttftMs: last.ttftMs ?? null, speed: last.speed ?? null,
      } : row
      await table.put(value.key, value)
      return value
    })
    pending = write.catch(() => {})
    return write
  }

  /** 写入一条摘要，等待域就绪，失败抛给路由层。 */
  const putSummary = async (summary) => {
    const normalized = normalizeSummary(summary)
    if (normalized === null) throw new Error('摘要缺少 key')
    await ready
    if (table === null) throw new Error('指纹历史域不可用')
    return save(normalized)
  }

  /** 批量写入摘要:逐条 put,失败即停(域写链串行)。 */
  const putSummaries = async (items) => {
    const normalized = []
    for (const item of items) {
      const summary = normalizeSummary(item)
      if (summary === null) throw new Error('摘要缺少 key')
      normalized.push(summary)
    }
    await ready
    if (table === null) throw new Error('指纹历史域不可用')
    for (const summary of normalized) await save(summary)
    return normalized
  }

  // 外部推送配置:域不可用时读返回空配置;写经串行链合并,失败抛给路由层。
  const notify = () => {
    if (domainHandle === null) return defaultNotify()
    try {
      return normalizeNotify(domainHandle.table(NOTIFY_TABLE).get(NOTIFY_KEY))
    } catch {
      return defaultNotify()
    }
  }
  let notifyWrite = Promise.resolve()
  function patchNotify(patch) {
    const verdict = validateNotifyPatch(patch)
    const run = notifyWrite.then(async () => {
      await ready
      if (domainHandle === null) throw new Error('通知配置存储不可用')
      if (!verdict.ok) throw new Error(verdict.reason)
      const table = domainHandle.table(NOTIFY_TABLE)
      const next = normalizeNotify({ ...normalizeNotify(table.get(NOTIFY_KEY)), ...verdict.patch })
      await table.put(NOTIFY_KEY, next)
      return next
    })
    notifyWrite = run.catch(() => {})
    return run
  }

  return {
    ready,
    snapshot,
    monitors: () => domainHandle ? Array.from(domainHandle.table(MONITORS).entries(), ([, row]) => row) : [],
    notify,
    patchNotify,
    async putMonitor(value) {
      await ready
      if (!domainHandle) throw new Error('巡检存储不可用')
      const row = monitorSchema.parse(value)
      await domainHandle.table(MONITORS).put(`${row.provider}/${row.model}`, row)
    },
    putSummary,
    putSummaries,
    async close() {
      await ready
      await pending
      await notifyWrite
      if (domainHandle !== null) await domainHandle.close()
    },
  }
}
