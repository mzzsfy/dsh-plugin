// 生命周期写操作只认可宿主公开快照选中的 JSONL 独占目录。不存在 != 不可定位。
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDerivedSessionHeader } from './core.mjs'

const UNSAFE = '无法验证会话产物路径或归属，已停止操作，请检查存储位置'
const LOG = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/u

function requireSafe(ok) {
  if (!ok) throw new Error(UNSAFE)
}

// 与宿主 JSONL encodeSegment 同构，特殊 ID 不作为路径拼接。
function segment(id) {
  requireSafe(typeof id === 'string' && id.length > 0)
  return id.replace(id === '.' || id === '..' ? /\./g : /[^A-Za-z0-9._-]/g,
    ch => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'))
}

async function inspectPath(path) {
  try {
    const info = await lstat(path, { bigint: true })
    requireSafe(!info.isSymbolicLink())
    return info
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

export async function verifyDirectory(path) {
  requireSafe(isAbsolute(path) && resolve(path) === path)
  const info = await inspectPath(path)
  if (!info) return false
  const actual = await realpath(path)
  requireSafe(info.isDirectory() && (path === actual || (process.platform === 'win32' && path.toLowerCase() === actual.toLowerCase())))
  return info
}

// 与宿主 JSONL fileRevision 同构，字符串序列化保留纳秒和文件号精度。
function physicalIdentity(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

// 失败后只在原目录和文件均未被替换、且目标不存在时撤回预登记。
export async function canWithdraw(artifact, heldPath) {
  const directory = await verifyDirectory(artifact.path)
  if (!directory || await inspectPath(heldPath)) return false
  const file = await inspectPath(join(artifact.path, artifact.file))
  return file?.isFile() && physicalIdentity(directory) === artifact.directoryIdentity
    && physicalIdentity(file) === artifact.fileIdentity
}

export function inSessionRoot(path, root) {
  return dirname(dirname(path)) === root
}

// 旧台账的暂存名只有时间戳。两端都存在时拒绝猜测哪份应保留。
export async function heldReady(item, quarantineDir, sessionsRoot) {
  const { heldPath, path, sessionId, file } = item
  if (!heldPath) return false
  const key = segment(sessionId)
  const suffix = basename(heldPath).slice(key.length)
  requireSafe(dirname(heldPath) === quarantineDir && basename(heldPath).startsWith(key)
    && /^-\d+(?:-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})?$/.test(suffix))
  if (!await verifyDirectory(heldPath)) return false
  requireSafe(basename(path) === key && resolve(path) === path && inSessionRoot(path, sessionsRoot))
  requireSafe(await verifyDirectory(dirname(path)))
  if (await inspectPath(path)) throw new Error('原位置与暂存目录同时存在，拒绝覆盖，请手工核对')
  const logs = file ? [file] : (await readdir(heldPath)).filter(name => LOG.test(name))
  requireSafe(logs.length > 0)
  for (const name of logs) requireSafe(LOG.test(name) && (await inspectPath(join(heldPath, name)))?.isFile())
  return true
}

export async function inspectArtifact(snapshot, header) {
  if (snapshot === undefined) return { missing: true, sizeBytes: 0 }
  const location = snapshot?.location
  const selected = snapshot?.header
  requireSafe(location?.kind === 'jsonl' && typeof location.path === 'string' && isAbsolute(location.path)
    && resolve(location.path) === location.path && LOG.test(basename(location.path)))
  requireSafe(!selected || (selected.id === header.id && selected.createdAt === header.createdAt
    && isDerivedSessionHeader(selected) === isDerivedSessionHeader(header) && selected.parentSession === header.parentSession))
  const path = dirname(location.path)
  requireSafe(basename(path) === segment(header.id))
  const directory = await verifyDirectory(path)
  if (!directory) return { missing: true, sizeBytes: 0 }
  const info = await inspectPath(location.path)
  requireSafe(info?.isFile())
  // 待迁移日志的宿主版本还包含全库摘要，不能用它判断单项是否变化。
  const { formatStatus } = snapshot
  return { path, file: basename(location.path), missing: false, sizeBytes: Number(info.size), formatStatus,
    directoryIdentity: physicalIdentity(directory), fileIdentity: physicalIdentity(info),
    revision: formatStatus === 'migration-required' ? undefined : snapshot.revision }
}
