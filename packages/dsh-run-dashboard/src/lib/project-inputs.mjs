import { lstat, opendir, realpath } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { sdkProfileOf, validProjectPatterns } from '../model/sdk-profile.js'
import { ignoredProjectPaths, MAX_BYTES, MAX_FILES, projectPaths } from './project-snapshot.mjs'
import { isContainerTargetType } from './targets.mjs'
import { WORKSPACE_FOLDER } from './vars.mjs'

const MAX_DEPTH = 32
const MAX_ENTRIES = 10_000
const windows = process.platform === 'win32'
const key = path => windows ? path.toLowerCase() : path
const languages = ['go', 'node', 'python']
// 与 project-scan 的工程边界一致，独立 Git 子仓库也不自动展开。
const markers = [
  ...languages.flatMap(id => sdkProfileOf({}, id).project.markers),
  '.git', 'deno.json', 'deno.jsonc', 'manage.py', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'composer.json', 'Gemfile', 'mix.exs', 'build.sbt', 'pubspec.yaml', 'Package.swift',
]
const generatedDir = /^(?:coverage|target|dist|build|out|tmp|logs)$/i
const sensitive = /^(?:credentials?|secrets?|passwords?|id_(?:rsa|dsa|ecdsa|ed25519)|service[-_]?account|client[-_]?secret|access[-_]?token|private[-_]?key)(?:[._-].*)?$|\.(?:crt|der|kdbx|ppk)$/i
const generated = /\.(?:exe|dll|so|dylib|class|jar|o|obj|log|pyc|pyo)$/i
const fail = message => { throw new Error(message) }
const off = () => ({ policy: 'off', command: '', watch: [] })

function checked(path) {
  if (path === '.') return path
  projectPaths([path])
  const parts = path.split('/')
  if (parts.length > MAX_DEPTH) fail('项目路径深度超过上限，请缩小范围。')
  if (parts.some(name => sensitive.test(name))) fail('项目路径含有凭据或密钥。')
  return path
}

function relative(value, base = '.') {
  if (typeof value !== 'string' || !value) fail('请指定有效的相对路径。')
  const path = value.replace(/^\.\//, '')
  return checked(posix.join(base, checked(path)))
}

function workdir(cwd, targetType) {
  if (cwd == null || cwd === '' || cwd === WORKSPACE_FOLDER) return '.'
  if (typeof cwd !== 'string') fail('工作目录无效。')
  if (isContainerTargetType(targetType) && posix.isAbsolute(cwd) && posix.normalize(cwd) === cwd && !/[\0\r\n\\]/.test(cwd)) return '.'
  return relative(cwd.startsWith(`${WORKSPACE_FOLDER}/`) ? cwd.slice(WORKSPACE_FOLDER.length + 1) : cwd)
}

// 只检查目录项，不打开项目文件；正式快照仍逐项复核链接、内容与文件身份。
async function inspect(path, optional = false) {
  const stat = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return null
    fail('项目目录或入口文件不存在或无法访问。')
  })
  if (!stat) return null
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1) || key(await realpath(path)) !== key(path)) {
    fail('项目目录和文件不能包含链接。')
  }
  return stat
}

async function inspectPath(base, path, optional = false) {
  let target = base
  let stat
  for (const part of checked(path).split('/')) {
    target = join(target, part)
    stat = await inspect(target, optional)
    if (!stat) return null
  }
  return stat
}

function identify(config, profile) {
  const { command, args = [], sdkValues = {} } = config
  let kind = profile?.id ?? config.sdkProfileId
  let manager
  if (!kind) {
    if (['npm', 'pnpm', 'yarn'].includes(command) && args[0] === 'run') {
      kind = 'node'
      manager = command
    } else if (command === 'go' && args[0] === 'run') kind = 'go'
    else if (command === 'python' || command === 'python3') kind = 'python'
    else if (command === 'node') kind = 'node'
  }
  if (!languages.includes(kind)) kind = 'custom'
  const project = (profile ?? sdkProfileOf({}, kind))?.project
  let entry
  if (kind === 'go') entry = sdkValues.source ?? (args[0] === 'run' ? args[1] : undefined)
  else if (!manager && kind !== 'custom') {
    entry = sdkValues.entry ?? args[0]
    if (entry?.startsWith('-')) entry = undefined
  }
  return { kind, manager, project, entry }
}

