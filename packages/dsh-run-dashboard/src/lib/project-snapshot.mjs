import { lstat, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

export const MAX_FILES = 128
export const MAX_BYTES = 8 * 1024 * 1024
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const windows = process.platform === 'win32'
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const localDependencies = /^(?:node_modules|bower_components|vendor|__pycache__|venv|virtualenv|site-packages|dist-packages|cache)$/i
const sensitive = /^(?:credentials?|secrets?|passwords?|id_(?:rsa|dsa|ecdsa|ed25519)|service[-_]?account|client[-_]?secret|access[-_]?token|private[-_]?key)(?:[._-].*)?$|\.(?:pem|key|p12|pfx|jks|keystore|crt|der|kdbx|ppk)$/i
const key = path => windows ? path.toLowerCase() : path
class SnapshotError extends Error {}
const fail = message => { throw new SnapshotError(message) }

export function projectPaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_FILES) fail(`文件清单须包含 1 至 ${MAX_FILES} 个文件。`)
  const seen = new Set()
  for (const path of paths) {
    if (typeof path !== 'string' || !path.isWellFormed() || path.normalize() !== path || Buffer.byteLength(path) > 4096 || /[\x00-\x1f\x7f<>:"|?*\\]/.test(path)) fail('请检查文件路径，使用 / 分隔的相对路径。')
    for (const part of path.split('/')) {
      if (sensitive.test(part)) fail('文件路径含有凭据或密钥。')
      if (!part || part !== part.trim() || part.startsWith('.') || part.endsWith('.') || device.test(part) || localDependencies.test(part)) fail('文件路径含有非法名称、隐藏项或缓存。')
    }
    if (seen.has(key(path))) fail('文件清单包含重复路径。')
    seen.add(key(path))
  }
  return [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

async function hasRepository(dir) {
  try {
    const info = await lstat(join(dir, '.git'))
    if (!info.isFile() && !info.isDirectory()) fail('无法确认仓库的忽略规则。')
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    fail('无法确认仓库的忽略规则。')
  }
}

async function checkIgnore(root, paths) {
  const ignored = new Set()
  // 清单相对于工作区而不是仓库顶层；忽略规则也适用于已经加入版本控制的文件。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const input = Buffer.from(paths.join('\0') + '\0')
  const output = []
  const code = await new Promise(done => {
    const child = spawn('git', ['-C', root, '-c', 'core.fsmonitor=false', 'check-ignore', '--no-index', '--stdin', '-z'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env, timeout: 10 * 1000,
    })
    let failed = false
    let bytes = 0
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > input.length) failed = true
      else output.push(chunk)
    })
    child.stdout.on('error', () => { failed = true })
    child.stdin.on('error', () => { failed = true })
    child.once('error', () => done(null))
    child.once('close', status => done(failed ? null : status))
    child.stdin.end(input)
  })
  if (code === 1 && !output.length) return ignored
  const result = Buffer.concat(output).toString()
  if (code !== 0 || !result.endsWith('\0')) fail('无法验证 Git 忽略规则，请检查仓库和 Git 安装。')
  const requested = new Set(paths)
  for (const path of result.slice(0, -1).split('\0')) {
    if (!requested.has(path)) fail('无法确认 Git 忽略的路径。')
    ignored.add(path)
  }
  return ignored
}

export async function ignoredProjectPaths(root, paths) {
  const ignored = new Set()
  if (!paths.length) return ignored
  // 子仓库不能绕过工作区所属仓库的忽略项，也不能让自己的忽略规则失效。
  const groups = new Map()
  for (let dir = root; ; dir = dirname(dir)) {
    if (await hasRepository(dir)) { groups.set('', paths); break }
    if (dirname(dir) === dir) break
  }
  const seen = new Set()
  for (const path of paths) {
    let prefix = ''
    for (const part of path.split('/').slice(0, -1)) {
      prefix += `${part}/`
      if (!seen.has(prefix)) {
        const dir = join(root, prefix.slice(0, -1))
        if (!(await inspect(dir)).isDirectory()) fail('文件路径的上级不是目录。')
        if (await hasRepository(dir)) groups.set(prefix, [])
        seen.add(prefix)
      }
      groups.get(prefix)?.push(path.slice(prefix.length))
    }
  }
  for (const [prefix, files] of groups) {
    for (const name of await checkIgnore(join(root, prefix), files)) ignored.add(prefix + name)
  }
  return ignored
}

const unchanged = (a, b) => a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const changed = () => fail('读取期间文件或目录已变化，请重新检查。')
async function inspect(path, root = false) {
  const info = await lstat(path, { bigint: true }).catch(() => fail(root ? '工作区无法访问。' : '文件不存在或无法访问。'))
  if (info.isSymbolicLink() || key(await realpath(path)) !== key(path)) fail('工作区和文件路径不能包含链接。')
  return info
}

async function readEntry(root, rootInfo, path, remaining) {
  let target = root
  const parents = new Map([[root, rootInfo]])
  const segments = path.split('/')
  for (const part of segments.slice(0, -1)) {
    target = join(target, part)
    const info = await inspect(target)
    if (!info.isDirectory()) fail('文件路径的上级不是目录。')
    parents.set(target, info)
  }
  target = join(target, segments.at(-1))
  const before = await inspect(target)
  if (!before.isFile()) fail('清单只允许普通文件，不能指定目录。')
  if (before.nlink !== 1n) fail('清单不允许硬链接文件。')
  if (before.size > BigInt(remaining)) fail('所选文件总大小超过 8 MiB 上限。')
  const handle = await open(target, OPEN_FLAGS)
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) changed()
    // 文件即使在读取时持续增长，也不超过事先批准的分配量。
    const data = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) changed()
      offset += bytesRead
    }
    if (!unchanged(before, await handle.stat({ bigint: true })) || !unchanged(before, await inspect(target))) changed()
    for (const [dir, original] of parents) {
      const current = await inspect(dir)
      if (current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory()) changed()
    }
    return { path, data, sha256: createHash('sha256').update(data).digest('hex'), executable: (before.mode & 0o111n) !== 0n }
  } finally { await handle.close() }
}

export async function projectSnapshot(workspace, paths) {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) fail('工作区路径无效。')
  const manifest = projectPaths(paths)
  const root = resolve(workspace)
  try {
    const rootInfo = await inspect(root, true)
    if (!rootInfo.isDirectory()) fail('工作区必须是目录。')
    if ((await ignoredProjectPaths(root, manifest)).size) fail('清单包含 Git 忽略的文件。')
    const files = []
    let bytes = 0
    for (const path of manifest) {
      const entry = await readEntry(root, rootInfo, path, MAX_BYTES - bytes)
      files.push(entry)
      bytes += entry.data.length
    }
    return { files, bytes }
  } catch (error) {
    if (error instanceof SnapshotError) throw error
    fail('无法读取选中的文件，请检查路径和权限。')
  }
}
