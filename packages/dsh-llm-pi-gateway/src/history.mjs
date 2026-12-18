// 模型指纹检测的识别历史持久化:上次识别摘要按 provider/model 存在宿主
// storageDomain 的 llm_pi_gateway_fingerprint 域里(落盘在 $DSH_HOME/storages),
// 跨重启保留;前端每行只读该结果,不再写浏览器 localStorage。
// 存储从宿主存储域读取,不自己写文件;facility 缺失时降级空表(不阻塞装饰器)。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

/** 存储域:单表 summaries,键为 `<provider>/<model>`。 */
export const DOMAIN_NAME = 'llm_pi_gateway_fingerprint'
export const TABLE_NAME = 'summaries'

// 摘要只含展示所需字段,不存挑战全文;at 可空(老记录/异常路径)
const summarySchema = z.object({
  key: z.string(),
  failed: z.boolean(),
  verdict: z.string(),
  at: z.number().nullable(),
})

/** 历史记录域声明:名字只用小写字母数字下划线,版本 1。 */
export const historyDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_NAME]: domainTable(summarySchema),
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
  return { key, failed, verdict, at }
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
      ;(grouped[provider] ??= {})[key] = summary
    }
    return grouped
  }

  /** 写入一条摘要(整条替换,不合并);等待域就绪,失败抛给路由层。 */
  const putSummary = async (summary) => {
    const normalized = normalizeSummary(summary)
    if (normalized === null) throw new Error('摘要缺少 key')
    await ready
    if (table === null) throw new Error('指纹历史域不可用')
    await table.put(normalized.key, normalized)
    return normalized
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
    for (const summary of normalized) await table.put(summary.key, summary)
    return normalized
  }

  return {
    ready,
    snapshot,
    putSummary,
    putSummaries,
    async close() {
      await ready
      if (domainHandle !== null) await domainHandle.close()
    },
  }
}