async function locate(base, start, root, names) {
  for (let dir = root || start; ; dir = posix.dirname(dir)) {
    for (const name of names) {
      const file = checked(posix.join(dir, checked(name)))
      if (!(await inspect(join(base, file), true))?.isFile()) continue
      if ((await ignoredProjectPaths(base, [file])).size) fail('项目标记被 Git 忽略，请检查项目根。')
      return { dir, marked: true }
    }
    if (root || dir === '.' || !names.length) return { dir: root || start, marked: false }
  }
}

// 字符层的 * 和目录层的 ** 都只回试最近的星号，避免把用户输入拼成回溯正则。
function wildcard(pattern, input, star, equal) {
  let i = 0, j = 0, retry = -1, start = 0
  while (j < input.length) {
    if (pattern[i] === star) { retry = i++; start = j }
    else if (i < pattern.length && equal(pattern[i], input[j])) { i++; j++ }
    else if (retry >= 0) { i = retry + 1; j = ++start }
    else return false
  }
  while (pattern[i] === star) i++
  return i === pattern.length
}

const sameChar = (char, value) => char === '?' || char === value
const samePart = (pattern, name) => pattern === name || wildcard(pattern, name, '*', sameChar)
function matches(patterns, path) {
  return patterns.some(pattern => pattern.includes('/')
    ? wildcard(pattern.split('/'), path.split('/'), '**', samePart)
    : samePart(pattern, posix.basename(path)))
}

function checkSelected(path, root, exclude) {
  const rel = posix.relative(root, path)
  if (rel === '..' || rel.startsWith('../')) return
  for (let current = rel; current && current !== '.'; current = posix.dirname(current)) {
    if (matches(exclude, current)) fail('已指定的资源或产物与排除项冲突，请核对文件清单。')
  }
}

async function candidates(base, root, project, exclude) {
  const found = new Map()
  const skip = [...(project?.exclude ?? []), ...exclude]
  const boundaries = new Set([...markers, ...(project?.markers ?? [])].map(key))
  let pending = [root]
  let entries = 0
  while (pending.length) {
    const level = new Map()
    for (const dir of pending) {
      const folder = join(base, dir)
      await inspect(folder)
      const items = []
      let nested = false
      for await (const item of await opendir(folder)) {
        if (++entries > MAX_ENTRIES) fail('项目扫描超过上限，请缩小项目根或设置排除项。')
        const name = key(item.name)
        if (dir !== root && (boundaries.has(name) || /\.(?:csproj|fsproj|vbproj)$/.test(name))) {
          nested = true
          break
        }
        if (item.name.startsWith('.') || item.isSymbolicLink() || sensitive.test(item.name)) continue
        if (item.isDirectory() ? generatedDir.test(item.name) : generated.test(item.name)) continue
        const path = posix.join(dir, item.name)
        const rel = posix.relative(root, path)
        if (matches(skip, rel) || (item.isFile() && project?.include && !matches(project.include, rel))) continue
        try { projectPaths([item.name]) } catch { continue }
        if (item.isFile() || item.isDirectory()) items.push([path, item.isDirectory()])
      }
      if (!nested) for (const [path, directory] of items) level.set(checked(path), directory)
    }
    // 分层批量查询，忽略目录不进入下一层，也不占用上传文件名额。
    const ignored = await ignoredProjectPaths(base, [...level.keys()])
    pending = []
    for (const [path, directory] of level) {
      if (ignored.has(path)) continue
      if (directory) pending.push(path)
      else {
        const stat = await lstat(join(base, path))
        if (!stat.isFile() || stat.nlink !== 1) continue
        found.set(path, stat.size)
        if (found.size > MAX_FILES) fail('文件清单超过上限，请缩小项目根或设置排除项。')
      }
    }
  }
  return found
}

