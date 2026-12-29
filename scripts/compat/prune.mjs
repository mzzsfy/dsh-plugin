// compat 工位磁盘回收:每个工位默认自带一份宿主闭包,仅进程收尾时删不掉磁盘,长期线性增长。
// 默认只删可重建的宿主安装(dsh-host / host-* / nm-backup),home、日志与截图等测试证据保留;
// --all 才删整个工位。存活工位(live.json / boot-keep.lock 的 pid)一律跳过,锁不可解析也不猜。
// 用法:node scripts/compat/prune.mjs [--work-root DIR] [--all] [--dry-run] [--keep 名字,...]
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPAT_ROOT, isProcessAlive, log } from './lib.mjs'

// 工位识别标记:任一存在即判定该目录是 compat 工位
const WORKSTATION_MARKERS = ['home', 'dsh-host', 'live.json', 'boot-keep.lock']
// 可重建的宿主安装:删除后 run.mjs / boot-keep 首次启动按需重装
const REBUILDABLE_DIR_NAMES = ['dsh-host', 'nm-backup']
const REBUILDABLE_DIR_PREFIXES = ['host-']
// 工位只可能出现在 workRoot 下两层:workRoot/<版本> 与 workRoot/<工位>/<版本>
const MAX_SCAN_DEPTH = 2
// 活跃判定只看这些 pid 字段
const LIVE_PID_KEYS = ['pid', 'keeperPid', 'simulatorPid']

export function parsePruneArgs(argv) {
  const args = { workRoot: COMPAT_ROOT, all: false, dryRun: false, keep: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--all') args.all = true
    else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--work-root') {
      const value = argv[++i]
      if (!value) throw new Error('--work-root 缺目录')
      args.workRoot = resolve(value)
    } else if (arg === '--keep') {
      const value = argv[++i]
      if (!value) throw new Error('--keep 缺名字')
      args.keep.push(...value.split(',').map((name) => name.trim()).filter(Boolean))
    } else throw new Error(`未知参数: ${arg}`)
  }
  return args
}

export function isWorkstationDir(dir) {
  return WORKSTATION_MARKERS.some((name) => existsSync(join(dir, name)))
}

function isRealDir(dir) {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
}

function subdirs(root) {
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name))
}

export function collectWorkstations(workRoot, depth = 1) {
  if (depth > MAX_SCAN_DEPTH || !isRealDir(workRoot)) return []
  const found = []
  for (const dir of subdirs(workRoot)) {
    if (isWorkstationDir(dir)) found.push(dir)
    found.push(...collectWorkstations(dir, depth + 1))
  }
  return found
}

function readJsonObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    // 损坏的凭证无法证明持有者已退出:返回 null 由调用方按"未知"保守处理
    return null
  }
}

// 使用者和回收者先各自登记、再检查对方。标记与工位同级，整目录回收时仍可见。
function claim(dir, kind, pid = process.pid) {
  const name = `.compat-${kind}-${pid}-${randomUUID()}-${basename(dir)}`
  const path = join(dirname(dir), name)
  writeFileSync(path, '', { flag: 'wx' })
  return { name, release: () => rmSync(path, { force: true }) }
}

function pathKey(name) {
  const path = normalize(name)
  const key = path.endsWith(sep) ? path.slice(0, -1) : path
  return process.platform === 'win32' ? key.toLowerCase() : key
}

function conflict(dir, self, onlyPrune, isAlive) {
  for (const name of readdirSync(dirname(dir))) {
    if (name === self) continue
    const match = /^\.compat-(use|prune)-(\d+)-[a-f0-9-]{36}-(.+)$/.exec(name)
    if (!match || pathKey(match[3]) !== pathKey(basename(dir)) || (onlyPrune && match[1] !== 'prune')) continue
    if (isAlive(Number(match[2]))) return `${match[1]} pid=${match[2]} 存活`
  }
  return null
}

export function acquireWorkstationUse(dir, workRoot = COMPAT_ROOT, pid = process.pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('工位占用进程无效')
  const path = relative(workRoot, dir)
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) throw new Error('工位必须位于指定工作根目录内')
  const locks = new DisposableStack()
  try {
    // 父工位可能整体退役或命中可重建目录名，必须从父到子登记。
    let current = resolve(workRoot)
    for (const part of path.split(sep)) {
      current = join(current, part)
      const owner = claim(current, 'use', pid)
      locks.defer(owner.release)
      if (conflict(current, owner.name, true, isProcessAlive)) throw new Error('工位正在回收，请稍后重试')
    }
    return () => locks.dispose()
  } catch (error) {
    locks.dispose()
    throw error
  }
}

