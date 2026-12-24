// 工作区工程的只读扫描:从常见工程文件里提取通用启动命令,不执行命令、不写盘。
// 遍历有界且顺序稳定;跳过的依赖与构建产物目录不算截断。

import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseTasksText } from './jsonc.mjs'
import { semanticKeyOf, semanticKeyOfConfig, taskLabelOf } from './config-task.mjs'
import {
  COPY_NAME_LIMIT,
  copyNameCandidate,
  generateCopyName,
  normalizeName,
} from '../editor-util.js'

export const SCAN_MAX_DEPTH = 8
export const SCAN_MAX_PROJECTS = 500
export const SCAN_MAX_SUGGESTIONS = 2000
export const SCAN_MAX_DIRS = 3000
export const MAX_MANIFEST_BYTES = 512 * 1024

// 主入口与 endpoint 探测的独立预算
const GRADLE_MAIN_SCAN = { maxDepth: 8, maxFiles: 200, maxDirs: 200 }
const GRADLE_MAIN_MAX_BYTES = 128 * 1024
const GRADLE_MAIN_PATTERNS = [
  /\bstatic\s+void\s+main\s*\(/,
  /\bfun\s+main\s*\(/,
  /\bdef\s+main\s*\(/,
]
const ELIXIR_ENDPOINT_SCAN = { maxDepth: 6, maxFiles: 500, maxDirs: 500 }

const WORKSPACE_FOLDER = '${workspaceFolder}'

// 依赖、构建产物、工具缓存与测试夹具目录:不参与工程发现
const SKIP_DIRS = new Set([
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  'deps',
  'venv',
  'virtualenv',
  '__pycache__',
  'site-packages',
  'dist-packages',
  'obj',
  'Pods',
  'DerivedData',
  '_build',
  'testdata',
  'fixtures',
  '__fixtures__',
].map((name) => name.toLowerCase()))

const NODE_LIFECYCLE = new Set([
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'prepare',
  'preprepare',
  'postprepare',
  'prepublishOnly',
  'prepack',
  'postpack',
  'preversion',
  'version',
  'postversion',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prelink',
  'postlink',
])

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])

// Composer 文档列出的脚本事件;非事件脚本(如 pre-deploy)保留
const COMPOSER_LIFECYCLE = new Set([
  'init',
  'command',
  'pre-install-cmd',
  'post-install-cmd',
  'pre-update-cmd',
  'post-update-cmd',
  'pre-status-cmd',
  'post-status-cmd',
  'pre-archive-cmd',
  'post-archive-cmd',
  'pre-autoload-dump',
  'post-autoload-dump',
  'post-root-package-install',
  'post-create-project-cmd',
  'pre-operations-exec',
  'pre-package-install',
  'post-package-install',
  'pre-package-update',
  'post-package-update',
  'pre-package-uninstall',
  'post-package-uninstall',
  'pre-file-download',
  'post-file-download',
  'pre-command-run',
  'pre-pool-create',
])

const PYTHON_MARKERS = ['pyproject.toml', 'requirements.txt', 'setup.py']

const PROJECT_MARKERS = new Set([
  'package.json',
  'deno.json',
  'deno.jsonc',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'manage.py',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'build.sbt',
  'pubspec.yaml',
  'Package.swift',
])

const joinRel = (rel, name) => (rel === '' ? name : `${rel}/${name}`)

const cwdOf = (rel) => (rel === '' ? null : `${WORKSPACE_FOLDER}/${rel}`)

const makeLabel = (tool, target, rel) => `${tool}: ${target} (${rel === '' ? '.' : rel})`

const parseJsonObject = (text) => {
  if (typeof text !== 'string') return null
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// 只跳过目录项;目录符号链接、隐藏目录与产物目录都不进入队列
async function readDirEntries(abs) {
  const items = await readdir(abs, { withFileTypes: true })
  const files = new Set()
  const dirs = []
  for (const item of items) {
    if (item.isSymbolicLink()) continue
    if (item.isFile()) {
      files.add(item.name)
      continue
    }
    if (!item.isDirectory()) continue
    if (item.name.startsWith('.')) continue
    if (SKIP_DIRS.has(item.name.toLowerCase())) continue
    dirs.push(item.name)
  }
  dirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return { files, dirs }
}

async function entryKind(absPath) {
  try {
    const info = await lstat(absPath)
    if (info.isSymbolicLink()) return null
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
    return null
  } catch {
    return null
  }
}

const hasPythonMarker = (files) => PYTHON_MARKERS.some((name) => files.has(name))

const isDotnetProjectName = (name) => /\.(csproj|fsproj|vbproj)$/i.test(name)

const hasProjectRoot = (files) => {
  for (const name of files) {
    if (PROJECT_MARKERS.has(name) || isDotnetProjectName(name)) return true
  }
  return false
}

// npm 的 pre/post 钩子会随目标脚本自动执行,不作为独立运行配置
const isNodeLifecycle = (name, scripts) => {
  if (NODE_LIFECYCLE.has(name)) return true
  const hook = /^(pre|post)(.+)$/.exec(name)
  return hook !== null && Object.prototype.hasOwnProperty.call(scripts, hook[2])
}

const detectPackageManager = (files, packageJson) => {
  const declared = typeof packageJson?.packageManager === 'string'
    ? packageJson.packageManager.split('@')[0].trim()
    : ''
  if (PACKAGE_MANAGERS.has(declared)) return declared
  if (files.has('bun.lock') || files.has('bun.lockb')) return 'bun'
  if (files.has('pnpm-lock.yaml')) return 'pnpm'
  if (files.has('yarn.lock')) return 'yarn'
  if (files.has('package-lock.json') || files.has('npm-shrinkwrap.json')) return 'npm'
  return null
}

const isComposerLifecycle = (name) => COMPOSER_LIFECYCLE.has(name)

const pomHasSpringBootPlugin = (text) => {
  const stripped = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<pluginManagement\b[\s\S]*?<\/pluginManagement>/g, '')
  if (/<packaging>\s*pom\s*<\/packaging>/.test(stripped)) return false
  return /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(stripped)
}

const stripGradleComments = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

function matchingBrace(text, openIndex) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function matchingParen(text, openIndex) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// 拆出顶层作用域块:subprojects/allprojects 里应用的插件只影响子工程,
// project(':x') 只影响指定子工程,构建脚本与插件管理段不应用插件。
function extractGradleBlocks(text) {
  const blocks = []
  let rest = ''
  let index = 0
  const namedPattern = /\b(subprojects|allprojects|pluginManagement|buildscript)\s*\{/g
  const projectPattern = /\bproject\s*\(/g
  while (index < text.length) {
    namedPattern.lastIndex = index
    projectPattern.lastIndex = index
    const named = namedPattern.exec(text)
    const project = projectPattern.exec(text)
    let match = named
    let isProjectCall = false
    if (project !== null && (match === null || project.index < match.index)) {
      match = project
      isProjectCall = true
    }
    if (match === null) {
      rest += text.slice(index)
      break
    }
    if (isProjectCall) {
      const parenOpen = match.index + match[0].length - 1
      const parenClose = matchingParen(text, parenOpen)
      if (parenClose < 0) {
        rest += text.slice(index)
        break
      }
      let cursor = parenClose + 1
      while (/\s/.test(text[cursor] ?? '')) cursor += 1
      if (text[cursor] !== '{') {
        rest += text.slice(index, parenClose + 1)
        index = parenClose + 1
        continue
      }
      const braceClose = matchingBrace(text, cursor)
      if (braceClose < 0) {
        rest += text.slice(index)
        break
      }
      rest += text.slice(index, match.index)
      blocks.push({ name: 'project', body: text.slice(cursor + 1, braceClose) })
      index = braceClose + 1
      continue
    }
    const open = match.index + match[0].lastIndexOf('{')
    const close = matchingBrace(text, open)
    if (close < 0) {
      rest += text.slice(index)
      break
    }
    rest += text.slice(index, match.index)
    blocks.push({ name: match[1], body: text.slice(open + 1, close) })
    index = close + 1
  }
  return { rest, blocks }
}

function appliesGradleSpringBoot(text) {
  const idPattern = /(?:^|[^\w.])id\s*\(?\s*['"]org\.springframework\.boot['"]\s*\)?/g
  for (;;) {
    const match = idPattern.exec(text)
    if (match === null) break
    const lineEnd = text.indexOf('\n', match.index)
    const line = text.slice(match.index, lineEnd < 0 ? text.length : lineEnd)
    if (!/\bapply\s+false\b/.test(line)) return true
  }
  return /\bapply\s+plugin\s*:\s*['"]org\.springframework\.boot['"]|\bapply\s*\(\s*plugin\s*=\s*['"]org\.springframework\.boot['"]/.test(text)
}

function gradleSpringBootScope(text) {
  const stripped = stripGradleComments(text)
  const { rest, blocks } = extractGradleBlocks(stripped)
  const direct = appliesGradleSpringBoot(rest)
  let allprojects = false
  let children = false
  for (const block of blocks) {
    if (block.name !== 'subprojects' && block.name !== 'allprojects') continue
    if (!appliesGradleSpringBoot(block.body)) continue
    children = true
    if (block.name === 'allprojects') allprojects = true
  }
  return { direct, allprojects, children }
}

async function findFileInTree(roots, limits, inspectFile) {
  const budget = { files: limits.maxFiles, dirs: limits.maxDirs }
  const walk = async (abs, depth) => {
    if (budget.dirs <= 0) return false
    budget.dirs -= 1
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch {
      return false
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (depth >= limits.maxDepth) continue
        if (await walk(join(abs, entry.name), depth + 1)) return true
        continue
      }
      if (!entry.isFile()) continue
      if (budget.files <= 0) return false
      budget.files -= 1
      if (await inspectFile(join(abs, entry.name), entry.name)) return true
    }
    return false
  }
  for (const root of roots) {
    if (await walk(root, 0)) return true
  }
  return false
}

const hasGradleMainEntry = (abs) => {
  const roots = ['java', 'kotlin', 'groovy'].map((name) => join(abs, 'src', 'main', name))
  return findFileInTree(roots, GRADLE_MAIN_SCAN, async (path) => {
    let info
    try {
      info = await lstat(path)
    } catch {
      return false
    }
    if (!info.isFile() || info.size > GRADLE_MAIN_MAX_BYTES) return false
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      return false
    }
    return GRADLE_MAIN_PATTERNS.some((pattern) => pattern.test(text))
  })
}

const hasElixirEndpoint = (abs) => findFileInTree(
  [join(abs, 'lib')],
  ELIXIR_ENDPOINT_SCAN,
  (_path, name) => name === 'endpoint.ex',
)

const isIgnoredGoSource = (text) => {
  const normalized = text.replace(/^\uFEFF/, '')
  const packageMatch = /^\s*package\s+[A-Za-z_]\w*/m.exec(normalized)
  const head = packageMatch === null ? normalized : normalized.slice(0, packageMatch.index)
  return /(^|\r?\n)\s*\/\/go:build\s+ignore\b/.test(head)
    || /(^|\r?\n)\s*\/\/\s*\+build\s+ignore\b/.test(head)
}

const dotnetProjectIsRunnable = (text) => {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  if (/<OutputType>\s*(?:Exe|WinExe)\s*<\/OutputType>/i.test(stripped)) return true
  return /<Project\b[^>]*\bSdk\s*=\s*["'][^"']*Microsoft\.NET\.Sdk\.(?:Web|Worker)[^"']*["']/i.test(stripped)
}

const pubspecInfo = (text) => {
  let section = null
  let usesFlutter = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '')
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const topLevel = /^([A-Za-z_][A-Za-z0-9_]*):/.exec(line)
    if (topLevel !== null) {
      section = topLevel[1]
      continue
    }
    if (section !== 'dependencies' && section !== 'dev_dependencies') continue
    if (/^\s+flutter\s*:/.test(line)) usesFlutter = true
  }
  return { usesFlutter }
}

const hasFlutterApp = async (abs) => (await entryKind(join(abs, 'lib', 'main.dart'))) === 'file'

// 取括号内文本,字符串里的括号不计;用于解析 Package.swift 的 target 参数
function balancedBody(text, openIndex) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return text.slice(openIndex + 1, i)
    }
  }
  return null
}

