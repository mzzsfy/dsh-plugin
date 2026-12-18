// 只读的系统进程查询:用于恢复诊断与写入者核验(含子进程树)。任何不确定都返回 null/{...未知},
// 由调用方按 fail-closed 阻断,不依据死 PID 做判断。
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { readdir, readFile } from 'node:fs/promises'

const QUERY_TIMEOUT_MS = 10 * 1000

function runText(executable, args) {
  return new Promise((resolve) => {
    execFile(executable, args, {
      windowsHide: true,
      timeout: QUERY_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    }, (error, stdout) => {
      resolve({ ok: !error, stdout: String(stdout ?? '') })
    })
  })
}

function parseUnixTime(text) {
  const value = Date.parse(text)
  return Number.isFinite(value) ? value : null
}

const PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$rows = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine)',
  '$out = foreach ($r in $rows) {',
  '  $created = $null',
  '  if ($r.CreationDate) { $created = [DateTimeOffset]::new($r.CreationDate).ToUnixTimeMilliseconds() }',
  '  [pscustomobject]@{ pid = [int]$r.ProcessId; ppid = [int]$r.ParentProcessId; name = [string]$r.Name; createdAt = $created; commandLine = [string]$r.CommandLine }',
  '}',
  '$out | ConvertTo-Json -Depth 3 -Compress',
].join('\n')

async function listWindowsProcesses() {
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = await runText(shell, ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT])
  if (!result.ok) return null
  const text = result.stdout.trim()
  if (!text) return null
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const list = []
  for (const row of rows) {
    if (!row || !Number.isInteger(row.pid) || !Number.isInteger(row.ppid)) return null
    list.push({
      pid: row.pid,
      ppid: row.ppid,
      name: typeof row.name === 'string' ? row.name : null,
      startedAt: Number.isFinite(row.createdAt) ? row.createdAt : null,
      commandLine: typeof row.commandLine === 'string' ? row.commandLine : null,
    })
  }
  return list
}

// POSIX: /proc 优先(Linux);无 /proc 走 ps。
async function listProcFsProcesses() {
  let entries
  try { entries = await readdir('/proc') } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    return { unreadable: true }
  }
  let uptimeSec = null
  try { uptimeSec = Number((await readFile('/proc/uptime', 'utf8')).split(/\s+/)[0]) } catch { uptimeSec = null }
  const list = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    let stat
    let cmdline = ''
    try { stat = await readFile(join('/proc', entry, 'stat'), 'utf8') } catch (error) {
      // 进程在读目录后退出属正常;无权限说明快照不完整,不能当作进程不存在
      if (error?.code === 'ENOENT') continue
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { unreadable: true }
    }
    try { cmdline = (await readFile(join('/proc', entry, 'cmdline'), 'utf8')).replace(/\0/g, ' ').trim() } catch (error) {
      if (error?.code === 'ENOENT') continue
      // cmdline 权限不足不决定进程存在性,但会丢失归属判断依据
      cmdline = ''
    }
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const rest = stat.slice(close + 1).trim().split(/\s+/)
    const ppid = Number(rest[1])
    const startTicks = Number(rest[19])
    if (!Number.isInteger(ppid) || !Number.isFinite(startTicks)) return null
    // /proc 时钟粒度通常为 100Hz;粗粒度足以做 PID 复用核对
    const startedAt = Number.isFinite(uptimeSec) ? Date.now() - Math.round((uptimeSec - startTicks / 100) * 1000) : null
    list.push({ pid: Number(entry), ppid, name: null, startedAt, commandLine: cmdline })
  }
  return list
}

async function listPsProcesses() {
  const result = await runText('ps', ['-eo', 'pid=,ppid=,comm=,lstart='])
  if (!result.ok) return null
  const list = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
    if (!match) return null
    list.push({ pid: Number(match[1]), ppid: Number(match[2]), name: match[3], startedAt: parseUnixTime(match[4]), commandLine: null })
  }
  return list
}

export async function listProcesses({ platform = process.platform } = {}) {
  const rows = platform === 'win32'
    ? await listWindowsProcesses()
    : await listProcFsProcesses() ?? await listPsProcesses()
  if (Array.isArray(rows)) return rows
  if (rows && rows.unreadable === true) return { unreadable: true }
  return null
}

function normalizeRow(row) {
  return row ? { pid: row.pid, parentPid: row.ppid, name: row.name ?? null, startedAt: row.startedAt ?? null, commandLine: row.commandLine ?? null } : null
}

export async function describeProcess(pid, { rows } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const list = rows ?? await listProcesses()
  if (!Array.isArray(list)) return null
  return normalizeRow(list.find((row) => row.pid === pid) ?? null)
}

// 某进程及其全部已枚举子进程(按父 pid 向下收集,不因父已退出而漏掉仍挂在其下的子进程无法枚举的局限见调用方)。
export async function readProcessTree(rootPid, { rows } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null
  const list = rows ?? await listProcesses()
  if (!Array.isArray(list)) return null
  const root = list.find((row) => row.pid === rootPid)
  const collected = root ? [normalizeRow(root)] : []
  const queue = root ? [root.pid] : []
  const seen = new Set(queue)
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const row of list) {
      if (row.ppid === parent && !seen.has(row.pid)) {
        seen.add(row.pid)
        collected.push(normalizeRow(row))
        queue.push(row.pid)
      }
    }
  }
  return { rootPid, root: normalizeRow(root), processes: collected }
}

// 进程仍存活且启动时间可核验(±容差)。行不存在 → false;时间未知 → true(存在但无法比对)。
export function processAlive(rows, pid, startedAt, toleranceMs = 1000) {
  if (!Array.isArray(rows) || !Number.isInteger(pid) || pid <= 0) return false
  const row = rows.find((item) => item.pid === pid)
  if (!row) return false
  if (Number.isFinite(startedAt) && Number.isFinite(row.startedAt)) {
    return Math.abs(row.startedAt - startedAt) <= toleranceMs
  }
  return true
}
