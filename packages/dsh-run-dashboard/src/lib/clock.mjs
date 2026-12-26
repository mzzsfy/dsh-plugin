// 两份时钟。第 13 节的两份清单的唯一出处。
//
// 单调清单(不计系统休眠):三个杀进程步骤的完成上界、准备步骤的默认超时与 build 的
// timeoutMs、优雅停止时长、强制停止上界、一次性命令超时与终止确认上界、详情区
// 「build 已用时长」。系统休眠期间不流逝,所以用户睡觉不会把一次构建「睡」成超时。
//
// 墙钟清单(照走):Agent stop 的 60 秒阻塞上界、未确认记录探测的 5 秒上界、log 读取超时、
// 原始日志入口的 3 秒倒计时、瞬时提示的 5 秒。宿主休眠时 Agent 与用户自己也在睡,
// 醒来之后不该再等剩下的时间。

import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

// 单调清单的时间取值:不受系统时钟回拨影响,也不计入宿主休眠
export const monotonicNow = () => performance.now()

// 墙钟清单的时间取值:UTC 毫秒
export const wallNow = () => Date.now()

// 一次宿主休眠的最小跨度。1 秒以内的事件循环停顿(GC、同步 IO、写盘尖峰)不是休眠,
// 用它把两者分开,免得把一次长阻塞当成唤醒去批量探测
export const SLEEP_GAP_MS = 1000

/**
 * 墙钟跳跃探测器。每 tick 一次比较墙钟与单调时钟的推进:
 *   - 墙钟走的比单调时钟多出阈值以上 → 宿主休眠过(suspended)
 *   - 墙钟倒退或没走而单调时钟走了 → 系统时钟回拨(clockStepped)
 * 单调清单里的时长一律用 monotonicNow 算,天然不受这两种情形影响。
 */
export function createSleepDetector({ intervalMs = SLEEP_GAP_MS, thresholdMs = SLEEP_GAP_MS, onSuspended } = {}) {
  let timer = null
  let lastWall = wallNow()
  let lastMono = monotonicNow()

  function tick() {
    const wall = wallNow()
    const mono = monotonicNow()
    const wallGap = wall - lastWall
    const monoGap = mono - lastMono
    lastWall = wall
    lastMono = mono
    if (wallGap - monoGap > thresholdMs) {
      onSuspended?.({ gapMs: wallGap - monoGap })
      return
    }
    if (wallGap < 0 || (wallGap + thresholdMs < monoGap)) {
      // 回拨只影响墙钟口径的计时,单调口径照旧,不需要任何补偿
      onSuspended?.({ gapMs: 0, clockStepped: true })
    }
  }

  return {
    start() {
      if (timer !== null) return
      timer = setInterval(tick, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
    tick,
    // 手动对一下表:调用方在关键动作之前用,不依赖定时器精度
    resync() {
      lastWall = wallNow()
      lastMono = monotonicNow()
    },
  }
}

/**
 * 按单调时钟等一段时间,或者等一个别的信号先到。
 * 返回 { settled:true, value } 表示 signal 先到;{ settled:false } 表示到期。
 * 计时用单调时钟再切段,所以宿主休眠不会让它提前到期,也不会因为墙钟回拨而错乱。
 * 默认不保持事件循环;阻塞式等待完成后才能返回的调用方传 ref=true。
 */
export async function raceMonotonic(ms, signal, { ref = false } = {}) {
  const deadline = monotonicNow() + Math.max(0, ms)
  // 每段最多睡这么久再对一次表:单调时钟这一侧不需要被唤醒事件提醒
  const SLICE_MS = 50
  // 等待方可能被无限次轮询(停止阶梯每轮都会来问一次),所以这里一次也不累积:
  // 先把 signal 收成一个一次性的结果对象,循环里只复用它的 then,不再造新的等待链
  let outcome = null
  let done = false
  const mark = (value) => {
    if (done) return
    done = true
    outcome = value
  }
  Promise.resolve(signal).then(
    (value) => mark({ settled: true, value }),
    (error) => mark({ settled: true, value: undefined, error }),
  )
  for (;;) {
    if (done) return outcome
    const left = deadline - monotonicNow()
    if (left <= 0) return { settled: false }
    await delay(Math.min(left, SLICE_MS), undefined, { ref })
    // 每段结束后再看一眼 signal 有没有先到,不再用 Promise.race 造新链
  }
}

/**
 * 一个计时器:记下起点(单调时钟),report() 给出已用时,超时判定也在这里。
 * 详情区「build 已用时长」与「超时还剩多久」共用这一个时钟,两个数永远对得上。
 */
export function createStopwatch(now = monotonicNow) {
  const startedAt = now()
  const elapsed = () => now() - startedAt
  return {
    elapsed,
    expired: (limitMs) => elapsed() >= limitMs,
  }
}