const swiftExecutableTargets = (text) => {
  const names = []
  let index = 0
  for (;;) {
    const found = text.indexOf('executableTarget', index)
    if (found < 0) break
    const before = text[found - 1]
    let cursor = found + 'executableTarget'.length
    while (/\s/.test(text[cursor] ?? '')) cursor += 1
    if (before !== undefined && /[A-Za-z0-9_]/.test(before)) {
      index = cursor
      continue
    }
    if (text[cursor] !== '(') {
      index = cursor
      continue
    }
    const body = balancedBody(text, cursor)
    if (body === null) break
    const match = /\bname\s*:\s*"([^"]+)"/.exec(body)
    if (match !== null) names.push(match[1])
    index = cursor + 1
  }
  return names
}

const swiftExecutableProducts = (text) => {
  const names = []
  const pattern = /\.executable\s*\(/g
  for (;;) {
    const match = pattern.exec(text)
    if (match === null) break
    const open = match.index + match[0].lastIndexOf('(')
    const body = balancedBody(text, open)
    if (body === null) continue
    const nameMatch = /\bname\s*:\s*"([^"]+)"/.exec(body)
    if (nameMatch !== null) names.push(nameMatch[1])
  }
  return names
}

// 包入口的模块名与可导入它的目录:src 布局以 src 为导入根,其余以工程根为导入根
const pythonEntryOf = (rel, rootRel) => {
  const inner = rel.slice(rootRel === '' ? 0 : rootRel.length + 1)
  let segments = inner.split('/')
  let cwd = rootRel
  if (segments[0] === 'src' && segments.length > 1) {
    segments = segments.slice(1)
    cwd = joinRel(rootRel, 'src')
  }
  if (segments.length === 0) return null
  if (!segments.every((segment) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment))) return null
  return { module: segments.join('.'), cwd }
}

