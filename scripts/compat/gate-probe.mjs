// 验证宿主与插件组合后的实际响应。插件是否回问宿主由注册点和包内测试另行验证。
import { log } from './lib.mjs'

// 每包选择一条无参数、无写入的 GET 路由。
export const GATE_TARGETS = [
  ['dsh-bug-perf', '/api/dsh-bug-perf/config'],
  ['dsh-cron-board', '/api/cron-board/jobs'],
  ['dsh-maintain', '/api/maintain/status'],
  ['dsh-session-manager', '/api/session-manager/status'],
  ['dsh-context-manager', '/api/context/clone-enabled'],
  ['dsh-usage-dash', '/api/usage-dash/features'],
  ['dsh-llm-pi-gateway', '/api/dsh-llm-pi-gateway/fingerprint'],
  ['dsh-usage-panel', '/api/usage-panel/settings'],
  ['dsh-keep-working', '/api/keep-working/config'],
  ['dsh-tool-gate', '/api/tool-gate/state'],
  ['dsh-turn-notify', '/api/turn-notify/sounds'],
  ['dsh-shell-select', '/api/shell-select/guard-status'],
  ['dsh-stock-assistant', '/api/stock-assistant/snapshot'],
  ['dsh-tunnel', '/api/tunnel/status'],
  ['dsh-boss-simulator', '/api/boss-simulator/board'],
  ['dsh-run-dashboard', '/api/dsh-run-dashboard/health'],
]

async function probe(url, headers, timeoutMs) {
  try {
    const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    await res.body?.cancel()
    return res.status
  } catch {
    return 0
  }
}

// 范围来自期望装载集，不是实际成功列表；显式空集不回退全量。
export async function probeHostGate({ base, cookie, packages, timeoutMs = 10_000 }) {
  const selected = packages && new Set(packages.map(name => name.replace(/^@mzzsfy\//, '')))
  const rows = []
  for (const [name, path] of GATE_TARGETS) {
    if (selected && !selected.has(name)) continue
    const anon = await probe(base + path, {}, timeoutMs)
    const auth = await probe(base + path, { cookie }, timeoutMs)
    const ok = (anon === 401 || anon === 403) && auth === 200
    rows.push({ name, path, anon, auth, ok })
    if (!ok) log(`[gate-probe] 失败 ${name} ${path} 无cookie=${anon} 带cookie=${auth}`)
  }
  return { ok: rows.every((row) => row.ok), rows }
}