// 返回工位占用原因;null 表示可回收
export function workstationBusyReason(dir, isAlive = isProcessAlive, self) {
  const reason = conflict(dir, self, false, isAlive)
  if (reason) return reason
  const livePath = join(dir, 'live.json')
  if (existsSync(livePath)) {
    const live = readJsonObject(livePath)
    if (live === null) return 'live.json 不可解析'
    for (const key of LIVE_PID_KEYS) {
      const pid = Number(live[key])
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return `${key}=${pid} 存活`
    }
  }
  const lockPath = join(dir, 'boot-keep.lock')
  if (existsSync(lockPath)) {
    const lock = readJsonObject(lockPath)
    if (lock === null) return 'boot-keep.lock 不可解析'
    const pid = Number(lock.pid)
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return `keeper pid=${pid} 存活`
  }
  return null
}

export function dirSizeBytes(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) total += dirSizeBytes(path)
    else if (entry.isFile()) {
      try {
        total += statSync(path).size
      } catch {
        // 并发删除/权限变化不计入,不影响回收决策
      }
    }
  }
  return total
}

function rebuildableChildren(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => REBUILDABLE_DIR_NAMES.includes(entry.name)
      || REBUILDABLE_DIR_PREFIXES.some((prefix) => entry.name.startsWith(prefix)))
    .map((entry) => join(dir, entry.name))
    .filter(path => !isWorkstationDir(path))
}

export function planPrune({ workRoot = COMPAT_ROOT, all = false, keep = [], isAlive = isProcessAlive } = {}) {
  const root = resolve(workRoot)
  const keepSet = new Set(keep.map(pathKey))
  const stations = new Set(collectWorkstations(root))
  const rows = []
  for (const dir of stations) {
    const parent = dirname(dir)
    // 整删只列最外层工位，所有被覆盖的子工位都必须允许；默认回收只受祖先和自身约束。
    if (all && stations.has(parent)) continue
    const targets = all ? [dir] : rebuildableChildren(dir)
    const guards = parent === root ? [dir] : [parent, dir]
    // 子目录可先登记再创建 home。对删除范围内的直接子目录也要查占用并持有回收标记。
    const covered = all ? subdirs(dir) : targets
    const nested = all ? covered.filter(isWorkstationDir) : []
    guards.push(...covered)
    let skipped = null
    for (const guard of guards) {
      const kept = keepSet.has(pathKey(basename(guard))) || keepSet.has(pathKey(relative(root, guard)))
      skipped = kept ? 'keep' : workstationBusyReason(guard, isAlive)
      if (skipped) break
    }
    if (skipped) targets.length = 0
    if (!skipped && !targets.length) continue
    rows.push({ dir, guards, nested, targets, bytes: targets.reduce((sum, target) => sum + dirSizeBytes(target), 0), skipped })
  }
  return { workRoot: root, all, rows, totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0) }
}

function reclaim(dirs, action) {
  const locks = new DisposableStack()
  try {
    for (const dir of dirs) {
      if (!isRealDir(dir)) return '目录已变化'
      const owner = claim(dir, 'prune')
      locks.defer(owner.release)
      const reason = workstationBusyReason(dir, isProcessAlive, owner.name)
      if (reason) return reason
    }
    return action() ?? null
  } finally { locks.dispose() }
}

export function withReclaim(dir, remove) {
  return reclaim([dir], () => { remove() })
}

export function applyPrune(plan, remove = (path) => rmSync(path, { recursive: true, force: true })) {
  for (const row of plan.rows) {
    if (!row.targets.length) continue
    const reason = !isRealDir(plan.workRoot) ? '工作根目录已变化' : reclaim(row.guards, () => {
      if (!isWorkstationDir(row.dir)) return '工位已变化'
      if (plan.all && subdirs(row.dir).some(dir => !row.guards.includes(dir) || isWorkstationDir(dir) !== row.nested.includes(dir))) {
        return '子工位已变化'
      }
      if (!plan.all && row.targets.some(path => !isRealDir(path) || isWorkstationDir(path))) return '安装目录已变化'
      for (const target of row.targets) remove(target)
    })
    if (reason) {
      plan.totalBytes -= row.bytes
      Object.assign(row, { skipped: reason, targets: [], bytes: 0 })
    }
  }
}

export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)}${units[unit]}`
}

function main() {
  const args = parsePruneArgs(process.argv.slice(2))
  const plan = planPrune(args)
  const verb = args.dryRun ? '将回收' : '回收'
  if (!args.dryRun) applyPrune(plan)
  for (const row of plan.rows) {
    if (row.skipped !== null) {
      log(`prune: 跳过 ${row.dir}(${row.skipped})`)
      continue
    }
    log(`prune: ${verb} ${row.dir} ${formatBytes(row.bytes)}`)
  }
  log(`prune: ${args.dryRun ? '合计可回收' : '合计回收'} ${formatBytes(plan.totalBytes)},工位 ${plan.rows.length} 个`)
}

// 直接执行才动手:被测试 import 时不产生任何副作用
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    main()
  } catch (error) {
    console.error(`[compat] prune 失败: ${error.message}`)
    process.exitCode = 1
  }
}
