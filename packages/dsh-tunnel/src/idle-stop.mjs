// 空闲自动停用: 隧道在设定时长内没有任何转发请求即自行停用, 防忘记关闭后长期对外暴露。
// 计时口径是「最近一次请求开始」; 进行中的 HTTP 请求算在使用中(下载/SSE 不被打断),
// 已建立的 WebSocket 长连接不算(停用会一并回收, 与手动停用一致)。
// 停用是软停用: 保留配置与目标端口, 重新启用即恢复。
// 阈值 0 表示关闭功能; 非法值由调用方回退默认, 本模块只做严格换算。

export const DEFAULT_IDLE_STOP_MINUTES = 10
export const IDLE_STOP_MIN = 0
export const IDLE_STOP_MAX = 24 * 60
export const MS_PER_MINUTE = 60 * 1000
// 扫描粒度: 停用延迟 = 阈值 + 至多一个粒度, 不是阈值精度
export const IDLE_SWEEP_MS = 30 * 1000

export function idleStopLimitMs(minutes) {
  const value = Number(minutes)
  if (!Number.isInteger(value) || value <= IDLE_STOP_MIN || value > IDLE_STOP_MAX) return 0
  return value * MS_PER_MINUTE
}

// 时间戳缺失或损坏按「刚访问」处理: 宁可不误停, 下一次真实请求会重写时间
export function idleMsOf(row, nowMs) {
  const value = Date.parse(row?.lastAccessAt ?? '')
  return Number.isFinite(value) ? Math.max(0, nowMs - value) : 0
}

export function idleStopCandidates(rows, { nowMs, limitMs }) {
  if (!(limitMs > 0)) return []
  return rows.filter((row) => row !== null && typeof row === 'object'
    && row.enabled !== false
    && (row.inflight ?? 0) <= 0
    && idleMsOf(row, nowMs) >= limitMs)
}

export function createIdleStop({ readMinutes, readRows, onIdle, now = Date.now, sweepMs = IDLE_SWEEP_MS }) {
  const sweep = () => {
    const limitMs = idleStopLimitMs(readMinutes())
    if (limitMs === 0) return []
    const victims = idleStopCandidates(readRows(), { nowMs: now(), limitMs })
    for (const row of victims) {
      // 单行失败不得中断其它行与后续扫描
      try {
        onIdle(row)
      } catch { /* 调用方负责记录 */ }
    }
    return victims
  }
  const timer = setInterval(sweep, sweepMs)
  timer.unref?.()
  return {
    sweep,
    dispose() { clearInterval(timer) },
  }
}