async function suggestion(base, root, { kind, project, manager }, targetType, files) {
  if (!project?.init) return off()
  let { command } = project.init
  const watch = []
  for (const name of project.init.watch) {
    const path = relative(name, root)
    if (files ? files.has(path) : (await inspectPath(base, path, true))?.isFile()) watch.push(name)
  }
  if (!watch.length) return off()
  projectPaths(watch)
  if (!files && (await ignoredProjectPaths(base, watch.map(name => posix.join(root, name)))).size) fail('初始化监听文件被 Git 忽略。')
  if (kind === 'node') {
    if (!watch.includes('package.json')) return off()
    const pnpm = watch.includes('pnpm-lock.yaml')
    const yarn = watch.includes('yarn.lock')
    manager ??= pnpm ? 'pnpm' : yarn ? 'yarn' : 'npm'
    if (manager === 'npm') {
      if (watch.includes('package-lock.json') || watch.includes('npm-shrinkwrap.json')) command = 'npm ci'
    } else command = `${manager} install${(manager === 'pnpm' ? pnpm : yarn) ? ' --frozen-lockfile' : ''}`
  } else if (kind === 'python') {
    if (!watch.includes('requirements.txt')) {
      if (!watch.includes('pyproject.toml') && !watch.includes('setup.py')) return off()
      command = command.replace('-r requirements.txt', '.')
    }
    if (windows && targetType === 'local') command = command.replace(/^python3 /, 'python ').replace('.venv/bin/python', '.venv\\Scripts\\python.exe')
  }
  return { policy: 'auto', command, watch }
}

// 拉取镜像期间工作区可能被替换；只复核路径，不将安装器刚生成的锁文件当成新建议。
export async function checkProjectLocation(workspace, { config, profile, root = '', targetType }) {
  const base = resolve(workspace)
  const cwd = workdir(config.options?.cwd, targetType)
  const info = identify(config, profile)
  const entry = info.entry === undefined ? null : relative(info.entry, cwd)
  const explicit = root === '' ? '' : relative(root)
  if (!(await inspect(base)).isDirectory() || !(await inspectPath(base, cwd)).isDirectory()) fail('工作区和运行目录必须是目录。')
  if (explicit && !(await inspectPath(base, explicit)).isDirectory()) fail('项目根必须是目录。')
  const stat = entry && await inspectPath(base, entry)
  if (stat && !stat.isFile() && !(info.kind === 'go' && stat.isDirectory())) fail('运行入口必须是普通文件。')
  const start = !entry ? cwd : stat.isDirectory() ? entry : posix.dirname(entry)
  return { base, cwd, info, entry, explicit, start }
}

export async function projectInputs(workspace, { config, profile, root = '', extras = [], exclude = [], strategy, targetType }) {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) fail('工作区路径无效。')
  if (!['direct', 'shared', 'local'].includes(strategy)) fail('请指定运行文件准备方式。')
  if (!validProjectPatterns(exclude)) fail('排除项必须是相对项目根的路径或通配符。')
  try {
    const { base, cwd, info, entry, explicit, start } = await checkProjectLocation(workspace, { config, profile, root, targetType })
    const { kind, project } = info
    const { dir, marked } = await locate(base, start, explicit, project?.markers ?? [])
    if (strategy === 'shared') return { root: dir, paths: [], kind, init: marked ? await suggestion(base, dir, info, targetType) : off() }

    const direct = strategy === 'direct' && kind !== 'go'
    const artifact = direct && project?.artifact
    const scan = direct && !artifact && (explicit || marked || (entry && dir !== '.'))
    const files = scan ? await candidates(base, dir, project, exclude) : new Map()
    const selected = new Set(extras.length ? projectPaths(extras) : [])
    if (artifact) selected.add(relative(config.sdkValues?.[artifact], cwd))
    else if (direct && entry && !scan && !matches(exclude, entry)) selected.add(entry)
    for (const path of selected) {
      checkSelected(path, dir, exclude)
      const stat = await inspectPath(base, path)
      if (!stat.isFile()) fail('额外资源和产物必须是普通文件。')
      files.set(path, stat.size)
    }
    if (selected.size && (await ignoredProjectPaths(base, [...selected])).size) fail('指定文件被 Git 忽略。')
    if (direct && entry && !files.has(entry)) fail('未找到运行入口，请检查项目根、排除项和 Git 忽略规则。')
    if (direct && !files.size) fail('未找到可交付的文件，请明确指定项目根或额外文件。')
    if ([...files.values()].reduce((sum, size) => sum + size, 0) > MAX_BYTES) fail('文件清单总大小超过上限，请缩小范围。')
    const paths = files.size ? projectPaths([...files.keys()]) : []
    const init = marked && direct ? await suggestion(base, dir, info, targetType, files) : off()
    return { root: dir, paths, init, kind }
  } catch (error) {
    if (error.code) fail('无法检查项目文件，请确认目录与权限。')
    throw error
  }
}