/**
 * 只读扫描工作区,返回候选运行配置建议。
 * options 可覆盖 maxDepth、maxProjects、maxSuggestions、maxDirs、maxManifestBytes 五个预算。
 */
export async function scanProject(workspace, options = {}) {
  if (typeof workspace !== 'string' || workspace.trim() === '') {
    return { ok: false, code: 'workspace/unavailable', reason: '工作区路径为空' }
  }
  const absRoot = resolve(workspace)
  const limits = {
    maxDepth: Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : SCAN_MAX_DEPTH,
    maxProjects: Number.isInteger(options.maxProjects) && options.maxProjects >= 0 ? options.maxProjects : SCAN_MAX_PROJECTS,
    maxSuggestions: Number.isInteger(options.maxSuggestions) && options.maxSuggestions >= 0
      ? options.maxSuggestions
      : SCAN_MAX_SUGGESTIONS,
    maxDirs: Number.isInteger(options.maxDirs) && options.maxDirs >= 0 ? options.maxDirs : SCAN_MAX_DIRS,
    maxManifestBytes: Number.isInteger(options.maxManifestBytes) && options.maxManifestBytes > 0
      ? options.maxManifestBytes
      : MAX_MANIFEST_BYTES,
  }
  try {
    const info = await stat(absRoot)
    if (!info.isDirectory()) {
      return { ok: false, code: 'workspace/unavailable', reason: '工作区路径不是目录' }
    }
  } catch (error) {
    return { ok: false, code: 'workspace/unavailable', reason: `无法读取工作区: ${error?.code ?? 'unknown'}` }
  }
  let rootEntries
  try {
    rootEntries = await readDirEntries(absRoot)
  } catch (error) {
    return { ok: false, code: 'workspace/unavailable', reason: `无法读取工作区: ${error?.code ?? 'unknown'}` }
  }

  const state = {
    suggestions: [],
    truncated: false,
    halt: false,
    dirs: 0,
    projectRoots: 0,
    seenKeys: new Set(),
  }
  const markTruncated = () => {
    state.truncated = true
  }

  const addSuggestion = ({ kind, tool, target, labelTarget = target, command, args, cwd, source }) => {
    if (state.halt) return
    if (state.suggestions.length >= limits.maxSuggestions) {
      markTruncated()
      state.halt = true
      return
    }
    const key = `${kind}:${source}:${target}`
    if (state.seenKeys.has(key)) return
    state.seenKeys.add(key)
    state.suggestions.push({
      key,
      kind,
      label: makeLabel(tool, labelTarget, cwd),
      command,
      args,
      options: { cwd: cwdOf(cwd), env: {} },
      source,
    })
  }

  const queue = [{
    abs: absRoot,
    rel: '',
    depth: 0,
    entries: rootEntries,
    packageManager: null,
    pythonRoot: null,
    goRoot: null,
    gradleInherited: false,
  }]

  while (queue.length > 0 && !state.halt) {
    if (state.dirs >= limits.maxDirs) {
      markTruncated()
      break
    }
    state.dirs += 1
    const item = queue.shift()
    let entries = item.entries
    if (entries === undefined) {
      try {
        entries = await readDirEntries(item.abs)
      } catch {
        markTruncated()
        continue
      }
    }
    const { files } = entries

    if (files.has('pyvenv.cfg')) continue
    if (hasProjectRoot(files)) {
      if (state.projectRoots >= limits.maxProjects) {
        markTruncated()
        state.halt = true
        break
      }
      state.projectRoots += 1
    }

    const readManifest = async (name) => {
      if (!files.has(name)) return null
      const path = join(item.abs, name)
      let info
      try {
        info = await lstat(path)
      } catch {
        markTruncated()
        return null
      }
      if (!info.isFile()) return null
      if (info.size > limits.maxManifestBytes) {
        markTruncated()
        return null
      }
      try {
        return await readFile(path, 'utf8')
      } catch {
        markTruncated()
        return null
      }
    }

    const packageText = await readManifest('package.json')
    const packageJson = parseJsonObject(packageText)
    let packageManager = item.packageManager
    const localPackageManager = detectPackageManager(files, packageJson)
    if (localPackageManager !== null) packageManager = localPackageManager

    let pythonRoot = item.pythonRoot
    if (hasPythonMarker(files)) pythonRoot = item.rel
    let goRoot = item.goRoot
    if (files.has('go.mod')) goRoot = item.rel

    if (packageJson !== null) {
      const scripts = packageJson.scripts
      if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts)) {
        const tool = packageManager ?? 'npm'
        for (const script of Object.keys(scripts)) {
          if (isNodeLifecycle(script, scripts)) continue
          if (typeof scripts[script] !== 'string') continue
          addSuggestion({
            kind: 'node',
            tool: 'Node.js',
            target: script,
            command: tool,
            args: ['run', script],
            cwd: item.rel,
            source: joinRel(item.rel, 'package.json'),
          })
          if (state.halt) break
        }
      }
    }

    if (!state.halt) {
      const denoName = files.has('deno.json') ? 'deno.json' : files.has('deno.jsonc') ? 'deno.jsonc' : null
      if (denoName !== null) {
        const parsed = parseTasksText((await readManifest(denoName)) ?? '')
        const tasks = parsed.ok ? parsed.value.tasks : null
        if (tasks !== null && typeof tasks === 'object' && !Array.isArray(tasks)) {
          for (const task of Object.keys(tasks)) {
            addSuggestion({
              kind: 'deno',
              tool: 'Deno',
              target: task,
              labelTarget: `task ${task}`,
              command: 'deno',
              args: ['task', task],
              cwd: item.rel,
              source: joinRel(item.rel, denoName),
            })
            if (state.halt) break
          }
        }
      }
    }

    if (!state.halt && pythonRoot !== null && files.has('__main__.py')) {
      if (item.rel === pythonRoot) {
        addSuggestion({
          kind: 'python',
          tool: 'Python',
          target: '__main__.py',
          command: 'python',
          args: ['__main__.py'],
          cwd: item.rel,
          source: joinRel(item.rel, '__main__.py'),
        })
      } else {
        const entry = pythonEntryOf(item.rel, pythonRoot)
        if (entry !== null) {
          addSuggestion({
            kind: 'python',
            tool: 'Python',
            target: entry.module,
            labelTarget: `-m ${entry.module}`,
            command: 'python',
            args: ['-m', entry.module],
            cwd: entry.cwd,
            source: joinRel(item.rel, '__main__.py'),
          })
        }
      }
    }
    if (!state.halt && files.has('manage.py')) {
      const text = await readManifest('manage.py')
      if (text !== null && /django/i.test(text)) {
        addSuggestion({
          kind: 'python',
          tool: 'Python',
          target: 'runserver',
          labelTarget: 'manage.py runserver',
          command: 'python',
          args: ['manage.py', 'runserver'],
          cwd: item.rel,
          source: joinRel(item.rel, 'manage.py'),
        })
      }
    }

    if (!state.halt && goRoot !== null) {
      const goFiles = Array.from(files)
        .filter((name) => name.endsWith('.go')
          && !name.endsWith('_test.go')
          && !name.startsWith('.')
          && !name.startsWith('_'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      for (const name of goFiles) {
        const text = await readManifest(name)
        if (text !== null && !isIgnoredGoSource(text) && /^\s*package\s+main\b/m.test(text)) {
          addSuggestion({
            kind: 'go',
            tool: 'Go',
            target: 'main',
            labelTarget: 'run .',
            command: 'go',
            args: ['run', '.'],
            cwd: item.rel,
            source: joinRel(item.rel, name),
          })
          break
        }
      }
    }

    if (!state.halt && files.has('Cargo.toml')) {
      const text = await readManifest('Cargo.toml')
      if (text !== null && /^\s*\[package\]\s*(?:#.*)?$/m.test(text)) {
        if ((await entryKind(join(item.abs, 'src', 'main.rs'))) === 'file') {
          addSuggestion({
            kind: 'rust',
            tool: 'Cargo',
            target: 'run',
            command: 'cargo',
            args: ['run'],
            cwd: item.rel,
            source: joinRel(item.rel, 'Cargo.toml'),
          })
        }
        if (!state.halt && (await entryKind(join(item.abs, 'src', 'bin'))) === 'dir') {
          let binEntries
          try {
            binEntries = await readdir(join(item.abs, 'src', 'bin'), { withFileTypes: true })
          } catch {
            markTruncated()
            binEntries = []
          }
          const binNames = binEntries
            .filter((entry) => entry.isFile() && entry.name.endsWith('.rs') && !entry.name.startsWith('.'))
            .map((entry) => entry.name.slice(0, -'.rs'.length))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          for (const name of binNames) {
            addSuggestion({
              kind: 'rust',
              tool: 'Cargo',
              target: `bin:${name}`,
              labelTarget: `run --bin ${name}`,
              command: 'cargo',
              args: ['run', '--bin', name],
              cwd: item.rel,
              source: joinRel(item.rel, 'Cargo.toml'),
            })
            if (state.halt) break
          }
        }
      }
    }

    if (!state.halt && files.has('pom.xml')) {
      const text = await readManifest('pom.xml')
      if (text !== null && pomHasSpringBootPlugin(text)) {
        addSuggestion({
          kind: 'java',
          tool: 'Maven',
          target: 'spring-boot:run',
          command: 'mvn',
          args: ['-q', 'spring-boot:run'],
          cwd: item.rel,
          source: joinRel(item.rel, 'pom.xml'),
        })
      }
    }

    const gradleInherited = item.gradleInherited === true
      && !files.has('settings.gradle')
      && !files.has('settings.gradle.kts')
    let gradleForward = gradleInherited
    if (!state.halt) {
      const gradleName = files.has('build.gradle')
        ? 'build.gradle'
        : files.has('build.gradle.kts')
          ? 'build.gradle.kts'
          : null
      if (gradleName !== null) {
        const text = await readManifest(gradleName)
        if (text !== null) {
          const scope = gradleSpringBootScope(text)
          const wantsRunnable = scope.direct || scope.allprojects || gradleInherited
          if (wantsRunnable && await hasGradleMainEntry(item.abs)) {
            addSuggestion({
              kind: 'java',
              tool: 'Gradle',
              target: 'bootRun',
              command: 'gradle',
              args: ['-q', 'bootRun'],
              cwd: item.rel,
              source: joinRel(item.rel, gradleName),
            })
          }
          gradleForward = gradleInherited || scope.children
        }
      }
    }

    if (!state.halt) {
      const dotnetFiles = Array.from(files)
        .filter(isDotnetProjectName)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      for (const name of dotnetFiles) {
        const text = await readManifest(name)
        if (text === null || !dotnetProjectIsRunnable(text)) continue
        addSuggestion({
          kind: 'dotnet',
          tool: 'dotnet',
          target: name,
          labelTarget: `run ${name}`,
          command: 'dotnet',
          args: ['run', '--project', name],
          cwd: item.rel,
          source: joinRel(item.rel, name),
        })
        if (state.halt) break
      }
    }

    if (!state.halt && files.has('composer.json')) {
      const composer = parseJsonObject(await readManifest('composer.json'))
      const scripts = composer?.scripts
      if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts)) {
        for (const script of Object.keys(scripts)) {
          if (isComposerLifecycle(script)) continue
          addSuggestion({
            kind: 'php',
            tool: 'Composer',
            target: script,
            labelTarget: `run ${script}`,
            command: 'composer',
            args: ['run', script],
            cwd: item.rel,
            source: joinRel(item.rel, 'composer.json'),
          })
          if (state.halt) break
        }
      }
      if (!state.halt && files.has('artisan')) {
        addSuggestion({
          kind: 'php',
          tool: 'PHP',
          target: 'serve',
          labelTarget: 'artisan serve',
          command: 'php',
          args: ['artisan', 'serve'],
          cwd: item.rel,
          source: joinRel(item.rel, 'artisan'),
        })
      }
    }

    if (!state.halt && files.has('Gemfile')) {
      if ((await entryKind(join(item.abs, 'config', 'application.rb'))) === 'file') {
        addSuggestion({
          kind: 'ruby',
          tool: 'Rails',
          target: 'server',
          labelTarget: 'rails server',
          command: 'bundle',
          args: ['exec', 'rails', 'server'],
          cwd: item.rel,
          source: joinRel(item.rel, 'Gemfile'),
        })
      }
    }

    if (!state.halt && files.has('mix.exs')) {
      const text = await readManifest('mix.exs')
      if (
        text !== null
        && /phoenix/i.test(text)
        && /\bdef\s+application\b/.test(text)
        && (await entryKind(join(item.abs, 'config', 'config.exs'))) === 'file'
        && (await hasElixirEndpoint(item.abs))
      ) {
        addSuggestion({
          kind: 'elixir',
          tool: 'Phoenix',
          target: 'phx.server',
          labelTarget: 'mix phx.server',
          command: 'mix',
          args: ['phx.server'],
          cwd: item.rel,
          source: joinRel(item.rel, 'mix.exs'),
        })
      }
    }

    if (!state.halt && files.has('build.sbt')) {
      const scalaDir = await entryKind(join(item.abs, 'src', 'main', 'scala'))
      const javaDir = await entryKind(join(item.abs, 'src', 'main', 'java'))
      if (scalaDir === 'dir' || javaDir === 'dir') {
        addSuggestion({
          kind: 'scala',
          tool: 'sbt',
          target: 'run',
          command: 'sbt',
          args: ['run'],
          cwd: item.rel,
          source: joinRel(item.rel, 'build.sbt'),
        })
      }
    }

    if (!state.halt && files.has('pubspec.yaml')) {
      const text = await readManifest('pubspec.yaml')
      if (text !== null) {
        const info = pubspecInfo(text)
        if (info.usesFlutter) {
          if (await hasFlutterApp(item.abs)) {
            addSuggestion({
              kind: 'dart',
              tool: 'Flutter',
              target: 'run',
              command: 'flutter',
              args: ['run'],
              cwd: item.rel,
              source: joinRel(item.rel, 'pubspec.yaml'),
            })
          }
        } else if ((await entryKind(join(item.abs, 'bin'))) === 'dir') {
          let binEntries
          try {
            binEntries = await readdir(join(item.abs, 'bin'), { withFileTypes: true })
          } catch {
            markTruncated()
            binEntries = []
          }
          const dartFiles = binEntries
            .filter((entry) => entry.isFile() && entry.name.endsWith('.dart'))
            .map((entry) => entry.name)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          for (const file of dartFiles) {
            addSuggestion({
              kind: 'dart',
              tool: 'Dart',
              target: `bin/${file}`,
              labelTarget: `run bin/${file}`,
              command: 'dart',
              args: ['run', `bin/${file}`],
              cwd: item.rel,
              source: joinRel(item.rel, 'pubspec.yaml'),
            })
            if (state.halt) break
          }
        }
      }
    }

    if (!state.halt && files.has('Package.swift')) {
      const text = await readManifest('Package.swift')
      if (text !== null) {
        const targets = new Set([
          ...swiftExecutableTargets(text),
          ...swiftExecutableProducts(text),
        ])
        for (const target of targets) {
          addSuggestion({
            kind: 'swift',
            tool: 'Swift',
            target,
            labelTarget: `run ${target}`,
            command: 'swift',
            args: ['run', target],
            cwd: item.rel,
            source: joinRel(item.rel, 'Package.swift'),
          })
          if (state.halt) break
        }
      }
    }

    if (state.halt) break
    if (entries.dirs.length > 0) {
      if (item.depth >= limits.maxDepth) {
        markTruncated()
      } else {
        for (const name of entries.dirs) {
          queue.push({
            abs: join(item.abs, name),
            rel: joinRel(item.rel, name),
            depth: item.depth + 1,
            entries: undefined,
            packageManager,
            pythonRoot,
            goRoot,
            gradleInherited: gradleForward,
          })
        }
      }
    }
  }

  // 同批 label 不区分大小写判重,冲突按「原名 (2)」递增
  const takenLabels = new Set()
  for (const suggestion of state.suggestions) {
    const base = suggestion.label
    let label = base
    if (takenLabels.has(normalizeName(label))) {
      for (let serial = 2; ; serial += 1) {
        label = `${base} (${serial})`
        if (!takenLabels.has(normalizeName(label))) break
      }
    }
    takenLabels.add(normalizeName(label))
    suggestion.label = label
  }

  // 最终按 key 去重,保持稳定顺序
  const suggestions = []
  const keys = new Set()
  for (const suggestion of state.suggestions) {
    if (keys.has(suggestion.key)) continue
    keys.add(suggestion.key)
    suggestions.push(suggestion)
  }

  const summary = {}
  for (const suggestion of suggestions) {
    summary[suggestion.kind] = (summary[suggestion.kind] ?? 0) + 1
  }

  return {
    ok: true,
    workspace: absRoot,
    suggestions,
    summary,
    truncated: state.truncated,
    limits,
  }
}

