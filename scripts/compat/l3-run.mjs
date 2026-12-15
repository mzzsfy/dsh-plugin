// L3 逐包机检跑批:对已 --keep 驻留的隔离宿主逐包执行 l3-probe。
// 每包落 .compat/<version>/l3-<pkg>.json(原始步骤)+ l3-<pkg>.verdict.json(判定)+ l3-<pkg>.png(截图)。
// 用法:node scripts/compat/l3-run.mjs <version> <port> <token> [pkg ...]
// 约束:只读步骤(页面求值 / 导航点击 / 只读 GET 或读查询 POST / 截图),不发起升级、安装、外部写操作。
// activation 观测与 run.mjs 同源(readActivation:dsh-market → 宿主清单),从页面外的
// Node 面直连宿主:页面内清单采集只作跨面旁证;findings 不可得时只判 liveAll(2026-12-12 口径)。
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { L3_BASE, buildSteps, judgeChecks } from './l3-checks.mjs'
import { mintSessionCookie } from './activation-probe.mjs'
import { readL3Activation } from './activation-source.mjs'
import { judgeActivationSnapshot } from './compat-judges.mjs'
import { PLATFORM_GATED_BUNDLES } from './compat-criteria.mjs'

const PROBE_MAX_BUFFER = 20 * 1024 * 1024

// console 归因:宿主未登录页 /login 404、负例探针 URL 的 4xx、已登记的跨包噪声文本均剔除
export function countNonHostConsole(details, fallbackCount, allowUrls = [], allowText = []) {
  if (!Array.isArray(details)) return fallbackCount
  return details.filter((detail) => {
    const url = String(detail.url ?? '')
    const text = String(detail.text ?? '')
    if (url.includes('/login')) return false
    if (allowText.some((needle) => text.includes(needle))) return false
    return !allowUrls.some((allow) => url.includes(allow))
  }).length
}

// activation 快照:源层 readL3Activation 的结果(注入)优先;缺省时由页面内清单采集值
// 折影(与 plugin-inventory 源同口径:live 投影 + findings 不可得声明),无采集值记 null
export function buildActivationSnapshot(collected, pkg) {
  if (collected === null || collected === undefined) return null
  if (collected.raw === 'inventory') {
    // L3_BASE 键是短名,清单条目是全名;折影前补仓库作用域
    const moduleName = pkg.startsWith('@') ? pkg : `@mzzsfy/${pkg}`
    // 采集失败(状态非 200 或无 entries)不能折成"该源命中且未 live",按 no-evidence 记
    if (collected.status !== 200 || !Array.isArray(collected.entries)) {
      return { liveAll: false, notLive: [moduleName], live: [], findingsAvailable: false, findingsCount: -1, findingsSample: [], status: collected.status ?? 0, source: null, attempts: [{ source: 'plugin-inventory', ok: false, reason: 'no-evidence', status: collected.status ?? 0 }] }
    }
    const entries = collected.entries
    const livePackages = new Set(entries.filter((entry) => entry?.fiberPhase === 'active').map((entry) => String(entry.moduleName ?? '')))
    const isLive = livePackages.has(moduleName) || [...livePackages].some((name) => name.startsWith(`${moduleName}/`))
    return { liveAll: isLive, notLive: isLive ? [] : [moduleName], live: isLive ? [moduleName] : [], findingsAvailable: false, findingsCount: -1, findingsSample: [], entriesCount: entries.length, status: collected.status ?? 0, source: 'plugin-inventory', attempts: [{ source: 'plugin-inventory', ok: true, status: collected.status ?? 0 }] }
  }
  return null
}

export function judgePackage(pkg, parsed, { consoleDetails, activation = null } = {}) {
  const stepValue = (name) => parsed.results.find((result) => result.name === name)?.value ?? null
  const stepResult = (name) => parsed.results.find((result) => result.name === name)
  const scan = stepValue('panel-scan')
  const act = activation ?? buildActivationSnapshot(stepValue('activation'), pkg)
  const cfg = L3_BASE[pkg] ?? {}
  const apiResults = [...(cfg.apis ?? []), ...(cfg.customApis ?? [])].map((api) => {
    const step = stepResult(`api-${api.name}`)
    const status = step?.value?.status ?? null
    return {
      name: api.name,
      path: api.path ?? api.customPath ?? null,
      method: api.method ?? 'GET',
      status,
      ok: step?.ok ?? false,
      ...(step?.error === undefined ? {} : { error: step.error }),
    }
  })
  const bannerOk = scan ? scan.failBanner === false : false
  const consoleTotal = parsed.consoleErrors.length
  const consoleNonLogin = countNonHostConsole(
    consoleDetails ?? parsed.consoleDetails,
    consoleTotal,
    cfg.negativeProbeUrls ?? [],
    cfg.consoleNoiseText ?? [],
  )
  const consoleOk = consoleNonLogin === 0
  const liveOk = act?.liveAll === true
  const findingsOk = act?.findingsAvailable === true && act.findingsCount === 0
  const panelOk = scan?.panel ?? null
  const countsOk = scan
    ? Object.values(scan.counts).every((count) => (count.expect === null ? count.value > 0 : count.value === count.expect))
    : false
  const textOk = scan ? Object.values(scan.textHits).filter(Boolean).length : 0
  // 判定口径与 run.mjs 同源:judgeActivationSnapshot 只看 liveAll 与"源是否声明 findings",
  // findings 不可得时只判 liveAll;liveOk/findingsOk 作为分解字段随 verdict 留档
  const core = bannerOk && consoleOk && act !== null && judgeActivationSnapshot(act)
  const checks = judgeChecks(pkg, parsed.results)
  return {
    pkg,
    core,
    consoleTotal,
    consoleNonLogin,
    bannerOk,
    consoleOk,
    liveOk,
    findingsOk,
    panelOk,
    countsOk,
    textHits: scan?.textHits ?? {},
    counts: scan?.counts ?? {},
    activation: act,
    api: apiResults,
    checks,
    verified: checks.filter((check) => check.ok).length,
    open: stepValue('open-entry'),
  }
}

