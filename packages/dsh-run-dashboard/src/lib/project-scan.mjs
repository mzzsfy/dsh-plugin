// 工作区工程的只读扫描:从常见工程文件里提取通用启动命令,不执行命令、不写盘。
// 遍历有界且顺序稳定;跳过的依赖与构建产物目录不算截断。

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseTasksText } from './jsonc.mjs'
import { semanticKeyOf, semanticKeyOfConfig, taskLabelOf } from './config-task.mjs'
import {
  COPY_NAME_LIMIT,
  copyNameCandidate,
  generateCopyName,
  normalizeName,
} from '../editor-util.js'

export const SCAN_MAX_DEPTH = 32
export const SCAN_MAX_PROJECTS = 5000
export const SCAN_MAX_SUGGESTIONS = 5000
export const SCAN_MAX_DIRS = 50000
export const SCAN_PROGRESS_INTERVAL_MS = 1000
export const MAX_MANIFEST_BYTES = 512 * 1024
const SCAN_READ_CONCURRENCY = 16

// 主入口与 endpoint 探测的独立预算
const GRADLE_MAIN_MAX_BYTES = 1024 * 1024
const GRADLE_MAIN_READ_BYTES = 32 * 1024 * 1024
const GRADLE_MAIN_SCAN = {
  maxDepth: 16,
  maxFiles: 2000,
  maxDirs: 1000,
  maxBytes: GRADLE_MAIN_READ_BYTES,
}
const JAVA_STATIC_MAIN_PATTERN = /\bstatic\s+void\s+main\s*\(/
const JAVA_MAIN_PATTERNS = [
  JAVA_STATIC_MAIN_PATTERN,
  /\bfun\s+main\s*\(/,
  /\bdef\s+main\s*\(/,
]
const JAVA_MAIN_FILE_PATTERN = /\.(?:java|kt|groovy)$/i
const SCALA_MAIN_PATTERNS = [
  /\bdef\s+main\s*\(/,
  /@main\b/,
  /\bobject\s+[A-Za-z_]\w*\s+extends\b[^{]*\bApp\b/,
]
const SCALA_MAIN_FILE_PATTERN = /\.(?:scala|java)$/i
const ELIXIR_ENDPOINT_SCAN = { maxDepth: 6, maxFiles: 500, maxDirs: 500 }
const MAVEN_PARENT_MAX_DEPTH = 8
const MAVEN_MODULE_LIMIT = 128
const SCALA_MODULE_LIMIT = 128
const MAVEN_MAIN_CLASS_PATTERN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/
const GRADLE_INCLUDE_LIMIT = 256
const GRADLE_SETTING_VARIABLE_LIMIT = 256
// .NET props 显式导入探测的独立预算
const DOTNET_IMPORT_SCAN = { maxDepth: 8, maxFiles: 200, maxReads: 160, maxDirs: 128 }

const WORKSPACE_FOLDER = '${workspaceFolder}'
const IS_WIN32 = process.platform === 'win32'
const pathKey = (value) => (IS_WIN32 ? value.toLowerCase() : value)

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

const PYTHON_MARKERS = ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile']

const PROJECT_MARKERS = new Set([
  'package.json',
  'deno.json',
  'deno.jsonc',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'setup.cfg',
  'Pipfile',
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
const PROJECT_MARKERS_LOWER = new Set([...PROJECT_MARKERS].map((name) => name.toLowerCase()))

const joinRel = (rel, name) => (rel === '' ? name : `${rel}/${name}`)
const relWithin = (rootRel, rel) => {
  if (rootRel === '') return rel
  if (rel === rootRel) return ''
  return rel.startsWith(`${rootRel}/`) ? rel.slice(rootRel.length + 1) : null
}

const cwdOf = (rel) => (rel === '' ? null : `${WORKSPACE_FOLDER}/${rel}`)

const makeLabel = (tool, target, rel) => (rel === '' ? `${tool}: ${target}` : `${tool}: ${target} (${rel})`)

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
  const fileIndex = IS_WIN32 ? new Map() : null
  const dirs = []
  for (const item of items) {
    if (item.isSymbolicLink()) continue
    if (item.isFile()) {
      files.add(item.name)
      if (fileIndex !== null) fileIndex.set(item.name.toLowerCase(), item.name)
      continue
    }
    if (!item.isDirectory()) continue
    if (item.name.startsWith('.')) continue
    if (SKIP_DIRS.has(item.name.toLowerCase())) continue
    dirs.push(item.name)
  }
  dirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return { files, fileIndex, dirs }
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

const fileNamed = (entries, name) => {
  if (entries.files.has(name)) return name
  if (!IS_WIN32) return null
  return entries.fileIndex?.get(name.toLowerCase()) ?? null
}

const hasPythonMarker = (entries) => PYTHON_MARKERS.some((name) => fileNamed(entries, name) !== null)

const DOTNET_PROJECT_PATTERN = IS_WIN32
  ? /\.(csproj|fsproj|vbproj)$/i
  : /\.(csproj|fsproj|vbproj)$/
const isDotnetProjectName = (name) => DOTNET_PROJECT_PATTERN.test(name)

const hasProjectRoot = (entries) => {
  for (const name of entries.files) {
    const marker = IS_WIN32 ? PROJECT_MARKERS_LOWER.has(name.toLowerCase()) : PROJECT_MARKERS.has(name)
    if (marker || isDotnetProjectName(name)) return true
  }
  return false
}

// npm 的 pre/post 钩子会随目标脚本自动执行,不作为独立运行配置
const isNodeLifecycle = (name, scripts) => {
  if (NODE_LIFECYCLE.has(name)) return true
  const hook = /^(pre|post)(.+)$/.exec(name)
  return hook !== null && Object.prototype.hasOwnProperty.call(scripts, hook[2])
}

const detectPackageManager = (entries, packageJson) => {
  const declared = typeof packageJson?.packageManager === 'string'
    ? packageJson.packageManager.split('@')[0].trim()
    : ''
  if (PACKAGE_MANAGERS.has(declared)) return declared
  if (fileNamed(entries, 'bun.lock') !== null || fileNamed(entries, 'bun.lockb') !== null) return 'bun'
  if (fileNamed(entries, 'pnpm-lock.yaml') !== null) return 'pnpm'
  if (fileNamed(entries, 'yarn.lock') !== null) return 'yarn'
  if (fileNamed(entries, 'package-lock.json') !== null || fileNamed(entries, 'npm-shrinkwrap.json') !== null) return 'npm'
  return null
}

const isComposerLifecycle = (name) => COMPOSER_LIFECYCLE.has(name)

const mavenExecMainClass = (text) => {
  const withoutProfiles = text.replace(/<profiles\b[\s\S]*?<\/profiles>/g, '')
  const withoutPluginManagement = withoutProfiles.replace(/<pluginManagement\b[\s\S]*?<\/pluginManagement>/g, '')
  for (const build of withoutPluginManagement.matchAll(/<build\b[^>]*>([\s\S]*?)<\/build>/g)) {
    for (const group of build[1].matchAll(/<plugins\b[^>]*>([\s\S]*?)<\/plugins>/g)) {
      for (const plugin of group[1].matchAll(/<plugin\b[^>]*>([\s\S]*?)<\/plugin>/g)) {
        const pluginWithoutNested = plugin[1]
          .replace(/<dependencies\b[\s\S]*?<\/dependencies>/g, '')
          .replace(/<executions\b[\s\S]*?<\/executions>/g, '')
          .replace(/<configuration\b[\s\S]*?<\/configuration>/g, '')
        const artifact = /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(pluginWithoutNested)
        if (artifact === null || artifact[1].trim() !== 'exec-maven-plugin') continue
        const withoutExecutions = plugin[1].replace(/<executions\b[\s\S]*?<\/executions>/g, '')
        const configuration = /<configuration\b[^>]*>([\s\S]*?)<\/configuration>/.exec(withoutExecutions)
        if (configuration === null) continue
        const mainClass = /<mainClass>\s*([^<]+?)\s*<\/mainClass>/.exec(configuration[1])
        if (mainClass === null) continue
        const value = mainClass[1].trim()
        if (MAVEN_MAIN_CLASS_PATTERN.test(value)) return value
      }
    }
  }
  return null
}

const parsePom = (text) => {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  const packaging = /<packaging>\s*([^<]+?)\s*<\/packaging>/.exec(stripped)?.[1].trim() ?? 'jar'
  const withoutProfiles = stripped.replace(/<profiles\b[\s\S]*?<\/profiles>/g, '')
  const withoutPluginManagement = withoutProfiles.replace(/<pluginManagement\b[\s\S]*?<\/pluginManagement>/g, '')
  const ownSpringBoot = /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(withoutPluginManagement)
  const modules = []
  let modulesTruncated = false
  moduleGroups: for (const group of stripped.matchAll(/<modules\b[^>]*>([\s\S]*?)<\/modules>/g)) {
    for (const module of group[1].matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
      if (modules.length >= MAVEN_MODULE_LIMIT) {
        modulesTruncated = true
        break moduleGroups
      }
      modules.push(module[1].trim())
    }
  }
  const parentBlock = /<parent\b[^>]*>([\s\S]*?)<\/parent>/.exec(stripped)?.[1]
  let parent = null
  if (parentBlock !== undefined) {
    const relativeMatch = /<relativePath(?:\s*\/>|>([\s\S]*?)<\/relativePath>)/.exec(parentBlock)
    parent = {
      relativePath: relativeMatch === null ? '../pom.xml' : (relativeMatch[1] ?? '').trim(),
    }
  }
  return {
    packaging,
    ownSpringBoot,
    execMainClass: mavenExecMainClass(stripped),
    modules,
    modulesTruncated,
    parent,
  }
}

const stripGradleComments = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

const stripGradleBraceBlocks = (text) => {
  let output = ''
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (depth === 0) output += ch
      if (ch === '\\') {
        i += 1
        if (depth === 0 && i < text.length) output += text[i]
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      if (depth === 0) output += ch
      continue
    }
    if (ch === '{') {
      depth += 1
      if (depth === 1) output += ' '
      continue
    }
    if (ch === '}') {
      if (depth > 0) depth -= 1
      continue
    }
    if (depth === 0) output += ch
  }
  return output
}

const gradleSettingVariables = (text) => {
  const variables = new Map()
  const seen = new Set()
  const source = stripGradleBraceBlocks(stripGradleComments(text))
  for (const match of source.matchAll(/\b(?:def|val|var)\s+([A-Za-z_]\w*)(?:\s*:\s*String)?\s*=\s*(['"])([^'"]+)\2/g)) {
    const name = match[1]
    if (seen.has(name)) {
      variables.delete(name)
      continue
    }
    if (variables.size >= GRADLE_SETTING_VARIABLE_LIMIT) break
    seen.add(name)
    if (!match[3].includes('$')) variables.set(name, match[3])
  }
  return variables
}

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
      const args = text.slice(parenOpen + 1, parenClose)
      const target = /\bpath\s*=\s*['"]([^'"]+)['"]|['"]([^'"]+)['"]/.exec(args)
      rest += text.slice(index, match.index)
      blocks.push({
        name: 'project',
        args,
        target: target === null ? null : target[1] ?? target[2],
        body: text.slice(cursor + 1, braceClose),
      })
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

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function appliesGradlePlugin(text, plugin) {
  const escaped = escapeRegExp(plugin)
  const idPattern = new RegExp(`(?:^|[^\\w.])id\\s*\\(?\\s*['"]${escaped}['"]\\s*\\)?`, 'g')
  for (;;) {
    const match = idPattern.exec(text)
    if (match === null) break
    const lineEnd = text.indexOf('\n', match.index)
    const line = text.slice(match.index, lineEnd < 0 ? text.length : lineEnd)
    if (!/\bapply\s+false\b/.test(line)) return true
  }
  if (plugin === 'application') {
    for (const block of text.matchAll(/\bplugins\s*\{/g)) {
      const open = block.index + block[0].lastIndexOf('{')
      const close = matchingBrace(text, open)
      if (close < 0) continue
      for (const line of text.slice(open + 1, close).split(/[\r\n;]+/)) {
        const trimmed = line.trim()
        if (/^application\s+apply\s+false$/.test(trimmed)) continue
        if (trimmed === 'application') return true
      }
    }
  }
  return new RegExp(`\\bapply\\s+plugin\\s*:\\s*['"]${escaped}['"]|\\bapply\\s*\\(\\s*plugin\\s*=\\s*['"]${escaped}['"]`).test(text)
}

const gradleApplicationMainClass = (text) => {
  const patterns = [
    /\bmainClassName\s*=\s*['"]([^'"]+)['"]/,
    /\bmainClass\s*=\s*['"]([^'"]+)['"]/,
    /\bmainClass\.set\s*\(\s*['"]([^'"]+)['"]/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match !== null) return match[1].trim()
  }
  return null
}

const gradleProjectPath = (text) => {
  if (typeof text !== 'string') return null
  const value = text.trim()
  if (value === '') return null
  return value.startsWith(':') ? value : `:${value}`
}

const gradleProjectPathFromArgs = (args, variables) => {
  if (typeof args !== 'string') return null
  const named = /^\s*path\s*[:=]\s*(?:['"]([^'"]+)['"]|([A-Za-z_]\w*))/.exec(args)
  if (named !== null) {
    const value = named[1] ?? variables.get(named[2])
    return value === undefined ? null : gradleProjectPath(value)
  }
  const literal = /['"]([^'"]+)['"]/.exec(args)
  if (literal !== null) return gradleProjectPath(literal[1])
  const identifier = /^\s*([A-Za-z_]\w*)\s*$/.exec(args)
  if (identifier === null) return null
  const value = variables.get(identifier[1])
  return value === undefined ? null : gradleProjectPath(value)
}

const gradleFileValueAt = (text, variables) => {
  const call = /^(?:new\s+)?(?:file|File)\s*\(/.exec(text.trimStart())
  if (call === null) return null
  const source = text.trimStart()
  const open = call[0].length - 1
  const close = matchingParen(source, open)
  if (close < 0) return null
  const args = source.slice(open + 1, close)
  const literal = /^\s*(['"])([^'"]+)\1\s*$/.exec(args)
  if (literal !== null) return literal[2].includes('$') ? null : literal[2]
  const identifier = /^\s*([A-Za-z_]\w*)\s*$/.exec(args)
  if (identifier !== null) return variables.get(identifier[1]) ?? null
  const twoArgs = /^\s*[^,()]+,\s*(?:['"]([^'"]+)['"]|([A-Za-z_]\w*))\s*$/.exec(args)
  if (twoArgs !== null) {
    const value = twoArgs[1] ?? variables.get(twoArgs[2])
    return value === undefined || value.includes('$') ? null : value
  }
  return null
}

const gradleProjectDirValue = (text, variables) => {
  for (const match of text.matchAll(/\bprojectDir\s*=\s*/g)) {
    const value = gradleFileValueAt(text.slice(match.index + match[0].length).trimStart(), variables)
    if (value !== null) return value
  }
  return null
}

const gradleProjectDirOverrides = (text, variables) => {
  const overrides = new Map()
  const source = stripGradleComments(text)
  const { rest, blocks } = extractGradleBlocks(source)
  for (const block of blocks) {
    if (block.name !== 'project') continue
    const projectPath = gradleProjectPathFromArgs(block.args, variables)
    if (projectPath === null) continue
    const value = gradleProjectDirValue(block.body, variables)
    if (value !== null) overrides.set(projectPath, value)
  }
  for (const match of rest.matchAll(/\bproject\s*\(/g)) {
    const open = match.index + match[0].length - 1
    const close = matchingParen(rest, open)
    if (close < 0) continue
    const projectPath = gradleProjectPathFromArgs(rest.slice(open + 1, close), variables)
    if (projectPath === null) continue
    const tail = rest.slice(close + 1)
    const assignment = /^\s*\.\s*projectDir\s*=\s*/.exec(tail)
    if (assignment === null) continue
    const value = gradleFileValueAt(tail.slice(assignment[0].length).trimStart(), variables)
    if (value !== null) overrides.set(projectPath, value)
  }
  return overrides
}

function gradleScopes(text) {
  const stripped = stripGradleComments(text)
  const { rest, blocks } = extractGradleBlocks(stripped)
  const direct = {
    springBoot: appliesGradlePlugin(rest, 'org.springframework.boot'),
    application: appliesGradlePlugin(rest, 'application'),
    mainClass: gradleApplicationMainClass(rest),
  }
  const rules = []
  for (const block of blocks) {
    const pluginInfo = {
      springBoot: appliesGradlePlugin(block.body, 'org.springframework.boot'),
      application: appliesGradlePlugin(block.body, 'application'),
      mainClass: gradleApplicationMainClass(block.body),
    }
    if (block.name === 'subprojects' || block.name === 'allprojects') {
      rules.push({ kind: block.name, ...pluginInfo })
      continue
    }
    if (block.name !== 'project') continue
    const target = gradleProjectPath(block.target)
    if (target !== null) rules.push({ kind: 'project', target, ...pluginInfo })
  }
  return { direct, rules }
}

const gradleIsDescendant = (path, base) => base === ':' ? path !== ':' : path.startsWith(`${base}:`)

const gradleEffectiveScope = (rules, projectPath) => {
  let springBoot = false
  let application = false
  let mainClass = null
  for (const rule of rules) {
    let applies = false
    if (rule.kind === 'project') applies = rule.target === projectPath
    else if (rule.kind === 'allprojects') {
      applies = rule.base === projectPath || gradleIsDescendant(projectPath, rule.base)
    } else if (rule.kind === 'subprojects') {
      applies = gradleIsDescendant(projectPath, rule.base)
    }
    if (!applies) continue
    springBoot ||= rule.springBoot
    application ||= rule.application
    if (rule.mainClass !== null) mainClass = rule.mainClass
  }
  return { springBoot, application, mainClass }
}

const gradleIncludes = (text, variables = new Map()) => {
  const includes = []
  const seen = new Set()
  let truncated = false
  const source = stripGradleComments(text)
  const pattern = /\binclude\b/g
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    let cursor = match.index + match[0].length
    while (/\s/.test(source[cursor] ?? '')) cursor += 1
    let body
    if (source[cursor] === '(') {
      const close = matchingParen(source, cursor)
      if (close < 0) break
      body = source.slice(cursor + 1, close)
      pattern.lastIndex = close + 1
    } else {
      let end = cursor
      for (;;) {
        let newline = source.indexOf('\n', end)
        if (newline < 0) newline = source.length
        const semicolon = source.indexOf(';', end)
        const boundary = semicolon >= 0 && semicolon < newline ? semicolon : newline
        if (boundary === newline) {
          const line = source.slice(end, newline).trimEnd()
          if (line.endsWith(',') || line.endsWith('\\')) {
            end = newline + 1
            if (end > source.length) break
            continue
          }
        }
        end = boundary
        break
      }
      body = source.slice(cursor, end)
      pattern.lastIndex = end
    }
    for (const item of body.matchAll(/['"]([^'"]+)['"]|\b([A-Za-z_]\w*)\b/g)) {
      const raw = item[1] ?? variables.get(item[2])
      if (raw === undefined) continue
      const path = gradleProjectPath(raw)
      if (path === null || path === ':' || seen.has(path)) continue
      if (includes.length >= GRADLE_INCLUDE_LIMIT) {
        truncated = true
        return { includes, truncated }
      }
      seen.add(path)
      includes.push(path)
    }
  }
  return { includes, truncated }
}

async function findFileInTree(
  roots,
  limits,
  inspectFile,
  onUnreadableDir,
  onProbeIncomplete,
  acceptFile = null,
) {
  const budget = {
    files: limits.maxFiles,
    dirs: limits.maxDirs,
    bytes: limits.maxBytes ?? Infinity,
    stop: false,
  }
  const walk = async (abs, depth) => {
    if (budget.stop) return false
    if (budget.dirs <= 0) {
      onProbeIncomplete?.()
      return false
    }
    budget.dirs -= 1
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') onUnreadableDir?.(abs)
      return false
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (budget.stop) return false
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (depth >= limits.maxDepth) {
          onProbeIncomplete?.()
          continue
        }
        if (await walk(join(abs, entry.name), depth + 1)) return true
        if (budget.stop) return false
        continue
      }
      if (!entry.isFile()) continue
      if (acceptFile !== null && !acceptFile(entry.name)) continue
      if (budget.files <= 0) {
        onProbeIncomplete?.()
        return false
      }
      budget.files -= 1
      if (await inspectFile(join(abs, entry.name), entry.name, budget)) return true
      if (budget.stop) return false
    }
    return false
  }
  for (const root of roots) {
    if (await walk(root, 0)) return true
  }
  return false
}

const stripCodeNoise = (text) => {
  let output = ''
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i += 1
      output += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      output += ' '
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const triple = ch !== '`' && text.startsWith(ch.repeat(3), i)
      const delimiter = triple ? ch.repeat(3) : ch
      i += delimiter.length
      while (i < text.length) {
        if (triple && text.startsWith(delimiter, i)) {
          i += delimiter.length
          break
        }
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (!triple && text[i] === ch) {
          i += 1
          break
        }
        i += 1
      }
      output += ' '
      continue
    }
    output += ch
    i += 1
  }
  return output
}

const hasJavaMainEntry = async (abs, onUnreadableDir, onProbeIncomplete) => {
  let incomplete = false
  const markIncomplete = () => {
    incomplete = true
  }
  const roots = ['java', 'kotlin', 'groovy'].map((name) => join(abs, 'src', 'main', name))
  const found = await findFileInTree(roots, GRADLE_MAIN_SCAN, async (path, _name, budget) => {
    let info
    try {
      info = await lstat(path)
    } catch {
      return false
    }
    if (!info.isFile()) return false
    if (info.size > GRADLE_MAIN_MAX_BYTES) {
      markIncomplete()
      return false
    }
    if (budget.bytes < info.size) {
      markIncomplete()
      budget.stop = true
      return false
    }
    budget.bytes -= info.size
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      markIncomplete()
      return false
    }
    const code = stripCodeNoise(text)
    return JAVA_MAIN_PATTERNS.some((pattern) => pattern.test(code))
  }, onUnreadableDir, markIncomplete, (name) => JAVA_MAIN_FILE_PATTERN.test(name))
  if (!found && incomplete) onProbeIncomplete?.()
  return found
}

const hasScalaMainEntry = async (abs, onUnreadableDir, onProbeIncomplete) => {
  let incomplete = false
  const markIncomplete = () => {
    incomplete = true
  }
  const roots = ['scala', 'java'].map((name) => join(abs, 'src', 'main', name))
  const found = await findFileInTree(roots, GRADLE_MAIN_SCAN, async (path, name, budget) => {
    const lower = name.toLowerCase()
    const isScala = lower.endsWith('.scala')
    const isJava = lower.endsWith('.java')
    if (!isScala && !isJava) return false
    let info
    try {
      info = await lstat(path)
    } catch {
      return false
    }
    if (!info.isFile()) return false
    if (info.size > GRADLE_MAIN_MAX_BYTES) {
      markIncomplete()
      return false
    }
    if (budget.bytes < info.size) {
      markIncomplete()
      budget.stop = true
      return false
    }
    budget.bytes -= info.size
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      markIncomplete()
      return false
    }
    const code = stripCodeNoise(text)
    if (isScala) return SCALA_MAIN_PATTERNS.some((pattern) => pattern.test(code))
    return JAVA_STATIC_MAIN_PATTERN.test(code)
  }, onUnreadableDir, markIncomplete, (name) => SCALA_MAIN_FILE_PATTERN.test(name))
  if (!found && incomplete) onProbeIncomplete?.()
  return found
}

const hasElixirEndpoint = async (abs, onUnreadableDir, onProbeIncomplete) => {
  let incomplete = false
  const markIncomplete = () => {
    incomplete = true
  }
  const found = await findFileInTree(
    [join(abs, 'lib')],
    ELIXIR_ENDPOINT_SCAN,
    (_path, name) => name === 'endpoint.ex',
    onUnreadableDir,
    markIncomplete,
    (name) => name === 'endpoint.ex',
  )
  if (!found && incomplete) onProbeIncomplete?.()
  return found
}

const isIgnoredGoSource = (text) => {
  const normalized = text.replace(/^\uFEFF/, '')
  const packageMatch = /^\s*package\s+[A-Za-z_]\w*/m.exec(normalized)
  const head = packageMatch === null ? normalized : normalized.slice(0, packageMatch.index)
  return /(^|\r?\n)\s*\/\/go:build\s+ignore\b/.test(head)
    || /(^|\r?\n)\s*\/\/\s*\+build\s+ignore\b/.test(head)
}

const dotnetOutputTypeOf = (text) => {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  const match = /<OutputType>\s*([^<]+?)\s*<\/OutputType>/i.exec(stripped)
  return match === null ? null : match[1].trim()
}

const dotnetImportsOf = (text) => {
  const source = text.replace(/<!--[\s\S]*?-->/g, '')
  const imports = []
  for (const match of source.matchAll(/<Import\b[^>]*\bProject\s*=\s*(['"])([^'"]+)\1[^>]*>/gi)) {
    for (const part of match[2].split(';')) {
      const value = part.trim()
      if (value !== '') imports.push(value)
    }
  }
  return imports
}

const normalizeDotnetImportPath = (text) => {
  let value = text.trim()
  if (/^\$\(MSBuildThisFileDirectory\)/i.test(value)) {
    value = value.replace(/^\$\(MSBuildThisFileDirectory\)/i, '').replace(/^[\\/]+/, '').trim()
  }
  if (value === '' || value.includes('$(')) return null
  return value.replace(/\\/g, '/')
}

const DOTNET_WEB_WORKER_SDK_PATTERN = /<Project\b[^>]*\bSdk\s*=\s*["'][^"']*Microsoft\.NET\.Sdk\.(?:Web|Worker)[^"']*["']/i

const dotnetProjectIsRunnable = (text, inheritedOutputType) => {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  if (DOTNET_WEB_WORKER_SDK_PATTERN.test(stripped)) return true
  const ownOutputType = dotnetOutputTypeOf(stripped)
  if (ownOutputType !== null) return /^(?:Exe|WinExe)$/i.test(ownOutputType)
  return inheritedOutputType !== null && /^(?:Exe|WinExe)$/i.test(inheritedOutputType)
}

const dotnetProjectNeedsInheritedOutputType = (text) => {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  return !DOTNET_WEB_WORKER_SDK_PATTERN.test(stripped) && dotnetOutputTypeOf(stripped) === null
}

const scalaModules = (text) => {
  const modules = []
  const seen = new Set()
  let truncated = false
  const source = stripGradleComments(text)
  const add = (id, path) => {
    const key = `${id}\0${path}`
    if (seen.has(key)) return true
    if (modules.length >= SCALA_MODULE_LIMIT) {
      truncated = true
      return false
    }
    seen.add(key)
    modules.push({ id, path })
    return true
  }
  for (const match of source.matchAll(
    /(?:lazy\s+)?val\s+([A-Za-z_]\w*)(?:\s*:\s*Project)?\s*=\s*\(?\s*project\s*\.?\s*in\s*\(?\s*file\s*\(\s*(['"])([^'"]+)\2\s*\)/g,
  )) {
    if (!add(match[1], match[3])) break
  }
  if (!truncated) {
    for (const match of source.matchAll(
      /(?:lazy\s+)?val\s+[A-Za-z_]\w*(?:\s*:\s*Project)?\s*=\s*Project\s*\(\s*(['"])([^'"]+)\1\s*,\s*file\s*\(\s*(['"])([^'"]+)\3\s*\)/g,
    )) {
      if (!add(match[2], match[4])) break
    }
  }
  return { modules, truncated }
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

const stripHashComment = (line) => {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

const parseTomlString = (text) => {
  const value = text.trim()
  if (value.length < 2) return null
  if (value[0] === '"' && value[value.length - 1] === '"') {
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  if (value[0] === "'" && value[value.length - 1] === "'") return value.slice(1, -1)
  return null
}

const pythonEntryRef = (text) => {
  const match = /^\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)/.exec(text)
  return match === null ? null : { module: match[1], attribute: match[2] }
}

const pythonScriptFromLine = (line) => {
  const equal = line.indexOf('=')
  if (equal < 0) return null
  const name = line.slice(0, equal).trim()
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return null
  const ref = pythonEntryRef(line.slice(equal + 1))
  return ref === null ? null : { name, ...ref }
}

const pythonScriptsFromPyproject = (text) => {
  const scripts = []
  let section = null
  for (const raw of text.split(/\r?\n/)) {
    const line = stripHashComment(raw).trim()
    if (line === '') continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim()
      continue
    }
    if (section !== 'project.scripts' && section !== 'tool.poetry.scripts') continue
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    const refText = parseTomlString(match[4])
    const ref = refText === null ? null : pythonEntryRef(refText)
    if (ref === null) continue
    scripts.push({ name: match[1] ?? match[2] ?? match[3], ...ref })
  }
  return scripts
}

const pythonScriptsFromSetupPy = (text) => {
  const source = text.split(/\r?\n/).map(stripHashComment).join('\n')
  const scripts = []
  const listPattern = /(?:['"]console_scripts['"]|console_scripts)\s*[:=]\s*\[([\s\S]*?)\]/g
  for (const match of source.matchAll(listPattern)) {
    for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const script = pythonScriptFromLine(item[1])
      if (script !== null) scripts.push(script)
    }
  }
  const stringPattern = /(?:['"]console_scripts['"]|console_scripts)\s*[:=]\s*(['"])([^'"]+)\1/g
  for (const match of source.matchAll(stringPattern)) {
    const script = pythonScriptFromLine(match[2])
    if (script !== null) scripts.push(script)
  }
  return scripts
}

const pythonScriptsFromSetupCfg = (text) => {
  const scripts = []
  let section = null
  let inConsoleScripts = false
  const append = (value) => {
    const script = pythonScriptFromLine(value)
    if (script !== null) scripts.push(script)
  }
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase()
      inConsoleScripts = false
      continue
    }
    if (section !== 'options.entry_points') continue
    if (raw[0] !== ' ' && raw[0] !== '\t') {
      const equal = trimmed.indexOf('=')
      if (equal < 0) {
        inConsoleScripts = false
        continue
      }
      const key = trimmed.slice(0, equal).trim()
      const value = trimmed.slice(equal + 1).trim()
      inConsoleScripts = key === 'console_scripts'
      if (inConsoleScripts && value !== '') append(value)
      continue
    }
    if (inConsoleScripts) append(trimmed)
  }
  return scripts
}

const cargoBinTargets = (text) => {
  const bins = []
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const line = stripHashComment(raw).trim()
    if (line === '') continue
    if (/^\[\[bin\]\]$/.test(line)) {
      current = { name: null, path: null }
      bins.push(current)
      continue
    }
    if (line.startsWith('[')) {
      current = null
      continue
    }
    if (current === null) continue
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/.exec(line)
    if (match === null || (match[1] !== 'name' && match[1] !== 'path')) continue
    const value = parseTomlString(match[2])
    if (value !== null) current[match[1]] = value
  }
  return bins
}

/**
 * 只读扫描工作区,返回候选运行配置建议。
 * options 可覆盖 maxDepth、maxProjects、maxSuggestions、maxDirs、maxManifestBytes 五个预算,
 * 也可传 onProgress 与 progressIntervalMs 接收扫描进度。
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
  const progressIntervalMs = Number.isInteger(options.progressIntervalMs) && options.progressIntervalMs >= 0
    ? options.progressIntervalMs
    : SCAN_PROGRESS_INTERVAL_MS
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const startedAt = Date.now()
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
    diagnostics: {
      incompleteEntryProbes: 0,
      unreadableDirs: 0,
      unreadableManifests: 0,
      oversizedManifests: 0,
    },
  }
  let lastProgressAt = null
  const reportProgress = (dir, scannedDirs) => {
    if (onProgress === null) return
    const now = Date.now()
    if (lastProgressAt !== null && now - lastProgressAt < progressIntervalMs) return
    lastProgressAt = now
    const progress = {
      dir,
      scannedDirs,
      discovered: state.suggestions.length,
      elapsedMs: Math.max(0, now - startedAt),
    }
    try {
      const pending = onProgress(progress)
      if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
        pending.then(undefined, () => {})
      }
    } catch {
      // 进度回调失败不影响扫描
    }
  }
  const unreadableDirPaths = new Set()
  const manifestCache = new Map()
  const markTruncated = () => {
    state.truncated = true
  }
  const markIncompleteEntryProbe = () => {
    state.diagnostics.incompleteEntryProbes += 1
  }
  const startEntriesPrefetch = (item) => {
    item.entriesPromise = readDirEntries(item.abs).then(
      (entries) => ({ ok: true, entries }),
      () => ({ ok: false }),
    )
  }
  const markUnreadableDir = (abs) => {
    const key = pathKey(abs)
    if (unreadableDirPaths.has(key)) return
    unreadableDirPaths.add(key)
    state.diagnostics.unreadableDirs += 1
  }
  const readManifestFile = async (abs) => {
    const key = pathKey(abs)
    if (manifestCache.has(key)) return manifestCache.get(key)
    let result
    try {
      const info = await lstat(abs)
      if (!info.isFile()) {
        result = { status: 'not-file', text: null }
      } else if (info.size > limits.maxManifestBytes) {
        state.diagnostics.oversizedManifests += 1
        result = { status: 'oversized', text: null }
      } else {
        try {
          result = { status: 'ok', text: await readFile(abs, 'utf8') }
        } catch {
          state.diagnostics.unreadableManifests += 1
          result = { status: 'unreadable', text: null }
        }
      }
    } catch {
      state.diagnostics.unreadableManifests += 1
      result = { status: 'unreadable', text: null }
    }
    manifestCache.set(key, result)
    return result
  }
  const hasUnsafeSymlink = async (target) => {
    const rel = relative(absRoot, target)
    if (rel === '') return false
    let current = absRoot
    for (const part of rel.split(sep)) {
      if (part === '') continue
      current = join(current, part)
      try {
        const info = await lstat(current)
        if (info.isSymbolicLink()) return true
      } catch {
        return true
      }
    }
    return false
  }
  const parsedPathWithin = async (baseAbs, relPath) => {
    if (typeof relPath !== 'string' || relPath.trim() === '') return null
    const target = resolve(baseAbs, relPath)
    const rel = relative(absRoot, target)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
    if (await hasUnsafeSymlink(target)) return null
    return target
  }
  const walkDotnetPropsOutputType = async (propsAbs, text, trace, depth) => {
    const own = dotnetOutputTypeOf(text)
    if (own !== null) return own
    const imports = dotnetImportsOf(text)
    if (imports.length === 0) return null
    if (depth >= DOTNET_IMPORT_SCAN.maxDepth) {
      trace.incomplete = true
      return null
    }
    for (const raw of imports) {
      if (trace.filesLeft <= 0) {
        trace.incomplete = true
        return null
      }
      trace.filesLeft -= 1
      const normalized = normalizeDotnetImportPath(raw)
      if (normalized === null) continue
      const importAbs = await parsedPathWithin(dirname(propsAbs), normalized)
      if (importAbs === null) continue
      const key = pathKey(importAbs)
      if ((await entryKind(importAbs)) !== 'file') continue
      if (trace.visitedFiles.has(key)) continue
      const importDir = pathKey(dirname(importAbs))
      if (!trace.visitedDirs.has(importDir)) {
        if (trace.dirsLeft <= 0) {
          trace.incomplete = true
          return null
        }
        trace.dirsLeft -= 1
        trace.visitedDirs.add(importDir)
      }
      if (trace.readsLeft <= 0) {
        trace.incomplete = true
        return null
      }
      trace.readsLeft -= 1
      const imported = await readManifestFile(importAbs)
      if (imported.text === null) continue
      trace.visitedFiles.add(key)
      const outputType = await walkDotnetPropsOutputType(importAbs, imported.text, trace, depth + 1)
      if (outputType !== null) return outputType
    }
    return null
  }
  const resolveDotnetPropsOutputType = async (propsAbs, text) => {
    const trace = {
      filesLeft: DOTNET_IMPORT_SCAN.maxFiles - 1,
      readsLeft: DOTNET_IMPORT_SCAN.maxReads - 1,
      dirsLeft: DOTNET_IMPORT_SCAN.maxDirs - 1,
      visitedFiles: new Set([pathKey(propsAbs)]),
      visitedDirs: new Set([pathKey(dirname(propsAbs))]),
      incomplete: false,
    }
    const outputType = await walkDotnetPropsOutputType(propsAbs, text, trace, 0)
    return { outputType, incomplete: trace.incomplete }
  }
  const pomCache = new Map()
  const readPomInfo = async (abs) => {
    const key = pathKey(abs)
    if (pomCache.has(key)) return pomCache.get(key)
    let info = null
    if ((await entryKind(abs)) === 'file') {
      const text = (await readManifestFile(abs)).text
      if (text !== null) {
        info = parsePom(text)
        if (info.modulesTruncated) markTruncated()
      }
    }
    pomCache.set(key, info)
    return info
  }
  const mavenParentPath = async (pomAbs, info) => {
    if (info.parent === null || info.parent.relativePath === '') return null
    let target = await parsedPathWithin(dirname(pomAbs), info.parent.relativePath)
    if (target === null) return null
    const kind = await entryKind(target)
    if (kind === 'dir') target = await parsedPathWithin(target, 'pom.xml')
    else if (kind !== 'file') return null
    return target
  }
  const mavenInheritsSpringBoot = async (pomAbs, info, depth, visited) => {
    if (info.ownSpringBoot) return { springBoot: true, incomplete: false }
    const currentKey = pathKey(pomAbs)
    if (visited.has(currentKey)) return { springBoot: false, incomplete: false }
    visited.add(currentKey)
    const parentPath = await mavenParentPath(pomAbs, info)
    if (parentPath === null || visited.has(pathKey(parentPath))) {
      return { springBoot: false, incomplete: false }
    }
    if (depth >= MAVEN_PARENT_MAX_DEPTH) {
      return { springBoot: false, incomplete: true }
    }
    const parentInfo = await readPomInfo(parentPath)
    if (parentInfo === null) return { springBoot: false, incomplete: false }
    return mavenInheritsSpringBoot(parentPath, parentInfo, depth + 1, visited)
  }

  const addSuggestion = ({ kind, tool, target, labelTarget = target, command, args, cwd, source }) => {
    if (state.halt) return
    if (state.suggestions.length >= limits.maxSuggestions) {
      markTruncated()
      state.halt = true
      return
    }
    const options = { cwd: cwdOf(cwd), env: {} }
    const digest = createHash('sha256').update(JSON.stringify([command, args, options.cwd])).digest('base64url')
    const key = `${kind}:${source}:${target}:${digest}`
    if (state.seenKeys.has(key)) return
    state.seenKeys.add(key)
    state.suggestions.push({
      key,
      kind,
      label: makeLabel(tool, labelTarget, cwd),
      command,
      args,
      options,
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
    gradleContext: null,
    dotnetOutputType: null,
    dotnetProbeIncomplete: false,
  }]

  for (let queueIndex = 0; queueIndex < queue.length && !state.halt; queueIndex += 1) {
    if (state.dirs >= limits.maxDirs) {
      markTruncated()
      break
    }
    const remainingDirs = limits.maxDirs - state.dirs
    const prefetchEnd = Math.min(
      queue.length - 1,
      queueIndex + Math.min(SCAN_READ_CONCURRENCY, remainingDirs) - 1,
    )
    for (let index = queueIndex; index <= prefetchEnd; index += 1) {
      const queued = queue[index]
      if (queued.entries !== undefined || queued.entriesPromise !== undefined) continue
      startEntriesPrefetch(queued)
    }
    state.dirs += 1
    const item = queue[queueIndex]
    queue[queueIndex] = null
    reportProgress(item.rel, queueIndex)
    let entries = item.entries
    if (entries === undefined) {
      if (item.entriesPromise === undefined) startEntriesPrefetch(item)
      const loaded = await item.entriesPromise
      if (!loaded.ok) {
        markUnreadableDir(item.abs)
        continue
      }
      entries = loaded.entries
    }
    const { files } = entries
    reportProgress(item.rel, queueIndex)

    if (fileNamed(entries, 'pyvenv.cfg') !== null) continue
    if (hasProjectRoot(entries)) {
      if (state.projectRoots >= limits.maxProjects) {
        markTruncated()
        state.halt = true
        break
      }
      state.projectRoots += 1
    }

    const readManifest = async (name) => {
      const actual = fileNamed(entries, name)
      if (actual === null) return null
      const text = (await readManifestFile(join(item.abs, actual))).text
      reportProgress(item.rel, queueIndex)
      return text
    }
    let dotnetOutputType = item.dotnetOutputType
    let dotnetProbeIncomplete = item.dotnetProbeIncomplete
    const propsName = fileNamed(entries, 'Directory.Build.props')
    if (propsName !== null) {
      const propsAbs = join(item.abs, propsName)
      const propsText = (await readManifestFile(propsAbs)).text
      reportProgress(item.rel, queueIndex)
      if (propsText === null) {
        dotnetOutputType = null
        dotnetProbeIncomplete = false
      } else {
        const resolved = await resolveDotnetPropsOutputType(propsAbs, propsText)
        dotnetOutputType = resolved.outputType
        dotnetProbeIncomplete = resolved.incomplete
      }
      reportProgress(item.rel, queueIndex)
    }

    const packageText = await readManifest('package.json')
    const packageJson = parseJsonObject(packageText)
    let packageManager = item.packageManager
    const localPackageManager = detectPackageManager(entries, packageJson)
    if (localPackageManager !== null) packageManager = localPackageManager

    let pythonRoot = item.pythonRoot
    if (hasPythonMarker(entries)) pythonRoot = item.rel
    let goRoot = item.goRoot
    if (fileNamed(entries, 'go.mod') !== null) goRoot = item.rel

    if (packageJson !== null) {
      const scripts = packageJson.scripts
      const packageName = fileNamed(entries, 'package.json')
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
            source: joinRel(item.rel, packageName),
          })
          if (state.halt) break
        }
      }
    }

    if (!state.halt) {
      const denoName = fileNamed(entries, 'deno.json') ?? fileNamed(entries, 'deno.jsonc')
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

    const mainModule = fileNamed(entries, '__main__.py')
    if (!state.halt && pythonRoot !== null && mainModule !== null) {
      if (item.rel === pythonRoot) {
        addSuggestion({
          kind: 'python',
          tool: 'Python',
          target: '__main__.py',
          command: 'python',
          args: ['__main__.py'],
          cwd: item.rel,
          source: joinRel(item.rel, mainModule),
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
            source: joinRel(item.rel, mainModule),
          })
        }
      }
    }
    const djangoManage = fileNamed(entries, 'manage.py')
    if (!state.halt && djangoManage !== null) {
      const text = await readManifest(djangoManage)
      if (text !== null && /django/i.test(text)) {
        addSuggestion({
          kind: 'python',
          tool: 'Python',
          target: 'runserver',
          labelTarget: 'manage.py runserver',
          command: 'python',
          args: ['manage.py', 'runserver'],
          cwd: item.rel,
          source: joinRel(item.rel, djangoManage),
        })
      }
    }

    if (!state.halt) {
      const declared = [
        { name: fileNamed(entries, 'pyproject.toml'), parse: pythonScriptsFromPyproject },
        { name: fileNamed(entries, 'setup.py'), parse: pythonScriptsFromSetupPy },
        { name: fileNamed(entries, 'setup.cfg'), parse: pythonScriptsFromSetupCfg },
      ]
      for (const manifest of declared) {
        if (manifest.name === null) continue
        const text = await readManifest(manifest.name)
        if (text === null) continue
        let scripts
        try {
          scripts = manifest.parse(text)
        } catch {
          continue
        }
        for (const script of scripts) {
          const imported = script.attribute.split('.')[0]
          addSuggestion({
            kind: 'python',
            tool: 'Python',
            target: `entry:${script.name}`,
            labelTarget: `console script ${script.name}`,
            command: 'python',
            args: ['-c', `from ${script.module} import ${imported}; ${script.attribute}()`],
            cwd: item.rel,
            source: joinRel(item.rel, manifest.name),
          })
          if (state.halt) break
        }
        if (state.halt) break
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

    const cargoName = fileNamed(entries, 'Cargo.toml')
    if (!state.halt && cargoName !== null) {
      const text = await readManifest(cargoName)
      if (text !== null && /^\s*\[package\]\s*(?:#.*)?$/m.test(text)) {
        if ((await entryKind(join(item.abs, 'src', 'main.rs'))) === 'file') {
          addSuggestion({
            kind: 'rust',
            tool: 'Cargo',
            target: 'run',
            command: 'cargo',
            args: ['run'],
            cwd: item.rel,
            source: joinRel(item.rel, cargoName),
          })
        }
        if (!state.halt && (await entryKind(join(item.abs, 'src', 'bin'))) === 'dir') {
          let binEntries
          try {
            binEntries = await readdir(join(item.abs, 'src', 'bin'), { withFileTypes: true })
          } catch {
            markUnreadableDir(join(item.abs, 'src', 'bin'))
            binEntries = []
          }
          const binNames = new Set()
          for (const entry of binEntries) {
            if (entry.name.startsWith('.')) continue
            if (entry.isFile() && entry.name.endsWith('.rs')) {
              binNames.add(entry.name.slice(0, -'.rs'.length))
            } else if (
              entry.isDirectory()
              && (await entryKind(join(item.abs, 'src', 'bin', entry.name, 'main.rs'))) === 'file'
            ) {
              binNames.add(entry.name)
            }
          }
          for (const bin of cargoBinTargets(text)) {
            if (typeof bin.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(bin.name)) continue
            if (bin.path !== null) {
              const binPath = await parsedPathWithin(item.abs, bin.path)
              if (binPath === null || (await entryKind(binPath)) !== 'file') continue
            } else if (
              (await entryKind(join(item.abs, 'src', 'bin', `${bin.name}.rs`))) !== 'file'
              && (await entryKind(join(item.abs, 'src', 'bin', bin.name, 'main.rs'))) !== 'file'
            ) {
              continue
            }
            binNames.add(bin.name)
          }
          const sortedBins = Array.from(binNames).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          for (const name of sortedBins) {
            addSuggestion({
              kind: 'rust',
              tool: 'Cargo',
              target: `bin:${name}`,
              labelTarget: `run --bin ${name}`,
              command: 'cargo',
              args: ['run', '--bin', name],
              cwd: item.rel,
              source: joinRel(item.rel, cargoName),
            })
            if (state.halt) break
          }
        }
      }
    }

    const pomName = fileNamed(entries, 'pom.xml')
    if (!state.halt && pomName !== null) {
      const text = await readManifest(pomName)
      if (text !== null) {
        const pomAbs = join(item.abs, pomName)
        const pom = parsePom(text)
        pomCache.set(pathKey(pomAbs), pom)
        if (pom.modulesTruncated) markTruncated()
        if (pom.packaging.toLowerCase() !== 'pom') {
          const inherited = await mavenInheritsSpringBoot(pomAbs, pom, 0, new Set())
          const springBoot = pom.ownSpringBoot || inherited.springBoot
          const springBootUnknown = !pom.ownSpringBoot && inherited.incomplete
          if (springBoot || pom.execMainClass !== null || springBootUnknown) {
            let mainProbeIncomplete = false
            const mainFound = await hasJavaMainEntry(item.abs, markUnreadableDir, () => {
              mainProbeIncomplete = true
              markIncompleteEntryProbe()
            })
            if (mainFound) {
              const suggestionCount = state.suggestions.length
              if (springBoot) {
                addSuggestion({
                  kind: 'java',
                  tool: 'Maven',
                  target: 'spring-boot:run',
                  command: 'mvn',
                  args: ['-q', 'spring-boot:run'],
                  cwd: item.rel,
                  source: joinRel(item.rel, pomName),
                })
              }
              if (pom.execMainClass !== null && !state.halt) {
                addSuggestion({
                  kind: 'java',
                  tool: 'Maven',
                  target: 'exec:java',
                  labelTarget: `exec:java ${pom.execMainClass}`,
                  command: 'mvn',
                  args: ['-q', 'compile', 'exec:java', `-Dexec.mainClass=${pom.execMainClass}`],
                  cwd: item.rel,
                  source: joinRel(item.rel, pomName),
                })
              }
              if (
                springBootUnknown
                && state.suggestions.length === suggestionCount
                && !mainProbeIncomplete
              ) {
                markIncompleteEntryProbe()
              }
            }
          }
        }
      }
    }

    let gradleForwardContext = item.gradleContext
    if (!state.halt) {
      const settingsName = fileNamed(entries, 'settings.gradle') ?? fileNamed(entries, 'settings.gradle.kts')
      const gradleName = fileNamed(entries, 'build.gradle') ?? fileNamed(entries, 'build.gradle.kts')
      let context = item.gradleContext
      let projectPath = null
      if (settingsName !== null) {
        const settingsText = await readManifest(settingsName)
        context = {
          rootRel: item.rel,
          hasSettings: settingsName !== null,
          includedByRel: new Map(),
          rules: [],
        }
        if (settingsText !== null) {
          const variables = gradleSettingVariables(settingsText)
          const overrides = gradleProjectDirOverrides(settingsText, variables)
          const { includes, truncated: includesTruncated } = gradleIncludes(settingsText, variables)
          if (includesTruncated) markTruncated()
          for (const include of includes) {
            const override = overrides.get(include)
            if (override !== undefined) {
              const overrideAbs = await parsedPathWithin(item.abs, override)
              if (overrideAbs === null || (await entryKind(overrideAbs)) !== 'dir') continue
              const overrideRel = relative(item.abs, overrideAbs).split(sep).join('/')
              if (overrideRel === '') continue
              context.includedByRel.set(pathKey(overrideRel), include)
              continue
            }
            const rel = include.slice(1).split(':').join('/')
            if (rel === '' || rel.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.includes('\\'))) {
              continue
            }
            const includeAbs = await parsedPathWithin(item.abs, rel)
            if (includeAbs === null || (await entryKind(includeAbs)) !== 'dir') continue
            context.includedByRel.set(pathKey(rel), include)
          }
        }
        projectPath = ':'
      } else if (context !== null) {
        const rel = relWithin(context.rootRel, item.rel)
        if (rel === null) context = null
        else if (rel === '') projectPath = ':'
        else if (context.hasSettings) projectPath = context.includedByRel.get(pathKey(rel)) ?? null
        else projectPath = `:${rel.split('/').join(':')}`
      } else if (gradleName !== null) {
        context = { rootRel: item.rel, hasSettings: false, includedByRel: new Map(), rules: [] }
        projectPath = ':'
      }

      if (context !== null && gradleName !== null && projectPath !== null) {
        const text = await readManifest(gradleName)
        if (text !== null) {
          const scope = gradleScopes(text)
          for (const rule of scope.rules) {
            context.rules.push(rule.kind === 'project' ? rule : { ...rule, base: projectPath })
          }
          const inherited = gradleEffectiveScope(context.rules, projectPath)
          const springBoot = scope.direct.springBoot || inherited.springBoot
          const application = scope.direct.application || inherited.application
          const mainClass = scope.direct.mainClass ?? inherited.mainClass
          const wantsSpringBoot = springBoot
          const wantsApplication = application && mainClass !== null
          if (
            (wantsSpringBoot || wantsApplication)
            && await hasJavaMainEntry(item.abs, markUnreadableDir, markIncompleteEntryProbe)
          ) {
            if (wantsSpringBoot) {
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
            if (!state.halt && wantsApplication) {
              addSuggestion({
                kind: 'java',
                tool: 'Gradle',
                target: 'run',
                command: 'gradle',
                args: ['-q', 'run'],
                cwd: item.rel,
                source: joinRel(item.rel, gradleName),
              })
            }
          }
        }
      }
      gradleForwardContext = context
    }

    if (!state.halt) {
      const dotnetFiles = Array.from(files)
        .filter(isDotnetProjectName)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      for (const name of dotnetFiles) {
        const text = await readManifest(name)
        if (text === null) continue
        if (dotnetProjectIsRunnable(text, dotnetOutputType)) {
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
          continue
        }
        if (
          dotnetProbeIncomplete
          && dotnetOutputType === null
          && dotnetProjectNeedsInheritedOutputType(text)
        ) {
          markIncompleteEntryProbe()
        }
      }
    }

    const composerName = fileNamed(entries, 'composer.json')
    if (!state.halt && composerName !== null) {
      const composer = parseJsonObject(await readManifest(composerName))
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
            source: joinRel(item.rel, composerName),
          })
          if (state.halt) break
        }
      }
      const artisanName = fileNamed(entries, 'artisan')
      if (!state.halt && artisanName !== null) {
        addSuggestion({
          kind: 'php',
          tool: 'PHP',
          target: 'serve',
          labelTarget: 'artisan serve',
          command: 'php',
          args: ['artisan', 'serve'],
          cwd: item.rel,
          source: joinRel(item.rel, artisanName),
        })
      }
    }

    const gemfileName = fileNamed(entries, 'Gemfile')
    if (!state.halt && gemfileName !== null) {
      if ((await entryKind(join(item.abs, 'config', 'application.rb'))) === 'file') {
        addSuggestion({
          kind: 'ruby',
          tool: 'Rails',
          target: 'server',
          labelTarget: 'rails server',
          command: 'bundle',
          args: ['exec', 'rails', 'server'],
          cwd: item.rel,
          source: joinRel(item.rel, gemfileName),
        })
      } else {
        const rackupName = fileNamed(entries, 'config.ru')
        if (rackupName !== null) {
          addSuggestion({
            kind: 'ruby',
            tool: 'Rack',
            target: 'rackup',
            command: 'bundle',
            args: ['exec', 'rackup'],
            cwd: item.rel,
            source: joinRel(item.rel, rackupName),
          })
        }
      }
    }

    const mixName = fileNamed(entries, 'mix.exs')
    if (!state.halt && mixName !== null) {
      const text = await readManifest(mixName)
      if (
        text !== null
        && /phoenix/i.test(text)
        && /\bdef\s+application\b/.test(text)
        && (await entryKind(join(item.abs, 'config', 'config.exs'))) === 'file'
        && (await hasElixirEndpoint(item.abs, markUnreadableDir, markIncompleteEntryProbe))
      ) {
        addSuggestion({
          kind: 'elixir',
          tool: 'Phoenix',
          target: 'phx.server',
          labelTarget: 'mix phx.server',
          command: 'mix',
          args: ['phx.server'],
          cwd: item.rel,
          source: joinRel(item.rel, mixName),
        })
      }
    }

    const sbtName = fileNamed(entries, 'build.sbt')
    if (!state.halt && sbtName !== null) {
      if (await hasScalaMainEntry(item.abs, markUnreadableDir, markIncompleteEntryProbe)) {
        addSuggestion({
          kind: 'scala',
          tool: 'sbt',
          target: 'run',
          command: 'sbt',
          args: ['run'],
          cwd: item.rel,
          source: joinRel(item.rel, sbtName),
        })
      }
      if (!state.halt) {
        const text = await readManifest(sbtName)
        if (text !== null) {
          const moduleInfo = scalaModules(text)
          if (moduleInfo.truncated) markTruncated()
          for (const module of moduleInfo.modules) {
            if (module.path.trim() === '' || module.path.includes('$')) continue
            if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(module.id)) continue
            const moduleAbs = await parsedPathWithin(item.abs, module.path)
            if (moduleAbs === null || pathKey(moduleAbs) === pathKey(item.abs)) continue
            if ((await entryKind(moduleAbs)) !== 'dir') continue
            if (!await hasScalaMainEntry(moduleAbs, markUnreadableDir, markIncompleteEntryProbe)) continue
            addSuggestion({
              kind: 'scala',
              tool: 'sbt',
              target: `${module.id}:run`,
              labelTarget: `${module.id}/run`,
              command: 'sbt',
              args: ['-q', `${module.id}/run`],
              cwd: item.rel,
              source: joinRel(item.rel, sbtName),
            })
            if (state.halt) break
          }
        }
      }
    }

    const pubspecName = fileNamed(entries, 'pubspec.yaml')
    if (!state.halt && pubspecName !== null) {
      const text = await readManifest(pubspecName)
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
              source: joinRel(item.rel, pubspecName),
            })
          }
        } else if ((await entryKind(join(item.abs, 'bin'))) === 'dir') {
          let binEntries
          try {
            binEntries = await readdir(join(item.abs, 'bin'), { withFileTypes: true })
          } catch {
            markUnreadableDir(join(item.abs, 'bin'))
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
              source: joinRel(item.rel, pubspecName),
            })
            if (state.halt) break
          }
        }
      }
    }

    const swiftName = fileNamed(entries, 'Package.swift')
    if (!state.halt && swiftName !== null) {
      const text = await readManifest(swiftName)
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
            source: joinRel(item.rel, swiftName),
          })
          if (state.halt) break
        }
      }
    }

    reportProgress(item.rel, queueIndex)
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
            gradleContext: gradleForwardContext,
            dotnetOutputType,
            dotnetProbeIncomplete,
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
    diagnostics: state.diagnostics,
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
