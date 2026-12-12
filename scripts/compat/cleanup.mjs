#!/usr/bin/env node
// 兼容性工位磁盘回收:只处理 cleanup 声明过的对象,绝不整目录删除
// 规则:
//   - 当前三渠道版本名的工位保留,只裁剪多余 result 备份(留 2)、llm-echo 档(留 2)、7 天外日志
//   - 已不在三渠道的旧版本工位:保留 result.json/installed.json/l3-*.json 各一份,删除宿主安装、隔离 home、data、截图、boot 日志
//   - 未识别目录(其他会话工位):只回收可重建的 dsh-host/host-*/nm-backup,有存活 pid 或 3 天内写入的跳过
//   - 永不动:state.json、日报与周报、scripts/compat/*
import { readdirSync, readFileSync, existsSync, rmSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const COMPAT_ROOT = resolve('.compat')
const WATCH_DIR = join(COMPAT_ROOT, 'version-watch')
const STATE_FILE = join(WATCH_DIR, 'state.json')
const REPORT_FILE = join(WATCH_DIR, `cleanup-${new Date().toISOString().slice(0, 10)}.md`)

const REBUILDABLE = /^(dsh-host|host-.*|nm-backup)$/
const RECENT_MS = 3 * 24 * 60 * 60 * 1000
const KEEP_RESULT_BACKUPS = 2
const KEEP_ECHO_ARCHIVES = 2
const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const dryRun = process.argv.includes('--dry-run')

function currentVersions() {
  if (!existsSync(STATE_FILE)) return []
  const { channels = {} } = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  return [...new Set(Object.values(channels).filter(Boolean))]
}

function protectedEvidence() {
  if (!existsSync(STATE_FILE)) return new Set()
  const { tested = {} } = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  return new Set(
    Object.values(tested)
      .flatMap((slots) => Object.values(slots))
      .map((slot) => slot?.evidence)
      .filter((path) => typeof path === 'string' && !path.includes('丢失')),
  )
}

function writeAt(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function hasLivePid(dir) {
  for (const name of ['live.json', 'boot-keep.lock']) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    try {
      const pid = JSON.parse(readFileSync(file, 'utf8')).pid
      if (Number.isInteger(pid)) {
        process.kill(pid, 0)
        return true
      }
    } catch {
      continue
    }
  }
  return false
}

function remove(target, stats) {
  if (!existsSync(target)) return
  const size = statSync(target).isDirectory() ? 0 : statSync(target).size
  if (!dryRun) rmSync(target, { recursive: true, force: true })
  stats.removed += 1
  stats.freedBytes += size
}

function trimDir(dir, pattern, keep, stats) {
  const files = readdirSync(dir).filter((name) => pattern.test(name)).map((name) => ({ name, at: writeAt(join(dir, name)) }))
  for (const file of files.sort((a, b) => b.at - a.at).slice(keep)) remove(join(dir, file.name), stats)
}

function pruneCurrent(dir, stats, evidence) {
  const logDir = join(dir, 'logs')
  if (existsSync(logDir)) {
    const stale = readdirSync(logDir)
      .filter((name) => /\.log$/.test(name))
      .map((name) => ({ name, at: writeAt(join(logDir, name)) }))
      .filter((file) => Date.now() - file.at > LOG_MAX_AGE_MS)
    for (const file of stale) remove(join(logDir, file.name), stats)
  }
  trimDir(dir, /^result\..*\.json$/, KEEP_RESULT_BACKUPS, stats)
  trimDir(dir, /^llm-echo.*\.jsonl$/, KEEP_ECHO_ARCHIVES, stats)
  for (const slot of evidence) {
    const file = slot.replace(/\\/g, '/').replace(/^\.compat\//, '')
    if (!existsSync(join(dir, file))) stats.warn.push(`evidence 缺失: ${slot}`)
  }
}

function retireOldVersion(dir, stats, evidence) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (evidence.has(path.replace(/\\/g, '/')) || evidence.has(join('.compat', name).replace(/\\/g, '/'))) continue
    if (REBUILDABLE.test(name) || ['home', 'data', 'shots', 'screenshots'].includes(name)) {
      remove(path, stats)
      continue
    }
    if (/^boot.*\.log$/.test(name)) remove(path, stats)
  }
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (existsSync(path) && statSync(path).isDirectory() && !REBUILDABLE.test(name)) {
      for (const child of readdirSync(path)) {
        if (REBUILDABLE.test(child)) remove(join(path, child), stats)
      }
    }
  }
}

function pruneUnknown(dir, stats) {
  if (hasLivePid(dir) || Date.now() - writeAt(dir) < RECENT_MS) {
    stats.skipped += 1
    return
  }
  for (const name of readdirSync(dir)) {
    if (!REBUILDABLE.test(name)) continue
    const path = join(dir, name)
    if (existsSync(path) && statSync(path).isDirectory()) remove(path, stats)
  }
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (!existsSync(path) || !statSync(path).isDirectory() || REBUILDABLE.test(name)) continue
    for (const child of readdirSync(path)) {
      if (REBUILDABLE.test(child)) remove(join(path, child), stats)
    }
  }
}

function main() {
  const stats = { removed: 0, freedBytes: 0, skipped: 0, unknownDirs: [], warn: [] }
  const versions = currentVersions()
  const evidence = protectedEvidence()
  if (!existsSync(COMPAT_ROOT)) {
    console.log(JSON.stringify({ ...stats, keepVersions: versions, note: '.compat 不存在' }))
    return
  }

  for (const name of readdirSync(COMPAT_ROOT)) {
    const dir = join(COMPAT_ROOT, name)
    if (!statSync(dir).isDirectory()) continue
    if (name === 'version-watch') continue
    if (versions.includes(name)) {
      pruneCurrent(dir, stats, [...evidence].filter((path) => path.includes(`/${name}/`)))
      continue
    }
    if (/^\d+\.\d+\.\d+/.test(name)) {
      retireOldVersion(dir, stats, evidence)
      continue
    }
    stats.unknownDirs.push(name)
    pruneUnknown(dir, stats)
  }

  const summary = {
    dryRun,
    keepVersions: versions,
    removed: stats.removed,
    freedMiB: Math.round(stats.freedBytes / 1048576 * 10) / 10,
    skipped: stats.skipped,
    unknownDirs: stats.unknownDirs,
    warn: stats.warn,
  }
  if (!dryRun) {
    mkdirSync(WATCH_DIR, { recursive: true })
    writeFileSync(REPORT_FILE, `# 工位清理 ${new Date().toISOString()}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`, 'utf8')
  }
  console.log(JSON.stringify(summary))
}

main()
