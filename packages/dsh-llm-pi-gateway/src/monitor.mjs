import { CHANGE_LIMIT } from './history.mjs'
import { sampleFingerprint } from './dubias.mjs'
import { interruptible } from './identify-run.mjs'

const MINUTE_MS = 60 * 1000
// 限制批量识别后尚未开启巡检的原始回答占用。淘汰窗口不撤销资格。
const MAX_PENDING_WINDOWS = 64
export const DIRECTORY_TIMEOUT_MS = 10 * 1000
const keyOf = row => `${row.provider}/${row.model}`
export const VERIFY_FIRST = '请先手动识别该渠道的此模型，完整验证通过后再开启巡检'
export const INTERVAL_UNAVAILABLE = '仅可修改已开启且验证通过的巡检间隔，请刷新后重试'

// 只串行化状态提交，不让上游阻塞停用操作。计时器、样本与请求均归本次启用所有。
export function createMonitor({ history, resolveCall, active, refresh, notify, sample = sampleFingerprint }) {
  const jobs = new Map()
  const windows = new Map()
  const verified = new Set()
  const revoking = new Set()
  let closed = false
  let pending = Promise.resolve()
  function commit(fn) {
    const result = pending.then(fn)
    pending = result.catch(() => {})
    return result
  }

  // 资格与任务分开管理，落盘时才合并；巡检采样和停用不能写回过期资格。
  const save = row => history.putMonitor({ ...row, verified: verified.has(keyOf(row)) })
  const canEnable = key => verified.has(key) && !active.has(key)

  function install(row, immediate, seed) {
    const key = keyOf(row)
    jobs.get(key)?.stop()
    const controller = new AbortController()
    const job = {
      row, outputs: seed?.outputs ?? [], lastAt: seed?.at ?? null, error: null, timer: null,
      stop() { clearTimeout(job.timer); controller.abort() },
    }
    jobs.set(key, job)
    if (!row.enabled) return
    function schedule(delay = job.row.intervalMinutes * MINUTE_MS) {
      if (controller.signal.aborted) return
      clearTimeout(job.timer)
      job.timer = setTimeout(() => {
        if (controller.signal.aborted) return
        schedule()
        // 冷加载参考库可能很慢；计费间隔以实际发问为准，而不是加载开始时间。
        if (!active.has(key)) void run(job, key, controller.signal, schedule)
      }, delay)
      job.timer.unref?.()
    }
    job.schedule = schedule
    schedule(immediate && !seed ? 0 : undefined)
  }

  function scoredRow(row, result, at) {
    const from = row.match, to = result.match
    const change = from && to && from.id !== to.id ? { at, from, to } : null
    return {
      ...row, match: to ?? from, reasoningEffort: result.retry || row.reasoningEffort,
      ...(to && { matchedAt: at, ttftMs: result.ttftMs ?? null, speed: result.speed ?? null }),
      changes: change ? [change, ...row.changes].slice(0, CHANGE_LIMIT) : row.changes,
    }
  }

  function updateRow(job, next) {
    const changed = job.row.changes !== next.changes
    job.row = next
    if (changed) {
      const { provider, model } = next
      void Promise.resolve().then(() => notify({ provider, model, ...next.changes[0] })).catch(() => { /* 变更已记录 */ })
    }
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
        const next = scoredRow(job.row, result, job.lastAt)
        if (next.match?.id !== job.row.match?.id || next.reasoningEffort !== reasoningEffort) {
          try { await save(next) } catch {
            job.error = '巡检结果保存失败，请检查宿主存储'
            return
          }
        }
        if (signal.aborted) return
        updateRow(job, next)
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
      for (const { verified: passed, ...row } of history.monitors()) {
        const key = keyOf(row)
        if (closed || jobs.has(key)) continue
        if (passed === true) verified.add(key)
        if (row.enabled === undefined) continue
        if (row.enabled && !verified.has(key)) {
          row.enabled = false
          // 即使写回失败，重启仍会按缺少资格处理；复测也只能保存停用状态。
          void commit(() => save(row))
        }
        install(row, false)
      }
    },
    verified: () => [...verified],
    refresh() { if (!closed) refresh() },
    canEnable,
    // 停用项仍保留任务记录；恢复沿用原路由，不因当前目录缺失而拒绝。
    hasTask(provider, model) { return jobs.has(`${provider}/${model}`) },
    verify({ provider, model }, passed, signal, seed) {
      const key = `${provider}/${model}`
      return commit(async () => {
        if (closed || signal?.aborted) return false
        if (verified.has(key) === passed && !revoking.has(key) && !seed) return passed
        const job = jobs.get(key)
        const row = job?.row ?? { provider, model }
        windows.delete(key)
        verified.delete(key)
        if (passed) {
          const at = Date.now()
          const next = seed && row.enabled ? scoredRow(row, seed, at) : row
          try { await history.putMonitor({ ...next, verified: true }) }
          catch { return false }
          if (!closed && !signal?.aborted) {
            verified.add(key)
            if (seed && row.enabled) {
              job.outputs = seed.outputs
              job.lastAt = at
              job.error = null
              updateRow(job, next)
            } else if (seed) {
              if (windows.size >= MAX_PENDING_WINDOWS) windows.delete(windows.keys().next().value)
              windows.set(key, { ...seed, at })
            }
          }
        }
        // 复测或授予写入中断都要清除旧凭据。失败时保留待撤销标记，下次复测先重试。
        if (!verified.has(key)) {
          revoking.add(key)
          try { await save(row) }
          catch {
            if (!closed) refresh()
            throw new Error('无法撤销旧验证')
          }
          revoking.delete(key)
        }
        if (!closed) refresh()
        return verified.has(key)
      })
    },
    snapshot: () => Array.from(jobs.values(), job => ({
      ...job.row, count: job.outputs.length, lastAt: job.lastAt, error: job.error,
    })),
    async configure(config) {
      const key = keyOf(config)
      if (config.enabled && !canEnable(key)) throw new Error(VERIFY_FIRST)
      const editing = config.action === 'interval'
      const original = jobs.get(key)
      if (editing && (!original?.row.enabled || !verified.has(key))) throw new Error(INTERVAL_UNAVAILABLE)
      return commit(async () => {
        if (closed) throw new Error('巡检服务已关闭')
        if (config.enabled && !canEnable(key)) throw new Error(VERIFY_FIRST)
        const job = jobs.get(key)
        const current = job?.row
        if (editing) {
          if (job !== original || !verified.has(key)) throw new Error(INTERVAL_UNAVAILABLE)
          if (current.intervalMinutes === config.intervalMinutes) return
          const next = { ...current, intervalMinutes: config.intervalMinutes }
          await save(next)
          if (closed) return
          job.row = next
          job.schedule()
          refresh()
          return
        }
        if (current?.enabled === config.enabled || (!current && !config.enabled)) return
        const next = config.enabled
          ? { ...config, match: null, matchedAt: null, ttftMs: null, speed: null, changes: current?.changes ?? [] }
          : { ...current, enabled: false }
        const seed = next.enabled ? windows.get(key) : null
        const row = seed ? scoredRow(next, seed, seed.at) : next
        await save(row)
        if (closed) return
        windows.delete(key)
        install(row, row.enabled, seed)
        refresh()
      })
    },
    dispose() {
      closed = true
      for (const job of jobs.values()) job.stop()
      jobs.clear()
      windows.clear()
      return pending
    },
  }
}