async function main() {
  const [version, port, token, ...only] = process.argv.slice(2)
  if (!version || !port || !token) throw new Error('用法: l3-run.mjs <version> <port> <token> [pkg ...]')
  const packages = only.length > 0 ? only : Object.keys(L3_BASE)
  const workDir = join('.compat', version)
  const summary = []
  const cookie = await mintSessionCookie(`http://127.0.0.1:${port}`, token)
  const base = `http://127.0.0.1:${port}`
  console.log(`会话 cookie ${cookie === '' ? '未取得(activation 将回退 token 查询)' : '已铸'}`)
  for (const pkg of packages) {
    if (!L3_BASE[pkg]) {
      console.log(`${pkg} SKIP 无步骤配置`)
      continue
    }
    const outPath = join(workDir, `l3-${pkg}.json`)
    const payload = JSON.stringify({
      url: `http://127.0.0.1:${port}/?token=${token}`,
      out: outPath,
      steps: buildSteps(pkg, { workDir: workDir.split('\\').join('/') }),
    })
    const res = spawnSync(process.execPath, ['scripts/compat/l3-probe.mjs', '-'], {
      input: payload,
      encoding: 'utf8',
      maxBuffer: PROBE_MAX_BUFFER,
    })
    let parsed = null
    try { parsed = JSON.parse(res.stdout.trim().split('\n').at(-1)) } catch { parsed = null }
    if (!parsed) {
      const tail = (res.stderr || '').trim().split('\n').slice(-1)[0] ?? ''
      console.log(`${pkg} PROBE_FAIL exit=${res.status} ${tail.slice(0, 160)}`)
      summary.push({ pkg, core: false, reason: 'l3-probe 无输出' })
      continue
    }
    const pkgFull = `@mzzsfy/${pkg}`
    const activation = process.platform === 'win32' || !PLATFORM_GATED_BUNDLES.includes(pkgFull)
      ? await readL3Activation({ base, token, cookie, pkg: pkgFull, workDir })
      : null
    const verdict = judgePackage(pkg, parsed, { activation })
    writeFileSync(join(workDir, `l3-${pkg}.verdict.json`), JSON.stringify(verdict, null, 2), 'utf8')
    const pass = verdict.checks.filter((check) => check.ok).map((check) => `#${check.id}`).join(',') || '-'
    const fail = verdict.checks.filter((check) => !check.ok).map((check) => `#${check.id}`).join(',') || '-'
    const findingsText = verdict.activation?.findingsAvailable === false ? 'findings=不可得(该源无 findings 面,只判 liveAll)' : `findings=${verdict.activation?.findingsCount ?? 'n/a'}`
    const line = `${pkg} core=${verdict.core ? 'ok' : 'FAIL'} console=${verdict.consoleNonLogin}/${verdict.consoleTotal} banner=${verdict.bannerOk ? 'clean' : 'FAILED'} live=${verdict.liveOk ? 'live' : 'not-live'} ${findingsText} source=${verdict.activation?.source ?? 'n/a'} panel=${verdict.panelOk === null ? '-' : (verdict.panelOk ? 'visible' : 'MISS')} counts=${verdict.countsOk ? 'ok' : 'MISS'} text=${Object.values(verdict.textHits).filter(Boolean).length}/${Object.keys(verdict.textHits).length} api=${verdict.api.map((api) => `${api.name}:${api.status ?? 'n/a'}`).join(',') || '-'} checks+${pass} checks-${fail}`
    console.log(line)
    summary.push(verdict)
  }
  writeFileSync(join(workDir, 'l3-summary.json'), JSON.stringify(summary, null, 2), 'utf8')
  const coreOk = summary.filter((entry) => entry.core).length
  const verified = summary.reduce((total, entry) => total + (entry.verified ?? 0), 0)
  console.log(`完成 ${summary.length} 包,机检核心格 ok=${coreOk},新增已验编号格=${verified}`)
}

// 仅在直接执行时跑批;被单测 import 时不触发
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[l3-run] ${error.message}`)
    process.exitCode = 1
  })
}
