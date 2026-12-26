import { CHANGE_LIMIT } from './history.mjs'
import { sampleFingerprint } from './dubias.mjs'
import { interruptible } from './identify-run.mjs'

const MINUTE_MS = 60 * 1000
export const DIRECTORY_TIMEOUT_MS = 10 * 1000
const keyOf = row => `${row.provider}/${row.model}`

// 只串行化状态提交，不让上游阻塞停用操作。计时器、样本与请求均归本次启用所有。
export function createMonitor({ history, resolveCall, active, refresh, notify, sample = sampleFingerprint }) {
  const jobs = new Map()
  let closed = false
  let pending = Promise.resolve()
  function commit(fn) {
    const result = pending.then(fn)
    pending = result.catch(() => {})
    return result
  }

  function install(row, immediate) {
    const key = keyOf(row)
    jobs.get(key)?.stop()
    const controller = new AbortController()
    const job = {
      row, outputs: [], lastAt: null, error: null, timer: null,
      stop() { clearTimeout(job.timer); controller.abort() },
    }
    jobs.set(key, job)
    if (!row.enabled) return
    const interval = row.intervalMinutes * MINUTE_MS
    const schedule = delay => {
      clearTimeout(job.timer)
      job.timer = setTimeout(() => {
        if (controller.signal.aborted) return
        schedule(interval)
        // 冷加载参考库可能很慢；计费间隔以实际发问为准，而不是加载开始时间。
        if (!active.has(key)) void run(job, key, controller.signal, () => schedule(interval))
      }, delay)
      job.timer.unref?.()
    }
    schedule(immediate ? 0 : interval)
  }

  async function run(job, key, signal, onSend) {
    active.add(key)
    try {
      const { provider, model, reasoningEffort } = job.row
      const lookup = AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)])
      const route = await interruptible(resolveCall(provider, model), lookup)
      if (signal.aborted) return
      const result = route
        ? await sample({ provider, model, reasoningEffort }, route, job.outputs, signal, onSend)
        : { error: '模型路由不可用，下轮再试', outputs: job.outputs }
      await commit(async () => {
        if (signal.aborted) return
        job.outputs = result.outputs
        job.lastAt = Date.now()
        job.error = result.error ?? null
        const from = job.row.match
        const to = result.match
        const change = from && to && from.id !== to.id ? { at: job.lastAt, from, to } : null
        const next = {
          ...job.row, match: to ?? from, reasoningEffort: result.retry || reasoningEffort,
          ...(to && { matchedAt: job.lastAt, ttftMs: result.ttftMs ?? null, speed: result.speed ?? null }),
          changes: change ? [change, ...job.row.changes].slice(0, CHANGE_LIMIT) : job.row.changes,
        }
        if (change || (!from && to) || next.reasoningEffort !== reasoningEffort) {
          try { await history.putMonitor(next) } catch {
            job.error = '巡检结果保存失败，请检查宿主存储'
            return
          }
        }
        if (signal.aborted) return
        job.row = next
        if (change) {
          void Promise.resolve().then(() => notify({ provider, model, ...change })).catch(() => { /* 变更已记录 */ })
        }
      })
    } catch {
      job.lastAt = Date.now()
      job.error = '巡检失败，请检查路由和参考库'
    } finally {
      active.delete(key)
      if (!signal.aborted) refresh()
    }
  }

  return {
    restore() {
      for (const row of history.monitors()) if (!closed && !jobs.has(keyOf(row))) install(row, false)
    },
    snapshot: () => Array.from(jobs.values(), job => ({
      ...job.row, count: job.outputs.length, lastAt: job.lastAt, error: job.error,
    })),
    configure(config) {
      return commit(async () => {
        if (closed) throw new Error('巡检服务已关闭')
        const current = jobs.get(keyOf(config))?.row
        if (current?.enabled === config.enabled || (!current && !config.enabled)) return
        const next = config.enabled
          ? { ...config, match: null, matchedAt: null, ttftMs: null, speed: null, changes: current?.changes ?? [] }
          : { ...current, enabled: false }
        await history.putMonitor(next)
        if (closed) return
        install(next, next.enabled)
        refresh()
      })
    },
    dispose() {
      closed = true
      for (const job of jobs.values()) job.stop()
      jobs.clear()
      return pending
    },
  }
}