// 给扫描建议标注是否已存在;未存在的建议按副本名口径避让现有名字。
export function annotateSuggestions({ suggestions, configs, tasks } = {}) {
  const suggestionList = Array.isArray(suggestions) ? suggestions : []
  const configList = Array.isArray(configs) ? configs : []
  const taskList = Array.isArray(tasks) ? tasks : []

  const existingBySemantic = new Map()
  const configLabels = []
  for (const config of configList) {
    const label = typeof config?.label === 'string'
      ? config.label
      : typeof config?.task?.taskLabel === 'string'
        ? config.task.taskLabel
        : null
    for (const name of [label, taskLabelOf(config), config?.task?.taskLabel]) {
      if (typeof name === 'string' && name.trim() !== '') configLabels.push(name)
    }
    const semantic = semanticKeyOfConfig(config)
    if (!existingBySemantic.has(semantic)) {
      existingBySemantic.set(semantic, { configId: config?.configId ?? null, label })
    }
  }

  const taskLabels = taskList
    .map((task) => task?.label)
    .filter((label) => typeof label === 'string' && label.trim() !== '')

  const taken = new Set()
  for (const label of [...configLabels, ...taskLabels]) taken.add(normalizeName(label))

  const annotated = []
  for (const suggestion of suggestionList) {
    const options = suggestion?.options !== null && typeof suggestion?.options === 'object'
      ? suggestion.options
      : {}
    const semantic = semanticKeyOf({
      command: suggestion?.command,
      args: suggestion?.args,
      cwd: options.cwd,
      env: options.env,
    })
    const existing = existingBySemantic.get(semantic)
    if (existing !== undefined) {
      annotated.push({
        ...suggestion,
        existing: true,
        selected: false,
        existingConfigId: existing.configId,
        existingLabel: existing.label,
      })
      if (typeof suggestion?.label === 'string') taken.add(normalizeName(suggestion.label))
      continue
    }

    let label = suggestion?.label
    if (typeof label === 'string' && taken.has(normalizeName(label))) {
      label = uniqueCopyName(label, taken)
    }
    if (typeof label === 'string') taken.add(normalizeName(label))
    annotated.push({
      ...suggestion,
      ...(typeof label === 'string' ? { label } : {}),
      existing: false,
      selected: true,
    })
  }

  // 只按 key 去掉同一条建议的重复项,逐条保留不同建议
  const unique = []
  const keys = new Set()
  for (const item of annotated) {
    if (typeof item.key === 'string' && item.key !== '') {
      if (keys.has(item.key)) continue
      keys.add(item.key)
    }
    unique.push(item)
  }
  return unique
}

function uniqueCopyName(label, taken) {
  const generated = generateCopyName(label, { taskLabels: [...taken], configLabels: [] })
  if (generated.ok) return generated.label
  for (let serial = COPY_NAME_LIMIT + 1; ; serial += 1) {
    const candidate = copyNameCandidate(label, serial)
    if (!taken.has(normalizeName(candidate))) return candidate
  }
}
