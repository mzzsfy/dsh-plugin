import { createHash, createHmac, randomBytes } from 'node:crypto'
import { domainSpec, initialControl, controlSchema, storedNormalizationCount } from './schemas.mjs'
import { createMemoryCache } from './memory-cache.mjs'
import { fail, StockError } from './market-model.mjs'
const DAY = 24 * 60 * 60 * 1000, RECEIPT_LIMIT = 256
// 目录/日历条数很少, 给独立小池: 与 K 线共用一个淘汰池时会被几十节 K 线挤掉, 挤掉后又要重新拉目录
// 分时当日缓存也走独立池: 它按天增长(每只票一条), 混进 K 线池会把 K 线挤掉
const CATALOG_CACHE_LIMIT = 64, KLINE_CACHE_LIMIT = 512, TREND_CACHE_LIMIT = 128
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export async function openState(storageDomain, changed = () => {}, now = Date.now) {
  // 只有控制记录落盘; 派生数据放内存, 所以打开失败只可能是这一个文件
  // schema 在读入时归一旧字段与 URL 明文, 应用层无法再区分"读到的值原本是否合法"; 用计数差值判断,
  // 归一过的记录当场回写, 不必等下一次无关写操作才把明文从磁盘清掉。
  const normalizationBaseline = storedNormalizationCount()
  const domain = await storageDomain.open(domainSpec)
  const table = domain.table('control')
  const logTable = domain.table('request_log')
  // 请求日志: 内存里保留当前内容供快照直接读, 变更后异步落盘。
  // 内存先行是必须的 —— 快照读取不能等磁盘; 落盘失败只丢日志, 不影响任何行情路径
  const requestLogs = new Map()
  for (const [key, rows] of logTable.entries()) {
    if (Array.isArray(rows) && rows.length) requestLogs.set(key, rows)
  }
  let logWrite = Promise.resolve()
  const saveRequestLog = (instanceId, rows) => {
    if (rows.length) requestLogs.set(instanceId, rows)
    else requestLogs.delete(instanceId)
    // 串行化: 同一实例连续多次写入时, 后写必须晚于前写落盘, 否则旧内容会覆盖新内容
    logWrite = logWrite.then(() => rows.length ? logTable.put(instanceId, rows) : logTable.delete(instanceId)).catch(() => {})
  }
  try {
    if (!table.get('root')) await table.put('root', initialControl())
    else if (storedNormalizationCount() !== normalizationBaseline) await table.put('root', table.get('root'))
  } catch (e) { await Promise.allSettled([domain.close()]); throw e }
  const cache = createMemoryCache({ limit: CATALOG_CACHE_LIMIT }), klineCache = createMemoryCache({ limit: KLINE_CACHE_LIMIT }), trendCache = createMemoryCache({ limit: TREND_CACHE_LIMIT })
  let tail = Promise.resolve(), stopped = false
  // 读侧按版本记忆化: 控制记录只在 mutate 里整体替换, 同一版本读出来的内容恒定,
  // 每次深拷贝会把"每标的取一次配置"的热路径变成每秒数毫秒的开销。
  // 返回的对象深冻结: 读侧原地改会在严格模式下直接抛错, 而不是悄悄污染共享快照。
  const deepFreeze = value => {
    if (value && typeof value === 'object') { for (const child of Object.values(value)) deepFreeze(child); Object.freeze(value) }
    return value
  }
  // 缓存键同时看两个版本: 路由换代也会改变读到的语义, 只认 revision 会漏掉只改路由版本的写入
  const versionOf = root => `${root.revision}:${root.routingRevision}`
  let snapshot = null, snapshotVersion = ''
  const current = () => {
    const root = table.get('root'), version = versionOf(root)
    if (version !== snapshotVersion) { snapshot = deepFreeze(structuredClone(root)); snapshotVersion = version }
    return snapshot
  }
  const recorded = id => table.get('root').operations.find(o => o.id === id && now() - o.at < DAY)
  // 控制写的提交记录与数据同事务；凭据跨宿主存储，不能把插件台账当作其提交证明。
  const pending = new Map(), recent = new Map(), receiptKey = randomBytes(32)
  const publicResult = result => result.ref !== undefined ? { ref: result.ref, present: result.present } : { revision: result.revision, unchanged: result.unchanged }
  const receipt = id => {
    const committed = recorded(id)
    if (committed) return { status: 'committed', result: publicResult(committed.result) }
    if (pending.has(id)) return { status: 'pending' }
    const last = recent.get(id)
    return last && now() - last.at < DAY ? last.outcome : { status: 'unknown' }
  }
  return {
    get: () => current(),
    operation: operationId => ({ operationId, ...structuredClone(receipt(operationId)) }),
    async accept(operation, run) {
      if (stopped) fail('STOPPED', '股票工具已停止', 503)
      const { operationId: id, action, payload } = operation
      const hash = action === 'credential' ? createHmac('sha256', receiptKey).update(JSON.stringify(payload)).digest('hex') : digest({ action, payload })
      const committed = recorded(id), prior = pending.get(id) || recent.get(id)
      if (committed || prior && (pending.has(id) || now() - prior.at < DAY)) {
        if ((committed || prior).hash !== hash) fail('OPERATION_REUSED', '操作标识已用于其他请求', 409)
        if (committed) return structuredClone(committed.result)
        if (prior.job) return prior.job
        if (prior.error) throw prior.error
        return structuredClone(prior.outcome.result)
      }
      const task = Promise.withResolvers()
      const job = task.promise.then(result => {
        if (!recorded(id)) remember({ outcome: { status: 'committed', result: publicResult(result) } })
        return result
      }, cause => {
        // 提交后的通知失败不撤销提交；所有并发重试与首个调用共享最终裁决。
        const stored = recorded(id)
        if (stored) return structuredClone(stored.result)
        const error = cause instanceof StockError ? cause : new StockError('INVALID_REQUEST', '股票工具写入失败', cause?.name === 'ZodError' ? 400 : 500)
        remember({ error, outcome: { status: error.code === 'CREDENTIAL_OUTCOME_UNKNOWN' ? 'unknown' : 'failed', error: { code: error.code, message: error.message } } })
        throw error
      }).finally(() => pending.delete(id))
      function remember(entry) {
        recent.set(id, { ...entry, hash, at: now() })
        if (recent.size > RECEIPT_LIMIT) recent.delete(recent.keys().next().value)
      }
      pending.set(id, { hash, job })
      try { task.resolve(run()) } catch (cause) { task.reject(cause) }
      return job
    },
    drain: () => Promise.allSettled([...pending.values()].map(item => item.job)),
    cache, klineCache, trendCache, requestLogs, saveRequestLog,
    flushRequestLogs: () => logWrite,
    replay(operation) {
      const prior = recorded(operation.operationId)
      if (!prior) return null
      if (prior.hash !== digest({ action: operation.action, payload: operation.payload })) fail('OPERATION_REUSED', '操作标识已用于其他请求', 409)
      return structuredClone(prior.result)
    },
    mutate(operation, transform) {
      if (stopped) return Promise.reject(new StockError('STOPPED', '股票工具已停止', 503))
      const run = async () => {
        const current = table.get('root'), hash = digest({ action: operation.action, payload: operation.payload })
        const existing = current.operations.find(o => o.id === operation.operationId && now() - o.at < DAY)
        if (existing) {
          if (existing.hash !== hash) fail('OPERATION_REUSED', '操作标识已用于其他请求', 409)
          return structuredClone(existing.result)
        }
        if (operation.expectedRevision !== current.revision) fail('REVISION_CONFLICT', '数据已被其他页面修改，请重新确认', 409, { revision: current.revision })
        const next = transform(structuredClone(current))
        if (!next || JSON.stringify(next) === JSON.stringify(current)) return { revision: current.revision, unchanged: true }
        next.revision = current.revision + 1
        const result = { revision: next.revision, unchanged: false, ...(next.operationResult || {}) }
        delete next.operationResult
        next.operations = [...current.operations.filter(o => now() - o.at < DAY), { id: operation.operationId, hash, at: now(), result, action: operation.action }].slice(-RECEIPT_LIMIT)
        try { controlSchema.parse(next) } catch (e) { fail('INVARIANT_VIOLATION', '写入结果违反内部不变式', 500, { cause: e }) }
        try {
          await table.update('root', stored => {
            if (stored.revision !== current.revision) fail('REVISION_CONFLICT', '数据版本已变化', 409)
            return next
          })
        } catch (e) {
          if (e.code === 'REVISION_CONFLICT') throw e
          fail('STORAGE_WRITE_FAILED', '保存失败，原数据未更改', 503)
        }
        changed()
        return result
      }
      const job = tail.then(run); tail = job.catch(() => {}); return job
    },
    async close() {
      stopped = true
      await tail
      // 日志是异步写的: 不等它排空就关域, 最后几条会丢, 而那几条往往正是重启前的问题现场
      await logWrite
      await domain.close()
    },
  }
}
